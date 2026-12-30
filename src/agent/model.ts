import type { Api, Model } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import type { ProviderConfig } from "../config";

export const PROVIDER_ID = "live2d";

export interface ModelHandle {
  runtime: ModelRuntime;
  model: Model<Api>;
}

/**
 * 构建 pi 模型运行时。
 * provider 在代码中注册而不写 models.json，密钥只存在内存里；
 * modelsPath 置空、不刷新远端目录，避免 pi 读取 ~/.pi 下用户自己的模型与凭据。
 */
export async function createModelHandle(cfg: ProviderConfig, agentDir: string): Promise<ModelHandle> {
  const runtime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  runtime.registerProvider(PROVIDER_ID, {
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    api: cfg.api,
    headers: cfg.headers,
    models: [
      {
        id: cfg.model,
        name: cfg.model,
        input: ["text", "image"],
        reasoning: true,
        // 显式声明全档位 thinkingLevelMap，避免 pi-ai 的 clampThinkingLevel 把 xhigh 静默降为 high。
        thinkingLevelMap: {
          minimal: "minimal",
          low: "low",
          medium: "medium",
          high: "high",
          xhigh: "xhigh",
        },
        contextWindow: cfg.contextWindow,
        maxTokens: cfg.maxTokens,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        ...(cfg.api === "openai-responses"
          ? { compat: { supportsStrictMode: true } }
          : { compat: { supportsReasoningEffort: true } }),
      },
    ],
  });
  const model = runtime.getModel(PROVIDER_ID, cfg.model);
  if (!model) throw new Error(`模型注册失败: ${PROVIDER_ID}/${cfg.model}`);
  return { runtime, model };
}
