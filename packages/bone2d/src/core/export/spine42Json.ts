/**
 * Single-version Spine 4.2 JSON exporter and 4.3->4.2 compatibility validator.
 *
 * Aligns output strictly with official spine-core 4.2 SkeletonJson:
 * - skeleton.spine = "4.2.0"
 * - top-level ordered `ik`, `transform`, `path`, `physics` constraint arrays (`order: 0..n-1`)
 * - 6-channel flattened TransformConstraint (`target`, `local`, `relative`, explicit `mix*` & offsets)
 * - PathConstraint `slot` -> `target`
 * - IKConstraint `scaleY: "uniform"` -> `uniform: true`
 * - PhysicsConstraint explicit `inertia` / `damping` (4.2 defaults differ from 4.3), `scaleY` stripped
 * - LinkedMesh `source` -> `parent`, banning cross-slot links under 4.2
 * - Gates 4.3-only features (sliders, drawOrderFolders, clipping inverse/convex, cross-slot linked meshes, asymmetric transform locals/cross-property drives)
 */
import { curveToAbsolute } from '../curve';
import { deformLength } from '../mesh';
import { linkSource } from '../links';
import type {
  Animation,
  Attachment,
  Constraint,
  Id,
  IkKey,
  Influence,
  Key,
  MeshAttachment,
  Project,
  SequenceDef,
  SkeletonDoc,
  Timeline,
  TransformConstraint,
  TransformProp,
} from '../model';
import { GLOBAL_PHYSICS, PHYSICS_PARAMS, polygonVertexCount } from '../model';
import { compileSkeleton, createSkeleton } from '../skeleton';
import { attachmentId, bonesInOrder, editorEdges, editorNames, withBaseSkin } from './spineEditor';

export const SPINE_42_VERSION = '4.2.0';

/** Compatibility issue discovered when validating a 4.3 SkeletonDoc/Project against Spine 4.2. */
export interface Spine42CompatIssue {
  code: string;
  path: string;
  message: string;
  severity: 'error' | 'warning';
}

/** Options controlling Spine 4.2 JSON serialization. */
export interface Spine42ExportOptions {
  /** Throw when any compatibility error is present (default: true). When false, 4.3-only constructs are downgraded or stripped. */
  strict?: boolean;
  /** Optional map of attachment image paths (or names) to atlas region paths. */
  imagePaths?: Record<string, string>;
  /** Images directory path stored under skeleton.images when nonessential is enabled. */
  imagesPath?: string;
  /** Include non-essential editor metadata such as fps, images path, bone colors, and mesh edges (default: true). */
  nonessential?: boolean;
  /** Reorganize skins with a `base` skin compatible with the Spine editor import workflow. */
  editorSkins?: boolean;
  /** Emit `alpha`/`rgb` timelines instead of `rgba` when only alpha or RGB channels change. */
  splitColor?: boolean;
}

type Json = Record<string, unknown>;

const TRANSFORM_CHANNEL_ORDER: readonly TransformProp[] = ['rotate', 'x', 'y', 'scaleX', 'scaleY', 'shearY'];
const TRANSFORM_MIX_KEYS = {
  rotate: 'mixRotate',
  x: 'mixX',
  y: 'mixY',
  scaleX: 'mixScaleX',
  scaleY: 'mixScaleY',
  shearY: 'mixShearY',
} as const;

const r5 = (v: number): number => {
  if (!Number.isFinite(v)) return 0;
  const x = Math.round(v * 1e5) / 1e5;
  return Object.is(x, -0) ? 0 : x;
};

const rs = (v: number): number => {
  if (!Number.isFinite(v)) return 0;
  const x = +v.toPrecision(7);
  return Object.is(x, -0) ? 0 : x;
};

function hex2(v: number): string {
  const n = Number.isFinite(v) ? Math.max(0, Math.min(255, Math.round(v * 255))) : 255;
  return (n < 16 ? '0' : '') + n.toString(16);
}

function hexColor(c: ArrayLike<number>, withAlpha: boolean): string {
  return hex2(c[0]!) + hex2(c[1]!) + hex2(c[2]!) + (withAlpha ? hex2(c[3]!) : '');
}

function sameBytes(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  for (let i = 0; i < a.length; i++) if (hex2(a[i]!) !== hex2(b[i]!)) return false;
  return true;
}

function fnv(str: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < str.length; i++) {
    h1 = Math.imul(h1 ^ str.charCodeAt(i), 0x01000193) >>> 0;
    h2 = (Math.imul(h2 + str.charCodeAt(i), 0x85ebca6b) ^ (h1 >>> 7)) >>> 0;
  }
  const bytes = [h1, h2].flatMap((h) => [h & 255, (h >>> 8) & 255, (h >>> 16) & 255, (h >>> 24) & 255]);
  const b64 = typeof btoa === 'function' ? btoa(String.fromCharCode(...bytes)) : Buffer.from(bytes).toString('base64');
  return b64.replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function setIf(o: Json, key: string, v: unknown, def: unknown) {
  if (v !== def) o[key] = v;
}

function withTime(o: Json, time: number) {
  if (time !== 0) o.time = r5(time);
}

function curveOf(k: Key, next: Key | undefined, channels: number | readonly number[]): unknown {
  if (!next || k.curve === undefined) return undefined;
  if (k.curve === 'stepped') return 'stepped';
  const list = typeof channels === 'number' ? Array.from({ length: channels }, (_, i) => i) : channels;
  const out: number[] = [];
  for (const c of list) {
    const a = curveToAbsolute(k.curve, c, k.time, k.value[c]!, next.time, next.value[c]!);
    out.push(r5(a[0]!), r5(a[1]!), r5(a[2]!), r5(a[3]!));
  }
  return out;
}

