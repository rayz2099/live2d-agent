/**
 * 基于 `@anthropic-ai/sandbox-runtime` 的双语言（TS / Python）拆图脚本沙箱执行器。
 *
 * 为何选用现成 OS 级沙箱 + CoW 快照：
 * 1. macOS 走原生 Seatbelt (`sandbox-exec`)，Linux 走原生 `bubblewrap` (`bwrap`)，零 Docker 依赖；
 * 2. 缺 OS 依赖（如 Linux 缺 `socat`/`rg`）或 Python 私有环境 `.venv-decompose` 时直接报错，严禁静默降级裸跑；
 * 3. 每次运行均操作临时 CoW 快照目录，默认断网并屏蔽宿主机密钥与 `data/` 核心目录，仅显式 `commit()` 后原子追加 1 条不可变修订。
 */
import { SandboxManager, type SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { constants as fsConstants, closeSync, existsSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { cp, mkdir, readdir, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import sharp from "sharp";
import { indexNodes, type PsdBlendMode, type PsdDocEditOp, type PsdDocLayerNode, type PsdDocStore, type PsdLayerVariantRole } from "../psd-doc";
import { fastDecodeImage, fastPngEncode } from "./fast-image";
import {
  collectManifestTree,
  parseGroupPathSegments,
  ScriptGroupCompiler,
  validateGroupAction,
} from "./script-group-ops";
import type { ScriptAction, ScriptLayerManifestItem, ScriptManifest, ScriptOutputResult } from "./script-sdk";
import { loadOriginalCanvasRgba } from "./service-accel-ops";
import { DecomposeServiceError, UniqueNameRegistry } from "./service-helpers";
import type {
  RunDecomposeScriptInput,
  RunDecomposeScriptPreview,
  RunDecomposeScriptResult,
  SandboxDependencyStatus,
} from "./types";

const DEFAULT_TIMEOUT_MS = 120_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 300_000;
const PREVIEW_MAX_EDGE = 1024;
const STDIO_MAX_CHARS = 16_000;
const MAX_RESULT_JSON_BYTES = 2 * 1024 * 1024;
const MAX_PNG_BYTES = 64 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 64_000_000;
const MAX_SUMMARY_CHARS = 500;
const SAFE_FILE_RE = /^[a-zA-Z0-9._-]+\.png$/;

const VALID_BLEND_MODES = new Set<string>([
  "normal", "multiply", "screen", "overlay", "darken", "lighten",
  "color dodge", "color burn", "hard light", "soft light", "difference", "exclusion",
  "linear dodge", "linear burn", "hue", "saturation", "color", "luminosity",
]);
const VALID_VARIANT_ROLES = new Set<string>(["base", "variant", "prop", "reference"]);

/** 解析仓库根目录（同时兼容从 repo 根或子目录启动 Bun）。 */
export function resolveRepoRoot(): string {
  const fromFile = resolve(import.meta.dir, "../..");
  if (existsSync(join(fromFile, "package.json"))) return fromFile;
  return process.cwd();
}

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function resolveExecutable(candidates: readonly string[]): string | null {
  for (const c of candidates) {
    if (c.includes(sep)) {
      if (existsSync(c)) return c;
    } else {
      const found = Bun.which(c);
      if (found) return found;
    }
  }
  return null;
}

function resolvePythonBin(repoRoot: string, override?: string): string | null {
  if (override) return existsSync(override) ? override : null;
  const envPy = process.env.LIVE2D_SANDBOX_PYTHON?.trim();
  if (envPy) return existsSync(envPy) ? envPy : null;
  const venvPy = join(repoRoot, ".venv-decompose", "bin", "python");
  return existsSync(venvPy) ? venvPy : null;
}

function quoteShellArg(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

function truncateText(raw: string, maxChars = STDIO_MAX_CHARS): string {
  if (raw.length <= maxChars) return raw;
  return `${raw.slice(0, maxChars)}\n... (已截断，原长 ${raw.length} 字符)`;
}

/** 安全读取沙箱 out/ 下的普通单链接文件：拒绝符号链接、硬链接、FIFO 与超大载荷，防逃逸与 OOM。 */
function readSafeOutFile(outDir: string, relName: string, maxBytes: number, isResultJson = false): Buffer {
  const validName = isResultJson ? relName === "result.json" : SAFE_FILE_RE.test(relName);
  if (!validName || basename(relName) !== relName) {
    throw new DecomposeServiceError(`非法沙箱输出文件名: ${relName}`, 400);
  }
  const realOutDir = safeRealpath(outDir);
  const fullPath = join(realOutDir, relName);
  const lst = lstatSync(fullPath);
  if (lst.isSymbolicLink() || !lst.isFile() || lst.nlink !== 1) {
    throw new DecomposeServiceError(`拒收非普通文件/符号链接沙箱输出: ${relName}`, 400);
  }
  if (lst.size > maxBytes) {
    throw new DecomposeServiceError(`沙箱输出文件超过体积上限 (${lst.size} > ${maxBytes}): ${relName}`, 400);
  }
  const realFile = safeRealpath(fullPath);
  if (!realFile.startsWith(`${realOutDir}${sep}`)) {
    throw new DecomposeServiceError(`沙箱输出路径越界: ${relName}`, 400);
  }
  const noFollow = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  const fd = openSync(realFile, fsConstants.O_RDONLY | noFollow);
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.nlink !== 1 || fst.size > maxBytes) {
      throw new DecomposeServiceError(`沙箱输出文件校验失败（疑似竞态替换）: ${relName}`, 400);
    }
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

export interface SandboxCheckOptions {
  repoRoot?: string;
  pythonPath?: string;
  rgPath?: string;
  socatPath?: string;
  bwrapPath?: string;
}

/** 探测现成 OS 沙箱依赖与项目私有 Python CV 运行时（只读，绝不触发静默回退）。 */
export function checkDecomposeSandboxHealth(opts?: SandboxCheckOptions): SandboxDependencyStatus {
  const repoRoot = opts?.repoRoot ?? resolveRepoRoot();
  const platform = process.platform;
  const errors: string[] = [];
  const warnings: string[] = [];

  const rgBin = opts?.rgPath ?? resolveExecutable([join(repoRoot, "bin", "rg"), "rg"]);
  const socatBin = opts?.socatPath ?? resolveExecutable([join(repoRoot, "bin", "socat"), "socat"]);
  const bwrapBin = opts?.bwrapPath ?? resolveExecutable(["bwrap"]);

  if (platform === "linux") {
    if (!bwrapBin || !existsSync(bwrapBin)) errors.push(`未找到 bwrap 可执行文件${opts?.bwrapPath ? ` (${opts.bwrapPath})` : ""}`);
    if (!socatBin || !existsSync(socatBin)) errors.push(`未找到 socat 可执行文件${opts?.socatPath ? ` (${opts.socatPath})` : ""}`);
    if (!rgBin || !existsSync(rgBin)) errors.push(`未找到 ripgrep (rg) 可执行文件${opts?.rgPath ? ` (${opts.rgPath})` : ""}`);
  } else {
    const depRes = SandboxManager.checkDependencies(rgBin ? { command: rgBin } : undefined);
    errors.push(...depRes.errors);
    warnings.push(...depRes.warnings);
    if (opts?.socatPath && !existsSync(opts.socatPath)) errors.push(`指定的 socatPath 不存在: ${opts.socatPath}`);
    if (opts?.bwrapPath && !existsSync(opts.bwrapPath)) errors.push(`指定的 bwrapPath 不存在: ${opts.bwrapPath}`);
  }

  const pythonPath = resolvePythonBin(repoRoot, opts?.pythonPath);
  const pythonReady = Boolean(pythonPath);
  if (!pythonReady) {
    warnings.push("未检测到 .venv-decompose/bin/python；TS 脚本可用，Python CV 脚本需先执行 just sandbox-py-install");
  }

  const hints: string[] = [];
  if (platform === "linux" && errors.length > 0) hints.push("请先在 Linux 宿主机一次性执行: sudo apt install -y bubblewrap socat ripgrep");
  if (!pythonReady) hints.push("如需运行 Python CV 脚本，请执行: just sandbox-py-install");

  return {
    ready: errors.length === 0,
    platform,
    errors,
    warnings,
    pythonReady,
    pythonPath,
    ...(hints.length > 0 ? { installHint: hints.join("；") } : {}),
  };
}

// SandboxManager 维护模块级全局状态，通过串行队列保护初始化与 wrap，并在路径变更时拒绝静默忽略。
let sandboxMutex: Promise<unknown> = Promise.resolve();
let initializedFingerprint: string | null = null;

function withSandboxLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = sandboxMutex.then(fn, fn);
  sandboxMutex = next.catch(() => undefined);
  return next;
}

async function ensureSandboxInitialized(repoRoot: string, opts?: SandboxCheckOptions): Promise<void> {
  const rgBin = opts?.rgPath ?? resolveExecutable([join(repoRoot, "bin", "rg"), "rg"]);
  const socatBin = opts?.socatPath ?? resolveExecutable([join(repoRoot, "bin", "socat"), "socat"]);
  const bwrapBin = opts?.bwrapPath ?? resolveExecutable(["bwrap"]);
  const fp = JSON.stringify({ repoRoot: safeRealpath(repoRoot), rgBin, socatBin, bwrapBin });
  if (initializedFingerprint !== null) {
    if (initializedFingerprint !== fp) {
      throw new DecomposeServiceError("SandboxManager 已按其他路径初始化，拒绝静默切换或忽略覆盖参数", 500);
    }
    return;
  }
  const baseConfig: SandboxRuntimeConfig = {
    network: { allowedDomains: [], deniedDomains: [] },
    filesystem: { allowWrite: [], denyRead: [], denyWrite: [] },
    ...(rgBin ? { ripgrep: { command: rgBin } } : {}),
    ...(socatBin ? { socatPath: socatBin } : {}),
    ...(bwrapBin ? { bwrapPath: bwrapBin } : {}),
  };
  await SandboxManager.initialize(baseConfig);
  initializedFingerprint = fp;
}

/** 构造最小密钥读屏蔽列表：覆盖仓库根秘钥、data/ 凭证目录、当前会话内部私有目录与全部同级会话。 */
async function buildDenyReadPaths(params: {
  repoRoot: string;
  sessionDir: string;
  sessionId: string;
  dataDir?: string;
}): Promise<string[]> {
  const { repoRoot, sessionDir, sessionId } = params;
  const realRoot = safeRealpath(repoRoot);
  const realSession = safeRealpath(sessionDir);
  const home = safeRealpath(homedir());
  const raw = [
    join(realRoot, "config.yaml"),
    join(realRoot, ".env"),
    join(realRoot, ".mcp.json"),
    join(realRoot, "cache.db"),
    join(realRoot, "deploy"),
    join(realRoot, ".git", "config"),
    join(home, ".ssh"),
    join(home, ".aws"),
    join(home, ".gnupg"),
    join(home, ".config"),
    join(realSession, "pi"),
    join(realSession, "session.yaml"),
    join(realSession, "psd-doc"),
    join(realSession, "live2d-editor"),
    join(realSession, "spine-editor"),
  ];
  if (process.env.LIVE2D_CONFIG?.trim()) raw.push(resolve(process.env.LIVE2D_CONFIG.trim()));

  // 屏蔽仓库根下所有 config*.y(a)ml 与 *.env / .env.* 变体。
  const rootEntries = await readdir(realRoot).catch(() => [] as string[]);
  for (const name of rootEntries) {
    if (
      /^config.*\.ya?ml$/i.test(name) ||
      name.startsWith(".env.") ||
      /\.env$/i.test(name)
    ) {
      raw.push(join(realRoot, name));
    }
  }

  // 屏蔽所有候选 data 根下的用户密钥、登录会话、agent 目录、日志与其余会话。
  const dataRoots = new Set<string>([join(realRoot, "data")]);
  if (params.dataDir?.trim()) dataRoots.add(safeRealpath(params.dataDir.trim()));
  if (process.env.LIVE2D_DATA_DIR?.trim()) dataRoots.add(safeRealpath(process.env.LIVE2D_DATA_DIR.trim()));
  const parentOfSession = dirname(realSession);
  if (basename(parentOfSession) === "sessions") dataRoots.add(dirname(parentOfSession));
  for (const dr of dataRoots) {
    for (const sub of ["auth-sessions.json", "users", "pi-agent", "logs", "lark", "output", "cache", "tmp", ".tmp"]) {
      raw.push(join(dr, sub));
    }
    const sessDir = join(dr, "sessions");
    const siblings = await readdir(sessDir).catch(() => [] as string[]);
    for (const s of siblings) {
      if (s === sessionId) continue;
      raw.push(join(sessDir, s));
    }
  }
  // 即使会话父目录名非常规（排除系统 /tmp 等共享临时根），也屏蔽全部同级会话目录。
  if (parentOfSession !== safeRealpath(tmpdir()) && basename(parentOfSession) !== "T") {
    const directSiblings = await readdir(parentOfSession).catch(() => [] as string[]);
    for (const s of directSiblings) {
      if (s === basename(realSession)) continue;
      const cand = join(parentOfSession, s);
      if (existsSync(join(cand, "session.yaml")) || existsSync(join(cand, "psd-doc"))) {
        raw.push(cand);
      }
    }
  }

  return [...new Set(raw.map((p) => (existsSync(p) ? safeRealpath(p) : p)))];
}

/** 净化子进程环境变量：彻底剥离 API Key / Token / Secret，防止沙箱脚本回显或侧信道外泄。 */
function buildSanitizedEnv(workDir: string, pythonSdkDir: string, lang: "ts" | "py"): Record<string, string> {
  const env: Record<string, string> = {
    HOME: workDir,
    TMPDIR: join(workDir, "tmp"),
    LIVE2D_WORK_DIR: workDir,
    LANG: process.env.LANG || "C.UTF-8",
    PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
  };
  if (lang === "py") {
    env.PYTHONPATH = pythonSdkDir;
    env.PYTHONDONTWRITEBYTECODE = "1";
  }
  return env;
}

function buildTsRunnerCode(sdkAbsPath: string, userCode: string): string {
  return [
    `import { createScriptContext } from ${JSON.stringify(sdkAbsPath)};`,
    `const ctx = createScriptContext(process.env.LIVE2D_WORK_DIR!);`,
    `const { ops, canvas, layers, revId } = ctx;`,
    `const runUser = async (ctx: ReturnType<typeof createScriptContext>) => {`,
    userCode,
    `};`,
    `await runUser(ctx);`,
    `ctx.flush();`,
  ].join("\n");
}

function buildPyRunnerCode(): string {
  return [
    "from pathlib import Path",
    "import numpy as np",
    "import cv2",
    "from PIL import Image",
    "from decompose_sdk import DecomposeContext, composite_source_over, expand_to_canvas, tight_crop",
    "ctx = DecomposeContext.from_env()",
    "user_path = Path(ctx.work_dir) / 'user_code.py'",
    "code = compile(user_path.read_text(encoding='utf-8'), 'user_code.py', 'exec')",
    "ns = {'ctx': ctx, 'np': np, 'cv2': cv2, 'Image': Image, 'composite_source_over': composite_source_over, 'expand_to_canvas': expand_to_canvas, 'tight_crop': tight_crop}",
    "exec(code, ns, ns)",
    "ctx.flush()",
  ].join("\n");
}

function assertFiniteInt(val: unknown, label: string): number {
  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw new DecomposeServiceError(`脚本输出字段 ${label} 必须是有限数字`, 400);
  }
  return Math.round(val);
}

function validateScriptResult(raw: unknown, validLyids: Set<number>): ScriptOutputResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new DecomposeServiceError("result.json 必须是 JSON 对象", 400);
  }
  const obj = raw as Record<string, unknown>;
  const committed = Boolean(obj.committed);
  const summary =
    typeof obj.summary === "string" ? obj.summary.trim().slice(0, MAX_SUMMARY_CHARS) : undefined;
  const rawActions = Array.isArray(obj.actions) ? obj.actions : [];
  const rawPreviews = Array.isArray(obj.previews) ? obj.previews : [];

  const previews = rawPreviews
    .filter((p): p is Record<string, unknown> => Boolean(p) && typeof p === "object")
    .map((p) => ({
      label: typeof p.label === "string" ? p.label.slice(0, 120) : "preview",
      file: typeof p.file === "string" ? p.file : "",
      width: typeof p.width === "number" && Number.isFinite(p.width) ? Math.round(p.width) : 0,
      height: typeof p.height === "number" && Number.isFinite(p.height) ? Math.round(p.height) : 0,
    }))
    .filter((p) => SAFE_FILE_RE.test(p.file));

  const actions: ScriptAction[] = [];
  if (committed) {
    for (const item of rawActions) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new DecomposeServiceError("result.json actions 包含非法项", 400);
      }
      const a = item as Record<string, unknown>;
      if (a.type === "replace") {
        const lyid = assertFiniteInt(a.lyid, "replace.lyid");
        if (!validLyids.has(lyid)) throw new DecomposeServiceError(`replace 引用了不存在的 lyid=${lyid}`, 400);
        if (typeof a.file !== "string" || !SAFE_FILE_RE.test(a.file)) throw new DecomposeServiceError(`非法 replace 文件名: ${String(a.file)}`, 400);
        actions.push({
          type: "replace",
          lyid,
          file: a.file,
          left: assertFiniteInt(a.left, "replace.left"),
          top: assertFiniteInt(a.top, "replace.top"),
          width: Math.max(1, assertFiniteInt(a.width, "replace.width")),
          height: Math.max(1, assertFiniteInt(a.height, "replace.height")),
        });
      } else if (a.type === "add") {
        if (typeof a.name !== "string" || !a.name.trim()) throw new DecomposeServiceError("add.name 必须是非空字符串", 400);
        if (typeof a.file !== "string" || !SAFE_FILE_RE.test(a.file)) throw new DecomposeServiceError(`非法 add 文件名: ${String(a.file)}`, 400);
        let group: string | undefined;
        if (a.group !== undefined) {
          if (typeof a.group !== "string" || !a.group.trim()) {
            throw new DecomposeServiceError("add.group 必须是非空分组路径字符串", 400);
          }
          parseGroupPathSegments(a.group, "add.group");
          group = a.group.trim();
        }
        const vr = typeof a.variantRole === "string" && VALID_VARIANT_ROLES.has(a.variantRole) ? (a.variantRole as PsdLayerVariantRole) : undefined;
        actions.push({
          type: "add",
          name: a.name.trim().slice(0, 120),
          file: a.file,
          left: assertFiniteInt(a.left, "add.left"),
          top: assertFiniteInt(a.top, "add.top"),
          width: Math.max(1, assertFiniteInt(a.width, "add.width")),
          height: Math.max(1, assertFiniteInt(a.height, "add.height")),
          ...(group ? { group } : {}),
          ...(a.index !== undefined ? { index: Math.max(0, assertFiniteInt(a.index, "add.index")) } : {}),
          ...(typeof a.hidden === "boolean" ? { hidden: a.hidden } : {}),
          ...(vr ? { variantRole: vr } : {}),
          ...(Array.isArray(a.tags) ? { tags: a.tags.filter((t): t is string => typeof t === "string").slice(0, 32) } : {}),
        });
      } else if (a.type === "createGroup" || a.type === "move") {
        actions.push(validateGroupAction(a, assertFiniteInt));
      } else if (a.type === "delete") {
        if (!Array.isArray(a.lyids) || a.lyids.length === 0) throw new DecomposeServiceError("delete.lyids 必须是非空数组", 400);
        const lyids = a.lyids.map((v) => assertFiniteInt(v, "delete.lyid"));
        for (const id of lyids) {
          if (!validLyids.has(id)) throw new DecomposeServiceError(`delete 引用了不存在的 lyid=${id}`, 400);
        }
        actions.push({ type: "delete", lyids });
      } else if (a.type === "rename") {
        const lyid = assertFiniteInt(a.lyid, "rename.lyid");
        if (!validLyids.has(lyid)) throw new DecomposeServiceError(`rename 引用了不存在的 lyid=${lyid}`, 400);
        if (typeof a.newName !== "string" || !a.newName.trim()) throw new DecomposeServiceError("rename.newName 必须是非空字符串", 400);
        actions.push({ type: "rename", lyid, newName: a.newName.trim().slice(0, 120) });
      } else if (a.type === "props") {
        const lyid = assertFiniteInt(a.lyid, "props.lyid");
        if (!validLyids.has(lyid)) throw new DecomposeServiceError(`props 引用了不存在的 lyid=${lyid}`, 400);
        let blendMode: string | undefined;
        if (a.blendMode !== undefined) {
          if (typeof a.blendMode !== "string" || !VALID_BLEND_MODES.has(a.blendMode)) {
            throw new DecomposeServiceError(`非法 blendMode: ${String(a.blendMode)}`, 400);
          }
          blendMode = a.blendMode;
        }
        let opacity: number | undefined;
        if (a.opacity !== undefined) {
          if (typeof a.opacity !== "number" || !Number.isFinite(a.opacity) || a.opacity < 0 || a.opacity > 1) {
            throw new DecomposeServiceError(`props.opacity 必须在 [0, 1] 范围内`, 400);
          }
          opacity = a.opacity;
        }
        const vr = typeof a.variantRole === "string" && VALID_VARIANT_ROLES.has(a.variantRole) ? (a.variantRole as PsdLayerVariantRole) : undefined;
        actions.push({
          type: "props",
          lyid,
          ...(typeof a.hidden === "boolean" ? { hidden: a.hidden } : {}),
          ...(opacity !== undefined ? { opacity } : {}),
          ...(blendMode ? { blendMode } : {}),
          ...(typeof a.clipping === "boolean" ? { clipping: a.clipping } : {}),
          ...(a.left !== undefined ? { left: assertFiniteInt(a.left, "props.left") } : {}),
          ...(a.top !== undefined ? { top: assertFiniteInt(a.top, "props.top") } : {}),
          ...(Array.isArray(a.tags) ? { tags: a.tags.filter((t): t is string => typeof t === "string").slice(0, 32) } : {}),
          ...(vr ? { variantRole: vr } : {}),
        });
      } else {
        throw new DecomposeServiceError(`不支持的脚本动作类型: ${String(a.type)}`, 400);
      }
    }
  }
  return { committed, ...(summary ? { summary } : {}), actions, previews };
}

