/**
 * 商业级语义自动绑骨构建器（替代原先仅导入平铺图层、0 变形器的空壳 l2d_auto_rig）。
 *
 * 按中英文常见部件语义自动将 ArtMesh 分类并构建正交父子变形器树：
 * BodyZ(Rot) -> BodyXY(Warp) -> ChestBreath / ArmL / ArmR / WingL(+Tip) / WingR(+Tip) / Skirt / Ribbon
 *                             -> HeadZ(Rot) -> HeadXY(Warp) -> Facial_XY / HairFront / HairSide / HairBack / EarL / EarR
 * 所有子级挂载均经 evaluateProject + worldToParentLocal 反解，确保静态 rest pose 零像素漂移。
 */
import { evaluateProject, worldToParentLocal } from "../../packages/live2d-editor/src/core/eval";
import {
  RGB_BLACK,
  RGB_WHITE,
  type ArtMesh,
  type Deformer,
  type KeyGrid,
  type LatticePoints,
  type Live2dProject,
  type Parameter,
  type ParameterNode,
  type Pivot,
  type RotationDeformer,
  type WarpDeformer,
} from "../../packages/live2d-editor/src/core/model";
import { deriveRenderRoot } from "../../packages/live2d-editor/src/core/renderRoot";
import { createPhysicsPreset, type PhysicsPresetKind } from "../../packages/live2d-editor/src/core/rigKit";

export type AutoRigPreset = "minimal" | "default" | "full";

export type SemanticBucket =
  | "bg"
  | "fx"
  | "headBase"
  | "eyeL"
  | "eyeR"
  | "browL"
  | "browR"
  | "mouth"
  | "earL"
  | "earR"
  | "hairFront"
  | "hairSide"
  | "hairBack"
  | "neck"
  | "chest"
  | "armL"
  | "armR"
  | "wingL"
  | "wingR"
  | "skirt"
  | "ribbon"
  | "accessory"
  | "torso";

export interface AutoRigSummary {
  preset: AutoRigPreset;
  classifiedMeshes: number;
  deformersCreated: number;
  parameterGroupsCreated: number;
  parametersCreated: number;
  physicsGroupsCreated: number;
  bucketCounts: Partial<Record<SemanticBucket, number>>;
}

