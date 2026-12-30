/**
 * 离屏帧捕获与 3×3 多姿势 RSI 审阅图（Pose Grid Sheet）。
 *
 * 同时产出定量几何指标（包围盒、退化三角形、翻转绕序、边长拉伸比例），
 * 供自动化 QA 与 AI 自我审查使用。
 */

import { rotateEvaluatedSceneAround, validateWorldRoi } from '../core/camera';
import { evaluateProject } from '../core/eval';
import type { EvaluatedScene, EvaluateOptions } from '../core/eval';
import type { Live2dProject } from '../core/model';
import { evaluateClip } from '../core/motion';
import { PhysicsEngine } from '../core/physics';
import { computeProcrustesNonRigidPct, solveProcrustesRigid2D } from '../core/procrustesAudit';
import { GLRenderer } from './gl';
import type { CameraView, RGBA, TextureSource } from './gl';
import {
  compositeGlToOpaque2d,
  compositeGlToTransparent2d,
  createOffscreenVideoRenderer,
  createOpaqueCompCanvas,
  createTransparentCompCanvas,
  defaultCaptureCamera as defaultCamera,
  serializeCanvasJpeg,
  serializeCanvasPng,
  type OffscreenVideoRenderer,
} from './offscreen-video';

export { createOffscreenVideoRenderer, type OffscreenVideoRenderer };

export interface SceneMetrics {
  visibleMeshCount: number;
  triangleCount: number;
  degenerateTriangles: number;
  flippedTriangles: number;
  bounds: { minX: number; minY: number; maxX: number; maxY: number } | null;
  maxEdgeStretch: number;
}

export interface CaptureFrameOptions {
  width?: number;
  height?: number;
  params?: Record<string, number>;
  clear?: RGBA;
  showMeshOverlay?: boolean;
  showDeformerOverlay?: boolean;
  camera?: CameraView;
  /** 可选相机旋转角（度），非零时将整场绕相机中心反向旋转。 */
  rotationDeg?: number;
  /** 仅渲染集合内网格，用于图层隔离特写。 */
  isolateMeshIds?: ReadonlySet<string>;
  /** 叠加权重热力图（蓝=0 -> 绿 -> 黄 -> 红=1）。 */
  weightOverlay?: { meshId: string; weights: readonly number[] };
  /** 利用 Procrustes 刚体逆变换抵消指定目标网格的父级平移/旋转，仅展示内部曲率变化。 */
  removeParentMotionTarget?: string;
}

export interface CaptureRegionOptions {
  target?: string;
  /** 批量多目标接触表（最多 9 项）：每个目标各自紧贴包围盒裁切并渲染为独立格。 */
  targets?: readonly string[];
  roi?: { x: number; y: number; width: number; height: number };
  padding?: number;
  clipId?: string;
  time?: number;
  times?: readonly number[];
  columns?: number;
  width?: number;
  height?: number;
  params?: Record<string, number>;
  showNeighbors?: boolean;
  isolateTargets?: readonly string[];
  removeParentMotion?: boolean;
  showMeshOverlay?: boolean;
  showDeformerOverlay?: boolean;
  showWeightMap?: string;
  background?: 'dark' | 'light' | 'checker' | 'transparent';
  includePhysics?: boolean;
}

export interface PoseSpec {
  label: string;
  params: Record<string, number>;
}

export interface CapturePoseGridOptions {
  cellWidth?: number;
  cellHeight?: number;
  cols?: number;
  poses?: PoseSpec[];
  clear?: RGBA;
  showMeshOverlay?: boolean;
  showDeformerOverlay?: boolean;
}

function triSignedArea(pos: readonly number[], a: number, b: number, c: number): number {
  const x0 = pos[a * 2]!;
  const y0 = pos[a * 2 + 1]!;
  const x1 = pos[b * 2]!;
  const y1 = pos[b * 2 + 1]!;
  const x2 = pos[c * 2]!;
  const y2 = pos[c * 2 + 1]!;
  return ((x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0)) * 0.5;
}

function edgeLen(pos: readonly number[], a: number, b: number): number {
  return Math.hypot(pos[b * 2]! - pos[a * 2]!, pos[b * 2 + 1]! - pos[a * 2 + 1]!);
}

/** 计算当前姿势场景的定量几何指标；可独立于 WebGL 在 Bun 测试中调用。 */
export function computeSceneMetrics(
  scene: EvaluatedScene,
  restScene?: EvaluatedScene,
): SceneMetrics {
  let visibleMeshCount = 0;
  let triangleCount = 0;
  let degenerateTriangles = 0;
  let flippedTriangles = 0;
  let maxEdgeStretch = 1;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (let i = 0; i < scene.orderedMeshes.length; i++) {
    const m = scene.orderedMeshes[i]!;
    if (!m.visible || !(m.opacity > 0)) continue;
    visibleMeshCount++;
    const p = m.positions;
    const rp = restScene?.meshes[m.id]?.positions;
    for (let j = 0; j < p.length; j += 2) {
      const px = p[j]!;
      const py = p[j + 1]!;
      if (px < minX) minX = px;
      if (py < minY) minY = py;
      if (px > maxX) maxX = px;
      if (py > maxY) maxY = py;
    }
    for (let t = 0; t + 2 < m.indices.length; t += 3) {
      const a = m.indices[t]!;
      const b = m.indices[t + 1]!;
      const c = m.indices[t + 2]!;
      triangleCount++;
      const area = triSignedArea(p, a, b, c);
      if (Math.abs(area) < 1e-3) degenerateTriangles++;
      if (rp) {
        const restArea = triSignedArea(rp, a, b, c);
        if (restArea * area < 0) flippedTriangles++;
        const pairs: [number, number][] = [[a, b], [b, c], [c, a]];
        for (let k = 0; k < pairs.length; k++) {
          const [u, v] = pairs[k]!;
          const rl = edgeLen(rp, u, v);
          if (rl > 1e-3) {
            const stretch = edgeLen(p, u, v) / rl;
            if (stretch > maxEdgeStretch) maxEdgeStretch = stretch;
          }
        }
      }
    }
  }

  const hasBounds = minX <= maxX && minY <= maxY;
  return {
    visibleMeshCount,
    triangleCount,
    degenerateTriangles,
    flippedTriangles,
    bounds: hasBounds ? { minX, minY, maxX, maxY } : null,
    maxEdgeStretch,
  };
}

