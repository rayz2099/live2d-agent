import type { InspectBridge, InspectView, RuntimeSnapshot } from "../../src/inspection/types";
import type { PlayerUI } from "./common";

export type Point = [number, number];

export interface OverlayHandle {
  setSnapshot(next: RuntimeSnapshot): void;
  update(next: InspectView): void;
  /** 立即同步重绘覆盖层并导出画布，避免关键帧截图时等待异步 RAF 漏掉最新姿态或覆盖层。 */
  flushForCapture(): HTMLCanvasElement | null;
  destroy(): void;
}

type ProjectedItem =
  | { id: string; points: Point[]; triangles: number[] }
  | { id: string; bone: [Point, Point] };

/** 覆盖层复用渲染器的实际 MVP 矩阵，网格线才能与画面严格重合。 */
export function projectPoint(
  m: ArrayLike<number>,
  x: number,
  y: number,
  width: number,
  height: number,
): Point {
  const m0 = m[0] ?? 0, m1 = m[1] ?? 0, m3 = m[3] ?? 0;
  const m4 = m[4] ?? 0, m5 = m[5] ?? 0, m7 = m[7] ?? 0;
  const m12 = m[12] ?? 0, m13 = m[13] ?? 0, m15 = m[15] ?? 1;
  const w = m3 * x + m7 * y + m15;
  const px = ((m0 * x + m4 * y + m12) / w + 1) * width / 2;
  const py = (1 - (m1 * x + m5 * y + m13) / w) * height / 2;
  return [px, py];
}

/** 按三角形命中，透明包围盒不算点中网格。 */
export function inTriangle(p: Point, a: Point, b: Point, c: Point): boolean {
  const cross = (u: Point, v: Point, q: Point) => (v[0] - u[0]) * (q[1] - u[1]) - (v[1] - u[1]) * (q[0] - u[0]);
  if (Math.abs(cross(a, b, c)) < 1e-9) return false;
  const s0 = cross(a, b, p);
  const s1 = cross(b, c, p);
  const s2 = cross(c, a, p);
  return (s0 >= 0 && s1 >= 0 && s2 >= 0) || (s0 <= 0 && s1 <= 0 && s2 <= 0);
}

/** 选中部件时高亮其下所有 ArtMesh；选中插槽时高亮其附件。 */
/** 选中部件或变形器时顺带递归高亮其子树下的全部子变形器与 ArtMesh，方便在画布定位影响范围。 */
function highlighted(snapshot: RuntimeSnapshot, id: string | null): Set<string> {
  if (!id) return new Set();
  const ids = new Set([id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const n of snapshot.nodes) {
      const deformerRef = typeof n.props.deformerId === "string" ? n.props.deformerId : null;
      const byParent = n.parentId !== null && ids.has(n.parentId);
      const byDeformer = deformerRef !== null && ids.has(deformerRef);
      if ((byParent || byDeformer) && !ids.has(n.id)) {
        ids.add(n.id);
        grew = true;
      }
    }
  }
  return ids;
}

/** 绘制网格三角形路径；返回是否实际写入有效三角形，避免空几何误判为可见覆盖层。 */
function drawTriangles(ctx: CanvasRenderingContext2D, points: Point[], tris: number[]): boolean {
  ctx.beginPath();
  let count = 0;
  for (let i = 0; i + 2 < tris.length; i += 3) {
    const a = points[tris[i]!];
    const b = points[tris[i + 1]!];
    const c = points[tris[i + 2]!];
    if (!a || !b || !c) continue;
    ctx.moveTo(a[0], a[1]);
    ctx.lineTo(b[0], b[1]);
    ctx.lineTo(c[0], c[1]);
    ctx.closePath();
    count += 1;
  }
  return count > 0;
}

/** 绘制单根骨骼线段与关节圆环；拆成独立绘制便于先铺深色描边衬底以抵抗亮底与棋盘格混淆。 */
function drawBoneStroke(
  ctx: CanvasRenderingContext2D,
  a: Point,
  b: Point,
  strokeStyle: string,
  lineWidth: number,
): void {
  ctx.strokeStyle = strokeStyle;
  ctx.lineWidth = lineWidth;
  ctx.beginPath();
  ctx.moveTo(a[0], a[1]);
  ctx.lineTo(b[0], b[1]);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(a[0], a[1], 3, 0, Math.PI * 2);
  ctx.stroke();
}

function hitItem(item: ProjectedItem, p: Point): boolean {
  if ("bone" in item) {
    const [a, b] = item.bone;
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = dx * dx + dy * dy;
    const raw = len ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len : 0;
    const t = Math.max(0, Math.min(1, raw));
    return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy) < 6;
  }
  const { points, triangles } = item;
  for (let i = 0; i + 2 < triangles.length; i += 3) {
    const a = points[triangles[i]!];
    const b = points[triangles[i + 1]!];
    const c = points[triangles[i + 2]!];
    if (a && b && c && inTriangle(p, a, b, c)) return true;
  }
  return false;
}

/**
 * 网格 / 骨骼覆盖层。点击画面选中最上层网格，同一位置再次点击依次切换到下层重叠网格。
 * setSnapshot 用于参数预览后刷新顶点，避免覆盖层停留在旧形状。
 */
