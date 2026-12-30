/**
 * CMO3 共享对象池构建器与纹理/图层图像链读写助手。
 *
 * 从 cmo3-writer.ts / cmo3-reader.ts 拆分以控制单文件长度：
 * 集中管理 xs.id / xs.idx / xs.ref 对象池提升，以及 CTextureManager 下的
 * CTextureAtlas、GTexture2D、CModelImage、CLayeredImage、CLayer 结构构建与解析。
 */

import type {
  ArtMesh,
  SourceFile,
  SourceLayer,
  TextureTile,
  Textures,
} from '../../core/model';
import type { CaffEntry } from '../caff/types';
import {
  buildModelImageFilterEnv,
  buildSharedFilterWeb,
  mintImageIcon,
} from './filter-web';
import { supportsV54Classes } from './pi-tables';
import {
  buildTileToCanvasAffine,
  cropRgbaRect,
  decodePngRgba,
  encodePngRgba,
  fitSquareIconRgba,
  makeBlankIconPng,
  uvPatchRect,
  type Affine2D,
} from './png-crop';
import type { Cmo3PageInput, Cmo3WriteOptions } from './types';
import { xmlNode, type Cmo3XmlNode } from './xml-codec';
export { parseTextureWeb, type ParsedTextureWeb } from './texture-chain-reader';

/** 确定性/随机 UUID 生成：优先使用 crypto.randomUUID。 */
export function mintUuid(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  const hex = (): string => Math.floor(Math.random() * 0x10000).toString(16).padStart(4, '0');
  return `${hex()}${hex()}-${hex()}-4${hex().slice(1)}-${((8 + Math.floor(Math.random() * 4)).toString(16))}${hex().slice(1)}-${hex()}${hex()}${hex()}`;
}

/** 维护 `<shared>` 对象池与 `xs.id` / `xs.idx` 分配器。 */
export class SharedPool {
  readonly defs: Cmo3XmlNode[] = [];
  private nextId = 0;
  private nextIdx = 0;

  /** 将节点注册进 `<shared>` 并赋予唯一 `xs.id` / `xs.idx`，返回该 `xs.id`。 */
  hoist(node: Cmo3XmlNode): string {
    const existing = node.attrs['xs.id'];
    if (existing !== undefined) return existing;
    delete node.attrs['xs.n'];
    const id = `#${this.nextId++}`;
    node.attrs['xs.id'] = id;
    node.attrs['xs.idx'] = String(this.nextIdx++);
    this.defs.push(node);
    return id;
  }

  /** 创建指向 `<shared>` 池条目的 `xs.ref` 引用节点。 */
  ref(tag: string, fieldName: string | null, id: string): Cmo3XmlNode {
    const attrs: Record<string, string> = {};
    if (fieldName !== null) attrs['xs.n'] = fieldName;
    attrs['xs.ref'] = id;
    return xmlNode(tag, attrs);
  }

  /** 分配并提升 `*Guid` 节点，返回 `{ uuid, refId, tag }`。 */
  mintGuid(tag: string, note = '(no debug info)', fixedUuid?: string): { uuid: string; refId: string; tag: string } {
    const uuid = fixedUuid ?? mintUuid();
    const refId = this.hoist(xmlNode(tag, { uuid, note }));
    return { uuid, refId, tag };
  }

  /** 分配并提升 `*Id` 节点，返回 `refId`。 */
  mintId(tag: string, idstr: string): string {
    return this.hoist(xmlNode(tag, { idstr }));
  }
}

/** 写入侧为每页与每 tile 生成的纹理绑定结果。 */
export interface BuiltTextureWeb {
  textureManager: Cmo3XmlNode;
  pageTextureRefIds: string[];
  pageAtlasGuidRefIds: string[];
  tileModelImageGuidRefIds: Map<string, string>;
  tileIconPaths: Map<string, { icon16: string; icon32: string }>;
  pageIconPaths: Array<{ icon16: string; icon32: string }>;
  modelIconPaths: { icon64: string; icon32: string; icon16: string };
  pngEntries: CaffEntry[];
}

const IDENTITY_AFFINE: Affine2D = { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 0 };

function makeAffine(fieldName: string, a: Affine2D = IDENTITY_AFFINE): Cmo3XmlNode {
  return xmlNode('CAffine', {
    'xs.n': fieldName,
    m00: String(a.m00),
    m01: String(a.m01),
    m02: String(a.m02),
    m10: String(a.m10),
    m11: String(a.m11),
    m12: String(a.m12),
  });
}

function makeImageResource(
  width: number,
  height: number,
  archivePath: string,
  byteSize: number,
  fieldName?: string,
): Cmo3XmlNode {
  const attrs: Record<string, string> = {};
  if (fieldName) attrs['xs.n'] = fieldName;
  attrs.width = String(Math.max(1, Math.round(width)));
  attrs.height = String(Math.max(1, Math.round(height)));
  attrs.type = 'INT_ARGB';
  attrs.imageFileBuf_size = String(byteSize);
  attrs.previewFileBuf_size = '0';
  return xmlNode('CImageResource', attrs, [
    xmlNode('file', { 'xs.n': 'imageFileBuf', path: archivePath }),
  ]);
}

