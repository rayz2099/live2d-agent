/**
 * 参考视频定量运动测轨器（纯 TS + 项目内置 ffmpeg）。
 *
 * 将视频缩放至长边 <= 360px 读取连续灰度原始流，对各 ROI 执行：
 * - flow_xy：首帧高通梯度模板归一化互相关（NCC）跟踪局部平移 (dx, dy)
 * - span_x / span_y：ROI 内强边缘投影跨度变化量
 * 输出可直接喂给 l2d_motion_ops(generate_organic_curve) 的归一化反转点、主导周期与相对相位滞后。
 */

import { resolveFfmpegBin } from "../export-delivery";
import { probeVideo, VideoInputError } from "./service";

export type MotionTrackMode = "span_x" | "span_y" | "flow_xy";

export interface MotionTrackRoiInput {
  id: string;
  /** 0..1000 归一化框选 [x1, y1, x2, y2]。 */
  bbox1000: [number, number, number, number];
  mode: MotionTrackMode;
}

export interface MotionTrackReversal {
  time: number;
  value: number;
}

export interface MotionTrackRoiResult {
  id: string;
  mode: MotionTrackMode;
  samples: number;
  /** 相对首个 ROI 的互相关相位滞后（秒，正值表示当前 ROI 晚于基准 ROI）。 */
  lagSec: number;
  dominantCycleSec: number | null;
  peakAmplitudePx: number;
  reversals: MotionTrackReversal[];
  normalizedValues: number[];
}

export interface MeasureVideoMotionInput {
  videoPath: string;
  rois: MotionTrackRoiInput[];
  sampleFps?: number;
  maxFrames?: number;
}

export interface MeasureVideoMotionOutput {
  videoWidth: number;
  videoHeight: number;
  scaledWidth: number;
  scaledHeight: number;
  sampleFps: number;
  durationSec: number;
  frameCount: number;
  rois: MotionTrackRoiResult[];
}

interface PixelRoi {
  x0: number;
  y0: number;
  w: number;
  h: number;
}

function clampInt(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, Math.round(v)));
}

function bboxToPixelRoi(b: [number, number, number, number], fw: number, fh: number): PixelRoi {
  const x0 = clampInt((b[0] / 1000) * fw, 0, fw - 2);
  const y0 = clampInt((b[1] / 1000) * fh, 0, fh - 2);
  const x1 = clampInt((b[2] / 1000) * fw, x0 + 2, fw);
  const y1 = clampInt((b[3] / 1000) * fh, y0 + 2, fh);
  return { x0, y0, w: x1 - x0, h: y1 - y0 };
}

/** 对灰度帧计算轻量中心差分梯度幅值，消除明暗背景闪烁对跟踪的干扰。 */
function computeGradMag(gray: Uint8Array, fw: number, fh: number): Float32Array {
  const out = new Float32Array(fw * fh);
  for (let y = 1; y < fh - 1; y++) {
    const row = y * fw;
    for (let x = 1; x < fw - 1; x++) {
      const gx = gray[row + x + 1]! - gray[row + x - 1]!;
      const gy = gray[row + x + fw]! - gray[row + x - fw]!;
      out[row + x] = Math.abs(gx) + Math.abs(gy);
    }
  }
  return out;
}

function extractPatch(grad: Float32Array, fw: number, roi: PixelRoi): { data: Float32Array; mean: number; norm: number } {
  const data = new Float32Array(roi.w * roi.h);
  let sum = 0;
  for (let dy = 0; dy < roi.h; dy++) {
    const srcOff = (roi.y0 + dy) * fw + roi.x0;
    const dstOff = dy * roi.w;
    for (let dx = 0; dx < roi.w; dx++) {
      const v = grad[srcOff + dx]!;
      data[dstOff + dx] = v;
      sum += v;
    }
  }
  const mean = sum / data.length;
  let sq = 0;
  for (let i = 0; i < data.length; i++) {
    const d = data[i]! - mean;
    data[i] = d;
    sq += d * d;
  }
  return { data, mean, norm: Math.sqrt(Math.max(1e-6, sq)) };
}

