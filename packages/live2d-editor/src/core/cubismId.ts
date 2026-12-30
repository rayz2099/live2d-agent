/**
 * ADR-0009 / Cubism ID 校验与清洗规则。
 *
 * 与 vendor/psd2live RigIdConversion.ID_PATTERN 严格对齐：
 * 1-64 个 ASCII 字母、数字或下划线，且首字符必须为英文字母。
 */

import type { Live2dProject } from './model';

export const CUBISM_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
export const CUBISM_ID_MAX_LEN = 64;

export interface InvalidIdIssue {
  kind: 'parameter' | 'part' | 'deformer' | 'mesh' | 'glue' | 'physics' | 'clip' | 'hitArea';
  id: string;
  suggested: string;
  message: string;
}

export function isValidCubismId(id: string): boolean {
  return CUBISM_ID_PATTERN.test(id);
}

/** 将任意字符串清洗为合法的 Cubism ID（前缀可选，保证长度 <= 64 且首字符为字母）。 */
export function sanitizeCubismId(raw: string, fallbackPrefix = 'Id'): string {
  const safePrefix = /^[A-Za-z]/.test(fallbackPrefix)
    ? fallbackPrefix.replace(/[^A-Za-z0-9_]/g, '')
    : `Id${fallbackPrefix.replace(/[^A-Za-z0-9_]/g, '')}`;
  let cleaned = raw.trim().replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  if (!cleaned) cleaned = safePrefix;
  if (!/^[A-Za-z]/.test(cleaned)) cleaned = `${safePrefix}_${cleaned}`;
  if (cleaned.length > CUBISM_ID_MAX_LEN) cleaned = cleaned.slice(0, CUBISM_ID_MAX_LEN);
  if (!isValidCubismId(cleaned)) {
    throw new Error(`无法将 "${raw}" 清洗为合法 Cubism ID`);
  }
  return cleaned;
}

/** 扫描项目中全部导出对象 ID，返回不合法项与建议替代名。 */
export function validateProjectIds(project: Live2dProject): InvalidIdIssue[] {
  const issues: InvalidIdIssue[] = [];
  const check = (kind: InvalidIdIssue['kind'], id: string, prefix: string): void => {
    if (isValidCubismId(id)) return;
    issues.push({
      kind,
      id,
      suggested: sanitizeCubismId(id, prefix),
      message: `${kind} ID "${id}" 不符合 Cubism 规则（1-64 位 ASCII 字母/数字/下划线且字母开头）`,
    });
  };
  for (const p of project.parameters) check('parameter', p.id, 'Param');
  for (const p of project.parts) check('part', p.id, 'Part');
  for (const d of project.deformers) check('deformer', d.id, d.kind === 'warp' ? 'Warp' : 'Rot');
  for (const m of project.meshes) check('mesh', m.id, 'ArtMesh');
  for (const g of project.glues) {
    if (g.id !== null) check('glue', g.id, 'Glue');
  }
  for (const pg of project.physics.groups) check('physics', pg.id, 'Physics');
  for (const c of project.clips) check('clip', c.id, 'Motion');
  for (const h of project.hitAreas) check('hitArea', h.id, 'HitArea');
  return issues;
}
