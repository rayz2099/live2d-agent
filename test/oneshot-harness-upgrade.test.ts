import { afterEach, describe, expect, test } from "bun:test";
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModelHandle } from "../src/agent/model";
import { loadGlobalSkills } from "../src/agent/skills";
import type { AppConfig } from "../src/config";
import { batchSplitOp, smartInpaintOp } from "../src/decompose/smart-ops";
import { localBleedLayerOp } from "../src/decompose/service-bleed-ops";
import { DecomposeService } from "../src/decompose/service";
import type { DecomposeInpaintAdapter } from "../src/decompose/inpaint-adapter";
import { applyCommercialAutoRig, classifyMeshBucket } from "../src/live2d-editor/auto-rig-builder";
import { renderLive2dEditorSystemPrompt } from "../src/live2d-editor/prompts";
import { encodePngRgba, PsdDocStore, type RgbaBuffer } from "../src/psd-doc";
import { buildUniversalIndustryGuardrailsBlock } from "../src/rig-strategy";
import { SessionStore } from "../src/session/store";
import { SettingsStore } from "../src/settings/store";
import { evaluateProject } from "../packages/live2d-editor/src/core/eval";
import { createEmptyProject, type ArtMesh } from "../packages/live2d-editor/src/core/model";
import { applyPsdSync } from "../packages/live2d-editor/src/core/psdSync";
import { createPhysicsPreset } from "../packages/live2d-editor/src/core/rigKit";

const tempDirs: string[] = [];

async function makeTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeMesh(id: string, name: string, x0: number, y0: number, x1: number, y1: number): ArtMesh {
  return {
    id,
    name,
    parent: null,
    blend: "NORMAL",
    alphaBlend: "OVER",
    maskedBy: [],
    invertMask: false,
    geometry: { positions: [x0, y0, x1, y0, x1, y1, x0, y1], uvs: [0, 0, 1, 0, 1, 1, 0, 1], indices: [0, 1, 2, 0, 2, 3] },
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
    page: -1,
    tile: null,
    shapes: [],
    userData: "",
  };
}

