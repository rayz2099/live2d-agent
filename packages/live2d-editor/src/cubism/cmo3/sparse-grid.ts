/**
 * 稀疏多维 KeyGrid 稠密化工具（供 `.cmo3` 与 `.moc3` 导出共用）。
 *
 * Cubism 运行时与 Editor 要求 KeyformGridSource 为完整笛卡尔积；当工程中存在十字稀疏格点
 * （例如 3×3 仅填充 5 个轴向格点而缺少 4 个四角时），按官方「四角合成」叠加公式补齐缺失格点，
 * 避免 .moc3 将缺失角点填成全零坐标 (0,0) 导致变形器坍塌。
 */

import type { KeyAxis, KeyCell, KeyGrid, Pivot } from '../../core/model';

export interface SparseGridOps<G> {
  /** center + sum(axisVal - center) 合成角点。 */
  synthesizeAdditive(center: G, axisSamples: readonly G[]): G;
  /** 当缺少中心或某轴样本时，按权重融合已有最近样本（严禁退化为全零）。 */
  blendWeighted(weighted: ReadonlyArray<{ form: G; weight: number }>): G;
}

function keyStr(coord: readonly number[]): string {
  return coord.join(',');
}

function closestNeutralIndex(keys: readonly number[], target = 0): number {
  let bestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < keys.length; i++) {
    const d = Math.abs(keys[i]! - target);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  return bestIdx;
}

/** 计算轴笛卡尔积格点总数。 */
export function cartesianCellCount(axes: readonly KeyAxis[]): number {
  if (axes.length === 0) return 1;
  let total = 1;
  for (const ax of axes) {
    if (ax.keys.length === 0) return 0;
    total *= ax.keys.length;
  }
  return total;
}

/** 将稀疏多维 KeyGrid 补齐为完整笛卡尔积；若已稠密则原样返回。 */
export function densifySparseKeyGrid<G>(
  grid: KeyGrid<G>,
  ops: SparseGridOps<G>,
  defaultParams?: Readonly<Record<string, number>>,
): KeyGrid<G> {
  if (grid.axes.length === 0 || grid.cells.length === 0) return grid;
  const total = cartesianCellCount(grid.axes);
  if (total === 0) return grid;
  const existing = new Map<string, KeyCell<G>>();
  for (const cell of grid.cells) {
    existing.set(keyStr(cell.coordinate), cell);
  }
  if (existing.size === total) return grid;

  const neutralCoord = grid.axes.map((ax) => closestNeutralIndex(ax.keys, defaultParams?.[ax.parameter] ?? 0));
  const centerCell = existing.get(keyStr(neutralCoord));
  const outCells: KeyCell<G>[] = [];
  const coord = new Array<number>(grid.axes.length);

  const walk = (axisIdx: number): void => {
    if (axisIdx === grid.axes.length) {
      const k = keyStr(coord);
      const hit = existing.get(k);
      if (hit) {
        outCells.push({ coordinate: [...coord], form: hit.form });
        return;
      }
      if (centerCell) {
        const samples: G[] = [];
        let ok = true;
        for (let a = 0; a < grid.axes.length; a++) {
          if (coord[a] === neutralCoord[a]) continue;
          const probe = neutralCoord.slice();
          probe[a] = coord[a]!;
          const axisCell = existing.get(keyStr(probe));
          if (!axisCell) {
            ok = false;
            break;
          }
          samples.push(axisCell.form);
        }
        if (ok && samples.length > 0) {
          outCells.push({
            coordinate: [...coord],
            form: ops.synthesizeAdditive(centerCell.form, samples),
          });
          return;
        }
      }
      // 退化稀疏网格：按坐标反距离加权已有格点，保证绝不写出全零坐标。
      const weighted: Array<{ form: G; weight: number }> = [];
      let wSum = 0;
      for (const cell of grid.cells) {
        let d2 = 0;
        for (let a = 0; a < grid.axes.length; a++) {
          const diff = (cell.coordinate[a] ?? 0) - coord[a]!;
          d2 += diff * diff;
        }
        const w = 1 / Math.max(1e-6, d2);
        weighted.push({ form: cell.form, weight: w });
        wSum += w;
      }
      const norm = weighted.map((item) => ({ form: item.form, weight: item.weight / wSum }));
      outCells.push({ coordinate: [...coord], form: ops.blendWeighted(norm) });
      return;
    }
    const len = grid.axes[axisIdx]!.keys.length;
    for (let i = 0; i < len; i++) {
      coord[axisIdx] = i;
      walk(axisIdx + 1);
    }
  };
  walk(0);
  return {
    axes: grid.axes.map((ax) => ({ parameter: ax.parameter, keys: [...ax.keys] })),
    cells: outCells,
  };
}

/** 浮点数组（Warp 控制点或 Mesh 偏移）的稀疏格点合成算子。 */
export const NUMBER_ARRAY_SPARSE_OPS: SparseGridOps<number[]> = {
  synthesizeAdditive(center, axisSamples) {
    const out = center.slice();
    for (let s = 0; s < axisSamples.length; s++) {
      const sample = axisSamples[s]!;
      const n = Math.min(out.length, sample.length);
      for (let i = 0; i < n; i++) {
        out[i] = out[i]! + (sample[i]! - center[i]!);
      }
    }
    return out;
  },
  blendWeighted(weighted) {
    const len = weighted[0]!.form.length;
    const out = new Array<number>(len).fill(0);
    for (const { form, weight } of weighted) {
      for (let i = 0; i < len; i++) out[i] = out[i]! + (form[i] ?? 0) * weight;
    }
    return out;
  },
};

/** 旋转变形器枢轴（Pivot）的稀疏格点合成算子。 */
export const PIVOT_SPARSE_OPS: SparseGridOps<Pivot> = {
  synthesizeAdditive(center, axisSamples) {
    let { x, y, angle, scale } = center;
    for (const s of axisSamples) {
      x += s.x - center.x;
      y += s.y - center.y;
      angle += s.angle - center.angle;
      scale += s.scale - center.scale;
    }
    return { x, y, angle, scale };
  },
  blendWeighted(weighted) {
    let x = 0;
    let y = 0;
    let angle = 0;
    let scale = 0;
    for (const { form, weight } of weighted) {
      x += form.x * weight;
      y += form.y * weight;
      angle += form.angle * weight;
      scale += form.scale * weight;
    }
    return { x, y, angle, scale };
  },
};
