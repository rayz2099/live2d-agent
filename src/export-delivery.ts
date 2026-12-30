import { existsSync } from "node:fs";
import { mkdir, readdir, realpath, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { buildZipArchive, type ZipEntryInput } from "./zip-archive";

export class DeliveryError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export interface ExportFileEntry {
  path: string;
  bytes: number;
}

export interface ExportRecord {
  exportedAt: string;
  historyNodeId?: string;
  target: string;
  motion?: string;
  outputDir?: string;
  fileName?: string;
  filePath?: string;
  downloadUrl?: string;
  files?: ExportFileEntry[];
  assets: string[];
  report?: unknown;
}

/** 将文件名清理为跨平台安全基名，避免斜杠或保留字符导致写出越界。 */
export function sanitizeFileStem(raw: string, emptyReplacement: string): string {
  const cleaned = raw.trim().replace(/[\\/:*?"<>|\0]+/g, "_").replace(/\s+/g, "_");
  return cleaned.length > 0 ? cleaned : emptyReplacement;
}

/** 构造安全的导出文件名主干，避开 AssetLibrary 保留敏感词与前导点号。 */
export function buildSafeExportStem(rawName: string, fallbackId: string): string {
  const stem = sanitizeFileStem(rawName, fallbackId).replace(/^\.+/, "");
  const reserved = /^(?:config|credentials?|secrets?|tokens?|passwords?|sessions?)(?:[.-]|$)/i;
  if (!stem || reserved.test(stem)) {
    return `spine_${fallbackId}`;
  }
  return stem;
}

/** 校验并规范化画师指定的另存为目录，支持 `~/` 展开但拒绝相对路径。 */
export function resolveCustomOutputDir(rawDir: string): string {
  const trimmed = rawDir.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new DeliveryError("另存为目录不能为空且不得包含非法字符", 400);
  }
  const expanded =
    trimmed === "~"
      ? homedir()
      : trimmed.startsWith("~/")
        ? join(homedir(), trimmed.slice(2))
        : trimmed;
  if (!isAbsolute(expanded)) {
    throw new DeliveryError("另存为目录必须是绝对路径（支持 ~/ 开头）", 400);
  }
  return resolve(expanded);
}

/** 读取并校验导出记录内记录的输出目录；兼容历史未写 outputDir 字段的导出记录。 */
export function inferRecordOutputDir(record: ExportRecord): string | null {
  if (typeof record.outputDir === "string" && record.outputDir.trim()) {
    return record.outputDir;
  }
  if (Array.isArray(record.files) && record.files[0]?.path) {
    return dirname(record.files[0].path);
  }
  const rep = record.report as { directory?: unknown; files?: Array<{ path?: unknown }> } | undefined;
  if (rep && typeof rep.directory === "string" && rep.directory.trim()) {
    return rep.directory;
  }
  const firstRepFile = rep?.files?.[0]?.path;
  if (typeof firstRepFile === "string" && firstRepFile.trim()) {
    return dirname(firstRepFile);
  }
  return null;
}

/** 判定目标路径是否在允许列表根目录之内或命中已记录的交付产物，防止 /reveal 被滥用为任意系统文件探测器。 */
export async function assertAllowedRevealTarget(
  targetRaw: string,
  allowedRoots: string[],
  exactAllowed: string[] = [],
): Promise<string> {
  const trimmed = targetRaw.trim();
  if (!trimmed || trimmed.includes("\0") || !isAbsolute(trimmed)) {
    throw new DeliveryError("打开目录仅接受有效的绝对路径", 400);
  }
  const candidate = await realpath(trimmed).catch((err) => {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new DeliveryError(`目标目录或文件不存在：${trimmed}`, 404);
    }
    throw err;
  });
  for (const exact of exactAllowed) {
    if (!exact) continue;
    const realExact = await realpath(exact).catch(() => null);
    if (realExact && candidate === realExact) return candidate;
  }
  for (const root of allowedRoots) {
    if (!root) continue;
    const realRoot = await realpath(root).catch(() => null);
    if (!realRoot) continue;
    if (candidate === realRoot || candidate.startsWith(`${realRoot}${sep}`)) {
      return candidate;
    }
  }
  throw new DeliveryError("禁止打开项目或导出目录之外的路径", 403);
}

/** 在本机桌面文件管理器（macOS Finder）中打开保存目录或高亮定位目标文件。 */
export async function revealInFinder(targetPath: string): Promise<void> {
  const st = await stat(targetPath).catch((err) => {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new DeliveryError(`目录或文件不存在：${targetPath}`, 404);
    }
    throw err;
  });
  const cmd =
    process.platform === "darwin"
      ? st.isFile()
        ? ["open", "-R", targetPath]
        : ["open", targetPath]
      : process.platform === "win32"
        ? st.isFile()
          ? ["explorer", `/select,${targetPath}`]
          : ["explorer", targetPath]
        : ["xdg-open", st.isFile() ? dirname(targetPath) : targetPath];

  const proc = Bun.spawn(cmd, { stdout: "ignore", stderr: "pipe" });
  const exitCode = await proc.exited;
  if (process.platform !== "win32" && exitCode !== 0) {
    const errText = await new Response(proc.stderr).text();
    throw new DeliveryError(`打开 Finder 失败：${errText.trim() || `exit ${exitCode}`}`, 500);
  }
}

