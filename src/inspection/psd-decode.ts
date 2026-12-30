import { readPsd, initializeCanvas, getCompositeImageData, getLayerImageData, getLayerMaskImageData, type Layer, type PixelData, type Psd } from "ag-psd";
import { createCanvas, ImageData } from "@napi-rs/canvas";
import { LibraryError } from "../library/inspect";
import { isSupportedLayerBlend, PSD_BLENDS } from "./blends";
import type { Bounds, JsonValue, PsdDoc, PsdLayer } from "./types";

export { PSD_BLENDS };

initializeCanvas((w, h) => createCanvas(w, h) as unknown as HTMLCanvasElement);
const BUDGET = 1024 * 1024 ** 2;
const MAX_PSD_BYTES = 2 * 1024 ** 3;
const MAX_PSD_PIXELS = 100_000_000;
const MAX_PSD_AXIS = 30_000;

/** 解析结果常驻 worker：图层树与原始图层对象一起缓存，单层像素按需编码。 */
export interface ParsedPsd { psd: Psd; doc: PsdDoc; sources: Map<string, Layer> }

/** 属性面板只发白名单字段，不透传 canvas、链接文件或 Photoshop 私有结构。 */
function props(layer: Layer): Record<string, JsonValue> {
  const out: Record<string, JsonValue> = {};
  for (const key of ["clipping", "transparencyProtected", "fillOpacity", "protected"] as const) {
    const value = layer[key];
    if (value !== undefined) out[key] = JSON.parse(JSON.stringify(value));
  }
  for (const key of ["text", "placedLayer", "adjustment", "vectorMask", "effects"] as const) if (layer[key] !== undefined) out[key] = true;
  const m = layer.mask;
  if (m) out.mask = { left: m.left ?? 0, top: m.top ?? 0, defaultColor: m.defaultColor ?? 0, disabled: !!m.disabled };
  return out;
}

const PSD_FEATURES = {
  text: "文字层",
  placedLayer: "智能对象",
  adjustment: "调整层",
  vectorMask: "矢量蒙版",
  vectorFill: "矢量填充",
  vectorStroke: "矢量描边",
  effects: "图层样式",
  realMask: "像素蒙版",
  filterMask: "滤镜蒙版",
  knockout: "挖空",
  artboard: "画板",
} as const;

/** 列出浏览器端无法精确重合成的语义；仅放行前后端数学公式完全对齐的混合与剪贴模式。 */
function issueOf(layer: Layer): string | undefined {
  const reasons: string[] = [];
  const group = !!layer.children;
  const blend = layer.blendMode ?? "normal";
  const clipping = !!layer.clipping;
  const blendLabel = PSD_BLENDS[blend] ?? blend;
  if (group) {
    const grpClipOk = clipping ? blend === "pass through" || isSupportedLayerBlend(blend, false, true) : true;
    if (!isSupportedLayerBlend(blend, true, false) || !grpClipOk) {
      reasons.push(clipping ? `剪贴蒙版叠加混合模式「${blendLabel}」` : `混合模式「${blendLabel}」`);
    }
  } else if (!isSupportedLayerBlend(blend, false, clipping)) {
    if (clipping && isSupportedLayerBlend(blend, false, false)) {
      reasons.push(`剪贴蒙版叠加混合模式「${blendLabel}」`);
    } else {
      reasons.push(`混合模式「${blendLabel}」`);
    }
  }
  for (const [key, label] of Object.entries(PSD_FEATURES) as [keyof typeof PSD_FEATURES, string][]) {
    if (layer[key]) reasons.push(label);
  }
  if (layer.fillOpacity !== undefined && layer.fillOpacity !== 1) reasons.push("填充不透明度");
  if (group && layer.mask) reasons.push("组蒙版");
  const m = layer.mask;
  // ag-psd 把密度归一化到 0..1，显式 100% 与省略等价。
  if (m && (m.fromVectorData || (m.userMaskDensity ?? 1) !== 1 || (m.userMaskFeather ?? 0) !== 0 ||
    (m.vectorMaskDensity ?? 1) !== 1 || (m.vectorMaskFeather ?? 0) !== 0)) reasons.push("蒙版密度/羽化");
  const ranges = layer.blendingRanges;
  if (ranges) {
    const normal = [0, 0, 255, 255];
    const values = [ranges.compositeGrayBlendSource, ranges.compositeGraphBlendDestinationRange, ...ranges.ranges.flatMap(c => [c.sourceRange, c.destRange])];
    if (values.some(v => v.length !== 4 || v.some((n, i) => n !== normal[i]))) reasons.push("混合颜色带");
  }
  if (!group && !layer.rawData && !layer.imageData && (layer.right ?? 0) > (layer.left ?? 0)) reasons.push("无像素数据");
  return reasons.length ? reasons.join("、") : undefined;
}

