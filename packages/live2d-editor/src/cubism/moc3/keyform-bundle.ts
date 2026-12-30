/**
 * 将编辑器的拆分关键形表示（geometryGrid + 各通道独立 KeyGrid）重打包为 `.moc3` 所需的单一稠密网格。
 *
 * 与 vendor/psd2live/umamo/src/main/kotlin/org/umamo/interop/KeyformBundle.kt 严格一致：
 * - 轴顺序保留 geometry 轴在前、channel 轴在后。
 * - 键集合按 EPS_KEY = 0.001 去重升序合并，避免出现无法分辨的退化区间。
 * - 仅在轨道自身 [first..last] 区间内插值细化（不外扩，防止复活被刻意隐藏的部件）。
 * - 单元格按 axis 0 最快变化（first-axis-fastest）顺序展开。
 */

import { KEY_SNAP } from '../../core/keyform';
import type { Channel, ChannelValue, KeyAxis, KeyCell, KeyGrid, Rgb } from '../../core/model';

const EPS_SPAN = 0.0015;

export interface BundleCell<TGeom> {
  coordinate: number[];
  geometry: TGeom | null;
  channels: Partial<Record<Channel, ChannelValue>>;
}

export interface KeyformBundle<TGeom> {
  axes: KeyAxis[];
  cells: BundleCell<TGeom>[];
  demotedChannels: Channel[];
}

export type FormInterpolator<T> = {
  interpolate(lower: T, upper: T, fraction: number): T;
};

export const UNIT_INTERPOLATOR: FormInterpolator<null> = {
  interpolate: () => null,
};

export const NUMBER_ARRAY_INTERPOLATOR: FormInterpolator<number[]> = {
  interpolate: (lower, upper, fraction) => {
    const len = Math.max(lower.length, upper.length);
    const out = new Array<number>(len);
    for (let i = 0; i < len; i++) {
      const a = lower[i] ?? 0;
      const b = upper[i] ?? 0;
      out[i] = Math.fround(a + (b - a) * fraction);
    }
    return out;
  },
};

export const PIVOT_INTERPOLATOR: FormInterpolator<{ x: number; y: number; angle: number; scale: number }> = {
  interpolate: (lower, upper, fraction) => ({
    x: Math.fround(lower.x + (upper.x - lower.x) * fraction),
    y: Math.fround(lower.y + (upper.y - lower.y) * fraction),
    angle: Math.fround(lower.angle + (upper.angle - lower.angle) * fraction),
    scale: Math.fround(lower.scale + (upper.scale - lower.scale) * fraction),
  }),
};

export const CHANNEL_VALUE_INTERPOLATOR: FormInterpolator<ChannelValue> = {
  interpolate: (lower, upper, fraction) => {
    if (lower.kind === 'scalar' && upper.kind === 'scalar') {
      return { kind: 'scalar', value: Math.fround(lower.value + (upper.value - lower.value) * fraction) };
    }
    if (lower.kind === 'color' && upper.kind === 'color') {
      const lerp = (a: number, b: number) => Math.fround(a + (b - a) * fraction);
      const color: Rgb = {
        red: lerp(lower.color.red, upper.color.red),
        green: lerp(lower.color.green, upper.color.green),
        blue: lerp(lower.color.blue, upper.color.blue),
      };
      return { kind: 'color', color };
    }
    // 标志通道阶跃保持下界值，与 Keyform 规范及 Kotlin ChannelValueInterpolator 一致。
    return lower;
  },
};

function f32Eq(a: number, b: number): boolean {
  return Math.fround(a) === Math.fround(b);
}

function f32ArrayEq(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!f32Eq(a[i]!, b[i]!)) return false;
  }
  return true;
}

function linearIndexOf(coord: readonly number[], axes: readonly KeyAxis[]): number {
  let idx = 0;
  let stride = 1;
  for (let a = 0; a < axes.length; a++) {
    idx += (coord[a] ?? 0) * stride;
    stride *= axes[a]!.keys.length;
  }
  return idx;
}

function isDenseGrid<T>(grid: KeyGrid<T>): boolean {
  if (grid.axes.length === 0) return grid.cells.length <= 1;
  let expected = 1;
  for (const axis of grid.axes) {
    if (axis.keys.length === 0) return false;
    expected *= axis.keys.length;
  }
  if (grid.cells.length !== expected) return false;
  const seen = new Set<number>();
  for (const cell of grid.cells) {
    if (cell.coordinate.length !== grid.axes.length) return false;
    const flat = linearIndexOf(cell.coordinate, grid.axes);
    if (flat < 0 || flat >= expected || seen.has(flat)) return false;
    seen.add(flat);
  }
  return seen.size === expected;
}

