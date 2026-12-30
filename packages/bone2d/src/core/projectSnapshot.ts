/**
 * External Spine 4.2 snapshot serialization and idempotent, non-destructive PSD layer sync (`lyid`).
 *
 * - Initial sync into an empty project establishes a foot-centered Y-up Spine coordinate system
 *   (canvas bottom-center -> world origin (0, 0)), creates slots and Region attachments in order,
 *   and records each layer's `lyid` in `assetMap`.
 * - Subsequent syncs match layers strictly by stable `lyid`:
 *   * Existing bound images update dimensions and world center offsets via `fitRegion` on Region
 *     attachments and border-expansion UV compensation on Mesh attachments without altering bones,
 *     weights, constraints, or animations.
 *   * Newly added PSD layers are placed only into `assetMap` and `project.images` as an unbound
 *     candidate pool (`unboundNewLayers`) without disrupting existing slot draw order.
 *   * Layers deleted upstream never force-delete downstream bound slots or attachments.
 */
import { freshName } from './edit';
import { uid, uniqueName } from './ids';
import { baseOf, cleanImageName } from './images';
import { findAlternates } from './import/alternates';
import { blendOf, layerCenter } from './import/psd';
import { fitRegion } from './import/psdSync';
import type { BlendMode, ImageRef, Project, RegionAttachment, RGBA, SkeletonDoc } from './model';
import { newBone, newSkin, newSlot } from './model';
import { compileSkeleton, createSkeleton } from './skeleton';

/** One layer entry delivered by upstream PsdDocStore / decompose pipeline. */
export interface PsdSyncLayerInput {
  lyid: number;
  name: string;
  assetId: string;
  blobHash?: string;
  imageUrl: string;
  left: number;
  top: number;
  width: number;
  height: number;
  opacity?: number;
  visible?: boolean;
  blendMode?: string;
  groupPath?: string[];
}

/** Layer manifest produced from PsdDocStore for initial import or incremental revision sync. */
export interface PsdSyncManifest {
  canvas: { width: number; height: number };
  revision: string;
  layers: PsdSyncLayerInput[];
}

/** Single entry in ExternalProjectSnapshot.assetMap keyed by project image name. */
export interface AssetMapEntry {
  assetId: string;
  filename: string;
  lyid?: number;
  blobHash?: string;
  imageUrl?: string;
  width: number;
  height: number;
  left?: number;
  top?: number;
}

/** Portable on-disk snapshot persisted by live2d-agent (`spine-editor/project.json`). */
export interface ExternalProjectSnapshot {
  format: 'spine-editor';
  version: 1;
  spineTarget: '4.2';
  project: Project;
  assetMap: Record<string, AssetMapEntry>;
  psdRevision?: string;
  updatedAt: string;
}

/** Result of applying a PSD manifest onto a project and assetMap. */
export interface PsdSyncResult {
  project: Project;
  assetMap: ExternalProjectSnapshot['assetMap'];
  addedLayers: string[];
  updatedLayers: string[];
  unboundNewLayers: string[];
}

/** Clones plain objects, arrays, and typed arrays safely even when inputs contain Immer drafts. */
function safeClone<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (ArrayBuffer.isView(value)) {
    const TypedArrayCtor = value.constructor as new (src: ArrayBufferView) => typeof value;
    return new TypedArrayCtor(value) as T;
  }
  if (Array.isArray(value)) return value.map((item) => safeClone(item)) as unknown as T;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v !== undefined) out[k] = safeClone(v);
  }
  return out as T;
}

const clamp01 = (v: number): number => (Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 1);

function toLayerBlendMode(raw?: string): BlendMode {
  if (!raw) return 'normal';
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'additive' || normalized === 'linear dodge' || normalized === 'add') return 'additive';
  if (normalized === 'multiply') return 'multiply';
  if (normalized === 'screen') return 'screen';
  return blendOf(raw);
}

function buildLayerImageName(layer: PsdSyncLayerInput, takenNames: Set<string>): string {
  const parts = [...(layer.groupPath ?? []), layer.name].map((p) => cleanImageName(p)).filter(Boolean);
  const rawBase = cleanImageName(parts.join('/')) || `layer_${layer.lyid}`;
  const chosen = uniqueName(rawBase, takenNames);
  takenNames.add(chosen);
  return chosen;
}

function createExternalImageRef(
  name: string,
  layer: PsdSyncLayerInput,
  psdCenter?: [number, number],
): ImageRef {
  return {
    id: uid(),
    name,
    width: layer.width,
    height: layer.height,
    psd: psdCenter,
    rev: 1,
  };
}

