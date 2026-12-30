import type { JsonValue, RuntimeMesh, RuntimeNode, RuntimeParam, RuntimeSnapshot } from "../../src/inspection/types";
import type { CubismModelRef } from "./vendor-types";

export type SpineVersion = "4.2" | "4.3";

export interface SpineBonePose {
  x?: number;
  y?: number;
  rotation?: number;
  scaleX?: number;
  scaleY?: number;
}

export interface SpineWorldPose {
  worldX: number;
  worldY: number;
  a: number;
  c: number;
}

export interface SpineBone extends SpineBonePose {
  data: { index: number; name: string; length: number };
  parent: SpineBone | null;
  worldX?: number;
  worldY?: number;
  a?: number;
  c?: number;
  pose?: SpineBonePose;
  appliedPose?: SpineWorldPose;
}

export interface SpineAttachment {
  name: string;
  triangles?: ArrayLike<number>;
  regionUVs?: ArrayLike<number>;
  uvs?: ArrayLike<number>;
  vertices?: ArrayLike<number> | null;
  bones?: ArrayLike<number> | null;
  worldVerticesLength?: number;
  region?: { page?: { name?: string } } | null;
  sequence?: {
    resolveIndex(pose: unknown): number;
    getUVs(index: number): ArrayLike<number>;
    regions?: Array<{ page?: { name?: string } } | null>;
  } | null;
  getParentMesh?(): { name: string } | null;
  getSourceMesh?(): { name: string } | null;
  computeWorldVertices?(...args: unknown[]): void;
}

export interface SpineSlot {
  data: { name: string; blendMode: unknown };
  bone: SpineBone;
  getAttachment?(): SpineAttachment | null;
  pose?: { getAttachment(): SpineAttachment | null };
}

export interface SpineSkinEntry {
  slotIndex: number;
  name?: string;
  placeholder?: string;
  attachment: SpineAttachment;
}

export interface SpineConstraint {
  name: string;
  bones?: Array<{ name: string }>;
  target?: { name: string } | null;
}

export interface SpineAnimation {
  name: string;
  duration: number;
  timelines: Array<{ vertices?: unknown }>;
}

export interface SpineSkeletonData {
  skins: Array<{ name: string; getAttachments(): SpineSkinEntry[] }>;
  animations: SpineAnimation[];
  ikConstraints?: SpineConstraint[];
  transformConstraints?: SpineConstraint[];
  pathConstraints?: SpineConstraint[];
  physicsConstraints?: SpineConstraint[];
  constraints?: SpineConstraint[];
}

export interface SpineSkeleton {
  bones: SpineBone[];
  slots: SpineSlot[];
  data: SpineSkeletonData;
}

/** 白名单复制数值字段，不把循环引用或可写 runtime 实例交给 UI。 */
export function fields(object: Record<string, unknown> | undefined, keys: readonly string[]): Record<string, JsonValue> {
  const out: Record<string, JsonValue> = {};
  if (!object) return out;
  for (const key of keys) {
    const val = object[key];
    if (typeof val === "number" || typeof val === "boolean" || typeof val === "string" || val === null) {
      out[key] = val;
    }
  }
  return out;
}

export interface CubismDisplayInfoJson {
  Parameters?: Array<{ Id: string; Name?: string; GroupId?: string }>;
  ParameterGroups?: Array<{ Id: string; Name?: string }>;
  Parts?: Array<{ Id: string; Name?: string }>;
}

export interface AuthoringSnapshotJson {
  version?: number;
  canvas?: { width: number; height: number };
  parts?: Array<{ id: string; name: string; parentId: string | null; hidden?: boolean }>;
  deformers?: Array<{
    id: string;
    name: string;
    kind: "warp" | "rotation";
    parentId: string | null;
    partId: string | null;
    visible?: boolean;
    rows?: number;
    cols?: number;
    params?: string[];
  }>;
  drawables?: Array<{
    id: string;
    name: string;
    partId: string | null;
    deformerId: string | null;
    visible?: boolean;
    params?: string[];
    maskedBy?: string[];
  }>;
  parameters?: Array<{
    id: string;
    name: string;
    group: string | null;
    min: number;
    max: number;
    default: number;
    bindings?: number;
  }>;
}

export interface CubismMeta {
  displayInfo?: CubismDisplayInfoJson;
  authoring?: AuthoringSnapshotJson;
}

interface AuthoringIndexes {
  partNameById: Map<string, string>;
  partHiddenById: Map<string, boolean>;
  deformerById: Map<string, NonNullable<AuthoringSnapshotJson["deformers"]>[number]>;
  drawableById: Map<string, NonNullable<AuthoringSnapshotJson["drawables"]>[number]>;
  paramNameById: Map<string, string>;
  paramGroupById: Map<string, string>;
  paramBindingsById: Map<string, number>;
}

