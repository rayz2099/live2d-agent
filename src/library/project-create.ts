import { copyFile, mkdir, rm } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { pngToRgbaBuffer } from "../decompose";
import { applyPsdManifestOffline, syncPsdToLive2dEditor } from "../live2d-editor/psd-sync";
import { importFromCmo3OrPsd } from "../live2d-editor/native-cubism-compiler";
import { encodePngRgba, PsdDocStore } from "../psd-doc";
import type { RigStrategyId } from "../rig-strategy";
import type { SessionService } from "../session/service";
import type { InputKind, ModelRef, ProjectEngine, SessionMeta } from "../session/store";
import { applyManifestToSnapshotOffline, syncPsdToEditor } from "../spine-editor/psd-sync";
import { AssetLibrary, LibraryError } from "./index";

export type { ProjectEngine };

export interface CreateProjectFromAssetParams {
  assetId: string;
  mode: "input" | "copy";
  name?: string;
  engine?: ProjectEngine;
  rigStrategy?: RigStrategyId;
  owner?: string;
  libraryOwner?: string;
  modelRef?: ModelRef;
}

/** 创建空白 Live2D 交互式编辑工程，供画师直接从零开始搭建层级与参数。 */
export async function createLive2dEditorEmptyProject(
  sessions: SessionService,
  opts: {
    name?: string;
    rigStrategy?: RigStrategyId;
    owner?: string;
    modelRef?: ModelRef;
  },
): Promise<SessionMeta> {
  const displayName = opts.name?.trim() || "新建 Live2D 工程";
  const seedBlob = new Blob([JSON.stringify({ format: "live2d-editor", version: 1, empty: true })], {
    type: "application/json",
  });
  const createOpts = {
    engine: "live2d-editor" as const,
    ...(opts.owner !== undefined ? { owner: opts.owner } : {}),
    ...(opts.modelRef !== undefined ? { modelRef: opts.modelRef } : {}),
  };
  const meta = await sessions.create(displayName, seedBlob, "empty.live2d-editor", "live2d-editor", opts.rigStrategy, createOpts);
  const root = sessions.store.paths(meta.id).root;
  try {
    await sessions.live2dEditorStore.initializeEmpty(meta.id);
    return meta;
  } catch (err) {
    await rm(root, { recursive: true, force: true });
    throw err;
  }
}

/** 从散图列表初始化 Live2D 交互式编辑工程。 */
export async function createLive2dEditorFromImages(
  sessions: SessionService,
  opts: {
    name?: string;
    images: Array<{ name: string; bytes: Uint8Array }>;
    rigStrategy?: RigStrategyId;
    owner?: string;
    modelRef?: ModelRef;
  },
): Promise<SessionMeta> {
  if (opts.images.length === 0) {
    throw new ProjectUploadError("至少需要上传一张图片以创建 Live2D 工程");
  }
  const firstStem = opts.images[0]!.name.replace(/\.(png|jpe?g|webp|gif)$/i, "").trim() || "live2d";
  const displayName = opts.name?.trim() || firstStem;
  const seedBlob = new Blob([JSON.stringify({ format: "live2d-editor", version: 1, images: opts.images.length })], {
    type: "application/json",
  });
  const createOpts = {
    engine: "live2d-editor" as const,
    ...(opts.owner !== undefined ? { owner: opts.owner } : {}),
    ...(opts.modelRef !== undefined ? { modelRef: opts.modelRef } : {}),
  };
  const meta = await sessions.create(
    displayName,
    seedBlob,
    `${firstStem}.live2d-editor`,
    "live2d-editor",
    opts.rigStrategy,
    createOpts,
  );
  const root = sessions.store.paths(meta.id).root;
  try {
    await sessions.live2dEditorStore.initializeFromImages(meta.id, opts.images);
    return meta;
  } catch (err) {
    await rm(root, { recursive: true, force: true });
    throw err;
  }
}

