import { trimAlphaBounds } from "./png-codec";
import {
  PsdDocError,
  type PsdDocDiffSummary,
  type PsdDocFlatLayer,
  type PsdDocGroupNode,
  type PsdDocLayerNode,
  type PsdDocManifest,
  type PsdDocNode,
  type RgbaBuffer,
  type TrimmedRgba,
} from "./types";

/** 8 邻域连通分量扫描结果，附带有效像素数以支持稳定排序。 */
export interface ConnectedComponentResult extends TrimmedRgba {
  pixelCount: number;
}

/** 树节点位置索引项，用于在不可变克隆树中定位节点与父容器列表。 */
export interface NodeLocation {
  node: PsdDocNode;
  parent: PsdDocGroupNode | null;
  list: PsdDocNode[];
  index: number;
}

interface FlatDiffEntry {
  node: PsdDocNode;
  parentLyid: number | null;
  index: number;
}

const NEIGHBOR_DX = [-1, 0, 1, -1, 1, -1, 0, 1];
const NEIGHBOR_DY = [-1, -1, -1, 0, 0, 1, 1, 1];

/**
 * 提取 8 连通非透明区域并裁切为独立紧致直通缓冲，用于将粘连或散落的同层部件拆分为同级图层。
 */
export function findConnectedComponents8(
  rgba: RgbaBuffer,
  offsetX: number,
  offsetY: number,
  minPixels: number,
): ConnectedComponentResult[] {
  if (!Number.isInteger(minPixels) || minPixels < 1) {
    throw new PsdDocError(`minPixels 必须为正整数，当前值: ${minPixels}`, "INVALID_OP_ARG");
  }

  const { width, height, data } = rgba;
  const total = width * height;
  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  const components: ConnectedComponentResult[] = [];

  for (let start = 0; start < total; start++) {
    if (visited[start] !== 0) continue;
    const startAlpha = data[start * 4 + 3]!;
    if (startAlpha === 0) continue;

    visited[start] = 1;
    let head = 0;
    let tail = 0;
    queue[tail++] = start;

    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;

    while (head < tail) {
      const cur = queue[head++]!;
      const cy = Math.floor(cur / width);
      const cx = cur - cy * width;
      if (cx < minX) minX = cx;
      if (cx > maxX) maxX = cx;
      if (cy < minY) minY = cy;
      if (cy > maxY) maxY = cy;

      for (let d = 0; d < 8; d++) {
        const nx = cx + NEIGHBOR_DX[d]!;
        const ny = cy + NEIGHBOR_DY[d]!;
        if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
        const nIdx = ny * width + nx;
        if (visited[nIdx] !== 0) continue;
        const nAlpha = data[nIdx * 4 + 3]!;
        if (nAlpha === 0) continue;
        visited[nIdx] = 1;
        queue[tail++] = nIdx;
      }
    }

    if (tail < minPixels) continue;

    const compW = maxX - minX + 1;
    const compH = maxY - minY + 1;
    const compData = new Uint8ClampedArray(compW * compH * 4);
    for (let i = 0; i < tail; i++) {
      const pIdx = queue[i]!;
      const py = Math.floor(pIdx / width);
      const px = pIdx - py * width;
      const srcBase = pIdx * 4;
      const dstBase = ((py - minY) * compW + (px - minX)) * 4;
      compData[dstBase] = data[srcBase]!;
      compData[dstBase + 1] = data[srcBase + 1]!;
      compData[dstBase + 2] = data[srcBase + 2]!;
      compData[dstBase + 3] = data[srcBase + 3]!;
    }

    components.push({
      left: offsetX + minX,
      top: offsetY + minY,
      width: compW,
      height: compH,
      pixelCount: tail,
      rgba: { width: compW, height: compH, data: compData },
    });
  }

  components.sort((a, b) => {
    if (b.pixelCount !== a.pixelCount) return b.pixelCount - a.pixelCount;
    if (a.top !== b.top) return a.top - b.top;
    return a.left - b.left;
  });

  return components;
}

/** 射线法判断点是否在闭合多边形内部。 */
function pointInPolygon(px: number, py: number, polygon: Array<[number, number]>): boolean {
  let inside = false;
  const len = polygon.length;
  for (let i = 0, j = len - 1; i < len; j = i++) {
    const xi = polygon[i]![0];
    const yi = polygon[i]![1];
    const xj = polygon[j]![0];
    const yj = polygon[j]![1];
    const straddles = (yi > py) !== (yj > py);
    if (!straddles) continue;
    const crossX = ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (px < crossX) {
      inside = !inside;
    }
  }
  return inside;
}

