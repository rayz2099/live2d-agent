import { createCanvas, ImageData, loadImage } from "@napi-rs/canvas";
import { applyColorBleed } from "./color-bleed";
import { RgbaImage } from "./image";

export interface PixelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 画师在视口上微调遮罩的矢量笔迹或矩形选区（画布像素坐标系）。 */
export interface MaskStroke {
  mode: "add" | "erase";
  shape: "rect" | "brush";
  /** rect 为 [x, y, w, h]；brush 为交错坐标 [x0, y0, x1, y1, ...]。 */
  points: number[];
  radius?: number;
}

export interface MaskBuildOpts {
  roi: PixelRect;
  occluders: RgbaImage[];
  occluderBoxes: PixelRect[];
  strokes: MaskStroke[];
  dilatePx: number;
  featherPx: number;
}

/**
 * 统一解码网关返回的 PNG/WebP/JPEG 字节流，隔离不同生图模型网关的编码格式差异。
 */
export async function decodeImageBytes(bytes: Uint8Array): Promise<RgbaImage> {
  const buf = Buffer.from(bytes);
  const loaded = await loadImage(buf);
  const w = loaded.width;
  const h = loaded.height;
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(loaded, 0, 0, w, h);
  const raw = ctx.getImageData(0, 0, w, h);
  const copy = new Uint8Array(raw.data.buffer, raw.data.byteOffset, raw.data.byteLength);
  const owned = new Uint8Array(copy.length);
  owned.set(copy);
  return new RgbaImage(w, h, owned);
}

/**
 * 编码为标准压缩 PNG，供多模态网关上传与会话历史持久化复用。
 */
export function encodePngBytes(img: RgbaImage): Buffer {
  const canvas = createCanvas(img.width, img.height);
  const ctx = canvas.getContext("2d");
  const clamped = new Uint8ClampedArray(img.data);
  const data = new ImageData(clamped, img.width, img.height);
  ctx.putImageData(data, 0, 0);
  return canvas.toBuffer("image/png");
}

/**
 * 将任意尺寸图层栅格对齐重采样至画布像素尺寸，消除高密度导入层的倍率偏差。
 */
export function resizeImage(src: RgbaImage, width: number, height: number): RgbaImage {
  const outW = Math.max(1, Math.round(width));
  const outH = Math.max(1, Math.round(height));
  if (src.width === outW && src.height === outH) return src.clone();
  const srcCanvas = createCanvas(src.width, src.height);
  const sctx = srcCanvas.getContext("2d");
  const clamped = new Uint8ClampedArray(src.data);
  const srcData = new ImageData(clamped, src.width, src.height);
  sctx.putImageData(srcData, 0, 0);

  const dstCanvas = createCanvas(outW, outH);
  const dctx = dstCanvas.getContext("2d");
  dctx.drawImage(srcCanvas, 0, 0, outW, outH);
  const out = dctx.getImageData(0, 0, outW, outH);
  const bytes = new Uint8Array(out.data.length);
  bytes.set(out.data);
  return new RgbaImage(outW, outH, bytes);
}

/**
 * 将图层局部图像贴入指定 ROI 坐标，超出部分自动裁剪，未覆盖部分保持全透明。
 */
export function blitIntoRoi(layer: RgbaImage, layerBox: PixelRect, roi: PixelRect): RgbaImage {
  const canvas = createCanvas(roi.width, roi.height);
  const ctx = canvas.getContext("2d");
  const srcCanvas = createCanvas(layer.width, layer.height);
  const sctx = srcCanvas.getContext("2d");
  const clamped = new Uint8ClampedArray(layer.data);
  const srcData = new ImageData(clamped, layer.width, layer.height);
  sctx.putImageData(srcData, 0, 0);

  const dx = layerBox.x - roi.x;
  const dy = layerBox.y - roi.y;
  ctx.drawImage(srcCanvas, dx, dy, layerBox.width, layerBox.height);
  const raw = ctx.getImageData(0, 0, roi.width, roi.height);
  const bytes = new Uint8Array(raw.data.length);
  bytes.set(raw.data);
  return new RgbaImage(roi.width, roi.height, bytes);
}

/**
 * 等比信箱垫边（Letterbox）：满足固定画幅生图接口要求的同时，严格保持原稿像素长宽比不拉伸。
 */
