/**
 * 拆图画布纯几何与常量辅助函数（独立拆分以保持 decompose-stage.tsx <= 1000 行）。
 */
import type { CSSProperties } from "react";
import { decomposeLayerTrimmedImageUrl, type DecomposeLayerItem, type DecomposeRect, type MaskStroke } from "./decompose-api";
import { computeMaskStrokesBounds, type FlatDecomposeLayer } from "./decompose-controller-helpers";
import type { DecomposeMaskTool, DecomposeStageMode } from "./decompose-controller";
import type { CanvasBox } from "./layer-context-overlay";

export interface LiveRenderLayer {
  lyid: number;
  name: string;
  left: number;
  top: number;
  width: number;
  height: number;
  opacity: number;
  cssBlendMode: NonNullable<CSSProperties["mixBlendMode"]>;
  src: string;
}

const VALID_CSS_BLEND_MODES = new Set<NonNullable<CSSProperties["mixBlendMode"]>>([
  "normal",
  "multiply",
  "screen",
  "overlay",
  "darken",
  "lighten",
  "color-dodge",
  "color-burn",
  "hard-light",
  "soft-light",
  "difference",
  "exclusion",
  "hue",
  "saturation",
  "color",
  "luminosity",
]);

function mapPsdBlendToCss(mode: string): NonNullable<CSSProperties["mixBlendMode"]> {
  const normalized = mode.trim().toLowerCase().replace(/\s+/g, "-") as NonNullable<CSSProperties["mixBlendMode"]>;
  return VALID_CSS_BLEND_MODES.has(normalized) ? normalized : "normal";
}

/**
 * 按自底向上绘制顺序收集当前可见叶子图层（跳过隐藏节点及隐藏分组），
 * 级联父组不透明度并优先使用内容寻址 blobUrl，供画布实时合成渲染。
 */
export function collectVisibleRenderLayers(
  layers: DecomposeLayerItem[],
  sessionId: string,
  revId?: string | null,
): LiveRenderLayer[] {
  const out: LiveRenderLayer[] = [];
  const walk = (nodes: DecomposeLayerItem[], parentOpacity: number) => {
    for (const node of nodes) {
      if (node.hidden) continue;
      const effOpacity = Math.max(0, Math.min(1, parentOpacity * node.opacity));
      if (effOpacity <= 0) continue;
      if (node.kind === "group") {
        if (node.children?.length) walk(node.children, effOpacity);
        continue;
      }
      if (!node.width || !node.height || node.width <= 0 || node.height <= 0) continue;
      out.push({
        lyid: node.lyid,
        name: node.name,
        left: node.left ?? 0,
        top: node.top ?? 0,
        width: node.width,
        height: node.height,
        opacity: effOpacity,
        cssBlendMode: mapPsdBlendToCss(node.blendMode),
        src: node.blobUrl ?? decomposeLayerTrimmedImageUrl(sessionId, node.lyid, revId),
      });
    }
  };
  walk(layers, 1);
  return out;
}

/**
 * 按 Photoshop 图层面板自顶向下（前景在前、背景在后）展开节点树，
 * 与 psd-doc 底层数组顺序互逆，对齐 move_nodes Z 序下标及 Alt+[/]、Ctrl+[/] 键位。
 */
export function flattenLayersTopFirst(
  layers: DecomposeLayerItem[],
  depth = 0,
  parentLyid: number | null = null,
): FlatDecomposeLayer[] {
  const out: FlatDecomposeLayer[] = [];
  for (let i = layers.length - 1; i >= 0; i -= 1) {
    const item = layers[i]!;
    out.push({ item, depth, parentLyid });
    if (item.children?.length) {
      out.push(...flattenLayersTopFirst(item.children, depth + 1, item.lyid));
    }
  }
  return out;
}

export interface StageView {
  scale: number;
  x: number;
  y: number;
  auto: boolean;
}

export interface DraftStroke {
  tool: "rect" | "brush";
  maskTool: DecomposeMaskTool;
  points: number[];
  radius: number;
}

