/**
 * 连续动作关键帧分镜表（Storyboard）与运动轨迹叠加渲染器。
 *
 * 将连续动画分析（analyzeClipMotion）定位的异常顿挫/动态峰值/均匀采样合成为单张带 HUD 标签与青→洋红轨迹线的接触表，
 * 让仅支持静态图片的模型也能一眼看清时间轴上的连续动态走势。
 */

import { roiToCameraView } from '../core/camera';
import { evaluateProject } from '../core/eval';
import type { Live2dProject } from '../core/model';
import { evaluateClip } from '../core/motion';
import { analyzeClipMotion } from '../core/motionAnalysis';
import { PhysicsEngine } from '../core/physics';
import { applyPhysicsOverridesStep } from '../core/physicsDebug';
import { captureLive2dFrame } from './capture';
import type { CameraView, RGBA, TextureSource } from './gl';

export const STORYBOARD_FOCUS_MODES = ['anomalies', 'uniform', 'peaks'] as const;
export type StoryboardFocusMode = (typeof STORYBOARD_FOCUS_MODES)[number];
const MAX_STORYBOARD_SAMPLES = 1800;

export interface StoryboardOptions {
  clipId?: string;
  startTime?: number;
  endTime?: number;
  fps?: number;
  focus?: StoryboardFocusMode;
  count?: number;
  columns?: number;
  targets?: string[];
  target?: string;
  roi?: { x: number; y: number; width: number; height: number };
  padding?: number;
  width?: number;
  height?: number;
  includePhysics?: boolean;
  motionTrail?: boolean;
  showMeshOverlay?: boolean;
  showDeformerOverlay?: boolean;
  background?: 'dark' | 'light';
}

export interface StoryboardFrameEntry {
  index: number;
  time: number;
  reason: string;
  severity: 'high' | 'medium' | 'peak' | 'uniform';
  energy: number;
  params: Record<string, number>;
}

export interface StoryboardSelection {
  clipId: string;
  clipName: string;
  focus: StoryboardFocusMode;
  range: [number, number];
  fps: number;
  issueCount: number;
  frames: StoryboardFrameEntry[];
  matchedMeshIds: string[];
  trailPoints: Array<{ time: number; points: Record<string, [number, number]> }>;
}

export interface MotionStoryboardResult {
  canvas: HTMLCanvasElement;
  width: number;
  height: number;
  cols: number;
  rows: number;
  clipId: string;
  clipName: string;
  focus: StoryboardFocusMode;
  range: [number, number];
  fps: number;
  issueCount: number;
  roi: { x: number; y: number; width: number; height: number };
  frames: Array<{ index: number; time: number; reason: string; severity: StoryboardFrameEntry['severity']; energy: number }>;
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

function collectMatchingMeshIds(project: Live2dProject, targetNames: readonly string[]): string[] {
  if (targetNames.length === 0) return project.meshes.filter((m) => m.visible).map((m) => m.id);
  const out = new Set<string>();
  const defMap = new Map(project.deformers.map((d) => [d.id, d]));
  for (const name of targetNames) {
    const q = name.trim();
    if (!q) continue;
    const direct = project.meshes.filter((m) => m.id === q || m.name === q);
    if (direct.length > 0) {
      for (const m of direct) out.add(m.id);
      continue;
    }
    const def = project.deformers.find((d) => d.id === q || d.name === q);
    if (def) {
      const owned = new Set<string>([def.id]);
      let grew = true;
      while (grew) {
        grew = false;
        for (const d of defMap.values()) {
          if (d.parent && owned.has(d.parent) && !owned.has(d.id)) {
            owned.add(d.id);
            grew = true;
          }
        }
      }
      for (const m of project.meshes) {
        if (m.parent && owned.has(m.parent)) out.add(m.id);
      }
    }
  }
  return [...out];
}

function centroidOf(pos: readonly number[]): [number, number] | null {
  const n = Math.floor(pos.length / 2);
  if (n === 0) return null;
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < n; i++) {
    sx += pos[i * 2]!;
    sy += pos[i * 2 + 1]!;
  }
  return [sx / n, sy / n];
}

