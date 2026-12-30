import { blendChannel, blendRgb, clamp01, dissolveHash } from "./blend-math";
import {
  PsdDocError,
  SUPPORTED_COMPOSITE_BLENDS,
  type CompositeOptions,
  type PsdBlendMode,
  type PsdDocGroupNode,
  type PsdDocLayerNode,
  type PsdDocManifest,
  type PsdDocNode,
  type RgbaBuffer,
} from "./types";

export { blendChannel, blendRgb };

/** 合成期使用的浮点直通 Alpha 画布，避免多层叠加时 8-bit 中间舍入累积漂移。 */
interface FloatCanvas {
  width: number;
  height: number;
  data: Float32Array;
}

/** 图层像素按需加载回调，允许调用方复用磁盘 BlobStore 或内存缓存。 */
export type BlobRgbaLoader = (blobHash: string) => Promise<RgbaBuffer> | RgbaBuffer;

interface FilterContext {
  includeHidden: ReadonlySet<number> | undefined;
  onlyLyids: ReadonlySet<number> | undefined;
  forceVisible: ReadonlySet<number> | undefined;
  hasIncludedHiddenDesc: Set<number>;
  hasOnlyDesc: Set<number>;
}

/** 创建全透明浮点直通画布。 */
function createFloatCanvas(width: number, height: number): FloatCanvas {
  const len = width * height * 4;
  const data = new Float32Array(len);
  return { width, height, data };
}

/** 克隆浮点画布，供带透明度的穿透组计算背景插值。 */
function cloneFloatCanvas(src: FloatCanvas): FloatCanvas {
  const copy = new Float32Array(src.data);
  return { width: src.width, height: src.height, data: copy };
}

/** 在开始逐像素循环前校验混合模式，避免大图循环中途抛错或静默降级。 */
function assertCompositeBlend(mode: PsdBlendMode): void {
  const ok = SUPPORTED_COMPOSITE_BLENDS.has(mode);
  if (!ok) {
    throw new PsdDocError(`合成引擎不支持可见混合模式: ${mode}`, "UNSUPPORTED_BLEND_MODE");
  }
}

/** 按 W3C Compositing Level 1 直通 Alpha 规则将源像素叠加到背景像素（支持 RGB/HSL 与 dissolve）。 */
function compositeOverPixel(
  dst: Float32Array,
  idx: number,
  sr: number,
  sg: number,
  sb: number,
  sa: number,
  mode: PsdBlendMode,
  cx: number,
  cy: number,
): void {
  if (sa <= 0) return;
  let effSa = sa;
  if (mode === "dissolve") {
    if (dissolveHash(cx, cy) >= sa) return;
    effSa = 1;
  }
  const ba = dst[idx + 3]!;
  if (ba <= 0) {
    dst[idx] = sr;
    dst[idx + 1] = sg;
    dst[idx + 2] = sb;
    dst[idx + 3] = effSa;
    return;
  }

  const br = dst[idx]!;
  const bg = dst[idx + 1]!;
  const bb = dst[idx + 2]!;
  const invSa = 1 - effSa;
  const invBa = 1 - ba;
  const outA = effSa + ba * invSa;

  if (mode === "normal" || mode === "dissolve") {
    const wDst = ba * invSa;
    dst[idx] = (effSa * sr + wDst * br) / outA;
    dst[idx + 1] = (effSa * sg + wDst * bg) / outA;
    dst[idx + 2] = (effSa * sb + wDst * bb) / outA;
    dst[idx + 3] = outA;
    return;
  }

  const [mr, mg, mb] = blendRgb(mode, br, bg, bb, sr, sg, sb);
  const wSrcPure = effSa * invBa;
  const wBlend = effSa * ba;
  const wDst = ba * invSa;

  dst[idx] = (wSrcPure * sr + wBlend * mr + wDst * br) / outA;
  dst[idx + 1] = (wSrcPure * sg + wBlend * mg + wDst * bg) / outA;
  dst[idx + 2] = (wSrcPure * sb + wBlend * mb + wDst * bb) / outA;
  dst[idx + 3] = outA;
}

