/**
 * 特征点相似变换预配准与 OpenCV 形态学算子（基于 Apache-2.0 `@techstark/opencv-js`）。
 *
 * 为何独立封装：
 * 1. 多模态生图或拆层模型返回图层偶发 1.05x–2.9x 缩放与平移漂移，直接差分会产生假轮廓与重影；
 * 2. 使用 OpenCV WASM 的 ORB + BFMatcher + 确定性 2 点 RANSAC 拟合 4-DOF 相似变换，
 *    并在 float32 预乘 Alpha 空间执行 warpAffine(INTER_CUBIC) 杜绝透明边缘黑晕；
 * 3. 同时复用 OpenCV connectedComponentsWithStats / erode / dilate 服务后发覆盖专检。
 */
import type { RgbaBuffer } from "./types";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type CvModule = any;

export interface SimilarityTransform {
  /** 矩阵 [[a, -b, tx], [b, a, ty]]，将候选图层坐标映射到参考原画坐标。 */
  a: number;
  b: number;
  tx: number;
  ty: number;
  scale: number;
  angleDeg: number;
  inliers: number;
  skipped: boolean;
}

export interface RegisterResult {
  rgba: RgbaBuffer;
  transform: SimilarityTransform | null;
  warped: boolean;
}

let cvPromise: Promise<CvModule> | null = null;

/** 懒加载并缓存 `@techstark/opencv-js` WASM 运行时，避免拖慢服务启动。 */
export function loadOpenCv(): Promise<CvModule> {
  if (!cvPromise) {
    cvPromise = (async () => {
      const mod = await import("@techstark/opencv-js");
      const raw = (mod as { default?: CvModule }).default ?? mod;
      if (raw && typeof raw.then === "function") return await raw;
      if (raw && typeof raw.Mat === "function") return raw;
      return await new Promise<CvModule>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("OpenCV WASM 初始化超时")), 15_000);
        raw.onRuntimeInitialized = () => {
          clearTimeout(timer);
          resolve(raw);
        };
      });
    })().catch((err) => {
      cvPromise = null;
      throw err;
    });
  }
  return cvPromise;
}

interface Pt2 {
  x: number;
  y: number;
}

function solveSimilarity2Pt(p0: Pt2, p1: Pt2, q0: Pt2, q1: Pt2): { a: number; b: number; tx: number; ty: number } | null {
  const dxp = p1.x - p0.x;
  const dyp = p1.y - p0.y;
  const denom = dxp * dxp + dyp * dyp;
  if (denom < 4) return null;
  const dxq = q1.x - q0.x;
  const dyq = q1.y - q0.y;
  const a = (dxp * dxq + dyp * dyq) / denom;
  const b = (dxp * dyq - dyp * dxq) / denom;
  const tx = q0.x - (a * p0.x - b * p0.y);
  const ty = q0.y - (b * p0.x + a * p0.y);
  return { a, b, tx, ty };
}

function fitSimilarityLs(src: Pt2[], dst: Pt2[]): { a: number; b: number; tx: number; ty: number } | null {
  const n = src.length;
  if (n < 2) return null;
  let mx = 0;
  let my = 0;
  let ux = 0;
  let uy = 0;
  for (let i = 0; i < n; i++) {
    mx += src[i]!.x;
    my += src[i]!.y;
    ux += dst[i]!.x;
    uy += dst[i]!.y;
  }
  mx /= n;
  my /= n;
  ux /= n;
  uy /= n;
  let denom = 0;
  let numA = 0;
  let numB = 0;
  for (let i = 0; i < n; i++) {
    const px = src[i]!.x - mx;
    const py = src[i]!.y - my;
    const qx = dst[i]!.x - ux;
    const qy = dst[i]!.y - uy;
    denom += px * px + py * py;
    numA += px * qx + py * qy;
    numB += px * qy - py * qx;
  }
  if (denom < 1e-6) return null;
  const a = numA / denom;
  const b = numB / denom;
  const tx = ux - (a * mx - b * my);
  const ty = uy - (b * mx + a * my);
  return { a, b, tx, ty };
}

