/**
 * 纯 TypeScript Cubism 5.3 / 5.0 工程往返一致性验证引擎（服务端专用）。
 *
 * 在零磁盘 IO 下把 Live2dProject 内存编译为 `.cmo3` / `.moc3`(+sidecars) / `.can3`，
 * 立即重新解码并执行多姿态 evaluateProject 几何、透明度、绘制序与二进制字段漂移核对，
 * 显式汇总所有编解码 losses 与缺失引用，杜绝“导出成功但视觉错位/丢数据”。
 */

import { evaluateProject } from '../core/eval';
import type { Live2dProject } from '../core/model';
import { isCaff, readCaff, writeCaff } from './caff/caff';
import { collectCan3Losses, writeCan3, type Can3LossEntry } from './can3/can3-writer';
import { parseCmo3Archive } from './cmo3/cmo3-reader';
import { buildCmo3Archive } from './cmo3/cmo3-writer';
import type { Cmo3Loss, Cmo3PageInput } from './cmo3/types';
import { decodeMoc3 } from './moc3/decoder';
import { exportMoc3Bundle } from './moc3/index';
import { MocVersion, type Moc3AtlasPage, type Moc3ExportLoss, type MocDocument } from './moc3/types';

export const ROUNDTRIP_FORMATS = ['cmo3', 'moc3', 'can3'] as const;
export type RoundtripFormat = (typeof ROUNDTRIP_FORMATS)[number];

export interface RoundtripVerifyOptions {
  formats?: readonly RoundtripFormat[];
  runtime?: 'Cubism53' | 'Cubism50';
  baseName?: string;
  poses?: ReadonlyArray<Record<string, number>>;
  vertexTolPx?: number;
  opacityTol?: number;
  drawOrderTol?: number;
}

export interface EntityCountDiff {
  original: number;
  roundtripped: number;
  missingIds: string[];
  extraIds: string[];
}

export interface RoundtripWorstMesh {
  meshId: string;
  name: string;
  maxVertexDriftPx: number;
  maxOpacityDrift: number;
  maxDrawOrderDrift: number;
}

export interface Cmo3RoundtripReport {
  ok: boolean;
  bytes: number;
  fileFormatVersion: string | null;
  caffValid: boolean;
  poseCount: number;
  entityDiffs: {
    parameters: EntityCountDiff;
    parts: EntityCountDiff;
    deformers: EntityCountDiff;
    meshes: EntityCountDiff;
    glues: EntityCountDiff;
    physicsGroups: EntityCountDiff;
    hitAreas: EntityCountDiff;
    expressions: EntityCountDiff;
    poseConfigured: { original: boolean; roundtripped: boolean };
  };
  maxVertexDriftPx: number;
  meanVertexDriftPx: number;
  maxOpacityDrift: number;
  maxDrawOrderDrift: number;
  missingEvaluatedMeshes: string[];
  topologyMismatches: string[];
  renderOrderMismatchCount: number;
  renderOrderMismatches: string[];
  flippedAfterRoundtrip: number;
  worstMeshes: RoundtripWorstMesh[];
  writeLosses: Cmo3Loss[];
  readLosses: Cmo3Loss[];
  error?: string;
  /** 仅供服务端编排器构造视觉差分三联图使用，不直接 JSON 序列化到报告正文。 */
  reimportedProject?: Live2dProject;
}

export interface Moc3RoundtripReport {
  ok: boolean;
  bytes: number;
  mocVersion: number;
  aligned64: boolean;
  magicValid: boolean;
  counts: {
    parameters: { lowered: number; decoded: number };
    parts: { lowered: number; decoded: number };
    deformers: { lowered: number; decoded: number };
    artMeshes: { lowered: number; decoded: number };
    glues: { lowered: number; decoded: number };
    blendShapes: { lowered: number; decoded: number };
    offscreens: { lowered: number; decoded: number };
  };
  canvasDriftMax: number;
  idMismatches: string[];
  topologyMismatches: string[];
  maxFloatDrift: number;
  sidecars: Array<{ name: string; bytes: number; jsonValid: boolean; error?: string }>;
  missingFileRefs: string[];
  losses: Moc3ExportLoss[];
  error?: string;
}

export interface Can3RoundtripReport {
  ok: boolean;
  skipped: boolean;
  reason?: string;
  bytes: number;
  caffValid: boolean;
  clipCount: number;
  losses: Can3LossEntry[];
  error?: string;
}

export interface RoundtripVerifyResult {
  passed: boolean;
  runtime: 'Cubism53' | 'Cubism50';
  formats: RoundtripFormat[];
  tolerances: { vertexTolPx: number; opacityTol: number; drawOrderTol: number };
  summary: {
    totalLosses: number;
    failureReasons: string[];
  };
  cmo3?: Cmo3RoundtripReport;
  moc3?: Moc3RoundtripReport;
  can3?: Can3RoundtripReport;
}

