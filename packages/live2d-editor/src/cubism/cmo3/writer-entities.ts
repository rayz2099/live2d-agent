/**
 * CMO3 写入侧 ArtMesh 与 Glue 节点装配器。
 *
 * 从 cmo3-writer.ts 拆分以控制单文件长度（<= 1000 行）：
 * 封装 GEditableMesh2 拓扑边表、CTextureInputExtension 纹理输入链、ArtMesh 关键形/BlendShape 与 Glue 绑定。
 */

import type {
  Channel,
  ChannelValue,
  Glue,
  Live2dProject,
  MeshOffsets,
  MeshShape,
  Rgb,
} from '../../core/model';
import {
  NUMBER_ARRAY_SPARSE_OPS,
  blendMeshOffsets,
  bundleKeyforms,
  channelColor,
  channelScalar,
} from './keyform-bundle';
import { alphaBlendToToken, colorBlendToToken } from './pi-tables';
import { buildDeformPathExtensions } from './deform-paths';
import { mintImageIcon } from './filter-web';
import type { Affine2D } from './png-crop';
import type { BuiltTextureWeb, SharedPool } from './texture-chain';
import type { Cmo3Loss } from './types';
import {
  buildMorphSet,
  buildTriangleEdges,
  clamp01,
  clampDrawOrder,
  makeAffine,
  makeCArrayList,
  makeControllableSuper,
  makeEmptyMorphSet,
  makeFloatColor,
  makeFormSuper,
  makeGridSource,
  makeVector2,
} from './writer-helpers';
import { formatNumberArray, xmlNode, type Cmo3XmlNode } from './xml-codec';

const SHORT_MAX = 32767;

export interface EmitMeshContext {
  pool: SharedPool;
  project: Live2dProject;
  pageCount: number;
  extBlend: boolean;
  texWeb: BuiltTextureWeb;
  meshRefById: ReadonlyMap<string, string>;
  meshNodeById: ReadonlyMap<string, Cmo3XmlNode>;
  meshGuidRefById: ReadonlyMap<string, string>;
  deformerGuidRefById: ReadonlyMap<string, string>;
  partGuidRefById: ReadonlyMap<string, string>;
  meshParentPartById: ReadonlyMap<string, string>;
  paramGuidRefById: ReadonlyMap<string, string>;
  rootDeformerGuidRefId: string;
  rootPartGuidRefId: string;
  canvasCoordRefId: string;
  localCoordRefId: string;
  basicCoordRefId: string;
  canvasPosByMeshId: ReadonlyMap<string, readonly number[]>;
  meshPageFitById: ReadonlyMap<string, Affine2D>;
  losses: Cmo3Loss[];
}

