import { describe, expect, test } from 'bun:test';
import {
  AnimationState,
  AnimationStateData,
  AtlasAttachmentLoader,
  MeshAttachment as SpineMeshAttachment,
  Physics,
  Skeleton,
  SkeletonJson,
  TextureAtlas,
} from 'spine-core-42';
import { packAtlas, premultiplyAlpha, composePage, writeAtlas } from '../packages/bone2d/src/core/export/atlas';
import { makeRegion } from '../packages/bone2d/src/core/export/atlasBuild';
import { exportSpine42Json, validateSpine42Compatibility } from '../packages/bone2d/src/core/export/spine42Json';
import { uid } from '../packages/bone2d/src/core/ids';
import type {
  ClippingAttachment,
  EventDef,
  IkConstraint,
  MeshAttachment,
  PathAttachment,
  Project,
  RegionAttachment,
  SliderConstraint,
} from '../packages/bone2d/src/core/model';
import {
  emptyProject,
  newAnimation,
  newBone,
  newPathConstraint,
  newPhysicsConstraint,
  newSkin,
  newSlot,
  newTransformConstraint,
} from '../packages/bone2d/src/core/model';
import {
  auditAnimationMotion,
  computeAnimationUnionBounds,
} from '../packages/bone2d/src/core/motionAudit';
import {
  applyPsdSyncToProject,
  matchAlternateLayers,
  serializeProjectSnapshot,
  type PsdSyncManifest,
} from '../packages/bone2d/src/core/projectSnapshot';

function solidRgba(w: number, h: number, r: number, g: number, b: number, a: number): Uint8ClampedArray {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = r;
    data[i * 4 + 1] = g;
    data[i * 4 + 2] = b;
    data[i * 4 + 3] = a;
  }
  return data;
}

