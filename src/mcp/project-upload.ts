import { stat } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import { isSupportedUploadFileName, ProjectUploadError } from "../library/project-create";

/** MCP 单文件上传体积上限：500MB，满足大型分层 PSD 与多画板工程需求。 */
export const MAX_MCP_UPLOAD_BYTES = 500 * 1024 * 1024;
const URL_FETCH_TIMEOUT_MS = 60_000;

export interface ResolveMcpUploadParams {
  filePath?: string;
  fileBase64?: string;
  fileUrl?: string;
  fileName?: string;
}

export interface ResolvedMcpUpload {
  file: Blob;
  fileName: string;
  source: "file_path" | "file_base64" | "file_url";
}

function assertUploadFileName(fileName: string): string {
  const trimmed = fileName.trim();
  if (!trimmed) {
    throw new ProjectUploadError("缺少有效的 file_name（需包含 .png/.jpg/.webp/.psd/.cmo3/.psd2live 扩展名）");
  }
  if (!isSupportedUploadFileName(trimmed)) {
    throw new ProjectUploadError("只接受 .psd、.cmo3、.psd2live 或 .png/.jpg/.webp 文件");
  }
  return trimmed;
}

function decodeBase64Payload(raw: string): Uint8Array {
  const trimmed = raw.trim();
  const commaIdx = trimmed.indexOf(",");
  const payload = /^data:[^;]*;base64,/i.test(trimmed) && commaIdx !== -1 ? trimmed.slice(commaIdx + 1) : trimmed;
  const compact = payload.replace(/\s+/g, "");
  if (!compact || compact.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
    throw new ProjectUploadError("file_base64 不是合法的 Base64 编码内容");
  }
  const estimatedBytes = Math.floor((compact.length * 3) / 4);
  if (estimatedBytes > MAX_MCP_UPLOAD_BYTES) {
    throw new ProjectUploadError(`上传文件超过 500MB 上限（约 ${Math.ceil(estimatedBytes / (1024 * 1024))}MB）`);
  }
  const buf = Buffer.from(compact, "base64");
  if (buf.byteLength === 0) {
    throw new ProjectUploadError("file_base64 解码结果为空");
  }
  if (buf.byteLength > MAX_MCP_UPLOAD_BYTES) {
    throw new ProjectUploadError(`上传文件超过 500MB 上限（${Math.ceil(buf.byteLength / (1024 * 1024))}MB）`);
  }
  return new Uint8Array(buf);
}

async function readLocalFileUpload(filePath: string, fileName?: string): Promise<ResolvedMcpUpload> {
  if (!isAbsolute(filePath)) {
    throw new ProjectUploadError("file_path 必须是绝对路径");
  }
  let st;
  try {
    st = await stat(filePath);
  } catch {
    throw new ProjectUploadError(`找不到本地文件: ${filePath}`);
  }
  if (!st.isFile()) {
    throw new ProjectUploadError(`file_path 不是普通文件: ${filePath}`);
  }
  if (st.size <= 0) {
    throw new ProjectUploadError(`本地文件为空: ${filePath}`);
  }
  if (st.size > MAX_MCP_UPLOAD_BYTES) {
    throw new ProjectUploadError(`本地文件超过 500MB 上限（${Math.ceil(st.size / (1024 * 1024))}MB）`);
  }
  const effectiveName = assertUploadFileName(fileName ?? basename(filePath));
  return {
    file: Bun.file(filePath),
    fileName: effectiveName,
    source: "file_path",
  };
}

async function readRemoteUrlUpload(fileUrl: string, fileName?: string): Promise<ResolvedMcpUpload> {
  let parsed: URL;
  try {
    parsed = new URL(fileUrl);
  } catch {
    throw new ProjectUploadError(`file_url 不是合法的 URL: ${fileUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ProjectUploadError("file_url 仅支持 http:// 或 https:// 协议");
  }

  let urlBaseName = "";
  try {
    urlBaseName = decodeURIComponent(basename(parsed.pathname));
  } catch {
    urlBaseName = basename(parsed.pathname);
  }
  const effectiveName = assertUploadFileName(fileName ?? urlBaseName);

  const res = await fetch(parsed.toString(), {
    signal: AbortSignal.timeout(URL_FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new ProjectUploadError(`拉取远程文件失败（HTTP ${res.status}）: ${fileUrl}`);
  }

  const contentLengthHeader = res.headers.get("content-length");
  if (contentLengthHeader) {
    const declaredBytes = Number(contentLengthHeader);
    if (Number.isFinite(declaredBytes) && declaredBytes > MAX_MCP_UPLOAD_BYTES) {
      await res.body?.cancel();
      throw new ProjectUploadError(`远程文件超过 500MB 上限（${Math.ceil(declaredBytes / (1024 * 1024))}MB）`);
    }
  }

  if (!res.body) {
    throw new ProjectUploadError(`远程响应体为空: ${fileUrl}`);
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_MCP_UPLOAD_BYTES) {
        await reader.cancel();
        throw new ProjectUploadError("远程文件超过 500MB 上限");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (totalBytes === 0) {
    throw new ProjectUploadError(`远程文件为空: ${fileUrl}`);
  }
  const blobParts: BlobPart[] = chunks.map((c) => new Uint8Array(c));
  return {
    file: new Blob(blobParts),
    fileName: effectiveName,
    source: "file_url",
  };
}

/**
 * 将 MCP project_create 传入的 file_path / file_base64 / file_url 解析为统一的 Blob 与文件名，
 * 并在读取前完成扩展名与 500MB 体积上限校验。
 */
export async function resolveMcpUploadInput(params: ResolveMcpUploadParams): Promise<ResolvedMcpUpload> {
  if (params.filePath !== undefined) {
    return readLocalFileUpload(params.filePath, params.fileName);
  }
  if (params.fileBase64 !== undefined) {
    if (!params.fileName) {
      throw new ProjectUploadError("使用 file_base64 时必须提供 file_name（例如 character.png 或 model.psd）");
    }
    const effectiveName = assertUploadFileName(params.fileName);
    const bytes = decodeBase64Payload(params.fileBase64);
    return {
      file: new Blob([new Uint8Array(bytes)]),
      fileName: effectiveName,
      source: "file_base64",
    };
  }
  if (params.fileUrl !== undefined) {
    return readRemoteUrlUpload(params.fileUrl, params.fileName);
  }
  throw new ProjectUploadError("必须提供 asset_id、file_path、file_base64 或 file_url 之一");
}
