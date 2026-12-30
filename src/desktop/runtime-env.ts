/**
 * 桌面运行时环境探测模块。
 *
 * 职责：
 * - 统一探测 Bun、FFmpeg/FFprobe、Cubism Core、可选 Python CV 的安装状态与路径来源；
 * - 为 `/vendor/live2dcubismcore.min.js` 提供 runtimeDir 优先解析，实现 Env Pack 解耦；
 * - 报告 Windows 拆图沙箱支持与管理员引导状态。
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tryResolveFfmpegBin, tryResolveFfprobeBin } from "../export-delivery";

export interface RuntimeDepStatus {
  available: boolean;
  path: string | null;
  version?: string | null;
  source: string;
}

export interface RuntimeEnvSnapshot {
  bun: RuntimeDepStatus;
  ffmpeg: RuntimeDepStatus;
  ffprobe: RuntimeDepStatus;
  cubismCore: RuntimeDepStatus;
  pythonCv: RuntimeDepStatus;
}

export interface WindowsSandboxStatus {
  supported: boolean;
  provisioned: boolean;
  needsAdminHint: boolean;
}

/** 快速读取可执行文件的首行版本文本，失败返回 null（绝不阻塞或抛错）。 */
function readBinaryVersionLine(binPath: string, args: string[]): string | null {
  try {
    const res = Bun.spawnSync([binPath, ...args], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (res.exitCode !== 0) return null;
    const out = new TextDecoder().decode(res.stdout).trim() || new TextDecoder().decode(res.stderr).trim();
    return out.split(/\r?\n/)[0]?.trim().slice(0, 120) || null;
  } catch {
    return null;
  }
}

/**
 * 优先从 `--runtime-dir` 解析 `live2dcubismcore.min.js`，再回退至 `webDir/vendor/`。
 * 同时供静态路由与 `/api/desktop/status` 复用，避免状态展示与实际加载路径不一致。
 */
export function resolveCubismCorePath(
  runtimeDir: string | null,
  webDir: string,
): { path: string; source: "runtime" | "web" } | null {
  if (runtimeDir) {
    const candidates = [
      join(runtimeDir, "vendor", "live2dcubismcore.min.js"),
      join(runtimeDir, "live2dcubismcore.min.js"),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) {
        return { path: candidate, source: "runtime" };
      }
    }
  }
  const webCore = join(webDir, "vendor", "live2dcubismcore.min.js");
  if (existsSync(webCore)) {
    return { path: webCore, source: "web" };
  }
  return null;
}

/** 探测可选的 Python CV 环境（优先 runtimeDir/.venv-decompose，再查仓库 .venv-decompose 与系统 PATH）。 */
function probePythonCv(runtimeDir: string | null, repoRoot: string): RuntimeDepStatus {
  const isWin = process.platform === "win32";
  const venvRel = isWin ? join(".venv-decompose", "Scripts", "python.exe") : join(".venv-decompose", "bin", "python");
  const candidates: Array<{ path: string; source: string }> = [];
  if (runtimeDir) {
    candidates.push({ path: join(runtimeDir, venvRel), source: "runtime" });
  }
  candidates.push({ path: join(repoRoot, venvRel), source: "bundled" });

  for (const cand of candidates) {
    if (existsSync(cand.path)) {
      return {
        available: true,
        path: cand.path,
        version: readBinaryVersionLine(cand.path, ["--version"]),
        source: cand.source,
      };
    }
  }

  const sysPy = Bun.which(isWin ? "python.exe" : "python3") ?? Bun.which("python");
  if (sysPy) {
    return {
      available: true,
      path: sysPy,
      version: readBinaryVersionLine(sysPy, ["--version"]),
      source: "path",
    };
  }
  return { available: false, path: null, version: null, source: "missing" };
}

/** 探测当前后端可见的全部运行时依赖状态。 */
export function probeRuntimeEnv(opts: {
  runtimeDir: string | null;
  webDir: string;
  repoRoot: string;
}): RuntimeEnvSnapshot {
  const isWin = process.platform === "win32";
  const bunExe = isWin ? "bun.exe" : "bun";
  let bunPath: string | null = process.execPath || Bun.which(bunExe) || null;
  let bunSource = "current";
  if (opts.runtimeDir) {
    const rtBun = existsSync(join(opts.runtimeDir, bunExe))
      ? join(opts.runtimeDir, bunExe)
      : existsSync(join(opts.runtimeDir, "bin", bunExe))
        ? join(opts.runtimeDir, "bin", bunExe)
        : null;
    if (rtBun) {
      bunPath = rtBun;
      bunSource = "runtime";
    }
  }

  const ffmpeg = tryResolveFfmpegBin(opts.runtimeDir);
  const ffprobe = tryResolveFfprobeBin(opts.runtimeDir);
  const cubism = resolveCubismCorePath(opts.runtimeDir, opts.webDir);
  const pythonCv = probePythonCv(opts.runtimeDir, opts.repoRoot);

  return {
    bun: {
      available: Boolean(bunPath),
      path: bunPath,
      version: Bun.version,
      source: bunSource,
    },
    ffmpeg: {
      available: ffmpeg.available,
      path: ffmpeg.path,
      version: ffmpeg.path ? readBinaryVersionLine(ffmpeg.path, ["-version"]) : null,
      source: ffmpeg.source,
    },
    ffprobe: {
      available: ffprobe.available,
      path: ffprobe.path,
      version: ffprobe.path ? readBinaryVersionLine(ffprobe.path, ["-version"]) : null,
      source: ffprobe.source,
    },
    cubismCore: cubism
      ? { available: true, path: cubism.path, source: cubism.source }
      : { available: false, path: null, source: "missing" },
    pythonCv,
  };
}

/** 检测 Windows 拆图沙箱支持与初始化状态，为设置面板提供管理员权限引导依据。 */
export function probeWindowsSandbox(
  runtimeDir: string | null,
  platform: NodeJS.Platform = process.platform,
): WindowsSandboxStatus {
  if (platform !== "win32") {
    return { supported: false, provisioned: false, needsAdminHint: false };
  }
  const marker = runtimeDir ? join(runtimeDir, ".sandbox-provisioned") : null;
  const provisioned =
    process.env.LIVE2D_WIN_SANDBOX_PROVISIONED === "1" ||
    Boolean(marker && existsSync(marker));
  return {
    supported: true,
    provisioned,
    needsAdminHint: !provisioned,
  };
}
