/**
 * 纯 TS 图像轮廓提取与带状条带构建器：
 * 1. 分离式最大值池化降采样（避免 4K 图层耗时过长，同时绝不丢失细发丝）。
 * 2. Felzenszwalb-Huttenlocher 精确 O(W·H) 欧氏距离场（SDF），加安全外扩边确保任意贴边图层等值线均闭合。
 * 3. Marching Squares 亚像素等值线提取（规范化格点边键拼接，无浮点断缝）。
 * 4. 拐角保护平滑与曲率自适应弧长重采样。
 * 5. 细长无分叉图元的 PCA 双/三排规则丝带网格（Ribbon Strip）。
 */

import type { MeshGeometry } from './model';

export type Point2 = [number, number];

export interface ReducedAlphaMask {
  alpha: Uint8Array;
  width: number;
  height: number;
  scale: number;
}

export interface AlphaSdfField {
  sdf: Float32Array;
  width: number;
  height: number;
  pad: number;
  rawWidth: number;
  rawHeight: number;
  maxDepth: number;
}

export interface ContourIsland {
  outer: Point2[];
  holes: Point2[][];
  area: number;
}

/** 分离式最大值池化缩放 Alpha 通道：工作像素覆盖源区间内最大透明度，防止细线发丝丢失。 */
export function reduceAlphaMaxPool(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  maxSide = 512,
): ReducedAlphaMask {
  const longest = Math.max(width, height);
  if (longest <= maxSide) {
    const alpha = new Uint8Array(width * height);
    for (let i = 0; i < alpha.length; i++) alpha[i] = rgba[i * 4 + 3]!;
    return { alpha, width, height, scale: 1 };
  }
  const scale = longest / maxSide;
  const rw = Math.max(1, Math.ceil(width / scale));
  const rh = Math.max(1, Math.ceil(height / scale));

  const buildSpans = (outLen: number, srcLen: number): Int32Array => {
    const spans = new Int32Array(outLen * 2);
    for (let i = 0; i < outLen; i++) {
      const first = Math.max(0, Math.min(srcLen - 1, Math.floor(i * scale)));
      const end = Math.max(first + 1, Math.min(srcLen, Math.ceil((i + 1) * scale)));
      spans[i * 2] = first;
      spans[i * 2 + 1] = end;
    }
    return spans;
  };
  const colSpans = buildSpans(rw, width);
  const rowSpans = buildSpans(rh, height);
  const horiz = new Uint8Array(rw * height);

  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    for (let x = 0; x < rw; x++) {
      const c0 = colSpans[x * 2]!;
      const c1 = colSpans[x * 2 + 1]!;
      let peak = 0;
      for (let sx = c0; sx < c1; sx++) {
        const a = rgba[(rowOff + sx) * 4 + 3]!;
        if (a > peak) {
          peak = a;
          if (peak === 255) break;
        }
      }
      horiz[y * rw + x] = peak;
    }
  }

  const alpha = new Uint8Array(rw * rh);
  for (let y = 0; y < rh; y++) {
    const r0 = rowSpans[y * 2]!;
    const r1 = rowSpans[y * 2 + 1]!;
    for (let x = 0; x < rw; x++) {
      let peak = 0;
      for (let sy = r0; sy < r1; sy++) {
        const a = horiz[sy * rw + x]!;
        if (a > peak) {
          peak = a;
          if (peak === 255) break;
        }
      }
      alpha[y * rw + x] = peak;
    }
  }
  return { alpha, width: rw, height: rh, scale };
}

const EDT_INF = 1e20;

/** 一维 Felzenszwalb-Huttenlocher 抛物线下包络平方距离变换。 */
function edt1d(
  f: Float64Array,
  d: Float64Array,
  v: Int32Array,
  z: Float64Array,
  n: number,
): void {
  let k = 0;
  v[0] = 0;
  z[0] = -EDT_INF;
  z[1] = EDT_INF;
  for (let q = 1; q < n; q++) {
    let s = (f[q]! + q * q - (f[v[k]!]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!);
    while (s <= z[k]!) {
      k--;
      s = (f[q]! + q * q - (f[v[k]!]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!);
    }
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = EDT_INF;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1]! < q) k++;
    const dx = q - v[k]!;
    d[q] = dx * dx + f[v[k]!]!;
  }
}

