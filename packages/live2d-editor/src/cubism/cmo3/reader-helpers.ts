/**
 * CMO3 读取侧 XML 取值与嵌套结构解码助手。
 *
 * 从 cmo3-reader.ts 拆分以控制单文件长度（<= 1000 行）：
 * 封装属性/字段读取、KeyformGridSource 与 MorphTarget 解码、未打包 UV 逆变换与部件树渲染序计算。
 */

import type {
  BlendBinding,
  BlendLimit,
  GroupLabel,
  KeyAxis,
  ParameterNode,
  Rgb,
} from '../../core/model';
import {
  derefNode,
  fieldNode,
  parseNumberArray,
  type Cmo3XmlNode,
} from './xml-codec';

export type SharedMap = ReadonlyMap<string, Cmo3XmlNode>;

export interface ParsedGrid<F> {
  axes: KeyAxis[];
  cells: Array<{ coordinate: number[]; form: F }>;
}

export function uuidOf(node: Cmo3XmlNode | undefined, shared: SharedMap): string | null {
  const real = derefNode(node, shared);
  const v = real?.attrs['uuid'];
  return v && v.length > 0 ? v : null;
}

export function idStrOf(node: Cmo3XmlNode | undefined, shared: SharedMap): string | null {
  const real = derefNode(node, shared);
  const v = real?.attrs['idstr'];
  return v && v.length > 0 ? v : null;
}

export function attrFloat(node: Cmo3XmlNode | undefined, name: string, def = 0): number {
  const raw = node?.attrs[name];
  if (raw === undefined) return def;
  const n = Number(raw);
  return Number.isFinite(n) ? n : def;
}

export function attrBool(node: Cmo3XmlNode | undefined, name: string, def = false): boolean {
  const raw = node?.attrs[name];
  if (raw === undefined) return def;
  return raw === 'true';
}

export function fieldText(obj: Cmo3XmlNode | undefined, name: string, shared: SharedMap): string | undefined {
  const ch = fieldNode(obj, name, shared);
  if (!ch || ch.tag === 'null') return undefined;
  return ch.text;
}

export function fieldFloat(obj: Cmo3XmlNode | undefined, name: string, shared: SharedMap, def = 0): number {
  const raw = fieldText(obj, name, shared);
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  return Number.isFinite(n) ? n : def;
}

export function fieldInt(obj: Cmo3XmlNode | undefined, name: string, shared: SharedMap, def = 0): number {
  return Math.trunc(fieldFloat(obj, name, shared, def));
}

export function fieldBool(obj: Cmo3XmlNode | undefined, name: string, shared: SharedMap, def = false): boolean {
  const raw = fieldText(obj, name, shared);
  if (raw === undefined || raw === '') return def;
  return raw === 'true';
}

export function fieldEnum(obj: Cmo3XmlNode | undefined, name: string, shared: SharedMap): string | undefined {
  const ch = derefNode(fieldNode(obj, name, shared), shared);
  return ch?.attrs['v'];
}

export function fieldNumbers(obj: Cmo3XmlNode | undefined, name: string, shared: SharedMap): number[] | null {
  const ch = derefNode(fieldNode(obj, name, shared), shared);
  if (!ch) return null;
  if (!ch.text) return [];
  return parseNumberArray(ch.text);
}

export function readColor(obj: Cmo3XmlNode | undefined, name: string, shared: SharedMap): Rgb | null {
  const node = derefNode(fieldNode(obj, name, shared), shared);
  if (!node) return null;
  return {
    red: attrFloat(node, 'red', 0),
    green: attrFloat(node, 'green', 0),
    blue: attrFloat(node, 'blue', 0),
  };
}

export function readLabelColor(node: Cmo3XmlNode | undefined, shared: SharedMap): GroupLabel {
  const real = derefNode(node, shared);
  if (!real) return { kind: 'none' };
  const type = fieldEnum(real, 'labelType', shared);
  if (!type || type === 'UNDEFINED') return { kind: 'none' };
  if (type === 'CUSTOM') return { kind: 'custom', argb: Math.trunc(attrFloat(real, 'customizedColorInt', 0)) };
  return { kind: 'preset', name: type };
}

