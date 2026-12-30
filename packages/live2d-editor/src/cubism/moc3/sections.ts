/**
 * `.moc3` v1..v6 完整 167 槽 section 注册表、常量标志、CountInfo 索引与混合模式编码。
 *
 * 严格对齐 vendor/psd2live/umamo/src/main/kotlin/org/umamo/format/moc3/moc/SectionLayout.kt
 * 与 Flags.kt：槽位编号一旦在低版本引入就绝不迁移，高版本只追加新槽位。
 */

import {
  ALPHA_BLEND_VALUES,
  COLOR_BLEND_VALUES,
  type AlphaBlend,
  type ColorBlend,
} from '../../core/model';
import { MocVersion, type ElementType, type Sizing } from './types';

/** ArtMesh / Offscreen constantFlags 字节位（槽 42 / 156）。 */
export const ConstantFlag = {
  BLEND_ADDITIVE: 1 << 0,
  BLEND_MULTIPLICATIVE: 1 << 1,
  IS_DOUBLE_SIDED: 1 << 2,
  IS_INVERTED_MASK: 1 << 3,
} as const;

/** 运行时动态标志位（仅记录，不写入静态 `.moc3`）。 */
export const DynamicFlag = {
  IS_VISIBLE: 1 << 0,
  VISIBILITY_DID_CHANGE: 1 << 1,
  OPACITY_DID_CHANGE: 1 << 2,
  DRAW_ORDER_DID_CHANGE: 1 << 3,
  RENDER_ORDER_DID_CHANGE: 1 << 4,
  VERTEX_POSITIONS_DID_CHANGE: 1 << 5,
  BLEND_COLOR_DID_CHANGE: 1 << 6,
} as const;

/** CountInfo（section 0）字段下标常量。 */
export const CI = {
  PARTS: 0,
  DEFORMERS: 1,
  WARPS: 2,
  ROTATIONS: 3,
  DRAWABLES: 4,
  PARAMETERS: 5,
  PART_FORMS: 6,
  WARP_FORMS: 7,
  ROTATION_FORMS: 8,
  ARTMESH_FORMS: 9,
  KEYFORM_POSITIONS: 10,
  KEYFORM_BINDING_SLOTS: 11,
  KEYFORM_BINDINGS: 12,
  PARAM_BINDINGS: 13,
  KEYS: 14,
  UVS: 15,
  POSITION_INDICES: 16,
  DRAWABLE_MASKS: 17,
  RENDER_ORDER_GROUPS: 18,
  RENDER_ORDER_CHILDREN: 19,
  GLUES: 20,
  GLUE_INFOS: 21,
  GLUE_KEYFORMS: 22,
  MULTIPLY_COLOR_ROWS: 23,
  SCREEN_COLOR_ROWS: 24,
  BLENDSHAPE_BINDINGS: 25,
  BLENDSHAPE_RECORDS: 26,
  BLENDSHAPE_WARPS: 27,
  BLENDSHAPE_MESHES: 28,
  BLENDSHAPE_SUB_CORNERS: 29,
  BLENDSHAPE_SUB_BINDINGS: 30,
  BLENDSHAPE_SUB_KEYS: 31,
  BLENDSHAPE_PARTS: 32,
  BLENDSHAPE_ROTATIONS: 33,
  BLENDSHAPE_GLUES: 34,
  OFFSCREENS: 35,
  OFFSCREEN_KEYFORMS: 36,
} as const;

export interface SectionDef {
  readonly name: SectionName;
  readonly element: ElementType;
  readonly sizing: Sizing;
  /** 长度固定为 6，对应 [v1, v2, v3, v4, v5, v6]；-1 表示该版本不存在。 */
  readonly indexByVersion: readonly [number, number, number, number, number, number];
}

const ALL = (idx: number): readonly [number, number, number, number, number, number] => [
  idx, idx, idx, idx, idx, idx,
];
const FROM_V2 = (idx: number): readonly [number, number, number, number, number, number] => [
  -1, idx, idx, idx, idx, idx,
];
const FROM_V4 = (idx: number): readonly [number, number, number, number, number, number] => [
  -1, -1, -1, idx, idx, idx,
];
const FROM_V5 = (idx: number): readonly [number, number, number, number, number, number] => [
  -1, -1, -1, -1, idx, idx,
];
const ONLY_V6 = (idx: number): readonly [number, number, number, number, number, number] => [
  -1, -1, -1, -1, -1, idx,
];

