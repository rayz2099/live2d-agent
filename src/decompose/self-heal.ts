/**
 * C 层确定性自愈内核：以原画可见区像素为唯一真值，修正生成式拆层的语义脑补与外围漏拆。
 *
 * 为何独立成模块：
 * 1. `dag-pipeline.ts` 已逼近千行上限，集中承载漂移审计、差分重抠、残差打捞与后处理编排可保持单文件 <= 1000 行；
 * 2. 所有算子均为零 API 费用的纯函数，同时供 DAG 自动流水线与 `script-sdk.ts` 沙箱脚本复用。
 */
import { applyColorBleed } from "../inpaint/color-bleed";
import { autoOrderLayersBottomToTop } from "./layer-order";
import {
  applyAcceleratorPostProcess,
  PROTECTED_UNDERLAY_RE,
  TRANSLUCENT_LAYER_RE,
  type PostProcessLayerInput,
} from "./layer-postprocess";
import { fromRgbaImage, toRgbaImage } from "./rgba-utils";
import type { PreBackfillDriftFinding, RgbaBuffer, SelfHealRecord } from "./types";

export { PROTECTED_UNDERLAY_RE, TRANSLUCENT_LAYER_RE };

const FACIAL_DRIFT_RE =
  /(?:nose_?mouth|brow|eye_?sclera|eye_?iris|eye_?lashes|eye_?highlight)|鼻|嘴|口|眉|眼/i;

const FACE_BASE_RE = /(?:face_?base|head_?base)|脸底|面底|素脸/i;
const NOSE_MOUTH_RE = /(?:nose_?mouth)|鼻口/i;
const BACK_HAIR_RE = /(?:back_?hair|rear_?hair)|后发|背发/i;
const BACK_WINGS_RE = /(?:back_?wings?)|羽翼|翅膀/i;

export interface PositionedSelfHealLayer {
  name: string;
  rgba: RgbaBuffer;
  left: number;
  top: number;
  lyid?: number;
}

function clampByte(v: number): number {
  if (v <= 0) return 0;
  if (v >= 255) return 255;
  return v | 0;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function blitToCanvas(layer: RgbaBuffer, left: number, top: number, cw: number, ch: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(cw * ch * 4);
  const sd = layer.data;
  const sw = layer.width;
  const sh = layer.height;
  for (let y = 0; y < sh; y++) {
    const dy = top + y;
    if (dy < 0 || dy >= ch) continue;
    const srcRow = y * sw;
    const dstRow = dy * cw;
    for (let x = 0; x < sw; x++) {
      const dx = left + x;
      if (dx < 0 || dx >= cw) continue;
      const si = (srcRow + x) * 4;
      const di = (dstRow + dx) * 4;
      out[di] = sd[si]!;
      out[di + 1] = sd[si + 1]!;
      out[di + 2] = sd[si + 2]!;
      out[di + 3] = sd[si + 3]!;
    }
  }
  return out;
}

function compositeAllLayers(layers: readonly PositionedSelfHealLayer[], cw: number, ch: number): Uint8ClampedArray {
  const comp = new Uint8ClampedArray(cw * ch * 4);
  for (const l of layers) {
    const sd = l.rgba.data;
    const sw = l.rgba.width;
    const sh = l.rgba.height;
    for (let y = 0; y < sh; y++) {
      const dy = l.top + y;
      if (dy < 0 || dy >= ch) continue;
      const sRow = y * sw;
      const dRow = dy * cw;
      for (let x = 0; x < sw; x++) {
        const dx = l.left + x;
        if (dx < 0 || dx >= cw) continue;
        const si = (sRow + x) * 4;
        const sa = sd[si + 3]! / 255;
        if (sa <= 0) continue;
        const di = (dRow + dx) * 4;
        const da = comp[di + 3]! / 255;
        const outA = sa + da * (1 - sa);
        if (outA <= 1e-6) continue;
        const inv = 1 - sa;
        comp[di] = clampByte(Math.round((sd[si]! * sa + comp[di]! * da * inv) / outA));
        comp[di + 1] = clampByte(Math.round((sd[si + 1]! * sa + comp[di + 1]! * da * inv) / outA));
        comp[di + 2] = clampByte(Math.round((sd[si + 2]! * sa + comp[di + 2]! * da * inv) / outA));
        comp[di + 3] = clampByte(Math.round(outA * 255));
      }
    }
  }
  return comp;
}

function trimCanvasBuffer(
  buf: Uint8ClampedArray,
  cw: number,
  ch: number,
  bleedDepth: number,
  alphaEps = 1,
): { rgba: RgbaBuffer; left: number; top: number } | null {
  let minX = cw;
  let minY = ch;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < ch; y++) {
    const row = y * cw;
    for (let x = 0; x < cw; x++) {
      const oi = (row + x) * 4;
      if (buf[oi + 3]! < alphaEps) {
        buf[oi + 3] = 0;
        continue;
      }
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < minX || maxY < minY) return null;
  const w = maxX - minX + 1;
  const h = maxY - minY + 1;
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    const srcRow = (minY + y) * cw;
    const dstRow = y * w;
    for (let x = 0; x < w; x++) {
      const si = (srcRow + minX + x) * 4;
      const di = (dstRow + x) * 4;
      const a = buf[si + 3]!;
      out[di + 3] = a;
      if (a > 0) {
        out[di] = buf[si]!;
        out[di + 1] = buf[si + 1]!;
        out[di + 2] = buf[si + 2]!;
      }
    }
  }
  let rgba: RgbaBuffer = { width: w, height: h, data: out };
  if (bleedDepth > 0) {
    rgba = fromRgbaImage(applyColorBleed(toRgbaImage(rgba), bleedDepth));
  }
  return { rgba, left: minX, top: minY };
}

