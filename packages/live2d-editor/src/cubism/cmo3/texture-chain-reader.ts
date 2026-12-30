/**
 * CMO3 读取侧 CTextureManager 解析器（从 texture-chain.ts 拆分以控制单文件长度）。
 *
 * 兼容官方 `<file xs.n="psdFile">...</file>` 文本节点与历史 `path="..."` 属性两种写法。
 */

import type { SourceFile, SourceLayer, TexturePage, TextureTile, Textures } from '../../core/model';
import { childByField, derefNode, fieldNode, type Cmo3XmlNode } from './xml-codec';

/** 读取侧从 CTextureManager 解析出来的图集与来源文档结构。 */
export interface ParsedTextureWeb {
  textures: Textures;
  sources: SourceFile[];
  rendersFromSourceLayers: boolean;
  tileIdByModelImageUuid: Map<string, string>;
  atlasPageByResourceRef: Map<Cmo3XmlNode, number>;
  atlasPageByPath: Map<string, number>;
  pagePaths: string[];
}

function numAttr(node: Cmo3XmlNode | undefined, name: string, def = 0): number {
  const raw = node?.attrs[name];
  if (raw === undefined) return def;
  const n = Number(raw);
  return Number.isFinite(n) ? n : def;
}

function intChild(node: Cmo3XmlNode | undefined, field: string, shared: ReadonlyMap<string, Cmo3XmlNode>, def = 0): number {
  const ch = fieldNode(node, field, shared);
  if (!ch || !ch.text) return def;
  const n = Number(ch.text);
  return Number.isFinite(n) ? n : def;
}

function floatChild(node: Cmo3XmlNode | undefined, field: string, shared: ReadonlyMap<string, Cmo3XmlNode>, def = 0): number {
  const ch = fieldNode(node, field, shared);
  if (!ch || !ch.text) return def;
  const n = Number(ch.text);
  return Number.isFinite(n) ? n : def;
}

function strChild(node: Cmo3XmlNode | undefined, field: string, shared: ReadonlyMap<string, Cmo3XmlNode>, def = ''): string {
  const ch = fieldNode(node, field, shared);
  if (!ch || ch.tag === 'null') return def;
  return ch.text;
}

function boolChild(node: Cmo3XmlNode | undefined, field: string, shared: ReadonlyMap<string, Cmo3XmlNode>, def = false): boolean {
  const ch = fieldNode(node, field, shared);
  if (!ch || !ch.text) return def;
  return ch.text === 'true';
}

function walkLayeredImageNode(
  rootGroup: Cmo3XmlNode | undefined,
  shared: ReadonlyMap<string, Cmo3XmlNode>,
  outRows: SourceLayer[],
  refByLayerUuid: Map<string, { source: string; layer: string; stableKey: boolean }>,
  sourceId: string,
  dupCounts: Map<string, number>,
): void {
  const walk = (groupNode: Cmo3XmlNode | undefined, groupPath: string): void => {
    const group = derefNode(groupNode, shared);
    if (!group) return;
    const list = fieldNode(group, '_children', shared);
    if (!list) return;
    for (let i = 0; i < list.children.length; i++) {
      const entry = derefNode(list.children[i], shared);
      if (!entry) continue;
      if (entry.tag === 'CLayerGroup') {
        const folderName = strChild(entry, 'name', shared, '');
        const nextPath = groupPath ? `${groupPath}/${folderName}` : folderName;
        walk(entry, nextPath);
      } else if (entry.tag === 'CLayer') {
        const name = strChild(entry, 'name', shared, '');
        const guidNode = derefNode(fieldNode(entry, 'guid', shared), shared);
        const layerUuid = guidNode?.attrs['uuid'] ?? '';
        const ident = derefNode(fieldNode(entry, 'layerIdentifier', shared), shared);
        const layerIdVal = intChild(ident, 'layerIdValue_testImpl', shared, -1);
        const baseKey = layerIdVal >= 0 ? `lyid:${layerIdVal}` : `name:${name}`;
        const prev = dupCounts.get(baseKey) ?? 0;
        dupCounts.set(baseKey, prev + 1);
        const key = prev === 0 ? baseKey : `${baseKey}#${prev + 1}`;
        const stableKey = layerIdVal >= 0 && prev === 0;
        const bounds = derefNode(fieldNode(entry, 'boundsOnImageDoc', shared), shared);
        const res = derefNode(fieldNode(entry, 'imageResource', shared), shared);
        const width = intChild(bounds, 'width', shared, numAttr(res, 'width', 0));
        const height = intChild(bounds, 'height', shared, numAttr(res, 'height', 0));
        outRows.push({
          key,
          name,
          groupPath: groupPath || strChild(entry, 'memo', shared, ''),
          left: intChild(bounds, 'x', shared, 0),
          top: intChild(bounds, 'y', shared, 0),
          width,
          height,
          visible: boolChild(entry, 'isVisible', shared, true),
          present: true,
        });
        if (layerUuid) {
          refByLayerUuid.set(layerUuid, { source: sourceId, layer: key, stableKey });
        }
      }
    }
  };
  walk(rootGroup, '');
}

