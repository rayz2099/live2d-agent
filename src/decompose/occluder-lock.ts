/**
 * 上层遮挡门控无泄漏合入（Occluder-Lock）：
 * 在生成式原位补底候选图写盘前，按当前修订的真实绘制序计算目标层上方全部可见层的合成 Alpha：
 * - 透空天空区（upperAlpha < 16 && origAlpha < 16）：强制置零，消除旧糊块与新建外溢白边；
 * - 静止态暴露原画区（upperAlpha < 16 && origAlpha >= 16）：逐字节保留原图，保证静态 compositeRmse 零漂移；
 * - 完全被遮挡区（upperAlpha >= 200）：100% 写入清晰生成底层，为大动态动作提供充足出血；
 * - 过渡带（16 <= upperAlpha < 200）：在预乘 Alpha 空间平滑过渡，消除接缝硬切。
 */
import type { PsdDocLayerNode, PsdDocManifest, PsdDocNode, PsdDocStore } from "../psd-doc";
import type { CanvasRect, RgbaBuffer } from "./types";

export interface UpperOccluderAlphaResult {
  hasUpperLayers: boolean;
  coveredPixels: number;
  upperAlpha: Uint8Array;
}

export interface OccluderLockMergeResult {
  rgba: RgbaBuffer;
  keptNewPixels: number;
  clearedSkyPixels: number;
}

function collectVisibleLeaves(
  nodes: PsdDocNode[],
  parentHidden = false,
  out: PsdDocLayerNode[] = [],
): PsdDocLayerNode[] {
  for (const node of nodes) {
    const effHidden = parentHidden || node.hidden;
    if (node.kind === "group") {
      collectVisibleLeaves(node.children, effHidden, out);
    } else if (!effHidden) {
      out.push(node);
    }
  }
  return out;
}

/** 计算指定目标层上方全部可见层在 workRect 内的 Porter-Duff 合成遮挡 Alpha。 */
export async function computeUpperLayersAlphaInRect(
  psdDoc: PsdDocStore,
  manifest: PsdDocManifest,
  revId: string,
  targetLyid: number,
  workRect: CanvasRect,
): Promise<UpperOccluderAlphaResult> {
  const w = workRect.width;
  const h = workRect.height;
  const total = w * h;
  const leaves = collectVisibleLeaves(manifest.nodes);
  const targetIdx = leaves.findIndex((n) => n.lyid === targetLyid);
  if (targetIdx < 0 || targetIdx >= leaves.length - 1) {
    return { hasUpperLayers: false, coveredPixels: 0, upperAlpha: new Uint8Array(total) };
  }

  const rx0 = workRect.x;
  const ry0 = workRect.y;
  const rx1 = rx0 + w;
  const ry1 = ry0 + h;
  const remTrans = new Float32Array(total);
  remTrans.fill(1);
  let touchedLayer = false;

  for (let i = targetIdx + 1; i < leaves.length; i++) {
    const upperNode = leaves[i]!;
    if (
      upperNode.left >= rx1 ||
      upperNode.left + upperNode.width <= rx0 ||
      upperNode.top >= ry1 ||
      upperNode.top + upperNode.height <= ry0
    ) {
      continue;
    }
    const uRgba = await psdDoc.loadLayerRgba(upperNode.lyid, revId);
    const ix0 = Math.max(rx0, upperNode.left);
    const iy0 = Math.max(ry0, upperNode.top);
    const ix1 = Math.min(rx1, upperNode.left + uRgba.width);
    const iy1 = Math.min(ry1, upperNode.top + uRgba.height);
    if (ix1 <= ix0 || iy1 <= iy0) continue;
    touchedLayer = true;
    for (let cy = iy0; cy < iy1; cy++) {
      const uRow = (cy - upperNode.top) * uRgba.width;
      const wRow = (cy - ry0) * w;
      for (let cx = ix0; cx < ix1; cx++) {
        const a = uRgba.data[(uRow + (cx - upperNode.left)) * 4 + 3]! / 255;
        if (a > 0) {
          const wi = wRow + (cx - rx0);
          remTrans[wi] = remTrans[wi]! * (1 - a);
        }
      }
    }
  }

  const upperAlpha = new Uint8Array(total);
  let coveredPixels = 0;
  for (let i = 0; i < total; i++) {
    const ua = Math.min(255, Math.max(0, Math.round((1 - remTrans[i]!) * 255)));
    upperAlpha[i] = ua;
    if (ua >= 16) coveredPixels++;
  }
  return { hasUpperLayers: touchedLayer, coveredPixels, upperAlpha };
}

/** 按上层遮挡 Alpha 与原画 Alpha 门控合入生成候选，保暴露原画、清透空泄漏、留遮挡新底。 */
export function applyOccluderLockMerge(opts: {
  oldRgba: RgbaBuffer;
  newRgba: RgbaBuffer;
  upperAlpha: Uint8Array;
  origAlpha: Uint8Array;
}): OccluderLockMergeResult {
  const { oldRgba, newRgba, upperAlpha, origAlpha } = opts;
  const w = oldRgba.width;
  const h = oldRgba.height;
  const total = w * h;
  if (
    newRgba.width !== w ||
    newRgba.height !== h ||
    upperAlpha.length !== total ||
    origAlpha.length !== total
  ) {
    throw new Error("applyOccluderLockMerge 输入缓冲尺寸不一致");
  }

  const out = new Uint8ClampedArray(total * 4);
  const oldD = oldRgba.data;
  const newD = newRgba.data;
  let keptNewPixels = 0;
  let clearedSkyPixels = 0;

  for (let i = 0; i < total; i++) {
    const o = i * 4;
    const ua = upperAlpha[i]!;
    const oa = origAlpha[i]!;
    if (ua < 16) {
      if (oa < 16) {
        clearedSkyPixels++;
      } else {
        out[o] = oldD[o]!;
        out[o + 1] = oldD[o + 1]!;
        out[o + 2] = oldD[o + 2]!;
        out[o + 3] = oldD[o + 3]!;
      }
      continue;
    }
    if (ua >= 200) {
      out[o] = newD[o]!;
      out[o + 1] = newD[o + 1]!;
      out[o + 2] = newD[o + 2]!;
      out[o + 3] = newD[o + 3]!;
      keptNewPixels++;
      continue;
    }
    const t = (ua - 16) / 184;
    const a0 = oa < 16 ? 0 : oldD[o + 3]! / 255;
    const r0 = oa < 16 ? 0 : oldD[o]! * a0;
    const g0 = oa < 16 ? 0 : oldD[o + 1]! * a0;
    const b0 = oa < 16 ? 0 : oldD[o + 2]! * a0;
    const a1 = newD[o + 3]! / 255;
    const r1 = newD[o]! * a1;
    const g1 = newD[o + 1]! * a1;
    const b1 = newD[o + 2]! * a1;
    const am = a0 * (1 - t) + a1 * t;
    if (am > 1e-4) {
      out[o] = Math.min(255, Math.max(0, Math.round((r0 * (1 - t) + r1 * t) / am)));
      out[o + 1] = Math.min(255, Math.max(0, Math.round((g0 * (1 - t) + g1 * t) / am)));
      out[o + 2] = Math.min(255, Math.max(0, Math.round((b0 * (1 - t) + b1 * t) / am)));
      out[o + 3] = Math.min(255, Math.max(0, Math.round(am * 255)));
    }
  }

  return { rgba: { width: w, height: h, data: out }, keptNewPixels, clearedSkyPixels };
}
