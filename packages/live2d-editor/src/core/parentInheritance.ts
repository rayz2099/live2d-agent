/**
 * 父级运动部分继承与反向补偿引擎（纯 TS）。
 *
 * 思路（零 Cubism 导出损耗）：
 * - 通过对祖先变形器（如 HeadXY）采样并做 2D Procrustes 刚体分解得到 (tx, ty, θ)；
 * - 按逐顶点 translationWeight / rotationWeight / rootPinMap 计算期望位置与刚体跟随之差；
 * - 施加保长保厚约束后烘焙为标准 ArtMesh offsets（或 BlendShape），规则元数据写入 authoring.inheritanceRules 供重算与审计。
 */

import { clamp, clonePlain, defaultPoseOf, evalFlipAndStretch } from './curvatureRig';
import { upsertBlendShape } from './curvatureSway';
import { evaluateProject, worldToParentLocal } from './eval';
import { evalMeshOffsets } from './evalState';
import { projectLengthAndAreaConstraints } from './meshSculpt';
import type {
  KeyAxis,
  KeyGrid,
  Live2dProject,
  MeshOffsets,
  ParentInheritanceMode,
  ParentInheritanceRule,
} from './model';
import { solveProcrustesRigid2D } from './procrustesAudit';

export const INHERITANCE_MODES: readonly ParentInheritanceMode[] = [
  'world_space_pin',
  'parent_motion_cancel',
  'partial_inherit',
  'inverse_follow',
  'relative_motion',
];

export interface ApplyParentInheritanceSpec {
  id?: string;
  target: string;
  source: string;
  mode?: ParentInheritanceMode;
  translationWeight?: number;
  rotationWeight?: number;
  translationWeightMap?: string;
  rotationWeightMap?: string;
  rootPinMap?: string;
  parameterIds?: string[];
  blendShapeParam?: string;
  preserveAttachment?: boolean;
  preserveLength?: boolean;
  replace?: boolean;
}

export interface ParentInheritanceResult {
  rule: ParentInheritanceRule;
  affectedKeyforms: number;
  maxCancelPx: number;
  parentFollowBeforePct: number;
  parentFollowAfterPct: number;
  maxEdgeStretch: number;
  flippedTriangles: number;
  targetMode: 'keygrid' | 'blendshape';
  warnings: string[];
}

function defaultWeightsForMode(mode: ParentInheritanceMode): { t: number; r: number } {
  switch (mode) {
    case 'world_space_pin':
    case 'parent_motion_cancel':
      return { t: 0, r: 0 };
    case 'partial_inherit':
      return { t: 0.5, r: 0.5 };
    case 'inverse_follow':
      return { t: -0.25, r: -0.2 };
    case 'relative_motion':
      return { t: 0.35, r: 0.25 };
  }
}

function collectAncestorIds(project: Live2dProject, startParent: string | null): Set<string> {
  const map = new Map(project.deformers.map((d) => [d.id, d]));
  const out = new Set<string>();
  let cur = startParent;
  while (cur && !out.has(cur)) {
    out.add(cur);
    cur = map.get(cur)?.parent ?? null;
  }
  return out;
}

function collectSourceAxes(project: Live2dProject, sourceId: string, paramIds?: readonly string[]): KeyAxis[] {
  const paramMap = new Map(project.parameters.map((p) => [p.id, p]));
  if (paramIds && paramIds.length > 0) {
    if (paramIds.length > 2) {
      throw new Error(`parentInheritance 最多支持 2 条参数轴（收到 ${paramIds.length} 条），请拆分规则或指定更少 parameterIds`);
    }
    return paramIds.map((pid) => {
      const p = paramMap.get(pid);
      if (!p) throw new Error(`未找到参数 "${pid}"`);
      const keys = [...new Set([p.min, p.default, p.max])].sort((a, b) => a - b);
      return { parameter: pid, keys };
    });
  }
  const def = project.deformers.find((d) => d.id === sourceId);
  if (!def) throw new Error(`未找到源变形器 "${sourceId}"`);
  const axes = def.kind === 'warp' ? def.lattice?.axes ?? [] : def.pivot?.axes ?? [];
  if (axes.length === 0) {
    throw new Error(`源变形器 "${sourceId}" 未绑定任何参数轴，请显式传入 parameterIds`);
  }
  if (axes.length > 2) {
    throw new Error(`源变形器 "${sourceId}" 绑定了 ${axes.length} 条参数轴（超出 2 轴上限），请显式传入 <=2 个 parameterIds`);
  }
  return axes.map((a) => ({ parameter: a.parameter, keys: [...a.keys] }));
}

