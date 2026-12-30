/**
 * Live2D Cubism `.cmo3` 工程读取器（纯 TypeScript，脱离 psd2live/JVM）。
 *
 * 同时支持两类 CAFF 归档：
 * 1) 本模块 `buildCmo3Archive` 写出的 `.cmo3`（无损往返）；
 * 2) Cubism Editor / 官方示例 `.cmo3`（兼容 pre-5.3 部件透明度、未打包逻辑 UV 逆变换、
 *    多级 `<super>` 继承、`<shared>` 对象池与 `GEditableMesh2.pointUid` Glue 解码）。
 */

import {
  DEFAULT_DRAW_ORDER,
  RGB_BLACK,
  RGB_WHITE,
  createEmptyProject,
  type ArtMesh,
  type Channels,
  type ChildRef,
  type Deformer,
  type Glue,
  type GluePair,
  type KeyGrid,
  type LatticePoints,
  type LatticeShape,
  type Live2dProject,
  type MeshOffsets,
  type MeshShape,
  type Parameter,
  type ParameterLink,
  type Part,
  type PartShape,
  type PhysicsGroup,
  type PhysicsInput,
  type PhysicsOutput,
  type PhysicsSegment,
  type Pivot,
  type PivotShape,
  type RotationDeformer,
  type WarpDeformer,
} from '../../core/model';
import type { CaffArchive } from '../caff/types';
import { readDeformPathsForMesh } from './deform-paths';
import { compactChannelGrid, deriveRenderRoot } from './keyform-bundle';
import {
  runtimeForTargetVersionNo,
  tokenToAlphaBlend,
  tokenToColorBlend,
} from './pi-tables';
import {
  attrBool,
  attrFloat,
  buildFormPool,
  buildParameterTree,
  deltaPositions,
  editableMeshOf,
  fieldBool,
  fieldEnum,
  fieldFloat,
  fieldInt,
  fieldNumbers,
  fieldText,
  hasAtlasRegionInput,
  idStrOf,
  listChildren,
  partsTreeRenderOrder,
  readBlendShapes,
  readColor,
  readGrid,
  remapUnpackedUvs,
  textureInputExtOf,
  uuidOf,
} from './reader-helpers';
import { parseTextureWeb } from './texture-chain';
import type { Cmo3ReadResult, Cmo3ExtractedImage } from './types';
import {
  buildSharedMap,
  childByField,
  childByTag,
  derefNode,
  fieldNode,
  parseCmo3Xml,
  type Cmo3XmlNode,
} from './xml-codec';

