import { CANVAS_BLEND_OPS, compositeRgbaBuffers } from "../../../src/inspection/blends";
import type { Bounds, PsdDoc, PsdLayer } from "../../../src/inspection/types";
import { isVisible, type Point, type PsdScene } from "./psd-model";

const CACHE_BUDGET = 512 * 1024 ** 2;

function surface(width: number, height: number): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = width;
  c.height = height;
  return c;
}

function freeCanvas(c: HTMLCanvasElement | null | undefined): void {
  if (!c) return;
  c.width = 0;
  c.height = 0;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException("已取消", "AbortError");
}

/** 让调用方在中止时立即脱离共享加载等待，同时不误杀其他并发请求。 */
function raceAbort<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new DOMException("已取消", "AbortError"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException("已取消", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    task.then(
      (v) => { signal.removeEventListener("abort", onAbort); resolve(v); },
      (e) => { signal.removeEventListener("abort", onAbort); reject(e); },
    );
  });
}

/** 计算节点包围盒在目标画布局部坐标下的裁剪交集矩形，避免对越界超大图层分配冗余离屏缓冲。 */
function clipRect(bounds: Bounds, ox: number, oy: number, dstW: number, dstH: number) {
  const dx = Math.floor(bounds.x - ox);
  const dy = Math.floor(bounds.y - oy);
  const rx = Math.max(0, dx);
  const ry = Math.max(0, dy);
  const rx1 = Math.min(dstW, dx + bounds.width);
  const ry1 = Math.min(dstH, dy + bounds.height);
  return { rx, ry, rw: rx1 - rx, rh: ry1 - ry };
}

/** 按顶到底渲染顺序收集命中像素点的可见像素层（遵循组显隐与剪贴基层规则）。 */
function collectPickCandidates(nodes: PsdLayer[], scene: PsdScene, px: number, py: number, out: PsdLayer[]): void {
  const runs: Array<{ base: PsdLayer; members: PsdLayer[] }> = [];
  for (let i = 0; i < nodes.length;) {
    const base = nodes[i]!;
    let next = i + 1;
    while (next < nodes.length && nodes[next]!.props.clipping) next++;
    runs.push({ base, members: nodes.slice(i + 1, next) });
    i = next;
  }
  for (let r = runs.length - 1; r >= 0; r--) {
    const { base, members } = runs[r]!;
    const baseShown = isVisible(base, scene) && base.opacity > 0;
    if (baseShown || scene.solo !== null) {
      for (let m = members.length - 1; m >= 0; m--) {
        const mem = members[m]!;
        if (!isVisible(mem, scene) || mem.opacity <= 0) continue;
        if (mem.kind === "group") collectPickCandidates(mem.children, scene, px, py, out);
        else pushIfBoundsHit(mem, px, py, out);
      }
    }
    if (!baseShown) continue;
    if (base.kind === "group") collectPickCandidates(base.children, scene, px, py, out);
    else pushIfBoundsHit(base, px, py, out);
  }
}

function pushIfBoundsHit(layer: PsdLayer, px: number, py: number, out: PsdLayer[]): void {
  const b = layer.bounds;
  if (layer.issue || b.width <= 0 || b.height <= 0) return;
  if (px >= b.x && py >= b.y && px < b.x + b.width && py < b.y + b.height) out.push(layer);
}

/**
 * 单个 PSD 的按需 LRU 像素缓存：仅缓存 4 B/px ImageBitmap，并在达到预算时淘汰最久未用纹理，
 * 避免 4000×4000 多层原画在加载阶段爆内存；点击拾取复用 1×1 离屏画布，零额外内存平面。
 */
export class PixelStore {
  private images = new Map<string, { bmp: ImageBitmap; bytes: number }>();
  private pending = new Map<string, Promise<ImageBitmap>>();
  private ctrl = new AbortController();
  private used = 0;
  private pickCanvas: HTMLCanvasElement;
  private pickCtx: CanvasRenderingContext2D;

