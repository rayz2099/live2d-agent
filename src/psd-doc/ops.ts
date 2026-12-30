import { compositeDocument } from "./compositor";
import {
  cloneManifest,
  cloneNode,
  collectSubtreeLyids,
  containsLyid,
  findConnectedComponents8,
  indexNodes,
  splitRgbaByPolygon,
} from "./ops-geom";
import {
  flipRgbaHorizontal,
  resolvePixelPayload,
  trimAlphaBounds,
  type BlobStore,
} from "./png-codec";
import {
  assertValidBlendMode,
  assertValidOpacity,
  PsdDocError,
  type PsdBlendMode,
  type PsdDocApplyResult,
  type PsdDocEditOp,
  type PsdDocGroupNode,
  type PsdDocLayerNode,
  type PsdDocManifest,
  type PsdDocNode,
  type RgbaBuffer,
} from "./types";

/** 分配下一个全局唯一正整数 lyid，并自增清单计数器。 */
function allocLyid(manifest: PsdDocManifest): number {
  const used = indexNodes(manifest.nodes);
  let candidate = Math.max(1, manifest.nextLyid);
  while (used.has(candidate)) {
    candidate++;
  }
  manifest.nextLyid = candidate + 1;
  return candidate;
}

/** 校验非空名称，防止空字符串或缺失字段导致图层/分组名称破坏下游路径解析。 */
function assertNonEmptyName(name: unknown, label: string): string {
  if (typeof name !== "string") {
    throw new PsdDocError(`${label}不能为空`, "INVALID_NAME");
  }
  const trimmed = name.trim();
  if (!trimmed) {
    throw new PsdDocError(`${label}不能为空`, "INVALID_NAME");
  }
  return trimmed;
}

/** 校验有限整数坐标，确保像素对齐与 PSD 写入边界精确。 */
function assertIntCoord(val: number, field: string): number {
  if (!Number.isInteger(val)) {
    throw new PsdDocError(`${field} 必须为整数，当前值: ${val}`, "INVALID_COORD");
  }
  return val;
}

/** 校验并解析插入目标容器数组，拒绝向叶子图层或不存在分组插入子节点。 */
function resolveTargetList(
  manifest: PsdDocManifest,
  parentGroupLyid: number | null | undefined,
): PsdDocNode[] {
  if (parentGroupLyid === undefined || parentGroupLyid === null) {
    return manifest.nodes;
  }
  const idx = indexNodes(manifest.nodes);
  const loc = idx.get(parentGroupLyid);
  if (!loc) {
    throw new PsdDocError(`目标父分组不存在: lyid=${parentGroupLyid}`, "NODE_NOT_FOUND");
  }
  if (loc.node.kind !== "group") {
    throw new PsdDocError(`目标节点不是分组: lyid=${parentGroupLyid}`, "INVALID_OP_TARGET");
  }
  return loc.node.children;
}

/** 按指定下标插入节点列表，拒绝负数或越界下标以避免静默错位。 */
function insertNodesAt(list: PsdDocNode[], items: PsdDocNode[], index?: number): void {
  if (index === undefined) {
    list.push(...items);
    return;
  }
  if (!Number.isInteger(index) || index < 0 || index > list.length) {
    throw new PsdDocError(`插入下标越界: index=${index}, 当前长度=${list.length}`, "INVALID_INDEX");
  }
  list.splice(index, 0, ...items);
}

/** 校验叶子图层混合模式，禁止把仅适用于分组的 pass through 赋给叶子层。 */
function assertLayerBlendMode(mode: PsdBlendMode): PsdBlendMode {
  assertValidBlendMode(mode);
  if (mode === "pass through") {
    throw new PsdDocError("叶子图层不支持 pass through 混合模式", "INVALID_BLEND_MODE");
  }
  return mode;
}

