/**
 * 世界坐标优先的嵌套 Live2D 绑定构建器（纯 TS，浏览器/服务端通用）。
 *
 * 画师与 AI 建模脚本只需在画布像素世界空间传入矩形、枢轴与位移，
 * 内部通过 `worldToParentLocal` 精确反解到任意多层 Rotation/Warp 父局部坐标系，
 * 消除手算 `[0,1]^2` 归一化坐标和旋转偏移导致的静止态错位。
 */

import { evaluateProject, parentLocalToWorld, worldToParentLocal } from './eval';
import { evalLatticeGrid, evalPivotGrid } from './evalState';
import type {
  ArtMesh,
  KeyAxis,
  KeyCell,
  LatticePoints,
  Live2dProject,
  MeshGeometry,
  MeshOffsets,
  Parameter,
  Pivot,
  RotationDeformer,
  WarpDeformer,
} from './model';
import { RGB_BLACK, RGB_WHITE } from './model';
import type { Rect2D } from './rigKit';

function enumerateCoords(axes: readonly KeyAxis[]): number[][] {
  if (axes.length === 0) return [[]];
  const out: number[][] = [];
  const cur = new Array<number>(axes.length).fill(0);
  const walk = (depth: number) => {
    if (depth === axes.length) {
      out.push([...cur]);
      return;
    }
    const len = axes[depth]!.keys.length;
    for (let i = 0; i < len; i++) {
      cur[depth] = i;
      walk(depth + 1);
    }
  };
  walk(0);
  return out;
}

export class WorldRigBuilder {
  constructor(readonly project: Live2dProject) {}

  private restScene() {
    return evaluateProject(this.project, this.project.restPose, { skipGlues: true, bypassCache: true });
  }

  private toLocal(parentId: string | null, wx: number, wy: number): [number, number] {
    if (!parentId) return [wx, wy];
    const scene = this.restScene();
    return worldToParentLocal(this.project, scene, parentId, wx, wy);
  }

  /** 在画布世界坐标 (pivotX, pivotY) 处创建旋转变形器并自动转换到父局部坐标。 */
  addRotationFromWorld(
    id: string,
    name: string,
    pivotX: number,
    pivotY: number,
    parent: string | null = null,
    part: string | null = null,
    opts: {
      baseAngle?: number;
      axes?: readonly KeyAxis[];
      evaluate?: (params: Record<string, number>) => { dx?: number; dy?: number; angle?: number; scale?: number };
    } = {},
  ): RotationDeformer {
    const [lx, ly] = this.toLocal(parent, pivotX, pivotY);
    const axes = opts.axes ?? [];
    const cells: KeyCell<Pivot>[] = opts.evaluate
      ? enumerateCoords(axes).map((coord) => {
          const pVals: Record<string, number> = {};
          for (let a = 0; a < axes.length; a++) pVals[axes[a]!.parameter] = axes[a]!.keys[coord[a]!]!;
          const res = opts.evaluate!(pVals);
          const [tx, ty] = this.toLocal(parent, pivotX + (res.dx ?? 0), pivotY + (res.dy ?? 0));
          return {
            coordinate: coord,
            form: { x: tx, y: ty, angle: res.angle ?? 0, scale: res.scale ?? 1 },
          };
        })
      : [{ coordinate: [], form: { x: lx, y: ly, angle: 0, scale: 1 } }];

    const rot: RotationDeformer = {
      kind: 'rotation',
      id,
      name,
      parent,
      part,
      baseAngle: opts.baseAngle ?? 0,
      pivot: { axes: axes.map((a) => ({ parameter: a.parameter, keys: [...a.keys] })), cells },
      flipX: false,
      flipY: false,
      channels: {},
      opacity: 1,
      multiply: { ...RGB_WHITE },
      screen: { ...RGB_BLACK },
      selectable: true,
      visible: true,
      enabled: true,
      shapes: [],
    };
    this.project.deformers.push(rot);
    return rot;
  }

