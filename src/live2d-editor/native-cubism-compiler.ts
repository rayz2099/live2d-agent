import { mkdir, readdir, realpath, rename, rm, stat, unlink } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { createDefaultComposite, createEmptyProject, mapPsdBlendToCubismBlend, type ArtMesh, type ChildRef, type ColorBlend, type Live2dProject, type Part } from "../../packages/live2d-editor/src/core/model";
import { generateMeshFromAlpha } from "../../packages/live2d-editor/src/core/meshGen";
import { deriveRenderRoot } from "../../packages/live2d-editor/src/core/renderRoot";
import { projectToRigIr, rigIrToProject, type RigIrJson } from "../../packages/live2d-editor/src/core/rigIr";
import {
  buildCmo3Archive,
  collectCan3Losses,
  exportMoc3Bundle,
  importCmo3Bytes,
  MocVersion,
  writeCaff,
  writeCan3,
  type Cmo3PageInput,
  type Moc3AtlasPage,
} from "../../packages/live2d-editor/src/cubism";
import {
  resolveCustomOutputDir,
  revealInFinder,
  sanitizeFileStem,
  writeSessionExportRecord,
  type ExportFileEntry,
  type ExportRecord,
} from "../export-delivery";
import { BlobStore, importPsdInWorker, PsdDocStore, type PsdBlendMode, type PsdDocNode, type RgbaBuffer } from "../psd-doc";
import { buildPsdDocBlobUrl } from "../psd-doc/routes";
import { buildZipArchive, type ZipEntryInput } from "../zip-archive";
import { packLayersToAtlases, type AtlasLayerInput } from "./atlas-packer";
import { isValidCubismId, validateCubismArtifactMagic, validateRigIrCubismIds } from "./compiler-helpers";
import { materializeExportAtlasesForCubism } from "./export-atlas-materialize";
import { parsePngDimensions } from "./store";
import {
  Live2dEditorError,
  type CompileCubism53Request,
  type CompileCubism53Result,
  type CubismExportSummary,
  type CubismRuntimeTarget,
  type ExportSummaryLoss,
  type IrImportResult,
  type Live2dAssetEntry,
} from "./types";

export { isValidCubismId, validateCubismArtifactMagic, validateRigIrCubismIds };

export interface CompileToCubism53Options {
  stem: string;
  runtime?: CubismRuntimeTarget;
  targets?: string[];
  settings?: Record<string, string>;
  exportHiddenParts?: boolean;
  exportHiddenDrawables?: boolean;
  /** 单源模式下导出期临时装箱 4K 图集所需的 psd-doc 仓储。 */
  psdDoc?: PsdDocStore;
}

export interface IrImportOptions {
  preset?: "minimal" | "default" | "full";
  name?: string;
}

interface LoadedImage {
  bytes: Uint8Array;
  width: number;
  height: number;
}

