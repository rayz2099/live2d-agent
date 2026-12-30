import type { InspectBridge, InspectHandle, KeyframeCapture, PlaybackState } from "../../src/inspection/types";
import {
  assetUrl,
  button,
  captureStagePngBlob,
  choice,
  localUrl,
  readBlob,
  readBytes,
  recordCanvasVideo,
  resolveStageBackground,
  triggerBlobDownload,
  type PlayerAsset,
  type PlayerUI,
} from "./common";
import { createOverlay, type OverlayHandle } from "./inspect-overlay";
import type { AuthoringSnapshotJson, CubismDisplayInfoJson, CubismMeta } from "./inspect-snapshot";
import { loadLive2dCore } from "./live2d-core";
import { loadLive2dRuntime, type CubismMatrixRef } from "./vendor-types";

interface Model3Manifest {
  FileReferences?: {
    Moc?: string;
    Textures?: string[];
    Physics?: string;
    Pose?: string;
    DisplayInfo?: string;
    Motions?: Record<string, Array<{ File: string }>>;
    Expressions?: Array<{ Name: string; File: string }>;
  };
}

/** 读取可选的原工程静态结构快照（仅编译包附带，未附带的成品包返回 HTTP 404 时视作无快照）。 */
async function readOptionalAuthoring(url: string, signal: AbortSignal): Promise<AuthoringSnapshotJson | undefined> {
  const res = await fetch(url, { signal });
  if (res.status === 404) return undefined;
  if (!res.ok) throw new Error(`HTTP ${res.status} (${url})`);
  return await res.json() as AuthoringSnapshotJson;
}

