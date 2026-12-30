import { mkdir, stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { readPsd } from "ag-psd";
import {
  encodePngRgba,
  flipRgbaHorizontal,
  type PsdDocLayerNode,
  type PsdDocManifest,
  type PsdDocNode,
  type PsdDocStore,
} from "../psd-doc";
import { isRigStrategyId, type RigStrategyId } from "../rig-strategy";
import { extractChromaKey, type ChromaKeyOptions } from "./chroma-key";
import {
  renderRearHairShiftDiagnostic,
  runL2dLayerAudit,
  detectFakeCheckerboard,
  type L2dAuditReport,
} from "./l2d-audit";
import { auditStandaloneJointParts } from "./part-audit";
import {
  renderPoseStressRsi,
  type PoseStressLayerInput,
} from "./pose-stress-rsi";
import {
  runArtworkPreflight,
  type ArtworkPreflightOptions,
  type ArtworkPreflightReport,
} from "./preflight";
import { renderRsiArtifacts, renderStripComparison } from "./rsi";
import { pngToRgbaBuffer, writeFileAtomic } from "./rgba-utils";
import {
  featherSeamEdge,
  matchGrainAndTone,
  measureTextureGrain,
  type GrainProfile,
  type SeamEdge,
} from "./seam-polish";
import {
  assertRect,
  blitRgbaInto,
  countAgPsdLeafLayers,
  DecomposeServiceError,
  unionRects,
  type DecomposePoseStressSummary,
  type DecomposeRsiSummary,
  type DecomposeStateView,
  type PersistedState,
  type PoseStressStateRecord,
  type StoredRsi,
} from "./service-helpers";
import type { CanvasRect, RgbaBuffer } from "./types";

const SEAM_EDGES = new Set<SeamEdge>(["top", "bottom", "left", "right", "radial_inner"]);
const DEFAULT_SEAM_FEATHER_PX = 12;
const MAX_PROBE_PSD_BYTES = 64 * 1024 * 1024;

/** 质量门禁与预处理编排所需显式依赖，保持与 DecomposeService 状态锁和存储解耦。 */
export interface QualityActionDeps {
  readonly sessionId: string;
  readonly engine: "live2d" | "spine" | "spine-editor";
  readonly getRigStrategy?: () => Promise<RigStrategyId | undefined>;
  readonly psdDoc: PsdDocStore;
  readonly rsiDir: string;
  readState(): Promise<PersistedState>;
  writeState(state: PersistedState): Promise<void>;
  inspect(): Promise<DecomposeStateView>;
  ensureDocInitialized(): Promise<void>;
  requireInitialized(): Promise<void>;
  requireLeafNode(manifest: PsdDocManifest, lyid: number, label: string): PsdDocLayerNode;
}

/** 色度键抠图动作入参，单层图可省略 targetLyid 自动定位唯一底图层。 */
export interface ExtractChromaKeyInput {
  targetLyid?: number;
  padPx?: number;
  keyRgb?: [number, number, number];
  mode?: "green" | "blue" | "solid";
  despillStrength?: number;
  bleedDepth?: number;
}

/** 可安全序列化为 JSON 的色度键抠图结果摘要（剥离原始像素缓冲以防大载荷阻塞）。 */
export interface ChromaKeySummary {
  targetLyid: number;
  keyRgb: [number, number, number];
  keyedPixels: number;
  despilledPixels: number;
  remainingHaloPixels: number;
  baselineUpdated: boolean;
}

/** 关节接缝柔化与手绘颗粒对齐入参。 */
export interface PolishLayerSeamInput {
  targetLyid: number;
  edge?: SeamEdge;
  featherPx?: number;
  stripDarkOutlinePx?: number;
  referenceToneRgb?: [number, number, number];
  bleedDepth?: number;
  matchGrainFromLyid?: number;
  matchGrain?: boolean;
  grainMask?: Uint8Array;
  grainRect?: CanvasRect;
  toneStrength?: number;
  grainStrength?: number;
  grainFeatherPx?: number;
  seed?: number;
}

/** 4 面板极端姿态压测入参。 */
export interface RunPoseStressRsiInput {
  maxSeamSlitPixels?: number;
}

/** 1:1 独立可动关节完整性审计摘要（随 RSI 门禁持久化，供前端与 Agent 核查）。 */
export interface JointsAuditSummary {
  passed: boolean;
  issues: string[];
  partCount: number;
}

/** 扩展后的 RSI 门禁视图，新增可选 jointsAuditUrl 与 jointsAudit 详情以保持旧调用方 100% 兼容。 */
export interface DecomposeRsiSummaryWithAudit extends Omit<DecomposeRsiSummary, "artifacts"> {
  artifacts: DecomposeRsiSummary["artifacts"] & { jointsAuditUrl?: string; rearHairDiagUrl?: string };
  jointsAudit?: JointsAuditSummary;
  l2dAudit?: L2dAuditReport;
}

/** 扩展后的持久化 RSI 记录，附带可选 jointsAudit 与 l2dAudit 摘要。 */
export interface StoredRsiWithAudit extends StoredRsi {
  jointsAudit?: JointsAuditSummary;
  l2dAudit?: L2dAuditReport;
  hasRearHairDiag?: boolean;
}

/** 将持久化的 RSI 门禁摘要装配为带审视工件 URL（含可选 joints-audit.png / rear-hair-diag.png）的视图对象。 */
export function toRsiView(sessionId: string, rsi: StoredRsi): DecomposeRsiSummaryWithAudit {
  const base = `/api/sessions/${sessionId}/decompose/rsi/${rsi.revId}`;
  const withAudit = rsi as StoredRsiWithAudit;
  return {
    revId: rsi.revId,
    ...(rsi.baselineRevId ? { baselineRevId: rsi.baselineRevId } : {}),
    passed: rsi.passed,
    issues: [...rsi.issues],
    metrics: rsi.metrics,
    artifacts: {
      compositeUrl: `${base}/composite.png`,
      diffUrl: `${base}/diff.png`,
      checkerUrl: `${base}/checker.png`,
      contactUrl: `${base}/contact.png`,
      ...(withAudit.jointsAudit ? { jointsAuditUrl: `${base}/joints-audit.png` } : {}),
      ...(withAudit.hasRearHairDiag ? { rearHairDiagUrl: `${base}/rear-hair-diag.png` } : {}),
    },
    ...(withAudit.jointsAudit ? { jointsAudit: withAudit.jointsAudit } : {}),
    ...(withAudit.l2dAudit ? { l2dAudit: withAudit.l2dAudit } : {}),
  };
}

/** 将持久化的姿态压测记录装配为带可访问 PNG 工件地址的视图摘要。 */
export function toPoseStressView(sessionId: string, rec: PoseStressStateRecord): DecomposePoseStressSummary {
  const artifactUrl = `/api/sessions/${sessionId}/decompose/rsi/${rec.revId}/pose-stress.png`;
  return {
    revId: rec.revId,
    passed: rec.passed,
    issues: [...rec.issues],
    metrics: rec.metrics,
    artifactUrl,
  };
}

/** 按引擎约定定位会话源资产（Live2D input.psd / live2d-editor source.psd / Spine spine/source.psd / 平面图 original.png）。 */
export async function resolveSourceAssetForEngine(
  sessionDir: string,
  decomposeDir: string,
  engine: "live2d" | "spine" | "spine-editor",
): Promise<{ kind: "psd" | "png"; path: string } | null> {
  const list: Array<{ kind: "psd" | "png"; path: string }> =
    engine === "spine"
      ? [
          { kind: "psd", path: join(sessionDir, "spine", "source.psd") },
          { kind: "png", path: join(decomposeDir, "original.png") },
          { kind: "psd", path: join(sessionDir, "input.psd") },
        ]
      : engine === "spine-editor"
        ? [
            { kind: "psd", path: join(sessionDir, "spine-editor", "source.psd") },
            { kind: "psd", path: join(sessionDir, "input.psd") },
            { kind: "png", path: join(decomposeDir, "original.png") },
          ]
        : [
            { kind: "psd", path: join(sessionDir, "input.psd") },
            { kind: "psd", path: join(sessionDir, "live2d-editor", "source.psd") },
            { kind: "png", path: join(decomposeDir, "original.png") },
          ];
  for (const item of list) {
    if (await Bun.file(item.path).exists()) return item;
  }
  return null;
}

/** 校验并落盘用户上传的拆图源素材（PNG/JPG/WebP 规范化为 original.png，PSD 校验 8BPS 头）。 */
export async function prepareUploadedDecomposeSource(opts: {
  sessionDir: string;
  decomposeDir: string;
  fileBytes: Uint8Array;
  fileName: string;
}): Promise<{ kind: "psd" | "png"; path: string; stem: string }> {
  const cleanName = basename(opts.fileName.trim() || "artwork");
  const ext = extname(cleanName).toLowerCase();
  const stem = cleanName.replace(/\.[^.]+$/, "").trim() || "artwork";

  if (ext === ".png" || ext === ".jpg" || ext === ".jpeg" || ext === ".webp") {
    let canonicalPng: Uint8Array;
    try {
      const rgba = await pngToRgbaBuffer(opts.fileBytes);
      const checker = detectFakeCheckerboard(rgba);
      if (checker.detected) {
        throw new DecomposeServiceError(`拒绝导入假透明棋盘格图片 "${cleanName}": ${checker.reason}`, 400);
      }
      canonicalPng = encodePngRgba(rgba);
    } catch (err) {
      if (err instanceof DecomposeServiceError) throw err;
      const detail = err instanceof Error ? err.message : String(err);
      throw new DecomposeServiceError(`无法解码上传图片 "${cleanName}": ${detail}`, 400);
    }
    await mkdir(opts.decomposeDir, { recursive: true });
    const origPngPath = join(opts.decomposeDir, "original.png");
    await writeFileAtomic(origPngPath, canonicalPng);
    return { kind: "png", path: origPngPath, stem };
  }

  if (ext === ".psd") {
    const b = opts.fileBytes;
    const isPsd = b.length >= 4 && b[0] === 0x38 && b[1] === 0x42 && b[2] === 0x50 && b[3] === 0x53;
    if (!isPsd) {
      throw new DecomposeServiceError("上传文件不是有效的 PSD 文件", 400);
    }
    await mkdir(opts.sessionDir, { recursive: true });
    const inputPsdPath = join(opts.sessionDir, "input.psd");
    await writeFileAtomic(inputPsdPath, b);
    const editorDir = join(opts.sessionDir, "live2d-editor");
    const hasEditorDir = await stat(editorDir).then((s) => s.isDirectory()).catch(() => false);
    if (hasEditorDir) {
      await writeFileAtomic(join(editorDir, "source.psd"), b);
    }
    return { kind: "psd", path: inputPsdPath, stem };
  }

  throw new DecomposeServiceError("仅支持上传 .png、.jpg、.webp 原画或 .psd 分层文件", 400);
}

/** 未初始化前低开销探测源素材是否为单层平面原画，决定前端是否默认展示拆图引导。 */
export async function detectFlatSingleLayerAsset(
  sessionDir: string,
  decomposeDir: string,
  engine: "live2d" | "spine" | "spine-editor",
): Promise<boolean> {
  if (await Bun.file(join(decomposeDir, "original.png")).exists()) return true;
  const spineMats = Bun.file(join(sessionDir, "spine", "materials.json"));
  if (await spineMats.exists()) {
    const parsed = JSON.parse(await spineMats.text()) as { layers?: unknown[] };
    if (Array.isArray(parsed.layers)) return parsed.layers.length <= 1;
  }
  const psdState = Bun.file(join(sessionDir, "psd-state.json"));
  if (await psdState.exists()) {
    const parsed = JSON.parse(await psdState.text()) as { totalPsdLayers?: unknown };
    if (typeof parsed.totalPsdLayers === "number") return parsed.totalPsdLayers <= 1;
  }
  const src = await resolveSourceAssetForEngine(sessionDir, decomposeDir, engine);
  if (!src) return false;
  if (src.kind === "png") return true;
  if ((await stat(src.path)).size > MAX_PROBE_PSD_BYTES) return false;
  const bytes = await Bun.file(src.path).bytes();
  const header = readPsd(bytes, {
    skipLayerImageData: true,
    skipCompositeImageData: true,
    skipThumbnail: true,
  });
  return countAgPsdLeafLayers(header.children) <= 1;
}

/** 将纯像素算法抛出的参数或输入校验异常统一映射为 400 领域错误，保留既有服务状态码。 */
function wrapDomainError<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof DecomposeServiceError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new DecomposeServiceError(msg, 400);
  }
}