/** 统一从 t=0 初始化物理引擎并推进至采样序列，确保与 physicsDebug 与视频导出物理状态一致。 */
function simulateClipTimelineParams(
  project: Live2dProject,
  clipId: string,
  start: number,
  end: number,
  fps: number,
  includePhysics: boolean,
): Array<{ t: number; params: Record<string, number> }> {
  const clip = project.clips.find((c) => c.id === clipId)!;
  const dt = 1 / fps;
  // 使用 ceil 确保末帧残余步长不超过 dt，且每步以实际 (t - prevT) 推进物理。
  const totalSteps = Math.max(2, Math.ceil((end - start) * fps) + 1);
  const engines = new Map<string, PhysicsEngine>();
  const t0Anim = evaluateClip(clip, 0, { ...project.restPose }, 1, { roles: project.parameterRoles }).parameters;
  if (includePhysics && project.physics.groups.length > 0) {
    for (const g of project.physics.groups) {
      const eng = new PhysicsEngine({ fps: project.physics.fps, groups: [g] }, project.parameters);
      eng.stabilization({ ...t0Anim });
      engines.set(g.id, eng);
    }
  }

  let startParams: Record<string, number> = { ...t0Anim };
  if (start > 0) {
    if (engines.size > 0) {
      const warmSteps = Math.floor(start * fps);
      for (let w = 1; w <= warmSteps; w++) {
        const anim = evaluateClip(clip, w * dt, { ...project.restPose }, 1, { roles: project.parameterRoles }).parameters;
        const out: Record<string, number> = {};
        applyPhysicsOverridesStep(project, engines, anim, out, dt, clip.id);
        startParams = out;
      }
      const remain = start - warmSteps * dt;
      if (remain > 1e-6) {
        const anim = evaluateClip(clip, start, { ...project.restPose }, 1, { roles: project.parameterRoles }).parameters;
        const out: Record<string, number> = {};
        applyPhysicsOverridesStep(project, engines, anim, out, remain, clip.id);
        startParams = out;
      }
    } else {
      startParams = evaluateClip(clip, start, { ...project.restPose }, 1, { roles: project.parameterRoles }).parameters;
    }
  } else if (engines.size > 0) {
    const out: Record<string, number> = {};
    applyPhysicsOverridesStep(project, engines, t0Anim, out, 0, clip.id);
    startParams = out;
  }

  const samples: Array<{ t: number; params: Record<string, number> }> = [];
  let prevT = start;
  for (let i = 0; i < totalSteps; i++) {
    const t = i === totalSteps - 1 ? end : Math.min(end, start + i * dt);
    if (i === 0) {
      samples.push({ t, params: { ...startParams } });
      prevT = t;
      continue;
    }
    const stepDt = Math.max(0, t - prevT);
    const anim = evaluateClip(clip, t, { ...project.restPose }, 1, { roles: project.parameterRoles }).parameters;
    if (engines.size > 0) {
      const out: Record<string, number> = {};
      applyPhysicsOverridesStep(project, engines, anim, out, stepDt, clip.id);
      samples.push({ t, params: out });
    } else {
      samples.push({ t, params: anim });
    }
    prevT = t;
  }
  return samples;
}

