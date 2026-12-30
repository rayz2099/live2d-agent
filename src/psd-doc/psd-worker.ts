import { rename, unlink } from "node:fs/promises";
import {
  getCompositeImageData,
  getLayerImageData,
  getLayerMaskImageData,
  getLayerRealMaskImageData,
  initializeCanvas,
  readPsd,
  writePsdBuffer,
  type BlendMode,
  type Layer,
  type LayerMaskData,
  type LayerRawData,
  type PixelData,
  type Psd,
} from "ag-psd";
import { compositeDocument } from "./compositor";
import { BlobStore, trimAlphaBounds } from "./png-codec";
import {
  assertValidBlendMode,
  PsdDocError,
  type MaterializeResult,
  type PsdBlendMode,
  type PsdDocGroupNode,
  type PsdDocLayerNode,
  type PsdDocManifest,
  type PsdDocNode,
  type RawSourceRecord,
  type RgbaBuffer,
} from "./types";

const MAX_PSD_BYTES = 2 * 1024 ** 3;
const MAX_PSD_AXIS = 30_000;
const MAX_PSD_PIXELS = 100_000_000;
const MAX_NODE_COUNT = 5_000;
const TOTAL_MEMORY_LIMIT = 1024 * 1024 ** 2;
const PSD_SIGNATURE = 0x38425053; // "8BPS"

const COLOR_MODE_NAMES: Record<number, string> = {
  0: "Bitmap",
  1: "Grayscale",
  2: "Indexed",
  3: "RGB",
  4: "CMYK",
  7: "Multichannel",
  8: "Duotone",
  9: "Lab",
};

/** 仅在独立 Worker 线程内接管 ag-psd 图像分配器，防止主线程模块导入时覆盖其他模块的 Canvas 钩子。 */
if (!Bun.isMainThread) {
  initializeCanvas(
    () => {
      throw new PsdDocError("psd-doc worker 禁止使用 Canvas 路径，必须使用直通 ImageData", "CANVAS_FORBIDDEN");
    },
    (width, height) => {
      const len = width * height * 4;
      const data = new Uint8ClampedArray(len);
      return { width, height, data } as unknown as ImageData;
    },
  );
}

export interface PsdImportJob {
  op: "import";
  psdPath: string;
  blobsDir: string;
}

export interface PsdMaterializeJob {
  op: "materialize";
  manifest: PsdDocManifest;
  blobsDir: string;
  outPath: string;
  originalPsdPath?: string;
  rawSources?: Record<string, RawSourceRecord>;
}

export type PsdDocWorkerJob = PsdImportJob | PsdMaterializeJob;

export interface PsdImportPayload {
  manifest: PsdDocManifest;
  rawSources: Record<string, RawSourceRecord>;
}

export type PsdDocWorkerReply =
  | { ok: true; importResult: PsdImportPayload }
  | { ok: true; materializeResult: MaterializeResult }
  | { ok: false; error: string; code: string };

