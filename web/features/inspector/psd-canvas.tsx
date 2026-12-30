import { useEffect, useRef, useState } from "react";
import type { PsdDoc, PsdLayer } from "../../../src/inspection/types";
import { composeAsync, type PixelStore } from "./psd-pixels";
import { flatten, isOverridden, resolve, toScreen, toSource, zoomAt, type Point, type PsdScene, type Size } from "./psd-model";

interface Props {
  doc: PsdDoc;
  store: PixelStore;
  scene: PsdScene;
  onChange(scene: PsdScene): void;
  onPick(layers: PsdLayer[]): void;
}

function releaseCanvas(c: HTMLCanvasElement | null): null {
  if (c) {
    c.width = 0;
    c.height = 0;
  }
  return null;
}

/** 画布：100% 恒为一源像素对应一 CSS 像素；合成与视口重绘解耦以保证 4K 多层拖拽缩放 60fps。 */
export function PsdCanvas({ doc, store, scene, onChange, onPick }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const live = useRef({ scene, onChange, onPick });
  live.current = { scene, onChange, onPick };
  const displayRef = useRef<CanvasImageSource | null>(null);
  const ownedRef = useRef<HTMLCanvasElement | null>(null);
  const pickSeqRef = useRef(0);
  const [size, setSize] = useState<Size>({ width: 1, height: 1 });
  const [frameSeq, setFrameSeq] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [coord, setCoord] = useState("");
  const drag = useRef<{ point: Point; moved: boolean } | null>(null);
  const temp = isOverridden(scene);
  const visKey = JSON.stringify([scene.solo, scene.visibility]);

  useEffect(() => {
    const el = host.current!;
    const resize = () => {
      const r = el.getBoundingClientRect();
      setSize({ width: Math.max(1, r.width), height: Math.max(1, r.height) });
    };
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    resize();
    return () => observer.disconnect();
  }, []);

  useEffect(() => () => {
    ownedRef.current = releaseCanvas(ownedRef.current);
    displayRef.current = null;
  }, [store]);

  // 仅当显隐覆盖或独显变化时重跑异步流式合成，缩放与平移直接复用已物化画面。
  useEffect(() => {
    const ctrl = new AbortController();
    setError("");
    setBusy(true);
    const task = temp ? composeAsync(doc, live.current.scene, store, ctrl.signal) : store.composite(ctrl.signal);
    task.then((img) => {
      if (ctrl.signal.aborted) {
        if (img instanceof HTMLCanvasElement) releaseCanvas(img);
        return;
      }
      ownedRef.current = releaseCanvas(ownedRef.current);
      ownedRef.current = img instanceof HTMLCanvasElement ? img : null;
      displayRef.current = img;
      setBusy(false);
      setFrameSeq((n) => n + 1);
    }).catch((err: unknown) => {
      if (ctrl.signal.aborted || (err as { name?: string })?.name === "AbortError") return;
      ownedRef.current = releaseCanvas(ownedRef.current);
      displayRef.current = null;
      setBusy(false);
      setError(String((err as Error).message ?? err));
      setFrameSeq((n) => n + 1);
    });
    return () => ctrl.abort();
  }, [doc, store, temp, visKey]);

  // 纯同步视口绘制：仅响应尺寸、缩放、平移与选中框变化，不触发任何图层拉取或像素合成。
  useEffect(() => {
    const c = canvas.current!;
    const ctx = c.getContext("2d")!;
    const dpr = devicePixelRatio || 1;
    c.width = Math.round(size.width * dpr);
    c.height = Math.round(size.height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, size.width, size.height);
    const image = displayRef.current;
    if (!image) return;
    const v = resolve(scene, doc, size);
    const o = toScreen([0, 0], v, size);
    ctx.imageSmoothingEnabled = v.zoom < 1; // 放大时保留硬边像素，便于检查拆层边缘
    ctx.drawImage(image, o[0], o[1], doc.width * v.zoom, doc.height * v.zoom);
    if (scene.grid && v.zoom >= 8) {
      const a = toSource([0, 0], v, size);
      const b = toSource([size.width, size.height], v, size);
      ctx.strokeStyle = "rgba(100,116,139,.5)";
      ctx.lineWidth = 0.5;
      ctx.beginPath();
      for (let x = Math.max(0, Math.ceil(a[0])); x <= Math.min(doc.width, b[0]); x++) {
        const p = toScreen([x, 0], v, size)[0];
        ctx.moveTo(p, Math.max(0, o[1]));
        ctx.lineTo(p, Math.min(size.height, o[1] + doc.height * v.zoom));
      }
      for (let y = Math.max(0, Math.ceil(a[1])); y <= Math.min(doc.height, b[1]); y++) {
        const p = toScreen([0, y], v, size)[1];
        ctx.moveTo(Math.max(0, o[0]), p);
        ctx.lineTo(Math.min(size.width, o[0] + doc.width * v.zoom), p);
      }
      ctx.stroke();
    }
    const selected = flatten(doc.layers).find((l) => l.id === scene.selected);
    if (selected) {
      const b = selected.bounds;
      const p = toScreen([b.x, b.y], v, size);
      ctx.strokeStyle = "#f59e0b";
      ctx.lineWidth = 1.5;
      ctx.setLineDash([4, 3]);
      ctx.strokeRect(p[0], p[1], b.width * v.zoom, b.height * v.zoom);
      ctx.setLineDash([]);
    }
  }, [doc, scene, size, frameSeq]);

  useEffect(() => {
    const el = host.current!;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const s = live.current.scene;
      const v = resolve(s, doc, size);
      const next = zoomAt([e.clientX - r.left, e.clientY - r.top], v.zoom * Math.exp(-e.deltaY * 0.002), v, size);
      live.current.onChange({ ...s, ...next });
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, [doc, size]);

  const point = (e: { clientX: number; clientY: number }): Point => {
    const r = host.current!.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  };
  const view = resolve(scene, doc, size);
  return <div className="psd-stage">
    <div ref={host} className={`psd-canvas bg-${scene.bg}`} tabIndex={0} aria-label="PSD 画布：拖动平移，滚轮缩放，点击拾取图层"
      onKeyDown={(e) => {
        const s = live.current.scene;
        const v = resolve(s, doc, size);
        const step: Record<string, Point> = { ArrowLeft: [-40, 0], ArrowRight: [40, 0], ArrowUp: [0, -40], ArrowDown: [0, 40] };
        if (step[e.key]) {
          e.preventDefault();
          onChange({ ...s, zoom: v.zoom, center: [v.center[0] + step[e.key]![0] / v.zoom, v.center[1] + step[e.key]![1] / v.zoom] });
        }
        if (e.key === "+" || e.key === "=" || e.key === "-") {
          e.preventDefault();
          onChange({ ...s, ...zoomAt([size.width / 2, size.height / 2], v.zoom * (e.key === "-" ? 0.5 : 2), v, size) });
        }
      }}
      onPointerDown={(e) => {
        if (e.button > 1) return;
        drag.current = { point: point(e), moved: false };
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        const p = point(e);
        const s = live.current.scene;
        const v = resolve(s, doc, size);
        const src = toSource(p, v, size);
        const inside = src[0] >= 0 && src[1] >= 0 && src[0] < doc.width && src[1] < doc.height;
        setCoord(inside ? `${Math.floor(src[0])}, ${Math.floor(src[1])}` : "");
        const d = drag.current;
        if (!d) return;
        const dx = p[0] - d.point[0];
        const dy = p[1] - d.point[1];
        if (!d.moved && Math.hypot(dx, dy) < 3) return;
        d.moved = true;
        d.point = p;
        onChange({ ...s, zoom: v.zoom, center: [v.center[0] - dx / v.zoom, v.center[1] - dy / v.zoom] });
      }}
      onPointerUp={(e) => {
        const d = drag.current;
        drag.current = null;
        if (!d || d.moved || e.button !== 0) return;
        const s = live.current.scene;
        const src = toSource(point(e), resolve(s, doc, size), size);
        if (src[0] < 0 || src[1] < 0 || src[0] >= doc.width || src[1] >= doc.height) {
          live.current.onPick([]);
          return;
        }
        const seq = ++pickSeqRef.current;
        store.pickHits(s, src).then((found) => {
          if (pickSeqRef.current === seq) live.current.onPick(found);
        }).catch((err: unknown) => {
          if (pickSeqRef.current === seq) setError(String((err as Error).message ?? err));
        });
      }}
      onPointerCancel={() => { drag.current = null; }}>
      <canvas ref={canvas} />
    </div>
    <div className="psd-status">
      <span>{temp ? "临时显隐预览" : "原图合成"}</span>
      <span>{Math.round(view.zoom * 1000) / 10}%</span>
      {coord && <span>坐标 {coord}</span>}
      {busy && <span>{temp ? "正在合成可见图层…" : "正在加载原图…"}</span>}
      {error && <span role="alert" className="psd-error">{error}</span>}
    </div>
  </div>;
}
