/**
 * 变体切换、表情（.exp3.json）、互斥姿态组（.pose3.json）与命中区（HitArea）管理引擎。
 *
 * 严格对齐 Cubism 5.3 sidecar 规范（sidecars.ts）：
 * - 表情与姿态写入 project.advanced.expressions / project.advanced.pose；
 * - HitArea 同步维护 project.hitAreas 与 project.advanced.hitAreas，避免 model3 与 RigIR 脱节；
 * - 变体切换通过 ArtMesh OPACITY 通道关键形实现（而非改写 Part.visible 或仅写非离屏 Part.channels），
 *   确保在编辑器时间线、.moc3 与 .cmo3 导出中表现完全一致。
 */

import { isValidCubismId } from './cubismId';
import { setChannelKeyforms } from './curvatureSway';
import { normalizeParameterValue } from './keyform';
import type {
  ChannelValue,
  ExpressionBlend,
  ExpressionDef,
  ExpressionParameter,
  HitArea,
  KeyGrid,
  Live2dProject,
  Parameter,
  Part,
  PoseDef,
  PoseEntry,
} from './model';

export const EXPRESSION_BLENDS: readonly ExpressionBlend[] = ['ADD', 'MULTIPLY', 'OVERWRITE'];

export interface UpsertExpressionSpec {
  id: string;
  name?: string;
  fadeIn?: number;
  fadeOut?: number;
  parameters: Array<{
    parameter: string;
    blend: ExpressionBlend;
    value: number;
  }>;
  replace?: boolean;
}

export interface SetPoseSpec {
  fadeIn?: number;
  groups: Array<Array<{ part: string; links?: string[] }>>;
}

export interface VariantGroupSpec {
  label?: string;
  parts?: string[];
  meshes?: string[];
}

export interface CreateVariantSwitchSpec {
  parameterId: string;
  parameterName?: string;
  variants: VariantGroupSpec[];
  discrete?: boolean;
  defaultIndex?: number;
  syncPose?: boolean;
  replace?: boolean;
}

export interface UpsertHitAreaSpec {
  id: string;
  name?: string;
  meshes: string[];
  replace?: boolean;
}

function assertNonEmptySafeId(raw: string, label: string): string {
  const id = String(raw ?? '').trim();
  if (!id) throw new Error(`${label} 不能为空`);
  // 表情 ID 会映射为 <id>.exp3.json 文件名，禁止路径分隔符与父级跳转。
  if (id.includes('/') || id.includes('\\') || id.includes('..')) {
    throw new Error(`${label} "${id}" 包含非法路径字符`);
  }
  return id;
}

function assertFiniteNonNeg(v: number | undefined, fallback: number, label: string): number {
  if (v === undefined) return fallback;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
    throw new Error(`${label} 必须是 >= 0 的有限数字`);
  }
  return v;
}

/** 将 project.hitAreas 单向同步至 project.advanced.hitAreas，消除双份字段漂移。 */
function syncAdvancedHitAreas(project: Live2dProject): void {
  project.advanced.hitAreas = project.hitAreas.map((h) => ({
    id: h.id,
    name: h.name,
    meshes: [...h.meshes],
  }));
}

function collectPartDescendantMeshes(
  partMap: Map<string, Part>,
  partId: string,
  visited = new Set<string>(),
): string[] {
  if (visited.has(partId)) return [];
  visited.add(partId);
  const part = partMap.get(partId);
  if (!part) throw new Error(`未找到 Part: ${partId}`);
  const out: string[] = [];
  for (const child of part.children) {
    if (child.kind === 'mesh') out.push(child.id);
    else out.push(...collectPartDescendantMeshes(partMap, child.id, visited));
  }
  return out;
}

/** 列出工程内全部表情定义，并标记引用的缺失参数。 */
export function listExpressions(project: Live2dProject): {
  count: number;
  expressions: Array<ExpressionDef & { parameterCount: number; missingParameters: string[] }>;
} {
  const paramIds = new Set(project.parameters.map((p) => p.id));
  const expressions = project.advanced.expressions.map((e) => ({
    id: e.id,
    name: e.name,
    fadeIn: e.fadeIn,
    fadeOut: e.fadeOut,
    parameters: e.parameters.map((p) => ({ ...p })),
    parameterCount: e.parameters.length,
    missingParameters: e.parameters.map((p) => p.parameter).filter((id) => !paramIds.has(id)),
  }));
  return { count: expressions.length, expressions };
}

