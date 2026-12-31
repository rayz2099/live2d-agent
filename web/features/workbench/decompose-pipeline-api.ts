/**
 * 分级 DAG 拆层流水线与 L2D 静态质检/针孔自愈前端 API 客户端。
 */

export type PipelineTier = "standard" | "commercial";
export type PipelineBackend = "auto" | "ming-image" | "gemini-interactions" | "hybrid";

export interface DuplicateOverlapPairView {
  upperLyid: number;
  lowerLyid: number;
  upperName: string;
  lowerName: string;
  overlapRatio: number;
  meanRgbDiff: number;
}

export interface L2dRemediationItemView {
  lyid: number;
  secondaryLyid?: number;
  defectKind: "duplicate_overlap" | "rear_hair_hole" | "mask_pinhole" | "mask_tear";
  severity: "warn" | "error";
  suggestedAction: "reassign_mask_deduplicate" | "smart_inpaint" | "heal_pinholes" | "regenerate_layer";
  summary: string;
}

export interface L2dAuditReportView {
  passed: boolean;
  duplicatePairs: DuplicateOverlapPairView[];
  rearHair: {
    backHairLyid: number;
    faceBaseLyid: number;
    faceCorePixels: number;
    missingPixels: number;
    missingRatio: number;
    passed: boolean;
  } | null;
  maskPinholes: Array<{
    lyid: number;
    name: string;
    holeCount: number;
    holeRatio: number;
    status: "clean" | "pinhole" | "tear_exceeds_limit";
  }>;
  remediations: L2dRemediationItemView[];
}

export interface PipelineJobView {
  jobId: string;
  sessionId: string;
  tier: PipelineTier;
  backendRequested: PipelineBackend;
  backendUsed?: "ming-image" | "gemini-interactions" | "hybrid";
  status: "queued" | "running" | "done" | "error" | "cancelled";
  phase: string;
  elapsedSec: number;
  stageTimings: Record<string, number>;
  cacheHits: string[];
  notes: string[];
  revId?: string;
  layerCount?: number;
  l2dAudit?: L2dAuditReportView;
  error?: string;
  createdAt: string;
  finishedAt?: string;
}

async function readJsonOrThrow<T>(res: Response): Promise<T> {
  const txt = await res.text();
  let parsed: unknown = null;
  try {
    parsed = txt ? JSON.parse(txt) : null;
  } catch {
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${txt.slice(0, 160)}`);
    throw new Error("响应不是合法 JSON");
  }
  if (!res.ok) {
    const err = parsed && typeof parsed === "object" && "error" in parsed ? String((parsed as { error: unknown }).error) : `HTTP ${res.status}`;
    throw new Error(err);
  }
  return parsed as T;
}

export async function startDecomposePipelineJob(
  sessionId: string,
  body: {
    tier: PipelineTier;
    backend: PipelineBackend;
    acceleratorName?: string;
    bypassCache?: boolean;
  },
): Promise<{ job: PipelineJobView }> {
  const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/decompose/pipeline/jobs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return readJsonOrThrow(res);
}

export async function getDecomposePipelineJob(
  sessionId: string,
  jobId: string,
): Promise<{ job: PipelineJobView }> {
  const res = await fetch(
    `/api/sessions/${encodeURIComponent(sessionId)}/decompose/pipeline/jobs/${encodeURIComponent(jobId)}`,
    { cache: "no-store" },
  );
  return readJsonOrThrow(res);
}

export async function cancelDecomposePipelineJob(
  sessionId: string,
  jobId: string,
): Promise<{ job: PipelineJobView }> {
  const res = await fetch(
    `/api/sessions/${encodeURIComponent(sessionId)}/decompose/pipeline/jobs/${encodeURIComponent(jobId)}/cancel`,
    { method: "POST" },
  );
  return readJsonOrThrow(res);
}

export async function runDecomposeL2dAudit(
  sessionId: string,
): Promise<{ revId: string; audit: L2dAuditReportView; rearHairDiagUrl?: string }> {
  const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/decompose/audit-l2d`, {
    method: "POST",
  });
  return readJsonOrThrow(res);
}

export async function runDecomposeHealPinholes(
  sessionId: string,
  lyids?: number[],
): Promise<{ revId: string | null; results: Array<{ lyid: number; name: string; status: string; holeCount: number; holeRatio: number }> }> {
  const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/decompose/heal-pinholes`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(lyids && lyids.length > 0 ? { lyids } : {}),
  });
  return readJsonOrThrow(res);
}
