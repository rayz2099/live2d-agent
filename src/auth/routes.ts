import { DEFAULT_USER_NAME } from "../config";
import type { AuthService } from "./service";

type ServerLike = Bun.Server<unknown>;
type RouteHandler = (req: Bun.BunRequest, srv: ServerLike) => Response | Promise<Response | undefined> | undefined;
type MethodMap = Record<string, RouteHandler>;
export type RouteEntry = RouteHandler | MethodMap;

export function unauthorizedResponse(): Response {
  return Response.json({ error: "未登录或登录已过期" }, { status: 401 });
}

/** 强制校验请求已认证；未启用多用户配置时返回默认用户名 ray。 */
export function resolveRequestUser(auth: AuthService, req: Request): string {
  if (!auth.enabled) return DEFAULT_USER_NAME;
  const user = auth.authenticate(req);
  if (!user) throw new UnauthorizedError("未登录或登录已过期");
  return user;
}

export class UnauthorizedError extends Error {}

/** 登录、登出与当前会话查询端点；始终公开挂载以便登录页获取状态。 */
export function authRoutes(auth: AuthService) {
  return {
    "/api/auth/me": {
      GET: (req: Bun.BunRequest) => {
        if (!auth.enabled) {
          return Response.json({ username: DEFAULT_USER_NAME, authEnabled: false });
        }
        const username = auth.authenticate(req);
        if (!username) {
          return unauthorizedResponse();
        }
        return Response.json({ username, authEnabled: true });
      },
    },
    "/api/auth/login": {
      POST: async (req: Bun.BunRequest) => {
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return Response.json({ error: "请求体必须是合法 JSON" }, { status: 400 });
        }
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          return Response.json({ error: "请求体必须是 JSON 对象" }, { status: 400 });
        }
        const { username, password } = body as { username?: unknown; password?: unknown };
        if (typeof username !== "string" || !username.trim() || typeof password !== "string" || !password) {
          return Response.json({ error: "请输入用户名和密码" }, { status: 400 });
        }
        const res = await auth.login(username, password);
        if (!res) {
          return Response.json({ error: "用户名或密码错误" }, { status: 401 });
        }
        return Response.json(
          { username: res.username, authEnabled: auth.enabled },
          { headers: { "Set-Cookie": res.cookie } },
        );
      },
    },
    "/api/auth/logout": {
      POST: async (req: Bun.BunRequest) => {
        const cookie = await auth.logout(req);
        return Response.json({ ok: true }, { headers: { "Set-Cookie": cookie } });
      },
    },
  };
}

/** 包装单个路由或方法映射，在执行前执行自定义守卫检查。 */
export function wrapRouteEntry(
  entry: RouteEntry,
  before: (req: Bun.BunRequest) => Promise<Response | null> | Response | null,
): RouteEntry {
  const wrapFn = (fn: RouteHandler): RouteHandler => {
    return async (req, srv) => {
      const blocked = await before(req);
      if (blocked) return blocked;
      return fn(req, srv);
    };
  };
  if (typeof entry === "function") {
    return wrapFn(entry);
  }
  const out: MethodMap = {};
  for (const [method, handler] of Object.entries(entry)) {
    out[method] = wrapFn(handler);
  }
  return out;
}

/** 统一为非公开路由加上登录门禁，避免遗漏任何业务 API 或 WebSocket 端点。 */
export function guardRoutes(
  auth: AuthService,
  routes: Record<string, RouteEntry>,
  publicPaths: ReadonlySet<string>,
): Record<string, RouteEntry> {
  if (!auth.enabled) return routes;
  const guarded: Record<string, RouteEntry> = {};
  for (const [path, entry] of Object.entries(routes)) {
    if (publicPaths.has(path)) {
      guarded[path] = entry;
      continue;
    }
    guarded[path] = wrapRouteEntry(entry, (req) => {
      const user = auth.authenticate(req);
      return user ? null : unauthorizedResponse();
    });
  }
  return guarded;
}
