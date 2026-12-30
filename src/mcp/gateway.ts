import { COMPACT_MCP_GUIDE_LIVE2D_EDITOR, renderLive2dEditorSystemPrompt } from "../agent/live2d-editor-extension";
import { COMPACT_MCP_GUIDE_SPINE_EDITOR, renderSpineEditorSystemPrompt } from "../agent/spine-editor-extension";
import {
  defaultSkillsDir,
  formatSkillsPromptBlock,
  listGlobalSkillSummaries,
  loadGlobalSkills,
} from "../agent/skills";
import { DEFAULT_USER_NAME, type AppConfig } from "../config";
import type { AssetLibrary } from "../library";
import {
  createEmptySpineEditorProject,
  createLive2dEditorEmptyProject,
  createProjectFromAsset,
  createProjectFromUpload,
  ProjectUploadError,
} from "../library/project-create";
import type { Logger } from "../log";
import { parseOptionalRigStrategy } from "../rig-strategy";
import type { ProjectRuntime, SessionService } from "../session/service";
import type { ProjectEngine } from "../session/store";
import { compactJsonSchema, CONTEXT_INCLUDES, type ContextInclude } from "./context-builder";
import {
  DEFAULT_SYNC_TIMEOUT_MS,
  GATEWAY_TOOLS,
  MAX_BATCH_SCHEMAS,
  MAX_TIMEOUT_MS,
  MIN_TIMEOUT_MS,
} from "./gateway-tools";
import { McpJobManager } from "./job-manager";
import { resolveMcpUploadInput } from "./project-upload";
import { isMutatingProjectTool, resolveEffectiveToolName } from "./tool-collector";
import type { CloneMode, McpContentBlock, McpToolDef, McpToolResult } from "./types";

/** 参数校验失败错误，映射到 JSON-RPC -32602 Invalid params。 */
export class McpParamError extends Error {}

export interface McpGatewayDeps {
  cfg: AppConfig;
  sessions: SessionService;
  library?: AssetLibrary;
  log: Logger;
  skillsDir?: string;
}

function assertPlainObject(val: unknown, field: string): Record<string, unknown> {
  if (!val || typeof val !== "object" || Array.isArray(val)) {
    throw new McpParamError(`参数 ${field} 必须是 JSON 对象`);
  }
  return val as Record<string, unknown>;
}

function requireNonEmptyStr(obj: Record<string, unknown>, field: string): string {
  const val = obj[field];
  if (typeof val !== "string" || !val.trim()) {
    throw new McpParamError(`参数 ${field} 必须是非空字符串`);
  }
  return val.trim();
}

function optionalNonEmptyStr(obj: Record<string, unknown>, field: string): string | undefined {
  const val = obj[field];
  if (val === undefined) return undefined;
  if (typeof val !== "string" || !val.trim()) {
    throw new McpParamError(`参数 ${field} 必须是非空字符串`);
  }
  return val.trim();
}

function parseTimeoutMs(raw: unknown, defaultMs: number): number {
  if (raw === undefined) return defaultMs;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < MIN_TIMEOUT_MS || raw > MAX_TIMEOUT_MS) {
    throw new McpParamError(`参数 timeout_ms 必须是 ${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS} 的整数`);
  }
  return raw;
}

function parseContextIncludes(raw: unknown): Set<ContextInclude> {
  const out = new Set<ContextInclude>();
  if (raw === undefined) return out;
  if (!Array.isArray(raw)) {
    throw new McpParamError("参数 include 必须是字符串数组");
  }
  for (const item of raw) {
    if (typeof item !== "string" || !CONTEXT_INCLUDES.has(item as ContextInclude)) {
      throw new McpParamError(`不支持的 include 项: ${String(item)}（可选：layers/layers_with_bounds/parameters/ops/prompt）`);
    }
    out.add(item as ContextInclude);
  }
  return out;
}

/** 紧凑 JSON 序列化，省去缩进空白以降低大响应体的上下文 Token 消耗。 */
function jsonTextResult(payload: unknown): McpToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
  };
}

