import { existsSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { isValidCubismId } from "../packages/live2d-editor/src/core/cubismId";
import { evaluateClip } from "../packages/live2d-editor/src/core/motion";
import { can3BytesToLive2dClips, loadSiblingCan3Clips } from "../src/live2d-editor/can3-import";

describe("live2d-editor .can3 -> Clip[] 导入与求值", () => {
  test("解析官方 Hiyori Pro can3 并在 t=0 与 t=mid 产生真实参数变化", async () => {
    const path = "data/example/hiyori_zh-Hans/hiyori_pro/hiyori_pro_t04.can3";
    const bytes = new Uint8Array(await Bun.file(path).arrayBuffer());
    const clips = can3BytesToLive2dClips(bytes);

    expect(clips.length).toBe(10);
    expect(clips.every((c) => isValidCubismId(c.id))).toBe(true);
    const first = clips[0]!;
    expect(first.name).toBe("hiyori_m01");
    expect(first.fps).toBe(30);
    expect(first.duration).toBeGreaterThan(1);
    expect(first.curves.length).toBeGreaterThan(10);

    const hasSegs = first.curves.some((c) => c.segments.length > 0);
    expect(hasSegs).toBe(true);

    const base: Record<string, number> = {};
    for (const c of first.curves) base[c.parameter] = 0;

    const r0 = evaluateClip(first, 0, base);
    const rMid = evaluateClip(first, first.duration * 0.5, base);
    const changed = first.curves.some(
      (c) => Math.abs((rMid.parameters[c.parameter] ?? 0) - (r0.parameters[c.parameter] ?? 0)) > 1e-3,
    );
    expect(changed).toBe(true);
  });

  test.skipIf(!existsSync(process.env.LOCAL_RAIN_CMO3_PATH ?? ""))("解析本地可选 cmo3/can3 并支持按有效参数过滤", async () => {
    const cmo3Path = process.env.LOCAL_RAIN_CMO3_PATH!;
    const clips = await loadSiblingCan3Clips(cmo3Path);

    expect(clips.length).toBe(3);
    expect(clips.every((c) => isValidCubismId(c.id))).toBe(true);
    expect(clips.some((c) => c.name === "随机姿势")).toBe(true);
    expect(clips.every((c) => c.curves.length > 0 && c.duration > 1)).toBe(true);
    const sampleCurve = clips[0]!.curves[0]!;
    const filtered = await loadSiblingCan3Clips(cmo3Path, {
      validParamIds: new Set([sampleCurve.parameter]),
    });
    expect(filtered.length).toBe(3);
    expect(filtered[0]!.curves.every((c) => c.parameter === sampleCurve.parameter)).toBe(true);
  });

  test("解析 Epsilon Pro can3 时正确剥离 live2dPartsVisible: 前缀保留部件透明度曲线", async () => {
    const cmo3Path = "data/example/epsilon_ja/epsilon_pro/Epsilon_t02.cmo3";
    const clips = await loadSiblingCan3Clips(cmo3Path);

    expect(clips.length).toBe(15);
    expect(clips.every((c) => isValidCubismId(c.id))).toBe(true);
    const partTargets = clips.flatMap((c) =>
      c.targetCurves.flatMap((tc) => (tc.target.kind === "partOpacity" ? [tc.target.part] : [])),
    );
    expect(partTargets.length).toBeGreaterThan(0);
    expect(partTargets.every((id) => !id.startsWith("live2dPartsVisible:"))).toBe(true);
    expect(partTargets).toContain("PARTS_01_FACE_001_c");
  });
});