/** 调起 macOS Finder 原生目录选择对话框，供画师直接浏览本机另存为目录。 */
export async function pickDirectoryInFinder(
  promptText = "选择导出成品或工程另存为目录",
): Promise<{ path: string | null; cancelled: boolean }> {
  if (process.platform !== "darwin") {
    throw new DeliveryError("当前系统不支持拉起 macOS Finder 选择框，请直接填写绝对路径", 400);
  }
  const script = `POSIX path of (choose folder with prompt ${JSON.stringify(promptText)})`;
  const proc = Bun.spawn(["osascript", "-e", script], { stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (exitCode === 0) {
    const picked = stdout.trim();
    const normalized = picked.length > 1 && picked.endsWith("/") ? picked.slice(0, -1) : picked;
    return { path: normalized, cancelled: false };
  }
  if (stderr.includes("-128") || stderr.includes("User canceled")) {
    return { path: null, cancelled: true };
  }
  throw new DeliveryError(`无法打开 Finder 选择框：${stderr.trim() || `exit ${exitCode}`}`, 400);
}

/** 递归收集待归档的普通文件并保留原始修改时间，拒绝软链接穿越导出目录。 */
async function collectZipEntries(realRoot: string, dirPath: string, out: ZipEntryInput[]): Promise<void> {
  const items = await readdir(dirPath, { withFileTypes: true });
  for (const item of items) {
    if (item.name.startsWith(".")) continue;
    if (item.isSymbolicLink()) {
      throw new DeliveryError(`导出目录包含不允许的软链接：${item.name}`, 403);
    }
    const fullPath = join(dirPath, item.name);
    if (item.isDirectory()) {
      await collectZipEntries(realRoot, fullPath, out);
      continue;
    }
    if (!item.isFile()) continue;
    const realFile = await realpath(fullPath);
    if (!realFile.startsWith(`${realRoot}${sep}`)) {
      throw new DeliveryError(`导出文件超出目录边界：${item.name}`, 403);
    }
    const fileInfo = await stat(realFile);
    const fileHandle = Bun.file(realFile);
    const buf = await fileHandle.arrayBuffer();
    const relFromRoot = relative(realRoot, fullPath);
    const relPath = relFromRoot.split(sep).join("/");
    const dataBytes = new Uint8Array(buf);
    out.push({ path: relPath, data: dataBytes, modifiedAt: fileInfo.mtime });
  }
}

/** 将导出目录实时打包为纯内置标准 PKZIP 流，摆脱外部 /usr/bin/zip 依赖以适配任意部署环境。 */
export async function packDirectoryZip(dirPath: string): Promise<Uint8Array> {
  const st = await stat(dirPath).catch((err) => {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new DeliveryError("导出目录已不存在，请重新导出", 404);
    }
    throw err;
  });
  if (!st.isDirectory()) {
    throw new DeliveryError("导出路径不是目录，无法打包下载", 400);
  }
  const realRoot = await realpath(dirPath);
  const entries: ZipEntryInput[] = [];
  await collectZipEntries(realRoot, realRoot, entries);
  entries.sort((a, b) => a.path.localeCompare(b.path));
  return buildZipArchive(entries);
}

export type BinaryLookupSource = "env" | "runtime" | "bundled" | "path" | "missing";

export interface ResolvedBinaryInfo {
  available: boolean;
  path: string | null;
  source: BinaryLookupSource;
}

/** 根据当前平台补全可执行文件后缀，避免 Windows 下查找 ffmpeg/ffprobe 遗漏 .exe。 */
function platformExeName(baseName: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32" && !baseName.toLowerCase().endsWith(".exe")) {
    return `${baseName}.exe`;
  }
  return baseName;
}

