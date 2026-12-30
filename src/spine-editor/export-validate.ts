import { mkdir, rename, rm, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { AtlasAttachmentLoader, Physics, Skeleton, SkeletonJson, TextureAtlas } from "spine-core-42";
import {
  buildSafeExportStem,
  resolveCustomOutputDir,
  revealInFinder,
  sanitizeFileStem,
  writeSessionExportRecord,
  type ExportFileEntry,
  type ExportRecord,
} from "../export-delivery";
import { buildZipArchive, type ZipEntryInput } from "../zip-archive";
import { parsePngDimensions, type SpineEditorStore } from "./store";
import { SpineEditorError, type Spine42ExportRequest, type Spine42ExportResult } from "./types";

const SAFE_PAGE_FILENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}\.png$/i;

function decodePngBase64(raw: string, filename: string): Uint8Array {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new SpineEditorError(`图集页 "${filename}" 的 pngBase64 不能为空`, 400, "INVALID_PAGE_PNG");
  }
  const comma = trimmed.indexOf(",");
  const b64 = trimmed.startsWith("data:") && comma >= 0 ? trimmed.slice(comma + 1).trim() : trimmed;
  const buf = Buffer.from(b64, "base64");
  const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  parsePngDimensions(bytes);
  return bytes;
}

function validateSafePageFilename(raw: string): string {
  const name = raw.trim();
  if (
    !name ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("..") ||
    name.includes("\0") ||
    !SAFE_PAGE_FILENAME_RE.test(name)
  ) {
    throw new SpineEditorError(`非法的图集页文件名: "${raw}"`, 400, "INVALID_PAGE_FILENAME");
  }
  return name;
}

