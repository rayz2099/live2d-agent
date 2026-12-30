/**
 * Live2D Cubism `.cmo3` 工程写入器（纯 TypeScript，脱离 psd2live/JVM）。
 *
 * 将 Live2dProject 与图集 PNG 页编码为符合 Cubism 5.3（或 5.0）schema 的 CAFF 归档对象：
 * - 生成完整 CModelSource、参数与分组树、部件树、Warp/Rotation 变形器、ArtMesh、Glue 与物理；
 * - 共享对象（Guid/Id/Binding/CoordType/GTexture2D/CTextureAtlas 等）自动提升至 `<shared>` 池；
 * - 返回 `partGuids`（user partId -> CPartGuid.uuid）供 `.can3` 关联部件动画轨道。
 */

import { evaluateProject } from '../../core/eval';
import { expandCompositeMasks } from '../../core/evalState';
import {
  RGB_BLACK,
  RGB_WHITE,
  type Channel,
  type ChannelValue,
  type ChildRef,
  type LatticePoints,
  type LatticeShape,
  type Live2dProject,
  type ParameterNode,
  type Part,
  type PartShape,
  type Pivot,
  type PivotShape,
  type Rgb,
  type RotationDeformer,
  type WarpDeformer,
} from '../../core/model';
import {
  CAFF_COLOR_TYPE_ARGB,
  CAFF_COLOR_TYPE_NONE,
  CAFF_IMAGE_TYPE_NONE,
  CAFF_IMAGE_TYPE_PNG,
  type CaffArchive,
  type CaffEntry,
} from '../caff/types';
import {
  buildRotationDeformerExtensions,
  buildWarpDeformerExtensions,
  mintImageIcon,
} from './filter-web';
import {
  NUMBER_ARRAY_SPARSE_OPS,
  PIVOT_SPARSE_OPS,
  blendLatticePoints,
  blendPivot,
  bundleKeyforms,
  channelColor,
  channelFlag,
  channelScalar,
} from './keyform-bundle';
import {
  ROOT_DEFORMER_SENTINEL_UUID,
  ROOT_PARAMETER_GROUP_ID,
  ROOT_PARAMETER_GROUP_UUID,
  ROOT_PART_ID,
  alphaBlendToToken,
  buildCmo3Prologue,
  colorBlendToToken,
  fileFormatVersionForRuntime,
  supportsExtendedBlend,
  supportsV54Classes,
  targetVersionNoForRuntime,
} from './pi-tables';
import { fitAtlasPageToCanvasTransform, type Affine2D } from './png-crop';
import { SharedPool, buildTextureWeb } from './texture-chain';
import type { Cmo3Loss, Cmo3PageInput, Cmo3WriteOptions, Cmo3WriteResult } from './types';
import {
  buildMorphSet,
  buildPhysicsSet,
  clamp01,
  clampDrawOrder,
  makeArrayList,
  makeCArrayList,
  makeControllableSuper,
  makeEmptyMorphSet,
  makeFloatColor,
  makeFormSuper,
  makeGridSource,
  makeLabelColor,
} from './writer-helpers';
import { emitArtMeshSources, emitGlueSources } from './writer-entities';
import { formatNumberArray, serializeCmo3Xml, xmlNode, type Cmo3XmlNode } from './xml-codec';

const DEFAULT_OBFUSCATE_KEY = 0x1a4a30dd;

