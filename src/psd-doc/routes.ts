import { join } from "node:path";
import { ForbiddenSessionError } from "../auth/ownership";
import { UnauthorizedError } from "../auth/routes";
import type { Logger } from "../log";
import type { SessionService } from "../session/service";
import { SessionNotFound } from "../session/store";
import { flattenPsdDocLayers } from "./ops-geom";
import { PsdDocStore } from "./store";
import { PsdDocError } from "./types";

const BLOB_HASH_RE = /^([a-f0-9]{64})(?:\.png)?$/i;

export interface PsdDocRoutesDeps {
  sessions: SessionService;
  log: Logger;
}

/** 构造统一的内容寻址图层 PNG 不可变 URL。 */
export function buildPsdDocBlobUrl(sessionId: string, blobHash: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/psd-doc/blobs/${blobHash.toLowerCase()}.png`;
}

/**
 * 统一图层单源 HTTP 路由：
 * - GET /api/sessions/:id/psd-doc/blobs/:hash：内容寻址 immutable 强缓存直出直通 PNG；
 * - GET /api/sessions/:id/psd-doc/manifest：返回当前 HEAD 的扁平图层清单与 blob URL。
 */
export function psdDocRoutes(deps: PsdDocRoutesDeps) {
  const { sessions, log } = deps;

  const wrap =
    (run: (req: Bun.BunRequest) => Promise<Response>) =>
    async (req: Bun.BunRequest): Promise<Response> => {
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
                : err instanceof PsdDocError
                  ? err.code === "DOC_NOT_INITIALIZED" || err.code === "REV_NOT_FOUND"
                    ? 404
                    : 400
                  : 500;
        log.warn("psd-doc 单源路由异常", { path: new URL(req.url).pathname, status, error: msg });
        return Response.json(
          { error: msg, ...(err instanceof PsdDocError ? { code: err.code } : {}) },
          { status },
        );
      }
    };

  return {
    "/api/sessions/:id/psd-doc/blobs/:hash": {
      GET: wrap(async (req) => {
        const sid = req.params.id!;
        await sessions.store.get(sid);
        const rawHash = decodeURIComponent(req.params.hash ?? "").trim();
        const match = BLOB_HASH_RE.exec(rawHash);
        if (!match) {
          throw new PsdDocError(`非法图层 Blob 哈希: ${rawHash}`, "INVALID_BLOB_HASH");
        }
        const hash = match[1]!.toLowerCase();
        const sessionRoot = sessions.store.paths(sid).root;
        const blobPath = join(sessionRoot, "psd-doc", "blobs", `${hash}.png`);
        const file = Bun.file(blobPath);
        if (!(await file.exists())) {
          return Response.json({ error: `图层 Blob 不存在: ${hash}` }, { status: 404 });
        }
        const etag = `"psd-blob-${hash}"`;
        const headers = {
          "Content-Type": "image/png",
          "Cache-Control": "public, max-age=31536000, immutable",
          ETag: etag,
          "X-Content-Type-Options": "nosniff",
        };
        if (req.headers.get("if-none-match") === etag) {
          return new Response(null, { status: 304, headers });
        }
        return new Response(file, { headers });
      }),
    },

    "/api/sessions/:id/psd-doc/manifest": {
      GET: wrap(async (req) => {
        const sid = req.params.id!;
        await sessions.store.get(sid);
        const sessionRoot = sessions.store.paths(sid).root;
        const doc = new PsdDocStore(sessionRoot);
        const head = await doc.getHead();
        const layers = flattenPsdDocLayers(head.manifest, {
          includeHidden: true,
          blobUrlBuilder: (hash) => buildPsdDocBlobUrl(sid, hash),
        });
        return Response.json({
          revId: head.revId,
          canvas: head.manifest.canvas,
          layers,
        });
      }),
    },
  };
}