interface Box2D {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

const BUCKET_RULES: ReadonlyArray<[SemanticBucket, RegExp]> = [
  ["bg", /(?:^|[\s_-])(bg|background|backdrop)(?:$|[\s_-])|背景|底色|幕布/i],
  ["fx", /(?:^|[\s_-])(fx|sparkle|glow|effect|star|light)(?:$|[\s_-])|星屑|光效|粒子|光芒|特效|星光/i],
  ["wingL", /(?:左.*(?:翼|翅)|wing[_\s-]*l|left[_\s-]*wing)/i],
  ["wingR", /(?:右.*(?:翼|翅)|wing[_\s-]*r|right[_\s-]*wing)/i],
  ["earL", /(?:左.*耳|ear[_\s-]*l|left[_\s-]*ear)/i],
  ["earR", /(?:右.*(?:耳)|ear[_\s-]*r|right[_\s-]*ear)/i],
  ["browL", /(?:左.*眉|brow[_\s-]*l|eyebrow[_\s-]*l)/i],
  ["browR", /(?:右.*眉|brow[_\s-]*r|eyebrow[_\s-]*r)/i],
  ["eyeL", /(?:左.*(眼|睫|瞳|虹膜|高光)|eye[_\s-]*l|lash[_\s-]*l|iris[_\s-]*l|sclera[_\s-]*l)/i],
  ["eyeR", /(?:右.*(眼|睫|瞳|虹膜|高光)|eye[_\s-]*r|lash[_\s-]*r|iris[_\s-]*r|sclera[_\s-]*r)/i],
  ["eyeL", /(?:eye|iris|pupil|sclera|lash|eyelid|眉眼|眼白|眼瞳|虹膜|睫毛|眼睛)/i],
  ["browL", /(?:brow|eyebrow|眉毛)/i],
  ["mouth", /(?:mouth|lip|tooth|teeth|tongue|嘴|唇|口|舌|牙)/i],
  ["hairFront", /(?:bang|fringe|ahoge|front[_\s-]*hair|hair[_\s-]*front|刘海|额发|前发|呆毛)/i],
  ["hairSide", /(?:side[_\s-]*hair|hair[_\s-]*side|curl|cheek.*hair|侧发|鬓|卷发|发梢|发束|hair[_\s-]*strand|lock)/i],
  ["hairBack", /(?:back[_\s-]*hair|hair[_\s-]*back|rear[_\s-]*hair|ponytail|twin[_\s-]*tail|后发|背发|发尾|双马尾|马尾|长发)/i],
  ["hairFront", /(?:^|[\s_-])hair(?:$|[\s_-])|头发|发丝|发/i],
  ["headBase", /(?:head|face|cheek|nose|头|脸|面部|鼻|颅|腮红)/i],
  ["neck", /(?:neck|collar|颈|脖|衣领|领口|项圈)/i],
  ["armL", /(?:左.*(臂|手|袖|腕)|arm[_\s-]*l|hand[_\s-]*l|sleeve[_\s-]*l)/i],
  ["armR", /(?:右.*(臂|手|袖|腕)|arm[_\s-]*r|hand[_\s-]*r|sleeve[_\s-]*r)/i],
  ["armL", /(?:arm|hand|sleeve|手臂|手掌|手指|袖)/i],
  ["ribbon", /(?:ribbon|bow|tie|scarf|veil|飘带|丝带|缎带|蝴蝶结|围巾|头纱|领结)/i],
  ["skirt", /(?:skirt|dress|cloth|hem|cape|cloak|frill|flounce|裙|下摆|披风|斗篷|荷叶边)/i],
  ["accessory", /(?:crown|hairpin|clip|gem|jewel|watch|book|staff|chain|ornament|hat|皇冠|发卡|宝石|怀表|书|法杖|链|饰品|帽子|珍珠)/i],
  ["chest", /(?:chest|bust|torso|shirt|top|bodice|body|胸|上衣|躯干|主体|身体|服装|clothes|outfit)/i],
];

/** 依据图层名称与父级部件名将 ArtMesh 归入语义解剖桶。 */
export function classifyMeshBucket(meshName: string, partName?: string): SemanticBucket {
  const combined = `${partName ?? ""} ${meshName}`.trim();
  for (const [bucket, re] of BUCKET_RULES) {
    if (re.test(meshName)) return bucket;
  }
  for (const [bucket, re] of BUCKET_RULES) {
    if (re.test(combined)) return bucket;
  }
  if (/翼|翅|wing/i.test(combined)) return "wingL";
  return "torso";
}

function meshWorldBox(project: Live2dProject, scene: ReturnType<typeof evaluateProject>, mesh: ArtMesh): Box2D | null {
  const evalMesh = scene.meshes[mesh.id];
  const pos = evalMesh?.positions ?? mesh.geometry?.positions;
  if (!pos || pos.length < 2) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i + 1 < pos.length; i += 2) {
    const x = pos[i]!;
    const y = pos[i + 1]!;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  if (!Number.isFinite(minX)) return null;
  return { minX, minY, maxX, maxY };
}

function unionBoxes(boxes: readonly Box2D[], fallbackW: number, fallbackH: number): Box2D {
  if (boxes.length === 0) {
    return { minX: 0, minY: 0, maxX: fallbackW, maxY: fallbackH };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const b of boxes) {
    if (b.minX < minX) minX = b.minX;
    if (b.minY < minY) minY = b.minY;
    if (b.maxX > maxX) maxX = b.maxX;
    if (b.maxY > maxY) maxY = b.maxY;
  }
  return { minX, minY, maxX, maxY };
}

function expandBox(b: Box2D, pad: number): Box2D {
  return { minX: b.minX - pad, minY: b.minY - pad, maxX: b.maxX + pad, maxY: b.maxY + pad };
}

function makeRectLatticeWorld(b: Box2D, rows: number, cols: number): number[] {
  const pts: number[] = [];
  for (let r = 0; r <= rows; r++) {
    const ty = rows > 0 ? r / rows : 0;
    const y = b.minY + (b.maxY - b.minY) * ty;
    for (let c = 0; c <= cols; c++) {
      const tx = cols > 0 ? c / cols : 0;
      const x = b.minX + (b.maxX - b.minX) * tx;
      pts.push(x, y);
    }
  }
  return pts;
}

function makeWarpDeformer(
  id: string,
  name: string,
  parent: string | null,
  localPoints: number[],
  rows: number,
  cols: number,
): WarpDeformer {
  return {
    kind: "warp",
    id,
    name,
    parent,
    part: null,
    rows,
    columns: cols,
    bilinear: true,
    lattice: { axes: [], cells: [{ coordinate: [], form: { points: localPoints } }] },
    channels: {},
    opacity: 1,
    multiply: { ...RGB_WHITE },
    screen: { ...RGB_BLACK },
    selectable: true,
    visible: true,
    enabled: true,
    shapes: [],
  };
}

function makeRotationDeformer(
  id: string,
  name: string,
  parent: string | null,
  localPivotX: number,
  localPivotY: number,
  handleLength = 120,
): RotationDeformer {
  return {
    kind: "rotation",
    id,
    name,
    parent,
    part: null,
    baseAngle: 0,
    pivot: { axes: [], cells: [{ coordinate: [], form: { x: localPivotX, y: localPivotY, angle: 0, scale: 1 } }] },
    flipX: false,
    flipY: false,
    channels: {},
    opacity: 1,
    multiply: { ...RGB_WHITE },
    screen: { ...RGB_BLACK },
    selectable: true,
    visible: true,
    enabled: true,
    shapes: [],
    handleLength,
  };
}

function ensureParam(project: Live2dProject, spec: Omit<Parameter, "blend" | "repeat" | "keys">): boolean {
  if (project.parameters.some((p) => p.id === spec.id)) return false;
  project.parameters.push({ ...spec, blend: false, repeat: false, keys: null });
  return true;
}

function ensureGroup(project: Live2dProject, id: string, name: string, paramIds: string[]): boolean {
  const validIds = paramIds.filter((pid) => project.parameters.some((p) => p.id === pid));
  if (validIds.length === 0) return false;
  const existing = project.parameterTree.find((n) => n.kind === "group" && n.id === id);
  if (existing && existing.kind === "group") {
    for (const pid of validIds) {
      if (!existing.children.some((c) => c.kind === "param" && c.id === pid)) {
        existing.children.push({ kind: "param", id: pid });
      }
    }
    return false;
  }
  const node: ParameterNode = {
    kind: "group",
    id,
    name,
    open: true,
    label: { kind: "none" },
    children: validIds.map((pid) => ({ kind: "param", id: pid })),
  };
  project.parameterTree.push(node);
  return true;
}

/**
 * 读取参数的 3 点关键轴（[min, default, max]），避免把 [-30, 30] / [-10, 10] 参数硬编码成 [-1, 0, 1] 导致曲线越过 ±1 后直接钳死跳变。
 */
function paramAxisKeys3(project: Live2dProject, paramId: string): [number, number, number] {
  const p = project.parameters.find((item) => item.id === paramId);
  if (!p) return [-1, 0, 1];
  const lo = Math.min(p.min, p.max);
  const hi = Math.max(p.min, p.max);
  if (hi - lo <= 1e-6) return [-1, 0, 1];
  const mid = p.default > lo + 1e-6 && p.default < hi - 1e-6 ? p.default : (lo + hi) * 0.5;
  return [lo, mid, hi];
}

/**
 * 将世界像素偏移换算为目标 WarpDeformer 父空间局部偏移。
 * 当父节点是 WarpDeformer 时，子晶格坐标处于 [0, 1] 归一化 UV 空间而非像素空间，直接加像素值会放大数百倍飞出画布。
 */
function worldDeltaToLocalScale(basePts: readonly number[], worldBox: Box2D | undefined): [number, number] {
  if (!worldBox) return [1, 1];
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i + 1 < basePts.length; i += 2) {
    const x = basePts[i]!;
    const y = basePts[i + 1]!;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const localW = Math.max(1e-6, maxX - minX);
  const localH = Math.max(1e-6, maxY - minY);
  const worldW = Math.max(1e-6, worldBox.maxX - worldBox.minX);
  const worldH = Math.max(1e-6, worldBox.maxY - worldBox.minY);
  return [localW / worldW, localH / worldH];
}

function setWarp2DKeyform(
  project: Live2dProject,
  d: WarpDeformer,
  paramX: string,
  paramY: string,
  dxWorld: number,
  dyWorld: number,
  worldBox?: Box2D,
): void {
  const basePts = d.lattice?.cells[0]?.form.points;
  if (!basePts || basePts.length < 8) return;
  const [sx, sy] = worldDeltaToLocalScale(basePts, worldBox);
  const dx = dxWorld * sx;
  const dy = dyWorld * sy;
  const keysX = paramAxisKeys3(project, paramX);
  const keysY = paramAxisKeys3(project, paramY);
  const signs = [-1, 0, 1] as const;
  const cells: NonNullable<KeyGrid<LatticePoints>["cells"]> = [];
  for (let iy = 0; iy < 3; iy++) {
    const ky = signs[iy]!;
    for (let ix = 0; ix < 3; ix++) {
      const kx = signs[ix]!;
      const pts = new Array<number>(basePts.length);
      for (let i = 0; i + 1 < basePts.length; i += 2) {
        pts[i] = basePts[i]! + kx * dx;
        pts[i + 1] = basePts[i + 1]! + ky * dy;
      }
      cells.push({ coordinate: [ix, iy], form: { points: pts } });
    }
  }
  d.lattice = {
    axes: [
      { parameter: paramX, keys: [...keysX] },
      { parameter: paramY, keys: [...keysY] },
    ],
    cells,
  };
}

function setWarpSway1D(
  project: Live2dProject,
  d: WarpDeformer,
  paramId: string,
  rows: number,
  cols: number,
  ampXWorld: number,
  ampYWorld: number,
  worldBox?: Box2D,
): void {
  const basePts = d.lattice?.cells[0]?.form.points;
  if (!basePts || basePts.length < 8) return;
  const [sx, sy] = worldDeltaToLocalScale(basePts, worldBox);
  const ampX = ampXWorld * sx;
  const ampY = ampYWorld * sy;
  const keys = paramAxisKeys3(project, paramId);
  const signs = [-1, 0, 1] as const;
  const cells: NonNullable<KeyGrid<LatticePoints>["cells"]> = [];
  for (let ik = 0; ik < 3; ik++) {
    const k = signs[ik]!;
    const pts = new Array<number>(basePts.length);
    for (let r = 0; r <= rows; r++) {
      const weight = rows > 0 ? r / rows : 1;
      for (let c = 0; c <= cols; c++) {
        const idx = (r * (cols + 1) + c) * 2;
        pts[idx] = basePts[idx]! + k * ampX * weight * weight;
        pts[idx + 1] = basePts[idx + 1]! + Math.abs(k) * ampY * weight;
      }
    }
    cells.push({ coordinate: [ik], form: { points: pts } });
  }
  d.lattice = { axes: [{ parameter: paramId, keys: [...keys] }], cells };
}

function setWarpBreath1D(d: WarpDeformer, paramId: string, rows: number, cols: number): void {
  const basePts = d.lattice?.cells[0]?.form.points;
  if (!basePts || basePts.length < 8) return;
  const cx = (basePts[0]! + basePts[basePts.length - 2]!) * 0.5;
  const cy = (basePts[1]! + basePts[basePts.length - 1]!) * 0.5;
  const spanY = Math.abs(basePts[basePts.length - 1]! - basePts[1]!) || 1;
  const keys = [0, 1];
  const cells: NonNullable<KeyGrid<LatticePoints>["cells"]> = [];
  for (let ik = 0; ik < 2; ik++) {
    const k = keys[ik]!;
    const pts = new Array<number>(basePts.length);
    for (let r = 0; r <= rows; r++) {
      const lift = rows > 0 ? (1 - r / rows) : 1;
      for (let c = 0; c <= cols; c++) {
        const idx = (r * (cols + 1) + c) * 2;
        pts[idx] = cx + (basePts[idx]! - cx) * (1 + k * 0.018);
        pts[idx + 1] = basePts[idx + 1]! - k * spanY * 0.025 * lift + (basePts[idx + 1]! - cy) * k * 0.01;
      }
    }
    cells.push({ coordinate: [ik], form: { points: pts } });
  }
  d.lattice = { axes: [{ parameter: paramId, keys: [...keys] }], cells };
}

function setRotationSwing1D(project: Live2dProject, d: RotationDeformer, paramId: string, maxAngleDeg: number): void {
  const basePivot = d.pivot?.cells[0]?.form;
  if (!basePivot) return;
  const keys = paramAxisKeys3(project, paramId);
  const signs = [-1, 0, 1] as const;
  const cells: NonNullable<KeyGrid<Pivot>["cells"]> = signs.map((k, idx) => ({
    coordinate: [idx],
    form: { x: basePivot.x, y: basePivot.y, angle: k * maxAngleDeg, scale: basePivot.scale },
  }));
  d.pivot = { axes: [{ parameter: paramId, keys: [...keys] }], cells };
}

/**
 * 为已导入的扁平 ArtMesh 工程一次性构建商业级正交父子骨架、参数分组、基础关键形与物理预设。
 */
export function applyCommercialAutoRig(
  project: Live2dProject,
  preset: AutoRigPreset = "full",
): AutoRigSummary {
  const summary: AutoRigSummary = {
    preset,
    classifiedMeshes: 0,
    deformersCreated: 0,
    parameterGroupsCreated: 0,
    parametersCreated: 0,
    physicsGroupsCreated: 0,
    bucketCounts: {},
  };
  if (project.meshes.length === 0) return summary;

  // 若工程已有自定义变形器，避免覆盖画师既有层级。
  if (project.deformers.length > 0) {
    return summary;
  }

  const cw = project.canvas.width || 2048;
  const ch = project.canvas.height || 2048;
  const partNameByMesh = new Map<string, string>();
  for (const part of project.parts) {
    for (const ref of part.children) {
      if (ref.kind === "mesh") partNameByMesh.set(ref.id, part.name);
    }
  }

  const initialScene = evaluateProject(project, {});
  const buckets = new Map<SemanticBucket, ArtMesh[]>();
  const worldBoxByMesh = new Map<string, Box2D>();
  const charBoxes: Box2D[] = [];

  for (const mesh of project.meshes) {
    const bucket = classifyMeshBucket(mesh.name, partNameByMesh.get(mesh.id));
    summary.bucketCounts[bucket] = (summary.bucketCounts[bucket] ?? 0) + 1;
    const list = buckets.get(bucket) ?? [];
    list.push(mesh);
    buckets.set(bucket, list);
    summary.classifiedMeshes++;
    const wb = meshWorldBox(project, initialScene, mesh);
    if (wb) {
      worldBoxByMesh.set(mesh.id, wb);
      if (bucket !== "bg") charBoxes.push(wb);
    }
  }

  const bucketBox = (keys: SemanticBucket[], fallback: Box2D): Box2D => {
    const list: Box2D[] = [];
    for (const k of keys) {
      for (const m of buckets.get(k) ?? []) {
        const b = worldBoxByMesh.get(m.id);
        if (b) list.push(b);
      }
    }
    return list.length > 0 ? unionBoxes(list, cw, ch) : fallback;
  };

  const charBox = unionBoxes(charBoxes, cw, ch);
  const charW = Math.max(64, charBox.maxX - charBox.minX);
  const charH = Math.max(64, charBox.maxY - charBox.minY);
  const charCx = (charBox.minX + charBox.maxX) * 0.5;

  const headBuckets: SemanticBucket[] = [
    "headBase", "eyeL", "eyeR", "browL", "browR", "mouth", "earL", "earR", "hairFront", "hairSide", "hairBack",
  ];
  const hasHead = headBuckets.some((b) => (buckets.get(b)?.length ?? 0) > 0);
  const headFallback: Box2D = {
    minX: charCx - charW * 0.25,
    maxX: charCx + charW * 0.25,
    minY: charBox.minY,
    maxY: charBox.minY + charH * 0.38,
  };
  const headBox = expandBox(bucketBox(headBuckets, headFallback), Math.max(12, charW * 0.02));
  const neckPivotX = (headBox.minX + headBox.maxX) * 0.5;
  const neckPivotY = headBox.maxY;

  const addRot = (id: string, name: string, parent: string | null, wx: number, wy: number, handleLen = 120) => {
    const scene = evaluateProject(project, {});
    const [lx, ly] = worldToParentLocal(project, scene, parent, wx, wy);
    const d = makeRotationDeformer(id, name, parent, lx, ly, handleLen);
    project.deformers.push(d);
    summary.deformersCreated++;
    return d;
  };

  const worldBoxByDeformer = new Map<string, Box2D>();

  const addWarp = (id: string, name: string, parent: string | null, wb: Box2D, rows = 2, cols = 2) => {
    const scene = evaluateProject(project, {});
    const worldPts = makeRectLatticeWorld(wb, rows, cols);
    const localPts: number[] = [];
    for (let i = 0; i + 1 < worldPts.length; i += 2) {
      const [lx, ly] = worldToParentLocal(project, scene, parent, worldPts[i]!, worldPts[i + 1]!);
      localPts.push(lx, ly);
    }
    const d = makeWarpDeformer(id, name, parent, localPts, rows, cols);
    project.deformers.push(d);
    worldBoxByDeformer.set(d.id, wb);
    summary.deformersCreated++;
    return d;
  };

  const reparentMeshes = (targetDeformerId: string, meshes: readonly ArtMesh[]) => {
    if (meshes.length === 0) return;
    const scene = evaluateProject(project, {});
    for (const mesh of meshes) {
      if (!mesh.geometry) continue;
      const evalMesh = scene.meshes[mesh.id];
      const worldPos = evalMesh?.positions ?? mesh.geometry.positions;
      const localPos = new Array<number>(worldPos.length);
      for (let i = 0; i + 1 < worldPos.length; i += 2) {
        const [lx, ly] = worldToParentLocal(project, scene, targetDeformerId, worldPos[i]!, worldPos[i + 1]!);
        localPos[i] = lx;
        localPos[i + 1] = ly;
      }
      mesh.geometry.positions = localPos;
      mesh.parent = targetDeformerId;
    }
  };

  // 1) 顶层身体骨架：BodyZ(Rot) -> BodyXY(Warp)
  const bodyZ = addRot("Def_BodyZ", "身体倾斜 Z", null, charCx, charBox.minY + charH * 0.78, Math.round(charH * 0.14));
  const bodyXY = addWarp("Def_BodyXY", "身体转向 XY", bodyZ.id, expandBox(charBox, Math.max(16, charW * 0.04)), 2, 2);

  // 2) 躯干呼吸
  const chestBox = expandBox(bucketBox(["chest", "torso", "neck"], charBox), Math.max(8, charW * 0.01));
  const chestBreath = addWarp("Def_ChestBreath", "胸廓呼吸", bodyXY.id, chestBox, 2, 2);
  reparentMeshes(chestBreath.id, [...(buckets.get("chest") ?? []), ...(buckets.get("torso") ?? []), ...(buckets.get("neck") ?? []), ...(buckets.get("accessory") ?? [])]);

  // 3) 头部正交骨架（minimal 以上若存在头部件，或 full/default 均建立完整结构方便扩展）
  let headZ: RotationDeformer | null = null;
  let headXY: WarpDeformer | null = null;
  let facialXY: WarpDeformer | null = null;
  let hairFrontD: WarpDeformer | null = null;
  let hairSideD: WarpDeformer | null = null;
  let hairBackD: WarpDeformer | null = null;
  let earLD: RotationDeformer | null = null;
  let earRD: RotationDeformer | null = null;
  if (hasHead || preset === "full") {
    headZ = addRot("Def_HeadZ", "头部歪头 Z", bodyXY.id, neckPivotX, neckPivotY, Math.round(charH * 0.09));
    headXY = addWarp("Def_HeadXY", "头部转向 XY", headZ.id, headBox, 2, 2);
    reparentMeshes(headXY.id, buckets.get("headBase") ?? []);

    const faceMeshes = [
      ...(buckets.get("eyeL") ?? []),
      ...(buckets.get("eyeR") ?? []),
      ...(buckets.get("browL") ?? []),
      ...(buckets.get("browR") ?? []),
      ...(buckets.get("mouth") ?? []),
    ];
    if (faceMeshes.length > 0) {
      facialXY = addWarp("Def_FacialXY", "五官 2.5D 视差", headXY.id, expandBox(bucketBox(["eyeL", "eyeR", "browL", "browR", "mouth"], headBox), 8), 2, 2);
      reparentMeshes(facialXY.id, faceMeshes);
    }
    const hf = buckets.get("hairFront") ?? [];
    if (hf.length > 0) {
      hairFrontD = addWarp("Def_HairFront", "前发刘海摆动", headXY.id, expandBox(bucketBox(["hairFront"], headBox), 8), 3, 2);
      reparentMeshes(hairFrontD.id, hf);
    }
    const hs = buckets.get("hairSide") ?? [];
    if (hs.length > 0) {
      hairSideD = addWarp("Def_HairSide", "侧发卷发摆动", headXY.id, expandBox(bucketBox(["hairSide"], headBox), 8), 3, 2);
      reparentMeshes(hairSideD.id, hs);
    }
    const hb = buckets.get("hairBack") ?? [];
    if (hb.length > 0) {
      hairBackD = addWarp("Def_HairBack", "后发长发摆动", headXY.id, expandBox(bucketBox(["hairBack"], headBox), 10), 3, 2);
      reparentMeshes(hairBackD.id, hb);
    }
    const el = buckets.get("earL") ?? [];
    if (el.length > 0) {
      const eb = bucketBox(["earL"], headBox);
      earLD = addRot("Def_EarL", "左耳弹性", headXY.id, eb.maxX, eb.maxY, 80);
      reparentMeshes(earLD.id, el);
    }
    const er = buckets.get("earR") ?? [];
    if (er.length > 0) {
      const eb = bucketBox(["earR"], headBox);
      earRD = addRot("Def_EarR", "右耳弹性", headXY.id, eb.minX, eb.maxY, 80);
      reparentMeshes(earRD.id, er);
    }
  }

  // 4) 四肢 / 羽翼（肩根 Rotation + 羽尖子级 Warp 实现分段滞后） / 裙摆 / 飘带
  const makeWing = (side: "L" | "R", meshes: readonly ArtMesh[]) => {
    if (meshes.length === 0) return null;
    const wb = bucketBox([side === "L" ? "wingL" : "wingR"], charBox);
    const rootX = side === "L" ? wb.maxX - (wb.maxX - wb.minX) * 0.14 : wb.minX + (wb.maxX - wb.minX) * 0.14;
    const rootY = wb.minY + (wb.maxY - wb.minY) * 0.68;
    const rot = addRot(`Def_Wing${side}`, side === "L" ? "左翼翼根" : "右翼翼根", bodyXY.id, rootX, rootY, Math.round(charW * 0.08));
    const tip = addWarp(`Def_Wing${side}_Tip`, side === "L" ? "左翼羽尖滞后" : "右翼羽尖滞后", rot.id, expandBox(wb, 10), 3, 2);
    reparentMeshes(tip.id, meshes);
    return { rot, tip };
  };
  const wingL = makeWing("L", buckets.get("wingL") ?? []);
  const wingR = makeWing("R", buckets.get("wingR") ?? []);

  let armLD: RotationDeformer | null = null;
  let armRD: RotationDeformer | null = null;
  if ((buckets.get("armL")?.length ?? 0) > 0) {
    const ab = bucketBox(["armL"], charBox);
    armLD = addRot("Def_ArmL", "左臂肩轴", bodyXY.id, ab.maxX, ab.minY + (ab.maxY - ab.minY) * 0.15, 100);
    reparentMeshes(armLD.id, buckets.get("armL")!);
  }
  if ((buckets.get("armR")?.length ?? 0) > 0) {
    const ab = bucketBox(["armR"], charBox);
    armRD = addRot("Def_ArmR", "右臂肩轴", bodyXY.id, ab.minX, ab.minY + (ab.maxY - ab.minY) * 0.15, 100);
    reparentMeshes(armRD.id, buckets.get("armR")!);
  }

  let skirtD: WarpDeformer | null = null;
  if ((buckets.get("skirt")?.length ?? 0) > 0) {
    skirtD = addWarp("Def_Skirt", "裙摆流体", bodyXY.id, expandBox(bucketBox(["skirt"], charBox), 10), 3, 2);
    reparentMeshes(skirtD.id, buckets.get("skirt")!);
  }

  let ribbonD: WarpDeformer | null = null;
  if ((buckets.get("ribbon")?.length ?? 0) > 0) {
    ribbonD = addWarp("Def_Ribbon", "飘带流体", bodyXY.id, expandBox(bucketBox(["ribbon"], charBox), 8), 3, 2);
    reparentMeshes(ribbonD.id, buckets.get("ribbon")!);
  }

  const fxMeshes = buckets.get("fx") ?? [];
  if (fxMeshes.length > 0) {
    const fxD = addWarp("Def_FX", "星屑光效", bodyXY.id, expandBox(bucketBox(["fx"], charBox), 8), 2, 2);
    reparentMeshes(fxD.id, fxMeshes);
  }

  // 5) 注册参数与分组
  const paramDefs: Array<[string, string, number, number, number]> = [
    ["ParamBodyAngleX", "身体 左右", -10, 10, 0],
    ["ParamBodyAngleY", "身体 上下", -10, 10, 0],
    ["ParamBodyAngleZ", "身体 倾斜", -10, 10, 0],
    ["ParamBreath", "呼吸起伏", 0, 1, 0],
    ["ParamAngleX", "转头 左右", -30, 30, 0],
    ["ParamAngleY", "抬头 低头", -30, 30, 0],
    ["ParamAngleZ", "歪头", -30, 30, 0],
    ["ParamEyeLOpen", "左眼 开合", 0, 1, 1],
    ["ParamEyeROpen", "右眼 开合", 0, 1, 1],
    ["ParamEyeBallX", "视线 左右", -1, 1, 0],
    ["ParamEyeBallY", "视线 上下", -1, 1, 0],
    ["ParamBrowLY", "左眉 上下", -1, 1, 0],
    ["ParamBrowRY", "右眉 上下", -1, 1, 0],
    ["ParamMouthOpenY", "口型 张合", 0, 1, 0],
    ["ParamMouthForm", "口型 微笑", -1, 1, 0],
    ["ParamHairFront", "前发 摆动", -1, 1, 0],
    ["ParamHairSide", "侧发 摆动", -1, 1, 0],
    ["ParamHairBack", "后发 摆动", -1, 1, 0],
    ["ParamWingL", "左翼 展合", -1, 1, 0],
    ["ParamWingR", "右翼 展合", -1, 1, 0],
    ["ParamWingTipL", "左翼 羽尖滞后", -1, 1, 0],
    ["ParamWingTipR", "右翼 羽尖滞后", -1, 1, 0],
    ["ParamSkirt", "裙摆 摆动", -1, 1, 0],
    ["ParamRibbon", "飘带 摆动", -1, 1, 0],
  ];
  for (const [id, name, min, max, def] of paramDefs) {
    if (ensureParam(project, { id, name, min, max, default: def })) summary.parametersCreated++;
  }

  const groups: Array<[string, string, string[]]> = [
    ["ParamGroupBody", "身体", ["ParamBodyAngleX", "ParamBodyAngleY", "ParamBodyAngleZ", "ParamBreath"]],
    ["ParamGroupHead", "头部", ["ParamAngleX", "ParamAngleY", "ParamAngleZ"]],
    ["ParamGroupEye", "眼部", ["ParamEyeLOpen", "ParamEyeROpen", "ParamEyeBallX", "ParamEyeBallY", "ParamBrowLY", "ParamBrowRY"]],
    ["ParamGroupMouth", "口型", ["ParamMouthOpenY", "ParamMouthForm"]],
    ["ParamGroupHair", "发丝物理", ["ParamHairFront", "ParamHairSide", "ParamHairBack"]],
    ["ParamGroupWingsCloth", "羽翼与衣摆", ["ParamWingL", "ParamWingR", "ParamWingTipL", "ParamWingTipR", "ParamSkirt", "ParamRibbon"]],
  ];
  for (const [gid, gname, pids] of groups) {
    if (ensureGroup(project, gid, gname, pids)) summary.parameterGroupsCreated++;
  }

  // 6) default/full 预设写入立即可动的正交关键形与物理链
  if (preset !== "minimal") {
    setRotationSwing1D(project, bodyZ, "ParamBodyAngleZ", 4);
    setWarp2DKeyform(project, bodyXY, "ParamBodyAngleX", "ParamBodyAngleY", charW * 0.015, charH * 0.01, worldBoxByDeformer.get(bodyXY.id));
    setWarpBreath1D(chestBreath, "ParamBreath", 2, 2);

    if (headZ) setRotationSwing1D(project, headZ, "ParamAngleZ", 12);
    if (headXY) setWarp2DKeyform(project, headXY, "ParamAngleX", "ParamAngleY", Math.max(8, (headBox.maxX - headBox.minX) * 0.03), Math.max(6, (headBox.maxY - headBox.minY) * 0.025), worldBoxByDeformer.get(headXY.id));
    if (facialXY) setWarp2DKeyform(project, facialXY, "ParamAngleX", "ParamAngleY", Math.max(6, (headBox.maxX - headBox.minX) * 0.022), Math.max(4, (headBox.maxY - headBox.minY) * 0.018), worldBoxByDeformer.get(facialXY.id));
    if (hairFrontD) setWarpSway1D(project, hairFrontD, "ParamHairFront", 3, 2, charW * 0.012, charH * 0.004, worldBoxByDeformer.get(hairFrontD.id));
    if (hairSideD) setWarpSway1D(project, hairSideD, "ParamHairSide", 3, 2, charW * 0.02, charH * 0.006, worldBoxByDeformer.get(hairSideD.id));
    if (hairBackD) setWarpSway1D(project, hairBackD, "ParamHairBack", 3, 2, charW * 0.028, charH * 0.008, worldBoxByDeformer.get(hairBackD.id));
    if (earLD) setRotationSwing1D(project, earLD, "ParamAngleZ", 8);
    if (earRD) setRotationSwing1D(project, earRD, "ParamAngleZ", -8);

    if (wingL) {
      setRotationSwing1D(project, wingL.rot, "ParamWingL", -12);
      setWarpSway1D(project, wingL.tip, "ParamWingTipL", 3, 2, charW * 0.018, charH * 0.012, worldBoxByDeformer.get(wingL.tip.id));
    }
    if (wingR) {
      setRotationSwing1D(project, wingR.rot, "ParamWingR", 12);
      setWarpSway1D(project, wingR.tip, "ParamWingTipR", 3, 2, -charW * 0.018, charH * 0.012, worldBoxByDeformer.get(wingR.tip.id));
    }
    if (armLD) setRotationSwing1D(project, armLD, "ParamBodyAngleZ", 5);
    if (armRD) setRotationSwing1D(project, armRD, "ParamBodyAngleZ", -5);
    if (skirtD) setWarpSway1D(project, skirtD, "ParamSkirt", 3, 2, charW * 0.025, charH * 0.005, worldBoxByDeformer.get(skirtD.id));
    if (ribbonD) setWarpSway1D(project, ribbonD, "ParamRibbon", 3, 2, charW * 0.032, charH * 0.008, worldBoxByDeformer.get(ribbonD.id));

    const addPhys = (kind: PhysicsPresetKind, id: string, name: string, ins: string[], outs: string[]) => {
      if (project.physics.groups.some((g) => g.id === id)) return;
      project.physics.groups.push(createPhysicsPreset(kind, id, name, ins, outs));
      summary.physicsGroupsCreated++;
    };
    if (hairFrontD || hairSideD || hairBackD) {
      addPhys("hair_long", "Phys_Hair", "发丝物理", ["ParamAngleX", "ParamAngleZ"], ["ParamHairFront", "ParamHairSide", "ParamHairBack"]);
    }
    if (wingL || wingR) {
      addPhys("wing_feather", "Phys_Wings", "羽尖滞后物理", ["ParamWingL", "ParamWingR"], ["ParamWingTipL", "ParamWingTipR"]);
    }
    if (ribbonD) addPhys("ribbon", "Phys_Ribbon", "飘带物理", ["ParamBodyAngleX", "ParamBodyAngleZ"], ["ParamRibbon"]);
    if (skirtD) addPhys("cloth", "Phys_Skirt", "裙摆物理", ["ParamBodyAngleX", "ParamBodyAngleZ"], ["ParamSkirt"]);
    if (earLD || earRD) addPhys("ear_bounce", "Phys_Ear", "耳朵弹性", ["ParamAngleX", "ParamAngleZ"], ["ParamAngleZ"]);
  }

  project.renderRoot = deriveRenderRoot(project);
  return summary;
}