/** 从分层 PSD 初始化 Live2D 交互式编辑工程，提取稳定 lyid 图层写入独立 images/。 */
async function createLive2dEditorFromPsd(
  sessions: SessionService,
  opts: {
    name: string;
    fileName: string;
    bytes: Uint8Array;
    rigStrategy?: RigStrategyId;
    createOpts?: { owner?: string; modelRef?: ModelRef };
  },
): Promise<SessionMeta> {
  const blob = new Blob([new Uint8Array(opts.bytes)]);
  const meta = await sessions.create(opts.name, blob, opts.fileName, "psd", opts.rigStrategy, {
    ...opts.createOpts,
    engine: "live2d-editor",
  });
  const root = sessions.store.paths(meta.id).root;
  try {
    const docStore = new PsdDocStore(root);
    await docStore.initFromPsd(sessions.store.inputPath(meta));
    const manifest = await syncPsdToLive2dEditor(meta.id, sessions.store, sessions.live2dEditorStore);
    const snapshot = applyPsdManifestOffline(null, manifest);
    await sessions.live2dEditorStore.saveSnapshot(meta.id, snapshot);
    return meta;
  } catch (err) {
    await rm(root, { recursive: true, force: true });
    throw err;
  }
}

/** 从 .cmo3 工程通过纯 TS 编解码器解包导入 Live2D 交互式编辑工程。 */
async function createLive2dEditorFromCmo3(
  sessions: SessionService,
  opts: {
    name: string;
    fileName: string;
    bytes: Uint8Array;
    rigStrategy?: RigStrategyId;
    createOpts?: { owner?: string; modelRef?: ModelRef };
  },
): Promise<SessionMeta> {
  const blob = new Blob([new Uint8Array(opts.bytes)]);
  const meta = await sessions.create(opts.name, blob, opts.fileName, "cmo3", opts.rigStrategy, {
    ...opts.createOpts,
    engine: "live2d-editor",
  });
  const root = sessions.store.paths(meta.id).root;
  try {
    const ePaths = sessions.live2dEditorStore.paths(meta.id);
    const importDir = join(ePaths.root, "imported");
    const inputPath = sessions.store.inputPath(meta);
    const imported = await importFromCmo3OrPsd(inputPath, importDir);
    await mkdir(ePaths.images, { recursive: true });
    const assetMap: Record<string, { assetId: string; filename: string; width: number; height: number }> = {};
    for (const fname of imported.imageFiles) {
      await copyFile(join(imported.imagesDir, fname), join(ePaths.images, fname));
      const stem = fname.replace(/\.png$/i, "");
      assetMap[stem] = { assetId: stem, filename: fname, width: 1, height: 1 };
    }
    const snap = await sessions.live2dEditorStore.initializeEmpty(meta.id);
    snap.assetMap = assetMap;
    await sessions.live2dEditorStore.saveSnapshot(meta.id, snap);
    return meta;
  } catch (err) {
    await rm(root, { recursive: true, force: true });
    throw err;
  }
}

/** 从分层 PSD 初始化交互式骨骼编辑器工程（初始化 PsdDocStore、提取 PNG 资产并落盘 project.json）。 */
async function createSpineEditorProjectFromPsd(
  sessions: SessionService,
  opts: {
    name: string;
    fileName: string;
    bytes: ArrayBuffer;
    rigStrategy?: RigStrategyId;
    createOpts?: { owner?: string; modelRef?: ModelRef };
  },
): Promise<SessionMeta> {
  const psdBlob = new Blob([opts.bytes], { type: "application/octet-stream" });
  const meta = await sessions.create(opts.name, psdBlob, opts.fileName, "psd", opts.rigStrategy, {
    ...opts.createOpts,
    engine: "spine-editor",
  });
  const root = sessions.store.paths(meta.id).root;
  try {
    const inputPsdPath = sessions.store.inputPath(meta);
    const docStore = new PsdDocStore(root);
    await docStore.initFromPsd(inputPsdPath);
    const manifest = await syncPsdToEditor(meta.id, sessions.store, sessions.spineEditorStore);
    const snapshot = applyManifestToSnapshotOffline(null, meta.name, manifest);
    await sessions.spineEditorStore.saveSnapshot(meta.id, snapshot);
  } catch (err) {
    await rm(root, { recursive: true, force: true });
    throw err;
  }
  return meta;
}

