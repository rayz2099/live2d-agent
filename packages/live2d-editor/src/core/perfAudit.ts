/**
 * 跨平台运行时性能预算与分级审计引擎（纯 TS）。
 *
 * 结合静态结构统计（三角面/独立遮罩组/多轴关键格/DrawCall/VRAM 估算）
 * 与真实 CPU evaluateProject / PhysicsEngine 基准计时，按目标平台输出明确等级与优化建议。
 */

import { evaluateProject } from './eval';
import type { Live2dProject } from './model';
import { getExecutablePhysicsGroups } from './perfAuditHelper';
import { PhysicsEngine } from './physics';

export const PERF_PLATFORMS = ['mobile', 'web', 'vtuber_desktop', 'broadcast_4k'] as const;
export type PerfPlatform = (typeof PERF_PLATFORMS)[number];
export type PerfGrade = 'A' | 'B' | 'C' | 'D' | 'F';
export type BudgetStatus = 'pass' | 'warn' | 'exceeded';

export interface PlatformBudget {
  maxTriangles: number;
  maxDrawCalls: number;
  maxMaskGroups: number;
  maxVramMB: number;
  maxEvalMs: number;
  maxAtlasDim: number;
  maxMeshes: number;
}

export const PLATFORM_BUDGETS: Record<PerfPlatform, PlatformBudget> = {
  mobile: {
    maxTriangles: 15_000,
    maxDrawCalls: 120,
    maxMaskGroups: 12,
    maxVramMB: 96,
    maxEvalMs: 2.5,
    maxAtlasDim: 2048,
    maxMeshes: 120,
  },
  web: {
    maxTriangles: 35_000,
    maxDrawCalls: 220,
    maxMaskGroups: 24,
    maxVramMB: 192,
    maxEvalMs: 5.0,
    maxAtlasDim: 4096,
    maxMeshes: 220,
  },
  vtuber_desktop: {
    maxTriangles: 80_000,
    maxDrawCalls: 360,
    maxMaskGroups: 40,
    maxVramMB: 384,
    maxEvalMs: 8.0,
    maxAtlasDim: 4096,
    maxMeshes: 360,
  },
  broadcast_4k: {
    maxTriangles: 150_000,
    maxDrawCalls: 600,
    maxMaskGroups: 64,
    maxVramMB: 768,
    maxEvalMs: 12.0,
    maxAtlasDim: 4096,
    maxMeshes: 600,
  },
};

export interface PerfMetricCheck {
  metric: keyof PlatformBudget;
  actual: number;
  budget: number;
  ratio: number;
  status: BudgetStatus;
}