/** 纯 TS 分镜帧选择器：支持 anomalies（异常优先）/ peaks（动能峰值）/ uniform（均匀分布）。 */
export function selectStoryboardFrames(project: Live2dProject, opts: StoryboardOptions = {}): StoryboardSelection {
  const focus = opts.focus ?? 'anomalies';
  if (!STORYBOARD_FOCUS_MODES.includes(focus)) {
    throw new Error(`storyboard focus 非法: ${String(focus)}（支持：${STORYBOARD_FOCUS_MODES.join('/')}）`);
  }
  const clip = opts.clipId
    ? project.clips.find((c) => c.id === opts.clipId || c.name === opts.clipId)
    : project.clips[0];
  if (!clip) throw new Error(opts.clipId ? `未找到动作片段: ${opts.clipId}` : '当前工程无可用动作片段');

  const count = opts.count ?? 9;
  if (!Number.isInteger(count) || count < 2 || count > 16) {
    throw new Error(`storyboard.count 必须是 2..16 的整数（收到 ${String(count)}）`);
  }
  const fps = opts.fps ?? 15;
  if (!Number.isFinite(fps) || fps <= 0 || fps > 60) {
    throw new Error(`storyboard.fps 必须在 (0, 60] 范围内（收到 ${String(fps)}）`);
  }
  const start = opts.startTime ?? 0;
  const end = opts.endTime ?? clip.duration;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    throw new Error(`storyboard 时间范围无效: [${start}, ${end}]`);
  }
  if (start < -1e-6) {
    throw new Error(`storyboard 起始时间不能为负数: ${start}`);
  }
  if (!clip.loop && end > clip.duration + 1e-6) {
    throw new Error(`storyboard 时间范围 [${start}, ${end}] 超出非循环片段时长 [0, ${clip.duration}]`);
  }
  const plannedSteps = Math.max(2, Math.ceil((end - start) * fps) + 1);
  if (plannedSteps > MAX_STORYBOARD_SAMPLES) {
    throw new Error(`storyboard 采样帧数 (${plannedSteps}) 超出上限 ${MAX_STORYBOARD_SAMPLES}，请缩短区间或降低 fps`);
  }

  const rawTargets = [...(opts.targets ?? []), ...(opts.target ? [opts.target] : [])].filter((s) => s.trim().length > 0);
  const matchedMeshIds = collectMatchingMeshIds(project, rawTargets);
  if (rawTargets.length > 0 && matchedMeshIds.length === 0) {
    throw new Error(`storyboard 未匹配到任何可见网格/变形器: ${rawTargets.join(', ')}`);
  }
  const includePhysics = opts.includePhysics !== false;
  const timeline = simulateClipTimelineParams(project, clip.id, start, end, fps, includePhysics);
  if (count > timeline.length) {
    throw new Error(`storyboard.count (${count}) 超过区间可用采样帧数 (${timeline.length})，请增大时间范围或提高 fps`);
  }

  // 为所有采样时刻计算目标质心轨迹与逐帧速度能量。
  const trailMeshIds = rawTargets.length > 0 ? matchedMeshIds.slice(0, 6) : matchedMeshIds.slice(0, 4);
  const trailPoints: Array<{ time: number; points: Record<string, [number, number]> }> = [];
  const energies = new Array<number>(timeline.length).fill(0);
  let prevPts: Record<string, [number, number]> | null = null;
  for (let i = 0; i < timeline.length; i++) {
    const sc = evaluateProject(project, timeline[i]!.params);
    const curPts: Record<string, [number, number]> = {};
    let e = 0;
    for (const mid of trailMeshIds) {
      const pos = sc.meshes[mid]?.positions;
      if (!pos) continue;
      const c = centroidOf(pos);
      if (!c) continue;
      curPts[mid] = c;
      if (prevPts?.[mid]) {
        e += Math.hypot(c[0] - prevPts[mid]![0], c[1] - prevPts[mid]![1]);
      }
    }
    trailPoints.push({ time: timeline[i]!.t, points: curPts });
    energies[i] = e;
    prevPts = curPts;
  }

  const minGap = Math.max(1 / fps, ((end - start) / count) * 0.45);
  const picked: StoryboardFrameEntry[] = [];
  const tryPick = (sampleIdx: number, reason: string, severity: StoryboardFrameEntry['severity']): boolean => {
    const s = timeline[sampleIdx]!;
    if (picked.some((p) => Math.abs(p.time - s.t) < minGap)) return false;
    picked.push({
      index: sampleIdx,
      time: round3(s.t),
      reason,
      severity,
      energy: round3(energies[sampleIdx] ?? 0),
      params: s.params,
    });
    return true;
  };

  let issueCount = 0;
  if (focus === 'uniform') {
    const seenIdx = new Set<number>();
    for (let k = 0; k < count; k++) {
      const idx = Math.min(timeline.length - 1, Math.round((k / (count - 1)) * (timeline.length - 1)));
      if (seenIdx.has(idx)) continue;
      seenIdx.add(idx);
      const s = timeline[idx]!;
      picked.push({ index: idx, time: round3(s.t), reason: 'uniform', severity: 'uniform', energy: round3(energies[idx] ?? 0), params: s.params });
    }
  } else {
    if (focus === 'anomalies') {
      const analysis = analyzeClipMotion(project, {
        clipId: clip.id,
        startTime: start,
        endTime: end,
        fps,
        targets: rawTargets.length > 0 ? matchedMeshIds : undefined,
        includePhysics,
      });
      issueCount = analysis.issues.length;
      const ranked = [...analysis.issues].sort((a, b) => {
        const w = (sev: string) => (sev === 'high' ? 3 : sev === 'medium' ? 2 : 1);
        return w(b.severity) - w(a.severity);
      });
      for (const issue of ranked) {
        if (picked.length >= count) break;
        const bestIdx = timeline.reduce(
          (best, s, idx) => (Math.abs(s.t - issue.time) < Math.abs(timeline[best]!.t - issue.time) ? idx : best),
          0,
        );
        tryPick(bestIdx, `${issue.type}:${issue.mesh}`, issue.severity === 'high' ? 'high' : 'medium');
      }
    }

    // 用动能峰值补足剩余席位（peaks 模式直接全部走此分支）。
    const order = timeline
      .map((_, i) => i)
      .sort((a, b) => (energies[b] ?? 0) - (energies[a] ?? 0));
    for (const idx of order) {
      if (picked.length >= count) break;
      tryPick(idx, 'peak', 'peak');
    }
    // 若时间过短仍未填满，按均匀索引补齐（放宽 minGap）。
    for (let k = 0; picked.length < count && k < count; k++) {
      const idx = Math.min(timeline.length - 1, Math.round((k / (count - 1)) * (timeline.length - 1)));
      if (!picked.some((p) => p.index === idx)) {
        const s = timeline[idx]!;
        picked.push({ index: idx, time: round3(s.t), reason: 'fill', severity: 'uniform', energy: round3(energies[idx] ?? 0), params: s.params });
      }
    }
  }

  picked.sort((a, b) => a.time - b.time);
  return {
    clipId: clip.id,
    clipName: clip.name,
    focus,
    range: [round3(start), round3(end)],
    fps,
    issueCount,
    frames: picked.slice(0, count),
    matchedMeshIds,
    trailPoints,
  };
}

