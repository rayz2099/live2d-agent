/**
 * KeyForm 编辑辅助算法：镜像反射（Reflect）、四角合成（Synthesize Corners）、
 * 邻键插值、复制/粘贴与重置到默认姿势。
 */

import { clonePlain } from './clone';
import { computeAxisStrides, resolveKeyGridWeights } from './keyform';
import type {
  KeyCell,
  KeyGrid,
  LatticePoints,
  MeshOffsets,
  Parameter,
  Pivot,
} from './model';

function coordKey(coord: readonly number[]): string {
  return coord.join(',');
}

function cloneForm<F>(form: F): F {
  return clonePlain(form);
}

function mirrorPointsX(pts: readonly number[], centerX: number, cols?: number, rows?: number): number[] {
  const out = new Array<number>(pts.length);
  if (cols !== undefined && rows !== undefined) {
    const stride = cols + 1;
    for (let r = 0; r <= rows; r++) {
      for (let c = 0; c <= cols; c++) {
        const srcIdx = (r * stride + (cols - c)) * 2;
        const dstIdx = (r * stride + c) * 2;
        out[dstIdx] = centerX * 2 - pts[srcIdx]!;
        out[dstIdx + 1] = pts[srcIdx + 1]!;
      }
    }
    return out;
  }
  for (let i = 0; i < pts.length; i += 2) {
    out[i] = centerX * 2 - pts[i]!;
    out[i + 1] = pts[i + 1]!;
  }
  return out;
}

export type ReflectMode = 'inPlaceX' | 'symmetricKey' | 'oppositeObject';

export interface ReflectOptions {
  mode: ReflectMode;
  axisIndex?: number;
  centerX?: number;
  cols?: number;
  rows?: number;
}

/** 反射 MeshOffsets 单个载荷或整个 KeyGrid（含原地 X 翻转、对称键镜像 -30<->+30 与左右对象镜像）。 */
export function reflectKeyformPoints(
  pts: readonly number[],
  centerX = 0,
  cols?: number,
  rows?: number,
): number[] {
  return mirrorPointsX(pts, centerX, cols, rows);
}

/** 反射 Pivot（翻转 x 坐标并反转角度符号）。 */
export function reflectPivot(pivot: Pivot, centerX = 0): Pivot {
  return {
    x: centerX * 2 - pivot.x,
    y: pivot.y,
    angle: -pivot.angle,
    scale: pivot.scale,
  };
}

/**
 * 通用 KeyGrid 反射：
 * - inPlaceX：原地翻转所有目标格点的 X。
 * - symmetricKey：把 axisIndex 上 key[i] 的形状镜像写到对称 key[n-1-i]。
 * - oppositeObject：镜像全部格点生成对侧对象网格。
 */
export function reflectKeyform<F extends MeshOffsets | LatticePoints | Pivot>(
  grid: KeyGrid<F>,
  opts: ReflectOptions,
): KeyGrid<F> {
  const centerX = opts.centerX ?? 0;
  const mirrorForm = (form: F): F => {
    if ('deltas' in form) {
      return { deltas: mirrorPointsX(form.deltas, centerX) } as F;
    }
    if ('points' in form) {
      return { points: mirrorPointsX(form.points, centerX, opts.cols, opts.rows) } as F;
    }
    return reflectPivot(form, centerX) as F;
  };

  if (opts.mode === 'inPlaceX' || opts.mode === 'oppositeObject') {
    return {
      axes: grid.axes.map((a) => ({ parameter: a.parameter, keys: [...a.keys] })),
      cells: grid.cells.map((c) => ({
        coordinate: [...c.coordinate],
        form: mirrorForm(c.form),
      })),
    };
  }

  const axisIdx = opts.axisIndex ?? 0;
  const axis = grid.axes[axisIdx];
  if (!axis) {
    throw new Error(`symmetricKey 镜像缺少轴 ${axisIdx}`);
  }
  const n = axis.keys.length;
  const byCoord = new Map<string, KeyCell<F>>();
  for (const c of grid.cells) byCoord.set(coordKey(c.coordinate), c);

  const nextCells: KeyCell<F>[] = [];
  for (const c of grid.cells) {
    const mirrorCoord = [...c.coordinate];
    mirrorCoord[axisIdx] = n - 1 - (c.coordinate[axisIdx] ?? 0);
    const src = byCoord.get(coordKey(mirrorCoord));
    nextCells.push({
      coordinate: [...c.coordinate],
      form: src ? mirrorForm(src.form) : cloneForm(c.form),
    });
  }
  return {
    axes: grid.axes.map((a) => ({ parameter: a.parameter, keys: [...a.keys] })),
    cells: nextCells,
  };
}