function curveAbsDeform(k: Key, next: Key): number[] {
  const c = k.curve as number[];
  return [r5(k.time + c[0]! * (next.time - k.time)), r5(c[1]!), r5(k.time + c[2]! * (next.time - k.time)), r5(c[3]!)];
}

function activeTransformChannels(c: TransformConstraint): Set<TransformProp> {
  const active = new Set<TransformProp>();
  for (const from of c.properties) {
    if (from.offset !== 0) continue;
    for (const to of from.to) {
      if (to.prop === from.prop && to.offset === 0 && to.scale === 1) active.add(to.prop);
    }
  }
  return active;
}

function validateTransformConstraint(c: TransformConstraint, issues: Spine42CompatIssue[]) {
  const basePath = `constraints.${c.name}`;
  if (c.localSource !== c.localTarget) {
    issues.push({
      code: 'TRANSFORM_SPLIT_LOCAL',
      path: basePath,
      severity: 'error',
      message: `Transform constraint "${c.name}" has mismatched localSource (${c.localSource}) and localTarget (${c.localTarget}); Spine 4.2 supports only a single local flag.`,
    });
  }
  let hasCrossProp = false;
  for (const from of c.properties) {
    if (from.offset !== 0 || from.to.length > 1) {
      hasCrossProp = true;
      break;
    }
    for (const to of from.to) {
      if (to.prop !== from.prop || to.offset !== 0 || to.scale !== 1) {
        hasCrossProp = true;
        break;
      }
    }
    if (hasCrossProp) break;
  }
  if (hasCrossProp) {
    issues.push({
      code: 'TRANSFORM_CROSS_PROPERTY',
      path: `${basePath}.properties`,
      severity: 'error',
      message: `Transform constraint "${c.name}" uses Spine 4.3 property remapping/scaling/offsets not supported in Spine 4.2.`,
    });
  }
  if (c.clamp) {
    issues.push({
      code: 'TRANSFORM_CLAMP',
      path: `${basePath}.clamp`,
      severity: 'warning',
      message: `Transform constraint "${c.name}" uses clamping, which Spine 4.2 does not support.`,
    });
  }
}

/**
 * Validates a project for Spine 4.2 compatibility before exporting.
 * Returns structured errors (4.3-only features blocked in strict mode) and warnings (lossy fallbacks).
 */
export function validateSpine42Compatibility(project: Project): Spine42CompatIssue[] {
  const doc = project.skeleton;
  const issues: Spine42CompatIssue[] = [];
  const slotName = (id: Id) => doc.slots.find((s) => s.id === id)?.name ?? id;

  for (const c of doc.constraints) {
    if (c.type === 'slider') {
      issues.push({
        code: 'SLIDER_CONSTRAINT',
        path: `constraints.${c.name}`,
        severity: 'error',
        message: `Slider constraint "${c.name}" is a Spine 4.3 feature and is not supported in Spine 4.2.`,
      });
    } else if (c.type === 'transform') {
      validateTransformConstraint(c, issues);
    } else if (c.type === 'ik' && c.scaleY === 'volume') {
      issues.push({
        code: 'IK_SCALE_Y_VOLUME',
        path: `constraints.${c.name}.scaleY`,
        severity: 'warning',
        message: `IK constraint "${c.name}" uses scaleY "volume", which Spine 4.2 does not support (only "uniform").`,
      });
    } else if (c.type === 'physics' && c.scaleY !== 'none') {
      issues.push({
        code: 'PHYSICS_SCALE_Y',
        path: `constraints.${c.name}.scaleY`,
        severity: 'warning',
        message: `Physics constraint "${c.name}" uses scaleY "${c.scaleY}", which Spine 4.2 omits.`,
      });
    }
  }

  for (const skin of doc.skins) {
    for (const [slotId, slotMap] of Object.entries(skin.attachments)) {
      const sn = slotName(slotId);
      for (const [attKey, att] of Object.entries(slotMap)) {
        const basePath = `skins.${skin.name}.attachments.${sn}.${attKey}`;
        if (att.type === 'clipping') {
          if (att.inverse) {
            issues.push({
              code: 'CLIPPING_INVERSE',
              path: `${basePath}.inverse`,
              severity: 'error',
              message: `Clipping attachment "${att.name}" uses inverse clipping, which requires Spine 4.3+.`,
            });
          }
          if (att.convex) {
            issues.push({
              code: 'CLIPPING_CONVEX',
              path: `${basePath}.convex`,
              severity: 'error',
              message: `Clipping attachment "${att.name}" uses convex hull mode, which requires Spine 4.3+.`,
            });
          }
        } else if (att.type === 'mesh' && att.link) {
          const src = linkSource(doc, slotId, att);
          const isCrossSlot = src ? src.slotId !== slotId : Boolean(att.link.slot && att.link.slot !== slotId);
          if (isCrossSlot) {
            issues.push({
              code: 'LINKED_MESH_CROSS_SLOT',
              path: `${basePath}.link`,
              severity: 'error',
              message: `Linked mesh "${att.name}" references source mesh "${att.link.source}" on a different slot, which requires Spine 4.3+.`,
            });
          }
        }
      }
    }
  }

  let hasAnimatedDrawOrderFolder = false;
  for (const anim of doc.animations) {
    if (anim.slider && Object.values(anim.slider).some((tl) => Boolean(tl?.time?.length || tl?.mix?.length))) {
      issues.push({
        code: 'SLIDER_TIMELINE',
        path: `animations.${anim.name}.slider`,
        severity: 'error',
        message: `Animation "${anim.name}" keys slider timelines, which are not supported in Spine 4.2.`,
      });
    }
    if (anim.drawOrderFolder && Object.keys(anim.drawOrderFolder).length > 0) {
      hasAnimatedDrawOrderFolder = true;
      issues.push({
        code: 'DRAW_ORDER_FOLDER',
        path: `animations.${anim.name}.drawOrderFolder`,
        severity: 'error',
        message: `Animation "${anim.name}" uses draw order folder timelines, which require Spine 4.3+.`,
      });
    }
  }
  if (!hasAnimatedDrawOrderFolder && doc.drawOrderFolders && doc.drawOrderFolders.length > 0) {
    issues.push({
      code: 'DRAW_ORDER_FOLDER',
      path: 'drawOrderFolders',
      severity: 'error',
      message: `Skeleton uses ${doc.drawOrderFolders.length} draw order folder(s), which are not supported in Spine 4.2.`,
    });
  }

  return issues;
}

