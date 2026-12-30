import { applyAnimation } from "../../../packages/bone2d/src/core/animate";
import { composePage, packAtlas, premultiplyAlpha, writeAtlas, type AtlasFilter, type PackInput } from "../../../packages/bone2d/src/core/export/atlas";
import { findAliases, makeRegion, usedImages } from "../../../packages/bone2d/src/core/export/atlasBuild";
import { exportSpine42Json, validateSpine42Compatibility, type Spine42CompatIssue } from "../../../packages/bone2d/src/core/export/spine42Json";
import { makePoser } from "../../../packages/bone2d/src/core/framepose";
import {
  auditAnimationMotion,
  computeAnimationUnionBounds,
  computeCameraForBounds,
  computeRgbaMotionActivityPct,
  type EditorMotionAuditMetrics,
  type UnionCameraFrame,
} from "../../../packages/bone2d/src/core/motionAudit";
import type { Id } from "../../../packages/bone2d/src/core/model";
import { compileSkeleton, createSkeleton, type Skeleton } from "../../../packages/bone2d/src/core/skeleton";
import { GLRenderer } from "../../../packages/bone2d/src/render/gl";
import { assets } from "../../../packages/bone2d/src/store/assets";
import { docStore } from "../../../packages/bone2d/src/store/doc";
import { getScene } from "../../../packages/bone2d/src/store/scene";
import { selectAnimation } from "../../../packages/bone2d/src/store/animationActions";
import { setMode, setTime } from "../../../packages/bone2d/src/store/sessionActions";
import { uiStore } from "../../../packages/bone2d/src/store/ui";

export interface CaptureFrameOptions {
  animation?: string;
  time?: number;
  width?: number;
  height?: number;
  transparent?: boolean;
  showBones?: boolean;
  useCurrentPose?: boolean;
  framing?: "union" | "frame";
  camera?: UnionCameraFrame;
  showGround?: boolean;
  groundY?: number;
}

export interface CaptureFrameResult {
  pngBase64: string;
  width: number;
  height: number;
  animation: string | null;
  time: number;
  bounds: [number, number, number, number] | null;
  camera: UnionCameraFrame;
  groundY: number | null;
}

export interface CaptureMotionSheetOptions {
  animation: string;
  phaseCount?: number;
  tileWidth?: number;
  tileHeight?: number;
  showBones?: boolean;
  showGround?: boolean;
  groundY?: number;
}

export interface CaptureMotionSheetResult {
  pngBase64: string;
  width: number;
  height: number;
  metrics: EditorMotionAuditMetrics;
  camera: UnionCameraFrame;
}

