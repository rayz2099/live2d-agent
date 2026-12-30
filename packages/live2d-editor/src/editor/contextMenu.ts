/**
 * 可扩展上下文菜单注册表（SPI）与菜单状态 store。
 *
 * 屏蔽编辑器内浏览器原生右键菜单（输入框/文本选区/data-allow-native-contextmenu 除外），
 * 并提供按 scope 与 priority 合并的注册接口，方便后续功能与宿主工作台直接挂载右键动作。
 */

import { useSyncExternalStore } from 'react';
import {
  createParentRotation,
  createParentWarp,
  deleteDeformer,
  getDirectChildrenOfDeformers,
  getParentDeformerId,
  updateDeformer,
} from '../store/actions/deformer';
import {
  copySelectedKeyform,
  pasteSelectedKeyform,
  resetSelectedKeyform,
} from '../store/actions/keyform';
import { deleteMesh, updateMesh } from '../store/actions/mesh';
import { deletePart, updatePart } from '../store/actions/part';
import { docStore } from '../store/doc';
import { patchSelection, toast, toggleViewFlag, uiStore } from '../store/ui';
import { bindingOf } from './hotkeys';
import { viewportApi } from './viewport/Viewport';

export type ContextMenuScope = 'canvas' | 'part-item' | 'deformer-item';

export interface ContextMenuContext {
  scope: ContextMenuScope;
  clientX: number;
  clientY: number;
  worldPos?: [number, number] | null;
  targetKind?: 'mesh' | 'deformer' | 'part' | null;
  targetId?: string | null;
  readOnly: boolean;
  agentLocked: boolean;
}

export type ContextMenuItem =
  | {
      id: string;
      kind: 'separator';
      group?: string;
    }
  | {
      id: string;
      kind?: 'action';
      label: string;
      shortcut?: string;
      checked?: boolean;
      danger?: boolean;
      disabled?: boolean;
      disabledReason?: string;
      group?: string;
      onSelect: () => void;
    };

export interface ContextMenuProvider {
  id: string;
  scopes: ContextMenuScope[];
  priority?: number;
  getItems: (ctx: ContextMenuContext) => ContextMenuItem[];
}

export interface ActiveContextMenuState {
  ctx: ContextMenuContext;
  items: ContextMenuItem[];
}

const providers = new Map<string, ContextMenuProvider>();
let activeMenu: ActiveContextMenuState | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const fn of listeners) fn();
}

/** 仅输入框、可编辑区域或显式标注 data-allow-native-contextmenu 的节点保留浏览器原生右键（兼容 Text 节点与 Shadow DOM）。 */
export function shouldAllowNativeContextMenu(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  let node: Node | null = target as Node;
  while (node) {
    if (node.nodeType === 1) {
      const el = node as Element;
      const tag = el.tagName?.toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
      if (el.getAttribute('data-allow-native-contextmenu') === 'true') return true;
      if (el.hasAttribute('contenteditable')) {
        const val = (el.getAttribute('contenteditable') ?? '').trim().toLowerCase();
        if (val !== 'false') return true;
      }
    }
    const parent: Node | null = node.parentNode;
    if (parent) {
      node = parent;
      continue;
    }
    // 跨 ShadowRoot 边界继续向上检查宿主节点。
    const host: Element | undefined = (node as ShadowRoot).host;
    node = host ? host : null;
  }
  return false;
}

/** 注册上下文菜单提供方，返回注销函数。 */
export function registerContextMenuProvider(provider: ContextMenuProvider): () => void {
  providers.set(provider.id, provider);
  return () => {
    if (providers.get(provider.id) === provider) {
      providers.delete(provider.id);
    }
  };
}

/** 注销指定 ID 的上下文菜单提供方。 */
export function unregisterContextMenuProvider(id: string): void {
  providers.delete(id);
}

