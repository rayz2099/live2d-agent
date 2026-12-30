import type {
  InspectBridge,
  InspectHandle,
  InspectView,
  KeyframeCapture,
  PlaybackState,
} from "../../src/inspection/types";
import type { Player } from "./asset-player";
import {
  assetUrl,
  node,
  readBytes,
  readJson,
  readText,
  stylesheet,
  type PlayerAsset,
  type PlayerUI,
} from "./common";
import { createOverlay, type OverlayHandle } from "./inspect-overlay";
import { spineSnapshot, type SpineVersion } from "./inspect-snapshot";
import {
  attachSpineControls,
  spinePhaseTime,
  type SpineControlsHandle,
} from "./spine-controls";
import {
  loadSpinePlayer,
  type SpineAlphaConfig,
  type SpinePlayerInstance,
} from "./vendor-types";

export { spinePhaseTime };

interface SpineJsonHeader {
  skeleton?: { spine?: string };
}

/** 扩展官方检查句柄：补充工作台动态切换动作、检查模式开关与多骨骼测试偏转读取。 */
export interface SpineInspectHandle extends InspectHandle {
  setAnimation(name: string, loop?: boolean): void;
  getBonePoseOffsets(): Record<string, number>;
  setInspectMode(enabled: boolean): void;
}

/** 供 Spine 三栏工作台直接使用的强类型播放器句柄，不改动跨模块共享的 Player 契约。 */
export interface SpinePlayerHandle extends Player {
  setAnimation(name: string, loop?: boolean): void;
  getBonePoseOffsets(): Record<string, number>;
  setInspectMode(enabled: boolean): void;
}

export type SpineWorkbenchAsset = PlayerAsset & {
  revision?: string;
  initialMode?: "play" | "inspect";
};

/** Spine 二进制的版本位于 8 字节 hash 后的长度前缀字符串，不能靠文件名猜版本。 */
export function binaryVersion(buffer: ArrayBuffer): string {
  const data = new Uint8Array(buffer);
  let pos = 8;
  let size = 0;
  let shift = 0;
  for (;;) {
    if (pos >= data.length || shift > 28) throw new Error("Spine 二进制版本头无效");
    const part = data[pos++]!;
    size |= (part & 127) << shift;
    if (!(part & 128)) break;
    shift += 7;
  }
  if (size < 2 || size > 80 || pos + size - 1 > data.length) {
    throw new Error("Spine 二进制缺少版本字符串");
  }
  return new TextDecoder().decode(data.subarray(pos, pos + size - 1));
}

export function runtimeVersion(version: string | undefined): SpineVersion {
  const match = /^(4\.[23])(?:\.|$)/.exec(version ?? "");
  if (!match) {
    throw new Error(`不支持的 Spine 版本 ${version || "未知"}；仅部署官方 4.2 / 4.3，不跨版本尝试`);
  }
  return match[1] as SpineVersion;
}

/** atlas 的顶层非属性行是纹理页；预先验证 URL，确保官方运行时不会发出外站请求。 */
export function atlasPages(text: string): string[] {
  const pages: string[] = [];
  let page = true;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) {
      page = true;
      continue;
    }
    if (page) {
      if (line.includes(":")) throw new Error(`atlas 页名不合法或使用了不支持的全局头：${line}`);
      pages.push(line);
      page = false;
    }
  }
  if (!pages.length) throw new Error("atlas 未包含纹理页");
  return pages;
}

/** Atlas规范省略pma表示false；Player默认true不能直接沿用，否则straight-alpha切边会被加亮。 */
export function atlasPremultipliedAlpha(text: string): boolean {
  const pages: boolean[] = [];
  let nextPage = true;
  let header = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) {
      nextPage = true;
      header = false;
      continue;
    }
    if (nextPage) {
      if (line.includes(":")) throw new Error("atlas页面头非法");
      pages.push(false);
      nextPage = false;
      header = true;
      continue;
    }
    if (!line.includes(":")) {
      header = false;
      continue;
    }
    if (header && line.startsWith("pma:")) {
      const value = line.slice(4).trim();
      if (value !== "true" && value !== "false") throw new Error("atlas pma只能为true或false");
      pages[pages.length - 1] = value === "true";
    }
  }
  if (!pages.length) throw new Error("atlas未包含纹理页");
  if (new Set(pages).size !== 1) throw new Error("同一Player不支持混合PMA与straight-alpha纹理页，请统一导出设置");
  return pages[0]!;
}

