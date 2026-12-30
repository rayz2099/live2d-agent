import type { TextureEntry, TextureSource } from '../render/gl';
import { disposeCaptureRenderer } from '../render/capture';

/** 浏览器侧纹理图像资源，支持 ImageBitmap 与 HTMLImageElement。 */
export interface Live2dImageAsset {
  key: string;
  width: number;
  height: number;
  bitmap: ImageBitmap | HTMLImageElement;
  /** 像素更新时递增，用于触发 GLRenderer 重新上传纹理。 */
  version: number;
  url?: string;
}

export type { TextureEntry, TextureSource };

let versionSeq = 0;

/**
 * 文档外的图像像素缓存。
 * 保持与 Immer 不可变文档树分离，避免把二进制像素序列化进 Undo/Redo patch。
 */
export class AssetCache {
  private map = new Map<string, Live2dImageAsset>();
  private listeners = new Set<() => void>();
  version = 0;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  private emit(): void {
    this.version++;
    for (const listener of this.listeners) listener();
  }

  get(key: string): Live2dImageAsset | undefined {
    return this.map.get(key);
  }

  has(key: string): boolean {
    return this.map.has(key);
  }

  keys(): string[] {
    return [...this.map.keys()];
  }

  /** 直接写入已解码图像，若覆盖旧资源则释放旧的 ImageBitmap。 */
  set(key: string, bitmap: ImageBitmap | HTMLImageElement, url?: string): Live2dImageAsset {
    const prev = this.map.get(key);
    if (prev && prev.bitmap !== bitmap && 'close' in prev.bitmap && typeof prev.bitmap.close === 'function') {
      prev.bitmap.close();
    }
    const isImg = typeof HTMLImageElement !== 'undefined' && bitmap instanceof HTMLImageElement;
    const width = isImg ? bitmap.naturalWidth || bitmap.width : bitmap.width;
    const height = isImg ? bitmap.naturalHeight || bitmap.height : bitmap.height;
    const entry: Live2dImageAsset = {
      key,
      width,
      height,
      bitmap,
      version: ++versionSeq,
      url,
    };
    this.map.set(key, entry);
    this.emit();
    return entry;
  }

  /** 从 URL 异步加载纹理并缓存；优先使用 ImageBitmap 以获得非阻塞解码。 */
  async loadUrl(key: string, url: string): Promise<Live2dImageAsset> {
    if (typeof createImageBitmap === 'function') {
      const resp = await fetch(url);
      if (!resp.ok) throw new Error(`纹理加载失败 (${resp.status}): ${url}`);
      const blob = await resp.blob();
      // WebGL2 对 ImageBitmap 会忽略 UNPACK_PREMULTIPLY_ALPHA_WEBGL，必须在解码阶段预乘以对齐预乘合成管线。
      const bitmap = await createImageBitmap(blob, {
        premultiplyAlpha: 'premultiply',
        colorSpaceConversion: 'none',
      });
      return this.set(key, bitmap, url);
    }
    const img = await loadHtmlImage(url);
    return this.set(key, img, url);
  }

  /** 从 Blob 解码纹理。 */
  async loadBlob(key: string, blob: Blob): Promise<Live2dImageAsset> {
    if (typeof createImageBitmap === 'function') {
      // 同 loadUrl：确保 ImageBitmap 以预乘 Alpha 解码，避免半透明边缘和混合模式过曝泛白。
      const bitmap = await createImageBitmap(blob, {
        premultiplyAlpha: 'premultiply',
        colorSpaceConversion: 'none',
      });
      return this.set(key, bitmap);
    }
    const url = URL.createObjectURL(blob);
    try {
      const img = await loadHtmlImage(url);
      return this.set(key, img);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  remove(key: string): void {
    const prev = this.map.get(key);
    if (!prev) return;
    if ('close' in prev.bitmap && typeof prev.bitmap.close === 'function') {
      prev.bitmap.close();
    }
    this.map.delete(key);
    this.emit();
  }

  clear(): void {
    const closed = new Set<ImageBitmap | HTMLImageElement>();
    for (const prev of this.map.values()) {
      if (closed.has(prev.bitmap)) continue;
      closed.add(prev.bitmap);
      if ('close' in prev.bitmap && typeof prev.bitmap.close === 'function') {
        prev.bitmap.close();
      }
    }
    this.map.clear();
    disposeCaptureRenderer();
    this.emit();
  }

  /** 提供给 GLRenderer 的 TextureSource 适配器。 */
  asTextureSource(): TextureSource {
    return {
      get: (key) => {
        const asset = this.map.get(key);
        return asset ? { bitmap: asset.bitmap, version: asset.version } : null;
      },
    };
  }
}

function loadHtmlImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`图片解码失败: ${url}`));
    img.src = url;
  });
}

export const assets = new AssetCache();
