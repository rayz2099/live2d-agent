/**
 * Cubism 3/4/5 Sidecar JSON 生成器（纯 TypeScript，不依赖 JVM）。
 *
 * 覆盖：model3.json、cdi3.json、physics3.json、motion3.json、exp3.json、pose3.json、userdata3.json。
 * - 彻底修复历史双重后缀 bug：若 `clip.file` 已带 `.motion3.json`（不区分大小写）先剥离再拼装。
 * - 输出经 `normalizeCubismJson` 处理，将字符串外的科学计数法数字展开为十进制字面量以兼容 Cubism Framework。
 */

import type {
  Clip,
  CurveSegment,
  ExpressionDef,
  Live2dProject,
  ParameterNode,
  Physics,
  PhysicsGroup,
  PhysicsSource,
  PoseDef,
} from '../../core/model';
import { isClipBezierRestricted } from '../../core/motion';
import { utf8ByteLength } from './binary';
import type { Moc3ExportLoss, Moc3WrittenIds } from './types';

const MOTION3_EXT_RE = /(?:\.motion3\.json)+$/i;
const EXP_OR_POSE_SCIENTIFIC_RE = /"(?:[^"\\]|\\.)*"|((?<![A-Za-z0-9_])-?(?:\d+\.\d*|\d*\.\d+|\d+)[eE][+-]?\d+)/g;

/** 展开十进制科学计数法字符串为纯小数形式，避开 Cubism Framework JSON 解析器的语法限制。 */
function expandExponentToPlain(token: string): string {
  const match = /^(-?)(\d+)(?:\.(\d*))?[eE]([+-]?\d+)$/.exec(token);
  if (!match) return token;
  const sign = match[1]!;
  const intPart = match[2]!;
  const fracPart = match[3] ?? '';
  const exp = Number.parseInt(match[4]!, 10);
  const digits = intPart + fracPart;
  const pointPos = intPart.length + exp;
  if (pointPos <= 0) {
    return `${sign}0.${'0'.repeat(-pointPos)}${digits}`;
  }
  if (pointPos >= digits.length) {
    return `${sign}${digits}${'0'.repeat(pointPos - digits.length)}`;
  }
  return `${sign}${digits.slice(0, pointPos)}.${digits.slice(pointPos)}`;
}

/** 按 Cubism 规范格式化 JSON（制表符缩进，字符串外无科学计数法）。 */
export function normalizeCubismJson(value: unknown): string {
  const raw = JSON.stringify(value, null, '\t');
  return raw.replace(EXP_OR_POSE_SCIENTIFIC_RE, (full, numToken: string | undefined) =>
    numToken !== undefined ? expandExponentToPlain(numToken) : full,
  );
}

/** 计算安全的 motion3 文件名，杜绝 `.motion3.json.motion3.json` 或重复 baseName 前缀。 */
export function resolveMotionFileName(baseName: string, clipFile: string): string {
  const trimmed = clipFile.trim();
  const stem = trimmed.replace(MOTION3_EXT_RE, '');
  const prefix = `${baseName}.`;
  const cleanStem = stem.startsWith(prefix) ? stem.slice(prefix.length) : stem;
  return `${baseName}.${cleanStem || 'motion'}.motion3.json`;
}

function f32(value: number): number {
  const r = Math.fround(value);
  return Object.is(r, -0) ? 0 : r;
}

function physicsType(source: PhysicsSource): 'X' | 'Y' | 'Angle' {
  switch (source) {
    case 'X':
      return 'X';
    case 'Y':
      return 'Y';
    case 'ANGLE':
      return 'Angle';
  }
}

