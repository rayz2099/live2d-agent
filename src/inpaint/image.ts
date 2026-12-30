import { deflateSync, inflateSync } from "node:zlib";

/**
 * 纯 TypeScript RGBA 图像缓冲区。
 * 遵循零外部二进制依赖原则，便于在不同开发机与容器环境中无缝运行。
 */
export class RgbaImage {
  readonly data: Uint8Array; // [R, G, B, A, R, G, B, A, ...]

  constructor(
    readonly width: number,
    readonly height: number,
    data?: Uint8Array,
  ) {
    if (width <= 0 || height <= 0) throw new Error(`非法图像尺寸: ${width}x${height}`);
    const size = width * height * 4;
    if (data) {
      if (data.length !== size) throw new Error(`数据大小不匹配: 期望 ${size}, 实际 ${data.length}`);
      this.data = data;
    } else {
      this.data = new Uint8Array(size);
    }
  }

  clone(): RgbaImage {
    const copy = new Uint8Array(this.data.length);
    copy.set(this.data);
    return new RgbaImage(this.width, this.height, copy);
  }

  getPixel(x: number, y: number): [number, number, number, number] {
    if (x < 0 || x >= this.width || y < 0 || y >= this.height) return [0, 0, 0, 0];
    const idx = (y * this.width + x) * 4;
    return [this.data[idx]!, this.data[idx + 1]!, this.data[idx + 2]!, this.data[idx + 3]!];
  }

  setPixel(x: number, y: number, r: number, g: number, b: number, a: number): void {
    if (x < 0 || x >= this.width || y < 0 || y >= this.height) return;
    const idx = (y * this.width + x) * 4;
    this.data[idx] = r & 0xff;
    this.data[idx + 1] = g & 0xff;
    this.data[idx + 2] = b & 0xff;
    this.data[idx + 3] = a & 0xff;
  }

  /**
   * 解码 8-bit RGBA PNG 二进制数据。
   * 支持 standard None (0), Sub (1), Up (2), Average (3), Paeth (4) 过滤。
   */
  static fromPng(buf: Uint8Array | Buffer): RgbaImage {
    // 检查 PNG 魔数: 89 50 4E 47 0D 0A 1A 0A
    if (buf.length < 8 || buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) {
      throw new Error("不是合法的 PNG 文件头");
    }

    let pos = 8;
    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = 0;
    const idatChunks: Uint8Array[] = [];

    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

    while (pos < buf.length) {
      const len = view.getUint32(pos);
      pos += 4;
      const type = String.fromCharCode(buf[pos]!, buf[pos + 1]!, buf[pos + 2]!, buf[pos + 3]!);
      pos += 4;

      if (type === "IHDR") {
        width = view.getUint32(pos);
        height = view.getUint32(pos + 4);
        bitDepth = buf[pos + 8]!;
        colorType = buf[pos + 9]!;
      } else if (type === "IDAT") {
        idatChunks.push(buf.subarray(pos, pos + len));
      } else if (type === "IEND") {
        break;
      }
      pos += len + 4; // 数据 + 4 字节 CRC
    }

    if (bitDepth !== 8 || (colorType !== 6 && colorType !== 2)) {
      throw new Error(`仅支持 8-bit RGB/RGBA PNG, 当前 bitDepth=${bitDepth}, colorType=${colorType}`);
    }

    const totalIdatLen = idatChunks.reduce((acc, c) => acc + c.length, 0);
    const mergedIdat = new Uint8Array(totalIdatLen);
    let offset = 0;
    for (const chunk of idatChunks) {
      mergedIdat.set(chunk, offset);
      offset += chunk.length;
    }

    const uncompressed = inflateSync(mergedIdat);
    const bpp = colorType === 6 ? 4 : 3;
    const stride = width * bpp;
    const img = new RgbaImage(width, height);

    let srcPos = 0;
    const prevScanline = new Uint8Array(stride);
    const curScanline = new Uint8Array(stride);

    for (let y = 0; y < height; y++) {
      const filter = uncompressed[srcPos++];
      for (let i = 0; i < stride; i++) {
        const raw = uncompressed[srcPos++]!;
        const a = i >= bpp ? curScanline[i - bpp]! : 0;
        const b = prevScanline[i]!;
        const c = i >= bpp ? prevScanline[i - bpp]! : 0;

        let val = raw;
        if (filter === 1) val = (raw + a) & 0xff; // Sub
        else if (filter === 2) val = (raw + b) & 0xff; // Up
        else if (filter === 3) val = (raw + Math.floor((a + b) / 2)) & 0xff; // Average
        else if (filter === 4) {
          // Paeth
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          val = (raw + pr) & 0xff;
        }
        curScanline[i] = val;
      }

      // 将当前行写入 RGBA 缓冲区
      for (let x = 0; x < width; x++) {
        const sIdx = x * bpp;
        const dIdx = (y * width + x) * 4;
        img.data[dIdx] = curScanline[sIdx]!;
        img.data[dIdx + 1] = curScanline[sIdx + 1]!;
        img.data[dIdx + 2] = curScanline[sIdx + 2]!;
        img.data[dIdx + 3] = bpp === 4 ? curScanline[sIdx + 3]! : 255;
      }
      prevScanline.set(curScanline);
    }

    return img;
  }

  /**
   * 将当前 RGBA 图像编码为 PNG 二进制 Buffer。
   */
  toPng(): Buffer {
    const { width, height } = this;
    const scanlineLen = 1 + width * 4;
    const rawData = new Uint8Array(height * scanlineLen);

    for (let y = 0; y < height; y++) {
      const rowOffset = y * scanlineLen;
      rawData[rowOffset] = 0; // Filter: None
      const srcOffset = y * width * 4;
      rawData.set(this.data.subarray(srcOffset, srcOffset + width * 4), rowOffset + 1);
    }

    const compressed = deflateSync(rawData);

    // PNG 签名
    const header = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    // IHDR
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr.writeUInt8(8, 8); // bit depth 8
    ihdr.writeUInt8(6, 9); // RGBA
    ihdr.writeUInt8(0, 10); // compression deflate
    ihdr.writeUInt8(0, 11); // filter None
    ihdr.writeUInt8(0, 12); // no interlace
    const ihdrChunk = createChunk("IHDR", ihdr);

    // IDAT
    const idatChunk = createChunk("IDAT", compressed);

    // IEND
    const iendChunk = createChunk("IEND", Buffer.alloc(0));

    return Buffer.concat([header, ihdrChunk, idatChunk, iendChunk]);
  }
}

/** 生成标准 PNG Chunk (Length + Type + Data + CRC32) */
function createChunk(type: string, data: Uint8Array | Buffer): Buffer {
  const len = data.length;
  const chunk = Buffer.alloc(12 + len);
  chunk.writeUInt32BE(len, 0);
  chunk.write(type, 4, 4, "ascii");
  chunk.set(data, 8);

  const crc = crc32(chunk.subarray(4, 8 + len));
  chunk.writeUInt32BE(crc, 8 + len);
  return chunk;
}

// 快速 CRC32 查表法
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c;
}

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}
