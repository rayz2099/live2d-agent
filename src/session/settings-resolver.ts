import { createHash } from "node:crypto";
import type { AgentDeps, AgentRuntimeOverrides } from "../agent/host";
import { createModelHandle, type ModelHandle } from "../agent/model";
import { DEFAULT_USER_NAME, type ImageConfig, type ProviderConfig } from "../config";
import type { AcceleratorConfig } from "../decompose/types";
import type { SettingsStore } from "../settings/store";
import type { ModelRef, SessionMeta } from "./store";

function providerCacheKey(p: ProviderConfig): string {
  const secretHash = createHash("sha256")
    .update(JSON.stringify({ apiKey: p.apiKey, headers: p.headers }))
    .digest("hex");
  return JSON.stringify([p.api, p.baseUrl, p.model, p.reasoning, p.contextWindow, p.maxTokens, secretHash]);
}

/**
 * 协调会话级的用户 Settings 解析与 ModelHandle 缓存，
 * 让 SessionService 保持精简并在多用户、多模型切换场景下复用同一运行时构建路径。
 */
export class SessionSettingsResolver {
  private readonly modelCache = new Map<string, Promise<ModelHandle>>();

  constructor(
    private readonly deps: AgentDeps,
    private readonly settingsStore?: SettingsStore,
  ) {}

  private async getModelHandle(provider: ProviderConfig): Promise<ModelHandle> {
    const baseCfg = this.deps.cfg?.provider;
    if (
      this.deps.model &&
      baseCfg &&
      providerCacheKey(baseCfg) === providerCacheKey(provider)
    ) {
      return this.deps.model;
    }
    const key = providerCacheKey(provider);
    let pending = this.modelCache.get(key);
    if (!pending) {
      pending = createModelHandle(provider, this.deps.agentDir).catch((err) => {
        this.modelCache.delete(key);
        throw err;
      });
      this.modelCache.set(key, pending);
    }
    return pending;
  }

  /** 判断某会话在当前用户配置下是否具备可用内置对话模型。 */
  async hasBuiltInModelForSession(meta: SessionMeta): Promise<boolean> {
    if (!this.settingsStore) {
      return Boolean(this.deps.cfg?.provider && this.deps.model);
    }
    const owner = meta.owner ?? DEFAULT_USER_NAME;
    try {
      const resolved = await this.settingsStore.resolveProviderForSession(owner, meta.modelRef);
      return Boolean(resolved.provider);
    } catch {
      return false;
    }
  }

  /** 校验待绑定到项目的模型在归属用户的有效配置中确实存在。 */
  async assertModelForUser(username: string, modelRef: ModelRef): Promise<void> {
    if (!this.settingsStore) {
      throw new Error("Settings 服务未启用，无法切换模型");
    }
    await this.settingsStore.assertModelAvailable(username, modelRef);
  }

  /** 解析指定会话激活内置 Agent 所需的模型与用户自定义 MCP 列表。 */
  async resolveAgentRuntime(meta: SessionMeta): Promise<AgentRuntimeOverrides | undefined> {
    if (!this.settingsStore) {
      return undefined;
    }
    const owner = meta.owner ?? DEFAULT_USER_NAME;
    const [{ provider }, mcp] = await Promise.all([
      this.settingsStore.resolveProviderForSession(owner, meta.modelRef),
      this.settingsStore.resolveMcpForUser(owner),
    ]);
    if (!provider) {
      return { extraMcpServers: mcp.agentServers };
    }
    const model = await this.getModelHandle(provider);
    return {
      provider,
      model,
      extraMcpServers: mcp.agentServers,
    };
  }

  /** 解析指定会话拆图服务应使用的生图与外部加速器配置（独立拆图生图模型优先于主 provider.image）。 */
  async resolveDecomposeConfig(meta: SessionMeta): Promise<{
    imageConfig?: ImageConfig;
    imageProviderSource?: string;
    providerBaseUrl?: string;
    accelerators?: Record<string, AcceleratorConfig>;
  }> {
    if (!this.settingsStore) {
      const img = this.deps.cfg?.decompose?.image ?? this.deps.cfg?.image;
      const src = this.deps.cfg?.decompose?.image ? "system-decompose" : img ? "system" : undefined;
      return {
        imageConfig: img,
        imageProviderSource: src,
        providerBaseUrl: this.deps.cfg?.provider?.baseUrl,
        accelerators: this.deps.cfg?.decompose?.accelerators,
      };
    }
    const owner = meta.owner ?? DEFAULT_USER_NAME;
    const [provRes, mcp] = await Promise.all([
      this.settingsStore.resolveProviderForSession(owner, meta.modelRef),
      this.settingsStore.resolveMcpForUser(owner),
    ]);
    const decImg = await this.settingsStore.resolveDecomposeImageForUser(owner, provRes.image, provRes.provider);
    return {
      imageConfig: decImg.image,
      imageProviderSource: decImg.source,
      providerBaseUrl: provRes.provider?.baseUrl ?? this.deps.cfg?.provider?.baseUrl,
      accelerators: mcp.decomposeAccelerators,
    };
  }
}
