import {
  applyMultiSegmentSway,
  bendMeshByDeformPath,
  bendWarpAlongSpine,
  bindDeformPathPoints,
  deleteBlendShape,
  extractAutoCenterline,
  measureWorldBounds,
  sculptSoftSelection,
  setChannelKeyforms,
  shapeMeshByDeformPathProfile,
  upsertBlendShape,
  type DeformPathControlPoint,
  type MultiSegmentSwaySpec,
  type SculptHandle,
  type SculptPin,
  type SoftFalloff,
  type SpineBendSpec,
} from "../../../../packages/live2d-editor/src/core/curvatureRig";
import {
  applyHingeProjection,
  applyWaveField,
  type HingeProjectionSpec,
  type ProtectPolyline,
  type WaveFieldSpec,
} from "../../../../packages/live2d-editor/src/core/dynamicMotionRig";
import { evaluateProject, worldToParentLocal } from "../../../../packages/live2d-editor/src/core/eval";
import { computeProcrustesNonRigidPct } from "../../../../packages/live2d-editor/src/core/procrustesAudit";
import type {
  Channel,
  ChannelValue,
  KeyGrid,
  LatticePoints,
  Live2dProject,
  Pivot,
  WarpDeformer,
} from "../../../../packages/live2d-editor/src/core/model";
import { docStore } from "../../../../packages/live2d-editor/src/store/doc";
import { parseOptionalBoolean } from "./motion-analysis-ops";

const LATTICE_EXAMPLE =
  '示例：{ axes: [{ parameter: "ParamVeil", keys: [-1, 0, 1] }], cells: [{ coordinate: [0], form: { points: [x0, y0, x1, y1, ...] } }, { coordinate: [1], form: { points: [...] } }, { coordinate: [2], form: { points: [...] } }] }';

const PIVOT_EXAMPLE =
  '示例：{ axes: [{ parameter: "ParamAngleZ", keys: [-30, 0, 30] }], cells: [{ coordinate: [0], form: { x: 0, y: 0, angle: -10, scale: 1 } }, ...] }';

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function assertFiniteArray(raw: unknown, label: string, expectedLen?: number): number[] {
  if (!Array.isArray(raw)) {
    throw new Error(`${label} 必须是数字数组（如 [x0, y0, x1, y1, ...]）；${LATTICE_EXAMPLE}`);
  }
  const out = new Array<number>(raw.length);
  for (let i = 0; i < raw.length; i++) {
    const v = raw[i];
    if (typeof v !== "number" || !Number.isFinite(v)) {
      throw new Error(`${label}[${i}] 必须是有限数字（检测到 ${typeof v === "object" ? "对象/嵌套数组" : String(v)}）；${LATTICE_EXAMPLE}`);
    }
    out[i] = v;
  }
  if (expectedLen !== undefined && out.length !== expectedLen) {
    throw new Error(`${label} 长度必须为 ${expectedLen}（当前 ${out.length}）；${LATTICE_EXAMPLE}`);
  }
  return out;
}

function validateAxesAndCoords(
  grid: Record<string, unknown>,
  label: string,
  example: string,
): { axes: KeyGrid<unknown>["axes"]; cellsRaw: Record<string, unknown>[] } {
  if (!Array.isArray(grid.axes) || !Array.isArray(grid.cells)) {
    throw new Error(`${label} 必须同时包含 axes 和 cells 数组；${example}`);
  }
  const paramSet = new Set(docStore.get().parameters.map((p) => p.id));
  const axes: KeyGrid<unknown>["axes"] = [];
  for (let i = 0; i < grid.axes.length; i++) {
    const ax = grid.axes[i];
    if (!isPlainObject(ax) || typeof ax.parameter !== "string" || !Array.isArray(ax.keys) || ax.keys.length === 0) {
      throw new Error(`${label}.axes[${i}] 结构非法，需要 { parameter, keys: number[] }；${example}`);
    }
    if (!paramSet.has(ax.parameter)) {
      throw new Error(`${label}.axes[${i}] 引用了不存在的参数 "${ax.parameter}"`);
    }
    const keys = assertFiniteArray(ax.keys, `${label}.axes[${i}].keys`);
    axes.push({ parameter: ax.parameter, keys });
  }
  const cellsRaw: Record<string, unknown>[] = [];
  const expectedProduct = axes.reduce((acc, a) => acc * a.keys.length, 1);
  const seen = new Set<string>();
  for (let c = 0; c < grid.cells.length; c++) {
    const cell = grid.cells[c];
    if (!isPlainObject(cell)) {
      throw new Error(`${label}.cells[${c}] 必须是对象 { coordinate, form }；${example}`);
    }
    if (!Array.isArray(cell.coordinate)) {
      throw new Error(`${label}.cells[${c}] 缺少 coordinate 数组（必须是 0-based 整数索引，如 [0] 而非参数值）；${example}`);
    }
    if (cell.coordinate.length !== axes.length) {
      throw new Error(`${label}.cells[${c}].coordinate 维度 (${cell.coordinate.length}) 与 axes 数量 (${axes.length}) 不匹配；${example}`);
    }
    for (let k = 0; k < axes.length; k++) {
      const idx = cell.coordinate[k];
      const maxIdx = axes[k]!.keys.length - 1;
      if (typeof idx !== "number" || !Number.isInteger(idx) || idx < 0 || idx > maxIdx) {
        throw new Error(
          `${label}.cells[${c}].coordinate[${k}]=${String(idx)} 非法：必须是 0..${maxIdx} 的整数关键点索引（严禁直接填参数值如 -30 / -1）；${example}`,
        );
      }
    }
    const sig = cell.coordinate.join(",");
    if (seen.has(sig)) throw new Error(`${label}.cells 存在重复坐标 [${sig}]`);
    seen.add(sig);
    cellsRaw.push(cell);
  }
  if (cellsRaw.length !== expectedProduct) {
    throw new Error(
      `${label}.cells 数量不足或有多余：需要完整笛卡尔积 ${expectedProduct} 个单元格（当前 ${cellsRaw.length}），稀疏单元格会导致插值坍缩至 (0,0)；${example}`,
    );
  }
  return { axes, cellsRaw };
}

