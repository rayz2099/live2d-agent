/**
 * 世界坐标高表现力动态绑定原语（纯 TS，浏览器/服务端/单测共用）。
 *
 * 100% 兼容 Cubism 5.3 原生 KeyGrid / BlendShape（零导出损耗）：
 * - applyHingeProjection：共轴 3D 正交透视折叠（翼脉保直 + cos 透视缩短 + 可选轻微滚转），解决蝶翼/扇子既不能揉成软布也不该扁平旋转的问题。
 * - applyWaveField：多相连续行波位移场 + 保护折线掩码，解决发束/飘带/轻纱在脸颊与衣领边界零拉扯的丝滑传递风感。
 */

import { evaluateProject, worldToParentLocal } from './eval';
import {
  clamp,
  defaultPoseOf,
  ensureParameter,
  evalFlipAndStretch,
  inferSuspensionAxisDeg,
  upsertBlendShape,
} from './curvatureRig';
import { evalLatticeGrid, evalMeshOffsets } from './evalState';
import type {
  ArtMesh,
  KeyGrid,
  LatticePoints,
  Live2dProject,
  MeshOffsets,
  WarpDeformer,
} from './model';

const DEG_TO_RAD = Math.PI / 180;

export interface HingeProjectionSpec {
  targetId: string;
  /** 画布世界像素转轴原点，支持上下翼共享同一背部轴点。 */
  pivot: [number, number];
  /** 转轴相对垂直轴（+Y）的倾角（度），默认 0。 */
  axisTiltDeg?: number;
  /** 静止原画相对于视平面的俯仰/开合基线角（度，[-75, 75]），默认 32。 */
  restAngleDeg?: number;
  /** 参数 u=+1 时的 3D 扇动角增量（度）。 */
  swingAngleDeg: number;
  /** 参数 u=+1 时叠加的轻微面内滚转（度），默认 0。 */
  rollDeg?: number;
  /** 行程非对称塑形系数 [-0.45, 0.45]：stroke = u * (1 - k + k * u)。 */
  asymmetry?: number;
  parameter: string;
  /** 采样关键点值（须包含 0 保证静止态零漂移），默认 [-1, -0.5, 0, 0.5, 1]。 */
  keys?: number[];
  /** Warp 默认 keygrid，ArtMesh 默认 blendshape。 */
  writeMode?: 'keygrid' | 'blendshape';
}

export interface HingeProjectionResult {
  targetId: string;
  targetKind: 'warp' | 'mesh';
  parameter: string;
  createdParameter: boolean;
  keys: number[];
  foreshortenRange: [number, number];
  maxWorldShiftPx: number;
  flippedTriangles: number;
  maxEdgeStretch: number;
}

export interface ProtectPolyline {
  points: [number, number][];
  /** 保护侧方向：left/right/above/below 保护该侧为零位移；radius 保护距折线 marginPx 内带状区。 */
  side: 'left' | 'right' | 'above' | 'below' | 'radius';
  marginPx: number;
  featherPx: number;
}

export interface WaveFieldSpec {
  targetId: string;
  /** 1~3 个相位参数 ID（如 ["ParamHairWave", "ParamHairLag"]），缺失时自动创建 [-1, 0, 1] 参数。 */
  parameterIds: string[];
  /** 末端最大垂直主轴横摆像素。 */
  amplitudePx: number;
  /** 沿主轴伸缩/上翘像素（默认 amplitudePx * 0.25）。 */
  alongAmplitudePx?: number;
  /** 悬垂主轴角（度，0=+Y 向下），省略时自动 PCA 推断。 */
  axisAngleDeg?: number;
  /** 根部静止锁死比例 [0, 0.8]，默认 0.15。 */
  rootFraction?: number;
  /** 软度幂次 [0.5, 4]，默认 1.6（越大越集中于发梢）。 */
  softness?: number;
  /** 跨主轴像素微相移频率（rad/px），默认 0.008。 */
  strandFrequency?: number;
  regionRect?: { x: number; y: number; width: number; height: number };
  regionPolygon?: [number, number][];
  regionFeatherPx?: number;
  protectPolylines?: ProtectPolyline[];
  writeMode?: 'blendshape' | 'keygrid';
}