/** 4.2需要全局混合开关；4.3已在纹理上传时按page.pma处理，不能注入不存在的配置。 */
export function spineAlphaConfig(version: SpineVersion, atlas: string): SpineAlphaConfig {
  return version === "4.2" ? { premultipliedAlpha: atlasPremultipliedAlpha(atlas) } : {};
}

const DEFAULT_ANIMATION_PRIORITY = [
  "walk",
  "run",
  "trot-front",
  "idle",
  "idle-front",
  "flying",
  "dance",
  "dress-up",
  "roar",
  "animation",
  "wave",
  "blink",
] as const;

/** 跳过 duration<=0 的静态切换动作，优先选中能开屏自然播放的代表性循环动画。 */
export function pickDefaultAnimation(
  animations: ReadonlyArray<{ name: string; duration: number }>,
): string | undefined {
  if (!animations.length) return undefined;
  const active = animations.filter((anim) => anim.duration > 0);
  if (!active.length) return animations[0]?.name;

  // 先匹配顶级完整动画名，避免局部子目录动画（如 interactive/head/idle）抢占主动作。
  for (const target of DEFAULT_ANIMATION_PRIORITY) {
    const exact = active.find((anim) => anim.name.toLowerCase() === target);
    if (exact) return exact.name;
  }
  for (const target of DEFAULT_ANIMATION_PRIORITY) {
    const byTail = active.find((anim) => {
      const lower = anim.name.toLowerCase();
      const slash = lower.lastIndexOf("/");
      if (slash < 0) return false;
      const tail = lower.slice(slash + 1);
      return tail === target;
    });
    if (byTail) return byTail.name;
  }
  return active[0]?.name;
}

/** 排除 PathAttachment 等非渲染辅助曲线，避免把仅含路径引导的皮肤误算作主体皮肤。 */
function isRenderableAttachment(att: unknown): boolean {
  if (!att || typeof att !== "object") return false;
  const item = att as {
    regionUVs?: unknown;
    uvs?: unknown;
    sequence?: unknown;
    lengths?: unknown;
    endSlot?: unknown;
  };
  if (item.lengths !== undefined || item.endSlot !== undefined) return false;
  if (item.regionUVs !== undefined || item.uvs !== undefined) return true;
  if (item.sequence !== undefined && item.sequence !== null) return true;
  const ctor = (att as { constructor?: { name?: string } }).constructor;
  const ctorName = ctor?.name;
  return ctorName === "RegionAttachment" || ctorName === "MeshAttachment";
}

/** 统计皮肤内的可渲染部件数，以附件完整性而非名称下标挑选默认皮肤。 */
function countRenderableAttachments(
  skin: { getAttachments(): Array<{ attachment?: unknown }> },
): number {
  let count = 0;
  for (const entry of skin.getAttachments()) {
    if (isRenderableAttachment(entry.attachment)) count += 1;
  }
  return count;
}

/** 多皮肤模型中 default 常仅含通用底座或路径引导，自动挑选最完整的角色皮肤展示。 */
export function pickDefaultSkin(
  skins: ReadonlyArray<{ name: string; getAttachments(): Array<{ attachment?: unknown }> }>,
): string | undefined {
  if (!skins.length) return undefined;
  if (skins.length === 1) return skins[0]?.name;

  const scored = skins.map((skin) => ({
    name: skin.name,
    count: countRenderableAttachments(skin),
  }));
  const defaultEntry = scored.find((item) => item.name === "default");
  const defaultCount = defaultEntry ? defaultEntry.count : 0;
  const richer = scored.filter((item) => item.name !== "default" && item.count > defaultCount);
  if (!richer.length) return defaultEntry ? defaultEntry.name : skins[0]?.name;

  const fullSkins = richer.filter((item) => item.name.startsWith("full-skins/"));
  const pool = fullSkins.length ? fullSkins : richer;
  let best = pool[0]!;
  for (const candidate of pool) {
    if (candidate.count > best.count) best = candidate;
  }
  return best.name;
}

