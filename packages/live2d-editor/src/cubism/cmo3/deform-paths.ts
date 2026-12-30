/**
 * Cubism 5.3 `.cmo3` 变形路径（`CControllerExtension`）读写适配器。
 *
 * 对齐 `vendor/psd2live/umamo/src/main/kotlin/org/umamo/interop/cmo3/Cmo3DeformPaths.kt`：
 * 仅处理 ArtMesh 上的编辑器控制器结构，运行时 `.moc3` 继续只消费烘焙后的 ArtMesh 关键形。
 */

import type { ArtMesh, DeformPath, PathPoint } from '../../core/model';
import {
  fieldBool,
  fieldFloat,
  fieldInt,
  listChildren,
  uuidOf,
  type SharedMap,
} from './reader-helpers';
import type { SharedPool } from './texture-chain';
import { makeCArrayList, makeVector2 } from './writer-helpers';
import { derefNode, fieldNode, xmlNode, type Cmo3XmlNode } from './xml-codec';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function evalPathPoint(positions: readonly number[], pt: PathPoint): [number, number] {
  const ax = positions[pt.a * 2] ?? 0;
  const ay = positions[pt.a * 2 + 1] ?? 0;
  const bx = positions[pt.b * 2] ?? 0;
  const by = positions[pt.b * 2 + 1] ?? 0;
  const cx = positions[pt.c * 2] ?? 0;
  const cy = positions[pt.c * 2 + 1] ?? 0;
  return [pt.wa * ax + pt.wb * bx + pt.wc * cx, pt.wa * ay + pt.wb * by + pt.wc * cy];
}

function nearestOnCurve(
  curvePts: readonly [number, number][],
  closed: boolean,
  px: number,
  py: number,
): { totalT: number; distance: number; nearest: [number, number] } {
  if (curvePts.length < 2) {
    const first = curvePts[0] ?? [0, 0];
    return { totalT: 0, distance: Math.hypot(px - first[0], py - first[1]), nearest: first };
  }
  let bestT = 0;
  let bestD = Infinity;
  let bestPt: [number, number] = curvePts[0] ?? [0, 0];
  const segCount = closed ? curvePts.length : curvePts.length - 1;
  for (let s = 0; s < segCount; s++) {
    const a = curvePts[s]!;
    const b = curvePts[(s + 1) % curvePts.length]!;
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const lenSq = dx * dx + dy * dy;
    const f = lenSq <= 1e-12 ? 0 : Math.max(0, Math.min(1, ((px - a[0]) * dx + (py - a[1]) * dy) / lenSq));
    const nx = a[0] + dx * f;
    const ny = a[1] + dy * f;
    const d = Math.hypot(px - nx, py - ny);
    if (d < bestD) {
      bestD = d;
      bestT = s + f;
      bestPt = [nx, ny];
    }
  }
  const n = curvePts.length;
  // 与 Cubism 拖拽求值边界一致：开曲线不能恰好落在最后一个整数索引上，闭曲线 wrap 回 0。
  const safeT = closed ? (bestT >= n ? 0 : bestT) : Math.min(bestT, Math.max(0, n - 1 - 1e-5));
  return { totalT: safeT, distance: bestD, nearest: bestPt };
}

/** 从 CArtMeshSource._extensions 解码全部 CControllerExtension 变形路径。 */
export function readDeformPathsForMesh(
  src: Cmo3XmlNode,
  meshId: string,
  shared: SharedMap,
  losses?: import('./types').Cmo3Loss[],
): DeformPath[] {
  const out: DeformPath[] = [];
  for (const extRef of listChildren(src, '_extensions', shared)) {
    const ext = derefNode(extRef, shared);
    if (!ext || ext.tag !== 'CControllerExtension') continue;
    const editLevel = fieldInt(ext, 'editLevel', shared, 2);
    if (editLevel !== 2 && editLevel !== 3) {
      losses?.push({ code: 'DEFORM_PATH_SKIPPED', targetId: meshId, message: `忽略不支持的 editLevel=${editLevel} 变形路径控制器` });
      continue;
    }
    for (const cRef of listChildren(ext, 'controlCurves', shared)) {
      const curve = derefNode(cRef, shared);
      if (!curve) continue;
      const curveId = uuidOf(fieldNode(curve, 'curveId', shared), shared);
      if (!curveId) {
        losses?.push({ code: 'DEFORM_PATH_SKIPPED', targetId: meshId, message: '变形路径缺少 curveId，已跳过' });
        continue;
      }
      const pts: PathPoint[] = [];
      let valid = true;
      for (const pRef of listChildren(curve, '_curvePoints', shared)) {
        const pt = derefNode(pRef, shared);
        const tri = derefNode(fieldNode(pt, 'pointInTriangle', shared), shared);
        if (!pt || !tri) {
          valid = false;
          break;
        }
        pts.push({
          a: Math.max(0, fieldInt(tri, 'ptIndex1', shared, 0)),
          b: Math.max(0, fieldInt(tri, 'ptIndex2', shared, 0)),
          c: Math.max(0, fieldInt(tri, 'ptIndex3', shared, 0)),
          wa: fieldFloat(tri, 'weight1', shared, 1),
          wb: fieldFloat(tri, 'weight2', shared, 0),
          wc: fieldFloat(tri, 'weight3', shared, 0),
          corner: fieldBool(pt, 'isCorner', shared, false),
        });
      }
      if (!valid || pts.length < 2 || pts.length > 128) {
        losses?.push({
          code: 'DEFORM_PATH_SKIPPED',
          targetId: meshId,
          message: `变形路径 ${curveId} 控制点无效或超出 [2,128]（实际 ${pts.length}），已跳过`,
        });
        continue;
      }
      const width = Math.max(0, fieldFloat(curve, 'lineWidth', shared, 20));
      const hardness = Math.max(0, Math.min(100, fieldFloat(curve, 'lineHardnessPercent', shared, 50)));
      const closed = !fieldBool(curve, 'isOpen', shared, true);
      out.push({ id: curveId, mesh: meshId, points: pts, width, hardness, closed, editLevel });
    }
  }
  return out;
}