/**
 * 按优先级查找可执行文件（env 覆盖 -> LIVE2D_RUNTIME_DIR -> 仓库 ./bin -> 系统 PATH）。
 * 优先采用桌面 Env Pack 运行时目录，保证 Lite App 与外部环境包彻底解耦且跨 macOS/Windows 生效。
 */
export function locateMediaBinary(
  baseName: "ffmpeg" | "ffprobe",
  envKeys: string[],
  opts?: { runtimeDir?: string | null; platform?: NodeJS.Platform },
): ResolvedBinaryInfo {
  const platform = opts?.platform ?? process.platform;
  const exeName = platformExeName(baseName, platform);

  for (const key of envKeys) {
    const val = process.env[key]?.trim();
    if (val && existsSync(val)) {
      return { available: true, path: val, source: "env" };
    }
  }

  const runtimeDir = (opts?.runtimeDir ?? process.env.LIVE2D_RUNTIME_DIR)?.trim();
  if (runtimeDir) {
    const runtimeCandidates = [
      join(runtimeDir, "bin", exeName),
      join(runtimeDir, exeName),
    ];
    for (const candidate of runtimeCandidates) {
      if (existsSync(candidate)) {
        return { available: true, path: candidate, source: "runtime" };
      }
    }
  }

  const bundled = resolve(import.meta.dir, "../bin", exeName);
  if (existsSync(bundled)) {
    return { available: true, path: bundled, source: "bundled" };
  }

  const fromPath = Bun.which(exeName) ?? (exeName !== baseName ? Bun.which(baseName) : null);
  if (fromPath) {
    return { available: true, path: fromPath, source: "path" };
  }

  return { available: false, path: null, source: "missing" };
}

/** 非抛错形式探测 ffmpeg 路径与来源，供桌面状态面板展示。 */
export function tryResolveFfmpegBin(runtimeDir?: string | null): ResolvedBinaryInfo {
  return locateMediaBinary("ffmpeg", ["LIVE2D_ENV_FFMPEG", "PSD2LIVE_FFMPEG"], { runtimeDir });
}

/** 非抛错形式探测 ffprobe 路径与来源，供桌面状态面板展示。 */
export function tryResolveFfprobeBin(runtimeDir?: string | null): ResolvedBinaryInfo {
  return locateMediaBinary("ffprobe", ["LIVE2D_ENV_FFPROBE", "PSD2LIVE_FFPROBE"], { runtimeDir });
}

/** 解析 ffmpeg 可执行文件（优先 env / LIVE2D_RUNTIME_DIR，其次 ./bin/ffmpeg(.exe)，再回退 PATH）。 */
export function resolveFfmpegBin(): string {
  const info = tryResolveFfmpegBin();
  if (!info.available || !info.path) {
    throw new DeliveryError("缺少 ffmpeg（请安装桌面环境包 env-v1、设置 LIVE2D_ENV_FFMPEG 或执行 just ffmpeg-install）", 500);
  }
  return info.path;
}

/** 解析 ffprobe 可执行文件（优先 env / LIVE2D_RUNTIME_DIR，其次 ./bin/ffprobe(.exe)，再回退 PATH）。 */
export function resolveFfprobeBin(): string {
  const info = tryResolveFfprobeBin();
  if (!info.available || !info.path) {
    throw new DeliveryError("缺少 ffprobe（请安装桌面环境包 env-v1、设置 LIVE2D_ENV_FFPROBE 或执行 just ffmpeg-install）", 500);
  }
  return info.path;
}

