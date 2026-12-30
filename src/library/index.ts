import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, resolve } from "node:path";
import { Asset, checkedFile, discover, inside, LibraryError, RecordAsset, safeName } from "./inspect";
import { L2dPreviewCompiler } from "./l2d-preview";

export { LibraryError } from "./inspect";
export type { Asset, AssetKind } from "./inspect";
export interface UploadFile { path: string; file: Blob }
interface Catalog { version: 1 | 2; assets: RecordAsset[] }
interface Seed {
  id?: string;
  name?: string;
  engine?: "live2d" | "spine" | "live2d-editor" | "spine-editor";
  psd?: string | null;
  provenance?: string;
  scope?: string;
  stars?: number;
  reference?: { entry: string; editable?: string };
}

/** 资源库只维护显式登记的文件能力，不与会话或 agent 默认上下文耦合。 */
export class AssetLibrary {
  private readonly dataDir: string;
  private readonly repoDir: string;
  private readonly catalogPath: string;
  private readonly seedPath: string;
  private readonly previewer: L2dPreviewCompiler;
  private outputRealDir?: string;
  private records = new Map<string, RecordAsset>();
  private examplesMtimeMs: number | null = null;
  private ready?: Promise<void>;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(dataDir: string, repoDir: string) {
    this.dataDir = resolve(dataDir);
    this.repoDir = resolve(repoDir);
    this.catalogPath = resolve(this.dataDir, "library/catalog.json");
    this.seedPath = resolve(this.repoDir, "config/examples.json");
    this.previewer = new L2dPreviewCompiler(this.dataDir);
  }

