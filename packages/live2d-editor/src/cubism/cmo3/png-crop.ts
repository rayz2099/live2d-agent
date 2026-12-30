/**
 * 纯 TypeScript PNG RGBA 编解码、图集切片、图标缩略图生成与仿射拟合工具。
 *
 * 为 `.cmo3` 导出提供与官方 Cubism 编辑器对齐的真实 CLayer/CModelImage 切片、
 * 非空 CImageIcon 缩略图及 CTextureInput_TextureAtlasRegion 放置变换矩阵，零额外依赖。
 */

import { deflateSync, inflateSync } from 'node:zlib';

export interface RawRgbaImage {
  width: number;
  height: number;
  data: Uint8Array;
}

export interface Affine2D {
  m00: number;
  m01: number;
  m02: number;
  m10: number;
  m11: number;
  m12: number;
}

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// 硬上限防止恶意/损坏 PNG 头触发 OOM 或 TypedArray RangeError（最高支持 8K×8K 总像素与 16K 单边）。
const MAX_PNG_DIM = 16_384;
const MAX_PNG_PIXELS = 67_108_864;
const MAX_PNG_RAW_BYTES = MAX_PNG_PIXELS * 4 + MAX_PNG_DIM;
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC32_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function readU32BE(b: Uint8Array, at: number): number {
  return ((b[at]! << 24) | (b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!) >>> 0;
}

function writeU32BE(b: Uint8Array, at: number, v: number): void {
  b[at] = (v >>> 24) & 0xff;
  b[at + 1] = (v >>> 16) & 0xff;
  b[at + 2] = (v >>> 8) & 0xff;
  b[at + 3] = v & 0xff;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** 解码 8-bit 非隔行 PNG 为直通 RGBA；严格校验头/尾/CRC/调色板与内存上限，异常时返回 null。 */
export function decodePngRgba(bytes: Uint8Array): RawRgbaImage | null {
  if (bytes.length < 33) return null;
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return null;
  }
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let seenIhdr = false;
  let seenIend = false;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatChunks: Uint8Array[] = [];
  let totalIdat = 0;

  let pos = 8;
  while (pos + 12 <= bytes.length) {
    const len = readU32BE(bytes, pos);
    const dataStart = pos + 8;
    const dataEnd = dataStart + len;
    if (len > bytes.length || dataEnd + 4 > bytes.length) return null;
    const type = String.fromCharCode(bytes[pos + 4]!, bytes[pos + 5]!, bytes[pos + 6]!, bytes[pos + 7]!);
    const expectedCrc = readU32BE(bytes, dataEnd);
    const actualCrc = crc32(bytes.subarray(pos + 4, dataEnd));
    if (actualCrc !== expectedCrc) return null;

    if (!seenIhdr) {
      if (type !== 'IHDR' || len !== 13) return null;
      seenIhdr = true;
      width = readU32BE(bytes, dataStart);
      height = readU32BE(bytes, dataStart + 4);
      bitDepth = bytes[dataStart + 8]!;
      colorType = bytes[dataStart + 9]!;
      interlace = bytes[dataStart + 12]!;
      if (
        !Number.isInteger(width) ||
        !Number.isInteger(height) ||
        width <= 0 ||
        height <= 0 ||
        width > MAX_PNG_DIM ||
        height > MAX_PNG_DIM ||
        width * height > MAX_PNG_PIXELS ||
        bitDepth !== 8 ||
        interlace !== 0
      ) {
        return null;
      }
    } else if (type === 'IHDR') {
      return null;
    } else if (type === 'PLTE') {
      if (len === 0 || len % 3 !== 0 || len > 256 * 3) return null;
      palette = bytes.subarray(dataStart, dataEnd);
    } else if (type === 'tRNS') {
      trns = bytes.subarray(dataStart, dataEnd);
    } else if (type === 'IDAT') {
      totalIdat += len;
      if (totalIdat > MAX_PNG_RAW_BYTES) return null;
      idatChunks.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      if (len !== 0) return null;
      seenIend = true;
      break;
    }
    pos = dataEnd + 4;
  }
  if (!seenIhdr || !seenIend || width === 0 || height === 0 || totalIdat === 0) return null;

  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 || colorType === 3 ? 1 : 0;
  if (bpp === 0) return null;
  const stride = width * bpp;
  const expectedRaw = height * (stride + 1);
  if (!Number.isSafeInteger(expectedRaw) || expectedRaw <= 0 || expectedRaw > MAX_PNG_RAW_BYTES) return null;

  let idat: Uint8Array;
  let rawBuf: Buffer;
  let recon: Uint8Array;
  try {
    idat = idatChunks.length === 1 ? idatChunks[0]! : new Uint8Array(totalIdat);
    if (idatChunks.length > 1) {
      let off = 0;
      for (const chunk of idatChunks) {
        idat.set(chunk, off);
        off += chunk.length;
      }
    }
    rawBuf = inflateSync(idat, { maxOutputLength: MAX_PNG_RAW_BYTES });
    if (rawBuf.length < expectedRaw) return null;
    recon = new Uint8Array(height * stride);
  } catch {
    return null;
  }

  for (let y = 0; y < height; y++) {
    const srcOff = y * (stride + 1);
    const filter = rawBuf[srcOff]!;
    const dstOff = y * stride;
    const prevOff = dstOff - stride;
    for (let x = 0; x < stride; x++) {
      const val = rawBuf[srcOff + 1 + x]!;
      const left = x >= bpp ? recon[dstOff + x - bpp]! : 0;
      const up = y > 0 ? recon[prevOff + x]! : 0;
      const upLeft = y > 0 && x >= bpp ? recon[prevOff + x - bpp]! : 0;
      if (filter === 0) recon[dstOff + x] = val;
      else if (filter === 1) recon[dstOff + x] = (val + left) & 0xff;
      else if (filter === 2) recon[dstOff + x] = (val + up) & 0xff;
      else if (filter === 3) recon[dstOff + x] = (val + ((left + up) >>> 1)) & 0xff;
      else if (filter === 4) recon[dstOff + x] = (val + paethPredictor(left, up, upLeft)) & 0xff;
      else return null;
    }
  }

  if (colorType === 6) return { width, height, data: recon };
  let rgba: Uint8Array;
  try {
    rgba = new Uint8Array(width * height * 4);
  } catch {
    return null;
  }
  const pxCount = width * height;
  if (colorType === 2) {
    const hasTrns = trns !== null && trns.length >= 6;
    const trnsR = hasTrns ? (trns![0]! << 8) | trns![1]! : -1;
    const trnsG = hasTrns ? (trns![2]! << 8) | trns![3]! : -1;
    const trnsB = hasTrns ? (trns![4]! << 8) | trns![5]! : -1;
    for (let i = 0; i < pxCount; i++) {
      const r = recon[i * 3]!;
      const g = recon[i * 3 + 1]!;
      const b = recon[i * 3 + 2]!;
      rgba[i * 4] = r;
      rgba[i * 4 + 1] = g;
      rgba[i * 4 + 2] = b;
      rgba[i * 4 + 3] = hasTrns && r === trnsR && g === trnsG && b === trnsB ? 0 : 255;
    }
  } else if (colorType === 4) {
    for (let i = 0; i < pxCount; i++) {
      const lum = recon[i * 2]!;
      rgba[i * 4] = lum;
      rgba[i * 4 + 1] = lum;
      rgba[i * 4 + 2] = lum;
      rgba[i * 4 + 3] = recon[i * 2 + 1]!;
    }
  } else if (colorType === 0) {
    const hasTrns = trns !== null && trns.length >= 2;
    const trnsGray = hasTrns ? (trns![0]! << 8) | trns![1]! : -1;
    for (let i = 0; i < pxCount; i++) {
      const lum = recon[i]!;
      rgba[i * 4] = lum;
      rgba[i * 4 + 1] = lum;
      rgba[i * 4 + 2] = lum;
      rgba[i * 4 + 3] = hasTrns && lum === trnsGray ? 0 : 255;
    }
  } else if (colorType === 3) {
    if (!palette) return null;
    const paletteCount = Math.floor(palette.length / 3);
    for (let i = 0; i < pxCount; i++) {
      const idx = recon[i]!;
      if (idx >= paletteCount) return null;
      const pOff = idx * 3;
      rgba[i * 4] = palette[pOff]!;
      rgba[i * 4 + 1] = palette[pOff + 1]!;
      rgba[i * 4 + 2] = palette[pOff + 2]!;
      rgba[i * 4 + 3] = trns && idx < trns.length ? trns[idx]! : 255;
    }
  }
  return { width, height, data: rgba };
}

function makePngChunk(type: string, payload: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + payload.length);
  writeU32BE(chunk, 0, payload.length);
  for (let i = 0; i < 4; i++) chunk[4 + i] = type.charCodeAt(i);
  chunk.set(payload, 8);
  const crc = crc32(chunk.subarray(4, 8 + payload.length));
  writeU32BE(chunk, 8 + payload.length, crc);
  return chunk;
}

