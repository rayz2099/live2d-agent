/**
 * 图集感知的原地无损重布点引擎（支持 90° 旋转槽位、邻图隔离与关键形重心迁移）。
 *
 * 解决旧版 `l2d_mesh_ops(generate)` 误把整张 4K 图集页当作单图且直接清空 `offsets` 的缺陷：
 * 1. 由旧网格 Rest 姿态拟合加权最小二乘仿射矩阵 `(tx, ty) -> (wx, wy)`（兼容旋转/镜像/缩放 UV）。
 * 2. 光栅化旧三角形 + 1px 膨胀构成归属掩码，彻底屏蔽图集上仅隔数像素的相邻素材。
 * 3. 覆盖检测若触及邻图不透明像素，自动收敛 outerMargin 避免串图渗边。
 * 4. 在父变形器局部空间下将旧 `offsets` 与 `shapes` 关键形重心插值迁移到新顶点，并重新配对 Glue。
 */

import { evaluateProject, worldToParentLocal, type EvaluatedScene } from './eval';
import {
  analyzeMeshQuality,
  generateMeshFromAlpha,
  inferMeshPresetByName,
  type MeshGenOptions,
  type MeshPreset,
  type MeshQualityMetrics,
} from './meshGen';
import type { ArtMesh, Live2dProject } from './model';
import { migrateVertexGroupsAfterRemesh } from './weightMap';

export interface MeshTextureCrop {
  rgba: Uint8Array | Uint8ClampedArray;
  cropX: number;
  cropY: number;
  cropW: number;
  cropH: number;
  texW: number;
  texH: number;
}

export interface MeshCropReader {
  getTextureSize(mesh: ArtMesh): [number, number] | null;
  readCrop(mesh: ArtMesh, cropX: number, cropY: number, cropW: number, cropH: number): MeshTextureCrop | null;
}

export interface RemeshMeshResult {
  meshId: string;
  meshName: string;
  preset: MeshPreset;
  before: MeshQualityMetrics;
  after: MeshQualityMetrics;
  keyformsTransferred: number;
  marginUsed: number;
}

export interface BatchRemeshResult {
  results: RemeshMeshResult[];
  skipped: Array<{ meshId: string; reason: string }>;
  summary: {
    remeshed: number;
    skipped: number;
    beforeTotalTriangles: number;
    afterTotalTriangles: number;
    beforeAvgAxisPct: number;
    afterAvgAxisPct: number;
    beforeAvgMinAngleDeg: number;
    afterAvgMinAngleDeg: number;
  };
}

interface Affine2D {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
}

/** 求解 3×3 对称正定方程组 M·x = rhs（高斯消元，列主元）。 */
function solve3x3(m: number[][], rhs: number[]): [number, number, number] | null {
  const aug = m.map((row, i) => [...row, rhs[i]!]);
  for (let col = 0; col < 3; col++) {
    let pivotRow = col;
    let best = Math.abs(aug[col]![col]!);
    for (let r = col + 1; r < 3; r++) {
      const val = Math.abs(aug[r]![col]!);
      if (val > best) {
        best = val;
        pivotRow = r;
      }
    }
    if (best < 1e-12) return null;
    if (pivotRow !== col) {
      const tmp = aug[col]!;
      aug[col] = aug[pivotRow]!;
      aug[pivotRow] = tmp;
    }
    const piv = aug[col]![col]!;
    for (let j = col; j < 4; j++) aug[col]![j] = aug[col]![j]! / piv;
    for (let r = 0; r < 3; r++) {
      if (r === col) continue;
      const factor = aug[r]![col]!;
      for (let j = col; j < 4; j++) aug[r]![j] = aug[r]![j]! - factor * aug[col]![j]!;
    }
  }
  return [aug[0]![3]!, aug[1]![3]!, aug[2]![3]!];
}

