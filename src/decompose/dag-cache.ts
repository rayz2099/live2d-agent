/**
 * 拆图内容寻址 SHA-256 原子磁盘缓存。
 *
 * 为何独立设计：在不压缩全分辨率原图的前提下，避免慢网速反复上传同一原图与参数；
 * 任一输入字节、Prompt、模型或选项变更均生成全新哈希键，损坏条目读取时自动清除回源。
 */
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { sha256Hex } from "./fast-image";
import { writeFileAtomic } from "./rgba-utils";

export interface CachedLayerEntry {
  name: string;
  left: number;
  top: number;
  group?: string;
  tags?: string[];
  hidden?: boolean;
  png: Buffer;
}

export interface CachedPassPayload {
  canvas: { width: number; height: number };
  layers: CachedLayerEntry[];
  metadata?: Record<string, unknown>;
}

interface CacheMetaFile {
  version: 1;
  createdAtMs: number;
  lastAccessMs: number;
  canvas: { width: number; height: number };
  metadata?: Record<string, unknown>;
  layers: Array<{
    name: string;
    left: number;
    top: number;
    group?: string;
    tags?: string[];
    hidden?: boolean;
    file: string;
  }>;
}

const KEY_RE = /^[a-f0-9]{64}$/;

/** 基于 SHA-256 键的原子落盘缓存，支持 LRU 容量回收与损坏自愈。 */
export class DecomposeDiskCache {
  constructor(
    readonly rootDir: string,
    private readonly maxEntries = 64,
    private readonly maxBytes = 2 * 1024 * 1024 * 1024,
  ) {}

  /** 根据输入原图、额外参考图、引擎、模型、版本、Prompt 与选项生成确定性 SHA-256 键。 */
  async buildKey(params: {
    engine: string;
    model?: string;
    apiRevision?: string;
    prompt?: string;
    options?: Record<string, unknown>;
    inputPng: Uint8Array | Buffer;
    extraRefs?: ReadonlyArray<Uint8Array | Buffer>;
  }): Promise<string> {
    const inputHash = await sha256Hex(params.inputPng);
    const extraHashes = params.extraRefs
      ? await Promise.all(params.extraRefs.map((ref) => sha256Hex(ref)))
      : [];
    const normalized = JSON.stringify({
      v: 1,
      engine: params.engine,
      model: params.model ?? "",
      apiRevision: params.apiRevision ?? "",
      prompt: params.prompt ?? "",
      options: params.options ?? {},
      inputHash,
      extraHashes,
    });
    return sha256Hex(normalized);
  }

  private metaPath(key: string): string {
    return join(this.rootDir, `${key}.meta.json`);
  }

  private async removeEntry(key: string): Promise<void> {
    const files = await readdir(this.rootDir).catch(() => [] as string[]);
    await Promise.all(
      files
        .filter((f) => f === `${key}.meta.json` || f.startsWith(`${key}-layer-`))
        .map((f) => rm(join(this.rootDir, f), { force: true }).catch(() => undefined)),
    );
  }

  /** 读取缓存命中；若元数据损坏或任一 PNG 缺失则立即清除条目并返回 null 触发重跑。 */
  async get(key: string): Promise<CachedPassPayload | null> {
    if (!KEY_RE.test(key)) return null;
    const mp = this.metaPath(key);
    const mf = Bun.file(mp);
    if (!(await mf.exists())) return null;
    try {
      const meta = JSON.parse(await mf.text()) as CacheMetaFile;
      if (meta.version !== 1 || !Array.isArray(meta.layers) || meta.layers.length === 0) {
        await this.removeEntry(key);
        return null;
      }
      const layers: CachedLayerEntry[] = [];
      for (const item of meta.layers) {
        const lp = join(this.rootDir, item.file);
        const lf = Bun.file(lp);
        if (!(await lf.exists())) {
          await this.removeEntry(key);
          return null;
        }
        const bytes = Buffer.from(await lf.bytes());
        if (bytes.byteLength === 0) {
          await this.removeEntry(key);
          return null;
        }
        layers.push({
          name: item.name,
          left: item.left,
          top: item.top,
          ...(item.group ? { group: item.group } : {}),
          ...(item.tags ? { tags: item.tags } : {}),
          ...(item.hidden !== undefined ? { hidden: item.hidden } : {}),
          png: bytes,
        });
      }
      meta.lastAccessMs = Date.now();
      await writeFileAtomic(mp, JSON.stringify(meta));
      return {
        canvas: meta.canvas,
        layers,
        ...(meta.metadata ? { metadata: meta.metadata } : {}),
      };
    } catch {
      await this.removeEntry(key);
      return null;
    }
  }

  /** 原子写入全部层 PNG 后再提交 `.meta.json`，并在必要时按 LRU 回收老条目。 */
  async set(key: string, payload: CachedPassPayload): Promise<void> {
    if (!KEY_RE.test(key) || payload.layers.length === 0) return;
    await mkdir(this.rootDir, { recursive: true });
    const metaLayers: CacheMetaFile["layers"] = [];
    for (let i = 0; i < payload.layers.length; i++) {
      const l = payload.layers[i]!;
      const file = `${key}-layer-${i}.png`;
      await writeFileAtomic(join(this.rootDir, file), l.png);
      metaLayers.push({
        name: l.name,
        left: l.left,
        top: l.top,
        ...(l.group ? { group: l.group } : {}),
        ...(l.tags ? { tags: l.tags } : {}),
        ...(l.hidden !== undefined ? { hidden: l.hidden } : {}),
        file,
      });
    }
    const now = Date.now();
    const meta: CacheMetaFile = {
      version: 1,
      createdAtMs: now,
      lastAccessMs: now,
      canvas: payload.canvas,
      ...(payload.metadata ? { metadata: payload.metadata } : {}),
      layers: metaLayers,
    };
    await writeFileAtomic(this.metaPath(key), JSON.stringify(meta));
    await this.evictIfNeeded();
  }

  private async evictIfNeeded(): Promise<void> {
    const names = await readdir(this.rootDir).catch(() => [] as string[]);
    const metas = names.filter((n) => n.endsWith(".meta.json"));
    const entries: Array<{ key: string; lastAccessMs: number; sizeBytes: number }> = [];
    let totalBytes = 0;
    for (const metaName of metas) {
      const key = metaName.slice(0, -".meta.json".length);
      if (!KEY_RE.test(key)) continue;
      try {
        const meta = JSON.parse(await Bun.file(join(this.rootDir, metaName)).text()) as CacheMetaFile;
        let sz = 0;
        for (const l of meta.layers ?? []) {
          const st = await stat(join(this.rootDir, l.file)).catch(() => null);
          if (st) sz += st.size;
        }
        totalBytes += sz;
        entries.push({ key, lastAccessMs: meta.lastAccessMs ?? meta.createdAtMs ?? 0, sizeBytes: sz });
      } catch {
        await this.removeEntry(key);
      }
    }
    entries.sort((a, b) => a.lastAccessMs - b.lastAccessMs);
    while (entries.length > this.maxEntries || totalBytes > this.maxBytes) {
      const oldest = entries.shift();
      if (!oldest) break;
      await this.removeEntry(oldest.key);
      totalBytes -= oldest.sizeBytes;
    }
  }
}
