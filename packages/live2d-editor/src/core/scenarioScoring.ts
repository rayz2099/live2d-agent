/**
 * 分场景商业质量评分引擎（纯 TS，复用 auditShowcaseQuality 与 analyzeClipMotion）。
 *
 * 不同使用场景（宣传片 / 待机直播 / 受风展示 / 面部特写）对曲率、动态幅度、表情丰富度与曲线平滑度权重差异极大，
 * 通过透明的权重表与可适用性重归一化避免“固定单一总分”掩盖真实短板。
 */

import { analyzeClipMotion, computeBezierSegmentExtrema } from './motionAnalysis';
import type { Live2dProject } from './model';
import { classifyMeshMotionRole, type MotionRole } from './procrustesAudit';
import { auditShowcaseQuality, type ShowcaseAuditReport, type ShowcaseGrade } from './showcaseAudit';

export const SCORING_SCENARIOS = [
  'commercial_promo',
  'idle_stream',
  'wind_showcase',
  'facial_closeup',
] as const;

export type ScoringScenario = (typeof SCORING_SCENARIOS)[number];

export interface ScenarioWeights {
  geometrySafety: number;
  anatomyIntegrity: number;
  materialCurvature: number;
  motionDynamics: number;
  facialExpressiveness: number;
  motionSmoothness: number;
}

export const SCENARIO_WEIGHT_PROFILES: Record<ScoringScenario, ScenarioWeights> = {
  commercial_promo: {
    geometrySafety: 0.25,
    anatomyIntegrity: 0.2,
    materialCurvature: 0.2,
    motionDynamics: 0.2,
    facialExpressiveness: 0.08,
    motionSmoothness: 0.07,
  },
  idle_stream: {
    geometrySafety: 0.25,
    anatomyIntegrity: 0.2,
    materialCurvature: 0.15,
    motionDynamics: 0.08,
    facialExpressiveness: 0.17,
    motionSmoothness: 0.15,
  },
  wind_showcase: {
    geometrySafety: 0.2,
    anatomyIntegrity: 0.15,
    materialCurvature: 0.4,
    motionDynamics: 0.13,
    facialExpressiveness: 0.02,
    motionSmoothness: 0.1,
  },
  facial_closeup: {
    geometrySafety: 0.25,
    anatomyIntegrity: 0.2,
    materialCurvature: 0.08,
    motionDynamics: 0.05,
    facialExpressiveness: 0.3,
    motionSmoothness: 0.12,
  },
};

export interface RoleBreakdownEntry {
  role: MotionRole;
  count: number;
  analyzedCount: number;
  avgDispPx: number;
  avgMaxNonRigidPct: number;
  maxJerkPxS3: number;
}

export interface ScenarioScoreReport {
  scenario: ScoringScenario;
  clipId: string | null;
  clipName: string | null;
  score: number;
  grade: ShowcaseGrade;
  baseShowcaseScore: number;
  weights: ScenarioWeights;
  effectiveWeights: ScenarioWeights;
  subScores: {
    geometrySafety: number;
    anatomyIntegrity: number;
    materialCurvature: number;
    motionDynamics: number;
    facialExpressiveness: number;
    motionSmoothness: number;
  };
  facialDetail: {
    applicable: boolean;
    facialMeshCount: number;
    facialParamCount: number;
    activeFacialParamCount: number;
    avgFacialRangePct: number;
    expressionCount: number;
    blendShapeTargets: number;
  };
  motionSmoothnessDetail: {
    applicable: boolean;
    highIssues: number;
    mediumIssues: number;
    totalDiscontinuities: number;
    loopBreaks: number;
    flippedFrames: number;
  };
  roleBreakdown: RoleBreakdownEntry[];
  recommendations: string[];
}

