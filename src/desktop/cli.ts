/**
 * 桌面与服务端统一 CLI 参数解析及桌面偏好持久化。
 *
 * 为何独立模块：
 * 1. 同时兼容 `--flag=value` 与 Electron 桌面壳传入的 `--flag value` 两种形式，防止把参数值误判为 config.yaml 路径；
 * 2. 使用 `path.isAbsolute()` 校验路径以兼容 Windows 盘符路径（如 `C:\Users\...\data`）；
 * 3. 持久化 `desktop-prefs.json`（如 `lanShare`），重启时自动恢复局域网/仅本机监听策略。
 */
import { existsSync, readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { RUNTIME_ENV_REF } from "../config";

export interface ParsedCliArgs {
  desktop: boolean;
  open: boolean;
  configFile?: string;
  host?: string;
  port?: number;
  dataDir?: string;
  runtimeDir?: string;
  desktopToken?: string;
  envRef: string;
}

export interface DesktopPrefs {
  lanShare: boolean;
}

const VALUE_FLAGS = new Set([
  "--config",
  "--host",
  "--port",
  "--data-dir",
  "--runtime-dir",
  "--desktop-token",
  "--env-ref",
]);

/** 解析主进程 CLI 参数与 LIVE2D_* 环境变量（CLI 优先级高于环境变量）。 */
export function parseMainCliArgs(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): ParsedCliArgs {
  const flagValues = new Map<string, string>();
  let desktop = env.LIVE2D_DESKTOP === "1" || env.LIVE2D_DESKTOP === "true";
  let open = false;
  let configFile: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--desktop") {
      desktop = true;
      continue;
    }
    if (token === "--open") {
      open = true;
      continue;
    }
    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      if (eqIdx > 0) {
        const key = token.slice(0, eqIdx);
        const val = token.slice(eqIdx + 1);
        flagValues.set(key, val);
        continue;
      }
      if (VALUE_FLAGS.has(token)) {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("--")) {
          throw new Error(`${token} 缺少参数值`);
        }
        flagValues.set(token, next);
        i++;
        continue;
      }
      continue;
    }
    if (configFile === undefined) {
      configFile = token;
    }
  }

  const configFlag = flagValues.get("--config")?.trim();
  const resolvedConfigFile = configFlag && configFlag.length > 0 ? configFlag : configFile;
  const hostRaw = flagValues.get("--host") ?? env.LIVE2D_HOST?.trim();
  const portRaw = flagValues.get("--port") ?? env.LIVE2D_PORT?.trim();
  const dataDirRaw = flagValues.get("--data-dir") ?? env.LIVE2D_DATA_DIR?.trim();
  const runtimeDirRaw = flagValues.get("--runtime-dir") ?? env.LIVE2D_RUNTIME_DIR?.trim();
  const desktopTokenRaw = flagValues.get("--desktop-token") ?? env.LIVE2D_DESKTOP_TOKEN?.trim();
  const envRefRaw = flagValues.get("--env-ref") ?? env.LIVE2D_ENV_REF?.trim();

  let host: string | undefined;
  if (hostRaw !== undefined && hostRaw !== "") {
    if (/[\s\r\n]/.test(hostRaw)) {
      throw new Error("--host / LIVE2D_HOST 不能包含空白字符");
    }
    host = hostRaw;
  }

  let port: number | undefined;
  if (portRaw !== undefined && portRaw !== "") {
    const parsedPort = Number(portRaw);
    if (!Number.isInteger(parsedPort) || parsedPort < 1024 || parsedPort > 65535) {
      throw new Error("--port / LIVE2D_PORT 必须为 1024–65535");
    }
    port = parsedPort;
  }

  let dataDir: string | undefined;
  if (dataDirRaw !== undefined && dataDirRaw !== "") {
    if (!isAbsolute(dataDirRaw)) {
      throw new Error("--data-dir / LIVE2D_DATA_DIR 必须是绝对路径");
    }
    dataDir = dataDirRaw;
  }

  const runtimeDir = runtimeDirRaw && runtimeDirRaw.length > 0 ? runtimeDirRaw : undefined;
  const desktopToken = desktopTokenRaw && desktopTokenRaw.length > 0 ? desktopTokenRaw : undefined;
  const envRef = envRefRaw && envRefRaw.length > 0 ? envRefRaw : RUNTIME_ENV_REF;

  return {
    desktop,
    open,
    ...(resolvedConfigFile !== undefined ? { configFile: resolvedConfigFile } : {}),
    ...(host !== undefined ? { host } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(dataDir !== undefined ? { dataDir } : {}),
    ...(runtimeDir !== undefined ? { runtimeDir } : {}),
    ...(desktopToken !== undefined ? { desktopToken } : {}),
    envRef,
  };
}

/** 同步读取桌面偏好文件，缺失或损坏时返回默认仅本机模式。 */
export function readDesktopPrefs(dataDir: string): DesktopPrefs {
  const file = join(dataDir, "desktop-prefs.json");
  if (!existsSync(file)) {
    return { lanShare: false };
  }
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { lanShare?: unknown };
    return { lanShare: raw?.lanShare === true };
  } catch {
    return { lanShare: false };
  }
}

/** 原子写入桌面偏好文件，避免并发或异常断电导致配置截断。 */
export async function writeDesktopPrefs(dataDir: string, prefs: DesktopPrefs): Promise<void> {
  const file = join(dataDir, "desktop-prefs.json");
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify({ lanShare: Boolean(prefs.lanShare) }, null, 2), "utf8");
  await rename(tmp, file);
}
