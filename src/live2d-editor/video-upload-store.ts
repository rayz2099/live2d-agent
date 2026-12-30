import { mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DeliveryError, sanitizeFileStem, transcodeWebglVideoFile, type VideoExportFormat } from "../export-delivery";

export type Live2dEditorVideoFormat = VideoExportFormat;
type StreamInputExt = "mjpeg" | "mpng";

export const MAX_VIDEO_CHUNK_BYTES = 32 * 1024 * 1024;
const MAX_MJPEG_SESSION_BYTES = 512 * 1024 * 1024;
const MAX_MPNG_SESSION_BYTES = 1024 * 1024 * 1024;
const MAX_GLOBAL_TEMP_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_CONCURRENT_SESSIONS = 16;
const SESSION_IDLE_TTL_MS = 30 * 60 * 1000;
const TRANSCODE_HARD_TIMEOUT_MS = 10 * 60 * 1000;
const SWEEP_INTERVAL_MS = 60 * 1000;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

interface UploadSession {
  uploadId: string;
  projectId: string;
  format: Live2dEditorVideoFormat;
  inputExt: StreamInputExt;
  maxSessionBytes: number;
  motion: string;
  fps: number;
  outDir: string;
  fileName: string;
  outFilePath: string;
  tmpOutPath: string;
  tmpStreamPath: string;
  openInFinder: boolean;
  receivedBytes: number;
  trackedTempBytes: number;
  receivedChunks: number;
  updatedAt: number;
  transcodeStartedAt: number | null;
  state: "uploading" | "transcoding" | "finished" | "cancelled";
  opQueue: Promise<void>;
  transcodePromise: Promise<void> | null;
  abortController: AbortController | null;
}

export interface CreateVideoUploadResult {
  uploadId: string;
  fileName: string;
}

export interface FinishVideoUploadResult {
  format: Live2dEditorVideoFormat;
  motion: string;
  outDir: string;
  fileName: string;
  filePath: string;
  bytes: number;
  durationSec: number;
  width: number;
  height: number;
  codec: string;
  pixFmt: string;
  hasAlpha: boolean;
  frameCount: number | null;
  openInFinder: boolean;
}

/**
 * 服务端分块视频帧流（MJPEG / MPNG）流式落盘会话管理：
 * 1) 每会话串行队列 + 严格递增 chunk 序号，消除乱序拼接与 finish/cancel 竞态；
 * 2) 按 ReadableStream 边读边写盘并受单块/单会话/全局上限保护，避免大 buffer OOM；
 * 3) 每会话独立临时输出路径 + 原子 rename 提交，杜绝同目录并发互删或覆盖；
 * 4) 后台定时 TTL + 转码硬超时回收，且 cancel 真正等待 FFmpeg 退出后再清理临时文件。
 */
export class VideoUploadSessionStore {
  private readonly sessions = new Map<string, UploadSession>();
  private globalTempBytes = 0;
  private readonly sweepTimer: ReturnType<typeof setInterval>;

