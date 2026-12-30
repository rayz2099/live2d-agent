import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DEFAULT_USER_NAME, type UserCredential } from "../config";

export const AUTH_COOKIE_NAME = "l2d_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_TTL_SEC = 7 * 24 * 60 * 60;

interface AuthSessionRecord {
  username: string;
  createdAt: number;
  expiresAt: number;
}

/** 对字符串做定长摘要后进行常量时间比对，避免长度与字节短路泄露凭据信息。 */
function constantTimeMatch(actual: string, expected: string): boolean {
  const a = createHash("sha256").update(actual, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

/** 从请求头解析 Cookie 键值表。 */
export function parseCookies(header: string | null): Record<string, string> {
  if (!header) return {};
  const out: Record<string, string> = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function buildSessionCookie(token: string, maxAgeSec: number): string {
  // 局域网访问通常使用明文 HTTP，因此不启用 Secure 属性，但保持 HttpOnly 与 SameSite=Lax。
  return `${AUTH_COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAgeSec}`;
}

/**
 * 多用户会话鉴权服务：
 * - 凭据来自 config.yaml（未配置时由 parseConfig 注入默认 ray/ray）；
 * - 仅当测试手工构造极简 AppConfig 省略 users 时退化为未启用鉴权模式（始终返回默认用户）。
 */
export class AuthService {
  readonly enabled: boolean;
  private readonly credentials = new Map<string, string>();
  private readonly sessions = new Map<string, AuthSessionRecord>();
  private readonly sessionFile: string | null;
  private persistQueue: Promise<void> = Promise.resolve();

  constructor(users: readonly UserCredential[] | undefined, dataDir?: string) {
    this.enabled = users !== undefined;
    if (users) {
      for (const u of users) {
        this.credentials.set(u.username, u.password);
      }
    }
    this.sessionFile = dataDir ? join(dataDir, "auth-sessions.json") : null;
    if (this.enabled && this.sessionFile) {
      this.loadPersistedSessions();
    }
  }

  /** 启动时同步恢复未过期登录态，避免开发模式重启服务导致画师频繁掉线。 */
  private loadPersistedSessions(): void {
    if (!this.sessionFile || !existsSync(this.sessionFile)) return;
    try {
      const raw = readFileSync(this.sessionFile, "utf8");
      const parsed = JSON.parse(raw) as Record<string, AuthSessionRecord>;
      if (!parsed || typeof parsed !== "object") return;
      const now = Date.now();
      for (const [token, rec] of Object.entries(parsed)) {
        if (
          rec &&
          typeof rec.username === "string" &&
          typeof rec.expiresAt === "number" &&
          rec.expiresAt > now &&
          this.credentials.has(rec.username)
        ) {
          this.sessions.set(token, rec);
        }
      }
    } catch {
      // 会话缓存文件损坏时忽略旧会话并要求重新登录，不影响启动与隔离安全。
    }
  }

  private persistSessions(): Promise<void> {
    const file = this.sessionFile;
    if (!file) return Promise.resolve();
    const run = async () => {
      const now = Date.now();
      const snapshot: Record<string, AuthSessionRecord> = {};
      for (const [token, rec] of this.sessions) {
        if (rec.expiresAt > now && this.credentials.has(rec.username)) {
          snapshot[token] = rec;
        }
      }
      const dir = dirname(file);
      mkdirSync(dir, { recursive: true });
      await mkdir(dir, { recursive: true });
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(tmp, JSON.stringify(snapshot, null, 2), "utf8");
      await rename(tmp, file);
    };
    this.persistQueue = this.persistQueue.then(run, run);
    return this.persistQueue;
  }

  hasUser(username: string): boolean {
    if (!this.enabled) return username === DEFAULT_USER_NAME;
    return this.credentials.has(username);
  }

  /** 从 HTTP/WS 请求 Cookie 解析当前登录用户名；未认证返回 null。 */
  authenticate(req: Request): string | null {
    if (!this.enabled) return DEFAULT_USER_NAME;
    const cookies = parseCookies(req.headers.get("cookie"));
    const token = cookies[AUTH_COOKIE_NAME];
    if (!token) return null;
    const rec = this.sessions.get(token);
    if (!rec) return null;
    if (rec.expiresAt <= Date.now() || !this.credentials.has(rec.username)) {
      this.sessions.delete(token);
      return null;
    }
    return rec.username;
  }

  /** 校验用户名密码并签发会话 Cookie；失败返回 null。 */
  async login(username: string, password: string): Promise<{ username: string; cookie: string } | null> {
    if (!this.enabled) {
      return { username: DEFAULT_USER_NAME, cookie: buildSessionCookie("disabled", 0) };
    }
    const cleanUser = username.trim();
    const expected = this.credentials.get(cleanUser);
    if (expected === undefined || !constantTimeMatch(password, expected)) {
      return null;
    }
    const token = randomBytes(32).toString("hex");
    const now = Date.now();
    this.sessions.set(token, {
      username: cleanUser,
      createdAt: now,
      expiresAt: now + SESSION_TTL_MS,
    });
    await this.persistSessions();
    return { username: cleanUser, cookie: buildSessionCookie(token, SESSION_TTL_SEC) };
  }

  /** 注销当前请求对应的会话并返回清除 Cookie 的 Set-Cookie 头。 */
  async logout(req: Request): Promise<string> {
    const cookies = parseCookies(req.headers.get("cookie"));
    const token = cookies[AUTH_COOKIE_NAME];
    if (token && this.sessions.delete(token)) {
      await this.persistSessions();
    }
    return buildSessionCookie("", 0);
  }
}
