import { basename } from "node:path";
import { inflateRawSync } from "node:zlib";
import { LibraryError } from "./inspect";

export type Can3CurveType = "LINEAR" | "SMOOTH" | "BEZIER" | "STEP" | "INVERSE_STEP";
export type Can3Target = "Parameter" | "PartOpacity" | "Model";

export interface Can3Point {
  frame: number;
  value: number;
  prevPosF: number;
  prevValue: number;
  nextPosF: number;
  nextValue: number;
}

export interface Can3Curve {
  target: Can3Target;
  id: string;
  fadeIn?: number;
  fadeOut?: number;
  points: Can3Point[];
  curveTypes: Can3CurveType[];
}

export interface Can3UserData {
  time: number;
  value: string;
}

export interface Can3Scene {
  name: string;
  fps: number;
  startFrame?: number;
  frames: number;
  loop: boolean;
  bezierRestricted?: boolean;
  fadeIn?: number;
  fadeOut?: number;
  curves: Can3Curve[];
  userData: Can3UserData[];
}

export interface Can3Document {
  linkedModel?: string;
  scenes: Can3Scene[];
}

export interface MotionFilter {
  params?: Set<string>;
  parts?: Set<string>;
}

interface XmlNode {
  tag: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

const ZIP_LOCAL_SIG = 0x04034b50;
const ZIP_DESC_SIG = 0x08074b50;
const MAX_XML_BYTES = 128 * 1024 ** 2;
const EXP_RE = /(?<![A-Za-z0-9_])-?(?:\d+\.\d*|\d*\.\d+|\d+)[eE][+-]?\d+/g;

/** CAFF 二进制读取器：头部与文件表固定采用大端序，按字段位宽施加 XOR 混淆掩码。 */
class CaffReader {
  private pos = 0;

  constructor(private readonly buf: Uint8Array) {}

  skip(count: number) {
    this.ensure(count);
    this.pos += count;
  }

  seek(offset: number) {
    if (offset < 0 || offset > this.buf.length) throw new LibraryError("CAFF 偏移越界", 422);
    this.pos = offset;
  }

  u8(key = 0): number {
    this.ensure(1);
    const raw = this.buf[this.pos++]!;
    return (raw ^ (key & 0xff)) & 0xff;
  }

  i32(key = 0): number {
    this.ensure(4);
    const p = this.pos;
    const b0 = this.buf[p]!;
    const b1 = this.buf[p + 1]!;
    const b2 = this.buf[p + 2]!;
    const b3 = this.buf[p + 3]!;
    this.pos += 4;
    const val = (b0 << 24) | (b1 << 16) | (b2 << 8) | b3;
    return (val ^ key) | 0;
  }

  low32OfI64(key = 0): number {
    this.skip(4);
    return this.i32(key) >>> 0;
  }

  varint(key = 0): number {
    const b0 = this.u8(key);
    if ((b0 & 0x80) === 0) return b0;
    const b1 = this.u8(key);
    if ((b1 & 0x80) === 0) return ((b0 & 0x7f) << 7) | (b1 & 0x7f);
    const b2 = this.u8(key);
    if ((b2 & 0x80) === 0) return ((b0 & 0x7f) << 14) | ((b1 & 0x7f) << 7) | b2;
    const b3 = this.u8(key);
    if ((b3 & 0x80) === 0) return ((b0 & 0x7f) << 21) | ((b1 & 0x7f) << 14) | ((b2 & 0x7f) << 7) | b3;
    throw new LibraryError("CAFF varint 长度异常", 422);
  }

  bytes(len: number, key = 0): Buffer {
    this.ensure(len);
    const out = Buffer.allocUnsafe(len);
    const mask = key & 0xff;
    for (let i = 0; i < len; i++) {
      const raw = this.buf[this.pos + i]!;
      out[i] = mask ? raw ^ mask : raw;
    }
    this.pos += len;
    return out;
  }

