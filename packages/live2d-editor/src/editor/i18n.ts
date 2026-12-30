/**
 * Live2D 编辑器中文文案映射表。
 *
 * 将底层与 Cubism / RigIR 对齐的英文枚举集中映射为面向画师的中文标签，
 * 避免英文标识符散落在各面板下拉框、提示与徽章中。
 */

import type { AlphaBlend, ColorBlend, GroupMode } from '../core/model';
import type { EasingMode } from '../store/actions/motion';
import type { BackdropMode } from '../store/types';

/** 动画曲线缓动类型中文标签。 */
export const EASING_LABELS: Record<EasingMode, string> = {
  linear: '线性',
  bezier: '贝塞尔',
  stepped: '阶跃',
  inverseStepped: '反向阶跃',
};

/** 颜色混合模式中文标签（完整覆盖 18 种 RigIR/Cubism 5.3 混合模式）。 */
export const COLOR_BLEND_LABELS: Record<ColorBlend, string> = {
  NORMAL: '正常',
  ADD_PREMULTIPLIED: '相加（预乘）',
  MULTIPLY_PREMULTIPLIED: '正片叠底（预乘）',
  ADD: '相加',
  ADD_GLOW: '发光相加',
  DARKEN: '变暗',
  MULTIPLY: '正片叠底',
  COLOR_BURN: '颜色加深',
  LINEAR_BURN: '线性加深',
  LIGHTEN: '变亮',
  SCREEN: '滤色',
  COLOR_DODGE: '颜色减淡',
  OVERLAY: '叠加',
  SOFT_LIGHT: '柔光',
  HARD_LIGHT: '强光',
  LINEAR_LIGHT: '线性光',
  HUE: '色相',
  COLOR: '颜色',
};

/** 透明度合成模式中文标签（完整覆盖 5 种 Porter-Duff 拓展模式）。 */
export const ALPHA_BLEND_LABELS: Record<AlphaBlend, string> = {
  OVER: '正常覆盖',
  ATOP: '保留源透明',
  OUT: '挖空',
  CONJOINT: '联合覆盖',
  DISJOINT: '互斥覆盖',
};

/** 部件分组合成模式中文标签。 */
export const GROUP_MODE_LABELS: Record<GroupMode, string> = {
  PASS_THROUGH: '穿透',
  GROUPED: '编组排序',
  ISOLATED: '离屏隔离',
};

/** 视口背景样式中文标签。 */
export const BACKDROP_LABELS: Record<BackdropMode, string> = {
  checker: '棋盘格',
  light: '浅色',
  dark: '深色',
};

/** 变形器类型中文标签。 */
export const DEFORMER_KIND_LABELS: Record<'warp' | 'rotation', string> = {
  warp: '弯曲',
  rotation: '旋转',
};

/** 导出损耗处理方式中文标签。 */
export const EXPORT_LOSS_HANDLING_LABELS: Record<string, string> = {
  approximated: '近似处理',
  dropped: '已省略',
  notice: '提示',
};

/** AI 红线标注类型中文标签。 */
export const ANNOTATION_KIND_LABELS: Record<string, string> = {
  stroke: '涂鸦',
  rect: '框选',
  point: '标记',
};

/** 返回导出损耗处理方式的中文文本，未知枚举原样保留以便排障。 */
export function formatExportLossHandling(handling: string): string {
  return EXPORT_LOSS_HANDLING_LABELS[handling] ?? handling;
}

/** 返回标注类型的中文文本，未知枚举原样保留以便排障。 */
export function formatAnnotationKind(kind: string): string {
  return ANNOTATION_KIND_LABELS[kind] ?? kind;
}
