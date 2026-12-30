/**
 * UV 保持型 4K 图集无损热刷模块。
 *
 * 为何需要独立于 atlas-repack.ts 与 psd-sync.ts：
 * - 已打进 4K 合图（uvsAddressPages=true）且做好变形器/动作的工程（如 f604/2b11），
 *   重排或重建会改动 UV 或丢失已绑定权重；
 * - 本模块在默认姿态下求解每个网格世界坐标到图集页像素的 2D 仿射变换，
 *   仅原位覆盖对应槽位像素并裁避相邻槽位，100% 保留网格/变形器/物理/动画关键帧。
 */

import { mkdir, realpath, rename, unlink } from "node:fs/promises";
import { basename, dirname, resolve, sep } from "node:path";
import { evaluateProject } from "../../packages/live2d-editor/src/core/eval";
import type { Live2dProject } from "../../packages/live2d-editor/src/core/model";
import { decodePngRgba, encodePngRgba, type PsdDocNode, type PsdDocStore, type RgbaBuffer } from "../psd-doc";
import { Live2dEditorError, type Live2dAssetEntry } from "./types";

export interface HotRefreshPsdLayer {
  lyid: number;
  name: string;
  left: number;
  top: number;
  rgba: RgbaBuffer;
}

export interface HotRefreshOptions {
  /** 若提供且非空，仅热刷命中的 PSD 图层 lyid。 */
  targetLyids?: number[];
  /** 允许的顶点仿射拟合最大 UV 残差（像素），默认 1.0。 */
  maxResidualPx?: number;
  /** 槽位外扩像素数（防双线性采样黑边），默认 2。 */
  slotPadPx?: number;
  /** 可选资产表，用于辅助提取 mesh.textureSource / tile 绑定的 lyid。 */
  assetMap?: Record<string, Live2dAssetEntry>;
}

export interface HotRefreshSkippedItem {
  meshId: string;
  name: string;
  reason: string;
}

export interface HotRefreshMatchedItem {
  meshId: string;
  name: string;
  lyid: number;
  pageIdx: number;
  exactCopy: boolean;
  maxResidualPx: number;
  clampedVertices: number;
  updatedPixels: number;
}

export interface HotRefreshClippedMesh {
  meshId: string;
  name: string;
  lyid: number;
  pageIdx: number;
  clippedPixels: number;
  layerBox: { x: number; y: number; width: number; height: number };
  coveredBox: { x: number; y: number; width: number; height: number };
}

export interface AtlasHotRefreshResult {
  updatedPageIndices: number[];
  matchedMeshes: HotRefreshMatchedItem[];
  unmatchedMeshes: string[];
  /** 未被任何现有网格命中的 PSD 图层 lyid 列表，供路由判断是否确需触发增层重排。 */
  unmatchedPsdLyids: number[];
  ambiguousMeshes: string[];
  skippedMeshes: HotRefreshSkippedItem[];
  clippedMeshes: HotRefreshClippedMesh[];
  pages: RgbaBuffer[];
}

export interface AtlasHotRefreshDiskResult extends AtlasHotRefreshResult {
  revision: string;
  assetMapEntries: Record<string, Live2dAssetEntry>;
}

interface Affine2D {
  a0: number;
  a1: number;
  a2: number;
  b0: number;
  b1: number;
  b2: number;
  det: number;
  maxResidualPx: number;
  clampedVertices: number;
}

