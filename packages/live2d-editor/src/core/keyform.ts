/**
 * KeyForm 多维可分离线性插值、通道求值与 BlendShape 叠加。
 *
 * 语义对齐 vendor/psd2live/runtime/src/eval.rs 与 spec-keyform-interpolation.md：
 * - 普通 KeyForm 网格使用 KEY_SNAP = 0.001 吸附到关键点；BlendShape 不吸附。
 * - 稀疏网格缺失格点按零形变计入，不重新归一化权重。
 * - 标志通道（FLIP_X/FLIP_Y）按各轴不大于当前值的关键点保持阶跃。
 */

import type {
  BlendBinding,
  BlendLimit,
  Channel,
  ChannelValue,
  KeyAxis,
  KeyCell,
  KeyGrid,
  Parameter,
  Rgb,
} from './model';

/** 关键形吸附阈值：与关键点距离小于该值时视为精确命中关键点。 */
export const KEY_SNAP = 0.001;

/** 单条参数轴最多支持 16 维笛卡尔积，避免 2^N 展开失控。 */
const MAX_GRID_AXES = 16;

export interface KeySegment {
  i0: number;
  i1: number;
  t: number;
}

export interface WeightedCell<F> {
  cell: KeyCell<F>;
  weight: number;
}

export type ParameterLookup = ReadonlyMap<string, Parameter> | Record<string, Parameter | undefined>;

function lookupParam(map: ParameterLookup, id: string): Parameter | undefined {
  if (map instanceof Map) return map.get(id);
  return (map as Record<string, Parameter | undefined>)[id];
}

/** 按参数约束规范化取值：repeat 仅回绕范围之外的值并保留两端原值，其余钳制。 */
export function normalizeParameterValue(param: Parameter, val: number): number {
  const lo = Math.min(param.min, param.max);
  const hi = Math.max(param.min, param.max);
  if (!Number.isFinite(val)) return param.default;
  if (!param.repeat) {
    if (val < lo) return lo;
    if (val > hi) return hi;
    return val;
  }
  const span = hi - lo;
  if (span <= 0) return lo;
  if (val >= lo && val <= hi) return val;
  const wrapped = ((val - lo) % span + span) % span;
  return lo + wrapped;
}

function findSegmentExact(keys: readonly number[], v: number): KeySegment {
  const n = keys.length;
  if (n === 0) throw new Error('KeyAxis keys 不能为空');
  if (n === 1 || v <= keys[0]!) return { i0: 0, i1: 0, t: 0 };
  const last = n - 1;
  if (v >= keys[last]!) return { i0: last, i1: last, t: 0 };
  let j = 0;
  while (j + 1 < last && keys[j + 1]! <= v) j++;
  const k0 = keys[j]!;
  if (k0 === v) return { i0: j, i1: j, t: 0 };
  const k1 = keys[j + 1]!;
  const width = k1 - k0;
  const t = width > 0 ? (v - k0) / width : 0;
  return { i0: j, i1: j + 1, t };
}

/** 在升序关键点数组中定位 v 所在区间及线性权重 t。 */
export function findSegment(keys: readonly number[], v: number, snap = true): KeySegment {
  if (keys.length === 0) throw new Error('KeyAxis keys 不能为空');
  if (snap) {
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      if (Math.abs(v - k) < KEY_SNAP) return { i0: i, i1: i, t: 0 };
    }
  }
  return findSegmentExact(keys, v);
}

/** 按轴定义计算扁平字典序步长（axis 0 步长为 1）。 */
export function computeAxisStrides(axes: readonly KeyAxis[]): number[] {
  const strides: number[] = [];
  let stride = 1;
  for (let i = 0; i < axes.length; i++) {
    strides.push(stride);
    stride *= axes[i]!.keys.length;
  }
  return strides;
}

function buildDenseCellMap<F>(grid: KeyGrid<F>, strides: readonly number[]): Map<number, KeyCell<F>> {
  const dense = new Map<number, KeyCell<F>>();
  for (let i = 0; i < grid.cells.length; i++) {
    const cell = grid.cells[i]!;
    let flat = 0;
    for (let a = 0; a < strides.length; a++) {
      flat += (cell.coordinate[a] ?? 0) * strides[a]!;
    }
    dense.set(flat, cell);
  }
  return dense;
}

