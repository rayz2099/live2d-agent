import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { HarvestedTool, McpContentBlock, McpToolResult } from "./types";

interface RawToolContent {
  type?: string;
  text?: string;
  data?: string;
  mimeType?: string;
}

interface RawToolDef {
  name: string;
  label?: string;
  description?: string;
  parameters?: unknown;
  execute(
    toolCallId: string,
    params: unknown,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: unknown,
  ): Promise<{ content?: RawToolContent[]; details?: unknown }>;
}

/** 将 TypeBox Schema 净化为标准可序列化 JSON Schema，避免 Symbol 键导致序列化异常。 */
function sanitizeJsonSchema(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object") {
    return { type: "object", properties: {} };
  }
  const cloned = JSON.parse(JSON.stringify(raw)) as Record<string, unknown>;
  if (!("type" in cloned)) {
    cloned.type = "object";
  }
  return cloned;
}

/** 将工作区扩展返回的图文结果规范化为 MCP ImageContent / TextContent 列表。 */
export function normalizeToolResult(raw: unknown): McpToolResult {
  const out: McpContentBlock[] = [];
  const obj = raw as { content?: RawToolContent[]; isError?: boolean } | null | undefined;
  const parts = Array.isArray(obj?.content) ? obj.content : [];
  for (const part of parts) {
    if (part.type === "text" && typeof part.text === "string") {
      out.push({ type: "text", text: part.text });
    } else if (part.type === "image" && typeof part.data === "string" && part.data.length > 0) {
      out.push({
        type: "image",
        data: part.data,
        mimeType: typeof part.mimeType === "string" && part.mimeType ? part.mimeType : "image/png",
      });
    }
  }
  if (out.length === 0) {
    out.push({ type: "text", text: JSON.stringify(raw ?? { ok: true }) });
  }
  return {
    content: out,
    ...(obj?.isError ? { isError: true } : {}),
  };
}

/**
 * 零改写工具采集器：实现扩展工厂依赖的最小 registerTool 接口，
 * 在不初始化 pi AgentSession 与内置模型的前提下，直接采集 Live2D / Spine 全部工作区工具。
 */
export class ToolCollector {
  private readonly tools = new Map<string, HarvestedTool>();

  registerTool(def: RawToolDef): void {
    const schema = sanitizeJsonSchema(def.parameters);
    const harvested: HarvestedTool = {
      name: def.name,
      ...(def.label ? { label: def.label } : {}),
      description: def.description ?? "",
      inputSchema: schema,
      execute: async (args, signal) => {
        const callId = `mcp-${crypto.randomUUID()}`;
        const rawRes = await def.execute(callId, args, signal, undefined, undefined);
        return normalizeToolResult(rawRes);
      },
    };
    this.tools.set(def.name, harvested);
  }