// 最小 1×1 透明 PNG，用于零磁盘 IO 的内存占位图集页。
const TINY_PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
  0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49,
  0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

function round4(v: number): number {
  return Math.round(v * 10000) / 10000;
}

function diffIds(orig: readonly string[], rt: readonly string[]): EntityCountDiff {
  const oSet = new Set(orig);
  const rSet = new Set(rt);
  return {
    original: orig.length,
    roundtripped: rt.length,
    missingIds: orig.filter((id) => !rSet.has(id)),
    extraIds: rt.filter((id) => !oSet.has(id)),
  };
}

function countFlipped(pos: readonly number[], indices: readonly number[], restPos: readonly number[]): number {
  let flips = 0;
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const a = indices[i]!;
    const b = indices[i + 1]!;
    const c = indices[i + 2]!;
    const ra =
      (restPos[b * 2]! - restPos[a * 2]!) * (restPos[c * 2 + 1]! - restPos[a * 2 + 1]!) -
      (restPos[b * 2 + 1]! - restPos[a * 2 + 1]!) * (restPos[c * 2]! - restPos[a * 2]!);
    const ca =
      (pos[b * 2]! - pos[a * 2]!) * (pos[c * 2 + 1]! - pos[a * 2 + 1]!) -
      (pos[b * 2 + 1]! - pos[a * 2 + 1]!) * (pos[c * 2]! - pos[a * 2]!);
    if (Math.abs(ra) > 1e-3 && ra * ca < 0) flips++;
  }
  return flips;
}

function buildDefaultPoses(project: Live2dProject): Record<string, number>[] {
  const poses: Record<string, number>[] = [{ ...project.restPose }];
  const varying = project.parameters.filter((p) => Math.abs(p.max - p.min) > 1e-4).slice(0, 4);
  for (const p of varying) {
    poses.push({ ...project.restPose, [p.id]: p.min });
    poses.push({ ...project.restPose, [p.id]: p.max });
  }
  return poses;
}

function assertNonNegFinite(v: number | undefined, fallback: number, label: string): number {
  if (v === undefined) return fallback;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
    throw new Error(`roundtrip.${label} 必须是 >= 0 的有限数字`);
  }
  return v;
}

function buildDummyPages(project: Live2dProject, baseName: string): {
  cmo3Pages: Cmo3PageInput[];
  moc3Pages: Moc3AtlasPage[];
} {
  const srcPages = project.textures.pages.length > 0
    ? project.textures.pages
    : [{ width: Math.max(1, Math.round(project.canvas.width)), height: Math.max(1, Math.round(project.canvas.height)) }];
  const cmo3Pages: Cmo3PageInput[] = srcPages.map((p) => ({
    width: Math.max(1, Math.round(p.width)),
    height: Math.max(1, Math.round(p.height)),
    png: TINY_PNG,
  }));
  const moc3Pages: Moc3AtlasPage[] = srcPages.map((_, idx) => ({
    fileName: `${baseName}.4096/texture_${String(idx).padStart(2, '0')}.png`,
    bytes: TINY_PNG,
  }));
  return { cmo3Pages, moc3Pages };
}

