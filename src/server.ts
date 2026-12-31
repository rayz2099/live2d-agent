import type { ServerWebSocket } from "bun";
import { join, resolve } from "node:path";
import { parseCompactSlashCommand } from "./agent/compaction";
import type { ImageOut } from "./agent/events";
import { persistChatImagesAndAnnotate, type AgentHost } from "./agent/host";
import { createRewindRouteHandler, RewindError } from "./agent/rewind";
import { parseClearSlashCommand, parseMemorySlashCommand, parseResetSlashCommand } from "./agent/memory";
import {
  defaultSkillsDir,
  expandSlashSkillPrompt,
  listGlobalSkillSummaries,
  loadGlobalSkills,
} from "./agent/skills";
import { SessionImageStore } from "./attachments/image-store";
import { assertSessionOwner, ForbiddenSessionError, wrapSessionRoutesWithAuth } from "./auth/ownership";
import { authRoutes, guardRoutes, resolveRequestUser, UnauthorizedError, type RouteEntry } from "./auth/routes";
import { AuthService } from "./auth/service";
import { DEFAULT_USER_NAME, type AppConfig } from "./config";
import { DecomposeService, decomposeRoutes } from "./decompose";
import { decomposePipelineRoutes } from "./decompose/pipeline-routes";
import {
  buildMcpUrl,
  createDesktopContext,
  cubismCoreRoute,
  desktopRoutes,
  guardDesktopTokenRoutes,
  type DesktopServerOptions,
} from "./desktop/routes";
import { inspectionRoutes } from "./inspection/routes";
import { AssetLibrary } from "./library";
import {
  createEmptySpineEditorProject,
  createLive2dEditorEmptyProject,
  createLive2dEditorFromImages,
  createProjectFromUpload,
  createSpineEditorProjectFromImages,
  ProjectUploadError,
} from "./library/project-create";
import { live2dEditorRoutes } from "./live2d-editor/routes";
import { Live2dEditorError, type L2dCanvasContext, type L2dRpcResponseMessage } from "./live2d-editor/types";
import type { Logger } from "./log";
import { McpGateway } from "./mcp/gateway";
import { mcpRoutes } from "./mcp/http";
import type { CloneMode } from "./mcp/types";
import { psdDocRoutes } from "./psd-doc/routes";
import {
  isRigStrategyId,
  listRigStrategies,
  parseOptionalRigStrategy,
  type RigEngine,
  type RigStrategyId,
} from "./rig-strategy";
import { ProjectBusyError, type SessionService } from "./session/service";
import { SessionNotFound, type ModelRef, type ProjectEngine } from "./session/store";
import { settingsRoutes } from "./settings/routes";
import { SettingsError, SettingsStore } from "./settings/store";
import { spineEditorRoutes } from "./spine-editor/routes";
import { SpineEditorError, type EditorCanvasContext } from "./spine-editor/types";
import { spineCapabilities } from "./spine/capabilities";
import { staticRoutes } from "./static-routes";
import { APP_VERSION, resolveAppGitHash } from "./version";
import { ingestSessionVideo, readSessionVideoFile, VideoInputError } from "./video/service";
import { workbenchRoutes } from "./workbench-routes";

/** HTTP 入口依赖的服务集合（已彻底移除 psd2live JVM 依赖）。 */
export interface ServerDeps {
  cfg: AppConfig;
  sessions: SessionService;
  log: Logger;
  webDir: string;
  /** 可选全局技能目录，默认指向仓库 config/skills，便于测试隔离。 */
  skillsDir?: string;
  /** 可选用户 Settings 仓储，测试未传时按 cfg.dataDir 按需构造。 */
  settingsStore?: SettingsStore;
  /** 可选桌面运行时配置（mode、runtimeDir、desktopToken 等）。 */
  desktop?: DesktopServerOptions;
  /** 可选优雅停机回调，供 `/internal/shutdown` 复用主进程清理流程。 */
  onShutdown?: (reason: string) => Promise<void> | void;
}

interface WsData {
  sessionId: string;
  history?: "full" | "none";
  host?: AgentHost;
  unsub?: () => void;
  unsubEvents?: () => void;
}

const MAX_IDLE_TIMEOUT = 255;

type Server = Bun.Server<WsData>;
type Handler = (req: Bun.BunRequest, srv: Server) => Response | Promise<Response | undefined> | undefined;

const MAX_UPLOAD = 2 * 1024 ** 3;
const MAX_WS_FRAME = 64 * 1024 ** 2;

/** 画师消息协议：prompt 带文字与图片，abort 打断当前运行；l2d_* / editor_* 分别用于两套编辑器协同。 */
type ClientMsg =
  | {
      type: "prompt";
      text: string;
      images: ImageOut[];
      canvasContext?: L2dCanvasContext | EditorCanvasContext;
    }
  | { type: "abort" }
  | { type: "rewind"; userIndex: number }
  | { type: "l2d_attach"; clientId: string; forceLease?: boolean }
  | { type: "l2d_context"; context: L2dCanvasContext }
  | L2dRpcResponseMessage
  | { type: "editor_attach"; clientId: string; forceLease?: boolean }
  | { type: "editor_context"; context: EditorCanvasContext }
  | {
      type: "editor_rpc_res";
      callId: string;
      ok: boolean;
      result?: unknown;
      images?: Array<{ mimeType: string; data: string }>;
      error?: string;
    };