/** 按 Photoshop 剪贴蒙版 source-atop 语义混合，严格保持底层基层的 Alpha 轮廓不被扩张。 */
function compositeAtopPixel(
  dst: Float32Array,
  idx: number,
  sr: number,
  sg: number,
  sb: number,
  sa: number,
  mode: PsdBlendMode,
  cx: number,
  cy: number,
): void {
  if (sa <= 0) return;
  let effSa = sa;
  if (mode === "dissolve") {
    if (dissolveHash(cx, cy) >= sa) return;
    effSa = 1;
  }
  const ba = dst[idx + 3]!;
  if (ba <= 0) return;

  const br = dst[idx]!;
  const bg = dst[idx + 1]!;
  const bb = dst[idx + 2]!;
  const invSa = 1 - effSa;

  if (mode === "normal" || mode === "dissolve") {
    dst[idx] = invSa * br + effSa * sr;
    dst[idx + 1] = invSa * bg + effSa * sg;
    dst[idx + 2] = invSa * bb + effSa * sb;
    return;
  }

  const [mr, mg, mb] = blendRgb(mode, br, bg, bb, sr, sg, sb);
  dst[idx] = invSa * br + effSa * mr;
  dst[idx + 1] = invSa * bg + effSa * mg;
  dst[idx + 2] = invSa * bb + effSa * mb;
}

/** 将紧致裁切的图层像素绘制到浮点画布（支持普通覆盖与剪贴 source-atop 两种模式）。 */
function drawLayerRgba(
  dst: FloatCanvas,
  layer: PsdDocLayerNode,
  rgba: RgbaBuffer,
  mode: PsdBlendMode,
  opacity: number,
  atop: boolean,
): void {
  assertCompositeBlend(mode);
  if (opacity <= 0 || layer.width <= 0 || layer.height <= 0) return;

  const x0 = Math.max(0, layer.left);
  const y0 = Math.max(0, layer.top);
  const x1 = Math.min(dst.width, layer.left + layer.width);
  const y1 = Math.min(dst.height, layer.top + layer.height);
  if (x0 >= x1 || y0 >= y1) return;

  const srcData = rgba.data;
  const dstData = dst.data;
  const srcW = rgba.width;
  const dstW = dst.width;
  const inv255 = 1 / 255;

  for (let cy = y0; cy < y1; cy++) {
    const sy = cy - layer.top;
    const srcRow = sy * srcW;
    const dstRow = cy * dstW;
    for (let cx = x0; cx < x1; cx++) {
      const sx = cx - layer.left;
      const sIdx = (srcRow + sx) * 4;
      const rawA = srcData[sIdx + 3]!;
      if (rawA === 0) continue;

      const sr = srcData[sIdx]! * inv255;
      const sg = srcData[sIdx + 1]! * inv255;
      const sb = srcData[sIdx + 2]! * inv255;
      const sa = rawA * inv255 * opacity;
      const dIdx = (dstRow + cx) * 4;

      if (atop) {
        compositeAtopPixel(dstData, dIdx, sr, sg, sb, sa, mode, cx, cy);
      } else {
        compositeOverPixel(dstData, dIdx, sr, sg, sb, sa, mode, cx, cy);
      }
    }
  }
}

/** 将整幅隔离分组或剪贴组缓冲合成到目标画布。 */
function drawFloatCanvas(
  dst: FloatCanvas,
  src: FloatCanvas,
  mode: PsdBlendMode,
  opacity: number,
  atop: boolean,
): void {
  assertCompositeBlend(mode);
  if (opacity <= 0) return;

  const dstData = dst.data;
  const srcData = src.data;
  const len = dstData.length;
  const w = dst.width;
  for (let i = 0; i < len; i += 4) {
    const rawA = srcData[i + 3]!;
    if (rawA <= 0) continue;
    const sa = rawA * opacity;
    const sr = srcData[i]!;
    const sg = srcData[i + 1]!;
    const sb = srcData[i + 2]!;
    const px = i >>> 2;
    const cx = px % w;
    const cy = Math.floor(px / w);
    if (atop) {
      compositeAtopPixel(dstData, i, sr, sg, sb, sa, mode, cx, cy);
    } else {
      compositeOverPixel(dstData, i, sr, sg, sb, sa, mode, cx, cy);
    }
  }
}

/** 对穿透组不透明度做预乘空间线性插值，复刻 Photoshop 穿透组带透明度的视觉语义。 */
function lerpFloatCanvas(dst: FloatCanvas, passed: FloatCanvas, opacity: number): void {
  const invOp = 1 - opacity;
  const d = dst.data;
  const p = passed.data;
  const len = d.length;
  for (let i = 0; i < len; i += 4) {
    const a0 = d[i + 3]!;
    const a1 = p[i + 3]!;
    const outA = invOp * a0 + opacity * a1;
    if (outA <= 0) {
      d[i] = 0;
      d[i + 1] = 0;
      d[i + 2] = 0;
      d[i + 3] = 0;
      continue;
    }
    const w0 = invOp * a0;
    const w1 = opacity * a1;
    d[i] = (w0 * d[i]! + w1 * p[i]!) / outA;
    d[i + 1] = (w0 * d[i + 1]! + w1 * p[i + 1]!) / outA;
    d[i + 2] = (w0 * d[i + 2]! + w1 * p[i + 2]!) / outA;
    d[i + 3] = outA;
  }
}