function addForms<F>(a: F, b: F, base: F): F {
  if (typeof a === 'object' && a !== null && 'deltas' in a) {
    const da = (a as MeshOffsets).deltas;
    const db = (b as MeshOffsets).deltas;
    const d0 = (base as MeshOffsets).deltas;
    return { deltas: da.map((v, i) => v + (db[i] ?? 0) - (d0[i] ?? 0)) } as F;
  }
  if (typeof a === 'object' && a !== null && 'points' in a) {
    const pa = (a as LatticePoints).points;
    const pb = (b as LatticePoints).points;
    const p0 = (base as LatticePoints).points;
    return { points: pa.map((v, i) => v + (pb[i] ?? 0) - (p0[i] ?? 0)) } as F;
  }
  const ra = a as Pivot;
  const rb = b as Pivot;
  const r0 = base as Pivot;
  return {
    x: ra.x + rb.x - r0.x,
    y: ra.y + rb.y - r0.y,
    angle: ra.angle + rb.angle - r0.angle,
    scale: ra.scale + rb.scale - r0.scale,
  } as F;
}

/**
 * 四角合成（Synthesize Corners）：由双轴十字键（(i, midY) 与 (midX, j)）推导四个对角角点形状。
 * 公式：corner(i, j) = form(i, midY) + form(midX, j) - form(midX, midY)。
 */
export function synthesizeCorners<F extends MeshOffsets | LatticePoints | Pivot>(
  grid: KeyGrid<F>,
  neutralX?: number,
  neutralY?: number,
): KeyGrid<F> {
  if (grid.axes.length !== 2) {
    throw new Error('synthesizeCorners 仅适用于恰好绑定 2 条参数轴的 KeyGrid');
  }
  const nx = grid.axes[0]!.keys.length;
  const ny = grid.axes[1]!.keys.length;
  const midX = neutralX ?? Math.floor(nx / 2);
  const midY = neutralY ?? Math.floor(ny / 2);
  const byCoord = new Map<string, F>();
  for (const c of grid.cells) byCoord.set(coordKey(c.coordinate), c.form);

  const center = byCoord.get(coordKey([midX, midY]));
  if (!center) {
    throw new Error(`synthesizeCorners 缺少中心格点 (${midX}, ${midY})`);
  }

  for (let ix = 0; ix < nx; ix++) {
    for (let iy = 0; iy < ny; iy++) {
      if (ix === midX || iy === midY) continue;
      const hx = byCoord.get(coordKey([ix, midY]));
      const hy = byCoord.get(coordKey([midX, iy]));
      if (!hx || !hy) continue;
      byCoord.set(coordKey([ix, iy]), addForms(hx, hy, center));
    }
  }

  const cells: KeyCell<F>[] = [];
  for (const [key, form] of byCoord.entries()) {
    const parts = key.split(',').map((s) => Number(s));
    cells.push({ coordinate: parts, form: cloneForm(form) });
  }
  return {
    axes: grid.axes.map((a) => ({ parameter: a.parameter, keys: [...a.keys] })),
    cells,
  };
}

