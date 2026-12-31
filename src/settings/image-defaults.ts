import type { ImageConfig, ImageProviderApi } from "../config";
import type { EffectiveProviderView, UserProviderImageConfig } from "./types";

export interface ImageApiDefaultSpec {
  api: ImageProviderApi;
  label: string;
  model: string;
  baseUrl: string;
  modelPlaceholder: string;
  apiRevision?: string;
}

/** 拆图生图引擎默认协议：优先使用原生 RGBA 多层拆图接口。 */
export const DEFAULT_DECOMPOSE_IMAGE_API: ImageProviderApi = "gemini-interactions";

/** 各生图协议的最新官方默认模型与端点，前后端共享单一真源以避免默认值漂移。 */
export const IMAGE_API_DEFAULTS: Readonly<Record<ImageProviderApi, ImageApiDefaultSpec>> = {
  "gemini-interactions": {
    api: "gemini-interactions",
    label: "gemini-interactions (Nano Banana 3)",
    model: "gemini-nano-banana-3",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    modelPlaceholder: "gemini-nano-banana-3",
    apiRevision: "2026-05-20",
  },
  "gemini-native": {
    api: "gemini-native",
    label: "gemini-native (Gemini 原生生图)",
    model: "gemini-3-pro-image",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    modelPlaceholder: "gemini-3-pro-image",
  },
  "openai-images": {
    api: "openai-images",
    label: "openai-images",
    model: "gpt-image-2.5-sunburst",
    baseUrl: "",
    modelPlaceholder: "gpt-image-2.5-sunburst / gpt-image-2.5-flare",
  },
};

/** 构造指定协议的默认生图配置，留空可选字段以便未填写时继承主网关。 */
export function createDefaultImageConfig(
  api: ImageProviderApi = DEFAULT_DECOMPOSE_IMAGE_API,
): UserProviderImageConfig {
  const spec = IMAGE_API_DEFAULTS[api];
  return {
    api: spec.api,
    model: spec.model,
    ...(spec.baseUrl ? { baseUrl: spec.baseUrl } : {}),
    ...(spec.apiRevision ? { apiRevision: spec.apiRevision } : {}),
  };
}

/**
 * 切换生图协议时联动更新默认模型、Base URL 与 API Revision：
 * 仅当字段为空或仍等于旧协议默认值时自动替换，保留用户手工定制过的值。
 */
export function switchImageConfigApi(
  prev: UserProviderImageConfig,
  nextApi: ImageProviderApi,
): UserProviderImageConfig {
  if (prev.api === nextApi) return prev;
  const prevSpec = IMAGE_API_DEFAULTS[prev.api];
  const nextSpec = IMAGE_API_DEFAULTS[nextApi];
  const curModel = prev.model.trim();
  const model = !curModel || curModel === prevSpec.model ? nextSpec.model : prev.model;
  const curBase = (prev.baseUrl ?? "").trim();
  const baseUrl =
    !curBase || curBase === prevSpec.baseUrl
      ? nextSpec.baseUrl || undefined
      : prev.baseUrl;
  const curRev = (prev.apiRevision ?? "").trim();
  const apiRevision =
    nextApi === "gemini-interactions"
      ? !curRev || curRev === prevSpec.apiRevision
        ? nextSpec.apiRevision
        : prev.apiRevision
      : undefined;
  return {
    ...prev,
    api: nextApi,
    model,
    baseUrl,
    apiRevision,
  };
}

/** 判定模型 ID 是否为支持原生多层透明 RGBA 拆层的 Nano Banana 系列。 */
export function isInteractionsModelId(modelId: string): boolean {
  return /^(?:gemini-)?nano-banana-/i.test(modelId.trim());
}

/** 将网关 baseUrl（可能带 /openai、/interactions、/v1 等后缀）归一化为 Interactions API 所需的 .../v1beta。 */
export function normalizeInteractionsBaseUrl(baseUrl: string): string {
  let clean = baseUrl.trim().replace(/\/+$/, "");
  if (!clean) return IMAGE_API_DEFAULTS["gemini-interactions"].baseUrl;
  while (true) {
    const next = clean
      .replace(/\/(openai|interactions)$/i, "")
      .replace(/\/v1$/i, "")
      .replace(/\/+$/, "");
    if (next === clean) break;
    clean = next;
  }
  return /\/v1beta$/i.test(clean) ? clean : `${clean}/v1beta`;
}

/** 校验 URL hostname 是否为官方 Google Gemini API 域名，防止查询参数伪造误判。 */
export function isGoogleGeminiHost(baseUrl: string): boolean {
  try {
    return new URL(baseUrl.trim()).hostname.toLowerCase() === "generativelanguage.googleapis.com";
  } catch {
    return false;
  }
}

export interface AutoDetectedDecomposeImage {
  image: ImageConfig;
  providerId: string;
  providerLabel: string;
}

/**
 * 自动探测可用的 gemini-interactions 生图配置：
 * 规则 A 匹配显式声明 Nano Banana 模型且有密钥的网关；
 * 规则 B 仅对官方 Google Gemini 域名回落默认模型，避免误猜普通第三方 /v1 中转。
 */
export function autoDetectDecomposeImageFromProviders(
  providers: Record<string, EffectiveProviderView>,
  preferredProviderId?: string,
): AutoDetectedDecomposeImage | undefined {
  const ordered: EffectiveProviderView[] = [];
  const seen = new Set<string>();
  const push = (p?: EffectiveProviderView) => {
    if (!p || seen.has(p.id)) return;
    seen.add(p.id);
    ordered.push(p);
  };
  if (preferredProviderId) push(providers[preferredProviderId]);
  push(providers.gemini);
  for (const p of Object.values(providers)) push(p);

  const spec = IMAGE_API_DEFAULTS["gemini-interactions"];
  for (const p of ordered) {
    const apiKey = p.apiKey?.trim();
    const hit = apiKey ? p.models.find((m) => isInteractionsModelId(m.id)) : undefined;
    if (!apiKey || !hit) continue;
    return {
      image: {
        api: "gemini-interactions",
        model: hit.id,
        baseUrl: normalizeInteractionsBaseUrl(p.baseUrl),
        apiKey,
        apiRevision: spec.apiRevision,
        headers: p.headers ? { ...p.headers } : {},
      },
      providerId: p.id,
      providerLabel: p.label || p.id,
    };
  }
  for (const p of ordered) {
    const apiKey = p.apiKey?.trim();
    if (!apiKey || !isGoogleGeminiHost(p.baseUrl)) continue;
    return {
      image: {
        api: "gemini-interactions",
        model: spec.model,
        baseUrl: spec.baseUrl,
        apiKey,
        apiRevision: spec.apiRevision,
        headers: p.headers ? { ...p.headers } : {},
      },
      providerId: p.id,
      providerLabel: p.label || p.id,
    };
  }
  return undefined;
}