/** 当调用方显式指定 include_images=false 时剥离 Base64 图片块，避免纯数据探查撑爆视觉上下文。 */
function stripImages(result: McpToolResult): McpToolResult {
  let omitted = 0;
  const kept: McpContentBlock[] = [];
  for (const block of result.content) {
    if (block.type === "image") {
      omitted += 1;
    } else {
      kept.push(block);
    }
  }
  if (omitted > 0) {
    kept.push({ type: "text", text: JSON.stringify({ omittedImages: omitted }) });
  }
  return {
    content: kept,
    ...(result.isError ? { isError: true } : {}),
  };
}

/**
 * 外部 Agent 统一 MCP 网关服务：
 * 围绕 live2d-editor 与 spine-editor 双编辑器提供建项、上下文拉取、工具 Schema 批量查询与异步作业控制。
 */
export class McpGateway {
  private readonly jobs = new McpJobManager();
  private readonly skillsDir: string;
  private readonly defaultSyncTimeoutMs: number;

  constructor(private readonly deps: McpGatewayDeps) {
    this.skillsDir = deps.skillsDir ?? defaultSkillsDir();
    this.defaultSyncTimeoutMs = deps.cfg.mcp?.defaultSyncTimeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS;
  }

  listGatewayTools(): readonly McpToolDef[] {
    return GATEWAY_TOOLS;
  }

  async callGatewayTool(name: string, rawArgs: unknown): Promise<McpToolResult> {
    const args = rawArgs === undefined ? {} : assertPlainObject(rawArgs, "arguments");
    switch (name) {
      case "library_list":
        return this.handleLibraryList(args);
      case "project_create":
        return this.handleProjectCreate(args);
      case "project_list":
        return this.handleProjectList();
      case "project_clone":
        return this.handleProjectClone(args);
      case "project_context":
        return this.handleProjectContext(args);
      case "tool_schema":
        return this.handleToolSchema(args);
      case "project_call":
        return this.handleProjectCall(args);
      case "job_wait":
        return this.handleJobWait(args);
      case "job_cancel":
        return this.handleJobCancel(args);
      case "skill_list":
        return this.handleSkillList();
      case "skill_read":
        return this.handleSkillRead(args);
      default:
        throw new McpParamError(`未知 MCP 网关工具: ${name}`);
    }
  }

  private async handleLibraryList(args: Record<string, unknown>): Promise<McpToolResult> {
    const library = this.deps.library;
    if (!library) {
      throw new Error("素材库服务未初始化");
    }
    const kind = optionalNonEmptyStr(args, "kind");
    if (kind !== undefined && kind !== "psd" && kind !== "live2d" && kind !== "spine") {
      throw new McpParamError("参数 kind 仅支持 psd、live2d 或 spine");
    }
    if (args.example_only !== undefined && typeof args.example_only !== "boolean") {
      throw new McpParamError("参数 example_only 必须是布尔值");
    }
    const exampleOnly = args.example_only === true;
    const query = optionalNonEmptyStr(args, "query")?.toLowerCase();

    const mcpOwner = this.deps.cfg.users !== undefined ? DEFAULT_USER_NAME : undefined;
    const assets = await library.list(mcpOwner);
    const filtered = assets.filter((a) => {
      if (kind && a.kind !== kind) return false;
      if (exampleOnly && !a.example) return false;
      if (query && !`${a.id} ${a.name} ${a.description ?? ""}`.toLowerCase().includes(query)) return false;
      return true;
    });

    const items = filtered.map((a) => ({
      id: a.id,
      name: a.name,
      kind: a.kind,
      example: Boolean(a.example),
      ...(a.defaultEngine ? { defaultEngine: a.defaultEngine } : {}),
      hasEditable: Boolean(a.editableEntry),
      ...(a.relatedPsdId ? { relatedPsdId: a.relatedPsdId } : {}),
    }));
    return jsonTextResult({ assets: items });
  }

