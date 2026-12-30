import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";

interface ParsedCli {
  positional: string[];
  flags: Map<string, string>;
  bools: Set<string>;
}

interface McpContentItem {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
}

interface McpCallReply {
  content?: McpContentItem[];
  isError?: boolean;
}

interface JsonRpcReply {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code: number; message: string };
}

const VALUE_FLAGS = new Set([
  "url",
  "token",
  "token-file",
  "out-dir",
  "timeout-ms",
  "name",
  "mode",
  "engine",
  "kind",
  "query",
  "include",
  "layer-group",
  "layer-query",
  "rig-strategy",
  "args-file",
]);

/** 解析命令行参数，支持 --flag value 与 --flag=value 两种写法，避免位置参数与选项混淆。 */
export function parseMcpCliArgs(argv: string[]): ParsedCli {
  const positional: string[] = [];
  const flags = new Map<string, string>();
  const bools = new Set<string>();

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]!;
    if (raw === "-h" || raw === "--help") {
      bools.add("help");
      continue;
    }
    if (!raw.startsWith("--")) {
      positional.push(raw);
      continue;
    }
    const stripped = raw.slice(2);
    const eq = stripped.indexOf("=");
    if (eq >= 0) {
      const k = stripped.slice(0, eq);
      const v = stripped.slice(eq + 1);
      flags.set(k, v);
      continue;
    }
    if (VALUE_FLAGS.has(stripped)) {
      const next = argv[i + 1];
      if (next === undefined) {
        throw new Error(`参数 --${stripped} 缺少值`);
      }
      flags.set(stripped, next);
      i++;
      continue;
    }
    bools.add(stripped);
  }
  return { positional, flags, bools };
}

/**
 * 标准 Streamable HTTP MCP 2025-03-26 客户端，
 * 负责 initialize 握手、会话头透传、tools/list 与 tools/call 调用以及退出时清理会话。
 */
export class StreamableMcpClient {
  private sessionId: string | null = null;
  private seq = 0;

  constructor(
    private readonly url: string,
    private readonly token?: string,
  ) {}

  async initialize(): Promise<unknown> {
    const res = await this.rpc("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "live2d-agent-mcp-cli", version: "1.0.0" },
    });
    await this.notify("notifications/initialized");
    return res;
  }

  async listTools(): Promise<unknown> {
    return this.rpc("tools/list", {});
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpCallReply> {
    return (await this.rpc("tools/call", { name, arguments: args })) as McpCallReply;
  }

  async close(): Promise<void> {
    if (!this.sessionId) return;
    const headers: Record<string, string> = { "Mcp-Session-Id": this.sessionId };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    await fetch(this.url, { method: "DELETE", headers }).catch(() => undefined);
    this.sessionId = null;
  }

  private async notify(method: string, params?: unknown): Promise<void> {
    const payload = params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params };
    await this.post(payload);
  }

  private async rpc(method: string, params: unknown): Promise<unknown> {
    const payload = { jsonrpc: "2.0", id: ++this.seq, method, params };
    const reply = await this.post(payload);
    if (!reply) throw new Error(`MCP ${method} 未返回 JSON-RPC 响应`);
    if (reply.error) {
      throw new Error(`MCP ${method} 错误 (${reply.error.code}): ${reply.error.message}`);
    }
    return reply.result;
  }

  private async post(body: unknown): Promise<JsonRpcReply | null> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;
    const res = await fetch(this.url, { method: "POST", headers, body: JSON.stringify(body) });
    const sid = res.headers.get("Mcp-Session-Id");
    if (sid) this.sessionId = sid;
    if (!res.ok) {
      const detail = await res.text();
      throw new Error(`MCP HTTP ${res.status}: ${detail}`);
    }
    if (res.status === 202) return null;
    const text = await res.text();
    if (!text.trim()) return null;
    const contentType = res.headers.get("Content-Type") ?? "";
    if (!contentType.includes("text/event-stream")) {
      return JSON.parse(text) as JsonRpcReply;
    }
    let last: JsonRpcReply | null = null;
    for (const line of text.split("\n")) {
      if (!line.startsWith("data:")) continue;
      const msg = JSON.parse(line.slice(5).trim()) as JsonRpcReply;
      if (msg && "id" in msg) last = msg;
    }
    return last;
  }
}