/** 对二维二值目标掩码计算精确平方欧氏距离场（target=true 处距离为 0）。 */
function edt2d(grid: Float32Array, width: number, height: number): Float32Array {
  const maxDim = Math.max(width, height);
  const f = new Float64Array(maxDim);
  const d = new Float64Array(maxDim);
  const v = new Int32Array(maxDim);
  const z = new Float64Array(maxDim + 1);
  const tmp = new Float32Array(width * height);

  // 先沿列方向变换，再沿行方向变换。
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) f[y] = grid[y * width + x]!;
    edt1d(f, d, v, z, height);
    for (let y = 0; y < height; y++) tmp[y * width + x] = d[y]!;
  }
  const out = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) f[x] = tmp[row + x]!;
    edt1d(f, d, v, z, width);
    for (let x = 0; x < width; x++) out[row + x] = d[x]!;
  }
  return out;
}

/**
 * 构建外扩 pad 透明边的精确带符号欧氏距离场：
 * 负值表示位于不透明像素内部，0 精确落在像素边缘，正值表示位于外部透明区。
 */
export function computeAlphaSdf(
  alpha: Uint8Array,
  width: number,
  height: number,
  threshold: number,
  pad: number,
): AlphaSdfField {
  const safePad = Math.max(2, Math.ceil(pad));
  const pw = width + safePad * 2;
  const ph = height + safePad * 2;
  const total = pw * ph;
  const outInit = new Float32Array(total);
  const inInit = new Float32Array(total);
  outInit.fill(EDT_INF);
  inInit.fill(0);

  for (let y = 0; y < height; y++) {
    const srcRow = y * width;
    const dstRow = (y + safePad) * pw + safePad;
    for (let x = 0; x < width; x++) {
      if (alpha[srcRow + x]! >= threshold) {
        outInit[dstRow + x] = 0;
        inInit[dstRow + x] = EDT_INF;
      }
    }
  }

  const dOut = edt2d(outInit, pw, ph);
  const dIn = edt2d(inInit, pw, ph);
  const sdf = new Float32Array(total);
  let maxDepth = 0;
  for (let i = 0; i < total; i++) {
    if (dOut[i]! === 0) {
      const val = -(Math.sqrt(dIn[i]!) - 0.5);
      sdf[i] = val;
      if (-val > maxDepth) maxDepth = -val;
    } else {
      sdf[i] = Math.sqrt(dOut[i]!) - 0.5;
    }
  }
  return { sdf, width: pw, height: ph, pad: safePad, rawWidth: width, rawHeight: height, maxDepth };
}

/** 双线性采样 SDF 值（输入为原图像素坐标）。 */
export function sampleSdf(field: AlphaSdfField, rawX: number, rawY: number): number {
  const fx = Math.max(0, Math.min(field.width - 1.0001, rawX + field.pad - 0.5));
  const fy = Math.max(0, Math.min(field.height - 1.0001, rawY + field.pad - 0.5));
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const tx = fx - x0;
  const ty = fy - y0;
  const w = field.width;
  const s = field.sdf;
  const v00 = s[y0 * w + x0]!;
  const v10 = s[y0 * w + x0 + 1]!;
  const v01 = s[(y0 + 1) * w + x0]!;
  const v11 = s[(y0 + 1) * w + x0 + 1]!;
  return (v00 * (1 - tx) + v10 * tx) * (1 - ty) + (v01 * (1 - tx) + v11 * tx) * ty;
}

function interpEdge(a: number, b: number): number {
  const denom = a - b;
  if (Math.abs(denom) < 1e-9) return 0.5;
  return Math.max(0, Math.min(1, a / denom));
}

/**
 * Marching Squares 提取闭环等值线（坐标已换算回原图空间）。
 * 使用规范化格点边键连接拓扑，避免浮点舍入导致环路断裂。
 */
