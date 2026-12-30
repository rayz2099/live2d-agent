import { basename } from "node:path";
import { ForbiddenSessionError } from "../auth/ownership";
import { UnauthorizedError } from "../auth/routes";
import type { AssetLibrary } from "../library";
import type { Logger } from "../log";
import { PsdDocError } from "../psd-doc/types";
import { ProjectBusyError, type SessionService } from "../session/service";
import { SessionNotFound } from "../session/store";
import { validateAndPackSpine42Export } from "./export-validate";
import { applyManifestToSnapshotOffline, syncPsdToEditor } from "./psd-sync";
import { SpineEditorStore } from "./store";
import { SpineEditorError, type ExternalProjectSnapshot, type Spine42ExportRequest } from "./types";

interface TimeoutServer {
  timeout(req: Request, seconds: number): void;
}

export interface SpineEditorRoutesDeps {
  sessions: SessionService;
  dataDir: string;
  log: Logger;
  library?: AssetLibrary;
}

function decodeImageBase64Payload(raw: string): Uint8Array {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new SpineEditorError("图片 Base64 数据不能为空", 400, "EMPTY_IMAGE");
  }
  const comma = trimmed.indexOf(",");
  const b64 = trimmed.startsWith("data:") && comma >= 0 ? trimmed.slice(comma + 1).trim() : trimmed;
  const buf = Buffer.from(b64, "base64");
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/**
 * 挂载骨骼编辑器（spine-editor）专用 HTTP 路由：
 * 路由均纳入 server.ts 的 sessionBoundRoutes，自动受登录态与项目归属校验保护。
 */
