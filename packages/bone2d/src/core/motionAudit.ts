/**
 * Pure animation union-bounds camera framing and RSI motion-audit metrics/warnings.
 * Zero DOM dependencies so both headless Bun tests and the browser WebGL2 capture share the exact logic.
 */
import { applyAnimation } from './animate';
import { makePoser } from './framepose';
import { BONE_PROPS, type Animation, type Curve, type Id, type SkeletonDoc } from './model';
import { compileSkeleton, createSkeleton, type Skeleton } from './skeleton';

export interface UnionCameraFrame {
  x: number;
  y: number;
  scale: number;
}

export interface AnimationBoundsSummary {
  setupBounds: [number, number, number, number] | null;
  unionBounds: [number, number, number, number] | null;
  groundY: number;
  camera: UnionCameraFrame;
}

export interface MotionCurveStats {
  totalKeys: number;
  linearKeys: number;
  steppedKeys: number;
  defaultBezierKeys: number;
  customBezierKeys: number;
}

export interface EditorMotionAuditMetrics {
  animation: string;
  durationSec: number;
  fps: number;
  timestamps: number[];
  groundY: number;
  activeBoneCount: number;
  totalBoneCount: number;
  meshCount: number;
  ikCount: number;
  slotTimelineCount: number;
  maxLoopRotateDeltaDeg: number;
  maxLoopTranslateDeltaPx: number;
  hipsVerticalBouncePx: number;
  hipsHorizontalSwayPx: number;
  maxFootStrideXPx: number;
  maxFootLiftYPx: number;
  maxGroundPenetrationPx: number;
  maxArmSwingDeg: number;
  torsoLeanRangeDeg: [number, number] | null;
  staggeredPhaseCount: number;
  curveStats: MotionCurveStats;
  motionActivityPct: number;
  warnings: string[];
}

const HIPS_BONE_RE = /(?:hips?|pelvis|waist|骨盆|胯|腰)/i;
const FOOT_BONE_RE = /(?:foot|feet|ankle|shin.*target|leg.*target|foot.*target|脚|足|鞋|靴)/i;
const ARM_BONE_RE = /(?:arm|bracer|forearm|hand|fist|gun|weapon|臂|手|拳)/i;
const TORSO_BONE_RE = /(?:torso|chest|spine|body|躯干|胸)/i;
const LOCOMOTION_NAME_RE = /(?:walk|run|sprint|行|走|跑)/i;
const IDLE_NAME_RE = /(?:idle|stand|breath|待机|呼吸)/i;

const EPS = 1e-4;

export function angularDiffDeg(a: number, b: number): number {
  const raw = (((a - b) % 360) + 540) % 360 - 180;
  return Math.abs(raw);
}

function signedAngleDeltaDeg(a: number, b: number): number {
  return (((a - b) % 360) + 540) % 360 - 180;
}

function countMeshes(doc: SkeletonDoc): number {
  let count = 0;
  for (const skin of doc.skins) {
    for (const slotAtts of Object.values(skin.attachments)) {
      for (const att of Object.values(slotAtts)) {
        if (att.type === 'mesh') count += 1;
      }
    }
  }
  return count;
}

function countMultiAttachmentSlots(doc: SkeletonDoc): number {
  let count = 0;
  const skin = doc.skins[0];
  if (!skin) return 0;
  for (const slot of doc.slots) {
    const atts = skin.attachments[slot.id];
    if (atts && Object.keys(atts).length > 1) count += 1;
  }
  return count;
}

function expandAabb(
  acc: { minX: number; minY: number; maxX: number; maxY: number },
  x: number,
  y: number,
) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  if (x < acc.minX) acc.minX = x;
  if (y < acc.minY) acc.minY = y;
  if (x > acc.maxX) acc.maxX = x;
  if (y > acc.maxY) acc.maxY = y;
}

