/**
 * Glue 接缝吸附阶段（对应 Core _csmiAffectArtMeshes）。
 *
 * 必须在所有 Deformer 变换完毕后再原地修改两个网格的世界顶点坐标；
 * 权重 weightA/weightB 表示各自"拉向对方"的静态系数。
 */

import type { Glue } from './model';

/**
 * 原地应用所有 Glue 成对吸附。
 * intensities 可为 Record<glueId或index字符串, number> 或按 glues 顺序排列的数组。
 */
export function applyGlues(
  glues: readonly Glue[],
  meshPositions: Map<string, number[]> | Record<string, number[]>,
  intensities: readonly number[] | Record<string, number> = [],
): void {
  const getPos = (id: string): number[] | undefined => {
    if (meshPositions instanceof Map) return meshPositions.get(id);
    return meshPositions[id];
  };
  const getIntensity = (glue: Glue, gi: number): number => {
    if (Array.isArray(intensities)) {
      const v = intensities[gi];
      return v !== undefined ? v : glue.intensity;
    }
    const rec = intensities as Record<string, number>;
    if (glue.id !== null && rec[glue.id] !== undefined) return rec[glue.id]!;
    const byIdx = rec[String(gi)];
    if (byIdx !== undefined) return byIdx;
    return glue.intensity;
  };

  for (let gi = 0; gi < glues.length; gi++) {
    const glue = glues[gi]!;
    if (glue.meshA === glue.meshB) continue;
    const posA = getPos(glue.meshA);
    const posB = getPos(glue.meshB);
    if (!posA || !posB) {
      throw new Error(`Glue 引用了不存在的网格: ${glue.meshA} / ${glue.meshB}`);
    }
    const intensity = getIntensity(glue, gi);
    if (intensity === 0) continue;
    for (let k = 0; k < glue.pairs.length; k++) {
      const pair = glue.pairs[k]!;
      const ia = pair.a * 2;
      const ib = pair.b * 2;
      if (ia + 1 >= posA.length || ib + 1 >= posB.length) {
        throw new Error(
          `Glue 顶点下标越界: ${glue.meshA}[${pair.a}] / ${glue.meshB}[${pair.b}]`,
        );
      }
      const ax = posA[ia]!;
      const ay = posA[ia + 1]!;
      const bx = posB[ib]!;
      const by = posB[ib + 1]!;
      const dx = bx - ax;
      const dy = by - ay;
      const ka = pair.weightA * intensity;
      const kb = pair.weightB * intensity;
      posA[ia] = ax + dx * ka;
      posA[ia + 1] = ay + dy * ka;
      posB[ib] = bx - dx * kb;
      posB[ib + 1] = by - dy * kb;
    }
  }
}