export function letterboxPad(src: RgbaImage, frameW: number, frameH: number): { image: RgbaImage; box: PixelRect } {
  const scale = Math.min(frameW / src.width, frameH / src.height);
  const drawW = Math.max(1, Math.round(src.width * scale));
  const drawH = Math.max(1, Math.round(src.height * scale));
  const drawX = Math.floor((frameW - drawW) / 2);
  const drawY = Math.floor((frameH - drawH) / 2);

  const srcCanvas = createCanvas(src.width, src.height);
  const sctx = srcCanvas.getContext("2d");
  const clamped = new Uint8ClampedArray(src.data);
  const srcData = new ImageData(clamped, src.width, src.height);
  sctx.putImageData(srcData, 0, 0);

  const dstCanvas = createCanvas(frameW, frameH);
  const dctx = dstCanvas.getContext("2d");
  dctx.drawImage(srcCanvas, drawX, drawY, drawW, drawH);
  const raw = dctx.getImageData(0, 0, frameW, frameH);
  const bytes = new Uint8Array(raw.data.length);
  bytes.set(raw.data);
  const image = new RgbaImage(frameW, frameH, bytes);
  return { image, box: { x: drawX, y: drawY, width: drawW, height: drawH } };
}

/**
 * 从信箱垫边画幅精确裁回原始 ROI 分辨率，保证与母图逐像素配准。
 */
export function letterboxUnpad(padded: RgbaImage, box: PixelRect, outW: number, outH: number): RgbaImage {
  const srcCanvas = createCanvas(padded.width, padded.height);
  const sctx = srcCanvas.getContext("2d");
  const clamped = new Uint8ClampedArray(padded.data);
  const srcData = new ImageData(clamped, padded.width, padded.height);
  sctx.putImageData(srcData, 0, 0);

  const dstCanvas = createCanvas(outW, outH);
  const dctx = dstCanvas.getContext("2d");
  dctx.drawImage(srcCanvas, box.x, box.y, box.width, box.height, 0, 0, outW, outH);
  const raw = dctx.getImageData(0, 0, outW, outH);
  const bytes = new Uint8Array(raw.data.length);
  bytes.set(raw.data);
  return new RgbaImage(outW, outH, bytes);
}

/**
 * 推导补全重绘遮罩（alpha > 0 代表待补全区域）：
 * 联合上层遮挡物的透明轮廓与画师微调笔迹，再经形态学扩边吞掉抗锯齿残影、线性羽化消除接缝。
 */
export function buildOcclusionMask(opts: MaskBuildOpts): RgbaImage {
  const { roi, occluders, occluderBoxes, strokes } = opts;
  const w = roi.width;
  const h = roi.height;
  const mask = new Uint8Array(w * h);

  for (let i = 0; i < occluders.length; i++) {
    const occ = occluders[i]!;
    const box = occluderBoxes[i]!;
    const aligned = blitIntoRoi(occ, box, roi);
    for (let p = 0; p < w * h; p++) {
      const a = aligned.data[p * 4 + 3]!;
      if (a > 8) mask[p] = 255;
    }
  }

  if (strokes.length > 0) {
    const strokeCanvas = createCanvas(w, h);
    const ctx = strokeCanvas.getContext("2d");
    const imgData = ctx.createImageData(w, h);
    for (let p = 0; p < w * h; p++) {
      const v = mask[p]!;
      imgData.data[p * 4] = 255;
      imgData.data[p * 4 + 3] = v;
    }
    ctx.putImageData(imgData, 0, 0);

    for (const st of strokes) {
      ctx.globalCompositeOperation = st.mode === "add" ? "source-over" : "destination-out";
      ctx.fillStyle = "rgba(255,0,0,1)";
      ctx.strokeStyle = "rgba(255,0,0,1)";
      if (st.shape === "rect" && st.points.length >= 4) {
        const rx = st.points[0]! - roi.x;
        const ry = st.points[1]! - roi.y;
        ctx.fillRect(rx, ry, st.points[2]!, st.points[3]!);
      } else if (st.shape === "brush" && st.points.length >= 2) {
        const rad = Math.max(2, st.radius ?? 16);
        ctx.lineWidth = rad * 2;
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.beginPath();
        const x0 = st.points[0]! - roi.x;
        const y0 = st.points[1]! - roi.y;
        ctx.moveTo(x0, y0);
        if (st.points.length === 2) {
          ctx.lineTo(x0 + 0.01, y0);
        } else {
          for (let k = 2; k + 1 < st.points.length; k += 2) {
            ctx.lineTo(st.points[k]! - roi.x, st.points[k + 1]! - roi.y);
          }
        }
        ctx.stroke();
      }
    }
    const after = ctx.getImageData(0, 0, w, h);
    for (let p = 0; p < w * h; p++) {
      mask[p] = after.data[p * 4 + 3]! > 16 ? 255 : 0;
    }
  }

  const dilated = dilateMask(mask, w, h, Math.max(0, Math.round(opts.dilatePx)));
  const feathered = featherMask(dilated, w, h, Math.max(0, Math.round(opts.featherPx)));
  const out = new RgbaImage(w, h);
  for (let p = 0; p < w * h; p++) {
    const a = feathered[p]!;
    if (a > 0) {
      out.data[p * 4] = 255;
      out.data[p * 4 + 1] = 64;
      out.data[p * 4 + 2] = 96;
      out.data[p * 4 + 3] = a;
    }
  }
  return out;
}