export function createOverlay(
  ui: PlayerUI,
  canvas: HTMLCanvasElement,
  getMatrix: () => ArrayLike<number> | null | undefined,
  bridge: InspectBridge,
): OverlayHandle {
  let snapshot: RuntimeSnapshot | null = null;
  let view: InspectView = { selected: null, mesh: false, bones: false };
  let alive = true;
  let raf = 0;
  let projected: ProjectedItem[] = [];
  let last = { key: "", index: 0 };

  const layer = document.createElement("canvas");
  layer.style.cssText = "position:absolute;pointer-events:none;z-index:2";
  ui.stage.append(layer);
  const ctx = layer.getContext("2d");
  if (!ctx) throw new Error("浏览器无法创建 2D 覆盖层上下文");

  /** 同步重绘覆盖层并返回是否有可见几何；供 RAF 循环与截图即时采样共用。 */
  const drawNow = (): boolean => {
    if (!alive || ui.signal.aborted) return false;
    const box = canvas.getBoundingClientRect();
    const host = ui.stage.getBoundingClientRect();
    const dpr = typeof devicePixelRatio === "number" && devicePixelRatio > 0 ? devicePixelRatio : 1;
    let logicW = box.width;
    let logicH = box.height;
    let left = box.left - host.left;
    let top = box.top - host.top;
    // 无真实 DOM 布局下按画布物理像素对齐逻辑尺寸，确保无头或未排版阶段也能生成正确覆盖层。
    if ((box.width <= 0 || box.height <= 0) && canvas.width > 0 && canvas.height > 0) {
      logicW = canvas.width / dpr;
      logicH = canvas.height / dpr;
      left = 0;
      top = 0;
    }
    if (logicW <= 0 || logicH <= 0) {
      projected = [];
      if (layer.width > 0 && layer.height > 0) {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, layer.width, layer.height);
      }
      return false;
    }
    Object.assign(layer.style, {
      left: `${left}px`,
      top: `${top}px`,
      width: `${logicW}px`,
      height: `${logicH}px`,
    });
    const pxW = Math.round(logicW * dpr);
    const pxH = Math.round(logicH * dpr);
    const nextW = Math.max(1, pxW);
    const nextH = Math.max(1, pxH);
    if (layer.width !== nextW) layer.width = nextW;
    if (layer.height !== nextH) layer.height = nextH;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, logicW, logicH);

    const m = getMatrix();
    projected = [];
    if (
      !m ||
      !snapshot ||
      !Number.isFinite(m[0]) ||
      !Number.isFinite(m[5]) ||
      m[0] === 0 ||
      m[5] === 0
    ) {
      return false;
    }
    const marked = highlighted(snapshot, view.selected);
    let drew = false;
    for (const mesh of snapshot.meshes) {
      const points: Point[] = [];
      for (let i = 0; i + 1 < mesh.vertices.length; i += 2) {
        const vx = mesh.vertices[i]!;
        const vy = mesh.vertices[i + 1]!;
        const pt = projectPoint(m, vx, vy, logicW, logicH);
        points.push(pt);
      }
      projected.push({ id: mesh.nodeId, points, triangles: mesh.triangles });
      const on = marked.has(mesh.nodeId);
      if (!on && !view.mesh) continue;
      const hasTris = drawTriangles(ctx, points, mesh.triangles);
      if (!hasTris) continue;
      if (on) {
        ctx.fillStyle = "rgba(245,158,11,.18)";
        ctx.fill();
      }
      ctx.strokeStyle = on ? "#f59e0b" : "rgba(34,211,238,.6)";
      ctx.lineWidth = on ? 1.2 : 0.6;
      ctx.stroke();
      drew = true;
    }
    for (const n of snapshot.nodes) {
      if (n.kind !== "bone") continue;
      const wx = Number(n.props["世界 X"] ?? 0);
      const wy = Number(n.props["世界 Y"] ?? 0);
      const ma = Number(n.props.a ?? 1);
      const mc = Number(n.props.c ?? 0);
      const len = Number(n.props["长度"] ?? 0);
      const a = projectPoint(m, wx, wy, logicW, logicH);
      const bx = wx + ma * len;
      const by = wy + mc * len;
      const b = projectPoint(m, bx, by, logicW, logicH);
      projected.push({ id: n.id, bone: [a, b] });
      const on = marked.has(n.id);
      if (!on && !view.bones) continue;
      // 先绘深色描边衬底再覆盖亮色骨骼线，保证白底、棋盘格及亮色角色表面都能清晰辨识。
      drawBoneStroke(ctx, a, b, "rgba(15, 23, 42, 0.65)", 3.6);
      const boneColor = on ? "#f59e0b" : "#a3e635";
      drawBoneStroke(ctx, a, b, boneColor, 2);
      drew = true;
    }
    return drew;
  };

  const render = () => {
    if (!alive || ui.signal.aborted) return;
    raf = requestAnimationFrame(render);
    drawNow();
  };

  canvas.addEventListener("click", e => {
    const box = canvas.getBoundingClientRect();
    const p: Point = [e.clientX - box.left, e.clientY - box.top];
    // 后绘制的网格在上层，命中列表反转成顶到底。
    const hits = projected.filter(item => hitItem(item, p)).map(item => item.id).reverse();
    const key = hits.join("|");
    last = key && key === last.key ? { key, index: (last.index + 1) % hits.length } : { key, index: 0 };
    bridge.select(hits[last.index] ?? null);
  }, { signal: ui.signal });

  raf = requestAnimationFrame(render);
  const handle: OverlayHandle = {
    setSnapshot(next) { snapshot = next; },
    update(next) { view = next; },
    flushForCapture() {
      const visible = drawNow();
      if (visible && layer.width > 0 && layer.height > 0) return layer;
      return null;
    },
    destroy() { alive = false; cancelAnimationFrame(raf); layer.remove(); },
  };
  ui.cleanup(handle.destroy);
  return handle;
}
