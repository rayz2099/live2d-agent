/**
 * 独立摄影机与 ROI 取景框求值器（纯 TS）。
 *
 * 与 Cubism Animator `.can3` 的 `CImageCanvas` / `CMvEffect_VisualDefault` 对齐：
 * 导出 `.can3` 时写入画幅与首帧构图；多关键帧运镜在编辑器离屏 MP4 导出时逐帧精确求值。
 */

import type { EvaluatedScene } from './eval';
import type { CameraEasing, CameraKeyframe, CameraTrack, Live2dProject } from './model';
import type { CameraView } from '../render/glResources';

export interface WorldRoi {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CameraPose {
  x: number;
  y: number;
  zoom: number;
  rotation: number;
}

export function validateWorldRoi(raw: unknown): WorldRoi {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('roi 必须是包含 { x, y, width, height } 的对象');
  }
  const o = raw as Record<string, unknown>;
  const x = Number(o.x);
  const y = Number(o.y);
  const width = Number(o.width);
  const height = Number(o.height);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height)) {
    throw new Error('roi 的 x/y/width/height 必须是有限数字');
  }
  if (!(width > 0) || !(height > 0)) {
    throw new Error(`roi 宽高必须为正数，收到 ${width}x${height}`);
  }
  return { x, y, width, height };
}

/** 将画布世界坐标 ROI 映射为离屏 WebGL2 CameraView（cover 满幅裁切零黑边，contain 完整入镜）。 */
export function roiToCameraView(
  roi: WorldRoi,
  outW: number,
  outH: number,
  fitMode: 'cover' | 'contain' = 'cover',
): CameraView {
  if (!(roi.width > 0) || !(roi.height > 0)) {
    throw new Error(`ROI 宽高必须大于 0（收到 ${roi.width}x${roi.height}）`);
  }
  const scale = fitMode === 'contain' ? Math.min(outW / roi.width, outH / roi.height) : Math.max(outW / roi.width, outH / roi.height);
  return {
    x: roi.x + roi.width * 0.5,
    y: roi.y + roi.height * 0.5,
    scale,
    width: outW,
    height: outH,
  };
}

function applyCameraEase(u: number, easing: CameraEasing | undefined): number {
  const t = u < 0 ? 0 : u > 1 ? 1 : u;
  switch (easing) {
    case 'stepped':
      return t >= 1 ? 1 : 0;
    case 'easeIn':
      return t * t;
    case 'easeOut':
      return 1 - (1 - t) * (1 - t);
    case 'easeInOut':
      return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
    case 'linear':
    default:
      return t;
  }
}

/** 在指定时刻对摄影机关键帧进行缓动插值。 */
export function sampleCameraPose(track: CameraTrack, time: number): CameraPose {
  const keys: CameraKeyframe[] = [...track.keyframes].sort((a, b) => a.time - b.time);
  if (keys.length === 0) {
    throw new Error(`摄影机 "${track.id}" 缺少关键帧`);
  }
  const first = keys[0]!;
  if (time <= first.time || keys.length === 1) {
    return { x: first.x, y: first.y, zoom: first.zoom, rotation: first.rotation ?? 0 };
  }
  const last = keys[keys.length - 1]!;
  if (time >= last.time) {
    return { x: last.x, y: last.y, zoom: last.zoom, rotation: last.rotation ?? 0 };
  }
  for (let i = 0; i < keys.length - 1; i++) {
    const a = keys[i]!;
    const b = keys[i + 1]!;
    if (time <= b.time) {
      const span = Math.max(1e-6, b.time - a.time);
      const u = applyCameraEase((time - a.time) / span, b.easing ?? a.easing);
      return {
        x: a.x + (b.x - a.x) * u,
        y: a.y + (b.y - a.y) * u,
        zoom: a.zoom + (b.zoom - a.zoom) * u,
        rotation: (a.rotation ?? 0) + ((b.rotation ?? 0) - (a.rotation ?? 0)) * u,
      };
    }
  }
  return { x: last.x, y: last.y, zoom: last.zoom, rotation: last.rotation ?? 0 };
}

/** 将摄影机轨在 time 秒处的构图映射为离屏 CameraView 与旋转角。 */
export function evaluateCameraAtTime(
  track: CameraTrack,
  project: Live2dProject,
  time: number,
  outW: number,
  outH: number,
): { camera: CameraView; rotationDeg: number; pose: CameraPose } {
  const pose = sampleCameraPose(track, time);
  const frameW = Math.max(1, track.width || project.canvas.width);
  const frameH = Math.max(1, track.height || project.canvas.height);
  const fit = Math.min(outW / frameW, outH / frameH);
  const scale = fit * Math.max(0.05, pose.zoom);
  return {
    camera: { x: pose.x, y: pose.y, scale, width: outW, height: outH },
    rotationDeg: pose.rotation,
    pose,
  };
}

/** 当相机存在非零旋转时，对整场网格（含蒙版）绕相机中心反向旋转 -deg，无需修改着色器。 */
export function rotateEvaluatedSceneAround(
  scene: EvaluatedScene,
  cx: number,
  cy: number,
  deg: number,
): EvaluatedScene {
  if (!(Math.abs(deg) > 1e-3)) return scene;
  const rad = (-deg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const rotatePts = (src: readonly number[] | Float32Array): number[] => {
    const out = new Array<number>(src.length);
    for (let i = 0; i + 1 < src.length; i += 2) {
      const dx = src[i]! - cx;
      const dy = src[i + 1]! - cy;
      out[i] = cx + dx * cos - dy * sin;
      out[i + 1] = cy + dx * sin + dy * cos;
    }
    return out;
  };
  const nextMeshes: EvaluatedScene['meshes'] = {};
  for (const [id, mesh] of Object.entries(scene.meshes)) {
    nextMeshes[id] = { ...mesh, positions: rotatePts(mesh.positions) };
  }
  const nextOrdered = scene.orderedMeshes.map((m) => nextMeshes[m.id] ?? m);
  return { ...scene, meshes: nextMeshes, orderedMeshes: nextOrdered };
}

/** 查找绑定到指定动作片段（clipId）的摄影机轨。 */
export function findCameraTrackForClip(project: Live2dProject, clipId: string): CameraTrack | null {
  const cams = project.authoring.cameras;
  if (!cams || cams.length === 0) return null;
  return cams.find((c) => c.clipId === clipId) ?? null;
}

/** 按 ID 或名称查找摄影机轨。 */
export function findCameraTrack(project: Live2dProject, query: string): CameraTrack | null {
  const cams = project.authoring.cameras;
  if (!cams || cams.length === 0) return null;
  const trimmed = query.trim();
  return cams.find((c) => c.id === trimmed || c.name === trimmed) ?? null;
}
