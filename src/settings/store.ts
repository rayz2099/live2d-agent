import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
  AppConfig,
  ImageConfig,
  ImageProviderApi,
  NamedProviderSpec,
  ProviderApi,
  ProviderConfig,
  Reasoning,
} from "../config";
import type { AcceleratorConfig, DecomposeEngineCategory } from "../decompose/types";
import type { ModelRef } from "../session/store";
import {
  IMAGE_API_DEFAULTS,
  autoDetectDecomposeImageFromProviders,
  isGoogleGeminiHost,
} from "./image-defaults";
import type {
  AvailableModelOption,
  EffectiveAcceleratorView,
  EffectiveDecomposeImageView,
  EffectiveProviderView,
  EffectiveSettingsView,
  EffectiveSpineMcpView,
  ModelSelection,
  UserAgentMcpServer,
  UserProviderEntry,
  UserProviderImageConfig,
  UserProviderOverride,
  UserSettings,
  UserSpineMcpConfig,
} from "./types";

const SAFE_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const PROVIDER_APIS: readonly ProviderApi[] = ["openai-responses", "openai-completions"];
const IMAGE_APIS: readonly ImageProviderApi[] = ["openai-images", "gemini-native", "gemini-interactions"];
const REASONINGS: readonly Reasoning[] = ["minimal", "low", "medium", "high", "xhigh"];

export class SettingsError extends Error {
  constructor(
    message: string,
    public readonly status: number = 400,
  ) {
    super(message);
  }
}

export interface StaleModelMigration {
  reason: "provider_missing" | "model_missing";
  previousRef: ModelRef;
  /** 迁移后生效的新模型引用；若当前无任何可用模型则为 null（进入无模型态）。 */
  nextRef: ModelRef | null;
  /** 面向用户展示的系统提示文案。 */
  notice: string;
}

export interface ResolvedSessionModel {
  provider?: ProviderConfig;
  image?: ImageConfig;
  modelRef?: ModelRef;
  /** 当项目或用户原绑定的 provider/model 已失效并自动切换或降级为无模型态时返回。 */
  migration?: StaleModelMigration;
}

export interface ResolvedUserMcp {
  agentServers: UserAgentMcpServer[];
  decomposeAccelerators: Record<string, AcceleratorConfig>;
  spine?: AppConfig["spine"];
}

function assertSafeId(value: string, label: string): string {
  const trimmed = value.trim();
  if (!SAFE_ID_RE.test(trimmed)) {
    throw new SettingsError(`${label} 仅支持 1-64 位字母、数字、点、下划线或连字符`);
  }
  return trimmed;
}

