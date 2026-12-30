/**
 * BlendShape 导出降级：将编辑器中「基准值 + 增量」的 BlendBinding 还原为 `.moc3` 存储的纯增量行。
 *
 * 与 vendor/psd2live/umamo/src/main/kotlin/org/umamo/interop/moc3/export/Moc3BlendShapeLowering.kt
 * 严格对齐：使用与求值器相同的 default-pose 采样参考值做减法，保证导出 -> 重导 -> 求值闭环。
 */

import {
  deformerState,
  evalLatticeGrid,
  evalMeshOffsets,
  evalPivotGrid,
  meshState,
  partState,
} from '../../core/evalState';
import { normalizeParameterValue } from '../../core/keyform';
import type { BlendBinding, Parameter, Rgb } from '../../core/model';
import {
  convertDeltasToMoc,
  rotationScaleFactor,
  spaceOfDeformerParent,
  type MocCanvasMapping,
  type Moc3IndexPlan,
} from './lowering-helpers';
import type {
  MocBlendShape,
  MocBlendShapeKeyform,
  MocBlendShapeTarget,
  MocRgb,
} from './types';

function colorDelta(form: Rgb, reference: Rgb, colorsEnabled: boolean): MocRgb | null {
  if (!colorsEnabled) return null;
  return {
    r: Math.fround(form.red - reference.red),
    g: Math.fround(form.green - reference.green),
    b: Math.fround(form.blue - reference.blue),
  };
}