function def<N extends string>(
  name: N,
  element: ElementType,
  sizing: Sizing,
  indexByVersion: readonly [number, number, number, number, number, number],
) {
  return { name, element, sizing, indexByVersion } as const;
}

/** 完整 167 项 section 定义（v1=101, v2/v3=102, v4=137, v5=152, v6=167）。 */
export const SECTION_REGISTRY = [
  // 全局元数据
  def('COUNT_INFO', 'U32', 'TABLE', ALL(0)),
  def('CANVAS', 'F32', 'TABLE', ALL(1)),

  // 变形器公共表
  def('DEFORMER_RUNTIME_SLOT', 'U64', 'PER_DEFORMER', ALL(10)),
  def('DEFORMER_ID', 'ID', 'PER_DEFORMER', ALL(11)),
  def('DEFORMER_KEYFORM_BINDING', 'I32', 'PER_DEFORMER', ALL(12)),
  def('DEFORMER_IS_VISIBLE', 'I32', 'PER_DEFORMER', ALL(13)),
  def('DEFORMER_IS_ENABLED', 'I32', 'PER_DEFORMER', ALL(14)),
  def('DEFORMER_PARENT_PART', 'I32', 'PER_DEFORMER', ALL(15)),
  def('DEFORMER_PARENT', 'I32', 'PER_DEFORMER', ALL(16)),
  def('DEFORMER_TYPE', 'I32', 'PER_DEFORMER', ALL(17)),
  def('DEFORMER_LOCAL_INDEX', 'I32', 'PER_DEFORMER', ALL(18)),

  // Warp Deformer
  def('WARP_KEYFORM_BINDING', 'I32', 'PER_WARP', ALL(19)),
  def('WARP_KEYFORM_BASE', 'I32', 'PER_WARP', ALL(20)),
  def('WARP_KEYFORM_COUNT', 'I32', 'PER_WARP', ALL(21)),
  def('WARP_CONTROL_POINT_COUNT', 'I32', 'PER_WARP', ALL(22)),
  def('WARP_ROWS', 'I32', 'PER_WARP', ALL(23)),
  def('WARP_COLUMNS', 'I32', 'PER_WARP', ALL(24)),
  def('WARP_MODE', 'I32', 'PER_WARP', FROM_V2(101)),
  def('WARP_COLOR_BASE', 'I32', 'PER_WARP', FROM_V4(105)),
  def('WARP_OPACITY', 'F32', 'TABLE', ALL(59)),
  def('WARP_KEYFORM_INDEX', 'I32', 'TABLE', ALL(60)),
  def('WARP_FORM_MULTIPLY_ROW', 'I32', 'PER_WARP_FORM', FROM_V5(137)),
  def('WARP_FORM_SCREEN_ROW', 'I32', 'PER_WARP_FORM', FROM_V5(138)),

  // Rotation Deformer
  def('ROTATION_KEYFORM_BINDING', 'I32', 'PER_ROTATION', ALL(25)),
  def('ROTATION_KEYFORM_BASE', 'I32', 'PER_ROTATION', ALL(26)),
  def('ROTATION_KEYFORM_COUNT', 'I32', 'PER_ROTATION', ALL(27)),
  def('ROTATION_FORM_MULTIPLY_ROW', 'I32', 'PER_ROTATION_FORM', FROM_V5(139)),
  def('ROTATION_FORM_SCREEN_ROW', 'I32', 'PER_ROTATION_FORM', FROM_V5(140)),
  def('ROTATION_COLOR_BASE', 'I32', 'PER_ROTATION', FROM_V4(106)),
  def('ROTATION_BASE_ANGLE', 'F32', 'PER_ROTATION', ALL(28)),
  def('ROTATION_OPACITY', 'F32', 'TABLE', ALL(61)),
  def('ROTATION_ANGLE', 'F32', 'TABLE', ALL(62)),
  def('ROTATION_ORIGIN_X', 'F32', 'TABLE', ALL(63)),
  def('ROTATION_ORIGIN_Y', 'F32', 'TABLE', ALL(64)),
  def('ROTATION_SCALE', 'F32', 'TABLE', ALL(65)),
  def('ROTATION_REFLECT_X', 'I32', 'TABLE', ALL(66)),
  def('ROTATION_REFLECT_Y', 'I32', 'TABLE', ALL(67)),

  // ArtMesh
  def('ARTMESH_RUNTIME_SLOT', 'U64', 'PER_DRAWABLE', ALL(29)),
  def('ARTMESH_RUNTIME_SLOT_A', 'U64', 'PER_DRAWABLE', ALL(30)),
  def('ARTMESH_RUNTIME_SLOT_B', 'U64', 'PER_DRAWABLE', ALL(31)),
  def('ARTMESH_RUNTIME_SLOT_C', 'U64', 'PER_DRAWABLE', ALL(32)),
  def('ARTMESH_ID', 'ID', 'PER_DRAWABLE', ALL(33)),
  def('ARTMESH_KEYFORM_BINDING', 'I32', 'PER_DRAWABLE', ALL(34)),
  def('ARTMESH_KEYFORM_BASE', 'I32', 'PER_DRAWABLE', ALL(35)),
  def('ARTMESH_KEYFORM_COUNT', 'I32', 'PER_DRAWABLE', ALL(36)),
  def('ARTMESH_IS_VISIBLE', 'I32', 'PER_DRAWABLE', ALL(37)),
  def('ARTMESH_IS_ENABLED', 'I32', 'PER_DRAWABLE', ALL(38)),
  def('ARTMESH_PARENT_PART', 'I32', 'PER_DRAWABLE', ALL(39)),
  def('ARTMESH_PARENT_DEFORMER', 'I32', 'PER_DRAWABLE', ALL(40)),
  def('ARTMESH_TEXTURE', 'I32', 'PER_DRAWABLE', ALL(41)),
  def('ARTMESH_CONSTANT_FLAGS', 'U8', 'PER_DRAWABLE', ALL(42)),
  def('ARTMESH_VERTEX_COUNT', 'I32', 'PER_DRAWABLE', ALL(43)),
  def('ARTMESH_UV_START', 'I32', 'PER_DRAWABLE', ALL(44)),
  def('ARTMESH_INDEX_START', 'I32', 'PER_DRAWABLE', ALL(45)),
  def('ARTMESH_INDEX_COUNT', 'I32', 'PER_DRAWABLE', ALL(46)),
  def('ARTMESH_MASK_START', 'I32', 'PER_DRAWABLE', ALL(47)),
  def('ARTMESH_MASK_COUNT', 'I32', 'PER_DRAWABLE', ALL(48)),
  def('ARTMESH_FORM_MULTIPLY_ROW', 'I32', 'PER_ARTMESH_FORM', FROM_V5(141)),
  def('ARTMESH_FORM_SCREEN_ROW', 'I32', 'PER_ARTMESH_FORM', FROM_V5(142)),
  def('ARTMESH_COLOR_BASE', 'I32', 'PER_DRAWABLE', FROM_V4(107)),
  def('ARTMESH_OPACITY', 'F32', 'TABLE', ALL(68)),
  def('ARTMESH_DRAW_ORDER', 'F32', 'TABLE', ALL(69)),
  def('ARTMESH_EXTENDED_BLEND', 'I32', 'PER_DRAWABLE', ONLY_V6(153)),

  // 共享静态几何与遮罩表
  def('ARTMESH_UV_DATA', 'F32', 'TABLE', ALL(78)),
  def('ARTMESH_INDEX_DATA', 'I16', 'TABLE', ALL(79)),
  def('MASK_INDEX_DATA', 'I32', 'TABLE', ALL(80)),

  // 共享关键形坐标池
  def('KEYFORM_POSITION_INDEX', 'I32', 'TABLE', ALL(70)),
  def('KEYFORM_POSITION_VALUES', 'F32', 'TABLE', ALL(71)),

  // Parameters
  def('PARAM_RUNTIME_SLOT', 'U64', 'PER_PARAMETER', ALL(49)),
  def('PARAM_ID', 'ID', 'PER_PARAMETER', ALL(50)),
  // 文件序为 MAX 在 MIN 之前
  def('PARAM_MAX', 'F32', 'PER_PARAMETER', ALL(51)),
  def('PARAM_MIN', 'F32', 'PER_PARAMETER', ALL(52)),
  def('PARAM_DEFAULT', 'F32', 'PER_PARAMETER', ALL(53)),
  def('PARAM_REPEAT', 'I32', 'PER_PARAMETER', ALL(54)),
  def('PARAM_SNAP_TYPE', 'I32', 'PER_PARAMETER', ALL(55)),
  def('PARAM_BINDING_START', 'I32', 'PER_PARAMETER', ALL(56)),
  def('PARAMETER_BINDING_COUNT', 'I32', 'PER_PARAMETER', ALL(57)),
  def('PARAM_RUNTIME_SLOT_A', 'U64', 'PER_PARAMETER', FROM_V4(102)),
  def('PARAM_KEY_START', 'I32', 'PER_PARAMETER', FROM_V4(103)),
  def('PARAM_KEY_COUNT', 'I32', 'PER_PARAMETER', FROM_V4(104)),
  def('PARAM_TYPE', 'I32', 'PER_PARAMETER', FROM_V4(114)),

  // Keyform 绑定网格表
  def('KEYFORM_BINDING_SLOT', 'I32', 'TABLE', ALL(72)),
  def('KEYFORM_BINDING_START', 'I32', 'TABLE', ALL(73)),
  def('KEYFORM_BINDING_COUNT', 'I32', 'TABLE', ALL(74)),
  def('BINDING_KEY_OFFSET', 'I32', 'TABLE', ALL(75)),
  def('BINDING_KEY_COUNT', 'I32', 'TABLE', ALL(76)),
  def('KEY_POSITIONS', 'F32', 'TABLE', ALL(77)),

  // Parts
  def('PART_RUNTIME_SLOT', 'U64', 'PER_PART', ALL(2)),
  def('PART_ID', 'ID', 'PER_PART', ALL(3)),
  def('PART_KEYFORM_BINDING', 'I32', 'PER_PART', ALL(4)),
  def('PART_KEYFORM_BASE', 'I32', 'PER_PART', ALL(5)),
  def('PART_KEYFORM_COUNT', 'I32', 'PER_PART', ALL(6)),
  def('PART_VISIBLE_ARTMESHES', 'I32', 'PER_PART', ALL(7)),
  def('PART_VISIBLE_DEFORMERS', 'I32', 'PER_PART', ALL(8)),
  def('PART_PARENT', 'I32', 'PER_PART', ALL(9)),
  def('PART_DRAW_ORDER', 'F32', 'TABLE', ALL(58)),

  // 颜色通道表（v4+）
  def('COLOR_MULTIPLY_R', 'F32', 'TABLE', FROM_V4(108)),
  def('COLOR_MULTIPLY_G', 'F32', 'TABLE', FROM_V4(109)),
  def('COLOR_MULTIPLY_B', 'F32', 'TABLE', FROM_V4(110)),
  def('COLOR_SCREEN_R', 'F32', 'TABLE', FROM_V4(111)),
  def('COLOR_SCREEN_G', 'F32', 'TABLE', FROM_V4(112)),
  def('COLOR_SCREEN_B', 'F32', 'TABLE', FROM_V4(113)),

  // 渲染顺序组树
  def('RENDER_ORDER_CHILD_START', 'I32', 'PER_RENDER_ORDER_GROUP', ALL(81)),
  def('RENDER_ORDER_CHILD_COUNT', 'I32', 'PER_RENDER_ORDER_GROUP', ALL(82)),
  def('RENDER_ORDER_GROUP_RENDER_COUNT', 'I32', 'PER_RENDER_ORDER_GROUP', ALL(83)),
  def('RENDER_ORDER_GROUP_MAX_DRAW_ORDER', 'I32', 'PER_RENDER_ORDER_GROUP', ALL(84)),
  def('RENDER_ORDER_GROUP_MIN_DRAW_ORDER', 'I32', 'PER_RENDER_ORDER_GROUP', ALL(85)),
  def('RENDER_ORDER_CHILD_KIND', 'I32', 'TABLE', ALL(86)),
  def('RENDER_ORDER_CHILD_INDEX', 'I32', 'TABLE', ALL(87)),
  def('RENDER_ORDER_GROUP_INDEX', 'I32', 'TABLE', ALL(88)),

  // Glue 缝合
  def('GLUE_RUNTIME_SLOT', 'U64', 'PER_GLUE', ALL(89)),
  def('GLUE_ID', 'ID', 'PER_GLUE', ALL(90)),
  def('GLUE_KEYFORM_BINDING', 'I32', 'PER_GLUE', ALL(91)),
  def('GLUE_KEY_OFFSET', 'I32', 'PER_GLUE', ALL(92)),
  def('GLUE_KEY_COUNT', 'I32', 'PER_GLUE', ALL(93)),
  def('GLUE_MESH_A', 'I32', 'PER_GLUE', ALL(94)),
  def('GLUE_MESH_B', 'I32', 'PER_GLUE', ALL(95)),
  def('GLUE_VERTEX_START', 'I32', 'PER_GLUE', ALL(96)),
  def('GLUE_VERTEX_COUNT', 'I32', 'PER_GLUE', ALL(97)),
  def('GLUE_WEIGHTS', 'F32', 'TABLE', ALL(98)),
  def('GLUE_VERTEX_INDICES', 'I16', 'TABLE', ALL(99)),
  def('GLUE_INTENSITIES', 'F32', 'TABLE', ALL(100)),

  // BlendShapes（v4+ 基础，v5+ 扩展 Part / Rotation / Glue）
  def('BLENDSHAPE_PARAMETER_BEGIN', 'I32', 'PER_PARAMETER', FROM_V4(115)),
  def('BLENDSHAPE_PARAMETER_COUNT', 'I32', 'PER_PARAMETER', FROM_V4(116)),
  def('BLENDSHAPE_BINDING_KEY_OFFSET', 'I32', 'TABLE', FROM_V4(117)),
  def('BLENDSHAPE_BINDING_KEY_COUNT', 'I32', 'TABLE', FROM_V4(118)),
  def('BLENDSHAPE_BINDING_NEUTRAL', 'I32', 'TABLE', FROM_V4(119)),
  def('BLENDSHAPE_RECORD_BINDING', 'I32', 'TABLE', FROM_V4(120)),
  def('BLENDSHAPE_RECORD_BASE', 'I32', 'TABLE', FROM_V4(121)),
  def('BLENDSHAPE_RECORD_KEY_COUNT', 'I32', 'TABLE', FROM_V4(122)),
  def('BLENDSHAPE_RECORD_SUBSTART', 'I32', 'TABLE', FROM_V4(123)),
  def('BLENDSHAPE_RECORD_CORNER_COUNT', 'I32', 'TABLE', FROM_V4(124)),
  def('BLENDSHAPE_WARP_OBJECT', 'I32', 'PER_BLENDSHAPE_WARP', FROM_V4(125)),
  def('BLENDSHAPE_WARP_RECORD_START', 'I32', 'PER_BLENDSHAPE_WARP', FROM_V4(126)),
  def('BLENDSHAPE_WARP_RECORD_COUNT', 'I32', 'PER_BLENDSHAPE_WARP', FROM_V4(127)),
  def('BLENDSHAPE_MESH_OBJECT', 'I32', 'PER_BLENDSHAPE_MESH', FROM_V4(128)),
  def('BLENDSHAPE_MESH_RECORD_START', 'I32', 'PER_BLENDSHAPE_MESH', FROM_V4(129)),
  def('BLENDSHAPE_MESH_RECORD_COUNT', 'I32', 'PER_BLENDSHAPE_MESH', FROM_V4(130)),
  def('BLENDSHAPE_SUB_INDEX', 'I32', 'TABLE', FROM_V4(131)),
  def('BLENDSHAPE_SUB_PARAMETER', 'I32', 'TABLE', FROM_V4(132)),
  def('BLENDSHAPE_SUB_KEY_OFFSET', 'I32', 'TABLE', FROM_V4(133)),
  def('BLENDSHAPE_SUB_KEY_COUNT', 'I32', 'TABLE', FROM_V4(134)),
  def('BLENDSHAPE_SUB_KEYS', 'F32', 'TABLE', FROM_V4(135)),
  def('BLENDSHAPE_SUB_WEIGHT_VALUES', 'F32', 'TABLE', FROM_V4(136)),
  def('BLENDSHAPE_PART_OBJECT', 'I32', 'PER_BLENDSHAPE_PART', FROM_V5(143)),
  def('BLENDSHAPE_PART_RECORD_START', 'I32', 'PER_BLENDSHAPE_PART', FROM_V5(144)),
  def('BLENDSHAPE_PART_RECORD_COUNT', 'I32', 'PER_BLENDSHAPE_PART', FROM_V5(145)),
  def('BLENDSHAPE_ROTATION_OBJECT', 'I32', 'PER_BLENDSHAPE_ROTATION', FROM_V5(146)),
  def('BLENDSHAPE_ROTATION_RECORD_START', 'I32', 'PER_BLENDSHAPE_ROTATION', FROM_V5(147)),
  def('BLENDSHAPE_ROTATION_RECORD_COUNT', 'I32', 'PER_BLENDSHAPE_ROTATION', FROM_V5(148)),
  def('BLENDSHAPE_GLUE_OBJECT', 'I32', 'PER_BLENDSHAPE_GLUE', FROM_V5(149)),
  def('BLENDSHAPE_GLUE_RECORD_START', 'I32', 'PER_BLENDSHAPE_GLUE', FROM_V5(150)),
  def('BLENDSHAPE_GLUE_RECORD_COUNT', 'I32', 'PER_BLENDSHAPE_GLUE', FROM_V5(151)),

  // Offscreen 离屏渲染（v6）
  def('OFFSCREEN_BY_PART', 'I32', 'PER_PART', ONLY_V6(152)),
  def('OFFSCREEN_RUNTIME_SLOT', 'U64', 'PER_OFFSCREEN', ONLY_V6(154)),
  def('OFFSCREEN_OWNER_PART', 'I32', 'PER_OFFSCREEN', ONLY_V6(155)),
  def('OFFSCREEN_CONSTANT_FLAGS', 'U8', 'PER_OFFSCREEN', ONLY_V6(156)),
  def('OFFSCREEN_BLEND_MODE', 'I32', 'PER_OFFSCREEN', ONLY_V6(157)),
  def('OFFSCREEN_MASK_BASE', 'I32', 'PER_OFFSCREEN', ONLY_V6(158)),
  def('OFFSCREEN_MASK_COUNT', 'I32', 'PER_OFFSCREEN', ONLY_V6(159)),
  def('OFFSCREEN_BY_PART_ALIAS', 'I32', 'PER_PART', ONLY_V6(160)),
  def('OFFSCREEN_OPACITY', 'F32', 'TABLE', ONLY_V6(161)),
  def('OFFSCREEN_KEYFORM_MULTIPLY_ROW', 'I32', 'TABLE', ONLY_V6(162)),
  def('OFFSCREEN_KEYFORM_SCREEN_ROW', 'I32', 'TABLE', ONLY_V6(163)),
  def('RESERVED_164', 'U8', 'TABLE', ONLY_V6(164)),
  def('RESERVED_165', 'U8', 'TABLE', ONLY_V6(165)),
  def('RESERVED_166', 'U8', 'TABLE', ONLY_V6(166)),
] as const;

