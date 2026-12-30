/**
 * 基于精确带符号距离场（SDF）+ Marching Squares + 受限 Delaunay 三角剖分（CDT）的自动网格生成器。
 *
 * 替代旧版「像素边描点 + 交错方格」方案：
 * 1. 分离式最大值池化降采样保护细线发丝并加速 4K 图层处理。
 * 2. 精确欧氏 SDF 提取亚像素闭环等值线（外轮廓、洞环及可选双环内轮廓），避免横竖阶梯网格。
 * 3. 细长无分叉图元走 PCA 条带网格（Ribbon Strip），其余走分级泊松采样 + Sloan CDT + 拉普拉斯平滑。
 * 4. 覆盖率安全校验保证抗锯齿边缘不被裁切。
 */

import { loopHasSelfIntersection, triangulateConstrainedDomain } from './meshCdt';
import {
  assignHolesToIslands,
  computeAlphaSdf,
  extractIsoContours,
  pointInLoop,
  reduceAlphaMaxPool,
  sampleSdf,
  signedLoopArea,
  smoothAndResampleLoop,
  tryBuildRibbonMesh,
  type AlphaSdfField,
  type ContourIsland,
  type Point2,
} from './meshContour';
import type { MeshGeometry } from './model';

/** UV 映射区域（支持 MaxRects 图集顺时针 90° 旋转槽位）。 */
export interface UvRect {
  u0: number;
  v0: number;
  u1: number;
  v1: number;
  /** 为 true 时表示图集槽位已顺时针旋转 90°（源 (nx, ny) -> 图集 (u0 + (1-ny)*du, v0 + nx*dv)）。 */
  rotated?: boolean;
}

/** 将源图层归一化坐标 `(nx, ny)` 精确映射到目标 UV 矩形（含 90° 旋转）。 */
export function mapUvToRect(nx: number, ny: number, uvRect?: UvRect): [number, number] {
  if (!uvRect) return [nx, ny];
  const du = uvRect.u1 - uvRect.u0;
  const dv = uvRect.v1 - uvRect.v0;
  return uvRect.rotated
    ? [uvRect.u0 + (1 - ny) * du, uvRect.v0 + nx * dv]
    : [uvRect.u0 + nx * du, uvRect.v0 + ny * dv];
}

export type MeshPreset = 'auto' | 'light' | 'standard' | 'heavy' | 'ribbon' | 'facial';

export interface MeshGenOptions {
  /** Alpha 阈值（0..255），大于等于该值视为不透明。 */
  alphaThreshold?: number;
  /** 边界采样步长（像素）。未指定时按预设与图元尺寸自动推导。 */
  boundaryStep?: number;
  /** 内部点目标间距（像素）。未指定时按预设与边界步长推导。 */
  interiorStep?: number;
  /** 画布左上偏移，使 positions 对齐图层在整画布上的位置。 */
  offsetX?: number;
  offsetY?: number;
  /** UV 映射区域（默认归一化到当前图层 [0,1]^2）。 */
  uvRect?: UvRect;
  /** 兼容旧字段：等同于 outerMargin。 */
  padding?: number;
  /** 轮廓外扩边距（像素），防止抗锯齿边缘被裁切或形变撕边。 */
  outerMargin?: number;
  /** 密度预设（对齐 Cubism 自动布点分档）。 */
  preset?: MeshPreset;
  /** 是否在厚实轮廓内生成一圈受限内环（Cubism 双排轮廓带）。 */
  innerRing?: boolean;
  /** 内部拉普拉斯平滑轮数（默认 3）。 */
  smoothPasses?: number;
  /** 单网格内部采样上限，防止超大背景生成过重网格。 */
  maxVertices?: number;
  /** 独立图层默认钳制在 [0,width]×[0,height]；图集裁剪重布点时可关闭。 */
  clampToBounds?: boolean;
  /** 覆盖校验发现边缘漏像素时是否允许小幅扩边重试（默认 true）。 */
  allowCoverageExpand?: boolean;
}

