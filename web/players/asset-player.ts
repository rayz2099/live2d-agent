import type { InspectBridge, InspectHandle, InspectView, KeyframeCapture, PlaybackState } from "../../src/inspection/types";
import { node, stylesheet, type PlayerAsset, type PlayerUI } from "./common";
import { mount as mountLive2d } from "./live2d";
import { mount as mountSpine } from "./spine";

/** 普通播放只用 destroy；结构检查与视频导出暴露视图同步、参数预览和动作录制接口。 */
export interface Player {
  destroy(): void;
  update(view: InspectView): void;
  setParam(index: number, value: number): void;
  resetParams(): void;
  setPartOpacity(index: number, value: number): void;
  exportMotionVideo(): Promise<void>;
  getSelectedMotion(): { key: string; label: string; duration: number } | null;
  togglePause(): boolean | null;
  setPaused(paused: boolean): boolean | null;
  seekMotion(timeSec: number): number | null;
  getPlaybackState(): PlaybackState | null;
  captureKeyframe(): Promise<KeyframeCapture>;
  setBoneRotation?(name: string, degrees: number): void;
  resetBonePose?(): void;
}

const mounts = new WeakMap<HTMLElement, Player>();

/**
 * 异步加载与挂载寿命分离，让快速切换资源也能立即销毁尚未加载完的播放器。
 * 传入 bridge 时进入结构检查模式：暂停播放，由检查面板驱动选择、覆盖层与参数预览。
 */
export async function mountAssetPlayer(
  container: HTMLElement,
  asset: PlayerAsset,
  bridge?: InspectBridge,
): Promise<Player> {
  mounts.get(container)?.destroy();
  stylesheet("/css/player.css");
  const ctrl = new AbortController();
  const root = node("section", "asset-player");
  const title = node("h3", "asset-player-title", asset.name);
  const initText = asset.compiledPreview ? "正在编译源工程并加载预览（首次约需数秒）…" : "正在加载资源…";
  const status = node("p", "asset-player-status", initText);
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  const controls = node("div", "asset-player-controls");
  const stage = node("div", "asset-player-stage");
  const details = node("div", "asset-player-details");
  root.append(title, status, controls, stage, details);
  if (asset.issues.length) {
    const issues = node("ul", "asset-player-issues");
    for (const issue of asset.issues) issues.append(node("li", "", issue));
    details.append(issues);
  }
  container.replaceChildren(root);

  const cleaners: Array<() => void> = [];
  const ui: PlayerUI = {
    stage,
    controls,
    details,
    signal: ctrl.signal,
    status(text) {
      if (!ctrl.signal.aborted) status.textContent = text;
    },
    error(err) {
      if (ctrl.signal.aborted) return;
      const msg = err instanceof Error ? err.message : String(err);
      status.textContent = `预览失败：${msg}`;
      status.dataset.state = "error";
      for (const item of controls.querySelectorAll<HTMLButtonElement | HTMLSelectElement>("button, select")) {
        item.disabled = true;
      }
    },
    cleanup(fn) {
      if (ctrl.signal.aborted) fn();
      else cleaners.push(fn);
    },
  };

  // 播放器异步就绪；就绪前收到的视图状态先记住，就绪后补发。
  let handle: InspectHandle | undefined;
  let view: InspectView | undefined;
  const disposable: Player = {
    update(next) { view = next; handle?.update(next); },
    setParam(index, value) { handle?.setParam?.(index, value); },
    resetParams() { handle?.resetParams?.(); },
    setPartOpacity(index, value) { handle?.setPartOpacity?.(index, value); },
    async exportMotionVideo() {
      if (!handle?.exportMotionVideo) throw new Error("当前播放器未准备好动作视频导出");
      await handle.exportMotionVideo();
    },
    getSelectedMotion() { return handle?.getSelectedMotion?.() ?? null; },
    togglePause() { return handle?.togglePause?.() ?? null; },
    setPaused(paused) { return handle?.setPaused?.(paused) ?? null; },
    seekMotion(timeSec) { return handle?.seekMotion?.(timeSec) ?? null; },
    getPlaybackState() { return handle?.getPlaybackState?.() ?? null; },
    async captureKeyframe() {
      if (!handle?.captureKeyframe) throw new Error("当前播放器不支持关键帧截取");
      return handle.captureKeyframe();
    },
    setBoneRotation(name, degrees) {
      if (!handle?.setBoneRotation) throw new Error("当前播放器不支持骨骼压力姿态检查");
      handle.setBoneRotation(name, degrees);
    },
    resetBonePose() {
      if (!handle?.resetBonePose) throw new Error("当前播放器不支持恢复骨骼检查姿态");
      handle.resetBonePose();
    },
    destroy() {
      if (ctrl.signal.aborted) return;
      ctrl.abort();
      handle?.destroy();
      for (const clean of cleaners.reverse()) {
        try {
          clean();
        } catch (err) {
          console.warn("播放器释放失败", err);
        }
      }
      root.remove();
      if (mounts.get(container) === disposable) mounts.delete(container);
    },
  };
  mounts.set(container, disposable);

  Promise.resolve().then(async () => {
    let value: InspectHandle | undefined;
    if (asset.kind === "live2d") value = await mountLive2d(ui, asset, bridge);
    else if (asset.kind === "spine") value = await mountSpine(ui, asset, bridge);
    else throw new Error(`不支持的资源类型：${String(asset.kind)}`);
    if (ctrl.signal.aborted) {
      value?.destroy();
      return;
    }
    handle = value;
    if (view) handle?.update(view);
  }).catch(ui.error);

  return disposable;
}