function drawOverlays(
  ctx: CanvasRenderingContext2D,
  scene: EvaluatedScene,
  cam: CameraView,
  showMesh: boolean,
  showDeformers: boolean,
): void {
  const toScreen = (wx: number, wy: number): [number, number] => [
    (wx - cam.x) * cam.scale + cam.width * 0.5,
    (wy - cam.y) * cam.scale + cam.height * 0.5,
  ];
  if (showMesh) {
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.55)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 0; i < scene.orderedMeshes.length; i++) {
      const m = scene.orderedMeshes[i]!;
      if (!m.visible || !(m.opacity > 0)) continue;
      for (let t = 0; t + 2 < m.indices.length; t += 3) {
        const a = toScreen(m.positions[m.indices[t]! * 2]!, m.positions[m.indices[t]! * 2 + 1]!);
        const b = toScreen(m.positions[m.indices[t + 1]! * 2]!, m.positions[m.indices[t + 1]! * 2 + 1]!);
        const c = toScreen(m.positions[m.indices[t + 2]! * 2]!, m.positions[m.indices[t + 2]! * 2 + 1]!);
        ctx.moveTo(a[0], a[1]);
        ctx.lineTo(b[0], b[1]);
        ctx.lineTo(c[0], c[1]);
        ctx.closePath();
      }
    }
    ctx.stroke();
  }
  if (showDeformers) {
    const deformers = Object.values(scene.deformers);
    for (let i = 0; i < deformers.length; i++) {
      const d = deformers[i]!;
      if (!d.visible) continue;
      if (d.kind === 'warp' && d.worldLattice) {
        ctx.strokeStyle = 'rgba(192, 132, 252, 0.75)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        const stride = d.columns + 1;
        for (let r = 0; r <= d.rows; r++) {
          for (let c = 0; c <= d.columns; c++) {
            const idx = (r * stride + c) * 2;
            const p = toScreen(d.worldLattice[idx]!, d.worldLattice[idx + 1]!);
            if (c < d.columns) {
              const ni = (r * stride + c + 1) * 2;
              const q = toScreen(d.worldLattice[ni]!, d.worldLattice[ni + 1]!);
              ctx.moveTo(p[0], p[1]);
              ctx.lineTo(q[0], q[1]);
            }
            if (r < d.rows) {
              const ni = ((r + 1) * stride + c) * 2;
              const q = toScreen(d.worldLattice[ni]!, d.worldLattice[ni + 1]!);
              ctx.moveTo(p[0], p[1]);
              ctx.lineTo(q[0], q[1]);
            }
          }
        }
        ctx.stroke();
      } else if (d.kind === 'rotation' && d.worldPivot) {
        const p = toScreen(d.worldPivot[0], d.worldPivot[1]);
        const rad = (d.angle * Math.PI) / 180;
        const arm = 28;
        ctx.strokeStyle = 'rgba(251, 146, 60, 0.9)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(p[0], p[1], 4, 0, Math.PI * 2);
        ctx.moveTo(p[0], p[1]);
        ctx.lineTo(p[0] + Math.cos(rad) * arm, p[1] + Math.sin(rad) * arm);
        ctx.stroke();
      }
    }
  }
}

interface PooledCaptureTarget {
  canvas: HTMLCanvasElement;
  renderer: GLRenderer;
  compCanvas: HTMLCanvasElement;
  compCtx: CanvasRenderingContext2D | null;
  alphaCanvas: HTMLCanvasElement | null;
  alphaCtx: CanvasRenderingContext2D | null;
}

// 复用离屏 WebGL2 上下文与 4K 贴图缓存，避免 Agent 连续抓帧/九宫格反复重建与上传贴图。
let pooledCapture: PooledCaptureTarget | null = null;

function acquireCaptureRenderer(
  width: number,
  height: number,
  textureSource: TextureSource,
): PooledCaptureTarget {
  if (!pooledCapture) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const renderer = new GLRenderer(canvas, { alpha: true, preserveDrawingBuffer: true });
    const { compCanvas, compCtx } = createOpaqueCompCanvas(width, height);
    pooledCapture = { canvas, renderer, compCanvas, compCtx, alphaCanvas: null, alphaCtx: null };
  } else if (pooledCapture.canvas.width !== width || pooledCapture.canvas.height !== height) {
    pooledCapture.canvas.width = width;
    pooledCapture.canvas.height = height;
    pooledCapture.compCanvas.width = width;
    pooledCapture.compCanvas.height = height;
    if (pooledCapture.alphaCanvas) {
      pooledCapture.alphaCanvas.width = width;
      pooledCapture.alphaCanvas.height = height;
    }
  }
  pooledCapture.renderer.source = textureSource;
  return pooledCapture;
}

/** 释放共享的离屏捕获 WebGL2 上下文与纹理显存（切工程或卸载时调用）。 */
export function disposeCaptureRenderer(): void {
  if (!pooledCapture) return;
  pooledCapture.renderer.dispose();
  pooledCapture = null;
}

