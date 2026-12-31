import { serializeProjectSnapshot, type ExternalProjectSnapshot } from "../../../packages/bone2d/src/core/projectSnapshot";
import { viewportApi } from "../../../packages/bone2d/src/editor/viewport/Viewport";
import { assets, type ImageAsset } from "../../../packages/bone2d/src/store/assets";
import { docStore } from "../../../packages/bone2d/src/store/doc";
import { newProject } from "../../../packages/bone2d/src/store/project";
import { uiStore } from "../../../packages/bone2d/src/store/ui";
import type { ChatController } from "../workbench/chat-model";
import { buildCanvasContext, executeEditorRpc, READONLY_EDITOR_OPS, syncPsdIntoEditor } from "./commands";
import { buildSpine42ExportPayload, recordSpineEditorVideo, type SpineVideoFormat } from "./render-capture";
import type {
  AgentLockState,
  EditorCanvasContext,
  EditorCommandDeps,
  EditorLeaseState,
  EditorRpcRequest,
  ProjectCheckpointInfo,
  SpineEditorStageMode,
  SpineEditorStateResponse,
} from "./types";

function getOrCreateTabClientId(projectId: string): string {
  const key = `spine-editor:client:${projectId}`;
  try {
    const existing = sessionStorage.getItem(key);
    if (existing) return existing;
    const created = typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `tab-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    sessionStorage.setItem(key, created);
    return created;
  } catch {
    return `tab-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  }
}

export interface BridgeSnapshot {
  loading: boolean;
  hydrated: boolean;
  error: string;
  stageMode: SpineEditorStageMode;
  lease: EditorLeaseState;
  agentLock: AgentLockState;
  canvasContext: EditorCanvasContext;
  checkpoints: ProjectCheckpointInfo[];
  psdSyncAvailable: boolean;
  psdRevision?: string;
  saving: boolean;
  dirty: boolean;
  lastSavedAt: string | null;
  lastExportDownloadUrl: string | null;
}

/** 协调 Spine-Editor 前端工程加载、单写租约、WS-RPC 执行与自动防抖持久化。 */
export class SpineEditorBridge {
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
  private assetMap: ExternalProjectSnapshot["assetMap"] = {};
  private imagesBaseUrl: string;
  private hydrationPromise: Promise<void> | null = null;
  private onPsdDocChangedHook: ((ev: { revId: string }) => void) | null = null;
  private state: BridgeSnapshot;

  constructor(
    readonly projectId: string,
    private chat: ChatController,
  ) {
    this.clientId = getOrCreateTabClientId(projectId);
    this.imagesBaseUrl = `/api/spine-editor/projects/${encodeURIComponent(projectId)}/images`;
    this.state = {
      loading: true,
      hydrated: false,
      error: "",
      stageMode: "editor",
      lease: {
        activeLeaseId: null,
        holderClientId: null,
        clientId: this.clientId,
        hasLease: false,
      },
      agentLock: { locked: false },
      canvasContext: buildCanvasContext("editor"),
      checkpoints: [],
      psdSyncAvailable: false,
      saving: false,
      dirty: false,
      lastSavedAt: null,
      lastExportDownloadUrl: null,
    };
  }

  getSnapshot = () => this.state;

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  private setState(patch: Partial<BridgeSnapshot>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach(fn => fn());
  }

  setStageMode(stageMode: SpineEditorStageMode) {
    if (this.state.stageMode === stageMode) return;
    this.setState({ stageMode });
    this.pushCanvasContext(true);
    if (stageMode === "editor") {
      window.setTimeout(() => viewportApi.frame(), 50);
    }
  }

  /** 注册 psd_doc_changed 回调，用于驱动拆图图层面板在后台修订推进后自动刷新。 */
  setOnPsdDocChanged(cb: ((ev: { revId: string }) => void) | null) {
    this.onPsdDocChangedHook = cb;
  }

  async mount() {
    if (this.disposed) return;

    this.chat.setCanvasContextProvider(() => buildCanvasContext(this.state.stageMode));
    this.chat.setWsBridge({
      onOpen: () => {
        this.chat.sendRaw({ type: "editor_attach", clientId: this.clientId });
        this.pushCanvasContext(true);
      },
      onMessage: msg => this.handleWsMessage(msg),
      onClose: () => {
        this.abortAllPending("WebSocket 连接已断开");
      },
    });

    this.unsubDoc = docStore.subscribe(() => {
      if (this.disposed) return;
      this.setState({ dirty: docStore.dirty });
      this.scheduleContextPush();
      if (this.state.hydrated && this.state.lease.hasLease && docStore.revision !== this.lastSavedRevision) {
        this.scheduleSave();
      }
    });

    this.unsubUi = uiStore.subscribe(() => {
      if (this.disposed) return;
      this.scheduleContextPush();
    });

    this.hydrationPromise = this.loadInitialState();
    await this.hydrationPromise;
  }