  /** 读取示例清单文件修改时间，缺失返回 null 以便区分首次创建与更新。 */
  private async readSeedMtime(): Promise<number | null> {
    try {
      const info = await stat(this.seedPath);
      return info.mtimeMs;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  /** 初始化只恢复用户非示例记录，内置示例统一由 loadExamples 按最新清单构建。 */
  private async initialize(): Promise<void> {
    for (const dir of ["input", "example", "output", "library"]) {
      const subDir = resolve(this.dataDir, dir);
      await mkdir(subDir, { recursive: true });
    }
    this.outputRealDir = await realpath(resolve(this.dataDir, "output"));
    if (await this.exists(this.catalogPath)) {
      const text = await readFile(this.catalogPath, "utf8");
      const catalog = JSON.parse(text) as Catalog;
      if ((catalog.version !== 1 && catalog.version !== 2) || !Array.isArray(catalog.assets)) throw new LibraryError("资源目录格式无效");
      for (const record of catalog.assets) {
        if (!record.asset || !Array.isArray(record.files) || !isAbsolute(record.asset.folder)) throw new LibraryError("资源记录格式无效");
        // 清理实验版遗留字段，初始化完成后由 persist 统一归正为 version: 1。
        const raw = record as RecordAsset & Record<string, unknown>;
        delete raw.registration;
        const asset = record.asset as Asset & Record<string, unknown>;
        delete asset.inspectionRef;
        delete asset.inspectionIssue;
        // 内置示例每次按当前清单重建，避免素材整理后残留旧目录入口。
        if (!record.asset.example) {
          // 历史已写入目录的 data/output 导出产物统一归类为输出文件，不再出现在示例与资源列表中。
          if (record.output || this.isOutputFolder(record.asset.folder)) record.output = true;
          this.records.set(record.asset.id, record);
        }
      }
    }
    await this.loadExamples();
  }

  /** 判断资源目录是否位于工作台 output 目录下，避免制作成品混入示例与资源列表。 */
  private isOutputFolder(folder: string): boolean {
    const rawOutput = resolve(this.dataDir, "output");
    if (inside(rawOutput, folder)) return true;
    return this.outputRealDir ? inside(this.outputRealDir, folder) : false;
  }

  /** 清理旧的内置示例条目并重扫示例根路径，确保列表与磁盘示例清单一致。 */
  private async loadExamples(): Promise<void> {
    const seedMtime = await this.readSeedMtime();
    let seeds: Seed[] = [];
    if (seedMtime !== null) {
      const text = await readFile(this.seedPath, "utf8");
      const seedDoc = JSON.parse(text) as { samples?: Seed[] };
      if (!Array.isArray(seedDoc.samples)) throw new LibraryError("示例清单缺少 samples");
      seeds = seedDoc.samples;
    }

    const repoExists = await this.exists(this.repoDir);
    const repoReal = repoExists ? await realpath(this.repoDir) : this.repoDir;
    const candidateDirs = [
      resolve(this.dataDir, "example"),
      resolve(repoReal, "data/example"),
      resolve(repoReal, "data/example/spine"),
    ];
    for (const s of seeds) {
      if (s.psd) {
        const psdAbs = resolve(repoReal, s.psd);
        candidateDirs.push(dirname(psdAbs));
      }
      if (s.reference?.entry) {
        const refAbs = resolve(repoReal, s.reference.entry);
        candidateDirs.push(dirname(refAbs));
      }
    }
    const rawRoots = new Set<string>();
    for (const dir of candidateDirs) {
      if (await this.exists(dir)) {
        const realDir = await realpath(dir);
        rawRoots.add(realDir);
      }
    }
    // 保留顶层目录即可覆盖子目录，但若子目录是独立软链接指向别处则仍单独扫描。
    const sortedRoots = [...rawRoots].sort((a, b) => a.length - b.length);
    const roots: string[] = [];
    for (const dir of sortedRoots) {
      if (!roots.some((parent) => inside(parent, dir))) roots.push(dir);
    }

    // 示例清单已把 reference.editable 绑定到对应运行包，避免再为同一 cmo3 或 .spine 生成重复条目；
    // 若 reference.entry 与 reference.editable 指向同一源工程（无独立运行包），则保留该源工程作为预览入口。
    const claimedEditable = new Set<string>();
    for (const s of seeds) {
      if (!s.reference?.editable || !s.reference?.entry) continue;
      const entryAbs = resolve(repoReal, s.reference.entry);
      const editableAbs = resolve(repoReal, s.reference.editable);
      const realEntry = (await this.exists(entryAbs)) ? await realpath(entryAbs) : entryAbs;
      const realEditable = (await this.exists(editableAbs)) ? await realpath(editableAbs) : editableAbs;
      if (realEntry === realEditable) continue;
      if (await this.exists(editableAbs)) {
        claimedEditable.add(realEditable);
      }
    }

    const resolvedSeeds: Array<{ seed: Seed; psdAbs?: string; refEntryAbs?: string; provDirAbs?: string }> = [];
    for (const seed of seeds) {
      const psdAbs = seed.psd ? await this.resolveRepoEntry(repoReal, seed.psd) : undefined;
      const refEntryAbs = seed.reference?.entry ? await this.resolveRepoEntry(repoReal, seed.reference.entry) : undefined;
      const provAbs = seed.provenance ? await this.resolveRepoEntry(repoReal, seed.provenance) : undefined;
      const provDirAbs = provAbs ? dirname(provAbs) : undefined;
      resolvedSeeds.push({ seed, psdAbs, refEntryAbs, provDirAbs });
    }

    const nextRecords = new Map<string, RecordAsset>();
    for (const [id, record] of this.records) {
      if (!record.asset.example) nextRecords.set(id, record);
    }

    const discoveredByEntry = new Map<string, RecordAsset>();
    for (const root of roots) {
      const found = await discover(root);
      for (const record of found) {
        if (record.compiledSource?.kind === "cmo3") {
          const srcAbs = resolve(record.asset.folder, record.compiledSource.sourceFile);
          if (claimedEditable.has(srcAbs)) continue;
        }
        if (record.asset.kind === "spine" && record.asset.entry.toLowerCase().endsWith(".spine")) {
          const spineAbs = resolve(record.asset.folder, record.asset.entry);
          if (claimedEditable.has(spineAbs)) continue;
        }
        record.asset.example = true;
        const entry = resolve(record.asset.folder, record.asset.entry);
        // cmo3 编译预览资产的 entry 为虚拟 model.model3.json，需同时用真实源工程路径匹配清单。
        const sourceEntry = record.compiledSource
          ? resolve(record.asset.folder, record.compiledSource.sourceFile)
          : entry;
        const matched =
          resolvedSeeds.find(
            (item) => item.refEntryAbs === entry || item.refEntryAbs === sourceEntry || item.psdAbs === entry,
          ) ?? resolvedSeeds.find((item) => (item.provDirAbs ? inside(item.provDirAbs, entry) : false));
        const seed = matched?.seed;
        if (seed?.scope) record.asset.description = seed.scope;
        if (seed?.name) record.asset.name = seed.name;
        else if (seed?.id) record.asset.name = seed.id.replaceAll("_", " ");
        if (seed?.stars) record.asset.difficulty = seed.stars;
        if (seed?.engine) {
          record.asset.defaultEngine =
            seed.engine === "spine" || seed.engine === "spine-editor" ? "spine-editor" : "live2d-editor";
        }
        // 示例清单可显式关联不同目录的编辑工程；仅提供运行包参考（无独立源工程）时跳过编辑源校验，绝不靠相近文件名猜测。
        const refEditable = seed?.reference?.editable;
        if (refEditable && (matched?.refEntryAbs === entry || matched?.refEntryAbs === sourceEntry)) {
          const source = resolve(repoReal, refEditable);
          if (!inside(repoReal, source)) throw new LibraryError("示例编辑源超出仓库边界");
          const sourceDir = dirname(source);
          const sourceName = basename(source);
          const editable = await checkedFile(sourceDir, sourceName);
          record.editableSource = editable;
          record.asset.editableEntry = basename(editable);
          if (extname(editable).toLowerCase() === ".spine") {
            record.asset.sourceFormat = "spine";
          }
        }
        discoveredByEntry.set(entry, record);
        if (sourceEntry !== entry) discoveredByEntry.set(sourceEntry, record);
        nextRecords.set(record.asset.id, record);
      }
    }

    // 双向配对清单内声明了源 PSD 的参考运行包，供首页直接一键从原画新建 Spine 工程。
    for (const item of resolvedSeeds) {
      if (!item.psdAbs || !item.refEntryAbs) continue;
      const psdRec = discoveredByEntry.get(item.psdAbs);
      const refRec = discoveredByEntry.get(item.refEntryAbs);
      if (psdRec && refRec) {
        refRec.asset.relatedPsdId = psdRec.asset.id;
      }
    }
    await this.persist(nextRecords);
    this.records = nextRecords;
    this.examplesMtimeMs = seedMtime;
  }

  /** 在串行队列内部检查 config/examples.json 是否变更，实现不重启服务热更新示例库。 */
  async reloadExamplesIfChanged(): Promise<boolean> {
    const currentMtime = await this.readSeedMtime();
    if (currentMtime === this.examplesMtimeMs) return false;
    await this.loadExamples();
    return true;
  }

  /** 解析仓库内路径的规范位置，确保目录软链接环境下与 discover 返回的 realpath 对齐。 */
  private async resolveRepoEntry(repoReal: string, relPath: string): Promise<string> {
    const raw = resolve(repoReal, relPath);
    if (await this.exists(raw)) return realpath(raw);
    return raw;
  }

  private init(): Promise<void> {
    this.ready ??= this.initialize();
    return this.ready;
  }

  private async exists(path: string): Promise<boolean> {
    try { await stat(path); return true; }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw err;
    }
  }

  /** 原子替换可避免服务中断留下半份清单；操作串行化避免并发登记覆盖。 */
  private async persist(records = this.records): Promise<void> {
    const catalog: Catalog = { version: 1, assets: [...records.values()] };
    const text = JSON.stringify(catalog, null, 2);
    const temp = `${this.catalogPath}.tmp`;
    await writeFile(temp, text);
    await rename(temp, this.catalogPath);
  }

  private async serial<T>(run: () => Promise<T>): Promise<T> {
    await this.init();
    const result = this.queue.then(run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  async list(owner?: string): Promise<Asset[]> {
    return this.serial(async () => {
      await this.reloadExamplesIfChanged();
      return [...this.records.values()]
        .filter((r) => !r.output && (owner === undefined || Boolean(r.asset.example) || r.asset.owner === owner))
        .map((r) => structuredClone(r.asset));
    });
  }

  /** 明确绝对目录才代表用户授权，不接受 cwd 相关路径或上传伪造的服务器目录；制作输出产物仅支持按 ID 预览。 */
  async register(folder: string, options?: { output?: boolean; owner?: string }): Promise<Asset[]> {
    return this.serial(async () => {
      if (!isAbsolute(folder)) throw new LibraryError("请提供本机绝对文件夹路径");
      let root: string;
      try {
        root = await realpath(folder);
        const info = await stat(root);
        if (!info.isDirectory()) throw new LibraryError("输入必须是文件夹");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new LibraryError("文件夹不存在", 404);
        throw err;
      }
      const found = await discover(root);
      if (found.length === 0) throw new LibraryError("文件夹未发现 PSD、Live2D 或 Spine 资源");
      const isOutput = Boolean(options?.output || this.isOutputFolder(root));
      // 重新登记是该目录的新快照，移除已经删除的入口，不能保留陈旧授权。
      const next = new Map(this.records);
      for (const [id, record] of next) {
        if (inside(root, record.asset.folder)) {
          if (options?.owner && !record.asset.example && record.asset.owner && record.asset.owner !== options.owner) {
            throw new LibraryError("该文件夹资源已归属其他用户", 403);
          }
          next.delete(id);
        }
      }
      for (const record of found) {
        if (isOutput) record.output = true;
        if (options?.owner && !record.asset.example) {
          record.asset.owner = options.owner;
        }
        next.set(record.asset.id, record);
      }
      await this.persist(next);
      this.records = next;
      return found.map((r) => structuredClone(r.asset));
    });
  }

  /** 浏览器文件夹上传必须携带相对路径，使用独立输入目录防止覆盖已存在的资源。 */
  async registerFiles(files: UploadFile[], owner?: string): Promise<Asset[]> {
    return this.serial(async () => {
      if (!files.length) throw new LibraryError("缺少上传文件");
      const paths = new Set<string>();
      for (const item of files) {
        if (!safeName(item.path) || paths.has(item.path)) throw new LibraryError(`上传路径非法或重复: ${item.path}`);
        paths.add(item.path);
      }
      const rawRoot = resolve(this.dataDir, "input", crypto.randomUUID());
      await mkdir(rawRoot, { recursive: true });
      const root = await realpath(rawRoot);
      try {
        for (const item of files) {
          const dest = resolve(root, item.path);
          await mkdir(dirname(dest), { recursive: true });
          const buf = await item.file.arrayBuffer();
          await writeFile(dest, new Uint8Array(buf), { flag: "wx" });
        }
        const found = await discover(root);
        if (found.length === 0) throw new LibraryError("上传文件中未发现可预览或可登记的 PSD、Live2D（model3/cmo3/can3）或 Spine 资源");
        const next = new Map(this.records);
        for (const record of found) {
          if (owner && !record.asset.example) {
            record.asset.owner = owner;
          }
          next.set(record.asset.id, record);
        }
        await this.persist(next);
        this.records = next;
        return found.map((r) => structuredClone(r.asset));
      } catch (err) {
        await rm(root, { recursive: true, force: true });
        throw err;
      }
    });
  }

  async get(id: string, owner?: string): Promise<Asset> {
    return this.serial(async () => {
      await this.reloadExamplesIfChanged();
      const record = this.records.get(id);
      if (!record) throw new LibraryError("资源不存在", 404);
      if (owner !== undefined && !record.asset.example && record.asset.owner !== owner) {
        throw new LibraryError("无权访问该资源", 403);
      }
      return structuredClone(record.asset);
    });
  }

  /** 只允许 PSD 作为项目输入，成品与原生 Spine 工程不能伪装成可编辑源图。 */
  async sourcePath(id: string, owner?: string): Promise<string> {
    const asset = await this.get(id, owner);
    if (asset.kind !== "psd") throw new LibraryError("该资源不是 PSD 项目输入");
    const root = await realpath(asset.folder);
    if (root !== asset.folder) throw new LibraryError("资源根目录已被替换", 403);
    return checkedFile(root, asset.entry);
  }

  /** 编辑源必须来自登记时的精确关联，运行包不能被误当成可编辑工程。 */
  async editablePath(id: string, owner?: string): Promise<string> {
    const asset = await this.get(id, owner);
    if (!asset.editableEntry) throw new LibraryError("仅运行包，没有明确关联的可编辑源工程");
    if (!/\.cmo3$/i.test(asset.editableEntry)) throw new LibraryError("不支持该编辑源格式");
    const explicit = this.records.get(id)!.editableSource;
    if (explicit) return checkedFile(dirname(explicit), basename(explicit));
    const root = await realpath(asset.folder);
    if (root !== asset.folder) throw new LibraryError("资源根目录已被替换", 403);
    return checkedFile(root, asset.editableEntry);
  }

  /** 白名单精确到单个引用文件，不能借同目录读取其他模型或私密 JSON。 */
  async file(id: string, path: string, owner?: string): Promise<ReturnType<typeof Bun.file>> {
    const asset = await this.get(id, owner);
    const record = this.records.get(id)!;
    if (!safeName(path)) throw new LibraryError("该文件未授权给此资源", 403);
    const root = await realpath(asset.folder);
    if (root !== asset.folder) throw new LibraryError("资源根目录已被替换", 403);
    if (record.compiledSource) return this.previewer.file(id, asset.folder, record.compiledSource, path);
    if (!record.files.includes(path)) throw new LibraryError("该文件未授权给此资源", 403);
    const actual = await checkedFile(root, path);
    return Bun.file(actual);
  }
}
