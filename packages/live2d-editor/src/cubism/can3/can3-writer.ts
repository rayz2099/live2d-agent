/**
 * Live2D Cubism Animator (`.can3`) 纯 TypeScript 编码器。
 *
 * 严格对齐 vendor/psd2live 的 Can3.kt：`.can3` 本身不包含模型几何，而是通过
 * `CResource_Linked_Model` 相对引用同名 `.cmo3`，将 `project.clips` 映射为场景列表。
 * 每个场景使用 Animator 固定轨道结构（根组轨 + 模型轨及其视觉、参数、部件透明度、口型、眨眼效果），
 * 最终经 `writeCaff` 以 `fast` + `obfuscated=true` 封装输出。
 */

import { createHash } from 'node:crypto';
import { findCameraTrackForClip, sampleCameraPose } from '../../core/camera';
import type { Clip, CurveSegment, Live2dProject, Parameter } from '../../core/model';
import { isClipBezierRestricted } from '../../core/motion';
import { writeCaff } from '../caff/caff';
import { CAFF_COLOR_TYPE_NONE, CAFF_IMAGE_TYPE_NONE } from '../caff/types';

/** `.can3` 写出可选配置。 */
export interface Can3WriteOptions {
  /** CAFF XOR 混淆密钥，默认 `0x42`（对齐 Can3.kt）。 */
  obfuscateKey?: number;
  /** 显式覆盖 `<root fileFormatVersion>`；优先级高于 `targetRuntime`。 */
  fileFormatVersion?: string;
  /** 目标 Cubism SDK 代际：`Cubism53` -> `503000005`，`Cubism50` -> `500000005`。 */
  targetRuntime?: 'Cubism53' | 'Cubism50';
}

/** `.can3` 导出时被舍弃的曲线损失条目（对齐 psd2live 的 LossEntry）。 */
export interface Can3LossEntry {
  clipId: string;
  feature: 'TIMELINE';
  handling: 'DROPPED';
  note: string;
}

type Can3CurveType = 'LINEAR' | 'STEP' | 'INVERSE_STEP' | 'BEZIER';

interface Can3Key {
  frame: number;
  value: number;
  curve: Can3CurveType;
  prevFrame: number;
  prevValue: number | null;
  nextFrame: number;
  nextValue: number | null;
}

type TrackOwner = { kind: 'parameter'; id: string } | { kind: 'part'; id: string } | { kind: 'modelOpacity' };

interface Can3Track {
  owner: TrackOwner;
  keys: Can3Key[];
  fadeInMs: number | null;
  fadeOutMs: number | null;
}

interface Can3Scene {
  clipId: string;
  name: string;
  fps: number;
  frames: number;
  loop: boolean;
  bezierRestricted: boolean;
  fadeInMs: number;
  fadeOutMs: number;
  tracks: Can3Track[];
  opacity: Can3Track | null;
  userData: Array<[number, string]>;
  cameraWidth: number | null;
  cameraHeight: number | null;
  cameraInitialPose: { x: number; y: number; zoom: number; rotation: number } | null;
}

const DEFAULT_OBFUSCATE_KEY = 0x42;
const FILE_FORMAT_VERSION_V50 = '500000005';
// 官方 Cubism 5.3 Animator 写出版本为 503000005。
const FILE_FORMAT_VERSION_V53 = '503000005';
const PARAM_PREFIX = 'live2dParam_';
const PARAM_VALUE_PREFIX = 'live2dParam:';
const PARTS_OPACITY_PREFIX = 'live2DPartsOpacity_';
const ROOT_RESOURCE_GROUP_UUID = '2d05fd78-9ac1-4eb0-bb6a-5cf21147e7b7';
const LIP_SYNC_DEFAULT = ['ParamMouthOpenY'];
const EYE_BLINK_DEFAULT = ['ParamEyeLOpen', 'ParamEyeROpen'];
const TEXT_ENCODER = new TextEncoder();

/** Animator 写入 `<shared>` 的固定类顺序。 */
const SHARED_ORDER = [
  'CMvTrack_Group_Source', 'CSceneSource', 'CTrackGuid', 'CMvTrack_Live2DModel_Source',
  'CMvAttrPt', 'AdaptType', 'CMvAttrF', 'CMvAttrI', 'CMvEffect_VisualDefault',
  'CMvEffect_Live2DParameter', 'CMvEffect_Live2DPartsVisible', 'CMvEffect_LipSync',
  'CMvEffect_EyeBlink', 'CAnimation', 'CResourceGuid', 'CResourceManager',
  'CResourceGroupGuid', 'CResourceData', 'CSceneGuid',
] as const;

const SHARED_ORDER_INDEX = new Map<string, number>(SHARED_ORDER.map((tag, idx) => [tag, idx]));

const VERSIONS: ReadonlyArray<readonly [string, number]> = [
  ['CSceneSource', 3], ['CAnimation', 4], ['CMvParameter_Group', 1],
  ['SerializeFormatVersion', 2], ['CMvEffect_VisualDefault', 1],
  ['CMvMovieInfo', 3], ['CBezierCtrlPt', 2],
];

const TARGET_VERSION_IMPORT = 'com.live2d.cubism.CETargetVersion$Animation';
const ANIMATION_PKG = 'com.live2d.cubism.doc.animation';
const EFFECT_PKG = `${ANIMATION_PKG}.movie.effect`;
const BLEND_PKG = 'com.live2d.cubism.doc.modeling.ui.viewer.sceneBlending.viewerData_SceneBlending';

