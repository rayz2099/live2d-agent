import { mkdir, readdir, stat } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import { createCanvas, loadImage, type Image } from "@napi-rs/canvas";
import type { ImageOut } from "../agent/events";
import { resolveFfmpegBin, resolveFfprobeBin } from "../export-delivery";

export const MAX_CHAT_VIDEO_BYTES = 10 * 1024 * 1024; // 10 MB

export class VideoInputError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export interface VideoDiskMeta {
  videoId: string;
  fileName: string;
  ext: "mp4" | "webm" | "mov";
  mimeType: string;
  bytes: number;
  duration: number;
  width: number;
  height: number;
  fps: number;
  createdAt: string;
}

export interface VideoAttachmentMeta {
  videoId: string;
  fileName: string;
  mimeType: string;
  bytes: number;
  duration: number;
  width: number;
  height: number;
  fps: number;
  videoUrl: string;
  contactSheet: ImageOut;
  keyframes: ImageOut[];
}

const VID_RE = /^vid-[a-z0-9]+-[a-f0-9]+$/;

const EXT_TO_MIME: Record<"mp4" | "webm" | "mov", string> = {
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
};

function detectVideoFormat(fileName: string, rawType: string): { ext: "mp4" | "webm" | "mov"; mimeType: string } {
  const lowerExt = extname(fileName).toLowerCase();
  if (lowerExt === ".mp4") return { ext: "mp4", mimeType: EXT_TO_MIME.mp4 };
  if (lowerExt === ".webm") return { ext: "webm", mimeType: EXT_TO_MIME.webm };
  if (lowerExt === ".mov") return { ext: "mov", mimeType: EXT_TO_MIME.mov };
  const lowerType = rawType.toLowerCase();
  if (lowerType.includes("mp4")) return { ext: "mp4", mimeType: EXT_TO_MIME.mp4 };
  if (lowerType.includes("webm")) return { ext: "webm", mimeType: EXT_TO_MIME.webm };
  if (lowerType.includes("quicktime")) return { ext: "mov", mimeType: EXT_TO_MIME.mov };
  throw new VideoInputError("仅支持 MP4、WebM 或 MOV 参考视频（10 MB 以内）", 400);
}

function parseFrameRate(raw: string | undefined): number {
  if (!raw || !raw.includes("/")) {
    const num = Number(raw);
    return Number.isFinite(num) && num > 0 ? Math.round(num * 100) / 100 : 30;
  }
  const [nStr, dStr] = raw.split("/");
  const n = Number(nStr);
  const d = Number(dStr);
  if (!Number.isFinite(n) || !Number.isFinite(d) || d <= 0 || n <= 0) return 30;
  return Math.round((n / d) * 100) / 100;
}

