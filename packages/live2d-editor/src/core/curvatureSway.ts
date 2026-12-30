/**
 * 多段摇摆、软选择推拉、BlendShape 与通道关键形 CRUD（从 curvatureRig.ts 拆分）。
 *
 * 与 DeformPath / 脊线弯曲共用基础几何工具与诊断逻辑，保持单文件小于 1000 行且对外 API 统一从 curvatureRig.ts 导出。
 */

import { evaluateProject, worldToParentLocal } from './eval';
import { evalMeshOffsets } from './evalState';
import {
  clamp,
  defaultPoseOf,
  deformWorldPointsAlongSpine,
  ensureGridCell,
  ensureParameter,
  evalFlipAndStretch,
  falloffWeight,
  inferSuspensionAxisDeg,
  measureWorldBounds,
  bendWarpAlongSpine,
  type CurvatureDiagnostics,
  type MultiSegmentSwaySpec,
  type SculptHandle,
  type SculptPin,
  type SpineBendSpec,
} from './curvatureRig';
import type {
  BlendBinding,
  Channel,
  ChannelValue,
  KeyGrid,
  LatticePoints,
  LatticeShape,
  Live2dProject,
  MeshOffsets,
  MeshShape,
  Part,
  PartShape,
  PhysicsGroup,
  PivotShape,
  WarpDeformer,
} from './model';

function isParamBoundInAnyGrid(project: Live2dProject, parameterId: string): boolean {
  for (const m of project.meshes) {
    if (m.offsets?.axes.some((a) => a.parameter === parameterId)) return true;
  }
  for (const d of project.deformers) {
    if (d.kind === 'warp' && d.lattice?.axes.some((a) => a.parameter === parameterId)) return true;
    if (d.kind === 'rotation' && d.pivot?.axes.some((a) => a.parameter === parameterId)) return true;
  }
  return false;
}