/** 8-连通域原地过滤（保留满足 minArea 与可选核心最小计数条件的连通域）。 */
function filterConnectedComponents8(
  mask: Uint8Array,
  w: number,
  h: number,
  minArea: number,
  coreMask?: Uint8Array,
  minCorePixels = 0,
): { kept: Uint8Array; componentCount: number } {
  const total = w * h;
  const visited = new Uint8Array(total);
  const kept = new Uint8Array(total);
  const queue = new Int32Array(total);
  let componentCount = 0;

  for (let start = 0; start < total; start++) {
    if (!mask[start] || visited[start]) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    visited[start] = 1;
    let coreCnt = coreMask && coreMask[start] ? 1 : 0;

    while (head < tail) {
      const cur = queue[head++]!;
      const cx = cur % w;
      const cy = (cur - cx) / w;
      const y0 = cy > 0 ? cy - 1 : 0;
      const y1 = cy + 1 < h ? cy + 1 : h - 1;
      const x0 = cx > 0 ? cx - 1 : 0;
      const x1 = cx + 1 < w ? cx + 1 : w - 1;
      for (let ny = y0; ny <= y1; ny++) {
        const row = ny * w;
        for (let nx = x0; nx <= x1; nx++) {
          const ni = row + nx;
          if (!mask[ni] || visited[ni]) continue;
          visited[ni] = 1;
          queue[tail++] = ni;
          if (coreMask && coreMask[ni]) coreCnt++;
        }
      }
    }

    if (tail >= minArea && coreCnt >= minCorePixels) {
      componentCount++;
      for (let k = 0; k < tail; k++) kept[queue[k]!] = 1;
    }
  }
  return { kept, componentCount };
}

/** 切比雪夫（方形）快速二值膨胀，避免在 3898x3500 大图上跑高开销嵌套核卷积。 */
function dilateBinaryMaskRect(mask: Uint8Array, w: number, h: number, radius: number): Uint8Array {
  if (radius <= 0) return new Uint8Array(mask);
  const r = Math.round(radius);
  const horiz = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let active = 0;
    for (let x = 0; x < Math.min(w, r); x++) active += mask[row + x]!;
    for (let x = 0; x < w; x++) {
      const addIdx = x + r;
      if (addIdx < w) active += mask[row + addIdx]!;
      if (active > 0) horiz[row + x] = 1;
      const remIdx = x - r;
      if (remIdx >= 0) active -= mask[row + remIdx]!;
    }
  }
  const out = new Uint8Array(w * h);
  for (let x = 0; x < w; x++) {
    let active = 0;
    for (let y = 0; y < Math.min(h, r); y++) active += horiz[y * w + x]!;
    for (let y = 0; y < h; y++) {
      const addY = y + r;
      if (addY < h) active += horiz[addY * w + x]!;
      if (active > 0) out[y * w + x] = 1;
      const remY = y - r;
      if (remY >= 0) active -= horiz[remY * w + x]!;
    }
  }
  return out;
}

