import { deleteDeformer, getDirectChildrenOfDeformers, getParentDeformerId } from '../store/actions/deformer';
import {
  copySelectedKeyform,
  pasteSelectedKeyform,
  reflectSelectedKeyform,
  resetSelectedKeyform,
  synthesizeSelectedCorners,
} from '../store/actions/keyform';
import { deleteMesh } from '../store/actions/mesh';
import { deleteMeshVertices } from '../store/actions/meshTopology';
import { deleteKeyframe } from '../store/actions/motion';
import { stepParameterKey } from '../store/actions/parameter';
import { deletePart } from '../store/actions/part';
import { docStore } from '../store/doc';
import type { EditLevel } from '../store/types';
import { clearSelection, notifyLockedHint, patchSelection, setParamValue, toast, uiStore } from '../store/ui';
import { comboOf, isEditableTarget, keyIdOf, shouldPreventBrowser } from './hotkeys';
import { nudgeSelection } from './viewport/transformOps';
import { viewportApi } from './viewport/Viewport';

export interface KeyDispatchCallbacks {
  onSave?: () => void;
  onCaptureAnnotate?: () => void;
  onToggleFocusMode?: () => void;
}

/** 处理画布 Delete/Backspace 删除选中关键帧或对象（含子节点部件/变形器轻确认）。 */
function handleDeleteKey(): void {
  const ui = uiStore.get();
  if (ui.readOnly || ui.agentLocked) {
    notifyLockedHint();
    return;
  }
  const project = docStore.get();
  if (ui.mode === 'animation' && ui.selectedKeyframe && ui.selectedKeyframe.segIndex >= 0) {
    const clip = project.clips.find((c) => c.id === ui.activeClipId) ?? project.clips[0];
    if (clip) {
      deleteKeyframe(clip.id, ui.selectedKeyframe.curveIndex, ui.selectedKeyframe.segIndex);
      uiStore.patch({ selectedKeyframe: null });
      toast('已删除选中关键帧');
      return;
    }
  }
  if (ui.selection.meshIds.length > 0) {
    // 网格编辑模式下若已选中顶点，Delete/Backspace 仅删除顶点并重剖分，避免误删整张 ArtMesh。
    if (ui.tool === 'meshEdit' && ui.selection.meshIds.length === 1) {
      const meshId = ui.selection.meshIds[0]!;
      const verts = ui.selection.vertices[meshId] ?? [];
      if (verts.length > 0) {
        if (deleteMeshVertices(meshId, verts)) {
          const nextVerts = { ...ui.selection.vertices };
          delete nextVerts[meshId];
          patchSelection({ vertices: nextVerts });
          toast(`已删除 ${verts.length} 个顶点并重剖分`);
        }
        return;
      }
    }
    for (const id of ui.selection.meshIds) deleteMesh(id);
    patchSelection({ meshIds: [], vertices: {} });
    toast(`已删除 ${ui.selection.meshIds.length} 个网格`);
    return;
  }
  if (ui.selection.deformerIds.length > 0) {
    const targetId = ui.selection.deformerIds[0]!;
    const hasKids =
      project.deformers.some((d) => d.parent === targetId) || project.meshes.some((m) => m.parent === targetId);
    if (hasKids && !window.confirm('该变形器包含子节点，删除后子节点将上挂至父级，确认删除？')) return;
    deleteDeformer(targetId);
    patchSelection({ deformerIds: [], latticeIndices: {} });
    toast('已删除变形器');
    return;
  }
  if (ui.selection.partIds.length > 0) {
    const targetId = ui.selection.partIds[0]!;
    const part = project.parts.find((p) => p.id === targetId);
    if (part && part.children.length > 0 && !window.confirm(`部件「${part.name || part.id}」包含子节点，确认删除？`)) {
      return;
    }
    deletePart(targetId);
    patchSelection({ partIds: [] });
    toast('已删除部件');
  }
}

