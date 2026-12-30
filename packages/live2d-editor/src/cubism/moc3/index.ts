/**
 * 纯 TypeScript Live2D Cubism `.moc3` (v1..v6) 编解码器与 Sidecar 导出包入口。
 *
 * 彻底脱离 psd2live/JVM，可直接将 Live2dProject 导出为标准 `.moc3` + 全套 `.model3.json` 家族文件。
 */

import type { Live2dProject } from '../../core/model';
import { encodeMoc3 } from './encoder';
import { projectToMocDocument } from './lowering';
import {
  buildCdi3Json,
  buildExp3Json,
  buildModel3Json,
  buildMotion3Json,
  buildPhysics3Json,
  buildPose3Json,
  buildUserData3Json,
  normalizeCubismJson,
  resolveMotionFileName,
} from './sidecars';
import type { Moc3AtlasPage, Moc3ExportBundle, Moc3ExportFile, Moc3ExportOptions } from './types';

export * from './types';
export * from './binary';
export * from './sections';
export { encodeMoc3, encodeMoc3Sections } from './encoder';
export { decodeMoc3 } from './decoder';
export { lowerMocDocument } from './lowering-tables';
export { projectToMocDocument } from './lowering';
export {
  buildCdi3Json,
  buildExp3Json,
  buildModel3Json,
  buildMotion3Json,
  buildPhysics3Json,
  buildPose3Json,
  buildUserData3Json,
  normalizeCubismJson,
  resolveMotionFileName,
} from './sidecars';

const utf8Encoder = new TextEncoder();

function toUtf8Bytes(text: string): Uint8Array {
  return utf8Encoder.encode(text);
}

/** 导出完整 `.moc3` 文件家族（二进制模型、贴图页与全部关联 JSON sidecars）。 */
export function exportMoc3Bundle(
  project: Live2dProject,
  pages: readonly Moc3AtlasPage[],
  opts: Moc3ExportOptions = {},
): Moc3ExportBundle {
  const rawBase = (opts.baseName ?? 'model').trim();
  const baseName = rawBase.replace(/\.moc3$/i, '') || 'model';
  const lowered = projectToMocDocument(project, opts);
  const { document, losses, writtenIds } = lowered;
  const mocBytes = encodeMoc3(document);
  const mocFileName = `${baseName}.moc3`;

  const files: Moc3ExportFile[] = [{ name: mocFileName, bytes: mocBytes }];
  const includeDisplayInfo = opts.includeDisplayInfo ?? true;
  const includePhysics = opts.includePhysics ?? true;
  const includeUserData = opts.includeUserData ?? true;

  let displayInfoFileName: string | null = null;
  if (includeDisplayInfo) {
    displayInfoFileName = `${baseName}.cdi3.json`;
    files.push({ name: displayInfoFileName, bytes: toUtf8Bytes(normalizeCubismJson(buildCdi3Json(project, writtenIds))) });
  }

  for (const page of pages) {
    files.push({ name: page.fileName, bytes: page.bytes });
  }

  let physicsFileName: string | null = null;
  if (includePhysics) {
    const physicsObj = buildPhysics3Json(project.physics, writtenIds);
    if (physicsObj) {
      physicsFileName = `${baseName}.physics3.json`;
      files.push({ name: physicsFileName, bytes: toUtf8Bytes(normalizeCubismJson(physicsObj)) });
    }
  }

  let userDataFileName: string | null = null;
  if (includeUserData) {
    const userDataObj = buildUserData3Json(project, writtenIds);
    if (userDataObj) {
      userDataFileName = `${baseName}.userdata3.json`;
      files.push({ name: userDataFileName, bytes: toUtf8Bytes(normalizeCubismJson(userDataObj)) });
    }
  }

  let poseFileName: string | null = null;
  if (project.advanced.pose) {
    const poseObj = buildPose3Json(project.advanced.pose, writtenIds);
    if (poseObj) {
      poseFileName = `${baseName}.pose3.json`;
      files.push({ name: poseFileName, bytes: toUtf8Bytes(normalizeCubismJson(poseObj)) });
    }
  }

  const availableParams = new Set(project.parameters.map((p) => p.id));
  const expressions: { name: string; file: string }[] = [];
  for (const expr of project.advanced.expressions) {
    const file = `${baseName}.${expr.id}.exp3.json`;
    files.push({ name: file, bytes: toUtf8Bytes(normalizeCubismJson(buildExp3Json(expr, writtenIds, availableParams))) });
    expressions.push({ name: expr.name, file });
  }

  const motions: { group: string; file: string }[] = [];
  for (const clip of project.clips) {
    const motionObj = buildMotion3Json(clip, writtenIds, availableParams);
    if (!motionObj) continue;
    const file = resolveMotionFileName(baseName, clip.file);
    files.push({ name: file, bytes: toUtf8Bytes(normalizeCubismJson(motionObj)) });
    motions.push({ group: clip.group, file });
  }

  const model3 = buildModel3Json(project, writtenIds, {
    mocFileName,
    textureFiles: pages.map((p) => p.fileName),
    poseFileName,
    physicsFileName,
    userDataFileName,
    displayInfoFileName,
    expressions,
    motions,
  }, losses);
  files.push({ name: `${baseName}.model3.json`, bytes: toUtf8Bytes(normalizeCubismJson(model3)) });

  return { mocFileName, files, document, losses, writtenIds };
}