function matchFlowDisplacement(
  grad: Float32Array,
  fw: number,
  fh: number,
  roi: PixelRoi,
  tpl: Float32Array,
  tplNorm: number,
  searchX: number,
  searchY: number,
): [number, number] {
  let bestScore = -2;
  let bestDx = 0;
  let bestDy = 0;
  const maxSx = Math.max(0, Math.min(searchX, fw - roi.w));
  const maxSy = Math.max(0, Math.min(searchY, fh - roi.h));
  const minX = Math.max(0, roi.x0 - maxSx);
  const maxX = Math.min(fw - roi.w, roi.x0 + maxSx);
  const minY = Math.max(0, roi.y0 - maxSy);
  const maxY = Math.min(fh - roi.h, roi.y0 + maxSy);
  const n = roi.w * roi.h;

  for (let sy = minY; sy <= maxY; sy += 2) {
    for (let sx = minX; sx <= maxX; sx += 2) {
      let sum = 0;
      for (let dy = 0; dy < roi.h; dy++) {
        const off = (sy + dy) * fw + sx;
        for (let dx = 0; dx < roi.w; dx++) sum += grad[off + dx]!;
      }
      const mean = sum / n;
      let dot = 0;
      let sq = 0;
      for (let dy = 0; dy < roi.h; dy++) {
        const off = (sy + dy) * fw + sx;
        const tOff = dy * roi.w;
        for (let dx = 0; dx < roi.w; dx++) {
          const v = grad[off + dx]! - mean;
          dot += v * tpl[tOff + dx]!;
          sq += v * v;
        }
      }
      const score = dot / Math.max(1e-6, tplNorm * Math.sqrt(sq));
      if (score > bestScore) {
        bestScore = score;
        bestDx = sx - roi.x0;
        bestDy = sy - roi.y0;
      }
    }
  }

  // 1px 局部精修
  const refX = bestDx + roi.x0;
  const refY = bestDy + roi.y0;
  for (let sy = Math.max(minY, refY - 1); sy <= Math.min(maxY, refY + 1); sy++) {
    for (let sx = Math.max(minX, refX - 1); sx <= Math.min(maxX, refX + 1); sx++) {
      let sum = 0;
      for (let dy = 0; dy < roi.h; dy++) {
        const off = (sy + dy) * fw + sx;
        for (let dx = 0; dx < roi.w; dx++) sum += grad[off + dx]!;
      }
      const mean = sum / n;
      let dot = 0;
      let sq = 0;
      for (let dy = 0; dy < roi.h; dy++) {
        const off = (sy + dy) * fw + sx;
        const tOff = dy * roi.w;
        for (let dx = 0; dx < roi.w; dx++) {
          const v = grad[off + dx]! - mean;
          dot += v * tpl[tOff + dx]!;
          sq += v * v;
        }
      }
      const score = dot / Math.max(1e-6, tplNorm * Math.sqrt(sq));
      if (score > bestScore) {
        bestScore = score;
        bestDx = sx - roi.x0;
        bestDy = sy - roi.y0;
      }
    }
  }
  return [bestDx, bestDy];
}

function measureEdgeSpan(grad: Float32Array, fw: number, roi: PixelRoi, alongX: boolean): number {
  let maxG = 0;
  for (let dy = 0; dy < roi.h; dy++) {
    const off = (roi.y0 + dy) * fw + roi.x0;
    for (let dx = 0; dx < roi.w; dx++) {
      const g = grad[off + dx]!;
      if (g > maxG) maxG = g;
    }
  }
  const thr = Math.max(18, maxG * 0.25);
  let minPos = alongX ? roi.w : roi.h;
  let maxPos = -1;
  for (let dy = 0; dy < roi.h; dy++) {
    const off = (roi.y0 + dy) * fw + roi.x0;
    for (let dx = 0; dx < roi.w; dx++) {
      if (grad[off + dx]! >= thr) {
        const pos = alongX ? dx : dy;
        if (pos < minPos) minPos = pos;
        if (pos > maxPos) maxPos = pos;
      }
    }
  }
  return maxPos >= minPos ? maxPos - minPos : 0;
}

function smooth3Tap(vals: readonly number[]): number[] {
  const n = vals.length;
  if (n < 3) return [...vals];
  const out = new Array<number>(n);
  out[0] = vals[0]!;
  out[n - 1] = vals[n - 1]!;
  for (let i = 1; i < n - 1; i++) {
    out[i] = 0.25 * vals[i - 1]! + 0.5 * vals[i]! + 0.25 * vals[i + 1]!;
  }
  return out;
}