/** 为指定目标（mesh/warp/rotation/part）插入或更新 BlendShape 绑定并保留中性关键点。 */
export function upsertBlendShape(
  project: Live2dProject,
  targetKind: 'mesh' | 'warp' | 'rotation' | 'part',
  targetId: string,
  parameterId: string,
  keyValue: number,
  payload: Partial<MeshShape & LatticeShape & PivotShape & PartShape>,
  opts?: { createParam?: boolean; paramName?: string; min?: number; max?: number; limits?: BlendBinding<unknown>['limits'] },
): void {
  if (!Number.isFinite(keyValue)) throw new Error('BlendShape keyValue 必须是有限数字');
  let param = project.parameters.find((p) => p.id === parameterId);
  if (!param) {
    if (opts?.createParam === false) throw new Error(`BlendShape 引用了不存在的参数: ${parameterId}`);
    const lo = opts?.min ?? Math.min(-1, keyValue);
    const hi = opts?.max ?? Math.max(1, keyValue);
    param = ensureParameter(project, {
      id: parameterId,
      name: opts?.paramName ?? parameterId,
      min: lo,
      max: hi,
      default: 0,
      blend: true,
      repeat: false,
      keys: null,
    });
  } else if (!param.blend && isParamBoundInAnyGrid(project, parameterId)) {
    throw new Error(`参数 "${parameterId}" 已绑定常规 KeyGrid 关键形，禁止静默转为 BlendShape`);
  } else {
    param.blend = true;
  }

  if (Math.abs(keyValue - param.default) < 1e-6) {
    throw new Error(`BlendShape 不能写入默认中性键 keyValue=${keyValue}（求值器会忽略中性槽位）`);
  }

  const updateBindings = <S extends object>(
    list: BlendBinding<S>[],
    makeNeutral: () => S,
    merge: (base: S) => S,
  ) => {
    let binding = list.find((b) => b.parameter === parameterId);
    const defKey = param!.default;
    if (!binding) {
      const keys = [...new Set([defKey, keyValue])].sort((a, b) => a - b);
      const created: BlendBinding<S> = {
        parameter: parameterId,
        keys,
        neutralIndex: keys.indexOf(defKey),
        shapes: keys.map((k) => (Math.abs(k - keyValue) < 1e-6 ? merge(makeNeutral()) : null)),
        limits: opts?.limits ? structuredClone(opts.limits) : [],
      };
      list.push(created);
      return;
    }
    const pairs: Array<{ k: number; s: S | null }> = binding.keys.map((k, i) => ({ k, s: binding!.shapes[i] ?? null }));
    if (!pairs.some((p) => Math.abs(p.k - defKey) < 1e-6)) {
      pairs.push({ k: defKey, s: null });
    }
    const existingIdx = pairs.findIndex((p) => Math.abs(p.k - keyValue) < 1e-6);
    if (existingIdx < 0) {
      pairs.push({ k: keyValue, s: merge(makeNeutral()) });
    } else {
      pairs[existingIdx] = { k: pairs[existingIdx]!.k, s: merge(pairs[existingIdx]!.s ?? makeNeutral()) };
    }
    pairs.sort((a, b) => a.k - b.k);
    binding.keys = pairs.map((p) => p.k);
    binding.shapes = pairs.map((p) => p.s);
    binding.neutralIndex = binding.keys.findIndex((k) => Math.abs(k - defKey) < 1e-6);
    if (opts?.limits) binding.limits = structuredClone(opts.limits);
  };

  if (targetKind === 'mesh') {
    const m = project.meshes.find((x) => x.id === targetId);
    if (!m || !m.geometry) throw new Error(`未找到 ArtMesh: ${targetId}`);
    const len = m.geometry.positions.length;
    updateBindings<MeshShape>(
      m.shapes,
      () => ({
        deltas: new Array<number>(len).fill(0),
        drawOrder: m.drawOrder,
        opacity: m.opacity,
        multiply: { ...m.multiply },
        screen: { ...m.screen },
      }),
      (base) => ({
        deltas: payload.deltas ? [...payload.deltas] : base.deltas,
        drawOrder: payload.drawOrder ?? base.drawOrder,
        opacity: payload.opacity ?? base.opacity,
        multiply: payload.multiply ? { ...payload.multiply } : base.multiply,
        screen: payload.screen ? { ...payload.screen } : base.screen,
      }),
    );
  } else if (targetKind === 'warp') {
    const d = project.deformers.find((x) => x.id === targetId);
    if (!d || d.kind !== 'warp') throw new Error(`未找到 WarpDeformer: ${targetId}`);
    const basePts = d.lattice?.cells[0]?.form.points ?? new Array<number>((d.rows + 1) * (d.columns + 1) * 2).fill(0);
    updateBindings<LatticeShape>(
      d.shapes,
      () => ({
        points: [...basePts],
        opacity: d.opacity,
        multiply: { ...d.multiply },
        screen: { ...d.screen },
      }),
      (base) => ({
        points: payload.points ? [...payload.points] : base.points,
        opacity: payload.opacity ?? base.opacity,
        multiply: payload.multiply ? { ...payload.multiply } : base.multiply,
        screen: payload.screen ? { ...payload.screen } : base.screen,
      }),
    );
  } else if (targetKind === 'rotation') {
    const d = project.deformers.find((x) => x.id === targetId);
    if (!d || d.kind !== 'rotation') throw new Error(`未找到 RotationDeformer: ${targetId}`);
    const basePivot = d.pivot?.cells[0]?.form ?? { x: 0, y: 0, angle: 0, scale: 1 };
    updateBindings<PivotShape>(
      d.shapes,
      () => ({
        ...basePivot,
        flipX: d.flipX,
        flipY: d.flipY,
        opacity: d.opacity,
        multiply: { ...d.multiply },
        screen: { ...d.screen },
      }),
      (base) => ({
        x: payload.x ?? base.x,
        y: payload.y ?? base.y,
        angle: payload.angle ?? base.angle,
        scale: payload.scale ?? base.scale,
        flipX: payload.flipX ?? base.flipX,
        flipY: payload.flipY ?? base.flipY,
        opacity: payload.opacity ?? base.opacity,
        multiply: payload.multiply ? { ...payload.multiply } : base.multiply,
        screen: payload.screen ? { ...payload.screen } : base.screen,
      }),
    );
  } else {
    const p: Part | undefined = project.parts.find((x) => x.id === targetId);
    if (!p) throw new Error(`未找到 Part: ${targetId}`);
    updateBindings<PartShape>(
      p.shapes,
      () => ({
        drawOrder: p.drawOrder,
        opacity: p.composite.opacity,
        multiply: { ...p.composite.multiply },
        screen: { ...p.composite.screen },
      }),
      (base) => ({
        drawOrder: payload.drawOrder ?? base.drawOrder,
        opacity: payload.opacity ?? base.opacity,
        multiply: payload.multiply ? { ...payload.multiply } : base.multiply,
        screen: payload.screen ? { ...payload.screen } : base.screen,
      }),
    );
  }
}