  str(key = 0): string {
    const len = this.varint(key);
    const raw = this.bytes(len, key);
    return raw.toString("utf8");
  }

  private ensure(count: number) {
    if (count < 0 || this.pos + count > this.buf.length) {
      throw new LibraryError("CAN3/CAFF 文件截断或格式损坏", 422);
    }
  }
}

/** 直接从 CAN3 的 CAFF 容器解压 main_xml，不加载内部工程贴图以保持扫描性能。 */
export function readCaffMainXml(bytes: Uint8Array): string {
  const reader = new CaffReader(bytes);
  const magic = reader.bytes(4, 0).toString("ascii");
  if (magic !== "CAFF") throw new LibraryError("不是有效的 CAN3/CAFF 文件", 422);
  reader.skip(3);
  reader.skip(4);
  reader.skip(3);
  const key = reader.i32(0);
  reader.skip(8);
  reader.skip(28);
  const count = reader.i32(key);
  if (count < 0 || count > 10_000) throw new LibraryError("CAN3 文件表数量异常", 422);
  for (let i = 0; i < count; i++) {
    const path = reader.str(key);
    const tag = reader.str(key);
    const offset = reader.low32OfI64(key);
    const size = reader.i32(key);
    const obf = reader.u8(key) !== 0;
    const comp = reader.u8(key);
    reader.skip(8);
    if (tag !== "main_xml" && path !== "main.xml" && path !== "main_xml") continue;
    reader.seek(offset);
    const mask = obf ? key : 0;
    const stored = reader.bytes(size, mask);
    if (comp === 0) return stored.toString("utf8");
    if (stored.length < 30 || stored.readUInt32LE(0) !== ZIP_LOCAL_SIG) {
      throw new LibraryError("CAN3 main_xml 压缩头无效", 422);
    }
    const nameLen = stored.readUInt16LE(26);
    const extraLen = stored.readUInt16LE(28);
    const start = 30 + nameLen + extraLen;
    if (start > stored.length) throw new LibraryError("CAN3 zip 本地头截断", 422);
    const hasDesc = stored.length >= start + 16 && stored.readUInt32LE(stored.length - 16) === ZIP_DESC_SIG;
    const end = hasDesc ? stored.length - 16 : stored.length;
    const compSlice = stored.subarray(start, end);
    const raw = inflateRawSync(compSlice, { maxOutputLength: MAX_XML_BYTES });
    return raw.toString("utf8");
  }
  throw new LibraryError("CAN3 缺少 main_xml 数据", 422);
}

function unescapeXml(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (_m, code: string) => {
    if (code === "amp") return "&";
    if (code === "lt") return "<";
    if (code === "gt") return ">";
    if (code === "quot") return "\"";
    if (code === "apos") return "'";
    if (code.startsWith("#x")) return String.fromCodePoint(parseInt(code.slice(2), 16));
    if (code.startsWith("#")) return String.fromCodePoint(parseInt(code.slice(1), 10));
    return _m;
  });
}

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([^\s=/>]+)\s*=\s*"([^"]*)"/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(raw)) !== null) {
    attrs[match[1]!] = unescapeXml(match[2]!);
  }
  return attrs;
}

