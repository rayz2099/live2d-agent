import { copyFile, cp, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { isRigStrategyId, type RigStrategyId } from "../rig-strategy";
import type { Reasoning } from "../config";

/** 项目绑定的对话模型引用；与用户 Settings 中的 providerId/modelId 对应，可选覆盖推理强度。 */
export interface ModelRef {
  providerId: string;
  modelId: string;
  reasoning?: Reasoning;
}

export type ProjectEngine = "live2d-editor" | "spine-editor";

/** 会话元数据，持久化为 session.yaml；引擎已收敛为 live2d-editor 与 spine-editor。 */
export interface SessionMeta {
  id: string;
  name: string;
  createdAt: string;
  psdName: string;
  psdBytes: number;
  engine?: ProjectEngine;
  inputKind?: "psd" | "cmo3" | "live2d-editor" | "spine-editor";
  rigStrategy?: RigStrategyId;
  owner?: string;
  modelRef?: ModelRef;
  lastOpenedAt?: string;
  copiedFrom?: string;
  trashedAt?: string;
}

export type InputKind = NonNullable<SessionMeta["inputKind"]>;

/** 产品统一呈现项目；时间来自真实工作文件，不把旧导出冒充当前工程。 */
export interface ProjectSummary extends SessionMeta {
  savedAt: string | null;
  lastExportAt: string | null;
  thumbnail: boolean;
  /** 当前会话是否已在内存中激活（可选，由运行态接口补充）。 */
  active?: boolean;
  /** 当前项目是否有 AI 任务正在运行（用于列表页并行运行态展示）。 */
  running?: boolean;
  /** 正在运行时的当前阶段文案（如「思考中」「执行 rig_run_one」）。 */
  runPhase?: string;
  /** 本轮 AI 任务开始时间戳（毫秒），供前端持续准确计时。 */
  runStartedAt?: number | null;
  /** 服务端计算的本轮已耗时（毫秒），避免客户端时钟偏差。 */
  runElapsedMs?: number;
}

/** 会话目录布局集中定义，其他模块只通过它取路径，避免各处拼字符串导致目录结构漂移。 */
export interface SessionPaths {
  root: string;
  meta: string;
  psd: string;
  pi: string;
  memory: string;
  attachments: string;
  generations: string;
  psdState: string;
}

export class SessionNotFound extends Error {}

const ID_RE = /^\d{8}-\d{6}-[0-9a-f]{4}$/;

/** 时间前缀让目录按创建顺序排列，随机后缀避免同一秒内冲突。 */
function newId(now: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  const d = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}`;
  const t = `${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  const rand = Buffer.from(crypto.getRandomValues(new Uint8Array(2))).toString("hex");
  return `${d}-${t}-${rand}`;
}

/** 项目的磁盘仓储；沿用会话目录兼容历史身份，不把目录布局宣称为文件系统沙箱。 */
export class SessionStore {
  constructor(private readonly root: string) {}

  private trashRoot(): string {
    return join(this.root, ".trash");
  }

  private buildPaths(baseRoot: string, id: string): SessionPaths {
    if (!ID_RE.test(id)) throw new SessionNotFound(`非法会话 ID: ${id}`);
    const root = join(baseRoot, id);
    return {
      root,
      meta: join(root, "session.yaml"),
      psd: join(root, "input.psd"),
      pi: join(root, "pi"),
      memory: join(root, "memory.md"),
      attachments: join(root, "attachments"),
      generations: join(root, "generations"),
      psdState: join(root, "psd-state.json"),
    };
  }

  paths(id: string): SessionPaths {
    return this.buildPaths(this.root, id);
  }

  trashPaths(id: string): SessionPaths {
    return this.buildPaths(this.trashRoot(), id);
  }

  /** 旧会话没有 inputKind 时明确按原有 PSD 结构解释，不迁移或覆盖已有工程。 */
  inputPath(meta: SessionMeta): string {
    const kind = meta.inputKind === undefined ? "psd" : meta.inputKind;
    return join(this.paths(meta.id).root, `input.${kind}`);
  }

  /** 新项目只复制明确选定的输入，参考运行包和聊天记录不会隐式进入上下文。 */
  async create(
    name: string,
    psd: Blob,
    psdName: string,
    kind: InputKind = "psd",
    rigStrategy?: RigStrategyId,
    opts?: { owner?: string; modelRef?: ModelRef; engine?: ProjectEngine },
  ): Promise<SessionMeta> {
    if (rigStrategy !== undefined && !isRigStrategyId(rigStrategy)) {
      throw new Error(`未知建模策略: ${String(rigStrategy)}`);
    }
    const id = newId(new Date());
    const p = this.paths(id);
    await mkdir(p.attachments, { recursive: true });
    await mkdir(p.pi, { recursive: true });
    const meta: SessionMeta = { id, name, createdAt: new Date().toISOString(), psdName, psdBytes: psd.size };
    meta.engine = opts?.engine ?? (kind === "spine-editor" ? "spine-editor" : "live2d-editor");
    if (kind !== "psd") meta.inputKind = kind;
    if (rigStrategy !== undefined) meta.rigStrategy = rigStrategy;
    if (opts?.owner) meta.owner = opts.owner;
    if (opts?.modelRef) {
      meta.modelRef = {
        providerId: opts.modelRef.providerId,
        modelId: opts.modelRef.modelId,
        ...(opts.modelRef.reasoning !== undefined ? { reasoning: opts.modelRef.reasoning } : {}),
      };
    }
    const input = this.inputPath(meta);
    await Bun.write(input, psd);
    await this.save(meta);
    return meta;
  }

  /**
   * 仅克隆源项目的原始输入文件与附件（不继承历史建模修改、work.psd2live 或对话记录），
   * 使用文件系统级 copyFile 避免数百 MB 的大 PSD 读入内存。
   */
  async cloneFromSource(
    sourceId: string,
    opts?: { name?: string; owner?: string; modelRef?: ModelRef },
  ): Promise<SessionMeta> {
    const srcMeta = await this.get(sourceId);
    const srcPaths = this.paths(sourceId);
    const srcInput = this.inputPath(srcMeta);
    const srcFile = Bun.file(srcInput);
    if (!(await srcFile.exists())) {
      throw new Error(`源工程缺少原始输入文件: ${srcInput}`);
    }
    const srcStat = await stat(srcInput);
    const id = newId(new Date());
    const dstPaths = this.paths(id);
    const cloneName = opts?.name?.trim() || `${srcMeta.name}（副本）`;
    const owner = opts?.owner ?? srcMeta.owner;
    const modelRef = opts?.modelRef ?? srcMeta.modelRef;
    const meta: SessionMeta = {
      id,
      name: cloneName,
      createdAt: new Date().toISOString(),
      psdName: srcMeta.psdName,
      psdBytes: srcStat.size,
      engine:
        srcMeta.engine ?? (srcMeta.inputKind === "spine-editor" ? "spine-editor" : "live2d-editor"),
      ...(srcMeta.inputKind !== undefined ? { inputKind: srcMeta.inputKind } : {}),
      ...(srcMeta.rigStrategy !== undefined ? { rigStrategy: srcMeta.rigStrategy } : {}),
      ...(owner !== undefined ? { owner } : {}),
      ...(modelRef !== undefined
        ? {
            modelRef: {
              providerId: modelRef.providerId,
              modelId: modelRef.modelId,
              ...(modelRef.reasoning !== undefined ? { reasoning: modelRef.reasoning } : {}),
            },
          }
        : {}),
      copiedFrom: sourceId,
    };

    try {
      await mkdir(dstPaths.attachments, { recursive: true });
      await mkdir(dstPaths.pi, { recursive: true });
      const dstInput = this.inputPath(meta);
      await copyFile(srcInput, dstInput);
      // 若源工程附带参考图/参考视频附件目录，一并保留供新工程参考，不复制任何建模状态文件。
      try {
        const entries = await readdir(srcPaths.attachments);
        if (entries.length > 0) {
          await cp(srcPaths.attachments, dstPaths.attachments, { recursive: true });
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      await this.save(meta);
      return meta;
    } catch (err) {
      await rm(dstPaths.root, { recursive: true, force: true });
      throw err;
    }
  }

  /** 最近打开时间独立于保存时间，浏览项目不会伪造工程修改。 */
  async touch(id: string): Promise<SessionMeta> {
    const meta = await this.get(id);
    meta.lastOpenedAt = new Date().toISOString();
    await this.save(meta);
    return meta;
  }

  /** 只接受明确不存在的文件；权限或磁盘错误必须暴露，不能伪装成“尚未保存”。 */
  private async modified(path: string): Promise<string | null> {
    try {
      const info = await stat(path);
      return info.mtime.toISOString();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  /** 使用恢复检查点和工程归档的真实时间；导出时间只读取专用交付目录。 */
  private async summaryAt(meta: SessionMeta, baseRoot: string): Promise<ProjectSummary> {
    const p = this.buildPaths(baseRoot, meta.id);
    const savePaths =
      meta.engine === "spine-editor"
        ? [join(p.root, "spine-editor", "project.json")]
        : [join(p.root, "live2d-editor", "project.json")];
    const times = await Promise.all(savePaths.map(path => this.modified(path)));
    const saved = times.filter((t): t is string => t !== null).sort();
    const thumb = Bun.file(join(p.root, "thumbnail.png"));
    return { ...meta, savedAt: saved.length ? saved[saved.length - 1]! : null,
      lastExportAt: await this.modified(join(p.root, "output", "export.json")), thumbnail: await thumb.exists() };
  }

  summary(meta: SessionMeta): Promise<ProjectSummary> {
    return this.summaryAt(meta, this.root);
  }

  /** 按打开/保存活动排序，而不是把创建时间排序标成“最近编辑”。 */
  async recent(owner?: string): Promise<ProjectSummary[]> {
    const metas = await this.list(owner);
    const items = await Promise.all(metas.map((m) => this.summary(m)));
    const activity = (m: ProjectSummary) => [m.createdAt, m.lastOpenedAt, m.savedAt].filter((t): t is string => typeof t === "string").sort().at(-1)!;
    return items.sort((a, b) => activity(b).localeCompare(activity(a)));
  }

  async get(id: string): Promise<SessionMeta> {
    const f = Bun.file(this.paths(id).meta);
    if (!(await f.exists())) throw new SessionNotFound(`会话不存在: ${id}`);
    return Bun.YAML.parse(await f.text()) as SessionMeta;
  }

  async list(owner?: string): Promise<SessionMeta[]> {
    await mkdir(this.root, { recursive: true });
    const ids = (await readdir(this.root)).filter((n) => ID_RE.test(n)).sort().reverse();
    const metas = await Promise.all(ids.map((id) => this.get(id)));
    return owner === undefined ? metas : metas.filter((m) => m.owner === owner);
  }

  async save(meta: SessionMeta): Promise<void> {
    await Bun.write(this.paths(meta.id).meta, Bun.YAML.stringify(meta, null, 2));
  }

  async getTrashed(id: string): Promise<SessionMeta> {
    const f = Bun.file(this.trashPaths(id).meta);
    if (!(await f.exists())) throw new SessionNotFound(`回收站中不存在项目: ${id}`);
    return Bun.YAML.parse(await f.text()) as SessionMeta;
  }

  /** 更新主区项目的展示名称并持久化，保留创建时间、打开时间、保存时间与目录 ID。 */
  async rename(id: string, name: string): Promise<ProjectSummary> {
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > 120) {
      throw new Error("请输入 1~120 字的项目名称");
    }
    const meta = await this.get(id);
    meta.name = trimmed;
    await this.save(meta);
    return this.summary(meta);
  }

  /** 将项目目录原子移入 .trash 软删除区，保留原始输入与工作进度以便随时恢复。 */
  async trash(id: string): Promise<ProjectSummary> {
    const meta = await this.get(id);
    meta.trashedAt = new Date().toISOString();
    await this.save(meta);
    await mkdir(this.trashRoot(), { recursive: true });
    await rename(this.paths(id).root, this.trashPaths(id).root);
    return this.summaryAt(meta, this.trashRoot());
  }

  /** 读取回收站中的所有项目，按移入回收站时间倒序排列；传入 owner 时仅返回该用户所属项目。 */
  async listTrash(owner?: string): Promise<ProjectSummary[]> {
    const dir = this.trashRoot();
    await mkdir(dir, { recursive: true });
    const ids = (await readdir(dir)).filter((n) => ID_RE.test(n));
    const metas = await Promise.all(ids.map((id) => this.getTrashed(id)));
    const filtered = owner === undefined ? metas : metas.filter((m) => m.owner === owner);
    const items = await Promise.all(filtered.map((m) => this.summaryAt(m, dir)));
    return items.sort((a, b) => (b.trashedAt ?? b.createdAt).localeCompare(a.trashedAt ?? a.createdAt));
  }

  /** 将回收站中的项目移回主会话目录并清除软删除标记。 */
  async restore(id: string): Promise<ProjectSummary> {
    const meta = await this.getTrashed(id);
    const { trashedAt: _, ...rest } = meta;
    await Bun.write(this.trashPaths(id).meta, Bun.YAML.stringify(rest, null, 2));
    await mkdir(this.root, { recursive: true });
    await rename(this.trashPaths(id).root, this.paths(id).root);
    return this.summary(rest);
  }

  /** 更新或清除项目持久化建模策略；非法策略 ID 显式抛错，杜绝静默回退。 */
  async setRigStrategy(id: string, strategy: RigStrategyId | null): Promise<ProjectSummary> {
    if (strategy !== null && !isRigStrategyId(strategy)) {
      throw new Error(`未知建模策略: ${String(strategy)}`);
    }
    const meta = await this.get(id);
    if (strategy === null) {
      delete meta.rigStrategy;
    } else {
      meta.rigStrategy = strategy;
    }
    await this.save(meta);
    return this.summary(meta);
  }

  /** 更新或清除项目绑定的对话模型引用，供工作台跨轮次模型切换持久化。 */
  async setModelRef(id: string, modelRef: ModelRef | null): Promise<ProjectSummary> {
    const meta = await this.get(id);
    if (modelRef === null) {
      delete meta.modelRef;
    } else {
      meta.modelRef = {
        providerId: modelRef.providerId,
        modelId: modelRef.modelId,
        ...(modelRef.reasoning !== undefined ? { reasoning: modelRef.reasoning } : {}),
      };
    }
    await this.save(meta);
    return this.summary(meta);
  }
}
