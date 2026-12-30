import { expect, test } from "bun:test";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as core42 from "spine-core-42";
import * as core43 from "spine-core-43";
import { cubismSnapshot, spineSnapshot, type SpineSkeleton, type SpineVersion } from "./inspect-snapshot";
import type { CubismModelRef, Live2DRuntimeModule } from "./vendor-types";

interface SpineCoreMod {
  TextureAtlas: new (text: string) => unknown;
  AtlasAttachmentLoader: new (atlas: unknown) => unknown;
  SkeletonJson: new (loader: unknown) => { readSkeletonData(json: unknown): unknown };
  Skeleton: new (data: unknown) => SpineSkeleton & { updateWorldTransform(physics: unknown): void };
  AnimationStateData: new (data: unknown) => unknown;
  AnimationState: new (data: unknown) => {
    setAnimation(track: number, name: string, loop: boolean): void;
    update(dt: number): void;
    apply(skeleton: unknown): void;
  };
  Physics: { update: unknown };
}

/** 使用真实 atlas attachment loader 验证 4.2 / 4.3 两版签名与建模结构快照。 */
async function spineFixture(
  core: SpineCoreMod,
  minor: string,
  configure: (json: Record<string, unknown>) => void = () => {},
) {
  const dir = new URL(`../../test/fixtures/formats/spine-${minor}/`, import.meta.url);
  const atlasText = await Bun.file(new URL("skeleton.atlas", dir)).text();
  const atlas = new core.TextureAtlas(atlasText);
  const parser = new core.SkeletonJson(new core.AtlasAttachmentLoader(atlas));
  const json = await Bun.file(new URL("skeleton.json", dir)).json() as Record<string, unknown>;
  configure(json);
  const data = parser.readSkeletonData(json);
  const skeleton = new core.Skeleton(data);
  const state = new core.AnimationState(new core.AnimationStateData(data));
  state.setAnimation(0, "bend", false);
  state.update(0.5);
  state.apply(skeleton);
  skeleton.updateWorldTransform(core.Physics.update);
  return { skeleton, data };
}

const spineSuites: Array<[SpineVersion, string, SpineCoreMod]> = [
  ["4.2", "42", core42 as unknown as SpineCoreMod],
  ["4.3", "43", core43 as unknown as SpineCoreMod],
];

for (const [version, minor, core] of spineSuites) {
  test(`Spine ${version} 快照覆盖骨骼、插槽、加权网格、链接网格、区域附件、约束与变形动画`, async () => {
    const { skeleton } = await spineFixture(core, minor);
    const snapshot = spineSnapshot(skeleton, version, ["texture.png"], ["/tex.png"]);
    expect(snapshot.format).toBe("spine");
    expect(snapshot.textures).toEqual(["/tex.png"]);
    expect(snapshot.meshes).toHaveLength(1);
    const mesh = snapshot.meshes[0]!;
    [10, 4, 26, 4, 10, 20].forEach((n, i) => expect(mesh.vertices[i]!).toBeCloseTo(n, 5));
    expect(mesh.uvs).toHaveLength(6);
    expect(mesh.texture).toBe(0);

    const byName = (name: string) => snapshot.nodes.find(n => n.name === name);
    expect(byName("joint")?.props).toMatchObject({ "位置 X": 8, "位置 Y": 4, 长度: 16 });
    expect(byName("shape")?.props).toMatchObject({ 当前附件: "triangle", 混合: "正常" });
    expect(byName("triangle")?.props).toMatchObject({ 类型: "网格", 权重: true, 绑定骨骼: "joint", 链接父网格: "无" });
    expect(byName("linked")?.props).toMatchObject({ 类型: "网格", 链接父网格: "triangle" });
    expect(byName("region")?.props).toMatchObject({ 类型: "区域" });
    expect(byName("bend")?.props).toMatchObject({ 网格变形: 1 });

    // 修改 UI 快照数组不影响底层骨架。
    mesh.vertices[0] = 999;
    expect(spineSnapshot(skeleton, version).meshes[0]!.vertices[0]!).toBeCloseTo(10, 5);

    const withIk = await spineFixture(core, minor, json => {
      const ik = { name: "aim", bones: ["joint"], target: "root", mix: 0.5 };
      if (version === "4.2") json.ik = [ik];
      else json.constraints = [{ type: "ik", ...ik }];
    });
    const ikNode = spineSnapshot(withIk.skeleton, version).nodes.find(n => n.name === "aim");
    expect(ikNode?.props).toMatchObject({ 类型: "IK 约束", 骨骼: "joint", 目标: "root" });
  });
}