/** 构造所有对象的 MocBlendShape 记录（WARP/ROTATION 的 targetIndex 为统一 deformers 下标）。 */
export function lowerBlendShapes(
  plan: Moc3IndexPlan,
  canvas: MocCanvasMapping,
  rotationAncestors: ReadonlyMap<string, boolean>,
  colorsEnabled: boolean,
): MocBlendShape[] {
  const paramMap = new Map<string, Parameter>();
  const defaults: Record<string, number> = {};
  for (const p of plan.parameters) {
    paramMap.set(p.id, p);
    defaults[p.id] = normalizeParameterValue(p, p.default);
  }
  const records: MocBlendShape[] = [];

  const pushRecord = <S>(
    target: MocBlendShapeTarget,
    targetIndex: number,
    binding: BlendBinding<S>,
    buildKf: (shape: S | null) => MocBlendShapeKeyform,
  ) => {
    const parameterIndex = plan.parameterIndex(binding.parameter);
    if (parameterIndex < 0) return;
    records.push({
      target,
      targetIndex,
      parameterIndex,
      keyPositions: Float32Array.from(binding.keys, (k) => Math.fround(k)),
      neutralKeyIndex: binding.neutralIndex,
      // recordBase 在 lowering-tables.ts 按类型基础关键形游标统一重算。
      recordBase: 0,
      limits: binding.limits.flatMap((limit) => {
        const lp = plan.parameterIndex(limit.parameter);
        if (lp < 0) return [];
        return [{
          parameterIndex: lp,
          keyPositions: Float32Array.from(limit.points, (pt) => Math.fround(pt.value)),
          weights: Float32Array.from(limit.points, (pt) => Math.fround(pt.weight)),
        }];
      }),
      keyforms: binding.shapes.map((s) => buildKf(s)),
    });
  };

  // ArtMeshes
  for (let mi = 0; mi < plan.drawables.length; mi++) {
    const mesh = plan.drawables[mi]!;
    if (mesh.shapes.length === 0) continue;
    const space = spaceOfDeformerParent(plan, mesh.parent);
    const coordCount = mesh.geometry?.positions.length ?? 0;
    const refDeltas = coordCount > 0 ? evalMeshOffsets(mesh.offsets, coordCount, defaults, paramMap) : [];
    const refSt = meshState(mesh, defaults, paramMap);
    for (const binding of mesh.shapes) {
      pushRecord('ART_MESH', mi, binding, (shape) => {
        let vertexPositions: Float32Array;
        if (!shape) {
          vertexPositions = new Float32Array(coordCount);
        } else {
          const raw = new Float32Array(coordCount);
          for (let c = 0; c < coordCount; c++) {
            raw[c] = Math.fround((shape.deltas[c] ?? 0) - (refDeltas[c] ?? 0));
          }
          vertexPositions = convertDeltasToMoc(space, raw, canvas);
        }
        return {
          kind: 'mesh',
          form: {
            vertexPositions,
            opacity: shape ? Math.fround(shape.opacity - refSt.opacity) : 0,
            drawOrder: shape ? Math.fround(shape.drawOrder - refSt.drawOrder) : 0,
            multiplyColor: colorDelta(shape ? shape.multiply : refSt.multiply, refSt.multiply, colorsEnabled),
            screenColor: colorDelta(shape ? shape.screen : refSt.screen, refSt.screen, colorsEnabled),
          },
        };
      });
    }
  }

  // Deformers（统一索引空间）
  for (let di = 0; di < plan.deformers.length; di++) {
    const d = plan.deformers[di]!;
    if (d.shapes.length === 0) continue;
    const space = spaceOfDeformerParent(plan, d.parent);
    const refSt = deformerState(d, defaults, paramMap);
    if (d.kind === 'warp') {
      const cpCount = (d.rows + 1) * (d.columns + 1) * 2;
      const refPts = evalLatticeGrid(d.lattice, cpCount, defaults, paramMap);
      for (const binding of d.shapes) {
        pushRecord('WARP', di, binding, (shape) => {
          let controlPoints: Float32Array;
          if (!shape) {
            controlPoints = new Float32Array(cpCount);
          } else {
            const raw = new Float32Array(cpCount);
            for (let c = 0; c < cpCount; c++) {
              raw[c] = Math.fround((shape.points[c] ?? 0) - (refPts[c] ?? 0));
            }
            controlPoints = convertDeltasToMoc(space, raw, canvas);
          }
          return {
            kind: 'warp',
            form: {
              controlPoints,
              opacity: shape ? Math.fround(shape.opacity - refSt.opacity) : 0,
              multiplyColor: colorDelta(shape ? shape.multiply : refSt.multiply, refSt.multiply, colorsEnabled),
              screenColor: colorDelta(shape ? shape.screen : refSt.screen, refSt.screen, colorsEnabled),
            },
          };
        });
      }
    } else {
      const refPivot = evalPivotGrid(d.pivot, defaults, paramMap);
      const scaleFactor = rotationScaleFactor(rotationAncestors.get(d.id) ?? false, canvas);
      for (const binding of d.shapes) {
        pushRecord('ROTATION', di, binding, (shape) => {
          const originDelta = shape
            ? convertDeltasToMoc(space, [shape.x - refPivot.x, shape.y - refPivot.y], canvas)
            : new Float32Array(2);
          return {
            kind: 'rotation',
            form: {
              originX: originDelta[0]!,
              originY: originDelta[1]!,
              angle: shape ? Math.fround(shape.angle - refPivot.angle) : 0,
              scale: shape ? Math.fround((shape.scale - refPivot.scale) / (scaleFactor !== 0 ? scaleFactor : 1)) : 0,
              // MOC3 没有翻转增量通道，固定为 false。
              reflectX: false,
              reflectY: false,
              opacity: shape ? Math.fround(shape.opacity - refSt.opacity) : 0,
              multiplyColor: colorDelta(shape ? shape.multiply : refSt.multiply, refSt.multiply, colorsEnabled),
              screenColor: colorDelta(shape ? shape.screen : refSt.screen, refSt.screen, colorsEnabled),
            },
          };
        });
      }
    }
  }

  // Parts
  for (let pi = 0; pi < plan.parts.length; pi++) {
    const part = plan.parts[pi]!;
    if (part.shapes.length === 0) continue;
    const refSt = partState(part, defaults, paramMap);
    for (const binding of part.shapes) {
      pushRecord('PART', pi, binding, (shape) => ({
        kind: 'part',
        drawOrderDelta: shape ? Math.fround(shape.drawOrder - refSt.drawOrder) : 0,
      }));
    }
  }
  return records;
}
