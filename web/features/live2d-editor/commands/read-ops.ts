import { inferSuspensionAxisDeg, measureWorldBounds } from "../../../../packages/live2d-editor/src/core/curvatureRig";
import { evaluateProject } from "../../../../packages/live2d-editor/src/core/eval";
import type { Live2dProject } from "../../../../packages/live2d-editor/src/core/model";
import {
  PERF_PLATFORMS,
  auditRuntimePerformance,
  type PerfPlatform,
} from "../../../../packages/live2d-editor/src/core/perfAudit";
import { classifyMeshMotionRole } from "../../../../packages/live2d-editor/src/core/procrustesAudit";
import {
  SCORING_SCENARIOS,
  evaluateScenarioScore,
  type ScoringScenario,
} from "../../../../packages/live2d-editor/src/core/scenarioScoring";
import { auditShowcaseQuality } from "../../../../packages/live2d-editor/src/core/showcaseAudit";
import { validateProject } from "../../../../packages/live2d-editor/src/core/validate";
import { resolveActiveKeysForSelection } from "../../../../packages/live2d-editor/src/store/actions/parameter";
import { auditRenderedPixelCoverage } from "../../../../packages/live2d-editor/src/render/pixelCoverage";
import { assets } from "../../../../packages/live2d-editor/src/store/assets";
import { docStore } from "../../../../packages/live2d-editor/src/store/doc";
import { getUiRevisions, uiStore } from "../../../../packages/live2d-editor/src/store/ui";
import { viewportApi } from "../../../../packages/live2d-editor/src/editor/viewport/Viewport";
import type { L2dCanvasContext, L2dCommandDeps, L2dRpcOutput, Live2dEditorStageMode } from "../types";

/** 构造浏览器端当前实时 Live2D 画布上下文，供 WS 上报与对话发送透传。 */
export function buildL2dCanvasContext(
  stageMode: Live2dEditorStageMode,
  agentLock = false,
): L2dCanvasContext {
  const project = docStore.get();
  const ui = uiStore.get();
  const partMap = new Map(project.parts.map((p) => [p.id, p]));
  const defMap = new Map(project.deformers.map((d) => [d.id, d]));
  const meshMap = new Map(project.meshes.map((m) => [m.id, m]));
  const paramMap = new Map(project.parameters.map((p) => [p.id, p]));

  const paramValues: Record<string, number> = {};
  for (const p of project.parameters) {
    paramValues[p.id] = ui.paramValues[p.id] ?? p.default;
  }

  const selParamId = ui.selection.parameterId;
  const selParam = selParamId ? paramMap.get(selParamId) ?? null : null;
  const selParamValue = selParam ? (paramValues[selParam.id] ?? selParam.default) : null;
  let onKey = false;
  if (selParam && selParamValue !== null) {
    const keys = resolveActiveKeysForSelection(project, selParam.id, ui.selection.meshIds, ui.selection.deformerIds);
    onKey = keys.some((k) => Math.abs(k - selParamValue) <= 0.001);
  }

  const clip = ui.activeClipId ? project.clips.find((c) => c.id === ui.activeClipId) ?? null : project.clips[0] ?? null;
  const [vw, vh] = viewportApi.size();

  return {
    stageMode,
    mode: ui.mode,
    activeTool: ui.tool,
    editLevel: ui.editLevel,
    selectedPartIds: [...ui.selection.partIds],
    selectedPartNames: ui.selection.partIds.map((id) => partMap.get(id)?.name ?? id),
    selectedDeformerIds: [...ui.selection.deformerIds],
    selectedDeformerNames: ui.selection.deformerIds.map((id) => defMap.get(id)?.name ?? id),
    selectedMeshIds: [...ui.selection.meshIds],
    selectedMeshNames: ui.selection.meshIds.map((id) => meshMap.get(id)?.name ?? id),
    selectedParameterId: selParam?.id ?? null,
    selectedParameterName: selParam?.name ?? null,
    selectedParameterValue: selParamValue,
    selectedParameterOnKey: onKey,
    selectedClipId: clip?.id ?? null,
    selectedClipName: clip?.name ?? null,
    parameterValues: paramValues,
    time: ui.time,
    fps: clip?.fps ?? 30,
    playing: ui.playing,
    viewport: {
      zoom: ui.camera.zoom,
      panX: ui.camera.x,
      panY: ui.camera.y,
      width: vw,
      height: vh,
    },
    annotationCount: ui.annotations.length,
    counts: {
      partCount: project.parts.length,
      deformerCount: project.deformers.length,
      meshCount: project.meshes.length,
      parameterCount: project.parameters.length,
      clipCount: project.clips.length,
      glueCount: project.glues.length,
    },
    revision: docStore.documentRevision,
    documentRevision: docStore.documentRevision,
    revisions: {
      documentRevision: docStore.documentRevision,
      saveRevision: docStore.saveRevision,
      ...getUiRevisions(),
    },
    canUndo: docStore.canUndo,
    canRedo: docStore.canRedo,
    agentLock,
    updatedAt: new Date().toISOString(),
  };
}