export interface WaveFieldResult {
  targetId: string;
  targetKind: 'warp' | 'mesh';
  parameterIds: string[];
  createdParameters: string[];
  affectedVertices: number;
  protectedVertices: number;
  maxWorldShiftPx: number;
  flippedTriangles: number;
  maxEdgeStretch: number;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
  const u = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return u * u * (3 - 2 * u);
}

function findTarget(
  project: Live2dProject,
  targetId: string,
): { kind: 'warp'; def: WarpDeformer } | { kind: 'mesh'; mesh: ArtMesh } {
  const def = project.deformers.find((d) => d.id === targetId);
  if (def) {
    if (def.kind !== 'warp') {
      throw new Error(`目标 "${targetId}" 是 RotationDeformer，仅 WarpDeformer 或 ArtMesh 支持晶格/顶点动态原语`);
    }
    return { kind: 'warp', def };
  }
  const mesh = project.meshes.find((m) => m.id === targetId);
  if (mesh) {
    if (!mesh.geometry || mesh.geometry.positions.length < 6) {
      throw new Error(`ArtMesh "${targetId}" 缺少有效网格几何`);
    }
    return { kind: 'mesh', mesh };
  }
  throw new Error(`未找到目标 WarpDeformer 或 ArtMesh：${targetId}`);
}

function normalizeKeys(rawKeys: number[] | undefined, fallback: number[]): number[] {
  const src = rawKeys && rawKeys.length >= 2 ? rawKeys : fallback;
  const set = new Set<number>([0]);
  for (const k of src) {
    if (!Number.isFinite(k)) throw new Error(`关键点值必须是有限数字（收到 ${String(k)}）`);
    set.add(k);
  }
  return [...set].sort((a, b) => a - b);
}

function ensureDynamicParam(
  project: Live2dProject,
  id: string,
  keys: readonly number[],
  blend: boolean,
): boolean {
  const cleanId = id.trim();
  if (!cleanId) throw new Error('参数 ID 不能为空');
  if (project.parameters.some((p) => p.id === cleanId)) return false;
  const minVal = Math.min(-1, ...keys);
  const maxVal = Math.max(1, ...keys);
  ensureParameter(project, {
    id: cleanId,
    name: cleanId,
    min: minVal,
    max: maxVal,
    default: 0,
    blend,
    repeat: false,
    keys: blend ? null : [...keys],
  });
  return true;
}

function buildLatticeQuadIndices(rows: number, cols: number): number[] {
  const idx: number[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const a = r * (cols + 1) + c;
      const b = a + 1;
      const d = a + (cols + 1);
      const e = d + 1;
      idx.push(a, b, e, a, e, d);
    }
  }
  return idx;
}

function readRestGeometry(project: Live2dProject, target: ReturnType<typeof findTarget>) {
  const restPose = defaultPoseOf(project);
  const restScene = evaluateProject(project, restPose, { skipGlues: true, bypassCache: true });
  const paramMap = new Map(project.parameters.map((p) => [p.id, p]));
  if (target.kind === 'warp') {
    const def = target.def;
    const len = (def.rows + 1) * (def.columns + 1) * 2;
    const worldPts = restScene.deformers[def.id]?.worldLattice;
    if (!worldPts || worldPts.length !== len) {
      throw new Error(`无法求值 Warp "${def.id}" 的静止世界晶格`);
    }
    const baseLocal = evalLatticeGrid(def.lattice, len, restPose, paramMap);
    return {
      restScene,
      worldPts: [...worldPts],
      baseLocal,
      parentId: def.parent,
      indices: buildLatticeQuadIndices(def.rows, def.columns),
    };
  }
  const mesh = target.mesh;
  const worldPts = restScene.meshes[mesh.id]?.positions;
  if (!worldPts || worldPts.length < 6) {
    throw new Error(`无法求值 ArtMesh "${mesh.id}" 的静止世界顶点`);
  }
  const baseOffs = evalMeshOffsets(mesh.offsets, mesh.geometry!.positions.length, restPose, paramMap);
  const baseLocal = mesh.geometry!.positions.map((v, i) => v + (baseOffs[i] ?? 0));
  return {
    restScene,
    worldPts: [...worldPts],
    baseLocal,
    rawLocal: [...mesh.geometry!.positions],
    parentId: mesh.parent,
    indices: [...mesh.geometry!.indices],
  };
}

