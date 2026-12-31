import { mkdir, rm } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import { SessionImageStore } from "../attachments/image-store";
import type { ImageConfig } from "../config";
import type { RgbaImage } from "../inpaint/image";
import { probeImageProviderHealth, type ImageProviderHealthStatus } from "../inpaint/openai-images";
import type { PixelRect } from "../inpaint/raster-ops";
import type { Logger } from "../log";
import {
  decodePngRgba,
  indexNodes,
  PsdDocStore,
  type MaterializeResult,
  type PsdDocDiffSummary,
  type PsdDocEditOp,
  type PsdDocLayerNode,
  type PsdDocManifest,
  type PsdDocNode,
} from "../psd-doc";
import {
  createDecomposeInpaintAdapter,
  dilateByteMask,
  featherByteMask,
  type DecomposeInpaintAdapter,
} from "./inpaint-adapter";
import { peelMaterial } from "./material-peel";
import { computeLocalBleedFill } from "./local-bleed-inpaint";
import { rasterizeGeometryMask } from "./layer-cleanup";
import { convertBbox1000ToCanvasRect, globalDecomposeAccelJobs } from "./accel-jobs";
import { DecomposeDiskCache } from "./dag-cache";
import { globalDecomposePipelineJobs, type DagPipelineResult, type PipelineJobView, type RunDagPipelineInput } from "./dag-pipeline";
import {
  auditL2dForService,
  cancelPipelineJobStrict,
  healMaskPinholesForService,
  requirePipelineJob,
  runPipelineSyncForService,
  startPipelineJobForService,
  type PipelineServiceHost,
} from "./dag-service-ops";
import { checkDecomposeSandboxHealth, runDecomposeScript, type SandboxCheckOptions } from "./script-sandbox";
import type { L2dAuditReport } from "./l2d-audit";
import {
  defringeLayerEdgeOp,
  eraseLayerRegionOp,
  expandBoundsWithMaskStrokes,
  inspectLayerArtifactsOp,
  resolveCleanupArtifactPath,
  restoreLayerSourceOp,
} from "./service-cleanup-ops";
import {
  clonePatchLayerOp,
  inspectLayerVisionOp,
  resolveVisionArtifactPath,
} from "./service-pixel-ops";
import {
  reassignLayerMaskOp,
  regenerateSingleLayerOp,
  runAcceleratorEnhanced,
} from "./service-accel-ops";
import {
  checkAcceleratorHealth,
  createDecomposeAccelerator,
  type AcceleratorHealthStatus,
} from "./mcp-accelerator";
import type { ArtworkPreflightOptions, ArtworkPreflightReport } from "./preflight";
import { rgbaBufferToPng, toRgbaImage, writeFileAtomic } from "./rgba-utils";
import { renderStripComparison } from "./rsi";
import {
  assertRect,
  blitRgbaInto,
  buildByteMask,
  clampRect,
  countLeafNodes,
  DecomposeServiceError,
  findMaskBounds,
  LyidAllocator,
  newBatchId,
  sliceMask,
  sliceRgba,
  strokesBounds,
  toLayerItem,
  unionRects,
  validateDecomposePlan,
  validateStrokes,
  type ApplyBatchInput,
  type DecomposeBatch,
  type DecomposePoseStressSummary,
  type DecomposeRevisionItem,
  type DecomposeServiceOptions,
  type DecomposeStateView,
  type GenerateVariantInput,
  type InpaintLayerInput,
  type PeelPartInput,
  type PersistedState,
  type RunAcceleratorInput,
  type StoredBatch,
  type StoredCandidate,
  type StoredRsi,
} from "./service-helpers";
import {
  applyInpaintGrainToCandidate,
  detectFlatSingleLayerAsset,
  extractChromaKeyAction,
  polishLayerSeamAction,
  prepareUploadedDecomposeSource,
  resolveInpaintGrainProfile,
  resolveSourceAssetForEngine,
  runPoseStressRsiAction,
  runPreflightAction,
  toPoseStressView,
  toRsiView,
  verifyRsiAction,
  type ChromaKeySummary,
  type DecomposeRsiSummaryWithAudit,
  type ExtractChromaKeyInput,
  type JointsAuditSummary,
  type PolishLayerSeamInput,
  type QualityActionDeps,
  type RunPoseStressRsiInput,
} from "./service-quality";
import type {
  AcceleratorConfig,
  AcceleratorJobView,
  AcceleratorPostProcessMetrics,
  CanvasRect,
  CleanupEditResult,
  ClonePatchLayerInput,
  DecomposeAcceleratorPort,
  DecomposePlan,
  DefringeLayerEdgeInput,
  EraseLayerRegionInput,
  InspectArtifactsInput,
  InspectArtifactsResult,
  InspectLayerVisionInput,
  InspectLayerVisionResult,
  LayerOrderMove,
  LocalBleedLayerInput,
  PeelOptions,
  ReassignMaskInput,
  RegenerateLayerInput,
  RestoreSourceRegionInput,
  RgbaBuffer,
  RunDecomposeScriptInput,
  RunDecomposeScriptResult,
  SandboxDependencyStatus,
} from "./types";

export { DecomposeServiceError, type AcceleratorHealthStatus };
export type {
  ApplyBatchInput,
  DecomposeBatch,
  DecomposeBatchCandidate,
  DecomposeLayerItem,
  DecomposePoseStressSummary,
  DecomposeRevisionItem,
  DecomposeServiceOptions,
  DecomposeStateFile,
  DecomposeStateView,
  GenerateVariantInput,
  InpaintLayerInput,
  PeelPartInput,
  PoseStressStateRecord,
  RunAcceleratorInput,
} from "./service-helpers";
export type {
  ChromaKeySummary,
  DecomposeRsiSummaryWithAudit as DecomposeRsiSummary,
  ExtractChromaKeyInput,
  JointsAuditSummary,
  PolishLayerSeamInput,
  RunPoseStressRsiInput,
} from "./service-quality";