  dispose() {
    this.disposed = true;
    this.abortAllPending("页面已离开");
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
      const res = await fetch(`/api/spine-editor/projects/${encodeURIComponent(this.projectId)}/state`);
      const data = (await res.json()) as SpineEditorStateResponse & { error?: string };
      if (!res.ok) throw new Error(data.error ?? `加载工程失败 (HTTP ${res.status})`);
      if (this.disposed) return;

      this.imagesBaseUrl = data.imagesBaseUrl || this.imagesBaseUrl;
      assets.clear();

      if (data.snapshot) {
        this.assetMap = { ...data.snapshot.assetMap };
        const decodedAssets = await Promise.all(
          Object.entries(this.assetMap).map(async ([imageName, meta]): Promise<ImageAsset | null> => {
            const url =
              meta.imageUrl ||
              (meta.blobHash
                ? `/api/sessions/${encodeURIComponent(this.projectId)}/psd-doc/blobs/${meta.blobHash.toLowerCase()}.png`
                : `${this.imagesBaseUrl}/${encodeURIComponent(meta.assetId)}`);
            const imgRes = await fetch(url);
            if (!imgRes.ok) return null;
            return assets.decode(imageName, await imgRes.blob());
          }),
        );
        if (this.disposed) return;
        assets.replaceAll(decodedAssets.filter((a): a is ImageAsset => a !== null));
        docStore.replace(data.snapshot.project, false);
        this.lastSavedRevision = docStore.revision;
      } else {
        this.assetMap = {};
        newProject("character");
        this.lastSavedRevision = docStore.revision;
      }

      const defaultStage: SpineEditorStageMode =
        !data.snapshot || (data.snapshot.project.skeleton.slots.length === 0 && data.psdSyncAvailable)
          ? data.psdSyncAvailable
            ? "decompose"
            : "editor"
          : "editor";

      this.setState({
        loading: false,
        hydrated: true,
        stageMode: defaultStage,
        checkpoints: data.checkpoints ?? [],
        psdSyncAvailable: Boolean(data.psdSyncAvailable),
        psdRevision: data.snapshot?.psdRevision,
        lastSavedAt: data.snapshot?.updatedAt ?? null,
        dirty: false,
        canvasContext: buildCanvasContext(defaultStage),
      });

      await this.acquireLease(false);
      this.pushCanvasContext(true);
      if (defaultStage === "editor") {
        window.setTimeout(() => viewportApi.frame(), 80);
      }
    } catch (err) {
      if (this.disposed) return;
      this.setState({
        loading: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async acquireLease(force = false): Promise<boolean> {
    const res = await fetch(`/api/spine-editor/projects/${encodeURIComponent(this.projectId)}/lease`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clientId: this.clientId, force }),
    });
    const data = (await res.json()) as {
      leaseId?: string | null;
      holderClientId?: string | null;
      granted?: boolean;
      error?: string;
    };
    if (!res.ok) throw new Error(data.error ?? `获取编辑租约失败 (HTTP ${res.status})`);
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
    if (force && granted) {
      this.chat.sendRaw({ type: "editor_attach", clientId: this.clientId, forceLease: true });
    }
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
    const ctx = buildCanvasContext(this.state.stageMode);
    const serialized = JSON.stringify(ctx);
    if (!force && serialized === this.lastPushedContextJson) return;
    this.lastPushedContextJson = serialized;
    this.setState({ canvasContext: ctx });
    this.chat.sendRaw({ type: "editor_context", context: ctx });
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
    const snapshot = serializeProjectSnapshot(docStore.get(), this.assetMap, this.state.psdRevision);
    this.setState({ saving: true });
    try {
      const res = await fetch(`/api/spine-editor/projects/${encodeURIComponent(this.projectId)}/snapshot`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          leaseId: this.state.lease.activeLeaseId,
          clientId: this.clientId,
          snapshot,
          ...(checkpointLabel ? { createCheckpoint: { label: checkpointLabel } } : {}),
        }),
      });
      if (res.status === 409) {
        const body = (await res.json()) as { holderClientId?: string | null; error?: string };
        this.setState({
          saving: false,
          lease: {
            ...this.state.lease,
            holderClientId: body.holderClientId ?? null,
            hasLease: false,
            reason: "编辑租约已被其他标签页接管",
          },
        });
        return false;
      }
      const data = (await res.json()) as {
        checkpoints?: ProjectCheckpointInfo[];
        updatedAt?: string;
        error?: string;
      };
      if (!res.ok) throw new Error(data.error ?? `保存快照失败 (HTTP ${res.status})`);
      this.lastSavedRevision = targetRev;
      this.setState({
        saving: false,
        dirty: false,
        lastSavedAt: data.updatedAt ?? snapshot.updatedAt,
        ...(data.checkpoints ? { checkpoints: data.checkpoints } : {}),
      });
      return true;
    } catch (err) {
      this.setState({
        saving: false,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  async syncFromPsd() {
    if (!this.state.lease.hasLease) {
      const ok = await this.acquireLease(true);
      if (!ok) throw new Error("未能取得写编辑权，无法同步 PSD 图层");
    }
    const ac = new AbortController();
    const out = await syncPsdIntoEditor(this.projectId, this.makeCommandDeps(ac.signal));
    this.setStageMode("editor");
    this.pushCanvasContext(true);
    return out;
  }

  async exportSpine42() {
    const payload = buildSpine42ExportPayload({ strict: true, trim: true, pma: true });
    const res = await fetch(`/api/spine-editor/projects/${encodeURIComponent(this.projectId)}/exports/spine42`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        stem: payload.stem,
        jsonText: payload.jsonText,
        atlasText: payload.atlasText,
        pages: payload.pages,
      }),
    });
    const data = (await res.json()) as {
      ok?: boolean;
      downloadUrl?: string;
      filename?: string;
      warnings?: string[];
      error?: string;
    };
    if (!res.ok) throw new Error(data.error ?? `Spine 4.2 导出失败 (HTTP ${res.status})`);
    if (data.downloadUrl) {
      this.setState({ lastExportDownloadUrl: data.downloadUrl });
      const a = document.createElement("a");
      a.href = data.downloadUrl;
      a.download = data.filename || `${payload.stem}-spine-4.2.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
    return data;
  }

  async exportVideo(animation?: string, format: SpineVideoFormat = "webm") {
    return recordSpineEditorVideo(this.projectId, { animation, format });
  }

  abortAgentLock() {
    this.abortAllPending("画师手动中止 AI 接管");
  }

  private abortAllPending(reason: string) {
    for (const [callId, controller] of this.pendingRpc.entries()) {
      controller.abort(reason);
      this.chat.sendRaw({
        type: "editor_rpc_res",
        callId,
        ok: false,
        error: reason,
      });
    }
    this.pendingRpc.clear();
    if (this.state.agentLock.locked) {
      this.setState({ agentLock: { locked: false } });
    }
  }

  private makeCommandDeps(signal: AbortSignal): EditorCommandDeps {
    return {
      projectId: this.projectId,
      signal,
      getAssetMap: () => this.assetMap,
      setAssetMap: next => {
        this.assetMap = { ...next };
      },
      getPsdRevision: () => this.state.psdRevision,
      setPsdRevision: rev => {
        this.setState({ psdRevision: rev });
      },
      setStageMode: mode => this.setStageMode(mode),
      flushSnapshot: async () => {
        await this.flushSnapshot();
      },
    };
  }

  private handleWsMessage(msg: Record<string, unknown>): boolean {
    const type = typeof msg.type === "string" ? msg.type : "";
    if (type === "editor_lease") {
      const holderClientId = typeof msg.holderClientId === "string" ? msg.holderClientId : null;
      const incomingLeaseId = typeof msg.leaseId === "string" ? msg.leaseId : typeof msg.activeLeaseId === "string" ? msg.activeLeaseId : null;
      const leaseId = incomingLeaseId ?? (holderClientId === this.clientId ? this.state.lease.activeLeaseId : null);
      const reason = typeof msg.reason === "string" ? msg.reason : undefined;
      const hasLease = holderClientId === this.clientId;
      this.setState({
        lease: {
          activeLeaseId: hasLease ? leaseId : null,
          holderClientId,
          clientId: this.clientId,
          hasLease,
          reason,
        },
      });
      if (hasLease && !leaseId) {
        void this.acquireLease(false);
      }
      return true;
    }

    if (type === "editor_rpc_abort") {
      const callId = typeof msg.callId === "string" ? msg.callId : "";
      const controller = this.pendingRpc.get(callId);
      if (controller) {
        controller.abort("服务端中止 RPC");
        this.pendingRpc.delete(callId);
      }
      if (this.state.agentLock.callId === callId) {
        this.setState({ agentLock: { locked: false } });
      }
      return true;
    }

    if (type === "editor_rpc_req") {
      void this.dispatchRpc(msg as unknown as EditorRpcRequest);
      return true;
    }

    if (type === "psd_doc_changed") {
      const ev = msg as unknown as {
        revId: string;
        canvas: { width: number; height: number };
        changedLyids: number[];
        addedLyids: number[];
        layers: Array<{
          lyid: number;
          name: string;
          blobHash: string;
          imageUrl: string;
          left: number;
          top: number;
          width: number;
          height: number;
          opacity: number;
          visible: boolean;
          blendMode: string;
          groupPath: string[];
        }>;
      };
      // 无论骨骼画布是否已水合，完成后均通知拆图工作区刷新最新修订。
      void this.handlePsdDocChanged(ev)
        .catch(() => undefined)
        .finally(() => {
          this.onPsdDocChangedHook?.({ revId: ev.revId });
        });
      return true;
    }

    return false;
  }

  private async handlePsdDocChanged(ev: {
    revId: string;
    canvas: { width: number; height: number };
    changedLyids: number[];
    addedLyids: number[];
    layers: Array<{
      lyid: number;
      name: string;
      blobHash: string;
      imageUrl: string;
      left: number;
      top: number;
      width: number;
      height: number;
      opacity: number;
      visible: boolean;
      blendMode: string;
      groupPath: string[];
    }>;
  }) {
    if (!this.state.hydrated || this.disposed) return;
    const { applyPsdSyncToProject } = await import("../../../packages/bone2d/src/core/projectSnapshot");
    const dirty = new Set([...(ev.changedLyids ?? []), ...(ev.addedLyids ?? [])]);
    const manifest = {
      canvas: ev.canvas,
      revision: ev.revId,
      layers: ev.layers.map(l => ({
        lyid: l.lyid,
        name: l.name,
        assetId: `lyid_${l.lyid}_${l.blobHash.slice(0, 8)}`,
        blobHash: l.blobHash,
        imageUrl: l.imageUrl,
        left: l.left,
        top: l.top,
        width: l.width,
        height: l.height,
        opacity: l.opacity,
        visible: l.visible,
        blendMode: l.blendMode,
        groupPath: l.groupPath,
      })),
    };
    const blobs = new Map<string, Blob>();
    await Promise.all(
      manifest.layers
        .filter(l => dirty.has(l.lyid))
        .map(async l => {
          try {
            const res = await fetch(l.imageUrl);
            if (res.ok) blobs.set(l.assetId, await res.blob());
          } catch {
            // 单层热拉取失败忽略，保持原图不崩溃。
          }
        }),
    );
    if (this.disposed) return;
    const applied = applyPsdSyncToProject(docStore.get(), this.assetMap, manifest);
    await Promise.all(
      Object.entries(applied.assetMap).map(async ([name, info]) => {
        const blob = blobs.get(info.assetId);
        if (!blob) return;
        const decoded = await assets.decode(name, blob);
        assets.set(name, decoded);
      }),
    );
    if (this.disposed) return;
    docStore.update("图层实时同步", draft => {
      draft.name = applied.project.name;
      draft.skeleton = applied.project.skeleton;
      draft.others = applied.project.others;
      draft.images = applied.project.images;
    });
    this.assetMap = applied.assetMap;
    this.setState({ psdRevision: ev.revId });
  }

  private async dispatchRpc(req: EditorRpcRequest) {
    const callId = req.callId;
    const ac = new AbortController();
    this.pendingRpc.set(callId, ac);
    const shouldLock = req.lock ?? !READONLY_EDITOR_OPS.has(req.op);

    if (shouldLock) {
      this.setState({
        agentLock: {
          locked: true,
          callId,
          op: req.op,
          label: req.label || req.op,
          startedAt: Date.now(),
        },
      });
    }

    try {
      if (this.hydrationPromise) {
        await this.hydrationPromise;
      }
      if (!this.state.hydrated) {
        throw new Error("编辑器工程尚未加载完成");
      }
      const out = await executeEditorRpc(req.op, req.args, this.makeCommandDeps(ac.signal));
      if (!this.pendingRpc.has(callId) || ac.signal.aborted) {
        return;
      }
      this.chat.sendRaw({
        type: "editor_rpc_res",
        callId,
        ok: true,
        result: out.result,
        ...(out.images?.length ? { images: out.images } : {}),
      });
      this.pushCanvasContext(true);
      if (docStore.revision !== this.lastSavedRevision && this.state.lease.hasLease) {
        void this.flushSnapshot();
      }
    } catch (err) {
      if (!this.pendingRpc.has(callId)) return;
      const message = err instanceof Error ? err.message : String(err);
      this.chat.sendRaw({
        type: "editor_rpc_res",
        callId,
        ok: false,
        error: message,
      });
    } finally {
      this.pendingRpc.delete(callId);
      if (this.state.agentLock.callId === callId || this.pendingRpc.size === 0) {
        this.setState({ agentLock: { locked: false } });
      }
    }
  }
}