function buildFullFeatureProject(): { project: Project; textures: Map<string, Uint8ClampedArray> } {
  const project = emptyProject();
  const doc = project.skeleton;
  doc.fps = 30;
  doc.referenceScale = 100;

  const root = doc.bones[0]!;
  const hip = newBone({ name: 'hip', parent: root.id, y: 100, length: 40 });
  const upper = newBone({ name: 'upper_arm', parent: hip.id, x: 20, y: 40, length: 50, rotation: 10 });
  const lower = newBone({ name: 'lower_arm', parent: upper.id, x: 50, length: 45, rotation: -20 });
  const ikTarget = newBone({ name: 'hand_ik_target', parent: root.id, x: 85, y: 125 });
  const ear = newBone({ name: 'ear_follow', parent: hip.id, x: -10, y: 50, length: 30 });
  const ribbon1 = newBone({ name: 'ribbon_1', parent: hip.id, y: 20, length: 40 });
  const ribbon2 = newBone({ name: 'ribbon_2', parent: ribbon1.id, x: 40, length: 40 });
  const hair = newBone({ name: 'hair_physics', parent: hip.id, y: 60, length: 50 });

  doc.bones.push(hip, upper, lower, ikTarget, ear, ribbon1, ribbon2, hair);

  const clipSlot = newSlot({ name: 'clip_mask', bone: hip.id, attachment: 'mask' });
  const torsoSlot = newSlot({ name: 'torso_slot', bone: hip.id, attachment: 'torso' });
  const armSlot = newSlot({ name: 'arm_slot', bone: upper.id, attachment: 'arm_mesh' });
  const pathSlot = newSlot({ name: 'rail_slot', bone: hip.id, attachment: 'rail_path' });
  const hairSlot = newSlot({ name: 'hair_slot', bone: hair.id, attachment: 'hair' });
  doc.slots.push(clipSlot, torsoSlot, armSlot, pathSlot, hairSlot);

  const defaultSkin = doc.skins[0]!;
  const altSkin = newSkin('alt');
  doc.skins.push(altSkin);

  const maskAtt: ClippingAttachment = {
    type: 'clipping',
    name: 'mask',
    end: armSlot.id,
    convex: false,
    inverse: false,
    vertices: [-80, -80, 80, -80, 80, 120, -80, 120],
    weights: null,
    color: [0.8, 0.2, 0.2, 1],
  };

  const torsoAtt: RegionAttachment = {
    type: 'region',
    name: 'torso',
    path: 'parts/torso',
    x: 0,
    y: 20,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    width: 32,
    height: 48,
    color: [1, 1, 1, 1],
  };

  const armMeshAtt: MeshAttachment = {
    type: 'mesh',
    name: 'arm_mesh',
    path: 'parts/arm',
    width: 32,
    height: 16,
    uvs: [0, 0, 1, 0, 1, 1, 0, 1],
    triangles: [0, 1, 2, 0, 2, 3],
    hull: 4,
    edges: [0, 2, 2, 4, 4, 6, 6, 0],
    vertices: [],
    weights: [
      [[upper.id, 0, 8, 1]],
      [
        [upper.id, 50, 8, 0.5],
        [lower.id, 0, 8, 0.5],
      ],
      [
        [upper.id, 50, -8, 0.5],
        [lower.id, 0, -8, 0.5],
      ],
      [[upper.id, 0, -8, 1]],
    ],
    color: [1, 1, 1, 1],
  };

  const altArmLinkedMesh: MeshAttachment = {
    ...armMeshAtt,
    path: 'parts/arm_alt',
    link: { source: 'arm_mesh', slot: null, skin: null, deform: true },
  };

  const railPathAtt: PathAttachment = {
    type: 'path',
    name: 'rail_path',
    closed: false,
    constantSpeed: true,
    vertices: [-10, 0, 0, 0, 10, 0, 70, 20, 80, 20, 90, 20],
    weights: null,
    color: [1, 0.5, 0, 1],
  };

  const hairAtt: RegionAttachment = {
    type: 'region',
    name: 'hair',
    path: 'parts/hair',
    x: 20,
    y: 0,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    width: 24,
    height: 36,
    color: [1, 1, 1, 1],
  };

  defaultSkin.attachments[clipSlot.id] = { mask: maskAtt };
  defaultSkin.attachments[torsoSlot.id] = { torso: torsoAtt };
  defaultSkin.attachments[armSlot.id] = { arm_mesh: armMeshAtt };
  defaultSkin.attachments[pathSlot.id] = { rail_path: railPathAtt };
  defaultSkin.attachments[hairSlot.id] = { hair: hairAtt };

  altSkin.attachments[armSlot.id] = { arm_mesh: altArmLinkedMesh };

  // Constraints: IK (scaleY=uniform), Transform (1:1 rotate+x only), Path, Physics (default 0.5 inertia & 0.85 damping)
  const ikC: IkConstraint = {
    id: uid(),
    type: 'ik',
    name: 'arm_ik',
    bones: [upper.id, lower.id],
    target: ikTarget.id,
    mix: 0.9,
    softness: 4,
    bendPositive: true,
    compress: false,
    stretch: true,
    scaleY: 'uniform',
    skinRequired: false,
  };
  const transformC = newTransformConstraint({
    name: 'ear_follow_tx',
    bones: [ear.id],
    source: upper.id,
    localSource: true,
    localTarget: true,
    additive: true,
    properties: [
      { prop: 'rotate', offset: 0, to: [{ prop: 'rotate', offset: 0, max: 1, scale: 1 }] },
      { prop: 'x', offset: 0, to: [{ prop: 'x', offset: 0, max: 1, scale: 1 }] },
    ],
    offsets: { rotation: 15, x: 5, y: 0, scaleX: 0, scaleY: 0, shearY: 0 },
    mix: { rotate: 0.8, x: 0.5, y: 0, scaleX: 0, scaleY: 0, shearY: 0 },
  });
  const pathC = newPathConstraint({
    name: 'ribbon_path',
    bones: [ribbon1.id, ribbon2.id],
    target: pathSlot.id,
    position: 0.1,
    spacing: 25,
    mix: { rotate: 1, x: 1, y: 0.75 },
  });
  const physicsC = newPhysicsConstraint({
    name: 'hair_sim',
    bone: hair.id,
    x: 1,
    y: 0.5,
    rotate: 20,
    inertia: 0.5,
    damping: 0.85,
    wind: 3,
    gravity: 9.8,
  });
  doc.constraints.push(ikC, transformC, pathC, physicsC);

  const footstep: EventDef = { id: uid(), name: 'step', int: 2, float: 0, string: '' };
  doc.events.push(footstep);

  const anim = newAnimation('walk', 1.0);
  anim.bones[hip.id] = {
    rotate: [
      { time: 0, value: [0], curve: [0.25, 0.1, 0.75, 0.9] },
      { time: 1.0, value: [30] },
    ],
    translate: [
      { time: 0, value: [0, 0] },
      { time: 0.5, value: [12, 8] },
      { time: 1.0, value: [0, 0] },
    ],
  };
  anim.bones[ikTarget.id] = {
    translate: [
      { time: 0, value: [0, 0], curve: [0.4, 0, 0.6, 1] },
      { time: 0.5, value: [10, 20] },
      { time: 1.0, value: [0, 0] },
    ],
  };
  anim.ik[ikC.id] = [
    { time: 0, value: [0.9, 4], bendPositive: true, compress: false, stretch: true },
    { time: 0.5, value: [1, 0], bendPositive: true, compress: false, stretch: true },
  ];
  anim.transform = {
    [transformC.id]: [
      { time: 0, value: [0.8, 0.5, 0.99, 0.77, 0.66, 0.55] },
      { time: 1.0, value: [0.2, 0.1, 0.99, 0.77, 0.66, 0.55] },
    ],
  };
  anim.path = {
    [pathC.id]: {
      position: [
        { time: 0, value: [0.1] },
        { time: 1.0, value: [0.8] },
      ],
    },
  };
  anim.physics = {
    [physicsC.id]: {
      wind: [
        { time: 0, value: [2] },
        { time: 1.0, value: [6] },
      ],
      reset: [{ time: 0, value: [] }],
    },
  };
  anim.deform[defaultSkin.id] = {
    [armSlot.id]: {
      arm_mesh: [
        { time: 0, value: new Array(12).fill(0) },
        { time: 0.5, value: [2, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
      ],
    },
  };
  anim.events.push({ time: 0.5, event: footstep.id, string: 'left' });
  doc.animations.push(anim);

  project.images = [
    { id: uid(), name: 'parts/torso', width: 32, height: 48 },
    { id: uid(), name: 'parts/arm', width: 32, height: 16 },
    { id: uid(), name: 'parts/arm_alt', width: 32, height: 16 },
    { id: uid(), name: 'parts/hair', width: 24, height: 36 },
  ];

  const textures = new Map<string, Uint8ClampedArray>([
    ['parts/torso', solidRgba(32, 48, 200, 100, 50, 255)],
    ['parts/arm', solidRgba(32, 16, 100, 200, 250, 255)],
    ['parts/arm_alt', solidRgba(32, 16, 220, 80, 120, 128)],
    ['parts/hair', solidRgba(24, 36, 40, 80, 220, 255)],
  ]);

  return { project, textures };
}

describe('spine-editor Spine 4.2 export & compatibility', () => {
  test('exports full 4.2 JSON + PMA atlas and runs inside official spine-core-42 runtime', () => {
    const { project, textures } = buildFullFeatureProject();
    expect(validateSpine42Compatibility(project)).toEqual([]);

    const json = exportSpine42Json(project, {
      imagePaths: { 'parts/hair': 'custom/hair_region' },
    }) as Record<string, any>;

    expect(json.skeleton.spine).toBe('4.2.0');
    expect(json.constraints).toBeUndefined();
    expect(json.ik).toHaveLength(1);
    expect(json.ik[0].order).toBe(0);
    expect(json.ik[0].uniform).toBe(true);
    expect(json.ik[0].scaleY).toBeUndefined();

    expect(json.transform).toHaveLength(1);
    expect(json.transform[0].order).toBe(1);
    expect(json.transform[0].target).toBe('upper_arm');
    expect(json.transform[0].source).toBeUndefined();
    expect(json.transform[0].local).toBe(true);
    expect(json.transform[0].relative).toBe(true);
    expect(json.transform[0].mixRotate).toBe(0.8);
    expect(json.transform[0].mixX).toBe(0.5);
    expect(json.transform[0].mixY).toBe(0);
    expect(json.transform[0].mixScaleX).toBe(0);
    expect(json.transform[0].mixScaleY).toBe(0);
    expect(json.transform[0].mixShearY).toBe(0);

    expect(json.path).toHaveLength(1);
    expect(json.path[0].order).toBe(2);
    expect(json.path[0].target).toBe('rail_slot');
    expect(json.path[0].slot).toBeUndefined();

    expect(json.physics).toHaveLength(1);
    expect(json.physics[0].order).toBe(3);
    expect(json.physics[0].inertia).toBe(0.5);
    expect(json.physics[0].damping).toBe(0.85);
    expect(json.physics[0].scaleY).toBeUndefined();

    const walkTxKey0 = json.animations.walk.transform.ear_follow_tx[0];
    expect(walkTxKey0.mixRotate).toBe(0.8);
    expect(walkTxKey0.mixX).toBe(0.5);
    expect(walkTxKey0.mixY).toBe(0);
    expect(walkTxKey0.mixScaleX).toBe(0);

    const altAttachment = json.skins.find((s: any) => s.name === 'alt').attachments.arm_slot.arm_mesh;
    expect(altAttachment.type).toBe('linkedmesh');
    expect(altAttachment.parent).toBe('arm_mesh');
    expect(altAttachment.source).toBeUndefined();
    expect(altAttachment.slot).toBeUndefined();

    // Build Bone-2D atlas with premultiplied alpha = true and path mapping
    const atlasInputs: { name: string; width: number; height: number }[] = [];
    const regionPixels = new Map<string, { data: Uint8ClampedArray }>();
    for (const [imgName, rgba] of textures) {
      const regionName = imgName === 'parts/hair' ? 'custom/hair_region' : imgName;
      const img = project.images.find((i) => i.name === imgName)!;
      const { pixels, input } = makeRegion(regionName, true, img.width, img.height, rgba, false);
      atlasInputs.push(input);
      regionPixels.set(regionName, { data: pixels });
    }
    const pages = packAtlas(atlasInputs, { padding: 2, pot: true });
    expect(pages.length).toBeGreaterThan(0);

    const pageRgba = composePage(pages[0]!, (name) => regionPixels.get(name), 2);
    premultiplyAlpha(pageRgba);
    // Check half-alpha texture ('parts/arm_alt': rgba [220, 80, 120, 128]) was premultiplied cleanly
    const altRegion = pages[0]!.regions.find((r) => r.name === 'parts/arm_alt')!;
    const sampleIdx = (altRegion.y * pages[0]!.width + altRegion.x) * 4;
    expect(pageRgba[sampleIdx]!).toBeLessThan(120);
    expect(pageRgba[sampleIdx + 3]!).toBe(128);

    const atlasText = writeAtlas(pages, (idx) => `character${idx === 0 ? '' : idx + 1}.png`, { pma: true });
    expect(atlasText).toContain('pma:true');

    // Real spine-core-42 runtime verification
    const atlas = new TextureAtlas(atlasText);
    expect(atlas.pages[0]!.pma).toBe(true);
    const loader = new AtlasAttachmentLoader(atlas);
    const reader = new SkeletonJson(loader);
    const skeletonData = reader.readSkeletonData(json);

    expect(skeletonData.version).toBe('4.2.0');
    expect(skeletonData.ikConstraints).toHaveLength(1);
    expect(skeletonData.ikConstraints[0]!.uniform).toBe(true);
    expect(skeletonData.transformConstraints).toHaveLength(1);
    expect(skeletonData.transformConstraints[0]!.local).toBe(true);
    expect(skeletonData.transformConstraints[0]!.relative).toBe(true);
    expect(skeletonData.transformConstraints[0]!.mixY).toBe(0);
    expect(skeletonData.pathConstraints).toHaveLength(1);
    expect(skeletonData.pathConstraints[0]!.target.name).toBe('rail_slot');
    expect(skeletonData.physicsConstraints).toHaveLength(1);
    expect(skeletonData.physicsConstraints[0]!.inertia).toBeCloseTo(0.5, 5);
    expect(skeletonData.physicsConstraints[0]!.damping).toBeCloseTo(0.85, 5);

    const altSkinLoaded = skeletonData.findSkin('alt')!;
    const armSlotIndex = skeletonData.findSlot('arm_slot')!.index;
    const loadedAltMesh = altSkinLoaded.getAttachment(armSlotIndex, 'arm_mesh') as SpineMeshAttachment;
    expect(loadedAltMesh).toBeInstanceOf(SpineMeshAttachment);
    expect(loadedAltMesh.getParentMesh()?.name).toBe('arm_mesh');

    const skeleton = new Skeleton(skeletonData);
    const state = new AnimationState(new AnimationStateData(skeletonData));
    skeleton.setToSetupPose();
    skeleton.updateWorldTransform(Physics.update);

    const baseHipY = skeleton.findBone('hip')!.worldY;
    expect(baseHipY).toBeCloseTo(100, 3);

    state.setAnimation(0, 'walk', false);
    for (const dt of [0.25, 0.25, 0.5]) {
      state.update(dt);
      state.apply(skeleton);
      skeleton.update(dt);
      skeleton.updateWorldTransform(Physics.update);
    }

    const hipBone = skeleton.findBone('hip')!;
    expect(Number.isFinite(hipBone.worldX)).toBe(true);
    expect(Number.isFinite(hipBone.worldY)).toBe(true);
    expect(hipBone.rotation).toBeCloseTo(30, 1);

    const hairBone = skeleton.findBone('hair_physics')!;
    expect(Number.isFinite(hairBone.a)).toBe(true);
    expect(Number.isFinite(hairBone.worldX)).toBe(true);
  });

  test('gates 4.3-only features in strict mode and downgrades cleanly when strict is false', () => {
    const { project, textures } = buildFullFeatureProject();
    const doc = project.skeleton;
    const armSlot = doc.slots.find((s) => s.name === 'arm_slot')!;
    const torsoSlot = doc.slots.find((s) => s.name === 'torso_slot')!;
    const defaultSkin = doc.skins[0]!;
    const hip = doc.bones.find((b) => b.name === 'hip')!;
    const upper = doc.bones.find((b) => b.name === 'upper_arm')!;

    // Add 4.3-only warnings & errors
    const ik = doc.constraints.find((c) => c.type === 'ik')!;
    if (ik.type === 'ik') ik.scaleY = 'volume';
    const phys = doc.constraints.find((c) => c.type === 'physics')!;
    if (phys.type === 'physics') phys.scaleY = 'uniform';
    const tx = doc.constraints.find((c) => c.type === 'transform')!;
    if (tx.type === 'transform') {
      tx.localSource = true;
      tx.localTarget = false;
      tx.clamp = true;
      tx.properties.push({ prop: 'y', offset: 2, to: [{ prop: 'rotate', offset: 0, max: 1, scale: 0.5 }] });
    }

    const mask = defaultSkin.attachments[doc.slots[0]!.id]!.mask as ClippingAttachment;
    mask.inverse = true;
    mask.convex = true;

    // Cross-slot linked mesh
    const crossMesh: MeshAttachment = {
      ...(defaultSkin.attachments[armSlot.id]!.arm_mesh as MeshAttachment),
      name: 'cross_arm',
      link: { source: 'arm_mesh', slot: armSlot.id, skin: null, deform: true },
    };
    defaultSkin.attachments[torsoSlot.id]!.cross_arm = crossMesh;

    // Slider constraint + timeline + drawOrderFolders
    const walkAnim = doc.animations[0]!;
    const slider: SliderConstraint = {
      id: uid(),
      type: 'slider',
      name: 'walk_slider',
      animation: walkAnim.id,
      additive: false,
      loop: false,
      mix: 1,
      time: 0,
      bone: hip.id,
      property: 'x',
      from: 0,
      to: 1,
      scale: 1,
      max: 1,
      local: true,
      skinRequired: false,
    };
    doc.constraints.push(slider);
    walkAnim.slider = { [slider.id]: { time: [{ time: 0, value: [0] }, { time: 1, value: [1] }] } };
    doc.drawOrderFolders = [{ id: uid(), name: 'grp', slots: [torsoSlot.id, armSlot.id] }];
    walkAnim.drawOrderFolder = { [doc.drawOrderFolders[0]!.id]: [{ time: 0, order: [armSlot.id, torsoSlot.id] }] };
    upper.x = upper.x; // keep ref used

    const issues = validateSpine42Compatibility(project);
    const codes = new Set(issues.map((i) => i.code));
    expect(codes.has('SLIDER_CONSTRAINT')).toBe(true);
    expect(codes.has('SLIDER_TIMELINE')).toBe(true);
    expect(codes.has('DRAW_ORDER_FOLDER')).toBe(true);
    expect(codes.has('CLIPPING_INVERSE')).toBe(true);
    expect(codes.has('CLIPPING_CONVEX')).toBe(true);
    expect(codes.has('LINKED_MESH_CROSS_SLOT')).toBe(true);
    expect(codes.has('TRANSFORM_CROSS_PROPERTY')).toBe(true);
    expect(codes.has('TRANSFORM_SPLIT_LOCAL')).toBe(true);

    expect(issues.find((i) => i.code === 'IK_SCALE_Y_VOLUME')?.severity).toBe('warning');
    expect(issues.find((i) => i.code === 'PHYSICS_SCALE_Y')?.severity).toBe('warning');
    expect(issues.find((i) => i.code === 'TRANSFORM_CLAMP')?.severity).toBe('warning');

    expect(() => exportSpine42Json(project)).toThrow(/SLIDER_CONSTRAINT/);
    expect(() => exportSpine42Json(project, { strict: true })).toThrow();

    const downgraded = exportSpine42Json(project, { strict: false }) as Record<string, any>;
    expect(downgraded.skeleton.spine).toBe('4.2.0');
    expect(downgraded.animations.walk.slider).toBeUndefined();
    expect(downgraded.animations.walk.drawOrderFolder).toBeUndefined();
    const maskOut = downgraded.skins[0].attachments.clip_mask.mask;
    expect(maskOut.inverse).toBeUndefined();
    expect(maskOut.convex).toBeUndefined();
    const crossOut = downgraded.skins[0].attachments.torso_slot.cross_arm;
    expect(crossOut.type).toBe('mesh');
    expect(crossOut.parent).toBeUndefined();

    // Confirm downgraded JSON still loads cleanly into spine-core-42
    const atlasInputs = [...textures].map(([name, rgba]) => {
      const img = project.images.find((i) => i.name === name)!;
      return makeRegion(name, true, img.width, img.height, rgba, false).input;
    });
    const pages = packAtlas(atlasInputs, { padding: 2, pot: true });
    const atlas = new TextureAtlas(writeAtlas(pages, (i) => `p${i}.png`, { pma: true }));
    const skeletonData = new SkeletonJson(new AtlasAttachmentLoader(atlas)).readSkeletonData(downgraded);
    expect(skeletonData.bones.length).toBeGreaterThan(0);
  });
});

describe('projectSnapshot & lyid non-destructive PSD sync', () => {
  test('initial sync sets foot-centered Y-up coords, secondary sync preserves rigs and compensates mesh UVs', () => {
    const base = emptyProject('hero');
    const manifestV1: PsdSyncManifest = {
      canvas: { width: 1000, height: 1200 },
      revision: 'rev-1',
      layers: [
        {
          lyid: 101,
          name: 'body',
          assetId: 'asset-body-v1',
          imageUrl: '/api/images/asset-body-v1',
          left: 400,
          top: 300,
          width: 200,
          height: 400,
          opacity: 1,
          visible: true,
        },
        {
          lyid: 102,
          name: 'head',
          groupPath: ['face'],
          assetId: 'asset-head-v1',
          imageUrl: '/api/images/asset-head-v1',
          left: 450,
          top: 100,
          width: 100,
          height: 200,
          opacity: 0.75,
          blendMode: 'additive',
          visible: true,
        },
        {
          lyid: 103,
          name: 'glasses',
          assetId: 'asset-glasses-v1',
          imageUrl: '/api/images/asset-glasses-v1',
          left: 470,
          top: 140,
          width: 60,
          height: 30,
          visible: false,
        },
      ],
    };

    const first = applyPsdSyncToProject(base, {}, manifestV1);
    expect(first.addedLayers).toEqual(['body', 'face/head', 'glasses']);
    expect(first.updatedLayers).toEqual([]);
    expect(first.unboundNewLayers).toEqual([]);

    const doc1 = first.project.skeleton;
    expect(doc1.slots.map((s) => s.name)).toEqual(['body', 'head', 'glasses']);
    expect(doc1.slots[1]!.blend).toBe('additive');
    expect(doc1.slots[2]!.attachment).toBeNull();

    const skin1 = doc1.skins[0]!;
    const bodyAtt = skin1.attachments[doc1.slots[0]!.id]!.body as RegionAttachment;
    const headAtt = skin1.attachments[doc1.slots[1]!.id]!.head as RegionAttachment;
    // Foot-centered Y-up: body center (500, 500) -> (0, 700), head center (500, 200) -> (0, 1000)
    expect(bodyAtt.x).toBeCloseTo(0, 5);
    expect(bodyAtt.y).toBeCloseTo(700, 5);
    expect(headAtt.x).toBeCloseTo(0, 5);
    expect(headAtt.y).toBeCloseTo(1000, 5);
    expect(headAtt.color[3]).toBeCloseTo(0.75, 5);
    expect(first.assetMap['face/head']?.lyid).toBe(102);
    expect(first.assetMap['face/head']?.imageUrl).toBe('/api/images/asset-head-v1');

    const snapshot = serializeProjectSnapshot(first.project, first.assetMap, 'rev-1');
    expect(snapshot.format).toBe('spine-editor');
    expect(snapshot.version).toBe(1);
    expect(snapshot.spineTarget).toBe('4.2');
    expect(snapshot.psdRevision).toBe('rev-1');

    // Rig the synced project: bind head bone (rotated 90deg), convert body to weighted mesh, add IK & animation
    const doc = first.project.skeleton;
    const root = doc.bones[0]!;
    const headBone = newBone({ name: 'head_ctrl', parent: root.id, x: 0, y: 900, rotation: 90 });
    doc.bones.push(headBone);
    const bodySlot = doc.slots[0]!;
    const headSlot = doc.slots[1]!;
    headSlot.bone = headBone.id;
    // At bone (0, 900) rot 90deg: world (0, 1000) -> local (100, 0)
    (doc.skins[0]!.attachments[headSlot.id]!.head as RegionAttachment).x = 100;
    (doc.skins[0]!.attachments[headSlot.id]!.head as RegionAttachment).y = 0;

    const weightedBodyMesh: MeshAttachment = {
      type: 'mesh',
      name: 'body',
      path: 'body',
      width: 200,
      height: 400,
      uvs: [0, 0, 1, 0, 1, 1, 0, 1],
      triangles: [0, 1, 2, 0, 2, 3],
      hull: 4,
      edges: [0, 2, 2, 4, 4, 6, 6, 0],
      vertices: [],
      weights: [
        [[root.id, -100, 900, 1]],
        [[root.id, 100, 900, 1]],
        [[root.id, 100, 500, 1]],
        [[root.id, -100, 500, 1]],
      ],
      color: [1, 1, 1, 1],
    };
    doc.skins[0]!.attachments[bodySlot.id]!.body = weightedBodyMesh;

    const idleAnim = newAnimation('idle', 0.8);
    idleAnim.bones[headBone.id] = {
      rotate: [
        { time: 0, value: [0] },
        { time: 0.8, value: [15] },
      ],
    };
    doc.animations.push(idleAnim);

    // Secondary PSD revision:
    // - lyid 101 (body mesh) expands canvas rect: left 400->380 (-20), top 300->290 (-10), width 200->250, height 400->450
    // - lyid 102 (head region on 90deg rotated bone) moves up 20px (top 100->80) and grows height 200->240 (center moves up world +0? wait: center y = 80+120=200 -> 100+100=200? Let's shift height 220 so center shifts up 10px!)
    // - lyid 103 (glasses) deleted upstream -> must stay intact downstream!
    // - lyid 104 (hat) newly added -> goes only to assetMap + unboundNewLayers!
    const manifestV2: PsdSyncManifest = {
      canvas: { width: 1000, height: 1200 },
      revision: 'rev-2',
      layers: [
        {
          lyid: 101,
          name: 'body',
          assetId: 'asset-body-v2',
          imageUrl: '/api/images/asset-body-v2',
          left: 380,
          top: 290,
          width: 250,
          height: 450,
        },
        {
          lyid: 102,
          name: 'head',
          groupPath: ['face'],
          assetId: 'asset-head-v2',
          imageUrl: '/api/images/asset-head-v2',
          left: 450,
          top: 80,
          width: 100,
          height: 220,
        },
        {
          lyid: 104,
          name: 'hat',
          assetId: 'asset-hat-v1',
          imageUrl: '/api/images/asset-hat-v1',
          left: 440,
          top: 40,
          width: 120,
          height: 80,
        },
      ],
    };

    const second = applyPsdSyncToProject(first.project, first.assetMap, manifestV2);
    expect(second.addedLayers).toEqual([]);
    expect(second.updatedLayers).toEqual(['body', 'face/head']);
    expect(second.unboundNewLayers).toEqual(['hat']);

    const doc2 = second.project.skeleton;
    // Bones, animations, draw order, and upstream-deleted 'glasses' slot are strictly preserved
    expect(doc2.bones.map((b) => b.name)).toEqual(['root', 'head_ctrl']);
    expect(doc2.slots.map((s) => s.name)).toEqual(['body', 'head', 'glasses']);
    expect(doc2.animations[0]!.bones[headBone.id]!.rotate![1]!.value[0]).toBe(15);
    expect(doc2.skins[0]!.attachments[doc2.slots[2]!.id]!.glasses).toBeDefined();
    expect(second.assetMap.hat?.lyid).toBe(104);
    expect(second.project.images.some((img) => img.name === 'hat')).toBe(true);

    // Weighted mesh UV compensation check:
    // Old corner (0, 0) was pixel (400, 300) -> inside new [380..630] x [290..740] -> nu = 20/250 = 0.08, nv = 10/450 = 1/45
    // Old corner (1, 1) was pixel (600, 700) -> nu = 220/250 = 0.88, nv = 410/450 = 41/45
    const mesh2 = doc2.skins[0]!.attachments[bodySlot.id]!.body as MeshAttachment;
    expect(mesh2.width).toBe(250);
    expect(mesh2.height).toBe(450);
    expect(mesh2.weights).toEqual(weightedBodyMesh.weights);
    expect(mesh2.uvs[0]).toBeCloseTo(20 / 250, 6);
    expect(mesh2.uvs[1]).toBeCloseTo(10 / 450, 6);
    expect(mesh2.uvs[4]).toBeCloseTo(220 / 250, 6);
    expect(mesh2.uvs[5]).toBeCloseTo(410 / 450, 6);

    // Head region center: v1 was (500, 200) -> world y=1000; v2 is (500, 190) -> world y=1010 (+10 world Y)
    // On bone rotated 90deg, +10 world Y corresponds to +10 local X!
    const head2 = doc2.skins[0]!.attachments[headSlot.id]!.head as RegionAttachment;
    expect(head2.height).toBeCloseTo(220, 6);
    expect(head2.x).toBeCloseTo(110, 5);
    expect(head2.y).toBeCloseTo(0, 5);

    // Repeating exact same manifestV2 is strictly idempotent
    const third = applyPsdSyncToProject(second.project, second.assetMap, manifestV2);
    expect(third.addedLayers).toEqual([]);
    expect(third.updatedLayers).toEqual([]);
    expect(third.unboundNewLayers).toEqual([]);
  });

  test('matchAlternateLayers 与 initial sync 自动将 alternates/* 归并到对应槽位且保留未匹配隐藏槽位', () => {
    const visEye = { name: 'eye', left: 196, top: 223, width: 94, height: 84 };
    const visFist = { name: 'front-fist', left: 206, top: 501, width: 80, height: 80 };
    const altEye = { name: 'eye_eye-surprised', groupPath: ['alternates'], left: 196, top: 223, width: 94, height: 84 };
    const altFist = { name: 'front-fist_front-fist-open', groupPath: ['alternates'], left: 205, top: 502, width: 95, height: 88 };
    const unmatched = { name: 'glasses', left: 190, top: 210, width: 110, height: 40 };

    const matched = matchAlternateLayers([visEye, visFist], [altEye, altFist, unmatched]);
    expect(matched.get(visEye)?.map((a) => a.attachmentName)).toEqual(['eye-surprised']);
    expect(matched.get(visFist)?.map((a) => a.attachmentName)).toEqual(['front-fist-open']);

    const manifest: PsdSyncManifest = {
      canvas: { width: 535, height: 796 },
      revision: 'rev-alt',
      layers: [
        { lyid: 1, assetId: 'a1', imageUrl: '/i/a1', ...visEye, visible: true },
        { lyid: 2, assetId: 'a2', imageUrl: '/i/a2', ...visFist, visible: true },
        { lyid: 3, name: 'eye_eye-surprised', groupPath: ['alternates'], assetId: 'a3', imageUrl: '/i/a3', left: 196, top: 223, width: 94, height: 84, visible: false },
        { lyid: 4, name: 'front-fist_front-fist-open', groupPath: ['alternates'], assetId: 'a4', imageUrl: '/i/a4', left: 205, top: 502, width: 95, height: 88, visible: false },
        { lyid: 5, name: 'glasses', assetId: 'a5', imageUrl: '/i/a5', left: 190, top: 210, width: 110, height: 40, visible: false },
      ],
    };

    const synced = applyPsdSyncToProject(emptyProject('alt'), {}, manifest);
    const doc = synced.project.skeleton;
    expect(doc.slots.map((s) => s.name)).toEqual(['eye', 'front-fist', 'glasses']);
    expect(Object.keys(doc.skins[0]!.attachments[doc.slots[0]!.id]!).sort()).toEqual(['eye', 'eye-surprised']);
    expect(Object.keys(doc.skins[0]!.attachments[doc.slots[1]!.id]!).sort()).toEqual(['front-fist', 'front-fist-open']);
    expect(doc.slots[0]!.attachment).toBe('eye');
    expect(doc.slots[2]!.attachment).toBeNull();
  });

  test('computeAnimationUnionBounds 锁定单一相机且 auditAnimationMotion 精准检出穿地、未闭环与僵硬走步', () => {
    const proj = emptyProject('audit-rig');
    const doc = proj.skeleton;
    const root = doc.bones[0]!;
    const hips = newBone({ name: 'hips', parent: root.id, x: 0, y: 150, length: 40, rotation: 90 });
    const torso = newBone({ name: 'torso', parent: hips.id, x: 40, y: 0, length: 90, rotation: 0 });
    const head = newBone({ name: 'head', parent: torso.id, x: 90, y: 0, length: 70, rotation: 0 });
    const arm = newBone({ name: 'upper-arm-front', parent: torso.id, x: 75, y: 0, length: 70, rotation: -180 });
    const footF = newBone({ name: 'foot-front', parent: root.id, x: -20, y: 20, length: 40, rotation: 0 });
    const footB = newBone({ name: 'foot-back', parent: root.id, x: 20, y: 20, length: 40, rotation: 0 });
    doc.bones.push(hips, torso, head, arm, footF, footB);

    const torsoSlot = newSlot({ name: 'torso', bone: torso.id, attachment: 'torso' });
    const footFSlot = newSlot({ name: 'foot_f', bone: footF.id, attachment: 'foot_f' });
    const footBSlot = newSlot({ name: 'foot_b', bone: footB.id, attachment: 'foot_b' });
    doc.slots.push(torsoSlot, footFSlot, footBSlot);
    doc.skins[0]!.attachments[torsoSlot.id] = {
      torso: { type: 'region', name: 'torso', path: 'torso', x: 45, y: 0, rotation: -90, scaleX: 1, scaleY: 1, width: 60, height: 140, color: [1, 1, 1, 1] },
    };
    doc.skins[0]!.attachments[footFSlot.id] = {
      foot_f: { type: 'region', name: 'foot_f', path: 'foot_f', x: 20, y: 0, rotation: 0, scaleX: 1, scaleY: 1, width: 44, height: 40, color: [1, 1, 1, 1] },
    };
    doc.skins[0]!.attachments[footBSlot.id] = {
      foot_b: { type: 'region', name: 'foot_b', path: 'foot_b', x: 20, y: 0, rotation: 0, scaleX: 1, scaleY: 1, width: 44, height: 40, color: [1, 1, 1, 1] },
    };

    // 1) 差动作：锁步等距、小步幅、脚穿地、首尾未闭合、纯线性曲线
    const badWalk = newAnimation('bad_walk', 1.0);
    badWalk.bones[hips.id] = {
      translate: [
        { time: 0, value: [0, 0] },
        { time: 0.25, value: [0, -2] },
        { time: 0.5, value: [0, 0] },
        { time: 0.75, value: [0, -2] },
        { time: 1.0, value: [0, 0] },
      ],
    };
    badWalk.bones[footF.id] = {
      translate: [
        { time: 0, value: [-10, 0] },
        { time: 0.25, value: [0, -18] }, // 穿地 18px
        { time: 0.5, value: [10, 0] },
        { time: 0.75, value: [0, 8] },
        { time: 1.0, value: [2, 0] }, // 首尾未闭合 (diff=12px)
      ],
    };
    badWalk.bones[torso.id] = {
      rotate: [
        { time: 0, value: [-2] },
        { time: 0.25, value: [0] },
        { time: 0.5, value: [-2] },
        { time: 0.75, value: [0] },
        { time: 1.0, value: [-2] },
      ],
    };
    badWalk.bones[arm.id] = {
      rotate: [
        { time: 0, value: [-4] },
        { time: 0.25, value: [0] },
        { time: 0.5, value: [4] },
        { time: 0.75, value: [0] },
        { time: 1.0, value: [-4] },
      ],
    };

    const boundsSummary = computeAnimationUnionBounds(doc, badWalk, { width: 640, height: 640, pad: 48 });
    expect(boundsSummary.groundY).toBeCloseTo(0, 4);
    expect(boundsSummary.unionBounds![1]).toBeLessThan(-10);
    expect(boundsSummary.camera.scale).toBeGreaterThan(0);

    const badMetrics = auditAnimationMotion(doc, badWalk, { motionActivityPct: 1.5 });
    expect(badMetrics.maxGroundPenetrationPx).toBeGreaterThan(10);
    expect(badMetrics.maxLoopTranslateDeltaPx).toBeCloseTo(12, 1);
    expect(badMetrics.warnings.some((w) => w.includes('首尾循环未闭合'))).toBe(true);
    expect(badMetrics.warnings.some((w) => w.includes('脚底穿地'))).toBe(true);
    expect(badMetrics.warnings.some((w) => w.includes('步幅偏窄'))).toBe(true);
    expect(badMetrics.warnings.some((w) => w.includes('同一时间网格'))).toBe(true);

    // 2) 好动作：大步幅、重心弹跳、明显摆臂、错相时间轴、自定义 Bezier、严密闭合与不穿地
    const goodWalk = newAnimation('walk', 1.0);
    const snap = [0.2, 0, 0.4, 1, 0.2, 0, 0.4, 1];
    goodWalk.bones[hips.id] = {
      translate: [
        { time: 0, value: [0, -14], curve: snap },
        { time: 0.125, value: [0, -28], curve: [0.3, 0, 0.4, 1, 0.3, 0, 0.4, 1] },
        { time: 0.25, value: [0, 4], curve: snap },
        { time: 0.5, value: [0, -14], curve: snap },
        { time: 0.625, value: [0, -28], curve: [0.3, 0, 0.4, 1, 0.3, 0, 0.4, 1] },
        { time: 0.75, value: [0, 4], curve: snap },
        { time: 1.0, value: [0, -14] },
      ],
    };
    goodWalk.bones[footF.id] = {
      translate: [
        { time: 0, value: [110, 0], curve: snap },
        { time: 0.35, value: [0, 0], curve: snap },
        { time: 0.55, value: [-110, 40], curve: [0.15, 0.6, 0.5, 1, 0.15, 0.6, 0.5, 1] },
        { time: 0.78, value: [0, 56], curve: snap },
        { time: 1.0, value: [110, 0] },
      ],
    };
    goodWalk.bones[arm.id] = {
      rotate: [
        { time: 0, value: [-38], curve: [0.4, 0, 0.2, 1] },
        { time: 0.55, value: [38], curve: [0.4, 0, 0.2, 1] },
        { time: 1.0, value: [-38] },
      ],
    };
    goodWalk.bones[torso.id] = {
      rotate: [
        { time: 0, value: [-16], curve: [0.2, 0, 0.6, 1] },
        { time: 0.3, value: [-20], curve: [0.2, 0, 0.6, 1] },
        { time: 0.8, value: [-14], curve: [0.2, 0, 0.6, 1] },
        { time: 1.0, value: [-16] },
      ],
    };

    const goodMetrics = auditAnimationMotion(doc, goodWalk, { motionActivityPct: 8.4 });
    expect(goodMetrics.maxGroundPenetrationPx).toBe(0);
    expect(goodMetrics.maxLoopTranslateDeltaPx).toBeLessThan(0.1);
    expect(goodMetrics.maxFootStrideXPx).toBeGreaterThanOrEqual(200);
    expect(goodMetrics.hipsVerticalBouncePx).toBeGreaterThanOrEqual(30);
    expect(goodMetrics.maxArmSwingDeg).toBeGreaterThanOrEqual(70);
    expect(goodMetrics.staggeredPhaseCount).toBeGreaterThanOrEqual(3);
    expect(goodMetrics.warnings).toEqual([]);
  });
});
