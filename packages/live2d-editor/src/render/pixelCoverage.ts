/**
 * 真实 WebGL2 渲染像素背景覆盖率检测器（P0 #5）。
 *
 * 相比几何探针，直接在透明背景 [0,0,0,0] 下读取离屏帧缓冲 RGBA Alpha，
 * 精准捕捉任意混合/蒙版/变形导致的四边漏边与露底，并求解全时域最大不透明内接安全框 `safeOpaqueRoi`。
 */

import { evaluateCameraAtTime, roiToCameraView, rotateEvaluatedSceneAround, type WorldRoi } from '../core/camera';
import { evaluateProject } from '../core/eval';
import type { CameraTrack, Clip, Live2dProject } from '../core/model';
import { evaluateClip } from '../core/motion';
import { PhysicsEngine } from '../core/physics';
import { GLRenderer, type CameraView, type TextureSource } from './gl';

export type PixelCoverageScanMode = 'sampled' | 'frame_by_frame';
export type ExposedEdge = 'top' | 'bottom' | 'left' | 'right';

export const MAX_PIXEL_COVERAGE_FRAMES = 1800;

export interface PixelCoverageOptions {
  clipId?: string;
  scanMode?: PixelCoverageScanMode;
  startTime?: number;
  endTime?: number;
  fps?: number;
  sampleCount?: number;
  width?: number;
  height?: number;
  roi?: WorldRoi;
  cameraTrack?: CameraTrack;
  fitMode?: 'cover' | 'contain';
  includePhysics?: boolean;
  alphaThreshold?: number;
}

export interface PixelCoverageSchedule {
  scanMode: PixelCoverageScanMode;
  fps: number | null;
  range: [number, number] | null;
  times: Array<number | null>;
}

export interface ExposedTimeRange {
  start: number;
  end: number;
  edges: ExposedEdge[];
}