/** 按 scope 与 priority 合并全部提供方返回的菜单项，隔离重复 ID 并折叠多余分隔线。 */
export function resolveContextMenuItems(ctx: ContextMenuContext): ContextMenuItem[] {
  const ordered = [...providers.values()]
    .filter((p) => p.scopes.includes(ctx.scope))
    .sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100));

  const seenIds = new Set<string>();
  const allocId = (providerId: string, rawId: string): string => {
    if (!seenIds.has(rawId)) {
      seenIds.add(rawId);
      return rawId;
    }
    const base = `${providerId}:${rawId}`;
    let candidate = base;
    let seq = 2;
    while (seenIds.has(candidate)) {
      candidate = `${base}#${seq++}`;
    }
    seenIds.add(candidate);
    return candidate;
  };

  const merged: ContextMenuItem[] = [];
  for (const p of ordered) {
    const items = p.getItems(ctx);
    if (items.length === 0) continue;
    if (merged.length > 0 && merged[merged.length - 1]?.kind !== 'separator') {
      merged.push({ id: allocId(p.id, `sep:${p.id}`), kind: 'separator' });
    }
    for (const item of items) {
      merged.push({ ...item, id: allocId(p.id, item.id) });
    }
  }

  const clean: ContextMenuItem[] = [];
  for (const item of merged) {
    if (item.kind === 'separator') {
      if (clean.length === 0 || clean[clean.length - 1]?.kind === 'separator') continue;
    }
    clean.push(item);
  }
  if (clean[clean.length - 1]?.kind === 'separator') clean.pop();
  return clean;
}

export function openContextMenu(ctx: ContextMenuContext): void {
  const items = resolveContextMenuItems(ctx);
  if (items.length === 0) {
    closeContextMenu();
    return;
  }
  activeMenu = { ctx, items };
  emit();
}

export function closeContextMenu(): void {
  if (!activeMenu) return;
  activeMenu = null;
  emit();
}

export function getActiveContextMenu(): ActiveContextMenuState | null {
  return activeMenu;
}

export function useContextMenu(): ActiveContextMenuState | null {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => activeMenu,
    () => activeMenu,
  );
}

// ---- 内置核心上下文菜单提供方 ----

function closeIfLockChanged(): void {
  if (!activeMenu) return;
  const ui = uiStore.get();
  if (ui.readOnly !== activeMenu.ctx.readOnly || ui.agentLocked !== activeMenu.ctx.agentLocked) {
    closeContextMenu();
  }
}

uiStore.subscribe(closeIfLockChanged);

function guardWrite(fn: () => void): () => void {
  return () => {
    // 即使外部持有打开时的旧菜单项快照，执行写操作前仍须二次校验实时锁态。
    const ui = uiStore.get();
    if (ui.readOnly || ui.agentLocked) {
      toast(ui.agentLocked ? 'AI 修改期间已锁定' : '当前处于只读视图', 'info');
      return;
    }
    fn();
  };
}

function makeLockFlags(ctx: ContextMenuContext) {
  const locked = ctx.readOnly || ctx.agentLocked;
  const reason = ctx.agentLocked ? 'AI 修改期间已锁定' : ctx.readOnly ? '只读视图' : undefined;
  return { locked, reason };
}

/** 写入系统剪贴板并弹出显式结果提示；剪贴板不可用或失败时直接报 error toast。 */
function copyNameToClipboard(name: string, kindLabel: string): void {
  if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
    toast(`复制${kindLabel}失败：剪贴板不可用`, 'error');
    return;
  }
  void navigator.clipboard.writeText(name).then(
    () => {
      toast(`已复制${kindLabel}「${name}」`);
    },
    (err: unknown) => {
      const msg = err instanceof Error && err.message ? err.message : String(err);
      toast(`复制${kindLabel}失败：${msg}`, 'error');
    },
  );
}

function confirmDeleteDeformer(defId: string): void {
  const project = docStore.get();
  const def = project.deformers.find((d) => d.id === defId);
  if (!def) return;
  const hasKids =
    project.deformers.some((d) => d.parent === defId) || project.meshes.some((m) => m.parent === defId);
  if (hasKids && !window.confirm(`变形器「${def.name || def.id}」包含子节点，删除后将上挂至父级，确认删除？`)) {
    return;
  }
  deleteDeformer(defId);
  const sel = uiStore.get().selection;
  if (sel.deformerIds.includes(defId)) {
    const nextLat = { ...sel.latticeIndices };
    delete nextLat[defId];
    patchSelection({ deformerIds: sel.deformerIds.filter((id) => id !== defId), latticeIndices: nextLat });
  }
  toast(`已删除变形器「${def.name || def.id}」`);
}