function expandAabbBounds(
  acc: { minX: number; minY: number; maxX: number; maxY: number },
  bounds: [number, number, number, number] | null,
) {
  if (!bounds) return;
  expandAabb(acc, bounds[0], bounds[1]);
  expandAabb(acc, bounds[0] + bounds[2], bounds[1] + bounds[3]);
}

function expandAabbBones(acc: { minX: number; minY: number; maxX: number; maxY: number }, skeleton: Skeleton) {
  for (const bone of skeleton.bones) {
    if (!bone.active) continue;
    expandAabb(acc, bone.worldX, bone.worldY);
    if (bone.data.length > 0) {
      expandAabb(acc, bone.worldX + bone.a * bone.data.length, bone.worldY + bone.c * bone.data.length);
    }
  }
}

export function computeCameraForBounds(
  bounds: [number, number, number, number] | null,
  width: number,
  height: number,
  pad = 48,
): UnionCameraFrame {
  if (!bounds || (bounds[2] <= 0 && bounds[3] <= 0)) {
    return { x: 0, y: 0, scale: 1 };
  }
  const [bx, by, bw, bh] = bounds;
  const x = bx + bw / 2;
  const y = by + bh / 2;
  const availW = Math.max(32, width - pad * 2);
  const availH = Math.max(32, height - pad * 2);
  const sx = bw > 0 ? availW / bw : 2;
  const sy = bh > 0 ? availH / bh : 2;
  const scale = Math.max(0.05, Math.min(8, Math.min(sx, sy)));
  return { x, y, scale };
}

function sampleSkeletonAtTime(
  skeleton: Skeleton,
  anim: Animation,
  time: number,
  fps: number,
  hasPhysics: boolean,
  poser: ReturnType<typeof makePoser> | null,
) {
  if (hasPhysics && poser && time > 0) {
    poser.pose(Math.max(0, Math.round(time * fps)));
  } else {
    applyAnimation(skeleton, anim, time);
    skeleton.updateWorldTransform('reset');
  }
}

/**
 * Computes setup bounds, union AABB across the full animation duration, groundY reference,
 * and a single fixed camera framing all phases cleanly without per-frame zoom/pan jitter.
 */
export function computeAnimationUnionBounds(
  doc: SkeletonDoc,
  anim: Animation,
  opts: {
    skinId?: Id | null;
    skinMix?: Id[];
    width: number;
    height: number;
    pad?: number;
    sampleCount?: number;
    groundY?: number;
    includeBones?: boolean;
  },
): AnimationBoundsSummary {
  const compiled = compileSkeleton(doc);
  const skeleton = createSkeleton(compiled, opts.skinId, opts.skinMix);
  skeleton.setToSetupPose();
  skeleton.updateWorldTransform('none');
  const setupBounds = skeleton.getBounds();
  const groundY = opts.groundY ?? (setupBounds ? setupBounds[1] : 0);

  const acc = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  expandAabbBounds(acc, setupBounds);
  if (opts.includeBones) expandAabbBones(acc, skeleton);

  const fps = Math.max(1, doc.fps || 30);
  const hasPhysics = doc.constraints.some((c) => c.type === 'physics');
  const poser = hasPhysics ? makePoser(skeleton, anim, fps, true, 0) : null;
  const steps = Math.max(4, Math.round(opts.sampleCount ?? 24));
  const duration = Math.max(0, anim.duration);

  for (let i = 0; i <= steps; i++) {
    const t = duration > 0 ? (duration * i) / steps : 0;
    sampleSkeletonAtTime(skeleton, anim, t, fps, hasPhysics, poser);
    const b = skeleton.getBounds();
    expandAabbBounds(acc, b);
    if (opts.includeBones) expandAabbBones(acc, skeleton);
  }

  if (Number.isFinite(acc.minX)) {
    expandAabb(acc, acc.minX, groundY);
  } else if (skeleton.bones.length) {
    expandAabbBones(acc, skeleton);
    if (Number.isFinite(acc.minX)) expandAabb(acc, acc.minX, groundY);
  }

  const unionBounds: [number, number, number, number] | null = Number.isFinite(acc.minX)
    ? [acc.minX, acc.minY, Math.max(1, acc.maxX - acc.minX), Math.max(1, acc.maxY - acc.minY)]
    : null;
  const camera = computeCameraForBounds(unionBounds, opts.width, opts.height, opts.pad ?? 48);
  return { setupBounds, unionBounds, groundY, camera };
}