const FACIAL_PARAM_RE = /(eye|blink|wink|brow|mouth|lip|smile|blush|cheek|pupil|iris|frown|眼|眉|嘴|唇|微笑|笑|脸红|腮红|瞳)/i;

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function gradeFromScore(score: number): ShowcaseGrade {
  if (score >= 85) return 'commercial';
  if (score >= 65) return 'lively';
  if (score >= 40) return 'cautious';
  return 'static';
}

function clamp100(v: number): number {
  return Math.max(0, Math.min(100, Math.round(v)));
}

function pickClip(project: Live2dProject, clipQuery: string | undefined, showcase: ShowcaseAuditReport) {
  if (clipQuery) {
    const hit = project.clips.find((c) => c.id === clipQuery || c.name === clipQuery);
    if (!hit) throw new Error(`未找到动作片段: ${clipQuery}`);
    return hit;
  }
  if (project.clips.length === 0) return null;
  if (showcase.clips.length === 0) return project.clips[0]!;
  const bestAudit = showcase.clips.reduce((best, cur) =>
    cur.medianDispPct + cur.activeOver5PctRatio * 10 > best.medianDispPct + best.activeOver5PctRatio * 10 ? cur : best,
  );
  return project.clips.find((c) => c.id === bestAudit.clipId) ?? project.clips[0]!;
}