/** 沿共轴 3D 正交投影计算刚性/直脉透视缩短变形，保持沿轴长度恒定与直线共线。 */
export function applyHingeProjection(project: Live2dProject, spec: HingeProjectionSpec): HingeProjectionResult {
  const target = findTarget(project, spec.targetId);
  const [px, py] = spec.pivot;
  if (!Number.isFinite(px) || !Number.isFinite(py)) throw new Error('hinge pivot 必须是有限数字 [x, y]');
  if (!Number.isFinite(spec.swingAngleDeg)) throw new Error('swingAngleDeg 必须是有限数字');
  const restDeg = clamp(spec.restAngleDeg ?? 32, -75, 75);
  const tiltDeg = spec.axisTiltDeg ?? 0;
  const rollDeg = spec.rollDeg ?? 0;
  const asym = clamp(spec.asymmetry ?? 0, -0.45, 0.45);
  const writeMode = spec.writeMode ?? (target.kind === 'warp' ? 'keygrid' : 'blendshape');
  const keys = normalizeKeys(spec.keys, [-1, -0.5, 0, 0.5, 1]);
  const createdParameter = ensureDynamicParam(project, spec.parameter, keys, writeMode === 'blendshape');

  const geom = readRestGeometry(project, target);
  const vCount = Math.floor(geom.worldPts.length / 2);
  const tiltRad = tiltDeg * DEG_TO_RAD;
  const ax = Math.sin(tiltRad);
  const ay = Math.cos(tiltRad);
  const nx = Math.cos(tiltRad);
  const ny = -Math.sin(tiltRad);
  const cosRest = Math.cos(restDeg * DEG_TO_RAD);

  let minFs = 1;
  let maxFs = 1;
  let maxWorldShiftPx = 0;
  let worstFlips = 0;
  let worstStretch = 1;

  const projectAt = (u: number): { world: number[]; local: number[] } => {
    const stroke = u * (1 - asym + asym * u);
    const angle = clamp(restDeg + spec.swingAngleDeg * stroke, -82, 82);
    const fs = clamp(Math.cos(angle * DEG_TO_RAD) / cosRest, 0.12, 1.45);
    if (fs < minFs) minFs = fs;
    if (fs > maxFs) maxFs = fs;
    const rollRad = rollDeg * stroke * DEG_TO_RAD;
    const cr = Math.cos(rollRad);
    const sr = Math.sin(rollRad);

    const world = new Array<number>(geom.worldPts.length);
    const local = new Array<number>(geom.worldPts.length);
    for (let i = 0; i < vCount; i++) {
      const wx = geom.worldPts[i * 2]!;
      const wy = geom.worldPts[i * 2 + 1]!;
      if (Math.abs(u) < 1e-9) {
        world[i * 2] = wx;
        world[i * 2 + 1] = wy;
        local[i * 2] = geom.baseLocal[i * 2]!;
        local[i * 2 + 1] = geom.baseLocal[i * 2 + 1]!;
        continue;
      }
      const rx = wx - px;
      const ry = wy - py;
      const along = rx * ax + ry * ay;
      const perp = rx * nx + ry * ny;
      const sx = along * ax + perp * fs * nx;
      const sy = along * ay + perp * fs * ny;
      const nwx = px + sx * cr - sy * sr;
      const nwy = py + sx * sr + sy * cr;
      world[i * 2] = nwx;
      world[i * 2 + 1] = nwy;
      const shift = Math.hypot(nwx - wx, nwy - wy);
      if (shift > maxWorldShiftPx) maxWorldShiftPx = shift;
      const [lx, ly] = geom.parentId
        ? worldToParentLocal(project, geom.restScene, geom.parentId, nwx, nwy)
        : [nwx, nwy];
      local[i * 2] = lx;
      local[i * 2 + 1] = ly;
    }
    const diag = evalFlipAndStretch(geom.worldPts, world, geom.indices);
    if (diag.flippedTriangles > worstFlips) worstFlips = diag.flippedTriangles;
    if (diag.maxEdgeStretch > worstStretch) worstStretch = diag.maxEdgeStretch;
    return { world, local };
  };

  if (writeMode === 'keygrid') {
    if (target.kind === 'warp') {
      const existingAxes = target.def.lattice?.axes ?? [];
      if (existingAxes.length > 0 && (existingAxes.length !== 1 || existingAxes[0]!.parameter !== spec.parameter)) {
        throw new Error(`Warp "${spec.targetId}" 已绑定其他参数轴，请改用 writeMode="blendshape"`);
      }
      const cells: KeyGrid<LatticePoints>['cells'] = keys.map((k, ci) => ({
        coordinate: [ci],
        form: { points: projectAt(k).local },
      }));
      target.def.lattice = { axes: [{ parameter: spec.parameter, keys: [...keys] }], cells };
      target.def.bezierPoints = null;
    } else {
      const existingAxes = target.mesh.offsets?.axes ?? [];
      if (existingAxes.length > 0 && (existingAxes.length !== 1 || existingAxes[0]!.parameter !== spec.parameter)) {
        throw new Error(`ArtMesh "${spec.targetId}" 已绑定其他参数轴，请改用 writeMode="blendshape"`);
      }
      const rawLocal = geom.rawLocal!;
      const cells: KeyGrid<MeshOffsets>['cells'] = keys.map((k, ci) => {
        const local = projectAt(k).local;
        return { coordinate: [ci], form: { deltas: local.map((v, idx) => v - rawLocal[idx]!) } };
      });
      target.mesh.offsets = { axes: [{ parameter: spec.parameter, keys: [...keys] }], cells };
    }
  } else {
    for (const k of keys) {
      if (Math.abs(k) < 1e-6) continue;
      const local = projectAt(k).local;
      if (target.kind === 'warp') {
        upsertBlendShape(project, 'warp', target.def.id, spec.parameter, k, { points: local });
      } else {
        const rawLocal = geom.rawLocal!;
        const deltas = local.map((v, idx) => v - rawLocal[idx]!);
        upsertBlendShape(project, 'mesh', target.mesh.id, spec.parameter, k, { deltas });
      }
    }
  }

  return {
    targetId: spec.targetId,
    targetKind: target.kind,
    parameter: spec.parameter,
    createdParameter,
    keys,
    foreshortenRange: [Math.round(minFs * 10000) / 10000, Math.round(maxFs * 10000) / 10000],
    maxWorldShiftPx: Math.round(maxWorldShiftPx * 100) / 100,
    flippedTriangles: worstFlips,
    maxEdgeStretch: worstStretch,
  };
}

