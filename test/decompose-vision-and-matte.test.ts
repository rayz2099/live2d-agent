import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isBlockingJointAuditIssue } from "../src/agent/decompose-extension";
import { isReadOnlyToolForGrillMe } from "../src/agent/grill-me-guard";
import { evaluateColorFilterMask, validateColorFilterSpec } from "../src/decompose/color-matte";
import { eraseLayerRegion } from "../src/decompose/layer-cleanup";
import { buildSelectionMask, computeMaskReassignment } from "../src/decompose/layer-postprocess";
import { renderLayerVisionInspection } from "../src/decompose/layer-vision";
import { computeLocalBleedFill } from "../src/decompose/local-bleed-inpaint";
import { renderPoseStressRsi } from "../src/decompose/pose-stress-rsi";
import { restoreLayerSourceOp } from "../src/decompose/service-cleanup-ops";
import { applyAffineClonePatch, fillClosedInteriorHoles } from "../src/decompose/texture-patch";
import { encodePngRgba, PsdDocStore, type RgbaBuffer } from "../src/psd-doc";

function makeBuf(w: number, h: number, fill: (x: number, y: number) => [number, number, number, number]): RgbaBuffer {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b, a] = fill(x, y);
      const o = (y * w + x) * 4;
      data[o] = r; data[o + 1] = g; data[o + 2] = b; data[o + 3] = a;
    }
  }
  return { width: w, height: h, data };
}

function px(buf: RgbaBuffer, x: number, y: number): [number, number, number, number] {
  const o = (y * buf.width + x) * 4;
  return [buf.data[o]!, buf.data[o + 1]!, buf.data[o + 2]!, buf.data[o + 3]!];
}

describe("color-matte 确定性色彩软遮罩", () => {
  test("channel_diff + allOf 精确区分红发与白蓝羽翼，并校验非法参数", () => {
    const img = makeBuf(3, 1, (x) => {
      if (x === 0) return [210, 90, 80, 255]; // 红发
      if (x === 1) return [230, 240, 255, 255]; // 白蓝羽翼
      return [120, 120, 120, 255]; // 灰过渡
    });
    const redMask = evaluateColorFilterMask(img, {
      mode: "channel_diff",
      channelA: "r",
      channelB: "b",
      threshold: 20,
      softness: 40,
      allOf: [{ mode: "saturation_range", min: 0.3, max: 1, softness: 0.05 }],
    });
    expect(redMask[0]!).toBeGreaterThan(0.95);
    expect(redMask[1]!).toBeLessThan(0.05);
    expect(redMask[2]!).toBeLessThan(0.05);

    const exMask = evaluateColorFilterMask(img, {
      mode: "exclude_color",
      excludeRgbs: [[210, 90, 80]],
      tolerance: 15,
      softness: 10,
    });
    expect(exMask[0]!).toBeLessThan(0.05);
    expect(exMask[1]!).toBeGreaterThan(0.95);

    expect(() =>
      validateColorFilterSpec({ mode: "luma_range", min: 200, max: 100 }),
    ).toThrow();
    expect(() =>
      validateColorFilterSpec({ mode: "channel_diff", channelA: "r", channelB: "b", threshold: 0, softness: 0 }),
    ).toThrow();
  });
});

describe("texture-patch 封闭内孔填补与仿射纹理克隆", () => {
  test("fillClosedInteriorHoles 仅补封闭小孔，绝不封死触边开放羽缝", () => {
    const buf = makeBuf(30, 30, (x, y) => {
      // 封闭内孔：[10..12, 10..12]
      if (x >= 10 && x <= 12 && y >= 10 && y <= 12) return [0, 0, 0, 0];
      // 开放羽缝：从顶边 y=0 一直切到 y=12 在 x=22
      if (x === 22 && y <= 12) return [0, 0, 0, 0];
      if (x >= 2 && x <= 27 && y >= 0 && y <= 27) return [220, 230, 250, 255];
      return [0, 0, 0, 0];
    });
    const res = fillClosedInteriorHoles(buf);
    expect(res.holeCount).toBe(1);
    expect(res.filledPixels).toBe(9);
    expect(px(res.rgba, 11, 11)[3]).toBe(255);
    expect(px(res.rgba, 22, 6)[3]).toBe(0);
    expect(px(res.rgba, 22, 12)[3]).toBe(0);
  });

  test("applyAffineClonePatch 支持 flipX 镜像克隆与自动扩边，保留透明空缺填充模式", () => {
    // 左侧有条纹羽毛，右侧留空；将左侧水平镜像克隆至右侧并向外扩张 bbox
    const target = makeBuf(40, 30, (x, y) => {
      if (x >= 4 && x <= 18 && y >= 5 && y <= 24) {
        return x % 4 < 2 ? [230, 240, 255, 255] : [180, 200, 235, 255];
      }
      return [0, 0, 0, 0];
    });
    const res = applyAffineClonePatch(target, 0, 0, target, 0, 0, {
      sourceRect: { x: 4, y: 5, width: 15, height: 20 },
      destRect: { x: 30, y: 5, width: 15, height: 20 },
      flipX: true,
      featherPx: 2,
      erodeSourcePx: 0,
      onlyFillTransparent: true,
    });
    expect(res.left).toBe(0);
    expect(res.rgba.width).toBe(45);
    expect(res.patchedPixels).toBeGreaterThan(200);
    expect(px(res.rgba, 37, 14)[3]).toBeGreaterThan(240);
  });
});

