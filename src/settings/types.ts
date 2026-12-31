import type { ImageProviderApi, ProviderApi, Reasoning } from "../config";
import type { AcceleratorConfig } from "../decompose/types";
import type { ModelRef } from "../session/store";

export type ConfigSource = "system" | "override" | "custom";

/** 用户从上游网关筛选保存的单个模型条目，可按需覆盖所属 Provider 的默认推理与窗口参数。 */
export interface ModelSelection {
  id: string;
  name?: string;
  api?: ProviderApi;
  reasoning?: Reasoning;
  contextWindow?: number;
  maxTokens?: number;
}

/** Provider 关联的生图/补全配置，连接字段省略时继承所属 Provider。 */
export interface UserProviderImageConfig {
  api: ImageProviderApi;
  model: string;
  baseUrl?: string;
  apiKey?: string;
  apiRevision?: string;
  headers?: Record<string, string>;
}

/** 单个模型提供方配置（支持系统基底预设覆盖与用户新增自定义网关）。 */
export interface UserProviderEntry {
  id: string;
  label?: string;
  api: ProviderApi;
  baseUrl: string;
  apiKey: string;
  headers?: Record<string, string>;
  reasoning: Reasoning;
  contextWindow: number;
  maxTokens: number;
  models: ModelSelection[];
  image?: UserProviderImageConfig;
}

/** 系统预设提供方的无密钥部分覆盖项：未填写的连接/密钥/生图字段在运行态自动继承系统基底。 */
export interface UserProviderOverride extends Partial<Omit<UserProviderEntry, "id" | "models">> {
  id: string;
  models: ModelSelection[];
}

/** 挂载给内置建模 Agent 的用户自定义 Streamable HTTP MCP 服务。 */
export interface UserAgentMcpServer {
  id: string;
  name: string;
  enabled: boolean;
  url: string;
  headers?: Record<string, string>;
  timeoutSec?: number;
  description?: string;
}

/** 远端 Spine 只读能力探测 MCP 端点配置。 */
export interface UserSpineMcpConfig {
  enabled: boolean;
  endpoint: string;
  targetVersion: "4.2";
  timeoutMs: number;
}

/** 用户级持久化配置（存于 data/users/<username>/settings.yaml）。 */
export interface UserSettings {
  defaultModel?: ModelRef;
  /** 可选拆图专用生图模型覆写（与主对话 LLM 解耦，如 Google Nano Banana gemini-native）。 */
  decomposeImage?: UserProviderImageConfig | null;
  providers: Record<string, UserProviderEntry | UserProviderOverride>;
  mcp: {
    agentServers: UserAgentMcpServer[];
    decomposeAccelerators?: Record<string, AcceleratorConfig>;
    spine?: UserSpineMcpConfig | null;
  };
}

/** 前端下拉选择器使用的扁平化已选模型项。 */
export interface AvailableModelOption {
  providerId: string;
  providerLabel: string;
  modelId: string;
  modelName: string;
  api: ProviderApi;
  reasoning: Reasoning;
  contextWindow: number;
  maxTokens: number;
  source: ConfigSource;
}

export interface EffectiveProviderView extends UserProviderEntry {
  source: ConfigSource;
}

export interface EffectiveAcceleratorView extends AcceleratorConfig {
  source: ConfigSource;
}

export interface EffectiveSpineMcpView extends UserSpineMcpConfig {
  source: ConfigSource;
}

/** 对前端暴露的拆图生图模型脱敏视图（严禁回传 apiKey 明文）。 */
export interface EffectiveDecomposeImageView {
  api: ImageProviderApi;
  model: string;
  baseUrl?: string;
  apiRevision?: string;
  source: ConfigSource | "provider" | "auto-provider";
  hasApiKey: boolean;
  detectedFromProviderId?: string;
  detectedFromProviderLabel?: string;
}

/** GET /api/settings 返回的完整视图：既保留用户自身覆写，也展开与系统预设合并后的运行视图。 */
export interface EffectiveSettingsView {
  settings: UserSettings;
  effective: {
    defaultModel?: ModelRef;
    decomposeImage?: EffectiveDecomposeImageView;
    providers: Record<string, EffectiveProviderView>;
    availableModels: AvailableModelOption[];
    mcp: {
      agentServers: UserAgentMcpServer[];
      decomposeAccelerators: Record<string, EffectiveAcceleratorView>;
      spine: EffectiveSpineMcpView | null;
    };
  };
}
