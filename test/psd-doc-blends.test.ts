import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compositeRgbaBuffers, isSupportedLayerBlend } from "../src/inspection/blends";
import { blendRgb, dissolveHash } from "../src/psd-doc/blend-math";
import { PsdDocStore } from "../src/psd-doc";
import { mapPsdBlendToCubismBlend } from "../packages/live2d-editor/src/core/modelExtras";

describe("PSD 全量混合模式与 lighter color 合成", () => {
  test("lighter color 与 darker color 按 Rec.601 亮度整组选取像素", () => {
    // 源亮度更高（0.3*0.2 + 0.59*0.9 + 0.11*0.1 = 0.602 > 底 0.34）
    const lc = blendRgb("lighter color", 0.9, 0.1, 0.1, 0.2, 0.9, 0.1);
    expect(lc).toEqual([0.2, 0.9, 0.1]);
    const dc = blendRgb("darker color", 0.9, 0.1, 0.1, 0.2, 0.9, 0.1);
    expect(dc).toEqual([0.9, 0.1, 0.1]);
  });

  test("vivid/linear/pin light 与 hard mix 符合 Photoshop 公式", () => {
    expect(blendRgb("linear light", 0.5, 0.2, 0.8, 0.75, 0.25, 0.5)[0]).toBeCloseTo(1.0, 5);
    expect(blendRgb("linear light", 0.5, 0.2, 0.8, 0.25, 0.25, 0.5)[0]).toBeCloseTo(0.0, 5);
    expect(blendRgb("pin light", 0.5, 0.5, 0.5, 0.1, 0.9, 0.5)).toEqual([0.2, 0.8, 0.5]);
    expect(blendRgb("hard mix", 0.6, 0.4, 0.5, 0.5, 0.5, 0.49)).toEqual([1, 0, 0]);
    const vl = blendRgb("vivid light", 0.5, 0.5, 0.5, 0.25, 0.75, 0.5);
    expect(vl[0]).toBeCloseTo(0.0, 5);
    expect(vl[1]).toBeCloseTo(1.0, 5);
  });

  test("HSL 非分离式与剪贴模式均放行并产生确定性输出", () => {
    for (const mode of ["hue", "saturation", "color", "luminosity", "lighter color", "darker color", "vivid light", "linear light", "pin light", "hard mix", "dissolve"] as const) {
      expect(isSupportedLayerBlend(mode, false, false)).toBe(true);
      expect(isSupportedLayerBlend(mode, false, true)).toBe(true);
    }
    expect(isSupportedLayerBlend("linear height", false, false)).toBe(false);
    // 红色色相 + 中灰明度，color 应保持中灰亮度
    const col = blendRgb("color", 0.5, 0.5, 0.5, 1, 0, 0);
    const lCol = 0.3 * col[0] + 0.59 * col[1] + 0.11 * col[2];
    expect(lCol).toBeCloseTo(0.5, 2);
    expect(dissolveHash(10, 20)).toBe(dissolveHash(10, 20));
    expect(dissolveHash(10, 20)).toBeGreaterThanOrEqual(0);
    expect(dissolveHash(10, 20)).toBeLessThan(1);
  });

  test("inspection compositeRgbaBuffers 支持 lighter color 与剪贴 HSL，且 dissolve 缺失 width 时显式报错", () => {
    const dst = new Uint8ClampedArray([200, 30, 30, 255]);
    const src = new Uint8ClampedArray([40, 230, 40, 255]);
    compositeRgbaBuffers(dst, src, 1, "lighter color", false, 1);
    expect([dst[0], dst[1], dst[2], dst[3]]).toEqual([40, 230, 40, 255]);
    const dstClip = new Uint8ClampedArray([128, 128, 128, 255]);
    const srcClip = new Uint8ClampedArray([255, 0, 0, 255]);
    compositeRgbaBuffers(dstClip, srcClip, 1, "color", true, 1);
    expect(dstClip[0]!).toBeGreaterThan(dstClip[1]!);
    expect(() => compositeRgbaBuffers(dst, src, 0.5, "dissolve", false)).toThrow(/width/);
    expect(() => compositeRgbaBuffers(dst, src, 0.5, "linear height", false, 1)).toThrow(/不支持/);
  });

  test("mapPsdBlendToCubismBlend 区分精确映射与显式近似", () => {
    expect(mapPsdBlendToCubismBlend("linear light")).toEqual({ colorBlend: "LINEAR_LIGHT", approximated: false });
    expect(mapPsdBlendToCubismBlend("hue")).toEqual({ colorBlend: "HUE", approximated: false });
    expect(mapPsdBlendToCubismBlend("lighter color")).toEqual({ colorBlend: "LIGHTEN", approximated: true });
    expect(mapPsdBlendToCubismBlend("dissolve").approximated).toBe(true);
  });

  test("实测 0f86 原始 input.psd（含可见 lighter color 图层）可完整合成不报错", async () => {
    const psdPath = join(process.cwd(), "data/sessions/20261220-223157-0f86/input.psd");
    if (!existsSync(psdPath)) return;
    const tmp = await mkdtemp(join(tmpdir(), "psd-blend-test-"));
    try {
      const store = new PsdDocStore(tmp);
      const rev = await store.initFromPsd(psdPath);
      const rgba = await store.renderComposite(rev.revId);
      expect(rgba.width).toBeGreaterThan(0);
      expect(rgba.data.byteLength).toBeGreaterThan(1000);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 30000);
});