/** 汇总 cdi3 显示信息与 authoring.json 静态结构索引，供节点和参数补全人类可读名称与绑定统计。 */
function buildAuthoringIndexes(meta?: CubismMeta): AuthoringIndexes {
  const partNameById = new Map<string, string>();
  const partHiddenById = new Map<string, boolean>();
  const deformerById = new Map<string, NonNullable<AuthoringSnapshotJson["deformers"]>[number]>();
  const drawableById = new Map<string, NonNullable<AuthoringSnapshotJson["drawables"]>[number]>();
  const paramNameById = new Map<string, string>();
  const paramGroupById = new Map<string, string>();
  const paramBindingsById = new Map<string, number>();

  const di = meta?.displayInfo;
  if (di) {
    const groupNames = new Map<string, string>();
    for (const g of di.ParameterGroups ?? []) {
      if (g.Id && g.Name) groupNames.set(g.Id, g.Name);
    }
    for (const p of di.Parts ?? []) {
      if (p.Id && p.Name) partNameById.set(p.Id, p.Name);
    }
    for (const p of di.Parameters ?? []) {
      if (!p.Id) continue;
      if (p.Name) paramNameById.set(p.Id, p.Name);
      if (p.GroupId) {
        const gName = groupNames.get(p.GroupId) ?? p.GroupId;
        if (gName) paramGroupById.set(p.Id, gName);
      }
    }
  }

  const auth = meta?.authoring;
  if (auth) {
    for (const part of auth.parts ?? []) {
      if (part.name && !partNameById.has(part.id)) partNameById.set(part.id, part.name);
      if (part.hidden) partHiddenById.set(part.id, true);
    }
    for (const deformer of auth.deformers ?? []) {
      deformerById.set(deformer.id, deformer);
    }
    for (const drawable of auth.drawables ?? []) {
      drawableById.set(drawable.id, drawable);
    }
    for (const param of auth.parameters ?? []) {
      if (param.name && !paramNameById.has(param.id)) paramNameById.set(param.id, param.name);
      if (param.group) paramGroupById.set(param.id, param.group);
      if (typeof param.bindings === "number") paramBindingsById.set(param.id, param.bindings);
    }
  }

  return {
    partNameById,
    partHiddenById,
    deformerById,
    drawableById,
    paramNameById,
    paramGroupById,
    paramBindingsById,
  };
}

/**
 * Cubism：按编辑器概念输出 部件 / 变形器 / ArtMesh / 参数。
 * 参数只按真实下标枚举，未知 ID 查询会让 Core 注册虚拟参数。
 */