function loadWeightMap(project: Live2dProject, meshId: string, name: string | undefined, vCount: number): number[] | null {
  if (!name) return null;
  const g = project.authoring.vertexGroups.find((vg) => vg.mesh === meshId && vg.name === name);
  if (!g) throw new Error(`网格 ${meshId} 未找到权重组 "${name}"`);
  if (g.weights.length !== vCount) {
    throw new Error(`权重组 "${name}" 顶点数 (${g.weights.length}) 与网格 (${vCount}) 不匹配`);
  }
  return g.weights;
}

function computeRootPinWeights(
  restWorld: readonly number[],
  rootPinMap: number[] | null,
  preserveAttachment: boolean,
): number[] {
  const vCount = Math.floor(restWorld.length / 2);
  const pins = new Array<number>(vCount).fill(0);
  if (rootPinMap) {
    for (let v = 0; v < vCount; v++) pins[v] = clamp(rootPinMap[v]!, 0, 1);
    return pins;
  }
  if (!preserveAttachment) return pins;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let v = 0; v < vCount; v++) {
    const y = restWorld[v * 2 + 1]!;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const spanY = Math.max(1, maxY - minY);
  // 垂直挂件顶部 12% 默认随父级贴合，避免头纱/长发与头顶产生撕裂接缝。
  for (let v = 0; v < vCount; v++) {
    const u = clamp((restWorld[v * 2 + 1]! - minY) / spanY, 0, 1);
    if (u <= 0.08) pins[v] = 1;
    else if (u < 0.22) pins[v] = 1 - (u - 0.08) / 0.14;
  }
  return pins;
}

function cartesianIndices(axes: readonly KeyAxis[]): number[][] {
  if (axes.length === 0) return [];
  let combos: number[][] = [[]];
  for (const ax of axes) {
    const next: number[][] = [];
    for (const c of combos) {
      for (let i = 0; i < ax.keys.length; i++) next.push([...c, i]);
    }
    combos = next;
  }
  return combos;
}

function computeDesiredPoints(
  restWorld: readonly number[],
  fit: NonNullable<ReturnType<typeof solveProcrustesRigid2D>>,
  tBase: number,
  rBase: number,
  tMap: number[] | null,
  rMap: number[] | null,
  rootPins: readonly number[],
): { desired: number[]; fullRigid: number[] } {
  const vCount = fit.count;
  const fullAng = Math.atan2(fit.sin, fit.cos);
  const dxC = fit.curCx - fit.restCx;
  const dyC = fit.curCy - fit.restCy;
  const desired = new Array<number>(vCount * 2);
  const fullRigid = new Array<number>(vCount * 2);
  for (let v = 0; v < vCount; v++) {
    const px = restWorld[v * 2]! - fit.restCx;
    const py = restWorld[v * 2 + 1]! - fit.restCy;
    fullRigid[v * 2] = fit.curCx + fit.cos * px - fit.sin * py;
    fullRigid[v * 2 + 1] = fit.curCy + fit.sin * px + fit.cos * py;

    const pin = rootPins[v]!;
    const rawTw = clamp(tBase * (tMap ? tMap[v]! : 1), -1, 1);
    const rawRw = clamp(rBase * (rMap ? rMap[v]! : 1), -1, 1);
    const tw = rawTw + (1 - rawTw) * pin;
    const rw = rawRw + (1 - rawRw) * pin;
    const ang = fullAng * rw;
    const ca = Math.cos(ang);
    const sa = Math.sin(ang);
    desired[v * 2] = fit.restCx + dxC * tw + (ca * px - sa * py);
    desired[v * 2 + 1] = fit.restCy + dyC * tw + (sa * px + ca * py);
  }
  return { desired, fullRigid };
}

function avgDisp(a: readonly number[], b: readonly number[]): number {
  const vCount = Math.floor(Math.min(a.length, b.length) / 2);
  if (vCount === 0) return 0;
  let sum = 0;
  for (let v = 0; v < vCount; v++) {
    sum += Math.hypot(b[v * 2]! - a[v * 2]!, b[v * 2 + 1]! - a[v * 2 + 1]!);
  }
  return sum / vCount;
}

