/**
 * b12a rev-0041 暴露的质检尺子误报与反作弊边界独立回归测试（从 decompose-quality.test.ts 拆出）。
 */
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditStandaloneJointParts, renderPoseStressRsi, type PoseStressLayerInput, type RgbaBuffer } from "../src/decompose";
import { classifyPoseStressLayers, type LayerBox } from "../src/decompose/pose-stress-classify";

function makeRgba(
  w: number,
  h: number,
  fill: (x: number, y: number) => [number, number, number, number],
): RgbaBuffer {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const px = fill(x, y);
      const o = (y * w + x) * 4;
      data[o] = px[0];
      data[o + 1] = px[1];
      data[o + 2] = px[2];
      data[o + 3] = px[3];
    }
  }
  return { width: w, height: h, data };
}

function solid(w: number, h: number, rgb: [number, number, number]): RgbaBuffer {
  return makeRgba(w, h, () => [rgb[0], rgb[1], rgb[2], 255]);
}

function clampByte(v: number): number {
  const r = Math.round(v);
  return r <= 0 ? 0 : r >= 255 ? 255 : r;
}

function chalkDelta(x: number, y: number): number {
  const h = (Math.imul(x, 374761393) + Math.imul(y, 668265263)) | 0;
  const m = Math.imul(h ^ (h >>> 13), 1274126177);
  const u = ((m ^ (m >>> 16)) >>> 0) / 4294967295;
  return Math.round((u - 0.5) * 34);
}

