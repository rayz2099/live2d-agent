import { createCanvas } from "@napi-rs/canvas";
import { writePsdBuffer } from "ag-psd";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateProject } from "../packages/live2d-editor/src/core/eval";
import { createDefaultComposite, createEmptyProject } from "../packages/live2d-editor/src/core/model";
import { projectToRigIr, rigIrToProject, type RigIrJson } from "../packages/live2d-editor/src/core/rigIr";
import {
  compileAndPackCubism53Export,
  compileToCubism53,
  importFromCmo3OrPsd,
  isValidCubismId,
  Live2dEditorError,
  validateCubismArtifactMagic,
  validateRigIrCubismIds,
} from "../src/live2d-editor";

function makePngBytes(w = 32, h = 32): Uint8Array {
  const cvs = createCanvas(w, h);
  const ctx = cvs.getContext("2d");
  ctx.fillStyle = "#60a5fa";
  ctx.fillRect(0, 0, w, h);
  return new Uint8Array(cvs.toBuffer("image/png"));
}

function makeFakeMoc3(version: number): Uint8Array {
  const bytes = new Uint8Array(128);
  bytes[0] = 0x4d; // M
  bytes[1] = 0x4f; // O
  bytes[2] = 0x43; // C
  bytes[3] = 0x33; // 3
  bytes[4] = version;
  return bytes;
}

function makeFakeCaff(): Uint8Array {
  return new Uint8Array([0x43, 0x41, 0x46, 0x46, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05]);
}

function makeMinimalRigIr(pngFile = "images/page-0.png"): Record<string, unknown> {
  return {
    format: "psd2live-rig-ir",
    version: 1,
    canvas: { width: 512, height: 512, originX: 256, originY: 256, pixelsPerUnit: null },
    parameters: [{ id: "ParamAngleX", name: "角度X", min: -30, max: 30, default: 0, blend: false, repeat: false, keys: null }],
    parameterLinks: [],
    parameterTree: [{ kind: "group", id: "GroupHead", name: "头部", open: true, children: [{ kind: "param", id: "ParamAngleX" }], label: { kind: "none" } }],
    parameterRoles: [],
    parts: [{ id: "PartHead", name: "头部" }],
    rootChildren: [],
    rootPart: "PartHead",
    deformers: [],
    meshes: [{ id: "MeshFace", name: "脸部" }],
    glues: [],
    renderRoot: { kind: "group", part: null, drawOrder: 500, children: [], channels: {}, composite: null },
    textures: {
      pages: [{ width: 32, height: 32, pngFile }],
      bindings: {},
      tilePages: [],
      tiles: [],
      uvsAddressPages: true,
      alphaThreshold: 1,
      extrude: 2,
      tileArt: [],
    },
    physics: { groups: [{ id: "PhysHair" }], fps: null },
    clips: [],
    restPose: {},
    authoring: { runtime: "Cubism53", rendersFromSourceLayers: false, sources: [], paths: [], vertexGroups: [] },
    hitAreas: [{ id: "HitHead", name: "头", meshes: ["MeshFace"] }],
  };
}

let tmpRoot: string;
let savedJdkHome: string | undefined;

beforeEach(async () => {
  tmpRoot = await mkdtemp(join(tmpdir(), "l2d-editor-compiler-test-"));
  savedJdkHome = process.env.LIVE2D_ENV_JDK_HOME;
  delete process.env.LIVE2D_ENV_JDK_HOME;
});

afterEach(async () => {
  if (savedJdkHome === undefined) {
    delete process.env.LIVE2D_ENV_JDK_HOME;
  } else {
    process.env.LIVE2D_ENV_JDK_HOME = savedJdkHome;
  }
  await rm(tmpRoot, { recursive: true, force: true });
});