/** 按当前笔刷类工具区分草稿轨迹与光标圈颜色，避免橡皮擦/还原刷/选区笔视觉混淆。 */
export function getBrushToolVisual(tool: DecomposeMaskTool): { stroke: string; cursorStroke: string; cursorFill: string } {
  if (tool === "eraser") {
    return {
      stroke: "rgba(239, 68, 68, 0.55)",
      cursorStroke: "rgba(239, 68, 68, 0.95)",
      cursorFill: "rgba(239, 68, 68, 0.12)",
    };
  }
  if (tool === "restore") {
    return {
      stroke: "rgba(16, 185, 129, 0.55)",
      cursorStroke: "rgba(16, 185, 129, 0.95)",
      cursorFill: "rgba(16, 185, 129, 0.12)",
    };
  }
  return {
    stroke: "rgba(244, 63, 94, 0.50)",
    cursorStroke: "rgba(244, 63, 94, 0.95)",
    cursorFill: "rgba(244, 63, 94, 0.10)",
  };
}

/** 统一解析「提取新层」的选区几何：兼容多边形、矩形与画笔涂抹选区，避免画笔选区发送空几何。 */
export function resolveExtractSelectionGeometry(
  polygonPts: Array<[number, number]>,
  maskStrokes: MaskStroke[],
  canvas: { width: number; height: number } | null,
): { polygon?: Array<[number, number]>; regionRect?: DecomposeRect } {
  if (polygonPts.length >= 3) return { polygon: polygonPts };
  const bounds = computeMaskStrokesBounds(maskStrokes, canvas);
  if (bounds) return { regionRect: bounds };
  const firstRect = maskStrokes.find((s) => s.shape === "rect" && s.points.length >= 4)?.points;
  if (firstRect) {
    return { regionRect: { x: firstRect[0]!, y: firstRect[1]!, width: firstRect[2]!, height: firstRect[3]! } };
  }
  return {};
}

export type StageBackdrop = "checker" | "dark" | "white";

export const MODE_TABS: ReadonlyArray<[DecomposeStageMode, string]> = [
  ["composite", "合成还原"],
  ["diff", "原图差分"],
  ["checker", "棋盘格"],
  ["contact", "部件接触表"],
  ["layer", "单层检视"],
  ["pose-stress", "姿态压测"],
];

export const MASK_TOOLS: ReadonlyArray<[DecomposeMaskTool, string]> = [
  ["none", "抓手"],
  ["rect", "矩形选区"],
  ["brush", "画笔选区"],
];

export const BACKDROPS: ReadonlyArray<[StageBackdrop, string]> = [
  ["checker", "棋盘"],
  ["dark", "深色"],
  ["white", "白底"],
];

export const BRUSH_RADII = [12, 24, 48] as const;

/** 以鼠标指针为锚点缩放画布，保证缩放后指针下像素坐标不漂移。 */
export function zoomStageAt(view: StageView, next: number, ax: number, ay: number): StageView {
  const scale = Math.min(8, Math.max(0.05, next));
  const ratio = scale / view.scale;
  const nx = ax - (ax - view.x) * ratio;
  const ny = ay - (ay - view.y) * ratio;
  return { scale, x: nx, y: ny, auto: false };
}

/** 单点点击补充 0.01px 线段使 round linecap 渲染出完整圆形笔迹，避免单击擦除/涂抹不可见。 */
export function pointsToSvgPath(pts: number[]): string {
  if (pts.length < 2) return "";
  if (pts.length === 2) return `M ${pts[0]} ${pts[1]} L ${pts[0]! + 0.01} ${pts[1]}`;
  let d = `M ${pts[0]} ${pts[1]}`;
  for (let i = 2; i + 1 < pts.length; i += 2) {
    d += ` L ${pts[i]} ${pts[i + 1]}`;
  }
  return d;
}

export function normalizeRect(pts: number[]): [number, number, number, number] {
  const x0 = pts[0] ?? 0;
  const y0 = pts[1] ?? 0;
  const x1 = pts[2] ?? x0;
  const y1 = pts[3] ?? y0;
  const rx = Math.min(x0, x1);
  const ry = Math.min(y0, y1);
  const rw = Math.abs(x1 - x0);
  const rh = Math.abs(y1 - y0);
  return [rx, ry, rw, rh];
}

/** 计算单个图层或其子树的画布包围盒，确保悬停分组时也能在画布标出完整区域。 */
export function resolveLayerBounds(item: DecomposeLayerItem | null): CanvasBox | null {
  if (!item) return null;
  if (item.width && item.height) {
    return { x: item.left ?? 0, y: item.top ?? 0, w: item.width, h: item.height };
  }
  if (!item.children?.length) return null;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const child of item.children) {
    const box = resolveLayerBounds(child);
    if (!box) continue;
    minX = Math.min(minX, box.x);
    minY = Math.min(minY, box.y);
    maxX = Math.max(maxX, box.x + box.w);
    maxY = Math.max(maxY, box.y + box.h);
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}