/** 严格校验并写入 WarpDeformer 晶格，彻底杜绝 RigIR/嵌套对象/稀疏索引引发的静默崩溃或归零坍缩。 */
export function validateAndApplyLattice(id: string, op: Record<string, unknown>, warnings: string[]): void {
  const def = docStore.get().deformers.find((x): x is WarpDeformer => x.id === id && x.kind === "warp");
  if (!def) throw new Error(`Warp 变形器不存在：${id}`);
  const expectedPts = (def.rows + 1) * (def.columns + 1) * 2;
  if (op.lattice !== undefined) {
    if (!isPlainObject(op.lattice)) {
      throw new Error(`set_lattice 的 lattice 必须是对象；${LATTICE_EXAMPLE}`);
    }
    const { axes, cellsRaw } = validateAxesAndCoords(op.lattice, "lattice", LATTICE_EXAMPLE);
    if (axes.length > 2) warnings.push(`${id} 绑定了 ${axes.length} 条参数轴（建议 <= 2）`);
    const cells: KeyGrid<LatticePoints>["cells"] = cellsRaw.map((cell, idx) => {
      if (!isPlainObject(cell.form) || !Array.isArray(cell.form.points)) {
        throw new Error(`lattice.cells[${idx}].form 必须为 { points: number[] }（严禁传扁平数组或 [{x,y}] 对象）；${LATTICE_EXAMPLE}`);
      }
      return {
        coordinate: [...(cell.coordinate as number[])],
        form: { points: assertFiniteArray(cell.form.points, `lattice.cells[${idx}].form.points`, expectedPts) },
      };
    });
    docStore.update("设置 Warp 晶格", (draft) => {
      const dst = draft.deformers.find((x) => x.id === id);
      if (dst?.kind === "warp") {
        dst.lattice = { axes, cells };
        dst.bezierPoints = null;
      }
    });
    return;
  }
  if (op.points !== undefined) {
    const pts = assertFiniteArray(op.points, "points", expectedPts);
    docStore.update("设置 Warp 晶格", (draft) => {
      const dst = draft.deformers.find((x) => x.id === id);
      if (dst?.kind === "warp") {
        dst.lattice = { axes: [], cells: [{ coordinate: [], form: { points: pts } }] };
        dst.bezierPoints = null;
      }
    });
    return;
  }
  throw new Error(`set_lattice 需要 lattice 或 points；${LATTICE_EXAMPLE}`);
}

/** 严格校验并写入 RotationDeformer 枢轴网格；coordSpace="world" 时自动反解到父局部坐标。 */
export function validateAndApplyPivot(id: string, op: Record<string, unknown>, warnings: string[]): void {
  const project = docStore.get();
  const def = project.deformers.find((x) => x.id === id && x.kind === "rotation");
  if (!def) throw new Error(`Rotation 变形器不存在：${id}`);
  const coordSpace = op.coordSpace === undefined ? "local" : op.coordSpace;
  if (coordSpace !== "local" && coordSpace !== "world") {
    throw new Error(`set_pivot.coordSpace 仅支持 "local" 或 "world"（收到 ${String(coordSpace)}）`);
  }
  if (!isPlainObject(op.pivot)) {
    throw new Error(`set_pivot 需要有效的 pivot 对象；${PIVOT_EXAMPLE}`);
  }
  const restScene =
    coordSpace === "world" && def.parent
      ? evaluateProject(project, project.restPose, { skipGlues: true, bypassCache: true })
      : null;
  const parsePivotForm = (raw: unknown, label: string): Pivot => {
    if (!isPlainObject(raw)) throw new Error(`${label} 必须是 { x, y, angle, scale } 对象`);
    const { x, y, angle, scale } = raw;
    if (
      typeof x !== "number" || !Number.isFinite(x) ||
      typeof y !== "number" || !Number.isFinite(y) ||
      typeof angle !== "number" || !Number.isFinite(angle) ||
      typeof scale !== "number" || !Number.isFinite(scale)
    ) {
      throw new Error(`${label} 的 x/y/angle/scale 必须全部为有限数字`);
    }
    if (restScene && def.parent) {
      const [lx, ly] = worldToParentLocal(project, restScene, def.parent, x, y);
      return { x: lx, y: ly, angle, scale };
    }
    return { x, y, angle, scale };
  };
  if ("axes" in op.pivot || "cells" in op.pivot) {
    const { axes, cellsRaw } = validateAxesAndCoords(op.pivot, "pivot", PIVOT_EXAMPLE);
    if (axes.length > 2) warnings.push(`${id} 绑定了 ${axes.length} 条参数轴（建议 <= 2）`);
    const cells = cellsRaw.map((cell, idx) => ({
      coordinate: [...(cell.coordinate as number[])],
      form: parsePivotForm(cell.form, `pivot.cells[${idx}].form`),
    }));
    docStore.update("设置 Rotation 枢轴", (draft) => {
      const dst = draft.deformers.find((x) => x.id === id);
      if (dst?.kind === "rotation") dst.pivot = { axes, cells };
    });
    return;
  }
  const single = parsePivotForm(op.pivot, "pivot");
  docStore.update("设置 Rotation 枢轴", (draft) => {
    const dst = draft.deformers.find((x) => x.id === id);
    if (dst?.kind === "rotation") dst.pivot = { axes: [], cells: [{ coordinate: [], form: single }] };
  });
}

const VALID_FALLOFFS = new Set<SoftFalloff>(["smooth", "gaussian", "linear", "sharp"]);
const VALID_MATERIALS = new Set<NonNullable<MultiSegmentSwaySpec["material"]>>(["hair", "veil", "skirt", "silk", "ribbon"]);
const VALID_CHANNELS = new Set<Channel>([
  "OPACITY",
  "DRAW_ORDER",
  "MULTIPLY_COLOR",
  "SCREEN_COLOR",
  "FLIP_X",
  "FLIP_Y",
  "GLUE_INTENSITY",
]);

/** 用 Savepoint + Gesture 包裹批量 RPC 操作：失败时整批回滚，成功时合并为单步撤销记录。 */
export function runAtomicBatch<T>(label: string, fn: () => T): T {
  const sp = docStore.captureSavepoint();
  docStore.beginGesture(label);
  let ended = false;
  try {
    const out = fn();
    docStore.endGesture();
    ended = true;
    return out;
  } catch (err) {
    if (!ended) docStore.endGesture();
    docStore.rollbackToSavepoint(sp.depth);
    throw err;
  }
}

function assertFiniteNum(val: unknown, label: string): number {
  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw new Error(`${label} 必须是有限数字（收到 ${String(val)}）`);
  }
  return val;
}