function normalizeSignal(vals: readonly number[]): { norm: number[]; peak: number } {
  let mean = 0;
  for (const v of vals) mean += v;
  mean /= Math.max(1, vals.length);
  let peak = 0;
  const centered = vals.map((v) => {
    const d = v - mean;
    if (Math.abs(d) > peak) peak = Math.abs(d);
    return d;
  });
  if (peak < 1e-4) return { norm: vals.map(() => 0), peak: 0 };
  return { norm: centered.map((d) => Math.round((d / peak) * 1000) / 1000), peak };
}

function extractReversals(norm: readonly number[], fps: number): MotionTrackReversal[] {
  if (norm.length < 3) return [];
  const raw: MotionTrackReversal[] = [];
  for (let i = 1; i < norm.length - 1; i++) {
    const prev = norm[i - 1]!;
    const cur = norm[i]!;
    const next = norm[i + 1]!;
    const isPeak = cur >= prev && cur > next;
    const isTrough = cur <= prev && cur < next;
    if (isPeak || isTrough) {
      raw.push({ time: Math.round((i / fps) * 1000) / 1000, value: cur });
    }
  }
  // 按显著性过滤细小抖动，保留真实反转极值。
  const filtered: MotionTrackReversal[] = [];
  for (const pt of raw) {
    if (filtered.length === 0) {
      filtered.push(pt);
      continue;
    }
    const last = filtered[filtered.length - 1]!;
    const sameSign = (pt.value >= last.value && filtered.length >= 2 && last.value >= filtered[filtered.length - 2]!.value) ||
      (pt.value <= last.value && filtered.length >= 2 && last.value <= filtered[filtered.length - 2]!.value);
    if (sameSign) {
      if (Math.abs(pt.value) > Math.abs(last.value)) filtered[filtered.length - 1] = pt;
    } else if (Math.abs(pt.value - last.value) >= 0.3) {
      filtered.push(pt);
    }
  }
  return filtered;
}

function estimateCycleSec(revs: readonly MotionTrackReversal[]): number | null {
  if (revs.length < 3) return null;
  const spans: number[] = [];
  for (let i = 2; i < revs.length; i++) {
    spans.push(revs[i]!.time - revs[i - 2]!.time);
  }
  const avg = spans.reduce((a, b) => a + b, 0) / spans.length;
  return avg > 0.05 ? Math.round(avg * 1000) / 1000 : null;
}

/** 互相关估算 target 相对 ref 的时间滞后（正值表示 target 晚于 ref）。 */
function estimateLagSec(ref: readonly number[], target: readonly number[], fps: number): number {
  const n = Math.min(ref.length, target.length);
  const maxLag = Math.min(Math.floor(n / 3), Math.round(fps * 1.2));
  let bestLag = 0;
  let bestCorr = -Infinity;
  for (let lag = -maxLag; lag <= maxLag; lag++) {
    let dot = 0;
    let nr = 0;
    let nt = 0;
    for (let i = 0; i < n; i++) {
      const j = i + lag;
      if (j < 0 || j >= n) continue;
      const a = ref[i]!;
      const b = target[j]!;
      dot += a * b;
      nr += a * a;
      nt += b * b;
    }
    const corr = dot / Math.max(1e-6, Math.sqrt(nr * nt));
    if (corr > bestCorr) {
      bestCorr = corr;
      bestLag = lag;
    }
  }
  return Math.round((bestLag / fps) * 1000) / 1000;
}

