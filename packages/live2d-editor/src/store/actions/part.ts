import { DEFAULT_DRAW_ORDER, createDefaultComposite } from '../../core/model';
import type { AlphaBlend, ChildRef, ColorBlend, GroupMode, Live2dProject, Part } from '../../core/model';
import { deriveRenderRoot } from '../../core/renderRoot';
import { docStore } from '../doc';

/** 生成工程内唯一的 Part ID（符合 ADR-0009 命名规则）。 */
function nextPartId(project: Live2dProject, base = 'Part'): string {
  const existing = new Set(project.parts.map((part) => part.id));
  const clean = base.replace(/[^A-Za-z0-9_]/g, '_') || 'Part';
  if (!existing.has(clean)) return clean;
  let seq = 1;
  while (existing.has(`${clean}_${seq}`)) seq++;
  return `${clean}_${seq}`;
}

/** 在父级部件下新建一个部件节点，并重新派生 renderRoot。 */
export function createPart(name: string, parentPartId: string | null = null): string {
  let createdId = '';
  docStore.update('新建部件', (draft) => {
    const id = nextPartId(draft, name.startsWith('Part') ? name : `Part_${name}`);
    createdId = id;
    const part: Part = {
      id,
      name,
      children: [],
      visible: true,
      sketch: false,
      selectable: true,
      groupMode: 'PASS_THROUGH',
      drawOrder: DEFAULT_DRAW_ORDER,
      channels: {},
      composite: createDefaultComposite(),
      shapes: [],
    };
    draft.parts.push(part);
    const ref: ChildRef = { kind: 'part', id };
    const parent = parentPartId ? draft.parts.find((item) => item.id === parentPartId) : null;
    if (parent) {
      parent.children.push(ref);
    } else {
      draft.rootChildren.push(ref);
    }
    draft.renderRoot = deriveRenderRoot(draft);
  });
  return createdId;
}

/** 更新部件基础属性（名称、可见性、可选性、分组模式、绘制顺序等）。 */
export function updatePart(
  partId: string,
  patch: Partial<Pick<Part, 'name' | 'visible' | 'sketch' | 'selectable' | 'groupMode' | 'drawOrder'>>,
): void {
  docStore.update('更新部件属性', (draft) => {
    const part = draft.parts.find((item) => item.id === partId);
    if (!part) return;
    Object.assign(part, patch);
    if (patch.groupMode !== undefined || patch.drawOrder !== undefined) {
      draft.renderRoot = deriveRenderRoot(draft);
    }
  });
}

/** 修改部件 ID 并级联同步所有父子引用、变形器 part 指针与 renderRoot。 */
export function renamePartId(oldId: string, nextId: string): boolean {
  if (!nextId || oldId === nextId) return false;
  let renamed = false;
  docStore.update('重命名部件 ID', (draft) => {
    if (draft.parts.some((item) => item.id === nextId)) return;
    const target = draft.parts.find((item) => item.id === oldId);
    if (!target) return;
    target.id = nextId;
    const syncRef = (ref: ChildRef) => {
      if (ref.kind === 'part' && ref.id === oldId) ref.id = nextId;
    };
    draft.rootChildren.forEach(syncRef);
    for (const part of draft.parts) {
      part.children.forEach(syncRef);
      part.composite.maskedByParts = part.composite.maskedByParts.map((id) => (id === oldId ? nextId : id));
    }
    for (const def of draft.deformers) {
      if (def.part === oldId) def.part = nextId;
    }
    if (draft.rootPart === oldId) draft.rootPart = nextId;
    draft.renderRoot = deriveRenderRoot(draft);
    renamed = true;
  });
  return renamed;
}

/** 切换 Cubism 5.3 离屏隔离分组（ISOLATED / GROUPED / PASS_THROUGH）。 */
export function setPartGroupMode(partId: string, groupMode: GroupMode): void {
  updatePart(partId, { groupMode });
}

/** 更新部件合成参数（混合模式、透明混合、不透明度、蒙版、反转蒙版、乘色/滤色）。 */
export function updatePartComposite(
  partId: string,
  patch: Partial<{
    blend: ColorBlend;
    alphaBlend: AlphaBlend;
    opacity: number;
    invertMask: boolean;
    maskedBy: string[];
    maskedByParts: string[];
    multiply: Part['composite']['multiply'];
    screen: Part['composite']['screen'];
  }>,
): void {
  docStore.update('更新部件合成属性', (draft) => {
    const part = draft.parts.find((item) => item.id === partId);
    if (!part) return;
    Object.assign(part.composite, patch);
    draft.renderRoot = deriveRenderRoot(draft);
  });
}

/** 删除部件并把它的子节点提升回 rootChildren，避免丢失现有网格。 */
export function deletePart(partId: string): void {
  docStore.update('删除部件', (draft) => {
    const idx = draft.parts.findIndex((item) => item.id === partId);
    if (idx < 0) return;
    const removed = draft.parts[idx]!;
    draft.parts.splice(idx, 1);

    const dropRef = (list: ChildRef[]) => list.filter((ref) => !(ref.kind === 'part' && ref.id === partId));
    draft.rootChildren = dropRef(draft.rootChildren);
    for (const part of draft.parts) {
      part.children = dropRef(part.children);
    }
    draft.rootChildren.push(...removed.children);
    for (const def of draft.deformers) {
      if (def.part === partId) def.part = null;
    }
    draft.renderRoot = deriveRenderRoot(draft);
  });
}

/** 查找某个部件所属的父部件 ID（根级返回 null）。 */
export function findParentPartId(project: Live2dProject, child: ChildRef): string | null {
  for (const part of project.parts) {
    if (part.children.some((item) => item.kind === child.kind && item.id === child.id)) return part.id;
  }
  return null;
}