export function cubismSnapshot(model: CubismModelRef, textures: string[] = [], meta?: CubismMeta): RuntimeSnapshot {
  const nodes: RuntimeNode[] = [];
  const meshes: RuntimeMesh[] = [];
  const params: RuntimeParam[] = [];
  const idx = buildAuthoringIndexes(meta);
  const partNodeIdByRaw = new Map<string, string>();
  const parents = model.getPartParentPartIndices();
  for (let i = 0; i < model.getPartCount(); i++) {
    const rawId = model.getPartId(i).getString();
    const nodeId = `part:${i}`;
    partNodeIdByRaw.set(rawId, nodeId);
    const parent = parents[i] ?? -1;
    const displayName = idx.partNameById.get(rawId) ?? rawId;
    const props: Record<string, JsonValue> = { 不透明度: model.getPartOpacityByIndex(i) };
    if (idx.partHiddenById.get(rawId)) props["原工程隐藏"] = true;
    nodes.push({
      id: nodeId,
      parentId: parent < 0 ? null : `part:${parent}`,
      kind: "part",
      name: displayName,
      props,
    });
  }
  for (const deformer of idx.deformerById.values()) {
    const parentNode = deformer.parentId
      ? `deformer:${deformer.parentId}`
      : deformer.partId
        ? (partNodeIdByRaw.get(deformer.partId) ?? null)
        : null;
    const dProps: Record<string, JsonValue> = {
      类型: deformer.kind === "warp" ? "弯曲网格" : "旋转变形",
    };
    if (deformer.rows != null && deformer.cols != null) {
      dProps["网格"] = `${deformer.rows}×${deformer.cols}`;
    }
    if (deformer.partId) dProps["所属部件"] = idx.partNameById.get(deformer.partId) ?? deformer.partId;
    dProps["可见"] = deformer.visible !== false;
    const bound = deformer.params ?? [];
    dProps["绑定参数"] = bound.length ? bound.map(id => idx.paramNameById.get(id) ?? id).join("、") : "无";
    nodes.push({
      id: `deformer:${deformer.id}`,
      parentId: parentNode,
      kind: "deformer",
      name: deformer.name || deformer.id,
      props: dProps,
    });
  }
  const masks = model.getDrawableMasks();
  const maskCounts = model.getDrawableMaskCounts();
  const orders = model.getRenderOrders();
  for (let i = 0; i < model.getDrawableCount(); i++) {
    const id = `drawable:${i}`;
    const rawId = model.getDrawableId(i).getString();
    const part = model.getDrawableParentPartIndex(i);
    const maskList = masks[i];
    const maskCount = maskCounts[i] ?? 0;
    const clip = maskList
      ? Array.from(maskList.subarray(0, maskCount)).map(m => model.getDrawableId(m).getString())
      : [];
    const vertCount = model.getDrawableVertexCount(i);
    const idxCount = model.getDrawableVertexIndexCount(i);
    const triangles = Array.from(model.getDrawableVertexIndices(i).subarray(0, idxCount));
    const vertices = Array.from(model.getDrawableVertexPositions(i).subarray(0, vertCount * 2));
    const uvs = Array.from(model.getDrawableVertexUvs(i).subarray(0, vertCount * 2));
    const texture = model.getDrawableTextureIndex(i);
    const order = orders[i] ?? 0;
    const authDrawable = idx.drawableById.get(rawId);
    const dProps: Record<string, JsonValue> = {
      顶点: vertCount,
      三角形: triangles.length / 3,
      纹理: texture,
      绘制顺序: order,
      不透明度: model.getDrawableOpacity(i),
      可见: model.getDrawableDynamicFlagIsVisible(i),
      剪贴蒙版: clip.length ? clip.join("、") : "无",
    };
    if (authDrawable?.deformerId) {
      const def = idx.deformerById.get(authDrawable.deformerId);
      dProps["所属变形器"] = def?.name || authDrawable.deformerId;
      dProps["deformerId"] = `deformer:${authDrawable.deformerId}`;
    }
    if (authDrawable?.params?.length) {
      dProps["直绑参数"] = authDrawable.params.map(pid => idx.paramNameById.get(pid) ?? pid).join("、");
    }
    nodes.push({
      id,
      parentId: part < 0 ? null : `part:${part}`,
      kind: "drawable",
      name: authDrawable?.name || rawId,
      props: dProps,
    });
    meshes.push({ nodeId: id, vertices, triangles, uvs, texture });
  }
  // 覆盖层按数组顺序绘制与命中，必须先按 Cubism 绘制顺序排好，上层网格才会先被点中。
  const rank = (nodeId: string) => orders[Number(nodeId.slice(9))] ?? 0;
  meshes.sort((a, b) => rank(a.nodeId) - rank(b.nodeId));
  for (let i = 0; i < model.getParameterCount(); i++) {
    const rawId = model.getParameterId(i).getString();
    const param: RuntimeParam = {
      index: i,
      id: rawId,
      value: model.getParameterValueByIndex(i),
      min: model.getParameterMinimumValue(i),
      max: model.getParameterMaximumValue(i),
      default: model.getParameterDefaultValue(i),
    };
    const pName = idx.paramNameById.get(rawId);
    const pGroup = idx.paramGroupById.get(rawId);
    const pBindings = idx.paramBindingsById.get(rawId);
    if (pName !== undefined) param.name = pName;
    if (pGroup !== undefined) param.group = pGroup;
    if (pBindings !== undefined) param.bindings = pBindings;
    params.push(param);
  }
  const note = idx.deformerById.size > 0
    ? "已加载原工程静态结构快照（含弯曲/旋转变形器、参数分组与绑定计数）。"
    : "moc3 运行包不包含编辑器的变形器（弯曲 / 旋转）层级，只能看到求值后的网格。";
  return {
    format: "live2d",
    nodes,
    meshes,
    params,
    textures,
    notes: [note],
  };
}

const BONE_PROPS: ReadonlyArray<readonly [string, string]> = [
  ["x", "位置 X"],
  ["y", "位置 Y"],
  ["rotation", "旋转"],
  ["scaleX", "缩放 X"],
  ["scaleY", "缩放 Y"],
];

const SPINE_BLENDS: Record<string, string> = {
  "0": "正常",
  "1": "相加",
  "2": "正片叠底",
  "3": "滤色",
  normal: "正常",
  additive: "相加",
  multiply: "正片叠底",
  screen: "滤色",
};

