import type { ProjectSummary } from "../../../src/session/store";

/** 工作台接收到的 Agent 忙碌态摘要，区分内置对话与外部 MCP 驱动。 */
export interface BusyNotice {
  external: boolean;
  phase: string;
}

/** `/api/health` 响应结构；未配置内置 provider 时 `model` 为 `null`。 */
export interface HealthResponse {
  model: string | null;
  provider?: string | null;
  version?: string;
  gitHash?: string | null;
}

/** 显式校验 HTTP 终态；失败只向界面报告，不改用另一条请求路径。 */
export async function request<T>(path: string, opts?: RequestInit): Promise<T> {
  const res = await fetch(path, opts);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data as T;
}

/** 触发同源下载链接另存到本地浏览器下载目录，避免在新标签页打开二进制响应。 */
export function triggerUrlDownload(url: string, fileName?: string): void {
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName ?? "";
  a.style.display = "none";
  document.body.append(a);
  a.click();
  a.remove();
}

/** 校验项目名并请求服务端持久化更新，双编辑器控制器共用同一 HTTP 契约。 */
export async function patchProjectName(
  id: string,
  name: string,
  signal?: AbortSignal,
): Promise<ProjectSummary> {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 120) {
    throw new Error("请输入 1~120 字的项目名称");
  }
  const url = `/api/projects/${id}`;
  const body = JSON.stringify({ name: trimmed });
  const init: RequestInit = {
    method: "PATCH",
    signal,
    headers: { "Content-Type": "application/json" },
    body,
  };
  const res = await request<{ ok: boolean; project: ProjectSummary }>(url, init);
  return res.project;
}