test("Cubism 快照按 getRenderOrders 升序排列网格并提取部件、蒙版与参数", () => {
  const id = (s: string) => ({ getString: () => s });
  const fake: CubismModelRef = {
    getPartCount: () => 2,
    getPartId: i => id(i === 0 ? "PartRoot" : "PartFace"),
    getPartParentPartIndices: () => new Int32Array([-1, 0]),
    getPartOpacityByIndex: i => (i === 0 ? 1 : 0.8),
    getDrawableCount: () => 2,
    getDrawableId: i => id(i === 0 ? "ArtMeshTop" : "ArtMeshMask"),
    getDrawableParentPartIndex: i => (i === 0 ? 1 : 0),
    getDrawableMasks: () => [new Int32Array([1, 99]), new Int32Array([])],
    getDrawableMaskCounts: () => new Int32Array([1, 0]),
    getRenderOrders: () => new Int32Array([500, 100]),
    getDrawableTextureIndex: () => 0,
    getDrawableVertexCount: () => 3,
    getDrawableVertexIndexCount: () => 3,
    getDrawableVertexIndices: () => new Uint16Array([0, 1, 2, 9]),
    getDrawableVertexPositions: () => new Float32Array([0, 0, 1, 0, 0, 1, 9, 9]),
    getDrawableVertexUvs: () => new Float32Array([0, 0, 1, 0, 0, 1, 9, 9]),
    getDrawableOpacity: () => 1,
    getDrawableDynamicFlagIsVisible: () => true,
    getParameterCount: () => 1,
    getParameterId: () => id("ParamAngleX"),
    getParameterValueByIndex: () => 0,
    getParameterMinimumValue: () => -30,
    getParameterMaximumValue: () => 30,
    getParameterDefaultValue: () => 0,
  };
  const snap = cubismSnapshot(fake, ["/tex0.png"]);
  expect(snap.meshes.map(m => m.nodeId)).toEqual(["drawable:1", "drawable:0"]);
  expect(snap.meshes[0]?.vertices).toHaveLength(6);
  expect(snap.meshes[0]?.triangles).toEqual([0, 1, 2]);
  const top = snap.nodes.find(n => n.name === "ArtMeshTop");
  expect(top?.props).toMatchObject({ 绘制顺序: 500, 剪贴蒙版: "ArtMeshMask" });
  expect(snap.params).toEqual([{ index: 0, id: "ParamAngleX", value: 0, min: -30, max: 30, default: 0 }]);
});

test("本地安装 Cubism Core 与示例模型时可真实求值 OfficialModel 快照与参数变形", async () => {
  const root = resolve(import.meta.dir, "../..");
  const corePath = resolve(root, "web/vendor/live2dcubismcore.min.js");
  const coreFile = Bun.file(corePath);
  const mocFile = Bun.file(resolve(root, "data/example/epsilon_ja/epsilon_free/runtime/Epsilon_free.moc3"));
  const modelFile = Bun.file(resolve(root, "data/example/epsilon_ja/epsilon_free/runtime/Epsilon_free.model3.json"));
  if (!(await coreFile.exists()) || !(await mocFile.exists()) || !(await modelFile.exists())) return;

  if (!Reflect.get(globalThis, "Live2DCubismCore")) {
    const code = await coreFile.text();
    const run = new Function("__dirname", `${code}; return Live2DCubismCore;`);
    Reflect.set(globalThis, "Live2DCubismCore", run(dirname(corePath)));
  }
  const rtFile = resolve(root, "web/vendor/live2d-runtime.js");
  if (!(await Bun.file(rtFile).exists())) return;
  const rtUrl = pathToFileURL(rtFile).href;
  const rt = await import(rtUrl) as Live2DRuntimeModule;
  const release = rt.acquireFramework();
  const model = new rt.OfficialModel();
  try {
    const settingBytes = await modelFile.arrayBuffer();
    const settings = new rt.CubismModelSettingJson(settingBytes, settingBytes.byteLength);
    model.loadModel(await mocFile.arrayBuffer(), true);
    expect(model.valid).toBe(true);
    model.configure(settings);
    model.update(0);

    const before = model.inspectionSnapshot(["/tex.png"]);
    expect(before.format).toBe("live2d");
    expect(before.meshes.length).toBeGreaterThan(10);
    expect(before.params.length).toBeGreaterThan(5);
    expect(before.nodes.some(n => n.kind === "drawable" && n.props["可见"] === true)).toBe(true);

    const angle = before.params.find(p => p.id === "ParamAngleX") ?? before.params[0]!;
    model.setParameter(angle.index, angle.max);
    const moved = model.inspectionSnapshot(["/tex.png"]);
    expect(moved.params[angle.index]?.value).toBeCloseTo(angle.max, 4);

    model.resetParameters();
    const reset = model.inspectionSnapshot(["/tex.png"]);
    expect(reset.params[angle.index]?.value).toBeCloseTo(angle.default, 4);

    const motionBytes = new TextEncoder().encode(JSON.stringify({
      Version: 3,
      Meta: {
        Duration: 2,
        Fps: 30,
        Loop: true,
        AreBeziersRestricted: false,
        CurveCount: 1,
        TotalSegmentCount: 2,
        TotalPointCount: 3,
        UserDataCount: 0,
        TotalUserDataSize: 0,
      },
      Curves: [{ Target: "Parameter", Id: angle.id, Segments: [0, 0, 0, 1, angle.max, 0, 2, angle.min] }],
    }));
    model.addMotion("scrub", motionBytes.buffer);
    model.play("scrub", true, 2);
    expect(model.seek(1)).toBeCloseTo(1, 3);
    const scrubbed = model.inspectionSnapshot(["/tex.png"]);
    expect(scrubbed.params[angle.index]?.value).toBeCloseTo(angle.max, 2);
    expect(model.getActiveParameters()[angle.id]).toBeCloseTo(angle.max, 2);
  } finally {
    model.release();
    release();
  }
});