interface GridIndexCache {
  strides: number[];
  dense: Map<number, KeyCell<unknown>>;
}

// 不可变 KeyGrid 引用不变时复用步长与稠密查找表，Immer 变更产生新对象时自动失效。
const gridIndexCache = new WeakMap<object, GridIndexCache>();

function getGridIndex<F>(grid: KeyGrid<F>): { strides: number[]; dense: Map<number, KeyCell<F>> } {
  const hit = gridIndexCache.get(grid);
  if (hit) return hit as { strides: number[]; dense: Map<number, KeyCell<F>> };
  const strides = computeAxisStrides(grid.axes);
  const dense = buildDenseCellMap(grid, strides);
  gridIndexCache.set(grid, { strides, dense: dense as Map<number, KeyCell<unknown>> });
  return { strides, dense };
}

function readAxisValue(
  paramId: string,
  paramValues: Record<string, number>,
  paramMap?: ParameterLookup,
): number {
  const raw = paramValues[paramId];
  const param = paramMap ? lookupParam(paramMap, paramId) : undefined;
  const val = raw !== undefined ? raw : (param ? param.default : 0);
  return param ? normalizeParameterValue(param, val) : val;
}

/** 解析 KeyGrid 在当前参数下的活跃角点与可分离线性权重。 */
export function resolveKeyGridWeights<F>(
  grid: KeyGrid<F>,
  paramValues: Record<string, number>,
  paramMap?: ParameterLookup,
): WeightedCell<F>[] {
  const axisCount = grid.axes.length;
  if (axisCount === 0) {
    const single = grid.cells[0];
    return single ? [{ cell: single, weight: 1 }] : [];
  }
  if (axisCount > MAX_GRID_AXES) {
    throw new Error(`KeyGrid 轴数 ${axisCount} 超过上限 ${MAX_GRID_AXES}`);
  }
  const { strides, dense } = getGridIndex(grid);
  const spans: KeySegment[] = new Array(axisCount);
  for (let a = 0; a < axisCount; a++) {
    const axis = grid.axes[a]!;
    const v = readAxisValue(axis.parameter, paramValues, paramMap);
    spans[a] = findSegment(axis.keys, v, true);
  }
  const out: WeightedCell<F>[] = [];
  const corners = 1 << axisCount;
  for (let mask = 0; mask < corners; mask++) {
    let w = 1;
    let flat = 0;
    for (let a = 0; a < axisCount; a++) {
      const s = spans[a]!;
      const upper = ((mask >> a) & 1) === 1;
      if (upper && s.i1 === s.i0) {
        w = 0;
        break;
      }
      w *= upper ? s.t : 1 - s.t;
      flat += (upper ? s.i1 : s.i0) * strides[a]!;
    }
    if (w <= 0) continue;
    const hit = dense.get(flat);
    if (hit) out.push({ cell: hit, weight: w });
  }
  return out;
}

/** 按权重累加浮点数组；length 缺省取首个非空样本长度。 */
export function interpolateNumberArray(
  items: readonly { values: readonly number[]; weight: number }[],
  length?: number,
): number[] {
  const targetLen = length ?? (items[0]?.values.length ?? 0);
  const out = new Array<number>(targetLen).fill(0);
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const w = item.weight;
    const vals = item.values;
    const n = Math.min(targetLen, vals.length);
    for (let k = 0; k < n; k++) {
      out[k] = out[k]! + vals[k]! * w;
    }
  }
  return out;
}

export function interpolateFloat(
  items: readonly { value: number; weight: number }[],
): number {
  let sum = 0;
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    sum += item.value * item.weight;
  }
  return sum;
}

export function interpolateRgb(
  items: readonly { color: Rgb; weight: number }[],
): Rgb {
  let red = 0;
  let green = 0;
  let blue = 0;
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const w = item.weight;
    red += item.color.red * w;
    green += item.color.green * w;
    blue += item.color.blue * w;
  }
  return { red, green, blue };
}