function boundsOf(pts: readonly number[] | null | undefined) {
  if (!pts || pts.length < 2) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i + 1 < pts.length; i += 2) {
    const x = pts[i]!;
    const y = pts[i + 1]!;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return Number.isFinite(minX)
    ? { minX: Math.round(minX * 100) / 100, minY: Math.round(minY * 100) / 100, maxX: Math.round(maxX * 100) / 100, maxY: Math.round(maxY * 100) / 100 }
    : null;
}

function summarizeDeformer(
  d: Live2dProject["deformers"][number],
  includeGeometry: boolean,
  restScene: ReturnType<typeof evaluateProject> | null,
) {
  const axes = d.kind === "warp" ? (d.lattice?.axes ?? []) : (d.pivot?.axes ?? []);
  const restDef = restScene?.deformers[d.id];
  return {
    id: d.id,
    name: d.name,
    kind: d.kind,
    parent: d.parent,
    part: d.part,
    visible: d.visible,
    enabled: d.enabled,
    opacity: d.opacity,
    axes: axes.map((a) => ({ parameter: a.parameter, keys: a.keys })),
    blendShapeParams: d.shapes.map((b) => ({ parameter: b.parameter, keys: b.keys })),
    channelKeys: Object.keys(d.channels),
    ...(d.kind === "warp"
      ? { rows: d.rows, columns: d.columns, bilinear: d.bilinear, cellCount: d.lattice?.cells.length ?? 0 }
      : { baseAngle: d.baseAngle, flipX: d.flipX, flipY: d.flipY, cellCount: d.pivot?.cells.length ?? 0 }),
    ...(includeGeometry
      ? {
          worldBounds: d.kind === "warp" ? boundsOf(restDef?.worldLattice) : null,
          ...(d.kind === "warp" ? { lattice: d.lattice } : { pivot: d.pivot }),
          shapes: d.shapes,
          channels: d.channels,
        }
      : {}),
  };
}

