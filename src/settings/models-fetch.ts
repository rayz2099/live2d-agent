export interface UpstreamModelItem {
  id: string;
  ownedBy?: string;
  created?: number;
}

export class ModelsFetchError extends Error {
  constructor(
    message: string,
    public readonly status: number = 400,
  ) {
    super(message);
  }
}

/**
 * 代理向 OpenAI 兼容网关的 `/models` 端点拉取可用模型列表，
 * 避免浏览器端因 CORS 或内网网关地址无法直接请求上游服务。
 */
export async function fetchOpenAiModels(params: {
  baseUrl: string;
  apiKey?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
}): Promise<UpstreamModelItem[]> {
  const rawBase = params.baseUrl.trim();
  if (!rawBase) {
    throw new ModelsFetchError("请先填写 Provider 的 Base URL", 400);
  }
  let parsedBase: URL;
  try {
    parsedBase = new URL(rawBase);
  } catch {
    throw new ModelsFetchError("Base URL 必须是合法的 HTTP/HTTPS 地址", 400);
  }
  if (parsedBase.protocol !== "http:" && parsedBase.protocol !== "https:") {
    throw new ModelsFetchError("Base URL 仅支持 http/https 协议", 400);
  }

  const endpoint = `${rawBase.replace(/\/+$/, "")}/models`;
  const reqHeaders: Record<string, string> = {
    Accept: "application/json",
    ...(params.headers ?? {}),
  };
  const hasAuthHeader = Object.keys(reqHeaders).some((k) => k.toLowerCase() === "authorization");
  if (!hasAuthHeader && params.apiKey && params.apiKey.trim()) {
    reqHeaders.Authorization = `Bearer ${params.apiKey.trim()}`;
  }

  let res: Response;
  try {
    res = await fetch(endpoint, {
      method: "GET",
      headers: reqHeaders,
      signal: AbortSignal.timeout(params.timeoutMs ?? 15_000),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ModelsFetchError(`请求上游 /models 失败: ${msg}`, 502);
  }

  const text = await res.text();
  if (!res.ok) {
    const snippet = text.replace(/\s+/g, " ").slice(0, 240);
    throw new ModelsFetchError(`上游 /models 返回 HTTP ${res.status}${snippet ? `: ${snippet}` : ""}`, 502);
  }

  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new ModelsFetchError("上游 /models 返回了非 JSON 内容", 502);
  }
  const rawList =
    payload && typeof payload === "object" && Array.isArray((payload as { data?: unknown }).data)
      ? ((payload as { data: unknown[] }).data)
      : Array.isArray(payload)
        ? payload
        : null;
  if (!rawList) {
    throw new ModelsFetchError("上游 /models 响应格式无效：缺少 data 数组", 502);
  }

  const byId = new Map<string, UpstreamModelItem>();
  for (const row of rawList) {
    if (!row || typeof row !== "object") continue;
    const item = row as { id?: unknown; owned_by?: unknown; created?: unknown };
    if (typeof item.id !== "string" || !item.id.trim()) continue;
    const id = item.id.trim();
    if (!byId.has(id)) {
      byId.set(id, {
        id,
        ...(typeof item.owned_by === "string" && item.owned_by.trim() ? { ownedBy: item.owned_by.trim() } : {}),
        ...(typeof item.created === "number" && Number.isFinite(item.created) ? { created: item.created } : {}),
      });
    }
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}
