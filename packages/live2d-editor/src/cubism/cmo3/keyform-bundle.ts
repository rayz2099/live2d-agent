/**
 * CMO3 Keyform 网格打包、拆解与 RenderTree 派生。
 *
 * Live2dProject 把几何网格与各渲染通道拆开存储，而 .cmo3 把它们捆绑在同一张笛卡尔积
 * KeyformGridSource 中（每个格点一个 *Form 对象）；这里负责双向无损转换与 RenderRoot 派生。
 */

import {
  CHANNEL_VALUES,
  RGB_BLACK,
  RGB_WHITE,
  type Channel,
  type ChannelValue,
  type Channels,
  type KeyAxis,
  type KeyCell,
  type KeyGrid,
  type LatticePoints,
  type MeshOffsets,
  type Pivot,
  type Rgb,
} from '../../core/model';

import {
  cartesianCellCount,
  densifySparseKeyGrid,
  NUMBER_ARRAY_SPARSE_OPS,
  PIVOT_SPARSE_OPS,
  type SparseGridOps,
} from './sparse-grid';

/** 打包后的单格点数据：坐标下标、可选几何载荷与各通道取值。 */
export interface BundledKeyCell<G> {
  coordinate: number[];
  geometry: G | null;
  channels: Partial<Record<Channel, ChannelValue>>;
}

/** 打包后的统一网格。 */
export interface BundledKeyGrid<G> {
  axes: KeyAxis[];
  cells: BundledKeyCell<G>[];
}

function rgbEqual(a: Rgb, b: Rgb): boolean {
  return a.red === b.red && a.green === b.green && a.blue === b.blue;
}

function channelValEqual(a: ChannelValue, b: ChannelValue): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'scalar' && b.kind === 'scalar') return a.value === b.value;
  if (a.kind === 'flag' && b.kind === 'flag') return a.value === b.value;
  if (a.kind === 'color' && b.kind === 'color') return rgbEqual(a.color, b.color);
  return false;
}

function mergeAxisKeys(target: Map<string, Set<number>>, axes: readonly KeyAxis[]): void {
  for (let i = 0; i < axes.length; i++) {
    const ax = axes[i]!;
    let set = target.get(ax.parameter);
    if (!set) {
      set = new Set<number>();
      target.set(ax.parameter, set);
    }
    for (let k = 0; k < ax.keys.length; k++) {
      set.add(ax.keys[k]!);
    }
  }
}

function buildCellIndex<F>(grid: KeyGrid<F>): Map<string, F> {
  const map = new Map<string, F>();
  for (let i = 0; i < grid.cells.length; i++) {
    const cell = grid.cells[i]!;
    map.set(cell.coordinate.join(','), cell.form);
  }
  return map;
}

function sampleSegment(keys: readonly number[], v: number): [number, number, number] {
  const n = keys.length;
  if (n <= 1 || v <= keys[0]!) return [0, 0, 0];
  if (v >= keys[n - 1]!) return [n - 1, n - 1, 0];
  for (let i = 0; i < n; i++) {
    if (Math.abs(keys[i]! - v) <= 1e-6) return [i, i, 0];
  }
  let lo = 0;
  while (lo + 1 < n - 1 && keys[lo + 1]! <= v) lo++;
  const k0 = keys[lo]!;
  const k1 = keys[lo + 1]!;
  const span = k1 - k0;
  return [lo, lo + 1, span > 0 ? (v - k0) / span : 0];
}

function evalGridWeighted<F>(
  grid: KeyGrid<F>,
  paramValues: Readonly<Record<string, number>>,
  stepMode: boolean,
): Array<{ form: F; weight: number }> {
  if (grid.axes.length === 0) {
    return grid.cells.length > 0 ? [{ form: grid.cells[0]!.form, weight: 1 }] : [];
  }
  const index = buildCellIndex(grid);
  const segs = grid.axes.map((ax) => {
    const v = paramValues[ax.parameter] ?? ax.keys[0] ?? 0;
    const [i0, i1, t] = sampleSegment(ax.keys, v);
    if (stepMode) return { i0, i1: i0, t: 0 };
    return { i0, i1, t };
  });
  const out: Array<{ form: F; weight: number }> = [];
  const coord = new Array<number>(grid.axes.length);
  const walk = (axis: number, weight: number): void => {
    if (weight === 0) return;
    if (axis === grid.axes.length) {
      const form = index.get(coord.join(','));
      if (form !== undefined) out.push({ form, weight });
      return;
    }
    const seg = segs[axis]!;
    if (seg.i0 === seg.i1 || seg.t === 0) {
      coord[axis] = seg.i0;
      walk(axis + 1, weight);
    } else if (seg.t === 1) {
      coord[axis] = seg.i1;
      walk(axis + 1, weight);
    } else {
      coord[axis] = seg.i0;
      walk(axis + 1, weight * (1 - seg.t));
      coord[axis] = seg.i1;
      walk(axis + 1, weight * seg.t);
    }
  };
  walk(0, 1);
  return out;
}

