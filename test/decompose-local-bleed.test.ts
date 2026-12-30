import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeLocalBleedFill } from "../src/decompose/local-bleed-inpaint";
import { DecomposeService, rgbaBufferToPng, type RgbaBuffer } from "../src/decompose";
import { closePsdDocWorker } from "../src/psd-doc";

afterAll(async () => {
  await closePsdDocWorker();
});

function makeBuf(w: number, h: number, fn: (x: number, y: number) => [number, number, number, number]): RgbaBuffer {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b, a] = fn(x, y);
      const o = (y * w + x) * 4;
      data[o] = r;
      data[o + 1] = g;
      data[o + 2] = b;
      data[o + 3] = a;
    }
  }
  return { width: w, height: h, data };
}

describe("decompose local-bleed offline EDT fill", () => {
  test("仅填充 fillMask、跳过切边深色描线并 100% 保留已知源像素与半透明 Alpha", () => {
    const w = 80;
    const h = 60;
    // 左侧 x<40 是纯净蓝色翼膜，切口 x=36..39 画 4px 黑描线模拟衣物压边
    const src = makeBuf(w, h, (x, y) => {
      if (x >= 40) return [0, 0, 0, 0];
      if (x >= 36) return [10, 10, 10, 255];
      // y < 10 做半透明薄翼校验
      const a = y < 10 ? 150 : 255;
      return [80, 150, 230, a];
    });
    const fillMask = new Uint8Array(w * h);
    for (let y = 10; y < 50; y++) {
      for (let x = 40; x < 62; x++) fillMask[y * w + x] = 255;
    }
    const res = computeLocalBleedFill(src, {
      fillMask,
      expandPx: 30,
      erodeSourcePx: 6,
      smoothPasses: [15, 9, 5],
    });
    expect(res.filledPixels).toBeGreaterThan(500);

    // 原始已知像素逐字节不变
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < 40; x++) {
        const o = (y * w + x) * 4;
        expect(res.rgba.data[o]).toBe(src.data[o]);
        expect(res.rgba.data[o + 1]).toBe(src.data[o + 1]);
        expect(res.rgba.data[o + 2]).toBe(src.data[o + 2]);
        expect(res.rgba.data[o + 3]).toBe(src.data[o + 3]);
      }
    }
    // 填充区取自内部蓝色而非边缘黑色描线
    const sampleOff = (30 * w + 48) * 4;
    expect(res.rgba.data[sampleOff + 3]).toBeGreaterThan(200);
    expect(res.rgba.data[sampleOff + 2]).toBeGreaterThan(180);
    expect(res.rgba.data[sampleOff]).toBeLessThan(120);
    // fillMask 外透明区仍保持全透明
    expect(res.rgba.data[(5 * w + 55) * 4 + 3]).toBe(0);
  });

  test("DecomposeService.localBleedLayer 原位保留 lyid 并产出新修订", async () => {
    const dir = await mkdtemp(join(tmpdir(), "l2a-bleed-"));
    try {
      const pngBuf = rgbaBufferToPng(
        makeBuf(64, 64, (x, y) => (x >= 10 && x < 34 && y >= 10 && y < 54 ? [70, 140, 220, 255] : [0, 0, 0, 0])),
      );
      const svc = new DecomposeService({ sessionId: "s-bleed", sessionDir: dir, engine: "live2d" });
      await svc.initFromUpload(new Uint8Array(pngBuf), "wing.png");
      const before = await svc.inspect();
      const targetLyid = before.layers[0]!.lyid;
      const out = await svc.localBleedLayer({
        targetLyid,
        fillRect: { x: 34, y: 12, width: 16, height: 40 },
        expandPx: 20,
        erodeSourcePx: 3,
      });
      expect(out.filledPixels).toBeGreaterThan(200);
      expect(out.state.layers.length).toBe(1);
      expect(out.state.layers[0]!.lyid).toBe(targetLyid);
      expect(out.revId).not.toBe(before.revId);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("localBleedLayer 强制拦截 expandPx > 48、平滑窗口 > 25 与超面积 > 40000px 涂抹", async () => {
    const dir = await mkdtemp(join(tmpdir(), "l2a-bleed-guard-"));
    try {
      const pngBuf = rgbaBufferToPng(
        makeBuf(260, 260, (x, y) => (x < 30 && y < 250 ? [120, 40, 50, 255] : [0, 0, 0, 0])),
      );
      const svc = new DecomposeService({ sessionId: "s-bleed-guard", sessionDir: dir, engine: "live2d" });
      await svc.initFromUpload(new Uint8Array(pngBuf), "hair.png");
      const before = await svc.inspect();
      const targetLyid = before.layers[0]!.lyid;

      await expect(
        svc.localBleedLayer({ targetLyid, fillRect: { x: 30, y: 10, width: 60, height: 60 }, expandPx: 120 }),
      ).rejects.toThrow("expandPx=120");

      await expect(
        svc.localBleedLayer({
          targetLyid,
          fillRect: { x: 30, y: 10, width: 40, height: 40 },
          expandPx: 32,
          smoothPasses: [9, 39],
        }),
      ).rejects.toThrow("39px");

      // 每次 48px 窄条但总面积超过 40000px，也必须拒收
      const bigPng = rgbaBufferToPng(
        makeBuf(1200, 1200, (x) => (x >= 200 && x < 240 ? [120, 40, 50, 255] : [0, 0, 0, 0])),
      );
      const bigDir = await mkdtemp(join(tmpdir(), "l2a-bleed-area-"));
      try {
        const bigSvc = new DecomposeService({ sessionId: "s-bleed-area", sessionDir: bigDir, engine: "live2d" });
        await bigSvc.initFromUpload(new Uint8Array(bigPng), "big.png");
        const bigTarget = (await bigSvc.inspect()).layers[0]!.lyid;
        await expect(
          bigSvc.localBleedLayer({
            targetLyid: bigTarget,
            fillRect: { x: 240, y: 0, width: 48, height: 1100 },
            expandPx: 48,
          }),
        ).rejects.toThrow("40000px");
      } finally {
        await rm(bigDir, { recursive: true, force: true });
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