/** 通过 ffmpeg 读取连续灰度流并定量测出各 ROI 的反转点、主导周期与滞后关系。 */
export async function measureVideoMotion(input: MeasureVideoMotionInput): Promise<MeasureVideoMotionOutput> {
  if (!Array.isArray(input.rois) || input.rois.length === 0) {
    throw new VideoInputError("measureVideoMotion 至少需要 1 个 ROI", 400);
  }
  const sampleFps = Math.max(5, Math.min(30, input.sampleFps ?? 12));
  const maxFrames = Math.max(12, Math.min(360, input.maxFrames ?? 180));
  const meta = await probeVideo(input.videoPath);
  const scale = Math.min(1, 360 / Math.max(meta.width, meta.height));
  const sw = Math.max(32, Math.round((meta.width * scale) / 2) * 2);
  const sh = Math.max(32, Math.round((meta.height * scale) / 2) * 2);
  const frameBytes = sw * sh;

  const ffmpeg = resolveFfmpegBin();
  const proc = Bun.spawn(
    [
      ffmpeg,
      "-v", "error",
      "-i", input.videoPath,
      "-an",
      "-vf", `fps=${sampleFps},scale=${sw}:${sh}:flags=area`,
      "-frames:v", String(maxFrames),
      "-pix_fmt", "gray",
      "-f", "rawvideo",
      "-",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [rawBuf, stderrText, exitCode] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new VideoInputError(`ffmpeg 解码灰度帧失败：${stderrText.trim() || `exit ${exitCode}`}`, 500);
  }
  const bytes = new Uint8Array(rawBuf);
  const frameCount = Math.floor(bytes.byteLength / frameBytes);
  if (frameCount < 3) {
    throw new VideoInputError(`有效采样帧过少（${frameCount}），无法执行运动测轨`, 400);
  }

  const pxRois = input.rois.map((r) => ({ spec: r, roi: bboxToPixelRoi(r.bbox1000, sw, sh) }));
  const series = pxRois.map(() => [] as number[]);
  const flowDx = pxRois.map(() => [] as number[]);
  const flowDy = pxRois.map(() => [] as number[]);
  const flowTemplates: Array<{ data: Float32Array; norm: number } | null> = pxRois.map(() => null);
  const searchX = Math.max(8, Math.round(sw * 0.14));
  const searchY = Math.max(8, Math.round(sh * 0.14));

  for (let fi = 0; fi < frameCount; fi++) {
    const frame = bytes.subarray(fi * frameBytes, (fi + 1) * frameBytes);
    const grad = computeGradMag(frame, sw, sh);
    for (let ri = 0; ri < pxRois.length; ri++) {
      const { spec, roi } = pxRois[ri]!;
      if (spec.mode === "flow_xy") {
        if (fi === 0) {
          flowTemplates[ri] = extractPatch(grad, sw, roi);
          flowDx[ri]!.push(0);
          flowDy[ri]!.push(0);
        } else {
          const tpl = flowTemplates[ri]!;
          const [dx, dy] = matchFlowDisplacement(grad, sw, sh, roi, tpl.data, tpl.norm, searchX, searchY);
          flowDx[ri]!.push(dx);
          flowDy[ri]!.push(dy);
        }
      } else {
        series[ri]!.push(measureEdgeSpan(grad, sw, roi, spec.mode === "span_x"));
      }
    }
  }

  // flow_xy 按全片方差统一选定主导轴，防止对角微抖导致单帧轴向翻转跳变。
  const varianceOf = (vals: readonly number[]): number => {
    const mean = vals.reduce((a, b) => a + b, 0) / Math.max(1, vals.length);
    return vals.reduce((acc, v) => acc + (v - mean) * (v - mean), 0) / Math.max(1, vals.length);
  };
  for (let ri = 0; ri < pxRois.length; ri++) {
    if (pxRois[ri]!.spec.mode !== "flow_xy") continue;
    series[ri] = varianceOf(flowDx[ri]!) >= varianceOf(flowDy[ri]!) ? flowDx[ri]! : flowDy[ri]!;
  }

  const normalizedList = series.map((arr) => normalizeSignal(smooth3Tap(arr)));
  const refNorm = normalizedList[0]!.norm;
  const rois: MotionTrackRoiResult[] = pxRois.map(({ spec }, idx) => {
    const { norm, peak } = normalizedList[idx]!;
    const reversals = extractReversals(norm, sampleFps);
    const lagSec = idx === 0 ? 0 : estimateLagSec(refNorm, norm, sampleFps);
    return {
      id: spec.id,
      mode: spec.mode,
      samples: frameCount,
      lagSec,
      dominantCycleSec: estimateCycleSec(reversals),
      peakAmplitudePx: Math.round(peak * 100) / 100,
      reversals,
      normalizedValues: norm,
    };
  });

  return {
    videoWidth: meta.width,
    videoHeight: meta.height,
    scaledWidth: sw,
    scaledHeight: sh,
    sampleFps,
    durationSec: Math.round((frameCount / sampleFps) * 1000) / 1000,
    frameCount,
    rois,
  };
}