/** 处理 add_layer：解码直通像素、裁切紧致包围盒入库并插入指定父容器。 */
async function opAddLayer(
  manifest: PsdDocManifest,
  op: Extract<PsdDocEditOp, { op: "add_layer" }>,
  blobStore: BlobStore,
  changed: Set<number>,
): Promise<void> {
  const name = assertNonEmptyName(op.name, "图层名称");
  const left = assertIntCoord(op.left, "left");
  const top = assertIntCoord(op.top, "top");
  const opacity = assertValidOpacity(op.opacity ?? 1);
  const blendMode = assertLayerBlendMode(op.blendMode ?? "normal");

  const rgba = resolvePixelPayload(op.pixels);
  const trimmed = trimAlphaBounds(rgba, left, top);
  if (!trimmed) {
    throw new PsdDocError(`add_layer(${name}) 输入像素全透明，拒绝创建空层`, "EMPTY_PIXELS");
  }

  const stored = await blobStore.putRgba(trimmed.rgba);
  const targetList = resolveTargetList(manifest, op.parentGroupLyid);
  const lyid = allocLyid(manifest);
  const node: PsdDocLayerNode = {
    kind: "layer",
    lyid,
    name,
    hidden: Boolean(op.hidden),
    opacity,
    blendMode,
    clipping: Boolean(op.clipping),
    left: trimmed.left,
    top: trimmed.top,
    width: trimmed.width,
    height: trimmed.height,
    blobHash: stored.blobHash,
    ...(op.tags ? { tags: [...op.tags] } : {}),
    ...(op.variantRole ? { variantRole: op.variantRole } : {}),
  };

  insertNodesAt(targetList, [node], op.index);
  changed.add(lyid);
}

/** 处理 replace_layer_pixels：原位替换像素与坐标并保留 lyid、顺序与所有图层属性。 */
async function opReplaceLayerPixels(
  manifest: PsdDocManifest,
  op: Extract<PsdDocEditOp, { op: "replace_layer_pixels" }>,
  blobStore: BlobStore,
  changed: Set<number>,
): Promise<void> {
  const left = assertIntCoord(op.left, "left");
  const top = assertIntCoord(op.top, "top");
  const idx = indexNodes(manifest.nodes);
  const loc = idx.get(op.lyid);
  if (!loc) {
    throw new PsdDocError(`目标图层不存在: lyid=${op.lyid}`, "NODE_NOT_FOUND");
  }
  if (loc.node.kind !== "layer") {
    throw new PsdDocError(`不能对分组执行像素替换: lyid=${op.lyid}`, "INVALID_OP_TARGET");
  }

  const rgba = resolvePixelPayload(op.pixels);
  const trimmed = trimAlphaBounds(rgba, left, top);
  if (!trimmed) {
    throw new PsdDocError(`replace_layer_pixels(lyid=${op.lyid}) 输入像素全透明`, "EMPTY_PIXELS");
  }

  const stored = await blobStore.putRgba(trimmed.rgba);
  loc.node.left = trimmed.left;
  loc.node.top = trimmed.top;
  loc.node.width = trimmed.width;
  loc.node.height = trimmed.height;
  loc.node.blobHash = stored.blobHash;
  delete loc.node.rawSourceLyid;
  changed.add(loc.node.lyid);
}