function exportVertices(att: { vertices: number[]; weights: Influence[][] | null }, boneIndex: Map<Id, number>): number[] {
  if (!att.weights) return att.vertices.map((x) => r5(x));
  const v: number[] = [];
  for (const list of att.weights) {
    const valid = list.filter((inf) => boneIndex.has(inf[0]));
    if (valid.length === 0) {
      v.push(1, 0, 0, 0, 1);
      continue;
    }
    v.push(valid.length);
    for (const inf of valid) v.push(boneIndex.get(inf[0])!, r5(inf[1]), r5(inf[2]), r5(inf[3]));
  }
  return v;
}

function exportSequence(s: SequenceDef): Json {
  const o: Json = { count: s.count };
  setIf(o, 'start', s.start, 1);
  setIf(o, 'digits', s.digits, 0);
  setIf(o, 'setup', s.setupIndex, 0);
  return o;
}

function resolveAttachmentPath(att: { name: string; path: string }, imagePaths?: Record<string, string>): string {
  if (!imagePaths) return att.path;
  return imagePaths[att.path] ?? imagePaths[att.name] ?? att.path;
}

interface Link42Json {
  parent: string;
  skin: string;
  deform: boolean;
}

function exportAttachment42(
  att: Attachment,
  key: string,
  boneIndex: Map<Id, number>,
  slotName: (id: Id) => string,
  pathLengths: number[],
  linked: Link42Json | null,
  imagePaths: Record<string, string> | undefined,
  nonessential: boolean,
): Json {
  const o: Json = {};
  if (att.name !== key) o.name = att.name;
  if (att.type === 'path') {
    o.type = 'path';
    if (att.closed) o.closed = true;
    if (!att.constantSpeed) o.constantSpeed = false;
    o.vertexCount = polygonVertexCount(att);
    o.vertices = exportVertices(att, boneIndex);
    o.lengths = pathLengths.map((v) => r5(v));
    o.color = hexColor(att.color, true);
    return o;
  }
  if (att.type === 'point') {
    o.type = 'point';
    setIf(o, 'x', r5(att.x), 0);
    setIf(o, 'y', r5(att.y), 0);
    setIf(o, 'rotation', r5(att.rotation), 0);
    o.color = hexColor(att.color, true);
    return o;
  }
  if (att.type === 'boundingbox' || att.type === 'clipping') {
    o.type = att.type;
    if (att.type === 'clipping') {
      const end = att.end ? slotName(att.end) : '';
      if (end) o.end = end;
      // 4.2 does not support clipping.convex or clipping.inverse
    }
    o.vertexCount = polygonVertexCount(att);
    o.vertices = exportVertices(att, boneIndex);
    o.color = hexColor(att.color, true);
    return o;
  }
  if (att.type === 'region') {
    const resolved = resolveAttachmentPath(att, imagePaths);
    if (resolved !== att.name) o.path = resolved;
    setIf(o, 'x', r5(att.x), 0);
    setIf(o, 'y', r5(att.y), 0);
    setIf(o, 'scaleX', r5(att.scaleX), 1);
    setIf(o, 'scaleY', r5(att.scaleY), 1);
    setIf(o, 'rotation', r5(att.rotation), 0);
    o.width = r5(att.width);
    o.height = r5(att.height);
    const col = hexColor(att.color, true);
    if (col !== 'ffffffff') o.color = col;
    if (att.sequence) o.sequence = exportSequence(att.sequence);
    return o;
  }

  const resolved = resolveAttachmentPath(att, imagePaths);
  const col = hexColor(att.color, true);
  if (linked) {
    o.type = 'linkedmesh';
    if (resolved !== att.name) o.path = resolved;
    if (col !== 'ffffffff') o.color = col;
    o.width = r5(att.width);
    o.height = r5(att.height);
    o.parent = linked.parent;
    if (linked.skin) o.skin = linked.skin;
    if (!linked.deform) o.timelines = false;
    if (att.sequence) o.sequence = exportSequence(att.sequence);
    return o;
  }

  o.type = 'mesh';
  if (resolved !== att.name) o.path = resolved;
  if (col !== 'ffffffff') o.color = col;
  o.width = r5(att.width);
  o.height = r5(att.height);
  o.uvs = att.uvs.map((v) => r5(v));
  o.triangles = att.triangles.slice();
  o.hull = att.hull;
  if (nonessential) o.edges = editorEdges(att);
  o.vertices = exportVertices(att, boneIndex);
  if (att.sequence) o.sequence = exportSequence(att.sequence);
  return o;
}