/** 不依赖打包后会被压缩的 constructor.name，按数据结构识别 Spine 附件中文类型。 */
function attachmentKind(att: SpineAttachment): string {
  if (att.triangles !== undefined && att.regionUVs !== undefined) return "网格";
  if ("endSlot" in att) return "剪裁";
  if ("lengths" in att) return "路径";
  if (att.vertices !== undefined) return "边界框";
  if ("rotation" in att && !("region" in att) && !("sequence" in att)) return "点";
  return "区域";
}

/** Spine 4.3 合并了 constraints 数组，按官方 ConstraintData 子类独有字段识别中文类型。 */
function constraintKind(c: SpineConstraint): string {
  if ("spacingMode" in c) return "路径约束";
  if ("inertiaGlobal" in c) return "物理约束";
  if ("properties" in c) return "变换约束";
  if ("animation" in c) return "滑块约束";
  return "IK 约束";
}

interface SpineAdapter {
  local(bone: SpineBone): Record<string, unknown>;
  world(bone: SpineBone): SpineWorldPose;
  attachment(slot: SpineSlot): SpineAttachment | null;
  placeholder(entry: SpineSkinEntry): string;
  parent(att: SpineAttachment): { name: string } | null;
  uvs(att: SpineAttachment, slot: SpineSlot): ArrayLike<number>;
  page(att: SpineAttachment, slot: SpineSlot): string | null;
  constraints(data: SpineSkeletonData): Array<[string, SpineConstraint]>;
  vertices(att: SpineAttachment, skeleton: SpineSkeleton, slot: SpineSlot, out: number[]): void;
}

/** 4.2 / 4.3 的姿态与顶点 API 不同，分别适配，不靠调用失败跨版本试探。 */
export const spineAdapters: Record<SpineVersion, SpineAdapter> = {
  "4.2": {
    local: bone => bone as unknown as Record<string, unknown>,
    world: bone => ({
      worldX: bone.worldX ?? 0,
      worldY: bone.worldY ?? 0,
      a: bone.a ?? 1,
      c: bone.c ?? 0,
    }),
    attachment: slot => slot.getAttachment ? slot.getAttachment() : null,
    placeholder: entry => entry.name ?? "",
    parent: att => att.getParentMesh ? att.getParentMesh() : null,
    uvs: att => att.uvs ?? [],
    page: att => att.region?.page?.name ?? null,
    constraints: data => [
      ...(data.ikConstraints ?? []).map((c): [string, SpineConstraint] => ["IK 约束", c]),
      ...(data.transformConstraints ?? []).map((c): [string, SpineConstraint] => ["变换约束", c]),
      ...(data.pathConstraints ?? []).map((c): [string, SpineConstraint] => ["路径约束", c]),
      ...(data.physicsConstraints ?? []).map((c): [string, SpineConstraint] => ["物理约束", c]),
    ],
    vertices: (att, _skeleton, slot, out) => {
      att.computeWorldVertices?.(slot, 0, att.worldVerticesLength ?? 0, out, 0, 2);
    },
  },
  "4.3": {
    local: bone => (bone.pose ?? {}) as Record<string, unknown>,
    world: bone => bone.appliedPose ?? { worldX: 0, worldY: 0, a: 1, c: 0 },
    attachment: slot => slot.pose ? slot.pose.getAttachment() : null,
    placeholder: entry => entry.placeholder ?? "",
    parent: att => att.getSourceMesh ? att.getSourceMesh() : null,
    uvs: (att, slot) => {
      if (!att.sequence) return [];
      const idx = att.sequence.resolveIndex(slot.pose);
      return att.sequence.getUVs(idx);
    },
    page: (att, slot) => {
      if (!att.sequence) return null;
      const idx = att.sequence.resolveIndex(slot.pose);
      return att.sequence.regions?.[idx]?.page?.name ?? null;
    },
    constraints: data => (data.constraints ?? []).map(c => [constraintKind(c), c]),
    vertices: (att, skeleton, slot, out) => {
      att.computeWorldVertices?.(skeleton, slot, 0, att.worldVerticesLength ?? 0, out, 0, 2);
    },
  },
};