/** 计算工程在指定业务场景下的透明分项评分与角色运动画像。 */
export function evaluateScenarioScore(
  project: Live2dProject,
  scenario: ScoringScenario,
  opts?: {
    clipId?: string;
    sampleSteps?: number;
    fps?: number;
    includePhysics?: boolean;
    showcase?: ShowcaseAuditReport;
  },
): ScenarioScoreReport {
  if (!SCORING_SCENARIOS.includes(scenario)) {
    throw new Error(`未知评分场景 "${String(scenario)}"（支持：${SCORING_SCENARIOS.join('/')}）`);
  }
  const showcase = opts?.showcase ?? auditShowcaseQuality(project, { sampleSteps: opts?.sampleSteps ?? 16 });
  const clip = pickClip(project, opts?.clipId, showcase);
  const analysis = clip
    ? analyzeClipMotion(project, {
        clipId: clip.id,
        fps: Math.max(5, Math.min(30, opts?.fps ?? 15)),
        includePhysics: opts?.includePhysics ?? true,
      })
    : null;

  // 角色聚合画像（复用 analyzeClipMotion 逐网格统计；均值以实际已分析网格数为分母避免被未分析网格稀释）。
  const roleBuckets = new Map<
    MotionRole,
    { count: number; analyzedCount: number; dispSum: number; nrSum: number; maxJerk: number }
  >();
  for (const m of project.meshes) {
    if (!m.visible) continue;
    const role = classifyMeshMotionRole(m.name);
    let b = roleBuckets.get(role);
    if (!b) {
      b = { count: 0, analyzedCount: 0, dispSum: 0, nrSum: 0, maxJerk: 0 };
      roleBuckets.set(role, b);
    }
    b.count++;
  }
  let flippedFrames = 0;
  if (analysis) {
    for (const t of analysis.perTarget) {
      flippedFrames += t.flippedFrames;
      let b = roleBuckets.get(t.role);
      if (!b) {
        b = { count: 0, analyzedCount: 0, dispSum: 0, nrSum: 0, maxJerk: 0 };
        roleBuckets.set(t.role, b);
      }
      b.analyzedCount++;
      b.dispSum += t.maxDispPx;
      b.nrSum += t.maxNonRigidPct;
      if (t.maxJerkPxS3 > b.maxJerk) b.maxJerk = t.maxJerkPxS3;
      if (b.count < b.analyzedCount) b.count = b.analyzedCount;
    }
  }
  const roleBreakdown: RoleBreakdownEntry[] = [...roleBuckets.entries()]
    .map(([role, b]) => ({
      role,
      count: b.count,
      analyzedCount: b.analyzedCount,
      avgDispPx: round2(b.analyzedCount > 0 ? b.dispSum / b.analyzedCount : 0),
      avgMaxNonRigidPct: round2(b.analyzedCount > 0 ? b.nrSum / b.analyzedCount : 0),
      maxJerkPxS3: round2(b.maxJerk),
    }))
    .sort((a, b) => b.count - a.count);

  // 面部表现力：综合五官参数行程利用率（含贝塞尔内部极值）、面部网格形变、BlendShape 与表情数量。
  const facialParams = project.parameters.filter((p) => FACIAL_PARAM_RE.test(p.id) || FACIAL_PARAM_RE.test(p.name));
  const facialMeshes = project.meshes.filter((m) => m.visible && classifyMeshMotionRole(m.name) === 'facial');
  const curveMap = new Map((clip?.curves ?? []).map((c) => [c.parameter, c]));
  let activeFacialParamCount = 0;
  let rangePctSum = 0;
  for (const p of facialParams) {
    const c = curveMap.get(p.id);
    if (!c) continue;
    const span = Math.abs(p.max - p.min);
    if (span <= 1e-6) continue;
    let minV = c.startValue;
    let maxV = c.startValue;
    let prevV = c.startValue;
    for (const seg of c.segments) {
      if (seg.kind === 'bezier') {
        const ext = computeBezierSegmentExtrema(prevV, seg.c1Value, seg.c2Value, seg.value);
        if (ext.min < minV) minV = ext.min;
        if (ext.max > maxV) maxV = ext.max;
      } else {
        if (seg.value < minV) minV = seg.value;
        if (seg.value > maxV) maxV = seg.value;
      }
      prevV = seg.value;
    }
    const pct = Math.min(100, ((maxV - minV) / span) * 100);
    if (pct >= 8) activeFacialParamCount++;
    rangePctSum += pct;
  }
  const avgFacialRangePct = facialParams.length > 0 ? round2(rangePctSum / facialParams.length) : 0;
  const facialApplicable = facialParams.length > 0 || facialMeshes.length > 0;
  const expressionCount = project.advanced.expressions.length;
  const facialScore = facialApplicable
    ? clamp100(
        Math.min(55, (avgFacialRangePct / 45) * 55) +
          Math.min(25, (activeFacialParamCount / Math.max(1, Math.min(6, facialParams.length))) * 25) +
          Math.min(10, (showcase.blendShapeTargets / 6) * 10) +
          Math.min(10, (expressionCount / 3) * 10),
      )
    : 0;

  // 动作连续平滑度：从 analyzeClipMotion 扣除顿挫、循环接缝与翻面帧。
  const motionApplicable = analysis !== null;
  const loopPenalty = scenario === 'idle_stream' || scenario === 'wind_showcase' ? 10 : 4;
  const smoothnessScore = analysis
    ? clamp100(
        100 -
          Math.min(56, analysis.summary.highIssues * 14) -
          Math.min(30, analysis.summary.mediumIssues * 5) -
          Math.min(24, analysis.summary.loopBreaks * loopPenalty) -
          Math.min(30, flippedFrames > 0 ? 20 : 0),
      )
    : 0;

  // 选定具体片段时按该片段自身 audit 指标重算 motionDynamics，避免误用全工程 bestClip 分数。
  const clipAudit = clip ? showcase.clips.find((c) => c.clipId === clip.id) : undefined;
  const clipMotionDynamics = clipAudit
    ? clamp100(
        Math.min(40, (clipAudit.medianDispPct / 3.5) * 40) +
          Math.min(35, (clipAudit.activeOver5PctRatio / 0.35) * 35) +
          Math.min(25, (clipAudit.avgParamRangePct / 65) * 25),
      )
    : showcase.subScores.motionDynamics;

  const subScores = {
    ...showcase.subScores,
    motionDynamics: clipMotionDynamics,
    facialExpressiveness: facialScore,
    motionSmoothness: smoothnessScore,
  };
  const weights = SCENARIO_WEIGHT_PROFILES[scenario];
  const applicable: Record<keyof ScenarioWeights, boolean> = {
    geometrySafety: true,
    anatomyIntegrity: true,
    materialCurvature: showcase.materialCurvatureDetail.applicable,
    motionDynamics: clip !== null,
    facialExpressiveness: facialApplicable,
    motionSmoothness: motionApplicable,
  };
  // 对不适用维度做权重归一化，防止无面部或无柔性层工程被无端拉低。
  const weightKeys = Object.keys(weights) as Array<keyof ScenarioWeights>;
  const activeKeys = weightKeys.filter((k) => applicable[k]);
  let activeSum = 0;
  for (const k of activeKeys) activeSum += weights[k];
  const effectiveWeights: ScenarioWeights = {
    geometrySafety: 0,
    anatomyIntegrity: 0,
    materialCurvature: 0,
    motionDynamics: 0,
    facialExpressiveness: 0,
    motionSmoothness: 0,
  };
  if (activeSum > 0 && activeKeys.length > 0) {
    let roundedSum = 0;
    for (let i = 0; i < activeKeys.length - 1; i++) {
      const k = activeKeys[i]!;
      const rw = round2(weights[k] / activeSum);
      effectiveWeights[k] = rw;
      roundedSum += rw;
    }
    // 将末项设为其补数，保证展示给外部的 effectiveWeights 严格归一化为 1。
    effectiveWeights[activeKeys[activeKeys.length - 1]!] = round2(Math.max(0, 1 - roundedSum));
  }

  let weighted = 0;
  if (activeSum > 0) {
    (Object.keys(weights) as Array<keyof ScenarioWeights>).forEach((k) => {
      if (applicable[k]) weighted += (weights[k] / activeSum) * subScores[k];
    });
  }
  let score = clamp100(weighted);
  if (showcase.restNaNCount > 0) score = 0;
  else if (showcase.maxSeamTearPct >= 4.0 || showcase.jointDislocations.length >= 2) score = Math.min(score, 55);

  const recommendations = [...showcase.recommendations];
  if (scenario === 'wind_showcase' && subScores.materialCurvature < 60 && applicable.materialCurvature) {
    recommendations.unshift(`受风展示场景下材质内部曲率仅 ${subScores.materialCurvature} 分，优先强化发束/头纱/裙摆的弧弯与末梢反弯。`);
  }
  if (scenario === 'facial_closeup' && subScores.facialExpressiveness < 60 && applicable.facialExpressiveness) {
    recommendations.unshift(`面部特写场景表情表现力仅 ${subScores.facialExpressiveness} 分，建议扩大眉眼嘴参数行程并补充 .exp3.json 表情。`);
  }
  if (analysis && analysis.summary.highIssues > 0) {
    recommendations.unshift(`动作连续性存在 ${analysis.summary.highIssues} 处高危顿挫/跳变，建议结合 storyboard(focus="anomalies") 逐帧核查。`);
  }

  return {
    scenario,
    clipId: clip?.id ?? null,
    clipName: clip?.name ?? null,
    score,
    grade: gradeFromScore(score),
    baseShowcaseScore: showcase.score,
    weights,
    effectiveWeights,
    subScores,
    facialDetail: {
      applicable: facialApplicable,
      facialMeshCount: facialMeshes.length,
      facialParamCount: facialParams.length,
      activeFacialParamCount,
      avgFacialRangePct,
      expressionCount,
      blendShapeTargets: showcase.blendShapeTargets,
    },
    motionSmoothnessDetail: {
      applicable: motionApplicable,
      highIssues: analysis?.summary.highIssues ?? 0,
      mediumIssues: analysis?.summary.mediumIssues ?? 0,
      totalDiscontinuities: analysis?.summary.totalDiscontinuities ?? 0,
      loopBreaks: analysis?.summary.loopBreaks ?? 0,
      flippedFrames,
    },
    roleBreakdown,
    recommendations: recommendations.slice(0, 8),
  };
}