/** 轻量状态机解析 Cubism XML，构建节点树以便后续按 <shared> ID 精确解引用。 */
function parseXmlTree(xml: string): XmlNode {
  const root: XmlNode = { tag: "__doc__", attrs: {}, children: [], text: "" };
  const stack: XmlNode[] = [root];
  let i = 0;
  const len = xml.length;
  while (i < len) {
    const lt = xml.indexOf("<", i);
    if (lt < 0) break;
    if (lt > i) {
      const top = stack[stack.length - 1]!;
      const chunk = xml.slice(i, lt).trim();
      if (chunk) top.text += top.text ? ` ${unescapeXml(chunk)}` : unescapeXml(chunk);
    }
    if (xml.startsWith("<?", lt)) {
      const end = xml.indexOf("?>", lt + 2);
      i = end < 0 ? len : end + 2;
      continue;
    }
    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      i = end < 0 ? len : end + 3;
      continue;
    }
    const gt = xml.indexOf(">", lt + 1);
    if (gt < 0) break;
    const raw = xml.slice(lt + 1, gt).trim();
    i = gt + 1;
    if (!raw) continue;
    if (raw.startsWith("/")) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const selfClose = raw.endsWith("/");
    const body = selfClose ? raw.slice(0, -1).trimEnd() : raw;
    let split = -1;
    for (let k = 0; k < body.length; k++) {
      const ch = body[k]!;
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        split = k;
        break;
      }
    }
    const tag = split < 0 ? body : body.slice(0, split);
    const attrStr = split < 0 ? "" : body.slice(split + 1);
    const node: XmlNode = { tag, attrs: attrStr ? parseAttrs(attrStr) : {}, children: [], text: "" };
    stack[stack.length - 1]!.children.push(node);
    if (!selfClose) stack.push(node);
  }
  return root.children[0] ?? root;
}

class Can3XmlDoc {
  private readonly sharedById = new Map<string, XmlNode>();

  constructor(private readonly root: XmlNode) {
    const shared = root.children.find((c) => c.tag === "shared");
    if (shared) {
      for (const node of shared.children) {
        const id = node.attrs["xs.id"] ?? node.attrs["id"];
        if (id) this.sharedById.set(id, node);
      }
    }
  }

  deref(node: XmlNode | undefined): XmlNode | undefined {
    if (!node) return undefined;
    const ref = node.attrs["xs.ref"] ?? node.attrs["ref"];
    return ref ? this.sharedById.get(ref) ?? node : node;
  }

  /** 按 Cubism 属性名 xs.n / n 查找直接子节点，并穿透 super 继承包装。 */
  field(node: XmlNode | undefined, name: string): XmlNode | undefined {
    if (!node) return undefined;
    for (const child of node.children) {
      const fn = child.attrs["xs.n"] ?? child.attrs["n"];
      if (fn === name) return this.deref(child);
    }
    for (const child of node.children) {
      const fn = child.attrs["xs.n"] ?? child.attrs["n"];
      if (fn === "super") {
        const nested = this.field(child, name);
        if (nested) return nested;
      }
    }
    return undefined;
  }

  findAllByTag(tag: string, node: XmlNode = this.root, out: XmlNode[] = []): XmlNode[] {
    if (node.tag === tag) out.push(node);
    for (const child of node.children) this.findAllByTag(tag, child, out);
    return out;
  }

  linkedModel(): string | undefined {
    const nodes = this.findAllByTag("CResource_Linked_Model");
    for (const raw of nodes) {
      const node = this.deref(raw);
      const nameText = this.field(node, "name")?.text.trim();
      if (nameText && nameText.toLowerCase().endsWith(".cmo3")) return basename(nameText.replace(/\\/g, "/"));
      const srcText = this.field(node, "srcFile")?.text.trim();
      if (srcText) {
        const base = basename(srcText.replace(/\\/g, "/"));
        if (base.toLowerCase().endsWith(".cmo3")) return base;
      }
    }
    return undefined;
  }

  scenes(): Can3Scene[] {
    const main = this.root.children.find((c) => c.tag === "main");
    const animRaw = main?.children.find((c) => c.tag === "CAnimation") ?? this.findAllByTag("CAnimation")[0];
    const anim = this.deref(animRaw);
    const list = this.field(anim, "_scenes");
    const sceneNodes = list ? list.children.map((c) => this.deref(c)).filter((c): c is XmlNode => Boolean(c)) : [];
    const fallbackNodes = sceneNodes.length ? sceneNodes : this.findAllByTag("CSceneSource").map((c) => this.deref(c)).filter((c): c is XmlNode => Boolean(c));
    const unique = [...new Set(fallbackNodes)];
    return unique.map((scene, idx) => this.parseScene(scene, idx));
  }

