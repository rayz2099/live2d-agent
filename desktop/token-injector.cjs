"use strict";

/**
 * 桌面壳 X-Desktop-Token 请求头注入器（纯函数 + Electron webRequest 装配）。
 *
 * 为何拆分为独立模块并按 URL（协议 + 回环主机 + 精确端口）匹配而非 startsWith(baseUrl)：
 * 1. Electron 的 onBeforeSendHeaders 需同时覆盖 http:// 与 ws://（包含 fetch/XHR/SSE/img/video/WebSocket），
 *    仅按 http:// 前缀匹配会漏掉 WebSocket 握手与 localhost 别名，且存在端口前缀误匹配风险（如 1080 vs 10800）；
 * 2. 后端重启窗口期内 getBaseUrl() 会短暂为空，按 BackendManager 维护的活跃/重启端口集合匹配可消除竞态漏注；
 * 3. 纯函数导出便于单测直接验证 http/ws/localhost/127.0.0.1/端口边界/大小写头去重行为。
 */
const DESKTOP_TOKEN_URL_FILTERS = [
  "http://127.0.0.1:*/*",
  "http://localhost:*/*",
  "ws://127.0.0.1:*/*",
  "ws://localhost:*/*",
];

const ALLOWED_PROTOCOLS = new Set(["http:", "ws:"]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost"]);

/** 解析 URL 的真实数值端口（省略端口时按 http/ws 默认 80 归并）。 */
function resolveUrlPort(parsed) {
  if (parsed.port) {
    const n = Number(parsed.port);
    return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
  }
  return ALLOWED_PROTOCOLS.has(parsed.protocol) ? 80 : null;
}

/** 规范化允许注入令牌的目标端口集合，过滤非法值。 */
function normalizeAllowedPorts(ports) {
  const out = new Set();
  if (!ports) return out;
  const list = Array.isArray(ports) || ports instanceof Set ? ports : [ports];
  for (const item of list) {
    const n = typeof item === "number" ? item : Number(item);
    if (Number.isInteger(n) && n >= 1 && n <= 65535) {
      out.add(n);
    }
  }
  return out;
}

/** 判断目标请求 URL 是否命中本机回环后端端口，决定是否注入 X-Desktop-Token。 */
function shouldInjectDesktopToken(urlStr, allowedPorts) {
  if (typeof urlStr !== "string" || !urlStr) return false;
  const portSet = normalizeAllowedPorts(allowedPorts);
  if (portSet.size === 0) return false;
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    return false;
  }
  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) return false;
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return false;
  const port = resolveUrlPort(parsed);
  return port !== null && portSet.has(port);
}

/** 向请求头对象写入规范化的 X-Desktop-Token，同时移除不同大小写的同名旧头避免重复。 */
function applyDesktopTokenHeader(requestHeaders, token) {
  const next = { ...(requestHeaders || {}) };
  for (const key of Object.keys(next)) {
    if (key.toLowerCase() === "x-desktop-token") {
      delete next[key];
    }
  }
  next["X-Desktop-Token"] = token;
  return next;
}

/** 在指定 Electron Session 上安装 X-Desktop-Token 注入器。 */
function installDesktopTokenInjector(targetSession, getContext) {
  targetSession.webRequest.onBeforeSendHeaders(
    { urls: DESKTOP_TOKEN_URL_FILTERS },
    (details, callback) => {
      const ctx = typeof getContext === "function" ? getContext() : null;
      const token = ctx && typeof ctx.token === "string" ? ctx.token : "";
      const ports = ctx ? ctx.ports : null;
      if (token && shouldInjectDesktopToken(details.url, ports)) {
        callback({ requestHeaders: applyDesktopTokenHeader(details.requestHeaders, token) });
        return;
      }
      callback({ requestHeaders: details.requestHeaders });
    },
  );
  return { urls: [...DESKTOP_TOKEN_URL_FILTERS] };
}

module.exports = {
  DESKTOP_TOKEN_URL_FILTERS,
  shouldInjectDesktopToken,
  applyDesktopTokenHeader,
  installDesktopTokenInjector,
};