function extForMime(mimeType: string | undefined): string {
  const lower = (mimeType ?? "image/png").toLowerCase();
  if (lower.includes("jpeg") || lower.includes("jpg")) return "jpg";
  if (lower.includes("webp")) return "webp";
  return "png";
}

/** 将 MCP tools/call 返回的全部 ImageContent 落盘为本地图片，便于外部 Agent 用 read_file 做视觉自检。 */
export async function saveResultImages(
  reply: McpCallReply,
  outDir: string,
  stamp = Date.now(),
): Promise<{ texts: string[]; savedImages: string[]; isError: boolean }> {
  const items = Array.isArray(reply.content) ? reply.content : [];
  const texts: string[] = [];
  const savedImages: string[] = [];
  const absDir = resolve(outDir);
  let imgIndex = 0;

  for (const item of items) {
    if (item.type === "text" && typeof item.text === "string") {
      texts.push(item.text);
    } else if (item.type === "image" && typeof item.data === "string" && item.data.length > 0) {
      imgIndex++;
      await mkdir(absDir, { recursive: true });
      const ext = extForMime(item.mimeType);
      const filePath = join(absDir, `${stamp}-${imgIndex}.${ext}`);
      const bytes = Buffer.from(item.data, "base64");
      await Bun.write(filePath, bytes);
      savedImages.push(filePath);
    }
  }
  return { texts, savedImages, isError: Boolean(reply.isError) };
}

async function readJsonArgs(rawJson: string | undefined, argsFile: string | undefined): Promise<Record<string, unknown>> {
  let raw = rawJson;
  if (argsFile) {
    raw = argsFile === "-" ? await Bun.stdin.text() : await Bun.file(argsFile).text();
  } else if (raw && raw.startsWith("@")) {
    const filePath = raw.slice(1).trim();
    if (!filePath) throw new Error("参数 @file 路径不能为空");
    raw = filePath === "-" ? await Bun.stdin.text() : await Bun.file(filePath).text();
  }
  if (!raw || !raw.trim()) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("工具参数必须是 JSON 对象");
  }
  return parsed as Record<string, unknown>;
}

function parseOptionalInt(raw: string | undefined, flagName: string): number | undefined {
  if (raw === undefined) return undefined;
  const num = Number(raw);
  if (!Number.isInteger(num) || num <= 0) {
    throw new Error(`参数 --${flagName} 必须是正整数`);
  }
  return num;
}

/** 从权限受控的本地文件读取 MCP Bearer 令牌；缺失或为空时显式失败且绝不打印密钥内容。 */
export async function readTokenFile(filePath: string): Promise<string> {
  const clean = filePath.trim();
  if (!clean) throw new Error("参数 --token-file 不能为空");
  const file = Bun.file(clean);
  if (!(await file.exists())) {
    throw new Error(`MCP 令牌文件不存在: ${clean}`);
  }
  const token = (await file.text()).trim();
  if (!token) {
    throw new Error(`MCP 令牌文件为空: ${clean}`);
  }
  return token;
}