export function listChildren(obj: Cmo3XmlNode | undefined, name: string, shared: SharedMap): Cmo3XmlNode[] {
  const list = derefNode(fieldNode(obj, name, shared), shared);
  return list ? list.children : [];
}

export function buildFormPool(owner: Cmo3XmlNode, shared: SharedMap): Map<string, Cmo3XmlNode> {
  const pool = new Map<string, Cmo3XmlNode>();
  const forms = listChildren(owner, 'keyforms', shared);
  for (let i = 0; i < forms.length; i++) {
    const form = derefNode(forms[i], shared);
    if (!form) continue;
    const guid = uuidOf(fieldNode(form, 'guid', shared), shared);
    if (guid) pool.set(guid, form);
  }
  return pool;
}


export function readGrid<F>(
  owner: Cmo3XmlNode,
  formPool: ReadonlyMap<string, Cmo3XmlNode>,
  paramIdByUuid: ReadonlyMap<string, string>,
  shared: SharedMap,
  decodeForm: (form: Cmo3XmlNode) => F | null,
): ParsedGrid<F> | null {
  const grid = derefNode(fieldNode(owner, 'keyformGridSource', shared), shared);
  if (!grid) return null;
  const bindingNodes = listChildren(grid, 'keyformBindings', shared);
  const axes: KeyAxis[] = [];
  const axisByBindingNode = new Map<Cmo3XmlNode, number>();
  const axisByBindingRef = new Map<string, number>();

  for (let i = 0; i < bindingNodes.length; i++) {
    const raw = bindingNodes[i]!;
    const refId = raw.attrs['xs.ref'];
    const binding = derefNode(raw, shared);
    if (!binding) continue;
    const pUuid = uuidOf(fieldNode(binding, 'parameterGuid', shared), shared);
    const paramId = pUuid ? (paramIdByUuid.get(pUuid) ?? '') : '';
    const keysNodes = listChildren(binding, 'keys', shared);
    const keys: number[] = [];
    for (let k = 0; k < keysNodes.length; k++) {
      const n = Number(derefNode(keysNodes[k], shared)?.text ?? '0');
      keys.push(Number.isFinite(n) ? n : 0);
    }
    const idx = axes.length;
    axes.push({ parameter: paramId, keys });
    axisByBindingNode.set(binding, idx);
    if (refId) axisByBindingRef.set(refId, idx);
    if (binding.attrs['xs.id']) axisByBindingRef.set(binding.attrs['xs.id']!, idx);
  }

  const cells: Array<{ coordinate: number[]; form: F }> = [];
  const gridCells = listChildren(grid, 'keyformsOnGrid', shared);
  for (let i = 0; i < gridCells.length; i++) {
    const cellNode = derefNode(gridCells[i], shared);
    if (!cellNode) continue;
    const fUuid = uuidOf(fieldNode(cellNode, 'keyformGuid', shared), shared);
    const formNode = fUuid ? formPool.get(fUuid) : undefined;
    if (!formNode) continue;
    const decoded = decodeForm(formNode);
    if (decoded === null) continue;
    const coord = new Array<number>(axes.length).fill(0);
    const accessKey = derefNode(fieldNode(cellNode, 'accessKey', shared), shared);
    const kpList = accessKey ? listChildren(accessKey, '_keyOnParameterList', shared) : [];
    for (let k = 0; k < kpList.length; k++) {
      const kp = derefNode(kpList[k], shared);
      if (!kp) continue;
      const bField = fieldNode(kp, 'binding', shared);
      const bRef = bField?.attrs['xs.ref'];
      const bReal = derefNode(bField, shared);
      const axisIdx =
        (bRef !== undefined ? axisByBindingRef.get(bRef) : undefined) ??
        (bReal ? axisByBindingNode.get(bReal) : undefined);
      if (axisIdx === undefined) continue;
      coord[axisIdx] = fieldInt(kp, 'keyIndex', shared, 0);
    }
    cells.push({ coordinate: coord, form: decoded });
  }
  return { axes, cells };
}