/** 填充所有 CArtMeshSource 节点并返回 CDrawableSourceSet 引用列表。 */
export function emitArtMeshSources(ctx: EmitMeshContext): Cmo3XmlNode[] {
  const {
    pool, project, pageCount, extBlend, texWeb,
    meshRefById, meshNodeById, meshGuidRefById,
    deformerGuidRefById, partGuidRefById, meshParentPartById, paramGuidRefById,
    rootDeformerGuidRefId, rootPartGuidRefId, canvasCoordRefId, localCoordRefId, basicCoordRefId,
    canvasPosByMeshId, meshPageFitById,
    losses,
  } = ctx;
  const pageCountLen = pageCount;
  const rootDeformerGuid = { refId: rootDeformerGuidRefId };
  const rootPartGuid = { refId: rootPartGuidRefId };
  const pages = { length: pageCountLen };
  const drawableListRefs: Cmo3XmlNode[] = [];
  for (const m of project.meshes) {
    const ownerRefId = meshRefById.get(m.id)!;
    const ownerNode = meshNodeById.get(m.id)!;
    const basePos = m.geometry?.positions ?? [];
    // 官方 Cubism 5.3 约定：CArtMeshSource.positions 与 GEditableMesh2.point 始终保存画布像素坐标，
    // 而各 CArtMeshForm.positions 在有父变形器时保持父级局部坐标（coordType=DeformerLocal）。
    const canvasPos = canvasPosByMeshId.get(m.id) ?? basePos;
    const baseUvs = m.geometry?.uvs ?? [];
    const indices = m.geometry?.indices ?? [];
    const vCount = Math.floor(basePos.length / 2);
    const pageFit = meshPageFitById.get(m.id);
    const atlasAffineAttrs = pageFit
      ? {
          'xs.n': 'inputImageLocalToCanvasTransform',
          m00: String(pageFit.m00),
          m01: String(pageFit.m01),
          m02: String(pageFit.m02),
          m10: String(pageFit.m10),
          m11: String(pageFit.m11),
          m12: String(pageFit.m12),
        }
      : { 'xs.n': 'inputImageLocalToCanvasTransform', m00: '1.0', m01: '0.0', m02: '0.0', m10: '0.0', m11: '1.0', m12: '0.0' };
    const parentDeformerGuidRef = m.parent ? (deformerGuidRefById.get(m.parent) ?? rootDeformerGuid.refId) : rootDeformerGuid.refId;
    const ownerPartId = meshParentPartById.get(m.id);
    const parentPartGuidRef = ownerPartId ? (partGuidRefById.get(ownerPartId) ?? rootPartGuid.refId) : rootPartGuid.refId;
    const coordRef = m.parent ? localCoordRefId : canvasCoordRefId;

    const zeroDeltas = new Array<number>(basePos.length).fill(0);
    const statics: Partial<Record<Channel, ChannelValue>> = {
      DRAW_ORDER: { kind: 'scalar', value: m.drawOrder },
      OPACITY: { kind: 'scalar', value: m.opacity },
      MULTIPLY_COLOR: { kind: 'color', color: m.multiply },
      SCREEN_COLOR: { kind: 'color', color: m.screen },
    };
    const defaultParamValues: Record<string, number> = {};
    for (const p of project.parameters) defaultParamValues[p.id] = p.default;
    const unwrappedOffsets = m.offsets
      ? {
          axes: m.offsets.axes,
          cells: m.offsets.cells.map((c) => ({ coordinate: c.coordinate, form: c.form.deltas })),
        }
      : null;
    const bundle = bundleKeyforms<number[]>(
      unwrappedOffsets,
      (weighted) => blendMeshOffsets(weighted.map((w) => ({ form: { deltas: w.form }, weight: w.weight }))).deltas,
      m.channels,
      statics,
      zeroDeltas,
      NUMBER_ARRAY_SPARSE_OPS,
      defaultParamValues,
    );

    const emitMeshForm = (
      deltas: readonly number[],
      drawOrder: number,
      opacity: number,
      multiply: Rgb,
      screen: Rgb,
      fGuidRef: string,
    ): Cmo3XmlNode => {
      const absPos = new Array<number>(basePos.length);
      for (let i = 0; i < basePos.length; i++) {
        absPos[i] = basePos[i]! + (deltas[i] ?? 0);
      }
      return xmlNode('CArtMeshForm', undefined, [
        xmlNode('ACDrawableForm', { 'xs.n': 'super' }, [
          makeFormSuper(pool, fGuidRef, 'CArtMeshSource', ownerRefId),
          xmlNode('i', { 'xs.n': 'drawOrder' }, undefined, String(clampDrawOrder(drawOrder))),
          xmlNode('f', { 'xs.n': 'opacity' }, undefined, String(clamp01(opacity))),
          makeFloatColor('multiplyColor', multiply),
          makeFloatColor('screenColor', screen),
          pool.ref('CoordType', 'coordType', coordRef),
        ]),
        xmlNode('float-array', { 'xs.n': 'positions', count: String(absPos.length) }, undefined, formatNumberArray(absPos)),
      ]);
    };

    const gridForms: Cmo3XmlNode[] = [];
    const morphForms: Cmo3XmlNode[] = [];
    const cellRefs: Array<{ coordinate: readonly number[]; formGuidRefId: string }> = [];
    for (const cell of bundle.cells) {
      const fGuid = pool.mintGuid('CFormGuid');
      gridForms.push(
        emitMeshForm(
          cell.geometry ?? zeroDeltas,
          channelScalar(cell.channels.DRAW_ORDER, m.drawOrder),
          channelScalar(cell.channels.OPACITY, m.opacity),
          channelColor(cell.channels.MULTIPLY_COLOR, m.multiply),
          channelColor(cell.channels.SCREEN_COLOR, m.screen),
          fGuid.refId,
        ),
      );
      cellRefs.push({ coordinate: cell.coordinate, formGuidRefId: fGuid.refId });
    }
    const gridNode = makeGridSource(pool, bundle.axes, cellRefs, paramGuidRefById, losses, m.id);
    const morphNode = buildMorphSet<MeshShape>(
      pool,
      'CArtMeshSource',
      ownerRefId,
      m.id,
      m.shapes,
      paramGuidRefById,
      (shape, fGuidRef) => emitMeshForm(shape.deltas, shape.drawOrder, shape.opacity, shape.multiply, shape.screen, fGuidRef),
      morphForms,
      losses,
    );

    const texExtNode = xmlNode('CTextureInputExtension', undefined, []);
    const texExtRefId = pool.hoist(texExtNode);
    const pageIdx = m.page >= 0 && m.page < pages.length ? m.page : 0;
    const atlasGuidRef = texWeb.pageAtlasGuidRefIds[pageIdx];
    const texInputs: Cmo3XmlNode[] = [];
    let modelImageInputRefId: string | null = null;
    let atlasInputRefId: string | null = null;

    if (m.tile) {
      const miGuidRef = texWeb.tileModelImageGuidRefIds.get(m.tile);
      if (miGuidRef) {
        const miInputNode = xmlNode('CTextureInput_ModelImage', undefined, [
          xmlNode('ACTextureInput', { 'xs.n': 'super' }, [
            makeAffine('optionalTransformOnCanvas'),
            pool.ref('CTextureInputExtension', '_owner', texExtRefId),
          ]),
          pool.ref('CModelImageGuid', '_modelImageGuid', miGuidRef),
        ]);
        modelImageInputRefId = pool.hoist(miInputNode);
        texInputs.push(pool.ref('CTextureInput_ModelImage', null, modelImageInputRefId));
      }
    }
    if (atlasGuidRef) {
      const atlasInputNode = xmlNode('CTextureInput_TextureAtlasRegion', undefined, [
        xmlNode('ACTextureInput', { 'xs.n': 'super' }, [
          makeAffine('optionalTransformOnCanvas'),
          pool.ref('CTextureInputExtension', '_owner', texExtRefId),
        ]),
        pool.ref('CTextureAtlasGuid', 'textureAtlasGuid', atlasGuidRef),
        xmlNode('CAffine', atlasAffineAttrs),
      ]);
      atlasInputRefId = pool.hoist(atlasInputNode);
      texInputs.push(pool.ref('CTextureInput_TextureAtlasRegion', null, atlasInputRefId));
    }

    const activeInputRef =
      project.authoring.rendersFromSourceLayers && modelImageInputRefId
        ? pool.ref('CTextureInput_ModelImage', 'currentTextureInputData', modelImageInputRefId)
        : atlasInputRefId
          ? pool.ref('CTextureInput_TextureAtlasRegion', 'currentTextureInputData', atlasInputRefId)
          : modelImageInputRefId
            ? pool.ref('CTextureInput_ModelImage', 'currentTextureInputData', modelImageInputRefId)
            : xmlNode('null', { 'xs.n': 'currentTextureInputData' });

    texExtNode.children.push(
      xmlNode('ACExtension', { 'xs.n': 'super' }, [
        pool.ref('CExtensionGuid', 'guid', pool.mintGuid('CExtensionGuid', `tex_${m.id}`).refId),
        pool.ref('CArtMeshSource', '_owner', ownerRefId),
      ]),
      makeCArrayList('_textureInputs', texInputs),
      activeInputRef,
    );

    const editableChildren: Cmo3XmlNode[] = [
      xmlNode('float-array', { 'xs.n': 'point', count: String(canvasPos.length) }, undefined, formatNumberArray(canvasPos)),
      xmlNode('byte-array', { 'xs.n': 'pointPriority', count: String(vCount) }, undefined, formatNumberArray(new Array<number>(vCount).fill(10))),
    ];
    if (vCount <= SHORT_MAX) {
      const edges = buildTriangleEdges(indices);
      const edgeCount = Math.floor(edges.length / 2);
      editableChildren.push(
        xmlNode('short-array', { 'xs.n': 'edge', count: String(edges.length) }, undefined, formatNumberArray(edges)),
        xmlNode('byte-array', { 'xs.n': 'edgePriority', count: String(edgeCount) }, undefined, formatNumberArray(new Array<number>(edgeCount).fill(30))),
      );
    } else {
      losses.push({
        code: 'MESH_EDGE_TABLE_OVERFLOW',
        targetId: m.id,
        message: `网格 ${m.id} 顶点数 ${vCount} 超过 short 边表上限 ${SHORT_MAX}`,
      });
    }
    const uids: number[] = [];
    for (let u = 0; u < vCount; u++) uids.push(u);
    editableChildren.push(
      xmlNode('int-array', { 'xs.n': 'pointUid', count: String(vCount) }, undefined, formatNumberArray(uids)),
      pool.ref('GEditableMeshGuid', 'meshGuid', pool.mintGuid('GEditableMeshGuid', m.id).refId),
      pool.ref('CoordType', 'coordType', basicCoordRefId),
    );

    const editMeshExt = xmlNode('CEditableMeshExtension', undefined, [
      xmlNode('ACExtension', { 'xs.n': 'super' }, [
        pool.ref('CExtensionGuid', 'guid', pool.mintGuid('CExtensionGuid', `mesh_${m.id}`).refId),
        pool.ref('CArtMeshSource', '_owner', ownerRefId),
      ]),
      xmlNode('GEditableMesh2', { 'xs.n': 'editableMesh', nextPointUid: String(vCount), useDelaunayTriangulation: 'false' }, editableChildren),
      xmlNode('b', { 'xs.n': 'isLocked' }, undefined, 'false'),
    ]);

    const meshGenExt = xmlNode('CMeshGeneratorExtension', undefined, [
      xmlNode('ACExtension', { 'xs.n': 'super' }, [
        pool.ref('CExtensionGuid', 'guid', pool.mintGuid('CExtensionGuid', `gen_${m.id}`).refId),
        pool.ref('CArtMeshSource', '_owner', ownerRefId),
      ]),
      xmlNode('MeshGenerateSetting', { 'xs.n': 'meshGenerateSetting' }, [
        xmlNode('i', { 'xs.n': 'polygonOuterDensity' }, undefined, '100'),
        xmlNode('i', { 'xs.n': 'polygonInnerDensity' }, undefined, '100'),
        xmlNode('i', { 'xs.n': 'polygonMargin' }, undefined, '20'),
        xmlNode('i', { 'xs.n': 'polygonInnerMargin' }, undefined, '20'),
        xmlNode('i', { 'xs.n': 'polygonMinMargin' }, undefined, '5'),
        xmlNode('i', { 'xs.n': 'polygonMinBoundsPt' }, undefined, '5'),
        xmlNode('i', { 'xs.n': 'thresholdAlpha' }, undefined, '0'),
      ]),
    ]);

    const clipRefs: Cmo3XmlNode[] = [];
    for (const maskId of m.maskedBy) {
      const ref = meshGuidRefById.get(maskId);
      if (ref) clipRefs.push(pool.ref('CDrawableGuid', null, ref));
    }
    const pageTexRef = texWeb.pageTextureRefIds[pageIdx];

    const meshPaths = project.authoring.paths.filter((p) => p.mesh === m.id);
    let defaultFormRefId: string | null = null;
    let defaultFormPositions: number[] = basePos;
    if (meshPaths.length > 0 && gridForms.length > 0) {
      const defIdx = Math.floor(gridForms.length / 2);
      const defDeltas = bundle.cells[defIdx]?.geometry ?? zeroDeltas;
      defaultFormPositions = basePos.map((v, idx) => v + (defDeltas[idx] ?? 0));
      defaultFormRefId = pool.hoist(gridForms[defIdx]!);
      gridForms[defIdx] = pool.ref('CArtMeshForm', null, defaultFormRefId);
    }
    const pathExts = buildDeformPathExtensions(
      pool,
      m,
      meshPaths,
      ownerRefId,
      meshGuidRefById.get(m.id)!,
      defaultFormRefId,
      coordRef,
      defaultFormPositions,
      defaultFormPositions,
    );

    const icons = (m.tile ? texWeb.tileIconPaths.get(m.tile) : undefined)
      ?? texWeb.pageIconPaths[pageIdx]
      ?? { icon16: texWeb.modelIconPaths.icon16, icon32: texWeb.modelIconPaths.icon32 };
    const useModelImageMode = Boolean(project.authoring.rendersFromSourceLayers && modelImageInputRefId);

    const meshOwnFields: Cmo3XmlNode[] = [
      xmlNode('ACDrawableSource', { 'xs.n': 'super' }, [
        makeControllableSuper(
          m.name,
          m.visible,
          m.selectable,
          parentPartGuidRef,
          gridNode,
          morphNode,
          [pool.ref('CTextureInputExtension', null, texExtRefId), editMeshExt, meshGenExt, ...pathExts],
          pool,
        ),
        pool.ref('CDrawableId', 'id', pool.mintId('CDrawableId', m.id)),
        pool.ref('CDrawableGuid', 'guid', meshGuidRefById.get(m.id)!),
        pool.ref('CDeformerGuid', 'targetDeformerGuid', parentDeformerGuidRef),
        makeCArrayList('clipGuidList', clipRefs),
        xmlNode('b', { 'xs.n': 'invertClippingMask' }, undefined, String(m.invertMask)),
        mintImageIcon(pool, 'icon32', 32, icons.icon32),
        mintImageIcon(pool, 'icon16', 16, icons.icon16),
      ]),
      xmlNode('int-array', { 'xs.n': 'indices', count: String(indices.length) }, undefined, formatNumberArray(indices)),
      makeCArrayList('keyforms', [...gridForms, ...morphForms]),
      xmlNode('float-array', { 'xs.n': 'positions', count: String(canvasPos.length) }, undefined, formatNumberArray(canvasPos)),
      xmlNode('float-array', { 'xs.n': 'uvs', count: String(baseUvs.length) }, undefined, formatNumberArray(baseUvs)),
      pageTexRef ? pool.ref('GTexture2D', 'texture', pageTexRef) : xmlNode('null', { 'xs.n': 'texture' }),
      xmlNode('ColorComposition', { 'xs.n': 'colorComposition', v: colorBlendToToken(m.blend) }),
      xmlNode('b', { 'xs.n': 'culling' }, undefined, String(m.culling)),
      xmlNode('TextureState', { 'xs.n': 'textureState', v: useModelImageMode ? 'MODEL_IMAGE' : 'TEXTURE_ATLAS' }),
      xmlNode('s', { 'xs.n': 'userData' }, undefined, m.userData),
    ];
    if (extBlend) {
      meshOwnFields.push(xmlNode('AlphaComposition', { 'xs.n': 'alphaComposition', v: alphaBlendToToken(m.alphaBlend) }));
    }
    ownerNode.children.push(...meshOwnFields);
    drawableListRefs.push(pool.ref('CArtMeshSource', null, ownerRefId));
  }
  return drawableListRefs;
}