export interface PixelBorderCoverageReport {
  scanMode: PixelCoverageScanMode;
  fps: number | null;
  range: [number, number] | null;
  includePhysics: boolean;
  sampleCount: number;
  width: number;
  height: number;
  clipId: string | null;
  alphaThreshold: number;
  minBorderOpaquePct: number;
  edgeCoveragePct: {
    top: number;
    bottom: number;
    left: number;
    right: number;
  };
  exposedEdges: ExposedEdge[];
  exposedFrameCount: number;
  exposedTimeRanges: ExposedTimeRange[];
  worstFrameTime: number | null;
  safeOpaqueRoi: WorldRoi | null;
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

/** 构造像素覆盖检测的时间采样计划（frame_by_frame 与 analyzeClipMotion 逐帧严格对齐，超 1800 帧显式报错）。 */
export function buildPixelCoverageSchedule(
  clip: Pick<Clip, 'duration' | 'fps'> | null,
  opts: Pick<PixelCoverageOptions, 'scanMode' | 'startTime' | 'endTime' | 'fps' | 'sampleCount'> = {},
): PixelCoverageSchedule {
  if (!clip) {
    return { scanMode: opts.scanMode ?? 'sampled', fps: null, range: null, times: [null] };
  }
  const hasFps = opts.fps !== undefined;
  if (opts.scanMode !== undefined && opts.scanMode !== 'sampled' && opts.scanMode !== 'frame_by_frame') {
    throw new Error(`scanMode 仅支持 sampled/frame_by_frame，收到：${String(opts.scanMode)}`);
  }
  const scanMode: PixelCoverageScanMode = opts.scanMode ?? (hasFps ? 'frame_by_frame' : 'sampled');
  if (opts.startTime !== undefined && (!Number.isFinite(opts.startTime) || opts.startTime < 0)) {
    throw new Error(`startTime 必须是非负有限数字，收到：${String(opts.startTime)}`);
  }
  if (opts.endTime !== undefined && !Number.isFinite(opts.endTime)) {
    throw new Error(`endTime 必须是有限数字，收到：${String(opts.endTime)}`);
  }
  const start = Math.max(0, Math.min(clip.duration, opts.startTime ?? 0));
  const end = Math.max(0, Math.min(clip.duration, opts.endTime ?? clip.duration));
  if (clip.duration > 0 && end < start) {
    throw new Error(`endTime (${end}s) 不得小于 startTime (${start}s)`);
  }

  if (scanMode === 'frame_by_frame') {
    const rawFps = opts.fps ?? clip.fps ?? 30;
    if (!Number.isFinite(rawFps) || rawFps < 10 || rawFps > 60) {
      throw new Error(`fps 必须在 10..60 之间，收到：${String(rawFps)}`);
    }
    const fps = Math.round(rawFps);
    const frameCount = Math.max(2, Math.floor((end - start) * fps) + 1);
    if (frameCount > MAX_PIXEL_COVERAGE_FRAMES) {
      throw new Error(
        `逐帧像素扫描帧数 (${frameCount}) 超出上限 ${MAX_PIXEL_COVERAGE_FRAMES}，请缩短 [startTime, endTime] 或降低 fps`,
      );
    }
    const dt = frameCount > 1 ? (end - start) / (frameCount - 1) : 1 / fps;
    const times = Array.from({ length: frameCount }, (_, i) => (i === frameCount - 1 ? end : start + i * dt));
    return { scanMode, fps, range: [round2(start), round2(end)], times };
  }

  const rawCount = opts.sampleCount ?? 16;
  if (!Number.isFinite(rawCount) || rawCount < 1) {
    throw new Error(`sampleCount 必须是正整数，收到：${String(rawCount)}`);
  }
  const count = Math.round(rawCount);
  if (count > MAX_PIXEL_COVERAGE_FRAMES) {
    throw new Error(`sampleCount (${count}) 超出上限 ${MAX_PIXEL_COVERAGE_FRAMES}`);
  }
  const effectiveCount = Math.max(2, count);
  const times = Array.from({ length: effectiveCount }, (_, i) => start + ((end - start) * i) / (effectiveCount - 1));
  return { scanMode, fps: null, range: [round2(start), round2(end)], times };
}

/** 将逐帧漏边记录合并为连续时间区间（最多返回 20 段）。 */
export function coalesceExposedTimeRanges(
  records: ReadonlyArray<{ time: number; edges: ExposedEdge[] }>,
  maxRanges = 20,
): ExposedTimeRange[] {
  const ranges: ExposedTimeRange[] = [];
  let cur: { start: number; end: number; edgeSet: Set<ExposedEdge> } | null = null;
  for (const rec of records) {
    if (rec.edges.length === 0) {
      if (cur) {
        ranges.push({ start: round2(cur.start), end: round2(cur.end), edges: [...cur.edgeSet] });
        cur = null;
      }
      continue;
    }
    if (!cur) {
      cur = { start: rec.time, end: rec.time, edgeSet: new Set(rec.edges) };
    } else {
      cur.end = rec.time;
      for (const e of rec.edges) cur.edgeSet.add(e);
    }
  }
  if (cur) {
    ranges.push({ start: round2(cur.start), end: round2(cur.end), edges: [...cur.edgeSet] });
  }
  return ranges.slice(0, maxRanges);
}

function defaultCoverageCamera(project: Live2dProject, w: number, h: number): CameraView {
  // 默认紧贴画布 1:1 满幅投影，真实反映导出画面四边覆盖情况。
  const fit = Math.min(w / Math.max(1, project.canvas.width), h / Math.max(1, project.canvas.height));
  return {
    x: project.canvas.width * 0.5,
    y: project.canvas.height * 0.5,
    scale: fit,
    width: w,
    height: h,
  };
}

/**
 * 在全时域不透明像素掩码（1=全部采样帧均不透明）上由外向内收缩四边，
 * 每步剔除当前不透明率最低且低于 99% 的边，得到最大不透明内接矩形。
 */
export function findLargestOpaqueInsetRect(
  opaqueMask: Uint8Array,
  w: number,
  h: number,
  minRowColPct = 0.99,
): { x0: number; y0: number; x1: number; y1: number } | null {
  let x0 = 0;
  let x1 = w - 1;
  let y0 = 0;
  let y1 = h - 1;
  while (x1 - x0 >= 8 && y1 - y0 >= 8) {
    const rw = x1 - x0 + 1;
    const rh = y1 - y0 + 1;
    let topSum = 0;
    let botSum = 0;
    for (let x = x0; x <= x1; x++) {
      topSum += opaqueMask[y0 * w + x]!;
      botSum += opaqueMask[y1 * w + x]!;
    }
    let leftSum = 0;
    let rightSum = 0;
    for (let y = y0; y <= y1; y++) {
      leftSum += opaqueMask[y * w + x0]!;
      rightSum += opaqueMask[y * w + x1]!;
    }
    const rTop = topSum / rw;
    const rBot = botSum / rw;
    const rLeft = leftSum / rh;
    const rRight = rightSum / rh;
    if (rTop >= minRowColPct && rBot >= minRowColPct && rLeft >= minRowColPct && rRight >= minRowColPct) {
      return { x0, y0, x1, y1 };
    }
    const minRate = Math.min(rTop, rBot, rLeft, rRight);
    if (rTop === minRate) y0++;
    else if (rBot === minRate) y1--;
    else if (rLeft === minRate) x0++;
    else x1--;
  }
  return null;
}

/** 离屏渲染透明底采样或逐帧全扫并读取真实 Alpha 像素，检测四边漏边并返回 safeOpaqueRoi。 */
export function auditRenderedPixelCoverage(
  project: Live2dProject,
  textureSource: TextureSource,
  opts: PixelCoverageOptions = {},
): PixelBorderCoverageReport {
  const w = Math.max(64, Math.min(512, Math.round(opts.width ?? 256)));
  const h = Math.max(64, Math.min(512, Math.round(opts.height ?? 256)));
  const alphaThreshold = Math.max(1, Math.min(255, Math.round(opts.alphaThreshold ?? 245)));
  const clip = opts.clipId
    ? project.clips.find((c) => c.id === opts.clipId || c.name === opts.clipId) ?? null
    : project.clips[0] ?? null;
  if (opts.clipId && !clip) {
    throw new Error(`未找到动作片段：${opts.clipId}`);
  }
  const schedule = buildPixelCoverageSchedule(clip, opts);
  const { scanMode, fps, range, times } = schedule;

  const baseParams: Record<string, number> = {};
  for (const p of project.parameters) baseParams[p.id] = project.restPose[p.id] ?? p.default;
  const includePhysics = Boolean(clip && opts.includePhysics !== false && project.physics.groups.length > 0);
  const phys = includePhysics ? new PhysicsEngine(project.physics, project.parameters) : null;

  // 流式 O(1) 内存预热物理至起始帧（含非整数帧残余步长），消除原 600 步截断与 Map 内存峰值。
  let physCursorT = 0;
  let lastPhysParams: Record<string, number> | null = null;
  const firstT = times[0] ?? null;
  if (clip && phys && firstT !== null) {
    const p0 = evaluateClip(clip, 0, { ...baseParams }, 1, { roles: project.parameterRoles }).parameters;
    phys.stabilization(p0);
    lastPhysParams = p0;
    const warmFps = fps ?? 30;
    const warmDt = 1 / warmFps;
    const warmSteps = Math.floor(firstT * warmFps);
    for (let s = 1; s <= warmSteps; s++) {
      const fp = evaluateClip(clip, s * warmDt, { ...baseParams }, 1, { roles: project.parameterRoles }).parameters;
      phys.evaluate(fp, warmDt);
      lastPhysParams = fp;
      physCursorT = s * warmDt;
    }
    const remain = firstT - physCursorT;
    if (remain > 1e-6) {
      const sp = evaluateClip(clip, firstT, { ...baseParams }, 1, { roles: project.parameterRoles }).parameters;
      phys.evaluate(sp, remain);
      lastPhysParams = sp;
      physCursorT = firstT;
    }
  }

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const renderer = new GLRenderer(canvas, { alpha: true, preserveDrawingBuffer: true });
  renderer.source = textureSource;
  const gl = renderer.gl;
  const pixels = new Uint8Array(w * h * 4);
  const intersectOpaque = new Uint8Array(w * h);
  intersectOpaque.fill(1);

  let minTop = 100;
  let minBot = 100;
  let minLeft = 100;
  let minRight = 100;
  let worstFrameTime: number | null = null;
  let worstBorder = 101;
  let exposedFrameCount = 0;
  const frameExposureRecords: Array<{ time: number; edges: ExposedEdge[] }> = [];
  let refCam = opts.roi ? roiToCameraView(opts.roi, w, h, opts.fitMode ?? 'cover') : defaultCoverageCamera(project, w, h);

  try {
    for (let idx = 0; idx < times.length; idx++) {
      const t = times[idx]!;
      let frameParams: Record<string, number>;
      if (!clip || t === null) {
        frameParams = baseParams;
      } else if (phys) {
        if (idx === 0 && lastPhysParams) {
          frameParams = lastPhysParams;
        } else {
          const maxStep = 1 / 30;
          let dtRemain = t - physCursorT;
          let cur = lastPhysParams ?? evaluateClip(clip, t, { ...baseParams }, 1, { roles: project.parameterRoles }).parameters;
          while (dtRemain > 1e-6) {
            const step = dtRemain > maxStep ? maxStep : dtRemain;
            physCursorT += step;
            dtRemain -= step;
            cur = evaluateClip(clip, physCursorT, { ...baseParams }, 1, { roles: project.parameterRoles }).parameters;
            phys.evaluate(cur, step);
          }
          lastPhysParams = cur;
          frameParams = cur;
        }
      } else {
        frameParams = evaluateClip(clip, t, { ...baseParams }, 1, { roles: project.parameterRoles }).parameters;
      }

      let cam = refCam;
      let rotDeg = 0;
      if (opts.cameraTrack && t !== null) {
        const evalCam = evaluateCameraAtTime(opts.cameraTrack, project, t, w, h);
        cam = evalCam.camera;
        rotDeg = evalCam.rotationDeg;
        if (idx === 0) refCam = cam;
      }
      const rawScene = evaluateProject(project, frameParams);
      const scene = Math.abs(rotDeg) > 1e-3 ? rotateEvaluatedSceneAround(rawScene, cam.x, cam.y, rotDeg) : rawScene;
      renderer.renderScene(scene, cam, { clear: [0, 0, 0, 0] });
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels);

      // 翻转 Y 轴对齐画布顶向下坐标，同步更新全时域不透明交集掩码。
      for (let py = 0; py < h; py++) {
        const glRow = h - 1 - py;
        const rowOff = glRow * w * 4;
        const maskOff = py * w;
        for (let px = 0; px < w; px++) {
          const a = pixels[rowOff + px * 4 + 3]!;
          if (a < alphaThreshold) intersectOpaque[maskOff + px] = 0;
        }
      }

      const ring = 2;
      const calcRate = (yStart: number, yEnd: number, xStart: number, xEnd: number) => {
        let hit = 0;
        let tot = 0;
        for (let py = yStart; py < yEnd; py++) {
          const glRow = h - 1 - py;
          const rowOff = glRow * w * 4;
          for (let px = xStart; px < xEnd; px++) {
            tot++;
            if (pixels[rowOff + px * 4 + 3]! >= alphaThreshold) hit++;
          }
        }
        return tot > 0 ? (hit / tot) * 100 : 100;
      };
      const topPct = calcRate(0, ring, 0, w);
      const botPct = calcRate(h - ring, h, 0, w);
      const leftPct = calcRate(0, h, 0, ring);
      const rightPct = calcRate(0, h, w - ring, w);
      if (topPct < minTop) minTop = topPct;
      if (botPct < minBot) minBot = botPct;
      if (leftPct < minLeft) minLeft = leftPct;
      if (rightPct < minRight) minRight = rightPct;
      const frameEdges: ExposedEdge[] = [];
      if (topPct < 98) frameEdges.push('top');
      if (botPct < 98) frameEdges.push('bottom');
      if (leftPct < 98) frameEdges.push('left');
      if (rightPct < 98) frameEdges.push('right');
      if (frameEdges.length > 0) exposedFrameCount++;
      if (t !== null) frameExposureRecords.push({ time: t, edges: frameEdges });
      const frameMin = Math.min(topPct, botPct, leftPct, rightPct);
      if (frameMin < worstBorder) {
        worstBorder = frameMin;
        worstFrameTime = t === null ? null : round2(t);
      }
    }
  } finally {
    renderer.dispose();
  }