/** 处理 split_connected：按 8 连通域拆分为同级图层并包入新分组，原位替换源图层。 */
async function opSplitConnected(
  manifest: PsdDocManifest,
  op: Extract<PsdDocEditOp, { op: "split_connected" }>,
  blobStore: BlobStore,
  changed: Set<number>,
): Promise<void> {
  const idx = indexNodes(manifest.nodes);
  const loc = idx.get(op.lyid);
  if (!loc) {
    throw new PsdDocError(`源图层不存在: lyid=${op.lyid}`, "NODE_NOT_FOUND");
  }
  if (loc.node.kind !== "layer") {
    throw new PsdDocError(`不能对分组执行连通域拆分: lyid=${op.lyid}`, "INVALID_OP_TARGET");
  }
  const src = loc.node;
  if (src.width < 1 || src.height < 1 || !src.blobHash) {
    throw new PsdDocError(`源图层无有效像素，无法执行连通域拆分: lyid=${src.lyid}`, "EMPTY_PIXELS");
  }

  const rgba = await blobStore.getRgba(src.blobHash);
  const minPixels = op.minPixels ?? 1;
  const comps = findConnectedComponents8(rgba, src.left, src.top, minPixels);
  if (comps.length === 0) {
    throw new PsdDocError(
      `图层 lyid=${src.lyid} 没有满足 minPixels=${minPixels} 的连通区域`,
      "EMPTY_SPLIT",
    );
  }

  const groupName = op.groupName ? assertNonEmptyName(op.groupName, "分组名称") : src.name;
  const groupLyid = allocLyid(manifest);
  const usePassThrough = src.blendMode === "normal" && src.opacity === 1;
  const groupBlend: PsdBlendMode = usePassThrough ? "pass through" : src.blendMode;
  const children: PsdDocLayerNode[] = [];

  for (let i = 0; i < comps.length; i++) {
    const comp = comps[i]!;
    const stored = await blobStore.putRgba(comp.rgba);
    const childLyid = allocLyid(manifest);
    const child: PsdDocLayerNode = {
      kind: "layer",
      lyid: childLyid,
      name: `${src.name}_part_${i + 1}`,
      hidden: false,
      opacity: 1,
      blendMode: "normal",
      clipping: false,
      left: comp.left,
      top: comp.top,
      width: comp.width,
      height: comp.height,
      blobHash: stored.blobHash,
      ...(src.tags ? { tags: [...src.tags] } : {}),
      ...(src.variantRole ? { variantRole: src.variantRole } : {}),
    };
    children.push(child);
    changed.add(childLyid);
  }

  const group: PsdDocGroupNode = {
    kind: "group",
    lyid: groupLyid,
    name: groupName,
    hidden: src.hidden,
    opacity: src.opacity,
    blendMode: groupBlend,
    clipping: src.clipping,
    opened: true,
    ...(src.tags ? { tags: [...src.tags] } : {}),
    ...(src.variantRole ? { variantRole: src.variantRole } : {}),
    children,
  };

  loc.list.splice(loc.index, 1, group);
  changed.add(src.lyid);
  changed.add(groupLyid);
}

/** 处理 split_polygon：按画布坐标多边形切分部件与余量（可选接缝出血），原位替换源图层。 */
async function opSplitPolygon(
  manifest: PsdDocManifest,
  op: Extract<PsdDocEditOp, { op: "split_polygon" }>,
  blobStore: BlobStore,
  changed: Set<number>,
): Promise<void> {
  const partName = assertNonEmptyName(op.partName, "部件名称");
  const idx = indexNodes(manifest.nodes);
  const loc = idx.get(op.lyid);
  if (!loc) {
    throw new PsdDocError(`源图层不存在: lyid=${op.lyid}`, "NODE_NOT_FOUND");
  }
  if (loc.node.kind !== "layer") {
    throw new PsdDocError(`不能对分组执行多边形切分: lyid=${op.lyid}`, "INVALID_OP_TARGET");
  }
  const src = loc.node;
  if (src.width < 1 || src.height < 1 || !src.blobHash) {
    throw new PsdDocError(`源图层无有效像素，无法执行多边形切分: lyid=${src.lyid}`, "EMPTY_PIXELS");
  }

  const rgba = await blobStore.getRgba(src.blobHash);
  const overlapPx = op.overlapPx ?? 0;
  const splitRes = splitRgbaByPolygon(rgba, src.left, src.top, op.polygon, overlapPx);
  if (!splitRes.part) {
    throw new PsdDocError(`多边形未覆盖源图层 lyid=${src.lyid} 的任何有效像素`, "EMPTY_SPLIT");
  }

  const replacement: PsdDocLayerNode[] = [];
  if (splitRes.remainder) {
    const rem = splitRes.remainder;
    const remStored = await blobStore.putRgba(rem.rgba);
    const remName = op.remainderName ? assertNonEmptyName(op.remainderName, "余量图层名称") : src.name;
    const remLyid = allocLyid(manifest);
    const remNode: PsdDocLayerNode = {
      kind: "layer",
      lyid: remLyid,
      name: remName,
      hidden: src.hidden,
      opacity: src.opacity,
      blendMode: src.blendMode,
      clipping: src.clipping,
      left: rem.left,
      top: rem.top,
      width: rem.width,
      height: rem.height,
      blobHash: remStored.blobHash,
      ...(src.tags ? { tags: [...src.tags] } : {}),
      ...(src.variantRole ? { variantRole: src.variantRole } : {}),
    };
    replacement.push(remNode);
    changed.add(remLyid);
  }

  const part = splitRes.part;
  const partStored = await blobStore.putRgba(part.rgba);
  const partLyid = allocLyid(manifest);
  const partNode: PsdDocLayerNode = {
    kind: "layer",
    lyid: partLyid,
    name: partName,
    hidden: src.hidden,
    opacity: src.opacity,
    blendMode: src.blendMode,
    clipping: src.clipping,
    left: part.left,
    top: part.top,
    width: part.width,
    height: part.height,
    blobHash: partStored.blobHash,
    ...(src.tags ? { tags: [...src.tags] } : {}),
    ...(src.variantRole ? { variantRole: src.variantRole } : {}),
  };
  replacement.push(partNode);
  changed.add(partLyid);
  changed.add(src.lyid);

  loc.list.splice(loc.index, 1, ...replacement);
}

