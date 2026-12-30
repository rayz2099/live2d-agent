import { existsSync } from "node:fs";
import { copyFile, mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  DeliveryError,
  resolveCustomOutputDir,
  revealInFinder,
  sanitizeFileStem,
  writeSessionExportRecord,
  type ExportRecord,
} from "./export-delivery";
import { PsdDocStore } from "./psd-doc";
import type { SessionMeta } from "./session/store";

/** 按引擎与输入类型推导源 PSD 路径，非 PSD 工程返回 null 以避免误读或隐式合成。 */
function resolveSourcePsdPath(meta: SessionMeta, sessionRoot: string): string | null {
  if (meta.engine === "spine-editor") {
    const sourcePsd = join(sessionRoot, "spine-editor", "source.psd");
    if (existsSync(sourcePsd)) return sourcePsd;
    return (meta.inputKind ?? "psd") === "psd" ? join(sessionRoot, "input.psd") : null;
  }
  const editorPsd = join(sessionRoot, "live2d-editor", "source.psd");
  if (existsSync(editorPsd)) return editorPsd;
  if ((meta.inputKind ?? "psd") === "psd") {
    return join(sessionRoot, "input.psd");
  }
  return null;
}

/**
 * 判断项目当前是否具备可导出的 PSD 资产：
 * 优先识别编辑态分层文档 psd-doc，其次回退到引擎加载的源 PSD 文件。
 */
export async function hasProjectPsd(meta: SessionMeta, sessionRoot: string): Promise<boolean> {
  const psdDoc = new PsdDocStore(sessionRoot);
  if (await psdDoc.exists()) {
    return true;
  }
  const srcPath = resolveSourcePsdPath(meta, sessionRoot);
  if (!srcPath) {
    return false;
  }
  return await Bun.file(srcPath).exists();
}

export interface ExportProjectPsdOpts {
  sessionId: string;
  meta: SessionMeta;
  sessionRoot: string;
  dataDir: string;
  outputDir?: string;
  openInFinder?: boolean;
}

/**
 * 导出项目当前状态对应的 PSD 文件并登记到统一交付清单：
 * 存在 psd-doc 时物化最新 HEAD（保留拆层与补图改动），否则复制引擎当前源 PSD，缺失时明确报 404。
 */
export async function exportProjectPsd(opts: ExportProjectPsdOpts): Promise<ExportRecord> {
  const { sessionId, meta, sessionRoot, dataDir } = opts;
  const isCustomDir = Boolean(opts.outputDir?.trim());
  const out = isCustomDir
    ? resolveCustomOutputDir(opts.outputDir!)
    : join(dataDir, "output", sessionId, crypto.randomUUID());

  const psdDoc = new PsdDocStore(sessionRoot);
  const hasDoc = await psdDoc.exists();
  const srcPath = hasDoc ? null : resolveSourcePsdPath(meta, sessionRoot);
  const hasSource = srcPath ? await Bun.file(srcPath).exists() : false;

  if (!hasDoc && !hasSource) {
    throw new DeliveryError("当前项目没有可导出的 PSD 源文件", 404);
  }

  const rawStem = meta.name.trim() || meta.psdName.replace(/\.psd$/i, "").trim();
  const stem = sanitizeFileStem(rawStem, sessionId);
  const fileName = `${stem}.psd`;
  const outFilePath = join(out, fileName);

  await mkdir(out, { recursive: true });

  let source: "psd-doc" | "source-psd" = "source-psd";
  let historyNodeId: string | undefined;

  try {
    if (hasDoc) {
      const head = await psdDoc.getHead();
      await psdDoc.materializePsd(outFilePath, head.revId);
      source = "psd-doc";
      historyNodeId = head.revId;
    } else if (srcPath) {
      await copyFile(srcPath, outFilePath);
      source = "source-psd";
    }
    const info = await stat(outFilePath);
    const downloadUrl = `/api/projects/${sessionId}/exports/download?file=${encodeURIComponent(fileName)}`;
    const record: ExportRecord = {
      exportedAt: new Date().toISOString(),
      ...(historyNodeId ? { historyNodeId } : {}),
      target: "psd",
      outputDir: out,
      fileName,
      filePath: outFilePath,
      downloadUrl,
      files: [{ path: outFilePath, bytes: info.size }],
      assets: [],
      report: {
        source,
        ...(historyNodeId ? { revId: historyNodeId } : {}),
      },
    };
    await writeSessionExportRecord(sessionRoot, record);
    if (opts.openInFinder) {
      await revealInFinder(outFilePath);
    }
    return record;
  } catch (err) {
    if (!isCustomDir) {
      await rm(out, { recursive: true, force: true }).catch(() => undefined);
    }
    throw err;
  }
}