  private parseScene(scene: XmlNode, idx: number): Can3Scene {
    const sceneName = this.field(scene, "sceneName")?.text.trim() || `Motion_${idx + 1}`;
    const info = this.field(scene, "movieInfo");
    const rawFps = Number(this.field(info, "fps")?.text);
    const fps = Number.isFinite(rawFps) && rawFps > 0 ? rawFps : 30;
    const rawFrames = Number(this.field(info, "duration")?.text);
    const totalFrames = Number.isFinite(rawFrames) && rawFrames > 0 ? Math.round(rawFrames) : 1;
    const rawStart = Number(this.field(info, "workspaceStart")?.text);
    const rawEnd = Number(this.field(info, "workspaceEnd")?.text);
    const hasWorkspace = Number.isFinite(rawStart) && Number.isFinite(rawEnd) && rawEnd > rawStart;
    const startFrame = hasWorkspace ? rawStart : 0;
    const endFrame = hasWorkspace ? rawEnd : totalFrames;
    const frames = Math.max(1, Math.round(endFrame - startFrame));
    const bezierText = this.field(info, "isBezierRestricted")?.text.trim();
    const bezierRestricted = bezierText ? bezierText === "true" : true;
    const loop = this.field(info, "isLoopMotion")?.text.trim() === "true";
    const fadeInMs = Number(this.field(info, "fadeInMSec")?.text);
    const fadeOutMs = Number(this.field(info, "fadeOutMSec")?.text);

    const trackSet = this.field(scene, "trackSourceSet");
    const sources = this.field(trackSet, "_sources")?.children ?? [];
    const modelTracks = sources.map((c) => this.deref(c)).filter((c): c is XmlNode => c?.tag === "CMvTrack_Live2DModel_Source");
    const curves: Can3Curve[] = [];
    const userData: Can3UserData[] = [];

    for (const track of modelTracks) {
      if (this.field(track, "mute")?.text.trim() === "true") continue;
      this.readUserData(track, fps, startFrame, endFrame, userData);
      const visual = this.field(track, "visualEffect");
      const opacityAttr = this.field(visual, "attrOpacity");
      if (opacityAttr) this.pushAttr(curves, opacityAttr, "Model", "Opacity");
      const paramEffect = this.field(track, "keyParamEffect");
      const paramList = this.field(paramEffect, "attrList")?.children ?? [];
      for (const item of paramList) {
        const attr = this.deref(item);
        if (!attr) continue;
        const id = this.resolveParamId(attr);
        if (id) this.pushAttr(curves, attr, "Parameter", id);
      }
      const partEffect = this.field(track, "partsVisibleEffect");
      const partList = this.field(partEffect, "attrList")?.children ?? [];
      for (const item of partList) {
        const attr = this.deref(item);
        if (!attr) continue;
        const id = this.resolvePartId(attr);
        if (id) this.pushAttr(curves, attr, "PartOpacity", id);
      }
    }

    const out: Can3Scene = {
      name: sceneName,
      fps,
      ...(startFrame !== 0 ? { startFrame } : {}),
      frames,
      loop,
      bezierRestricted,
      curves,
      userData,
    };
    if (Number.isFinite(fadeInMs) && fadeInMs >= 0) out.fadeIn = roundNum(fadeInMs / 1000);
    if (Number.isFinite(fadeOutMs) && fadeOutMs >= 0) out.fadeOut = roundNum(fadeOutMs / 1000);
    return out;
  }