/**
 * 回填前局部漂移审计：必须在 `preserveSourcePixels` 覆盖 RGB 之前调用，
 * 避免原画回填把模型“大嘴改画/五官位移”等严重语义漂移压成看似正常的低合图 RMSE。
 */
export function auditPreBackfillDrift(
  layers: readonly PositionedSelfHealLayer[],
  origRgba: RgbaBuffer,
  opts?: { targetRe?: RegExp; minPixels?: number; warnRmse?: number; errorRmse?: number },
): PreBackfillDriftFinding[] {
  const cw = origRgba.width;
  const ch = origRgba.height;
  const targetRe = opts?.targetRe ?? FACIAL_DRIFT_RE;
  const minPixels = opts?.minPixels ?? 64;
  const warnRmse = opts?.warnRmse ?? 25;
  const errorRmse = opts?.errorRmse ?? 45;
  const src = origRgba.data;

  // 逐层从顶到底维护累积透射率，仅对真正可见（未被更上层遮挡）的像素记账误差。
  const trans = new Float32Array(cw * ch);
  trans.fill(1.0);
  const findings: PreBackfillDriftFinding[] = [];

  for (let k = layers.length - 1; k >= 0; k--) {
    const l = layers[k]!;
    const check = targetRe.test(l.name);
    let coreSq = 0;
    let coreCnt = 0;
    let shellSq = 0;
    let shellCnt = 0;
    let drifted = 0;
    let minX = cw;
    let minY = ch;
    let maxX = -1;
    let maxY = -1;

    const ld = l.rgba.data;
    const lw = l.rgba.width;
    const lh = l.rgba.height;
    for (let y = 0; y < lh; y++) {
      const cy = l.top + y;
      if (cy < 0 || cy >= ch) continue;
      const sRow = y * lw;
      const cRow = cy * cw;
      for (let x = 0; x < lw; x++) {
        const cx = l.left + x;
        if (cx < 0 || cx >= cw) continue;
        const si = (sRow + x) * 4;
        const aByte = ld[si + 3]!;
        if (aByte === 0) continue;
        const idx = cRow + cx;
        const t = trans[idx]!;
        if (check && t >= 0.85) {
          const oi = idx * 4;
          // 跳过原画全透明像素，避免背景脏 RGB 被误计入语义漂移误差。
          if (src[oi + 3]! === 0) {
            trans[idx] = t * (1 - aByte / 255);
            continue;
          }
          const dr = ld[si]! - src[oi]!;
          const dg = ld[si + 1]! - src[oi + 1]!;
          const db = ld[si + 2]! - src[oi + 2]!;
          const mse = (dr * dr + dg * dg + db * db) / 3;
          if (aByte >= 217) {
            coreSq += mse;
            coreCnt++;
          } else {
            shellSq += mse;
            shellCnt++;
          }
          if (Math.sqrt(mse) >= warnRmse) drifted++;
          if (cx < minX) minX = cx;
          if (cx > maxX) maxX = cx;
          if (cy < minY) minY = cy;
          if (cy > maxY) maxY = cy;
        }
        trans[idx] = t * (1 - aByte / 255);
      }
    }

    if (!check || coreCnt + shellCnt < minPixels || maxX < minX) continue;
    const coreRmse = coreCnt > 0 ? Math.round(Math.sqrt(coreSq / coreCnt) * 100) / 100 : 0;
    const shellRmse = shellCnt > 0 ? Math.round(Math.sqrt(shellSq / shellCnt) * 100) / 100 : 0;
    const worst = Math.max(coreRmse, shellRmse);
    if (worst < warnRmse) continue;
    const severity: "warn" | "error" = worst >= errorRmse ? "error" : "warn";
    findings.push({
      layerName: l.name,
      ...(l.lyid !== undefined ? { lyid: l.lyid } : {}),
      coreRmse,
      shellRmse,
      driftedPixels: drifted,
      bbox: [minX, minY, maxX - minX + 1, maxY - minY + 1],
      severity,
      summary: `回填前检出「${l.name}」语义漂移（核心 RMSE=${coreRmse}, 半透明壳 RMSE=${shellRmse}, 漂移像素=${drifted}）`,
    });
  }
  return findings;
}