/** 删除目标对象上指定参数的 BlendShape 绑定（可选只删单个 keyValue）。 */
export function deleteBlendShape(
  project: Live2dProject,
  targetKind: 'mesh' | 'warp' | 'rotation' | 'part',
  targetId: string,
  parameterId: string,
  keyValue?: number,
): boolean {
  const container =
    targetKind === 'mesh'
      ? project.meshes.find((x) => x.id === targetId)
      : targetKind === 'part'
        ? project.parts.find((x) => x.id === targetId)
        : project.deformers.find((x) => x.id === targetId && x.kind === targetKind);
  if (!container) throw new Error(`未找到目标 ${targetKind}: ${targetId}`);
  const idx = container.shapes.findIndex((b) => b.parameter === parameterId);
  if (idx < 0) return false;
  if (keyValue === undefined) {
    container.shapes.splice(idx, 1);
    return true;
  }
  const binding = container.shapes[idx]!;
  const kIdx = binding.keys.findIndex((k) => Math.abs(k - keyValue) < 1e-6);
  if (kIdx < 0) return false;
  binding.shapes[kIdx] = null;
  if (binding.shapes.every((s) => s === null)) container.shapes.splice(idx, 1);
  return true;
}

/** 设置目标对象上的通道关键形（OPACITY/DRAW_ORDER/MULTIPLY_COLOR/SCREEN_COLOR/FLIP_X/FLIP_Y/GLUE_INTENSITY）。 */
export function setChannelKeyforms(
  project: Live2dProject,
  targetKind: 'mesh' | 'warp' | 'rotation' | 'part' | 'glue',
  targetId: string,
  channel: Channel,
  grid: KeyGrid<ChannelValue>,
): void {
  if (grid.axes.length > 2) throw new Error(`通道 ${channel} 绑定超过 2 轴（建议 <= 2）`);
  const target =
    targetKind === 'mesh'
      ? project.meshes.find((x) => x.id === targetId)
      : targetKind === 'part'
        ? project.parts.find((x) => x.id === targetId)
        : targetKind === 'glue'
          ? project.glues.find((x) => x.id === targetId)
          : project.deformers.find((x) => x.id === targetId && x.kind === targetKind);
  if (!target) throw new Error(`未找到目标 ${targetKind}: ${targetId}`);
  target.channels[channel] = structuredClone(grid);
}

/**
 * 为发束/刘海/长卷发/头纱/裙摆/丝绸生成 1~3 段逐段滞后的摇摆+卷曲舒展形变，并可选挂载多节 Physics3 摆链。
 * 默认写入 BlendShape，不破坏原有 AngleX/Y/Z 双轴绑定且保证 Cubism 5.3 零损耗导出。
 */