function parseMsg(raw: string | Buffer): ClientMsg {
  const m = JSON.parse(String(raw)) as Record<string, unknown>;
  if (!m || typeof m !== "object" || Array.isArray(m)) {
    throw new Error("无法识别的消息");
  }
  if (m.type === "prompt" && typeof m.text === "string" && Array.isArray(m.images)) {
    if (
      m.canvasContext !== undefined &&
      (!m.canvasContext || typeof m.canvasContext !== "object" || Array.isArray(m.canvasContext))
    ) {
      throw new Error("canvasContext必须是对象");
    }
    return m as unknown as ClientMsg;
  }
  if (m.type === "abort") return { type: "abort" };
  if (m.type === "rewind" && typeof m.userIndex === "number" && Number.isInteger(m.userIndex) && m.userIndex >= 0) return { type: "rewind", userIndex: m.userIndex };
  if (m.type === "l2d_attach" && typeof m.clientId === "string") {
    return { type: "l2d_attach", clientId: m.clientId, forceLease: m.forceLease === true };
  }
  if (m.type === "l2d_context" && m.context && typeof m.context === "object" && !Array.isArray(m.context)) {
    return { type: "l2d_context", context: m.context as L2dCanvasContext };
  }
  if (m.type === "l2d_rpc_res" && typeof m.callId === "string" && typeof m.ok === "boolean") {
    return m as unknown as L2dRpcResponseMessage;
  }
  if (m.type === "editor_attach" && typeof m.clientId === "string" && m.clientId.trim().length > 0) {
    const forceLease = m.forceLease === true || m.force === true;
    return { type: "editor_attach", clientId: m.clientId, forceLease };
  }
  if (
    m.type === "editor_context" &&
    m.context &&
    typeof m.context === "object" &&
    !Array.isArray(m.context)
  ) {
    return { type: "editor_context", context: m.context as EditorCanvasContext };
  }
  if (
    m.type === "editor_rpc_res" &&
    typeof m.callId === "string" &&
    m.callId.trim().length > 0 &&
    typeof m.ok === "boolean"
  ) {
    return m as unknown as ClientMsg;
  }
  throw new Error("无法识别的消息");
}

class BadRequest extends Error {}

function errorResponse(err: unknown): Response {
  if (err instanceof UnauthorizedError) return Response.json({ error: err.message }, { status: 401 });
  if (err instanceof ForbiddenSessionError) return Response.json({ error: err.message }, { status: 403 });
  if (err instanceof SettingsError) return Response.json({ error: err.message }, { status: err.status });
  if (err instanceof Live2dEditorError) return Response.json({ error: err.message }, { status: err.status });
  if (err instanceof SpineEditorError) return Response.json({ error: err.message }, { status: err.status });
  if (err instanceof VideoInputError) return Response.json({ error: err.message }, { status: err.status });
  if (err instanceof RewindError) return Response.json({ error: err.message }, { status: err.status });
  if (err instanceof BadRequest) return Response.json({ error: err.message }, { status: 400 });
  if (err instanceof ProjectBusyError) return Response.json({ error: err.message }, { status: 409 });
  if (err instanceof SessionNotFound) return Response.json({ error: err.message }, { status: 404 });
  const msg = err instanceof Error ? err.message : String(err);
  return Response.json({ error: msg }, { status: 500 });
}

function logged(log: Logger, h: Handler): Handler {
  return async (req, srv) => {
    srv.timeout(req, 0);
    const t0 = performance.now();
    let res: Response | undefined;
    try {
      res = await h(req, srv);
    } catch (err) {
      log.error("请求失败", { path: new URL(req.url).pathname, err });
      res = errorResponse(err);
    }
    const ip = srv.requestIP(req)?.address;
    const status = res?.status ?? 101;
    log.info(`${req.method} ${new URL(req.url).pathname}`, { status, ms: Math.round(performance.now() - t0), ip });
    return res;
  };
}

