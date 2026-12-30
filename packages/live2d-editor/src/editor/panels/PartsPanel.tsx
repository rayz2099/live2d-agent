import { ChevronDown, ChevronRight, Eye, EyeOff, Folder, FolderPlus, Layers, Lock, Shield, Trash2, Unlock } from 'lucide-react';
import { useState } from 'react';
import type { ChildRef, Live2dProject } from '../../core/model';
import { createPart, deletePart, updatePart } from '../../store/actions/part';
import { deleteMesh, updateMesh } from '../../store/actions/mesh';
import { useProject } from '../../store/doc';
import { patchSelection, toast, useUi } from '../../store/ui';
import { openContextMenu } from '../contextMenu';

/** 部件层级面板：按 rootChildren 树状展示 Part 与 ArtMesh，支持隔离组标记与可见性切换。 */
export function PartsPanel() {
  const project = useProject();
  const selection = useUi((s) => s.selection);
  const readOnly = useUi((s) => s.readOnly);
  const agentLocked = useUi((s) => s.agentLocked);
  const locked = readOnly || agentLocked;
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [filter, setFilter] = useState('');

  const lower = filter.trim().toLowerCase();
  const partMap = new Map(project.parts.map((p) => [p.id, p]));
  const meshMap = new Map(project.meshes.map((m) => [m.id, m]));

  const toggleCollapse = (id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleAddPart = () => {
    if (locked) return;
    const parentId = selection.partIds[0] ?? null;
    const id = createPart('新建部件', parentId);
    patchSelection({ partIds: [id], meshIds: [], deformerIds: [] });
  };

  const matchesFilter = (name: string, id: string) =>
    !lower || name.toLowerCase().includes(lower) || id.toLowerCase().includes(lower);

  const renderNode = (ref: ChildRef, depth: number, visited: Set<string>) => {
    if (visited.has(`${ref.kind}:${ref.id}`)) return null;
    const nextVisited = new Set(visited);
    nextVisited.add(`${ref.kind}:${ref.id}`);

    if (ref.kind === 'part') {
      const part = partMap.get(ref.id);
      if (!part) return null;
      const isSelected = selection.partIds.includes(part.id);
      const isHighlight = selection.highlightedIds.includes(part.id);
      const isOpen = !collapsed.has(part.id);
      const childNodes = part.children.map((child) => renderNode(child, depth + 1, nextVisited)).filter(Boolean);
      if (lower && !matchesFilter(part.name, part.id) && childNodes.length === 0) return null;

      return (
        <div key={`p:${part.id}`}>
          <div
            className={`l2d-tree-row${isSelected ? ' is-selected' : ''}${isHighlight ? ' is-highlight' : ''}`}
            style={{ paddingLeft: 6 + depth * 14 }}
            onClick={(e) => {
              const multi = e.ctrlKey || e.metaKey || e.shiftKey;
              patchSelection({
                partIds: multi ? toggleId(selection.partIds, part.id) : [part.id],
                meshIds: multi ? selection.meshIds : [],
                deformerIds: multi ? selection.deformerIds : [],
                glueId: null,
              });
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              if (!selection.partIds.includes(part.id)) {
                patchSelection({ partIds: [part.id], meshIds: [], deformerIds: [], glueId: null });
              }
              openContextMenu({
                scope: 'part-item',
                clientX: e.clientX,
                clientY: e.clientY,
                targetKind: 'part',
                targetId: part.id,
                readOnly,
                agentLocked,
              });
            }}
          >
            <button
              type="button"
              className="l2d-btn l2d-btn-sm l2d-btn-ghost l2d-btn-icon"
              style={{ width: 16, height: 16 }}
              onClick={(e) => {
                e.stopPropagation();
                toggleCollapse(part.id);
              }}
            >
              {part.children.length > 0 ? (
                isOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />
              ) : null}
            </button>
            <Folder size={13} color="var(--l2d-warn-amber)" />
            <span className="l2d-tree-name" title={`${part.name} (${part.id})`}>
              {part.name || part.id}
            </span>
            {part.groupMode === 'ISOLATED' && (
              <span className="l2d-tree-badge" title="Cubism 5.3 离屏隔离分组" style={{ color: 'var(--l2d-warp-purple)' }}>
                <Shield size={9} style={{ verticalAlign: 'middle' }} /> 隔离
              </span>
            )}
            <button
              type="button"
              className="l2d-btn l2d-btn-sm l2d-btn-ghost l2d-btn-icon"
              style={{ width: 18, height: 18 }}
              disabled={locked}
              title={part.visible ? '隐藏部件' : '显示部件'}
              onClick={(e) => {
                e.stopPropagation();
                if (locked) return;
                updatePart(part.id, { visible: !part.visible });
              }}
            >
              {part.visible ? <Eye size={11} /> : <EyeOff size={11} color="var(--l2d-text-dim)" />}
            </button>
            <button
              type="button"
              className="l2d-btn l2d-btn-sm l2d-btn-ghost l2d-btn-icon"
              style={{ width: 18, height: 18 }}
              disabled={locked}
              title={part.selectable ? '锁定部件' : '解锁部件'}
              onClick={(e) => {
                e.stopPropagation();
                if (locked) return;
                updatePart(part.id, { selectable: !part.selectable });
              }}
            >
              {part.selectable ? <Unlock size={10} /> : <Lock size={10} color="var(--l2d-warn-amber)" />}
            </button>
            <button
              type="button"
              className="l2d-btn l2d-btn-sm l2d-btn-ghost l2d-btn-icon"
              style={{ width: 18, height: 18 }}
              disabled={locked}
              title={`删除部件 ${part.name || part.id}`}
              onClick={(e) => {
                e.stopPropagation();
                if (locked) return;
                if (part.children.length > 0 && !window.confirm(`部件「${part.name || part.id}」包含子节点，确认删除？`)) {
                  return;
                }
                deletePart(part.id);
                if (selection.partIds.includes(part.id)) {
                  patchSelection({ partIds: selection.partIds.filter((id) => id !== part.id) });
                }
                toast(`已删除部件「${part.name || part.id}」`);
              }}
            >
              <Trash2 size={10} />
            </button>
          </div>
          {isOpen && childNodes}
        </div>
      );
    }

    const mesh = meshMap.get(ref.id);
    if (!mesh) return null;
    if (!matchesFilter(mesh.name, mesh.id)) return null;
    const isSelected = selection.meshIds.includes(mesh.id);
    const isHighlight = selection.highlightedIds.includes(mesh.id);
    return (
      <div
        key={`m:${mesh.id}`}
        className={`l2d-tree-row${isSelected ? ' is-selected' : ''}${isHighlight ? ' is-highlight' : ''}`}
        style={{ paddingLeft: 22 + depth * 14 }}
        onClick={(e) => {
          const multi = e.ctrlKey || e.metaKey || e.shiftKey;
          patchSelection({
            meshIds: multi ? toggleId(selection.meshIds, mesh.id) : [mesh.id],
            deformerIds: multi ? selection.deformerIds : [],
            partIds: multi ? selection.partIds : [],
            glueId: null,
          });
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          if (!selection.meshIds.includes(mesh.id)) {
            patchSelection({ meshIds: [mesh.id], deformerIds: [], partIds: [], glueId: null });
          }
          openContextMenu({
            scope: 'part-item',
            clientX: e.clientX,
            clientY: e.clientY,
            targetKind: 'mesh',
            targetId: mesh.id,
            readOnly,
            agentLocked,
          });
        }}
      >
        <Layers size={12} color="var(--l2d-accent-cyan)" />
        <span className="l2d-tree-name" title={`${mesh.name} (${mesh.id})`}>
          {mesh.name || mesh.id}
        </span>
        {mesh.maskedBy.length > 0 && (
          <span className="l2d-tree-badge" title="存在裁剪蒙版">
            M{mesh.invertMask ? '!' : ''}
          </span>
        )}
        <span className="l2d-tree-badge" title="绘制顺序">
          {mesh.drawOrder}
        </span>
        <button
          type="button"
          className="l2d-btn l2d-btn-sm l2d-btn-ghost l2d-btn-icon"
          style={{ width: 18, height: 18 }}
          disabled={locked}
          title={mesh.visible ? '隐藏网格' : '显示网格'}
          onClick={(e) => {
            e.stopPropagation();
            if (locked) return;
            updateMesh(mesh.id, { visible: !mesh.visible });
          }}
        >
          {mesh.visible ? <Eye size={11} /> : <EyeOff size={11} color="var(--l2d-text-dim)" />}
        </button>
        <button
          type="button"
          className="l2d-btn l2d-btn-sm l2d-btn-ghost l2d-btn-icon"
          style={{ width: 18, height: 18 }}
          disabled={locked}
          title={`删除网格 ${mesh.name || mesh.id}`}
          onClick={(e) => {
            e.stopPropagation();
            if (locked) return;
            deleteMesh(mesh.id);
            if (selection.meshIds.includes(mesh.id)) {
              const nextVerts = { ...selection.vertices };
              delete nextVerts[mesh.id];
              patchSelection({ meshIds: selection.meshIds.filter((id) => id !== mesh.id), vertices: nextVerts });
            }
            toast(`已删除网格「${mesh.name || mesh.id}」`);
          }}
        >
          <Trash2 size={10} />
        </button>
      </div>
    );
  };

  // 若 rootChildren 为空但存在游离网格/部件，仍兜底列出避免画师误以为模型丢失
  const roots = resolveRootRefs(project);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <div className="l2d-row" style={{ marginBottom: 6 }}>
        <input
          className="l2d-input"
          value={filter}
          placeholder="筛选部件 / 网格…"
          onChange={(e) => setFilter(e.target.value)}
        />
        <button
          type="button"
          className="l2d-btn l2d-btn-icon"
          disabled={locked}
          title="新建部件"
          onClick={handleAddPart}
        >
          <FolderPlus size={13} />
        </button>
      </div>
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
        {roots.map((ref) => renderNode(ref, 0, new Set()))}
        {roots.length === 0 && <div className="l2d-muted" style={{ padding: 8 }}>暂无部件或网格</div>}
      </div>
    </div>
  );
}

function resolveRootRefs(project: Live2dProject): ChildRef[] {
  if (project.rootChildren.length > 0) return project.rootChildren;
  const refs: ChildRef[] = [];
  for (const part of project.parts) refs.push({ kind: 'part', id: part.id });
  for (const mesh of project.meshes) refs.push({ kind: 'mesh', id: mesh.id });
  return refs;
}

function toggleId(list: string[], id: string): string[] {
  return list.includes(id) ? list.filter((item) => item !== id) : [...list, id];
}