/** 确定性离屏渲染单帧为 JPEG Blob（脱离 rAF 供 MJPEG→MP4 逐帧编码使用，支持相机/ROI 与旋转）。 */
export async function renderOffscreenFrameJpegBlob(
  project: Live2dProject,
  textureSource: TextureSource,
  params: Record<string, number>,
  opts: {
    width: number;
    height: number;
    clear?: RGBA;
    quality?: number;
    camera?: CameraView;
    rotationDeg?: number;
    evalOpts?: EvaluateOptions;
  },
): Promise<Blob> {
  const { canvas: glCanvas, renderer, compCanvas, compCtx } = acquireCaptureRenderer(
    opts.width,
    opts.height,
    textureSource,
  );
  if (!compCtx) throw new Error('无法创建离屏视频 2D 合成上下文');
  const rawScene = evaluateProject(project, params, opts.evalOpts);
  const cam = opts.camera ?? defaultCamera(project, opts.width, opts.height);
  const rot = opts.rotationDeg ?? 0;
  const scene = Math.abs(rot) > 1e-3 ? rotateEvaluatedSceneAround(rawScene, cam.x, cam.y, rot) : rawScene;
  renderer.renderScene(scene, cam, { clear: [0, 0, 0, 0] });
  compositeGlToOpaque2d(glCanvas, compCanvas, compCtx, opts.clear ?? [0.106, 0.106, 0.106, 1]);
  return serializeCanvasJpeg(compCanvas, opts.quality ?? 0.9);
}

/** 确定性离屏渲染单帧为无损透明 PNG Blob（供 MPNG→ProRes 4444 MOV 逐帧编码使用）。 */
export async function renderOffscreenFramePngBlob(
  project: Live2dProject,
  textureSource: TextureSource,
  params: Record<string, number>,
  opts: {
    width: number;
    height: number;
    clear?: RGBA;
    camera?: CameraView;
    rotationDeg?: number;
    evalOpts?: EvaluateOptions;
  },
): Promise<Blob> {
  const target = acquireCaptureRenderer(opts.width, opts.height, textureSource);
  if (!target.alphaCanvas || !target.alphaCtx) {
    const created = createTransparentCompCanvas(opts.width, opts.height);
    if (!created.alphaCtx) throw new Error('无法创建离屏透明视频 2D 合成上下文');
    target.alphaCanvas = created.alphaCanvas;
    target.alphaCtx = created.alphaCtx;
  }
  const rawScene = evaluateProject(project, params, opts.evalOpts);
  const cam = opts.camera ?? defaultCamera(project, opts.width, opts.height);
  const rot = opts.rotationDeg ?? 0;
  const scene = Math.abs(rot) > 1e-3 ? rotateEvaluatedSceneAround(rawScene, cam.x, cam.y, rot) : rawScene;
  target.renderer.renderScene(scene, cam, { clear: [0, 0, 0, 0] });
  compositeGlToTransparent2d(target.canvas, target.alphaCanvas, target.alphaCtx, opts.clear);
  return serializeCanvasPng(target.alphaCanvas);
}

function filterRenderCommandsForIsolation(
  commands: EvaluatedScene['renderCommands'],
  isolateMeshIds: ReadonlySet<string>,
): EvaluatedScene['renderCommands'] {
  // 裁剪掉不含目标网格的空 openGroup/closeGroup 对，同时保留目标所在父组的混合与不透明度语义。
  type Frame = { cmd: EvaluatedScene['renderCommands'][number]; children: EvaluatedScene['renderCommands'] };
  const root: Frame = { cmd: { kind: 'openGroup', partId: '__root__' }, children: [] };
  const stack: Frame[] = [root];
  for (const cmd of commands) {
    if (cmd.kind === 'openGroup') {
      stack.push({ cmd, children: [] });
    } else if (cmd.kind === 'closeGroup') {
      if (stack.length <= 1) continue;
      const done = stack.pop()!;
      if (done.children.length > 0) {
        const parent = stack[stack.length - 1]!;
        parent.children.push(done.cmd, ...done.children, cmd);
      }
    } else if (isolateMeshIds.has(cmd.meshId)) {
      stack[stack.length - 1]!.children.push(cmd);
    }
  }
  while (stack.length > 1) {
    const done = stack.pop()!;
    if (done.children.length > 0) {
      stack[stack.length - 1]!.children.push(done.cmd, ...done.children);
    }
  }
  return root.children;
}

export function applySceneFiltersAndAlignment(
  scene: EvaluatedScene,
  restScene: EvaluatedScene,
  opts: Pick<CaptureFrameOptions, 'isolateMeshIds' | 'removeParentMotionTarget'>,
): EvaluatedScene {
  let out = scene;
  if (opts.isolateMeshIds && opts.isolateMeshIds.size > 0) {
    const filteredMeshes = scene.orderedMeshes.filter((m) => opts.isolateMeshIds!.has(m.id));
    // GLRenderer 遍历 renderCommands；必须同步过滤 renderCommands 但保留完整 meshes 字典供外部蒙版引用。
    const filteredCmds = filterRenderCommandsForIsolation(scene.renderCommands, opts.isolateMeshIds);
    out = { ...out, orderedMeshes: filteredMeshes, renderCommands: filteredCmds };
  }
  const alignId = opts.removeParentMotionTarget;
  if (alignId) {
    const restTarget = restScene.meshes[alignId];
    const curTarget = out.meshes[alignId];
    if (restTarget && curTarget) {
      const fit = solveProcrustesRigid2D(restTarget.positions, curTarget.positions);
      if (fit) {
        // 对齐全部 scene.meshes（含被隔离网格引用的外部裁剪蒙版），防止蒙版与目标错位。
        const invCos = fit.cos;
        const invSin = -fit.sin;
        const alignPts = (src: readonly number[] | Float32Array): number[] => {
          const dst = new Array<number>(src.length);
          for (let i = 0; i + 1 < src.length; i += 2) {
            const dx = src[i]! - fit.curCx;
            const dy = src[i + 1]! - fit.curCy;
            dst[i] = fit.restCx + dx * invCos - dy * invSin;
            dst[i + 1] = fit.restCy + dx * invSin + dy * invCos;
          }
          return dst;
        };
        const alignedMeshes: EvaluatedScene['meshes'] = {};
        for (const [mid, m] of Object.entries(out.meshes)) {
          alignedMeshes[mid] = { ...m, positions: alignPts(m.positions) };
        }
        const alignedOrdered = out.orderedMeshes.map((m) => alignedMeshes[m.id] ?? m);
        out = { ...out, meshes: alignedMeshes, orderedMeshes: alignedOrdered };
      }
    }
  }
  return out;
}

