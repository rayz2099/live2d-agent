/**
 * 束内曲率形变核心引擎（纯 TS，浏览器/服务端/单测共用）。
 *
 * 解决「整块贴纸平移旋转」短板，提供与 Cubism 5.3 原生兼容的高阶塑形原语：
 * - DeformPath 脊线绑定、求值与沿曲线平滑弯曲（写入 ArtMesh offsets 或 BlendShape）
 * - bendWarpAlongSpine：在世界坐标对 Warp 晶格施加保长弧弯、S 形反弯、卷曲舒展与底部平行
 * - applyMultiSegmentSway：对齐 Cubism 5.1 Auto-Sway / psd2live SWING 的 1~3 段摇摆与多节物理摆链
 * - sculptSoftSelection：对齐 rig_deform 的世界空间软选择推拉 + 发根 Pin 锁死
 * - BlendShape 与通道关键形（OPACITY/DRAW_ORDER/MULTIPLY_COLOR/SCREEN_COLOR/GLUE_INTENSITY）CRUD
 */

import { current, isDraft } from 'immer';
import { evaluateProject, worldToParentLocal } from './eval';
import { evalMeshOffsets } from './evalState';
import {
  applyMultiSegmentSway,
  deleteBlendShape,
  sculptSoftSelection,
  setChannelKeyforms,
  upsertBlendShape,
} from './curvatureSway';
import {
  extractAutoCenterline,
  shapeMeshByDeformPathProfile,
  type DeformPathControlPoint,
  type DeformPathShapeSpec,
} from './deformPathProfile';
import type {
  ArtMesh,
  DeformPath,
  KeyGrid,
  LatticePoints,
  Live2dProject,
  MeshOffsets,
  Parameter,
  PathPoint,
  RotationDeformer,
  WarpDeformer,
} from './model';

export {
  applyMultiSegmentSway,
  deleteBlendShape,
  extractAutoCenterline,
  sculptSoftSelection,
  setChannelKeyforms,
  shapeMeshByDeformPathProfile,
  upsertBlendShape,
  type DeformPathControlPoint,
  type DeformPathShapeSpec,
};

export type SoftFalloff = 'smooth' | 'gaussian' | 'linear' | 'sharp';

export interface SculptHandle {
  from: [number, number];
  to: [number, number];
  radius: number;
  falloff?: SoftFalloff;
}

export interface SculptPin {
  x: number;
  y: number;
  radius: number;
}

export interface CurvatureDiagnostics {
  flippedTriangles: number;
  maxEdgeStretch: number;
  affectedVertices: number;
  maxWorldShiftPx: number;
}

export interface SpineBendSpec {
  /** 目标参数键（省略则写入默认 Rest 姿态）；若指定 blendShapeParam 则改写 BlendShape。 */
  targetParams?: Record<string, number>;
  blendShapeParam?: string;
  blendShapeKey?: number;
  /** 悬垂主轴角（度，0=+Y 向下，90=+X 向右），省略时按包围盒长轴自动推断。 */
  axisAngleDeg?: number;
  /** 中段弧形兜风弯曲像素（正负决定凹凸方向）。 */
  midArcPx?: number;
  /** 末端切向摆动像素（正负决定左右摆）。 */
  tipShiftPx?: number;
  /** 末梢反向鞭梢弯曲像素，用于做出受风回弹 S 弯。 */
  tipCounterBendPx?: number;
  /** 卷曲舒展/收紧比例（正值拉伸舒展、负值收紧卷曲）。 */
  curlUnroll?: number;
  /** 柔软度 0..1（0 整条均匀弯，1 根部挺直主要由末梢弯曲）。 */
  softness?: number;
  /** 底部平行度 0..1（0 像刚板旋转横截面，1 保持横截面水平适合大块未拆束头发）。 */
  parallel?: number;
  /** 是否锁死根部边缘不发生位移（默认 true）。 */
  pinRoot?: boolean;
  /** 弧长保持（弯曲时尖端自然微抬而非被拉长，默认 true）。 */
  preserveLength?: boolean;
  /** 局部偏移量，用于精细控制根部位置（0=边缘，正向沿轴下移）。 */
  rootFraction?: number;
}