function isIdentityBone(bone: NonNullable<ReturnType<ReturnType<typeof createSkeleton>['boneById']>>): boolean {
  const d = bone.data;
  return (
    !bone.parent &&
    d.x === 0 &&
    d.y === 0 &&
    d.rotation === 0 &&
    d.scaleX === 1 &&
    d.scaleY === 1 &&
    d.shearX === 0 &&
    d.shearY === 0
  );
}

function worldDeltaToBoneLocal(
  skeleton: ReturnType<typeof createSkeleton>,
  boneId: string,
  dxWorld: number,
  dyWorld: number,
): [number, number] {
  const bone = skeleton.boneById(boneId);
  if (!bone || isIdentityBone(bone)) return [dxWorld, dyWorld];
  const det = bone.a * bone.d - bone.b * bone.c;
  if (Math.abs(det) <= 1e-9) return [dxWorld, dyWorld];
  return [(bone.d * dxWorld - bone.b * dyWorld) / det, (bone.a * dyWorld - bone.c * dxWorld) / det];
}

function worldPointToBoneLocal(
  skeleton: ReturnType<typeof createSkeleton>,
  boneId: string,
  wx: number,
  wy: number,
): [number, number] {
  const bone = skeleton.boneById(boneId);
  if (!bone || isIdentityBone(bone)) return [wx, wy];
  return bone.worldToLocal(wx, wy);
}

function compensateMeshUvs(
  uvs: number[],
  oldBox: { left: number; top: number; width: number; height: number },
  newBox: { left: number; top: number; width: number; height: number },
) {
  const invNewW = newBox.width > 0 ? 1 / newBox.width : 0;
  const invNewH = newBox.height > 0 ? 1 / newBox.height : 0;
  for (let i = 0; i + 1 < uvs.length; i += 2) {
    const px = oldBox.left + uvs[i]! * oldBox.width;
    const py = oldBox.top + uvs[i + 1]! * oldBox.height;
    uvs[i] = (px - newBox.left) * invNewW;
    uvs[i + 1] = (py - newBox.top) * invNewH;
  }
}

function ensureSkeletonRootAndSkin(doc: SkeletonDoc): { rootBoneId: string; defaultSkinId: string } {
  if (doc.bones.length === 0) {
    doc.bones.push(newBone({ name: 'root', parent: null, x: 0, y: 0 }));
  }
  if (doc.skins.length === 0) {
    doc.skins.push(newSkin('default'));
  }
  return { rootBoneId: doc.bones[0]!.id, defaultSkinId: doc.skins[0]!.id };
}

export interface AlternateLayerCandidate {
  name: string;
  left: number;
  top: number;
  width: number;
  height: number;
  groupPath?: string[];
}

export interface MatchedAlternate<L> {
  layer: L;
  attachmentName: string;
}

const ALT_CONTAINER_GROUP_RE = /^(?:alternates?|variants?|alts?|expressions?|states?|替换|差分|表情)$/i;

function normalizedLayerPath(layer: AlternateLayerCandidate): string {
  const groups = (layer.groupPath ?? []).filter((g, idx) => !(idx === 0 && ALT_CONTAINER_GROUP_RE.test(g.trim())));
  return [...groups, layer.name].map((s) => cleanImageName(s)).filter(Boolean).join('/');
}

function layerOverlapArea(a: AlternateLayerCandidate, b: AlternateLayerCandidate): number {
  const ox = Math.max(0, Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left));
  const oy = Math.max(0, Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top));
  return ox * oy;
}

/**
 * Matches hidden alternate layers (such as closed eyes, mouth shapes, or Spine `alternates/eye_eye-surprised`
 * prefix pairs) back to their overlapping visible owner layer so slots carry switchable attachments.
 */