/** 递归删除指定 lyid 集合的节点，可选在删组时将子节点提升至原父容器。 */
function filterNodesDeleting(
  nodes: PsdDocNode[],
  deleteSet: ReadonlySet<number>,
  keepChildren: boolean,
): PsdDocNode[] {
  const out: PsdDocNode[] = [];
  for (const node of nodes) {
    if (deleteSet.has(node.lyid)) {
      if (keepChildren && node.kind === "group") {
        const survivors = filterNodesDeleting(node.children, deleteSet, keepChildren);
        out.push(...survivors);
      }
      continue;
    }
    if (node.kind === "group") {
      node.children = filterNodesDeleting(node.children, deleteSet, keepChildren);
    }
    out.push(node);
  }
  return out;
}

/** 处理 merge_layers：按文档自底向上绘制顺序合成选中图层为单一正常直通层。 */
async function opMergeLayers(
  manifest: PsdDocManifest,
  op: Extract<PsdDocEditOp, { op: "merge_layers" }>,
  blobStore: BlobStore,
  changed: Set<number>,
): Promise<void> {
  const name = assertNonEmptyName(op.name, "合并后图层名称");
  if (op.lyids.length === 0) {
    throw new PsdDocError("merge_layers 至少需要指定 1 个图层 lyid", "INVALID_OP_ARG");
  }

  const idx = indexNodes(manifest.nodes);
  const targetSet = new Set<number>();
  for (const id of op.lyids) {
    if (targetSet.has(id)) {
      throw new PsdDocError(`merge_layers 包含重复 lyid: ${id}`, "INVALID_OP_ARG");
    }
    const loc = idx.get(id);
    if (!loc) {
      throw new PsdDocError(`待合并图层不存在: lyid=${id}`, "NODE_NOT_FOUND");
    }
    if (loc.node.kind !== "layer") {
      throw new PsdDocError(
        `merge_layers 仅接受叶子图层，分组请改用 flatten_group: lyid=${id}`,
        "INVALID_OP_TARGET",
      );
    }
    targetSet.add(id);
  }

  // 在移除源图层前确定默认落点（取第一个目标层的父容器及位置）。
  const anchorLoc = idx.get(op.lyids[0]!)!;
  const defaultParentLyid = anchorLoc.parent ? anchorLoc.parent.lyid : null;
  let defaultIdx = anchorLoc.index;
  for (let i = 0; i < anchorLoc.index; i++) {
    const prevId = anchorLoc.list[i]!.lyid;
    if (targetSet.has(prevId)) defaultIdx--;
  }

  const loadBlob = (hash: string): Promise<RgbaBuffer> => blobStore.getRgba(hash);
  const mergedRgba = await compositeDocument(manifest, loadBlob, {
    onlyLyids: targetSet,
    includeHiddenLyids: targetSet,
  });
  const trimmed = trimAlphaBounds(mergedRgba, 0, 0);

  let blobHash = "";
  let left = 0;
  let top = 0;
  let width = 0;
  let height = 0;
  if (trimmed) {
    const stored = await blobStore.putRgba(trimmed.rgba);
    blobHash = stored.blobHash;
    left = trimmed.left;
    top = trimmed.top;
    width = trimmed.width;
    height = trimmed.height;
  }

  const dstParentLyid = op.parentGroupLyid !== undefined ? op.parentGroupLyid : defaultParentLyid;
  manifest.nodes = filterNodesDeleting(manifest.nodes, targetSet, false);
  const dstList = resolveTargetList(manifest, dstParentLyid);
  const insertIdx = op.index !== undefined ? op.index : defaultIdx;
  const newLyid = allocLyid(manifest);

  const mergedNode: PsdDocLayerNode = {
    kind: "layer",
    lyid: newLyid,
    name,
    hidden: false,
    opacity: 1,
    blendMode: "normal",
    clipping: false,
    left,
    top,
    width,
    height,
    blobHash,
  };

  insertNodesAt(dstList, [mergedNode], insertIdx);
  for (const oldId of targetSet) {
    changed.add(oldId);
  }
  changed.add(newLyid);
}