export interface MeshQualityMetrics {
  vertices: number;
  triangles: number;
  boundaryVertices: number;
  interiorVertices: number;
  axisAlignedEdgePct: number;
  avgMinAngleDeg: number;
  worstAngleDeg: number;
  degenerateCount: number;
}

/** 根据部位语义名称推断自动布点预设档位。 */
export function inferMeshPresetByName(name: string): MeshPreset {
  // 排除"闭眼头发"等带"眼"字的发丝图层，避免被误归入高密五官档位。
  if (
    !/发|髪|hair/i.test(name) &&
    /眼|瞳|虹膜|高光|睫|眉|嘴|口|唇|eye|brow|mouth|lip|iris|pupil|sclera/i.test(name)
  ) {
    return 'facial';
  }
  if (/飘带|丝带|碎发|发丝|流苏|睫毛|ribbon|strand|lash/i.test(name)) return 'ribbon';
  if (/指|扣|珠|卡|环|钉|徽|饰|花瓣|雪|光尘|finger|knuckle|gem|pearl|pin/i.test(name)) return 'light';
  if (/裙|袖|头纱|后发|披风|斗篷|长发|skirt|dress|sleeve|veil|cape/i.test(name)) return 'heavy';
  return 'auto';
}

/** 评估任意网格拓扑质量：边轴对齐率（方格网特征）、最小内角与退化三角形数。 */
export function analyzeMeshQuality(geometry: MeshGeometry | null | undefined): MeshQualityMetrics {
  if (!geometry || geometry.positions.length < 6 || geometry.indices.length < 3) {
    return {
      vertices: geometry ? Math.floor(geometry.positions.length / 2) : 0,
      triangles: 0,
      boundaryVertices: 0,
      interiorVertices: 0,
      axisAlignedEdgePct: 0,
      avgMinAngleDeg: 0,
      worstAngleDeg: 0,
      degenerateCount: 0,
    };
  }
  const pos = geometry.positions;
  const idx = geometry.indices;
  const vertices = Math.floor(pos.length / 2);
  const triangles = Math.floor(idx.length / 3);
  const edgeCounts = new Map<string, number>();
  let totalEdges = 0;
  let axisEdges = 0;
  let sumMinAngle = 0;
  let validTris = 0;
  let worstAngle = 180;
  let degenerateCount = 0;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i + 1 < pos.length; i += 2) {
    const x = pos[i]!;
    const y = pos[i + 1]!;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  const diagSq = Math.max(1e-12, (maxX - minX) ** 2 + (maxY - minY) ** 2);

  for (let i = 0; i + 2 < idx.length; i += 3) {
    const a = idx[i]!;
    const b = idx[i + 1]!;
    const c = idx[i + 2]!;
    const pa: Point2 = [pos[a * 2] ?? 0, pos[a * 2 + 1] ?? 0];
    const pb: Point2 = [pos[b * 2] ?? 0, pos[b * 2 + 1] ?? 0];
    const pc: Point2 = [pos[c * 2] ?? 0, pos[c * 2 + 1] ?? 0];
    const triVerts = [a, b, c];
    const triPts = [pa, pb, pc];

    for (let k = 0; k < 3; k++) {
      const u = triVerts[k]!;
      const v = triVerts[(k + 1) % 3]!;
      const key = u < v ? `${u}:${v}` : `${v}:${u}`;
      const prev = edgeCounts.get(key) ?? 0;
      edgeCounts.set(key, prev + 1);
      if (prev === 0) {
        totalEdges++;
        const dx = Math.abs(triPts[(k + 1) % 3]![0] - triPts[k]![0]);
        const dy = Math.abs(triPts[(k + 1) % 3]![1] - triPts[k]![1]);
        const len = Math.hypot(dx, dy);
        // 兼容归一化局部坐标与像素坐标：偏离横/竖轴小于 0.2% 视为轴对齐边。
        const tol = Math.max(1e-5, len * 0.002);
        if (len > 1e-8 && (dx <= tol || dy <= tol)) axisEdges++;
      }
    }

    const la = Math.hypot(pb[0] - pc[0], pb[1] - pc[1]);
    const lb = Math.hypot(pc[0] - pa[0], pc[1] - pa[1]);
    const lc = Math.hypot(pa[0] - pb[0], pa[1] - pb[1]);
    const twiceArea = Math.abs((pb[0] - pa[0]) * (pc[1] - pa[1]) - (pb[1] - pa[1]) * (pc[0] - pa[0]));
    if (la < 1e-8 || lb < 1e-8 || lc < 1e-8 || twiceArea <= diagSq * 1e-9) {
      degenerateCount++;
      worstAngle = 0;
      continue;
    }
    const cosA = Math.max(-1, Math.min(1, (lb * lb + lc * lc - la * la) / (2 * lb * lc)));
    const cosB = Math.max(-1, Math.min(1, (la * la + lc * lc - lb * lb) / (2 * la * lc)));
    const cosC = Math.max(-1, Math.min(1, (la * la + lb * lb - lc * lc) / (2 * la * lb)));
    const minAng = Math.min(Math.acos(cosA), Math.acos(cosB), Math.acos(cosC)) * (180 / Math.PI);
    if (minAng < 0.5) degenerateCount++;
    if (minAng < worstAngle) worstAngle = minAng;
    sumMinAngle += minAng;
    validTris++;
  }

  const boundarySet = new Set<number>();
  for (const [k, cnt] of edgeCounts) {
    if (cnt === 1) {
      const [uStr, vStr] = k.split(':');
      boundarySet.add(Number(uStr));
      boundarySet.add(Number(vStr));
    }
  }
  return {
    vertices,
    triangles,
    boundaryVertices: boundarySet.size,
    interiorVertices: Math.max(0, vertices - boundarySet.size),
    axisAlignedEdgePct: totalEdges > 0 ? Math.round((axisEdges * 100) / totalEdges) : 0,
    avgMinAngleDeg: validTris > 0 ? Number((sumMinAngle / validTris).toFixed(1)) : 0,
    worstAngleDeg: validTris > 0 || degenerateCount > 0 ? Number(worstAngle.toFixed(1)) : 0,
    degenerateCount,
  };
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

interface ResolvedParams {
  boundaryStep: number;
  interiorStep: number;
  outerMargin: number;
  innerRing: boolean;
  forceRibbon: boolean;
}

/** 按人类参考模型密度曲线推导分档步长与外扩边距。 */
function resolveMeshPresetParams(
  inkW: number,
  inkH: number,
  preset: MeshPreset,
  opts?: MeshGenOptions,
): ResolvedParams {
  const S = Math.hypot(inkW, inkH);
  let baseStep: number;
  let baseMargin: number;
  let ratio: number;
  if (S <= 115) {
    baseStep = clamp(S / 8.5, 11, 20);
    baseMargin = 3;
    ratio = 1.25;
  } else if (S <= 450) {
    baseStep = clamp(S / 12, 18, 36);
    baseMargin = 4;
    ratio = 1.3;
  } else {
    baseStep = clamp(S / 16, 30, 56);
    baseMargin = 5;
    ratio = 1.35;
  }

  let step = baseStep;
  let margin = baseMargin;
  let innerRing = false;
  let forceRibbon = false;
  switch (preset) {
    case 'light':
      step = baseStep * 1.35;
      margin = Math.max(2.5, baseMargin * 0.9);
      break;
    case 'heavy':
      step = baseStep * 0.78;
      innerRing = true;
      break;
    case 'facial':
      step = clamp(S / 16, 6, 14);
      margin = 2.5;
      innerRing = true;
      break;
    case 'ribbon':
      step = baseStep * 0.72;
      forceRibbon = true;
      break;
    case 'auto':
    case 'standard':
    default:
      break;
  }

  const boundaryStep = Math.max(4, opts?.boundaryStep ?? step);
  const interiorStep = Math.max(5, opts?.interiorStep ?? boundaryStep * ratio);
  const outerMargin = Math.max(0.25, opts?.outerMargin ?? opts?.padding ?? margin);
  return {
    boundaryStep,
    interiorStep,
    outerMargin,
    innerRing: opts?.innerRing ?? innerRing,
    forceRibbon,
  };
}

function hashNoise(x: number, y: number, salt: number): number {
  let v = Math.imul(x, 0x1f123bb5) + Math.imul(y, 0x5f356495) + Math.imul(salt, 0x45d9f3b);
  v = Math.imul(v ^ (v >>> 16), 0x45d9f3b);
  v = Math.imul(v ^ (v >>> 16), 0x45d9f3b);
  return ((v ^ (v >>> 16)) >>> 0) / 4294967296;
}

/** 基于 SDF 深度的确定性分级泊松圆盘采样，杜绝贴边碎三角形与凸多边形无内点窄扇。 */
function sampleGradedInterior(
  _island: ContourIsland,
  outer: readonly Point2[],
  holes: readonly Point2[][],
  innerLoops: readonly Point2[][],
  sdf: AlphaSdfField,
  workMargin: number,
  boundaryStep: number,
  interiorStep: number,
  budget: number,
): Point2[] {
  if (budget <= 0) return [];
  // 用实际轮廓中位边长校准内部点距，保证边界三角形接近等边。
  const edgeLens: number[] = [];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < outer.length; i++) {
    const a = outer[i]!;
    const b = outer[(i + 1) % outer.length]!;
    edgeLens.push(Math.hypot(b[0] - a[0], b[1] - a[1]));
    if (a[0] < minX) minX = a[0];
    if (a[1] < minY) minY = a[1];
    if (a[0] > maxX) maxX = a[0];
    if (a[1] > maxY) maxY = a[1];
  }
  edgeLens.sort((a, b) => a - b);
  const effBStep = edgeLens.length > 0 ? Math.max(3, edgeLens[edgeLens.length >> 1]!) : boundaryStep;
  const targetBStep = Math.min(effBStep, boundaryStep);
  const targetIStep = Math.max(targetBStep, interiorStep);
  const rimDist = Math.max(2.5, targetBStep * 0.62);
  const latticeStep = Math.max(2.5, targetBStep * 0.6);
  const cands: Array<{ pt: Point2; radius: number; depth: number; prio: number }> = [];
  let deepestPt: Point2 | null = null;
  let deepestVal = 0;

  let row = 0;
  for (let y = minY + 1.5; y <= maxY - 1.5; y += latticeStep * 0.8660254) {
    const xOff = (row & 1) === 1 ? latticeStep * 0.5 : 0;
    let col = 0;
    for (let x = minX + 1.5 + xOff; x <= maxX - 1.5; x += latticeStep) {
      const jx = x + (hashNoise(col, row, 1) - 0.5) * latticeStep * 0.36;
      const jy = y + (hashNoise(col, row, 2) - 0.5) * latticeStep * 0.36;
      // 使用相对于外扩等值线（sdf = workMargin）的真实深度，同时约束外环与洞环距离。
      const depth = workMargin - sampleSdf(sdf, jx, jy);
      if (depth > deepestVal && pointInLoop(jx, jy, outer) && !holes.some((h) => pointInLoop(jx, jy, h))) {
        deepestVal = depth;
        deepestPt = [jx, jy];
      }
      if (depth < rimDist) {
        col++;
        continue;
      }
      if (!pointInLoop(jx, jy, outer) || holes.some((h) => pointInLoop(jx, jy, h))) {
        col++;
        continue;
      }
      // 存在内环约束时避开内环附近，避免挤压出极扁三角形。
      if (innerLoops.length > 0) {
        let tooNearInner = false;
        const innerGapSq = (targetBStep * 0.52) ** 2;
        for (const il of innerLoops) {
          for (let i = 0; i < il.length; i++) {
            const dx = il[i]![0] - jx;
            const dy = il[i]![1] - jy;
            if (dx * dx + dy * dy < innerGapSq) {
              tooNearInner = true;
              break;
            }
          }
          if (tooNearInner) break;
        }
        if (tooNearInner) {
          col++;
          continue;
        }
      }
      const radius = Math.min(targetIStep, targetBStep * 0.96 + Math.max(0, depth - rimDist) * 0.16);
      cands.push({ pt: [jx, jy], radius, depth, prio: hashNoise(col, row, 3) });
      col++;
    }
    row++;
  }

  cands.sort((a, b) => a.radius - b.radius || b.depth - a.depth || a.prio - b.prio);
  const cellSize = Math.max(2, targetBStep * 0.72);
  const maxReach = Math.ceil(Math.max(targetBStep, targetIStep) / cellSize) + 1;
  const cells = new Map<string, number[]>();
  const accepted: Array<{ pt: Point2; radius: number }> = [];

  for (let i = 0; i < cands.length && accepted.length < budget; i++) {
    const c = cands[i]!;
    const cx = Math.floor(c.pt[0] / cellSize);
    const cy = Math.floor(c.pt[1] / cellSize);
    let ok = true;
    for (let dy = -maxReach; dy <= maxReach && ok; dy++) {
      for (let dx = -maxReach; dx <= maxReach && ok; dx++) {
        const bucket = cells.get(`${cx + dx},${cy + dy}`);
        if (!bucket) continue;
        for (const idx of bucket) {
          const other = accepted[idx]!;
          const minSep = (c.radius + other.radius) * 0.48;
          const d2 = (c.pt[0] - other.pt[0]) ** 2 + (c.pt[1] - other.pt[1]) ** 2;
          if (d2 < minSep * minSep) {
            ok = false;
            break;
          }
        }
      }
    }
    if (!ok) continue;
    const key = `${cx},${cy}`;
    let bucket = cells.get(key);
    if (!bucket) cells.set(key, (bucket = []));
    bucket.push(accepted.length);
    accepted.push(c);
  }
  // 小型凸图元（如圆点、指节）至少保留 1 个最深中心点，把 18° 扇形提升为 ~54° 等边三角网。
  if (accepted.length === 0 && innerLoops.length === 0 && deepestPt && deepestVal >= 3.5) {
    return [deepestPt];
  }
  return accepted.map((a) => a.pt);
}