/** 深度遍历清单收集全部叶子图层（含隐藏变体、道具与标签），供 RSI 与姿态压测复用。 */
export async function collectDocLayers(
  psdDoc: PsdDocStore,
  manifest: PsdDocManifest,
  revId: string,
): Promise<PoseStressLayerInput[]> {
  const layers: PoseStressLayerInput[] = [];
  const walk = async (nodes: PsdDocNode[], parentHidden: boolean): Promise<void> => {
    for (const node of nodes) {
      const effHidden = parentHidden || node.hidden;
      if (node.kind === "group") {
        await walk(node.children, effHidden);
        continue;
      }
      const loaded = await psdDoc.loadLayerRgba(node.lyid, revId);
      const valid = loaded.width > 0 && loaded.height > 0;
      const rgba: RgbaBuffer = valid ? loaded : { width: 1, height: 1, data: new Uint8ClampedArray(4) };
      layers.push({
        lyid: node.lyid,
        name: node.name,
        left: node.left,
        top: node.top,
        rgba,
        hidden: effHidden,
        variantRole: node.variantRole,
        ...(node.tags ? { tags: [...node.tags] } : {}),
      });
    }
  };
  await walk(manifest.nodes, false);
  return layers;
}

/** 收集清单中所有叶子图层节点，用于判断单层源图并支持省略 targetLyid 的精准解析。 */
function collectLeafNodes(nodes: PsdDocNode[]): PsdDocLayerNode[] {
  const out: PsdDocLayerNode[] = [];
  const walk = (list: PsdDocNode[]): void => {
    for (const node of list) {
      if (node.kind === "group") walk(node.children);
      else out.push(node);
    }
  };
  walk(nodes);
  return out;
}

