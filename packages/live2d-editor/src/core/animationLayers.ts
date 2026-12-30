/**
 * 非破坏动画分层管理与 Cubism 兼容烘焙引擎（纯 TS）。
 *
 * 将复杂动画拆解为 Base / Acting / HairPhysics / Corrections 等独立层，
 * 支持 override/additive 混合、weight、enabled、solo 与 locked 保护，
 * 烘焙时自动输出兼容 restrictedBeziers 的曲线写回 clip.curves，确保零导出损耗。
 */

import { fitRestrictedBezierSegments } from './curveEdit';
import type { AnimationLayer, Clip, Curve, Live2dProject } from './model';
import { evaluateCurve, isClipBezierRestricted } from './motion';

function cloneCurve(c: Curve): Curve {
  return {
    ...c,
    segments: c.segments.map((s) => ({ ...s })),
  };
}

function findClipOrThrow(project: Live2dProject, clipId?: string): Clip {
  const clip = clipId
    ? project.clips.find((c) => c.id === clipId || c.name === clipId)
    : project.clips[0];
  if (!clip) throw new Error(clipId ? `未找到动作片段：${clipId}` : '当前工程无可用动作片段');
  return clip;
}

function findLayerOrThrow(clip: Clip, layerIdOrName: string): AnimationLayer {
  const layers = clip.layers ?? [];
  const hit = layers.find((l) => l.id === layerIdOrName || l.name === layerIdOrName);
  if (!hit) throw new Error(`片段 ${clip.name} 中未找到动画层：${layerIdOrName}`);
  return hit;
}

/** 首次开启分层时无损把既有 clip.curves 迁入名为 Base 的底层 override 层。 */
export function ensureBaseLayer(clip: Clip): AnimationLayer[] {
  if (!clip.layers || clip.layers.length === 0) {
    clip.layers = [
      {
        id: 'Layer_Base',
        name: 'Base',
        mode: 'override',
        weight: 1,
        enabled: true,
        solo: false,
        locked: false,
        curves: clip.curves.map(cloneCurve),
      },
    ];
  }
  return clip.layers;
}

export function listAnimationLayers(project: Live2dProject, clipId?: string) {
  const clip = findClipOrThrow(project, clipId);
  const layers = clip.layers ?? [];
  return {
    clipId: clip.id,
    clipName: clip.name,
    layerCount: layers.length,
    layers: layers.map((l) => ({
      id: l.id,
      name: l.name,
      mode: l.mode,
      weight: l.weight,
      enabled: l.enabled,
      solo: Boolean(l.solo),
      locked: Boolean(l.locked),
      curveCount: l.curves.length,
      parameters: l.curves.map((c) => c.parameter),
    })),
  };
}

export function createAnimationLayer(
  project: Live2dProject,
  opts: { clipId?: string; id?: string; name: string; mode?: 'override' | 'additive'; weight?: number; enabled?: boolean; locked?: boolean },
) {
  const clip = findClipOrThrow(project, opts.clipId);
  const layers = ensureBaseLayer(clip);
  const name = opts.name.trim();
  if (!name) throw new Error('animation layer name 不能为空');
  const id = opts.id?.trim() || `Layer_${layers.length + 1}_${name.replace(/[^a-zA-Z0-9_]/g, '').slice(0, 12) || 'Custom'}`;
  if (layers.some((l) => l.id === id)) throw new Error(`动画层 ID 已存在：${id}`);
  const mode = opts.mode ?? 'additive';
  if (mode !== 'override' && mode !== 'additive') throw new Error(`不支持的层混合模式：${String(mode)}`);
  const weight = opts.weight ?? 1;
  if (!Number.isFinite(weight) || weight < 0 || weight > 1) throw new Error('层权重 weight 必须在 0..1 之间');
  const layer: AnimationLayer = {
    id,
    name,
    mode,
    weight,
    enabled: opts.enabled !== false,
    solo: false,
    locked: opts.locked === true,
    curves: [],
  };
  layers.push(layer);
  return { clipId: clip.id, layer: { ...layer, curveCount: 0 } };
}

export function updateAnimationLayer(
  project: Live2dProject,
  opts: { clipId?: string; layerId: string; name?: string; mode?: 'override' | 'additive'; weight?: number; enabled?: boolean; solo?: boolean; locked?: boolean },
) {
  const clip = findClipOrThrow(project, opts.clipId);
  ensureBaseLayer(clip);
  const layer = findLayerOrThrow(clip, opts.layerId);
  if (opts.name !== undefined && opts.name.trim()) layer.name = opts.name.trim();
  if (opts.mode !== undefined) {
    if (opts.mode !== 'override' && opts.mode !== 'additive') throw new Error(`不支持的层混合模式：${String(opts.mode)}`);
    layer.mode = opts.mode;
  }
  if (opts.weight !== undefined) {
    if (!Number.isFinite(opts.weight) || opts.weight < 0 || opts.weight > 1) throw new Error('层权重 weight 必须在 0..1 之间');
    layer.weight = opts.weight;
  }
  if (opts.enabled !== undefined) layer.enabled = opts.enabled;
  if (opts.solo !== undefined) layer.solo = opts.solo;
  if (opts.locked !== undefined) layer.locked = opts.locked;
  return { clipId: clip.id, layer: { id: layer.id, name: layer.name, mode: layer.mode, weight: layer.weight, enabled: layer.enabled, solo: Boolean(layer.solo), locked: Boolean(layer.locked), curveCount: layer.curves.length } };
}

