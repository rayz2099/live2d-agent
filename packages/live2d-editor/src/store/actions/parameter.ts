import type { Live2dProject, Parameter, ParameterNode } from '../../core/model';
import { docStore } from '../doc';

function findGroupNode(nodes: ParameterNode[], groupId: string): Extract<ParameterNode, { kind: 'group' }> | null {
  for (const node of nodes) {
    if (node.kind === 'group') {
      if (node.id === groupId) return node;
      const nested = findGroupNode(node.children, groupId);
      if (nested) return nested;
    }
  }
  return null;
}

/** 新增一条参数并挂入指定分组（省略分组则置于顶层）。 */
export function addParameter(param: Parameter, groupId: string | null = null): boolean {
  let added = false;
  docStore.update('新增参数', (draft) => {
    if (draft.parameters.some((item) => item.id === param.id)) return;
    draft.parameters.push({ ...param, keys: param.keys ? [...param.keys].sort((a, b) => a - b) : null });
    const leaf: ParameterNode = { kind: 'param', id: param.id };
    const group = groupId ? findGroupNode(draft.parameterTree, groupId) : null;
    if (group) group.children.push(leaf);
    else draft.parameterTree.push(leaf);
    added = true;
  });
  return added;
}

/** 更新参数元数据（名称、范围、默认值、Repeat、Blend 等）。 */
export function updateParameter(
  paramId: string,
  patch: Partial<Pick<Parameter, 'name' | 'min' | 'max' | 'default' | 'blend' | 'repeat' | 'keys'>>,
): void {
  docStore.update('更新参数属性', (draft) => {
    const param = draft.parameters.find((item) => item.id === paramId);
    if (!param) return;
    Object.assign(param, patch);
    if (param.keys) {
      param.keys = [...new Set(param.keys)].sort((a, b) => a - b);
    }
  });
}

/** 删除参数并级联清理参数树、联动、动画曲线、关键形绑定轴与物理输入/输出引用（可撤销）。 */
export function deleteParameter(paramId: string): boolean {
  let deleted = false;
  docStore.update('删除参数', (draft) => {
    const idx = draft.parameters.findIndex((item) => item.id === paramId);
    if (idx < 0) return;
    const paramDefault = draft.parameters[idx]!.default;
    draft.parameters.splice(idx, 1);
    draft.parameterTree = removeParameterNode(draft.parameterTree, paramId);
    draft.parameterLinks = draft.parameterLinks.filter(
      (link) => link.horizontal !== paramId && link.vertical !== paramId,
    );
    for (const clip of draft.clips) {
      clip.curves = clip.curves.filter((c) => c.parameter !== paramId);
    }
    delete draft.restPose[paramId];
    for (const mesh of draft.meshes) {
      if (mesh.offsets && stripAxis(mesh.offsets, paramId, paramDefault)) mesh.offsets = null;
      stripChannelAxes(mesh.channels, paramId, paramDefault);
      mesh.shapes = mesh.shapes.filter((b) => b.parameter !== paramId);
      for (const b of mesh.shapes) b.limits = b.limits.filter((l) => l.parameter !== paramId);
    }
    for (const def of draft.deformers) {
      if (def.kind === 'warp') {
        if (def.lattice && stripAxis(def.lattice, paramId, paramDefault)) def.lattice = null;
        def.bezierPoints = undefined;
        def.bezierRows = undefined;
        def.bezierCols = undefined;
        def.shapes = def.shapes.filter((b) => b.parameter !== paramId);
        for (const b of def.shapes) b.limits = b.limits.filter((l) => l.parameter !== paramId);
      } else {
        if (def.pivot && stripAxis(def.pivot, paramId, paramDefault)) def.pivot = null;
        def.shapes = def.shapes.filter((b) => b.parameter !== paramId);
        for (const b of def.shapes) b.limits = b.limits.filter((l) => l.parameter !== paramId);
      }
      stripChannelAxes(def.channels, paramId, paramDefault);
    }
    for (const part of draft.parts) {
      stripChannelAxes(part.channels, paramId, paramDefault);
      part.shapes = part.shapes.filter((b) => b.parameter !== paramId);
      for (const b of part.shapes) b.limits = b.limits.filter((l) => l.parameter !== paramId);
    }
    for (const glue of draft.glues) {
      stripChannelAxes(glue.channels, paramId, paramDefault);
    }
    for (const group of draft.physics.groups) {
      group.inputs = group.inputs.filter((inp) => inp.parameter !== paramId);
      group.outputs = group.outputs.filter((out) => out.parameter !== paramId);
    }
    deleted = true;
  });
  return deleted;
}