function evalGeometryAt<G>(
  grid: KeyGrid<G> | null,
  paramValues: Readonly<Record<string, number>>,
  blend: (weighted: Array<{ form: G; weight: number }>) => G | null,
): G | null {
  if (!grid || grid.cells.length === 0) return null;
  const weighted = evalGridWeighted(grid, paramValues, false);
  if (weighted.length === 0) return null;
  if (weighted.length === 1 && Math.abs(weighted[0]!.weight - 1) <= 1e-6) {
    return weighted[0]!.form;
  }
  return blend(weighted);
}

function evalChannelAt(
  grid: KeyGrid<ChannelValue>,
  paramValues: Readonly<Record<string, number>>,
  fallback: ChannelValue,
): ChannelValue {
  const isFlag = fallback.kind === 'flag';
  const weighted = evalGridWeighted(grid, paramValues, isFlag);
  if (weighted.length === 0) return fallback;
  if (fallback.kind === 'flag') {
    return weighted[0]!.form;
  }
  if (fallback.kind === 'scalar') {
    let acc = 0;
    let totalW = 0;
    for (let i = 0; i < weighted.length; i++) {
      const f = weighted[i]!.form;
      if (f.kind === 'scalar') {
        acc += f.value * weighted[i]!.weight;
        totalW += weighted[i]!.weight;
      }
    }
    return { kind: 'scalar', value: totalW > 0 ? acc + fallback.value * (1 - totalW) : fallback.value };
  }
  let r = 0;
  let g = 0;
  let b = 0;
  let totalW = 0;
  for (let i = 0; i < weighted.length; i++) {
    const f = weighted[i]!.form;
    if (f.kind === 'color') {
      const w = weighted[i]!.weight;
      r += f.color.red * w;
      g += f.color.green * w;
      b += f.color.blue * w;
      totalW += w;
    }
  }
  const rest = 1 - totalW;
  return {
    kind: 'color',
    color: {
      red: r + fallback.color.red * rest,
      green: g + fallback.color.green * rest,
      blue: b + fallback.color.blue * rest,
    },
  };
}

function blendNumberArrays(weighted: Array<{ arr: readonly number[]; weight: number }>): number[] {
  const len = weighted[0]!.arr.length;
  const out = new Array<number>(len).fill(0);
  for (let i = 0; i < weighted.length; i++) {
    const { arr, weight } = weighted[i]!;
    for (let k = 0; k < len; k++) out[k]! += (arr[k] ?? 0) * weight;
  }
  return out;
}

export function blendMeshOffsets(weighted: Array<{ form: MeshOffsets; weight: number }>): MeshOffsets {
  return { deltas: blendNumberArrays(weighted.map((w) => ({ arr: w.form.deltas, weight: w.weight }))) };
}

export function blendLatticePoints(weighted: Array<{ form: LatticePoints; weight: number }>): LatticePoints {
  return { points: blendNumberArrays(weighted.map((w) => ({ arr: w.form.points, weight: w.weight }))) };
}

export function blendPivot(weighted: Array<{ form: Pivot; weight: number }>): Pivot {
  let x = 0;
  let y = 0;
  let angle = 0;
  let scale = 0;
  for (let i = 0; i < weighted.length; i++) {
    const { form, weight } = weighted[i]!;
    x += form.x * weight;
    y += form.y * weight;
    angle += form.angle * weight;
    scale += form.scale * weight;
  }
  return { x, y, angle, scale };
}

/**
 * 将实体的几何网格与各通道网格打包为 CMO3 的单一笛卡尔积网格。
 * 稀疏十字网格（如 3×3 仅填充 5 格）会在打包前通过官方四角合成公式补齐完整笛卡尔积。
 * 无任何参数轴时也保证输出一个默认格点（官方 Editor 拒载空 keyforms 池）。
 */