function removeMeshWithSelection(meshId: string): void {
  const mesh = docStore.get().meshes.find((m) => m.id === meshId);
  deleteMesh(meshId);
  const sel = uiStore.get().selection;
  if (sel.meshIds.includes(meshId)) {
    const nextVerts = { ...sel.vertices };
    delete nextVerts[meshId];
    patchSelection({ meshIds: sel.meshIds.filter((id) => id !== meshId), vertices: nextVerts });
  }
  toast(`已删除网格「${mesh?.name || meshId}」`);
}

function buildCoreCanvasItems(ctx: ContextMenuContext): ContextMenuItem[] {
  const ui = uiStore.get();
  const project = docStore.get();
  const { locked, reason } = makeLockFlags(ctx);
  const items: ContextMenuItem[] = [];
  const hasMeshSel = ui.selection.meshIds.length > 0;
  const hasDefSel = ui.selection.deformerIds.length > 0;
  const firstMeshId = ui.selection.meshIds[0];
  const firstDefId = ui.selection.deformerIds[0];

  if (ui.selection.meshIds.length === 1 && firstMeshId) {
    const selMesh = project.meshes.find((m) => m.id === firstMeshId);
    if (selMesh) {
      items.push(
        {
          id: 'canvas-copy-mesh-name',
          label: '复制图层名',
          onSelect: () => copyNameToClipboard(selMesh.name || selMesh.id, '图层名'),
        },
        { id: 'sep-canvas-copy', kind: 'separator' },
      );
    }
  } else if (ui.selection.deformerIds.length === 1 && firstDefId && !hasMeshSel) {
    const selDef = project.deformers.find((d) => d.id === firstDefId);
    if (selDef) {
      items.push(
        {
          id: 'canvas-copy-deformer-name',
          label: '复制变形器名',
          onSelect: () => copyNameToClipboard(selDef.name || selDef.id, '变形器名'),
        },
        { id: 'sep-canvas-copy', kind: 'separator' },
      );
    }
  }

  if (hasMeshSel && firstMeshId) {
    items.push(
      {
        id: 'canvas-mesh-edit',
        label: ui.tool === 'meshEdit' ? '退出网格编辑' : '进入网格编辑',
        shortcut: bindingOf('toolMeshEdit'),
        onSelect: () => uiStore.patch({ tool: ui.tool === 'meshEdit' ? 'select' : 'meshEdit' }),
      },
      {
        id: 'canvas-deform-path',
        label: '绘制变形路径',
        shortcut: bindingOf('toolDeformPath'),
        onSelect: () => uiStore.patch({ tool: 'deformPath' }),
      },
    );
  }

  if (hasMeshSel || hasDefSel) {
    const parentDefId = getParentDeformerId(project, ui.selection.meshIds, ui.selection.deformerIds);
    items.push(
      {
        id: 'canvas-wrap-warp',
        label: '新建父级弯曲变形器',
        disabled: locked,
        disabledReason: reason,
        onSelect: guardWrite(() => {
          const id = createParentWarp(ui.selection.meshIds, ui.selection.deformerIds);
          patchSelection({ deformerIds: [id], meshIds: [], partIds: [] });
        }),
      },
      {
        id: 'canvas-wrap-rot',
        label: '新建父级旋转变形器',
        disabled: locked,
        disabledReason: reason,
        onSelect: guardWrite(() => {
          const id = createParentRotation(ui.selection.meshIds, ui.selection.deformerIds);
          patchSelection({ deformerIds: [id], meshIds: [], partIds: [] });
        }),
      },
    );
    if (parentDefId) {
      items.push({
        id: 'canvas-select-parent',
        label: '选择父级变形器',
        shortcut: bindingOf('selectParentDeformer'),
        onSelect: () => patchSelection({ deformerIds: [parentDefId], meshIds: [], partIds: [] }),
      });
    }
    if (hasDefSel) {
      const kids = getDirectChildrenOfDeformers(project, ui.selection.deformerIds);
      if (kids.meshIds.length > 0 || kids.deformerIds.length > 0) {
        items.push(
          {
            id: 'canvas-select-children',
            label: '选择子级对象',
            shortcut: bindingOf('selectChildrenDeformer'),
            onSelect: () => patchSelection({ meshIds: kids.meshIds, deformerIds: kids.deformerIds }),
          },
          {
            id: 'canvas-highlight-children',
            label: '高亮子级对象',
            shortcut: bindingOf('highlightChildren'),
            onSelect: () => patchSelection({ highlightedIds: [...kids.meshIds, ...kids.deformerIds] }),
          },
        );
      }
    }
    items.push(
      { id: 'sep-kf', kind: 'separator' },
      {
        id: 'canvas-kf-copy',
        label: '复制当前关键形',
        shortcut: bindingOf('copyKeyform'),
        disabled: locked,
        disabledReason: reason,
        onSelect: guardWrite(() => copySelectedKeyform()),
      },
      {
        id: 'canvas-kf-paste',
        label: '粘贴关键形',
        shortcut: bindingOf('pasteKeyform'),
        disabled: locked,
        disabledReason: reason,
        onSelect: guardWrite(() => pasteSelectedKeyform()),
      },
      {
        id: 'canvas-kf-reset',
        label: '重置关键形',
        shortcut: bindingOf('resetKeyform'),
        disabled: locked,
        disabledReason: reason,
        onSelect: guardWrite(() => resetSelectedKeyform()),
      },
      {
        id: 'canvas-focus-selected',
        label: '聚焦选中对象',
        shortcut: bindingOf('focusSelected'),
        onSelect: () => viewportApi.frameSelection(),
      },
    );
    if (hasMeshSel && firstMeshId) {
      items.push({
        id: 'canvas-delete-mesh',
        label: ui.selection.meshIds.length > 1 ? `删除 ${ui.selection.meshIds.length} 个网格` : '删除网格',
        danger: true,
        disabled: locked,
        disabledReason: reason,
        onSelect: guardWrite(() => {
          for (const id of [...ui.selection.meshIds]) removeMeshWithSelection(id);
        }),
      });
    } else if (hasDefSel && firstDefId) {
      items.push({
        id: 'canvas-delete-deformer',
        label: '删除变形器',
        danger: true,
        disabled: locked,
        disabledReason: reason,
        onSelect: guardWrite(() => confirmDeleteDeformer(firstDefId)),
      });
    }
    items.push({ id: 'sep-view', kind: 'separator' });
  }

  items.push(
    {
      id: 'canvas-fit',
      label: '适应画布',
      shortcut: bindingOf('fitCanvas'),
      onSelect: () => viewportApi.frame(),
    },
    {
      id: 'canvas-zoom-100',
      label: '100% 缩放',
      onSelect: () => viewportApi.zoom100(),
    },
    {
      id: 'canvas-toggle-green-box',
      label: '独立绿色变换框',
      shortcut: bindingOf('toggleIndependentBox'),
      checked: ui.independentBox,
      onSelect: () => uiStore.patch({ independentBox: !ui.independentBox }),
    },
    {
      id: 'canvas-toggle-mesh-wire',
      label: '显示全部网格线框',
      checked: ui.view.mesh,
      onSelect: () => toggleViewFlag('mesh'),
    },
    {
      id: 'canvas-toggle-warp-cage',
      label: '显示全部弯曲笼',
      checked: ui.view.warpCage,
      onSelect: () => toggleViewFlag('warpCage'),
    },
    {
      id: 'canvas-toggle-rot-arm',
      label: '显示全部旋转臂',
      checked: ui.view.rotationArm,
      onSelect: () => toggleViewFlag('rotationArm'),
    },
    { id: 'sep-hist', kind: 'separator' },
    {
      id: 'canvas-undo',
      label: docStore.undoLabel ? `撤销：${docStore.undoLabel}` : '撤销',
      shortcut: bindingOf('undo'),
      disabled: locked || !docStore.canUndo,
      disabledReason: reason,
      onSelect: guardWrite(() => docStore.undo()),
    },
    {
      id: 'canvas-redo',
      label: docStore.redoLabel ? `重做：${docStore.redoLabel}` : '重做',
      shortcut: bindingOf('redo'),
      disabled: locked || !docStore.canRedo,
      disabledReason: reason,
      onSelect: guardWrite(() => docStore.redo()),
    },
    {
      id: 'canvas-annotate',
      label: 'AI 红线标注',
      shortcut: bindingOf('toolAnnotate'),
      onSelect: () => uiStore.patch({ tool: 'annotate' }),
    },
  );
  return items;
}

