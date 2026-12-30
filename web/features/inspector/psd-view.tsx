import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import type { Asset } from "../../../src/library/inspect";
import { PSD_BLENDS as BLEND } from "../../../src/inspection/blends";
import type { PsdDoc, PsdLayer } from "../../../src/inspection/types";
import { Button } from "../../shared/ui/button";
import { api } from "../library/model";
import { copyLink, readView, writeView } from "./link";
import { PsdCanvas } from "./psd-canvas";
import { PixelStore } from "./psd-pixels";
import { ancestors, defaultScene, fit, flatten, isVisible, restoreScene, treeRows, ZOOMS, type PsdScene } from "./psd-model";

const PROP: Record<string, string> = { clipping: "剪贴蒙版", transparencyProtected: "锁定透明", fillOpacity: "填充", protected: "锁定",
  text: "文字层", placedLayer: "智能对象", adjustment: "调整层", vectorMask: "矢量蒙版", effects: "图层样式", mask: "蒙版" };
/** 属性值转成画师能读的中文短文本，不直接甩 JSON 或英文键名。 */
function propText(key: string, value: unknown): string {
  if (value === true) return "是";
  if (value === false) return "否";
  if (key === "fillOpacity" && typeof value === "number") return `${Math.round(value * 100)}%`;
  if (key === "protected" && value && typeof value === "object") {
    const p = value as { transparency?: boolean; composite?: boolean; position?: boolean };
    const items = [p.transparency && "透明像素", p.composite && "图像像素", p.position && "位置"].filter(Boolean);
    return items.length ? items.join("、") : "无";
  }
  if (value && typeof value === "object" && "left" in value) {
    const m = value as { left: number; top: number; disabled: boolean };
    return `起点 ${m.left}, ${m.top}${m.disabled ? "（已停用）" : ""}`;
  }
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

/** 素材工序：检查 PSD 拆层是否满足建模要求（命名、边界、遮挡余量、重叠关系）。 */
export function PsdView({ asset }: { asset: Asset }) {
  const base = `/api/library/assets/${encodeURIComponent(asset.id)}`;
  const [doc, setDoc] = useState<PsdDoc | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const ctrl = new AbortController();
    setDoc(null); setError("");
    api<PsdDoc>(`${base}/psd`, { signal: ctrl.signal }).then(setDoc).catch(e => { if (!ctrl.signal.aborted) setError(e.message); });
    return () => ctrl.abort();
  }, [base]);
  if (error) return <p className="inspect-empty" role="alert">PSD 读取失败：{error}</p>;
  if (!doc) return <p className="inspect-empty" role="status">正在解析图层…</p>;
  return <PsdWorkspace key={base} base={base} doc={doc} />;
}

