/**
 * CMO3 写入侧 XML 节点构造助手：基础值类型、KeyformGridSource、MorphTarget 与物理设置。
 *
 * 从 cmo3-writer.ts 拆分以控制单文件长度（<= 1000 行），保持核心装配流程清晰可读。
 */

import type {
  BlendBinding,
  Live2dProject,
  ParameterNode,
  PhysicsGroup,
  Rgb,
} from '../../core/model';
import type { SharedPool } from './texture-chain';
import type { Cmo3Loss } from './types';
import { xmlNode, type Cmo3XmlNode } from './xml-codec';

export function makeFloatColor(fieldName: string, color: Rgb): Cmo3XmlNode {
  return xmlNode('CFloatColor', {
    'xs.n': fieldName,
    red: String(color.red),
    green: String(color.green),
    blue: String(color.blue),
    alpha: '1.0',
  });
}

export function makeLabelColor(label: ParameterNode & { kind: 'group' } extends { label: infer L } ? L : never): Cmo3XmlNode {
  if (label.kind === 'none') {
    return xmlNode('CLabelColor', { 'xs.n': 'labelColor', customizedColorInt: '-1' }, [
      xmlNode('CLabelColorType', { 'xs.n': 'labelType', v: 'UNDEFINED' }),
    ]);
  }
  if (label.kind === 'custom') {
    return xmlNode('CLabelColor', { 'xs.n': 'labelColor', customizedColorInt: String(label.argb) }, [
      xmlNode('CLabelColorType', { 'xs.n': 'labelType', v: 'CUSTOM' }),
    ]);
  }
  return xmlNode('CLabelColor', { 'xs.n': 'labelColor', customizedColorInt: '0' }, [
    xmlNode('CLabelColorType', { 'xs.n': 'labelType', v: label.name }),
  ]);
}

export function makeVector2(fieldName: string, x: number, y: number): Cmo3XmlNode {
  return xmlNode('GVector2', { 'xs.n': fieldName }, [
    xmlNode('f', { 'xs.n': 'x' }, undefined, String(x)),
    xmlNode('f', { 'xs.n': 'y' }, undefined, String(y)),
  ]);
}

export function makeAffine(fieldName: string): Cmo3XmlNode {
  return xmlNode('CAffine', {
    'xs.n': fieldName,
    m00: '1.0',
    m01: '0.0',
    m02: '0.0',
    m10: '0.0',
    m11: '1.0',
    m12: '0.0',
  });
}

export function makeArrayList(fieldName: string | null, items: Cmo3XmlNode[]): Cmo3XmlNode {
  const attrs: Record<string, string> = {};
  if (fieldName !== null) attrs['xs.n'] = fieldName;
  attrs.count = String(items.length);
  return xmlNode('array_list', attrs, items);
}

export function makeCArrayList(fieldName: string | null, items: Cmo3XmlNode[]): Cmo3XmlNode {
  const attrs: Record<string, string> = {};
  if (fieldName !== null) attrs['xs.n'] = fieldName;
  attrs.count = String(items.length);
  return xmlNode('carray_list', attrs, items);
}

export function makeEmptyMorphSet(): Cmo3XmlNode {
  return xmlNode('KeyFormMorphTargetSet', { 'xs.n': 'keyformMorphTargetSet' }, [
    makeCArrayList('_morphTargets', []),
    xmlNode('MorphTargetBlendWeightConstraintSet', { 'xs.n': 'blendWeightConstraintSet' }, [
      makeCArrayList('_constraints', []),
    ]),
  ]);
}

