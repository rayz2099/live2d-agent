/**
 * Warp 变形器正/逆映射与 Bezier 编辑格烘焙。
 *
 * 正映射严格对齐 vendor/psd2live/runtime/src/warp.rs：
 * - [0, 1]^2 内支持双线性四边形（bilinear=true）或沿 (1,0)-(0,1) 对角线剖分三角形。
 * - [-2, 3]^2 越界区域使用扩展虚拟网格 + 三角重心外推。
 * - 更远区域使用四角平均仿射框架外推。
 */

interface AffineFrame {
  cx: number;
  cy: number;
  exx: number;
  exy: number;
  eyx: number;
  eyy: number;
}

function latticePoint(
  lattice: readonly number[],
  cols: number,
  c: number,
  r: number,
): [number, number] {
  const idx = (r * (cols + 1) + c) * 2;
  return [lattice[idx]!, lattice[idx + 1]!];
}

function buildAffineFrame(lattice: readonly number[], rows: number, cols: number): AffineFrame {
  const c00 = latticePoint(lattice, cols, 0, 0);
  const c10 = latticePoint(lattice, cols, cols, 0);
  const c01 = latticePoint(lattice, cols, 0, rows);
  const c11 = latticePoint(lattice, cols, cols, rows);
  return {
    cx: (c00[0] + c10[0] + c01[0] + c11[0]) / 4,
    cy: (c00[1] + c10[1] + c01[1] + c11[1]) / 4,
    exx: (c10[0] - c00[0] + (c11[0] - c01[0])) / 2,
    exy: (c10[1] - c00[1] + (c11[1] - c01[1])) / 2,
    eyx: (c01[0] - c00[0] + (c11[0] - c10[0])) / 2,
    eyy: (c01[1] - c00[1] + (c11[1] - c10[1])) / 2,
  };
}

function evalFrame(frame: AffineFrame, u: number, v: number): [number, number] {
  const du = u - 0.5;
  const dv = v - 0.5;
  return [
    frame.cx + du * frame.exx + dv * frame.eyx,
    frame.cy + du * frame.exy + dv * frame.eyy,
  ];
}

function triangleInterp(
  q00: [number, number],
  q10: [number, number],
  q01: [number, number],
  q11: [number, number],
  s: number,
  t: number,
): [number, number] {
  if (s + t <= 1) {
    return [
      q00[0] + s * (q10[0] - q00[0]) + t * (q01[0] - q00[0]),
      q00[1] + s * (q10[1] - q00[1]) + t * (q01[1] - q00[1]),
    ];
  }
  const us = 1 - s;
  const vt = 1 - t;
  return [
    q11[0] + us * (q01[0] - q11[0]) + vt * (q10[0] - q11[0]),
    q11[1] + us * (q01[1] - q11[1]) + vt * (q10[1] - q11[1]),
  ];
}

function bilinearInterp(
  q00: [number, number],
  q10: [number, number],
  q01: [number, number],
  q11: [number, number],
  s: number,
  t: number,
): [number, number] {
  const w00 = (1 - s) * (1 - t);
  const w10 = s * (1 - t);
  const w01 = (1 - s) * t;
  const w11 = s * t;
  return [
    w00 * q00[0] + w10 * q10[0] + w01 * q01[0] + w11 * q11[0],
    w00 * q00[1] + w10 * q10[1] + w01 * q01[1] + w11 * q11[1],
  ];
}

function virtualLine(i: number, n: number): number {
  if (i === 0) return -2;
  if (i === n + 2) return 3;
  return (i - 1) / n;
}

function virtualCell(x: number, n: number): number {
  if (x >= 3) return n + 1;
  let i = 0;
  while (i + 1 < n + 2 && virtualLine(i + 1, n) <= x) i++;
  return i;
}

