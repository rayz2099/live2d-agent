/**
 * Live2D 工程结构检查与正交绑定 Lint。
 *
 * 覆盖：父子环、悬空引用、退化/翻转三角形、ADR-0009 ID、单对象绑定 >2 参数（笛卡尔积膨胀）、
 * 缺少 ParameterGroups、Cubism 5.3 特性兼容提示与导出损耗预览。
 */

import { findCameraTrackForClip } from './camera';
import { validateProjectIds } from './cubismId';
import { evaluateProject } from './eval';
import type { ArtMesh, Live2dProject, ParameterNode } from './model';
import { auditArtistHandoverRules } from './procrustesAudit';

export type ValidationSeverity = 'error' | 'warning' | 'info';

export interface ValidationIssue {
  code: string;
  severity: ValidationSeverity;
  targetId?: string;
  message: string;
}

export interface ProjectValidationReport {
  valid: boolean;
  issues: ValidationIssue[];
  lossPreview: string[];
}

function triangleSignedArea(
  pos: readonly number[],
  i0: number,
  i1: number,
  i2: number,
): number {
  const x0 = pos[i0 * 2]!;
  const y0 = pos[i0 * 2 + 1]!;
  const x1 = pos[i1 * 2]!;
  const y1 = pos[i1 * 2 + 1]!;
  const x2 = pos[i2 * 2]!;
  const y2 = pos[i2 * 2 + 1]!;
  return ((x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0)) * 0.5;
}

/** 检测单个网格的退化三角形与绕序翻转比例；优先使用默认姿态世界像素坐标以免 Warp 归一化空间误报。 */
function checkMeshGeometry(
  mesh: ArtMesh,
  positions: readonly number[],
  issues: ValidationIssue[],
): void {
  const g = mesh.geometry;
  if (!g || g.indices.length === 0) return;
  const vCount = Math.floor(positions.length / 2);
  let degenerate = 0;
  let posCount = 0;
  let negCount = 0;
  for (let i = 0; i + 2 < g.indices.length; i += 3) {
    const a = g.indices[i]!;
    const b = g.indices[i + 1]!;
    const c = g.indices[i + 2]!;
    if (a >= vCount || b >= vCount || c >= vCount) {
      issues.push({
        code: 'MESH_INDEX_OOB',
        severity: 'error',
        targetId: mesh.id,
        message: `网格 ${mesh.id} 三角形索引越界 (${a},${b},${c})`,
      });
      return;
    }
    const area = triangleSignedArea(positions, a, b, c);
    if (Math.abs(area) < 1e-4) degenerate++;
    else if (area > 0) posCount++;
    else negCount++;
  }
  if (degenerate > 0) {
    issues.push({
      code: 'MESH_DEGENERATE_TRI',
      severity: 'warning',
      targetId: mesh.id,
      message: `网格 ${mesh.id} 存在 ${degenerate} 个退化三角形`,
    });
  }
  if (posCount > 0 && negCount > 0) {
    issues.push({
      code: 'MESH_FLIPPED_NORMAL',
      severity: 'warning',
      targetId: mesh.id,
      message: `网格 ${mesh.id} 存在绕序不一致（正向 ${posCount}，反向 ${negCount}）`,
    });
  }
}

function hasParameterGroup(nodes: readonly ParameterNode[]): boolean {
  for (let i = 0; i < nodes.length; i++) {
    if (nodes[i]!.kind === 'group') return true;
  }
  return false;
}

export interface ValidateProjectOptions {
  /** 导出弹窗当前选中的目标运行时；缺省时回退到工程 authoring.runtime。 */
  runtime?: 'Cubism53' | 'Cubism50';
  exportCmo3?: boolean;
  includeCan3?: boolean;
  exportMoc3?: boolean;
}