async function writeFileAtomic(targetPath: string, content: Uint8Array): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.tmp-${crypto.randomUUID()}`;
  try {
    await Bun.write(tmp, content);
    await rename(tmp, targetPath);
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
}

export interface ValidateAndPackSpine42Opts {
  sessionId: string;
  projectName: string;
  sessionRoot: string;
  dataDir: string;
  editorStore: SpineEditorStore;
  input: Spine42ExportRequest;
  registerLibraryDir?: (dir: string) => Promise<string[]>;
}

/**
 * 接收编辑器产出的 Spine 4.2 JSON + Atlas + PNG 页，
 * 使用本仓 `spine-core-42`（TextureAtlas + AtlasAttachmentLoader + SkeletonJson + Skeleton）完成二次解析校验，
 * 再用内置 PKZIP 打包为标准交付归档并登记至统一导出清单。
 */
export async function validateAndPackSpine42Export(
  opts: ValidateAndPackSpine42Opts,
): Promise<Spine42ExportResult> {
  const { sessionId, projectName, sessionRoot, dataDir, editorStore, input } = opts;
  await editorStore.assertEngine(sessionId);

  if (!input || typeof input !== "object") {
    throw new SpineEditorError("Spine 4.2 导出请求体必须是 JSON 对象", 400, "INVALID_EXPORT_INPUT");
  }
  if (typeof input.jsonText !== "string" || !input.jsonText.trim()) {
    throw new SpineEditorError("缺少非空 jsonText 字段", 400, "MISSING_JSON");
  }
  if (typeof input.atlasText !== "string" || !input.atlasText.trim()) {
    throw new SpineEditorError("缺少非空 atlasText 字段", 400, "MISSING_ATLAS");
  }
  if (!Array.isArray(input.pages) || input.pages.length === 0) {
    throw new SpineEditorError("pages 必须是非空图集 PNG 数组", 400, "MISSING_PAGES");
  }

  let parsedJson: Record<string, unknown>;
  try {
    const parsed = JSON.parse(input.jsonText) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("顶层必须是 JSON 对象");
    }
    parsedJson = parsed as Record<string, unknown>;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new SpineEditorError(`Spine JSON 解析失败: ${msg}`, 400, "INVALID_JSON");
  }

  const skeletonMeta = parsedJson.skeleton as Record<string, unknown> | undefined;
  const spineVer = typeof skeletonMeta?.spine === "string" ? skeletonMeta.spine.trim() : "";
  if (!spineVer.startsWith("4.2")) {
    throw new SpineEditorError(
      `仅允许导出 Spine 4.2 运行包，当前 skeleton.spine="${spineVer || "missing"}"`,
      400,
      "SPINE_VERSION_MISMATCH",
    );
  }

  const warnings: string[] = [];
  const pageByName = new Map<string, { filename: string; bytes: Uint8Array; width: number; height: number }>();
  for (const page of input.pages) {
    if (!page || typeof page.filename !== "string" || typeof page.pngBase64 !== "string") {
      throw new SpineEditorError("pages 每项必须包含 filename 与 pngBase64", 400, "INVALID_PAGE_ITEM");
    }
    const filename = validateSafePageFilename(page.filename);
    if (pageByName.has(filename)) {
      throw new SpineEditorError(`pages 中存在重复文件名: ${filename}`, 400, "DUPLICATE_PAGE");
    }
    const bytes = decodePngBase64(page.pngBase64, filename);
    const dims = parsePngDimensions(bytes);
    pageByName.set(filename, { filename, bytes, width: dims.width, height: dims.height });
  }

  // 使用官方 spine-core-42 二次解析校验 Atlas、SkeletonData 与初始骨架求值
  try {
    const atlas = new TextureAtlas(input.atlasText);
    if (atlas.pages.length === 0) {
      throw new Error("TextureAtlas 未包含任何图集页");
    }
    for (const atlasPage of atlas.pages) {
      const pageKey = basename(atlasPage.name.replace(/\\/g, "/"));
      const uploaded = pageByName.get(pageKey);
      if (!uploaded) {
        throw new Error(`atlas 引用了未上传的图集页: "${atlasPage.name}"`);
      }
      if (atlasPage.width > 0 && atlasPage.height > 0) {
        if (uploaded.width !== atlasPage.width || uploaded.height !== atlasPage.height) {
          throw new Error(
            `图集页 "${atlasPage.name}" 尺寸不一致: atlas 声明 ${atlasPage.width}x${atlasPage.height}, PNG 实际 ${uploaded.width}x${uploaded.height}`,
          );
        }
      }
      if (!atlasPage.pma) {
        warnings.push(`图集页 "${atlasPage.name}" 未声明 pma: true，导入 Cocos Creator 3.8.6+ 建议启用预乘 Alpha`);
      }
    }

    const loader = new AtlasAttachmentLoader(atlas);
    const reader = new SkeletonJson(loader);
    const skeletonData = reader.readSkeletonData(parsedJson);
    const skeleton = new Skeleton(skeletonData);
    skeleton.setToSetupPose();
    skeleton.updateWorldTransform(Physics.update);
    if (skeletonData.bones.length === 0) {
      warnings.push("骨架仅含 0 根骨骼，请确认是否已完成绑定");
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new SpineEditorError(`Spine 4.2 运行包二次校验失败: ${msg}`, 400, "SPINE42_VALIDATION_FAILED");
  }

  const rawStem = input.stem?.trim() || projectName.trim() || sessionId;
  const stem = buildSafeExportStem(sanitizeFileStem(rawStem, sessionId), sessionId);
  const encoder = new TextEncoder();
  const jsonBytes = encoder.encode(input.jsonText);
  const atlasBytes = encoder.encode(input.atlasText);

  const isCustomDir = Boolean(opts.input.outputDir?.trim());
  const outDir = isCustomDir
    ? resolveCustomOutputDir(opts.input.outputDir!)
    : join(dataDir, "output", sessionId, crypto.randomUUID());
  await mkdir(outDir, { recursive: true });

  const now = new Date();
  const bundleEntries: Array<{ relPath: string; data: Uint8Array }> = [
    { relPath: `${stem}.json`, data: jsonBytes },
    { relPath: `${stem}.atlas`, data: atlasBytes },
    ...[...pageByName.values()].map((p) => ({ relPath: p.filename, data: p.bytes })),
  ];

  const fileEntries: ExportFileEntry[] = [];
  const zipEntries: ZipEntryInput[] = [];
  try {
    for (const entry of bundleEntries) {
      const dest = join(outDir, entry.relPath);
      await writeFileAtomic(dest, entry.data);
      fileEntries.push({ path: dest, bytes: entry.data.byteLength });
      zipEntries.push({ path: entry.relPath, data: entry.data, modifiedAt: now });
    }
  } catch (err) {
    if (!isCustomDir) {
      await rm(outDir, { recursive: true, force: true }).catch(() => undefined);
    }
    throw err;
  }

  const zipFilename = `${stem}-spine42.zip`;
  const zipBytes = buildZipArchive(zipEntries);
  const exportsDir = editorStore.paths(sessionId).exports;
  const zipPath = join(exportsDir, zipFilename);
  await writeFileAtomic(zipPath, zipBytes);

  let assetIds: string[] = [];
  if (opts.registerLibraryDir) {
    assetIds = await opts.registerLibraryDir(outDir);
  }

  const downloadUrl = `/api/projects/${sessionId}/exports/download?file=${encodeURIComponent(zipFilename)}`;
  const record: ExportRecord = {
    exportedAt: now.toISOString(),
    target: "spine42",
    outputDir: outDir,
    fileName: zipFilename,
    filePath: zipPath,
    downloadUrl,
    files: [{ path: zipPath, bytes: zipBytes.byteLength }, ...fileEntries],
    assets: assetIds,
    report: {
      engine: "spine-editor",
      targetVersion: "4.2",
      spineVersion: spineVer,
      stem,
      pageCount: pageByName.size,
      warnings,
    },
  };
  await writeSessionExportRecord(sessionRoot, record);

  if (input.openInFinder) {
    await revealInFinder(zipPath);
  }

  return {
    ok: true,
    downloadUrl,
    filename: zipFilename,
    warnings,
    filePath: zipPath,
    outputDir: outDir,
  };
}