  private async handleProjectCreate(args: Record<string, unknown>): Promise<McpToolResult> {
    const assetId = optionalNonEmptyStr(args, "asset_id");
    const filePath = optionalNonEmptyStr(args, "file_path");
    const fileBase64 = optionalNonEmptyStr(args, "file_base64");
    const fileUrl = optionalNonEmptyStr(args, "file_url");
    const fileName = optionalNonEmptyStr(args, "file_name");
    if (args.empty !== undefined && typeof args.empty !== "boolean") {
      throw new McpParamError("参数 empty 必须是布尔值");
    }
    const isEmptyCreate = args.empty === true;
    const rawEngine = args.engine;
    let engine: ProjectEngine | undefined;
    if (rawEngine !== undefined) {
      if (rawEngine !== "live2d-editor" && rawEngine !== "spine-editor") {
        throw new McpParamError("参数 engine 仅支持 live2d-editor 或 spine-editor");
      }
      engine = rawEngine;
    }
    const effectiveEngine: ProjectEngine = engine ?? "live2d-editor";
    const name = optionalNonEmptyStr(args, "name");
    let rigStrategy: ReturnType<typeof parseOptionalRigStrategy>;
    try {
      rigStrategy = parseOptionalRigStrategy(args.rig_strategy);
    } catch (err) {
      throw new McpParamError(err instanceof Error ? err.message : String(err));
    }
    const sourceCount = [assetId, filePath, fileBase64, fileUrl].filter((v) => v !== undefined).length;
    if (isEmptyCreate) {
      if (sourceCount > 0) {
        throw new McpParamError("empty=true 时不能同时提供 asset_id/file_path/file_base64/file_url");
      }
      const project =
        effectiveEngine === "live2d-editor"
          ? await createLive2dEditorEmptyProject(this.deps.sessions, {
              owner: DEFAULT_USER_NAME,
              ...(name ? { name } : {}),
              ...(rigStrategy ? { rigStrategy } : {}),
            })
          : await createEmptySpineEditorProject(this.deps.sessions, {
              owner: DEFAULT_USER_NAME,
              ...(name ? { name } : {}),
              ...(rigStrategy ? { rigStrategy } : {}),
            });
      return jsonTextResult({ ok: true, empty: true, project });
    }
    if (sourceCount === 0) {
      throw new McpParamError("必须提供 asset_id、file_path、file_base64 或 file_url 之一");
    }
    if (sourceCount > 1) {
      throw new McpParamError("asset_id、file_path、file_base64、file_url 只能四选一，不能同时提供");
    }

    const rawMode = args.mode;
    let mode: "input" | "copy" = "input";
    if (rawMode !== undefined) {
      if (rawMode !== "input" && rawMode !== "copy") {
        throw new McpParamError("参数 mode 仅支持 input 或 copy");
      }
      mode = rawMode;
    }

    if (assetId !== undefined) {
      const library = this.deps.library;
      if (!library) {
        throw new Error("素材库服务未初始化");
      }
      const mcpOwner = this.deps.cfg.users !== undefined ? DEFAULT_USER_NAME : undefined;
      const project = await createProjectFromAsset(
        { library, sessions: this.deps.sessions },
        {
          assetId,
          mode,
          owner: DEFAULT_USER_NAME,
          libraryOwner: mcpOwner,
          ...(name ? { name } : {}),
          engine: effectiveEngine,
          ...(rigStrategy ? { rigStrategy } : {}),
        },
      );
      return jsonTextResult({
        ok: true,
        mode,
        asset_id: assetId,
        project,
      });
    }

    if (mode === "copy") {
      throw new McpParamError("直接上传文件创建工程不支持 mode=copy，请使用默认 mode=input 或省略 mode");
    }

    try {
      const resolved = await resolveMcpUploadInput({
        ...(filePath !== undefined ? { filePath } : {}),
        ...(fileBase64 !== undefined ? { fileBase64 } : {}),
        ...(fileUrl !== undefined ? { fileUrl } : {}),
        ...(fileName !== undefined ? { fileName } : {}),
      });
      const project = await createProjectFromUpload(this.deps.sessions, {
        file: resolved.file,
        fileName: resolved.fileName,
        owner: DEFAULT_USER_NAME,
        ...(name ? { name } : {}),
        engine: effectiveEngine,
        ...(rigStrategy ? { rigStrategy } : {}),
      });
      return jsonTextResult({
        ok: true,
        source: resolved.source,
        file_name: resolved.fileName,
        project,
      });
    } catch (err) {
      if (err instanceof ProjectUploadError) {
        throw new McpParamError(err.message);
      }
      throw err;
    }
  }

