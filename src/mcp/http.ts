import { timingSafeEqual } from "node:crypto";
import type { AppConfig } from "../config";
import type { Logger } from "../log";
import { ProjectBusyError } from "../session/service";
import { SessionNotFound } from "../session/store";
import { McpGateway, McpParamError } from "./gateway";
import { resolveEffectiveToolName } from "./tool-collector";
import type { JsonRpcRequest, JsonRpcResponse } from "./types";
import { APP_VERSION } from "../version";

const PROTOCOL_VERSION = "2025-03-26";

export interface McpHttpDeps {
  cfg: AppConfig;
  gateway: McpGateway;
  log: Logger;
}

interface HttpServerLike {
  timeout(req: Request, seconds: number): void;
}

/** 使用定长比对验证 Bearer Token，避免按字节短路泄露密钥信息。 */
function secureTokenMatch(actual: string, expected: string): boolean {
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * 鉴权门禁：
 * - 配置了 mcp.token 时，强制要求 `Authorization: Bearer <token>`；
 * - 未配置 mcp.token 时，不走鉴权直接放行。
 */
export function authorizeMcpRequest(
  req: Request,
  configuredToken: string | undefined,
): Response | null {
  if (configuredToken !== undefined && configuredToken.length > 0) {
    const header = req.headers.get("authorization") ?? "";
    const prefix = "Bearer ";
    if (!header.startsWith(prefix)) {
      return Response.json(
        { error: "访问 /mcp 需要 Authorization: Bearer <token>" },
        { status: 401, headers: { "WWW-Authenticate": "Bearer" } },
      );
    }
    const provided = header.slice(prefix.length);
    if (!secureTokenMatch(provided, configuredToken)) {
      return Response.json(
        { error: "MCP Bearer Token 无效" },
        { status: 401, headers: { "WWW-Authenticate": "Bearer" } },
      );
    }
    return null;
  }

  return null;
}

function rpcOk(id: string | number | null, result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

function rpcErr(id: string | number | null, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

/**
 * 在现有 Bun HTTP 服务上挂载标准 Streamable HTTP MCP 2025-03-26 端点（POST / DELETE /mcp）。
 * 关闭单请求空闲超时以支持长耗时建模与导出工具调用。
 */
export function mcpRoutes(deps: McpHttpDeps) {
  const { cfg, gateway, log } = deps;
  const sessions = new Set<string>();

  async function dispatchRpc(
    msg: JsonRpcRequest,
    outHeaders: Record<string, string>,
  ): Promise<JsonRpcResponse | null> {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      return rpcErr(msg?.id ?? null, -32600, "无效的 JSON-RPC 2.0 请求");
    }
    const hasId = msg.id !== undefined;
    const id = msg.id ?? null;

    if (msg.method === "notifications/initialized" || msg.method.startsWith("notifications/")) {
      return null;
    }
    if (!hasId) {
      return null;
    }

    if (msg.method === "initialize") {
      const sid = crypto.randomUUID();
      sessions.add(sid);
      outHeaders["Mcp-Session-Id"] = sid;
      return rpcOk(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "live2d-agent-mcp", version: APP_VERSION },
      });
    }

    if (msg.method === "ping") {
      return rpcOk(id, {});
    }

    if (msg.method === "tools/list") {
      return rpcOk(id, { tools: gateway.listGatewayTools() });
    }

    if (msg.method === "tools/call") {
      const params = msg.params as { name?: unknown; arguments?: unknown } | undefined;
      if (!params || typeof params !== "object" || typeof params.name !== "string" || !params.name.trim()) {
        return rpcErr(id, -32602, "tools/call 缺少非空字符串 params.name");
      }
      const toolName = params.name.trim();
      const rawArgs = params.arguments as Record<string, unknown> | undefined;
      const callMeta: Record<string, unknown> = { tool: toolName };
      if (toolName === "project_call" && rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
        if (typeof rawArgs.project_id === "string" && rawArgs.project_id.trim()) {
          callMeta.projectId = rawArgs.project_id.trim();
        }
        if (typeof rawArgs.tool === "string" && rawArgs.tool.trim()) {
          const subArgs =
            rawArgs.args && typeof rawArgs.args === "object" && !Array.isArray(rawArgs.args)
              ? (rawArgs.args as Record<string, unknown>)
              : {};
          callMeta.subTool = resolveEffectiveToolName(rawArgs.tool, subArgs);
        }
      }
      const t0 = performance.now();
      try {
        const res = await gateway.callGatewayTool(toolName, params.arguments);
        const errSnippet = res.isError
          ? res.content.find((c) => c.type === "text")?.text?.replace(/\s+/g, " ").slice(0, 240)
          : undefined;
        log.info("MCP 工具调用完成", {
          ...callMeta,
          isError: Boolean(res.isError),
          ...(errSnippet ? { error: errSnippet } : {}),
          ms: Math.round(performance.now() - t0),
        });
        return rpcOk(id, res);
      } catch (err) {
        if (err instanceof McpParamError) {
          return rpcErr(id, -32602, err.message);
        }
        const errMsg = err instanceof Error ? err.message : String(err);
        const codeTag =
          err instanceof ProjectBusyError ? "PROJECT_BUSY" : err instanceof SessionNotFound ? "PROJECT_NOT_FOUND" : "TOOL_ERROR";
        log.warn("MCP 工具调用异常", { ...callMeta, code: codeTag, error: errMsg, ms: Math.round(performance.now() - t0) });
        return rpcOk(id, {
          isError: true,
          content: [{ type: "text", text: JSON.stringify({ error: errMsg, code: codeTag }, null, 2) }],
        });
      }
    }

    return rpcErr(id, -32601, `不支持的 MCP 方法: ${msg.method}`);
  }

  return {
    "/mcp": {
      POST: async (req: Request, srv: HttpServerLike): Promise<Response> => {
        srv.timeout(req, 0);
        const authErr = authorizeMcpRequest(req, cfg.mcp?.token);
        if (authErr) return authErr;

        let parsed: unknown;
        try {
          parsed = await req.json();
        } catch {
          return Response.json(rpcErr(null, -32700, "请求体不是合法 JSON"), { status: 400 });
        }

        const outHeaders: Record<string, string> = { "Cache-Control": "no-store" };
        if (Array.isArray(parsed)) {
          if (parsed.length === 0) {
            return Response.json(rpcErr(null, -32600, "空的 JSON-RPC 批处理请求"), { status: 400 });
          }
          const responses: JsonRpcResponse[] = [];
          for (const item of parsed) {
            const reply = await dispatchRpc(item as JsonRpcRequest, outHeaders);
            if (reply) responses.push(reply);
          }
          if (responses.length === 0) {
            return new Response(null, { status: 202, headers: outHeaders });
          }
          return Response.json(responses, { headers: outHeaders });
        }

        const reply = await dispatchRpc(parsed as JsonRpcRequest, outHeaders);
        if (!reply) {
          return new Response(null, { status: 202, headers: outHeaders });
        }
        return Response.json(reply, { headers: outHeaders });
      },
      DELETE: async (req: Request): Promise<Response> => {
        const authErr = authorizeMcpRequest(req, cfg.mcp?.token);
        if (authErr) return authErr;
        const sid = req.headers.get("mcp-session-id");
        if (sid) sessions.delete(sid);
        return new Response(null, { status: 204 });
      },
    },
  };
}
