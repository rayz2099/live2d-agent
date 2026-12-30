import type { SessionMeta, SessionStore } from "../session/store";
import { SessionNotFound } from "../session/store";
import { resolveRequestUser, UnauthorizedError, wrapRouteEntry, type RouteEntry } from "./routes";
import type { AuthService } from "./service";

export class ForbiddenSessionError extends Error {}

/**
 * 校验当前登录用户是否拥有目标项目；
 * 仅在单元测试构造无 users 的极简服务时放行未启用鉴权路径，生产模式严格比对 meta.owner。
 */
export async function assertSessionOwner(
  store: SessionStore,
  id: string,
  username: string,
  opts?: { authEnabled?: boolean; inTrash?: boolean },
): Promise<SessionMeta> {
  const meta = opts?.inTrash ? await store.getTrashed(id) : await store.get(id);
  if (opts?.authEnabled === false) {
    return meta;
  }
  if (meta.owner !== username) {
    throw new ForbiddenSessionError("无权访问该项目");
  }
  return meta;
}

/**
 * 为挂载于服务器上的会话/项目子路由统一注入鉴权与归属校验，
 * 避免对 spine / decompose / inpaint / rig 等路由文件逐个重复鉴权代码。
 */
export function wrapSessionRoutesWithAuth(
  auth: AuthService,
  store: SessionStore,
  routes: Record<string, RouteEntry>,
  opts?: {
    skipAuthPaths?: ReadonlySet<string>;
    trashPaths?: ReadonlySet<string>;
  },
): Record<string, RouteEntry> {
  const out: Record<string, RouteEntry> = {};
  for (const [path, entry] of Object.entries(routes)) {
    if (opts?.skipAuthPaths?.has(path)) {
      out[path] = entry;
      continue;
    }
    out[path] = wrapRouteEntry(entry, async (req) => {
      let username: string;
      try {
        username = resolveRequestUser(auth, req);
      } catch (err) {
        if (err instanceof UnauthorizedError) {
          return Response.json({ error: err.message }, { status: 401 });
        }
        throw err;
      }
      if (!auth.enabled) return null;
      const isSessionRoute =
        path.startsWith("/api/sessions/:id") ||
        path.startsWith("/api/projects/:id") ||
        path.startsWith("/api/live2d-editor/projects/:id") ||
        path.startsWith("/api/spine-editor/projects/:id");
      const sessionId = isSessionRoute ? req.params?.id : undefined;
      if (!sessionId) return null;
      const url = new URL(req.url);
      const inTrash =
        Boolean(opts?.trashPaths?.has(path)) ||
        (path === "/api/projects/:id/thumbnail" && url.searchParams.get("trash") === "1");
      try {
        await assertSessionOwner(store, sessionId, username, { authEnabled: auth.enabled, inTrash });
        return null;
      } catch (err) {
        if (err instanceof ForbiddenSessionError) {
          return Response.json({ error: err.message }, { status: 403 });
        }
        if (err instanceof SessionNotFound) {
          return Response.json({ error: err.message }, { status: 404 });
        }
        throw err;
      }
    });
  }
  return out;
}