/** 根据当前参数权重在邻键间插值合成一份新载荷。 */
export function interpolateKeyform<F extends MeshOffsets | LatticePoints | Pivot>(
  grid: KeyGrid<F>,
  paramValues: Record<string, number>,
  paramMap?: Map<string, Parameter>,
): F | null {
  const weighted = resolveKeyGridWeights(grid, paramValues, paramMap);
  if (weighted.length === 0) return null;
  const sample = weighted[0]!.cell.form;
  if ('deltas' in sample) {
    const len = sample.deltas.length;
    const out = new Array<number>(len).fill(0);
    for (const wc of weighted) {
      const ds = (wc.cell.form as MeshOffsets).deltas;
      for (let i = 0; i < len; i++) out[i] = out[i]! + (ds[i] ?? 0) * wc.weight;
    }
    return { deltas: out } as F;
  }
  if ('points' in sample) {
    const len = sample.points.length;
    const out = new Array<number>(len).fill(0);
    for (const wc of weighted) {
      const ps = (wc.cell.form as LatticePoints).points;
      for (let i = 0; i < len; i++) out[i] = out[i]! + (ps[i] ?? 0) * wc.weight;
    }
    return { points: out } as F;
  }
  let x = 0;
  let y = 0;
  let angle = 0;
  let scale = 0;
  for (const wc of weighted) {
    const p = wc.cell.form as Pivot;
    x += p.x * wc.weight;
    y += p.y * wc.weight;
    angle += p.angle * wc.weight;
    scale += p.scale * wc.weight;
  }
  return { x, y, angle, scale } as F;
}

/** 复制指定坐标格点的深拷贝载荷。 */
export function copyKeyform<F>(grid: KeyGrid<F>, coordinate: readonly number[]): F | null {
  const key = coordKey(coordinate);
  const found = grid.cells.find((c) => coordKey(c.coordinate) === key);
  return found ? cloneForm(found.form) : null;
}

/** 将载荷粘贴/覆盖写入指定坐标格点，返回新 KeyGrid。 */
export function pasteKeyform<F>(
  grid: KeyGrid<F>,
  coordinate: readonly number[],
  form: F,
): KeyGrid<F> {
  const key = coordKey(coordinate);
  let replaced = false;
  const nextCells = grid.cells.map((c) => {
    if (coordKey(c.coordinate) === key) {
      replaced = true;
      return { coordinate: [...c.coordinate], form: cloneForm(form) };
    }
    return { coordinate: [...c.coordinate], form: cloneForm(c.form) };
  });
  if (!replaced) {
    nextCells.push({ coordinate: [...coordinate], form: cloneForm(form) });
  }
  // 保持字典序便于稳定序列化与 diff
  const strides = computeAxisStrides(grid.axes);
  nextCells.sort((a, b) => {
    let fa = 0;
    let fb = 0;
    for (let i = 0; i < strides.length; i++) {
      fa += (a.coordinate[i] ?? 0) * strides[i]!;
      fb += (b.coordinate[i] ?? 0) * strides[i]!;
    }
    return fa - fb;
  });
  return {
    axes: grid.axes.map((a) => ({ parameter: a.parameter, keys: [...a.keys] })),
    cells: nextCells,
  };
}

/** 将指定坐标格点重置为默认姿势格点载荷（或提供的 defaultForm）。 */
export function resetKeyformToDefault<F>(
  grid: KeyGrid<F>,
  targetCoord: readonly number[],
  defaultCoordOrForm: readonly number[] | F,
): KeyGrid<F> {
  if (Array.isArray(defaultCoordOrForm)) {
    const src = copyKeyform(grid, defaultCoordOrForm as readonly number[]);
    if (!src) throw new Error(`重置失败：默认格点 (${defaultCoordOrForm.join(',')}) 不存在`);
    return pasteKeyform(grid, targetCoord, src);
  }
  return pasteKeyform(grid, targetCoord, defaultCoordOrForm as F);
}