export interface EmitGlueContext {
  pool: SharedPool;
  project: Live2dProject;
  meshGuidRefById: ReadonlyMap<string, string>;
  meshParentPartById: ReadonlyMap<string, string>;
  partGuidRefById: ReadonlyMap<string, string>;
  paramGuidRefById: ReadonlyMap<string, string>;
  rootDeformerGuidRefId: string;
  rootPartGuidRefId: string;
  losses: Cmo3Loss[];
}

/** 填充所有 CGlueSource 节点，同时返回待挂回部件 `_childGuids` 的 Glue GUID 映射。 */
export function emitGlueSources(ctx: EmitGlueContext): {
  affecterListRefs: Cmo3XmlNode[];
  gluesByPart: Map<string | null, Cmo3XmlNode[]>;
} {
  const {
    pool, project,
    meshGuidRefById, meshParentPartById, partGuidRefById, paramGuidRefById,
    rootDeformerGuidRefId, rootPartGuidRefId, losses,
  } = ctx;
  const rootDeformerGuid = { refId: rootDeformerGuidRefId };
  const rootPartGuid = { refId: rootPartGuidRefId };
  const affecterListRefs: Cmo3XmlNode[] = [];
  const gluesByPart = new Map<string | null, Cmo3XmlNode[]>();
  for (let gIdx = 0; gIdx < project.glues.length; gIdx++) {
    const glue: Glue = project.glues[gIdx]!;
    const meshAGuidRef = meshGuidRefById.get(glue.meshA);
    const meshBGuidRef = meshGuidRefById.get(glue.meshB);
    if (!meshAGuidRef || !meshBGuidRef) {
      losses.push({
        code: 'MISSING_GLUE_MESH',
        targetId: glue.id ?? undefined,
        message: `Glue ${glue.id ?? gIdx} 引用了不存在的网格 ${glue.meshA} / ${glue.meshB}`,
      });
      continue;
    }
    const glueId = glue.id ?? `Glue_${glue.meshA}_${glue.meshB}_${gIdx}`;
    const glueGuid = pool.mintGuid('CAffecterGuid', glueId);
    const glueNode = xmlNode('CGlueSource', undefined, []);
    const glueRefId = pool.hoist(glueNode);
    const ownerPartId = meshParentPartById.get(glue.meshA) ?? null;
    const ownerPartGuidRef = ownerPartId ? (partGuidRefById.get(ownerPartId) ?? rootPartGuid.refId) : rootPartGuid.refId;

    const bundle = bundleKeyforms<null>(
      null,
      () => null,
      glue.channels,
      { GLUE_INTENSITY: { kind: 'scalar', value: glue.intensity } },
      null,
    );
    const glueForms: Cmo3XmlNode[] = [];
    const cellRefs: Array<{ coordinate: readonly number[]; formGuidRefId: string }> = [];
    for (const cell of bundle.cells) {
      const fGuid = pool.mintGuid('CFormGuid');
      const intensity = channelScalar(cell.channels.GLUE_INTENSITY, glue.intensity);
      glueForms.push(
        xmlNode('CGlueForm', undefined, [
          xmlNode('ACAffecterForm', { 'xs.n': 'super' }, [
            makeFormSuper(pool, fGuid.refId, 'CGlueSource', glueRefId),
          ]),
          xmlNode('f', { 'xs.n': 'intensity' }, undefined, String(intensity)),
        ]),
      );
      cellRefs.push({ coordinate: cell.coordinate, formGuidRefId: fGuid.refId });
    }
    const gridNode = makeGridSource(pool, bundle.axes, cellRefs, paramGuidRefById, losses, glueId);

    const weights: number[] = [];
    const uids: number[] = [];
    for (const pair of glue.pairs) {
      weights.push(pair.weightA, pair.weightB);
      uids.push(pair.a, pair.b);
    }

    glueNode.children.push(
      xmlNode('ACAffecterSource', { 'xs.n': 'super' }, [
        makeControllableSuper(glueId, true, true, ownerPartGuidRef, gridNode, makeEmptyMorphSet(), [], pool),
        pool.ref('CAffecterGuid', 'guid', glueGuid.refId),
        pool.ref('CAffecterId', 'id', pool.mintId('CAffecterId', glueId)),
        pool.ref('CDeformerGuid', 'targetDeformerGuid', rootDeformerGuid.refId),
        xmlNode('i', { 'xs.n': 'editVersion' }, undefined, '0'),
      ]),
      xmlNode('float-array', { 'xs.n': 'weights', count: String(weights.length) }, undefined, formatNumberArray(weights)),
      makeCArrayList('keyforms', glueForms),
      pool.ref('CDrawableGuid', 'targetArtMeshA_guid', meshAGuidRef),
      pool.ref('CDrawableGuid', 'targetArtMeshB_guid', meshBGuidRef),
      xmlNode('long-array', { 'xs.n': 'bindVertexUids', count: String(uids.length) }, undefined, formatNumberArray(uids)),
      makeVector2('tabPosOnCanvas', -100, 100 * (gIdx + 1)),
    );
    affecterListRefs.push(pool.ref('CGlueSource', null, glueRefId));
    const bucket = gluesByPart.get(ownerPartId) ?? [];
    bucket.push(pool.ref('CAffecterGuid', null, glueGuid.refId));
    gluesByPart.set(ownerPartId, bucket);
  }
  return { affecterListRefs, gluesByPart };
}