export interface PerfAuditReport {
  platform: PerfPlatform;
  score: number;
  grade: PerfGrade;
  budget: PlatformBudget;
  checks: PerfMetricCheck[];
  geometry: {
    totalMeshes: number;
    visibleMeshes: number;
    totalVertices: number;
    totalTriangles: number;
    maxMeshVertices: number;
    heavyMeshes: Array<{ id: string; name: string; vertices: number; triangles: number }>;
  };
  rigging: {
    warpCount: number;
    rotationCount: number;
    maxKeyGridAxes: number;
    over2AxisCount: number;
    totalKeyformCells: number;
    blendShapeBindings: number;
    glueCount: number;
    gluePairCount: number;
  };
  rendering: {
    maskedMeshCount: number;
    uniqueMaskGroups: number;
    isolatedGroupCount: number;
    nonNormalBlendCount: number;
    estimatedDrawCalls: number;
  };
  textures: {
    atlasPages: number;
    totalAtlasPixels: number;
    estimatedVramMB: number;
    maxPageDim: number;
    unusedAtlasPages: number;
  };
  physics: {
    groups: number;
    executableGroups: number;
    segments: number;
    totalCurves: number;
    totalCurveSegments: number;
  };
  benchmark: {
    iterations: number;
    avgEvalMs: number;
    p95EvalMs: number;
    estimatedMaxFps: number;
    avgPhysicsStepMs: number;
  };
  recommendations: string[];
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function gradeFromScore(score: number): PerfGrade {
  if (score >= 90) return 'A';
  if (score >= 78) return 'B';
  if (score >= 62) return 'C';
  if (score >= 45) return 'D';
  return 'F';
}

function statusOf(actual: number, budget: number): BudgetStatus {
  const ratio = budget > 0 ? actual / budget : 0;
  if (ratio > 1) return 'exceeded';
  if (ratio >= 0.8) return 'warn';
  return 'pass';
}

/** 运行静态性能分析 + 真实 CPU 求值基准测试，输出目标平台预算分级与优化建议。 */
export function auditRuntimePerformance(
  project: Live2dProject,
  opts?: { platform?: PerfPlatform; benchIterations?: number },
): PerfAuditReport {
  const platform = opts?.platform ?? 'web';
  if (!PERF_PLATFORMS.includes(platform)) {
    throw new Error(`performance platform 非法: "${String(platform)}"（支持：${PERF_PLATFORMS.join('/')}）`);
  }
  const iterations = opts?.benchIterations ?? 20;
  if (typeof iterations !== 'number' || !Number.isInteger(iterations) || iterations < 5 || iterations > 60) {
    throw new Error(`benchIterations 必须是 5..60 的整数（收到 ${String(opts?.benchIterations)}）`);
  }

  let visibleMeshes = 0;
  let totalVertices = 0;
  let totalTriangles = 0;
  let maxMeshVertices = 0;
  let maskedMeshCount = 0;
  let nonNormalBlendCount = 0;
  let over2AxisCount = 0;
  let maxKeyGridAxes = 0;
  let totalKeyformCells = 0;
  let blendShapeBindings = 0;
  const maskSignatures = new Set<string>();
  const usedPages = new Set<number>();
  const meshWeights: Array<{ id: string; name: string; vertices: number; triangles: number }> = [];

  // 经 evaluateProject 展开父级 Part 可见性级联、textureSource 重定向及隔离组复合遮罩，与真实渲染保持一致。
  const evalRest = evaluateProject(project, project.restPose, { bypassCache: true });

  for (const m of project.meshes) {
    const vCount = m.geometry ? Math.floor(m.geometry.positions.length / 2) : 0;
    const tCount = m.geometry ? Math.floor(m.geometry.indices.length / 3) : 0;
    totalVertices += vCount;
    totalTriangles += tCount;
    if (vCount > maxMeshVertices) maxMeshVertices = vCount;
    if (m.offsets) {
      if (m.offsets.axes.length > maxKeyGridAxes) maxKeyGridAxes = m.offsets.axes.length;
      if (m.offsets.axes.length > 2) over2AxisCount++;
      totalKeyformCells += m.offsets.cells.length;
    }
    blendShapeBindings += m.shapes.length;
    meshWeights.push({ id: m.id, name: m.name, vertices: vCount, triangles: tCount });
  }
  meshWeights.sort((a, b) => b.triangles - a.triangles || b.vertices - a.vertices);

  for (const em of evalRest.orderedMeshes) {
    if (!em.visible) continue;
    visibleMeshes++;
    const texTarget = em.textureSource ? evalRest.meshes[em.textureSource] ?? em : em;
    if (texTarget.page >= 0 && texTarget.page < project.textures.pages.length) usedPages.add(texTarget.page);
    if (em.maskedBy.length > 0) {
      maskedMeshCount++;
      maskSignatures.add(`${em.invertMask ? 'inv:' : 'norm:'}${[...new Set(em.maskedBy)].sort().join('|')}`);
    }
    if (em.blend !== 'NORMAL' || em.alphaBlend !== 'OVER') nonNormalBlendCount++;
  }

  let warpCount = 0;
  let rotationCount = 0;
  for (const d of project.deformers) {
    const grid = d.kind === 'warp' ? d.lattice : d.pivot;
    if (d.kind === 'warp') warpCount++;
    else rotationCount++;
    if (grid) {
      if (grid.axes.length > maxKeyGridAxes) maxKeyGridAxes = grid.axes.length;
      if (grid.axes.length > 2) over2AxisCount++;
      totalKeyformCells += grid.cells.length;
    }
    blendShapeBindings += d.shapes.length;
  }

  let isolatedGroupCount = 0;
  for (const p of project.parts) {
    blendShapeBindings += p.shapes.length;
    const ep = evalRest.parts[p.id];
    if (ep && ep.visible && ep.groupMode === 'ISOLATED') {
      isolatedGroupCount++;
      if (ep.maskedBy.length > 0) {
        maskSignatures.add(`${ep.invertMask ? 'inv:' : 'norm:'}${[...new Set(ep.maskedBy)].sort().join('|')}`);
      }
    }
  }
  const gluePairCount = project.glues.reduce((s, g) => s + g.pairs.length, 0);
  const uniqueMaskGroups = maskSignatures.size;
  const estimatedDrawCalls = visibleMeshes + uniqueMaskGroups + isolatedGroupCount * 2;

  const atlasPages = project.textures.pages.length;
  let totalAtlasPixels = 0;
  let maxPageDim = 0;
  for (const page of project.textures.pages) {
    totalAtlasPixels += page.width * page.height;
    const dim = Math.max(page.width, page.height);
    if (dim > maxPageDim) maxPageDim = dim;
  }
  // RGBA8 4B/px，乘以 1.33 计入 mipmap 链显存开销。
  const estimatedVramMB = round2((totalAtlasPixels * 4 * 1.33) / (1024 * 1024));
  const unusedAtlasPages = Math.max(0, atlasPages - usedPages.size);

  const physicsSegments = project.physics.groups.reduce((s, g) => s + g.segments.length, 0);
  const totalCurves = project.clips.reduce((s, c) => s + c.curves.length + c.targetCurves.length, 0);
  const totalCurveSegments = project.clips.reduce(
    (s, c) =>
      s +
      c.curves.reduce((cs, cv) => cs + cv.segments.length, 0) +
      c.targetCurves.reduce((cs, cv) => cs + cv.segments.length, 0),
    0,
  );

  // 真实 CPU 求值与物理步耗时基准（跨确定性多姿态采样）。
  const varying = project.parameters.filter((p) => Math.abs(p.max - p.min) > 1e-4);
  const evalSamples: number[] = [];
  for (let i = 0; i < iterations; i++) {
    const u = iterations > 1 ? i / (iterations - 1) : 0;
    const pose: Record<string, number> = { ...project.restPose };
    for (let pi = 0; pi < Math.min(8, varying.length); pi++) {
      const p = varying[pi]!;
      pose[p.id] = p.min + (p.max - p.min) * ((u + pi * 0.17) % 1);
    }
    const t0 = performance.now();
    evaluateProject(project, pose);
    evalSamples.push(Math.max(0, performance.now() - t0));
  }
  evalSamples.sort((a, b) => a - b);
  const avgEvalMs = round2(evalSamples.reduce((s, v) => s + v, 0) / evalSamples.length);
  const p95Idx = Math.max(0, Math.min(evalSamples.length - 1, Math.ceil(evalSamples.length * 0.95) - 1));
  const p95EvalMs = round2(evalSamples[p95Idx] ?? 0);
  const estimatedMaxFps = avgEvalMs > 0.01 ? Math.min(240, Math.round(1000 / avgEvalMs)) : 240;

  const executableGroups = getExecutablePhysicsGroups(project);
  let avgPhysicsStepMs = 0;
  if (executableGroups.length > 0) {
    const eng = new PhysicsEngine({ fps: project.physics.fps, groups: executableGroups }, project.parameters);
    eng.stabilization({ ...project.restPose });
    const pt0 = performance.now();
    const pSteps = 15;
    for (let i = 0; i < pSteps; i++) {
      const pose: Record<string, number> = { ...project.restPose };
      if (varying[0]) pose[varying[0].id] = varying[0].min + (varying[0].max - varying[0].min) * (i / pSteps);
      eng.evaluate(pose, 1 / 60);
    }
    avgPhysicsStepMs = round2(Math.max(0, performance.now() - pt0) / pSteps);
  }

  const budget = PLATFORM_BUDGETS[platform];
  const pairs: Array<[keyof PlatformBudget, number]> = [
    ['maxTriangles', totalTriangles],
    ['maxDrawCalls', estimatedDrawCalls],
    ['maxMaskGroups', uniqueMaskGroups],
    ['maxVramMB', estimatedVramMB],
    ['maxEvalMs', avgEvalMs],
    ['maxAtlasDim', maxPageDim],
    ['maxMeshes', visibleMeshes],
  ];
  const checks: PerfMetricCheck[] = pairs.map(([metric, actual]) => ({
    metric,
    actual,
    budget: budget[metric],
    ratio: budget[metric] > 0 ? round2(actual / budget[metric]) : 0,
    status: statusOf(actual, budget[metric]),
  }));

  let score = 100;
  for (const c of checks) {
    if (c.status === 'exceeded') {
      score -= Math.min(22, Math.round(10 + (c.ratio - 1) * 18));
    } else if (c.status === 'warn') {
      score -= 4;
    }
  }
  if (over2AxisCount > 0) score -= Math.min(18, over2AxisCount * 6);
  if (unusedAtlasPages > 0) score -= Math.min(8, unusedAtlasPages * 4);
  score = Math.max(0, Math.min(100, score));

  const recommendations: string[] = [];
  if (over2AxisCount > 0) {
    recommendations.push(`存在 ${over2AxisCount} 个绑定 >2 轴的笛卡尔积网格/变形器，建议拆分为正交父子层级或改用 BlendShape。`);
  }
  if (unusedAtlasPages > 0) {
    recommendations.push(`存在 ${unusedAtlasPages} 张未被引用的图集页，建议调用 l2d_optimize_atlases 无损压缩重排。`);
  }
  for (const c of checks) {
    if (c.status !== 'exceeded') continue;
    if (c.metric === 'maxTriangles') recommendations.push(`三角面数 ${c.actual} 超出 ${platform} 预算 ${c.budget}，建议对配饰/背景执行轻量 batch_remesh。`);
    else if (c.metric === 'maxDrawCalls') recommendations.push(`估算 DrawCall ${c.actual} 超出 ${platform} 预算 ${c.budget}，建议合并非必要独立遮罩组或隔离组。`);
    else if (c.metric === 'maxMaskGroups') recommendations.push(`独立遮罩组 ${c.actual} 超出 ${platform} 预算 ${c.budget}，建议复用相同 maskedBy 集合。`);
    else if (c.metric === 'maxVramMB') recommendations.push(`估算显存 ${c.actual}MB 超出 ${platform} 预算 ${c.budget}MB，建议降低单页分辨率或调用 l2d_optimize_atlases。`);
    else if (c.metric === 'maxEvalMs') recommendations.push(`单帧 CPU 求值均值 ${c.actual}ms 超出 ${platform} 预算 ${c.budget}ms，建议精简顶点数与多轴 KeyGrid。`);
    else if (c.metric === 'maxAtlasDim') recommendations.push(`图集单边 ${c.actual}px 超出 ${platform} 预算 ${c.budget}px，建议拆分为 2048px 页。`);
    else if (c.metric === 'maxMeshes') recommendations.push(`可见网格数 ${c.actual} 超出 ${platform} 预算 ${c.budget}，建议合并静止装饰层。`);
  }

  return {
    platform,
    score,
    grade: gradeFromScore(score),
    budget,
    checks,
    geometry: {
      totalMeshes: project.meshes.length,
      visibleMeshes,
      totalVertices,
      totalTriangles,
      maxMeshVertices,
      heavyMeshes: meshWeights.slice(0, 8),
    },
    rigging: {
      warpCount,
      rotationCount,
      maxKeyGridAxes,
      over2AxisCount,
      totalKeyformCells,
      blendShapeBindings,
      glueCount: project.glues.length,
      gluePairCount,
    },
    rendering: {
      maskedMeshCount,
      uniqueMaskGroups,
      isolatedGroupCount,
      nonNormalBlendCount,
      estimatedDrawCalls,
    },
    textures: {
      atlasPages,
      totalAtlasPixels,
      estimatedVramMB,
      maxPageDim,
      unusedAtlasPages,
    },
    physics: {
      groups: project.physics.groups.length,
      executableGroups: executableGroups.length,
      segments: physicsSegments,
      totalCurves,
      totalCurveSegments,
    },
    benchmark: {
      iterations,
      avgEvalMs,
      p95EvalMs,
      estimatedMaxFps,
      avgPhysicsStepMs,
    },
    recommendations,
  };
}
