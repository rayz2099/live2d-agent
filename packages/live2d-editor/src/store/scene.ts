import { evaluateProject } from '../core/eval';
import type { EvaluatedScene } from '../core/eval';
import { evaluateClip } from '../core/motion';
import { PhysicsEngine } from '../core/physics';
import type { Live2dProject } from '../core/model';
import { docStore } from './doc';
import type { Camera } from './types';
import { uiStore } from './ui';

let cachedRev = -1;
let cachedParamValues: number[] = [];
let cachedModelOpacity: number | undefined = undefined;
let cachedPartOpacityKeys: string[] = [];
let cachedPartOpacityVals: number[] = [];
let cachedScene: EvaluatedScene | null = null;
let cachedGhostProject: Live2dProject | null = null;
let cachedGhostSig = '';
let cachedGhostScene: EvaluatedScene | null = null;

let physicsEngine: PhysicsEngine | null = null;
let physicsProjectRev = -1;
let physicsEpoch = -1;
let physicsLastWind = 0;
let lastPhysicsMs = 0;
let lastPhysicsParams: Record<string, number> = {};

function paramSignature(params: Record<string, number>): string {
  const keys = Object.keys(params).sort();
  let sig = '';
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    sig += `${key}=${(params[key] ?? 0).toFixed(4)};`;
  }
  return sig;
}

function sameSceneInputs(
  project: Live2dProject,
  params: Record<string, number>,
  modelOpacity: number | undefined,
  partOpacities: Record<string, number> | undefined,
): boolean {
  if (modelOpacity !== cachedModelOpacity) return false;
  const pList = project.parameters;
  if (cachedParamValues.length !== pList.length) return false;
  for (let i = 0; i < pList.length; i++) {
    const v = params[pList[i]!.id] ?? 0;
    if (Math.abs(v - cachedParamValues[i]!) > 1e-5) return false;
  }
  const po = partOpacities;
  if (!po) return cachedPartOpacityKeys.length === 0;
  let count = 0;
  for (const key in po) {
    const idx = cachedPartOpacityKeys.indexOf(key);
    if (idx < 0 || Math.abs((po[key] ?? 0) - cachedPartOpacityVals[idx]!) > 1e-5) return false;
    count++;
  }
  return count === cachedPartOpacityKeys.length;
}

function storeSceneInputs(
  project: Live2dProject,
  params: Record<string, number>,
  modelOpacity: number | undefined,
  partOpacities: Record<string, number> | undefined,
): void {
  const pList = project.parameters;
  if (cachedParamValues.length !== pList.length) cachedParamValues = new Array(pList.length);
  for (let i = 0; i < pList.length; i++) cachedParamValues[i] = params[pList[i]!.id] ?? 0;
  cachedModelOpacity = modelOpacity;
  if (!partOpacities) {
    cachedPartOpacityKeys = [];
    cachedPartOpacityVals = [];
    return;
  }
  const keys = Object.keys(partOpacities);
  cachedPartOpacityKeys = keys;
  cachedPartOpacityVals = keys.map((k) => partOpacities[k] ?? 0);
}

