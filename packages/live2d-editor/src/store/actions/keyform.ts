import { copyKeyform, pasteKeyform, reflectKeyform, resetKeyformToDefault, synthesizeCorners } from '../../core/keyformSynth';
import type { KeyGrid, LatticePoints, Live2dProject, MeshOffsets, Pivot } from '../../core/model';
import { docStore } from '../doc';
import { toast, uiStore } from '../ui';

interface KeyformClipboard {
  kind: 'mesh' | 'warp' | 'rotation';
  payload: MeshOffsets | LatticePoints | Pivot;
}

interface PendingGridUpdates {
  meshes: Map<string, KeyGrid<MeshOffsets>>;
  warps: Map<string, KeyGrid<LatticePoints>>;
  rotations: Map<string, KeyGrid<Pivot>>;
}

function emptyPendingUpdates(): PendingGridUpdates {
  return { meshes: new Map(), warps: new Map(), rotations: new Map() };
}

function hasPendingUpdates(updates: PendingGridUpdates): boolean {
  return updates.meshes.size > 0 || updates.warps.size > 0 || updates.rotations.size > 0;
}

/** 在 Immer draft 外预计算完成的新 KeyGrid 仅做引用赋值，规避 Draft Proxy 无法被 structuredClone 的问题。 */
function commitPendingUpdates(label: string, updates: PendingGridUpdates): void {
  docStore.update(label, (draft) => {
    for (const [meshId, nextOffsets] of updates.meshes) {
      const mesh = draft.meshes.find((item) => item.id === meshId);
      if (mesh) mesh.offsets = nextOffsets;
    }
    for (const [defId, nextLattice] of updates.warps) {
      const def = draft.deformers.find((item) => item.id === defId);
      if (def?.kind === 'warp') def.lattice = nextLattice;
    }
    for (const [defId, nextPivot] of updates.rotations) {
      const def = draft.deformers.find((item) => item.id === defId);
      if (def?.kind === 'rotation') def.pivot = nextPivot;
    }
  });
}

/** 计算参数值在指定 KeyGrid 上最接近的格点下标坐标。 */
export function nearestGridCoordinate<F>(
  grid: KeyGrid<F>,
  paramValues: Record<string, number>,
  project: Live2dProject,
): number[] {
  const paramMap = new Map(project.parameters.map((p) => [p.id, p]));
  return grid.axes.map((axis) => {
    const param = paramMap.get(axis.parameter);
    const val = paramValues[axis.parameter] ?? param?.default ?? 0;
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < axis.keys.length; i++) {
      const dist = Math.abs((axis.keys[i] ?? 0) - val);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
    return bestIdx;
  });
}

function defaultGridCoordinate<F>(grid: KeyGrid<F>, project: Live2dProject): number[] {
  const defaults: Record<string, number> = {};
  for (const param of project.parameters) defaults[param.id] = param.default;
  return nearestGridCoordinate(grid, defaults, project);
}

/** 复制当前选中网格/变形器在当前参数处的关键形。 */
export function copySelectedKeyform(): boolean {
  const project = docStore.get();
  const { selection, paramValues } = uiStore.get();
  const meshId = selection.meshIds[0];
  if (meshId) {
    const mesh = project.meshes.find((m) => m.id === meshId);
    if (!mesh?.offsets) return false;
    const coord = nearestGridCoordinate(mesh.offsets, paramValues, project);
    const form = copyKeyform(mesh.offsets, coord);
    if (!form) return false;
    const clip: KeyformClipboard = { kind: 'mesh', payload: form };
    uiStore.patch({ keyClipboard: clip });
    toast('已复制网格关键形');
    return true;
  }
  const defId = selection.deformerIds[0];
  if (!defId) return false;
  const def = project.deformers.find((d) => d.id === defId);
  if (def?.kind === 'warp' && def.lattice) {
    const coord = nearestGridCoordinate(def.lattice, paramValues, project);
    const form = copyKeyform(def.lattice, coord);
    if (!form) return false;
    const clip: KeyformClipboard = { kind: 'warp', payload: form };
    uiStore.patch({ keyClipboard: clip });
    toast('已复制 Warp 关键形');
    return true;
  }
  if (def?.kind === 'rotation' && def.pivot) {
    const coord = nearestGridCoordinate(def.pivot, paramValues, project);
    const form = copyKeyform(def.pivot, coord);
    if (!form) return false;
    const clip: KeyformClipboard = { kind: 'rotation', payload: form };
    uiStore.patch({ keyClipboard: clip });
    toast('已复制 Rotation 关键形');
    return true;
  }
  return false;
}

/** 粘贴剪贴板中的关键形至当前选中对象。 */
export function pasteSelectedKeyform(): boolean {
  const project = docStore.get();
  const { selection, paramValues, keyClipboard } = uiStore.get();
  const clip = keyClipboard as KeyformClipboard | null;
  if (!clip) {
    toast('关键形剪贴板为空', 'warn');
    return false;
  }
  const updates = emptyPendingUpdates();
  if (clip.kind === 'mesh' && selection.meshIds[0]) {
    const mesh = project.meshes.find((m) => m.id === selection.meshIds[0]);
    if (mesh?.offsets) {
      const coord = nearestGridCoordinate(mesh.offsets, paramValues, project);
      updates.meshes.set(mesh.id, pasteKeyform(mesh.offsets, coord, clip.payload as MeshOffsets));
    }
  } else if (clip.kind === 'warp' && selection.deformerIds[0]) {
    const def = project.deformers.find((d) => d.id === selection.deformerIds[0]);
    if (def?.kind === 'warp' && def.lattice) {
      const coord = nearestGridCoordinate(def.lattice, paramValues, project);
      updates.warps.set(def.id, pasteKeyform(def.lattice, coord, clip.payload as LatticePoints));
    }
  } else if (clip.kind === 'rotation' && selection.deformerIds[0]) {
    const def = project.deformers.find((d) => d.id === selection.deformerIds[0]);
    if (def?.kind === 'rotation' && def.pivot) {
      const coord = nearestGridCoordinate(def.pivot, paramValues, project);
      updates.rotations.set(def.id, pasteKeyform(def.pivot, coord, clip.payload as Pivot));
    }
  }
  if (!hasPendingUpdates(updates)) return false;
  commitPendingUpdates('粘贴关键形', updates);
  toast('已粘贴关键形');
  return true;
}

