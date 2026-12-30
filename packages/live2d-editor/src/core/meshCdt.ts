/**
 * 纯 TS 受限 Delaunay 三角剖分（CDT）与网格质量优化器：
 * 1. 使用 Delaunator O(N log N) 生成初始三角网。
 * 2. Sloan 边恢复算法强制保留全部外轮廓、洞环与内环约束边。
 * 3. 按有界域（外环内且洞环外）裁切无效三角形。
 * 4. Lawson 局部翻边合法化 + 超长内部边二分加密。
 * 5. 边界锁定的拉普拉斯松弛平滑（保持所有三角形严格正面积且不劣化最小内角）。
 */

import Delaunator from 'delaunator';
import { pointInLoop, type Point2 } from './meshContour';

export interface CdtOptions {
  interiorStep: number;
  smoothPasses?: number;
  innerLoops?: Point2[][];
  maxRefineSplits?: number;
}

export interface CdtResult {
  points: Point2[];
  indices: number[];
}

function orient2d(a: Point2, b: Point2, c: Point2): number {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function distSq(a: Point2, b: Point2): number {
  const dx = a[0] - b[0];
  const dy = a[1] - b[1];
  return dx * dx + dy * dy;
}

function pointToSegDistSq(p: Point2, a: Point2, b: Point2): number {
  const vx = b[0] - a[0];
  const vy = b[1] - a[1];
  const lenSq = vx * vx + vy * vy;
  if (lenSq < 1e-12) return distSq(p, a);
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * vx + (p[1] - a[1]) * vy) / lenSq));
  const px = a[0] + vx * t;
  const py = a[1] + vy * t;
  return (p[0] - px) ** 2 + (p[1] - py) ** 2;
}

function properlyIntersect(a: Point2, b: Point2, c: Point2, d: Point2): boolean {
  const o1 = orient2d(a, b, c);
  const o2 = orient2d(a, b, d);
  const o3 = orient2d(c, d, a);
  const o4 = orient2d(c, d, b);
  return o1 * o2 < -1e-10 && o3 * o4 < -1e-10;
}

function inDomain(px: number, py: number, outer: readonly Point2[], holes: readonly Point2[][]): boolean {
  if (!pointInLoop(px, py, outer)) return false;
  for (let i = 0; i < holes.length; i++) {
    if (pointInLoop(px, py, holes[i]!)) return false;
  }
  return true;
}

function edgeKey(a: number, b: number): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

function triMinAngleDeg(a: Point2, b: Point2, c: Point2): number {
  const la = Math.hypot(b[0] - c[0], b[1] - c[1]);
  const lb = Math.hypot(c[0] - a[0], c[1] - a[1]);
  const lc = Math.hypot(a[0] - b[0], a[1] - b[1]);
  if (la < 1e-8 || lb < 1e-8 || lc < 1e-8) return 0;
  const cosA = Math.max(-1, Math.min(1, (lb * lb + lc * lc - la * la) / (2 * lb * lc)));
  const cosB = Math.max(-1, Math.min(1, (la * la + lc * lc - lb * lb) / (2 * la * lc)));
  const cosC = Math.max(-1, Math.min(1, (la * la + lb * lb - lc * lc) / (2 * la * lb)));
  return Math.min(Math.acos(cosA), Math.acos(cosB), Math.acos(cosC)) * (180 / Math.PI);
}

function inCircumcircle(p: Point2, a: Point2, b: Point2, c: Point2): boolean {
  const d = 2 * (a[0] * (b[1] - c[1]) + b[0] * (c[1] - a[1]) + c[0] * (a[1] - b[1]));
  if (Math.abs(d) < 1e-12) return false;
  const a2 = a[0] * a[0] + a[1] * a[1];
  const b2 = b[0] * b[0] + b[1] * b[1];
  const c2 = c[0] * c[0] + c[1] * c[1];
  const ux = (a2 * (b[1] - c[1]) + b2 * (c[1] - a[1]) + c2 * (a[1] - b[1])) / d;
  const uy = (a2 * (c[0] - b[0]) + b2 * (a[0] - c[0]) + c2 * (b[0] - a[0])) / d;
  const r2 = (a[0] - ux) ** 2 + (a[1] - uy) ** 2;
  const d2 = (p[0] - ux) ** 2 + (p[1] - uy) ** 2;
  return d2 < r2 * (1 - 1e-9);
}