function summarizeMesh(
  m: Live2dProject["meshes"][number],
  includeGeometry: boolean,
  compactHints: boolean,
  scene: ReturnType<typeof evaluateProject> | null,
  paths: Live2dProject["authoring"]["paths"],
  vertexGroups: Live2dProject["authoring"]["vertexGroups"],
) {
  const meshPaths = paths.filter((p) => p.mesh === m.id);
  const meshGroups = vertexGroups
    .filter((g) => g.mesh === m.id)
    .map((g) => ({
      name: g.name,
      kind: g.kind,
      nonZeroCount: g.weights.reduce((acc, w) => acc + (w > 1e-4 ? 1 : 0), 0),
    }));
  const worldPos = scene?.meshes[m.id]?.positions;
  const needHints = includeGeometry || compactHints;
  let spineHints: { worldSpan: number; suggestedAxisAngleDeg: number; suggestedRootPin: { x: number; y: number; radius: number } } | undefined;
  if (needHints && worldPos && worldPos.length >= 6) {
    const b = measureWorldBounds(worldPos);
    const axisDeg = Math.round(inferSuspensionAxisDeg(worldPos) * 10) / 10;
    const rad = (axisDeg * Math.PI) / 180;
    const ax = Math.sin(rad);
    const ay = Math.cos(rad);
    let minS = Infinity;
    let rx = 0;
    let ry = 0;
    let cnt = 0;
    const pts: Array<{ s: number; x: number; y: number }> = [];
    for (let i = 0; i + 1 < worldPos.length; i += 2) {
      const x = worldPos[i]!;
      const y = worldPos[i + 1]!;
      const s = x * ax + y * ay;
      if (s < minS) minS = s;
      pts.push({ s, x, y });
    }
    const maxRootS = minS + Math.max(8, (b.span || 1) * 0.12);
    for (const pt of pts) {
      if (pt.s <= maxRootS) {
        rx += pt.x;
        ry += pt.y;
        cnt++;
      }
    }
    spineHints = {
      worldSpan: Math.round(b.span * 10) / 10,
      suggestedAxisAngleDeg: axisDeg,
      suggestedRootPin: {
        x: Math.round((cnt > 0 ? rx / cnt : (b.minX + b.maxX) / 2) * 10) / 10,
        y: Math.round((cnt > 0 ? ry / cnt : b.minY) * 10) / 10,
        radius: Math.max(16, Math.round(b.span * 0.18)),
      },
    };
  }
  return {
    id: m.id,
    name: m.name,
    motionRole: classifyMeshMotionRole(m.name),
    parent: m.parent,
    tile: m.tile,
    drawOrder: m.drawOrder,
    opacity: m.opacity,
    visible: m.visible,
    blend: m.blend,
    alphaBlend: m.alphaBlend,
    maskedBy: m.maskedBy,
    invertMask: m.invertMask,
    culling: m.culling,
    vertexCount: m.geometry ? Math.floor(m.geometry.positions.length / 2) : 0,
    triangleCount: m.geometry ? Math.floor(m.geometry.indices.length / 3) : 0,
    axes: m.offsets?.axes.map((a) => ({ parameter: a.parameter, keys: a.keys })) ?? [],
    blendShapeParams: m.shapes.map((b) => ({ parameter: b.parameter, keys: b.keys })),
    channelKeys: Object.keys(m.channels),
    deformPathIds: meshPaths.map((p) => p.id),
    ...(meshGroups.length > 0 ? { vertexGroups: meshGroups } : {}),
    ...(needHints ? { worldBounds: boundsOf(worldPos), ...(spineHints ?? {}) } : {}),
    ...(includeGeometry
      ? {
          shapes: m.shapes,
          channels: m.channels,
          paths: meshPaths,
        }
      : {}),
  };
}

function matchTarget(item: { id: string | null; name?: string }, targetSet: ReadonlySet<string> | null): boolean {
  if (!targetSet) return true;
  if (item.id && targetSet.has(item.id)) return true;
  if (item.name && targetSet.has(item.name)) return true;
  return false;
}

/** l2d_get_context：读取当前浏览器 Live2D 画布实时上下文与可选工程摘要。 */
export function execGetContext(args: Record<string, unknown>, deps: L2dCommandDeps): L2dRpcOutput {
  const includeSummary = args.includeSummary !== false;
  const context = buildL2dCanvasContext(deps.stageMode, deps.getAgentLock());
  if (!includeSummary) {
    return { result: { ...context, counts: undefined } };
  }
  const project = docStore.get();
  return {
    result: {
      ...context,
      annotations: uiStore.get().annotations,
      runtime: project.authoring.runtime,
      canvas: project.canvas,
      ghostActive: uiStore.get().ghostProject !== null,
      undoLabel: docStore.undoLabel ?? null,
      redoLabel: docStore.redoLabel ?? null,
    },
  };
}