export function readBlendShapes<S>(
  owner: Cmo3XmlNode,
  formPool: ReadonlyMap<string, Cmo3XmlNode>,
  paramIdByUuid: ReadonlyMap<string, string>,
  shared: SharedMap,
  decodeForm: (form: Cmo3XmlNode) => S | null,
  paramDefaultByUuid?: ReadonlyMap<string, number>,
): BlendBinding<S>[] {
  const morphSet = derefNode(fieldNode(owner, 'keyformMorphTargetSet', shared), shared);
  if (!morphSet) return [];
  const targets = listChildren(morphSet, '_morphTargets', shared);
  if (targets.length === 0) return [];

  const constraintSet = derefNode(fieldNode(morphSet, 'blendWeightConstraintSet', shared), shared);
  const rawConstraints = constraintSet ? listChildren(constraintSet, '_constraints', shared) : [];

  const byParamUuid = new Map<string, Map<number, S>>();
  for (let i = 0; i < targets.length; i++) {
    const t = derefNode(targets[i], shared);
    if (!t) continue;
    const pUuid = uuidOf(fieldNode(t, 'parameterGuid', shared), shared);
    const fUuid = uuidOf(fieldNode(t, 'keyformGuid', shared), shared);
    if (!pUuid || !fUuid) continue;
    const form = formPool.get(fUuid);
    if (!form) continue;
    const payload = decodeForm(form);
    if (payload === null) continue;
    const keyVal = fieldFloat(t, 'keyValue', shared, 0);
    let map = byParamUuid.get(pUuid);
    if (!map) {
      map = new Map<number, S>();
      byParamUuid.set(pUuid, map);
    }
    map.set(keyVal, payload);
  }

  const out: BlendBinding<S>[] = [];
  for (const [pUuid, payloadByKey] of byParamUuid) {
    const paramId = paramIdByUuid.get(pUuid);
    if (!paramId || payloadByKey.size === 0) continue;
    const neutralKey = paramDefaultByUuid?.get(pUuid) ?? 0;
    const keysSet = new Set<number>(payloadByKey.keys());
    keysSet.add(neutralKey);
    const keys = Array.from(keysSet).sort((a, b) => a - b);
    const neutralIndex = keys.indexOf(neutralKey);
    const shapes = keys.map((k) => payloadByKey.get(k) ?? null);

    // 解析约束曲线。
    const limitMap = new Map<string, Array<{ value: number; weight: number }>>();
    for (let i = 0; i < rawConstraints.length; i++) {
      const c = derefNode(rawConstraints[i], shared);
      if (!c) continue;
      const mUuid = uuidOf(fieldNode(c, 'morphTargetParameterGuid', shared), shared);
      if (mUuid !== pUuid) continue;
      const cUuid = uuidOf(fieldNode(c, 'constraintParameterGuid', shared), shared);
      const cParamId = cUuid ? paramIdByUuid.get(cUuid) : undefined;
      if (!cParamId) continue;
      const list = limitMap.get(cParamId) ?? [];
      list.push({
        value: fieldFloat(c, 'constraintParameterValue', shared, 0),
        weight: fieldFloat(c, 'blendWeight', shared, 1),
      });
      limitMap.set(cParamId, list);
    }
    const limits: BlendLimit[] = [];
    for (const [cParamId, pts] of limitMap) {
      pts.sort((a, b) => a.value - b.value);
      limits.push({ parameter: cParamId, points: pts });
    }
    out.push({ parameter: paramId, keys, neutralIndex, shapes, limits });
  }
  return out;
}

export function editableMeshOf(source: Cmo3XmlNode, shared: SharedMap): Cmo3XmlNode | undefined {
  const exts = listChildren(source, '_extensions', shared);
  for (let i = 0; i < exts.length; i++) {
    const ext = derefNode(exts[i], shared);
    if (ext?.tag === 'CEditableMeshExtension') {
      return derefNode(fieldNode(ext, 'editableMesh', shared), shared);
    }
  }
  return undefined;
}

export function textureInputExtOf(source: Cmo3XmlNode, shared: SharedMap): Cmo3XmlNode | undefined {
  const exts = listChildren(source, '_extensions', shared);
  for (let i = 0; i < exts.length; i++) {
    const ext = derefNode(exts[i], shared);
    if (ext?.tag === 'CTextureInputExtension') return ext;
  }
  return undefined;
}

