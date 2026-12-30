import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initializeCanvas, writePsdBuffer } from "ag-psd";
import { createCanvas } from "@napi-rs/canvas";
import { psdPreview } from "../src/library/psd-preview";

initializeCanvas((w, h) => createCanvas(w, h) as unknown as HTMLCanvasElement);

/** 使用可复现的真实 PSD 验证 worker，而不是依赖本地忽略目录的素材。 */
test("PSD 预览解码合成图并返回真实图层结构", async () => {
  const dir = await mkdtemp(join(tmpdir(), "l2a-psd-preview-"));
  try {
    const canvas = createCanvas(32, 48);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#4488aa";
    ctx.fillRect(0, 0, 32, 48);
    const bitmap = canvas as unknown as HTMLCanvasElement;
    const data = writePsdBuffer({ width: 32, height: 48, canvas: bitmap, children: [{ name: "测试图层", canvas: bitmap }] });
    const path = join(dir, "input.psd");
    await Bun.write(path, data);
    const result = await psdPreview(path);
    expect(result.width).toBe(32);
    expect(result.height).toBe(48);
    expect(result.layers[0]!.name).toBe("测试图层");
    expect([...result.png.slice(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(await psdPreview(path)).toBe(result);
  } finally { await rm(dir, { recursive: true }); }
});

test("损坏 PSD 明确失败，不返回占位原画", async () => {
  const dir = await mkdtemp(join(tmpdir(), "l2a-psd-invalid-"));
  try {
    const path = join(dir, "bad.psd");
    await Bun.write(path, "not-psd");
    await expect(psdPreview(path)).rejects.toThrow("不是有效的 PSD");
  } finally { await rm(dir, { recursive: true }); }
});
