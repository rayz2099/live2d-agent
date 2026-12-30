import { resolveRequestUser, UnauthorizedError } from "../auth/routes";
import type { AuthService } from "../auth/service";
import type { Logger } from "../log";
import { fetchOpenAiModels, ModelsFetchError } from "./models-fetch";
import { SettingsError, type SettingsStore } from "./store";

export interface SettingsRoutesDeps {
  auth: AuthService;
  settings: SettingsStore;
  log: Logger;
  onUserSettingsSaved?: (username: string) => Promise<void> | void;
}

/** 用户级 Settings、模型目录拉取与 MCP 服务配置 HTTP 路由。 */
export function settingsRoutes(deps: SettingsRoutesDeps) {
  const { auth, settings, log, onUserSettingsSaved } = deps;

  const route = (fn: (req: Bun.BunRequest, username: string) => Promise<Response>) => async (req: Bun.BunRequest) => {
    try {
      const username = resolveRequestUser(auth, req);
      return await fn(req, username);
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        return Response.json({ error: err.message }, { status: 401 });
      }
      if (err instanceof SettingsError || err instanceof ModelsFetchError) {
        return Response.json({ error: err.message }, { status: err.status });
      }
      const msg = err instanceof Error ? err.message : String(err);
      log.warn("Settings 请求失败", { path: new URL(req.url).pathname, error: msg });
      return Response.json({ error: msg }, { status: 500 });
    }
  };

  return {
    "/api/settings": {
      GET: route(async (_req, username) => {
        return Response.json(await settings.getEffective(username));
      }),
      PUT: route(async (req, username) => {
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          throw new SettingsError("设置请求体必须是合法 JSON", 400);
        }
        const updated = await settings.saveUserSettings(username, body);
        if (onUserSettingsSaved) {
          await onUserSettingsSaved(username);
        }
        return Response.json(updated);
      }),
    },
    "/api/settings/providers/models": {
      POST: route(async (req, username) => {
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          throw new SettingsError("请求体必须是合法 JSON", 400);
        }
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          throw new SettingsError("请求体必须是 JSON 对象", 400);
        }
        const obj = body as {
          providerId?: unknown;
          baseUrl?: unknown;
          apiKey?: unknown;
          headers?: unknown;
        };
        const providerId = typeof obj.providerId === "string" && obj.providerId.trim() ? obj.providerId.trim() : undefined;
        let baseUrl = typeof obj.baseUrl === "string" ? obj.baseUrl.trim() : "";
        let apiKey = typeof obj.apiKey === "string" ? obj.apiKey.trim() : "";
        let headers: Record<string, string> | undefined;
        if (obj.headers !== undefined) {
          if (!obj.headers || typeof obj.headers !== "object" || Array.isArray(obj.headers)) {
            throw new SettingsError("headers 必须是对象", 400);
          }
          headers = {};
          for (const [k, v] of Object.entries(obj.headers as Record<string, unknown>)) {
            if (typeof v === "string" && k.trim()) headers[k.trim()] = v;
          }
        }
        if (providerId) {
          const effective = await settings.getEffective(username);
          const existing = effective.effective.providers[providerId];
          if (existing) {
            if (!baseUrl) baseUrl = existing.baseUrl;
            if (!apiKey) apiKey = existing.apiKey;
            if (headers === undefined && existing.headers) headers = existing.headers;
          }
        }
        const models = await fetchOpenAiModels({ baseUrl, apiKey, headers });
        return Response.json({ models });
      }),
    },
  };
}