function printHelp(): void {
  const lines = [
    "用法: bun run scripts/mcp-cli.ts [全局选项] <子命令> [参数]",
    "",
    "全局选项:",
    "  --url <endpoint>        MCP 端点（默认 $LIVE2D_MCP_URL 或 http://127.0.0.1:10800/mcp）",
    "  --token <bearer>        Bearer 令牌（默认 $LIVE2D_MCP_TOKEN）",
    "  --token-file <path>     从本地文件读取 Bearer 令牌（与 --token 互斥，避免命令行暴露密钥）",
    "  --out-dir <dir>         ImageContent 图片自动保存目录（默认 ./tmp/mcp-images）",
    "  --timeout-ms <ms>       同步等待上限毫秒数（用于 run / wait）",
    "  --args-file <path|->    从文件或 stdin 读取 JSON 参数（适用于大载荷动作曲线）",
    "",
    "子命令:",
    "  tools                                              列出 MCP 网关工具",
    "  call <mcp_tool> ['<json>']                         调用任意 MCP 网关工具",
    "  library [--kind psd|live2d|spine] [--example-only] [--query <q>]  等价于 library_list",
    "  create <asset_id> [--mode input|copy] [--engine live2d|spine] [--name <n>]  等价于 project_create",
    "  list                                               等价于 project_list",
    "  clone <source_id> [--name <n>] [--mode source_only|full]  等价于 project_clone",
    "  context <project_id> [--include a,b] [--layer-group <g>] [--layer-query <q>]  等价于 project_context",
    "  schema <project_id> <sub_tool> [sub_tool2...]      等价于 tool_schema（支持批量）",
    "  run <project_id> <sub_tool> ['<json>'] [--async] [--no-images]  等价于 project_call",
    "  wait <job_id>                                      等价于 job_wait",
    "  cancel <job_id>                                    等价于 job_cancel",
    "  skills                                             等价于 skill_list",
    "  skill <name>                                       等价于 skill_read",
  ];
  console.log(lines.join("\n"));
}