  /** 按顺序执行扩展工厂并采集其注册的全部工具；事件钩子（on）在外部驱动模式下空操作忽略。 */
  collect(factories: readonly ExtensionFactory[]): this {
    const fakePi = {
      registerTool: (def: RawToolDef) => this.registerTool(def),
      on: () => undefined,
    };
    for (const factory of factories) {
      factory(fakePi as never);
    }
    return this;
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  get(name: string): HarvestedTool | undefined {
    return this.tools.get(name);
  }

  listSummaries(): Array<{ name: string; label?: string; description: string }> {
    return [...this.tools.values()].map((t) => ({
      name: t.name,
      ...(t.label ? { label: t.label } : {}),
      description: firstSentence(t.description),
    }));
  }

  names(): string[] {
    return [...this.tools.keys()];
  }

  async execute(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpToolResult> {
    const tool = this.tools.get(name);
    if (!tool) {
      throw new Error(`未找到已注册的工作区子工具: ${name}`);
    }
    return tool.execute(args, signal);
  }
}

/** 截取首行/首句摘要，控制 project_context 上下文体积避免撑爆外部 Agent 窗口。 */
export function firstSentence(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= 140) return clean;
  const cut = clean.slice(0, 140);
  const stopIdx = Math.max(cut.lastIndexOf("。"), cut.lastIndexOf(". "));
  return stopIdx >= 40 ? cut.slice(0, stopIdx + 1) : `${cut}…`;
}

/** 已知纯只读工作区子工具集合；其余工具均视为可能变更工程并触发写锁与预览刷新广播。 */
const READONLY_WORKSPACE_TOOLS = new Set([
  "inpaint_list_history",
  "video_analyze",
  "video_measure_motion",
  "psd_inspect",
  "psd_diff",
  "decompose_accelerators_health",
  "decompose_audit_l2d",
  "decompose_inspect_layer",
  "decompose_verify_rsi",
  "decompose_pose_stress_rsi",
  "session_images_list",
  "read_skill",
  "spine_inspect",
  "spine_rig_guide",
  "spine_motion_guide",
  "spine_history",
  "spine_stress_check",
  "spine_motion_rsi",
  "spine_compare_reference_sheet",
  "spine_audit_motion_frames",
  "spine_diagnose_frame",
  "spine_reference_inspect",
  "spine_analyze_video",
  "l2d_get_context",
  "l2d_inspect",
  "l2d_tool_schema",
  "l2d_ghost_preview",
  "l2d_render_frame",
  "l2d_render_pose_grid",
  "l2d_render_region",
  "l2d_analyze_motion",
  "l2d_roundtrip_compare",
  "editor_get_context",
  "editor_inspect",
  "editor_validate",
  "editor_render_frame",
  "editor_render_motion_sheet",
]);

/** 解析面向前端阶段提示与写锁判断的规范操作名。 */
export function resolveEffectiveToolName(tool: string, _args: Record<string, unknown>): string {
  return tool.trim();
}

/** 判断某次子工具调用是否可能修改工程状态，决定是否加写锁并在成功后广播 project_updated。 */
export function isMutatingProjectTool(tool: string, args: Record<string, unknown>): boolean {
  const effective = resolveEffectiveToolName(tool, args);
  if (READONLY_WORKSPACE_TOOLS.has(effective)) return false;
  if (effective === "l2d_weight_ops" && Array.isArray(args.ops)) {
    const hasMut = args.ops.some(
      (op) => op && typeof op === "object" && (op as Record<string, unknown>).action !== "list_weight_maps" && (op as Record<string, unknown>).dryRun !== true,
    );
    if (!hasMut) return false;
  }
  if (effective === "l2d_curve_ops" && Array.isArray(args.ops)) {
    const readonlyCurve = new Set(["inspect", "check_loop", "get_curve", "layer_list"]);
    const hasMut = args.ops.some(
      (op) =>
        op &&
        typeof op === "object" &&
        !readonlyCurve.has(String((op as Record<string, unknown>).action ?? "")) &&
        (op as Record<string, unknown>).dryRun !== true,
    );
    if (!hasMut) return false;
  }
  if (effective === "l2d_sculpt_ops" && Array.isArray(args.ops)) {
    const hasMut = args.ops.some(
      (op) =>
        op &&
        typeof op === "object" &&
        (op as Record<string, unknown>).action !== "list_inheritance" &&
        (op as Record<string, unknown>).dryRun !== true,
    );
    if (!hasMut) return false;
  }
  if (effective === "l2d_path_ops" && Array.isArray(args.ops)) {
    const readonlyPath = new Set(["preview_path", "list_paths"]);
    const hasMut = args.ops.some(
      (op) =>
        op &&
        typeof op === "object" &&
        !readonlyPath.has(String((op as Record<string, unknown>).action ?? "")) &&
        (op as Record<string, unknown>).dryRun !== true,
    );
    if (!hasMut) return false;
  }
  if (effective === "l2d_deformer_ops" && Array.isArray(args.ops)) {
    const readonlyDef = new Set(["detect_joint", "inspect_joint", "solve_ik"]);
    const hasMut = args.ops.some(
      (op) =>
        op &&
        typeof op === "object" &&
        !readonlyDef.has(String((op as Record<string, unknown>).action ?? "")) &&
        (op as Record<string, unknown>).dryRun !== true,
    );
    if (!hasMut) return false;
  }
  if (effective === "l2d_mesh_ops" && Array.isArray(args.ops)) {
    const readonlyMesh = new Set(["detect_seam", "preview_glue_stress"]);
    const hasMut = args.ops.some(
      (op) =>
        op &&
        typeof op === "object" &&
        !readonlyMesh.has(String((op as Record<string, unknown>).action ?? "")) &&
        (op as Record<string, unknown>).dryRun !== true,
    );
    if (!hasMut) return false;
  }
  if (effective === "l2d_physics_ops" && Array.isArray(args.ops)) {
    const readonlyPhys = new Set(["detect_conflicts", "debug_simulate"]);
    const hasMut = args.ops.some(
      (op) =>
        op &&
        typeof op === "object" &&
        !readonlyPhys.has(String((op as Record<string, unknown>).action ?? "")) &&
        (op as Record<string, unknown>).dryRun !== true,
    );
    if (!hasMut) return false;
  }
  if (effective === "l2d_variant_ops" && Array.isArray(args.ops)) {
    const readonlyVariant = new Set([
      "list_expressions",
      "eval_expression",
      "get_pose",
      "resolve_pose",
      "list_hit_areas",
    ]);
    const hasMut = args.ops.some(
      (op) =>
        op &&
        typeof op === "object" &&
        !readonlyVariant.has(String((op as Record<string, unknown>).action ?? "")) &&
        (op as Record<string, unknown>).dryRun !== true,
    );
    if (!hasMut) return false;
  }
  if (effective === "l2d_transaction") {
    if (args.action === "status" || args.action === "validate") return false;
  }
  if (effective === "l2d_camera_ops") {
    if (args.action === "list_cameras" || args.action === "preview_pose") return false;
  }
  if (effective === "l2d_render_video") {
    if (args.action === "status" || args.action === "list" || args.action === "cancel") {
      return false;
    }
  }
  return true;
}
