/**
 * 商业宣传级 Live2D 动感与工程活跃度量化审计（纯 TS，浏览器/服务端通用）。
 *
 * 量化衡量屏幕空间位移、高面积静态死层、透明度/差分激活、直绑形变与 BlendShape/Glue 覆盖，
 * 帮画师与 AI 一眼识别「过于谨慎 / 像静态立绘平移」的短板并给出可执行改进项。
 */

import { evaluateProject } from './eval';
import type { ArtMesh, Live2dProject } from './model';
import { evaluateClip } from './motion';
import {
  computeProcrustesNonRigidPct,
  isFlexibleMaterialMeshName,
  type RigidCardboardIssue,
} from './procrustesAudit';

export type ShowcaseGrade = 'commercial' | 'lively' | 'cautious' | 'static';

export interface JointDislocationIssue {
  deformerId: string;
  name: string;
  shiftPx: number;
  shiftPct: number;
}

export interface SeamTearIssue {
  meshA: string;
  meshB: string;
  parentA: string | null;
  parentB: string | null;
  tearPx: number;
  tearPct: number;
}

export interface ShowcaseClipAudit {
  clipId: string;
  clipName: string;
  duration: number;
  curves: number;
  avgParamRangePct: number;
  medianDispPct: number;
  maxDispPct: number;
  activeOver2PctRatio: number;
  activeOver5PctRatio: number;
  barelyMovingCount: number;
  opacityAnimatedCount: number;
  nanVertices: number;
  flippedTriangles: number;
  /** 满幅背景在运镜/倾角采样帧中脱离画布边缘的帧数。 */
  canvasEdgeBleedFrames: number;
  /** 跨变形器角色主体接缝最大撕裂比例（相对画布最大边长百分比）。 */
  maxSeamTearPct: number;
  /** 角色主体网格三角形边长相对 Rest 的最大拉伸倍率。 */
  maxEdgeStretch: number;
  /** 超过 3.5% 画布边长的严重解剖接缝撕裂列表（最多 8 条）。 */
  seamTears: SeamTearIssue[];
  topMovingMeshes: Array<{ id: string; name: string; dispPx: number; dispPct: number }>;
  unusedHighAreaMeshes: Array<{ id: string; name: string; dispPct: number; areaRatio: number }>;
}

export interface ShowcaseSubScores {
  geometrySafety: number;
  anatomyIntegrity: number;
  materialCurvature: number;
  motionDynamics: number;
}

export interface MaterialCurvatureDetail {
  applicable: boolean;
  flexibleCount: number;
  avgNonRigidPct: number;
  topQuartileNonRigidPct: number;
  rigidCardboardCount: number;
}

export interface ShowcaseAuditReport {
  score: number;
  grade: ShowcaseGrade;
  /** 分维度子评分（0..100），方便 AI 定位准确改进维度。 */
  subScores: ShowcaseSubScores;
  /** 材质曲率子评分构成明细，避免汇总分数黑箱化。 */
  materialCurvatureDetail: MaterialCurvatureDetail;
  totalMeshes: number;
  visibleMeshes: number;
  hiddenMeshes: number;
  hiddenActivatedCount: number;
  deformers: number;
  directOffsetMeshes: number;
  blendShapeTargets: number;
  glues: number;
  physicsGroups: number;
  restNaNCount: number;
  /** 静止态覆盖画布边缘的满幅背景网格数量。 */
  fullBleedBackdropMeshes: number;
  /** 所有动画片段累计检出的满幅背景漏边采样帧数。 */
  canvasEdgeBleedCount: number;
  /** 嵌套旋转铰链在关键形中发生明显平移脱臼（>1.2% 画布边长）的列表。 */
  jointDislocations: JointDislocationIssue[];
  /** 全局最大跨变形器接缝撕裂百分比。 */
  maxSeamTearPct: number;
  /** 全局主体网格最大边拉伸倍率。 */
  maxEdgeStretch: number;
  /** 存在变形器树但未挂载 parent 的解剖主体可见孤儿网格数。 */
  orphanVisibleMeshes: number;
  /** 全模型可见网格去刚体对齐后的平均峰值非刚性内部形变百分比。 */
  nonRigidCurvaturePct: number;
  /** 柔性材质层（发丝/刘海/头纱/裙摆/丝绸/袖等）平均峰值内部形变百分比。 */
  flexibleNonRigidPct: number;
  /** 大幅移动但几乎无内部弯曲的「刚体木板平移」柔性层数量。 */
  rigidCardboardCount: number;
  /** 刚体木板平移柔性层列表（最多 8 条）。 */
  rigidCardboardMeshes: RigidCardboardIssue[];
  clips: ShowcaseClipAudit[];
  recommendations: string[];
}

export interface ShowcaseAuditOptions {
  /** 每条动画的均匀时间采样点数，默认 24。 */
  sampleSteps?: number;
}

function measureBbox(positions: Float32Array | readonly number[]): {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  area: number;
} {
  if (positions.length < 4) return { minX: 0, maxX: 0, minY: 0, maxY: 0, area: 0 };
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < positions.length; i += 2) {
    const x = positions[i]!;
    const y = positions[i + 1]!;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return { minX: 0, maxX: 0, minY: 0, maxY: 0, area: 0 };
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return { minX, maxX, minY, maxY, area: Math.max(0, maxX - minX) * Math.max(0, maxY - minY) };
}

