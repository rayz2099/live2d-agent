import { dirname, isAbsolute, join, resolve } from "node:path";
import type { AcceleratorConfig } from "./decompose/types";
export {
  DEFAULT_DECOMPOSE_IMAGE_API,
  IMAGE_API_DEFAULTS,
  createDefaultImageConfig,
  switchImageConfigApi,
  type ImageApiDefaultSpec,
} from "./settings/image-defaults";

export type AppMode = "desktop" | "server";
export const RUNTIME_ENV_REF = "env-v1";
export const DEFAULT_DESKTOP_PORT = 10800;

export type ProviderApi = "openai-responses" | "openai-completions";
export type ImageProviderApi = "openai-images" | "gemini-native" | "gemini-interactions";
export type LogLevel = "debug" | "info" | "warn" | "error";
export type Reasoning = "minimal" | "low" | "medium" | "high" | "xhigh";

/** 登录账号凭据；省略 users 时默认内置 ray / ray 供本地或自托管单人/多人隔离使用。 */
export interface UserCredential {
  username: string;
  password: string;
}

export const DEFAULT_USER_NAME = "ray";
export const DEFAULT_USERS: readonly UserCredential[] = [{ username: DEFAULT_USER_NAME, password: DEFAULT_USER_NAME }];

const USERNAME_RE = /^[a-zA-Z0-9._-]{1,64}$/;

/** 命名网关预设（包含对话模型与可选的生图配置），供 Settings 界面展示与用户叠加。 */
export interface NamedProviderSpec {
  provider: ProviderConfig;
  image?: ImageConfig;
}

/**
 * 生图与遮挡补全网关配置。
 * 独立抽象协议类型（openai-images / gemini-native）与连接凭据：
 * 模型必须显式配置；未指定连接参数时继承主 provider 的网关与密钥，避免用错生图模型。
 */
export interface ImageConfig {
  api: ImageProviderApi;
  model: string;
  baseUrl: string;
  apiKey: string;
  apiRevision?: string;
  headers: Record<string, string>;
}

/** 上下文自动压缩预算：将大窗口模型的活跃上下文收敛在高速甜蜜点内。 */
export interface CompactionConfig {
  triggerTokens: number;
  keepRecentTokens: number;
}

/** 外部 Agent MCP 网关配置；配置 token 后局域网调用需 Bearer 鉴权，未配置时仅允许本机回环访问。 */
export interface McpConfig {
  token?: string;
  defaultSyncTimeoutMs?: number;
}

/** 内置模型提供方配置；省略顶层 provider 时服务仅运行工作台预览与 /mcp 外部驱动模式。 */
export interface ProviderConfig {
  api: ProviderApi;
  baseUrl: string;
  /** 明文或 $VAR 引用均可；因可能含明文，config.yaml 不入库，见 config.example.yaml。 */
  apiKey: string;
  model: string;
  reasoning: Reasoning;
  /** pi 据此决定何时压缩上下文；与 codex model_context_window 同义。 */
  contextWindow: number;
  maxTokens: number;
  /** 额外请求头（与 codex env_http_headers 同义），值同样支持 $VAR，可为空。 */
  headers: Record<string, string>;
}

/** 服务配置；已彻底移除 psd2live JVM 依赖，仅保留双编辑器、可选拆图加速器与可选 Spine MCP 配置。 */
export interface AppConfig {
  server: { host: string; port: number };
  /** 仅在 provider 为别名模式时记录激活的别名（如 develop / work），便于健康检查与日志区分当前网关。 */
  providerName?: string;
  /** 内置对话模型配置；省略时禁用内置 pi 对话，仅保留工作台预览与 /mcp 外部 Agent 入口。 */
  provider?: ProviderConfig;
  /** 从配置文件解析出的全部可用网关预设（含非激活别名），供用户 Settings 基底继承。 */
  providers?: Record<string, NamedProviderSpec>;
  /** 可选登录用户列表；通过 parseConfig 加载时省略则默认包含 ray/ray。 */
  users?: UserCredential[];
  /** 可选上下文压缩阈值覆盖；未配置时默认 128k 触发、保留最近 28k。 */
  compaction?: CompactionConfig;
  /** 生图补全配置；配置 provider 时必填，无 provider 模式下可选（若填写须自带 baseUrl 与 apiKey）。 */
  image?: ImageConfig;
  /** 可选外部 Agent MCP 网关鉴权与默认同步等待超时配置。 */
  mcp?: McpConfig;
  /** 可选外部拆图加速器配置与独立拆图生图模型（默认 gemini-interactions / Nano Banana 3）。 */
  decompose?: {
    image?: ImageConfig;
    accelerators?: Record<string, AcceleratorConfig>;
  };
  /** 可选外部 Spine MCP 能力探测端点。 */
  spine?: { endpoint: string; targetVersion: "4.2"; timeoutMs: number };
  logging: { dir: string; level: LogLevel };
  dataDir: string;
}