function drawWeightHeatmapOverlay(
  ctx: CanvasRenderingContext2D,
  scene: EvaluatedScene,
  cam: CameraView,
  meshId: string,
  weights: readonly number[],
): void {
  const m = scene.meshes[meshId];
  if (!m) return;
  const vCount = Math.floor(m.positions.length / 2);
  for (let i = 0; i < vCount; i++) {
    const w = Math.max(0, Math.min(1, weights[i] ?? 0));
    const sx = (m.positions[i * 2]! - cam.x) * cam.scale + cam.width * 0.5;
    const sy = (m.positions[i * 2 + 1]! - cam.y) * cam.scale + cam.height * 0.5;
    const hue = (1 - w) * 240;
    ctx.fillStyle = `hsla(${hue}, 90%, 52%, ${0.35 + w * 0.6})`;
    ctx.beginPath();
    ctx.arc(sx, sy, 2.5 + w * 3.5, 0, Math.PI * 2);
    ctx.fill();
  }
}

function drawCheckerBg(ctx: CanvasRenderingContext2D, w: number, h: number): void {
  const sz = 16;
  for (let y = 0; y < h; y += sz) {
    for (let x = 0; x < w; x += sz) {
      ctx.fillStyle = ((x / sz + y / sz) & 1) === 0 ? '#2b2d31' : '#3a3d42';
      ctx.fillRect(x, y, sz, sz);
    }
  }
}

function collectTargetMeshIds(project: Live2dProject, target: string): string[] {
  const meshHit = project.meshes.filter((m) => m.id === target || m.name === target);
  if (meshHit.length > 0) return meshHit.map((m) => m.id);
  const partHit = project.parts.find((p) => p.id === target || p.name === target);
  if (partHit) {
    const ids: string[] = [];
    const partMap = new Map(project.parts.map((p) => [p.id, p]));
    const visit = (p: typeof partHit) => {
      for (const ch of p.children) {
        if (ch.kind === 'mesh') ids.push(ch.id);
        else {
          const sub = partMap.get(ch.id);
          if (sub) visit(sub);
        }
      }
    };
    visit(partHit);
    return ids;
  }
  const defHit = project.deformers.find((d) => d.id === target || d.name === target);
  if (defHit) {
    const ownedDefs = new Set<string>([defHit.id]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const d of project.deformers) {
        if (d.parent && ownedDefs.has(d.parent) && !ownedDefs.has(d.id)) {
          ownedDefs.add(d.id);
          grew = true;
        }
      }
    }
    return project.meshes.filter((m) => m.parent && ownedDefs.has(m.parent)).map((m) => m.id);
  }
  return [];
}

/** 离屏渲染单个姿势并叠加可选网格/变形器线框。 */
export function captureLive2dFrame(
  project: Live2dProject,
  textureSource: TextureSource,
  opts: CaptureFrameOptions = {},
): { canvas: HTMLCanvasElement; metrics: SceneMetrics } {
  const w = opts.width ?? 512;
  const h = opts.height ?? 512;
  const { canvas: glCanvas, renderer } = acquireCaptureRenderer(w, h, textureSource);
  const restScene = evaluateProject(project, project.restPose);
  const rawScene = evaluateProject(project, opts.params ?? {});
  const filtered = applySceneFiltersAndAlignment(rawScene, restScene, opts);
  const cam = opts.camera ?? defaultCamera(project, w, h);
  const rot = opts.rotationDeg ?? 0;
  const scene = Math.abs(rot) > 1e-3 ? rotateEvaluatedSceneAround(filtered, cam.x, cam.y, rot) : filtered;
  renderer.renderScene(scene, cam, { clear: opts.clear ?? [0.106, 0.106, 0.106, 1] });

  const out = document.createElement('canvas');
  out.width = w;
  out.height = h;
  const ctx = out.getContext('2d');
  if (!ctx) {
    throw new Error('无法创建 2D 合成上下文');
  }
  ctx.drawImage(glCanvas, 0, 0);
  if (opts.showMeshOverlay || opts.showDeformerOverlay) {
    drawOverlays(ctx, scene, cam, Boolean(opts.showMeshOverlay), Boolean(opts.showDeformerOverlay));
  }
  if (opts.weightOverlay) {
    drawWeightHeatmapOverlay(ctx, scene, cam, opts.weightOverlay.meshId, opts.weightOverlay.weights);
  }
  return { canvas: out, metrics: computeSceneMetrics(scene, restScene) };
}

/**
 * 局部高清 ROI 截图或最多 9 帧多时间点接触表渲染（支持图层隔离、权重热力图与去父级刚体运动）。
 */
