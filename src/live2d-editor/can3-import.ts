import { readdir } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { sanitizeCubismId } from "../../packages/live2d-editor/src/core/cubismId";
import type {
  Clip,
  ClipEvent,
  Curve,
  CurveSegment,
  CurveTarget,
  TargetCurve,
} from "../../packages/live2d-editor/src/core/modelExtras";
import { parseCan3, sceneToMotion3Json } from "../library/can3";

interface Motion3CurveJson {
  Target?: string;
  Id?: string;
  FadeInTime?: number;
  FadeOutTime?: number;
  Segments?: number[];
}

interface Motion3DocJson {
  Meta?: {
    Duration?: number;
    Fps?: number;
    Loop?: boolean;
    FadeInTime?: number;
    FadeOutTime?: number;
  };
  Curves?: Motion3CurveJson[];
  UserData?: Array<{ Time?: number; Value?: string }>;
}

export interface Can3ImportOptions {
  validParamIds?: Set<string>;
  validPartIds?: Set<string>;
  group?: string;
  idPrefix?: string;
}

/** 生成满足 ADR-0009 Cubism ID 规范的唯一 clip ID（中文显示名仍完整保留在 clip.name）。 */
function allocateUniqueClipId(rawName: string, usedIds: Set<string>, prefix = ""): string {
  const candidate = prefix ? `${prefix}_${rawName}` : rawName;
  const base = sanitizeCubismId(candidate, "Clip");
  let id = base;
  let suffix = 2;
  while (usedIds.has(id)) {
    const tail = `_${suffix++}`;
    id = `${base.slice(0, 64 - tail.length)}${tail}`;
  }
  usedIds.add(id);
  return id;
}

/** 按 motion3 扁平 Segments 规则（0=linear, 1=bezier, 2=stepped, 3=inverseStepped）解码曲线段。 */
function decodeMotion3Segments(raw: number[] | undefined): {
  startTime: number;
  startValue: number;
  segments: CurveSegment[];
} | null {
  if (!Array.isArray(raw) || raw.length < 2) return null;
  const startTime = Number(raw[0]);
  const startValue = Number(raw[1]);
  if (!Number.isFinite(startTime) || !Number.isFinite(startValue)) return null;

  const segments: CurveSegment[] = [];
  let i = 2;
  while (i < raw.length) {
    const kind = raw[i];
    if (kind === 1 && i + 6 < raw.length) {
      const c1Time = Number(raw[i + 1]);
      const c1Value = Number(raw[i + 2]);
      const c2Time = Number(raw[i + 3]);
      const c2Value = Number(raw[i + 4]);
      const time = Number(raw[i + 5]);
      const value = Number(raw[i + 6]);
      if (
        Number.isFinite(c1Time) &&
        Number.isFinite(c1Value) &&
        Number.isFinite(c2Time) &&
        Number.isFinite(c2Value) &&
        Number.isFinite(time) &&
        Number.isFinite(value)
      ) {
        segments.push({ kind: "bezier", c1Time, c1Value, c2Time, c2Value, time, value });
      }
      i += 7;
      continue;
    }
    if ((kind === 0 || kind === 2 || kind === 3) && i + 2 < raw.length) {
      const time = Number(raw[i + 1]);
      const value = Number(raw[i + 2]);
      if (Number.isFinite(time) && Number.isFinite(value)) {
        const mapped = kind === 0 ? "linear" : kind === 2 ? "stepped" : "inverseStepped";
        segments.push({ kind: mapped, time, value });
      }
      i += 3;
      continue;
    }
    break;
  }

  return { startTime, startValue, segments };
}

function resolveCurveTarget(rawTarget: string, id: string): CurveTarget | null {
  if (rawTarget === "PartOpacity") {
    return id ? { kind: "partOpacity", part: id } : null;
  }
  if (rawTarget === "Model") {
    if (id === "Opacity") return { kind: "modelOpacity" };
    if (id === "EyeBlink") return { kind: "eyeBlink" };
    if (id === "LipSync") return { kind: "lipSync" };
  }
  return null;
}

/**
 * 复用 src/library/can3.ts 解析并裁剪后的 motion3 输出，转换为编辑器与 RigIR 通用的 Clip[]。
 * 统一走 restrictedBeziers=false，交由 motion.ts 的 Cardano 求解器精确还原非等分 Bezier 句柄。
 */