export function makeGridSource(
  pool: SharedPool,
  axes: ReadonlyArray<{ parameter: string; keys: readonly number[] }>,
  cellFormGuids: ReadonlyArray<{ coordinate: readonly number[]; formGuidRefId: string }>,
  paramGuidRefById: ReadonlyMap<string, string>,
  losses: Cmo3Loss[],
  ownerId: string,
): Cmo3XmlNode {
  const gridNode = xmlNode('KeyformGridSource', { 'xs.n': 'keyformGridSource' }, []);
  const gridRefId = pool.hoist(gridNode);
  const bindings: Array<{ refId: string; axisIndex: number }> = [];
  const bindingListItems: Cmo3XmlNode[] = [];

  for (let i = 0; i < axes.length; i++) {
    const ax = axes[i]!;
    const paramGuidRef = paramGuidRefById.get(ax.parameter);
    if (!paramGuidRef) {
      losses.push({
        code: 'MISSING_AXIS_PARAM',
        targetId: ownerId,
        message: `对象 ${ownerId} 的关键形轴引用了不存在的参数 ${ax.parameter}`,
      });
      continue;
    }
    const bindingNode = xmlNode('KeyformBindingSource', undefined, [
      pool.ref('KeyformGridSource', '_gridSource', gridRefId),
      pool.ref('CParameterGuid', 'parameterGuid', paramGuidRef),
      makeArrayList('keys', ax.keys.map((k) => xmlNode('f', undefined, undefined, String(k)))),
      xmlNode('InterpolationType', { 'xs.n': 'interpolationType', v: 'LINEAR' }),
      xmlNode('ExtendedInterpolationType', { 'xs.n': 'extendedInterpolationType', v: 'LINEAR' }),
      xmlNode('i', { 'xs.n': 'insertPointCount' }, undefined, '1'),
      xmlNode('f', { 'xs.n': 'extendedInterpolationScale' }, undefined, '1.0'),
      xmlNode('s', { 'xs.n': 'description' }, undefined, ax.parameter),
    ]);
    const bRef = pool.hoist(bindingNode);
    // 保留原始轴索引，防止前序未知轴被跳过后错位读取 cell.coordinate。
    bindings.push({ refId: bRef, axisIndex: i });
    bindingListItems.push(pool.ref('KeyformBindingSource', null, bRef));
  }

  const axisDropped = bindings.length < axes.length;
  const seenKeys = axisDropped ? new Set<string>() : null;
  const gridCellNodes: Cmo3XmlNode[] = [];
  for (let i = 0; i < cellFormGuids.length; i++) {
    const cell = cellFormGuids[i]!;
    const coords = bindings.map((b) => cell.coordinate[b.axisIndex] ?? 0);
    if (seenKeys) {
      const key = coords.join(',');
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
    }
    const keyItems: Cmo3XmlNode[] = [];
    for (let a = 0; a < bindings.length; a++) {
      keyItems.push(
        xmlNode('KeyOnParameter', undefined, [
          pool.ref('KeyformBindingSource', 'binding', bindings[a]!.refId),
          xmlNode('i', { 'xs.n': 'keyIndex' }, undefined, String(coords[a]!)),
        ]),
      );
    }
    gridCellNodes.push(
      xmlNode('KeyformOnGrid', undefined, [
        xmlNode('KeyformGridAccessKey', { 'xs.n': 'accessKey' }, [
          makeArrayList('_keyOnParameterList', keyItems),
        ]),
        pool.ref('CFormGuid', 'keyformGuid', cell.formGuidRefId),
      ]),
    );
  }

  gridNode.children.push(
    makeArrayList('keyformsOnGrid', gridCellNodes),
    makeArrayList('keyformBindings', bindingListItems),
  );
  return pool.ref('KeyformGridSource', 'keyformGridSource', gridRefId);
}