function applyFieldProjection(payload: Record<string, unknown>, fields: string[] | undefined): Record<string, unknown> {
  if (!fields || fields.length === 0) return payload;
  const out: Record<string, unknown> = {};
  if ("scope" in payload) out.scope = payload.scope;
  for (const field of fields) {
    if (field in payload) out[field] = payload[field];
  }
  return out;
}

/** l2d_inspect：按 scope 与可选 target/targets 批量检查工程结构；支持字段裁剪、片段筛选与透明底真实像素漏边检测。 */
export function execInspect(args: Record<string, unknown>, _deps: L2dCommandDeps): L2dRpcOutput {
  const scope = typeof args.scope === "string" ? args.scope : "all";
  const singleTarget = typeof args.target === "string" && args.target.trim() ? args.target.trim() : undefined;
  const batchTargets = Array.isArray(args.targets)
    ? args.targets.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim())
    : [];
  const targetList = [...new Set([...(singleTarget ? [singleTarget] : []), ...batchTargets])];
  const targetSet = targetList.length > 0 ? new Set(targetList) : null;
  const includeGeometry = args.includeGeometry === true;
  const compactHints = Boolean(targetSet && (args.compact !== false || includeGeometry));
  const poseMode = args.pose === "current" ? "current" : "rest";
  const clipQuery = typeof args.clip === "string" && args.clip.trim() ? args.clip.trim() : undefined;
  const includeParameterTree =
    typeof args.includeParameterTree === "boolean" ? args.includeParameterTree : !targetSet;
  const includeTopMovingMeshes = args.includeTopMovingMeshes !== false;
  const includeRecommendations = args.includeRecommendations !== false;
  const checkPixels = args.checkPixels === true;
  if (args.includePhysics !== undefined && typeof args.includePhysics !== "boolean") {
    throw new Error("l2d_inspect.includePhysics 必须是 boolean");
  }
  const includePhysics = typeof args.includePhysics === "boolean" ? args.includePhysics : true;
  let scenario: ScoringScenario | undefined;
  if (args.scenario !== undefined) {
    if (typeof args.scenario !== "string" || !SCORING_SCENARIOS.includes(args.scenario as ScoringScenario)) {
      throw new Error(`l2d_inspect.scenario 非法: ${String(args.scenario)}（支持：${SCORING_SCENARIOS.join("/")}）`);
    }
    if (scope !== "showcase") {
      throw new Error(`l2d_inspect.scenario 仅在 scope="showcase" 时生效（当前 scope="${scope}"）`);
    }
    scenario = args.scenario as ScoringScenario;
  }
  let platform: PerfPlatform | undefined;
  if (args.platform !== undefined) {
    if (typeof args.platform !== "string" || !PERF_PLATFORMS.includes(args.platform as PerfPlatform)) {
      throw new Error(`l2d_inspect.platform 非法: ${String(args.platform)}（支持：${PERF_PLATFORMS.join("/")}）`);
    }
    if (scope !== "performance") {
      throw new Error(`l2d_inspect.platform 仅在 scope="performance" 时生效（当前 scope="${scope}"）`);
    }
    platform = args.platform as PerfPlatform;
  }
  let benchIterations: number | undefined;
  if (args.benchIterations !== undefined) {
    if (typeof args.benchIterations !== "number" || !Number.isInteger(args.benchIterations) || args.benchIterations < 5 || args.benchIterations > 60) {
      throw new Error(`l2d_inspect.benchIterations 必须是 5..60 的整数（收到 ${String(args.benchIterations)}）`);
    }
    if (scope !== "performance") {
      throw new Error(`l2d_inspect.benchIterations 仅在 scope="performance" 时生效（当前 scope="${scope}"）`);
    }
    benchIterations = args.benchIterations;
  }
  let fields: string[] | undefined;
  if (args.fields !== undefined) {
    if (!Array.isArray(args.fields) || args.fields.length === 0 || !args.fields.every((f) => typeof f === "string" && f.trim().length > 0)) {
      throw new Error("l2d_inspect.fields 必须是非空字符串数组");
    }
    fields = args.fields.map((f) => f.trim());
  }
  const project = docStore.get();
  const matchedClip = clipQuery
    ? project.clips.find((c) => c.id === clipQuery || c.name === clipQuery) ?? null
    : null;
  if (clipQuery && !matchedClip) {
    throw new Error(`未找到动作片段：${clipQuery}`);
  }
  const evalPose = poseMode === "current" ? { ...project.restPose, ...uiStore.get().paramValues } : project.restPose;
  const restScene = includeGeometry || compactHints ? evaluateProject(project, evalPose, { skipGlues: true, bypassCache: true }) : null;

  const parts = project.parts
    .filter((p) => matchTarget(p, targetSet))
    .map((p) => ({
      id: p.id,
      name: p.name,
      visible: p.visible,
      groupMode: p.groupMode,
      drawOrder: p.drawOrder,
      childCount: p.children.length,
      children: p.children,
      composite: p.composite,
    }));
  const deformers = project.deformers
    .filter((d) => matchTarget(d, targetSet))
    .map((d) => summarizeDeformer(d, includeGeometry, restScene));
  const meshes = project.meshes
    .filter((m) => matchTarget(m, targetSet))
    .map((m) => summarizeMesh(m, includeGeometry, compactHints, restScene, project.authoring.paths, project.authoring.vertexGroups));
  const parameters = project.parameters.filter((p) => matchTarget(p, targetSet));
  const physics = project.physics.groups.filter((g) => matchTarget(g, targetSet));
  const clips = project.clips.filter((c) => matchTarget(c, targetSet)).map((c) => ({
    id: c.id,
    name: c.name,
    duration: c.duration,
    fps: c.fps,
    loop: c.loop,
    curveCount: c.curves.length,
    targetCurveCount: c.targetCurves.length,
    eventCount: c.events.length,
  }));
  const glues = project.glues.filter((g) => matchTarget({ id: g.id, name: `${g.meshA}:${g.meshB}` }, targetSet));
  const report = validateProject(project);
  const issues = targetSet ? report.issues.filter((it) => it.targetId !== undefined && targetSet.has(it.targetId)) : report.issues;
  const atlasPages = project.textures.pages;
  const totalAtlasPixels = atlasPages.reduce((acc, p) => acc + p.width * p.height, 0);
  const atlasSummary = {
    pages: atlasPages.length,
    totalPixels: totalAtlasPixels,
    totalMegapixels: Math.round((totalAtlasPixels / 1_000_000) * 10) / 10,
    dimensions: atlasPages.map((p) => `${p.width}x${p.height}`),
  };

  switch (scope) {
    case "parts":
      return { result: applyFieldProjection({ scope, parts }, fields) };
    case "deformers":
      return { result: applyFieldProjection({ scope, deformers }, fields) };
    case "meshes":
      return { result: applyFieldProjection({ scope, meshes }, fields) };
    case "parameters":
      return {
        result: applyFieldProjection(
          {
            scope,
            parameters,
            ...(includeParameterTree ? { parameterTree: project.parameterTree } : {}),
            parameterLinks: project.parameterLinks,
          },
          fields,
        ),
      };
    case "physics":
      return { result: applyFieldProjection({ scope, physics, fps: project.physics.fps }, fields) };
    case "clips":
      return { result: applyFieldProjection({ scope, clips }, fields) };
    case "glues":
      return { result: applyFieldProjection({ scope, glues }, fields) };
    case "issues":
      return { result: applyFieldProjection({ scope, valid: report.valid, issues, lossPreview: report.lossPreview, atlasSummary }, fields) };
    case "showcase": {
      const rawSteps = typeof args.sampleSteps === "number" && Number.isFinite(args.sampleSteps) ? Math.round(args.sampleSteps) : 16;
      const sampleSteps = Math.max(2, Math.min(64, rawSteps));
      const showcase = auditShowcaseQuality(project, { sampleSteps });
      const filteredClips = (matchedClip ? showcase.clips.filter((c) => c.clipId === matchedClip.id) : showcase.clips).map((c) => {
        if (includeTopMovingMeshes) return c;
        const { topMovingMeshes: _tm, unusedHighAreaMeshes: _uh, ...restClip } = c;
        return restClip;
      });
      let pixelBorderCoverage: ReturnType<typeof auditRenderedPixelCoverage> | undefined;
      if (checkPixels) {
        if (args.pixelScanMode !== undefined && args.pixelScanMode !== "sampled" && args.pixelScanMode !== "frame_by_frame") {
          throw new Error(`l2d_inspect.pixelScanMode 仅支持 sampled/frame_by_frame，收到：${String(args.pixelScanMode)}`);
        }
        const pixelFps =
          args.pixelFps === undefined
            ? undefined
            : typeof args.pixelFps === "number" && Number.isFinite(args.pixelFps)
              ? args.pixelFps
              : (() => { throw new Error("l2d_inspect.pixelFps 必须是有限数字"); })();
        const pixelSampleCount =
          args.pixelSampleCount === undefined
            ? undefined
            : typeof args.pixelSampleCount === "number" && Number.isFinite(args.pixelSampleCount)
              ? args.pixelSampleCount
              : (() => { throw new Error("l2d_inspect.pixelSampleCount 必须是有限数字"); })();
        const scanMode: "sampled" | "frame_by_frame" =
          (args.pixelScanMode as "sampled" | "frame_by_frame" | undefined) ?? (pixelFps !== undefined ? "frame_by_frame" : "sampled");
        pixelBorderCoverage = auditRenderedPixelCoverage(project, assets.asTextureSource(), {
          clipId: matchedClip?.id,
          scanMode,
          ...(pixelFps !== undefined ? { fps: pixelFps } : {}),
          ...(pixelSampleCount !== undefined ? { sampleCount: pixelSampleCount } : {}),
          includePhysics,
        });
      }
      const scenarioScore = scenario
        ? evaluateScenarioScore(project, scenario, {
            clipId: matchedClip?.id,
            sampleSteps,
            includePhysics,
            showcase,
          })
        : undefined;
      const payload: Record<string, unknown> = {
        scope,
        ...showcase,
        clips: filteredClips,
        atlasSummary,
        ...(pixelBorderCoverage ? { pixelBorderCoverage } : {}),
        ...(scenarioScore ? { scenarioScore } : {}),
      };
      if (!includeRecommendations) delete payload.recommendations;
      return { result: applyFieldProjection(payload, fields) };
    }
    case "performance": {
      const perf = auditRuntimePerformance(project, { platform, benchIterations });
      return { result: applyFieldProjection({ scope, ...perf }, fields) };
    }
    case "all": {
      const payload: Record<string, unknown> = {
        scope: "all",
        canvas: project.canvas,
        runtime: project.authoring.runtime,
        parts,
        deformers,
        meshes,
        parameters,
        ...(includeParameterTree ? { parameterTree: project.parameterTree } : {}),
        parameterLinks: project.parameterLinks,
        physics,
        clips,
        glues,
        issues,
        lossPreview: report.lossPreview,
        atlasSummary,
      };
      return { result: applyFieldProjection(payload, fields) };
    }
    default:
      throw new Error(`不支持的 inspect scope：${scope}`);
  }
}