/** 新增或更新单个表情定义（.exp3.json）。 */
export function upsertExpression(
  project: Live2dProject,
  spec: UpsertExpressionSpec,
): { expression: ExpressionDef; created: boolean; warnings: string[] } {
  const id = assertNonEmptySafeId(spec.id, 'expression.id');
  const name = (spec.name ?? id).trim() || id;
  const fadeIn = assertFiniteNonNeg(spec.fadeIn, 0.5, 'expression.fadeIn');
  const fadeOut = assertFiniteNonNeg(spec.fadeOut, 0.5, 'expression.fadeOut');
  if (!Array.isArray(spec.parameters)) throw new Error('expression.parameters 必须是数组');

  const paramMap = new Map(project.parameters.map((p) => [p.id, p]));
  const seen = new Set<string>();
  const warnings: string[] = [];
  const parameters: ExpressionParameter[] = spec.parameters.map((p, i) => {
    const pid = String(p.parameter ?? '').trim();
    if (!pid) throw new Error(`expression.parameters[${i}].parameter 不能为空`);
    if (seen.has(pid)) throw new Error(`expression.parameters 中存在重复参数: ${pid}`);
    seen.add(pid);
    const param = paramMap.get(pid);
    if (!param) throw new Error(`表情引用了不存在的参数: ${pid}`);
    if (!EXPRESSION_BLENDS.includes(p.blend)) {
      throw new Error(`表情参数 ${pid} blend 非法: ${String(p.blend)}（仅支持 ADD/MULTIPLY/OVERWRITE）`);
    }
    if (typeof p.value !== 'number' || !Number.isFinite(p.value)) {
      throw new Error(`表情参数 ${pid} value 必须是有限数字`);
    }
    const lo = Math.min(param.min, param.max);
    const hi = Math.max(param.min, param.max);
    if (p.blend === 'OVERWRITE' && (p.value < lo || p.value > hi)) {
      warnings.push(`表情参数 ${pid} OVERWRITE=${p.value} 超出参数范围 [${lo}, ${hi}]，求值时将被钳制`);
    }
    return { parameter: pid, blend: p.blend, value: p.value };
  });

  const existingIdx = project.advanced.expressions.findIndex((e) => e.id === id);
  if (existingIdx >= 0 && spec.replace === false) {
    throw new Error(`表情 "${id}" 已存在（如需覆盖请设置 replace: true）`);
  }
  const expression: ExpressionDef = { id, name, fadeIn, fadeOut, parameters };
  if (existingIdx >= 0) project.advanced.expressions[existingIdx] = expression;
  else project.advanced.expressions.push(expression);
  return { expression, created: existingIdx < 0, warnings };
}

/** 删除指定表情定义。 */
export function deleteExpression(
  project: Live2dProject,
  id: string,
): { deleted: boolean; id: string; remainingCount: number } {
  const target = assertNonEmptySafeId(id, 'expression.id');
  const idx = project.advanced.expressions.findIndex((e) => e.id === target);
  if (idx >= 0) project.advanced.expressions.splice(idx, 1);
  return { deleted: idx >= 0, id: target, remainingCount: project.advanced.expressions.length };
}