/** 将直通 RGBA 像素缓冲区编码为标准 8-bit PNG（使用 Sub 过滤与 level=3 兼顾体积与速度）。 */
export function encodePngRgba(img: RawRgbaImage, level = 3): Uint8Array {
  const w = Math.max(1, Math.round(img.width));
  const h = Math.max(1, Math.round(img.height));
  if (!Number.isFinite(w) || !Number.isFinite(h) || w > MAX_PNG_DIM || h > MAX_PNG_DIM || w * h > MAX_PNG_PIXELS) {
    throw new Error(`PNG 编码尺寸超出上限 (${w}x${h})`);
  }
  if (img.data.length < w * h * 4) {
    throw new Error(`PNG 编码像素缓冲长度不足 (${img.data.length} < ${w * h * 4})`);
  }
  const stride = w * 4;
  const raw = new Uint8Array(h * (stride + 1));
  for (let y = 0; y < h; y++) {
    const rowOff = y * (stride + 1);
    const srcOff = y * stride;
    // Sub(1) 按 RGBA 4 字节步长做横向差分，显著降低平滑色块与半透明边缘的 zlib 体积。
    raw[rowOff] = 1;
    raw[rowOff + 1] = img.data[srcOff]!;
    raw[rowOff + 2] = img.data[srcOff + 1]!;
    raw[rowOff + 3] = img.data[srcOff + 2]!;
    raw[rowOff + 4] = img.data[srcOff + 3]!;
    for (let b = 4; b < stride; b++) {
      raw[rowOff + 1 + b] = (img.data[srcOff + b]! - img.data[srcOff + b - 4]!) & 0xff;
    }
  }
  const compressed = deflateSync(raw, { level });
  const ihdr = new Uint8Array(13);
  writeU32BE(ihdr, 0, w);
  writeU32BE(ihdr, 4, h);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const ihdrChunk = makePngChunk('IHDR', ihdr);
  const idatChunk = makePngChunk('IDAT', new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength));
  const iendChunk = makePngChunk('IEND', new Uint8Array(0));
  const out = new Uint8Array(PNG_SIGNATURE.length + ihdrChunk.length + idatChunk.length + iendChunk.length);
  let off = 0;
  out.set(PNG_SIGNATURE, off);
  off += PNG_SIGNATURE.length;
  out.set(ihdrChunk, off);
  off += ihdrChunk.length;
  out.set(idatChunk, off);
  off += idatChunk.length;
  out.set(iendChunk, off);
  return out;
}