function compareMocDocs(lowered: MocDocument, decoded: MocDocument): {
  canvasDriftMax: number;
  idMismatches: string[];
  topologyMismatches: string[];
  maxFloatDrift: number;
} {
  let canvasDriftMax = 0;
  if (lowered.canvas && decoded.canvas) {
    canvasDriftMax = Math.max(
      Math.abs(lowered.canvas.width - decoded.canvas.width),
      Math.abs(lowered.canvas.height - decoded.canvas.height),
      Math.abs(lowered.canvas.originX - decoded.canvas.originX),
      Math.abs(lowered.canvas.originY - decoded.canvas.originY),
      Math.abs(lowered.canvas.pixelsPerUnit - decoded.canvas.pixelsPerUnit),
    );
  } else if (Boolean(lowered.canvas) !== Boolean(decoded.canvas)) {
    canvasDriftMax = Infinity;
  }

  const idMismatches: string[] = [];
  const checkIds = (label: string, a: readonly { id: string }[], b: readonly { id: string }[]) => {
    const n = Math.max(a.length, b.length);
    for (let i = 0; i < n; i++) {
      if (a[i]?.id !== b[i]?.id) {
        idMismatches.push(`${label}[${i}]: "${a[i]?.id ?? '<none>'}" vs "${b[i]?.id ?? '<none>'}"`);
        if (idMismatches.length >= 16) return;
      }
    }
  };
  checkIds('parameters', lowered.parameters, decoded.parameters);
  checkIds('parts', lowered.parts, decoded.parts);
  checkIds('deformers', lowered.deformers, decoded.deformers);
  checkIds('artMeshes', lowered.artMeshes, decoded.artMeshes);

  const topologyMismatches: string[] = [];
  let maxFloatDrift = 0;
  const nMeshes = Math.min(lowered.artMeshes.length, decoded.artMeshes.length);
  for (let i = 0; i < nMeshes; i++) {
    const lm = lowered.artMeshes[i]!;
    const dm = decoded.artMeshes[i]!;
    if (lm.triangleIndices.length !== dm.triangleIndices.length || lm.vertexUvs.length !== dm.vertexUvs.length) {
      topologyMismatches.push(`${lm.id}: idx ${lm.triangleIndices.length}/${dm.triangleIndices.length}, uv ${lm.vertexUvs.length}/${dm.vertexUvs.length}`);
      continue;
    }
    for (let k = 0; k < lm.triangleIndices.length; k++) {
      if (lm.triangleIndices[k] !== dm.triangleIndices[k]) {
        topologyMismatches.push(`${lm.id}: triangleIndex[${k}] ${lm.triangleIndices[k]} vs ${dm.triangleIndices[k]}`);
        break;
      }
    }
    if (lm.keyforms.length !== dm.keyforms.length) {
      topologyMismatches.push(`${lm.id}: keyforms ${lm.keyforms.length}/${dm.keyforms.length}`);
      continue;
    }
    for (let k = 0; k < lm.vertexUvs.length; k++) {
      const d = Math.abs(lm.vertexUvs[k]! - dm.vertexUvs[k]!);
      if (d > maxFloatDrift) maxFloatDrift = d;
    }
    for (let ki = 0; ki < lm.keyforms.length; ki++) {
      const lkf = lm.keyforms[ki]!;
      const dkf = dm.keyforms[ki]!;
      if (lkf.vertexPositions.length !== dkf.vertexPositions.length) {
        topologyMismatches.push(`${lm.id}: keyform[${ki}] verts ${lkf.vertexPositions.length}/${dkf.vertexPositions.length}`);
        break;
      }
      for (let v = 0; v < lkf.vertexPositions.length; v++) {
        const d = Math.abs(lkf.vertexPositions[v]! - dkf.vertexPositions[v]!);
        if (d > maxFloatDrift) maxFloatDrift = d;
      }
      const dOp = Math.abs(lkf.opacity - dkf.opacity);
      const dDo = Math.abs(lkf.drawOrder - dkf.drawOrder);
      if (dOp > maxFloatDrift) maxFloatDrift = dOp;
      if (dDo > maxFloatDrift) maxFloatDrift = dDo;
    }
  }
  const pushTopo = (msg: string) => {
    if (topologyMismatches.length < 32) topologyMismatches.push(msg);
  };
  if (lowered.renderOrderGroups.length !== decoded.renderOrderGroups.length) {
    pushTopo(`renderOrderGroups count ${lowered.renderOrderGroups.length}/${decoded.renderOrderGroups.length}`);
  } else {
    for (let gi = 0; gi < lowered.renderOrderGroups.length; gi++) {
      const lg = lowered.renderOrderGroups[gi]!.children;
      const dg = decoded.renderOrderGroups[gi]!.children;
      if (lg.length !== dg.length) {
        pushTopo(`renderOrderGroups[${gi}] len ${lg.length}/${dg.length}`);
        continue;
      }
      for (let ci = 0; ci < lg.length; ci++) {
        const a = lg[ci]!;
        const b = dg[ci]!;
        if (a.kind !== b.kind || a.index !== b.index || a.groupIndex !== b.groupIndex) {
          pushTopo(`renderOrderGroups[${gi}][${ci}]: ${a.kind}/${a.index}/${a.groupIndex} vs ${b.kind}/${b.index}/${b.groupIndex}`);
          break;
        }
      }
    }
  }
  return { canvasDriftMax: round4(canvasDriftMax), idMismatches, topologyMismatches, maxFloatDrift: round4(maxFloatDrift) };
}