const EDT_INF = 1e12;

/** 计算一维抛物线包络平方欧氏距离变换，供多边形切缝精确出血扩张使用。 */
function edt1d(
  f: Float64Array,
  n: number,
  out: Float64Array,
  v: Int32Array,
  z: Float64Array,
): void {
  let k = 0;
  v[0] = 0;
  z[0] = Number.NEGATIVE_INFINITY;
  z[1] = Number.POSITIVE_INFINITY;

  for (let q = 1; q < n; q++) {
    let vk = v[k]!;
    let s = (f[q]! + q * q - (f[vk]! + vk * vk)) / (2 * q - 2 * vk);
    while (s <= z[k]!) {
      k--;
      vk = v[k]!;
      s = (f[q]! + q * q - (f[vk]! + vk * vk)) / (2 * q - 2 * vk);
    }
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = Number.POSITIVE_INFINITY;
  }

  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1]! < q) {
      k++;
    }
    const dq = q - v[k]!;
    out[q] = dq * dq + f[v[k]!]!;
  }
}

/** 计算二维二值掩膜的精确平方欧氏距离场，确保仅在真实切缝两侧产生出血而不在外轮廓生出伪边。 */
function computeSquaredEdt2d(mask: Uint8Array, width: number, height: number): Float64Array {
  const total = width * height;
  const grid = new Float64Array(total);
  for (let i = 0; i < total; i++) {
    grid[i] = mask[i] !== 0 ? 0 : EDT_INF;
  }

  const maxAxis = Math.max(width, height);
  const f = new Float64Array(maxAxis);
  const d = new Float64Array(maxAxis);
  const v = new Int32Array(maxAxis);
  const z = new Float64Array(maxAxis + 1);

  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) {
      f[y] = grid[y * width + x]!;
    }
    edt1d(f, height, d, v, z);
    for (let y = 0; y < height; y++) {
      grid[y * width + x] = d[y]!;
    }
  }

  for (let y = 0; y < height; y++) {
    const rowBase = y * width;
    for (let x = 0; x < width; x++) {
      f[x] = grid[rowBase + x]!;
    }
    edt1d(f, width, d, v, z);
    for (let x = 0; x < width; x++) {
      grid[rowBase + x] = d[x]!;
    }
  }

  return grid;
}

/**
 * 按画布坐标系多边形切分图层为目标部件与剩余底图，并在真实切缝两侧按 overlapPx 保留防裂出血重叠。
 */
export function splitRgbaByPolygon(
  rgba: RgbaBuffer,
  offsetX: number,
  offsetY: number,
  polygon: Array<[number, number]>,
  overlapPx: number,
): { part: TrimmedRgba | null; remainder: TrimmedRgba | null } {
  if (polygon.length < 3) {
    throw new PsdDocError("split_polygon 需要至少 3 个多边形顶点", "INVALID_POLYGON");
  }
  if (!Number.isFinite(overlapPx) || overlapPx < 0) {
    throw new PsdDocError(`overlapPx 必须为非负有限数，当前值: ${overlapPx}`, "INVALID_OP_ARG");
  }

  for (const pt of polygon) {
    const x = pt[0];
    const y = pt[1];
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new PsdDocError("多边形顶点坐标必须为有限数值", "INVALID_POLYGON");
    }
  }

  const { width, height, data } = rgba;
  const total = width * height;
  const insideMask = new Uint8Array(total);
  const outsideMask = new Uint8Array(total);

  for (let y = 0; y < height; y++) {
    const cy = offsetY + y + 0.5;
    const rowBase = y * width;
    for (let x = 0; x < width; x++) {
      const pIdx = rowBase + x;
      const alpha = data[pIdx * 4 + 3]!;
      if (alpha === 0) continue;
      const cx = offsetX + x + 0.5;
      const inside = pointInPolygon(cx, cy, polygon);
      if (inside) {
        insideMask[pIdx] = 1;
      } else {
        outsideMask[pIdx] = 1;
      }
    }
  }

  const overlapSq = overlapPx * overlapPx;
  const distToIn = overlapSq > 0 ? computeSquaredEdt2d(insideMask, width, height) : null;
  const distToOut = overlapSq > 0 ? computeSquaredEdt2d(outsideMask, width, height) : null;

  const partData = new Uint8ClampedArray(data.length);
  const remData = new Uint8ClampedArray(data.length);

  for (let pIdx = 0; pIdx < total; pIdx++) {
    const idx = pIdx * 4;
    const alpha = data[idx + 3]!;
    if (alpha === 0) continue;

    const inPart =
      insideMask[pIdx] !== 0 || (distToIn !== null && distToIn[pIdx]! <= overlapSq);
    const inRem =
      outsideMask[pIdx] !== 0 || (distToOut !== null && distToOut[pIdx]! <= overlapSq);

    const r = data[idx]!;
    const g = data[idx + 1]!;
    const b = data[idx + 2]!;
    if (inPart) {
      partData[idx] = r;
      partData[idx + 1] = g;
      partData[idx + 2] = b;
      partData[idx + 3] = alpha;
    }
    if (inRem) {
      remData[idx] = r;
      remData[idx + 1] = g;
      remData[idx + 2] = b;
      remData[idx + 3] = alpha;
    }
  }

  const partBuf: RgbaBuffer = { width, height, data: partData };
  const remBuf: RgbaBuffer = { width, height, data: remData };
  const part = trimAlphaBounds(partBuf, offsetX, offsetY);
  const remainder = trimAlphaBounds(remBuf, offsetX, offsetY);
  return { part, remainder };
}