function samplePolylineByAxis(pts: readonly [number, number][], coord: number, useY: boolean): number {
  const sorted = [...pts].sort((a, b) => (useY ? a[1] - b[1] : a[0] - b[0]));
  const first = sorted[0]!;
  const last = sorted[sorted.length - 1]!;
  const firstAxis = useY ? first[1] : first[0];
  if (coord <= firstAxis) return useY ? first[0] : first[1];
  for (let i = 1; i < sorted.length; i++) {
    const a = sorted[i - 1]!;
    const b = sorted[i]!;
    const ka = useY ? a[1] : a[0];
    const kb = useY ? b[1] : b[0];
    if (coord <= kb) {
      const t = kb - ka > 1e-6 ? (coord - ka) / (kb - ka) : 0;
      const va = useY ? a[0] : a[1];
      const vb = useY ? b[0] : b[1];
      return va + (vb - va) * t;
    }
  }
  return useY ? last[0] : last[1];
}

function distToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const vx = bx - ax;
  const vy = by - ay;
  const len2 = vx * vx + vy * vy;
  const t = len2 > 1e-8 ? clamp(((px - ax) * vx + (py - ay) * vy) / len2, 0, 1) : 0;
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
}

function pointInPolygon(px: number, py: number, poly: readonly [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i]![0];
    const yi = poly[i]![1];
    const xj = poly[j]![0];
    const yj = poly[j]![1];
    const crosses = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi;
    if (crosses) inside = !inside;
  }
  return inside;
}

