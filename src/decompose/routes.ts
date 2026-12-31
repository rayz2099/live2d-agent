import { ImageStoreError, type SessionImageStore } from "../attachments/image-store";
import type { MaskStroke } from "../inpaint/raster-ops";
import type { Logger } from "../log";
import { PsdDocError, type PsdDocEditOp } from "../psd-doc";
import { isRigStrategyId, type RigStrategyId } from "../rig-strategy";
import { SessionNotFound } from "../session/store";
import { DecomposeAcceleratorError } from "./mcp-accelerator";
import type { SeamEdge } from "./seam-polish";
import {
  DecomposeServiceError,
  type ApplyBatchInput,
  type DecomposeService,
  type ExtractChromaKeyInput,
  type GenerateVariantInput,
  type InpaintLayerInput,
  type PeelPartInput,
  type PolishLayerSeamInput,
  type RunAcceleratorInput,
  type RunPoseStressRsiInput,
} from "./service";
import type {
  CanvasRect,
  CleanupMagicWandOptions,
  DecomposePlan,
  DefringeLayerEdgeInput,
  EraseLayerRegionInput,
  InspectArtifactsInput,
  LocalBleedLayerInput,
  ReassignMaskInput,
  RegenerateLayerInput,
  RestoreSourceRegionInput,
} from "./types";

export interface DecomposeRoutesDeps {
  getService(sessionId: string): Promise<DecomposeService>;
  getImageStore(sessionId: string): Promise<SessionImageStore>;
  onPublishToEngine(sessionId: string, materializedPsdPath: string): Promise<string | void>;
  getDownloadFilename?: (sessionId: string) => Promise<string>;
  log: Logger;
}

class BadDecomposeReq extends Error {}

const LAYER_PNG_RE = /^(\d+)\.png$/;
const CHROMA_MODES = new Set(["green", "blue", "solid"]);
const SEAM_EDGES = new Set<SeamEdge>(["top", "bottom", "left", "right", "radial_inner"]);

function safeDecodeParam(raw: string | undefined, label: string): string {
  if (!raw) throw new BadDecomposeReq(`缺少路径参数 ${label}`);
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new BadDecomposeReq(`非法 URL 编码参数 ${label}`);
  }
}

function asObj(raw: unknown, label: string): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new BadDecomposeReq(`${label} 必须是 JSON 对象`);
  }
  return raw as Record<string, unknown>;
}

function reqStr(o: Record<string, unknown>, key: string): string {
  const v = o[key];
  if (typeof v !== "string" || !v.trim()) {
    throw new BadDecomposeReq(`缺少非空字符串字段 ${key}`);
  }
  return v.trim();
}

function optStr(o: Record<string, unknown>, key: string): string | undefined {
  const v = o[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string") throw new BadDecomposeReq(`${key} 必须是字符串`);
  const trimmed = v.trim();
  return trimmed || undefined;
}

function reqInt(o: Record<string, unknown>, key: string): number {
  const v = o[key];
  if (typeof v !== "number" || !Number.isInteger(v)) {
    throw new BadDecomposeReq(`${key} 必须是整数`);
  }
  return v;
}

function optInt(o: Record<string, unknown>, key: string): number | undefined {
  const v = o[key];
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v)) {
    throw new BadDecomposeReq(`${key} 必须是整数`);
  }
  return v;
}

function optNum(o: Record<string, unknown>, key: string): number | undefined {
  const v = o[key];
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new BadDecomposeReq(`${key} 必须是有限数字`);
  }
  return v;
}

function optBool(o: Record<string, unknown>, key: string): boolean | undefined {
  const v = o[key];
  if (v === undefined) return undefined;
  if (typeof v !== "boolean") {
    throw new BadDecomposeReq(`${key} 必须是布尔值`);
  }
  return v;
}

/** 校验可选 RGB 三元组字段，阻断越界或非数字颜色进入抠图与精修算子。 */
function optBbox1000(o: Record<string, unknown>, key: string): [number, number, number, number] | undefined {
  const v = o[key];
  if (v === undefined) return undefined;
  if (
    !Array.isArray(v) ||
    v.length !== 4 ||
    !v.every((n) => typeof n === "number" && Number.isFinite(n))
  ) {
    throw new BadDecomposeReq(`${key} 必须是 [x1, y1, x2, y2] 四个有限数字`);
  }
  return [v[0] as number, v[1] as number, v[2] as number, v[3] as number];
}

function parseAcceleratorReq(body: Record<string, unknown>): RunAcceleratorInput {
  const rawOpts = body.options;
  if (rawOpts !== undefined && (typeof rawOpts !== "object" || rawOpts === null || Array.isArray(rawOpts))) {
    throw new BadDecomposeReq("options 必须是对象");
  }
  return {
    acceleratorName: reqStr(body, "acceleratorName"),
    engine: optStr(body, "engine"),
    targetLyid: optInt(body, "targetLyid"),
    prompt: optStr(body, "prompt"),
    roiRect: optRect(body, "roiRect"),
    bbox1000: optBbox1000(body, "bbox1000"),
    roiPadPx: optInt(body, "roiPadPx"),
    roiReplaceTarget: optBool(body, "roiReplaceTarget"),
    preserveSourcePixels: optBool(body, "preserveSourcePixels"),
    maskOnly: optBool(body, "maskOnly"),
    preserveSourceAlpha: optBool(body, "preserveSourceAlpha"),
    exclusiveOwnership: optBool(body, "exclusiveOwnership"),
    autoOrderLayers: optBool(body, "autoOrderLayers"),
    bleedDepth: optInt(body, "bleedDepth"),
    options: rawOpts as Record<string, unknown> | undefined,
  };
}