/** 启动 HTTP 与 WebSocket 服务。 */
export function startServer(deps: ServerDeps): Server {
  const { cfg, sessions, log, webDir } = deps;
  const skillsDir = deps.skillsDir ?? defaultSkillsDir();
  const auth = new AuthService(cfg.users, cfg.dataDir);
  const settings = deps.settingsStore ?? new SettingsStore(cfg.dataDir, cfg);
  let boundServer: Server | null = null;
  const desktopCtx = createDesktopContext({
    cfg,
    webDir,
    desktop: deps.desktop,
    getListenPort: () => boundServer?.port ?? cfg.server.port,
    onShutdown: deps.onShutdown,
  });
  const library = new AssetLibrary(cfg.dataDir, resolve(webDir, ".."));
  const workbench = workbenchRoutes({ library, sessions, dataDir: cfg.dataDir, log, auth, settings });

  const listSessions = async (req: Request) => {
    const owner = auth.enabled ? resolveRequestUser(auth, req) : undefined;
    const metas = await sessions.store.list(owner);
    return Response.json(metas.map((m) => ({ ...m, active: sessions.isActive(m.id) })));
  };

  const createSession = async (req: Request) => {
    const owner = resolveRequestUser(auth, req);
    const form = await req.formData();
    const upload = form.get("psd") ?? form.get("file");
    const name = String(form.get("name") ?? "").trim();
    const rawEngine = String(form.get("engine") ?? "live2d-editor").trim().toLowerCase();
    if (rawEngine !== "live2d-editor" && rawEngine !== "spine-editor") {
      return Response.json({ error: "engine 参数仅支持 live2d-editor 或 spine-editor" }, { status: 400 });
    }
    const engine: ProjectEngine = rawEngine;
    let rigStrategy: RigStrategyId | undefined;
    try {
      rigStrategy = parseOptionalRigStrategy(form.get("rigStrategy"));
    } catch (err) {
      throw new BadRequest(err instanceof Error ? err.message : String(err));
    }
    const rawProvId = String(form.get("modelProviderId") ?? "").trim();
    const rawModelId = String(form.get("modelId") ?? "").trim();
    const rawReasoning = String(form.get("modelReasoning") ?? "").trim();
    const VALID_REASONING = new Set(["minimal", "low", "medium", "high", "xhigh"]);
    let modelRef: ModelRef | undefined;
    if (rawProvId || rawModelId) {
      if (!rawProvId || !rawModelId) {
        throw new BadRequest("modelProviderId 与 modelId 必须同时提供");
      }
      if (rawReasoning && !VALID_REASONING.has(rawReasoning)) {
        throw new BadRequest(`非法 reasoning 档位: ${rawReasoning}`);
      }
      modelRef = {
        providerId: rawProvId,
        modelId: rawModelId,
        ...(rawReasoning ? { reasoning: rawReasoning as ModelRef["reasoning"] } : {}),
      };
      await settings.assertModelAvailable(owner, modelRef);
    }

    if (engine === "live2d-editor") {
      const isEmpty = String(form.get("empty") ?? "").trim().toLowerCase() === "true";
      const allFiles = [...form.getAll("files"), ...form.getAll("file"), ...form.getAll("psd")].filter(
        (f): f is File => f instanceof File && f.size > 0,
      );
      if (isEmpty && allFiles.length === 0) {
        const meta = await createLive2dEditorEmptyProject(sessions, {
          ...(name ? { name } : {}),
          ...(rigStrategy ? { rigStrategy } : {}),
          owner,
          ...(modelRef ? { modelRef } : {}),
        });
        return Response.json(meta, { status: 201 });
      }
      if (allFiles.length > 1) {
        const decoded = await Promise.all(
          allFiles.map(async (f) => ({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) })),
        );
        const meta = await createLive2dEditorFromImages(sessions, {
          ...(name ? { name } : {}),
          images: decoded,
          ...(rigStrategy ? { rigStrategy } : {}),
          owner,
          ...(modelRef ? { modelRef } : {}),
        });
        return Response.json(meta, { status: 201 });
      }
    }

    if (engine === "spine-editor") {
      try {
        const multiFiles = [...form.getAll("files"), ...form.getAll("images")].filter(
          (v): v is File => v instanceof File && v.size > 0,
        );
        if (multiFiles.length > 0) {
          if (multiFiles.length === 1 && multiFiles[0]!.name.toLowerCase().endsWith(".psd")) {
            const meta = await createProjectFromUpload(sessions, {
              file: multiFiles[0]!,
              fileName: multiFiles[0]!.name,
              ...(name ? { name } : {}),
              engine: "spine-editor",
              ...(rigStrategy ? { rigStrategy } : {}),
              owner,
              ...(modelRef ? { modelRef } : {}),
            });
            return Response.json(meta, { status: 201 });
          }
          const meta = await createSpineEditorProjectFromImages(sessions, {
            files: multiFiles.map((f) => ({ file: f, fileName: f.name })),
            ...(name ? { name } : {}),
            ...(rigStrategy ? { rigStrategy } : {}),
            owner,
            ...(modelRef ? { modelRef } : {}),
          });
          return Response.json(meta, { status: 201 });
        }
        if (upload instanceof File && upload.size > 0) {
          const meta = await createProjectFromUpload(sessions, {
            file: upload,
            fileName: upload.name,
            ...(name ? { name } : {}),
            engine: "spine-editor",
            ...(rigStrategy ? { rigStrategy } : {}),
            owner,
            ...(modelRef ? { modelRef } : {}),
          });
          return Response.json(meta, { status: 201 });
        }
        const meta = await createEmptySpineEditorProject(sessions, {
          ...(name ? { name } : {}),
          ...(rigStrategy ? { rigStrategy } : {}),
          owner,
          ...(modelRef ? { modelRef } : {}),
        });
        return Response.json(meta, { status: 201 });
      } catch (err) {
        if (err instanceof ProjectUploadError) throw new BadRequest(err.message);
        throw err;
      }
    }

    if (!(upload instanceof File) || upload.size === 0) {
      return Response.json({ error: "缺少工程文件" }, { status: 400 });
    }
    try {
      const meta = await createProjectFromUpload(sessions, {
        file: upload,
        fileName: upload.name,
        ...(name ? { name } : {}),
        engine,
        ...(rigStrategy ? { rigStrategy } : {}),
        owner,
        ...(modelRef ? { modelRef } : {}),
      });
      log.info("会话已创建", {
        sessionId: meta.id,
        engine: meta.engine,
        file: upload.name,
        kind: meta.inputKind,
        bytes: meta.psdBytes,
      });
      return Response.json(meta, { status: 201 });
    } catch (err) {
      if (err instanceof ProjectUploadError) throw new BadRequest(err.message);
      throw err;
    }
  };

  const getRigStrategies: Handler = (req) => {
    const url = new URL(req.url);
    let engine: RigEngine | undefined;
    if (url.searchParams.has("engine")) {
      const raw = url.searchParams.get("engine") ?? "";
      if (raw !== "live2d-editor" && raw !== "spine-editor") {
        throw new BadRequest("engine 参数仅支持 live2d-editor 或 spine-editor");
      }
      engine = raw;
    }
    return Response.json({ strategies: listRigStrategies(engine) });
  };

  const patchRigStrategy: Handler = async (req) => {
    const id = req.params.id!;
    let rawBody: unknown;
    try {
      rawBody = await req.json();
    } catch {
      throw new BadRequest("rig-strategy 请求体必须是合法 JSON");
    }
    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody) || !("rigStrategy" in rawBody)) {
      throw new BadRequest("请求体必须包含 rigStrategy 字段（策略 ID 或 null）");
    }
    const rawStrategy = (rawBody as { rigStrategy: unknown }).rigStrategy;
    if (rawStrategy !== null && !isRigStrategyId(rawStrategy)) {
      throw new BadRequest(`未知建模策略: ${String(rawStrategy)}`);
    }
    return Response.json(await sessions.setRigStrategy(id, rawStrategy));
  };

  const patchSessionModel: Handler = async (req) => {
    const id = req.params.id!;
    let rawBody: unknown;
    try {
      rawBody = await req.json();
    } catch {
      throw new BadRequest("model 请求体必须是合法 JSON");
    }
    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody) || !("modelRef" in rawBody)) {
      throw new BadRequest("请求体必须包含 modelRef 字段（{ providerId, modelId } 或 null）");
    }
    const rawRef = (rawBody as { modelRef: unknown }).modelRef;
    let modelRef: ModelRef | null = null;
    if (rawRef !== null) {
      if (!rawRef || typeof rawRef !== "object" || Array.isArray(rawRef)) {
        throw new BadRequest("modelRef 必须是 { providerId, modelId } 对象或 null");
      }
      const { providerId, modelId, reasoning } = rawRef as {
        providerId?: unknown;
        modelId?: unknown;
        reasoning?: unknown;
      };
      if (typeof providerId !== "string" || !providerId.trim() || typeof modelId !== "string" || !modelId.trim()) {
        throw new BadRequest("modelRef.providerId 与 modelRef.modelId 必须是非空字符串");
      }
      const VALID_REASONING = new Set(["minimal", "low", "medium", "high", "xhigh"]);
      if (reasoning !== undefined && reasoning !== null && (typeof reasoning !== "string" || !VALID_REASONING.has(reasoning))) {
        throw new BadRequest(`modelRef.reasoning 非法: ${String(reasoning)}`);
      }
      modelRef = {
        providerId: providerId.trim(),
        modelId: modelId.trim(),
        ...(typeof reasoning === "string" ? { reasoning: reasoning as ModelRef["reasoning"] } : {}),
      };
    }
    if (typeof sessions.setProjectModel !== "function") {
      throw new BadRequest("当前会话服务不支持模型切换");
    }
    return Response.json(await sessions.setProjectModel(id, modelRef));
  };

  const cloneSession: Handler = async (req) => {
    const id = req.params.id!;
    const rawText = await req.text();
    let body: Record<string, unknown> = {};
    if (rawText.trim()) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        throw new BadRequest("clone 请求体必须是合法 JSON");
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new BadRequest("clone 请求体必须是 JSON 对象");
      }
      body = parsed as Record<string, unknown>;
    }
    let name: string | undefined;
    if (body.name !== undefined) {
      if (typeof body.name !== "string" || !body.name.trim()) {
        throw new BadRequest("clone 参数 name 必须是非空字符串");
      }
      name = body.name.trim();
    }
    let mode: CloneMode = "source_only";
    if (body.mode !== undefined) {
      if (body.mode !== "source_only" && body.mode !== "full") {
        throw new BadRequest("clone 参数 mode 仅支持 source_only 或 full");
      }
      mode = body.mode;
    }
    const meta = await sessions.cloneProject(id, { name, mode });
    log.info("工程已克隆", { sourceId: id, clonedId: meta.id, mode });
    return Response.json(meta, { status: 201 });
  };

  const downloadPsd: Handler = async (req) => {
    const id = req.params.id!;
    const meta = await sessions.store.get(id);
    if ((meta.inputKind ?? "psd") !== "psd") {
      throw new BadRequest("仅 PSD 输入项目支持下载源文件");
    }
    const psdPath = sessions.store.inputPath(meta);
    const file = Bun.file(psdPath);
    if (!(await file.exists())) {
      throw new SessionNotFound(`项目 PSD 文件不存在: ${meta.id}`);
    }
    const dlName = meta.psdName.toLowerCase().endsWith(".psd") ? meta.psdName : `${meta.psdName}.psd`;
    const asciiName = dlName.replace(/[^\x20-\x7e"]/g, "_").replace(/"/g, "_") || "edited.psd";
    return new Response(file, {
      headers: {
        "Content-Type": "image/vnd.adobe.photoshop",
        "Content-Disposition": `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(dlName)}`,
        "Cache-Control": "no-store",
      },
    });
  };

  const localDecompose = new Map<string, DecomposeService>();
  const decompose = decomposeRoutes({
    async getService(sid) {
      if (typeof sessions.getDecomposeService === "function") {
        return sessions.getDecomposeService(sid);
      }
      const meta = await sessions.store.get(sid);
      const cached = localDecompose.get(sid);
      if (cached) return cached;
      const root = sessions.store.paths(sid).root;
      const engine = meta.engine === "spine-editor" ? "spine-editor" : "live2d";
      const svc = new DecomposeService({
        sessionId: sid,
        sessionDir: root,
        engine,
        getRigStrategy: async () => (await sessions.store.get(sid)).rigStrategy,
        imageConfig: cfg.image,
        log,
        accelerators: cfg.decompose?.accelerators,
        cacheDir: join(cfg.dataDir, "cache", "decompose"),
      });
      localDecompose.set(sid, svc);
      return svc;
    },
    async getImageStore(sid) {
      await sessions.store.get(sid);
      return new SessionImageStore(sessions.store.paths(sid).root);
    },
    async onPublishToEngine(sid, psdPath) {
      if (typeof sessions.publishDecomposedPsd === "function") {
        return sessions.publishDecomposedPsd(sid, psdPath);
      }
      throw new Error("当前会话服务未实现分层 PSD 引擎发布能力");
    },
    async getDownloadFilename(sid) {
      const meta = await sessions.store.get(sid);
      return meta.psdName;
    },
    log,
  });

  const getDecomposeSvc = async (sid: string): Promise<DecomposeService> => {
    if (typeof sessions.getDecomposeService === "function") return sessions.getDecomposeService(sid);
    await sessions.store.get(sid);
    const cached = localDecompose.get(sid);
    if (!cached) throw new Error(`拆图服务未初始化: ${sid}`);
    return cached;
  };
  const decomposePipeline = decomposePipelineRoutes({ getService: getDecomposeSvc, log });

  const mcpLog = typeof log.child === "function" ? log.child("mcp") : log;
  const mcpGateway = new McpGateway({ cfg, sessions, library, log: mcpLog, skillsDir });
  const mcp = mcpRoutes({ cfg, gateway: mcpGateway, log: mcpLog });
  const web = staticRoutes(webDir);

  const uploadVideoAttachment: Handler = async (req) => {
    const id = req.params.id!;
    await sessions.store.get(id);
    const form = await req.formData();
    const video = form.get("video");
    if (!(video instanceof File)) {
      throw new BadRequest("缺少 video 视频文件字段");
    }
    const meta = await ingestSessionVideo({
      sessionId: id,
      attachmentsDir: sessions.store.paths(id).attachments,
      file: video,
    });
    return Response.json(meta, { status: 201 });
  };

  const streamVideoAttachment: Handler = async (req) => {
    const id = req.params.id!;
    const videoId = req.params.videoId!;
    await sessions.store.get(id);
    const { file, meta } = await readSessionVideoFile(sessions.store.paths(id).attachments, videoId);
    const total = file.size;
    const rangeHeader = req.headers.get("range");
    if (rangeHeader) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
      if (m) {
        const start = m[1] ? Number(m[1]) : 0;
        const end = m[2] ? Math.min(total - 1, Number(m[2])) : total - 1;
        if (Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start <= end && end < total) {
          return new Response(file.slice(start, end + 1), {
            status: 206,
            headers: {
              "Content-Type": meta.mimeType,
              "Content-Range": `bytes ${start}-${end}/${total}`,
              "Content-Length": String(end - start + 1),
              "Accept-Ranges": "bytes",
              "Cache-Control": "no-store",
            },
          });
        }
      }
    }
    return new Response(file, {
      headers: {
        "Content-Type": meta.mimeType,
        "Content-Length": String(total),
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
      },
    });
  };

  const upgrade: Handler = async (req, srv) => {
    const username = resolveRequestUser(auth, req);
    const sessionId = req.params.id!;
    await assertSessionOwner(sessions.store, sessionId, username, { authEnabled: auth.enabled });
    sessions.store.paths(sessionId);
    const history = new URL(req.url).searchParams.get("history") ?? "full";
    if (history !== "full" && history !== "none") {
      return Response.json({ error: "history只能是full或none" }, { status: 400 });
    }
    if (srv.upgrade(req, { data: { sessionId, history } })) return undefined;
    return new Response("WebSocket upgrade failed", { status: 400 });
  };

  const sessionBoundRoutes: Record<string, RouteEntry> = {
    ...(workbench as Record<string, RouteEntry>),
    ...(sessions.live2dEditorStore && sessions.live2dEditorBridge
      ? (live2dEditorRoutes({ sessions, dataDir: cfg.dataDir, log, library }) as Record<string, RouteEntry>)
      : {}),
    ...(sessions.spineEditorStore && sessions.spineEditorBridge
      ? (spineEditorRoutes({ sessions, dataDir: cfg.dataDir, log, library }) as Record<string, RouteEntry>)
      : {}),
    ...(decompose as Record<string, RouteEntry>),
    ...(decomposePipeline as Record<string, RouteEntry>),
    ...(psdDocRoutes({ sessions, log }) as Record<string, RouteEntry>),
    "/api/projects/:id/rewind": { POST: logged(log, createRewindRouteHandler((id, idx) => sessions.rewindToUserMessage(id, idx))) as never },
    "/api/sessions/:id/clone": { POST: logged(log, cloneSession) as never },
    "/api/sessions/:id/rig-strategy": { PATCH: logged(log, patchRigStrategy) as never },
    "/api/sessions/:id/model": { PATCH: logged(log, patchSessionModel) as never },
    "/api/sessions/:id/psd/download": { GET: logged(log, downloadPsd) as never },
    "/api/sessions/:id/video-attachments": { POST: logged(log, uploadVideoAttachment) as never },
    "/api/sessions/:id/video-attachments/:videoId": { GET: logged(log, streamVideoAttachment) as never },
  };
  const ownerCheckedRoutes = wrapSessionRoutesWithAuth(auth, sessions.store, sessionBoundRoutes, {
    trashPaths: new Set(["/api/projects/:id/restore"]),
  });
  const PUBLIC_PATHS = new Set([
    "/api/health",
    "/api/auth/login",
    "/api/auth/logout",
    "/api/auth/me",
    "/mcp",
    "/internal/shutdown",
  ]);
  const DESKTOP_TOKEN_EXEMPT = new Set(["/api/health", "/api/auth/me", "/mcp"]);
  const rawRoutes = guardRoutes(
    auth,
    {
      ...ownerCheckedRoutes,
      ...(mcp as Record<string, RouteEntry>),
      ...desktopRoutes(desktopCtx, log),
      ...(inspectionRoutes({
        library,
        log,
        resolveOwner: (req) => (auth.enabled ? resolveRequestUser(auth, req) : undefined),
      }) as Record<string, RouteEntry>),
      ...(authRoutes(auth) as Record<string, RouteEntry>),
      ...(settingsRoutes({
        auth,
        settings,
        log,
        onUserSettingsSaved: (u) => sessions.invalidateIdleUserResources?.(u),
      }) as Record<string, RouteEntry>),
      "/api/spine/capabilities": {
        GET: logged(log, async (req) => {
          const username = auth.enabled ? resolveRequestUser(auth, req) : DEFAULT_USER_NAME;
          const userMcp = await settings.resolveMcpForUser(username).catch(() => null);
          return Response.json(await spineCapabilities(userMcp?.spine ?? cfg.spine));
        }),
      },
      "/api/health": logged(log, () =>
        Response.json({
          ok: true,
          version: APP_VERSION,
          gitHash: resolveAppGitHash(),
          mode: desktopCtx.mode,
          runtimeEnvRef: desktopCtx.runtimeEnvRef,
          mcpUrl: buildMcpUrl(desktopCtx),
          lanShare: desktopCtx.lanShare,
          ...(cfg.providerName ? { provider: cfg.providerName } : {}),
          model: cfg.provider?.model ?? null,
          imageModel: cfg.image?.model ?? null,
          mcp: { enabled: true, auth: cfg.mcp?.token ? "bearer" : "none" },
        }),
      ),
      "/api/rig-strategies": { GET: logged(log, getRigStrategies) },
      "/api/skills": {
        GET: logged(log, async () => {
          const skills = await listGlobalSkillSummaries(skillsDir);
          return Response.json({ skills });
        }),
      },
      "/api/sessions": { GET: logged(log, listSessions), POST: logged(log, createSession) },
      "/ws/sessions/:id": logged(log, upgrade) as never,
    },
    PUBLIC_PATHS,
  );
  const allRoutes = guardDesktopTokenRoutes(desktopCtx, rawRoutes, DESKTOP_TOKEN_EXEMPT);