function isTupleNear(c: readonly number[], target: readonly [number, number, number, number]): boolean {
  if (c.length < 4) return false;
  for (let i = 0; i + 3 < c.length; i += 4) {
    if (
      Math.abs(c[i]! - target[0]) > 0.02 ||
      Math.abs(c[i + 1]! - target[1]) > 0.02 ||
      Math.abs(c[i + 2]! - target[2]) > 0.02 ||
      Math.abs(c[i + 3]! - target[3]) > 0.02
    ) {
      return false;
    }
  }
  return true;
}

function classifyKeyCurve(curve: Curve | undefined, stats: MotionCurveStats) {
  stats.totalKeys += 1;
  if (!curve) {
    stats.linearKeys += 1;
    return;
  }
  if (curve === 'stepped') {
    stats.steppedKeys += 1;
    return;
  }
  if (Array.isArray(curve) && curve.length >= 4) {
    if (isTupleNear(curve, [0.35, 0, 0.65, 1]) || isTupleNear(curve, [0.25, 0, 0.75, 1])) {
      stats.defaultBezierKeys += 1;
    } else {
      stats.customBezierKeys += 1;
    }
    return;
  }
  stats.linearKeys += 1;
}

function collectCurveStats(anim: Animation): { stats: MotionCurveStats; staggeredPhaseCount: number; maxTimelineKeyCount: number } {
  const stats: MotionCurveStats = {
    totalKeys: 0,
    linearKeys: 0,
    steppedKeys: 0,
    defaultBezierKeys: 0,
    customBezierKeys: 0,
  };
  const signatures = new Set<string>();
  let maxTimelineKeyCount = 0;

  for (const tl of Object.values(anim.bones)) {
    const times = new Set<string>();
    for (const prop of BONE_PROPS) {
      const keys = tl[prop];
      if (!keys?.length) continue;
      if (keys.length > maxTimelineKeyCount) maxTimelineKeyCount = keys.length;
      for (const k of keys) {
        classifyKeyCurve(k.curve, stats);
        times.add(k.time.toFixed(3));
      }
    }
    if (times.size > 1) {
      signatures.add([...times].sort().join(','));
    }
  }

  for (const slotTl of Object.values(anim.slots)) {
    if (slotTl.attachment) stats.totalKeys += slotTl.attachment.length;
    for (const k of slotTl.rgba ?? []) classifyKeyCurve(k.curve, stats);
    for (const k of slotTl.rgba2 ?? []) classifyKeyCurve(k.curve, stats);
  }
  for (const keys of Object.values(anim.ik)) {
    for (const k of keys) classifyKeyCurve(k.curve, stats);
  }
  for (const keys of Object.values(anim.transform ?? {})) {
    for (const k of keys) classifyKeyCurve(k.curve, stats);
  }
  for (const tl of Object.values(anim.path ?? {})) {
    for (const k of tl.position ?? []) classifyKeyCurve(k.curve, stats);
    for (const k of tl.spacing ?? []) classifyKeyCurve(k.curve, stats);
    for (const k of tl.mix ?? []) classifyKeyCurve(k.curve, stats);
  }

  return { stats, staggeredPhaseCount: signatures.size, maxTimelineKeyCount };
}

/**
 * Computes normalized RGBA change percentage between consecutive transparent-background frames
 * across non-transparent union pixels (matching `src/spine/renderer.ts`).
 */
