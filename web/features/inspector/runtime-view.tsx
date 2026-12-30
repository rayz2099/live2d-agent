import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import type { Asset } from "../../../src/library/inspect";
import type { InspectView, RuntimeKind, RuntimeNode, RuntimeSnapshot } from "../../../src/inspection/types";
import { mountAssetPlayer, type Player } from "../../players/asset-player";
import { Button } from "../../shared/ui/button";
import { paramIdLabel } from "../workbench/param-names";
import { copyLink, readView, writeView } from "./link";
import { MeshPreview } from "./mesh-preview";

type Tab = "params" | RuntimeKind;
/** 面板分组沿用各编辑器简体中文版的叫法，画师不用再翻译概念。 */
const TABS: Record<"live2d" | "spine", [Tab, string][]> = {
  live2d: [["params", "参数"], ["part", "部件"], ["deformer", "变形器"], ["drawable", "图形网格"]],
  spine: [["bone", "骨骼"], ["slot", "插槽"], ["attachment", "附件"], ["constraint", "约束"], ["animation", "动画"]],
};
/** 仅供覆盖层画骨骼/高亮定位用的内部字段，对画师没有阅读价值。 */
const HIDDEN = new Set(["a", "c", "deformerId"]);
interface RuntimeScene { mode: "play" | "inspect"; tab: Tab; selected: string | null; mesh: boolean; bones: boolean }

function restore(format: "live2d" | "spine"): RuntimeScene {
  const raw = readView<RuntimeScene>();
  const tabs = TABS[format].map(t => t[0]);
  return { mode: raw.mode === "inspect" ? "inspect" : "play", tab: tabs.includes(raw.tab as Tab) ? raw.tab as Tab : tabs[0]!,
    selected: typeof raw.selected === "string" ? raw.selected : null, mesh: raw.mesh === true, bones: raw.bones !== false };
}

/** 同类节点按父子关系缩进（部件树、骨骼树），其余类型平铺。 */
function rows(nodes: RuntimeNode[], kind: RuntimeKind, query: string) {
  const list = nodes.filter(n => n.kind === kind);
  const byId = new Map(list.map(n => [n.id, n]));
  const depth = (n: RuntimeNode): number => n.parentId && byId.has(n.parentId) ? depth(byId.get(n.parentId)!) + 1 : 0;
  const q = query.trim().toLocaleLowerCase();
  return list.filter(n => n.name.toLocaleLowerCase().includes(q)).map(n => ({ node: n, depth: q ? 0 : depth(n) }));
}

/**
 * 运行包检查：「播放」看动作 / 物理 / 表情成品效果；「结构」暂停在默认姿态，
 * 查看部件、网格、骨骼，并拖动参数预览关键形（只改内存，不写文件）。
 */