  const minBorderOpaquePct = round2(Math.min(minTop, minBot, minLeft, minRight));
  const exposedEdges: ExposedEdge[] = [];
  if (minTop < 98) exposedEdges.push('top');
  if (minBot < 98) exposedEdges.push('bottom');
  if (minLeft < 98) exposedEdges.push('left');
  if (minRight < 98) exposedEdges.push('right');
  const exposedTimeRanges = coalesceExposedTimeRanges(frameExposureRecords);

  // 仅当未使用动态旋转摄影机时，直接反映射全时交集掩码到画布世界坐标 ROI。
  let safeOpaqueRoi: WorldRoi | null = null;
  if (!opts.cameraTrack) {
    const insetRect = findLargestOpaqueInsetRect(intersectOpaque, w, h, 0.99);
    if (insetRect) {
      const worldX0 = refCam.x + (insetRect.x0 - w * 0.5) / refCam.scale;
      const worldY0 = refCam.y + (insetRect.y0 - h * 0.5) / refCam.scale;
      const worldX1 = refCam.x + (insetRect.x1 + 1 - w * 0.5) / refCam.scale;
      const worldY1 = refCam.y + (insetRect.y1 + 1 - h * 0.5) / refCam.scale;
      safeOpaqueRoi = {
        x: round1(worldX0),
        y: round1(worldY0),
        width: round1(Math.max(1, worldX1 - worldX0)),
        height: round1(Math.max(1, worldY1 - worldY0)),
      };
    }
  }

  return {
    scanMode,
    fps,
    range,
    includePhysics,
    sampleCount: times.length,
    width: w,
    height: h,
    clipId: clip?.id ?? null,
    alphaThreshold,
    minBorderOpaquePct,
    edgeCoveragePct: {
      top: round2(minTop),
      bottom: round2(minBot),
      left: round2(minLeft),
      right: round2(minRight),
    },
    exposedEdges,
    exposedFrameCount,
    exposedTimeRanges,
    worstFrameTime,
    safeOpaqueRoi,
  };
}