interface PixelBox {
  meshId: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

const ARTMESH_LYID_RE = /^ArtMesh_(\d+)$/;
const USERDATA_LYID_RE = /(?:^|[\s;,])psdLyid:(\d+)(?:$|[\s;,])/;

async function writeFileAtomic(targetPath: string, content: Uint8Array): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.tmp-${crypto.randomUUID()}`;
  try {
    await Bun.write(tmp, content);
    await rename(tmp, targetPath);
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
}

async function resolveSafePagePath(realImages: string, rawRef: string): Promise<string> {
  const cleanRel = rawRef.replace(/\\/g, "/").trim();
  if (!cleanRel || cleanRel.startsWith("/") || cleanRel.includes("..") || cleanRel.includes("\0")) {
    throw new Live2dEditorError(`图集路径包含非法越界片段: "${rawRef}"`, 400, "INVALID_TEXTURE_PATH");
  }
  const baseName = basename(cleanRel);
  const cands = [
    resolve(realImages, cleanRel),
    resolve(realImages, cleanRel.replace(/^images\//i, "")),
    resolve(realImages, baseName),
  ];
  for (const cand of cands) {
    if (!cand.startsWith(`${realImages}${sep}`)) continue;
    const realCand = await realpath(cand).catch(() => null);
    if (realCand && realCand.startsWith(`${realImages}${sep}`)) return realCand;
  }
  throw new Live2dEditorError(`找不到图集文件: "${rawRef}"`, 404, "TEXTURE_NOT_FOUND");
}

function solveLinear3x3(m: number[][], rhs: number[]): number[] | null {
  const mat = [
    [m[0]![0]!, m[0]![1]!, m[0]![2]!, rhs[0]!],
    [m[1]![0]!, m[1]![1]!, m[1]![2]!, rhs[1]!],
    [m[2]![0]!, m[2]![1]!, m[2]![2]!, rhs[2]!],
  ];
  for (let col = 0; col < 3; col++) {
    let pivot = col;
    for (let row = col + 1; row < 3; row++) {
      if (Math.abs(mat[row]![col]!) > Math.abs(mat[pivot]![col]!)) pivot = row;
    }
    if (Math.abs(mat[pivot]![col]!) < 1e-12) return null;
    if (pivot !== col) {
      const tmp = mat[col]!;
      mat[col] = mat[pivot]!;
      mat[pivot] = tmp;
    }
    const diag = mat[col]![col]!;
    for (let row = col + 1; row < 3; row++) {
      const factor = mat[row]![col]! / diag;
      for (let k = col; k < 4; k++) {
        mat[row]![k] = mat[row]![k]! - factor * mat[col]![k]!;
      }
    }
  }
  const res = [0, 0, 0];
  for (let row = 2; row >= 0; row--) {
    let sum = mat[row]![3]!;
    for (let k = row + 1; k < 3; k++) {
      sum -= mat[row]![k]! * res[k]!;
    }
    res[row] = sum / mat[row]![row]!;
  }
  return res;
}

/** 对指定顶点子集执行 2D 仿射普通最小二乘求解，不满足秩条件返回 null。 */
function solveAffineSubset(
  positions: readonly number[],
  uvs: readonly number[],
  pageW: number,
  pageH: number,
  indices: readonly number[],
): { a: number[]; b: number[]; det: number } | null {
  if (indices.length < 3) return null;
  let sxx = 0;
  let sxy = 0;
  let sx = 0;
  let syy = 0;
  let sy = 0;
  let sux = 0;
  let suy = 0;
  let su = 0;
  let svx = 0;
  let svy = 0;
  let sv = 0;
  for (let k = 0; k < indices.length; k++) {
    const i = indices[k]!;
    const x = positions[i * 2]!;
    const y = positions[i * 2 + 1]!;
    const u = uvs[i * 2]! * pageW;
    const v = uvs[i * 2 + 1]! * pageH;
    sxx += x * x;
    sxy += x * y;
    sx += x;
    syy += y * y;
    sy += y;
    sux += u * x;
    suy += u * y;
    su += u;
    svx += v * x;
    svy += v * y;
    sv += v;
  }
  const normalMat = [
    [sxx, sxy, sx],
    [sxy, syy, sy],
    [sx, sy, indices.length],
  ];
  const a = solveLinear3x3(normalMat, [sux, suy, su]);
  const b = solveLinear3x3(normalMat, [svx, svy, sv]);
  if (!a || !b) return null;
  const det = a[0]! * b[1]! - a[1]! * b[0]!;
  if (!Number.isFinite(det) || Math.abs(det) <= 1e-6) return null;
  return { a, b, det };
}

function measureAffineResiduals(
  positions: readonly number[],
  uvs: readonly number[],
  pageW: number,
  pageH: number,
  n: number,
  a: readonly number[],
  b: readonly number[],
): number[] {
  const errs = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const x = positions[i * 2]!;
    const y = positions[i * 2 + 1]!;
    const u = uvs[i * 2]! * pageW;
    const v = uvs[i * 2 + 1]! * pageH;
    errs[i] = Math.hypot(a[0]! * x + a[1]! * y + a[2]! - u, b[0]! * x + b[1]! * y + b[2]! - v);
  }
  return errs;
}

/**
 * 最小二乘拟合画布世界坐标 -> 图集页像素坐标的 2D 仿射变换。
 * 当贴边边界顶点因装箱钳制拉偏全量 OLS（如 2b11）时，自动剔除紧贴外包框 12px 的边界点初筛并二次内点重拟合，
 * 仍强制要求内点占比 >= 85%、内点残差 <= limit 且全局最大偏差 <= 12px，防止非线性畸变网格误放行。
 */
function fitAffineWorldToAtlas(
  positions: readonly number[],
  uvs: readonly number[],
  pageW: number,
  pageH: number,
  limit = 1.0,
): Affine2D | null {
  const n = Math.floor(Math.min(positions.length, uvs.length) / 2);
  if (n < 3) return null;
  const allIndices = Array.from({ length: n }, (_, i) => i);
  const full = solveAffineSubset(positions, uvs, pageW, pageH, allIndices);
  if (!full) return null;

  const fullErrs = measureAffineResiduals(positions, uvs, pageW, pageH, n, full.a, full.b);
  const fullMax = Math.max(...fullErrs);
  if (fullMax <= limit || n < 12) {
    return {
      a0: full.a[0]!,
      a1: full.a[1]!,
      a2: full.a[2]!,
      b0: full.b[0]!,
      b1: full.b[1]!,
      b2: full.b[2]!,
      det: full.det,
      maxResidualPx: fullMax,
      clampedVertices: 0,
    };
  }

  let xMin = Infinity;
  let xMax = -Infinity;
  let yMin = Infinity;
  let yMax = -Infinity;
  let uMin = Infinity;
  let uMax = -Infinity;
  let vMin = Infinity;
  let vMax = -Infinity;
  for (let i = 0; i < n; i++) {
    const x = positions[i * 2]!;
    const y = positions[i * 2 + 1]!;
    const u = uvs[i * 2]! * pageW;
    const v = uvs[i * 2 + 1]! * pageH;
    if (x < xMin) xMin = x;
    if (x > xMax) xMax = x;
    if (y < yMin) yMin = y;
    if (y > yMax) yMax = y;
    if (u < uMin) uMin = u;
    if (u > uMax) uMax = u;
    if (v < vMin) vMin = v;
    if (v > vMax) vMax = v;
  }

  const edgePad = 12;
  const interior: number[] = [];
  for (let i = 0; i < n; i++) {
    const x = positions[i * 2]!;
    const y = positions[i * 2 + 1]!;
    const u = uvs[i * 2]! * pageW;
    const v = uvs[i * 2 + 1]! * pageH;
    const nearEdge =
      x - xMin < edgePad ||
      xMax - x < edgePad ||
      y - yMin < edgePad ||
      yMax - y < edgePad ||
      u - uMin < edgePad ||
      uMax - u < edgePad ||
      v - vMin < edgePad ||
      vMax - v < edgePad;
    if (!nearEdge) interior.push(i);
  }

  if (interior.length >= 6) {
    const seed = solveAffineSubset(positions, uvs, pageW, pageH, interior);
    if (seed) {
      const seedErrs = measureAffineResiduals(positions, uvs, pageW, pageH, n, seed.a, seed.b);
      const inliers: number[] = [];
      for (let i = 0; i < n; i++) {
        if (seedErrs[i]! <= limit) inliers.push(i);
      }
      if (inliers.length >= 6 && inliers.length / n >= 0.85) {
        const refined = solveAffineSubset(positions, uvs, pageW, pageH, inliers);
        if (refined) {
          const refErrs = measureAffineResiduals(positions, uvs, pageW, pageH, n, refined.a, refined.b);
          const allMax = Math.max(...refErrs);
          let inlierMax = 0;
          let finalInliers = 0;
          for (let i = 0; i < n; i++) {
            const e = refErrs[i]!;
            if (e <= limit) {
              finalInliers++;
              if (e > inlierMax) inlierMax = e;
            }
          }
          if (finalInliers / n >= 0.85 && inlierMax <= limit && allMax <= 12.0) {
            return {
              a0: refined.a[0]!,
              a1: refined.a[1]!,
              a2: refined.a[2]!,
              b0: refined.b[0]!,
              b1: refined.b[1]!,
              b2: refined.b[2]!,
              det: refined.det,
              maxResidualPx: inlierMax,
              clampedVertices: n - finalInliers,
            };
          }
        }
      }
    }
  }

  return {
    a0: full.a[0]!,
    a1: full.a[1]!,
    a2: full.a[2]!,
    b0: full.b[0]!,
    b1: full.b[1]!,
    b2: full.b[2]!,
    det: full.det,
    maxResidualPx: fullMax,
    clampedVertices: 0,
  };
}

/** 判定变换是否为单位缩放的整数平移/90°旋转正交映射（可直接无损拷像素）。 */
function isUnitOrthoIntTransform(inv00: number, inv01: number, inv10: number, inv11: number, invTx: number, invTy: number): boolean {
  const isNear = (v: number, target: number, eps: number) => Math.abs(v - target) <= eps;
  const nearUnit = (v: number) => isNear(Math.abs(v), 1, 1e-4) || isNear(v, 0, 1e-4);
  if (!nearUnit(inv00) || !nearUnit(inv01) || !nearUnit(inv10) || !nearUnit(inv11)) return false;
  if (!isNear(Math.abs(inv00 * inv11 - inv01 * inv10), 1, 1e-4)) return false;
  return isNear(invTx, Math.round(invTx), 1e-2) && isNear(invTy, Math.round(invTy), 1e-2);
}

/** 预乘 Alpha 双线性重采样（越界视作全透明，消除缩放回写时的暗边/白边）。 */
function samplePremulBilinear(src: RgbaBuffer, x: number, y: number): [number, number, number, number] {
  const { width: w, height: h, data } = src;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  let pr = 0;
  let pg = 0;
  let pb = 0;
  let pa = 0;

  const taps: ReadonlyArray<readonly [number, number, number]> = [
    [x0, y0, (1 - fx) * (1 - fy)],
    [x0 + 1, y0, fx * (1 - fy)],
    [x0, y0 + 1, (1 - fx) * fy],
    [x0 + 1, y0 + 1, fx * fy],
  ];
  for (const [tx, ty, wt] of taps) {
    if (wt <= 0 || tx < 0 || ty < 0 || tx >= w || ty >= h) continue;
    const o = (ty * w + tx) * 4;
    const a = data[o + 3]! / 255;
    if (a <= 0) continue;
    pr += data[o]! * a * wt;
    pg += data[o + 1]! * a * wt;
    pb += data[o + 2]! * a * wt;
    pa += a * wt;
  }
  if (pa <= 1e-5) return [0, 0, 0, 0];
  const clampB = (v: number) => (v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v));
  return [clampB(pr / pa), clampB(pg / pa), clampB(pb / pa), clampB(pa * 255)];
}

/** 提取网格显式绑定的 PSD lyid（userData psdLyid:<n>、ArtMesh_<lyid> 或 assetMap/project.assets）。 */
export function resolveMeshExplicitLyid(
  mesh: Live2dProject["meshes"][number],
  project: Live2dProject,
  assetMap?: Record<string, Live2dAssetEntry>,
): number | null {
  if (typeof mesh.userData === "string" && mesh.userData) {
    const um = USERDATA_LYID_RE.exec(mesh.userData);
    if (um) return Number(um[1]);
  }
  const m = ARTMESH_LYID_RE.exec(mesh.id);
  if (m) return Number(m[1]);
  const key = mesh.textureSource || mesh.tile || "";
  if (key && assetMap?.[key] && typeof assetMap[key]!.lyid === "number") {
    return assetMap[key]!.lyid!;
  }
  const assetsArr = Array.isArray(project.assets) ? (project.assets as Live2dAssetEntry[]) : [];
  if (key) {
    const hit = assetsArr.find((a) => a.assetId === key || a.filename === key);
    if (hit && typeof hit.lyid === "number") return hit.lyid;
  }
  return null;
}

/**
 * 纯内存 UV 保持型图集无损热刷：
 * 绝不修改 meshes / uvs / deformers / parameters / clips，仅更新受影响图集页的对应槽位像素。
 */
export function hotRefreshAtlasesInMemory(
  project: Live2dProject,
  pageRgbas: readonly RgbaBuffer[],
  psdLayers: readonly HotRefreshPsdLayer[],
  opts: HotRefreshOptions = {},
): AtlasHotRefreshResult {
  const maxResidualPx = opts.maxResidualPx ?? 1.0;
  const padPx = Math.max(0, Math.round(opts.slotPadPx ?? 2));
  const targetFilter = opts.targetLyids && opts.targetLyids.length > 0 ? new Set(opts.targetLyids) : null;

  const defaults: Record<string, number> = {};
  for (const param of project.parameters) defaults[param.id] = param.default;
  const scene = evaluateProject(project, defaults);

  const layerByLyid = new Map<number, HotRefreshPsdLayer>();
  const layersByName = new Map<string, HotRefreshPsdLayer[]>();
  for (const layer of psdLayers) {
    layerByLyid.set(layer.lyid, layer);
    const trimmed = layer.name.trim();
    if (!trimmed) continue;
    const arr = layersByName.get(trimmed) ?? [];
    arr.push(layer);
    layersByName.set(trimmed, arr);
  }

  const meshesByName = new Map<string, number>();
  for (const mesh of project.meshes) {
    const trimmed = mesh.name.trim();
    if (trimmed) meshesByName.set(trimmed, (meshesByName.get(trimmed) ?? 0) + 1);
  }

  // 预计算每页所有网格的紧致未扩边 UV 像素框，防止槽位外扩写覆盖相邻槽位。
  const pageRawBoxes = new Map<number, PixelBox[]>();
  for (const mesh of project.meshes) {
    const pageIdx = project.textures.bindings[mesh.id] !== undefined ? project.textures.bindings[mesh.id]! : mesh.page;
    const page = pageRgbas[pageIdx];
    const uvs = mesh.geometry?.uvs;
    if (!page || !uvs || uvs.length < 2) continue;
    let uMin = Infinity;
    let uMax = -Infinity;
    let vMin = Infinity;
    let vMax = -Infinity;
    for (let i = 0; i + 1 < uvs.length; i += 2) {
      const u = uvs[i]!;
      const v = uvs[i + 1]!;
      if (u < uMin) uMin = u;
      if (u > uMax) uMax = u;
      if (v < vMin) vMin = v;
      if (v > vMax) vMax = v;
    }
    if (!Number.isFinite(uMin) || !Number.isFinite(vMin)) continue;
    const list = pageRawBoxes.get(pageIdx) ?? [];
    list.push({
      meshId: mesh.id,
      x0: Math.floor(uMin * page.width),
      y0: Math.floor(vMin * page.height),
      x1: Math.ceil(uMax * page.width),
      y1: Math.ceil(vMax * page.height),
    });
    pageRawBoxes.set(pageIdx, list);
  }

  const outPages: RgbaBuffer[] = pageRgbas.map((p) => ({
    width: p.width,
    height: p.height,
    data: new Uint8ClampedArray(p.data),
  }));
  const dirtyPages = new Set<number>();
  const matchedMeshes: HotRefreshMatchedItem[] = [];
  const unmatchedMeshes: string[] = [];
  const ambiguousMeshes: string[] = [];
  const skippedMeshes: HotRefreshSkippedItem[] = [];
  const clippedMeshes: HotRefreshClippedMesh[] = [];
  const matchedPsdLyids = new Set<number>();

  for (const mesh of project.meshes) {
    const explicitLyid = resolveMeshExplicitLyid(mesh, project, opts.assetMap);
    let layer: HotRefreshPsdLayer | undefined;
    if (explicitLyid !== null) {
      layer = layerByLyid.get(explicitLyid);
    } else {
      const trimmed = mesh.name.trim();
      const byName = trimmed ? layersByName.get(trimmed) : undefined;
      if (byName && byName.length > 1) {
        ambiguousMeshes.push(mesh.id);
        continue;
      }
      if (byName && byName.length === 1 && (meshesByName.get(trimmed) ?? 0) > 1) {
        ambiguousMeshes.push(mesh.id);
        continue;
      }
      layer = byName?.[0];
    }

    if (!layer) {
      unmatchedMeshes.push(mesh.id);
      continue;
    }
    matchedPsdLyids.add(layer.lyid);
    if (targetFilter && !targetFilter.has(layer.lyid)) continue;

    const pageIdx = project.textures.bindings[mesh.id] !== undefined ? project.textures.bindings[mesh.id]! : mesh.page;
    const page = outPages[pageIdx];
    const em = scene.meshes[mesh.id];
    const uvs = mesh.geometry?.uvs;
    if (!page || !em || !uvs || uvs.length < 6) {
      skippedMeshes.push({ meshId: mesh.id, name: mesh.name, reason: "缺少图集页或有效网格顶点/UV" });
      continue;
    }

    const affine = fitAffineWorldToAtlas(em.positions, uvs, page.width, page.height, maxResidualPx);
    if (!affine) {
      skippedMeshes.push({ meshId: mesh.id, name: mesh.name, reason: "无法拟合有效 2D 仿射变换（退化或奇异矩阵）" });
      continue;
    }
    if (affine.maxResidualPx > maxResidualPx) {
      skippedMeshes.push({
        meshId: mesh.id,
        name: mesh.name,
        reason: `UV 仿射残差过大 (${affine.maxResidualPx.toFixed(3)}px > ${maxResidualPx}px)`,
      });
      continue;
    }

    const boxes = pageRawBoxes.get(pageIdx) ?? [];
    const ownBox = boxes.find((b) => b.meshId === mesh.id);
    if (!ownBox) continue;
    const otherBoxes = boxes.filter((b) => b.meshId !== mesh.id);

    const inv00 = affine.b1 / affine.det;
    const inv01 = -affine.a1 / affine.det;
    const inv10 = -affine.b0 / affine.det;
    const inv11 = affine.a0 / affine.det;
    // 先求 atlas -> world，再减去 (layer.left, layer.top) 得到 atlas -> layerLocal 偏移。
    const invTx = -(inv00 * affine.a2 + inv01 * affine.b2) - layer.left;
    const invTy = -(inv10 * affine.a2 + inv11 * affine.b2) - layer.top;
    const exactCopy = isUnitOrthoIntTransform(inv00, inv01, inv10, inv11, invTx, invTy);

    const sx0 = Math.max(0, ownBox.x0 - padPx);
    const sy0 = Math.max(0, ownBox.y0 - padPx);
    const sx1 = Math.min(page.width, ownBox.x1 + padPx);
    const sy1 = Math.min(page.height, ownBox.y1 + padPx);

    const pData = page.data;
    const lData = layer.rgba.data;
    const lw = layer.rgba.width;
    const lh = layer.rgba.height;
    let updatedPixels = 0;

    for (let py = sy0; py < sy1; py++) {
      const inOwnY = py >= ownBox.y0 && py < ownBox.y1;
      for (let px = sx0; px < sx1; px++) {
        // 仅在扩边区内避让其他网格的紧致 UV 框，绝不串写相邻槽位。
        if (!(inOwnY && px >= ownBox.x0 && px < ownBox.x1)) {
          let hitsNeighbor = false;
          for (let k = 0; k < otherBoxes.length; k++) {
            const nb = otherBoxes[k]!;
            if (px >= nb.x0 && px < nb.x1 && py >= nb.y0 && py < nb.y1) {
              hitsNeighbor = true;
              break;
            }
          }
          if (hitsNeighbor) continue;
        }

        // 以图集像素中心 (px + 0.5, py + 0.5) 做逆仿射映射，避免 90° 旋转槽位出现 1px 边界裁切。
        const lx = inv00 * (px + 0.5) + inv01 * (py + 0.5) + invTx;
        const ly = inv10 * (px + 0.5) + inv11 * (py + 0.5) + invTy;
        let nr = 0;
        let ng = 0;
        let nb = 0;
        let na = 0;
        if (exactCopy) {
          const ix = Math.floor(lx);
          const iy = Math.floor(ly);
          if (ix >= 0 && iy >= 0 && ix < lw && iy < lh) {
            const so = (iy * lw + ix) * 4;
            nr = lData[so]!;
            ng = lData[so + 1]!;
            nb = lData[so + 2]!;
            na = lData[so + 3]!;
          }
        } else {
          [nr, ng, nb, na] = samplePremulBilinear(layer.rgba, lx - 0.5, ly - 0.5);
        }

        const po = (py * page.width + px) * 4;
        if (pData[po] !== nr || pData[po + 1] !== ng || pData[po + 2] !== nb || pData[po + 3] !== na) {
          pData[po] = nr;
          pData[po + 1] = ng;
          pData[po + 2] = nb;
          pData[po + 3] = na;
          updatedPixels++;
        }
      }
    }

    if (updatedPixels > 0) dirtyPages.add(pageIdx);
    // 探测 PSD 新图层有效像素是否超出既有 UV 槽位（容差 2px），便于调用方自动触发无损扩边重排。
    let clippedPixels = 0;
    const tol = 2;
    for (let ly = 0; ly < lh; ly++) {
      const wy = layer.top + ly + 0.5;
      for (let lx = 0; lx < lw; lx++) {
        if (lData[(ly * lw + lx) * 4 + 3]! < 16) continue;
        const wx = layer.left + lx + 0.5;
        const ax = affine.a0 * wx + affine.a1 * wy + affine.a2;
        const ay = affine.b0 * wx + affine.b1 * wy + affine.b2;
        if (ax < sx0 - tol || ax >= sx1 + tol || ay < sy0 - tol || ay >= sy1 + tol) {
          clippedPixels++;
        }
      }
    }
    if (clippedPixels > 0) {
      let wx0 = Infinity, wy0 = Infinity, wx1 = -Infinity, wy1 = -Infinity;
      for (let i = 0; i + 1 < em.positions.length; i += 2) {
        const vx = em.positions[i]!;
        const vy = em.positions[i + 1]!;
        if (vx < wx0) wx0 = vx;
        if (vx > wx1) wx1 = vx;
        if (vy < wy0) wy0 = vy;
        if (vy > wy1) wy1 = vy;
      }
      clippedMeshes.push({
        meshId: mesh.id,
        name: mesh.name,
        lyid: layer.lyid,
        pageIdx,
        clippedPixels,
        layerBox: { x: layer.left, y: layer.top, width: lw, height: lh },
        coveredBox: Number.isFinite(wx0)
          ? { x: Math.floor(wx0), y: Math.floor(wy0), width: Math.ceil(wx1 - wx0), height: Math.ceil(wy1 - wy0) }
          : { x: 0, y: 0, width: 0, height: 0 },
      });
    }

    matchedMeshes.push({
      meshId: mesh.id,
      name: mesh.name,
      lyid: layer.lyid,
      pageIdx,
      exactCopy,
      maxResidualPx: Math.round(affine.maxResidualPx * 10000) / 10000,
      clampedVertices: affine.clampedVertices,
      updatedPixels,
    });
  }

  const unmatchedPsdLyids = psdLayers
    .filter((l) => !matchedPsdLyids.has(l.lyid))
    .map((l) => l.lyid);

  return {
    updatedPageIndices: [...dirtyPages].sort((a, b) => a - b),
    matchedMeshes,
    unmatchedMeshes,
    unmatchedPsdLyids,
    ambiguousMeshes,
    skippedMeshes,
    clippedMeshes,
    pages: outPages,
  };
}

/**
 * 读取磁盘图集页与 PsdDocStore HEAD，执行 UV 保持型无损热刷并原子写回原图集文件。
 */
export async function hotRefreshProjectAtlasesOnDisk(
  project: Live2dProject,
  assetMap: Record<string, Live2dAssetEntry>,
  imagesDir: string,
  psdDoc: PsdDocStore,
  opts: HotRefreshOptions = {},
): Promise<AtlasHotRefreshDiskResult> {
  if (!(await psdDoc.exists())) {
    throw new Live2dEditorError("当前工程尚未初始化编辑态 PSD（psd-doc），无法热刷图集", 404, "PSD_SOURCE_MISSING");
  }
  if (!project.textures.uvsAddressPages || project.textures.pages.length === 0) {
    throw new Live2dEditorError("当前工程未使用 4K 合图图集（uvsAddressPages=false），请直接执行常规 PSD 同步", 400, "NOT_ATLAS_PROJECT");
  }
  const realImages = await realpath(imagesDir).catch(() => {
    throw new Live2dEditorError(`图集目录不存在: ${imagesDir}`, 404, "IMAGES_DIR_MISSING");
  });

  const head = await psdDoc.getHead();
  const layers: HotRefreshPsdLayer[] = [];
  const walk = async (nodes: PsdDocNode[]): Promise<void> => {
    for (const node of nodes) {
      if (node.kind === "group") {
        await walk(node.children);
        continue;
      }
      if (node.width < 1 || node.height < 1 || !node.blobHash) continue;
      const rgba = await psdDoc.loadLayerRgba(node.lyid, head.revId);
      layers.push({ lyid: node.lyid, name: node.name, left: node.left, top: node.top, rgba });
    }
  };
  await walk(head.manifest.nodes);

  const pagePaths: string[] = [];
  const pageRgbas: RgbaBuffer[] = [];
  const assetMapEntries: Record<string, Live2dAssetEntry> = {};
  for (let i = 0; i < project.textures.pages.length; i++) {
    const page = project.textures.pages[i]!;
    const rawRef = page.pngFile?.trim() || `page-${i}.png`;
    const fullPath = await resolveSafePagePath(realImages, rawRef);
    const bytes = await Bun.file(fullPath).bytes();
    const rgba = decodePngRgba(bytes);
    pagePaths.push(fullPath);
    pageRgbas.push(rgba);
    const baseName = basename(fullPath);
    assetMapEntries[`page-${i}`] = {
      assetId: baseName,
      filename: baseName,
      width: rgba.width,
      height: rgba.height,
    };
  }

  const res = hotRefreshAtlasesInMemory(project, pageRgbas, layers, { ...opts, assetMap });
  for (const pageIdx of res.updatedPageIndices) {
    const outPath = pagePaths[pageIdx]!;
    const encoded = encodePngRgba(res.pages[pageIdx]!);
    await writeFileAtomic(outPath, encoded);
  }

  return {
    ...res,
    revision: head.revId,
    assetMapEntries,
  };
}