function removeParameterNode(nodes: ParameterNode[], paramId: string): ParameterNode[] {
  const out: ParameterNode[] = [];
  for (const node of nodes) {
    if (node.kind === 'param') {
      if (node.id !== paramId) out.push(node);
    } else {
      out.push({ ...node, children: removeParameterNode(node.children, paramId) });
    }
  }
  return out;
}

/** 切换参数分组折叠状态（仅影响树展开视图）。 */
export function toggleParameterGroupOpen(groupId: string): void {
  docStore.update('折叠/展开参数分组', (draft) => {
    const group = findGroupNode(draft.parameterTree, groupId);
    if (!group) return;
    group.open = !group.open;
  });
}

/** 在指定参数上为选中对象添加 2 点（min/max）或 3 点（min/default/max）关键点。 */
export function addStandardKeysToSelection(
  paramId: string,
  count: 2 | 3,
  meshIds: string[],
  deformerIds: string[],
): void {
  docStore.update(count === 2 ? '添加 2 点关键帧' : '添加 3 点关键帧', (draft) => {
    const param = draft.parameters.find((item) => item.id === paramId);
    if (!param) return;
    const keys =
      count === 2
        ? [param.min, param.max]
        : [...new Set([param.min, param.default, param.max])].sort((a, b) => a - b);
    param.keys = keys;
    for (const meshId of meshIds) {
      const mesh = draft.meshes.find((item) => item.id === meshId);
      if (!mesh?.geometry) continue;
      ensureMeshAxis(mesh, paramId, keys);
    }
    for (const defId of deformerIds) {
      const def = draft.deformers.find((item) => item.id === defId);
      if (!def) continue;
      ensureDeformerAxis(def, paramId, keys);
    }
  });
}

/** 删除选中对象在指定参数上的绑定轴。 */
export function removeParamAxisFromSelection(
  paramId: string,
  meshIds: string[],
  deformerIds: string[],
): void {
  docStore.update('移除关键点轴', (draft) => {
    const paramDefault = draft.parameters.find((item) => item.id === paramId)?.default ?? 0;
    for (const meshId of meshIds) {
      const mesh = draft.meshes.find((item) => item.id === meshId);
      if (mesh?.offsets && stripAxis(mesh.offsets, paramId, paramDefault)) mesh.offsets = null;
    }
    for (const defId of deformerIds) {
      const def = draft.deformers.find((item) => item.id === defId);
      if (def?.kind === 'warp' && def.lattice) {
        if (stripAxis(def.lattice, paramId, paramDefault)) def.lattice = null;
        def.bezierPoints = undefined;
        def.bezierRows = undefined;
        def.bezierCols = undefined;
      }
      if (def?.kind === 'rotation' && def.pivot && stripAxis(def.pivot, paramId, paramDefault)) {
        def.pivot = null;
      }
    }
  });
}

function ensureMeshAxis(mesh: Live2dProject['meshes'][number], paramId: string, keys: number[]): void {
  const zeroLen = mesh.geometry?.positions.length ?? 0;
  if (!mesh.offsets) {
    mesh.offsets = {
      axes: [{ parameter: paramId, keys: [...keys] }],
      cells: keys.map((_, idx) => ({ coordinate: [idx], form: { deltas: new Array<number>(zeroLen).fill(0) } })),
    };
    return;
  }
  if (mesh.offsets.axes.some((axis) => axis.parameter === paramId)) return;
  mesh.offsets.axes.push({ parameter: paramId, keys: [...keys] });
  const prevCells = [...mesh.offsets.cells];
  mesh.offsets.cells = [];
  for (const prev of prevCells) {
    for (let k = 0; k < keys.length; k++) {
      mesh.offsets.cells.push({
        coordinate: [...prev.coordinate, k],
        form: { deltas: [...prev.form.deltas] },
      });
    }
  }
}

function ensureDeformerAxis(def: Live2dProject['deformers'][number], paramId: string, keys: number[]): void {
  if (def.kind === 'warp' && def.lattice) {
    if (def.lattice.axes.some((axis) => axis.parameter === paramId)) return;
    def.lattice.axes.push({ parameter: paramId, keys: [...keys] });
    const prevCells = [...def.lattice.cells];
    def.lattice.cells = [];
    for (const prev of prevCells) {
      for (let k = 0; k < keys.length; k++) {
        def.lattice.cells.push({
          coordinate: [...prev.coordinate, k],
          form: { points: [...prev.form.points] },
        });
      }
    }
  } else if (def.kind === 'rotation' && def.pivot) {
    if (def.pivot.axes.some((axis) => axis.parameter === paramId)) return;
    def.pivot.axes.push({ parameter: paramId, keys: [...keys] });
    const prevCells = [...def.pivot.cells];
    def.pivot.cells = [];
    for (const prev of prevCells) {
      for (let k = 0; k < keys.length; k++) {
        def.pivot.cells.push({
          coordinate: [...prev.coordinate, k],
          form: { ...prev.form },
        });
      }
    }
  }
}