describe("Cubism IDs & Artifact Magic Validation", () => {
  test("Cubism ID 规则与 CubismIdSanitizer.kt 1:1 对齐", () => {
    expect(isValidCubismId("ParamAngleX")).toBe(true);
    expect(isValidCubismId("A")).toBe(true);
    expect(isValidCubismId("a".repeat(63))).toBe(true);
    expect(isValidCubismId("a".repeat(64))).toBe(false);
    expect(isValidCubismId("_Param")).toBe(false);
    expect(isValidCubismId("1Param")).toBe(false);
    expect(isValidCubismId("Param:Bad")).toBe(false);

    const ir = makeMinimalRigIr();
    expect(validateRigIrCubismIds(ir)).toEqual([]);
    ir.meshes = [{ id: "bad:mesh" }];
    ir.parameters = [{ id: "_badParam" }];
    expect(validateRigIrCubismIds(ir)).toEqual(["parameter:_badParam", "mesh:bad:mesh"]);
  });

  test("validateCubismArtifactMagic 严格校验 CAFF 与 MOC3 v5/v6", async () => {
    const cmo3 = join(tmpRoot, "ok.cmo3");
    const can3 = join(tmpRoot, "ok.can3");
    const mocV5 = join(tmpRoot, "v5.moc3");
    const mocV6 = join(tmpRoot, "v6.moc3");
    const mocV4 = join(tmpRoot, "v4.moc3");
    const badCaff = join(tmpRoot, "bad.cmo3");

    await writeFile(cmo3, makeFakeCaff());
    await writeFile(can3, makeFakeCaff());
    await writeFile(mocV5, makeFakeMoc3(5));
    await writeFile(mocV6, makeFakeMoc3(6));
    await writeFile(mocV4, makeFakeMoc3(4));
    await writeFile(badCaff, new Uint8Array([0x00, 0x00, 0x00, 0x00, 0x01, 0x02, 0x03, 0x04]));

    expect(await validateCubismArtifactMagic(cmo3)).toEqual({ kind: "caff" });
    expect(await validateCubismArtifactMagic(can3)).toEqual({ kind: "caff" });
    expect(await validateCubismArtifactMagic(mocV5)).toEqual({ kind: "moc3", moc3Version: 5 });
    expect(await validateCubismArtifactMagic(mocV6)).toEqual({ kind: "moc3", moc3Version: 6 });
    await expect(validateCubismArtifactMagic(mocV4)).rejects.toThrow("版本字节非法");
    await expect(validateCubismArtifactMagic(badCaff)).rejects.toThrow("CAFF 魔数");
  });
});

