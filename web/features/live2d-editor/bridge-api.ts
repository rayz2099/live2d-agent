import type { RigIrJson } from "../../../packages/live2d-editor/src/core/rigIr";
import type {
  BackendPsdSyncManifest,
  ExportCubism53Response,
  HotRefreshAtlasesResponse,
  ImportFileResponse,
  L2dCheckpointMeta,
  L2dEditorStateResponse,
  Live2dProjectSnapshot,
  OptimizeAtlasesResponse,
} from "./types";

/** 为每个浏览器标签页分配稳定 clientId，用于单工程单写租约仲裁。 */
export function getOrCreateTabClientId(projectId: string): string {
  const key = `live2d-editor:client:${projectId}`;
  try {
    const existing = sessionStorage.getItem(key);
    if (existing) return existing;
    const created =
      typeof crypto !== "undefined" && crypto.randomUUID
        ? crypto.randomUUID()
        : `tab-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    sessionStorage.setItem(key, created);
    return created;
  } catch {
    return `tab-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  }
}

export async function fetchL2dState(projectId: string): Promise<L2dEditorStateResponse> {
  const res = await fetch(`/api/live2d-editor/projects/${encodeURIComponent(projectId)}/state`);
  const data = (await res.json()) as L2dEditorStateResponse & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `加载工程失败 (HTTP ${res.status})`);
  return data;
}

export async function requestL2dLease(
  projectId: string,
  clientId: string,
  force: boolean,
): Promise<{ leaseId?: string | null; holderClientId?: string | null; granted?: boolean }> {
  const res = await fetch(`/api/live2d-editor/projects/${encodeURIComponent(projectId)}/lease`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ clientId, force }),
  });
  const data = (await res.json()) as {
    leaseId?: string | null;
    holderClientId?: string | null;
    granted?: boolean;
    error?: string;
  };
  if (!res.ok) throw new Error(data.error ?? `获取编辑租约失败 (HTTP ${res.status})`);
  return data;
}

export async function putL2dSnapshot(
  projectId: string,
  leaseId: string,
  snapshot: Live2dProjectSnapshot,
  checkpointLabel?: string,
): Promise<
  | { conflict: true; holderClientId: string | null }
  | { conflict: false; updatedAt: string; checkpoints?: L2dCheckpointMeta[] }
> {
  const res = await fetch(`/api/live2d-editor/projects/${encodeURIComponent(projectId)}/snapshot`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      leaseId,
      snapshot,
      ...(checkpointLabel ? { createCheckpoint: { label: checkpointLabel } } : {}),
    }),
  });
  if (res.status === 409) {
    const body = (await res.json()) as { holderClientId?: string | null };
    return { conflict: true, holderClientId: body.holderClientId ?? null };
  }
  const data = (await res.json()) as {
    checkpoints?: L2dCheckpointMeta[];
    updatedAt?: string;
    error?: string;
  };
  if (!res.ok) throw new Error(data.error ?? `保存快照失败 (HTTP ${res.status})`);
  return {
    conflict: false,
    updatedAt: data.updatedAt ?? snapshot.updatedAt,
    ...(data.checkpoints ? { checkpoints: data.checkpoints } : {}),
  };
}

export async function postL2dImport(
  projectId: string,
  payload: { file?: File; preset?: string; name?: string },
): Promise<ImportFileResponse> {
  const url = `/api/live2d-editor/projects/${encodeURIComponent(projectId)}/import`;
  let res: Response;
  if (payload.file) {
    const form = new FormData();
    form.append("file", payload.file);
    if (payload.preset) form.append("preset", payload.preset);
    if (payload.name) form.append("name", payload.name);
    res = await fetch(url, { method: "POST", body: form });
  } else {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...(payload.preset ? { preset: payload.preset } : {}),
        ...(payload.name ? { name: payload.name } : {}),
      }),
    });
  }
  const data = (await res.json()) as ImportFileResponse & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `导入工程失败 (HTTP ${res.status})`);
  return data;
}

export async function postCubism53Export(
  projectId: string,
  body: {
    rigIr: RigIrJson;
    runtime: "Cubism50" | "Cubism53";
    targets?: string[];
    settings?: Record<string, string>;
    stem?: string;
  },
): Promise<ExportCubism53Response> {
  const res = await fetch(`/api/live2d-editor/projects/${encodeURIComponent(projectId)}/exports/cubism53`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await res.json()) as ExportCubism53Response & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `Cubism 5.3 导出失败 (HTTP ${res.status})`);
  return data;
}