export interface MultiSegmentSwaySpec {
  /** 目标对象（ArtMesh 或 WarpDeformer ID）。 */
  targetId: string;
  /** 参数前缀，例如 "HairFront" 会生成 ParamHairFront_1..k。 */
  parameterPrefix?: string;
  /** 分段数（1~3，推荐发束/头纱 2~3 段以产生根→中→梢逐节滞后）。 */
  segments?: 1 | 2 | 3;
  /** 主轴角度（度，0=+Y 向下）；省略时自动按世界顶点 PCA 推断悬垂方向。 */
  axisAngleDeg?: number;
  /** 最大相对长度摆幅（如 0.18 表示尖端移动自身长度的 18%）。 */
  magnitude?: number;
  /** 弯曲时尖端额外上翘/下坠比例。 */
  lift?: number;
  /** 柔软度 0..1。 */
  softness?: number;
  /** 底部平行度 0..1（默认 0.7，消除大块头发刚板感）。 */
  parallel?: number;
  /** 卷曲段舒展比例（建议 0.08~0.35）。 */
  curlUnroll?: number;
  /** 末梢反向回弹强度（建议 0.15~0.5）。 */
  reboundCounterBend?: number;
  /** 写入方式：默认 blendshape（避免超过 2 轴笛卡尔积爆炸）；keygrid 要求 <=2 轴。 */
  writeMode?: 'blendshape' | 'keygrid';
  /** 是否自动创建多节 Physics3 摆链（仅 X/ANGLE 零 .cmo3 损耗）。 */
  createPhysics?: boolean;
  /** 物理组名称。 */
  physicsName?: string;
  /** 仅影响某部位预设调参（hair/veil/skirt/silk/ribbon）。 */
  material?: 'hair' | 'veil' | 'skirt' | 'silk' | 'ribbon';
  /** 可选：复用既有参数 ID（长度 1..3）而不是自动生成 ParamSway_*。 */
  parameterIds?: string[];
  /** 可选：按 ArtMesh 的顶点权重组调制摇摆幅度。 */
  weightMapName?: string;
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** 深拷贝普通对象或 Immer Draft 子树，避免事务内调用 structuredClone 抛出 DataCloneError。 */
export function clonePlain<T>(v: T): T {
  if (v === null || typeof v !== 'object') return v;
  return structuredClone(isDraft(v) ? (current(v as never) as T) : v);
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

export function falloffWeight(dist: number, radius: number, kind: SoftFalloff): number {
  if (radius <= 1e-6 || dist >= radius) return 0;
  const u = clamp(dist / radius, 0, 1);
  switch (kind) {
    case 'linear':
      return 1 - u;
    case 'sharp':
      return Math.pow(1 - u, 3);
    case 'gaussian':
      return Math.exp(-3.5 * u * u);
    case 'smooth':
    default:
      return 1 - u * u * (3 - 2 * u);
  }
}

function pointToTriBary(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
): [number, number, number] {
  const v0x = bx - ax;
  const v0y = by - ay;
  const v1x = cx - ax;
  const v1y = cy - ay;
  const v2x = px - ax;
  const v2y = py - ay;
  const den = v0x * v1y - v1x * v0y;
  if (Math.abs(den) < 1e-10) return [1, 0, 0];
  const wb = (v2x * v1y - v1x * v2y) / den;
  const wc = (v0x * v2y - v2x * v0y) / den;
  const wa = 1 - wb - wc;
  return [wa, wb, wc];
}

function clampBaryToSimplex(wa: number, wb: number, wc: number): [number, number, number] {
  let a = Math.max(0, wa);
  let b = Math.max(0, wb);
  let c = Math.max(0, wc);
  const sum = a + b + c;
  if (sum <= 1e-10) return [1, 0, 0];
  return [a / sum, b / sum, c / sum];
}

/** 计算给定世界点集相对于原静止世界顶点的主轴悬垂方向（0=+Y 向下，顺时针为正）。 */
export function inferSuspensionAxisDeg(worldPts: Float32Array | readonly number[]): number {
  const count = Math.floor(worldPts.length / 2);
  if (count < 2) return 0;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < count; i++) {
    mx += worldPts[i * 2]!;
    my += worldPts[i * 2 + 1]!;
  }
  mx /= count;
  my /= count;
  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  for (let i = 0; i < count; i++) {
    const dx = worldPts[i * 2]! - mx;
    const dy = worldPts[i * 2 + 1]! - my;
    sxx += dx * dx;
    syy += dy * dy;
    sxy += dx * dy;
  }
  const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  let vx = Math.cos(theta);
  let vy = Math.sin(theta);
  // 垂直画布中默认朝下（+Y）为根→梢方向。
  if (vy < -0.15) {
    vx = -vx;
    vy = -vy;
  }
  // 将单位向量映射到 0°=(0,1), +90°=(1,0) 约定。
  return (Math.atan2(vx, vy) * 180) / Math.PI;
}

/** 提取每个参数的默认值字典（供 BlendShape 与 KeyGrid 严格对齐 eval.ts）。 */
export function defaultPoseOf(project: Live2dProject): Record<string, number> {
  const out: Record<string, number> = {};
  for (const p of project.parameters) out[p.id] = p.default;
  return out;
}

export interface DeformPathDragBaseline {
  refPose: Record<string, number>;
  restWorld: number[];
  origCtrl: [number, number][];
  baseLocal: number[];
  refLocal: number[];
  baseOffsDefaults: number[];
  origDeltas: number[];
}

export function measureWorldBounds(pts: readonly number[]): { minX: number; minY: number; maxX: number; maxY: number; span: number } {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i + 1 < pts.length; i += 2) {
    const x = pts[i]!;
    const y = pts[i + 1]!;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  if (!Number.isFinite(minX)) return { minX: 0, minY: 0, maxX: 1, maxY: 1, span: 1 };
  return { minX, minY, maxX, maxY, span: Math.max(1, Math.hypot(maxX - minX, maxY - minY)) };
}

export function evalFlipAndStretch(
  restPos: readonly number[],
  curPos: readonly number[],
  indices: readonly number[],
): { flippedTriangles: number; maxEdgeStretch: number } {
  let flips = 0;
  let maxStretch = 1;
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const a = indices[i]! * 2;
    const b = indices[i + 1]! * 2;
    const c = indices[i + 2]! * 2;
    const ra =
      (restPos[b]! - restPos[a]!) * (restPos[c + 1]! - restPos[a + 1]!) -
      (restPos[b + 1]! - restPos[a + 1]!) * (restPos[c]! - restPos[a]!);
    if (Math.abs(ra) < 0.5) continue;
    const ca =
      (curPos[b]! - curPos[a]!) * (curPos[c + 1]! - curPos[a + 1]!) -
      (curPos[b + 1]! - curPos[a + 1]!) * (curPos[c]! - curPos[a]!);
    if (ca * ra < 0 && Math.abs(ca) > 2.0 && Math.abs(ca) / Math.abs(ra) > 0.02) flips++;
    const pairs: [number, number][] = [[a, b], [b, c], [c, a]];
    for (const [p, q] of pairs) {
      const rl = Math.hypot(restPos[q]! - restPos[p]!, restPos[q + 1]! - restPos[p + 1]!);
      if (rl < 1.5) continue;
      const cl = Math.hypot(curPos[q]! - curPos[p]!, curPos[q + 1]! - curPos[p + 1]!);
      const ratio = cl / rl;
      if (ratio > maxStretch) maxStretch = ratio;
    }
  }
  return { flippedTriangles: flips, maxEdgeStretch: Math.round(maxStretch * 1000) / 1000 };
}