function mergeKeys(first: readonly number[], second: readonly number[]): number[] {
  const sorted = [...first, ...second].map((v) => Math.fround(v)).sort((a, b) => a - b);
  const kept: number[] = [];
  for (const candidate of sorted) {
    if (kept.length === 0 || candidate - kept[kept.length - 1]! >= KEY_SNAP) {
      kept.push(candidate);
    }
  }
  return kept;
}

function keyIndexAt(keys: readonly number[], value: number): number {
  for (let i = 0; i < keys.length; i++) {
    if (Math.abs(keys[i]! - value) < KEY_SNAP) return i;
  }
  return -1;
}

function spansStayResolvable(existingKeys: readonly number[], keyValue: number, insertPos: number): boolean {
  if (insertPos > 0 && keyValue - existingKeys[insertPos - 1]! < EPS_SPAN) return false;
  if (insertPos < existingKeys.length && existingKeys[insertPos]! - keyValue < EPS_SPAN) return false;
  return true;
}

function insertKeyIntoGrid<T>(
  grid: KeyGrid<T>,
  parameter: string,
  rawKey: number,
  interpolator: FormInterpolator<T>,
): KeyGrid<T> {
  const axisIdx = grid.axes.findIndex((a) => a.parameter === parameter);
  if (axisIdx < 0 || !isDenseGrid(grid)) return grid;
  const keyValue = Math.fround(rawKey);
  const oldKeys = grid.axes[axisIdx]!.keys.map((k) => Math.fround(k));
  if (oldKeys.length === 0 || keyIndexAt(oldKeys, keyValue) >= 0) return grid;

  let insertPos = 0;
  while (insertPos < oldKeys.length && oldKeys[insertPos]! < keyValue) insertPos++;
  if (insertPos === 0 || insertPos === oldKeys.length) return grid;
  if (!spansStayResolvable(oldKeys, keyValue, insertPos)) return grid;

  const newKeys = [...oldKeys.slice(0, insertPos), keyValue, ...oldKeys.slice(insertPos)];
  const lowerIdx = insertPos - 1;
  const upperIdx = insertPos;
  const span = oldKeys[upperIdx]! - oldKeys[lowerIdx]!;
  const fraction = span >= EPS_SPAN ? Math.fround((keyValue - oldKeys[lowerIdx]!) / span) : 0;

  const byOld = new Map<number, T>();
  for (const cell of grid.cells) {
    byOld.set(linearIndexOf(cell.coordinate, grid.axes), cell.form);
  }

  const newAxes = grid.axes.slice();
  newAxes[axisIdx] = { parameter, keys: newKeys };
  const newCells: KeyCell<T>[] = [];
  for (const cell of grid.cells) {
    const shifted = cell.coordinate.slice();
    if (shifted[axisIdx]! >= insertPos) shifted[axisIdx] = shifted[axisIdx]! + 1;
    newCells.push({ coordinate: shifted, form: cell.form });
  }
  for (const cell of grid.cells) {
    if (cell.coordinate[axisIdx] !== 0) continue;
    const lc = cell.coordinate.slice();
    lc[axisIdx] = lowerIdx;
    const uc = cell.coordinate.slice();
    uc[axisIdx] = upperIdx;
    const lf = byOld.get(linearIndexOf(lc, grid.axes));
    const uf = byOld.get(linearIndexOf(uc, grid.axes));
    if (lf === undefined || uf === undefined) continue;
    const inserted = cell.coordinate.slice();
    inserted[axisIdx] = insertPos;
    newCells.push({ coordinate: inserted, form: interpolator.interpolate(lf, uf, fraction) });
  }
  return { axes: newAxes, cells: newCells };
}