function dilateMask(src: Uint8Array, w: number, h: number, radius: number): Uint8Array {
  if (radius <= 0) return src;
  const horiz = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const lo = Math.max(0, x - radius);
      const hi = Math.min(w - 1, x + radius);
      let hit = 0;
      for (let k = lo; k <= hi; k++) {
        if (src[row + k]! > 0) { hit = 255; break; }
      }
      horiz[row + x] = hit;
    }
  }
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const lo = Math.max(0, y - radius);
    const hi = Math.min(h - 1, y + radius);
    for (let x = 0; x < w; x++) {
      let hit = 0;
      for (let k = lo; k <= hi; k++) {
        if (horiz[k * w + x]! > 0) { hit = 255; break; }
      }
      out[y * w + x] = hit;
    }
  }
  return out;
}

function featherMask(src: Uint8Array, w: number, h: number, radius: number): Uint8Array {
  if (radius <= 0) return src;
  const temp = new Float32Array(w * h);
  const win = radius * 2 + 1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = 0;
    for (let k = -radius; k <= radius; k++) {
      const cx = Math.min(w - 1, Math.max(0, k));
      sum += src[row + cx]!;
    }
    for (let x = 0; x < w; x++) {
      temp[row + x] = sum / win;
      const dropX = Math.max(0, x - radius);
      const addX = Math.min(w - 1, x + radius + 1);
      sum += src[row + addX]! - src[row + dropX]!;
    }
  }
  const out = new Uint8Array(w * h);
  for (let x = 0; x < w; x++) {
    let sum = 0;
    for (let k = -radius; k <= radius; k++) {
      const cy = Math.min(h - 1, Math.max(0, k));
      sum += temp[cy * w + x]!;
    }
    for (let y = 0; y < h; y++) {
      out[y * w + x] = Math.min(255, Math.max(0, Math.round(sum / win)));
      const dropY = Math.max(0, y - radius);
      const addY = Math.min(h - 1, y + radius + 1);
      sum += temp[addY * w + x]! - temp[dropY * w + x]!;
    }
  }
  return out;
}

/**
 * 冻结掩码外原像素并提取独立补片图层：
 * 1. fusedPreview 保留 100% 未遮挡原像素，供画师在视口与历史卡片对比完整效果；
 * 2. patchOnly 仅保留遮罩与 2px 过渡领口像素并做 Color Bleed，作为独立补片无损叠在目标底层正上方。
 */
export function fuseGeneratedPatch(
  target: RgbaImage,
  genRaw: RgbaImage,
  editMask: RgbaImage,
  bleedPx: number,
): { fusedPreview: RgbaImage; patchOnly: RgbaImage } {
  const w = target.width;
  const h = target.height;
  const gen = genRaw.width === w && genRaw.height === h ? genRaw : resizeImage(genRaw, w, h);
  const fused = new RgbaImage(w, h);
  const rawMask = new Uint8Array(w * h);

  for (let i = 0; i < w * h; i++) {
    const idx = i * 4;
    const m = editMask.data[idx + 3]!;
    rawMask[i] = m;
    if (m === 0) {
      fused.data[idx] = target.data[idx]!;
      fused.data[idx + 1] = target.data[idx + 1]!;
      fused.data[idx + 2] = target.data[idx + 2]!;
      fused.data[idx + 3] = target.data[idx + 3]!;
      continue;
    }
    const wt = m / 255;
    const inv = 1 - wt;
    const ta = target.data[idx + 3]! / 255;
    const ga = gen.data[idx + 3]! / 255;
    const outA = ta * inv + ga * wt;
    if (outA <= 1e-5) continue;
    const tr = target.data[idx]! * ta * inv + gen.data[idx]! * ga * wt;
    const tg = target.data[idx + 1]! * ta * inv + gen.data[idx + 1]! * ga * wt;
    const tb = target.data[idx + 2]! * ta * inv + gen.data[idx + 2]! * ga * wt;
    fused.data[idx] = Math.min(255, Math.round(tr / outA));
    fused.data[idx + 1] = Math.min(255, Math.round(tg / outA));
    fused.data[idx + 2] = Math.min(255, Math.round(tb / outA));
    fused.data[idx + 3] = Math.min(255, Math.round(outA * 255));
  }

  const collar = dilateMask(rawMask, w, h, 2);
  const patchRaw = new RgbaImage(w, h);
  for (let i = 0; i < w * h; i++) {
    if (collar[i]! === 0) continue;
    const idx = i * 4;
    patchRaw.data[idx] = fused.data[idx]!;
    patchRaw.data[idx + 1] = fused.data[idx + 1]!;
    patchRaw.data[idx + 2] = fused.data[idx + 2]!;
    patchRaw.data[idx + 3] = fused.data[idx + 3]!;
  }
  const patchOnly = bleedPx > 0 ? applyColorBleed(patchRaw, bleedPx) : patchRaw;
  return { fusedPreview: fused, patchOnly };
}