/** 配置错误单独成类，便于入口区分"配置问题"与运行期故障。 */
export class ConfigError extends Error {}

type Obj = Record<string, unknown>;
type Env = Record<string, string | undefined>;

const ENV_REF = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g;

/** 展开 $VAR / ${VAR}；未定义的变量直接报错，避免路径被展开成空串后写到意外位置。 */
export function expandEnv(s: string, env: Env, path: string): string {
  return s.replace(ENV_REF, (_, braced: string | undefined, bare: string | undefined) => {
    const name = (braced ?? bare)!;
    const v = env[name];
    if (v === undefined) throw new ConfigError(`${path} 引用了未定义的环境变量 ${name}`);
    return v;
  });
}

function obj(v: unknown, path: string): Obj {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new ConfigError(`${path} 必须是对象`);
  return v as Obj;
}

function oneOf<T extends string>(v: string, allowed: readonly T[], path: string): T {
  if (!(allowed as readonly string[]).includes(v)) throw new ConfigError(`${path} 只能是 ${allowed.join(" | ")}`);
  return v as T;
}

function int(o: Obj, key: string, path: string): number {
  const v = o[key];
  if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) throw new ConfigError(`${path}.${key} 必须是正整数`);
  return v;
}

/** 字段读取器：统一做环境变量展开与路径解析。 */
class Reader {
  constructor(
    private readonly env: Env,
    private readonly base: string,
  ) {}

  str(o: Obj, key: string, path: string): string {
    const v = o[key];
    if (typeof v !== "string" || v.length === 0) throw new ConfigError(`${path}.${key} 必须是非空字符串`);
    return expandEnv(v, this.env, `${path}.${key}`);
  }

  /** 相对路径以配置文件所在目录为基准，避免随启动目录漂移。 */
  path(o: Obj, key: string, path: string): string {
    const p = this.str(o, key, path);
    return isAbsolute(p) ? p : resolve(this.base, p);
  }

  /** 可选映射：缺省视为空映射，这是"无额外请求头"的语义而非兜底。 */
  strMap(o: Obj, key: string, path: string): Record<string, string> {
    if (o[key] === undefined) return {};
    const m = obj(o[key], `${path}.${key}`);
    return Object.fromEntries(Object.keys(m).map((k) => [k, this.str(m, k, `${path}.${key}`)]));
  }
}

/** 解析单个模型提供方节点，使内联模式与 providers 别名模式复用一致的必填与环境变量校验。 */
function parseProviderSpec(prov: Obj, r: Reader, pathPrefix: string): ProviderConfig {
  const rawApi = r.str(prov, "api", pathPrefix);
  const rawReason = r.str(prov, "reasoning", pathPrefix);
  const api = oneOf(rawApi, ["openai-responses", "openai-completions"], `${pathPrefix}.api`);
  const reasoning = oneOf(rawReason, ["minimal", "low", "medium", "high", "xhigh"], `${pathPrefix}.reasoning`);
  return {
    api,
    baseUrl: r.str(prov, "baseUrl", pathPrefix),
    apiKey: r.str(prov, "apiKey", pathPrefix),
    model: r.str(prov, "model", pathPrefix),
    reasoning,
    contextWindow: int(prov, "contextWindow", pathPrefix),
    maxTokens: int(prov, "maxTokens", pathPrefix),
    headers: r.strMap(prov, "headers", pathPrefix),
  };
}