export type VideoExportFormat = "mp4" | "webm" | "mov";

export interface ProbedVideoMetadata {
  durationSec: number;
  width: number;
  height: number;
  codec: string;
  pixFmt: string;
  hasAlpha: boolean;
  frameCount: number | null;
}

const ALPHA_PIX_FMT_RE = /yuva|rgba|bgra|argb|abgr|gbrap|ya\d/i;

function throwIfVideoAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DeliveryError("视频导出已取消", 499);
  }
}

/** 探测输入视频主轨编码名，用于在 WebM 透明通道转码时显式选用 libvpx 解码器（避免内置 vp9 丢弃 Alpha 平面）。 */
async function probeInputVideoCodec(filePath: string, signal?: AbortSignal): Promise<string> {
  throwIfVideoAborted(signal);
  const ffprobe = resolveFfprobeBin();
  const proc = Bun.spawn(
    [
      ffprobe,
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=codec_name",
      "-of",
      "default=nw=1:nk=1",
      filePath,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const onAbort = () => {
    try {
      proc.kill();
    } catch {
      /* 子进程可能已退出 */
    }
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
  try {
    const [exitCode, outText] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
    throwIfVideoAborted(signal);
    if (exitCode !== 0) return "";
    return outText.trim().split(/\r?\n/)[0]?.trim().toLowerCase() ?? "";
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

/** 调用 ffprobe 校验生成视频是否合法可读并提取时长、分辨率与透明通道信息。 */
export async function probeVideoMetadata(filePath: string, signal?: AbortSignal): Promise<ProbedVideoMetadata> {
  throwIfVideoAborted(signal);
  const ffprobe = resolveFfprobeBin();
  const proc = Bun.spawn(
    [
      ffprobe,
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=width,height,nb_frames,codec_name,pix_fmt,duration:stream_tags=alpha_mode",
      "-show_entries",
      "format=duration",
      "-of",
      "json",
      filePath,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const onAbort = () => {
    try {
      proc.kill();
    } catch {
      /* 子进程可能已退出 */
    }
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  // 注册监听器后二次复查，消除 throwIfVideoAborted 与 addEventListener 之间的漏触发窗口。
  if (signal?.aborted) onAbort();
  try {
    const [exitCode, outText, errText] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    throwIfVideoAborted(signal);
    if (exitCode !== 0) {
      throw new DeliveryError(`视频校验失败（ffprobe exit ${exitCode}）：${errText.trim().slice(0, 240)}`, 500);
    }
    const parsed = JSON.parse(outText) as {
      streams?: Array<{
        width?: number;
        height?: number;
        nb_frames?: string;
        codec_name?: string;
        pix_fmt?: string;
        duration?: string;
        tags?: { alpha_mode?: string };
      }>;
      format?: { duration?: string };
    };
    const stream = parsed.streams?.[0];
    const width = Number(stream?.width ?? 0);
    const height = Number(stream?.height ?? 0);
    const fmtDur = Number(parsed.format?.duration ?? 0);
    const strDur = Number(stream?.duration ?? 0);
    const durationSec = fmtDur > 0 ? fmtDur : strDur > 0 ? strDur : 0;
    const rawFrames = stream?.nb_frames !== undefined ? Number(stream.nb_frames) : NaN;
    const frameCount = Number.isFinite(rawFrames) && rawFrames > 0 ? Math.round(rawFrames) : null;
    const codec = String(stream?.codec_name ?? "");
    const rawPixFmt = String(stream?.pix_fmt ?? "");
    // 内置 vp9/vp8 解码器不会切换至 libvpx，ffprobe 仅返回 yuv420p，须结合 Matroska alpha_mode=1 识别真实透明平面。
    const alphaTag = stream?.tags?.alpha_mode === "1";
    const hasAlpha = ALPHA_PIX_FMT_RE.test(rawPixFmt) || alphaTag;
    const pixFmt =
      alphaTag && rawPixFmt === "yuv420p" && (codec === "vp9" || codec === "vp8")
        ? "yuva420p"
        : rawPixFmt;
    if (!(durationSec > 0) || !(width > 0) || !(height > 0)) {
      throw new DeliveryError(`视频产物异常（duration=${durationSec}, ${width}x${height}）`, 500);
    }
    return {
      durationSec: Math.round(durationSec * 1000) / 1000,
      width,
      height,
      codec,
      pixFmt,
      hasAlpha,
      frameCount,
    };
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

/** 仅依据头部字节与总长度校验原始视频流魔数，避免将数百 MB 流完整读入内存。 */
export function validateRawVideoHeaderBytes(head: Uint8Array, totalBytes: number, ext: string): void {
  if (totalBytes < 64 || head.byteLength < 8) {
    throw new DeliveryError(`原始视频流过短或为空（仅 ${totalBytes} 字节，format=${ext}）`, 400);
  }
  const headHex = Array.from(head.subarray(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
  if (ext === "mjpeg") {
    if (head[0] !== 0xff || head[1] !== 0xd8) {
      throw new DeliveryError(`MJPEG 帧流缺少 JPEG SOI 魔数（head=0x${headHex}, bytes=${totalBytes}）`, 400);
    }
    return;
  }
  if (ext === "mpng") {
    const pngSig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    const ok = pngSig.every((byte, idx) => head[idx] === byte);
    if (!ok) {
      throw new DeliveryError(`MPNG 帧流缺少 PNG 魔数（head=0x${headHex}, bytes=${totalBytes}）`, 400);
    }
    return;
  }
  if (ext === "webm") {
    if (head[0] !== 0x1a || head[1] !== 0x45 || head[2] !== 0xdf || head[3] !== 0xa3) {
      throw new DeliveryError(`WebM 流缺少 EBML 魔数（head=0x${headHex}, bytes=${totalBytes}）`, 400);
    }
    return;
  }
  if (ext === "mp4") {
    const sig = Buffer.from(head.subarray(4, 8)).toString("ascii");
    if (sig !== "ftyp") {
      throw new DeliveryError(`MP4 流缺少 ftyp 标识（head=0x${headHex}, bytes=${totalBytes}）`, 400);
    }
  }
}

/**
 * 直接从落盘临时文件转码封装为标准可回放视频文件（支持 AbortSignal 立即终止 FFmpeg 与清理残缺产物），
 * 并校验头部魔数与输出视频的 ffprobe 可读性及透明通道元数据。
 */
export async function transcodeWebglVideoFile(opts: {
  inputFilePath: string;
  inputExt: string;
  format: VideoExportFormat;
  outFilePath: string;
  fps?: number;
  signal?: AbortSignal;
}): Promise<{
  path: string;
  bytes: number;
  durationSec: number;
  width: number;
  height: number;
  codec: string;
  pixFmt: string;
  hasAlpha: boolean;
  frameCount: number | null;
}> {
  throwIfVideoAborted(opts.signal);
  const ffmpeg = resolveFfmpegBin();
  const outDir = dirname(opts.outFilePath);
  await mkdir(outDir, { recursive: true });
  const safeExt = sanitizeFileStem(opts.inputExt.replace(/^\.+/, ""), "webm").toLowerCase();
  const inInfo = await stat(opts.inputFilePath);
  const headBuf = new Uint8Array(await Bun.file(opts.inputFilePath).slice(0, 64).arrayBuffer());
  validateRawVideoHeaderBytes(headBuf, inInfo.size, safeExt);

  const safeFps = Math.max(10, Math.min(60, Math.round(opts.fps ?? 30)));
  let inputArgs: string[];
  if (safeExt === "mjpeg") {
    inputArgs = ["-f", "mjpeg", "-framerate", String(safeFps), "-i", opts.inputFilePath];
  } else if (safeExt === "mpng") {
    inputArgs = ["-f", "png_pipe", "-framerate", String(safeFps), "-i", opts.inputFilePath];
  } else if (safeExt === "webm" && (opts.format === "mov" || opts.format === "webm")) {
    // 内置 vp9 解码器会丢弃 WebM Alpha 平面，必须按编码显式切换至 libvpx 解码器以保留透明通道。
    const inCodec = await probeInputVideoCodec(opts.inputFilePath, opts.signal);
    if (inCodec === "vp9") inputArgs = ["-c:v", "libvpx-vp9", "-i", opts.inputFilePath];
    else if (inCodec === "vp8") inputArgs = ["-c:v", "libvpx", "-i", opts.inputFilePath];
    else inputArgs = ["-i", opts.inputFilePath];
  } else {
    inputArgs = ["-i", opts.inputFilePath];
  }
  // 显式转换至 BT.709 limited(tv) 范围并写入帧级 setparams + 容器 VUI 元数据，防止跨播放器色偏。
  const scaleFilter =
    safeExt === "mjpeg"
      ? "pad=ceil(iw/2)*2:ceil(ih/2)*2,scale=in_color_matrix=bt601:in_range=full:out_color_matrix=bt709:out_range=tv,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv"
      : "pad=ceil(iw/2)*2:ceil(ih/2)*2,scale=out_color_matrix=bt709:out_range=tv,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv";
  const alphaInRange = safeExt === "mjpeg" ? "in_color_matrix=bt601:in_range=full:" : "";
  // pad 必须指定 color=black@0，防止奇数宽高补出 1px 不透明黑边污染透明边缘。
  const movFilter = `pad=ceil(iw/2)*2:ceil(ih/2)*2:color=black@0,scale=${alphaInRange}out_color_matrix=bt709:out_range=tv,format=yuva444p10le,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv`;
  const webmFilter = `pad=ceil(iw/2)*2:ceil(ih/2)*2:color=black@0,scale=${alphaInRange}out_color_matrix=bt709:out_range=tv,format=yuva420p,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv`;
  const colorTags = [
    "-colorspace",
    "bt709",
    "-color_primaries",
    "bt709",
    "-color_trc",
    "bt709",
    "-color_range",
    "tv",
  ];
  let codecArgs: string[];
  if (opts.format === "mp4") {
    codecArgs = [
      "-c:v",
      "libx264",
      "-preset",
      "fast",
      "-vf",
      scaleFilter,
      "-pix_fmt",
      "yuv420p",
      ...colorTags,
      "-crf",
      "18",
      "-movflags",
      "+faststart",
    ];
  } else if (opts.format === "mov") {
    codecArgs = [
      "-c:v",
      "prores_ks",
      "-profile:v",
      "4444",
      "-vendor",
      "apl0",
      "-alpha_bits",
      "16",
      "-vf",
      movFilter,
      "-pix_fmt",
      "yuva444p10le",
      ...colorTags,
      "-movflags",
      "+faststart",
    ];
  } else {
    codecArgs = [
      "-c:v",
      "libvpx-vp9",
      "-vf",
      webmFilter,
      "-pix_fmt",
      "yuva420p",
      ...colorTags,
      "-crf",
      "24",
      "-b:v",
      "0",
      "-deadline",
      "good",
      "-cpu-used",
      "4",
      "-row-mt",
      "1",
      "-auto-alt-ref",
      "0",
    ];
  }
  const args = [ffmpeg, "-hide_banner", "-loglevel", "error", "-y", ...inputArgs, ...codecArgs, opts.outFilePath];
  const proc = Bun.spawn(args, { stdout: "ignore", stderr: "pipe" });
  const onAbort = () => {
    try {
      proc.kill();
    } catch {
      /* 子进程可能已退出 */
    }
  };
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  if (opts.signal?.aborted) onAbort();
  let completed = false;
  try {
    const [exitCode, errText] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    throwIfVideoAborted(opts.signal);
    if (exitCode !== 0) {
      const headHex = Array.from(headBuf.subarray(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
      throw new DeliveryError(
        `视频转码失败（in=${inInfo.size}B ext=${safeExt} head=0x${headHex}）：${errText.trim().slice(0, 300) || `exit ${exitCode}`}`,
        500,
      );
    }
    const info = await stat(opts.outFilePath);
    const meta = await probeVideoMetadata(opts.outFilePath, opts.signal);
    completed = true;
    return {
      path: opts.outFilePath,
      bytes: info.size,
      durationSec: meta.durationSec,
      width: meta.width,
      height: meta.height,
      codec: meta.codec,
      pixFmt: meta.pixFmt,
      hasAlpha: meta.hasAlpha,
      frameCount: meta.frameCount,
    };
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
    if (!completed) {
      await rm(opts.outFilePath, { force: true }).catch(() => {});
    }
  }
}

/**
 * 将内存中的浏览器 WebGL 录制流或离屏 MJPEG/MPNG 帧流写入临时文件后委托 transcodeWebglVideoFile 转码。
 */
export async function transcodeWebglVideo(opts: {
  inputBytes: Uint8Array;
  inputExt: string;
  format: VideoExportFormat;
  outFilePath: string;
  fps?: number;
  signal?: AbortSignal;
}): Promise<{
  path: string;
  bytes: number;
  durationSec: number;
  width: number;
  height: number;
  codec: string;
  pixFmt: string;
  hasAlpha: boolean;
  frameCount: number | null;
}> {
  const outDir = dirname(opts.outFilePath);
  await mkdir(outDir, { recursive: true });
  const safeExt = sanitizeFileStem(opts.inputExt.replace(/^\.+/, ""), "webm").toLowerCase();
  validateRawVideoHeaderBytes(opts.inputBytes.subarray(0, 64), opts.inputBytes.byteLength, safeExt);
  const tmpIn = join(outDir, `.webgl-raw-${crypto.randomUUID()}.${safeExt}`);
  await Bun.write(tmpIn, opts.inputBytes);
  try {
    return await transcodeWebglVideoFile({
      inputFilePath: tmpIn,
      inputExt: safeExt,
      format: opts.format,
      outFilePath: opts.outFilePath,
      fps: opts.fps,
      signal: opts.signal,
    });
  } finally {
    await rm(tmpIn, { force: true }).catch(() => {});
  }
}

/** 安全定位导出目录中的单个文件，防止文件名参数触发路径穿越。 */
export async function resolveExportedFile(outDir: string, rawFileName: string): Promise<{ path: string; name: string }> {
  const cleanName = basename(rawFileName.trim());
  if (!cleanName || cleanName !== rawFileName.trim() || cleanName.includes("\0")) {
    throw new DeliveryError("非法的下载文件名", 400);
  }
  const realRoot = await realpath(outDir).catch(() => {
    throw new DeliveryError("导出目录不存在", 404);
  });
  const candidate = await realpath(join(realRoot, cleanName)).catch(() => {
    throw new DeliveryError(`导出文件不存在：${cleanName}`, 404);
  });
  if (!candidate.startsWith(`${realRoot}${sep}`)) {
    throw new DeliveryError("禁止访问导出目录外的文件", 403);
  }
  return { path: candidate, name: cleanName };
}

export async function readSessionExportRecord(sessionRoot: string): Promise<ExportRecord | null> {
  const file = Bun.file(join(sessionRoot, "output", "export.json"));
  if (!(await file.exists())) return null;
  return (await file.json()) as ExportRecord;
}

export async function writeSessionExportRecord(sessionRoot: string, record: ExportRecord): Promise<void> {
  const recordDir = join(sessionRoot, "output");
  await mkdir(recordDir, { recursive: true });
  await Bun.write(join(recordDir, "export.json"), JSON.stringify(record, null, 2));
}

/** 生成兼容 ASCII 浏览器与 UTF-8 文件名的 Content-Disposition 下载响应头。 */
export function buildDownloadDisposition(fileName: string): string {
  const ascii = fileName.replace(/[^\x20-\x7e"]/g, "_").replace(/"/g, "_") || "export";
  const encoded = encodeURIComponent(fileName);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/**
 * 统一响应成品或视频下载：支持单文件参数或视频直下，未指定文件时实时打包整套目录为 .zip。
 */
export async function serveSessionExportDownload(opts: {
  sessionId: string;
  projectName: string;
  sessionRoot: string;
  reqUrl: string;
  rangeHeader?: string | null;
}): Promise<Response> {
  const record = await readSessionExportRecord(opts.sessionRoot);
  if (!record) {
    throw new DeliveryError("尚未导出成品", 404);
  }
  const outDir = inferRecordOutputDir(record);
  if (!outDir) {
    throw new DeliveryError("导出记录缺少输出目录", 404);
  }

  const urlObj = new URL(opts.reqUrl);
  const reqFile = urlObj.searchParams.get("file");
  const isSingleFileTarget =
    (record.target === "mp4" || record.target === "webm" || record.target === "mov" || record.target === "psd") &&
    record.files?.length === 1;
  const fallbackSingleFile = isSingleFileTarget ? basename(record.files![0]!.path) : null;
  const targetFile = reqFile ?? fallbackSingleFile;

  if (targetFile) {
    const cleanTarget = basename(targetFile.trim());
    // 优先匹配已登记在导出清单中的文件目录，使同一会话分批导出的多条动作视频均可直连下载播放。
    const listed = record.files?.find((entry) => basename(entry.path) === cleanTarget);
    const searchDir = listed ? dirname(listed.path) : outDir;
    const resolved = await resolveExportedFile(searchDir, targetFile);
    const ext = extname(resolved.name).toLowerCase();
    const ct =
      ext === ".mp4"
        ? "video/mp4"
        : ext === ".webm"
          ? "video/webm"
          : ext === ".mov"
            ? "video/quicktime"
            : ext === ".psd"
              ? "image/vnd.adobe.photoshop"
              : ext === ".zip"
                ? "application/zip"
                : "application/octet-stream";
    const file = Bun.file(resolved.path);
    const totalSize = file.size;
    const disp = buildDownloadDisposition(resolved.name);
    const baseHeaders: Record<string, string> = {
      "Content-Type": ct,
      "Content-Disposition": disp,
      "Cache-Control": "no-store",
      "Accept-Ranges": "bytes",
    };
    // 支持单段 HTTP Range，确保浏览器内联 <video> 播放与拖动 WebM/MP4 流畅。
    const rawRange = opts.rangeHeader?.trim();
    if (rawRange && totalSize > 0) {
      const m = /^bytes=(\d*)-(\d*)$/i.exec(rawRange);
      if (m && (m[1] !== "" || m[2] !== "")) {
        let start = m[1] === "" ? NaN : Number(m[1]);
        let end = m[2] === "" ? NaN : Number(m[2]);
        if (Number.isNaN(start) && !Number.isNaN(end)) {
          start = Math.max(0, totalSize - end);
          end = totalSize - 1;
        } else if (!Number.isNaN(start) && Number.isNaN(end)) {
          end = totalSize - 1;
        }
        if (Number.isFinite(start) && Number.isFinite(end) && start >= 0 && start <= end && start < totalSize) {
          const clampedEnd = Math.min(end, totalSize - 1);
          const len = clampedEnd - start + 1;
          return new Response(file.slice(start, clampedEnd + 1), {
            status: 206,
            headers: {
              ...baseHeaders,
              "Content-Range": `bytes ${start}-${clampedEnd}/${totalSize}`,
              "Content-Length": String(len),
            },
          });
        }
        return new Response(null, {
          status: 416,
          headers: { "Content-Range": `bytes */${totalSize}` },
        });
      }
    }
    return new Response(file, {
      headers: {
        ...baseHeaders,
        "Content-Length": String(totalSize),
      },
    });
  }

  const zipBytes = await packDirectoryZip(outDir);
  const stem = sanitizeFileStem(opts.projectName, opts.sessionId);
  const defaultZipName = `${stem}-${sanitizeFileStem(record.target, "export")}.zip`;
  const hasExplicitZip = typeof record.fileName === "string" && record.fileName.toLowerCase().endsWith(".zip");
  const zipName = hasExplicitZip ? record.fileName! : defaultZipName;
  const zipBody = Buffer.from(zipBytes);
  const zipDisp = buildDownloadDisposition(zipName);
  const zipHeaders = {
    "Content-Type": "application/zip",
    "Content-Disposition": zipDisp,
    "Cache-Control": "no-store",
  };
  return new Response(zipBody, { headers: zipHeaders });
}