/** 按 Cubism 5 表情混合语义计算叠加权重后的目标参数值快照。 */
export function evaluateExpressionParams(
  project: Live2dProject,
  expressionId: string,
  opts?: { weight?: number; baseParams?: Record<string, number> },
): {
  id: string;
  name: string;
  weight: number;
  parameters: Record<string, number>;
  changes: Array<{ parameter: string; blend: ExpressionBlend; before: number; exprValue: number; after: number }>;
  warnings: string[];
} {
  const id = assertNonEmptySafeId(expressionId, 'expression.id');
  const expr = project.advanced.expressions.find((e) => e.id === id);
  if (!expr) throw new Error(`未找到表情: ${id}`);
  const weight = opts?.weight ?? 1;
  if (typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0 || weight > 1) {
    throw new Error('expression weight 必须是 [0, 1] 内的有限数字');
  }

  const paramMap = new Map(project.parameters.map((p) => [p.id, p]));
  const base: Record<string, number> = {};
  for (const p of project.parameters) {
    const raw = opts?.baseParams?.[p.id] ?? project.restPose[p.id] ?? p.default;
    base[p.id] = normalizeParameterValue(p, raw);
  }
  const out: Record<string, number> = { ...base };
  const changes: Array<{ parameter: string; blend: ExpressionBlend; before: number; exprValue: number; after: number }> = [];
  const warnings: string[] = [];

  for (const item of expr.parameters) {
    const p = paramMap.get(item.parameter);
    if (!p) {
      warnings.push(`表情引用了已缺失参数: ${item.parameter}`);
      continue;
    }
    const before = base[item.parameter]!;
    let rawNext = before;
    if (item.blend === 'ADD') rawNext = before + item.value * weight;
    else if (item.blend === 'MULTIPLY') rawNext = before * (1 + (item.value - 1) * weight);
    else rawNext = before + (item.value - before) * weight;
    const after = normalizeParameterValue(p, rawNext);
    out[item.parameter] = after;
    changes.push({ parameter: item.parameter, blend: item.blend, before, exprValue: item.value, after });
  }
  return { id: expr.id, name: expr.name, weight, parameters: out, changes, warnings };
}

/** 读取工程 Pose 定义并检查悬空部件引用。 */
export function getPoseDef(project: Live2dProject): {
  hasPose: boolean;
  pose: PoseDef | null;
  warnings: string[];
} {
  const pose = project.advanced.pose;
  if (!pose) return { hasPose: false, pose: null, warnings: [] };
  const partIds = new Set(project.parts.map((p) => p.id));
  const warnings: string[] = [];
  for (let gi = 0; gi < pose.groups.length; gi++) {
    for (const entry of pose.groups[gi]!) {
      if (!partIds.has(entry.part)) warnings.push(`Pose 组 ${gi} 引用了缺失部件: ${entry.part}`);
      for (const link of entry.links) {
        if (!partIds.has(link)) warnings.push(`Pose 组 ${gi} 的 ${entry.part} 链接了缺失部件: ${link}`);
      }
    }
  }
  return {
    hasPose: true,
    pose: {
      fadeIn: pose.fadeIn,
      groups: pose.groups.map((g) => g.map((e) => ({ part: e.part, links: [...e.links] }))),
    },
    warnings,
  };
}

/** 写入互斥姿态组定义（.pose3.json），校验全部 Part 存在且不跨组冲突。 */
export function setPoseDef(
  project: Live2dProject,
  spec: SetPoseSpec,
): { pose: PoseDef; groupCount: number; entryCount: number } {
  const fadeIn = assertFiniteNonNeg(spec.fadeIn, project.advanced.pose?.fadeIn ?? 0.5, 'pose.fadeIn');
  if (!Array.isArray(spec.groups)) throw new Error('pose.groups 必须是二维数组');
  const partIds = new Set(project.parts.map((p) => p.id));
  const seenParts = new Set<string>();
  let entryCount = 0;

  const groups: PoseEntry[][] = spec.groups.map((rawGroup, gi) => {
    if (!Array.isArray(rawGroup) || rawGroup.length === 0) {
      throw new Error(`pose.groups[${gi}] 必须是非空数组`);
    }
    return rawGroup.map((rawEntry, ei) => {
      const part = String(rawEntry?.part ?? '').trim();
      if (!part) throw new Error(`pose.groups[${gi}][${ei}].part 不能为空`);
      if (!partIds.has(part)) throw new Error(`pose.groups[${gi}] 引用了不存在的 Part: ${part}`);
      if (seenParts.has(part)) throw new Error(`Part "${part}" 在 Pose 定义中重复出现`);
      seenParts.add(part);
      const links = Array.isArray(rawEntry.links) ? rawEntry.links : [];
      const uniqLinks: string[] = [];
      for (const rawLink of links) {
        const lid = String(rawLink ?? '').trim();
        if (!lid) continue;
        if (!partIds.has(lid)) throw new Error(`Pose 部件 "${part}" link 了不存在的 Part: ${lid}`);
        if (lid !== part && !uniqLinks.includes(lid)) uniqLinks.push(lid);
      }
      entryCount++;
      return { part, links: uniqLinks };
    });
  });

  // 禁止某组的主项被另一组作为 link 驱动，避免透明度随组遍历顺序产生歧义。
  for (let gi = 0; gi < groups.length; gi++) {
    const groupMain = new Set(groups[gi]!.map((e) => e.part));
    for (const entry of groups[gi]!) {
      for (const lid of entry.links) {
        if (seenParts.has(lid) && !groupMain.has(lid)) {
          throw new Error(`Pose 组 ${gi} 的 link "${lid}" 与另一互斥组主项冲突`);
        }
      }
    }
  }

  const pose: PoseDef = { fadeIn, groups };
  project.advanced.pose = pose;
  return { pose, groupCount: groups.length, entryCount };
}

