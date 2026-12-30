import { mkdir, readdir, realpath, rename, stat, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { emptyProject, newSlot, type Project, type RegionAttachment } from "../../packages/bone2d/src/core/model";
import { uid } from "../../packages/bone2d/src/core/ids";
import { pngToRgbaBuffer } from "../decompose/rgba-utils";
import { encodePngRgba } from "../psd-doc/png-codec";
import type { SessionMeta, SessionStore } from "../session/store";
import {
  SPINE_EDITOR_ENGINE,
  SpineEditorError,
  type ExternalProjectSnapshot,
  type SpineEditorAssetEntry,
  type SpineEditorCheckpointMeta,
} from "./types";

const PNG_SIG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const SAFE_ASSET_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const SAFE_REV_ID_RE = /^rev-(\d{4,})$/;

export interface SpineEditorPaths {
  root: string;
  project: string;
  images: string;
  checkpoints: string;
  exports: string;
  sourcePsd: string;
}

export interface SavedImageInfo {
  assetId: string;
  filename: string;
  width: number;
  height: number;
  bytes: number;
  imageUrl: string;
}

/** 通过临时文件 + 原子 rename 写入磁盘，防止并发或中途故障留下半截 JSON/PNG。 */
async function writeFileAtomic(targetPath: string, content: string | Uint8Array): Promise<void> {
  const dir = dirname(targetPath);
  await mkdir(dir, { recursive: true });
  const tmpPath = `${targetPath}.tmp-${crypto.randomUUID()}`;
  try {
    await Bun.write(tmpPath, content);
    await rename(tmpPath, targetPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

/** 校验 PNG 魔数并从 IHDR 块解析宽高像素。 */
export function parsePngDimensions(bytes: Uint8Array): { width: number; height: number } {
  if (bytes.byteLength < 24) {
    throw new SpineEditorError("PNG 文件内容过短或已损坏", 400, "INVALID_PNG");
  }
  for (let i = 0; i < PNG_SIG.length; i++) {
    if (bytes[i] !== PNG_SIG[i]) {
      throw new SpineEditorError("仅支持有效的 PNG 图片格式", 400, "INVALID_PNG");
    }
  }
  const ihdr = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
  if (ihdr !== "IHDR") {
    throw new SpineEditorError("PNG 缺少有效的 IHDR 头部", 400, "INVALID_PNG");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (width < 1 || height < 1 || width > 16384 || height > 16384) {
    throw new SpineEditorError(`PNG 尺寸超出允许范围: ${width}x${height}`, 400, "INVALID_PNG");
  }
  return { width, height };
}

/** 规范化并校验图片资产 ID，严格阻断路径穿越与非法字符。 */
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
    throw new SpineEditorError(`非法的图片资产 ID: "${rawId}"`, 400, "INVALID_ASSET_ID");
  }
  return stripped;
}

/** 校验快照基础结构，防止畸形数据污染磁盘工程文件。 */
export function assertValidSnapshot(raw: unknown): ExternalProjectSnapshot {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new SpineEditorError("工程快照必须是 JSON 对象", 400, "INVALID_SNAPSHOT");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.format !== "spine-editor") {
    throw new SpineEditorError("工程快照 format 必须为 spine-editor", 400, "INVALID_SNAPSHOT");
  }
  if (obj.version !== 1) {
    throw new SpineEditorError("工程快照 version 必须为 1", 400, "INVALID_SNAPSHOT");
  }
  if (obj.spineTarget !== "4.2") {
    throw new SpineEditorError("工程快照 spineTarget 必须为 4.2", 400, "INVALID_SNAPSHOT");
  }
  const project = obj.project as Partial<Project> | undefined;
  if (!project || typeof project !== "object" || project.format !== "bone2d" || !project.skeleton) {
    throw new SpineEditorError("工程快照缺少有效的 Bone-2D project.skeleton 结构", 400, "INVALID_SNAPSHOT");
  }
  const assetMap = obj.assetMap;
  if (!assetMap || typeof assetMap !== "object" || Array.isArray(assetMap)) {
    throw new SpineEditorError("工程快照缺少有效的 assetMap 对象", 400, "INVALID_SNAPSHOT");
  }
  return obj as unknown as ExternalProjectSnapshot;
}

/**
 * 骨骼编辑器磁盘仓储（<sessionRoot>/spine-editor/）：
 * 管理可读 JSON 工程快照、独立图层 PNG 资产、不可变检查点与导出目录。
 */
export class SpineEditorStore {
  private readonly locks = new Map<string, Promise<void>>();

  constructor(private readonly sessions: SessionStore) {}

  paths(id: string): SpineEditorPaths {
    const sessionRoot = this.sessions.paths(id).root;
    const root = join(sessionRoot, "spine-editor");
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
    if (meta.engine !== SPINE_EDITOR_ENGINE) {
      throw new SpineEditorError(`工程 ${id} 不是 spine-editor 引擎（当前为 ${meta.engine ?? "live2d"}）`, 409, "WRONG_ENGINE");
    }
    return meta;
  }

  async exists(id: string): Promise<boolean> {
    return await Bun.file(this.paths(id).project).exists();
  }

  /** 判断当前工程是否存在可用的 PSD/原画拆图同步来源。 */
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

  /** 创建默认空骨骼工程快照并落盘。 */
  async initializeEmpty(id: string, projectName?: string): Promise<ExternalProjectSnapshot> {
    const meta = await this.assertEngine(id);
    return this.withProjectLock(id, async () => {
      const p = this.paths(id);
      await mkdir(p.images, { recursive: true });
      await mkdir(p.checkpoints, { recursive: true });
      await mkdir(p.exports, { recursive: true });
      const snapshot: ExternalProjectSnapshot = {
        format: "spine-editor",
        version: 1,
        spineTarget: "4.2",
        project: emptyProject(projectName?.trim() || meta.name),
        assetMap: {},
        updatedAt: new Date().toISOString(),
      };
      await writeFileAtomic(p.project, JSON.stringify(snapshot, null, 2));
      return snapshot;
    });
  }

  /** 从散图列表初始化骨骼工程：写入 images/<assetId>.png 并按层序挂载到默认皮肤与插槽。 */
  async initializeFromImages(
    id: string,
    projectName: string,
    inputs: Array<{ name: string; bytes: Uint8Array }>,
  ): Promise<ExternalProjectSnapshot> {
    await this.assertEngine(id);
    return this.withProjectLock(id, async () => {
      const p = this.paths(id);
      await mkdir(p.images, { recursive: true });
      await mkdir(p.checkpoints, { recursive: true });
      await mkdir(p.exports, { recursive: true });

      const project = emptyProject(projectName);
      const rootBone = project.skeleton.bones[0]!;
      const defaultSkin = project.skeleton.skins[0]!;
      const assetMap: Record<string, SpineEditorAssetEntry> = {};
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

        const assetId = `img_${i + 1}_${crypto.randomUUID().slice(0, 8)}`;
        const filename = `${assetId}.png`;
        await writeFileAtomic(join(p.images, filename), pngBytes);

        const imageId = uid();
        project.images.push({
          id: imageId,
          name: uniqueName,
          width: rgba.width,
          height: rgba.height,
        });

        const slot = newSlot({
          name: uniqueName,
          bone: rootBone.id,
          attachment: uniqueName,
        });
        project.skeleton.slots.push(slot);

        const attachment: RegionAttachment = {
          type: "region",
          name: uniqueName,
          path: uniqueName,
          x: 0,
          y: rgba.height / 2,
          rotation: 0,
          scaleX: 1,
          scaleY: 1,
          width: rgba.width,
          height: rgba.height,
          color: [1, 1, 1, 1],
        };
        defaultSkin.attachments[slot.id] = { [uniqueName]: attachment };

        assetMap[uniqueName] = {
          assetId,
          filename,
          width: rgba.width,
          height: rgba.height,
        };
      }

      const snapshot: ExternalProjectSnapshot = {
        format: "spine-editor",
        version: 1,
        spineTarget: "4.2",
        project,
        assetMap,
        updatedAt: new Date().toISOString(),
      };
      await writeFileAtomic(p.project, JSON.stringify(snapshot, null, 2));
      return snapshot;
    });
  }

  /** 读取当前持久化快照；不存在时显式抛出 404。 */
  async readSnapshot(id: string): Promise<ExternalProjectSnapshot> {
    await this.assertEngine(id);
    const file = Bun.file(this.paths(id).project);
    if (!(await file.exists())) {
      throw new SpineEditorError(`骨骼工程快照尚未初始化: ${id}`, 404, "SNAPSHOT_NOT_FOUND");
    }
    const parsed = await file.json();
    return assertValidSnapshot(parsed);
  }

  /** 确保快照存在；若尚未初始化则自动落盘空工程快照，保证工作台与工具随时可读。 */
  async ensureSnapshot(id: string): Promise<ExternalProjectSnapshot> {
    const meta = await this.assertEngine(id);
    if (await this.exists(id)) {
      return this.readSnapshot(id);
    }
    return this.initializeEmpty(id, meta.name);
  }

  /** 保存快照至 project.json（可读 2 格缩进 JSON），并按需创建不可变检查点。 */
  async saveSnapshot(
    id: string,
    rawSnapshot: ExternalProjectSnapshot,
    opts?: { createCheckpoint?: { label: string } },
  ): Promise<{ snapshot: ExternalProjectSnapshot; checkpoint?: SpineEditorCheckpointMeta }> {
    await this.assertEngine(id);
    const validated = assertValidSnapshot(rawSnapshot);
    return this.withProjectLock(id, async () => {
      const p = this.paths(id);
      await mkdir(p.images, { recursive: true });
      await mkdir(p.checkpoints, { recursive: true });

      const now = new Date().toISOString();
      const saved: ExternalProjectSnapshot = {
        ...validated,
        updatedAt: now,
      };
      const serialized = JSON.stringify(saved, null, 2);
      await writeFileAtomic(p.project, serialized);

      let checkpoint: SpineEditorCheckpointMeta | undefined;
      const cpLabel = opts?.createCheckpoint?.label?.trim();
      if (cpLabel) {
        const revId = await this.allocateNextCheckpointId(p.checkpoints);
        const cpDir = join(p.checkpoints, revId);
        await mkdir(cpDir, { recursive: true });
        checkpoint = {
          revId,
          label: cpLabel,
          createdAt: now,
          updatedAt: saved.updatedAt,
          ...(saved.psdRevision ? { psdRevision: saved.psdRevision } : {}),
          boneCount: saved.project.skeleton.bones.length,
          slotCount: saved.project.skeleton.slots.length,
          animationCount: saved.project.skeleton.animations.length,
        };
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

  /** 列出工程全部检查点摘要，按 revId 倒序返回以便界面展示最近检查点。 */
  async listCheckpoints(id: string): Promise<SpineEditorCheckpointMeta[]> {
    await this.assertEngine(id);
    const cpDir = this.paths(id).checkpoints;
    let entries: import("node:fs").Dirent[];
    try {
      entries = await readdir(cpDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    const list: SpineEditorCheckpointMeta[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !SAFE_REV_ID_RE.test(entry.name)) continue;
      const metaFile = Bun.file(join(cpDir, entry.name, "meta.json"));
      if (await metaFile.exists()) {
        const parsed = (await metaFile.json()) as SpineEditorCheckpointMeta;
        list.push(parsed);
        continue;
      }
      const projPath = join(cpDir, entry.name, "project.json");
      const projFile = Bun.file(projPath);
      if (await projFile.exists()) {
        const snap = assertValidSnapshot(await projFile.json());
        const st = await stat(projPath);
        list.push({
          revId: entry.name,
          label: entry.name,
          createdAt: st.mtime.toISOString(),
          updatedAt: snap.updatedAt,
          ...(snap.psdRevision ? { psdRevision: snap.psdRevision } : {}),
          boneCount: snap.project.skeleton.bones.length,
          slotCount: snap.project.skeleton.slots.length,
          animationCount: snap.project.skeleton.animations.length,
        });
      }
    }
    return list.sort((a, b) => b.revId.localeCompare(a.revId));
  }

  /** 读取指定检查点快照。 */
  async readCheckpoint(id: string, revId: string): Promise<ExternalProjectSnapshot> {
    await this.assertEngine(id);
    const trimmed = revId.trim();
    if (!SAFE_REV_ID_RE.test(trimmed)) {
      throw new SpineEditorError(`非法检查点 ID: "${revId}"`, 400, "INVALID_REV_ID");
    }
    const file = Bun.file(join(this.paths(id).checkpoints, trimmed, "project.json"));
    if (!(await file.exists())) {
      throw new SpineEditorError(`检查点不存在: ${trimmed}`, 404, "CHECKPOINT_NOT_FOUND");
    }
    return assertValidSnapshot(await file.json());
  }

  /** 校验并保存单张 PNG 贴图到 images/<assetId>.png。 */
  async saveImage(id: string, rawAssetId: string, pngBytes: Uint8Array): Promise<SavedImageInfo> {
    await this.assertEngine(id);
    const assetId = normalizeSafeAssetId(rawAssetId);
    const dims = parsePngDimensions(pngBytes);
    const p = this.paths(id);
    await mkdir(p.images, { recursive: true });
    const realImagesDir = await realpath(p.images);
    const filename = `${assetId}.png`;
    const target = resolve(realImagesDir, filename);
    if (!target.startsWith(`${realImagesDir}${sep}`)) {
      throw new SpineEditorError("图片资产路径越界", 403, "PATH_TRAVERSAL");
    }
    await writeFileAtomic(target, pngBytes);
    return {
      assetId,
      filename,
      width: dims.width,
      height: dims.height,
      bytes: pngBytes.byteLength,
      imageUrl: `/api/spine-editor/projects/${id}/images/${encodeURIComponent(assetId)}`,
    };
  }

  /** 安全读取 images/<assetId>.png，严格校验路径边界防目录穿越。 */
  async readImageFile(id: string, rawAssetId: string): Promise<{ file: ReturnType<typeof Bun.file>; filename: string }> {
    await this.assertEngine(id);
    const assetId = normalizeSafeAssetId(rawAssetId);
    const p = this.paths(id);
    const realImagesDir = await realpath(p.images).catch(() => {
      throw new SpineEditorError(`图片资产不存在: ${assetId}`, 404, "IMAGE_NOT_FOUND");
    });
    const filename = `${assetId}.png`;
    const candidate = resolve(realImagesDir, filename);
    if (!candidate.startsWith(`${realImagesDir}${sep}`)) {
      throw new SpineEditorError("禁止访问工程图片目录外的文件", 403, "PATH_TRAVERSAL");
    }
    const realTarget = await realpath(candidate).catch(() => {
      throw new SpineEditorError(`图片资产不存在: ${assetId}`, 404, "IMAGE_NOT_FOUND");
    });
    if (!realTarget.startsWith(`${realImagesDir}${sep}`)) {
      throw new SpineEditorError("禁止通过软链接访问目录外图片", 403, "PATH_TRAVERSAL");
    }
    return { file: Bun.file(realTarget), filename };
  }

  /** 列出当前已落盘的全部图片文件名，用于缩略图回退与孤儿资产审计。 */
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

  /** 返回默认空资产列表路径（兼容静态工具/测试构造）。 */
  static normalizeFilenameStem(rawName: string, fallback: string): string {
    const clean = basename(rawName).replace(/\.[a-z0-9]+$/i, "").replace(/[^a-zA-Z0-9._-]+/g, "_");
    return clean || fallback;
  }
}