/** 对 Rest 姿态下全部有效三角形做面积加权最小二乘拟合：(tx, ty) -> (wx, wy)。 */
export function fitUvToWorldAffine(
  worldPositions: readonly number[],
  uvs: readonly number[],
  indices: readonly number[],
  texW: number,
  texH: number,
): Affine2D | null {
  const ata = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  const atbx = [0, 0, 0];
  const atby = [0, 0, 0];

  const accumulate = (tx: number, ty: number, wx: number, wy: number, w: number) => {
    const v = [tx, ty, 1];
    for (let r = 0; r < 3; r++) {
      atbx[r] = atbx[r]! + w * v[r]! * wx;
      atby[r] = atby[r]! + w * v[r]! * wy;
      for (let c = 0; c < 3; c++) ata[r]![c] = ata[r]![c]! + w * v[r]! * v[c]!;
    }
  };

  let usedWeight = 0;
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const a = indices[i]!;
    const b = indices[i + 1]!;
    const c = indices[i + 2]!;
    const txa = uvs[a * 2]! * texW;
    const tya = uvs[a * 2 + 1]! * texH;
    const txb = uvs[b * 2]! * texW;
    const tyb = uvs[b * 2 + 1]! * texH;
    const txc = uvs[c * 2]! * texW;
    const tyc = uvs[c * 2 + 1]! * texH;
    const area = Math.abs((txb - txa) * (tyc - tya) - (txc - txa) * (tyb - tya));
    const w = Math.max(1e-3, area);
    usedWeight += w;
    accumulate(txa, tya, worldPositions[a * 2]!, worldPositions[a * 2 + 1]!, w);
    accumulate(txb, tyb, worldPositions[b * 2]!, worldPositions[b * 2 + 1]!, w);
    accumulate(txc, tyc, worldPositions[c * 2]!, worldPositions[c * 2 + 1]!, w);
  }
  if (usedWeight <= 0) return null;

  const rx = solve3x3(ata, atbx);
  const ry = solve3x3(ata, atby);
  if (!rx || !ry) return null;
  return { a: rx[0], b: rx[1], c: rx[2], d: ry[0], e: ry[1], f: ry[2] };
}

function applyAffine(m: Affine2D, tx: number, ty: number): [number, number] {
  return [m.a * tx + m.b * ty + m.c, m.d * tx + m.e * ty + m.f];
}

/** 在裁剪局部坐标下光栅化旧 UV 三角形并膨胀 1px，避免误吃紧邻图集槽位。 */
export function buildAtlasOwnershipMask(
  uvs: readonly number[],
  indices: readonly number[],
  texW: number,
  texH: number,
  cropX: number,
  cropY: number,
  cropW: number,
  cropH: number,
): Uint8Array {
  const base = new Uint8Array(cropW * cropH);
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const a = indices[i]!;
    const b = indices[i + 1]!;
    const c = indices[i + 2]!;
    const ax = uvs[a * 2]! * texW - cropX;
    const ay = uvs[a * 2 + 1]! * texH - cropY;
    const bx = uvs[b * 2]! * texW - cropX;
    const by = uvs[b * 2 + 1]! * texH - cropY;
    const cx = uvs[c * 2]! * texW - cropX;
    const cy = uvs[c * 2 + 1]! * texH - cropY;
    const denom = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
    if (Math.abs(denom) < 1e-8) continue;
    const x0 = Math.max(0, Math.floor(Math.min(ax, bx, cx)));
    const x1 = Math.min(cropW - 1, Math.ceil(Math.max(ax, bx, cx)));
    const y0 = Math.max(0, Math.floor(Math.min(ay, by, cy)));
    const y1 = Math.min(cropH - 1, Math.ceil(Math.max(ay, by, cy)));
    for (let y = y0; y <= y1; y++) {
      const py = y + 0.5;
      for (let x = x0; x <= x1; x++) {
        const px = x + 0.5;
        const u = ((by - cy) * (px - cx) + (cx - bx) * (py - cy)) / denom;
        const v = ((cy - ay) * (px - cx) + (ax - cx) * (py - cy)) / denom;
        const w = 1 - u - v;
        if (u >= -1e-4 && v >= -1e-4 && w >= -1e-4) base[y * cropW + x] = 1;
      }
    }
  }
  // 8 邻域膨胀 1px，保住旧网格外沿的抗锯齿半透明边缘像素。
  const dilated = new Uint8Array(cropW * cropH);
  for (let y = 0; y < cropH; y++) {
    for (let x = 0; x < cropW; x++) {
      if (!base[y * cropW + x]) continue;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= cropH) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= cropW) continue;
          dilated[ny * cropW + nx] = 1;
        }
      }
    }
  }
  return dilated;
}