function catmullRomSample(pts: readonly [number, number][], samples: number, closed: boolean): [number, number][] {
  const n = pts.length;
  if (n < 2) return pts.map((p) => [p[0], p[1]]);
  const segCount = closed ? n : n - 1;
  const out: [number, number][] = [];
  const get = (idx: number): [number, number] => {
    if (closed) return pts[((idx % n) + n) % n]!;
    return pts[clamp(idx, 0, n - 1)]!;
  };
  for (let i = 0; i <= samples; i++) {
    const f = (i / samples) * segCount;
    const seg = Math.min(segCount - 1, Math.floor(f));
    const t = f - seg;
    const t2 = t * t;
    const t3 = t2 * t;
    const p0 = get(seg - 1);
    const p1 = get(seg);
    const p2 = get(seg + 1);
    const p3 = get(seg + 2);
    const x =
      0.5 *
      (2 * p1[0] +
        (-p0[0] + p2[0]) * t +
        (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 +
        (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3);
    const y =
      0.5 *
      (2 * p1[1] +
        (-p0[1] + p2[1]) * t +
        (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 +
        (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3);
    out.push([x, y]);
  }
  return out;
}

/** 将世界坐标控制点绑定到 ArtMesh 静止三角形重心坐标，生成标准 DeformPath。 */
export function bindDeformPathPoints(
  project: Live2dProject,
  meshId: string,
  worldPoints: readonly [number, number][],
  opts?: { id?: string; width?: number; hardness?: number; closed?: boolean; editLevel?: number },
): DeformPath {
  const mesh = project.meshes.find((m) => m.id === meshId);
  if (!mesh || !mesh.geometry || mesh.geometry.indices.length < 3) {
    throw new Error(`无法创建 DeformPath：网格 ${meshId} 缺失或无有效三角拓扑`);
  }
  if (worldPoints.length < 2) {
    throw new Error('DeformPath 至少需要 2 个控制点');
  }
  const rest = evaluateProject(project, project.restPose, { skipGlues: true, bypassCache: true });
  const pos = rest.meshes[meshId]?.positions;
  if (!pos || pos.length < 6) throw new Error(`无法求值网格 ${meshId} 的静止世界坐标`);
  const idx = mesh.geometry.indices;

  const bound: PathPoint[] = worldPoints.map(([px, py]) => {
    let bestTri = 0;
    let bestDistSq = Infinity;
    let bestBary: [number, number, number] = [1, 0, 0];
    for (let t = 0; t + 2 < idx.length; t += 3) {
      const i0 = idx[t]!;
      const i1 = idx[t + 1]!;
      const i2 = idx[t + 2]!;
      const ax = pos[i0 * 2]!;
      const ay = pos[i0 * 2 + 1]!;
      const bx = pos[i1 * 2]!;
      const by = pos[i1 * 2 + 1]!;
      const cx = pos[i2 * 2]!;
      const cy = pos[i2 * 2 + 1]!;
      const [wa, wb, wc] = pointToTriBary(px, py, ax, ay, bx, by, cx, cy);
      if (wa >= -1e-4 && wb >= -1e-4 && wc >= -1e-4) {
        bestTri = t;
        bestBary = clampBaryToSimplex(wa, wb, wc);
        bestDistSq = 0;
        break;
      }
      const [ca, cb, cc] = clampBaryToSimplex(wa, wb, wc);
      const nx = ca * ax + cb * bx + cc * cx;
      const ny = ca * ay + cb * by + cc * cy;
      const d2 = (nx - px) * (nx - px) + (ny - py) * (ny - py);
      if (d2 < bestDistSq) {
        bestDistSq = d2;
        bestTri = t;
        bestBary = [ca, cb, cc];
      }
    }
    return {
      a: idx[bestTri]!,
      b: idx[bestTri + 1]!,
      c: idx[bestTri + 2]!,
      wa: bestBary[0],
      wb: bestBary[1],
      wc: bestBary[2],
      corner: false,
    };
  });

  const existingIds = new Set(project.authoring.paths.map((p) => p.id));
  const requestedId = opts?.id?.trim();
  if (requestedId) {
    const clash = project.authoring.paths.find((p) => p.id === requestedId);
    if (clash && clash.mesh !== meshId) {
      throw new Error(`DeformPath ID "${requestedId}" 已被网格 ${clash.mesh} 占用，请更换 pathId`);
    }
  }
  let id = requestedId || `Path_${meshId}_1`;
  let seq = 1;
  while (existingIds.has(id) && !requestedId) id = `Path_${meshId}_${++seq}`;
  const pathLen = worldPoints.slice(1).reduce((acc, p, i) => acc + Math.hypot(p[0] - worldPoints[i]![0], p[1] - worldPoints[i]![1]), 0);
  const deformPath: DeformPath = {
    id,
    mesh: meshId,
    points: bound,
    width: Math.max(4, opts?.width ?? Math.max(24, pathLen * 0.4)),
    hardness: clamp(opts?.hardness ?? 50, 0, 100),
    closed: opts?.closed === true,
    editLevel: opts?.editLevel === 3 ? 3 : 2,
  };
  project.authoring.paths = project.authoring.paths.filter((p) => p.id !== deformPath.id);
  project.authoring.paths.push(deformPath);
  return deformPath;
}

/** 求值 DeformPath 当前参数姿态下的世界空间控制点坐标。 */
export function evaluateDeformPathWorld(
  project: Live2dProject,
  path: DeformPath,
  paramValues: Record<string, number> = project.restPose,
): [number, number][] {
  const scene = evaluateProject(project, paramValues, { skipGlues: true, bypassCache: true });
  const pos = scene.meshes[path.mesh]?.positions;
  if (!pos) return [];
  return path.points.map((pt) => [
    pt.wa * (pos[pt.a * 2] ?? 0) + pt.wb * (pos[pt.b * 2] ?? 0) + pt.wc * (pos[pt.c * 2] ?? 0),
    pt.wa * (pos[pt.a * 2 + 1] ?? 0) + pt.wb * (pos[pt.b * 2 + 1] ?? 0) + pt.wc * (pos[pt.c * 2 + 1] ?? 0),
  ]);
}

export function ensureParameter(project: Live2dProject, spec: Parameter): Parameter {
  const hit = project.parameters.find((p) => p.id === spec.id);
  if (hit) return hit;
  project.parameters.push({ ...spec });
  project.parameterTree.push({ kind: 'param', id: spec.id });
  return spec;
}

/** 确保 Mesh/Warp 的参数轴网格包含目标参数键，严禁静默覆盖 Rest 或无关关键形。 */
export function ensureGridCell<F>(
  project: Live2dProject,
  grid: KeyGrid<F>,
  targetParams: Record<string, number>,
  cloneForm: (f: F) => F,
  defaultForm: F,
  ownerLabel = '目标',
): { coordinate: number[]; form: F } {
  const paramMap = new Map(project.parameters.map((p) => [p.id, p]));
  const boundSet = new Set(grid.axes.map((a) => a.parameter));
  const targetKeys = Object.keys(targetParams);
  for (const k of targetKeys) {
    if (!Number.isFinite(targetParams[k])) {
      throw new Error(`${ownerLabel} targetParams["${k}"] 必须是有限数字`);
    }
    if (!paramMap.has(k)) {
      throw new Error(`${ownerLabel} 引用了不存在的参数 "${k}"`);
    }
    if (!boundSet.has(k)) {
      const boundList = grid.axes.map((a) => a.parameter).join(', ') || '(无绑定轴)';
      throw new Error(
        `${ownerLabel} 未绑定参数轴 "${k}"（当前轴: ${boundList}）；请先通过 add_keyform 绑定该轴，或改用 blendShapeParam`,
      );
    }
  }
  if (grid.axes.length === 0) {
    if (grid.cells.length === 0) {
      const cell = { coordinate: [], form: cloneForm(defaultForm) };
      grid.cells.push(cell);
    }
    return grid.cells[0]!;
  }
  const coord: number[] = [];
  for (const ax of grid.axes) {
    const defVal = paramMap.get(ax.parameter)?.default ?? 0;
    const val = targetKeys.includes(ax.parameter) ? targetParams[ax.parameter]! : defVal;
    let best = 0;
    let bestDist = Infinity;
    for (let i = 0; i < ax.keys.length; i++) {
      const d = Math.abs(ax.keys[i]! - val);
      if (d < bestDist) {
        bestDist = d;
        best = i;
      }
    }
    coord.push(best);
  }
  const hit = grid.cells.find(
    (c) => c.coordinate.length === coord.length && c.coordinate.every((v, i) => v === coord[i]),
  );
  if (hit) return hit;
  const created = { coordinate: coord, form: cloneForm(defaultForm) };
  grid.cells.push(created);
  return created;
}

/** 构造拖拽期间不可变的 DeformPath 基线快照，杜绝 pointermove 逐帧自叠加漂移。 */
export function buildDeformPathDragBaseline(
  project: Live2dProject,
  pathId: string,
  referencePose: Record<string, number>,
): DeformPathDragBaseline {
  const path = project.authoring.paths.find((p) => p.id === pathId);
  if (!path) throw new Error(`未找到 DeformPath: ${pathId}`);
  const mesh = project.meshes.find((m) => m.id === path.mesh);
  if (!mesh || !mesh.geometry) throw new Error(`未找到路径所属网格: ${path.mesh}`);
  const refScene = evaluateProject(project, referencePose, { skipGlues: true, bypassCache: true });
  const restWorld = (refScene.meshes[mesh.id]?.positions ?? []).slice();
  const origCtrl: [number, number][] = path.points.map((pt) => [
    pt.wa * (restWorld[pt.a * 2] ?? 0) + pt.wb * (restWorld[pt.b * 2] ?? 0) + pt.wc * (restWorld[pt.c * 2] ?? 0),
    pt.wa * (restWorld[pt.a * 2 + 1] ?? 0) + pt.wb * (restWorld[pt.b * 2 + 1] ?? 0) + pt.wc * (restWorld[pt.c * 2 + 1] ?? 0),
  ]);
  const vCount = Math.floor(restWorld.length / 2);
  const refLocal = new Array<number>(mesh.geometry.positions.length).fill(0);
  for (let v = 0; v < vCount; v++) {
    const [lx, ly] = worldToParentLocal(project, refScene, mesh.parent, restWorld[v * 2]!, restWorld[v * 2 + 1]!);
    refLocal[v * 2] = lx;
    refLocal[v * 2 + 1] = ly;
  }
  const paramMap = new Map(project.parameters.map((p) => [p.id, p]));
  const baseOffsDefaults = evalMeshOffsets(mesh.offsets, mesh.geometry.positions.length, defaultPoseOf(project), paramMap);
  const curOffs = evalMeshOffsets(mesh.offsets, mesh.geometry.positions.length, referencePose, paramMap);
  return {
    refPose: { ...referencePose },
    restWorld,
    origCtrl,
    baseLocal: [...mesh.geometry.positions],
    refLocal,
    baseOffsDefaults,
    origDeltas: curOffs,
  };
}

/**
 * 沿 DeformPath 脊线平滑弯曲 ArtMesh（支持关键形 offsets 或 BlendShape 增量叠加）。
 * 相比直接平移顶点，弯曲时保持法向厚度并可选死锁发根（pinRoot）；
 * 传入 dragBaseline 时始终相对拖拽起点求值，消除 pointermove 自叠加漂移。
 */
export function bendMeshByDeformPath(
  project: Live2dProject,
  pathId: string,
  targetWorldPoints: readonly [number, number][],
  opts?: {
    targetParams?: Record<string, number>;
    referencePose?: Record<string, number>;
    dragBaseline?: DeformPathDragBaseline;
    blendShapeParam?: string;
    blendShapeKey?: number;
    pinRoot?: boolean;
    falloffWidth?: number;
  },
): CurvatureDiagnostics {
  const path = project.authoring.paths.find((p) => p.id === pathId);
  if (!path) throw new Error(`未找到 DeformPath: ${pathId}`);
  if (targetWorldPoints.length !== path.points.length) {
    throw new Error(`目标控制点数 (${targetWorldPoints.length}) 与路径控制点数 (${path.points.length}) 不一致`);
  }
  const mesh = project.meshes.find((m) => m.id === path.mesh);
  if (!mesh || !mesh.geometry) throw new Error(`未找到路径所属网格: ${path.mesh}`);

  const baseline = opts?.dragBaseline;
  const refPose = baseline?.refPose ?? opts?.referencePose ?? project.restPose;
  const refScene = evaluateProject(project, refPose, { skipGlues: true, bypassCache: true });
  const restWorld = baseline ? baseline.restWorld : (refScene.meshes[mesh.id]?.positions ?? []);
  const origCtrl = baseline ? baseline.origCtrl : evaluateDeformPathWorld(project, path, refPose);
  const SAMPLES = 64;
  const origCurve = catmullRomSample(origCtrl, SAMPLES, path.closed);
  const tgtCurve = catmullRomSample(targetWorldPoints, SAMPLES, path.closed);

  const tangentOf = (curve: readonly [number, number][], i: number): [number, number] => {
    const last = curve.length - 1;
    const prev = path.closed ? curve[(i - 1 + curve.length) % curve.length]! : curve[Math.max(0, i - 1)]!;
    const next = path.closed ? curve[(i + 1) % curve.length]! : curve[Math.min(last, i + 1)]!;
    const dx = next[0] - prev[0];
    const dy = next[1] - prev[1];
    const len = Math.hypot(dx, dy) || 1;
    return [dx / len, dy / len];
  };

  const width = Math.max(8, opts?.falloffWidth ?? path.width);
  const hardness = clamp(path.hardness / 100, 0, 1);
  const innerR = width * hardness;
  const vCount = Math.floor(restWorld.length / 2);
  const newWorld = restWorld.slice();
  const shouldPinRoot = opts?.pinRoot ?? !path.closed;
  let affected = 0;
  let maxShift = 0;

  for (let v = 0; v < vCount; v++) {
    const vx = restWorld[v * 2]!;
    const vy = restWorld[v * 2 + 1]!;
    let bestI = 0;
    let bestD2 = Infinity;
    for (let i = 0; i < origCurve.length; i++) {
      const dx = vx - origCurve[i]![0];
      const dy = vy - origCurve[i]![1];
      const d2 = dx * dx + dy * dy;
      if (d2 < bestD2) {
        bestD2 = d2;
        bestI = i;
      }
    }
    const dist = Math.sqrt(bestD2);
    const wRad = dist <= innerR ? 1 : 1 - smoothstep(innerR, width, dist);
    const u = bestI / SAMPLES;
    const wPin = shouldPinRoot ? smoothstep(0, 0.2, u) : 1;
    const w = wRad * wPin;
    if (w <= 1e-4) continue;

    const op = origCurve[bestI]!;
    const tp = tgtCurve[bestI]!;
    const ot = tangentOf(origCurve, bestI);
    const tt = tangentOf(tgtCurve, bestI);
    const onx = -ot[1];
    const ony = ot[0];
    const tnx = -tt[1];
    const tny = tt[0];
    const rx = vx - op[0];
    const ry = vy - op[1];
    const localT = rx * ot[0] + ry * ot[1];
    const localN = rx * onx + ry * ony;
    const mappedX = tp[0] + localT * tt[0] + localN * tnx;
    const mappedY = tp[1] + localT * tt[1] + localN * tny;
    const nx = vx + (mappedX - vx) * w;
    const ny = vy + (mappedY - vy) * w;
    const shift = Math.hypot(nx - vx, ny - vy);
    if (shift > 0.05) affected++;
    if (shift > maxShift) maxShift = shift;
    newWorld[v * 2] = nx;
    newWorld[v * 2 + 1] = ny;
  }

  const baseLocal = baseline ? baseline.baseLocal : mesh.geometry.positions;
  const paramMap = new Map(project.parameters.map((p) => [p.id, p]));
  const baseOffsDefaults = baseline
    ? baseline.baseOffsDefaults
    : evalMeshOffsets(mesh.offsets, baseLocal.length, defaultPoseOf(project), paramMap);
  const origDeltas = baseline
    ? baseline.origDeltas
    : evalMeshOffsets(mesh.offsets, baseLocal.length, refPose, paramMap);
  const refLocal = new Array<number>(baseLocal.length).fill(0);
  const newLocal = new Array<number>(baseLocal.length).fill(0);
  for (let v = 0; v < vCount; v++) {
    if (baseline) {
      refLocal[v * 2] = baseline.refLocal[v * 2]!;
      refLocal[v * 2 + 1] = baseline.refLocal[v * 2 + 1]!;
    } else {
      const [rlx, rly] = worldToParentLocal(project, refScene, mesh.parent, restWorld[v * 2]!, restWorld[v * 2 + 1]!);
      refLocal[v * 2] = rlx;
      refLocal[v * 2 + 1] = rly;
    }
    const [nlx, nly] = worldToParentLocal(project, refScene, mesh.parent, newWorld[v * 2]!, newWorld[v * 2 + 1]!);
    newLocal[v * 2] = nlx;
    newLocal[v * 2 + 1] = nly;
  }

  if (opts?.blendShapeParam) {
    // 仅叠加相对 refLocal 的纯增量至默认姿态 baseOffsDefaults，防止 BlendShape 双倍计入 baseOffs。
    const shapeDeltas = baseOffsDefaults.map((bo, idx) => bo + (newLocal[idx]! - refLocal[idx]!));
    upsertBlendShape(project, 'mesh', mesh.id, opts.blendShapeParam, opts.blendShapeKey ?? 1, { deltas: shapeDeltas });
  } else {
    const deltas = origDeltas.map((od, idx) => od + (newLocal[idx]! - refLocal[idx]!));
    if (!mesh.offsets) {
      mesh.offsets = { axes: [], cells: [{ coordinate: [], form: { deltas: new Array<number>(baseLocal.length).fill(0) } }] };
    }
    const cell = ensureGridCell<MeshOffsets>(
      project,
      mesh.offsets,
      opts?.targetParams ?? {},
      (f) => ({ deltas: [...f.deltas] }),
      { deltas: new Array<number>(baseLocal.length).fill(0) },
      `ArtMesh ${mesh.id}`,
    );
    cell.form.deltas = deltas;
  }

  const check = evalFlipAndStretch(restWorld, newWorld, mesh.geometry.indices);
  return { ...check, affectedVertices: affected, maxWorldShiftPx: Math.round(maxShift * 100) / 100 };
}

/**
 * 通用世界点集曲率变形（支持发根固定、中段弧弯、末梢反向回弹、卷曲舒展与底部平行）。
 */
export function deformWorldPointsAlongSpine(
  restWorld: readonly number[],
  spec: SpineBendSpec,
): { deformed: number[]; maxShift: number; affected: number } {
  const axisDeg = spec.axisAngleDeg ?? inferSuspensionAxisDeg(restWorld);
  const rad = (axisDeg * Math.PI) / 180;
  // 轴向单位向量 (ax, ay)（默认 0°=(0,1) 向下），法向 (nx, ny)（右向）。
  const ax = Math.sin(rad);
  const ay = Math.cos(rad);
  const nx = Math.cos(rad);
  const ny = -Math.sin(rad);

  const count = Math.floor(restWorld.length / 2);
  let minS = Infinity;
  let maxS = -Infinity;
  let sumT = 0;
  for (let i = 0; i < count; i++) {
    const x = restWorld[i * 2]!;
    const y = restWorld[i * 2 + 1]!;
    const s = x * ax + y * ay;
    const t = x * nx + y * ny;
    if (s < minS) minS = s;
    if (s > maxS) maxS = s;
    sumT += t;
  }
  const length = Math.max(1, maxS - minS);
  const meanT = count > 0 ? sumT / count : 0;
  const rootFrac = clamp(spec.rootFraction ?? 0, 0, 0.85);
  const softness = clamp(spec.softness ?? 0.35, 0, 1);
  const parallel = clamp(spec.parallel ?? 0.7, 0, 1);
  const midArc = spec.midArcPx ?? 0;
  const tipShift = spec.tipShiftPx ?? 0;
  const counterBend = spec.tipCounterBendPx ?? 0;
  const curlUnroll = spec.curlUnroll ?? 0;
  const pinRoot = spec.pinRoot !== false;
  const preserveLength = spec.preserveLength !== false;

  const evalOffset = (u: number): [number, number] => {
    const eff = u <= rootFrac ? 0 : (u - rootFrac) / Math.max(1e-4, 1 - rootFrac);
    const pow = 1.2 + softness * 1.6;
    const tipProfile = Math.pow(eff, pow);
    const arcProfile = Math.sin(eff * Math.PI) * (pinRoot ? smoothstep(0, 0.18, eff) : 1);
    const sWhip = Math.sin(eff * Math.PI * 2) * eff;
    const lat = tipShift * tipProfile + midArc * arcProfile + counterBend * sWhip;
    // 卷曲舒展：沿主轴微伸展 + 中下段外摆。
    const stretchAlong = curlUnroll * length * 0.12 * eff * eff;
    const arcLift = preserveLength ? -(lat * lat) / (2.2 * length) : 0;
    return [lat, stretchAlong + arcLift];
  };

  const deformed = new Array<number>(restWorld.length);
  let maxShift = 0;
  let affected = 0;
  const du = 0.02;
  for (let i = 0; i < count; i++) {
    const x = restWorld[i * 2]!;
    const y = restWorld[i * 2 + 1]!;
    const s = x * ax + y * ay;
    const t = x * nx + y * ny;
    const u = clamp((s - minS) / length, 0, 1);
    const [lat, along] = evalOffset(u);
    // 估计算子局部斜率 dLat/dS，平行度=1 时不旋转横截面以模拟多束独立并排摆动。
    const [latP] = evalOffset(Math.min(1, u + du));
    const [latM] = evalOffset(Math.max(0, u - du));
    const slope = (latP - latM) / (Math.max(1e-4, Math.min(1, u + du) - Math.max(0, u - du)) * length);
    const rotAngle = Math.atan(slope) * (1 - parallel);
    const radial = t - meanT;
    const secAlong = -radial * Math.sin(rotAngle);
    const secLat = radial * (Math.cos(rotAngle) - 1);
    const effRoot = pinRoot ? smoothstep(0, 0.12, u) : 1;
    const dLat = (lat + secLat) * effRoot;
    const dAlong = (along + secAlong) * effRoot;
    const dx = dLat * nx + dAlong * ax;
    const dy = dLat * ny + dAlong * ay;
    deformed[i * 2] = x + dx;
    deformed[i * 2 + 1] = y + dy;
    const sh = Math.hypot(dx, dy);
    if (sh > 0.05) affected++;
    if (sh > maxShift) maxShift = sh;
  }
  return { deformed, maxShift, affected };
}

/** 在世界空间对 WarpDeformer 施加束内弧形弯曲、S 弯回弹、卷曲舒展与底部平行形变。 */
export function bendWarpAlongSpine(
  project: Live2dProject,
  warpId: string,
  spec: SpineBendSpec,
): CurvatureDiagnostics {
  const warp = project.deformers.find((d): d is WarpDeformer => d.id === warpId && d.kind === 'warp');
  if (!warp) throw new Error(`未找到 WarpDeformer: ${warpId}`);
  const rest = evaluateProject(project, project.restPose, { skipGlues: true, bypassCache: true });
  const restWorld = rest.deformers[warpId]?.worldLattice;
  if (!restWorld || restWorld.length < 8) throw new Error(`Warp ${warpId} 缺少有效世界晶格`);
  const { deformed, maxShift, affected } = deformWorldPointsAlongSpine(restWorld, spec);

  const localPts = new Array<number>(deformed.length);
  for (let i = 0; i + 1 < deformed.length; i += 2) {
    const [lx, ly] = worldToParentLocal(project, rest, warp.parent, deformed[i]!, deformed[i + 1]!);
    localPts[i] = lx;
    localPts[i + 1] = ly;
  }
  if (spec.blendShapeParam) {
    upsertBlendShape(project, 'warp', warpId, spec.blendShapeParam, spec.blendShapeKey ?? 1, { points: localPts });
  } else {
    if (!warp.lattice) {
      warp.lattice = { axes: [], cells: [{ coordinate: [], form: { points: [...localPts] } }] };
    }
    const cell = ensureGridCell<LatticePoints>(
      project,
      warp.lattice,
      spec.targetParams ?? {},
      (f) => ({ points: [...f.points] }),
      { points: [...localPts] },
      `Warp ${warpId}`,
    );
    cell.form.points = localPts;
  }

  // 采样晶格四边形构造诊断三角网检测是否出现反折。
  const tris: number[] = [];
  const stride = warp.columns + 1;
  for (let r = 0; r < warp.rows; r++) {
    for (let c = 0; c < warp.columns; c++) {
      const a = r * stride + c;
      const b = a + 1;
      const d = a + stride;
      const e = d + 1;
      tris.push(a, b, d, b, e, d);
    }
  }
  const check = evalFlipAndStretch(restWorld, deformed, tris);
  return { ...check, affectedVertices: affected, maxWorldShiftPx: Math.round(maxShift * 100) / 100 };
}

export type { ArtMesh, DeformPath, RotationDeformer, WarpDeformer };
