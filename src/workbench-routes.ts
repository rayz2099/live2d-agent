import { existsSync } from "node:fs";
import { copyFile, mkdir, realpath, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ForbiddenSessionError } from "./auth/ownership";
import { resolveRequestUser, UnauthorizedError } from "./auth/routes";
import type { AuthService } from "./auth/service";
import { DEFAULT_USER_NAME } from "./config";
import {
  assertAllowedRevealTarget,
  DeliveryError,
  inferRecordOutputDir,
  pickDirectoryInFinder,
  readSessionExportRecord,
  resolveCustomOutputDir,
  revealInFinder,
  sanitizeFileStem,
  serveSessionExportDownload,
  transcodeWebglVideo,
  writeSessionExportRecord,
  type ExportRecord,
} from "./export-delivery";
import { AssetLibrary, LibraryError, type Asset } from "./library";
import { checkedFile } from "./library/inspect";
import { createEmptySpineEditorProject, createLive2dEditorEmptyProject, createProjectFromAsset } from "./library/project-create";
import { psdPreview } from "./library/psd-preview";
import { Live2dEditorError } from "./live2d-editor/types";
import type { Logger } from "./log";
import { exportProjectPsd, hasProjectPsd } from "./psd-export";
import { ProjectBusyError, type SessionService } from "./session/service";
import { SessionNotFound, type ModelRef, type ProjectEngine } from "./session/store";
import { SettingsError, type SettingsStore } from "./settings/store";
import { SpineEditorError } from "./spine-editor/types";

interface TimeoutServer {
  timeout(req: globalThis.Request, seconds: number): void;
}
interface Deps {
  library: AssetLibrary;
  sessions: SessionService;
  dataDir: string;
  log: Logger;
  auth?: AuthService;
  settings?: SettingsStore;
}
type Request = Bun.BunRequest;