  private async handleProjectList(): Promise<McpToolResult> {
    const { sessions } = this.deps;
    const mcpOwner = this.deps.cfg.users !== undefined ? DEFAULT_USER_NAME : undefined;
    const metas = await sessions.store.list(mcpOwner);
    const items = metas.map((m) => {
      const run = sessions.getRunState(m.id);
      return {
        id: m.id,
        name: m.name,
        engine: m.engine ?? "live2d-editor",
        inputKind: m.inputKind ?? "psd",
        rigStrategy: m.rigStrategy ?? null,
        psdName: m.psdName,
        psdBytes: m.psdBytes,
        createdAt: m.createdAt,
        copiedFrom: m.copiedFrom ?? null,
        active: sessions.isActive(m.id),
        busy: run.busy,
        phase: run.phase,
      };
    });
    return jsonTextResult({ projects: items });
  }

  private async handleProjectClone(args: Record<string, unknown>): Promise<McpToolResult> {
    const sourceId = requireNonEmptyStr(args, "source_project_id");
    const name = optionalNonEmptyStr(args, "name");
    const rawMode = args.mode;
    let mode: CloneMode = "source_only";
    if (rawMode !== undefined) {
      if (rawMode !== "source_only" && rawMode !== "full") {
        throw new McpParamError("参数 mode 仅支持 source_only 或 full");
      }
      mode = rawMode;
    }
    const cloned = await this.deps.sessions.cloneProject(sourceId, { name, mode });
    return jsonTextResult({
      ok: true,
      mode,
      source_project_id: sourceId,
      project: cloned,
    });
  }