export function hasAtlasRegionInput(texExt: Cmo3XmlNode | undefined, shared: SharedMap): boolean {
  if (!texExt) return false;
  const inputs = listChildren(texExt, '_textureInputs', shared);
  for (let i = 0; i < inputs.length; i++) {
    if (derefNode(inputs[i], shared)?.tag === 'CTextureInput_TextureAtlasRegion') return true;
  }
  return false;
}

export function remapUnpackedUvs(uvs: number[], texNode: Cmo3XmlNode | undefined, shared: SharedMap): number[] {
  const affine = derefNode(fieldNode(texNode, 'transformImageResource01toLogical01', shared), shared);
  if (!affine) return uvs;
  const m00 = attrFloat(affine, 'm00', 1);
  const m01 = attrFloat(affine, 'm01', 0);
  const m02 = attrFloat(affine, 'm02', 0);
  const m10 = attrFloat(affine, 'm10', 0);
  const m11 = attrFloat(affine, 'm11', 1);
  const m12 = attrFloat(affine, 'm12', 0);
  if (m00 === 1 && m01 === 0 && m02 === 0 && m10 === 0 && m11 === 1 && m12 === 0) return uvs;
  const det = m00 * m11 - m01 * m10;
  if (det === 0) return uvs;
  const out = new Array<number>(uvs.length);
  for (let i = 0; i + 1 < uvs.length; i += 2) {
    const lu = uvs[i]! - m02;
    const lv = uvs[i + 1]! - m12;
    out[i] = (m11 * lu - m01 * lv) / det;
    out[i + 1] = (-m10 * lu + m00 * lv) / det;
  }
  return out;
}

export function deltaPositions(base: readonly number[] | null, absPos: readonly number[]): number[] {
  if (!base || base.length !== absPos.length) return [...absPos];
  const out = new Array<number>(absPos.length);
  for (let i = 0; i < absPos.length; i++) out[i] = absPos[i]! - base[i]!;
  return out;
}

export function buildParameterTree(
  rootGroup: Cmo3XmlNode | undefined,
  groupByUuid: ReadonlyMap<string, Cmo3XmlNode>,
  paramIdByUuid: ReadonlyMap<string, string>,
  shared: SharedMap,
): ParameterNode[] {
  if (!rootGroup) return [];
  const visited = new Set<string>();
  const walk = (group: Cmo3XmlNode): ParameterNode[] => {
    const out: ParameterNode[] = [];
    const children = listChildren(group, '_childGuids', shared);
    for (let i = 0; i < children.length; i++) {
      const uuid = uuidOf(children[i], shared);
      if (!uuid) continue;
      const pId = paramIdByUuid.get(uuid);
      if (pId) {
        out.push({ kind: 'param', id: pId });
        continue;
      }
      const sub = groupByUuid.get(uuid);
      if (!sub || visited.has(uuid)) continue;
      visited.add(uuid);
      const id = idStrOf(fieldNode(sub, 'id', shared), shared) ?? uuid;
      out.push({
        kind: 'group',
        id,
        name: fieldText(sub, 'name', shared) ?? id,
        open: fieldBool(sub, 'folderIsOpened', shared, false),
        children: walk(sub),
        label: readLabelColor(fieldNode(sub, 'labelColor', shared), shared),
      });
    }
    return out;
  };
  return walk(rootGroup);
}

export function partsTreeRenderOrder(
  rootPartUuid: string | null,
  partSources: readonly Cmo3XmlNode[],
  shared: SharedMap,
): Map<string, number> {
  const byUuid = new Map<string, Cmo3XmlNode>();
  for (const p of partSources) {
    const u = uuidOf(fieldNode(p, 'guid', shared), shared);
    if (u) byUuid.set(u, p);
  }
  const order = new Map<string, number>();
  const visited = new Set<string>();
  let idx = 0;
  const walk = (uuid: string): void => {
    if (visited.has(uuid)) return;
    visited.add(uuid);
    order.set(uuid, idx++);
    const part = byUuid.get(uuid);
    if (!part) return;
    const children = listChildren(part, '_childGuids', shared);
    for (let i = 0; i < children.length; i++) {
      const cu = uuidOf(children[i], shared);
      if (cu) walk(cu);
    }
  };
  if (rootPartUuid) walk(rootPartUuid);
  return order;
}