  constructor(private readonly base: string, private readonly doc: PsdDoc) {
    this.pickCanvas = surface(1, 1);
    this.pickCtx = this.pickCanvas.getContext("2d", { willReadFrequently: true })!;
  }

  /** 为即将缓存的新图像腾出预算空间；仅当单张图本身超过总预算时报错。 */
  private evictFor(neededBytes: number, keepKey: string): void {
    if (neededBytes > CACHE_BUDGET) throw new Error("单张图层像素超出浏览器内存预算");
    for (const [k, entry] of this.images) {
      if (this.used + neededBytes <= CACHE_BUDGET) break;
      if (k === keepKey) continue;
      this.images.delete(k);
      this.used -= entry.bytes;
      entry.bmp.close();
    }
  }

  private load(key: string, url: string, signal?: AbortSignal): Promise<ImageBitmap> {
    throwIfAborted(signal);
    throwIfAborted(this.ctrl.signal);
    const hit = this.images.get(key);
    if (hit) {
      // 刷新 LRU 访问顺序到队尾，确保频繁复用层最后被淘汰。
      this.images.delete(key);
      this.images.set(key, hit);
      return Promise.resolve(hit.bmp);
    }
    let task = this.pending.get(key);
    if (!task) {
      task = (async () => {
        const res = await fetch(url, { signal: this.ctrl.signal });
        if (!res.ok) {
          const body = await res.json().catch(() => ({} as { error?: string }));
          throw new Error(body.error ?? `像素读取失败 ${res.status}`);
        }
        const blob = await res.blob();
        const bmp = await createImageBitmap(blob);
        const bytes = bmp.width * bmp.height * 4;
        if (this.ctrl.signal.aborted) {
          bmp.close();
          throw new DOMException("已取消", "AbortError");
        }
        try {
          this.evictFor(bytes, key);
        } catch (err) {
          bmp.close();
          throw err;
        }
        this.used += bytes;
        this.images.set(key, { bmp, bytes });
        return bmp;
      })().finally(() => this.pending.delete(key));
      this.pending.set(key, task);
    }
    return signal ? raceAbort(task, signal) : task;
  }

  composite(signal?: AbortSignal) { return this.load("composite", `${this.base}/psd/composite`, signal); }

  layer(id: string, signal?: AbortSignal) { return this.load(id, `${this.base}/psd/layer?id=${encodeURIComponent(id)}`, signal); }

  /** 点击坐标像素级命中：仅按需探测包围盒命中的可见像素层，复用 1×1 画布检测 alpha。 */
  async pickHits(scene: PsdScene, point: Point, signal?: AbortSignal): Promise<PsdLayer[]> {
    const px = Math.floor(point[0]);
    const py = Math.floor(point[1]);
    const candidates: PsdLayer[] = [];
    collectPickCandidates(this.doc.layers, scene, px, py, candidates);
    const hits: PsdLayer[] = [];
    for (const l of candidates) {
      const bmp = await this.layer(l.id, signal);
      const sx = px - l.bounds.x;
      const sy = py - l.bounds.y;
      if (sx < 0 || sy < 0 || sx >= bmp.width || sy >= bmp.height) continue;
      this.pickCtx.clearRect(0, 0, 1, 1);
      this.pickCtx.drawImage(bmp, sx, sy, 1, 1, 0, 0, 1, 1);
      if (this.pickCtx.getImageData(0, 0, 1, 1).data[3]! > 0) hits.push(l);
    }
    return hits;
  }

  destroy() {
    this.ctrl.abort();
    for (const { bmp } of this.images.values()) bmp.close();
    this.images.clear();
    this.used = 0;
    freeCanvas(this.pickCanvas);
  }
}

