/**
 * 3×3 交互式光标追踪与实时物理响应预览网格渲染器。
 */

import type { Live2dProject } from '../core/model';
import {
  simulateCursorTracking,
  type TrackingPreviewOptions,
  type TrackingSimulationResult,
} from '../core/runtimePreview';
import { capturePoseGridSheet, type PoseSpec } from './capture';
import type { TextureSource } from './gl';

export interface CaptureTrackingGridOptions extends TrackingPreviewOptions {
  tileSize?: number;
  showMeshOverlay?: boolean;
  showDeformerOverlay?: boolean;
}

export interface TrackingGridCaptureResult {
  canvas: HTMLCanvasElement;
  width: number;
  height: number;
  cols: number;
  rows: number;
  simulation: TrackingSimulationResult;
}

/** 运行光标追踪仿真并将 9 帧结果渲染为带光标准星与物理响应 HUD 的 3×3 网格。 */
export function captureTrackingPreviewGrid(
  project: Live2dProject,
  textureSource: TextureSource,
  opts: CaptureTrackingGridOptions = {},
): TrackingGridCaptureResult {
  const tileSize = opts.tileSize ?? 320;
  if (typeof tileSize !== 'number' || !Number.isInteger(tileSize) || tileSize < 160 || tileSize > 640) {
    throw new Error(`tracking tileSize 必须是 160..640 的整数（收到 ${String(opts.tileSize)}）`);
  }

  const simulation = simulateCursorTracking(project, opts);
  const cols = Math.min(3, Math.max(1, simulation.samples.length));
  const rows = Math.ceil(simulation.samples.length / cols);
  const poses: PoseSpec[] = simulation.samples.map((s) => ({
    label: `${s.label} Δp=${s.physicsDeltaMax.toFixed(1)}`,
    params: s.params,
  }));

  const sheet = capturePoseGridSheet(project, textureSource, {
    cellWidth: tileSize,
    cellHeight: tileSize,
    cols,
    poses,
    showMeshOverlay: opts.showMeshOverlay,
    showDeformerOverlay: opts.showDeformerOverlay,
  });

  // 在每格内叠加半透明光标十字准星，直观对照期望视线与真实头眼朝向。
  const ctx = sheet.canvas.getContext('2d');
  if (ctx) {
    const pad = Math.round(tileSize * 0.14);
    const usable = tileSize - pad * 2;
    for (let i = 0; i < simulation.samples.length; i++) {
      const s = simulation.samples[i]!;
      const col = i % cols;
      const row = Math.floor(i / cols);
      const ox = col * tileSize;
      const oy = row * tileSize;
      const cx = ox + pad + ((s.cursor[0] + 1) * 0.5) * usable;
      const cy = oy + pad + ((s.cursor[1] + 1) * 0.5) * usable;

      ctx.save();
      ctx.strokeStyle = 'rgba(34,211,238,0.85)';
      ctx.fillStyle = 'rgba(34,211,238,0.9)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(cx, cy, 8, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(cx - 12, cy);
      ctx.lineTo(cx + 12, cy);
      ctx.moveTo(cx, cy - 12);
      ctx.lineTo(cx, cy + 12);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(cx, cy, 2.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  return {
    canvas: sheet.canvas,
    width: sheet.canvas.width,
    height: sheet.canvas.height,
    cols,
    rows,
    simulation,
  };
}