/** 组边界取子层并集，负坐标原样保留，画布才能对齐真实源图位置。 */
function boundsOf(layer: Layer, children: PsdLayer[]): Bounds {
  if (!layer.children) {
    const x = layer.left ?? 0, y = layer.top ?? 0;
    return { x, y, width: (layer.right ?? 0) - x, height: (layer.bottom ?? 0) - y };
  }
  const boxes = children.map(c => c.bounds).filter(b => b.width > 0 && b.height > 0);
  if (!boxes.length) return { x: 0, y: 0, width: 0, height: 0 };
  const x = Math.min(...boxes.map(b => b.x)), y = Math.min(...boxes.map(b => b.y));
  return { x, y, width: Math.max(...boxes.map(b => b.x + b.width)) - x, height: Math.max(...boxes.map(b => b.y + b.height)) - y };
}

function png(image: PixelData): Uint8Array {
  const canvas = createCanvas(image.width, image.height);
  canvas.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(image.data), image.width, image.height), 0, 0);
  return canvas.toBuffer("image/png");
}

/** 栅格蒙版只乘 alpha；层外区域取 defaultColor，disabled 时保持原像素。 */
function maskedPixels(layer: Layer): PixelData | undefined {
  const image = getLayerImageData(layer);
  const m = layer.mask;
  if (!image || !m || m.disabled) return image;
  const mask = getLayerMaskImageData(layer);
  const lx = layer.left ?? 0, ly = layer.top ?? 0;
  const left = (m.left ?? 0) + (m.positionRelativeToLayer ? lx : 0);
  const top = (m.top ?? 0) + (m.positionRelativeToLayer ? ly : 0);
  const data = new Uint8ClampedArray(image.data);
  for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++) {
    const mx = x + lx - left, my = y + ly - top;
    const inside = mask && mx >= 0 && my >= 0 && mx < mask.width && my < mask.height;
    const alpha = inside ? mask.data[(my * mask.width + mx) * 4]! : m.defaultColor ?? 0;
    const i = (y * image.width + x) * 4 + 3;
    data[i] = Math.round(data[i]! * alpha / 255);
  }
  return { width: image.width, height: image.height, data };
}

/** 先校验文件头与预算再解码，避免超大画布耗尽内存。 */
export function parsePsd(bytes: Uint8Array): ParsedPsd {
  const h = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 26 || h.getUint32(0) !== 0x38425053) throw new LibraryError("不是有效的 PSD 文件", 422);
  const width = h.getUint32(18), height = h.getUint32(14);
  if (bytes.byteLength > MAX_PSD_BYTES || width < 1 || height < 1 || width > MAX_PSD_AXIS || height > MAX_PSD_AXIS || width * height > MAX_PSD_PIXELS) {
    throw new LibraryError("PSD 超出上限（单边 30000px / 1 亿像素 / 2 GiB）", 413);
  }
  if (h.getUint16(22) !== 8 || h.getUint16(24) !== 3) throw new LibraryError("像素检查仅支持 RGB / 8bit PSD", 422);
  const psd = readPsd(bytes, { useRawData: true, useImageData: true, skipThumbnail: true, skipLinkedFilesData: true, totalMemoryLimit: BUDGET });
  if (!psd.rawCompositeData && !psd.imageData) throw new LibraryError("PSD 未保存合成图，请在 Photoshop 中开启「最大兼容」后另存", 422);
  const sources = new Map<string, Layer>();
  const issues: string[] = [];
  let count = 0;
  const visit = (items: Layer[], parent: string): PsdLayer[] => items.map((layer, i) => {
    if (++count > 5000) throw new LibraryError("PSD 图层数量超过 5000", 413);
    const id = parent ? `${parent}/${i}` : String(i);
    const children = visit(layer.children ?? [], id);
    const issue = issueOf(layer);
    if (issue) issues.push(`${layer.name ?? id}：${issue}`);
    sources.set(id, layer);
    return { id, name: layer.name ?? "", kind: layer.children ? "group" : "pixel", bounds: boundsOf(layer, children),
      visible: !layer.hidden, opacity: layer.opacity ?? 1, blend: layer.blendMode ?? "normal", ...(issue ? { issue } : {}),
      props: props(layer), children };
  });
  const layers = visit(psd.children ?? [], "");
  return { psd, sources, doc: { width, height, layers, issues } };
}

export function compositePng(parsed: ParsedPsd): Uint8Array {
  const image = getCompositeImageData(parsed.psd);
  if (!image) throw new LibraryError("没有可读取的保存合成图", 422);
  return png(image);
}

/** 单层 PNG 已应用栅格蒙版但不乘层不透明度，浏览器重合成时再统一计算。 */
export function layerPng(parsed: ParsedPsd, id: string): Uint8Array {
  const layer = parsed.sources.get(id);
  if (!layer) throw new LibraryError("图层不存在", 404);
  if (layer.children) throw new LibraryError("组没有独立像素", 422);
  const issue = issueOf(layer);
  if (issue) throw new LibraryError(`该层无法单独预览：${issue}`, 422);
  const image = maskedPixels(layer);
  if (!image || !image.width || !image.height) throw new LibraryError("图层没有像素", 422);
  return png(image);
}