function assertHttpUrl(value: string, label: string): string {
  const trimmed = value.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SettingsError(`${label} 必须是合法的 HTTP/HTTPS URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SettingsError(`${label} 仅支持 http/https 协议`);
  }
  return trimmed;
}

function normalizeHeaders(raw: unknown, label: string): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new SettingsError(`${label} 必须是键值对象`);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    if (!key) continue;
    if (typeof v !== "string") {
      throw new SettingsError(`${label}.${key} 必须是字符串`);
    }
    out[key] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function oneOf<T extends string>(raw: unknown, allowed: readonly T[], label: string): T {
  if (typeof raw !== "string" || !(allowed as readonly string[]).includes(raw)) {
    throw new SettingsError(`${label} 仅支持 ${allowed.join(" | ")}`);
  }
  return raw as T;
}

function positiveInt(raw: unknown, label: string): number {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw <= 0) {
    throw new SettingsError(`${label} 必须是正整数`);
  }
  return raw;
}

function reqNonEmptyStr(raw: unknown, label: string): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new SettingsError(`${label} 必须是非空字符串`);
  }
  return raw.trim();
}

function validateModelSelection(raw: unknown, path: string): ModelSelection {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new SettingsError(`${path} 必须是对象`);
  }
  const m = raw as Record<string, unknown>;
  const id = reqNonEmptyStr(m.id, `${path}.id`);
  const name = typeof m.name === "string" && m.name.trim() ? m.name.trim() : undefined;
  const api = m.api !== undefined ? oneOf(m.api, PROVIDER_APIS, `${path}.api`) : undefined;
  const reasoning = m.reasoning !== undefined ? oneOf(m.reasoning, REASONINGS, `${path}.reasoning`) : undefined;
  const contextWindow = m.contextWindow !== undefined ? positiveInt(m.contextWindow, `${path}.contextWindow`) : undefined;
  const maxTokens = m.maxTokens !== undefined ? positiveInt(m.maxTokens, `${path}.maxTokens`) : undefined;
  return {
    id,
    ...(name !== undefined ? { name } : {}),
    ...(api !== undefined ? { api } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
  };
}

function validateImageConfig(raw: unknown, path: string): UserProviderImageConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new SettingsError(`${path} 必须是对象`);
  }
  const obj = raw as Record<string, unknown>;
  const api = oneOf(obj.api ?? "openai-images", IMAGE_APIS, `${path}.api`);
  const model = reqNonEmptyStr(obj.model, `${path}.model`);
  const baseUrl =
    typeof obj.baseUrl === "string" && obj.baseUrl.trim() ? assertHttpUrl(obj.baseUrl, `${path}.baseUrl`) : undefined;
  const apiKey = typeof obj.apiKey === "string" && obj.apiKey.trim() ? obj.apiKey.trim() : undefined;
  const apiRevision =
    typeof obj.apiRevision === "string" && obj.apiRevision.trim() ? obj.apiRevision.trim() : undefined;
  const headers = normalizeHeaders(obj.headers, `${path}.headers`);
  return {
    api,
    model,
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(apiRevision !== undefined ? { apiRevision } : {}),
    ...(headers !== undefined ? { headers } : {}),
  };
}

function validateUserProvider(
  idKey: string,
  raw: unknown,
  systemBase?: UserProviderEntry,
): UserProviderEntry | UserProviderOverride {
  const id = assertSafeId(idKey, "provider.id");
  const path = `providers.${id}`;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new SettingsError(`${path} 必须是对象`);
  }
  const p = raw as Record<string, unknown>;
  if (!Array.isArray(p.models)) {
    throw new SettingsError(`${path}.models 必须是数组`);
  }
  const seenModels = new Set<string>();
  const models: ModelSelection[] = [];
  for (let i = 0; i < p.models.length; i++) {
    const sel = validateModelSelection(p.models[i], `${path}.models[${i}]`);
    if (seenModels.has(sel.id)) {
      throw new SettingsError(`${path}.models 存在重复模型 ID: ${sel.id}`);
    }
    seenModels.add(sel.id);
    models.push(sel);
  }
  const label = typeof p.label === "string" && p.label.trim() ? p.label.trim() : undefined;
  const headers = normalizeHeaders(p.headers, `${path}.headers`);
  const image = validateImageConfig(p.image, `${path}.image`);

  // 覆盖系统预设时允许省略连接地址与密钥字段，运行态合并时继承系统基底且避免磁盘落明文密钥。
  if (systemBase) {
    const api = p.api !== undefined ? oneOf(p.api, PROVIDER_APIS, `${path}.api`) : undefined;
    const baseUrl =
      p.baseUrl !== undefined ? assertHttpUrl(reqNonEmptyStr(p.baseUrl, `${path}.baseUrl`), `${path}.baseUrl`) : undefined;
    const apiKey = p.apiKey !== undefined ? reqNonEmptyStr(p.apiKey, `${path}.apiKey`) : undefined;
    const reasoning = p.reasoning !== undefined ? oneOf(p.reasoning, REASONINGS, `${path}.reasoning`) : undefined;
    const contextWindow = p.contextWindow !== undefined ? positiveInt(p.contextWindow, `${path}.contextWindow`) : undefined;
    const maxTokens = p.maxTokens !== undefined ? positiveInt(p.maxTokens, `${path}.maxTokens`) : undefined;
    return {
      id,
      ...(label !== undefined ? { label } : {}),
      ...(api !== undefined ? { api } : {}),
      ...(baseUrl !== undefined ? { baseUrl } : {}),
      ...(apiKey !== undefined ? { apiKey } : {}),
      ...(headers !== undefined ? { headers } : {}),
      ...(reasoning !== undefined ? { reasoning } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      models,
      ...(image !== undefined ? { image } : {}),
    };
  }

  const api = oneOf(p.api, PROVIDER_APIS, `${path}.api`);
  const baseUrl = assertHttpUrl(reqNonEmptyStr(p.baseUrl, `${path}.baseUrl`), `${path}.baseUrl`);
  const apiKey = reqNonEmptyStr(p.apiKey, `${path}.apiKey`);
  const reasoning = oneOf(p.reasoning ?? "medium", REASONINGS, `${path}.reasoning`);
  const contextWindow = positiveInt(p.contextWindow, `${path}.contextWindow`);
  const maxTokens = positiveInt(p.maxTokens, `${path}.maxTokens`);
  return {
    id,
    ...(label !== undefined ? { label } : {}),
    api,
    baseUrl,
    apiKey,
    ...(headers !== undefined ? { headers } : {}),
    reasoning,
    contextWindow,
    maxTokens,
    models,
    ...(image !== undefined ? { image } : {}),
  };
}

function validateAgentMcpServer(raw: unknown, idx: number): UserAgentMcpServer {
  const path = `mcp.agentServers[${idx}]`;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new SettingsError(`${path} 必须是对象`);
  }
  const s = raw as Record<string, unknown>;
  const id = assertSafeId(reqNonEmptyStr(s.id ?? s.name, `${path}.id`), `${path}.id`);
  const name = reqNonEmptyStr(s.name ?? id, `${path}.name`);
  if (name === "psd2live") {
    throw new SettingsError(`${path}.name 不能与内置引擎 psd2live 重名`);
  }
  const enabled = typeof s.enabled === "boolean" ? s.enabled : true;
  const url = assertHttpUrl(reqNonEmptyStr(s.url, `${path}.url`), `${path}.url`);
  const headers = normalizeHeaders(s.headers, `${path}.headers`);
  const timeoutSec = s.timeoutSec !== undefined ? positiveInt(s.timeoutSec, `${path}.timeoutSec`) : undefined;
  const description = typeof s.description === "string" && s.description.trim() ? s.description.trim() : undefined;
  return {
    id,
    name,
    enabled,
    url,
    ...(headers !== undefined ? { headers } : {}),
    ...(timeoutSec !== undefined ? { timeoutSec } : {}),
    ...(description !== undefined ? { description } : {}),
  };
}

function validateDecomposeAccelerators(raw: unknown): Record<string, AcceleratorConfig> | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new SettingsError("mcp.decomposeAccelerators 必须是对象");
  }
  const out: Record<string, AcceleratorConfig> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const name = assertSafeId(k, "mcp.decomposeAccelerators key");
    const path = `mcp.decomposeAccelerators.${name}`;
    if (!v || typeof v !== "object" || Array.isArray(v)) {
      throw new SettingsError(`${path} 必须是对象`);
    }
    const obj = v as Record<string, unknown>;
    const url = assertHttpUrl(reqNonEmptyStr(obj.url, `${path}.url`), `${path}.url`);
    const toolName = typeof obj.toolName === "string" && obj.toolName.trim() ? obj.toolName.trim() : undefined;
    const engine = typeof obj.engine === "string" && obj.engine.trim() ? obj.engine.trim() : undefined;
    const category =
      obj.category !== undefined
        ? oneOf(
            obj.category,
            ["macro_layered", "anatomy_slots", "segment_cutout", "inpaint_peel"] as const satisfies readonly DecomposeEngineCategory[],
            `${path}.category`,
          )
        : undefined;
    const headers = normalizeHeaders(obj.headers, `${path}.headers`);
    const timeoutMs = obj.timeoutMs !== undefined ? positiveInt(obj.timeoutMs, `${path}.timeoutMs`) : undefined;
    out[name] = {
      name,
      transport: "mcp-http",
      url,
      ...(toolName !== undefined ? { toolName } : {}),
      ...(engine !== undefined ? { engine } : {}),
      ...(category !== undefined ? { category } : {}),
      ...(headers !== undefined ? { headers } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    };
  }
  return out;
}

function validateSpineMcp(raw: unknown): UserSpineMcpConfig | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new SettingsError("mcp.spine 必须是对象或 null");
  }
  const obj = raw as Record<string, unknown>;
  const enabled = typeof obj.enabled === "boolean" ? obj.enabled : true;
  const endpoint = assertHttpUrl(reqNonEmptyStr(obj.endpoint, "mcp.spine.endpoint"), "mcp.spine.endpoint");
  const rawVer = obj.targetVersion ?? "4.2";
  if (rawVer !== "4.2") {
    throw new SettingsError("mcp.spine.targetVersion 仅支持 4.2");
  }
  const timeoutMs = positiveInt(obj.timeoutMs ?? 15000, "mcp.spine.timeoutMs");
  return { enabled, endpoint, targetVersion: "4.2", timeoutMs };
}

function emptyUserSettings(): UserSettings {
  return {
    providers: {},
    mcp: { agentServers: [] },
  };
}

function specToUserProvider(id: string, spec: NamedProviderSpec): UserProviderEntry {
  return {
    id,
    label: id,
    api: spec.provider.api,
    baseUrl: spec.provider.baseUrl,
    apiKey: spec.provider.apiKey,
    ...(Object.keys(spec.provider.headers).length > 0 ? { headers: { ...spec.provider.headers } } : {}),
    reasoning: spec.provider.reasoning,
    contextWindow: spec.provider.contextWindow,
    maxTokens: spec.provider.maxTokens,
    models: [{ id: spec.provider.model, name: spec.provider.model }],
    ...(spec.image
      ? {
          image: {
            api: spec.image.api,
            model: spec.image.model,
            baseUrl: spec.image.baseUrl,
            apiKey: spec.image.apiKey,
            ...(Object.keys(spec.image.headers).length > 0 ? { headers: { ...spec.image.headers } } : {}),
          },
        }
      : {}),
  };
}

/**
 * 用户级 Settings 仓储：
 * - 将系统 config.yaml 中的 providers / decompose / spine 作为基底预设；
 * - 用户在 UI 修改的配置单独持久化到 data/users/<username>/settings.yaml，用户之间完全隔离。
 */
export class SettingsStore {
  constructor(
    private readonly dataDir: string,
    private readonly cfg: AppConfig,
  ) {}

  private settingsPath(username: string): string {
    const safeUser = assertSafeId(username, "username");
    return join(this.dataDir, "users", safeUser, "settings.yaml");
  }

  /** 获取系统预设 Provider 映射（兼容别名模式与内联模式）。 */
  private systemProviders(): Record<string, UserProviderEntry> {
    const out: Record<string, UserProviderEntry> = {};
    if (this.cfg.providers) {
      for (const [id, spec] of Object.entries(this.cfg.providers)) {
        out[id] = specToUserProvider(id, spec);
      }
      return out;
    }
    if (this.cfg.provider) {
      const id = this.cfg.providerName ?? "default";
      out[id] = specToUserProvider(id, { provider: this.cfg.provider, image: this.cfg.image });
    }
    return out;
  }

  async readUserSettings(username: string): Promise<UserSettings> {
    const filePath = this.settingsPath(username);
    const file = Bun.file(filePath);
    if (!(await file.exists())) {
      return emptyUserSettings();
    }
    const text = await file.text();
    if (!text.trim()) return emptyUserSettings();
    const parsed = Bun.YAML.parse(text) as Partial<UserSettings> | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new SettingsError("用户配置文件格式损坏", 500);
    }
    return {
      ...(parsed.defaultModel ? { defaultModel: parsed.defaultModel } : {}),
      ...(parsed.decomposeImage !== undefined ? { decomposeImage: parsed.decomposeImage } : {}),
      providers: parsed.providers && typeof parsed.providers === "object" ? parsed.providers : {},
      mcp: {
        agentServers: Array.isArray(parsed.mcp?.agentServers) ? parsed.mcp.agentServers : [],
        ...(parsed.mcp?.decomposeAccelerators ? { decomposeAccelerators: parsed.mcp.decomposeAccelerators } : {}),
        ...(parsed.mcp?.spine !== undefined ? { spine: parsed.mcp.spine } : {}),
      },
    };
  }

  /** 校验并保存当前用户的 settings.yaml，写盘采用临时文件原子替换。 */
  async saveUserSettings(username: string, raw: unknown): Promise<EffectiveSettingsView> {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new SettingsError("设置请求体必须是 JSON 对象");
    }
    const input = raw as Record<string, unknown>;
    const providersRaw = input.providers ?? {};
    if (!providersRaw || typeof providersRaw !== "object" || Array.isArray(providersRaw)) {
      throw new SettingsError("providers 必须是对象");
    }
    const sysProviders = this.systemProviders();
    const providers: Record<string, UserProviderEntry | UserProviderOverride> = {};
    for (const [k, v] of Object.entries(providersRaw as Record<string, unknown>)) {
      const entry = validateUserProvider(k, v, sysProviders[k]);
      providers[entry.id] = entry;
    }

    const mcpRaw = (input.mcp ?? {}) as Record<string, unknown>;
    if (!mcpRaw || typeof mcpRaw !== "object" || Array.isArray(mcpRaw)) {
      throw new SettingsError("mcp 必须是对象");
    }
    const rawServers = mcpRaw.agentServers ?? [];
    if (!Array.isArray(rawServers)) {
      throw new SettingsError("mcp.agentServers 必须是数组");
    }
    const seenServerNames = new Set<string>();
    const agentServers: UserAgentMcpServer[] = [];
    for (let i = 0; i < rawServers.length; i++) {
      const srv = validateAgentMcpServer(rawServers[i], i);
      if (seenServerNames.has(srv.name)) {
        throw new SettingsError(`mcp.agentServers 存在重复服务名: ${srv.name}`);
      }
      seenServerNames.add(srv.name);
      agentServers.push(srv);
    }
    const decomposeAccelerators = validateDecomposeAccelerators(mcpRaw.decomposeAccelerators);
    const spine = validateSpineMcp(mcpRaw.spine);

    let defaultModel: ModelRef | undefined;
    if (input.defaultModel !== undefined && input.defaultModel !== null) {
      const dm = input.defaultModel as Record<string, unknown>;
      if (!dm || typeof dm !== "object" || Array.isArray(dm)) {
        throw new SettingsError("defaultModel 必须是 { providerId, modelId } 对象");
      }
      defaultModel = {
        providerId: assertSafeId(reqNonEmptyStr(dm.providerId, "defaultModel.providerId"), "defaultModel.providerId"),
        modelId: reqNonEmptyStr(dm.modelId, "defaultModel.modelId"),
      };
    }

    let decomposeImage: UserProviderImageConfig | null | undefined;
    if (input.decomposeImage === null) {
      decomposeImage = null;
    } else if (input.decomposeImage !== undefined) {
      decomposeImage = validateImageConfig(input.decomposeImage, "decomposeImage");
    }

    const nextSettings: UserSettings = {
      ...(defaultModel ? { defaultModel } : {}),
      ...(decomposeImage !== undefined ? { decomposeImage } : {}),
      providers,
      mcp: {
        agentServers,
        ...(decomposeAccelerators !== undefined ? { decomposeAccelerators } : {}),
        ...(spine !== undefined ? { spine } : {}),
      },
    };

    // 若设置了 defaultModel，先在合并视图中校验该模型确实存在，防止保存悬空默认模型。
    const mergedProviders = this.mergeProviders(nextSettings);
    if (defaultModel) {
      const targetProv = mergedProviders[defaultModel.providerId];
      if (!targetProv || !targetProv.models.some((m) => m.id === defaultModel!.modelId)) {
        throw new SettingsError(`默认模型 ${defaultModel.providerId}/${defaultModel.modelId} 不在已选模型列表中`);
      }
    }

    const filePath = this.settingsPath(username);
    await mkdir(dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, Bun.YAML.stringify(nextSettings, null, 2), "utf8");
    await rename(tmp, filePath);
    return this.getEffective(username);
  }

  private mergeProviders(user: UserSettings): Record<string, EffectiveProviderView> {
    const sys = this.systemProviders();
    const merged: Record<string, EffectiveProviderView> = {};
    for (const [id, entry] of Object.entries(sys)) {
      merged[id] = { ...entry, source: "system" };
    }
    for (const [id, entry] of Object.entries(user.providers)) {
      const base = Object.hasOwn(sys, id) ? sys[id] : undefined;
      if (base) {
        const nextBaseUrl = entry.baseUrl ?? base.baseUrl;
        const nextApiKey = entry.apiKey ?? base.apiKey;
        const nextHeaders = entry.headers ?? base.headers;
        // 仅当系统 image 原先继承自系统 provider 时，随覆盖后的连接参数同步漂移，保留显式独立网关配置。
        const resolvedImage =
          entry.image !== undefined
            ? entry.image
            : base.image !== undefined
              ? {
                  ...base.image,
                  baseUrl: base.image.baseUrl === base.baseUrl ? nextBaseUrl : base.image.baseUrl,
                  apiKey: base.image.apiKey === base.apiKey ? nextApiKey : base.image.apiKey,
                  ...(base.image.headers === undefined || JSON.stringify(base.image.headers) === JSON.stringify(base.headers ?? {})
                    ? nextHeaders !== undefined
                      ? { headers: nextHeaders }
                      : {}
                    : { headers: base.image.headers }),
                }
              : undefined;
        // 仅用非 undefined 字段覆盖系统预设，使无密钥部分覆盖能完整继承网关地址、密钥、headers 与生图配置。
        merged[id] = {
          id,
          label: entry.label ?? base.label,
          api: entry.api ?? base.api,
          baseUrl: nextBaseUrl,
          apiKey: nextApiKey,
          ...(nextHeaders !== undefined ? { headers: nextHeaders } : {}),
          reasoning: entry.reasoning ?? base.reasoning,
          contextWindow: entry.contextWindow ?? base.contextWindow,
          maxTokens: entry.maxTokens ?? base.maxTokens,
          models: entry.models,
          ...(resolvedImage !== undefined ? { image: resolvedImage } : {}),
          source: "override",
        };
      } else {
        merged[id] = { ...(entry as UserProviderEntry), source: "custom" };
      }
    }
    return merged;
  }

  /** 返回当前用户与系统预设合并后的完整 Settings 视图。 */
  async getEffective(username: string): Promise<EffectiveSettingsView> {
    const settings = await this.readUserSettings(username);
    const providers = this.mergeProviders(settings);
    const availableModels: AvailableModelOption[] = [];
    for (const prov of Object.values(providers)) {
      const providerLabel = prov.label || prov.id;
      for (const m of prov.models) {
        availableModels.push({
          providerId: prov.id,
          providerLabel,
          modelId: m.id,
          modelName: m.name || m.id,
          api: m.api ?? prov.api,
          reasoning: m.reasoning ?? prov.reasoning,
          contextWindow: m.contextWindow ?? prov.contextWindow,
          maxTokens: m.maxTokens ?? prov.maxTokens,
          source: prov.source,
        });
      }
    }

    const isRefValid = (ref: ModelRef | undefined): ref is ModelRef => {
      if (!ref) return false;
      const prov = providers[ref.providerId];
      return Boolean(prov && prov.models.some((m) => m.id === ref.modelId));
    };

    // 若用户历史保存的 defaultModel 指向已删除的 provider 或已取消勾选的模型，自动回退到当前可用默认项。
    let defaultModel = isRefValid(settings.defaultModel) ? settings.defaultModel : undefined;
    if (!defaultModel && this.cfg.provider) {
      const sysId = this.cfg.providerName ?? "default";
      const sysProv = providers[sysId];
      if (sysProv?.models.some((m) => m.id === this.cfg.provider!.model)) {
        defaultModel = { providerId: sysId, modelId: this.cfg.provider.model };
      } else if (availableModels.length > 0) {
        defaultModel = { providerId: availableModels[0]!.providerId, modelId: availableModels[0]!.modelId };
      }
    } else if (!defaultModel && availableModels.length > 0) {
      defaultModel = { providerId: availableModels[0]!.providerId, modelId: availableModels[0]!.modelId };
    }

    const decomposeAccelerators: Record<string, EffectiveAcceleratorView> = {};
    const sysAcc = this.cfg.decompose?.accelerators ?? {};
    for (const [id, acc] of Object.entries(sysAcc)) {
      decomposeAccelerators[id] = { ...acc, source: "system" };
    }
    for (const [id, acc] of Object.entries(settings.mcp.decomposeAccelerators ?? {})) {
      decomposeAccelerators[id] = {
        ...acc,
        source: Object.hasOwn(sysAcc, id) ? "override" : "custom",
      };
    }

    let spine: EffectiveSpineMcpView | null = null;
    if (settings.mcp.spine === null) {
      spine = null;
    } else if (settings.mcp.spine !== undefined) {
      spine = {
        ...settings.mcp.spine,
        source: this.cfg.spine ? "override" : "custom",
      };
    } else if (this.cfg.spine) {
      spine = {
        enabled: true,
        endpoint: this.cfg.spine.endpoint,
        targetVersion: this.cfg.spine.targetVersion,
        timeoutMs: this.cfg.spine.timeoutMs,
        source: "system",
      };
    }

    const decomposeImage = this.buildDecomposeImageView(settings, providers, defaultModel);

    return {
      settings,
      effective: {
        ...(defaultModel ? { defaultModel } : {}),
        ...(decomposeImage ? { decomposeImage } : {}),
        providers,
        availableModels,
        mcp: {
          agentServers: settings.mcp.agentServers,
          decomposeAccelerators,
          spine,
        },
      },
    };
  }

  /** 返回脱敏的拆图专用生图模型视图（严禁向前端回传 apiKey 明文）。 */
  private buildDecomposeImageView(
    settings: UserSettings,
    providers: Record<string, EffectiveProviderView>,
    defaultModel?: ModelRef,
  ): EffectiveDecomposeImageView | undefined {
    if (settings.decomposeImage === null) return undefined;
    if (settings.decomposeImage) {
      return {
        api: settings.decomposeImage.api,
        model: settings.decomposeImage.model,
        ...(settings.decomposeImage.baseUrl ? { baseUrl: settings.decomposeImage.baseUrl } : {}),
        ...(settings.decomposeImage.apiRevision ? { apiRevision: settings.decomposeImage.apiRevision } : {}),
        source: "custom",
        hasApiKey: Boolean(settings.decomposeImage.apiKey),
      };
    }
    if (this.cfg.decompose?.image) {
      const sysImg = this.cfg.decompose.image;
      return {
        api: sysImg.api,
        model: sysImg.model,
        baseUrl: sysImg.baseUrl,
        ...(sysImg.apiRevision ? { apiRevision: sysImg.apiRevision } : {}),
        source: "system",
        hasApiKey: Boolean(sysImg.apiKey),
      };
    }
    const activeProv = defaultModel ? providers[defaultModel.providerId] : undefined;
    if (activeProv?.image) {
      return {
        api: activeProv.image.api,
        model: activeProv.image.model,
        ...(activeProv.image.baseUrl ? { baseUrl: activeProv.image.baseUrl } : {}),
        ...(activeProv.image.apiRevision ? { apiRevision: activeProv.image.apiRevision } : {}),
        source: "provider",
        hasApiKey: Boolean(activeProv.image.apiKey ?? activeProv.apiKey),
      };
    }
    if (this.cfg.image) {
      return {
        api: this.cfg.image.api,
        model: this.cfg.image.model,
        baseUrl: this.cfg.image.baseUrl,
        source: "provider",
        hasApiKey: Boolean(this.cfg.image.apiKey),
      };
    }
    const detected = autoDetectDecomposeImageFromProviders(providers, defaultModel?.providerId);
    if (!detected) return undefined;
    return {
      api: detected.image.api,
      model: detected.image.model,
      baseUrl: detected.image.baseUrl,
      ...(detected.image.apiRevision ? { apiRevision: detected.image.apiRevision } : {}),
      source: "auto-provider",
      hasApiKey: true,
      detectedFromProviderId: detected.providerId,
      detectedFromProviderLabel: detected.providerLabel,
    };
  }

  /**
   * 为 Gemini 原生拆图协议查找可继承 API Key 的提供方：
   * 桌面端无 config.yaml 时，用户通常仅在「模型与 Key」配置了 Gemini 对话网关，
   * 优先匹配 `id === "gemini"`，其次匹配 Google 官方域名，避免误借 OpenAI 等异构密钥。
   */
  private findGeminiProvider(
    settings: UserSettings,
    activeProvider?: ProviderConfig,
  ): { apiKey: string } | undefined {
    const merged = this.mergeProviders(settings);
    if (merged.gemini?.apiKey) return { apiKey: merged.gemini.apiKey };
    for (const prov of Object.values(merged)) {
      if (prov.apiKey && isGoogleGeminiHost(prov.baseUrl)) {
        return { apiKey: prov.apiKey };
      }
    }
    if (activeProvider?.apiKey && isGoogleGeminiHost(activeProvider.baseUrl)) {
      return { apiKey: activeProvider.apiKey };
    }
    return undefined;
  }

  /**
   * 解析拆图专用生图配置：user.decomposeImage -> cfg.decompose.image -> providerImage -> cfg.image。
   * 当用户填写了 decomposeImage 但留空 apiKey/baseUrl 时，按所选协议继承对应网关密钥与端点，
   * 避免将 OpenAI 兼容 `/openai` 后缀误传给 Gemini 原生接口，缺项时仍显式报错不静默降级。
   */
  async resolveDecomposeImageForUser(
    username: string,
    providerImage?: ImageConfig,
    activeProvider?: ProviderConfig,
  ): Promise<{ image?: ImageConfig; source?: string }> {
    const settings = await this.readUserSettings(username);
    if (settings.decomposeImage === null) return {};
    if (settings.decomposeImage) {
      const d = settings.decomposeImage;
      const base = this.cfg.decompose?.image ?? providerImage ?? this.cfg.image;
      const isGeminiApi = d.api === "gemini-interactions" || d.api === "gemini-native";
      const sameProtoBase =
        base &&
        (isGeminiApi
          ? base.api === "gemini-interactions" || base.api === "gemini-native"
          : base.api === "openai-images")
          ? base
          : undefined;

      let baseUrl: string | undefined;
      let apiKey: string | undefined;
      let inheritedHeaders: Record<string, string> = {};

      if (isGeminiApi) {
        const geminiProv = this.findGeminiProvider(settings, activeProvider);
        // Gemini 原生端点不可继承 OpenAI 兼容网关的 `/openai` 路径，默认使用协议官方端点。
        baseUrl = d.baseUrl ?? sameProtoBase?.baseUrl ?? IMAGE_API_DEFAULTS[d.api].baseUrl;
        apiKey = d.apiKey ?? sameProtoBase?.apiKey ?? geminiProv?.apiKey;
        if (sameProtoBase) inheritedHeaders = { ...sameProtoBase.headers };
      } else {
        baseUrl = d.baseUrl ?? sameProtoBase?.baseUrl ?? activeProvider?.baseUrl ?? base?.baseUrl;
        apiKey = d.apiKey ?? sameProtoBase?.apiKey ?? activeProvider?.apiKey ?? base?.apiKey;
        if (sameProtoBase) {
          inheritedHeaders = { ...sameProtoBase.headers };
        } else if (activeProvider?.headers) {
          inheritedHeaders = { ...activeProvider.headers };
        }
      }

      if (!baseUrl || !apiKey) {
        throw new SettingsError("拆图专用生图模型缺少 baseUrl 或 apiKey（且无可继承的默认生图配置）", 400);
      }
      return {
        image: {
          api: d.api,
          model: d.model,
          baseUrl,
          apiKey,
          ...(d.apiRevision ? { apiRevision: d.apiRevision } : {}),
          headers: d.headers ? { ...d.headers } : inheritedHeaders,
        },
        source: "user-decompose",
      };
    }
    if (this.cfg.decompose?.image) {
      return { image: this.cfg.decompose.image, source: "system-decompose" };
    }
    if (providerImage) {
      return { image: providerImage, source: "provider" };
    }
    if (this.cfg.image) {
      return { image: this.cfg.image, source: "system" };
    }
    if (settings.decomposeImage === undefined) {
      const merged = this.mergeProviders(settings);
      const preferredId = activeProvider
        ? Object.values(merged).find(
            (p) => p.baseUrl === activeProvider.baseUrl && p.apiKey === activeProvider.apiKey,
          )?.id ?? settings.defaultModel?.providerId
        : settings.defaultModel?.providerId;
      const detected = autoDetectDecomposeImageFromProviders(merged, preferredId);
      if (detected) return { image: detected.image, source: "auto-provider" };
    }
    return {};
  }

  /** 校验模型引用在用户合并配置中确实存在。 */
  async assertModelAvailable(username: string, modelRef: ModelRef): Promise<AvailableModelOption> {
    const view = await this.getEffective(username);
    const match = view.effective.availableModels.find(
      (m) => m.providerId === modelRef.providerId && m.modelId === modelRef.modelId,
    );
    if (!match) {
      throw new SettingsError(`模型不可用或未在 Settings 中勾选: ${modelRef.providerId}/${modelRef.modelId}`, 400);
    }
    return match;
  }

  /**
   * 为指定用户和项目解析运行时对话模型与生图配置：
   * 优先级为 项目绑定 modelRef -> 用户 defaultModel -> 系统默认 config.yaml。
   * 当旧项目或用户设置绑定的 provider/model 已不存在时，不阻断项目启动：
   * 存在可用默认模型则自动切换并附带 migration 提示；若当前无任何可用模型，则返回无模型态。
   */
  async resolveProviderForSession(username: string, modelRef?: ModelRef): Promise<ResolvedSessionModel> {
    const view = await this.getEffective(username);

    const buildFromRef = (
      ref: ModelRef,
      migration?: StaleModelMigration,
    ): ResolvedSessionModel | null => {
      const prov = view.effective.providers[ref.providerId];
      if (!prov) return null;
      const sel = prov.models.find((m) => m.id === ref.modelId);
      if (!sel) return null;
      const provider: ProviderConfig = {
        api: sel.api ?? prov.api,
        baseUrl: prov.baseUrl,
        apiKey: prov.apiKey,
        model: sel.id,
        reasoning: ref.reasoning ?? sel.reasoning ?? prov.reasoning,
        contextWindow: sel.contextWindow ?? prov.contextWindow,
        maxTokens: sel.maxTokens ?? prov.maxTokens,
        headers: { ...(prov.headers ?? {}) },
      };

      let image: ImageConfig | undefined = this.cfg.image;
      if (prov.image) {
        image = {
          api: prov.image.api,
          model: prov.image.model,
          baseUrl: prov.image.baseUrl ?? prov.baseUrl,
          apiKey: prov.image.apiKey ?? prov.apiKey,
          headers: prov.image.headers ? { ...prov.image.headers } : { ...(prov.headers ?? {}) },
        };
      }

      return {
        provider,
        image,
        modelRef: {
          providerId: ref.providerId,
          modelId: sel.id,
          ...(ref.reasoning !== undefined ? { reasoning: ref.reasoning } : {}),
        },
        ...(migration ? { migration } : {}),
      };
    };

    const buildMigration = (staleRef: ModelRef, nextRef: ModelRef | null): StaleModelMigration => {
      const provExists = Boolean(view.effective.providers[staleRef.providerId]);
      const reason: StaleModelMigration["reason"] = provExists ? "model_missing" : "provider_missing";
      const missingLabel = provExists
        ? `原绑定模型 "${staleRef.providerId}/${staleRef.modelId}" 已不可用`
        : `原模型提供方 "${staleRef.providerId}" 已不存在`;
      const notice = nextRef
        ? `${missingLabel}，已切换为当前默认模型 "${nextRef.providerId}/${nextRef.modelId}"`
        : `${missingLabel}，且当前未配置可用模型；已进入无模型编辑模式，请先在设置中配置模型后再发起对话`;
      return {
        reason,
        previousRef: staleRef,
        nextRef,
        notice,
      };
    };

    if (modelRef) {
      const direct = buildFromRef(modelRef);
      if (direct) return direct;
      const defaultRef = view.effective.defaultModel;
      if (defaultRef) {
        const nextRef: ModelRef = { providerId: defaultRef.providerId, modelId: defaultRef.modelId };
        const switched = buildFromRef(nextRef, buildMigration(modelRef, nextRef));
        if (switched) return switched;
      }
      return {
        provider: undefined,
        image: this.cfg.image,
        migration: buildMigration(modelRef, null),
      };
    }

    const effectiveDefault = view.effective.defaultModel;
    const rawUserDefault = view.settings.defaultModel;
    const userDefaultStale =
      rawUserDefault !== undefined &&
      (!effectiveDefault ||
        rawUserDefault.providerId !== effectiveDefault.providerId ||
        rawUserDefault.modelId !== effectiveDefault.modelId);

    if (!effectiveDefault) {
      return {
        provider: userDefaultStale ? undefined : this.cfg.provider,
        image: this.cfg.image,
        ...(userDefaultStale ? { migration: buildMigration(rawUserDefault, null) } : {}),
      };
    }

    const migration = userDefaultStale
      ? buildMigration(rawUserDefault, {
          providerId: effectiveDefault.providerId,
          modelId: effectiveDefault.modelId,
        })
      : undefined;
    const resolved = buildFromRef(effectiveDefault, migration);
    if (resolved) return resolved;

    return {
      provider: this.cfg.provider,
      image: this.cfg.image,
      ...(migration ? { migration } : {}),
    };
  }

  /** 解析指定用户生效的自定义 Agent MCP 服务、拆图加速器与远端 Spine MCP 配置。 */
  async resolveMcpForUser(username: string): Promise<ResolvedUserMcp> {
    const view = await this.getEffective(username);
    const decomposeAccelerators: Record<string, AcceleratorConfig> = {};
    for (const [id, acc] of Object.entries(view.effective.mcp.decomposeAccelerators)) {
      const { source: _source, ...plain } = acc;
      decomposeAccelerators[id] = plain;
    }
    const spineView = view.effective.mcp.spine;
    const spine =
      spineView && spineView.enabled
        ? {
            endpoint: spineView.endpoint,
            targetVersion: spineView.targetVersion,
            timeoutMs: spineView.timeoutMs,
          }
        : undefined;
    return {
      agentServers: view.effective.mcp.agentServers.filter((s) => s.enabled),
      decomposeAccelerators,
      spine,
    };
  }
}