function optRgbTuple(o: Record<string, unknown>, key: string): [number, number, number] | undefined {
  const v = o[key];
  if (v === undefined) return undefined;
  const ok =
    Array.isArray(v) &&
    v.length === 3 &&
    v.every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 255);
  if (!ok) {
    throw new BadDecomposeReq(`${key} 必须是 [R, G, B]（0..255）数组`);
  }
  return [v[0] as number, v[1] as number, v[2] as number];
}

function optChromaMode(o: Record<string, unknown>, key: string): "green" | "blue" | "solid" | undefined {
  const v = o[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string" || !CHROMA_MODES.has(v)) {
    throw new BadDecomposeReq(`${key} 必须是 green | blue | solid`);
  }
  return v as "green" | "blue" | "solid";
}

function optSeamEdge(o: Record<string, unknown>, key: string): SeamEdge | undefined {
  const v = o[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string" || !SEAM_EDGES.has(v as SeamEdge)) {
    throw new BadDecomposeReq(`${key} 必须是 top | bottom | left | right | radial_inner`);
  }
  return v as SeamEdge;
}

/** 解析可选 JSON 请求体；无载荷时返回空对象，畸形 JSON 或非对象载荷直接返回 400。 */
async function optJsonObj(req: Bun.BunRequest, label: string): Promise<Record<string, unknown>> {
  const rawText = (await req.text()).trim();
  if (!rawText) return {};
  const parsed: unknown = JSON.parse(rawText);
  return asObj(parsed, label);
}

function optIntArray(o: Record<string, unknown>, key: string): number[] | undefined {
  const v = o[key];
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || !v.every((n) => typeof n === "number" && Number.isInteger(n))) {
    throw new BadDecomposeReq(`${key} 必须是整数数组`);
  }
  return v as number[];
}

function optStrArray(o: Record<string, unknown>, key: string): string[] | undefined {
  const v = o[key];
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || !v.every((s) => typeof s === "string")) {
    throw new BadDecomposeReq(`${key} 必须是字符串数组`);
  }
  return v as string[];
}

function parseRect(raw: unknown, key: string): CanvasRect {
  const o = asObj(raw, key);
  const x = reqInt(o, "x");
  const y = reqInt(o, "y");
  const width = reqInt(o, "width");
  const height = reqInt(o, "height");
  if (width <= 0 || height <= 0) {
    throw new BadDecomposeReq(`${key} 宽高必须大于 0`);
  }
  return { x, y, width, height };
}

function optRect(o: Record<string, unknown>, key: string): CanvasRect | undefined {
  if (o[key] === undefined) return undefined;
  return parseRect(o[key], key);
}

function parseStrokes(raw: unknown): MaskStroke[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new BadDecomposeReq("maskStrokes 必须是数组");
  return raw.map((item) => {
    const s = asObj(item, "maskStroke");
    if ((s.mode !== "add" && s.mode !== "erase") || (s.shape !== "rect" && s.shape !== "brush")) {
      throw new BadDecomposeReq("maskStrokes 包含非法 mode 或 shape");
    }
    if (!Array.isArray(s.points) || !s.points.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw new BadDecomposeReq("maskStrokes 坐标必须是有限数字数组");
    }
    const radius = typeof s.radius === "number" && Number.isFinite(s.radius) ? s.radius : undefined;
    return { mode: s.mode, shape: s.shape, points: s.points as number[], ...(radius !== undefined ? { radius } : {}) };
  });
}

function optPolygon(o: Record<string, unknown>, key: string): Array<[number, number]> | undefined {
  const rawPoly = o[key];
  if (rawPoly === undefined) return undefined;
  if (
    !Array.isArray(rawPoly) ||
    rawPoly.length < 3 ||
    !rawPoly.every(
      (pt) => Array.isArray(pt) && pt.length === 2 && typeof pt[0] === "number" && Number.isFinite(pt[0]) && typeof pt[1] === "number" && Number.isFinite(pt[1]),
    )
  ) {
    throw new BadDecomposeReq(`${key} 必须是至少 3 个 [x, y] 坐标点数组`);
  }
  return rawPoly as Array<[number, number]>;
}

function optMagicWand(o: Record<string, unknown>, key: string): CleanupMagicWandOptions | undefined {
  if (o[key] === undefined) return undefined;
  const mw = asObj(o[key], key);
  const seed = mw.seed;
  if (
    !Array.isArray(seed) ||
    seed.length !== 2 ||
    !seed.every((n) => typeof n === "number" && Number.isFinite(n))
  ) {
    throw new BadDecomposeReq(`${key}.seed 必须是 [x, y] 坐标`);
  }
  return {
    seed: [seed[0] as number, seed[1] as number],
    tolerance: optNum(mw, "tolerance"),
    contiguous: optBool(mw, "contiguous"),
  };
}