export function buildCdi3Json(project: Live2dProject, writtenIds: Moc3WrittenIds): Record<string, unknown> {
  const groupIdByParam = new Map<string, string>();
  const parameterGroups: { Id: string; GroupId: string; Name: string }[] = [];
  const walk = (nodes: readonly ParameterNode[], parentGroupId: string) => {
    for (const node of nodes) {
      if (node.kind === 'param') {
        groupIdByParam.set(node.id, parentGroupId);
      } else {
        parameterGroups.push({ Id: node.id, GroupId: parentGroupId, Name: node.name });
        walk(node.children, node.id);
      }
    }
  };
  walk(project.parameterTree, '');

  const cdi: Record<string, unknown> = {
    Version: 3,
    Parameters: project.parameters.map((p) => ({
      Id: writtenIds.parameters.get(p.id) ?? p.id,
      GroupId: groupIdByParam.get(p.id) ?? '',
      Name: p.name,
    })),
    ParameterGroups: parameterGroups,
    Parts: project.parts
      .filter((p) => writtenIds.parts.has(p.id))
      .map((p) => ({ Id: writtenIds.parts.get(p.id)!, Name: p.name })),
  };
  if (project.parameterLinks.length > 0) {
    cdi.CombinedParameters = project.parameterLinks.map((link) => [
      writtenIds.parameters.get(link.horizontal) ?? link.horizontal,
      writtenIds.parameters.get(link.vertical) ?? link.vertical,
    ]);
  }
  const drawables = project.meshes
    .filter((m) => writtenIds.drawables.has(m.id))
    .map((m) => ({ Id: writtenIds.drawables.get(m.id)!, Name: m.name }));
  if (drawables.length > 0) cdi.Drawables = drawables;
  return cdi;
}

export function buildUserData3Json(
  project: Live2dProject,
  writtenIds: Moc3WrittenIds,
): Record<string, unknown> | null {
  const userData = project.meshes
    .filter((m) => m.userData.length > 0 && writtenIds.drawables.has(m.id))
    .map((m) => ({
      Target: 'ArtMesh',
      Id: writtenIds.drawables.get(m.id)!,
      Value: m.userData,
    }));
  if (userData.length === 0) return null;
  let totalSize = 0;
  for (const entry of userData) totalSize += utf8ByteLength(entry.Value);
  return {
    Version: 3,
    Meta: { UserDataCount: userData.length, TotalUserDataSize: totalSize },
    UserData: userData,
  };
}

function buildPhysicsSetting(group: PhysicsGroup, paramIds: ReadonlyMap<string, string>): Record<string, unknown> {
  const ys: number[] = [0];
  for (const seg of group.segments) ys.push(ys[ys.length - 1]! + seg.length);
  const vertices = [null, ...group.segments].map((seg, i) => ({
    Position: { X: 0, Y: f32(ys[i]!) },
    Mobility: seg ? f32(seg.mobility) : 1,
    Delay: seg ? f32(seg.delay) : 1,
    Acceleration: seg ? f32(seg.acceleration) : 1,
    Radius: seg ? f32(seg.length) : 0,
  }));
  const n = group.normalization;
  return {
    Id: group.id,
    Input: group.inputs.map((inp) => ({
      Source: { Target: 'Parameter', Id: paramIds.get(inp.parameter) ?? inp.parameter },
      Weight: f32(inp.weight),
      Type: physicsType(inp.source),
      Reflect: inp.reflect,
    })),
    Output: group.outputs.map((out) => ({
      Destination: { Target: 'Parameter', Id: paramIds.get(out.parameter) ?? out.parameter },
      VertexIndex: out.vertex,
      Scale: f32(out.scale),
      Weight: f32(out.weight),
      Type: physicsType(out.source),
      Reflect: out.reflect,
    })),
    Vertices: vertices,
    Normalization: {
      Position: { Minimum: f32(n.positionMin), Default: f32(n.positionDefault), Maximum: f32(n.positionMax) },
      Angle: { Minimum: f32(n.angleMin), Default: f32(n.angleDefault), Maximum: f32(n.angleMax) },
    },
  };
}

export function buildPhysics3Json(physics: Physics, writtenIds: Moc3WrittenIds): Record<string, unknown> | null {
  if (physics.groups.length === 0) return null;
  const meta: Record<string, unknown> = {
    PhysicsSettingCount: physics.groups.length,
    TotalInputCount: physics.groups.reduce((s, g) => s + g.inputs.length, 0),
    TotalOutputCount: physics.groups.reduce((s, g) => s + g.outputs.length, 0),
    VertexCount: physics.groups.reduce((s, g) => s + g.segments.length + 1, 0),
  };
  if (physics.fps !== null && physics.fps > 0) meta.Fps = Math.trunc(physics.fps);
  meta.EffectiveForces = { Gravity: { X: 0, Y: -1 }, Wind: { X: 0, Y: 0 } };
  meta.PhysicsDictionary = physics.groups.map((g) => ({ Id: g.id, Name: g.name }));
  return {
    Version: 3,
    Meta: meta,
    PhysicsSettings: physics.groups.map((g) => buildPhysicsSetting(g, writtenIds.parameters)),
  };
}

