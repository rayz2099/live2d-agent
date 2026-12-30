/**
 * 智能补图（smartInpaintOp）与批量切层（batchSplitOp）编排：
 * - smartInpaintOp 统一收口本地纹理延拓与生成式原位补底，消除 2 轮候选采纳摩擦，并在显式 generative 缺省配置时明确报错；
 * - batchSplitOp 逐项切分并内部追踪最新剩余图层 lyid，杜绝连续切层引用过期 lyid 的错误。
 */
import type { PsdDocEditOp, PsdDocLayerNode, PsdDocManifest, PsdDocStore } from "../psd-doc";
import { convertBbox1000ToCanvasRect } from "./accel-jobs";
import { localBleedLayerOp, type BleedOpsDeps } from "./service-bleed-ops";
import { applyBatchOp, inpaintLayerOp, type GenOpsDeps } from "./service-gen-ops";
import {
  assertRect,
  buildByteMask,
  clampRect,
  DecomposeServiceError,
  strokesBounds,
  validateStrokes,
  type DecomposeStateView,
} from "./service-helpers";
import type { CanvasRect, CleanupMaskStroke } from "./types";

export type SmartInpaintMode = "auto" | "texture" | "generative";

export interface SmartInpaintInput {
  targetLyid: number;
  regionRect?: CanvasRect;
  bbox1000?: [number, number, number, number];
  polygon?: Array<[number, number]>;
  maskStrokes?: CleanupMaskStroke[];
  occluderLyids?: number[];
  mode?: SmartInpaintMode;
  prompt?: string;
  featherPx?: number;
  matchGrain?: boolean;
}

export interface SmartInpaintResult {
  revId: string;
  strategyUsed: "texture" | "generative";
  holeAreaPx: number;
  filledPixels: number;
  state: DecomposeStateView;
}

export interface BatchSplitItemInput {
  name: string;
  polygon?: Array<[number, number]>;
  regionRect?: CanvasRect;
  bbox1000?: [number, number, number, number];
  overlapPx?: number;
  autoSmartInpaint?: boolean;
}

export interface BatchSplitInput {
  sourceLyid: number;
  items: BatchSplitItemInput[];
  remainderName?: string;
}

export interface BatchSplitResult {
  revId: string;
  createdLayers: Array<{ lyid: number; name: string }>;
  remainderLyid: number | null;
  inpaintedCount: number;
  state: DecomposeStateView;
}

export interface SmartOpsDeps {
  psdDoc: PsdDocStore;
  hasImageProvider(): boolean;
  requireLeafNode(manifest: PsdDocManifest, lyid: number, label: string): PsdDocLayerNode;
  inspect(): Promise<DecomposeStateView>;
  bleedDeps(): BleedOpsDeps;
  genDeps(): GenOpsDeps;
  runExclusive<T>(fn: () => Promise<T>): Promise<T>;
}

const GENERATIVE_AUTO_THRESHOLD_PX = 6000;

function collectLeafLyids(nodes: PsdDocManifest["nodes"], out = new Set<number>()): Set<number> {
  for (const node of nodes) {
    if (node.kind === "layer") out.add(node.lyid);
    else collectLeafLyids(node.children, out);
  }
  return out;
}

function rectToPolygon(rect: CanvasRect): Array<[number, number]> {
  return [
    [rect.x, rect.y],
    [rect.x + rect.width, rect.y],
    [rect.x + rect.width, rect.y + rect.height],
    [rect.x, rect.y + rect.height],
  ];
}

function estimateHoleAreaPx(
  cw: number,
  ch: number,
  rect: CanvasRect | null,
  polygon: Array<[number, number]> | undefined,
  strokes: CleanupMaskStroke[],
): number {
  if (rect) return Math.max(0, rect.width * rect.height);
  if (polygon && polygon.length >= 3) {
    let area2 = 0;
    for (let i = 0; i < polygon.length; i++) {
      const a = polygon[i]!;
      const b = polygon[(i + 1) % polygon.length]!;
      area2 += a[0] * b[1] - b[0] * a[1];
    }
    return Math.round(Math.abs(area2) * 0.5);
  }
  if (strokes.length > 0) {
    const rawBounds = strokesBounds(strokes);
    if (!rawBounds) return 0;
    const workRect = clampRect(rawBounds, cw, ch);
    const m = buildByteMask({ workRect, strokes });
    let count = 0;
    for (let i = 0; i < m.length; i++) {
      if (m[i] === 255) count++;
    }
    return count;
  }
  return 0;
}