export function bundleKeyforms<G>(
  geometryGrid: KeyGrid<G> | null,
  blendGeom: (weighted: Array<{ form: G; weight: number }>) => G | null,
  channels: Channels,
  statics: Partial<Record<Channel, ChannelValue>>,
  defaultGeom: G | null,
  sparseOps?: SparseGridOps<G>,
  defaultParams?: Readonly<Record<string, number>>,
): BundledKeyGrid<G> {
  const denseGeom =
    geometryGrid && sparseOps ? densifySparseKeyGrid(geometryGrid, sparseOps, defaultParams) : geometryGrid;
  const axisMap = new Map<string, Set<number>>();
  if (denseGeom) mergeAxisKeys(axisMap, denseGeom.axes);
  for (const ch of CHANNEL_VALUES) {
    const grid = channels[ch];
    if (grid) mergeAxisKeys(axisMap, grid.axes);
  }
  const axes: KeyAxis[] = [];
  for (const [parameter, keysSet] of axisMap) {
    const keys = Array.from(keysSet).sort((a, b) => a - b);
    if (keys.length > 0) axes.push({ parameter, keys });
  }

  // 仅在网格已覆盖完整笛卡尔积且无通道轨时走快速路径，防止向 .cmo3 写出残缺格点。
  const hasChannelGrid = CHANNEL_VALUES.some((ch) => {
    const g = channels[ch];
    return g !== undefined && g.axes.length > 0;
  });
  if (denseGeom && !hasChannelGrid && axes.length === denseGeom.axes.length) {
    const sameOrder = denseGeom.axes.every((ax, idx) => {
      const target = axes[idx]!;
      return (
        ax.parameter === target.parameter &&
        ax.keys.length === target.keys.length &&
        ax.keys.every((v, k) => v === target.keys[k])
      );
    });
    const fullCount = cartesianCellCount(denseGeom.axes);
    if (sameOrder && denseGeom.cells.length > 0 && denseGeom.cells.length === fullCount) {
      return {
        axes: denseGeom.axes.map((ax) => ({ parameter: ax.parameter, keys: [...ax.keys] })),
        cells: denseGeom.cells.map((cell) => {
          const chVals: Partial<Record<Channel, ChannelValue>> = {};
          for (const ch of CHANNEL_VALUES) {
            const g = channels[ch];
            const staticVal = statics[ch];
            if (g && g.axes.length === 0 && g.cells.length > 0) {
              chVals[ch] = g.cells[0]!.form;
            } else if (staticVal !== undefined) {
              chVals[ch] = staticVal;
            }
          }
          return { coordinate: [...cell.coordinate], geometry: cell.form, channels: chVals };
        }),
      };
    }
  }

  if (axes.length === 0) {
    const chVals: Partial<Record<Channel, ChannelValue>> = {};
    for (const ch of CHANNEL_VALUES) {
      const g = channels[ch];
      const staticVal = statics[ch];
      if (g && g.cells.length > 0) chVals[ch] = g.cells[0]!.form;
      else if (staticVal !== undefined) chVals[ch] = staticVal;
    }
    const g0 = denseGeom && denseGeom.cells.length > 0 ? denseGeom.cells[0]!.form : defaultGeom;
    return { axes: [], cells: [{ coordinate: [], geometry: g0, channels: chVals }] };
  }

  const cells: BundledKeyCell<G>[] = [];
  const coord = new Array<number>(axes.length);
  const paramValues: Record<string, number> = Object.create(null) as Record<string, number>;

  const emit = (axisIdx: number): void => {
    if (axisIdx === axes.length) {
      const geom = evalGeometryAt(denseGeom, paramValues, blendGeom) ?? defaultGeom;
      const chVals: Partial<Record<Channel, ChannelValue>> = {};
      for (const ch of CHANNEL_VALUES) {
        const g = channels[ch];
        const fallback = statics[ch];
        if (g) {
          chVals[ch] = evalChannelAt(g, paramValues, fallback ?? g.cells[0]?.form ?? { kind: 'scalar', value: 0 });
        } else if (fallback !== undefined) {
          chVals[ch] = fallback;
        }
      }
      cells.push({ coordinate: [...coord], geometry: geom, channels: chVals });
      return;
    }
    const ax = axes[axisIdx]!;
    for (let k = 0; k < ax.keys.length; k++) {
      coord[axisIdx] = k;
      paramValues[ax.parameter] = ax.keys[k]!;
      emit(axisIdx + 1);
    }
  };
  emit(0);
  return { axes, cells };
}

/** 剔除恒等于静态基准值的通道网格，保持回读后的 Live2dProject 紧凑整洁。 */
export function compactChannelGrid(
  axes: readonly KeyAxis[],
  cells: Array<{ coordinate: number[]; value: ChannelValue }>,
  neutralValue: ChannelValue,
): KeyGrid<ChannelValue> | null {
  if (axes.length === 0 || cells.length === 0) return null;
  let allNeutral = true;
  for (let i = 0; i < cells.length; i++) {
    if (!channelValEqual(cells[i]!.value, neutralValue)) {
      allNeutral = false;
      break;
    }
  }
  if (allNeutral) return null;
  return {
    axes: axes.map((ax) => ({ parameter: ax.parameter, keys: [...ax.keys] })),
    cells: cells.map((c) => ({ coordinate: [...c.coordinate], form: c.value })),
  };
}

/** 从 ChannelValue 提取标量值（非法类型返回 fallback）。 */
export function channelScalar(val: ChannelValue | undefined, fallback: number): number {
  return val && val.kind === 'scalar' ? val.value : fallback;
}

/** 从 ChannelValue 提取布尔标志。 */
export function channelFlag(val: ChannelValue | undefined, fallback: boolean): boolean {
  return val && val.kind === 'flag' ? val.value : fallback;
}

/** 从 ChannelValue 提取 RGB 颜色。 */
export function channelColor(val: ChannelValue | undefined, fallback: Rgb): Rgb {
  return val && val.kind === 'color' ? val.color : fallback;
}

export const MULTIPLY_IDENTITY: Rgb = RGB_WHITE;
export const SCREEN_IDENTITY: Rgb = RGB_BLACK;

export { deriveRenderRoot } from '../../core/renderRoot';
export { NUMBER_ARRAY_SPARSE_OPS, PIVOT_SPARSE_OPS, type SparseGridOps };