  constructor() {
    this.sweepTimer = setInterval(() => {
      void this.sweepExpired();
    }, SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();
  }

  async create(opts: {
    projectId: string;
    projectName: string;
    motion: string;
    fps: number;
    outDir: string;
    format?: Live2dEditorVideoFormat;
    openInFinder?: boolean;
  }): Promise<CreateVideoUploadResult> {
    await this.sweepExpired();
    if (this.sessions.size >= MAX_CONCURRENT_SESSIONS) {
      throw new DeliveryError(`并发视频上传会话已达上限 (${MAX_CONCURRENT_SESSIONS})，请稍后重试`, 429);
    }
    const format: Live2dEditorVideoFormat = opts.format ?? "webm";
    if (format !== "webm" && format !== "mov" && format !== "mp4") {
      throw new DeliveryError(`视频导出格式仅支持 webm、mov 或 mp4（收到 "${String(opts.format)}"）`, 400);
    }
    // webm 与 mov 均保留透明通道，走无损 PNG 帧流；仅 mp4 走轻量 MJPEG 帧流。
    const usesAlphaStream = format === "webm" || format === "mov";
    const inputExt: StreamInputExt = usesAlphaStream ? "mpng" : "mjpeg";
    const maxSessionBytes = usesAlphaStream ? MAX_MPNG_SESSION_BYTES : MAX_MJPEG_SESSION_BYTES;
    const safeFps = Math.max(10, Math.min(60, Math.round(opts.fps || 30)));
    const motion = opts.motion.trim() || "motion";
    const projStem = sanitizeFileStem(opts.projectName, opts.projectId);
    const motionStem = sanitizeFileStem(motion, "motion");
    const fileName = `${projStem}-${motionStem}.${format}`;
    const uploadId = crypto.randomUUID();
    await mkdir(opts.outDir, { recursive: true });
    const tmpStreamPath = join(opts.outDir, `.webgl-stream-${uploadId}.${inputExt}`);
    const tmpOutPath = join(opts.outDir, `.webgl-out-${uploadId}.${format}`);
    const outFilePath = join(opts.outDir, fileName);
    await writeFile(tmpStreamPath, new Uint8Array(0));
    this.sessions.set(uploadId, {
      uploadId,
      projectId: opts.projectId,
      format,
      inputExt,
      maxSessionBytes,
      motion,
      fps: safeFps,
      outDir: opts.outDir,
      fileName,
      outFilePath,
      tmpOutPath,
      tmpStreamPath,
      openInFinder: Boolean(opts.openInFinder),
      receivedBytes: 0,
      trackedTempBytes: 0,
      receivedChunks: 0,
      updatedAt: Date.now(),
      transcodeStartedAt: null,
      state: "uploading",
      opQueue: Promise.resolve(),
      transcodePromise: null,
      abortController: null,
    });
    return { uploadId, fileName };
  }

  /** 将分块 ReadableStream 串行流式追加写入临时帧流文件，严格受单块/单会话/全局上限保护。 */
  async appendChunkStream(
    projectId: string,
    uploadId: string,
    stream: ReadableStream<Uint8Array> | null,
    expectedIndex?: number,
  ): Promise<{ receivedBytes: number; receivedChunks: number }> {
    const session = this.requireOwnedSession(projectId, uploadId);
    return this.enqueue(session, async () => {
      if (this.sessions.get(uploadId) !== session || session.state !== "uploading") {
        throw new DeliveryError(`视频上传会话不可追加分块（state=${session.state}）`, 409);
      }
      if (expectedIndex !== undefined && expectedIndex !== session.receivedChunks) {
        throw new DeliveryError(
          `视频分块序号乱序：期望 ${session.receivedChunks}，收到 ${expectedIndex}`,
          409,
        );
      }
      if (!stream) {
        throw new DeliveryError("上传的视频分块为空", 400);
      }
      const reader = stream.getReader();
      const fh = await open(session.tmpStreamPath, "a");
      const isFirstChunk = session.receivedChunks === 0;
      const head = new Uint8Array(8);
      let headLen = 0;
      let headerChecked = !isFirstChunk;
      const neededSigBytes = session.inputExt === "mpng" ? 8 : 2;
      let chunkBytes = 0;
      let failed = false;
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          if (this.sessions.get(uploadId) !== session || session.state !== "uploading") {
            failed = true;
            await reader.cancel().catch(() => {});
            throw new DeliveryError("视频上传会话已中止，写入取消", 409);
          }
          chunkBytes += value.byteLength;
          if (chunkBytes > MAX_VIDEO_CHUNK_BYTES) {
            failed = true;
            await reader.cancel().catch(() => {});
            throw new DeliveryError(
              `单个视频分块超过上限 ${Math.round(MAX_VIDEO_CHUNK_BYTES / (1024 * 1024))}MB`,
              413,
            );
          }
          if (session.receivedBytes + chunkBytes > session.maxSessionBytes) {
            failed = true;
            await reader.cancel().catch(() => {});
            await this.cleanupSession(session, true);
            throw new DeliveryError(`视频流超过单会话上限 ${Math.round(session.maxSessionBytes / (1024 * 1024))}MB`, 413);
          }
          if (this.globalTempBytes + value.byteLength > MAX_GLOBAL_TEMP_BYTES) {
            failed = true;
            await reader.cancel().catch(() => {});
            await this.cleanupSession(session, true);
            throw new DeliveryError(
              `服务端临时视频缓存已达全局上限 ${Math.round(MAX_GLOBAL_TEMP_BYTES / (1024 * 1024))}MB`,
              507,
            );
          }
          if (!headerChecked) {
            const copyN = Math.min(8 - headLen, value.byteLength);
            head.set(value.subarray(0, copyN), headLen);
            headLen += copyN;
            if (headLen >= neededSigBytes) {
              if (session.inputExt === "mjpeg") {
                if (head[0] !== 0xff || head[1] !== 0xd8) {
                  failed = true;
                  await reader.cancel().catch(() => {});
                  await this.cleanupSession(session, true);
                  const headHex = Array.from(head.subarray(0, headLen), (b) => b.toString(16).padStart(2, "0")).join("");
                  throw new DeliveryError(`MJPEG 首块缺少 JPEG SOI 魔数（head=0x${headHex}）`, 400);
                }
              } else {
                const ok = PNG_SIGNATURE.every((byte, idx) => head[idx] === byte);
                if (!ok) {
                  failed = true;
                  await reader.cancel().catch(() => {});
                  await this.cleanupSession(session, true);
                  const headHex = Array.from(head.subarray(0, headLen), (b) => b.toString(16).padStart(2, "0")).join("");
                  throw new DeliveryError(`MPNG 首块缺少 PNG 魔数（head=0x${headHex}）`, 400);
                }
              }
              headerChecked = true;
            }
          }
          await fh.write(value);
          this.addSessionTempBytes(session, value.byteLength);
        }
        if (chunkBytes === 0) {
          failed = true;
          throw new DeliveryError("上传的视频分块不能为空", 400);
        }
        if (!headerChecked) {
          failed = true;
          await this.cleanupSession(session, true);
          const msg =
            session.inputExt === "mpng"
              ? "MPNG 首块过短，缺少 PNG 魔数"
              : "MJPEG 首块过短，缺少 JPEG SOI 魔数";
          throw new DeliveryError(msg, 400);
        }
        if (this.sessions.get(uploadId) !== session || session.state !== "uploading") {
          failed = true;
          throw new DeliveryError("视频上传会话已中止", 409);
        }
        session.receivedBytes += chunkBytes;
        session.receivedChunks += 1;
        session.updatedAt = Date.now();
        return { receivedBytes: session.receivedBytes, receivedChunks: session.receivedChunks };
      } catch (err) {
        if (!failed && err instanceof Error) {
          await reader.cancel().catch(() => {});
        }
        throw err;
      } finally {
        await fh.close().catch(() => {});
      }
    });
  }

  /** 便捷内存分块入口（测试与小块调用复用流式校验与串行锁）。 */
  async appendChunk(
    projectId: string,
    uploadId: string,
    chunk: Uint8Array,
    expectedIndex?: number,
  ): Promise<{ receivedBytes: number; receivedChunks: number }> {
    const stream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        if (chunk.byteLength > 0) ctrl.enqueue(chunk);
        ctrl.close();
      },
    });
    return this.appendChunkStream(projectId, uploadId, stream, expectedIndex);
  }

  async finish(projectId: string, uploadId: string, reqSignal?: AbortSignal): Promise<FinishVideoUploadResult> {
    if (reqSignal?.aborted) {
      throw new DeliveryError("视频导出已取消", 499);
    }
    const session = this.requireOwnedSession(projectId, uploadId);
    let ac!: AbortController;
    let onReqAbort!: () => void;
    let hardTimer!: ReturnType<typeof setTimeout>;
    let finishResult: FinishVideoUploadResult | null = null;
    let committed = false;

    // 先在串行锁内等所有在途 chunk 写完并原子翻转至 transcoding。
    await this.enqueue(session, async () => {
      if (this.sessions.get(uploadId) !== session || session.state !== "uploading") {
        throw new DeliveryError(`视频上传会话无法完成转码（state=${session.state}）`, 409);
      }
      if (reqSignal?.aborted) {
        await this.cleanupSession(session, true);
        throw new DeliveryError("视频导出已取消", 499);
      }
      if (session.receivedBytes < 64) {
        await this.cleanupSession(session, true);
        throw new DeliveryError(`视频流数据过短或为空（仅 ${session.receivedBytes} 字节）`, 400);
      }
      session.state = "transcoding";
      session.transcodeStartedAt = Date.now();
      session.updatedAt = Date.now();
      ac = new AbortController();
      session.abortController = ac;
      onReqAbort = () => ac.abort();
      reqSignal?.addEventListener("abort", onReqAbort, { once: true });
      if (reqSignal?.aborted) ac.abort();
      hardTimer = setTimeout(() => {
        ac.abort();
      }, TRANSCODE_HARD_TIMEOUT_MS);
      hardTimer.unref?.();
    });

    const runTranscode = (async () => {
      try {
        const result = await transcodeWebglVideoFile({
          inputFilePath: session.tmpStreamPath,
          inputExt: session.inputExt,
          format: session.format,
          outFilePath: session.tmpOutPath,
          fps: session.fps,
          signal: ac.signal,
        });
        if (this.sessions.get(uploadId) !== session || session.state !== "transcoding" || ac.signal.aborted) {
          throw new DeliveryError("视频导出已取消", 499);
        }
        // 使用唯一临时文件转码完成后再原子 rename，杜绝同目录并发互删/覆盖。
        await rename(session.tmpOutPath, session.outFilePath);
        committed = true;
        session.state = "finished";
        finishResult = {
          format: session.format,
          motion: session.motion,
          outDir: session.outDir,
          fileName: session.fileName,
          filePath: session.outFilePath,
          bytes: result.bytes,
          durationSec: result.durationSec,
          width: result.width,
          height: result.height,
          codec: result.codec,
          pixFmt: result.pixFmt,
          hasAlpha: result.hasAlpha,
          frameCount: result.frameCount,
          openInFinder: session.openInFinder,
        };
      } finally {
        clearTimeout(hardTimer);
        reqSignal?.removeEventListener("abort", onReqAbort);
        session.abortController = null;
        await this.cleanupSession(session, !committed);
      }
    })();

    session.transcodePromise = runTranscode.then(
      () => undefined,
      () => undefined,
    );
    await runTranscode;
    if (!finishResult) {
      throw new DeliveryError("视频导出已取消", 499);
    }
    return finishResult;
  }

  async cancel(projectId: string, uploadId: string): Promise<{ cancelled: true }> {
    const session = this.sessions.get(uploadId);
    if (!session || session.projectId !== projectId) {
      return { cancelled: true };
    }
    session.state = "cancelled";
    session.abortController?.abort();
    // 等待在途转码子进程真正退出或分块句柄关闭后再清理磁盘临时文件。
    if (session.transcodePromise) {
      await session.transcodePromise;
    } else {
      await session.opQueue;
    }
    await this.cleanupSession(session, true);
    return { cancelled: true };
  }

  private enqueue<T>(session: UploadSession, fn: () => Promise<T>): Promise<T> {
    const next = session.opQueue.then(fn, fn);
    session.opQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private addSessionTempBytes(session: UploadSession, delta: number): void {
    session.trackedTempBytes += delta;
    this.globalTempBytes += delta;
  }

  private requireOwnedSession(projectId: string, uploadId: string): UploadSession {
    const session = this.sessions.get(uploadId);
    if (!session || session.projectId !== projectId) {
      throw new DeliveryError(`视频上传会话不存在或已过期：${uploadId}`, 404);
    }
    return session;
  }

  private async cleanupSession(session: UploadSession, removeTempOutput: boolean): Promise<void> {
    this.sessions.delete(session.uploadId);
    if (session.trackedTempBytes > 0) {
      this.globalTempBytes = Math.max(0, this.globalTempBytes - session.trackedTempBytes);
      session.trackedTempBytes = 0;
    }
    await rm(session.tmpStreamPath, { force: true }).catch(() => {});
    if (removeTempOutput) {
      await rm(session.tmpOutPath, { force: true }).catch(() => {});
    }
  }

  private async sweepExpired(): Promise<void> {
    const now = Date.now();
    const expired: UploadSession[] = [];
    for (const session of this.sessions.values()) {
      if (session.state === "transcoding") {
        if (session.transcodeStartedAt !== null && now - session.transcodeStartedAt > TRANSCODE_HARD_TIMEOUT_MS) {
          expired.push(session);
        }
        continue;
      }
      if (now - session.updatedAt > SESSION_IDLE_TTL_MS) {
        expired.push(session);
      }
    }
    for (const session of expired) {
      await this.cancel(session.projectId, session.uploadId);
    }
  }
}