function projectWorldToTile(x: number, y: number, cam: CameraView, cellW: number, cellH: number): [number, number] {
  const sx = (x - cam.x) * cam.scale + cellW * 0.5;
  const sy = (y - cam.y) * cam.scale + cellH * 0.5;
  return [sx, sy];
}

function computeStoryboardRoi(
  project: Live2dProject,
  selection: StoryboardSelection,
  opts: StoryboardOptions,
): { x: number; y: number; width: number; height: number } {
  if (opts.roi) return opts.roi;
  const pad = Math.max(0, opts.padding ?? 48);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const frame of selection.frames) {
    const sc = evaluateProject(project, frame.params);
    for (const mid of selection.matchedMeshIds) {
      const pos = sc.meshes[mid]?.positions;
      if (!pos) continue;
      for (let i = 0; i + 1 < pos.length; i += 2) {
        const x = pos[i]!;
        const y = pos[i + 1]!;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }
  // 将完整时间轴质心轨迹纳入 ROI，防止未被选中时刻的峰值轨迹被 Canvas clip 裁断。
  for (const tp of selection.trailPoints) {
    for (const [x, y] of Object.values(tp.points)) {
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  if (!Number.isFinite(minX)) {
    return { x: 0, y: 0, width: project.canvas.width, height: project.canvas.height };
  }
  return {
    x: minX - pad,
    y: minY - pad,
    width: Math.max(16, maxX - minX + pad * 2),
    height: Math.max(16, maxY - minY + pad * 2),
  };
}

/** 渲染带 HUD 时间/异常标签与青→洋红质心轨迹线的连续动作分镜表。 */
export function captureMotionStoryboard(
  project: Live2dProject,
  textureSource: TextureSource,
  opts: StoryboardOptions = {},
): MotionStoryboardResult {
  if (opts.columns !== undefined && (!Number.isInteger(opts.columns) || opts.columns < 1 || opts.columns > 6)) {
    throw new Error(`storyboard.columns 必须是 1..6 的整数（收到 ${String(opts.columns)}）`);
  }
  const selection = selectStoryboardFrames(project, opts);
  const cellW = Math.max(160, Math.min(640, Math.round(opts.width ?? 320)));
  const cellH = Math.max(160, Math.min(640, Math.round(opts.height ?? 320)));
  const cols = opts.columns !== undefined
    ? opts.columns
    : Math.min(4, Math.max(2, Math.ceil(Math.sqrt(selection.frames.length))));
  const rows = Math.ceil(selection.frames.length / cols);
  const roi = computeStoryboardRoi(project, selection, opts);
  const cam = roiToCameraView(roi, cellW, cellH, 'contain');
  const clear: RGBA = opts.background === 'light' ? [0.95, 0.95, 0.96, 1] : [0.09, 0.09, 0.11, 1];
  const drawTrail = opts.motionTrail !== false;

  const sheet = document.createElement('canvas');
  sheet.width = cellW * cols;
  sheet.height = cellH * rows;
  const ctx = sheet.getContext('2d')!;
  ctx.fillStyle = opts.background === 'light' ? '#e5e7eb' : '#0f1115';
  ctx.fillRect(0, 0, sheet.width, sheet.height);

  for (let i = 0; i < selection.frames.length; i++) {
    const f = selection.frames[i]!;
    const col = i % cols;
    const row = Math.floor(i / cols);
    const ox = col * cellW;
    const oy = row * cellH;
    const cap = captureLive2dFrame(project, textureSource, {
      width: cellW,
      height: cellH,
      params: f.params,
      camera: cam,
      clear,
      showMeshOverlay: opts.showMeshOverlay,
      showDeformerOverlay: opts.showDeformerOverlay,
    });
    ctx.drawImage(cap.canvas, ox, oy);

    // 叠加青→洋红时间渐变轨迹线，直观看清滞后相位与折返顿挫。
    if (drawTrail && selection.trailPoints.length >= 2) {
      const meshKeys = Object.keys(selection.trailPoints[0]!.points);
      ctx.save();
      ctx.beginPath();
      ctx.rect(ox, oy, cellW, cellH);
      ctx.clip();
      for (const mid of meshKeys) {
        for (let k = 1; k < selection.trailPoints.length; k++) {
          const prev = selection.trailPoints[k - 1]!.points[mid];
          const cur = selection.trailPoints[k]!.points[mid];
          if (!prev || !cur) continue;
          const u = k / (selection.trailPoints.length - 1);
          const r = Math.round(34 + (236 - 34) * u);
          const g = Math.round(211 + (72 - 211) * u);
          const b = Math.round(238 + (153 - 238) * u);
          const [px0, py0] = projectWorldToTile(prev[0], prev[1], cam, cellW, cellH);
          const [px1, py1] = projectWorldToTile(cur[0], cur[1], cam, cellW, cellH);
          ctx.strokeStyle = `rgba(${r},${g},${b},0.65)`;
          ctx.lineWidth = 1.6;
          ctx.beginPath();
          ctx.moveTo(ox + px0, oy + py0);
          ctx.lineTo(ox + px1, oy + py1);
          ctx.stroke();
        }
        const curAt = selection.trailPoints[f.index]?.points[mid];
        if (curAt) {
          const [cx, cy] = projectWorldToTile(curAt[0], curAt[1], cam, cellW, cellH);
          ctx.fillStyle = '#fef08a';
          ctx.beginPath();
          ctx.arc(ox + cx, oy + cy, 3.2, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.restore();
    }

    const borderColor =
      f.severity === 'high' ? '#ef4444' : f.severity === 'medium' ? '#f59e0b' : f.severity === 'peak' ? '#22d3ee' : '#64748b';
    ctx.strokeStyle = borderColor;
    ctx.lineWidth = 2;
    ctx.strokeRect(ox + 1, oy + 1, cellW - 2, cellH - 2);

    ctx.fillStyle = 'rgba(0,0,0,0.68)';
    ctx.fillRect(ox + 4, oy + 4, cellW - 8, 22);
    ctx.fillStyle = '#f8fafc';
    ctx.font = 'bold 11px monospace';
    const shortReason = f.reason.length > 26 ? `${f.reason.slice(0, 25)}…` : f.reason;
    ctx.fillText(`#${i + 1} t=${f.time.toFixed(2)}s  ${shortReason}`, ox + 8, oy + 18);
  }

  return {
    canvas: sheet,
    width: sheet.width,
    height: sheet.height,
    cols,
    rows,
    clipId: selection.clipId,
    clipName: selection.clipName,
    focus: selection.focus,
    range: selection.range,
    fps: selection.fps,
    issueCount: selection.issueCount,
    roi,
    frames: selection.frames.map(({ index, time, reason, severity, energy }) => ({ index, time, reason, severity, energy })),
  };
}