/** 将任意旋转角归一化到 ±90° / 0° 正交装箱约定，严格区分顺时针 +90° 与逆时针 -90°。 */
export function normalizeQuarterTurn(rotationDeg: number): 0 | 90 | -90 {
  if (!Number.isFinite(rotationDeg)) return 0;
  const norm = (((rotationDeg % 360) + 540) % 360) - 180;
  if (Math.abs(norm - 90) < 1e-2) return 90;
  if (Math.abs(norm + 90) < 1e-2) return -90;
  return 0;
}

/**
 * 从图集页按 placement 的 scaleX/scaleY 与旋转方向（+90° 顺时针 / -90° 逆时针）裁切并还原为正向图层尺寸，
 * 避免忽略 scale 误读相邻切片或混淆正负 90° 方向。
 */
export function cropRgbaRect(
  src: RawRgbaImage,
  x: number,
  y: number,
  width: number,
  height: number,
  rotationDeg = 0,
  scaleX = 1,
  scaleY = 1,
): RawRgbaImage {
  const rot = normalizeQuarterTurn(rotationDeg);
  const sx = Number.isFinite(scaleX) && scaleX > 0 ? scaleX : 1;
  const sy = Number.isFinite(scaleY) && scaleY > 0 ? scaleY : 1;
  const outW = Math.max(1, Math.round(width));
  const outH = Math.max(1, Math.round(height));
  const scaledW = Math.max(1, Math.round(outW * sx));
  const scaledH = Math.max(1, Math.round(outH * sy));
  const x0 = Math.max(0, Math.min(src.width - 1, Math.floor(x)));
  const y0 = Math.max(0, Math.min(src.height - 1, Math.floor(y)));
  const dst = new Uint8Array(outW * outH * 4);
  if (rot === 0 && scaledW === outW && scaledH === outH) {
    const copyW = Math.min(outW, src.width - x0);
    const copyH = Math.min(outH, src.height - y0);
    for (let row = 0; row < copyH; row++) {
      const sOff = ((y0 + row) * src.width + x0) * 4;
      const dOff = row * outW * 4;
      dst.set(src.data.subarray(sOff, sOff + copyW * 4), dOff);
    }
    return { width: outW, height: outH, data: dst };
  }
  for (let v = 0; v < outH; v++) {
    const sv = Math.min(scaledH - 1, Math.floor(v * sy));
    for (let u = 0; u < outW; u++) {
      const su = Math.min(scaledW - 1, Math.floor(u * sx));
      // 顺时针 +90°: src(su,sv)->atlas(x0+scaledH-1-sv, y0+su)
      // 逆时针 -90°: src(su,sv)->atlas(x0+sv, y0+scaledW-1-su)
      const px = rot === 90 ? x0 + (scaledH - 1 - sv) : rot === -90 ? x0 + sv : x0 + su;
      const py = rot === 90 ? y0 + su : rot === -90 ? y0 + (scaledW - 1 - su) : y0 + sv;
      if (px < 0 || px >= src.width || py < 0 || py >= src.height) continue;
      const sOff = (py * src.width + px) * 4;
      const dOff = (v * outW + u) * 4;
      dst[dOff] = src.data[sOff]!;
      dst[dOff + 1] = src.data[sOff + 1]!;
      dst[dOff + 2] = src.data[sOff + 2]!;
      dst[dOff + 3] = src.data[sOff + 3]!;
    }
  }
  return { width: outW, height: outH, data: dst };
}