/** Animator 官方类导入顺序；仅当节点树出现对应短类名时才写入 prologue。 */
const IMPORTS: readonly string[] = [
  `${ANIMATION_PKG}.CAnimation`, `${ANIMATION_PKG}.CSceneSource`, `${ANIMATION_PKG}.formAnimation.FormAnimationSet`,
  `${ANIMATION_PKG}.movie.core.CMvMovieInfo`,
  `${EFFECT_PKG}.CMvEffect_EyeBlink`, `${EFFECT_PKG}.CMvEffect_LipSync`, `${EFFECT_PKG}.CMvEffect_Live2DParameter`,
  `${EFFECT_PKG}.CMvEffect_Live2DPartsVisible`, `${EFFECT_PKG}.CMvEffect_VisualDefault`, `${EFFECT_PKG}.CMvParameter_Group`,
  `${EFFECT_PKG}.CSoundHandler`, `${EFFECT_PKG}.CVisualHandler`, `${EFFECT_PKG}.ICMvEffect`,
  `${EFFECT_PKG}.attr.CMvAttrF`, `${EFFECT_PKG}.attr.CMvAttrI`, `${EFFECT_PKG}.attr.CMvAttrPt`,
  `${EFFECT_PKG}.attr.ICMvAttr`, `${EFFECT_PKG}.attr.ICMvAttr$AdaptType`,
  `${EFFECT_PKG}.attr.value.ACValueSequence`, `${EFFECT_PKG}.attr.value.CBezierCtrlPt`, `${EFFECT_PKG}.attr.value.CBezierPt`,
  `${EFFECT_PKG}.attr.value.CCurveType`, `${EFFECT_PKG}.attr.value.CFrameIndexType`,
  `${EFFECT_PKG}.attr.value.CMutableSequence`, `${EFFECT_PKG}.attr.value.CSeqPt`,
  `${ANIMATION_PKG}.movie.track.ICMvTrack_Linked`, `${ANIMATION_PKG}.movie.track.ICMvTrack_Source`,
  'com.live2d.graphics.CImageCanvas', 'com.live2d.cubism.doc.model.options.edition.EditorEdition',
  `${BLEND_PKG}.ASceneBlendingData`, 'com.live2d.cubism.doc.model.id.CEffectId', 'com.live2d.type.CResourceGuid',
  `${ANIMATION_PKG}.movie.res.CResourceManager`, `${ANIMATION_PKG}.movie.track.CMvEffectManager`,
  `${ANIMATION_PKG}.movie.track.CMvTrack_Group_Source`, `${ANIMATION_PKG}.movie.track.CMvTrack_Live2DModel_Source`,
  'com.live2d.type.CTrackGuid', 'com.live2d.cubism.doc.model.deformer.CTrackSourceSet',
  'com.live2d.type.CPlaylistGuid', 'com.live2d.type.CSceneBlendingSettingsGuid',
  `${BLEND_PKG}.CSceneBlendingSettingsSource`, 'com.live2d.type.CSceneGuid',
  `${BLEND_PKG}.PlaylistData`, `${BLEND_PKG}.PlaylistItemData`,
  'com.live2d.type.CPartGuid', 'com.live2d.type.CColor', 'com.live2d.cubism.doc.model.id.CAttrId',
  'com.live2d.graphics3d.type.GRectF', 'com.live2d.graphics3d.type.GVector2',
  'com.live2d.cubism.view.palette.scene.parameterBookmark.ParameterBookmarkLabelSet',
  'com.live2d.cubism.view.palette.scene.parameterBookmark.ParameterBookmarkLabelCarrierTrackSet',
  `${EFFECT_PKG}.attr.value.CIntSequence`, `${EFFECT_PKG}.attr.xy.CPtTNS`, `${EFFECT_PKG}.attr.xy.CXY_TNSSequence`,
  `${ANIMATION_PKG}.movie.res.ACResourceEntry`, `${ANIMATION_PKG}.movie.res.CResourceData`,
  `${ANIMATION_PKG}.movie.res.CResourceGroup`, `${ANIMATION_PKG}.movie.track.resource.ACResource_File`,
  `${ANIMATION_PKG}.movie.track.resource.CResource_Linked_Model`, 'com.live2d.type.CResourceGroupGuid',
];

/** 轻量 XML 节点；共享对象创建时分配 `xs.id`，排序落盘时分配 `xs.idx`。 */
class XmlNode {
  readonly attrs: Array<[string, string]> = [];
  readonly children: XmlNode[] = [];
  text: string | null = null;
  id: string | null = null;
  idx: number | null = null;

  constructor(readonly tag: string) {}

  attr(name: string, value: string): this {
    this.attrs.push([name, value]);
    return this;
  }

  add<T extends XmlNode>(child: T): T {
    this.children.push(child);
    return child;
  }

  addAll(items: XmlNode[]): this {
    for (const item of items) this.children.push(item);
    return this;
  }

  write(parts: string[]): void {
    parts.push('<', this.tag);
    for (const [name, value] of this.attrs) parts.push(' ', name, '="', escapeXml(value), '"');
    if (this.id !== null) parts.push(' xs.id="', this.id, '"');
    if (this.idx !== null) parts.push(' xs.idx="', String(this.idx), '"');
    if (this.children.length === 0 && this.text === null) {
      parts.push('/>');
      return;
    }
    parts.push('>');
    if (this.text !== null) parts.push(escapeXml(this.text));
    for (const child of this.children) child.write(parts);
    parts.push('</', this.tag, '>');
  }

  visit(visitor: (node: XmlNode) => void): void {
    visitor(this);
    for (const child of this.children) child.visit(visitor);
  }
}

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** 按 Animator 数字风格格式化：整值保留一位小数，小数最多 6 位并去除尾随零。 */
function formatNumber(value: number): string {
  if (value === -Number.MAX_VALUE) return '-1.7976931348623157E308';
  if (value === Number.MAX_VALUE) return '1.7976931348623157E308';
  if (Number.isNaN(value)) return 'NaN';
  if (Number.isFinite(value)) {
    const rounded = Math.round(value);
    if (Math.abs(value - rounded) < 1e-6) return (rounded + 0).toFixed(1);
    const trimmed = value.toFixed(6).replace(/0+$/, '');
    return trimmed.endsWith('.') ? `${trimmed}0` : trimmed;
  }
  return String(value);
}