/** 按互斥组规则解析给定活跃 Part 集合对应的 partOpacities 映射（可直接传入 evaluateProject）。 */
export function resolvePosePartOpacities(
  project: Live2dProject,
  activeParts: readonly string[],
): {
  hasPose: boolean;
  partOpacities: Record<string, number>;
  activeByGroup: string[];
  warnings: string[];
} {
  const pose = project.advanced.pose;
  if (!pose) {
    return { hasPose: false, partOpacities: {}, activeByGroup: [], warnings: ['工程尚未配置 Pose'] };
  }
  const activeSet = new Set(activeParts.map((s) => String(s).trim()).filter(Boolean));
  const partOpacities: Record<string, number> = {};
  const activeByGroup: string[] = [];
  const warnings: string[] = [];
  const knownParts = new Set<string>();

  const chosenEntries: PoseEntry[] = [];
  // 两阶段解析：先归零全部组内主项与 link，再统一拉高全部组选中项及其 link，避免跨组共享 link 被后序组清零。
  for (let gi = 0; gi < pose.groups.length; gi++) {
    const group = pose.groups[gi]!;
    if (group.length === 0) continue;
    const matched = group.filter((e) => activeSet.has(e.part));
    if (matched.length > 1) {
      warnings.push(`Pose 组 ${gi} 同时指定了多个互斥部件 (${matched.map((m) => m.part).join(', ')})，采用最后一个`);
    }
    const chosen = matched.length > 0 ? matched[matched.length - 1]! : group[0]!;
    activeByGroup.push(chosen.part);
    chosenEntries.push(chosen);
    for (const entry of group) {
      knownParts.add(entry.part);
      partOpacities[entry.part] = 0;
      for (const link of entry.links) partOpacities[link] = 0;
    }
  }
  for (const chosen of chosenEntries) {
    partOpacities[chosen.part] = 1;
    for (const link of chosen.links) partOpacities[link] = 1;
  }

  for (const req of activeSet) {
    if (!knownParts.has(req)) warnings.push(`activeParts 中的 "${req}" 不属于任何 Pose 互斥组主项`);
  }
  return { hasPose: true, partOpacities, activeByGroup, warnings };
}

/**
 * 创建时间线安全的互斥变体开关：为各变体下属 ArtMesh 写入离散 OPACITY 通道关键形。
 *
 * 注意：仅普通 Part.channels.OPACITY 在 eval.ts 与 moc3 中不会级联到非离屏网格，
 * 因此必须展开 Part 下全部后代 ArtMesh 并写入其 OPACITY 通道。
 */