function pointInMeshTriangles(
  px: number,
  py: number,
  positions: Float32Array | readonly number[],
  indices: readonly number[],
): boolean {
  const box = measureBbox(positions);
  if (box.area <= 0 || px < box.minX || px > box.maxX || py < box.minY || py > box.maxY) return false;
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const a = indices[i]! * 2;
    const b = indices[i + 1]! * 2;
    const c = indices[i + 2]! * 2;
    const ax = positions[a]!;
    const ay = positions[a + 1]!;
    const bx = positions[b]!;
    const by = positions[b + 1]!;
    const cx = positions[c]!;
    const cy = positions[c + 1]!;
    const d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by);
    const d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy);
    const d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay);
    const hasNeg = d1 < -1e-4 || d2 < -1e-4 || d3 < -1e-4;
    const hasPos = d1 > 1e-4 || d2 > 1e-4 || d3 > 1e-4;
    if (!(hasNeg && hasPos)) return true;
  }
  return false;
}

function countFlippedTriangles(
  restPos: Float32Array | readonly number[],
  curPos: Float32Array | readonly number[],
  indices: readonly number[],
): number {
  let flips = 0;
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const i0 = indices[i]! * 2;
    const i1 = indices[i + 1]! * 2;
    const i2 = indices[i + 2]! * 2;
    const ra =
      (restPos[i1]! - restPos[i0]!) * (restPos[i2 + 1]! - restPos[i0 + 1]!) -
      (restPos[i1 + 1]! - restPos[i0 + 1]!) * (restPos[i2]! - restPos[i0]!);
    if (Math.abs(ra) < 0.5) continue;
    const ca =
      (curPos[i1]! - curPos[i0]!) * (curPos[i2 + 1]! - curPos[i0 + 1]!) -
      (curPos[i1 + 1]! - curPos[i0 + 1]!) * (curPos[i2]! - curPos[i0]!);
    // 排除闭眼等 1D 弧线压扁产生的 <2% 微量数值翻转，仅统计真实面积反折（相对面积 < -2% 且绝对面积 > 2px²）。
    if (ca * ra < 0 && Math.abs(ca) > 2.0 && Math.abs(ca) / Math.abs(ra) > 0.02) flips++;
  }
  return flips;
}

function hasKeyGridEntries(grid: { axes?: readonly unknown[]; cells?: readonly unknown[] } | null | undefined): boolean {
  return Boolean(grid && Array.isArray(grid.axes) && grid.axes.length > 0 && Array.isArray(grid.cells) && grid.cells.length > 0);
}

