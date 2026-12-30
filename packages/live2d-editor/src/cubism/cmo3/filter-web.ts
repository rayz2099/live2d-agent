/**
 * CMO3 ModelImageFilterSet / ModelImageFilterEnv / CImageIcon / Deformer 扩展节点构造器。
 *
 * 严格对齐官方 Cubism 5.3：
 * - 官方 Reader 在 CModelImage.deserialize() 中强依赖非空 inputFilter（CLayerSelector -> CLayerFilter）
 *   与 inputFilterEnv（mi_currentImageGuid + mi_input_layerInputData），缺失会直接 NPE 并破坏 getFilteredImage。
 * - 非空非 string 键的 hash_map / linked_map 严禁带 keyType="string"。
 */

import type { Pivot, RotationDeformer, WarpDeformer } from '../../core/model';
import type { SharedPool } from './texture-chain';
import { formatNumberArray, xmlNode, type Cmo3XmlNode } from './xml-codec';

/** Cubism 全版本通用的 CLayerSelector / CLayerFilter 静态定义 UUID。 */
const LAYER_SELECTOR_DEF_UUID = '5e9fe1ea-0ec3-4d68-a5fa-018fc7abe301';
const LAYER_FILTER_DEF_UUID = '4083cd1f-40ba-4eda-8400-379019d55ed8';

export interface FilterWebCommons {
  filterSetRefId: string;
  currentImageGuidIdRef: string;
  inputLayerDataIdRef: string;
}