function encodeSegments(startTime: number, startValue: number, segments: readonly CurveSegment[]): number[] {
  const out: number[] = [f32(startTime), f32(startValue)];
  for (const seg of segments) {
    if (seg.kind === 'linear') {
      out.push(0, f32(seg.time), f32(seg.value));
    } else if (seg.kind === 'bezier') {
      out.push(1, f32(seg.c1Time), f32(seg.c1Value), f32(seg.c2Time), f32(seg.c2Value), f32(seg.time), f32(seg.value));
    } else if (seg.kind === 'stepped') {
      out.push(2, f32(seg.time), f32(seg.value));
    } else {
      out.push(3, f32(seg.time), f32(seg.value));
    }
  }
  return out;
}

export function buildMotion3Json(
  clip: Clip,
  writtenIds: Moc3WrittenIds,
  availableParamIds: ReadonlySet<string>,
): Record<string, unknown> | null {
  const curves: Record<string, unknown>[] = [];
  let totalSegments = 0;
  let totalPoints = 0;

  const pushCurve = (
    target: string,
    id: string,
    startTime: number,
    startValue: number,
    segments: readonly CurveSegment[],
    fadeIn: number | null,
    fadeOut: number | null,
  ) => {
    totalSegments += segments.length;
    totalPoints += 1 + segments.reduce((s, seg) => s + (seg.kind === 'bezier' ? 3 : 1), 0);
    const entry: Record<string, unknown> = { Target: target, Id: id };
    if (fadeIn !== null) entry.FadeInTime = f32(fadeIn);
    if (fadeOut !== null) entry.FadeOutTime = f32(fadeOut);
    entry.Segments = encodeSegments(startTime, startValue, segments);
    curves.push(entry);
  };

  for (const c of clip.curves) {
    if (!availableParamIds.has(c.parameter)) continue;
    const id = writtenIds.parameters.get(c.parameter) ?? c.parameter;
    pushCurve('Parameter', id, c.startTime, c.startValue, c.segments, c.fadeIn, c.fadeOut);
  }
  for (const tc of clip.targetCurves) {
    if (tc.target.kind === 'partOpacity') {
      const mapped = writtenIds.parts.get(tc.target.part);
      if (mapped === undefined) continue;
      pushCurve('PartOpacity', mapped, tc.startTime, tc.startValue, tc.segments, tc.fadeIn, tc.fadeOut);
    } else if (tc.target.kind === 'modelOpacity') {
      pushCurve('Model', 'Opacity', tc.startTime, tc.startValue, tc.segments, tc.fadeIn, tc.fadeOut);
    } else if (tc.target.kind === 'eyeBlink') {
      pushCurve('Model', 'EyeBlink', tc.startTime, tc.startValue, tc.segments, tc.fadeIn, tc.fadeOut);
    } else {
      pushCurve('Model', 'LipSync', tc.startTime, tc.startValue, tc.segments, tc.fadeIn, tc.fadeOut);
    }
  }
  if (curves.length === 0) return null;

  const events = clip.events.slice().sort((a, b) => a.time - b.time);
  const meta: Record<string, unknown> = {
    Duration: f32(clip.duration),
    Fps: f32(clip.fps),
  };
  if (clip.fadeIn !== null) meta.FadeInTime = f32(clip.fadeIn);
  if (clip.fadeOut !== null) meta.FadeOutTime = f32(clip.fadeOut);
  meta.Loop = clip.loop;
  meta.AreBeziersRestricted = isClipBezierRestricted(clip);
  meta.CurveCount = curves.length;
  meta.TotalSegmentCount = totalSegments;
  meta.TotalPointCount = totalPoints;
  meta.UserDataCount = events.length;
  meta.TotalUserDataSize = events.reduce((s, e) => s + utf8ByteLength(e.value), 0);

  const out: Record<string, unknown> = { Version: 3, Meta: meta, Curves: curves };
  if (events.length > 0) {
    out.UserData = events.map((e) => ({ Time: f32(e.time), Value: e.value }));
  }
  return out;
}

