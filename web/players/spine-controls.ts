import type { KeyframeCapture, PlaybackState } from "../../src/inspection/types";
import {
  button,
  captureCanvasPngBlob,
  captureStagePngBlob,
  choice,
  recordCanvasVideo,
  resolveStageBackground,
  triggerBlobDownload,
  type PlayerAsset,
  type PlayerUI,
  type StageCaptureBg,
} from "./common";

/** Spine 播放器控制面板回调集合：把时间轴、视频录制与关键帧截图与播放器主循环解耦，控制单文件体积。 */
export interface SpineControlsCallbacks {
  getAnimations(): Array<{ name: string; duration: number }>;
  getSkins(): Array<{ name: string }>;
  getSelectedAnimation(): string | undefined;
  setSelectedAnimation(name: string, loop: boolean): void;
  selectSkin(name: string): void;
  isPaused(): boolean;
  setPaused(paused: boolean): boolean;
  getLoop(): boolean;
  setLoop(loop: boolean): void;
  setSpeed(speed: number): void;
  seekTime(timeSec: number): number;
  getPlaybackState(): PlaybackState;
  getBonePoseOffsets(): Record<string, number>;
  getInspectMode(): boolean;
  getRevision(): string | undefined;
  getCanvas(): HTMLCanvasElement | null;
  getOverlayCanvas?(): HTMLCanvasElement | null;
  getOverlayFlags?(): { bones: boolean; mesh: boolean };
  getStage?(): HTMLElement | null;
}

export interface SpineControlsHandle {
  syncUi(): void;
  notifyPlayback(): void;
  captureKeyframe(): Promise<KeyframeCapture>;
  exportMotionVideo(): Promise<void>;
  setAnimationSelected(name: string): void;
}

/** 反馈时间表示循环内相位而非累计播放时长，避免把第20轮误写成40秒动作。 */
export function spinePhaseTime(time: number, duration: number, loop: boolean): number {
  if (!Number.isFinite(time) || !Number.isFinite(duration) || duration < 0) {
    throw new Error("Spine 播放时间非法");
  }
  if (!duration) return 0;
  return loop ? ((time % duration) + duration) % duration : Math.min(duration, Math.max(0, time));
}

/** 将覆盖层开关转成显式标注，提示多模态模型截图内含骨骼或网格辅助线。 */
function formatOverlayTag(flags?: { bones: boolean; mesh: boolean }): string {
  if (!flags) return "";
  if (flags.bones && flags.mesh) return "含骨骼线与Mesh网格覆盖层";
  if (flags.bones) return "含骨骼线覆盖层";
  if (flags.mesh) return "含Mesh网格覆盖层";
  return "";
}

/** 根据修订号、播放状态、压力检查偏转角与覆盖层标记生成可直接附带给 AI 的关键帧说明。 */
export function buildSpineKeyframeSummary(options: {
  revision?: string;
  state: PlaybackState;
  inspectMode: boolean;
  boneOffsets: Record<string, number>;
  overlayFlags?: { bones: boolean; mesh: boolean };
}): { activeParams: Record<string, number>; summaryText: string } {
  const { revision, state, inspectMode, boneOffsets, overlayFlags } = options;
  const revTag = revision ? `[Spine revision=${revision}] ` : "";
  const activeParams: Record<string, number> = {};
  const offsetEntries = Object.entries(boneOffsets).filter(([, deg]) => Math.abs(deg) > 1e-3);
  for (const [bone, deg] of offsetEntries) {
    activeParams[`bone:${bone}`] = Number(deg.toFixed(1));
  }
  const overlayTag = formatOverlayTag(overlayFlags);
  const extra = overlayTag ? `，${overlayTag}` : "";
  if (inspectMode) {
    const poseLine = offsetEntries.length
      ? `临时关节偏转：${offsetEntries.map(([b, d]) => `${b}=${d > 0 ? `+${d}` : d}°`).join(", ")}`
      : "绑定姿态（setup pose）";
    const summaryText = `${revTag}已截取 Spine 绑定检查截图（${poseLine}${extra}）。\n请基于这张截图检查绑定权重、接缝与遮挡关系：`;
    return { activeParams, summaryText };
  }
  const desc = state.motionLabel ? `动作「${state.motionLabel}」` : "当前姿态";
  const timeStr = `${state.timeSec.toFixed(2)}s / ${state.durationSec.toFixed(2)}s`;
  const motionAttr = state.motionKey ? `动作=${state.motionKey} 时间=${state.timeSec.toFixed(3)}s` : "动作=setup";
  const summaryText = `${revTag}${motionAttr}。已截取 Spine WebGL 关键帧（${desc}，t = ${timeStr}${extra}）。\n请对照截图检查并修复当前动作：`;
  return { activeParams, summaryText };
}