/** 创建空白交互式骨骼编辑器工程。 */
export async function createEmptySpineEditorProject(
  sessions: SessionService,
  opts: {
    name?: string;
    rigStrategy?: RigStrategyId;
    owner?: string;
    modelRef?: ModelRef;
  } = {},
): Promise<SessionMeta> {
  const displayName = opts.name?.trim() || "未命名骨骼工程";
  const seedBlob = new Blob([JSON.stringify({ format: "spine-editor", version: 1, empty: true })], {
    type: "application/json",
  });
  const meta = await sessions.create(displayName, seedBlob, "empty.spine-editor", "spine-editor", opts.rigStrategy, {
    ...(opts.owner !== undefined ? { owner: opts.owner } : {}),
    ...(opts.modelRef !== undefined ? { modelRef: opts.modelRef } : {}),
    engine: "spine-editor",
  });
  const root = sessions.store.paths(meta.id).root;
  try {
    await sessions.spineEditorStore.initializeEmpty(meta.id, displayName);
  } catch (err) {
    await rm(root, { recursive: true, force: true });
    throw err;
  }
  return meta;
}

/** 从多张散图（PNG/JPG/WebP）初始化交互式骨骼编辑器工程。 */
export async function createSpineEditorProjectFromImages(
  sessions: SessionService,
  opts: {
    files: Array<{ file: Blob; fileName: string }>;
    name?: string;
    rigStrategy?: RigStrategyId;
    owner?: string;
    modelRef?: ModelRef;
  },
): Promise<SessionMeta> {
  if (opts.files.length === 0) {
    throw new ProjectUploadError("散图建项至少需要提供 1 张图片文件");
  }
  const decoded: Array<{ name: string; bytes: Uint8Array }> = [];
  for (const item of opts.files) {
    const raw = new Uint8Array(await item.file.arrayBuffer());
    decoded.push({ name: item.fileName, bytes: raw });
  }
  const firstStem = opts.files[0]!.fileName.replace(/\.(png|jpe?g|webp|gif)$/i, "").trim() || "artwork";
  const displayName = opts.name?.trim() || firstStem;
  const manifestSeed = new Blob([JSON.stringify({ files: opts.files.map((f) => f.fileName) })], {
    type: "application/json",
  });
  const meta = await sessions.create(
    displayName,
    manifestSeed,
    `${firstStem}.spine-editor`,
    "spine-editor",
    opts.rigStrategy,
    {
      ...(opts.owner !== undefined ? { owner: opts.owner } : {}),
      ...(opts.modelRef !== undefined ? { modelRef: opts.modelRef } : {}),
      engine: "spine-editor",
    },
  );
  const root = sessions.store.paths(meta.id).root;
  try {
    await sessions.spineEditorStore.initializeFromImages(meta.id, displayName, decoded);
  } catch (err) {
    await rm(root, { recursive: true, force: true });
    throw err;
  }
  return meta;
}

/**
 * 从素材库/示例条目创建新建模工程，供工作台 HTTP 路由与 MCP 网关共享：
 * - mode="input"：从 PSD 原画新建 live2d-editor 或 spine-editor 工程；
 * - mode="copy"：复制可编辑的 Live2D 源工程（.cmo3）。
 */