/** 构造图层全部非透明像素的二值掩码，供整层颗粒对齐使用。 */
function buildOpaqueAlphaMask(rgba: RgbaBuffer): Uint8Array {
  const total = rgba.width * rgba.height;
  const mask = new Uint8Array(total);
  const data = rgba.data;
  for (let i = 0; i < total; i++) {
    if (data[i * 4 + 3]! > 0) mask[i] = 255;
  }
  return mask;
}

/** 将画布坐标系下的矩形裁剪映射到目标图层局部二值掩码，避免空选区误提交。 */
function buildLocalRectMask(rgba: RgbaBuffer, layerLeft: number, layerTop: number, rect: CanvasRect): Uint8Array {
  const valid = assertRect(rect, "grainRect");
  const mask = new Uint8Array(rgba.width * rgba.height);
  const x0 = Math.max(0, valid.x - layerLeft);
  const y0 = Math.max(0, valid.y - layerTop);
  const x1 = Math.min(rgba.width, valid.x + valid.width - layerLeft);
  const y1 = Math.min(rgba.height, valid.y + valid.height - layerTop);
  let hits = 0;
  for (let y = y0; y < y1; y++) {
    const row = y * rgba.width;
    for (let x = x0; x < x1; x++) {
      if (rgba.data[(row + x) * 4 + 3]! <= 0) continue;
      mask[row + x] = 255;
      hits++;
    }
  }
  if (hits === 0) {
    throw new DecomposeServiceError("grainRect 与目标图层非透明像素无有效交集", 400);
  }
  return mask;
}