/** 处理 flatten_group：将分组内剪贴蒙版、不透明度与混合模式显式烘焙为单个正常直通层。 */
async function opFlattenGroup(
  manifest: PsdDocManifest,
  op: Extract<PsdDocEditOp, { op: "flatten_group" }>,
  blobStore: BlobStore,
  changed: Set<number>,
): Promise<void> {
  const idx = indexNodes(manifest.nodes);
  const loc = idx.get(op.groupLyid);
  if (!loc) {
    throw new PsdDocError(`待拍平分组不存在: lyid=${op.groupLyid}`, "NODE_NOT_FOUND");
  }
  if (loc.node.kind !== "group") {
    throw new PsdDocError(`flatten_group 目标不是分组: lyid=${op.groupLyid}`, "INVALID_OP_TARGET");
  }

  const group = loc.node;
  const outName = op.name ? assertNonEmptyName(op.name, "拍平图层名称") : group.name;
  const subManifest: PsdDocManifest = {
    canvas: manifest.canvas,
    nextLyid: manifest.nextLyid,
    nodes: [group],
  };
  const forceVisible = new Set<number>([group.lyid]);
  const loadBlob = (hash: string): Promise<RgbaBuffer> => blobStore.getRgba(hash);
  const bakedRgba = await compositeDocument(subManifest, loadBlob, {
    forceVisibleLyids: forceVisible,
  });
  const trimmed = trimAlphaBounds(bakedRgba, 0, 0);

  let blobHash = "";
  let left = 0;
  let top = 0;
  let width = 0;
  let height = 0;
  if (trimmed) {
    const stored = await blobStore.putRgba(trimmed.rgba);
    blobHash = stored.blobHash;
    left = trimmed.left;
    top = trimmed.top;
    width = trimmed.width;
    height = trimmed.height;
  }

  collectSubtreeLyids(group, changed);
  const newLyid = allocLyid(manifest);
  const flatNode: PsdDocLayerNode = {
    kind: "layer",
    lyid: newLyid,
    name: outName,
    hidden: group.hidden,
    opacity: 1,
    blendMode: "normal",
    clipping: false,
    left,
    top,
    width,
    height,
    blobHash,
    ...(group.tags ? { tags: [...group.tags] } : {}),
    ...(group.variantRole ? { variantRole: group.variantRole } : {}),
  };

  loc.list.splice(loc.index, 1, flatNode);
  changed.add(newLyid);
}

/** 处理 create_group：创建携带独立 lyid 的空分组节点并挂载到目标父容器。 */
function opCreateGroup(
  manifest: PsdDocManifest,
  op: Extract<PsdDocEditOp, { op: "create_group" }>,
  changed: Set<number>,
): void {
  const name = assertNonEmptyName(op.name, "分组名称");
  const blendMode = assertValidBlendMode(op.blendMode ?? "pass through");
  const opacity = assertValidOpacity(op.opacity ?? 1);
  const targetList = resolveTargetList(manifest, op.parentGroupLyid);
  const lyid = allocLyid(manifest);

  const group: PsdDocGroupNode = {
    kind: "group",
    lyid,
    name,
    hidden: Boolean(op.hidden),
    opacity,
    blendMode,
    clipping: Boolean(op.clipping),
    opened: true,
    ...(op.tags ? { tags: [...op.tags] } : {}),
    ...(op.variantRole ? { variantRole: op.variantRole } : {}),
    children: [],
  };

  insertNodesAt(targetList, [group], op.index);
  changed.add(lyid);
}