function ensureCompatibleGrid(
  grid: KeyGrid<MeshOffsets> | null,
  axes: readonly KeyAxis[],
  baseLen: number,
  meshId: string,
  paramMap: Map<string, { default: number }>,
): { grid: KeyGrid<MeshOffsets>; mergedAxes: KeyAxis[] } {
  if (!grid || grid.axes.length === 0) {
    return {
      grid: { axes: axes.map((a) => ({ parameter: a.parameter, keys: [...a.keys] })), cells: [] },
      mergedAxes: axes.map((a) => ({ parameter: a.parameter, keys: [...a.keys] })),
    };
  }
  const existingMap = new Map(grid.axes.map((a) => [a.parameter, a]));
  const mergedNames = [...new Set([...grid.axes.map((a) => a.parameter), ...axes.map((a) => a.parameter)])];
  if (mergedNames.length > 2) {
    throw new Error(
      `ArtMesh ${meshId} 现有 offsets 轴 [${grid.axes.map((a) => a.parameter).join(', ')}] 与规则轴 [${axes.map((a) => a.parameter).join(', ')}] 合并超过 2 轴上限；请改用单轴 blendShapeParam`,
    );
  }
  const mergedAxes: KeyAxis[] = mergedNames.map((name) => {
    const eKeys = existingMap.get(name)?.keys ?? [];
    const nKeys = axes.find((a) => a.parameter === name)?.keys ?? [];
    return { parameter: name, keys: [...new Set([...eKeys, ...nKeys])].sort((a, b) => a - b) };
  });
  // 保持既有 cell 坐标对齐到新 mergedAxes；新增轴优先映射到最接近参数默认值的键。
  const nextGrid: KeyGrid<MeshOffsets> = {
    axes: mergedAxes,
    cells: grid.cells.map((c) => ({
      coordinate: mergedAxes.map((ax) => {
        const oldIdx = grid.axes.findIndex((o) => o.parameter === ax.parameter);
        if (oldIdx < 0) {
          const defVal = paramMap.get(ax.parameter)?.default ?? 0;
          let best = 0;
          let bestD = Infinity;
          for (let i = 0; i < ax.keys.length; i++) {
            const d = Math.abs(ax.keys[i]! - defVal);
            if (d < bestD) {
              bestD = d;
              best = i;
            }
          }
          return best;
        }
        const oldVal = grid.axes[oldIdx]!.keys[c.coordinate[oldIdx]!]!;
        return ax.keys.findIndex((k) => Math.abs(k - oldVal) < 1e-6);
      }),
      form: { deltas: clonePlain(c.form.deltas.length === baseLen ? c.form.deltas : new Array<number>(baseLen).fill(0)) },
    })),
  };
  return { grid: nextGrid, mergedAxes };
}