export type SectionName = (typeof SECTION_REGISTRY)[number]['name'];

const sectionDefByName = new Map<SectionName, SectionDef>();
const sectionDefByVersionAndIndex: Map<number, SectionDef>[] = Array.from(
  { length: 6 },
  () => new Map<number, SectionDef>(),
);

for (const entry of SECTION_REGISTRY) {
  sectionDefByName.set(entry.name, entry);
  for (let v = 0; v < 6; v++) {
    const slot = entry.indexByVersion[v]!;
    if (slot >= 0) {
      sectionDefByVersionAndIndex[v]!.set(slot, entry);
    }
  }
}

export function getSectionDef(name: SectionName): SectionDef {
  const found = sectionDefByName.get(name);
  if (!found) throw new Error(`未知 moc3 section 名称: ${String(name)}`);
  return found;
}

/** 返回指定版本下该 section 的表槽位号；若该版本不含此段返回 -1。 */
export function sectionIndex(name: SectionName, version: MocVersion): number {
  return getSectionDef(name).indexByVersion[version - 1]!;
}

/** 根据版本号与槽位号反查 section 定义。 */
export function sectionByIndex(index: number, version: MocVersion): SectionDef | undefined {
  return sectionDefByVersionAndIndex[version - 1]!.get(index);
}