test("Cubism 快照接入 DisplayInfo 与 authoring.json 后补全变形器、参数分组与原工程隐藏标记", () => {
  const id = (s: string) => ({ getString: () => s });
  const fake: CubismModelRef = {
    getPartCount: () => 2,
    getPartId: i => id(i === 0 ? "PartRoot" : "PartHidden"),
    getPartParentPartIndices: () => new Int32Array([-1, 0]),
    getPartOpacityByIndex: () => 1,
    getDrawableCount: () => 1,
    getDrawableId: () => id("ArtMeshHair"),
    getDrawableParentPartIndex: () => 1,
    getDrawableMasks: () => [new Int32Array([])],
    getDrawableMaskCounts: () => new Int32Array([0]),
    getRenderOrders: () => new Int32Array([500]),
    getDrawableTextureIndex: () => 0,
    getDrawableVertexCount: () => 3,
    getDrawableVertexIndexCount: () => 3,
    getDrawableVertexIndices: () => new Uint16Array([0, 1, 2]),
    getDrawableVertexPositions: () => new Float32Array([0, 0, 1, 0, 0, 1]),
    getDrawableVertexUvs: () => new Float32Array([0, 0, 1, 0, 0, 1]),
    getDrawableOpacity: () => 1,
    getDrawableDynamicFlagIsVisible: () => true,
    getParameterCount: () => 1,
    getParameterId: () => id("ParamHair"),
    getParameterValueByIndex: () => 0,
    getParameterMinimumValue: () => -1,
    getParameterMaximumValue: () => 1,
    getParameterDefaultValue: () => 0,
  };
  const snap = cubismSnapshot(fake, ["/tex0.png"], {
    displayInfo: {
      ParameterGroups: [{ Id: "GrpHair", Name: "头发物理" }],
      Parameters: [{ Id: "ParamHair", Name: "前发摇动", GroupId: "GrpHair" }],
      Parts: [{ Id: "PartHidden", Name: "人" }],
    },
    authoring: {
      parts: [{ id: "PartHidden", name: "人", parentId: "PartRoot", hidden: true }],
      deformers: [{
        id: "D_WARP_1",
        name: "前发弯曲",
        kind: "warp",
        parentId: null,
        partId: "PartHidden",
        visible: true,
        rows: 3,
        cols: 3,
        params: ["ParamHair"],
      }],
      drawables: [{
        id: "ArtMeshHair",
        name: "前发主片",
        partId: "PartHidden",
        deformerId: "D_WARP_1",
        visible: true,
        params: [],
      }],
      parameters: [{
        id: "ParamHair",
        name: "前发摇动",
        group: "头发物理",
        min: -1,
        max: 1,
        default: 0,
        bindings: 4,
      }],
    },
  });
  const partNode = snap.nodes.find(n => n.id === "part:1");
  expect(partNode?.name).toBe("人");
  expect(partNode?.props["原工程隐藏"]).toBe(true);
  const deformerNode = snap.nodes.find(n => n.kind === "deformer");
  expect(deformerNode?.id).toBe("deformer:D_WARP_1");
  expect(deformerNode?.parentId).toBe("part:1");
  expect(deformerNode?.props).toMatchObject({ 类型: "弯曲网格", 网格: "3×3", 绑定参数: "前发摇动" });
  const meshNode = snap.nodes.find(n => n.kind === "drawable");
  expect(meshNode?.name).toBe("前发主片");
  expect(meshNode?.props["所属变形器"]).toBe("前发弯曲");
  expect(meshNode?.props["deformerId"]).toBe("deformer:D_WARP_1");
  expect(snap.params[0]).toEqual({
    index: 0,
    id: "ParamHair",
    name: "前发摇动",
    group: "头发物理",
    bindings: 4,
    value: 0,
    min: -1,
    max: 1,
    default: 0,
  });
});