function buildPartItemMenu(ctx: ContextMenuContext): ContextMenuItem[] {
  if (!ctx.targetId || !ctx.targetKind) return [];
  const project = docStore.get();
  const { locked, reason } = makeLockFlags(ctx);
  if (ctx.targetKind === 'part') {
    const part = project.parts.find((p) => p.id === ctx.targetId);
    if (!part) return [];
    return [
      {
        id: 'part-copy-name',
        label: '复制部件名',
        onSelect: () => copyNameToClipboard(part.name || part.id, '部件名'),
      },
      { id: 'sep-part-copy', kind: 'separator' },
      {
        id: 'part-toggle-visible',
        label: part.visible ? '隐藏部件' : '显示部件',
        disabled: locked,
        disabledReason: reason,
        onSelect: guardWrite(() => updatePart(part.id, { visible: !part.visible })),
      },
      {
        id: 'part-toggle-lock',
        label: part.selectable ? '锁定部件' : '解锁部件',
        disabled: locked,
        disabledReason: reason,
        onSelect: guardWrite(() => updatePart(part.id, { selectable: !part.selectable })),
      },
      { id: 'sep-part-del', kind: 'separator' },
      {
        id: 'part-delete',
        label: '删除部件',
        danger: true,
        disabled: locked,
        disabledReason: reason,
        onSelect: guardWrite(() => {
          if (part.children.length > 0 && !window.confirm(`部件「${part.name || part.id}」包含子节点，确认删除？`)) return;
          deletePart(part.id);
          const sel = uiStore.get().selection;
          if (sel.partIds.includes(part.id)) {
            patchSelection({ partIds: sel.partIds.filter((id) => id !== part.id) });
          }
          toast(`已删除部件「${part.name || part.id}」`);
        }),
      },
    ];
  }
  return buildTreeMeshItems(ctx.targetId, locked, reason);
}