function verifyCmo3(
  project: Live2dProject,
  cmo3Pages: Cmo3PageInput[],
  baseName: string,
  poses: readonly Record<string, number>[],
  tols: { vertexTolPx: number; opacityTol: number; drawOrderTol: number },
): { report: Cmo3RoundtripReport; partGuids: Record<string, string> } {
  const writeRes = buildCmo3Archive(project, cmo3Pages, { modelName: baseName });
  const caffBytes = writeCaff(writeRes.archive);
  const caffValid = isCaff(caffBytes);
  if (!caffValid) throw new Error('.cmo3 CAFF 魔数校验失败');
  const readArchive = readCaff(caffBytes);
  const readRes = parseCmo3Archive(readArchive);
  const rt = readRes.project;

  const entityDiffs = {
    parameters: diffIds(project.parameters.map((p) => p.id), rt.parameters.map((p) => p.id)),
    parts: diffIds(project.parts.map((p) => p.id), rt.parts.map((p) => p.id)),
    deformers: diffIds(project.deformers.map((d) => d.id), rt.deformers.map((d) => d.id)),
    meshes: diffIds(project.meshes.map((m) => m.id), rt.meshes.map((m) => m.id)),
    glues: diffIds(project.glues.map((g) => g.id ?? ''), rt.glues.map((g) => g.id ?? '')),
    physicsGroups: diffIds(project.physics.groups.map((g) => g.id), rt.physics.groups.map((g) => g.id)),
    hitAreas: diffIds(project.hitAreas.map((h) => h.id), rt.hitAreas.map((h) => h.id)),
    expressions: diffIds(project.advanced.expressions.map((e) => e.id), rt.advanced.expressions.map((e) => e.id)),
    poseConfigured: { original: project.advanced.pose !== null, roundtripped: rt.advanced.pose !== null },
  };

  const meshStats = new Map<string, { name: string; maxV: number; maxOp: number; maxDo: number }>();
  const missingEvalSet = new Set<string>();
  const topologyMismatchSet = new Set<string>();
  const renderOrderMismatches: string[] = [];
  let renderOrderMismatchCount = 0;
  const pushRenderMismatch = (msg: string) => {
    renderOrderMismatchCount++;
    if (renderOrderMismatches.length < 16) renderOrderMismatches.push(msg);
  };
  const fmtCmd = (cmd: { kind: 'mesh'; meshId: string } | { kind: 'openGroup' | 'closeGroup'; partId: string }) =>
    cmd.kind === 'mesh' ? `mesh:${cmd.meshId}` : `${cmd.kind}:${cmd.partId}`;
  const rtRest = evaluateProject(rt, rt.restPose, { bypassCache: true });
  let maxV = 0;
  let sumV = 0;
  let countV = 0;
  let maxOp = 0;
  let maxDo = 0;
  let flippedAfter = 0;

  for (let pi = 0; pi < poses.length; pi++) {
    const pose = poses[pi]!;
    const oScene = evaluateProject(project, pose, { bypassCache: true });
    const rScene = evaluateProject(rt, pose, { bypassCache: true });

    const oOrd = oScene.orderedMeshes;
    const rOrd = rScene.orderedMeshes;
    let meshOrderDiffInPose = false;
    if (oOrd.length !== rOrd.length) {
      meshOrderDiffInPose = true;
      pushRenderMismatch(`pose#${pi} orderedMeshes len ${oOrd.length} vs ${rOrd.length}`);
    } else {
      for (let i = 0; i < oOrd.length; i++) {
        if (oOrd[i]!.id !== rOrd[i]!.id) {
          meshOrderDiffInPose = true;
          pushRenderMismatch(`pose#${pi}[${i}]: ${oOrd[i]!.id} vs ${rOrd[i]!.id}`);
        }
      }
    }
    const oCmds = meshOrderDiffInPose
      ? oScene.renderCommands.filter((c) => c.kind !== 'mesh')
      : oScene.renderCommands;
    const rCmds = meshOrderDiffInPose
      ? rScene.renderCommands.filter((c) => c.kind !== 'mesh')
      : rScene.renderCommands;
    if (oCmds.length !== rCmds.length) {
      pushRenderMismatch(`pose#${pi} cmd len ${oCmds.length} vs ${rCmds.length}`);
    } else {
      for (let i = 0; i < oCmds.length; i++) {
        const oc = fmtCmd(oCmds[i]!);
        const rc = fmtCmd(rCmds[i]!);
        if (oc !== rc) pushRenderMismatch(`pose#${pi} cmd[${i}]: ${oc} vs ${rc}`);
      }
    }
    if (pi === 0) {
      const normMask = (list: readonly string[]) => [...new Set(list)].sort().join(',');
      for (const p of project.parts) {
        if (p.groupMode !== 'ISOLATED') continue;
        const op = oScene.parts[p.id];
        const rp = rScene.parts[p.id];
        if (!op) continue;
        if (!rp) {
          topologyMismatchSet.add(`part:${p.id}: missing_after_roundtrip`);
          continue;
        }
        const omStr = normMask(op.maskedBy);
        const rmStr = normMask(rp.maskedBy);
        if (omStr !== rmStr || op.invertMask !== rp.invertMask) {
          topologyMismatchSet.add(`part:${p.id}: masks [${omStr}](inv=${op.invertMask}) vs [${rmStr}](inv=${rp.invertMask})`);
        }
      }
      for (const m of project.meshes) {
        const om = oScene.meshes[m.id];
        const rm = rScene.meshes[m.id];
        if (!om || !rm) continue;
        const omStr = normMask(om.maskedBy);
        const rmStr = normMask(rm.maskedBy);
        if (omStr !== rmStr || om.invertMask !== rm.invertMask) {
          topologyMismatchSet.add(`mesh:${m.id}: masks [${omStr}](inv=${om.invertMask}) vs [${rmStr}](inv=${rm.invertMask})`);
        }
      }
    }
    for (const m of project.meshes) {
      const om = oScene.meshes[m.id];
      const rm = rScene.meshes[m.id];
      if (!om) continue;
      if (!rm) {
        missingEvalSet.add(m.id);
        continue;
      }
      if (om.positions.length !== rm.positions.length) {
        topologyMismatchSet.add(`${m.id}: verts ${om.positions.length / 2}/${rm.positions.length / 2}`);
        continue;
      }
      if (om.indices.length !== rm.indices.length) {
        topologyMismatchSet.add(`${m.id}: indices ${om.indices.length}/${rm.indices.length}`);
        continue;
      }
      let idxDiff = false;
      for (let k = 0; k < om.indices.length; k++) {
        if (om.indices[k] !== rm.indices[k]) {
          topologyMismatchSet.add(`${m.id}: index[${k}] ${om.indices[k]} vs ${rm.indices[k]}`);
          idxDiff = true;
          break;
        }
      }
      if (idxDiff) continue;
      let mMaxV = 0;
      const vCount = Math.floor(om.positions.length / 2);
      for (let i = 0; i < vCount; i++) {
        const d = Math.hypot(rm.positions[i * 2]! - om.positions[i * 2]!, rm.positions[i * 2 + 1]! - om.positions[i * 2 + 1]!);
        if (d > mMaxV) mMaxV = d;
        sumV += d;
        countV++;
      }
      const dOp = Math.abs(rm.opacity - om.opacity);
      const dDo = Math.abs(rm.drawOrder - om.drawOrder);
      if (mMaxV > maxV) maxV = mMaxV;
      if (dOp > maxOp) maxOp = dOp;
      if (dDo > maxDo) maxDo = dDo;
      const restRm = rtRest.meshes[m.id];
      if (restRm && om.visible && rm.visible) {
        flippedAfter += countFlipped(rm.positions, rm.indices, restRm.positions);
      }
      const prev = meshStats.get(m.id) ?? { name: m.name, maxV: 0, maxOp: 0, maxDo: 0 };
      if (mMaxV > prev.maxV) prev.maxV = mMaxV;
      if (dOp > prev.maxOp) prev.maxOp = dOp;
      if (dDo > prev.maxDo) prev.maxDo = dDo;
      meshStats.set(m.id, prev);
    }
  }

  const worstMeshes: RoundtripWorstMesh[] = [...meshStats.entries()]
    .map(([meshId, s]) => ({
      meshId,
      name: s.name,
      maxVertexDriftPx: round4(s.maxV),
      maxOpacityDrift: round4(s.maxOp),
      maxDrawOrderDrift: round4(s.maxDo),
    }))
    .sort((a, b) => b.maxVertexDriftPx - a.maxVertexDriftPx || b.maxOpacityDrift - a.maxOpacityDrift)
    .slice(0, 8);

  const hasMaskDrop = writeRes.losses.some((l) => l.code === 'PART_MASK_PARTS_DROPPED');
  const ok =
    missingEvalSet.size === 0 &&
    topologyMismatchSet.size === 0 &&
    !hasMaskDrop &&
    renderOrderMismatchCount === 0 &&
    entityDiffs.meshes.missingIds.length === 0 &&
    maxV <= tols.vertexTolPx &&
    maxOp <= tols.opacityTol &&
    maxDo <= tols.drawOrderTol;

  return {
    partGuids: writeRes.partGuids,
    report: {
      ok,
      bytes: caffBytes.byteLength,
      fileFormatVersion: readRes.fileFormatVersion,
      caffValid,
      poseCount: poses.length,
      entityDiffs,
      maxVertexDriftPx: round4(maxV),
      meanVertexDriftPx: countV > 0 ? round4(sumV / countV) : 0,
      maxOpacityDrift: round4(maxOp),
      maxDrawOrderDrift: round4(maxDo),
      missingEvaluatedMeshes: [...missingEvalSet],
      topologyMismatches: [...topologyMismatchSet],
      renderOrderMismatchCount,
      renderOrderMismatches,
      flippedAfterRoundtrip: flippedAfter,
      worstMeshes,
      writeLosses: writeRes.losses,
      readLosses: readRes.losses,
      reimportedProject: rt,
    },
  };
}