/** 将源位图或离屏画布按精确混合模式绘制到目标画布：支持原生 GPU 混合与像素级精确叠加/剪贴。 */
function blendSourceOnto(
  dstCtx: CanvasRenderingContext2D,
  src: CanvasImageSource,
  dx: number,
  dy: number,
  srcW: number,
  srcH: number,
  opacity: number,
  mode: string,
  atop: boolean,
): void {
  if (opacity <= 0 || srcW <= 0 || srcH <= 0) return;
  if (!atop && Object.hasOwn(CANVAS_BLEND_OPS, mode)) {
    dstCtx.globalCompositeOperation = CANVAS_BLEND_OPS[mode]!;
    dstCtx.globalAlpha = opacity;
    dstCtx.drawImage(src, dx, dy);
    dstCtx.globalCompositeOperation = "source-over";
    dstCtx.globalAlpha = 1;
    return;
  }
  if (atop && mode === "normal") {
    dstCtx.globalCompositeOperation = "source-atop";
    dstCtx.globalAlpha = opacity;
    dstCtx.drawImage(src, dx, dy);
    dstCtx.globalCompositeOperation = "source-over";
    dstCtx.globalAlpha = 1;
    return;
  }
  const dx0 = Math.round(dx);
  const dy0 = Math.round(dy);
  const rx = Math.max(0, dx0);
  const ry = Math.max(0, dy0);
  const rx1 = Math.min(dstCtx.canvas.width, dx0 + srcW);
  const ry1 = Math.min(dstCtx.canvas.height, dy0 + srcH);
  const rw = rx1 - rx;
  const rh = ry1 - ry;
  if (rw <= 0 || rh <= 0) return;

  const tmp = surface(rw, rh);
  try {
    const tCtx = tmp.getContext("2d", { willReadFrequently: true })!;
    tCtx.drawImage(src, rx - dx0, ry - dy0, rw, rh, 0, 0, rw, rh);
    const dstImg = dstCtx.getImageData(rx, ry, rw, rh);
    const srcImg = tCtx.getImageData(0, 0, rw, rh);
    compositeRgbaBuffers(dstImg.data, srcImg.data, opacity, mode, atop, srcImg.width);
    dstCtx.putImageData(dstImg, rx, ry);
  } finally {
    freeCanvas(tmp);
  }
}

/**
 * 异步流式重合成：按需逐层拉取 ImageBitmap，完整支持 20 种 Photoshop 混合模式、
 * 穿透组透明度线性插值及剪贴蒙版 source-atop 语义；遇不可重合成语义直接抛错。
 */