export async function createProjectFromAsset(
  deps: { library: AssetLibrary; sessions: SessionService },
  params: CreateProjectFromAssetParams,
): Promise<SessionMeta> {
  const { library, sessions } = deps;
  const asset = await library.get(params.assetId, params.libraryOwner);
  const name = params.name?.trim() || asset.name;
  const createOpts =
    params.owner !== undefined || params.modelRef !== undefined
      ? {
          ...(params.owner !== undefined ? { owner: params.owner } : {}),
          ...(params.modelRef !== undefined ? { modelRef: params.modelRef } : {}),
        }
      : undefined;

  if (params.mode === "input") {
    if (asset.kind !== "psd") {
      throw new LibraryError("从素材新建需要先选择 PSD");
    }
    const engine: ProjectEngine = params.engine ?? "live2d-editor";
    const input = await library.sourcePath(asset.id, params.libraryOwner);
    const fileName = basename(input);

    if (engine === "spine-editor") {
      const bytes = await Bun.file(input).arrayBuffer();
      return createSpineEditorProjectFromPsd(sessions, {
        name,
        fileName,
        bytes,
        rigStrategy: params.rigStrategy,
        createOpts,
      });
    }

    const bytes = await Bun.file(input).bytes();
    return createLive2dEditorFromPsd(sessions, {
      name,
      fileName,
      bytes,
      rigStrategy: params.rigStrategy,
      createOpts,
    });
  }

  if (params.mode === "copy") {
    if (params.engine === "spine-editor") {
      throw new LibraryError("复制可编辑工程仅支持 live2d-editor (.cmo3)");
    }
    const input = await library.editablePath(asset.id, params.libraryOwner);
    const ext = extname(input).slice(1).toLowerCase();
    if (ext !== "cmo3") {
      throw new LibraryError("该资源没有支持的 .cmo3 可编辑源工程");
    }
    const bytes = await Bun.file(input).bytes();
    return createLive2dEditorFromCmo3(sessions, {
      name,
      fileName: basename(input),
      bytes,
      rigStrategy: params.rigStrategy,
      createOpts,
    });
  }

  throw new LibraryError("请选择从素材新建或复制工程");
}

/** 标识客户端上传文件建项时的参数或格式错误，便于 HTTP 与 MCP 统一映射为 400 / InvalidParams。 */
export class ProjectUploadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProjectUploadError";
  }
}

export interface CreateProjectFromUploadParams {
  file: Blob;
  fileName: string;
  name?: string;
  engine?: ProjectEngine;
  rigStrategy?: RigStrategyId;
  owner?: string;
  modelRef?: ModelRef;
}

/** 按扩展名识别可建项输入源，避免在后端静默降级为 PSD。 */
function detectInputKind(fileName: string): InputKind | undefined {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".psd")) return "psd";
  if (lower.endsWith(".cmo3")) return "cmo3";
  return undefined;
}

/** 判断上传文件是否为平面原画图片，以便自动封装为规范单层编辑态 PSD 进入拆图流水线。 */
function isFlatImageName(fileName: string): boolean {
  return /\.(png|jpe?g|webp)$/i.test(fileName);
}

/** 统一校验上传文件名是否属于受支持的工程或平面原画格式，用于前置拦截非媒体文件读取。 */
export function isSupportedUploadFileName(fileName: string): boolean {
  return isFlatImageName(fileName) || detectInputKind(fileName) !== undefined;
}

/**
 * 从直接上传的 PNG/JPG/WebP 或 PSD/CMO3 文件创建双编辑器工程，
 * 供 HTTP 上传接口与 MCP 网关共用，保证平面图自动封包与工程初始化行为一致。
 */