/**
 * 针对独立动作部件生图结果做边缘背景抠除：若生图模型忽略透明背景而在四角残留纯白或单色底板，
 * 从图像四边连通像素洪泛清除与角点颜色相近的背景，同时保留角色内部（如袖口/衬衣）高亮区域。
 */
export function stripUniformBackdrop(img: RgbaImage): RgbaImage {
  const w = img.width;
  const h = img.height;
  if (w < 4 || h < 4) return img;
  const corners = [
    img.getPixel(0, 0),
    img.getPixel(w - 1, 0),
    img.getPixel(0, h - 1),
    img.getPixel(w - 1, h - 1),
  ];
  // 四角均已透明时不处理，避免破坏原生带阴影半透明边缘的资产
  if (corners.every((c) => c[3] < 24)) return img;
  const opaqueCorners = corners.filter((c) => c[3] >= 200);
  if (opaqueCorners.length < 3) return img;

  const ref = opaqueCorners[0]!;
  const maxCornerSpread = Math.max(
    ...opaqueCorners.map((c) => Math.abs(c[0] - ref[0]) + Math.abs(c[1] - ref[1]) + Math.abs(c[2] - ref[2])),
  );
  if (maxCornerSpread > 45) return img;

  const out = img.clone();
  const visited = new Uint8Array(w * h);
  const queue = new Int32Array(w * h);
  let head = 0;
  let tail = 0;
  const colorDist = (idx: number) =>
    Math.abs(out.data[idx]! - ref[0]) + Math.abs(out.data[idx + 1]! - ref[1]) + Math.abs(out.data[idx + 2]! - ref[2]);

  const pushIfBg = (x: number, y: number) => {
    const pos = y * w + x;
    if (visited[pos]) return;
    const idx = pos * 4;
    const a = out.data[idx + 3]!;
    if (a < 24 || colorDist(idx) <= 42) {
      visited[pos] = 1;
      queue[tail++] = pos;
    }
  };

  for (let x = 0; x < w; x++) {
    pushIfBg(x, 0);
    pushIfBg(x, h - 1);
  }
  for (let y = 1; y < h - 1; y++) {
    pushIfBg(0, y);
    pushIfBg(w - 1, y);
  }

  while (head < tail) {
    const pos = queue[head++]!;
    out.data[pos * 4 + 3] = 0;
    const x = pos % w;
    const y = (pos - x) / w;
    if (x > 0) pushIfBg(x - 1, y);
    if (x + 1 < w) pushIfBg(x + 1, y);
    if (y > 0) pushIfBg(x, y - 1);
    if (y + 1 < h) pushIfBg(x, y + 1);
  }
  return out;
}

/**
 * 计算补片非透明像素的精确边界框（与 psd2live LayerImport.trimTransparent 完全一致），
 * 确保传入 layer_import_images 的 at=[cx, cy] 落点达到零亚像素误差。
 */
export function nonTransparentBounds(img: RgbaImage): PixelRect | null {
  let minX = img.width;
  let minY = img.height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < img.height; y++) {
    const row = y * img.width;
    for (let x = 0; x < img.width; x++) {
      if (img.data[(row + x) * 4 + 3]! === 0) continue;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < minX || maxY < minY) return null;
  return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
}
