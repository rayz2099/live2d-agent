import { existsSync } from "node:fs";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { createCanvas, loadImage } from "@napi-rs/canvas";

/** 图片附件存储异常，携带 HTTP 语义状态码以区分客户端参数错与资源缺失。 */
export class ImageStoreError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = "ImageStoreError";
  }
}

export interface SessionImageMeta {
  id: string;
  filename: string;
  mimeType: string;
  width: number;
  height: number;
  createdAt: string;
}

export interface ImageCropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const IMG_ID_RE = /^img-[a-z0-9]+-[a-f0-9]+$/;

/** 通过临时文件加原子重命名落盘，避免并发读取或中断写入产生半截损坏文件。 */
async function writeAtomic(destPath: string, data: Buffer | string): Promise<void> {
  const rand = crypto.randomUUID().slice(0, 8);
  const tmpPath = `${destPath}.tmp-${rand}`;
  try {
    await Bun.write(tmpPath, data);
    await rename(tmpPath, destPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

/** 校验裁剪矩形严格落在整像素图像范围内，拒绝静默钳制导致下游配准偏移。 */
function assertCropBounds(crop: ImageCropRect, imgW: number, imgH: number): void {
  const vals = [crop.x, crop.y, crop.width, crop.height];
  const allInts = vals.every((v) => Number.isInteger(v));
  if (!allInts) {
    throw new ImageStoreError("裁剪矩形坐标与宽高必须为整数", 400);
  }
  if (crop.width <= 0 || crop.height <= 0) {
    throw new ImageStoreError(`裁剪矩形宽高必须大于 0（当前 ${crop.width}x${crop.height}）`, 400);
  }
  const right = crop.x + crop.width;
  const bottom = crop.y + crop.height;
  if (crop.x < 0 || crop.y < 0 || right > imgW || bottom > imgH) {
    throw new ImageStoreError(
      `裁剪区域 (${crop.x}, ${crop.y}, ${crop.width}x${crop.height}) 超出图片尺寸 ${imgW}x${imgH}`,
      400,
    );
  }
}

/**
 * 会话级参考图片附件仓储：
 * 将画师上传的参考图归一化为无损 PNG 并连同尺寸元数据持久化到会话隔离目录，
 * 供补图、变体生成时的局部裁剪参照与 RSI 帧对比稳定复用。
 */
export class SessionImageStore {
  readonly imagesDir: string;

  constructor(sessionDir: string) {
    const trimmed = sessionDir.trim();
    if (!trimmed) {
      throw new ImageStoreError("会话目录路径不能为空", 400);
    }
    this.imagesDir = resolve(trimmed, "attachments", "images");
  }

  /** 将图片 ID 解析为隔离目录内的 PNG 与元数据路径，拦截目录穿越访问。 */
  private resolvePaths(id: string): { pngPath: string; metaPath: string } {
    if (!IMG_ID_RE.test(id)) {
      throw new ImageStoreError(`非法图片附件 ID: ${id}`, 400);
    }
    const pngPath = resolve(this.imagesDir, `${id}.png`);
    const metaPath = resolve(this.imagesDir, `${id}.json`);
    const prefix = `${this.imagesDir}${sep}`;
    if (!pngPath.startsWith(prefix) || !metaPath.startsWith(prefix)) {
      throw new ImageStoreError(`非法图片附件路径: ${id}`, 403);
    }
    return { pngPath, metaPath };
  }

  /** 解码校验真实图像并归一化保存为 PNG，保证后续裁剪与模型引用读取到一致格式与精确宽高。 */
  async saveImage(buffer: Buffer | Uint8Array, filename: string, mimeType: string): Promise<SessionImageMeta> {
    if (buffer.byteLength <= 0) {
      throw new ImageStoreError("图片数据不能为空", 400);
    }
    const cleanName = filename.trim();
    if (!cleanName) {
      throw new ImageStoreError("图片文件名不能为空", 400);
    }
    const cleanMime = mimeType.trim().toLowerCase();
    if (!cleanMime.startsWith("image/")) {
      throw new ImageStoreError(`不支持的图片 MIME 类型: ${mimeType}`, 400);
    }

    const rawBuf = Buffer.from(buffer);
    let img: Awaited<ReturnType<typeof loadImage>>;
    try {
      img = await loadImage(rawBuf);
    } catch {
      throw new ImageStoreError(`无法解码图片文件 "${cleanName}"，请确认内容未损坏`, 400);
    }
    if (img.width <= 0 || img.height <= 0) {
      throw new ImageStoreError(`图片 "${cleanName}" 尺寸无效: ${img.width}x${img.height}`, 400);
    }

    const canvas = createCanvas(img.width, img.height);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0, img.width, img.height);
    const pngBuf = canvas.toBuffer("image/png");

    await mkdir(this.imagesDir, { recursive: true });
    const ts = Date.now().toString(36);
    const rand = crypto.randomUUID().slice(0, 8);
    const id = `img-${ts}-${rand}`;
    const paths = this.resolvePaths(id);

    const meta: SessionImageMeta = {
      id,
      filename: cleanName,
      mimeType: "image/png",
      width: img.width,
      height: img.height,
      createdAt: new Date().toISOString(),
    };
    const metaJson = JSON.stringify(meta, null, 2);
    await writeAtomic(paths.pngPath, pngBuf);
    await writeAtomic(paths.metaPath, metaJson);
    return meta;
  }

  /** 按创建时间倒序列出当前会话保存的全部参考图元数据，供对话上下文与界面展示。 */
  async listImages(): Promise<SessionImageMeta[]> {
    let dirStat: Awaited<ReturnType<typeof stat>>;
    try {
      dirStat = await stat(this.imagesDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    if (!dirStat.isDirectory()) return [];

    const names = await readdir(this.imagesDir);
    const metas: SessionImageMeta[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -5);
      if (!IMG_ID_RE.test(id)) continue;
      const meta = await this.getImageMeta(id);
      metas.push(meta);
    }
    metas.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return metas;
  }

  /** 读取单张参考图的元数据并验证对应图像文件存在，防止返回悬挂索引。 */
  async getImageMeta(id: string): Promise<SessionImageMeta> {
    const paths = this.resolvePaths(id);
    const metaFile = Bun.file(paths.metaPath);
    const pngFile = Bun.file(paths.pngPath);
    const metaExists = await metaFile.exists();
    const pngExists = await pngFile.exists();
    if (!metaExists || !pngExists) {
      throw new ImageStoreError(`图片附件不存在: ${id}`, 404);
    }
    const text = await metaFile.text();
    const parsed = JSON.parse(text) as SessionImageMeta;
    return parsed;
  }

  /** 获取已存在参考图在磁盘上的绝对路径，拒绝返回未落盘的悬空路径。 */
  getImagePath(id: string): string {
    const paths = this.resolvePaths(id);
    if (!existsSync(paths.pngPath)) {
      throw new ImageStoreError(`图片附件不存在: ${id}`, 404);
    }
    return paths.pngPath;
  }

  /** 读取归一化后的 PNG 字节缓冲，供内部算子或 HTTP 附件接口直出。 */
  async readImageBuffer(id: string): Promise<Buffer> {
    const paths = this.resolvePaths(id);
    const pngFile = Bun.file(paths.pngPath);
    const exists = await pngFile.exists();
    if (!exists) {
      throw new ImageStoreError(`图片附件不存在: ${id}`, 404);
    }
    const bytes = await pngFile.bytes();
    return Buffer.from(bytes);
  }

  /** 导出整图或精确整数区域裁剪后的 PNG data URL，供多模态生图参考精确聚焦局部部件。 */
  async extractCropDataUrl(id: string, cropRect?: ImageCropRect): Promise<string> {
    const meta = await this.getImageMeta(id);
    const pngBuf = await this.readImageBuffer(id);
    if (!cropRect) {
      const b64 = pngBuf.toString("base64");
      return `data:image/png;base64,${b64}`;
    }

    assertCropBounds(cropRect, meta.width, meta.height);
    const img = await loadImage(pngBuf);
    const canvas = createCanvas(cropRect.width, cropRect.height);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(
      img,
      cropRect.x,
      cropRect.y,
      cropRect.width,
      cropRect.height,
      0,
      0,
      cropRect.width,
      cropRect.height,
    );
    const croppedPng = canvas.toBuffer("image/png");
    const b64 = croppedPng.toString("base64");
    return `data:image/png;base64,${b64}`;
  }
}