async function main(): Promise<void> {
  const parsed = parseMcpCliArgs(Bun.argv.slice(2));
  const [cmd, ...rest] = parsed.positional;
  if (parsed.bools.has("help") || !cmd) {
    printHelp();
    process.exit(cmd ? 0 : 1);
  }

  const url = parsed.flags.get("url") ?? process.env.LIVE2D_MCP_URL ?? "http://127.0.0.1:10800/mcp";
  const rawToken = parsed.flags.get("token");
  const tokenFile = parsed.flags.get("token-file");
  if (rawToken !== undefined && tokenFile !== undefined) {
    throw new Error("不能同时指定 --token 与 --token-file");
  }
  const token = tokenFile !== undefined ? await readTokenFile(tokenFile) : (rawToken ?? process.env.LIVE2D_MCP_TOKEN);
  const outDir = parsed.flags.get("out-dir") ?? "./tmp/mcp-images";
  const timeoutMs = parseOptionalInt(parsed.flags.get("timeout-ms"), "timeout-ms");
  const argsFile = parsed.flags.get("args-file");

  const client = new StreamableMcpClient(url, token);
  await client.initialize();
  try {
    if (cmd === "tools") {
      const tools = await client.listTools();
      console.log(JSON.stringify(tools, null, 2));
      return;
    }

    let toolName: string;
    let toolArgs: Record<string, unknown>;

    switch (cmd) {
      case "call": {
        const target = rest[0];
        if (!target) throw new Error("call 需要 <mcp_tool>");
        toolName = target;
        toolArgs = await readJsonArgs(rest[1], argsFile);
        break;
      }
      case "library": {
        const kind = parsed.flags.get("kind");
        const query = parsed.flags.get("query");
        const exampleOnly = parsed.bools.has("example-only");
        toolName = "library_list";
        toolArgs = {
          ...(kind ? { kind } : {}),
          ...(query ? { query } : {}),
          ...(exampleOnly ? { example_only: true } : {}),
        };
        break;
      }
      case "create": {
        const assetId = rest[0];
        if (!assetId) throw new Error("create 需要 <asset_id>");
        const mode = parsed.flags.get("mode");
        const engine = parsed.flags.get("engine");
        const name = parsed.flags.get("name");
        const rigStrategy = parsed.flags.get("rig-strategy");
        toolName = "project_create";
        toolArgs = {
          asset_id: assetId,
          ...(mode ? { mode } : {}),
          ...(engine ? { engine } : {}),
          ...(name ? { name } : {}),
          ...(rigStrategy ? { rig_strategy: rigStrategy } : {}),
        };
        break;
      }
      case "list": {
        toolName = "project_list";
        toolArgs = {};
        break;
      }
      case "clone": {
        const srcId = rest[0];
        if (!srcId) throw new Error("clone 需要 <source_project_id>");
        const name = parsed.flags.get("name");
        const mode = parsed.flags.get("mode");
        toolName = "project_clone";
        toolArgs = {
          source_project_id: srcId,
          ...(name ? { name } : {}),
          ...(mode ? { mode } : {}),
        };
        break;
      }
      case "context": {
        const projectId = rest[0];
        if (!projectId) throw new Error("context 需要 <project_id>");
        const rawInclude = parsed.flags.get("include");
        const include = rawInclude ? rawInclude.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
        const layerGroup = parsed.flags.get("layer-group");
        const layerQuery = parsed.flags.get("layer-query");
        toolName = "project_context";
        toolArgs = {
          project_id: projectId,
          ...(include && include.length > 0 ? { include } : {}),
          ...(layerGroup ? { layer_group: layerGroup } : {}),
          ...(layerQuery ? { layer_query: layerQuery } : {}),
        };
        break;
      }
      case "schema": {
        const projectId = rest[0];
        const subTools = rest.slice(1);
        if (!projectId || subTools.length === 0) throw new Error("schema 需要 <project_id> <sub_tool> [sub_tool2...]");
        const rawSchema = parsed.bools.has("raw");
        toolName = "tool_schema";
        toolArgs = {
          project_id: projectId,
          ...(subTools.length === 1 ? { tool: subTools[0] } : { tools: subTools }),
          ...(rawSchema ? { compact: false } : {}),
        };
        break;
      }
      case "run": {
        const projectId = rest[0];
        const subTool = rest[1];
        if (!projectId || !subTool) throw new Error("run 需要 <project_id> <sub_tool> ['<json>']");
        const subArgs = await readJsonArgs(rest[2], argsFile);
        const isAsync = parsed.bools.has("async");
        const noImages = parsed.bools.has("no-images");
        toolName = "project_call";
        toolArgs = {
          project_id: projectId,
          tool: subTool,
          args: subArgs,
          ...(isAsync ? { async: true } : {}),
          ...(noImages ? { include_images: false } : {}),
          ...(timeoutMs !== undefined ? { timeout_ms: timeoutMs } : {}),
        };
        break;
      }
      case "wait": {
        const jobId = rest[0];
        if (!jobId) throw new Error("wait 需要 <job_id>");
        toolName = "job_wait";
        toolArgs = {
          job_id: jobId,
          ...(timeoutMs !== undefined ? { timeout_ms: timeoutMs } : {}),
        };
        break;
      }
      case "cancel": {
        const jobId = rest[0];
        if (!jobId) throw new Error("cancel 需要 <job_id>");
        toolName = "job_cancel";
        toolArgs = { job_id: jobId };
        break;
      }
      case "skills": {
        toolName = "skill_list";
        toolArgs = {};
        break;
      }
      case "skill": {
        const skillName = rest[0];
        if (!skillName) throw new Error("skill 需要 <name>");
        toolName = "skill_read";
        toolArgs = { name: skillName };
        break;
      }
      default:
        throw new Error(`未知子命令: ${cmd}`);
    }

    const reply = await client.callTool(toolName, toolArgs);
    const saved = await saveResultImages(reply, outDir);
    const out = {
      isError: saved.isError,
      savedImages: saved.savedImages,
      texts: saved.texts,
    };
    if (saved.savedImages.length === 0 && saved.texts.length === 1) {
      console.log(saved.texts[0]);
    } else {
      console.log(JSON.stringify(out, null, 2));
    }
    if (saved.isError) {
      process.exitCode = 1;
    }
  } finally {
    await client.close();
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