export interface DiffMatteParams {
  orig: RgbaBuffer;
  underlay: RgbaBuffer;
  proposal: RgbaBuffer;
  /** 位于前景之上的遮挡层掩码（>=32 排除），防止刘海/侧发混入嘴鼻差分结果。 */
  upperOccluderMask?: Uint8Array;
  lowThresh?: number;
  highThresh?: number;
  dilatePx?: number;
  bleedDepth?: number;
  minProposalIslandPx?: number;
  minMatteIslandPx?: number;
}

export interface DiffMatteResult {
  rgba: RgbaBuffer;
  beforeRmse: number;
  afterRmse: number;
  mattePixels: number;
}

/**
 * 利用干净底图（如 `face_base`）与原画色差反抠前景软蒙版，彻底免疫生成式小五官脑补改画。
 * 过渡羽化带通过安全反解 Porter-Duff OVER 输出直通 RGB，使叠回底图后像素级还原原画笔触。
 */
export function diffMatteFromUnderlay(params: DiffMatteParams): DiffMatteResult {
  const { orig, underlay, proposal, upperOccluderMask } = params;
  const cw = orig.width;
  const ch = orig.height;
  const total = cw * ch;
  if (underlay.width !== cw || underlay.height !== ch || proposal.width !== cw || proposal.height !== ch) {
    throw new Error("diffMatteFromUnderlay 要求 orig / underlay / proposal 同画布尺寸");
  }
  const lowThresh = params.lowThresh ?? 6;
  const highThresh = params.highThresh ?? 26;
  const dilatePx = params.dilatePx ?? 14;
  const bleedDepth = params.bleedDepth ?? 4;
  const minPropIsland = params.minProposalIslandPx ?? 24;
  const minMatteIsland = params.minMatteIslandPx ?? 12;

  const od = orig.data;
  const ud = underlay.data;
  const pd = proposal.data;

  // 1) 在底图不透明区过滤 proposal 远端孤立噪点，避免将脸颊外杂点扩进支撑域。
  const rawProp = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    const o = i * 4;
    if (pd[o + 3]! >= 16 && ud[o + 3]! >= 128) rawProp[i] = 1;
  }
  const { kept: cleanProp } = filterConnectedComponents8(rawProp, cw, ch, minPropIsland);
  const support = dilateBinaryMaskRect(cleanProp, cw, ch, dilatePx);

  // 2) 计算融合色差 soft matte 并统计去噪。
  const rawMatte = new Uint8Array(total);
  const alphaFloat = new Float32Array(total);
  for (let i = 0; i < total; i++) {
    if (!support[i]) continue;
    const o = i * 4;
    if (ud[o + 3]! < 128) continue;
    if (upperOccluderMask && upperOccluderMask[i]! >= 96) continue;
    const dr = Math.abs(od[o]! - ud[o]!);
    const dg = Math.abs(od[o + 1]! - ud[o + 1]!);
    const db = Math.abs(od[o + 2]! - ud[o + 2]!);
    const rms = Math.sqrt((dr * dr + dg * dg + db * db) / 3);
    const maxC = Math.max(dr, dg, db);
    const delta = 0.65 * rms + 0.35 * maxC;
    const aNorm = smoothstep(lowThresh, highThresh, delta);
    if (aNorm > 0.01) {
      alphaFloat[i] = aNorm;
      rawMatte[i] = 1;
    }
  }
  const { kept: cleanMatte } = filterConnectedComponents8(rawMatte, cw, ch, minMatteIsland);

  const outBuf = new Uint8ClampedArray(total * 4);
  let mattePixels = 0;
  let beforeSq = 0;
  let afterSq = 0;
  let evalCnt = 0;

  for (let i = 0; i < total; i++) {
    if (!support[i]) continue;
    const o = i * 4;
    if (ud[o + 3]! < 128) continue;
    if (upperOccluderMask && upperOccluderMask[i]! >= 96) continue;

    // 计算 proposal 叠在底图上对原画的基准误差。
    const pa = pd[o + 3]! / 255;
    const br = pd[o]! * pa + ud[o]! * (1 - pa);
    const bg = pd[o + 1]! * pa + ud[o + 1]! * (1 - pa);
    const bb = pd[o + 2]! * pa + ud[o + 2]! * (1 - pa);
    const bdr = br - od[o]!;
    const bdg = bg - od[o + 1]!;
    const bdb = bb - od[o + 2]!;
    beforeSq += (bdr * bdr + bdg * bdg + bdb * bdb) / 3;
    evalCnt++;

    let fr = ud[o]!;
    let fg = ud[o + 1]!;
    let fb = ud[o + 2]!;

    if (cleanMatte[i]) {
      const aNorm = alphaFloat[i]!;
      const aByte = clampByte(Math.round(aNorm * 255));
      if (aByte > 0) {
        let rr: number;
        let rg: number;
        let rb: number;
        if (aNorm >= 0.99) {
          rr = od[o]!;
          rg = od[o + 1]!;
          rb = od[o + 2]!;
        } else {
          // 下限钳位 0.35 防止极小 Alpha 反解噪声放大，同时保留原画过渡羽化色彩。
          const denom = Math.max(aNorm, 0.35);
          rr = clampByte(Math.round(ud[o]! + (od[o]! - ud[o]!) / denom));
          rg = clampByte(Math.round(ud[o + 1]! + (od[o + 1]! - ud[o + 1]!) / denom));
          rb = clampByte(Math.round(ud[o + 2]! + (od[o + 2]! - ud[o + 2]!) / denom));
        }
        outBuf[o] = rr;
        outBuf[o + 1] = rg;
        outBuf[o + 2] = rb;
        outBuf[o + 3] = aByte;
        mattePixels++;
        const oa = aByte / 255;
        fr = rr * oa + ud[o]! * (1 - oa);
        fg = rg * oa + ud[o + 1]! * (1 - oa);
        fb = rb * oa + ud[o + 2]! * (1 - oa);
      }
    }

    const adr = fr - od[o]!;
    const adg = fg - od[o + 1]!;
    const adb = fb - od[o + 2]!;
    afterSq += (adr * adr + adg * adg + adb * adb) / 3;
  }

  let rgba: RgbaBuffer = { width: cw, height: ch, data: outBuf };
  if (bleedDepth > 0 && mattePixels > 0) {
    rgba = fromRgbaImage(applyColorBleed(toRgbaImage(rgba), bleedDepth));
  }
  return {
    rgba,
    beforeRmse: evalCnt > 0 ? Math.round(Math.sqrt(beforeSq / evalCnt) * 100) / 100 : 0,
    afterRmse: evalCnt > 0 ? Math.round(Math.sqrt(afterSq / evalCnt) * 100) / 100 : 0,
    mattePixels,
  };
}

