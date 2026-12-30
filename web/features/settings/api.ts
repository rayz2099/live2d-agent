import type { ModelRef, ProjectSummary } from "../../../src/session/store";
import type { UpstreamModelItem } from "../../../src/settings/models-fetch";
import type { EffectiveSettingsView, UserSettings } from "../../../src/settings/types";
import type { DesktopUpdateResult } from "./desktop-bridge";

export type { ModelRef, UpstreamModelItem, EffectiveSettingsView, UserSettings };

export type AppMode = "desktop" | "server";

export interface HealthInfo {
  model: string | null;
  provider?: string | null;
  version?: string;
  gitHash?: string | null;
  mode?: AppMode;
  runtimeEnvRef?: string;
  mcpUrl?: string;
  lanShare?: boolean;
}

export interface EnvDepStatus {
  available?: boolean;
  installed?: boolean;
  path?: string | null;
  version?: string | null;
  source?: string | null;
  optional?: boolean;
  detail?: string | null;
}

export interface HardwareEncoderStatus {
  available?: boolean;
  encoder?: string | null;
  codec?: string | null;
  label?: string | null;
  hardware?: boolean;
  fallback?: string | null;
  reason?: string | null;
}

export interface DesktopStatusResponse {
  mode: AppMode;
  version: string;
  runtimeEnvRef: string;
  dataDir: string;
  runtimeDir: string;
  logDir?: string;
  mcpUrl: string;
  lanShare: boolean;
  highPerformance: boolean;
  env: {
    bun?: EnvDepStatus;
    ffmpeg?: EnvDepStatus;
    ffprobe?: EnvDepStatus;
    cubismCore?: EnvDepStatus;
    pythonCv?: EnvDepStatus;
    [key: string]: EnvDepStatus | undefined;
  };
  hardwareEncoders: {
    h264?: string | HardwareEncoderStatus | null;
    prores?: string | HardwareEncoderStatus | null;
    vp9?: string | HardwareEncoderStatus | null;
    [key: string]: string | HardwareEncoderStatus | null | undefined;
  };
  sharp: {
    cacheMemoryMb: number;
    concurrency: number;
    cacheItems?: number;
  };
  windowsSandbox?: {
    supported: boolean;
    provisioned: boolean;
    needsAdminHint: boolean;
    message?: string;
  };
}

export type UpdateCheckResponse = DesktopUpdateResult;

export interface LanShareResponse {
  ok?: boolean;
  enabled: boolean;
  restartRequired?: boolean;
  message?: string;
}

async function readJson<T>(res: Response): Promise<T> {
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `请求失败 HTTP ${res.status}`);
  }
  return data;
}

/** 读取服务端健康状态与运行模式（desktop/server、runtimeEnvRef、mcpUrl、lanShare）。 */
export async function fetchHealth(signal?: AbortSignal): Promise<HealthInfo> {
  const res = await fetch("/api/health", { signal });
  return readJson<HealthInfo>(res);
}

/** 读取桌面运行时综合状态：环境依赖、硬件编码器、Sharp 缓存与 Windows 沙箱状态。 */
export async function fetchDesktopStatus(signal?: AbortSignal): Promise<DesktopStatusResponse> {
  const res = await fetch("/api/desktop/status", { signal });
  return readJson<DesktopStatusResponse>(res);
}

/** 通过后端代理向 GitHub Releases 检查最新版本信息。 */
export async function fetchUpdateCheck(signal?: AbortSignal): Promise<UpdateCheckResponse> {
  const res = await fetch("/api/desktop/update-check", { signal });
  return readJson<UpdateCheckResponse>(res);
}

/** 切换局域网共享开关并持久化配置（通常需重启后端生效）。 */
export async function setLanShare(enabled: boolean): Promise<LanShareResponse> {
  const res = await fetch("/api/desktop/lan-share", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ enabled }),
  });
  return readJson<LanShareResponse>(res);
}

/** 读取当前登录用户的完整 Settings 与系统合并视图。 */
export async function fetchSettings(signal?: AbortSignal): Promise<EffectiveSettingsView> {
  const res = await fetch("/api/settings", { signal });
  return readJson<EffectiveSettingsView>(res);
}

/** 持久化保存当前用户的 Settings，并立即返回合并后的有效配置视图。 */
export async function saveSettings(settings: UserSettings): Promise<EffectiveSettingsView> {
  const res = await fetch("/api/settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(settings),
  });
  return readJson<EffectiveSettingsView>(res);
}

/** 通过后端代理向 OpenAI 兼容网关请求可用模型列表，避免浏览器端 CORS 限制。 */
export async function fetchProviderModels(params: {
  providerId?: string;
  baseUrl?: string;
  apiKey?: string;
  headers?: Record<string, string>;
}): Promise<UpstreamModelItem[]> {
  const res = await fetch("/api/settings/providers/models", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
  const data = await readJson<{ models: UpstreamModelItem[] }>(res);
  return data.models;
}

/** 切换指定工程绑定的对话模型（保留对话历史），运行中将返回 409。 */
export async function patchSessionModel(sessionId: string, modelRef: ModelRef | null): Promise<ProjectSummary> {
  const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/model`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ modelRef }),
  });
  return readJson<ProjectSummary>(res);
}