/** 官方 Editor 对各版本输出的 section 偏移表槽位总数。 */
export function sectionCount(version: MocVersion): number {
  switch (version) {
    case MocVersion.V30:
      return 101;
    case MocVersion.V33:
    case MocVersion.V40:
      return 102;
    case MocVersion.V42:
      return 137;
    case MocVersion.V50:
      return 152;
    case MocVersion.V53:
      return 167;
  }
}

/** 头与偏移表保留区大小：v6 为 0x16C0，v1..v5 为 0x7C0。 */
export function headerRegionSize(versionByte: number): number {
  return versionByte >= MocVersion.V53 ? 0x16c0 : 0x7c0;
}

/** 计算每个槽位的起始对齐字节数（ID 段 4B，其余 64B）。 */
export function sectionAlignments(version: MocVersion, total = sectionCount(version)): Int32Array {
  const alignments = new Int32Array(total);
  alignments.fill(64);
  for (const entry of SECTION_REGISTRY) {
    if (entry.element !== 'ID') continue;
    const slot = entry.indexByVersion[version - 1]!;
    if (slot >= 0 && slot < total) {
      alignments[slot] = 4;
    }
  }
  return alignments;
}

/** 打包 Cubism 5.3 扩展混合模式：`colorMode | (alphaMode << 8)`。 */
export function packBlendMode(color: ColorBlend, alpha: AlphaBlend): number {
  const cIdx = COLOR_BLEND_VALUES.indexOf(color);
  if (cIdx < 0) throw new Error(`未知颜色混合模式: ${String(color)}`);
  const aIdx = ALPHA_BLEND_VALUES.indexOf(alpha);
  if (aIdx < 0) throw new Error(`未知透明度混合模式: ${String(alpha)}`);
  return cIdx | (aIdx << 8);
}

