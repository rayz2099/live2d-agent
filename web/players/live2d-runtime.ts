import { CubismFramework } from "cubism-framework/src/live2dcubismframework.ts";
import { CubismUserModel } from "cubism-framework/src/model/cubismusermodel.ts";
import { CubismModelSettingJson } from "cubism-framework/src/cubismmodelsettingjson.ts";
import { CubismMatrix44 } from "cubism-framework/src/math/cubismmatrix44.ts";
import { CubismEyeBlink } from "cubism-framework/src/effect/cubismeyeblink.ts";
import { ACubismMotion } from "cubism-framework/src/motion/acubismmotion.ts";
import type { CubismMotion } from "cubism-framework/src/motion/cubismmotion.ts";
import type { CubismIdHandle } from "cubism-framework/src/id/cubismid.ts";
import type { RuntimeSnapshot } from "../../src/inspection/types";
import { cubismSnapshot, type CubismMeta } from "./inspect-snapshot";
import type { Live2DRuntimeModule } from "./vendor-types";

export { CubismModelSettingJson, CubismMatrix44 };

let clients = 0;

/** Framework 是官方进程级状态，最后一个预览释放时才销毁，避免多面板互相破坏。 */
export function acquireFramework(): () => void {
  if (!clients) {
    if (!CubismFramework.startUp()) throw new Error("官方 Cubism Framework 启动失败");
    CubismFramework.initialize();
  }
  clients++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--clients === 0) {
      CubismFramework.dispose();
      CubismFramework.cleanUp();
    }
  };
}

/** 仅编排官方 Framework 更新顺序，不实现动作插值、物理或 pose 的替代算法。 */
export class OfficialModel extends CubismUserModel {
  readonly motions = new Map<string, CubismMotion>();
  readonly expressions = new Map<string, ACubismMotion>();
  private settings?: CubismModelSettingJson;
  private eyeIds: CubismIdHandle[] = [];
  private lipIds: CubismIdHandle[] = [];
  private currentMotionKey: string | null = null;
  private currentLoop = true;
  private motionTimeSec = 0;
  private motionDurationSec = 0;

  /** 固定官方版本已改用原生 Map/Array，不兼容旧 csm 容器。 */
  configure(settings: CubismModelSettingJson): void {
    this.settings = settings;
    const layout = new Map<string, number>();
    settings.getLayoutMap(layout);
    this._modelMatrix.setupFromLayout(layout);
    if (settings.getEyeBlinkParameterCount() > 0) {
      this._eyeBlink = CubismEyeBlink.create(settings);
    }
    this.eyeIds = [];
    this.lipIds = [];
    for (let i = 0; i < settings.getEyeBlinkParameterCount(); i++) {
      this.eyeIds.push(settings.getEyeBlinkParameterId(i));
    }
    for (let i = 0; i < settings.getLipSyncParameterCount(); i++) {
      this.lipIds.push(settings.getLipSyncParameterId(i));
    }
  }

  addMotion(key: string, bytes: ArrayBuffer, group?: string, index?: number): void {
    const motion = this.loadMotion(bytes, bytes.byteLength, key, undefined, undefined, this.settings, group, index);
    if (!motion) throw new Error(`官方 Framework 无法解析动作：${key}`);
    motion.setEffectIds(this.eyeIds, this.lipIds);
    this.motions.set(key, motion);
  }

  addExpression(name: string, bytes: ArrayBuffer): void {
    const motion = this.loadExpression(bytes, bytes.byteLength, name);
    if (!motion) throw new Error(`官方 Framework 无法解析表情：${name}`);
    this.expressions.set(name, motion);
  }

  play(key: string, loop: boolean, durationSec?: number): void {
    const motion = this.motions.get(key);
    if (!motion) throw new Error(`动作不存在：${key}`);
    this.currentMotionKey = key;
    this.currentLoop = loop;
    this.motionTimeSec = 0;
    const rawDuration = durationSec && durationSec > 0 ? durationSec : motion.getDuration();
    this.motionDurationSec = rawDuration > 0 ? rawDuration : 0;
    motion.setOffsetTime(0);
    motion.setLoopFadeIn(false);
    motion.setLoop(loop);
    this._motionManager.stopAllMotions();
    this._motionManager.startMotionPriority(motion, false, 3);
  }