/** 创建或重算父级运动继承/抵消规则，产物烘焙为标准 ArtMesh offsets 或 BlendShape。 */
export function applyParentInheritance(
  project: Live2dProject,
  spec: ApplyParentInheritanceSpec,
): ParentInheritanceResult {
  const mesh = project.meshes.find((m) => m.id === spec.target);
  if (!mesh || !mesh.geometry || mesh.geometry.indices.length < 3) {
    throw new Error(`未找到有效目标 ArtMesh: ${spec.target}`);
  }
  const ancestors = collectAncestorIds(project, mesh.parent);
  if (!ancestors.has(spec.source)) {
    throw new Error(`源变形器 "${spec.source}" 不是目标网格 "${spec.target}" 的祖先节点`);
  }
  const mode: ParentInheritanceMode = spec.mode ?? 'partial_inherit';
  if (!INHERITANCE_MODES.includes(mode)) {
    throw new Error(`未知继承模式 "${String(mode)}"`);
  }
  const defaults = defaultWeightsForMode(mode);
  const tWeight = spec.translationWeight ?? defaults.t;
  const rWeight = spec.rotationWeight ?? defaults.r;
  const minW = mode === 'inverse_follow' ? -1 : 0;
  if (!Number.isFinite(tWeight) || tWeight < minW || tWeight > 1) {
    throw new Error(`translationWeight 超出范围 [${minW}, 1]: ${String(tWeight)}`);
  }
  if (!Number.isFinite(rWeight) || rWeight < minW || rWeight > 1) {
    throw new Error(`rotationWeight 超出范围 [${minW}, 1]: ${String(rWeight)}`);
  }

  const rules = project.authoring.inheritanceRules ?? [];
  const prevRule = rules.find((r) => (spec.id ? r.id === spec.id : r.target === spec.target && r.source === spec.source));
  const warnings: string[] = [];
  if (prevRule && spec.replace === false) {
    throw new Error(`已存在针对 ${spec.target} ← ${spec.source} 的规则 "${prevRule.id}"，请先删除或传 replace: true`);
  }
  if (prevRule) {
    if (prevRule.target !== spec.target) {
      throw new Error(
        `规则 ID "${prevRule.id}" 已绑定目标网格 "${prevRule.target}"，禁止跨目标覆盖为 "${spec.target}"`,
      );
    }
    if (prevRule.source !== spec.source || (prevRule.blendShapeParam ?? null) !== (spec.blendShapeParam ?? null)) {
      throw new Error(
        `规则 "${prevRule.id}" 的源节点 (${prevRule.source} → ${spec.source}) 或目标槽位 (${prevRule.blendShapeParam ?? "offsets"} → ${spec.blendShapeParam ?? "offsets"}) 与既有规则不一致，请先删除或撤销旧规则后重建`,
      );
    }
  }

  const axes = collectSourceAxes(project, spec.source, spec.parameterIds);
  if (spec.blendShapeParam && axes.length !== 1) {
    throw new Error('写入 blendShapeParam 时仅支持单条源参数轴');
  }

  const restPose = project.restPose;
  const paramMap = new Map(project.parameters.map((p) => [p.id, p]));
  const baseLen = mesh.geometry.positions.length;
  const vCount = Math.floor(baseLen / 2);
  const indices = mesh.geometry.indices;

  const tMap = loadWeightMap(project, mesh.id, spec.translationWeightMap, vCount);
  const rMap = loadWeightMap(project, mesh.id, spec.rotationWeightMap, vCount);
  const pinMap = loadWeightMap(project, mesh.id, spec.rootPinMap, vCount);

  // 采样纯父级刚体运动时剥离目标网格自身形变，避免把手动曲率误当成父级位移抵消掉。
  const neutralMeshProject = clonePlain(project);
  const neutralMesh = neutralMeshProject.meshes.find((m) => m.id === mesh.id)!;
  neutralMesh.offsets = null;
  neutralMesh.shapes = [];
  const neutralRestScene = evaluateProject(neutralMeshProject, restPose, { skipGlues: true, bypassCache: true });
  const neutralRestWorld = neutralRestScene.meshes[mesh.id]!.positions.slice();

  const curRestScene = evaluateProject(project, restPose, { skipGlues: true, bypassCache: true });
  const curRestWorld = curRestScene.meshes[mesh.id]!.positions.slice();
  const rootPins = computeRootPinWeights(curRestWorld, pinMap, spec.preserveAttachment !== false);

  const ruleId = spec.id?.trim() || prevRule?.id || `Inherit_${mesh.id}_${spec.source}`;
  const rule: ParentInheritanceRule = {
    id: ruleId,
    target: mesh.id,
    source: spec.source,
    mode,
    translationWeight: tWeight,
    rotationWeight: rWeight,
    translationWeightMap: spec.translationWeightMap,
    rotationWeightMap: spec.rotationWeightMap,
    rootPinMap: spec.rootPinMap,
    parameterIds: axes.map((a) => a.parameter),
    blendShapeParam: spec.blendShapeParam,
    preserveAttachment: spec.preserveAttachment !== false,
    preserveLength: spec.preserveLength !== false,
  };

  let targetMode: 'keygrid' | 'blendshape' = spec.blendShapeParam ? 'blendshape' : 'keygrid';
  let mergedAxes: KeyAxis[] = axes;
  let nextGrid: KeyGrid<MeshOffsets> | null = null;
  if (!spec.blendShapeParam) {
    const compat = ensureCompatibleGrid(mesh.offsets, axes, baseLen, mesh.id, paramMap);
    nextGrid = compat.grid;
    mergedAxes = compat.mergedAxes;
  }

  const combos = cartesianIndices(mergedAxes);
  const defPose = defaultPoseOf(project);
  const baseOffsDefaults = evalMeshOffsets(mesh.offsets, baseLen, defPose, paramMap);
  const origOffsetsBackup = clonePlain(mesh.offsets);

  let affectedKeyforms = 0;
  let maxCancelPx = 0;
  let worstFlip = 0;
  let worstStretch = 1;
  let beforeFollowSum = 0;
  let afterFollowSum = 0;
  let motionSamples = 0;

  for (const coord of combos) {
    const cellPose: Record<string, number> = { ...restPose };
    for (let i = 0; i < mergedAxes.length; i++) {
      cellPose[mergedAxes[i]!.parameter] = mergedAxes[i]!.keys[coord[i]!]!;
    }
    const neutralPoseScene = evaluateProject(neutralMeshProject, cellPose, { skipGlues: true, bypassCache: true });
    const neutralPoseWorld = neutralPoseScene.meshes[mesh.id]!.positions;
    const fit = solveProcrustesRigid2D(neutralRestWorld, neutralPoseWorld);
    if (!fit) continue;

    const parentShift = avgDisp(neutralRestWorld, neutralPoseWorld);
    const { desired, fullRigid } = computeDesiredPoints(
      neutralRestWorld,
      fit,
      tWeight,
      rWeight,
      tMap,
      rMap,
      rootPins,
    );
    let oldDeltaWorld: number[] | null = null;
    if (prevRule) {
      let oldMapsValid = true;
      const tryLoadOld = (name: string | undefined): number[] | null => {
        if (!name) return null;
        const g = project.authoring.vertexGroups.find((vg) => vg.mesh === mesh.id && vg.name === name);
        if (!g || g.weights.length !== vCount) {
          oldMapsValid = false;
          const msg = `旧规则 "${prevRule.id}" 引用的权重组 "${name}" 已缺失或顶点数不匹配，跳过旧规则解析抵消`;
          if (!warnings.includes(msg)) warnings.push(msg);
          return null;
        }
        return g.weights;
      };
      const oldTMap = tryLoadOld(prevRule.translationWeightMap);
      const oldRMap = tryLoadOld(prevRule.rotationWeightMap);
      const oldPinMap = tryLoadOld(prevRule.rootPinMap);
      if (oldMapsValid) {
        const oldPins = computeRootPinWeights(curRestWorld, oldPinMap, prevRule.preserveAttachment !== false);
        const oldRes = computeDesiredPoints(
          neutralRestWorld,
          fit,
          prevRule.translationWeight,
          prevRule.rotationWeight,
          oldTMap,
          oldRMap,
          oldPins,
        );
        oldDeltaWorld = oldRes.desired.map((val, idx) => val - oldRes.fullRigid[idx]!);
      }
    }

    const poseScene = evaluateProject(project, cellPose, { skipGlues: true, bypassCache: true });
    const poseWorld = poseScene.meshes[mesh.id]!.positions;
    let finalWorld = new Array<number>(baseLen);
    for (let i = 0; i < baseLen; i++) {
      const newDelta = desired[i]! - fullRigid[i]!;
      const prevDelta = oldDeltaWorld ? oldDeltaWorld[i]! : 0;
      finalWorld[i] = poseWorld[i]! + (newDelta - prevDelta);
    }

    if (spec.preserveLength !== false && parentShift > 0.1) {
      finalWorld = projectLengthAndAreaConstraints(curRestWorld, finalWorld, indices, {
        preserveLength: 0.9,
        preserveThickness: 0.55,
        preventFlip: true,
        iterations: 10,
        pinWeights: rootPins,
      });
    }

    let cellMaxCancel = 0;
    for (let v = 0; v < vCount; v++) {
      const d = Math.hypot(finalWorld[v * 2]! - poseWorld[v * 2]!, finalWorld[v * 2 + 1]! - poseWorld[v * 2 + 1]!);
      if (d > cellMaxCancel) cellMaxCancel = d;
    }
    if (cellMaxCancel > maxCancelPx) maxCancelPx = cellMaxCancel;

    if (parentShift > 0.5) {
      const afterShift = avgDisp(curRestWorld, finalWorld);
      beforeFollowSum += 100;
      afterFollowSum += clamp((afterShift / parentShift) * 100, 0, 200);
      motionSamples++;
    }

    const check = evalFlipAndStretch(curRestWorld, finalWorld, indices);
    if (check.flippedTriangles > worstFlip) worstFlip = check.flippedTriangles;
    if (check.maxEdgeStretch > worstStretch) worstStretch = check.maxEdgeStretch;

    if (spec.blendShapeParam) {
      const axisParam = mergedAxes[0]!;
      const val = cellPose[axisParam.parameter]!;
      const defKey = paramMap.get(axisParam.parameter)?.default ?? 0;
      if (Math.abs(val - defKey) < 1e-6) continue;
      const shapeDeltas = new Array<number>(baseLen);
      for (let v = 0; v < vCount; v++) {
        const [rlx, rly] = worldToParentLocal(project, poseScene, mesh.parent, poseWorld[v * 2]!, poseWorld[v * 2 + 1]!);
        const [nlx, nly] = worldToParentLocal(project, poseScene, mesh.parent, finalWorld[v * 2]!, finalWorld[v * 2 + 1]!);
        shapeDeltas[v * 2] = baseOffsDefaults[v * 2]! + (nlx - rlx);
        shapeDeltas[v * 2 + 1] = baseOffsDefaults[v * 2 + 1]! + (nly - rly);
      }
      upsertBlendShape(project, 'mesh', mesh.id, spec.blendShapeParam, val, { deltas: shapeDeltas });
      affectedKeyforms++;
    } else if (nextGrid) {
      const origDeltas = evalMeshOffsets(origOffsetsBackup, baseLen, cellPose, paramMap);
      const nextDeltas = new Array<number>(baseLen);
      for (let v = 0; v < vCount; v++) {
        const [rlx, rly] = worldToParentLocal(project, poseScene, mesh.parent, poseWorld[v * 2]!, poseWorld[v * 2 + 1]!);
        const [nlx, nly] = worldToParentLocal(project, poseScene, mesh.parent, finalWorld[v * 2]!, finalWorld[v * 2 + 1]!);
        nextDeltas[v * 2] = origDeltas[v * 2]! + (nlx - rlx);
        nextDeltas[v * 2 + 1] = origDeltas[v * 2 + 1]! + (nly - rly);
      }
      const existingCell = nextGrid.cells.find(
        (c) => c.coordinate.length === coord.length && c.coordinate.every((v, idx) => v === coord[idx]),
      );
      if (existingCell) existingCell.form.deltas = nextDeltas;
      else nextGrid.cells.push({ coordinate: coord, form: { deltas: nextDeltas } });
      affectedKeyforms++;
    }
  }

  if (nextGrid) mesh.offsets = nextGrid;
  if (prevRule) {
    warnings.push(`已更新既有继承规则 "${prevRule.id}"（已按旧规则解析抵消项避免双倍叠加）`);
  }
  const nextRules = rules.filter((r) => r.id !== rule.id);
  nextRules.push(rule);
  project.authoring.inheritanceRules = nextRules;

  return {
    rule,
    affectedKeyforms,
    maxCancelPx: Math.round(maxCancelPx * 100) / 100,
    parentFollowBeforePct: motionSamples > 0 ? Math.round((beforeFollowSum / motionSamples) * 10) / 10 : 100,
    parentFollowAfterPct: motionSamples > 0 ? Math.round((afterFollowSum / motionSamples) * 10) / 10 : 100,
    maxEdgeStretch: worstStretch,
    flippedTriangles: worstFlip,
    targetMode,
    warnings,
  };
}

/** 列出全部或指定目标网格的父级继承规则。 */
export function listParentInheritanceRules(project: Live2dProject, target?: string): ParentInheritanceRule[] {
  const rules = project.authoring.inheritanceRules ?? [];
  return target ? rules.filter((r) => r.target === target) : [...rules];
}

/** 删除指定继承规则元数据（不回滚已烘焙的关键形；如需回滚请使用 undo/transaction）。 */
export function deleteParentInheritanceRule(project: Live2dProject, ruleId: string): boolean {
  const rules = project.authoring.inheritanceRules ?? [];
  const next = rules.filter((r) => r.id !== ruleId);
  if (next.length === rules.length) return false;
  project.authoring.inheritanceRules = next;
  return true;
}