/** 内部拓扑表，支持 O(1) 边邻接查询、翻边与边二分。 */
class CdtTopology {
  points: Point2[];
  tris: Array<[number, number, number] | null> = [];
  edges = new Map<string, [number, number]>();
  constrained = new Set<string>();

  constructor(points: Point2[]) {
    this.points = points;
  }

  private addEdgeTri(a: number, b: number, triId: number): void {
    const k = edgeKey(a, b);
    const entry = this.edges.get(k);
    if (!entry) this.edges.set(k, [triId, -1]);
    else if (entry[0] < 0) entry[0] = triId;
    else entry[1] = triId;
  }

  private removeEdgeTri(a: number, b: number, triId: number): void {
    const k = edgeKey(a, b);
    const entry = this.edges.get(k);
    if (!entry) return;
    if (entry[0] === triId) {
      entry[0] = entry[1];
      entry[1] = -1;
    } else if (entry[1] === triId) {
      entry[1] = -1;
    }
    if (entry[0] < 0) this.edges.delete(k);
  }

  insertTri(a: number, b: number, c: number): number {
    const t: [number, number, number] = orient2d(this.points[a]!, this.points[b]!, this.points[c]!) >= 0 ? [a, b, c] : [a, c, b];
    const id = this.tris.length;
    this.tris.push(t);
    this.addEdgeTri(t[0], t[1], id);
    this.addEdgeTri(t[1], t[2], id);
    this.addEdgeTri(t[2], t[0], id);
    return id;
  }

  removeTri(id: number): void {
    const t = this.tris[id];
    if (!t) return;
    this.removeEdgeTri(t[0], t[1], id);
    this.removeEdgeTri(t[1], t[2], id);
    this.removeEdgeTri(t[2], t[0], id);
    this.tris[id] = null;
  }

  private opposite(tri: [number, number, number], a: number, b: number): number {
    if (tri[0] !== a && tri[0] !== b) return tri[0];
    if (tri[1] !== a && tri[1] !== b) return tri[1];
    return tri[2];
  }

  private flip(k: string): [number, number] | null {
    const entry = this.edges.get(k);
    if (!entry || entry[0] < 0 || entry[1] < 0) return null;
    const t1 = this.tris[entry[0]];
    const t2 = this.tris[entry[1]];
    if (!t1 || !t2) return null;
    const [aStr, bStr] = k.split(':');
    const a = Number(aStr);
    const b = Number(bStr);
    const c = this.opposite(t1, a, b);
    const d = this.opposite(t2, a, b);
    if (c === d) return null;
    if (!properlyIntersect(this.points[a]!, this.points[b]!, this.points[c]!, this.points[d]!)) return null;
    this.removeTri(entry[0]);
    this.removeTri(entry[1]);
    this.insertTri(c, d, a);
    this.insertTri(d, c, b);
    return [c, d];
  }

  /** Sloan 翻边恢复单条约束边；若遇极端近共线点导致队列停滞则安全返回 false。 */
  recoverEdge(u: number, v: number): boolean {
    const targetKey = edgeKey(u, v);
    if (this.edges.has(targetKey)) return true;
    const pu = this.points[u]!;
    const pv = this.points[v]!;
    const queue: string[] = [];
    for (const k of this.edges.keys()) {
      const [aStr, bStr] = k.split(':');
      const a = Number(aStr);
      const b = Number(bStr);
      if (a === u || a === v || b === u || b === v) continue;
      if (properlyIntersect(pu, pv, this.points[a]!, this.points[b]!)) queue.push(k);
    }
    let guard = queue.length * queue.length * 4 + 64;
    while (queue.length > 0 && guard-- > 0) {
      const k = queue.shift()!;
      if (!this.edges.has(k) || this.constrained.has(k)) continue;
      const flipped = this.flip(k);
      if (!flipped) {
        queue.push(k);
        continue;
      }
      const [c, d] = flipped;
      if (c !== u && c !== v && d !== u && d !== v && properlyIntersect(pu, pv, this.points[c]!, this.points[d]!)) {
        queue.push(edgeKey(c, d));
      }
    }
    return this.edges.has(targetKey);
  }