function hasNeighborBleed(
  positions: readonly number[],
  indices: readonly number[],
  origRgba: Uint8Array | Uint8ClampedArray,
  ownedMask: Uint8Array,
  cropW: number,
  cropH: number,
  threshold: number,
): boolean {
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const a = indices[i]!;
    const b = indices[i + 1]!;
    const c = indices[i + 2]!;
    const ax = positions[a * 2]!;
    const ay = positions[a * 2 + 1]!;
    const bx = positions[b * 2]!;
    const by = positions[b * 2 + 1]!;
    const cx = positions[c * 2]!;
    const cy = positions[c * 2 + 1]!;
    const denom = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
    if (Math.abs(denom) < 1e-8) continue;
    const x0 = Math.max(0, Math.floor(Math.min(ax, bx, cx)));
    const x1 = Math.min(cropW - 1, Math.ceil(Math.max(ax, bx, cx)));
    const y0 = Math.max(0, Math.floor(Math.min(ay, by, cy)));
    const y1 = Math.min(cropH - 1, Math.ceil(Math.max(ay, by, cy)));
    for (let y = y0; y <= y1; y++) {
      const py = y + 0.5;
      for (let x = x0; x <= x1; x++) {
        const idx = y * cropW + x;
        if (ownedMask[idx] || origRgba[idx * 4 + 3]! < threshold) continue;
        const px = x + 0.5;
        const u = ((by - cy) * (px - cx) + (cx - bx) * (py - cy)) / denom;
        const v = ((cy - ay) * (px - cx) + (ax - cx) * (py - cy)) / denom;
        const w = 1 - u - v;
        if (u >= -1e-4 && v >= -1e-4 && w >= -1e-4) return true;
      }
    }
  }
  return false;
}

interface BarySample {
  a: number;
  b: number;
  c: number;
  u: number;
  v: number;
  w: number;
}

function pointToSegParam(px: number, py: number, ax: number, ay: number, bx: number, by: number): { t: number; d2: number } {
  const vx = bx - ax;
  const vy = by - ay;
  const l2 = vx * vx + vy * vy;
  const t = l2 < 1e-12 ? 0 : Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / l2));
  const qx = ax + vx * t;
  const qy = ay + vy * t;
  return { t, d2: (px - qx) ** 2 + (py - qy) ** 2 };
}

