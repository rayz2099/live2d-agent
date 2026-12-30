import { copyFile, mkdir, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { ForbiddenSessionError } from "../auth/ownership";
import { UnauthorizedError } from "../auth/routes";
import {
  DeliveryError,
  resolveCustomOutputDir,
  revealInFinder,
  sanitizeFileStem,
  serveSessionExportDownload,
  transcodeWebglVideo,
  writeSessionExportRecord,
  type ExportRecord,
} from "../export-delivery";
import type { AssetLibrary } from "../library";
import type { Logger } from "../log";
import { PsdDocStore } from "../psd-doc";
import { PsdDocError } from "../psd-doc/types";
import { ProjectBusyError, type SessionService } from "../session/service";
import { SessionNotFound } from "../session/store";
import { applyCommercialAutoRig, type AutoRigPreset } from "./auto-rig-builder";
import { projectToRigIr, rigIrToProject, type RigIrJson } from "../../packages/live2d-editor/src/core/rigIr";
import { hotRefreshProjectAtlasesOnDisk } from "./atlas-hot-refresh";
import { repackProjectAtlasesFromPsdDisk } from "./atlas-psd-repack";
import { loadSiblingCan3Clips } from "./can3-import";
import { repackProjectAtlasesOnDisk } from "./atlas-repack";
import { applyPsdManifestOffline, syncPsdToLive2dEditor } from "./psd-sync";
import { compileAndPackCubism53Export, importFromCmo3OrPsd, importPsdDocToSourceLinkedRigIr } from "./native-cubism-compiler";
import { migrateProjectToSourceLayers } from "./source-layer-migrate";
import type { Live2dProject } from "../../packages/live2d-editor/src/core/model";
import { Live2dEditorStore } from "./store";
import {
  decodeImageBase64Payload,
  parseLive2dVideoFormat,
  resolveJsonImportSourcePath,
} from "./route-helpers";
import {
  MAX_VIDEO_CHUNK_BYTES,
  VideoUploadSessionStore,
} from "./video-upload-store";
import {
  Live2dEditorError,
  type CompileCubism53Request,
  type Live2dProjectSnapshot,
} from "./types";

interface TimeoutServer {
  timeout(req: Request, seconds: number): void;
}

export interface Live2dEditorRoutesDeps {
  sessions: SessionService;
  dataDir: string;
  log: Logger;
  library?: AssetLibrary;
}

/**
 * 挂载交互式 Live2D 编辑器（live2d-editor）HTTP 路由：
 * 统一纳入 server.ts sessionBoundRoutes 与 ownership 校验，避免越权访问或路径穿越。
 */
export function live2dEditorRoutes(deps: Live2dEditorRoutesDeps) {
  const { sessions, dataDir, log, library } = deps;
  const editorStore = sessions.live2dEditorStore;
  const bridge = sessions.live2dEditorBridge;
  const videoUploads = new VideoUploadSessionStore();

  const route =
    (run: (req: Bun.BunRequest) => Promise<Response>) =>
    async (req: Bun.BunRequest, srv?: TimeoutServer): Promise<Response> => {
      srv?.timeout(req, 0);
      try {
        return await run(req);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const status =
          err instanceof UnauthorizedError
            ? 401
            : err instanceof ForbiddenSessionError
              ? 403
              : err instanceof SessionNotFound
                ? 404
                : err instanceof Live2dEditorError || err instanceof DeliveryError
                  ? err.status
                  : err instanceof ProjectBusyError
                    ? 409
                    : err instanceof PsdDocError || err instanceof SyntaxError
                      ? 400
                      : 500;
        log.warn("Live2D 编辑器路由异常", { path: new URL(req.url).pathname, status, error: msg });
        const body: Record<string, unknown> = { error: msg };
        if (err instanceof Live2dEditorError && err.code) {
          body.code = err.code;
        }
        if (err instanceof Live2dEditorError && status === 409 && req.params?.id) {
          body.holderClientId = bridge.getLeaseInfo(req.params.id).holderClientId;
        }
        return Response.json(body, { status });
      }
    };

  const parseJsonObject = async (req: Request, required = true): Promise<Record<string, unknown>> => {
    const text = await req.text();
    if (!text.trim()) {
      if (!required) return {};
      throw new Live2dEditorError("请求体不能为空 JSON", 400, "EMPTY_BODY");
    }
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Live2dEditorError("请求体必须是 JSON 对象", 400, "INVALID_JSON_OBJECT");
    }
    return parsed as Record<string, unknown>;
  };

  /** AI 或外部 MCP 占用工程期间拒绝人工绕过前端发起的写入，仅放行携带活跃 RPC callId 的自身回调。 */
  const assertNotAgentBusy = (id: string, req: Request, allowActiveRpc: boolean): void => {
    if (!sessions.isBusy(id)) return;
    if (allowActiveRpc) {
      const rpcCallId = req.headers.get("x-l2d-rpc-call-id");
      if (bridge.hasPendingRpc(id, rpcCallId)) return;
    }
    throw new ProjectBusyError("AI 或外部 Agent 正在修改该工程，已暂时锁定其他写入；请等待完成或先停止当前任务");
  };

  return {
    "/api/live2d-editor/projects/:id/state": {
      GET: route(async (req) => {
        const id = req.params.id!;
        const snapshot = await editorStore.ensureSnapshot(id);
        const checkpoints = await editorStore.listCheckpoints(id);
        const psdSyncAvailable = await editorStore.hasPsdSyncSource(id);
        const lease = bridge.getLeaseInfo(id);
        const canvasContext = bridge.getCanvasContext(id);
        const pendingIrPath = join(editorStore.paths(id).root, "imported", "rig-ir.json");
        const hasPendingImport = await Bun.file(pendingIrPath).exists();
        return Response.json({
          snapshot,
          imagesBaseUrl: `/api/live2d-editor/projects/${id}/images`,
          checkpoints,
          psdSyncAvailable,
          hasPendingImport,
          activeLeaseId: lease.activeLeaseId,
          holderClientId: lease.holderClientId,
          canvasContext,
        });
      }),
    },

    "/api/live2d-editor/projects/:id/snapshot": {
      PUT: route(async (req) => {
        const id = req.params.id!;
        await editorStore.assertEngine(id);
        const body = await parseJsonObject(req);
        bridge.validateWriteLease(id, body.leaseId);

        let createCheckpoint: { label: string } | undefined;
        if (body.createCheckpoint !== undefined && body.createCheckpoint !== null) {
          if (typeof body.createCheckpoint !== "object" || Array.isArray(body.createCheckpoint)) {
            throw new Live2dEditorError("createCheckpoint 必须是 { label: string } 对象", 400, "INVALID_CHECKPOINT");
          }
          const rawLabel = (body.createCheckpoint as { label?: unknown }).label;
          if (typeof rawLabel !== "string" || !rawLabel.trim()) {
            throw new Live2dEditorError("createCheckpoint.label 必须是非空字符串", 400, "INVALID_CHECKPOINT");
          }
          createCheckpoint = { label: rawLabel.trim() };
        }

        const saved = await editorStore.saveSnapshot(
          id,
          body.snapshot as Live2dProjectSnapshot,
          createCheckpoint ? { createCheckpoint } : undefined,
        );
        const checkpoints = saved.checkpoint ? await editorStore.listCheckpoints(id) : undefined;
        return Response.json({
          ok: true,
          updatedAt: saved.snapshot.updatedAt,
          ...(saved.checkpoint ? { checkpoint: saved.checkpoint, checkpoints } : {}),
        });
      }),
    },

    "/api/live2d-editor/projects/:id/lease": {
      POST: route(async (req) => {
        const id = req.params.id!;
        await editorStore.assertEngine(id);
        const body = await parseJsonObject(req);
        if (typeof body.clientId !== "string" || !body.clientId.trim()) {
          throw new Live2dEditorError("clientId 必须是非空字符串", 400, "INVALID_CLIENT_ID");
        }
        const force = body.force === true || body.forceLease === true;
        return Response.json(bridge.acquireLease(id, body.clientId, force));
      }),
    },

    "/api/live2d-editor/projects/:id/context": {
      GET: route(async (req) => {
        const id = req.params.id!;
        await editorStore.assertEngine(id);
        return Response.json({
          canvasContext: bridge.getCanvasContext(id),
          lease: bridge.getLeaseInfo(id),
        });
      }),
      POST: route(async (req) => {
        const id = req.params.id!;
        await editorStore.assertEngine(id);
        const body = await parseJsonObject(req);
        const rawCtx = body.context !== undefined ? body.context : body;
        const canvasContext = bridge.setCanvasContext(id, rawCtx);
        return Response.json({ ok: true, canvasContext });
      }),
    },

    "/api/live2d-editor/projects/:id/images": {
      POST: route(async (req) => {
        const id = req.params.id!;
        await editorStore.assertEngine(id);
        const ct = (req.headers.get("content-type") ?? "").toLowerCase();

        let rawAssetId = "";
        let pngBytes: Uint8Array;
        if (ct.includes("multipart/form-data")) {
          const form = await req.formData();
          const file = form.get("file") ?? form.get("image");
          if (!(file instanceof File) || file.size === 0) {
            throw new Live2dEditorError("缺少上传的图片 file 字段", 400, "MISSING_FILE");
          }
          const formAssetId = form.get("assetId");
          rawAssetId =
            typeof formAssetId === "string" && formAssetId.trim()
              ? formAssetId.trim()
              : Live2dEditorStore.normalizeFilenameStem(file.name, `img_${crypto.randomUUID().slice(0, 8)}`);
          pngBytes = new Uint8Array(await file.arrayBuffer());
        } else {
          const body = await parseJsonObject(req);
          const b64 =
            typeof body.pngBase64 === "string"
              ? body.pngBase64
              : typeof body.dataUrl === "string"
                ? body.dataUrl
                : typeof body.data === "string"
                  ? body.data
                  : "";
          if (!b64) {
            throw new Live2dEditorError("缺少 pngBase64 / dataUrl 图片字段", 400, "MISSING_IMAGE_DATA");
          }
          rawAssetId =
            typeof body.assetId === "string" && body.assetId.trim()
              ? body.assetId.trim()
              : `img_${crypto.randomUUID().slice(0, 8)}`;
          pngBytes = decodeImageBase64Payload(b64);
        }

        const saved = await editorStore.saveImage(id, rawAssetId, pngBytes);
        return Response.json({ ok: true, ...saved }, { status: 201 });
      }),
    },

    "/api/live2d-editor/projects/:id/images/:name": {
      GET: route(async (req) => {
        const id = req.params.id!;
        const rawName = decodeURIComponent(req.params.name ?? "");
        const { file } = await editorStore.readImageFile(id, rawName);
        const etag = `"l2d-${file.size}-${Math.trunc(file.lastModified)}"`;
        const headers = {
          "Content-Type": "image/png",
          "Cache-Control": "private, max-age=0, must-revalidate",
          ETag: etag,
          "X-Content-Type-Options": "nosniff",
        };
        if (req.headers.get("if-none-match") === etag) {
          return new Response(null, { status: 304, headers });
        }
        return new Response(file, { headers });
      }),
    },

    "/api/live2d-editor/projects/:id/checkpoints": {
      GET: route(async (req) => {
        const id = req.params.id!;
        const checkpoints = await editorStore.listCheckpoints(id);
        return Response.json({ checkpoints });
      }),
      POST: route(async (req) => {
        const id = req.params.id!;
        await editorStore.assertEngine(id);
        const body = await parseJsonObject(req);
        const label = typeof body.label === "string" ? body.label.trim() : "";
        if (!label) {
          throw new Live2dEditorError("创建检查点缺少非空 label", 400, "INVALID_CHECKPOINT");
        }
        const snap = await editorStore.readSnapshot(id);
        const saved = await editorStore.saveSnapshot(id, snap, { createCheckpoint: { label } });
        const checkpoints = await editorStore.listCheckpoints(id);
        return Response.json({ ok: true, checkpoint: saved.checkpoint, checkpoints }, { status: 201 });
      }),
    },

    "/api/live2d-editor/projects/:id/checkpoints/:revId": {
      GET: route(async (req) => {
        const id = req.params.id!;
        const revId = basename(decodeURIComponent(req.params.revId ?? ""));
        const snapshot = await editorStore.readCheckpoint(id, revId);
        return Response.json({ snapshot });
      }),
    },

    "/api/live2d-editor/projects/:id/checkpoints/:revId/restore": {
      POST: route(async (req) => {
        const id = req.params.id!;
        assertNotAgentBusy(id, req, false);
        const revId = basename(decodeURIComponent(req.params.revId ?? ""));
        const saved = await editorStore.restoreCheckpoint(id, revId);
        const checkpoints = await editorStore.listCheckpoints(id);
        return Response.json({
          ok: true,
          snapshot: saved.snapshot,
          checkpoint: saved.checkpoint,
          checkpoints,
        });
      }),
    },

    "/api/live2d-editor/projects/:id/sync-psd": {
      POST: route(async (req) => {
        const id = req.params.id!;
        await editorStore.assertEngine(id);
        assertNotAgentBusy(id, req, true);
        const body = await parseJsonObject(req, false);
        const includeHidden = body.includeHidden !== false;
        const manifest = await syncPsdToLive2dEditor(id, sessions.store, editorStore, { includeHidden });

        if (body.apply === true) {
          const existing = (await editorStore.exists(id)) ? await editorStore.readSnapshot(id) : null;
          const nextSnap = applyPsdManifestOffline(existing, manifest);
          await editorStore.saveSnapshot(id, nextSnap);
          return Response.json({ ...manifest, snapshot: nextSnap });
        }
        return Response.json(manifest);
      }),
    },

    "/api/live2d-editor/projects/:id/hot-refresh-atlases": {
      POST: route(async (req) => {
        const id = req.params.id!;
        await editorStore.assertEngine(id);
        assertNotAgentBusy(id, req, true);
        const body = await parseJsonObject(req, false);
        const leaseInfo = bridge.getLeaseInfo(id);
        if (body.leaseId !== undefined || leaseInfo.activeLeaseId) {
          bridge.validateWriteLease(id, body.leaseId);
        }
        const rawTargetLyids = body.targetLyids;
        if (
          rawTargetLyids !== undefined &&
          (!Array.isArray(rawTargetLyids) || !rawTargetLyids.every((n) => typeof n === "number" && Number.isInteger(n)))
        ) {
          throw new Live2dEditorError("targetLyids 必须是整数数组", 400, "INVALID_TARGET_LYIDS");
        }
        const repackIfExpanded = body.repackIfExpanded === true;
        const createMeshesForNew = body.createMeshesForNew === true;
        const includeHidden = body.includeHidden !== false;
        const baseSnap =
          body.snapshot && typeof body.snapshot === "object" && !Array.isArray(body.snapshot)
            ? (body.snapshot as Live2dProjectSnapshot)
            : await editorStore.readSnapshot(id);
        const sPaths = sessions.store.paths(id);
        const ePaths = editorStore.paths(id);
        const psdDoc = new PsdDocStore(sPaths.root);
        const refreshed = await hotRefreshProjectAtlasesOnDisk(
          baseSnap.project as unknown as Live2dProject,
          baseSnap.assetMap ?? {},
          ePaths.images,
          psdDoc,
          { targetLyids: rawTargetLyids as number[] | undefined },
        );

        // 仅在检测到槽位扩边裁切或确实存在未绑定新 PSD 图层时才升级为无损重排，避免日常像素微调空跑装箱。
        const hasNewPsdLayers = createMeshesForNew && refreshed.unmatchedPsdLyids.length > 0;
        if (repackIfExpanded && (refreshed.clippedMeshes.length > 0 || hasNewPsdLayers)) {
          const repacked = await repackProjectAtlasesFromPsdDisk(
            baseSnap.project as unknown as Live2dProject,
            baseSnap.assetMap ?? {},
            ePaths.images,
            psdDoc,
            { createMeshesForNew, includeHidden, assetMap: baseSnap.assetMap ?? {} },
          );
          const nextAssetMap: Live2dProjectSnapshot["assetMap"] = {
            ...(baseSnap.assetMap ?? {}),
            ...repacked.assetMapEntries,
          };
          const nextSnap: Live2dProjectSnapshot = {
            ...baseSnap,
            project: repacked.project as unknown as Live2dProjectSnapshot["project"],
            assetMap: nextAssetMap,
            psdRevision: repacked.revision,
            updatedAt: new Date().toISOString(),
          };
          await editorStore.saveSnapshot(id, nextSnap);
          return Response.json({
            ok: true,
            repacked: true,
            revision: repacked.revision,
            updatedPageIndices: repacked.updatedPageIndices,
            matchedMeshes: refreshed.matchedMeshes,
            unmatchedMeshes: refreshed.unmatchedMeshes,
            ambiguousMeshes: refreshed.ambiguousMeshes,
            skippedMeshes: refreshed.skippedMeshes,
            clippedMeshes: refreshed.clippedMeshes,
            expandedMeshes: repacked.expandedMeshes,
            addedMeshes: repacked.addedMeshes,
            project: repacked.project,
            assetMap: nextAssetMap,
            imagesBaseUrl: `/api/live2d-editor/projects/${id}/images`,
          });
        }

        const nextAssetMap: Live2dProjectSnapshot["assetMap"] = {
          ...(baseSnap.assetMap ?? {}),
          ...refreshed.assetMapEntries,
        };
        const nextSnap: Live2dProjectSnapshot = {
          ...baseSnap,
          assetMap: nextAssetMap,
          psdRevision: refreshed.revision,
          updatedAt: new Date().toISOString(),
        };
        await editorStore.saveSnapshot(id, nextSnap);
        return Response.json({
          ok: true,
          repacked: false,
          revision: refreshed.revision,
          updatedPageIndices: refreshed.updatedPageIndices,
          matchedMeshes: refreshed.matchedMeshes,
          unmatchedMeshes: refreshed.unmatchedMeshes,
          ambiguousMeshes: refreshed.ambiguousMeshes,
          skippedMeshes: refreshed.skippedMeshes,
          clippedMeshes: refreshed.clippedMeshes,
          assetMap: nextAssetMap,
          imagesBaseUrl: `/api/live2d-editor/projects/${id}/images`,
        });
      }),
    },

    "/api/live2d-editor/projects/:id/optimize-atlases": {
      POST: route(async (req) => {
        const id = req.params.id!;
        await editorStore.assertEngine(id);
        assertNotAgentBusy(id, req, true);
        const body = await parseJsonObject(req, false);
        const leaseInfo = bridge.getLeaseInfo(id);
        if (body.leaseId !== undefined || leaseInfo.activeLeaseId) {
          bridge.validateWriteLease(id, body.leaseId);
        }

        const baseSnap =
          body.snapshot && typeof body.snapshot === "object" && !Array.isArray(body.snapshot)
            ? (body.snapshot as Live2dProjectSnapshot)
            : await editorStore.readSnapshot(id);
        const ePaths = editorStore.paths(id);
        const rawMaxSize = typeof body.maxPageSize === "number" && Number.isFinite(body.maxPageSize) ? body.maxPageSize : undefined;
        const repacked = await repackProjectAtlasesOnDisk(
          baseSnap.project as unknown as Live2dProject,
          ePaths.images,
          {
            allowRotate: body.allowRotate !== false,
            onlyIfSmaller: body.force !== true,
            ...(rawMaxSize ? { maxPageSize: rawMaxSize } : {}),
          },
        );
        if (!repacked.changed) {
          return Response.json({ ok: true, changed: false, stats: repacked.stats });
        }

        // 保留非 page-* 散图索引，仅替换图集页条目避免误删同步 PSD 或自定义贴图引用。
        const nextAssetMap: Live2dProjectSnapshot["assetMap"] = {};
        for (const [k, v] of Object.entries(baseSnap.assetMap ?? {})) {
          if (/^page-\d+$/i.test(k) || /^page-\d+\.png$/i.test(v.filename)) continue;
          nextAssetMap[k] = v;
        }
        Object.assign(nextAssetMap, repacked.assetMapEntries);

        const nextSnap: Live2dProjectSnapshot = {
          ...baseSnap,
          project: repacked.project as unknown as Record<string, unknown>,
          assetMap: nextAssetMap,
          updatedAt: new Date().toISOString(),
        };
        const saved = await editorStore.saveSnapshot(id, nextSnap, {
          createCheckpoint: { label: "优化图集装箱" },
        });
        const checkpoints = await editorStore.listCheckpoints(id);
        return Response.json({
          ok: true,
          changed: true,
          stats: repacked.stats,
          snapshot: saved.snapshot,
          checkpoint: saved.checkpoint,
          checkpoints,
          imagesBaseUrl: `/api/live2d-editor/projects/${id}/images`,
        });
      }),
    },

    "/api/live2d-editor/projects/:id/migrate-to-source-layers": {
      POST: route(async (req) => {
        const id = req.params.id!;
        await editorStore.assertEngine(id);
        assertNotAgentBusy(id, req, true);
        const body = await parseJsonObject(req, false);
        const leaseInfo = bridge.getLeaseInfo(id);
        if (body.leaseId !== undefined || leaseInfo.activeLeaseId) {
          bridge.validateWriteLease(id, body.leaseId);
        }
        const baseSnap =
          body.snapshot && typeof body.snapshot === "object" && !Array.isArray(body.snapshot)
            ? (body.snapshot as Live2dProjectSnapshot)
            : await editorStore.readSnapshot(id);
        await editorStore.saveSnapshot(id, baseSnap, { createCheckpoint: { label: "迁移单源图层前备份" } });
        const remeshMeshIds = Array.isArray(body.remeshMeshIds)
          ? body.remeshMeshIds.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
          : undefined;
        const psdDoc = new PsdDocStore(sessions.store.paths(id).root);
        const migrated = await migrateProjectToSourceLayers(
          baseSnap.project as unknown as Live2dProject,
          baseSnap.assetMap ?? {},
          psdDoc,
          { sessionId: id, ...(remeshMeshIds?.length ? { remeshMeshIds } : {}) },
        );
        const nextSnap: Live2dProjectSnapshot = {
          ...baseSnap,
          project: migrated.project as unknown as Record<string, unknown>,
          assetMap: migrated.assetMap,
          psdRevision: migrated.revision,
          updatedAt: new Date().toISOString(),
        };
        const saved = await editorStore.saveSnapshot(id, nextSnap);
        const checkpoints = await editorStore.listCheckpoints(id);
        return Response.json({
          ok: true,
          revision: migrated.revision,
          migratedMeshes: migrated.migratedMeshes,
          needsShapeRebuildMeshes: migrated.needsShapeRebuildMeshes,
          snapshot: saved.snapshot,
          checkpoints,
        });
      }),
    },

    "/api/live2d-editor/projects/:id/import": {
      POST: route(async (req) => {
        const id = req.params.id!;
        const meta = await editorStore.assertEngine(id);
        assertNotAgentBusy(id, req, true);
        const ePaths = editorStore.paths(id);
        const importDir = join(ePaths.root, "imported");
        const ct = (req.headers.get("content-type") ?? "").toLowerCase();

        let inputPath = "";
        let psdRevision: string | undefined;
        let tmpUploadPath: string | null = null;
        let preset: "minimal" | "default" | "full" | undefined;
        let name: string | undefined;

        try {
          if (ct.includes("multipart/form-data")) {
            const form = await req.formData();
            const file = form.get("file");
            if (!(file instanceof File) || file.size === 0) {
              throw new Live2dEditorError("缺少待导入的 .cmo3 / .psd / .psd2live / 图片文件", 400, "MISSING_FILE");
            }
            const safeName = Live2dEditorStore.normalizeFilenameStem(file.name, "input");
            const extMatch = /\.(cmo3|psd|psd2live|png|jpe?g|webp)$/i.exec(file.name);
            if (!extMatch) {
              throw new Live2dEditorError("仅支持导入 .cmo3、.psd、.psd2live 或 .png/.jpg/.webp 文件", 400, "UNSUPPORTED_IMPORT");
            }
            const ext = extMatch[1]!.toLowerCase();
            if (ext === "png" || ext === "jpg" || ext === "jpeg" || ext === "webp") {
              if (typeof sessions.getDecomposeService !== "function") {
                throw new Live2dEditorError("当前服务未启用拆图服务，无法导入平面原画", 500, "DECOMPOSE_UNAVAILABLE");
              }
              const rawBytes = new Uint8Array(await file.arrayBuffer());
              const svc = await sessions.getDecomposeService(id);
              const decomposeState = await svc.initFromUpload(rawBytes, file.name, { replace: true });
              const manifest = await syncPsdToLive2dEditor(id, sessions.store, editorStore);
              const existingSnap = (await editorStore.exists(id)) ? await editorStore.readSnapshot(id) : null;
              const nextSnap = applyPsdManifestOffline(existingSnap, manifest);
              await editorStore.saveSnapshot(id, nextSnap);
              return Response.json({
                ok: true,
                importedKind: "image",
                stageMode: "decompose",
                decomposeState,
                images: [],
                imagesBaseUrl: `/api/live2d-editor/projects/${id}/images`,
                summary: { canvas: manifest.canvas, layers: manifest.layers.length },
              });
            }
            tmpUploadPath = join(ePaths.root, `.upload-${safeName}.${ext}`);
            await mkdir(ePaths.root, { recursive: true });
            await Bun.write(tmpUploadPath, new Uint8Array(await file.arrayBuffer()));
            if (ext === "psd") {
              const psdDoc = new PsdDocStore(sessions.store.paths(id).root);
              if (await psdDoc.exists()) {
                await rm(psdDoc.rootDir, { recursive: true, force: true });
              }
              await psdDoc.initFromPsd(tmpUploadPath);
              const rawName = String(form.get("name") ?? "").trim();
              const linked = await importPsdDocToSourceLinkedRigIr(psdDoc, {
                rootPartName: rawName || meta.name,
                sessionId: id,
              });
              return Response.json({
                ok: true,
                psdRevision: linked.psdRevision,
                rigIr: linked.rigIr,
                assetMap: linked.assetMap,
                images: [],
                imagesBaseUrl: `/api/live2d-editor/projects/${id}/images`,
                summary: linked.stdoutSummary,
              });
            }
            inputPath = tmpUploadPath;
            const rawPreset = String(form.get("preset") ?? "").trim();
            if (rawPreset === "minimal" || rawPreset === "default" || rawPreset === "full") {
              preset = rawPreset;
            }
            const rawName = String(form.get("name") ?? "").trim();
            if (rawName) name = rawName;
          } else {
            const body = await parseJsonObject(req, false);
            let hasExplicitPreset = false;
            if (body.preset !== undefined) {
              if (body.preset !== "minimal" && body.preset !== "default" && body.preset !== "full") {
                throw new Live2dEditorError("preset 仅支持 minimal、default 或 full", 400, "INVALID_PRESET");
              }
              preset = body.preset;
              hasExplicitPreset = true;
            }
            if (typeof body.name === "string" && body.name.trim()) {
              name = body.name.trim();
            }
            // 无显式 inputPath 且已存在 psd-doc 时直接构建单源模式 RigIR，不再物化中间 source.psd。
            const hasExplicitPath = typeof body.inputPath === "string" && body.inputPath.trim().length > 0;
            const psdDoc = new PsdDocStore(sessions.store.paths(id).root);
            if (!hasExplicitPath && (await psdDoc.exists())) {
              const linked = await importPsdDocToSourceLinkedRigIr(psdDoc, {
                rootPartName: name ?? meta.name,
                sessionId: id,
              });
              let outRigIr = linked.rigIr;
              let autoRigSummary: unknown;
              if (hasExplicitPreset || body.autoRig === true) {
                const proj = rigIrToProject(linked.rigIr as unknown as RigIrJson);
                autoRigSummary = applyCommercialAutoRig(proj, preset as AutoRigPreset);
                outRigIr = projectToRigIr(proj) as unknown as Record<string, unknown>;
              }
              return Response.json({
                ok: true,
                psdRevision: linked.psdRevision,
                rigIr: outRigIr,
                assetMap: linked.assetMap,
                images: [],
                imagesBaseUrl: `/api/live2d-editor/projects/${id}/images`,
                summary: autoRigSummary ? { ...(linked.stdoutSummary as Record<string, unknown>), autoRig: autoRigSummary } : linked.stdoutSummary,
              });
            }
            const resolvedSrc = await resolveJsonImportSourcePath({
              id,
              meta,
              body,
              ePaths,
              sessions,
            });
            inputPath = resolvedSrc.inputPath;
            psdRevision = resolvedSrc.psdRevision;
          }

          await rm(importDir, { recursive: true, force: true });
          const imported = await importFromCmo3OrPsd(inputPath, importDir, {
            preset,
            name: name ?? meta.name,
          });
          // 若是本地 .cmo3 且未内含动作片段，自动挂载同目录关联的 .can3 动画。
          if (!tmpUploadPath && inputPath.toLowerCase().endsWith(".cmo3")) {
            const rawIr = imported.rigIr as Record<string, unknown>;
            const existingClips = Array.isArray(rawIr.clips) ? rawIr.clips : [];
            if (existingClips.length === 0) {
              const rawParams = Array.isArray(rawIr.parameters) ? rawIr.parameters : [];
              const rawParts = Array.isArray(rawIr.parts) ? rawIr.parts : [];
              const validParamIds = new Set(
                rawParams
                  .map((p) => (p && typeof p === "object" ? String((p as { id?: unknown }).id ?? "") : ""))
                  .filter(Boolean),
              );
              const validPartIds = new Set(
                rawParts
                  .map((p) => (p && typeof p === "object" ? String((p as { id?: unknown }).id ?? "") : ""))
                  .filter(Boolean),
              );
              const siblingClips = await loadSiblingCan3Clips(inputPath, { validParamIds, validPartIds });
              if (siblingClips.length > 0) {
                rawIr.clips = siblingClips;
              }
            }
          }
          await mkdir(ePaths.images, { recursive: true });
          for (const fname of imported.imageFiles) {
            await copyFile(join(imported.imagesDir, fname), join(ePaths.images, fname));
          }
          const imagesBaseUrl = `/api/live2d-editor/projects/${id}/images`;
          return Response.json({
            ok: true,
            ...(psdRevision ? { psdRevision } : {}),
            rigIr: imported.rigIr,
            images: imported.imageFiles,
            imagesBaseUrl,
            summary: imported.stdoutSummary,
          });
        } finally {
          if (tmpUploadPath) {
            await rm(tmpUploadPath, { force: true }).catch(() => undefined);
          }
        }
      }),
    },

    "/api/live2d-editor/projects/:id/exports/cubism53": {
      POST: route(async (req) => {
        const id = req.params.id!;
        const meta = await editorStore.assertEngine(id);
        const body = (await parseJsonObject(req)) as unknown as CompileCubism53Request;
        let rigIr = body.rigIr;
        if (!rigIr) {
          const importedIrPath = join(editorStore.paths(id).root, "imported", "rig-ir.json");
          const importedFile = Bun.file(importedIrPath);
          if (await importedFile.exists()) {
            rigIr = (await importedFile.json()) as Record<string, unknown>;
          }
        }
        if (!rigIr || typeof rigIr !== "object" || Array.isArray(rigIr)) {
          throw new Live2dEditorError("缺少待编译的 rigIr JSON 对象", 400, "MISSING_RIG_IR");
        }
        const ePaths = editorStore.paths(id);
        const result = await compileAndPackCubism53Export({
          sessionId: id,
          projectName: meta.name,
          sessionRoot: sessions.store.paths(id).root,
          dataDir,
          imagesDir: ePaths.images,
          exportsDir: ePaths.exports,
          rigIr,
          input: body,
          ...(library
            ? {
                registerLibraryDir: async (dir: string) => {
                  const assets = await library.register(dir, { output: true });
                  return assets.map((a) => a.id);
                },
              }
            : {}),
        });
        return Response.json(result);
      }),
    },

    "/api/live2d-editor/projects/:id/exports/video": {
      POST: route(async (req) => {
        const id = req.params.id!;
        const meta = await editorStore.assertEngine(id);
        const ct = (req.headers.get("content-type") ?? "").toLowerCase();
        if (!ct.includes("multipart/form-data")) {
          throw new Live2dEditorError("视频导出请以 multipart/form-data 上传 WebGL 录制流 video 字段", 400, "VIDEO_REQUIRED");
        }
        const form = await req.formData();
        const video = form.get("video");
        if (!(video instanceof File) || video.size === 0) {
          throw new DeliveryError("缺少 WebGL 录制的视频内容", 400);
        }
        const format = parseLive2dVideoFormat(form.get("format"));
        const motion = String(form.get("motion") ?? "").trim() || "motion";
        const rawDir = form.get("outputDir");
        const outDir =
          typeof rawDir === "string" && rawDir.trim()
            ? resolveCustomOutputDir(rawDir)
            : join(dataDir, "output", id, crypto.randomUUID());
        await mkdir(outDir, { recursive: true });
        const projStem = sanitizeFileStem(meta.name, id);
        const motionStem = sanitizeFileStem(motion, "motion");
        const fileName = `${projStem}-${motionStem}.${format}`;
        const outFilePath = join(outDir, fileName);
        const rawName = video.name.toLowerCase();
        const rawType = video.type.toLowerCase();
        const inputExt =
          rawType.includes("mpng") || rawType.includes("png") || rawName.endsWith(".mpng") || rawName.endsWith(".png")
            ? "mpng"
            : rawType.includes("mjpeg") || rawName.endsWith(".mjpeg")
              ? "mjpeg"
              : rawType.includes("mp4") || rawName.endsWith(".mp4")
                ? "mp4"
                : "webm";
        const rawFps = Number(form.get("fps") ?? "");
        const fps = Number.isFinite(rawFps) && rawFps >= 10 && rawFps <= 60 ? Math.round(rawFps) : undefined;
        const result = await transcodeWebglVideo({
          inputBytes: new Uint8Array(await video.arrayBuffer()),
          inputExt,
          format,
          outFilePath,
          fps,
          signal: req.signal,
        });
        const downloadUrl = `/api/live2d-editor/projects/${id}/exports/download?file=${encodeURIComponent(fileName)}`;
        const record: ExportRecord = {
          exportedAt: new Date().toISOString(),
          target: format,
          motion,
          outputDir: outDir,
          fileName,
          filePath: result.path,
          downloadUrl,
          files: [{ path: result.path, bytes: result.bytes }],
          assets: [],
          report: {
            durationSec: result.durationSec,
            width: result.width,
            height: result.height,
            frameCount: result.frameCount,
            codec: result.codec,
            pixFmt: result.pixFmt,
            hasAlpha: result.hasAlpha,
          },
        };
        await writeSessionExportRecord(sessions.store.paths(id).root, record);
        const openFlag = String(form.get("openInFinder") ?? "");
        if (openFlag === "true" || openFlag === "1") {
          await revealInFinder(result.path);
        }
        return Response.json(record, { status: 201 });
      }),
    },

    "/api/live2d-editor/projects/:id/exports/video/sessions": {
      POST: route(async (req) => {
        const id = req.params.id!;
        const meta = await editorStore.assertEngine(id);
        const body = await parseJsonObject(req, false);
        const format = parseLive2dVideoFormat(body.format);
        const motion = typeof body.motion === "string" && body.motion.trim() ? body.motion.trim() : "motion";
        const rawFps = Number(body.fps ?? 30);
        const fps = Number.isFinite(rawFps) ? Math.max(10, Math.min(60, Math.round(rawFps))) : 30;
        const outDir =
          typeof body.outputDir === "string" && body.outputDir.trim()
            ? resolveCustomOutputDir(body.outputDir)
            : join(dataDir, "output", id, crypto.randomUUID());
        const created = await videoUploads.create({
          projectId: id,
          projectName: meta.name,
          motion,
          fps,
          outDir,
          format,
          openInFinder: body.openInFinder === true,
        });
        return Response.json(created, { status: 201 });
      }),
    },

    "/api/live2d-editor/projects/:id/exports/video/sessions/:uploadId/chunk": {
      POST: route(async (req) => {
        const id = req.params.id!;
        const uploadId = req.params.uploadId!;
        await editorStore.assertEngine(id);
        const rawLen = req.headers.get("content-length");
        if (rawLen !== null) {
          const parsedLen = Number(rawLen);
          if (Number.isFinite(parsedLen) && parsedLen > MAX_VIDEO_CHUNK_BYTES) {
            throw new DeliveryError(
              `单个视频分块超过上限 ${Math.round(MAX_VIDEO_CHUNK_BYTES / (1024 * 1024))}MB`,
              413,
            );
          }
        }
        const rawIdx = req.headers.get("x-chunk-index");
        let chunkIndex: number | undefined;
        if (rawIdx !== null && rawIdx.trim() !== "") {
          const parsedIdx = Number(rawIdx);
          if (!Number.isInteger(parsedIdx) || parsedIdx < 0) {
            throw new DeliveryError(`非法 X-Chunk-Index：${rawIdx}`, 400);
          }
          chunkIndex = parsedIdx;
        }
        const result = await videoUploads.appendChunkStream(id, uploadId, req.body, chunkIndex);
        return Response.json(result);
      }),
    },

    "/api/live2d-editor/projects/:id/exports/video/sessions/:uploadId/finish": {
      POST: route(async (req) => {
        const id = req.params.id!;
        const uploadId = req.params.uploadId!;
        await editorStore.assertEngine(id);
        const result = await videoUploads.finish(id, uploadId, req.signal);
        const downloadUrl = `/api/live2d-editor/projects/${id}/exports/download?file=${encodeURIComponent(result.fileName)}`;
        const record: ExportRecord = {
          exportedAt: new Date().toISOString(),
          target: result.format,
          motion: result.motion,
          outputDir: result.outDir,
          fileName: result.fileName,
          filePath: result.filePath,
          downloadUrl,
          files: [{ path: result.filePath, bytes: result.bytes }],
          assets: [],
          report: {
            durationSec: result.durationSec,
            width: result.width,
            height: result.height,
            frameCount: result.frameCount,
            codec: result.codec,
            pixFmt: result.pixFmt,
            hasAlpha: result.hasAlpha,
          },
        };
        await writeSessionExportRecord(sessions.store.paths(id).root, record);
        if (result.openInFinder) {
          await revealInFinder(result.filePath);
        }
        return Response.json(record, { status: 201 });
      }),
    },

    "/api/live2d-editor/projects/:id/exports/video/sessions/:uploadId": {
      DELETE: route(async (req) => {
        const id = req.params.id!;
        const uploadId = req.params.uploadId!;
        await editorStore.assertEngine(id);
        const res = await videoUploads.cancel(id, uploadId);
        return Response.json({ ok: true, ...res });
      }),
    },

    "/api/live2d-editor/projects/:id/exports/download": {
      GET: route(async (req) => {
        const id = req.params.id!;
        const meta = await editorStore.assertEngine(id);
        return serveSessionExportDownload({
          sessionId: id,
          projectName: meta.name,
          sessionRoot: sessions.store.paths(id).root,
          reqUrl: req.url,
          rangeHeader: req.headers.get("range"),
        });
      }),
    },
  };
}
