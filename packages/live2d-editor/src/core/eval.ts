/**
 * 项目全量求值管线（对齐 vendor/psd2live/runtime/src/eval.rs）。
 *
 * 固定阶段顺序：
 * 1. 参数规范化（当前值与默认姿势）
 * 2. Deformer 拓扑序求值（KeyGrid + BlendShape + 父级变换，得到世界帧）
 * 3. ArtMesh 局部顶点与通道求值 + 映射到画布世界坐标
 * 4. Part / Isolated Group 合成态求值
 * 5. Glue 成对顶点吸附
 * 6. RenderTree 稳定性排序生成 flat renderCommands
 */

import {
  applyChannels,
  applyParentTransformInPlace,
  blendToward,
  buildMeshPartMap,
  buildPartParentMap,
  clamp01,
  computePartOpacityMap,
  computePartVisibilityMap,
  deformerState,
  evalLatticeGrid,
  evalMeshOffsets,
  evalPivotGrid,
  expandCompositeMasks,
  meshState,
  orderKey,
  partState,
  topoSortDeformers,
} from './evalState';
import type {
  ChannelState,
  EvaluateOptions,
  EvaluatedDeformer,
  EvaluatedMesh,
  EvaluatedPart,
  EvaluatedScene,
  RenderCommand,
} from './evalState';
import { applyGlues } from './glue';
import { applyBlendBindings, normalizeParameterValue } from './keyform';
import type { Deformer, Live2dProject, Parameter, Part, RenderGroup } from './model';
import { RGB_BLACK, RGB_WHITE } from './model';
import {
  composeRotationWithParent,
  rotationInversePoint,
  rotationTransformPoint,
} from './rotation';
import type { ParentTransform, RotationFrame } from './rotation';
import { warpInversePoint, warpTransformPoint } from './warp';

export type {
  EvaluateOptions,
  EvaluatedDeformer,
  EvaluatedMesh,
  EvaluatedPart,
  EvaluatedScene,
  RenderCommand,
};

interface ProjectEvalCache {
  deformerCount: number;
  meshCount: number;
  partCount: number;
  paramCount: number;
  lastDeformerId: string | null;
  lastMeshId: string | null;
  renderRoot: RenderGroup;
  paramMap: Map<string, Parameter>;
  partMap: Map<string, Part>;
  sortedDeformers: Deformer[];
  meshPartMap: Map<string, string>;
  partParentMap: Map<string, string>;
  partVisibilityMap: Map<string, boolean>;
  defaults: Record<string, number>;
}

// 随 project 引用缓存拓扑排序与映射表，同时核对轻量结构指纹以防原地增删节点读到脏缓存。
const projectEvalCache = new WeakMap<Live2dProject, ProjectEvalCache>();

function matchesEvalCache(hit: ProjectEvalCache, project: Live2dProject): boolean {
  const lastDef = project.deformers.length > 0 ? project.deformers[project.deformers.length - 1]!.id : null;
  const lastMesh = project.meshes.length > 0 ? project.meshes[project.meshes.length - 1]!.id : null;
  return (
    hit.deformerCount === project.deformers.length &&
    hit.meshCount === project.meshes.length &&
    hit.partCount === project.parts.length &&
    hit.paramCount === project.parameters.length &&
    hit.lastDeformerId === lastDef &&
    hit.lastMeshId === lastMesh &&
    hit.renderRoot === project.renderRoot
  );
}

function getProjectEvalCache(project: Live2dProject, bypassCache = false): ProjectEvalCache {
  if (!bypassCache) {
    const hit = projectEvalCache.get(project);
    if (hit && matchesEvalCache(hit, project)) return hit;
  }
  const paramMap = new Map<string, Parameter>();
  const defaults: Record<string, number> = {};
  for (let i = 0; i < project.parameters.length; i++) {
    const p = project.parameters[i]!;
    paramMap.set(p.id, p);
    defaults[p.id] = normalizeParameterValue(p, p.default);
  }
  const partParentMap = buildPartParentMap(project.parts);
  const cache: ProjectEvalCache = {
    deformerCount: project.deformers.length,
    meshCount: project.meshes.length,
    partCount: project.parts.length,
    paramCount: project.parameters.length,
    lastDeformerId: project.deformers.length > 0 ? project.deformers[project.deformers.length - 1]!.id : null,
    lastMeshId: project.meshes.length > 0 ? project.meshes[project.meshes.length - 1]!.id : null,
    renderRoot: project.renderRoot,
    paramMap,
    partMap: new Map(project.parts.map((p) => [p.id, p])),
    sortedDeformers: topoSortDeformers(project.deformers),
    meshPartMap: buildMeshPartMap(project.parts),
    partParentMap,
    partVisibilityMap: computePartVisibilityMap(project.parts, partParentMap),
    defaults,
  };
  projectEvalCache.set(project, cache);
  return cache;
}