/** 计算新顶点在旧局部网格上的重心坐标（外扩点钳制到最近旧三角形边上）。 */
function computeBarySamples(
  newPos: readonly number[],
  oldPos: readonly number[],
  oldIdx: readonly number[],
): BarySample[] {
  const nNew = Math.floor(newPos.length / 2);
  const out: BarySample[] = new Array(nNew);
  for (let vi = 0; vi < nNew; vi++) {
    const px = newPos[vi * 2]!;
    const py = newPos[vi * 2 + 1]!;
    let hit: BarySample | null = null;
    let bestD2 = Infinity;
    let fallback: BarySample = { a: 0, b: 0, c: 0, u: 1, v: 0, w: 0 };

    for (let i = 0; i + 2 < oldIdx.length; i += 3) {
      const a = oldIdx[i]!;
      const b = oldIdx[i + 1]!;
      const c = oldIdx[i + 2]!;
      const ax = oldPos[a * 2]!;
      const ay = oldPos[a * 2 + 1]!;
      const bx = oldPos[b * 2]!;
      const by = oldPos[b * 2 + 1]!;
      const cx = oldPos[c * 2]!;
      const cy = oldPos[c * 2 + 1]!;
      const denom = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
      if (Math.abs(denom) > 1e-10) {
        const u = ((by - cy) * (px - cx) + (cx - bx) * (py - cy)) / denom;
        const v = ((cy - ay) * (px - cx) + (ax - cx) * (py - cy)) / denom;
        const w = 1 - u - v;
        if (u >= -1e-4 && v >= -1e-4 && w >= -1e-4) {
          hit = { a, b, c, u: Math.max(0, u), v: Math.max(0, v), w: Math.max(0, w) };
          break;
        }
      }
      const eAB = pointToSegParam(px, py, ax, ay, bx, by);
      if (eAB.d2 < bestD2) {
        bestD2 = eAB.d2;
        fallback = { a, b, c, u: 1 - eAB.t, v: eAB.t, w: 0 };
      }
      const eBC = pointToSegParam(px, py, bx, by, cx, cy);
      if (eBC.d2 < bestD2) {
        bestD2 = eBC.d2;
        fallback = { a, b, c, u: 0, v: 1 - eBC.t, w: eBC.t };
      }
      const eCA = pointToSegParam(px, py, cx, cy, ax, ay);
      if (eCA.d2 < bestD2) {
        bestD2 = eCA.d2;
        fallback = { a, b, c, u: eCA.t, v: 0, w: 1 - eCA.t };
      }
    }
    out[vi] = hit ?? fallback;
  }
  return out;
}

function interpolateDeltas(oldDeltas: readonly number[], samples: readonly BarySample[]): number[] {
  const next = new Array<number>(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]!;
    next[i * 2] =
      (oldDeltas[s.a * 2] ?? 0) * s.u + (oldDeltas[s.b * 2] ?? 0) * s.v + (oldDeltas[s.c * 2] ?? 0) * s.w;
    next[i * 2 + 1] =
      (oldDeltas[s.a * 2 + 1] ?? 0) * s.u + (oldDeltas[s.b * 2 + 1] ?? 0) * s.v + (oldDeltas[s.c * 2 + 1] ?? 0) * s.w;
  }
  return next;
}

function repairGluesForMesh(project: Live2dProject, rest: EvaluatedScene, meshId: string): void {
  const meshPos = rest.meshes[meshId]?.positions;
  if (!meshPos) return;
  const maxDistSq = 18 * 18;
  for (const glue of project.glues) {
    if (glue.meshA !== meshId && glue.meshB !== meshId) continue;
    const otherId = glue.meshA === meshId ? glue.meshB : glue.meshA;
    const otherPos = rest.meshes[otherId]?.positions;
    if (!otherPos) continue;
    const isA = glue.meshA === meshId;
    const nSelf = Math.floor(meshPos.length / 2);
    const nOther = Math.floor(otherPos.length / 2);
    const nextPairs: typeof glue.pairs = [];
    for (let i = 0; i < nSelf; i++) {
      const sx = meshPos[i * 2]!;
      const sy = meshPos[i * 2 + 1]!;
      let bestJ = -1;
      let bestD2 = maxDistSq;
      for (let j = 0; j < nOther; j++) {
        const d2 = (otherPos[j * 2]! - sx) ** 2 + (otherPos[j * 2 + 1]! - sy) ** 2;
        if (d2 <= bestD2) {
          bestD2 = d2;
          bestJ = j;
        }
      }
      if (bestJ >= 0) {
        nextPairs.push(isA ? { a: i, b: bestJ, weightA: 0.5, weightB: 0.5 } : { a: bestJ, b: i, weightA: 0.5, weightB: 0.5 });
      }
    }
    if (nextPairs.length > 0) glue.pairs = nextPairs;
  }
}