  /**
   * 纯铰链旋转变形器构建器：强制锁死枢轴平移（禁止 dx/dy）并钳制最大转角，
   * 从绑定原语层根治肘/腕/指/颈/发饰关节脱臼。
   */
  addHingeRotationFromWorld(
    id: string,
    name: string,
    pivotX: number,
    pivotY: number,
    parent: string | null = null,
    part: string | null = null,
    opts: {
      baseAngle?: number;
      maxAngle?: number;
      axes?: readonly KeyAxis[];
      evaluate?: (params: Record<string, number>) => { angle?: number; scale?: number };
    } = {},
  ): RotationDeformer {
    const maxAngle = Math.max(0, Math.abs(opts.maxAngle ?? 25));
    return this.addRotationFromWorld(id, name, pivotX, pivotY, parent, part, {
      baseAngle: opts.baseAngle,
      axes: opts.axes,
      evaluate: opts.evaluate
        ? (params) => {
            const res = opts.evaluate!(params);
            const rawAngle = res.angle ?? 0;
            const angle = Math.max(-maxAngle, Math.min(maxAngle, rawAngle));
            return { angle, scale: res.scale ?? 1 };
          }
        : undefined,
    });
  }

  /** 在画布世界坐标矩形上创建弯曲变形器，并按世界位移函数生成关键形。 */
  addWarpFromWorldRect(
    id: string,
    name: string,
    worldRect: Rect2D,
    rows: number,
    cols: number,
    parent: string | null = null,
    part: string | null = null,
    opts: {
      axes?: readonly KeyAxis[];
      evaluate?: (u: number, v: number, wx: number, wy: number, params: Record<string, number>) => [number, number];
    } = {},
  ): WarpDeformer {
    const r = Math.max(1, Math.round(rows));
    const c = Math.max(1, Math.round(cols));
    const scene = parent ? this.restScene() : null;
    const mapPt = (wx: number, wy: number): [number, number] =>
      parent && scene ? worldToParentLocal(this.project, scene, parent, wx, wy) : [wx, wy];

    const axes = opts.axes ?? [];
    const cells: KeyCell<LatticePoints>[] = enumerateCoords(axes).map((coord) => {
      const pVals: Record<string, number> = {};
      for (let a = 0; a < axes.length; a++) pVals[axes[a]!.parameter] = axes[a]!.keys[coord[a]!]!;
      const points: number[] = [];
      for (let row = 0; row <= r; row++) {
        const v = row / r;
        const wy = worldRect.y + v * worldRect.height;
        for (let col = 0; col <= c; col++) {
          const u = col / c;
          const wx = worldRect.x + u * worldRect.width;
          const [dx, dy] = opts.evaluate ? opts.evaluate(u, v, wx, wy, pVals) : [0, 0];
          const [lx, ly] = mapPt(wx + dx, wy + dy);
          points.push(lx, ly);
        }
      }
      return { coordinate: coord, form: { points } };
    });

    const warp: WarpDeformer = {
      kind: 'warp',
      id,
      name,
      parent,
      part,
      rows: r,
      columns: c,
      bilinear: false,
      lattice: { axes: axes.map((a) => ({ parameter: a.parameter, keys: [...a.keys] })), cells },
      channels: {},
      opacity: 1,
      multiply: { ...RGB_WHITE },
      screen: { ...RGB_BLACK },
      selectable: true,
      visible: true,
      enabled: true,
      shapes: [],
    };
    this.project.deformers.push(warp);
    return warp;
  }

  /** 将世界空间生成的 MeshGeometry 精确挂载至任意嵌套父 Deformer 并保留零 Rest 误差。 */
  attachMeshFromWorld(mesh: ArtMesh, parentId: string | null, worldGeometry: MeshGeometry): void {
    const scene = parentId ? this.restScene() : null;
    const localPos = new Array<number>(worldGeometry.positions.length);
    for (let i = 0; i + 1 < worldGeometry.positions.length; i += 2) {
      const wx = worldGeometry.positions[i]!;
      const wy = worldGeometry.positions[i + 1]!;
      const [lx, ly] = parentId && scene ? worldToParentLocal(this.project, scene, parentId, wx, wy) : [wx, wy];
      localPos[i] = lx;
      localPos[i + 1] = ly;
    }
    mesh.parent = parentId;
    mesh.geometry = {
      positions: localPos,
      uvs: [...worldGeometry.uvs],
      indices: [...worldGeometry.indices],
    };
    mesh.offsets = null;
  }