/** 根据图集页变换与 tile placement（旋转 + 缩放）构造与 cropRgbaRect 严格对偶的材质->画布仿射矩阵。 */
export function buildTileToCanvasAffine(
  pageFit: Affine2D,
  cropX: number,
  cropY: number,
  tileW: number,
  tileH: number,
  rotationDeg = 0,
  scaleX = 1,
  scaleY = 1,
): { matToCanvas: Affine2D; placeX: number; placeY: number } {
  const rot = normalizeQuarterTurn(rotationDeg);
  const sx = Number.isFinite(scaleX) && scaleX > 0 ? scaleX : 1;
  const sy = Number.isFinite(scaleY) && scaleY > 0 ? scaleY : 1;
  const scaledW = Math.max(1, Math.round(Math.max(1, Math.round(tileW)) * sx));
  const scaledH = Math.max(1, Math.round(Math.max(1, Math.round(tileH)) * sy));
  if (rot === 90) {
    const placeX = Math.round(pageFit.m00 * (cropX + scaledH - 1) + pageFit.m01 * cropY + pageFit.m02);
    const placeY = Math.round(pageFit.m10 * (cropX + scaledH - 1) + pageFit.m11 * cropY + pageFit.m12);
    return {
      placeX,
      placeY,
      matToCanvas: {
        m00: pageFit.m01 * sx || 0,
        m01: -pageFit.m00 * sy || 0,
        m02: placeX,
        m10: pageFit.m11 * sx || 0,
        m11: -pageFit.m10 * sy || 0,
        m12: placeY,
      },
    };
  }
  if (rot === -90) {
    const placeX = Math.round(pageFit.m00 * cropX + pageFit.m01 * (cropY + scaledW - 1) + pageFit.m02);
    const placeY = Math.round(pageFit.m10 * cropX + pageFit.m11 * (cropY + scaledW - 1) + pageFit.m12);
    return {
      placeX,
      placeY,
      matToCanvas: {
        m00: -pageFit.m01 * sx || 0,
        m01: pageFit.m00 * sy || 0,
        m02: placeX,
        m10: -pageFit.m11 * sx || 0,
        m11: pageFit.m10 * sy || 0,
        m12: placeY,
      },
    };
  }
  const placeX = Math.round(pageFit.m00 * cropX + pageFit.m01 * cropY + pageFit.m02);
  const placeY = Math.round(pageFit.m10 * cropX + pageFit.m11 * cropY + pageFit.m12);
  return {
    placeX,
    placeY,
    matToCanvas: {
      m00: pageFit.m00 * sx,
      m01: pageFit.m01 * sy,
      m02: placeX,
      m10: pageFit.m10 * sx,
      m11: pageFit.m11 * sy,
      m12: placeY,
    },
  };
}