/** 轻量光栅覆盖校验：判断工作分辨率下是否存在漏在三角形外的不透明像素。 */
function hasUncoveredOpaquePixel(
  alpha: Uint8Array,
  rw: number,
  rh: number,
  threshold: number,
  pts: readonly Point2[],
  indices: readonly number[],
): boolean {
  const covered = new Uint8Array(rw * rh);
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const a = pts[indices[i]!]!;
    const b = pts[indices[i + 1]!]!;
    const c = pts[indices[i + 2]!]!;
    const x0 = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0])));
    const x1 = Math.min(rw - 1, Math.ceil(Math.max(a[0], b[0], c[0])));
    const y0 = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1])));
    const y1 = Math.min(rh - 1, Math.ceil(Math.max(a[1], b[1], c[1])));
    const denom = (b[1] - c[1]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[1] - c[1]);
    if (Math.abs(denom) < 1e-9) continue;
    for (let y = y0; y <= y1; y++) {
      const py = y + 0.5;
      for (let x = x0; x <= x1; x++) {
        if (covered[y * rw + x]) continue;
        const px = x + 0.5;
        const u = ((b[1] - c[1]) * (px - c[0]) + (c[0] - b[0]) * (py - c[1])) / denom;
        const v = ((c[1] - a[1]) * (px - c[0]) + (a[0] - c[0]) * (py - c[1])) / denom;
        const w = 1 - u - v;
        if (u >= -1e-4 && v >= -1e-4 && w >= -1e-4) covered[y * rw + x] = 1;
      }
    }
  }
  for (let i = 0; i < alpha.length; i++) {
    if (alpha[i]! >= threshold && !covered[i]) return true;
  }
  return false;
}