/** 将归一化坐标 (u, v) 映射到父空间坐标。 */
export function warpTransformPoint(
  u: number,
  v: number,
  lattice: readonly number[],
  rows: number,
  cols: number,
  bilinear: boolean,
): [number, number] {
  if (rows <= 0 || cols <= 0) throw new Error('Warp rows/cols 必须为正整数');
  const stride = cols + 1;
  const expected = (rows + 1) * stride * 2;
  if (lattice.length < expected) {
    throw new Error(`Warp 控制点长度不足: 期望 ${expected}, 实际 ${lattice.length}`);
  }
  if (u >= 0 && u <= 1 && v >= 0 && v <= 1) {
    const fx = u * cols;
    const fy = v * rows;
    const i = fx >= cols ? cols - 1 : Math.floor(fx);
    const j = fy >= rows ? rows - 1 : Math.floor(fy);
    const s = fx - i;
    const t = fy - j;
    const row0 = j * stride + i;
    const i00 = row0 * 2;
    const i10 = (row0 + 1) * 2;
    const i01 = (row0 + stride) * 2;
    const i11 = (row0 + stride + 1) * 2;
    const x00 = lattice[i00]!, y00 = lattice[i00 + 1]!;
    const x10 = lattice[i10]!, y10 = lattice[i10 + 1]!;
    const x01 = lattice[i01]!, y01 = lattice[i01 + 1]!;
    const x11 = lattice[i11]!, y11 = lattice[i11 + 1]!;
    if (bilinear) {
      const os = 1 - s;
      const ot = 1 - t;
      const w00 = os * ot, w10 = s * ot, w01 = os * t, w11 = s * t;
      return [w00 * x00 + w10 * x10 + w01 * x01 + w11 * x11, w00 * y00 + w10 * y10 + w01 * y01 + w11 * y11];
    }
    if (s + t <= 1) {
      return [x00 + s * (x10 - x00) + t * (x01 - x00), y00 + s * (y10 - y00) + t * (y01 - y00)];
    }
    const us = 1 - s;
    const vt = 1 - t;
    return [x11 + us * (x01 - x11) + vt * (x10 - x11), y11 + us * (y01 - y11) + vt * (y10 - y11)];
  }
  const frame = buildAffineFrame(lattice, rows, cols);
  if (u < -2 || u > 3 || v < -2 || v > 3) {
    return evalFrame(frame, u, v);
  }
  const ci = virtualCell(u, cols);
  const ri = virtualCell(v, rows);
  const vPt = (c: number, r: number): [number, number] => {
    if (c >= 1 && c <= cols + 1 && r >= 1 && r <= rows + 1) {
      return latticePoint(lattice, cols, c - 1, r - 1);
    }
    return evalFrame(frame, virtualLine(c, cols), virtualLine(r, rows));
  };
  const u0 = virtualLine(ci, cols);
  const u1 = virtualLine(ci + 1, cols);
  const v0 = virtualLine(ri, rows);
  const v1 = virtualLine(ri + 1, rows);
  const s = (u - u0) / (u1 - u0);
  const t = (v - v0) / (v1 - v0);
  return triangleInterp(vPt(ci, ri), vPt(ci + 1, ri), vPt(ci, ri + 1), vPt(ci + 1, ri + 1), s, t);
}

/** 批量原地将 interleaved 局部坐标 (u,v) 映射到父空间坐标，避免每顶点分配 [x,y] 临时数组。 */
export function warpTransformPointsInPlace(
  coords: number[],
  lattice: readonly number[],
  rows: number,
  cols: number,
  bilinear: boolean,
): void {
  if (coords.length === 0) return;
  if (rows <= 0 || cols <= 0) throw new Error('Warp rows/cols 必须为正整数');
  const stride = cols + 1;
  const expected = (rows + 1) * stride * 2;
  if (lattice.length < expected) {
    throw new Error(`Warp 控制点长度不足: 期望 ${expected}, 实际 ${lattice.length}`);
  }
  let frame: AffineFrame | null = null;
  for (let p = 0; p < coords.length; p += 2) {
    const u = coords[p]!;
    const v = coords[p + 1]!;
    if (u >= 0 && u <= 1 && v >= 0 && v <= 1) {
      const fx = u * cols;
      const fy = v * rows;
      const i = fx >= cols ? cols - 1 : Math.floor(fx);
      const j = fy >= rows ? rows - 1 : Math.floor(fy);
      const s = fx - i;
      const t = fy - j;
      const row0 = j * stride + i;
      const i00 = row0 * 2;
      const i10 = (row0 + 1) * 2;
      const i01 = (row0 + stride) * 2;
      const i11 = (row0 + stride + 1) * 2;
      const x00 = lattice[i00]!, y00 = lattice[i00 + 1]!;
      const x10 = lattice[i10]!, y10 = lattice[i10 + 1]!;
      const x01 = lattice[i01]!, y01 = lattice[i01 + 1]!;
      const x11 = lattice[i11]!, y11 = lattice[i11 + 1]!;
      if (bilinear) {
        const os = 1 - s;
        const ot = 1 - t;
        const w00 = os * ot, w10 = s * ot, w01 = os * t, w11 = s * t;
        coords[p] = w00 * x00 + w10 * x10 + w01 * x01 + w11 * x11;
        coords[p + 1] = w00 * y00 + w10 * y10 + w01 * y01 + w11 * y11;
      } else if (s + t <= 1) {
        coords[p] = x00 + s * (x10 - x00) + t * (x01 - x00);
        coords[p + 1] = y00 + s * (y10 - y00) + t * (y01 - y00);
      } else {
        const us = 1 - s;
        const vt = 1 - t;
        coords[p] = x11 + us * (x01 - x11) + vt * (x10 - x11);
        coords[p + 1] = y11 + us * (y01 - y11) + vt * (y10 - y11);
      }
      continue;
    }
    if (!frame) frame = buildAffineFrame(lattice, rows, cols);
    if (u < -2 || u > 3 || v < -2 || v > 3) {
      const du = u - 0.5;
      const dv = v - 0.5;
      coords[p] = frame.cx + du * frame.exx + dv * frame.eyx;
      coords[p + 1] = frame.cy + du * frame.exy + dv * frame.eyy;
      continue;
    }
    const mapped = warpTransformPoint(u, v, lattice, rows, cols, bilinear);
    coords[p] = mapped[0];
    coords[p + 1] = mapped[1];
  }
}