export function matchAlternateLayers<L extends AlternateLayerCandidate>(
  visible: readonly L[],
  hidden: readonly L[],
): Map<L, MatchedAlternate<L>[]> {
  const result = new Map<L, MatchedAlternate<L>[]>();
  if (!visible.length || !hidden.length) return result;

  const visWrapped = visible.map((orig) => ({
    orig,
    name: normalizedLayerPath(orig),
    left: orig.left,
    top: orig.top,
    width: orig.width,
    height: orig.height,
  }));
  const hidWrapped = hidden.map((orig) => ({
    orig,
    name: normalizedLayerPath(orig),
    left: orig.left,
    top: orig.top,
    width: orig.width,
    height: orig.height,
  }));

  const matchedHidden = new Set<L>();
  const firstPass = findAlternates(visWrapped, hidWrapped);
  for (const [visItem, list] of firstPass.entries()) {
    const out: MatchedAlternate<L>[] = [];
    for (const hItem of list) {
      matchedHidden.add(hItem.orig);
      const leaf = cleanImageName(hItem.orig.name) || baseOf(hItem.name) || 'alt';
      out.push({ layer: hItem.orig, attachmentName: leaf });
    }
    if (out.length) result.set(visItem.orig, out);
  }

  // Second pass: Spine `<visiblePrefix>_<variantName>` (or `-`) naming with bounding-box overlap.
  const visSortedByPrefixLen = visible
    .map((v) => ({ layer: v, key: cleanImageName(v.name).toLowerCase() }))
    .filter((v) => v.key.length > 0)
    .sort((a, b) => b.key.length - a.key.length);

  for (const h of hidden) {
    if (matchedHidden.has(h)) continue;
    const rawLeaf = cleanImageName(h.name);
    const lowerLeaf = rawLeaf.toLowerCase();
    let bestOwner: L | null = null;
    let bestArea = 0;
    let bestAttName = rawLeaf;

    for (const { layer: v, key: vKey } of visSortedByPrefixLen) {
      let sepLen = 0;
      if (lowerLeaf.startsWith(`${vKey}_`)) sepLen = vKey.length + 1;
      else if (lowerLeaf.startsWith(`${vKey}-`)) sepLen = vKey.length + 1;
      if (sepLen === 0) continue;

      const area = layerOverlapArea(v, h);
      if (area <= 0) continue;
      if (area > bestArea) {
        bestArea = area;
        bestOwner = v;
        const suffix = rawLeaf.slice(sepLen).trim();
        bestAttName = suffix || rawLeaf;
      }
    }

    if (bestOwner) {
      matchedHidden.add(h);
      const list = result.get(bestOwner) ?? [];
      list.push({ layer: h, attachmentName: bestAttName });
      result.set(bestOwner, list);
    }
  }

  return result;
}

function applyInitialSync(
  nextProject: Project,
  nextAssetMap: ExternalProjectSnapshot['assetMap'],
  manifest: PsdSyncManifest,
  takenImageNames: Set<string>,
): PsdSyncResult {
  const doc = nextProject.skeleton;
  const { rootBoneId } = ensureSkeletonRootAndSkin(doc);
  const skin = doc.skins[0]!;
  const compiled = compileSkeleton(doc);
  const skeleton = createSkeleton(compiled, null);
  skeleton.setToSetupPose();
  skeleton.updateWorldTransform();

  const visibleLayers = manifest.layers.filter((l) => l.visible !== false);
  const hiddenLayers = manifest.layers.filter((l) => l.visible === false);
  const matchedAlts = matchAlternateLayers(visibleLayers, hiddenLayers);
  const hiddenAsAlt = new Map<PsdSyncLayerInput, { owner: PsdSyncLayerInput; attachmentName: string }>();
  for (const [owner, alts] of matchedAlts.entries()) {
    for (const item of alts) {
      hiddenAsAlt.set(item.layer, { owner, attachmentName: item.attachmentName });
    }
  }

  const addedLayers: string[] = [];
  const slotByVisible = new Map<PsdSyncLayerInput, { slotId: string; takenAttNames: Set<string> }>();
  const pendingAltMeta = new Map<PsdSyncLayerInput, { imageName: string; layer: PsdSyncLayerInput }>();

  for (const layer of manifest.layers) {
    const imageName = buildLayerImageName(layer, takenImageNames);
    const [wx, wy] = layerCenter(manifest.canvas, layer);

    nextProject.images.push(createExternalImageRef(imageName, layer, [wx, wy]));
    nextAssetMap[imageName] = {
      assetId: layer.assetId,
      filename: `${imageName}.png`,
      lyid: layer.lyid,
      ...(layer.blobHash ? { blobHash: layer.blobHash } : {}),
      ...(layer.imageUrl ? { imageUrl: layer.imageUrl } : {}),
      width: layer.width,
      height: layer.height,
      left: layer.left,
      top: layer.top,
    };
    addedLayers.push(imageName);

    if (hiddenAsAlt.has(layer)) {
      pendingAltMeta.set(layer, { imageName, layer });
      continue;
    }

    const slotName = freshName(layer.name.trim() || baseOf(imageName) || `slot_${layer.lyid}`, doc.slots);
    const attName = baseOf(imageName) || slotName;
    const [lx, ly] = worldPointToBoneLocal(skeleton, rootBoneId, wx, wy);

    const alpha = clamp01(layer.opacity ?? 1);
    const color: RGBA = [1, 1, 1, alpha];
    const attachment: RegionAttachment = {
      type: 'region',
      name: attName,
      path: imageName,
      x: lx,
      y: ly,
      rotation: 0,
      scaleX: 1,
      scaleY: 1,
      width: layer.width,
      height: layer.height,
      color,
    };

    const slot = newSlot({
      name: slotName,
      bone: rootBoneId,
      blend: toLayerBlendMode(layer.blendMode),
      attachment: layer.visible === false ? null : attName,
    });
    doc.slots.push(slot);
    (skin.attachments[slot.id] ??= {})[attName] = attachment;
    if (layer.visible !== false) {
      slotByVisible.set(layer, { slotId: slot.id, takenAttNames: new Set([attName]) });
    }
  }

  for (const [owner, alts] of matchedAlts.entries()) {
    const slotInfo = slotByVisible.get(owner);
    if (!slotInfo) continue;
    const bag = (skin.attachments[slotInfo.slotId] ??= {});
    for (const item of alts) {
      const meta = pendingAltMeta.get(item.layer);
      if (!meta) continue;
      const altAttName = uniqueName(item.attachmentName || baseOf(meta.imageName) || 'alt', slotInfo.takenAttNames);
      slotInfo.takenAttNames.add(altAttName);
      const [wx, wy] = layerCenter(manifest.canvas, meta.layer);
      const [lx, ly] = worldPointToBoneLocal(skeleton, rootBoneId, wx, wy);
      bag[altAttName] = {
        type: 'region',
        name: altAttName,
        path: meta.imageName,
        x: lx,
        y: ly,
        rotation: 0,
        scaleX: 1,
        scaleY: 1,
        width: meta.layer.width,
        height: meta.layer.height,
        color: [1, 1, 1, clamp01(meta.layer.opacity ?? 1)],
      };
    }
  }

  return {
    project: nextProject,
    assetMap: nextAssetMap,
    addedLayers,
    updatedLayers: [],
    unboundNewLayers: [],
  };
}