function optKeepSeeds(raw: unknown): Array<[number, number]> | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new BadDecomposeReq("keepSeeds 必须是二维坐标数组");
  return raw.map((item) => {
    if (!Array.isArray(item) || item.length !== 2 || !item.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw new BadDecomposeReq("keepSeeds 每项必须是 [x, y] 坐标");
    }
    return [item[0] as number, item[1] as number];
  });
}

/** 反序列化 HTTP JSON 提交的编辑算子数组，兼容 Base64 像素载荷透传给 PsdDocStore。 */
function parsePsdOps(raw: unknown): PsdDocEditOp[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new BadDecomposeReq("ops 必须是非空算子数组");
  }
  return raw.map((item, idx) => {
    const o = asObj(item, `ops[${idx}]`);
    const opName = reqStr(o, "op");
    if ((opName === "add_layer" || opName === "replace_layer_pixels") && typeof o.pixelsBase64 === "string") {
      const b64 = o.pixelsBase64.includes(",") ? o.pixelsBase64.slice(o.pixelsBase64.indexOf(",") + 1) : o.pixelsBase64;
      const bytes = new Uint8Array(Buffer.from(b64, "base64"));
      const { pixelsBase64: _, ...rest } = o;
      return { ...rest, op: opName, pixels: bytes } as unknown as PsdDocEditOp;
    }
    return o as unknown as PsdDocEditOp;
  });
}

function mapErrorStatus(err: unknown): number {
  if (err instanceof BadDecomposeReq || err instanceof SyntaxError) return 400;
  if (err instanceof DecomposeServiceError || err instanceof ImageStoreError) return err.status;
  if (err instanceof SessionNotFound) return 404;
  if (err instanceof PsdDocError) {
    if (err.code === "NODE_NOT_FOUND" || err.code === "REV_NOT_FOUND" || err.code === "FILE_NOT_FOUND") {
      return 404;
    }
    return 400;
  }
  if (err instanceof DecomposeAcceleratorError) {
    return err.statusCode && err.statusCode >= 400 ? err.statusCode : 502;
  }
  if (err && typeof err === "object" && "status" in err) {
    const st = (err as { status?: unknown }).status;
    if (typeof st === "number" && Number.isInteger(st) && st >= 400 && st < 600) return st;
  }
  return 500;
}