export function createVariantSwitch(
  project: Live2dProject,
  spec: CreateVariantSwitchSpec,
): {
  parameterId: string;
  keys: number[];
  defaultIndex: number;
  meshCount: number;
  variants: Array<{ index: number; label: string; meshes: string[] }>;
  poseSynced: boolean;
  warnings: string[];
} {
  const parameterId = String(spec.parameterId ?? '').trim();
  if (!isValidCubismId(parameterId)) {
    throw new Error(`variant parameterId "${parameterId}" 不符合 Cubism ID 规则`);
  }
  if (!Array.isArray(spec.variants) || spec.variants.length < 2) {
    throw new Error('createVariantSwitch 至少需要 2 个变体分组');
  }
  const maxIndex = spec.variants.length - 1;
  const defaultIndex = spec.defaultIndex ?? 0;
  if (!Number.isInteger(defaultIndex) || defaultIndex < 0 || defaultIndex > maxIndex) {
    throw new Error(`defaultIndex 必须是 [0, ${maxIndex}] 内的整数`);
  }

  const partMap = new Map(project.parts.map((p) => [p.id, p]));
  const meshMap = new Map(project.meshes.map((m) => [m.id, m]));
  const meshToVariants = new Map<string, Set<number>>();
  const resolvedVariants: Array<{ index: number; label: string; meshes: string[]; parts: string[] }> = [];
  const warnings: string[] = [];

  for (let vi = 0; vi < spec.variants.length; vi++) {
    const v = spec.variants[vi]!;
    const vMeshes: string[] = [];
    const seenInVar = new Set<string>();
    const vParts: string[] = [];
    for (const rawPart of v.parts ?? []) {
      const pid = String(rawPart ?? '').trim();
      if (!pid) continue;
      vParts.push(pid);
      for (const mid of collectPartDescendantMeshes(partMap, pid)) {
        if (!meshMap.has(mid)) throw new Error(`Part "${pid}" 引用了不存在的 ArtMesh: ${mid}`);
        if (!seenInVar.has(mid)) {
          seenInVar.add(mid);
          vMeshes.push(mid);
        }
      }
    }
    for (const rawMesh of v.meshes ?? []) {
      const mid = String(rawMesh ?? '').trim();
      if (!mid) continue;
      if (!meshMap.has(mid)) throw new Error(`变体 ${vi} 引用了不存在的 ArtMesh: ${mid}`);
      if (seenInVar.has(mid)) throw new Error(`变体 ${vi} 中重复包含 ArtMesh: ${mid}`);
      seenInVar.add(mid);
      vMeshes.push(mid);
    }
    if (vMeshes.length === 0) throw new Error(`变体 ${vi} 未解析出任何 ArtMesh`);
    for (const mid of vMeshes) {
      let bucket = meshToVariants.get(mid);
      if (!bucket) {
        bucket = new Set();
        meshToVariants.set(mid, bucket);
      }
      bucket.add(vi);
    }
    resolvedVariants.push({
      index: vi,
      label: (v.label ?? `Variant_${vi}`).trim() || `Variant_${vi}`,
      meshes: vMeshes,
      parts: vParts,
    });
  }

  for (const [mid, set] of meshToVariants.entries()) {
    if (set.size > 1) {
      warnings.push(`ArtMesh "${mid}" 同时出现在变体 [${[...set].join(', ')}]，将在这些键值保持可见`);
    }
    const existing = meshMap.get(mid)!.channels.OPACITY;
    if (existing && spec.replace !== true) {
      const axes = existing.axes.map((a) => a.parameter);
      if (axes.length !== 1 || axes[0] !== parameterId) {
        throw new Error(`ArtMesh "${mid}" 的 OPACITY 通道已被 [${axes.join(', ') || 'static'}] 占用（如需覆盖请设置 replace: true）`);
      }
    }
  }

  const existingParam = project.parameters.find((p) => p.id === parameterId);
  if (existingParam && spec.replace !== true) {
    throw new Error(`参数 "${parameterId}" 已存在（如需覆盖请设置 replace: true）`);
  }
  const keys = Array.from({ length: spec.variants.length }, (_, i) => i);
  const discrete = spec.discrete !== false;
  const param: Parameter = {
    id: parameterId,
    name: (spec.parameterName ?? parameterId).trim() || parameterId,
    min: 0,
    max: maxIndex,
    default: defaultIndex,
    blend: false,
    repeat: false,
    keys: discrete ? [...keys] : null,
  };
  if (existingParam) {
    Object.assign(existingParam, param);
  } else {
    project.parameters.push(param);
    project.parameterTree.push({ kind: 'param', id: parameterId });
  }

  for (const [mid, activeSet] of meshToVariants.entries()) {
    const grid: KeyGrid<ChannelValue> = {
      axes: [{ parameter: parameterId, keys: [...keys] }],
      cells: keys.map((k, idx) => ({
        coordinate: [idx],
        form: { kind: 'scalar', value: activeSet.has(k) ? 1 : 0 },
      })),
    };
    setChannelKeyforms(project, 'mesh', mid, 'OPACITY', grid);
  }

  let poseSynced = false;
  if (spec.syncPose === true) {
    if (resolvedVariants.every((v) => v.parts.length > 0)) {
      const newGroup: PoseEntry[] = resolvedVariants.map((v) => ({
        part: v.parts[0]!,
        links: v.parts.slice(1),
      }));
      const curGroups = project.advanced.pose?.groups ?? [];
      const newAllParts = new Set<string>([
        ...newGroup.map((e) => e.part),
        ...newGroup.flatMap((e) => e.links),
      ]);
      // 冲突检测同时覆盖主项与 links，防止旧组主项与新组 link 形成跨组控制冲突。
      const kept = curGroups.filter(
        (g) => !g.some((e) => newAllParts.has(e.part) || e.links.some((l) => newAllParts.has(l))),
      );
      setPoseDef(project, { fadeIn: project.advanced.pose?.fadeIn ?? 0.5, groups: [...kept, newGroup] });
      poseSynced = true;
    } else {
      warnings.push('syncPose 需要每个变体至少指定一个 Part ID，已跳过同步 Pose');
    }
  }

  return {
    parameterId,
    keys,
    defaultIndex,
    meshCount: meshToVariants.size,
    variants: resolvedVariants.map(({ index, label, meshes }) => ({ index, label, meshes })),
    poseSynced,
    warnings,
  };
}

