import { createEmptyProject } from "../../../packages/live2d-editor/src/core/model";
import { projectToRigIr, type RigIrJson } from "../../../packages/live2d-editor/src/core/rigIr";
import { viewportApi } from "../../../packages/live2d-editor/src/editor/viewport/Viewport";
import { assets } from "../../../packages/live2d-editor/src/store/assets";
import { docStore } from "../../../packages/live2d-editor/src/store/doc";
import type { ExportCubism53Options } from "../../../packages/live2d-editor/src/store/types";
import { uiStore } from "../../../packages/live2d-editor/src/store/ui";
import type { ChatController } from "../workbench/chat-model";
import {
  fetchL2dState,
  getOrCreateTabClientId,
  postCubism53Export,
  postHotRefreshAtlases,
  postL2dImport,
  postL2dSyncPsd,
  postMigrateToSourceLayers,
  postOptimizeAtlases,
  putL2dSnapshot,
  requestL2dLease,
  triggerFileDownload,
} from "./bridge-api";
import { buildL2dCanvasContext, executeL2dRpc, hydrateRigIrPayload, READONLY_L2D_OPS } from "./commands";
import { resolveAtlasPageLoadSpecs, runWithConcurrency, selectRenderAssetEntries } from "./commands/sync-ops";
import { txManager } from "./commands/transaction-ops";
import { applyLivePsdDocChanged, resolveSourceBlobUrl, type PsdDocChangedEventPayload } from "./live-layer-sync";
import { buildDefaultClipVideoOptions } from "./render-capture";
import { videoJobManager } from "./video-jobs";
import type {
  AgentLockState,
  EditorLeaseState,
  ExportCubism53Response,
  ExportVideoResponse,
  HotRefreshAtlasesResponse,
  ImportFileResponse,
  L2dCanvasContext,
  L2dCheckpointMeta,
  L2dCommandDeps,
  L2dRpcRequest,
  Live2dAssetMapEntry,
  Live2dEditorStageMode,
  Live2dProjectSnapshot,
  Live2dVideoFormat,
  OptimizeAtlasesResponse,
} from "./types";

export interface Live2dBridgeSnapshot {
  loading: boolean;
  hydrated: boolean;
  error: string;
  stageMode: Live2dEditorStageMode;
  lease: EditorLeaseState;
  agentLock: AgentLockState;
  canvasContext: L2dCanvasContext;
  checkpoints: L2dCheckpointMeta[];
  psdSyncAvailable: boolean;
  psdRevision?: string;
  saving: boolean;
  dirty: boolean;
  lastSavedAt: string | null;
  lastExport: ExportCubism53Response | null;
}

/** 协调 Live2D 交互式编辑器的工程水合、单写租约、WS-RPC 执行与自动防抖持久化。 */
export class Live2dEditorBridge {
  readonly clientId: string;
  private listeners = new Set<() => void>();
  private unsubDoc: (() => void) | null = null;
  private unsubUi: (() => void) | null = null;
  private contextTimer: number | null = null;
  private saveTimer: number | null = null;
  private disposed = false;
  private pendingRpc = new Map<string, AbortController>();
  private lastPushedContextJson = "";
  private lastSavedRevision = -1;
  private assetMap: Record<string, Live2dAssetMapEntry> = {};
  private imagesBaseUrl: string;
  private runtimeTarget: "Cubism50" | "Cubism53" = "Cubism53";
  private hydrationPromise: Promise<void> | null = null;
  private onPsdDocChangedHook: ((ev: PsdDocChangedEventPayload, notice?: { expandedBeyondMesh: string[]; protectedRemovedMeshes: Array<{ meshId: string; name: string; lyid: number }> }) => void) | null = null;
  private state: Live2dBridgeSnapshot;

  constructor(
    readonly projectId: string,
    private chat: ChatController,
  ) {
    this.clientId = getOrCreateTabClientId(projectId);
    this.imagesBaseUrl = `/api/live2d-editor/projects/${encodeURIComponent(projectId)}/images`;
    this.state = {
      loading: true,
      hydrated: false,
      error: "",
      stageMode: "editor",
      lease: { activeLeaseId: null, holderClientId: null, clientId: this.clientId, hasLease: false },
      agentLock: { locked: false },
      canvasContext: buildL2dCanvasContext("editor", false),
      checkpoints: [],
      psdSyncAvailable: false,
      saving: false,
      dirty: false,
      lastSavedAt: null,
      lastExport: null,
    };
  }

  getSnapshot = () => this.state;

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  private setState(patch: Partial<Live2dBridgeSnapshot>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((fn) => fn());
  }

  setStageMode(stageMode: Live2dEditorStageMode) {
    if (this.state.stageMode === stageMode) return;
    this.setState({ stageMode });
    this.pushCanvasContext(true);
    if (stageMode === "editor") window.setTimeout(() => viewportApi.frame(), 60);
  }