/** l2d_ghost_preview：非破坏性地开启/关闭 Ghost 残影候选预览（不写入撤销栈）。 */
export function execGhostPreview(args: Record<string, unknown>, _deps: L2dCommandDeps): L2dRpcOutput {
  const enabled = args.enabled === true;
  if (!enabled) {
    uiStore.patch({ ghostProject: null });
    return { result: { ok: true, enabled: false } };
  }

  // 若显式传入候选 project 快照则预览候选；否则以当前工程快照叠加可选 referenceParams 作为残影参考。
  const base = docStore.get();
  const rawCandidate = args.ghostProject;
  const clone: Live2dProject =
    rawCandidate && typeof rawCandidate === "object"
      ? structuredClone(rawCandidate as Live2dProject)
      : structuredClone(base);

  if (args.referenceParams && typeof args.referenceParams === "object" && !Array.isArray(args.referenceParams)) {
    const refs = args.referenceParams as Record<string, unknown>;
    for (const p of clone.parameters) {
      const next = refs[p.id];
      if (typeof next === "number" && Number.isFinite(next)) {
        clone.restPose[p.id] = next;
      }
    }
  }

  uiStore.patch({ ghostProject: clone });
  return {
    result: {
      ok: true,
      enabled: true,
      opacity: typeof args.opacity === "number" ? args.opacity : 0.4,
      tint: typeof args.tint === "string" ? args.tint : "#38bdf8",
    },
  };
}

