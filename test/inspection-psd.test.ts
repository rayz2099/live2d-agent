import { afterAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { writePsdBuffer } from "ag-psd";
import { compositeRgbaBuffers } from "../src/inspection/blends";
import { compositePng, layerPng, parsePsd } from "../src/inspection/psd-decode";
import { closePsdWorker, psdComposite, psdDoc, psdLayer } from "../src/inspection/psd";
import { inspectionFixture, plane } from "./fixtures/inspection-fixture";

afterAll(closePsdWorker);

/** 解码后读回真实 RGBA，像素结论不能靠元数据推断。 */
async function rgba(bytes: Uint8Array, x: number, y: number) {
  const image = await loadImage(Buffer.from(bytes));
  const ctx = createCanvas(image.width, image.height).getContext("2d");
  ctx.drawImage(image, 0, 0);
  return Array.from(ctx.getImageData(x, y, 1, 1).data);
}

test("图层树：下标 ID、负坐标、同名、隐藏与组不透明度", async () => {
  const parsed = parsePsd(inspectionFixture());
  const { doc } = parsed;
  expect([doc.width, doc.height]).toEqual([64, 48]);
  expect(doc.layers.map(l => l.id)).toEqual(["0", "1"]);
  expect(doc.layers[0]!.bounds.x).toBe(-2);
  expect(doc.layers[1]!.children.map(l => l.id)).toEqual(["1/0", "1/1", "1/2"]);
  expect(doc.layers[1]!.children[2]!.visible).toBe(false);
  expect(doc.layers[1]!.opacity).toBeCloseTo(.5, 2);
  expect(doc.issues).toEqual([]);
  expect(await rgba(compositePng(parsed), 0, 0)).toEqual([24, 48, 96, 255]);
});

test("栅格蒙版：绝对坐标、层外 defaultColor、alpha 相乘", async () => {
  const png = layerPng(parsePsd(inspectionFixture()), "1/1");
  expect((await rgba(png, 0, 0))[3]).toBe(0);
  expect((await rgba(png, 4, 4))[3]).toBe(64);
  expect((await rgba(png, 13, 13))[3]).toBe(0);
});

test("栅格蒙版：相对坐标、白色层外、disabled 保持原像素", async () => {
  const mask = { left: 0, top: 0, positionRelativeToLayer: true, defaultColor: 255, imageData: plane(4, 4, [0, 0, 0, 255]) };
  const rel = layerPng(parsePsd(inspectionFixture({ mask })), "1/0");
  expect((await rgba(rel, 0, 0))[3]).toBe(0);
  expect((await rgba(rel, 5, 5))[3]).toBe(255);
  const off = layerPng(parsePsd(inspectionFixture({ mask: { ...mask, disabled: true } })), "1/0");
  expect((await rgba(off, 0, 0))[3]).toBe(255);
});

test("已支持混合模式与剪贴蒙版放行并可单层出图，真不支持效果仍明确拦截", () => {
  for (const mode of ["multiply", "overlay", "linear dodge", "linear burn", "subtract", "divide"] as const) {
    const ok = parsePsd(inspectionFixture({ blendMode: mode }));
    expect(ok.doc.issues).toEqual([]);
    expect(layerPng(ok, "1/0").byteLength).toBeGreaterThan(0);
  }

  const clipOk = parsePsd(writePsdBuffer({
    width: 32,
    height: 32,
    imageData: plane(32, 32, [0, 0, 0, 255]),
    children: [{
      name: "pass",
      blendMode: "pass through",
      opacity: 0.85,
      children: [
        { name: "base", left: 0, top: 0, imageData: plane(16, 16, [120, 140, 160, 255]) },
        { name: "clip_norm", clipping: true, left: 0, top: 0, imageData: plane(16, 16, [200, 100, 50, 200]) },
        { name: "clip_lb", clipping: true, blendMode: "linear burn", left: 0, top: 0, imageData: plane(16, 16, [180, 180, 180, 255]) },
      ],
    }],
  }));
  expect(clipOk.doc.issues).toEqual([]);
  expect(layerPng(clipOk, "0/1").byteLength).toBeGreaterThan(0);
  expect(layerPng(clipOk, "0/2").byteLength).toBeGreaterThan(0);

  const base = { left: 8, top: 8, defaultColor: 255, imageData: plane(24, 24, [255, 255, 255, 255]) };
  expect(parsePsd(inspectionFixture({ mask: { ...base, userMaskDensity: 1 } })).doc.issues).toEqual([]);
  const feather = parsePsd(inspectionFixture({ mask: { ...base, userMaskFeather: 2 } }));
  expect(feather.doc.issues.join()).toContain("羽化");
  expect(() => layerPng(feather, "1/0")).toThrow("羽化");

  const dissolve = parsePsd(inspectionFixture({ blendMode: "dissolve" }));
  expect(dissolve.doc.layers[1]!.children[0]!.issue).toBeUndefined();
  expect(layerPng(dissolve, "1/0").byteLength).toBeGreaterThan(0);

  const clipHue = parsePsd(inspectionFixture({ clipping: true, blendMode: "hue" }));
  expect(clipHue.doc.layers[1]!.children[0]!.issue).toBeUndefined();
  expect(layerPng(clipHue, "1/0").byteLength).toBeGreaterThan(0);

  const normal = [0, 0, 255, 255];
  const ranges = { compositeGrayBlendSource: normal, compositeGraphBlendDestinationRange: normal, ranges: [{ sourceRange: normal, destRange: normal }] };
  expect(parsePsd(inspectionFixture({ blendingRanges: ranges })).doc.issues).toEqual([]);
});

test("像素级合成公式：线性减淡、线性加深、剪贴 source-atop 保 Alpha 与非法模式拒绝对退", () => {
  const dstAdd = new Uint8ClampedArray([100, 150, 200, 128]);
  compositeRgbaBuffers(dstAdd, new Uint8ClampedArray([120, 130, 100, 128]), 1, "linear dodge", false);
  expect(dstAdd[3]).toBeGreaterThan(190);
  expect(dstAdd[0]).toBeGreaterThan(135);

  const dstBurn = new Uint8ClampedArray([200, 150, 100, 255]);
  compositeRgbaBuffers(dstBurn, new Uint8ClampedArray([200, 150, 100, 255]), 1, "linear burn", false);
  expect(Array.from(dstBurn)).toEqual([145, 45, 0, 255]);

  const dstAtop = new Uint8ClampedArray([200, 150, 100, 180, 0, 0, 0, 0]);
  compositeRgbaBuffers(dstAtop, new Uint8ClampedArray([200, 150, 100, 255, 255, 255, 255, 255]), 0.5, "linear burn", true);
  expect(dstAtop[3]).toBe(180);
  expect(dstAtop[0]).toBeLessThan(200);
  expect(Array.from(dstAtop.slice(4, 8))).toEqual([0, 0, 0, 0]);

  expect(() => compositeRgbaBuffers(new Uint8ClampedArray(4), new Uint8ClampedArray(4), 1, "linear height", true)).toThrow("不支持");
});

test("本地复杂 PSD 示例解析零误报（可选）", async () => {
  const examples = [
    "data/input/examples/rain_girl/input.psd",
    "data/input/examples/qiqi_girl/input.psd",
  ].filter((p) => existsSync(p));
  for (const path of examples) {
    const bytes = new Uint8Array(await Bun.file(path).arrayBuffer());
    const { doc } = parsePsd(bytes);
    expect(doc.issues).toEqual([]);
  }
});

test("非 RGB/8bit、非法头与超大尺寸明确拒绝", () => {
  const bytes = inspectionFixture();
  const deep = Buffer.from(bytes); deep.writeUInt16BE(16, 22);
  expect(() => parsePsd(deep)).toThrow("RGB / 8bit");
  const huge = Buffer.from(bytes); huge.writeUInt32BE(1_000_000, 18);
  expect(() => parsePsd(huge)).toThrow("上限");
  expect(() => parsePsd(new Uint8Array(4))).toThrow("PSD");
});

test("常驻 worker：并发请求串行处理，失败不阻塞后续，文件改动后重新解码", async () => {
  const dir = await mkdtemp(join(tmpdir(), "psd-inspect-"));
  try {
    const path = join(dir, "a.psd");
    await Bun.write(path, inspectionFixture());
    const [doc, composite, layer] = await Promise.all([psdDoc(path), psdComposite(path), psdLayer(path, "0")]);
    expect(doc.layers).toHaveLength(2);
    expect(composite.byteLength).toBeGreaterThan(0);
    expect(layer.byteLength).toBeGreaterThan(0);
    expect(await psdLayer(path, "9").catch(e => e.status)).toBe(404);
    await Bun.write(path, inspectionFixture({ name: "renamed" }));
    expect((await psdDoc(path)).layers[1]!.children[0]!.name).toBe("renamed");
    const bad = join(dir, "bad.psd");
    await Bun.write(bad, new Uint8Array(4));
    expect(await psdDoc(bad).catch(e => e.status)).toBe(422);
    expect((await psdDoc(path)).width).toBe(64);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