/** 组合父子正片叠底颜色（保持单位白 {1,1,1} 零开销）。 */
function combineMultiply(parent: { red: number; green: number; blue: number }, child: { red: number; green: number; blue: number }) {
  return {
    red: parent.red * child.red,
    green: parent.green * child.green,
    blue: parent.blue * child.blue,
  };
}

/** 组合父子滤色颜色（保持单位黑 {0,0,0} 零开销）。 */
function combineScreen(parent: { red: number; green: number; blue: number }, child: { red: number; green: number; blue: number }) {
  return {
    red: parent.red + child.red - parent.red * child.red,
    green: parent.green + child.green - parent.green * child.green,
    blue: parent.blue + child.blue - parent.blue * child.blue,
  };
}

/** 计算给定参数快照下整个项目的几何、通道、合成态与扁平渲染命令流。 */
export function evaluateProject(
  project: Live2dProject,
  rawParamValues: Record<string, number> = {},
  opts?: EvaluateOptions,
): EvaluatedScene {
  const { paramMap, partMap, sortedDeformers, meshPartMap, partParentMap, partVisibilityMap, defaults } =
    getProjectEvalCache(project, opts?.bypassCache === true);
  const partOpacityMap =
    opts?.partOpacities && Object.keys(opts.partOpacities).length > 0
      ? computePartOpacityMap(project.parts, partParentMap, opts.partOpacities)
      : null;
  const values: Record<string, number> = {};
  for (let i = 0; i < project.parameters.length; i++) {
    const p = project.parameters[i]!;
    const rv = rawParamValues[p.id] !== undefined ? rawParamValues[p.id]! : p.default;
    values[p.id] = normalizeParameterValue(p, rv);
  }

  const deformers: Record<string, EvaluatedDeformer> = {};
  const parentTransforms = new Map<string, ParentTransform>();

  for (let i = 0; i < sortedDeformers.length; i++) {
    const d = sortedDeformers[i]!;
    const parentFrame = d.parent !== null ? parentTransforms.get(d.parent) ?? null : null;
    const parentEval = d.parent !== null ? deformers[d.parent] : undefined;
    const inheritedOpacity = parentEval ? parentEval.opacity : 1;
    const inheritedMul = parentEval ? parentEval.multiply : RGB_WHITE;
    const inheritedScr = parentEval ? parentEval.screen : RGB_BLACK;
    const st = deformerState(d, values, paramMap);

    if (d.kind === 'warp') {
      const len = (d.rows + 1) * (d.columns + 1) * 2;
      const pts = evalLatticeGrid(d.lattice, len, values, paramMap);
      if (d.shapes.length > 0) {
        const baseSt = deformerState(d, defaults, paramMap);
        const basePts = evalLatticeGrid(d.lattice, len, defaults, paramMap);
        const active = applyBlendBindings(d.shapes, values, paramMap);
        for (let k = 0; k < active.length; k++) {
          const { shape, weight } = active[k]!;
          const n = Math.min(len, shape.points.length);
          for (let j = 0; j < n; j++) {
            pts[j] = pts[j]! + (shape.points[j]! - basePts[j]!) * weight;
          }
          blendToward(st, baseSt, shape.opacity, null, shape.multiply, shape.screen, weight);
        }
      }
      if (parentFrame) {
        applyParentTransformInPlace(parentFrame, pts);
      }
      const inheritedScale = parentFrame ? parentFrame.scale : 1;
      parentTransforms.set(d.id, {
        kind: 'warp',
        points: pts,
        rows: d.rows,
        columns: d.columns,
        bilinear: d.bilinear,
        scale: inheritedScale,
      });
      deformers[d.id] = {
        id: d.id,
        kind: 'warp',
        parent: d.parent,
        part: d.part,
        opacity: clamp01(st.opacity) * inheritedOpacity,
        multiply: parentEval ? combineMultiply(inheritedMul, st.multiply) : st.multiply,
        screen: parentEval ? combineScreen(inheritedScr, st.screen) : st.screen,
        visible: d.visible && (parentEval ? parentEval.visible : true),
        enabled: d.enabled,
        worldLattice: pts,
        rows: d.rows,
        columns: d.columns,
        bilinear: d.bilinear,
        worldPivot: null,
        angle: 0,
        scale: inheritedScale,
        reflectX: false,
        reflectY: false,
      };
    } else {
      const p = evalPivotGrid(d.pivot, values, paramMap);
      if (d.shapes.length > 0) {
        const baseSt = deformerState(d, defaults, paramMap);
        const baseP = evalPivotGrid(d.pivot, defaults, paramMap);
        const active = applyBlendBindings(d.shapes, values, paramMap);
        for (let k = 0; k < active.length; k++) {
          const { shape, weight } = active[k]!;
          p.x += (shape.x - baseP.x) * weight;
          p.y += (shape.y - baseP.y) * weight;
          p.angle += (shape.angle - baseP.angle) * weight;
          p.scale += (shape.scale - baseP.scale) * weight;
          blendToward(st, baseSt, shape.opacity, null, shape.multiply, shape.screen, weight);
        }
      }
      const frame = composeRotationWithParent(parentFrame, p, d.baseAngle, st.flipX, st.flipY);
      parentTransforms.set(d.id, { kind: 'rotation', ...frame });
      deformers[d.id] = {
        id: d.id,
        kind: 'rotation',
        parent: d.parent,
        part: d.part,
        opacity: clamp01(st.opacity) * inheritedOpacity,
        multiply: parentEval ? combineMultiply(inheritedMul, st.multiply) : st.multiply,
        screen: parentEval ? combineScreen(inheritedScr, st.screen) : st.screen,
        visible: d.visible && (parentEval ? parentEval.visible : true),
        enabled: d.enabled,
        worldLattice: null,
        rows: 0,
        columns: 0,
        bilinear: false,
        worldPivot: frame.origin,
        angle: frame.angle,
        scale: frame.scale,
        reflectX: frame.flipX,
        reflectY: frame.flipY,
      };
    }
  }

  const meshPositions = new Map<string, number[]>();
  const meshes: Record<string, EvaluatedMesh> = {};
  const modelOpacity = opts?.modelOpacity !== undefined ? clamp01(opts.modelOpacity) : 1;

  for (let i = 0; i < project.meshes.length; i++) {
    const m = project.meshes[i]!;
    const st = meshState(m, values, paramMap);
    const basePositions = m.geometry ? m.geometry.positions.slice() : [];
    const len = basePositions.length;
    if (m.offsets && len > 0) {
      const offs = evalMeshOffsets(m.offsets, len, values, paramMap);
      for (let j = 0; j < len; j++) basePositions[j] = basePositions[j]! + offs[j]!;
    }
    if (m.shapes.length > 0 && len > 0) {
      const baseSt = meshState(m, defaults, paramMap);
      const baseOffs = evalMeshOffsets(m.offsets, len, defaults, paramMap);
      const active = applyBlendBindings(m.shapes, values, paramMap);
      for (let k = 0; k < active.length; k++) {
        const { shape, weight } = active[k]!;
        const n = Math.min(len, shape.deltas.length);
        for (let j = 0; j < n; j++) {
          basePositions[j] = basePositions[j]! + (shape.deltas[j]! - baseOffs[j]!) * weight;
        }
        blendToward(st, baseSt, shape.opacity, shape.drawOrder, shape.multiply, shape.screen, weight);
      }
    }
    const parentFrame = m.parent !== null ? parentTransforms.get(m.parent) ?? null : null;
    if (parentFrame && len > 0) {
      applyParentTransformInPlace(parentFrame, basePositions);
    }
    const parentEval = m.parent !== null ? deformers[m.parent] : undefined;
    const inheritedOpacity = parentEval ? parentEval.opacity : 1;
    const partId = meshPartMap.get(m.id) ?? null;
    // 宿主 PartOpacity 仅在网格层累乘一次，避免 ISOLATED 离屏分组双重相乘变暗。
    const hostPartOp = partId && partOpacityMap ? (partOpacityMap.get(partId) ?? 1) : 1;
    const boundPage = project.textures.bindings[m.id];
    meshPositions.set(m.id, basePositions);
    meshes[m.id] = {
      id: m.id,
      part: partId,
      positions: basePositions,
      // UV 与索引拓扑随 project 只读共享，避免每帧拷贝十余万数字并支持 GPU 引用脏检查。
      uvs: m.geometry ? m.geometry.uvs : [],
      indices: m.geometry ? m.geometry.indices : [],
      opacity: clamp01(st.opacity) * inheritedOpacity * hostPartOp * modelOpacity,
      drawOrder: st.drawOrder,
      renderOrder: -1,
      multiply: parentEval ? combineMultiply(parentEval.multiply, st.multiply) : st.multiply,
      screen: parentEval ? combineScreen(parentEval.screen, st.screen) : st.screen,
      blend: m.blend,
      alphaBlend: m.alphaBlend,
      maskedBy: [...m.maskedBy],
      invertMask: m.invertMask,
      culling: m.culling,
      visible: m.visible && (partId !== null ? (partVisibilityMap.get(partId) ?? true) : true),
      page: boundPage !== undefined ? boundPage : m.page,
      tile: m.tile,
      textureSource: m.textureSource,
    };
  }

  if (!opts?.skipGlues && project.glues.length > 0) {
    const intensities: number[] = [];
    for (let i = 0; i < project.glues.length; i++) {
      const glue = project.glues[i]!;
      const st: ChannelState = {
        drawOrder: 0,
        opacity: 1,
        multiply: RGB_WHITE,
        screen: RGB_BLACK,
        flipX: false,
        flipY: false,
        glueIntensity: glue.intensity,
      };
      applyChannels(glue.channels, values, paramMap, st);
      intensities.push(st.glueIntensity);
    }
    applyGlues(project.glues, meshPositions, intensities);
  }

  const parts: Record<string, EvaluatedPart> = {};
  for (let i = 0; i < project.parts.length; i++) {
    const p = project.parts[i]!;
    const st = partState(p, values, paramMap);
    if (p.shapes.length > 0) {
      const baseSt = partState(p, defaults, paramMap);
      const active = applyBlendBindings(p.shapes, values, paramMap);
      for (let k = 0; k < active.length; k++) {
        const { shape, weight } = active[k]!;
        blendToward(st, baseSt, shape.opacity, shape.drawOrder, shape.multiply, shape.screen, weight);
      }
    }
    parts[p.id] = {
      id: p.id,
      drawOrder: st.drawOrder,
      opacity: clamp01(p.composite.opacity),
      multiply: { ...p.composite.multiply },
      screen: { ...p.composite.screen },
      maskedBy: expandCompositeMasks(p.composite, partMap),
      invertMask: p.composite.invertMask,
      blend: p.composite.blend,
      alphaBlend: p.composite.alphaBlend,
      groupMode: p.groupMode,
      visible: partVisibilityMap.get(p.id) ?? p.visible,
    };
  }

  const applyCompositeStates = (g: RenderGroup): void => {
    if (g.part !== null && g.composite !== null) {
      const ep = parts[g.part];
      if (ep) {
        const st: ChannelState = {
          drawOrder: 0,
          opacity: g.composite.opacity,
          multiply: { ...g.composite.multiply },
          screen: { ...g.composite.screen },
          flipX: false,
          flipY: false,
          glueIntensity: 1,
        };
        applyChannels(g.channels, values, paramMap, st);
        ep.opacity = clamp01(st.opacity);
        ep.multiply = st.multiply;
        ep.screen = st.screen;
        ep.blend = g.composite.blend;
        ep.alphaBlend = g.composite.alphaBlend;
        ep.maskedBy = expandCompositeMasks(g.composite, partMap);
        ep.invertMask = g.composite.invertMask;
      }
    }
    for (let i = 0; i < g.children.length; i++) {
      const ch = g.children[i]!;
      if (ch.kind === 'group') applyCompositeStates(ch);
    }
  };
  applyCompositeStates(project.renderRoot);

  const renderCommands: RenderCommand[] = [];
  const pushCmd = (cmd: RenderCommand): void => {
    const last = renderCommands[renderCommands.length - 1];
    if (cmd.kind === 'closeGroup' && last && last.kind === 'openGroup') {
      renderCommands.pop();
      return;
    }
    renderCommands.push(cmd);
  };
  const walkRender = (g: RenderGroup): void => {
    const decorated = g.children.map((node, idx) => {
      if (node.kind === 'mesh') {
        const m = meshes[node.id];
        return { key: orderKey(m ? m.drawOrder : 0), idx, node };
      }
      const pOrder = node.part !== null ? parts[node.part]?.drawOrder : undefined;
      return { key: orderKey(pOrder !== undefined ? pOrder : node.drawOrder), idx, node };
    });
    decorated.sort((a, b) => (a.key !== b.key ? a.key - b.key : a.idx - b.idx));
    for (let i = 0; i < decorated.length; i++) {
      const node = decorated[i]!.node;
      if (node.kind === 'mesh') {
        const m = meshes[node.id];
        if (m && m.visible) pushCmd({ kind: 'mesh', meshId: node.id });
      } else {
        if (node.part !== null && parts[node.part] && !parts[node.part]!.visible) continue;
        if (node.part !== null && node.composite !== null) {
          pushCmd({ kind: 'openGroup', partId: node.part });
          walkRender(node);
          pushCmd({ kind: 'closeGroup', partId: node.part });
        } else {
          walkRender(node);
        }
      }
    }
  };
  walkRender(project.renderRoot);

  const orderedMeshes: EvaluatedMesh[] = [];
  for (let i = 0; i < renderCommands.length; i++) {
    const cmd = renderCommands[i]!;
    if (cmd.kind === 'mesh') {
      const m = meshes[cmd.meshId];
      if (m) {
        m.renderOrder = orderedMeshes.length;
        orderedMeshes.push(m);
      }
    }
  }

  return { meshes, orderedMeshes, deformers, parts, renderCommands, parameterValues: values };
}