/** 处理 delete_nodes：按 lyid 删除图层或分组，支持 keepChildren 拆组保留子层。 */
function opDeleteNodes(
  manifest: PsdDocManifest,
  op: Extract<PsdDocEditOp, { op: "delete_nodes" }>,
  changed: Set<number>,
): void {
  if (op.lyids.length === 0) {
    throw new PsdDocError("delete_nodes 至少需要指定 1 个 lyid", "INVALID_OP_ARG");
  }
  const idx = indexNodes(manifest.nodes);
  const deleteSet = new Set<number>();
  const keepChildren = Boolean(op.keepChildren);

  for (const id of op.lyids) {
    if (deleteSet.has(id)) {
      throw new PsdDocError(`delete_nodes 包含重复 lyid: ${id}`, "INVALID_OP_ARG");
    }
    const loc = idx.get(id);
    if (!loc) {
      throw new PsdDocError(`待删除节点不存在: lyid=${id}`, "NODE_NOT_FOUND");
    }
    deleteSet.add(id);
    if (keepChildren) {
      changed.add(id);
    } else {
      collectSubtreeLyids(loc.node, changed);
    }
  }

  manifest.nodes = filterNodesDeleting(manifest.nodes, deleteSet, keepChildren);
}

/** 处理 move_nodes：在全树中重排或重挂载节点，并严格拦截自身或后代成环挂载。 */
function opMoveNodes(
  manifest: PsdDocManifest,
  op: Extract<PsdDocEditOp, { op: "move_nodes" }>,
  changed: Set<number>,
): void {
  if (op.lyids.length === 0) {
    throw new PsdDocError("move_nodes 至少需要指定 1 个 lyid", "INVALID_OP_ARG");
  }

  const idx = indexNodes(manifest.nodes);
  const moveSet = new Set<number>();
  const movedNodes: PsdDocNode[] = [];

  for (const id of op.lyids) {
    if (moveSet.has(id)) {
      throw new PsdDocError(`move_nodes 包含重复 lyid: ${id}`, "INVALID_OP_ARG");
    }
    const loc = idx.get(id);
    if (!loc) {
      throw new PsdDocError(`待移动节点不存在: lyid=${id}`, "NODE_NOT_FOUND");
    }
    moveSet.add(id);
    movedNodes.push(loc.node);
  }

  // 禁止同时选中父分组与后代节点，避免子树移动语义歧义。
  for (const a of movedNodes) {
    for (const b of movedNodes) {
      if (a.lyid !== b.lyid && containsLyid(a, b.lyid)) {
        throw new PsdDocError(
          `move_nodes 不能同时包含父分组 lyid=${a.lyid} 及其后代 lyid=${b.lyid}`,
          "INVALID_MOVE",
        );
      }
    }
  }

  const targetListPre = resolveTargetList(manifest, op.targetGroupLyid);
  if (op.targetGroupLyid !== null) {
    for (const node of movedNodes) {
      if (containsLyid(node, op.targetGroupLyid)) {
        throw new PsdDocError(
          `禁止将分组 lyid=${node.lyid} 移动到自身或后代分组 lyid=${op.targetGroupLyid} 中`,
          "MOVE_CYCLE",
        );
      }
    }
  }

  const preLen = targetListPre.length;
  if (op.index !== undefined) {
    if (!Number.isInteger(op.index) || op.index < 0 || op.index > preLen) {
      throw new PsdDocError(
        `move_nodes 目标下标越界: index=${op.index}, 当前长度=${preLen}`,
        "INVALID_INDEX",
      );
    }
  }

  manifest.nodes = filterNodesDeleting(manifest.nodes, moveSet, false);
  const dstList = resolveTargetList(manifest, op.targetGroupLyid);
  const insertIdx = op.index === undefined ? dstList.length : Math.min(op.index, dstList.length);
  dstList.splice(insertIdx, 0, ...movedNodes);

  for (const id of moveSet) {
    changed.add(id);
  }
}