/** 构造文档级共享的 ModelImageFilterSet（所有 CModelImage 共用同一套拓扑定义）。 */
export function buildSharedFilterWeb(pool: SharedPool): FilterWebCommons {
  const mkValId = (idstr: string) => pool.mintId('FilterValueId', idstr);
  const mkFilterVal = (name: string, idRef: string) =>
    pool.hoist(
      xmlNode('FilterValue', undefined, [
        xmlNode('s', { 'xs.n': 'name' }, undefined, name),
        pool.ref('FilterValueId', 'id', idRef),
        xmlNode('null', { 'xs.n': 'defaultValueInitializer' }),
      ]),
    );

  const miInputLayerId = mkValId('mi_input_layerInputData');
  const miCurGuidId = mkValId('mi_currentImageGuid');
  const miOutImgId = mkValId('mi_output_image');
  const miOutTfId = mkValId('mi_output_transform');
  const ilfInputLayerDataId = mkValId('ilf_inputLayerData');
  const ilfCurGuidId = mkValId('ilf_currentImageGuid');
  const ilfOutLayerDataId = mkValId('ilf_outputLayerData');
  const ilfInputLayerId = mkValId('ilf_inputLayer');
  const ilfOutImgResId = mkValId('ilf_outputImageRes');
  const ilfOutTfId = mkValId('ilf_outputTransform');

  const valSelectLayer = mkFilterVal('Select Layer', ilfOutLayerDataId);
  const valImportLayer = mkFilterVal('Import Layer', miInputLayerId);
  const valImportLayerSel = mkFilterVal('Import Layer selection', ilfInputLayerDataId);
  const valCurGuid = mkFilterVal('Current GUID', miCurGuidId);
  const valSelSourceGuid = mkFilterVal('GUID of Selected Source Image', ilfCurGuidId);
  const valOutImg = mkFilterVal('Output image', miOutImgId);
  const valOutImgRes = mkFilterVal('Output Image (Resource Format)', ilfOutImgResId);
  const valTfEnv = mkFilterVal('LayerToCanvasTransform', miOutTfId);
  const valTfFilter = mkFilterVal('LayerToCanvasTransform', ilfOutTfId);

  const selectorDefGuid = pool.mintGuid('StaticFilterDefGuid', '(no debug info)', LAYER_SELECTOR_DEF_UUID).refId;
  const layerFilterDefGuid = pool.mintGuid('StaticFilterDefGuid', '(no debug info)', LAYER_FILTER_DEF_UUID).refId;
  const selectorInstId = pool.mintId('FilterInstanceId', 'filter0');
  const filterInstId = pool.mintId('FilterInstanceId', 'filter1');

  const filterSetNode = xmlNode('ModelImageFilterSet', undefined, []);
  const filterSetRefId = pool.hoist(filterSetNode);
  const selectorNode = xmlNode('FilterInstance', { filterName: 'CLayerSelector' }, []);
  const selectorRefId = pool.hoist(selectorNode);
  const layerFilterNode = xmlNode('FilterInstance', { filterName: 'CLayerFilter' }, []);
  const layerFilterRefId = pool.hoist(layerFilterNode);

  const selectorOutConnRefId = pool.hoist(
    xmlNode('FilterOutputValueConnector', undefined, [
      xmlNode('AValueConnector', { 'xs.n': 'super' }),
      pool.ref('FilterInstance', 'instance', selectorRefId),
      pool.ref('FilterValueId', 'id', ilfOutLayerDataId),
      pool.ref('FilterValue', 'valueDef', valSelectLayer),
    ]),
  );

  selectorNode.children.push(
    pool.ref('StaticFilterDefGuid', 'filterDefGuid', selectorDefGuid),
    xmlNode('null', { 'xs.n': 'filterDef' }),
    pool.ref('FilterInstanceId', 'filterId', selectorInstId),
    xmlNode('hash_map', { 'xs.n': 'inputConnectors', count: '2' }, [
      xmlNode('entry', undefined, [
        pool.ref('FilterValueId', 'key', ilfInputLayerDataId),
        xmlNode('EnvValueConnector', { 'xs.n': 'value' }, [
          xmlNode('AValueConnector', { 'xs.n': 'super' }),
          pool.ref('FilterValueId', 'envValueId', miInputLayerId),
        ]),
      ]),
      xmlNode('entry', undefined, [
        pool.ref('FilterValueId', 'key', ilfCurGuidId),
        xmlNode('EnvValueConnector', { 'xs.n': 'value' }, [
          xmlNode('AValueConnector', { 'xs.n': 'super' }),
          pool.ref('FilterValueId', 'envValueId', miCurGuidId),
        ]),
      ]),
    ]),
    xmlNode('hash_map', { 'xs.n': 'outputConnectors', count: '1' }, [
      xmlNode('entry', undefined, [
        pool.ref('FilterValueId', 'key', ilfOutLayerDataId),
        pool.ref('FilterOutputValueConnector', 'value', selectorOutConnRefId),
      ]),
    ]),
    pool.ref('ModelImageFilterSet', 'ownerFilterSet', filterSetRefId),
  );

  layerFilterNode.children.push(
    pool.ref('StaticFilterDefGuid', 'filterDefGuid', layerFilterDefGuid),
    xmlNode('null', { 'xs.n': 'filterDef' }),
    pool.ref('FilterInstanceId', 'filterId', filterInstId),
    xmlNode('hash_map', { 'xs.n': 'inputConnectors', count: '1' }, [
      xmlNode('entry', undefined, [
        pool.ref('FilterValueId', 'key', ilfInputLayerId),
        pool.ref('FilterOutputValueConnector', 'value', selectorOutConnRefId),
      ]),
    ]),
    xmlNode('hash_map', { 'xs.n': 'outputConnectors', count: '0', keyType: 'string' }),
    pool.ref('ModelImageFilterSet', 'ownerFilterSet', filterSetRefId),
  );

  const mkConnEntry = (keyId: string, envDef: string, instRef: string, valDef: string) =>
    xmlNode('entry', undefined, [
      pool.ref('FilterValueId', 'key', keyId),
      xmlNode('EnvConnection', { 'xs.n': 'value' }, [
        pool.ref('FilterValue', '_envValueDef', envDef),
        pool.ref('FilterInstance', 'filter', instRef),
        pool.ref('FilterValue', 'filterValueDef', valDef),
      ]),
    ]);

  filterSetNode.children.push(
    xmlNode('FilterSet', { 'xs.n': 'super' }, [
      xmlNode('linked_map', { 'xs.n': 'filterMap', count: '2' }, [
        xmlNode('entry', undefined, [
          pool.ref('FilterInstanceId', 'key', selectorInstId),
          pool.ref('FilterInstance', 'value', selectorRefId),
        ]),
        xmlNode('entry', undefined, [
          pool.ref('FilterInstanceId', 'key', filterInstId),
          pool.ref('FilterInstance', 'value', layerFilterRefId),
        ]),
      ]),
      xmlNode('linked_map', { 'xs.n': '_externalInputs', count: '2' }, [
        mkConnEntry(miInputLayerId, valImportLayer, selectorRefId, valImportLayerSel),
        mkConnEntry(miCurGuidId, valCurGuid, selectorRefId, valSelSourceGuid),
      ]),
      xmlNode('linked_map', { 'xs.n': '_externalOutputs', count: '2' }, [
        mkConnEntry(miOutImgId, valOutImg, layerFilterRefId, valOutImgRes),
        mkConnEntry(miOutTfId, valTfEnv, layerFilterRefId, valTfFilter),
      ]),
    ]),
  );

  return {
    filterSetRefId,
    currentImageGuidIdRef: miCurGuidId,
    inputLayerDataIdRef: miInputLayerId,
  };
}