export function extractIsoContours(field: AlphaSdfField, isoLevel: number): Point2[][] {
  const { sdf, width: pw, height: ph, pad } = field;
  const shift = 0.5 - pad;
  const segNext = new Map<string, string>();
  const edgePt = new Map<string, Point2>();

  const horizKey = (x: number, y: number) => `H:${x},${y}`;
  const vertKey = (x: number, y: number) => `V:${x},${y}`;

  const addSeg = (fromK: string, fromP: Point2, toK: string, toP: Point2): void => {
    if (fromK === toK) return;
    edgePt.set(fromK, fromP);
    edgePt.set(toK, toP);
    segNext.set(fromK, toK);
  };

  for (let y = 0; y < ph - 1; y++) {
    for (let x = 0; x < pw - 1; x++) {
      let v0 = sdf[y * pw + x]! - isoLevel;
      let v1 = sdf[y * pw + x + 1]! - isoLevel;
      let v2 = sdf[(y + 1) * pw + x + 1]! - isoLevel;
      let v3 = sdf[(y + 1) * pw + x]! - isoLevel;
      // 消除精确 0 节点引发的退化歧义。
      if (v0 === 0) v0 = 1e-6;
      if (v1 === 0) v1 = 1e-6;
      if (v2 === 0) v2 = 1e-6;
      if (v3 === 0) v3 = 1e-6;

      let mask = 0;
      if (v0 < 0) mask |= 1;
      if (v1 < 0) mask |= 2;
      if (v2 < 0) mask |= 4;
      if (v3 < 0) mask |= 8;
      if (mask === 0 || mask === 15) continue;

      const k0 = horizKey(x, y);
      const k1 = vertKey(x + 1, y);
      const k2 = horizKey(x, y + 1);
      const k3 = vertKey(x, y);
      const p0: Point2 = [x + interpEdge(v0, v1) + shift, y + shift];
      const p1: Point2 = [x + 1 + shift, y + interpEdge(v1, v2) + shift];
      const p2: Point2 = [x + interpEdge(v3, v2) + shift, y + 1 + shift];
      const p3: Point2 = [x + shift, y + interpEdge(v0, v3) + shift];

      const centerNeg = v0 + v1 + v2 + v3 < 0;
      switch (mask) {
        case 1: addSeg(k0, p0, k3, p3); break;
        case 2: addSeg(k1, p1, k0, p0); break;
        case 3: addSeg(k1, p1, k3, p3); break;
        case 4: addSeg(k2, p2, k1, p1); break;
        case 5:
          if (centerNeg) {
            addSeg(k0, p0, k1, p1);
            addSeg(k2, p2, k3, p3);
          } else {
            addSeg(k0, p0, k3, p3);
            addSeg(k2, p2, k1, p1);
          }
          break;
        case 6: addSeg(k2, p2, k0, p0); break;
        case 7: addSeg(k2, p2, k3, p3); break;
        case 8: addSeg(k3, p3, k2, p2); break;
        case 9: addSeg(k0, p0, k2, p2); break;
        case 10:
          if (centerNeg) {
            addSeg(k1, p1, k2, p2);
            addSeg(k3, p3, k0, p0);
          } else {
            addSeg(k1, p1, k0, p0);
            addSeg(k3, p3, k2, p2);
          }
          break;
        case 11: addSeg(k1, p1, k2, p2); break;
        case 12: addSeg(k3, p3, k1, p1); break;
        case 13: addSeg(k0, p0, k1, p1); break;
        case 14: addSeg(k3, p3, k0, p0); break;
      }
    }
  }

  const visited = new Set<string>();
  const loops: Point2[][] = [];
  for (const start of segNext.keys()) {
    if (visited.has(start)) continue;
    const loop: Point2[] = [];
    let cur: string | undefined = start;
    while (cur && !visited.has(cur)) {
      visited.add(cur);
      const pt = edgePt.get(cur);
      if (pt) loop.push(pt);
      cur = segNext.get(cur);
    }
    if (loop.length >= 3) loops.push(loop);
  }
  return loops;
}

/** 计算多边形有向面积（y 向下且内部在右手侧时：外环为正，洞环为负）。 */
export function signedLoopArea(loop: readonly Point2[]): number {
  let sum = 0;
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i]!;
    const b = loop[(i + 1) % loop.length]!;
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum * 0.5;
}