function gradeFromScore(score: number): ShowcaseGrade {
  if (score >= 78) return 'commercial';
  if (score >= 58) return 'lively';
  if (score >= 34) return 'cautious';
  return 'static';
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

type AnatomicalSlot =
  | 'face'
  | 'neck'
  | 'torso'
  | 'skirt'
  | 'backHair'
  | 'upperArmL'
  | 'upperArmR'
  | 'foreArmL'
  | 'foreArmR'
  | 'handL'
  | 'handR'
  | null;

const HINGE_DISLOC_RE = /肘|腕|手|指|颈|脖|头|领|发饰|钗|步摇|挂件|猫|身|腰|elbow|wrist|hand|finger|neck|head|collar|orn|charm|body|lean|charroot/i;
const STRICT_NON_HINGE_RE = /眼珠|眼球|eyeball|腕の回転|dollflight|绕飞|petal|snow|bubble|glow|sparkle|bg|cam/i;
const BODY_MESH_RE = /头|脸|面|颈|脖|身|胸|腰|肩|臂|手|腕|指|袖|衣|裙|外套|大衣|围巾|帽|发|刘海|鬓|body|head|face|neck|arm|hand|hair|skirt|cloth/i;
const NON_BODY_SKIP_RE = /背景|背_|花瓣|飘瓣|雪|泡泡|星|光|雾|云|竹|月|前景|前_|丝带|飘带|花童|翅膀|头纱|披风|书包|挂件|猫|bg|petal|snow|bubble|ribbon|veil|cape|doll|bag/i;
const FACIAL_OPENING_RE = /眼|眉|嘴|瞳|睫|唇|口|eye|brow|mouth|lip|pupil/i;
const NON_CHAR_RE = /背景|背_|花瓣|飘瓣|雪|泡泡|星|光|雾|云|竹|月|前景|前_|丝带|飘带|花童|娃娃|翅膀|头纱|披风|书包|挂件|猫|参考图|触碰|纸张|白底|底图|bg|petal|snow|bubble|ribbon|veil|cape|doll|bag|shadow|阴影/i;

const VALID_ANATOMICAL_PAIRS = new Set([
  'face|neck',
  'face|backHair',
  'torso|skirt',
  'torso|neck',
  'upperArmL|foreArmL',
  'foreArmL|handL',
  'torso|upperArmL',
  'upperArmR|foreArmR',
  'foreArmR|handR',
  'torso|upperArmR',
]);

/** 将网格归入核心解剖槽位，仅用于直连接缝配对与孤儿主体检测，避免跨 Z 轴前景遮挡误报。 */
function classifyAnatomicalSlot(meshName: string, parentTag: string): AnatomicalSlot {
  if (NON_CHAR_RE.test(meshName) || /doll|花童|娃娃/i.test(parentTag)) return null;
  const sideText = `${meshName} ${parentTag}`;
  const sideL = /左|Left|_L\b|ArmL|HandL/i.test(sideText);
  const sideR = /右|Right|_R\b|ArmR|HandR/i.test(sideText);
  const side = sideL && !sideR ? 'L' : sideR && !sideL ? 'R' : null;

  if (side) {
    if (/手首|手腕|手掌|手指|手_|^手|hand|wrist|finger/i.test(meshName) && !/袖|大臂|上臂|小臂|前臂|飘带|发丝/i.test(meshName)) {
      return side === 'L' ? 'handL' : 'handR';
    }
    if ((/小臂|前臂|forearm|下腕/i.test(meshName) || /armfore|elbow/i.test(parentTag)) && !/袖|飘带|手|指|腕/i.test(meshName)) {
      return side === 'L' ? 'foreArmL' : 'foreArmR';
    }
    if (/大臂|上臂|upper.?arm|上腕/i.test(meshName)) {
      return side === 'L' ? 'upperArmL' : 'upperArmR';
    }
  }
  if (/(^|[_/])(脸|面部|脸部)|face|顔/i.test(meshName) && !/影|高光|腮红|眉|眼|嘴|鼻/i.test(meshName)) return 'face';
  if ((/脖子|颈|neck/i.test(meshName) || (/首/.test(meshName) && !/手首|足首/.test(meshName))) && !/发|饰|链|围巾/i.test(meshName)) return 'neck';
  if (
    (/后发|後ろ髪|back.?hair/i.test(meshName) || (/头发|发/i.test(meshName) && /BackHair|HairBack|HairSide|HairNeck/i.test(parentTag))) &&
    !/饰|花|结|钗|夹|带/i.test(meshName)
  ) {
    return 'backHair';
  }
  if (/裙|skirt|スカート/i.test(meshName) && !/花|带|饰/i.test(meshName)) return 'skirt';
  if (/上身|躯干|衣里|胸|胴|torso|chest|body/i.test(meshName) && !/袖|臂|手|裙|花|蝴蝶结|饰/i.test(meshName)) return 'torso';
  return null;
}

function isAnatomicalPair(a: AnatomicalSlot, b: AnatomicalSlot): boolean {
  if (!a || !b || a === b) return false;
  return VALID_ANATOMICAL_PAIRS.has(`${a}|${b}`) || VALID_ANATOMICAL_PAIRS.has(`${b}|${a}`);
}

function isBodySubjectMesh(mesh: ArtMesh): boolean {
  // 排除五官开合层，避免眨眼/张嘴的合法形变被计为肢体拉伸畸变。
  return (
    mesh.visible &&
    mesh.opacity > 0.1 &&
    BODY_MESH_RE.test(mesh.name) &&
    !NON_BODY_SKIP_RE.test(mesh.name) &&
    !FACIAL_OPENING_RE.test(mesh.name)
  );
}

/** 评估 Live2D 工程与全部动画的商业宣传动感质量，输出评分、分级、反散架诊断与可执行建议。 */
export function auditShowcaseQuality(
  project: Live2dProject,
  opts: ShowcaseAuditOptions = {},
): ShowcaseAuditReport {
  const sampleSteps = Math.max(8, Math.round(opts.sampleSteps ?? 24));
  const canvasSpan = Math.max(1, Math.max(project.canvas.width, project.canvas.height));
  const canvasArea = Math.max(1, project.canvas.width * project.canvas.height);

  const meshById = new Map<string, ArtMesh>();
  let visibleMeshes = 0;
  let hiddenMeshes = 0;
  let directOffsetMeshes = 0;
  let blendShapeTargets = 0;
  for (const mesh of project.meshes) {
    meshById.set(mesh.id, mesh);
    if (mesh.visible && mesh.opacity > 0.001) visibleMeshes++;
    else hiddenMeshes++;
    if (hasKeyGridEntries(mesh.offsets)) directOffsetMeshes++;
    blendShapeTargets += mesh.shapes.length;
  }
  for (const def of project.deformers) {
    blendShapeTargets += def.shapes.length;
  }

  const baseDefaults: Record<string, number> = {};
  const paramMap = new Map(project.parameters.map((p) => [p.id, p]));
  for (const p of project.parameters) baseDefaults[p.id] = p.default;

  const rest = evaluateProject(project, baseDefaults);
  const restPosById = new Map<string, Float32Array | readonly number[]>();
  const restAreaById = new Map<string, number>();
  const restOpById = new Map<string, number>();
  const fullBleedIds = new Set<string>();
  const W = project.canvas.width;
  const H = project.canvas.height;
  let restNaNCount = 0;
  for (const rm of rest.orderedMeshes) {
    restPosById.set(rm.id, rm.positions);
    const box = measureBbox(rm.positions);
    restAreaById.set(rm.id, box.area);
    restOpById.set(rm.id, rm.opacity);
    if (
      rm.visible &&
      rm.opacity > 0.1 &&
      box.minX <= W * 0.02 &&
      box.maxX >= W * 0.98 &&
      box.minY <= H * 0.02 &&
      box.maxY >= H * 0.98
    ) {
      fullBleedIds.add(rm.id);
    }
    for (let i = 0; i < rm.positions.length; i++) {
      if (!Number.isFinite(rm.positions[i]!)) restNaNCount++;
    }
  }

  // 8 个画布边缘探针（内缩 2px）：仅在静止态确实由满幅背景覆盖 >=6 点时启用漏边检测，避免框画构图误报。
  const inset = Math.min(2, W * 0.01, H * 0.01);
  const edgeProbes: Array<[number, number]> = [
    [inset, inset],
    [W - inset, inset],
    [inset, H - inset],
    [W - inset, H - inset],
    [W * 0.5, inset],
    [W * 0.5, H - inset],
    [inset, H * 0.5],
    [W - inset, H * 0.5],
  ];
  const fullBleedMeshes = [...fullBleedIds]
    .map((id) => meshById.get(id))
    .filter((m): m is ArtMesh => Boolean(m?.geometry?.indices?.length));
  const restCoveredProbes = edgeProbes.filter(([px, py]) =>
    fullBleedMeshes.some((m) => pointInMeshTriangles(px, py, restPosById.get(m.id)!, m.geometry!.indices)),
  );
  const checkEdgeBleed = restCoveredProbes.length >= 6;
  let totalEdgeBleedCount = 0;

  // 1) 铰链脱臼检测：仅针对真实解剖/挂件铰链旋转变形器（排除眼球/整臂姿态切换/自由飘物），枢轴位移 >1.2% 视为脱臼。
  const jointDislocations: JointDislocationIssue[] = [];
  const defById = new Map(project.deformers.map((d) => [d.id, d]));
  for (const d of project.deformers) {
    if (d.kind !== 'rotation' || !d.parent || !d.pivot?.cells || d.pivot.cells.length <= 1) continue;
    const tag = `${d.id} ${d.name}`;
    if (STRICT_NON_HINGE_RE.test(tag) || !HINGE_DISLOC_RE.test(tag)) continue;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const cell of d.pivot.cells) {
      if (cell.form.x < minX) minX = cell.form.x;
      if (cell.form.x > maxX) maxX = cell.form.x;
      if (cell.form.y < minY) minY = cell.form.y;
      if (cell.form.y > maxY) maxY = cell.form.y;
    }
    const shiftPx = Math.hypot(maxX - minX, maxY - minY);
    const shiftPct = (shiftPx / canvasSpan) * 100;
    if (shiftPct > 1.2) {
      jointDislocations.push({ deformerId: d.id, name: d.name, shiftPx: round2(shiftPx), shiftPct: round2(shiftPct) });
    }
  }

  // 2) 解剖主体孤儿可见层统计（排除参考图、触碰检测框、背景与静态纸张边框）。
  const orphanVisibleMeshes =
    project.deformers.length > 0
      ? project.meshes.filter((m) => m.visible && m.opacity > 0.1 && m.parent === null && classifyAnatomicalSlot(m.name, '') !== null).length
      : 0;

  // 3) Rest 接触解剖接缝采样：仅配对直接相邻解剖槽位，后发仅采样顶部 45% 发根避免发尾自然飘动误报。
  const bodyMeshes = project.meshes.filter(isBodySubjectMesh);
  const bodyMeshIdSet = new Set(bodyMeshes.map((m) => m.id));
  interface SeamSamplePair {
    a: string;
    b: string;
    ia: number;
    ib: number;
    restD: number;
    nameA: string;
    nameB: string;
    parentA: string | null;
    parentB: string | null;
  }
  const slottedMeshes = project.meshes
    .filter((m) => m.visible && m.opacity > 0.1 && restPosById.has(m.id))
    .map((m) => {
      const parentTag = m.parent ? `${m.parent} ${defById.get(m.parent)?.name ?? ''}` : '';
      return { mesh: m, slot: classifyAnatomicalSlot(m.name, parentTag) };
    })
    .filter((x): x is { mesh: ArtMesh; slot: NonNullable<AnatomicalSlot> } => x.slot !== null);
  const seamPairs: SeamSamplePair[] = [];
  const contactThreshold = Math.max(15, canvasSpan * 0.01);
  for (let i = 0; i < slottedMeshes.length; i++) {
    const aEntry = slottedMeshes[i]!;
    const pa = restPosById.get(aEntry.mesh.id)!;
    const vaCount = Math.floor(pa.length / 2);
    let minYA = Infinity;
    let maxYA = -Infinity;
    for (let v = 0; v < vaCount; v++) {
      const y = pa[v * 2 + 1]!;
      if (y < minYA) minYA = y;
      if (y > maxYA) maxYA = y;
    }
    const yCapA = aEntry.slot === 'backHair' ? minYA + (maxYA - minYA) * 0.45 : Infinity;
    const stepA = Math.max(1, Math.floor(vaCount / 30));

    for (let j = i + 1; j < slottedMeshes.length; j++) {
      const bEntry = slottedMeshes[j]!;
      if (aEntry.mesh.parent === bEntry.mesh.parent) continue;
      if (!isAnatomicalPair(aEntry.slot, bEntry.slot)) continue;
      const pb = restPosById.get(bEntry.mesh.id)!;
      const vbCount = Math.floor(pb.length / 2);
      let minYB = Infinity;
      let maxYB = -Infinity;
      for (let v = 0; v < vbCount; v++) {
        const y = pb[v * 2 + 1]!;
        if (y < minYB) minYB = y;
        if (y > maxYB) maxYB = y;
      }
      const yCapB = bEntry.slot === 'backHair' ? minYB + (maxYB - minYB) * 0.45 : Infinity;
      const stepB = Math.max(1, Math.floor(vbCount / 30));
      let bestD = Infinity;
      let ia = 0;
      let ib = 0;
      for (let va = 0; va < vaCount; va += stepA) {
        if (pa[va * 2 + 1]! > yCapA) continue;
        const ax = pa[va * 2]!;
        const ay = pa[va * 2 + 1]!;
        for (let vb = 0; vb < vbCount; vb += stepB) {
          if (pb[vb * 2 + 1]! > yCapB) continue;
          const d = Math.hypot(ax - pb[vb * 2]!, ay - pb[vb * 2 + 1]!);
          if (d < bestD) {
            bestD = d;
            ia = va;
            ib = vb;
          }
        }
      }
      if (bestD <= contactThreshold) {
        seamPairs.push({
          a: aEntry.mesh.id,
          b: bEntry.mesh.id,
          ia,
          ib,
          restD: bestD,
          nameA: aEntry.mesh.name,
          nameB: bEntry.mesh.name,
          parentA: aEntry.mesh.parent,
          parentB: bEntry.mesh.parent,
        });
      }
    }
  }

  // 4) 缓存主体网格 Rest 边长，用于动画帧拉伸倍率检测（基线边长 >= 5px）。
  const restBodyEdgeLengths = new Map<string, number[]>();
  for (const bm of bodyMeshes) {
    const rp = restPosById.get(bm.id);
    const indices = bm.geometry?.indices;
    if (!rp || !indices || indices.length < 3) continue;
    const lens: number[] = [];
    for (let i = 0; i + 2 < indices.length; i += 3) {
      const a = indices[i]! * 2;
      const b = indices[i + 1]! * 2;
      lens.push(Math.hypot(rp[b]! - rp[a]!, rp[b + 1]! - rp[a + 1]!));
    }
    restBodyEdgeLengths.set(bm.id, lens);
  }

  let globalMaxSeamTearPct = 0;
  let globalMaxEdgeStretch = 1;
  const globalPeakDisp = new Map<string, number>();
  const globalPeakNonRigid = new Map<string, number>();

  const hiddenActivatedSet = new Set<string>();
  const clipAudits: ShowcaseClipAudit[] = [];

  for (const clip of project.clips) {
    const maxDisp = new Map<string, number>();
    const minOp = new Map<string, number>();
    const maxOp = new Map<string, number>();
    const pMin = new Map<string, number>();
    const pMax = new Map<string, number>();
    const seamPeak = new Map<SeamSamplePair, number>();
    let nanVertices = 0;
    let flippedTriangles = 0;
    let canvasEdgeBleedFrames = 0;
    let clipMaxEdgeStretch = 1;

    for (let s = 0; s <= sampleSteps; s++) {
      const t = clip.duration > 0 ? (clip.duration * s) / sampleSteps : 0;
      const evaluated = evaluateClip(clip, t, baseDefaults, 1, { roles: project.parameterRoles });
      for (const curve of clip.curves) {
        const val = evaluated.parameters[curve.parameter] ?? baseDefaults[curve.parameter] ?? 0;
        pMin.set(curve.parameter, Math.min(pMin.get(curve.parameter) ?? Infinity, val));
        pMax.set(curve.parameter, Math.max(pMax.get(curve.parameter) ?? -Infinity, val));
      }
      const partOpacities = Object.keys(evaluated.partOpacity).length > 0 ? evaluated.partOpacity : undefined;
      const frame = evaluateProject(project, evaluated.parameters, {
        modelOpacity: evaluated.modelOpacity ?? undefined,
        partOpacities,
      });

      for (const fm of frame.orderedMeshes) {
        const rp = restPosById.get(fm.id);
        if (!rp) continue;
        let peak = 0;
        for (let i = 0; i + 1 < fm.positions.length; i += 2) {
          const x = fm.positions[i]!;
          const y = fm.positions[i + 1]!;
          if (!Number.isFinite(x) || !Number.isFinite(y)) {
            nanVertices++;
            continue;
          }
          const d = Math.hypot(x - rp[i]!, y - rp[i + 1]!);
          if (d > peak) peak = d;
        }
        maxDisp.set(fm.id, Math.max(maxDisp.get(fm.id) ?? 0, peak));
        globalPeakDisp.set(fm.id, Math.max(globalPeakDisp.get(fm.id) ?? 0, peak));
        minOp.set(fm.id, Math.min(minOp.get(fm.id) ?? 1, fm.opacity));
        maxOp.set(fm.id, Math.max(maxOp.get(fm.id) ?? 0, fm.opacity));

        const srcMesh = meshById.get(fm.id);
        if (srcMesh && (!srcMesh.visible || srcMesh.opacity <= 0.001) && fm.opacity > 0.05) {
          hiddenActivatedSet.add(fm.id);
        }
        // 在至少 8 个采样帧执行 Procrustes 去刚体对齐，识别「整体木板平移」。
        const flipStep = Math.max(1, Math.floor(sampleSteps / 8));
        if (srcMesh?.geometry && fm.opacity > 0.05 && (s % flipStep === 0 || s === sampleSteps)) {
          flippedTriangles += countFlippedTriangles(rp, fm.positions, srcMesh.geometry.indices);
          const nr = computeProcrustesNonRigidPct(rp, fm.positions);
          globalPeakNonRigid.set(fm.id, Math.max(globalPeakNonRigid.get(fm.id) ?? 0, nr));
        }

        if (bodyMeshIdSet.has(fm.id) && fm.opacity > 0.05 && srcMesh?.geometry) {
          const baseLens = restBodyEdgeLengths.get(fm.id);
          if (baseLens) {
            const idxArr = srcMesh.geometry.indices;
            for (let i = 0, k = 0; i + 2 < idxArr.length; i += 3, k++) {
              const bl = baseLens[k]!;
              if (bl < 5) continue;
              const a = idxArr[i]! * 2;
              const b = idxArr[i + 1]! * 2;
              const ratio = Math.hypot(fm.positions[b]! - fm.positions[a]!, fm.positions[b + 1]! - fm.positions[a + 1]!) / bl;
              if (ratio > clipMaxEdgeStretch) clipMaxEdgeStretch = ratio;
            }
          }
        }
      }

      if (seamPairs.length > 0) {
        for (let i = 0; i < seamPairs.length; i++) {
          const sp = seamPairs[i]!;
          const ma = frame.meshes[sp.a];
          const mb = frame.meshes[sp.b];
          if (!ma || !mb || ma.opacity < 0.1 || mb.opacity < 0.1) continue;
          const dist = Math.hypot(
            ma.positions[sp.ia * 2]! - mb.positions[sp.ib * 2]!,
            ma.positions[sp.ia * 2 + 1]! - mb.positions[sp.ib * 2 + 1]!,
          );
          const tear = Math.max(0, dist - sp.restD);
          if (tear > (seamPeak.get(sp) ?? 0)) seamPeak.set(sp, tear);
        }
      }

      if (checkEdgeBleed) {
        const activeBackdrops = frame.orderedMeshes.filter((fm) => fullBleedIds.has(fm.id) && fm.opacity > 0.1);
        const lostProbe = restCoveredProbes.some(
          ([px, py]) =>
            !activeBackdrops.some((fm) => {
              const srcMesh = meshById.get(fm.id);
              return srcMesh?.geometry ? pointInMeshTriangles(px, py, fm.positions, srcMesh.geometry.indices) : false;
            }),
        );
        if (lostProbe) canvasEdgeBleedFrames++;
      }
    }
    totalEdgeBleedCount += canvasEdgeBleedFrames;

    let paramPctSum = 0;
    let paramPctCount = 0;
    for (const curve of clip.curves) {
      const pm = paramMap.get(curve.parameter);
      if (!pm || pm.max - pm.min <= 1e-6) continue;
      const span = (pMax.get(curve.parameter) ?? pm.default) - (pMin.get(curve.parameter) ?? pm.default);
      paramPctSum += Math.min(100, (span / (pm.max - pm.min)) * 100);
      paramPctCount++;
    }
    const avgParamRangePct = paramPctCount > 0 ? round2(paramPctSum / paramPctCount) : 0;

    const visStats: Array<{ id: string; name: string; dispPx: number; dispPct: number; opDelta: number; areaRatio: number }> = [];
    for (const [id, px] of maxDisp.entries()) {
      const src = meshById.get(id);
      const dispPct = (px / canvasSpan) * 100;
      const opDelta = (maxOp.get(id) ?? 0) - (minOp.get(id) ?? 0);
      const areaRatio = ((restAreaById.get(id) ?? 0) / canvasArea) * 100;
      if (src && src.visible && (restOpById.get(id) ?? 0) > 0.001) {
        visStats.push({ id, name: src.name, dispPx: round2(px), dispPct: round2(dispPct), opDelta, areaRatio: round2(areaRatio) });
      }
    }
    const sortedPct = visStats.map((s) => s.dispPct).sort((a, b) => a - b);
    const medianDispPct = sortedPct.length > 0 ? round2(sortedPct[Math.floor(sortedPct.length / 2)]!) : 0;
    const maxDispPct = sortedPct.length > 0 ? round2(sortedPct[sortedPct.length - 1]!) : 0;
    const totalVis = Math.max(1, visStats.length);
    const activeOver2PctRatio = round2(visStats.filter((s) => s.dispPct >= 2.0).length / totalVis);
    const activeOver5PctRatio = round2(visStats.filter((s) => s.dispPct >= 5.0).length / totalVis);
    const barelyMovingCount = visStats.filter((s) => s.dispPct < 0.8 && s.opDelta < 0.05).length;
    let opacityAnimatedCount = 0;
    for (const id of maxOp.keys()) {
      if ((maxOp.get(id) ?? 0) - (minOp.get(id) ?? 0) >= 0.05) opacityAnimatedCount++;
    }

    const topMovingMeshes = [...visStats]
      .sort((a, b) => b.dispPct - a.dispPct)
      .slice(0, 8)
      .map(({ id, name, dispPx, dispPct }) => ({ id, name, dispPx, dispPct }));
    const unusedHighAreaMeshes = visStats
      .filter((s) => s.areaRatio >= 1.5 && s.dispPct < 1.0 && s.opDelta < 0.05)
      .sort((a, b) => b.areaRatio - a.areaRatio)
      .slice(0, 8)
      .map(({ id, name, dispPct, areaRatio }) => ({ id, name, dispPct, areaRatio }));

    let clipMaxSeamTearPx = 0;
    const seamTears: SeamTearIssue[] = [];
    for (const [sp, tearPx] of seamPeak.entries()) {
      if (tearPx > clipMaxSeamTearPx) clipMaxSeamTearPx = tearPx;
      const tearPct = (tearPx / canvasSpan) * 100;
      if (tearPct > 3.5) {
        seamTears.push({
          meshA: sp.nameA,
          meshB: sp.nameB,
          parentA: sp.parentA,
          parentB: sp.parentB,
          tearPx: round2(tearPx),
          tearPct: round2(tearPct),
        });
      }
    }
    seamTears.sort((a, b) => b.tearPct - a.tearPct);
    const maxSeamTearPct = round2((clipMaxSeamTearPx / canvasSpan) * 100);
    const maxEdgeStretch = round2(clipMaxEdgeStretch);
    if (maxSeamTearPct > globalMaxSeamTearPct) globalMaxSeamTearPct = maxSeamTearPct;
    if (maxEdgeStretch > globalMaxEdgeStretch) globalMaxEdgeStretch = maxEdgeStretch;

    clipAudits.push({
      clipId: clip.id,
      clipName: clip.name,
      duration: clip.duration,
      curves: clip.curves.length,
      avgParamRangePct,
      medianDispPct,
      maxDispPct,
      activeOver2PctRatio,
      activeOver5PctRatio,
      barelyMovingCount,
      opacityAnimatedCount,
      nanVertices,
      flippedTriangles,
      canvasEdgeBleedFrames,
      maxSeamTearPct,
      maxEdgeStretch,
      seamTears: seamTears.slice(0, 8),
      topMovingMeshes,
      unusedHighAreaMeshes,
    });
  }

  // 综合评分（满分 100）：校准动感甜区（避免诱导躯干大平移冲分）并加入结构完整性硬惩罚。
  const bestClip = clipAudits.reduce<ShowcaseClipAudit | null>(
    (best, cur) => (!best || cur.medianDispPct + cur.activeOver5PctRatio * 10 > best.medianDispPct + best.activeOver5PctRatio * 10 ? cur : best),
    null,
  );
  const recommendations: string[] = [];
  let score = 0;
  if (bestClip) {
    const medianPts = Math.min(28, (bestClip.medianDispPct / 3.5) * 28);
    const over5Pts = Math.min(20, (bestClip.activeOver5PctRatio / 0.35) * 20);
    const maxPts = Math.min(12, (bestClip.maxDispPct / 15.0) * 12);
    const paramPts = Math.min(14, (bestClip.avgParamRangePct / 65) * 14);
    const craftPts =
      Math.min(10, (directOffsetMeshes / Math.max(1, Math.min(20, visibleMeshes * 0.1))) * 10) +
      Math.min(6, (blendShapeTargets / 8) * 6) +
      Math.min(5, (project.glues.length / 4) * 5) +
      Math.min(5, (project.physics.groups.length / 4) * 5);
    score = Math.round(Math.min(100, medianPts + over5Pts + maxPts + paramPts + craftPts));

    if (bestClip.medianDispPct < 1.8) {
      recommendations.push(`中位位移仅 ${bestClip.medianDispPct}%（甜区 1.8%~6.5%），建议放大发丝/飘带/衣袖变形器行程。`);
    }
    if (bestClip.activeOver5PctRatio < 0.18) {
      recommendations.push(`仅 ${Math.round(bestClip.activeOver5PctRatio * 100)}% 可见网格达到 ≥5% 画布大动态，建议让飘带、配饰与裙摆做大弧度错拍运动。`);
    }
    if (bestClip.unusedHighAreaMeshes.length > 0) {
      const names = bestClip.unusedHighAreaMeshes.slice(0, 4).map((m) => m.name).join('、');
      recommendations.push(`检测到高面积静止图层未参与表现：${names}。`);
    }
    if (bestClip.nanVertices > 0 || bestClip.flippedTriangles > 0) {
      score = Math.max(0, score - 20);
      recommendations.push(`检测到异常顶点/翻面三角形（NaN=${bestClip.nanVertices}, flip=${bestClip.flippedTriangles}），请立即排查极端关键形或网格密度。`);
    }
    if (bestClip.canvasEdgeBleedFrames > 0) {
      score = Math.max(0, score - Math.min(8, bestClip.canvasEdgeBleedFrames * 2));
      recommendations.push(
        `检测到满幅背景在运镜/倾角时露出画布边缘（${bestClip.canvasEdgeBleedFrames} 帧），建议调用 applyBackdropOverscan 放大背景 8%~15% 作为安全留边。`,
      );
    }
  } else {
    recommendations.push('当前工程无动画片段，建议创建至少一条 >10s 的循环展示动画。');
  }

  // 反散架硬惩罚与封顶：彻底杜绝脱臼/撕裂工程误评为商业级 100 分。
  if (jointDislocations.length > 0) {
    score = Math.max(0, score - Math.min(24, jointDislocations.length * 8));
    const names = jointDislocations.slice(0, 4).map((j) => `${j.name}(${j.shiftPct}%)`).join('、');
    recommendations.unshift(`检测到 ${jointDislocations.length} 个铰链关节存在平移脱臼：${names}。请锁定枢轴 dx/dy 为 0。`);
  }
  if (globalMaxSeamTearPct > 3.5) {
    score = Math.max(0, score - Math.min(35, Math.round((globalMaxSeamTearPct - 3.5) * 10)));
    const topClip = clipAudits.reduce<SeamTearIssue | null>(
      (best, c) => (!best || (c.seamTears[0]?.tearPct ?? 0) > best.tearPct ? (c.seamTears[0] ?? best) : best),
      null,
    );
    const detail = topClip ? `（最重：${topClip.meshA} <-> ${topClip.meshB} +${topClip.tearPct}%）` : '';
    recommendations.unshift(`检测到跨变形器解剖接缝撕裂 ${globalMaxSeamTearPct}%${detail}，请检查后发/裙摆/手臂父子挂载层级。`);
  }
  if (globalMaxEdgeStretch > 1.8) {
    score = Math.max(0, score - Math.min(12, Math.round((globalMaxEdgeStretch - 1.8) * 20)));
    recommendations.push(`主体网格最大边拉伸达 ${globalMaxEdgeStretch}×（建议 ≤1.80×），请收敛对应 Warp 位移。`);
  }
  if (orphanVisibleMeshes > 0) {
    score = Math.max(0, score - Math.min(10, orphanVisibleMeshes * 2));
    recommendations.push(`存在 ${orphanVisibleMeshes} 个未挂载父变形器的可见孤儿层，请通过 reparentMeshPreserveWorld 归位。`);
  }
  if (globalMaxSeamTearPct >= 4.0 || jointDislocations.length >= 2) {
    score = Math.min(score, 55);
  }

  if (directOffsetMeshes === 0) {
    recommendations.push('当前无直绑 ArtMesh 顶点关键形，建议为眼睑/瞳孔/眉弓/嘴型补充直接顶点塑形提升灵动感。');
  }
  if (blendShapeTargets === 0) {
    recommendations.push('未启用 BlendShape 加法混合形，建议为微笑眼/Wink/表情差分配置 BlendShape。');
  }
  if (hiddenMeshes > 0 && hiddenActivatedSet.size === 0) {
    recommendations.push(`存在 ${hiddenMeshes} 个隐藏差分图层尚未在任何动画中通过透明度激活，检查闭眼/表情/特效差分是否遗漏。`);
  }
  if (project.glues.length === 0) {
    recommendations.push('未使用 Glue 缝合，肩颈/手臂衔接处大角度动作可能出现裂隙。');
  }
  if (restNaNCount > 0) {
    score = 0;
    recommendations.push(`默认姿态存在 ${restNaNCount} 个 NaN 顶点！`);
  }

  // 汇总 Procrustes 去刚体内部曲率指标与刚体木板层预警。
  const allNonRigid: number[] = [];
  const flexNonRigid: number[] = [];
  const rigidCardboardMeshes: RigidCardboardIssue[] = [];
  for (const [mid, nr] of globalPeakNonRigid) {
    allNonRigid.push(nr);
    const m = meshById.get(mid);
    if (!m || !isFlexibleMaterialMeshName(m.name)) continue;
    flexNonRigid.push(nr);
    const dispPct = ((globalPeakDisp.get(mid) ?? 0) / canvasSpan) * 100;
    if (dispPct >= 2.0 && nr < 0.35) {
      rigidCardboardMeshes.push({
        meshId: m.id,
        name: m.name,
        maxDispPct: round2(dispPct),
        nonRigidPct: round2(nr),
      });
    }
  }
  rigidCardboardMeshes.sort((a, b) => b.maxDispPct - a.maxDispPct);
  const nonRigidCurvaturePct = allNonRigid.length
    ? round2(allNonRigid.reduce((s, v) => s + v, 0) / allNonRigid.length)
    : 0;
  const flexibleNonRigidPct = flexNonRigid.length
    ? round2(flexNonRigid.reduce((s, v) => s + v, 0) / flexNonRigid.length)
    : 0;
  if (rigidCardboardMeshes.length >= 3) {
    score = Math.max(0, score - Math.min(10, rigidCardboardMeshes.length));
    const sample = rigidCardboardMeshes.slice(0, 4).map((x) => `${x.name}(${x.nonRigidPct}%)`).join('、');
    recommendations.push(
      `检测到 ${rigidCardboardMeshes.length} 个柔性层主要为刚体木板平移/旋转（${sample}），建议改用 apply_sway / bend_spine / deform_path_bend 增加束内曲率变化。`,
    );
  }

  const geometrySafety = Math.max(
    0,
    Math.min(
      100,
      100 -
        (restNaNCount > 0 ? 100 : 0) -
        clipAudits.reduce((acc, c) => acc + (c.nanVertices > 0 || c.flippedTriangles > 0 ? 25 : 0), 0) -
        Math.max(0, Math.round((globalMaxEdgeStretch - 1.8) * 30)) -
        Math.min(20, totalEdgeBleedCount * 4),
    ),
  );
  const anatomyIntegrity = Math.max(
    0,
    Math.min(
      100,
      100 -
        Math.min(40, jointDislocations.length * 14) -
        Math.min(50, Math.max(0, Math.round((globalMaxSeamTearPct - 3.5) * 12))) -
        Math.min(20, orphanVisibleMeshes * 4),
    ),
  );
  const sortedFlexNr = [...flexNonRigid].sort((a, b) => a - b);
  const topQuartileFlexNr =
    sortedFlexNr.length > 0
      ? round2(sortedFlexNr[Math.min(sortedFlexNr.length - 1, Math.floor(sortedFlexNr.length * 0.75))]!)
      : 0;
  // 按均值（60 分）+ 头部 25% 柔性层（40 分）计分，并按柔性层占比扣除刚体木板惩罚，避免小副层一票清零。
  const avgPts = Math.min(60, (flexibleNonRigidPct / 1.5) * 60);
  const peakPts = Math.min(40, (topQuartileFlexNr / 2.2) * 40);
  const rigidRatio = flexNonRigid.length > 0 ? rigidCardboardMeshes.length / flexNonRigid.length : 0;
  const rigidPenalty = Math.min(35, Math.round(rigidRatio * 70));
  const materialCurvature =
    flexNonRigid.length === 0 ? 0 : Math.max(0, Math.min(100, Math.round(avgPts + peakPts - rigidPenalty)));
  const materialCurvatureDetail: MaterialCurvatureDetail = {
    applicable: flexNonRigid.length > 0,
    flexibleCount: flexNonRigid.length,
    avgNonRigidPct: flexibleNonRigidPct,
    topQuartileNonRigidPct: topQuartileFlexNr,
    rigidCardboardCount: rigidCardboardMeshes.length,
  };
  const motionDynamics = bestClip
    ? Math.max(
        0,
        Math.min(
          100,
          Math.round(
            Math.min(40, (bestClip.medianDispPct / 3.5) * 40) +
              Math.min(35, (bestClip.activeOver5PctRatio / 0.35) * 35) +
              Math.min(25, (bestClip.avgParamRangePct / 65) * 25),
          ),
        ),
      )
    : 0;

  return {
    score,
    grade: gradeFromScore(score),
    subScores: { geometrySafety, anatomyIntegrity, materialCurvature, motionDynamics },
    materialCurvatureDetail,
    totalMeshes: project.meshes.length,
    visibleMeshes,
    hiddenMeshes,
    hiddenActivatedCount: hiddenActivatedSet.size,
    deformers: project.deformers.length,
    directOffsetMeshes,
    blendShapeTargets,
    glues: project.glues.length,
    physicsGroups: project.physics.groups.length,
    restNaNCount,
    fullBleedBackdropMeshes: fullBleedIds.size,
    canvasEdgeBleedCount: totalEdgeBleedCount,
    jointDislocations,
    maxSeamTearPct: round2(globalMaxSeamTearPct),
    maxEdgeStretch: round2(globalMaxEdgeStretch),
    orphanVisibleMeshes,
    nonRigidCurvaturePct,
    flexibleNonRigidPct,
    rigidCardboardCount: rigidCardboardMeshes.length,
    rigidCardboardMeshes: rigidCardboardMeshes.slice(0, 8),
    clips: clipAudits,
    recommendations,
  };
}