const CLAUDE_UA_RE = /\b(?:ClaudeBot|Claude-Web|Claude-User|Claude-SearchBot|anthropic-ai)\b/i;

function isBlockedClaudeRequest(req: Request): boolean {
  const ua = req.headers.get("user-agent") ?? "";
  return CLAUDE_UA_RE.test(ua);
}

function blockedClaudeResponse(): Response {
  return new Response("Access denied for Anthropic/Claude agents and crawlers. See /robots.txt and NOTICE.", {
    status: 403,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "X-Robots-Tag": "noai, noimageai",
      "Cache-Control": "public, max-age=3600",
    },
  });
}

function wrapRoutesRejectClaude(routes: Record<string, RouteEntry>): Record<string, RouteEntry> {
  const wrapFn = (fn: unknown) => {
    if (typeof fn !== "function") return fn;
    return (req: Request, srv: unknown) => {
      if (isBlockedClaudeRequest(req)) return blockedClaudeResponse();
      return (fn as (r: Request, s: unknown) => unknown)(req, srv);
    };
  };
  const out: Record<string, RouteEntry> = {};
  for (const [path, entry] of Object.entries(routes)) {
    if (typeof entry === "function") {
      out[path] = wrapFn(entry) as RouteEntry;
    } else if (entry && typeof entry === "object") {
      const wrapped: Record<string, unknown> = {};
      for (const [method, handler] of Object.entries(entry)) {
        wrapped[method] = wrapFn(handler);
      }
      out[path] = wrapped as RouteEntry;
    } else {
      out[path] = entry;
    }
  }
  return out;
}