function computeProtectionMask(wx: number, wy: number, spec: WaveFieldSpec): number {
  let mask = 1;
  const feather = Math.max(0, spec.regionFeatherPx ?? 40);
  if (spec.regionRect) {
    const r = spec.regionRect;
    const dx = Math.max(r.x - wx, 0, wx - (r.x + r.width));
    const dy = Math.max(r.y - wy, 0, wy - (r.y + r.height));
    const outside = Math.hypot(dx, dy);
    if (outside > 0) {
      mask *= feather > 0 ? 1 - smoothstep(0, feather, outside) : 0;
    } else if (feather > 0) {
      const inner = Math.min(wx - r.x, r.x + r.width - wx, wy - r.y, r.y + r.height - wy);
      mask *= smoothstep(0, feather, inner);
    }
  }
  if (spec.regionPolygon && spec.regionPolygon.length >= 3) {
    const poly = spec.regionPolygon;
    if (!pointInPolygon(wx, wy, poly)) return 0;
    if (feather > 0) {
      let minDist = Infinity;
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i]!;
        const b = poly[(i + 1) % poly.length]!;
        const d = distToSegment(wx, wy, a[0], a[1], b[0], b[1]);
        if (d < minDist) minDist = d;
      }
      mask *= smoothstep(0, feather, minDist);
    }
  }
  for (const pl of spec.protectPolylines ?? []) {
    if (pl.points.length < 2) continue;
    const f = Math.max(0, pl.featherPx);
    if (pl.side === 'left') {
      const edgeX = samplePolylineByAxis(pl.points, wy, true);
      mask *= smoothstep(edgeX + pl.marginPx, edgeX + pl.marginPx + f, wx);
    } else if (pl.side === 'right') {
      const edgeX = samplePolylineByAxis(pl.points, wy, true);
      mask *= 1 - smoothstep(edgeX - pl.marginPx - f, edgeX - pl.marginPx, wx);
    } else if (pl.side === 'above') {
      const edgeY = samplePolylineByAxis(pl.points, wx, false);
      mask *= smoothstep(edgeY + pl.marginPx, edgeY + pl.marginPx + f, wy);
    } else if (pl.side === 'below') {
      const edgeY = samplePolylineByAxis(pl.points, wx, false);
      mask *= 1 - smoothstep(edgeY - pl.marginPx - f, edgeY - pl.marginPx, wy);
    } else {
      let minDist = Infinity;
      for (let i = 1; i < pl.points.length; i++) {
        const a = pl.points[i - 1]!;
        const b = pl.points[i]!;
        const d = distToSegment(wx, wy, a[0], a[1], b[0], b[1]);
        if (d < minDist) minDist = d;
      }
      mask *= smoothstep(pl.marginPx, pl.marginPx + f, minDist);
    }
  }
  return mask;
}