/** 将某父 Deformer 局部坐标映射到画布世界坐标。 */
export function parentLocalToWorld(
  _project: Live2dProject,
  scene: EvaluatedScene,
  parentId: string | null,
  lx: number,
  ly: number,
): [number, number] {
  if (parentId === null) return [lx, ly];
  const d = scene.deformers[parentId];
  if (!d) throw new Error(`找不到父 Deformer: ${parentId}`);
  if (d.kind === 'warp') {
    if (!d.worldLattice) throw new Error(`Warp 缺少 worldLattice: ${parentId}`);
    return warpTransformPoint(lx, ly, d.worldLattice, d.rows, d.columns, d.bilinear);
  }
  if (!d.worldPivot) throw new Error(`Rotation 缺少 worldPivot: ${parentId}`);
  const frame: RotationFrame = {
    origin: d.worldPivot,
    angle: d.angle,
    scale: d.scale,
    flipX: d.reflectX,
    flipY: d.reflectY,
  };
  return rotationTransformPoint(lx, ly, frame);
}

/** 将画布世界坐标反解到某父 Deformer 局部坐标（用于画布拖拽写回 KeyForm）。 */
export function worldToParentLocal(
  _project: Live2dProject,
  scene: EvaluatedScene,
  parentId: string | null,
  wx: number,
  wy: number,
): [number, number] {
  if (parentId === null) return [wx, wy];
  const d = scene.deformers[parentId];
  if (!d) throw new Error(`找不到父 Deformer: ${parentId}`);
  if (d.kind === 'warp') {
    if (!d.worldLattice) throw new Error(`Warp 缺少 worldLattice: ${parentId}`);
    return warpInversePoint(wx, wy, d.worldLattice, d.rows, d.columns, d.bilinear);
  }
  if (!d.worldPivot) throw new Error(`Rotation 缺少 worldPivot: ${parentId}`);
  const frame: RotationFrame = {
    origin: d.worldPivot,
    angle: d.angle,
    scale: d.scale,
    flipX: d.reflectX,
    flipY: d.reflectY,
  };
  return rotationInversePoint(wx, wy, frame);
}