/** 对 Live2dProject 执行完整静态校验、正交绑骨建议及按目标版本对齐的导出损耗预览。 */
export function validateProject(
  project: Live2dProject,
  opts?: ValidateProjectOptions,
): ProjectValidationReport {
  const issues: ValidationIssue[] = [];
  const lossPreview: string[] = [];

  for (const idIssue of validateProjectIds(project)) {
    issues.push({
      code: 'INVALID_CUBISM_ID',
      severity: 'error',
      targetId: idIssue.id,
      message: idIssue.message,
    });
  }

  const paramIds = new Set(project.parameters.map((p) => p.id));
  const deformerMap = new Map(project.deformers.map((d) => [d.id, d]));
  const meshIds = new Set(project.meshes.map((m) => m.id));
  const partIds = new Set(project.parts.map((p) => p.id));

  // 检查 Deformer 父子引用与环
  for (const d of project.deformers) {
    if (d.parent !== null && !deformerMap.has(d.parent)) {
      issues.push({
        code: 'MISSING_PARENT_DEFORMER',
        severity: 'error',
        targetId: d.id,
        message: `Deformer ${d.id} 引用了不存在的父 Deformer ${d.parent}`,
      });
    }
    if (d.part !== null && !partIds.has(d.part)) {
      issues.push({
        code: 'MISSING_PART_REF',
        severity: 'error',
        targetId: d.id,
        message: `Deformer ${d.id} 引用了不存在的 Part ${d.part}`,
      });
    }
    const seen = new Set<string>([d.id]);
    let cur = d.parent;
    while (cur !== null) {
      if (seen.has(cur)) {
        issues.push({
          code: 'DEFORMER_CYCLE',
          severity: 'error',
          targetId: d.id,
          message: `Deformer 层级在 ${d.id} -> ${cur} 形成环`,
        });
        break;
      }
      seen.add(cur);
      cur = deformerMap.get(cur)?.parent ?? null;
    }
    const axisCount = d.kind === 'warp'
      ? (d.lattice?.axes.length ?? 0)
      : (d.pivot?.axes.length ?? 0);
    if (axisCount > 2) {
      issues.push({
        code: 'ORTHOGONAL_LINT_OVER_2_PARAMS',
        severity: 'warning',
        targetId: d.id,
        message: `Deformer ${d.id} 直接绑定了 ${axisCount} 个参数（超过 2 轴建议拆为父子层级避免笛卡尔积膨胀）`,
      });
    }
  }

  let advancedBlendCount = 0;
  let offscreenCount = 0;

  for (const p of project.parts) {
    if (p.groupMode === 'ISOLATED') offscreenCount++;
    for (const mId of p.composite.maskedBy) {
      if (!meshIds.has(mId)) {
        issues.push({
          code: 'MISSING_MASK_MESH',
          severity: 'error',
          targetId: p.id,
          message: `Part ${p.id} 遮罩引用了不存在的网格 ${mId}`,
        });
      }
    }
    for (const ref of p.children) {
      if (ref.kind === 'mesh' && !meshIds.has(ref.id)) {
        issues.push({
          code: 'MISSING_CHILD_MESH',
          severity: 'error',
          targetId: p.id,
          message: `Part ${p.id} 子引用了不存在的网格 ${ref.id}`,
        });
      }
      if (ref.kind === 'part' && !partIds.has(ref.id)) {
        issues.push({
          code: 'MISSING_CHILD_PART',
          severity: 'error',
          targetId: p.id,
          message: `Part ${p.id} 子引用了不存在的 Part ${ref.id}`,
        });
      }
    }
  }

  let restWorldMeshes: Record<string, { positions: readonly number[] }> | null = null;
  const hasDeformerCycle = issues.some((it) => it.code === 'DEFORMER_CYCLE');
  if (!hasDeformerCycle) {
    try {
      restWorldMeshes = evaluateProject(project, project.restPose, { skipGlues: true, bypassCache: true }).meshes;
    } catch {
      // 存在悬空父引用等结构错误时回退到原始局部坐标检测，避免中断其余校验。
      restWorldMeshes = null;
    }
  }

  for (const m of project.meshes) {
    if (m.parent !== null && !deformerMap.has(m.parent)) {
      issues.push({
        code: 'MISSING_PARENT_DEFORMER',
        severity: 'error',
        targetId: m.id,
        message: `网格 ${m.id} 引用了不存在的父 Deformer ${m.parent}`,
      });
    }
    for (const maskId of m.maskedBy) {
      if (!meshIds.has(maskId)) {
        issues.push({
          code: 'MISSING_MASK_MESH',
          severity: 'error',
          targetId: m.id,
          message: `网格 ${m.id} 遮罩引用了不存在的网格 ${maskId}`,
        });
      }
    }
    if (m.offsets && m.offsets.axes.length > 2) {
      issues.push({
        code: 'ORTHOGONAL_LINT_OVER_2_PARAMS',
        severity: 'warning',
        targetId: m.id,
        message: `网格 ${m.id} 直接绑定了 ${m.offsets.axes.length} 个参数（超过 2 轴建议拆分变形器）`,
      });
    }
    if (m.blend !== 'NORMAL' && m.blend !== 'ADD_PREMULTIPLIED' && m.blend !== 'MULTIPLY_PREMULTIPLIED') {
      advancedBlendCount++;
    } else if (m.alphaBlend !== 'OVER') {
      advancedBlendCount++;
    }
    const worldPos = restWorldMeshes?.[m.id]?.positions;
    checkMeshGeometry(m, worldPos && worldPos.length > 0 ? worldPos : (m.geometry?.positions ?? []), issues);
  }

  for (const g of project.glues) {
    if (!meshIds.has(g.meshA) || !meshIds.has(g.meshB)) {
      issues.push({
        code: 'MISSING_GLUE_MESH',
        severity: 'error',
        targetId: g.id ?? undefined,
        message: `Glue ${g.id ?? '(unnamed)'} 引用了不存在的网格 ${g.meshA} / ${g.meshB}`,
      });
    }
  }

  for (const pg of project.physics.groups) {
    for (const inp of pg.inputs) {
      if (!paramIds.has(inp.parameter)) {
        issues.push({
          code: 'MISSING_PHYSICS_PARAM',
          severity: 'error',
          targetId: pg.id,
          message: `物理组 ${pg.id} 输入引用了不存在的参数 ${inp.parameter}`,
        });
      }
      if (inp.source === 'Y') {
        const msg = `物理组 ${pg.id} 输入使用了 Y 轴（.cmo3 导出不支持，会触发 PHYSICS_Y_AXIS_DROPPED）`;
        issues.push({ code: 'PHYSICS_Y_UNSUPPORTED_IN_CMO3', severity: 'warning', targetId: pg.id, message: msg });
        lossPreview.push(msg);
      }
    }
    for (const out of pg.outputs) {
      if (!paramIds.has(out.parameter)) {
        issues.push({
          code: 'MISSING_PHYSICS_PARAM',
          severity: 'error',
          targetId: pg.id,
          message: `物理组 ${pg.id} 输出引用了不存在的参数 ${out.parameter}`,
        });
      }
      if (out.source === 'Y') {
        const msg = `物理组 ${pg.id} 输出使用了 Y 轴（.cmo3 导出不支持，会触发 PHYSICS_Y_AXIS_DROPPED）`;
        issues.push({ code: 'PHYSICS_Y_UNSUPPORTED_IN_CMO3', severity: 'warning', targetId: pg.id, message: msg });
        lossPreview.push(msg);
      }
    }
  }

  if (project.parameters.length > 0 && !hasParameterGroup(project.parameterTree)) {
    issues.push({
      code: 'MISSING_PARAM_GROUPS',
      severity: 'warning',
      message: '项目存在参数但未配置 ParameterGroups 分组树，不利于画师维护',
    });
  }

  const runtime = opts?.runtime ?? project.authoring.runtime;
  const exportCmo3 = opts?.exportCmo3 !== false;
  const includeCan3 = exportCmo3 && opts?.includeCan3 !== false;

  if (exportCmo3) {
    const discreteKeyParams = project.parameters.filter((p) => p.keys !== null && p.keys.length > 0);
    if (discreteKeyParams.length > 0) {
      const sample = discreteKeyParams.slice(0, 6).map((p) => p.id).join(', ');
      const suffix = discreteKeyParams.length > 6 ? ` 等 ${discreteKeyParams.length} 项` : '';
      lossPreview.push(
        `[cmo3/PARAM_DISCRETE_KEYS_DROPPED] ${discreteKeyParams.length} 个参数的离散吸附键值在 .cmo3 中无原生字段（${sample}${suffix}）`,
      );
    }
    for (const p of project.parts) {
      const missingParts = p.composite.maskedByParts.filter((pid) => !partIds.has(pid));
      if (missingParts.length > 0) {
        lossPreview.push(`[cmo3/PART_MASK_PARTS_DROPPED] 部件 ${p.id} 引用了不存在的遮罩部件 (${missingParts.join(', ')})`);
      }
    }
    for (const ov of project.authoring.physicsBlendOverrides ?? []) {
      if (ov.enabled === false || (ov.mode !== 'override' && ov.mode !== 'physics_only')) {
        lossPreview.push(
          `[cmo3/PHYSICS_BLEND_MODE_APPROXIMATED] 物理组 ${ov.groupId}${ov.clipId ? ` (${ov.clipId})` : ''} 使用非原生混合覆盖 (${ov.enabled === false ? 'disabled' : ov.mode})`,
        );
      }
    }
  }
  if (includeCan3) {
    // 保持 core/validate.ts 纯浏览器可用，避免引入依赖 node:crypto 的 can3-writer.ts。
    for (const clip of project.clips) {
      const unknownParams = clip.curves.filter((c) => !paramIds.has(c.parameter)).length;
      if (unknownParams > 0) {
        lossPreview.push(`[can3/TIMELINE] 片段 ${clip.id} 含 ${unknownParams} 条未知参数曲线，写出 .can3 时将跳过`);
      }
      for (const tc of clip.targetCurves) {
        if (tc.target.kind === 'partOpacity' && !partIds.has(tc.target.part)) {
          lossPreview.push(`[can3/TIMELINE] 片段 ${clip.id} 部件透明度曲线引用了未知部件 ${tc.target.part}`);
        } else if (tc.target.kind === 'eyeBlink' || tc.target.kind === 'lipSync') {
          lossPreview.push(`[can3/TIMELINE] 片段 ${clip.id} 的 ${tc.target.kind} 曲线无对应 Animator 轨道`);
        }
      }
      const camTrack = findCameraTrackForClip(project, clip.id);
      if (camTrack && camTrack.keyframes.length > 1) {
        lossPreview.push(
          `[can3/TIMELINE] 片段 ${clip.id} 摄影机 "${camTrack.name}" (${camTrack.id}) 含 ${camTrack.keyframes.length} 个关键帧：首帧写入 .can3，动态运镜仅保留在编辑器 MP4 导出中`,
        );
      }
    }
  }
  if (advancedBlendCount > 0) {
    const note = `包含 ${advancedBlendCount} 个扩展颜色/Alpha 混合网格，需 Cubism 5.3 / p2lrt 支持`;
    issues.push({ code: 'CUBISM53_BLEND_MODE', severity: 'info', message: note });
    if (runtime !== 'Cubism53') lossPreview.push(`${note}（当前目标 ${runtime} 将降级）`);
  }
  if (offscreenCount > 0) {
    const note = `包含 ${offscreenCount} 个 ISOLATED 离屏合成部件，需 Cubism 5.3 Offscreen 支持`;
    issues.push({ code: 'CUBISM53_OFFSCREEN', severity: 'info', message: note });
    if (runtime !== 'Cubism53') lossPreview.push(`${note}（当前目标 ${runtime} 将拍平）`);
  }
  if (project.annotations.length > 0) {
    lossPreview.push(`${project.annotations.length} 条 AI 红线标注仅保存在编辑器工程中，不写入导出文件`);
  }

  for (const handoverIssue of auditArtistHandoverRules(project)) {
    issues.push(handoverIssue);
  }

  const hasError = issues.some((it) => it.severity === 'error');
  return { valid: !hasError, issues, lossPreview };
}