/**
 * 确定性 RSI 视觉自检：
 * 以 state.baselineRevId（默认 rev-0001，绿幕去底后自动切换为清洁透明基准）为参照，
 * 保持 head 与基准修订水平镜像奇偶位一致，输出 4 张审视工件及 joints-audit.png 1:1 独立部件审计图并持久化摘要。
 */
export async function verifyRsiAction(
  deps: QualityActionDeps,
  opts?: { resetBaseline?: boolean },
): Promise<StoredRsiWithAudit> {
  await deps.requireInitialized();
  const state = await deps.readState();
  const head = await deps.psdDoc.getHead();
  // 多造型或含背景 PSD 筛选目标造型后，允许显式重置基准修订，避免持续与全量未筛选原稿差分误报。
  const baseRevId = opts?.resetBaseline === true ? head.revId : state.baselineRevId ?? "rev-0001";
  if (opts?.resetBaseline === true) {
    state.baselineRevId = head.revId;
  }
  const baseRev = await deps.psdDoc.getRevision(baseRevId);
  const baseComposite = await deps.psdDoc.renderComposite(baseRevId);
  // 若当前修订相对基准修订经过水平镜像，基准底图须按相同奇偶位翻转后再做像素差分。
  const needFlip = Boolean(head.manifest.flippedHorizontal) !== Boolean(baseRev.manifest.flippedHorizontal);
  const original = needFlip ? flipRgbaHorizontal(baseComposite) : baseComposite;
  const layers = await collectDocLayers(deps.psdDoc, head.manifest, head.revId);

  const outDir = join(deps.rsiDir, head.revId);
  const report = await renderRsiArtifacts({ original, layers, outputDir: outDir });
  const auditReport = await auditStandaloneJointParts({ layers, canvas: head.manifest.canvas, outputDir: outDir });
  const l2dAudit = await runL2dLayerAudit(layers, head.manifest.canvas);
  let hasRearHairDiag = false;
  if (l2dAudit.rearHair && !l2dAudit.rearHair.passed) {
    const backL = layers.find((l) => l.lyid === l2dAudit.rearHair!.backHairLyid);
    const faceL = layers.find((l) => l.lyid === l2dAudit.rearHair!.faceBaseLyid);
    if (backL && faceL) {
      const diagPng = renderRearHairShiftDiagnostic(backL, faceL, head.manifest.canvas);
      await writeFileAtomic(join(outDir, "rear-hair-diag.png"), diagPng);
      hasRearHairDiag = true;
    }
  }
  const stored: StoredRsiWithAudit = {
    revId: head.revId,
    baselineRevId: baseRevId,
    passed: report.passed,
    issues: report.issues,
    metrics: report.metrics,
    jointsAudit: {
      passed: auditReport.passed,
      issues: auditReport.issues,
      partCount: auditReport.parts.length,
    },
    l2dAudit,
    ...(hasRearHairDiag ? { hasRearHairDiag: true } : {}),
  };
  state.latestRsi = stored;
  await deps.writeState(state);
  return stored;
}