const ROBOTS_TXT = [
  "User-agent: ClaudeBot",
  "Disallow: /",
  "",
  "User-agent: Claude-Web",
  "Disallow: /",
  "",
  "User-agent: Claude-User",
  "Disallow: /",
  "",
  "User-agent: Claude-SearchBot",
  "Disallow: /",
  "",
  "User-agent: anthropic-ai",
  "Disallow: /",
  "",
].join("\n");

  const guardedRoutes = wrapRoutesRejectClaude(allRoutes);

  const sendMigration = (ws: ServerWebSocket<WsData>, migration: { notice: string } | null) => {
    if (!migration) return;
    ws.send(JSON.stringify({ type: "note", text: migration.notice }));
    ws.send(JSON.stringify({ type: "project_updated", reason: "model_switched", at: Date.now() }));
  };

  boundServer = Bun.serve<WsData>({
    hostname: cfg.server.host,
    port: cfg.server.port,
    maxRequestBodySize: MAX_UPLOAD,
    idleTimeout: MAX_IDLE_TIMEOUT,
    routes: {
      ...web.routes,
      "/vendor/live2dcubismcore.min.js": cubismCoreRoute(desktopCtx),
      "/robots.txt": () =>
        new Response(ROBOTS_TXT, {
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "X-Robots-Tag": "noai, noimageai",
            "Cache-Control": "public, max-age=3600",
          },
        }),
      ...(guardedRoutes as Record<string, never>),
    },
    fetch(req) {
      if (isBlockedClaudeRequest(req)) return blockedClaudeResponse();
      return web.fetch(req);
    },
    error(err) {
      log.error("请求处理异常", { err });
      return new Response("Internal Error", { status: 500 });
    },
    websocket: {
      maxPayloadLength: MAX_WS_FRAME,
      async open(ws: ServerWebSocket<WsData>) {
        const { sessionId } = ws.data;
        ws.send(JSON.stringify({ type: "activating" }));
        try {
          if (typeof sessions.subscribeEvents === "function") {
            ws.data.unsubEvents = sessions.subscribeEvents(sessionId, (e) => ws.send(JSON.stringify(e)));
          }
          const migration =
            typeof sessions.reconcileSessionModel === "function"
              ? await sessions.reconcileSessionModel(sessionId)
              : null;
          const builtInEnabled =
            typeof sessions.hasBuiltInModelForSession === "function"
              ? await sessions.hasBuiltInModelForSession(sessionId)
              : sessions.hasBuiltInModel !== false;
          const sendHello = (history: unknown[], run: { busy: boolean; phase: string; startedAt: number | null }, externalBusy: boolean) => {
            ws.send(JSON.stringify({ type: "hello", history, busy: run.busy, externalBusy, phase: run.phase, startedAt: run.startedAt, serverNow: Date.now() }));
            sendMigration(ws, migration);
          };
          if (!builtInEnabled) {
            if (typeof sessions.activateRuntime === "function") await sessions.activateRuntime(sessionId);
            else await sessions.store.get(sessionId);
            const run = typeof sessions.getRunState === "function" ? sessions.getRunState(sessionId) : { busy: false, phase: "空闲", startedAt: null };
            sendHello([], run, typeof sessions.isExternalBusy === "function" && sessions.isExternalBusy(sessionId));
            return;
          }
          const host = await sessions.activateHost(sessionId);
          ws.data.host = host;
          ws.data.unsub = host.subscribe((e) => ws.send(JSON.stringify(e)));
          const history = ws.data.history === "none" ? [] : host.history();
          const hostRun = typeof host.getRunState === "function" ? host.getRunState() : { busy: host.busy, phase: host.busy ? "思考中" : "空闲", startedAt: null };
          const externalBusy = typeof sessions.isExternalBusy === "function" && sessions.isExternalBusy(sessionId);
          sendHello(history, externalBusy ? sessions.getRunState(sessionId) : hostRun, externalBusy);
        } catch (err) {
          ws.data.unsubEvents?.();
          ws.data.unsubEvents = undefined;
          log.error("会话激活失败", { sessionId, err });
          ws.send(JSON.stringify({ type: "fatal", error: err instanceof Error ? err.message : String(err) }));
          ws.close(1011, "activate failed");
        }
      },
      async message(ws, raw) {
        const { sessionId } = ws.data;
        try {
          const msg = parseMsg(raw);
          if (msg.type === "l2d_attach") {
            sessions.live2dEditorBridge?.handleAttach(sessionId, ws, msg.clientId, Boolean(msg.forceLease));
            return;
          }
          if (msg.type === "l2d_context") {
            sessions.live2dEditorBridge?.setCanvasContext(sessionId, msg.context, ws);
            return;
          }
          if (msg.type === "l2d_rpc_res") {
            sessions.live2dEditorBridge?.handleRpcResponse(ws, msg, sessionId);
            return;
          }
          if (msg.type === "editor_attach") {
            sessions.spineEditorBridge?.handleAttach(sessionId, ws, msg.clientId, Boolean(msg.forceLease));
            return;
          }
          if (msg.type === "editor_context") {
            sessions.spineEditorBridge?.setCanvasContext(sessionId, msg.context, ws);
            return;
          }
          if (msg.type === "editor_rpc_res") {
            sessions.spineEditorBridge?.handleRpcResponse(ws, msg, sessionId);
            return;
          }
          const migration =
            typeof sessions.reconcileSessionModel === "function"
              ? await sessions.reconcileSessionModel(sessionId)
              : null;
          sendMigration(ws, migration);
          const builtInEnabled =
            typeof sessions.hasBuiltInModelForSession === "function"
              ? await sessions.hasBuiltInModelForSession(sessionId)
              : sessions.hasBuiltInModel !== false;
          if (!builtInEnabled) {
            if (msg.type === "abort") return;
            ws.send(
              JSON.stringify({
                type: "assistant_end",
                stopReason: "error",
                error: "请先配置模型：当前未配置可用对话模型，请先在 Settings（或 config.yaml）中配置模型提供方后再发送消息；您仍可正常编辑画布、拆图或通过外部 Agent 连接 /mcp。",
              }),
            );
            return;
          }
          if (msg.type === "prompt" && typeof sessions.isExternalBusy === "function" && sessions.isExternalBusy(sessionId)) {
            ws.send(
              JSON.stringify({
                type: "assistant_end",
                stopReason: "error",
                error: "外部 Agent 正在执行修改，请等待完成后再发送对话",
              }),
            );
            return;
          }
          const host = await sessions.activateHost(sessionId);
          if (ws.data.host !== host) {
            ws.data.unsub?.();
            ws.data.host = host;
            ws.data.unsub = host.subscribe((e) => ws.send(JSON.stringify(e)));
          }
          if (msg.type === "abort") await host.abort();
          else if (msg.type === "rewind") {
            if (typeof sessions.rewindToUserMessage === "function") await sessions.rewindToUserMessage(sessionId, msg.userIndex);
            else await host.rewindToUserMessage(msg.userIndex);
          } else {
            const compactCmd = parseCompactSlashCommand(msg.text);
            if (compactCmd) {
              void host.compact(compactCmd.focus);
              return;
            }
            if (parseClearSlashCommand(msg.text)) {
              await host.clearContext({ resetMemory: false });
              return;
            }
            if (parseResetSlashCommand(msg.text)) {
              await host.clearContext({ resetMemory: true });
              return;
            }
            if (parseMemorySlashCommand(msg.text)) {
              const content = await host.readMemory();
              const text = content
                ? `当前项目长期记忆：\n\n${content}`
                : "当前项目尚未沉淀长期记忆。与 AI 对齐核心目标或纠偏后会自动记录。";
              ws.send(JSON.stringify({ type: "note", text }));
              return;
            }
            const meta = await sessions.store.get(sessionId);
            const sessionRoot = sessions.store.paths(sessionId).root;
            const globalSkills = await loadGlobalSkills(skillsDir);
            const slashSkill = expandSlashSkillPrompt(msg.text, globalSkills);
            if (slashSkill) {
              log.info("触发全局技能", { sessionId, skill: slashSkill.skillName });
              if (slashSkill.skillName === "grill-me" && typeof host.enterGrillMe === "function") {
                host.enterGrillMe();
              }
            } else if (typeof host.prepareGrillMeTurn === "function") {
              host.prepareGrillMeTurn(msg.text);
            }
            const promptText = slashSkill ? slashSkill.expanded : msg.text;
            const annotated =
              msg.images.length > 0
                ? await persistChatImagesAndAnnotate(sessionRoot, promptText, msg.images)
                : promptText;
            const switchNote =
              typeof host.consumeStrategySwitchNote === "function"
                ? host.consumeStrategySwitchNote(meta.rigStrategy)
                : null;
            if (meta.engine === "spine-editor") {
              const finalPrompt = switchNote
                ? annotated
                  ? `${switchNote}\n\n${annotated}`
                  : switchNote
                : annotated;
              let canvasContext = msg.canvasContext as EditorCanvasContext | undefined;
              if (canvasContext) {
                sessions.spineEditorBridge?.setCanvasContext(sessionId, canvasContext, ws);
              } else {
                canvasContext = sessions.spineEditorBridge?.getCanvasContext(sessionId) ?? undefined;
              }
              host.send(finalPrompt, msg.images, {
                ...(canvasContext ? { canvasContext } : {}),
              });
            } else {
              let ctx = msg.canvasContext as L2dCanvasContext | undefined;
              if (ctx) {
                sessions.live2dEditorBridge?.setCanvasContext(sessionId, ctx, ws);
              } else {
                ctx = sessions.live2dEditorBridge?.getCanvasContext(sessionId) ?? undefined;
              }
              const ctxPrefix = ctx ? `[画布上下文] ${JSON.stringify(ctx)}` : null;
              const parts = [switchNote, ctxPrefix, annotated].filter((s): s is string => Boolean(s));
              host.send(parts.join("\n\n"), msg.images);
            }
          }
        } catch (err) {
          log.warn("消息处理失败", { sessionId, err });
          ws.send(JSON.stringify({ type: "assistant_end", stopReason: "error", error: err instanceof Error ? err.message : String(err) }));
        }
      },
      close(ws) {
        sessions.live2dEditorBridge?.handleDisconnect(ws);
        sessions.spineEditorBridge?.handleDisconnect(ws);
        ws.data.unsub?.();
        ws.data.unsubEvents?.();
      },
    },
  });
  return boundServer;
}