/** 生成 1~3 相正交连续行波位移场，配合保护折线实现零脸颊/衣领拉扯的发丝与飘带波动。 */
export function applyWaveField(project: Live2dProject, spec: WaveFieldSpec): WaveFieldResult {
  const target = findTarget(project, spec.targetId);
  const paramIds = spec.parameterIds.map((p) => p.trim()).filter(Boolean);
  if (paramIds.length < 1 || paramIds.length > 3) {
    throw new Error('applyWaveField.parameterIds 长度必须为 1..3');
  }
  if (!Number.isFinite(spec.amplitudePx)) throw new Error('amplitudePx 必须是有限数字');
  const writeMode = spec.writeMode ?? 'blendshape';
  if (writeMode === 'keygrid' && paramIds.length > 2) {
    throw new Error('applyWaveField writeMode="keygrid" 最多支持 2 轴参数，请改用 blendshape');
  }

  const createdParameters: string[] = [];
  for (const pid of paramIds) {
    if (ensureDynamicParam(project, pid, [-1, 0, 1], writeMode === 'blendshape')) {
      createdParameters.push(pid);
    }
  }

  const geom = readRestGeometry(project, target);
  const vCount = Math.floor(geom.worldPts.length / 2);
  const axisDeg = spec.axisAngleDeg ?? inferSuspensionAxisDeg(geom.worldPts);
  const rad = axisDeg * DEG_TO_RAD;
  const ax = Math.sin(rad);
  const ay = Math.cos(rad);
  const nx = Math.cos(rad);
  const ny = -Math.sin(rad);
  const rootFrac = clamp(spec.rootFraction ?? 0.15, 0, 0.8);
  const softness = clamp(spec.softness ?? 1.6, 0.5, 4);
  const strandFreq = spec.strandFrequency ?? 0.008;
  const alongAmp = spec.alongAmplitudePx ?? spec.amplitudePx * 0.25;

  let minA = Infinity;
  let maxA = -Infinity;
  const alongVals = new Array<number>(vCount);
  const perpVals = new Array<number>(vCount);
  const masks = new Array<number>(vCount);
  for (let i = 0; i < vCount; i++) {
    const wx = geom.worldPts[i * 2]!;
    const wy = geom.worldPts[i * 2 + 1]!;
    const a = wx * ax + wy * ay;
    const p = wx * nx + wy * ny;
    alongVals[i] = a;
    perpVals[i] = p;
    if (a < minA) minA = a;
    if (a > maxA) maxA = a;
    masks[i] = computeProtectionMask(wx, wy, spec);
  }
  const spanA = Math.max(1, maxA - minA);
  const affectedSet = new Set<number>();
  let protectedVertices = 0;
  for (let i = 0; i < vCount; i++) {
    if (masks[i]! <= 1e-4) protectedVertices++;
  }

  const computeDisplacements = (phaseIdx: number, sign: number): { world: number[]; local: number[] } => {
    const world = new Array<number>(geom.worldPts.length);
    const local = new Array<number>(geom.worldPts.length);
    for (let i = 0; i < vCount; i++) {
      const wx = geom.worldPts[i * 2]!;
      const wy = geom.worldPts[i * 2 + 1]!;
      const m = masks[i]!;
      const sRaw = clamp((alongVals[i]! - minA) / spanA - rootFrac, 0, 1) / Math.max(1e-4, 1 - rootFrac);
      const s = Math.pow(sRaw, softness);
      const strandPhase = perpVals[i]! * strandFreq;
      let basis = 0;
      if (phaseIdx === 0) basis = s * (0.35 + 0.65 * s);
      else if (phaseIdx === 1) basis = Math.sin(Math.PI * sRaw + strandPhase) * smoothstep(0, 0.25, sRaw);
      else basis = sRaw * sRaw * Math.sin(2 * Math.PI * sRaw + 1.5 * strandPhase);

      const dPerp = sign * m * spec.amplitudePx * basis;
      const dAlong = -Math.abs(sign) * m * alongAmp * Math.abs(basis) * 0.5;
      const nwx = wx + dPerp * nx + dAlong * ax;
      const nwy = wy + dPerp * ny + dAlong * ay;
      if (Math.hypot(nwx - wx, nwy - wy) > 0.01) affectedSet.add(i);
      world[i * 2] = nwx;
      world[i * 2 + 1] = nwy;
      const [lx, ly] = geom.parentId
        ? worldToParentLocal(project, geom.restScene, geom.parentId, nwx, nwy)
        : [nwx, nwy];
      local[i * 2] = lx;
      local[i * 2 + 1] = ly;
    }
    return { world, local };
  };

  let maxWorldShiftPx = 0;
  let worstFlips = 0;
  let worstStretch = 1;
  const trackDiag = (world: number[]) => {
    for (let i = 0; i < vCount; i++) {
      const sh = Math.hypot(world[i * 2]! - geom.worldPts[i * 2]!, world[i * 2 + 1]! - geom.worldPts[i * 2 + 1]!);
      if (sh > maxWorldShiftPx) maxWorldShiftPx = sh;
    }
    const diag = evalFlipAndStretch(geom.worldPts, world, geom.indices);
    if (diag.flippedTriangles > worstFlips) worstFlips = diag.flippedTriangles;
    if (diag.maxEdgeStretch > worstStretch) worstStretch = diag.maxEdgeStretch;
  };

  if (writeMode === 'blendshape') {
    for (let pIdx = 0; pIdx < paramIds.length; pIdx++) {
      const pid = paramIds[pIdx]!;
      for (const sign of [-1, 1] as const) {
        const { world, local } = computeDisplacements(pIdx, sign);
        trackDiag(world);
        if (target.kind === 'warp') {
          upsertBlendShape(project, 'warp', target.def.id, pid, sign, { points: local });
        } else {
          const rawLocal = geom.rawLocal!;
          upsertBlendShape(project, 'mesh', target.mesh.id, pid, sign, {
            deltas: local.map((v, idx) => v - rawLocal[idx]!),
          });
        }
      }
    }
  } else {
    const keys = [-1, 0, 1];
    const axes = paramIds.map((pid) => ({ parameter: pid, keys: [...keys] }));
    const cellsCount = Math.pow(3, paramIds.length);
    const warpCells: KeyGrid<LatticePoints>['cells'] = [];
    const meshCells: KeyGrid<MeshOffsets>['cells'] = [];
    for (let ci = 0; ci < cellsCount; ci++) {
      const coord: number[] = [];
      let rem = ci;
      for (let d = 0; d < paramIds.length; d++) {
        coord.push(rem % 3);
        rem = Math.floor(rem / 3);
      }
      const combinedWorld = [...geom.worldPts];
      for (let d = 0; d < paramIds.length; d++) {
        const sign = keys[coord[d]!]!;
        if (sign === 0) continue;
        const { world } = computeDisplacements(d, sign);
        for (let j = 0; j < combinedWorld.length; j++) {
          combinedWorld[j] = combinedWorld[j]! + (world[j]! - geom.worldPts[j]!);
        }
      }
      trackDiag(combinedWorld);
      const local = new Array<number>(combinedWorld.length);
      for (let i = 0; i < vCount; i++) {
        const [lx, ly] = geom.parentId
          ? worldToParentLocal(project, geom.restScene, geom.parentId, combinedWorld[i * 2]!, combinedWorld[i * 2 + 1]!)
          : [combinedWorld[i * 2]!, combinedWorld[i * 2 + 1]!];
        local[i * 2] = lx;
        local[i * 2 + 1] = ly;
      }
      if (target.kind === 'warp') {
        warpCells.push({ coordinate: coord, form: { points: local } });
      } else {
        const rawLocal = geom.rawLocal!;
        meshCells.push({ coordinate: coord, form: { deltas: local.map((v, idx) => v - rawLocal[idx]!) } });
      }
    }
    if (target.kind === 'warp') {
      target.def.lattice = { axes, cells: warpCells };
      target.def.bezierPoints = null;
    } else {
      target.mesh.offsets = { axes, cells: meshCells };
    }
  }

  return {
    targetId: spec.targetId,
    targetKind: target.kind,
    parameterIds: paramIds,
    createdParameters,
    affectedVertices: affectedSet.size,
    protectedVertices,
    maxWorldShiftPx: Math.round(maxWorldShiftPx * 100) / 100,
    flippedTriangles: worstFlips,
    maxEdgeStretch: worstStretch,
  };
}