export function applyMultiSegmentSway(
  project: Live2dProject,
  spec: MultiSegmentSwaySpec,
): {
  targetKind: 'mesh' | 'warp';
  parameterIds: string[];
  physicsGroupId: string | null;
  diagnostics: CurvatureDiagnostics[];
} {
  const mesh = project.meshes.find((m) => m.id === spec.targetId);
  const warp = project.deformers.find((d): d is WarpDeformer => d.id === spec.targetId && d.kind === 'warp');
  if (!mesh && !warp) throw new Error(`未找到 ArtMesh 或 WarpDeformer: ${spec.targetId}`);
  const targetKind: 'mesh' | 'warp' = warp ? 'warp' : 'mesh';
  const rest = evaluateProject(project, project.restPose, { skipGlues: true, bypassCache: true });
  const restWorld = warp ? rest.deformers[warp.id]?.worldLattice : rest.meshes[mesh!.id]?.positions;
  if (!restWorld || restWorld.length < 6) throw new Error(`目标 ${spec.targetId} 缺少有效几何坐标`);

  const matDefaults = {
    hair: { mag: 0.16, soft: 0.45, par: 0.72, curl: 0.12, rebound: 0.28 },
    veil: { mag: 0.22, soft: 0.28, par: 0.45, curl: 0.18, rebound: 0.36 },
    skirt: { mag: 0.18, soft: 0.38, par: 0.65, curl: 0.08, rebound: 0.24 },
    silk: { mag: 0.24, soft: 0.3, par: 0.35, curl: 0.22, rebound: 0.4 },
    ribbon: { mag: 0.26, soft: 0.25, par: 0.2, curl: 0.2, rebound: 0.42 },
  }[spec.material ?? 'hair'];

  const segments = spec.parameterIds && spec.parameterIds.length > 0
    ? (spec.segments ?? (spec.parameterIds.length as 1 | 2 | 3))
    : (spec.segments ?? 3);
  if (spec.parameterIds && spec.parameterIds.length > 0) {
    if (spec.parameterIds.length > 3) {
      throw new Error(`apply_sway.parameterIds 最多支持 3 段（收到 ${spec.parameterIds.length}）`);
    }
    if (spec.segments !== undefined && spec.parameterIds.length !== spec.segments) {
      throw new Error(`apply_sway.parameterIds 长度 (${spec.parameterIds.length}) 与 segments (${spec.segments}) 不一致`);
    }
    for (const pid of spec.parameterIds) {
      if (typeof pid !== 'string' || !pid.trim()) throw new Error('apply_sway.parameterIds 每项必须是非空字符串');
    }
  }
  const writeMode = spec.writeMode ?? 'blendshape';
  const cleanPrefix = (spec.parameterPrefix ?? spec.targetId).replace(/[^A-Za-z0-9_]/g, '_');
  const resolvedParamIds: string[] = [];
  for (let seg = 1; seg <= segments; seg++) {
    resolvedParamIds.push(spec.parameterIds?.[seg - 1]?.trim() || `ParamSway_${cleanPrefix}_${seg}`);
  }
  const swayWeights = spec.weightMapName
    ? (() => {
        if (!mesh) throw new Error('apply_sway.weightMapName 仅支持 ArtMesh 目标');
        const g = project.authoring.vertexGroups.find((vg) => vg.mesh === mesh.id && vg.name === spec.weightMapName);
        if (!g) throw new Error(`网格 ${mesh.id} 未找到权重组 "${spec.weightMapName}"`);
        return g.weights;
      })()
    : null;

  // keygrid 模式前置原子校验，杜绝写到第 2/3 段才抛错残留半成品轴。
  if (writeMode === 'keygrid') {
    if (!warp) throw new Error('ArtMesh 摇摆仅支持 writeMode="blendshape"；如需 keygrid 请先包父级 WarpDeformer');
    const existingAxes = warp.lattice?.axes ?? [];
    let newAxisCount = 0;
    for (const pid of resolvedParamIds) {
      if (!existingAxes.some((a) => a.parameter === pid)) newAxisCount++;
    }
    if (existingAxes.length + newAxisCount > 2) {
      throw new Error(
        `Warp ${warp.id} 当前已有 ${existingAxes.length} 条轴，叠加 ${newAxisCount} 段后将超过 2 轴上限；请改用 writeMode="blendshape" 或减少 segments`,
      );
    }
  }

  const bounds = measureWorldBounds(restWorld);
  const axisDeg = spec.axisAngleDeg ?? inferSuspensionAxisDeg(restWorld);
  const baseMagPx = bounds.span * (spec.magnitude ?? matDefaults.mag);
  const parallel = spec.parallel ?? matDefaults.par;
  const softness = spec.softness ?? matDefaults.soft;
  const curlUnroll = spec.curlUnroll ?? matDefaults.curl;
  const rebound = spec.reboundCounterBend ?? matDefaults.rebound;
  const liftRatio = spec.lift ?? 0;

  const parameterIds: string[] = [];
  const diagnostics: CurvatureDiagnostics[] = [];
  const paramMap = new Map(project.parameters.map((p) => [p.id, p]));
  const defPose = defaultPoseOf(project);
  const meshBaseOffsDefaults = mesh?.geometry
    ? evalMeshOffsets(mesh.offsets, mesh.geometry.positions.length, defPose, paramMap)
    : [];
  const meshRefLocal = mesh?.geometry
    ? (() => {
        const out = new Array<number>(mesh.geometry.positions.length).fill(0);
        for (let v = 0; v < Math.floor(restWorld.length / 2); v++) {
          const [lx, ly] = worldToParentLocal(project, rest, mesh.parent, restWorld[v * 2]!, restWorld[v * 2 + 1]!);
          out[v * 2] = lx;
          out[v * 2 + 1] = ly;
        }
        return out;
      })()
    : [];

  for (let seg = 1; seg <= segments; seg++) {
    const paramId = resolvedParamIds[seg - 1]!;
    const frac = (seg - 1) / segments;
    const existingParam = project.parameters.find((p) => p.id === paramId);
    if (!existingParam) {
      ensureParameter(project, {
        id: paramId,
        name: `${mesh?.name ?? warp!.name}_摆动${seg}段`,
        min: -1,
        max: 1,
        default: 0,
        blend: writeMode === 'blendshape',
        repeat: false,
        keys: null,
      });
    } else if (writeMode === 'blendshape' && !existingParam.blend && isParamBoundInAnyGrid(project, paramId)) {
      throw new Error(`参数 "${paramId}" 已绑定常规 KeyGrid 关键形，禁止静默转为 BlendShape`);
    } else if (writeMode === 'blendshape') {
      existingParam.blend = true;
    }
    const targetParam = project.parameters.find((p) => p.id === paramId)!;
    parameterIds.push(paramId);

    const segMag = baseMagPx * (0.45 + 0.32 * seg);
    const makeSpecForDir = (sign: 1 | -1): SpineBendSpec => ({
      axisAngleDeg: axisDeg,
      rootFraction: seg === 1 ? 0 : Math.min(0.62, frac * 0.78),
      midArcPx: sign * segMag * (seg === 1 ? 0.55 : seg === 2 ? 0.9 : 0.4),
      tipShiftPx: sign * segMag * (seg === 3 ? 1.1 : 0.65),
      tipCounterBendPx: -sign * segMag * rebound * (seg === 1 ? 0.2 : seg === 2 ? 0.55 : 0.95),
      curlUnroll: curlUnroll * (seg >= 2 ? 1 : 0.35) * (1 + liftRatio) * (sign > 0 ? 1 : -0.6),
      softness: seg === 1 ? softness : clamp(softness + 0.15 * seg, 0, 1),
      parallel,
      pinRoot: true,
      preserveLength: true,
    });

    if (writeMode === 'blendshape') {
      const negKey = existingParam && targetParam.min < targetParam.default ? targetParam.min : -1;
      const posKey = existingParam && targetParam.max > targetParam.default ? targetParam.max : 1;
      const dirKeys: Array<{ sign: -1 | 1; keyVal: number }> = [
        { sign: -1, keyVal: negKey },
        { sign: 1, keyVal: posKey },
      ];
      for (const { sign, keyVal } of dirKeys) {
        if (Math.abs(keyVal - targetParam.default) < 1e-6) continue;
        const sSpec = makeSpecForDir(sign);
        if (warp) {
          diagnostics.push(bendWarpAlongSpine(project, warp.id, { ...sSpec, blendShapeParam: paramId, blendShapeKey: keyVal }));
        } else {
          const { deformed: rawDeformed, maxShift: rawMaxShift, affected: rawAffected } = deformWorldPointsAlongSpine(restWorld, sSpec);
          const deformed = swayWeights ? rawDeformed.slice() : rawDeformed;
          let maxShift = rawMaxShift;
          let affected = rawAffected;
          if (swayWeights) {
            maxShift = 0;
            affected = 0;
            for (let v = 0; v < Math.floor(restWorld.length / 2); v++) {
              const wt = clamp(swayWeights[v] ?? 0, 0, 1);
              const nx = restWorld[v * 2]! + (rawDeformed[v * 2]! - restWorld[v * 2]!) * wt;
              const ny = restWorld[v * 2 + 1]! + (rawDeformed[v * 2 + 1]! - restWorld[v * 2 + 1]!) * wt;
              deformed[v * 2] = nx;
              deformed[v * 2 + 1] = ny;
              const sh = Math.hypot(nx - restWorld[v * 2]!, ny - restWorld[v * 2 + 1]!);
              if (sh > 0.05) affected++;
              if (sh > maxShift) maxShift = sh;
            }
          }
          const deltas = new Array<number>(meshRefLocal.length).fill(0);
          for (let v = 0; v < Math.floor(meshRefLocal.length / 2); v++) {
            const [lx, ly] = worldToParentLocal(project, rest, mesh!.parent, deformed[v * 2]!, deformed[v * 2 + 1]!);
            deltas[v * 2] = meshBaseOffsDefaults[v * 2]! + (lx - meshRefLocal[v * 2]!);
            deltas[v * 2 + 1] = meshBaseOffsDefaults[v * 2 + 1]! + (ly - meshRefLocal[v * 2 + 1]!);
          }
          upsertBlendShape(project, 'mesh', mesh!.id, paramId, keyVal, { deltas }, { createParam: false });
          const check = evalFlipAndStretch(restWorld, deformed, mesh!.geometry!.indices);
          diagnostics.push({ ...check, affectedVertices: affected, maxWorldShiftPx: Math.round(maxShift * 100) / 100 });
        }
      }
    } else if (warp) {
      if (!warp.lattice) warp.lattice = { axes: [], cells: [] };
      let axisIdx = warp.lattice.axes.findIndex((a) => a.parameter === paramId);
      if (axisIdx < 0) {
        const restLocalPts = new Array<number>(restWorld.length);
        for (let i = 0; i + 1 < restWorld.length; i += 2) {
          const [lx, ly] = worldToParentLocal(project, rest, warp.parent, restWorld[i]!, restWorld[i + 1]!);
          restLocalPts[i] = lx;
          restLocalPts[i + 1] = ly;
        }
        const prevCells = warp.lattice.cells.length > 0 ? warp.lattice.cells : [{ coordinate: [], form: { points: restLocalPts } }];
        axisIdx = warp.lattice.axes.length;
        warp.lattice.axes.push({ parameter: paramId, keys: [-1, 0, 1] });
        warp.lattice.cells = [];
        for (const pc of prevCells) {
          for (let k = 0; k < 3; k++) {
            warp.lattice.cells.push({ coordinate: [...pc.coordinate, k], form: { points: [...pc.form.points] } });
          }
        }
      }
      // 在该轴 ±1 的全部正交切片上叠加本段偏移，避免多轴角点丢失第 2 段摆动。
      const axisKeys = warp.lattice.axes[axisIdx]!.keys;
      const baseLocalPts = new Array<number>(restWorld.length);
      for (let i = 0; i + 1 < restWorld.length; i += 2) {
        const [lx, ly] = worldToParentLocal(project, rest, warp.parent, restWorld[i]!, restWorld[i + 1]!);
        baseLocalPts[i] = lx;
        baseLocalPts[i + 1] = ly;
      }
      for (const sign of [-1, 1] as const) {
        const kIdx = axisKeys.findIndex((k) => Math.abs(k - sign) < 1e-6);
        if (kIdx < 0) continue;
        const { deformed, maxShift, affected } = deformWorldPointsAlongSpine(restWorld, makeSpecForDir(sign));
        const localDelta = new Array<number>(deformed.length);
        for (let i = 0; i + 1 < deformed.length; i += 2) {
          const [lx, ly] = worldToParentLocal(project, rest, warp.parent, deformed[i]!, deformed[i + 1]!);
          localDelta[i] = lx - baseLocalPts[i]!;
          localDelta[i + 1] = ly - baseLocalPts[i + 1]!;
        }
        for (const cell of warp.lattice.cells) {
          if ((cell.coordinate[axisIdx] ?? -1) !== kIdx) continue;
          cell.form.points = cell.form.points.map((v, idx) => v + (localDelta[idx] ?? 0));
        }
        const tris: number[] = [];
        const stride = warp.columns + 1;
        for (let r = 0; r < warp.rows; r++) {
          for (let c = 0; c < warp.columns; c++) {
            const a = r * stride + c;
            tris.push(a, a + 1, a + stride, a + 1, a + stride + 1, a + stride);
          }
        }
        const check = evalFlipAndStretch(restWorld, deformed, tris);
        diagnostics.push({ ...check, affectedVertices: affected, maxWorldShiftPx: Math.round(maxShift * 100) / 100 });
      }
    }
  }

  let physicsGroupId: string | null = null;
  if (spec.createPhysics !== false) {
    const existingIds = new Set(project.parameters.map((p) => p.id));
    const candidates: Array<{ id: string; weight: number; source: 'X' | 'ANGLE' }> = [
      { id: 'ParamAngleX', weight: 60, source: 'X' },
      { id: 'ParamAngleZ', weight: 40, source: 'ANGLE' },
      { id: 'ParamBodyAngleX', weight: 45, source: 'X' },
    ];
    const inputs = candidates
      .filter((c) => existingIds.has(c.id))
      .map((c) => ({ parameter: c.id, weight: c.weight, source: c.source, reflect: false }));
    const groupId = `PhysicsSway_${cleanPrefix}`;
    const group: PhysicsGroup = {
      id: groupId,
      name: spec.physicsName ?? `${mesh?.name ?? warp!.name}_多段物理`,
      inputs,
      outputs: parameterIds.map((pid, idx) => ({
        parameter: pid,
        vertex: idx + 1,
        scale: 1.6 + idx * 0.45,
        weight: 100,
        source: 'ANGLE',
        reflect: false,
      })),
      segments: parameterIds.map((_, idx) => ({
        length: Math.max(4, Math.round((bounds.span / Math.max(2, segments * 1.4)) * (idx === 0 ? 0.6 : 0.45) * 0.12)),
        mobility: clamp(0.92 - idx * 0.04, 0.72, 0.96),
        delay: clamp(0.92 - idx * 0.06, 0.7, 0.95),
        acceleration: clamp(1.3 + idx * 0.35, 1.0, 2.5),
      })),
      normalization: {
        positionMin: -10,
        positionDefault: 0,
        positionMax: 10,
        angleMin: -10,
        angleDefault: 0,
        angleMax: 10,
      },
    };
    project.physics.groups = project.physics.groups.filter((g) => g.id !== groupId);
    project.physics.groups.push(group);
    physicsGroupId = groupId;
  }

  return { targetKind, parameterIds, physicsGroupId, diagnostics };
}