/**
 * 拆图前原画质量预检编排：
 * 渲染当前 HEAD 合成图运行 runArtworkPreflight，持久化预检报告供前端与 Agent 决策。
 */
export async function runPreflightAction(
  deps: QualityActionDeps,
  opts?: ArtworkPreflightOptions,
): Promise<{ preflight: ArtworkPreflightReport; state: DecomposeStateView }> {
  const explicit = opts?.rigStrategy;
  if (explicit !== undefined && !isRigStrategyId(explicit)) {
    throw new DecomposeServiceError(`未知建模策略: ${String(explicit)}`, 400);
  }
  const rigStrategy = explicit !== undefined ? explicit : await deps.getRigStrategy?.();
  await deps.ensureDocInitialized();
  const composite = await deps.psdDoc.renderComposite();
  const preflight = wrapDomainError(() =>
    runArtworkPreflight(composite, {
      targetEngine: opts?.targetEngine ?? deps.engine,
      ...(rigStrategy ? { rigStrategy } : {}),
    }),
  );
  const state = await deps.readState();
  state.latestPreflight = preflight;
  await deps.writeState(state);
  const nextView = await deps.inspect();
  return { preflight, state: nextView };
}

/**
 * 色度键抠图与溢色净化编排：
 * 清洗绿幕/蓝幕/纯色底后通过 replace_layer_pixels 写回规范画布并保持像素坐标对齐；
 * 当清洗的是单层根底图时，自动将新修订设为 RSI 清洁基准并清理过期的 RSI/预检缓存。
 */