/** 同步控件栏动画与皮肤下拉框的选中值，避免默认播放与选择器显示不一致。 */
export function syncSpineSelectValues(
  controlsEl: HTMLElement,
  selectedAnim: string | undefined,
  selectedSkin: string | undefined,
): void {
  if (selectedAnim) {
    const animSelect = controlsEl.querySelector<HTMLSelectElement>('select[aria-label="动画"]');
    if (animSelect && animSelect.value !== selectedAnim) animSelect.value = selectedAnim;
  }
  if (selectedSkin) {
    const skinSelect = controlsEl.querySelector<HTMLSelectElement>('select[aria-label="皮肤"]');
    if (skinSelect && skinSelect.value !== selectedSkin) skinSelect.value = selectedSkin;
  }
}

interface MountOptions {
  initialInspect?: boolean;
  revision?: string;
}

/** 在单个 WebGL Player 实例内统筹播放、动态覆盖层、骨骼压力测试与关键帧导出。 */
async function mountInternal(
  ui: PlayerUI,
  asset: PlayerAsset,
  bridge: InspectBridge | undefined,
  opts: MountOptions,
): Promise<SpineInspectHandle | undefined> {
  if (!asset.atlas) throw new Error("缺少 atlas 路径，不能渲染真实 Spine 纹理");
  const entry = assetUrl(asset, asset.entry);
  const isJson = /\.json$/i.test(asset.entry);
  let version: string | undefined;
  if (isJson) {
    const doc = await readJson<SpineJsonHeader>(entry, ui.signal);
    version = doc.skeleton?.spine;
  } else {
    const bin = await readBytes(entry, ui.signal);
    version = binaryVersion(bin);
  }
  const major = runtimeVersion(version);
  if (asset.version && runtimeVersion(asset.version) !== major) {
    throw new Error(`目录版本 ${asset.version} 与骨骼版本 ${version} 不一致`);
  }

  const atlas = assetUrl(asset, asset.atlas);
  const atlasText = await readText(atlas, ui.signal);
  const dir = asset.atlas.includes("/") ? asset.atlas.slice(0, asset.atlas.lastIndexOf("/") + 1) : "";
  const pages = atlasPages(atlasText);
  const alphaConfig = spineAlphaConfig(major, atlasText);
  const textures: string[] = [];
  for (const page of pages) {
    if (/^[\/]|^[a-z][a-z\d+.-]*:|%/i.test(page)) {
      throw new Error(`atlas 纹理必须是本地相对路径且不得编码：${page}`);
    }
    textures.push(assetUrl(asset, dir + page));
  }
  if (ui.signal.aborted) return undefined;

  const suffix = major === "4.2" ? "42" : "43";
  stylesheet(`/vendor/spine-player-${suffix}.css`);
  const mod = await loadSpinePlayer(major);
  if (ui.signal.aborted) return undefined;

  let player: SpinePlayerInstance | null = null;
  let lost = false;
  let disposed = false;
  let firstSkeletonFrameDrawn = false;
  let raf = 0;

  let overlay: OverlayHandle | undefined;
  let pendingView: InspectView = { selected: null, mesh: false, bones: false };
  let controls: SpineControlsHandle | undefined;
  let togglePauseFn: (() => boolean) | undefined;
  let setPausedFn: ((next: boolean) => boolean) | undefined;
  let seekFn: ((timeSec: number) => number) | undefined;
  let getPlaybackStateFn: (() => PlaybackState) | undefined;
  let getSelectedMotionFn: (() => { key: string; label: string; duration: number } | null) | undefined;
  let setAnimationFn: ((name: string, loop?: boolean) => void) | undefined;
  let poseFn: ((name: string, degrees: number) => void) | undefined;
  let resetPoseFn: (() => void) | undefined;
  let getPoseOffsetsFn: (() => Record<string, number>) | undefined;
  let setInspectModeFn: ((enabled: boolean) => void) | undefined;

  const destroy = () => {
    cancelAnimationFrame(raf);
    overlay?.destroy();
    if (!player) return;
    disposed = true;
    const canvas = player.canvas;
    const gl = player.context?.gl;
    player.dispose();
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
    canvas?.remove();
    player = null;
  };
  ui.cleanup(destroy);

  const handle: SpineInspectHandle = {
    update(next) {
      pendingView = next;
      overlay?.update(next);
    },
    destroy() {
      overlay?.destroy();
    },
    togglePause: () => (togglePauseFn ? togglePauseFn() : false),
    setPaused: (next) => (setPausedFn ? setPausedFn(next) : next),
    seekMotion: (time) => {
      if (!seekFn) throw new Error("Spine 播放器尚未就绪，不能定位关键帧");
      return seekFn(time);
    },
    getPlaybackState: () =>
      getPlaybackStateFn
        ? getPlaybackStateFn()
        : { paused: false, timeSec: 0, durationSec: 0, motionKey: null, motionLabel: null },
    getSelectedMotion: () => (getSelectedMotionFn ? getSelectedMotionFn() : null),
    setAnimation(name, loop = true) {
      if (!setAnimationFn) throw new Error("Spine 播放器尚未就绪，不能切换动作");
      setAnimationFn(name, loop);
    },
    captureKeyframe: async () => {
      if (!controls) throw new Error("Spine 播放器尚未就绪，无法截取关键帧");
      return controls.captureKeyframe();
    },
    exportMotionVideo: async () => {
      if (!controls) throw new Error("Spine 播放器尚未就绪，无法导出动作视频");
      await controls.exportMotionVideo();
    },
    setBoneRotation(name, degrees) {
      if (!poseFn) throw new Error("骨骼压力检查尚未就绪或不是4.2");
      poseFn(name, degrees);
    },
    resetBonePose() {
      if (!resetPoseFn) throw new Error("骨骼压力检查尚未就绪或不是4.2");
      resetPoseFn();
    },
    getBonePoseOffsets: () => (getPoseOffsetsFn ? getPoseOffsetsFn() : {}),
    setInspectMode(enabled) {
      if (!setInspectModeFn) throw new Error("Spine 播放器尚未就绪，不能切换检查模式");
      setInspectModeFn(enabled);
    },
  };

  const instance = new mod.SpinePlayer(ui.stage, {
    skeleton: entry,
    atlas,
    showControls: false,
    showLoading: false,
    alpha: true,
    ...alphaConfig,
    backgroundColor: "#00000000",
    preserveDrawingBuffer: true,
    viewport: { transitionTime: 0 },
    draw: () => {
      firstSkeletonFrameDrawn = true;
    },
    success: (active) => {
      if (ui.signal.aborted) {
        active.dispose();
        return;
      }
      player = active;
      const skeleton = active.skeleton;
      const animState = active.animationState;
      const canvas = active.canvas;
      if (!skeleton || !animState || !canvas) {
        ui.error(new Error("官方 Spine Player 未初始化骨架画布"));
        return;
      }

      const animations = skeleton.data.animations;
      const skins = skeleton.data.skins;
      let selected = pickDefaultAnimation(animations);
      let currentSkin = pickDefaultSkin(skins);
      let loop = true;
      let inspectMode = opts.initialInspect ?? Boolean(bridge);
      const poseOffsets = new Map<string, number>();

      const resetSkeletonPose = () => {
        if (major === "4.3") skeleton.setupPose?.();
        else skeleton.setToSetupPose?.();
      };

      const applySkin = (name?: string) => {
        if (!name) return;
        currentSkin = name;
        skeleton.setSkinByName(name);
        if (major === "4.3") skeleton.setupPoseSlots?.();
        else skeleton.setSlotsToSetupPose?.();
      };

      applySkin(currentSkin);
      resetSkeletonPose();
      skeleton.updateWorldTransform(1);
      // 记录 setup pose 下每根骨骼的初始局部角，用于 ±90° 关节压力偏转累加与回显。
      const baseRotations = new Map(skeleton.bones.map((b) => [b.data.name, b.rotation ?? 0]));

      let lastPublish = 0;
      const publishSnapshot = (publishToBridge: boolean) => {
        if (!bridge && !overlay) return;
        const snap = spineSnapshot(skeleton, major, pages, textures);
        overlay?.setSnapshot(snap);
        if (publishToBridge && bridge) {
          lastPublish = performance.now();
          bridge.publish(snap);
        }
      };

      if (bridge) {
        const getMatrix = () => (firstSkeletonFrameDrawn ? active.sceneRenderer?.camera.projectionView.values : undefined);
        // 非检查态下点击画布用于暂停/继续播放，避免同时触发部件拾取造成误选中。
        const guardBridge: InspectBridge = {
          publish: (snap) => bridge.publish(snap),
          select: (id) => {
            if (inspectMode) bridge.select(id);
          },
        };
        overlay = createOverlay(ui, canvas, getMatrix, guardBridge);
        overlay.update(pendingView);
      }

      const syncCursor = () => {
        canvas.style.cursor = inspectMode ? "crosshair" : "pointer";
        canvas.title = inspectMode ? "点击画布点选骨骼或网格附件" : "点击画布暂停 / 继续播放";
      };

      const setPausedState = (next: boolean) => {
        if (next) active.pause();
        else active.play();
        if (next) {
          skeleton.updateWorldTransform(1);
          publishSnapshot(true);
        }
        controls?.syncUi();
        controls?.notifyPlayback();
        return Boolean(active.paused);
      };

      const buildPlaybackState = (): PlaybackState => {
        const animDur = selected ? (animations.find((a) => a.name === selected)?.duration ?? 0) : 0;
        const trackTime = animState.tracks?.[0]?.trackTime ?? 0;
        const timeSec = inspectMode ? 0 : spinePhaseTime(trackTime, animDur, loop);
        return {
          paused: Boolean(active.paused) || inspectMode,
          timeSec: Number(timeSec.toFixed(3)),
          durationSec: Number(animDur.toFixed(2)),
          motionKey: selected ?? null,
          motionLabel: selected ?? null,
        };
      };

      const enterInspectMode = (enabled: boolean) => {
        inspectMode = enabled;
        poseOffsets.clear();
        resetSkeletonPose();
        applySkin(currentSkin);
        if (enabled) {
          active.pause();
          animState.clearTracks();
          skeleton.updateWorldTransform(1);
          ui.status(`结构检查 · Spine ${major} 初始姿态`);
        } else if (selected) {
          active.setAnimation(selected, loop);
          animState.apply(skeleton);
          skeleton.updateWorldTransform(1);
          active.play();
          ui.status(`官方 Spine ${major} 运行时 · ${animations.length} 个动画 · ${skins.length} 个皮肤`);
        } else {
          skeleton.updateWorldTransform(1);
          active.pause();
          ui.status(`官方 Spine ${major} 运行时 · 无动画，仅静态绑定姿态`);
        }
        syncCursor();
        publishSnapshot(true);
        controls?.syncUi();
        controls?.notifyPlayback();
      };

      setInspectModeFn = enterInspectMode;
      togglePauseFn = () => {
        if (inspectMode) return true;
        return setPausedState(!active.paused);
      };
      setPausedFn = (next) => {
        if (inspectMode && !next) enterInspectMode(false);
        return setPausedState(next);
      };
      getPlaybackStateFn = () => buildPlaybackState();
      getSelectedMotionFn = () => {
        if (!selected) return null;
        const duration = animations.find((a) => a.name === selected)?.duration ?? 0;
        return { key: selected, label: selected, duration };
      };

      const applyAnimation = (name: string, nextLoop: boolean) => {
        if (!animations.some((a) => a.name === name)) {
          throw new Error(`未知 Spine 动画：${name}`);
        }
        selected = name;
        loop = nextLoop;
        inspectMode = false;
        poseOffsets.clear();
        animState.clearTracks();
        resetSkeletonPose();
        applySkin(currentSkin);
        active.setAnimation(name, loop);
        animState.apply(skeleton);
        skeleton.updateWorldTransform(1);
        active.play();
        syncCursor();
        publishSnapshot(true);
        controls?.setAnimationSelected(name);
      };
      setAnimationFn = (name, nextLoop = loop) => applyAnimation(name, nextLoop);

      // 每次定位重建当前轨道，清除累计时钟与混合状态，禁止旧循环时间污染反馈。
      seekFn = (time) => {
        const duration = buildPlaybackState().durationSec;
        if (!selected || !Number.isFinite(time) || time < 0 || time > duration) {
          throw new Error(`定位时间必须在 0–${duration} 秒内`);
        }
        if (inspectMode) {
          inspectMode = false;
          poseOffsets.clear();
          syncCursor();
        }
        active.pause();
        animState.clearTracks();
        resetSkeletonPose();
        applySkin(currentSkin);
        active.setAnimation(selected, loop);
        const track = animState.tracks?.[0];
        if (!track) throw new Error("Spine 动作轨道未创建");
        track.trackTime = time;
        animState.apply(skeleton);
        skeleton.updateWorldTransform(1);
        publishSnapshot(true);
        controls?.syncUi();
        controls?.notifyPlayback();
        return time;
      };

      if (major === "4.2") {
        poseFn = (name, degrees) => {
          if (!Number.isFinite(degrees) || Math.abs(degrees) > 90) {
            throw new Error("临时检查角度必须在±90度以内");
          }
          if (!inspectMode) enterInspectMode(true);
          const bone = skeleton.bones.find((b) => b.data.name === name);
          if (!bone || !baseRotations.has(name)) throw new Error("未知检查骨骼");
          bone.rotation = baseRotations.get(name)! + degrees;
          if (Math.abs(degrees) < 1e-3) poseOffsets.delete(name);
          else poseOffsets.set(name, degrees);
          skeleton.updateWorldTransform(1);
          publishSnapshot(true);
        };
        resetPoseFn = () => {
          poseOffsets.clear();
          resetSkeletonPose();
          applySkin(currentSkin);
          skeleton.updateWorldTransform(1);
          publishSnapshot(true);
        };
      }
      getPoseOffsetsFn = () => Object.fromEntries(poseOffsets);

      controls = attachSpineControls(ui, asset, {
        getAnimations: () => animations.map((a) => ({ name: a.name, duration: a.duration })),
        getSkins: () => skins.map((s) => ({ name: s.name })),
        getSelectedAnimation: () => selected,
        setSelectedAnimation: (name, nextLoop) => applyAnimation(name, nextLoop),
        selectSkin: (name) => {
          applySkin(name);
          if (!inspectMode) animState.apply(skeleton);
          skeleton.updateWorldTransform(1);
          publishSnapshot(true);
        },
        isPaused: () => Boolean(active.paused) || inspectMode,
        setPaused: (next) => {
          if (inspectMode) return true;
          return setPausedState(next);
        },
        getLoop: () => loop,
        setLoop: (next) => {
          loop = next;
        },
        setSpeed: (speed) => {
          active.speed = speed;
        },
        seekTime: (t) => seekFn!(t),
        getPlaybackState: buildPlaybackState,
        getBonePoseOffsets: () => Object.fromEntries(poseOffsets),
        getInspectMode: () => inspectMode,
        getRevision: () => opts.revision ?? (asset as { revision?: string }).revision,
        getCanvas: () => active.canvas,
        getOverlayCanvas: () => {
          if (!overlay) return null;
          // 截图前强制更新骨架世界矩阵并同步刷新 2D 覆盖层，防止停帧瞬间的异步 RAF 滞后。
          skeleton.updateWorldTransform(1);
          publishSnapshot(false);
          return overlay.flushForCapture();
        },
        getOverlayFlags: () => ({ bones: pendingView.bones, mesh: pendingView.mesh }),
        getStage: () => ui.stage,
      });
      syncSpineSelectValues(ui.controls, selected, currentSkin);

      canvas.addEventListener(
        "click",
        () => {
          if (inspectMode || !animations.length) return;
          setPausedState(!active.paused);
        },
        { signal: ui.signal },
      );

      // 初始化初始姿态：仅在非检查模式且存在动画时启动播放，否则保持 setup pose 暂停。
      if (inspectMode || !selected) {
        active.pause();
        animState.clearTracks();
        resetSkeletonPose();
        applySkin(currentSkin);
        skeleton.updateWorldTransform(1);
      } else {
        active.setAnimation(selected, loop);
        animState.apply(skeleton);
        skeleton.updateWorldTransform(1);
        active.play();
      }
      syncCursor();
      publishSnapshot(true);
      controls.syncUi();
      controls.notifyPlayback();
      // loadSkeleton 会在 success 返回后才补全空动画视口，微任务触发首帧重绘以同步相机矩阵。
      queueMicrotask(() => {
        if (disposed || ui.signal.aborted) return;
        if (ui.stage.clientWidth > 0 && ui.stage.clientHeight > 0) {
          active.drawFrame?.(false);
        }
      });

      let lastNotify = performance.now();
      const tick = (now: number) => {
        if (disposed || ui.signal.aborted) return;
        raf = requestAnimationFrame(tick);
        if (inspectMode || active.paused) return;
        if (now - lastNotify >= 100) {
          lastNotify = now;
          controls?.syncUi();
          controls?.notifyPlayback();
        }
        // 播放期间同步更新覆盖层世界顶点，使动态骨骼线与变形网格紧贴动作画面。
        if (overlay && (pendingView.bones || pendingView.mesh || pendingView.selected)) {
          publishSnapshot(now - lastPublish >= 160);
        }
      };
      raf = requestAnimationFrame(tick);

      if (inspectMode) {
        ui.status(`结构检查 · Spine ${major} 初始姿态`);
      } else {
        const animText = animations.length ? `${animations.length} 个动画` : "无动画，仅静态绑定姿态";
        ui.status(`官方 Spine ${major} 运行时 · 导出 ${version} · ${animText} · ${skins.length} 个皮肤`);
      }
    },
    error: (_active, message) => {
      if (!lost) ui.error(new Error(`官方 Spine ${major}：${message}`));
      queueMicrotask(destroy);
    },
  });
  if (!disposed) player = instance;

  if (typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver(() => {
      if (disposed || ui.signal.aborted || !player?.skeleton) return;
      if (ui.stage.clientWidth > 0 && ui.stage.clientHeight > 0) {
        player.drawFrame?.(false);
      }
    });
    ro.observe(ui.stage);
    ui.cleanup(() => ro.disconnect());
  }

  instance.canvas?.addEventListener(
    "webglcontextlost",
    (ev) => {
      ev.preventDefault();
      if (disposed || ui.signal.aborted) return;
      lost = true;
      ui.error(new Error("WebGL 上下文已丢失，请重新打开资源"));
      destroy();
    },
    { signal: ui.signal },
  );

  return handle;
}

/** 保持与 asset-player 兼容的标准挂载入口。 */
export async function mount(
  ui: PlayerUI,
  asset: PlayerAsset,
  bridge?: InspectBridge,
): Promise<InspectHandle | undefined> {
  return mountInternal(ui, asset, bridge, {});
}