function pickInitialUv(
  px: number,
  py: number,
  lattice: readonly number[],
  rows: number,
  cols: number,
): [number, number] {
  let bestDist = Infinity;
  let bestU = 0.5;
  let bestV = 0.5;
  for (let r = 0; r <= rows; r++) {
    for (let c = 0; c <= cols; c++) {
      const pt = latticePoint(lattice, cols, c, r);
      const dx = pt[0] - px;
      const dy = pt[1] - py;
      const d = dx * dx + dy * dy;
      if (d < bestDist) {
        bestDist = d;
        bestU = c / cols;
        bestV = r / rows;
      }
    }
  }
  const frame = buildAffineFrame(lattice, rows, cols);
  const det = frame.exx * frame.eyy - frame.exy * frame.eyx;
  if (Math.abs(det) > 1e-12) {
    const rx = px - frame.cx;
    const ry = py - frame.cy;
    const au = (rx * frame.eyy - ry * frame.eyx) / det + 0.5;
    const av = (frame.exx * ry - frame.exy * rx) / det + 0.5;
    if (au < -0.25 || au > 1.25 || av < -0.25 || av > 1.25) {
      return [au, av];
    }
  }
  return [bestU, bestV];
}

/**
 * 阻尼牛顿-拉夫逊逆映射：由父空间坐标 (px, py) 反解 Warp 局部坐标 (u, v)。
 * 用于视口中直接拖拽 Warp 子顶点时的屏幕坐标回投。
 */
export function warpInversePoint(
  px: number,
  py: number,
  lattice: readonly number[],
  rows: number,
  cols: number,
  bilinear: boolean,
  initialU?: number,
  initialV?: number,
): [number, number] {
  const start = initialU !== undefined && initialV !== undefined
    ? ([initialU, initialV] as [number, number])
    : pickInitialUv(px, py, lattice, rows, cols);
  let u = start[0];
  let v = start[1];
  const eps = 1e-5;
  const maxIter = 32;
  for (let iter = 0; iter < maxIter; iter++) {
    const cur = warpTransformPoint(u, v, lattice, rows, cols, bilinear);
    const ex = cur[0] - px;
    const ey = cur[1] - py;
    const err2 = ex * ex + ey * ey;
    if (err2 < 1e-12) break;
    const pu = warpTransformPoint(u + eps, v, lattice, rows, cols, bilinear);
    const pv = warpTransformPoint(u, v + eps, lattice, rows, cols, bilinear);
    const j00 = (pu[0] - cur[0]) / eps;
    const j10 = (pu[1] - cur[1]) / eps;
    const j01 = (pv[0] - cur[0]) / eps;
    const j11 = (pv[1] - cur[1]) / eps;
    const det = j00 * j11 - j01 * j10;
    if (Math.abs(det) < 1e-12) break;
    const du = -(j11 * ex - j01 * ey) / det;
    const dv = -(-j10 * ex + j00 * ey) / det;
    let alpha = 1;
    let accepted = false;
    while (alpha >= 1 / 64) {
      const nu = u + du * alpha;
      const nv = v + dv * alpha;
      const next = warpTransformPoint(nu, nv, lattice, rows, cols, bilinear);
      const nx = next[0] - px;
      const ny = next[1] - py;
      if (nx * nx + ny * ny < err2) {
        u = nu;
        v = nv;
        accepted = true;
        break;
      }
      alpha *= 0.5;
    }
    if (!accepted) break;
  }
  return [u, v];
}

function cubicBernstein(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const s = 1 - t;
  return s * s * s * p0 + 3 * s * s * t * p1 + 3 * s * t * t * p2 + t * t * t * p3;
}