/** 构造单个 CModelImage 的 FilterEnv，把 ModelImage 绑定到源 CLayeredImage 与具体 CLayer。 */
export function buildModelImageFilterEnv(
  pool: SharedPool,
  commons: FilterWebCommons,
  layeredImageGuidRefId: string,
  layerRefId: string,
  timestampMs: number,
): Cmo3XmlNode {
  return xmlNode('ModelImageFilterEnv', { 'xs.n': 'inputFilterEnv' }, [
    xmlNode('FilterEnv', { 'xs.n': 'super' }, [
      xmlNode('null', { 'xs.n': 'parentEnv' }),
      xmlNode('hash_map', { 'xs.n': 'envValues', count: '2' }, [
        xmlNode('entry', undefined, [
          pool.ref('FilterValueId', 'key', commons.currentImageGuidIdRef),
          xmlNode('EnvValueSet', { 'xs.n': 'value' }, [
            pool.ref('FilterValueId', 'id', commons.currentImageGuidIdRef),
            pool.ref('CLayeredImageGuid', 'value', layeredImageGuidRefId),
            xmlNode('l', { 'xs.n': 'updateTimeMs' }, undefined, String(timestampMs)),
          ]),
        ]),
        xmlNode('entry', undefined, [
          pool.ref('FilterValueId', 'key', commons.inputLayerDataIdRef),
          xmlNode('EnvValueSet', { 'xs.n': 'value' }, [
            pool.ref('FilterValueId', 'id', commons.inputLayerDataIdRef),
            xmlNode('CLayerSelectorMap', { 'xs.n': 'value' }, [
              xmlNode('linked_map', { 'xs.n': '_imageToLayerInput', count: '1' }, [
                xmlNode('entry', undefined, [
                  pool.ref('CLayeredImageGuid', 'key', layeredImageGuidRefId),
                  xmlNode('array_list', { 'xs.n': 'value', count: '1' }, [
                    xmlNode('CLayerInputData', undefined, [
                      pool.ref('CLayer', 'layer', layerRefId),
                      xmlNode('CAffine', {
                        'xs.n': 'affine',
                        m00: '1.0',
                        m01: '0.0',
                        m02: '0.0',
                        m10: '0.0',
                        m11: '1.0',
                        m12: '0.0',
                      }),
                      xmlNode('null', { 'xs.n': 'clippingOnTexturePx' }),
                    ]),
                  ]),
                ]),
              ]),
            ]),
            xmlNode('l', { 'xs.n': 'updateTimeMs' }, undefined, String(timestampMs)),
          ]),
        ]),
      ]),
    ]),
  ]);
}

/** 构造 CWritableImage 封装的 CImageIcon 节点并提升至 `<shared>` 池。 */
export function mintImageIcon(
  pool: SharedPool,
  fieldName: string,
  size: number,
  archivePath: string,
): Cmo3XmlNode {
  const iconRefId = pool.hoist(
    xmlNode('CImageIcon', undefined, [
      xmlNode('CWritableImage', { 'xs.n': 'image', width: String(size), height: String(size), type: 'INT_ARGB' }, [
        xmlNode('file', { 'xs.n': 'image', path: archivePath }),
      ]),
    ]),
  );
  return pool.ref('CImageIcon', fieldName, iconRefId);
}

/** 为 WarpDeformer 构造官方 Cubism 5.3 原生形状与贝塞尔编辑扩展。 */
export function buildWarpDeformerExtensions(
  pool: SharedPool,
  wd: WarpDeformer,
  ownerRefId: string,
  defaultPts: readonly number[],
  timestampIso: string,
): Cmo3XmlNode[] {
  const posRefId = pool.hoist(
    xmlNode('float-array', { count: String(defaultPts.length) }, undefined, formatNumberArray(defaultPts)),
  );
  return [
    xmlNode('CDeformerOriginalShapeExtension', undefined, [
      xmlNode('ACExtension', { 'xs.n': 'super' }, [
        pool.ref('CExtensionGuid', 'guid', pool.mintGuid('CExtensionGuid', `orig_${wd.id}`).refId),
        pool.ref('CWarpDeformerSource', '_owner', ownerRefId),
      ]),
      xmlNode('WarpDeformerOriginalShape', { 'xs.n': 'originalShape' }, [
        xmlNode('ACDeformerOriginalShape', { 'xs.n': 'super' }, [
          pool.ref('float-array', 'positions', posRefId),
          xmlNode('s', { 'xs.n': 'lastUpdatedTimeString' }, undefined, timestampIso),
          xmlNode('b', { 'xs.n': 'autoRefreshIsAvailable' }, undefined, 'true'),
          xmlNode('CreationMethod', { 'xs.n': 'creationMethod', v: 'AFTER_KEY_ADDED' }),
          xmlNode('i', { 'xs.n': 'col' }, undefined, String(wd.columns)),
          xmlNode('i', { 'xs.n': 'row' }, undefined, String(wd.rows)),
        ]),
        pool.ref('float-array', 'positions', posRefId),
        xmlNode('s', { 'xs.n': 'lastUpdatedTimeString' }, undefined, timestampIso),
        xmlNode('b', { 'xs.n': 'autoRefreshIsAvailable' }, undefined, 'true'),
        xmlNode('CreationMethod', { 'xs.n': 'creationMethod', v: 'AFTER_KEY_ADDED' }),
        xmlNode('i', { 'xs.n': 'col' }, undefined, String(wd.columns)),
        xmlNode('i', { 'xs.n': 'row' }, undefined, String(wd.rows)),
      ]),
    ]),
    xmlNode('CWarpDeformerBezierExtension', undefined, [
      xmlNode('ACExtension', { 'xs.n': 'super' }, [
        pool.ref('CExtensionGuid', 'guid', pool.mintGuid('CExtensionGuid', `bez_${wd.id}`).refId),
        pool.ref('CWarpDeformerSource', '_owner', ownerRefId),
      ]),
      xmlNode('i', { 'xs.n': 'editLevel' }, undefined, '2'),
      xmlNode('i', { 'xs.n': 'bezierCol' }, undefined, String(Math.max(1, Math.min(wd.columns, 2)))),
      xmlNode('i', { 'xs.n': 'bezierRow' }, undefined, String(Math.max(1, Math.min(wd.rows, 2)))),
    ]),
  ];
}