const REV_ID_RE = /^rev-\d{4,}$/;
const BATCH_ID_RE = /^batch-[a-z0-9]+-[a-f0-9]+$/;
const BATCH_FILE_RE = /^cand-\d+-(part|base|full|preview)\.png$/;
const RSI_ARTIFACTS = new Set([
  "composite.png",
  "diff.png",
  "checker.png",
  "contact.png",
  "pose-stress.png",
  "joints-audit.png",
  "rear-hair-diag.png",
]);

function assertOptionalBoundedInt(val: number | undefined, min: number, max: number, label: string): number | undefined {
  if (val === undefined) return undefined;
  if (!Number.isInteger(val) || val < min || val > max) {
    throw new DecomposeServiceError(`${label} 必须为 ${min}..${max} 的整数（当前 ${String(val)}）`, 400);
  }
  return val;
}

import { localBleedLayerOp } from "./service-bleed-ops";
import {
  batchSplitOp,
  smartInpaintOp,
  type BatchSplitInput,
  type BatchSplitResult,
  type SmartInpaintInput,
  type SmartInpaintResult,
} from "./smart-ops";
import {
  applyBatchOp, batchInpaintLayersOp, generateVariantOp, inpaintLayerOp, peelPartOp,
  type BatchInpaintItemResult, type BatchInpaintLayersInput, type BatchInpaintLayersResult, type GenOpsDeps,
} from "./service-gen-ops";
export type { BatchInpaintItemResult, BatchInpaintLayersInput, BatchInpaintLayersResult };

/**
 * 引擎无关的拆图与编辑态 PSD 编排服务（每会话独立）：
 * 串联 PsdDocStore、SessionImageStore、生图剥离/原位补底/变体候选批次、
 * 可选 MCP 加速器与确定性 RSI 视觉门禁，供 HTTP 路由和双引擎 Agent 共享。
 */
export class DecomposeService {
  readonly sessionId: string;
  readonly sessionDir: string;
  readonly engine: "live2d" | "spine" | "spine-editor";
  readonly psdDoc: PsdDocStore;
  readonly images: SessionImageStore;
  readonly decomposeDir: string;
  readonly statePath: string;
  readonly batchesDir: string;
  readonly rsiDir: string;
  readonly exportsDir: string;

  private readonly imageConfig?: ImageConfig;
  private readonly imageProviderSource?: string;
  private readonly providerBaseUrl?: string;
  private readonly getRigStrategy?: DecomposeServiceOptions["getRigStrategy"];
  private readonly log?: Logger;
  private readonly accelerators: Record<string, AcceleratorConfig>;
  private readonly acceleratorFactory: (cfg: AcceleratorConfig) => DecomposeAcceleratorPort;
  private readonly dataDir?: string;
  private readonly diskCache?: DecomposeDiskCache;
  private adapter?: DecomposeInpaintAdapter;
  private lock: Promise<void> = Promise.resolve();

  constructor(opts: DecomposeServiceOptions & { cacheDir?: string; dataDir?: string }) {
    this.sessionId = opts.sessionId;
    this.sessionDir = resolve(opts.sessionDir);
    this.dataDir = opts.dataDir;
    this.engine = opts.engine;
    this.getRigStrategy = opts.getRigStrategy;
    this.psdDoc = new PsdDocStore(this.sessionDir, {
      ...(opts.onPsdDocChanged ? { onHeadChanged: opts.onPsdDocChanged } : {}),
    });
    this.images = new SessionImageStore(this.sessionDir);
    this.decomposeDir = join(this.sessionDir, "decompose");
    this.statePath = join(this.decomposeDir, "state.json");
    this.batchesDir = join(this.decomposeDir, "batches");
    this.rsiDir = join(this.decomposeDir, "rsi");
    this.exportsDir = join(this.decomposeDir, "exports");
    this.adapter = opts.inpaintAdapter;
    this.imageConfig = opts.imageConfig;
    this.imageProviderSource = opts.imageProviderSource;
    this.providerBaseUrl = opts.providerBaseUrl;
    this.log = opts.log;
    this.accelerators = { ...(opts.accelerators ?? {}) };
    this.acceleratorFactory = opts.acceleratorFactory ?? createDecomposeAccelerator;
    this.diskCache = opts.cacheDir ? new DecomposeDiskCache(opts.cacheDir) : undefined;
  }

  private describeImageProvider(): { api: string; model: string; source: string } | null {
    if (this.imageConfig) {
      return { api: this.imageConfig.api, model: this.imageConfig.model, source: this.imageProviderSource ?? "system" };
    }
    if (this.adapter) {
      return { api: this.adapter.provider.id, model: this.adapter.provider.defaultModel, source: this.imageProviderSource ?? "adapter" };
    }
    return null;
  }

  /** 轻量探测当前会话生图网关连通性（脱敏，绝不暴露密钥与请求头）。 */
  async checkImageProviderHealth(timeoutMs = 5_000): Promise<ImageProviderHealthStatus | null> {
    if (!this.imageConfig) return null;
    return probeImageProviderHealth(this.imageConfig, this.providerBaseUrl, timeoutMs);
  }