function buildConstraints42(
  doc: SkeletonDoc,
  boneName: (id: Id) => string,
  slotName: (id: Id) => string,
): {
  ik: Json[];
  transform: Json[];
  path: Json[];
  physics: Json[];
  transformChannels: Map<Id, Set<TransformProp>>;
} {
  const ik: Json[] = [];
  const transform: Json[] = [];
  const path: Json[] = [];
  const physics: Json[] = [];
  const transformChannels = new Map<Id, Set<TransformProp>>();
  const boneSet = new Set(doc.bones.map((b) => b.id));
  const slotSet = new Set(doc.slots.map((s) => s.id));

  let order = 0;
  for (const c of doc.constraints) {
    if (c.type === 'slider') continue;
    if (c.type === 'ik') {
      const o: Json = {
        name: c.name,
        order: order++,
        bones: c.bones.map(boneName),
        target: boneName(c.target),
      };
      if (c.skinRequired) o.skin = true;
      setIf(o, 'mix', r5(c.mix), 1);
      setIf(o, 'softness', r5(c.softness), 0);
      if (!c.bendPositive) o.bendPositive = false;
      if (c.compress) o.compress = true;
      if (c.stretch) o.stretch = true;
      if (c.scaleY === 'uniform') o.uniform = true;
      ik.push(o);
    } else if (c.type === 'transform') {
      const active = activeTransformChannels(c);
      transformChannels.set(c.id, active);
      const o: Json = {
        name: c.name,
        order: order++,
        bones: c.bones.map(boneName),
        target: boneName(c.source),
      };
      if (c.skinRequired) o.skin = true;
      if (c.localSource && c.localTarget ? true : c.localTarget) o.local = true;
      if (c.additive) o.relative = true;
      setIf(o, 'rotation', r5(c.offsets.rotation), 0);
      setIf(o, 'x', r5(c.offsets.x), 0);
      setIf(o, 'y', r5(c.offsets.y), 0);
      setIf(o, 'scaleX', r5(c.offsets.scaleX), 0);
      setIf(o, 'scaleY', r5(c.offsets.scaleY), 0);
      setIf(o, 'shearY', r5(c.offsets.shearY), 0);
      // 4.2 defaults mixRotate/mixX/mixScaleX/mixShearY to 1, mixY=mixX, mixScaleY=mixScaleX: always write all 6 explicitly.
      for (const prop of TRANSFORM_CHANNEL_ORDER) {
        o[TRANSFORM_MIX_KEYS[prop]] = active.has(prop) ? r5(c.mix[prop]) : 0;
      }
      transform.push(o);
    } else if (c.type === 'path') {
      if (!slotSet.has(c.target)) continue;
      const o: Json = {
        name: c.name,
        order: order++,
        bones: c.bones.map(boneName),
        target: slotName(c.target),
      };
      if (c.skinRequired) o.skin = true;
      setIf(o, 'positionMode', c.positionMode, 'percent');
      setIf(o, 'spacingMode', c.spacingMode, 'length');
      setIf(o, 'rotateMode', c.rotateMode, 'tangent');
      setIf(o, 'rotation', r5(c.offsetRotation), 0);
      setIf(o, 'position', rs(c.position), 0);
      setIf(o, 'spacing', rs(c.spacing), 0);
      setIf(o, 'mixRotate', r5(c.mix.rotate), 1);
      setIf(o, 'mixX', r5(c.mix.x), 1);
      o.mixY = r5(c.mix.y);
      path.push(o);
    } else if (c.type === 'physics') {
      if (!boneSet.has(c.bone)) continue;
      const o: Json = {
        name: c.name,
        order: order++,
        bone: boneName(c.bone),
      };
      if (c.skinRequired) o.skin = true;
      setIf(o, 'x', rs(c.x), 0);
      setIf(o, 'y', rs(c.y), 0);
      setIf(o, 'rotate', rs(c.rotate), 0);
      setIf(o, 'scaleX', rs(c.scaleX), 0);
      setIf(o, 'shearX', rs(c.shearX), 0);
      setIf(o, 'limit', rs(c.limit), 5000);
      setIf(o, 'fps', rs(c.fps), 60);
      // 4.2 defaults inertia=1 and damping=1 (4.3 defaults: 0.5 and 0.85), so emit explicitly.
      o.inertia = rs(c.inertia);
      setIf(o, 'strength', rs(c.strength), 100);
      o.damping = rs(c.damping);
      setIf(o, 'mass', rs(c.mass), 1);
      setIf(o, 'wind', rs(c.wind), 0);
      setIf(o, 'gravity', rs(c.gravity), 0);
      setIf(o, 'mix', rs(c.mix), 1);
      for (const p of PHYSICS_PARAMS) if (c.global[p]) o[`${p}Global`] = true;
      physics.push(o);
    }
  }

  return { ik, transform, path, physics, transformChannels };
}

function drawOrderOffsets42(setup: Id[], target: Id[]): { id: Id; offset: number }[] {
  const order = [...setup];
  const out: { id: Id; offset: number }[] = [];
  for (let i = 0; i < target.length; i++) {
    const id = target[i]!;
    const from = order.indexOf(id);
    if (from < 0 || from === i) continue;
    order.splice(from, 1);
    order.splice(i, 0, id);
    out.push({ id, offset: i - from });
  }
  return out;
}

function exportScalarKeys(keys: Timeline | undefined, field = 'value', useSignificant = false): Json[] | undefined {
  if (!keys?.length) return undefined;
  const fmt = useSignificant ? rs : r5;
  return keys.map((k, i) => {
    const e: Json = {};
    withTime(e, k.time);
    e[field] = fmt(k.value[0]!);
    const cv = curveOf(k, keys[i + 1], 1);
    if (cv !== undefined) e.curve = cv;
    return e;
  });
}

function encodeDeformKeys(keys: Timeline): Json[] {
  return keys.map((k, i) => {
    const e: Json = {};
    withTime(e, k.time);
    let first = -1;
    let last = -1;
    for (let j = 0; j < k.value.length; j++) {
      if (Math.abs(k.value[j]!) > 1e-6) {
        if (first < 0) first = j;
        last = j;
      }
    }
    if (first >= 0) {
      if (first > 0) e.offset = first;
      e.vertices = k.value.slice(first, last + 1).map((v) => r5(v));
    }
    const next = keys[i + 1];
    if (next && k.curve !== undefined) e.curve = k.curve === 'stepped' ? 'stepped' : curveAbsDeform(k, next);
    return e;
  });
}