export async function createProjectFromUpload(
  sessions: SessionService,
  params: CreateProjectFromUploadParams,
): Promise<SessionMeta> {
  const fileName = params.fileName.trim();
  const engine: ProjectEngine = params.engine ?? "live2d-editor";
  const name = params.name?.trim() ?? "";
  const createOpts =
    params.owner !== undefined || params.modelRef !== undefined
      ? {
          ...(params.owner !== undefined ? { owner: params.owner } : {}),
          ...(params.modelRef !== undefined ? { modelRef: params.modelRef } : {}),
        }
      : undefined;

  if (isFlatImageName(fileName)) {
    const rawBytes = new Uint8Array(await params.file.arrayBuffer());
    let canonicalPng: Uint8Array;
    try {
      const rgba = await pngToRgbaBuffer(rawBytes);
      canonicalPng = encodePngRgba(rgba);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new ProjectUploadError(`无法解码上传图片 "${fileName}": ${detail}`);
    }
    const stem = fileName.replace(/\.(png|jpe?g|webp)$/i, "").trim() || "artwork";
    const displayName = name || stem;

    if (engine === "spine-editor") {
      const meta = await sessions.create(displayName, new Blob([]), `${stem}.psd`, "psd", params.rigStrategy, {
        ...createOpts,
        engine: "spine-editor",
      });
      const root = sessions.store.paths(meta.id).root;
      try {
        const decomposeDir = join(root, "decompose");
        await mkdir(decomposeDir, { recursive: true });
        const origPngPath = join(decomposeDir, "original.png");
        await Bun.write(origPngPath, canonicalPng);
        const docStore = new PsdDocStore(root);
        await docStore.initFromPng(origPngPath, stem);
        meta.psdBytes = canonicalPng.byteLength;
        await sessions.store.save(meta);
        const manifest = await syncPsdToEditor(meta.id, sessions.store, sessions.spineEditorStore);
        const snapshot = applyManifestToSnapshotOffline(null, meta.name, manifest);
        await sessions.spineEditorStore.saveSnapshot(meta.id, snapshot);
      } catch (err) {
        await rm(root, { recursive: true, force: true });
        throw err;
      }
      return meta;
    }

    const meta = await sessions.create(displayName, new Blob([]), `${stem}.psd`, "psd", params.rigStrategy, {
      ...createOpts,
      engine: "live2d-editor",
    });
    const root = sessions.store.paths(meta.id).root;
    try {
      const decomposeDir = join(root, "decompose");
      await mkdir(decomposeDir, { recursive: true });
      const origPngPath = join(decomposeDir, "original.png");
      await Bun.write(origPngPath, canonicalPng);
      const docStore = new PsdDocStore(root);
      await docStore.initFromPng(origPngPath, stem);
      meta.psdBytes = canonicalPng.byteLength;
      await sessions.store.save(meta);
      const manifest = await syncPsdToLive2dEditor(meta.id, sessions.store, sessions.live2dEditorStore);
      const snapshot = applyPsdManifestOffline(null, manifest);
      await sessions.live2dEditorStore.saveSnapshot(meta.id, snapshot);
      if (typeof sessions.getDecomposeService === "function") {
        const decomposeSvc = await sessions.getDecomposeService(meta.id);
        await decomposeSvc.init();
      }
      return meta;
    } catch (err) {
      await rm(root, { recursive: true, force: true });
      throw err;
    }
  }

  const kind = detectInputKind(fileName);
  if (!kind) {
    throw new ProjectUploadError("只接受 .psd、.cmo3 或 .png/.jpg/.webp 文件");
  }
  const defaultName = fileName.replace(/\.(psd|cmo3)$/i, "");
  if (engine === "spine-editor") {
    if (kind !== "psd") {
      throw new ProjectUploadError("骨骼编辑器工程仅支持上传平面图、散图或分层 .psd 文件");
    }
    const bytes = await params.file.arrayBuffer();
    return createSpineEditorProjectFromPsd(sessions, {
      name: name || defaultName,
      fileName,
      bytes,
      rigStrategy: params.rigStrategy,
      createOpts,
    });
  }
  const bytes = new Uint8Array(await params.file.arrayBuffer());
  if (kind === "psd") {
    return createLive2dEditorFromPsd(sessions, {
      name: name || defaultName,
      fileName,
      bytes,
      rigStrategy: params.rigStrategy,
      createOpts,
    });
  }
  return createLive2dEditorFromCmo3(sessions, {
    name: name || defaultName,
    fileName,
    bytes,
    rigStrategy: params.rigStrategy,
    createOpts,
  });
}