/** 深拷贝单个文档节点，确保算子执行不污染历史修订中的不可变清单。 */
export function cloneNode(node: PsdDocNode): PsdDocNode {
  const tags = node.tags ? [...node.tags] : undefined;
  if (node.kind === "layer") {
    const cloned: PsdDocLayerNode = {
      ...node,
      ...(tags ? { tags } : {}),
    };
    return cloned;
  }
  const clonedChildren = node.children.map((child) => cloneNode(child));
  const clonedGroup: PsdDocGroupNode = {
    ...node,
    ...(tags ? { tags } : {}),
    children: clonedChildren,
  };
  return clonedGroup;
}

/** 深拷贝整份清单，保证每次 applyOps 产出严格不可变快照。 */
export function cloneManifest(manifest: PsdDocManifest): PsdDocManifest {
  const clonedNodes = manifest.nodes.map((node) => cloneNode(node));
  return {
    canvas: {
      width: manifest.canvas.width,
      height: manifest.canvas.height,
    },
    nextLyid: manifest.nextLyid,
    ...(manifest.flippedHorizontal ? { flippedHorizontal: true } : {}),
    nodes: clonedNodes,
  };
}

/** 建立全树 lyid -> 节点位置索引并校验全局唯一性，杜绝节点标识冲突。 */
export function indexNodes(nodes: PsdDocNode[]): Map<number, NodeLocation> {
  const index = new Map<number, NodeLocation>();

  const walk = (list: PsdDocNode[], parent: PsdDocGroupNode | null): void => {
    for (let i = 0; i < list.length; i++) {
      const node = list[i]!;
      if (index.has(node.lyid)) {
        throw new PsdDocError(`清单存在重复节点 lyid: ${node.lyid}`, "DUPLICATE_LYID");
      }
      index.set(node.lyid, { node, parent, list, index: i });
      if (node.kind === "group") {
        walk(node.children, node);
      }
    }
  };

  walk(nodes, null);
  return index;
}

/** 收集节点及其全部后代的 lyid 集合，用于环路检测与删除变更统计。 */
export function collectSubtreeLyids(node: PsdDocNode, out: Set<number>): void {
  out.add(node.lyid);
  if (node.kind === "group") {
    for (const child of node.children) {
      collectSubtreeLyids(child, out);
    }
  }
}

/** 判断 targetLyid 是否与 ancestor 相同或位于其子树内，用于拦截非法成环重挂载。 */
export function containsLyid(ancestor: PsdDocNode, targetLyid: number): boolean {
  if (ancestor.lyid === targetLyid) return true;
  if (ancestor.kind !== "group") return false;
  for (const child of ancestor.children) {
    if (containsLyid(child, targetLyid)) return true;
  }
  return false;
}

/** 比较两个可选标签数组是否严格一致。 */
function sameTags(a: string[] | undefined, b: string[] | undefined): boolean {
  const lenA = a ? a.length : 0;
  const lenB = b ? b.length : 0;
  if (lenA !== lenB) return false;
  if (lenA === 0) return true;
  for (let i = 0; i < lenA; i++) {
    if (a![i] !== b![i]) return false;
  }
  return true;
}

/** 展平清单树为父节点与下标映射，用于精准计算两次修订间的差异摘要。 */
function flattenForDiff(nodes: PsdDocNode[]): Map<number, FlatDiffEntry> {
  const map = new Map<number, FlatDiffEntry>();
  const walk = (list: PsdDocNode[], parentLyid: number | null): void => {
    for (let i = 0; i < list.length; i++) {
      const node = list[i]!;
      map.set(node.lyid, { node, parentLyid, index: i });
      if (node.kind === "group") {
        walk(node.children, node.lyid);
      }
    }
  };
  walk(nodes, null);
  return map;
}

