import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import { compileToCubism53, importFromCmo3OrPsd } from "../live2d-editor/native-cubism-compiler";
import { rigIrToProject } from "../../packages/live2d-editor/src/core/rigIr";
import type { Channels, KeyGrid, Live2dProject, ParameterNode } from "../../packages/live2d-editor/src/core/model";
import { parseCan3, sceneToMotion3Json } from "./can3";
import { checkedFile, LibraryError, safeName } from "./inspect";

export interface CompiledSourceSpec {
  kind: "cmo3";
  sourceFile: string;
  can3Files: string[];
}

interface BundleIndex {
  files: string[];
}

interface Cdi3Doc {
  Parameters?: Array<{ Id?: string }>;
  Parts?: Array<{ Id?: string }>;
}

interface Model3Doc {
  Version?: number;
  FileReferences?: {
    Moc?: string;
    Textures?: string[];
    Motions?: Record<string, Array<{ File: string }>>;
    [k: string]: unknown;
  };
  [k: string]: unknown;
}

const EXP_RE = /(?<![A-Za-z0-9_])-?(?:\d+\.\d*|\d*\.\d+|\d+)[eE][+-]?\d+/g;

/** 使用纯 TS 编解码器将 `.cmo3`（含配套 `.can3`）编译为临时 Cubism 5.3 runtime 包并缓存，彻底脱离 Java/psd2live。 */
export class L2dPreviewCompiler {
  private readonly cacheRoot: string;
  private readonly inFlight = new Map<string, Promise<string[]>>();

  constructor(dataDir: string) {
    this.cacheRoot = resolve(dataDir, "library/cache");
  }

  /** 读取编译产物文件；仅放行当前指纹清单内的白名单路径。 */
  async file(
    assetId: string,
    folder: string,
    spec: CompiledSourceSpec,
    relPath: string,
  ): Promise<ReturnType<typeof Bun.file>> {
    if (!safeName(relPath)) throw new LibraryError("不允许访问该资源路径", 403);
    const root = await realpath(folder);
    if (root !== folder) throw new LibraryError("资源根目录已被替换", 403);

    const sourceAbs = await checkedFile(root, spec.sourceFile);
    const can3AbsList: string[] = [];
    for (const rel of spec.can3Files) {
      const abs = await checkedFile(root, rel);
      can3AbsList.push(abs);
    }

    const fp = await this.fingerprint(sourceAbs, can3AbsList);
    const key = `${assetId}-${fp}`;
    const cacheDir = resolve(this.cacheRoot, key);
    const files = await this.ensureCompiled(key, cacheDir, sourceAbs, can3AbsList);
    if (!files.includes(relPath)) throw new LibraryError("该文件未授权给此资源", 403);
    const target = resolve(cacheDir, relPath);
    return Bun.file(target);
  }

  private async fingerprint(sourceAbs: string, can3AbsList: string[]): Promise<string> {
    // 升级至纯 TS Cubism 编译器后递增版本号，自动刷新历史 Java 编译缓存。
    const schemaVersion = 4;
    const entries: Array<[string, number, number]> = [];
    const srcStat = await stat(sourceAbs);
    entries.push([sourceAbs, srcStat.size, Math.round(srcStat.mtimeMs)]);
    for (const can3Abs of can3AbsList) {
      const st = await stat(can3Abs);
      entries.push([can3Abs, st.size, Math.round(st.mtimeMs)]);
    }
    const payload = JSON.stringify({ schemaVersion, entries });
    return createHash("sha256").update(payload).digest("hex").slice(0, 16);
  }