export interface RemeshOptions extends Omit<MeshGenOptions, 'offsetX' | 'offsetY' | 'uvRect'> {
  preserveKeyforms?: boolean;
  restScene?: EvaluatedScene;
}

/** 对单个带既有 UV/贴图页的 ArtMesh 执行原地无损 SDF+CDT 重布点。 */
export function remeshArtMeshInPlace(
  project: Live2dProject,
  meshId: string,
  reader: MeshCropReader,
  opts: RemeshOptions = {},
): RemeshMeshResult {
  const mesh = project.meshes.find((m) => m.id === meshId);
  if (!mesh?.geometry || mesh.geometry.indices.length < 3) {
    throw new Error(`网格 "${meshId}" 不存在或缺少有效三角几何`);
  }
  const texSize = reader.getTextureSize(mesh);
  if (!texSize || texSize[0] <= 0 || texSize[1] <= 0) {
    throw new Error(`未能解析网格 "${meshId}" 对应的贴图尺寸`);
  }
  const [texW, texH] = texSize;
  const oldGeom = mesh.geometry;
  const before = analyzeMeshQuality(oldGeom);
  const rest = opts.restScene ?? evaluateProject(project, project.restPose, { skipGlues: true, bypassCache: true });
  const worldPos = rest.meshes[meshId]?.positions;
  if (!worldPos || worldPos.length < 6) {
    throw new Error(`网格 "${meshId}" Rest 姿态求值缺失`);
  }
  const affine = fitUvToWorldAffine(worldPos, oldGeom.uvs, oldGeom.indices, texW, texH);
  if (!affine) {
    throw new Error(`无法为网格 "${meshId}" 拟合 UV→世界仿射变换`);
  }
  const uvScale = Math.max(Math.hypot(affine.a, affine.d), Math.hypot(affine.b, affine.e));
  // 极小纯色底图高倍拉伸（如 32x32 拉伸 64x 做满幅白底）在重采圆角后会放大成数度斜角，自动模式保留原几何。
  if (uvScale > 8 && (!opts.preset || opts.preset === 'auto')) {
    return {
      meshId,
      meshName: mesh.name,
      preset: 'auto',
      before,
      after: before,
      keyformsTransferred: 0,
      marginUsed: 0,
    };
  }

  let minTx = Infinity;
  let minTy = Infinity;
  let maxTx = -Infinity;
  let maxTy = -Infinity;
  for (let i = 0; i + 1 < oldGeom.uvs.length; i += 2) {
    const tx = oldGeom.uvs[i]! * texW;
    const ty = oldGeom.uvs[i + 1]! * texH;
    if (tx < minTx) minTx = tx;
    if (ty < minTy) minTy = ty;
    if (tx > maxTx) maxTx = tx;
    if (ty > maxTy) maxTy = ty;
  }
  const preset: MeshPreset = opts.preset && opts.preset !== 'auto' ? opts.preset : inferMeshPresetByName(mesh.name);
  const reqMargin = opts.outerMargin ?? opts.padding ?? (Math.hypot(maxTx - minTx, maxTy - minTy) <= 115 ? 3 : 4);
  const cropPad = Math.max(8, Math.ceil(reqMargin) + 6);
  const cropX = Math.max(0, Math.floor(minTx) - cropPad);
  const cropY = Math.max(0, Math.floor(minTy) - cropPad);
  const cropX1 = Math.min(texW, Math.ceil(maxTx) + cropPad);
  const cropY1 = Math.min(texH, Math.ceil(maxTy) + cropPad);
  const cropW = cropX1 - cropX;
  const cropH = cropY1 - cropY;
  if (cropW < 2 || cropH < 2) {
    throw new Error(`网格 "${meshId}" 的 UV 裁剪区域过小 (${cropW}x${cropH})`);
  }

  const crop = reader.readCrop(mesh, cropX, cropY, cropW, cropH);
  if (!crop) {
    throw new Error(`无法读取网格 "${meshId}" 的贴图裁剪像素`);
  }

  const threshold = Math.max(1, Math.min(255, opts.alphaThreshold ?? 12));
  const owned = buildAtlasOwnershipMask(oldGeom.uvs, oldGeom.indices, texW, texH, cropX, cropY, cropW, cropH);
  const maskedRgba = new Uint8Array(crop.rgba.length);
  maskedRgba.set(crop.rgba);
  let hasOwnedOpaque = false;
  let ownedCount = 0;
  let opaqueInOwned = 0;
  for (let i = 0; i < owned.length; i++) {
    if (!owned[i]) {
      maskedRgba[i * 4 + 3] = 0;
    } else {
      ownedCount++;
      if (maskedRgba[i * 4 + 3]! >= threshold) {
        hasOwnedOpaque = true;
        opaqueInOwned++;
      }
    }
  }
  // 满幅纯实心矩形背景（如无透明抠洞的远景底图）原规整网格无退化且更省三角形，自动模式直接保留。
  const fillRatio = ownedCount > 0 ? opaqueInOwned / ownedCount : 0;
  if (
    (!opts.preset || opts.preset === 'auto') &&
    fillRatio >= 0.96 &&
    before.vertices <= 36 &&
    before.degenerateCount === 0 &&
    before.avgMinAngleDeg >= 40
  ) {
    return {
      meshId,
      meshName: mesh.name,
      preset: 'auto',
      before,
      after: before,
      keyformsTransferred: 0,
      marginUsed: 0,
    };
  }
  // 极端低透明度高光层（如柔光/星尘）可能全部低于 12，降阈到 1 避免丢失有效图层。
  const effectiveThreshold = hasOwnedOpaque ? threshold : 1;
  if (!hasOwnedOpaque) {
    for (let i = 0; i < owned.length; i++) {
      if (owned[i] && maskedRgba[i * 4 + 3]! >= 1) {
        hasOwnedOpaque = true;
        break;
      }
    }
  }
  if (!hasOwnedOpaque) {
    throw new Error(`网格 "${meshId}" 在归属 UV 区域内不包含不透明像素`);
  }

  // 若外扩边距跨过图集间隙触碰相邻素材，自动逐级收紧直至零渗边。
  const marginCandidates = [...new Set([reqMargin, reqMargin * 0.5, 1.0, 0.5, 0.25].map((m) => Math.max(0.25, m)))];
  let chosenMargin = marginCandidates[marginCandidates.length - 1]!;
  let generated = generateMeshFromAlpha(maskedRgba, cropW, cropH, {
    ...opts,
    preset,
    alphaThreshold: effectiveThreshold,
    outerMargin: marginCandidates[marginCandidates.length - 1]!,
    clampToBounds: false,
    allowCoverageExpand: false,
  });
  for (const mCand of marginCandidates) {
    const trial = generateMeshFromAlpha(maskedRgba, cropW, cropH, {
      ...opts,
      preset,
      alphaThreshold: effectiveThreshold,
      outerMargin: mCand,
      clampToBounds: false,
      allowCoverageExpand: false,
    });
    if (!hasNeighborBleed(trial.positions, trial.indices, crop.rgba, owned, cropW, cropH, effectiveThreshold)) {
      generated = trial;
      chosenMargin = mCand;
      break;
    }
  }

  const vCount = Math.floor(generated.positions.length / 2);
  const newLocalPos: number[] = new Array(vCount * 2);
  const newUvs: number[] = new Array(vCount * 2);
  for (let i = 0; i < vCount; i++) {
    const tx = cropX + generated.positions[i * 2]!;
    const ty = cropY + generated.positions[i * 2 + 1]!;
    newUvs[i * 2] = Math.max(0, Math.min(1, tx / texW));
    newUvs[i * 2 + 1] = Math.max(0, Math.min(1, ty / texH));
    const [wx, wy] = applyAffine(affine, tx, ty);
    if (mesh.parent) {
      const [lx, ly] = worldToParentLocal(project, rest, mesh.parent, wx, wy);
      newLocalPos[i * 2] = lx;
      newLocalPos[i * 2 + 1] = ly;
    } else {
      newLocalPos[i * 2] = wx;
      newLocalPos[i * 2 + 1] = wy;
    }
  }

  let keyformsTransferred = 0;
  const hasVertexGroups = project.authoring.vertexGroups.some((g) => g.mesh === meshId);
  const needsKeyformTransfer = opts.preserveKeyforms !== false && (mesh.offsets || mesh.shapes.length > 0);
  const samples =
    needsKeyformTransfer || hasVertexGroups
      ? computeBarySamples(newLocalPos, oldGeom.positions, oldGeom.indices)
      : null;

  if (needsKeyformTransfer && samples) {
    if (mesh.offsets) {
      for (const cell of mesh.offsets.cells) {
        cell.form.deltas = interpolateDeltas(cell.form.deltas, samples);
        keyformsTransferred++;
      }
    }
    for (const binding of mesh.shapes) {
      for (const shape of binding.shapes) {
        if (!shape) continue;
        shape.deltas = interpolateDeltas(shape.deltas, samples);
        keyformsTransferred++;
      }
    }
  } else {
    mesh.offsets = null;
    mesh.shapes = [];
  }
  if (hasVertexGroups && samples) {
    migrateVertexGroupsAfterRemesh(project, meshId, samples);
  }

  mesh.geometry = { positions: newLocalPos, uvs: newUvs, indices: generated.indices };
  const after = analyzeMeshQuality(mesh.geometry);
  if (project.glues.some((g) => g.meshA === meshId || g.meshB === meshId)) {
    const updatedRest = evaluateProject(project, project.restPose, { skipGlues: true, bypassCache: true });
    repairGluesForMesh(project, updatedRest, meshId);
  }
  return { meshId, meshName: mesh.name, preset, before, after, keyformsTransferred, marginUsed: chosenMargin };
}

