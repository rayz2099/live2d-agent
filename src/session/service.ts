import { copyFile, cp, mkdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { createDecomposeExtension } from "../agent/decompose-extension";
import type { ClientEvent } from "../agent/events";
import { AgentHost, type AgentDeps, type AgentRunState } from "../agent/host";
import type { RewindResult } from "../agent/rewind";
import { createSpineEditorExtension, renderSpineEditorSystemPrompt } from "../agent/spine-editor-extension";
import { DEFAULT_USER_NAME } from "../config";
import { DecomposeInpaintAdapter, DecomposeService } from "../decompose";
import { globalDecomposeAccelJobs } from "../decompose/accel-jobs";
import { globalDecomposePipelineJobs } from "../decompose/dag-pipeline";
import type { ExpandedMeshSyncNotice } from "../decompose/types";
import { createImageProvider } from "../inpaint/provider";
import { LibraryError } from "../library/inspect";
import { Live2dEditorBridge } from "../live2d-editor/bridge";
import {
  buildLive2dEditorExtensions,
  cloneLive2dEditorSourceOnly,
  copyLive2dEditorFull,
  openLive2dEditorAgentHost,
  publishPsdToLive2dEditor,
} from "../live2d-editor/session-helpers";
import { Live2dEditorStore } from "../live2d-editor/store";
import { Live2dEditorError } from "../live2d-editor/types";
import type { Logger } from "../log";
import { ToolCollector } from "../mcp/tool-collector";
import type { CloneMode } from "../mcp/types";
import { isRigStrategyId, type RigStrategyId } from "../rig-strategy";
import type { SettingsStore, StaleModelMigration } from "../settings/store";
import { buildPsdDocBlobUrl } from "../psd-doc/routes";
import { SpineEditorBridge } from "../spine-editor/bridge";
import { applyManifestToSnapshotOffline, syncPsdToEditor } from "../spine-editor/psd-sync";
import { SpineEditorStore } from "../spine-editor/store";
import { SpineEditorError } from "../spine-editor/types";
import { copyEditorAuxiliaryDirs } from "./copy-helpers";
import { SessionSettingsResolver } from "./settings-resolver";
import type { InputKind, ModelRef, ProjectEngine, ProjectSummary, SessionMeta, SessionPaths, SessionStore } from "./store";

export class ProjectBusyError extends Error {}

/** Live2D 交互式编辑器运行时：零 JVM 依赖，持有快照存储、WS-RPC 桥与编辑器工具集。 */
export interface Live2dEditorRuntime {
  engine: "live2d-editor";
  meta: SessionMeta;
  paths: SessionPaths;
  tools: ToolCollector;
}

/** Spine 交互式骨骼编辑器运行时：零 JVM 依赖，持有快照存储、WS-RPC 桥与编辑器工具集。 */
export interface SpineEditorRuntime {
  engine: "spine-editor";
  meta: SessionMeta;
  paths: SessionPaths;
  tools: ToolCollector;
}

export type ProjectRuntime = Live2dEditorRuntime | SpineEditorRuntime;

interface ExternalBusyState {
  count: number;
  phase: string;
  startedAt: number;
}

/**
 * 双编辑器会话编排服务：
 * - 运行时层（activateRuntime）：加载 live2d-editor / spine-editor 工程与工具集，不依赖 pi / JVM；
 * - 对话层（activateHost）：在配置了内置 provider 时按需装配 pi AgentHost；
 * - 事件总线与写锁：统一协调内置 Agent、外部 MCP Agent 与 Web 工作台的实时刷新与并发互斥。
 */
export class SessionService {
  private readonly runtimes = new Map<string, ProjectRuntime>();
  private readonly runtimeOpening = new Map<string, Promise<ProjectRuntime>>();
  private readonly live2dEditorHosts = new Map<string, AgentHost>();
  private readonly live2dEditorOpening = new Map<string, Promise<AgentHost>>();
  private readonly spineEditorHosts = new Map<string, AgentHost>();
  private readonly spineEditorOpening = new Map<string, Promise<AgentHost>>();
  private readonly decomposeServices = new Map<string, DecomposeService>();
  private readonly wsListeners = new Map<string, Set<(e: ClientEvent) => void>>();
  private readonly externalBusy = new Map<string, ExternalBusyState>();
  private readonly writeLocks = new Map<string, Promise<void>>();

  readonly live2dEditorStore: Live2dEditorStore;
  readonly live2dEditorBridge: Live2dEditorBridge;
  readonly spineEditorStore: SpineEditorStore;
  readonly spineEditorBridge: SpineEditorBridge;
  private readonly decomposeAdapter: DecomposeInpaintAdapter;
  private readonly resolver: SessionSettingsResolver;

  constructor(
    readonly store: SessionStore,
    private readonly deps: AgentDeps,
    private readonly log: Logger,
    private readonly dataDir?: string,
    readonly settingsStore?: SettingsStore,
  ) {
    this.live2dEditorStore = new Live2dEditorStore(store);
    this.live2dEditorBridge = new Live2dEditorBridge({ emitEvent: (id, evt) => this.emitEvent(id, evt) });
    this.spineEditorStore = new SpineEditorStore(store);
    this.spineEditorBridge = new SpineEditorBridge({
      emitEvent: (id, event) => this.emitEvent(id, event),
    });
    const inpaintLog = this.log.child("inpaint");
    const imgProv = createImageProvider(deps.cfg?.image, inpaintLog);
    this.decomposeAdapter = new DecomposeInpaintAdapter(imgProv);
    this.resolver = new SessionSettingsResolver(deps, settingsStore);
  }

  /** 是否已配置内置对话模型；未配置时工作台与 /mcp 照常运行，仅内置聊天返回明确提示。 */
  get hasBuiltInModel(): boolean {
    return Boolean(this.deps.cfg?.provider && this.deps.model);
  }

  /** 判断指定工程在所属用户 Settings 下是否具备可用的内置对话模型。 */
  async hasBuiltInModelForSession(id: string): Promise<boolean> {
    const meta = await this.store.get(id);
    return this.resolver.hasBuiltInModelForSession(meta);
  }

  /**
   * 校验并修复会话持久化的 modelRef：
   * - 原绑定 provider/model 仍有效时返回 null；
   * - 已失效且存在可用默认模型时，切换并持久化为当前默认模型，同时刷新空闲缓存；
   * - 已失效且当前无任何可用模型时，清除悬空 modelRef 以便进入无模型编辑态。
   */
  async reconcileSessionModel(id: string): Promise<StaleModelMigration | null> {
    if (!this.settingsStore) return null;
    const meta = await this.store.get(id);
    const owner = meta.owner ?? DEFAULT_USER_NAME;
    const resolved = await this.settingsStore.resolveProviderForSession(owner, meta.modelRef);
    const migration = resolved.migration;
    if (!migration) return null;

    if (meta.modelRef) {
      await this.store.setModelRef(id, migration.nextRef);
      const rt = this.runtimes.get(id);
      if (rt) {
        rt.meta = await this.store.get(id);
      }
      if (!this.isBusy(id) && !this.hasActiveDecomposeJob(id)) {
        this.decomposeServices.delete(id);
        const l2dHost = this.live2dEditorHosts.get(id);
        if (l2dHost) {
          l2dHost.dispose();
          this.live2dEditorHosts.delete(id);
        }
        const spineHost = this.spineEditorHosts.get(id);
        if (spineHost) {
          spineHost.dispose();
          this.spineEditorHosts.delete(id);
        }
      }
    }
    this.log.warn("项目原绑定模型提供方已失效，已自动调整", {
      sessionId: id,
      reason: migration.reason,
      previousRef: migration.previousRef,
      nextRef: migration.nextRef,
    });
    return migration;
  }

  /** 订阅指定工程的实时事件流（独立于 pi AgentHost，无内置模型时也能实时广播外部 MCP 更新）。 */
  subscribeEvents(id: string, fn: (e: ClientEvent) => void): () => void {
    let set = this.wsListeners.get(id);
    if (!set) {
      set = new Set();
      this.wsListeners.set(id, set);
    }
    set.add(fn);
    return () => {
      set?.delete(fn);
      if (set && set.size === 0) {
        this.wsListeners.delete(id);
      }
    };
  }

  /** 向当前订阅该工程的所有 WebSocket 客户端广播事件。 */
  emitEvent(id: string, event: ClientEvent): void {
    const set = this.wsListeners.get(id);
    if (!set || set.size === 0) return;
    for (const fn of set) {
      try {
        fn(event);
      } catch (err) {
        this.log.warn("推送会话事件失败", { sessionId: id, type: event.type, err });
      }
    }
  }

  isExternalBusy(id: string): boolean {
    return this.externalBusy.has(id);
  }

  /** 判断工程是否正被内置 Agent、外部 MCP Agent 或激活流程占用。 */
  isBusy(id: string): boolean {
    if (this.externalBusy.has(id)) return true;
    if (this.live2dEditorHosts.get(id)?.busy) return true;
    if (this.spineEditorHosts.get(id)?.busy) return true;
    if (
      this.runtimeOpening.has(id) ||
      this.live2dEditorOpening.has(id) ||
      this.spineEditorOpening.has(id)
    ) {
      return true;
    }
    return false;
  }

  /** 围绕外部 MCP 工具执行维护项目级写锁与实时广播。 */
  async runExternalTool<T>(
    id: string,
    toolLabel: string,
    mutating: boolean,
    fn: () => Promise<T>,
  ): Promise<T> {
    const runTracked = async (): Promise<T> => {
      if (this.live2dEditorHosts.get(id)?.busy || this.spineEditorHosts.get(id)?.busy) {
        throw new ProjectBusyError("内置 AI 正在执行修改，请等待或停止后再执行外部 Agent 操作");
      }
      const now = Date.now();
      const phase = `外部 Agent 执行 ${toolLabel}`;
      const existing = this.externalBusy.get(id);
      const startedAt = existing ? existing.startedAt : now;
      this.externalBusy.set(id, {
        count: (existing?.count ?? 0) + 1,
        phase,
        startedAt,
      });
      this.emitEvent(id, { type: "external_busy", busy: true, phase, startedAt });
      try {
        const result = await fn();
        if (mutating) {
          this.emitEvent(id, {
            type: "project_updated",
            reason: "mcp_tool",
            tool: toolLabel,
            at: Date.now(),
          });
        }
        return result;
      } finally {
        const cur = this.externalBusy.get(id);
        if (cur) {
          cur.count -= 1;
          if (cur.count <= 0) {
            this.externalBusy.delete(id);
            this.emitEvent(id, { type: "external_busy", busy: false, phase: "空闲", startedAt: null });
          }
        }
      }
    };

    if (!mutating) {
      return runTracked();
    }
    return this.withWriteLock(id, runTracked);
  }

  /** 按工程 ID 串行化写入操作，避免并发 MCP 调用交错污染同一工程状态。 */
  private async withWriteLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.writeLocks.get(id) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate);
    this.writeLocks.set(id, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.writeLocks.get(id) === tail) {
        this.writeLocks.delete(id);
      }
    }
  }

  /** 获取或按需创建会话隔离的拆图与编辑态 PSD 编排服务，供路由与双编辑器 Agent 共用。 */
  async getDecomposeService(id: string): Promise<DecomposeService> {
    const meta = await this.store.get(id);
    const cached = this.decomposeServices.get(id);
    if (cached) return cached;
    const paths = this.store.paths(id);
    const engine = meta.engine === "spine-editor" ? "spine-editor" : "live2d";
    const resolved = await this.resolver.resolveDecomposeConfig(meta);
    const svc = new DecomposeService({
      sessionId: id,
      sessionDir: paths.root,
      engine,
      getRigStrategy: async () => (await this.store.get(id)).rigStrategy,
      inpaintAdapter: resolved.imageConfig
        ? new DecomposeInpaintAdapter(createImageProvider(resolved.imageConfig, this.log.child("inpaint")))
        : this.decomposeAdapter,
      imageConfig: resolved.imageConfig,
      imageProviderSource: resolved.imageProviderSource,
      providerBaseUrl: resolved.providerBaseUrl,
      log: this.log.child("decompose"),
      accelerators: resolved.accelerators,
      dataDir: this.deps.cfg.dataDir,
      cacheDir: join(this.deps.cfg.dataDir, "cache", "decompose"),
      onPsdDocChanged: (ev) => {
        this.emitEvent(id, {
          type: "psd_doc_changed",
          revId: ev.revId,
          prevRevId: ev.prevRevId,
          summary: ev.summary,
          canvas: ev.canvas,
          changedLyids: ev.changedLyids,
          addedLyids: ev.addedLyids,
          removedLyids: ev.removedLyids,
          layers: ev.layers.map((l) => ({
            lyid: l.lyid,
            name: l.name,
            blobHash: l.blobHash,
            imageUrl: buildPsdDocBlobUrl(id, l.blobHash),
            left: l.left,
            top: l.top,
            width: l.width,
            height: l.height,
            opacity: l.opacity,
            visible: l.visible,
            blendMode: l.blendMode,
            groupPath: l.groupPath,
            orderIndex: l.orderIndex,
          })),
        });
      },
    });
    this.decomposeServices.set(id, svc);
    return svc;
  }

  /** 将编辑态 PSD 物化结果原子同步到当前会话所属编辑器。 */
  async publishDecomposedPsdDetailed(
    id: string,
    materializedPsdPath: string,
    opts?: { allowWhileBusy?: boolean },
  ): Promise<{ psdPath: string; expandedMeshes: ExpandedMeshSyncNotice[] }> {
    const meta = await this.store.get(id);
    const srcFile = Bun.file(materializedPsdPath);
    if (!(await srcFile.exists())) {
      throw new Error(`待发布 PSD 文件不存在: ${materializedPsdPath}`);
    }
    const bytes = await srcFile.bytes();

    const writeAtomicPsd = async (dstPath: string): Promise<void> => {
      await mkdir(dirname(dstPath), { recursive: true });
      const tmpPath = `${dstPath}.tmp-${crypto.randomUUID().slice(0, 8)}`;
      try {
        await Bun.write(tmpPath, bytes);
        await rename(tmpPath, dstPath);
      } catch (err) {
        await rm(tmpPath, { force: true }).catch(() => undefined);
        throw err;
      }
    };

    if (!opts?.allowWhileBusy && this.isBusy(id)) {
      throw new ProjectBusyError("AI 或外部 Agent 正在执行修改，请停止后再同步分层 PSD");
    }

    if (meta.engine === "spine-editor") {
      const dstPath = this.spineEditorStore.paths(id).sourcePsd;
      await writeAtomicPsd(dstPath);
      await this.updatePsdBytes(id, bytes.byteLength);
      const manifest = await syncPsdToEditor(id, this.store, this.spineEditorStore);
      if (!this.spineEditorBridge.getLeaseInfo(id).activeLeaseId) {
        const existing = (await this.spineEditorStore.exists(id))
          ? await this.spineEditorStore.readSnapshot(id)
          : null;
        const nextSnap = applyManifestToSnapshotOffline(existing, meta.name, manifest);
        await this.spineEditorStore.saveSnapshot(id, nextSnap);
      }
      this.emitEvent(id, {
        type: "project_updated",
        reason: "psd_published",
        tool: "decompose_publish",
        at: Date.now(),
      });
      return { psdPath: dstPath, expandedMeshes: [] };
    }

    const res = await publishPsdToLive2dEditor(id, bytes, this.store, this.live2dEditorStore, this.live2dEditorBridge);
    await this.updatePsdBytes(id, bytes.byteLength);
    return res;
  }

  async publishDecomposedPsd(
    id: string,
    materializedPsdPath: string,
    opts?: { allowWhileBusy?: boolean },
  ): Promise<string> {
    const res = await this.publishDecomposedPsdDetailed(id, materializedPsdPath, opts);
    return res.psdPath;
  }

  create(
    name: string,
    psd: Blob,
    psdName: string,
    kind: InputKind = "psd",
    rigStrategy?: RigStrategyId,
    opts?: { owner?: string; modelRef?: ModelRef; engine?: ProjectEngine },
  ): Promise<SessionMeta> {
    return this.store.create(name, psd, psdName, kind, rigStrategy, opts);
  }

  /** 切换项目绑定的对话模型并释放空闲 AgentHost，保留磁盘上下文供下一轮即时生效。 */
  async setProjectModel(id: string, modelRef: ModelRef | null): Promise<ProjectSummary> {
    if (this.isBusy(id)) {
      throw new ProjectBusyError("AI 或外部 Agent 正在执行修改，请停止后再切换模型");
    }
    const meta = await this.store.get(id);
    if (modelRef !== null) {
      await this.resolver.assertModelForUser(meta.owner ?? DEFAULT_USER_NAME, modelRef);
    }
    const summary = await this.store.setModelRef(id, modelRef);
    const rt = this.runtimes.get(id);
    if (rt) {
      rt.meta = await this.store.get(id);
    }
    const l2dHost = this.live2dEditorHosts.get(id);
    if (l2dHost) {
      l2dHost.dispose();
      this.live2dEditorHosts.delete(id);
    }
    const spineEditorHost = this.spineEditorHosts.get(id);
    if (spineEditorHost) {
      spineEditorHost.dispose();
      this.spineEditorHosts.delete(id);
    }
    this.emitEvent(id, { type: "project_updated", reason: "model_switched", at: Date.now() });
    return summary;
  }

  /** 用户保存 Settings 后清理其所有非忙碌工程的 AgentHost 与拆图缓存，使新配置下一轮生效。 */
  async invalidateIdleUserResources(username: string): Promise<void> {
    const ids = new Set([
      ...this.live2dEditorHosts.keys(),
      ...this.spineEditorHosts.keys(),
      ...this.decomposeServices.keys(),
    ]);
    for (const id of ids) {
      if (this.isBusy(id) || this.hasActiveDecomposeJob(id)) continue;
      let owner: string | undefined;
      try {
        owner = (await this.store.get(id)).owner ?? DEFAULT_USER_NAME;
      } catch {
        continue;
      }
      if (owner !== username) continue;
      this.decomposeServices.delete(id);
      const l2dHost = this.live2dEditorHosts.get(id);
      if (l2dHost) {
        l2dHost.dispose();
        this.live2dEditorHosts.delete(id);
      }
      const spineEditorHost = this.spineEditorHosts.get(id);
      if (spineEditorHost) {
        spineEditorHost.dispose();
        this.spineEditorHosts.delete(id);
      }
    }
  }

  /** 更新会话建模策略：运行中拒绝切换（409），避免同一轮工具链前后策略撕裂。 */
  async setRigStrategy(id: string, strategy: RigStrategyId | null): Promise<ProjectSummary> {
    if (strategy !== null && !isRigStrategyId(strategy)) {
      throw new LibraryError(`未知建模策略: ${String(strategy)}`, 400);
    }
    if (this.isBusy(id)) {
      throw new ProjectBusyError("AI 或外部 Agent 正在执行修改，请停止后再切换建模策略");
    }
    return this.store.setRigStrategy(id, strategy);
  }

  /** 判断项目是否存在正在运行的异步拆图流水线或加速器后台任务。 */
  hasActiveDecomposeJob(id: string): boolean {
    return Boolean(
      globalDecomposePipelineJobs.getActiveForSession(id) ||
      globalDecomposeAccelJobs.getActiveForSession(id),
    );
  }

  /** 将项目活跃的异步拆图后台任务汇总为统一运行态，供项目列表并发监控展示。 */
  private getActiveDecomposeRunState(id: string): AgentRunState | null {
    const pipeline = globalDecomposePipelineJobs.getActiveForSession(id);
    if (pipeline) {
      const parsed = Date.parse(pipeline.createdAt);
      const startedAt = Number.isFinite(parsed) ? parsed : null;
      const phaseLabels: Record<string, string> = {
        queued: "拆图流水线排队中",
        p1_body: "拆图 · P1 全身宏观拆层",
        p2_p3_head: "拆图 · P2 脸部 ∥ P3 头发",
        rear_hair_check: "拆图 · 后发覆盖专检",
        p4_eyes: "拆图 · P4 眼部精拆",
        commercial_parts: "拆图 · 商业变体拆层",
        postprocess_audit: "拆图 · 回填与质检",
        committing: "拆图 · 写入 PSD 修订",
      };
      return {
        busy: true,
        phase: phaseLabels[pipeline.phase] ?? `拆图 · ${pipeline.phase}`,
        startedAt,
      };
    }
    const accel = globalDecomposeAccelJobs.getActiveForSession(id);
    if (accel) {
      const parsed = Date.parse(accel.createdAt);
      const startedAt = Number.isFinite(parsed) ? parsed : null;
      const phaseLabels: Record<string, string> = {
        queued: "排队中",
        running: "推理中",
        importing: "导入图层",
      };
      const stage = phaseLabels[accel.phase] ?? accel.phase;
      const tag = accel.engine ?? accel.acceleratorName;
      return {
        busy: true,
        phase: tag ? `拆图加速 (${tag}) · ${stage}` : `拆图加速 · ${stage}`,
        startedAt,
      };
    }
    return null;
  }

  isActive(id: string): boolean {
    return (
      this.runtimes.has(id) ||
      this.live2dEditorHosts.has(id) ||
      this.spineEditorHosts.has(id) ||
      this.hasActiveDecomposeJob(id)
    );
  }

  /** 返回单个项目当前的实时运行态，覆盖内置 Agent、外部 MCP 与后台拆图任务。 */
  getRunState(id: string): AgentRunState {
    const ext = this.externalBusy.get(id);
    if (ext) {
      return { busy: true, phase: ext.phase, startedAt: ext.startedAt };
    }
    const l2dRun = this.live2dEditorHosts.get(id)?.getRunState();
    if (l2dRun?.busy) return l2dRun;
    const spineRun = this.spineEditorHosts.get(id)?.getRunState();
    if (spineRun?.busy) return spineRun;
    const decomposeRun = this.getActiveDecomposeRunState(id);
    if (decomposeRun) return decomposeRun;
    if (
      this.runtimeOpening.has(id) ||
      this.live2dEditorOpening.has(id) ||
      this.spineEditorOpening.has(id)
    ) {
      return { busy: true, phase: "正在激活工程…", startedAt: null };
    }
    return { busy: false, phase: "空闲", startedAt: null };
  }

  /** 撤销指定项目第 userMessageIndex 条（0-based）用户消息及其之后全部上下文；运行态直接拒绝。 */
  async rewindToUserMessage(id: string, userMessageIndex: number): Promise<RewindResult> {
    if (this.isBusy(id)) {
      throw new ProjectBusyError("请先停止当前生成后再回退");
    }
    const host = await this.activateHost(id);
    return host.rewindToUserMessage(userMessageIndex);
  }

  /** 激活编辑器运行时（零 JVM / pi 依赖），幂等且并发去重。 */
  async activateRuntime(id: string): Promise<ProjectRuntime> {
    const cur = this.runtimes.get(id);
    if (cur) return cur;
    const pending = this.runtimeOpening.get(id);
    if (pending) return pending;
    const job = this.openRuntime(id).finally(() => this.runtimeOpening.delete(id));
    this.runtimeOpening.set(id, job);
    return job;
  }

  /** 按需装配内置 pi AgentHost；未配置 provider 时由 AgentHost.openEngine 显式报错。 */
  async activateHost(id: string): Promise<AgentHost> {
    const meta = await this.store.get(id);
    if (meta.engine === "spine-editor") {
      return this.activateSpineEditorHost(id);
    }
    return this.activateLive2dEditorHost(id);
  }

  private async activateLive2dEditorHost(id: string): Promise<AgentHost> {
    const cur = this.live2dEditorHosts.get(id);
    if (cur) return cur;
    const pend = this.live2dEditorOpening.get(id);
    if (pend) return pend;
    const job = this.activateRuntime(id)
      .then(async (rt) => {
        if (rt.engine !== "live2d-editor") {
          throw new Live2dEditorError("工程不是 live2d-editor 引擎", 409, "ENGINE_MISMATCH");
        }
        rt.meta = await this.store.get(id);
        const host = await openLive2dEditorAgentHost({
          sessionId: rt.meta.id,
          sessionName: rt.meta.name,
          sessionRoot: rt.paths.root,
          dataDir: this.dataDir ?? this.deps.cfg?.dataDir ?? "",
          store: this.store,
          editorStore: this.live2dEditorStore,
          bridge: this.live2dEditorBridge,
          decomposeSvc: await this.getDecomposeService(rt.meta.id),
          onPublishPsd: (sid, p) => this.publishDecomposedPsdDetailed(sid, p, { allowWhileBusy: true }),
          agentDeps: this.deps,
          meta: rt.meta,
          paths: rt.paths,
          runtimeOverrides: await this.resolver.resolveAgentRuntime(rt.meta),
        });
        this.live2dEditorHosts.set(id, host);
        return host;
      })
      .finally(() => this.live2dEditorOpening.delete(id));
    this.live2dEditorOpening.set(id, job);
    return job;
  }

  private async activateSpineEditorHost(id: string): Promise<AgentHost> {
    const cur = this.spineEditorHosts.get(id);
    if (cur) return cur;
    const pending = this.spineEditorOpening.get(id);
    if (pending) return pending;
    const open = async () => {
      const rt = await this.activateRuntime(id);
      if (rt.engine !== "spine-editor") {
        throw new SpineEditorError("非骨骼编辑器工程不支持该对话激活", 409);
      }
      rt.meta = await this.store.get(id);
      const extensions = await this.buildSpineEditorWorkspaceExtensions(rt.meta, rt.paths);
      const hasPsdSource = await this.spineEditorStore.hasPsdSyncSource(id);
      const prompt = renderSpineEditorSystemPrompt({
        sessionName: rt.meta.name,
        rigStrategy: rt.meta.rigStrategy,
        hasPsdSource,
      });
      const runtimeOverrides = await this.resolver.resolveAgentRuntime(rt.meta);
      const host = await AgentHost.openEngine(
        this.deps,
        rt.meta,
        rt.paths,
        extensions,
        prompt,
        runtimeOverrides,
      );
      this.spineEditorHosts.set(id, host);
      return host;
    };
    const job = open().finally(() => this.spineEditorOpening.delete(id));
    this.spineEditorOpening.set(id, job);
    return job;
  }

  async deactivate(id: string): Promise<void> {
    this.decomposeServices.delete(id);
    this.externalBusy.delete(id);
    const pendingRt = this.runtimeOpening.get(id);
    if (pendingRt) await pendingRt.catch(() => undefined);
    const pendingLive = this.live2dEditorOpening.get(id);
    if (pendingLive) await pendingLive.catch(() => undefined);
    const pendingSpineEditor = this.spineEditorOpening.get(id);
    if (pendingSpineEditor) await pendingSpineEditor.catch(() => undefined);

    const spineEditorHost = this.spineEditorHosts.get(id);
    if (spineEditorHost) {
      spineEditorHost.dispose();
      this.spineEditorHosts.delete(id);
    }
    this.spineEditorBridge.clearProject(id);
    const l2dHost = this.live2dEditorHosts.get(id);
    if (l2dHost) {
      l2dHost.dispose();
      this.live2dEditorHosts.delete(id);
    }
    this.live2dEditorBridge.clearProject(id);
    this.runtimes.delete(id);
  }

  async shutdown(): Promise<void> {
    const ids = new Set([
      ...this.runtimes.keys(),
      ...this.runtimeOpening.keys(),
      ...this.live2dEditorHosts.keys(),
      ...this.live2dEditorOpening.keys(),
      ...this.spineEditorHosts.keys(),
      ...this.spineEditorOpening.keys(),
    ]);
    await Promise.all([...ids].map((id) => this.deactivate(id)));
  }

  /** 克隆工程：source_only 仅克隆源输入与附件，full 复制完整编辑状态。 */
  async cloneProject(sourceId: string, opts?: { name?: string; mode?: CloneMode }): Promise<SessionMeta> {
    const src = await this.store.get(sourceId);
    const mode: CloneMode = opts?.mode ?? "source_only";
    const targetName = opts?.name?.trim() || `${src.name}（副本）`;
    if (mode === "full") {
      return this.copy(sourceId, targetName);
    }
    if (src.engine === "spine-editor") {
      const meta = await this.store.cloneFromSource(sourceId, { name: targetName });
      const srcEditorDir = this.spineEditorStore.paths(sourceId);
      const dstEditorDir = this.spineEditorStore.paths(meta.id);
      try {
        await mkdir(dstEditorDir.root, { recursive: true });
        if (await Bun.file(srcEditorDir.sourcePsd).exists()) {
          await copyFile(srcEditorDir.sourcePsd, dstEditorDir.sourcePsd);
          const manifest = await syncPsdToEditor(meta.id, this.store, this.spineEditorStore);
          const snap = applyManifestToSnapshotOffline(null, meta.name, manifest);
          await this.spineEditorStore.saveSnapshot(meta.id, snap);
        } else if ((meta.inputKind ?? "psd") === "psd" && (await Bun.file(this.store.inputPath(meta)).exists())) {
          const manifest = await syncPsdToEditor(meta.id, this.store, this.spineEditorStore);
          const snap = applyManifestToSnapshotOffline(null, meta.name, manifest);
          await this.spineEditorStore.saveSnapshot(meta.id, snap);
        } else {
          await this.spineEditorStore.initializeEmpty(meta.id, meta.name);
        }
        return meta;
      } catch (err) {
        await rm(this.store.paths(meta.id).root, { recursive: true, force: true });
        throw err;
      }
    }
    return cloneLive2dEditorSourceOnly(sourceId, targetName, this.store, this.live2dEditorStore);
  }

  /** 完整复制编辑器工程目录及附属状态。 */
  async copy(id: string, name: string): Promise<SessionMeta> {
    const src = await this.store.get(id);
    if (this.isBusy(id) || this.hasActiveDecomposeJob(id)) {
      throw new ProjectBusyError("项目正在制作，请停止当前执行后再保存或复制");
    }
    if (src.engine === "spine-editor") {
      const srcPaths = this.store.paths(id);
      const srcEditorDir = this.spineEditorStore.paths(id).root;
      await this.spineEditorStore.ensureSnapshot(id);
      const srcInputPath = this.store.inputPath(src);
      const srcInput = Bun.file(srcInputPath);
      const inputBlob = (await srcInput.exists()) ? srcInput : new Blob([]);
      const inputKind = src.inputKind ?? "psd";
      const meta = await this.store.create(name, inputBlob, src.psdName, inputKind, src.rigStrategy, {
        ...(src.owner !== undefined ? { owner: src.owner } : {}),
        ...(src.modelRef !== undefined ? { modelRef: src.modelRef } : {}),
        engine: "spine-editor",
      });
      const dstPaths = this.store.paths(meta.id);
      const dstEditorDir = this.spineEditorStore.paths(meta.id).root;
      const srcThumbPath = join(srcPaths.root, "thumbnail.png");
      const dstThumbPath = join(dstPaths.root, "thumbnail.png");
      try {
        await cp(srcEditorDir, dstEditorDir, { recursive: true });
        await copyEditorAuxiliaryDirs(srcPaths.root, dstPaths.root);
        const srcThumb = Bun.file(srcThumbPath);
        if (await srcThumb.exists()) {
          await Bun.write(dstThumbPath, srcThumb);
        }
        meta.copiedFrom = id;
        await this.store.save(meta);
        return meta;
      } catch (err) {
        await rm(dstPaths.root, { recursive: true, force: true });
        throw err;
      }
    }
    return copyLive2dEditorFull(src, name, this.store, this.live2dEditorStore);
  }

  /** 先停用活跃引擎与 AI 会话，再将项目目录移入回收站。 */
  async trashProject(id: string): Promise<ProjectSummary> {
    if (this.isBusy(id) || this.hasActiveDecomposeJob(id)) {
      throw new ProjectBusyError("项目正在执行 AI 或外部 Agent 任务，请停止后再移入回收站");
    }
    if (this.isActive(id)) {
      await this.deactivate(id);
    }
    this.decomposeServices.delete(id);
    return this.store.trash(id);
  }

  renameProject(id: string, name: string): Promise<ProjectSummary> {
    const trimmed = typeof name === "string" ? name.trim() : "";
    if (!trimmed || trimmed.length > 120) {
      throw new LibraryError("请输入 1~120 字的项目名称", 400);
    }
    return this.store.rename(id, trimmed);
  }

  restoreProject(id: string): Promise<ProjectSummary> {
    return this.store.restore(id);
  }

  private async updatePsdBytes(id: string, bytes: number): Promise<void> {
    const latest = await this.store.get(id);
    latest.psdBytes = bytes;
    await this.store.save(latest);
  }

  private async buildSpineEditorWorkspaceExtensions(
    meta: SessionMeta,
    paths: SessionPaths,
  ): Promise<ExtensionFactory[]> {
    const id = meta.id;
    const resolvedDataDir = this.dataDir ?? this.deps.cfg?.dataDir ?? dirname(dirname(paths.root));
    const editorExt = createSpineEditorExtension({
      sessionId: id,
      sessionName: meta.name,
      sessionRoot: paths.root,
      dataDir: resolvedDataDir,
      store: this.store,
      editorStore: this.spineEditorStore,
      bridge: this.spineEditorBridge,
    });
    const decomposeSvc = await this.getDecomposeService(id);
    const decomposeExt = createDecomposeExtension({
      sessionId: id,
      service: decomposeSvc,
      onPublishToEngine: (sid, p) => this.publishDecomposedPsdDetailed(sid, p, { allowWhileBusy: true }),
    });
    return [editorExt, decomposeExt];
  }

  private async openRuntime(id: string): Promise<ProjectRuntime> {
    const meta = await this.store.get(id);
    const paths = this.store.paths(id);
    if (meta.engine === "spine-editor" || meta.inputKind === "spine-editor") {
      await this.spineEditorStore.ensureSnapshot(id);
      const extensions = await this.buildSpineEditorWorkspaceExtensions(meta, paths);
      const tools = new ToolCollector().collect(extensions);
      const rt: SpineEditorRuntime = { engine: "spine-editor", meta, paths, tools };
      this.runtimes.set(id, rt);
      this.log.info("骨骼编辑器运行时已激活", { sessionId: id, toolCount: tools.names().length });
      return rt;
    }

    await this.live2dEditorStore.ensureSnapshot(id);
    const exts = buildLive2dEditorExtensions({
      sessionId: meta.id,
      sessionName: meta.name,
      sessionRoot: paths.root,
      dataDir: this.dataDir ?? this.deps.cfg?.dataDir ?? "",
      store: this.store,
      editorStore: this.live2dEditorStore,
      bridge: this.live2dEditorBridge,
      decomposeSvc: await this.getDecomposeService(meta.id),
      onPublishPsd: (sid, p) => this.publishDecomposedPsdDetailed(sid, p, { allowWhileBusy: true }),
    });
    const tools = new ToolCollector().collect(exts);
    const rt: Live2dEditorRuntime = { engine: "live2d-editor", meta, paths, tools };
    this.runtimes.set(id, rt);
    this.log.info("Live2D 编辑器运行时已激活", { sessionId: id, toolCount: tools.names().length });
    return rt;
  }
}
