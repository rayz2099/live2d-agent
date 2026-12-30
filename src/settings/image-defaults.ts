import type { ImageProviderApi } from "../config";
import type { UserProviderImageConfig } from "./types";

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