/** 在解码前严格校验 PSD 文件头，显式拒绝 PSB、CMYK、Lab 与非 8-bit 格式。 */
export function validatePsdHeader(bytes: Uint8Array): { width: number; height: number } {
  if (bytes.byteLength < 26) {
    throw new PsdDocError("PSD 文件头不完整或不是有效的 PSD 文件", "INVALID_PSD");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sig = view.getUint32(0, false);
  if (sig !== PSD_SIGNATURE) {
    throw new PsdDocError("不是有效的 PSD 文件（缺少 8BPS 魔数）", "INVALID_PSD");
  }

  const version = view.getUint16(4, false);
  if (version === 2) {
    throw new PsdDocError("不支持 PSB 大文档格式，请另存为标准 8-bit RGB PSD", "UNSUPPORTED_PSB");
  }
  if (version !== 1) {
    throw new PsdDocError(`不支持的 PSD 版本号: ${version}`, "UNSUPPORTED_PSD_VERSION");
  }

  const height = view.getUint32(14, false);
  const width = view.getUint32(18, false);
  if (
    bytes.byteLength > MAX_PSD_BYTES ||
    width < 1 ||
    height < 1 ||
    width > MAX_PSD_AXIS ||
    height > MAX_PSD_AXIS ||
    width * height > MAX_PSD_PIXELS
  ) {
    throw new PsdDocError("PSD 尺寸或体积超出上限（单边 30000px / 1 亿像素 / 2 GiB）", "PSD_LIMIT_EXCEEDED");
  }

  const depth = view.getUint16(22, false);
  if (depth !== 8) {
    throw new PsdDocError(`不支持 ${depth}-bit PSD，仅支持 8-bit RGB PSD`, "UNSUPPORTED_BIT_DEPTH");
  }

  const colorMode = view.getUint16(24, false);
  if (colorMode !== 3) {
    const modeName = COLOR_MODE_NAMES[colorMode] ?? `Unknown(${colorMode})`;
    throw new PsdDocError(`不支持 ${modeName} 色彩模式，仅支持 8-bit RGB PSD`, "UNSUPPORTED_COLOR_MODE");
  }

  return { width, height };
}

/** 确定性两遍分配正整数 lyid：保留原稿唯一正整数 ID，为所有缺失或重复 ID 的图层与分组稳定补齐。 */
export function assignStableLyids(layers: Layer[]): { lyidMap: Map<Layer, number>; nextLyid: number } {
  const seen = new Set<number>();
  const reserved = new Map<Layer, number>();
  let maxId = 0;
  let totalNodes = 0;

  const passCollect = (items: Layer[]): void => {
    for (const layer of items) {
      totalNodes++;
      if (totalNodes > MAX_NODE_COUNT) {
        throw new PsdDocError(`PSD 节点数量超过 ${MAX_NODE_COUNT} 上限`, "PSD_LIMIT_EXCEEDED");
      }
      const id = layer.id;
      const validPos = typeof id === "number" && Number.isInteger(id) && id > 0;
      if (validPos && !seen.has(id)) {
        seen.add(id);
        reserved.set(layer, id);
        if (id > maxId) maxId = id;
      }
      if (Array.isArray(layer.children)) {
        passCollect(layer.children);
      }
    }
  };

  passCollect(layers);

  let nextLyid = maxId + 1;
  const lyidMap = new Map<Layer, number>();

  const passMint = (items: Layer[]): void => {
    for (const layer of items) {
      const existing = reserved.get(layer);
      if (existing !== undefined) {
        lyidMap.set(layer, existing);
      } else {
        while (seen.has(nextLyid)) nextLyid++;
        const minted = nextLyid++;
        seen.add(minted);
        lyidMap.set(layer, minted);
      }
      if (Array.isArray(layer.children)) {
        passMint(layer.children);
      }
    }
  };

  passMint(layers);
  return { lyidMap, nextLyid };
}

/** 将 ag-psd 解码出的 8-bit PixelData 规范化为直通 Uint8ClampedArray 缓冲。 */
function toRgbaBuffer(pixelData: PixelData): RgbaBuffer {
  const raw = pixelData.data;
  if (!(raw instanceof Uint8ClampedArray) && !(raw instanceof Uint8Array)) {
    throw new PsdDocError("仅支持 8-bit RGBA 图层像素数据", "UNSUPPORTED_BIT_DEPTH");
  }
  const need = pixelData.width * pixelData.height * 4;
  if (raw.length !== need) {
    throw new PsdDocError(`PSD 图层像素长度异常: 期望 ${need}, 实际 ${raw.length}`, "INVALID_PSD");
  }
  const clamped = new Uint8ClampedArray(need);
  clamped.set(raw);
  return { width: pixelData.width, height: pixelData.height, data: clamped };
}

/** 将启用状态的栅格蒙版乘入直通 Alpha 通道，保证导出单层像素与原稿遮罩结果一致。 */
function applyRasterMask(
  rgba: RgbaBuffer,
  layerLeft: number,
  layerTop: number,
  maskMeta: LayerMaskData,
  maskPixels: PixelData | undefined,
): void {
  const relX = maskMeta.positionRelativeToLayer ? layerLeft : 0;
  const relY = maskMeta.positionRelativeToLayer ? layerTop : 0;
  const maskLeft = (maskMeta.left ?? 0) + relX;
  const maskTop = (maskMeta.top ?? 0) + relY;
  const defColor = maskMeta.defaultColor ?? 0;
  const data = rgba.data;

  for (let y = 0; y < rgba.height; y++) {
    const rowBase = y * rgba.width;
    const my = y + layerTop - maskTop;
    for (let x = 0; x < rgba.width; x++) {
      const mx = x + layerLeft - maskLeft;
      const inMask =
        maskPixels !== undefined &&
        mx >= 0 &&
        my >= 0 &&
        mx < maskPixels.width &&
        my < maskPixels.height;
      let maskVal = defColor;
      if (inMask) {
        const mIdx = (my * maskPixels.width + mx) * 4;
        maskVal = maskPixels.data[mIdx]!;
      }
      const aIdx = (rowBase + x) * 4 + 3;
      const prod = data[aIdx]! * maskVal;
      data[aIdx] = Math.round(prod / 255);
    }
  }
}

/** 校验原始通道载荷是否满足零解码 rawData 透传条件（8-bit RGB 非 PSB 且含显式透明通道）。 */
function isPassthroughRawData(rawData: LayerRawData | undefined, layer: Layer): boolean {
  if (!rawData) return false;
  if (rawData.large || rawData.colorMode !== 3 || rawData.bitsPerChannel !== 8) return false;
  if (layer.mask || layer.realMask) return false;
  const left = layer.left ?? 0;
  const top = layer.top ?? 0;
  const right = layer.right ?? 0;
  const bottom = layer.bottom ?? 0;
  if (right <= left || bottom <= top) return false;

  let hasAlpha = false;
  for (const ch of rawData.channels) {
    if (ch.id < -1 || ch.id > 2) return false;
    if (ch.id === -1) hasAlpha = true;
  }
  return hasAlpha;
}

/** 执行 PSD 导入：校验头、分配稳定 lyid、裁切直通块写入 BlobStore 并构建透传索引。 */
async function runImportJob(job: PsdImportJob): Promise<PsdImportPayload> {
  const file = Bun.file(job.psdPath);
  const exists = await file.exists();
  if (!exists) {
    throw new PsdDocError(`PSD 文件不存在: ${job.psdPath}`, "FILE_NOT_FOUND");
  }

  const bytes = await file.bytes();
  const dims = validatePsdHeader(bytes);
  const psd = readPsd(bytes, {
    useRawData: true,
    useImageData: true,
    skipThumbnail: true,
    skipLinkedFilesData: true,
    totalMemoryLimit: TOTAL_MEMORY_LIMIT,
  });

  const blobStore = new BlobStore(job.blobsDir);
  const rawSources: Record<string, RawSourceRecord> = {};
  const rootChildren = psd.children ?? [];

  if (rootChildren.length === 0) {
    const comp = psd.imageData ?? getCompositeImageData(psd);
    if (!comp || comp.width < 1 || comp.height < 1) {
      throw new PsdDocError("PSD 不包含任何图层或合成像素", "EMPTY_PSD");
    }
    const compRgba = toRgbaBuffer(comp);
    const trimmed = trimAlphaBounds(compRgba, 0, 0);
    if (!trimmed) {
      throw new PsdDocError("PSD 合成为全透明图像且无图层", "EMPTY_PSD");
    }
    const stored = await blobStore.putRgba(trimmed.rgba);
    const bgNode: PsdDocLayerNode = {
      kind: "layer",
      lyid: 1,
      name: "Background",
      hidden: false,
      opacity: 1,
      blendMode: "normal",
      clipping: false,
      left: trimmed.left,
      top: trimmed.top,
      width: trimmed.width,
      height: trimmed.height,
      blobHash: stored.blobHash,
      variantRole: "base",
    };
    const manifest: PsdDocManifest = {
      canvas: { width: dims.width, height: dims.height },
      nextLyid: 2,
      nodes: [bgNode],
    };
    return { manifest, rawSources };
  }

  const { lyidMap, nextLyid } = assignStableLyids(rootChildren);

  const convertNodes = async (items: Layer[]): Promise<PsdDocNode[]> => {
    const result: PsdDocNode[] = [];
    for (const layer of items) {
      const lyid = lyidMap.get(layer)!;
      const name = layer.name ?? `Layer_${lyid}`;
      const hidden = Boolean(layer.hidden);
      const opacity = layer.opacity ?? 1;
      const clipping = Boolean(layer.clipping);

      if (Array.isArray(layer.children)) {
        const rawMode = layer.blendMode ?? "pass through";
        const blendMode = assertValidBlendMode(rawMode);
        const children = await convertNodes(layer.children);
        const groupNode: PsdDocGroupNode = {
          kind: "group",
          lyid,
          name,
          hidden,
          opacity,
          blendMode,
          clipping,
          opened: layer.opened !== false,
          children,
        };
        result.push(groupNode);
        continue;
      }

      const rawMode = layer.blendMode ?? "normal";
      const blendMode = assertValidBlendMode(rawMode);
      const layerLeft = layer.left ?? 0;
      const layerTop = layer.top ?? 0;
      const rawPixel = layer.imageData ?? getLayerImageData(layer);

      if (!rawPixel || rawPixel.width < 1 || rawPixel.height < 1) {
        const emptyNode: PsdDocLayerNode = {
          kind: "layer",
          lyid,
          name,
          hidden,
          opacity,
          blendMode,
          clipping,
          left: layerLeft,
          top: layerTop,
          width: 0,
          height: 0,
          blobHash: "",
        };
        result.push(emptyNode);
        continue;
      }

      const rgba = toRgbaBuffer(rawPixel);
      let hasActiveMask = false;
      if (layer.mask && !layer.mask.disabled) {
        const maskImg = layer.mask.imageData ?? getLayerMaskImageData(layer);
        applyRasterMask(rgba, layerLeft, layerTop, layer.mask, maskImg);
        hasActiveMask = true;
      }
      if (layer.realMask && !layer.realMask.disabled) {
        const realMaskImg = layer.realMask.imageData ?? getLayerRealMaskImageData(layer);
        applyRasterMask(rgba, layerLeft, layerTop, layer.realMask, realMaskImg);
        hasActiveMask = true;
      }

      const trimmed = trimAlphaBounds(rgba, layerLeft, layerTop);
      if (!trimmed) {
        const emptyNode: PsdDocLayerNode = {
          kind: "layer",
          lyid,
          name,
          hidden,
          opacity,
          blendMode,
          clipping,
          left: layerLeft,
          top: layerTop,
          width: 0,
          height: 0,
          blobHash: "",
        };
        result.push(emptyNode);
        continue;
      }

      const stored = await blobStore.putRgba(trimmed.rgba);
      const passthrough = !hasActiveMask && isPassthroughRawData(layer.rawData, layer);
      if (passthrough) {
        rawSources[String(lyid)] = {
          rawSourceLyid: lyid,
          blobHash: stored.blobHash,
          left: trimmed.left,
          top: trimmed.top,
          width: trimmed.width,
          height: trimmed.height,
          rawLeft: layer.left ?? 0,
          rawTop: layer.top ?? 0,
          rawRight: layer.right ?? 0,
          rawBottom: layer.bottom ?? 0,
          canPassthrough: true,
        };
      }

      const layerNode: PsdDocLayerNode = {
        kind: "layer",
        lyid,
        name,
        hidden,
        opacity,
        blendMode,
        clipping,
        left: trimmed.left,
        top: trimmed.top,
        width: trimmed.width,
        height: trimmed.height,
        blobHash: stored.blobHash,
        ...(passthrough ? { rawSourceLyid: lyid } : {}),
      };
      result.push(layerNode);
    }
    return result;
  };

  const nodes = await convertNodes(rootChildren);
  const manifest: PsdDocManifest = {
    canvas: { width: dims.width, height: dims.height },
    nextLyid,
    nodes,
  };
  return { manifest, rawSources };
}

/** 校验未修改像素且坐标一致的图层是否可安全复用原始 PSD 的 rawData 通道流。 */
function canReuseRawLayer(
  node: PsdDocLayerNode,
  rawSources: Record<string, RawSourceRecord> | undefined,
  origLayers: Map<number, Layer>,
): Layer | null {
  if (node.rawSourceLyid === undefined || !rawSources) return null;
  const key = String(node.rawSourceLyid);
  const rec = rawSources[key];
  if (!rec || !rec.canPassthrough) return null;
  if (rec.blobHash !== node.blobHash) return null;
  if (
    rec.left !== node.left ||
    rec.top !== node.top ||
    rec.width !== node.width ||
    rec.height !== node.height
  ) {
    return null;
  }
  const orig = origLayers.get(node.rawSourceLyid);
  if (!orig || !isPassthroughRawData(orig.rawData, orig)) return null;
  return orig;
}

/** 执行 PSD 物化：零解码透传未改图层、编码变更图层、强制刷新 Section 5 合图并原子落盘。 */
async function runMaterializeJob(job: PsdMaterializeJob): Promise<MaterializeResult> {
  const { manifest, blobsDir, outPath, originalPsdPath, rawSources } = job;
  if (manifest.nodes.length === 0) {
    throw new PsdDocError("文档没有任何图层，无法物化为 PSD", "EMPTY_MANIFEST");
  }

  const origLayers = new Map<number, Layer>();
  if (originalPsdPath && rawSources && Object.keys(rawSources).length > 0) {
    const origFile = Bun.file(originalPsdPath);
    const origExists = await origFile.exists();
    if (origExists) {
      const origBytes = await origFile.bytes();
      validatePsdHeader(origBytes);
      const origPsd = readPsd(origBytes, {
        useRawData: true,
        useImageData: true,
        skipCompositeImageData: true,
        skipThumbnail: true,
        skipLinkedFilesData: true,
        totalMemoryLimit: TOTAL_MEMORY_LIMIT,
      });
      const origChildren = origPsd.children ?? [];
      const { lyidMap } = assignStableLyids(origChildren);
      for (const [layer, lyid] of lyidMap.entries()) {
        if (!Array.isArray(layer.children)) {
          origLayers.set(lyid, layer);
        }
      }
    }
  }

  const blobStore = new BlobStore(blobsDir);
  const rgbaCache = new Map<string, RgbaBuffer>();
  const loadBlobCached = async (blobHash: string): Promise<RgbaBuffer> => {
    const cached = rgbaCache.get(blobHash);
    if (cached) return cached;
    const loaded = await blobStore.getRgba(blobHash);
    rgbaCache.set(blobHash, loaded);
    return loaded;
  };

  let passthroughLayers = 0;
  let encodedLayers = 0;

  const buildAgLayers = async (nodes: PsdDocNode[]): Promise<Layer[]> => {
    const out: Layer[] = [];
    for (const node of nodes) {
      if (node.kind === "group") {
        const children = await buildAgLayers(node.children);
        const groupLayer: Layer = {
          id: node.lyid,
          name: node.name,
          hidden: node.hidden,
          opacity: node.opacity,
          blendMode: node.blendMode as BlendMode,
          clipping: node.clipping,
          opened: node.opened !== false,
          children,
        };
        out.push(groupLayer);
        continue;
      }

      if (node.width <= 0 || node.height <= 0 || !node.blobHash) {
        const emptyLayer: Layer = {
          id: node.lyid,
          name: node.name,
          hidden: node.hidden,
          opacity: node.opacity,
          blendMode: node.blendMode as BlendMode,
          clipping: node.clipping,
          left: node.left,
          top: node.top,
          right: node.left,
          bottom: node.top,
        };
        out.push(emptyLayer);
        continue;
      }

      const reuseOrig = canReuseRawLayer(node, rawSources, origLayers);
      if (reuseOrig) {
        passthroughLayers++;
        const rawLayer: Layer = {
          id: node.lyid,
          name: node.name,
          hidden: node.hidden,
          opacity: node.opacity,
          blendMode: node.blendMode as BlendMode,
          clipping: node.clipping,
          left: reuseOrig.left,
          top: reuseOrig.top,
          right: reuseOrig.right,
          bottom: reuseOrig.bottom,
          rawData: reuseOrig.rawData,
        };
        out.push(rawLayer);
        continue;
      }

      encodedLayers++;
      const rgba = await loadBlobCached(node.blobHash);
      const pixelLayer: Layer = {
        id: node.lyid,
        name: node.name,
        hidden: node.hidden,
        opacity: node.opacity,
        blendMode: node.blendMode as BlendMode,
        clipping: node.clipping,
        left: node.left,
        top: node.top,
        right: node.left + node.width,
        bottom: node.top + node.height,
        imageData: rgba,
      };
      out.push(pixelLayer);
    }
    return out;
  };

  const agChildren = await buildAgLayers(manifest.nodes);
  const composite = await compositeDocument(manifest, loadBlobCached);

  const psd: Psd = {
    width: manifest.canvas.width,
    height: manifest.canvas.height,
    bitsPerChannel: 8,
    colorMode: 3,
    children: agChildren,
    imageData: composite,
  };

  const outBuf = writePsdBuffer(psd, { noBackground: true });
  const suffix = crypto.randomUUID();
  const tmpPath = `${outPath}.tmp-${suffix}`;
  try {
    await Bun.write(tmpPath, outBuf);
    await rename(tmpPath, outPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => undefined);
    throw err;
  }

  return {
    outPath,
    bytes: outBuf.byteLength,
    passthroughLayers,
    encodedLayers,
  };
}

const scope = globalThis as unknown as {
  onmessage?: (event: MessageEvent<PsdDocWorkerJob>) => void;
  postMessage?: (value: PsdDocWorkerReply) => void;
};

/** 仅在独立 Worker 线程内挂载消息处理，避免主线程直接导入工具函数时误注册全局监听器。 */
if (!Bun.isMainThread && typeof scope.postMessage === "function") {
  scope.onmessage = async (event: MessageEvent<PsdDocWorkerJob>) => {
    const job = event.data;
    try {
      if (job.op === "import") {
        const importResult = await runImportJob(job);
        scope.postMessage!({ ok: true, importResult });
      } else {
        const materializeResult = await runMaterializeJob(job);
        scope.postMessage!({ ok: true, materializeResult });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const code = err instanceof PsdDocError ? err.code : "PSD_WORKER_ERROR";
      scope.postMessage!({ ok: false, error: msg, code });
    }
  };
}