/** 按官方 64 像素对齐填充比构造 CCachedImageManager，防止 Editor 采样拉伸贴图。 */
function makeCachedImageManager(
  pool: SharedPool,
  imageResourceRefId: string,
  rawWidth: number,
  rawHeight: number,
): Cmo3XmlNode {
  const w = Math.max(1, Math.round(rawWidth));
  const h = Math.max(1, Math.round(rawHeight));
  const padW = Math.ceil(w / 64) * 64;
  const padH = Math.ceil(h / 64) * 64;
  return xmlNode('CCachedImageManager', { 'xs.n': 'cachedImageManager' }, [
    xmlNode('CachedImageType', { 'xs.n': 'defaultCacheType', v: 'SCALE_1' }),
    pool.ref('CImageResource', 'rawImage', imageResourceRefId),
    xmlNode('array_list', { 'xs.n': 'cachedImages', count: '1' }, [
      xmlNode('CCachedImage', undefined, [
        pool.ref('CImageResource', '_cachedImageResource', imageResourceRefId),
        xmlNode('b', { 'xs.n': 'isSharedImage' }, undefined, 'true'),
        xmlNode('CSize', { 'xs.n': 'rawImageSize', width: String(w), height: String(h) }),
        xmlNode('i', { 'xs.n': 'reductionRatio' }, undefined, '1'),
        xmlNode('i', { 'xs.n': 'mipmapLevel' }, undefined, '64'),
        xmlNode('b', { 'xs.n': 'hasMargin' }, undefined, 'false'),
        xmlNode('b', { 'xs.n': 'isCleaned' }, undefined, 'false'),
        makeAffine('transformRawImageToCachedImage', {
          m00: w / padW,
          m01: 0,
          m02: 0,
          m10: 0,
          m11: h / padH,
          m12: 0,
        }),
      ]),
    ]),
    xmlNode('i', { 'xs.n': 'requiredMipmapLevel' }, undefined, '64'),
  ]);
}

function makeGTexture2D(
  pool: SharedPool,
  name: string,
  imageResourceRefId: string,
): string {
  const guid = pool.mintGuid('GTextureGuid');
  const texNode = xmlNode('GTexture2D', undefined, []);
  const texRefId = pool.hoist(texNode);
  texNode.children.push(
    xmlNode('GTexture', { 'xs.n': 'super' }, [
      xmlNode('s', { 'xs.n': 'name' }, undefined, name),
      xmlNode('WrapMode', { 'xs.n': 'wrapMode', v: 'CLAMP_TO_BORDER' }),
      xmlNode('FilterMode', { 'xs.n': 'filterMode' }, [
        xmlNode('MinFilter', { 'xs.n': 'minFilter', v: 'LINEAR_MIPMAP_LINEAR' }),
        xmlNode('MagFilter', { 'xs.n': 'magFilter', v: 'LINEAR' }),
        pool.ref('GTexture2D', 'owner', texRefId),
      ]),
      pool.ref('GTextureGuid', 'guid', guid.refId),
      xmlNode('Anisotropy', { 'xs.n': 'anisotropy', v: 'ON' }),
    ]),
    pool.ref('CImageResource', 'srcImageResource', imageResourceRefId),
    makeAffine('transformImageResource01toLogical01'),
    xmlNode('i', { 'xs.n': 'mipmapLevel' }, undefined, '64'),
    xmlNode('b', { 'xs.n': 'isPremultiplied' }, undefined, 'true'),
  );
  return texRefId;
}