/** 解析 CTextureManager：图集页、ModelImage/Placement 以及 CLayeredImage 图层元数据。 */
export function parseTextureWeb(
  modelNode: Cmo3XmlNode,
  shared: ReadonlyMap<string, Cmo3XmlNode>,
): ParsedTextureWeb {
  const tm = derefNode(childByField(modelNode, 'textureManager'), shared);
  const empty: Textures = {
    pages: [],
    bindings: {},
    tilePages: [],
    tiles: [],
    uvsAddressPages: true,
    alphaThreshold: 1,
    extrude: 2,
    tileArt: [],
  };
  if (!tm) {
    return {
      textures: empty,
      sources: [],
      rendersFromSourceLayers: false,
      tileIdByModelImageUuid: new Map(),
      atlasPageByResourceRef: new Map(),
      atlasPageByPath: new Map(),
      pagePaths: [],
    };
  }

  const rendersFromSourceLayers = boolChild(tm, 'isTextureInputModelImageMode', shared, false);
  const pages: TexturePage[] = [];
  const pagePaths: string[] = [];
  const atlasPageByResourceRef = new Map<Cmo3XmlNode, number>();
  const atlasPageByPath = new Map<string, number>();
  const placementByMiUuid = new Map<string, TextureTile['placement']>();

  const atlasesList = derefNode(childByField(tm, '_textureAtlases'), shared);
  if (atlasesList) {
    for (let pIdx = 0; pIdx < atlasesList.children.length; pIdx++) {
      const atlas = derefNode(atlasesList.children[pIdx], shared);
      if (!atlas) continue;
      const width = intChild(atlas, 'width', shared, 0);
      const height = intChild(atlas, 'height', shared, 0);
      const cached = derefNode(fieldNode(atlas, 'cachedAtlasImage', shared), shared);
      const fileNode = cached ? childByField(cached, 'imageFileBuf') : undefined;
      const pngPath = fileNode?.attrs['path'];
      const pageObj: TexturePage = pngPath ? { width, height, pngFile: pngPath } : { width, height };
      pages.push(pageObj);
      pagePaths.push(pngPath ?? '');
      if (cached) atlasPageByResourceRef.set(cached, pIdx);
      if (pngPath) atlasPageByPath.set(pngPath, pIdx);

      const entriesList = derefNode(fieldNode(atlas, 'modelImages', shared), shared);
      if (entriesList) {
        for (let eIdx = 0; eIdx < entriesList.children.length; eIdx++) {
          const entry = derefNode(entriesList.children[eIdx], shared);
          if (!entry) continue;
          const miGuid = derefNode(fieldNode(entry, 'modelImageGuid', shared), shared);
          const miUuid = miGuid?.attrs['uuid'];
          if (!miUuid) continue;
          const tr = derefNode(fieldNode(entry, 'materialLocalToAtlasTransform', shared), shared);
          if (!tr) continue;
          const pos = derefNode(fieldNode(tr, 'position', shared), shared);
          const scale = derefNode(fieldNode(tr, 'scale', shared), shared);
          placementByMiUuid.set(miUuid, {
            page: pIdx,
            x: floatChild(pos, 'x', shared, 0),
            y: floatChild(pos, 'y', shared, 0),
            scaleX: floatChild(scale, 'x', shared, 1),
            scaleY: floatChild(scale, 'y', shared, 1),
            rotation: floatChild(tr, 'eulerAngle', shared, 0),
          });
        }
      }
    }
  }

  const sources: SourceFile[] = [];
  const rawImagesList = derefNode(childByField(tm, '_rawImages'), shared);
  const refByLayerUuid = new Map<string, { source: string; layer: string; stableKey: boolean }>();
  const seenSources = new Set<string>();
  if (rawImagesList) {
    for (let i = 0; i < rawImagesList.children.length; i++) {
      const wrapper = derefNode(rawImagesList.children[i], shared);
      const image = derefNode(fieldNode(wrapper, 'image', shared), shared);
      if (!image) continue;
      const guidNode = derefNode(fieldNode(image, 'guid', shared), shared);
      const uuid = guidNode?.attrs['uuid'];
      if (!uuid || seenSources.has(uuid)) continue;
      seenSources.add(uuid);
      const note = guidNode?.attrs['note'];
      const sourceId = note && note !== '(no debug info)' ? note : uuid;
      const name = strChild(image, 'name', shared, sourceId);
      const psdNode = fieldNode(image, 'psdFile', shared);
      const psdPath =
        psdNode && psdNode.tag !== 'null'
          ? (psdNode.attrs['path'] || psdNode.text?.trim() || null)
          : null;
      const lastModRaw = fieldNode(image, 'psdFileLastModified', shared)?.text;
      const lastModified = lastModRaw ? Number(lastModRaw) : null;
      const rows: SourceLayer[] = [];
      walkLayeredImageNode(fieldNode(image, '_rootLayer', shared), shared, rows, refByLayerUuid, sourceId, new Map());
      const dotIdx = name.lastIndexOf('.');
      const format = dotIdx >= 0 ? name.slice(dotIdx + 1).toLowerCase() : 'psd';
      sources.push({
        id: sourceId,
        name,
        path: psdPath,
        format,
        layers: rows,
        lastModified: lastModified !== null && lastModified > 0 ? lastModified : null,
      });
    }
  }

  const tiles: TextureTile[] = [];
  const tileIdByModelImageUuid = new Map<string, string>();
  const groupsList = derefNode(childByField(tm, '_modelImageGroups'), shared);
  if (groupsList) {
    for (let gIdx = 0; gIdx < groupsList.children.length; gIdx++) {
      const group = derefNode(groupsList.children[gIdx], shared);
      const miList = derefNode(fieldNode(group, '_modelImages', shared), shared);
      if (!miList) continue;
      for (let mIdx = 0; mIdx < miList.children.length; mIdx++) {
        const mi = derefNode(miList.children[mIdx], shared);
        if (!mi) continue;
        const guidNode = derefNode(fieldNode(mi, 'guid', shared), shared);
        const miUuid = guidNode?.attrs['uuid'];
        if (!miUuid) continue;
        const note = guidNode?.attrs['note'];
        const tileId = note && note !== '(no debug info)' ? note : miUuid;
        tileIdByModelImageUuid.set(miUuid, tileId);
        const filtered = derefNode(fieldNode(mi, '_filteredImage', shared), shared);
        if (!filtered) continue;
        const width = numAttr(filtered, 'width', 0);
        const height = numAttr(filtered, 'height', 0);
        const name = strChild(mi, 'name', shared, tileId);
        let sourceRef: TextureTile['source'] = null;
        const filterEnv = derefNode(fieldNode(mi, 'inputFilterEnv', shared), shared);
        if (filterEnv) {
          const superEnv = derefNode(fieldNode(filterEnv, 'super', shared), shared);
          const envMap = derefNode(fieldNode(superEnv, 'envValues', shared), shared);
          if (envMap) {
            for (const entry of envMap.children) {
              const val = derefNode(fieldNode(entry, 'value', shared), shared);
              const inner = derefNode(fieldNode(val, 'value', shared), shared);
              if (inner?.tag === 'CLayerSelectorMap') {
                const mapNode = derefNode(fieldNode(inner, '_imageToLayerInput', shared), shared);
                const firstEntry = mapNode?.children[0];
                const arr = derefNode(fieldNode(firstEntry, 'value', shared), shared);
                const input = derefNode(arr?.children[0], shared);
                const layer = derefNode(fieldNode(input, 'layer', shared), shared);
                const layerGuid = derefNode(fieldNode(layer, 'guid', shared), shared);
                const found = layerGuid?.attrs['uuid'] ? refByLayerUuid.get(layerGuid.attrs['uuid']) : undefined;
                if (found) sourceRef = found;
                break;
              }
            }
          }
        }
        tiles.push({
          id: tileId,
          name,
          width,
          height,
          placement: placementByMiUuid.get(miUuid) ?? null,
          source: sourceRef,
          pinned: false,
          replaces: null,
        });
      }
    }
  }

  return {
    textures: {
      pages,
      bindings: {},
      tilePages: pages.map((p) => ({ width: p.width, height: p.height })),
      tiles,
      uvsAddressPages: true,
      alphaThreshold: 1,
      extrude: 2,
      tileArt: [],
    },
    sources,
    rendersFromSourceLayers,
    tileIdByModelImageUuid,
    atlasPageByResourceRef,
    atlasPageByPath,
    pagePaths,
  };
}