export function buildMorphSet<S>(
  pool: SharedPool,
  ownerTag: string,
  ownerRefId: string,
  ownerId: string,
  bindings: ReadonlyArray<BlendBinding<S>>,
  paramGuidRefById: ReadonlyMap<string, string>,
  emitForm: (shape: S, formGuidRefId: string) => Cmo3XmlNode,
  outMorphForms: Cmo3XmlNode[],
  losses: Cmo3Loss[],
): Cmo3XmlNode {
  if (bindings.length === 0) return makeEmptyMorphSet();
  const targets: Cmo3XmlNode[] = [];
  const constraints: Cmo3XmlNode[] = [];

  for (let bIdx = 0; bIdx < bindings.length; bIdx++) {
    const binding = bindings[bIdx]!;
    const paramGuidRef = paramGuidRefById.get(binding.parameter);
    if (!paramGuidRef) {
      losses.push({
        code: 'MISSING_BLEND_PARAM',
        targetId: ownerId,
        message: `对象 ${ownerId} 的 BlendShape 引用了不存在的参数 ${binding.parameter}`,
      });
      continue;
    }
    for (let k = 0; k < binding.keys.length; k++) {
      const shape = binding.shapes[k];
      if (shape === null || shape === undefined) continue;
      const formGuid = pool.mintGuid('CFormGuid');
      outMorphForms.push(emitForm(shape, formGuid.refId));
      targets.push(
        xmlNode('KeyFormMorphTarget', undefined, [
          pool.ref('CParameterGuid', 'parameterGuid', paramGuidRef),
          xmlNode('f', { 'xs.n': 'keyValue' }, undefined, String(binding.keys[k]!)),
          pool.ref('CFormGuid', 'keyformGuid', formGuid.refId),
          pool.ref(ownerTag, 'owner', ownerRefId),
          xmlNode('MorphTargetEditBaseParameterMap', { 'xs.n': 'editBaseParameterMap' }, [
            xmlNode('null', { 'xs.n': 'baseParameterMap' }),
          ]),
        ]),
      );
    }
    for (let l = 0; l < binding.limits.length; l++) {
      const limit = binding.limits[l]!;
      const cGuidRef = paramGuidRefById.get(limit.parameter);
      if (!cGuidRef) continue;
      for (let p = 0; p < limit.points.length; p++) {
        const pt = limit.points[p]!;
        constraints.push(
          xmlNode('MorphTargetBlendWeightConstraint', undefined, [
            pool.ref('CParameterGuid', 'morphTargetParameterGuid', paramGuidRef),
            pool.ref('CParameterGuid', 'constraintParameterGuid', cGuidRef),
            xmlNode('f', { 'xs.n': 'constraintParameterValue' }, undefined, String(pt.value)),
            xmlNode('f', { 'xs.n': 'blendWeight' }, undefined, String(pt.weight)),
          ]),
        );
      }
    }
  }

  return xmlNode('KeyFormMorphTargetSet', { 'xs.n': 'keyformMorphTargetSet' }, [
    makeCArrayList('_morphTargets', targets),
    xmlNode('MorphTargetBlendWeightConstraintSet', { 'xs.n': 'blendWeightConstraintSet' }, [
      makeCArrayList('_constraints', constraints),
    ]),
  ]);
}

export function makeFormSuper(pool: SharedPool, formGuidRefId: string, ownerTag: string, ownerRefId: string): Cmo3XmlNode {
  return xmlNode('ACForm', { 'xs.n': 'super' }, [
    pool.ref('CFormGuid', 'guid', formGuidRefId),
    xmlNode('b', { 'xs.n': 'isAnimatedForm' }, undefined, 'false'),
    xmlNode('b', { 'xs.n': 'isLocalAnimatedForm' }, undefined, 'false'),
    pool.ref(ownerTag, '_source', ownerRefId),
    xmlNode('null', { 'xs.n': 'name' }),
    xmlNode('s', { 'xs.n': 'notes' }),
  ]);
}

export function makeControllableSuper(
  localName: string,
  visible: boolean,
  selectable: boolean,
  parentPartGuidRef: string | null,
  gridRefNode: Cmo3XmlNode,
  morphSetNode: Cmo3XmlNode,
  extensions: Cmo3XmlNode[],
  pool: SharedPool,
): Cmo3XmlNode {
  return xmlNode('ACParameterControllableSource', { 'xs.n': 'super' }, [
    xmlNode('s', { 'xs.n': 'localName' }, undefined, localName),
    xmlNode('b', { 'xs.n': 'isVisible' }, undefined, String(visible)),
    xmlNode('b', { 'xs.n': 'isLocked' }, undefined, String(!selectable)),
    parentPartGuidRef ? pool.ref('CPartGuid', 'parentGuid', parentPartGuidRef) : xmlNode('null', { 'xs.n': 'parentGuid' }),
    gridRefNode,
    morphSetNode,
    makeCArrayList('_extensions', extensions),
    xmlNode('null', { 'xs.n': 'internalColor_direct_argb' }),
    xmlNode('CLabelColor', { 'xs.n': 'labelColor', customizedColorInt: '-1' }, [
      xmlNode('CLabelColorType', { 'xs.n': 'labelType', v: 'UNDEFINED' }),
    ]),
  ]);
}