function PsdWorkspace({ base, doc }: { base: string; doc: PsdDoc }) {
  const store = useMemo(() => new PixelStore(base, doc), [base, doc]);
  useEffect(() => () => store.destroy(), [store]);
  const layers = useMemo(() => flatten(doc.layers), [doc]);
  const [scene, setScene] = useState<PsdScene>(() => restoreScene(readView<PsdScene>(), doc.width, doc.height, doc.layers));
  const [expanded, setExpanded] = useState(() => new Set(scene.selected ? ancestors(scene.selected) : []));
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<PsdLayer[] | null>(null);
  const [message, setMessage] = useState("");
  const stage = useRef<HTMLDivElement>(null);
  const selected = layers.find(l => l.id === scene.selected);

  const change = (next: PsdScene) => { setScene(next); writeView(next); };
  const select = (id: string | null) => {
    if (id) setExpanded(prev => new Set([...prev, ...ancestors(id)]));
    change({ ...scene, selected: id });
  };
  const focus = (layer: PsdLayer) => {
    const el = stage.current?.querySelector(".psd-canvas");
    if (el) change({ ...scene, selected: layer.id, ...fit(layer.bounds, { width: el.clientWidth, height: el.clientHeight }) });
  };
  const toggle = (l: PsdLayer) => change({ ...scene, visibility: { ...scene.visibility, [l.id]: !isVisible(l, { ...scene, solo: null }) } });
  const copy = () => copyLink(scene).then(() => setMessage("已复制链接")).catch(() => setMessage("复制失败，请直接复制地址栏"));
  useEffect(() => { stage.current?.querySelector(`[data-layer="${scene.selected}"]`)?.scrollIntoView?.({ block: "nearest" }); }, [scene.selected]);
  useEffect(() => { if (!message) return; const t = setTimeout(() => setMessage(""), 2000); return () => clearTimeout(t); }, [message]);

  const zoomValue = scene.zoom === null ? "fit" : String(scene.zoom);
  return <div className="inspector" ref={stage}>
    <div className="inspect-toolbar">
      <span className="inspect-dim">{doc.width} × {doc.height}</span>
      <div className="inspect-group">
        <Button variant="outline" aria-pressed={scene.zoom === null} onClick={() => change({ ...scene, zoom: null })}>适应</Button>
        <select aria-label="缩放" value={zoomValue} onChange={e => change({ ...scene, zoom: e.target.value === "fit" ? null : Number(e.target.value) })}>
          <option value="fit">适应窗口</option>
          {scene.zoom !== null && !ZOOMS.includes(scene.zoom) && <option value={zoomValue}>{Math.round(scene.zoom * 1000) / 10}%</option>}
          {ZOOMS.map(z => <option key={z} value={z}>{z * 100}%</option>)}
        </select>
      </div>
      <div className="inspect-group">
        <Button variant="outline" aria-pressed={scene.grid} onClick={() => change({ ...scene, grid: !scene.grid })}>像素网格</Button>
        <select aria-label="背景" value={scene.bg} onChange={e => change({ ...scene, bg: e.target.value as PsdScene["bg"] })}>
          <option value="checker">透明格</option><option value="white">白底</option><option value="gray">灰底</option><option value="black">黑底</option>
        </select>
      </div>
      <span className="grow" />
      {message && <span role="status">{message}</span>}
      <div className="inspect-group">
        <Button variant="outline" onClick={() => { setHits(null); change(defaultScene(doc.width, doc.height)); }}>重置</Button>
        <Button variant="outline" onClick={copy}>复制链接</Button>
      </div>
    </div>
    {doc.issues.length > 0 && <details className="inspect-warn"><summary>{doc.issues.length} 个图层含无法在浏览器重合成的效果，相关图层不能单独预览</summary><ul>{doc.issues.map(t => <li key={t}>{t}</li>)}</ul></details>}
    <div className="inspect-body">
      <aside className="inspect-side" aria-label="图层">
        <input className="inspect-search" type="search" placeholder="搜索图层" value={query} onChange={e => setQuery(e.target.value)} />
        <div role="tree">{treeRows(doc.layers, expanded, query).map(({ layer: l, depth }) => {
          const open = !!query || expanded.has(l.id), shown = isVisible(l, scene);
          return <div key={l.id} role="treeitem" aria-selected={l.id === scene.selected} data-layer={l.id} className="inspect-row" style={{ paddingLeft: depth * 12 }}>
            <button className="inspect-icon" disabled={!l.children.length || !!query} aria-label={open ? "折叠" : "展开"}
              onClick={() => setExpanded(prev => { const next = new Set(prev); if (next.has(l.id)) next.delete(l.id); else next.add(l.id); return next; })}>{l.children.length ? (open ? "▾" : "▸") : ""}</button>
            <button className="inspect-name" title={l.name} data-dim={!shown} onClick={() => select(l.id)}>{l.name || "（未命名）"}{l.issue && <em> !</em>}</button>
            <button className="inspect-icon" aria-label={`显隐 ${l.name}`} aria-pressed={shown} disabled={!!scene.solo} onClick={() => toggle(l)}>{shown ? "●" : "○"}</button>
          </div>;
        })}</div>
      </aside>
      <PsdCanvas doc={doc} store={store} scene={scene} onChange={change} onPick={found => { setHits(found); if (found[0]) select(found[0].id); }} />
      <aside className="inspect-side" aria-label="图层详情">
        {selected ? <LayerDetail base={base} layer={selected} solo={scene.solo === selected.id}
          onSolo={() => change({ ...scene, solo: scene.solo === selected.id ? null : selected.id })} onFocus={() => focus(selected)} />
          : <p className="inspect-hint">在左侧或画布上点选图层。</p>}
        {hits && <section>
          <h4>点击处的图层（上 → 下）</h4>
          {hits.length ? hits.map(l => <button key={l.id} className="inspect-link" aria-pressed={l.id === scene.selected} onClick={() => select(l.id)}>{l.name}</button>)
            : <p className="inspect-hint">该处没有不透明像素。</p>}
        </section>}
      </aside>
    </div>
  </div>;
}

/** 单层详情：原始属性 + 独立像素预览，判断边缘、遮挡余量是否够做变形。 */
function LayerDetail({ base, layer, solo, onSolo, onFocus }: { base: string; layer: PsdLayer; solo: boolean; onSolo(): void; onFocus(): void }) {
  const b = layer.bounds;
  const preview = layer.kind === "pixel" && !layer.issue && b.width > 0 && b.height > 0;
  return <section>
    <h4>{layer.name || "（未命名）"}</h4>
    {preview && <div className="layer-preview bg-checker"><img src={`${base}/psd/layer?id=${encodeURIComponent(layer.id)}`} alt={`${layer.name} 单层像素`} /></div>}
    <dl className="inspect-props">
      <dt>类型</dt><dd>{layer.kind === "group" ? `组（${layer.children.length} 项）` : "像素层"}</dd>
      <dt>位置</dt><dd>{b.x}, {b.y}</dd>
      <dt>尺寸</dt><dd>{b.width} × {b.height}</dd>
      <dt>不透明度</dt><dd>{Math.round(layer.opacity * 100)}%</dd>
      <dt>混合</dt><dd>{BLEND[layer.blend] ?? layer.blend}</dd>
      <dt>原始显隐</dt><dd>{layer.visible ? "显示" : "隐藏"}</dd>
      {Object.entries(layer.props).map(([k, v]) => <Fragment key={k}><dt>{PROP[k] ?? k}</dt><dd>{propText(k, v)}</dd></Fragment>)}
      {layer.issue && <><dt>注意</dt><dd className="psd-error">{layer.issue}</dd></>}
    </dl>
    <div className="inspect-actions">
      <Button variant="outline" aria-pressed={solo} onClick={onSolo}>{solo ? "取消单独显示" : "单独显示"}</Button>
      <Button variant="outline" disabled={!b.width} onClick={onFocus}>聚焦</Button>
    </div>
  </section>;
}