function refineGridToUnion<T>(
  grid: KeyGrid<T>,
  unionKeys: ReadonlyMap<string, number[]>,
  interpolator: FormInterpolator<T>,
): KeyGrid<T> {
  if (!isDenseGrid(grid)) return grid;
  let working: KeyGrid<T> = {
    axes: grid.axes.map((a) => ({ parameter: a.parameter, keys: a.keys.map((k) => Math.fround(k)) })),
    cells: grid.cells.map((c) => ({ coordinate: c.coordinate.slice(), form: c.form })),
  };
  for (const [paramId, keys] of unionKeys) {
    const axisIdx = working.axes.findIndex((a) => a.parameter === paramId);
    if (axisIdx < 0) continue;
    const ownKeys = working.axes[axisIdx]!.keys;
    if (ownKeys.length === 0) continue;
    const lo = ownKeys[0]!;
    const hi = ownKeys[ownKeys.length - 1]!;
    const sorted = [...keys].sort((a, b) => a - b);
    for (const k of sorted) {
      if (k > lo && k < hi) {
        working = insertKeyIntoGrid(working, paramId, k, interpolator);
      }
    }
  }
  return working;
}

/** 对浮点数组做 float32 键序列化，确保 Binding 去重键与 Kotlin Float 一致。 */
export function float32Key(value: number): number {
  const f = Math.fround(value);
  return Object.is(f, -0) ? 0 : f;
}

/** 计算给定 Float32 数组的值哈希键，避免 -0 与 0 或 float64 尾数差异导致漏去重。 */
export function float32ArrayKey(values: ArrayLike<number>): string {
  const buf = new Float32Array(values.length);
  for (let i = 0; i < values.length; i++) {
    const f = Math.fround(values[i]!);
    buf[i] = Object.is(f, -0) ? 0 : f;
  }
  const u32 = new Uint32Array(buf.buffer);
  return Array.from(u32).join(',');
}

/**
 * 将单个对象的几何网格与通道轨道重打包为单一稠密网格。
 *
 * 若某通道轨道无法覆盖合并后的参数区间（例如开关部件的窄区间），按 MOC3 DemoteChannel
 * 策略将其降级为静态值并写入 demotedChannels 供上层记录显式损失；几何网格本身越界则报错。
 */