/** 生成确定性 RFC 4122 UUID v3（与 Java `UUID.nameUUIDFromBytes` 一致），保障多次导出 GUID 稳定。 */
function deterministicUuid(kind: string, key: string): string {
  const hash = createHash('md5').update(`can3:${kind}\u0000${key}`, 'utf8').digest();
  hash[6] = (hash[6]! & 0x0f) | 0x30;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

const isUpper = (c: number) => c >= 65 && c <= 90;
const isLower = (c: number) => c >= 97 && c <= 122;
const isDigit = (c: number) => c >= 48 && c <= 57;
const isLetter = (c: number) => isUpper(c) || isLower(c);

/** 按 Animator 惯例生成部件 attrMap 键名：分词大写下划线连接，且首词 `PART` 转为 `PARTS`。 */
function toPartKey(partId: string): string {
  const words: string[] = [];
  let word = '';
  const flush = () => {
    if (word.length > 0) {
      words.push(word);
      word = '';
    }
  };
  for (let i = 0; i < partId.length; i++) {
    const code = partId.charCodeAt(i);
    if (!isLetter(code) && !isDigit(code)) {
      flush();
      continue;
    }
    const prev = i > 0 ? partId.charCodeAt(i - 1) : -1;
    const next = i + 1 < partId.length ? partId.charCodeAt(i + 1) : -1;
    const boundary =
      word.length > 0 && prev >= 0 && (
        (isLetter(prev) && isDigit(code)) ||
        (isDigit(prev) && isLetter(code)) ||
        (isLower(prev) && isUpper(code)) ||
        (isUpper(prev) && isUpper(code) && next >= 0 && isLower(next))
      );
    if (boundary) flush();
    word += partId[i]!.toUpperCase();
  }
  flush();
  if (words[0] === 'PART') words[0] = 'PARTS';
  return words.join('_');
}

const toMillis = (seconds: number) => Math.trunc(seconds * 1000);

/**
 * 将动作曲线采样点映射到整帧关键点，保留贝塞尔控制柄的浮点帧时间与数值。
 *
 * 缺省控制柄放在距相邻关键帧 1/3 处（首尾外侧柄与关键帧重合），与 Cubism Animator 一致。
 */
function buildKeys(startTime: number, startValue: number, segments: CurveSegment[], fps: number): Can3Key[] {
  const toFrame = (t: number) => Math.max(0, Math.round(t * fps));
  const toFrameF = (t: number) => Math.max(0, t * fps);
  const keys: Can3Key[] = [{
    frame: toFrame(startTime), value: startValue, curve: 'LINEAR',
    prevFrame: toFrameF(startTime), prevValue: null, nextFrame: toFrameF(startTime), nextValue: null,
  }];
  for (const seg of segments) {
    const prevKey = keys[keys.length - 1]!;
    if (seg.kind === 'linear') {
      prevKey.curve = 'LINEAR';
    } else if (seg.kind === 'bezier') {
      prevKey.curve = 'BEZIER';
      prevKey.nextFrame = toFrameF(seg.c1Time);
      prevKey.nextValue = seg.c1Value;
    } else if (seg.kind === 'stepped') {
      prevKey.curve = 'STEP';
    } else {
      prevKey.curve = 'INVERSE_STEP';
    }
    keys.push({
      frame: toFrame(seg.time), value: seg.value, curve: 'LINEAR',
      prevFrame: seg.kind === 'bezier' ? toFrameF(seg.c2Time) : 0,
      prevValue: seg.kind === 'bezier' ? seg.c2Value : null,
      nextFrame: 0, nextValue: null,
    });
  }
  keys.sort((a, b) => a.frame - b.frame);
  const kept: Can3Key[] = [];
  for (const key of keys) {
    const prev = kept[kept.length - 1];
    if (!prev || prev.frame !== key.frame || Math.abs(prev.value - key.value) >= 1e-6) kept.push(key);
  }
  kept[kept.length - 1]!.curve = 'LINEAR';
  for (let i = 0; i < kept.length; i++) {
    const key = kept[i]!;
    if (key.prevFrame === 0) key.prevFrame = i > 0 ? (kept[i - 1]!.frame + key.frame * 2) / 3 : key.frame;
    if (key.nextFrame === 0) key.nextFrame = i + 1 < kept.length ? (key.frame * 2 + kept[i + 1]!.frame) / 3 : key.frame;
  }
  return kept;
}

function buildScene(
  project: Live2dProject,
  clip: Clip,
  baseName: string,
  paramIds: Set<string>,
  partIds: Set<string>,
): Can3Scene | null {
  const fps = Number.isFinite(clip.fps) && clip.fps > 0 ? clip.fps : 30;
  const seen = new Set<string>();
  const tracks: Can3Track[] = [];
  let opacity: Can3Track | null = null;
  const makeTrack = (
    owner: TrackOwner, startTime: number, startValue: number,
    segments: CurveSegment[], fadeIn: number | null, fadeOut: number | null,
  ): Can3Track => ({
    owner,
    keys: buildKeys(startTime, startValue, segments, fps),
    fadeInMs: fadeIn !== null ? toMillis(fadeIn) : null,
    fadeOutMs: fadeOut !== null ? toMillis(fadeOut) : null,
  });

  for (const c of clip.curves) {
    const key = `param:${c.parameter}`;
    if (paramIds.has(c.parameter) && !seen.has(key)) {
      seen.add(key);
      tracks.push(makeTrack({ kind: 'parameter', id: c.parameter }, c.startTime, c.startValue, c.segments, c.fadeIn, c.fadeOut));
    }
  }
  for (const c of clip.targetCurves) {
    if (c.target.kind === 'partOpacity') {
      const key = `part:${c.target.part}`;
      if (partIds.has(c.target.part) && !seen.has(key)) {
        seen.add(key);
        tracks.push(makeTrack({ kind: 'part', id: c.target.part }, c.startTime, c.startValue, c.segments, c.fadeIn, c.fadeOut));
      }
    } else if (c.target.kind === 'modelOpacity' && opacity === null) {
      opacity = makeTrack({ kind: 'modelOpacity' }, c.startTime, c.startValue, c.segments, c.fadeIn, c.fadeOut);
    }
  }
  if (tracks.length === 0 && opacity === null) return null;

  let lastKey = 0;
  for (const track of opacity ? [...tracks, opacity] : tracks) {
    for (const key of track.keys) if (key.frame > lastKey) lastKey = key.frame;
  }
  const frames = clip.duration > 0 ? Math.max(1, Math.round(clip.duration * fps)) : Math.max(1, lastKey);
  const eventMap = new Map<number, string>();
  for (const evt of clip.events) eventMap.set(Math.max(0, Math.trunc(evt.time * fps)), evt.value);
  const camTrack = findCameraTrackForClip(project, clip.id);
  const camPose = camTrack && camTrack.keyframes.length > 0 ? sampleCameraPose(camTrack, 0) : null;
  const cleanFileStem = clip.file.replace(/\.motion3\.json$/i, '');
  return {
    clipId: clip.id,
    name: `${baseName}.${cleanFileStem}`,
    fps, frames, loop: clip.loop,
    bezierRestricted: isClipBezierRestricted(clip),
    fadeInMs: clip.fadeIn !== null ? toMillis(clip.fadeIn) : -1,
    fadeOutMs: clip.fadeOut !== null ? toMillis(clip.fadeOut) : -1,
    tracks, opacity,
    userData: [...eventMap.entries()].sort((a, b) => a[0] - b[0]),
    cameraWidth: camTrack && camPose ? Math.max(1, Math.round(camTrack.width)) : null,
    cameraHeight: camTrack && camPose ? Math.max(1, Math.round(camTrack.height)) : null,
    cameraInitialPose: camPose,
  };
}

// ---- XML 构造辅助 ----

const named = (tag: string, name: string) => new XmlNode(tag).attr('xs.n', name);
const textEl = (tag: string, name: string, value: string) => {
  const node = named(tag, name);
  node.text = value;
  return node;
};
const sEl = (name: string, value: string) => textEl('s', name, value);
const bEl = (name: string, value: boolean) => textEl('b', name, String(value));
const iEl = (name: string, value: number) => textEl('i', name, String(value | 0));
const dEl = (name: string, value: number) => textEl('d', name, formatNumber(value));
const fEl = (name: string, value: number) => textEl('f', name, formatNumber(value));
const nullEl = (name: string) => named('null', name);
const rectEl = (width: number, height: number) =>
  named('GRectF', 'bounds').addAll([fEl('x', 0), fEl('y', 0), fEl('width', width), fEl('height', height)]);

function refEl(tag: string, target: XmlNode, name?: string): XmlNode {
  if (target.id === null) throw new Error(`目标节点 <${target.tag}> 缺少 xs.id，无法建立引用`);
  const node = new XmlNode(tag);
  if (name !== undefined) node.attr('xs.n', name);
  return node.attr('xs.ref', target.id);
}

function listEl(tag: string, name: string, items: XmlNode[], type?: string): XmlNode {
  const node = named(tag, name).attr('count', String(items.length));
  if (type !== undefined) node.attr('type', type);
  return node.addAll(items);
}

function mapEl(name: string, entries: XmlNode[]): XmlNode {
  const node = named('hash_map', name).attr('count', String(entries.length));
  if (entries.length === 0) node.attr('keyType', 'string');
  return node.addAll(entries);
}

function fadeOptions(track: Can3Track): XmlNode[] {
  const options: XmlNode[] = [];
  if (track.fadeOutMs !== null && track.fadeOutMs >= 0) options.push(iEl('KEY_ATTR_FADE_OUT', track.fadeOutMs));
  if (track.fadeInMs !== null && track.fadeInMs >= 0) options.push(iEl('KEY_ATTR_FADE_IN', track.fadeInMs));
  return options;
}

interface BuiltScene {
  source: XmlNode;
  guid: XmlNode;
}

/** 负责组装单个 Cubism Animator `main.xml` 文档树与共享引用表。 */
class Can3DocumentBuilder {
  private nextId = 1;
  private readonly sharedNodes: XmlNode[] = [];
  private readonly paramsById: Map<string, Parameter>;
  private readonly canvasWidth: number;
  private readonly canvasHeight: number;
  private readonly modelFile: string;
  private readonly animationFile: string;
  private readonly animation: XmlNode;
  private readonly resourceManager: XmlNode;
  private readonly resourceGuid: XmlNode;
  private readonly resourceGroupGuid: XmlNode;
  private readonly resourceData: XmlNode;

  constructor(
    private readonly project: Live2dProject,
    private readonly baseName: string,
    private readonly partGuids: Readonly<Record<string, string>>,
  ) {
    this.paramsById = new Map(project.parameters.map((p) => [p.id, p]));
    this.canvasWidth = Math.max(1, Math.trunc(project.canvas.width));
    this.canvasHeight = Math.max(1, Math.trunc(project.canvas.height));
    this.modelFile = `${baseName}.cmo3`;
    this.animationFile = `${baseName}.can3`;
    this.animation = this.shared('CAnimation');
    this.resourceManager = this.shared('CResourceManager');
    this.resourceGuid = this.shared('CResourceGuid').attr('note', `${baseName} resource`).attr('uuid', deterministicUuid('resource', baseName));
    this.resourceGroupGuid = this.shared('CResourceGroupGuid').attr('note', 'Root Resource Group').attr('uuid', ROOT_RESOURCE_GROUP_UUID);
    this.resourceData = this.shared('CResourceData');
  }

  private shared(tag: string): XmlNode {
    const node = new XmlNode(tag);
    node.id = `#${this.nextId++}`;
    this.sharedNodes.push(node);
    return node;
  }

  build(scenes: Can3Scene[], fileFormatVersion: string): XmlNode {
    const built = scenes.map((scene) => this.buildSceneNode(scene));
    this.populateAnimation(built);
    this.populateResources(built[0]!);
    const root = new XmlNode('root').attr('fileFormatVersion', fileFormatVersion);
    const sharedEl = root.add(new XmlNode('shared'));
    const sorted = [...this.sharedNodes].sort((a, b) => {
      const idxA = SHARED_ORDER_INDEX.get(a.tag);
      const idxB = SHARED_ORDER_INDEX.get(b.tag);
      if (idxA === undefined) throw new Error(`未登记的 CAN3 共享节点类型: ${a.tag}`);
      if (idxB === undefined) throw new Error(`未登记的 CAN3 共享节点类型: ${b.tag}`);
      return idxA - idxB;
    });
    for (let i = 0; i < sorted.length; i++) {
      sorted[i]!.idx = i;
      sharedEl.add(sorted[i]!);
    }
    root.add(new XmlNode('main')).add(refEl('CAnimation', this.animation));
    return root;
  }

  private populateAnimation(scenes: BuiltScene[]): void {
    const blending = named('CSceneBlendingSettingsSource', 'sceneBlendingSettings');
    blending.add(named('CSceneBlendingSettingsGuid', 'guid').attr('uuid', deterministicUuid('scene-blending', this.animationFile)).attr('note', '(no debug info)'));
    const playlist = new XmlNode('PlaylistData').addAll([
      named('CPlaylistGuid', 'guid').attr('uuid', deterministicUuid('playlist', this.animationFile)).attr('note', '(no debug info)'),
      sEl('name', 'test'),
      listEl('carray_list', 'list', scenes.map((scene) =>
        new XmlNode('PlaylistItemData').addAll([named('ASceneBlendingData', 'super'), refEl('CSceneGuid', scene.guid, 'guid')]),
      )),
    ]);
    blending.addAll([listEl('carray_list', 'playlists', [playlist]), listEl('carray_list', 'sceneGroups', [])]);
    this.animation.addAll([
      sEl('name', 'Untitled Animation'),
      textEl('file', 'file', this.animationFile),
      listEl('carray_list', '_scenes', scenes.map((s) => refEl('CSceneSource', s.source))),
      refEl('CSceneSource', scenes[0]!.source, 'currentScene'),
      refEl('CResourceManager', this.resourceManager, 'resourceManager'),
      named('EditorEdition', 'editorEdition').addAll([
        // 与 .cmo3 保持一致：导入工程保留源 EditorEdition，本编辑器新建如实写 10=UNKNOWN。
        iEl('edition', Number.isInteger(this.project.authoring.editorEdition) ? this.project.authoring.editorEdition! : 10),
      ]),
      blending,
      bEl('hideAbsolutePathIfLinkError', false),
      named('Animation', 'targetVersion').attr('v', 'FOR_UNITY_SDK'),
    ]);
  }

  private populateResources(first: BuiltScene): void {
    const group = named('CResourceGroup', 'rootGroup').addAll([
      named('ACResourceEntry', 'super').addAll([nullEl('parentGuid'), refEl('CResourceManager', this.resourceManager, '_resourceManager')]),
      refEl('CResourceGroupGuid', this.resourceGroupGuid, 'guid'),
      listEl('carray_list', '_childGuids', [refEl('CResourceGuid', this.resourceGuid)]),
      sEl('name', 'Resources'),
    ]);
    const guidEntry = new XmlNode('entry').addAll([refEl('CResourceGuid', this.resourceGuid, 'key'), refEl('CResourceData', this.resourceData, 'value')]);
    this.resourceManager.addAll([
      group,
      listEl('carray_list', '_resourceRefList', [refEl('CResourceData', this.resourceData)]),
      mapEl('resourceGuidMap', [guidEntry]),
      listEl('carray_list', '_resourceGroupList', []),
      mapEl('resourceGroupGuidMap', []),
      refEl('CSceneSource', first.source, '_sceneSource'),
    ]);
    this.resourceData.addAll([
      named('ACResourceEntry', 'super').addAll([refEl('CResourceGroupGuid', this.resourceGroupGuid, 'parentGuid'), refEl('CResourceManager', this.resourceManager, '_resourceManager')]),
      nullEl('customName'),
      named('CResource_Linked_Model', 'resourceRef').addAll([
        named('ACResource_File', 'super').addAll([textEl('file', 'srcFile', this.modelFile), refEl('CResourceGuid', this.resourceGuid, 'guid'), sEl('name', this.modelFile)]),
      ]),
    ]);
  }

  private resolveRole(role: string, defaults: string[]): string[] {
    const matched = this.project.parameterRoles.filter((e) => e.role === role).flatMap((e) => e.parameters).filter((id) => this.paramsById.has(id));
    return matched.length > 0 ? matched : defaults;
  }

  private buildTrackSource(
    track: XmlNode, name: string, guid: XmlNode, frames: number, sceneSource: XmlNode,
    visual: XmlNode | null, effects: XmlNode[], parent: XmlNode | null, userData: Array<[number, string]>,
  ): XmlNode {
    return named('ICMvTrack_Source', 'super').addAll([
      sEl('name', name), bEl('isUserRenamed', false), refEl('CTrackGuid', guid, 'guid'),
      iEl('start', 0), iEl('internalOffset', 0), iEl('duration', frames),
      bEl('editable', true), bEl('visible', true), bEl('mute', false),
      bEl('isGuide', false), bEl('isRepeat', false), bEl('soloSwitch', false),
      named('CVisualHandler', 'visualHandler').addAll([refEl(track.tag, track, 'track')]),
      named('CSoundHandler', 'soundHandler').addAll([refEl(track.tag, track, 'track')]),
      nullEl('soundEffect'),
      visual === null ? nullEl('visualEffect') : refEl(visual.tag, visual, 'visualEffect'),
      named('CMvEffectManager', 'effectManager').addAll([listEl('array', 'effectList', effects, 'ICMvEffect')]),
      parent === null ? nullEl('parentGuid') : refEl('CTrackGuid', parent, 'parentGuid'),
      refEl('CSceneSource', sceneSource, '_sceneSource'),
      mapEl('userData', userData.map(([frame, value]) => new XmlNode('entry').addAll([iEl('key', frame), sEl('value', value)]))),
      nullEl('keys'),
    ]);
  }

  private populateEffect(
    effect: XmlNode, id: string, canDelete: boolean, track: XmlNode,
    attrs: XmlNode[], entries: Array<[string, XmlNode]>, keyName: string | null = 'key',
  ): void {
    const attrMap = named('hash_map', 'attrMap').attr('count', String(entries.length));
    for (const [key, attr] of entries) {
      const attrId = new XmlNode('CAttrId');
      if (keyName !== null) attrId.attr('xs.n', keyName);
      attrMap.add(new XmlNode('entry').addAll([attrId.attr('idstr', key), refEl(attr.tag, attr, 'value')]));
    }
    effect.add(named('ICMvEffect', 'super')).addAll([
      named('CEffectId', 'id').attr('idstr', id), bEl('isActive', true), bEl('canDelete', canDelete),
      listEl('array', 'attrList', attrs.map((a) => refEl(a.tag, a)), 'ICMvAttr'),
      attrMap, refEl(track.tag, track, 'track'),
    ]);
  }

  private buildAttrBase(
    attr: XmlNode, track: XmlNode, adaptType: XmlNode,
    idstr: string, name: string, guid: XmlNode | null, options: XmlNode[],
  ): void {
    attr.add(named('ICMvAttr', 'super')).addAll([
      bEl('isShyMode', false), bEl('isFreezeMode', false),
      named('CAttrId', 'id').attr('idstr', idstr), sEl('name', name), guid ?? nullEl('guid'),
      bEl('isActive', true), refEl('AdaptType', adaptType, 'adaptType'),
      named('hash_map', 'optionParam').attr('count', String(options.length)).attr('keyType', 'string').addAll(options),
      refEl(track.tag, track, 'track'),
    ]);
  }

  private appendRange(attr: XmlNode, rangeMin: number, rangeMax: number): void {
    attr.addAll([
      dEl('rangeMin', rangeMin), dEl('rangeMax', rangeMax), bEl('isRepeat', false),
      dEl('repeatMin', -Number.MAX_VALUE), dEl('repeatMax', Number.MAX_VALUE), nullEl('linked_keyFormsForObject'),
    ]);
  }

  private buildSequence(
    attr: XmlNode, curMin: number, curMax: number, posStart: number, frames: number[],
    keyMin: number, keyMax: number, lastValue: number, lastPos: number, baseValue: number,
  ): XmlNode {
    const keyPts = named('int-array', 'keyPts2').attr('count', String(frames.length));
    if (frames.length > 0) keyPts.text = frames.join(' ');
    return named('ACValueSequence', 'super').addAll([
      dEl('curMin', curMin), dEl('curMax', curMax), iEl('posStart', posStart), keyPts,
      iEl('keyMin', keyMin), iEl('keyMax', keyMax), dEl('lastValue', lastValue),
      iEl('lastPos', lastPos), refEl(attr.tag, attr, 'attr'), dEl('baseValue', baseValue),
    ]);
  }

  private buildControlPt(name: string, frame: number, value: number): XmlNode {
    return named('CBezierCtrlPt', name).addAll([
      fEl('posF', frame), iEl('pos', 0), dEl('doubleValue', value), bEl('isPosOptimized', false),
    ]);
  }

  private buildBezierPt(key: Can3Key): XmlNode {
    return new XmlNode('CBezierPt').addAll([
      named('CSeqPt', 'anchor').addAll([bEl('isCorner', false), iEl('pos', key.frame), dEl('doubleValue', key.value)]),
      this.buildControlPt('next', key.nextFrame, key.nextValue ?? key.value),
      this.buildControlPt('prev', key.prevFrame, key.prevValue ?? key.value),
    ]);
  }

  private buildSceneNode(scene: Can3Scene): BuiltScene {
    const rootTrack = this.shared('CMvTrack_Group_Source');
    const source = this.shared('CSceneSource').attr('exportMotionFile', 'true').attr('loopMotionEditAssist', String(scene.loop));
    const rootTrackGuid = this.shared('CTrackGuid').attr('note', 'Root CMvTrack_Group_Source').attr('uuid', deterministicUuid('root-track', scene.name));
    const modelTrackGuid = this.shared('CTrackGuid').attr('note', `${this.baseName} CMvTrack_Live2DModel_Source`).attr('uuid', deterministicUuid('track', scene.name));
    const sceneGuid = this.shared('CSceneGuid').attr('note', `${scene.name} CSceneSource`).attr('uuid', deterministicUuid('scene', scene.name));
    const modelTrack = this.shared('CMvTrack_Live2DModel_Source');
    const visual = this.shared('CMvEffect_VisualDefault');
    const parameterEffect = this.shared('CMvEffect_Live2DParameter');
    const partsEffect = this.shared('CMvEffect_Live2DPartsVisible');
    const lipSync = this.shared('CMvEffect_LipSync');
    const eyeBlink = this.shared('CMvEffect_EyeBlink');
    const adaptType = this.shared('AdaptType').addAll([sEl('name', 'DEFAULT')]);

    const pointAttr = (idstr: string, name: string, bx = 0, by = 0) => {
      const attr = this.shared('CMvAttrPt');
      this.buildAttrBase(attr, modelTrack, adaptType, idstr, name, null, []);
      attr.add(named('CXY_TNSSequence', 'valueDataXY')).addAll([
        listEl('array', 'points', [], 'CPtTNS'),
        named('GVector2', 'basePt').addAll([fEl('x', bx), fEl('y', by)]),
        refEl('CMvAttrPt', attr, 'attr'),
      ]);
      return attr;
    };
    const frameStepAttr = () => {
      const attr = this.shared('CMvAttrI');
      this.buildAttrBase(attr, modelTrack, adaptType, 'frameStep', 'Frame Step', null, []);
      attr.add(named('CIntSequence', 'valueData')).addAll([
        this.buildSequence(attr, 0, 0, 0, [], 0x7fffffff, -0x80000000, Number.NaN, -1, 1),
        listEl('array', 'points', [], 'CSeqPt'),
      ]);
      return attr.addAll([iEl('rangeMin', 0), iEl('rangeMax', 100)]);
    };
    const staticAttr = (idstr: string, name: string, base: number, rMin = -Number.MAX_VALUE, rMax = Number.MAX_VALUE) => {
      const attr = this.shared('CMvAttrF');
      this.buildAttrBase(attr, modelTrack, adaptType, idstr, name, null, []);
      attr.add(named('CMutableSequence', 'valueData')).addAll([
        this.buildSequence(attr, 0, 0, 0, [], 0, 0, base, 0, base),
        listEl('array', 'points', [], 'CBezierPt'),
        listEl('carray_list', 'curveTypes', []),
      ]);
      this.appendRange(attr, rMin, rMax);
      return attr;
    };
    const animatedAttr = (
      idstr: string, name: string, guid: XmlNode | null, options: XmlNode[],
      keys: Can3Key[], rMin: number, rMax: number, defaultVal: number,
    ) => {
      const attr = this.shared('CMvAttrF');
      this.buildAttrBase(attr, modelTrack, adaptType, idstr, name, guid, options);
      let low = Infinity;
      let high = -Infinity;
      for (const k of keys) {
        const pv = k.prevValue ?? k.value;
        const nv = k.nextValue ?? k.value;
        low = Math.min(low, pv, k.value, nv);
        high = Math.max(high, pv, k.value, nv);
      }
      const first = keys[0]!;
      const last = keys[keys.length - 1]!;
      attr.add(named('CMutableSequence', 'valueData')).addAll([
        this.buildSequence(attr, low, high, first.frame, keys.map((k) => k.frame), first.frame, last.frame, last.value, last.frame, first.frame === 0 ? first.value : defaultVal),
        listEl('array', 'points', keys.map((k) => this.buildBezierPt(k)), 'CBezierPt'),
        listEl('carray_list', 'curveTypes', keys.map((k) => new XmlNode('CCurveType').attr('v', k.curve))),
      ]);
      this.appendRange(attr, Math.min(rMin, low), Math.max(rMax, high));
      return attr;
    };

    // 根组轨与场景元数据
    rootTrack.addAll([
      this.buildTrackSource(rootTrack, 'Root', rootTrackGuid, scene.frames, source, null, [], null, []),
      listEl('carray_list', '_childTrackGuids', [refEl('CTrackGuid', modelTrackGuid)]),
      rectEl(640, 480),
    ]);
    source.addAll([
      sEl('sceneName', scene.name),
      named('CImageCanvas', 'canvas').addAll([
        iEl('pixelWidth', scene.cameraWidth ?? this.canvasWidth),
        iEl('pixelHeight', scene.cameraHeight ?? this.canvasHeight),
        named('CColor', 'background'),
      ]),
      refEl('CSceneGuid', sceneGuid, 'guid'),
      sEl('tag', scene.name),
      named('CTrackSourceSet', 'trackSourceSet').addAll([listEl('carray_list', '_sources', [refEl('CMvTrack_Group_Source', rootTrack), refEl('CMvTrack_Live2DModel_Source', modelTrack)])]),
      refEl('CMvTrack_Group_Source', rootTrack, 'rootTrack'),
      named('CMvMovieInfo', 'movieInfo').attr('durationLock', 'false').addAll([
        iEl('width', 320), iEl('height', 240), iEl('duration', scene.frames), dEl('fps', scene.fps),
        iEl('workspaceStart', 0), iEl('workspaceEnd', scene.frames), named('CColor', 'background'),
        iEl('fadeInMSec', scene.fadeInMs), iEl('fadeOutMSec', scene.fadeOutMs),
        bEl('isBezierRestricted', scene.bezierRestricted), bEl('isLoopMotion', scene.loop),
        iEl('startFrame', 0), named('CFrameIndexType', 'frameIndexType').attr('v', 'ZERO_INDEX'),
      ]),
      refEl('CAnimation', this.animation, '_animation'),
      mapEl('marker', []),
      named('CCurveType', 'defaultParameterCurveType').attr('v', 'SMOOTH'),
      named('CCurveType', 'defaultPartCurveType').attr('v', 'STEP'),
      bEl('fixAspect', false),
      named('Animation', 'targetVersion').attr('v', 'FOR_UNITY_SDK'),
      bEl('lockMarker', false),
      named('array_list', 'onionSkinMarker').attr('count', '0'),
      bEl('lockOnionSkinMarker', false),
      named('ParameterBookmarkLabelCarrierTrackSet', 'parameterBookmarkCarrierTrackSet').addAll([
        refEl('CSceneSource', source, '_owner'), listEl('carray_list', '_trackSortInfo', []),
      ]),
    ]);

    // 模型轨道及其 5 个标准效果
    const effects = [
      refEl('CMvEffect_EyeBlink', eyeBlink), refEl('CMvEffect_LipSync', lipSync),
      refEl('CMvEffect_Live2DParameter', parameterEffect), refEl('CMvEffect_Live2DPartsVisible', partsEffect),
      refEl('CMvEffect_VisualDefault', visual),
    ];
    modelTrack.addAll([
      named('ICMvTrack_Linked', 'super').addAll([
        this.buildTrackSource(modelTrack, this.baseName, modelTrackGuid, scene.frames, source, visual, effects, rootTrackGuid, scene.userData),
        refEl('CResourceGuid', this.resourceGuid, '_resourceGuid'),
      ]),
      refEl('CMvEffect_Live2DParameter', parameterEffect, 'keyParamEffect'),
      refEl('CMvEffect_Live2DPartsVisible', partsEffect, 'partsVisibleEffect'),
      refEl('CMvEffect_LipSync', lipSync, 'lipSyncEffect'),
      refEl('CMvEffect_EyeBlink', eyeBlink, 'eyeBlinkEffect'),
      nullEl('formEditEffect'),
      named('FormAnimationSet', 'formAnimationSet').addAll([
        mapEl('formMapOnGlobal', []), mapEl('formMapOnLocal', []), refEl('CMvTrack_Live2DModel_Source', modelTrack, 'trackSource'),
      ]),
      rectEl(this.canvasWidth, this.canvasHeight),
      named('ParameterBookmarkLabelSet', 'parameterBookmarkLabelSet').addAll([listEl('carray_list', 'labels', [])]),
    ]);

    // VisualDefault 效果（含模型整体透明度曲线；绑定摄影机时同步首帧构图参数）
    const initCam = scene.cameraInitialPose;
    const camZoom = initCam ? Math.max(0.05, initCam.zoom) : 1;
    const xy = initCam
      ? pointAttr('xy', 'XY', (this.canvasWidth * 0.5 - initCam.x) * camZoom, (this.canvasHeight * 0.5 - initCam.y) * camZoom)
      : pointAttr('xy', 'XY');
    const scaleX = staticAttr('scalex', 'Scale X', camZoom * 100);
    const scaleY = staticAttr('scaley', 'Scale Y', camZoom * 100);
    const rotate = staticAttr('rotate', 'Rotate', initCam ? -initCam.rotation : 0);
    const shear = staticAttr('shear', 'Shear', 0);
    const anchor = pointAttr('anchor', 'Anchor');
    const opacity = scene.opacity
      ? animatedAttr('opacity', 'Opacity', null, fadeOptions(scene.opacity), scene.opacity.keys, 0, 1, 1)
      : staticAttr('opacity', 'Opacity', 1, 0, 1);
    const artPathWidth = staticAttr('artPathWidth', 'Art Path Width', 100, 0, Number.MAX_VALUE);
    const frameStep = frameStepAttr();
    this.populateEffect(
      visual, 'VisualDefault', false, modelTrack,
      [xy, anchor, scaleX, scaleY, rotate, shear, opacity, artPathWidth, frameStep],
      [['xy', xy], ['scalex', scaleX], ['scaley', scaleY], ['rotate', rotate], ['shear', shear], ['anchor', anchor], ['opacity', opacity], ['artPathWidth', artPathWidth], ['frameStep', frameStep]],
    );
    visual.addAll([
      refEl(xy.tag, xy, 'attrXY'), refEl(scaleX.tag, scaleX, 'attrScaleX'), refEl(scaleY.tag, scaleY, 'attrScaleY'),
      refEl(rotate.tag, rotate, 'attrRotate'), refEl(anchor.tag, anchor, 'attrAnchorXY'), refEl(shear.tag, shear, 'attrShear'),
      refEl(opacity.tag, opacity, 'attrOpacity'), refEl(frameStep.tag, frameStep, 'attrFrameStep'), refEl(artPathWidth.tag, artPathWidth, 'attrArtPathWidth'),
    ]);

    // 参数与部件透明度曲线
    const paramAttrs: Array<[string, XmlNode]> = [];
    const partAttrs: Array<[string, XmlNode]> = [];
    for (const track of scene.tracks) {
      if (track.owner.kind === 'parameter') {
        const param = this.paramsById.get(track.owner.id)!;
        const idstr = PARAM_PREFIX + track.owner.id;
        const options = [...fadeOptions(track), sEl('KEY_PARAM_ID', PARAM_VALUE_PREFIX + track.owner.id)];
        paramAttrs.push([idstr, animatedAttr(idstr, param.name.trim().length > 0 ? param.name : track.owner.id, null, options, track.keys, param.min, param.max, param.default)]);
      } else if (track.owner.kind === 'part') {
        const guid = named('CPartGuid', 'guid').attr('note', `${track.owner.id} CPartGuid`).attr('uuid', this.partGuids[track.owner.id] ?? deterministicUuid('part', track.owner.id));
        const options = [...fadeOptions(track), sEl('KEY_PARTS_VISIBLE_ID', track.owner.id)];
        const attrId = PARTS_OPACITY_PREFIX + track.owner.id;
        partAttrs.push([attrId, animatedAttr(attrId, track.owner.id, guid, options, track.keys, 0, 1, 1)]);
      }
    }
    this.populateEffect(parameterEffect, 'Effects:Live2DParam', false, modelTrack, paramAttrs.map(([, n]) => n), paramAttrs);
    // 官方 Cubism 5.3 Animator 的部件透明度 attrMap 必须写 xs.n="key"，否则 Java 反序列化会触发 NPE。
    this.populateEffect(partsEffect, PARTS_OPACITY_PREFIX, false, modelTrack, partAttrs.map(([, n]) => n), partAttrs);

    // 口型与眨眼效果占位（默认静态参数）
    const lipSyncAttrs: Array<[string, XmlNode]> = [
      ['soundLevel', staticAttr('soundLevel', 'Sound Level', 0)],
      ['lipSyncScale', staticAttr('lipSyncScale', 'Lip Sync Scale', 1)],
      ['lipSyncBase', staticAttr('lipSyncBase', 'Lip Sync Base', 0)],
      ['lipSyncLevel', staticAttr('lipSyncLevel', 'Lip Sync Level', 0)],
    ];
    this.populateEffect(lipSync, 'Effects:LipSync', true, modelTrack, lipSyncAttrs.map(([, n]) => n), lipSyncAttrs);
    lipSync.addAll([
      listEl('carray_list', 'effectParameterAttrIds', this.resolveRole('LipSync', LIP_SYNC_DEFAULT).map((id) => new XmlNode('CAttrId').attr('idstr', PARAM_PREFIX + id))),
      nullEl('syncTrackGuid'), bEl('isInvert', false), bEl('isRelative', true),
    ]);
    const eyeBlinkAttrs: Array<[string, XmlNode]> = [
      ['eyeOpen', staticAttr('eyeOpen', 'Eye Open', 1)],
      ['effectLevel', staticAttr('effectLevel', 'Effect Level', 1)],
    ];
    this.populateEffect(eyeBlink, 'Effects:EyeBlink', true, modelTrack, eyeBlinkAttrs.map(([, n]) => n), eyeBlinkAttrs);
    eyeBlink.addAll([
      listEl('carray_list', 'effectParameterAttrIds', this.resolveRole('EyeBlink', EYE_BLINK_DEFAULT).map((id) => new XmlNode('CAttrId').attr('idstr', PARAM_PREFIX + id))),
      bEl('invert', false), bEl('relative', true),
    ]);
    return { source, guid: sceneGuid };
  }
}

/** 根据实际出现的标签/属性/文本生成 XML 声明、类版本指令与按需 `<?import?>` 列表。 */
function buildPrologue(root: XmlNode): string {
  const present = new Set<string>();
  root.visit((node) => {
    present.add(node.tag);
    for (const [, value] of node.attrs) present.add(value);
    if (node.text !== null) present.add(node.text);
  });
  const parts: string[] = ['<?xml version="1.0" encoding="UTF-8"?>'];
  for (const [name, version] of VERSIONS) parts.push('<?version ', name, ':', String(version), '?>');
  parts.push('<?import ', TARGET_VERSION_IMPORT, '?>');
  for (const fqcn of IMPORTS) {
    const afterDot = fqcn.slice(fqcn.lastIndexOf('.') + 1);
    const shortName = afterDot.slice(afterDot.lastIndexOf('$') + 1);
    if (present.has(shortName)) parts.push('<?import ', fqcn, '?>');
  }
  return parts.join('');
}

const normalizeBaseName = (modelFileName: string) =>
  modelFileName.toLowerCase().endsWith('.cmo3') ? modelFileName.slice(0, -5) : modelFileName;

function resolveFileFormatVersion(project: Live2dProject, opts?: Can3WriteOptions): string {
  if (opts?.fileFormatVersion) return opts.fileFormatVersion;
  if (opts?.targetRuntime === 'Cubism53') return FILE_FORMAT_VERSION_V53;
  if (opts?.targetRuntime === 'Cubism50') return FILE_FORMAT_VERSION_V50;
  return project.authoring.runtime === 'Cubism53' ? FILE_FORMAT_VERSION_V53 : FILE_FORMAT_VERSION_V50;
}

/** 收集 `.can3` 写出时会丢弃的曲线（未知参数、未知部件，以及无对应 Animator 轨道的眨眼/口型曲线）。 */
export function collectCan3Losses(project: Live2dProject): Can3LossEntry[] {
  const paramIds = new Set(project.parameters.map((p) => p.id));
  const partIds = new Set(project.parts.map((p) => p.id));
  const losses: Can3LossEntry[] = [];
  for (const clip of project.clips) {
    for (const curve of clip.curves) {
      if (!paramIds.has(curve.parameter)) {
        losses.push({ clipId: clip.id, feature: 'TIMELINE', handling: 'DROPPED', note: `Curve on unknown parameter ${curve.parameter} is not written` });
      }
    }
    for (const curve of clip.targetCurves) {
      if (curve.target.kind === 'partOpacity' && !partIds.has(curve.target.part)) {
        losses.push({ clipId: clip.id, feature: 'TIMELINE', handling: 'DROPPED', note: `Curve on unknown part ${curve.target.part} is not written` });
      } else if (curve.target.kind === 'eyeBlink') {
        losses.push({ clipId: clip.id, feature: 'TIMELINE', handling: 'DROPPED', note: 'EyeBlink curve has no Animator track and is not written' });
      } else if (curve.target.kind === 'lipSync') {
        losses.push({ clipId: clip.id, feature: 'TIMELINE', handling: 'DROPPED', note: 'LipSync curve has no Animator track and is not written' });
      }
    }
    const camTrack = findCameraTrackForClip(project, clip.id);
    if (camTrack && camTrack.keyframes.length > 1) {
      losses.push({
        clipId: clip.id,
        feature: 'TIMELINE',
        handling: 'DROPPED',
        note: `Camera "${camTrack.name}" (${camTrack.id}) has ${camTrack.keyframes.length} keyframes: initial framing is written to CImageCanvas/VisualDefault; animated camera stays in editor MP4 export`,
      });
    }
  }
  for (const ov of project.authoring.physicsBlendOverrides ?? []) {
    if (ov.enabled === false || (ov.mode !== 'override' && ov.mode !== 'physics_only')) {
      losses.push({
        clipId: ov.clipId ?? '*',
        feature: 'TIMELINE',
        handling: 'DROPPED',
        note: `PHYSICS_BLEND_MODE_APPROXIMATED: physics group ${ov.groupId} uses ${ov.enabled === false ? 'disabled' : ov.mode}; Cubism Animator cannot execute editor blend overrides natively — consider bake_physics before export`,
      });
    }
  }
  return losses;
}

/**
 * 将工程中的 `clips` 编码为关联 `modelFileName` 的 `.can3` CAFF 字节流。
 *
 * 若工程没有任何可写入 Animator 轨道的有效曲线，返回 `null`（与 Can3.kt 语义一致）。
 */
export function writeCan3(
  project: Live2dProject,
  modelFileName: string,
  partGuids: Readonly<Record<string, string>> = {},
  opts?: Can3WriteOptions,
): Uint8Array | null {
  const baseName = normalizeBaseName(modelFileName);
  const paramIds = new Set(project.parameters.map((p) => p.id));
  const partIds = new Set(project.parts.map((p) => p.id));
  const scenes: Can3Scene[] = [];
  for (const clip of project.clips) {
    const built = buildScene(project, clip, baseName, paramIds, partIds);
    if (built) scenes.push(built);
  }
  if (scenes.length === 0) return null;

  const root = new Can3DocumentBuilder(project, baseName, partGuids).build(scenes, resolveFileFormatVersion(project, opts));
  const bodyParts: string[] = [];
  root.write(bodyParts);
  const xmlText = buildPrologue(root) + bodyParts.join('');

  return writeCaff({
    archiveVersion: [0, 0, 0],
    formatIdentifier: '----',
    formatVersion: [0, 0, 0],
    obfuscateKey: opts?.obfuscateKey ?? DEFAULT_OBFUSCATE_KEY,
    preview: { imageType: CAFF_IMAGE_TYPE_NONE, colorType: CAFF_COLOR_TYPE_NONE, width: 0, height: 0, png: null },
    entries: [{
      path: 'main.xml', tag: 'main_xml', content: TEXT_ENCODER.encode(xmlText),
      compression: 'fast', obfuscated: true,
    }],
  });
}
