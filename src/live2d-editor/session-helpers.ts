import { copyFile, cp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { createDecomposeExtension } from "../agent/decompose-extension";
import { createLive2dEditorExtension, renderLive2dEditorSystemPrompt } from "../agent/live2d-editor-extension";
import { createVideoMeasureExtension } from "../agent/video-measure-extension";
import { AgentHost, type AgentDeps, type AgentRuntimeOverrides } from "../agent/host";
import type { DecomposeService } from "../decompose";
import type { ExpandedMeshSyncNotice } from "../decompose/types";
import { copyEditorAuxiliaryDirs } from "../session/copy-helpers";
import type { ModelRef, SessionMeta, SessionPaths, SessionStore } from "../session/store";
import type { Live2dEditorBridge } from "./bridge";
import { applyPsdManifestOffline, syncPsdToLive2dEditor } from "./psd-sync";
import type { Live2dEditorStore } from "./store";
import { Live2dEditorError } from "./types";

/** 装配 live2d-editor 专属 pi AgentHost，保持 SessionService 精简低于千行上限。 */
export async function openLive2dEditorAgentHost(
  deps: Live2dEditorRuntimeDeps & { agentDeps: AgentDeps; runtimeOverrides?: AgentRuntimeOverrides; meta: SessionMeta; paths: SessionPaths },
): Promise<AgentHost> {
  const exts = buildLive2dEditorExtensions(deps);
  const hasPsdSource = await deps.editorStore.hasPsdSyncSource(deps.sessionId);
  const prompt = renderLive2dEditorSystemPrompt({
    sessionName: deps.meta.name,
    rigStrategy: deps.meta.rigStrategy,
    hasPsdSource,
  });
  return AgentHost.openEngine(deps.agentDeps, deps.meta, deps.paths, exts, prompt, deps.runtimeOverrides);
}

export interface Live2dEditorRuntimeDeps {
  sessionId: string;
  sessionName: string;
  sessionRoot: string;
  dataDir: string;
  store: SessionStore;
  editorStore: Live2dEditorStore;
  bridge: Live2dEditorBridge;
  decomposeSvc: DecomposeService;
  onPublishPsd: (sid: string, psdPath: string) => Promise<{ psdPath: string; expandedMeshes: ExpandedMeshSyncNotice[] }>;
}

/** 构造 Live2D 交互式编辑器工作区扩展集合（l2d_* + decompose_*），供内置 pi 与外部 MCP 零改写共享。 */
export function buildLive2dEditorExtensions(deps: Live2dEditorRuntimeDeps): ExtensionFactory[] {
  const l2dExt = createLive2dEditorExtension({
    sessionId: deps.sessionId,
    sessionName: deps.sessionName,
    sessionRoot: deps.sessionRoot,
    dataDir: deps.dataDir,
    store: deps.store,
    editorStore: deps.editorStore,
    bridge: deps.bridge,
  });
  const decomposeExt = createDecomposeExtension({
    sessionId: deps.sessionId,
    service: deps.decomposeSvc,
    onPublishToEngine: deps.onPublishPsd,
  });
  const videoMeasureExt = createVideoMeasureExtension({
    sessionRoot: deps.sessionRoot,
  });
  return [l2dExt, decomposeExt, videoMeasureExt];
}

/** 将编辑态 PSD 物化结果原子同步到 live2d-editor：无活跃写租约时离线更新快照，有租约时留给浏览器按 lyid 应用。 */
export async function publishPsdToLive2dEditor(
  id: string,
  bytes: Uint8Array,
  store: SessionStore,
  editorStore: Live2dEditorStore,
  bridge: Live2dEditorBridge,
): Promise<{ psdPath: string; expandedMeshes: ExpandedMeshSyncNotice[] }> {
  const dstPath = editorStore.paths(id).sourcePsd;
  await mkdir(editorStore.paths(id).root, { recursive: true });
  await Bun.write(dstPath, bytes);
  const manifest = await syncPsdToLive2dEditor(id, store, editorStore);
  if (!bridge.getLeaseInfo(id).activeLeaseId) {
    const existing = (await editorStore.exists(id)) ? await editorStore.readSnapshot(id) : null;
    const nextSnap = applyPsdManifestOffline(existing, manifest);
    await editorStore.saveSnapshot(id, nextSnap);
  }
  return { psdPath: dstPath, expandedMeshes: [] };
}

/** 克隆 live2d-editor 工程的原始输入源（mode=source_only），不继承历史建模修改与检查点。 */
export async function cloneLive2dEditorSourceOnly(
  sourceId: string,
  targetName: string,
  store: SessionStore,
  editorStore: Live2dEditorStore,
): Promise<SessionMeta> {
  const meta = await store.cloneFromSource(sourceId, { name: targetName });
  const srcPaths = editorStore.paths(sourceId);
  const dstPaths = editorStore.paths(meta.id);
  try {
    await mkdir(dstPaths.root, { recursive: true });
    if (await Bun.file(srcPaths.sourcePsd).exists()) {
      await copyFile(srcPaths.sourcePsd, dstPaths.sourcePsd);
      const manifest = await syncPsdToLive2dEditor(meta.id, store, editorStore);
      const snap = applyPsdManifestOffline(null, manifest);
      await editorStore.saveSnapshot(meta.id, snap);
    } else if ((await editorStore.hasPsdSyncSource(meta.id))) {
      const manifest = await syncPsdToLive2dEditor(meta.id, store, editorStore);
      const snap = applyPsdManifestOffline(null, manifest);
      await editorStore.saveSnapshot(meta.id, snap);
    } else {
      await editorStore.initializeEmpty(meta.id);
    }
    return meta;
  } catch (err) {
    await rm(store.paths(meta.id).root, { recursive: true, force: true });
    throw err;
  }
}

/** 完整复制 live2d-editor 工程目录（含 project.json、images、checkpoints、辅助拆图与附件目录）。 */
export async function copyLive2dEditorFull(
  src: SessionMeta,
  name: string,
  store: SessionStore,
  editorStore: Live2dEditorStore,
): Promise<SessionMeta> {
  const srcPaths: SessionPaths = store.paths(src.id);
  const srcInputPath = store.inputPath(src);
  const srcInput = Bun.file(srcInputPath);
  if (!(await srcInput.exists())) {
    throw new Live2dEditorError("源 Live2D 编辑器工程缺少原始输入文件，无法复制", 400, "MISSING_SOURCE_INPUT");
  }
  await editorStore.ensureSnapshot(src.id);
  const createOpts: { owner?: string; modelRef?: ModelRef; engine: "live2d-editor" } = {
    engine: "live2d-editor",
    ...(src.owner !== undefined ? { owner: src.owner } : {}),
    ...(src.modelRef !== undefined ? { modelRef: src.modelRef } : {}),
  };
  const meta = await store.create(name, srcInput, src.psdName, src.inputKind ?? "live2d-editor", src.rigStrategy, createOpts);
  const dstPaths = store.paths(meta.id);
  try {
    await cp(editorStore.paths(src.id).root, editorStore.paths(meta.id).root, { recursive: true });
    await copyEditorAuxiliaryDirs(srcPaths.root, dstPaths.root);
    const srcThumb = Bun.file(join(srcPaths.root, "thumbnail.png"));
    if (await srcThumb.exists()) {
      await Bun.write(join(dstPaths.root, "thumbnail.png"), srcThumb);
    }
    meta.copiedFrom = src.id;
    await store.save(meta);
    return meta;
  } catch (err) {
    await rm(dstPaths.root, { recursive: true, force: true });
    throw err;
  }
}