/** 批量原地重布点（按网格名称自动匹配预设或使用统一预设）。 */
export function remeshProjectBatch(
  project: Live2dProject,
  reader: MeshCropReader,
  opts: RemeshOptions & { meshIds?: string[] } = {},
): BatchRemeshResult {
  const targetIds = opts.meshIds && opts.meshIds.length > 0 ? opts.meshIds : project.meshes.map((m) => m.id);
  const restScene = opts.restScene ?? evaluateProject(project, project.restPose, { skipGlues: true, bypassCache: true });
  const results: RemeshMeshResult[] = [];
  const skipped: Array<{ meshId: string; reason: string }> = [];

  for (const id of targetIds) {
    try {
      results.push(remeshArtMeshInPlace(project, id, reader, { ...opts, restScene }));
    } catch (err) {
      skipped.push({ meshId: id, reason: err instanceof Error ? err.message : String(err) });
    }
  }

  const n = results.length;
  return {
    results,
    skipped,
    summary: {
      remeshed: n,
      skipped: skipped.length,
      beforeTotalTriangles: results.reduce((s, r) => s + r.before.triangles, 0),
      afterTotalTriangles: results.reduce((s, r) => s + r.after.triangles, 0),
      beforeAvgAxisPct: n > 0 ? Math.round(results.reduce((s, r) => s + r.before.axisAlignedEdgePct, 0) / n) : 0,
      afterAvgAxisPct: n > 0 ? Math.round(results.reduce((s, r) => s + r.after.axisAlignedEdgePct, 0) / n) : 0,
      beforeAvgMinAngleDeg:
        n > 0 ? Number((results.reduce((s, r) => s + r.before.avgMinAngleDeg, 0) / n).toFixed(1)) : 0,
      afterAvgMinAngleDeg:
        n > 0 ? Number((results.reduce((s, r) => s + r.after.avgMinAngleDeg, 0) / n).toFixed(1)) : 0,
    },
  };
}