/** 将 Live2dProject + 图集 PNG 页编码为可写盘的 CAFF 归档对象。 */
export function buildCmo3Archive(
  project: Live2dProject,
  pages: readonly Cmo3PageInput[],
  opts?: Cmo3WriteOptions,
): Cmo3WriteResult {
  const losses: Cmo3Loss[] = [];
  const fileFormatVersion = opts?.fileFormatVersion ?? fileFormatVersionForRuntime(project.authoring.runtime);
  const extBlend = supportsExtendedBlend(fileFormatVersion);
  const targetVersionNo = targetVersionNoForRuntime(project.authoring.runtime);
  const pool = new SharedPool();

  // 固定坐标空间标签（整个文档复用同一份 CoordType 共享实例）。
  const canvasCoordRefId = pool.hoist(xmlNode('CoordType', undefined, [xmlNode('s', { 'xs.n': 'coordName' }, undefined, 'Canvas')]));
  const localCoordRefId = pool.hoist(xmlNode('CoordType', undefined, [xmlNode('s', { 'xs.n': 'coordName' }, undefined, 'DeformerLocal')]));
  const basicCoordRefId = pool.hoist(xmlNode('CoordType', undefined, [xmlNode('s', { 'xs.n': 'coordName' }, undefined, 'Basic Coord')]));
  const rootDeformerGuid = pool.mintGuid('CDeformerGuid', 'ROOT', ROOT_DEFORMER_SENTINEL_UUID);
  const rootParamGroupGuid = pool.mintGuid('CParameterGroupGuid', 'Root Parameter Group', ROOT_PARAMETER_GROUP_UUID);

  // 1) 参数与联动对（combined=true 标记在水平参数上，垂直参数紧随其后）。
  const paramGuidRefById = new Map<string, string>();
  const combinedHorizIds = new Set<string>();
  const partnerOfHoriz = new Map<string, string>();
  const consumedVertIds = new Set<string>();
  for (const link of project.parameterLinks) {
    if (!partnerOfHoriz.has(link.horizontal) && !consumedVertIds.has(link.vertical)) {
      combinedHorizIds.add(link.horizontal);
      partnerOfHoriz.set(link.horizontal, link.vertical);
      consumedVertIds.add(link.vertical);
    }
  }
  const paramById = new Map(project.parameters.map((p) => [p.id, p]));
  const orderedParams: typeof project.parameters = [];
  const emittedParams = new Set<string>();
  for (const p of project.parameters) {
    if (emittedParams.has(p.id) || consumedVertIds.has(p.id)) continue;
    orderedParams.push(p);
    emittedParams.add(p.id);
    const vertId = partnerOfHoriz.get(p.id);
    if (vertId) {
      const vp = paramById.get(vertId);
      if (vp && !emittedParams.has(vp.id)) {
        orderedParams.push(vp);
        emittedParams.add(vp.id);
      }
    }
  }

  // 预分配参数分组 GUID（按稳定 node.id 避免同名文件夹冲突），并建立参数 -> 直接父组 GUID 映射。
  const paramGroupGuidRefById = new Map<string, string>();
  const paramParentGroupGuidRefById = new Map<string, string>();
  const collectParamParents = (nodes: readonly ParameterNode[], parentGuidRef: string): void => {
    for (const node of nodes) {
      if (node.kind === 'param') {
        paramParentGroupGuidRefById.set(node.id, parentGuidRef);
      } else {
        const gGuid = pool.mintGuid('CParameterGroupGuid', node.id);
        paramGroupGuidRefById.set(node.id, gGuid.refId);
        collectParamParents(node.children, gGuid.refId);
      }
    }
  };
  collectParamParents(project.parameterTree, rootParamGroupGuid.refId);

  const paramSourceNodes: Cmo3XmlNode[] = [];
  for (const p of orderedParams) {
    if (p.keys !== null && p.keys.length > 0) {
      losses.push({
        code: 'PARAM_DISCRETE_KEYS_DROPPED',
        targetId: p.id,
        message: `参数 ${p.id} 的离散吸附键值在 .cmo3 中无原生字段`,
      });
    }
    const guid = pool.mintGuid('CParameterGuid', p.id);
    const idRef = pool.mintId('CParameterId', p.id);
    paramGuidRefById.set(p.id, guid.refId);
    const parentGroupGuidRef = paramParentGroupGuidRefById.get(p.id) ?? rootParamGroupGuid.refId;
    paramSourceNodes.push(
      xmlNode('CParameterSource', undefined, [
        xmlNode('i', { 'xs.n': 'decimalPlaces' }, undefined, '3'),
        pool.ref('CParameterGuid', 'guid', guid.refId),
        xmlNode('f', { 'xs.n': 'snapEpsilon' }, undefined, '0.001'),
        xmlNode('f', { 'xs.n': 'minValue' }, undefined, String(p.min)),
        xmlNode('f', { 'xs.n': 'maxValue' }, undefined, String(p.max)),
        xmlNode('f', { 'xs.n': 'defaultValue' }, undefined, String(p.default)),
        xmlNode('b', { 'xs.n': 'isRepeat' }, undefined, String(p.repeat)),
        pool.ref('CParameterId', 'id', idRef),
        xmlNode('Type', { 'xs.n': 'paramType', v: p.blend ? 'MORPH_TARGET' : 'NORMAL' }),
        xmlNode('s', { 'xs.n': 'name' }, undefined, p.name),
        xmlNode('s', { 'xs.n': 'description' }),
        xmlNode('b', { 'xs.n': 'combined' }, undefined, String(combinedHorizIds.has(p.id))),
        pool.ref('CParameterGroupGuid', 'parentGroupGuid', parentGroupGuidRef),
      ]),
    );
  }

  // 2) 参数分组树。
  const groupRefs: Cmo3XmlNode[] = [];
  const buildParamChildren = (nodes: readonly ParameterNode[], parentGuidRef: string): Cmo3XmlNode[] => {
    const out: Cmo3XmlNode[] = [];
    for (const node of nodes) {
      if (node.kind === 'param') {
        const gRef = paramGuidRefById.get(node.id);
        if (gRef) out.push(pool.ref('CParameterGuid', null, gRef));
        continue;
      }
      const groupGuidRefId = paramGroupGuidRefById.get(node.id) ?? pool.mintGuid('CParameterGroupGuid', node.id).refId;
      const groupIdRef = pool.mintId('CParameterGroupId', node.id);
      const childrenRefs = buildParamChildren(node.children, groupGuidRefId);
      const groupNode = xmlNode('CParameterGroup', undefined, [
        xmlNode('s', { 'xs.n': 'name' }, undefined, node.name),
        xmlNode('s', { 'xs.n': 'description' }),
        xmlNode('b', { 'xs.n': 'folderIsOpened' }, undefined, String(node.open)),
        pool.ref('CParameterGroupGuid', 'guid', groupGuidRefId),
        pool.ref('CParameterGroupGuid', 'parentGroupGuid', parentGuidRef),
        makeCArrayList('_childGuids', childrenRefs),
        pool.ref('CParameterGroupId', 'id', groupIdRef),
        makeLabelColor(node.label),
      ]);
      const groupRefId = pool.hoist(groupNode);
      groupRefs.push(pool.ref('CParameterGroup', null, groupRefId));
      out.push(pool.ref('CParameterGroupGuid', null, groupGuidRefId));
    }
    return out;
  };

  const rootGroupChildren = project.parameterTree.length > 0
    ? buildParamChildren(project.parameterTree, rootParamGroupGuid.refId)
    : orderedParams.map((p) => pool.ref('CParameterGuid', null, paramGuidRefById.get(p.id)!));

  const rootGroupNode = xmlNode('CParameterGroup', undefined, [
    xmlNode('s', { 'xs.n': 'name' }, undefined, 'Root Parameter Group'),
    xmlNode('s', { 'xs.n': 'description' }),
    xmlNode('b', { 'xs.n': 'folderIsOpened' }, undefined, 'false'),
    pool.ref('CParameterGroupGuid', 'guid', rootParamGroupGuid.refId),
    xmlNode('null', { 'xs.n': 'parentGroupGuid' }),
    makeCArrayList('_childGuids', rootGroupChildren),
    pool.ref('CParameterGroupId', 'id', pool.mintId('CParameterGroupId', ROOT_PARAMETER_GROUP_ID)),
    xmlNode('CLabelColor', { 'xs.n': 'labelColor', customizedColorInt: '-1' }, [
      xmlNode('CLabelColorType', { 'xs.n': 'labelType', v: 'UNDEFINED' }),
    ]),
  ]);
  const rootGroupRefId = pool.hoist(rootGroupNode);
  groupRefs.unshift(pool.ref('CParameterGroup', null, rootGroupRefId));

  // 3) 预分配 Part / Deformer / Mesh / Glue 的 GUID 与共享定义占位，解决交叉引用顺序。
  const partGuids: Record<string, string> = {};
  const partGuidRefById = new Map<string, string>();
  const partNodeById = new Map<string, Cmo3XmlNode>();
  const partRefById = new Map<string, string>();
  const meshParentPartById = new Map<string, string>();
  for (const part of project.parts) {
    const g = pool.mintGuid('CPartGuid', part.id);
    partGuids[part.id] = g.uuid;
    partGuidRefById.set(part.id, g.refId);
    const pNode = xmlNode('CPartSource', undefined, []);
    partNodeById.set(part.id, pNode);
    partRefById.set(part.id, pool.hoist(pNode));
    for (const ch of part.children) {
      if (ch.kind === 'mesh') meshParentPartById.set(ch.id, part.id);
    }
  }
  const rootPartGuid = pool.mintGuid('CPartGuid', ROOT_PART_ID);
  const rootPartNode = xmlNode('CPartSource', undefined, []);
  const rootPartRefId = pool.hoist(rootPartNode);

  const deformerGuidRefById = new Map<string, string>();
  const deformerNodeById = new Map<string, Cmo3XmlNode>();
  const deformerRefById = new Map<string, string>();
  const deformerTagById = new Map<string, string>();
  for (const d of project.deformers) {
    const g = pool.mintGuid('CDeformerGuid', d.id);
    deformerGuidRefById.set(d.id, g.refId);
    const tag = d.kind === 'warp' ? 'CWarpDeformerSource' : 'CRotationDeformerSource';
    deformerTagById.set(d.id, tag);
    const node = xmlNode(tag, undefined, []);
    deformerNodeById.set(d.id, node);
    deformerRefById.set(d.id, pool.hoist(node));
  }

  const meshGuidRefById = new Map<string, string>();
  const meshNodeById = new Map<string, Cmo3XmlNode>();
  const meshRefById = new Map<string, string>();
  const meshUidById = new Map<string, number>();
  for (const m of project.meshes) {
    const g = pool.mintGuid('CDrawableGuid', m.id);
    meshGuidRefById.set(m.id, g.refId);
    const node = xmlNode('CArtMeshSource', undefined, []);
    meshNodeById.set(m.id, node);
    meshRefById.set(m.id, pool.hoist(node));
    const vCount = m.geometry ? Math.floor(m.geometry.positions.length / 2) : 0;
    meshUidById.set(m.id, vCount);
  }

  // 4) 预求值默认姿态的世界画布坐标与图集->画布仿射矩阵（供 CArtMeshSource / GEditableMesh2 / 纹理链复用）。
  const defaultWorldScene = evaluateProject(project, {}, { skipGlues: true, bypassCache: true });
  const canvasPosByMeshId = new Map<string, readonly number[]>();
  const meshPageFitById = new Map<string, Affine2D>();
  for (const m of project.meshes) {
    const basePos = m.geometry?.positions ?? [];
    const baseUvs = m.geometry?.uvs ?? [];
    const worldPos = m.parent !== null ? (defaultWorldScene.meshes[m.id]?.positions ?? basePos) : basePos;
    canvasPosByMeshId.set(m.id, worldPos);
    const pIdx = m.page >= 0 && m.page < pages.length ? m.page : 0;
    const page = pages[pIdx];
    if (page && baseUvs.length >= 2 && worldPos.length >= 2) {
      meshPageFitById.set(m.id, fitAtlasPageToCanvasTransform(baseUvs, worldPos, page.width, page.height));
    }
  }
  const defaultParamValues: Record<string, number> = {};
  for (const p of project.parameters) defaultParamValues[p.id] = p.default;
  const nowIso = new Date().toISOString();

  // 5) 纹理与图层图像链。
  const texWeb = buildTextureWeb(
    pool,
    project.textures,
    project.authoring.sources,
    project.authoring.rendersFromSourceLayers,
    project.canvas.width,
    project.canvas.height,
    pages,
    fileFormatVersion,
    project.meshes,
    meshPageFitById,
    opts,
  );

  // 5) 填充 Warp / Rotation 变形器。
  const deformerListRefs: Cmo3XmlNode[] = [];
  for (const d of project.deformers) {
    const ownerRefId = deformerRefById.get(d.id)!;
    const ownerTag = deformerTagById.get(d.id)!;
    const ownerNode = deformerNodeById.get(d.id)!;
    const parentDeformerGuidRef = d.parent ? (deformerGuidRefById.get(d.parent) ?? rootDeformerGuid.refId) : rootDeformerGuid.refId;
    const parentPartGuidRef = d.part ? (partGuidRefById.get(d.part) ?? rootPartGuid.refId) : rootPartGuid.refId;
    const coordRef = d.parent ? localCoordRefId : canvasCoordRefId;
    const gridForms: Cmo3XmlNode[] = [];
    const morphForms: Cmo3XmlNode[] = [];
    const cellRefs: Array<{ coordinate: readonly number[]; formGuidRefId: string }> = [];

    let gridNode: Cmo3XmlNode;
    let morphNode: Cmo3XmlNode;
    const ownChildren: Cmo3XmlNode[] = [];

    const gridNodeAndMorphExts: Cmo3XmlNode[] = [];
    if (d.kind === 'warp') {
      const wd: WarpDeformer = d;
      const defaultPts = new Array<number>((wd.rows + 1) * (wd.columns + 1) * 2).fill(0);
      const statics: Partial<Record<Channel, ChannelValue>> = {
        OPACITY: { kind: 'scalar', value: wd.opacity },
        MULTIPLY_COLOR: { kind: 'color', color: wd.multiply },
        SCREEN_COLOR: { kind: 'color', color: wd.screen },
      };
      const unwrappedLattice = wd.lattice
        ? {
            axes: wd.lattice.axes,
            cells: wd.lattice.cells.map((c) => ({ coordinate: c.coordinate, form: c.form.points })),
          }
        : null;
      const bundle = bundleKeyforms<number[]>(
        unwrappedLattice,
        (weighted) => blendLatticePoints(weighted.map((w) => ({ form: { points: w.form }, weight: w.weight }))).points,
        wd.channels,
        statics,
        defaultPts,
        NUMBER_ARRAY_SPARSE_OPS,
        defaultParamValues,
      );
      const emitWarpForm = (
        pts: readonly number[],
        opacity: number,
        multiply: Rgb,
        screen: Rgb,
        fGuidRef: string,
      ): Cmo3XmlNode =>
        xmlNode('CWarpDeformerForm', undefined, [
          xmlNode('ACDeformerForm', { 'xs.n': 'super' }, [
            makeFormSuper(pool, fGuidRef, ownerTag, ownerRefId),
            xmlNode('f', { 'xs.n': 'opacity' }, undefined, String(clamp01(opacity))),
            makeFloatColor('multiplyColor', multiply),
            makeFloatColor('screenColor', screen),
            pool.ref('CoordType', 'coordType', coordRef),
          ]),
          xmlNode('float-array', { 'xs.n': 'positions', count: String(pts.length) }, undefined, formatNumberArray(pts)),
        ]);

      for (const cell of bundle.cells) {
        const fGuid = pool.mintGuid('CFormGuid');
        gridForms.push(
          emitWarpForm(
            cell.geometry ?? defaultPts,
            channelScalar(cell.channels.OPACITY, wd.opacity),
            channelColor(cell.channels.MULTIPLY_COLOR, wd.multiply),
            channelColor(cell.channels.SCREEN_COLOR, wd.screen),
            fGuid.refId,
          ),
        );
        cellRefs.push({ coordinate: cell.coordinate, formGuidRefId: fGuid.refId });
      }
      gridNode = makeGridSource(pool, bundle.axes, cellRefs, paramGuidRefById, losses, wd.id);
      morphNode = buildMorphSet<LatticeShape>(
        pool,
        ownerTag,
        ownerRefId,
        wd.id,
        wd.shapes,
        paramGuidRefById,
        (shape, fGuidRef) => emitWarpForm(shape.points, shape.opacity, shape.multiply, shape.screen, fGuidRef),
        morphForms,
        losses,
      );
      const origPts = defaultWorldScene.deformers[wd.id]?.worldLattice ?? bundle.cells[0]?.geometry ?? defaultPts;
      gridNodeAndMorphExts.push(...buildWarpDeformerExtensions(pool, wd, ownerRefId, origPts, nowIso));
      ownChildren.push(
        xmlNode('i', { 'xs.n': 'col' }, undefined, String(wd.columns)),
        xmlNode('i', { 'xs.n': 'row' }, undefined, String(wd.rows)),
        xmlNode('b', { 'xs.n': 'isQuadTransform' }, undefined, String(wd.bilinear)),
        makeCArrayList('keyforms', [...gridForms, ...morphForms]),
      );
    } else {
      const rd: RotationDeformer = d;
      const defaultPivot: Pivot = { x: 0, y: 0, angle: 0, scale: 1 };
      const staticsRot: Partial<Record<Channel, ChannelValue>> = {
        FLIP_X: { kind: 'flag', value: rd.flipX },
        FLIP_Y: { kind: 'flag', value: rd.flipY },
        OPACITY: { kind: 'scalar', value: rd.opacity },
        MULTIPLY_COLOR: { kind: 'color', color: rd.multiply },
        SCREEN_COLOR: { kind: 'color', color: rd.screen },
      };
      const bundle = bundleKeyforms<Pivot>(
        rd.pivot,
        blendPivot,
        rd.channels,
        staticsRot,
        defaultPivot,
        PIVOT_SPARSE_OPS,
        defaultParamValues,
      );
      const emitRotForm = (
        pv: Pivot,
        flipX: boolean,
        flipY: boolean,
        opacity: number,
        multiply: Rgb,
        screen: Rgb,
        fGuidRef: string,
      ): Cmo3XmlNode =>
        xmlNode(
          'CRotationDeformerForm',
          {
            angle: String(pv.angle),
            originX: String(pv.x),
            originY: String(pv.y),
            scale: String(pv.scale),
            isReflectX: String(flipX),
            isReflectY: String(flipY),
          },
          [
            xmlNode('ACDeformerForm', { 'xs.n': 'super' }, [
              makeFormSuper(pool, fGuidRef, ownerTag, ownerRefId),
              xmlNode('f', { 'xs.n': 'opacity' }, undefined, String(clamp01(opacity))),
              makeFloatColor('multiplyColor', multiply),
              makeFloatColor('screenColor', screen),
              pool.ref('CoordType', 'coordType', coordRef),
            ]),
          ],
        );

      for (const cell of bundle.cells) {
        const fGuid = pool.mintGuid('CFormGuid');
        gridForms.push(
          emitRotForm(
            cell.geometry ?? defaultPivot,
            channelFlag(cell.channels.FLIP_X, rd.flipX),
            channelFlag(cell.channels.FLIP_Y, rd.flipY),
            channelScalar(cell.channels.OPACITY, rd.opacity),
            channelColor(cell.channels.MULTIPLY_COLOR, rd.multiply),
            channelColor(cell.channels.SCREEN_COLOR, rd.screen),
            fGuid.refId,
          ),
        );
        cellRefs.push({ coordinate: cell.coordinate, formGuidRefId: fGuid.refId });
      }
      gridNode = makeGridSource(pool, bundle.axes, cellRefs, paramGuidRefById, losses, rd.id);
      morphNode = buildMorphSet<PivotShape>(
        pool,
        ownerTag,
        ownerRefId,
        rd.id,
        rd.shapes,
        paramGuidRefById,
        (shape, fGuidRef) =>
          emitRotForm(
            { x: shape.x, y: shape.y, angle: shape.angle, scale: shape.scale },
            shape.flipX,
            shape.flipY,
            shape.opacity,
            shape.multiply,
            shape.screen,
            fGuidRef,
          ),
        morphForms,
        losses,
      );
      const origPivot = bundle.cells[0]?.geometry ?? defaultPivot;
      gridNodeAndMorphExts.push(...buildRotationDeformerExtensions(pool, rd, ownerRefId, origPivot, nowIso));
      ownChildren.push(
        xmlNode('b', { 'xs.n': 'useBoneUi_testImpl' }, undefined, 'true'),
        makeCArrayList('keyforms', [...gridForms, ...morphForms]),
        xmlNode('f', { 'xs.n': 'handleLengthOnCanvas' }, undefined, String(rd.handleLength ?? 100)),
        xmlNode('f', { 'xs.n': 'circleRadiusOnCanvas' }, undefined, '20.0'),
        xmlNode('f', { 'xs.n': 'baseAngle' }, undefined, String(rd.baseAngle)),
      );
    }

    ownerNode.children.push(
      xmlNode('ACDeformerSource', { 'xs.n': 'super' }, [
        makeControllableSuper(
          d.name,
          d.visible,
          d.selectable,
          parentPartGuidRef,
          gridNode,
          morphNode,
          gridNodeAndMorphExts,
          pool,
        ),
        pool.ref('CDeformerGuid', 'guid', deformerGuidRefById.get(d.id)!),
        pool.ref('CDeformerId', 'id', pool.mintId('CDeformerId', d.id)),
        pool.ref('CDeformerGuid', 'targetDeformerGuid', parentDeformerGuidRef),
      ]),
      ...ownChildren,
    );
    deformerListRefs.push(pool.ref(ownerTag, null, ownerRefId));
  }

  // 6) 填充 ArtMesh（含 GEditableMesh2 与 CTextureInputExtension）。
  const drawableListRefs = emitArtMeshSources({
    pool,
    project,
    pageCount: pages.length,
    extBlend,
    texWeb,
    meshRefById,
    meshNodeById,
    meshGuidRefById,
    deformerGuidRefById,
    partGuidRefById,
    meshParentPartById,
    paramGuidRefById,
    rootDeformerGuidRefId: rootDeformerGuid.refId,
    rootPartGuidRefId: rootPartGuid.refId,
    canvasCoordRefId,
    localCoordRefId,
    basicCoordRefId,
    canvasPosByMeshId,
    meshPageFitById,
    losses,
  });

  // 7) 填充 Glue 并将其 GUID 挂回所属部件的 `_childGuids`。
  const { affecterListRefs, gluesByPart } = emitGlueSources({
    pool,
    project,
    meshGuidRefById,
    meshParentPartById,
    partGuidRefById,
    paramGuidRefById,
    rootDeformerGuidRefId: rootDeformerGuid.refId,
    rootPartGuidRefId: rootPartGuid.refId,
    losses,
  });

  // 8) 填充部件树（含 __RootPart__ 与用户部件）。
  const partListRefs: Cmo3XmlNode[] = [];
  const childGuidNodes = (refs: readonly ChildRef[]): Cmo3XmlNode[] => {
    const out: Cmo3XmlNode[] = [];
    for (const ref of refs) {
      if (ref.kind === 'part') {
        const g = partGuidRefById.get(ref.id);
        if (g) out.push(pool.ref('CPartGuid', null, g));
      } else {
        const g = meshGuidRefById.get(ref.id);
        if (g) out.push(pool.ref('CDrawableGuid', null, g));
      }
    }
    return out;
  };

  const partById = new Map<string, Part>(project.parts.map((p) => [p.id, p]));
  const partParentById = new Map<string, string>();
  for (const p of project.parts) {
    for (const ch of p.children) {
      if (ch.kind === 'part') partParentById.set(ch.id, p.id);
    }
  }
  const deformersByPart = new Map<string | null, Cmo3XmlNode[]>();
  for (const d of project.deformers) {
    const bucket = deformersByPart.get(d.part) ?? [];
    bucket.push(pool.ref('CDeformerGuid', null, deformerGuidRefById.get(d.id)!));
    deformersByPart.set(d.part, bucket);
  }

  const populatePart = (
    pNode: Cmo3XmlNode,
    pRefId: string,
    pGuidRef: string,
    partId: string,
    partName: string,
    partData: Part | null,
    children: readonly ChildRef[],
  ): void => {
    const statics: Partial<Record<Channel, ChannelValue>> = {
      DRAW_ORDER: { kind: 'scalar', value: partData?.drawOrder ?? 500 },
      OPACITY: { kind: 'scalar', value: partData?.composite.opacity ?? 1 },
      MULTIPLY_COLOR: { kind: 'color', color: partData?.composite.multiply ?? RGB_WHITE },
      SCREEN_COLOR: { kind: 'color', color: partData?.composite.screen ?? RGB_BLACK },
    };
    const bundle = bundleKeyforms<null>(null, () => null, partData?.channels ?? {}, statics, null);
    const emitPartForm = (
      drawOrder: number,
      opacity: number,
      multiply: Rgb,
      screen: Rgb,
      fGuidRef: string,
    ): Cmo3XmlNode => {
      const formChildren: Cmo3XmlNode[] = [
        makeFormSuper(pool, fGuidRef, 'CPartSource', pRefId),
        xmlNode('i', { 'xs.n': 'drawOrder' }, undefined, String(clampDrawOrder(drawOrder))),
      ];
      if (extBlend) {
        formChildren.push(
          xmlNode('f', { 'xs.n': 'opacity' }, undefined, String(clamp01(opacity))),
          makeFloatColor('multiplyColor', multiply),
          makeFloatColor('screenColor', screen),
        );
      }
      return xmlNode('CPartForm', undefined, formChildren);
    };
    const gridForms: Cmo3XmlNode[] = [];
    const morphForms: Cmo3XmlNode[] = [];
    const cellRefs: Array<{ coordinate: readonly number[]; formGuidRefId: string }> = [];
    for (const cell of bundle.cells) {
      const fGuid = pool.mintGuid('CFormGuid');
      gridForms.push(
        emitPartForm(
          channelScalar(cell.channels.DRAW_ORDER, partData?.drawOrder ?? 500),
          channelScalar(cell.channels.OPACITY, partData?.composite.opacity ?? 1),
          channelColor(cell.channels.MULTIPLY_COLOR, partData?.composite.multiply ?? RGB_WHITE),
          channelColor(cell.channels.SCREEN_COLOR, partData?.composite.screen ?? RGB_BLACK),
          fGuid.refId,
        ),
      );
      cellRefs.push({ coordinate: cell.coordinate, formGuidRefId: fGuid.refId });
    }
    const gridNode = makeGridSource(pool, bundle.axes, cellRefs, paramGuidRefById, losses, partId);
    const morphNode = partData
      ? buildMorphSet<PartShape>(
          pool,
          'CPartSource',
          pRefId,
          partId,
          partData.shapes,
          paramGuidRefById,
          (shape, fGuidRef) => emitPartForm(shape.drawOrder, shape.opacity, shape.multiply, shape.screen, fGuidRef),
          morphForms,
          losses,
        )
      : makeEmptyMorphSet();

    const clipRefs: Cmo3XmlNode[] = [];
    if (partData) {
      const expandedMasks = [...new Set(expandCompositeMasks(partData.composite, partById))];
      const missingPartIds = partData.composite.maskedByParts.filter((pid) => !partById.has(pid));
      const missingMeshIds: string[] = [];
      for (const maskId of expandedMasks) {
        const ref = meshGuidRefById.get(maskId);
        if (ref) clipRefs.push(pool.ref('CDrawableGuid', null, ref));
        else missingMeshIds.push(maskId);
      }
      if (missingPartIds.length > 0 || missingMeshIds.length > 0) {
        losses.push({
          code: 'PART_MASK_PARTS_DROPPED',
          targetId: partId,
          message: `部件 ${partId} 的部分遮罩引用无法在 .cmo3 展开（parts=[${missingPartIds.join(',')}], meshes=[${missingMeshIds.join(',')}]）`,
        });
      }
    }

    const partKey = partData ? partId : null;
    const allChildGuids = [
      ...childGuidNodes(children),
      ...(deformersByPart.get(partKey) ?? []),
      ...(gluesByPart.get(partKey) ?? []),
    ];
    const mode = partData?.groupMode ?? 'PASS_THROUGH';
    // 仅 __RootPart__ 的 parentGuid 允许为 null；所有用户部件须指向真实父部件或 __RootPart__。
    const parentPartGuid =
      partData === null
        ? null
        : (() => {
            const pid = partParentById.get(partId);
            return pid ? (partGuidRefById.get(pid) ?? rootPartGuid.refId) : rootPartGuid.refId;
          })();
    const own: Cmo3XmlNode[] = [
      makeControllableSuper(partName, partData?.visible ?? true, partData?.selectable ?? true, parentPartGuid, gridNode, morphNode, [], pool),
      pool.ref('CPartGuid', 'guid', pGuidRef),
      pool.ref('CPartId', 'id', pool.mintId('CPartId', partId)),
      makeCArrayList('keyforms', [...gridForms, ...morphForms]),
      xmlNode('b', { 'xs.n': 'enableDrawOrderGroup' }, undefined, String(mode !== 'PASS_THROUGH')),
      xmlNode('i', { 'xs.n': 'defaultOrder_forEditor' }, undefined, String(clampDrawOrder(partData?.drawOrder ?? 500))),
      xmlNode('b', { 'xs.n': 'isSketch' }, undefined, String(partData?.sketch ?? false)),
      xmlNode('CColor', { 'xs.n': 'partsEditColor' }),
      makeCArrayList('_childGuids', allChildGuids),
      xmlNode('b', { 'xs.n': 'useOffscreen' }, undefined, String(mode === 'ISOLATED')),
      makeCArrayList('clipGuidList', clipRefs),
      xmlNode('b', { 'xs.n': 'invertClippingMask' }, undefined, String(partData?.composite.invertMask ?? false)),
      xmlNode('ColorComposition', { 'xs.n': 'colorComposition', v: colorBlendToToken(partData?.composite.blend ?? 'NORMAL') }),
    ];
    if (extBlend) {
      own.push(
        xmlNode('AlphaComposition', { 'xs.n': 'alphaComposition', v: alphaBlendToToken(partData?.composite.alphaBlend ?? 'OVER') }),
      );
    }
    pNode.children.push(...own);
    partListRefs.push(pool.ref('CPartSource', null, pRefId));
  };

  populatePart(rootPartNode, rootPartRefId, rootPartGuid.refId, ROOT_PART_ID, 'Root Part', null, project.rootChildren);
  for (const part of project.parts) {
    populatePart(
      partNodeById.get(part.id)!,
      partRefById.get(part.id)!,
      partGuidRefById.get(part.id)!,
      part.id,
      part.name,
      part,
      part.children,
    );
  }

  // 9) 组装 CModelSource 根节点与 `<shared>` / `<main>`。
  // 本 Web 编辑器既非 Cubism 免费版（11=FREE），也不伪造商业版许可（15）；原生新建如实写 10=UNKNOWN，导入工程保留源值。
  const modelName = opts?.modelName ?? 'Live2DModel';
  const editorEdition = Number.isInteger(project.authoring.editorEdition)
    ? project.authoring.editorEdition!
    : 10;
  const modelChildren: Cmo3XmlNode[] = [
    pool.ref('CModelGuid', 'guid', pool.mintGuid('CModelGuid', modelName).refId),
    xmlNode('s', { 'xs.n': 'name' }, undefined, modelName),
    xmlNode('EditorEdition', { 'xs.n': 'editorEdition' }, [
      xmlNode('i', { 'xs.n': 'edition' }, undefined, String(editorEdition)),
    ]),
    xmlNode('CImageCanvas', { 'xs.n': 'canvas' }, [
      xmlNode('i', { 'xs.n': 'pixelWidth' }, undefined, String(Math.max(1, Math.round(project.canvas.width)))),
      xmlNode('i', { 'xs.n': 'pixelHeight' }, undefined, String(Math.max(1, Math.round(project.canvas.height)))),
      xmlNode('CColor', { 'xs.n': 'background' }),
    ]),
    xmlNode('CParameterSourceSet', { 'xs.n': 'parameterSourceSet' }, [
      makeCArrayList('_sources', paramSourceNodes),
    ]),
    texWeb.textureManager,
    xmlNode('b', { 'xs.n': 'useLegacyDrawOrder__testImpl' }, undefined, 'false'),
    xmlNode('CDrawableSourceSet', { 'xs.n': 'drawableSourceSet' }, [
      makeCArrayList('_sources', drawableListRefs),
    ]),
    xmlNode('CDeformerSourceSet', { 'xs.n': 'deformerSourceSet' }, [
      makeCArrayList('_sources', deformerListRefs),
    ]),
    xmlNode('CAffecterSourceSet', { 'xs.n': 'affecterSourceSet' }, [
      makeCArrayList('_sources', affecterListRefs),
    ]),
    xmlNode('CPartSourceSet', { 'xs.n': 'partSourceSet' }, [
      makeCArrayList('_sources', partListRefs),
    ]),
    buildPhysicsSet(pool, project, paramGuidRefById, losses),
    pool.ref('CPartSource', 'rootPart', rootPartRefId),
    xmlNode('CParameterGroupSet', { 'xs.n': 'parameterGroupSet' }, [
      makeCArrayList('_groups', groupRefs),
    ]),
    pool.ref('CParameterGroup', 'rootParameterGroup', rootGroupRefId),
    xmlNode('CModelInfo', { 'xs.n': 'modelInfo' }, [
      // 官方 .cmo3 工程 pixelsPerUnit 固定为 1.0，禁止泄漏 .moc3 的烘焙缩放比例。
      xmlNode('f', { 'xs.n': 'pixelsPerUnit' }, undefined, '1.0'),
      xmlNode('CPoint', { 'xs.n': 'originInPixels' }, [
        xmlNode(
          'i',
          { 'xs.n': 'x' },
          undefined,
          String(Math.round(Number.isFinite(project.canvas.originX) ? project.canvas.originX - project.canvas.width / 2 : 0)),
        ),
        xmlNode(
          'i',
          { 'xs.n': 'y' },
          undefined,
          // 兼容 createEmptyProject/PSD（originY=+H/2）与 cmo3-reader（originY=-H/2）两种居中约定，居中画布统一输出整数 0。
          String(
            Math.round(
              Number.isFinite(project.canvas.originY)
                ? project.canvas.originY < 0
                  ? project.canvas.originY + project.canvas.height / 2
                  : project.canvas.originY - project.canvas.height / 2
                : 0,
            ),
          ),
        ),
      ]),
      xmlNode('CEffectParameterGroups', { 'xs.n': '_effectParameterGroups' }, [
        (() => {
          const roleToRefs = (roleKey: string) => {
            const seen = new Set<string>();
            const refs: Cmo3XmlNode[] = [];
            for (const entry of project.parameterRoles) {
              if (entry.role !== roleKey) continue;
              for (const pid of entry.parameters) {
                if (seen.has(pid)) continue;
                seen.add(pid);
                const guidRef = paramGuidRefById.get(pid);
                if (guidRef) refs.push(pool.ref('CParameterGuid', null, guidRef));
              }
            }
            return refs;
          };
          const blinkRefs = roleToRefs('EyeBlink');
          const lipRefs = roleToRefs('LipSync');
          return xmlNode('hash_map', { 'xs.n': '_parameterGroups', count: '2' }, [
            xmlNode('entry', undefined, [
              xmlNode('EffectParameterType', { 'xs.n': 'key', v: 'EYE_BLINK' }),
              makeCArrayList('value', blinkRefs),
            ]),
            xmlNode('entry', undefined, [
              xmlNode('EffectParameterType', { 'xs.n': 'key', v: 'LIPSYNC' }),
              makeCArrayList('value', lipRefs),
            ]),
          ]);
        })(),
      ]),
    ]),
    xmlNode('hash_map', { 'xs.n': 'modelOptions', count: '0', keyType: 'string' }),
    mintImageIcon(pool, '_icon64', 64, texWeb.modelIconPaths.icon64),
    mintImageIcon(pool, '_icon32', 32, texWeb.modelIconPaths.icon32),
    mintImageIcon(pool, '_icon16', 16, texWeb.modelIconPaths.icon16),
    xmlNode('CGameMotionSet', { 'xs.n': 'gameMotionSet' }, [
      makeCArrayList('gameMotions', []),
      makeCArrayList('gameMotionGroups', []),
    ]),
    xmlNode('ModelViewerSetting', { 'xs.n': 'modelViewerSetting' }, [
      makeArrayList('trackCursorSettings', []),
    ]),
    xmlNode('CGuidesSetting', { 'xs.n': 'guides' }, [
      makeCArrayList('guidesModeling', []),
    ]),
    xmlNode('i', { 'xs.n': 'targetVersionNo' }, undefined, String(targetVersionNo)),
    xmlNode('i', { 'xs.n': 'latestVersionOfLastModelerNo' }, undefined, String(targetVersionNo)),
    xmlNode('CArtPathBrushSetting', { 'xs.n': 'artPathBrushesSetting' }, [
      makeCArrayList('brushes', []),
    ]),
    xmlNode('CRandomPoseSettingManager', { 'xs.n': 'randomPoseSetting' }, [
      makeArrayList('_settings', []),
      xmlNode('i', { 'xs.n': 'currentIndex' }, undefined, '0'),
    ]),
    xmlNode('CMotionSyncSettingSourceSet', { 'xs.n': 'motionSyncSettingsSet' }, [
      xmlNode('linked_set', { 'xs.n': '_settingSourceSetMotionSync', count: '0' }),
    ]),
  ];
  // CModelStateSetSet 仅在 Cubism 5.4+ schema 中存在；5.3 写出该标签会导致 ClassNotFoundException。
  if (supportsV54Classes(fileFormatVersion)) {
    modelChildren.push(
      xmlNode('CModelStateSetSet', { 'xs.n': 'modelStateSetSet' }, [
        makeCArrayList('_modelStateSets', []),
      ]),
    );
  }

  const root = xmlNode('root', { fileFormatVersion }, [
    xmlNode('shared', undefined, pool.defs),
    xmlNode('main', undefined, [
      xmlNode('CModelSource', { isDefaultKeyformLocked: 'false' }, modelChildren),
    ]),
  ]);
  for (const ov of project.authoring.physicsBlendOverrides ?? []) {
    if (ov.enabled === false || ov.mode !== 'override' && ov.mode !== 'physics_only') {
      losses.push({
        code: 'PHYSICS_BLEND_MODE_APPROXIMATED',
        targetId: ov.groupId,
        message: `物理组 ${ov.groupId}${ov.clipId ? ` (clip=${ov.clipId})` : ''} 使用了非原生混合覆盖 (${ov.enabled === false ? 'disabled' : ov.mode})；Cubism Physics3 仅原生执行启用态 override，建议导出前先执行 bake_physics`,
      });
    }
  }
  const pis = buildCmo3Prologue(root, fileFormatVersion);
  const mainXmlBytes = serializeCmo3Xml({ pis, root });

  const entries: CaffEntry[] = [
    ...texWeb.pngEntries,
    {
      path: 'main.xml',
      tag: 'main_xml',
      content: mainXmlBytes,
      compression: 'fast',
      obfuscated: true,
    },
  ];

  const hasPreview = Boolean(opts?.previewPng && opts.previewPng.byteLength > 0);
  const archive: CaffArchive = {
    archiveVersion: [0, 0, 0],
    formatIdentifier: '----',
    formatVersion: [0, 0, 0],
    obfuscateKey: opts?.obfuscateKey ?? DEFAULT_OBFUSCATE_KEY,
    preview: hasPreview
      ? {
          imageType: CAFF_IMAGE_TYPE_PNG,
          colorType: CAFF_COLOR_TYPE_ARGB,
          width: opts?.previewWidth ?? 0,
          height: opts?.previewHeight ?? 0,
          png: opts!.previewPng!,
        }
      : {
          imageType: CAFF_IMAGE_TYPE_NONE,
          colorType: CAFF_COLOR_TYPE_NONE,
          width: 0,
          height: 0,
          png: null,
        },
    entries,
  };

  return { archive, partGuids, fileFormatVersion, losses };
}