function buildMeshAtMargin(
  alpha: Uint8Array,
  rw: number,
  rh: number,
  scale: number,
  threshold: number,
  params: ResolvedParams,
  marginRaw: number,
  opts?: MeshGenOptions,
): { pts: Point2[]; indices: number[] } {
  const workBoundaryStep = Math.max(3, params.boundaryStep / scale);
  const workInteriorStep = Math.max(4, params.interiorStep / scale);
  const workMargin = Math.max(0.25, marginRaw / scale);
  const pad = Math.max(3, Math.ceil(workMargin) + 3);
  const sdf = computeAlphaSdf(alpha, rw, rh, threshold, pad);
  const rawBaseLoops = extractIsoContours(sdf, 0);
  const rawExpandedLoops = workMargin > 0.05 ? extractIsoContours(sdf, workMargin) : rawBaseLoops;
  const minArea = Math.max(3, Math.min(20, (rw * rh) * 0.0002));
  const baseIslands = assignHolesToIslands(rawBaseLoops, minArea);
  const islands = assignHolesToIslands(rawExpandedLoops, minArea);
  if (islands.length === 0) {
    throw new Error('图像不包含任何满足 alphaThreshold 的不透明区域');
  }

  const clampBounds: [number, number] | undefined = opts?.clampToBounds === false ? undefined : [rw, rh];
  const smoothPasses = opts?.smoothPasses ?? 3;
  const maxVerts = opts?.maxVertices ?? 600;
  const allPts: Point2[] = [];
  const allIndices: number[] = [];

  // 先提取可选的内环等值线（供重度/五官双排轮廓带复用）。
  const innerRawLoops =
    params.innerRing && sdf.maxDepth >= workBoundaryStep * 1.65
      ? extractIsoContours(sdf, -clamp(workBoundaryStep * 0.72, 2.5, 22)).filter(
          (l) => signedLoopArea(l) > 0 && Math.abs(signedLoopArea(l)) >= workBoundaryStep * workBoundaryStep * 0.8,
        )
      : [];

  for (let i = 0; i < islands.length; i++) {
    const island = islands[i]!;
    const baseOffset = allPts.length;
    // 无洞细长图元走规则条带网格，显著优于无序三角剖分。
    if (island.holes.length === 0 && baseIslands.length === islands.length) {
      const ribbon = tryBuildRibbonMesh(baseIslands[i]!.outer, workBoundaryStep, workMargin, {
        forceRibbon: params.forceRibbon,
        clampBounds,
      });
      if (ribbon) {
        for (let v = 0; v + 1 < ribbon.positions.length; v += 2) {
          allPts.push([ribbon.positions[v]!, ribbon.positions[v + 1]!]);
        }
        for (const idx of ribbon.indices) allIndices.push(baseOffset + idx);
        continue;
      }
    }

    let outer = smoothAndResampleLoop(island.outer, workBoundaryStep, {
      minVertices: 6,
      maxVertices: Math.max(24, Math.floor(maxVerts * 0.65)),
      clampBounds,
    });
    if (loopHasSelfIntersection(outer)) {
      outer = smoothAndResampleLoop(island.outer, workBoundaryStep * 0.75, {
        minVertices: 6,
        maxVertices: Math.max(32, Math.floor(maxVerts * 0.75)),
        clampBounds,
        smoothPasses: 0,
      });
    }
    if (loopHasSelfIntersection(outer)) {
      outer = smoothAndResampleLoop(island.outer, workBoundaryStep * 0.5, {
        minVertices: 6,
        maxVertices: Math.max(64, maxVerts),
        clampBounds,
        smoothPasses: 0,
      });
    }
    if (outer.length < 3) continue;
    const holes = island.holes
      .map((h) => smoothAndResampleLoop(h, workBoundaryStep, { minVertices: 4, maxVertices: 96, clampBounds }))
      .filter((h) => h.length >= 3);

    const islandInner = innerRawLoops
      .filter((l) => l.length >= 3 && pointInLoop(l[0]![0], l[0]![1], outer))
      .map((l) => smoothAndResampleLoop(l, workBoundaryStep * 1.1, { minVertices: 6, maxVertices: 120, clampBounds }))
      .filter((l) => l.length >= 3);

    const interiorBudget = Math.max(0, maxVerts - outer.length - holes.reduce((s, h) => s + h.length, 0));
    const interior = sampleGradedInterior(
      island,
      outer,
      holes,
      islandInner,
      sdf,
      workMargin,
      workBoundaryStep,
      workInteriorStep,
      interiorBudget,
    );
    const cdt = triangulateConstrainedDomain(outer, holes, interior, {
      interiorStep: workInteriorStep,
      smoothPasses,
      innerLoops: islandInner,
    });
    for (const p of cdt.points) allPts.push(p);
    for (const idx of cdt.indices) allIndices.push(baseOffset + idx);
  }

  if (allIndices.length === 0) {
    throw new Error('SDF 轮廓未生成有效三角网');
  }
  return { pts: allPts, indices: allIndices };
}