/** 确定性线性同余 PRNG，确保 RANSAC 结果可复现且单测稳定。 */
function createSeededRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function ransacSimilarity4Dof(
  srcPts: Pt2[],
  dstPts: Pt2[],
  inlierThresh = 3.0,
  maxIters = 500,
): { a: number; b: number; tx: number; ty: number; inliers: number } | null {
  const n = srcPts.length;
  if (n < 10) return null;
  const rng = createSeededRng(0x5eed2026);
  const threshSq = inlierThresh * inlierThresh;
  let bestMask: number[] = [];
  let bestModel: { a: number; b: number; tx: number; ty: number } | null = null;

  for (let it = 0; it < maxIters; it++) {
    const i0 = Math.floor(rng() * n);
    let i1 = Math.floor(rng() * (n - 1));
    if (i1 >= i0) i1++;
    const m = solveSimilarity2Pt(srcPts[i0]!, srcPts[i1]!, dstPts[i0]!, dstPts[i1]!);
    if (!m) continue;
    const scale = Math.hypot(m.a, m.b);
    if (scale <= 0.25 || scale >= 4.0) continue;
    const inlierIdx: number[] = [];
    for (let k = 0; k < n; k++) {
      const p = srcPts[k]!;
      const q = dstPts[k]!;
      const rx = m.a * p.x - m.b * p.y + m.tx - q.x;
      const ry = m.b * p.x + m.a * p.y + m.ty - q.y;
      if (rx * rx + ry * ry <= threshSq) inlierIdx.push(k);
    }
    if (inlierIdx.length > bestMask.length) {
      bestMask = inlierIdx;
      bestModel = m;
    }
  }
  if (!bestModel || bestMask.length < 10) return null;
  const refined = fitSimilarityLs(
    bestMask.map((idx) => srcPts[idx]!),
    bestMask.map((idx) => dstPts[idx]!),
  );
  if (!refined) return null;
  const scale = Math.hypot(refined.a, refined.b);
  if (scale <= 0.25 || scale >= 4.0) return null;
  return { ...refined, inliers: bestMask.length };
}

/** 构造腐蚀后的灰度检测掩码，仅在内部不透明像素提取特征，排除半透明边干扰。 */
function makeFeatureGrayAndMask(cv: CvModule, rgba: RgbaBuffer, alphaThreshold: number): { gray: CvModule; mask: CvModule } {
  const mat = cv.matFromArray(rgba.height, rgba.width, cv.CV_8UC4, rgba.data);
  const gray = new cv.Mat();
  const alphaMask = new cv.Mat(rgba.height, rgba.width, cv.CV_8UC1);
  const mask = new cv.Mat();
  const kernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(5, 5));
  try {
    cv.cvtColor(mat, gray, cv.COLOR_RGBA2GRAY);
    const md = alphaMask.data as Uint8Array;
    const d = rgba.data;
    for (let i = 0; i < md.length; i++) {
      md[i] = d[i * 4 + 3]! > alphaThreshold ? 255 : 0;
    }
    cv.erode(alphaMask, mask, kernel);
    return { gray, mask };
  } catch (err) {
    gray.delete();
    mask.delete();
    throw err;
  } finally {
    mat.delete();
    alphaMask.delete();
    kernel.delete();
  }
}

/** 仅用于特征点坐标估计的内部快速缩放（绝不影响最终输出像素分辨率）。 */
function downsampleForKeypoints(buf: RgbaBuffer, maxEdge: number): { img: RgbaBuffer; sx: number; sy: number } {
  const longest = Math.max(buf.width, buf.height);
  if (longest <= maxEdge) return { img: buf, sx: 1, sy: 1 };
  const ratio = maxEdge / longest;
  const dstW = Math.max(64, Math.round(buf.width * ratio));
  const dstH = Math.max(64, Math.round(buf.height * ratio));
  const out = new Uint8ClampedArray(dstW * dstH * 4);
  for (let y = 0; y < dstH; y++) {
    const sy = Math.min(buf.height - 1, Math.floor((y + 0.5) * (buf.height / dstH)));
    for (let x = 0; x < dstW; x++) {
      const sx = Math.min(buf.width - 1, Math.floor((x + 0.5) * (buf.width / dstW)));
      const si = (sy * buf.width + sx) * 4;
      const di = (y * dstW + x) * 4;
      out[di] = buf.data[si]!;
      out[di + 1] = buf.data[si + 1]!;
      out[di + 2] = buf.data[si + 2]!;
      out[di + 3] = buf.data[si + 3]!;
    }
  }
  return { img: { width: dstW, height: dstH, data: out }, sx: buf.width / dstW, sy: buf.height / dstH };
}