/** 计算两次修订清单间的新增、删除、像素变更、属性变更与位置移动节点集合。 */
export function diffManifests(
  fromManifest: PsdDocManifest,
  toManifest: PsdDocManifest,
): PsdDocDiffSummary {
  const fromMap = flattenForDiff(fromManifest.nodes);
  const toMap = flattenForDiff(toManifest.nodes);

  const addedLyids: number[] = [];
  const removedLyids: number[] = [];
  const modifiedPixelLyids: number[] = [];
  const modifiedPropLyids: number[] = [];
  const movedLyids: number[] = [];

  for (const [lyid] of toMap) {
    if (!fromMap.has(lyid)) {
      addedLyids.push(lyid);
    }
  }

  for (const [lyid, fromEntry] of fromMap) {
    const toEntry = toMap.get(lyid);
    if (!toEntry) {
      removedLyids.push(lyid);
      continue;
    }

    const a = fromEntry.node;
    const b = toEntry.node;

    if (fromEntry.parentLyid !== toEntry.parentLyid || fromEntry.index !== toEntry.index) {
      movedLyids.push(lyid);
    }

    if (a.kind !== b.kind) {
      modifiedPixelLyids.push(lyid);
      modifiedPropLyids.push(lyid);
      continue;
    }

    const commonPropChanged =
      a.name !== b.name ||
      a.hidden !== b.hidden ||
      a.opacity !== b.opacity ||
      a.blendMode !== b.blendMode ||
      a.clipping !== b.clipping ||
      a.variantRole !== b.variantRole ||
      !sameTags(a.tags, b.tags);

    if (a.kind === "layer" && b.kind === "layer") {
      const pixelChanged =
        a.blobHash !== b.blobHash || a.width !== b.width || a.height !== b.height;
      if (pixelChanged) {
        modifiedPixelLyids.push(lyid);
      }
      const coordChanged = a.left !== b.left || a.top !== b.top;
      if (commonPropChanged || coordChanged) {
        modifiedPropLyids.push(lyid);
      }
    } else if (a.kind === "group" && b.kind === "group") {
      const openedChanged = Boolean(a.opened ?? true) !== Boolean(b.opened ?? true);
      if (commonPropChanged || openedChanged) {
        modifiedPropLyids.push(lyid);
      }
    }
  }

  const asc = (x: number, y: number): number => x - y;
  addedLyids.sort(asc);
  removedLyids.sort(asc);
  modifiedPixelLyids.sort(asc);
  modifiedPropLyids.sort(asc);
  movedLyids.sort(asc);

  return {
    addedLyids,
    removedLyids,
    modifiedPixelLyids,
    modifiedPropLyids,
    movedLyids,
  };
}

/**
 * 将清单节点树按自底向上绘制顺序展开为扁平叶子图层列表，
 * 同步继承父分组的显隐与不透明度，供单源渲染与事件广播直接消费。
 */
export function flattenPsdDocLayers(
  manifest: PsdDocManifest,
  opts?: { includeHidden?: boolean; blobUrlBuilder?: (blobHash: string) => string },
): PsdDocFlatLayer[] {
  const includeHidden = opts?.includeHidden !== false;
  const out: PsdDocFlatLayer[] = [];
  let orderIndex = 0;

  const walk = (
    nodes: PsdDocNode[],
    groupPath: string[],
    parentHidden: boolean,
    parentOpacity: number,
  ): void => {
    for (const node of nodes) {
      const hidden = parentHidden || node.hidden;
      const opacity = Math.max(0, Math.min(1, parentOpacity * node.opacity));
      if (node.kind === "group") {
        walk(node.children, [...groupPath, node.name], hidden, opacity);
        continue;
      }
      if (!includeHidden && hidden) continue;
      if (node.width < 1 || node.height < 1 || !node.blobHash) continue;
      out.push({
        lyid: node.lyid,
        name: node.name,
        blobHash: node.blobHash,
        left: node.left,
        top: node.top,
        width: node.width,
        height: node.height,
        opacity,
        visible: !hidden,
        blendMode: node.blendMode,
        groupPath: [...groupPath],
        orderIndex: orderIndex++,
        ...(opts?.blobUrlBuilder ? { imageUrl: opts.blobUrlBuilder(node.blobHash) } : {}),
      });
    }
  };

  walk(manifest.nodes, [], false, 1);
  return out;
}
