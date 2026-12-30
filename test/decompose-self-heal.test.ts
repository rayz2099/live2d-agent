/**
 * C 层确定性自愈内核单元测试：
 * 1. 回填前漂移审计（捕获被原画回填掩盖的嘴部脑补重绘）；
 * 2. diffMatteFromUnderlay 差分重抠（消除假大嘴描边壳、过滤远端噪点、屏蔽上方刘海）；
 * 3. extractResidualAccessories 残差无损打捞（捞回 2–4px 漏拆细发尾）；
 * 4. layer-postprocess 保护底层防挖洞 + 假描边壳清除 + 薄纱半透明保留。
 */
import { describe, expect, test } from "bun:test";
import { applyAcceleratorPostProcess } from "../src/decompose/layer-postprocess";
import {
  auditPreBackfillDrift,
  diffMatteFromUnderlay,
  extractResidualAccessories,
  runDagSelfHealAndPostProcess,
} from "../src/decompose/self-heal";
import type { RgbaBuffer } from "../src/decompose/types";

function makeBuf(w: number, h: number, rgba: [number, number, number, number] = [0, 0, 0, 0]): RgbaBuffer {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    data[o] = rgba[0];
    data[o + 1] = rgba[1];
    data[o + 2] = rgba[2];
    data[o + 3] = rgba[3];
  }
  return { width: w, height: h, data };
}

function fillRect(
  buf: RgbaBuffer,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  rgba: [number, number, number, number],
): void {
  for (let y = Math.max(0, y0); y < Math.min(buf.height, y1); y++) {
    for (let x = Math.max(0, x0); x < Math.min(buf.width, x1); x++) {
      const o = (y * buf.width + x) * 4;
      buf.data[o] = rgba[0];
      buf.data[o + 1] = rgba[1];
      buf.data[o + 2] = rgba[2];
      buf.data[o + 3] = rgba[3];
    }
  }
}