/** 解析生图配置节点；有激活 provider 时可继承其连接字段，无 provider 时必须显式提供 baseUrl 与 apiKey。 */
function parseImageSpec(
  imgRaw: Obj,
  providerCfg: ProviderConfig | undefined,
  r: Reader,
  pathPrefix: string,
): ImageConfig {
  const imgApiStr = imgRaw.api === undefined ? "openai-images" : r.str(imgRaw, "api", pathPrefix);
  const api = oneOf(imgApiStr, ["openai-images", "gemini-native", "gemini-interactions"], `${pathPrefix}.api`);
  const model = r.str(imgRaw, "model", pathPrefix);
  const apiRevision = imgRaw.apiRevision === undefined ? undefined : r.str(imgRaw, "apiRevision", pathPrefix);
  const baseUrl =
    imgRaw.baseUrl === undefined
      ? providerCfg
        ? providerCfg.baseUrl
        : r.str(imgRaw, "baseUrl", pathPrefix)
      : r.str(imgRaw, "baseUrl", pathPrefix);
  const apiKey =
    imgRaw.apiKey === undefined
      ? providerCfg
        ? providerCfg.apiKey
        : r.str(imgRaw, "apiKey", pathPrefix)
      : r.str(imgRaw, "apiKey", pathPrefix);
  const headers =
    imgRaw.headers === undefined
      ? providerCfg
        ? providerCfg.headers
        : {}
      : r.strMap(imgRaw, "headers", pathPrefix);
  return { api, model, baseUrl, apiKey, ...(apiRevision !== undefined ? { apiRevision } : {}), headers };
}

/** 解析并严格校验拆图模块配置（可选独立拆图生图模型 decompose.image 与外部 MCP 加速器）。 */
function parseDecomposeSpec(
  rawDecompose: Obj,
  providerCfg: ProviderConfig | undefined,
  r: Reader,
): NonNullable<AppConfig["decompose"]> {
  let image: ImageConfig | undefined;
  if (rawDecompose.image !== undefined) {
    image = parseImageSpec(obj(rawDecompose.image, "decompose.image"), providerCfg, r, "decompose.image");
  }
  if (rawDecompose.accelerators === undefined) {
    return image ? { image } : {};
  }
  const rawAccs = obj(rawDecompose.accelerators, "decompose.accelerators");
  const accelerators: Record<string, AcceleratorConfig> = {};
  for (const accName of Object.keys(rawAccs)) {
    const cleanName = accName.trim();
    if (!cleanName) {
      throw new ConfigError("decompose.accelerators 的名称键不能为空");
    }
    const accPath = `decompose.accelerators.${accName}`;
    const accRaw = obj(rawAccs[accName], accPath);
    const rawTransport = r.str(accRaw, "transport", accPath);
    const transport = oneOf(rawTransport, ["mcp-http"], `${accPath}.transport`);
    const rawUrl = r.str(accRaw, "url", accPath);
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      throw new ConfigError(`${accPath}.url 必须是合法的 HTTP/HTTPS URL`);
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new ConfigError(`${accPath}.url 仅支持 http/https 协议`);
    }
    const toolName = accRaw.toolName === undefined ? undefined : r.str(accRaw, "toolName", accPath);
    const engine = accRaw.engine === undefined ? undefined : r.str(accRaw, "engine", accPath);
    const category =
      accRaw.category === undefined
        ? undefined
        : oneOf(
            r.str(accRaw, "category", accPath),
            ["macro_layered", "anatomy_slots", "segment_cutout", "inpaint_peel"],
            `${accPath}.category`,
          );
    const headers = accRaw.headers === undefined ? undefined : r.strMap(accRaw, "headers", accPath);
    const timeoutMs = accRaw.timeoutMs === undefined ? undefined : int(accRaw, "timeoutMs", accPath);
    if (accRaw.enabled !== undefined && typeof accRaw.enabled !== "boolean") {
      throw new ConfigError(`${accPath}.enabled 必须是布尔值`);
    }
    if (accRaw.enabled === false) {
      continue;
    }
    accelerators[accName] = {
      name: accName,
      transport,
      url: rawUrl,
      ...(toolName !== undefined ? { toolName } : {}),
      ...(engine !== undefined ? { engine } : {}),
      ...(category !== undefined ? { category } : {}),
      ...(headers !== undefined ? { headers } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    };
  }
  return { ...(image ? { image } : {}), accelerators };
}

/** 解析并校验登录用户列表；省略 users 时显式启用默认账号 ray/ray。 */
function parseUsersSpec(rawUsers: unknown, r: Reader): UserCredential[] {
  if (rawUsers === undefined) {
    return DEFAULT_USERS.map((u) => ({ ...u }));
  }
  if (!Array.isArray(rawUsers) || rawUsers.length === 0) {
    throw new ConfigError("users 必须是非空数组");
  }
  const seen = new Set<string>();
  return rawUsers.map((entry, idx) => {
    const path = `users[${idx}]`;
    const uObj = obj(entry, path);
    const username = r.str(uObj, "username", path).trim();
    if (!USERNAME_RE.test(username)) {
      throw new ConfigError(`${path}.username 仅支持 1-64 位字母、数字、点、下划线或连字符`);
    }
    if (seen.has(username)) {
      throw new ConfigError(`users 中存在重复的用户名 "${username}"`);
    }
    seen.add(username);
    const password = r.str(uObj, "password", path);
    return { username, password };
  });
}