  /** 基于画布世界像素位移函数为已挂载网格写入精确的父局部顶点偏移关键形。 */
  addWorldDeltaKeyforms(
    mesh: ArtMesh,
    axes: readonly KeyAxis[],
    evaluator: (wx: number, wy: number, u: number, v: number, idx: number, params: Record<string, number>) => [number, number],
  ): void {
    if (!mesh.geometry) throw new Error(`网格 "${mesh.id}" 缺少 geometry`);
    const scene = this.restScene();
    const worldPos = scene.meshes[mesh.id]?.positions ?? mesh.geometry.positions;
    const localBase = mesh.geometry.positions;
    const uvs = mesh.geometry.uvs;
    const vCount = Math.floor(localBase.length / 2);

    const cells: KeyCell<MeshOffsets>[] = enumerateCoords(axes).map((coord) => {
      const pVals: Record<string, number> = {};
      for (let a = 0; a < axes.length; a++) pVals[axes[a]!.parameter] = axes[a]!.keys[coord[a]!]!;
      const deltas = new Array<number>(localBase.length);
      for (let i = 0; i < vCount; i++) {
        const wx = worldPos[i * 2]!;
        const wy = worldPos[i * 2 + 1]!;
        const [wdx, wdy] = evaluator(wx, wy, uvs[i * 2] ?? 0, uvs[i * 2 + 1] ?? 0, i, pVals);
        if (mesh.parent) {
          const [lx, ly] = worldToParentLocal(this.project, scene, mesh.parent, wx + wdx, wy + wdy);
          deltas[i * 2] = lx - localBase[i * 2]!;
          deltas[i * 2 + 1] = ly - localBase[i * 2 + 1]!;
        } else {
          deltas[i * 2] = wdx;
          deltas[i * 2 + 1] = wdy;
        }
      }
      return { coordinate: coord, form: { deltas } };
    });
    mesh.offsets = { axes: axes.map((a) => ({ parameter: a.parameter, keys: [...a.keys] })), cells };
  }
}

function assertNoDeformerCycle(project: Live2dProject, deformerId: string, newParentId: string | null): void {
  if (!newParentId) return;
  const byId = new Map(project.deformers.map((d) => [d.id, d]));
  let cur: string | null = newParentId;
  const seen = new Set<string>();
  while (cur) {
    if (cur === deformerId) {
      throw new Error(`重挂父级失败：变形器 "${deformerId}" 挂载到 "${newParentId}" 会形成环`);
    }
    if (seen.has(cur)) break;
    seen.add(cur);
    cur = byId.get(cur)?.parent ?? null;
  }
}

function getParentAngleAndScale(
  project: Live2dProject,
  rest: ReturnType<typeof evaluateProject>,
  parentId: string | null,
  lx: number,
  ly: number,
): { angle: number; scale: number } {
  if (!parentId) return { angle: 0, scale: 1 };
  const d = rest.deformers[parentId];
  if (!d) throw new Error(`找不到父变形器: "${parentId}"`);
  if (d.kind === 'rotation') {
    const flipHalf = d.reflectY ? 180 : 0;
    const negHalf = d.scale < 0 ? 180 : 0;
    return { angle: d.angle + flipHalf + negHalf, scale: d.scale };
  }
  const origin = parentLocalToWorld(project, rest, parentId, lx, ly);
  const above = parentLocalToWorld(project, rest, parentId, lx, ly - 0.1);
  const turn = (Math.atan2(above[1] - origin[1], above[0] - origin[0]) * 180) / Math.PI + 90;
  return { angle: turn, scale: d.scale };
}

/**
 * 无损迁移变形器到新父级坐标系：保持全部静止态及关键形世界空间位置/朝向/缩放不变。
 */
