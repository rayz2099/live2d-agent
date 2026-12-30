import { useCallback, useEffect, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { Copy, Trash2 } from "lucide-react";
import type { DecomposeLayerItem, DecomposeVariantRole } from "./decompose-api";
import type { DecomposeController } from "./decompose-controller";
import {
  LayerContextMenuOverlay,
  LayerCopyNoticePill,
  shouldAllowNativeContextMenu,
  useLayerCopyNotice,
  type LayerContextMenuItem,
  type LayerContextMenuState,
} from "./layer-context-menu";

const ROLE_BADGE: Partial<Record<DecomposeVariantRole, { label: string; cls: string }>> = {
  variant: { label: "变体", cls: "bg-primary-soft text-primary-ink" },
  prop: { label: "道具", cls: "bg-warning-soft text-warning" },
  reference: { label: "参考", cls: "bg-secondary text-muted" },
};

function matchesTreeQuery(node: DecomposeLayerItem, q: string): boolean {
  if (!q) return true;
  const hay = `${node.name} #${node.lyid} ${node.variantRole ?? ""} ${(node.tags ?? []).join(" ")}`.toLowerCase();
  if (hay.includes(q)) return true;
  if (node.children) {
    return node.children.some((child) => matchesTreeQuery(child, q));
  }
  return false;
}

function formatNodeTooltip(item: DecomposeLayerItem): string {
  const parts = [`#${item.lyid} ${item.name}（${item.kind === "group" ? "分组" : "图层"}）`];
  if (item.width !== undefined && item.height !== undefined) {
    const left = item.left ?? 0;
    const top = item.top ?? 0;
    parts.push(`位置 (${left}, ${top}) · 尺寸 ${item.width}×${item.height}`);
  }
  parts.push(`混合 ${item.blendMode} · 不透明度 ${Math.round(item.opacity * 100)}%`);
  if (item.clipping) parts.push("剪贴蒙版");
  return parts.join("\n");
}

/**
 * 递归展示并直接编辑编辑态 PSD 图层树：
 * 基于稳定 lyid 执行显隐切换、内联改名、连通域拆层、烘焙合组与删除操作。
 */
export function DecomposeLayerTree({
  layers,
  ctrl,
}: {
  layers: DecomposeLayerItem[];
  ctrl: DecomposeController;
}) {
  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState<Set<number>>(() => new Set());
  const [editing, setEditing] = useState<{ lyid: number; draft: string } | null>(null);
  const [contextMenu, setContextMenu] = useState<LayerContextMenuState | null>(null);
  const { notice: copyNotice, copyLayerName } = useLayerCopyNotice();
  const closeContextMenu = useCallback(() => setContextMenu(null), []);

  const q = query.trim().toLowerCase();
  const busy = ctrl.busy;

  // 修订或忙碌状态变化时清空旧右键菜单，防止引用已失效的图层节点。
  useEffect(() => {
    setContextMenu(null);
  }, [busy, ctrl.state?.revId]);

  function openNodeContextMenu(e: ReactMouseEvent<HTMLDivElement>, item: DecomposeLayerItem) {
    if (shouldAllowNativeContextMenu(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    ctrl.setSelectedLyid(item.lyid);
    const items: LayerContextMenuItem[] = [
      {
        id: "copy-layer-name",
        label: "复制图层名",
        icon: <Copy size={12} />,
        onSelect: () => void copyLayerName(item.name),
      },
    ];
    if (item.kind === "layer") {
      items.push(
        { id: "sep-inspect", kind: "separator" },
        {
          id: "inspect-single",
          label: "单层检视",
          onSelect: () => {
            ctrl.setSelectedLyid(item.lyid);
            ctrl.setPreviewCandidate(null);
            ctrl.setStageMode("layer");
          },
        },
      );
    }
    items.push(
      { id: "sep-edit", kind: "separator" },
      {
        id: "rename-layer",
        label: "改名",
        disabled: busy,
        disabledReason: busy ? "操作处理中" : undefined,
        onSelect: () => {
          if (busy) return;
          setEditing({ lyid: item.lyid, draft: item.name });
        },
      },
      {
        id: "delete-layer",
        label: "删除",
        danger: true,
        icon: <Trash2 size={12} />,
        disabled: busy,
        disabledReason: busy ? "操作处理中" : undefined,
        onSelect: () => {
          if (busy) return;
          const op = { op: "delete_nodes" as const, lyids: [item.lyid] };
          void ctrl.applyOp(op, `删除 #${item.lyid} ${item.name}`);
        },
      },
    );
    setContextMenu({ x: e.clientX, y: e.clientY, items });
  }

  function toggleCollapse(lyid: number) {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(lyid)) next.delete(lyid);
      else next.add(lyid);
      return next;
    });
  }

  async function commitRename(item: DecomposeLayerItem) {
    if (!editing || editing.lyid !== item.lyid) return;
    const nextName = editing.draft.trim();
    setEditing(null);
    if (!nextName || nextName === item.name) return;
    const op = { op: "rename_node" as const, lyid: item.lyid, name: nextName };
    await ctrl.applyOp(op, `重命名 #${item.lyid} 为 ${nextName}`);
  }

  function renderNodes(nodes: DecomposeLayerItem[], depth: number): ReactNode {
    const out: ReactNode[] = [];
    for (const item of nodes) {
      if (!matchesTreeQuery(item, q)) continue;
      const isGroup = item.kind === "group";
      const isCollapsed = collapsed.has(item.lyid) && !q;
      const isSelected = ctrl.selectedLyid === item.lyid;
      const isHovered = ctrl.hoveredLyid === item.lyid;
      const isEditing = editing?.lyid === item.lyid;
      const roleBadge = item.variantRole ? ROLE_BADGE[item.variantRole] : undefined;
      const indentPx = 6 + depth * 12;

      out.push(
        <div
          key={item.lyid}
          data-selected={isSelected}
          data-hovered={isHovered}
          data-hidden={item.hidden}
          title={formatNodeTooltip(item)}
          onMouseEnter={() => ctrl.setHoveredLyid(item.lyid)}
          onMouseLeave={() => {
            if (ctrl.hoveredLyid === item.lyid) ctrl.setHoveredLyid(null);
          }}
          onContextMenu={(e) => openNodeContextMenu(e, item)}
          className="group border-b border-border/50 last:border-b-0 data-[selected=true]:bg-primary-soft/75 hover:bg-surface"
          style={{ paddingLeft: indentPx }}
        >
          <div className="flex items-center gap-1 py-1 pr-1.5 text-[11px]">
            {isGroup ? (
              <button
                type="button"
                aria-label={isCollapsed ? `展开分组 ${item.name}` : `折叠分组 ${item.name}`}
                className="flex size-4 shrink-0 items-center justify-center rounded border-0 bg-transparent p-0 text-[10px] text-muted hover:bg-accent hover:text-foreground"
                onClick={() => toggleCollapse(item.lyid)}
              >
                {isCollapsed ? "▸" : "▾"}
              </button>
            ) : (
              <span className="inline-block size-4 shrink-0 text-center text-[10px] text-subtle">·</span>
            )}

            <button
              type="button"
              disabled={busy}
              aria-label={`${item.hidden ? "显示" : "隐藏"} ${item.name}`}
              title={item.hidden ? "点击显示" : "点击隐藏"}
              className={`flex h-5 w-5 shrink-0 items-center justify-center rounded border border-border text-[10px] ${
                item.hidden
                  ? "bg-surface text-subtle line-through"
                  : "bg-background font-medium text-foreground hover:border-primary"
              }`}
              onClick={() => {
                const nextHidden = !item.hidden;
                const op = { op: "set_layer_props" as const, lyid: item.lyid, hidden: nextHidden };
                const label = `${nextHidden ? "隐藏" : "显示"} #${item.lyid} ${item.name}`;
                void ctrl.applyOp(op, label);
              }}
            >
              {item.hidden ? "隐" : "显"}
            </button>

            <span className="shrink-0 rounded bg-secondary px-1 py-0.2 font-mono text-[9px] text-muted tabular-nums">
              #{item.lyid}
            </span>

            {isEditing ? (
              <input
                aria-label={`重命名 #${item.lyid}`}
                autoFocus
                className="h-5 min-w-0 flex-1 rounded border border-primary bg-background px-1 text-[11px] text-foreground"
                value={editing.draft}
                onChange={(e) => setEditing({ lyid: item.lyid, draft: e.target.value })}
                onBlur={() => void commitRename(item)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void commitRename(item);
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    setEditing(null);
                  }
                }}
              />
            ) : (
              <button
                type="button"
                className={`min-w-0 flex-1 truncate border-0 bg-transparent p-0 text-left text-[11px] ${
                  item.hidden ? "text-subtle" : isGroup ? "font-semibold text-foreground" : "text-foreground"
                }`}
                onClick={() => ctrl.setSelectedLyid(item.lyid)}
                onDoubleClick={() => setEditing({ lyid: item.lyid, draft: item.name })}
              >
                {isGroup ? `📁 ${item.name}` : item.name}
              </button>
            )}

            {roleBadge && (
              <span className={`shrink-0 rounded px-1 py-0.2 text-[9px] font-medium ${roleBadge.cls}`}>
                {roleBadge.label}
              </span>
            )}
            {item.clipping && (
              <span className="shrink-0 rounded bg-secondary px-1 text-[9px] text-muted">剪贴</span>
            )}
          </div>

          {!isEditing && (
            <div className="flex flex-wrap items-center gap-1 pb-1 pl-5 text-[10px]">
              {!isGroup && (
                <button
                  type="button"
                  className="rounded border border-border bg-background px-1.5 py-0.2 text-muted hover:border-primary hover:text-primary"
                  onClick={() => {
                    ctrl.setSelectedLyid(item.lyid);
                    ctrl.setPreviewCandidate(null);
                    ctrl.setStageMode("layer");
                  }}
                >
                  单层
                </button>
              )}
              <button
                type="button"
                disabled={busy}
                className="rounded border border-border bg-background px-1.5 py-0.2 text-muted hover:border-primary hover:text-foreground disabled:opacity-40"
                onClick={() => setEditing({ lyid: item.lyid, draft: item.name })}
              >
                改名
              </button>
              {!isGroup ? (
                <button
                  type="button"
                  disabled={busy}
                  title="按不透明像素 8 连通域拆分为独立子层"
                  className="rounded border border-border bg-background px-1.5 py-0.2 text-muted hover:border-primary hover:text-primary disabled:opacity-40"
                  onClick={() => {
                    const op = { op: "split_connected" as const, lyid: item.lyid };
                    void ctrl.applyOp(op, `连通域拆层 #${item.lyid} ${item.name}`);
                  }}
                >
                  连通域拆层
                </button>
              ) : (
                <button
                  type="button"
                  disabled={busy}
                  title="将整组及其剪贴/混合效果烘焙合并为单层"
                  className="rounded border border-border bg-background px-1.5 py-0.2 text-muted hover:border-primary hover:text-primary disabled:opacity-40"
                  onClick={() => {
                    const op = { op: "flatten_group" as const, groupLyid: item.lyid };
                    void ctrl.applyOp(op, `烘焙合组 #${item.lyid} ${item.name}`);
                  }}
                >
                  烘焙合组
                </button>
              )}
              <button
                type="button"
                disabled={busy}
                className="rounded border border-border bg-background px-1.5 py-0.2 text-danger/80 hover:border-danger hover:bg-danger-soft hover:text-danger disabled:opacity-40"
                onClick={() => {
                  const op = { op: "delete_nodes" as const, lyids: [item.lyid] };
                  void ctrl.applyOp(op, `删除 #${item.lyid} ${item.name}`);
                }}
              >
                删除
              </button>
            </div>
          )}
        </div>,
      );

      if (isGroup && !isCollapsed && item.children && item.children.length > 0) {
        out.push(renderNodes(item.children, depth + 1));
      }
    }
    return out;
  }

  return (
    <section className="flex flex-col gap-1.5 rounded-lg border border-border bg-background p-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-semibold text-foreground">编辑态 PSD 图层树</span>
        <input
          aria-label="筛选编辑态图层"
          className="h-6 w-[130px] rounded border border-border bg-surface px-1.5 text-[11px] text-foreground"
          placeholder="搜索名称 / #lyid"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>
      <div
        className="max-h-[240px] overflow-auto rounded border border-border/80 bg-background"
        onMouseLeave={() => ctrl.setHoveredLyid(null)}
      >
        {layers.length === 0 ? (
          <div className="p-3 text-center text-[11px] text-muted">当前文档暂无图层</div>
        ) : (
          renderNodes(layers, 0)
        )}
      </div>
      <LayerContextMenuOverlay state={contextMenu} onClose={closeContextMenu} />
      <LayerCopyNoticePill notice={copyNotice} />
    </section>
  );
}