export function deleteAnimationLayer(project: Live2dProject, opts: { clipId?: string; layerId: string }) {
  const clip = findClipOrThrow(project, opts.clipId);
  const layers = clip.layers ?? [];
  const idx = layers.findIndex((l) => l.id === opts.layerId || l.name === opts.layerId);
  if (idx < 0) throw new Error(`未找到动画层：${opts.layerId}`);
  if (layers[idx]!.locked) throw new Error(`动画层 "${layers[idx]!.name}" 已锁定，禁止删除`);
  const [removed] = layers.splice(idx, 1);
  return { clipId: clip.id, deletedLayerId: removed!.id, remainingLayers: layers.length };
}

export function setLayerCurve(project: Live2dProject, opts: { clipId?: string; layerId: string; curve: Curve }) {
  const clip = findClipOrThrow(project, opts.clipId);
  ensureBaseLayer(clip);
  const layer = findLayerOrThrow(clip, opts.layerId);
  if (layer.locked) throw new Error(`动画层 "${layer.name}" 已锁定，禁止修改曲线`);
  const next = cloneCurve(opts.curve);
  if (!project.parameters.some((p) => p.id === next.parameter)) {
    throw new Error(`动画层曲线引用了不存在的参数：${next.parameter}`);
  }
  const existing = layer.curves.findIndex((c) => c.parameter === next.parameter);
  if (existing >= 0) layer.curves[existing] = next;
  else layer.curves.push(next);
  return { clipId: clip.id, layerId: layer.id, parameterId: next.parameter, curveCount: layer.curves.length };
}

/** 按 solo/enabled/mode/weight 顺序求值全部启用层并烘焙为 Cubism 兼容的 clip.curves。 */
export function bakeAnimationLayersToClip(
  project: Live2dProject,
  opts: { clipId?: string; sampleRate?: number; parameterIds?: readonly string[] } = {},
) {
  const clip = findClipOrThrow(project, opts.clipId);
  const layers = clip.layers ?? [];
  if (layers.length === 0) {
    return { clipId: clip.id, bakedParameters: 0, activeLayers: 0, note: '当前片段尚未创建分层' };
  }
  const hasSolo = layers.some((l) => l.solo && l.enabled);
  const activeLayers = layers.filter((l) => l.enabled && l.weight > 0 && (!hasSolo || l.solo));
  const paramFilter = opts.parameterIds && opts.parameterIds.length > 0 ? new Set(opts.parameterIds) : null;
  const paramIds = new Set<string>();
  for (const l of activeLayers) {
    for (const c of l.curves) {
      if (!paramFilter || paramFilter.has(c.parameter)) paramIds.add(c.parameter);
    }
  }
  const paramMap = new Map(project.parameters.map((p) => [p.id, p]));
  const fps = Math.max(10, Math.min(60, Math.round(opts.sampleRate ?? Math.min(30, clip.fps || 30))));
  const duration = Math.max(0.1, clip.duration);
  const sampleCount = Math.max(2, Math.min(360, Math.round(duration * fps) + 1));
  const restricted = isClipBezierRestricted(clip);

  const bakedCurves: Curve[] = [];
  for (const pid of paramIds) {
    const pDef = paramMap.get(pid);
    const pDefault = pDef ? (project.restPose[pid] ?? pDef.default) : 0;
    const pLo = pDef ? Math.min(pDef.min, pDef.max) : -Infinity;
    const pHi = pDef ? Math.max(pDef.min, pDef.max) : Infinity;
    const pts: Array<{ time: number; value: number }> = [];
    for (let i = 0; i < sampleCount; i++) {
      const t = (duration * i) / (sampleCount - 1);
      let val = pDefault;
      for (const layer of activeLayers) {
        const lc = layer.curves.find((c) => c.parameter === pid);
        if (!lc) continue;
        const lv = evaluateCurve(lc, t, restricted);
        if (layer.mode === 'additive') val += lv * layer.weight;
        else val = val * (1 - layer.weight) + lv * layer.weight;
      }
      pts.push({ time: t, value: Math.max(pLo, Math.min(pHi, val)) });
    }
    const fit = fitRestrictedBezierSegments(pts, 'monotone', {
      preventOvershoot: true,
      clampRange: pDef ? [pLo, pHi] : undefined,
    });
    bakedCurves.push({
      parameter: pid,
      startTime: pts[0]!.time,
      startValue: pts[0]!.value,
      segments: fit.segments,
      fadeIn: null,
      fadeOut: null,
    });
  }

  // 未参与烘焙的参数曲线原样保留，防止局部重烘焙抹除其他轨道。
  const untouched = clip.curves.filter((c) => !paramIds.has(c.parameter));
  clip.curves = [...untouched, ...bakedCurves];
  return {
    clipId: clip.id,
    activeLayers: activeLayers.length,
    bakedParameters: bakedCurves.length,
    totalCurves: clip.curves.length,
    sampleCount,
  };
}