  private async handleProjectContext(args: Record<string, unknown>): Promise<McpToolResult> {
    const projectId = requireNonEmptyStr(args, "project_id");
    const includes = parseContextIncludes(args.include);
    const rt = await this.deps.sessions.activateRuntime(projectId);
    const includeLayers = includes.has("layers") || includes.has("layers_with_bounds");
    const includePrompt = includes.has("prompt");

    let overview: unknown;
    if (rt.engine === "live2d-editor") {
      const snap = await this.deps.sessions.live2dEditorStore.readSnapshot(projectId);
      const lease = this.deps.sessions.live2dEditorBridge.getLeaseInfo(projectId);
      const canvasContext = this.deps.sessions.live2dEditorBridge.getCanvasContext(projectId);
      const proj = snap.project;
      overview = {
        runtimeTarget: snap.runtimeTarget,
        updatedAt: snap.updatedAt,
        counts: {
          parts: Array.isArray(proj.parts) ? proj.parts.length : 0,
          deformers: Array.isArray(proj.deformers) ? proj.deformers.length : 0,
          meshes: Array.isArray(proj.meshes) ? proj.meshes.length : 0,
          parameters: Array.isArray(proj.parameters) ? proj.parameters.length : 0,
          clips: Array.isArray(proj.clips) ? proj.clips.length : 0,
          assets: Object.keys(snap.assetMap).length,
        },
        lease,
        canvasContext,
      };
    } else {
      const snap = await this.deps.sessions.spineEditorStore.readSnapshot(projectId);
      const lease = this.deps.sessions.spineEditorBridge.getLeaseInfo(projectId);
      const canvasContext = this.deps.sessions.spineEditorBridge.getCanvasContext(projectId);
      overview = {
        format: snap.format,
        spineTarget: snap.spineTarget,
        updatedAt: snap.updatedAt,
        psdRevision: snap.psdRevision ?? null,
        boneCount: snap.project.skeleton.bones.length,
        slotCount: snap.project.skeleton.slots.length,
        constraintCount: snap.project.skeleton.constraints.length,
        animationCount: snap.project.skeleton.animations.length,
        imageCount: snap.project.images.length,
        activeLeaseId: lease.activeLeaseId,
        holderClientId: lease.holderClientId,
        ...(canvasContext ? { canvasContext } : {}),
        ...(includeLayers
          ? {
              images: snap.project.images.map((img) => ({
                id: img.id,
                name: img.name,
                width: img.width,
                height: img.height,
              })),
            }
          : {}),
      };
    }

    let systemPrompt: string | undefined;
    if (includePrompt) {
      const globalSkills = await loadGlobalSkills(this.skillsDir);
      const skillsBlock = formatSkillsPromptBlock(globalSkills);
      const basePrompt = this.buildSystemPrompt(rt);
      systemPrompt = skillsBlock ? `${basePrompt}\n\n${skillsBlock}` : basePrompt;
    }

    return jsonTextResult({
      project: {
        id: rt.meta.id,
        name: rt.meta.name,
        engine: rt.engine,
        inputKind: rt.meta.inputKind ?? "psd",
        rigStrategy: rt.meta.rigStrategy ?? null,
        psdName: rt.meta.psdName,
        psdBytes: rt.meta.psdBytes,
      },
      overview,
      mcpGuide:
        rt.engine === "live2d-editor" ? COMPACT_MCP_GUIDE_LIVE2D_EDITOR : COMPACT_MCP_GUIDE_SPINE_EDITOR,
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      workspaceTools: rt.tools.listSummaries(),
      usageHint:
        rt.engine === "live2d-editor"
          ? "交互式 Live2D 编辑器要求浏览器已打开该工程标签页并持有 tabLease；调用 l2d_* / decompose_* 统一用 project_call(project_id, tool, args)。"
          : "交互式骨骼编辑器要求浏览器已打开该工程标签页并持有 tabLease；调用 editor_* / decompose_* 统一用 project_call(project_id, tool, args)。",
    });
  }

  private async resolveSingleToolSchema(
    rt: ProjectRuntime,
    projectId: string,
    toolName: string,
    compact: boolean,
  ): Promise<Record<string, unknown>> {
    const harvested = rt.tools.get(toolName);
    if (harvested) {
      return {
        source: "workspace",
        name: harvested.name,
        ...(harvested.label ? { label: harvested.label } : {}),
        description: harvested.description,
        inputSchema: compact ? compactJsonSchema(harvested.inputSchema) : harvested.inputSchema,
      };
    }
    throw new McpParamError(`工程 ${projectId} (${rt.engine}) 不存在子工具: ${toolName}`);
  }

  private async handleToolSchema(args: Record<string, unknown>): Promise<McpToolResult> {
    const projectId = requireNonEmptyStr(args, "project_id");
    const single = args.tool;
    const batch = args.tools;
    if (single !== undefined && batch !== undefined) {
      throw new McpParamError("参数 tool 与 tools 不能同时提供");
    }
    if (single === undefined && batch === undefined) {
      throw new McpParamError("必须提供 tool 或 tools 参数");
    }
    if (args.compact !== undefined && typeof args.compact !== "boolean") {
      throw new McpParamError("参数 compact 必须是布尔值");
    }
    const compact = args.compact !== false;

    const rt = await this.deps.sessions.activateRuntime(projectId);
    if (single !== undefined) {
      const toolName = requireNonEmptyStr(args, "tool");
      return jsonTextResult(await this.resolveSingleToolSchema(rt, projectId, toolName, compact));
    }

    if (!Array.isArray(batch) || batch.length === 0 || batch.length > MAX_BATCH_SCHEMAS) {
      throw new McpParamError(`参数 tools 必须是 1..${MAX_BATCH_SCHEMAS} 个非空字符串的数组`);
    }
    const names: string[] = [];
    for (const item of batch) {
      if (typeof item !== "string" || !item.trim()) {
        throw new McpParamError("参数 tools 的每一项都必须是非空字符串");
      }
      names.push(item.trim());
    }
    const schemas = await Promise.all(names.map((n) => this.resolveSingleToolSchema(rt, projectId, n, compact)));
    return jsonTextResult({ schemas });
  }