/** 列出全部 HitArea 并校验双字段同步与缺失网格。 */
export function listHitAreas(project: Live2dProject): {
  count: number;
  synced: boolean;
  hitAreas: Array<HitArea & { missingMeshes: string[] }>;
} {
  const meshIds = new Set(project.meshes.map((m) => m.id));
  const synced =
    project.hitAreas.length === project.advanced.hitAreas.length &&
    project.hitAreas.every((h, i) => {
      const adv = project.advanced.hitAreas[i];
      return (
        adv !== undefined &&
        adv.id === h.id &&
        adv.name === h.name &&
        adv.meshes.length === h.meshes.length &&
        adv.meshes.every((m, k) => m === h.meshes[k])
      );
    });
  return {
    count: project.hitAreas.length,
    synced,
    hitAreas: project.hitAreas.map((h) => ({
      id: h.id,
      name: h.name,
      meshes: [...h.meshes],
      missingMeshes: h.meshes.filter((m) => !meshIds.has(m)),
    })),
  };
}

/** 新增或更新命中区，并同步写入 project.hitAreas 与 project.advanced.hitAreas。 */
export function upsertHitArea(
  project: Live2dProject,
  spec: UpsertHitAreaSpec,
): { hitArea: HitArea; created: boolean } {
  const id = String(spec.id ?? '').trim();
  if (!isValidCubismId(id)) throw new Error(`hitArea.id "${id}" 不符合 Cubism ID 规则`);
  const name = (spec.name ?? id).trim() || id;
  if (!Array.isArray(spec.meshes) || spec.meshes.length === 0) {
    throw new Error('hitArea.meshes 必须是非空 ArtMesh ID 数组');
  }
  const meshIds = new Set(project.meshes.map((m) => m.id));
  const uniqMeshes: string[] = [];
  for (const raw of spec.meshes) {
    const mid = String(raw ?? '').trim();
    if (!mid) throw new Error('hitArea.meshes 包含空 ID');
    if (!meshIds.has(mid)) throw new Error(`hitArea 引用了不存在的 ArtMesh: ${mid}`);
    if (!uniqMeshes.includes(mid)) uniqMeshes.push(mid);
  }
  const idx = project.hitAreas.findIndex((h) => h.id === id);
  if (idx >= 0 && spec.replace === false) {
    throw new Error(`hitArea "${id}" 已存在（如需覆盖请设置 replace: true）`);
  }
  const hitArea: HitArea = { id, name, meshes: uniqMeshes };
  if (idx >= 0) project.hitAreas[idx] = hitArea;
  else project.hitAreas.push(hitArea);
  syncAdvancedHitAreas(project);
  return { hitArea: { ...hitArea, meshes: [...hitArea.meshes] }, created: idx < 0 };
}

/** 删除指定命中区并同步 project.advanced.hitAreas。 */
export function deleteHitArea(
  project: Live2dProject,
  id: string,
): { deleted: boolean; id: string; remainingCount: number } {
  const target = String(id ?? '').trim();
  if (!target) throw new Error('hitArea.id 不能为空');
  const idx = project.hitAreas.findIndex((h) => h.id === target);
  if (idx >= 0) project.hitAreas.splice(idx, 1);
  syncAdvancedHitAreas(project);
  return { deleted: idx >= 0, id: target, remainingCount: project.hitAreas.length };
}
