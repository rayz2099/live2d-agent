
export type LayerContextMode = "context" | "solo";

export interface LayerContextTarget {
  name: string;
  idLabel: string;
  x: number;
  y: number;
  w: number;
  h: number;
  imageUrl: string;
  hidden?: boolean;
  variantRole?: string;
  /** 图像本身已是全画布透明图时铺满舞台，否则按包围盒百分比精确贴合。 */
  fullCanvasImage?: boolean;
}

export interface LayerContextOverlayProps {
  canvas: { width: number; height: number };
  wholeImageUrl: string;
  layer: LayerContextTarget;
  mode?: LayerContextMode;
  onModeChange(mode: LayerContextMode): void;
  onClose?: () => void;
  dimOpacity?: number;
  /** 区分点击钉选与列表悬停预览，悬停态保持无侵入提示。 */
  pinned?: boolean;
  onReference?: () => void;
}

interface OverlayView {
  scale: number;
  x: number;
  y: number;
  auto: boolean;
}

export interface CanvasBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 将画布坐标系包围盒对应的屏幕浮标钳位在视口安全区内，避免贴边图层坐标标牌被裁切。 */
export function placeViewportBadge(
  host: HTMLElement | null,
  badge: HTMLElement | null,
  view: { scale: number; x: number; y: number },
  box: CanvasBox | null,
  preferBelow = false,
): void {
  if (!host || !badge || !box) return;
  const rect = host.getBoundingClientRect();
  const pad = 10;
  if (rect.width <= 0 || rect.height <= 0) {
    badge.style.transform = `translate(${pad}px, ${pad}px)`;
    return;
  }
  const bw = badge.offsetWidth || 210;
  const bh = badge.offsetHeight || 24;
  const sx = view.x + box.x * view.scale;
  const sy = view.y + box.y * view.scale;
  const sh = box.h * view.scale;
  const above = sy - bh - 8;
  const below = sy + sh + 8;
  const maxTop = Math.max(pad, rect.height - bh - pad);
  const maxLeft = Math.max(pad, rect.width - bw - pad);
  const first = preferBelow ? below : above;
  const second = preferBelow ? above : below;
  const rawTop =
    first >= pad && first <= maxTop
      ? first
      : second >= pad && second <= maxTop
        ? second
        : Math.max(pad, Math.min(maxTop, first));
  const rawLeft = Math.max(pad, Math.min(maxLeft, sx));
  badge.style.transform = `translate(${Math.round(rawLeft)}px, ${Math.round(rawTop)}px)`;
}

type CheckerTone = "dark" | "light";

const ROLE_LABELS: Record<string, { label: string; cls: string }> = {
  variant: { label: "变体", cls: "bg-primary-soft text-primary-ink" },
  prop: { label: "道具", cls: "bg-warning-soft text-warning" },
  reference: { label: "参考", cls: "bg-secondary text-muted" },
};

const DARK_CHECKER_BG = "repeating-conic-gradient(#1e293b 0% 25%, #273449 0% 50%) 0 0 / 24px 24px";
const LIGHT_CHECKER_BG = "repeating-conic-gradient(#e2e8f0 0% 25%, #f8fafc 0% 50%) 0 0 / 24px 24px";

/** 以鼠标指针为锚点缩放画布，防止连续滚轮缩放时目标部件滑出视野。 */
function zoomOverlayAt(view: OverlayView, next: number, ax: number, ay: number): OverlayView {
  const scale = Math.min(8, Math.max(0.05, next));
  const ratio = scale / view.scale;
  const nx = ax - (ax - view.x) * ratio;
  const ny = ay - (ay - view.y) * ratio;
  return { scale, x: nx, y: ny, auto: false };
}

/** 在全画布坐标系 SVG 内绘制高精度包围盒、四角刻度与到画布边缘的十字导引线。 */
export function LayerBboxHighlightSvg({
  canvasW,
  canvasH,
  x,
  y,
  w,
  h,
  color = "#38bdf8",
  dashed = false,
  showCrosshairs = true,
  testId = "layer-context-bbox",
}: {
  canvasW: number;
  canvasH: number;
  x: number;
  y: number;
  w: number;
  h: number;
  color?: string;
  dashed?: boolean;
  showCrosshairs?: boolean;
  testId?: string;
}) {
  if (canvasW <= 0 || canvasH <= 0 || w <= 0 || h <= 0) return null;

  const cx = x + w / 2;
  const cy = y + h / 2;
  const right = x + w;
  const bottom = y + h;
  const minEdge = Math.min(w, h);
  const canvasRef = Math.min(canvasW, canvasH) * 0.028;
  const tick = Math.max(6, Math.min(28, minEdge * 0.25, canvasRef));
  const fillColor = dashed ? "rgba(56, 189, 248, 0.08)" : "rgba(56, 189, 248, 0.06)";

  return (
    <g data-testid={testId}>
      {showCrosshairs && (
        <g
          stroke={color}
          strokeOpacity={0.42}
          strokeWidth={1}
          strokeDasharray="6 6"
          vectorEffect="non-scaling-stroke"
        >
          {x > 0 && <line x1={0} y1={cy} x2={x} y2={cy} />}
          {right < canvasW && <line x1={right} y1={cy} x2={canvasW} y2={cy} />}
          {y > 0 && <line x1={cx} y1={0} x2={cx} y2={y} />}
          {bottom < canvasH && <line x1={cx} y1={bottom} x2={cx} y2={canvasH} />}
        </g>
      )}
      <rect
        x={x}
        y={y}
        width={w}
        height={h}
        fill={fillColor}
        stroke={color}
        strokeWidth={2}
        strokeDasharray={dashed ? "6 4" : undefined}
        vectorEffect="non-scaling-stroke"
      />
      {!dashed && (
        <g
          fill="none"
          stroke="#7dd3fc"
          strokeWidth={3}
          strokeLinecap="square"
          vectorEffect="non-scaling-stroke"
        >
          <path d={`M ${x} ${y + tick} L ${x} ${y} L ${x + tick} ${y}`} />
          <path d={`M ${right - tick} ${y} L ${right} ${y} L ${right} ${y + tick}`} />
          <path d={`M ${x} ${bottom - tick} L ${x} ${bottom} L ${x + tick} ${bottom}`} />
          <path d={`M ${right - tick} ${bottom} L ${right} ${bottom} L ${right} ${bottom - tick}`} />
        </g>
      )}
    </g>
  );
}