function psdDownloadHeaders(rawName: string): Record<string, string> {
  const dlName = rawName.toLowerCase().endsWith(".psd") ? rawName : `${rawName}.psd`;
  const asciiName = dlName.replace(/[^\x20-\x7e"]/g, "_").replace(/"/g, "_") || "decomposed.psd";
  return {
    "Content-Type": "image/vnd.adobe.photoshop",
    "Content-Disposition": `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(dlName)}`,
    "Cache-Control": "no-store",
  };
}

/**
 * 拆图、编辑态 PSD 与会话参考图 HTTP 路由集合：
 * 与前端拆图面板及 AI 工具共享同一套 DecomposeService 与 SessionImageStore 契约。
 */
export function decomposeRoutes(deps: DecomposeRoutesDeps) {
  const { getService, getImageStore, onPublishToEngine, getDownloadFilename, log } = deps;

  /** 关闭空闲超时以兼容多候选生图与外部 MCP 加速耗时，同时统一映射领域错误码。 */
  const wrap =
    (fn: (req: Bun.BunRequest) => Promise<Response>) =>
    async (
      req: Bun.BunRequest,
      srv?: { timeout(req: globalThis.Request, seconds: number): void },
    ): Promise<Response> => {
      srv?.timeout(req, 0);
      try {
        return await fn(req);
      } catch (err) {
        const status = mapErrorStatus(err);
        const msg = err instanceof Error ? err.message : String(err);
        log.warn("拆图接口请求失败", { path: new URL(req.url).pathname, status, error: msg });
        return Response.json({ error: msg }, { status });
      }
    };

  return {
    "/api/sessions/:id/decompose": {
      GET: wrap(async (req) => {
        const svc = await getService(req.params.id!);
        const state = await svc.inspect(new URL(req.url).searchParams.get("rev")?.trim() || undefined);
        return Response.json(state, { headers: { "Cache-Control": "no-store" } });
      }),
    },
    "/api/sessions/:id/decompose/init": {
      POST: wrap(async (req) => {
        const svc = await getService(req.params.id!);
        const ctype = (req.headers.get("content-type") ?? "").toLowerCase();
        if (ctype.includes("multipart/form-data")) {
          const form = await req.formData();
          const picked = form.get("file") ?? form.get("image") ?? form.get("psd");
          if (!(picked instanceof File) || picked.size === 0) {
            throw new BadDecomposeReq("缺少非空原画或 PSD 文件字段（file / image / psd）");
          }
          const bytes = new Uint8Array(await picked.arrayBuffer());
          const state = await svc.initFromUpload(bytes, picked.name);
          return Response.json(state);
        }
        const state = await svc.init();
        return Response.json(state);
      }),
    },
    "/api/sessions/:id/decompose/plan": {
      PUT: wrap(async (req) => {
        const svc = await getService(req.params.id!);
        const body = await req.json();
        const state = await svc.setPlan(body as DecomposePlan);
        return Response.json(state);
      }),
    },
    "/api/sessions/:id/decompose/ops": {
      POST: wrap(async (req) => {
        const svc = await getService(req.params.id!);
        const body = asObj(await req.json(), "ops 请求体");
        const ops = parsePsdOps(body.ops);
        const summary = reqStr(body, "summary");
        const res = await svc.applyPsdOps(ops, summary);
        return Response.json(res);
      }),
    },
    "/api/sessions/:id/decompose/checkout": {
      POST: wrap(async (req) => {
        const svc = await getService(req.params.id!);
        const body = asObj(await req.json(), "checkout 请求体");
        const revId = reqStr(body, "revId");
        const res = await svc.checkout(revId);
        return Response.json(res);
      }),
    },
    "/api/sessions/:id/decompose/peel": {
      POST: wrap(async (req) => {
        const svc = await getService(req.params.id!);
        const body = asObj(await req.json(), "peel 请求体");
        const input: PeelPartInput = {
          targetLyid: reqInt(body, "targetLyid"),
          partName: reqStr(body, "partName"),
          groupName: optStr(body, "groupName"),
          prompt: reqStr(body, "prompt"),
          maskStrokes: parseStrokes(body.maskStrokes),
          regionRect: optRect(body, "regionRect"),
          bbox1000: optBbox1000(body, "bbox1000"),
          keepSeeds: optKeepSeeds(body.keepSeeds),
          referenceImageId: optStr(body, "referenceImageId"),
          referenceCrop: optRect(body, "referenceCrop"),
          candidateCount: optInt(body, "candidateCount"),
          quality: body.quality === "high" ? "high" : body.quality === "medium" ? "medium" : undefined,
          dilatePx: optInt(body, "dilatePx"),
          featherPx: optInt(body, "featherPx"),
        };
        const res = await svc.peelPart(input, req.signal);
        return Response.json(res);
      }),
    },
    "/api/sessions/:id/decompose/inpaint": {
      POST: wrap(async (req) => {
        const svc = await getService(req.params.id!);
        const body = asObj(await req.json(), "inpaint 请求体");
        const input: InpaintLayerInput = {
          targetLyid: reqInt(body, "targetLyid"),
          occluderLyids: optIntArray(body, "occluderLyids"),
          maskStrokes: parseStrokes(body.maskStrokes),
          roiRect: optRect(body, "roiRect"),
          prompt: reqStr(body, "prompt"),
          referenceImageId: optStr(body, "referenceImageId"),
          referenceCrop: optRect(body, "referenceCrop"),
          candidateCount: optInt(body, "candidateCount"),
          quality: body.quality === "high" ? "high" : body.quality === "medium" ? "medium" : undefined,
          dilatePx: optInt(body, "dilatePx"),
          featherPx: optInt(body, "featherPx"),
          bleedDepth: optInt(body, "bleedDepth"),
          stripCutOutlinePx: optInt(body, "stripCutOutlinePx"),
          matchGrain: optBool(body, "matchGrain"),
          grainRefLyid: optInt(body, "grainRefLyid"),
        };
        const res = await svc.inpaintLayer(input, req.signal);
        return Response.json(res);
      }),
    },
    "/api/sessions/:id/decompose/variant": {
      POST: wrap(async (req) => {
        const svc = await getService(req.params.id!);
        const body = asObj(await req.json(), "variant 请求体");
        const role = reqStr(body, "variantRole");
        if (role !== "variant" && role !== "prop") {
          throw new BadDecomposeReq("variantRole 必须是 variant 或 prop");
        }
        const input: GenerateVariantInput = {
          name: reqStr(body, "name"),
          variantRole: role,
          roiRect: parseRect(body.roiRect, "roiRect"),
          prompt: reqStr(body, "prompt"),
          contextLyids: optIntArray(body, "contextLyids"),
          referenceImageId: optStr(body, "referenceImageId"),
          referenceCrop: optRect(body, "referenceCrop"),
          candidateCount: optInt(body, "candidateCount"),
          quality: body.quality === "high" ? "high" : body.quality === "medium" ? "medium" : undefined,
          bleedDepth: optInt(body, "bleedDepth"),
        };
        const res = await svc.generateVariant(input, req.signal);
        return Response.json(res);
      }),
    },
    "/api/sessions/:id/decompose/accelerators/health": {
      GET: wrap(async (req) => {
        const svc = await getService(req.params.id!);
        const accelerators = await svc.checkAcceleratorsHealth();
        return Response.json({ accelerators }, { headers: { "Cache-Control": "no-store" } });
      }),
    },
    "/api/sessions/:id/decompose/accelerate": {
      POST: wrap(async (req) => {
        const svc = await getService(req.params.id!);
        const body = asObj(await req.json(), "accelerate 请求体");
        const res = await svc.runAccelerator(parseAcceleratorReq(body));
        return Response.json(res);
      }),
    },
    "/api/sessions/:id/decompose/accelerate/jobs": {
      POST: wrap(async (req) => {
        const svc = await getService(req.params.id!);
        const body = asObj(await req.json(), "accelerate/jobs 请求体");
        const job = await svc.startAcceleratorJob(parseAcceleratorReq(body));
        return Response.json({ job }, { status: 202 });
      }),
    },
    "/api/sessions/:id/decompose/reassign-mask": {
      POST: wrap(async (req) => {
        const svc = await getService(req.params.id!);
        const body = asObj(await req.json(), "reassign-mask 请求体");
        const mode = reqStr(body, "mode");
        if (mode !== "transfer" && mode !== "subtract" && mode !== "deduplicate") {
          throw new BadDecomposeReq("mode 必须是 transfer | subtract | deduplicate");
        }
        const rawPoly = body.polygon;
        let polygon: Array<[number, number]> | undefined;
        if (rawPoly !== undefined) {
          if (
            !Array.isArray(rawPoly) ||
            rawPoly.length < 3 ||
            !rawPoly.every(
              (pt) => Array.isArray(pt) && pt.length === 2 && typeof pt[0] === "number" && typeof pt[1] === "number",
            )
          ) {
            throw new BadDecomposeReq("polygon 必须是至少 3 个 [x, y] 坐标点数组");
          }
          polygon = rawPoly as Array<[number, number]>;
        }
        const input: ReassignMaskInput = {
          mode,
          fromLyid: optInt(body, "fromLyid"),
          toLyid: optInt(body, "toLyid"),
          targetLyid: optInt(body, "targetLyid"),
          maskLyids: optIntArray(body, "maskLyids"),
          layers: optIntArray(body, "layers"),
          regionRect: optRect(body, "regionRect"),
          bbox1000: optBbox1000(body, "bbox1000"),
          polygon,
          featherPx: optInt(body, "featherPx"),
          erodePx: optInt(body, "erodePx"),
          keepInSource: optBool(body, "keepInSource"),
          preserveSourcePixels: optBool(body, "preserveSourcePixels"),
        };
        const res = await svc.reassignMask(input);
        return Response.json(res);
      }),
    },
    "/api/sessions/:id/decompose/regenerate-layer": {
      POST: wrap(async (req) => {
        const svc = await getService(req.params.id!);
        const body = asObj(await req.json(), "regenerate-layer 请求体");
        const rawOpts = body.options;
        if (rawOpts !== undefined && (typeof rawOpts !== "object" || rawOpts === null || Array.isArray(rawOpts))) {
          throw new BadDecomposeReq("options 必须是对象");
        }
        const sourceMode = optStr(body, "sourceMode");
        if (sourceMode !== undefined && sourceMode !== "original" && sourceMode !== "composite" && sourceMode !== "layer") {
          throw new BadDecomposeReq("sourceMode 必须是 original | composite | layer");
        }
        const input: RegenerateLayerInput = {
          targetLyid: reqInt(body, "targetLyid"),
          acceleratorName: reqStr(body, "acceleratorName"),
          engine: optStr(body, "engine"),
          prompt: optStr(body, "prompt"),
          sourceMode,
          padPx: optInt(body, "padPx"),
          layerIndex: optInt(body, "layerIndex"),
          options: rawOpts as Record<string, unknown> | undefined,
          postProcess: {
            preserveSourcePixels: optBool(body, "preserveSourcePixels"),
            maskOnly: optBool(body, "maskOnly"),
            preserveSourceAlpha: optBool(body, "preserveSourceAlpha"),
            exclusiveOwnership: optBool(body, "exclusiveOwnership"),
            bleedDepth: optInt(body, "bleedDepth"),
          },
        };
        const res = await svc.regenerateLayer(input, req.signal);
        return Response.json(res);
      }),
    },
    "/api/sessions/:id/decompose/accelerate/jobs/:jobId": {
      GET: wrap(async (req) => {
        const svc = await getService(req.params.id!);
        const jobId = safeDecodeParam(req.params.jobId, "jobId");
        const job = svc.getAcceleratorJob(jobId);
        if (job.status === "done") {
          const state = await svc.inspect();
          return Response.json({ job, state }, { headers: { "Cache-Control": "no-store" } });
        }
        return Response.json({ job }, { headers: { "Cache-Control": "no-store" } });
      }),
    },
    "/api/sessions/:id/decompose/accelerate/jobs/:jobId/cancel": {
      POST: wrap(async (req) => {
        const svc = await getService(req.params.id!);
        const jobId = safeDecodeParam(req.params.jobId, "jobId");
        const job = svc.cancelAcceleratorJob(jobId);
        return Response.json({ job });
      }),
    },
    "/api/sessions/:id/decompose/apply": {
      POST: wrap(async (req) => {
        const svc = await getService(req.params.id!);
        const body = asObj(await req.json(), "apply 请求体");
        let parentGroupLyid: number | null | undefined;
        if (body.parentGroupLyid === null) {
          parentGroupLyid = null;
        } else if (body.parentGroupLyid !== undefined) {
          parentGroupLyid = reqInt(body, "parentGroupLyid");
        }
        let hidden: boolean | undefined;
        if (body.hidden !== undefined) {
          if (typeof body.hidden !== "boolean") throw new BadDecomposeReq("hidden 必须是布尔值");
          hidden = body.hidden;
        }
        const input: ApplyBatchInput = {
          batchId: reqStr(body, "batchId"),
          candidateIndex: reqInt(body, "candidateIndex"),
          parentGroupLyid,
          hidden,
          tags: optStrArray(body, "tags"),
        };
        const res = await svc.applyBatch(input);
        return Response.json(res);
      }),
    },
    "/api/sessions/:id/decompose/verify": {
      POST: wrap(async (req) => {
        const svc = await getService(req.params.id!);
        const res = await svc.verifyRsi();
        return Response.json(res);
      }),
    },
    "/api/sessions/:id/decompose/preflight": {
      POST: wrap(async (req) => {
        const svc = await getService(req.params.id!);
        const body = await optJsonObj(req, "preflight 请求体");
        let rigStrategy: RigStrategyId | undefined;
        if (body.rigStrategy !== undefined) {
          if (typeof body.rigStrategy !== "string" || !isRigStrategyId(body.rigStrategy)) {
            throw new BadDecomposeReq(`未知建模策略: ${String(body.rigStrategy)}`);
          }
          rigStrategy = body.rigStrategy;
        }
        const res = await svc.runPreflight(rigStrategy ? { rigStrategy } : undefined);
        return Response.json(res);
      }),
    },
    "/api/sessions/:id/decompose/chroma-key": {
      POST: wrap(async (req) => {
        const svc = await getService(req.params.id!);
        const body = await optJsonObj(req, "chroma-key 请求体");
        const input: ExtractChromaKeyInput = {
          targetLyid: optInt(body, "targetLyid"),
          padPx: optInt(body, "padPx"),
          keyRgb: optRgbTuple(body, "keyRgb"),
          mode: optChromaMode(body, "mode"),
          despillStrength: optNum(body, "despillStrength"),
          bleedDepth: optInt(body, "bleedDepth"),
        };
        const res = await svc.extractChromaKey(input);
        return Response.json(res);
      }),
    },
    "/api/sessions/:id/decompose/seam-polish": {
      POST: wrap(async (req) => {
        const svc = await getService(req.params.id!);
        const body = asObj(await req.json(), "seam-polish 请求体");
        const input: PolishLayerSeamInput = {
          targetLyid: reqInt(body, "targetLyid"),
          edge: optSeamEdge(body, "edge"),
          featherPx: optNum(body, "featherPx"),
          stripDarkOutlinePx: optInt(body, "stripDarkOutlinePx"),
          referenceToneRgb: optRgbTuple(body, "referenceToneRgb"),
          bleedDepth: optInt(body, "bleedDepth"),
          matchGrainFromLyid: optInt(body, "matchGrainFromLyid"),
          matchGrain: optBool(body, "matchGrain"),
          grainRect: optRect(body, "grainRect"),
          toneStrength: optNum(body, "toneStrength"),
          grainStrength: optNum(body, "grainStrength"),
          grainFeatherPx: optInt(body, "grainFeatherPx"),
          seed: optInt(body, "seed"),
        };
        const res = await svc.polishLayerSeam(input);
        return Response.json(res);
      }),
    },
    "/api/sessions/:id/decompose/stress-rsi": {
      POST: wrap(async (req) => {
        const svc = await getService(req.params.id!);
        const body = await optJsonObj(req, "stress-rsi 请求体");
        const input: RunPoseStressRsiInput = {
          maxSeamSlitPixels: optInt(body, "maxSeamSlitPixels"),
        };
        const res = await svc.runPoseStressRsi(input);
        return Response.json(res);
      }),
    },
    "/api/sessions/:id/decompose/publish": {
      POST: wrap(async (req) => {
        const sid = req.params.id!;
        const svc = await getService(sid);
        const exported = await svc.exportPsd();
        const published = await onPublishToEngine(sid, exported.outPath);
        const psdPath = typeof published === "string" && published.length > 0 ? published : exported.outPath;
        const state = await svc.inspect();
        return Response.json({ ok: true, revId: exported.revId, psdPath, state });
      }),
    },
    "/api/sessions/:id/decompose/psd": {
      GET: wrap(async (req) => {
        const sid = req.params.id!;
        const svc = await getService(sid);
        const exported = await svc.exportPsd();
        const rawName = getDownloadFilename ? await getDownloadFilename(sid) : `${sid}-${exported.revId}.psd`;
        const headers = psdDownloadHeaders(rawName);
        return new Response(Bun.file(exported.outPath), { headers });
      }),
    },
    "/api/sessions/:id/decompose/layers/:file": {
      GET: wrap(async (req) => {
        const sid = req.params.id!;
        const fileParam = safeDecodeParam(req.params.file, "file");
        const match = LAYER_PNG_RE.exec(fileParam);
        if (!match) {
          throw new BadDecomposeReq(`非法图层预览文件名: ${fileParam}（期望 <lyid>.png）`);
        }
        const lyid = Number(match[1]);
        const sp = new URL(req.url).searchParams;
        const fullCanvas = sp.get("full") === "1" || sp.get("full") === "true";
        const svc = await getService(sid);
        const png = await svc.readLayerPng(lyid, fullCanvas, sp.get("rev")?.trim() || undefined);
        const body = new Uint8Array(png);
        const headers = {
          "Content-Type": "image/png",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        };
        return new Response(body, { headers });
      }),
    },
    "/api/sessions/:id/decompose/cleanup/inspect": {
      POST: wrap(async (req) => {
        const svc = await getService(req.params.id!);
        const body = asObj(await req.json(), "cleanup/inspect 请求体");
        const input: InspectArtifactsInput = {
          targetLyid: reqInt(body, "targetLyid"),
          alphaThreshold: optInt(body, "alphaThreshold"),
          maxDustArea: optInt(body, "maxDustArea"),
          maxSuspiciousArea: optInt(body, "maxSuspiciousArea"),
          maxCrops: optInt(body, "maxCrops"),
          regionRect: optRect(body, "regionRect"),
          bbox1000: optBbox1000(body, "bbox1000"),
        };
        const res = await svc.inspectArtifacts(input);
        return Response.json(res);
      }),
    },
    "/api/sessions/:id/decompose/cleanup/erase": {
      POST: wrap(async (req) => {
        const svc = await getService(req.params.id!);
        const body = asObj(await req.json(), "cleanup/erase 请求体");
        const input: EraseLayerRegionInput = {
          targetLyid: reqInt(body, "targetLyid"),
          autoDust: optBool(body, "autoDust"),
          alphaThreshold: optInt(body, "alphaThreshold"),
          maxDustArea: optInt(body, "maxDustArea"),
          islandIds: optIntArray(body, "islandIds"),
          regionRect: optRect(body, "regionRect"),
          bbox1000: optBbox1000(body, "bbox1000"),
          polygon: optPolygon(body, "polygon"),
          maskStrokes: parseStrokes(body.maskStrokes),
          magicWand: optMagicWand(body, "magicWand"),
          featherPx: optNum(body, "featherPx"),
          opacity: optNum(body, "opacity"),
        };
        const res = await svc.eraseRegion(input);
        return Response.json(res);
      }),
    },
    "/api/sessions/:id/decompose/cleanup/restore": {
      POST: wrap(async (req) => {
        const svc = await getService(req.params.id!);
        const body = asObj(await req.json(), "cleanup/restore 请求体");
        const input: RestoreSourceRegionInput = {
          targetLyid: reqInt(body, "targetLyid"),
          regionRect: optRect(body, "regionRect"),
          bbox1000: optBbox1000(body, "bbox1000"),
          polygon: optPolygon(body, "polygon"),
          maskStrokes: parseStrokes(body.maskStrokes),
          featherPx: optNum(body, "featherPx"),
          strength: optNum(body, "strength"),
        };
        const res = await svc.restoreSource(input);
        return Response.json(res);
      }),
    },
    "/api/sessions/:id/decompose/cleanup/defringe": {
      POST: wrap(async (req) => {
        const svc = await getService(req.params.id!);
        const body = asObj(await req.json(), "cleanup/defringe 请求体");
        const input: DefringeLayerEdgeInput = {
          targetLyid: reqInt(body, "targetLyid"),
          chokePx: optNum(body, "chokePx"),
          decontaminatePx: optNum(body, "decontaminatePx"),
          alphaCutoff: optNum(body, "alphaCutoff"),
          featherPx: optNum(body, "featherPx"),
          regionRect: optRect(body, "regionRect"),
          bbox1000: optBbox1000(body, "bbox1000"),
          polygon: optPolygon(body, "polygon"),
          maskStrokes: parseStrokes(body.maskStrokes),
        };
        const res = await svc.defringeEdge(input);
        return Response.json(res);
      }),
    },
    "/api/sessions/:id/decompose/cleanup/heal": {
      POST: wrap(async (req) => {
        const svc = await getService(req.params.id!);
        const body = asObj(await req.json(), "cleanup/heal 请求体");
        const rawPasses = optIntArray(body, "smoothPasses");
        const input: LocalBleedLayerInput = {
          targetLyid: reqInt(body, "targetLyid"),
          occluderLyids: optIntArray(body, "occluderLyids"),
          fillRect: optRect(body, "fillRect"),
          bbox1000: optBbox1000(body, "bbox1000"),
          fillPolygon: optPolygon(body, "fillPolygon"),
          maskStrokes: parseStrokes(body.maskStrokes),
          expandPx: optInt(body, "expandPx"),
          erodeSourcePx: optInt(body, "erodeSourcePx"),
          tangentSlope: optNum(body, "tangentSlope"),
          smoothPasses: rawPasses,
        };
        const res = await svc.localBleedLayer(input);
        return Response.json(res);
      }),
    },
    "/api/sessions/:id/decompose/cleanup/preview/:file": {
      GET: wrap(async (req) => {
        const sid = req.params.id!;
        const fileParam = safeDecodeParam(req.params.file, "file");
        const svc = await getService(sid);
        const filePath = svc.resolveCleanupPreviewPath(fileParam);
        const file = Bun.file(filePath);
        if (!(await file.exists())) {
          return Response.json({ error: `清理审视图不存在: ${fileParam}` }, { status: 404 });
        }
        return new Response(file, {
          headers: {
            "Content-Type": "image/png",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }),
    },
    "/api/sessions/:id/decompose/rsi/:revId/:artifact": {
      GET: wrap(async (req) => {
        const sid = req.params.id!;
        const revId = safeDecodeParam(req.params.revId, "revId");
        const artifact = safeDecodeParam(req.params.artifact, "artifact");
        const svc = await getService(sid);
        const filePath = svc.resolveRsiArtifactPath(revId, artifact);
        const file = Bun.file(filePath);
        if (!(await file.exists())) {
          return Response.json({ error: `RSI 工件不存在: ${revId}/${artifact}` }, { status: 404 });
        }
        const headers = {
          "Content-Type": "image/png",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        };
        return new Response(file, { headers });
      }),
    },
    "/api/sessions/:id/decompose/smart-inpaint": {
      POST: wrap(async (req) => {
        const svc = await getService(req.params.id!);
        const body = asObj(await req.json(), "smart-inpaint 请求体");
        const modeRaw = optStr(body, "mode");
        const mode = modeRaw === "texture" || modeRaw === "generative" || modeRaw === "auto" ? modeRaw : undefined;
        const res = await svc.smartInpaint({
          targetLyid: reqInt(body, "targetLyid"),
          regionRect: optRect(body, "regionRect"),
          bbox1000: optBbox1000(body, "bbox1000"),
          polygon: optPolygon(body, "polygon"),
          maskStrokes: parseStrokes(body.maskStrokes),
          occluderLyids: optIntArray(body, "occluderLyids"),
          mode,
          prompt: optStr(body, "prompt"),
          featherPx: optNum(body, "featherPx"),
          matchGrain: optBool(body, "matchGrain"),
        }, req.signal);
        return Response.json(res);
      }),
    },
    "/api/sessions/:id/decompose/batch-split": {
      POST: wrap(async (req) => {
        const svc = await getService(req.params.id!);
        const body = asObj(await req.json(), "batch-split 请求体");
        if (!Array.isArray(body.items) || body.items.length === 0) {
          throw new BadDecomposeReq("batch-split 需要非空 items 数组");
        }
        const items = body.items.map((raw, idx) => {
          const item = asObj(raw, `items[${idx}]`);
          return {
            name: reqStr(item, "name"),
            polygon: optPolygon(item, "polygon"),
            regionRect: optRect(item, "regionRect"),
            bbox1000: optBbox1000(item, "bbox1000"),
            overlapPx: optInt(item, "overlapPx"),
            autoSmartInpaint: optBool(item, "autoSmartInpaint"),
          };
        });
        const res = await svc.batchSplit({
          sourceLyid: reqInt(body, "sourceLyid"),
          items,
          remainderName: optStr(body, "remainderName"),
        });
        return Response.json(res);
      }),
    },
    "/api/sessions/:id/decompose/batches/:batchId/:file": {
      GET: wrap(async (req) => {
        const sid = req.params.id!;
        const batchId = safeDecodeParam(req.params.batchId, "batchId");
        const fileParam = safeDecodeParam(req.params.file, "file");
        const svc = await getService(sid);
        const filePath = svc.resolveBatchFilePath(batchId, fileParam);
        const file = Bun.file(filePath);
        if (!(await file.exists())) {
          return Response.json({ error: `候选图文件不存在: ${batchId}/${fileParam}` }, { status: 404 });
        }
        const headers = {
          "Content-Type": "image/png",
          "Cache-Control": "private, max-age=3600",
          "X-Content-Type-Options": "nosniff",
        };
        return new Response(file, { headers });
      }),
    },
    "/api/sessions/:id/images": {
      GET: wrap(async (req) => {
        const sid = req.params.id!;
        const store = await getImageStore(sid);
        const list = await store.listImages();
        const images = list.map((m) => ({ ...m, url: `/api/sessions/${sid}/images/${m.id}` }));
        return Response.json({ images }, { headers: { "Cache-Control": "no-store" } });
      }),
      POST: wrap(async (req) => {
        const sid = req.params.id!;
        const store = await getImageStore(sid);
        const ctype = (req.headers.get("content-type") ?? "").toLowerCase();
        let bytes: Buffer;
        let filename: string;
        let mimeType: string;

        if (ctype.includes("multipart/form-data")) {
          const form = await req.formData();
          const picked = form.get("image") ?? form.get("file");
          if (!(picked instanceof File) || picked.size === 0) {
            throw new BadDecomposeReq("缺少非空图片文件字段（image 或 file）");
          }
          bytes = Buffer.from(await picked.arrayBuffer());
          filename = picked.name || "reference.png";
          mimeType = picked.type || "image/png";
        } else {
          const body = asObj(await req.json(), "参考图上传请求体");
          const rawData = reqStr(body, "data");
          const comma = rawData.indexOf(",");
          const b64 = comma >= 0 ? rawData.slice(comma + 1).trim() : rawData;
          bytes = Buffer.from(b64, "base64");
          filename = optStr(body, "filename") ?? "reference.png";
          mimeType = optStr(body, "mimeType") ?? "image/png";
        }

        const meta = await store.saveImage(bytes, filename, mimeType);
        const url = `/api/sessions/${sid}/images/${meta.id}`;
        return Response.json({ ...meta, url }, { status: 201 });
      }),
    },
    "/api/sessions/:id/images/:imgId": {
      GET: wrap(async (req) => {
        const sid = req.params.id!;
        const imgId = safeDecodeParam(req.params.imgId, "imgId");
        const store = await getImageStore(sid);
        const png = await store.readImageBuffer(imgId);
        const body = new Uint8Array(png);
        const headers = {
          "Content-Type": "image/png",
          "Cache-Control": "private, max-age=3600",
          "X-Content-Type-Options": "nosniff",
        };
        return new Response(body, { headers });
      }),
    },
  };
}
