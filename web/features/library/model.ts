import type { Asset } from "../../../src/library/inspect";
import type { ModelRef, ProjectSummary } from "../../../src/session/store";
export type { Asset, ModelRef, ProjectSummary };
export type Selection = { type: "asset"; value: Asset } | { type: "project"; value: ProjectSummary; trashed?: boolean };
export type ProjectAction =
  | { type: "upload"; file: File }
  | { type: "copy-project"; id: string }
  | { type: "asset"; assetId: string; mode: "input" | "copy"; engine?: "live2d-editor" | "spine-editor" };
export const kindName = (kind: Asset["kind"]) => ({ psd: "PSD", live2d: "Live2D", spine: "Spine" })[kind];

/** 标注 Spine 专用示例 PSD 的默认目标引擎，方便画师在资源列表直观区分引擎起点。 */
export const assetBadgeLabel = (asset: Asset) =>
  asset.kind === "psd" && asset.defaultEngine === "spine-editor" ? "PSD · Spine" : kindName(asset.kind);
export const time = (value: string | null | undefined) => value ? new Date(value).toLocaleString() : "尚无记录";

/** 搜索和格式筛选只作用于列表，不隐式打开项目或启动制作。 */
export function filterItems<T extends { name: string; kind?: string }>(items: T[], query: string, format: string): T[] {
  const text = query.toLowerCase().trim();
  return items.filter(item => item.name.toLowerCase().includes(text) && (format === "all" || item.kind === format));
}

/** 上传同时兼容目录层级与多选散文件；隐藏文件与不相关文件不参与模型发现。 */
export function folderForm(picked: File[]) {
  const formats = /\.(psd|moc3|png|jpg|jpeg|webp|json|skel|atlas|spine|wav|mp3|ogg|cmo3|can3)$/i;
  const relPath = (file: File) => file.webkitRelativePath || file.name;
  const files = picked.filter(file => formats.test(file.name) && !relPath(file).split("/").some(p => p.startsWith(".")));
  if (!files.length) throw new Error("没有支持的模型、原画（.psd）或工程文件（.cmo3/.can3/.model3.json）。");
  const form = new FormData();
  const paths = files.map(relPath);
  form.append("paths", JSON.stringify(paths));
  for (const file of files) form.append("files", file);
  return { form, count: files.length, skipped: picked.length - files.length };
}

/** 服务端错误原样呈现，失败请求不切换成其他格式或伪造成功。 */
export async function api<T>(path: string, options?: RequestInit): Promise<T> {
  const res = await fetch(path, options);
  const body = await res.json();
  if (!res.ok) throw new Error(body.error || `请求失败 ${res.status}`);
  return body as T;
}
export function post<T>(path: string, data: unknown): Promise<T> {
  const body = JSON.stringify(data);
  return api<T>(path, { method: "POST", headers: { "Content-Type": "application/json" }, body });
}

/** 创建是明确的用户动作，与资源浏览隔离，避免预览消耗制作资源。 */
export function createProject(action: ProjectAction, name: string, modelRef?: ModelRef | null): Promise<{ id: string }> {
  if (action.type === "upload") {
    const form = new FormData();
    form.append("name", name); form.append("psd", action.file);
    if (modelRef) {
      form.append("modelProviderId", modelRef.providerId);
      form.append("modelId", modelRef.modelId);
    }
    return api("/api/sessions", { method: "POST", body: form });
  }
  if (action.type === "copy-project") return post(`/api/projects/${action.id}/copy`, { name });
  const payload = {
    assetId: action.assetId,
    mode: action.mode,
    name,
    ...(action.mode === "input" && action.engine ? { engine: action.engine } : {}),
    ...(modelRef ? { modelRef } : {}),
  };
  return post("/api/projects", payload);
}

/** 软删除项目：将项目目录移入服务端回收站，可随时恢复，不直接删除磁盘文件。 */
export function trashProject(id: string): Promise<{ ok: boolean; project: ProjectSummary }> {
  return api<{ ok: boolean; project: ProjectSummary }>(`/api/projects/${id}`, { method: "DELETE" });
}

/** 将回收站中的项目恢复回正常工程列表。 */
export function restoreProject(id: string): Promise<{ ok: boolean; project: ProjectSummary }> {
  return post<{ ok: boolean; project: ProjectSummary }>(`/api/projects/${id}/restore`, {});
}

/** 重命名项目展示名称；仅更新元数据标题，不改写工程文件或目录 ID。 */
export function renameProject(id: string, name: string): Promise<{ ok: boolean; project: ProjectSummary }> {
  const url = `/api/projects/${id}`;
  const body = JSON.stringify({ name });
  return api<{ ok: boolean; project: ProjectSummary }>(url, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body,
  });
}
