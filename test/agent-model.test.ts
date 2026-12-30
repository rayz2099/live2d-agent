import { afterEach, expect, test } from "bun:test";
import { Type } from "@earendil-works/pi-ai";
import { stream } from "@earendil-works/pi-ai/compat";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModelHandle } from "../src/agent/model";
import type { ProviderConfig } from "../src/config";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function providerCfg(api: ProviderConfig["api"]): ProviderConfig {
  return {
    api,
    baseUrl: "https://example.invalid/v1",
    apiKey: "test-key",
    model: "test-model",
    reasoning: "medium",
    contextWindow: 128000,
    maxTokens: 4096,
    headers: {},
  };
}

test("openai-responses 模型显式声明 supportsStrictMode 且默认工具携带 strict=false 兼容 uniqueItems 约束", async () => {
  const dir = await mkdtemp(join(tmpdir(), "l2d-model-"));
  tempDirs.push(dir);
  const handle = await createModelHandle(providerCfg("openai-responses"), dir);
  const compat = (handle.model as { compat?: { supportsStrictMode?: boolean } }).compat;
  expect(compat?.supportsStrictMode).toBe(true);

  const schemaWithUnique = Type.Object(
    {
      op: Type.String(),
      request: Type.Object({
        drawable_ids: Type.Array(Type.String(), { minItems: 1, uniqueItems: true }),
      }),
    },
    { additionalProperties: false },
  );

  let capturedPayload: { tools?: Array<{ name?: string; strict?: unknown; parameters?: unknown }> } | undefined;
  const ctrl = new AbortController();
  const s = stream(
    handle.model,
    {
      messages: [{ role: "user", content: "ok", timestamp: Date.now() }],
      tools: [{ name: "mcp__psd2live__rig", description: "test tool", parameters: schemaWithUnique }],
    },
    {
      apiKey: "test-key",
      signal: ctrl.signal,
      onPayload: (payload) => {
        capturedPayload = payload as typeof capturedPayload;
      },
      fetch: Object.assign(
        async (): Promise<Response> => {
          ctrl.abort();
          throw new DOMException("Aborted", "AbortError");
        },
        { preconnect() {} },
      ),
    },
  );
  await s.result();

  expect(capturedPayload?.tools).toHaveLength(1);
  expect(capturedPayload?.tools?.[0]?.strict).toBe(false);
});

test("openai-completions 模型不附加 supportsStrictMode 避免向兼容网关发送 strict 字段", async () => {
  const dir = await mkdtemp(join(tmpdir(), "l2d-model-comp-"));
  tempDirs.push(dir);
  const handle = await createModelHandle(providerCfg("openai-completions"), dir);
  const compat = (handle.model as { compat?: { supportsStrictMode?: boolean } }).compat;
  expect(compat?.supportsStrictMode).not.toBe(true);
});
