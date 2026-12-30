/**
 * Rotation 变形器局部仿射变换与父子合成规则。
 *
 * 严格对齐 vendor/psd2live/runtime/src/eval.rs 与 RUNTIME.md：
 * - 父为 Rotation 时：垂直翻转或负缩放各额外旋转 180°；水平翻转仅影响子坐标。
 * - 父为 Warp 时：沿 v 方向在 (p.x, p.y - 0.1) 处探针求刚体角度，缩放继承父链最近旋转的缩放。
 */

import type { Pivot } from './model';
import { warpTransformPoint } from './warp';

export interface RotationFrame {
  origin: [number, number];
  angle: number;
  scale: number;
  flipX: boolean;
  flipY: boolean;
}

export type ParentTransform =
  | ({ kind: 'rotation' } & RotationFrame)
  | {
      kind: 'warp';
      points: number[];
      rows: number;
      columns: number;
      bilinear: boolean;
      scale: number;
    };

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const WARP_DIR_PROBE = -0.1;

/** 将局部笛卡尔坐标映射到父空间坐标。 */
export function rotationTransformPoint(
  x: number,
  y: number,
  frame: RotationFrame,
): [number, number] {
  const sx = (frame.flipX ? -x : x) * frame.scale;
  const sy = (frame.flipY ? -y : y) * frame.scale;
  const rad = frame.angle * DEG_TO_RAD;
  const sin = Math.sin(rad);
  const cos = Math.cos(rad);
  return [
    frame.origin[0] + sx * cos - sy * sin,
    frame.origin[1] + sx * sin + sy * cos,
  ];
}

/** 批量原地将 interleaved 局部坐标映射到父空间坐标，三角函数循环外只算一次且零分配。 */
export function rotationTransformPointsInPlace(coords: number[], frame: RotationFrame): void {
  if (coords.length === 0) return;
  const rad = frame.angle * DEG_TO_RAD;
  const sin = Math.sin(rad);
  const cos = Math.cos(rad);
  const scaleX = frame.flipX ? -frame.scale : frame.scale;
  const scaleY = frame.flipY ? -frame.scale : frame.scale;
  const ox = frame.origin[0];
  const oy = frame.origin[1];
  for (let i = 0; i < coords.length; i += 2) {
    const sx = coords[i]! * scaleX;
    const sy = coords[i + 1]! * scaleY;
    coords[i] = ox + sx * cos - sy * sin;
    coords[i + 1] = oy + sx * sin + sy * cos;
  }
}

/** 将父空间坐标反解为 Rotation 局部坐标。 */
export function rotationInversePoint(
  px: number,
  py: number,
  frame: RotationFrame,
): [number, number] {
  if (Math.abs(frame.scale) < 1e-12) {
    throw new Error('RotationDeformer scale 为零，无法求逆变换');
  }
  const dx = px - frame.origin[0];
  const dy = py - frame.origin[1];
  const rad = frame.angle * DEG_TO_RAD;
  const sin = Math.sin(rad);
  const cos = Math.cos(rad);
  const rx = (dx * cos + dy * sin) / frame.scale;
  const ry = (-dx * sin + dy * cos) / frame.scale;
  return [frame.flipX ? -rx : rx, frame.flipY ? -ry : ry];
}

/** 根据父级变换帧合成子 RotationDeformer 的世界帧。 */
export function composeRotationWithParent(
  parent: ParentTransform | null,
  pivot: Pivot,
  baseAngle: number,
  flipX: boolean,
  flipY: boolean,
): RotationFrame {
  const localAngle = pivot.angle + baseAngle;
  if (!parent) {
    return {
      origin: [pivot.x, pivot.y],
      angle: localAngle,
      scale: pivot.scale,
      flipX,
      flipY,
    };
  }
  if (parent.kind === 'rotation') {
    const origin = rotationTransformPoint(pivot.x, pivot.y, parent);
    // 父级垂直翻转或负缩放时补转 180°，与 Cubism/psd2live 方向保持一致。
    const flipHalf = parent.flipY ? 180 : 0;
    const negHalf = parent.scale < 0 ? 180 : 0;
    return {
      origin,
      angle: parent.angle + localAngle + flipHalf + negHalf,
      scale: parent.scale * pivot.scale,
      flipX,
      flipY,
    };
  }
  const origin = warpTransformPoint(
    pivot.x,
    pivot.y,
    parent.points,
    parent.rows,
    parent.columns,
    parent.bilinear,
  );
  // 探针取在原点上方 0.1 处，坍缩格子时 atan2(0,0)+90 会产生确定四分之一转。
  const above = warpTransformPoint(
    pivot.x,
    pivot.y + WARP_DIR_PROBE,
    parent.points,
    parent.rows,
    parent.columns,
    parent.bilinear,
  );
  const turn = Math.atan2(above[1] - origin[1], above[0] - origin[0]) * RAD_TO_DEG + 90;
  return {
    origin,
    angle: localAngle + turn,
    scale: pivot.scale * parent.scale,
    flipX,
    flipY,
  };
}