export function captureRegionContactSheet(
  project: Live2dProject,
  textureSource: TextureSource,
  opts: CaptureRegionOptions = {},
): {
  canvas: HTMLCanvasElement;
  cols: number;
  rows: number;
  cells: Array<{ time: number | null; target?: string; nonRigidPct: number; flippedTriangles: number; maxEdgeStretch: number }>;
  roi: { x: number; y: number; width: number; height: number };
} {
  const clip = opts.clipId
    ? project.clips.find((c) => c.id === opts.clipId || c.name === opts.clipId) ?? null
    : null;
  if (opts.clipId && !clip) throw new Error(`未找到动作片段：${opts.clipId}`);
  const sampleTimes: Array<number | null> =
    opts.times && opts.times.length > 0
      ? opts.times.slice(0, 9)
      : [clip ? (opts.time ?? 0) : null];

  const restScene = evaluateProject(project, project.restPose);
  if (opts.roi !== undefined) validateWorldRoi(opts.roi);
  const batchTargets = opts.targets && opts.targets.length > 0 ? opts.targets.slice(0, 9) : null;
  if (batchTargets && batchTargets.length > 1) {
    if (opts.times && opts.times.length > 0) {
      throw new Error('批量 targets 与 times 互斥，请改用 time 指定单一时刻');
    }
    // 批量多目标接触表模式：每格独立计算对应目标的世界包围盒与局部指标，并同步预热物理。
    const bCols = Math.max(1, Math.min(3, opts.columns ?? Math.min(3, batchTargets.length)));
    const bRows = Math.ceil(batchTargets.length / bCols);
    const bCellW = Math.max(160, Math.min(1024, Math.round(opts.width ?? 320)));
    const bCellH = Math.max(160, Math.min(1024, Math.round(opts.height ?? 320)));
    const bPad = Math.max(0, opts.padding ?? 60);
    const bBg = opts.background ?? 'dark';
    const bClear: RGBA = bBg === 'light' ? [0.95, 0.95, 0.96, 1] : bBg === 'transparent' || bBg === 'checker' ? [0, 0, 0, 0] : [0.106, 0.106, 0.106, 1];
    const bParams: Record<string, number> = {};
    for (const p of project.parameters) bParams[p.id] = project.restPose[p.id] ?? p.default;
    if (opts.params) Object.assign(bParams, opts.params);
    const bTime = clip ? (opts.time ?? 0) : null;
    let rawEvalParams = bParams;
    if (clip && bTime !== null) {
      const bIncludePhysics = opts.includePhysics !== false && project.physics.groups.length > 0;
      if (bIncludePhysics && bTime > 0) {
        const phys = new PhysicsEngine(project.physics, project.parameters);
        const fps = 30;
        const steps = Math.min(600, Math.max(1, Math.ceil(bTime * fps)));
        const dt = bTime / steps;
        const p0 = evaluateClip(clip, 0, { ...bParams }, 1, { roles: project.parameterRoles }).parameters;
        phys.stabilization(p0);
        let fp = p0;
        for (let s = 1; s <= steps; s++) {
          fp = evaluateClip(clip, s * dt, { ...bParams }, 1, { roles: project.parameterRoles }).parameters;
          phys.evaluate(fp, dt);
        }
        rawEvalParams = fp;
      } else {
        rawEvalParams = evaluateClip(clip, bTime, { ...bParams }, 1, { roles: project.parameterRoles }).parameters;
      }
    }
    const rawScene = evaluateProject(project, rawEvalParams);
    const { canvas: bGl, renderer: bRen } = acquireCaptureRenderer(bCellW, bCellH, textureSource);
    const bSheet = document.createElement('canvas');
    bSheet.width = bCellW * bCols;
    bSheet.height = bCellH * bRows;
    const bCtx = bSheet.getContext('2d');
    if (!bCtx) throw new Error('无法创建批量局部接触表 2D 上下文');
    if (bBg === 'light') { bCtx.fillStyle = '#f3f4f6'; bCtx.fillRect(0, 0, bSheet.width, bSheet.height); }
    else if (bBg === 'checker') drawCheckerBg(bCtx, bSheet.width, bSheet.height);
    else if (bBg !== 'transparent') { bCtx.fillStyle = '#1b1b1b'; bCtx.fillRect(0, 0, bSheet.width, bSheet.height); }
    const bCells: Array<{ time: number | null; target?: string; nonRigidPct: number; flippedTriangles: number; maxEdgeStretch: number }> = [];
    const explicitIso =
      opts.isolateTargets && opts.isolateTargets.length > 0
        ? new Set(opts.isolateTargets.flatMap((t) => collectTargetMeshIds(project, t)))
        : null;
    for (let i = 0; i < batchTargets.length; i++) {
      const tName = batchTargets[i]!;
      const mids = collectTargetMeshIds(project, tName);
      if (mids.length === 0) throw new Error(`未找到目标对象：${tName}`);
      const midSet = new Set(mids);
      let bx0 = Infinity; let by0 = Infinity; let bx1 = -Infinity; let by1 = -Infinity;
      for (const mid of mids) {
        const pos = rawScene.meshes[mid]?.positions ?? restScene.meshes[mid]?.positions;
        if (!pos) continue;
        for (let k = 0; k + 1 < pos.length; k += 2) {
          const x = pos[k]!; const y = pos[k + 1]!;
          if (x < bx0) bx0 = x; if (y < by0) by0 = y; if (x > bx1) bx1 = x; if (y > by1) by1 = y;
        }
      }
      const bRoi = Number.isFinite(bx0)
        ? { x: bx0 - bPad, y: by0 - bPad, width: Math.max(16, bx1 - bx0 + bPad * 2), height: Math.max(16, by1 - by0 + bPad * 2) }
        : { x: 0, y: 0, width: project.canvas.width, height: project.canvas.height };
      const bCam: CameraView = {
        x: bRoi.x + bRoi.width * 0.5,
        y: bRoi.y + bRoi.height * 0.5,
        scale: Math.min(bCellW / bRoi.width, bCellH / bRoi.height) * 0.96,
        width: bCellW,
        height: bCellH,
      };
      const bIso = explicitIso ?? (opts.showNeighbors === false ? midSet : undefined);
      const bScene = applySceneFiltersAndAlignment(rawScene, restScene, {
        isolateMeshIds: bIso,
        removeParentMotionTarget: opts.removeParentMotion ? mids[0] : undefined,
      });
      bRen.renderScene(bScene, bCam, { clear: bClear });
      const ox = (i % bCols) * bCellW;
      const oy = Math.floor(i / bCols) * bCellH;
      bCtx.drawImage(bGl, ox, oy);
      if (opts.showMeshOverlay || opts.showDeformerOverlay) {
        bCtx.save(); bCtx.translate(ox, oy);
        drawOverlays(bCtx, bScene, bCam, Boolean(opts.showMeshOverlay), Boolean(opts.showDeformerOverlay));
        bCtx.restore();
      }
      // 指标场景仅保留当前目标网格，避免多个单元格重复上报全场翻转或拉伸值。
      const metricScene = {
        ...rawScene,
        orderedMeshes: rawScene.orderedMeshes.filter((m) => midSet.has(m.id)),
      };
      const met = computeSceneMetrics(metricScene, restScene);
      const primary = mids[0]!;
      const nr = rawScene.meshes[primary] && restScene.meshes[primary]
        ? computeProcrustesNonRigidPct(restScene.meshes[primary]!.positions, rawScene.meshes[primary]!.positions)
        : 0;
      bCells.push({ time: bTime === null ? null : Math.round(bTime * 100) / 100, target: tName, nonRigidPct: nr, flippedTriangles: met.flippedTriangles, maxEdgeStretch: Math.round(met.maxEdgeStretch * 100) / 100 });
      bCtx.strokeStyle = '#444444'; bCtx.lineWidth = 1; bCtx.strokeRect(ox + 0.5, oy + 0.5, bCellW - 1, bCellH - 1);
      bCtx.fillStyle = 'rgba(0,0,0,0.72)'; bCtx.fillRect(ox + 4, oy + 4, Math.min(bCellW - 8, 260), 20);
      bCtx.fillStyle = met.flippedTriangles > 0 ? '#ef4444' : '#e5e7eb'; bCtx.font = '11px monospace';
      bCtx.fillText(`${tName} | nr:${nr.toFixed(2)}% f:${met.flippedTriangles}`, ox + 8, oy + 17);
    }
    return { canvas: bSheet, cols: bCols, rows: bRows, cells: bCells, roi: { x: 0, y: 0, width: project.canvas.width, height: project.canvas.height } };
  }

  const cols = Math.max(1, Math.min(3, opts.columns ?? Math.min(3, sampleTimes.length)));
  const rows = Math.ceil(sampleTimes.length / cols);
  const cellW = Math.max(160, Math.min(1024, Math.round(opts.width ?? (sampleTimes.length === 1 ? 768 : 320))));
  const cellH = Math.max(160, Math.min(1024, Math.round(opts.height ?? (sampleTimes.length === 1 ? 768 : 320))));

  const effectiveTarget = opts.target ?? (batchTargets?.length === 1 ? batchTargets[0] : undefined);
  const targetMeshIds = effectiveTarget ? collectTargetMeshIds(project, effectiveTarget) : [];
  if (effectiveTarget && targetMeshIds.length === 0) throw new Error(`未找到目标对象：${effectiveTarget}`);
  const primaryMeshId = targetMeshIds[0];

  let isolateSet: Set<string> | undefined;
  if (opts.isolateTargets && opts.isolateTargets.length > 0) {
    isolateSet = new Set<string>();
    for (const t of opts.isolateTargets) {
      for (const mid of collectTargetMeshIds(project, t)) isolateSet.add(mid);
    }
  } else if (opts.showNeighbors === false && targetMeshIds.length > 0) {
    isolateSet = new Set(targetMeshIds);
  }

  let weightOverlay: { meshId: string; weights: readonly number[] } | undefined;
  if (opts.showWeightMap && primaryMeshId) {
    const g = project.authoring.vertexGroups.find((vg) => vg.mesh === primaryMeshId && vg.name === opts.showWeightMap);
    if (!g) throw new Error(`网格 ${primaryMeshId} 未找到权重组 "${opts.showWeightMap}"`);
    weightOverlay = { meshId: primaryMeshId, weights: g.weights };
  }

  const baseParams: Record<string, number> = {};
  for (const p of project.parameters) baseParams[p.id] = project.restPose[p.id] ?? p.default;
  if (opts.params) Object.assign(baseParams, opts.params);

  const includePhysics = Boolean(clip && opts.includePhysics !== false && project.physics.groups.length > 0);
  const phys = includePhysics ? new PhysicsEngine(project.physics, project.parameters) : null;
  const maxT = clip ? Math.max(...sampleTimes.map((t) => t ?? 0)) : 0;
  const physFrames = new Map<number, Record<string, number>>();
  if (clip && phys && maxT > 0) {
    const fps = 30;
    const steps = Math.min(600, Math.max(1, Math.ceil(maxT * fps)));
    const dt = maxT / steps;
    const p0 = evaluateClip(clip, 0, { ...baseParams }, 1, { roles: project.parameterRoles }).parameters;
    phys.stabilization(p0);
    const wanted = sampleTimes.filter((t): t is number => t !== null);
    for (let i = 0; i <= steps; i++) {
      const t = i * dt;
      const fp = evaluateClip(clip, t, { ...baseParams }, 1, { roles: project.parameterRoles }).parameters;
      if (i > 0) phys.evaluate(fp, dt);
      for (const wt of wanted) {
        if (!physFrames.has(wt) && Math.abs(t - wt) <= dt * 0.6) physFrames.set(wt, { ...fp });
      }
    }
  }

  const resolveParamsAt = (t: number | null): Record<string, number> => {
    if (!clip || t === null) return { ...baseParams };
    return physFrames.get(t) ?? evaluateClip(clip, t, { ...baseParams }, 1, { roles: project.parameterRoles }).parameters;
  };

  const pad = Math.max(0, opts.padding ?? 80);
  let roi = opts.roi ? { ...opts.roi } : null;
  if (!roi) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    const expandBox = (sc: EvaluatedScene) => {
      const list = targetMeshIds.length > 0 ? targetMeshIds : sc.orderedMeshes.filter((m) => m.visible).map((m) => m.id);
      for (const mid of list) {
        const p = sc.meshes[mid]?.positions;
        if (!p) continue;
        for (let i = 0; i + 1 < p.length; i += 2) {
          const x = p[i]!;
          const y = p[i + 1]!;
          if (x < minX) minX = x;
          if (y < minY) minY = y;
          if (x > maxX) maxX = x;
          if (y > maxY) maxY = y;
        }
      }
    };
    expandBox(restScene);
    if (!opts.removeParentMotion) {
      for (const t of sampleTimes) expandBox(evaluateProject(project, resolveParamsAt(t)));
    }
    if (!Number.isFinite(minX)) {
      roi = { x: 0, y: 0, width: project.canvas.width, height: project.canvas.height };
    } else {
      roi = { x: minX - pad, y: minY - pad, width: Math.max(16, maxX - minX + pad * 2), height: Math.max(16, maxY - minY + pad * 2) };
    }
  }

  const cam: CameraView = {
    x: roi.x + roi.width * 0.5,
    y: roi.y + roi.height * 0.5,
    scale: Math.min(cellW / Math.max(1, roi.width), cellH / Math.max(1, roi.height)) * 0.96,
    width: cellW,
    height: cellH,
  };
  const bg = opts.background ?? 'dark';
  const clear: RGBA = bg === 'light' ? [0.95, 0.95, 0.96, 1] : bg === 'transparent' || bg === 'checker' ? [0, 0, 0, 0] : [0.106, 0.106, 0.106, 1];
  const { canvas: glCanvas, renderer } = acquireCaptureRenderer(cellW, cellH, textureSource);

  const sheet = document.createElement('canvas');
  sheet.width = cellW * cols;
  sheet.height = cellH * rows;
  const ctx = sheet.getContext('2d');
  if (!ctx) throw new Error('无法创建局部接触表 2D 上下文');
  if (bg === 'light') {
    ctx.fillStyle = '#f3f4f6';
    ctx.fillRect(0, 0, sheet.width, sheet.height);
  } else if (bg === 'checker') {
    drawCheckerBg(ctx, sheet.width, sheet.height);
  } else if (bg !== 'transparent') {
    ctx.fillStyle = '#1b1b1b';
    ctx.fillRect(0, 0, sheet.width, sheet.height);
  }

  const cells: Array<{ time: number | null; nonRigidPct: number; flippedTriangles: number; maxEdgeStretch: number }> = [];
  for (let i = 0; i < sampleTimes.length; i++) {
    const t = sampleTimes[i]!;
    const rawScene = evaluateProject(project, resolveParamsAt(t));
    const scene = applySceneFiltersAndAlignment(rawScene, restScene, {
      isolateMeshIds: isolateSet,
      removeParentMotionTarget: opts.removeParentMotion ? primaryMeshId : undefined,
    });
    renderer.renderScene(scene, cam, { clear });
    const ox = (i % cols) * cellW;
    const oy = Math.floor(i / cols) * cellH;
    ctx.drawImage(glCanvas, ox, oy);
    ctx.save();
    ctx.translate(ox, oy);
    if (opts.showMeshOverlay || opts.showDeformerOverlay) {
      drawOverlays(ctx, scene, cam, Boolean(opts.showMeshOverlay), Boolean(opts.showDeformerOverlay));
    }
    if (weightOverlay) {
      drawWeightHeatmapOverlay(ctx, scene, cam, weightOverlay.meshId, weightOverlay.weights);
    }
    ctx.restore();
    const metrics = computeSceneMetrics(scene, restScene);
    const nrPct = primaryMeshId && rawScene.meshes[primaryMeshId] && restScene.meshes[primaryMeshId]
      ? computeProcrustesNonRigidPct(restScene.meshes[primaryMeshId]!.positions, rawScene.meshes[primaryMeshId]!.positions)
      : 0;
    cells.push({
      time: t === null ? null : Math.round(t * 100) / 100,
      nonRigidPct: nrPct,
      flippedTriangles: metrics.flippedTriangles,
      maxEdgeStretch: Math.round(metrics.maxEdgeStretch * 100) / 100,
    });
    if (sampleTimes.length > 1) {
      ctx.strokeStyle = '#444444';
      ctx.lineWidth = 1;
      ctx.strokeRect(ox + 0.5, oy + 0.5, cellW - 1, cellH - 1);
      ctx.fillStyle = 'rgba(0,0,0,0.68)';
      ctx.fillRect(ox + 4, oy + 4, Math.min(cellW - 8, 220), 20);
      ctx.fillStyle = metrics.flippedTriangles > 0 ? '#ef4444' : '#e5e7eb';
      ctx.font = '11px monospace';
      const label = t === null ? 'rest' : `${t.toFixed(2)}s`;
      ctx.fillText(`${label} | nr:${nrPct.toFixed(2)}% f:${metrics.flippedTriangles} s:${metrics.maxEdgeStretch.toFixed(2)}`, ox + 8, oy + 17);
    }
  }
  return {
    canvas: sheet,
    cols,
    rows,
    cells,
    roi: {
      x: Math.round(roi.x * 10) / 10,
      y: Math.round(roi.y * 10) / 10,
      width: Math.round(roi.width * 10) / 10,
      height: Math.round(roi.height * 10) / 10,
    },
  };
}