/**
 * Serializes a Bone-2D Project and asset mapping into an ExternalProjectSnapshot targeting Spine 4.2.
 */
export function serializeProjectSnapshot(
  project: Project,
  assetMap: ExternalProjectSnapshot['assetMap'],
  psdRevision?: string,
): ExternalProjectSnapshot {
  const snapshot: ExternalProjectSnapshot = {
    format: 'spine-editor',
    version: 1,
    spineTarget: '4.2',
    project: safeClone(project),
    assetMap: safeClone(assetMap),
    updatedAt: new Date().toISOString(),
  };
  if (psdRevision !== undefined) snapshot.psdRevision = psdRevision;
  return snapshot;
}

/**
 * Applies a PsdSyncManifest to a project and its assetMap:
 * - On an empty project, builds foot-centered Y-up slots and Region attachments in order.
 * - On an already synced/rigged project, idempotently updates matched `lyid` layers without
 *   touching bones, weights, constraints, or animations, places new layers in the candidate pool,
 *   and preserves downstream slots even when layers are deleted upstream.
 */
export function applyPsdSyncToProject(
  project: Project,
  existingAssetMap: ExternalProjectSnapshot['assetMap'],
  manifest: PsdSyncManifest,
): PsdSyncResult {
  const nextProject = safeClone(project);
  const nextAssetMap = safeClone(existingAssetMap);
  const doc = nextProject.skeleton;

  const takenImageNames = new Set<string>([
    ...nextProject.images.map((img) => img.name),
    ...Object.keys(nextAssetMap),
  ]);

  const hasExistingAttachments = Object.values(doc.skins[0]?.attachments ?? {}).some((bag) => Object.keys(bag).length > 0);
  const isInitial = Object.keys(nextAssetMap).length === 0 && doc.slots.length === 0 && !hasExistingAttachments;

  if (isInitial) {
    return applyInitialSync(nextProject, nextAssetMap, manifest, takenImageNames);
  }

  const byLyid = new Map<number, { key: string; entry: AssetMapEntry }>();
  for (const [key, entry] of Object.entries(nextAssetMap)) {
    if (typeof entry.lyid === 'number') byLyid.set(entry.lyid, { key, entry });
  }

  const docs: SkeletonDoc[] = [doc, ...(nextProject.others ?? [])];
  const compiledByDoc = docs.map((d) => {
    const skel = createSkeleton(compileSkeleton(d), null);
    skel.setToSetupPose();
    skel.updateWorldTransform();
    return { doc: d, skeleton: skel, slotBone: new Map(d.slots.map((s) => [s.id, s.bone] as const)) };
  });

  const updatedLayers: string[] = [];
  const unboundNewLayers: string[] = [];

  for (const layer of manifest.layers) {
    const matched = byLyid.get(layer.lyid);
    const layerWorldCenter = layerCenter(manifest.canvas, layer);
    if (!matched) {
      const candidateName = buildLayerImageName(layer, takenImageNames);
      nextProject.images.push(createExternalImageRef(candidateName, layer, layerWorldCenter));
      nextAssetMap[candidateName] = {
        assetId: layer.assetId,
        filename: `${candidateName}.png`,
        lyid: layer.lyid,
        ...(layer.blobHash ? { blobHash: layer.blobHash } : {}),
        ...(layer.imageUrl ? { imageUrl: layer.imageUrl } : {}),
        width: layer.width,
        height: layer.height,
        left: layer.left,
        top: layer.top,
      };
      unboundNewLayers.push(candidateName);
      continue;
    }

    const { key, entry } = matched;
    const oldW = entry.width;
    const oldH = entry.height;
    const hasOldLeftTop = typeof entry.left === 'number' && typeof entry.top === 'number';
    const existingImg = nextProject.images.find((img) => img.name === key);

    const oldCenter: [number, number] = hasOldLeftTop
      ? layerCenter(manifest.canvas, { left: entry.left!, top: entry.top!, width: oldW, height: oldH })
      : existingImg?.psd
        ? existingImg.psd
        : layerWorldCenter;
    const oldLeft = hasOldLeftTop
      ? entry.left!
      : manifest.canvas.width / 2 + oldCenter[0] - oldW / 2;
    const oldTop = hasOldLeftTop
      ? entry.top!
      : manifest.canvas.height - oldCenter[1] - oldH / 2;

    const hasOldCenter = hasOldLeftTop || Boolean(existingImg?.psd);
    const sizeChanged = Math.abs(layer.width - oldW) > 1e-6 || Math.abs(layer.height - oldH) > 1e-6;
    const posChanged =
      hasOldCenter &&
      (Math.abs(layerWorldCenter[0] - oldCenter[0]) > 1e-6 || Math.abs(layerWorldCenter[1] - oldCenter[1]) > 1e-6);
    const assetChanged =
      entry.assetId !== layer.assetId ||
      entry.blobHash !== layer.blobHash ||
      entry.imageUrl !== layer.imageUrl;

    if (!sizeChanged && !posChanged && !assetChanged) continue;

    const dwX = layerWorldCenter[0] - oldCenter[0];
    const dwY = layerWorldCenter[1] - oldCenter[1];

    if (sizeChanged || posChanged) {
      for (const ctx of compiledByDoc) {
        for (const skin of ctx.doc.skins) {
          for (const [slotId, bag] of Object.entries(skin.attachments)) {
            const boneId = ctx.slotBone.get(slotId) ?? '';
            const shift = worldDeltaToBoneLocal(ctx.skeleton, boneId, dwX, dwY);
            for (const att of Object.values(bag)) {
              if (att.type === 'region' && att.path === key) {
                const fitted = fitRegion(att, { width: oldW, height: oldH }, { width: layer.width, height: layer.height }, shift);
                att.x = fitted.x;
                att.y = fitted.y;
                att.width = fitted.width;
                att.height = fitted.height;
              } else if (att.type === 'mesh' && att.path === key) {
                compensateMeshUvs(
                  att.uvs,
                  { left: oldLeft, top: oldTop, width: oldW, height: oldH },
                  { left: layer.left, top: layer.top, width: layer.width, height: layer.height },
                );
                att.width = layer.width;
                att.height = layer.height;
              }
            }
          }
        }
      }
    }

    if (existingImg) {
      existingImg.width = layer.width;
      existingImg.height = layer.height;
      existingImg.psd = layerWorldCenter;
      existingImg.rev = (existingImg.rev ?? 0) + 1;
    }

    nextAssetMap[key] = {
      ...entry,
      assetId: layer.assetId,
      ...(layer.blobHash ? { blobHash: layer.blobHash } : {}),
      ...(layer.imageUrl ? { imageUrl: layer.imageUrl } : {}),
      width: layer.width,
      height: layer.height,
      left: layer.left,
      top: layer.top,
    };
    updatedLayers.push(key);
  }

  return {
    project: nextProject,
    assetMap: nextAssetMap,
    addedLayers: [],
    updatedLayers,
    unboundNewLayers,
  };
}