  /** 将当前动作精确跳转到指定时间点并立即求值一帧，便于暂停检查与关键帧截图。 */
  seek(timeSec: number): number {
    if (!this.currentMotionKey) return 0;
    const motion = this.motions.get(this.currentMotionKey);
    if (!motion) return 0;
    const rawDuration = this.motionDurationSec > 0 ? this.motionDurationSec : motion.getDuration();
    const maxSec = rawDuration > 0 ? rawDuration : Math.max(0, timeSec);
    const target = Math.max(0, Math.min(maxSec, timeSec));
    this.motionTimeSec = target;
    this.resetParameters();
    const userTime = (this._motionManager as unknown as { _userTimeSeconds?: number })._userTimeSeconds ?? 0;
    this._model.saveParameters();
    this._motionManager.stopAllMotions();
    motion.setOffsetTime(target);
    motion.setLoopFadeIn(false);
    motion.setLoop(this.currentLoop);
    this._motionManager.startMotionPriority(motion, false, 3);
    const entries = this._motionManager.getCubismMotionQueueEntries();
    for (const entry of entries) {
      motion.setupMotionQueueEntry(entry, userTime);
      entry.setFadeInStartTime(userTime - 1000);
    }
    this.update(0);
    return target;
  }

  /** 获取当前动作的实时播放时间（秒）。 */
  getMotionTime(): number { return this.motionTimeSec; }

  /** 获取当前动作的总时长（秒）。 */
  getMotionDuration(): number { return this.motionDurationSec; }

  /** 读取当前帧偏离默认值的参数键值对，附带给 AI 定位问题关键帧。 */
  getActiveParameters(): Record<string, number> {
    const out: Record<string, number> = {};
    const count = this._model.getParameterCount();
    for (let i = 0; i < count; i += 1) {
      const def = this._model.getParameterDefaultValue(i);
      const val = this._model.getParameterValueByIndex(i);
      if (Math.abs(val - def) > 0.005) {
        const id = this._model.getParameterId(i).getString();
        out[id] = Number(val.toFixed(3));
      }
    }
    return out;
  }

  expression(name: string): void {
    const motion = this.expressions.get(name);
    if (!motion) throw new Error(`表情不存在：${name}`);
    this._expressionManager.startMotion(motion, false);
  }

  /** save/load 参数隔离动作、表情、物理叠加，沿用官方 Sample 的标准求值链。 */
  update(dt: number): void {
    this._model.loadParameters();
    const changed = this._motionManager.updateMotion(this._model, dt);
    this._model.saveParameters();
    if (dt > 0 && this.currentMotionKey && this.motionDurationSec > 0) {
      const next = this.motionTimeSec + dt;
      this.motionTimeSec = this.currentLoop ? next % this.motionDurationSec : Math.min(this.motionDurationSec, next);
    }
    this._opacity = this._model.getModelOapcity();
    if (!changed && this._eyeBlink) this._eyeBlink.updateParameters(this._model, dt);
    this._expressionManager.updateMotion(this._model, dt);
    if (this._physics) this._physics.evaluate(this._model, dt);
    if (this._pose) this._pose.updateParameters(this._model, dt);
    this._model.update();
  }

  /** 复制有限的真实结构，不把可写 Core / Framework 实例交给检查 UI。 */
  inspectionSnapshot(textures?: string[], meta?: CubismMeta): RuntimeSnapshot {
    return cubismSnapshot(this._model, textures, meta);
  }

  /** 参数预览只改内存中的 Core 值并重新求值网格，等同编辑器里拖参数看关键形。 */
  setParameter(index: number, value: number): void {
    this._model.setParameterValueByIndex(index, value);
    this._model.update();
  }

  /** 在检查模式下切换 Part 不透明度并立即刷新各 Drawable 动态可见性与渲染态。 */
  setPartOpacity(index: number, opacity: number): void {
    this._model.setPartOpacityByIndex(index, opacity);
    this._model.update();
  }

  resetParameters(): void {
    for (let i = 0; i < this._model.getParameterCount(); i++) {
      const def = this._model.getParameterDefaultValue(i);
      this._model.setParameterValueByIndex(i, def);
    }
    this._model.update();
  }

  get matrix() { return this._modelMatrix; }
  get valid() { return Boolean(this._model); }

  override release(): void {
    this._motionManager.stopAllMotions();
    this._expressionManager.stopAllMotions();
    for (const motion of this.motions.values()) ACubismMotion.delete(motion);
    for (const motion of this.expressions.values()) ACubismMotion.delete(motion);
    this.motions.clear();
    this.expressions.clear();
    this.settings?.release();
    super.release();
  }
}

const runtimeContract: Live2DRuntimeModule<CubismModelSettingJson> = {
  acquireFramework,
  CubismModelSettingJson,
  CubismMatrix44,
  OfficialModel,
};
void runtimeContract;