export function buildKeyformBundle<TGeom>(
  geometryGrid: KeyGrid<TGeom> | null,
  geometryBlend: FormInterpolator<TGeom>,
  channels: Partial<Record<Channel, KeyGrid<ChannelValue>>>,
  statics: Partial<Record<Channel, ChannelValue>>,
  requireGeometry: boolean,
): KeyformBundle<TGeom> | null {
  const unionKeys = new Map<string, number[]>();
  const mergeAxis = (axis: KeyAxis): void => {
    const normKeys = axis.keys.map((k) => Math.fround(k));
    const existing = unionKeys.get(axis.parameter);
    unionKeys.set(axis.parameter, existing ? mergeKeys(existing, normKeys) : normKeys);
  };

  if (geometryGrid) {
    for (const axis of geometryGrid.axes) mergeAxis(axis);
  }
  const channelEntries = Object.entries(channels).filter((e): e is [Channel, KeyGrid<ChannelValue>] => e[1] !== undefined);
  for (const [, track] of channelEntries) {
    for (const axis of track.axes) mergeAxis(axis);
  }

  if (unionKeys.size === 0) {
    const channelValues: Partial<Record<Channel, ChannelValue>> = {};
    for (const [ch, staticVal] of Object.entries(statics) as [Channel, ChannelValue][]) {
      const trackCell = channels[ch]?.cells[0]?.form;
      channelValues[ch] = trackCell ?? staticVal;
    }
    const staticGeom = geometryGrid?.cells[0];
    if (staticGeom) {
      return {
        axes: [],
        cells: [{ coordinate: [], geometry: staticGeom.form, channels: channelValues }],
        demotedChannels: [],
      };
    }
    if (channelEntries.length > 0) {
      return {
        axes: [],
        cells: [{ coordinate: [], geometry: null, channels: channelValues }],
        demotedChannels: [],
      };
    }
    return { axes: [], cells: [], demotedChannels: [] };
  }

  let axes: KeyAxis[];
  let geomByCoord: Map<string, TGeom> | null = null;
  if (geometryGrid) {
    const refined = refineGridToUnion(geometryGrid, unionKeys, geometryBlend);
    for (const axis of refined.axes) {
      const expected = unionKeys.get(axis.parameter);
      if (!expected || !f32ArrayEq(axis.keys, expected)) {
        // 几何网格自身无法覆盖合并区间时退回仅按几何轴构造，避免 silently 发明不存在的几何。
        return null;
      }
    }
    axes = refined.axes.slice();
    geomByCoord = new Map<string, TGeom>();
    for (const cell of refined.cells) {
      geomByCoord.set(cell.coordinate.join(','), cell.form);
    }
    // 仅由通道驱动的额外参数轴：几何在新增轴上保持常量复制。
    for (const [paramId, keys] of unionKeys) {
      if (axes.some((a) => a.parameter === paramId)) continue;
      axes.push({ parameter: paramId, keys });
      const expanded = new Map<string, TGeom>();
      for (let ki = 0; ki < keys.length; ki++) {
        for (const [coordKey, form] of geomByCoord) {
          expanded.set(coordKey ? `${coordKey},${ki}` : `${ki}`, form);
        }
      }
      geomByCoord = expanded;
    }
  } else {
    if (requireGeometry) return null;
    axes = Array.from(unionKeys.entries()).map(([parameter, keys]) => ({ parameter, keys }));
  }

  const finalAxisPos = new Map<string, number>();
  axes.forEach((a, idx) => finalAxisPos.set(a.parameter, idx));
  const channelLookups = new Map<Channel, (coord: number[]) => ChannelValue | undefined>();
  const demotedChannels: Channel[] = [];

  for (const [ch, track] of channelEntries) {
    const refined = refineGridToUnion(track, unionKeys, CHANNEL_VALUE_INTERPOLATOR);
    const outOfSpan = refined.axes.some((axis) => {
      const expected = unionKeys.get(axis.parameter);
      return !expected || !f32ArrayEq(axis.keys, expected);
    });
    if (outOfSpan) {
      demotedChannels.push(ch);
      continue;
    }
    const subPos = refined.axes.map((a) => finalAxisPos.get(a.parameter)!);
    const byLinear = new Map<number, ChannelValue>();
    for (const cell of refined.cells) {
      byLinear.set(linearIndexOf(cell.coordinate, refined.axes), cell.form);
    }
    channelLookups.set(ch, (coord) => {
      const subCoord = subPos.map((pos) => coord[pos]!);
      return byLinear.get(linearIndexOf(subCoord, refined.axes));
    });
  }

  const keyCounts = axes.map((a) => a.keys.length);
  const totalCells = keyCounts.reduce((acc, c) => acc * c, 1);
  const cells: BundleCell<TGeom>[] = [];
  const staticEntries = Object.entries(statics) as [Channel, ChannelValue][];

  for (let ordinal = 0; ordinal < totalCells; ordinal++) {
    let rem = ordinal;
    const coord = new Array<number>(axes.length);
    for (let a = 0; a < axes.length; a++) {
      const kc = keyCounts[a]!;
      coord[a] = rem % kc;
      rem = Math.floor(rem / kc);
    }
    const chVals: Partial<Record<Channel, ChannelValue>> = {};
    for (const [ch, staticVal] of staticEntries) {
      chVals[ch] = channelLookups.get(ch)?.(coord) ?? staticVal;
    }
    const geom = geomByCoord ? (geomByCoord.get(coord.join(',')) ?? null) : null;
    cells.push({ coordinate: coord, geometry: geom, channels: chVals });
  }

  return { axes, cells, demotedChannels };
}

/** 共享 KeyformBinding 池；0 号槽恒保留为空轴静态绑定，对齐官方全部语料文件。 */
export class Moc3KeyformPool {
  private readonly indexBySig = new Map<string, number>();
  private readonly list: { index: number; axes: { parameterIndex: number; keyPositions: Float32Array }[] }[] = [];

  constructor(private readonly paramIndexOf: (paramId: string) => number) {
    this.intern([]);
  }

  get bindings(): { index: number; axes: { parameterIndex: number; keyPositions: Float32Array }[] }[] {
    return this.list;
  }

  indexOf(axes: readonly KeyAxis[]): number {
    const resolved: { parameterIndex: number; keyPositions: Float32Array }[] = [];
    for (const axis of axes) {
      const parameterIndex = this.paramIndexOf(axis.parameter);
      if (parameterIndex < 0) continue;
      resolved.push({
        parameterIndex,
        keyPositions: Float32Array.from(axis.keys, (k) => Math.fround(k)),
      });
    }
    return this.intern(resolved);
  }

  private intern(axes: { parameterIndex: number; keyPositions: Float32Array }[]): number {
    const sig = axes.map((a) => `${a.parameterIndex}:[${float32ArrayKey(a.keyPositions)}]`).join('|');
    const hit = this.indexBySig.get(sig);
    if (hit !== undefined) return hit;
    const index = this.list.length;
    this.list.push({ index, axes });
    this.indexBySig.set(sig, index);
    return index;
  }
}
