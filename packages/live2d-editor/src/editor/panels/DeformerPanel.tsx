import { Box, ChevronDown, ChevronRight, Eye, EyeOff, Layers, RotateCw, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { deleteDeformer, updateDeformer } from '../../store/actions/deformer';
import { deleteMesh, updateMesh } from '../../store/actions/mesh';
import { useProject } from '../../store/doc';
import { patchSelection, toast, useUi } from '../../store/ui';
import { openContextMenu } from '../contextMenu';

/** 变形器树面板：展示 Warp / Rotation 嵌套层级及其挂载的 ArtMesh。 */
export function DeformerPanel() {
  const project = useProject();
  const selection = useUi((s) => s.selection);
  const readOnly = useUi((s) => s.readOnly);
  const agentLocked = useUi((s) => s.agentLocked);
  const locked = readOnly || agentLocked;
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [filter, setFilter] = useState('');

  const lower = filter.trim().toLowerCase();
  const defByParent = new Map<string | null, typeof project.deformers>();
  for (const def of project.deformers) {
    const key = def.parent ?? null;
    const list = defByParent.get(key) ?? [];
    list.push(def);
    defByParent.set(key, list);
  }
  const meshByParent = new Map<string | null, typeof project.meshes>();
  for (const mesh of project.meshes) {
    const key = mesh.parent ?? null;
    const list = meshByParent.get(key) ?? [];
    list.push(mesh);
    meshByParent.set(key, list);
  }

  const toggleCollapse = (id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const renderDeformer = (defId: string, depth: number, visited: Set<string>) => {
    if (visited.has(defId)) return null;
    const def = project.deformers.find((item) => item.id === defId);
    if (!def) return null;
    const nextVisited = new Set(visited);
    nextVisited.add(defId);

    const isOpen = !collapsed.has(defId);
    const childDefs = (defByParent.get(defId) ?? [])
      .map((child) => renderDeformer(child.id, depth + 1, nextVisited))
      .filter(Boolean);
    const childMeshes = (meshByParent.get(defId) ?? [])
      .filter((mesh) => !lower || mesh.name.toLowerCase().includes(lower) || mesh.id.toLowerCase().includes(lower))
      .map((mesh) => renderMeshRow(mesh, depth + 1));
    const matches = !lower || def.name.toLowerCase().includes(lower) || def.id.toLowerCase().includes(lower);
    if (!matches && childDefs.length === 0 && childMeshes.length === 0) return null;

    const isSelected = selection.deformerIds.includes(def.id);
    const isHighlight = selection.highlightedIds.includes(def.id);
    const hasChildren = (defByParent.get(defId)?.length ?? 0) + (meshByParent.get(defId)?.length ?? 0) > 0;
    const isWarp = def.kind === 'warp';

    return (
      <div key={def.id}>
        <div
          className={`l2d-tree-row ${isWarp ? 'is-warp' : 'is-rotation'}${isSelected ? ' is-selected' : ''}${isHighlight ? ' is-highlight' : ''}`}
          style={{ paddingLeft: 6 + depth * 14 }}
          onClick={(e) => {
            const multi = e.ctrlKey || e.metaKey || e.shiftKey;
            patchSelection({
              deformerIds: multi ? toggleId(selection.deformerIds, def.id) : [def.id],
              meshIds: multi ? selection.meshIds : [],
              partIds: multi ? selection.partIds : [],
              glueId: null,
            });
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!selection.deformerIds.includes(def.id)) {
              patchSelection({ deformerIds: [def.id], meshIds: [], partIds: [], glueId: null });
            }
            openContextMenu({
              scope: 'deformer-item',
              clientX: e.clientX,
              clientY: e.clientY,
              targetKind: 'deformer',
              targetId: def.id,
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
              toggleCollapse(def.id);
            }}
          >
            {hasChildren ? (isOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />) : null}
          </button>
          {isWarp ? <Box size={12} color="var(--l2d-warp-purple)" /> : <RotateCw size={12} color="var(--l2d-accent-cyan)" />}
          <span className="l2d-tree-name" title={`${def.name} (${def.id})`}>
            {def.name || def.id}
          </span>
          <span className="l2d-tree-badge">{isWarp ? `${def.rows}×${def.columns}` : `${def.baseAngle.toFixed(0)}°`}</span>
          <button
            type="button"
            className="l2d-btn l2d-btn-sm l2d-btn-ghost l2d-btn-icon"
            style={{ width: 18, height: 18 }}
            disabled={locked}
            onClick={(e) => {
              e.stopPropagation();
              if (locked) return;
              updateDeformer(def.id, { visible: !def.visible });
            }}
          >
            {def.visible ? <Eye size={11} /> : <EyeOff size={11} color="var(--l2d-text-dim)" />}
          </button>
          <button
            type="button"
            className="l2d-btn l2d-btn-sm l2d-btn-ghost l2d-btn-icon"
            style={{ width: 18, height: 18 }}
            disabled={locked}
            title={`删除变形器 ${def.name || def.id}`}
            onClick={(e) => {
              e.stopPropagation();
              if (locked) return;
              if (hasChildren && !window.confirm(`变形器「${def.name || def.id}」包含子节点，删除后将上挂至父级，确认删除？`)) {
                return;
              }
              deleteDeformer(def.id);
              if (selection.deformerIds.includes(def.id)) {
                const nextLat = { ...selection.latticeIndices };
                delete nextLat[def.id];
                patchSelection({ deformerIds: selection.deformerIds.filter((id) => id !== def.id), latticeIndices: nextLat });
              }
              toast(`已删除变形器「${def.name || def.id}」`);
            }}
          >
            <Trash2 size={10} />
          </button>
        </div>
        {isOpen && (
          <>
            {childDefs}
            {childMeshes}
          </>
        )}
      </div>
    );
  };

  const renderMeshRow = (mesh: typeof project.meshes[number], depth: number) => {
    const isSelected = selection.meshIds.includes(mesh.id);
    const isHighlight = selection.highlightedIds.includes(mesh.id);
    return (
      <div
        key={`dm:${mesh.id}`}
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
            scope: 'deformer-item',
            clientX: e.clientX,
            clientY: e.clientY,
            targetKind: 'mesh',
            targetId: mesh.id,
            readOnly,
            agentLocked,
          });
        }}
      >
        <Layers size={11} color="var(--l2d-accent-cyan)" />
        <span className="l2d-tree-name" title={mesh.id}>
          {mesh.name || mesh.id}
        </span>
        <button
          type="button"
          className="l2d-btn l2d-btn-sm l2d-btn-ghost l2d-btn-icon"
          style={{ width: 18, height: 18 }}
          disabled={locked}
          onClick={(e) => {
            e.stopPropagation();
            if (locked) return;
            updateMesh(mesh.id, { visible: !mesh.visible });
          }}
        >
          {mesh.visible ? <Eye size={10} /> : <EyeOff size={10} color="var(--l2d-text-dim)" />}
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

  const roots = defByParent.get(null) ?? [];
  const rootMeshes = (meshByParent.get(null) ?? []).filter(
    (m) => !lower || m.name.toLowerCase().includes(lower) || m.id.toLowerCase().includes(lower),
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <div className="l2d-row" style={{ marginBottom: 6 }}>
        <input
          className="l2d-input"
          value={filter}
          placeholder="筛选变形器…"
          onChange={(e) => setFilter(e.target.value)}
        />
      </div>
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
        {roots.map((def) => renderDeformer(def.id, 0, new Set()))}
        {rootMeshes.map((mesh) => renderMeshRow(mesh, 0))}
        {roots.length === 0 && rootMeshes.length === 0 && (
          <div className="l2d-muted" style={{ padding: 8 }}>暂无变形器</div>
        )}
      </div>
    </div>
  );
}

function toggleId(list: string[], id: string): string[] {
  return list.includes(id) ? list.filter((item) => item !== id) : [...list, id];
}
