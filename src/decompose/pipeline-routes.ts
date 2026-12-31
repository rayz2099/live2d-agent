/**
 * 分级 DAG 拆层流水线与 L2D 静态质检/针孔自愈 HTTP 路由（从 routes.ts 独立拆出以严控千行限制）。
 */
import type { Logger } from "../log";
import type { PipelineBackend, PipelineTier } from "./dag-presets";
import type { DecomposeService } from "./service";
import { DecomposeServiceError } from "./service-helpers";

type RouteHandler = (req: Bun.BunRequest) => Response | Promise<Response>;

export interface DecomposePipelineRoutesDeps {
  getService(sessionId: string): Promise<DecomposeService>;
  log: Logger;
}

const VALID_TIERS = new Set<PipelineTier>(["standard", "commercial"]);
const VALID_BACKENDS = new Set<PipelineBackend>(["auto", "ming-image", "gemini-interactions", "hybrid"]);

/** 创建分级 DAG 拆层异步任务及 L2D 质检/针孔自愈端点。 */
export function decomposePipelineRoutes(deps: DecomposePipelineRoutesDeps): Record<string, Record<string, RouteHandler>> {
  const wrap = (fn: RouteHandler): RouteHandler => async (req) => {
    try {
      return await fn(req);
    } catch (err) {
      if (err instanceof DecomposeServiceError) {
        return Response.json({ error: err.message }, { status: err.status });
      }
      const msg = err instanceof Error ? err.message : String(err);
      deps.log.error("DAG 拆层路由异常", { url: req.url, error: msg });
      return Response.json({ error: msg }, { status: 500 });
    }
  };

  return {
    "/api/sessions/:id/decompose/pipeline/jobs": {
      POST: wrap(async (req) => {
        const sid = req.params.id!;
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        const tierRaw = typeof body.tier === "string" ? body.tier : "standard";
        if (!VALID_TIERS.has(tierRaw as PipelineTier)) {
          throw new DecomposeServiceError(`不支持的流水线档位 tier: ${tierRaw}`, 400);
        }
        const backendRaw = typeof body.backend === "string" ? body.backend : "auto";
        if (!VALID_BACKENDS.has(backendRaw as PipelineBackend)) {
          throw new DecomposeServiceError(`不支持的流水线后端 backend: ${backendRaw}`, 400);
        }
        const customParts = Array.isArray(body.customParts)
          ? body.customParts.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
          : undefined;
        const svc = await deps.getService(sid);
        const job = await svc.startPipelineJob({
          tier: tierRaw as PipelineTier,
          backend: backendRaw as PipelineBackend,
          ...(typeof body.acceleratorName === "string" && body.acceleratorName.trim()
            ? { acceleratorName: body.acceleratorName.trim() }
            : {}),
          ...(customParts && customParts.length > 0 ? { customParts } : {}),
          ...(typeof body.bypassCache === "boolean" ? { bypassCache: body.bypassCache } : {}),
          ...(typeof body.preserveSourcePixels === "boolean" ? { preserveSourcePixels: body.preserveSourcePixels } : {}),
          ...(typeof body.preserveSourceAlpha === "boolean" ? { preserveSourceAlpha: body.preserveSourceAlpha } : {}),
          ...(typeof body.autoOrderLayers === "boolean" ? { autoOrderLayers: body.autoOrderLayers } : {}),
        });
        return Response.json({ job }, { status: 202 });
      }),
    },
    "/api/sessions/:id/decompose/pipeline/jobs/:jobId": {
      GET: wrap(async (req) => {
        const sid = req.params.id!;
        const jobId = req.params.jobId!;
        const svc = await deps.getService(sid);
        const job = svc.getPipelineJob(jobId);
        const state = job.status === "done" ? await svc.inspect() : undefined;
        return Response.json({ job, ...(state ? { state } : {}) }, { headers: { "Cache-Control": "no-store" } });
      }),
    },
    "/api/sessions/:id/decompose/pipeline/jobs/:jobId/cancel": {
      POST: wrap(async (req) => {
        const sid = req.params.id!;
        const jobId = req.params.jobId!;
        const svc = await deps.getService(sid);
        const job = svc.cancelPipelineJob(jobId);
        return Response.json({ job });
      }),
    },
    "/api/sessions/:id/decompose/image-health": {
      GET: wrap(async (req) => {
        const sid = req.params.id!;
        const svc = await deps.getService(sid);
        const imageProvider = await svc.checkImageProviderHealth();
        return Response.json({ configured: Boolean(imageProvider), imageProvider }, { headers: { "Cache-Control": "no-store" } });
      }),
    },
    "/api/sessions/:id/decompose/audit-l2d": {
      POST: wrap(async (req) => {
        const sid = req.params.id!;
        const svc = await deps.getService(sid);
        const res = await svc.auditL2d();
        return Response.json(res);
      }),
    },
    "/api/sessions/:id/decompose/heal-pinholes": {
      POST: wrap(async (req) => {
        const sid = req.params.id!;
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        const lyids = Array.isArray(body.lyids)
          ? body.lyids.filter((n): n is number => typeof n === "number" && Number.isInteger(n) && n >= 1)
          : typeof body.targetLyid === "number" && Number.isInteger(body.targetLyid)
            ? [body.targetLyid]
            : undefined;
        const svc = await deps.getService(sid);
        const res = await svc.healMaskPinholes(lyids);
        return Response.json(res);
      }),
    },
  };
}