function buildDeformerItemMenu(ctx: ContextMenuContext): ContextMenuItem[] {
  if (!ctx.targetId || !ctx.targetKind) return [];
  const project = docStore.get();
  const { locked, reason } = makeLockFlags(ctx);
  if (ctx.targetKind === 'deformer') {
    const def = project.deformers.find((d) => d.id === ctx.targetId);
    if (!def) return [];
    const kids = getDirectChildrenOfDeformers(project, [def.id]);
    const items: ContextMenuItem[] = [
      {
        id: 'def-copy-name',
        label: '复制变形器名',
        onSelect: () => copyNameToClipboard(def.name || def.id, '变形器名'),
      },
      { id: 'sep-def-copy', kind: 'separator' },
      {
        id: 'def-focus',
        label: '聚焦选中对象',
        shortcut: bindingOf('focusSelected'),
        onSelect: () => {
          patchSelection({ deformerIds: [def.id], meshIds: [], partIds: [] });
          viewportApi.frameSelection();
        },
      },
    ];
    if (kids.meshIds.length > 0 || kids.deformerIds.length > 0) {
      items.push(
        {
          id: 'def-select-children',
          label: '选择子级对象',
          shortcut: bindingOf('selectChildrenDeformer'),
          onSelect: () => patchSelection({ meshIds: kids.meshIds, deformerIds: kids.deformerIds }),
        },
        {
          id: 'def-highlight-children',
          label: '高亮子级对象',
          shortcut: bindingOf('highlightChildren'),
          onSelect: () => patchSelection({ highlightedIds: [...kids.meshIds, ...kids.deformerIds] }),
        },
      );
    }
    items.push(
      {
        id: 'def-wrap-warp',
        label: '新建父级弯曲变形器',
        disabled: locked,
        disabledReason: reason,
        onSelect: guardWrite(() => {
          const id = createParentWarp([], [def.id]);
          patchSelection({ deformerIds: [id], meshIds: [], partIds: [] });
        }),
      },
      {
        id: 'def-wrap-rot',
        label: '新建父级旋转变形器',
        disabled: locked,
        disabledReason: reason,
        onSelect: guardWrite(() => {
          const id = createParentRotation([], [def.id]);
          patchSelection({ deformerIds: [id], meshIds: [], partIds: [] });
        }),
      },
      {
        id: 'def-toggle-visible',
        label: def.visible ? '隐藏变形器' : '显示变形器',
        disabled: locked,
        disabledReason: reason,
        onSelect: guardWrite(() => updateDeformer(def.id, { visible: !def.visible })),
      },
      { id: 'sep-def-del', kind: 'separator' },
      {
        id: 'def-delete',
        label: '删除变形器',
        danger: true,
        disabled: locked,
        disabledReason: reason,
        onSelect: guardWrite(() => confirmDeleteDeformer(def.id)),
      },
    );
    return items;
  }
  return buildTreeMeshItems(ctx.targetId, locked, reason);
}

