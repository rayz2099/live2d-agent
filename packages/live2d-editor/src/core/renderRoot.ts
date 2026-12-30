/**
 * 依据组织树（rootChildren / parts.children）派生渲染器消费的 renderRoot。
 *
 * 1:1 对齐 vendor/psd2live/umamo/src/main/kotlin/org/umamo/runtime/model/RenderRootDerive.kt：
 * - 面板顺序（rootChildren / part.children / _childGuids）为「上层在前」，渲染序为「由后到前」，逐层逆序遍历；
 * - PASS_THROUGH 部件透明穿透，子节点直接提升到父渲染组参与 drawOrder 排序与同序 tie-break；
 * - GROUPED / ISOLATED 部件保留 RenderGroup 边界，ISOLATED 同时展开并去重 maskedByParts；
 * - 末尾兜底追加未被组织树引用的游离网格，避免静默丢弃。
 */

import { expandCompositeMasks } from './evalState';
import {
  DEFAULT_DRAW_ORDER,
  type ChildRef,
  type Composite,
  type Live2dProject,
  type Part,
  type RenderGroup,
  type RenderNode,
} from './model';

function resolveIsolatedComposite(part: Part, partById: Map<string, Part>): Composite | null {
  if (part.groupMode !== 'ISOLATED') return null;
  const expanded = [...new Set(expandCompositeMasks(part.composite, partById))];
  // 渲染树只消费展开后的网格遮罩列表，清空 maskedByParts 避免后续消费者重复遮罩。
  return {
    ...part.composite,
    multiply: { ...part.composite.multiply },
    screen: { ...part.composite.screen },
    maskedBy: expanded,
    maskedByParts: [],
  };
}

/** 依据 parts 树、groupMode 与 rootChildren 派生求值器所需的 renderRoot。 */
export function deriveRenderRoot(project: Live2dProject): RenderGroup {
  const partById = new Map<string, Part>();
  for (const p of project.parts) partById.set(p.id, p);
  const meshIds = new Set(project.meshes.map((m) => m.id));

  const collect = (children: readonly ChildRef[], into: RenderNode[], visited: Set<string>): void => {
    // 面板序 top = front，渲染序 back-to-front，故逆序收集保证同 drawOrder 时下层先画、上层盖在前面。
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i]!;
      if (child.kind === 'mesh') {
        if (meshIds.has(child.id)) into.push({ kind: 'mesh', id: child.id });
        continue;
      }
      const part = partById.get(child.id);
      if (!part || visited.has(part.id)) continue;
      visited.add(part.id);
      if (part.groupMode === 'PASS_THROUGH') {
        collect(part.children, into, visited);
      } else {
        const groupChildren: RenderNode[] = [];
        collect(part.children, groupChildren, visited);
        into.push({
          kind: 'group',
          part: part.id,
          drawOrder: part.drawOrder,
          children: groupChildren,
          channels: part.channels,
          composite: resolveIsolatedComposite(part, partById),
        });
      }
      visited.delete(part.id);
    }
  };

  const rootNodes: RenderNode[] = [];
  collect(project.rootChildren, rootNodes, new Set<string>());

  const placed = new Set<string>();
  const collectPlaced = (node: RenderNode): void => {
    if (node.kind === 'mesh') {
      placed.add(node.id);
      return;
    }
    for (const ch of node.children) collectPlaced(ch);
  };
  for (const node of rootNodes) collectPlaced(node);
  for (const m of project.meshes) {
    if (!placed.has(m.id)) rootNodes.push({ kind: 'mesh', id: m.id });
  }

  return {
    kind: 'group',
    part: null,
    drawOrder: DEFAULT_DRAW_ORDER,
    children: rootNodes,
    channels: {},
    composite: null,
  };
}
