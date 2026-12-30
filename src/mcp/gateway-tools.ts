import type { McpToolDef } from "./types";

export const DEFAULT_SYNC_TIMEOUT_MS = 120_000;
export const MIN_TIMEOUT_MS = 1_000;
export const MAX_TIMEOUT_MS = 600_000;
export const MAX_BATCH_SCHEMAS = 20;

/** 网关暴露的精简核心工具集，避免将数十个底层操作直接塞入外部 Agent 上下文窗口。 */
export const GATEWAY_TOOLS: readonly McpToolDef[] = [
  {
    name: "library_list",
    description: "列出素材库与内置示例条目（精简元数据：id/name/kind/example/defaultEngine/hasEditable），支持按 kind/example_only/query 过滤。",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["psd", "live2d", "spine"], description: "可选：按资源类型过滤" },
        example_only: { type: "boolean", description: "可选：仅列出内置示例" },
        query: { type: "string", description: "可选：按名称或 ID 关键词过滤（不区分大小写）" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "project_create",
    description:
      "创建新建模工程。支持四种互斥输入源：asset_id（从素材库/示例创建）、file_path（本地绝对路径）、file_base64（Base64 编码内容，需配合 file_name）、file_url（远程或局域网 HTTP/HTTPS 地址）。直接上传支持 .png/.jpg/.webp/.psd/.cmo3（单文件上限 500MB）。",
    inputSchema: {
      type: "object",
      properties: {
        asset_id: { type: "string", description: "素材库或示例条目 ID（来自 library_list）" },
        file_path: { type: "string", description: "本地文件绝对路径（支持 .png/.jpg/.webp/.psd/.cmo3）" },
        file_base64: { type: "string", description: "Base64 编码的文件内容（支持纯 Base64 或 data URI，需配合 file_name）" },
        file_url: { type: "string", description: "文件 HTTP/HTTPS 下载地址（支持内网/局域网地址）" },
        file_name: { type: "string", description: "文件名（含扩展名）；使用 file_base64 时必填，file_path/file_url 时可选覆盖" },
        mode: { type: "string", enum: ["input", "copy"], description: "建项模式：input（默认）或 copy（仅 asset_id 复制 .cmo3 工程时可用）" },
        engine: { type: "string", enum: ["live2d-editor", "spine-editor"], description: "建模引擎：live2d-editor（默认）或 spine-editor" },
        empty: { type: "boolean", description: "可选：不提供输入文件时设为 true 创建空白编辑器工程" },
        name: { type: "string", description: "可选新工程名称；省略时使用素材原名或文件名" },
        rig_strategy: { type: "string", description: "可选建模策略 ID" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "project_list",
    description: "列出全部建模工程及其引擎类型、输入源类型、建模策略、激活状态与当前运行/忙碌状态。",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "project_clone",
    description:
      "克隆已有工程并生成新 project_id。mode 默认 source_only（仅复制原始 PSD/输入素材与附件，不继承历史建模修改且不改动源工程）；mode=full 复制完整当前工程进度。",
    inputSchema: {
      type: "object",
      properties: {
        source_project_id: { type: "string", description: "源工程 ID" },
        name: { type: "string", description: "可选新工程名称；省略时基于源工程名自动命名" },
        mode: {
          type: "string",
          enum: ["source_only", "full"],
          description: "克隆模式：source_only（默认，干净重做）或 full（完整工程副本）",
        },
      },
      required: ["source_project_id"],
      additionalProperties: false,
    },
  },
  {
    name: "project_context",
    description:
      "按需激活目标工程运行时，默认返回轻量首包（工程元数据、counts、精简核心约束与工作区工具索引）。需完整图层/提示词时通过 include 按需拉取。",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "string", description: "目标工程 ID" },
        include: {
          type: "array",
          items: { type: "string", enum: ["layers", "layers_with_bounds", "parameters", "ops", "prompt"] },
          description: "可选按需展开区块：layers（不含 bounds）、layers_with_bounds、parameters、ops、prompt",
        },
        layer_group: { type: "string", description: "可选：展开 layers 时按分组前缀过滤（如 '头发' 或 '(root)'）" },
        layer_query: { type: "string", description: "可选：展开 layers 时按图层名/ID/路径子串过滤" },
      },
      required: ["project_id"],
      additionalProperties: false,
    },
  },
  {
    name: "tool_schema",
    description: "按名称读取单个或多个工作区子工具的完整 JSON Schema 与字段说明（推荐用 tools 数组一次批量查询以减少往返）。",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "string", description: "目标工程 ID" },
        tool: { type: "string", description: "单个子工具名（与 tools 二选一）" },
        tools: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: MAX_BATCH_SCHEMAS,
          description: "批量查询多个工具名（最多 20 个，与 tool 二选一）",
        },
        compact: {
          type: "boolean",
          description: "是否裁剪超长描述与超大联合体/深层嵌套（默认 true，防止 workspace_apply_edits 等超大 schema 撑爆上下文；设 false 返回原始全量）",
        },
      },
      required: ["project_id"],
      additionalProperties: false,
    },
  },
  {
    name: "project_call",
    description:
      "在目标工程上调用任意工作区子工具（l2d_*/editor_*/decompose_*/video_*）。默认透传 PNG 为 ImageContent，传 include_images:false 可省略图片以节省视觉 Token。",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "string", description: "目标工程 ID" },
        tool: { type: "string", description: "要调用的子工具名" },
        args: { type: "object", description: "传给子工具或 psd2live 操作的参数对象（默认 {}）" },
        async: { type: "boolean", description: "为 true 时立即返回 job_id 在后台执行，后续用 job_wait 取回结果与图片" },
        include_images: { type: "boolean", description: "是否内联返回的 PNG ImageContent（默认 true；纯数据调用可设 false 省 Token）" },
        timeout_ms: {
          type: "integer",
          minimum: MIN_TIMEOUT_MS,
          maximum: MAX_TIMEOUT_MS,
          description: "同步等待上限毫秒数（默认 120000，最高 600000）；超时后不中止任务而是返回 job_id",
        },
      },
      required: ["project_id", "tool"],
      additionalProperties: false,
    },
  },
  {
    name: "job_wait",
    description: "等待异步任务完成并返回最终结果与所有生成的 ImageContent 图片；未完成时返回当前运行进度。",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "由 project_call 返回的异步任务 ID" },
        timeout_ms: {
          type: "integer",
          minimum: MIN_TIMEOUT_MS,
          maximum: MAX_TIMEOUT_MS,
          description: "本次等待上限毫秒数（默认 120000，最高 600000）",
        },
      },
      required: ["job_id"],
      additionalProperties: false,
    },
  },
  {
    name: "job_cancel",
    description: "取消一个正在运行的异步任务。",
    inputSchema: {
      type: "object",
      properties: {
        job_id: { type: "string", description: "异步任务 ID" },
      },
      required: ["job_id"],
      additionalProperties: false,
    },
  },
  {
    name: "skill_list",
    description: "列出工作台内置的全局专业技能目录（config/skills）。",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "skill_read",
    description: "按名称读取指定全局技能的完整 SKILL.md 规范正文。",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "全局技能名称" },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
];