/** 预处理过滤上下文，便于在 O(1) 内判断隐藏分组是否包含需强制显示的后代图层。 */
function buildFilterContext(nodes: PsdDocNode[], options?: CompositeOptions): FilterContext {
  const ctx: FilterContext = {
    includeHidden: options?.includeHiddenLyids,
    onlyLyids: options?.onlyLyids,
    forceVisible: options?.forceVisibleLyids,
    hasIncludedHiddenDesc: new Set<number>(),
    hasOnlyDesc: new Set<number>(),
  };

  const scan = (items: PsdDocNode[]): { hasInc: boolean; hasOnly: boolean } => {
    let anyInc = false;
    let anyOnly = false;
    for (const node of items) {
      const selfInc = ctx.includeHidden !== undefined && ctx.includeHidden.has(node.lyid);
      const selfOnly = ctx.onlyLyids !== undefined && ctx.onlyLyids.has(node.lyid);
      if (node.kind === "group") {
        const sub = scan(node.children);
        if (sub.hasInc) ctx.hasIncludedHiddenDesc.add(node.lyid);
        if (sub.hasOnly) ctx.hasOnlyDesc.add(node.lyid);
        if (selfInc || sub.hasInc) anyInc = true;
        if (selfOnly || sub.hasOnly) anyOnly = true;
      } else {
        if (selfInc) anyInc = true;
        if (selfOnly) anyOnly = true;
      }
    }
    return { hasInc: anyInc, hasOnly: anyOnly };
  };

  if (ctx.includeHidden || ctx.onlyLyids) {
    scan(nodes);
  }
  return ctx;
}

/** 判断节点在当前过滤选项下是否参与绘制。 */
function isNodeRenderable(node: PsdDocNode, ctx: FilterContext): boolean {
  if (ctx.onlyLyids) {
    const matchSelf = ctx.onlyLyids.has(node.lyid);
    const matchDesc = node.kind === "group" && ctx.hasOnlyDesc.has(node.lyid);
    if (!matchSelf && !matchDesc) return false;
  }
  if (!node.hidden) return true;
  if (ctx.forceVisible?.has(node.lyid)) return true;
  if (ctx.includeHidden?.has(node.lyid)) return true;
  if (node.kind === "group" && ctx.hasIncludedHiddenDesc.has(node.lyid)) return true;
  return false;
}

/** 渲染单个节点（不处理外部剪贴蒙版），按穿透组与隔离组语义分发。 */
async function renderSingleNode(
  dst: FloatCanvas,
  node: PsdDocNode,
  loadBlob: BlobRgbaLoader,
  ctx: FilterContext,
  overrideMode?: PsdBlendMode,
): Promise<void> {
  if (node.kind === "layer") {
    if (node.width <= 0 || node.height <= 0 || !node.blobHash) return;
    const rgba = await loadBlob(node.blobHash);
    const mode = overrideMode ?? node.blendMode;
    drawLayerRgba(dst, node, rgba, mode, node.opacity, false);
    return;
  }

  await renderGroupNode(dst, node, loadBlob, ctx, overrideMode);
}

/** 渲染分组节点：穿透组直接作用于背景，非穿透组先隔离合成再整体叠加。 */
async function renderGroupNode(
  dst: FloatCanvas,
  group: PsdDocGroupNode,
  loadBlob: BlobRgbaLoader,
  ctx: FilterContext,
  overrideMode?: PsdBlendMode,
): Promise<void> {
  if (group.opacity <= 0) return;
  const effectiveMode = overrideMode ?? group.blendMode;

  if (effectiveMode === "pass through") {
    if (group.opacity >= 1) {
      await renderNodeList(dst, group.children, loadBlob, ctx);
      return;
    }
    const passBuf = cloneFloatCanvas(dst);
    await renderNodeList(passBuf, group.children, loadBlob, ctx);
    lerpFloatCanvas(dst, passBuf, group.opacity);
    return;
  }

  const isoBuf = createFloatCanvas(dst.width, dst.height);
  await renderNodeList(isoBuf, group.children, loadBlob, ctx);
  drawFloatCanvas(dst, isoBuf, effectiveMode, group.opacity, false);
}

