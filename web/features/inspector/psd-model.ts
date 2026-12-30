import type { Bounds, PsdLayer } from "../../../src/inspection/types";
import { num } from "./link";

export type Point = [number, number];
export interface Size { width: number; height: number }
export type Background = "checker" | "white" | "gray" | "black";

/** 素材检查的全部可分享状态；展开与搜索属于临时浏览，不进链接。 */
export interface PsdScene {
  selected: string | null;
  /** 临时显隐覆盖，键为图层 ID；只影响画面，不写 PSD。 */
  visibility: Record<string, boolean>;
  /** 单独显示某层或某组（Photoshop 的 Alt+点眼睛）。 */
  solo: string | null;
  /** null 表示适应窗口；数值为 CSS 像素 / 源像素，1 即 100%。 */
  zoom: number | null;
  center: Point;
  bg: Background;
  grid: boolean;
}

export const ZOOMS = [0.25, 0.5, 1, 2, 4, 8, 16, 32];
export const clampZoom = (z: number) => Math.max(1 / 64, Math.min(32, z));
export const flatten = (layers: PsdLayer[]): PsdLayer[] => layers.flatMap(l => [l, ...flatten(l.children)]);

export function defaultScene(width: number, height: number): PsdScene {
  return { selected: null, visibility: {}, solo: null, zoom: null, center: [width / 2, height / 2], bg: "checker", grid: true };
}

/** 从链接恢复时逐项校验，未知图层直接丢弃，而不是让整页报错。 */
export function restoreScene(raw: Partial<PsdScene>, width: number, height: number, layers: PsdLayer[]): PsdScene {
  const ids = new Set(flatten(layers).map(l => l.id));
  const base = defaultScene(width, height);
  const id = (v: unknown) => typeof v === "string" && ids.has(v) ? v : null;
  const visibility = Object.fromEntries(Object.entries(raw.visibility ?? {}).filter(([k, v]) => ids.has(k) && typeof v === "boolean"));
  const center = Array.isArray(raw.center) ? [num(raw.center[0], base.center[0]), num(raw.center[1], base.center[1])] as Point : base.center;
  return { selected: id(raw.selected), solo: id(raw.solo), visibility, center,
    zoom: raw.zoom === null || raw.zoom === undefined ? null : clampZoom(num(raw.zoom, 1)),
    bg: (["checker", "white", "gray", "black"] as const).includes(raw.bg as Background) ? raw.bg as Background : base.bg,
    grid: typeof raw.grid === "boolean" ? raw.grid : base.grid };
}

/** ID 是下标路径，祖先就是它的各级前缀。 */
export const ancestors = (id: string) => id.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"));
const related = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

/** 单独显示时：目标与祖先强制可见，目标的子层仍尊重各自显隐；其他层全部隐藏。 */
export function isVisible(layer: PsdLayer, scene: PsdScene): boolean {
  if (scene.solo) {
    if (!related(layer.id, scene.solo)) return false;
    if (layer.id === scene.solo || scene.solo.startsWith(`${layer.id}/`)) return true;
  }
  return scene.visibility[layer.id] ?? layer.visible;
}
export const isOverridden = (scene: PsdScene) => scene.solo !== null || Object.keys(scene.visibility).length > 0;

export function fit(bounds: Bounds, size: Size): { zoom: number; center: Point } {
  const z = Math.min(size.width / Math.max(bounds.width, 1), size.height / Math.max(bounds.height, 1));
  return { zoom: clampZoom(z * 0.94), center: [bounds.x + bounds.width / 2, bounds.y + bounds.height / 2] };
}
/** 把"适应窗口"展开成具体缩放，绘制与坐标换算只面对一种形式。 */
export function resolve(scene: PsdScene, image: Size, size: Size): { zoom: number; center: Point } {
  return scene.zoom === null ? fit({ x: 0, y: 0, ...image }, size) : { zoom: scene.zoom, center: scene.center };
}
export function toSource(p: Point, v: { zoom: number; center: Point }, size: Size): Point {
  return [(p[0] - size.width / 2) / v.zoom + v.center[0], (p[1] - size.height / 2) / v.zoom + v.center[1]];
}
export function toScreen(p: Point, v: { zoom: number; center: Point }, size: Size): Point {
  return [(p[0] - v.center[0]) * v.zoom + size.width / 2, (p[1] - v.center[1]) * v.zoom + size.height / 2];
}
/** 围绕指针缩放：缩放前后指针下的源像素保持不动。 */
export function zoomAt(p: Point, zoom: number, v: { zoom: number; center: Point }, size: Size) {
  const src = toSource(p, v, size), z = clampZoom(zoom);
  return { zoom: z, center: [src[0] - (p[0] - size.width / 2) / z, src[1] - (p[1] - size.height / 2) / z] as Point };
}

export interface TreeRow { layer: PsdLayer; depth: number }
/** 图层面板与 Photoshop 一致：上层在上。搜索时自动展开匹配项的祖先。 */
export function treeRows(layers: PsdLayer[], expanded: Set<string>, query: string): TreeRow[] {
  const q = query.trim().toLocaleLowerCase();
  const match = (l: PsdLayer): boolean => l.name.toLocaleLowerCase().includes(q) || l.children.some(match);
  const rows: TreeRow[] = [];
  const visit = (nodes: PsdLayer[], depth: number) => {
    for (const layer of [...nodes].reverse()) {
      if (q && !match(layer)) continue;
      rows.push({ layer, depth });
      if (q || expanded.has(layer.id)) visit(layer.children, depth + 1);
    }
  };
  visit(layers, 0);
  return rows;
}

export interface Plane { width: number; height: number; data: Uint8ClampedArray }
/** 点击命中：按真实 alpha 判断，顶到底列出所有重叠图层，便于检查拆层是否干净。 */
export function pixelHits(layers: PsdLayer[], scene: PsdScene, p: Point, planes: Map<string, Plane>): PsdLayer[] {
  const out: PsdLayer[] = [];
  const visit = (nodes: PsdLayer[]) => {
    for (const l of [...nodes].reverse()) {
      if (!isVisible(l, scene) || l.opacity <= 0) continue;
      if (l.kind === "group") { visit(l.children); continue; }
      const plane = planes.get(l.id);
      const x = Math.floor(p[0] - l.bounds.x), y = Math.floor(p[1] - l.bounds.y);
      if (plane && x >= 0 && y >= 0 && x < plane.width && y < plane.height && plane.data[(y * plane.width + x) * 4 + 3]! > 0) out.push(l);
    }
  };
  visit(layers);
  return out;
}