  /** 在图层工作台成功上传原画并初始化后，立即标记单源图层可用。 */
  markPsdSyncAvailable() {
    if (this.state.psdSyncAvailable) return;
    this.setState({ psdSyncAvailable: true });
  }

  /** 注册 psd_doc_changed 回调，用于驱动工作台状态提示与图层面板刷新。 */
  setOnPsdDocChanged(
    cb: ((ev: PsdDocChangedEventPayload, notice?: { expandedBeyondMesh: string[]; protectedRemovedMeshes: Array<{ meshId: string; name: string; lyid: number }> }) => void) | null,
  ) {
    this.onPsdDocChangedHook = cb;
  }

  async mount() {
    if (this.disposed) return;

    this.chat.setCanvasContextProvider(() => buildL2dCanvasContext(this.state.stageMode, this.state.agentLock.locked));
    this.chat.setWsBridge({
      onOpen: () => {
        this.chat.sendRaw({ type: "l2d_attach", clientId: this.clientId });
        this.pushCanvasContext(true);
      },
      onMessage: (msg) => this.handleWsMessage(msg),
      onClose: () => this.abortAllPending("WebSocket 连接已断开"),
    });

    this.unsubDoc = docStore.subscribe(() => {
      if (this.disposed) return;
      this.setState({ dirty: docStore.dirty });
      this.scheduleContextPush();
      if (this.state.hydrated && this.state.lease.hasLease && docStore.dirty && docStore.revision !== this.lastSavedRevision) {
        this.scheduleSave();
      }
    });

    let prevUi = uiStore.get();
    this.unsubUi = uiStore.subscribe(() => {
      if (this.disposed) return;
      const next = uiStore.get();
      // 播放期间仅 time 每帧变动，跳过 60fps 上下文序列化与定时器重置。
      const onlyTimeMoved =
        next.mode === prevUi.mode &&
        next.tool === prevUi.tool &&
        next.selection === prevUi.selection &&
        next.paramValues === prevUi.paramValues &&
        next.activeClipId === prevUi.activeClipId &&
        next.playing === prevUi.playing &&
        next.annotations === prevUi.annotations &&
        next.ghostProject === prevUi.ghostProject;
      prevUi = next;
      if (!onlyTimeMoved) this.scheduleContextPush();
    });

    this.hydrationPromise = this.loadInitialState();
    await this.hydrationPromise;
  }

  dispose() {
    this.disposed = true;
    this.abortAllPending("页面已离开");
    videoJobManager.cancelAllForProject(this.projectId, true);
    txManager.clearProject(this.projectId);
    if (this.contextTimer !== null) window.clearTimeout(this.contextTimer);
    if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
    this.unsubDoc?.();
    this.unsubUi?.();
    this.chat.setWsBridge(null);
    this.chat.setCanvasContextProvider(null);
    this.listeners.clear();
  }