function bernsteinBasis(n: number, i: number, t: number): number {
  let coeff = 1;
  for (let k = 1; k <= i; k++) {
    coeff = (coeff * (n - k + 1)) / k;
  }
  return coeff * Math.pow(t, i) * Math.pow(1 - t, n - i);
}

/**
 * 将编辑态 Bezier 控制网烘焙为运行时转换格 lattice ((cols+1)*(rows+1)*2)。
 * 支持两种规范布局：
 * 1. 分段三次 Bezier 控制网：点数为 (3*bCols+1)*(3*bRows+1)（Cubism Editor 语义）。
 * 2. 整体张量积 Bernstein 曲面：点数为 (bCols+1)*(bRows+1)。
 */
export function bakeBezierToLattice(
  bezierPoints: readonly number[],
  bCols: number,
  bRows: number,
  cols: number,
  rows: number,
): number[] {
  if (bCols <= 0 || bRows <= 0 || cols <= 0 || rows <= 0) {
    throw new Error('Bezier 烘焙参数 bCols/bRows/cols/rows 必须为正整数');
  }
  const piecewiseStride = 3 * bCols + 1;
  const piecewiseCount = piecewiseStride * (3 * bRows + 1) * 2;
  const tensorCount = (bCols + 1) * (bRows + 1) * 2;
  const out = new Array<number>((cols + 1) * (rows + 1) * 2);

  if (bezierPoints.length === piecewiseCount) {
    for (let r = 0; r <= rows; r++) {
      const v = r / rows;
      const gv = v * bRows;
      const br = Math.min(Math.floor(gv), bRows - 1);
      const tv = gv - br;
      for (let c = 0; c <= cols; c++) {
        const u = c / cols;
        const gu = u * bCols;
        const bc = Math.min(Math.floor(gu), bCols - 1);
        const tu = gu - bc;
        let rx = 0;
        let ry = 0;
        const rowValsX = [0, 0, 0, 0];
        const rowValsY = [0, 0, 0, 0];
        for (let jr = 0; jr < 4; jr++) {
          const gy = br * 3 + jr;
          const x0 = bezierPoints[(gy * piecewiseStride + bc * 3 + 0) * 2]!;
          const y0 = bezierPoints[(gy * piecewiseStride + bc * 3 + 0) * 2 + 1]!;
          const x1 = bezierPoints[(gy * piecewiseStride + bc * 3 + 1) * 2]!;
          const y1 = bezierPoints[(gy * piecewiseStride + bc * 3 + 1) * 2 + 1]!;
          const x2 = bezierPoints[(gy * piecewiseStride + bc * 3 + 2) * 2]!;
          const y2 = bezierPoints[(gy * piecewiseStride + bc * 3 + 2) * 2 + 1]!;
          const x3 = bezierPoints[(gy * piecewiseStride + bc * 3 + 3) * 2]!;
          const y3 = bezierPoints[(gy * piecewiseStride + bc * 3 + 3) * 2 + 1]!;
          rowValsX[jr] = cubicBernstein(x0, x1, x2, x3, tu);
          rowValsY[jr] = cubicBernstein(y0, y1, y2, y3, tu);
        }
        rx = cubicBernstein(rowValsX[0]!, rowValsX[1]!, rowValsX[2]!, rowValsX[3]!, tv);
        ry = cubicBernstein(rowValsY[0]!, rowValsY[1]!, rowValsY[2]!, rowValsY[3]!, tv);
        const oi = (r * (cols + 1) + c) * 2;
        out[oi] = rx;
        out[oi + 1] = ry;
      }
    }
    return out;
  }

  if (bezierPoints.length === tensorCount) {
    const stride = bCols + 1;
    for (let r = 0; r <= rows; r++) {
      const v = r / rows;
      for (let c = 0; c <= cols; c++) {
        const u = c / cols;
        let rx = 0;
        let ry = 0;
        for (let br = 0; br <= bRows; br++) {
          const bv = bernsteinBasis(bRows, br, v);
          for (let bc = 0; bc <= bCols; bc++) {
            const w = bv * bernsteinBasis(bCols, bc, u);
            const idx = (br * stride + bc) * 2;
            rx += bezierPoints[idx]! * w;
            ry += bezierPoints[idx + 1]! * w;
          }
        }
        const oi = (r * (cols + 1) + c) * 2;
        out[oi] = rx;
        out[oi + 1] = ry;
      }
    }
    return out;
  }

  throw new Error(
    `bezierPoints 长度 ${bezierPoints.length} 无效：期望 ${piecewiseCount}（分段三次）或 ${tensorCount}（张量积）`,
  );
}