export async function extractChromaKeyAction(
  deps: QualityActionDeps,
  opts?: ExtractChromaKeyInput,
): Promise<{ result: ChromaKeySummary; revId: string; state: DecomposeStateView }> {
  await deps.ensureDocInitialized();
  const head = await deps.psdDoc.getHead();
  const leafNodes = collectLeafNodes(head.manifest.nodes);
  let target: PsdDocLayerNode;
  if (opts?.targetLyid !== undefined) {
    target = deps.requireLeafNode(head.manifest, opts.targetLyid, "抠图目标图层");
  } else if (leafNodes.length === 1) {
    target = deps.requireLeafNode(head.manifest, leafNodes[0]!.lyid, "抠图目标图层");
  } else if (leafNodes.length === 0) {
    throw new DecomposeServiceError("当前文档无有效像素图层，无法执行色度键抠图", 400);
  } else {
    throw new DecomposeServiceError("当前文档包含多个图层，请显式指定 targetLyid", 400);
  }

  const targetRgba = await deps.psdDoc.loadLayerRgba(target.lyid, head.revId);
  const isSingleLeafRoot = leafNodes.length === 1;
  const targetRect: CanvasRect = { x: target.left, y: target.top, width: target.width, height: target.height };
  let workRect = targetRect;
  let workRgba = targetRgba;
  // 单层根底图经 PsdDocStore 紧致裁剪后四周透明留白已剥离；须还原到全画布再做背景检测，
  // 防止已透明或二次抠图的角色轮廓被误判为纯色纸底而整层误抠。
  if (isSingleLeafRoot) {
    const canvasRect: CanvasRect = { x: 0, y: 0, width: head.manifest.canvas.width, height: head.manifest.canvas.height };
    workRect = unionRects(canvasRect, targetRect);
    const sameBox =
      workRect.x === targetRect.x &&
      workRect.y === targetRect.y &&
      workRect.width === targetRect.width &&
      workRect.height === targetRect.height;
    if (!sameBox) {
      workRgba = {
        width: workRect.width,
        height: workRect.height,
        data: new Uint8ClampedArray(workRect.width * workRect.height * 4),
      };
      blitRgbaInto(workRgba, targetRgba, targetRect.x - workRect.x, targetRect.y - workRect.y);
    }
  }

  const keyOpts: ChromaKeyOptions = {
    ...(opts?.keyRgb ? { keyRgb: opts.keyRgb } : {}),
    ...(opts?.mode ? { mode: opts.mode } : {}),
    ...(opts?.despillStrength !== undefined ? { despillStrength: opts.despillStrength } : {}),
    ...(opts?.bleedDepth !== undefined ? { bleedDepth: opts.bleedDepth } : {}),
    ...(opts?.padPx !== undefined ? { padPx: opts.padPx } : {}),
  };
  const extracted = wrapDomainError(() => extractChromaKey(workRgba, keyOpts));

  // 若 padPx 触发四周透明扩边，反扣中心偏移以确保裁剪回规范画布时角色像素零位移。
  const padX = Math.round((extracted.rgba.width - workRgba.width) / 2);
  const padY = Math.round((extracted.rgba.height - workRgba.height) / 2);
  const placeLeft = workRect.x - padX;
  const placeTop = workRect.y - padY;
  const summary = `chroma-key lyid=${target.lyid} (keyed=${extracted.keyedPixels}, despilled=${extracted.despilledPixels})`;
  const rev = await deps.psdDoc.applyOps(
    [{ op: "replace_layer_pixels", lyid: target.lyid, pixels: extracted.rgba, left: placeLeft, top: placeTop }],
    summary,
  );

  const state = await deps.readState();
  if (isSingleLeafRoot) {
    state.baselineRevId = rev.revId;
    state.latestPreflight = null;
  }
  state.latestRsi = null;
  await deps.writeState(state);

  const result: ChromaKeySummary = {
    targetLyid: target.lyid,
    keyRgb: extracted.keyRgb,
    keyedPixels: extracted.keyedPixels,
    despilledPixels: extracted.despilledPixels,
    remainingHaloPixels: extracted.remainingHaloPixels,
    baselineUpdated: isSingleLeafRoot,
  };
  const nextView = await deps.inspect();
  return { result, revId: rev.revId, state: nextView };
}