function lastKeyTime(node: unknown): number {
  let end = 0;
  if (Array.isArray(node)) {
    for (const item of node) {
      const time = (item as Json | null)?.time;
      if (typeof time === 'number') end = Math.max(end, time);
      else end = Math.max(end, lastKeyTime(item));
    }
  } else if (node && typeof node === 'object') {
    for (const value of Object.values(node as Json)) end = Math.max(end, lastKeyTime(value));
  }
  return end;
}

function padDuration(out: Json, duration: number) {
  const firstKeys = (group: Json | undefined): Json[] | null => {
    if (!group) return null;
    for (const target in group) {
      const entry = group[target];
      if (Array.isArray(entry) && entry.length) return entry as Json[];
      if (entry && typeof entry === 'object') {
        for (const label in entry as Json) {
          const keys = (entry as Json)[label];
          if (Array.isArray(keys) && keys.length) return keys as Json[];
        }
      }
    }
    return null;
  };
  const physicsKeys = (): Json[] | null => {
    for (const per of Object.values((out.physics ?? {}) as Json))
      for (const label in per as Json) {
        const keys = (per as Json)[label];
        if (label !== 'reset' && Array.isArray(keys) && keys.length) return keys as Json[];
      }
    return null;
  };
  const deformKeys = (): Json[] | null => {
    for (const skin of Object.values((out.attachments ?? {}) as Json))
      for (const slot of Object.values(skin as Json))
        for (const att of Object.values(slot as Json)) {
          const keys = (att as Json).deform;
          if (Array.isArray(keys) && keys.length) return keys as Json[];
        }
    return null;
  };
  const keys =
    firstKeys(out.bones as Json | undefined) ??
    firstKeys(out.slots as Json | undefined) ??
    firstKeys(out.ik as Json | undefined) ??
    firstKeys(out.transform as Json | undefined) ??
    firstKeys(out.path as Json | undefined) ??
    physicsKeys() ??
    deformKeys() ??
    (Array.isArray(out.drawOrder) && out.drawOrder.length ? (out.drawOrder as Json[]) : null);
  if (!keys) return;
  const last = { ...keys[keys.length - 1] };
  delete last.curve;
  last.time = r5(duration);
  keys.push(last);
}

interface AnimationExportContext {
  boneName: (id: Id) => string;
  slotName: (id: Id) => string;
  skinById: Map<Id, SkeletonDoc['skins'][number]>;
  constraintById: Map<Id, Constraint>;
  transformChannels: Map<Id, Set<TransformProp>>;
  materializedLinks: Map<string, { skinId: Id; slotId: Id; sourceName: string }>;
  splitColor?: boolean;
}