/** 首页资源浏览与双编辑器项目生命周期共用 HTTP 边界。 */
export function workbenchRoutes(deps: Deps) {
  const { library, sessions, dataDir, log, auth, settings } = deps;
  const resolveOwnerFilter = (req: globalThis.Request): string | undefined =>
    auth?.enabled ? resolveRequestUser(auth, req) : undefined;
  const resolveCreateOwner = (req: globalThis.Request): string =>
    auth ? resolveRequestUser(auth, req) : DEFAULT_USER_NAME;
  const parseOptionalModelRef = async (raw: unknown, owner: string): Promise<ModelRef | undefined> => {
    if (raw === undefined || raw === null) return undefined;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new LibraryError("modelRef 必须是 { providerId, modelId } 对象");
    }
    const { providerId, modelId, reasoning } = raw as {
      providerId?: unknown;
      modelId?: unknown;
      reasoning?: unknown;
    };
    if (typeof providerId !== "string" || !providerId.trim() || typeof modelId !== "string" || !modelId.trim()) {
      throw new LibraryError("modelRef.providerId 与 modelRef.modelId 必须是非空字符串");
    }
    const VALID_REASONING = new Set(["minimal", "low", "medium", "high", "xhigh"]);
    if (reasoning !== undefined && reasoning !== null && (typeof reasoning !== "string" || !VALID_REASONING.has(reasoning))) {
      throw new LibraryError(`modelRef.reasoning 非法: ${String(reasoning)}`);
    }
    const ref: ModelRef = {
      providerId: providerId.trim(),
      modelId: modelId.trim(),
      ...(typeof reasoning === "string" ? { reasoning: reasoning as ModelRef["reasoning"] } : {}),
    };
    if (settings) {
      await settings.assertModelAvailable(owner, ref);
    }
    return ref;
  };
  const previewCacheDir = join(dataDir, "library", "previews");
  const cachedPreviewPath = (id: string) => {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new LibraryError("资源 ID 非法", 400);
    return join(previewCacheDir, `${id}.png`);
  };
  const hasPngSignature = (bytes: Uint8Array) =>
    bytes.length > 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
  const present = (asset: Asset) => {
    if (asset.kind === "psd") return { ...asset, previewUrl: `/api/library/assets/${asset.id}/preview` };
    if (!asset.previewUrl && asset.kind === "live2d" && asset.supported && existsSync(cachedPreviewPath(asset.id))) {
      return { ...asset, previewUrl: `/api/library/assets/${asset.id}/preview` };
    }
    return asset;
  };
  /** 关闭单请求空闲超时，避免大 PSD 导出或上传被 10s 默认阈值断开。 */
  const route = (run: (req: Request) => Promise<Response>) => async (req: Request, srv?: TimeoutServer) => {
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
            : err instanceof LibraryError ||
                err instanceof DeliveryError ||
                err instanceof Live2dEditorError ||
                err instanceof SpineEditorError ||
                err instanceof SettingsError
              ? err.status
              : err instanceof SessionNotFound
                ? 404
                : err instanceof ProjectBusyError
                  ? 409
                  : err instanceof SyntaxError
                    ? 400
                    : 500;
      log.warn("工作台请求失败", { path: new URL(req.url).pathname, error: msg });
      return Response.json({ error: msg }, { status });
    }
  };

  const parseOptionalJson = async (req: Request): Promise<Record<string, unknown>> => {
    const raw = await req.text();
    if (!raw.trim()) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new DeliveryError("请求体必须是 JSON 对象", 400);
    }
    return parsed as Record<string, unknown>;
  };

  const lastSaveJsonPath = (id: string) => join(sessions.store.paths(id).root, "output", "last-save.json");

  const readJsonIfExists = async <T>(path: string): Promise<T | null> => {
    const file = Bun.file(path);
    if (!(await file.exists())) return null;
    return (await file.json()) as T;
  };

  const readExportRecord = (id: string) => readSessionExportRecord(sessions.store.paths(id).root);
  const writeExportRecord = (id: string, record: ExportRecord) =>
    writeSessionExportRecord(sessions.store.paths(id).root, record);

  return {
    "/api/library": {
      GET: route(async (req) => Response.json((await library.list(resolveOwnerFilter(req))).map(present))),
    },
    "/api/library/folders": {
      POST: route(async (req) => {
        const owner = resolveCreateOwner(req);
        const body = await req.json();
        if (typeof body.path !== "string") throw new LibraryError("请提供本机文件夹绝对路径");
        return Response.json(await library.register(body.path, { owner }), { status: 201 });
      }),
    },
    "/api/library/upload": {
      POST: route(async (req) => {
        const owner = resolveCreateOwner(req);
        const form = await req.formData();
        const files = form.getAll("files");
        const paths = JSON.parse(String(form.get("paths"))) as unknown;
        if (!Array.isArray(paths) || paths.length !== files.length || !files.length) {
          throw new LibraryError("文件夹上传清单不完整");
        }
        const uploads = files.map((file, i) => {
          if (!(file instanceof File) || typeof paths[i] !== "string") throw new LibraryError("文件夹成员非法");
          return { file, path: paths[i] as string };
        });
        return Response.json(await library.registerFiles(uploads, owner), { status: 201 });
      }),
    },
    "/api/library/assets/:id": {
      GET: route(async (req) => Response.json(present(await library.get(req.params.id!, resolveOwnerFilter(req))))),
    },
    "/api/library/assets/:id/preview": {
      GET: route(async (req) => {
        const owner = resolveOwnerFilter(req);
        const asset = await library.get(req.params.id!, owner);
        if (asset.kind === "psd") {
          const path = await library.sourcePath(asset.id, owner);
          const preview = await psdPreview(path);
          return new Response(Buffer.from(preview.png), {
            headers: { "Content-Type": "image/png", "Cache-Control": "no-store" },
          });
        }
        const cachePath = cachedPreviewPath(asset.id);
        const cached = Bun.file(cachePath);
        if (await cached.exists()) {
          return new Response(cached, { headers: { "Content-Type": "image/png", "Cache-Control": "no-store" } });
        }
        return new Response("No preview", { status: 404 });
      }),
      POST: route(async (req) => {
        const asset = await library.get(req.params.id!, resolveOwnerFilter(req));
        if (asset.kind !== "live2d" || !asset.supported) {
          throw new LibraryError("仅支持为可预览 Live2D 资源缓存缩略图");
        }
        const bytes = new Uint8Array(await req.arrayBuffer());
        if (bytes.length > 2 * 1024 * 1024) throw new LibraryError("缩略图大小超过 2MB 限制", 413);
        if (!hasPngSignature(bytes)) throw new LibraryError("缩略图必须是有效的 PNG 文件");
        await mkdir(previewCacheDir, { recursive: true });
        const target = cachedPreviewPath(asset.id);
        const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
        await writeFile(temp, bytes);
        await rename(temp, target);
        return Response.json({ previewUrl: `/api/library/assets/${asset.id}/preview?t=${Date.now()}` });
      }),
    },
    "/api/library/assets/:id/files/*": {
      GET: route(async (req) => {
        const prefix = `/api/library/assets/${req.params.id!}/files/`;
        const path = decodeURIComponent(new URL(req.url).pathname.slice(prefix.length));
        const file = await library.file(req.params.id!, path, resolveOwnerFilter(req));
        return new Response(file, { headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
      }),
    },
    "/api/projects": {
      GET: route(async (req) => {
        const list = await sessions.store.recent(resolveOwnerFilter(req));
        const now = Date.now();
        return Response.json(
          list.map((p) => {
            const run = sessions.getRunState(p.id);
            return {
              ...p,
              active: sessions.isActive(p.id),
              running: run.busy,
              ...(run.busy
                ? {
                    runPhase: run.phase,
                    runStartedAt: run.startedAt,
                    runElapsedMs: run.startedAt ? Math.max(0, now - run.startedAt) : 0,
                  }
                : { runStartedAt: null }),
            };
          }),
        );
      }),
      POST: route(async (req) => {
        const owner = resolveCreateOwner(req);
        const body = (await req.json()) as unknown;
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          throw new LibraryError("请求体必须是 JSON 对象");
        }
        const reqBody = body as { assetId?: unknown; mode?: unknown; name?: unknown; engine?: unknown; modelRef?: unknown };
        let engine: ProjectEngine | undefined;
        if (reqBody.engine !== undefined) {
          if (reqBody.engine !== "live2d-editor" && reqBody.engine !== "spine-editor") {
            throw new LibraryError("不支持的建模引擎，仅允许 live2d-editor 或 spine-editor");
          }
          engine = reqBody.engine;
        }
        const effectiveEngine: ProjectEngine = engine ?? "live2d-editor";
        const modelRef = await parseOptionalModelRef(reqBody.modelRef, owner);
        const rawName = typeof reqBody.name === "string" ? reqBody.name.trim() : "";
        if (reqBody.mode === "empty") {
          const meta =
            effectiveEngine === "spine-editor"
              ? await createEmptySpineEditorProject(sessions, {
                  ...(rawName ? { name: rawName } : {}),
                  owner,
                  ...(modelRef ? { modelRef } : {}),
                })
              : await createLive2dEditorEmptyProject(sessions, {
                  owner,
                  ...(modelRef ? { modelRef } : {}),
                  ...(rawName ? { name: rawName } : {}),
                });
          return Response.json(meta, { status: 201 });
        }
        if (typeof reqBody.assetId !== "string") throw new LibraryError("请选择明确的输入素材");
        if (reqBody.mode !== "input" && reqBody.mode !== "copy") {
          throw new LibraryError("请选择从素材新建或复制工程");
        }
        const meta = await createProjectFromAsset(
          { library, sessions },
          {
            assetId: reqBody.assetId,
            mode: reqBody.mode,
            owner,
            libraryOwner: resolveOwnerFilter(req),
            ...(modelRef ? { modelRef } : {}),
            ...(rawName ? { name: rawName } : {}),
            engine: effectiveEngine,
          },
        );
        return Response.json(meta, { status: 201 });
      }),
    },
    "/api/projects/trash": {
      GET: route(async (req) => Response.json(await sessions.store.listTrash(resolveOwnerFilter(req)))),
    },
    "/api/projects/:id": {
      PATCH: route(async (req) => {
        const body = (await req.json()) as unknown;
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          throw new LibraryError("请求体必须是 JSON 对象");
        }
        const rawName = (body as { name?: unknown }).name;
        if (typeof rawName !== "string") {
          throw new LibraryError("请输入 1~120 字的项目名称");
        }
        const trimmed = rawName.trim();
        if (trimmed.length === 0 || trimmed.length > 120) {
          throw new LibraryError("请输入 1~120 字的项目名称");
        }
        const project = await sessions.renameProject(req.params.id!, trimmed);
        return Response.json({ ok: true, project });
      }),
      DELETE: route(async (req) => {
        const project = await sessions.trashProject(req.params.id!);
        return Response.json({ ok: true, project });
      }),
    },
    "/api/projects/:id/trash": {
      POST: route(async (req) => {
        const project = await sessions.trashProject(req.params.id!);
        return Response.json({ ok: true, project });
      }),
    },
    "/api/projects/:id/restore": {
      POST: route(async (req) => {
        const project = await sessions.restoreProject(req.params.id!);
        return Response.json({ ok: true, project });
      }),
    },
    "/api/projects/:id/capabilities": {
      GET: route(async (req) => {
        const meta = await sessions.store.get(req.params.id!);
        const psd = await hasProjectPsd(meta, sessions.store.paths(meta.id).root);
        if (meta.engine === "spine-editor") {
          return Response.json({
            engine: "spine-editor",
            live2d: false,
            spine: true,
            psd,
            cocosZip: true,
            video: true,
            spineBinary: false,
          });
        }
        return Response.json({
          engine: "live2d-editor",
          live2d: true,
          cubism53: true,
          spine: false,
          psd,
          video: true,
        });
      }),
    },
    "/api/projects/:id/open": {
      POST: route(async (req) => Response.json(await sessions.store.touch(req.params.id!))),
    },
    "/api/projects/:id/copy": {
      POST: route(async (req) => {
        const body = await req.json();
        if (typeof body.name !== "string" || !body.name.trim()) throw new LibraryError("请给副本命名");
        return Response.json(await sessions.copy(req.params.id!, body.name.trim()), { status: 201 });
      }),
    },
    "/api/projects/:id/save": {
      POST: route(async (req) => {
        const id = req.params.id!;
        const body = await parseOptionalJson(req);
        const meta = await sessions.store.get(id);
        let savedPath: string;
        if (meta.engine === "spine-editor") {
          await sessions.spineEditorStore.ensureSnapshot(id);
          savedPath = sessions.spineEditorStore.paths(id).project;
        } else {
          await sessions.live2dEditorStore.ensureSnapshot(id);
          savedPath = sessions.live2dEditorStore.paths(id).project;
        }
        if (typeof body.outputDir === "string" && body.outputDir.trim()) {
          const customDir = resolveCustomOutputDir(body.outputDir);
          await mkdir(customDir, { recursive: true });
          const ext = meta.engine === "spine-editor" ? "spine-editor.json" : "live2d-editor.json";
          const copyPath = join(customDir, `${sanitizeFileStem(meta.name, id)}.${ext}`);
          await copyFile(savedPath, copyPath);
          savedPath = copyPath;
          await mkdir(join(sessions.store.paths(id).root, "output"), { recursive: true });
          await Bun.write(lastSaveJsonPath(id), JSON.stringify({ savedPath, outputDir: dirname(savedPath) }));
        }
        if (body.openInFinder === true) {
          await revealInFinder(savedPath);
        }
        return Response.json({
          ...(await sessions.store.summary(meta)),
          savedPath,
          outputDir: dirname(savedPath),
        });
      }),
    },
    "/api/projects/:id/thumbnail": {
      GET: route(async (req) => {
        const id = req.params.id!;
        const inTrash = new URL(req.url).searchParams.get("trash") === "1";
        const meta = inTrash ? await sessions.store.getTrashed(id) : await sessions.store.get(id);
        const paths = inTrash ? sessions.store.trashPaths(id) : sessions.store.paths(id);
        const file = Bun.file(join(paths.root, "thumbnail.png"));
        if (await file.exists()) {
          return new Response(file, { headers: { "Content-Type": "image/png", "Cache-Control": "no-store" } });
        }
        const realRoot = await realpath(paths.root);
        if (meta.engine === "spine-editor") {
          const imagesDir = join(realRoot, "spine-editor", "images");
          if (existsSync(imagesDir)) {
            const images = await sessions.spineEditorStore.listImageFiles(id);
            if (images[0]) {
              const safePng = await checkedFile(imagesDir, images[0]);
              return new Response(Bun.file(safePng), {
                headers: { "Content-Type": "image/png", "Cache-Control": "no-store" },
              });
            }
          }
        } else {
          const imagesDir = join(realRoot, "live2d-editor", "images");
          if (existsSync(imagesDir)) {
            const images = await sessions.live2dEditorStore.listImageFiles(id);
            if (images[0]) {
              const safePng = await checkedFile(imagesDir, images[0]);
              return new Response(Bun.file(safePng), {
                headers: { "Content-Type": "image/png", "Cache-Control": "no-store" },
              });
            }
          }
        }
        return new Response("No thumbnail", { status: 404 });
      }),
    },
    "/api/projects/:id/exports": {
      GET: route(async (req) => {
        await sessions.store.get(req.params.id!);
        const record = await readExportRecord(req.params.id!);
        if (!record) return Response.json({ assets: [], exportedAt: null });
        return Response.json(record);
      }),
      POST: route(async (req) => {
        const id = req.params.id!;
        const body = await req.json();
        const target = body.target;
        if (target !== "psd") {
          throw new DeliveryError("请通过对应编辑器的专用导出端点导出模型运行包或视频", 409);
        }
        const meta = await sessions.store.get(id);
        const record = await exportProjectPsd({
          sessionId: id,
          meta,
          sessionRoot: sessions.store.paths(id).root,
          dataDir,
          outputDir: typeof body.outputDir === "string" ? body.outputDir : undefined,
          openInFinder: body.openInFinder === true,
        });
        return Response.json(record, { status: 201 });
      }),
    },
    "/api/projects/:id/exports/video": {
      POST: route(async (req) => {
        const id = req.params.id!;
        const meta = await sessions.store.get(id);
        const contentType = req.headers.get("content-type") ?? "";
        if (!contentType.includes("multipart/form-data")) {
          throw new DeliveryError("视频导出请以 multipart/form-data 上传视口录制流", 400);
        }
        const form = await req.formData();
        const video = form.get("video");
        if (!(video instanceof File) || video.size === 0) {
          throw new DeliveryError("缺少 WebGL 录制的视频内容", 400);
        }
        const rawFmt = String(form.get("format") ?? "webm").trim().toLowerCase() || "webm";
        if (rawFmt !== "webm" && rawFmt !== "mov" && rawFmt !== "mp4") {
          throw new DeliveryError(`视频导出格式仅支持 webm、mov 或 mp4（收到 "${String(form.get("format"))}"）`, 400);
        }
        const rawFpsEntry = form.get("fps");
        let fps: number | undefined;
        if (rawFpsEntry !== null && String(rawFpsEntry).trim() !== "") {
          const parsedFps = Number(rawFpsEntry);
          if (!Number.isFinite(parsedFps) || parsedFps < 10 || parsedFps > 60) {
            throw new DeliveryError(`视频帧率 fps 必须在 10..60 之间（收到 "${String(rawFpsEntry)}"）`, 400);
          }
          fps = Math.round(parsedFps);
        }
        const motion = String(form.get("motion") ?? "motion").trim() || "motion";
        const rawDir = form.get("outputDir");
        const out =
          typeof rawDir === "string" && rawDir.trim()
            ? resolveCustomOutputDir(rawDir)
            : join(dataDir, "output", id, crypto.randomUUID());
        await mkdir(out, { recursive: true });
        const fileName = `${sanitizeFileStem(meta.name, id)}-${sanitizeFileStem(motion, "motion")}.${rawFmt}`;
        const outFilePath = join(out, fileName);
        const lowerName = video.name.toLowerCase();
        const lowerType = video.type.toLowerCase();
        const inputExt =
          lowerType.includes("mpng") || lowerType.includes("png") || lowerName.endsWith(".mpng") || lowerName.endsWith(".png")
            ? "mpng"
            : lowerType.includes("mjpeg") || lowerName.endsWith(".mjpeg")
              ? "mjpeg"
              : lowerType.includes("mp4") || lowerName.endsWith(".mp4")
                ? "mp4"
                : "webm";
        const result = await transcodeWebglVideo({
          inputBytes: new Uint8Array(await video.arrayBuffer()),
          inputExt,
          format: rawFmt,
          outFilePath,
          fps,
        });
        const downloadUrl = `/api/projects/${id}/exports/download?file=${encodeURIComponent(fileName)}`;
        const record: ExportRecord = {
          exportedAt: new Date().toISOString(),
          target: rawFmt,
          motion,
          outputDir: out,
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
        await writeExportRecord(id, record);
        const openFlag = String(form.get("openInFinder") ?? "");
        if (openFlag === "true" || openFlag === "1") {
          await revealInFinder(result.path);
        }
        return Response.json(record, { status: 201 });
      }),
    },
    "/api/projects/:id/exports/download": {
      GET: route(async (req) => {
        const id = req.params.id!;
        const meta = await sessions.store.get(id);
        return serveSessionExportDownload({
          sessionId: id,
          projectName: meta.name,
          sessionRoot: sessions.store.paths(id).root,
          reqUrl: req.url,
          rangeHeader: req.headers.get("range"),
        });
      }),
    },
    "/api/projects/:id/reveal": {
      POST: route(async (req) => {
        const id = req.params.id!;
        await sessions.store.get(id);
        const body = await parseOptionalJson(req);
        const paths = sessions.store.paths(id);
        const record = await readExportRecord(id);
        const lastSave = await readJsonIfExists<{ savedPath?: string; outputDir?: string }>(lastSaveJsonPath(id));
        const recordDir = record ? inferRecordOutputDir(record) : null;
        const requested =
          typeof body.path === "string" && body.path.trim()
            ? body.path.trim()
            : recordDir ?? paths.root;
        const allowedRoots = [paths.root, join(dataDir, "output", id)];
        const exactAllowed = [
          ...(recordDir ? [recordDir] : []),
          ...(record?.files ?? []).map((f) => f.path),
          ...(record?.filePath ? [record.filePath] : []),
          ...(lastSave?.savedPath ? [lastSave.savedPath] : []),
          ...(lastSave?.outputDir ? [lastSave.outputDir] : []),
        ];
        const safePath = await assertAllowedRevealTarget(requested, allowedRoots, exactAllowed);
        await revealInFinder(safePath);
        return Response.json({ ok: true, path: safePath });
      }),
    },
    "/api/projects/:id/pick-directory": {
      POST: route(async (req) => {
        await sessions.store.get(req.params.id!);
        return Response.json(await pickDirectoryInFinder("选择导出成品或工程另存为目录"));
      }),
    },
  };
}
