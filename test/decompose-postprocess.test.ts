import { describe, expect, test } from "bun:test";
import { autoOrderLayersBottomToTop } from "../src/decompose/layer-order";
import {
  applyAcceleratorPostProcess,
  buildSelectionMask,
  computeMaskReassignment,
} from "../src/decompose/layer-postprocess";
import type { RgbaBuffer } from "../src/decompose/types";

function makeBuf(
  w: number,
  h: number,
  fill: (x: number, y: number) => [number, number, number, number],
): RgbaBuffer {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b, a] = fill(x, y);
      const o = (y * w + x) * 4;
      data[o] = r;
      data[o + 1] = g;
      data[o + 2] = b;
      data[o + 3] = a;
    }
  }
  return { width: w, height: h, data };
}

function px(buf: RgbaBuffer, x: number, y: number): [number, number, number, number] {
  const o = (y * buf.width + x) * 4;
  return [buf.data[o]!, buf.data[o + 1]!, buf.data[o + 2]!, buf.data[o + 3]!];
}

describe("拆图 P0/P1 核心后处理与自动层级校正", () => {
  test("autoOrderLayersBottomToTop 自动把翅膀排在人物后方、刘海排在脸部前方", () => {
    const dummy = makeBuf(8, 8, () => [200, 100, 100, 255]);
    const input = [
      { name: "前发刘海", rgba: dummy, left: 0, top: 0 },
      { name: "蝶翼", rgba: dummy, left: 0, top: 0 },
      { name: "人物主体", rgba: dummy, left: 0, top: 0 },
      { name: "脸底", rgba: dummy, left: 0, top: 0 },
      { name: "背景", rgba: dummy, left: 0, top: 0 },
    ];
    const res = autoOrderLayersBottomToTop(input, 8, 8);
    expect(res.ordered.map((l) => l.name)).toEqual(["背景", "蝶翼", "人物主体", "脸底", "前发刘海"]);
    expect(res.moves.length).toBeGreaterThan(0);
  });

  test("preserveSourcePixels 可见区回填高清原画，遮挡区保留模型补全，互斥选项显式报错", () => {
    const source = makeBuf(20, 20, () => [10, 220, 30, 255]);
    // 底层：模糊色 (100,100,100)，右半被前景遮挡（模拟补全底图）
    const back = makeBuf(20, 20, () => [100, 100, 100, 255]);
    // 前景：右半 (x>=10) 不透明，色偏 (200, 50, 50)
    const front = makeBuf(20, 20, (x) => (x >= 10 ? [200, 50, 50, 255] : [0, 0, 0, 0]));

    expect(() =>
      applyAcceleratorPostProcess(
        [
          { name: "背景", rgba: back, left: 0, top: 0, meta: {} },
          { name: "前景", rgba: front, left: 0, top: 0, meta: {} },
        ],
        source,
        { preserveSourcePixels: true, maskOnly: true },
      ),
    ).toThrow("互斥");

    const res = applyAcceleratorPostProcess(
      [
        { name: "背景", rgba: back, left: 0, top: 0, meta: {} },
        { name: "前景", rgba: front, left: 0, top: 0, meta: {} },
      ],
      source,
      { preserveSourcePixels: true, bleedDepth: 0 },
    );

    const outBack = res.layers[0]!.rgba;
    const outFront = res.layers[1]!.rgba;
    // 左半可见底层应精确回填原画 (10,220,30)
    expect(px(outBack, 3, 5)).toEqual([10, 220, 30, 255]);
    // 右半被前景完全遮挡的底层保留模型补全色 (100,100,100)
    expect(px(outBack, 15, 5)).toEqual([100, 100, 100, 255]);
    // 右半前景可见区回填原画 (10,220,30)
    expect(px(outFront, 15 - res.layers[1]!.left, 5 - res.layers[1]!.top)).toEqual([10, 220, 30, 255]);
    expect(res.metrics.compositeRmseAfter).toBeLessThan(res.metrics.compositeRmseBefore);
  });

  test("maskOnly 仅提取遮罩使用原画 RGB，且 preserveSourceAlpha 保护透明蝶翼与外轮廓", () => {
    // 原画：左半透明蝶翼 A=128，右半透明背景 A=0
    const source = makeBuf(16, 16, (x) => (x < 8 ? [40, 160, 250, 128] : [0, 0, 0, 0]));
    // 模型误画了全不透明且色偏的像素
    const wing = makeBuf(16, 16, () => [255, 0, 0, 255]);

    const res = applyAcceleratorPostProcess(
      [{ name: "蝶翼", rgba: wing, left: 0, top: 0, meta: {} }],
      source,
      { maskOnly: true, preserveSourceAlpha: true, bleedDepth: 0 },
    );
    expect(res.layers.length).toBe(1);
    const out = res.layers[0]!;
    expect(out.left).toBe(0);
    expect(out.rgba.width).toBe(8);
    expect(px(out.rgba, 2, 2)).toEqual([40, 160, 250, 128]);
    expect(res.metrics.compositeRmseAfter).toBe(0);
  });

  test("exclusiveOwnership 清除重复人物而不误伤遮挡补底层", () => {
    const source = makeBuf(16, 16, () => [80, 180, 220, 255]);
    // 底层左半复制了原画前景（重复人物），右半是真正新补全的暖色皮肤
    const lower = makeBuf(16, 16, (x) => (x < 8 ? [82, 178, 219, 255] : [240, 190, 160, 255]));
    const upper = makeBuf(16, 16, () => [80, 180, 220, 255]);

    const res = applyAcceleratorPostProcess(
      [
        { name: "底层", rgba: lower, left: 0, top: 0, meta: {} },
        { name: "前景", rgba: upper, left: 0, top: 0, meta: {} },
      ],
      source,
      { exclusiveOwnership: true, bleedDepth: 0 },
    );
    expect(res.metrics.dedupedPixels).toBeGreaterThan(0);
    const outLower = res.layers[0]!;
    // 左半重复像素应被扣除，仅剩右半补全区域
    expect(outLower.left).toBe(8);
    expect(outLower.rgba.width).toBe(8);
  });

  test("computeMaskReassignment 支持 transfer（手指归还）、subtract（蝶翼去人）与 deduplicate", () => {
    const skirt = makeBuf(16, 16, () => [200, 200, 255, 255]);
    const hand = makeBuf(16, 16, (x) => (x < 4 ? [250, 210, 190, 255] : [0, 0, 0, 0]));
    const fingerSel = buildSelectionMask(16, 16, { x: 4, y: 4, width: 4, height: 4 }, undefined, 0);

    const transferred = computeMaskReassignment({
      mode: "transfer",
      canvasWidth: 16,
      canvasHeight: 16,
      selectionMask: fingerSel,
      fromLayer: { lyid: 1, rgba: skirt, left: 0, top: 0 },
      toLayer: { lyid: 2, rgba: hand, left: 0, top: 0 },
      bleedDepth: 0,
    });
    expect(transferred.affectedPixels).toBe(16);
    const updHand = transferred.updates.find((u) => u.lyid === 2)!;
    const updSkirt = transferred.updates.find((u) => u.lyid === 1)!;
    expect(updHand.rgba!.width).toBe(8);
    expect(px(updSkirt.rgba!, 5, 5)[3]).toBe(0);

    const wings = makeBuf(16, 16, () => [100, 150, 255, 255]);
    const person = makeBuf(16, 16, (x) => (x >= 4 && x < 12 ? [255, 200, 200, 255] : [0, 0, 0, 0]));
    const subRes = computeMaskReassignment({
      mode: "subtract",
      canvasWidth: 16,
      canvasHeight: 16,
      selectionMask: buildSelectionMask(16, 16),
      targetLayer: { lyid: 3, rgba: wings, left: 0, top: 0 },
      maskLayers: [{ lyid: 4, rgba: person, left: 0, top: 0 }],
      bleedDepth: 0,
    });
    expect(subRes.affectedPixels).toBe(128);
    expect(px(subRes.updates[0]!.rgba!, 6, 6)[3]).toBe(0);
    expect(px(subRes.updates[0]!.rgba!, 1, 6)[3]).toBe(255);

    const dedup = computeMaskReassignment({
      mode: "deduplicate",
      canvasWidth: 16,
      canvasHeight: 16,
      selectionMask: buildSelectionMask(16, 16),
      priorityLayers: [
        { lyid: 4, rgba: person, left: 0, top: 0 },
        { lyid: 3, rgba: wings, left: 0, top: 0 },
      ],
      bleedDepth: 0,
    });
    expect(px(dedup.updates.find((u) => u.lyid === 3)!.rgba!, 6, 6)[3]).toBe(0);
  });
});