describe("纯 TS Cubism 编译器与导入闭环", () => {
  test("纯 TS compileToCubism53 / compileAndPackCubism53Export / importFromCmo3OrPsd 完整闭环（零 JVM）", async () => {
    const imagesDir = join(tmpRoot, "session", "images");
    const exportsDir = join(tmpRoot, "session", "exports");
    const outDir = join(tmpRoot, "export-out");
    await mkdir(imagesDir, { recursive: true });
    await mkdir(exportsDir, { recursive: true });
    await writeFile(join(imagesDir, "page-0.png"), makePngBytes(32, 32));

    // 路径穿越贴图必须被拦截
    const evilIr = makeMinimalRigIr("../../etc/passwd");
    await expect(compileToCubism53(evilIr, imagesDir, outDir, { stem: "evil" })).rejects.toThrow(Live2dEditorError);

    // 构造包含参数/部件/网格/动作的真实 Live2dProject -> RigIR
    const proj = createEmptyProject(512, 512);
    proj.parameters.push({
      id: "ParamAngleX",
      name: "角度X",
      min: -30,
      max: 30,
      default: 0,
      blend: false,
      repeat: false,
      keys: null,
    });
    proj.parameterTree.push({
      kind: "group",
      id: "GroupHead",
      name: "头部",
      open: true,
      label: { kind: "none" },
      children: [{ kind: "param", id: "ParamAngleX" }],
    });
    proj.parts.push({
      id: "PartHead",
      name: "头部",
      children: [{ kind: "mesh", id: "MeshFace" }],
      visible: true,
      sketch: false,
      selectable: true,
      groupMode: "PASS_THROUGH",
      drawOrder: 500,
      channels: {},
      composite: createDefaultComposite(),
      shapes: [],
    });
    proj.rootChildren.push({ kind: "part", id: "PartHead" });
    proj.meshes.push({
      id: "MeshFace",
      name: "脸部",
      parent: null,
      blend: "NORMAL",
      alphaBlend: "OVER",
      maskedBy: [],
      invertMask: false,
      geometry: {
        positions: [100, 100, 200, 100, 200, 200, 100, 200],
        uvs: [0, 0, 1, 0, 1, 1, 0, 1],
        indices: [0, 1, 2, 0, 2, 3],
      },
      offsets: null,
      channels: {},
      drawOrder: 500,
      opacity: 1,
      multiply: { red: 1, green: 1, blue: 1 },
      screen: { red: 0, green: 0, blue: 0 },
      culling: false,
      visible: true,
      selectable: true,
      textureSource: null,
      page: 0,
      tile: null,
      shapes: [],
      userData: "",
    });
    proj.renderRoot.children.push({ kind: "mesh", id: "MeshFace" });
    proj.textures.pages.push({ width: 32, height: 32, pngFile: "images/page-0.png" });
    proj.clips.push({
      id: "ClipIdle",
      name: "待机",
      group: "Idle",
      file: "ClipIdle.motion3.json",
      duration: 2,
      fps: 30,
      loop: true,
      fadeIn: 0,
      fadeOut: 0,
      curves: [
        {
          parameter: "ParamAngleX",
          startTime: 0,
          startValue: 0,
          segments: [{ kind: "linear", time: 2, value: 10 }],
          fadeIn: null,
          fadeOut: null,
        },
      ],
      events: [],
      targetCurves: [],
      restrictedBeziers: false,
    });
    const goodIr = projectToRigIr(proj) as unknown as Record<string, unknown>;

    // 不传 stem 时直接以项目名输出 .moc3 / .cmo3 / .can3 / .zip（无 -cubism53 后缀与双 .motion3.json 后缀）
    const packed = await compileAndPackCubism53Export({
      sessionId: "20261220-000001-beef",
      projectName: "DemoCharacter",
      sessionRoot: join(tmpRoot, "session"),
      dataDir: tmpRoot,
      imagesDir,
      exportsDir,
      rigIr: goodIr,
      input: { runtime: "Cubism53", targets: ["cmo3", "moc3"] },
    });
    expect(packed.ok).toBe(true);
    expect(packed.runtime).toBe("Cubism53");
    expect(packed.cmo3FileFormatVersion).toBe("503000005");
    expect(packed.moc3Version).toBe(6);
    expect(packed.summary.compiler).toBe("live2d-editor-ts");
    expect(packed.losses).toEqual([]);
    expect(packed.filename).toBe("DemoCharacter.zip");
    expect(packed.summary.files).toContain("DemoCharacter.moc3");
    expect(packed.summary.files).toContain("DemoCharacter.cmo3");
    expect(packed.summary.files).toContain("DemoCharacter.can3");
    expect(packed.summary.files).toContain("DemoCharacter.model3.json");
    expect(packed.summary.files).toContain("DemoCharacter.ClipIdle.motion3.json");
    expect(packed.summary.files.some((f) => String(f).includes(".motion3.json.motion3.json"))).toBe(false);
    expect(await Bun.file(packed.filePath).exists()).toBe(true);

    // 反向导入生成的 .cmo3 为 RigIR + images/page-0.png
    const exportedCmo3 = join(packed.outputDir, "DemoCharacter.cmo3");
    const imported = await importFromCmo3OrPsd(exportedCmo3, join(tmpRoot, "imp-out"));
    expect(imported.rigIr.format).toBe("psd2live-rig-ir");
    expect(imported.imageFiles).toEqual(["page-0.png"]);
    expect((imported.stdoutSummary as { compiler?: string }).compiler).toBe("live2d-editor-ts");

    // 显式拒绝旧 psd2live 格式（不静默降级）
    const fakeP2l = join(tmpRoot, "legacy.psd2live");
    await writeFile(fakeP2l, new Uint8Array([1, 2, 3, 4]));
    await expect(importFromCmo3OrPsd(fakeP2l, join(tmpRoot, "imp-p2l"))).rejects.toThrow("psd2live");
  });

  test("importFromCmo3OrPsd 正确填充 rootChildren / part.children、降序 drawOrder 与 bindings，渲染序后→前", async () => {
    const makeImageData = (w: number, h: number, r: number, g: number, b: number) => {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < w * h * 4; i += 4) {
        data[i] = r;
        data[i + 1] = g;
        data[i + 2] = b;
        data[i + 3] = 255;
      }
      return { width: w, height: h, data };
    };

    // PSD / ag-psd 约定 children 为自底向上（index 0 = 最底层背景，末位 = 最顶层前景）。
    const psdBytes = writePsdBuffer({
      width: 64,
      height: 64,
      children: [
        { name: "BackLayer", left: 0, top: 0, right: 32, bottom: 32, imageData: makeImageData(32, 32, 40, 80, 200) },
        {
          name: "FrontGroup",
          opened: true,
          children: [
            { name: "FrontLayer", left: 8, top: 8, right: 40, bottom: 40, imageData: makeImageData(32, 32, 220, 60, 60) },
          ],
        },
      ],
    });
    const psdPath = join(tmpRoot, "layered.psd");
    await writeFile(psdPath, new Uint8Array(psdBytes));

    const res = await importFromCmo3OrPsd(psdPath, join(tmpRoot, "psd-imp-out"));
    const proj = rigIrToProject(res.rigIr as unknown as RigIrJson);

    expect(proj.parts.length).toBe(1);
    const frontGroup = proj.parts[0]!;
    expect(frontGroup.name).toBe("FrontGroup");
    expect(frontGroup.children.length).toBe(1);
    expect(proj.rootChildren.length).toBe(2);
    expect(proj.rootChildren[0]).toEqual({ kind: "part", id: frontGroup.id });

    const backMesh = proj.meshes.find((m) => m.name === "BackLayer")!;
    const frontMesh = proj.meshes.find((m) => m.name === "FrontLayer")!;
    expect(backMesh).toBeDefined();
    expect(frontMesh).toBeDefined();
    expect(frontMesh.drawOrder).toBeGreaterThan(backMesh.drawOrder);
    expect(proj.textures.bindings[backMesh.id]).toBe(backMesh.page);
    expect(proj.textures.bindings[frontMesh.id]).toBe(frontMesh.page);

    const evaluated = evaluateProject(proj);
    expect(evaluated.orderedMeshes.map((m) => m.id)).toEqual([backMesh.id, frontMesh.id]);
  });

  test("importFromCmo3OrPsd 扁平多层 PSD 自动包裹进单个根 PASS_THROUGH Part 并保持前→后层级与渲染序", async () => {
    const makeImageData = (w: number, h: number, r: number, g: number, b: number) => {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < w * h * 4; i += 4) {
        data[i] = r;
        data[i + 1] = g;
        data[i + 2] = b;
        data[i + 3] = 255;
      }
      return { width: w, height: h, data };
    };
    const flatPsdBytes = writePsdBuffer({
      width: 64,
      height: 64,
      children: [
        { name: "WingL", left: 0, top: 0, right: 20, bottom: 40, imageData: makeImageData(20, 40, 80, 160, 240) },
        { name: "WingR", left: 44, top: 0, right: 64, bottom: 40, imageData: makeImageData(20, 40, 80, 160, 240) },
        { name: "MainBody", left: 16, top: 8, right: 48, bottom: 56, imageData: makeImageData(32, 48, 220, 180, 160) },
      ],
    });
    const flatPath = join(tmpRoot, "flat-philo.psd");
    await writeFile(flatPath, new Uint8Array(flatPsdBytes));

    const res = await importFromCmo3OrPsd(flatPath, join(tmpRoot, "flat-out"), { name: "菲洛" });
    const proj = rigIrToProject(res.rigIr as unknown as RigIrJson);

    expect(proj.parts.length).toBe(1);
    const rootPart = proj.parts[0]!;
    expect(rootPart.name).toBe("菲洛");
    expect(rootPart.groupMode).toBe("PASS_THROUGH");
    expect(proj.rootChildren).toEqual([{ kind: "part", id: rootPart.id }]);
    const childNames = rootPart.children.map((ref) => proj.meshes.find((m) => m.id === ref.id)?.name);
    expect(childNames).toEqual(["MainBody", "WingR", "WingL"]);

    const body = proj.meshes.find((m) => m.name === "MainBody")!;
    const wingR = proj.meshes.find((m) => m.name === "WingR")!;
    const wingL = proj.meshes.find((m) => m.name === "WingL")!;
    expect(body.drawOrder).toBeGreaterThan(wingR.drawOrder);
    expect(wingR.drawOrder).toBeGreaterThan(wingL.drawOrder);
    expect(evaluateProject(proj).orderedMeshes.map((m) => proj.meshes.find((x) => x.id === m.id)?.name)).toEqual(["WingL", "WingR", "MainBody"]);
  });
});
