import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_DECOMPOSE_IMAGE_API,
  IMAGE_API_DEFAULTS,
  ConfigError,
  createDefaultImageConfig,
  expandEnv,
  parseConfig,
  switchImageConfigApi,
  type AppConfig,
} from "../src/config";
import type { Logger } from "../src/log";
import { startServer } from "../src/server";
import type { SessionService } from "../src/session/service";
import { SessionStore } from "../src/session/store";
import { spineCapabilities } from "../src/spine/capabilities";
import { APP_VERSION } from "../src/version";

const valid = `
server: { host: 0.0.0.0, port: 8940 }
provider:
  api: openai-responses
  baseUrl: https://x/v1
  apiKey: $KEY
  model: m
  reasoning: medium
  contextWindow: 1000000
  maxTokens: 128000
  headers: { api-key: literal-secret }
image: { model: image-from-config }
psd2live: { home: $HOME/p2l, portRange: [23881, 23890], readyTimeoutMs: 60000 }
skills: { upstream: "\${HOME}/legacy-ignored" }
logging: { dir: ./logs, level: info }
dataDir: ./data
`;
const env = { HOME: "/home/tester", KEY: "sk-from-env", GEMINI_KEY: "gm-secret" };

describe("parseConfig", () => {
  test("Spine 可选配置严格限定 4.2 和 HTTP 端点，不改模型提供方", () => {
    expect(parseConfig(valid, "/a/c.yaml", env).spine).toBeUndefined();
    const text = `${valid}\nspine: { endpoint: http://localhost:10801/mcp, targetVersion: "4.2", timeoutMs: 15000 }`;
    const cfg = parseConfig(text, "/a/c.yaml", env);
    expect(cfg.spine?.targetVersion).toBe("4.2");
    expect(cfg.provider?.model).toBe("m");
    expect(() => parseConfig(text.replace('targetVersion: "4.2"', 'targetVersion: "4.3"'), "/a/c.yaml", env)).toThrow(ConfigError);
    expect(() => parseConfig(text.replace("http://localhost:10801/mcp", "file:///tmp/mcp"), "/a/c.yaml", env)).toThrow(ConfigError);
  });
  test("展开 $HOME 与 ${HOME}，生图模型读取配置且连接参数继承 provider，容忍遗留 psd2live 段", () => {
    const c = parseConfig(valid, "/srv/app/config.yaml", env);
    expect(c.dataDir).toBe("/srv/app/data");
    expect(c.logging.dir).toBe("/srv/app/logs");
    expect(c.provider?.apiKey).toBe("sk-from-env");
    expect(c.provider?.headers).toEqual({ "api-key": "literal-secret" });
    expect(c.image).toEqual({
      api: "openai-images",
      model: "image-from-config",
      baseUrl: "https://x/v1",
      apiKey: "sk-from-env",
      headers: { "api-key": "literal-secret" },
    });
  });

  test("显式配置 gemini-native 生图通道时独立覆盖端点与密钥", () => {
    const withGemini = valid.replace(
      "image: { model: image-from-config }",
      "image:\n  api: gemini-native\n  model: gemini-3-pro-image-preview\n  baseUrl: https://generativelanguage.googleapis.com/v1beta\n  apiKey: $GEMINI_KEY",
    );
    const c = parseConfig(withGemini, "/srv/app/config.yaml", env);
    expect(c.image?.api).toBe("gemini-native");
    expect(c.image?.model).toBe("gemini-3-pro-image-preview");
    expect(c.image?.baseUrl).toBe("https://generativelanguage.googleapis.com/v1beta");
    expect(c.image?.apiKey).toBe("gm-secret");
  });

  test("省略 psd2live 块可直接解析，不依赖 Java 运行目录", () => {
    const withoutP2l = valid.replace(/^psd2live:.*\n/m, "");
    const c = parseConfig(withoutP2l, "/srv/app/config.yaml", env);
    expect(c.dataDir).toBe("/srv/app/data");
  });

  test("引用未定义环境变量报错", () => {
    expect(() => parseConfig(valid, "/a/c.yaml", {})).toThrow(ConfigError);
  });

  test("缺必填字段报错而不是补默认值", () => {
    const broken = valid.replace("model: m", "");
    expect(() => parseConfig(broken, "/a/c.yaml", env)).toThrow(ConfigError);
  });

  test("省略 image 或 image.model 时拒绝启动，不使用硬编码模型", () => {
    const noImage = valid.replace("image: { model: image-from-config }", "");
    const noModel = valid.replace("image: { model: image-from-config }", "image: {}");
    expect(() => parseConfig(noImage, "/a/c.yaml", env)).toThrow("image 必须是对象");
    expect(() => parseConfig(noModel, "/a/c.yaml", env)).toThrow("image.model 必须是非空字符串");
  });

  test("headers 可省略，表示无额外请求头", () => {
    const noHeaders = valid.replace("headers: { api-key: literal-secret }", "");
    const c = parseConfig(noHeaders, "/a/c.yaml", env);
    expect(c.provider?.headers).toEqual({});
    expect(c.image?.headers).toEqual({});
  });

  test("枚举值非法报错", () => {
    const badReason = valid.replace("reasoning: medium", "reasoning: max");
    const badLevel = valid.replace("level: info", "level: trace");
    const badImgApi = valid.replace("image: { model: image-from-config }", "image: { api: midjourney, model: image-from-config }");
    expect(() => parseConfig(badReason, "/a/c.yaml", env)).toThrow(ConfigError);
    expect(() => parseConfig(badLevel, "/a/c.yaml", env)).toThrow(ConfigError);
    expect(() => parseConfig(badImgApi, "/a/c.yaml", env)).toThrow(ConfigError);
  });

  test("传统内联模式保持 providerName 为 undefined", () => {
    const c = parseConfig(valid, "/a/c.yaml", env);
    expect(c.providerName).toBeUndefined();
  });

  const multiProfile = `
server: { host: 0.0.0.0, port: 10800 }
provider: develop
providers:
  develop:
    api: openai-responses
    baseUrl: http://127.0.0.1:10100/v1
    apiKey: $DEV_KEY
    model: dev-model
    reasoning: high
    contextWindow: 1000000
    maxTokens: 128000
    image:
      api: openai-images
      model: dev-image-model
  work:
    api: openai-responses
    baseUrl: https://work.example.com/v1
    apiKey: $WORK_KEY
    model: work-model
    reasoning: medium
    contextWindow: 1000000
    maxTokens: 128000
    headers:
      api-key: $WORK_KEY
    image:
      api: openai-images
      model: work-image-model
psd2live: { home: ./vendor/psd2live, portRange: [23881, 23890], readyTimeoutMs: 60000 }
logging: { dir: ./data/logs, level: info }
dataDir: ./data
`;

  test("多别名切换同时切换 provider 与 image，并支持惰性环境变量校验", () => {
    const devOnlyEnv = { DEV_KEY: "dev-token" };
    const devCfg = parseConfig(multiProfile, "/srv/app/config.yaml", devOnlyEnv);
    expect(devCfg.providerName).toBe("develop");
    expect(devCfg.provider?.model).toBe("dev-model");
    expect(devCfg.provider?.baseUrl).toBe("http://127.0.0.1:10100/v1");
    expect(devCfg.provider?.apiKey).toBe("dev-token");
    expect(devCfg.provider?.headers).toEqual({});
    expect(devCfg.image).toEqual({
      api: "openai-images",
      model: "dev-image-model",
      baseUrl: "http://127.0.0.1:10100/v1",
      apiKey: "dev-token",
      headers: {},
    });

    const switchedText = multiProfile.replace("provider: develop", "provider: work");
    expect(() => parseConfig(switchedText, "/srv/app/config.yaml", devOnlyEnv)).toThrow("providers.work.apiKey 引用了未定义的环境变量 WORK_KEY");

    const workEnv = { WORK_KEY: "work-token" };
    const workCfg = parseConfig(switchedText, "/srv/app/config.yaml", workEnv);
    expect(workCfg.providerName).toBe("work");
    expect(workCfg.provider?.model).toBe("work-model");
    expect(workCfg.provider?.baseUrl).toBe("https://work.example.com/v1");
    expect(workCfg.provider?.headers).toEqual({ "api-key": "work-token" });
    expect(workCfg.image).toEqual({
      api: "openai-images",
      model: "work-image-model",
      baseUrl: "https://work.example.com/v1",
      apiKey: "work-token",
      headers: { "api-key": "work-token" },
    });

    const envSelected = multiProfile.replace("provider: develop", "provider: $ACTIVE_PROFILE");
    const envCfg = parseConfig(envSelected, "/srv/app/config.yaml", { ACTIVE_PROFILE: "work", WORK_KEY: "work-token" });
    expect(envCfg.providerName).toBe("work");
  });

  test("别名缺省 image 时继承顶层 image，内外重复声明或均缺失时报错", () => {
    const topShared = `
server: { host: 0.0.0.0, port: 10800 }
provider: develop
providers:
  develop:
    api: openai-responses
    baseUrl: http://127.0.0.1:10100/v1
    apiKey: $DEV_KEY
    model: dev-model
    reasoning: high
    contextWindow: 1000000
    maxTokens: 128000
image:
  model: shared-img
psd2live: { home: ./vendor/psd2live, portRange: [23881, 23890], readyTimeoutMs: 60000 }
logging: { dir: ./data/logs, level: info }
dataDir: ./data
`;
    const c = parseConfig(topShared, "/srv/app/config.yaml", { DEV_KEY: "dev-token" });
    expect(c.image).toEqual({
      api: "openai-images",
      model: "shared-img",
      baseUrl: "http://127.0.0.1:10100/v1",
      apiKey: "dev-token",
      headers: {},
    });

    const bothImage = `${multiProfile}\nimage: { model: duplicate-img }`;
    expect(() => parseConfig(bothImage, "/srv/app/config.yaml", { DEV_KEY: "dev-token" })).toThrow(
      "providers 别名内已声明 image 时不能同时声明顶层 image",
    );

    const noImageAnywhere = topShared.replace("image:\n  model: shared-img", "");
    expect(() => parseConfig(noImageAnywhere, "/srv/app/config.yaml", { DEV_KEY: "dev-token" })).toThrow(
      "providers.develop.image 必须是对象",
    );
  });

  test("未知别名、缺 providers、条目非对象、内联混用及非法 provider 类型均抛出 ConfigError", () => {
    const unknownAlias = multiProfile.replace("provider: develop", "provider: staging");
    expect(() => parseConfig(unknownAlias, "/srv/app/config.yaml", {})).toThrow(
      'provider 指向未知的 providers 别名 "staging"（可选：develop | work）',
    );
    const protoAlias = multiProfile.replace("provider: develop", "provider: toString");
    expect(() => parseConfig(protoAlias, "/srv/app/config.yaml", {})).toThrow(
      'provider 指向未知的 providers 别名 "toString"',
    );

    const noProviders = multiProfile.replace(/providers:[\s\S]*?psd2live:/, "psd2live:");
    expect(() => parseConfig(noProviders, "/srv/app/config.yaml", {})).toThrow("providers 必须是对象");

    const badEntry = multiProfile.replace("  work:\n", "  broken: bad-scalar\n  work:\n");
    expect(() => parseConfig(badEntry, "/srv/app/config.yaml", {})).toThrow("providers.broken 必须是对象");

    const mixedInline = `${valid}\nproviders:\n  work: {}`;
    expect(() => parseConfig(mixedInline, "/srv/app/config.yaml", env)).toThrow(
      "provider 为内联对象时不能同时声明 providers 映射",
    );

    const arrayProvider = valid.replace(/provider:[\s\S]*?image:/, "provider: [develop]\nimage:");
    expect(() => parseConfig(arrayProvider, "/srv/app/config.yaml", env)).toThrow(
      "config.provider 必须是别名字符串或配置对象",
    );
  });

  test("config.example.yaml 双环境模板可正常解析切换", async () => {
    const tplPath = join(import.meta.dir, "..", "config.example.yaml");
    const tpl = await Bun.file(tplPath).text();
    const workCfg = parseConfig(tpl, tplPath, { OPENAI_API_KEY: "default-placeholder" });
    expect(workCfg.providerName).toBe("default");
    expect(workCfg.provider?.model).toBe("gpt-5");
    expect(workCfg.image?.model).toBe("gpt-image-2.5-sunburst");

    const devTpl = tpl.replace(/^provider:[ \t]*[^\r\n]*$/m, "provider: local");
    const devCfg = parseConfig(devTpl, tplPath, { LOCAL_LLM_API_KEY: "local-placeholder" });
    expect(devCfg.providerName).toBe("local");
    expect(devCfg.provider?.model).toBe("your-local-model");
    expect(devCfg.image?.model).toBe("your-image-model");
  });

  test("IMAGE_API_DEFAULTS 与协议切换联动默认模型", () => {
    expect(DEFAULT_DECOMPOSE_IMAGE_API).toBe("gemini-interactions");
    expect(IMAGE_API_DEFAULTS["gemini-interactions"].model).toBe("gemini-nano-banana-3");
    expect(IMAGE_API_DEFAULTS["gemini-native"].model).toBe("gemini-3-pro-image");
    expect(IMAGE_API_DEFAULTS["openai-images"].model).toBe("gpt-image-2.5-sunburst");

    const init = createDefaultImageConfig();
    expect(init).toEqual({
      api: "gemini-interactions",
      model: "gemini-nano-banana-3",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiRevision: "2026-05-20",
    });

    const nativeCfg = switchImageConfigApi(init, "gemini-native");
    expect(nativeCfg).toEqual({
      api: "gemini-native",
      model: "gemini-3-pro-image",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiRevision: undefined,
    });

    const openaiCfg = switchImageConfigApi(nativeCfg, "openai-images");
    expect(openaiCfg).toEqual({
      api: "openai-images",
      model: "gpt-image-2.5-sunburst",
      baseUrl: undefined,
      apiRevision: undefined,
    });

    const customKept = switchImageConfigApi({ ...openaiCfg, model: "custom-model" }, "gemini-interactions");
    expect(customKept.model).toBe("custom-model");
    expect(customKept.baseUrl).toBe("https://generativelanguage.googleapis.com/v1beta");
    expect(customKept.apiRevision).toBe("2026-05-20");
  });
});