/** 执行单个 Cubism 5.3 快捷键动作，集中维护以保持 App.tsx 紧凑清晰。 */
export function dispatchEditorKey(e: KeyboardEvent, callbacks: KeyDispatchCallbacks): void {
  if (e.isComposing) return;
  if (e.code === 'Space' && viewportApi.controller) viewportApi.controller.spaceDown = true;
  if (e.code === 'KeyB' && viewportApi.controller) viewportApi.controller.bKeyDown = true;

  // 处理 Delete / Backspace 与方向键微调（不进入编辑输入框）
  if (!isEditableTarget(e.target) && !e.ctrlKey && !e.metaKey && !e.altKey) {
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      handleDeleteKey();
      return;
    }
    const lvl = uiStore.get().editLevel;
    const step =
      lvl === 1 ? (e.shiftKey ? 5 : 0.5) : lvl === 3 ? (e.shiftKey ? 20 : 4) : e.shiftKey ? 10 : 1;
    let dx = 0;
    let dy = 0;
    if (e.key === 'ArrowLeft') dx = -step;
    else if (e.key === 'ArrowRight') dx = step;
    else if (e.key === 'ArrowUp') dy = -step;
    else if (e.key === 'ArrowDown') dy = step;
    if (dx !== 0 || dy !== 0) {
      const ui = uiStore.get();
      if (ui.selection.meshIds.length > 0 || ui.selection.deformerIds.length > 0) {
        e.preventDefault();
        if (ui.readOnly || ui.agentLocked) {
          notifyLockedHint();
          return;
        }
        nudgeSelection(ui.selection, dx, dy, ui.paramValues);
      }
      return;
    }
  }

  const combo = comboOf(e);
  if (!combo) return;
  const keyId = keyIdOf(combo);
  if (!keyId) return;

  const hasModifier = e.ctrlKey || e.metaKey || e.altKey;
  if (!hasModifier && isEditableTarget(e.target)) return;
  if (shouldPreventBrowser(keyId) || (keyId === 'togglePlay' && uiStore.get().mode === 'animation')) {
    e.preventDefault();
  }

  const ui = uiStore.get();
  const locked = ui.readOnly || ui.agentLocked;
  switch (keyId) {
    case 'toolSelect':
      uiStore.patch({ tool: 'select' });
      break;
    case 'toolLasso':
      uiStore.patch({ tool: 'lasso' });
      break;
    case 'toolBrush':
      uiStore.patch({ tool: 'brushSelect' });
      break;
    case 'toolDeformPath':
      uiStore.patch({ tool: 'deformPath' });
      break;
    case 'toolMeshEdit':
      uiStore.patch({ tool: ui.tool === 'meshEdit' ? 'select' : 'meshEdit' });
      break;
    case 'toolGlue':
      uiStore.patch({ tool: 'glue' });
      break;
    case 'toolAnnotate':
      uiStore.patch({ tool: 'annotate' });
      break;
    case 'level1':
    case 'level2':
    case 'level3':
      uiStore.patch({ editLevel: Number(keyId.slice(5)) as EditLevel });
      break;
    case 'toggleIndependentBox': {
      const next = !ui.independentBox;
      uiStore.patch({ independentBox: next });
      if (next && ui.selection.meshIds.length === 0 && ui.selection.deformerIds.length === 0) {
        toast('已开启独立绿色变换框，选中网格或变形器后显示');
      }
      break;
    }
    case 'selectParentDeformer': {
      const parentId = getParentDeformerId(docStore.get(), ui.selection.meshIds, ui.selection.deformerIds);
      if (parentId) patchSelection({ deformerIds: [parentId], meshIds: [], partIds: [] });
      break;
    }
    case 'selectChildrenDeformer': {
      const children = getDirectChildrenOfDeformers(docStore.get(), ui.selection.deformerIds);
      if (children.meshIds.length > 0 || children.deformerIds.length > 0) {
        patchSelection({ meshIds: children.meshIds, deformerIds: children.deformerIds });
      }
      break;
    }
    case 'highlightChildren': {
      const children = getDirectChildrenOfDeformers(docStore.get(), ui.selection.deformerIds);
      patchSelection({ highlightedIds: [...children.meshIds, ...children.deformerIds] });
      break;
    }
    case 'deselect':
      clearSelection();
      break;
    case 'copyKeyform':
      if (locked) notifyLockedHint();
      else copySelectedKeyform();
      break;
    case 'pasteKeyform':
      if (locked) notifyLockedHint();
      else pasteSelectedKeyform();
      break;
    case 'resetKeyform':
      if (locked) notifyLockedHint();
      else resetSelectedKeyform();
      break;
    case 'reflectKeyform':
      if (locked) notifyLockedHint();
      else reflectSelectedKeyform();
      break;
    case 'synthesizeCorners':
      if (locked) notifyLockedHint();
      else synthesizeSelectedCorners();
      break;
    case 'prevKey':
    case 'nextKey': {
      if (ui.agentLocked) {
        notifyLockedHint();
        break;
      }
      const paramId = ui.selection.parameterId ?? docStore.get().parameters[0]?.id;
      if (!paramId) break;
      const proj = docStore.get();
      const curVal = ui.paramValues[paramId] ?? proj.parameters.find((p) => p.id === paramId)?.default ?? 0;
      const target = stepParameterKey(
        proj,
        paramId,
        curVal,
        keyId === 'prevKey' ? -1 : 1,
        ui.selection.meshIds,
        ui.selection.deformerIds,
      );
      if (target !== null) setParamValue(paramId, target);
      break;
    }
    case 'focusSelected':
      viewportApi.frameSelection();
      break;
    case 'fitCanvas':
      viewportApi.frame();
      break;
    case 'toggleFocusMode':
      // 弹窗打开时保留 Tab 的默认焦点导航语义，避免快捷键抢占表单操作。
      if (ui.exportDialogOpen || ui.shortcutsOpen || document.querySelector('[role="dialog"]')) break;
      callbacks.onToggleFocusMode?.();
      break;
    case 'zoomIn':
      viewportApi.markUserCamera();
      uiStore.patch({ camera: { ...ui.camera, zoom: Math.min(16, ui.camera.zoom * 1.15) } });
      break;
    case 'zoomOut':
      viewportApi.markUserCamera();
      uiStore.patch({ camera: { ...ui.camera, zoom: Math.max(0.05, ui.camera.zoom / 1.15) } });
      break;
    case 'togglePlay': {
      if (ui.mode !== 'animation') break;
      const clip = docStore.get().clips.find((c) => c.id === ui.activeClipId) ?? docStore.get().clips[0];
      if (!ui.playing && clip && ui.time >= clip.duration - 1e-4) {
        uiStore.patch({ time: 0, playing: true });
      } else {
        uiStore.patch({ playing: !ui.playing });
      }
      break;
    }
    case 'undo':
      if (locked) notifyLockedHint();
      else docStore.undo();
      break;
    case 'redo':
      if (locked) notifyLockedHint();
      else docStore.redo();
      break;
    case 'save':
      if (locked) {
        notifyLockedHint();
        break;
      }
      callbacks.onSave?.();
      toast('已触发保存');
      break;
    case 'shortcuts':
      uiStore.patch({ shortcutsOpen: !ui.shortcutsOpen });
      break;
  }
}
