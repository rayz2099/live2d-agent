import type { Clip, Curve, CurveSegment } from '../../core/model';
import { bakePhysicsToClip, type PhysicsBakeOptions } from '../../core/physicsBake';
import { docStore } from '../doc';

export type EasingMode = CurveSegment['kind'];

/** 相邻关键帧最小时间间隔（秒），防止拖拽或插入导致重合/乱序破坏段下标。 */
const MIN_KEY_GAP = 0.005;

function clamp(v: number, min: number, max: number): number {
  if (v < min) return min;
  if (v > max) return max;
  return v;
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

/** 按比例重映射贝塞尔手柄时间并钳制到新区间，防止拖拽或拆段造成时间反折。 */
function rescaleBezierHandles(
  seg: CurveSegment,
  oldT0: number,
  oldT1: number,
  newT0: number,
  newT1: number,
): void {
  if (seg.kind !== 'bezier') return;
  const oldSpan = oldT1 - oldT0;
  const newSpan = Math.max(0, newT1 - newT0);
  const u1 = oldSpan > 1e-6 ? clamp((seg.c1Time - oldT0) / oldSpan, 0, 1) : 1 / 3;
  const u2 = oldSpan > 1e-6 ? clamp((seg.c2Time - oldT0) / oldSpan, 0, 1) : 2 / 3;
  seg.c1Time = clamp(newT0 + u1 * newSpan, newT0, newT1);
  seg.c2Time = clamp(newT0 + u2 * newSpan, newT0, newT1);
}

/** 查找包含指定时刻的曲线段下标；未命中任何段时返回 -1。 */
export function findEnclosingSegmentIndex(curve: Curve, time: number): number {
  if (curve.segments.length === 0) return -1;
  if (time <= curve.startTime) return 0;
  for (let i = 0; i < curve.segments.length; i++) {
    if (time <= curve.segments[i]!.time + 1e-4) return i;
  }
  return curve.segments.length - 1;
}

/** 新建一段动画剪辑。 */
export function createClip(name: string, duration = 4, fps = 30): string {
  let id = '';
  docStore.update('新建动画片段', (draft) => {
    id = `Clip_${draft.clips.length + 1}`;
    const clip: Clip = {
      id,
      name,
      group: 'Default',
      file: `${name}.motion3.json`,
      duration,
      fps,
      loop: true,
      fadeIn: 0.5,
      fadeOut: 0.5,
      curves: [],
      events: [],
      targetCurves: [],
    };
    draft.clips.push(clip);
  });
  return id;
}

/** 更新片段基础参数（名称、时长、帧率、循环）。 */
export function updateClipMeta(
  clipId: string,
  patch: Partial<Pick<Clip, 'name' | 'duration' | 'fps' | 'loop'>>,
): void {
  docStore.update('更新动画片段属性', (draft) => {
    const clip = draft.clips.find((item) => item.id === clipId);
    if (!clip) return;
    if (patch.duration !== undefined) {
      const dur = Math.max(0.1, Number(patch.duration));
      if (Number.isFinite(dur)) clip.duration = round3(dur);
    }
    if (patch.fps !== undefined) {
      const fps = Math.max(1, Math.min(120, Math.round(Number(patch.fps))));
      if (Number.isFinite(fps)) clip.fps = fps;
    }
    if (patch.name !== undefined) {
      const trimmed = patch.name.trim();
      if (trimmed) clip.name = trimmed;
    }
    if (patch.loop !== undefined) clip.loop = patch.loop;
  });
}

/** 删除整段动画片段（可撤销），并返回删除后建议切换的相邻片段 ID。 */
export function deleteClip(clipId: string): string | null {
  let nextActiveId: string | null = null;
  docStore.update('删除动画片段', (draft) => {
    const idx = draft.clips.findIndex((item) => item.id === clipId);
    if (idx < 0) {
      nextActiveId = draft.clips[0]?.id ?? null;
      return;
    }
    draft.clips.splice(idx, 1);
    const fallback = draft.clips[idx] ?? draft.clips[idx - 1] ?? null;
    nextActiveId = fallback ? fallback.id : null;
  });
  return nextActiveId;
}

/** 复制指定动画片段并生成唯一 ID 与副本名称（可撤销）。 */
export function duplicateClip(clipId: string): string | null {
  let createdId: string | null = null;
  docStore.update('复制动画片段', (draft) => {
    const src = draft.clips.find((item) => item.id === clipId);
    if (!src) return;
    const existing = new Set(draft.clips.map((c) => c.id));
    let seq = draft.clips.length + 1;
    let nextId = `Clip_${seq}`;
    while (existing.has(nextId)) {
      seq++;
      nextId = `Clip_${seq}`;
    }
    const copyName = `${src.name} 副本`;
    const cloned = JSON.parse(JSON.stringify(src)) as Clip;
    cloned.id = nextId;
    cloned.name = copyName;
    cloned.file = `${copyName}.motion3.json`;
    draft.clips.push(cloned);
    createdId = nextId;
  });
  return createdId;
}

/** 删除动画片段中指定参数的整条曲线轨道（可撤销）。 */
export function deleteCurve(clipId: string, parameterId: string): boolean {
  let removed = false;
  docStore.update('删除参数曲线轨道', (draft) => {
    const clip = draft.clips.find((item) => item.id === clipId);
    if (!clip) return;
    const before = clip.curves.length;
    clip.curves = clip.curves.filter((c) => c.parameter !== parameterId);
    removed = clip.curves.length !== before;
  });
  return removed;
}

/** 在指定时间点为参数新增或覆盖关键帧；已有帧保留缓动并同步平移相邻手柄。 */
export function upsertKeyframe(
  clipId: string,
  parameterId: string,
  time: number,
  value: number,
  easing: EasingMode = 'bezier',
): void {
  docStore.update('添加关键帧', (draft) => {
    const clip = draft.clips.find((item) => item.id === clipId);
    if (!clip) return;
    const t = round3(clamp(time, 0, clip.duration));
    let curve = clip.curves.find((item) => item.parameter === parameterId);
    if (!curve) {
      curve = {
        parameter: parameterId,
        startTime: 0,
        startValue: value,
        segments: [],
        fadeIn: null,
        fadeOut: null,
      };
      clip.curves.push(curve);
    }
    if (Math.abs(t - curve.startTime) < 1e-3) {
      const dv = value - curve.startValue;
      curve.startValue = value;
      const firstSeg = curve.segments[0];
      if (firstSeg && firstSeg.kind === 'bezier') firstSeg.c1Value += dv;
      return;
    }
    if (t < curve.startTime) {
      const oldTime = curve.startTime;
      const oldVal = curve.startValue;
      curve.startTime = t;
      curve.startValue = value;
      curve.segments.unshift(makeSegment(easing, t, value, oldTime, oldVal));
      return;
    }
    const hitIdx = curve.segments.findIndex((seg) => Math.abs(seg.time - t) < 1e-3);
    if (hitIdx >= 0) {
      const seg = curve.segments[hitIdx]!;
      const dv = value - seg.value;
      seg.value = value;
      if (seg.kind === 'bezier') seg.c2Value += dv;
      const nextSeg = curve.segments[hitIdx + 1];
      if (nextSeg && nextSeg.kind === 'bezier') nextSeg.c1Value += dv;
      return;
    }
    const insertIdx = curve.segments.findIndex((seg) => seg.time > t);
    const prevIdx = insertIdx > 0 ? insertIdx - 1 : insertIdx < 0 ? curve.segments.length - 1 : -1;
    const prevTime = prevIdx >= 0 ? curve.segments[prevIdx]!.time : curve.startTime;
    const prevVal = prevIdx >= 0 ? curve.segments[prevIdx]!.value : curve.startValue;
    if (insertIdx >= 0) {
      const nextSeg = curve.segments[insertIdx]!;
      if (nextSeg.kind === 'bezier') {
        rescaleBezierHandles(nextSeg, prevTime, nextSeg.time, t, nextSeg.time);
        nextSeg.c1Value = value;
      }
      curve.segments.splice(insertIdx, 0, makeSegment(easing, prevTime, prevVal, t, value));
      return;
    }
    curve.segments.push(makeSegment(easing, prevTime, prevVal, t, value));
  });
}

/**
 * 移动指定关键帧时间：严格钳制在相邻帧之间以保持段下标稳定，
 * 并同步重映射左右相邻贝塞尔手柄，避免拖动途中时间反折或串帧。
 * `segIndex === -1` 表示拖动起始点 `curve.startTime`。
 */
export function moveKeyframe(
  clipId: string,
  curveIndex: number,
  segIndex: number,
  nextTime: number,
): void {
  docStore.update('移动关键帧', (draft) => {
    const clip = draft.clips.find((item) => item.id === clipId);
    const curve = clip?.curves[curveIndex];
    if (!clip || !curve) return;

    if (segIndex === -1) {
      const firstSeg = curve.segments[0];
      const maxT = firstSeg ? firstSeg.time - MIN_KEY_GAP : clip.duration;
      if (maxT < 0) return;
      const clamped = round3(clamp(nextTime, 0, maxT));
      const oldStart = curve.startTime;
      if (Math.abs(clamped - oldStart) < 1e-6) return;
      if (firstSeg) rescaleBezierHandles(firstSeg, oldStart, firstSeg.time, clamped, firstSeg.time);
      curve.startTime = clamped;
      return;
    }

    const seg = curve.segments[segIndex];
    if (!seg) return;
    const prevTime = segIndex === 0 ? curve.startTime : curve.segments[segIndex - 1]!.time;
    const nextSeg = curve.segments[segIndex + 1];
    const minT = prevTime + MIN_KEY_GAP;
    const maxT = nextSeg ? nextSeg.time - MIN_KEY_GAP : clip.duration;
    if (minT > maxT) return;
    const clamped = round3(clamp(nextTime, minT, maxT));
    const oldTime = seg.time;
    if (Math.abs(clamped - oldTime) < 1e-6) return;
    rescaleBezierHandles(seg, prevTime, oldTime, prevTime, clamped);
    if (nextSeg) rescaleBezierHandles(nextSeg, oldTime, nextSeg.time, clamped, nextSeg.time);
    seg.time = clamped;
  });
}

/** 删除指定关键帧段。 */
export function deleteKeyframe(clipId: string, curveIndex: number, segIndex: number): void {
  docStore.update('删除关键帧', (draft) => {
    const clip = draft.clips.find((item) => item.id === clipId);
    const curve = clip?.curves[curveIndex];
    if (!curve) return;
    if (segIndex < 0 || segIndex >= curve.segments.length) return;
    curve.segments.splice(segIndex, 1);
  });
}

/** 切换指定关键帧段的缓动类型。 */
export function setKeyframeEasing(
  clipId: string,
  curveIndex: number,
  segIndex: number,
  easing: EasingMode,
): void {
  docStore.update('切换关键帧缓动', (draft) => {
    const clip = draft.clips.find((item) => item.id === clipId);
    const curve = clip?.curves[curveIndex];
    const seg = curve?.segments[segIndex];
    if (!curve || !seg) return;
    const prevTime = segIndex === 0 ? curve.startTime : curve.segments[segIndex - 1]?.time ?? curve.startTime;
    const prevVal = segIndex === 0 ? curve.startValue : curve.segments[segIndex - 1]?.value ?? curve.startValue;
    curve.segments[segIndex] = makeSegment(easing, prevTime, prevVal, seg.time, seg.value);
  });
}

/** 将物理仿真烘焙为指定动画片段的平滑贝塞尔曲线（单步可撤销）。 */
export function bakeActiveClipPhysics(clipId: string, opts?: PhysicsBakeOptions): string[] {
  let baked: string[] = [];
  docStore.update('烘焙物理到时间轴', (draft) => {
    const idx = draft.clips.findIndex((item) => item.id === clipId);
    if (idx < 0) return;
    const res = bakePhysicsToClip(draft, draft.clips[idx]!, opts);
    draft.clips[idx] = res.clip;
    baked = res.bakedParams;
  });
  return baked;
}

/** 构造包含默认值、动画剪辑与可选物理叠加的当前参数表（供 UI 动作复用）。 */
function makeSegment(
  easing: EasingMode,
  prevTime: number,
  prevVal: number,
  time: number,
  value: number,
): CurveSegment {
  if (easing === 'bezier') {
    const dt = time - prevTime;
    return {
      kind: 'bezier',
      c1Time: prevTime + dt / 3,
      c1Value: prevVal,
      c2Time: prevTime + (dt * 2) / 3,
      c2Value: value,
      time,
      value,
    };
  }
  return { kind: easing, time, value };
}

/** 读取曲线在指定下标处的起始值与时间，用于编辑回显。 */
export function getCurveSegmentInfo(curve: Curve, segIndex: number): { time: number; value: number; easing: EasingMode } | null {
  const seg = curve.segments[segIndex];
  if (!seg) return null;
  return { time: seg.time, value: seg.value, easing: seg.kind };
}