/** 构造 `CTextureManager` 与全部图集页/ModelImage/CLayeredImage/FilterWeb 共享节点。 */
export function buildTextureWeb(
  pool: SharedPool,
  textures: Textures,
  sources: readonly SourceFile[],
  rendersFromSourceLayers: boolean,
  canvasWidth: number,
  canvasHeight: number,
  pages: readonly Cmo3PageInput[],
  fileFormatVersion: string,
  meshes: readonly ArtMesh[],
  meshPageFitById: ReadonlyMap<string, Affine2D>,
  opts?: Cmo3WriteOptions,
): BuiltTextureWeb {
  const pngEntries: CaffEntry[] = [];
  const includeAutoLock = supportsV54Classes(fileFormatVersion);
  const nowMs = Date.now();
  let imageSeq = -1;
  let iconSeq = -1;
  const nextImagePath = (): string => {
    const idx = imageSeq++;
    return idx < 0 ? 'imageFileBuf.png' : `imageFileBuf_${idx}.png`;
  };
  const nextIconPath = (): string => {
    const idx = iconSeq++;
    return idx < 0 ? 'image.png' : `image_${idx}.png`;
  };
  const pushPng = (path: string, content: Uint8Array): string => {
    // 官方 Cubism Editor 写出 .cmo3 时所有嵌入式 PNG 均设 obfuscated=true。
    pngEntries.push({ path, tag: '', content, compression: 'raw', obfuscated: true });
    return path;
  };
  const pushIcon = (png: Uint8Array): string => pushPng(nextIconPath(), png);

  const blank16Path = pushIcon(makeBlankIconPng(16));
  const blank32Path = pushIcon(makeBlankIconPng(32));
  const blank64Path = pushIcon(makeBlankIconPng(64));
  const previewRaw = opts?.previewPng ? decodePngRgba(opts.previewPng) : null;
  const modelIconPaths = previewRaw
    ? {
        icon64: pushIcon(encodePngRgba(fitSquareIconRgba(previewRaw, 64))),
        icon32: pushIcon(encodePngRgba(fitSquareIconRgba(previewRaw, 32))),
        icon16: pushIcon(encodePngRgba(fitSquareIconRgba(previewRaw, 16))),
      }
    : { icon64: blank64Path, icon32: blank32Path, icon16: blank16Path };

  const blankLayerPng = makeBlankIconPng(1);
  const blankLayerPath = pushPng(nextImagePath(), blankLayerPng);
  const blankLayerResRefId = pool.hoist(makeImageResource(1, 1, blankLayerPath, blankLayerPng.byteLength));
  const filterCommons = buildSharedFilterWeb(pool);

  const pagePaths: string[] = [];
  const pageResourceRefIds: string[] = [];
  const pageTextureRefIds: string[] = [];
  const pageAtlasRefIds: string[] = [];
  const pageAtlasGuidRefIds: string[] = [];
  const pageModelImageEntries: Cmo3XmlNode[][] = [];
  const pageIconPaths: Array<{ icon16: string; icon32: string }> = [];

  for (let pIdx = 0; pIdx < pages.length; pIdx++) {
    const page = pages[pIdx]!;
    const path = pushPng(nextImagePath(), page.png);
    pagePaths.push(path);
    const resRefId = pool.hoist(makeImageResource(page.width, page.height, path, page.png.byteLength));
    pageResourceRefIds.push(resRefId);
    pageTextureRefIds.push(makeGTexture2D(pool, `TextureAtlas${pIdx + 1}`, resRefId));
    const atlasGuid = pool.mintGuid('CTextureAtlasGuid', `atlas_${pIdx}`);
    pageAtlasGuidRefIds.push(atlasGuid.refId);
    pageModelImageEntries.push([]);
    pageAtlasRefIds.push(pool.hoist(xmlNode('CTextureAtlas', undefined, [])));
    pageIconPaths.push({ icon16: blank16Path, icon32: blank32Path });
  }

  const sharedBlendRefId = pool.hoist(xmlNode('CBlend_Normal'));
  const sharedOptionsRefId = pool.hoist(xmlNode('hash_map', { count: '0', keyType: 'string' }));
  const layeredImageRefIds: string[] = [];
  const layeredImageGuidBySourceId = new Map<string, string>();
  const layeredImageWrapperNodes: Cmo3XmlNode[] = [];
  const layerMetaBySourceAndKey = new Map<
    string,
    { docGuidRefId: string; layerRefId: string; node: Cmo3XmlNode; wired: boolean }
  >();
  const synthDocs = new Map<
    number,
    {
      docGuidRefId: string;
      layeredRefId: string;
      rootGroupRefId: string;
      layeredNode: Cmo3XmlNode;
      rootGroupNode: Cmo3XmlNode;
      rootChildrenRefs: Cmo3XmlNode[];
      allLayerRefs: Cmo3XmlNode[];
    }
  >();

  const makeLayerNode = (
    name: string,
    memo: string,
    visible: boolean,
    layeredRefId: string,
    rootGroupRefId: string,
    resRefId: string,
    rect: { x: number; y: number; w: number; h: number },
    i16Path: string,
    i64Path: string,
  ): { layerRefId: string; layerNode: Cmo3XmlNode } => {
    const layerGuid = pool.mintGuid('CLayerGuid', name);
    const layerNode = xmlNode('CLayer', undefined, []);
    const layerRefId = pool.hoist(layerNode);
    layerNode.children.push(
      xmlNode('ACImageLayer', { 'xs.n': 'super' }, [
        xmlNode('ACLayerEntry', { 'xs.n': 'super' }, [
          xmlNode('s', { 'xs.n': 'name' }, undefined, name),
          xmlNode('s', { 'xs.n': 'memo' }, undefined, memo),
          xmlNode('b', { 'xs.n': 'isVisible' }, undefined, String(visible)),
          xmlNode('b', { 'xs.n': 'isClipping' }, undefined, 'false'),
          pool.ref('CBlend_Normal', 'blend', sharedBlendRefId),
          pool.ref('CLayerGuid', 'guid', layerGuid.refId),
          pool.ref('CLayerGroup', 'group', rootGroupRefId),
          xmlNode('i', { 'xs.n': 'opacity255' }, undefined, '255'),
          xmlNode('b', { 'xs.n': 'isTransparencyShapesLayer' }, undefined, 'true'),
          pool.ref('hash_map', '_optionOfIOption', sharedOptionsRefId),
          pool.ref('CLayeredImage', '_layeredImage', layeredRefId),
        ]),
      ]),
      pool.ref('CImageResource', 'imageResource', resRefId),
      xmlNode('CRect', { 'xs.n': 'boundsOnImageDoc' }, [
        xmlNode('i', { 'xs.n': 'x' }, undefined, String(Math.round(rect.x))),
        xmlNode('i', { 'xs.n': 'y' }, undefined, String(Math.round(rect.y))),
        xmlNode('i', { 'xs.n': 'width' }, undefined, String(Math.max(1, Math.round(rect.w)))),
        xmlNode('i', { 'xs.n': 'height' }, undefined, String(Math.max(1, Math.round(rect.h)))),
      ]),
      xmlNode('CLayerIdentifier', { 'xs.n': 'layerIdentifier' }, [
        xmlNode('s', { 'xs.n': 'layerName' }, undefined, name),
        xmlNode('null', { 'xs.n': 'layerId' }),
        xmlNode('i', { 'xs.n': 'layerIdValue_testImpl' }, undefined, '-1'),
      ]),
      mintImageIcon(pool, 'icon16', 16, i16Path),
      mintImageIcon(pool, 'icon64', 64, i64Path),
      xmlNode('linked_map', { 'xs.n': 'layerInfo', count: '0', keyType: 'string' }),
      pool.ref('hash_map', '_optionOfIOption', sharedOptionsRefId),
    );
    return { layerRefId, layerNode };
  };

  const populateLayerGroup = (
    groupNode: Cmo3XmlNode,
    groupName: string,
    parentGroupRefId: string | null,
    layeredRefId: string,
    childrenRefs: Cmo3XmlNode[],
    guidKey: string,
  ): void => {
    const groupGuid = pool.mintGuid('CLayerGuid', guidKey);
    groupNode.children.push(
      xmlNode('ACLayerGroup', { 'xs.n': 'super' }, [
        xmlNode('ACLayerEntry', { 'xs.n': 'super' }, [
          xmlNode('s', { 'xs.n': 'name' }, undefined, groupName),
          xmlNode('s', { 'xs.n': 'memo' }),
          xmlNode('b', { 'xs.n': 'isVisible' }, undefined, 'true'),
          xmlNode('b', { 'xs.n': 'isClipping' }, undefined, 'false'),
          pool.ref('CBlend_Normal', 'blend', sharedBlendRefId),
          pool.ref('CLayerGuid', 'guid', groupGuid.refId),
          parentGroupRefId ? pool.ref('CLayerGroup', 'group', parentGroupRefId) : xmlNode('null', { 'xs.n': 'group' }),
          xmlNode('i', { 'xs.n': 'opacity255' }, undefined, '255'),
          xmlNode('b', { 'xs.n': 'isTransparencyShapesLayer' }, undefined, 'true'),
          pool.ref('hash_map', '_optionOfIOption', sharedOptionsRefId),
          pool.ref('CLayeredImage', '_layeredImage', layeredRefId),
        ]),
        xmlNode('carray_list', { 'xs.n': '_children', count: String(childrenRefs.length) }, childrenRefs),
      ]),
      xmlNode('CLayerIdentifier', { 'xs.n': 'layerIdentifier' }, [
        xmlNode('s', { 'xs.n': 'layerName' }, undefined, groupName),
        xmlNode('null', { 'xs.n': 'layerId' }),
        xmlNode('i', { 'xs.n': 'layerIdValue_testImpl' }, undefined, '-1'),
      ]),
    );
  };

  const finalizeLayeredImage = (
    layeredNode: Cmo3XmlNode,
    layeredRefId: string,
    docGuidRefId: string,
    sourceName: string,
    sourcePath: string | null,
    docW: number,
    docH: number,
    lastModified: number | null | undefined,
    rootGroupNode: Cmo3XmlNode,
    rootGroupRefId: string,
    rootChildrenRefs: Cmo3XmlNode[],
    allLayerRefs: Cmo3XmlNode[],
  ): void => {
    populateLayerGroup(rootGroupNode, 'Root', null, layeredRefId, rootChildrenRefs, `${sourceName}:root`);
    const ts = lastModified ?? nowMs;
    layeredNode.children.push(
      xmlNode('s', { 'xs.n': 'name' }, undefined, sourceName),
      xmlNode('s', { 'xs.n': 'memo' }),
      xmlNode('i', { 'xs.n': 'width' }, undefined, String(Math.max(1, Math.round(docW)))),
      xmlNode('i', { 'xs.n': 'height' }, undefined, String(Math.max(1, Math.round(docH)))),
      sourcePath ? xmlNode('file', { 'xs.n': 'psdFile' }, undefined, sourcePath) : xmlNode('null', { 'xs.n': 'psdFile' }),
      xmlNode('s', { 'xs.n': 'description' }),
      pool.ref('CLayeredImageGuid', 'guid', docGuidRefId),
      xmlNode('null', { 'xs.n': 'psdBytes' }),
      xmlNode('l', { 'xs.n': 'psdFileLastModified' }, undefined, String(ts)),
      pool.ref('CLayerGroup', '_rootLayer', rootGroupRefId),
      xmlNode('LayerSet', { 'xs.n': 'layerSet' }, [
        pool.ref('CLayeredImage', '_layeredImage', layeredRefId),
        xmlNode('carray_list', { 'xs.n': '_layerEntryList', count: String(allLayerRefs.length) }, allLayerRefs),
      ]),
      xmlNode('null', { 'xs.n': 'icon16' }),
      xmlNode('null', { 'xs.n': 'icon64' }),
    );
    layeredImageWrapperNodes.push(
      xmlNode('LayeredImageWrapper', undefined, [
        pool.ref('CLayeredImage', 'image', layeredRefId),
        xmlNode('l', { 'xs.n': 'importedTimeMSec' }, undefined, String(ts)),
        xmlNode('l', { 'xs.n': 'lastModifiedTimeMSec' }, undefined, String(ts)),
        xmlNode('b', { 'xs.n': 'isReplaced' }, undefined, 'false'),
      ]),
    );
  };

  for (const src of sources) {
    const docGuid = pool.mintGuid('CLayeredImageGuid', src.id);
    layeredImageGuidBySourceId.set(src.id, docGuid.refId);
    layeredImageRefIds.push(docGuid.refId);
    const layeredNode = xmlNode('CLayeredImage', undefined, []);
    const layeredRefId = pool.hoist(layeredNode);
    const rootGroupNode = xmlNode('CLayerGroup', undefined, []);
    const rootGroupRefId = pool.hoist(rootGroupNode);
    const rootChildrenRefs: Cmo3XmlNode[] = [];
    const allLayerRefs: Cmo3XmlNode[] = [pool.ref('CLayerGroup', null, rootGroupRefId)];
    type GroupRec = { refId: string; node: Cmo3XmlNode; name: string; parentRefId: string | null; childrenRefs: Cmo3XmlNode[]; guidKey: string };
    const groupByPath = new Map<string, GroupRec>([
      ['', { refId: rootGroupRefId, node: rootGroupNode, name: 'Root', parentRefId: null, childrenRefs: rootChildrenRefs, guidKey: `${src.id}:root` }],
    ]);
    const subGroups: GroupRec[] = [];
    const ensureGroup = (groupPath: string): GroupRec => {
      const segments = groupPath.split('/').map((s) => s.trim()).filter(Boolean);
      let parent = groupByPath.get('')!;
      let cum = '';
      for (const seg of segments) {
        cum = cum ? `${cum}/${seg}` : seg;
        let cur = groupByPath.get(cum);
        if (!cur) {
          const node = xmlNode('CLayerGroup', undefined, []);
          const refId = pool.hoist(node);
          cur = { refId, node, name: seg, parentRefId: parent.refId, childrenRefs: [], guidKey: `${src.id}:group:${cum}` };
          groupByPath.set(cum, cur);
          subGroups.push(cur);
          parent.childrenRefs.push(pool.ref('CLayerGroup', null, refId));
          allLayerRefs.push(pool.ref('CLayerGroup', null, refId));
        }
        parent = cur;
      }
      return parent;
    };
    for (const layer of src.layers as readonly SourceLayer[]) {
      const parentGroup = layer.groupPath ? ensureGroup(layer.groupPath) : groupByPath.get('')!;
      const { layerRefId, layerNode } = makeLayerNode(
        layer.name,
        '',
        layer.visible,
        layeredRefId,
        parentGroup.refId,
        blankLayerResRefId,
        { x: layer.left, y: layer.top, w: layer.width, h: layer.height },
        blank16Path,
        blank64Path,
      );
      parentGroup.childrenRefs.push(pool.ref('CLayer', null, layerRefId));
      allLayerRefs.push(pool.ref('CLayer', null, layerRefId));
      layerMetaBySourceAndKey.set(`${src.id}::${layer.key}`, {
        docGuidRefId: docGuid.refId,
        layerRefId,
        node: layerNode,
        wired: false,
      });
    }
    for (const sg of subGroups) {
      populateLayerGroup(sg.node, sg.name, sg.parentRefId, layeredRefId, sg.childrenRefs, sg.guidKey);
    }
    finalizeLayeredImage(
      layeredNode,
      layeredRefId,
      docGuid.refId,
      src.name,
      src.path,
      canvasWidth,
      canvasHeight,
      src.lastModified,
      rootGroupNode,
      rootGroupRefId,
      rootChildrenRefs,
      allLayerRefs,
    );
  }

  // 为每张 tile 查找对应网格以计算真实的图集->画布变换及兜底 UV 裁切框。
  const firstMeshByTileId = new Map<string, ArtMesh>();
  for (const m of meshes) {
    if (m.tile && !firstMeshByTileId.has(m.tile)) firstMeshByTileId.set(m.tile, m);
  }

  const ensureSynthDoc = (pageIdx: number) => {
    const existing = synthDocs.get(pageIdx);
    if (existing) return existing;
    const docGuid = pool.mintGuid('CLayeredImageGuid', `synth_page_${pageIdx}`);
    const layeredNode = xmlNode('CLayeredImage', undefined, []);
    const layeredRefId = pool.hoist(layeredNode);
    const rootGroupNode = xmlNode('CLayerGroup', undefined, []);
    const rootGroupRefId = pool.hoist(rootGroupNode);
    const rec = {
      docGuidRefId: docGuid.refId,
      layeredRefId,
      rootGroupRefId,
      layeredNode,
      rootGroupNode,
      rootChildrenRefs: [] as Cmo3XmlNode[],
      allLayerRefs: [pool.ref('CLayerGroup', null, rootGroupRefId)] as Cmo3XmlNode[],
    };
    layeredImageRefIds.push(docGuid.refId);
    synthDocs.set(pageIdx, rec);
    return rec;
  };

  const tileModelImageGuidRefIds = new Map<string, string>();
  const tileIconPaths = new Map<string, { icon16: string; icon32: string }>();
  const modelImageGroupNode = xmlNode('CModelImageGroup', undefined, []);
  const modelImageGroupRefId = textures.tiles.length > 0 ? pool.hoist(modelImageGroupNode) : null;
  const modelImageNodes: Cmo3XmlNode[] = [];

  type TileAssets = {
    tileResRefId: string;
    tileW: number;
    tileH: number;
    i16Path: string;
    i32Path: string;
    i64Path: string;
  };
  type TileCropJob = {
    tileId: string;
    cropX: number;
    cropY: number;
    cw: number;
    ch: number;
    rotation: number;
    scaleX: number;
    scaleY: number;
  };
  const tileAssetsById = new Map<string, TileAssets>();
  const tileCropJobsByPage = new Map<number, TileCropJob[]>();
  const tilePlanById = new Map<string, { pageIdx: number; cropX: number; cropY: number; meshForTile: ArtMesh | undefined }>();

  for (let i = 0; i < textures.tiles.length; i++) {
    const tile: TextureTile = textures.tiles[i]!;
    const meshForTile = firstMeshByTileId.get(tile.id);
    const pageIdx =
      tile.placement && tile.placement.page >= 0 && tile.placement.page < pages.length
        ? tile.placement.page
        : meshForTile && meshForTile.page >= 0 && meshForTile.page < pages.length
          ? meshForTile.page
          : 0;
    const pageObj = pages[pageIdx];
    const pl = tile.placement;
    const uvRect =
      !pl && pageObj && meshForTile?.geometry
        ? uvPatchRect(meshForTile.geometry.uvs, pageObj.width, pageObj.height)
        : null;
    const cropX = pl ? pl.x : (uvRect?.[0] ?? 0);
    const cropY = pl ? pl.y : (uvRect?.[1] ?? 0);
    tilePlanById.set(tile.id, { pageIdx, cropX, cropY, meshForTile });

    const explicitPng = opts?.tilePngs?.[tile.id];
    if (explicitPng !== undefined) {
      const explicitRaw = decodePngRgba(explicitPng);
      if (!explicitRaw) {
        throw new Error(`显式传入的图层 PNG "${tile.id}" 解码失败（须为合法 8-bit 非隔行 PNG，且尺寸不超过 16384×16384）`);
      }
      const tilePath = pushPng(nextImagePath(), explicitPng);
      tileAssetsById.set(tile.id, {
        tileResRefId: pool.hoist(makeImageResource(explicitRaw.width, explicitRaw.height, tilePath, explicitPng.byteLength)),
        tileW: explicitRaw.width,
        tileH: explicitRaw.height,
        i16Path: pushIcon(encodePngRgba(fitSquareIconRgba(explicitRaw, 16))),
        i32Path: pushIcon(encodePngRgba(fitSquareIconRgba(explicitRaw, 32))),
        i64Path: pushIcon(encodePngRgba(fitSquareIconRgba(explicitRaw, 64))),
      });
    } else if (pageObj) {
      const jobs = tileCropJobsByPage.get(pageIdx) ?? [];
      jobs.push({
        tileId: tile.id,
        cropX,
        cropY,
        cw: pl ? tile.width : (uvRect?.[2] ?? tile.width),
        ch: pl ? tile.height : (uvRect?.[3] ?? tile.height),
        rotation: pl?.rotation ?? 0,
        scaleX: pl?.scaleX ?? 1,
        scaleY: pl?.scaleY ?? 1,
      });
      tileCropJobsByPage.set(pageIdx, jobs);
    }
  }

  // 逐页解码并裁切后立即释放 4K RGBA 缓冲，避免多页同时驻留内存推高导出峰值 RSS。
  for (let pIdx = 0; pIdx < pages.length; pIdx++) {
    const jobs = tileCropJobsByPage.get(pIdx);
    if (!jobs || jobs.length === 0) continue;
    const page = pages[pIdx]!;
    const decoded = decodePngRgba(page.png);
    // 仅当 PNG 真实尺寸与声明页尺寸一致时切片（兼容单元测试中的 1×1 TINY_PNG 桩）。
    if (!decoded || decoded.width !== page.width || decoded.height !== page.height) continue;
    for (const job of jobs) {
      const cropped = cropRgbaRect(decoded, job.cropX, job.cropY, job.cw, job.ch, job.rotation, job.scaleX, job.scaleY);
      const croppedPng = encodePngRgba(cropped);
      const tilePath = pushPng(nextImagePath(), croppedPng);
      tileAssetsById.set(job.tileId, {
        tileResRefId: pool.hoist(makeImageResource(cropped.width, cropped.height, tilePath, croppedPng.byteLength)),
        tileW: cropped.width,
        tileH: cropped.height,
        i16Path: pushIcon(encodePngRgba(fitSquareIconRgba(cropped, 16))),
        i32Path: pushIcon(encodePngRgba(fitSquareIconRgba(cropped, 32))),
        i64Path: pushIcon(encodePngRgba(fitSquareIconRgba(cropped, 64))),
      });
    }
  }

  for (let i = 0; i < textures.tiles.length; i++) {
    const tile: TextureTile = textures.tiles[i]!;
    const miGuid = pool.mintGuid('CModelImageGuid', tile.id);
    tileModelImageGuidRefIds.set(tile.id, miGuid.refId);

    const plan = tilePlanById.get(tile.id)!;
    const { pageIdx, cropX, cropY, meshForTile } = plan;
    const pageFit = (meshForTile ? meshPageFitById.get(meshForTile.id) : undefined) ?? IDENTITY_AFFINE;
    const pl = tile.placement;
    const assets = tileAssetsById.get(tile.id) ?? {
      tileResRefId: blankLayerResRefId,
      tileW: 1,
      tileH: 1,
      i16Path: blank16Path,
      i32Path: blank32Path,
      i64Path: blank64Path,
    };
    const { tileResRefId, tileW, tileH, i16Path, i32Path, i64Path } = assets;
    tileIconPaths.set(tile.id, { icon16: i16Path, icon32: i32Path });

    // 计算 tile 在画布上的真实仿射与整数放置坐标，统一处理 ±90° 旋转与 placement scaleX/scaleY。
    const { matToCanvas, placeX, placeY } = buildTileToCanvasAffine(
      pageFit,
      cropX,
      cropY,
      tileW,
      tileH,
      pl?.rotation ?? 0,
      pl?.scaleX ?? 1,
      pl?.scaleY ?? 1,
    );

    // 关联真实源 CLayer；缺失或无 source 时挂入按页合成的 CLayeredImage。
    let docGuidRefId: string;
    let layerRefId: string;
    const hitLayer = tile.source ? layerMetaBySourceAndKey.get(`${tile.source.source}::${tile.source.layer}`) : undefined;
    if (hitLayer) {
      docGuidRefId = hitLayer.docGuidRefId;
      layerRefId = hitLayer.layerRefId;
      if (!hitLayer.wired) {
        hitLayer.wired = true;
        const replaceChild = (field: string, nextNode: Cmo3XmlNode) => {
          const idx = hitLayer.node.children.findIndex((c) => c.attrs['xs.n'] === field);
          if (idx >= 0) hitLayer.node.children[idx] = nextNode;
        };
        replaceChild('imageResource', pool.ref('CImageResource', 'imageResource', tileResRefId));
        replaceChild(
          'boundsOnImageDoc',
          xmlNode('CRect', { 'xs.n': 'boundsOnImageDoc' }, [
            xmlNode('i', { 'xs.n': 'x' }, undefined, String(placeX)),
            xmlNode('i', { 'xs.n': 'y' }, undefined, String(placeY)),
            xmlNode('i', { 'xs.n': 'width' }, undefined, String(tileW)),
            xmlNode('i', { 'xs.n': 'height' }, undefined, String(tileH)),
          ]),
        );
        replaceChild('icon16', mintImageIcon(pool, 'icon16', 16, i16Path));
        replaceChild('icon64', mintImageIcon(pool, 'icon64', 64, i64Path));
      }
    } else {
      const sd = ensureSynthDoc(pageIdx);
      const made = makeLayerNode(
        tile.name,
        '',
        true,
        sd.layeredRefId,
        sd.rootGroupRefId,
        tileResRefId,
        { x: placeX, y: placeY, w: tileW, h: tileH },
        i16Path,
        i64Path,
      );
      sd.rootChildrenRefs.push(pool.ref('CLayer', null, made.layerRefId));
      sd.allLayerRefs.push(pool.ref('CLayer', null, made.layerRefId));
      docGuidRefId = sd.docGuidRefId;
      layerRefId = made.layerRefId;
    }

    const miNode = xmlNode('CModelImage', { modelImageVersion: '0' }, [
      pool.ref('CModelImageGuid', 'guid', miGuid.refId),
      xmlNode('s', { 'xs.n': 'name' }, undefined, tile.name),
      pool.ref('ModelImageFilterSet', 'inputFilter', filterCommons.filterSetRefId),
      buildModelImageFilterEnv(pool, filterCommons, docGuidRefId, layerRefId, nowMs),
      pool.ref('CImageResource', '_filteredImage', tileResRefId),
      mintImageIcon(pool, 'icon16', 16, i16Path),
      makeAffine('_materialLocalToCanvasTransform', matToCanvas),
      pool.ref('CModelImageGroup', '_group', modelImageGroupRefId!),
      xmlNode('carray_list', { 'xs.n': 'linkedRawImageGuids', count: '1' }, [
        pool.ref('CLayeredImageGuid', null, docGuidRefId),
      ]),
      makeCachedImageManager(pool, tileResRefId, tileW, tileH),
      xmlNode('s', { 'xs.n': 'memo' }),
    ]);
    modelImageNodes.push(miNode);

    if (pl && pl.page >= 0 && pl.page < pageAtlasRefIds.length) {
      const entryChildren: Cmo3XmlNode[] = [
        pool.ref('CTextureAtlas', 'atlas', pageAtlasRefIds[pl.page]!),
        pool.ref('CModelImageGuid', 'modelImageGuid', miGuid.refId),
      ];
      if (includeAutoLock) {
        entryChildren.push(xmlNode('AutoLayoutLock', { 'xs.n': 'autoLayoutLock', v: 'NONE' }));
      }
      entryChildren.push(
        makeAffine('atlasLocalToCanvasTransform', pageFit),
        xmlNode('GTransform2', { 'xs.n': 'materialLocalToAtlasTransform' }, [
          xmlNode('GVector2', { 'xs.n': 'position' }, [
            xmlNode('f', { 'xs.n': 'x' }, undefined, String(pl.x)),
            xmlNode('f', { 'xs.n': 'y' }, undefined, String(pl.y)),
          ]),
          xmlNode('GVector2', { 'xs.n': 'scale' }, [
            xmlNode('f', { 'xs.n': 'x' }, undefined, String(pl.scaleX)),
            xmlNode('f', { 'xs.n': 'y' }, undefined, String(pl.scaleY)),
          ]),
          xmlNode('f', { 'xs.n': 'eulerAngle' }, undefined, String(pl.rotation)),
        ]),
      );
      pageModelImageEntries[pl.page]!.push(xmlNode('ModelImageEntry', undefined, entryChildren));
    }
  }

  for (const [pageIdx, sd] of synthDocs.entries()) {
    const pObj = pages[pageIdx];
    finalizeLayeredImage(
      sd.layeredNode,
      sd.layeredRefId,
      sd.docGuidRefId,
      `Texture_${pageIdx}.png`,
      `Texture_${pageIdx}.png`,
      pObj?.width ?? canvasWidth,
      pObj?.height ?? canvasHeight,
      nowMs,
      sd.rootGroupNode,
      sd.rootGroupRefId,
      sd.rootChildrenRefs,
      sd.allLayerRefs,
    );
  }

  // 回填每个 CTextureAtlas 的完整字段。
  const atlasListRefs: Cmo3XmlNode[] = [];
  for (let pIdx = 0; pIdx < pages.length; pIdx++) {
    const page = pages[pIdx]!;
    const atlasNode = pool.defs.find((n) => n.attrs['xs.id'] === pageAtlasRefIds[pIdx])!;
    const entries = pageModelImageEntries[pIdx]!;
    atlasNode.children.push(
      xmlNode('s', { 'xs.n': 'name' }, undefined, `TextureAtlas${pIdx + 1}`),
      xmlNode('i', { 'xs.n': 'width' }, undefined, String(Math.max(1, Math.round(page.width)))),
      xmlNode('i', { 'xs.n': 'height' }, undefined, String(Math.max(1, Math.round(page.height)))),
      pool.ref('CImageResource', 'cachedAtlasImage', pageResourceRefIds[pIdx]!),
      xmlNode('b', { 'xs.n': 'lockCachedAtlasImage' }, undefined, 'false'),
      pool.ref('CTextureAtlasGuid', 'guid', pageAtlasGuidRefIds[pIdx]!),
      xmlNode('carray_list', { 'xs.n': 'modelImages', count: String(entries.length) }, entries),
      makeCachedImageManager(pool, pageResourceRefIds[pIdx]!, page.width, page.height),
    );
    atlasListRefs.push(pool.ref('CTextureAtlas', null, pageAtlasRefIds[pIdx]!));
  }

  const modelImageGroupRefs: Cmo3XmlNode[] = [];
  if (modelImageGroupRefId !== null) {
    modelImageGroupNode.children.push(
      xmlNode('s', { 'xs.n': 'memo' }),
      xmlNode('s', { 'xs.n': 'groupName' }, undefined, 'ModelImages'),
      xmlNode(
        'carray_list',
        { 'xs.n': '_linkedRawImageGuids', count: String(layeredImageRefIds.length) },
        layeredImageRefIds.map((refId) => pool.ref('CLayeredImageGuid', null, refId)),
      ),
      xmlNode('carray_list', { 'xs.n': '_modelImages', count: String(modelImageNodes.length) }, modelImageNodes),
    );
    modelImageGroupRefs.push(pool.ref('CModelImageGroup', null, modelImageGroupRefId));
  }

  const textureManager = xmlNode('CTextureManager', { 'xs.n': 'textureManager' }, [
    xmlNode('TextureImageGroup', { 'xs.n': 'textureList' }, [
      xmlNode('carray_list', { 'xs.n': 'children', count: '0' }),
    ]),
    xmlNode('carray_list', { 'xs.n': '_rawImages', count: String(layeredImageWrapperNodes.length) }, layeredImageWrapperNodes),
    xmlNode('carray_list', { 'xs.n': '_modelImageGroups', count: String(modelImageGroupRefs.length) }, modelImageGroupRefs),
    xmlNode('carray_list', { 'xs.n': '_textureAtlases', count: String(atlasListRefs.length) }, atlasListRefs),
    xmlNode('b', { 'xs.n': 'isTextureInputModelImageMode' }, undefined, String(rendersFromSourceLayers)),
    xmlNode('i', { 'xs.n': 'previewReductionRatio' }, undefined, '1'),
    xmlNode('carray_list', { 'xs.n': 'artPathBrushUsingLayeredImageIds', count: '0' }),
  ]);

  return {
    textureManager,
    pageTextureRefIds,
    pageAtlasGuidRefIds,
    tileModelImageGuidRefIds,
    tileIconPaths,
    pageIconPaths,
    modelIconPaths,
    pngEntries,
  };
}