export function can3BytesToLive2dClips(bytes: Uint8Array, opts: Can3ImportOptions = {}): Clip[] {
  const doc = parseCan3(bytes);
  const usedIds = new Set<string>();
  const clips: Clip[] = [];
  const filter =
    opts.validParamIds?.size || opts.validPartIds?.size
      ? {
          ...(opts.validParamIds?.size ? { params: opts.validParamIds } : {}),
          ...(opts.validPartIds?.size ? { parts: opts.validPartIds } : {}),
        }
      : undefined;

  for (let idx = 0; idx < doc.scenes.length; idx++) {
    const scene = doc.scenes[idx]!;
    const motionJsonText = sceneToMotion3Json(scene, filter);
    if (!motionJsonText) continue;

    const motion = JSON.parse(motionJsonText) as Motion3DocJson;
    const curves: Curve[] = [];
    const targetCurves: TargetCurve[] = [];

    for (const rawCurve of motion.Curves ?? []) {
      const targetType = rawCurve.Target ?? "";
      const targetId = rawCurve.Id ?? "";
      const decoded = decodeMotion3Segments(rawCurve.Segments);
      if (!decoded) continue;

      const fadeIn = Number.isFinite(rawCurve.FadeInTime) ? rawCurve.FadeInTime! : null;
      const fadeOut = Number.isFinite(rawCurve.FadeOutTime) ? rawCurve.FadeOutTime! : null;

      if (targetType === "Parameter") {
        if (!targetId) continue;
        curves.push({
          parameter: targetId,
          startTime: decoded.startTime,
          startValue: decoded.startValue,
          segments: decoded.segments,
          fadeIn,
          fadeOut,
        });
        continue;
      }

      const curveTarget = resolveCurveTarget(targetType, targetId);
      if (!curveTarget) continue;
      targetCurves.push({
        target: curveTarget,
        startTime: decoded.startTime,
        startValue: decoded.startValue,
        segments: decoded.segments,
        fadeIn,
        fadeOut,
      });
    }

    if (curves.length === 0 && targetCurves.length === 0) continue;

    const events: ClipEvent[] = (motion.UserData ?? [])
      .filter((u) => Number.isFinite(u.Time) && typeof u.Value === "string")
      .map((u) => ({ time: Number(u.Time), value: String(u.Value) }));

    const clipId = allocateUniqueClipId(scene.name || `motion_${idx + 1}`, usedIds, opts.idPrefix ?? "");

    const fps = Number.isFinite(motion.Meta?.Fps) && motion.Meta!.Fps! > 0 ? motion.Meta!.Fps! : scene.fps || 30;
    const duration =
      Number.isFinite(motion.Meta?.Duration) && motion.Meta!.Duration! > 0
        ? motion.Meta!.Duration!
        : Math.max(0.01, scene.frames / fps);

    clips.push({
      id: clipId,
      name: scene.name || `Motion ${idx + 1}`,
      group: opts.group ?? "",
      file: `${clipId}.motion3.json`,
      duration,
      fps,
      loop: Boolean(motion.Meta?.Loop ?? scene.loop),
      fadeIn: Number.isFinite(motion.Meta?.FadeInTime) ? motion.Meta!.FadeInTime! : null,
      fadeOut: Number.isFinite(motion.Meta?.FadeOutTime) ? motion.Meta!.FadeOutTime! : null,
      curves,
      events,
      targetCurves,
      restrictedBeziers: false,
    });
  }

  return clips;
}

/** 扫描 cmo3 同目录关联的动作 .can3 文件（跳过 expressions 单帧表情），返回合并后的 Clip[]。 */
export async function loadSiblingCan3Clips(
  cmo3Path: string,
  opts: Omit<Can3ImportOptions, "idPrefix"> = {},
): Promise<Clip[]> {
  const dir = dirname(cmo3Path);
  const cmo3Base = basename(cmo3Path).toLowerCase();
  const cmo3Stem = basename(cmo3Path, extname(cmo3Path)).toLowerCase();

  const entries = await readdir(dir, { withFileTypes: true });
  const candidates = entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((name) => name.toLowerCase().endsWith(".can3") && !name.toLowerCase().includes("expression"))
    .sort((a, b) => a.localeCompare(b));

  const allClips: Clip[] = [];
  const usedIds = new Set<string>();
  for (const filename of candidates) {
    const filePath = join(dir, filename);
    const bytes = new Uint8Array(await Bun.file(filePath).arrayBuffer());
    const doc = parseCan3(bytes);
    const linkedBase = doc.linkedModel ? basename(doc.linkedModel).toLowerCase() : "";
    const fileStem = basename(filename, extname(filename)).toLowerCase();
    const matchesModel = linkedBase === cmo3Base || (!linkedBase && fileStem === cmo3Stem);
    if (!matchesModel) continue;

    const clips = can3BytesToLive2dClips(bytes, opts);
    for (const clip of clips) {
      const id = allocateUniqueClipId(clip.id, usedIds);
      allClips.push(id === clip.id ? clip : { ...clip, id, file: `${id}.motion3.json` });
    }
  }

  return allClips;
}