/** 将任意尺寸图像等比居中缩略到 size×size 透明方框内（对齐 Cmo3Icons.fittedInto）。 */
export function fitSquareIconRgba(src: RawRgbaImage, size: number): RawRgbaImage {
  const s = Math.max(1, Math.round(size));
  const dst = new Uint8Array(s * s * 4);
  if (src.width <= 0 || src.height <= 0) return { width: s, height: s, data: dst };
  const scale = Math.min(s / src.width, s / src.height);
  const drawW = Math.max(1, Math.round(src.width * scale));
  const drawH = Math.max(1, Math.round(src.height * scale));
  const offX = Math.floor((s - drawW) / 2);
  const offY = Math.floor((s - drawH) / 2);
  for (let dy = 0; dy < drawH; dy++) {
    const sy0 = Math.floor((dy * src.height) / drawH);
    const sy1 = Math.max(sy0 + 1, Math.floor(((dy + 1) * src.height) / drawH));
    for (let dx = 0; dx < drawW; dx++) {
      const sx0 = Math.floor((dx * src.width) / drawW);
      const sx1 = Math.max(sx0 + 1, Math.floor(((dx + 1) * src.width) / drawW));
      let pr = 0;
      let pg = 0;
      let pb = 0;
      let pa = 0;
      let count = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        for (let sx = sx0; sx < sx1; sx++) {
          const i = (sy * src.width + sx) * 4;
          const a = src.data[i + 3]!;
          pr += src.data[i]! * a;
          pg += src.data[i + 1]! * a;
          pb += src.data[i + 2]! * a;
          pa += a;
          count++;
        }
      }
      const dOff = ((offY + dy) * s + (offX + dx)) * 4;
      if (pa > 0 && count > 0) {
        dst[dOff] = Math.round(pr / pa);
        dst[dOff + 1] = Math.round(pg / pa);
        dst[dOff + 2] = Math.round(pb / pa);
        dst[dOff + 3] = Math.round(pa / count);
      }
    }
  }
  return { width: s, height: s, data: dst };
}

const blankIconCache = new Map<number, Uint8Array>();

/** 生成并缓存指定边长的透明空白 PNG 图标（供无源图或测试桩使用）。 */
export function makeBlankIconPng(size: number): Uint8Array {
  const s = Math.max(1, Math.round(size));
  const hit = blankIconCache.get(s);
  if (hit) return hit;
  const png = encodePngRgba({ width: s, height: s, data: new Uint8Array(s * s * 4) });
  blankIconCache.set(s, png);
  return png;
}