  private async ensureCompiled(
    key: string,
    cacheDir: string,
    sourceAbs: string,
    can3AbsList: string[],
  ): Promise<string[]> {
    const cached = await this.readIndex(cacheDir);
    if (cached) return cached;
    const pending = this.inFlight.get(key);
    if (pending) return pending;
    const job = this.compile(cacheDir, sourceAbs, can3AbsList).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, job);
    return job;
  }

  private async readIndex(cacheDir: string): Promise<string[] | null> {
    const idxPath = resolve(cacheDir, "bundle-index.json");
    try {
      const text = await readFile(idxPath, "utf8");
      const parsed = JSON.parse(text) as Partial<BundleIndex>;
      return Array.isArray(parsed.files) ? parsed.files : null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      return null;
    }
  }

  private async compile(cacheDir: string, sourceAbs: string, can3AbsList: string[]): Promise<string[]> {
    await mkdir(this.cacheRoot, { recursive: true });
    const runId = crypto.randomUUID();
    const importDir = resolve(this.cacheRoot, `.tmp-import-${runId}`);
    const tmpDir = resolve(this.cacheRoot, `.tmp-${runId}`);
    await mkdir(importDir, { recursive: true });
    await mkdir(tmpDir, { recursive: true });
    try {
      const imported = await importFromCmo3OrPsd(sourceAbs, importDir);
      await compileToCubism53(imported.rigIr, imported.imagesDir, tmpDir, {
        stem: "model",
        runtime: "Cubism53",
        targets: ["moc3"],
        exportHiddenParts: false,
        exportHiddenDrawables: false,
      });

      const project = rigIrToProject(imported.rigIr as unknown as Parameters<typeof rigIrToProject>[0]);
      await writeFile(resolve(tmpDir, "model.authoring.json"), JSON.stringify(buildAuthoringSnapshot(project), null, 2));

      if (can3AbsList.length > 0) {
        await this.attachCan3Motions(tmpDir, can3AbsList);
      }

      const files = await this.collectFiles(tmpDir);
      const idxPath = resolve(tmpDir, "bundle-index.json");
      await writeFile(idxPath, JSON.stringify({ files }, null, 2));

      try {
        await rename(tmpDir, cacheDir);
      } catch (err) {
        const ready = await this.readIndex(cacheDir);
        if (ready) return ready;
        throw err;
      }
      return files;
    } catch (err) {
      if (err instanceof LibraryError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      throw new LibraryError(`源工程纯 TS 编译预览失败: ${msg}`, 422);
    } finally {
      await rm(importDir, { recursive: true, force: true }).catch(() => undefined);
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** 将配套 CAN3 动画写入临时 runtime 包并注册到 model3.json，确保与原工程部件/参数对齐。 */
  private async attachCan3Motions(dir: string, can3AbsList: string[]): Promise<void> {
    const modelPath = resolve(dir, "model.model3.json");
    const modelText = await readFile(modelPath, "utf8");
    const model = JSON.parse(modelText) as Model3Doc;
    const refs = (model.FileReferences ??= {});

    const filter = await this.readCdiFilter(resolve(dir, "model.cdi3.json"));
    const existing = refs.Motions && typeof refs.Motions === "object" ? refs.Motions : {};
    const motions: Record<string, Array<{ File: string }>> = { ...existing };
    const usedNames = new Set(Object.keys(motions));

    const motionsDir = resolve(dir, "motions");
    await mkdir(motionsDir, { recursive: true });
    let idx = 0;

    for (const can3Path of can3AbsList) {
      const can3Bytes = await readFile(can3Path);
      const doc = parseCan3(can3Bytes);
      const stem = basename(can3Path, extname(can3Path));
      for (const scene of doc.scenes) {
        const motionJson = sceneToMotion3Json(scene, filter);
        if (!motionJson) continue;
        const relFile = `motions/m_${String(idx++).padStart(3, "0")}.motion3.json`;
        await writeFile(resolve(dir, relFile), motionJson);
        const group = this.uniqueGroupName(scene.name, stem, usedNames);
        usedNames.add(group);
        motions[group] = [{ File: relFile }];
      }
    }

    if (idx > 0) {
      refs.Motions = motions;
      const outText = JSON.stringify(model, null, 2).replace(EXP_RE, (tok) => {
        const n = Number(tok);
        return Number.isFinite(n) ? n.toFixed(8).replace(/\.?0+$/, "") : "0";
      });
      await writeFile(modelPath, outText);
    }
  }

  private async readCdiFilter(cdiPath: string): Promise<{ params: Set<string>; parts: Set<string> } | undefined> {
    try {
      const raw = await readFile(cdiPath, "utf8");
      const doc = JSON.parse(raw) as Cdi3Doc;
      const params = new Set<string>();
      const parts = new Set<string>();
      for (const p of doc.Parameters ?? []) {
        if (typeof p.Id === "string" && p.Id) params.add(p.Id);
      }
      for (const p of doc.Parts ?? []) {
        if (typeof p.Id === "string" && p.Id) parts.add(p.Id);
      }
      if (!params.size && !parts.size) return undefined;
      return { params, parts };
    } catch {
      return undefined;
    }
  }

  private uniqueGroupName(sceneName: string, stem: string, used: Set<string>): string {
    if (!used.has(sceneName)) return sceneName;
    const withStem = `${stem}/${sceneName}`;
    if (!used.has(withStem)) return withStem;
    let n = 2;
    while (used.has(`${withStem}_${n}`)) n++;
    return `${withStem}_${n}`;
  }

  private async collectFiles(dir: string): Promise<string[]> {
    const out: string[] = [];
    async function visit(cur: string) {
      const items = await readdir(cur, { withFileTypes: true });
      for (const item of items) {
        if (item.name.startsWith(".")) continue;
        const full = resolve(cur, item.name);
        if (item.isDirectory()) {
          await visit(full);
          continue;
        }
        if (!item.isFile()) continue;
        const rel = relative(dir, full).split(sep).join("/");
        if (rel === "model.moc3.report.json" || rel === "bundle-index.json") continue;
        if (safeName(rel)) out.push(rel);
      }
    }
    await visit(dir);
    return out.sort();
  }
}

/** 从纯 TS Live2dProject 提取只读检查器所需的静态结构快照（与 authoring.json 契约对齐）。 */
function buildAuthoringSnapshot(project: Live2dProject) {
  const partParentById = new Map<string, string>();
  const partByMesh = new Map<string, string>();
  for (const part of project.parts) {
    for (const ch of part.children) {
      if (ch.kind === "part") partParentById.set(ch.id, part.id);
      else partByMesh.set(ch.id, part.id);
    }
  }

  const groupByParam = new Map<string, string>();
  const walkParamTree = (nodes: ParameterNode[], groupName: string | null) => {
    for (const node of nodes) {
      if (node.kind === "param") {
        if (groupName && !groupByParam.has(node.id)) groupByParam.set(node.id, groupName);
      } else {
        walkParamTree(node.children, node.name || groupName);
      }
    }
  };
  walkParamTree(project.parameterTree, null);

  const bindingCountByParam = new Map<string, number>();
  const addGridParams = (grid: KeyGrid<unknown> | null | undefined, out: Set<string>) => {
    if (!grid) return;
    for (const axis of grid.axes) {
      if (axis.parameter) out.add(axis.parameter);
    }
  };
  const addChannelParams = (channels: Channels, out: Set<string>) => {
    for (const grid of Object.values(channels)) {
      addGridParams(grid, out);
    }
  };
  const countBindings = (params: Set<string>) => {
    for (const pid of params) {
      bindingCountByParam.set(pid, (bindingCountByParam.get(pid) ?? 0) + 1);
    }
  };

  const parts = project.parts.map((part) => {
    const pSet = new Set<string>();
    addChannelParams(part.channels, pSet);
    for (const sh of part.shapes) if (sh.parameter) pSet.add(sh.parameter);
    countBindings(pSet);
    return {
      id: part.id,
      name: part.name,
      parentId: partParentById.get(part.id) ?? null,
      hidden: !part.visible,
    };
  });

  const deformers = project.deformers.map((d) => {
    const pSet = new Set<string>();
    addChannelParams(d.channels, pSet);
    if (d.kind === "warp") addGridParams(d.lattice, pSet);
    else addGridParams(d.pivot, pSet);
    for (const sh of d.shapes) if (sh.parameter) pSet.add(sh.parameter);
    countBindings(pSet);
    return {
      id: d.id,
      name: d.name,
      kind: d.kind,
      parentId: d.parent ?? null,
      partId: d.part ?? null,
      visible: d.visible,
      ...(d.kind === "warp" ? { rows: d.rows, cols: d.columns } : {}),
      params: [...pSet].sort(),
    };
  });

  const drawables = project.meshes.map((m) => {
    const pSet = new Set<string>();
    addChannelParams(m.channels, pSet);
    addGridParams(m.offsets, pSet);
    for (const sh of m.shapes) if (sh.parameter) pSet.add(sh.parameter);
    countBindings(pSet);
    return {
      id: m.id,
      name: m.name,
      partId: partByMesh.get(m.id) ?? null,
      deformerId: m.parent ?? null,
      visible: m.visible,
      params: [...pSet].sort(),
      maskedBy: m.maskedBy,
    };
  });

  const parameters = project.parameters.map((p) => ({
    id: p.id,
    name: p.name,
    group: groupByParam.get(p.id) ?? null,
    min: p.min,
    max: p.max,
    default: p.default,
    bindings: bindingCountByParam.get(p.id) ?? 0,
  }));

  return {
    version: 1,
    canvas: { width: project.canvas.width, height: project.canvas.height },
    parts,
    deformers,
    drawables,
    parameters,
  };
}