function exportAnimation42(doc: SkeletonDoc, a: Animation, ctx: AnimationExportContext): Json {
  const out: Json = {};
  const boneIds = new Set(doc.bones.map((b) => b.id));

  const bones: Json = {};
  for (const [boneId, tl] of Object.entries(a.bones)) {
    const name = ctx.boneName(boneId);
    if (!name) continue;
    const o: Json = {};
    const put = (label: string, keys: Timeline | undefined, fields: string[], channels: number) => {
      if (!keys?.length) return;
      o[label] = keys.map((k, i) => {
        const e: Json = {};
        withTime(e, k.time);
        for (let c = 0; c < channels; c++) e[fields[c]!] = r5(k.value[c]!);
        const cv = curveOf(k, keys[i + 1], channels);
        if (cv !== undefined) e.curve = cv;
        return e;
      });
    };
    put('rotate', tl.rotate, ['value'], 1);
    put('translate', tl.translate, ['x', 'y'], 2);
    put('translatex', tl.translatex, ['value'], 1);
    put('translatey', tl.translatey, ['value'], 1);
    put('scale', tl.scale, ['x', 'y'], 2);
    put('scalex', tl.scalex, ['value'], 1);
    put('scaley', tl.scaley, ['value'], 1);
    put('shear', tl.shear, ['x', 'y'], 2);
    put('shearx', tl.shearx, ['value'], 1);
    put('sheary', tl.sheary, ['value'], 1);
    if (Object.keys(o).length) bones[name] = o;
  }
  if (Object.keys(bones).length) out.bones = bones;

  const slots: Json = {};
  for (const [slotId, tl] of Object.entries(a.slots)) {
    const name = ctx.slotName(slotId);
    if (!name) continue;
    const o: Json = {};
    if (tl.attachment?.length) {
      o.attachment = tl.attachment.map((k) => {
        const e: Json = {};
        withTime(e, k.time);
        e.name = k.name;
        return e;
      });
    }
    const setup = doc.slots.find((s) => s.id === slotId)?.color;
    const keep = (k: Timeline[number], from: number, to: number) => !!setup && sameBytes(k.value.slice(from, to), setup.slice(from, to));
    const alphaOnly = ctx.splitColor && tl.rgba?.length && !tl.rgba2?.length && tl.rgba.every((k) => keep(k, 0, 3));
    const colorOnly = ctx.splitColor && !alphaOnly && tl.rgba?.length && !tl.rgba2?.length && tl.rgba.every((k) => keep(k, 3, 4));
    if (alphaOnly && tl.rgba) {
      const keys = tl.rgba;
      o.alpha = keys.map((k, i) => {
        const e: Json = {};
        withTime(e, k.time);
        const v = r5(Math.round(Math.max(0, Math.min(1, k.value[3]!)) * 255) / 255);
        if (v !== 0) e.value = v;
        const cv = curveOf(k, keys[i + 1], [3]);
        if (cv !== undefined) e.curve = cv;
        return e;
      });
    } else if (colorOnly && tl.rgba) {
      const keys = tl.rgba;
      o.rgb = keys.map((k, i) => {
        const e: Json = {};
        withTime(e, k.time);
        e.color = hexColor(k.value, false);
        const cv = curveOf(k, keys[i + 1], 3);
        if (cv !== undefined) e.curve = cv;
        return e;
      });
    } else if (tl.rgba?.length) {
      const keys = tl.rgba;
      o.rgba = keys.map((k, i) => {
        const e: Json = {};
        withTime(e, k.time);
        e.color = hexColor(k.value, true);
        const cv = curveOf(k, keys[i + 1], 4);
        if (cv !== undefined) e.curve = cv;
        return e;
      });
    }
    if (tl.rgba2?.length) {
      const keys = tl.rgba2;
      o.rgba2 = keys.map((k, i) => {
        const e: Json = {};
        withTime(e, k.time);
        e.light = hexColor(k.value, true);
        e.dark = hexColor(k.value.slice(4), false);
        const cv = curveOf(k, keys[i + 1], 7);
        if (cv !== undefined) e.curve = cv;
        return e;
      });
    }
    if (Object.keys(o).length) slots[name] = o;
  }
  if (Object.keys(slots).length) out.slots = slots;

  const ik: Json = {};
  for (const [cid, keys] of Object.entries(a.ik)) {
    const c = ctx.constraintById.get(cid);
    if (!c || c.type !== 'ik' || !keys.length) continue;
    ik[c.name] = keys.map((k: IkKey, i) => {
      const e: Json = {};
      withTime(e, k.time);
      setIf(e, 'mix', r5(k.value[0]!), 1);
      setIf(e, 'softness', r5(k.value[1]!), 0);
      if (!k.bendPositive) e.bendPositive = false;
      if (k.compress) e.compress = true;
      if (k.stretch) e.stretch = true;
      const cv = curveOf(k, keys[i + 1], 2);
      if (cv !== undefined) e.curve = cv;
      return e;
    });
  }
  if (Object.keys(ik).length) out.ik = ik;

  const transform: Json = {};
  for (const [cid, keys] of Object.entries(a.transform ?? {})) {
    const c = ctx.constraintById.get(cid);
    if (!c || c.type !== 'transform' || !keys.length) continue;
    const active = ctx.transformChannels.get(cid) ?? new Set<TransformProp>();
    const maskedKeys: Key[] = keys.map((k) => ({
      ...k,
      value: TRANSFORM_CHANNEL_ORDER.map((prop, idx) => (active.has(prop) ? k.value[idx]! : 0)),
    }));
    transform[c.name] = maskedKeys.map((k, i) => {
      const e: Json = {};
      withTime(e, k.time);
      for (let idx = 0; idx < TRANSFORM_CHANNEL_ORDER.length; idx++) {
        e[TRANSFORM_MIX_KEYS[TRANSFORM_CHANNEL_ORDER[idx]!]] = r5(k.value[idx]!);
      }
      const cv = curveOf(k, maskedKeys[i + 1], 6);
      if (cv !== undefined) e.curve = cv;
      return e;
    });
  }
  if (Object.keys(transform).length) out.transform = transform;

  const path: Json = {};
  for (const [cid, tl] of Object.entries(a.path ?? {})) {
    const c = ctx.constraintById.get(cid);
    if (!c || c.type !== 'path') continue;
    const o: Json = {};
    const pos = exportScalarKeys(tl.position, 'value', true);
    const spc = exportScalarKeys(tl.spacing, 'value', true);
    if (pos) o.position = pos;
    if (spc) o.spacing = spc;
    if (tl.mix?.length) {
      const keys = tl.mix;
      o.mix = keys.map((k, i) => {
        const e: Json = {};
        withTime(e, k.time);
        e.mixRotate = r5(k.value[0]!);
        e.mixX = r5(k.value[1]!);
        e.mixY = r5(k.value[2]!);
        const cv = curveOf(k, keys[i + 1], 3);
        if (cv !== undefined) e.curve = cv;
        return e;
      });
    }
    if (Object.keys(o).length) path[c.name] = o;
  }
  if (Object.keys(path).length) out.path = path;

  const physics: Json = {};
  for (const [cid, tl] of Object.entries(a.physics ?? {})) {
    const c = ctx.constraintById.get(cid);
    if (cid !== GLOBAL_PHYSICS && (!c || c.type !== 'physics')) continue;
    const o: Json = {};
    for (const p of PHYSICS_PARAMS) {
      const serialized = exportScalarKeys(tl[p], 'value', true);
      if (serialized) o[p] = serialized;
    }
    if (tl.reset?.length) {
      o.reset = tl.reset.map((k) => {
        const e: Json = {};
        withTime(e, k.time);
        return e;
      });
    }
    if (Object.keys(o).length) physics[cid === GLOBAL_PHYSICS ? '' : c!.name] = o;
  }
  if (Object.keys(physics).length) out.physics = physics;

  const attachments: Json = {};
  for (const [skinId, perSkinDeform] of Object.entries(a.deform)) {
    const skin = ctx.skinById.get(skinId);
    if (!skin) continue;
    const perSkin: Json = {};
    for (const [slotId, perSlotDeform] of Object.entries(perSkinDeform)) {
      const sn = ctx.slotName(slotId);
      if (!sn) continue;
      const perSlot: Json = {};
      for (const [attName, keys] of Object.entries(perSlotDeform)) {
        if (!keys.length) continue;
        const mesh = skin.attachments[slotId]?.[attName];
        if (!mesh || (mesh.type !== 'mesh' && mesh.type !== 'path')) continue;
        const wasMaterialized = ctx.materializedLinks.has(attachmentId(skinId, slotId, attName));
        if (!wasMaterialized && mesh.type === 'mesh' && mesh.link?.deform && linkSource(doc, slotId, mesh)) continue;
        const expected = deformLength(mesh, (id) => boneIds.has(id));
        if (keys.some((k) => k.value.length !== expected)) continue;
        perSlot[attName] = { deform: encodeDeformKeys(keys) };
      }
      if (Object.keys(perSlot).length) perSkin[sn] = perSlot;
    }
    if (Object.keys(perSkin).length) attachments[skin.name] = perSkin;
  }

  for (const [attId, srcRef] of ctx.materializedLinks) {
    const [skinId, slotId, attName] = attId.split('\u0000');
    if (!skinId || !slotId || !attName) continue;
    const skin = ctx.skinById.get(skinId);
    const sn = ctx.slotName(slotId);
    const att = skin?.attachments[slotId]?.[attName];
    if (!skin || !sn || !att || att.type !== 'mesh') continue;
    const existing = ((attachments[skin.name] as Json | undefined)?.[sn] as Json | undefined)?.[attName];
    if (existing) continue;
    const srcKeys = a.deform[srcRef.skinId]?.[srcRef.slotId]?.[srcRef.sourceName];
    if (!srcKeys?.length) continue;
    const expected = deformLength(att, (id) => boneIds.has(id));
    if (srcKeys.some((k) => k.value.length !== expected)) continue;
    const perSkin = (attachments[skin.name] ??= {}) as Json;
    const perSlot = (perSkin[sn] ??= {}) as Json;
    perSlot[attName] = { deform: encodeDeformKeys(srcKeys) };
  }

  for (const [skinId, perSkinSeq] of Object.entries(a.sequence ?? {})) {
    const skin = ctx.skinById.get(skinId);
    if (!skin) continue;
    for (const [slotId, perSlotSeq] of Object.entries(perSkinSeq)) {
      const sn = ctx.slotName(slotId);
      if (!sn) continue;
      for (const [attName, keys] of Object.entries(perSlotSeq)) {
        const att = skin.attachments[slotId]?.[attName];
        if (!keys.length || !att || (att.type !== 'region' && att.type !== 'mesh') || !att.sequence) continue;
        const perSkin = (attachments[skin.name] ??= {}) as Json;
        const perSlot = (perSkin[sn] ??= {}) as Json;
        const target = (perSlot[attName] ??= {}) as Json;
        target.sequence = keys.map((k) => {
          const e: Json = {};
          withTime(e, k.time);
          if (k.mode !== 'hold') e.mode = k.mode;
          if (k.index !== 0) e.index = k.index;
          e.delay = r5(k.delay);
          return e;
        });
      }
    }
  }
  if (Object.keys(attachments).length) out.attachments = attachments;

  if (a.drawOrder.length) {
    const setupIndex = new Map(doc.slots.map((s, i) => [s.id, i] as const));
    const setupOrder = doc.slots.map((s) => s.id);
    out.drawOrder = a.drawOrder.map((k) => {
      const e: Json = {};
      withTime(e, k.time);
      const offsets = drawOrderOffsets42(
        setupOrder,
        k.order.filter((id) => setupIndex.has(id)),
      );
      if (offsets.length) e.offsets = offsets.map((o) => ({ slot: ctx.slotName(o.id), offset: o.offset }));
      return e;
    });
  }

  if (a.events.length) {
    const evById = new Map(doc.events.map((e) => [e.id, e] as const));
    out.events = a.events
      .filter((k) => evById.has(k.event))
      .map((k) => {
        const def = evById.get(k.event)!;
        const e: Json = {};
        withTime(e, k.time);
        e.name = def.name;
        if (k.int !== undefined) e.int = k.int;
        if (k.float !== undefined) e.float = k.float;
        if (k.string !== undefined) e.string = k.string;
        if (def.audio) {
          e.volume = r5(k.volume ?? def.volume ?? 1);
          e.balance = r5(k.balance ?? def.balance ?? 0);
        }
        return e;
      });
  }

  if (a.duration > lastKeyTime(out) + 1e-6) padDuration(out, a.duration);
  return out;
}