async function writeFileAtomic(targetPath: string, data: Uint8Array | string): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.tmp-${crypto.randomUUID()}`;
  try {
    await Bun.write(tmp, data);
    await rename(tmp, targetPath);
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
}

async function collectDirectoryFiles(curDir: string, out: ExportFileEntry[]): Promise<void> {
  const items = await readdir(curDir, { withFileTypes: true });
  for (const item of items) {
    if (item.name.startsWith(".")) continue;
    const full = join(curDir, item.name);
    if (item.isDirectory()) {
      await collectDirectoryFiles(full, out);
      continue;
    }
    if (!item.isFile()) continue;
    const st = await stat(full);
    out.push({ path: full, bytes: st.size });
  }
}

function assertValidRigIrObject(raw: unknown): RigIrJson {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Live2dEditorError("RigIR 必须是 JSON 对象", 400, "INVALID_RIG_IR");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.format !== "psd2live-rig-ir") {
    throw new Live2dEditorError(`RigIR format 必须为 psd2live-rig-ir（当前: ${String(obj.format)}）`, 400, "INVALID_RIG_IR");
  }
  if (obj.version !== 1) {
    throw new Live2dEditorError(`RigIR version 必须为 1（当前: ${String(obj.version)}）`, 400, "INVALID_RIG_IR");
  }
  return obj as unknown as RigIrJson;
}

/** 在真实 imagesDir 边界内安全读取 RigIR 引用的贴图 PNG 并校验头尺寸，防止路径穿越。 */
async function readSafeReferencedImage(imagesDir: string, relRef: string): Promise<LoadedImage> {
  const cleanRel = relRef.replace(/\\/g, "/");
  if (cleanRel.startsWith("/") || cleanRel.includes("..") || cleanRel.includes("\0")) {
    throw new Live2dEditorError(`贴图路径包含非法越界片段: "${relRef}"`, 400, "INVALID_TEXTURE_PATH");
  }
  const realImages = await realpath(imagesDir).catch(() => {
    throw new Live2dEditorError(`贴图目录不存在: ${imagesDir}`, 400, "IMAGES_DIR_MISSING");
  });
  const baseName = basename(cleanRel);
  const directCand = resolve(realImages, cleanRel);
  const strippedCand = resolve(realImages, cleanRel.replace(/^images\//i, ""));
  const baseCand = resolve(realImages, baseName);

  let chosen: string | null = null;
  for (const cand of [directCand, strippedCand, baseCand]) {
    if (!cand.startsWith(`${realImages}${sep}`)) continue;
    const realCand = await realpath(cand).catch(() => null);
    if (realCand && realCand.startsWith(`${realImages}${sep}`)) {
      chosen = realCand;
      break;
    }
  }
  if (!chosen) {
    throw new Live2dEditorError(`RigIR 引用的贴图不存在: "${relRef}"`, 400, "TEXTURE_NOT_FOUND");
  }
  const bytes = await Bun.file(chosen).bytes();
  const dims = parsePngDimensions(bytes);
  return { bytes, width: dims.width, height: dims.height };
}

function mapPsdBlendToColorBlend(blend: PsdBlendMode): { colorBlend: ColorBlend; approximated: boolean } {
  return mapPsdBlendToCubismBlend(blend);
}

/**
 * 纯 TypeScript 将 RigIR 编译为 Cubism 5.3 / 5.0 产物（.cmo3 / .can3 / .moc3 / .model3.json / sidecars），
 * 零 JVM / 零 psd2live 子进程依赖，避免临时暂存与无源图重建告警。
 */
export async function compileToCubism53(
  rigIrJson: Record<string, unknown>,
  imagesDir: string,
  outDir: string,
  opts: CompileToCubism53Options,
): Promise<{
  summary: CubismExportSummary;
  files: ExportFileEntry[];
  cmo3FileFormatVersion: string | null;
  moc3Version: number | null;
}> {
  const rigIr = assertValidRigIrObject(rigIrJson);
  const invalidIds = validateRigIrCubismIds(rigIr as unknown as Record<string, unknown>);
  if (invalidIds.length > 0) {
    const sample = invalidIds.slice(0, 10).join(", ");
    throw new Live2dEditorError(
      `RigIR 存在不符合 Cubism 规范的 ID（^[A-Za-z][A-Za-z0-9_]{0,62}$）: ${sample}`,
      400,
      "INVALID_CUBISM_ID",
    );
  }

  const runtime: CubismRuntimeTarget = opts.runtime ?? "Cubism53";
  const targets = opts.targets && opts.targets.length > 0 ? opts.targets : ["cmo3", "moc3"];
  const stem = sanitizeFileStem(opts.stem, "model");

  let project = rigIrToProject(rigIr);
  project.authoring.runtime = runtime;

  let loadedPages: LoadedImage[] = [];
  if (project.textures.pages.length === 0 && project.meshes.length > 0) {
    // 单源模式（pages=[]）仅在导出克隆副本上临时打 4K 图集，绝不污染编辑态工程；已有 pages 的外部 .cmo3 直接复用。
    const materialized = await materializeExportAtlasesForCubism(project, {
      psdDoc: opts.psdDoc,
      imagesDir,
    });
    project = materialized.project;
    loadedPages = materialized.pages.map((p) => ({
      bytes: p.png,
      width: p.width,
      height: p.height,
    }));
  } else {
    for (const page of rigIr.textures?.pages ?? []) {
      if (!page.pngFile || !page.pngFile.trim()) {
        throw new Live2dEditorError("RigIR 贴图页缺少 pngFile 引用，无法打包 Cubism 工程", 400, "TEXTURE_NOT_FOUND");
      }
      loadedPages.push(await readSafeReferencedImage(imagesDir, page.pngFile.trim()));
    }
  }

  const tilePngs: Record<string, Uint8Array> = {};
  for (const art of rigIr.textures?.tileArt ?? []) {
    if (art.pngFile && art.pngFile.trim() && art.tile) {
      const img = await readSafeReferencedImage(imagesDir, art.pngFile.trim());
      tilePngs[art.tile] = img.bytes;
    }
  }
  const hasTilePngs = Object.keys(tilePngs).length > 0;

  await mkdir(outDir, { recursive: true });
  const losses: ExportSummaryLoss[] = [];
  const summaryFiles: string[] = [];
  let cmo3FileFormatVersion: string | null = null;
  let moc3Version: number | null = null;

  if (targets.includes("cmo3")) {
    const cmo3Pages: Cmo3PageInput[] = loadedPages.map((p) => ({
      width: p.width,
      height: p.height,
      png: p.bytes,
    }));
    const cmoRes = buildCmo3Archive(project, cmo3Pages, {
      modelName: stem,
      ...(hasTilePngs ? { tilePngs } : {}),
    });
    const cmoBytes = writeCaff(cmoRes.archive);
    const cmoName = `${stem}.cmo3`;
    await writeFileAtomic(join(outDir, cmoName), cmoBytes);
    summaryFiles.push(cmoName);
    cmo3FileFormatVersion = cmoRes.fileFormatVersion;
    for (const loss of cmoRes.losses) {
      losses.push({
        target: "cmo3",
        object: loss.targetId ?? "*",
        feature: loss.code,
        handling: "approximated",
        note: loss.message,
      });
    }

    if (opts.settings?.clips !== "false" && project.clips.length > 0) {
      const canBytes = writeCan3(project, stem, cmoRes.partGuids, { targetRuntime: runtime });
      if (canBytes) {
        const canName = `${stem}.can3`;
        await writeFileAtomic(join(outDir, canName), canBytes);
        summaryFiles.push(canName);
      }
      for (const loss of collectCan3Losses(project)) {
        losses.push({
          target: "can3",
          object: loss.clipId,
          feature: loss.feature,
          handling: loss.handling.toLowerCase(),
          note: loss.note,
        });
      }
    }
  }

  if (targets.includes("moc3")) {
    const mocPages: Moc3AtlasPage[] = loadedPages.map((p, i) => ({
      fileName: `${stem}.${Math.max(p.width, p.height)}/texture_${String(i).padStart(2, "0")}.png`,
      bytes: p.bytes,
    }));
    const targetVer = runtime === "Cubism50" ? MocVersion.V50 : MocVersion.V53;
    const bundle = exportMoc3Bundle(project, mocPages, {
      baseName: stem,
      version: targetVer,
      ...(opts.exportHiddenParts !== undefined ? { exportHiddenParts: opts.exportHiddenParts } : {}),
      ...(opts.exportHiddenDrawables !== undefined ? { exportHiddenDrawables: opts.exportHiddenDrawables } : {}),
    });
    moc3Version = bundle.document.version;
    for (const file of bundle.files) {
      const target = resolve(outDir, file.name);
      if (!target.startsWith(`${resolve(outDir)}${sep}`)) {
        throw new Live2dEditorError(`MOC3 导出文件路径越界: ${file.name}`, 500, "INVALID_OUTPUT_PATH");
      }
      await writeFileAtomic(target, file.bytes);
      summaryFiles.push(file.name);
    }
    for (const loss of bundle.losses) {
      losses.push({
        target: "moc3",
        object: loss.entityId,
        feature: loss.category,
        handling: loss.handling,
        note: loss.message,
      });
    }
  }

  const summary: CubismExportSummary = {
    baseName: stem,
    runtime,
    cmo3FileFormatVersion,
    moc3Version,
    files: summaryFiles,
    losses,
    compiler: "live2d-editor-ts",
  };
  const summaryPath = join(outDir, `${stem}.export-summary.json`);
  await writeFileAtomic(summaryPath, JSON.stringify(summary, null, 2));

  const files: ExportFileEntry[] = [];
  await collectDirectoryFiles(outDir, files);

  let cmo3Count = 0;
  let moc3Count = 0;
  for (const entry of files) {
    const ext = extname(entry.path).toLowerCase();
    if (ext === ".cmo3" || ext === ".can3") {
      await validateCubismArtifactMagic(entry.path);
      if (ext === ".cmo3") cmo3Count += 1;
    } else if (ext === ".moc3") {
      const checked = await validateCubismArtifactMagic(entry.path);
      moc3Version = checked.moc3Version ?? moc3Version;
      moc3Count += 1;
    }
  }
  if (targets.includes("cmo3") && cmo3Count === 0) {
    throw new Live2dEditorError("请求导出 cmo3 目标，但输出目录未产生 .cmo3 文件", 500, "CMO3_MISSING");
  }
  if (targets.includes("moc3") && moc3Count === 0) {
    throw new Live2dEditorError("请求导出 moc3 目标，但输出目录未产生 .moc3 文件", 500, "MOC3_MISSING");
  }

  return { summary, files, cmo3FileFormatVersion, moc3Version };
}

/** 复用既有 PSD Worker 与 alpha 网格剖分，将 .psd 纯 TS 导入为 RigIR 与扁平贴图目录。 */
async function importPsdToRigIr(
  inputPath: string,
  outDir: string,
  imagesDir: string,
  rootPartName?: string,
): Promise<IrImportResult> {
  const tmpBlobs = join(outDir, `.psd-blobs-${crypto.randomUUID().slice(0, 8)}`);
  await mkdir(tmpBlobs, { recursive: true });
  await mkdir(imagesDir, { recursive: true });
  try {
    const payload = await importPsdInWorker(inputPath, tmpBlobs);
    const { manifest } = payload;
    const blobStore = new BlobStore(tmpBlobs);
    const project: Live2dProject = createEmptyProject(manifest.canvas.width, manifest.canvas.height);
    const imageFiles: string[] = [];
    const layerInputs: AtlasLayerInput[] = [];
    const pendingMeshes: Array<{
      id: string;
      lyid: number;
      name: string;
      rgba: RgbaBuffer;
      left: number;
      top: number;
      blend: ColorBlend;
      drawOrder: number;
      opacity: number;
      hidden: boolean;
    }> = [];
    const approxBlendNotes: string[] = [];
    let partSeq = 1;
    let meshSeq = 1;
    let nodeIdx = 0;

    // 预统计有效节点数，使 PSD 顶层（前景）到背景严格映射为降序 drawOrder（[100, 900]）。
    const countTreeNodes = (nodes: PsdDocNode[]): number => {
      let count = 0;
      for (const node of nodes) {
        if (node.kind === "group") {
          count += 1 + countTreeNodes(node.children);
        } else if (node.width >= 1 && node.height >= 1 && node.blobHash) {
          count += 1;
        }
      }
      return count;
    };
    const totalNodes = countTreeNodes(manifest.nodes);
    const nextDrawOrder = (): number => {
      const idx = nodeIdx++;
      if (totalNodes <= 1) return 500;
      if (totalNodes <= 500) return 500 + Math.floor((totalNodes - 1) / 2) - idx;
      return Math.round(900 - (idx / (totalNodes - 1)) * 800);
    };

    const walk = async (nodes: PsdDocNode[], parentHidden: boolean, parentOpacity: number): Promise<ChildRef[]> => {
      const refs: ChildRef[] = [];
      // psd-doc manifest.nodes 为自底向上（后→前），而 Live2D 面板树要求上层在前，故逆序遍历。
      for (let i = nodes.length - 1; i >= 0; i--) {
        const node = nodes[i]!;
        const hidden = parentHidden || node.hidden;
        const opacity = Math.max(0, Math.min(1, parentOpacity * node.opacity));
        if (node.kind === "group") {
          const partId = `Part${partSeq++}`;
          const drawOrder = nextDrawOrder();
          const children = await walk(node.children, hidden, opacity);
          const isPassThrough = !node.blendMode || node.blendMode === "pass through";
          const grpMapped = isPassThrough ? null : mapPsdBlendToColorBlend(node.blendMode);
          if (grpMapped?.approximated) {
            approxBlendNotes.push(`分组 ${node.name || partId}: ${node.blendMode} -> ${grpMapped.colorBlend}`);
          }
          const part: Part = {
            id: partId,
            name: node.name || partId,
            children,
            visible: !hidden,
            sketch: false,
            selectable: true,
            groupMode: isPassThrough ? "PASS_THROUGH" : "ISOLATED",
            drawOrder,
            channels: {},
            composite: {
              ...createDefaultComposite(),
              opacity,
              ...(grpMapped ? { blend: grpMapped.colorBlend } : {}),
            },
            shapes: [],
          };
          project.parts.push(part);
          refs.push({ kind: "part", id: partId });
          continue;
        }
        if (node.width < 1 || node.height < 1 || !node.blobHash) continue;
        const rgba = await blobStore.getRgba(node.blobHash);
        const meshId = `ArtMesh${meshSeq++}`;
        const drawOrder = nextDrawOrder();
        layerInputs.push({ id: meshId, rgba });
        const mapped = mapPsdBlendToColorBlend(node.blendMode);
        if (mapped.approximated) {
          approxBlendNotes.push(`${node.name || meshId}: ${node.blendMode} -> ${mapped.colorBlend}`);
        }
        pendingMeshes.push({
          id: meshId,
          lyid: node.lyid,
          name: node.name || meshId,
          rgba,
          left: node.left,
          top: node.top,
          blend: mapped.colorBlend,
          drawOrder,
          opacity,
          hidden,
        });
        refs.push({ kind: "mesh", id: meshId });
      }
      return refs;
    };

    const topRefs = await walk(manifest.nodes, false, 1);
    // 扁平拆图 PSD 不含原生分组文件夹时，统一包裹为单根 PASS_THROUGH Part，保证左侧部件面板层级清晰且渲染序不变。
    if (project.parts.length === 0 && topRefs.length > 0) {
      const partId = `Part${partSeq++}`;
      const rawStem = basename(inputPath, extname(inputPath)).trim();
      const fallbackName = rawStem && rawStem !== "source" ? rawStem : "角色部件";
      const partName = rootPartName?.trim() || fallbackName;
      const rootPart: Part = {
        id: partId,
        name: partName,
        children: topRefs,
        visible: true,
        sketch: false,
        selectable: true,
        groupMode: "PASS_THROUGH",
        drawOrder: 500,
        channels: {},
        composite: { ...createDefaultComposite(), opacity: 1 },
        shapes: [],
      };
      project.parts.push(rootPart);
      project.rootChildren = [{ kind: "part", id: partId }];
    } else {
      project.rootChildren = topRefs;
    }

    // 统一通过 MaxRects+90° 旋转将 PSD 图层紧凑打包为 4K 图集页，消除逐层单页碎文件。
    const packed = packLayersToAtlases(layerInputs, {
      maxPageSize: 4096,
      padding: 4,
      extrude: 2,
      allowRotate: true,
    });
    for (const page of packed.pages) {
      const fname = `page-${page.index}.png`;
      await writeFileAtomic(join(imagesDir, fname), page.png);
      imageFiles.push(fname);
      project.textures.pages.push({ width: page.width, height: page.height, pngFile: `images/${fname}` });
    }
    project.textures.tilePages = packed.pages.map((p) => ({ width: p.width, height: p.height }));

    for (const item of pendingMeshes) {
      const slot = packed.slots[item.id];
      if (!slot) continue;
      const geom = generateMeshFromAlpha(item.rgba.data, item.rgba.width, item.rgba.height, {
        offsetX: item.left,
        offsetY: item.top,
        uvRect: { u0: slot.u0, v0: slot.v0, u1: slot.u1, v1: slot.v1, rotated: slot.rotated },
      });
      const mesh: ArtMesh = {
        id: item.id,
        name: item.name,
        parent: null,
        blend: item.blend,
        alphaBlend: "OVER",
        maskedBy: [],
        invertMask: false,
        geometry: geom,
        offsets: null,
        channels: {},
        drawOrder: item.drawOrder,
        opacity: item.opacity,
        multiply: { red: 1, green: 1, blue: 1 },
        screen: { red: 0, green: 0, blue: 0 },
        culling: false,
        visible: !item.hidden,
        selectable: true,
        textureSource: null,
        page: slot.page,
        tile: null,
        shapes: [],
        // 写入稳定 PSD 图层 ID，确保后续 4K 合图热刷与扩边重排无需依赖易重名字段。
        userData: `psdLyid:${item.lyid}`,
      };
      project.meshes.push(mesh);
      project.textures.bindings[mesh.id] = slot.page;
    }

    // 统一按组织树（面板序前→后）派生 renderRoot（渲染序后→前），消除手拼导致的前后反转。
    project.renderRoot = deriveRenderRoot(project);

    const rigIr = projectToRigIr(project) as unknown as Record<string, unknown>;
    const rigIrPath = join(outDir, "rig-ir.json");
    await writeFileAtomic(rigIrPath, JSON.stringify(rigIr, null, 2));
    return {
      rigIr,
      rigIrPath,
      imagesDir,
      imageFiles,
      stdoutSummary: {
        ok: true,
        compiler: "live2d-editor-ts",
        pages: imageFiles.length,
        ...(approxBlendNotes.length > 0 ? { approximatedBlends: approxBlendNotes } : {}),
      },
    };
  } finally {
    await rm(tmpBlobs, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * 从编辑态 PsdDocStore 直接构建单源图层模式 RigIR（零 images/page-*.png、零 source.psd）：
 * 每个网格直连内容寻址 blobHash，并预留 16px outerMargin 吸收小幅补底。
 */
export async function importPsdDocToSourceLinkedRigIr(
  psdDoc: PsdDocStore,
  opts: { rootPartName?: string; sessionId?: string; outerMargin?: number } = {},
): Promise<{
  rigIr: Record<string, unknown>;
  psdRevision: string;
  assetMap: Record<string, Live2dAssetEntry>;
  stdoutSummary: unknown;
}> {
  const head = await psdDoc.getHead();
  const { manifest } = head;
  const project: Live2dProject = createEmptyProject(manifest.canvas.width, manifest.canvas.height);
  project.textures.uvsAddressPages = false;
  project.textures.pages = [];
  project.textures.tilePages = [];
  project.textures.bindings = {};
  project.authoring.rendersFromSourceLayers = true;

  const outerMargin = Math.max(0, Math.round(opts.outerMargin ?? 16));
  const assetMap: Record<string, Live2dAssetEntry> = {};
  const assetsList: Live2dAssetEntry[] = [];
  const approxBlendNotes: string[] = [];
  let partSeq = 1;
  let meshSeq = 1;
  let nodeIdx = 0;

  const countTreeNodes = (nodes: PsdDocNode[]): number => {
    let count = 0;
    for (const node of nodes) {
      if (node.kind === "group") count += 1 + countTreeNodes(node.children);
      else if (node.width >= 1 && node.height >= 1 && node.blobHash) count += 1;
    }
    return count;
  };
  const totalNodes = countTreeNodes(manifest.nodes);
  const nextDrawOrder = (): number => {
    const idx = nodeIdx++;
    if (totalNodes <= 1) return 500;
    if (totalNodes <= 500) return 500 + Math.floor((totalNodes - 1) / 2) - idx;
    return Math.round(900 - (idx / (totalNodes - 1)) * 800);
  };

  const walk = async (nodes: PsdDocNode[], parentHidden: boolean, parentOpacity: number): Promise<ChildRef[]> => {
    const refs: ChildRef[] = [];
    // psd-doc manifest.nodes 为自底向上，Live2D 面板树要求上层在前，故逆序遍历。
    for (let i = nodes.length - 1; i >= 0; i--) {
      const node = nodes[i]!;
      const hidden = parentHidden || node.hidden;
      const opacity = Math.max(0, Math.min(1, parentOpacity * node.opacity));
      if (node.kind === "group") {
        const partId = `Part${partSeq++}`;
        const drawOrder = nextDrawOrder();
        const children = await walk(node.children, hidden, opacity);
        const isPassThrough = !node.blendMode || node.blendMode === "pass through";
        const grpMapped = isPassThrough ? null : mapPsdBlendToColorBlend(node.blendMode);
        if (grpMapped?.approximated) {
          approxBlendNotes.push(`分组 ${node.name || partId}: ${node.blendMode} -> ${grpMapped.colorBlend}`);
        }
        project.parts.push({
          id: partId,
          name: node.name || partId,
          children,
          visible: !hidden,
          sketch: false,
          selectable: true,
          groupMode: isPassThrough ? "PASS_THROUGH" : "ISOLATED",
          drawOrder,
          channels: {},
          composite: { ...createDefaultComposite(), opacity, ...(grpMapped ? { blend: grpMapped.colorBlend } : {}) },
          shapes: [],
        });
        refs.push({ kind: "part", id: partId });
        continue;
      }
      if (node.width < 1 || node.height < 1 || !node.blobHash) continue;
      const rgba = await psdDoc.blobs.getRgba(node.blobHash);
      const meshId = `ArtMesh${meshSeq++}`;
      const drawOrder = nextDrawOrder();
      const assetId = `lyid_${node.lyid}_${node.blobHash.slice(0, 8)}`;
      const mapped = mapPsdBlendToColorBlend(node.blendMode);
      if (mapped.approximated) {
        approxBlendNotes.push(`${node.name || meshId}: ${node.blendMode} -> ${mapped.colorBlend}`);
      }
      const entry: Live2dAssetEntry = {
        assetId,
        filename: `${assetId}.png`,
        lyid: node.lyid,
        blobHash: node.blobHash,
        ...(opts.sessionId ? { imageUrl: buildPsdDocBlobUrl(opts.sessionId, node.blobHash) } : {}),
        width: node.width,
        height: node.height,
        left: node.left,
        top: node.top,
      };
      assetMap[assetId] = entry;
      assetsList.push(entry);

      const geom = generateMeshFromAlpha(rgba.data, rgba.width, rgba.height, {
        offsetX: node.left,
        offsetY: node.top,
        outerMargin,
        clampToBounds: false,
      });
      project.meshes.push({
        id: meshId,
        name: node.name || meshId,
        parent: null,
        blend: mapped.colorBlend,
        alphaBlend: "OVER",
        maskedBy: [],
        invertMask: false,
        geometry: geom,
        offsets: null,
        channels: {},
        drawOrder,
        opacity,
        multiply: { red: 1, green: 1, blue: 1 },
        screen: { red: 0, green: 0, blue: 0 },
        culling: false,
        visible: !hidden,
        selectable: true,
        textureSource: null,
        page: -1,
        tile: assetId,
        shapes: [],
        userData: `psdLyid:${node.lyid}`,
      });
      refs.push({ kind: "mesh", id: meshId });
    }
    return refs;
  };

  const topRefs = await walk(manifest.nodes, false, 1);
  if (project.parts.length === 0 && topRefs.length > 0) {
    const partId = `Part${partSeq++}`;
    project.parts.push({
      id: partId,
      name: opts.rootPartName?.trim() || "角色部件",
      children: topRefs,
      visible: true,
      sketch: false,
      selectable: true,
      groupMode: "PASS_THROUGH",
      drawOrder: 500,
      channels: {},
      composite: { ...createDefaultComposite(), opacity: 1 },
      shapes: [],
    });
    project.rootChildren = [{ kind: "part", id: partId }];
  } else {
    project.rootChildren = topRefs;
  }

  project.assets = assetsList;
  project.renderRoot = deriveRenderRoot(project);

  return {
    rigIr: projectToRigIr(project) as unknown as Record<string, unknown>,
    psdRevision: head.revId,
    assetMap,
    stdoutSummary: {
      ok: true,
      compiler: "live2d-editor-ts",
      mode: "source-linked",
      layers: assetsList.length,
      ...(approxBlendNotes.length > 0 ? { approximatedBlends: approxBlendNotes } : {}),
    },
  };
}

/** 纯 TypeScript 导入 `.cmo3` 或 `.psd` 为标准 RigIR JSON + 扁平化 `images/page-*.png`。 */
export async function importFromCmo3OrPsd(
  inputPath: string,
  outDir: string,
  opts: IrImportOptions = {},
): Promise<IrImportResult> {
  if (!(await Bun.file(inputPath).exists())) {
    throw new Live2dEditorError(`待导入文件不存在: ${inputPath}`, 404, "IMPORT_INPUT_MISSING");
  }
  const ext = extname(inputPath).toLowerCase();
  const imagesDir = join(outDir, "images");
  await mkdir(outDir, { recursive: true });

  if (ext === ".cmo3") {
    const rawBytes = await Bun.file(inputPath).bytes();
    const parsed = importCmo3Bytes(rawBytes);
    const { project, images, fileFormatVersion } = parsed;
    const byPath = new Map<string, Uint8Array>();
    for (const img of images) {
      byPath.set(img.filename, img.bytes);
      byPath.set(img.filename.replace(/\\/g, "/"), img.bytes);
      byPath.set(basename(img.filename), img.bytes);
    }

    await mkdir(imagesDir, { recursive: true });
    const imageFiles: string[] = [];
    for (let i = 0; i < project.textures.pages.length; i++) {
      const page = project.textures.pages[i]!;
      const rawRef = page.pngFile ?? "";
      const normRef = rawRef.replace(/\\/g, "/");
      const matched = byPath.get(rawRef) ?? byPath.get(normRef) ?? byPath.get(basename(normRef)) ?? images[i]?.bytes;
      if (!matched) continue;
      if (page.width <= 0 || page.height <= 0) {
        const dims = parsePngDimensions(matched);
        page.width = dims.width;
        page.height = dims.height;
      }
      const fname = `page-${i}.png`;
      await writeFileAtomic(join(imagesDir, fname), matched);
      page.pngFile = `images/${fname}`;
      imageFiles.push(fname);
    }

    const rigIr = projectToRigIr(project) as unknown as Record<string, unknown>;
    const rigIrPath = join(outDir, "rig-ir.json");
    await writeFileAtomic(rigIrPath, JSON.stringify(rigIr, null, 2));
    return {
      rigIr,
      rigIrPath,
      imagesDir,
      imageFiles,
      stdoutSummary: {
        ok: true,
        compiler: "live2d-editor-ts",
        fileFormatVersion,
        pages: imageFiles.length,
        ...(parsed.losses.length > 0 ? { losses: parsed.losses } : {}),
      },
    };
  }

  if (ext === ".psd") {
    return importPsdToRigIr(inputPath, outDir, imagesDir, opts.name);
  }

  throw new Live2dEditorError(
    `纯 TS 编解码器已移除 psd2live 依赖，请导入标准 .cmo3 或 .psd 文件（当前: ${ext || "未知"}）`,
    400,
    "UNSUPPORTED_IMPORT",
  );
}

/** 封装完整纯 TS Cubism 编译、魔数校验、ZIP 归档与导出记录登记；产物与压缩包均直接使用项目名。 */
export async function compileAndPackCubism53Export(opts: {
  sessionId: string;
  projectName: string;
  sessionRoot: string;
  dataDir: string;
  imagesDir: string;
  exportsDir: string;
  rigIr: Record<string, unknown>;
  input: CompileCubism53Request;
  registerLibraryDir?: (dir: string) => Promise<string[]>;
}): Promise<CompileCubism53Result> {
  const { sessionId, projectName, sessionRoot, dataDir, imagesDir, exportsDir, rigIr, input } = opts;
  const runtime: CubismRuntimeTarget = input.runtime === "Cubism50" ? "Cubism50" : "Cubism53";
  const targets = Array.isArray(input.targets) && input.targets.length > 0 ? input.targets : ["cmo3", "moc3"];
  const stem = sanitizeFileStem(input.stem?.trim() || projectName.trim() || sessionId, sessionId);

  const isCustomDir = Boolean(input.outputDir?.trim());
  const outDir = isCustomDir
    ? resolveCustomOutputDir(input.outputDir!)
    : join(dataDir, "output", sessionId, crypto.randomUUID());

  const compiled = await compileToCubism53(rigIr, imagesDir, outDir, {
    stem,
    runtime,
    targets,
    settings: input.settings,
    psdDoc: new PsdDocStore(sessionRoot),
  });

  const now = new Date();
  const realOut = await realpath(outDir);
  const zipEntries: ZipEntryInput[] = [];
  for (const entry of compiled.files) {
    const realEntry = await realpath(entry.path);
    const rel = relative(realOut, realEntry).split(sep).join("/");
    const data = await Bun.file(realEntry).bytes();
    zipEntries.push({ path: rel, data, modifiedAt: now });
  }
  zipEntries.sort((a, b) => a.path.localeCompare(b.path));

  const targetTag = runtime === "Cubism53" ? "cubism53" : "cubism50";
  // 按用户要求直接使用项目名作为压缩包文件名，不再拼接运行时后缀。
  const zipFilename = `${stem}.zip`;
  const zipBytes = buildZipArchive(zipEntries);
  const zipPath = join(exportsDir, zipFilename);
  await writeFileAtomic(zipPath, zipBytes);

  let assetIds: string[] = [];
  if (opts.registerLibraryDir) {
    assetIds = await opts.registerLibraryDir(outDir);
  }

  const downloadUrl = `/api/live2d-editor/projects/${sessionId}/exports/download?file=${encodeURIComponent(zipFilename)}`;
  const record: ExportRecord = {
    exportedAt: now.toISOString(),
    target: targetTag,
    outputDir: outDir,
    fileName: zipFilename,
    filePath: zipPath,
    downloadUrl,
    files: [{ path: zipPath, bytes: zipBytes.byteLength }, ...compiled.files],
    assets: assetIds,
    report: {
      engine: "live2d-editor",
      runtime,
      compiler: "live2d-editor-ts",
      cmo3FileFormatVersion: compiled.cmo3FileFormatVersion,
      moc3Version: compiled.moc3Version,
      losses: compiled.summary.losses,
      stem,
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
    filePath: zipPath,
    outputDir: outDir,
    runtime,
    cmo3FileFormatVersion: compiled.cmo3FileFormatVersion,
    moc3Version: compiled.moc3Version,
    files: compiled.files,
    losses: compiled.summary.losses,
    summary: compiled.summary,
  };
}