export function computeRgbaMotionActivityPct(frames: readonly Uint8ClampedArray[]): number {
  if (frames.length < 2) return 0;
  let totalPct = 0;
  let pairCount = 0;
  for (let f = 0; f < frames.length - 1; f++) {
    const a = frames[f]!;
    const b = frames[f + 1]!;
    let unionPx = 0;
    let diffSum = 0;
    const len = Math.min(a.length, b.length);
    for (let i = 0; i + 3 < len; i += 4) {
      const aAlpha = a[i + 3]!;
      const bAlpha = b[i + 3]!;
      if (aAlpha === 0 && bAlpha === 0) continue;
      unionPx += 1;
      const dr = Math.abs(a[i]! - b[i]!);
      const dg = Math.abs(a[i + 1]! - b[i + 1]!);
      const db = Math.abs(a[i + 2]! - b[i + 2]!);
      const da = Math.abs(aAlpha - bAlpha);
      diffSum += (dr + dg + db + da) / 1020;
    }
    totalPct += unionPx > 0 ? (diffSum / unionPx) * 100 : 0;
    pairCount += 1;
  }
  return pairCount > 0 ? Number((totalPct / pairCount).toFixed(2)) : 0;
}

/**
 * Evaluates full-timeline animation kinematics, loop closure, ground contact, stride/swing
 * amplitude, timing stagger, and curve craft into structured metrics + actionable warnings.
 */