/** 构造 Spine 底部连续时间轴、逐帧微调、动画/皮肤切换、视频录制与关键帧截图控件条。 */
export function attachSpineControls(
  ui: PlayerUI,
  asset: PlayerAsset,
  cb: SpineControlsCallbacks,
): SpineControlsHandle {
  const animations = cb.getAnimations();
  const skins = cb.getSkins();

  const animOpts = animations.map((item) => ({ label: item.name, value: item.name }));
  const animSelect = choice(ui, "动画", animOpts, (name) => {
    const loop = cb.getLoop();
    cb.setSelectedAnimation(name, loop);
    syncUi();
    notifyPlayback();
  });

  const skinOpts = skins.map((item) => ({ label: item.name, value: item.name }));
  choice(ui, "皮肤", skinOpts, (name) => {
    cb.selectSkin(name);
  });

  const pauseBtn = button(ui, cb.isPaused() ? "继续" : "暂停", () => {
    const nextPaused = !cb.isPaused();
    cb.setPaused(nextPaused);
    syncUi();
    notifyPlayback();
  });
  pauseBtn.disabled = !animations.length;

  const loopBtn = button(ui, cb.getLoop() ? "循环：开" : "循环：关", (item) => {
    const next = !cb.getLoop();
    cb.setLoop(next);
    item.textContent = `循环：${next ? "开" : "关"}`;
    const cur = cb.getSelectedAnimation();
    if (cur) cb.setSelectedAnimation(cur, next);
    syncUi();
    notifyPlayback();
  });
  loopBtn.disabled = !animations.length;

  const replayBtn = button(ui, "重播", () => {
    const cur = cb.getSelectedAnimation();
    if (!cur) return;
    const loop = cb.getLoop();
    cb.setSelectedAnimation(cur, loop);
    cb.setPaused(false);
    syncUi();
    notifyPlayback();
  });
  replayBtn.disabled = !animations.length;

  const stepSeek = (deltaSec: number) => {
    const cur = cb.getSelectedAnimation();
    if (!cur) return;
    const state = cb.getPlaybackState();
    const dur = state.durationSec;
    if (dur <= 0) return;
    const raw = state.timeSec + deltaSec;
    const target = cb.getLoop() ? spinePhaseTime(raw, dur, true) : Math.max(0, Math.min(dur, raw));
    cb.seekTime(target);
  };

  const backBtn = button(ui, "◀ -0.1s", () => stepSeek(-0.1));
  backBtn.disabled = !animations.length;

  const slider = document.createElement("input");
  slider.type = "range";
  slider.className = "asset-player-slider";
  slider.min = "0";
  slider.step = "0.01";
  slider.value = "0";
  slider.setAttribute("aria-label", "关键帧时间轴");
  slider.disabled = !animations.length;

  const timeText = document.createElement("span");
  timeText.className = "asset-player-time";
  timeText.textContent = "0.00s / 0.00s";

  slider.addEventListener(
    "input",
    () => {
      if (!cb.getSelectedAnimation()) return;
      const targetTime = Number(slider.value);
      cb.seekTime(targetTime);
    },
    { signal: ui.signal },
  );

  const timelineWrap = document.createElement("label");
  timelineWrap.className = "asset-player-field asset-player-timeline";
  timelineWrap.append(slider, timeText);
  backBtn.after(timelineWrap);

  const forwardBtn = button(ui, "+0.1s ▶", () => stepSeek(0.1));
  forwardBtn.disabled = !animations.length;

  const speedOpts = [0.25, 0.5, 1, 1.5, 2].map((v) => ({ label: `${v}×`, value: String(v) }));
  const speedSelect = choice(ui, "速度", speedOpts, (val) => {
    const speedVal = Number(val);
    cb.setSpeed(speedVal);
  });
  speedSelect.value = "1";

  const syncUi = () => {
    const state = cb.getPlaybackState();
    const dur = Math.max(0, state.durationSec);
    const cur = Math.min(dur, Math.max(0, state.timeSec));
    pauseBtn.textContent = state.paused ? "继续" : "暂停";
    pauseBtn.disabled = !animations.length || cb.getInspectMode();
    slider.max = String(dur > 0 ? dur : 0.1);
    slider.disabled = !state.motionKey || dur <= 0 || cb.getInspectMode();
    slider.value = cur.toFixed(2);
    timeText.textContent = `${cur.toFixed(2)}s / ${dur.toFixed(2)}s`;
    backBtn.disabled = !state.motionKey || dur <= 0 || cb.getInspectMode();
    forwardBtn.disabled = !state.motionKey || dur <= 0 || cb.getInspectMode();
    loopBtn.disabled = !animations.length || cb.getInspectMode();
    replayBtn.disabled = !animations.length || cb.getInspectMode();
    if (state.motionKey && animSelect.value !== state.motionKey) {
      animSelect.value = state.motionKey;
    }
  };

  const notifyPlayback = () => {
    asset.onPlaybackChange?.(cb.getPlaybackState());
  };

  const captureKeyframe = async (): Promise<KeyframeCapture> => {
    const canvas = cb.getCanvas();
    if (!canvas) throw new Error("Spine 画布未就绪，无法截取关键帧");
    cb.setPaused(true);
    syncUi();
    notifyPlayback();
    // 等待两帧 RAF 保证暂停与骨骼偏转后的最新像素已提交到保留缓冲区的 WebGL 画布。
    await new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())));
    const overlayCanvas = cb.getOverlayCanvas ? cb.getOverlayCanvas() : null;
    const stage = cb.getStage ? cb.getStage() : null;
    const bg: StageCaptureBg = stage ? resolveStageBackground(stage) : "transparent";
    // 仅在提供覆盖层或舞台背景时走离屏合成，保留未传入新回调的旧测试桩行为。
    const blob = overlayCanvas || stage
      ? await captureStagePngBlob({ canvas, overlayCanvas, background: bg })
      : await captureCanvasPngBlob(canvas);
    const state = cb.getPlaybackState();
    const inspectMode = cb.getInspectMode();
    const boneOffsets = cb.getBonePoseOffsets();
    const overlayFlags = cb.getOverlayFlags ? cb.getOverlayFlags() : undefined;
    const revision = cb.getRevision() ?? (asset as { revision?: string }).revision;
    const { activeParams, summaryText } = buildSpineKeyframeSummary({
      revision,
      state,
      inspectMode,
      boneOffsets,
      overlayFlags,
    });
    const capture: KeyframeCapture = {
      blob,
      motionKey: inspectMode ? null : state.motionKey,
      motionLabel: inspectMode ? "绑定检查" : state.motionLabel,
      timeSec: state.timeSec,
      durationSec: state.durationSec,
      activeParams,
      summaryText,
    };
    ui.status(inspectMode ? "已截取绑定检查关键帧" : `已暂停并截取关键帧（${state.motionLabel ?? "姿态"} · ${state.timeSec.toFixed(2)}s）`);
    if (asset.onCaptureKeyframe) await asset.onCaptureKeyframe(capture);
    return capture;
  };

  if (asset.onCaptureKeyframe) {
    button(ui, "📸 截图发给 AI", () => {
      void captureKeyframe().catch(ui.error);
    });
  }

  let videoExporting = false;
  let exportBtn!: HTMLButtonElement;
  const exportMotionVideo = async () => {
    const canvas = cb.getCanvas();
    if (videoExporting || !canvas) {
      if (!canvas) throw new Error("Spine 画布未就绪，不能录制视频");
      return;
    }
    videoExporting = true;
    const curName = cb.getSelectedAnimation() ?? "pose";
    const animDur = animations.find((a) => a.name === curName)?.duration ?? 3;
    const duration = Math.min(30, Math.max(1, animDur));
    const prevInspect = cb.getInspectMode();
    const wasPaused = cb.isPaused();
    exportBtn.disabled = true;
    exportBtn.textContent = `录制中 (${duration.toFixed(1)}s)…`;
    if (cb.getSelectedAnimation() && !prevInspect) {
      cb.setSelectedAnimation(cb.getSelectedAnimation()!, false);
      cb.setPaused(false);
    }
    ui.status(`正在从 Spine WebGL 画布录制「${curName}」（${duration.toFixed(1)} 秒）…`);
    try {
      const recorded = await recordCanvasVideo(canvas, duration, 30, ui.signal);
      if (ui.signal.aborted) return;
      if (asset.onExportMotionVideo) {
        ui.status(`正在保存/转码「${curName}」视频…`);
        await asset.onExportMotionVideo({ ...recorded, motion: curName, duration });
      } else {
        const ext = recorded.mimeType.includes("mp4") ? "mp4" : "webm";
        triggerBlobDownload(recorded.blob, `${asset.name}-${curName}.${ext}`);
      }
      ui.status(`已导出动画视频：${curName}`);
    } finally {
      videoExporting = false;
      if (!prevInspect && cb.getSelectedAnimation()) {
        cb.setSelectedAnimation(cb.getSelectedAnimation()!, cb.getLoop());
        cb.setPaused(wasPaused);
      }
      exportBtn.disabled = false;
      exportBtn.textContent = "导出动作视频";
      syncUi();
      notifyPlayback();
    }
  };

  exportBtn = button(ui, "导出动作视频", () => exportMotionVideo());
  exportBtn.disabled = !cb.getCanvas();

  return {
    syncUi,
    notifyPlayback,
    captureKeyframe,
    exportMotionVideo,
    setAnimationSelected(name: string) {
      animSelect.value = name;
      syncUi();
      notifyPlayback();
    },
  };
}