/** 射线法判断二维点是否严格在闭环多边形内部。 */
export function pointInLoop(px: number, py: number, loop: readonly Point2[]): boolean {
  let inside = false;
  for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
    const xi = loop[i]![0];
    const yi = loop[i]![1];
    const xj = loop[j]![0];
    const yj = loop[j]![1];
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

/** 按包含关系将外轮廓与洞环配对，并过滤微噪碎岛（始终保留面积最大外轮廓）。 */
export function assignHolesToIslands(loops: readonly Point2[][], minIslandArea: number): ContourIsland[] {
  const outers: Array<{ loop: Point2[]; area: number }> = [];
  const holes: Array<{ loop: Point2[]; area: number }> = [];
  for (const loop of loops) {
    const sArea = signedLoopArea(loop);
    const absA = Math.abs(sArea);
    if (absA < 1e-3) continue;
    if (sArea > 0) outers.push({ loop, area: absA });
    else holes.push({ loop, area: absA });
  }
  if (outers.length === 0) return [];
  outers.sort((a, b) => b.area - a.area);
  const kept = outers.filter((o, i) => i === 0 || o.area >= minIslandArea);
  const islands: ContourIsland[] = kept.map((o) => ({ outer: o.loop, holes: [], area: o.area }));

  for (const h of holes) {
    if (h.area < Math.max(4, minIslandArea * 0.75)) continue;
    const probe = h.loop[0]!;
    let ownerIdx = -1;
    let bestArea = Infinity;
    for (let i = 0; i < islands.length; i++) {
      if (islands[i]!.area < bestArea && pointInLoop(probe[0], probe[1], islands[i]!.outer)) {
        ownerIdx = i;
        bestArea = islands[i]!.area;
      }
    }
    if (ownerIdx >= 0) islands[ownerIdx]!.holes.push(h.loop);
  }
  return islands;
}

function supportedTurnAt(loop: readonly Point2[], idx: number, support: number): number {
  const n = loop.length;
  let before = idx;
  let dist = 0;
  let steps = 0;
  while (dist < support && steps < n - 1) {
    const prev = (before - 1 + n) % n;
    dist += Math.hypot(loop[before]![0] - loop[prev]![0], loop[before]![1] - loop[prev]![1]);
    before = prev;
    steps++;
  }
  let after = idx;
  dist = 0;
  steps = 0;
  while (dist < support && steps < n - 1) {
    const next = (after + 1) % n;
    dist += Math.hypot(loop[next]![0] - loop[after]![0], loop[next]![1] - loop[after]![1]);
    after = next;
    steps++;
  }
  const c = loop[idx]!;
  const ix = c[0] - loop[before]![0];
  const iy = c[1] - loop[before]![1];
  const ox = loop[after]![0] - c[0];
  const oy = loop[after]![1] - c[1];
  const l1 = Math.hypot(ix, iy);
  const l2 = Math.hypot(ox, oy);
  if (l1 < 1e-6 || l2 < 1e-6) return 0;
  return Math.acos(Math.max(-1, Math.min(1, (ix * ox + iy * oy) / (l1 * l2))));
}

/** 拐角保护平滑 + 曲率自适应弧长重采样，消除像素阶梯同时保留指尖/锐角特征。 */
export function smoothAndResampleLoop(
  rawLoop: readonly Point2[],
  step: number,
  opts?: { minVertices?: number; maxVertices?: number; clampBounds?: [number, number]; smoothPasses?: number },
): Point2[] {
  const minVerts = opts?.minVertices ?? 6;
  const maxVerts = opts?.maxVertices ?? 240;
  const smoothPasses = opts?.smoothPasses ?? 2;
  let pts: Point2[] = rawLoop.map((p) => [p[0], p[1]]);
  if (pts.length < 3) return pts;

  // 两轮受限低通滤波：最大位移 0.55px 且在拐角处衰减，避免圆钝锐角。
  for (let pass = 0; pass < smoothPasses; pass++) {
    const nextPts: Point2[] = new Array(pts.length);
    for (let i = 0; i < pts.length; i++) {
      const p = pts[(i - 1 + pts.length) % pts.length]!;
      const c = pts[i]!;
      const n = pts[(i + 1) % pts.length]!;
      const ix = c[0] - p[0];
      const iy = c[1] - p[1];
      const ox = n[0] - c[0];
      const oy = n[1] - c[1];
      const li = Math.hypot(ix, iy) || 1;
      const lo = Math.hypot(ox, oy) || 1;
      const turnFrac = Math.acos(Math.max(-1, Math.min(1, (ix * ox + iy * oy) / (li * lo)))) / Math.PI;
      const tx = (p[0] + c[0] * 2 + n[0]) * 0.25;
      const ty = (p[1] + c[1] * 2 + n[1]) * 0.25;
      const dx = tx - c[0];
      const dy = ty - c[1];
      const dl = Math.hypot(dx, dy);
      const maxMove = 0.55 * (1 - turnFrac * 0.65);
      const s = dl > maxMove && dl > 1e-6 ? maxMove / dl : 1;
      nextPts[i] = [c[0] + dx * s, c[1] + dy * s];
    }
    pts = nextPts;
  }

  // 计算曲率度量与强制锁定的锐角锚点。
  const n = pts.length;
  const support = Math.max(3, Math.min(10, step * 0.25));
  const mandatory: number[] = [];
  const cumMetric = new Float64Array(n + 1);
  const density = new Float64Array(n);
  const safeStep = Math.max(3, step);

  for (let i = 0; i < n; i++) {
    const turn = supportedTurnAt(pts, i, support);
    if (turn >= 0.72) mandatory.push(i);
    // 对齐弦高误差公式 sqrt(8·e/κ)：平缓圆弧不额外加密（避免内外点距失衡产生窄长扇形），仅对急弯加密至 ≤1.5x。
    const segLen = Math.hypot(pts[(i + 1) % n]![0] - pts[i]![0], pts[(i + 1) % n]![1] - pts[i]![1]) || 1;
    const localTurn = supportedTurnAt(pts, i, Math.max(2, safeStep * 0.25));
    const curvature = localTurn / Math.max(2, support * 2, segLen);
    const targetStep = curvature > 1e-6 ? Math.sqrt(6.8 / curvature) : safeStep;
    const curvBoost = Math.max(1, Math.min(1.5, safeStep / Math.max(safeStep * 0.66, targetStep)));
    density[i] = curvBoost;
  }

  let totalArc = 0;
  for (let i = 0; i < n; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % n]!;
    const d = Math.hypot(b[0] - a[0], b[1] - a[1]);
    totalArc += d;
    cumMetric[i + 1] = cumMetric[i]! + d * ((density[i]! + density[(i + 1) % n]!) * 0.5);
  }
  const totalMetric = cumMetric[n]!;
  if (totalMetric < 1e-3 || totalArc < 1e-3) return [];

  const effStep = Math.max(safeStep, totalMetric / maxVerts);
  const anchors = mandatory.length > 0 ? mandatory : [0];
  // 合并过近的相邻锚点（防止像素噪声造成超短边）。
  const mergedAnchors: number[] = [anchors[0]!];
  for (let i = 1; i < anchors.length; i++) {
    const prev = mergedAnchors[mergedAnchors.length - 1]!;
    const cur = anchors[i]!;
    if (cumMetric[cur]! - cumMetric[prev]! >= effStep * 0.45) mergedAnchors.push(cur);
  }
  if (mergedAnchors.length > 1) {
    const wrapGap = totalMetric - cumMetric[mergedAnchors[mergedAnchors.length - 1]!]! + cumMetric[mergedAnchors[0]!]!;
    if (wrapGap < effStep * 0.45) mergedAnchors.pop();
  }

  const pointAtMetric = (target: number): Point2 => {
    const t = ((target % totalMetric) + totalMetric) % totalMetric;
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (cumMetric[mid]! <= t) lo = mid;
      else hi = mid - 1;
    }
    const next = (lo + 1) % n;
    const span = Math.max(1e-9, cumMetric[lo + 1]! - cumMetric[lo]!);
    const k = Math.max(0, Math.min(1, (t - cumMetric[lo]!) / span));
    return [pts[lo]![0] + (pts[next]![0] - pts[lo]![0]) * k, pts[lo]![1] + (pts[next]![1] - pts[lo]![1]) * k];
  };

  let out: Point2[] = [];
  for (let i = 0; i < mergedAnchors.length; i++) {
    const sIdx = mergedAnchors[i]!;
    const eIdx = mergedAnchors[(i + 1) % mergedAnchors.length]!;
    const sM = cumMetric[sIdx]!;
    const eM = eIdx > sIdx ? cumMetric[eIdx]! : totalMetric + cumMetric[eIdx]!;
    const arcM = Math.max(1e-6, eM - sM);
    const segs = Math.max(mergedAnchors.length === 1 ? minVerts : 1, Math.round(arcM / effStep));
    for (let k = 0; k < segs; k++) out.push(pointAtMetric(sM + (arcM * k) / segs));
  }
  if (out.length < minVerts) {
    out = [];
    for (let k = 0; k < minVerts; k++) out.push(pointAtMetric((totalMetric * k) / minVerts));
  }

  // 去重过近顶点并按需钳制至贴图边界。
  const cleaned: Point2[] = [];
  const minDistSq = Math.min(0.5, safeStep * 0.1) ** 2;
  for (const p of out) {
    const cx = opts?.clampBounds ? Math.max(0, Math.min(opts.clampBounds[0], p[0])) : p[0];
    const cy = opts?.clampBounds ? Math.max(0, Math.min(opts.clampBounds[1], p[1])) : p[1];
    if (cleaned.length > 0) {
      const prev = cleaned[cleaned.length - 1]!;
      if ((prev[0] - cx) ** 2 + (prev[1] - cy) ** 2 < minDistSq) continue;
    }
    cleaned.push([cx, cy]);
  }
  if (cleaned.length >= 2) {
    const first = cleaned[0]!;
    const last = cleaned[cleaned.length - 1]!;
    if ((first[0] - last[0]) ** 2 + (first[1] - last[1]) ** 2 < minDistSq) cleaned.pop();
  }
  return cleaned.length >= 3 ? cleaned : [];
}

