import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppConfig } from "../config";
import {
  isGoogleGeminiHost,
  isInteractionsModelId,
  normalizeInteractionsBaseUrl,
} from "./image-defaults";
import { SettingsStore } from "./store";

function baseDesktopConfig(extra?: Partial<AppConfig>): AppConfig {
  return {
    server: { host: "127.0.0.1", port: 0 },
    logging: { dir: "./data/logs", level: "info" },
    dataDir: "./data",
    ...extra,
  };
}

describe("Interactions API 自动识别与 URL/模型归一化", () => {
  test("isInteractionsModelId 与 normalizeInteractionsBaseUrl 处理典型边界", () => {
    expect(isInteractionsModelId("gemini-nano-banana-3")).toBe(true);
    expect(isInteractionsModelId("GEMINI-NANO-BANANA-PRO")).toBe(true);
    expect(isInteractionsModelId("nano-banana-2")).toBe(true);
    expect(isInteractionsModelId("gemini-2.5-pro")).toBe(false);
    expect(isInteractionsModelId("gpt-6.3")).toBe(false);
    expect(isInteractionsModelId("custom-proxy-model")).toBe(false);

    expect(normalizeInteractionsBaseUrl("https://generativelanguage.googleapis.com/v1beta/openai/")).toBe(
      "https://generativelanguage.googleapis.com/v1beta",
    );
    expect(normalizeInteractionsBaseUrl("https://generativelanguage.googleapis.com/v1beta/interactions")).toBe(
      "https://generativelanguage.googleapis.com/v1beta",
    );
    expect(normalizeInteractionsBaseUrl("https://proxy.example.com/v1/")).toBe(
      "https://proxy.example.com/v1beta",
    );
    expect(normalizeInteractionsBaseUrl("https://proxy.example.com/api/v1beta/openai/v1")).toBe(
      "https://proxy.example.com/api/v1beta",
    );
    expect(normalizeInteractionsBaseUrl("https://proxy.example.com")).toBe(
      "https://proxy.example.com/v1beta",
    );

    expect(isGoogleGeminiHost("https://generativelanguage.googleapis.com/v1beta/openai")).toBe(true);
    expect(isGoogleGeminiHost("https://evil.example.com/?next=generativelanguage.googleapis.com")).toBe(false);
  });

  test("规则 A：按活跃网关 → id=gemini → 其余优先级自动匹配 Nano Banana 模型并归一化 baseUrl", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "l2a-auto-int-a-"));
    try {
      const store = new SettingsStore(dataDir, baseDesktopConfig());
      await store.saveUserSettings("ray", {
        defaultModel: { providerId: "relay-active", modelId: "nano-banana-3-preview" },
        providers: {
          "relay-active": {
            id: "relay-active",
            label: "主力中转",
            api: "openai-completions",
            baseUrl: "https://relay.example.com/v1/",
            apiKey: "sk-relay-secret",
            reasoning: "medium",
            contextWindow: 128000,
            maxTokens: 16384,
            models: [{ id: "nano-banana-3-preview" }],
          },
          gemini: {
            id: "gemini",
            label: "官方 Gemini",
            api: "openai-completions",
            baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
            apiKey: "sk-gemini-secret",
            reasoning: "medium",
            contextWindow: 128000,
            maxTokens: 16384,
            models: [{ id: "gemini-nano-banana-3" }],
          },
        },
        mcp: { agentServers: [] },
      });

      const eff = await store.getEffective("ray");
      expect(eff.effective.decomposeImage).toEqual({
        api: "gemini-interactions",
        model: "nano-banana-3-preview",
        baseUrl: "https://relay.example.com/v1beta",
        apiRevision: "2026-05-20",
        source: "auto-provider",
        hasApiKey: true,
        detectedFromProviderId: "relay-active",
        detectedFromProviderLabel: "主力中转",
      });
      expect(JSON.stringify(eff.effective.decomposeImage)).not.toContain("sk-relay-secret");

      const resolved = await store.resolveDecomposeImageForUser("ray");
      expect(resolved.source).toBe("auto-provider");
      expect(resolved.image?.api).toBe("gemini-interactions");
      expect(resolved.image?.model).toBe("nano-banana-3-preview");
      expect(resolved.image?.baseUrl).toBe("https://relay.example.com/v1beta");
      expect(resolved.image?.apiKey).toBe("sk-relay-secret");
      expect(resolved.image?.apiRevision).toBe("2026-05-20");

      // 当活跃网关切换为无 Nano Banana 模型的网关时，优先命中 id === "gemini"
      await store.saveUserSettings("ray", {
        defaultModel: { providerId: "openai", modelId: "gpt-6.3" },
        providers: {
          openai: {
            id: "openai",
            label: "OpenAI",
            api: "openai-responses",
            baseUrl: "https://api.openai.com/v1",
            apiKey: "sk-openai",
            reasoning: "medium",
            contextWindow: 1000000,
            maxTokens: 128000,
            models: [{ id: "gpt-6.3" }],
          },
          gemini: {
            id: "gemini",
            label: "官方 Gemini",
            api: "openai-completions",
            baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/",
            apiKey: "sk-gemini-secret",
            reasoning: "medium",
            contextWindow: 128000,
            maxTokens: 16384,
            models: [{ id: "gemini-nano-banana-3" }],
          },
          other: {
            id: "other",
            label: "其他中转",
            api: "openai-completions",
            baseUrl: "https://other.example.com/v1",
            apiKey: "sk-other",
            reasoning: "medium",
            contextWindow: 128000,
            maxTokens: 16384,
            models: [{ id: "gemini-nano-banana-2" }],
          },
        },
        mcp: { agentServers: [] },
      });

      const eff2 = await store.getEffective("ray");
      expect(eff2.effective.decomposeImage?.detectedFromProviderId).toBe("gemini");
      expect(eff2.effective.decomposeImage?.model).toBe("gemini-nano-banana-3");
      expect(eff2.effective.decomposeImage?.baseUrl).toBe("https://generativelanguage.googleapis.com/v1beta");
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("规则 B：官方 generativelanguage.googleapis.com 未列模型时回落 gemini-nano-banana-3", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "l2a-auto-int-b-"));
    try {
      const store = new SettingsStore(dataDir, baseDesktopConfig());
      await store.saveUserSettings("ray", {
        providers: {
          "my-google": {
            id: "my-google",
            label: "Google 官方",
            api: "openai-completions",
            baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
            apiKey: "AIza-demo-key",
            reasoning: "medium",
            contextWindow: 1000000,
            maxTokens: 65536,
            models: [{ id: "gemini-2.5-pro" }],
          },
        },
        mcp: { agentServers: [] },
      });

      const eff = await store.getEffective("ray");
      expect(eff.effective.decomposeImage).toEqual({
        api: "gemini-interactions",
        model: "gemini-nano-banana-3",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        apiRevision: "2026-05-20",
        source: "auto-provider",
        hasApiKey: true,
        detectedFromProviderId: "my-google",
        detectedFromProviderLabel: "Google 官方",
      });

      const resolved = await store.resolveDecomposeImageForUser("ray");
      expect(resolved.source).toBe("auto-provider");
      expect(resolved.image?.apiKey).toBe("AIza-demo-key");
      expect(resolved.image?.model).toBe("gemini-nano-banana-3");
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("decomposeImage: null 显式禁用时绝不触发自动识别", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "l2a-auto-int-null-"));
    try {
      const store = new SettingsStore(dataDir, baseDesktopConfig());
      await store.saveUserSettings("ray", {
        decomposeImage: null,
        providers: {
          gemini: {
            id: "gemini",
            label: "Gemini",
            api: "openai-completions",
            baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
            apiKey: "AIza-demo-key",
            reasoning: "medium",
            contextWindow: 1000000,
            maxTokens: 65536,
            models: [{ id: "gemini-nano-banana-3" }],
          },
        },
        mcp: { agentServers: [] },
      });

      const eff = await store.getEffective("ray");
      expect(eff.settings.decomposeImage).toBeNull();
      expect(eff.effective.decomposeImage).toBeUndefined();

      const resolved = await store.resolveDecomposeImageForUser("ray");
      expect(resolved).toEqual({});
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("普通第三方 /v1 中转未声明 gemini-nano-banana-* 时不误判，显式 provider.image 优先于自动识别", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "l2a-auto-int-neg-"));
    try {
      const store = new SettingsStore(dataDir, baseDesktopConfig());
      await store.saveUserSettings("ray", {
        providers: {
          proxy: {
            id: "proxy",
            label: "普通中转",
            api: "openai-completions",
            baseUrl: "https://third-party.example.com/v1?ref=generativelanguage.googleapis.com",
            apiKey: "sk-proxy",
            reasoning: "medium",
            contextWindow: 128000,
            maxTokens: 16384,
            models: [{ id: "gpt-6.3" }, { id: "gemini-2.5-pro" }],
          },
        },
        mcp: { agentServers: [] },
      });

      const eff = await store.getEffective("ray");
      expect(eff.effective.decomposeImage).toBeUndefined();
      expect(await store.resolveDecomposeImageForUser("ray")).toEqual({});

      // 显式配置活跃网关 image 时，不覆盖为 auto-provider
      await store.saveUserSettings("ray", {
        defaultModel: { providerId: "openai", modelId: "gpt-6.3" },
        providers: {
          openai: {
            id: "openai",
            label: "OpenAI",
            api: "openai-responses",
            baseUrl: "https://api.openai.com/v1",
            apiKey: "sk-openai",
            reasoning: "medium",
            contextWindow: 1000000,
            maxTokens: 128000,
            models: [{ id: "gpt-6.3" }],
            image: {
              api: "openai-images",
              model: "gpt-image-2.5-sunburst",
            },
          },
          gemini: {
            id: "gemini",
            label: "Gemini",
            api: "openai-completions",
            baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
            apiKey: "AIza-demo-key",
            reasoning: "medium",
            contextWindow: 1000000,
            maxTokens: 65536,
            models: [{ id: "gemini-nano-banana-3" }],
          },
        },
        mcp: { agentServers: [] },
      });

      const effExplicit = await store.getEffective("ray");
      expect(effExplicit.effective.decomposeImage?.source).toBe("provider");
      expect(effExplicit.effective.decomposeImage?.api).toBe("openai-images");
      expect(effExplicit.effective.decomposeImage?.model).toBe("gpt-image-2.5-sunburst");
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