/** 所有求值与渲染由官方 Cubism Framework 执行，此层只负责文件、控件和生命周期。 */
export async function mount(
  ui: PlayerUI,
  asset: PlayerAsset,
  bridge?: InspectBridge,
): Promise<InspectHandle | undefined> {
  await loadLive2dCore(asset.coreUrl ?? "/vendor/live2dcubismcore.min.js");
  if (ui.signal.aborted) return undefined;
  const rt = await loadLive2dRuntime();
  if (ui.signal.aborted) return undefined;
  const release = rt.acquireFramework();
  ui.cleanup(release);

  const entry = assetUrl(asset, asset.entry);
  const bytes = await readBytes(entry, ui.signal);
  if (ui.signal.aborted) return undefined;
  const manifest = JSON.parse(new TextDecoder().decode(bytes)) as Model3Manifest;
  const refs = manifest.FileReferences;
  if (!refs?.Moc || !Array.isArray(refs.Textures) || !refs.Textures.length) {
    throw new Error("model3 缺少 Moc 或纹理");
  }
  const dir = asset.entry.includes("/") ? asset.entry.slice(0, asset.entry.lastIndexOf("/") + 1) : "";
  const fileUrl = (name: string) => assetUrl(asset, dir + name);
  const read = (name: string) => readBytes(fileUrl(name), ui.signal);

  const settings = new rt.CubismModelSettingJson(bytes, bytes.byteLength);
  const model = new rt.OfficialModel();
  ui.cleanup(() => model.release());
  const moc = await read(refs.Moc);
  if (ui.signal.aborted) return undefined;
  model.loadModel(moc, true);
  if (!model.valid) throw new Error("官方 Cubism Core 无法读取此 MOC3；请检查 SDK/Core 版本");
  model.configure(settings);

  if (refs.Physics) {
    const data = await read(refs.Physics);
    if (ui.signal.aborted) return undefined;
    model.loadPhysics(data, data.byteLength);
  }
  if (refs.Pose) {
    const data = await read(refs.Pose);
    if (ui.signal.aborted) return undefined;
    model.loadPose(data, data.byteLength);
  }
  const motionDurations = new Map<string, number>();
  const motionNames = new Map<string, string>();
  let motionIdx = 0;
  const registerMotion = async (
    motionKey: string,
    file: string,
    displayName?: string,
    group?: string,
    index?: number,
  ): Promise<boolean> => {
    const data = await read(file);
    if (ui.signal.aborted) return false;
    model.addMotion(motionKey, data, group, index);
    const metaItem = asset.motionMeta?.[motionIdx++];
    let parsedDur: number | undefined;
    try {
      const doc = JSON.parse(new TextDecoder().decode(data)) as { Meta?: { Duration?: number } };
      if (typeof doc.Meta?.Duration === "number" && doc.Meta.Duration > 0) parsedDur = doc.Meta.Duration;
    } catch {
      // 忽略非 JSON 时长元数据读取错误，交由显式默认时长兜底范围约束
    }
    const dur = parsedDur ?? (metaItem?.duration && metaItem.duration > 0 ? metaItem.duration : 3);
    motionDurations.set(motionKey, dur);
    motionNames.set(motionKey, metaItem?.name ?? displayName ?? motionKey);
    return true;
  };
  for (const [group, list] of Object.entries(refs.Motions ?? {})) {
    for (let i = 0; i < list.length; i++) {
      const item = list[i]!;
      // 单场景按动作名显示，多场景保留组内序号便于画师对照。
      const motionKey = list.length === 1 ? group : `${group}/${i}`;
      if (!(await registerMotion(motionKey, item.File, undefined, group, i))) return undefined;
    }
  }
  if (model.motions.size === 0 && asset.discoveredMotions?.length) {
    for (const item of asset.discoveredMotions) {
      if (!(await registerMotion(item.name, item.file, item.name))) return undefined;
    }
  }
  for (const exp of refs.Expressions ?? []) {
    const data = await read(exp.File);
    if (ui.signal.aborted) return undefined;
    model.addExpression(exp.Name, data);
  }

  const canvas = document.createElement("canvas");
  canvas.setAttribute("aria-label", `${asset.name} 官方 Cubism 实时预览`);
  ui.stage.append(canvas);
  // Cubism 5.x 扩展混合模式、离屏缓冲拷贝与实时视频录制需要 WebGL2 且保留绘制缓冲；同时请求高性能独显上下文。
  const gl = canvas.getContext("webgl2", {
    alpha: true,
    premultipliedAlpha: true,
    antialias: true,
    preserveDrawingBuffer: true,
    powerPreference: "high-performance",
  });
  if (!gl) throw new Error("浏览器无法创建 WebGL2 上下文");

  // 清理逆序执行：先删模型/纹理，最后主动释放 GPU 上下文。
  const textures: WebGLTexture[] = [];
  let raf = 0;
  let observer: ResizeObserver | undefined;
  let alive = true;
  ui.cleanup(() => {
    alive = false;
    cancelAnimationFrame(raf);
    observer?.disconnect();
    model.deleteRenderer();
    for (const tex of textures) gl.deleteTexture(tex);
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    canvas.remove();
  });

  const resize = () => {
    const box = ui.stage.getBoundingClientRect();
    const dpr = Math.min(devicePixelRatio || 1, 2);
    canvas.width = Math.max(1, Math.round(box.width * dpr));
    canvas.height = Math.max(1, Math.round(box.height * dpr));
  };
  resize();
  model.createRenderer(canvas.width, canvas.height);
  const renderer = model.getRenderer();
  renderer.startUp(gl);
  renderer.setIsPremultipliedAlpha(true);

  for (let i = 0; i < refs.Textures.length; i++) {
    const texPath = refs.Textures[i]!;
    const blob = await readBlob(fileUrl(texPath), ui.signal);
    const bitmap = await createImageBitmap(blob, { premultiplyAlpha: "premultiply", imageOrientation: "none" });
    if (ui.signal.aborted) {
      bitmap.close();
      return undefined;
    }
    const tex = gl.createTexture();
    if (!tex) {
      bitmap.close();
      throw new Error("无法分配 Cubism 纹理");
    }
    textures.push(tex);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
    bitmap.close();
    renderer.bindTexture(i, tex);
  }

  observer = new ResizeObserver(resize);
  observer.observe(ui.stage);
  canvas.addEventListener("webglcontextlost", ev => {
    ev.preventDefault();
    alive = false;
    cancelAnimationFrame(raf);
    ui.error(new Error("WebGL 上下文已丢失，请重新打开资源"));
  }, { signal: ui.signal });

  let loop = true;
  let selected = model.motions.keys().next().value;
  const motions = [...model.motions.keys()].map((key) => {
    const labelName = motionNames.get(key) ?? key;
    const dur = motionDurations.get(key);
    return { label: dur ? `${labelName} (${dur.toFixed(1)}s)` : labelName, value: key };
  });
  // 检查模式：先求值一次再暂停，参数只在内存里临时改动用于预览，不写回任何文件。
  let paused = Boolean(bridge);
  let mvp: CubismMatrixRef | undefined;
  let overlay: OverlayHandle | undefined;
  let handle: InspectHandle | undefined;
  let videoExporting = false;
  let exportMotionVideoFn: (() => Promise<void>) | undefined;
  let togglePauseFn: (() => boolean) | undefined;
  let setPausedFn: ((next: boolean) => boolean) | undefined;
  let seekMotionFn: ((timeSec: number) => number) | undefined;
  let getPlaybackStateFn: (() => PlaybackState) | undefined;
  let captureKeyframeFn: (() => Promise<KeyframeCapture>) | undefined;
  let syncTimelineUi: (() => void) | undefined;
  let notifyPlayback: (() => void) | undefined;
  const getSelectedMotionFn = () =>
    selected
      ? {
          key: selected,
          label: motionNames.get(selected) ?? selected,
          duration: motionDurations.get(selected) ?? 3,
        }
      : null;

  /** 立即将当前模型姿态绘制到 WebGL 画布，保证暂停跳转与关键帧截图读取到最新一帧。 */
  const renderNow = () => {
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const matrix = new rt.CubismMatrix44();
    const ratio = canvas.width / canvas.height;
    if (ratio > 1) matrix.scale(1 / ratio, 1);
    else matrix.scale(1, ratio);
    matrix.multiplyByMatrix(model.matrix);
    mvp = matrix;
    renderer.setMvpMatrix(matrix);
    renderer.setModelColor(1, 1, 1, model.getOpacity());
    renderer.setRenderState(null, [0, 0, canvas.width, canvas.height]);
    renderer.drawModel("/vendor/cubism-shaders/");
  };

  if (bridge) {
    let displayInfo: CubismDisplayInfoJson | undefined;
    if (refs.DisplayInfo) {
      const diBytes = await read(refs.DisplayInfo);
      if (ui.signal.aborted) return undefined;
      displayInfo = JSON.parse(new TextDecoder().decode(diBytes)) as CubismDisplayInfoJson;
    }
    const authFile = refs.Moc.replace(/\.moc3$/i, ".authoring.json");
    const authoring = authFile !== refs.Moc
      ? await readOptionalAuthoring(fileUrl(authFile), ui.signal)
      : undefined;
    if (ui.signal.aborted) return undefined;
    const meta: CubismMeta = {};
    if (displayInfo) meta.displayInfo = displayInfo;
    if (authoring) meta.authoring = authoring;

    model.update(0);
    const texUrls = refs.Textures.map(fileUrl);
    const curOverlay = createOverlay(ui, canvas, () => mvp?.getArray(), bridge);
    overlay = curOverlay;
    let queued = 0;
    const publish = () => {
      queued = 0;
      const snapshot = model.inspectionSnapshot(texUrls, meta);
      curOverlay.setSnapshot(snapshot);
      bridge.publish(snapshot);
    };
    // 拖动参数滑杆时按帧合并快照，避免每个 input 事件都复制整份网格。
    const schedule = () => { queued ||= requestAnimationFrame(publish); };
    ui.cleanup(() => cancelAnimationFrame(queued));
    publish();
    ui.status("结构检查 · 已暂停在默认姿态");
    handle = {
      update: view => curOverlay.update(view),
      setParam(index, value) { model.setParameter(index, value); schedule(); },
      resetParams() { model.resetParameters(); schedule(); },
      setPartOpacity(index, value) { model.setPartOpacity(index, value); schedule(); },
      destroy: () => curOverlay.destroy(),
    };
  } else {
    const expOptions = [...model.expressions.keys()].map(key => ({ label: key, value: key }));
    let pauseBtn!: HTMLButtonElement;
    const slider = document.createElement("input");
    slider.type = "range";
    slider.className = "asset-player-slider";
    slider.min = "0";
    slider.step = "0.01";
    slider.value = "0";
    slider.setAttribute("aria-label", "关键帧时间轴");
    const timeText = document.createElement("span");
    timeText.className = "asset-player-time";
    timeText.textContent = "0.00s / 0.00s";

    const currentDuration = () => {
      if (!selected) return model.getMotionDuration();
      return motionDurations.get(selected) ?? model.getMotionDuration();
    };
    const buildPlaybackState = (): PlaybackState => ({
      paused,
      timeSec: Number(model.getMotionTime().toFixed(2)),
      durationSec: Number(currentDuration().toFixed(2)),
      motionKey: selected ?? null,
      motionLabel: selected ? (motionNames.get(selected) ?? selected) : null,
    });
    syncTimelineUi = () => {
      const dur = currentDuration();
      const cur = Math.min(dur > 0 ? dur : 0, Math.max(0, model.getMotionTime()));
      slider.max = String(dur > 0 ? dur : 0.1);
      slider.disabled = !selected || dur <= 0;
      slider.value = cur.toFixed(2);
      timeText.textContent = `${cur.toFixed(2)}s / ${Math.max(0, dur).toFixed(2)}s`;
    };
    notifyPlayback = () => {
      asset.onPlaybackChange?.(buildPlaybackState());
    };
    const setPausedState = (next: boolean) => {
      paused = next;
      pauseBtn.textContent = paused ? "继续" : "暂停";
      notifyPlayback?.();
      return paused;
    };
    const playSelected = (key: string, shouldLoop: boolean) => {
      model.play(key, shouldLoop, motionDurations.get(key));
      syncTimelineUi?.();
      notifyPlayback?.();
    };
    const seekTo = (timeSec: number) => {
      const resolved = model.seek(timeSec);
      renderNow();
      syncTimelineUi?.();
      notifyPlayback?.();
      return resolved;
    };

    togglePauseFn = () => setPausedState(!paused);
    setPausedFn = (next) => setPausedState(next);
    seekMotionFn = (timeSec) => {
      setPausedState(true);
      return seekTo(timeSec);
    };
    getPlaybackStateFn = () => buildPlaybackState();
    captureKeyframeFn = async () => {
      setPausedState(true);
      renderNow();
      // 合成视口底图与同步刷新的覆盖层，防止 Live2D 关键帧丢失背景对比度或调试线。
      const overlayCanvas = overlay ? overlay.flushForCapture() : null;
      const bg = resolveStageBackground(ui.stage);
      const blob = await captureStagePngBlob({
        canvas,
        overlayCanvas,
        background: bg,
      });
      const state = buildPlaybackState();
      const activeParams = model.getActiveParameters();
      const pairs = Object.entries(activeParams).slice(0, 14).map(([k, v]) => `${k}=${v}`);
      const paramLine = pairs.length ? `关键参数：${pairs.join(", ")}` : "关键参数：默认姿态";
      const motionDesc = state.motionLabel ? `动作「${state.motionLabel}」` : "当前实时姿态";
      const timeStr = `${state.timeSec.toFixed(2)}s / ${state.durationSec.toFixed(2)}s`;
      const summaryText = `已截取 WebGL 关键帧（${motionDesc}，t = ${timeStr}）。\n${paramLine}\n请对照截图检查该时刻的变形/贴图/动作效果并定点修复：`;
      const capture: KeyframeCapture = {
        blob,
        motionKey: state.motionKey,
        motionLabel: state.motionLabel,
        timeSec: state.timeSec,
        durationSec: state.durationSec,
        activeParams,
        summaryText,
      };
      ui.status(`已暂停并截取关键帧（${motionDesc} · ${state.timeSec.toFixed(2)}s）`);
      if (asset.onCaptureKeyframe) await asset.onCaptureKeyframe(capture);
      return capture;
    };

    choice(ui, "动作", motions, key => {
      selected = key;
      setPausedState(false);
      playSelected(key, loop);
    });
    choice(ui, "表情", expOptions, key => model.expression(key));
    pauseBtn = button(ui, "暂停", () => {
      setPausedState(!paused);
    });
    button(ui, "循环：开", item => {
      loop = !loop;
      item.textContent = `循环：${loop ? "开" : "关"}`;
      if (selected) playSelected(selected, loop);
    });
    button(ui, "重播", () => {
      if (!selected) return;
      setPausedState(false);
      playSelected(selected, loop);
    });
    const backBtn = button(ui, "◀ -0.1s", () => {
      if (!selected) return;
      seekMotionFn!(model.getMotionTime() - 0.1);
    });
    const timelineWrap = document.createElement("label");
    timelineWrap.className = "asset-player-field asset-player-timeline";
    slider.addEventListener("input", () => {
      if (!selected) return;
      const target = Number(slider.value);
      seekMotionFn!(target);
    }, { signal: ui.signal });
    timelineWrap.append(slider, timeText);
    backBtn.after(timelineWrap);
    button(ui, "+0.1s ▶", () => {
      if (!selected) return;
      seekMotionFn!(model.getMotionTime() + 0.1);
    });
    button(ui, "📸 截取关键帧", () => {
      void captureKeyframeFn!().catch(() => {});
    });

    canvas.style.cursor = "pointer";
    canvas.title = "点击画布暂停 / 继续播放";
    canvas.addEventListener("click", () => {
      setPausedState(!paused);
    }, { signal: ui.signal });

    let exportBtn: HTMLButtonElement | undefined;
    exportMotionVideoFn = async () => {
      if (videoExporting) return;
      videoExporting = true;
      const curName = selected ? (motionNames.get(selected) ?? selected) : "实时动作";
      const rawDur = selected ? (motionDurations.get(selected) ?? 3) : 3;
      const duration = Math.min(30, Math.max(1, rawDur));
      if (exportBtn) {
        exportBtn.disabled = true;
        exportBtn.textContent = `录制中 (${duration.toFixed(1)}s)…`;
      }
      const wasPaused = paused;
      setPausedState(false);
      if (selected) playSelected(selected, false);
      ui.status(`正在从 WebGL 画布录制「${curName}」（${duration.toFixed(1)} 秒）…`);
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
        ui.status(`动作视频已导出：${curName}`);
      } finally {
        videoExporting = false;
        if (selected && loop) playSelected(selected, true);
        if (wasPaused) setPausedState(true);
        if (exportBtn) {
          exportBtn.disabled = false;
          exportBtn.textContent = "导出动作视频";
        }
      }
    };
    exportBtn = button(ui, "导出动作视频", () => exportMotionVideoFn!());
    if (selected) playSelected(selected, loop);
    else {
      syncTimelineUi();
      notifyPlayback();
    }
  }

  let last = performance.now();
  let lastNotify = last;
  const frame = (now: number) => {
    if (!alive || ui.signal.aborted) return;
    try {
      const dt = Math.min((now - last) / 1000, 0.1);
      last = now;
      if (!paused) {
        model.update(dt);
        syncTimelineUi?.();
        if (now - lastNotify >= 100) {
          lastNotify = now;
          notifyPlayback?.();
        }
      }
      renderNow();
      raf = requestAnimationFrame(frame);
    } catch (err) {
      alive = false;
      ui.error(err);
    }
  };
  raf = requestAnimationFrame(frame);
  if (bridge) return handle;
  const motionText = motions.length ? `${motions.length} 个动作` : "无动作，仅绑定姿态/物理";
  const physText = refs.Physics ? "官方物理已加载" : "无物理文件";
  const prefix = asset.compiledPreview ? "源工程编译预览 · " : "";
  ui.status(`${prefix}官方 Cubism 运行时 · ${motionText} · ${physText} · ${model.expressions.size} 个表情`);
  return {
    update() {},
    destroy() {},
    exportMotionVideo: exportMotionVideoFn,
    getSelectedMotion: getSelectedMotionFn,
    togglePause: togglePauseFn,
    setPaused: setPausedFn,
    seekMotion: seekMotionFn,
    getPlaybackState: getPlaybackStateFn,
    captureKeyframe: captureKeyframeFn,
  };
}