/** 将选中对象当前关键形重置至默认参数格点。 */
export function resetSelectedKeyform(): boolean {
  const project = docStore.get();
  const { selection, paramValues } = uiStore.get();
  const updates = emptyPendingUpdates();
  let errorMsg: string | null = null;
  try {
    for (const meshId of selection.meshIds) {
      const mesh = project.meshes.find((m) => m.id === meshId);
      if (!mesh?.offsets) continue;
      const target = nearestGridCoordinate(mesh.offsets, paramValues, project);
      const defCoord = defaultGridCoordinate(mesh.offsets, project);
      updates.meshes.set(mesh.id, resetKeyformToDefault(mesh.offsets, target, defCoord));
    }
    for (const defId of selection.deformerIds) {
      const def = project.deformers.find((d) => d.id === defId);
      if (def?.kind === 'warp' && def.lattice) {
        const target = nearestGridCoordinate(def.lattice, paramValues, project);
        const defCoord = defaultGridCoordinate(def.lattice, project);
        updates.warps.set(def.id, resetKeyformToDefault(def.lattice, target, defCoord));
      } else if (def?.kind === 'rotation' && def.pivot) {
        const target = nearestGridCoordinate(def.pivot, paramValues, project);
        const defCoord = defaultGridCoordinate(def.pivot, project);
        updates.rotations.set(def.id, resetKeyformToDefault(def.pivot, target, defCoord));
      }
    }
  } catch (err) {
    errorMsg = err instanceof Error ? err.message : String(err);
  }
  if (errorMsg) {
    toast(errorMsg, 'error');
    return false;
  }
  if (!hasPendingUpdates(updates)) return false;
  commitPendingUpdates('重置关键形至默认', updates);
  toast('已重置当前关键形');
  return true;
}

/** 反转/对称镜像选中对象关键形（单轴对称键优先 symmetricKey，否则原地 X 翻转）。 */
export function reflectSelectedKeyform(): boolean {
  const project = docStore.get();
  const { selection } = uiStore.get();
  const centerX = project.canvas.originX;
  const updates = emptyPendingUpdates();
  for (const meshId of selection.meshIds) {
    const mesh = project.meshes.find((m) => m.id === meshId);
    if (!mesh?.offsets) continue;
    const mode = mesh.offsets.axes.length > 0 ? 'symmetricKey' : 'inPlaceX';
    updates.meshes.set(mesh.id, reflectKeyform(mesh.offsets, { mode, axisIndex: 0, centerX: 0 }));
  }
  for (const defId of selection.deformerIds) {
    const def = project.deformers.find((d) => d.id === defId);
    if (def?.kind === 'warp' && def.lattice) {
      const mode = def.lattice.axes.length > 0 ? 'symmetricKey' : 'inPlaceX';
      updates.warps.set(
        def.id,
        reflectKeyform(def.lattice, {
          mode,
          axisIndex: 0,
          centerX: def.parent ? 0 : centerX,
          cols: def.columns,
          rows: def.rows,
        }),
      );
    } else if (def?.kind === 'rotation' && def.pivot) {
      const mode = def.pivot.axes.length > 0 ? 'symmetricKey' : 'inPlaceX';
      updates.rotations.set(
        def.id,
        reflectKeyform(def.pivot, {
          mode,
          axisIndex: 0,
          centerX: def.parent ? 0 : centerX,
        }),
      );
    }
  }
  if (!hasPendingUpdates(updates)) return false;
  commitPendingUpdates('镜像反转关键形', updates);
  toast('已执行关键形镜像反转');
  return true;
}

/** 根据双轴十字键合成四个对角关键形。 */
export function synthesizeSelectedCorners(): boolean {
  const project = docStore.get();
  const { selection } = uiStore.get();
  const updates = emptyPendingUpdates();
  let errorMsg: string | null = null;
  try {
    for (const meshId of selection.meshIds) {
      const mesh = project.meshes.find((m) => m.id === meshId);
      if (mesh?.offsets && mesh.offsets.axes.length === 2) {
        updates.meshes.set(mesh.id, synthesizeCorners(mesh.offsets));
      }
    }
    for (const defId of selection.deformerIds) {
      const def = project.deformers.find((d) => d.id === defId);
      if (def?.kind === 'warp' && def.lattice && def.lattice.axes.length === 2) {
        updates.warps.set(def.id, synthesizeCorners(def.lattice));
      } else if (def?.kind === 'rotation' && def.pivot && def.pivot.axes.length === 2) {
        updates.rotations.set(def.id, synthesizeCorners(def.pivot));
      }
    }
  } catch (err) {
    errorMsg = err instanceof Error ? err.message : String(err);
  }
  if (errorMsg) {
    toast(errorMsg, 'error');
    return false;
  }
  if (!hasPendingUpdates(updates)) {
    toast('请选择恰好绑定 2 条参数轴的网格或变形器', 'warn');
    return false;
  }
  commitPendingUpdates('自动合成四角关键形', updates);
  toast('已自动合成四角关键形');
  return true;
}