describe("layer-vision 高清网格视检", () => {
  test("rgba / alpha / overlap / composite_diff 均输出合法 PNG 与精确统计", () => {
    const target = makeBuf(40, 40, (x, y) => {
      if (x >= 18 && x <= 20 && y >= 18 && y <= 20) return [0, 0, 0, 0]; // 封闭内孔 9px
      if (x >= 8 && x <= 32 && y >= 8 && y <= 32) return [210, 220, 250, x === 8 ? 120 : 255];
      return [0, 0, 0, 0];
    });
    const peer = makeBuf(40, 40, (x, y) => (x >= 24 && x <= 36 && y >= 10 && y <= 30 ? [220, 80, 80, 255] : [0, 0, 0, 0]));
    const orig = makeBuf(40, 40, () => [200, 200, 200, 255]);

    const rgbaRes = renderLayerVisionInspection({
      view: "rgba",
      canvasWidth: 40,
      canvasHeight: 40,
      target: { lyid: 2, name: "WingL", left: 0, top: 0, rgba: target },
    });
    expect(rgbaRes.png.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    expect(rgbaRes.enclosedHolePixels).toBe(9);
    expect(rgbaRes.rgbQuantiles).not.toBeNull();

    const alphaRes = renderLayerVisionInspection({
      view: "alpha",
      canvasWidth: 40,
      canvasHeight: 40,
      target: { lyid: 2, name: "WingL", left: 0, top: 0, rgba: target },
    });
    expect(alphaRes.enclosedHolePixels).toBe(9);
    expect(alphaRes.semiTransparentPixels).toBeGreaterThan(0);

    const ovRes = renderLayerVisionInspection({
      view: "overlap",
      canvasWidth: 40,
      canvasHeight: 40,
      target: { lyid: 2, name: "WingL", left: 0, top: 0, rgba: target },
      comparePeers: [{ lyid: 8, name: "Hair", left: 0, top: 0, rgba: peer }],
    });
    expect(ovRes.overlapPixels).toBeGreaterThan(0);
    expect(ovRes.overlappingLayers?.[0]?.lyid).toBe(8);

    const diffRes = renderLayerVisionInspection({
      view: "composite_diff",
      canvasWidth: 40,
      canvasHeight: 40,
      target: { lyid: 2, name: "WingL", left: 0, top: 0, rgba: target },
      originalCanvas: orig,
      compositeCanvas: target,
    });
    expect(diffRes.png.length).toBeGreaterThan(100);
  });
});

describe("local-bleed / reassignMask / erase / restore 升级能力", () => {
  test("overwriteOpaque + excludeColor 避免把红发颜色拖进白翼污块", () => {
    // 左 0..10 为白翼干净像素，中 10..20 为待覆盖污块，右 20..30 为红发（应被排除）
    const rgba = makeBuf(30, 20, (x) => {
      if (x < 10) return [240, 245, 255, 255];
      if (x < 20) return [120, 40, 40, 255];
      return [220, 30, 30, 255];
    });
    const fillMask = new Uint8Array(30 * 20);
    for (let y = 0; y < 20; y++) {
      for (let x = 10; x < 20; x++) fillMask[y * 30 + x] = 1;
    }
    const res = computeLocalBleedFill(rgba, {
      fillMask,
      expandPx: 20,
      erodeSourcePx: 0,
      smoothPasses: [3],
      overwriteOpaque: true,
      excludeColor: { mode: "channel_diff", channelA: "r", channelB: "b", threshold: 40, softness: 20 },
      edgeFeatherPx: 2,
    });
    const [r, g, b, a] = px(res.rgba, 18, 10);
    expect(a).toBe(255);
    // 排除红发后右侧 x=18 应回填白蓝翼色而非红色拖影
    expect(b).toBeGreaterThan(220);
    expect(r).toBeGreaterThan(210);
    expect(g).toBeGreaterThan(220);
  });

  test("transfer 模式配合 colorWeights 实现 Porter-Duff OVER 精确守恒拆分，erase 支持 colorFilter", () => {
    const cw = 12;
    const ch = 1;
    // x=0..4 纯红发，x=5..6 过渡色，x=7..11 白蓝羽翼
    const fromRgba = makeBuf(cw, ch, (x) => {
      if (x < 5) return [220, 60, 60, 255];
      if (x === 5) return [180, 120, 160, 255];
      if (x === 6) return [170, 140, 165, 255];
      return [230, 240, 255, 255];
    });
    const toRgba = makeBuf(cw, ch, () => [0, 0, 0, 0]);
    const selMask = buildSelectionMask(cw, ch);
    const colorWeights = evaluateColorFilterMask(fromRgba, {
      mode: "channel_diff",
      channelA: "b",
      channelB: "r",
      threshold: -20,
      softness: 40,
    });
    const out = computeMaskReassignment({
      mode: "transfer",
      canvasWidth: cw,
      canvasHeight: ch,
      selectionMask: selMask,
      colorWeights,
      toAboveFrom: false,
      fromLayer: { lyid: 1, rgba: fromRgba, left: 0, top: 0 },
      toLayer: { lyid: 2, rgba: toRgba, left: 0, top: 0 },
      bleedDepth: 0,
    });
    const fromUpd = out.updates.find((u) => u.lyid === 1)!;
    const toUpd = out.updates.find((u) => u.lyid === 2)!;
    expect(fromUpd.rgba).not.toBeNull();
    expect(toUpd.rgba).not.toBeNull();
    const getPx = (item: typeof fromUpd, x: number): [number, number, number, number] => {
      if (!item.rgba) return [0, 0, 0, 0];
      const lx = x - item.left;
      if (lx < 0 || lx >= item.rgba.width) return [0, 0, 0, 0];
      const o = lx * 4;
      return [item.rgba.data[o]!, item.rgba.data[o + 1]!, item.rgba.data[o + 2]!, item.rgba.data[o + 3]!];
    };
    // 校验任一位置 from(上) OVER to(下) 精确还原原图 RGBA（误差 <= 2，alpha >= 254，零半透孔洞）
    for (let x = 0; x < cw; x++) {
      const top = getPx(fromUpd, x);
      const bot = getPx(toUpd, x);
      const at = top[3] / 255;
      const ab = bot[3] / 255;
      const oa = at + ab * (1 - at);
      expect(oa * 255).toBeGreaterThanOrEqual(254);
      const orig = px(fromRgba, x, 0);
      for (let c = 0; c < 3; c++) {
        const compC = (top[c]! * at + bot[c]! * ab * (1 - at)) / oa;
        expect(Math.abs(compC - orig[c]!)).toBeLessThanOrEqual(2);
      }
    }
    // 纯红发保留在 fromUpd，白蓝羽翼完整迁入 toUpd
    expect(getPx(fromUpd, 0)[3]).toBe(255);
    expect(getPx(toUpd, 0)[3]).toBe(0);
    expect(getPx(fromUpd, 11)[3]).toBe(0);
    expect(getPx(toUpd, 11)[3]).toBe(255);

    const erased = eraseLayerRegion(fromRgba, 0, 0, {
      colorFilter: { mode: "channel_diff", channelA: "r", channelB: "b", threshold: 20, softness: 40 },
    });
    expect(px(erased.rgba, 0, 0)[3]).toBe(0);
    expect(px(erased.rgba, 11, 0)[3]).toBe(255);
  });

  test("restoreLayerSourceOp 支持无 original.png 的 PSD 工程并支持 fromRevId 还原", async () => {
    const root = await mkdtemp(join(tmpdir(), "decomp-restore-"));
    try {
      const store = new PsdDocStore(root);
      const srcPng = join(root, "seed.png");
      await Bun.write(srcPng, encodePngRgba(makeBuf(20, 20, () => [80, 140, 220, 255])));
      await store.initFromPng(srcPng, "Wing");
      // 模拟擦除区域：把 [5..14, 5..14] 清空为透明
      const head0 = await store.getHead();
      const origRev = head0.revId;
      const erased = makeBuf(20, 20, (x, y) => (x >= 5 && x <= 14 && y >= 5 && y <= 14 ? [0, 0, 0, 0] : [80, 140, 220, 255]));
      await store.applyOps([{ op: "replace_layer_pixels", lyid: 1, pixels: erased, left: 0, top: 0 }], "erase");

      // 无 decompose/original.png 时自动从 rev-0001 还原成功
      const res1 = await restoreLayerSourceOp(store, join(root, "decompose"), {
        targetLyid: 1,
        regionRect: { x: 6, y: 6, width: 6, height: 6 },
      });
      expect(res1.changed).toBe(true);
      expect(res1.affectedPixels).toBe(36);
      const after1 = await store.loadLayerRgba(1);
      expect(px(after1, 8, 8)).toEqual([80, 140, 220, 255]);

      // 显式指定不存在的 fromRevId 应抛错
      await expect(
        restoreLayerSourceOp(store, join(root, "decompose"), {
          targetLyid: 1,
          fromRevId: "rev-9999",
          regionRect: { x: 0, y: 0, width: 4, height: 4 },
        }),
      ).rejects.toThrow();

      // 显式指定合法 fromRevId 还原与第一次不重叠的 [12..14, 12..14]（9px）
      const res2 = await restoreLayerSourceOp(store, join(root, "decompose"), {
        targetLyid: 1,
        fromRevId: origRev,
        regionRect: { x: 12, y: 12, width: 3, height: 3 },
      });
      expect(res2.changed).toBe(true);
      expect(res2.affectedPixels).toBe(9);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("pose-stress-rsi 与 grill-me 只读白名单", () => {
  test("静态下身不误报髋撕裂，非静态翅膀 ±12° 扇动写入 wingGapPixels", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "pose-stress-wing-"));
    try {
      const torso = makeBuf(40, 60, () => [220, 180, 180, 255]);
      const wingL = makeBuf(30, 30, () => [230, 240, 255, 255]);
      const skirtStatic = makeBuf(44, 30, () => [200, 100, 140, 255]);
      const report = await renderPoseStressRsi({
        canvas: { width: 120, height: 120 },
        outputDir: outDir,
        layers: [
          { lyid: 1, name: "左翼 WingL", left: 10, top: 20, rgba: wingL, hidden: false },
          { lyid: 2, name: "躯干 torso", left: 40, top: 15, rgba: torso, hidden: false },
          { lyid: 3, name: "下身裙摆 static", left: 38, top: 72, rgba: skirtStatic, hidden: false },
        ],
      });
      expect(report.metrics.hipGapPixels).toBe(0);
      expect(report.metrics.wingGapPixels).toBeDefined();
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("grill-me 白名单放行拆图只读自检工具，joints-audit 严重度正确阻断", () => {
    expect(isReadOnlyToolForGrillMe("decompose_inspect_layer", {})).toBe(true);
    expect(isReadOnlyToolForGrillMe("decompose_audit_l2d", {})).toBe(true);
    expect(isReadOnlyToolForGrillMe("decompose_verify_rsi", {})).toBe(true);
    expect(isReadOnlyToolForGrillMe("decompose_pose_stress_rsi", {})).toBe(true);
    expect(isReadOnlyToolForGrillMe("decompose_run_script", {})).toBe(false);
    expect(isReadOnlyToolForGrillMe("decompose_smart_inpaint", {})).toBe(false);

    expect(isBlockingJointAuditIssue("#lyid=2「WingL」含 5.5% 零颗粒平坦几何补丁（疑似平涂）")).toBe(true);
    expect(isBlockingJointAuditIssue("#lyid=2「WingL」含 4.2% 零颗粒平坦几何补丁（轻微）")).toBe(false);
    expect(isBlockingJointAuditIssue("#lyid=2「WingL」外轮廓存在 93px 锐利内凹缺角")).toBe(true);
    expect(isBlockingJointAuditIssue("#lyid=2「WingL」外轮廓存在 18px 锐利内凹缺角")).toBe(false);
    expect(isBlockingJointAuditIssue("#lyid=3「WingR」存在 65px 未羽化轴向硬切直边")).toBe(true);
    expect(isBlockingJointAuditIssue("#lyid=3「WingR」存在 35px 未羽化轴向硬切直边")).toBe(false);
    expect(isBlockingJointAuditIssue("#lyid=3「WingR」内部存在贯穿式暗色拼接线")).toBe(true);
  });
});