/** 对 ArtMesh 或 WarpDeformer 执行世界空间软选择局部推拉（支持 Pin 区域锁定发根/耳际）。 */
export function sculptSoftSelection(
  project: Live2dProject,
  targetId: string,
  handles: readonly SculptHandle[],
  opts?: {
    pins?: readonly SculptPin[];
    targetParams?: Record<string, number>;
    blendShapeParam?: string;
    blendShapeKey?: number;
    weightMapName?: string;
    editStatic?: boolean;
  },
): CurvatureDiagnostics {
  if (handles.length === 0) throw new Error('sculptSoftSelection 至少需要 1 个手柄');
  const hasTargetParams = Boolean(opts?.targetParams && Object.keys(opts.targetParams).length > 0);
  if (!opts?.blendShapeParam && !hasTargetParams && opts?.editStatic !== true) {
    throw new Error(
      'sculpt_soft 默认禁止静默修改静态几何：请传 targetParams（关键形）、blendShapeParam（BlendShape），或显式传 editStatic: true',
    );
  }
  const mesh = project.meshes.find((m) => m.id === targetId);
  const warp = project.deformers.find((d): d is WarpDeformer => d.id === targetId && d.kind === 'warp');
  if (!mesh && !warp) throw new Error(`未找到 ArtMesh 或 WarpDeformer: ${targetId}`);

  let sculptWeights: number[] | null = null;
  if (opts?.weightMapName) {
    if (!mesh) throw new Error('sculpt_soft.weightMapName 仅支持 ArtMesh 目标');
    const g = project.authoring.vertexGroups.find((vg) => vg.mesh === mesh.id && vg.name === opts.weightMapName);
    if (!g) throw new Error(`网格 ${mesh.id} 未找到权重组 "${opts.weightMapName}"`);
    sculptWeights = g.weights;
  }

  const rest = evaluateProject(project, project.restPose, { skipGlues: true, bypassCache: true });
  const restWorld = warp ? rest.deformers[warp.id]?.worldLattice : rest.meshes[mesh!.id]?.positions;
  if (!restWorld || restWorld.length < 4) throw new Error(`目标 ${targetId} 缺少有效坐标`);

  const deformed = restWorld.slice();
  const count = Math.floor(restWorld.length / 2);
  let affected = 0;
  let maxShift = 0;
  for (let i = 0; i < count; i++) {
    const x = restWorld[i * 2]!;
    const y = restWorld[i * 2 + 1]!;
    let pinFactor = sculptWeights ? clamp(sculptWeights[i] ?? 0, 0, 1) : 1;
    for (const pin of opts?.pins ?? []) {
      const pd = Math.hypot(x - pin.x, y - pin.y);
      pinFactor *= 1 - falloffWeight(pd, pin.radius, 'smooth');
    }
    if (pinFactor <= 1e-4) continue;
    let dx = 0;
    let dy = 0;
    for (const h of handles) {
      const d = Math.hypot(x - h.from[0], y - h.from[1]);
      const w = falloffWeight(d, h.radius, h.falloff ?? 'smooth');
      if (w <= 0) continue;
      dx += (h.to[0] - h.from[0]) * w;
      dy += (h.to[1] - h.from[1]) * w;
    }
    dx *= pinFactor;
    dy *= pinFactor;
    const sh = Math.hypot(dx, dy);
    if (sh > 0.05) affected++;
    if (sh > maxShift) maxShift = sh;
    deformed[i * 2] = x + dx;
    deformed[i * 2 + 1] = y + dy;
  }

  if (warp) {
    const pts = new Array<number>(deformed.length);
    for (let i = 0; i < count; i++) {
      const [lx, ly] = worldToParentLocal(project, rest, warp.parent, deformed[i * 2]!, deformed[i * 2 + 1]!);
      pts[i * 2] = lx;
      pts[i * 2 + 1] = ly;
    }
    if (opts?.blendShapeParam) {
      upsertBlendShape(project, 'warp', warp.id, opts.blendShapeParam, opts.blendShapeKey ?? 1, { points: pts });
    } else {
      if (!warp.lattice) warp.lattice = { axes: [], cells: [{ coordinate: [], form: { points: [...pts] } }] };
      const cell = ensureGridCell<LatticePoints>(
        project,
        warp.lattice,
        opts?.targetParams ?? {},
        (f) => ({ points: [...f.points] }),
        { points: [...pts] },
        `Warp ${warp.id}`,
      );
      cell.form.points = pts;
    }
    const tris: number[] = [];
    const stride = warp.columns + 1;
    for (let r = 0; r < warp.rows; r++) {
      for (let c = 0; c < warp.columns; c++) {
        const a = r * stride + c;
        tris.push(a, a + 1, a + stride, a + 1, a + stride + 1, a + stride);
      }
    }
    const check = evalFlipAndStretch(restWorld, deformed, tris);
    return { ...check, affectedVertices: affected, maxWorldShiftPx: Math.round(maxShift * 100) / 100 };
  }

  const baseLocal = mesh!.geometry!.positions;
  const paramMap = new Map(project.parameters.map((p) => [p.id, p]));
  const refLocal = new Array<number>(baseLocal.length).fill(0);
  const newLocal = new Array<number>(baseLocal.length).fill(0);
  for (let i = 0; i < count; i++) {
    const [rlx, rly] = worldToParentLocal(project, rest, mesh!.parent, restWorld[i * 2]!, restWorld[i * 2 + 1]!);
    const [nlx, nly] = worldToParentLocal(project, rest, mesh!.parent, deformed[i * 2]!, deformed[i * 2 + 1]!);
    refLocal[i * 2] = rlx;
    refLocal[i * 2 + 1] = rly;
    newLocal[i * 2] = nlx;
    newLocal[i * 2 + 1] = nly;
  }
  if (opts?.blendShapeParam) {
    const baseOffsDefaults = evalMeshOffsets(mesh!.offsets, baseLocal.length, defaultPoseOf(project), paramMap);
    const shapeDeltas = baseOffsDefaults.map((bo, idx) => bo + (newLocal[idx]! - refLocal[idx]!));
    upsertBlendShape(project, 'mesh', mesh!.id, opts.blendShapeParam, opts.blendShapeKey ?? 1, { deltas: shapeDeltas });
  } else {
    const origDeltas = evalMeshOffsets(mesh!.offsets, baseLocal.length, project.restPose, paramMap);
    const deltas = origDeltas.map((od, idx) => od + (newLocal[idx]! - refLocal[idx]!));
    if (!mesh!.offsets) mesh!.offsets = { axes: [], cells: [{ coordinate: [], form: { deltas: new Array<number>(baseLocal.length).fill(0) } }] };
    const cell = ensureGridCell<MeshOffsets>(
      project,
      mesh!.offsets,
      opts?.targetParams ?? {},
      (f) => ({ deltas: [...f.deltas] }),
      { deltas: new Array<number>(baseLocal.length).fill(0) },
      `ArtMesh ${mesh!.id}`,
    );
    cell.form.deltas = deltas;
  }
  const check = evalFlipAndStretch(restWorld, deformed, mesh!.geometry!.indices);
  return { ...check, affectedVertices: affected, maxWorldShiftPx: Math.round(maxShift * 100) / 100 };
}