export interface ResidualRescueResult {
  layer: PositionedSelfHealLayer | null;
  rescuedComponents: number;
  rescuedPixels: number;
  /** 残差区中有多少像素叠在既有半透明前景之上（决定是否必须置于顶层保证 Alpha 解算精确）。 */
  overlappingPixels: number;
  rmseBefore: number;
  rmseAfter: number;
}

function rgbaCompositeRmse(comp: Uint8ClampedArray, orig: Uint8ClampedArray, total: number): number {
  let sq = 0;
  for (let i = 0; i < total; i++) {
    const o = i * 4;
    const dr = comp[o]! - orig[o]!;
    const dg = comp[o + 1]! - orig[o + 1]!;
    const db = comp[o + 2]! - orig[o + 2]!;
    const da = comp[o + 3]! - orig[o + 3]!;
    sq += (dr * dr + dg * dg + db * db + da * da) * 0.25;
  }
  return Math.round(Math.sqrt(sq / Math.max(1, total)) * 100) / 100;
}

/**
 * 残差无损打捞：对比原画与当前全层合图，在不损失 2px 细发丝/飘羽的前提下捞回漏拆外围细节。
 */
export function extractResidualAccessories(
  orig: RgbaBuffer,
  layers: readonly PositionedSelfHealLayer[],
  opts?: { minArea?: number; minCorePixels?: number; dilatePx?: number; bleedDepth?: number; layerName?: string },
): ResidualRescueResult {
  const cw = orig.width;
  const ch = orig.height;
  const total = cw * ch;
  const minArea = opts?.minArea ?? 48;
  const minCorePixels = opts?.minCorePixels ?? 24;
  const dilatePx = opts?.dilatePx ?? 2;
  const bleedDepth = opts?.bleedDepth ?? 4;
  const layerName = opts?.layerName ?? "residual_details";

  const comp = compositeAllLayers(layers, cw, ch);
  const od = orig.data;
  const rmseBefore = rgbaCompositeRmse(comp, od, total);

  const missing = new Uint8Array(total);
  const core = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    const o = i * 4;
    const oa = od[o + 3]!;
    const ca = comp[o + 3]!;
    if (oa >= 20 && ca <= oa - 28 && ca < 180) {
      missing[i] = 1;
      if (oa >= 64 && ca < 32) core[i] = 1;
    }
  }

  const { kept, componentCount } = filterConnectedComponents8(missing, cw, ch, minArea, core, minCorePixels);
  if (componentCount === 0) {
    return { layer: null, rescuedComponents: 0, rescuedPixels: 0, overlappingPixels: 0, rmseBefore, rmseAfter: rmseBefore };
  }

  const grown = dilateBinaryMaskRect(kept, cw, ch, dilatePx);
  const resBuf = new Uint8ClampedArray(total * 4);
  const afterComp = new Uint8ClampedArray(comp);
  let rescuedPixels = 0;
  let overlappingPixels = 0;

  for (let i = 0; i < total; i++) {
    if (!grown[i]) continue;
    const o = i * 4;
    const oa = od[o + 3]!;
    if (oa < 4) continue;
    const ca = comp[o + 3]!;
    const oaNorm = oa / 255;
    const caNorm = ca / 255;
    if (oaNorm <= caNorm + 0.01) continue;
    const resANorm = Math.min(1, (oaNorm - caNorm) / Math.max(1e-4, 1 - caNorm));
    const resA = clampByte(Math.round(resANorm * 255));
    if (resA < 4) continue;
    resBuf[o] = od[o]!;
    resBuf[o + 1] = od[o + 1]!;
    resBuf[o + 2] = od[o + 2]!;
    resBuf[o + 3] = resA;
    rescuedPixels++;
    if (ca >= 16) overlappingPixels++;

    // 更新合成缓冲用于计算精确 rmseAfter。
    const sa = resA / 255;
    const outA = sa + caNorm * (1 - sa);
    if (outA > 1e-6) {
      afterComp[o] = clampByte(Math.round((od[o]! * sa + comp[o]! * caNorm * (1 - sa)) / outA));
      afterComp[o + 1] = clampByte(Math.round((od[o + 1]! * sa + comp[o + 1]! * caNorm * (1 - sa)) / outA));
      afterComp[o + 2] = clampByte(Math.round((od[o + 2]! * sa + comp[o + 2]! * caNorm * (1 - sa)) / outA));
      afterComp[o + 3] = clampByte(Math.round(outA * 255));
    }
  }

  const trimmed = trimCanvasBuffer(resBuf, cw, ch, bleedDepth, 4);
  if (!trimmed || rescuedPixels === 0) {
    return { layer: null, rescuedComponents: 0, rescuedPixels: 0, overlappingPixels: 0, rmseBefore, rmseAfter: rmseBefore };
  }
  const rmseAfter = rgbaCompositeRmse(afterComp, od, total);
  return {
    layer: { name: layerName, rgba: trimmed.rgba, left: trimmed.left, top: trimmed.top },
    rescuedComponents: componentCount,
    rescuedPixels,
    overlappingPixels,
    rmseBefore,
    rmseAfter,
  };
}