/** 渲染剪贴蒙版组：先绘制基层建立 Alpha 边界，再按 source-atop 叠加所有后续剪贴成员。 */
async function renderClippedSet(
  dst: FloatCanvas,
  base: PsdDocNode,
  clippedMembers: PsdDocNode[],
  loadBlob: BlobRgbaLoader,
  ctx: FilterContext,
): Promise<void> {
  if (!isNodeRenderable(base, ctx)) return;

  const clipBuf = createFloatCanvas(dst.width, dst.height);
  const baseInitMode: PsdBlendMode = "normal";
  await renderSingleNode(clipBuf, base, loadBlob, ctx, baseInitMode);

  for (const member of clippedMembers) {
    if (!isNodeRenderable(member, ctx)) continue;
    if (member.kind === "layer") {
      if (member.width <= 0 || member.height <= 0 || !member.blobHash) continue;
      const rgba = await loadBlob(member.blobHash);
      drawLayerRgba(clipBuf, member, rgba, member.blendMode, member.opacity, true);
    } else if (member.blendMode === "pass through") {
      // 穿透剪贴组直接以 source-atop 语义作用于 clipBuf，避免子图层在空透明缓冲内丢失正片叠底等混合效果。
      for (const child of member.children) {
        if (!isNodeRenderable(child, ctx)) continue;
        if (child.kind === "layer") {
          if (child.width <= 0 || child.height <= 0 || !child.blobHash) continue;
          const rgba = await loadBlob(child.blobHash);
          drawLayerRgba(clipBuf, child, rgba, child.blendMode, child.opacity * member.opacity, true);
        } else {
          const childBuf = createFloatCanvas(dst.width, dst.height);
          await renderGroupNode(childBuf, child, loadBlob, ctx);
          drawFloatCanvas(clipBuf, childBuf, "normal", member.opacity, true);
        }
      }
    } else {
      const subBuf = createFloatCanvas(dst.width, dst.height);
      await renderNodeList(subBuf, member.children, loadBlob, ctx);
      drawFloatCanvas(clipBuf, subBuf, member.blendMode, member.opacity, true);
    }
  }

  const outMode: PsdBlendMode = base.blendMode === "pass through" ? "normal" : base.blendMode;
  drawFloatCanvas(dst, clipBuf, outMode, 1, false);
}

/** 按自底向上绘制顺序遍历兄弟节点，自动识别连续剪贴蒙版段。 */
async function renderNodeList(
  dst: FloatCanvas,
  nodes: PsdDocNode[],
  loadBlob: BlobRgbaLoader,
  ctx: FilterContext,
): Promise<void> {
  let i = 0;
  while (i < nodes.length) {
    const base = nodes[i]!;
    let nextIdx = i + 1;
    while (nextIdx < nodes.length && nodes[nextIdx]!.clipping) {
      nextIdx++;
    }

    if (nextIdx > i + 1) {
      const clippedMembers = nodes.slice(i + 1, nextIdx);
      await renderClippedSet(dst, base, clippedMembers, loadBlob, ctx);
      i = nextIdx;
      continue;
    }

    if (isNodeRenderable(base, ctx)) {
      await renderSingleNode(dst, base, loadBlob, ctx);
    }
    i++;
  }
}

/** 将浮点直通画布量化为 8-bit 直通 RGBA 缓冲区。 */
function quantizeFloatCanvas(src: FloatCanvas): RgbaBuffer {
  const len = src.data.length;
  const out = new Uint8ClampedArray(len);
  const data = src.data;
  for (let i = 0; i < len; i += 4) {
    const a = clamp01(data[i + 3]!);
    if (a <= 0) {
      out[i] = 0;
      out[i + 1] = 0;
      out[i + 2] = 0;
      out[i + 3] = 0;
      continue;
    }
    const rVal = clamp01(data[i]!);
    const gVal = clamp01(data[i + 1]!);
    const bVal = clamp01(data[i + 2]!);
    out[i] = Math.round(rVal * 255);
    out[i + 1] = Math.round(gVal * 255);
    out[i + 2] = Math.round(bVal * 255);
    out[i + 3] = Math.round(a * 255);
  }
  return { width: src.width, height: src.height, data: out };
}

/**
 * 确定性直通 Alpha 文档合成引擎：同时服务于 PSD Section 5 合图刷新、预览渲染与拍平/合并算子，
 * 确保任意编辑后预览与导出 PSD 合图完全一致。
 */
export async function compositeDocument(
  manifest: PsdDocManifest,
  loadBlob: BlobRgbaLoader,
  options?: CompositeOptions,
): Promise<RgbaBuffer> {
  const { width, height } = manifest.canvas;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new PsdDocError(`无效的文档画布尺寸: ${width}x${height}`, "INVALID_CANVAS");
  }
  const canvas = createFloatCanvas(width, height);
  const ctx = buildFilterContext(manifest.nodes, options);
  await renderNodeList(canvas, manifest.nodes, loadBlob, ctx);
  return quantizeFloatCanvas(canvas);
}
