import { mkdir, readdir, realpath, rename, stat, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { pngToRgbaBuffer } from "../decompose/rgba-utils";
import { encodePngRgba } from "../psd-doc/png-codec";
import type { SessionMeta, SessionStore } from "../session/store";
import {
  LIVE2D_EDITOR_ENGINE,
  Live2dEditorError,
  type CubismRuntimeTarget,
  type L2dCheckpointMeta,
  type Live2dAssetEntry,
  type Live2dProjectSnapshot,
} from "./types";

const PNG_SIG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const SAFE_ASSET_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const SAFE_REV_ID_RE = /^rev-(\d{4,})$/;
const DEFAULT_CANVAS_SIZE = 2048;

export interface Live2dEditorPaths {
  root: string;
  project: string;
  images: string;
  checkpoints: string;
  exports: string;
  sourcePsd: string;
}

export interface SavedL2dImageInfo {
  assetId: string;
  filename: string;
  width: number;
  height: number;
  bytes: number;
  imageUrl: string;
}

/** 构造与 packages/live2d-editor/src/core/model.ts 对齐的空 Live2D 工程对象。 */
export function createEmptyLive2dProject(width = DEFAULT_CANVAS_SIZE, height = DEFAULT_CANVAS_SIZE): Record<string, unknown> {
  return {
    canvas: {
      width,
      height,
      originX: width / 2,
      originY: height / 2,
      pixelsPerUnit: null,
    },
    parameters: [],
    parameterLinks: [],
    parameterTree: [],
    parameterRoles: [],
    parts: [],
    rootChildren: [],
    rootPart: null,
    deformers: [],
    meshes: [],
    glues: [],
    renderRoot: {
      kind: "group",
      part: null,
      drawOrder: 500,
      children: [],
      channels: {},
      composite: null,
    },
    textures: {
      pages: [],
      bindings: {},
      tilePages: [],
      tiles: [],
      uvsAddressPages: true,
      alphaThreshold: 1,
      extrude: 2,
      tileArt: [],
    },
    physics: { groups: [], fps: null },
    clips: [],
    restPose: {},
    authoring: {
      runtime: "Cubism53",
      rendersFromSourceLayers: false,
      sources: [],
      paths: [],
      vertexGroups: [],
    },
    advanced: {
      virtualBones: [],
      simulations: [],
      colliders: [],
      expressions: [],
      hitAreas: [],
      pose: null,
    },
    hitAreas: [],
    annotations: [],
    assets: [],
  };
}

/** 通过临时文件 + 原子 rename 写盘，避免并发或异常退出留下截断的 JSON/PNG。 */
async function writeFileAtomic(targetPath: string, content: string | Uint8Array): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${crypto.randomUUID()}`;
  try {
    await Bun.write(tmpPath, content);
    await rename(tmpPath, targetPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

/** 校验 PNG 魔数并解析 IHDR 块像素宽高。 */
export function parsePngDimensions(bytes: Uint8Array): { width: number; height: number } {
  if (bytes.byteLength < 24) {
    throw new Live2dEditorError("PNG 文件内容过短或已损坏", 400, "INVALID_PNG");
  }
  for (let i = 0; i < PNG_SIG.length; i++) {
    if (bytes[i] !== PNG_SIG[i]) {
      throw new Live2dEditorError("仅支持有效的 PNG 图片格式", 400, "INVALID_PNG");
    }
  }
  const ihdr = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
  if (ihdr !== "IHDR") {
    throw new Live2dEditorError("PNG 缺少有效的 IHDR 头部", 400, "INVALID_PNG");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (width < 1 || height < 1 || width > 16384 || height > 16384) {
    throw new Live2dEditorError(`PNG 尺寸超出允许范围: ${width}x${height}`, 400, "INVALID_PNG");
  }
  return { width, height };
}

/** 规范化并校验资产 ID，严格阻断目录穿越与非法字符。 */
export function normalizeSafeAssetId(rawId: string): string {
  const trimmed = rawId.trim();
  const stripped = trimmed.toLowerCase().endsWith(".png") ? trimmed.slice(0, -4) : trimmed;
  if (
    !stripped ||
    stripped.includes("..") ||
    stripped.includes("/") ||
    stripped.includes("\\") ||
    stripped.includes("\0") ||
    !SAFE_ASSET_ID_RE.test(stripped)
  ) {
    throw new Live2dEditorError(`非法的图片资产 ID: "${rawId}"`, 400, "INVALID_ASSET_ID");
  }
  return stripped;
}

/** 校验 Live2D 快照顶层结构，杜绝畸形 JSON 污染磁盘。 */
export function assertValidLive2dSnapshot(raw: unknown): Live2dProjectSnapshot {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Live2dEditorError("工程快照必须是 JSON 对象", 400, "INVALID_SNAPSHOT");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.format !== "live2d-editor") {
    throw new Live2dEditorError("工程快照 format 必须为 live2d-editor", 400, "INVALID_SNAPSHOT");
  }
  if (obj.version !== 1) {
    throw new Live2dEditorError("工程快照 version 必须为 1", 400, "INVALID_SNAPSHOT");
  }
  if (obj.runtimeTarget !== "Cubism53" && obj.runtimeTarget !== "Cubism50") {
    throw new Live2dEditorError("工程快照 runtimeTarget 仅支持 Cubism53 或 Cubism50", 400, "INVALID_SNAPSHOT");
  }
  const project = obj.project;
  if (!project || typeof project !== "object" || Array.isArray(project)) {
    throw new Live2dEditorError("工程快照缺少有效的 project 对象", 400, "INVALID_SNAPSHOT");
  }
  const projObj = project as Record<string, unknown>;
  if (!projObj.canvas || typeof projObj.canvas !== "object") {
    throw new Live2dEditorError("工程快照 project.canvas 缺失或非法", 400, "INVALID_SNAPSHOT");
  }
  if (!obj.assetMap || typeof obj.assetMap !== "object" || Array.isArray(obj.assetMap)) {
    throw new Live2dEditorError("工程快照缺少有效的 assetMap 对象", 400, "INVALID_SNAPSHOT");
  }
  return obj as unknown as Live2dProjectSnapshot;
}

function countArray(obj: Record<string, unknown>, key: string): number {
  const val = obj[key];
  return Array.isArray(val) ? val.length : 0;
}

function buildCheckpointMeta(revId: string, label: string, saved: Live2dProjectSnapshot, createdAt: string): L2dCheckpointMeta {
  const proj = saved.project;
  return {
    revId,
    label,
    createdAt,
    updatedAt: saved.updatedAt,
    ...(saved.psdRevision ? { psdRevision: saved.psdRevision } : {}),
    partCount: countArray(proj, "parts"),
    deformerCount: countArray(proj, "deformers"),
    meshCount: countArray(proj, "meshes"),
    parameterCount: countArray(proj, "parameters"),
    clipCount: countArray(proj, "clips"),
  };
}

/**
 * 交互式 Live2D 编辑器磁盘仓储（<sessionRoot>/live2d-editor/）：
 * 统一管理可读 project.json、独立 images/*.png 贴图、不可变 checkpoints/ 与导出包目录。
 */
export class Live2dEditorStore {
  private readonly locks = new Map<string, Promise<void>>();

  constructor(private readonly sessions: SessionStore) {}

  paths(id: string): Live2dEditorPaths {
    const sessionRoot = this.sessions.paths(id).root;
    const root = join(sessionRoot, "live2d-editor");
    return {
      root,
      project: join(root, "project.json"),
      images: join(root, "images"),
      checkpoints: join(root, "checkpoints"),
      exports: join(root, "exports"),
      sourcePsd: join(root, "source.psd"),
    };
  }

  private async withProjectLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(id) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolveLock) => {
      release = resolveLock;
    });
    const tail = prev.then(() => gate);
    this.locks.set(id, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(id) === tail) {
        this.locks.delete(id);
      }
    }
  }

  async assertEngine(id: string): Promise<SessionMeta> {
    const meta = await this.sessions.get(id);
    if (meta.engine !== LIVE2D_EDITOR_ENGINE) {
      const msg = `工程 ${id} 不是 live2d-editor 引擎（当前为 ${meta.engine ?? "live2d"}）`;
      throw new Live2dEditorError(msg, 409, "WRONG_ENGINE");
    }
    return meta;
  }

  async exists(id: string): Promise<boolean> {
    return await Bun.file(this.paths(id).project).exists();
  }

  /** 判断当前工程是否存在可供非破坏同步的 PSD 或原画拆图来源。 */
  async hasPsdSyncSource(id: string): Promise<boolean> {
    const meta = await this.assertEngine(id);
    const sPaths = this.sessions.paths(id);
    const ePaths = this.paths(id);
    if (await Bun.file(join(sPaths.root, "psd-doc", "head.json")).exists()) return true;
    if (await Bun.file(ePaths.sourcePsd).exists()) return true;
    if ((meta.inputKind ?? "psd") === "psd" && (await Bun.file(this.sessions.inputPath(meta)).exists())) return true;
    if (await Bun.file(join(sPaths.root, "decompose", "original.png")).exists()) return true;
    return false;
  }

  /** 初始化空 Live2D 工程快照并创建标准子目录。 */
  async initializeEmpty(
    id: string,
    opts?: { width?: number; height?: number; runtimeTarget?: CubismRuntimeTarget },
  ): Promise<Live2dProjectSnapshot> {
    await this.assertEngine(id);
    return this.withProjectLock(id, async () => {
      const p = this.paths(id);
      await mkdir(p.images, { recursive: true });
      await mkdir(p.checkpoints, { recursive: true });
      await mkdir(p.exports, { recursive: true });
      const runtimeTarget: CubismRuntimeTarget = opts?.runtimeTarget ?? "Cubism53";
      const project = createEmptyLive2dProject(opts?.width, opts?.height);
      (project.authoring as Record<string, unknown>).runtime = runtimeTarget;
      const snapshot: Live2dProjectSnapshot = {
        format: "live2d-editor",
        version: 1,
        runtimeTarget,
        project,
        assetMap: {},
        updatedAt: new Date().toISOString(),
      };
      await writeFileAtomic(p.project, JSON.stringify(snapshot, null, 2));
      return snapshot;
    });
  }

  /** 从散图列表初始化 Live2D 工程：写入 images/<assetId>.png 并登记至 project.assets 与 assetMap。 */
  async initializeFromImages(
    id: string,
    inputs: Array<{ name: string; bytes: Uint8Array }>,
    opts?: { runtimeTarget?: CubismRuntimeTarget },
  ): Promise<Live2dProjectSnapshot> {
    await this.assertEngine(id);
    return this.withProjectLock(id, async () => {
      const p = this.paths(id);
      await mkdir(p.images, { recursive: true });
      await mkdir(p.checkpoints, { recursive: true });
      await mkdir(p.exports, { recursive: true });

      let maxW = 512;
      let maxH = 512;
      const assetMap: Record<string, Live2dAssetEntry> = {};
      const assets: Live2dAssetEntry[] = [];
      const usedNames = new Set<string>();

      for (let i = 0; i < inputs.length; i++) {
        const item = inputs[i]!;
        const rgba = await pngToRgbaBuffer(item.bytes);
        const pngBytes = encodePngRgba(rgba);
        const stem = item.name.replace(/\.(png|jpe?g|webp|gif)$/i, "").trim() || `layer_${i + 1}`;
        let uniqueName = stem;
        let suffix = 2;
        while (usedNames.has(uniqueName)) {
          uniqueName = `${stem}_${suffix++}`;
        }
        usedNames.add(uniqueName);
        if (rgba.width > maxW) maxW = rgba.width;
        if (rgba.height > maxH) maxH = rgba.height;

        const assetId = `img_${i + 1}_${crypto.randomUUID().slice(0, 8)}`;
        const filename = `${assetId}.png`;
        await writeFileAtomic(join(p.images, filename), pngBytes);

        const entry: Live2dAssetEntry = {
          assetId,
          filename,
          width: rgba.width,
          height: rgba.height,
          left: 0,
          top: 0,
        };
        assetMap[uniqueName] = entry;
        assets.push(entry);
      }

      const runtimeTarget: CubismRuntimeTarget = opts?.runtimeTarget ?? "Cubism53";
      const project = createEmptyLive2dProject(maxW, maxH);
      project.assets = assets;
      (project.authoring as Record<string, unknown>).runtime = runtimeTarget;

      const snapshot: Live2dProjectSnapshot = {
        format: "live2d-editor",
        version: 1,
        runtimeTarget,
        project,
        assetMap,
        updatedAt: new Date().toISOString(),
      };
      await writeFileAtomic(p.project, JSON.stringify(snapshot, null, 2));
      return snapshot;
    });
  }

  /** 读取当前持久化快照；未初始化时显式返回 404。 */
  async readSnapshot(id: string): Promise<Live2dProjectSnapshot> {
    await this.assertEngine(id);
    const file = Bun.file(this.paths(id).project);
    if (!(await file.exists())) {
      throw new Live2dEditorError(`Live2D 工程快照尚未初始化: ${id}`, 404, "SNAPSHOT_NOT_FOUND");
    }
    const parsed = await file.json();
    return assertValidLive2dSnapshot(parsed);
  }

  /** 确保快照存在；不存在时创建空工程快照以便工作台直接打开。 */
  async ensureSnapshot(id: string): Promise<Live2dProjectSnapshot> {
    await this.assertEngine(id);
    if (await this.exists(id)) {
      return this.readSnapshot(id);
    }
    return this.initializeEmpty(id);
  }

  /** 原子保存工程快照，按需追加不可变检查点。 */
  async saveSnapshot(
    id: string,
    rawSnapshot: Live2dProjectSnapshot,
    opts?: { createCheckpoint?: { label: string } },
  ): Promise<{ snapshot: Live2dProjectSnapshot; checkpoint?: L2dCheckpointMeta }> {
    await this.assertEngine(id);
    const validated = assertValidLive2dSnapshot(rawSnapshot);
    return this.withProjectLock(id, async () => {
      const p = this.paths(id);
      await mkdir(p.images, { recursive: true });
      await mkdir(p.checkpoints, { recursive: true });

      const now = new Date().toISOString();
      const saved: Live2dProjectSnapshot = { ...validated, updatedAt: now };
      // 大工程 pretty-print 会膨胀 3 倍磁盘与解析耗时；meta.json 保留缩进方便人工查看。
      const serialized = JSON.stringify(saved);
      await writeFileAtomic(p.project, serialized);

      let checkpoint: L2dCheckpointMeta | undefined;
      const cpLabel = opts?.createCheckpoint?.label?.trim();
      if (cpLabel) {
        const revId = await this.allocateNextCheckpointId(p.checkpoints);
        const cpDir = join(p.checkpoints, revId);
        await mkdir(cpDir, { recursive: true });
        checkpoint = buildCheckpointMeta(revId, cpLabel, saved, now);
        await writeFileAtomic(join(cpDir, "project.json"), serialized);
        await writeFileAtomic(join(cpDir, "meta.json"), JSON.stringify(checkpoint, null, 2));
      }

      return { snapshot: saved, ...(checkpoint ? { checkpoint } : {}) };
    });
  }

  private async allocateNextCheckpointId(checkpointsDir: string): Promise<string> {
    let maxSeq = 0;
    try {
      const entries = await readdir(checkpointsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const m = SAFE_REV_ID_RE.exec(entry.name);
        if (!m) continue;
        const seq = Number(m[1]);
        if (Number.isInteger(seq) && seq > maxSeq) maxSeq = seq;
      }
    } catch {
      maxSeq = 0;
    }
    return `rev-${String(maxSeq + 1).padStart(4, "0")}`;
  }

  /** 列出全部检查点摘要，按 revId 倒序返回。 */
  async listCheckpoints(id: string): Promise<L2dCheckpointMeta[]> {
    await this.assertEngine(id);
    const cpDir = this.paths(id).checkpoints;
    let entries: import("node:fs").Dirent[];
    try {
      entries = await readdir(cpDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    const list: L2dCheckpointMeta[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !SAFE_REV_ID_RE.test(entry.name)) continue;
      const metaFile = Bun.file(join(cpDir, entry.name, "meta.json"));
      if (await metaFile.exists()) {
        const parsed = (await metaFile.json()) as L2dCheckpointMeta;
        list.push(parsed);
        continue;
      }
      const projPath = join(cpDir, entry.name, "project.json");
      const projFile = Bun.file(projPath);
      if (await projFile.exists()) {
        const snap = assertValidLive2dSnapshot(await projFile.json());
        const st = await stat(projPath);
        list.push(buildCheckpointMeta(entry.name, entry.name, snap, st.mtime.toISOString()));
      }
    }
    return list.sort((a, b) => b.revId.localeCompare(a.revId));
  }

  /** 读取指定不可变检查点快照。 */
  async readCheckpoint(id: string, revId: string): Promise<Live2dProjectSnapshot> {
    await this.assertEngine(id);
    const trimmed = revId.trim();
    if (!SAFE_REV_ID_RE.test(trimmed)) {
      throw new Live2dEditorError(`非法检查点 ID: "${revId}"`, 400, "INVALID_REV_ID");
    }
    const file = Bun.file(join(this.paths(id).checkpoints, trimmed, "project.json"));
    if (!(await file.exists())) {
      throw new Live2dEditorError(`检查点不存在: ${trimmed}`, 404, "CHECKPOINT_NOT_FOUND");
    }
    return assertValidLive2dSnapshot(await file.json());
  }

  /** 恢复指定检查点为当前工程，并在覆盖前留存新的恢复记录检查点避免误操作不可逆。 */
  async restoreCheckpoint(
    id: string,
    revId: string,
  ): Promise<{ snapshot: Live2dProjectSnapshot; checkpoint?: L2dCheckpointMeta }> {
    const target = await this.readCheckpoint(id, revId);
    return this.saveSnapshot(id, target, { createCheckpoint: { label: `恢复至 ${revId}` } });
  }

  /** 校验并原子写入单张 PNG 贴图至 images/<assetId>.png。 */
  async saveImage(id: string, rawAssetId: string, pngBytes: Uint8Array): Promise<SavedL2dImageInfo> {
    await this.assertEngine(id);
    const assetId = normalizeSafeAssetId(rawAssetId);
    const dims = parsePngDimensions(pngBytes);
    const p = this.paths(id);
    await mkdir(p.images, { recursive: true });
    const realImagesDir = await realpath(p.images);
    const filename = `${assetId}.png`;
    const target = resolve(realImagesDir, filename);
    if (!target.startsWith(`${realImagesDir}${sep}`)) {
      throw new Live2dEditorError("图片资产路径越界", 403, "PATH_TRAVERSAL");
    }
    await writeFileAtomic(target, pngBytes);
    return {
      assetId,
      filename,
      width: dims.width,
      height: dims.height,
      bytes: pngBytes.byteLength,
      imageUrl: `/api/live2d-editor/projects/${id}/images/${encodeURIComponent(assetId)}`,
    };
  }

  /** 安全读取 images/<assetId>.png，校验 realpath 防软链接越界。 */
  async readImageFile(id: string, rawAssetId: string): Promise<{ file: ReturnType<typeof Bun.file>; filename: string }> {
    await this.assertEngine(id);
    const assetId = normalizeSafeAssetId(rawAssetId);
    const p = this.paths(id);
    const realImagesDir = await realpath(p.images).catch(() => {
      throw new Live2dEditorError(`图片资产不存在: ${assetId}`, 404, "IMAGE_NOT_FOUND");
    });
    const filename = `${assetId}.png`;
    const candidate = resolve(realImagesDir, filename);
    if (!candidate.startsWith(`${realImagesDir}${sep}`)) {
      throw new Live2dEditorError("禁止访问工程图片目录外的文件", 403, "PATH_TRAVERSAL");
    }
    const realTarget = await realpath(candidate).catch(() => {
      throw new Live2dEditorError(`图片资产不存在: ${assetId}`, 404, "IMAGE_NOT_FOUND");
    });
    if (!realTarget.startsWith(`${realImagesDir}${sep}`)) {
      throw new Live2dEditorError("禁止通过软链接访问目录外图片", 403, "PATH_TRAVERSAL");
    }
    return { file: Bun.file(realTarget), filename };
  }

  /** 列出当前已落盘的全部 PNG 文件名，用于缩略图展示与资源审计。 */
  async listImageFiles(id: string): Promise<string[]> {
    await this.assertEngine(id);
    const dir = this.paths(id).images;
    try {
      const names = await readdir(dir);
      return names.filter((n) => n.toLowerCase().endsWith(".png")).sort();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
  }

  static normalizeFilenameStem(rawName: string, fallback: string): string {
    const clean = basename(rawName).replace(/\.[a-z0-9]+$/i, "").replace(/[^a-zA-Z0-9._-]+/g, "_");
    return clean || fallback;
  }
}