  private async loadInitialState() {
    try {
      this.setState({ loading: true, error: "" });
      const data = await fetchL2dState(this.projectId);
      if (this.disposed) return;

      this.imagesBaseUrl = data.imagesBaseUrl || this.imagesBaseUrl;
      assets.clear();
      uiStore.patch({ ghostProject: null });

      const snap = data.snapshot;
      const snapEmpty =
        !snap ||
        (snap.project.meshes.length === 0 &&
          snap.project.parts.length === 0 &&
          Object.keys(snap.assetMap ?? {}).length === 0);

      let hydratedFromImport = false;
      if (snap && !snapEmpty) {
        this.runtimeTarget = snap.runtimeTarget ?? "Cubism53";
        this.assetMap = { ...snap.assetMap };
        await this.loadAssetMapTextures(snap.project, this.assetMap);
        if (this.disposed) return;
        docStore.replaceProject(snap.project);
      } else if (data.hasPendingImport) {
        const imported = await postL2dImport(this.projectId, {});
        if (!imported.rigIr) {
          throw new Error("待导入工程缺少 RigIR 数据");
        }
        hydratedFromImport = true;
        await hydrateRigIrPayload(
          imported.rigIr,
          imported.imagesBaseUrl || this.imagesBaseUrl,
          imported.images ?? [],
          { setAssetMap: (next) => { this.assetMap = next; } },
          undefined,
          imported.assetMap,
        );
        if (imported.psdRevision) {
          this.setState({ psdRevision: imported.psdRevision });
        }
      } else if (snap) {
        this.runtimeTarget = snap.runtimeTarget ?? "Cubism53";
        this.assetMap = { ...snap.assetMap };
        docStore.replaceProject(snap.project);
      } else {
        this.assetMap = {};
        docStore.replaceProject(createEmptyProject());
      }
      this.lastSavedRevision = docStore.revision;

      const curProj = docStore.get();
      // 切换工程时重置参数、选区与播放头，避免上一工程的动画时间或选区残留。
      const initialParams: Record<string, number> = {};
      for (const param of curProj.parameters) initialParams[param.id] = param.default;
      uiStore.patch({
        activeClipId: curProj.clips[0]?.id ?? null,
        time: 0,
        playing: false,
        selectedKeyframe: null,
        paramValues: initialParams,
        selection: {
          meshIds: [],
          deformerIds: [],
          partIds: [],
          glueId: null,
          parameterId: curProj.parameters[0]?.id ?? null,
          vertices: {},
          latticeIndices: {},
          highlightedIds: [],
        },
      });
      const defaultStage: Live2dEditorStageMode =
        !hydratedFromImport && curProj.meshes.length === 0 && curProj.deformers.length === 0 && data.psdSyncAvailable
          ? "decompose"
          : "editor";

      this.setState({
        loading: false,
        hydrated: true,
        stageMode: defaultStage,
        checkpoints: data.checkpoints ?? [],
        psdSyncAvailable: Boolean(data.psdSyncAvailable),
        psdRevision: snap?.psdRevision,
        lastSavedAt: snap?.updatedAt ?? null,
        dirty: false,
        canvasContext: buildL2dCanvasContext(defaultStage, false),
      });

      await this.acquireLease(false);
      if (hydratedFromImport && this.state.lease.hasLease) await this.flushSnapshot();
      this.pushCanvasContext(true);
      if (defaultStage === "editor") window.setTimeout(() => viewportApi.frame(), 80);
    } catch (err) {
      if (!this.disposed) this.setState({ loading: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  private async loadAssetMapTextures(
    project: Live2dProjectSnapshot["project"],
    map: Record<string, Live2dAssetMapEntry>,
  ) {
    // 4K 合图工程优先以 project.textures.pages[i].pngFile 为权威，避免 assetMap 缺失或滞留旧页名导致翅膀/发带纹理错位。
    const atlasSpecs = resolveAtlasPageLoadSpecs(project);
    if (atlasSpecs.length > 0) {
      await runWithConcurrency(atlasSpecs, 4, async (spec) => {
        const url = `${this.imagesBaseUrl}/${encodeURIComponent(spec.filename)}`;
        try {
          const asset = await assets.loadUrl(spec.pageKey, url);
          assets.set(spec.colonKey, asset.bitmap, url);
          if (spec.filename !== spec.pageKey) assets.set(spec.filename, asset.bitmap, url);
          if (spec.rawPngFile && spec.rawPngFile !== spec.filename && spec.rawPngFile !== spec.pageKey) {
            assets.set(spec.rawPngFile, asset.bitmap, url);
          }
          map[spec.pageKey] = {
            assetId: spec.filename,
            filename: spec.filename,
            width: spec.width,
            height: spec.height,
          };
        } catch {
          /* 单张纹理缺失不阻断工程加载，后续按需报错 */
        }
      });
      return;
    }

    const entries = selectRenderAssetEntries(project, map);
    await runWithConcurrency(entries, 4, async ([key, meta]) => {
      const blobUrl = resolveSourceBlobUrl(this.projectId, meta);
      const url = blobUrl ?? `${this.imagesBaseUrl}/${encodeURIComponent(meta.filename || meta.assetId)}`;
      try {
        const asset = await assets.loadUrl(meta.assetId, url);
        if (key !== meta.assetId) assets.set(key, asset.bitmap, url);
        if (meta.filename && meta.filename !== meta.assetId) assets.set(meta.filename, asset.bitmap, url);
      } catch {
        /* 单张纹理缺失不阻断工程加载，后续按需报错 */
      }
    });
  }

  /** 将存量 4K 合图工程无损切回直连 psd-doc 单源图层模式（自动创建检查点）。 */
  async migrateToSourceLayers(remeshMeshIds?: string[]) {
    if (!this.state.lease.hasLease && !(await this.acquireLease(true))) {
      throw new Error("未能取得写编辑权，无法迁移单源图层");
    }
    const snapshot: Live2dProjectSnapshot = {
      format: "live2d-editor",
      version: 1,
      runtimeTarget: this.runtimeTarget,
      project: docStore.get(),
      assetMap: this.assetMap,
      ...(this.state.psdRevision ? { psdRevision: this.state.psdRevision } : {}),
      updatedAt: new Date().toISOString(),
    };
    const res = await postMigrateToSourceLayers(this.projectId, {
      leaseId: this.state.lease.activeLeaseId,
      snapshot,
      ...(remeshMeshIds?.length ? { remeshMeshIds } : {}),
    });
    await this.loadAssetMapTextures(res.snapshot.project, res.snapshot.assetMap);
    for (const existingKey of assets.keys()) {
      if (/^page-\d+(\.png)?$/i.test(existingKey) || /^page:\d+$/i.test(existingKey)) {
        assets.remove(existingKey);
      }
    }
    this.assetMap = { ...res.snapshot.assetMap };
    docStore.replaceProject(res.snapshot.project, "切回单源图层模式");
    this.lastSavedRevision = docStore.revision;
    docStore.markSaved();
    this.setState({
      dirty: false,
      psdRevision: res.revision,
      checkpoints: res.checkpoints,
      lastSavedAt: res.snapshot.updatedAt,
    });
    viewportApi.invalidate();
    this.pushCanvasContext(true);
    return res;
  }

  /** UV 保持型 4K 图集无损热刷；开启 repackIfExpanded 时在扩边或增层场景自动切换为无损重排并保留全部绑骨/动画。 */
  async hotRefreshAtlases(
    targetLyids?: number[],
    rpcCallId?: string,
    opts?: { repackIfExpanded?: boolean; createMeshesForNew?: boolean; includeHidden?: boolean },
  ): Promise<HotRefreshAtlasesResponse> {
    if (!this.state.lease.hasLease && !(await this.acquireLease(true))) {
      throw new Error("未能取得写编辑权，无法热刷图集");
    }
    const curProj = docStore.get();
    const snapshot: Live2dProjectSnapshot = {
      format: "live2d-editor",
      version: 1,
      runtimeTarget: this.runtimeTarget,
      project: curProj,
      assetMap: this.assetMap,
      ...(this.state.psdRevision ? { psdRevision: this.state.psdRevision } : {}),
      updatedAt: new Date().toISOString(),
    };
    const res = await postHotRefreshAtlases(
      this.projectId,
      {
        leaseId: this.state.lease.activeLeaseId,
        snapshot,
        ...(targetLyids?.length ? { targetLyids } : {}),
        ...(opts?.repackIfExpanded ? { repackIfExpanded: true } : {}),
        ...(opts?.createMeshesForNew ? { createMeshesForNew: true } : {}),
        ...(opts?.includeHidden !== undefined ? { includeHidden: opts.includeHidden } : {}),
      },
      rpcCallId,
    );
    const baseUrl = res.imagesBaseUrl || this.imagesBaseUrl;
    this.imagesBaseUrl = baseUrl;
    const bust = Date.now();
    const targetProj = res.repacked && res.project ? res.project : curProj;
    const atlasSpecs = resolveAtlasPageLoadSpecs(targetProj);
    const dirtySet = new Set(res.updatedPageIndices);
    const toReload = res.repacked ? atlasSpecs : atlasSpecs.filter((s) => dirtySet.has(s.index));
    const validKeys = new Set<string>();
    for (const s of atlasSpecs) {
      validKeys.add(s.pageKey);
      validKeys.add(s.colonKey);
      validKeys.add(s.filename);
    }
    await runWithConcurrency(toReload, 4, async (spec) => {
      const url = `${baseUrl}/${encodeURIComponent(spec.filename)}?v=${bust}`;
      const loaded = await assets.loadUrl(spec.pageKey, url);
      assets.set(spec.colonKey, loaded.bitmap, url);
      if (spec.filename !== spec.pageKey) assets.set(spec.filename, loaded.bitmap, url);
      if (spec.rawPngFile && spec.rawPngFile !== spec.filename && spec.rawPngFile !== spec.pageKey) {
        assets.set(spec.rawPngFile, loaded.bitmap, url);
      }
    });
    if (res.repacked && res.project) {
      for (const existingKey of assets.keys()) {
        if ((/^page-\d+(\.png)?$/i.test(existingKey) || /^page:\d+$/i.test(existingKey)) && !validKeys.has(existingKey)) {
          assets.remove(existingKey);
        }
      }
      this.assetMap = { ...res.assetMap };
      docStore.replaceProject(res.project, "PSD 扩边/增层无损重排图集");
      this.lastSavedRevision = docStore.revision;
      docStore.markSaved();
      this.setState({
        dirty: false,
        psdRevision: res.revision,
        lastSavedAt: new Date().toISOString(),
      });
    } else {
      this.assetMap = { ...res.assetMap };
      this.setState({
        psdRevision: res.revision,
        lastSavedAt: new Date().toISOString(),
      });
    }
    viewportApi.invalidate();
    this.pushCanvasContext(true);
    return res;
  }

  async importFile(file: File, preset?: "minimal" | "default" | "full"): Promise<ImportFileResponse> {
    if (!this.state.lease.hasLease && !(await this.acquireLease(true))) {
      throw new Error("未能取得写编辑权，无法导入文件");
    }
    const imported = await postL2dImport(this.projectId, { file, preset });
    if (imported.importedKind === "image" || imported.stageMode === "decompose") {
      this.setState({ psdSyncAvailable: true });
      this.setStageMode("decompose");
      this.pushCanvasContext(true);
      return imported;
    }
    if (!imported.rigIr) {
      throw new Error("导入结果缺少 RigIR 数据");
    }
    await hydrateRigIrPayload(
      imported.rigIr,
      imported.imagesBaseUrl || this.imagesBaseUrl,
      imported.images ?? [],
      { setAssetMap: (next) => { this.assetMap = next; } },
      `导入 ${file.name}`,
      imported.assetMap,
    );
    this.setStageMode("editor");
    this.pushCanvasContext(true);
    await this.flushSnapshot(`导入 ${file.name}`);
    return imported;
  }

  async acquireLease(force = false): Promise<boolean> {
    const data = await requestL2dLease(this.projectId, this.clientId, force);
    const granted = Boolean(data.granted || data.holderClientId === this.clientId);
    this.setState({
      lease: {
        activeLeaseId: data.leaseId ?? null,
        holderClientId: data.holderClientId ?? null,
        clientId: this.clientId,
        hasLease: granted,
        reason: granted ? undefined : "其他标签页正在编辑",
      },
    });
    if (force && granted) this.chat.sendRaw({ type: "l2d_attach", clientId: this.clientId, forceLease: true });
    return granted;
  }

  private scheduleContextPush() {
    if (this.contextTimer !== null) window.clearTimeout(this.contextTimer);
    this.contextTimer = window.setTimeout(() => {
      this.contextTimer = null;
      this.pushCanvasContext(false);
    }, 150);
  }

  private pushCanvasContext(force: boolean) {
    const ctx = buildL2dCanvasContext(this.state.stageMode, this.state.agentLock.locked);
    const serialized = JSON.stringify(ctx);
    if (!force && serialized === this.lastPushedContextJson) return;
    this.lastPushedContextJson = serialized;
    this.setState({ canvasContext: ctx });
    this.chat.sendRaw({ type: "l2d_context", context: ctx });
  }

  private scheduleSave() {
    if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = null;
      void this.flushSnapshot();
    }, 650);
  }

  async flushSnapshot(checkpointLabel?: string): Promise<boolean> {
    if (!this.state.hydrated || !this.state.lease.hasLease || !this.state.lease.activeLeaseId) return false;
    if (this.saveTimer !== null) {
      window.clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    const targetRev = docStore.revision;
    const snapshot: Live2dProjectSnapshot = {
      format: "live2d-editor",
      version: 1,
      runtimeTarget: this.runtimeTarget,
      project: docStore.get(),
      assetMap: this.assetMap,
      ...(this.state.psdRevision ? { psdRevision: this.state.psdRevision } : {}),
      updatedAt: new Date().toISOString(),
    };
    this.setState({ saving: true });
    try {
      const res = await putL2dSnapshot(this.projectId, this.state.lease.activeLeaseId, snapshot, checkpointLabel);
      if (res.conflict) {
        this.setState({
          saving: false,
          lease: { ...this.state.lease, holderClientId: res.holderClientId, hasLease: false, reason: "编辑租约已被其他标签页接管" },
        });
        return false;
      }
      this.lastSavedRevision = targetRev;
      if (docStore.revision === targetRev) {
        docStore.markSaved();
        this.setState({
          saving: false,
          dirty: false,
          lastSavedAt: res.updatedAt,
          ...(res.checkpoints ? { checkpoints: res.checkpoints } : {}),
        });
      } else {
        // 保存请求飞行期间文档又发生了新变更，保持 dirty 并补排一次防抖保存。
        this.setState({
          saving: false,
          dirty: docStore.dirty,
          lastSavedAt: res.updatedAt,
          ...(res.checkpoints ? { checkpoints: res.checkpoints } : {}),
        });
        this.scheduleSave();
      }
      return true;
    } catch (err) {
      this.setState({ saving: false, error: err instanceof Error ? err.message : String(err) });
      return false;
    }
  }

  async saveCheckpoint(label?: string): Promise<boolean> {
    if (!this.state.lease.hasLease && !(await this.acquireLease(true))) throw new Error("未能取得写租约");
    const text = label?.trim() || `检查点 ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}`;
    return this.flushSnapshot(text);
  }

  async syncPsd(opts?: { includeHidden?: boolean; createMeshesForNew?: boolean; rebuildFromPsd?: boolean }) {
    if (!this.state.lease.hasLease && !(await this.acquireLease(true))) throw new Error("未能取得写编辑权，无法同步 PSD 图层");
    const includeHidden = opts?.includeHidden !== false;
    const manifest = await postL2dSyncPsd(this.projectId, { includeHidden });
    const cur = docStore.get();
    const usesAtlasPages = cur.textures.uvsAddressPages && cur.textures.pages.length > 0;
    const isEmpty = cur.meshes.length === 0;
    const upgradedFromSingle = cur.meshes.length === 1 && manifest.layers.length > 1 && cur.deformers.length === 0;
    const atlasCountChanged = usesAtlasPages && manifest.layers.length !== cur.meshes.length;
    const shouldRebuild = opts?.rebuildFromPsd === true || isEmpty || upgradedFromSingle;

    // 空工程或未绑定单层升级为多层时直接重建（非空先存检查点），避免仅写 assets 不更新左侧部件。
    if (shouldRebuild) {
      if (!isEmpty) {
        const backedUp = await this.saveCheckpoint("图层同步重建前自动备份");
        if (!backedUp) throw new Error("重建前自动备份检查点失败，已中止覆盖当前工程");
      }
      const out = await executeL2dRpc(
        "l2d_auto_rig",
        { preset: "default", fromDecompose: true },
        this.makeCommandDeps(new AbortController().signal),
      );
      const r = out.result as { meshes?: number; parts?: number; imagesLoaded?: number; psdRevision?: string };
      if (manifest.revision && !r.psdRevision) {
        this.setState({ psdRevision: manifest.revision });
      }
      this.setStageMode("editor");
      this.pushCanvasContext(true);
      await this.flushSnapshot();
      return {
        ok: true,
        mode: isEmpty ? ("initialized" as const) : ("rebuilt" as const),
        revision: r.psdRevision || manifest.revision,
        meshes: r.meshes ?? 0,
        parts: r.parts ?? 0,
        imagesLoaded: r.imagesLoaded ?? 0,
        addedAssets: [] as string[],
        updatedAssets: [] as string[],
        missingAssets: [] as string[],
      };
    }

    // 已打进 4K 合图工程走无损热刷，发生扩边或新增图层时自动升级为无损重排并保留全部绑骨与动画。
    if (usesAtlasPages) {
      const refreshed = await this.hotRefreshAtlases(undefined, undefined, {
        repackIfExpanded: true,
        createMeshesForNew: opts?.createMeshesForNew ?? atlasCountChanged,
        includeHidden,
      });
      this.setStageMode("editor");
      return {
        ok: true,
        mode: "synced" as const,
        revision: refreshed.revision,
        updatedPageIndices: refreshed.updatedPageIndices,
        matchedMeshes: refreshed.matchedMeshes.length,
        addedAssets: refreshed.addedMeshes ?? [],
        updatedAssets: refreshed.matchedMeshes.map((m) => m.meshId),
        missingAssets: refreshed.unmatchedMeshes,
      };
    }

    const out = await executeL2dRpc(
      "l2d_sync_psd",
      {
        includeHidden,
        createMeshesForNew: opts?.createMeshesForNew ?? !usesAtlasPages,
        manifest,
      },
      this.makeCommandDeps(new AbortController().signal),
    );
    this.setStageMode("editor");
    this.pushCanvasContext(true);
    await this.flushSnapshot();
    return {
      ...(out.result as { ok: boolean; revision: string; addedAssets: string[]; updatedAssets: string[]; missingAssets: string[] }),
      mode: "synced" as const,
    };
  }

  async optimizeAtlases(opts?: {
    allowRotate?: boolean;
    force?: boolean;
    maxPageSize?: number;
    rpcCallId?: string;
  }): Promise<OptimizeAtlasesResponse> {
    if (!this.state.lease.hasLease && !(await this.acquireLease(true))) {
      throw new Error("未能取得写编辑权，无法优化图集");
    }
    const snapshot: Live2dProjectSnapshot = {
      format: "live2d-editor",
      version: 1,
      runtimeTarget: this.runtimeTarget,
      project: docStore.get(),
      assetMap: this.assetMap,
      ...(this.state.psdRevision ? { psdRevision: this.state.psdRevision } : {}),
      updatedAt: new Date().toISOString(),
    };
    const res = await postOptimizeAtlases(
      this.projectId,
      {
        leaseId: this.state.lease.activeLeaseId,
        snapshot,
        ...(opts?.allowRotate !== undefined ? { allowRotate: opts.allowRotate } : {}),
        ...(opts?.force !== undefined ? { force: opts.force } : {}),
        ...(opts?.maxPageSize !== undefined ? { maxPageSize: opts.maxPageSize } : {}),
      },
      opts?.rpcCallId,
    );
    if (!res.changed || !res.snapshot) return res;

    // 破坏浏览器缓存并重载新图集页，随后移除不再存在的旧 page-* 纹理，避免 GPU 显存残留。
    const bust = Date.now();
    const baseUrl = res.imagesBaseUrl || this.imagesBaseUrl;
    this.imagesBaseUrl = baseUrl;
    const nextMap = { ...res.snapshot.assetMap };
    const nextProject = res.snapshot.project;
    const validKeys = new Set<string>();
    const pageEntries: Array<[string, Live2dAssetMapEntry]> = [];
    for (let i = 0; i < nextProject.textures.pages.length; i++) {
      const page = nextProject.textures.pages[i]!;
      const fname = page.pngFile || `page-${i}.png`;
      const assetId = `page-${i}`;
      const meta = nextMap[assetId] ?? { assetId, filename: fname, width: page.width, height: page.height };
      nextMap[assetId] = meta;
      validKeys.add(assetId);
      validKeys.add(fname);
      validKeys.add(`page:${i}`);
      pageEntries.push([assetId, meta]);
    }
    await runWithConcurrency(pageEntries, 4, async ([key, meta]) => {
      const url = `${baseUrl}/${encodeURIComponent(meta.filename)}?v=${bust}`;
      const loaded = await assets.loadUrl(meta.assetId, url);
      if (key !== meta.assetId) assets.set(key, loaded.bitmap, url);
      if (meta.filename !== meta.assetId) assets.set(meta.filename, loaded.bitmap, url);
    });
    for (const existingKey of assets.keys()) {
      if ((/^page-\d+(\.png)?$/i.test(existingKey) || /^page:\d+$/i.test(existingKey)) && !validKeys.has(existingKey)) {
        assets.remove(existingKey);
      }
    }

    this.assetMap = nextMap;
    docStore.replaceProject(nextProject, "优化图集装箱");
    this.lastSavedRevision = docStore.revision;
    docStore.markSaved();
    this.setState({
      dirty: false,
      lastSavedAt: res.snapshot.updatedAt,
      ...(res.checkpoints ? { checkpoints: res.checkpoints } : {}),
    });
    viewportApi.invalidate();
    this.pushCanvasContext(true);
    return res;
  }

  async exportCubism53(opts?: Partial<ExportCubism53Options>): Promise<ExportCubism53Response> {
    const rigIr: RigIrJson = projectToRigIr(docStore.get());
    const targets: string[] = [];
    if (opts?.exportCmo3 !== false) targets.push("cmo3");
    if (opts?.exportMoc3 !== false) targets.push("moc3");
    // .can3 随 .cmo3 一起由服务端纯 TS 编译器写出，通过 settings.clips 控制而非独立 target。
    const settings: Record<string, string> = {
      clips: opts?.includeCan3 === false ? "false" : "true",
    };
    const runtime = opts?.runtime ?? this.runtimeTarget;
    this.runtimeTarget = runtime;

    const data = await postCubism53Export(this.projectId, {
      rigIr,
      runtime,
      ...(targets.length ? { targets } : {}),
      settings,
      ...(opts?.outputName ? { stem: opts.outputName } : {}),
    });
    this.setState({ lastExport: data });
    if (data.downloadUrl) triggerFileDownload(data.downloadUrl, data.filename || `${opts?.outputName || "model"}.zip`);
    return data;
  }

  /** 录制当前动作并导出 WebM 透明预览、MOV 透明母版（ProRes 4444）或 MP4 分享视频（项目名-动作名.{format}），转码完成后立即触发浏览器下载。 */
  async exportVideo(clipId?: string, format: Live2dVideoFormat = "webm"): Promise<ExportVideoResponse> {
    // 统一经 videoJobManager 执行确定性离屏导出，自动驱动进度横幅、取消按钮与不可变快照。
    const opts = buildDefaultClipVideoOptions(docStore.get(), uiStore.get().activeClipId, { clipId, format });
    const started = videoJobManager.startJob(this.projectId, opts);
    let snap = started;
    while (snap.status === "running") {
      snap = await videoJobManager.waitJob(this.projectId, started.jobId, 60_000);
    }
    if (snap.status !== "completed" || !snap.result) {
      throw new Error(snap.error ?? `视频导出未完成（status=${snap.status}）`);
    }
    triggerFileDownload(snap.result.downloadUrl, snap.result.fileName);
    return snap.result;
  }

  acceptGhost() {
    const ghost = uiStore.get().ghostProject;
    if (!ghost) return;
    uiStore.patch({ ghostProject: null });
    docStore.replaceProject(ghost, "采纳 Ghost 候选");
    viewportApi.invalidate();
    this.pushCanvasContext(true);
  }

  discardGhost() {
    uiStore.patch({ ghostProject: null });
    viewportApi.invalidate();
    this.pushCanvasContext(true);
  }

  abortAgentLock() {
    this.abortAllPending("画师手动中止 AI 接管");
  }

  private abortAllPending(reason: string) {
    for (const [callId, controller] of this.pendingRpc.entries()) {
      controller.abort(reason);
      this.chat.sendRaw({ type: "l2d_rpc_res", callId, ok: false, error: reason });
    }
    this.pendingRpc.clear();
    if (this.state.agentLock.locked) this.setState({ agentLock: { locked: false } });
  }

  private makeCommandDeps(signal: AbortSignal, rpcCallId?: string): L2dCommandDeps {
    return {
      projectId: this.projectId,
      signal,
      stageMode: this.state.stageMode,
      imagesBaseUrl: this.imagesBaseUrl,
      getAssetMap: () => this.assetMap,
      setAssetMap: (next) => { this.assetMap = { ...next }; },
      getPsdRevision: () => this.state.psdRevision,
      setPsdRevision: (rev) => this.setState({ psdRevision: rev }),
      setStageMode: (mode) => this.setStageMode(mode),
      flushSnapshot: (label) => this.flushSnapshot(label),
      getLeaseId: () => this.state.lease.activeLeaseId,
      getAgentLock: () => this.state.agentLock.locked,
      ...(rpcCallId ? { rpcCallId } : {}),
      optimizeAtlases: (opts) => this.optimizeAtlases(opts),
      hotRefreshAtlases: (targetLyids, id, opts) => this.hotRefreshAtlases(targetLyids, id, opts),
    };
  }

  private handleWsMessage(msg: Record<string, unknown>): boolean {
    const type = typeof msg.type === "string" ? msg.type : "";
    if (type === "l2d_lease") {
      const holderClientId = typeof msg.holderClientId === "string" ? msg.holderClientId : null;
      const incoming = typeof msg.leaseId === "string" ? msg.leaseId : typeof msg.activeLeaseId === "string" ? msg.activeLeaseId : null;
      const hasLease = holderClientId === this.clientId;
      const leaseId = incoming ?? (hasLease ? this.state.lease.activeLeaseId : null);
      this.setState({ lease: { activeLeaseId: hasLease ? leaseId : null, holderClientId, clientId: this.clientId, hasLease, reason: typeof msg.reason === "string" ? msg.reason : undefined } });
      if (hasLease && !leaseId) void this.acquireLease(false);
      return true;
    }
    if (type === "l2d_rpc_abort") {
      const callId = typeof msg.callId === "string" ? msg.callId : "";
      const controller = this.pendingRpc.get(callId);
      if (controller) {
        controller.abort("服务端中止 RPC");
        this.pendingRpc.delete(callId);
      }
      if (this.state.agentLock.callId === callId) this.setState({ agentLock: { locked: false } });
      return true;
    }
    if (type === "l2d_rpc_req") {
      void this.dispatchRpc(msg as unknown as L2dRpcRequest);
      return true;
    }
    if (type === "psd_doc_changed") {
      const ev = msg as unknown as PsdDocChangedEventPayload;
      void applyLivePsdDocChanged(ev, {
        projectId: this.projectId,
        getAssetMap: () => this.assetMap,
        setAssetMap: (next) => { this.assetMap = next; },
        setPsdRevision: (rev) => this.setState({ psdRevision: rev }),
        hasLease: () => this.state.lease.hasLease,
        scheduleSave: () => this.scheduleSave(),
      }).then(
        (res) => {
          // 无论 Live2D 画布是否命中单源网格变更，都必须通知拆图面板刷新至最新修订。
          this.onPsdDocChangedHook?.(
            ev,
            res?.changed
              ? {
                  expandedBeyondMesh: res.expandedBeyondMesh,
                  protectedRemovedMeshes: res.protectedRemovedMeshes,
                }
              : undefined,
          );
        },
        () => {
          this.onPsdDocChangedHook?.(ev);
        },
      );
      return true;
    }
    return false;
  }

  private async dispatchRpc(req: L2dRpcRequest) {
    const callId = req.callId;
    const ac = new AbortController();
    this.pendingRpc.set(callId, ac);
    if (req.lock ?? !READONLY_L2D_OPS.has(req.op)) {
      this.setState({ agentLock: { locked: true, callId, op: req.op, label: req.label || req.op, startedAt: Date.now() } });
    }
    try {
      if (this.hydrationPromise) await this.hydrationPromise;
      if (!this.state.hydrated) throw new Error("编辑器工程尚未加载完成");
      const out = await executeL2dRpc(req.op, req.args, this.makeCommandDeps(ac.signal, callId));
      if (!this.pendingRpc.has(callId) || ac.signal.aborted) return;
      this.chat.sendRaw({ type: "l2d_rpc_res", callId, ok: true, result: out.result, ...(out.images?.length ? { images: out.images } : {}) });
      this.pushCanvasContext(true);
      if (docStore.dirty && docStore.revision !== this.lastSavedRevision && this.state.lease.hasLease) void this.flushSnapshot();
    } catch (err) {
      if (!this.pendingRpc.has(callId)) return;
      this.chat.sendRaw({ type: "l2d_rpc_res", callId, ok: false, error: err instanceof Error ? err.message : String(err) });
    } finally {
      this.pendingRpc.delete(callId);
      if (this.state.agentLock.callId === callId || this.pendingRpc.size === 0) this.setState({ agentLock: { locked: false } });
    }
  }
}