function buildDefaultPoseGrid(project: Live2dProject): PoseSpec[] {
  const hasX = project.parameters.find((p) => p.id === 'ParamAngleX');
  const hasY = project.parameters.find((p) => p.id === 'ParamAngleY');
  const px = hasX?.id ?? project.parameters[0]?.id;
  const py = hasY?.id ?? project.parameters[1]?.id;
  const pMinX = hasX?.min ?? (px ? project.parameters.find((p) => p.id === px)!.min : -1);
  const pMaxX = hasX?.max ?? (px ? project.parameters.find((p) => p.id === px)!.max : 1);
  const pDefX = hasX?.default ?? (px ? project.parameters.find((p) => p.id === px)!.default : 0);
  const pMinY = hasY?.min ?? (py ? project.parameters.find((p) => p.id === py)!.min : -1);
  const pMaxY = hasY?.max ?? (py ? project.parameters.find((p) => p.id === py)!.max : 1);
  const pDefY = hasY?.default ?? (py ? project.parameters.find((p) => p.id === py)!.default : 0);

  const xs = [pMinX, pDefX, pMaxX];
  const ys = [pMaxY, pDefY, pMinY];
  const poses: PoseSpec[] = [];
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      const params: Record<string, number> = {};
      if (px) params[px] = xs[c]!;
      if (py) params[py] = ys[r]!;
      const label = px && py
        ? `${px}=${xs[c]!.toFixed(0)} ${py}=${ys[r]!.toFixed(0)}`
        : px
          ? `${px}=${xs[c]!.toFixed(0)}`
          : 'Rest';
      poses.push({ label, params });
    }
  }
  return poses;
}