/** 统一智能补图入口：根据缺口面积与生图配置显式选择纹理合成或生成式补底并一步落盘。 */
export async function smartInpaintOp(
  deps: SmartOpsDeps,
  input: SmartInpaintInput,
  signal?: AbortSignal,
): Promise<SmartInpaintResult> {
  const mode: SmartInpaintMode = input.mode ?? "auto";
  if (mode !== "auto" && mode !== "texture" && mode !== "generative") {
    throw new DecomposeServiceError(`不支持的 smartInpaint mode: ${String(mode)}`, 400);
  }
  if (input.regionRect && input.bbox1000) {
    throw new DecomposeServiceError("regionRect 与 bbox1000 互斥，请仅传入其中之一", 400);
  }

  const head = await deps.psdDoc.getHead();
  const cw = head.manifest.canvas.width;
  const ch = head.manifest.canvas.height;
  const target = deps.requireLeafNode(head.manifest, input.targetLyid, "智能补图目标图层");
  const strokes = validateStrokes(input.maskStrokes);
  const reqRect = input.bbox1000
    ? convertBbox1000ToCanvasRect(input.bbox1000, cw, ch)
    : input.regionRect
      ? clampRect(assertRect(input.regionRect, "regionRect"), cw, ch)
      : null;
  const hasPoly = Boolean(input.polygon && input.polygon.length >= 3);
  const hasOcc = Boolean(input.occluderLyids && input.occluderLyids.length > 0);
  if (!reqRect && !hasPoly && strokes.length === 0 && !hasOcc) {
    throw new DecomposeServiceError("smartInpaint 至少需要 regionRect、bbox1000、polygon、maskStrokes 或 occluderLyids 之一", 400);
  }

  const holeAreaPx = estimateHoleAreaPx(cw, ch, reqRect, input.polygon, strokes);
  const canGen = deps.hasImageProvider();
  if (mode === "generative" && !canGen) {
    throw new DecomposeServiceError("当前服务未配置 image 生图模型，无法执行 generative 智能补图", 400);
  }
  if (mode === "auto" && holeAreaPx > GENERATIVE_AUTO_THRESHOLD_PX && !canGen) {
    throw new DecomposeServiceError(
      `缺口面积 ${holeAreaPx}px 超过离线纹理延拓阈值 (${GENERATIVE_AUTO_THRESHOLD_PX}px)，且当前未配置生图模型；拒绝降级为大面积模糊涂抹，请先配置生图模型或缩小选区`,
      400,
    );
  }
  const strategy: "texture" | "generative" =
    mode === "texture"
      ? "texture"
      : mode === "generative"
        ? "generative"
        : holeAreaPx > GENERATIVE_AUTO_THRESHOLD_PX
          ? "generative"
          : "texture";

  if (strategy === "texture") {
    const res = await deps.runExclusive(() =>
      localBleedLayerOp(deps.bleedDeps(), {
        targetLyid: target.lyid,
        occluderLyids: input.occluderLyids,
        fillRect: reqRect ?? undefined,
        fillPolygon: input.polygon,
        maskStrokes: strokes.length > 0 ? strokes : undefined,
        expandPx: 32,
        edgeFeatherPx: input.featherPx ?? 4,
        overwriteOpaque: false,
        fillHoles: true,
      }),
    );
    return {
      revId: res.revId,
      strategyUsed: "texture",
      holeAreaPx,
      filledPixels: res.filledPixels,
      state: res.state,
    };
  }

  const occNames = (input.occluderLyids ?? []).map((id) => {
    try {
      return deps.requireLeafNode(head.manifest, id, "遮挡参考层").name;
    } catch {
      return `#${id}`;
    }
  });
  const autoPrompt =
    input.prompt?.trim() ||
    `自然无缝补全图层「${target.name}」${occNames.length > 0 ? `被「${occNames.join("、")}」遮挡的` : "选区内缺失的"}原画纹理、笔触与阴影过渡，严禁保留前景残留色彩或添加无关物体。`;

  const batchRes = await inpaintLayerOp(
    deps.genDeps(),
    {
      targetLyid: target.lyid,
      prompt: autoPrompt,
      occluderLyids: input.occluderLyids,
      roiRect: reqRect ?? undefined,
      polygon: input.polygon,
      maskStrokes: strokes.length > 0 ? strokes : undefined,
      candidateCount: 1,
      featherPx: input.featherPx ?? 8,
      matchGrain: input.matchGrain ?? true,
    },
    signal,
  );
  const applied = await applyBatchOp(deps.genDeps(), {
    batchId: batchRes.batch.batchId,
    candidateIndex: 0,
  });
  return {
    revId: applied.revId,
    strategyUsed: "generative",
    holeAreaPx,
    filledPixels: holeAreaPx,
    state: applied.state,
  };
}