/**
 * 关节内嵌边缘羽化与手绘颗粒对齐编排：
 * 按需依次执行 featherSeamEdge 与 matchGrainAndTone，并以 replace_layer_pixels 原位提交保留原 lyid。
 */
export async function polishLayerSeamAction(
  deps: QualityActionDeps,
  opts: PolishLayerSeamInput,
): Promise<{ revId: string; state: DecomposeStateView }> {
  await deps.requireInitialized();
  const wantFeather = opts.edge !== undefined;
  const wantGrain =
    opts.matchGrain === true ||
    opts.matchGrainFromLyid !== undefined ||
    opts.grainMask !== undefined ||
    opts.grainRect !== undefined ||
    opts.toneStrength !== undefined ||
    opts.grainStrength !== undefined;
  if (!wantFeather && !wantGrain) {
    throw new DecomposeServiceError("seam-polish 至少需要指定 edge 羽化方向或颗粒对齐参数", 400);
  }
  if (opts.edge !== undefined && !SEAM_EDGES.has(opts.edge)) {
    throw new DecomposeServiceError(`不支持的接缝羽化方向: ${opts.edge}`, 400);
  }

  const head = await deps.psdDoc.getHead();
  const target = deps.requireLeafNode(head.manifest, opts.targetLyid, "精修目标图层");
  const targetRgba = await deps.psdDoc.loadLayerRgba(target.lyid, head.revId);
  let workingRgba = targetRgba;
  const tags: string[] = [];

  if (wantFeather && opts.edge) {
    const featherPx = opts.featherPx ?? DEFAULT_SEAM_FEATHER_PX;
    const fOpts = {
      edge: opts.edge,
      featherPx,
      ...(opts.stripDarkOutlinePx !== undefined ? { stripDarkOutlinePx: opts.stripDarkOutlinePx } : {}),
      ...(opts.referenceToneRgb ? { referenceToneRgb: opts.referenceToneRgb } : {}),
      ...(opts.bleedDepth !== undefined ? { bleedDepth: opts.bleedDepth } : {}),
    };
    workingRgba = wrapDomainError(() => featherSeamEdge(workingRgba, fOpts));
    tags.push(`feather=${opts.edge}:${featherPx}px`);
  }

  if (wantGrain) {
    let refRgba = targetRgba;
    if (opts.matchGrainFromLyid !== undefined) {
      const refNode = deps.requireLeafNode(head.manifest, opts.matchGrainFromLyid, "颗粒参考图层");
      refRgba = await deps.psdDoc.loadLayerRgba(refNode.lyid, head.revId);
    }
    const profile = wrapDomainError(() => measureTextureGrain(refRgba));
    const expectedLen = workingRgba.width * workingRgba.height;
    let mask: Uint8Array;
    if (opts.grainMask !== undefined) {
      if (opts.grainMask.length !== expectedLen) {
        throw new DecomposeServiceError(
          `grainMask 长度不匹配: 期望 ${expectedLen}, 实际 ${opts.grainMask.length}`,
          400,
        );
      }
      mask = opts.grainMask;
    } else if (opts.grainRect !== undefined) {
      mask = buildLocalRectMask(workingRgba, target.left, target.top, opts.grainRect);
    } else {
      mask = buildOpaqueAlphaMask(workingRgba);
    }
    const gOpts = {
      ...(opts.toneStrength !== undefined ? { toneStrength: opts.toneStrength } : {}),
      ...(opts.grainStrength !== undefined ? { grainStrength: opts.grainStrength } : {}),
      ...(opts.grainFeatherPx !== undefined ? { featherPx: opts.grainFeatherPx } : {}),
      ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
    };
    workingRgba = wrapDomainError(() => matchGrainAndTone(workingRgba, mask, profile, gOpts));
    const refTag = opts.matchGrainFromLyid !== undefined ? `ref=${opts.matchGrainFromLyid}` : "ref=self";
    tags.push(`grain(${refTag})`);
  }

  const summary = `seam-polish lyid=${target.lyid} (${tags.join(", ")})`;
  const rev = await deps.psdDoc.applyOps(
    [{ op: "replace_layer_pixels", lyid: target.lyid, pixels: workingRgba, left: target.left, top: target.top }],
    summary,
  );
  const nextView = await deps.inspect();
  return { revId: rev.revId, state: nextView };
}