function assertOptFinite(obj: Record<string, unknown>, key: string, label: string): number | undefined {
  const val = obj[key];
  if (val === undefined) return undefined;
  return assertFiniteNum(val, `${label}.${key}`);
}

function parseTargetParams(raw: unknown, label: string): Record<string, number> | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) throw new Error(`${label} 必须是对象（参数 ID -> 数值）`);
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) {
    out[k] = assertFiniteNum(v, `${label}["${k}"]`);
  }
  return out;
}

function parsePoint2List(raw: unknown, label: string): [number, number][] {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error(`${label} 必须是非空 [[x,y], ...] 数组`);
  return raw.map((item, idx) => {
    if (Array.isArray(item) && item.length >= 2) {
      return [assertFiniteNum(item[0], `${label}[${idx}][0]`), assertFiniteNum(item[1], `${label}[${idx}][1]`)];
    }
    if (isPlainObject(item)) {
      return [assertFiniteNum(item.x, `${label}[${idx}].x`), assertFiniteNum(item.y, `${label}[${idx}].y`)];
    }
    throw new Error(`${label}[${idx}] 必须是 [x, y] 或 { x, y }`);
  });
}

function parseHandles(raw: unknown): SculptHandle[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error("sculpt_soft 需要非空 handles 数组");
  return raw.map((item, i) => {
    if (!isPlainObject(item)) throw new Error(`handles[${i}] 必须是对象`);
    const from = parsePoint2List([item.from], `handles[${i}].from`)[0]!;
    const to = parsePoint2List([item.to], `handles[${i}].to`)[0]!;
    const radius = assertFiniteNum(item.radius, `handles[${i}].radius`);
    if (radius <= 0) throw new Error(`handles[${i}].radius 必须是正数`);
    let falloff: SoftFalloff = "smooth";
    if (item.falloff !== undefined) {
      if (typeof item.falloff !== "string" || !VALID_FALLOFFS.has(item.falloff as SoftFalloff)) {
        throw new Error(`handles[${i}].falloff 不支持 "${String(item.falloff)}"（允许：smooth/gaussian/linear/sharp）`);
      }
      falloff = item.falloff as SoftFalloff;
    }
    return { from, to, radius, falloff };
  });
}

function parsePins(raw: unknown): SculptPin[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error("sculpt_soft.pins 必须是 [{ x, y, radius }, ...] 数组");
  return raw.map((item, i) => {
    if (!isPlainObject(item)) throw new Error(`pins[${i}] 必须是 { x, y, radius }`);
    const x = assertFiniteNum(item.x, `pins[${i}].x`);
    const y = assertFiniteNum(item.y, `pins[${i}].y`);
    const radius = assertFiniteNum(item.radius, `pins[${i}].radius`);
    if (radius <= 0) throw new Error(`pins[${i}].radius 必须是正数`);
    return { x, y, radius };
  });
}

function validateChannelValue(raw: unknown, channel: Channel, label: string): ChannelValue {
  if (!isPlainObject(raw) || typeof raw.kind !== "string") {
    throw new Error(`${label} 必须是 { kind: "scalar"|"color"|"flag", ... }`);
  }
  if (raw.kind === "scalar") {
    if (channel === "MULTIPLY_COLOR" || channel === "SCREEN_COLOR" || channel === "FLIP_X" || channel === "FLIP_Y") {
      throw new Error(`${label} 通道 ${channel} 不接受 kind="scalar"`);
    }
    return { kind: "scalar", value: assertFiniteNum(raw.value, `${label}.value`) };
  }
  if (raw.kind === "color") {
    if (channel !== "MULTIPLY_COLOR" && channel !== "SCREEN_COLOR") {
      throw new Error(`${label} 通道 ${channel} 不接受 kind="color"`);
    }
    if (!isPlainObject(raw.color)) throw new Error(`${label}.color 必须是 { red, green, blue }`);
    return {
      kind: "color",
      color: {
        red: assertFiniteNum(raw.color.red, `${label}.color.red`),
        green: assertFiniteNum(raw.color.green, `${label}.color.green`),
        blue: assertFiniteNum(raw.color.blue, `${label}.color.blue`),
      },
    };
  }
  if (raw.kind === "flag") {
    if (channel !== "FLIP_X" && channel !== "FLIP_Y") {
      throw new Error(`${label} 通道 ${channel} 不接受 kind="flag"`);
    }
    if (typeof raw.value !== "boolean") throw new Error(`${label}.value 必须是布尔值`);
    return { kind: "flag", value: raw.value };
  }
  throw new Error(`${label}.kind 不支持 "${raw.kind}"`);
}

function parseChannelGrid(raw: unknown, channel: Channel): KeyGrid<ChannelValue> {
  if (!isPlainObject(raw) || !Array.isArray(raw.axes) || !Array.isArray(raw.cells)) {
    throw new Error("set_channel_keyforms 需要 grid: { axes: [...], cells: [...] }");
  }
  if (raw.axes.length > 2) throw new Error(`set_channel_keyforms 通道 ${channel} 最多绑定 2 轴`);
  const axes = raw.axes.map((ax, i) => {
    if (!isPlainObject(ax) || typeof ax.parameter !== "string" || !ax.parameter.trim() || !Array.isArray(ax.keys) || ax.keys.length === 0) {
      throw new Error(`grid.axes[${i}] 必须是 { parameter: string, keys: number[] }`);
    }
    return { parameter: ax.parameter, keys: ax.keys.map((k, ki) => assertFiniteNum(k, `grid.axes[${i}].keys[${ki}]`)) };
  });
  const expectedTotal = axes.reduce((acc, a) => acc * a.keys.length, 1);
  if (raw.cells.length !== expectedTotal) {
    throw new Error(`grid.cells 数量 (${raw.cells.length}) 与笛卡尔积 (${expectedTotal}) 不匹配`);
  }
  const seen = new Set<string>();
  const cells = raw.cells.map((cell, ci) => {
    if (!isPlainObject(cell) || !Array.isArray(cell.coordinate) || cell.coordinate.length !== axes.length) {
      throw new Error(`grid.cells[${ci}].coordinate 长度必须等于 axes 长度 (${axes.length})`);
    }
    const coordinate = cell.coordinate.map((c, di) => {
      if (typeof c !== "number" || !Number.isInteger(c) || c < 0 || c >= axes[di]!.keys.length) {
        throw new Error(`grid.cells[${ci}].coordinate[${di}] 必须是 0..${axes[di]!.keys.length - 1} 的整数索引`);
      }
      return c;
    });
    const key = coordinate.join(",");
    if (seen.has(key)) throw new Error(`grid.cells 存在重复坐标 [${key}]`);
    seen.add(key);
    return { coordinate, form: validateChannelValue(cell.form, channel, `grid.cells[${ci}].form`) };
  });
  return { axes, cells };
}