/** 为指定 ArtMesh 生成 CControllerExtension (+ CTopologyObserverExtension) 节点数组。 */
export function buildDeformPathExtensions(
  pool: SharedPool,
  mesh: ArtMesh,
  paths: readonly DeformPath[],
  ownerRefId: string,
  meshGuidRefId: string,
  defaultFormRefId: string | null,
  coordRefId: string,
  defaultFormPositions: readonly number[],
  canvasPositions: readonly number[] = defaultFormPositions,
): Cmo3XmlNode[] {
  if (paths.length === 0 || defaultFormPositions.length < 6) return [];
  const validPaths = paths.filter((p) => p.points.length >= 2);
  if (validPaths.length === 0) return [];
  const byLevel = new Map<number, DeformPath[]>();
  for (const p of validPaths) {
    const lv = p.editLevel === 3 ? 3 : 2;
    const list = byLevel.get(lv) ?? [];
    list.push(p);
    byLevel.set(lv, list);
  }
  const vCount = Math.floor(defaultFormPositions.length / 2);
  const posText = defaultFormPositions.map((n) => (Number.isFinite(n) ? String(n) : '0')).join(' ');
  const sharedPositionsNode = xmlNode('float-array', { count: String(defaultFormPositions.length) }, undefined, posText);
  const sharedPositionsRefId = pool.hoist(sharedPositionsNode);
  const controllers: Cmo3XmlNode[] = [];
  const controllerRefs: Cmo3XmlNode[] = [];

  for (const [level, group] of byLevel) {
    const extGuid = pool.mintGuid('CExtensionGuid', `ctrl_${mesh.id}_${level}`);
    const controlPtRefs: Cmo3XmlNode[] = [];
    const nativeCurveNodes: Cmo3XmlNode[] = [];
    const boundCurves: Array<{ guidRefId: string; pts: [number, number][]; closed: boolean }> = [];

    const extNode = xmlNode('CControllerExtension', undefined, []);
    const extRefId = pool.hoist(extNode);

    for (const path of group) {
      const curveGuid = pool.mintGuid('CControllerCurveGuid', path.id, UUID_RE.test(path.id) ? path.id : undefined);
      const curveNode = xmlNode('CControllerCurve', undefined, []);
      const curveRefId = pool.hoist(curveNode);
      const ptNodes: Cmo3XmlNode[] = [];
      const evalPts: [number, number][] = [];

      for (let pi = 0; pi < path.points.length; pi++) {
        const pt = path.points[pi]!;
        const xy = evalPathPoint(defaultFormPositions, pt);
        const canvasXy = evalPathPoint(canvasPositions, pt);
        evalPts.push(xy);
        const ptGuid = pool.mintGuid('CControllerPointGuid', `${path.id}_${pi}`);
        const ptNode = xmlNode('CControllerPoint', undefined, [
          pool.ref('CControllerCurve', 'assignedCurve', curveRefId),
          xmlNode('b', { 'xs.n': 'isCorner' }, undefined, String(pt.corner === true)),
          pool.ref('CControllerExtension', '_owner', extRefId),
          pool.ref('CControllerPointGuid', 'ctrlPtId', ptGuid.refId),
          pool.ref('CoordType', 'coordType', coordRefId),
          xmlNode('PointInTriangle', { 'xs.n': 'pointInTriangle' }, [
            xmlNode('i', { 'xs.n': 'ptIndex1' }, undefined, String(pt.a)),
            xmlNode('i', { 'xs.n': 'ptIndex2' }, undefined, String(pt.b)),
            xmlNode('i', { 'xs.n': 'ptIndex3' }, undefined, String(pt.c)),
            xmlNode('f', { 'xs.n': 'weight1' }, undefined, String(pt.wa)),
            xmlNode('f', { 'xs.n': 'weight2' }, undefined, String(pt.wb)),
            xmlNode('f', { 'xs.n': 'weight3' }, undefined, String(pt.wc)),
          ]),
          makeVector2('posOnLocalOfDefaultKeyform', xy[0], xy[1]),
          makeVector2('pointOnCanvasForRecovery', canvasXy[0], canvasXy[1]),
          xmlNode('f', { 'xs.n': 'totalEffectToPointInTriangle' }, undefined, '1.0'),
        ]);
        const ptRefId = pool.hoist(ptNode);
        ptNodes.push(pool.ref('CControllerPoint', null, ptRefId));
        controlPtRefs.push(pool.ref('CControllerPoint', null, ptRefId));
      }

      curveNode.children.push(
        pool.ref('CControllerCurveGuid', 'curveId', curveGuid.refId),
        xmlNode('f', { 'xs.n': 'lineWidth' }, undefined, String(Math.max(0, path.width))),
        xmlNode('f', { 'xs.n': 'lineHardnessPercent' }, undefined, String(Math.max(0, Math.min(100, path.hardness)))),
        xmlNode('b', { 'xs.n': 'isOpen' }, undefined, String(!path.closed)),
        makeCArrayList('_curvePoints', ptNodes),
      );
      nativeCurveNodes.push(pool.ref('CControllerCurve', null, curveRefId));
      boundCurves.push({ guidRefId: curveGuid.refId, pts: evalPts, closed: path.closed });
    }

    const targetPoints: Cmo3XmlNode[] = [];
    for (let vi = 0; vi < vCount; vi++) {
      const vx = defaultFormPositions[vi * 2]!;
      const vy = defaultFormPositions[vi * 2 + 1]!;
      const effects = boundCurves.map((bc) => {
        const proj = nearestOnCurve(bc.pts, bc.closed, vx, vy);
        return xmlNode('Effect', undefined, [
          xmlNode('PointOnCurve', { 'xs.n': 'effectorPt' }, [
            pool.ref('CControllerCurveGuid', 'curveId', bc.guidRefId),
            xmlNode('f', { 'xs.n': 'totalT' }, undefined, String(proj.totalT)),
            xmlNode('f', { 'xs.n': 'distance' }, undefined, String(proj.distance)),
            makeVector2('_posOnLocal', proj.nearest[0], proj.nearest[1]),
          ]),
          xmlNode('f', { 'xs.n': 'weight' }, undefined, '1.0'),
        ]);
      });
      targetPoints.push(
        xmlNode('TargetPoint', undefined, [
          xmlNode('MeshPointRef', { 'xs.n': '_point' }, [
            xmlNode('l', { 'xs.n': 'pointUid' }, undefined, String(vi)),
            pool.ref('CoordType', 'coordType', coordRefId),
            defaultFormRefId ? pool.ref('CArtMeshForm', 'keyForm', defaultFormRefId) : xmlNode('null', { 'xs.n': 'keyForm' }),
            pool.ref('float-array', 'positions', sharedPositionsRefId),
            xmlNode('i', { 'xs.n': 'step' }, undefined, '0'),
            pool.ref('CArtMeshSource', '_artMeshSource', ownerRefId),
            xmlNode('i', { 'xs.n': '_index' }, undefined, String(vi)),
            pool.ref('CDrawableGuid', 'artMeshGuid', meshGuidRefId),
          ]),
          makeCArrayList('effects', effects),
        ]),
      );
    }

    extNode.children.push(
      xmlNode('ACExtension', { 'xs.n': 'super' }, [
        pool.ref('CExtensionGuid', 'guid', extGuid.refId),
        pool.ref('CArtMeshSource', '_owner', ownerRefId),
      ]),
      xmlNode('i', { 'xs.n': 'editLevel' }, undefined, String(level)),
      xmlNode('i', { 'xs.n': 'maxBindCount' }, undefined, '3'),
      xmlNode('BindMethod', { 'xs.n': 'bindMethod', v: 'LINE_AND_DIRECTION' }),
      makeCArrayList('controlPoints', controlPtRefs),
      makeCArrayList('controlCurves', nativeCurveNodes),
      makeCArrayList('targetPoints', targetPoints),
      makeCArrayList('subArtMeshGuids', []),
    );
    controllers.push(pool.ref('CControllerExtension', null, extRefId));
    controllerRefs.push(pool.ref('CControllerExtension', null, extRefId));
  }

  const observer = xmlNode('CTopologyObserverExtension', undefined, [
    xmlNode('ACExtension', { 'xs.n': 'super' }, [
      pool.ref('CExtensionGuid', 'guid', pool.mintGuid('CExtensionGuid', `obs_${mesh.id}`).refId),
      pool.ref('CArtMeshSource', '_owner', ownerRefId),
    ]),
    makeCArrayList('observers', controllerRefs),
  ]);
  return [...controllers, observer];
}