export function buildTriangleEdges(indices: readonly number[]): number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const tri = [indices[i]!, indices[i + 1]!, indices[i + 2]!];
    for (let c = 0; c < 3; c++) {
      const a = tri[c]!;
      const b = tri[(c + 1) % 3]!;
      if (a === b) continue;
      const lo = a < b ? a : b;
      const hi = a < b ? b : a;
      const packed = lo * 65536 + hi;
      if (!seen.has(packed)) {
        seen.add(packed);
        out.push(lo, hi);
      }
    }
  }
  return out;
}

export function clampDrawOrder(v: number): number {
  const r = Math.round(v);
  if (r < 0) return 0;
  if (r > 1000) return 1000;
  return r;
}

export function clamp01(v: number): number {
  if (v < 0) return 0;
  if (v > 1) return 1;
  return v;
}

export function buildPhysicsSet(
  pool: SharedPool,
  project: Live2dProject,
  paramGuidRefById: ReadonlyMap<string, string>,
  losses: Cmo3Loss[],
): Cmo3XmlNode {
  const settingsNodes: Cmo3XmlNode[] = [];
  let firstGroupGuidRefId: string | null = null;
  for (let gIdx = 0; gIdx < project.physics.groups.length; gIdx++) {
    const pg: PhysicsGroup = project.physics.groups[gIdx]!;
    const groupGuid = pool.mintGuid('CPhysicsSettingsGuid', pg.id);
    if (firstGroupGuidRefId === null) firstGroupGuidRefId = groupGuid.refId;
    const inputs: Cmo3XmlNode[] = [];
    for (const inp of pg.inputs) {
      if (inp.source === 'Y') {
        losses.push({
          code: 'PHYSICS_Y_AXIS_DROPPED',
          targetId: pg.id,
          message: `物理组 ${pg.id} 输入 ${inp.parameter} 使用 Y 轴，Cubism Editor .cmo3 仅支持 X/ANGLE`,
        });
        continue;
      }
      const pRef = paramGuidRefById.get(inp.parameter);
      if (!pRef) {
        losses.push({
          code: 'MISSING_PHYSICS_PARAM',
          targetId: pg.id,
          message: `物理组 ${pg.id} 输入引用了不存在的参数 ${inp.parameter}`,
        });
        continue;
      }
      inputs.push(
        xmlNode('CPhysicsInput', undefined, [
          pool.ref('CPhysicsDataGuid', 'guid', pool.mintGuid('CPhysicsDataGuid', `in_${pg.id}_${inp.parameter}`).refId),
          pool.ref('CParameterGuid', 'source', pRef),
          xmlNode('f', { 'xs.n': 'angleScale' }, undefined, '0.0'),
          makeVector2('translationScale', 0, 0),
          xmlNode('f', { 'xs.n': 'weight' }, undefined, String(inp.weight)),
          xmlNode('CPhysicsSourceType', { 'xs.n': 'type', v: inp.source === 'X' ? 'SRC_TO_X' : 'SRC_TO_G_ANGLE' }),
          xmlNode('b', { 'xs.n': 'isReverse' }, undefined, String(inp.reflect)),
        ]),
      );
    }

    const outputs: Cmo3XmlNode[] = [];
    for (const out of pg.outputs) {
      if (out.source === 'Y') {
        losses.push({
          code: 'PHYSICS_Y_AXIS_DROPPED',
          targetId: pg.id,
          message: `物理组 ${pg.id} 输出 ${out.parameter} 使用 Y 轴，Cubism Editor .cmo3 仅支持 X/ANGLE`,
        });
        continue;
      }
      const pRef = paramGuidRefById.get(out.parameter);
      if (!pRef) {
        losses.push({
          code: 'MISSING_PHYSICS_PARAM',
          targetId: pg.id,
          message: `物理组 ${pg.id} 输出引用了不存在的参数 ${out.parameter}`,
        });
        continue;
      }
      const isX = out.source === 'X';
      outputs.push(
        xmlNode('CPhysicsOutput', undefined, [
          pool.ref('CPhysicsDataGuid', 'guid', pool.mintGuid('CPhysicsDataGuid', `out_${pg.id}_${out.parameter}`).refId),
          pool.ref('CParameterGuid', 'destination', pRef),
          xmlNode('i', { 'xs.n': 'vertexIndex' }, undefined, String(out.vertex)),
          makeVector2('translationScale', isX ? out.scale : 0, 0),
          xmlNode('f', { 'xs.n': 'angleScale' }, undefined, String(isX ? 0 : out.scale)),
          xmlNode('f', { 'xs.n': 'weight' }, undefined, String(out.weight)),
          xmlNode('CPhysicsSourceType', { 'xs.n': 'type', v: isX ? 'SRC_TO_X' : 'SRC_TO_G_ANGLE' }),
          xmlNode('b', { 'xs.n': 'isReverse' }, undefined, String(out.reflect)),
        ]),
      );
    }

    let y = 0;
    const vertices: Cmo3XmlNode[] = [
      xmlNode('CPhysicsVertex', undefined, [
        pool.ref('CPhysicsDataGuid', 'guid', pool.mintGuid('CPhysicsDataGuid', `v0_${pg.id}`).refId),
        makeVector2('position', 0, 0),
        xmlNode('f', { 'xs.n': 'mobility' }, undefined, '1.0'),
        xmlNode('f', { 'xs.n': 'delay' }, undefined, '1.0'),
        xmlNode('f', { 'xs.n': 'acceleration' }, undefined, '1.0'),
        xmlNode('f', { 'xs.n': 'radius' }, undefined, '0.0'),
      ]),
    ];
    for (let sIdx = 0; sIdx < pg.segments.length; sIdx++) {
      const seg = pg.segments[sIdx]!;
      y += seg.length;
      vertices.push(
        xmlNode('CPhysicsVertex', undefined, [
          pool.ref('CPhysicsDataGuid', 'guid', pool.mintGuid('CPhysicsDataGuid', `v${sIdx + 1}_${pg.id}`).refId),
          makeVector2('position', 0, y),
          xmlNode('f', { 'xs.n': 'mobility' }, undefined, String(seg.mobility)),
          xmlNode('f', { 'xs.n': 'delay' }, undefined, String(seg.delay)),
          xmlNode('f', { 'xs.n': 'acceleration' }, undefined, String(seg.acceleration)),
          xmlNode('f', { 'xs.n': 'radius' }, undefined, String(seg.length)),
        ]),
      );
    }

    const n = pg.normalization;
    settingsNodes.push(
      xmlNode('CPhysicsSettingsSource', undefined, [
        xmlNode('s', { 'xs.n': 'name' }, undefined, pg.name),
        pool.ref('CPhysicsSettingsGuid', 'guid', groupGuid.refId),
        xmlNode('CPhysicsSettingId', { 'xs.n': 'id', idstr: pg.id }),
        makeCArrayList('inputs', inputs),
        makeCArrayList('outputs', outputs),
        makeCArrayList('vertices', vertices),
        xmlNode('f', { 'xs.n': 'normalizedPositionValueMax' }, undefined, String(n.positionMax)),
        xmlNode('f', { 'xs.n': 'normalizedPositionValueMin' }, undefined, String(n.positionMin)),
        xmlNode('f', { 'xs.n': 'normalizedPositionDefaultValue' }, undefined, String(n.positionDefault)),
        xmlNode('f', { 'xs.n': 'normalizedAngleValueMax' }, undefined, String(n.angleMax)),
        xmlNode('f', { 'xs.n': 'normalizedAngleValueMin' }, undefined, String(n.angleMin)),
        xmlNode('f', { 'xs.n': 'normalizedAngleDefaultValue' }, undefined, String(n.angleDefault)),
      ]),
    );
  }

  const children: Cmo3XmlNode[] = [
    makeCArrayList('_sourceCubismPhysics', settingsNodes),
    firstGroupGuidRefId !== null
      ? pool.ref('CPhysicsSettingsGuid', 'selectedCubismPhysics', firstGroupGuidRefId)
      : xmlNode('null', { 'xs.n': 'selectedCubismPhysics' }),
  ];
  const fps = project.physics.fps;
  children.push(
    fps !== null && fps > 0
      ? xmlNode('i', { 'xs.n': 'settingFPS' }, undefined, String(Math.round(fps)))
      : xmlNode('null', { 'xs.n': 'settingFPS' }),
  );
  return xmlNode('CPhysicsSettingsSourceSet', { 'xs.n': 'physicsSettingsSourceSet' }, children);
}