function assertAllowedOpKeys(op: Record<string, unknown>, allowed: ReadonlySet<string>, action: string): void {
  for (const key of Object.keys(op)) {
    if (!allowed.has(key)) {
      throw new Error(`曲率操作 ${action} 不支持未知字段 "${key}"（允许字段：${[...allowed].join("/")}）`);
    }
  }
}

const BEND_SPINE_KEYS = new Set([
  "action", "id", "deformerId", "deformer", "targetParams", "blendShapeParam", "blendShapeKey",
  "axisAngleDeg", "midArcPx", "tipShiftPx", "tipCounterBendPx", "curlUnroll", "softness",
  "parallel", "pinRoot", "preserveLength", "rootFraction", "dryRun",
]);
const APPLY_SWAY_KEYS = new Set([
  "action", "id", "deformerId", "deformer", "meshId", "parameterPrefix", "parameterIds", "segments",
  "axisAngleDeg", "magnitude", "lift", "softness", "parallel", "curlUnroll", "reboundCounterBend",
  "writeMode", "createPhysics", "physicsName", "material", "weightMapName", "dryRun",
]);
const SCULPT_SOFT_KEYS = new Set([
  "action", "id", "deformerId", "deformer", "meshId", "handles", "pins", "targetParams",
  "blendShapeParam", "blendShapeKey", "weightMapName", "editStatic", "dryRun",
]);
const PATH_CREATE_KEYS = new Set([
  "action", "id", "meshId", "pathId", "source", "controlPointCount", "axisAngleDeg",
  "worldPoints", "points", "width", "hardness", "closed",
]);
const PATH_BEND_KEYS = new Set([
  "action", "id", "meshId", "pathId", "targetWorldPoints", "points", "targetParams",
  "referencePose", "blendShapeParam", "blendShapeKey", "pinRoot", "falloffWidth", "dryRun",
]);
const PATH_SHAPE_KEYS = new Set([
  "action", "id", "meshId", "pathId", "controls", "targetParams", "referencePose",
  "blendShapeParam", "blendShapeKey", "pinRoot", "preserveLength", "falloffWidth", "weightMapName", "dryRun",
]);
const PATH_DELETE_KEYS = new Set(["action", "id", "pathId", "meshId"]);
const HINGE_PROJECTION_KEYS = new Set([
  "action", "id", "deformerId", "deformer", "meshId", "pivot", "axisTiltDeg",
  "restAngleDeg", "swingAngleDeg", "rollDeg", "asymmetry", "parameter", "keys", "writeMode", "dryRun",
]);
const WAVE_FIELD_KEYS = new Set([
  "action", "id", "deformerId", "deformer", "meshId", "parameterIds", "amplitudePx",
  "alongAmplitudePx", "axisAngleDeg", "rootFraction", "softness", "strandFrequency",
  "regionRect", "regionPolygon", "regionFeatherPx", "protectPolylines", "writeMode", "dryRun",
]);
const VALID_PROTECT_SIDES = new Set<ProtectPolyline["side"]>(["left", "right", "above", "below", "radius"]);

function measureNonRigidOn(project: Live2dProject, targetId: string, evalPose?: Record<string, number>): number | null {
  const isWarp = project.deformers.some((d) => d.id === targetId && d.kind === "warp");
  const restScene = evaluateProject(project, project.restPose, { skipGlues: true, bypassCache: true });
  const restPts = isWarp ? restScene.deformers[targetId]?.worldLattice : restScene.meshes[targetId]?.positions;
  if (!restPts || restPts.length < 6) return null;
  if (!evalPose) {
    const b = measureWorldBounds(restPts);
    return b.span > 0 ? 0 : null;
  }
  const curScene = evaluateProject(project, { ...project.restPose, ...evalPose }, { skipGlues: true, bypassCache: true });
  const curPts = isWarp ? curScene.deformers[targetId]?.worldLattice : curScene.meshes[targetId]?.positions;
  if (!curPts || curPts.length !== restPts.length) return null;
  return computeProcrustesNonRigidPct(restPts, curPts);
}

function measureNonRigidSnapshot(targetId: string, evalPose?: Record<string, number>): number | null {
  return measureNonRigidOn(docStore.get(), targetId, evalPose);
}

function runDryCurvature<T>(
  action: string,
  targetId: string,
  evalPose: Record<string, number> | undefined,
  mutate: (draft: Live2dProject) => T,
  willChangeRestPose: boolean,
) {
  const clone = structuredClone(docStore.get());
  const beforeParams = new Set(clone.parameters.map((p) => p.id));
  const beforeNonRigidPct = measureNonRigidOn(clone, targetId, evalPose);
  const out = mutate(clone);
  const willCreateParameters = clone.parameters.filter((p) => !beforeParams.has(p.id)).map((p) => p.id);
  const afterNonRigidPct = measureNonRigidOn(clone, targetId, evalPose);
  return {
    action,
    id: targetId,
    dryRun: true,
    willCreateParameters,
    willModifyTargets: [targetId],
    willChangeRestPose,
    beforeNonRigidPct,
    afterNonRigidPct,
    out,
  };
}

