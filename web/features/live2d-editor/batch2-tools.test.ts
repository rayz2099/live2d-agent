import { beforeEach, describe, expect, test } from "bun:test";
import { createEmptyProject, type ArtMesh, type Part, type RotationDeformer } from "../../../packages/live2d-editor/src/core/model";
import { docStore } from "../../../packages/live2d-editor/src/store/doc";
import { executeL2dRpc } from "./commands";
import { txManager } from "./commands/transaction-ops";
import type { L2dCommandDeps } from "./types";

function makeDeps(projectId = "proj-batch2-test"): L2dCommandDeps {
  return {
    projectId,
    signal: new AbortController().signal,
    stageMode: "editor",
    imagesBaseUrl: "/images",
    getAssetMap: () => ({}),
    setAssetMap: () => {},
    getPsdRevision: () => undefined,
    setPsdRevision: () => {},
    setStageMode: () => {},
    flushSnapshot: async () => true,
    getLeaseId: () => "lease-1",
    getAgentLock: () => false,
    optimizeAtlases: async () => ({
      ok: true,
      changed: false,
      stats: { oldPages: 0, newPages: 0, oldPixels: 0, newPixels: 0, savedPct: 0, rotatedSlots: 0, meshCount: 0, uniqueCrops: 0 },
    }),
  };
}

function makeMesh(id: string): ArtMesh {
  return {
    id,
    name: id,
    parent: null,
    blend: "NORMAL",
    alphaBlend: "OVER",
    maskedBy: [],
    invertMask: false,
    geometry: { positions: [0, 0, 20, 0, 20, 20], uvs: [0, 0, 1, 0, 1, 1], indices: [0, 1, 2] },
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
  };
}

function makePart(id: string, meshId: string): Part {
  return {
    id,
    name: id,
    children: [{ kind: "mesh", id: meshId }],
    visible: true,
    sketch: false,
    selectable: true,
    groupMode: "PASS_THROUGH",
    drawOrder: 500,
    channels: {},
    composite: {
      blend: "NORMAL",
      alphaBlend: "OVER",
      maskedBy: [],
      maskedByParts: [],
      invertMask: false,
      opacity: 1,
      multiply: { red: 1, green: 1, blue: 1 },
      screen: { red: 0, green: 0, blue: 0 },
    },
    shapes: [],
  };
}

function makeRot(id: string, parent: string | null, x: number, y: number, param?: string): RotationDeformer {
  return {
    id,
    name: id,
    kind: "rotation",
    parent,
    part: null,
    channels: {},
    opacity: 1,
    multiply: { red: 1, green: 1, blue: 1 },
    screen: { red: 0, green: 0, blue: 0 },
    selectable: true,
    visible: true,
    enabled: true,
    baseAngle: 0,
    flipX: false,
    flipY: false,
    shapes: [],
    pivot: param
      ? {
          axes: [{ parameter: param, keys: [-1, 0, 1] }],
          cells: [
            { coordinate: [0], form: { x, y, angle: -90, scale: 1 } },
            { coordinate: [1], form: { x, y, angle: 0, scale: 1 } },
            { coordinate: [2], form: { x, y, angle: 90, scale: 1 } },
          ],
        }
      : { axes: [], cells: [{ coordinate: [], form: { x, y, angle: 0, scale: 1 } }] },
  };
}

function seedProject() {
  const p = createEmptyProject();
  p.parameters = [
    { id: "ParamSmile", name: "微笑", min: -1, max: 1, default: 0, blend: false, repeat: false, keys: null },
    { id: "ParamArmL", name: "左臂", min: -1, max: 1, default: 0, blend: false, repeat: false, keys: [-1, 0, 1] },
    { id: "ParamElbowL", name: "左肘", min: -1, max: 1, default: 0, blend: false, repeat: false, keys: [-1, 0, 1] },
  ];
  p.meshes = [makeMesh("HairA"), makeMesh("HairB")];
  p.parts = [makePart("PartA", "HairA"), makePart("PartB", "HairB")];
  p.deformers = [makeRot("ShoulderL", null, 100, 100, "ParamArmL"), makeRot("JointL", "ShoulderL", 100, 0, "ParamElbowL")];
  p.clips = [
    {
      id: "Clip1",
      name: "Demo",
      group: "Default",
      file: "Demo.motion3.json",
      duration: 2,
      fps: 10,
      loop: false,
      fadeIn: null,
      fadeOut: null,
      curves: [],
      events: [],
      targetCurves: [],
    },
  ];
  docStore.replaceProject(p);
}