  private readUserData(track: XmlNode, fps: number, startFrame: number, endFrame: number, out: Can3UserData[]) {
    const map = this.field(track, "userData");
    if (!map) return;
    for (const entry of map.children) {
      if (entry.tag !== "entry") continue;
      const frame = Number(this.field(entry, "key")?.text);
      const val = this.field(entry, "value")?.text ?? "";
      if (Number.isFinite(frame) && val && frame >= startFrame - 1e-6 && frame <= endFrame + 1e-6) {
        out.push({ time: roundNum(Math.max(0, frame - startFrame) / fps), value: val });
      }
    }
    out.sort((a, b) => a.time - b.time);
  }

  private optionMap(attr: XmlNode): Map<string, string> {
    const result = new Map<string, string>();
    const map = this.field(attr, "optionParam");
    if (!map) return result;
    for (const child of map.children) {
      const key = child.attrs["xs.n"] ?? child.attrs["n"];
      if (key) result.set(key, child.text.trim());
    }
    return result;
  }

  /** 优先读取 CAttrId.idstr 去掉 live2dParam_，避免旧版 KEY_PARAM_ID 中的兼容名称导致与模型脱钩。 */
  private resolveParamId(attr: XmlNode): string | undefined {
    const idNode = this.field(attr, "id");
    const idstr = idNode?.attrs["idstr"]?.trim();
    if (idstr && idstr.startsWith("live2dParam_")) return idstr.slice("live2dParam_".length);
    const opts = this.optionMap(attr);
    const keyParam = opts.get("KEY_PARAM_ID");
    if (keyParam && keyParam.startsWith("live2dParam:")) return keyParam.slice("live2dParam:".length);
    return idstr || keyParam;
  }

  private resolvePartId(attr: XmlNode): string | undefined {
    const opts = this.optionMap(attr);
    const keyPart = opts.get("KEY_PARTS_VISIBLE_ID");
    // Cubism 工程文件会在部件可见性键前加 live2dPartsVisible: 前缀，需与 live2dParam: 一样剥离。
    if (keyPart && keyPart.startsWith("live2dPartsVisible:")) {
      return keyPart.slice("live2dPartsVisible:".length);
    }
    if (keyPart) return keyPart;
    const idNode = this.field(attr, "id");
    const idstr = idNode?.attrs["idstr"]?.trim();
    if (idstr && idstr.startsWith("live2DPartsOpacity_")) return idstr.slice("live2DPartsOpacity_".length);
    return idstr;
  }

  private pushAttr(out: Can3Curve[], attr: XmlNode, target: Can3Target, id: string) {
    if (this.field(attr, "isActive")?.text.trim() === "false") return;
    const seq = this.field(attr, "valueData");
    const ptNodes = this.field(seq, "points")?.children ?? [];
    if (!ptNodes.length) return;
    const ctNodes = this.field(seq, "curveTypes")?.children ?? [];
    const points: Can3Point[] = [];
    const curveTypes: Can3CurveType[] = [];

    for (let i = 0; i < ptNodes.length; i++) {
      const pt = this.deref(ptNodes[i])!;
      const anchor = this.field(pt, "anchor");
      const frame = Number(this.field(anchor, "pos")?.text);
      const value = Number(this.field(anchor, "doubleValue")?.text);
      if (!Number.isFinite(frame) || !Number.isFinite(value)) continue;
      const next = this.field(pt, "next");
      const prev = this.field(pt, "prev");
      const rawNextPos = Number(this.field(next, "posF")?.text);
      const rawNextVal = Number(this.field(next, "doubleValue")?.text);
      const rawPrevPos = Number(this.field(prev, "posF")?.text);
      const rawPrevVal = Number(this.field(prev, "doubleValue")?.text);
      points.push({
        frame,
        value,
        nextPosF: Number.isFinite(rawNextPos) ? rawNextPos : frame,
        nextValue: Number.isFinite(rawNextVal) ? rawNextVal : value,
        prevPosF: Number.isFinite(rawPrevPos) ? rawPrevPos : frame,
        prevValue: Number.isFinite(rawPrevVal) ? rawPrevVal : value,
      });
      const ct = ctNodes[i]?.attrs["v"] as Can3CurveType | undefined;
      curveTypes.push(ct ?? "LINEAR");
    }
    if (!points.length) return;
    const paired = points.map((p, idx) => ({ p, ct: curveTypes[idx] ?? "LINEAR" })).sort((a, b) => a.p.frame - b.p.frame);
    const opts = this.optionMap(attr);
    const fadeInMs = Number(opts.get("KEY_ATTR_FADE_IN"));
    const fadeOutMs = Number(opts.get("KEY_ATTR_FADE_OUT"));
    const curve: Can3Curve = {
      target,
      id,
      points: paired.map((item) => item.p),
      curveTypes: paired.map((item) => item.ct),
    };
    if (Number.isFinite(fadeInMs) && fadeInMs >= 0) curve.fadeIn = roundNum(fadeInMs / 1000);
    if (Number.isFinite(fadeOutMs) && fadeOutMs >= 0) curve.fadeOut = roundNum(fadeOutMs / 1000);
    out.push(curve);
  }
}