/** 为 RotationDeformer 构造官方 Cubism 5.3 原生形状扩展。 */
export function buildRotationDeformerExtensions(
  pool: SharedPool,
  rd: RotationDeformer,
  ownerRefId: string,
  defaultPivot: Pivot,
  timestampIso: string,
): Cmo3XmlNode[] {
  const posArr = [defaultPivot.x, defaultPivot.y];
  const posRefId = pool.hoist(
    xmlNode('float-array', { count: '2' }, undefined, formatNumberArray(posArr)),
  );
  const hLen = rd.handleLength ?? 100;
  return [
    xmlNode('CDeformerOriginalShapeExtension', undefined, [
      xmlNode('ACExtension', { 'xs.n': 'super' }, [
        pool.ref('CExtensionGuid', 'guid', pool.mintGuid('CExtensionGuid', `orig_${rd.id}`).refId),
        pool.ref('CRotationDeformerSource', '_owner', ownerRefId),
      ]),
      xmlNode('RotationDeformerOriginalShape', { 'xs.n': 'originalShape' }, [
        xmlNode('ACDeformerOriginalShape', { 'xs.n': 'super' }, [
          pool.ref('float-array', 'positions', posRefId),
          xmlNode('s', { 'xs.n': 'lastUpdatedTimeString' }, undefined, timestampIso),
          xmlNode('b', { 'xs.n': 'autoRefreshIsAvailable' }, undefined, 'true'),
          xmlNode('CreationMethod', { 'xs.n': 'creationMethod', v: 'AFTER_KEY_ADDED' }),
          xmlNode('f', { 'xs.n': 'baseAngle' }, undefined, String(rd.baseAngle)),
          xmlNode('f', { 'xs.n': 'globalAngle' }, undefined, String(defaultPivot.angle)),
          xmlNode('f', { 'xs.n': 'globalScale' }, undefined, String(defaultPivot.scale)),
          xmlNode('f', { 'xs.n': 'circleRadiusTimesScale' }, undefined, String(20 * defaultPivot.scale)),
          xmlNode('f', { 'xs.n': 'handleLength' }, undefined, String(hLen)),
          xmlNode('b', { 'xs.n': 'isReflectX' }, undefined, String(rd.flipX)),
          xmlNode('b', { 'xs.n': 'isReflectY' }, undefined, String(rd.flipY)),
        ]),
        pool.ref('float-array', 'positions', posRefId),
        xmlNode('s', { 'xs.n': 'lastUpdatedTimeString' }, undefined, timestampIso),
        xmlNode('b', { 'xs.n': 'autoRefreshIsAvailable' }, undefined, 'true'),
        xmlNode('CreationMethod', { 'xs.n': 'creationMethod', v: 'AFTER_KEY_ADDED' }),
        xmlNode('f', { 'xs.n': 'baseAngle' }, undefined, String(rd.baseAngle)),
        xmlNode('f', { 'xs.n': 'globalAngle' }, undefined, String(defaultPivot.angle)),
        xmlNode('f', { 'xs.n': 'globalScale' }, undefined, String(defaultPivot.scale)),
        xmlNode('f', { 'xs.n': 'circleRadiusTimesScale' }, undefined, String(20 * defaultPivot.scale)),
        xmlNode('f', { 'xs.n': 'handleLength' }, undefined, String(hLen)),
        xmlNode('b', { 'xs.n': 'isReflectX' }, undefined, String(rd.flipX)),
        xmlNode('b', { 'xs.n': 'isReflectY' }, undefined, String(rd.flipY)),
      ]),
    ]),
  ];
}