/**
 * 4 面板极端姿态压测编排：
 * 加载当前修订全量图层（含隐藏表情变体与道具），输出 pose-stress.png 并持久化门禁结果。
 */
export async function runPoseStressRsiAction(
  deps: QualityActionDeps,
  opts?: RunPoseStressRsiInput,
): Promise<{ stressRsi: DecomposePoseStressSummary; state: DecomposeStateView }> {
  const maxSlit = opts?.maxSeamSlitPixels;
  if (maxSlit !== undefined && (!Number.isInteger(maxSlit) || maxSlit < 0)) {
    throw new DecomposeServiceError(`maxSeamSlitPixels 必须为非负整数（当前 ${maxSlit}）`, 400);
  }
  await deps.ensureDocInitialized();
  const head = await deps.psdDoc.getHead();
  const layers = await collectDocLayers(deps.psdDoc, head.manifest, head.revId);
  if (layers.length === 0) {
    throw new DecomposeServiceError("当前文档不包含任何有效图层，无法执行姿态压测", 400);
  }

  const state = await deps.readState();
  const outDir = join(deps.rsiDir, head.revId);
  const report = await renderPoseStressRsi({
    canvas: head.manifest.canvas,
    layers,
    outputDir: outDir,
    ...(maxSlit !== undefined ? { maxSeamSlitPixels: maxSlit } : {}),
    ...(state.plan?.motionBudget ? { motionBudget: state.plan.motionBudget } : {}),
  });
  const record: PoseStressStateRecord = {
    revId: head.revId,
    passed: report.passed,
    issues: [...report.issues],
    metrics: report.metrics,
  };
  state.latestPoseStress = record;
  await deps.writeState(state);

  const stressRsi = toPoseStressView(deps.sessionId, record);
  const nextView = await deps.inspect();
  return { stressRsi, state: nextView };
}

/** 为原位补底预先采样参考颗粒特征，便于在调用远端生图前快速校验参数合法性。 */
export async function resolveInpaintGrainProfile(params: {
  psdDoc: PsdDocStore;
  manifest: PsdDocManifest;
  targetRgba: RgbaBuffer;
  matchGrain?: boolean;
  grainRefLyid?: number;
  requireLeafNode(manifest: PsdDocManifest, lyid: number, label: string): PsdDocLayerNode;
}): Promise<GrainProfile | null> {
  if (!params.matchGrain) return null;
  let refRgba = params.targetRgba;
  if (params.grainRefLyid !== undefined) {
    const refNode = params.requireLeafNode(params.manifest, params.grainRefLyid, "颗粒参考图层");
    refRgba = await params.psdDoc.loadLayerRgba(refNode.lyid);
  }
  return wrapDomainError(() => measureTextureGrain(refRgba));
}

/** 对单张原位补底候选的遮罩区施加手绘颗粒与色温对齐，并同步刷新对比预览图。 */
export function applyInpaintGrainToCandidate(
  workRgba: RgbaBuffer,
  candLayer: RgbaBuffer,
  editMask: Uint8Array,
  profile: GrainProfile,
): { layer: RgbaBuffer; previewPng: Buffer } {
  const matched = wrapDomainError(() => matchGrainAndTone(candLayer, editMask, profile));
  const previewPng = renderStripComparison([
    { label: "原图层", rgba: workRgba },
    { label: "补底+颗粒对齐", rgba: matched },
  ]);
  return { layer: matched, previewPng };
}