/** 标志通道取各轴不大于当前值的格点（阶跃保持），缺失时返回 fallbackValue。 */
export function interpolateFlag(
  grid: KeyGrid<ChannelValue>,
  paramValues: Record<string, number>,
  paramMap?: ParameterLookup,
  fallbackValue = false,
): boolean {
  const axisCount = grid.axes.length;
  if (axisCount === 0) {
    const single = grid.cells[0]?.form;
    return single && single.kind === 'flag' ? single.value : fallbackValue;
  }
  const { strides, dense } = getGridIndex(grid);
  let flat = 0;
  for (let a = 0; a < axisCount; a++) {
    const axis = grid.axes[a]!;
    const v = readAxisValue(axis.parameter, paramValues, paramMap);
    const s = findSegment(axis.keys, v, true);
    flat += s.i0 * strides[a]!;
  }
  const hit = dense.get(flat);
  if (!hit || hit.form.kind !== 'flag') return fallbackValue;
  return hit.form.value;
}

/** 计算单个通道网格在当前参数下的插值结果。 */
export function evaluateChannelGrid(
  channel: Channel,
  grid: KeyGrid<ChannelValue>,
  paramValues: Record<string, number>,
  paramMap?: ParameterLookup,
  defaultFlag = false,
): ChannelValue {
  if (channel === 'FLIP_X' || channel === 'FLIP_Y') {
    const flag = interpolateFlag(grid, paramValues, paramMap, defaultFlag);
    return { kind: 'flag', value: flag };
  }
  const weighted = resolveKeyGridWeights(grid, paramValues, paramMap);
  if (channel === 'MULTIPLY_COLOR' || channel === 'SCREEN_COLOR') {
    const colors: { color: Rgb; weight: number }[] = [];
    for (let i = 0; i < weighted.length; i++) {
      const w = weighted[i]!;
      if (w.cell.form.kind === 'color') {
        colors.push({ color: w.cell.form.color, weight: w.weight });
      }
    }
    return { kind: 'color', color: interpolateRgb(colors) };
  }
  const scalars: { value: number; weight: number }[] = [];
  for (let i = 0; i < weighted.length; i++) {
    const w = weighted[i]!;
    if (w.cell.form.kind === 'scalar') {
      scalars.push({ value: w.cell.form.value, weight: w.weight });
    }
  }
  return { kind: 'scalar', value: interpolateFloat(scalars) };
}

/** BlendShape 限制参数的折线权重求值。 */
export function evaluateBlendLimit(limit: BlendLimit, value: number): number {
  const pts = limit.points;
  if (pts.length === 0) return 1;
  if (pts.length === 1) return pts[0]!.weight;
  if (value <= pts[0]!.value) return pts[0]!.weight;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    if (value <= b.value) {
      const width = b.value - a.value;
      const t = width > 0 ? (value - a.value) / width : 1;
      return a.weight + (b.weight - a.weight) * t;
    }
  }
  return pts[pts.length - 1]!.weight;
}

export interface ActiveBlendShape<S> {
  shape: S;
  weight: number;
}

/** 计算所有 BlendBinding 在当前参数下激活的形状与乘以限制系数后的权重。 */
export function applyBlendBindings<S>(
  bindings: readonly BlendBinding<S>[],
  paramValues: Record<string, number>,
  paramMap?: ParameterLookup,
): ActiveBlendShape<S>[] {
  const out: ActiveBlendShape<S>[] = [];
  for (let b = 0; b < bindings.length; b++) {
    const binding = bindings[b]!;
    if (binding.keys.length === 0) continue;
    const v = readAxisValue(binding.parameter, paramValues, paramMap);
    // BlendShape 不吸附关键点，确保细微权重平滑过渡。
    const seg = findSegment(binding.keys, v, false);
    let limitWeight = 1;
    for (let l = 0; l < binding.limits.length; l++) {
      const limit = binding.limits[l]!;
      const lv = readAxisValue(limit.parameter, paramValues, paramMap);
      limitWeight *= evaluateBlendLimit(limit, lv);
    }
    if (limitWeight === 0) continue;
    const loWeight = 1 - seg.t;
    if (loWeight > 0 && seg.i0 !== binding.neutralIndex) {
      const shape = binding.shapes[seg.i0];
      if (shape) out.push({ shape, weight: loWeight * limitWeight });
    }
    if (seg.i1 !== seg.i0 && seg.t > 0 && seg.i1 !== binding.neutralIndex) {
      const shape = binding.shapes[seg.i1];
      if (shape) out.push({ shape, weight: seg.t * limitWeight });
    }
  }
  return out;
}