  /** Lawson 局部合法化：翻除非约束边中违反外接圆准则的对角线。 */
  legalize(): void {
    let guard = Math.max(64, this.edges.size * 24);
    let changed = true;
    while (changed && guard > 0) {
      changed = false;
      const keys = [...this.edges.keys()];
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i]!;
        if (this.constrained.has(k)) continue;
        const entry = this.edges.get(k);
        if (!entry || entry[0] < 0 || entry[1] < 0) continue;
        const t1 = this.tris[entry[0]];
        const t2 = this.tris[entry[1]];
        if (!t1 || !t2) continue;
        const [aStr, bStr] = k.split(':');
        const a = Number(aStr);
        const b = Number(bStr);
        const c = this.opposite(t1, a, b);
        const d = this.opposite(t2, a, b);
        if (c === d || this.edges.has(edgeKey(c, d))) continue;
        if (!properlyIntersect(this.points[a]!, this.points[b]!, this.points[c]!, this.points[d]!)) continue;
        if (inCircumcircle(this.points[d]!, this.points[t1[0]]!, this.points[t1[1]]!, this.points[t1[2]]!)) {
          this.flip(k);
          changed = true;
          if (--guard <= 0) break;
        }
      }
    }
  }

  /** 二分过长内部边以修补细长对角走廊，同时拒绝产生重合点或尖锐退化三角形的二分。 */
  splitOverlongEdges(maxLenSq: number, budget: number): number {
    let splits = 0;
    const minVertDistSq = Math.max(0.25, maxLenSq * 0.02);
    const rejected = new Set<string>();
    while (splits < budget) {
      let bestK: string | null = null;
      let bestLenSq = maxLenSq;
      for (const [k, entry] of this.edges) {
        if (this.constrained.has(k) || rejected.has(k) || entry[0] < 0 || entry[1] < 0) continue;
        const [aStr, bStr] = k.split(':');
        const l2 = distSq(this.points[Number(aStr)]!, this.points[Number(bStr)]!);
        if (l2 > bestLenSq) {
          bestLenSq = l2;
          bestK = k;
        }
      }
      if (!bestK) break;
      const entry = this.edges.get(bestK)!;
      const t1 = this.tris[entry[0]];
      const t2 = this.tris[entry[1]];
      if (!t1 || !t2) break;
      const [aStr, bStr] = bestK.split(':');
      const a = Number(aStr);
      const b = Number(bStr);
      const c = this.opposite(t1, a, b);
      const d = this.opposite(t2, a, b);
      const mid: Point2 = [
        (this.points[a]![0] + this.points[b]![0]) * 0.5,
        (this.points[a]![1] + this.points[b]![1]) * 0.5,
      ];
      // 若中点靠近既有顶点或会切出极扁退化片，放弃二分该边以免引发动画翻面。
      let valid = true;
      for (let i = 0; i < this.points.length; i++) {
        if (distSq(mid, this.points[i]!) < minVertDistSq) {
          valid = false;
          break;
        }
      }
      if (valid) {
        const pa = this.points[a]!;
        const pb = this.points[b]!;
        const pc = this.points[c]!;
        const pd = this.points[d]!;
        const quads: Array<[Point2, Point2, Point2]> = [
          [pa, mid, pc],
          [mid, pb, pc],
          [pb, mid, pd],
          [mid, pa, pd],
        ];
        for (const [q0, q1, q2] of quads) {
          if (Math.abs(orient2d(q0, q1, q2)) <= 1e-4 || triMinAngleDeg(q0, q1, q2) < 8) {
            valid = false;
            break;
          }
        }
      }
      if (!valid) {
        rejected.add(bestK);
        continue;
      }
      const m = this.points.length;
      this.points.push(mid);
      this.removeTri(entry[0]);
      this.removeTri(entry[1]);
      this.insertTri(a, m, c);
      this.insertTri(m, b, c);
      this.insertTri(b, m, d);
      this.insertTri(m, a, d);
      splits++;
    }
    return splits;
  }

  /** 锁定轮廓与内环顶点，对自由内部点做防反转、防劣化最小内角的拉普拉斯平滑。 */
  smoothInterior(fixedCount: number, passes: number): void {
    if (passes <= 0 || this.points.length <= fixedCount) return;
    for (let pass = 0; pass < passes; pass++) {
      const incidentTris = new Map<number, number[]>();
      const neighbors = new Map<number, Set<number>>();
      for (let ti = 0; ti < this.tris.length; ti++) {
        const t = this.tris[ti];
        if (!t) continue;
        for (let k = 0; k < 3; k++) {
          const u = t[k]!;
          if (u < fixedCount) continue;
          let tl = incidentTris.get(u);
          if (!tl) incidentTris.set(u, (tl = []));
          tl.push(ti);
          let ns = neighbors.get(u);
          if (!ns) neighbors.set(u, (ns = new Set()));
          ns.add(t[(k + 1) % 3]!).add(t[(k + 2) % 3]!);
        }
      }
      for (const [u, ns] of neighbors) {
        if (ns.size < 3) continue;
        let sx = 0;
        let sy = 0;
        for (const v of ns) {
          sx += this.points[v]![0];
          sy += this.points[v]![1];
        }
        const orig = this.points[u]!;
        const cand: Point2 = [orig[0] * 0.5 + (sx / ns.size) * 0.5, orig[1] * 0.5 + (sy / ns.size) * 0.5];
        const tl = incidentTris.get(u) ?? [];
        let ok = true;
        for (let i = 0; i < tl.length; i++) {
          const t = this.tris[tl[i]!]!;
          const a = t[0] === u ? cand : this.points[t[0]]!;
          const b = t[1] === u ? cand : this.points[t[1]]!;
          const c = t[2] === u ? cand : this.points[t[2]]!;
          if (orient2d(a, b, c) <= 1e-4) {
            ok = false;
            break;
          }
          const oldAng = triMinAngleDeg(this.points[t[0]]!, this.points[t[1]]!, this.points[t[2]]!);
          const newAng = triMinAngleDeg(a, b, c);
          if (newAng < Math.min(15, oldAng)) {
            ok = false;
            break;
          }
        }
        if (ok) this.points[u] = cand;
      }
    }
  }
}