export function auditAnimationMotion(
  doc: SkeletonDoc,
  anim: Animation,
  opts: {
    skinId?: Id | null;
    skinMix?: Id[];
    phaseCount?: number;
    sampleFps?: number;
    groundY?: number;
    motionActivityPct?: number;
  } = {},
): EditorMotionAuditMetrics {
  const compiled = compileSkeleton(doc);
  const skeleton = createSkeleton(compiled, opts.skinId, opts.skinMix);
  skeleton.setToSetupPose();
  skeleton.updateWorldTransform('none');
  const setupBounds = skeleton.getBounds();
  const setupMinY = setupBounds ? setupBounds[1] : 0;
  const charHeight = setupBounds && setupBounds[3] > 20 ? setupBounds[3] : 300;
  const groundY = opts.groundY ?? setupMinY;

  const phaseCount = Math.max(2, Math.min(16, Math.round(opts.phaseCount ?? 8)));
  const durationSec = Math.max(0, anim.duration);
  const timestamps: number[] = [];
  for (let k = 0; k < phaseCount; k++) {
    timestamps.push(durationSec > 0 ? Number(((durationSec * k) / phaseCount).toFixed(4)) : 0);
  }

  const fps = Math.max(1, doc.fps || 30);
  const hasPhysics = doc.constraints.some((c) => c.type === 'physics');
  const poser = hasPhysics ? makePoser(skeleton, anim, fps, true, 0) : null;

  const sampleFps = Math.max(12, Math.round(opts.sampleFps ?? 24));
  const sampleSteps = durationSec > 0 ? Math.max(24, Math.ceil(durationSec * sampleFps)) : 1;

  // Identify semantic bones in the skeleton
  const hipsBone =
    doc.bones.find((b) => HIPS_BONE_RE.test(b.name)) ??
    doc.bones.find((b) => b.parent === doc.bones[0]?.id && doc.bones.some((c) => c.parent === b.id)) ??
    null;
  const footBones = doc.bones.filter((b) => FOOT_BONE_RE.test(b.name));
  const armBones = doc.bones.filter((b) => ARM_BONE_RE.test(b.name));
  const torsoBone = doc.bones.find((b) => TORSO_BONE_RE.test(b.name)) ?? null;

  const activeBones = new Set<Id>();
  let maxGroundPenetrationPx = 0;

  let hipsMinY = Infinity;
  let hipsMaxY = -Infinity;
  let hipsMinX = Infinity;
  let hipsMaxX = -Infinity;
  let hipsOffsetFromSetupSum = 0;

  const footStats = new Map<Id, { minX: number; maxX: number; minY: number; maxY: number }>();
  for (const fb of footBones) {
    footStats.set(fb.id, { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity });
  }

  const armRotStats = new Map<Id, { min: number; max: number; maxOffsetFromSetup: number }>();
  for (const ab of armBones) {
    armRotStats.set(ab.id, { min: Infinity, max: -Infinity, maxOffsetFromSetup: 0 });
  }

  let torsoMinDelta = Infinity;
  let torsoMaxDelta = -Infinity;
  let maxTorsoAbsOffset = 0;

  const startPose = new Map<Id, { rot: number; x: number; y: number }>();
  const endPose = new Map<Id, { rot: number; x: number; y: number }>();

  const recordSample = (idx: number, t: number) => {
    sampleSkeletonAtTime(skeleton, anim, t, fps, hasPhysics, poser);
    const bounds = skeleton.getBounds();
    if (bounds) {
      const pen = groundY - bounds[1];
      if (pen > maxGroundPenetrationPx) maxGroundPenetrationPx = pen;
    }

    for (const sb of skeleton.bones) {
      const d = sb.data;
      const moved =
        angularDiffDeg(sb.arotation, d.rotation) > EPS ||
        Math.abs(sb.ax - d.x) > EPS ||
        Math.abs(sb.ay - d.y) > EPS ||
        Math.abs(sb.ascaleX - d.scaleX) > EPS ||
        Math.abs(sb.ascaleY - d.scaleY) > EPS ||
        Math.abs(sb.ashearX - d.shearX) > EPS ||
        Math.abs(sb.ashearY - d.shearY) > EPS;
      if (moved) activeBones.add(d.id);

      if (idx === 0) startPose.set(d.id, { rot: sb.arotation, x: sb.ax, y: sb.ay });
      if (idx === sampleSteps) endPose.set(d.id, { rot: sb.arotation, x: sb.ax, y: sb.ay });
    }

    if (hipsBone) {
      const hb = skeleton.boneById(hipsBone.id);
      if (hb) {
        if (hb.worldY < hipsMinY) hipsMinY = hb.worldY;
        if (hb.worldY > hipsMaxY) hipsMaxY = hb.worldY;
        if (hb.worldX < hipsMinX) hipsMinX = hb.worldX;
        if (hb.worldX > hipsMaxX) hipsMaxX = hb.worldX;
        hipsOffsetFromSetupSum = Math.max(
          hipsOffsetFromSetupSum,
          Math.hypot(hb.ax - hb.data.x, hb.ay - hb.data.y),
        );
      }
    }

    for (const fb of footBones) {
      const sb = skeleton.boneById(fb.id);
      const st = footStats.get(fb.id)!;
      if (!sb) continue;
      if (sb.worldX < st.minX) st.minX = sb.worldX;
      if (sb.worldX > st.maxX) st.maxX = sb.worldX;
      if (sb.worldY < st.minY) st.minY = sb.worldY;
      if (sb.worldY > st.maxY) st.maxY = sb.worldY;
    }

    for (const ab of armBones) {
      const sb = skeleton.boneById(ab.id);
      const st = armRotStats.get(ab.id)!;
      if (!sb) continue;
      const delta = signedAngleDeltaDeg(sb.arotation, sb.data.rotation);
      if (delta < st.min) st.min = delta;
      if (delta > st.max) st.max = delta;
      st.maxOffsetFromSetup = Math.max(st.maxOffsetFromSetup, Math.abs(delta));
    }

    if (torsoBone) {
      const tb = skeleton.boneById(torsoBone.id);
      if (tb) {
        const delta = signedAngleDeltaDeg(tb.arotation, tb.data.rotation);
        if (delta < torsoMinDelta) torsoMinDelta = delta;
        if (delta > torsoMaxDelta) torsoMaxDelta = delta;
        maxTorsoAbsOffset = Math.max(maxTorsoAbsOffset, Math.abs(delta));
      }
    }
  };

  for (let i = 0; i <= sampleSteps; i++) {
    const t = durationSec > 0 ? (durationSec * i) / sampleSteps : 0;
    recordSample(i, t);
  }

  let maxLoopRotateDeltaDeg = 0;
  let maxLoopTranslateDeltaPx = 0;
  if (durationSec > 0) {
    for (const b of doc.bones) {
      const s = startPose.get(b.id);
      const e = endPose.get(b.id);
      if (!s || !e) continue;
      const rDiff = angularDiffDeg(s.rot, e.rot);
      const tDiff = Math.hypot(e.x - s.x, e.y - s.y);
      if (rDiff > maxLoopRotateDeltaDeg) maxLoopRotateDeltaDeg = rDiff;
      if (tDiff > maxLoopTranslateDeltaPx) maxLoopTranslateDeltaPx = tDiff;
    }
  }

  const hipsVerticalBouncePx = Number.isFinite(hipsMinY) ? Math.max(0, hipsMaxY - hipsMinY) : 0;
  const hipsHorizontalSwayPx = Number.isFinite(hipsMinX) ? Math.max(0, hipsMaxX - hipsMinX) : 0;

  let maxFootStrideXPx = 0;
  let maxFootLiftYPx = 0;
  for (const st of footStats.values()) {
    if (!Number.isFinite(st.minX)) continue;
    maxFootStrideXPx = Math.max(maxFootStrideXPx, st.maxX - st.minX);
    maxFootLiftYPx = Math.max(maxFootLiftYPx, st.maxY - st.minY);
  }

  let maxArmSwingDeg = 0;
  let maxArmSetupOffsetDeg = 0;
  for (const st of armRotStats.values()) {
    if (!Number.isFinite(st.min)) continue;
    maxArmSwingDeg = Math.max(maxArmSwingDeg, st.max - st.min);
    maxArmSetupOffsetDeg = Math.max(maxArmSetupOffsetDeg, st.maxOffsetFromSetup);
  }

  const torsoLeanRangeDeg: [number, number] | null = Number.isFinite(torsoMinDelta)
    ? [Number(torsoMinDelta.toFixed(1)), Number(torsoMaxDelta.toFixed(1))]
    : null;

  const { stats: curveStats, staggeredPhaseCount, maxTimelineKeyCount } = collectCurveStats(anim);
  const slotTimelineCount = Object.keys(anim.slots).length;
  const meshCount = countMeshes(doc);
  const ikCount = doc.constraints.filter((c) => c.type === 'ik').length;
  const motionActivityPct = Number((opts.motionActivityPct ?? 0).toFixed(2));

  const warnings: string[] = [];
  if (maxLoopRotateDeltaDeg > 2 || maxLoopTranslateDeltaPx > 2) {
    warnings.push(
      `首尾循环未闭合：旋转差 ${maxLoopRotateDeltaDeg.toFixed(1)}°、位移差 ${maxLoopTranslateDeltaPx.toFixed(1)}px（须 ≤ 2° / 2px）`,
    );
  }
  if (maxGroundPenetrationPx > 4) {
    warnings.push(
      `脚底穿地 ${maxGroundPenetrationPx.toFixed(1)}px（最低包围盒跌破地面线 y=${groundY.toFixed(1)}，请抬高脚掌 IK/控制脚踝旋转）`,
    );
  }
  if (opts.motionActivityPct !== undefined) {
    const isLoco = LOCOMOTION_NAME_RE.test(anim.name);
    if (isLoco && motionActivityPct < 3.5) {
      warnings.push(`位移步态动画画面活跃度偏低（${motionActivityPct.toFixed(2)}% < 3.5%），动作张力不足`);
    } else if (!isLoco && motionActivityPct < 0.8) {
      warnings.push(`动作画面活跃度过低（${motionActivityPct.toFixed(2)}% < 0.8%），接近静止`);
    }
  }

  if (LOCOMOTION_NAME_RE.test(anim.name)) {
    if (footBones.length > 0 && maxFootStrideXPx < charHeight * 0.22) {
      warnings.push(
        `步幅偏窄：脚部 X 跨度仅 ${maxFootStrideXPx.toFixed(1)}px（建议 ≥ ${(charHeight * 0.22).toFixed(0)}px 以撑开前后腿剪影）`,
      );
    }
    if (hipsBone && hipsVerticalBouncePx < charHeight * 0.025) {
      warnings.push(
        `重心垂直起伏不足：骨盆上下弹跳仅 ${hipsVerticalBouncePx.toFixed(1)}px（建议 ≥ ${(charHeight * 0.025).toFixed(0)}px 体现踩实-蹬起重量感）`,
      );
    }
    if (armBones.length > 0 && maxArmSwingDeg < 28) {
      warnings.push(`双臂/道具摆幅偏小：最大旋转跨度仅 ${maxArmSwingDeg.toFixed(1)}°（建议 ≥ 28° 与跨步形成鲜明反摆）`);
    }
  } else if (IDLE_NAME_RE.test(anim.name)) {
    if (
      hipsOffsetFromSetupSum < 10 &&
      maxTorsoAbsOffset < 6 &&
      maxArmSetupOffsetDeg < 10 &&
      hipsVerticalBouncePx < 4 &&
      maxArmSwingDeg < 5
    ) {
      warnings.push(
        '待机仍停留在僵直 Setup 立正姿态微动：请先压低重心/微前倾/摆出护架与持物 Stance，再叠加呼吸与次级随动',
      );
    }
    if (countMultiAttachmentSlots(doc) > 0 && slotTimelineCount === 0) {
      warnings.push('工程存在眨眼/嘴型/手型等多附件备选槽位，但当前待机动画未使用 slot 换件轨道（slotTimelineCount=0）');
    }
  }

  if (activeBones.size >= 4 && staggeredPhaseCount <= 1 && maxTimelineKeyCount >= 5) {
    warnings.push(
      `全部动画骨骼锁死在同一时间网格（staggeredPhaseCount=${staggeredPhaseCount}），请对头/臂/道具/末梢做 ±0.08–0.15s 错相以消除机械节拍器感`,
    );
  }
  if (curveStats.totalKeys >= 8 && curveStats.defaultBezierKeys === 0 && curveStats.customBezierKeys === 0) {
    warnings.push('高密度关键帧全部为纯线性/阶跃插值，缺少贝塞尔加减速缓动曲线');
  } else if (curveStats.totalKeys >= 16 && curveStats.defaultBezierKeys > 0 && curveStats.customBezierKeys === 0) {
    warnings.push('所有贝塞尔曲线均为同一组默认对称句柄，建议在蓄力/落地/发力段改用自定义不对称 [cx1, cy1, cx2, cy2]');
  }

  return {
    animation: anim.name,
    durationSec: Number(durationSec.toFixed(3)),
    fps,
    timestamps,
    groundY: Number(groundY.toFixed(2)),
    activeBoneCount: activeBones.size,
    totalBoneCount: doc.bones.length,
    meshCount,
    ikCount,
    slotTimelineCount,
    maxLoopRotateDeltaDeg: Number(maxLoopRotateDeltaDeg.toFixed(2)),
    maxLoopTranslateDeltaPx: Number(maxLoopTranslateDeltaPx.toFixed(2)),
    hipsVerticalBouncePx: Number(hipsVerticalBouncePx.toFixed(1)),
    hipsHorizontalSwayPx: Number(hipsHorizontalSwayPx.toFixed(1)),
    maxFootStrideXPx: Number(maxFootStrideXPx.toFixed(1)),
    maxFootLiftYPx: Number(maxFootLiftYPx.toFixed(1)),
    maxGroundPenetrationPx: Number(maxGroundPenetrationPx.toFixed(1)),
    maxArmSwingDeg: Number(maxArmSwingDeg.toFixed(1)),
    torsoLeanRangeDeg,
    staggeredPhaseCount,
    curveStats,
    motionActivityPct,
    warnings,
  };
}