export function buildExp3Json(
  expr: ExpressionDef,
  writtenIds: Moc3WrittenIds,
  availableParamIds: ReadonlySet<string>,
): Record<string, unknown> {
  const params = expr.parameters
    .filter((p) => availableParamIds.has(p.parameter))
    .map((p) => ({
      Id: writtenIds.parameters.get(p.parameter) ?? p.parameter,
      Value: f32(p.value),
      Blend: p.blend === 'ADD' ? 'Add' : p.blend === 'MULTIPLY' ? 'Multiply' : 'Overwrite',
    }));
  return {
    Type: 'Live2D Expression',
    FadeInTime: f32(expr.fadeIn),
    FadeOutTime: f32(expr.fadeOut),
    Parameters: params,
  };
}

export function buildPose3Json(pose: PoseDef, writtenIds: Moc3WrittenIds): Record<string, unknown> | null {
  const groups = pose.groups
    .map((group) =>
      group
        .filter((entry) => writtenIds.parts.has(entry.part))
        .map((entry) => ({
          Id: writtenIds.parts.get(entry.part)!,
          Link: entry.links
            .map((id) => writtenIds.parts.get(id))
            .filter((id): id is string => id !== undefined),
        })),
    )
    .filter((g) => g.length > 0);
  if (groups.length === 0) return null;
  return { Type: 'Live2D Pose', FadeInTime: f32(pose.fadeIn), Groups: groups };
}

export interface Model3SidecarRefs {
  mocFileName: string;
  textureFiles: string[];
  poseFileName: string | null;
  physicsFileName: string | null;
  userDataFileName: string | null;
  displayInfoFileName: string | null;
  expressions: { name: string; file: string }[];
  motions: { group: string; file: string }[];
}

export function buildModel3Json(
  project: Live2dProject,
  writtenIds: Moc3WrittenIds,
  refs: Model3SidecarRefs,
  losses: Moc3ExportLoss[],
): Record<string, unknown> {
  const fileRefs: Record<string, unknown> = {
    Moc: refs.mocFileName,
    Textures: refs.textureFiles,
  };
  if (refs.poseFileName) fileRefs.Pose = refs.poseFileName;
  if (refs.physicsFileName) fileRefs.Physics = refs.physicsFileName;
  if (refs.userDataFileName) fileRefs.UserData = refs.userDataFileName;
  if (refs.displayInfoFileName) fileRefs.DisplayInfo = refs.displayInfoFileName;
  if (refs.expressions.length > 0) {
    fileRefs.Expressions = refs.expressions.map((e) => ({ Name: e.name, File: e.file }));
  }
  if (refs.motions.length > 0) {
    const grouped: Record<string, { File: string }[]> = {};
    for (const m of refs.motions) {
      let bucket = grouped[m.group];
      if (!bucket) {
        bucket = [];
        grouped[m.group] = bucket;
      }
      bucket.push({ File: m.file });
    }
    fileRefs.Motions = grouped;
  }

  const availableParams = new Set(project.parameters.map((p) => p.id));
  const groups = project.parameterRoles
    .filter((r) => r.role === 'EyeBlink' || r.role === 'LipSync')
    .map((r) => ({
      Target: 'Parameter',
      Name: r.role,
      Ids: r.parameters
        .filter((id) => availableParams.has(id))
        .map((id) => writtenIds.parameters.get(id) ?? id),
    }))
    .filter((g) => g.Ids.length > 0);

  const hitAreas: { Name: string; Id: string }[] = [];
  for (const area of project.hitAreas) {
    for (const meshId of area.meshes) {
      const written = writtenIds.drawables.get(meshId);
      if (written === undefined) {
        losses.push({
          category: 'hitArea',
          entityId: area.id,
          handling: 'dropped',
          message: `HitArea "${area.name}" 引用的网格 ${meshId} 未写入 moc3`,
        });
        continue;
      }
      hitAreas.push({ Name: area.name, Id: written });
    }
  }

  const out: Record<string, unknown> = { Version: 3, FileReferences: fileRefs };
  if (groups.length > 0) out.Groups = groups;
  if (hitAreas.length > 0) out.HitAreas = hitAreas;
  return out;
}