/** 解析 CAFF 归档内的 `.cmo3` 工程并提取全部内嵌 PNG 图片条目。 */
export function parseCmo3Archive(archive: CaffArchive): Cmo3ReadResult {
  const mainEntry =
    archive.entries.find((e) => e.tag === 'main_xml') ??
    archive.entries.find((e) => e.path === 'main.xml');
  if (!mainEntry) {
    throw new Error('CAFF 归档中缺少 main_xml / main.xml 条目');
  }

  const images: Cmo3ExtractedImage[] = [];
  for (let i = 0; i < archive.entries.length; i++) {
    const entry = archive.entries[i]!;
    if (entry.tag === 'main_xml' || entry.tag === 'preview') continue;
    if (entry.path.toLowerCase().endsWith('.png')) {
      images.push({ filename: entry.path, bytes: entry.content });
    }
  }

  const doc = parseCmo3Xml(mainEntry.content);
  const fileFormatVersion = doc.root.attrs['fileFormatVersion'] ?? null;
  const shared = buildSharedMap(doc.root);
  const mainNode = childByTag(doc.root, 'main');
  const modelNode = derefNode(mainNode?.children[0], shared);
  if (!modelNode || modelNode.tag !== 'CModelSource') {
    throw new Error(`CMO3 main.xml 缺少 CModelSource 根节点（实际: ${modelNode?.tag ?? 'none'}）`);
  }
  const losses: import('./types').Cmo3Loss[] = [];

  // 1) 画布与基础信息
  const canvasNode = derefNode(childByField(modelNode, 'canvas'), shared);
  const canvasWidth = fieldFloat(canvasNode, 'pixelWidth', shared, 0);
  const canvasHeight = fieldFloat(canvasNode, 'pixelHeight', shared, 0);
  const modelInfoNode = derefNode(childByField(modelNode, 'modelInfo'), shared);
  const originNode = derefNode(fieldNode(modelInfoNode, 'originInPixels', shared), shared);
  const hasOrigin = originNode !== null;
  const project: Live2dProject = createEmptyProject(canvasWidth, canvasHeight);
  project.canvas = {
    width: canvasWidth,
    height: canvasHeight,
    originX: canvasWidth / 2 + (hasOrigin ? fieldFloat(originNode, 'x', shared, 0) : 0),
    originY: -canvasHeight / 2 + (hasOrigin ? fieldFloat(originNode, 'y', shared, 0) : 0),
    pixelsPerUnit: (() => {
      const ppu = fieldFloat(modelInfoNode, 'pixelsPerUnit', shared, 0);
      return ppu > 0 ? ppu : null;
    })(),
  };
  const targetVerRaw = fieldText(modelNode, 'targetVersionNo', shared);
  const targetVerNo = targetVerRaw !== undefined ? Number(targetVerRaw) : null;
  project.authoring.runtime = runtimeForTargetVersionNo(
    targetVerNo !== null && Number.isFinite(targetVerNo) ? targetVerNo : null,
  );
  const editionNode = derefNode(childByField(modelNode, 'editorEdition'), shared);
  const rawEdition = editionNode ? fieldText(editionNode, 'edition', shared) : undefined;
  const parsedEdition = rawEdition !== undefined ? Number(rawEdition) : NaN;
  if (Number.isInteger(parsedEdition)) {
    project.authoring.editorEdition = parsedEdition;
  }

  // 2) 参数、联动对与分组树
  const paramSet = derefNode(childByField(modelNode, 'parameterSourceSet'), shared);
  const rawParams = paramSet ? listChildren(paramSet, '_sources', shared).map((n) => derefNode(n, shared)).filter((n): n is Cmo3XmlNode => Boolean(n)) : [];
  const paramIdByUuid = new Map<string, string>();
  const paramDefaultByUuid = new Map<string, number>();
  const parameters: Parameter[] = [];
  for (let i = 0; i < rawParams.length; i++) {
    const src = rawParams[i]!;
    const pUuid = uuidOf(fieldNode(src, 'guid', shared), shared);
    const id = idStrOf(fieldNode(src, 'id', shared), shared) ?? pUuid ?? `Param_${i}`;
    const defVal = fieldFloat(src, 'defaultValue', shared, 0);
    if (pUuid) {
      paramIdByUuid.set(pUuid, id);
      paramDefaultByUuid.set(pUuid, defVal);
    }
    parameters.push({
      id,
      name: fieldText(src, 'name', shared) ?? id,
      min: fieldFloat(src, 'minValue', shared, 0),
      max: fieldFloat(src, 'maxValue', shared, 1),
      default: defVal,
      blend: fieldEnum(src, 'paramType', shared) === 'MORPH_TARGET',
      repeat: fieldBool(src, 'isRepeat', shared, false),
      keys: null,
    });
  }
  const parameterLinks: ParameterLink[] = [];
  for (let i = 0; i < rawParams.length; i++) {
    const src = rawParams[i]!;
    if (fieldBool(src, 'combined', shared, false) && i + 1 < rawParams.length) {
      const hId = idStrOf(fieldNode(src, 'id', shared), shared);
      const vId = idStrOf(fieldNode(rawParams[i + 1]!, 'id', shared), shared);
      if (hId && vId) {
        parameterLinks.push({ horizontal: hId, vertical: vId });
        i++;
      }
    }
  }
  const groupSet = derefNode(childByField(modelNode, 'parameterGroupSet'), shared);
  const groupByUuid = new Map<string, Cmo3XmlNode>();
  if (groupSet) {
    for (const raw of listChildren(groupSet, '_groups', shared)) {
      const g = derefNode(raw, shared);
      const u = g ? uuidOf(fieldNode(g, 'guid', shared), shared) : null;
      if (g && u) groupByUuid.set(u, g);
    }
  }
  const rootParamGroup = derefNode(childByField(modelNode, 'rootParameterGroup'), shared);
  project.parameters = parameters;
  project.parameterLinks = parameterLinks;
  project.parameterTree = buildParameterTree(rootParamGroup, groupByUuid, paramIdByUuid, shared);

  // 3) 第一遍索引 Part / Deformer / Drawable GUID -> ID
  const partSet = derefNode(childByField(modelNode, 'partSourceSet'), shared);
  const partSources = partSet ? listChildren(partSet, '_sources', shared).map((n) => derefNode(n, shared)).filter((n): n is Cmo3XmlNode => Boolean(n)) : [];
  const rootPartNode = derefNode(childByField(modelNode, 'rootPart'), shared);
  const rootPartUuid = uuidOf(fieldNode(rootPartNode, 'guid', shared), shared);
  const rootPartId = idStrOf(fieldNode(rootPartNode, 'id', shared), shared);
  const userPartSources = partSources.filter((p) => uuidOf(fieldNode(p, 'guid', shared), shared) !== rootPartUuid);

  const deformerSet = derefNode(childByField(modelNode, 'deformerSourceSet'), shared);
  const deformerSources = deformerSet ? listChildren(deformerSet, '_sources', shared).map((n) => derefNode(n, shared)).filter((n): n is Cmo3XmlNode => Boolean(n)) : [];
  const drawableSet = derefNode(childByField(modelNode, 'drawableSourceSet'), shared);
  const drawableSources = drawableSet ? listChildren(drawableSet, '_sources', shared).map((n) => derefNode(n, shared)).filter((n): n is Cmo3XmlNode => Boolean(n)) : [];

  const partIdByUuid = new Map<string, string>();
  for (const p of userPartSources) {
    const u = uuidOf(fieldNode(p, 'guid', shared), shared);
    const id = idStrOf(fieldNode(p, 'id', shared), shared);
    if (u && id) partIdByUuid.set(u, id);
  }
  const deformerIdByUuid = new Map<string, string>();
  for (const d of deformerSources) {
    const u = uuidOf(fieldNode(d, 'guid', shared), shared);
    const id = idStrOf(fieldNode(d, 'id', shared), shared);
    if (u && id) deformerIdByUuid.set(u, id);
  }
  const drawableIdByUuid = new Map<string, string>();
  for (const m of drawableSources) {
    const u = uuidOf(fieldNode(m, 'guid', shared), shared);
    const id = idStrOf(fieldNode(m, 'id', shared), shared);
    if (u && id) drawableIdByUuid.set(u, id);
  }

  const resolveOrgChildren = (parent: Cmo3XmlNode | undefined): ChildRef[] => {
    if (!parent) return [];
    const out: ChildRef[] = [];
    for (const ch of listChildren(parent, '_childGuids', shared)) {
      const u = uuidOf(ch, shared);
      if (!u) continue;
      const mId = drawableIdByUuid.get(u);
      if (mId) {
        out.push({ kind: 'mesh', id: mId });
        continue;
      }
      const pId = partIdByUuid.get(u);
      if (pId) out.push({ kind: 'part', id: pId });
    }
    return out;
  };

  // 4) 部件解码
  const parts: Part[] = [];
  for (const src of userPartSources) {
    const id = idStrOf(fieldNode(src, 'id', shared), shared);
    if (!id) continue;
    const isPre53 = fieldEnum(src, 'colorComposition', shared) === undefined;
    const resolvePartOp = (raw: number): number => (isPre53 && raw === 0 ? 1 : raw);
    const formPool = buildFormPool(src, shared);
    const firstForm = derefNode(listChildren(src, 'keyforms', shared)[0], shared);
    const staticDrawOrder = firstForm
      ? fieldInt(firstForm, 'drawOrder', shared, fieldInt(src, 'defaultOrder_forEditor', shared, DEFAULT_DRAW_ORDER))
      : fieldInt(src, 'defaultOrder_forEditor', shared, DEFAULT_DRAW_ORDER);
    const staticOpacity = firstForm ? resolvePartOp(fieldFloat(firstForm, 'opacity', shared, 0)) : 1;
    const staticMul = readColor(firstForm, 'multiplyColor', shared) ?? { ...RGB_WHITE };
    const staticScr = readColor(firstForm, 'screenColor', shared) ?? { ...RGB_BLACK };

    const grid = readGrid(src, formPool, paramIdByUuid, shared, (f) => ({
      drawOrder: fieldFloat(f, 'drawOrder', shared, staticDrawOrder),
      opacity: resolvePartOp(fieldFloat(f, 'opacity', shared, 0)),
      multiply: readColor(f, 'multiplyColor', shared) ?? { ...RGB_WHITE },
      screen: readColor(f, 'screenColor', shared) ?? { ...RGB_BLACK },
    }));
    const channels: Channels = {};
    if (grid && grid.axes.length > 0 && grid.cells.length > 0) {
      const doGrid = compactChannelGrid(
        grid.axes,
        grid.cells.map((c) => ({ coordinate: c.coordinate, value: { kind: 'scalar', value: c.form.drawOrder } })),
        { kind: 'scalar', value: staticDrawOrder },
      );
      if (doGrid) channels.DRAW_ORDER = doGrid;
      const opGrid = compactChannelGrid(
        grid.axes,
        grid.cells.map((c) => ({ coordinate: c.coordinate, value: { kind: 'scalar', value: c.form.opacity } })),
        { kind: 'scalar', value: staticOpacity },
      );
      if (opGrid) channels.OPACITY = opGrid;
      const mulGrid = compactChannelGrid(
        grid.axes,
        grid.cells.map((c) => ({ coordinate: c.coordinate, value: { kind: 'color', color: c.form.multiply } })),
        { kind: 'color', color: staticMul },
      );
      if (mulGrid) channels.MULTIPLY_COLOR = mulGrid;
      const scrGrid = compactChannelGrid(
        grid.axes,
        grid.cells.map((c) => ({ coordinate: c.coordinate, value: { kind: 'color', color: c.form.screen } })),
        { kind: 'color', color: staticScr },
      );
      if (scrGrid) channels.SCREEN_COLOR = scrGrid;
    }

    const shapes = readBlendShapes<PartShape>(src, formPool, paramIdByUuid, shared, (f) => ({
      drawOrder: fieldFloat(f, 'drawOrder', shared, DEFAULT_DRAW_ORDER),
      opacity: resolvePartOp(fieldFloat(f, 'opacity', shared, 0)),
      multiply: readColor(f, 'multiplyColor', shared) ?? { ...RGB_WHITE },
      screen: readColor(f, 'screenColor', shared) ?? { ...RGB_BLACK },
    }), paramDefaultByUuid);

    const maskedBy: string[] = [];
    for (const ref of listChildren(src, 'clipGuidList', shared)) {
      const u = uuidOf(ref, shared);
      const mId = u ? drawableIdByUuid.get(u) : undefined;
      if (mId) maskedBy.push(mId);
    }
    const useOffscreen = fieldBool(src, 'useOffscreen', shared, false);
    const groupDrawOrder = fieldBool(src, 'enableDrawOrderGroup', shared, false);
    parts.push({
      id,
      name: fieldText(src, 'localName', shared) ?? id,
      children: resolveOrgChildren(src),
      visible: fieldBool(src, 'isVisible', shared, true),
      sketch: fieldBool(src, 'isSketch', shared, false),
      selectable: !fieldBool(src, 'isLocked', shared, false),
      groupMode: useOffscreen ? 'ISOLATED' : groupDrawOrder ? 'GROUPED' : 'PASS_THROUGH',
      drawOrder: staticDrawOrder,
      channels,
      composite: {
        blend: tokenToColorBlend(fieldEnum(src, 'colorComposition', shared)),
        alphaBlend: tokenToAlphaBlend(fieldEnum(src, 'alphaComposition', shared)),
        maskedBy,
        maskedByParts: [],
        invertMask: fieldBool(src, 'invertClippingMask', shared, false),
        opacity: staticOpacity,
        multiply: staticMul,
        screen: staticScr,
      },
      shapes,
    });
  }
  project.parts = parts;
  project.rootPart = rootPartId;

  // 5) 变形器解码
  const deformers: Deformer[] = [];
  for (const src of deformerSources) {
    const id = idStrOf(fieldNode(src, 'id', shared), shared);
    if (!id) continue;
    const name = fieldText(src, 'localName', shared) ?? id;
    const parentUuid = uuidOf(fieldNode(src, 'targetDeformerGuid', shared), shared);
    const parent = parentUuid ? (deformerIdByUuid.get(parentUuid) ?? null) : null;
    const partUuid = uuidOf(fieldNode(src, 'parentGuid', shared), shared);
    const part = partUuid ? (partIdByUuid.get(partUuid) ?? null) : null;
    const visible = fieldBool(src, 'isVisible', shared, true);
    const selectable = !fieldBool(src, 'isLocked', shared, false);
    const formPool = buildFormPool(src, shared);

    if (src.tag === 'CWarpDeformerSource') {
      const grid = readGrid(src, formPool, paramIdByUuid, shared, (f) => {
        const pts = fieldNumbers(f, 'positions', shared);
        if (!pts) return null;
        return {
          points: pts,
          opacity: fieldFloat(f, 'opacity', shared, 1),
          multiply: readColor(f, 'multiplyColor', shared) ?? { ...RGB_WHITE },
          screen: readColor(f, 'screenColor', shared) ?? { ...RGB_BLACK },
        };
      });
      const first = grid?.cells[0]?.form;
      const staticOp = first?.opacity ?? 1;
      const staticMul = first?.multiply ?? { ...RGB_WHITE };
      const staticScr = first?.screen ?? { ...RGB_BLACK };
      const channels: Channels = {};
      if (grid && grid.axes.length > 0 && grid.cells.length > 0) {
        const opG = compactChannelGrid(grid.axes, grid.cells.map((c) => ({ coordinate: c.coordinate, value: { kind: 'scalar', value: c.form.opacity } })), { kind: 'scalar', value: staticOp });
        if (opG) channels.OPACITY = opG;
        const mG = compactChannelGrid(grid.axes, grid.cells.map((c) => ({ coordinate: c.coordinate, value: { kind: 'color', color: c.form.multiply } })), { kind: 'color', color: staticMul });
        if (mG) channels.MULTIPLY_COLOR = mG;
        const sG = compactChannelGrid(grid.axes, grid.cells.map((c) => ({ coordinate: c.coordinate, value: { kind: 'color', color: c.form.screen } })), { kind: 'color', color: staticScr });
        if (sG) channels.SCREEN_COLOR = sG;
      }
      const lattice: KeyGrid<LatticePoints> | null =
        grid && grid.cells.length > 0
          ? {
              axes: grid.axes,
              cells: grid.cells.map((c) => ({ coordinate: c.coordinate, form: { points: c.form.points } })),
            }
          : null;
      const shapes = readBlendShapes<LatticeShape>(src, formPool, paramIdByUuid, shared, (f) => {
        const pts = fieldNumbers(f, 'positions', shared);
        if (!pts) return null;
        return {
          points: pts,
          opacity: fieldFloat(f, 'opacity', shared, 1),
          multiply: readColor(f, 'multiplyColor', shared) ?? { ...RGB_WHITE },
          screen: readColor(f, 'screenColor', shared) ?? { ...RGB_BLACK },
        };
      }, paramDefaultByUuid);
      const wd: WarpDeformer = {
        kind: 'warp',
        id,
        name,
        parent,
        part,
        rows: fieldInt(src, 'row', shared, 2),
        columns: fieldInt(src, 'col', shared, 2),
        bilinear: fieldBool(src, 'isQuadTransform', shared, false),
        lattice,
        channels,
        opacity: staticOp,
        multiply: staticMul,
        screen: staticScr,
        selectable,
        visible,
        enabled: true,
        shapes,
      };
      deformers.push(wd);
    } else if (src.tag === 'CRotationDeformerSource') {
      const grid = readGrid(src, formPool, paramIdByUuid, shared, (f) => ({
        x: attrFloat(f, 'originX', 0),
        y: attrFloat(f, 'originY', 0),
        angle: attrFloat(f, 'angle', 0),
        scale: attrFloat(f, 'scale', 1),
        flipX: attrBool(f, 'isReflectX', false),
        flipY: attrBool(f, 'isReflectY', false),
        opacity: fieldFloat(f, 'opacity', shared, 1),
        multiply: readColor(f, 'multiplyColor', shared) ?? { ...RGB_WHITE },
        screen: readColor(f, 'screenColor', shared) ?? { ...RGB_BLACK },
      }));
      const first = grid?.cells[0]?.form;
      const staticOp = first?.opacity ?? 1;
      const staticMul = first?.multiply ?? { ...RGB_WHITE };
      const staticScr = first?.screen ?? { ...RGB_BLACK };
      const staticFlipX = first?.flipX ?? false;
      const staticFlipY = first?.flipY ?? false;
      const channels: Channels = {};
      if (grid && grid.axes.length > 0 && grid.cells.length > 0) {
        const fxG = compactChannelGrid(grid.axes, grid.cells.map((c) => ({ coordinate: c.coordinate, value: { kind: 'flag', value: c.form.flipX } })), { kind: 'flag', value: staticFlipX });
        if (fxG) channels.FLIP_X = fxG;
        const fyG = compactChannelGrid(grid.axes, grid.cells.map((c) => ({ coordinate: c.coordinate, value: { kind: 'flag', value: c.form.flipY } })), { kind: 'flag', value: staticFlipY });
        if (fyG) channels.FLIP_Y = fyG;
        const opG = compactChannelGrid(grid.axes, grid.cells.map((c) => ({ coordinate: c.coordinate, value: { kind: 'scalar', value: c.form.opacity } })), { kind: 'scalar', value: staticOp });
        if (opG) channels.OPACITY = opG;
        const mG = compactChannelGrid(grid.axes, grid.cells.map((c) => ({ coordinate: c.coordinate, value: { kind: 'color', color: c.form.multiply } })), { kind: 'color', color: staticMul });
        if (mG) channels.MULTIPLY_COLOR = mG;
        const sG = compactChannelGrid(grid.axes, grid.cells.map((c) => ({ coordinate: c.coordinate, value: { kind: 'color', color: c.form.screen } })), { kind: 'color', color: staticScr });
        if (sG) channels.SCREEN_COLOR = sG;
      }
      const pivot: KeyGrid<Pivot> | null =
        grid && grid.cells.length > 0
          ? {
              axes: grid.axes,
              cells: grid.cells.map((c) => ({
                coordinate: c.coordinate,
                form: { x: c.form.x, y: c.form.y, angle: c.form.angle, scale: c.form.scale },
              })),
            }
          : null;
      const shapes = readBlendShapes<PivotShape>(src, formPool, paramIdByUuid, shared, (f) => ({
        x: attrFloat(f, 'originX', 0),
        y: attrFloat(f, 'originY', 0),
        angle: attrFloat(f, 'angle', 0),
        scale: attrFloat(f, 'scale', 1),
        flipX: attrBool(f, 'isReflectX', false),
        flipY: attrBool(f, 'isReflectY', false),
        opacity: fieldFloat(f, 'opacity', shared, 1),
        multiply: readColor(f, 'multiplyColor', shared) ?? { ...RGB_WHITE },
        screen: readColor(f, 'screenColor', shared) ?? { ...RGB_BLACK },
      }), paramDefaultByUuid);
      const hLen = fieldFloat(src, 'handleLengthOnCanvas', shared, 0);
      const rd: RotationDeformer = {
        kind: 'rotation',
        id,
        name,
        parent,
        part,
        baseAngle: fieldFloat(src, 'baseAngle', shared, 0),
        pivot,
        flipX: staticFlipX,
        flipY: staticFlipY,
        channels,
        opacity: staticOp,
        multiply: staticMul,
        screen: staticScr,
        selectable,
        visible,
        enabled: true,
        shapes,
        ...(Number.isFinite(hLen) && hLen > 0 ? { handleLength: hLen } : {}),
      };
      deformers.push(rd);
    }
  }
  project.deformers = deformers;

  // 6) 纹理链与 ArtMesh 解码
  const texWeb = parseTextureWeb(modelNode, shared);
  project.textures = texWeb.textures;
  project.authoring.sources = texWeb.sources;
  project.authoring.rendersFromSourceLayers = texWeb.rendersFromSourceLayers;

  const renderOrderByUuid = partsTreeRenderOrder(rootPartUuid, partSources, shared);
  const orderedDrawables = [...drawableSources].sort((a, b) => {
    const ua = uuidOf(fieldNode(a, 'guid', shared), shared);
    const ub = uuidOf(fieldNode(b, 'guid', shared), shared);
    const ia = ua ? (renderOrderByUuid.get(ua) ?? Number.MAX_SAFE_INTEGER) : Number.MAX_SAFE_INTEGER;
    const ib = ub ? (renderOrderByUuid.get(ub) ?? Number.MAX_SAFE_INTEGER) : Number.MAX_SAFE_INTEGER;
    return ib - ia;
  });

  const extraPageByPath = new Map<string, number>();
  let anySamplesAtlasPage = false;
  const meshes: ArtMesh[] = [];
  const uidToIndexByMeshId = new Map<string, Map<number, number>>();

  for (const src of orderedDrawables) {
    const id = idStrOf(fieldNode(src, 'id', shared), shared);
    if (!id) continue;
    const basePos = fieldNumbers(src, 'positions', shared);
    const rawUvs = fieldNumbers(src, 'uvs', shared) ?? [];
    const indices = fieldNumbers(src, 'indices', shared) ?? [];
    const texExt = textureInputExtOf(src, shared);
    const hasAtlasRegion = hasAtlasRegionInput(texExt, shared);
    const texNode = derefNode(fieldNode(src, 'texture', shared), shared);
    const uvs = hasAtlasRegion ? rawUvs : remapUnpackedUvs(rawUvs, texNode, shared);

    // 确定贴图页编号：优先匹配 CTextureAtlas.cachedAtlasImage，再按文件路径归并。
    const sampledRes = derefNode(fieldNode(texNode, 'srcImageResource', shared), shared);
    let pageIdx = 0;
    if (sampledRes) {
      const hitAtlas = texWeb.atlasPageByResourceRef.get(sampledRes);
      if (hitAtlas !== undefined) {
        pageIdx = hitAtlas;
        anySamplesAtlasPage = true;
      } else {
        const resPath = childByField(sampledRes, 'imageFileBuf')?.attrs['path'];
        if (resPath && texWeb.atlasPageByPath.has(resPath)) {
          pageIdx = texWeb.atlasPageByPath.get(resPath)!;
          anySamplesAtlasPage = true;
        } else if (resPath) {
          const existing = extraPageByPath.get(resPath);
          if (existing !== undefined) {
            pageIdx = existing;
          } else {
            pageIdx = project.textures.pages.length;
            project.textures.pages.push({
              width: Math.trunc(attrFloat(sampledRes, 'width', 0)),
              height: Math.trunc(attrFloat(sampledRes, 'height', 0)),
              pngFile: resPath,
            });
            extraPageByPath.set(resPath, pageIdx);
          }
        }
      }
    }
    project.textures.bindings[id] = pageIdx;

    // 关联 tileId。
    let tileId: string | null = null;
    if (texExt) {
      for (const inp of listChildren(texExt, '_textureInputs', shared)) {
        const real = derefNode(inp, shared);
        if (real?.tag === 'CTextureInput_ModelImage') {
          const miUuid = uuidOf(fieldNode(real, '_modelImageGuid', shared), shared);
          if (miUuid && texWeb.tileIdByModelImageUuid.has(miUuid)) {
            tileId = texWeb.tileIdByModelImageUuid.get(miUuid)!;
          }
          break;
        }
      }
    }

    // 收集 GEditableMesh2.pointUid，供 Glue 解码。
    const editable = editableMeshOf(src, shared);
    const pointUids = editable ? fieldNumbers(editable, 'pointUid', shared) : null;
    if (pointUids) {
      const uidMap = new Map<number, number>();
      for (let vi = 0; vi < pointUids.length; vi++) {
        uidMap.set(Math.trunc(pointUids[vi]!), vi);
      }
      uidToIndexByMeshId.set(id, uidMap);
    }

    const formPool = buildFormPool(src, shared);
    const grid = readGrid(src, formPool, paramIdByUuid, shared, (f) => {
      const absPos = fieldNumbers(f, 'positions', shared);
      if (!absPos) return null;
      return {
        deltas: deltaPositions(basePos, absPos),
        drawOrder: fieldFloat(f, 'drawOrder', shared, DEFAULT_DRAW_ORDER),
        opacity: fieldFloat(f, 'opacity', shared, 1),
        multiply: readColor(f, 'multiplyColor', shared) ?? { ...RGB_WHITE },
        screen: readColor(f, 'screenColor', shared) ?? { ...RGB_BLACK },
      };
    });
    const first = grid?.cells[0]?.form;
    const staticDo = first?.drawOrder ?? DEFAULT_DRAW_ORDER;
    const staticOp = first?.opacity ?? 1;
    const staticMul = first?.multiply ?? { ...RGB_WHITE };
    const staticScr = first?.screen ?? { ...RGB_BLACK };

    const channels: Channels = {};
    if (grid && grid.axes.length > 0 && grid.cells.length > 0) {
      const doG = compactChannelGrid(grid.axes, grid.cells.map((c) => ({ coordinate: c.coordinate, value: { kind: 'scalar', value: c.form.drawOrder } })), { kind: 'scalar', value: staticDo });
      if (doG) channels.DRAW_ORDER = doG;
      const opG = compactChannelGrid(grid.axes, grid.cells.map((c) => ({ coordinate: c.coordinate, value: { kind: 'scalar', value: c.form.opacity } })), { kind: 'scalar', value: staticOp });
      if (opG) channels.OPACITY = opG;
      const mG = compactChannelGrid(grid.axes, grid.cells.map((c) => ({ coordinate: c.coordinate, value: { kind: 'color', color: c.form.multiply } })), { kind: 'color', color: staticMul });
      if (mG) channels.MULTIPLY_COLOR = mG;
      const sG = compactChannelGrid(grid.axes, grid.cells.map((c) => ({ coordinate: c.coordinate, value: { kind: 'color', color: c.form.screen } })), { kind: 'color', color: staticScr });
      if (sG) channels.SCREEN_COLOR = sG;
    }

    const offsets: KeyGrid<MeshOffsets> | null =
      grid && grid.cells.length > 0
        ? {
            axes: grid.axes,
            cells: grid.cells.map((c) => ({ coordinate: c.coordinate, form: { deltas: c.form.deltas } })),
          }
        : null;

    const shapes = readBlendShapes<MeshShape>(src, formPool, paramIdByUuid, shared, (f) => {
      const absPos = fieldNumbers(f, 'positions', shared);
      if (!absPos) return null;
      return {
        deltas: deltaPositions(basePos, absPos),
        drawOrder: fieldFloat(f, 'drawOrder', shared, DEFAULT_DRAW_ORDER),
        opacity: fieldFloat(f, 'opacity', shared, 1),
        multiply: readColor(f, 'multiplyColor', shared) ?? { ...RGB_WHITE },
        screen: readColor(f, 'screenColor', shared) ?? { ...RGB_BLACK },
      };
    }, paramDefaultByUuid);

    const maskedBy: string[] = [];
    for (const ref of listChildren(src, 'clipGuidList', shared)) {
      const u = uuidOf(ref, shared);
      const mId = u ? drawableIdByUuid.get(u) : undefined;
      if (mId) maskedBy.push(mId);
    }

    const parentDeformerUuid = uuidOf(fieldNode(src, 'targetDeformerGuid', shared), shared);
    meshes.push({
      id,
      name: fieldText(src, 'localName', shared) ?? id,
      parent: parentDeformerUuid ? (deformerIdByUuid.get(parentDeformerUuid) ?? null) : null,
      blend: tokenToColorBlend(fieldEnum(src, 'colorComposition', shared)),
      alphaBlend: tokenToAlphaBlend(fieldEnum(src, 'alphaComposition', shared)),
      maskedBy,
      invertMask: fieldBool(src, 'invertClippingMask', shared, false),
      geometry: basePos ? { positions: basePos, uvs, indices } : null,
      offsets,
      channels,
      drawOrder: staticDo,
      opacity: staticOp,
      multiply: staticMul,
      screen: staticScr,
      culling: fieldBool(src, 'culling', shared, false),
      visible: fieldBool(src, 'isVisible', shared, true),
      selectable: !fieldBool(src, 'isLocked', shared, false),
      textureSource: null,
      page: pageIdx,
      tile: tileId,
      shapes,
      userData: fieldText(src, 'userData', shared) ?? '',
    });
    const meshPaths = readDeformPathsForMesh(src, id, shared, losses);
    if (meshPaths.length > 0) project.authoring.paths.push(...meshPaths);
  }
  project.meshes = meshes;
  project.textures.uvsAddressPages = anySamplesAtlasPage;

  // 7) 补齐 rootChildren（避免只挂在变形器下的孤立网格丢失）。
  const rootChildren = resolveOrgChildren(rootPartNode);
  const placed = new Set<string>();
  for (const ch of rootChildren) if (ch.kind === 'mesh') placed.add(ch.id);
  for (const p of parts) {
    for (const ch of p.children) if (ch.kind === 'mesh') placed.add(ch.id);
  }
  for (const m of meshes) {
    if (!placed.has(m.id)) rootChildren.push({ kind: 'mesh', id: m.id });
  }
  project.rootChildren = rootChildren;

  // 8) Glue 解码
  const affecterSet = derefNode(childByField(modelNode, 'affecterSourceSet'), shared);
  const glues: Glue[] = [];
  if (affecterSet) {
    for (const raw of listChildren(affecterSet, '_sources', shared)) {
      const g = derefNode(raw, shared);
      if (!g || g.tag !== 'CGlueSource') continue;
      const meshAUuid = uuidOf(fieldNode(g, 'targetArtMeshA_guid', shared), shared);
      const meshBUuid = uuidOf(fieldNode(g, 'targetArtMeshB_guid', shared), shared);
      const meshA = meshAUuid ? drawableIdByUuid.get(meshAUuid) : undefined;
      const meshB = meshBUuid ? drawableIdByUuid.get(meshBUuid) : undefined;
      if (!meshA || !meshB) continue;
      const weights = fieldNumbers(g, 'weights', shared) ?? [];
      const uids = fieldNumbers(g, 'bindVertexUids', shared) ?? [];
      const uidMapA = uidToIndexByMeshId.get(meshA);
      const uidMapB = uidToIndexByMeshId.get(meshB);
      if (!uidMapA || !uidMapB) continue;
      const pairCount = Math.floor(Math.min(weights.length, uids.length) / 2);
      const pairs: GluePair[] = [];
      for (let i = 0; i < pairCount; i++) {
        const a = uidMapA.get(Math.trunc(uids[i * 2]!));
        const b = uidMapB.get(Math.trunc(uids[i * 2 + 1]!));
        if (a === undefined || b === undefined) continue;
        pairs.push({ a, b, weightA: weights[i * 2]!, weightB: weights[i * 2 + 1]! });
      }
      const formPool = buildFormPool(g, shared);
      const grid = readGrid(g, formPool, paramIdByUuid, shared, (f) => fieldFloat(f, 'intensity', shared, 1));
      const staticIntensity = grid?.cells[0]?.form ?? 1;
      const channels: Channels = {};
      if (grid && grid.axes.length > 0 && grid.cells.length > 0) {
        const iG = compactChannelGrid(
          grid.axes,
          grid.cells.map((c) => ({ coordinate: c.coordinate, value: { kind: 'scalar', value: c.form } })),
          { kind: 'scalar', value: staticIntensity },
        );
        if (iG) channels.GLUE_INTENSITY = iG;
      }
      glues.push({
        id: idStrOf(fieldNode(g, 'id', shared), shared),
        meshA,
        meshB,
        pairs,
        channels,
        intensity: staticIntensity,
      });
    }
  }
  project.glues = glues;

  // 9) 物理设置解码
  const physicsSet = derefNode(childByField(modelNode, 'physicsSettingsSourceSet'), shared);
  const physicsGroups: PhysicsGroup[] = [];
  let physicsFps: number | null = null;
  if (physicsSet) {
    const fpsRaw = fieldText(physicsSet, 'settingFPS', shared);
    if (fpsRaw !== undefined && fpsRaw !== '') {
      const fpsVal = Number(fpsRaw);
      if (Number.isFinite(fpsVal) && fpsVal > 0) physicsFps = fpsVal;
    }
    for (const raw of listChildren(physicsSet, '_sourceCubismPhysics', shared)) {
      const ps = derefNode(raw, shared);
      if (!ps) continue;
      const pId = idStrOf(fieldNode(ps, 'id', shared), shared) ?? uuidOf(fieldNode(ps, 'guid', shared), shared) ?? `Physics_${physicsGroups.length}`;
      const pName = fieldText(ps, 'name', shared) ?? pId;
      const inputs: PhysicsInput[] = [];
      for (const rawIn of listChildren(ps, 'inputs', shared)) {
        const inp = derefNode(rawIn, shared);
        if (!inp) continue;
        const paramUuid = uuidOf(fieldNode(inp, 'source', shared), shared);
        const paramId = paramUuid ? paramIdByUuid.get(paramUuid) : undefined;
        if (!paramId) continue;
        inputs.push({
          parameter: paramId,
          weight: fieldFloat(inp, 'weight', shared, 0),
          source: fieldEnum(inp, 'type', shared) === 'SRC_TO_X' ? 'X' : 'ANGLE',
          reflect: fieldBool(inp, 'isReverse', shared, false),
        });
      }
      const outputs: PhysicsOutput[] = [];
      for (const rawOut of listChildren(ps, 'outputs', shared)) {
        const out = derefNode(rawOut, shared);
        if (!out) continue;
        const paramUuid = uuidOf(fieldNode(out, 'destination', shared), shared);
        const paramId = paramUuid ? paramIdByUuid.get(paramUuid) : undefined;
        if (!paramId) continue;
        const isX = fieldEnum(out, 'type', shared) === 'SRC_TO_X';
        const tr = derefNode(fieldNode(out, 'translationScale', shared), shared);
        const scale = isX ? fieldFloat(tr, 'x', shared, 0) : fieldFloat(out, 'angleScale', shared, 0);
        outputs.push({
          parameter: paramId,
          vertex: fieldInt(out, 'vertexIndex', shared, 1),
          scale,
          weight: fieldFloat(out, 'weight', shared, 0),
          source: isX ? 'X' : 'ANGLE',
          reflect: fieldBool(out, 'isReverse', shared, false),
        });
      }
      const rawVerts = listChildren(ps, 'vertices', shared).map((n) => derefNode(n, shared)).filter((n): n is Cmo3XmlNode => Boolean(n));
      const segments: PhysicsSegment[] = [];
      let prevY = rawVerts[0] ? fieldFloat(derefNode(fieldNode(rawVerts[0], 'position', shared), shared), 'y', shared, 0) : 0;
      for (let vi = 1; vi < rawVerts.length; vi++) {
        const v = rawVerts[vi]!;
        const y = fieldFloat(derefNode(fieldNode(v, 'position', shared), shared), 'y', shared, prevY);
        const radius = fieldFloat(v, 'radius', shared, 0);
        segments.push({
          length: radius > 0 ? radius : Math.max(0, y - prevY),
          mobility: fieldFloat(v, 'mobility', shared, 1),
          delay: fieldFloat(v, 'delay', shared, 1),
          acceleration: fieldFloat(v, 'acceleration', shared, 1),
        });
        prevY = y;
      }
      physicsGroups.push({
        id: pId,
        name: pName,
        inputs,
        outputs,
        segments,
        normalization: {
          positionMin: fieldFloat(ps, 'normalizedPositionValueMin', shared, -10),
          positionDefault: fieldFloat(ps, 'normalizedPositionDefaultValue', shared, 0),
          positionMax: fieldFloat(ps, 'normalizedPositionValueMax', shared, 10),
          angleMin: fieldFloat(ps, 'normalizedAngleValueMin', shared, -10),
          angleDefault: fieldFloat(ps, 'normalizedAngleDefaultValue', shared, 0),
          angleMax: fieldFloat(ps, 'normalizedAngleValueMax', shared, 10),
        },
      });
    }
  }
  project.physics = { groups: physicsGroups, fps: physicsFps };

  // 10) 显式记录未支持顶层块，不再静默丢弃。
  const motionSync = derefNode(fieldNode(modelNode, 'motionSyncSettingsSet', shared), shared);
  if (motionSync && listChildren(motionSync, '_settingSourceSetMotionSync', shared).length > 0) {
    losses.push({ code: 'MOTIONSYNC_UNSUPPORTED', message: '.cmo3 含 MotionSync 音频口型配置，当前编辑器暂未导入' });
  }
  const stateSets = derefNode(fieldNode(modelNode, 'modelStateSetSet', shared), shared);
  if (stateSets && listChildren(stateSets, '_modelStateSets', shared).length > 0) {
    losses.push({ code: 'MODEL_STATE_SET_UNSUPPORTED', message: '.cmo3 含 ModelStateSet 状态集，当前编辑器暂未导入' });
  }

  // 11) 派生 renderRoot，使 evaluateProject 可直接求值。
  project.renderRoot = deriveRenderRoot(project);

  return { project, images, fileFormatVersion, losses };
}