async function encodePreviewPng(raw: Buffer, label: string): Promise<RunDecomposeScriptPreview> {
  const s = sharp(raw, { limitInputPixels: MAX_IMAGE_PIXELS });
  const meta = await s.metadata();
  const w = meta.width ?? 0;
  const h = meta.height ?? 0;
  if (Math.max(w, h) > PREVIEW_MAX_EDGE || meta.format !== "png") {
    const { data, info } = await sharp(raw, { limitInputPixels: MAX_IMAGE_PIXELS })
      .resize({ width: PREVIEW_MAX_EDGE, height: PREVIEW_MAX_EDGE, fit: "inside", withoutEnlargement: true })
      .png()
      .toBuffer({ resolveWithObject: true });
    return { label, mimeType: "image/png", dataBase64: data.toString("base64"), width: info.width, height: info.height };
  }
  return { label, mimeType: "image/png", dataBase64: raw.toString("base64"), width: w, height: h };
}

function killProcessGroup(pid: number | undefined): void {
  if (!pid || pid <= 0) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // 进程已退出
    }
  }
}

export interface ScriptSandboxHost {
  sessionId: string;
  sessionDir: string;
  decomposeDir: string;
  dataDir?: string;
  psdDoc: PsdDocStore;
  requireInitialized(): Promise<void>;
  runExclusive<T>(fn: () => Promise<T>): Promise<T>;
  sandboxOpts?: SandboxCheckOptions;
}

