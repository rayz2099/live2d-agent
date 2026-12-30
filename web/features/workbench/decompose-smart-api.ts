/**
 * 统一智能补图与批量切层前端 API（独立成文件，避免 decompose-api.ts 超 1000 行）。
 */
import type { DecomposeRect, DecomposeStateView, MaskStroke } from "./decompose-api";

export type SmartInpaintMode = "auto" | "texture" | "generative";

export interface SmartInpaintRequest {
  targetLyid: number;
  regionRect?: DecomposeRect;
  bbox1000?: [number, number, number, number];
  polygon?: Array<[number, number]>;
  maskStrokes?: MaskStroke[];
  occluderLyids?: number[];
  mode?: SmartInpaintMode;
  prompt?: string;
  featherPx?: number;
  matchGrain?: boolean;
}

export interface SmartInpaintResponse {
  revId: string;
  strategyUsed: "texture" | "generative";
  holeAreaPx: number;
  filledPixels: number;
  state: DecomposeStateView;
}

export interface BatchSplitRequest {
  sourceLyid: number;
  remainderName?: string;
  items: Array<{
    name: string;
    polygon?: Array<[number, number]>;
    regionRect?: DecomposeRect;
    bbox1000?: [number, number, number, number];
    overlapPx?: number;
    autoSmartInpaint?: boolean;
  }>;
}

export interface BatchSplitResponse {
  revId: string;
  createdLayers: Array<{ lyid: number; name: string }>;
  remainderLyid: number | null;
  inpaintedCount: number;
  state: DecomposeStateView;
}

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `请求失败 (HTTP ${res.status})`);
  }
  return data;
}

/** 一步执行智能补图（auto 按面积与生图配置选择纹理延拓或生成式补底）。 */
export function smartInpaintDecompose(
  sessionId: string,
  input: SmartInpaintRequest,
): Promise<SmartInpaintResponse> {
  return postJson<SmartInpaintResponse>(
    `/api/sessions/${encodeURIComponent(sessionId)}/decompose/smart-inpaint`,
    input,
  );
}

/** 批量多边形/矩形切层并可选自动对切口补底。 */
export function batchSplitDecompose(
  sessionId: string,
  input: BatchSplitRequest,
): Promise<BatchSplitResponse> {
  return postJson<BatchSplitResponse>(
    `/api/sessions/${encodeURIComponent(sessionId)}/decompose/batch-split`,
    input,
  );
}