describe("Batch 2A RPC tools (l2d_variant_ops + l2d_deformer_ops IK)", () => {
  beforeEach(() => {
    txManager.clearProject("proj-batch2-test");
    seedProject();
  });

  test("l2d_variant_ops dryRun 校验、previewToken 重放与单步撤销", async () => {
    const deps = makeDeps();
    await expect(
      executeL2dRpc("l2d_variant_ops", { ops: [{ action: "upsert_expression", id: "S", parameters: [], dryRun: "true" }] }, deps),
    ).rejects.toThrow(/boolean/);
    await expect(
      executeL2dRpc("l2d_variant_ops", { ops: [{ action: "list_expressions", extra: 1 }] }, deps),
    ).rejects.toThrow(/不支持/);

    const revBefore = docStore.revision;
    const dry = (
      await executeL2dRpc(
        "l2d_variant_ops",
        {
          ops: [
            {
              action: "upsert_expression",
              id: "Happy",
              parameters: [{ parameter: "ParamSmile", blend: "ADD", value: 0.8 }],
              dryRun: true,
            },
          ],
        },
        deps,
      )
    ).result as { results: Array<{ previewToken: string; dryRun: boolean }> };
    expect(dry.results[0]!.dryRun).toBe(true);
    expect(docStore.revision).toBe(revBefore);
    expect(docStore.get().advanced.expressions.length).toBe(0);

    await executeL2dRpc("l2d_transaction", { action: "apply_preview", previewToken: dry.results[0]!.previewToken }, deps);
    expect(docStore.get().advanced.expressions.length).toBe(1);
    docStore.undo();
    expect(docStore.get().advanced.expressions.length).toBe(0);

    await executeL2dRpc(
      "l2d_variant_ops",
      {
        ops: [
          { action: "create_variant_switch", parameterId: "ParamHairStyle", variants: [{ parts: ["PartA"] }, { parts: ["PartB"] }] },
          { action: "upsert_hit_area", id: "HitHair", name: "头发", meshes: ["HairA"] },
        ],
      },
      deps,
    );
    expect(docStore.get().hitAreas.length).toBe(1);
    expect(docStore.get().advanced.hitAreas.length).toBe(1);
    docStore.undo();
    expect(docStore.get().hitAreas.length).toBe(0);
    expect(docStore.get().parameters.some((p) => p.id === "ParamHairStyle")).toBe(false);
  });

  test("l2d_deformer_ops solve_ik 只读、apply_ik dryRun 与 bake_ik_clip 端到端", async () => {
    const deps = makeDeps();
    const revBefore = docStore.revision;
    const solved = (
      await executeL2dRpc(
        "l2d_deformer_ops",
        {
          ops: [{ action: "solve_ik", rootId: "ShoulderL", midId: "JointL", endLocal: [80, 0], target: [210, 170] }],
        },
        deps,
      )
    ).result as { results: Array<{ reached: boolean; residualPx: number }> };
    expect(docStore.revision).toBe(revBefore);
    expect(solved.results[0]!.reached).toBe(true);
    expect(solved.results[0]!.residualPx).toBeLessThan(0.05);

    const dryApply = (
      await executeL2dRpc(
        "l2d_deformer_ops",
        {
          ops: [
            {
              action: "apply_ik",
              rootId: "ShoulderL",
              midId: "JointL",
              endLocal: [80, 0],
              target: [210, 170],
              blendShapeParam: "ParamIkDry",
              dryRun: true,
            },
          ],
        },
        deps,
      )
    ).result as { results: Array<{ previewToken: string }> };
    expect(docStore.revision).toBe(revBefore);
    expect(dryApply.results[0]!.previewToken).toBeTruthy();

    const baked = (
      await executeL2dRpc(
        "l2d_deformer_ops",
        {
          ops: [
            {
              action: "bake_ik_clip",
              clip: "Demo",
              rootId: "ShoulderL",
              midId: "JointL",
              endLocal: [80, 0],
              keyframes: [
                { time: 0, x: 240, y: 130 },
                { time: 1, x: 200, y: 180 },
              ],
            },
          ],
        },
        deps,
      )
    ).result as { results: Array<{ clipId: string; replacedParams: string[]; maxResidualPx: number }> };
    expect(baked.results[0]!.clipId).toBe("Clip1");
    expect(baked.results[0]!.replacedParams).toEqual(["ParamArmL", "ParamElbowL"]);
    expect(baked.results[0]!.maxResidualPx).toBeLessThan(0.1);
  });

  test("H2/M7/M8 回归：禁止同批混用 dryRun 与真实写操作；Schema 暴露 requiredOneOf", async () => {
    const deps = makeDeps();
    await expect(
      executeL2dRpc(
        "l2d_variant_ops",
        {
          ops: [
            { action: "upsert_expression", id: "A", parameters: [], dryRun: true },
            { action: "upsert_hit_area", id: "HitA", meshes: ["HairA"] },
          ],
        },
        deps,
      ),
    ).rejects.toThrow(/禁止混用 dryRun/);

    await expect(
      executeL2dRpc(
        "l2d_deformer_ops",
        {
          ops: [
            { action: "apply_ik", rootId: "ShoulderL", midId: "JointL", endLocal: [80, 0], target: [210, 170], blendShapeParam: "ParamDryMix", dryRun: true },
            { action: "delete", id: "JointL" },
          ],
        },
        deps,
      ),
    ).rejects.toThrow(/禁止混用 dryRun/);

    const applyIkSchema = (await executeL2dRpc("l2d_tool_schema", { tool: "l2d_deformer_ops", action: "apply_ik" }, deps)).result as {
      requiredOneOf?: string[][];
    };
    expect(applyIkSchema.requiredOneOf).toEqual([["targetParams", "blendShapeParam"]]);

    const bakeIkSchema = (await executeL2dRpc("l2d_tool_schema", { tool: "l2d_deformer_ops", action: "bake_ik_clip" }, deps)).result as {
      requiredFields: string[];
      requiredOneOf?: string[][];
    };
    expect(bakeIkSchema.requiredFields).not.toContain("clipId");
    expect(bakeIkSchema.requiredOneOf).toEqual([["clipId", "clip"]]);

    const evalExprSchema = (await executeL2dRpc("l2d_tool_schema", { tool: "l2d_variant_ops", action: "eval_expression" }, deps)).result as {
      requiredFields: string[];
      requiredOneOf?: string[][];
    };
    expect(evalExprSchema.requiredFields).not.toContain("id");
    expect(evalExprSchema.requiredOneOf).toEqual([["id", "expressionId"]]);
  });

  test("Batch 2B RPC: l2d_inspect scenario 校验与返回、l2d_render_region storyboard 互斥校验与 Schema", async () => {
    const deps = makeDeps();
    await expect(
      executeL2dRpc("l2d_inspect", { scope: "all", scenario: "wind_showcase" }, deps),
    ).rejects.toThrow(/scope="showcase"/);
    await expect(
      executeL2dRpc("l2d_inspect", { scope: "showcase", scenario: "unknown_mode" }, deps),
    ).rejects.toThrow(/scenario 非法/);

    const inspectOut = (
      await executeL2dRpc("l2d_inspect", { scope: "showcase", scenario: "wind_showcase", clip: "Clip1", fields: ["scenarioScore"] }, deps)
    ).result as { scenarioScore: { scenario: string; clipId: string; roleBreakdown: unknown[] } };
    expect(inspectOut.scenarioScore.scenario).toBe("wind_showcase");
    expect(inspectOut.scenarioScore.clipId).toBe("Clip1");
    expect(Array.isArray(inspectOut.scenarioScore.roleBreakdown)).toBe(true);

    await expect(
      executeL2dRpc("l2d_render_region", { storyboard: "yes" }, deps),
    ).rejects.toThrow(/boolean/);
    await expect(
      executeL2dRpc("l2d_render_region", { storyboard: true, compareCheckpoint: "latest" }, deps),
    ).rejects.toThrow(/互斥/);
    await expect(
      executeL2dRpc("l2d_render_region", { storyboard: true, compareUndoSteps: 1 }, deps),
    ).rejects.toThrow(/互斥/);
    await expect(
      executeL2dRpc("l2d_render_region", { storyboard: true, times: [0, 1] }, deps),
    ).rejects.toThrow(/互斥/);
    await expect(
      executeL2dRpc("l2d_render_region", { storyboard: true, focus: "bad" }, deps),
    ).rejects.toThrow(/focus/);

    const inspectSchema = (await executeL2dRpc("l2d_tool_schema", { tool: "l2d_inspect", action: "query" }, deps)).result as {
      allowedFields: Record<string, string>;
    };
    expect(inspectSchema.allowedFields.scenario).toBeDefined();

    const regionSchema = (await executeL2dRpc("l2d_tool_schema", { tool: "l2d_render_region", action: "capture" }, deps)).result as {
      allowedFields: Record<string, string>;
      mutuallyExclusive: string[][];
    };
    expect(regionSchema.allowedFields.storyboard).toBeDefined();
    expect(regionSchema.allowedFields.motionTrail).toBeDefined();
    expect(regionSchema.allowedFields.clipId).toBeDefined();
    expect(regionSchema.mutuallyExclusive.length).toBe(4);

    // M4/M5/M6/L3 回归：公共入口严格类型校验与分模式 columns/background 校验。
    await expect(
      executeL2dRpc("l2d_inspect", { scope: "all", includePhysics: "false" }, deps),
    ).rejects.toThrow(/boolean/);
    await expect(
      executeL2dRpc("l2d_render_region", { storyboard: false, includePhysics: "yes" }, deps),
    ).rejects.toThrow(/boolean/);
    await expect(
      executeL2dRpc("l2d_render_region", { storyboard: false, startTime: "bad" }, deps),
    ).rejects.toThrow(/有限数字/);
    await expect(
      executeL2dRpc("l2d_render_region", { storyboard: false, times: [0, "bad"] }, deps),
    ).rejects.toThrow(/有限数字/);
    await expect(
      executeL2dRpc("l2d_render_region", { storyboard: false, compareUndoSteps: "1" }, deps),
    ).rejects.toThrow(/1\.\.300/);
    await expect(
      executeL2dRpc("l2d_render_region", { storyboard: false, times: [0, 1], columns: 6 }, deps),
    ).rejects.toThrow(/1\.\.3/);
    await expect(
      executeL2dRpc("l2d_render_region", { storyboard: true, background: "checker" }, deps),
    ).rejects.toThrow(/dark\/light/);
  });
});