/** 计算 UV 包围盒在图集页上的像素矩形 `[x0, y0, width, height]`。 */
export function uvPatchRect(
  uvs: readonly number[],
  pageWidth: number,
  pageHeight: number,
): [number, number, number, number] | null {
  if (uvs.length < 2 || pageWidth <= 0 || pageHeight <= 0) return null;
  let minU = Infinity;
  let minV = Infinity;
  let maxU = -Infinity;
  let maxV = -Infinity;
  for (let i = 0; i + 1 < uvs.length; i += 2) {
    const u = uvs[i]!;
    const v = uvs[i + 1]!;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  if (!Number.isFinite(minU) || !Number.isFinite(minV)) return null;
  const x0 = Math.max(0, Math.min(pageWidth - 1, Math.floor(minU * pageWidth)));
  const y0 = Math.max(0, Math.min(pageHeight - 1, Math.floor(minV * pageHeight)));
  const x1 = Math.max(x0 + 1, Math.min(pageWidth, Math.ceil(maxU * pageWidth)));
  const y1 = Math.max(y0 + 1, Math.min(pageHeight, Math.ceil(maxV * pageHeight)));
  return [x0, y0, x1 - x0, y1 - y0];
}

/**
 * 中心化二阶矩最小二乘拟合：求图集页像素坐标 (u*W, v*H) -> 画布世界像素坐标的仿射矩阵。
 * 严格对齐 vendor/psd2live 的 fitAtlasPageToCanvasTransform，避免大偏移量导致条件数病态。
 */
export function fitAtlasPageToCanvasTransform(
  uvs: readonly number[],
  positions: readonly number[],
  pageWidth: number,
  pageHeight: number,
): Affine2D {
  const identity: Affine2D = { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 0 };
  const vCount = Math.floor(Math.min(uvs.length, positions.length) / 2);
  if (vCount === 0 || pageWidth <= 0 || pageHeight <= 0) return identity;

  let meanPx = 0;
  let meanPy = 0;
  let meanCx = 0;
  let meanCy = 0;
  for (let i = 0; i < vCount; i++) {
    meanPx += uvs[i * 2]! * pageWidth;
    meanPy += uvs[i * 2 + 1]! * pageHeight;
    meanCx += positions[i * 2]!;
    meanCy += positions[i * 2 + 1]!;
  }
  meanPx /= vCount;
  meanPy /= vCount;
  meanCx /= vCount;
  meanCy /= vCount;

  let pxx = 0;
  let pxy = 0;
  let pyy = 0;
  let c0x = 0;
  let c0y = 0;
  let c1x = 0;
  let c1y = 0;
  for (let i = 0; i < vCount; i++) {
    const px = uvs[i * 2]! * pageWidth - meanPx;
    const py = uvs[i * 2 + 1]! * pageHeight - meanPy;
    const cx = positions[i * 2]! - meanCx;
    const cy = positions[i * 2 + 1]! - meanCy;
    pxx += px * px;
    pxy += px * py;
    pyy += py * py;
    c0x += px * cx;
    c0y += py * cx;
    c1x += px * cy;
    c1y += py * cy;
  }

  const det = pxx * pyy - pxy * pxy;
  const twoAxis = det > 1e-12 * pxx * pyy;
  let m00 = 1;
  let m01 = 0;
  let m10 = 0;
  let m11 = 1;
  if (twoAxis) {
    m00 = (c0x * pyy - c0y * pxy) / det;
    m01 = (c0y * pxx - c0x * pxy) / det;
    m10 = (c1x * pyy - c1y * pxy) / det;
    m11 = (c1y * pxx - c1x * pxy) / det;
  } else if (pxx >= pyy && pxx > 0) {
    m00 = c0x / pxx;
    m01 = 0;
    m10 = c1x / pxx;
    m11 = 1;
  } else if (pyy > 0) {
    m00 = 1;
    m01 = c0y / pyy;
    m10 = 0;
    m11 = c1y / pyy;
  }
  if (
    Math.abs(m00 - 1) < 1e-3 &&
    Math.abs(m01) < 1e-3 &&
    Math.abs(m10) < 1e-3 &&
    Math.abs(m11 - 1) < 1e-3
  ) {
    m00 = 1;
    m01 = 0;
    m10 = 0;
    m11 = 1;
  }
  return {
    m00: Math.fround(m00),
    m01: Math.fround(m01),
    m02: Math.fround(meanCx - m00 * meanPx - m01 * meanPy),
    m10: Math.fround(m10),
    m11: Math.fround(m11),
    m12: Math.fround(meanCy - m10 * meanPx - m11 * meanPy),
  };
}