/** 使用 OpenCV ORB + BFMatcher + 2 点 RANSAC 估计候选图到参考图的 4-DOF 相似变换。 */
export async function estimateSimilarityTransform(
  refRgba: RgbaBuffer,
  candRgba: RgbaBuffer,
  opts?: { alphaThreshold?: number; maxEdge?: number },
): Promise<SimilarityTransform | null> {
  const cv = await loadOpenCv();
  const alphaThreshold = opts?.alphaThreshold ?? 128;
  const maxEdge = opts?.maxEdge ?? 1024;
  const refSmall = downsampleForKeypoints(refRgba, maxEdge);
  const candSmall = downsampleForKeypoints(candRgba, maxEdge);

  const { gray: refGray, mask: refMask } = makeFeatureGrayAndMask(cv, refSmall.img, alphaThreshold);
  const { gray: candGray, mask: candMask } = makeFeatureGrayAndMask(cv, candSmall.img, alphaThreshold);
  const orb = new cv.ORB(2000);
  const kpRef = new cv.KeyPointVector();
  const kpCand = new cv.KeyPointVector();
  const descRef = new cv.Mat();
  const descCand = new cv.Mat();
  const bf = new cv.BFMatcher(cv.NORM_HAMMING, false);
  const matches = new cv.DMatchVectorVector();

  try {
    orb.detectAndCompute(refGray, refMask, kpRef, descRef);
    orb.detectAndCompute(candGray, candMask, kpCand, descCand);
    if (descRef.rows < 10 || descCand.rows < 10) return null;
    bf.knnMatch(descCand, descRef, matches, 2);

    const srcPts: Pt2[] = [];
    const dstPts: Pt2[] = [];
    for (let i = 0; i < matches.size(); i++) {
      const pair = matches.get(i);
      if (pair.size() < 2) {
        pair.delete();
        continue;
      }
      const m0 = pair.get(0);
      const m1 = pair.get(1);
      if (m0.distance < 0.75 * m1.distance) {
        const pCand = kpCand.get(m0.queryIdx).pt;
        const pRef = kpRef.get(m0.trainIdx).pt;
        srcPts.push({ x: pCand.x * candSmall.sx, y: pCand.y * candSmall.sy });
        dstPts.push({ x: pRef.x * refSmall.sx, y: pRef.y * refSmall.sy });
      }
      pair.delete();
    }
    const fit = ransacSimilarity4Dof(srcPts, dstPts, 3.0 * Math.max(refSmall.sx, refSmall.sy));
    if (!fit) return null;
    const scale = Math.hypot(fit.a, fit.b);
    const angleDeg = (Math.atan2(fit.b, fit.a) * 180) / Math.PI;
    const skipped =
      Math.abs(scale - 1) < 0.006 &&
      Math.abs(fit.tx) < 2 &&
      Math.abs(fit.ty) < 2 &&
      Math.abs(angleDeg) < 0.3;
    return { a: fit.a, b: fit.b, tx: fit.tx, ty: fit.ty, scale, angleDeg, inliers: fit.inliers, skipped };
  } finally {
    refGray.delete();
    refMask.delete();
    candGray.delete();
    candMask.delete();
    orb.delete();
    kpRef.delete();
    kpCand.delete();
    descRef.delete();
    descCand.delete();
    bf.delete();
    matches.delete();
  }
}

/** 在 float32 预乘 Alpha 空间执行 OpenCV warpAffine(INTER_CUBIC) 并解乘回直通 RGBA，彻底避免边缘黑晕。 */
export async function warpRgbaPremultiplied(
  src: RgbaBuffer,
  transform: SimilarityTransform,
  dstW: number,
  dstH: number,
): Promise<RgbaBuffer> {
  const cv = await loadOpenCv();
  const sw = src.width;
  const sh = src.height;
  const sd = src.data;
  const premul = new Float32Array(sw * sh * 4);
  for (let i = 0; i < sw * sh; i++) {
    const o = i * 4;
    const a = sd[o + 3]! / 255;
    if (a <= 0) continue;
    premul[o] = sd[o]! * a;
    premul[o + 1] = sd[o + 1]! * a;
    premul[o + 2] = sd[o + 2]! * a;
    premul[o + 3] = a;
  }

  const srcMat = cv.matFromArray(sh, sw, cv.CV_32FC4, premul);
  const dstMat = new cv.Mat();
  const mMat = cv.matFromArray(2, 3, cv.CV_64FC1, [
    transform.a, -transform.b, transform.tx,
    transform.b, transform.a, transform.ty,
  ]);
  try {
    cv.warpAffine(
      srcMat,
      dstMat,
      mMat,
      new cv.Size(dstW, dstH),
      cv.INTER_CUBIC,
      cv.BORDER_CONSTANT,
      new cv.Scalar(0, 0, 0, 0),
    );
    const out = new Uint8ClampedArray(dstW * dstH * 4);
    const fdata = dstMat.data32F as Float32Array;
    for (let i = 0; i < dstW * dstH; i++) {
      const o = i * 4;
      const a = fdata[o + 3]!;
      if (a <= 1e-4) continue;
      const clampedA = a > 1 ? 1 : a;
      out[o] = Math.max(0, Math.min(255, Math.round(fdata[o]! / a)));
      out[o + 1] = Math.max(0, Math.min(255, Math.round(fdata[o + 1]! / a)));
      out[o + 2] = Math.max(0, Math.min(255, Math.round(fdata[o + 2]! / a)));
      out[o + 3] = Math.max(0, Math.min(255, Math.round(clampedA * 255)));
    }
    return { width: dstW, height: dstH, data: out };
  } finally {
    srcMat.delete();
    dstMat.delete();
    mMat.delete();
  }
}