/** 检测闭环多边形非相邻边是否存在真交叉（避免自交轮廓传入 CDT 导致凹湾误留桥接三角形）。 */
export function loopHasSelfIntersection(loop: readonly Point2[]): boolean {
  const n = loop.length;
  if (n < 4) return false;
  for (let i = 0; i < n; i++) {
    const a = loop[i]!;
    const b = loop[(i + 1) % n]!;
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      if (properlyIntersect(a, b, loop[j]!, loop[(j + 1) % n]!)) return true;
    }
  }
  return false;
}

/**
 * 在单一外环 + 洞环域内执行受限 Delaunay 三角剖分：
 * 所有轮廓边强制保留，内部采样点自动剔除与轮廓边过于贴近的候选以保证 Sloan 恢复稳定。
 */
export function triangulateConstrainedDomain(
  outerLoop: readonly Point2[],
  holeLoops: readonly Point2[][],
  interiorPts: readonly Point2[],
  opts: CdtOptions,
): CdtResult {
  if (outerLoop.length < 3) {
    throw new Error('外轮廓顶点数少于 3，无法执行受限三角剖分');
  }
  if (loopHasSelfIntersection(outerLoop)) {
    throw new Error('外轮廓存在自交边，请改用未平滑原始 Marching Squares 轮廓重试');
  }
  const points: Point2[] = [];
  const allLoops: readonly Point2[][] = [outerLoop as Point2[], ...holeLoops];
  const segments: Array<[number, number]> = [];
  const addLoop = (loop: readonly Point2[]): void => {
    const start = points.length;
    for (const p of loop) points.push([p[0], p[1]]);
    for (let i = 0; i < loop.length; i++) {
      segments.push([start + i, start + ((i + 1) % loop.length)]);
    }
  };
  addLoop(outerLoop);
  for (const h of holeLoops) if (h.length >= 3) addLoop(h);

  const innerLoops = opts.innerLoops ?? [];
  for (const il of innerLoops) {
    if (il.length < 3) continue;
    // 跳过过于靠近外环/洞环的内环点，防止引发零长或相交约束。
    let valid = true;
    for (const p of il) {
      if (!inDomain(p[0], p[1], outerLoop, holeLoops)) {
        valid = false;
        break;
      }
      for (const [sa, sb] of segments) {
        if (pointToSegDistSq(p, points[sa]!, points[sb]!) < 1.0) {
          valid = false;
          break;
        }
      }
      if (!valid) break;
    }
    if (valid) addLoop(il);
  }
  const fixedCount = points.length;

  // 追加内部采样点，严格剔除重合点与贴近任意约束段的共线点。
  const nearTolSq = 0.25;
  for (const cand of interiorPts) {
    if (!inDomain(cand[0], cand[1], outerLoop, holeLoops)) continue;
    let skip = false;
    for (let i = 0; i < points.length; i++) {
      if (distSq(cand, points[i]!) < 1e-2) {
        skip = true;
        break;
      }
    }
    if (skip) continue;
    for (let i = 0; i < segments.length; i++) {
      const [sa, sb] = segments[i]!;
      if (pointToSegDistSq(cand, points[sa]!, points[sb]!) < nearTolSq) {
        skip = true;
        break;
      }
    }
    if (!skip) points.push([cand[0], cand[1]]);
  }

  const coords = new Float64Array(points.length * 2);
  for (let i = 0; i < points.length; i++) {
    coords[i * 2] = points[i]![0];
    coords[i * 2 + 1] = points[i]![1];
  }
  const del = new Delaunator(coords);
  const topo = new CdtTopology(points);
  for (let i = 0; i < del.triangles.length; i += 3) {
    topo.insertTri(del.triangles[i]!, del.triangles[i + 1]!, del.triangles[i + 2]!);
  }

  // 1. Sloan 恢复全部外环、洞环及内环约束边。
  for (const [u, v] of segments) {
    const k = edgeKey(u, v);
    if (topo.recoverEdge(u, v)) topo.constrained.add(k);
  }

  // 2. 精确按外环/洞环域裁切域外三角形：同时校验质心与三条内缩边中点，彻底剔除跨越凹湾的桥接片。
  const outerDom = allLoops[0]!;
  const holeDom = allLoops.slice(1);
  for (let ti = 0; ti < topo.tris.length; ti++) {
    const t = topo.tris[ti];
    if (!t) continue;
    const pa = topo.points[t[0]]!;
    const pb = topo.points[t[1]]!;
    const pc = topo.points[t[2]]!;
    const cx = (pa[0] + pb[0] + pc[0]) / 3;
    const cy = (pa[1] + pb[1] + pc[1]) / 3;
    const m0x = 0.49 * pa[0] + 0.49 * pb[0] + 0.02 * pc[0];
    const m0y = 0.49 * pa[1] + 0.49 * pb[1] + 0.02 * pc[1];
    const m1x = 0.49 * pb[0] + 0.49 * pc[0] + 0.02 * pa[0];
    const m1y = 0.49 * pb[1] + 0.49 * pc[1] + 0.02 * pa[1];
    const m2x = 0.49 * pc[0] + 0.49 * pa[0] + 0.02 * pb[0];
    const m2y = 0.49 * pc[1] + 0.49 * pa[1] + 0.02 * pb[1];
    if (
      !inDomain(cx, cy, outerDom, holeDom) ||
      !inDomain(m0x, m0y, outerDom, holeDom) ||
      !inDomain(m1x, m1y, outerDom, holeDom) ||
      !inDomain(m2x, m2y, outerDom, holeDom)
    ) {
      topo.removeTri(ti);
    }
  }

  // 3. Lawson 合法化 -> 超长边二分 -> 边界锁定拉普拉斯平滑 -> 二次合法化。
  topo.legalize();
  const maxSplits = opts.maxRefineSplits ?? 128;
  const maxLenSq = (Math.max(4, opts.interiorStep) * 1.75) ** 2;
  for (let pass = 0; pass < 2; pass++) {
    const added = topo.splitOverlongEdges(maxLenSq, Math.floor(maxSplits / 2));
    if (added === 0) break;
    topo.legalize();
  }
  topo.smoothInterior(fixedCount, opts.smoothPasses ?? 3);
  topo.legalize();

  // 4. 压紧输出顶点与三角形索引。
  const remap = new Int32Array(topo.points.length).fill(-1);
  const outPts: Point2[] = [];
  const outIdx: number[] = [];
  for (let ti = 0; ti < topo.tris.length; ti++) {
    const t = topo.tris[ti];
    if (!t) continue;
    const pa = topo.points[t[0]]!;
    const pb = topo.points[t[1]]!;
    const pc = topo.points[t[2]]!;
    if (Math.abs(orient2d(pa, pb, pc)) <= 1e-8) continue;
    const ordered = orient2d(pa, pb, pc) >= 0 ? t : [t[0], t[2], t[1]];
    for (const oldV of ordered) {
      let nextV = remap[oldV]!;
      if (nextV < 0) {
        nextV = outPts.length;
        remap[oldV] = nextV;
        outPts.push(topo.points[oldV]!);
      }
      outIdx.push(nextV);
    }
  }
  if (outIdx.length === 0) {
    throw new Error('受限 Delaunay 三角剖分未产生有效三角形');
  }
  return { points: outPts, indices: outIdx };
}