describe("oneshot harness, reasoning, prompts, auto-rig & smart-ops upgrades", () => {
  test("createModelHandle registers xhigh thinkingLevelMap so xhigh is never silently downgraded", async () => {
    const dir = await makeTemp("l2d-model-xhigh-");
    const handle = await createModelHandle(
      {
        api: "openai-responses",
        baseUrl: "http://127.0.0.1:9999/v1",
        apiKey: "k",
        model: "work/gpt-6.3-astra",
        reasoning: "xhigh",
        contextWindow: 1_000_000,
        maxTokens: 128_000,
        headers: {},
      },
      dir,
    );
    expect(handle.model.thinkingLevelMap?.xhigh).toBe("xhigh");
    expect(clampThinkingLevel(handle.model, "xhigh")).toBe("xhigh");
    expect(clampThinkingLevel(handle.model, "high")).toBe("high");
    expect(clampThinkingLevel(handle.model, "medium")).toBe("medium");
  });

  test("SettingsStore + SessionStore preserve per-session ModelRef.reasoning override", async () => {
    const dataDir = await makeTemp("l2d-reasoning-override-");
    const cfg: AppConfig = {
      server: { host: "127.0.0.1", port: 0 },
      users: [{ username: "ray", password: "ray" }],
      providerName: "work",
      provider: {
        api: "openai-responses",
        baseUrl: "http://127.0.0.1:9999/v1",
        apiKey: "k",
        model: "work/gpt-6.3-astra",
        reasoning: "medium",
        contextWindow: 1_000_000,
        maxTokens: 128_000,
        headers: {},
      },
      logging: { dir: join(dataDir, "logs"), level: "info" },
      dataDir,
    };
    const settings = new SettingsStore(dataDir, cfg);
    const sessions = new SessionStore(join(dataDir, "sessions"));
    const meta = await sessions.create("ReasoningTest", new Blob(["x"]), "a.psd", "psd", undefined, {
      owner: "ray",
      modelRef: { providerId: "work", modelId: "work/gpt-6.3-astra", reasoning: "xhigh" },
    });
    expect(meta.modelRef?.reasoning).toBe("xhigh");
    const resolved = await settings.resolveProviderForSession("ray", meta.modelRef);
    expect(resolved.provider?.reasoning).toBe("xhigh");
    expect(resolved.modelRef?.reasoning).toBe("xhigh");
    const updated = await sessions.setModelRef(meta.id, {
      providerId: "work",
      modelId: "work/gpt-6.3-astra",
      reasoning: "high",
    });
    expect(updated.modelRef?.reasoning).toBe("high");
  });

  test("applyPsdSync preserves blobHash and imageUrl to prevent single-source 404 on reload", () => {
    const proj = createEmptyProject(512, 512);
    proj.textures.uvsAddressPages = false;
    const hash = "a".repeat(64);
    const url = `/api/sessions/s1/psd-doc/blobs/${hash}.png`;
    const res = applyPsdSync(proj, {
      sourceId: "rev-0002",
      layers: [
        {
          lyid: 3,
          name: "WingL",
          assetId: "lyid_3_aaaaaaaa",
          filename: "lyid_3_aaaaaaaa.png",
          blobHash: hash,
          imageUrl: url,
          width: 120,
          height: 160,
          left: 10,
          top: 20,
        },
      ],
    });
    expect(res.project.assets[0]?.blobHash).toBe(hash);
    expect(res.project.assets[0]?.imageUrl).toBe(url);
    expect(res.prunedMeshes).toEqual([]);
  });

  test("applyPsdSync pruneMissing=true cleans stale meshes, part refs, glues and unused assets while default keeps them", () => {
    const proj = createEmptyProject(512, 512);
    proj.textures.uvsAddressPages = false;
    proj.assets.push(
      { assetId: "old_wing", filename: "old_wing.png", lyid: 10, width: 100, height: 100, left: 0, top: 0 },
      { assetId: "keep_face", filename: "keep_face.png", lyid: 20, width: 100, height: 100, left: 50, top: 50 },
    );
    const oldMesh = makeMesh("ArtMesh_10", "旧翅膀", 0, 0, 100, 100);
    oldMesh.tile = "old_wing";
    oldMesh.userData = "psdLyid:10";
    const keepMesh = makeMesh("ArtMesh_20", "脸底", 50, 50, 150, 150);
    keepMesh.tile = "keep_face";
    keepMesh.userData = "psdLyid:20";
    proj.meshes.push(oldMesh, keepMesh);
    proj.parts.push({
      id: "Part1",
      name: "角色",
      children: [{ kind: "mesh", id: "ArtMesh_10" }, { kind: "mesh", id: "ArtMesh_20" }],
      visible: true,
      sketch: false,
      selectable: true,
      groupMode: "PASS_THROUGH",
      drawOrder: 500,
      channels: {},
      composite: { opacity: 1, blend: "NORMAL", alphaBlend: "OVER", maskedBy: [], maskedByParts: [], invertMask: false, multiply: { red: 1, green: 1, blue: 1 }, screen: { red: 0, green: 0, blue: 0 } },
      shapes: [],
    });
    proj.rootChildren.push({ kind: "part", id: "Part1" });
    proj.textures.bindings = { ArtMesh_10: -1, ArtMesh_20: -1 };
    proj.textures.tiles = [
      { id: "old_wing", name: "旧翅膀", width: 100, height: 100, placement: null, source: { source: "rev-1", layer: "10", stableKey: true }, pinned: false, replaces: null },
      { id: "keep_face", name: "脸底", width: 100, height: 100, placement: null, source: { source: "rev-1", layer: "20", stableKey: true }, pinned: false, replaces: null },
    ];
    proj.textures.tileArt = [
      { tile: "old_wing", pngFile: "old_wing.png", width: 100, height: 100 },
      { tile: "keep_face", pngFile: "keep_face.png", width: 100, height: 100 },
    ];
    proj.glues = [{ id: "g1", meshA: "ArtMesh_10", meshB: "ArtMesh_20", pairs: [], channels: {}, intensity: 1 }];

    const manifest = {
      sourceId: "rev-2",
      layers: [{ lyid: 20, name: "脸底", assetId: "keep_face", filename: "keep_face.png", width: 100, height: 100, left: 50, top: 50 }],
    };
    const keptRes = applyPsdSync(proj, manifest);
    expect(keptRes.prunedMeshes).toEqual([]);
    expect(keptRes.missingAssets).toEqual(["old_wing"]);
    expect(keptRes.project.meshes.map((m) => m.id)).toEqual(["ArtMesh_10", "ArtMesh_20"]);

    const prunedRes = applyPsdSync(proj, manifest, { pruneMissing: true });
    expect(prunedRes.prunedMeshes).toEqual(["ArtMesh_10"]);
    expect(prunedRes.missingAssets).toEqual(["old_wing"]);
    expect(prunedRes.project.meshes.map((m) => m.id)).toEqual(["ArtMesh_20"]);
    expect(prunedRes.project.parts[0]!.children).toEqual([{ kind: "mesh", id: "ArtMesh_20" }]);
    expect(prunedRes.project.glues).toHaveLength(0);
    expect(prunedRes.project.assets.map((a) => a.assetId)).toEqual(["keep_face"]);
    expect(prunedRes.project.textures.tiles.map((t) => t.id)).toEqual(["keep_face"]);
    expect(prunedRes.project.textures.tileArt.map((t) => t.tile)).toEqual(["keep_face"]);
    expect(prunedRes.project.textures.bindings.ArtMesh_10).toBeUndefined();
  });

  test("applyCommercialAutoRig builds orthogonal hierarchy with zero rest-pose drift & classifies semantic slots", () => {
    expect(classifyMeshBucket("front_hair")).toBe("hairFront");
    expect(classifyMeshBucket("left_wing")).toBe("wingL");
    expect(classifyMeshBucket("右手臂")).toBe("armR");
    expect(classifyMeshBucket("裙摆荷叶边")).toBe("skirt");

    const proj = createEmptyProject(1000, 1200);
    proj.meshes.push(
      makeMesh("m_head", "head_base", 400, 150, 600, 350),
      makeMesh("m_eyeL", "left_eye", 430, 210, 480, 250),
      makeMesh("m_hairF", "刘海前发", 390, 120, 610, 240),
      makeMesh("m_hairB", "back_hair", 350, 140, 650, 650),
      makeMesh("m_wingL", "左羽翼", 100, 220, 420, 640),
      makeMesh("m_wingR", "右羽翼", 580, 220, 900, 640),
      makeMesh("m_skirt", "裙摆", 340, 650, 660, 1080),
      makeMesh("m_ribbon", "飘带", 280, 400, 720, 920),
      makeMesh("m_body", "torso_shirt", 400, 350, 600, 700),
    );
    const beforeScene = evaluateProject(proj, {});
    const beforePositions = new Map(proj.meshes.map((m) => [m.id, [...beforeScene.meshes[m.id]!.positions]]));

    const summary = applyCommercialAutoRig(proj, "full");
    expect(summary.deformersCreated).toBeGreaterThanOrEqual(8);
    expect(summary.parameterGroupsCreated).toBeGreaterThanOrEqual(4);
    expect(summary.physicsGroupsCreated).toBeGreaterThanOrEqual(3);
    expect(proj.deformers.some((d) => d.id === "Def_BodyZ")).toBe(true);
    expect(proj.deformers.some((d) => d.id === "Def_HeadXY")).toBe(true);
    expect(proj.deformers.some((d) => d.id === "Def_WingL_Tip")).toBe(true);
    // 确保耳朵弹性物理未形成自身输入→输出的反馈环。
    for (const g of proj.physics.groups) {
      const ins = new Set(g.inputs.map((i) => i.parameter));
      for (const out of g.outputs) expect(ins.has(out.parameter)).toBe(false);
    }

    const afterScene = evaluateProject(proj, {});
    for (const mesh of proj.meshes) {
      const b = beforePositions.get(mesh.id)!;
      const a = afterScene.meshes[mesh.id]!.positions;
      for (let i = 0; i < b.length; i++) {
        expect(Math.abs(a[i]! - b[i]!)).toBeLessThan(1e-3);
      }
    }

    // 回归校验：参数域 [-30, 30] 正确映射到键轴，且父级为 WarpDeformer 的子晶格偏移按局部 UV 缩放，不会飞出画布。
    const headXY = proj.deformers.find((d) => d.id === "Def_HeadXY" && d.kind === "warp");
    expect(headXY?.kind === "warp" ? headXY.lattice?.axes[0]?.keys : null).toEqual([-30, 0, 30]);
    const extremeScene = evaluateProject(proj, {
      ParamAngleX: 30,
      ParamAngleY: 30,
      ParamHairFront: 1,
      ParamHairBack: 1,
    });
    for (const meshId of ["m_eyeL", "m_hairF", "m_hairB"]) {
      const restPos = afterScene.meshes[meshId]!.positions;
      const extPos = extremeScene.meshes[meshId]!.positions;
      let maxDelta = 0;
      for (let i = 0; i + 1 < restPos.length; i += 2) {
        const d = Math.hypot(extPos[i]! - restPos[i]!, extPos[i + 1]! - restPos[i + 1]!);
        if (d > maxDelta) maxDelta = d;
      }
      expect(maxDelta).toBeGreaterThan(2);
      expect(maxDelta).toBeLessThan(80);
    }
  });

  test("smartInpaintOp and batchSplitOp work end-to-end and reject unconfigured generative mode", async () => {
    const root = await makeTemp("l2d-smart-ops-");
    const doc = new PsdDocStore(root);
    const w = 128;
    const h = 128;
    const data = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4;
        data[o] = x < 64 ? 220 : 60;
        data[o + 1] = 140;
        data[o + 2] = x < 64 ? 80 : 230;
        data[o + 3] = 255;
      }
    }
    const pngPath = join(root, "seed.png");
    await Bun.write(pngPath, encodePngRgba({ width: w, height: h, data } as RgbaBuffer));
    await doc.initFromPng(pngPath, "Char");

    const requireLeafNode = (manifest: { nodes: unknown[] }, lyid: number, label: string) => {
      const hit = (manifest.nodes as Array<{ kind: string; lyid: number }>).find((n) => n.kind === "layer" && n.lyid === lyid);
      if (!hit) throw new Error(`${label} missing: ${lyid}`);
      return hit as never;
    };
    const fakeInspect = async () => ({} as never);
    const deps = {
      psdDoc: doc,
      hasImageProvider: () => false,
      requireLeafNode: requireLeafNode as never,
      inspect: fakeInspect,
      bleedDeps: () => ({ psdDoc: doc, requireLeafNode: requireLeafNode as never, inspect: fakeInspect }),
      genDeps: () => { throw new Error("unexpected genDeps"); },
      runExclusive: <T,>(fn: () => Promise<T>) => fn(),
    };

    const splitRes = await batchSplitOp(deps, {
      sourceLyid: 1,
      remainderName: "Body",
      items: [
        { name: "LeftPart", regionRect: { x: 0, y: 0, width: 32, height: 64 }, autoSmartInpaint: true },
        { name: "RightPart", regionRect: { x: 96, y: 0, width: 32, height: 64 } },
      ],
    });
    expect(splitRes.createdLayers.map((c) => c.name)).toEqual(["LeftPart", "RightPart"]);
    expect(splitRes.remainderLyid).not.toBeNull();
    expect(splitRes.inpaintedCount).toBe(1);

    const texRes = await smartInpaintOp(deps, {
      targetLyid: splitRes.remainderLyid!,
      regionRect: { x: 40, y: 40, width: 16, height: 16 },
      mode: "auto",
    });
    expect(texRes.strategyUsed).toBe("texture");
    expect(texRes.revId).toBeTruthy();

    await expect(
      smartInpaintOp(deps, {
        targetLyid: splitRes.remainderLyid!,
        regionRect: { x: 40, y: 40, width: 16, height: 16 },
        mode: "generative",
      }),
    ).rejects.toThrow("未配置 image");
    // auto 模式下大缺口（>6000px）且未配置生图模型时严禁静默降级为模糊 texture
    await expect(
      smartInpaintOp(deps, {
        targetLyid: splitRes.remainderLyid!,
        regionRect: { x: 0, y: 0, width: 100, height: 100 },
        mode: "auto",
      }),
    ).rejects.toThrow("拒绝降级为大面积模糊涂抹");
    // 保留 unused import 检查防止回归
    expect(typeof localBleedLayerOp).toBe("function");
  });

  test("expanded physics presets support wing_feather, elastic_bounce and Y axis", () => {
    const wing = createPhysicsPreset("wing_feather", "pw", "羽翼", ["ParamWingL"], ["ParamWingTipL"]);
    expect(wing.segments.length).toBe(3);
    expect(wing.inputs[0]?.source).toBe("X");
    const bounce = createPhysicsPreset("elastic_bounce", "pb", "回弹", ["ParamBreath"], ["ParamChestY"], {
      inputSource: "Y",
      outputSource: "Y",
    });
    expect(bounce.inputs[0]?.source).toBe("Y");
    expect(bounce.outputs[0]?.source).toBe("Y");
  });

  test("smartInpaintOp generative mode forwards polygon to inpaintLayerOp without missing-target 400", async () => {
    const dir = await makeTemp("l2d-smart-poly-");
    const w = 128;
    const h = 128;
    const data = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < data.length; i += 4) {
      data[i] = 180;
      data[i + 1] = 150;
      data[i + 2] = 210;
      data[i + 3] = 255;
    }
    const decomposeDir = join(dir, "decompose");
    await Bun.write(join(decomposeDir, "original.png"), encodePngRgba({ width: w, height: h, data } as RgbaBuffer));
    let inpaintCalls = 0;
    const mockAdapter = {
      provider: { id: "mock", defaultModel: "mock-img" },
      async inpaintOccludedLayer(input: { targetLayer: RgbaBuffer; editMask: Uint8Array }) {
        inpaintCalls++;
        let masked = 0;
        for (let i = 0; i < input.editMask.length; i++) if (input.editMask[i]! > 0) masked++;
        expect(masked).toBeGreaterThan(0);
        return {
          provider: "mock",
          model: "mock-img",
          candidates: [
            {
              layer: input.targetLayer,
              patchOnly: input.targetLayer,
              previewPng: Buffer.from(encodePngRgba(input.targetLayer)),
            },
          ],
        };
      },
    } as unknown as DecomposeInpaintAdapter;

    const svc = new DecomposeService({
      sessionId: "poly-test",
      sessionDir: dir,
      engine: "live2d",
      inpaintAdapter: mockAdapter,
    });
    await svc.init();
    const res = await svc.smartInpaint({
      targetLyid: 1,
      mode: "generative",
      polygon: [[10, 10], [110, 10], [110, 110], [10, 110]],
    });
    expect(res.strategyUsed).toBe("generative");
    expect(inpaintCalls).toBe(1);
    expect(res.revId).toBeTruthy();
  });

  test("rewritten prompts & guardrails enforce stage-scope gate, drop see-through, and load both skills", async () => {
    const prompt = renderLive2dEditorSystemPrompt({ sessionName: "菲洛", rigStrategy: "front-25d", hasPsdSource: true });
    expect(prompt).toContain("gemini-interactions");
    expect(prompt).toContain("ming-image");
    expect(prompt).toContain("当前已禁用");
    expect(prompt).not.toContain("see-through");
    expect(prompt).toContain('stageMode="decompose"');
    expect(prompt).toContain("严禁擅自调用");
    expect(prompt).toContain("等待画师确认");
    expect(prompt).toContain("l2d_auto_rig");
    expect(prompt).toContain("decompose_run_script");
    expect(prompt).toContain("decompose_smart_inpaint");
    expect(prompt).toContain("反向边界");
    expect(prompt).toContain("严禁把静态 RMSE 阈值当作阻断建模/动画的硬门禁");
    expect(prompt).toContain("<= 3");
    expect(prompt).toContain("pruneMissing: true");
    expect(prompt).not.toContain("局部动态立绘禁止为静止躯干硬套空转");
    expect(prompt).not.toContain("无裤装连体毛绒下身");

    const guard = buildUniversalIndustryGuardrailsBlock("live2d-editor");
    expect(guard).not.toContain("拆图必过");
    expect(guard).not.toContain("短袖连体上衣");

    const skills = await loadGlobalSkills(join(process.cwd(), "config/skills"));
    const names = skills.map((s) => s.name);
    expect(names).toContain("live2d-commercial-craft");
    expect(names).toContain("live2d-rig-playbook");
    const playbook = skills.find((s) => s.name === "live2d-rig-playbook");
    expect(playbook?.description).not.toContain("see-through");
  });
});