function verifyMoc3(
  project: Live2dProject,
  moc3Pages: Moc3AtlasPage[],
  baseName: string,
  runtime: 'Cubism53' | 'Cubism50',
): Moc3RoundtripReport {
  const version = runtime === 'Cubism50' ? MocVersion.V50 : MocVersion.V53;
  const bundle = exportMoc3Bundle(project, moc3Pages, { baseName, version });
  const mocEntry = bundle.files.find((f) => f.name === bundle.mocFileName);
  if (!mocEntry) throw new Error('exportMoc3Bundle 未生成 .moc3 文件');
  const bytes = mocEntry.bytes;
  const magicValid =
    bytes.length >= 4 &&
    bytes[0] === 0x4d &&
    bytes[1] === 0x4f &&
    bytes[2] === 0x43 &&
    bytes[3] === 0x33;
  const aligned64 = bytes.length % 64 === 0;
  if (!magicValid) throw new Error('.moc3 缺少有效 MOC3 魔数');
  const decoded = decodeMoc3(bytes);
  const cmp = compareMocDocs(bundle.document, decoded.document);

  const fileNames = new Set(bundle.files.map((f) => f.name));
  const dec = new TextDecoder();
  const sidecars: Moc3RoundtripReport['sidecars'] = [];
  const missingFileRefs: string[] = [];
  let hasModel3 = false;
  for (const f of bundle.files) {
    if (!f.name.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(dec.decode(f.bytes)) as Record<string, unknown>;
      sidecars.push({ name: f.name, bytes: f.bytes.byteLength, jsonValid: true });
      if (f.name.endsWith('.model3.json')) {
        hasModel3 = true;
        if (!parsed.FileReferences || typeof parsed.FileReferences !== 'object' || Array.isArray(parsed.FileReferences)) {
          missingFileRefs.push('FileReferences:missing_or_invalid');
          continue;
        }
        const refs = parsed.FileReferences as Record<string, unknown>;
        if (typeof refs.Moc !== 'string' || !fileNames.has(refs.Moc)) {
          missingFileRefs.push(`Moc:${String(refs.Moc ?? '<missing>')}`);
        }
        for (const key of ['Pose', 'Physics', 'UserData', 'DisplayInfo']) {
          const val = refs[key];
          if (val !== undefined && (typeof val !== 'string' || !fileNames.has(val))) {
            missingFileRefs.push(`${key}:${String(val)}`);
          }
        }
        if (refs.Textures !== undefined) {
          if (!Array.isArray(refs.Textures)) {
            missingFileRefs.push('Textures:invalid_array');
          } else {
            for (const tex of refs.Textures) {
              if (typeof tex !== 'string' || !fileNames.has(tex)) missingFileRefs.push(`Texture:${String(tex)}`);
            }
          }
        }
        if (refs.Expressions !== undefined) {
          if (!Array.isArray(refs.Expressions)) {
            missingFileRefs.push('Expressions:invalid_array');
          } else {
            for (const expr of refs.Expressions) {
              const file = expr && typeof expr === 'object' ? (expr as Record<string, unknown>).File : undefined;
              if (typeof file !== 'string' || !fileNames.has(file)) missingFileRefs.push(`Expression:${String(file)}`);
            }
          }
        }
        if (refs.Motions !== undefined) {
          if (!refs.Motions || typeof refs.Motions !== 'object' || Array.isArray(refs.Motions)) {
            missingFileRefs.push('Motions:invalid_object');
          } else {
            for (const [grp, items] of Object.entries(refs.Motions as Record<string, unknown>)) {
              if (!Array.isArray(items)) {
                missingFileRefs.push(`Motions.${grp}:invalid_array`);
                continue;
              }
              for (const item of items) {
                const file = item && typeof item === 'object' ? (item as Record<string, unknown>).File : undefined;
                if (typeof file !== 'string' || !fileNames.has(file)) missingFileRefs.push(`Motion.${grp}:${String(file)}`);
              }
            }
          }
        }
      }
    } catch (err) {
      sidecars.push({ name: f.name, bytes: f.bytes.byteLength, jsonValid: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
  if (!hasModel3) missingFileRefs.push('model3.json:missing');

  const counts = {
    parameters: { lowered: bundle.document.parameters.length, decoded: decoded.document.parameters.length },
    parts: { lowered: bundle.document.parts.length, decoded: decoded.document.parts.length },
    deformers: { lowered: bundle.document.deformers.length, decoded: decoded.document.deformers.length },
    artMeshes: { lowered: bundle.document.artMeshes.length, decoded: decoded.document.artMeshes.length },
    glues: { lowered: bundle.document.glues.length, decoded: decoded.document.glues.length },
    blendShapes: { lowered: bundle.document.blendShapes.length, decoded: decoded.document.blendShapes.length },
    offscreens: { lowered: bundle.document.offscreens.length, decoded: decoded.document.offscreens.length },
  };
  const countsMatch = Object.values(counts).every((c) => c.lowered === c.decoded);
  const versionMatch = decoded.version === version;
  const ok =
    magicValid &&
    aligned64 &&
    versionMatch &&
    countsMatch &&
    cmp.canvasDriftMax <= 0.01 &&
    cmp.maxFloatDrift <= 1e-3 &&
    cmp.idMismatches.length === 0 &&
    cmp.topologyMismatches.length === 0 &&
    sidecars.every((s) => s.jsonValid) &&
    missingFileRefs.length === 0;

  return {
    ok,
    bytes: bytes.byteLength,
    mocVersion: decoded.version,
    aligned64,
    magicValid,
    counts,
    canvasDriftMax: cmp.canvasDriftMax,
    idMismatches: cmp.idMismatches,
    topologyMismatches: cmp.topologyMismatches,
    maxFloatDrift: cmp.maxFloatDrift,
    sidecars,
    missingFileRefs,
    losses: bundle.losses,
  };
}

/** 在纯内存中执行 Cubism 5.3 / 5.0 往返编译、解码、多姿态求值与 sidecar 完整性验证。 */
export function verifyCubismRoundtrip(
  project: Live2dProject,
  opts: RoundtripVerifyOptions = {},
): RoundtripVerifyResult {
  const runtime = opts.runtime ?? 'Cubism53';
  if (runtime !== 'Cubism53' && runtime !== 'Cubism50') {
    throw new Error(`roundtrip.runtime 仅支持 Cubism53/Cubism50（收到 "${String(runtime)}"）`);
  }
  const formats: RoundtripFormat[] = opts.formats ? [...new Set(opts.formats)] : ['cmo3', 'moc3'];
  if (formats.length === 0 || formats.some((f) => !ROUNDTRIP_FORMATS.includes(f))) {
    throw new Error(`roundtrip.formats 必须是非空子集（仅支持 ${ROUNDTRIP_FORMATS.join('/')}）`);
  }
  const tols = {
    vertexTolPx: assertNonNegFinite(opts.vertexTolPx, 0.5, 'vertexTolPx'),
    opacityTol: assertNonNegFinite(opts.opacityTol, 0.02, 'opacityTol'),
    drawOrderTol: assertNonNegFinite(opts.drawOrderTol, 1, 'drawOrderTol'),
  };
  if (opts.poses !== undefined) {
    if (!Array.isArray(opts.poses) || opts.poses.length === 0 || opts.poses.length > 16) {
      throw new Error('INVALID_ROUNDTRIP_POSES: roundtrip.poses 必须是长度 1..16 的姿态数组');
    }
    for (let i = 0; i < opts.poses.length; i++) {
      const pose = opts.poses[i];
      if (!pose || typeof pose !== 'object' || Array.isArray(pose)) {
        throw new Error(`INVALID_ROUNDTRIP_POSES: poses[${i}] 必须是非数组对象`);
      }
      for (const [k, v] of Object.entries(pose)) {
        if (typeof v !== 'number' || !Number.isFinite(v)) {
          throw new Error(`INVALID_ROUNDTRIP_POSES: poses[${i}]["${k}"] 必须是有限数字`);
        }
      }
    }
  }
  const poses = opts.poses ? opts.poses.map((p) => ({ ...project.restPose, ...p })) : buildDefaultPoses(project);
  const baseName = (opts.baseName ?? 'roundtrip_model').trim().replace(/[^A-Za-z0-9_-]/g, '_') || 'roundtrip_model';
  const { cmo3Pages, moc3Pages } = buildDummyPages(project, baseName);

  const failureReasons: string[] = [];
  let totalLosses = 0;
  let partGuids: Record<string, string> = {};
  let cmo3: Cmo3RoundtripReport | undefined;
  let moc3: Moc3RoundtripReport | undefined;
  let can3: Can3RoundtripReport | undefined;

  if (formats.includes('cmo3')) {
    try {
      const res = verifyCmo3(project, cmo3Pages, baseName, poses, tols);
      cmo3 = res.report;
      partGuids = res.partGuids;
      totalLosses += cmo3.writeLosses.length + cmo3.readLosses.length;
      if (!cmo3.ok) {
        failureReasons.push(
          `cmo3 往返超差（missing=${cmo3.missingEvaluatedMeshes.length}, renderOrder=${cmo3.renderOrderMismatchCount}, maxVertex=${cmo3.maxVertexDriftPx}px, maxOpacity=${cmo3.maxOpacityDrift}, maxDrawOrder=${cmo3.maxDrawOrderDrift}）`,
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      failureReasons.push(`cmo3 往返异常: ${msg}`);
      cmo3 = {
        ok: false,
        bytes: 0,
        fileFormatVersion: null,
        caffValid: false,
        poseCount: poses.length,
        entityDiffs: {
          parameters: diffIds([], []),
          parts: diffIds([], []),
          deformers: diffIds([], []),
          meshes: diffIds([], []),
          glues: diffIds([], []),
          physicsGroups: diffIds([], []),
          hitAreas: diffIds([], []),
          expressions: diffIds([], []),
          poseConfigured: { original: project.advanced.pose !== null, roundtripped: false },
        },
        maxVertexDriftPx: 0,
        meanVertexDriftPx: 0,
        maxOpacityDrift: 0,
        maxDrawOrderDrift: 0,
        missingEvaluatedMeshes: [],
        topologyMismatches: [],
        renderOrderMismatchCount: 0,
        renderOrderMismatches: [],
        flippedAfterRoundtrip: 0,
        worstMeshes: [],
        writeLosses: [],
        readLosses: [],
        error: msg,
      };
    }
  }

  if (formats.includes('moc3')) {
    try {
      moc3 = verifyMoc3(project, moc3Pages, baseName, runtime);
      totalLosses += moc3.losses.length;
      if (!moc3.ok) {
        const expectedVer = runtime === 'Cubism50' ? MocVersion.V50 : MocVersion.V53;
        const verNote = moc3.mocVersion !== expectedVer ? `, version=${moc3.mocVersion} expected=${expectedVer}` : '';
        failureReasons.push(`moc3 二进制或 sidecar 校验未通过（floatDrift=${moc3.maxFloatDrift}, missingRefs=${moc3.missingFileRefs.length}${verNote}）`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      failureReasons.push(`moc3 往返异常: ${msg}`);
      moc3 = {
        ok: false,
        bytes: 0,
        mocVersion: runtime === 'Cubism50' ? MocVersion.V50 : MocVersion.V53,
        aligned64: false,
        magicValid: false,
        counts: {
          parameters: { lowered: 0, decoded: 0 },
          parts: { lowered: 0, decoded: 0 },
          deformers: { lowered: 0, decoded: 0 },
          artMeshes: { lowered: 0, decoded: 0 },
          glues: { lowered: 0, decoded: 0 },
          blendShapes: { lowered: 0, decoded: 0 },
          offscreens: { lowered: 0, decoded: 0 },
        },
        canvasDriftMax: 0,
        idMismatches: [],
        topologyMismatches: [],
        maxFloatDrift: 0,
        sidecars: [],
        missingFileRefs: [],
        losses: [],
        error: msg,
      };
    }
  }

  if (formats.includes('can3')) {
    const can3Losses = collectCan3Losses(project);
    totalLosses += can3Losses.length;
    if (project.clips.length === 0) {
      can3 = { ok: true, skipped: true, reason: 'no_clips', bytes: 0, caffValid: false, clipCount: 0, losses: can3Losses };
    } else {
      try {
        const bytes = writeCan3(project, baseName, partGuids, { targetRuntime: runtime });
        if (!bytes) {
          can3 = { ok: true, skipped: true, reason: 'no_exportable_scenes', bytes: 0, caffValid: false, clipCount: project.clips.length, losses: can3Losses };
        } else {
          const caffValid = isCaff(bytes);
          can3 = { ok: caffValid, skipped: false, bytes: bytes.byteLength, caffValid, clipCount: project.clips.length, losses: can3Losses };
          if (!caffValid) failureReasons.push('can3 缺少有效 CAFF 魔数');
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        failureReasons.push(`can3 校验异常: ${msg}`);
        can3 = { ok: false, skipped: false, bytes: 0, caffValid: false, clipCount: project.clips.length, losses: can3Losses, error: msg };
      }
    }
  }

  return {
    passed: failureReasons.length === 0,
    runtime,
    formats,
    tolerances: tols,
    summary: { totalLosses, failureReasons },
    ...(cmo3 ? { cmo3 } : {}),
    ...(moc3 ? { moc3 } : {}),
    ...(can3 ? { can3 } : {}),
  };
}
