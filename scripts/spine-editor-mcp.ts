#!/usr/bin/env bun

export const DEFAULT_LIVE2D_MCP_URL = "http://127.0.0.1:10800/mcp";

interface JsonRpcEnvelope {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface StdioHttpMcpBridgeOptions {
  url?: string;
  token?: string;
  fetchFn?: typeof fetch;
}

function makeRpcError(id: string | number | null, code: number, message: string): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id,
    error: { code, message },
  });
}

function parseSseJsonBody(rawText: string): unknown {
  const dataLines: string[] = [];
  for (const line of rawText.split(/\r?\n/)) {
    if (line.startsWith("data:")) {
      const chunk = line.slice(5).trim();
      if (chunk && chunk !== "[DONE]") {
        dataLines.push(chunk);
      }
    }
  }
  if (dataLines.length === 0) return null;
  if (dataLines.length === 1) return JSON.parse(dataLines[0]!);
  return JSON.parse(dataLines.join("\n"));
}

/**
 * 标准 MCP stdio ↔ Streamable HTTP JSON-RPC 2.0 透传桥接器：
 * - 维护 Mcp-Session-Id 会话头与可选 Bearer Token；
 * - 完整透传 initialize / tools/list / tools/call 请求与文本/图片（ImageContent）内容块；
 * - 严格保持换行分隔单行 JSON 输出到 stdout，所有诊断信息仅写 stderr。
 */
export class StdioHttpMcpBridge {
  readonly url: string;
  private readonly token?: string;
  private readonly fetchFn: typeof fetch;
  private sessionId: string | null = null;

  constructor(opts: StdioHttpMcpBridgeOptions = {}) {
    this.url = opts.url?.trim() || process.env.LIVE2D_MCP_URL?.trim() || DEFAULT_LIVE2D_MCP_URL;
    const rawToken = opts.token !== undefined ? opts.token : process.env.LIVE2D_MCP_TOKEN;
    this.token = rawToken?.trim() ? rawToken.trim() : undefined;
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  get currentSessionId(): string | null {
    return this.sessionId;
  }

  async forwardLine(rawLine: string): Promise<string | null> {
    const trimmed = rawLine.trim();
    if (!trimmed) return null;

    let parsed: JsonRpcEnvelope | JsonRpcEnvelope[];
    try {
      parsed = JSON.parse(trimmed) as JsonRpcEnvelope | JsonRpcEnvelope[];
    } catch {
      return makeRpcError(null, -32700, "无效的 JSON-RPC 请求行");
    }

    const hasReplyId = Array.isArray(parsed)
      ? parsed.some((item: JsonRpcEnvelope) => Boolean(item && typeof item === "object" && item.id !== undefined))
      : Boolean(parsed && typeof parsed === "object" && parsed.id !== undefined);
    const replyId =
      !Array.isArray(parsed) && parsed && typeof parsed === "object" && parsed.id !== undefined ? parsed.id : null;

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    if (this.sessionId) {
      headers["Mcp-Session-Id"] = this.sessionId;
    }

    let res: Response;
    try {
      res = await this.fetchFn(this.url, {
        method: "POST",
        headers,
        body: trimmed,
      });
    } catch (err) {
      if (!hasReplyId) return null;
      const msg = err instanceof Error ? err.message : String(err);
      return makeRpcError(replyId, -32000, `连接本地 live2d-agent MCP 端点失败 (${this.url}): ${msg}`);
    }

    const returnedSid = res.headers.get("mcp-session-id");
    if (returnedSid && returnedSid.trim()) {
      this.sessionId = returnedSid.trim();
    }

    if (res.status === 202) {
      return null;
    }

    const bodyText = await res.text();
    if (!bodyText.trim()) {
      if (!hasReplyId) return null;
      return res.ok ? null : makeRpcError(replyId, -32000, `MCP HTTP 异常: HTTP ${res.status}`);
    }

    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    let payload: unknown;
    try {
      payload = contentType.includes("text/event-stream") ? parseSseJsonBody(bodyText) : JSON.parse(bodyText);
    } catch {
      if (!hasReplyId) return null;
      return makeRpcError(
        replyId,
        -32000,
        `MCP 端点返回了非 JSON 响应 (HTTP ${res.status}): ${bodyText.slice(0, 240)}`,
      );
    }

    if (!res.ok) {
      if (
        payload &&
        typeof payload === "object" &&
        !Array.isArray(payload) &&
        ("error" in payload || "result" in payload)
      ) {
        return JSON.stringify(payload);
      }
      if (!hasReplyId) return null;
      return makeRpcError(replyId, -32000, `MCP HTTP 错误 ${res.status}: ${bodyText.slice(0, 240)}`);
    }

    if (payload === null || payload === undefined) {
      return null;
    }
    return JSON.stringify(payload);
  }

  async close(): Promise<void> {
    if (!this.sessionId) return;
    const headers: Record<string, string> = { "Mcp-Session-Id": this.sessionId };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    const sid = this.sessionId;
    this.sessionId = null;
    await this.fetchFn(this.url, { method: "DELETE", headers }).catch(() => undefined);
    void sid;
  }
}

export interface StdinLike {
  setEncoding?: (encoding: BufferEncoding) => unknown;
  on(event: string, listener: (...args: never[]) => void): unknown;
}

/** 从 stdin 按行读取 JSON-RPC 请求并按到达顺序串行桥接至 stdout。 */
export async function runStdioMcpBridge(opts: {
  bridge?: StdioHttpMcpBridge;
  stdin?: StdinLike;
  writeStdout?: (lineWithNewline: string) => void;
  writeStderr?: (lineWithNewline: string) => void;
} = {}): Promise<void> {
  const bridge = opts.bridge ?? new StdioHttpMcpBridge();
  const stdin: StdinLike = opts.stdin ?? (process.stdin as unknown as StdinLike);
  const writeStdout = opts.writeStdout ?? ((s: string) => process.stdout.write(s));
  const writeStderr = opts.writeStderr ?? ((s: string) => process.stderr.write(s));

  let buffer = "";
  let queue: Promise<void> = Promise.resolve();

  const enqueueLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    queue = queue.then(async () => {
      try {
        const reply = await bridge.forwardLine(trimmed);
        if (reply !== null) {
          writeStdout(`${reply}\n`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        writeStderr(`[spine-editor-mcp] forward failed: ${msg}\n`);
      }
    });
  };

  await new Promise<void>((resolveDone) => {
    stdin.setEncoding?.("utf8");
    stdin.on("data", (chunk: unknown) => {
      buffer += typeof chunk === "string" ? chunk : Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      while (true) {
        const idx = buffer.indexOf("\n");
        if (idx < 0) break;
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        enqueueLine(line);
      }
    });
    stdin.on("end", () => {
      if (buffer.trim()) {
        enqueueLine(buffer);
        buffer = "";
      }
      void queue.finally(async () => {
        await bridge.close();
        resolveDone();
      });
    });
    stdin.on("error", (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      writeStderr(`[spine-editor-mcp] stdin error: ${msg}\n`);
      void queue.finally(async () => {
        await bridge.close();
        resolveDone();
      });
    });
  });
}

if (import.meta.main) {
  const bridge = new StdioHttpMcpBridge();
  const cleanup = () => {
    void bridge.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);
  await runStdioMcpBridge({ bridge });
}