/** 生成 3×3 多姿势 RSI 审阅图及每格定量撕裂/翻转/包围盒指标。 */
export function capturePoseGridSheet(
  project: Live2dProject,
  textureSource: TextureSource,
  opts: CapturePoseGridOptions = {},
): {
  canvas: HTMLCanvasElement;
  cells: { label: string; metrics: SceneMetrics }[];
  summary: { totalDegenerate: number; totalFlipped: number; maxEdgeStretch: number };
} {
  const cellW = opts.cellWidth ?? 320;
  const cellH = opts.cellHeight ?? 320;
  const cols = opts.cols ?? 3;
  const poses = opts.poses ?? buildDefaultPoseGrid(project);
  const rows = Math.ceil(poses.length / cols);

  const { canvas: glCanvas, renderer } = acquireCaptureRenderer(cellW, cellH, textureSource);

  const sheet = document.createElement('canvas');
  sheet.width = cellW * cols;
  sheet.height = cellH * rows;
  const ctx = sheet.getContext('2d');
  if (!ctx) {
    throw new Error('无法创建 RSI 拼图 2D 上下文');
  }
  ctx.fillStyle = '#1b1b1b';
  ctx.fillRect(0, 0, sheet.width, sheet.height);

  const restScene = evaluateProject(project, project.restPose);
  const cam = defaultCamera(project, cellW, cellH);
  const cells: { label: string; metrics: SceneMetrics }[] = [];
  let totalDegenerate = 0;
  let totalFlipped = 0;
  let maxEdgeStretch = 1;

  for (let i = 0; i < poses.length; i++) {
    const pose = poses[i]!;
    const scene = evaluateProject(project, pose.params);
    renderer.renderScene(scene, cam, { clear: opts.clear ?? [0.106, 0.106, 0.106, 1] });
    const col = i % cols;
    const row = Math.floor(i / cols);
    const ox = col * cellW;
    const oy = row * cellH;
    ctx.drawImage(glCanvas, ox, oy);
    if (opts.showMeshOverlay || opts.showDeformerOverlay) {
      ctx.save();
      ctx.translate(ox, oy);
      drawOverlays(ctx, scene, cam, Boolean(opts.showMeshOverlay), Boolean(opts.showDeformerOverlay));
      ctx.restore();
    }
    const metrics = computeSceneMetrics(scene, restScene);
    totalDegenerate += metrics.degenerateTriangles;
    totalFlipped += metrics.flippedTriangles;
    if (metrics.maxEdgeStretch > maxEdgeStretch) maxEdgeStretch = metrics.maxEdgeStretch;
    cells.push({ label: pose.label, metrics });

    ctx.strokeStyle = '#444444';
    ctx.lineWidth = 1;
    ctx.strokeRect(ox + 0.5, oy + 0.5, cellW - 1, cellH - 1);
    ctx.fillStyle = 'rgba(0,0,0,0.65)';
    ctx.fillRect(ox + 4, oy + 4, cellW - 8, 20);
    ctx.fillStyle = metrics.flippedTriangles > 0 ? '#ef4444' : '#e5e7eb';
    ctx.font = '11px monospace';
    ctx.fillText(
      `${pose.label} | f:${metrics.flippedTriangles} d:${metrics.degenerateTriangles} s:${metrics.maxEdgeStretch.toFixed(2)}`,
      ox + 8,
      oy + 17,
    );
  }

  return {
    canvas: sheet,
    cells,
    summary: { totalDegenerate, totalFlipped, maxEdgeStretch },
  };
}