describe("C 层确定性自愈内核", () => {
  test("auditPreBackfillDrift 检出嘴部语义改画漂移（error 级）", () => {
    const w = 80;
    const h = 80;
    const orig = makeBuf(w, h, [245, 220, 215, 255]);
    fillRect(orig, 34, 36, 46, 42, [190, 90, 95, 255]);

    const fakeNm = makeBuf(w, h, [0, 0, 0, 0]);
    // 模型将小嘴重画成大张嘴且带深褐粗描边
    fillRect(fakeNm, 22, 26, 58, 54, [80, 30, 30, 255]);
    fillRect(fakeNm, 25, 29, 55, 51, [200, 120, 130, 255]);

    const findings = auditPreBackfillDrift([{ name: "nose_mouth", left: 0, top: 0, rgba: fakeNm }], orig);
    expect(findings.length).toBe(1);
    expect(findings[0]!.layerName).toBe("nose_mouth");
    expect(findings[0]!.severity).toBe("error");
    expect(findings[0]!.coreRmse).toBeGreaterThan(45);
  });

  test("diffMatteFromUnderlay 消除假大嘴描边壳、远端噪点与刘海污染", () => {
    const w = 120;
    const h = 120;
    const skin: [number, number, number, number] = [247, 223, 218, 255];
    const lip: [number, number, number, number] = [180, 82, 92, 255];
    const hair: [number, number, number, number] = [150, 40, 42, 255];

    const faceBase = makeBuf(w, h, skin);
    const orig = makeBuf(w, h, skin);
    // 原画小嘴
    fillRect(orig, 52, 54, 68, 62, lip);
    // 原画顶部一缕刘海进入嘴鼻膨胀框内
    fillRect(orig, 46, 40, 74, 48, hair);

    const upperMask = new Uint8Array(w * h);
    for (let y = 40; y < 48; y++) {
      for (let x = 46; x < 74; x++) upperMask[y * w + x] = 255;
    }

    // 生成式假大嘴（外扩带深色描边壳 + 远端 1px 孤立噪点）
    const proposal = makeBuf(w, h, [0, 0, 0, 0]);
    fillRect(proposal, 42, 46, 78, 76, [60, 20, 20, 140]);
    fillRect(proposal, 46, 50, 74, 72, [215, 110, 120, 255]);
    fillRect(proposal, 4, 4, 6, 6, [120, 40, 40, 255]);

    const res = diffMatteFromUnderlay({ orig, underlay: faceBase, proposal, upperOccluderMask: upperMask });
    expect(res.beforeRmse).toBeGreaterThan(20);
    expect(res.afterRmse).toBeLessThan(2);
    expect(res.mattePixels).toBeGreaterThan(100);

    // 假大嘴外圈像素应为全透明（无假描边壳，无方形肤色块）
    expect(res.rgba.data[(74 * w + 60) * 4 + 3]).toBe(0);
    // 远端噪点附近不得被纳入
    expect(res.rgba.data[(5 * w + 5) * 4 + 3]).toBe(0);
    // 刘海区域被 upperOccluderMask 排除
    expect(res.rgba.data[(44 * w + 60) * 4 + 3]).toBe(0);
    // 真实小嘴核心像素精确还原原画唇色
    const mIdx = (58 * w + 60) * 4;
    expect(res.rgba.data[mIdx + 3]).toBe(255);
    expect(res.rgba.data[mIdx]).toBe(lip[0]);
    expect(res.rgba.data[mIdx + 1]).toBe(lip[1]);
  });

  test("extractResidualAccessories 无损捞回 2px 细长遗漏发尾", () => {
    const w = 100;
    const h = 100;
    const orig = makeBuf(w, h, [0, 0, 0, 0]);
    fillRect(orig, 20, 20, 70, 80, [180, 150, 160, 255]);
    // 遗漏的 2px 宽、35px 长外围发尾
    fillRect(orig, 82, 20, 84, 55, [190, 60, 65, 255]);

    const body = makeBuf(w, h, [0, 0, 0, 0]);
    fillRect(body, 20, 20, 70, 80, [180, 150, 160, 255]);

    const res = extractResidualAccessories(orig, [{ name: "body_torso", left: 0, top: 0, rgba: body }]);
    expect(res.layer).not.toBeNull();
    expect(res.rescuedComponents).toBe(1);
    expect(res.rescuedPixels).toBeGreaterThanOrEqual(70);
    expect(res.rmseAfter).toBeLessThan(res.rmseBefore);
    expect(res.rmseAfter).toBeLessThan(1);
  });

  test("layer-postprocess 保护底层防挖洞、扣除重复躯干重影并清除非半透明假描边壳", () => {
    const w = 64;
    const h = 64;
    const skin: [number, number, number, number] = [245, 220, 215, 255];
    const sleeve: [number, number, number, number] = [235, 235, 245, 255];
    const veil: [number, number, number, number] = [180, 220, 255, 110];
    const orig = makeBuf(w, h, skin);
    fillRect(orig, 8, 8, 24, 24, sleeve);
    fillRect(orig, 30, 8, 44, 24, [240, 240, 240, 255]);

    // 底层脸底 & 躯干 & 眼白 & 手臂重影 & 假描边鼻口 & 半透明羽翼
    const backHair = makeBuf(w, h, skin);
    const faceBase = makeBuf(w, h, skin);
    const torso = makeBuf(w, h, [0, 0, 0, 0]);
    fillRect(torso, 8, 8, 24, 24, sleeve); // 与 arms_hands 和原画双重雷同的重影

    const arms = makeBuf(w, h, [0, 0, 0, 0]);
    fillRect(arms, 8, 8, 24, 24, sleeve);

    const sclera = makeBuf(w, h, [0, 0, 0, 0]);
    fillRect(sclera, 30, 8, 44, 24, [240, 240, 240, 255]);

    const fakeOutline = makeBuf(w, h, [0, 0, 0, 0]);
    fillRect(fakeOutline, 48, 30, 56, 38, [40, 10, 10, 80]); // 半透明假深色描边壳，下方 faceBase 精确匹配 orig

    const wing = makeBuf(w, h, [0, 0, 0, 0]);
    fillRect(wing, 48, 8, 58, 18, veil);

    const pp = applyAcceleratorPostProcess(
      [
        { name: "back_hair", left: 0, top: 0, rgba: backHair, meta: {} },
        { name: "body_torso", left: 0, top: 0, rgba: torso, meta: {} },
        { name: "arms_hands", left: 0, top: 0, rgba: arms, meta: {} },
        { name: "face_base", left: 0, top: 0, rgba: faceBase, meta: {} },
        { name: "eye_sclera_R", left: 0, top: 0, rgba: sclera, meta: {} },
        { name: "nose_mouth", left: 0, top: 0, rgba: fakeOutline, meta: {} },
        { name: "back_wings_L", left: 0, top: 0, rgba: wing, meta: {} },
      ],
      orig,
      { preserveSourcePixels: true, exclusiveOwnership: true, autoOrderLayers: true, bleedDepth: 0 },
    );

    const byName = new Map(pp.layers.map((l) => [l.name, l]));
    // 1) face_base 与 back_hair 绝不被挖洞
    expect(byName.get("face_base")!.rgba.data[(12 * w + 34) * 4 + 3]).toBe(255);
    expect(byName.get("back_hair")!.rgba.data[(12 * w + 34) * 4 + 3]).toBe(255);
    // 2) torso 内复制出的 arms_hands 重影应被保守扣除
    expect(byName.has("body_torso")).toBe(false);
    // 3) 非半透明 nose_mouth 上的假描边壳应被清除
    expect(byName.has("nose_mouth")).toBe(false);
    // 4) 半透明羽翼保留自身颜色（未因避让失效被硬覆盖成纯肤色）
    const wLayer = byName.get("back_wings_L")!;
    const wx = 50 - wLayer.left;
    const wy = 10 - wLayer.top;
    const wi = (wy * wLayer.rgba.width + wx) * 4;
    expect(wLayer.rgba.data[wi + 3]).toBe(veil[3]);
    expect(wLayer.rgba.data[wi]).toBeLessThan(220);
  });

  test("runDagSelfHealAndPostProcess 端到端留痕漂移与自愈记录", () => {
    const w = 80;
    const h = 80;
    const skin: [number, number, number, number] = [246, 222, 217, 255];
    const orig = makeBuf(w, h, skin);
    fillRect(orig, 34, 38, 46, 44, [185, 85, 92, 255]);
    // 外围遗漏浮羽
    orig.data.fill(0, 0, 80 * 4);
    fillRect(orig, 0, 0, w, h, [0, 0, 0, 0]);
    fillRect(orig, 12, 12, 60, 68, skin);
    fillRect(orig, 32, 36, 44, 42, [185, 85, 92, 255]);
    fillRect(orig, 68, 16, 72, 40, [250, 240, 230, 255]);

    const faceBase = makeBuf(w, h, [0, 0, 0, 0]);
    fillRect(faceBase, 12, 12, 60, 68, skin);

    const badMouth = makeBuf(w, h, [0, 0, 0, 0]);
    fillRect(badMouth, 22, 28, 54, 52, [60, 20, 20, 255]);

    const out = runDagSelfHealAndPostProcess({
      origFull: orig,
      autoSelfHeal: true,
      layers: [
        { name: "face_base", left: 0, top: 0, rgba: faceBase },
        { name: "nose_mouth", left: 0, top: 0, rgba: badMouth },
      ],
    });
    expect(out.driftFindings.some((d) => d.layerName === "nose_mouth")).toBe(true);
    expect(out.selfHeals.some((s) => s.kind === "diff_matte_from_underlay")).toBe(true);
    expect(out.selfHeals.some((s) => s.kind === "residual_rescue")).toBe(true);
    expect(out.layers.some((l) => l.name === "residual_details")).toBe(true);
  });

  test("auditPreBackfillDrift 跳过原画全透明背景，且 wing_L/wing_R 免受挖洞", () => {
    const w = 64;
    const h = 64;
    const orig = makeBuf(w, h, [0, 0, 0, 0]);
    const nose = makeBuf(w, h, [200, 50, 50, 255]);
    expect(auditPreBackfillDrift([{ name: "nose_mouth", left: 0, top: 0, rgba: nose }], orig).length).toBe(0);

    const wingColor: [number, number, number, number] = [235, 240, 250, 255];
    const origWing = makeBuf(w, h, wingColor);
    const wingL = makeBuf(w, h, wingColor);
    const arm = makeBuf(w, h, [0, 0, 0, 0]);
    fillRect(arm, 16, 16, 48, 48, wingColor);
    const pp = applyAcceleratorPostProcess(
      [
        { name: "wing_L", left: 0, top: 0, rgba: wingL, meta: {} },
        { name: "arms_hands", left: 0, top: 0, rgba: arm, meta: {} },
      ],
      origWing,
      { preserveSourcePixels: true, exclusiveOwnership: true, autoOrderLayers: true, bleedDepth: 0 },
    );
    const wOut = pp.layers.find((l) => l.name === "wing_L")!;
    expect(wOut.rgba.data[(32 * w + 32) * 4 + 3]).toBe(255);
  });
});