function stripChannelAxes(
  channels: Live2dProject['meshes'][number]['channels'],
  paramId: string,
  paramDefault: number,
): void {
  for (const key of Object.keys(channels) as Array<keyof typeof channels>) {
    const grid = channels[key];
    if (!grid) continue;
    if (stripAxis(grid, paramId, paramDefault)) {
      delete channels[key];
    }
  }
}

/** 返回 true 表示稀疏切片被删空，调用方必须置空 grid 以免 evalPivotGrid 输出 scale=0。 */
function stripAxis<F>(
  grid: { axes: { parameter: string; keys: number[] }[]; cells: { coordinate: number[]; form: F }[] },
  paramId: string,
  paramDefault = 0,
): boolean {
  const axisIdx = grid.axes.findIndex((axis) => axis.parameter === paramId);
  if (axisIdx < 0) return false;
  const keys = grid.axes[axisIdx]!.keys;
  // 删轴时保留最接近参数默认值（中立态）的切片，避免模型被永久冻结在 min 极限姿态。
  let keepIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < keys.length; i++) {
    const dist = Math.abs(keys[i]! - paramDefault);
    if (dist < bestDist) {
      bestDist = dist;
      keepIdx = i;
    }
  }
  grid.axes.splice(axisIdx, 1);
  grid.cells = grid.cells
    .filter((cell) => (cell.coordinate[axisIdx] ?? 0) === keepIdx)
    .map((cell) => ({
      coordinate: cell.coordinate.filter((_, idx) => idx !== axisIdx),
      form: cell.form,
    }));
  return grid.cells.length === 0;
}

/** 读取某条参数对当前选中对象生效的关键点数组；无绑定时返回参数自身 keys。 */
export function resolveActiveKeysForSelection(
  project: Live2dProject,
  paramId: string,
  meshIds: string[],
  deformerIds: string[],
): number[] {
  const keySet = new Set<number>();
  for (const id of meshIds) {
    const mesh = project.meshes.find((item) => item.id === id);
    const axis = mesh?.offsets?.axes.find((a) => a.parameter === paramId);
    if (axis) axis.keys.forEach((k) => keySet.add(k));
  }
  for (const id of deformerIds) {
    const def = project.deformers.find((item) => item.id === id);
    const grid = def?.kind === 'warp' ? def.lattice : def?.pivot;
    const axis = grid?.axes.find((a) => a.parameter === paramId);
    if (axis) axis.keys.forEach((k) => keySet.add(k));
  }
  if (keySet.size > 0) return [...keySet].sort((a, b) => a - b);
  const param = project.parameters.find((item) => item.id === paramId);
  return param?.keys ? [...param.keys].sort((a, b) => a - b) : [];
}

/** 跳转到参数上/下一个关键点值。 */
export function stepParameterKey(
  project: Live2dProject,
  paramId: string,
  currentValue: number,
  dir: -1 | 1,
  meshIds: string[],
  deformerIds: string[],
): number | null {
  const keys = resolveActiveKeysForSelection(project, paramId, meshIds, deformerIds);
  if (keys.length === 0) return null;
  const eps = 1e-4;
  if (dir < 0) {
    for (let i = keys.length - 1; i >= 0; i--) {
      if ((keys[i] ?? 0) < currentValue - eps) return keys[i] ?? null;
    }
    return keys[0] ?? null;
  }
  for (let i = 0; i < keys.length; i++) {
    if ((keys[i] ?? 0) > currentValue + eps) return keys[i] ?? null;
  }
  return keys[keys.length - 1] ?? null;
}

/** 计算参数分组标签色（Cubism 5.3 预设颜色映射）。 */
export function resolveGroupLabelColor(label: Extract<ParameterNode, { kind: 'group' }>['label']): string {
  if (label.kind === 'custom') {
    const rgb = label.argb & 0xffffff;
    return `#${rgb.toString(16).padStart(6, '0')}`;
  }
  if (label.kind === 'preset') {
    const presets: Record<string, string> = {
      RED: '#ef4444',
      ORANGE: '#fb923c',
      YELLOW: '#facc15',
      GREEN: '#4ade80',
      BLUE: '#38bdf8',
      PURPLE: '#c084fc',
      PINK: '#f472b6',
    };
    return presets[label.name.toUpperCase()] ?? '#6b7280';
  }
  return '#6b7280';
}