/** 构造包含默认值、动画剪辑与可选物理叠加的当前参数表。 */
export function resolveActiveParameters(project: Live2dProject, dtSeconds?: number): {
  params: Record<string, number>;
  modelOpacity: number | undefined;
  partOpacities: Record<string, number> | undefined;
} {
  const ui = uiStore.get();
  const base: Record<string, number> = {};
  for (const param of project.parameters) {
    base[param.id] = ui.paramValues[param.id] ?? param.default;
  }

  let params = base;
  let modelOpacity: number | undefined;
  let partOpacities: Record<string, number> | undefined;
  // 收集当前动画片段已显式编排的参数，避免实时物理以默认零风力将其抹平。
  let authoredParams: Set<string> | null = null;

  if (ui.mode === 'animation' && project.clips.length > 0) {
    const clip = project.clips.find((item) => item.id === ui.activeClipId) ?? project.clips[0];
    if (clip) {
      const evaluated = evaluateClip(clip, ui.time, base, 1, { roles: project.parameterRoles });
      params = evaluated.parameters;
      if (evaluated.modelOpacity !== null) modelOpacity = evaluated.modelOpacity;
      if (Object.keys(evaluated.partOpacity).length > 0) partOpacities = evaluated.partOpacity;
      if (clip.curves.length > 0) {
        authoredParams = new Set();
        for (let i = 0; i < clip.curves.length; i++) {
          authoredParams.add(clip.curves[i]!.parameter);
        }
      }
    }
  }

  const runPhysics =
    ui.physicsEnabled &&
    (ui.view.physics || (ui.mode === 'animation' && ui.playing)) &&
    project.physics.groups.length > 0;
  if (runPhysics) {
    const needsRebuild =
      !physicsEngine || physicsEpoch !== docStore.epoch || physicsProjectRev !== docStore.revision;
    if (needsRebuild) {
      physicsEngine = new PhysicsEngine(project.physics, project.parameters, {
        wind: { x: ui.physicsWind, y: 0 },
      });
      // stabilization 会就地写回物理输出参数，传入副本以免抹平已编排动画曲线。
      physicsEngine.stabilization({ ...params });
      physicsEpoch = docStore.epoch;
      physicsProjectRev = docStore.revision;
      physicsLastWind = ui.physicsWind;
      lastPhysicsParams = {};
      lastPhysicsMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    } else if (Math.abs(physicsLastWind - ui.physicsWind) > 1e-4) {
      // 仅动态更新风场外力而不重建求解器，保留当前摆链速度与回弹惯性。
      physicsEngine!.setOptions({ wind: { x: ui.physicsWind, y: 0 } });
      physicsLastWind = ui.physicsWind;
    }
    const physicsOutputIds = new Set<string>();
    for (let g = 0; g < project.physics.groups.length; g++) {
      const outputs = project.physics.groups[g]!.outputs;
      for (let o = 0; o < outputs.length; o++) {
        physicsOutputIds.add(outputs[o]!.parameter);
      }
    }
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const dt = dtSeconds ?? Math.min(0.05, Math.max(0, (now - lastPhysicsMs) / 1000));
    lastPhysicsMs = now;
    if (dt > 0) {
      const simParams = { ...params };
      physicsEngine!.evaluate(simParams, dt);
      const nextOut: Record<string, number> = {};
      for (const outId of physicsOutputIds) {
        if (authoredParams && authoredParams.has(outId)) continue;
        const val = simParams[outId];
        if (val !== undefined) {
          params[outId] = val;
          nextOut[outId] = val;
        }
      }
      lastPhysicsParams = nextOut;
    } else {
      // 暂停或拖时间轴时只回填未编排的物理输出缓存，绝不污染头/眼/身体等非物理参数。
      for (const outId of physicsOutputIds) {
        if (authoredParams && authoredParams.has(outId)) continue;
        const cached = lastPhysicsParams[outId];
        if (cached !== undefined) params[outId] = cached;
      }
    }
  }

  return { params, modelOpacity, partOpacities };
}

/** 记忆化求值当前主工程场景（按参数数组值直接比对，避免每帧排序拼接字符串）。 */
export function getScene(dtSeconds?: number): EvaluatedScene {
  const project = docStore.get();
  const { params, modelOpacity, partOpacities } = resolveActiveParameters(project, dtSeconds);
  if (cachedScene && cachedRev === docStore.revision && sameSceneInputs(project, params, modelOpacity, partOpacities)) {
    return cachedScene;
  }
  const scene = evaluateProject(project, params, { modelOpacity, partOpacities });
  cachedRev = docStore.revision;
  storeSceneInputs(project, params, modelOpacity, partOpacities);
  cachedScene = scene;
  return scene;
}

/** 求值 Ghost 预览工程场景（若无 ghostProject 返回 null）。 */
export function getGhostScene(): EvaluatedScene | null {
  const ghost = uiStore.get().ghostProject;
  if (!ghost) return null;
  const ui = uiStore.get();
  const params: Record<string, number> = {};
  for (const param of ghost.parameters) {
    params[param.id] = ui.paramValues[param.id] ?? param.default;
  }
  const sig = paramSignature(params);
  if (cachedGhostScene && cachedGhostProject === ghost && cachedGhostSig === sig) {
    return cachedGhostScene;
  }
  const scene = evaluateProject(ghost, params);
  cachedGhostProject = ghost;
  cachedGhostSig = sig;
  cachedGhostScene = scene;
  return scene;
}

/** 重置物理仿真器并按当前参数重新落位。 */
export function resetPhysicsClock(): void {
  physicsEngine = null;
  lastPhysicsParams = {};
  cachedRev = -1;
}

/** 世界坐标（画布像素坐标，中心在 originX/originY）转 CSS 屏幕坐标。 */
export function worldToScreen(
  wx: number,
  wy: number,
  camera: Camera,
  viewportWidth: number,
  viewportHeight: number,
): [number, number] {
  const sx = (wx - camera.x) * camera.zoom + viewportWidth / 2;
  const sy = (wy - camera.y) * camera.zoom + viewportHeight / 2;
  return [sx, sy];
}

/** CSS 屏幕坐标转世界坐标。 */
export function screenToWorld(
  sx: number,
  sy: number,
  camera: Camera,
  viewportWidth: number,
  viewportHeight: number,
): [number, number] {
  const wx = (sx - viewportWidth / 2) / camera.zoom + camera.x;
  const wy = (sy - viewportHeight / 2) / camera.zoom + camera.y;
  return [wx, wy];
}