export function reparentDeformerPreserveWorld(
  project: Live2dProject,
  deformerId: string,
  newParentId: string | null,
): void {
  const def = project.deformers.find((d) => d.id === deformerId);
  if (!def) throw new Error(`找不到变形器: "${deformerId}"`);
  if (def.parent === newParentId) return;
  assertNoDeformerCycle(project, deformerId, newParentId);

  const rest = evaluateProject(project, project.restPose, { skipGlues: true, bypassCache: true });
  const oldParentId = def.parent;

  if (def.kind === 'warp') {
    const mapPoints = (pts: number[]) => {
      for (let i = 0; i + 1 < pts.length; i += 2) {
        const [wx, wy] = parentLocalToWorld(project, rest, oldParentId, pts[i]!, pts[i + 1]!);
        const [nlx, nly] = worldToParentLocal(project, rest, newParentId, wx, wy);
        pts[i] = nlx;
        pts[i + 1] = nly;
      }
    };
    for (const cell of def.lattice?.cells ?? []) mapPoints(cell.form.points);
    for (const cell of def.bezierPoints?.cells ?? []) mapPoints(cell.form.points);
    for (const binding of def.shapes) {
      for (const shape of binding.shapes) {
        if (shape) mapPoints(shape.points);
      }
    }
  } else {
    const mapPivot = (p: { x: number; y: number; angle: number; scale: number }) => {
      const [wx, wy] = parentLocalToWorld(project, rest, oldParentId, p.x, p.y);
      const [nlx, nly] = worldToParentLocal(project, rest, newParentId, wx, wy);
      const oldPS = getParentAngleAndScale(project, rest, oldParentId, p.x, p.y);
      const newPS = getParentAngleAndScale(project, rest, newParentId, nlx, nly);
      p.x = nlx;
      p.y = nly;
      p.angle = p.angle + oldPS.angle - newPS.angle;
      p.scale = Math.abs(newPS.scale) > 1e-12 ? (p.scale * oldPS.scale) / newPS.scale : p.scale;
    };
    for (const cell of def.pivot?.cells ?? []) mapPivot(cell.form);
    for (const binding of def.shapes) {
      for (const shape of binding.shapes) {
        if (shape) mapPivot(shape);
      }
    }
  }

  def.parent = newParentId;
}

/**
 * 无损迁移 ArtMesh 到新父级坐标系：同步换算基础顶点、offsets 与 BlendShape 偏移，保持零 Rest 漂移。
 */
export function reparentMeshPreserveWorld(
  project: Live2dProject,
  meshId: string,
  newParentId: string | null,
): void {
  const mesh = project.meshes.find((m) => m.id === meshId);
  if (!mesh) throw new Error(`找不到网格: "${meshId}"`);
  if (mesh.parent === newParentId) return;

  const rest = evaluateProject(project, project.restPose, { skipGlues: true, bypassCache: true });
  const oldParentId = mesh.parent;
  if (mesh.geometry && mesh.geometry.positions.length > 0) {
    const oldBase = mesh.geometry.positions.slice();
    const newBase = new Array<number>(oldBase.length);
    for (let i = 0; i + 1 < oldBase.length; i += 2) {
      const [wx, wy] = parentLocalToWorld(project, rest, oldParentId, oldBase[i]!, oldBase[i + 1]!);
      const [nlx, nly] = worldToParentLocal(project, rest, newParentId, wx, wy);
      newBase[i] = nlx;
      newBase[i + 1] = nly;
    }
    const mapDeltas = (deltas: number[]) => {
      const n = Math.min(oldBase.length, deltas.length);
      for (let i = 0; i + 1 < n; i += 2) {
        const [wx, wy] = parentLocalToWorld(project, rest, oldParentId, oldBase[i]! + deltas[i]!, oldBase[i + 1]! + deltas[i + 1]!);
        const [nlx, nly] = worldToParentLocal(project, rest, newParentId, wx, wy);
        deltas[i] = nlx - newBase[i]!;
        deltas[i + 1] = nly - newBase[i + 1]!;
      }
    };
    for (const cell of mesh.offsets?.cells ?? []) mapDeltas(cell.form.deltas);
    for (const binding of mesh.shapes) {
      for (const shape of binding.shapes) {
        if (shape) mapDeltas(shape.deltas);
      }
    }
    mesh.geometry.positions = newBase;
  }
  mesh.parent = newParentId;
}