/** Spine：按编辑器概念输出 骨骼 / 插槽 / 附件 / 约束 / 动画；仅当前显示的网格附件有世界顶点。 */
export function spineSnapshot(
  skeleton: SpineSkeleton,
  version: SpineVersion,
  pages: string[] = [],
  textures: string[] = [],
): RuntimeSnapshot {
  const adapter = spineAdapters[version];
  if (!adapter) throw new Error(`不支持 Spine ${version}`);
  const nodes: RuntimeNode[] = [];
  const meshes: RuntimeMesh[] = [];

  skeleton.bones.forEach((bone, i) => {
    const world = adapter.world(bone);
    const raw = fields(adapter.local(bone), ["x", "y", "rotation", "scaleX", "scaleY"]);
    const local: Record<string, JsonValue> = {};
    for (const [key, label] of BONE_PROPS) {
      if (raw[key] !== undefined) local[label] = raw[key]!;
    }
    nodes.push({
      id: `bone:${i}`,
      parentId: bone.parent ? `bone:${bone.parent.data.index}` : null,
      kind: "bone",
      name: bone.data.name,
      props: {
        ...local,
        长度: bone.data.length,
        "世界 X": world.worldX,
        "世界 Y": world.worldY,
        a: world.a,
        c: world.c,
      },
    });
  });

  skeleton.slots.forEach((slot, i) => {
    const active = adapter.attachment(slot);
    const blendKey = String(slot.data.blendMode).toLowerCase();
    const blend = SPINE_BLENDS[blendKey] ?? String(slot.data.blendMode);
    nodes.push({
      id: `slot:${i}`,
      parentId: `bone:${slot.bone.data.index}`,
      kind: "slot",
      name: slot.data.name,
      props: { 当前附件: active ? active.name : "无", 混合: blend },
    });
  });

  for (const [s, skin] of skeleton.data.skins.entries()) {
    for (const entry of skin.getAttachments()) {
      const att = entry.attachment;
      const slot = skeleton.slots[entry.slotIndex];
      if (!slot) continue;
      const id = `attachment:${s}:${entry.slotIndex}:${adapter.placeholder(entry)}`;
      const isMesh = att.triangles !== undefined && att.regionUVs !== undefined;
      const current = adapter.attachment(slot) === att;
      const kindLabel = attachmentKind(att);
      const props: Record<string, JsonValue> = { 皮肤: skin.name, 类型: kindLabel, 当前显示: current };
      if (isMesh && att.triangles) {
        // Spine 加权网格编码为 [影响数, 骨骼下标, ...]，收集去重后的绑定骨骼名称供画师核对权重分配。
        const bound = new Set<string>();
        if (att.bones) {
          for (let k = 0; k < att.bones.length;) {
            const count = att.bones[k++] ?? 0;
            for (let m = 0; m < count; m++) {
              const boneIdx = att.bones[k++] ?? -1;
              bound.add(skeleton.bones[boneIdx]?.data.name ?? "?");
            }
          }
        }
        const vertLen = att.worldVerticesLength ?? 0;
        const parentMesh = adapter.parent(att);
        Object.assign(props, {
          顶点: vertLen / 2,
          三角形: att.triangles.length / 3,
          绑定骨骼: bound.size ? [...bound].join("、") : slot.bone.data.name,
          权重: bound.size > 0,
          链接父网格: parentMesh ? parentMesh.name : "无",
        });
        if (current) {
          const vertices = new Array<number>(vertLen);
          adapter.vertices(att, skeleton, slot, vertices);
          const pageName = adapter.page(att, slot);
          const found = pageName ? pages.indexOf(pageName) : -1;
          const pageIdx = found >= 0 ? found : 0;
          meshes.push({
            nodeId: id,
            vertices,
            triangles: Array.from(att.triangles),
            uvs: Array.from(adapter.uvs(att, slot)),
            texture: pageIdx,
          });
        }
      }
      nodes.push({ id, parentId: `slot:${entry.slotIndex}`, kind: "attachment", name: att.name, props });
    }
  }

  adapter.constraints(skeleton.data).forEach(([kindLabel, c], i) => {
    const props: Record<string, JsonValue> = { 类型: kindLabel };
    if (c.bones) props["骨骼"] = c.bones.map(b => b.name).join("、");
    if (c.target) props["目标"] = c.target.name;
    nodes.push({ id: `constraint:${i}`, parentId: null, kind: "constraint", name: c.name, props });
  });

  skeleton.data.animations.forEach((a, i) => {
    const deforms = a.timelines.filter(t => t.vertices !== undefined).length;
    nodes.push({
      id: `animation:${i}`,
      parentId: null,
      kind: "animation",
      name: a.name,
      props: { 时长: a.duration, 时间线: a.timelines.length, 网格变形: deforms },
    });
  });

  return {
    format: "spine",
    nodes,
    meshes,
    params: [],
    textures,
    notes: ["区域附件是矩形贴图，不是作者创建的网格；未显示的附件没有当前世界顶点。"],
  };
}
