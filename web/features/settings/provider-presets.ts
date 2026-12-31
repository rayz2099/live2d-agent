import type { ProviderApi, Reasoning } from "../../../src/config";
import type { ModelSelection, UserProviderEntry, UserProviderImageConfig } from "../../../src/settings/types";

export type GatewayPresetKey = "openai" | "gemini" | "deepseek" | "openrouter" | "local" | "custom";

export interface GatewayPreset {
  key: GatewayPresetKey;
  /** 胶囊展示名。 */
  name: string;
  /** 预填到表单「名称」字段的默认值；自定义留空由用户填写。 */
  defaultLabel: string;
  api: ProviderApi;
  baseUrl: string;
  modelPlaceholder: string;
}

/** 常用模型网关快速模板，点击即可预填名称、协议与 Base URL。 */
export const GATEWAY_PRESETS: readonly GatewayPreset[] = [
  {
    key: "openai",
    name: "OpenAI",
    defaultLabel: "OpenAI",
    api: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
    modelPlaceholder: "gpt-6.3",
  },
  {
    key: "gemini",
    name: "Gemini",
    defaultLabel: "Gemini",
    api: "openai-completions",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    modelPlaceholder: "gemini-2.5-pro",
  },
  {
    key: "deepseek",
    name: "DeepSeek",
    defaultLabel: "DeepSeek",
    api: "openai-completions",
    baseUrl: "https://api.deepseek.com/v1",
    modelPlaceholder: "deepseek-chat",
  },
  {
    key: "openrouter",
    name: "OpenRouter",
    defaultLabel: "OpenRouter",
    api: "openai-completions",
    baseUrl: "https://openrouter.ai/api/v1",
    modelPlaceholder: "openai/gpt-6.3",
  },
  {
    key: "local",
    name: "本地网关",
    defaultLabel: "本地网关",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:11434/v1",
    modelPlaceholder: "qwen2.5:14b",
  },
  {
    key: "custom",
    name: "自定义",
    defaultLabel: "",
    api: "openai-completions",
    baseUrl: "",
    modelPlaceholder: "gpt-6.3",
  },
];

export interface ProviderCreateDraft {
  presetKey: GatewayPresetKey;
  label: string;
  api: ProviderApi;
  baseUrl: string;
  apiKey: string;
  reasoning: Reasoning;
  contextWindow: number;
  maxTokens: number;
  headers?: Record<string, string>;
  models: ModelSelection[];
  image?: UserProviderImageConfig;
  /** 尚未按回车加入列表的输入框文本，提交时自动并入避免丢失。 */
  pendingModelInput: string;
  /** 标记用户是否实际编辑过新建表单，避免空态下切换其他分区保存时误触发校验。 */
  dirty: boolean;
}

const DEFAULT_CONTEXT_WINDOW = 1000000;
const DEFAULT_MAX_TOKENS = 128000;

export function getGatewayPreset(key: GatewayPresetKey): GatewayPreset {
  return GATEWAY_PRESETS.find((p) => p.key === key) ?? GATEWAY_PRESETS[0]!;
}

/** 构造新建网关的初始表单草稿，默认选中 OpenAI 模板以便开箱即填。 */
export function createInitialProviderDraft(presetKey: GatewayPresetKey = "openai"): ProviderCreateDraft {
  const preset = getGatewayPreset(presetKey);
  return {
    presetKey: preset.key,
    label: preset.defaultLabel,
    api: preset.api,
    baseUrl: preset.baseUrl,
    apiKey: "",
    reasoning: "medium",
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    maxTokens: DEFAULT_MAX_TOKENS,
    models: [],
    pendingModelInput: "",
    dirty: false,
  };
}

/** 切换快速模板时仅更新名称、协议与 Base URL，保留用户已填的 Key 与模型。 */
export function applyGatewayPreset(prev: ProviderCreateDraft, presetKey: GatewayPresetKey): ProviderCreateDraft {
  const preset = getGatewayPreset(presetKey);
  return {
    ...prev,
    presetKey: preset.key,
    label: preset.defaultLabel,
    api: preset.api,
    baseUrl: preset.baseUrl,
  };
}

function slugifyAscii(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
    .slice(0, 48);
}

function slugFromBaseUrl(baseUrl: string): string {
  try {
    const host = new URL(baseUrl.trim()).hostname.toLowerCase();
    if (!host) return "";
    if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "0.0.0.0") {
      return "local";
    }
    const parts = host.split(".").filter(Boolean);
    if (parts[0] === "api" && parts.length >= 2) parts.shift();
    if (parts.length >= 2 && /^[a-z]{2,6}$/.test(parts[parts.length - 1]!)) {
      parts.pop();
    }
    return slugifyAscii(parts.join("-"));
  } catch {
    return "";
  }
}

/** 根据展示名称或 Base URL 域名自动生成合法且唯一的内部 Provider ID，免去用户手填。 */
export function generateProviderId(
  label: string,
  baseUrl: string,
  existingIds: Iterable<string>,
  presetKey?: GatewayPresetKey,
): string {
  const used = new Set(existingIds);
  const fromLabel = slugifyAscii(label);
  const fromUrl = fromLabel ? "" : slugFromBaseUrl(baseUrl);
  const fromPreset = !fromLabel && !fromUrl && presetKey && presetKey !== "custom" ? presetKey : "";
  const base = (fromLabel || fromUrl || fromPreset || "provider").slice(0, 56);

  if (!used.has(base)) return base;
  for (let i = 2; i < 1000; i += 1) {
    const suffix = `-${i}`;
    const candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`;
    if (!used.has(candidate)) return candidate;
  }
  return `${base.slice(0, 50)}-${Date.now().toString(36)}`;
}

/** 校验新建网关草稿并转换为可持久化的 UserProviderEntry。 */
export function buildEntryFromCreateDraft(
  draft: ProviderCreateDraft,
  existingIds: Iterable<string>,
): { ok: true; entry: UserProviderEntry } | { ok: false; error: string } {
  const baseUrl = draft.baseUrl.trim();
  if (!baseUrl) {
    return { ok: false, error: "请填写 Base URL" };
  }
  if (!/^https?:\/\/.+/i.test(baseUrl)) {
    return { ok: false, error: "Base URL 需以 http:// 或 https:// 开头" };
  }
  const apiKey = draft.apiKey.trim();
  if (!apiKey) {
    return { ok: false, error: "请填写 API Key" };
  }

  const pendingMid = draft.pendingModelInput.trim();
  const models =
    pendingMid && !draft.models.some((m) => m.id === pendingMid)
      ? [...draft.models, { id: pendingMid, name: pendingMid }]
      : [...draft.models];

  const id = generateProviderId(draft.label, baseUrl, existingIds, draft.presetKey);
  const label = draft.label.trim() || id;

  return {
    ok: true,
    entry: {
      id,
      label,
      api: draft.api,
      baseUrl,
      apiKey,
      ...(draft.headers && Object.keys(draft.headers).length > 0 ? { headers: draft.headers } : {}),
      reasoning: draft.reasoning,
      contextWindow: draft.contextWindow > 0 ? draft.contextWindow : DEFAULT_CONTEXT_WINDOW,
      maxTokens: draft.maxTokens > 0 ? draft.maxTokens : DEFAULT_MAX_TOKENS,
      models,
      ...(draft.image ? { image: draft.image } : {}),
    },
  };
}