  /** 串行化状态与文档变更，防止并发写入导致 state.json 或 head.json 竞态覆盖。 */
  private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.lock.then(fn, fn);
    this.lock = next.then(() => undefined, () => undefined);
    return next;
  }

  /** 按需获取生图适配器；未配置生图网关时显式报错，绝不隐式降级。 */
  private requireInpaintAdapter(): DecomposeInpaintAdapter {
    if (this.adapter) return this.adapter;
    if (!this.imageConfig) {
      throw new DecomposeServiceError("当前服务未配置 image 生图模型，无法执行 AI 拆图或补底", 400);
    }
    const noopLog = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } } as unknown as Logger;
    this.adapter = createDecomposeInpaintAdapter(this.imageConfig, this.log ?? noopLog);
    return this.adapter;
  }

  private async readState(): Promise<PersistedState> {
    const file = Bun.file(this.statePath);
    if (!(await file.exists())) return { version: 1, plan: null, batches: [], latestRsi: null };
    const parsed = JSON.parse(await file.text()) as PersistedState;
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.batches)) {
      throw new DecomposeServiceError("decompose/state.json 格式损坏", 500);
    }
    return parsed;
  }

  private async writeState(state: PersistedState): Promise<void> {
    await mkdir(this.decomposeDir, { recursive: true });
    const json = JSON.stringify(state, null, 2);
    await writeFileAtomic(this.statePath, json);
  }

  private async recordBatch(stored: StoredBatch): Promise<{ batch: DecomposeBatch; state: DecomposeStateView }> {
    const state = await this.runExclusive(async () => {
      const latest = await this.readState();
      latest.batches.unshift(stored);
      await this.writeState(latest);
      return this.inspect();
    });
    return { batch: this.toBatchView(stored), state };
  }

  private toBatchView(batch: StoredBatch): DecomposeBatch {
    const base = `/api/sessions/${this.sessionId}/decompose/batches/${batch.batchId}`;
    return {
      batchId: batch.batchId,
      kind: batch.kind,
      ...(batch.targetLyid !== undefined ? { targetLyid: batch.targetLyid } : {}),
      name: batch.name,
      ...(batch.groupName ? { groupName: batch.groupName } : {}),
      ...(batch.variantRole ? { variantRole: batch.variantRole } : {}),
      prompt: batch.prompt,
      createdAt: batch.createdAt,
      ...(batch.appliedIndex !== undefined ? { appliedIndex: batch.appliedIndex } : {}),
      candidates: batch.candidates.map((c) => ({
        index: c.index,
        previewUrl: `${base}/${c.previewFile}`,
        ...(c.partFile ? { partUrl: `${base}/${c.partFile}` } : {}),
        ...(c.baseFile ? { baseUrl: `${base}/${c.baseFile}` } : {}),
        ...(c.metrics ? { metrics: c.metrics } : {}),
      })),
    };
  }

  /** 按引擎约定定位会话源资产（Live2D input.psd / Spine spine/source.psd / 平面图 original.png）。 */
  async resolveSourceAsset(): Promise<{ kind: "psd" | "png"; path: string } | null> {
    return resolveSourceAssetForEngine(this.sessionDir, this.decomposeDir, this.engine);
  }

  private async requireInitialized(): Promise<void> {
    if (!(await this.psdDoc.exists())) {
      throw new DecomposeServiceError("编辑态 PSD 文档尚未初始化，请先执行初始化", 400);
    }
  }

  private requireLeafNode(manifest: PsdDocManifest, lyid: number, label: string): PsdDocLayerNode {
    const loc = indexNodes(manifest.nodes).get(lyid);
    if (!loc) throw new DecomposeServiceError(`${label}不存在: lyid=${lyid}`, 404);
    if (loc.node.kind !== "layer") throw new DecomposeServiceError(`${label}不能为分组节点: lyid=${lyid}`, 400);
    if (loc.node.width < 1 || loc.node.height < 1 || !loc.node.blobHash) {
      throw new DecomposeServiceError(`${label}无有效像素: lyid=${lyid}`, 400);
    }
    return loc.node;
  }

  private async resolveRefDataUrl(imageId?: string, crop?: CanvasRect): Promise<string | undefined> {
    if (!imageId) return undefined;
    const validCrop = crop ? assertRect(crop, "referenceCrop") : undefined;
    return this.images.extractCropDataUrl(imageId, validCrop);
  }

  /** 读取当前拆图与编辑态 PSD 完整只读视图；传入 revId 时只读查看指定历史修订且不改动 HEAD。 */
  async inspect(revId?: string): Promise<DecomposeStateView> {
    const state = await this.readState();
    const initialized = await this.psdDoc.exists();
    const accNames = Object.keys(this.accelerators).sort();
    const batches = state.batches.map((b) => this.toBatchView(b));
    const latestRsi = state.latestRsi ? toRsiView(this.sessionId, state.latestRsi) : null;
    const latestPreflight = state.latestPreflight ?? null;
    const latestPoseStress = state.latestPoseStress ? toPoseStressView(this.sessionId, state.latestPoseStress) : null;

    if (!initialized) {
      const src = await this.resolveSourceAsset();
      const isFlat = src ? await detectFlatSingleLayerAsset(this.sessionDir, this.decomposeDir, this.engine) : false;
      return {
        sessionId: this.sessionId,
        engine: this.engine,
        initialized: false,
        canvas: null,
        revId: null,
        headRevId: null,
        revisions: [],
        layers: [],
        isFlatSingleLayer: isFlat,
        hasSourceAsset: src !== null,
        plan: state.plan,
        batches,
        latestRsi,
        latestPreflight,
        latestPoseStress,
        accelerators: accNames,
        imageProvider: this.describeImageProvider(),
        activeAccelJob: globalDecomposeAccelJobs.getActiveForSession(this.sessionId),
        activePipelineJob: globalDecomposePipelineJobs.getActiveForSession(this.sessionId),
      };
    }

    const head = await this.psdDoc.getHead();
    const target = revId && revId !== head.revId ? await this.psdDoc.getRevision(revId) : head;
    const allRevs = await this.psdDoc.listRevisions();
    const revisions: DecomposeRevisionItem[] = allRevs.map((r) => ({
      revId: r.revId,
      parentRevId: r.parentRevId,
      createdAt: r.createdAt,
      summary: r.summary,
    }));
    return {
      sessionId: this.sessionId,
      engine: this.engine,
      initialized: true,
      canvas: target.manifest.canvas,
      revId: target.revId,
      headRevId: head.revId,
      revisions,
      layers: target.manifest.nodes.map((node) => toLayerItem(node, this.sessionId)),
      isFlatSingleLayer: countLeafNodes(target.manifest.nodes) <= 1,
      hasSourceAsset: true,
      plan: state.plan,
      batches,
      latestRsi,
      latestPreflight,
      latestPoseStress,
      accelerators: accNames,
      imageProvider: this.describeImageProvider(),
      activeAccelJob: globalDecomposeAccelJobs.getActiveForSession(this.sessionId),
      activePipelineJob: globalDecomposePipelineJobs.getActiveForSession(this.sessionId),
    };
  }

  /** 懒初始化编辑态 PSD 文档并执行首轮基线 RSI 视觉自检，重复调用幂等。 */
  async init(): Promise<DecomposeStateView> {
    return this.runExclusive(async () => {
      await this.initUnlocked();
      return this.inspect();
    });
  }

  /** 接收用户上传的原画或 PSD 直接初始化拆图文档；先完成解码校验再清理旧状态。 */
  async initFromUpload(
    fileBytes: Uint8Array,
    fileName: string,
    opts?: { replace?: boolean },
  ): Promise<DecomposeStateView> {
    return this.runExclusive(async () => {
      const already = await this.psdDoc.exists();
      if (already && !opts?.replace) {
        throw new DecomposeServiceError("编辑态 PSD 文档已初始化，无法重复覆盖", 409);
      }
      const src = await prepareUploadedDecomposeSource({
        sessionDir: this.sessionDir,
        decomposeDir: this.decomposeDir,
        fileBytes,
        fileName,
      });
      if (already && opts?.replace) {
        await rm(join(this.sessionDir, "psd-doc"), { recursive: true, force: true });
        await rm(this.batchesDir, { recursive: true, force: true });
        await rm(this.rsiDir, { recursive: true, force: true });
        await rm(this.statePath, { force: true });
      }
      if (src.kind === "psd") await this.psdDoc.initFromPsd(src.path);
      else await this.psdDoc.initFromPng(src.path, src.stem);
      await this.verifyRsiUnlocked();
      return this.inspect();
    });
  }

  private async initUnlocked(): Promise<void> {
    if (!(await this.psdDoc.exists())) {
      const src = await this.resolveSourceAsset();
      if (!src) throw new DecomposeServiceError("当前会话未找到可拆图源素材（PSD 或单图 PNG）", 404);
      if (src.kind === "psd") await this.psdDoc.initFromPsd(src.path);
      else await this.psdDoc.initFromPng(src.path);
    }
    const state = await this.readState();
    if (!state.latestRsi) await this.verifyRsiUnlocked();
  }

  /** 校验并持久化角色拆图规划，驱动后续部件拆层顺序与遮挡依赖追踪。 */
  async setPlan(plan: DecomposePlan): Promise<DecomposeStateView> {
    const valid = validateDecomposePlan(plan);
    return this.runExclusive(async () => {
      const state = await this.readState();
      state.plan = valid;
      await this.writeState(state);
      return this.inspect();
    });
  }

  /** 在当前 HEAD 上原子应用一组 PsdDocEditOp 算子并提交新不可变修订。 */
  async applyPsdOps(ops: PsdDocEditOp[], summary: string): Promise<{ revId: string; state: DecomposeStateView }> {
    if (!Array.isArray(ops) || ops.length === 0) throw new DecomposeServiceError("ops 必须是非空算子数组", 400);
    const cleanSummary = summary.trim();
    if (!cleanSummary) throw new DecomposeServiceError("summary 不能为空", 400);
    return this.runExclusive(async () => {
      await this.requireInitialized();
      const rev = await this.psdDoc.applyOps(ops, cleanSummary);
      return { revId: rev.revId, state: await this.inspect() };
    });
  }

  /** 无损切换 HEAD 至任意历史修订，实现零破坏回滚。 */
  async checkout(revId: string): Promise<{ revId: string; state: DecomposeStateView }> {
    return this.runExclusive(async () => {
      await this.requireInitialized();
      const rev = await this.psdDoc.checkout(revId);
      return { revId: rev.revId, state: await this.inspect() };
    });
  }

  /** 比对任意两次修订间的结构与像素差异。 */
  async diff(fromRevId: string, toRevId: string): Promise<PsdDocDiffSummary> {
    await this.requireInitialized();
    return this.psdDoc.diffRevisions(fromRevId, toRevId);
  }

  private genDeps(): GenOpsDeps {
    return {
      psdDoc: this.psdDoc,
      batchesDir: this.batchesDir,
      requireInpaintAdapter: () => this.requireInpaintAdapter(),
      requireInitialized: () => this.requireInitialized(),
      requireLeafNode: (m, l, lbl) => this.requireLeafNode(m, l, lbl),
      readState: () => this.readState(),
      writeState: (s) => this.writeState(s),
      recordBatch: (b) => this.recordBatch(b),
      resolveRefDataUrl: (id, c) => this.resolveRefDataUrl(id, c),
      resolveBatchFilePath: (b, f) => this.resolveBatchFilePath(b, f),
      inspect: () => this.inspect(),
      runExclusive: (fn) => this.runExclusive(fn),
    };
  }

  /** 材质级剥离前景部件并产出可逆 part/base 候选批次，仅在 applyBatch 时改动 PSD。 */
  async peelPart(input: PeelPartInput, signal?: AbortSignal): Promise<{ batch: DecomposeBatch; state: DecomposeStateView }> {
    return peelPartOp(this.genDeps(), input, signal);
  }

  /** 对目标图层被遮挡区域执行原位补底并产出候选批次。 */
  async inpaintLayer(input: InpaintLayerInput, signal?: AbortSignal): Promise<{ batch: DecomposeBatch; state: DecomposeStateView }> {
    return inpaintLayerOp(this.genDeps(), input, signal);
  }

  /** 生成透明底变体或道具附件候选，采纳时默认作为隐藏变体层入库。 */
  async generateVariant(
    input: GenerateVariantInput,
    signal?: AbortSignal,
  ): Promise<{ batch: DecomposeBatch; state: DecomposeStateView }> {
    return generateVariantOp(this.genDeps(), input, signal);
  }

  async checkAcceleratorsHealth(timeoutMs?: number): Promise<AcceleratorHealthStatus[]> {
    const names = Object.keys(this.accelerators).sort();
    const probes = names.map((name) => checkAcceleratorHealth(this.accelerators[name]!, timeoutMs));
    return Promise.all(probes);
  }

  /** 提交异步外部 MCP 拆图任务，立即返回 job 供前端轮询与取消，避免长推理阻塞 HTTP。 */
  async startAcceleratorJob(input: RunAcceleratorInput): Promise<AcceleratorJobView> {
    const accName = input.acceleratorName.trim();
    if (!accName || !this.accelerators[accName]) {
      const avail = Object.keys(this.accelerators);
      const hint = avail.length > 0 ? `当前已配置: ${avail.join(", ")}` : "当前未配置任何加速器";
      throw new DecomposeServiceError(`未找到拆图加速器 "${accName}"（${hint}）`, 400);
    }
    const { job, signal } = globalDecomposeAccelJobs.create({
      sessionId: this.sessionId,
      acceleratorName: accName,
      engine: input.engine ?? this.accelerators[accName]?.engine,
      targetLyid: input.targetLyid,
    });
    void this.runAccelerator({
      ...input,
      signal,
      onProgress: (p) => {
        const nextStatus = p.status === "queued" ? "queued" : p.status === "cancelled" ? "cancelled" : "running";
        globalDecomposeAccelJobs.update(job.jobId, {
          status: nextStatus,
          phase: p.phase,
          queuePosition: p.queuePosition,
          remoteJobId: p.remoteJobId,
        });
      },
    })
      .then((res) => {
        globalDecomposeAccelJobs.update(job.jobId, { status: "done", phase: "done", revId: res.revId });
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (signal.aborted) {
          globalDecomposeAccelJobs.update(job.jobId, { status: "cancelled", phase: "cancelled", error: msg });
        } else {
          globalDecomposeAccelJobs.update(job.jobId, { status: "error", phase: "error", error: msg });
        }
      });
    return job;
  }

  getAcceleratorJob(jobId: string): AcceleratorJobView {
    const job = globalDecomposeAccelJobs.get(this.sessionId, jobId);
    if (!job) throw new DecomposeServiceError(`异步拆图任务不存在: ${jobId}`, 404);
    return job;
  }

  cancelAcceleratorJob(jobId: string): AcceleratorJobView {
    const job = globalDecomposeAccelJobs.cancel(this.sessionId, jobId);
    if (!job) throw new DecomposeServiceError(`异步拆图任务不存在: ${jobId}`, 404);
    return job;
  }

  private pipelineHost(): PipelineServiceHost {
    return {
      sessionId: this.sessionId,
      psdDoc: this.psdDoc,
      decomposeDir: this.decomposeDir,
      rsiDir: this.rsiDir,
      diskCache: this.diskCache,
      imageConfig: this.imageConfig,
      accelerators: this.accelerators,
      acceleratorFactory: this.acceleratorFactory,
      log: this.log,
      initUnlocked: () => this.initUnlocked(),
      requireInitialized: () => this.requireInitialized(),
      runExclusive: (fn) => this.runExclusive(fn),
    };
  }

  /** 启动异步分级 DAG 拆层流水线任务，立即返回可轮询的任务快照。 */
  startPipelineJob(input: RunDagPipelineInput): Promise<PipelineJobView> {
    return startPipelineJobForService(this.pipelineHost(), input);
  }

  /** 同步执行分级 DAG 拆层流水线并原子写入单条 PSD 修订。 */
  runPipelineSync(
    input: RunDagPipelineInput,
    signal?: AbortSignal,
    onProgress?: (patch: Partial<PipelineJobView>) => void,
  ): Promise<DagPipelineResult> {
    return runPipelineSyncForService(this.pipelineHost(), input, signal, onProgress);
  }

  getPipelineJob(jobId: string): PipelineJobView {
    return requirePipelineJob(this.sessionId, jobId);
  }

  cancelPipelineJob(jobId: string): PipelineJobView {
    return cancelPipelineJobStrict(this.sessionId, jobId);
  }

  /** 运行 L2D 5 项防穿帮静态审计（双影重叠 / 后发覆盖 / 蒙版针孔），必要时落盘移位诊断联图。 */
  auditL2d(): Promise<{
    revId: string;
    audit: L2dAuditReport;
    rearHairDiagPath?: string;
    rearHairDiagUrl?: string;
  }> {
    return auditL2dForService(this.pipelineHost());
  }

  /** 对指定蒙版层（或全部眼白/口腔层）执行 <=2% 封闭小针孔安全自愈；>2% 撕裂拒修。 */
  healMaskPinholes(lyids?: number[]): Promise<{
    revId: string | null;
    results: Array<{ lyid: number; name: string; status: string; holeCount: number; holeRatio: number }>;
  }> {
    return healMaskPinholesForService(this.pipelineHost(), lyids);
  }

  /** 调用已配置的外部 MCP 拆图加速器并配准导入新修订；支持 ROI、原画回填、纯遮罩、原 Alpha 与自动层序。 */
  async runAccelerator(input: RunAcceleratorInput): Promise<{
    revId: string;
    state: DecomposeStateView;
    postProcessMetrics: AcceleratorPostProcessMetrics;
    orderMoves: LayerOrderMove[];
    roi?: CanvasRect;
  }> {
    const accName = input.acceleratorName.trim();
    if (!accName) throw new DecomposeServiceError("acceleratorName 不能为空", 400);
    const accCfg = this.accelerators[accName];
    if (!accCfg) {
      const avail = Object.keys(this.accelerators);
      const hint = avail.length > 0 ? `当前已配置: ${avail.join(", ")}` : "当前未配置任何加速器";
      throw new DecomposeServiceError(`未找到拆图加速器 "${accName}"（${hint}）`, 400);
    }

    return this.runExclusive(async () => {
      await this.initUnlocked();
      const port = this.acceleratorFactory(accCfg);
      const res = await runAcceleratorEnhanced({
        psdDoc: this.psdDoc,
        decomposeDir: this.decomposeDir,
        port,
        defaultEngine: accCfg.engine,
        input,
      });
      return {
        revId: res.revId,
        state: await this.inspect(),
        postProcessMetrics: res.postProcessMetrics,
        orderMoves: res.orderMoves,
        ...(res.roi ? { roi: res.roi } : {}),
      };
    });
  }

  /** 离线确定性遮挡补底：基于 EDT 从干净源像素向遮挡区延拓并多尺度平滑，原位保留 lyid。 */
  async localBleedLayer(input: LocalBleedLayerInput): Promise<{ revId: string; filledPixels: number; state: DecomposeStateView }> {
    return this.runExclusive(async () => {
      await this.requireInitialized();
      return localBleedLayerOp(
        {
          psdDoc: this.psdDoc,
          requireLeafNode: (m, l, lbl) => this.requireLeafNode(m, l, lbl),
          inspect: () => this.inspect(),
        },
        input,
      );
    });
  }

  /** 单层污点与边缘色晕巡检：输出编号孤岛摘要与棋盘格高倍放大审视图。 */
  async inspectArtifacts(input: InspectArtifactsInput): Promise<InspectArtifactsResult> {
    await this.requireInitialized();
    return inspectLayerArtifactsOp(this.sessionId, this.psdDoc, this.decomposeDir, input);
  }

  /** 智能橡皮擦：支持一键清微尘、按岛 ID 删除、几何选区/笔迹羽化擦除与魔棒擦除。 */
  async eraseRegion(input: EraseLayerRegionInput): Promise<CleanupEditResult & { state: DecomposeStateView }> {
    return this.runExclusive(async () => {
      await this.requireInitialized();
      const res = await eraseLayerRegionOp(this.psdDoc, input);
      return { ...res, state: await this.inspect() };
    });
  }

  /** 历史画笔原画还原：从无损 original.png 按选区刷回误擦像素。 */
  async restoreSource(input: RestoreSourceRegionInput): Promise<CleanupEditResult & { state: DecomposeStateView }> {
    return this.runExclusive(async () => {
      await this.requireInitialized();
      const res = await restoreLayerSourceOp(this.psdDoc, this.decomposeDir, input);
      return { ...res, state: await this.inspect() };
    });
  }

  /** 边缘去色晕与收边：消除白边/灰边/串色溢边并执行 Color Bleed 防黑边。 */
  async defringeEdge(input: DefringeLayerEdgeInput): Promise<CleanupEditResult & { state: DecomposeStateView }> {
    return this.runExclusive(async () => {
      await this.requireInitialized();
      const res = await defringeLayerEdgeOp(this.psdDoc, input);
      return { ...res, state: await this.inspect() };
    });
  }

  /** 校验并解析清理审视图或高清视检图 PNG 绝对路径，防目录穿越。 */
  resolveCleanupPreviewPath(file: string): string {
    if (file.startsWith("vision-")) return resolveVisionArtifactPath(this.decomposeDir, file);
    return resolveCleanupArtifactPath(this.decomposeDir, file);
  }

  /** 单层高清带网格视觉自检（rgba/alpha/overlap/composite_diff）。 */
  async inspectLayer(input: InspectLayerVisionInput): Promise<InspectLayerVisionResult> {
    await this.requireInitialized();
    return inspectLayerVisionOp(this.sessionId, this.psdDoc, this.decomposeDir, input);
  }

  /** 同层/跨层干净纹理仿射克隆补底（保留原 lyid，可选填补封闭内孔）。 */
  async clonePatchLayer(input: ClonePatchLayerInput): Promise<{
    changed: boolean;
    revId: string;
    patchedPixels: number;
    holesFilled: number;
    toneShift: [number, number, number];
    state: DecomposeStateView;
  }> {
    return this.runExclusive(async () => {
      await this.requireInitialized();
      const res = await clonePatchLayerOp(this.psdDoc, input);
      return { ...res, state: await this.inspect() };
    });
  }

  /** P0 多层遮罩归属修正：支持 transfer / subtract / deduplicate。 */
  async reassignMask(input: ReassignMaskInput): Promise<{
    revId: string;
    affectedPixels: number;
    deletedLyids: number[];
    state: DecomposeStateView;
  }> {
    return this.runExclusive(async () => {
      await this.requireInitialized();
      const res = await reassignLayerMaskOp(this.psdDoc, this.decomposeDir, input);
      return { ...res, state: await this.inspect() };
    });
  }

  /** P1 单层局部重拆：按包围盒外扩局部推理并原位替换目标图层，不重推整张角色。 */
  async regenerateLayer(
    input: RegenerateLayerInput,
    signal?: AbortSignal,
  ): Promise<{ revId: string; matchedLayerName: string; matchedIou: number; state: DecomposeStateView }> {
    const accCfg = this.accelerators[input.acceleratorName.trim()];
    if (!accCfg) {
      const avail = Object.keys(this.accelerators);
      const hint = avail.length > 0 ? `当前已配置: ${avail.join(", ")}` : "当前未配置任何加速器";
      throw new DecomposeServiceError(`未找到拆图加速器 "${input.acceleratorName}"（${hint}）`, 400);
    }
    return this.runExclusive(async () => {
      await this.requireInitialized();
      const port = this.acceleratorFactory(accCfg);
      const res = await regenerateSingleLayerOp({
        psdDoc: this.psdDoc,
        decomposeDir: this.decomposeDir,
        port,
        defaultEngine: accCfg.engine,
        input,
        signal,
      });
      return { ...res, state: await this.inspect() };
    });
  }

  /** 统一智能补图：按缺口大小与生图配置选择纹理合成或生成式补底并一步落盘。 */
  async smartInpaint(input: SmartInpaintInput, signal?: AbortSignal): Promise<SmartInpaintResult> {
    await this.requireInitialized();
    return smartInpaintOp(
      {
        psdDoc: this.psdDoc,
        hasImageProvider: () => Boolean(this.adapter || this.imageConfig),
        requireLeafNode: (m, l, lbl) => this.requireLeafNode(m, l, lbl),
        inspect: () => this.inspect(),
        bleedDeps: () => ({
          psdDoc: this.psdDoc,
          requireLeafNode: (m, l, lbl) => this.requireLeafNode(m, l, lbl),
          inspect: () => this.inspect(),
        }),
        genDeps: () => this.genDeps(),
        runExclusive: (fn) => this.runExclusive(fn),
      },
      input,
      signal,
    );
  }

  /** 批量多边形/矩形切层并内部追踪最新剩余图层 lyid，可选自动纹理补底。 */
  async batchSplit(input: BatchSplitInput): Promise<BatchSplitResult> {
    await this.requireInitialized();
    return batchSplitOp(
      {
        psdDoc: this.psdDoc,
        hasImageProvider: () => Boolean(this.adapter || this.imageConfig),
        requireLeafNode: (m, l, lbl) => this.requireLeafNode(m, l, lbl),
        inspect: () => this.inspect(),
        bleedDeps: () => ({
          psdDoc: this.psdDoc,
          requireLeafNode: (m, l, lbl) => this.requireLeafNode(m, l, lbl),
          inspect: () => this.inspect(),
        }),
        genDeps: () => this.genDeps(),
        runExclusive: (fn) => this.runExclusive(fn),
      },
      input,
    );
  }

  /** 将选定候选原子提交进 PsdDocStore（peel 替换底图+叠加前景，inpaint 保留 lyid 原位替换，variant 隐藏新增）。 */
  async applyBatch(input: ApplyBatchInput): Promise<{ revId: string; state: DecomposeStateView }> {
    return applyBatchOp(this.genDeps(), input);
  }

  /** 组装质量门禁编排依赖包，将预检/抠图/接缝精修/姿态压测委托至 service-quality.ts。 */
  private qualityDeps(): QualityActionDeps {
    return {
      sessionId: this.sessionId,
      engine: this.engine,
      getRigStrategy: this.getRigStrategy,
      psdDoc: this.psdDoc,
      rsiDir: this.rsiDir,
      readState: () => this.readState(),
      writeState: (st) => this.writeState(st),
      inspect: () => this.inspect(),
      ensureDocInitialized: async () => {
        if (!(await this.psdDoc.exists())) await this.initUnlocked();
      },
      requireInitialized: () => this.requireInitialized(),
      requireLeafNode: (m, id, lbl) => this.requireLeafNode(m, id, lbl),
    };
  }

  /** 对当前原画执行拆图前质量预检门禁，识别绿幕、边距、对称性、肢体分离度与手绘颗粒。 */

  async runPreflight(opts?: ArtworkPreflightOptions): Promise<{ preflight: ArtworkPreflightReport; state: DecomposeStateView }> {
    return this.runExclusive(() => runPreflightAction(this.qualityDeps(), opts));
  }

  /** 执行边界连通色度键抠图与溢色净化，单层源图清洗后自动推进 RSI 清洁基准。 */
  async extractChromaKey(
    opts?: ExtractChromaKeyInput,
  ): Promise<{ result: ChromaKeySummary; revId: string; state: DecomposeStateView }> {
    return this.runExclusive(() => extractChromaKeyAction(this.qualityDeps(), opts));
  }

  /** 对指定图层施加关节内嵌边缘羽化与/或手绘颗粒色温对齐，原位提交保留 lyid。 */
  async polishLayerSeam(opts: PolishLayerSeamInput): Promise<{ revId: string; state: DecomposeStateView }> {
    return this.runExclusive(() => polishLayerSeamAction(this.qualityDeps(), opts));
  }

  /** 探测 OS 沙箱运行时与 Python CV 环境（严格只读、无静默回退）。 */
  getSandboxHealth(opts?: SandboxCheckOptions): SandboxDependencyStatus {
    return checkDecomposeSandboxHealth(opts);
  }

  /** 在现成 OS 沙箱中执行 TS 或 Python 拆图脚本，显式 commit 时原子追加单条修订。 */
  runScript(input: RunDecomposeScriptInput, signal?: AbortSignal, sandboxOpts?: SandboxCheckOptions): Promise<RunDecomposeScriptResult> {
    const host = { sessionId: this.sessionId, sessionDir: this.sessionDir, decomposeDir: this.decomposeDir, dataDir: this.dataDir, psdDoc: this.psdDoc, requireInitialized: () => this.requireInitialized(), runExclusive: <T>(fn: () => Promise<T>) => this.runExclusive(fn), sandboxOpts };
    return runDecomposeScript(host, input, signal);
  }

  /** 对全量图层（含隐藏变体与道具）运行 4 面板极端姿态压测并落盘 pose-stress.png。 */
  async runPoseStressRsi(
    opts?: RunPoseStressRsiInput,
  ): Promise<{ stressRsi: DecomposePoseStressSummary; state: DecomposeStateView }> {
    return this.runExclusive(() => runPoseStressRsiAction(this.qualityDeps(), opts));
  }

  /** 并发批量生成式补底：最多 6 项并行调用生图网关，默认按乐观锁原子提交单条修订。 */
  batchInpaintLayers(input: BatchInpaintLayersInput, signal?: AbortSignal): Promise<BatchInpaintLayersResult> {
    return batchInpaintLayersOp(this.genDeps(), input, signal);
  }

  /** 对当前 HEAD 运行确定性 RSI 视觉自检，生成 4 张审视工件及 joints-audit.png 并持久化最新门禁摘要。 */
  async verifyRsi(opts?: { resetBaseline?: boolean }): Promise<{ rsi: DecomposeRsiSummaryWithAudit; state: DecomposeStateView }> {
    return this.runExclusive(async () => {
      const stored = await this.verifyRsiUnlocked(opts);
      const rsi = toRsiView(this.sessionId, stored);
      return { rsi, state: await this.inspect() };
    });
  }

  private verifyRsiUnlocked(opts?: { resetBaseline?: boolean }): Promise<StoredRsi> {
    return verifyRsiAction(this.qualityDeps(), opts);
  }

  /** 将当前 HEAD 物化为标准 8-bit RGBA 分层 PSD 文件。 */
  async exportPsd(outPath?: string): Promise<MaterializeResult & { revId: string }> {
    await this.requireInitialized();
    const head = await this.psdDoc.getHead();
    const targetPath = outPath ?? join(this.exportsDir, `${head.revId}.psd`);
    const res = await this.psdDoc.materializePsd(targetPath, head.revId);
    return { ...res, revId: head.revId };
  }

  /** 读取单层紧致裁剪或全画布对齐的直通 Alpha PNG；支持按 revId 读取历史修订。 */
  async readLayerPng(lyid: number, fullCanvas = false, revId?: string): Promise<Buffer> {
    await this.requireInitialized();
    const rev = revId ? await this.psdDoc.getRevision(revId) : await this.psdDoc.getHead();
    const node = this.requireLeafNode(rev.manifest, lyid, "预览图层");
    const rgba = await this.psdDoc.loadLayerRgba(node.lyid, rev.revId);
    if (!fullCanvas) return rgbaBufferToPng(rgba);
    const cw = rev.manifest.canvas.width;
    const ch = rev.manifest.canvas.height;
    const full: RgbaBuffer = { width: cw, height: ch, data: new Uint8ClampedArray(cw * ch * 4) };
    blitRgbaInto(full, rgba, node.left, node.top);
    return rgbaBufferToPng(full);
  }

  /** 校验并解析 RSI 审视 PNG 绝对路径，拦截非法修订号与目录穿越。 */
  resolveRsiArtifactPath(revId: string, artifact: string): string {
    if (!REV_ID_RE.test(revId)) throw new DecomposeServiceError(`非法修订号: ${revId}`, 400);
    if (!RSI_ARTIFACTS.has(artifact)) throw new DecomposeServiceError(`不支持的 RSI 工件名: ${artifact}`, 400);
    const resolved = resolve(this.rsiDir, revId, artifact);
    if (!resolved.startsWith(`${resolve(this.rsiDir)}${sep}`)) throw new DecomposeServiceError("非法 RSI 工件路径", 403);
    return resolved;
  }

  /** 校验并解析候选批次 PNG 绝对路径，按白名单文件名防路径穿越。 */
  resolveBatchFilePath(batchId: string, file: string): string {
    if (!BATCH_ID_RE.test(batchId)) throw new DecomposeServiceError(`非法批次 ID: ${batchId}`, 400);
    if (basename(file) !== file || !BATCH_FILE_RE.test(file)) {
      throw new DecomposeServiceError(`非法批次文件名: ${file}`, 400);
    }
    const resolved = resolve(this.batchesDir, batchId, file);
    if (!resolved.startsWith(`${resolve(this.batchesDir)}${sep}`)) {
      throw new DecomposeServiceError("非法批次文件路径", 403);
    }
    return resolved;
  }
}
