import { describe, expect, test } from "bun:test";
import { assessModelBaseline, buildBaselineAckKey, resolveActiveModelInfo } from "./model-baseline";

describe("assessModelBaseline", () => {
  test("gpt-6.3 搭配 medium / high / xhigh 通过基线检查", () => {
    for (const reasoning of ["medium", "high", "xhigh"] as const) {
      expect(assessModelBaseline("gpt-6.3", reasoning)).toEqual({ recommended: true });
      expect(assessModelBaseline("gpt-6.3-pro", reasoning)).toEqual({ recommended: true });
    }
  });

  test("gpt-6.3 搭配 low / minimal / off 触发软提示", () => {
    for (const reasoning of ["low", "minimal", "off"] as const) {
      const result = assessModelBaseline("gpt-6.3", reasoning);
      expect(result.recommended).toBe(false);
      expect(result.reason).toContain("GPT-6.3+");
      expect(result.reason).toContain("Medium");
    }
  });

  test("较旧 GPT 代际与轻量后缀模型搭配 medium 触发软提示", () => {
    const flagged = [
      "gpt-6.2-astra",
      "gpt-6.2",
      "gpt-6.1",
      "gpt-6.0",
      "gpt-5",
      "gpt-5.2-codex",
      "gpt-4o",
      "gpt-4",
      "gpt-3.5-turbo",
      "gpt-6.3-mini",
      "gemini-2.5-flash",
      "gpt-6.3-nano",
      "gemini-lite",
      "claude-3.5-haiku",
      "qwen-small",
    ];
    for (const modelId of flagged) {
      const result = assessModelBaseline(modelId, "medium");
      expect(result.recommended, `expected ${modelId} to be warned`).toBe(false);
      expect(result.reason).toBeTruthy();
    }
  });

  test("未传 modelId 时容错放行，仅在低思考强度时提示", () => {
    expect(assessModelBaseline(undefined, undefined)).toEqual({ recommended: true });
    expect(assessModelBaseline("", "medium")).toEqual({ recommended: true });
    const low = assessModelBaseline(undefined, "low");
    expect(low.recommended).toBe(false);
    expect(low.reason).toBeTruthy();
  });

  test("非轻量模型不会因字母子串被误判", () => {
    expect(assessModelBaseline("gpt-6.10", "high")).toEqual({ recommended: true });
    expect(assessModelBaseline("minimalist-pro", "high")).toEqual({ recommended: true });
    expect(assessModelBaseline("flashlight-7b", "medium")).toEqual({ recommended: true });
  });
});

describe("buildBaselineAckKey & resolveActiveModelInfo", () => {
  test("按 providerId:modelId:reasoning 粒度生成确认键", () => {
    expect(buildBaselineAckKey("openai", "gpt-6.2-astra", "medium")).toBe("openai:gpt-6.2-astra:medium");
    expect(buildBaselineAckKey("openai", "gpt-6.3", "low")).toBe("openai:gpt-6.3:low");
    expect(buildBaselineAckKey(undefined, undefined, undefined)).toBe("::");
  });

  test("会话 modelRef 未显式指定 reasoning 时继承可用模型清单中的默认档位", () => {
    const info = resolveActiveModelInfo(
      { providerId: "openai", modelId: "gpt-6.3" },
      { providerId: "backup", modelId: "gpt-5", reasoning: "high" },
      [
        {
          providerId: "openai",
          providerLabel: "OpenAI",
          modelId: "gpt-6.3",
          modelName: "GPT-6.3",
          api: "openai-responses",
          reasoning: "low",
          contextWindow: 200000,
          maxTokens: 16384,
          source: "custom",
        },
      ],
    );
    expect(info).toEqual({ providerId: "openai", modelId: "gpt-6.3", reasoning: "low" });
  });
});
