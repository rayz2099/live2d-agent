/**
 * 分级 DAG 拆层流水线与 L2D 静态质检/针孔自愈服务编排辅助（从 service.ts 拆出以保持千行上限）。
 */
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { ImageConfig } from "../config";
import type { Logger } from "../log";
import { indexNodes, type PsdDocEditOp, type PsdDocLayerNode, type PsdDocStore } from "../psd-doc";
import type { DecomposeDiskCache } from "./dag-cache";
import {
  globalDecomposePipelineJobs,
  runTieredDagPipeline,
  type DagPipelineResult,
  type PipelineJobView,
  type RunDagPipelineInput,
} from "./dag-pipeline";
import {
  healEnclosedPinholes,
  renderRearHairShiftDiagnostic,
  runL2dLayerAudit,
  type L2dAuditReport,
} from "./l2d-audit";
import { writeFileAtomic } from "./rgba-utils";
import { DecomposeServiceError } from "./service-helpers";
import type { AcceleratorConfig, DecomposeAcceleratorPort } from "./types";

export interface PipelineServiceHost {
  sessionId: string;
  psdDoc: PsdDocStore;
  decomposeDir: string;
  rsiDir: string;
  diskCache?: DecomposeDiskCache;
  imageConfig?: ImageConfig;
  accelerators: Record<string, AcceleratorConfig>;
  acceleratorFactory: (cfg: AcceleratorConfig) => DecomposeAcceleratorPort;
  log?: Logger;
  initUnlocked(): Promise<unknown>;
  requireInitialized(): Promise<void>;
  runExclusive<T>(fn: () => Promise<T>): Promise<T>;
}

/** 启动异步分级 DAG 拆层流水线任务，立即返回可轮询的任务视图。 */
export async function startPipelineJobForService(
  host: PipelineServiceHost,
  input: RunDagPipelineInput,
): Promise<PipelineJobView> {
  await host.initUnlocked();
  const { job, signal } = globalDecomposePipelineJobs.create({
    sessionId: host.sessionId,
    tier: input.tier ?? "standard",
    backend: input.backend ?? "auto",
  });
  void runPipelineSyncForService(host, input, signal, (patch) => {
    globalDecomposePipelineJobs.update(job.jobId, patch);
  })
    .then((res) => {
      globalDecomposePipelineJobs.update(job.jobId, {
        status: "done",
        phase: "done",
        backendUsed: res.backendUsed,
        revId: res.revId,
        layerCount: res.layerCount,
        stageTimings: res.stageTimings,
        cacheHits: res.cacheHits,
        notes: res.notes,
        l2dAudit: res.l2dAudit,
      });
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      globalDecomposePipelineJobs.update(job.jobId, {
        status: signal.aborted ? "cancelled" : "error",
        phase: signal.aborted ? "cancelled" : "error",
        error: msg,
      });
    });
  return job;
}

/** 同步运行分级 DAG 流水线并原子提交单条 PSD 修订。 */
export function runPipelineSyncForService(
  host: PipelineServiceHost,
  input: RunDagPipelineInput,
  signal?: AbortSignal,
  onProgress?: (patch: Partial<PipelineJobView>) => void,
): Promise<DagPipelineResult> {
  return host.runExclusive(async () => {
    await host.initUnlocked();
    return runTieredDagPipeline(
      {
        sessionId: host.sessionId,
        psdDoc: host.psdDoc,
        decomposeDir: host.decomposeDir,
        cache: host.diskCache,
        imageConfig: host.imageConfig,
        accelerators: host.accelerators,
        acceleratorFactory: host.acceleratorFactory,
        log: host.log,
        onProgress,
      },
      input,
      signal,
    );
  });
}