export async function composeAsync(
  doc: PsdDoc,
  scene: PsdScene,
  store: PixelStore,
  signal?: AbortSignal,
): Promise<HTMLCanvasElement> {
  const out = surface(doc.width, doc.height);

  const drawSingle = async (
    l: PsdLayer,
    ctx: CanvasRenderingContext2D,
    ox: number,
    oy: number,
    modeOverride?: string,
    atop = false,
  ): Promise<void> => {
    throwIfAborted(signal);
    if (l.issue) throw new Error(`「${l.name}」无法重合成：${l.issue}`);
    if (l.opacity <= 0 || l.bounds.width <= 0 || l.bounds.height <= 0) return;

    const mode = modeOverride ?? l.blend;
    if (l.kind === "pixel") {
      const bmp = await store.layer(l.id, signal);
      blendSourceOnto(ctx, bmp, l.bounds.x - ox, l.bounds.y - oy, bmp.width, bmp.height, l.opacity, mode, atop);
      return;
    }

    if (mode === "pass through" && !atop) {
      if (l.opacity >= 1) {
        await drawList(l.children, ctx, ox, oy);
        return;
      }
      const { rx, ry, rw, rh } = clipRect(l.bounds, ox, oy, ctx.canvas.width, ctx.canvas.height);
      if (rw <= 0 || rh <= 0) return;
      let baseC: HTMLCanvasElement | undefined;
      let passC: HTMLCanvasElement | undefined;
      let blendC: HTMLCanvasElement | undefined;
      try {
        baseC = surface(rw, rh);
        baseC.getContext("2d")!.drawImage(ctx.canvas, rx, ry, rw, rh, 0, 0, rw, rh);
        passC = surface(rw, rh);
        passC.getContext("2d")!.drawImage(baseC, 0, 0);
        await drawList(l.children, passC.getContext("2d")!, ox + rx, oy + ry);
        blendC = surface(rw, rh);
        const bCtx = blendC.getContext("2d")!;
        bCtx.globalAlpha = 1 - l.opacity;
        bCtx.drawImage(baseC, 0, 0);
        // Canvas2D lighter 叠加两帧预乘缓冲等价于 Photoshop 穿透组带透明度的精确线性插值。
        bCtx.globalCompositeOperation = "lighter";
        bCtx.globalAlpha = l.opacity;
        bCtx.drawImage(passC, 0, 0);
        ctx.clearRect(rx, ry, rw, rh);
        ctx.globalCompositeOperation = "source-over";
        ctx.globalAlpha = 1;
        ctx.drawImage(blendC, rx, ry);
      } finally {
        freeCanvas(baseC);
        freeCanvas(passC);
        freeCanvas(blendC);
      }
      return;
    }

    const { rx, ry, rw, rh } = clipRect(l.bounds, ox, oy, ctx.canvas.width, ctx.canvas.height);
    if (rw <= 0 || rh <= 0) return;
    const iso = surface(rw, rh);
    try {
      await drawList(l.children, iso.getContext("2d")!, ox + rx, oy + ry);
      const effMode = mode === "pass through" ? "normal" : mode;
      blendSourceOnto(ctx, iso, rx, ry, rw, rh, l.opacity, effMode, atop);
    } finally {
      freeCanvas(iso);
    }
  };

  const drawList = async (nodes: PsdLayer[], ctx: CanvasRenderingContext2D, ox: number, oy: number): Promise<void> => {
    for (let i = 0; i < nodes.length;) {
      throwIfAborted(signal);
      const base = nodes[i]!;
      let next = i + 1;
      while (next < nodes.length && nodes[next]!.props.clipping) next++;

      if (next > i + 1) {
        if (isVisible(base, scene) && base.opacity > 0 && base.bounds.width > 0 && base.bounds.height > 0) {
          const { rx, ry, rw, rh } = clipRect(base.bounds, ox, oy, ctx.canvas.width, ctx.canvas.height);
          if (rw > 0 && rh > 0) {
            const clipBuf = surface(rw, rh);
            try {
              const cCtx = clipBuf.getContext("2d")!;
              await drawSingle(base, cCtx, ox + rx, oy + ry, "normal", false);
              for (let k = i + 1; k < next; k++) {
                const mem = nodes[k]!;
                if (isVisible(mem, scene) && mem.opacity > 0) await drawSingle(mem, cCtx, ox + rx, oy + ry, undefined, true);
              }
              const outMode = base.blend === "pass through" ? "normal" : base.blend;
              blendSourceOnto(ctx, clipBuf, rx, ry, rw, rh, 1, outMode, false);
            } finally {
              freeCanvas(clipBuf);
            }
          }
        } else if (scene.solo !== null) {
          // 单独显示某个剪贴层时按独立可见层绘制，避免因基层被隐藏而整屏空白。
          for (let k = i + 1; k < next; k++) {
            const mem = nodes[k]!;
            if (isVisible(mem, scene) && mem.opacity > 0) await drawSingle(mem, ctx, ox, oy, undefined, false);
          }
        }
        i = next;
        continue;
      }

      if (isVisible(base, scene)) await drawSingle(base, ctx, ox, oy, undefined, false);
      i++;
    }
  };

  try {
    await drawList(doc.layers, out.getContext("2d")!, 0, 0);
    return out;
  } catch (err) {
    freeCanvas(out);
    throw err;
  }
}