function buildTreeMeshItems(meshId: string, locked: boolean, reason: string | undefined): ContextMenuItem[] {
  const mesh = docStore.get().meshes.find((m) => m.id === meshId);
  if (!mesh) return [];
  return [
    {
      id: 'tree-mesh-copy-name',
      label: '复制图层名',
      onSelect: () => copyNameToClipboard(mesh.name || mesh.id, '图层名'),
    },
    { id: 'sep-tree-mesh-copy', kind: 'separator' },
    {
      id: 'tree-mesh-focus',
      label: '聚焦网格',
      shortcut: bindingOf('focusSelected'),
      onSelect: () => {
        patchSelection({ meshIds: [mesh.id], deformerIds: [], partIds: [] });
        viewportApi.frameSelection();
      },
    },
    {
      id: 'tree-mesh-edit',
      label: '进入网格编辑',
      shortcut: bindingOf('toolMeshEdit'),
      onSelect: () => {
        patchSelection({ meshIds: [mesh.id], deformerIds: [], partIds: [] });
        uiStore.patch({ tool: 'meshEdit' });
      },
    },
    {
      id: 'tree-mesh-wrap-warp',
      label: '新建父级弯曲变形器',
      disabled: locked,
      disabledReason: reason,
      onSelect: guardWrite(() => {
        const id = createParentWarp([mesh.id], []);
        patchSelection({ deformerIds: [id], meshIds: [], partIds: [] });
      }),
    },
    {
      id: 'tree-mesh-wrap-rot',
      label: '新建父级旋转变形器',
      disabled: locked,
      disabledReason: reason,
      onSelect: guardWrite(() => {
        const id = createParentRotation([mesh.id], []);
        patchSelection({ deformerIds: [id], meshIds: [], partIds: [] });
      }),
    },
    {
      id: 'tree-mesh-toggle-visible',
      label: mesh.visible ? '隐藏网格' : '显示网格',
      disabled: locked,
      disabledReason: reason,
      onSelect: guardWrite(() => updateMesh(mesh.id, { visible: !mesh.visible })),
    },
    { id: 'sep-tree-mesh-del', kind: 'separator' },
    {
      id: 'tree-mesh-delete',
      label: '删除网格',
      danger: true,
      disabled: locked,
      disabledReason: reason,
      onSelect: guardWrite(() => removeMeshWithSelection(mesh.id)),
    },
  ];
}

// 注册默认内置上下文菜单提供方（较低 priority，方便外部/宿主在末尾或前部插入扩展）。
registerContextMenuProvider({
  id: 'core:canvas',
  scopes: ['canvas'],
  priority: 100,
  getItems: buildCoreCanvasItems,
});
registerContextMenuProvider({
  id: 'core:part-item',
  scopes: ['part-item'],
  priority: 100,
  getItems: buildPartItemMenu,
});
registerContextMenuProvider({
  id: 'core:deformer-item',
  scopes: ['deformer-item'],
  priority: 100,
  getItems: buildDeformerItemMenu,
});