/**
 * 为细长无分叉图元（发丝、飘带、流苏、睫毛）生成沿主轴推进的双/三排规则条带网格。
 * 返回 null 表示形状过粗或存在分叉，自动交给通用受限 Delaunay 管线处理。
 */
export function tryBuildRibbonMesh(
  rawOuter: readonly Point2[],
  step: number,
  outerMargin: number,
  opts?: { forceRibbon?: boolean; clampBounds?: [number, number] },
): MeshGeometry | null {
  if (rawOuter.length < 6) return null;
  let mx = 0;
  let my = 0;
  for (const p of rawOuter) {
    mx += p[0];
    my += p[1];
  }
  mx /= rawOuter.length;
  my /= rawOuter.length;
  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  for (const p of rawOuter) {
    const dx = p[0] - mx;
    const dy = p[1] - my;
    sxx += dx * dx;
    syy += dy * dy;
    sxy += dx * dy;
  }
  let angle = Math.atan2(2 * sxy, sxx - syy) * 0.5;
  if (Math.abs(Math.sin(angle)) < 0.08) angle = 0;
  else if (Math.abs(Math.cos(angle)) < 0.08) angle = Math.PI * 0.5;
  const ax = Math.cos(angle);
  const ay = Math.sin(angle);

  const proj: Point2[] = rawOuter.map((p) => [p[0] * ax + p[1] * ay, -p[0] * ay + p[1] * ax]);
  let minU = Infinity;
  let maxU = -Infinity;
  for (const p of proj) {
    if (p[0] < minU) minU = p[0];
    if (p[0] > maxU) maxU = p[0];
  }
  const len = maxU - minU;
  const thickness = Math.abs(signedLoopArea(rawOuter)) / Math.max(1e-6, len);
  const ratioReq = opts?.forceRibbon ? 3.2 : 4.2;
  const thickLimit = opts?.forceRibbon ? step * 1.9 : step * 1.15;
  if (thickness <= 0.5 || len < thickness * ratioReq || thickness > thickLimit) return null;

  const section = (u: number): number[] => {
    const hits: number[] = [];
    for (let i = 0; i < proj.length; i++) {
      const a = proj[i]!;
      const b = proj[(i + 1) % proj.length]!;
      if (u < Math.min(a[0], b[0]) - 1e-6 || u > Math.max(a[0], b[0]) + 1e-6) continue;
      if (Math.abs(a[0] - b[0]) < 1e-7) hits.push(a[1], b[1]);
      else hits.push(a[1] + Math.max(0, Math.min(1, (u - a[0]) / (b[0] - a[0]))) * (b[1] - a[1]));
    }
    hits.sort((x, y) => x - y);
    const uniq: number[] = [];
    for (const v of hits) if (uniq.length === 0 || v - uniq[uniq.length - 1]! > 1e-5) uniq.push(v);
    return uniq;
  };

  // 采样 24 个截面检测是否分叉，避免错误跨缝桥接 V 形发叉。
  for (let k = 1; k < 24; k++) {
    const u = minU + (len * k) / 24;
    const h = section(u);
    if (h.length < 2 || h.length % 2 !== 0) return null;
    for (let j = 1; j < h.length - 1; j += 2) {
      if (h[j + 1]! - h[j]! > Math.max(1.2, thickness * 0.15)) return null;
    }
  }

  const segStep = Math.max(4, Math.min(step * 0.85, Math.max(thickness * 1.35, 6)));
  const count = Math.max(3, Math.min(96, Math.ceil(len / segStep)));
  const stations = Array.from({ length: count + 1 }, (_, i) => minU + (len * i) / count);
  const lows = new Float64Array(count + 1);
  const highs = new Float64Array(count + 1);
  for (let i = 0; i <= count; i++) {
    const h = section(stations[i]!);
    if (h.length === 0) return null;
    lows[i] = h[0]!;
    highs[i] = h[h.length - 1]!;
  }
  // 向外扩展每段包络，确保段间弯曲轮廓全部落入条带三角形内。
  for (let i = 0; i < count; i++) {
    let lowErr = 0;
    let highErr = 0;
    const u0 = stations[i]!;
    const u1 = stations[i + 1]!;
    for (const p of proj) {
      if (p[0] < u0 || p[0] > u1) continue;
      const t = (p[0] - u0) / Math.max(1e-6, u1 - u0);
      lowErr = Math.max(lowErr, lows[i]! * (1 - t) + lows[i + 1]! * t - p[1]);
      highErr = Math.max(highErr, p[1] - (highs[i]! * (1 - t) + highs[i + 1]! * t));
    }
    lows[i] = lows[i]! - lowErr;
    lows[i + 1] = lows[i + 1]! - lowErr;
    highs[i] = highs[i]! + highErr;
    highs[i + 1] = highs[i + 1]! + highErr;
  }

  // S 形大弯飘带在 PCA 投影下某截面会被急转拉宽，拒绝条带化并退回通用 SDF+CDT 剖分。
  const maxSectionSpan = Math.max(thickness * 3.0, step * 2.2);
  for (let i = 0; i <= count; i++) {
    if (highs[i]! - lows[i]! > maxSectionSpan) return null;
  }

  const useSpine = thickness >= step * 0.45;
  const rowsPerStation = useSpine ? 3 : 2;
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  for (let i = 0; i <= count; i++) {
    const u = stations[i]!;
    const lo = lows[i]! - outerMargin;
    const hi = highs[i]! + outerMargin;
    const vs = useSpine ? [lo, (lo + hi) * 0.5, hi] : [lo, hi];
    for (const v of vs) {
      let wx = u * ax - v * ay;
      let wy = u * ay + v * ax;
      if (opts?.clampBounds) {
        wx = Math.max(0, Math.min(opts.clampBounds[0], wx));
        wy = Math.max(0, Math.min(opts.clampBounds[1], wy));
      }
      positions.push(wx, wy);
      uvs.push(wx, wy);
    }
  }

  for (let i = 0; i < count; i++) {
    for (let r = 0; r < rowsPerStation - 1; r++) {
      const a = i * rowsPerStation + r;
      const b = (i + 1) * rowsPerStation + r;
      const c = b + 1;
      const d = a + 1;
      if ((i + r) % 2 === 0) indices.push(a, b, c, a, c, d);
      else indices.push(a, b, d, b, c, d);
    }
  }
  // 拦截极端收窄或尖角产生的退化薄片（最小内角 < 10°），防止动画弯曲时翻面。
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
    const twiceArea = Math.abs((bx - ax) * (cy - ay) - (by - ay) * (cx - ax));
    if (twiceArea <= 1e-4) return null;
    const la = Math.hypot(bx - cx, by - cy);
    const lb = Math.hypot(cx - ax, cy - ay);
    const lc = Math.hypot(ax - bx, ay - by);
    if (la < 1e-6 || lb < 1e-6 || lc < 1e-6) return null;
    const cosA = Math.max(-1, Math.min(1, (lb * lb + lc * lc - la * la) / (2 * lb * lc)));
    const cosB = Math.max(-1, Math.min(1, (la * la + lc * lc - lb * lb) / (2 * la * lc)));
    const cosC = Math.max(-1, Math.min(1, (la * la + lb * lb - lc * lc) / (2 * la * lb)));
    const minAngDeg = Math.min(Math.acos(cosA), Math.acos(cosB), Math.acos(cosC)) * (180 / Math.PI);
    if (minAngDeg < 10) return null;
  }

  return { positions, uvs, indices };
}