/** 将候选图配准对齐至参考图网格；稀疏部件特征不足时可借用同轮底图 fallbackTransform。 */
export async function registerImageToReference(
  ref: RgbaBuffer,
  cand: RgbaBuffer,
  fallbackTransform?: SimilarityTransform | null,
): Promise<RegisterResult> {
  const est = (await estimateSimilarityTransform(ref, cand)) ?? fallbackTransform ?? null;
  if (!est || est.skipped) {
    return { rgba: cand, transform: est, warped: false };
  }
  const warped = await warpRgbaPremultiplied(cand, est, ref.width, ref.height);
  return { rgba: warped, transform: est, warped: true };
}

/** 使用 OpenCV connectedComponentsWithStats 提取最大连通域并向内腐蚀指定半径，返回 0/255 掩码。 */
export async function cvLargestComponentCoreMask(
  alphaMask: Uint8Array,
  w: number,
  h: number,
  erodeRadius: number,
): Promise<{ core: Uint8Array; bbox: [number, number, number, number] | null }> {
  const cv = await loadOpenCv();
  const src = cv.matFromArray(h, w, cv.CV_8UC1, alphaMask);
  const labels = new cv.Mat();
  const stats = new cv.Mat();
  const centroids = new cv.Mat();
  const largest = new cv.Mat(h, w, cv.CV_8UC1);
  const eroded = new cv.Mat();
  const r = Math.max(0, Math.round(erodeRadius));
  const ksize = r * 2 + 1;
  const kernel = r > 0 ? cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(ksize, ksize)) : null;

  try {
    const num = cv.connectedComponentsWithStats(src, labels, stats, centroids, 8);
    if (num <= 1) return { core: new Uint8Array(w * h), bbox: null };
    let bestLabel = 1;
    let bestArea = -1;
    for (let i = 1; i < num; i++) {
      const area = stats.intAt(i, cv.CC_STAT_AREA);
      if (area > bestArea) {
        bestArea = area;
        bestLabel = i;
      }
    }
    const bx = stats.intAt(bestLabel, cv.CC_STAT_LEFT);
    const by = stats.intAt(bestLabel, cv.CC_STAT_TOP);
    const bw = stats.intAt(bestLabel, cv.CC_STAT_WIDTH);
    const bh = stats.intAt(bestLabel, cv.CC_STAT_HEIGHT);
    const ldata = labels.data32S as Int32Array;
    const outLargest = largest.data as Uint8Array;
    for (let i = 0; i < ldata.length; i++) {
      outLargest[i] = ldata[i] === bestLabel ? 255 : 0;
    }
    if (kernel) {
      cv.erode(largest, eroded, kernel);
      return { core: new Uint8Array(eroded.data as Uint8Array), bbox: [bx, by, bw, bh] };
    }
    return { core: new Uint8Array(outLargest), bbox: [bx, by, bw, bh] };
  } finally {
    src.delete();
    labels.delete();
    stats.delete();
    centroids.delete();
    largest.delete();
    eroded.delete();
    if (kernel) kernel.delete();
  }
}

/** 使用 OpenCV dilate 对 0/255 掩码执行椭圆结构元膨胀。 */
export async function cvDilateMask(mask: Uint8Array, w: number, h: number, radius: number): Promise<Uint8Array> {
  if (radius <= 0) return new Uint8Array(mask);
  const cv = await loadOpenCv();
  const src = cv.matFromArray(h, w, cv.CV_8UC1, mask);
  const dst = new cv.Mat();
  const ksize = Math.max(1, Math.round(radius) * 2 + 1);
  const kernel = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(ksize, ksize));
  try {
    cv.dilate(src, dst, kernel);
    return new Uint8Array(dst.data as Uint8Array);
  } finally {
    src.delete();
    dst.delete();
    kernel.delete();
  }
}