/** 通过项目内置 ffprobe 读取真实分辨率、时长与帧率，拒绝无视频轨或损坏容器。 */
export async function probeVideo(filePath: string): Promise<{ duration: number; width: number; height: number; fps: number }> {
  const ffprobe = resolveFfprobeBin();
  const proc = Bun.spawn(
    [
      ffprobe,
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=width,height,r_frame_rate,duration:format=duration",
      "-of",
      "json",
      filePath,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (exitCode !== 0) {
    throw new VideoInputError(`解析视频失败：${stderr.trim() || `ffprobe exit ${exitCode}`}`, 400);
  }
  const parsed = JSON.parse(stdout) as {
    streams?: Array<{ width?: number; height?: number; r_frame_rate?: string; duration?: string }>;
    format?: { duration?: string };
  };
  const stream = parsed.streams?.[0];
  if (!stream || !stream.width || !stream.height) {
    throw new VideoInputError("视频文件不包含有效画面轨道", 400);
  }
  const rawDur = Number(stream.duration ?? parsed.format?.duration);
  if (!Number.isFinite(rawDur) || rawDur <= 0) {
    throw new VideoInputError("无法识别有效视频时长，请确认视频未损坏", 400);
  }
  return {
    duration: Math.round(rawDur * 1000) / 1000,
    width: stream.width,
    height: stream.height,
    fps: parseFrameRate(stream.r_frame_rate),
  };
}

async function extractPngAt(ffmpeg: string, videoPath: string, timeSec: number): Promise<Image> {
  const proc = Bun.spawn(
    [
      ffmpeg,
      "-hide_banner",
      "-loglevel",
      "error",
      "-ss",
      timeSec.toFixed(3),
      "-i",
      videoPath,
      "-frames:v",
      "1",
      "-vf",
      "scale='min(768,iw)':-2",
      "-f",
      "image2pipe",
      "-vcodec",
      "png",
      "-",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [exitCode, buf, errText] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).text(),
  ]);
  if (exitCode !== 0 || buf.byteLength === 0) {
    throw new VideoInputError(`抽帧失败（t=${timeSec.toFixed(2)}s）：${errText.trim() || "无图像输出"}`, 400);
  }
  return loadImage(Buffer.from(buf));
}

function encodeAnnotatedKeyframe(img: Image, label: string): ImageOut {
  const canvas = createCanvas(img.width, img.height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, img.width, img.height);
  ctx.drawImage(img, 0, 0);
  const badgeW = Math.min(img.width - 16, Math.max(120, label.length * 8 + 20));
  ctx.fillStyle = "rgba(15, 23, 42, 0.82)";
  ctx.fillRect(8, 8, badgeW, 24);
  ctx.fillStyle = "#f8fafc";
  ctx.font = "bold 13px sans-serif";
  ctx.fillText(label, 14, 24);
  return {
    mimeType: "image/jpeg",
    data: canvas.toBuffer("image/jpeg", 88).toString("base64"),
  };
}

/**
 * 抽取指定时间窗的等距关键帧，拼合带精确秒数标签的 3 列时序分镜大图并附带首中尾清晰单帧，
 * 让多模态模型即使不具备原生视频流解码接口也能准确分析动作幅度、节拍与物理惯性。
 */
export async function extractTimestampedFrames(opts: {
  videoPath: string;
  duration: number;
  startSec?: number;
  endSec?: number;
  count?: number;
}): Promise<{ contactSheet: ImageOut; keyframes: ImageOut[]; timestamps: number[] }> {
  const ffmpeg = resolveFfmpegBin();
  const dur = opts.duration;
  const start = Math.max(0, Math.min(opts.startSec ?? 0, Math.max(0, dur - 0.1)));
  const safeMaxEnd = dur > 0.2 ? dur - 0.08 : dur * 0.85;
  const end = Math.max(start, Math.min(opts.endSec ?? safeMaxEnd, safeMaxEnd));
  const count = Math.min(16, Math.max(2, Math.round(opts.count ?? 9)));

  const timestamps: number[] = [];
  for (let i = 0; i < count; i++) {
    const ratio = count === 1 ? 0 : i / (count - 1);
    timestamps.push(Math.round((start + (end - start) * ratio) * 1000) / 1000);
  }

  const images = await Promise.all(timestamps.map((t) => extractPngAt(ffmpeg, opts.videoPath, t)));
  const first = images[0]!;
  const cols = 3;
  const rows = Math.ceil(images.length / cols);
  const tileW = 300;
  const headerH = 26;
  const topBannerH = 32;
  const gap = 8;
  const imgH = Math.max(120, Math.min(480, Math.round(tileW * (first.height / first.width))));
  const tileH = headerH + imgH;
  const sheetW = gap + cols * (tileW + gap);
  const sheetH = topBannerH + gap + rows * (tileH + gap);

  const canvas = createCanvas(sheetW, sheetH);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#0f172a";
  ctx.fillRect(0, 0, sheetW, sheetH);
  ctx.fillStyle = "#e2e8f0";
  ctx.font = "bold 14px sans-serif";
  ctx.fillText(
    `Video Storyboard · ${start.toFixed(2)}s - ${end.toFixed(2)}s (Total ${dur.toFixed(2)}s, ${images.length} frames)`,
    gap,
    21,
  );

  images.forEach((img, idx) => {
    const c = idx % cols;
    const r = Math.floor(idx / cols);
    const x = gap + c * (tileW + gap);
    const y = topBannerH + gap + r * (tileH + gap);
    ctx.fillStyle = "#1e293b";
    ctx.fillRect(x, y, tileW, headerH);
    ctx.fillStyle = "#f8fafc";
    ctx.font = "bold 12px sans-serif";
    ctx.fillText(`#${idx + 1} · t=${timestamps[idx]!.toFixed(2)}s`, x + 8, y + 17);
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(x, y + headerH, tileW, imgH);
    ctx.drawImage(img, x, y + headerH, tileW, imgH);
  });

  const contactSheet: ImageOut = {
    mimeType: "image/jpeg",
    data: canvas.toBuffer("image/jpeg", 86).toString("base64"),
  };

  const pickIndices = [...new Set([0, Math.floor((images.length - 1) / 2), images.length - 1])];
  const keyframes = pickIndices.map((idx) =>
    encodeAnnotatedKeyframe(images[idx]!, `Frame #${idx + 1} · t=${timestamps[idx]!.toFixed(2)}s`),
  );

  return { contactSheet, keyframes, timestamps };
}

function videoDirOf(attachmentsDir: string, videoId: string): string {
  if (!VID_RE.test(videoId)) throw new VideoInputError(`非法视频 ID：${videoId}`, 400);
  const root = resolve(attachmentsDir, "videos");
  const target = resolve(root, videoId);
  if (!target.startsWith(`${root}${sep}`)) throw new VideoInputError("非法视频路径", 403);
  return target;
}

/** 接收画师上传的参考视频（<=10MB），持久化至会话目录并生成时序分镜图用于多模态建模分析。 */
export async function ingestSessionVideo(opts: {
  sessionId: string;
  attachmentsDir: string;
  file: File;
}): Promise<VideoAttachmentMeta> {
  if (opts.file.size <= 0) throw new VideoInputError("上传的视频文件为空", 400);
  if (opts.file.size > MAX_CHAT_VIDEO_BYTES) {
    throw new VideoInputError(`视频大小不能超过 10 MB（当前 ${(opts.file.size / 1048576).toFixed(2)} MB）`, 400);
  }
  const { ext, mimeType } = detectVideoFormat(opts.file.name || "reference.mp4", opts.file.type);
  const videoId = `vid-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 6)}`;
  const dir = videoDirOf(opts.attachmentsDir, videoId);
  await mkdir(dir, { recursive: true });
  const sourcePath = join(dir, `source.${ext}`);
  await Bun.write(sourcePath, opts.file);

  const info = await probeVideo(sourcePath);
  const frames = await extractTimestampedFrames({ videoPath: sourcePath, duration: info.duration, count: 9 });
  const diskMeta: VideoDiskMeta = {
    videoId,
    fileName: opts.file.name || `reference.${ext}`,
    ext,
    mimeType,
    bytes: opts.file.size,
    ...info,
    createdAt: new Date().toISOString(),
  };
  await Bun.write(join(dir, "meta.json"), JSON.stringify(diskMeta, null, 2));

  return {
    videoId,
    fileName: diskMeta.fileName,
    mimeType,
    bytes: diskMeta.bytes,
    duration: diskMeta.duration,
    width: diskMeta.width,
    height: diskMeta.height,
    fps: diskMeta.fps,
    videoUrl: `/api/sessions/${encodeURIComponent(opts.sessionId)}/video-attachments/${videoId}`,
    contactSheet: frames.contactSheet,
    keyframes: frames.keyframes,
  };
}

export async function readSessionVideoFile(
  attachmentsDir: string,
  videoId: string,
): Promise<{ file: ReturnType<typeof Bun.file>; meta: VideoDiskMeta; path: string }> {
  const dir = videoDirOf(attachmentsDir, videoId);
  const metaFile = Bun.file(join(dir, "meta.json"));
  if (!(await metaFile.exists())) throw new VideoInputError(`参考视频不存在：${videoId}`, 404);
  const meta = (await metaFile.json()) as VideoDiskMeta;
  const filePath = join(dir, `source.${meta.ext}`);
  const file = Bun.file(filePath);
  if (!(await file.exists())) throw new VideoInputError(`参考视频源文件缺失：${videoId}`, 404);
  return { file, meta, path: filePath };
}

/** 扫描会话视频附件目录并按上传时间倒序返回有效视频元数据，供工具分析与对比复用。 */
async function listSessionVideoMetas(attachmentsDir: string): Promise<VideoDiskMeta[]> {
  const root = join(attachmentsDir, "videos");
  const st = await stat(root).catch(() => null);
  if (!st?.isDirectory()) return [];
  const dirs = (await readdir(root)).filter((name) => VID_RE.test(name));
  const metas: VideoDiskMeta[] = [];
  for (const id of dirs) {
    const metaFile = Bun.file(join(root, id, "meta.json"));
    if (await metaFile.exists()) {
      metas.push((await metaFile.json()) as VideoDiskMeta);
    }
  }
  metas.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return metas;
}


/**
 * 解析可选的会话参考视频路径与元数据：显式指定 videoId 时校验存在性，未指定且无视频时返回 null 以支持纯交付模式。
 */
export async function resolveOptionalSessionVideo(
  attachmentsDir: string,
  videoId?: string,
): Promise<{ path: string; meta: VideoDiskMeta } | null> {
  const trimmed = videoId?.trim();
  if (trimmed) {
    const res = await readSessionVideoFile(attachmentsDir, trimmed);
    return { path: res.path, meta: res.meta };
  }
  const metas = await listSessionVideoMetas(attachmentsDir);
  if (!metas.length) return null;
  const latestId = metas[0]!.videoId;
  const res = await readSessionVideoFile(attachmentsDir, latestId);
  return { path: res.path, meta: res.meta };
}