export async function postL2dSyncPsd(
  projectId: string,
  body: { includeHidden?: boolean },
  signal?: AbortSignal,
): Promise<BackendPsdSyncManifest> {
  const res = await fetch(`/api/live2d-editor/projects/${encodeURIComponent(projectId)}/sync-psd`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ includeHidden: body.includeHidden !== false }),
    ...(signal ? { signal } : {}),
  });
  const data = (await res.json()) as BackendPsdSyncManifest & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `同步 PSD 失败 (HTTP ${res.status})`);
  return data;
}

export async function postMigrateToSourceLayers(
  projectId: string,
  body: { leaseId?: string | null; snapshot?: Live2dProjectSnapshot; remeshMeshIds?: string[] },
): Promise<{
  ok: true;
  revision: string;
  migratedMeshes: Array<{ meshId: string; name: string; lyid: number; remeshed: boolean }>;
  needsShapeRebuildMeshes: string[];
  snapshot: Live2dProjectSnapshot;
  checkpoints: L2dCheckpointMeta[];
}> {
  const res = await fetch(`/api/live2d-editor/projects/${encodeURIComponent(projectId)}/migrate-to-source-layers`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await res.json()) as {
    ok: true;
    revision: string;
    migratedMeshes: Array<{ meshId: string; name: string; lyid: number; remeshed: boolean }>;
    needsShapeRebuildMeshes: string[];
    snapshot: Live2dProjectSnapshot;
    checkpoints: L2dCheckpointMeta[];
    error?: string;
  };
  if (!res.ok) throw new Error(data.error ?? `迁移单源图层失败 (HTTP ${res.status})`);
  return data;
}

export async function postHotRefreshAtlases(
  projectId: string,
  body: {
    leaseId?: string | null;
    snapshot?: Live2dProjectSnapshot;
    targetLyids?: number[];
    repackIfExpanded?: boolean;
    createMeshesForNew?: boolean;
    includeHidden?: boolean;
  },
  rpcCallId?: string,
): Promise<HotRefreshAtlasesResponse> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (rpcCallId) headers["x-l2d-rpc-call-id"] = rpcCallId;
  const res = await fetch(`/api/live2d-editor/projects/${encodeURIComponent(projectId)}/hot-refresh-atlases`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const data = (await res.json()) as HotRefreshAtlasesResponse & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `热刷图集失败 (HTTP ${res.status})`);
  return data;
}

export async function postOptimizeAtlases(
  projectId: string,
  body: {
    leaseId?: string | null;
    snapshot?: Live2dProjectSnapshot;
    allowRotate?: boolean;
    force?: boolean;
    maxPageSize?: number;
  },
  rpcCallId?: string,
): Promise<OptimizeAtlasesResponse> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (rpcCallId) headers["x-l2d-rpc-call-id"] = rpcCallId;
  const res = await fetch(`/api/live2d-editor/projects/${encodeURIComponent(projectId)}/optimize-atlases`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const data = (await res.json()) as OptimizeAtlasesResponse & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `优化图集失败 (HTTP ${res.status})`);
  return data;
}

export async function fetchL2dCheckpoints(projectId: string): Promise<L2dCheckpointMeta[]> {
  const res = await fetch(`/api/live2d-editor/projects/${encodeURIComponent(projectId)}/checkpoints`);
  const data = (await res.json()) as { checkpoints?: L2dCheckpointMeta[]; error?: string };
  if (!res.ok) throw new Error(data.error ?? `加载检查点列表失败 (HTTP ${res.status})`);
  return data.checkpoints ?? [];
}

export async function fetchL2dCheckpoint(projectId: string, revId: string): Promise<Live2dProjectSnapshot> {
  const res = await fetch(
    `/api/live2d-editor/projects/${encodeURIComponent(projectId)}/checkpoints/${encodeURIComponent(revId)}`,
  );
  const data = (await res.json()) as { snapshot?: Live2dProjectSnapshot; error?: string };
  if (!res.ok || !data.snapshot) throw new Error(data.error ?? `加载检查点失败：${revId} (HTTP ${res.status})`);
  return data.snapshot;
}

export function triggerFileDownload(url: string, filename: string): void {
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}