export function RuntimeView({ asset }: { asset: Asset }) {
  const format = asset.kind === "spine" ? "spine" : "live2d";
  const [scene, setScene] = useState<RuntimeScene>(() => restore(format));
  const [snapshot, setSnapshot] = useState<RuntimeSnapshot | null>(null);
  const [params, setParams] = useState<Record<number, number>>({});
  const [query, setQuery] = useState("");
  const [message, setMessage] = useState("");
  const host = useRef<HTMLDivElement>(null);
  const player = useRef<Player | null>(null);
  const live = useRef(scene); live.current = scene;
  const snapshotRef = useRef(snapshot); snapshotRef.current = snapshot;
  const change = (next: RuntimeScene) => { setScene(next); writeView(next); };
  const view = (s: RuntimeScene): InspectView => ({ selected: s.selected, mesh: s.mesh, bones: s.bones });

  useEffect(() => {
    let alive = true;
    setSnapshot(null); setParams({});
    const bridge = scene.mode === "inspect" ? {
      publish: (s: RuntimeSnapshot) => { if (alive) setSnapshot(s); },
      select: (id: string | null) => {
        if (!alive) return;
        const node = id ? snapshotRef.current?.nodes.find(n => n.id === id) : null;
        const next = { ...live.current, selected: id, tab: node ? node.kind : live.current.tab };
        setScene(next); writeView(next);
      },
    } : undefined;
    mountAssetPlayer(host.current!, asset, bridge).then(p => {
      if (!alive) { p.destroy(); return; }
      player.current = p;
      p.update(view(live.current));
    });
    return () => { alive = false; player.current?.destroy(); player.current = null; };
  }, [asset, scene.mode]);
  useEffect(() => { player.current?.update(view(scene)); }, [scene.selected, scene.mesh, scene.bones]);
  useEffect(() => { if (!message) return; const t = setTimeout(() => setMessage(""), 2000); return () => clearTimeout(t); }, [message]);

  const selected = snapshot?.nodes.find(n => n.id === scene.selected);
  const mesh = selected && snapshot?.meshes.find(m => m.nodeId === selected.id);
  const list = useMemo(() => snapshot && scene.tab !== "params" ? rows(snapshot.nodes, scene.tab, query) : [], [snapshot, scene.tab, query]);
  const inspect = scene.mode === "inspect";
  const setParam = (index: number, value: number) => { setParams(p => ({ ...p, [index]: value })); player.current?.setParam(index, value); };
  const setPartOpacity = (index: number, value: number) => { player.current?.setPartOpacity(index, value); };

  return <div className="inspector">
    <div className="inspect-toolbar">
      <div className="inspect-seg" role="group" aria-label="模式">
        <Button variant="outline" aria-pressed={!inspect} onClick={() => change({ ...scene, mode: "play" })}>播放</Button>
        <Button variant="outline" aria-pressed={inspect} onClick={() => change({ ...scene, mode: "inspect" })}>结构</Button>
      </div>
      {inspect && <>
        <label><input type="checkbox" checked={scene.mesh} onChange={e => change({ ...scene, mesh: e.target.checked })} /> 全部网格</label>
        {format === "spine" && <label><input type="checkbox" checked={scene.bones} onChange={e => change({ ...scene, bones: e.target.checked })} /> 骨骼</label>}
      </>}
      <span className="grow" />
      {message && <span role="status">{message}</span>}
      <Button variant="outline" onClick={() => copyLink(scene).then(() => setMessage("已复制链接")).catch(() => setMessage("复制失败，请直接复制地址栏"))}>复制链接</Button>
    </div>
    <div className={inspect ? "inspect-body" : "inspect-body play"}>
      {inspect && <aside className="inspect-side" aria-label="结构">
        <nav className="inspect-tabs">{TABS[format].map(([key, label]) =>
          <button key={key} aria-pressed={scene.tab === key} onClick={() => change({ ...scene, tab: key })}>{label}</button>)}</nav>
        {!snapshot ? <p className="inspect-hint" role="status">正在读取结构…</p> : scene.tab === "params" ? <>
          <div className="inspect-actions"><Button variant="outline" onClick={() => { setParams({}); player.current?.resetParams(); }}>全部归位</Button></div>
          {snapshot.params.map(p => {
            const value = params[p.index] ?? p.value;
            const label = p.name && p.name !== p.id ? p.name : paramIdLabel(p.id);
            const display = p.group ? `${p.group} / ${label}` : label;
            const bindInfo = typeof p.bindings === "number" ? ` · ${p.bindings}处绑定` : "";
            const tip = `${display}（${p.id}）${bindInfo}`;
            const valText = typeof p.bindings === "number" ? `${p.bindings}绑 · ${value.toFixed(2)}` : value.toFixed(2);
            return <label key={p.id} className="inspect-param">
              <span title={tip}>{display}</span><output title={tip}>{valText}</output>
              <input type="range" min={p.min} max={p.max} step={(p.max - p.min) / 200 || 0.01} value={value}
                onChange={e => setParam(p.index, Number(e.target.value))} onDoubleClick={() => setParam(p.index, p.default)} />
            </label>;
          })}
          {!snapshot.params.length && <p className="inspect-hint">没有参数。</p>}
        </> : <>
          <input className="inspect-search" type="search" placeholder="搜索" value={query} onChange={e => setQuery(e.target.value)} />
          <div role="listbox">{list.map(({ node, depth }) => {
            const isPart = scene.tab === "part" && format === "live2d" && node.id.startsWith("part:");
            const partIndex = isPart ? Number(node.id.slice(5)) : -1;
            const opacityVal = typeof node.props["不透明度"] === "number" ? node.props["不透明度"] : 1;
            const visibleNow = opacityVal > 0;
            const editorHidden = node.props["原工程隐藏"] === true;
            const dimmed = !visibleNow || node.props["可见"] === false;
            const suffix = editorHidden ? <em> [原隐藏]</em> : null;
            if (isPart) {
              return <div key={node.id} className="inspect-row" role="option" aria-selected={node.id === scene.selected}
                style={{ paddingLeft: 4 + depth * 12 }}>
                <button type="button" className="inspect-icon" title={visibleNow ? "隐藏该部件" : "显示该部件"}
                  aria-pressed={visibleNow} onClick={() => setPartOpacity(partIndex, visibleNow ? 0 : 1)}>
                  {visibleNow ? "👁" : "·"}
                </button>
                <button type="button" className="inspect-name" data-dim={dimmed || undefined}
                  onClick={() => change({ ...scene, selected: node.id })}>{node.name}{suffix}</button>
              </div>;
            }
            return <button key={node.id} role="option" aria-selected={node.id === scene.selected}
              className="inspect-link" style={{ paddingLeft: 8 + depth * 12 }} onClick={() => change({ ...scene, selected: node.id })}>{node.name}</button>;
          })}</div>
          {!list.length && <p className="inspect-hint">没有匹配项。</p>}
        </>}
      </aside>}
      <div className="runtime-stage" ref={host} />
      {inspect && <aside className="inspect-side" aria-label="详情">
        {selected ? <section>
          <h4>{selected.name}</h4>
          {mesh && snapshot!.textures[mesh.texture] && <MeshPreview mesh={mesh} texture={snapshot!.textures[mesh.texture]!} flipV={format === "live2d"} />}
          <dl className="inspect-props">{Object.entries(selected.props).filter(([k]) => !HIDDEN.has(k)).map(([k, v]) =>
            <Fragment key={k}><dt>{k}</dt><dd>{typeof v === "number" ? Math.round(v * 1000) / 1000 : v === true ? "是" : v === false ? "否" : String(v)}</dd></Fragment>)}</dl>
        </section> : <p className="inspect-hint">在左侧列表或画面上点选；同一位置再次点击会切到下层。</p>}
        {snapshot?.notes.map(n => <p key={n} className="inspect-hint">{n}</p>)}
      </aside>}
    </div>
  </div>;
}