describe("/api/health provider 字段", () => {
  /** 构造最小 HTTP 服务实例，验证健康检查仅在别名模式下暴露 provider 字段。 */
  async function fetchHealth(providerName?: string): Promise<Record<string, unknown>> {
    const root = await mkdtemp(join(tmpdir(), "l2a-health-"));
    const store = new SessionStore(join(root, "sessions"));
    const sessions = { store } as unknown as SessionService;
    const log = { info() {}, warn() {}, error() {} } as unknown as Logger;
    const cfg = {
      server: { host: "127.0.0.1", port: 0 },
      ...(providerName ? { providerName } : {}),
      provider: { model: "test-model" },
      image: { model: "test-image-model" },
      dataDir: root,
    } as AppConfig;
    const server = startServer({ cfg, sessions, log, webDir: root });
    try {
      const res = await fetch(`http://127.0.0.1:${server.port}/api/health`);
      expect(res.status).toBe(200);
      return await res.json() as Record<string, unknown>;
    } finally {
      await server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  }

  test("别名模式返回 provider 与 version，内联模式省略 provider", async () => {
    const aliased = await fetchHealth("develop");
    expect(aliased.ok).toBe(true);
    expect(aliased.version).toBe(APP_VERSION);
    expect(aliased.provider).toBe("develop");
    expect(aliased.model).toBe("test-model");

    const inline = await fetchHealth(undefined);
    expect(inline.ok).toBe(true);
    expect(inline.version).toBe(APP_VERSION);
    expect("provider" in inline).toBe(false);
    expect(inline.model).toBe("test-model");
  });
});

describe("expandEnv", () => {
  test("同一串内多个引用", () => {
    expect(expandEnv("$A/${B}/c", { A: "x", B: "y" }, "p")).toBe("x/y/c");
  });
});

describe("可选 Spine MCP 能力探测", () => {
  test("未配置 cfg.spine 时返回 remote.state === unconfigured", async () => {
    const caps = await spineCapabilities(undefined);
    expect(caps.remote.state).toBe("unconfigured");
    expect(caps.remote.tools).toEqual([]);
  });
});