/** 处理 duplicate_layer：复用内容寻址 blobHash 零拷贝复制图层并插在原层上方。 */
function opDuplicateLayer(
  manifest: PsdDocManifest,
  op: Extract<PsdDocEditOp, { op: "duplicate_layer" }>,
  changed: Set<number>,
): void {
  const idx = indexNodes(manifest.nodes);
  const loc = idx.get(op.lyid);
  if (!loc) {
    throw new PsdDocError(`待复制图层不存在: lyid=${op.lyid}`, "NODE_NOT_FOUND");
  }
  if (loc.node.kind !== "layer") {
    throw new PsdDocError(`duplicate_layer 仅支持叶子图层: lyid=${op.lyid}`, "INVALID_OP_TARGET");
  }

  const rawCopyName = op.newName !== undefined ? op.newName : (op as { name?: unknown }).name;
  const copyName =
    rawCopyName !== undefined ? assertNonEmptyName(rawCopyName, "副本名称") : `${loc.node.name} copy`;
  const cloned = cloneNode(loc.node) as PsdDocLayerNode;
  const newLyid = allocLyid(manifest);
  cloned.lyid = newLyid;
  cloned.name = copyName;
  delete cloned.rawSourceLyid;

  loc.list.splice(loc.index + 1, 0, cloned);
  changed.add(newLyid);
}

/** 处理 set_layer_props：更新图层或分组渲染属性与坐标，并对非法值严格拦截。 */
function opSetLayerProps(
  manifest: PsdDocManifest,
  op: Extract<PsdDocEditOp, { op: "set_layer_props" }>,
  changed: Set<number>,
): void {
  const idx = indexNodes(manifest.nodes);
  const loc = idx.get(op.lyid);
  if (!loc) {
    throw new PsdDocError(`目标节点不存在: lyid=${op.lyid}`, "NODE_NOT_FOUND");
  }
  const node = loc.node;

  if (op.opacity !== undefined) {
    node.opacity = assertValidOpacity(op.opacity);
  }
  if (op.blendMode !== undefined) {
    if (node.kind === "layer") {
      node.blendMode = assertLayerBlendMode(op.blendMode);
    } else {
      node.blendMode = assertValidBlendMode(op.blendMode);
    }
  }
  if (op.clipping !== undefined) {
    node.clipping = Boolean(op.clipping);
  }
  if (op.hidden !== undefined) {
    node.hidden = Boolean(op.hidden);
  }
  if (op.tags !== undefined) {
    node.tags = [...op.tags];
  }
  if (op.variantRole !== undefined) {
    node.variantRole = op.variantRole;
  }

  if (op.left !== undefined || op.top !== undefined) {
    if (node.kind !== "layer") {
      throw new PsdDocError(`分组节点不支持直接设置 left/top 坐标: lyid=${op.lyid}`, "INVALID_OP_TARGET");
    }
    if (op.left !== undefined) {
      node.left = assertIntCoord(op.left, "left");
    }
    if (op.top !== undefined) {
      node.top = assertIntCoord(op.top, "top");
    }
  }

  changed.add(node.lyid);
}

/** 处理 rename_node：稳定重命名图层或分组，同时保持 lyid 不变。 */
function opRenameNode(
  manifest: PsdDocManifest,
  op: Extract<PsdDocEditOp, { op: "rename_node" }>,
  changed: Set<number>,
): void {
  const rawName = op.name !== undefined ? op.name : (op as { newName?: unknown }).newName;
  const nextName = assertNonEmptyName(rawName, "节点名称");
  const idx = indexNodes(manifest.nodes);
  const loc = idx.get(op.lyid);
  if (!loc) {
    throw new PsdDocError(`目标节点不存在: lyid=${op.lyid}`, "NODE_NOT_FOUND");
  }
  loc.node.name = nextName;
  changed.add(loc.node.lyid);
}