function drawBonesOverlay(
  ctx: CanvasRenderingContext2D,
  skeleton: Skeleton,
  camX: number,
  camY: number,
  scale: number,
  width: number,
  height: number,
) {
  const toScreen = (wx: number, wy: number): [number, number] => [
    width / 2 + (wx - camX) * scale,
    height / 2 - (wy - camY) * scale,
  ];
  ctx.save();
  ctx.lineCap = "round";
  ctx.font = "11px ui-monospace, monospace";
  for (const bone of skeleton.bones) {
    if (!bone.active) continue;
    const [x0, y0] = toScreen(bone.worldX, bone.worldY);
    const len = bone.data.length;
    if (len > 0) {
      const tx = bone.worldX + bone.a * len;
      const ty = bone.worldY + bone.c * len;
      const [x1, y1] = toScreen(tx, ty);
      ctx.strokeStyle = bone.data.parent ? "rgba(49, 208, 170, 0.9)" : "rgba(255, 159, 67, 0.95)";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
      ctx.stroke();
    }
    ctx.fillStyle = bone.data.parent ? "#31d0aa" : "#ff9f43";
    ctx.beginPath();
    ctx.arc(x0, y0, bone.data.parent ? 3 : 4.5, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

function drawGroundLineOverlay(
  ctx: CanvasRenderingContext2D,
  groundY: number,
  camX: number,
  camY: number,
  scale: number,
  width: number,
  height: number,
) {
  const gy = height / 2 - (groundY - camY) * scale;
  if (!Number.isFinite(gy) || gy < 4 || gy > height - 4) return;
  ctx.save();
  ctx.setLineDash([6, 4]);
  ctx.strokeStyle = "#ef4444";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(4, gy);
  ctx.lineTo(width - 4, gy);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = "#ef4444";
  ctx.font = "bold 10px ui-monospace, monospace";
  const labelY = Math.max(12, gy - 4);
  ctx.fillText("GND", Math.max(4, width - 28), labelY);
  ctx.restore();
}

function resolveFallbackBoneBounds(skeleton: Skeleton): [number, number, number, number] | null {
  if (!skeleton.bones.length) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const b of skeleton.bones) {
    minX = Math.min(minX, b.worldX);
    minY = Math.min(minY, b.worldY);
    maxX = Math.max(maxX, b.worldX);
    maxY = Math.max(maxY, b.worldY);
    if (b.data.length > 0) {
      const tx = b.worldX + b.a * b.data.length;
      const ty = b.worldY + b.c * b.data.length;
      minX = Math.min(minX, tx);
      minY = Math.min(minY, ty);
      maxX = Math.max(maxX, tx);
      maxY = Math.max(maxY, ty);
    }
  }
  if (!Number.isFinite(minX)) return null;
  return [minX, minY, Math.max(120, maxX - minX), Math.max(120, maxY - minY)];
}

/** 使用 Bone-2D GLRenderer 离屏渲染指定动画/时间或当前姿态并输出 PNG Base64。 */
export function captureSkeletonFramePngBase64(opts: CaptureFrameOptions = {}): CaptureFrameResult {
  const project = docStore.get();
  const doc = project.skeleton;
  const ui = uiStore.get();
  const width = Math.max(128, Math.min(2048, Math.round(opts.width ?? 896)));
  const height = Math.max(128, Math.min(2048, Math.round(opts.height ?? 896)));

  const anim = opts.animation
    ? doc.animations.find(a => a.id === opts.animation || a.name === opts.animation) ?? null
    : ui.animationId
      ? doc.animations.find(a => a.id === ui.animationId) ?? null
      : null;
  if (opts.animation && !anim) {
    throw new Error(`未找到动画：${opts.animation}`);
  }

  let skeleton: Skeleton;
  let evaluatedTime = opts.time ?? (ui.mode === "animate" ? ui.time : 0);
  const shouldAnimate = Boolean(anim) && (opts.animation !== undefined || opts.time !== undefined || ui.mode === "animate");
  let setupBounds: [number, number, number, number] | null = null;

  if (opts.useCurrentPose && !opts.animation && opts.time === undefined) {
    skeleton = getScene().skeleton;
  } else {
    const compiled = compileSkeleton(doc);
    skeleton = createSkeleton(compiled, ui.skinId, ui.skinMix);
    skeleton.setToSetupPose();
    skeleton.updateWorldTransform("none");
    setupBounds = skeleton.getBounds();

    if (shouldAnimate && anim) {
      const fps = Math.max(1, doc.fps || 30);
      const hasPhysics = doc.constraints.some(c => c.type === "physics");
      if (hasPhysics && evaluatedTime > 0) {
        const poser = makePoser(skeleton, anim, fps, true, 0);
        poser.pose(Math.max(0, Math.round(evaluatedTime * fps)));
      } else {
        applyAnimation(skeleton, anim, evaluatedTime);
        skeleton.updateWorldTransform("reset");
      }
    } else {
      evaluatedTime = 0;
      skeleton.updateWorldTransform("none");
    }
  }

  const bounds = skeleton.getBounds();
  let camera: UnionCameraFrame;
  let resolvedGroundY: number | null = opts.groundY ?? null;

  if (opts.camera) {
    camera = { ...opts.camera };
    if (resolvedGroundY === null) {
      resolvedGroundY = setupBounds ? setupBounds[1] : bounds ? bounds[1] : 0;
    }
  } else if (shouldAnimate && anim && (opts.framing ?? "union") === "union") {
    const summary = computeAnimationUnionBounds(doc, anim, {
      skinId: ui.skinId,
      skinMix: ui.skinMix,
      width,
      height,
      pad: 48,
      groundY: opts.groundY,
      includeBones: opts.showBones,
    });
    camera = summary.camera;
    resolvedGroundY = summary.groundY;
  } else {
    const targetBounds = bounds && (bounds[2] > 0 || bounds[3] > 0) ? bounds : resolveFallbackBoneBounds(skeleton);
    camera = computeCameraForBounds(targetBounds, width, height, 48);
    if (resolvedGroundY === null) {
      resolvedGroundY = setupBounds ? setupBounds[1] : bounds ? bounds[1] : null;
    }
  }

  const drawGround = (opts.showGround ?? Boolean(shouldAnimate && anim)) && resolvedGroundY !== null;

  const glCanvas = document.createElement("canvas");
  glCanvas.width = width;
  glCanvas.height = height;
  const renderer = new GLRenderer(glCanvas, { alpha: true, preserveDrawingBuffer: true });
  try {
    renderer.source = { get: name => assets.get(name) ?? null };
    renderer.setSmoothing(true);
    const hiddenSlots = new Set<Id>(doc.slots.filter(s => s.hidden).map(s => s.id));
    const bg: [number, number, number, number] = opts.transparent ? [0, 0, 0, 0] : [0.075, 0.082, 0.105, 1];
    renderer.begin({ x: camera.x, y: camera.y, scale: camera.scale, width, height }, bg);
    renderer.drawSkeleton(skeleton, { skip: s => hiddenSlots.has(s.data.id) });
    renderer.end();

    const outCanvas = document.createElement("canvas");
    outCanvas.width = width;
    outCanvas.height = height;
    const ctx = outCanvas.getContext("2d");
    if (!ctx) throw new Error("无法创建 2D 画布上下文");
    ctx.drawImage(glCanvas, 0, 0);
    if (drawGround && resolvedGroundY !== null) {
      drawGroundLineOverlay(ctx, resolvedGroundY, camera.x, camera.y, camera.scale, width, height);
    }
    if (opts.showBones) {
      drawBonesOverlay(ctx, skeleton, camera.x, camera.y, camera.scale, width, height);
    }
    const dataUrl = outCanvas.toDataURL("image/png");
    return {
      pngBase64: dataUrl.replace(/^data:image\/png;base64,/, ""),
      width,
      height,
      animation: anim?.name ?? null,
      time: evaluatedTime,
      bounds,
      camera,
      groundY: resolvedGroundY,
    };
  } finally {
    renderer.dispose();
  }
}

/** 用单一锁定相机在 WebGL2 离屏渲染多相位动作分镜图，并附带完整运动审计指标与警告。 */
export function captureMotionSheetAndAudit(opts: CaptureMotionSheetOptions): CaptureMotionSheetResult {
  const project = docStore.get();
  const doc = project.skeleton;
  const ui = uiStore.get();
  const anim = doc.animations.find(a => a.id === opts.animation || a.name === opts.animation) ?? null;
  if (!anim) {
    throw new Error(`未找到动画：${opts.animation}`);
  }

  const phaseCount = Math.max(2, Math.min(16, Math.round(opts.phaseCount ?? 8)));
  const tileW = Math.max(160, Math.min(640, Math.round(opts.tileWidth ?? 320)));
  const tileH = Math.max(160, Math.min(640, Math.round(opts.tileHeight ?? 360)));
  const showBones = opts.showBones ?? false;
  const showGround = opts.showGround ?? true;

  const summary = computeAnimationUnionBounds(doc, anim, {
    skinId: ui.skinId,
    skinMix: ui.skinMix,
    width: tileW,
    height: tileH,
    pad: 24,
    groundY: opts.groundY,
    includeBones: showBones,
  });
  const cam = summary.camera;

  const cols = phaseCount <= 2 ? phaseCount : phaseCount <= 4 ? 2 : 4;
  const rows = Math.ceil(phaseCount / cols);
  const gap = 8;
  const topBarH = 36;
  const tileHeaderH = 24;
  const sheetW = gap + cols * (tileW + gap);
  const sheetH = topBarH + gap + rows * (tileH + tileHeaderH + gap);

  const sheetCanvas = document.createElement("canvas");
  sheetCanvas.width = sheetW;
  sheetCanvas.height = sheetH;
  const sheetCtx = sheetCanvas.getContext("2d");
  if (!sheetCtx) throw new Error("无法创建分镜合成画布");

  sheetCtx.fillStyle = "#11131a";
  sheetCtx.fillRect(0, 0, sheetW, sheetH);

  const glCanvas = document.createElement("canvas");
  glCanvas.width = tileW;
  glCanvas.height = tileH;

  const scratch2d = document.createElement("canvas");
  scratch2d.width = tileW;
  scratch2d.height = tileH;
  const scratchCtx = scratch2d.getContext("2d");
  if (!scratchCtx) throw new Error("无法创建像素采样画布");

  const compiled = compileSkeleton(doc);
  const skeleton = createSkeleton(compiled, ui.skinId, ui.skinMix);
  const fps = Math.max(1, doc.fps || 30);
  const hasPhysics = doc.constraints.some(c => c.type === "physics");
  const poser = hasPhysics ? makePoser(skeleton, anim, fps, true, 0) : null;
  const hiddenSlots = new Set<Id>(doc.slots.filter(s => s.hidden).map(s => s.id));
  const rgbaFrames: Uint8ClampedArray[] = [];

  const renderer = new GLRenderer(glCanvas, { alpha: true, preserveDrawingBuffer: true });
  try {
    renderer.source = { get: name => assets.get(name) ?? null };
    renderer.setSmoothing(true);

    for (let k = 0; k < phaseCount; k++) {
      const frac = k / phaseCount;
      const t = anim.duration > 0 ? anim.duration * frac : 0;

      if (hasPhysics && poser && t > 0) {
        poser.pose(Math.max(0, Math.round(t * fps)));
      } else {
        applyAnimation(skeleton, anim, t);
        skeleton.updateWorldTransform("reset");
      }

      renderer.begin({ x: cam.x, y: cam.y, scale: cam.scale, width: tileW, height: tileH }, [0, 0, 0, 0]);
      renderer.drawSkeleton(skeleton, { skip: s => hiddenSlots.has(s.data.id) });
      renderer.end();

      scratchCtx.clearRect(0, 0, tileW, tileH);
      scratchCtx.drawImage(glCanvas, 0, 0);
      rgbaFrames.push(scratchCtx.getImageData(0, 0, tileW, tileH).data);

      const col = k % cols;
      const row = Math.floor(k / cols);
      const tx = gap + col * (tileW + gap);
      const ty = topBarH + gap + row * (tileH + tileHeaderH + gap);

      sheetCtx.fillStyle = "#0f172a";
      sheetCtx.fillRect(tx, ty, tileW, tileHeaderH);
      sheetCtx.fillStyle = "#e2e8f0";
      sheetCtx.font = "bold 11px ui-monospace, monospace";
      sheetCtx.fillText(`F${k + 1}  t=${t.toFixed(2)}s (${Math.round(frac * 100)}%)`, tx + 8, ty + 16);

      const frameY = ty + tileHeaderH;
      sheetCtx.fillStyle = "#181b24";
      sheetCtx.fillRect(tx, frameY, tileW, tileH);
      sheetCtx.drawImage(glCanvas, tx, frameY);

      sheetCtx.save();
      sheetCtx.beginPath();
      sheetCtx.rect(tx, frameY, tileW, tileH);
      sheetCtx.clip();
      sheetCtx.translate(tx, frameY);
      if (showGround) {
        drawGroundLineOverlay(sheetCtx, summary.groundY, cam.x, cam.y, cam.scale, tileW, tileH);
      }
      if (showBones) {
        drawBonesOverlay(sheetCtx, skeleton, cam.x, cam.y, cam.scale, tileW, tileH);
      }
      sheetCtx.restore();

      sheetCtx.strokeStyle = "rgba(255, 255, 255, 0.12)";
      sheetCtx.strokeRect(tx, ty, tileW, tileH + tileHeaderH);
    }
  } finally {
    renderer.dispose();
  }

  const motionActivityPct = computeRgbaMotionActivityPct(rgbaFrames);
  const metrics = auditAnimationMotion(doc, anim, {
    skinId: ui.skinId,
    skinMix: ui.skinMix,
    phaseCount,
    groundY: summary.groundY,
    motionActivityPct,
  });

  sheetCtx.fillStyle = "#0b0f17";
  sheetCtx.fillRect(0, 0, sheetW, topBarH);
  sheetCtx.fillStyle = metrics.warnings.length === 0 ? "#4ade80" : "#fbbf24";
  sheetCtx.font = "bold 12px ui-monospace, monospace";
  sheetCtx.fillText(
    `MOTION RSI | ${metrics.animation} (${metrics.durationSec.toFixed(2)}s) | ACT:${metrics.motionActivityPct.toFixed(2)}% | BOUNCE:${metrics.hipsVerticalBouncePx}px | STRIDE:${metrics.maxFootStrideXPx}px | ARM:${metrics.maxArmSwingDeg}deg | GND_PEN:${metrics.maxGroundPenetrationPx}px | WARN:${metrics.warnings.length}`,
    gap + 4,
    22,
  );

  const dataUrl = sheetCanvas.toDataURL("image/png");
  return {
    pngBase64: dataUrl.replace(/^data:image\/png;base64,/, ""),
    width: sheetW,
    height: sheetH,
    metrics,
    camera: cam,
  };
}

export interface Spine42ExportPayload {
  stem: string;
  jsonText: string;
  jsonObject: Record<string, unknown>;
  atlasText: string;
  pages: Array<{ filename: string; pngBase64: string }>;
  issues: Spine42CompatIssue[];
  warnings: Spine42CompatIssue[];
  errors: Spine42CompatIssue[];
}

function rgbaToPngBase64(rgba: Uint8ClampedArray, width: number, height: number): string {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法创建图集编码画布");
  ctx.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
  return canvas.toDataURL("image/png").replace(/^data:image\/png;base64,/, "");
}

/** 打包 Spine 4.2 JSON + .atlas + PMA PNG 页面（供服务端校验后打 ZIP）。 */
export function buildSpine42ExportPayload(opts: {
  stem?: string;
  trim?: boolean;
  pma?: boolean;
  maxSize?: number;
  filter?: AtlasFilter;
  strict?: boolean;
} = {}): Spine42ExportPayload {
  const project = docStore.get();
  const doc = project.skeleton;
  const issues = validateSpine42Compatibility(project);
  const errors = issues.filter(i => i.severity === "error");
  const warnings = issues.filter(i => i.severity === "warning");
  if (opts.strict && errors.length > 0) {
    throw new Error(`Spine 4.2 兼容性检查失败：${errors.map(e => `${e.path}: ${e.message}`).join("；")}`);
  }

  const stem = (opts.stem?.trim() || doc.name || project.name || "character").replace(/[^\w.-]+/g, "_") || "character";
  const pma = opts.pma ?? true;
  const trim = opts.trim ?? true;
  const filter: AtlasFilter = opts.filter ?? "Linear";
  const used = usedImages(doc);

  const rawEntries: Array<{ name: string; width: number; height: number; data: Uint8ClampedArray; mesh: boolean }> = [];
  for (const item of used) {
    const imgData = assets.getImageData(item.name);
    if (!imgData) throw new Error(`导出失败，缺少贴图资源：${item.name}`);
    rawEntries.push({
      name: item.name,
      width: imgData.width,
      height: imgData.height,
      data: imgData.data,
      mesh: item.mesh,
    });
  }

  const aliases = findAliases(rawEntries);
  const pixels = new Map<string, Uint8ClampedArray>();
  const packInputs: PackInput[] = [];
  for (const entry of rawEntries) {
    const aliasOf = aliases.get(entry.name);
    if (aliasOf) {
      packInputs.push({ name: entry.name, width: entry.width, height: entry.height, aliasOf });
      continue;
    }
    const region = makeRegion(entry.name, entry.mesh, entry.width, entry.height, entry.data, trim);
    pixels.set(entry.name, region.pixels);
    packInputs.push(region.input);
  }

  const pages = packInputs.length
    ? packAtlas(packInputs, { maxSize: opts.maxSize ?? 2048, padding: 2, pot: true, rotate: true })
    : [];
  const pageFile = (index: number) => (pages.length <= 1 ? `${stem}.png` : `${stem}${index + 1}.png`);
  const atlasText = pages.length ? writeAtlas(pages, pageFile, { pma, filter }) : "";
  const encodedPages = pages.map(page => {
    const rgba = composePage(page, name => (pixels.has(name) ? { data: pixels.get(name)! } : undefined), 2);
    if (pma) premultiplyAlpha(rgba);
    return {
      filename: pageFile(page.index),
      pngBase64: rgbaToPngBase64(rgba, page.width, page.height),
    };
  });

  const jsonObject = exportSpine42Json(project, {
    strict: opts.strict ?? false,
    nonessential: true,
    editorSkins: true,
    splitColor: true,
  });
  const jsonText = JSON.stringify(jsonObject, null, 2);

  return { stem, jsonText, jsonObject, atlasText, pages: encodedPages, issues, warnings, errors };
}

export type SpineVideoFormat = "webm" | "mov" | "mp4";

function canvasToBlobPromise(canvas: HTMLCanvasElement, mimeType: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      blob => {
        if (blob && blob.size > 0) resolve(blob);
        else reject(new Error(`画布帧编码失败（${mimeType}）`));
      },
      mimeType,
      quality,
    );
  });
}