function roundNum(val: number): number {
  if (!Number.isFinite(val)) return 0;
  const rounded = Math.round(val * 1000) / 1000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function cleanVal(val: number): number {
  if (!Number.isFinite(val)) return 0;
  const rounded = Math.round(val * 1_000_000) / 1_000_000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/** 展开科学计数法：Cubism Framework 的 JSON 读取器不识别 1e-7 指数写法。 */
function normalizeCubismJson(jsonText: string): string {
  return jsonText.replace(EXP_RE, (token) => {
    const n = Number(token);
    if (!Number.isFinite(n) || n === 0) return "0";
    return n.toFixed(8).replace(/\.?0+$/, "");
  });
}

/** 解析 CAN3 归档，返回关联 cmo3 文件名与所有动画场景。 */
export function parseCan3(bytes: Uint8Array): Can3Document {
  const xml = readCaffMainXml(bytes);
  const tree = parseXmlTree(xml);
  const doc = new Can3XmlDoc(tree);
  return { linkedModel: doc.linkedModel(), scenes: doc.scenes() };
}

const FRAME_EPS = 1e-6;

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function evalCubic1D(p0: number, p1: number, p2: number, p3: number, u: number): number {
  const q0 = lerp(p0, p1, u);
  const q1 = lerp(p1, p2, u);
  const q2 = lerp(p2, p3, u);
  const r0 = lerp(q0, q1, u);
  const r1 = lerp(q1, q2, u);
  return lerp(r0, r1, u);
}

function splitCubic1D(
  p0: number,
  p1: number,
  p2: number,
  p3: number,
  u: number,
): { left: [number, number, number, number]; right: [number, number, number, number] } {
  const q0 = lerp(p0, p1, u);
  const q1 = lerp(p1, p2, u);
  const q2 = lerp(p2, p3, u);
  const r0 = lerp(q0, q1, u);
  const r1 = lerp(q1, q2, u);
  const s = lerp(r0, r1, u);
  return { left: [p0, q0, r0, s], right: [s, r1, q2, p3] };
}

function solveBezierU(x0: number, x1: number, x2: number, x3: number, targetX: number): number {
  if (targetX <= x0) return 0;
  if (targetX >= x3) return 1;
  let lo = 0;
  let hi = 1;
  for (let iter = 0; iter < 48; iter++) {
    const mid = 0.5 * (lo + hi);
    if (evalCubic1D(x0, x1, x2, x3, mid) < targetX) lo = mid;
    else hi = mid;
  }
  return 0.5 * (lo + hi);
}

interface ClippedSegment {
  type: 0 | 1 | 2 | 3;
  x0: number;
  y0: number;
  c1x?: number;
  c1y?: number;
  c2x?: number;
  c2y?: number;
  x3: number;
  y3: number;
}

function clipSegment(
  cur: Can3Point,
  nxt: Can3Point,
  ct: Can3CurveType,
  clipStart: number,
  clipEnd: number,
): ClippedSegment | null {
  const x0 = cur.frame;
  const x3 = nxt.frame;
  if (x3 <= x0 + FRAME_EPS || x3 <= clipStart + FRAME_EPS || x0 >= clipEnd - FRAME_EPS) return null;
  const a = Math.max(x0, clipStart);
  const b = Math.min(x3, clipEnd);
  if (b <= a + FRAME_EPS) return null;

  if (ct === "STEP") {
    const y3 = b < x3 - FRAME_EPS ? cur.value : nxt.value;
    return { type: b < x3 - FRAME_EPS ? 0 : 2, x0: a, y0: cur.value, x3: b, y3 };
  }
  if (ct === "INVERSE_STEP") {
    if (a > x0 + FRAME_EPS) return { type: 0, x0: a, y0: nxt.value, x3: b, y3: nxt.value };
    return { type: 3, x0: a, y0: cur.value, x3: b, y3: nxt.value };
  }
  if (ct === "SMOOTH" || ct === "BEZIER") {
    const uA = a <= x0 + FRAME_EPS ? 0 : solveBezierU(x0, cur.nextPosF, nxt.prevPosF, x3, a);
    const uB = b >= x3 - FRAME_EPS ? 1 : solveBezierU(x0, cur.nextPosF, nxt.prevPosF, x3, b);
    if (uB <= uA + 1e-12) return null;
    let cx: [number, number, number, number] = [x0, cur.nextPosF, nxt.prevPosF, x3];
    let cy: [number, number, number, number] = [cur.value, cur.nextValue, nxt.prevValue, nxt.value];
    if (uB < 1 - 1e-12) {
      cx = splitCubic1D(...cx, uB).left;
      cy = splitCubic1D(...cy, uB).left;
    }
    const u = uB > 1e-12 ? Math.min(1, uA / uB) : 0;
    if (u > 1e-12) {
      cx = splitCubic1D(...cx, u).right;
      cy = splitCubic1D(...cy, u).right;
    }
    if (uA > 0) cx[0] = a;
    if (uB < 1) cx[3] = b;
    cx[1] = Math.max(cx[0], Math.min(cx[3], cx[1]));
    cx[2] = Math.max(cx[0], Math.min(cx[3], cx[2]));
    return { type: 1, x0: cx[0], y0: cy[0], c1x: cx[1], c1y: cy[1], c2x: cx[2], c2y: cy[2], x3: cx[3], y3: cy[3] };
  }
  const span = x3 - x0;
  const ya = a <= x0 + FRAME_EPS ? cur.value : lerp(cur.value, nxt.value, (a - x0) / span);
  const yb = b >= x3 - FRAME_EPS ? nxt.value : lerp(cur.value, nxt.value, (b - x0) / span);
  return { type: 0, x0: a, y0: ya, x3: b, y3: yb };
}

/** 将单个 CAN3 场景编译为标准 Cubism 3 `.motion3.json` 文本；过滤后无有效曲线则返回 null。 */
export function sceneToMotion3Json(scene: Can3Scene, filter?: MotionFilter): string | null {
  const fps = scene.fps > 0 ? scene.fps : 30;
  const startFrame = Number.isFinite(scene.startFrame) ? scene.startFrame! : 0;
  const frames = Math.max(scene.frames, 1);
  const endFrame = startFrame + frames;
  const duration = roundNum(frames / fps);
  const curves = scene.curves.filter((c) => {
    if (c.target === "Parameter" && filter?.params?.size) return filter.params.has(c.id);
    if (c.target === "PartOpacity" && filter?.parts?.size) return filter.parts.has(c.id);
    return true;
  });
  if (!curves.length) return null;

  let totalSegments = 0;
  let totalPoints = 0;
  const jsonCurves = curves.map((curve) => {
    const pts = curve.points;
    const clipped: ClippedSegment[] = [];
    for (let i = 0; i < pts.length - 1; i++) {
      const seg = clipSegment(pts[i]!, pts[i + 1]!, curve.curveTypes[i] ?? "LINEAR", startFrame, endFrame);
      if (seg) clipped.push(seg);
    }

    const segs: number[] = [];
    let curveSegments = 0;
    if (clipped.length === 0) {
      const holdVal = cleanVal(
        pts[0]!.frame >= endFrame - FRAME_EPS ? pts[0]!.value : pts[pts.length - 1]!.value,
      );
      const tEnd = pts.length === 1 ? Math.max(duration, roundNum(1 / fps)) : duration;
      segs.push(0, holdVal, 0, tEnd, holdVal);
      curveSegments += 1;
      totalPoints += 2;
    } else {
      const firstSeg = clipped[0]!;
      const tFirst = roundNum((firstSeg.x0 - startFrame) / fps);
      const vFirst = cleanVal(firstSeg.y0);
      let prevT = tFirst;
      if (tFirst > FRAME_EPS) {
        segs.push(0, vFirst, 0, tFirst, vFirst);
        curveSegments += 1;
        totalPoints += 2;
      } else {
        segs.push(0, vFirst);
        prevT = 0;
        totalPoints += 1;
      }

      for (const seg of clipped) {
        const tEnd = roundNum((seg.x3 - startFrame) / fps);
        if (tEnd <= prevT + FRAME_EPS) continue;
        const vEnd = cleanVal(seg.y3);
        if (seg.type === 1) {
          const c1t = Math.max(prevT, Math.min(tEnd, roundNum((seg.c1x! - startFrame) / fps)));
          const c2t = Math.max(prevT, Math.min(tEnd, roundNum((seg.c2x! - startFrame) / fps)));
          segs.push(1, c1t, cleanVal(seg.c1y!), c2t, cleanVal(seg.c2y!), tEnd, vEnd);
          totalPoints += 3;
        } else {
          segs.push(seg.type, tEnd, vEnd);
          totalPoints += 1;
        }
        curveSegments += 1;
        prevT = tEnd;
      }

      const vLast = cleanVal(clipped[clipped.length - 1]!.y3);
      if (curveSegments === 0 || prevT < duration - FRAME_EPS) {
        segs.push(0, duration, vLast);
        curveSegments += 1;
        totalPoints += 1;
      }
    }
    totalSegments += curveSegments;

    const entry: Record<string, unknown> = { Target: curve.target, Id: curve.id, Segments: segs };
    if (curve.fadeIn !== undefined) entry.FadeInTime = curve.fadeIn;
    if (curve.fadeOut !== undefined) entry.FadeOutTime = curve.fadeOut;
    return entry;
  });

  const meta: Record<string, unknown> = {
    Duration: duration,
    Fps: fps,
    Loop: scene.loop,
    AreBeziersRestricted: scene.bezierRestricted ?? true,
    CurveCount: jsonCurves.length,
    TotalSegmentCount: totalSegments,
    TotalPointCount: totalPoints,
    UserDataCount: scene.userData.length,
    TotalUserDataSize: scene.userData.reduce((sum, u) => sum + Buffer.byteLength(u.value, "utf8"), 0),
  };
  if (scene.fadeIn !== undefined) meta.FadeInTime = scene.fadeIn;
  if (scene.fadeOut !== undefined) meta.FadeOutTime = scene.fadeOut;

  const doc: Record<string, unknown> = { Version: 3, Meta: meta, Curves: jsonCurves };
  if (scene.userData.length) {
    doc.UserData = scene.userData.map((u) => ({ Time: u.time, Value: u.value }));
  }
  const text = JSON.stringify(doc, null, 2);
  return normalizeCubismJson(text);
}