export interface DeformerMotionSanitizeRule {
  /** Rotation：强制将全部关键形枢轴锁回 Rest 位置，杜绝铰链平移脱臼。 */
  zeroTranslation?: boolean;
  /** Rotation：相对 Rest 枢轴的平移缩放倍率。 */
  translationScale?: number;
  /** Rotation：相对 Rest 角度的缩放倍率。 */
  angleScale?: number;
  /** Rotation：相对 Rest 角度的最大允许偏转（度）。 */
  maxAngle?: number;
  /** Warp：相对 Rest 晶格的均匀形变衰减倍率。 */
  deltaScale?: number;
  /** Warp：相对 Rest 晶格的 X 向形变衰减倍率（优先于 deltaScale）。 */
  deltaScaleX?: number;
  /** Warp：相对 Rest 晶格的 Y 向形变衰减倍率（优先于 deltaScale）。 */
  deltaScaleY?: number;
}

/** 按规则就地收敛指定变形器的平移/转角/晶格行程，保持 Rest 静止姿态完全不动。 */
export function sanitizeDeformerMotion(
  project: Live2dProject,
  rules: Record<string, DeformerMotionSanitizeRule>,
): string[] {
  const paramMap = new Map<string, Parameter>(project.parameters.map((p) => [p.id, p]));
  const restValues: Record<string, number> = {};
  for (const p of project.parameters) restValues[p.id] = p.default;
  Object.assign(restValues, project.restPose);

  const touched: string[] = [];
  for (const def of project.deformers) {
    const rule = rules[def.id];
    if (!rule) continue;
    if (def.kind === 'rotation') {
      const restP = evalPivotGrid(def.pivot, restValues, paramMap);
      const fixPivot = (p: Pivot) => {
        if (rule.zeroTranslation) {
          p.x = restP.x;
          p.y = restP.y;
        } else if (rule.translationScale !== undefined) {
          p.x = restP.x + (p.x - restP.x) * rule.translationScale;
          p.y = restP.y + (p.y - restP.y) * rule.translationScale;
        }
        let da = p.angle - restP.angle;
        if (rule.angleScale !== undefined) da *= rule.angleScale;
        if (rule.maxAngle !== undefined) {
          const cap = Math.max(0, Math.abs(rule.maxAngle));
          da = Math.max(-cap, Math.min(cap, da));
        }
        p.angle = restP.angle + da;
      };
      for (const cell of def.pivot?.cells ?? []) fixPivot(cell.form);
      for (const binding of def.shapes) {
        for (const shape of binding.shapes) {
          if (shape) fixPivot(shape);
        }
      }
      touched.push(def.id);
    } else {
      const len = (def.rows + 1) * (def.columns + 1) * 2;
      const restPts = evalLatticeGrid(def.lattice, len, restValues, paramMap);
      const sx = rule.deltaScaleX ?? rule.deltaScale ?? 1;
      const sy = rule.deltaScaleY ?? rule.deltaScale ?? 1;
      const fixPts = (pts: number[]) => {
        const n = Math.min(len, pts.length);
        for (let i = 0; i + 1 < n; i += 2) {
          pts[i] = restPts[i]! + (pts[i]! - restPts[i]!) * sx;
          pts[i + 1] = restPts[i + 1]! + (pts[i + 1]! - restPts[i + 1]!) * sy;
        }
      };
      for (const cell of def.lattice?.cells ?? []) fixPts(cell.form.points);
      for (const cell of def.bezierPoints?.cells ?? []) fixPts(cell.form.points);
      for (const binding of def.shapes) {
        for (const shape of binding.shapes) {
          if (shape) fixPts(shape.points);
        }
      }
      touched.push(def.id);
    }
  }
  return touched;
}