function triggerSpineDownload(url: string, fileName: string): void {
  if (typeof document === "undefined") return;
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/**
 * 确定性离屏渲染 Bone-2D WebGL2 动画并上传至 `/api/projects/:id/exports/video`：
 * - webm（默认）：无损 PNG 帧流 -> VP9 Alpha（yuva420p），浏览器可直接透明预览；
 * - mov：无损 PNG 帧流 -> ProRes 4444（yuva444p10le，16-bit Alpha），交付 AE / PR / 剪映；
 * - mp4：轻量 JPEG 帧流 -> H.264（yuv420p，不透明背景），方便发微信 / 飞书分享预览。
 */
export async function recordSpineEditorVideo(
  projectId: string,
  opts: {
    animation?: string;
    format?: SpineVideoFormat;
    fps?: number;
    width?: number;
    height?: number;
    background?: "transparent" | "dark" | "light";
  } = {},
): Promise<{ ok: boolean; target: SpineVideoFormat; downloadUrl?: string; filePath?: string; filename?: string }> {
  const format: SpineVideoFormat = opts.format ?? "webm";
  if (format !== "webm" && format !== "mov" && format !== "mp4") {
    throw new Error(`视频格式仅支持 webm、mov 或 mp4（收到 "${String(opts.format)}"）`);
  }
  if (format === "mp4" && opts.background === "transparent") {
    throw new Error('MP4 格式不支持透明通道，请改用 format="webm"（透明预览）或 format="mov"（AE 透明母版）');
  }

  const project = docStore.get();
  const doc = project.skeleton;
  const ui = uiStore.get();
  const targetAnim = opts.animation
    ? doc.animations.find(a => a.id === opts.animation || a.name === opts.animation) ?? null
    : ui.animationId
      ? doc.animations.find(a => a.id === ui.animationId) ?? doc.animations[0] ?? null
      : doc.animations[0] ?? null;
  if (!targetAnim) throw new Error("当前工程没有可录制的动画");

  const fps = Math.max(10, Math.min(60, Math.round(opts.fps ?? doc.fps ?? 30)));
  const durationSec = Math.max(0.2, Math.min(30, targetAnim.duration > 0 ? targetAnim.duration : 1));
  const totalFrames = Math.max(2, Math.round(durationSec * fps));
  const usesAlphaStream = format === "webm" || format === "mov";
  const bg: [number, number, number, number] = usesAlphaStream
    ? opts.background === "light"
      ? [0.957, 0.965, 0.976, 1]
      : opts.background === "dark"
        ? [0.075, 0.082, 0.105, 1]
        : [0, 0, 0, 0]
    : opts.background === "light"
      ? [0.957, 0.965, 0.976, 1]
      : [0.075, 0.082, 0.105, 1];

  const probe = computeAnimationUnionBounds(doc, targetAnim, {
    skinId: ui.skinId,
    skinMix: ui.skinMix,
    width: 1080,
    height: 1080,
    pad: 48,
  });
  const evenDim = (v: number) => Math.max(256, Math.min(1920, Math.round(v / 2) * 2));
  let width: number;
  let height: number;
  if (opts.width && opts.height) {
    width = evenDim(opts.width);
    height = evenDim(opts.height);
  } else {
    // unionBounds 元组格式为 [x, y, width, height]
    const bw = Math.max(1, probe.unionBounds ? probe.unionBounds[2] : 512);
    const bh = Math.max(1, probe.unionBounds ? probe.unionBounds[3] : 512);
    const scale = 1080 / Math.max(bw, bh);
    width = evenDim(bw * scale);
    height = evenDim(bh * scale);
  }
  const unionSummary = computeAnimationUnionBounds(doc, targetAnim, {
    skinId: ui.skinId,
    skinMix: ui.skinMix,
    width,
    height,
    pad: 48,
  });

  const glCanvas = document.createElement("canvas");
  glCanvas.width = width;
  glCanvas.height = height;
  const renderer = new GLRenderer(glCanvas, { alpha: true, preserveDrawingBuffer: true });
  const outCanvas = document.createElement("canvas");
  outCanvas.width = width;
  outCanvas.height = height;
  const ctx = outCanvas.getContext("2d");
  if (!ctx) {
    renderer.dispose();
    throw new Error("无法创建 2D 离屏合成画布");
  }

  try {
    renderer.source = { get: name => assets.get(name) ?? null };
    renderer.setSmoothing(true);
    const compiled = compileSkeleton(doc);
    const skeleton = createSkeleton(compiled, ui.skinId ?? null);
    const hasPhysics = compiled.constraints.some(c => c.kind === "physics");
    const hiddenSlots = new Set<Id>(doc.slots.filter(s => s.hidden).map(s => s.id));
    const warmUp = hasPhysics ? Math.min(1, targetAnim.duration) : 0;
    const { pose } = makePoser(skeleton, targetAnim, fps, hasPhysics, warmUp);

    const frameBlobs: Blob[] = [];
    const mimeType = usesAlphaStream ? "image/png" : "image/jpeg";
    const quality = usesAlphaStream ? undefined : 0.92;
    for (let i = 0; i < totalFrames; i++) {
      pose(i);
      renderer.begin({ x: unionSummary.camera.x, y: unionSummary.camera.y, scale: unionSummary.camera.scale, width, height }, bg);
      renderer.drawSkeleton(skeleton, { skip: s => hiddenSlots.has(s.data.id) });
      renderer.end();
      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(glCanvas, 0, 0);
      frameBlobs.push(await canvasToBlobPromise(outCanvas, mimeType, quality));
      if ((i + 1) % 2 === 0) {
        await new Promise(r => window.setTimeout(r, 0));
      }
    }

    const streamMime = usesAlphaStream ? "video/x-mpng" : "video/x-mjpeg";
    const streamName = usesAlphaStream ? "capture.mpng" : "capture.mjpeg";
    const streamFile = new File(frameBlobs, streamName, { type: streamMime });
    const fd = new FormData();
    fd.append("video", streamFile);
    fd.append("motion", targetAnim.name);
    fd.append("format", format);
    fd.append("fps", String(fps));

    const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/exports/video`, {
      method: "POST",
      body: fd,
    });
    const data = (await res.json()) as {
      error?: string;
      downloadUrl?: string;
      filePath?: string;
      fileName?: string;
      filename?: string;
    };
    if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
    const fileName = data.fileName ?? data.filename;
    if (data.downloadUrl && fileName) {
      triggerSpineDownload(data.downloadUrl, fileName);
    }
    return { ok: true, target: format, downloadUrl: data.downloadUrl, filePath: data.filePath, filename: fileName };
  } finally {
    renderer.dispose();
  }
}