export function spineEditorRoutes(deps: SpineEditorRoutesDeps) {
  const { sessions, dataDir, log, library } = deps;
  const editorStore = sessions.spineEditorStore;
  const bridge = sessions.spineEditorBridge;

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
                : err instanceof SpineEditorError
                  ? err.status
                  : err instanceof ProjectBusyError
                    ? 409
                    : err instanceof PsdDocError
                      ? 400
                      : err instanceof SyntaxError
                        ? 400
                        : 500;
        log.warn("骨骼编辑器路由异常", { path: new URL(req.url).pathname, status, error: msg });
        return Response.json(
          {
            error: msg,
            ...(err instanceof SpineEditorError && err.code ? { code: err.code } : {}),
            ...(err instanceof SpineEditorError && status === 409 && req.params?.id
              ? { holderClientId: bridge.getLeaseInfo(req.params.id).holderClientId }
              : {}),
          },
          { status },
        );
      }
    };

  const parseJsonObject = async (req: Request, required = true): Promise<Record<string, unknown>> => {
    const text = await req.text();
    if (!text.trim()) {
      if (!required) return {};
      throw new SpineEditorError("请求体不能为空 JSON", 400, "EMPTY_BODY");
    }
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new SpineEditorError("请求体必须是 JSON 对象", 400, "INVALID_JSON_OBJECT");
    }
    return parsed as Record<string, unknown>;
  };

  return {
    "/api/spine-editor/projects/:id/state": {
      GET: route(async (req) => {
        const id = req.params.id!;
        const snapshot = await editorStore.ensureSnapshot(id);
        const checkpoints = await editorStore.listCheckpoints(id);
        const psdSyncAvailable = await editorStore.hasPsdSyncSource(id);
        const lease = bridge.getLeaseInfo(id);
        return Response.json({
          snapshot,
          imagesBaseUrl: `/api/spine-editor/projects/${id}/images`,
          checkpoints,
          psdSyncAvailable,
          activeLeaseId: lease.activeLeaseId,
          holderClientId: lease.holderClientId,
        });
      }),
    },

    "/api/spine-editor/projects/:id/snapshot": {
      PUT: route(async (req) => {
        const id = req.params.id!;
        await editorStore.assertEngine(id);
        const body = await parseJsonObject(req);
        bridge.validateWriteLease(id, body.leaseId);

        let createCheckpoint: { label: string } | undefined;
        if (body.createCheckpoint !== undefined && body.createCheckpoint !== null) {
          if (typeof body.createCheckpoint !== "object" || Array.isArray(body.createCheckpoint)) {
            throw new SpineEditorError("createCheckpoint 必须是 { label: string } 对象", 400, "INVALID_CHECKPOINT");
          }
          const rawLabel = (body.createCheckpoint as { label?: unknown }).label;
          if (typeof rawLabel !== "string" || !rawLabel.trim()) {
            throw new SpineEditorError("createCheckpoint.label 必须是非空字符串", 400, "INVALID_CHECKPOINT");
          }
          createCheckpoint = { label: rawLabel.trim() };
        }

        const saved = await editorStore.saveSnapshot(
          id,
          body.snapshot as ExternalProjectSnapshot,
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

    "/api/spine-editor/projects/:id/lease": {
      POST: route(async (req) => {
        const id = req.params.id!;
        await editorStore.assertEngine(id);
        const body = await parseJsonObject(req);
        if (typeof body.clientId !== "string" || !body.clientId.trim()) {
          throw new SpineEditorError("clientId 必须是非空字符串", 400, "INVALID_CLIENT_ID");
        }
        const force = body.force === true || body.forceLease === true;
        const result = bridge.acquireLease(id, body.clientId, force);
        return Response.json(result);
      }),
    },

    "/api/spine-editor/projects/:id/images": {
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
            throw new SpineEditorError("缺少上传的图片 file 字段", 400, "MISSING_FILE");
          }
          const formAssetId = form.get("assetId");
          rawAssetId =
            typeof formAssetId === "string" && formAssetId.trim()
              ? formAssetId.trim()
              : SpineEditorStore.normalizeFilenameStem(file.name, `img_${crypto.randomUUID().slice(0, 8)}`);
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
            throw new SpineEditorError("缺少 pngBase64 / dataUrl 图片字段", 400, "MISSING_IMAGE_DATA");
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

    "/api/spine-editor/projects/:id/images/:assetId": {
      GET: route(async (req) => {
        const id = req.params.id!;
        const rawAssetId = decodeURIComponent(req.params.assetId ?? "");
        const { file } = await editorStore.readImageFile(id, rawAssetId);
        return new Response(file, {
          headers: {
            "Content-Type": "image/png",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }),
    },

    "/api/spine-editor/projects/:id/sync-psd": {
      POST: route(async (req) => {
        const id = req.params.id!;
        const meta = await editorStore.assertEngine(id);
        const body = await parseJsonObject(req, false);
        const includeHidden = body.includeHidden !== false;
        const manifest = await syncPsdToEditor(id, sessions.store, editorStore, { includeHidden });

        if (body.apply === true) {
          const existing = (await editorStore.exists(id)) ? await editorStore.readSnapshot(id) : null;
          const nextSnap = applyManifestToSnapshotOffline(existing, meta.name, manifest);
          await editorStore.saveSnapshot(id, nextSnap);
          return Response.json({ ...manifest, snapshot: nextSnap });
        }
        return Response.json(manifest);
      }),
    },

    "/api/spine-editor/projects/:id/exports/spine42": {
      POST: route(async (req) => {
        const id = req.params.id!;
        const meta = await editorStore.assertEngine(id);
        const body = (await parseJsonObject(req)) as unknown as Spine42ExportRequest;
        const result = await validateAndPackSpine42Export({
          sessionId: id,
          projectName: meta.name,
          sessionRoot: sessions.store.paths(id).root,
          dataDir,
          editorStore,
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

    "/api/spine-editor/projects/:id/checkpoints/:revId": {
      GET: route(async (req) => {
        const id = req.params.id!;
        const revId = basename(decodeURIComponent(req.params.revId ?? ""));
        const snapshot = await editorStore.readCheckpoint(id, revId);
        return Response.json({ snapshot });
      }),
    },
  };
}