/** 批量多边形/矩形切层并自动追踪最新剩余图层 lyid，可选同时对切口执行纹理补底。 */
export async function batchSplitOp(
  deps: SmartOpsDeps,
  input: BatchSplitInput,
): Promise<BatchSplitResult> {
  if (!Array.isArray(input.items) || input.items.length === 0) {
    throw new DecomposeServiceError("batchSplit 需要至少 1 个 items 切分项", 400);
  }
  return deps.runExclusive(async () => {
    let head = await deps.psdDoc.getHead();
    const cw = head.manifest.canvas.width;
    const ch = head.manifest.canvas.height;
    let currentRemainderLyid = deps.requireLeafNode(head.manifest, input.sourceLyid, "批量切分源图层").lyid;
    const createdLayers: Array<{ lyid: number; name: string }> = [];
    let inpaintedCount = 0;
    let lastRevId = head.revId;

    for (let idx = 0; idx < input.items.length; idx++) {
      const item = input.items[idx]!;
      const partName = item.name.trim();
      if (!partName) throw new DecomposeServiceError(`items[${idx}].name 不能为空`, 400);
      if (item.regionRect && item.bbox1000) {
        throw new DecomposeServiceError(`items[${idx}] 中 regionRect 与 bbox1000 互斥`, 400);
      }
      const poly = item.polygon && item.polygon.length >= 3
        ? item.polygon
        : item.bbox1000
          ? rectToPolygon(convertBbox1000ToCanvasRect(item.bbox1000, cw, ch))
          : item.regionRect
            ? rectToPolygon(clampRect(assertRect(item.regionRect, `items[${idx}].regionRect`), cw, ch))
            : null;
      if (!poly) {
        throw new DecomposeServiceError(`items[${idx}] 需要 polygon(>=3点)、regionRect 或 bbox1000`, 400);
      }

      const prevLeaves = collectLeafLyids(head.manifest.nodes);
      const isLast = idx === input.items.length - 1;
      const remName = isLast && input.remainderName?.trim()
        ? input.remainderName.trim()
        : deps.requireLeafNode(head.manifest, currentRemainderLyid, "剩余源图层").name;
      const op: PsdDocEditOp = {
        op: "split_polygon",
        lyid: currentRemainderLyid,
        polygon: poly,
        partName,
        remainderName: remName,
        overlapPx: Math.max(0, Math.round(item.overlapPx ?? 2)),
      };
      const applied = await deps.psdDoc.applyOps([op], `batch-split: ${partName}`);
      lastRevId = applied.revId;
      head = await deps.psdDoc.getHead();

      const nextLeaves = collectLeafLyids(head.manifest.nodes);
      const added: number[] = [];
      for (const lid of nextLeaves) {
        if (!prevLeaves.has(lid)) added.push(lid);
      }
      added.sort((a, b) => a - b);

      // split_polygon 按顺序创建「切出层」与「剩余层」（若剩余层非空）。
      let partLyid: number | null = null;
      let nextRemainder: number | null = null;
      const findByName = (nm: string): number | null => {
        for (const lid of added) {
          try {
            if (deps.requireLeafNode(head.manifest, lid, "新层").name === nm) return lid;
          } catch {
            // 忽略非叶节点
          }
        }
        return null;
      };
      if (added.length >= 2) {
        partLyid = findByName(partName) ?? added[0]!;
        nextRemainder = added.find((lid) => lid !== partLyid) ?? null;
      } else if (added.length === 1) {
        partLyid = added[0]!;
        nextRemainder = nextLeaves.has(currentRemainderLyid) ? currentRemainderLyid : null;
      } else if (nextLeaves.has(currentRemainderLyid)) {
        nextRemainder = currentRemainderLyid;
      }

      if (partLyid !== null) {
        createdLayers.push({ lyid: partLyid, name: partName });
      }
      if (item.autoSmartInpaint && nextRemainder !== null && partLyid !== null) {
        const bleed = await localBleedLayerOp(deps.bleedDeps(), {
          targetLyid: nextRemainder,
          occluderLyids: [partLyid],
          fillPolygon: poly,
          edgeFeatherPx: 4,
          overwriteOpaque: false,
          fillHoles: true,
        });
        lastRevId = bleed.revId;
        head = await deps.psdDoc.getHead();
        inpaintedCount++;
      }

      if (nextRemainder !== null) {
        currentRemainderLyid = nextRemainder;
      } else if (idx < input.items.length - 1) {
        throw new DecomposeServiceError(`切出「${partName}」后剩余源图层已为空，无法继续后续 ${input.items.length - 1 - idx} 项`, 400);
      }
    }

    const finalLeaves = collectLeafLyids(head.manifest.nodes);
    return {
      revId: lastRevId,
      createdLayers,
      remainderLyid: finalLeaves.has(currentRemainderLyid) ? currentRemainderLyid : null,
      inpaintedCount,
      state: await deps.inspect(),
    };
  });
}