describe("b12a rev-0041 质检误报与语义分类回归", () => {
  test("显式校验 classifyPoseStressLayers 归类：口部·原画微张/后发·主体衬底随头旋转，道具·发光特效排除", () => {
    const dummy = solid(16, 16, [200, 150, 140]);
    const layers: PoseStressLayerInput[] = [
      { lyid: 16, name: "后发·主体衬底", left: 56, top: 20, rgba: dummy, hidden: false },
      { lyid: 17, name: "身体·躯干与衣裙", left: 60, top: 82, rgba: dummy, hidden: false },
      { lyid: 19, name: "脸部·脸底与耳", left: 74, top: 38, rgba: dummy, hidden: false },
      { lyid: 20, name: "口部·原画微张", left: 94, top: 70, rgba: dummy, hidden: false },
      { lyid: 36, name: "饰品·头冠与羽饰", left: 70, top: 20, rgba: dummy, hidden: false },
      { lyid: 50, name: "道具·画右托书手与前袖", left: 126, top: 96, rgba: dummy, hidden: false },
      { lyid: 70, name: "道具·发光特效", left: 10, top: 10, rgba: dummy, hidden: false },
      { lyid: 71, name: "肩部羽饰", left: 50, top: 80, rgba: dummy, hidden: false },
      { lyid: 72, name: "脸底_发光", left: 74, top: 38, rgba: dummy, hidden: false },
    ];
    const boxes: LayerBox[] = layers.map((l) => ({
      x0: l.left, y0: l.top, x1: l.left + 16, y1: l.top + 16, cx: l.left + 8, cy: l.top + 8, empty: false,
    }));
    const cls = classifyPoseStressLayers(layers, boxes, 100);
    const idOf = (arr: number[]) => arr.map((i) => layers[i]!.lyid);
    expect(idOf(cls.head)).toContain(16);
    expect(idOf(cls.head)).toContain(20);
    expect(idOf(cls.head)).toContain(36);
    expect(idOf(cls.head)).not.toContain(71);
    expect(idOf(cls.headCore)).not.toContain(36);
    expect(idOf(cls.headBase)).toEqual([19, 72]);
    expect(idOf(cls.torsoStatic)).toContain(17);
    expect(idOf(cls.torsoStatic)).not.toContain(16);
    expect(idOf(cls.torsoStatic)).not.toContain(20);
    expect(idOf(cls.armRight)).toContain(50);
    expect(idOf(cls.props)).toContain(70);
  });

  test("后发·主体衬底随头旋转零假缝、身体·躯干与衣裙触底跳过迈步、成对闭眼+4件套张口零假残影", async () => {
    const dir = await mkdtemp(join(tmpdir(), "l2a-b12a-stress-"));
    try {
      const layers: PoseStressLayerInput[] = [
        { lyid: 16, name: "后发·主体衬底", left: 56, top: 20, rgba: solid(88, 179, [175, 48, 52]), hidden: false },
        { lyid: 17, name: "身体·躯干与衣裙", left: 60, top: 82, rgba: solid(80, 118, [65, 85, 130]), hidden: false },
        { lyid: 14, name: "后景·画左羽翼", left: 10, top: 68, rgba: solid(62, 60, [235, 238, 245]), hidden: false },
        { lyid: 15, name: "后景·画右羽翼", left: 128, top: 68, rgba: solid(62, 60, [235, 238, 245]), hidden: false },
        { lyid: 50, name: "道具·画右托书手与前袖", left: 126, top: 96, rgba: solid(40, 40, [220, 224, 232]), hidden: false },
        { lyid: 19, name: "脸部·脸底与耳", left: 74, top: 38, rgba: solid(52, 48, [242, 210, 192]), hidden: false },
        { lyid: 36, name: "饰品·头冠与羽饰", left: 70, top: 20, rgba: solid(60, 20, [245, 205, 80]), hidden: false },
        { lyid: 23, name: "眼部·画左眼白", left: 82, top: 52, rgba: solid(12, 8, [250, 250, 250]), hidden: false },
        { lyid: 24, name: "眼部·画右眼白", left: 106, top: 52, rgba: solid(12, 8, [250, 250, 250]), hidden: false },
        { lyid: 29, name: "眼部·画左上睫毛", left: 80, top: 50, rgba: solid(16, 4, [40, 24, 20]), hidden: false },
        { lyid: 30, name: "眼部·画右上睫毛", left: 104, top: 50, rgba: solid(16, 4, [40, 24, 20]), hidden: false },
        { lyid: 20, name: "口部·原画微张", left: 94, top: 70, rgba: solid(12, 6, [180, 75, 78]), hidden: false },
        { lyid: 42, name: "变体·画左闭眼", left: 80, top: 55, rgba: solid(16, 3, [40, 24, 20]), hidden: true, variantRole: "variant" },
        { lyid: 43, name: "变体·画右闭眼", left: 104, top: 55, rgba: solid(16, 3, [40, 24, 20]), hidden: true, variantRole: "variant" },
        { lyid: 38, name: "变体·口腔内底", left: 94, top: 70, rgba: solid(12, 8, [120, 35, 42]), hidden: true, variantRole: "variant" },
        { lyid: 39, name: "变体·上排牙齿", left: 95, top: 70, rgba: solid(10, 3, [250, 248, 245]), hidden: true, variantRole: "variant" },
        { lyid: 40, name: "变体·舌头", left: 96, top: 74, rgba: solid(8, 3, [215, 95, 105]), hidden: true, variantRole: "variant" },
        { lyid: 41, name: "变体·张口唇缘", left: 94, top: 70, rgba: solid(12, 8, [160, 60, 65]), hidden: true, variantRole: "variant" },
      ];
      const report = await renderPoseStressRsi({ canvas: { width: 200, height: 200 }, layers, outputDir: join(dir, "b12a-fix") });
      expect(report.metrics.hipGapPixels).toBe(0);
      expect(report.metrics.headGapPixels).toBe(0);
      expect(report.metrics.wingGapPixels).toBe(0);
      expect(report.metrics.expressionsTested).toBe(6);
      expect(report.issues.some((s) => s.includes("残影"))).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("auditStandaloneJointParts 豁免画布底边与托书手书页/夹角，但不豁免书包作弊补丁或托书手内部刀切直边", async () => {
    const dir = await mkdtemp(join(tmpdir(), "l2a-b12a-audit-"));
    try {
      const bottomCropTorso = makeRgba(120, 120, (x, y) => {
        if (x < 10 || x > 109 || y < 10) return [0, 0, 0, 0];
        const edgeDist = Math.min(x - 10, 109 - x, y - 10);
        const alpha = edgeDist < 8 ? Math.round(((edgeDist + 1) / 9) * 255) : 255;
        const g = chalkDelta(x, y);
        return [clampByte(80 + g), clampByte(95 + g), clampByte(145 + g), alpha];
      });
      const bookHand = makeRgba(120, 120, (x, y) => {
        if (x < 10 || x > 109 || y < 10 || y > 109) return [0, 0, 0, 0];
        if (x >= 78 && Math.abs(y - 60) <= (x - 78) * 0.9) return [0, 0, 0, 0];
        const edgeDist = Math.min(x - 10, 109 - x, y - 10, 109 - y);
        const alpha = edgeDist < 6 ? Math.round(((edgeDist + 1) / 7) * 255) : 255;
        if (x >= 28 && x <= 68 && y >= 32 && y <= 84) return [248, 248, 246, alpha];
        const g = chalkDelta(x, y);
        return [clampByte(190 + g), clampByte(145 + g), clampByte(115 + g), alpha];
      });

      const okRes = await auditStandaloneJointParts({
        canvas: { width: 200, height: 200 },
        layers: [
          { lyid: 17, name: "身体·躯干与衣裙", left: 40, top: 80, rgba: bottomCropTorso, hidden: false },
          { lyid: 50, name: "道具·画右托书手与前袖", left: 10, top: 10, rgba: bookHand, hidden: false },
        ],
        outputDir: join(dir, "ok"),
      });
      expect(okRes.passed).toBe(true);

      // 书包不可被托书豁免误伤放行
      const bagRes = await auditStandaloneJointParts({
        canvas: { width: 200, height: 200 },
        layers: [{ lyid: 88, name: "背包·书包", left: 10, top: 10, rgba: bookHand, hidden: false }],
        outputDir: join(dir, "bag"),
      });
      expect(bagRes.passed).toBe(false);
      expect(bagRes.issues.some((s) => s.includes("平坦几何补丁"))).toBe(true);

      // 未贴底悬空切断与托书手硬切直边必须仍被拦截
      const cutRes = await auditStandaloneJointParts({
        canvas: { width: 200, height: 200 },
        layers: [
          { lyid: 17, name: "身体·躯干与衣裙", left: 40, top: 20, rgba: bottomCropTorso, hidden: false },
          { lyid: 50, name: "道具·画右托书手与前袖", left: 40, top: 20, rgba: bottomCropTorso, hidden: false },
        ],
        outputDir: join(dir, "cut"),
      });
      expect(cutRes.passed).toBe(false);
      expect(cutRes.issues.filter((s) => s.includes("硬切直边")).length).toBe(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("v0.0.7: 光效/浮羽剥离至 staticAux，长发尾与外翼尖不再误报，大面积五官残影按 1.5% 比例判定", async () => {
    const dir = await mkdtemp(join(tmpdir(), "l2a-v007-stress-"));
    try {
      const dummy = solid(16, 16, [240, 220, 200]);
      const clsLayers: PoseStressLayerInput[] = [
        { lyid: 1, name: "光效·画左散光与细丝", left: 0, top: 0, rgba: dummy, hidden: false },
        { lyid: 2, name: "浮羽·画左翼前", left: 0, top: 0, rgba: dummy, hidden: false },
        { lyid: 3, name: "光效·书上星芒与光珠", left: 0, top: 0, rgba: dummy, hidden: false },
        { lyid: 4, name: "脸底_发光", left: 80, top: 30, rgba: dummy, hidden: false },
      ];
      const clsBoxes: LayerBox[] = clsLayers.map((l) => ({
        x0: l.left, y0: l.top, x1: l.left + 16, y1: l.top + 16, cx: l.left + 8, cy: l.top + 8, empty: false,
      }));
      const cls = classifyPoseStressLayers(clsLayers, clsBoxes, 100);
      expect(cls.staticAux.map((i) => clsLayers[i]!.lyid)).toEqual([1, 2, 3]);
      expect(cls.torsoStatic.length).toBe(0);
      expect(cls.headBase.map((i) => clsLayers[i]!.lyid)).toEqual([4]);

      // 长后发垂底 + 外翼尖叠加散光与长发时不误报颈缝/翼根撕裂；但大面积五官 1000px>1.5% 残影仍拦截
      const skin: [number, number, number] = [244, 214, 198];
      const cw = 260;
      const ch = 260;
      const faceBaseSmallNoise = makeRgba(60, 60, (x, y) => {
        if (x >= 18 && x < 20 && y >= 22 && y < 28) return [40, 25, 20, 255]; // 12px 极微杂点（< 1.5%）
        return [skin[0], skin[1], skin[2], 255];
      });
      const baseEyeLarge = solid(50, 40, [30, 20, 18]); // 2000px 受检面积，1.5% 阈值 = 30px
      const closedEyeThin = solid(50, 2, [30, 20, 18]);

      const longHairClean = await renderPoseStressRsi({
        canvas: { width: cw, height: ch },
        layers: [
          { lyid: 14, name: "后景·画左羽翼", left: 10, top: 90, rgba: solid(100, 60, [235, 240, 250]), hidden: false },
          { lyid: 16, name: "后发·主体衬底", left: 60, top: 20, rgba: solid(140, 238, [175, 48, 52]), hidden: false },
          { lyid: 17, name: "身体·躯干与衣裙", left: 90, top: 82, rgba: solid(80, 178, [65, 85, 130]), hidden: false },
          { lyid: 45, name: "光效·画左散光与细丝", left: 0, top: 60, rgba: solid(120, 140, [255, 250, 220]), hidden: false },
          { lyid: 19, name: "脸部·脸底与耳", left: 100, top: 36, rgba: faceBaseSmallNoise, hidden: false },
          { lyid: 23, name: "眼部·原画眼睛", left: 105, top: 44, rgba: baseEyeLarge, hidden: false },
          { lyid: 42, name: "变体·闭眼", left: 105, top: 64, rgba: closedEyeThin, hidden: true, variantRole: "variant" },
        ],
        outputDir: join(dir, "clean-v007"),
      });
      expect(longHairClean.metrics.headGapPixels).toBe(0);
      expect(longHairClean.metrics.wingGapPixels).toBe(0);
      expect(longHairClean.issues.some((s) => s.includes("残影"))).toBe(false);

      // 反向验证：若脸底残留大片深色底眼（10% > 1.5%），或翼根零重叠齐切，仍必须拦截
      const dirtyFace = makeRgba(60, 60, (x, y) => {
        if (x >= 10 && x < 30 && y >= 15 && y < 25) return [30, 20, 18, 255]; // 200px >> 30px
        return [skin[0], skin[1], skin[2], 255];
      });
      const failRes = await renderPoseStressRsi({
        canvas: { width: cw, height: ch },
        layers: [
          { lyid: 14, name: "后景·画左羽翼", left: 10, top: 90, rgba: solid(80, 60, [235, 240, 250]), hidden: false },
          { lyid: 17, name: "身体·躯干与衣裙", left: 90, top: 82, rgba: solid(80, 178, [65, 85, 130]), hidden: false },
          { lyid: 19, name: "脸部·脸底与耳", left: 100, top: 36, rgba: dirtyFace, hidden: false },
          { lyid: 23, name: "眼部·原画眼睛", left: 105, top: 44, rgba: baseEyeLarge, hidden: false },
          { lyid: 42, name: "变体·闭眼", left: 105, top: 64, rgba: closedEyeThin, hidden: true, variantRole: "variant" },
        ],
        outputDir: join(dir, "fail-v007"),
      });
      expect(failRes.metrics.wingGapPixels ?? 0).toBeGreaterThan(8);
      expect(failRes.issues.some((s) => s.includes("残影"))).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("v0.0.8: 角色视角 _L/_R 按屏幕几何定翼根支点；排除 residual_details、纯白高光与羽翼锯齿误报", async () => {
    const dir = await mkdtemp(join(tmpdir(), "l2a-v008-"));
    try {
      const cw = 240;
      const ch = 200;
      const body = solid(60, 120, [210, 200, 195]);
      // 角色视角命名：back_wings_R 在画左 (30..102)，back_wings_L 在画右 (138..210)，翼根均向躯干 (90..150) 叠合 12px
      const overlapOk = await renderPoseStressRsi({
        canvas: { width: cw, height: ch },
        layers: [
          { lyid: 2, name: "back_wings_R", left: 30, top: 60, rgba: solid(72, 60, [225, 232, 245]), hidden: false },
          { lyid: 3, name: "back_wings_L", left: 138, top: 60, rgba: solid(72, 60, [225, 232, 245]), hidden: false },
          { lyid: 5, name: "body_torso", left: 90, top: 50, rgba: body, hidden: false },
        ],
        outputDir: join(dir, "char-pov-ok"),
      });
      expect(overlapOk.metrics.wingGapPixels).toBe(0);

      // 同样角色视角命名，但翼根零重叠齐切 -> 仍必须检出撕裂
      const flushBad = await renderPoseStressRsi({
        canvas: { width: cw, height: ch },
        layers: [
          { lyid: 2, name: "back_wings_R", left: 30, top: 60, rgba: solid(60, 60, [225, 232, 245]), hidden: false },
          { lyid: 3, name: "back_wings_L", left: 150, top: 60, rgba: solid(60, 60, [225, 232, 245]), hidden: false },
          { lyid: 5, name: "body_torso", left: 90, top: 50, rgba: body, hidden: false },
        ],
        outputDir: join(dir, "char-pov-bad"),
      });
      expect(flushBad.metrics.wingGapPixels ?? 0).toBeGreaterThan(8);

      // 羽翼层：含 255 纯白逆光高光 + 锐利 V 形锯齿 -> 不误报平坦或 V 缺角；但仍跳过 residual_details
      const whiteHighlightWing = makeRgba(120, 120, (x, y) => {
        if (x < 10 || x > 109 || y < 10 || y > 109) return [0, 0, 0, 0];
        if (x >= 78 && Math.abs(y - 60) <= (x - 78) * 0.9) return [0, 0, 0, 0];
        const edgeDist = Math.min(x - 10, 109 - x, y - 10, 109 - y);
        const alpha = edgeDist < 6 ? Math.round(((edgeDist + 1) / 7) * 255) : 255;
        if (x >= 24 && x <= 68 && y >= 24 && y <= 76) return [255, 255, 255, alpha];
        const g = chalkDelta(x, y);
        return [clampByte(215 + g), clampByte(222 + g), clampByte(235 + g), alpha];
      });
      const flatCheatWing = makeRgba(120, 120, (x, y) => {
        if (x < 10 || x > 109 || y < 10 || y > 109) return [0, 0, 0, 0];
        const edgeDist = Math.min(x - 10, 109 - x, y - 10, 109 - y);
        const alpha = edgeDist < 6 ? Math.round(((edgeDist + 1) / 7) * 255) : 255;
        if (x >= 24 && x <= 68 && y >= 24 && y <= 76) return [230, 224, 214, alpha];
        const g = chalkDelta(x, y);
        return [clampByte(215 + g), clampByte(222 + g), clampByte(235 + g), alpha];
      });
      const razorWing = makeRgba(120, 120, (x, y) => {
        if (x < 10 || x > 109 || y < 10 || y > 109) return [0, 0, 0, 0];
        return [220, 228, 240, 255];
      });
      const auditOk = await auditStandaloneJointParts({
        canvas: { width: 200, height: 200 },
        layers: [
          { lyid: 2, name: "back_wings_R", left: 10, top: 10, rgba: whiteHighlightWing, hidden: false },
          { lyid: 25, name: "residual_details", left: 10, top: 10, rgba: razorWing, hidden: false },
        ],
        outputDir: join(dir, "audit-ok"),
      });
      expect(auditOk.passed).toBe(true);
      expect(auditOk.parts.map((p) => p.lyid)).toEqual([2]);

      const auditBad = await auditStandaloneJointParts({
        canvas: { width: 200, height: 200 },
        layers: [
          { lyid: 3, name: "back_wings_L", left: 10, top: 10, rgba: flatCheatWing, hidden: false },
          { lyid: 4, name: "back_wings_R", left: 10, top: 10, rgba: razorWing, hidden: false },
        ],
        outputDir: join(dir, "audit-bad"),
      });
      expect(auditBad.passed).toBe(false);
      expect(auditBad.issues.some((s) => s.includes("#lyid=3") && s.includes("平坦几何补丁"))).toBe(true);
      expect(auditBad.issues.some((s) => s.includes("#lyid=4") && s.includes("硬切直边"))).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
