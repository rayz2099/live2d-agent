import { mkdir, readdir, rename, unlink } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { compositeDocument } from "./compositor";
import { applyDocOps } from "./ops";
import { diffManifests, flattenPsdDocLayers, indexNodes } from "./ops-geom";
import { BlobStore, decodePngRgba, trimAlphaBounds } from "./png-codec";
import { importPsdInWorker, materializePsdInWorker } from "./psd-io";
import {
  PsdDocError,
  type CompositeOptions,
  type MaterializeResult,
  type PsdDocEditOp,
  type PsdDocHead,
  type PsdDocHeadChangeEvent,
  type PsdDocLayerNode,
  type PsdDocManifest,
  type PsdDocRevision,
  type PsdDocDiffSummary,
  type RawSourceRecord,
  type RgbaBuffer,
} from "./types";

const REV_ID_RE = /^rev-(\d{4,})$/;

/** 通过临时文件 + 原子重命名落盘，避免中途崩溃留下半截 JSON 或损坏 PSD 原件。 */
async function writeFileAtomic(targetPath: string, content: string | Uint8Array): Promise<void> {
  const dir = dirname(targetPath);
  await mkdir(dir, { recursive: true });
  const suffix = crypto.randomUUID();
  const tmpPath = `${targetPath}.tmp-${suffix}`;
  try {
    await Bun.write(tmpPath, content);
    await rename(tmpPath, targetPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

/** 格式化单调递增修订号，保证字典序与时间序严格一致。 */
function formatRevId(seq: number): string {
  const padded = String(seq).padStart(4, "0");
  return `rev-${padded}`;
}

/** 校验并解析修订号中的正整数序号，同时防路径穿越。 */
function parseRevNum(revId: string): number {
  const match = REV_ID_RE.exec(revId);
  if (!match) {
    throw new PsdDocError(`非法修订号格式: ${revId}`, "INVALID_REV_ID");
  }
  const num = Number(match[1]);
  if (!Number.isInteger(num) || num < 1) {
    throw new PsdDocError(`非法修订序号: ${revId}`, "INVALID_REV_ID");
  }
  return num;
}

/** 从 PNG 文件名推导默认底图层名。 */
function defaultLayerNameFromPath(filePath: string): string {
  const base = basename(filePath);
  const ext = extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  const trimmed = stem.trim();
  return trimmed || "Background";
}

/**
 * 会话隔离的编辑态 PSD 文档版本库（<sessionDir>/psd-doc/）：
 * 以不可变原画、内容寻址直通 PNG 块与轻量修订清单为真相源，支撑无损回滚与按需物化。
 */
export class PsdDocStore {
  readonly rootDir: string;
  readonly blobsDir: string;
  readonly revisionsDir: string;
  readonly headPath: string;
  readonly rawSourcesPath: string;
  readonly originalPsdPath: string;
  readonly originalPngPath: string;
  readonly blobs: BlobStore;
  private readonly onHeadChanged?: (ev: PsdDocHeadChangeEvent) => void;

  constructor(sessionDir: string, opts?: { onHeadChanged?: (ev: PsdDocHeadChangeEvent) => void }) {
    this.rootDir = join(sessionDir, "psd-doc");
    this.blobsDir = join(this.rootDir, "blobs");
    this.revisionsDir = join(this.rootDir, "revisions");
    this.headPath = join(this.rootDir, "head.json");
    this.rawSourcesPath = join(this.rootDir, "raw-sources.json");
    this.originalPsdPath = join(this.rootDir, "original.psd");
    this.originalPngPath = join(this.rootDir, "original.png");
    this.blobs = new BlobStore(this.blobsDir);
    this.onHeadChanged = opts?.onHeadChanged;
  }

  /** 按展开后的叶子层状态对比前后修订，确保父分组显隐/透明度或排序变化也能精准触发热刷。 */
  private emitHeadChanged(prevRev: PsdDocRevision | null, nextRev: PsdDocRevision): void {
    if (!this.onHeadChanged) return;
    try {
      const nextLayers = flattenPsdDocLayers(nextRev.manifest);
      const prevLayers = prevRev ? flattenPsdDocLayers(prevRev.manifest) : [];
      const prevByLyid = new Map(prevLayers.map((l) => [l.lyid, l]));
      const nextByLyid = new Map(nextLayers.map((l) => [l.lyid, l]));

      const addedLyids: number[] = [];
      const removedLyids: number[] = [];
      const changedLyids: number[] = [];
      for (const l of nextLayers) {
        const p = prevByLyid.get(l.lyid);
        if (!p) {
          addedLyids.push(l.lyid);
          continue;
        }
        const sameGroup =
          p.groupPath.length === l.groupPath.length &&
          p.groupPath.every((seg, i) => seg === l.groupPath[i]);
        if (
          p.blobHash !== l.blobHash ||
          p.left !== l.left ||
          p.top !== l.top ||
          p.width !== l.width ||
          p.height !== l.height ||
          p.opacity !== l.opacity ||
          p.visible !== l.visible ||
          p.blendMode !== l.blendMode ||
          p.name !== l.name ||
          p.orderIndex !== l.orderIndex ||
          !sameGroup
        ) {
          changedLyids.push(l.lyid);
        }
      }
      for (const p of prevLayers) {
        if (!nextByLyid.has(p.lyid)) removedLyids.push(p.lyid);
      }
      this.onHeadChanged({
        revId: nextRev.revId,
        prevRevId: prevRev?.revId ?? null,
        summary: nextRev.summary,
        canvas: { ...nextRev.manifest.canvas },
        changedLyids,
        addedLyids,
        removedLyids,
        layers: nextLayers,
      });
    } catch {
      // 事件通知异常不得破坏已完成原子落盘的不可变修订。
    }
  }

  /** 判断当前会话是否已完成编辑态 PSD 文档初始化。 */
  async exists(): Promise<boolean> {
    const file = Bun.file(this.headPath);
    return await file.exists();
  }

  /** 校验文档已初始化并读取 head.json 元信息。 */
  private async readHeadMeta(): Promise<PsdDocHead> {
    const file = Bun.file(this.headPath);
    const ok = await file.exists();
    if (!ok) {
      throw new PsdDocError("编辑态 PSD 文档尚未初始化", "DOC_NOT_INITIALIZED");
    }
    const text = await file.text();
    const parsed = JSON.parse(text) as PsdDocHead;
    if (!parsed || typeof parsed.headRevId !== "string") {
      throw new PsdDocError("head.json 格式损坏", "CORRUPT_HEAD");
    }
    return parsed;
  }

  /** 扫描现有修订文件以分配下一个严格单调递增的 revId，确保检出回退后继续编辑不冲突。 */
  private async allocateNextRevId(): Promise<string> {
    let maxSeq = 0;
    try {
      const names = await readdir(this.revisionsDir);
      for (const name of names) {
        if (!name.endsWith(".json")) continue;
        const stem = name.slice(0, -5);
        const match = REV_ID_RE.exec(stem);
        if (!match) continue;
        const seq = Number(match[1]);
        if (Number.isInteger(seq) && seq > maxSeq) {
          maxSeq = seq;
        }
      }
    } catch {
      maxSeq = 0;
    }
    return formatRevId(maxSeq + 1);
  }

  /** 写入单条不可变修订快照 JSON。 */
  private async writeRevision(rev: PsdDocRevision): Promise<void> {
    parseRevNum(rev.revId);
    const revPath = join(this.revisionsDir, `${rev.revId}.json`);
    const file = Bun.file(revPath);
    const alreadyExists = await file.exists();
    if (alreadyExists) {
      throw new PsdDocError(`不可变修订已存在，拒绝覆写: ${rev.revId}`, "REV_IMMUTABLE");
    }
    const json = JSON.stringify(rev, null, 2);
    await writeFileAtomic(revPath, json);
  }

  /** 读取原始 PSD 零解码透传索引（仅 PSD 来源存在）。 */
  private async readRawSources(): Promise<Record<string, RawSourceRecord> | undefined> {
    const file = Bun.file(this.rawSourcesPath);
    const ok = await file.exists();
    if (!ok) return undefined;
    const text = await file.text();
    return JSON.parse(text) as Record<string, RawSourceRecord>;
  }

  /** 从原始 PSD 文件初始化文档库：隔离复制不可变原稿、在 Worker 解码并创建初始修订。 */
  async initFromPsd(psdPath: string): Promise<PsdDocRevision> {
    const already = await this.exists();
    if (already) {
      throw new PsdDocError("编辑态 PSD 文档已初始化，禁止重复覆盖", "ALREADY_INITIALIZED");
    }

    const srcFile = Bun.file(psdPath);
    const srcExists = await srcFile.exists();
    if (!srcExists) {
      throw new PsdDocError(`源 PSD 文件不存在: ${psdPath}`, "FILE_NOT_FOUND");
    }

    await mkdir(this.blobsDir, { recursive: true });
    await mkdir(this.revisionsDir, { recursive: true });

    const srcBytes = await srcFile.bytes();
    await writeFileAtomic(this.originalPsdPath, srcBytes);

    let imported;
    try {
      imported = await importPsdInWorker(this.originalPsdPath, this.blobsDir);
    } catch (err) {
      await unlink(this.originalPsdPath).catch(() => undefined);
      throw err;
    }

    const rawJson = JSON.stringify(imported.rawSources, null, 2);
    await writeFileAtomic(this.rawSourcesPath, rawJson);

    const now = new Date().toISOString();
    const revId = formatRevId(1);
    const srcName = basename(psdPath);
    const rev: PsdDocRevision = {
      revId,
      parentRevId: null,
      createdAt: now,
      summary: `init from PSD (${srcName})`,
      manifest: imported.manifest,
    };
    await this.writeRevision(rev);

    const head: PsdDocHead = {
      headRevId: revId,
      sourceKind: "psd",
      sourceFile: "original.psd",
      updatedAt: now,
    };
    const headJson = JSON.stringify(head, null, 2);
    await writeFileAtomic(this.headPath, headJson);
    this.emitHeadChanged(null, rev);
    return rev;
  }

  /** 从单张 PNG 角色原画初始化文档库，为渐进式拆图提供统一单层起始修订。 */
  async initFromPng(pngPath: string, layerName?: string): Promise<PsdDocRevision> {
    const already = await this.exists();
    if (already) {
      throw new PsdDocError("编辑态 PSD 文档已初始化，禁止重复覆盖", "ALREADY_INITIALIZED");
    }

    const srcFile = Bun.file(pngPath);
    const srcExists = await srcFile.exists();
    if (!srcExists) {
      throw new PsdDocError(`源 PNG 文件不存在: ${pngPath}`, "FILE_NOT_FOUND");
    }

    const srcBytes = await srcFile.bytes();
    const decoded = decodePngRgba(srcBytes);
    const trimmed = trimAlphaBounds(decoded, 0, 0);
    if (!trimmed) {
      throw new PsdDocError("源 PNG 全透明，无法初始化有效底图层", "EMPTY_PIXELS");
    }

    await mkdir(this.blobsDir, { recursive: true });
    await mkdir(this.revisionsDir, { recursive: true });
    await writeFileAtomic(this.originalPngPath, srcBytes);

    const stored = await this.blobs.putRgba(trimmed.rgba);
    const resolvedName = layerName && layerName.trim() ? layerName.trim() : defaultLayerNameFromPath(pngPath);
    const baseLayer: PsdDocLayerNode = {
      kind: "layer",
      lyid: 1,
      name: resolvedName,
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
      canvas: { width: decoded.width, height: decoded.height },
      nextLyid: 2,
      nodes: [baseLayer],
    };

    const now = new Date().toISOString();
    const revId = formatRevId(1);
    const srcName = basename(pngPath);
    const rev: PsdDocRevision = {
      revId,
      parentRevId: null,
      createdAt: now,
      summary: `init from PNG (${srcName})`,
      manifest,
    };
    await this.writeRevision(rev);

    const head: PsdDocHead = {
      headRevId: revId,
      sourceKind: "png",
      sourceFile: "original.png",
      updatedAt: now,
    };
    const headJson = JSON.stringify(head, null, 2);
    await writeFileAtomic(this.headPath, headJson);
    this.emitHeadChanged(null, rev);
    return rev;
  }

  /** 读取当前 HEAD 指向的修订快照。 */
  async getHead(): Promise<PsdDocRevision> {
    const head = await this.readHeadMeta();
    return await this.getRevision(head.headRevId);
  }

  /** 按修订号读取指定历史修订快照，缺失时显式报错。 */
  async getRevision(revId: string): Promise<PsdDocRevision> {
    parseRevNum(revId);
    const revPath = join(this.revisionsDir, `${revId}.json`);
    const file = Bun.file(revPath);
    const ok = await file.exists();
    if (!ok) {
      throw new PsdDocError(`修订不存在: ${revId}`, "REV_NOT_FOUND");
    }
    const text = await file.text();
    return JSON.parse(text) as PsdDocRevision;
  }

  /** 列出全量历史修订（按修订序号升序），供时间轴回溯与验收对比使用。 */
  async listRevisions(): Promise<PsdDocRevision[]> {
    await this.readHeadMeta();
    const names = await readdir(this.revisionsDir);
    const revIds: string[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const stem = name.slice(0, -5);
      if (REV_ID_RE.test(stem)) {
        revIds.push(stem);
      }
    }
    revIds.sort((a, b) => parseRevNum(a) - parseRevNum(b));

    const revisions: PsdDocRevision[] = [];
    for (const id of revIds) {
      const rev = await this.getRevision(id);
      revisions.push(rev);
    }
    return revisions;
  }

  /** 在当前 HEAD 上按序应用一组算子，先持久化新不可变修订再原子推进 head.json。 */
  async applyOps(ops: PsdDocEditOp[], summary: string): Promise<PsdDocRevision> {
    const cleanSummary = summary.trim();
    if (!cleanSummary) {
      throw new PsdDocError("修订摘要 summary 不能为空", "INVALID_SUMMARY");
    }
    const headMeta = await this.readHeadMeta();
    const curRev = await this.getRevision(headMeta.headRevId);
    const applied = await applyDocOps(curRev.manifest, ops, this.blobs);
    const nextRevId = await this.allocateNextRevId();
    const now = new Date().toISOString();

    const nextRev: PsdDocRevision = {
      revId: nextRevId,
      parentRevId: curRev.revId,
      createdAt: now,
      summary: cleanSummary,
      manifest: applied.manifest,
    };
    await this.writeRevision(nextRev);

    const nextHead: PsdDocHead = {
      ...headMeta,
      headRevId: nextRevId,
      updatedAt: now,
    };
    const headJson = JSON.stringify(nextHead, null, 2);
    await writeFileAtomic(this.headPath, headJson);
    this.emitHeadChanged(curRev, nextRev);
    return nextRev;
  }

  /** 无损切换 HEAD 至任意历史修订，不删除也不改写既有修订快照。 */
  async checkout(revId: string): Promise<PsdDocRevision> {
    const headMeta = await this.readHeadMeta();
    const prevRev = await this.getRevision(headMeta.headRevId).catch(() => null);
    const targetRev = await this.getRevision(revId);
    const nextHead: PsdDocHead = {
      ...headMeta,
      headRevId: targetRev.revId,
      updatedAt: new Date().toISOString(),
    };
    const headJson = JSON.stringify(nextHead, null, 2);
    await writeFileAtomic(this.headPath, headJson);
    this.emitHeadChanged(prevRev, targetRev);
    return targetRev;
  }

  /** 计算两次修订间的新增、删除、像素修改、属性变更与树移动摘要。 */
  async diffRevisions(fromRevId: string, toRevId: string): Promise<PsdDocDiffSummary> {
    const fromRev = await this.getRevision(fromRevId);
    const toRev = await this.getRevision(toRevId);
    return diffManifests(fromRev.manifest, toRev.manifest);
  }

  /** 读取指定修订（默认 HEAD）中某叶子图层的直通 Alpha RGBA 像素。 */
  async loadLayerRgba(lyid: number, revId?: string): Promise<RgbaBuffer> {
    const rev = revId ? await this.getRevision(revId) : await this.getHead();
    const idx = indexNodes(rev.manifest.nodes);
    const loc = idx.get(lyid);
    if (!loc) {
      throw new PsdDocError(`图层不存在: lyid=${lyid}`, "NODE_NOT_FOUND");
    }
    if (loc.node.kind !== "layer") {
      throw new PsdDocError(`分组节点不包含独立像素: lyid=${lyid}`, "INVALID_OP_TARGET");
    }
    if (loc.node.width < 1 || loc.node.height < 1 || !loc.node.blobHash) {
      return { width: 0, height: 0, data: new Uint8ClampedArray(0) };
    }
    return await this.blobs.getRgba(loc.node.blobHash);
  }

  /** 渲染指定修订（默认 HEAD）的确定性直通 Alpha 合成图像，用于预览与视觉自检。 */
  async renderComposite(revId?: string, options?: CompositeOptions): Promise<RgbaBuffer> {
    const rev = revId ? await this.getRevision(revId) : await this.getHead();
    const loadBlob = (hash: string): Promise<RgbaBuffer> => this.blobs.getRgba(hash);
    return await compositeDocument(rev.manifest, loadBlob, options);
  }

  /** 将指定修订（默认 HEAD）在独立 Worker 中物化为标准 8-bit RGBA PSD，并刷新 Section 5 合图。 */
  async materializePsd(outPath: string, revId?: string): Promise<MaterializeResult> {
    const headMeta = await this.readHeadMeta();
    const rev = revId ? await this.getRevision(revId) : await this.getRevision(headMeta.headRevId);
    const outDir = dirname(outPath);
    await mkdir(outDir, { recursive: true });

    let originalPsdPath: string | undefined;
    let rawSources: Record<string, RawSourceRecord> | undefined;
    if (headMeta.sourceKind === "psd") {
      const origFile = Bun.file(this.originalPsdPath);
      const origExists = await origFile.exists();
      if (origExists) {
        originalPsdPath = this.originalPsdPath;
        rawSources = await this.readRawSources();
      }
    }

    return await materializePsdInWorker({
      manifest: rev.manifest,
      blobsDir: this.blobsDir,
      outPath,
      ...(originalPsdPath ? { originalPsdPath } : {}),
      ...(rawSources ? { rawSources } : {}),
    });
  }
}
