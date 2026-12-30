/**
 * runtimePreview 与 perfAudit 内部共享的轻量几何安全与可执行物理组判定（避免 core 层反向依赖浏览器渲染模块）。
 */

import type { EvaluatedScene } from './eval';
import type { Live2dProject, PhysicsGroup } from './model';

export interface SceneMetricsLite {
  flippedTriangles: number;
  degenerateTriangles: number;
  invalidGeometry: number;
  maxEdgeStretch: number;
}

/** 筛选具备真实粒子段且至少绑定一个有效输出参数与顶点下标的可执行物理组。 */
export function getExecutablePhysicsGroups(project: Live2dProject): PhysicsGroup[] {
  const paramIds = new Set(project.parameters.map((p) => p.id));
  return project.physics.groups.filter(
    (g) =>
      g.segments.length > 0 &&
      g.outputs.some((o) => o.vertex >= 1 && o.vertex <= g.segments.length && paramIds.has(o.parameter)),
  );
}

export function computeSceneMetricsLite(
  scene: EvaluatedScene,
  restScene: EvaluatedScene,
): SceneMetricsLite {
  let flipped = 0;
  let degenerate = 0;
  let invalid = 0;
  let maxStretch = 1;
  for (const m of scene.orderedMeshes) {
    if (!m.visible || m.opacity <= 0.001) continue;
    const rm = restScene.meshes[m.id];
    if (!rm || rm.positions.length !== m.positions.length) continue;
    const rp = rm.positions;
    const cp = m.positions;
    const idx = m.indices;
    const vCount = Math.floor(cp.length / 2);
    for (let i = 0; i + 2 < idx.length; i += 3) {
      const a = idx[i]!;
      const b = idx[i + 1]!;
      const c = idx[i + 2]!;
      if (
        !Number.isInteger(a) || a < 0 || a >= vCount ||
        !Number.isInteger(b) || b < 0 || b >= vCount ||
        !Number.isInteger(c) || c < 0 || c >= vCount
      ) {
        invalid++;
        maxStretch = Infinity;
        continue;
      }
      const rax = rp[a * 2]!;
      const ray = rp[a * 2 + 1]!;
      const rbx = rp[b * 2]!;
      const rby = rp[b * 2 + 1]!;
      const rcx = rp[c * 2]!;
      const rcy = rp[c * 2 + 1]!;
      const cax = cp[a * 2]!;
      const cay = cp[a * 2 + 1]!;
      const cbx = cp[b * 2]!;
      const cby = cp[b * 2 + 1]!;
      const ccx = cp[c * 2]!;
      const ccy = cp[c * 2 + 1]!;
      if (
        !Number.isFinite(rax) || !Number.isFinite(ray) ||
        !Number.isFinite(rbx) || !Number.isFinite(rby) ||
        !Number.isFinite(rcx) || !Number.isFinite(rcy) ||
        !Number.isFinite(cax) || !Number.isFinite(cay) ||
        !Number.isFinite(cbx) || !Number.isFinite(cby) ||
        !Number.isFinite(ccx) || !Number.isFinite(ccy)
      ) {
        invalid++;
        maxStretch = Infinity;
        continue;
      }
      const ra = (rbx - rax) * (rcy - ray) - (rby - ray) * (rcx - rax);
      const ca = (cbx - cax) * (ccy - cay) - (cby - cay) * (ccx - cax);
      if (Math.abs(ra) > 1e-3) {
        if (ra * ca < 0) flipped++;
        else if (Math.abs(ca) <= 1e-3) degenerate++;
      }
      const pairs: Array<[number, number]> = [[a, b], [b, c], [c, a]];
      for (const [u, v] of pairs) {
        const rl = Math.hypot(rp[v * 2]! - rp[u * 2]!, rp[v * 2 + 1]! - rp[u * 2 + 1]!);
        const cl = Math.hypot(cp[v * 2]! - cp[u * 2]!, cp[v * 2 + 1]! - cp[u * 2 + 1]!);
        if (!Number.isFinite(rl) || !Number.isFinite(cl)) {
          invalid++;
          maxStretch = Infinity;
          continue;
        }
        if (rl < 1.5) continue;
        const s = cl / rl;
        if (!Number.isFinite(s)) {
          invalid++;
          maxStretch = Infinity;
        } else if (s > maxStretch) {
          maxStretch = s;
        }
      }
    }
  }
  return {
    flippedTriangles: flipped,
    degenerateTriangles: degenerate,
    invalidGeometry: invalid,
    maxEdgeStretch: maxStretch,
  };
}