/** 处理 flip_canvas_horizontal：全画布水平镜像每一图层像素与 left 坐标，用于 3/4 朝向互转。 */
async function opFlipCanvasHorizontal(
  manifest: PsdDocManifest,
  blobStore: BlobStore,
  changed: Set<number>,
): Promise<void> {
  const canvasW = manifest.canvas.width;
  const flippedHashCache = new Map<string, string>();

  const walk = async (nodes: PsdDocNode[]): Promise<void> => {
    for (const node of nodes) {
      if (node.kind === "group") {
        await walk(node.children);
        continue;
      }

      node.left = canvasW - (node.left + node.width);
      if (node.width > 0 && node.height > 0 && node.blobHash) {
        let nextHash = flippedHashCache.get(node.blobHash);
        if (!nextHash) {
          const rgba = await blobStore.getRgba(node.blobHash);
          const flipped = flipRgbaHorizontal(rgba);
          const stored = await blobStore.putRgba(flipped);
          nextHash = stored.blobHash;
          flippedHashCache.set(node.blobHash, nextHash);
        }
        node.blobHash = nextHash;
        delete node.rawSourceLyid;
      }
      changed.add(node.lyid);
    }
  };

  await walk(manifest.nodes);
  // 同步翻转画布镜像奇偶位，使下游 RSI 校验能对基准底图做一致镜像后再做像素差分。
  if (manifest.flippedHorizontal) {
    delete manifest.flippedHorizontal;
  } else {
    manifest.flippedHorizontal = true;
  }
}

/** 在不可变清单副本上执行单个编辑算子，返回新清单与受影响 lyid 列表。 */
export async function applyDocOp(
  manifest: PsdDocManifest,
  op: PsdDocEditOp,
  blobStore: BlobStore,
): Promise<PsdDocApplyResult> {
  return await applyDocOps(manifest, [op], blobStore);
}

/** 按顺序原子应用一组编辑算子，任一算子报错时不污染输入清单。 */
export async function applyDocOps(
  manifest: PsdDocManifest,
  ops: PsdDocEditOp[],
  blobStore: BlobStore,
): Promise<PsdDocApplyResult> {
  if (ops.length === 0) {
    throw new PsdDocError("至少需要提供 1 个编辑算子", "EMPTY_OPS");
  }

  const next = cloneManifest(manifest);
  const changed = new Set<number>();

  for (const op of ops) {
    switch (op.op) {
      case "add_layer":
        await opAddLayer(next, op, blobStore, changed);
        break;
      case "replace_layer_pixels":
        await opReplaceLayerPixels(next, op, blobStore, changed);
        break;
      case "split_connected":
        await opSplitConnected(next, op, blobStore, changed);
        break;
      case "split_polygon":
        await opSplitPolygon(next, op, blobStore, changed);
        break;
      case "merge_layers":
        await opMergeLayers(next, op, blobStore, changed);
        break;
      case "flatten_group":
        await opFlattenGroup(next, op, blobStore, changed);
        break;
      case "create_group":
        opCreateGroup(next, op, changed);
        break;
      case "delete_nodes":
        opDeleteNodes(next, op, changed);
        break;
      case "move_nodes":
        opMoveNodes(next, op, changed);
        break;
      case "duplicate_layer":
        opDuplicateLayer(next, op, changed);
        break;
      case "set_layer_props":
        opSetLayerProps(next, op, changed);
        break;
      case "rename_node":
        opRenameNode(next, op, changed);
        break;
      case "flip_canvas_horizontal":
        await opFlipCanvasHorizontal(next, blobStore, changed);
        break;
      default: {
        const neverOp: never = op;
        const rawOp = JSON.stringify(neverOp);
        throw new PsdDocError(`未知编辑算子: ${rawOp}`, "UNKNOWN_OP");
      }
    }
  }

  // 最终复核全树 lyid 唯一性，作为不变量守卫。
  indexNodes(next.nodes);

  const changedLyids = Array.from(changed).sort((a, b) => a - b);
  return { manifest: next, changedLyids };
}