export interface DagSelfHealParams {
  layers: PositionedSelfHealLayer[];
  origFull: RgbaBuffer;
  autoSelfHeal?: boolean;
  preserveSourcePixels?: boolean;
  preserveSourceAlpha?: boolean;
  autoOrderLayers?: boolean;
}

export interface DagSelfHealResult {
  layers: PositionedSelfHealLayer[];
  driftFindings: PreBackfillDriftFinding[];
  selfHeals: SelfHealRecord[];
  notes: string[];
}

/** DAG 落盘前一站式编排：回填前漂移审计 -> 鼻口差分重抠 -> 后处理回填/保守去重 -> 残差无损打捞。 */
export function runDagSelfHealAndPostProcess(params: DagSelfHealParams): DagSelfHealResult {
  const { origFull } = params;
  const autoSelfHeal = params.autoSelfHeal !== false;
  const cw = origFull.width;
  const ch = origFull.height;
  // 先按底到顶语义排定 Z 序，确保漂移可见性判断与上层遮挡排除都基于真实叠放关系。
  const working =
    (params.autoOrderLayers ?? true)
      ? autoOrderLayersBottomToTop(params.layers.map((l) => ({ ...l })), cw, ch).ordered
      : params.layers.map((l) => ({ ...l }));
  const selfHeals: SelfHealRecord[] = [];
  const notes: string[] = [];

  // 1) 在回填改写 RGB 之前，保留真实原始误差审计记录。
  const driftFindings = auditPreBackfillDrift(working, origFull);

  // 2) 五官差分重抠：当 face_base 干净抹净鼻口时，直接以 |orig - face_base| 替换生成式 nose_mouth。
  if (autoSelfHeal) {
    const faceIdx = working.findIndex((l) => FACE_BASE_RE.test(l.name));
    const nmIdx = working.findIndex((l) => NOSE_MOUTH_RE.test(l.name));
    if (faceIdx >= 0 && nmIdx >= 0) {
      const faceFull = { width: cw, height: ch, data: blitToCanvas(working[faceIdx]!.rgba, working[faceIdx]!.left, working[faceIdx]!.top, cw, ch) };
      const nmFull = { width: cw, height: ch, data: blitToCanvas(working[nmIdx]!.rgba, working[nmIdx]!.left, working[nmIdx]!.top, cw, ch) };
      // 仅汇总位于 nose_mouth 之上的非半透明实体遮挡层（跳过腮红/光效/阴影），避免误挖嘴唇。
      const upperMask = new Uint8Array(cw * ch);
      for (let k = nmIdx + 1; k < working.length; k++) {
        const ul = working[k]!;
        if (TRANSLUCENT_LAYER_RE.test(ul.name)) continue;
        const ud = ul.rgba.data;
        for (let y = 0; y < ul.rgba.height; y++) {
          const cy = ul.top + y;
          if (cy < 0 || cy >= ch) continue;
          const sRow = y * ul.rgba.width;
          const cRow = cy * cw;
          for (let x = 0; x < ul.rgba.width; x++) {
            const cx = ul.left + x;
            if (cx < 0 || cx >= cw) continue;
            const a = ud[(sRow + x) * 4 + 3]!;
            if (a > upperMask[cRow + cx]!) upperMask[cRow + cx] = a;
          }
        }
      }
      let propOpaque = 0;
      const npd = nmFull.data;
      for (let i = 3; i < npd.length; i += 4) {
        if (npd[i]! >= 16) propOpaque++;
      }
      // 此处传 bleedDepth=0，避免紧接着 trimCanvasBuffer 再跑一次重复色溢。
      const res = diffMatteFromUnderlay({
        orig: origFull,
        underlay: faceFull,
        proposal: nmFull,
        upperOccluderMask: upperMask,
        bleedDepth: 0,
      });
      const areaOk = res.mattePixels <= Math.max(propOpaque * 1.5 + 4000, 12000);
      if (res.mattePixels >= 32 && areaOk && res.afterRmse < res.beforeRmse && res.afterRmse < 25) {
        const trimmed = trimCanvasBuffer(res.rgba.data, cw, ch, 4, 1);
        if (trimmed) {
          working[nmIdx] = { name: working[nmIdx]!.name, rgba: trimmed.rgba, left: trimmed.left, top: trimmed.top };
          const summary = `nose_mouth 已按 |原画 - face_base| 差分重抠（ROI RMSE ${res.beforeRmse} -> ${res.afterRmse}，像素=${res.mattePixels}）`;
          selfHeals.push({
            kind: "diff_matte_from_underlay",
            layerName: working[nmIdx]!.name,
            beforeRmse: res.beforeRmse,
            afterRmse: res.afterRmse,
            affectedPixels: res.mattePixels,
            summary,
          });
          notes.push(`自动自愈：${summary}`);
        }
      }
    }
  }

  // 3) 后处理：原画 RGB 回填 + 假描边壳抑制 + 原 Alpha 保护 + 保守重影排他 + 自动层序。
  const ppInputs: PostProcessLayerInput[] = working.map((l) => ({
    name: l.name,
    left: l.left,
    top: l.top,
    rgba: l.rgba,
    meta: {},
  }));
  const ppRes = applyAcceleratorPostProcess(ppInputs, origFull, {
    preserveSourcePixels: params.preserveSourcePixels ?? true,
    preserveSourceAlpha: params.preserveSourceAlpha ?? true,
    autoOrderLayers: params.autoOrderLayers ?? true,
    exclusiveOwnership: autoSelfHeal,
  });
  const outLayers: PositionedSelfHealLayer[] = ppRes.layers.map((l) => ({
    name: l.name,
    rgba: l.rgba,
    left: l.left,
    top: l.top,
  }));
  if (ppRes.metrics.dedupedPixels > 0) {
    const summary = `保守重影去重扣除 ${ppRes.metrics.dedupedPixels}px（已免疫保护底层：脸底/后发/眼白/口腔/羽翼）`;
    selfHeals.push({
      kind: "conservative_dedup",
      layerName: "multi-layer",
      beforeRmse: ppRes.metrics.compositeRmseBefore,
      afterRmse: ppRes.metrics.compositeRmseAfter,
      affectedPixels: ppRes.metrics.dedupedPixels,
      summary,
    });
    notes.push(`自动自愈：${summary}`);
  }

  // 4) 残差无损打捞：纯背景外漏可插至后发紧邻上方，含半透明前景重叠时置顶以保证 OVER 反解公式严格成立。
  if (autoSelfHeal) {
    const rescue = extractResidualAccessories(origFull, outLayers);
    if (rescue.layer) {
      const hasOverlap = rescue.overlappingPixels > 0;
      const bhIdx = outLayers.findIndex((l) => BACK_HAIR_RE.test(l.name));
      const bwIdx = outLayers.findLastIndex((l) => BACK_WINGS_RE.test(l.name));
      const insertAt = hasOverlap
        ? outLayers.length
        : bhIdx >= 0
          ? bhIdx + 1
          : bwIdx >= 0
            ? bwIdx + 1
            : outLayers.length;
      outLayers.splice(insertAt, 0, rescue.layer);
      const actualRmseAfter = rgbaCompositeRmse(compositeAllLayers(outLayers, cw, ch), origFull.data, cw * ch);
      const summary = `残差打捞捞回 ${rescue.rescuedComponents} 处外围漏拆细节（${rescue.rescuedPixels}px，置于${insertAt === outLayers.length - 1 ? "顶层" : "后发上方"}，全图 RMSE ${rescue.rmseBefore} -> ${actualRmseAfter}）`;
      selfHeals.push({
        kind: "residual_rescue",
        layerName: rescue.layer.name,
        beforeRmse: rescue.rmseBefore,
        afterRmse: actualRmseAfter,
        affectedPixels: rescue.rescuedPixels,
        rescuedComponents: rescue.rescuedComponents,
        summary,
      });
      notes.push(`自动自愈：${summary}`);
    }
  }

  return { layers: outLayers, driftFindings, selfHeals, notes };
}