/** 从 Straight RGBA 图像生成贴合轮廓的各向同性 ArtMesh 几何。 */
export function generateMeshFromAlpha(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  opts?: MeshGenOptions,
): MeshGeometry {
  if (width <= 0 || height <= 0 || rgba.length < width * height * 4) {
    throw new Error(`无效 RGBA 图像尺寸: ${width}x${height} (${rgba.length} bytes)`);
  }
  const threshold = Math.max(1, Math.min(255, opts?.alphaThreshold ?? 16));
  const reduced = reduceAlphaMaxPool(rgba, width, height, 512);
  const { alpha, width: rw, height: rh, scale } = reduced;

  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < rh; y++) {
    for (let x = 0; x < rw; x++) {
      if (alpha[y * rw + x]! < threshold) continue;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < minX || maxY < minY) {
    throw new Error('图像不包含任何满足 alphaThreshold 的不透明像素');
  }

  const inkW = (maxX - minX + 1) * scale;
  const inkH = (maxY - minY + 1) * scale;
  const preset = opts?.preset ?? 'auto';
  const params = resolveMeshPresetParams(inkW, inkH, preset, opts);
  let built = buildMeshAtMargin(alpha, rw, rh, scale, threshold, params, params.outerMargin, opts);

  // 抗锯齿覆盖兜底：若存在漏在三角形外的不透明像素，小幅外扩边距重试一次。
  if (
    opts?.allowCoverageExpand !== false &&
    hasUncoveredOpaquePixel(alpha, rw, rh, threshold, built.pts, built.indices)
  ) {
    const expanded = params.outerMargin + Math.max(1.5, scale * 1.25);
    built = buildMeshAtMargin(alpha, rw, rh, scale, threshold, params, expanded, opts);
  }

  const offsetX = opts?.offsetX ?? 0;
  const offsetY = opts?.offsetY ?? 0;
  const clampUv = opts?.clampToBounds !== false;
  const positions: number[] = new Array(built.pts.length * 2);
  const uvs: number[] = new Array(built.pts.length * 2);

  for (let i = 0; i < built.pts.length; i++) {
    const sx = built.pts[i]![0] * scale;
    const sy = built.pts[i]![1] * scale;
    positions[i * 2] = offsetX + sx;
    positions[i * 2 + 1] = offsetY + sy;
    const nx = clampUv ? clamp(sx / width, 0, 1) : sx / width;
    const ny = clampUv ? clamp(sy / height, 0, 1) : sy / height;
    const [u, v] = mapUvToRect(nx, ny, opts?.uvRect);
    uvs[i * 2] = u;
    uvs[i * 2 + 1] = v;
  }

  return { positions, uvs, indices: built.indices };
}
