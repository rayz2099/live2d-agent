/**
 * `psd_inspect` 紧凑序列化工具（从 decompose-extension.ts 拆分以控制单文件 <= 1000 行）。
 *
 * 递归遍历整棵 PSD 图层树以保证深层节点不丢失、`totalLayers` 与 `truncated` 精确无误，
 * 同时去掉冗余路径/哈希并支持 `lyids` 精确筛选与 `maxLayers` 全局预算截断。
 */

interface RawNode {
  lyid?: number;
  name?: string;
  kind?: string;
  hidden?: boolean;
  opacity?: number;
  blendMode?: string;
  clipping?: boolean;
  left?: number;
  top?: number;
  width?: number;
  height?: number;
  variantRole?: string;
  children?: RawNode[];
  [k: string]: unknown;
}

export interface PsdInspectFormatOptions {
  compact?: boolean;
  lyids?: readonly number[];
  maxLayers?: number;
}

function slimNode(node: RawNode): Record<string, unknown> {
  const out: Record<string, unknown> = {
    lyid: node.lyid,
    name: node.name,
  };
  if (node.kind) out.kind = node.kind;
  if (node.hidden) out.hidden = true;
  if (node.opacity !== undefined && node.opacity !== 1) out.opacity = Math.round(node.opacity * 1000) / 1000;
  if (node.blendMode && node.blendMode !== "normal") out.blendMode = node.blendMode;
  if (node.clipping) out.clipping = true;
  if (node.width !== undefined && node.height !== undefined) {
    out.bounds = [node.left ?? 0, node.top ?? 0, node.width, node.height];
  }
  if (node.variantRole && node.variantRole !== "base") out.variantRole = node.variantRole;
  return out;
}

function countAllNodes(nodes: readonly RawNode[]): number {
  let total = 0;
  for (const n of nodes) {
    total++;
    if (Array.isArray(n.children) && n.children.length > 0) total += countAllNodes(n.children);
  }
  return total;
}

function buildCompactTree(
  nodes: readonly RawNode[],
  stats: { returned: number; limit: number },
): { items: Record<string, unknown>[]; omitted: boolean } {
  const items: Record<string, unknown>[] = [];
  let omitted = false;
  for (const n of nodes) {
    if (stats.returned >= stats.limit) {
      omitted = true;
      break;
    }
    stats.returned++;
    const item = slimNode(n);
    if (Array.isArray(n.children) && n.children.length > 0) {
      const sub = buildCompactTree(n.children, stats);
      item.children = sub.items;
      if (sub.omitted) {
        item.totalChildren = n.children.length;
        item.childrenTruncated = true;
        omitted = true;
      }
    }
    items.push(item);
  }
  return { items, omitted };
}

function collectByLyids(
  nodes: readonly RawNode[],
  allow: ReadonlySet<number>,
  acc: Record<string, unknown>[],
  stats: { matched: number; limit: number },
): void {
  for (const n of nodes) {
    if (n.lyid !== undefined && allow.has(n.lyid)) {
      stats.matched++;
      if (acc.length < stats.limit) {
        acc.push(slimNode(n));
      }
    }
    if (Array.isArray(n.children) && n.children.length > 0) {
      collectByLyids(n.children, allow, acc, stats);
    }
  }
}

export function formatPsdInspectResult(state: Record<string, unknown>, opts: PsdInspectFormatOptions): string {
  if (opts.compact === false) {
    return JSON.stringify(state, null, 2);
  }
  const allow = opts.lyids && opts.lyids.length > 0 ? new Set(opts.lyids) : null;
  const maxLayers = Math.max(1, Math.min(500, Math.round(opts.maxLayers ?? 120)));
  const rawLayers = Array.isArray(state.layers) ? (state.layers as RawNode[]) : [];
  const totalLayers = countAllNodes(rawLayers);

  let compactLayers: Record<string, unknown>[];
  let returnedLayers: number;
  let truncated: boolean;

  if (allow) {
    const stats = { matched: 0, limit: maxLayers };
    compactLayers = [];
    collectByLyids(rawLayers, allow, compactLayers, stats);
    returnedLayers = compactLayers.length;
    truncated = stats.matched > returnedLayers;
  } else {
    const stats = { returned: 0, limit: maxLayers };
    const tree = buildCompactTree(rawLayers, stats);
    compactLayers = tree.items;
    returnedLayers = stats.returned;
    truncated = totalLayers > returnedLayers;
  }

  const summary: Record<string, unknown> = {
    initialized: state.initialized,
    revId: state.revId,
    isFlatSingleLayer: state.isFlatSingleLayer,
    canvas: state.canvas,
    totalLayers,
    returnedLayers,
    truncated,
    ...(truncated ? { hint: "图层已截断，可传 lyids=[...] 精确查看指定图层，或 compact=false 读取全量" } : {}),
    layers: compactLayers,
  };
  if (state.plan !== undefined) summary.plan = state.plan;
  if (state.latestRsi !== undefined) summary.latestRsi = state.latestRsi;
  if (state.pendingBatches !== undefined) summary.pendingBatches = state.pendingBatches;
  if (state.accelerators !== undefined) summary.accelerators = state.accelerators;
  return JSON.stringify(summary);
}
