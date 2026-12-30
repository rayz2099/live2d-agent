import type { AppConfig } from "../config";
import { APP_VERSION } from "../version";

export const SPINE_DELIVERY_BLOCK = "双交付未启用：尚未验证 Spine 4.2 授权 CLI 与会话隔离的上传/产物取回接口；不会用 JSON 冒充 .spine。";

/** 只探测协议与声明工具，区分本地 Cocos 运行包/视频能力与未开放的 .spine 源工程双交付。 */
export async function spineCapabilities(cfg: AppConfig["spine"], request: typeof fetch = fetch) {
  const local = {
    engine: "spine",
    targetVersion: "4.2",
    animation: true,
    modeling: "region",
    materials: ["layered-png", "layered-psd"],
    sourceImport: false,
    dualDelivery: false,
    cocosZip: true,
    video: true,
    spineBinary: false,
    deliveryBlock: SPINE_DELIVERY_BLOCK,
  };
  if (!cfg) return { ...local, remote: { state: "unconfigured", tools: [] as string[] } };
  let session: string | null = null;
  const signal = AbortSignal.timeout(cfg.timeoutMs);
  const call = async (id: number | undefined, method: string, params: unknown) => {
    const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
    if (session) headers["Mcp-Session-Id"] = session;
    const body = JSON.stringify({ jsonrpc: "2.0", ...(id === undefined ? {} : { id }), method, params });
    const res = await request(cfg.endpoint, { method: "POST", headers, body, signal, redirect: "error" });
    if (!res.ok) throw new Error(`MCP HTTP ${res.status}`);
    session = res.headers.get("Mcp-Session-Id") ?? session;
    if (id === undefined) { await res.body?.cancel(); return undefined; }
    if (!res.headers.get("Content-Type")?.includes("application/json")) throw new Error("当前能力探测仅支持 JSON MCP 响应；未执行任何写入");
    const data = await res.json() as { error?: { message: string }; result?: unknown };
    if (data.error) throw new Error(data.error.message);
    return data.result;
  };
  try {
    const init = await call(1, "initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "live2d-agent", version: APP_VERSION } }) as { serverInfo?: { name: string; version: string } };
    await call(undefined, "notifications/initialized", {});
    const list = await call(2, "tools/list", {}) as { tools?: Array<{ name: string }> };
    if (!Array.isArray(list.tools)) throw new Error("MCP 工具清单非法");
    return { ...local, remote: { state: "connected", server: init.serverInfo, tools: list.tools.map(t => t.name) } };
  } catch (err) {
    return { ...local, remote: { state: "failed", tools: [] as string[], error: err instanceof Error ? err.message : String(err) } };
  }
}