/**
 * Exports a Spine 4.3-based Bone-2D Project into Spine 4.2 SkeletonJson format.
 * Throws if `strict !== false` and any compatibility errors exist.
 */
export function exportSpine42Json(project: Project, options: Spine42ExportOptions = {}): Json {
  const strict = options.strict ?? true;
  if (strict) {
    const errors = validateSpine42Compatibility(project).filter((issue) => issue.severity === 'error');
    if (errors.length > 0) {
      const detail = errors.map((e) => `[${e.code}] ${e.path}: ${e.message}`).join('\n');
      throw new Error(`Spine 4.2 compatibility validation failed:\n${detail}`);
    }
  }

  const arranged = options.editorSkins ? withBaseSkin(project.skeleton) : { doc: project.skeleton, skin: null };
  const data = compileSkeleton(arranged.doc);
  const doc = bonesInOrder(arranged.doc, data.boneIndex);
  const renamed = options.editorSkins ? editorNames(doc) : new Map<string, string>();
  const boneById = new Map(doc.bones.map((b) => [b.id, b] as const));
  const slotById = new Map(doc.slots.map((s) => [s.id, s] as const));
  const skinById = new Map(doc.skins.map((s) => [s.id, s] as const));
  const constraintById = new Map(doc.constraints.map((c) => [c.id, c] as const));
  const boneName = (id: Id) => boneById.get(id)?.name ?? '';
  const slotName = (id: Id) => slotById.get(id)?.name ?? '';
  const nonessential = options.nonessential !== false;

  const setup = createSkeleton(data, arranged.skin?.id);
  setup.setToSetupPose();
  setup.updateWorldTransform();
  const bounds = setup.getBounds() ?? [0, 0, 0, 0];

  const skeleton: Json = {
    hash: '',
    spine: SPINE_42_VERSION,
    x: r5(bounds[0]),
    y: r5(bounds[1]),
    width: r5(bounds[2]),
    height: r5(bounds[3]),
    referenceScale: doc.referenceScale ?? 100,
  };
  if (nonessential) {
    skeleton.fps = doc.fps;
    skeleton.images = options.imagesPath ?? './images/';
  }

  const bones: Json[] = data.bones.map((bd) => {
    const b = boneById.get(bd.id)!;
    const o: Json = { name: b.name };
    if (b.parent) o.parent = boneName(b.parent);
    setIf(o, 'length', r5(b.length), 0);
    setIf(o, 'x', r5(b.x), 0);
    setIf(o, 'y', r5(b.y), 0);
    setIf(o, 'rotation', r5(b.rotation), 0);
    setIf(o, 'scaleX', r5(b.scaleX), 1);
    setIf(o, 'scaleY', r5(b.scaleY), 1);
    setIf(o, 'shearX', r5(b.shearX), 0);
    setIf(o, 'shearY', r5(b.shearY), 0);
    setIf(o, 'inherit', b.inherit, 'normal');
    if (bd.skinRequired) o.skin = true;
    if (nonessential) {
      const col = hexColor(b.color, true);
      if (col !== '989898ff') o.color = col;
    }
    return o;
  });

  const slots: Json[] = doc.slots.map((s) => {
    const o: Json = { name: s.name, bone: boneName(s.bone) };
    const col = hexColor(s.color, true);
    if (col !== 'ffffffff') o.color = col;
    if (s.dark) o.dark = hexColor(s.dark, false);
    if (s.attachment) o.attachment = s.attachment;
    if (s.blend !== 'normal') o.blend = s.blend;
    return o;
  });

  const { ik, transform, path, physics, transformChannels } = buildConstraints42(doc, boneName, slotName);
  const materializedLinks = new Map<string, { skinId: Id; slotId: Id; sourceName: string }>();

  const skins: Json[] = doc.skins.map((s) => {
    const o: Json = { name: s.name };
    if (s.bones.length) o.bones = s.bones.map(boneName);
    const listed = s.constraints.map((id) => constraintById.get(id));
    for (const type of ['ik', 'transform', 'path', 'physics'] as const) {
      const names = listed.filter((c) => c && c.type === type).map((c) => c!.name);
      if (names.length) o[type] = names;
    }
    const compiledSkin = data.skinById.get(s.id);
    const attachments: Json = {};
    for (const [slotId, byKey] of Object.entries(s.attachments)) {
      const sn = slotName(slotId);
      if (!sn) continue;
      const perSlot: Json = {};
      for (const [key, att] of Object.entries(byKey)) {
        const compiled = compiledSkin?.attachments[data.slotIndex.get(slotId) ?? -1]?.get(key);
        const source = att.type === 'mesh' && att.link ? linkSource(doc, slotId, att) : null;
        let exportAtt: Attachment = att;
        let linked: Link42Json | null = null;
        if (source && att.type === 'mesh' && att.link) {
          if (source.slotId !== slotId) {
            // Reachable only when strict=false: materialize cross-slot linked mesh as standalone mesh.
            if (att.uvs.length === 0) {
              const copy: MeshAttachment = {
                ...att,
                uvs: [...source.mesh.uvs],
                triangles: [...source.mesh.triangles],
                hull: source.mesh.hull,
                edges: [...source.mesh.edges],
                vertices: [...source.mesh.vertices],
                weights: source.mesh.weights ? source.mesh.weights.map((list) => list.map((inf) => [...inf])) : null,
                width: att.width || source.mesh.width,
                height: att.height || source.mesh.height,
              };
              exportAtt = copy;
            }
            if (att.link.deform) {
              materializedLinks.set(attachmentId(s.id, slotId, key), {
                skinId: source.skin.id,
                slotId: source.slotId,
                sourceName: att.link.source,
              });
            }
          } else {
            linked = {
              parent: att.link.source,
              skin: source.skin !== doc.skins[0] ? source.skin.name : '',
              deform: att.link.deform,
            };
          }
        }
        const name = renamed.get(attachmentId(s.id, slotId, key));
        perSlot[key] = exportAttachment42(
          name ? { ...exportAtt, name } : exportAtt,
          key,
          data.boneIndex,
          slotName,
          compiled?.kind === 'path' ? compiled.lengths : [],
          linked,
          options.imagePaths,
          nonessential,
        );
      }
      attachments[sn] = perSlot;
    }
    o.attachments = attachments;
    return o;
  });

  const events: Json = {};
  for (const e of doc.events) {
    const o: Json = {};
    setIf(o, 'int', e.int, 0);
    setIf(o, 'float', r5(e.float), 0);
    if (e.string) o.string = e.string;
    if (e.audio) {
      o.audio = e.audio;
      setIf(o, 'volume', r5(e.volume ?? 1), 1);
      setIf(o, 'balance', r5(e.balance ?? 0), 0);
    }
    events[e.name] = o;
  }

  const animations: Json = {};
  for (const a of doc.animations) {
    animations[a.name] = exportAnimation42(doc, a, {
      boneName,
      slotName,
      skinById,
      constraintById,
      transformChannels,
      materializedLinks,
      splitColor: options.splitColor,
    });
  }

  const out: Json = { skeleton, bones };
  if (slots.length) out.slots = slots;
  if (ik.length) out.ik = ik;
  if (transform.length) out.transform = transform;
  if (path.length) out.path = path;
  if (physics.length) out.physics = physics;
  if (skins.length) out.skins = skins;
  if (doc.events.length) out.events = events;
  if (doc.animations.length) out.animations = animations;
  skeleton.hash = fnv(JSON.stringify(out));
  return out;
}