/** l2d_undo_redo：操作共享 300 步撤销栈或创建不可变检查点。 */
export async function execUndoRedo(args: Record<string, unknown>, deps: L2dCommandDeps): Promise<L2dRpcOutput> {
  const action = typeof args.action === "string" ? args.action : "";
  const rawSteps = typeof args.steps === "number" && Number.isFinite(args.steps) ? Math.floor(args.steps) : 1;
  const steps = Math.max(1, Math.min(20, rawSteps));

  if (action === "history") {
    return {
      result: {
        canUndo: docStore.canUndo,
        canRedo: docStore.canRedo,
        undoLabel: docStore.undoLabel ?? null,
        redoLabel: docStore.redoLabel ?? null,
        revision: docStore.documentRevision,
        documentRevision: docStore.documentRevision,
        saveRevision: docStore.saveRevision,
        dirty: docStore.dirty,
      },
    };
  }

  if (action === "checkpoint") {
    const label = typeof args.label === "string" && args.label.trim() ? args.label.trim() : `AI 检查点 ${new Date().toLocaleTimeString()}`;
    const ok = await deps.flushSnapshot(label);
    if (!ok) throw new Error("创建检查点失败：请确认当前标签页持有写租约");
    return { result: { ok: true, action: "checkpoint", label, revision: docStore.revision } };
  }

  if (action === "undo") {
    let applied = 0;
    const undoneLabels: string[] = [];
    for (let i = 0; i < steps && docStore.canUndo; i++) {
      undoneLabels.push(docStore.undoLabel ?? "未命名操作");
      docStore.undo();
      applied++;
    }
    return {
      result: {
        ok: true,
        action: "undo",
        applied,
        undoneLabels,
        revision: docStore.revision,
        canUndo: docStore.canUndo,
        canRedo: docStore.canRedo,
      },
    };
  }

  if (action === "redo") {
    let applied = 0;
    const redoneLabels: string[] = [];
    for (let i = 0; i < steps && docStore.canRedo; i++) {
      redoneLabels.push(docStore.redoLabel ?? "未命名操作");
      docStore.redo();
      applied++;
    }
    return {
      result: {
        ok: true,
        action: "redo",
        applied,
        redoneLabels,
        revision: docStore.revision,
        canUndo: docStore.canUndo,
        canRedo: docStore.canRedo,
      },
    };
  }

  throw new Error(`不支持的 l2d_undo_redo action：${action}`);
}
