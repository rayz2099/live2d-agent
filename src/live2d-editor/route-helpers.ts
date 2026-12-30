import { copyFile, mkdir, stat } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import { DeliveryError } from "../export-delivery";
import type { SessionService } from "../session/service";
import type { Live2dEditorStore } from "./store";
import { Live2dEditorError } from "./types";
import type { Live2dEditorVideoFormat } from "./video-upload-store";

/** 严格校验 Live2D 编辑器视频导出格式，缺省默认为 webm（VP9 Alpha 透明预览），杜绝非法取值静默回退。 */
export function parseLive2dVideoFormat(raw: unknown): Live2dEditorVideoFormat {
  const normalized = String(raw ?? "webm").trim().toLowerCase() || "webm";
  if (normalized === "webm" || normalized === "mov" || normalized === "mp4") {
    return normalized;
  }
  throw new DeliveryError(`视频导出格式仅支持 webm、mov 或 mp4（收到 "${String(raw)}"）`, 400);
}

/** 解码 Base64 或 data URL 图片载荷。 */
export function decodeImageBase64Payload(raw: string): Uint8Array {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Live2dEditorError("图片 Base64 数据不能为空", 400, "EMPTY_IMAGE");
  }
  const comma = trimmed.indexOf(",");
  const b64 = trimmed.startsWith("data:") && comma >= 0 ? trimmed.slice(comma + 1).trim() : trimmed;
  const buf = Buffer.from(b64, "base64");
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/** 解析 JSON /import 请求的源文件：优先使用最新拆图 psd-doc HEAD / source.psd，避免误读空壳 .live2d-editor。 */
export async function resolveJsonImportSourcePath(params: {
  id: string;
  meta: Parameters<SessionService["store"]["inputPath"]>[0];
  body: Record<string, unknown>;
  ePaths: ReturnType<Live2dEditorStore["paths"]>;
  sessions: SessionService;
}): Promise<{ inputPath: string; psdRevision?: string }> {
  const { id, meta, body, ePaths, sessions } = params;
  const sessionRoot = sessions.store.paths(id).root;
  if (typeof body.inputPath === "string" && body.inputPath.trim()) {
    const raw = body.inputPath.trim();
    if (isAbsolute(raw)) return { inputPath: raw };
    const resolved = resolve(sessionRoot, raw);
    if (resolved !== sessionRoot && !resolved.startsWith(`${sessionRoot}${sep}`)) {
      throw new Live2dEditorError("inputPath 越界", 400, "INVALID_INPUT_PATH");
    }
    return { inputPath: resolved };
  }

  const headPath = join(sessionRoot, "psd-doc", "head.json");
  const sourcePsd = ePaths.sourcePsd;
  const [headStat, psdStat] = await Promise.all([
    stat(headPath).catch(() => null),
    stat(sourcePsd).catch(() => null),
  ]);
  if (headStat && typeof sessions.getDecomposeService === "function") {
    let psdRevision: string | undefined;
    try {
      const headJson = (await Bun.file(headPath).json()) as { headRevId?: unknown };
      if (typeof headJson.headRevId === "string" && headJson.headRevId.trim()) {
        psdRevision = headJson.headRevId.trim();
      }
    } catch {
      psdRevision = undefined;
    }
    // 仅在缺失、head 更新或显式要求时重新物化，避免重复导出大 PSD。
    if (!psdStat || headStat.mtimeMs > psdStat.mtimeMs || body.fromDecompose === true) {
      const svc = await sessions.getDecomposeService(id);
      const exported = await svc.exportPsd();
      await mkdir(ePaths.root, { recursive: true });
      await copyFile(exported.outPath, sourcePsd);
      psdRevision = exported.revId;
    }
    return { inputPath: sourcePsd, ...(psdRevision ? { psdRevision } : {}) };
  }
  if (psdStat) return { inputPath: sourcePsd };
  return { inputPath: sessions.store.inputPath(meta) };
}
