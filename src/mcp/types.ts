/** MCP 协议文本内容块。 */
export interface McpTextContent {
  type: "text";
  text: string;
}

/** MCP 协议图片内容块（Base64 编码），用于外部 Agent 视觉自检（RSI）。 */
export interface McpImageContent {
  type: "image";
  data: string;
  mimeType: string;
}

export type McpContentBlock = McpTextContent | McpImageContent;

/** MCP tools/call 返回结构。 */
export interface McpToolResult {
  content: McpContentBlock[];
  isError?: boolean;
}

/** MCP tools/list 单条工具定义。 */
export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** 标准 JSON-RPC 2.0 请求对象。 */
export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
}

/** 标准 JSON-RPC 2.0 错误对象。 */
export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

/** 标准 JSON-RPC 2.0 响应对象。 */
export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: JsonRpcError;
}

/** 从现有扩展零改写采集到的工作区子工具契约。 */
export interface HarvestedTool {
  name: string;
  label?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  execute(args: Record<string, unknown>, signal?: AbortSignal): Promise<McpToolResult>;
}

/** 异步长任务运行状态。 */
export type McpJobStatus = "running" | "completed" | "failed" | "cancelled";

/** 供网关序列化返回的异步任务状态快照。 */
export interface McpJobSnapshot {
  job_id: string;
  label: string;
  status: McpJobStatus;
  progress: string;
  started_at: number;
  finished_at: number | null;
  elapsed_ms: number;
  error?: string;
}

/** 项目克隆模式：source_only 仅拷贝原始输入源用于干净重做，full 复制完整当前工程。 */
export type CloneMode = "source_only" | "full";