/** 尝试解析非激活别名预设；若仅因引用未设置环境变量而失败则跳过，避免阻断主流程启动。 */
function tryParseNamedProvider(
  provObj: Obj,
  rootImage: unknown,
  r: Reader,
  pathPrefix: string,
): NamedProviderSpec | undefined {
  try {
    const provider = parseProviderSpec(provObj, r, pathPrefix);
    const imgSource = provObj.image ?? rootImage;
    let image: ImageConfig | undefined;
    if (imgSource !== undefined) {
      const imgPath = provObj.image !== undefined ? `${pathPrefix}.image` : "image";
      image = parseImageSpec(obj(imgSource, imgPath), provider, r, imgPath);
    }
    return { provider, ...(image ? { image } : {}) };
  } catch (err) {
    if (err instanceof ConfigError) return undefined;
    throw err;
  }
}

/** 解析并校验 YAML 配置文本，容忍存量配置中的未知顶层键（如历史 psd2live 段）以平滑升级。 */
export function parseConfig(
  text: string,
  file: string,
  env: Env = process.env,
): AppConfig {
  const parsed = Bun.YAML.parse(text);
  const root = obj(parsed, "config");
  const baseDir = dirname(resolve(file));
  const r = new Reader(env, baseDir);
  const server = obj(root.server, "server");
  const logging = obj(root.logging, "logging");
  const rawLevel = r.str(logging, "level", "logging");
  const users = parseUsersSpec(root.users, r);
  let providerName: string | undefined;
  let providerCfg: ProviderConfig | undefined;
  let image: ImageConfig | undefined;
  let namedProviders: Record<string, NamedProviderSpec> | undefined;
  const rawProv = root.provider;
  if (rawProv === undefined) {
    if (root.image !== undefined) {
      const imgRaw = obj(root.image, "image");
      image = parseImageSpec(imgRaw, undefined, r, "image");
    }
    if (root.providers !== undefined) {
      const providers = obj(root.providers, "providers");
      const out: Record<string, NamedProviderSpec> = {};
      for (const k of Object.keys(providers)) {
        const spec = tryParseNamedProvider(obj(providers[k], `providers.${k}`), root.image, r, `providers.${k}`);
        if (spec) out[k] = spec;
      }
      if (Object.keys(out).length > 0) namedProviders = out;
    }
  } else if (typeof rawProv === "string") {
    providerName = r.str(root, "provider", "config");
    const providers = obj(root.providers, "providers");
    const keys = Object.keys(providers);
    for (const k of keys) obj(providers[k], `providers.${k}`);
    if (!Object.hasOwn(providers, providerName)) {
      throw new ConfigError(`provider 指向未知的 providers 别名 "${providerName}"（可选：${keys.join(" | ")}）`);
    }
    const activePath = `providers.${providerName}`;
    const activeEntry = obj(providers[providerName], activePath);
    providerCfg = parseProviderSpec(activeEntry, r, activePath);
    if (activeEntry.image !== undefined && root.image !== undefined) {
      throw new ConfigError("providers 别名内已声明 image 时不能同时声明顶层 image，请统一收敛在各别名内");
    }
    let imgPath = `${activePath}.image`;
    let imgSource = activeEntry.image;
    if (imgSource === undefined && root.image !== undefined) {
      imgPath = "image";
      imgSource = root.image;
    }
    const imgRaw = obj(imgSource, imgPath);
    image = parseImageSpec(imgRaw, providerCfg, r, imgPath);
    namedProviders = { [providerName]: { provider: providerCfg, image } };
    for (const k of keys) {
      if (k === providerName) continue;
      const spec = tryParseNamedProvider(obj(providers[k], `providers.${k}`), root.image, r, `providers.${k}`);
      if (spec) namedProviders[k] = spec;
    }
  } else if (typeof rawProv === "object" && rawProv !== null && !Array.isArray(rawProv)) {
    if (root.providers !== undefined) {
      throw new ConfigError("provider 为内联对象时不能同时声明 providers 映射，请将 provider 改为别名字符串");
    }
    const prov = rawProv as Obj;
    providerCfg = parseProviderSpec(prov, r, "provider");
    const imgRaw = obj(root.image, "image");
    image = parseImageSpec(imgRaw, providerCfg, r, "image");
    namedProviders = { default: { provider: providerCfg, image } };
  } else {
    throw new ConfigError("config.provider 必须是别名字符串或配置对象");
  }
  let mcp: AppConfig["mcp"];
  if (root.mcp !== undefined) {
    const rawMcp = obj(root.mcp, "mcp");
    const token = rawMcp.token === undefined ? undefined : r.str(rawMcp, "token", "mcp");
    const defaultSyncTimeoutMs =
      rawMcp.defaultSyncTimeoutMs === undefined ? undefined : int(rawMcp, "defaultSyncTimeoutMs", "mcp");
    mcp = {
      ...(token !== undefined ? { token } : {}),
      ...(defaultSyncTimeoutMs !== undefined ? { defaultSyncTimeoutMs } : {}),
    };
  }
  let decompose: AppConfig["decompose"];
  if (root.decompose !== undefined) {
    const rawDecompose = obj(root.decompose, "decompose");
    decompose = parseDecomposeSpec(rawDecompose, providerCfg, r);
  }
  let spine: AppConfig["spine"];
  if (root.spine !== undefined) {
    const raw = obj(root.spine, "spine");
    const endpoint = r.str(raw, "endpoint", "spine");
    let url: URL;
    try { url = new URL(endpoint); } catch { throw new ConfigError("spine.endpoint 必须是 HTTP URL"); }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new ConfigError("spine.endpoint 仅接受无内嵌凭据的 HTTP URL");
    const rawVer = r.str(raw, "targetVersion", "spine");
    const targetVersion = oneOf(rawVer, ["4.2"], "spine.targetVersion");
    spine = { endpoint, targetVersion, timeoutMs: int(raw, "timeoutMs", "spine") };
  }
  let compaction: AppConfig["compaction"];
  if (root.compaction !== undefined) {
    const rawComp = obj(root.compaction, "compaction");
    const triggerTokens = int(rawComp, "triggerTokens", "compaction");
    const keepRecentTokens = int(rawComp, "keepRecentTokens", "compaction");
    if (keepRecentTokens >= triggerTokens) {
      throw new ConfigError("compaction.keepRecentTokens 必须小于 compaction.triggerTokens");
    }
    if (providerCfg && triggerTokens >= providerCfg.contextWindow) {
      throw new ConfigError("compaction.triggerTokens 必须小于 provider.contextWindow");
    }
    compaction = { triggerTokens, keepRecentTokens };
  }
  const serverPort = int(server, "port", "server");
  const logLevel = oneOf(rawLevel, ["debug", "info", "warn", "error"], "logging.level");
  return {
    ...(compaction ? { compaction } : {}),
    ...(mcp ? { mcp } : {}),
    ...(decompose ? { decompose } : {}),
    ...(spine ? { spine } : {}),
    ...(providerName !== undefined ? { providerName } : {}),
    ...(providerCfg !== undefined ? { provider: providerCfg } : {}),
    ...(namedProviders ? { providers: namedProviders } : {}),
    users,
    ...(image !== undefined ? { image } : {}),
    server: { host: r.str(server, "host", "server"), port: serverPort },
    logging: { dir: r.path(logging, "dir", "logging"), level: logLevel },
    dataDir: r.path(root, "dataDir", "config"),
  };
}

/**
 * 为桌面端一键零配置冷启动构造默认内存配置：
 * - 不要求预先存在 config.yaml 或配置内置 provider，双编辑器与 /mcp 直接可用；
 * - 显式省略 users 以关闭账号密码登录门禁，仅由本机回环 + X-Desktop-Token 保护边界。
 */
export function createDesktopDefaultConfig(opts: {
  dataDir: string;
  host?: string;
  port?: number;
  logLevel?: LogLevel;
}): AppConfig {
  const dataDir = resolve(opts.dataDir);
  return {
    server: {
      host: opts.host ?? "127.0.0.1",
      port: opts.port ?? DEFAULT_DESKTOP_PORT,
    },
    logging: {
      dir: join(dataDir, "logs"),
      level: opts.logLevel ?? "info",
    },
    dataDir,
  };
}

/** 从磁盘读取配置文件。 */
export async function loadConfig(file: string): Promise<AppConfig> {
  const f = Bun.file(file);
  if (!(await f.exists())) throw new ConfigError(`配置文件不存在: ${file}`);
  return parseConfig(await f.text(), file, process.env);
}