/** 分发高阶束内曲率与 BlendShape/通道原语，供 l2d_deformer_ops 与 l2d_mesh_ops 共享。 */
export function execCurvatureAction(
  ownerTool: "deformer" | "mesh",
  action: string,
  id: string,
  op: Record<string, unknown>,
): unknown | null {
  if (action === "apply_hinge_projection") {
    assertAllowedOpKeys(op, HINGE_PROJECTION_KEYS, action);
    if (!id) throw new Error("apply_hinge_projection 缺少目标 id");
    const pivot = parsePoint2List([op.pivot], "apply_hinge_projection.pivot")[0]!;
    const parameter = typeof op.parameter === "string" ? op.parameter.trim() : "";
    if (!parameter) throw new Error("apply_hinge_projection 需要非空 parameter");
    const swingAngleDeg = assertFiniteNum(op.swingAngleDeg, "apply_hinge_projection.swingAngleDeg");
    let writeMode: HingeProjectionSpec["writeMode"];
    if (op.writeMode !== undefined) {
      if (op.writeMode !== "keygrid" && op.writeMode !== "blendshape") {
        throw new Error(`apply_hinge_projection.writeMode 仅支持 keygrid 或 blendshape`);
      }
      writeMode = op.writeMode;
    }
    const keys = Array.isArray(op.keys)
      ? op.keys.map((k, idx) => assertFiniteNum(k, `apply_hinge_projection.keys[${idx}]`))
      : undefined;
    const spec: HingeProjectionSpec = {
      targetId: id,
      pivot,
      parameter,
      swingAngleDeg,
      axisTiltDeg: assertOptFinite(op, "axisTiltDeg", action),
      restAngleDeg: assertOptFinite(op, "restAngleDeg", action),
      rollDeg: assertOptFinite(op, "rollDeg", action),
      asymmetry: assertOptFinite(op, "asymmetry", action),
      keys,
      writeMode,
    };
    const poseForCheck = { [parameter]: 1 };
    if (parseOptionalBoolean(op.dryRun, "apply_hinge_projection.dryRun")) {
      const dr = runDryCurvature(action, id, poseForCheck, (draft) => applyHingeProjection(draft, spec), false);
      return { ...dr, result: dr.out };
    }
    let result: unknown = null;
    docStore.update("AI: 应用 3D 正交透视折叠", (draft) => {
      result = applyHingeProjection(draft, spec);
    });
    return { action, id, result };
  }

  if (action === "apply_wave_field") {
    assertAllowedOpKeys(op, WAVE_FIELD_KEYS, action);
    if (!id) throw new Error("apply_wave_field 缺少目标 id");
    if (!Array.isArray(op.parameterIds) || op.parameterIds.length < 1 || op.parameterIds.length > 3) {
      throw new Error("apply_wave_field.parameterIds 必须是长度 1..3 的字符串数组");
    }
    const parameterIds = op.parameterIds.map((p, i) => {
      if (typeof p !== "string" || !p.trim()) throw new Error(`apply_wave_field.parameterIds[${i}] 必须是非空字符串`);
      return p.trim();
    });
    const amplitudePx = assertFiniteNum(op.amplitudePx, "apply_wave_field.amplitudePx");
    let writeMode: WaveFieldSpec["writeMode"];
    if (op.writeMode !== undefined) {
      if (op.writeMode !== "keygrid" && op.writeMode !== "blendshape") {
        throw new Error("apply_wave_field.writeMode 仅支持 keygrid 或 blendshape");
      }
      writeMode = op.writeMode;
    }
    let regionRect: WaveFieldSpec["regionRect"];
    if (op.regionRect !== undefined) {
      if (!isPlainObject(op.regionRect)) throw new Error("apply_wave_field.regionRect 必须是 { x, y, width, height }");
      regionRect = {
        x: assertFiniteNum(op.regionRect.x, "regionRect.x"),
        y: assertFiniteNum(op.regionRect.y, "regionRect.y"),
        width: assertFiniteNum(op.regionRect.width, "regionRect.width"),
        height: assertFiniteNum(op.regionRect.height, "regionRect.height"),
      };
    }
    const regionPolygon =
      op.regionPolygon !== undefined ? parsePoint2List(op.regionPolygon, "apply_wave_field.regionPolygon") : undefined;
    let protectPolylines: ProtectPolyline[] | undefined;
    if (op.protectPolylines !== undefined) {
      if (!Array.isArray(op.protectPolylines)) throw new Error("apply_wave_field.protectPolylines 必须是数组");
      protectPolylines = op.protectPolylines.map((rawPl, idx) => {
        if (!isPlainObject(rawPl)) throw new Error(`protectPolylines[${idx}] 必须是对象`);
        const side = String(rawPl.side ?? "");
        if (!VALID_PROTECT_SIDES.has(side as ProtectPolyline["side"])) {
          throw new Error(`protectPolylines[${idx}].side 不支持 "${side}"`);
        }
        return {
          points: parsePoint2List(rawPl.points, `protectPolylines[${idx}].points`),
          side: side as ProtectPolyline["side"],
          marginPx: assertFiniteNum(rawPl.marginPx, `protectPolylines[${idx}].marginPx`),
          featherPx: assertFiniteNum(rawPl.featherPx, `protectPolylines[${idx}].featherPx`),
        };
      });
    }
    const spec: WaveFieldSpec = {
      targetId: id,
      parameterIds,
      amplitudePx,
      alongAmplitudePx: assertOptFinite(op, "alongAmplitudePx", action),
      axisAngleDeg: assertOptFinite(op, "axisAngleDeg", action),
      rootFraction: assertOptFinite(op, "rootFraction", action),
      softness: assertOptFinite(op, "softness", action),
      strandFrequency: assertOptFinite(op, "strandFrequency", action),
      regionRect,
      regionPolygon,
      regionFeatherPx: assertOptFinite(op, "regionFeatherPx", action),
      protectPolylines,
      writeMode,
    };
    const poseForCheck = { [parameterIds[0]!]: 1 };
    if (parseOptionalBoolean(op.dryRun, "apply_wave_field.dryRun")) {
      const dr = runDryCurvature(action, id, poseForCheck, (draft) => applyWaveField(draft, spec), false);
      return { ...dr, result: dr.out };
    }
    let result: unknown = null;
    docStore.update("AI: 应用多相连续行波场", (draft) => {
      result = applyWaveField(draft, spec);
    });
    return { action, id, result };
  }

  if (action === "bend_spine") {
    assertAllowedOpKeys(op, BEND_SPINE_KEYS, action);
    if (!id) throw new Error("bend_spine 缺少 Warp 变形器 id");
    const targetParams = parseTargetParams(op.targetParams, "bend_spine.targetParams");
    const blendShapeParam = typeof op.blendShapeParam === "string" && op.blendShapeParam.trim() ? op.blendShapeParam : undefined;
    const spec: SpineBendSpec = {
      targetParams,
      blendShapeParam,
      blendShapeKey: assertOptFinite(op, "blendShapeKey", "bend_spine"),
      axisAngleDeg: assertOptFinite(op, "axisAngleDeg", "bend_spine"),
      midArcPx: assertOptFinite(op, "midArcPx", "bend_spine"),
      tipShiftPx: assertOptFinite(op, "tipShiftPx", "bend_spine"),
      tipCounterBendPx: assertOptFinite(op, "tipCounterBendPx", "bend_spine"),
      curlUnroll: assertOptFinite(op, "curlUnroll", "bend_spine"),
      softness: assertOptFinite(op, "softness", "bend_spine"),
      parallel: assertOptFinite(op, "parallel", "bend_spine"),
      pinRoot: typeof op.pinRoot === "boolean" ? op.pinRoot : undefined,
      preserveLength: typeof op.preserveLength === "boolean" ? op.preserveLength : undefined,
      rootFraction: assertOptFinite(op, "rootFraction", "bend_spine"),
    };
    const poseForCheck = blendShapeParam ? { [blendShapeParam]: spec.blendShapeKey ?? 1 } : targetParams;
    if (parseOptionalBoolean(op.dryRun, "bend_spine.dryRun")) {
      const dr = runDryCurvature(action, id, poseForCheck, (draft) => bendWarpAlongSpine(draft, id, spec), !blendShapeParam && !targetParams);
      return { ...dr, diagnostics: dr.out };
    }
    const beforeNonRigidPct = measureNonRigidSnapshot(id, poseForCheck);
    let diagnostics: unknown = null;
    docStore.update("AI: 脊线曲率弯曲 Warp", (draft) => {
      diagnostics = bendWarpAlongSpine(draft, id, spec);
    });
    const afterNonRigidPct = measureNonRigidSnapshot(id, poseForCheck);
    return { action, id, diagnostics, beforeNonRigidPct, afterNonRigidPct };
  }

  if (action === "apply_sway") {
    assertAllowedOpKeys(op, APPLY_SWAY_KEYS, action);
    if (!id) throw new Error("apply_sway 缺少目标 id");
    let segments: 1 | 2 | 3 | undefined;
    if (op.segments !== undefined) {
      if (op.segments !== 1 && op.segments !== 2 && op.segments !== 3) {
        throw new Error(`apply_sway.segments 必须是 1、2 或 3（收到 ${String(op.segments)}）`);
      }
      segments = op.segments;
    }
    let material: MultiSegmentSwaySpec["material"];
    if (op.material !== undefined) {
      if (typeof op.material !== "string" || !VALID_MATERIALS.has(op.material as NonNullable<MultiSegmentSwaySpec["material"]>)) {
        throw new Error(`apply_sway.material 不支持 "${String(op.material)}"（允许：hair/veil/skirt/silk/ribbon）`);
      }
      material = op.material as MultiSegmentSwaySpec["material"];
    }
    let writeMode: MultiSegmentSwaySpec["writeMode"] = "blendshape";
    if (op.writeMode !== undefined) {
      if (op.writeMode !== "blendshape" && op.writeMode !== "keygrid") {
        throw new Error(`apply_sway.writeMode 不支持 "${String(op.writeMode)}"（允许：blendshape/keygrid）`);
      }
      writeMode = op.writeMode;
    }
    const parameterIds = Array.isArray(op.parameterIds)
      ? op.parameterIds.filter((x): x is string => typeof x === "string")
      : undefined;
    const spec: MultiSegmentSwaySpec = {
      targetId: id,
      parameterPrefix: typeof op.parameterPrefix === "string" ? op.parameterPrefix : undefined,
      parameterIds,
      weightMapName: typeof op.weightMapName === "string" ? op.weightMapName : undefined,
      segments,
      axisAngleDeg: assertOptFinite(op, "axisAngleDeg", "apply_sway"),
      magnitude: assertOptFinite(op, "magnitude", "apply_sway"),
      lift: assertOptFinite(op, "lift", "apply_sway"),
      softness: assertOptFinite(op, "softness", "apply_sway"),
      parallel: assertOptFinite(op, "parallel", "apply_sway"),
      curlUnroll: assertOptFinite(op, "curlUnroll", "apply_sway"),
      reboundCounterBend: assertOptFinite(op, "reboundCounterBend", "apply_sway"),
      writeMode,
      createPhysics: typeof op.createPhysics === "boolean" ? op.createPhysics : true,
      physicsName: typeof op.physicsName === "string" ? op.physicsName : undefined,
      material,
    };
    if (parseOptionalBoolean(op.dryRun, "apply_sway.dryRun")) {
      const clone = structuredClone(docStore.get());
      const beforeParams = new Set(clone.parameters.map((p) => p.id));
      const swayOut = applyMultiSegmentSway(clone, spec);
      const evalPose: Record<string, number> = {};
      if (swayOut.parameterIds[1]) evalPose[swayOut.parameterIds[1]] = 1;
      else if (swayOut.parameterIds[0]) evalPose[swayOut.parameterIds[0]] = 1;
      const afterNonRigidPct = swayOut.parameterIds.length > 0 ? measureNonRigidOn(clone, id, evalPose) : null;
      return {
        action,
        id,
        dryRun: true,
        willCreateParameters: swayOut.parameterIds.filter((p) => !beforeParams.has(p)),
        willModifyTargets: [id],
        willChangeRestPose: false,
        ...swayOut,
        afterNonRigidPct,
      };
    }
    let swayOut: ReturnType<typeof applyMultiSegmentSway> | null = null;
    docStore.update("AI: 生成多段摇摆与物理摆链", (draft) => {
      swayOut = applyMultiSegmentSway(draft, spec);
    });
    const out = swayOut as ReturnType<typeof applyMultiSegmentSway> | null;
    const paramIds = out?.parameterIds ?? [];
    const evalPose: Record<string, number> = {};
    if (paramIds[1]) evalPose[paramIds[1]] = 1;
    else if (paramIds[0]) evalPose[paramIds[0]] = 1;
    if (paramIds[2]) evalPose[paramIds[2]] = -0.6;
    const afterNonRigidPct = paramIds.length > 0 ? measureNonRigidSnapshot(id, evalPose) : null;
    return { action, id, ...(out ?? {}), afterNonRigidPct };
  }

  if (action === "sculpt_soft") {
    assertAllowedOpKeys(op, SCULPT_SOFT_KEYS, action);
    if (!id) throw new Error("sculpt_soft 缺少目标 id");
    const handles = parseHandles(op.handles);
    const pins = parsePins(op.pins);
    const targetParams = parseTargetParams(op.targetParams, "sculpt_soft.targetParams");
    const blendShapeParam = typeof op.blendShapeParam === "string" && op.blendShapeParam.trim() ? op.blendShapeParam : undefined;
    const blendShapeKey = assertOptFinite(op, "blendShapeKey", "sculpt_soft");
    const sculptOpts = {
      pins,
      targetParams,
      blendShapeParam,
      blendShapeKey,
      weightMapName: typeof op.weightMapName === "string" ? op.weightMapName : undefined,
      editStatic: parseOptionalBoolean(op.editStatic, "sculpt_soft.editStatic"),
    };
    const poseForCheck = blendShapeParam ? { [blendShapeParam]: blendShapeKey ?? 1 } : targetParams;
    if (parseOptionalBoolean(op.dryRun, "sculpt_soft.dryRun")) {
      const dr = runDryCurvature(
        action,
        id,
        poseForCheck,
        (draft) => sculptSoftSelection(draft, id, handles, sculptOpts),
        !blendShapeParam && !(targetParams && Object.keys(targetParams).length > 0),
      );
      return { ...dr, diagnostics: dr.out };
    }
    const beforeNonRigidPct = measureNonRigidSnapshot(id, poseForCheck);
    let diagnostics: unknown = null;
    docStore.update("AI: 软选择局部塑形", (draft) => {
      diagnostics = sculptSoftSelection(draft, id, handles, sculptOpts);
    });
    const afterNonRigidPct = measureNonRigidSnapshot(id, poseForCheck);
    return { action, id, diagnostics, beforeNonRigidPct, afterNonRigidPct };
  }

  if (action === "set_blendshape") {
    if (!id) throw new Error("set_blendshape 缺少目标 id");
    const parameterId = typeof op.parameterId === "string" ? op.parameterId.trim() : typeof op.parameter === "string" ? op.parameter.trim() : "";
    if (!parameterId) throw new Error("set_blendshape 缺少非空 parameterId");
    const keyValue = op.keyValue !== undefined ? assertFiniteNum(op.keyValue, "set_blendshape.keyValue") : op.key !== undefined ? assertFiniteNum(op.key, "set_blendshape.key") : 1;
    const targetKind =
      op.targetKind === "part" || op.targetKind === "rotation" || op.targetKind === "warp" || op.targetKind === "mesh"
        ? op.targetKind
        : ownerTool === "mesh"
          ? "mesh"
          : (docStore.get().deformers.find((d) => d.id === id)?.kind ?? "warp");
    const payload = isPlainObject(op.payload) ? op.payload : op;
    if (payload.deltas !== undefined && (!Array.isArray(payload.deltas) || !payload.deltas.every((v) => typeof v === "number" && Number.isFinite(v)))) {
      throw new Error("set_blendshape.payload.deltas 必须是有限数字数组");
    }
    if (payload.points !== undefined && (!Array.isArray(payload.points) || !payload.points.every((v) => typeof v === "number" && Number.isFinite(v)))) {
      throw new Error("set_blendshape.payload.points 必须是有限数字数组");
    }
    const min = assertOptFinite(op, "min", "set_blendshape");
    const max = assertOptFinite(op, "max", "set_blendshape");
    docStore.update("AI: 设置 BlendShape 关键形", (draft) => {
      upsertBlendShape(draft, targetKind, id, parameterId, keyValue, payload, {
        createParam: op.createParam !== false,
        paramName: typeof op.paramName === "string" ? op.paramName : undefined,
        min,
        max,
      });
    });
    return { action, targetKind, id, parameterId, keyValue };
  }

  if (action === "delete_blendshape") {
    if (!id) throw new Error("delete_blendshape 缺少目标 id");
    const parameterId = typeof op.parameterId === "string" ? op.parameterId.trim() : typeof op.parameter === "string" ? op.parameter.trim() : "";
    if (!parameterId) throw new Error("delete_blendshape 缺少非空 parameterId");
    const keyValue = assertOptFinite(op, "keyValue", "delete_blendshape");
    const targetKind =
      op.targetKind === "part" || op.targetKind === "rotation" || op.targetKind === "warp" || op.targetKind === "mesh"
        ? op.targetKind
        : ownerTool === "mesh"
          ? "mesh"
          : (docStore.get().deformers.find((d) => d.id === id)?.kind ?? "warp");
    let removed = false;
    docStore.update("AI: 删除 BlendShape 绑定", (draft) => {
      removed = deleteBlendShape(draft, targetKind, id, parameterId, keyValue);
    });
    return { action, targetKind, id, parameterId, removed };
  }

  if (action === "set_channel_keyforms") {
    if (!id) throw new Error("set_channel_keyforms 缺少目标 id");
    const rawChannel = typeof op.channel === "string" ? op.channel : "";
    if (!VALID_CHANNELS.has(rawChannel as Channel)) {
      throw new Error(`set_channel_keyforms 不支持的 channel "${rawChannel}"（允许：${[...VALID_CHANNELS].join("/")}）`);
    }
    const channel = rawChannel as Channel;
    const grid = parseChannelGrid(op.grid, channel);
    const targetKind =
      op.targetKind === "part" || op.targetKind === "glue" || op.targetKind === "rotation" || op.targetKind === "warp" || op.targetKind === "mesh"
        ? op.targetKind
        : ownerTool === "mesh"
          ? "mesh"
          : (docStore.get().deformers.find((d) => d.id === id)?.kind ?? "warp");
    docStore.update("AI: 设置通道关键形", (draft) => {
      setChannelKeyforms(draft, targetKind, id, channel, grid);
    });
    return { action, targetKind, id, channel };
  }

  if (action === "deform_path_create") {
    assertAllowedOpKeys(op, PATH_CREATE_KEYS, action);
    if (!id) throw new Error("deform_path_create 缺少网格 id");
    const width = assertOptFinite(op, "width", "deform_path_create");
    const hardness = assertOptFinite(op, "hardness", "deform_path_create");
    if (width !== undefined && width <= 0) throw new Error("deform_path_create.width 必须是正数");
    if (op.source === "auto_centerline") {
      let autoOut: unknown = null;
      docStore.update("AI: 自动提取中轴变形路径", (draft) => {
        autoOut = extractAutoCenterline(draft, id, {
          controlPointCount: assertOptFinite(op, "controlPointCount", "deform_path_create"),
          axisAngleDeg: assertOptFinite(op, "axisAngleDeg", "deform_path_create"),
          pathId: typeof op.pathId === "string" ? op.pathId : undefined,
          width,
          hardness,
        });
      });
      return { action, id, ...(autoOut as Record<string, unknown>) };
    }
    const pts = parsePoint2List(op.worldPoints ?? op.points, "worldPoints");
    let created: unknown = null;
    docStore.update("AI: 创建变形路径", (draft) => {
      created = bindDeformPathPoints(draft, id, pts, {
        id: typeof op.pathId === "string" ? op.pathId : undefined,
        width,
        hardness,
        closed: op.closed === true,
      });
    });
    return { action, id, path: created };
  }

  if (action === "deform_path_bend") {
    assertAllowedOpKeys(op, PATH_BEND_KEYS, action);
    const pathId = String(op.pathId ?? id ?? "").trim();
    if (!pathId) throw new Error("deform_path_bend 缺少 pathId");
    const targetPts = parsePoint2List(op.targetWorldPoints ?? op.points, "targetWorldPoints");
    const targetParams = parseTargetParams(op.targetParams, "deform_path_bend.targetParams");
    const referencePose = parseTargetParams(op.referencePose, "deform_path_bend.referencePose");
    const blendShapeParam = typeof op.blendShapeParam === "string" && op.blendShapeParam.trim() ? op.blendShapeParam : undefined;
    const blendShapeKey = assertOptFinite(op, "blendShapeKey", "deform_path_bend");
    const falloffWidth = assertOptFinite(op, "falloffWidth", "deform_path_bend");
    if (falloffWidth !== undefined && falloffWidth <= 0) throw new Error("deform_path_bend.falloffWidth 必须是正数");
    const meshId = docStore.get().authoring.paths.find((p) => p.id === pathId)?.mesh;
    const poseForCheck = blendShapeParam ? { [blendShapeParam]: blendShapeKey ?? 1 } : targetParams;
    const bendOpts = {
      targetParams,
      referencePose,
      blendShapeParam,
      blendShapeKey,
      pinRoot: typeof op.pinRoot === "boolean" ? op.pinRoot : undefined,
      falloffWidth,
    };
    if (parseOptionalBoolean(op.dryRun, "deform_path_bend.dryRun") && meshId) {
      const dr = runDryCurvature(action, meshId, poseForCheck, (draft) => bendMeshByDeformPath(draft, pathId, targetPts, bendOpts), !blendShapeParam && !targetParams);
      return { ...dr, pathId, diagnostics: dr.out };
    }
    const beforeNonRigidPct = meshId ? measureNonRigidSnapshot(meshId, poseForCheck) : null;
    let diagnostics: unknown = null;
    docStore.update("AI: 沿变形路径弯曲网格", (draft) => {
      diagnostics = bendMeshByDeformPath(draft, pathId, targetPts, bendOpts);
    });
    const afterNonRigidPct = meshId ? measureNonRigidSnapshot(meshId, poseForCheck) : null;
    return { action, pathId, diagnostics, beforeNonRigidPct, afterNonRigidPct };
  }

  if (action === "deform_path_shape") {
    assertAllowedOpKeys(op, PATH_SHAPE_KEYS, action);
    const pathId = String(op.pathId ?? id ?? "").trim();
    if (!pathId) throw new Error("deform_path_shape 缺少 pathId");
    if (!Array.isArray(op.controls) || op.controls.length === 0) {
      throw new Error("deform_path_shape 需要非空 controls 数组");
    }
    const controls: DeformPathControlPoint[] = op.controls.map((c, idx) => {
      if (!isPlainObject(c)) throw new Error(`controls[${idx}] 必须是对象`);
      return {
        t: assertFiniteNum(c.t, `controls[${idx}].t`),
        normalOffset: assertOptFinite(c, "normalOffset", `controls[${idx}]`),
        tangentOffset: assertOptFinite(c, "tangentOffset", `controls[${idx}]`),
        twist: assertOptFinite(c, "twist", `controls[${idx}]`),
      };
    });
    const targetParams = parseTargetParams(op.targetParams, "deform_path_shape.targetParams");
    const referencePose = parseTargetParams(op.referencePose, "deform_path_shape.referencePose");
    const blendShapeParam = typeof op.blendShapeParam === "string" && op.blendShapeParam.trim() ? op.blendShapeParam : undefined;
    const blendShapeKey = assertOptFinite(op, "blendShapeKey", "deform_path_shape");
    const falloffWidth = assertOptFinite(op, "falloffWidth", "deform_path_shape");
    const meshId = docStore.get().authoring.paths.find((p) => p.id === pathId)?.mesh;
    const poseForCheck = blendShapeParam ? { [blendShapeParam]: blendShapeKey ?? 1 } : targetParams;
    const shapeSpec = {
      controls,
      targetParams,
      referencePose,
      blendShapeParam,
      blendShapeKey,
      pinRoot: typeof op.pinRoot === "boolean" ? op.pinRoot : undefined,
      preserveLength: typeof op.preserveLength === "boolean" ? op.preserveLength : undefined,
      falloffWidth,
      weightMapName: typeof op.weightMapName === "string" ? op.weightMapName : undefined,
    };
    if (parseOptionalBoolean(op.dryRun, "deform_path_shape.dryRun") && meshId) {
      const dr = runDryCurvature(action, meshId, poseForCheck, (draft) => shapeMeshByDeformPathProfile(draft, pathId, shapeSpec), !blendShapeParam && !targetParams);
      return { ...dr, pathId, diagnostics: dr.out };
    }
    const beforeNonRigidPct = meshId ? measureNonRigidSnapshot(meshId, poseForCheck) : null;
    let diagnostics: unknown = null;
    docStore.update("AI: 参数化重塑变形路径轮廓", (draft) => {
      diagnostics = shapeMeshByDeformPathProfile(draft, pathId, shapeSpec);
    });
    const afterNonRigidPct = meshId ? measureNonRigidSnapshot(meshId, poseForCheck) : null;
    return { action, pathId, diagnostics, beforeNonRigidPct, afterNonRigidPct };
  }

  if (action === "deform_path_delete") {
    assertAllowedOpKeys(op, PATH_DELETE_KEYS, action);
    const pathId = String(op.pathId ?? id ?? "");
    let removed = false;
    docStore.update("AI: 删除变形路径", (draft) => {
      const before = draft.authoring.paths.length;
      draft.authoring.paths = draft.authoring.paths.filter((p) => p.id !== pathId);
      removed = draft.authoring.paths.length < before;
    });
    return { action, pathId, removed };
  }

  return null;
}