export function unpackColorBlend(packed: number): ColorBlend {
  const idx = packed & 0xff;
  return COLOR_BLEND_VALUES[idx] ?? 'NORMAL';
}

export function unpackAlphaBlend(packed: number): AlphaBlend {
  const idx = (packed >>> 8) & 0xff;
  return ALPHA_BLEND_VALUES[idx] ?? 'OVER';
}

/** 判断颜色混合模式是否为 Cubism 5.3 之前的三种传统预乘模式。 */
export function isLegacyColorBlend(mode: ColorBlend): boolean {
  return mode === 'NORMAL' || mode === 'ADD_PREMULTIPLIED' || mode === 'MULTIPLY_PREMULTIPLIED';
}

/** 将 5.3 颜色混合模式降级为语义最接近的传统预乘模式。 */
export function nearestLegacyBlend(mode: ColorBlend): ColorBlend {
  switch (mode) {
    case 'ADD_PREMULTIPLIED':
    case 'ADD':
    case 'ADD_GLOW':
    case 'SCREEN':
      return 'ADD_PREMULTIPLIED';
    case 'MULTIPLY_PREMULTIPLIED':
    case 'MULTIPLY':
      return 'MULTIPLY_PREMULTIPLIED';
    default:
      return 'NORMAL';
  }
}

/** 降级写回旧版 constantFlags 低 2 位（允许近似映射）。 */
export function legacyBlendFlag(mode: ColorBlend): number {
  const nearest = nearestLegacyBlend(mode);
  if (nearest === 'ADD_PREMULTIPLIED') return ConstantFlag.BLEND_ADDITIVE;
  if (nearest === 'MULTIPLY_PREMULTIPLIED') return ConstantFlag.BLEND_MULTIPLICATIVE;
  return 0;
}

/** v6 Offscreen constantFlags 仅在精确匹配传统预乘模式时回显低 2 位。 */
export function exactLegacyBlendFlag(mode: ColorBlend): number {
  if (mode === 'ADD_PREMULTIPLIED') return ConstantFlag.BLEND_ADDITIVE;
  if (mode === 'MULTIPLY_PREMULTIPLIED') return ConstantFlag.BLEND_MULTIPLICATIVE;
  return 0;
}