/** 对当前 HEAD 运行 L2D 5 项防穿帮静态审计，并在存在后发空洞时输出青绿底 4 联移位诊断图。 */
export async function auditL2dForService(host: PipelineServiceHost): Promise<{
  revId: string;
  audit: L2dAuditReport;
  rearHairDiagPath?: string;
  rearHairDiagUrl?: string;
}> {
  await host.requireInitialized();
  const head = await host.psdDoc.getHead();
  const leaves = [...indexNodes(head.manifest.nodes).values()].filter((loc) => loc.node.kind === "layer");
  const layers = await Promise.all(
    leaves.map(async (loc) => {
      const n = loc.node as PsdDocLayerNode;
      const rgba = await host.psdDoc.loadLayerRgba(n.lyid, head.revId);
      return {
        lyid: n.lyid,
        name: n.name,
        left: n.left,
        top: n.top,
        rgba,
        hidden: n.hidden,
        variantRole: n.variantRole,
        clipping: n.clipping,
      };
    }),
  );
  const audit = await runL2dLayerAudit(layers, head.manifest.canvas);
  let rearHairDiagPath: string | undefined;
  let rearHairDiagUrl: string | undefined;
  if (audit.rearHair && !audit.rearHair.passed) {
    const backL = layers.find((l) => l.lyid === audit.rearHair!.backHairLyid);
    const faceL = layers.find((l) => l.lyid === audit.rearHair!.faceBaseLyid);
    if (backL && faceL) {
      const outDir = join(host.rsiDir, head.revId);
      await mkdir(outDir, { recursive: true });
      rearHairDiagPath = join(outDir, "rear-hair-diag.png");
      await writeFileAtomic(rearHairDiagPath, renderRearHairShiftDiagnostic(backL, faceL, head.manifest.canvas));
      rearHairDiagUrl = `/api/sessions/${host.sessionId}/decompose/rsi/${head.revId}/rear-hair-diag.png`;
    }
  }
  return { revId: head.revId, audit, ...(rearHairDiagPath ? { rearHairDiagPath, rearHairDiagUrl } : {}) };
}

/** 对指定或自动匹配的蒙版层执行 <=2% 封闭小针孔安全自愈；>2% 大撕裂拒绝修改。 */
export async function healMaskPinholesForService(
  host: PipelineServiceHost,
  lyids?: number[],
): Promise<{
  revId: string | null;
  results: Array<{ lyid: number; name: string; status: string; holeCount: number; holeRatio: number }>;
}> {
  return host.runExclusive(async () => {
    await host.requireInitialized();
    const head = await host.psdDoc.getHead();
    const leaves = [...indexNodes(head.manifest.nodes).values()]
      .filter((loc) => loc.node.kind === "layer")
      .map((loc) => loc.node as PsdDocLayerNode);
    const targets =
      lyids && lyids.length > 0
        ? leaves.filter((n) => lyids.includes(n.lyid))
        : leaves.filter((n) => /(?:sclera|eye_?white|mouth_?cavity)|眼白|巩膜|口腔内|嘴内/i.test(n.name));
    const ops: PsdDocEditOp[] = [];
    const results: Array<{ lyid: number; name: string; status: string; holeCount: number; holeRatio: number }> = [];
    for (const node of targets) {
      const rgba = await host.psdDoc.loadLayerRgba(node.lyid, head.revId);
      const healed = healEnclosedPinholes(rgba);
      results.push({
        lyid: node.lyid,
        name: node.name,
        status: healed.status,
        holeCount: healed.holeCount,
        holeRatio: healed.holeRatio,
      });
      if (healed.changed) {
        ops.push({ op: "replace_layer_pixels", lyid: node.lyid, pixels: healed.rgba, left: node.left, top: node.top });
      }
    }
    if (ops.length === 0) return { revId: null, results };
    const rev = await host.psdDoc.applyOps(ops, `heal_pinholes(${ops.length} layers)`);
    return { revId: rev.revId, results };
  });
}

export function requirePipelineJob(sessionId: string, jobId: string): PipelineJobView {
  const job = globalDecomposePipelineJobs.get(sessionId, jobId);
  if (!job) throw new DecomposeServiceError(`分级拆层任务不存在: ${jobId}`, 404);
  return job;
}

export function cancelPipelineJobStrict(sessionId: string, jobId: string): PipelineJobView {
  const job = globalDecomposePipelineJobs.cancel(sessionId, jobId);
  if (!job) throw new DecomposeServiceError(`分级拆层任务不存在: ${jobId}`, 404);
  return job;
}