  private async handleProjectCall(args: Record<string, unknown>): Promise<McpToolResult> {
    const projectId = requireNonEmptyStr(args, "project_id");
    const toolName = requireNonEmptyStr(args, "tool");
    const subArgs = args.args === undefined ? {} : assertPlainObject(args.args, "args");
    if (args.async !== undefined && typeof args.async !== "boolean") {
      throw new McpParamError("参数 async 必须是布尔值");
    }
    if (args.include_images !== undefined && typeof args.include_images !== "boolean") {
      throw new McpParamError("参数 include_images 必须是布尔值");
    }
    const isAsync = args.async === true;
    const includeImages = args.include_images !== false;
    const timeoutMs = parseTimeoutMs(args.timeout_ms, this.defaultSyncTimeoutMs);
    const effectiveTool = resolveEffectiveToolName(toolName, subArgs);

    const job = this.jobs.start(`${projectId}:${effectiveTool}`, async (signal) => {
      const rt = await this.deps.sessions.activateRuntime(projectId);
      if (!rt.tools.has(toolName)) {
        throw new McpParamError(`工程 ${rt.meta.id} (${rt.engine}) 不存在子工具: ${toolName}`);
      }
      const mutating = isMutatingProjectTool(toolName, subArgs);
      const res = await this.deps.sessions.runExternalTool(projectId, effectiveTool, mutating, () =>
        rt.tools.execute(toolName, subArgs, signal),
      );
      return includeImages ? res : stripImages(res);
    });

    if (isAsync) {
      return jsonTextResult(job);
    }
    return this.jobs.wait(job.job_id, timeoutMs);
  }

  private async handleJobWait(args: Record<string, unknown>): Promise<McpToolResult> {
    const jobId = requireNonEmptyStr(args, "job_id");
    const timeoutMs = parseTimeoutMs(args.timeout_ms, this.defaultSyncTimeoutMs);
    return this.jobs.wait(jobId, timeoutMs);
  }

  private async handleJobCancel(args: Record<string, unknown>): Promise<McpToolResult> {
    const jobId = requireNonEmptyStr(args, "job_id");
    return jsonTextResult(this.jobs.cancel(jobId));
  }

  private async handleSkillList(): Promise<McpToolResult> {
    const skills = await listGlobalSkillSummaries(this.skillsDir);
    return jsonTextResult({ skills });
  }

  private async handleSkillRead(args: Record<string, unknown>): Promise<McpToolResult> {
    const target = requireNonEmptyStr(args, "name").toLowerCase();
    const skills = await loadGlobalSkills(this.skillsDir);
    const found = skills.find((s) => s.name === target);
    if (!found) {
      const avail = skills.map((s) => s.name).join("、") || "（无可用技能）";
      throw new McpParamError(`未找到全局技能「${target}」，可用技能：${avail}`);
    }
    const header = `# 全局技能：${found.name}\n> ${found.description}\n\n`;
    return {
      content: [{ type: "text", text: `${header}${found.body}` }],
    };
  }

  private buildSystemPrompt(rt: ProjectRuntime): string {
    if (rt.engine === "spine-editor") {
      return renderSpineEditorSystemPrompt({
        sessionName: rt.meta.name,
        rigStrategy: rt.meta.rigStrategy,
      });
    }
    return renderLive2dEditorSystemPrompt({
      sessionName: rt.meta.name,
      rigStrategy: rt.meta.rigStrategy,
    });
  }
}