/**
 * 在 OS 沙箱中执行 TS 或 Python 拆图脚本；
 * 仅当脚本显式调用 `ctx.commit(summary)` 且退出码为 0 时，才将变更原子提交为 1 条不可变 PSD 修订。
 */
export async function runDecomposeScript(
  host: ScriptSandboxHost,
  input: RunDecomposeScriptInput,
  signal?: AbortSignal,
): Promise<RunDecomposeScriptResult> {
  const lang = input.lang;
  if (lang !== "ts" && lang !== "py") {
    throw new DecomposeServiceError(`不支持的脚本语言: ${String(lang)}（仅支持 ts / py）`, 400);
  }
  if (!input.code || !input.code.trim()) throw new DecomposeServiceError("脚本内容 code 不能为空", 400);
  const timeoutMs = Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.round(input.timeoutMs ?? DEFAULT_TIMEOUT_MS)));
  const repoRoot = host.sandboxOpts?.repoRoot ?? resolveRepoRoot();
  const health = checkDecomposeSandboxHealth({ ...host.sandboxOpts, repoRoot });
  if (!health.ready) {
    const hint = health.installHint ? `；${health.installHint}` : "";
    throw new DecomposeServiceError(`拆图脚本沙箱依赖未就绪：${health.errors.join("、")}${hint}`, 503);
  }
  if (lang === "py" && !health.pythonReady) {
    throw new DecomposeServiceError("Python CV 沙箱环境未安装，请先执行 just sandbox-py-install", 503);
  }

  return host.runExclusive(async () => {
    await host.requireInitialized();
    const head = await host.psdDoc.getHead();
    const cw = head.manifest.canvas.width;
    const ch = head.manifest.canvas.height;
    const tree = collectManifestTree(head.manifest.nodes);
    const leaves = tree.layers.map((it) => it.rawNode as PsdDocLayerNode);
    const validLyids = new Set(leaves.map((n) => n.lyid));

    const runsRoot = join(host.decomposeDir, "script-runs");
    await mkdir(runsRoot, { recursive: true });
    const rawWorkDir = join(runsRoot, crypto.randomUUID().slice(0, 12));
    const inputDir = join(rawWorkDir, "input");
    const layersDir = join(inputDir, "layers");
    const outDir = join(rawWorkDir, "out");
    const tmpDir = join(rawWorkDir, "tmp");
    await Promise.all([
      mkdir(layersDir, { recursive: true }),
      mkdir(outDir, { recursive: true }),
      mkdir(tmpDir, { recursive: true }),
    ]);
    // macOS 下 /var -> /private/var 软链会导致 Seatbelt allowWrite 失配，必须转为真实路径。
    const workDir = safeRealpath(rawWorkDir);
    const t0 = performance.now();
    let wrappedForCleanup = false;

    try {
      const origPath = join(host.decomposeDir, "original.png");
      if (await Bun.file(origPath).exists()) {
        await cp(origPath, join(inputDir, "original.png"));
      } else {
        const origRgba = await loadOriginalCanvasRgba(host.psdDoc, host.decomposeDir, cw, ch);
        await Bun.write(join(inputDir, "original.png"), await fastPngEncode(origRgba));
      }
      const manifestLayers: ScriptLayerManifestItem[] = [];
      for (const item of tree.layers) {
        const rgba = await host.psdDoc.loadLayerRgba(item.lyid, head.revId);
        const relFile = `input/layers/${item.lyid}.png`;
        await Bun.write(join(workDir, relFile), await fastPngEncode(rgba));
        manifestLayers.push({
          lyid: item.lyid,
          name: item.name,
          left: item.left,
          top: item.top,
          width: item.width,
          height: item.height,
          opacity: item.opacity,
          hidden: item.hidden,
          blendMode: item.blendMode,
          clipping: item.clipping,
          file: relFile,
          groupPath: item.groupPath,
          parentGroupLyid: item.parentGroupLyid,
          ...(item.variantRole ? { variantRole: item.variantRole } : {}),
          ...(item.tags ? { tags: item.tags } : {}),
        });
      }
      const manifest: ScriptManifest = {
        revId: head.revId,
        canvas: { width: cw, height: ch },
        originalFile: "input/original.png",
        layers: manifestLayers,
        groups: tree.groups,
      };
      await Bun.write(join(workDir, "manifest.json"), JSON.stringify(manifest, null, 2));

      const sdkAbsPath = safeRealpath(join(repoRoot, "src/decompose/script-sdk.ts"));
      const pySdkDir = safeRealpath(join(repoRoot, "src/decompose/py-sdk"));
      const runnerPath = join(workDir, lang === "ts" ? "runner.ts" : "runner.py");
      if (lang === "ts") {
        await Bun.write(runnerPath, buildTsRunnerCode(sdkAbsPath, input.code));
      } else {
        await Bun.write(join(workDir, "user_code.py"), input.code);
        await Bun.write(runnerPath, buildPyRunnerCode());
      }

      const denyRead = await buildDenyReadPaths({ repoRoot, sessionDir: host.sessionDir, sessionId: host.sessionId, dataDir: host.dataDir });
      const customConfig: SandboxRuntimeConfig = {
        network: { allowedDomains: [], deniedDomains: [] },
        filesystem: { allowWrite: [workDir], denyRead, denyWrite: [] },
      };
      const cmdStr =
        lang === "ts"
          ? `${quoteShellArg(process.execPath)} run ${quoteShellArg(runnerPath)}`
          : `${quoteShellArg(health.pythonPath!)} ${quoteShellArg(runnerPath)}`;

      const wrapped = await withSandboxLock(async () => {
        await ensureSandboxInitialized(repoRoot, { ...host.sandboxOpts, repoRoot });
        return SandboxManager.wrapWithSandboxArgv(cmdStr, undefined, customConfig, signal, workDir);
      });
      wrappedForCleanup = true;

      const env = buildSanitizedEnv(workDir, pySdkDir, lang);
      // 独立进程组启动，确保超时/取消时可 SIGKILL 整个子进程树避免孤儿进程继续写盘。
      const proc = Bun.spawn(wrapped.argv, { cwd: workDir, env, stdout: "pipe", stderr: "pipe", detached: true } as never);
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        killProcessGroup(proc.pid);
      }, timeoutMs);
      const onAbort = () => killProcessGroup(proc.pid);
      signal?.addEventListener("abort", onAbort, { once: true });

      const [stdoutRaw, stderrRaw, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]).finally(() => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      });

      const elapsedMs = Math.round(performance.now() - t0);
      const stdout = truncateText(stdoutRaw);
      const stderr = truncateText(stderrRaw);
      if (timedOut) throw new DecomposeServiceError(`拆图脚本执行超时（>${timeoutMs}ms）\n${stderr || stdout}`.trim(), 504);
      if (signal?.aborted) throw new DecomposeServiceError("拆图脚本已取消", 499);
      if (exitCode !== 0) {
        throw new DecomposeServiceError(`拆图脚本执行失败（exit=${exitCode}）\n${[stderr, stdout].filter(Boolean).join("\n")}`.trim(), 400);
      }

      const resultFilePath = join(workDir, "out", "result.json");
      if (!existsSync(resultFilePath)) {
        return { lang, committed: false, revId: null, actionsCount: 0, elapsedMs, stdout, stderr, previews: [] };
      }
      const rawJson = readSafeOutFile(join(workDir, "out"), "result.json", MAX_RESULT_JSON_BYTES, true).toString("utf8");
      const parsed = validateScriptResult(JSON.parse(rawJson), validLyids);

      const previews: RunDecomposeScriptPreview[] = [];
      for (const pv of parsed.previews) {
        const bytes = readSafeOutFile(join(workDir, "out"), pv.file, MAX_PNG_BYTES);
        previews.push(await encodePreviewPng(bytes, pv.label));
      }
      if (!parsed.committed || parsed.actions.length === 0) {
        return { lang, committed: false, revId: null, actionsCount: 0, elapsedMs, stdout, stderr, previews };
      }

      const existingIds = leaves.map((n) => n.lyid);
      const nameReg = new UniqueNameRegistry(head.manifest.nodes, existingIds);
      const groupCompiler = new ScriptGroupCompiler(head.manifest, tree.groups, leaves);
      const ops: PsdDocEditOp[] = [];
      const deletedIds = new Set<number>();
      let addedCount = 0;

      for (const act of parsed.actions) {
        if (act.type === "replace") {
          const bytes = readSafeOutFile(join(workDir, "out"), act.file, MAX_PNG_BYTES);
          const meta = await sharp(bytes, { limitInputPixels: MAX_IMAGE_PIXELS }).metadata();
          if ((meta.width ?? 0) * (meta.height ?? 0) > MAX_IMAGE_PIXELS) throw new DecomposeServiceError(`图层像素超限: ${act.file}`, 400);
          ops.push({ op: "replace_layer_pixels", lyid: act.lyid, pixels: await fastDecodeImage(bytes), left: act.left, top: act.top });
        } else if (act.type === "add") {
          const bytes = readSafeOutFile(join(workDir, "out"), act.file, MAX_PNG_BYTES);
          const meta = await sharp(bytes, { limitInputPixels: MAX_IMAGE_PIXELS }).metadata();
          if ((meta.width ?? 0) * (meta.height ?? 0) > MAX_IMAGE_PIXELS) throw new DecomposeServiceError(`图层像素超限: ${act.file}`, 400);
          const parentGroupLyid = act.group ? groupCompiler.ensureGroupPath(ops, act.group) : null;
          const claimedName = nameReg.claim(act.name);
          groupCompiler.registerAddedLayer(act.name, claimedName);
          addedCount++;
          ops.push({
            op: "add_layer",
            parentGroupLyid,
            ...(act.index !== undefined ? { index: act.index } : {}),
            name: claimedName,
            pixels: await fastDecodeImage(bytes),
            left: act.left,
            top: act.top,
            ...(act.hidden ? { hidden: true } : {}),
            ...(act.variantRole ? { variantRole: act.variantRole } : {}),
            ...(act.tags ? { tags: act.tags } : {}),
          });
        } else if (act.type === "createGroup") {
          // 显式先按非 exactOnly 解析 parentGroup（支持唯一嵌套短名），再在目标父节点下 exactOnly 创建避免短名劫持根目录建组。
          const parentGroupLyid = act.parentGroup ? groupCompiler.ensureGroupPath(ops, act.parentGroup) : null;
          groupCompiler.ensureGroupPath(ops, act.name, {
            exactOnly: true,
            parentGroupLyid,
            index: act.index,
            hidden: act.hidden,
          });
        } else if (act.type === "move") {
          const targetGroupLyid = groupCompiler.ensureGroupPath(ops, act.targetGroup);
          const lyids = [...new Set(act.refs.map((r) => groupCompiler.resolveMoveRef(r)))];
          ops.push({
            op: "move_nodes",
            lyids,
            targetGroupLyid,
            ...(act.index !== undefined ? { index: act.index } : {}),
          });
        } else if (act.type === "delete") {
          for (const id of act.lyids) deletedIds.add(id);
          groupCompiler.recordDeleted(act.lyids);
          ops.push({ op: "delete_nodes", lyids: act.lyids });
        } else if (act.type === "rename") {
          groupCompiler.recordRename(act.lyid, act.newName);
          ops.push({ op: "rename_node", lyid: act.lyid, name: act.newName });
        } else if (act.type === "props") {
          ops.push({
            op: "set_layer_props",
            lyid: act.lyid,
            ...(act.hidden !== undefined ? { hidden: act.hidden } : {}),
            ...(act.opacity !== undefined ? { opacity: act.opacity } : {}),
            ...(act.blendMode ? { blendMode: act.blendMode as PsdBlendMode } : {}),
            ...(act.clipping !== undefined ? { clipping: act.clipping } : {}),
            ...(act.left !== undefined ? { left: act.left } : {}),
            ...(act.top !== undefined ? { top: act.top } : {}),
            ...(act.tags ? { tags: act.tags } : {}),
            ...(act.variantRole ? { variantRole: act.variantRole } : {}),
          });
        }
      }

      if (leaves.length - deletedIds.size + addedCount <= 0) {
        throw new DecomposeServiceError("拒绝提交清空全部图层的脚本操作（至少须保留 1 层）", 400);
      }
      const rev = await host.psdDoc.applyOps(ops, parsed.summary || `script(${lang}, ${ops.length} ops)`);
      return { lang, committed: true, revId: rev.revId, summary: parsed.summary, actionsCount: ops.length, elapsedMs, stdout, stderr, previews };
    } finally {
      // Linux bwrap 会递增 activeSandboxCount 并创建占位文件，必须配对回收。
      if (wrappedForCleanup) {
        await withSandboxLock(async () => { SandboxManager.cleanupAfterCommand(); }).catch(() => undefined);
      }
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
}
