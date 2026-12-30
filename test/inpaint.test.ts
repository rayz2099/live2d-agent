import { describe, expect, test } from "bun:test";
import type { Logger } from "../src/log";
import { applyColorBleed } from "../src/inpaint/color-bleed";
import { GeminiImagesProvider } from "../src/inpaint/gemini-images";
import { RgbaImage } from "../src/inpaint/image";
import { OpenAiImagesProvider } from "../src/inpaint/openai-images";
import {
  buildOcclusionMask,
  decodeImageBytes,
  encodePngBytes,
  fuseGeneratedPatch,
  stripUniformBackdrop,
} from "../src/inpaint/raster-ops";

describe("inpaint image codec & color bleed", () => {
  test("PNG 编码与解码等价性验证", () => {
    const orig = new RgbaImage(4, 4);
    orig.setPixel(0, 0, 255, 0, 0, 255);
    orig.setPixel(1, 0, 0, 255, 0, 200);
    orig.setPixel(2, 2, 0, 0, 255, 255);
    orig.setPixel(3, 3, 255, 255, 255, 0);

    const png = orig.toPng();
    const decoded = RgbaImage.fromPng(png);
    expect(decoded.width).toBe(4);
    expect(decoded.height).toBe(4);
    expect(decoded.getPixel(0, 0)).toEqual([255, 0, 0, 255]);
    expect(decoded.getPixel(1, 0)).toEqual([0, 255, 0, 200]);
    expect(decoded.getPixel(2, 2)).toEqual([0, 0, 255, 255]);
    expect(decoded.getPixel(3, 3)).toEqual([255, 255, 255, 0]);
  });

  test("BFS 泛洪将边缘 RGB 外延到透明区域但保持 alpha=0", () => {
    const img = new RgbaImage(5, 5);
    img.setPixel(2, 2, 255, 255, 0, 255);
    const bled = applyColorBleed(img, 2);
    expect(bled.getPixel(2, 2)).toEqual([255, 255, 0, 255]);
    expect(bled.getPixel(2, 1)).toEqual([255, 255, 0, 0]);
  });
});

describe("occlusion mask & pixel-frozen fusion", () => {
  test("遮挡物轮廓与手绘增擦笔迹联合生成扩边羽化遮罩", () => {
    const occ = new RgbaImage(20, 20);
    for (let y = 6; y <= 10; y++) {
      for (let x = 6; x <= 10; x++) occ.setPixel(x, y, 40, 40, 40, 255);
    }
    const mask = buildOcclusionMask({
      roi: { x: 100, y: 100, width: 20, height: 20 },
      occluders: [occ],
      occluderBoxes: [{ x: 100, y: 100, width: 20, height: 20 }],
      strokes: [
        { mode: "add", shape: "rect", points: [114, 114, 4, 4] },
        { mode: "erase", shape: "rect", points: [106, 106, 5, 5] },
      ],
      dilatePx: 1,
      featherPx: 1,
    });
    expect(mask.getPixel(8, 8)[3]).toBe(0);
    expect(mask.getPixel(15, 15)[3]).toBeGreaterThan(200);
    expect(mask.getPixel(1, 1)[3]).toBe(0);
  });

  test("stripUniformBackdrop 从四边清除纯白底板同时保留中心高亮前景", () => {
    const img = new RgbaImage(8, 8);
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) img.setPixel(x, y, 255, 255, 255, 255);
    }
    // 中心 4x4 黑色轮廓包围一个白色衬衣高光像素
    for (let y = 2; y <= 5; y++) {
      for (let x = 2; x <= 5; x++) {
        if (x === 2 || x === 5 || y === 2 || y === 5) img.setPixel(x, y, 20, 20, 20, 255);
        else img.setPixel(x, y, 255, 255, 255, 255);
      }
    }
    const stripped = stripUniformBackdrop(img);
    expect(stripped.getPixel(0, 0)[3]).toBe(0);
    expect(stripped.getPixel(7, 7)[3]).toBe(0);
    expect(stripped.getPixel(2, 2)).toEqual([20, 20, 20, 255]);
    expect(stripped.getPixel(3, 3)).toEqual([255, 255, 255, 255]);
  });

  test("fuseGeneratedPatch 100% 冻结遮罩外原像素，仅输出补片有效邻域", () => {
    const orig = new RgbaImage(16, 16);
    const gen = new RgbaImage(16, 16);
    const mask = new RgbaImage(16, 16);
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 16; x++) {
        orig.setPixel(x, y, 250, 220, 200, 255);
        // 故意模拟生图模型对全图产生色偏
        gen.setPixel(x, y, 120, 180, 240, 255);
      }
    }
    for (let y = 6; y <= 9; y++) {
      for (let x = 6; x <= 9; x++) {
        mask.setPixel(x, y, 255, 64, 96, 255);
      }
    }
    const { fusedPreview, patchOnly } = fuseGeneratedPatch(orig, gen, mask, 2);
    // 遮罩外像素必须与原画丝毫不差
    expect(fusedPreview.getPixel(0, 0)).toEqual([250, 220, 200, 255]);
    expect(patchOnly.getPixel(0, 0)[3]).toBe(0);
    // 遮罩中心像素采用生成结果
    expect(fusedPreview.getPixel(7, 7)).toEqual([120, 180, 240, 255]);
    expect(patchOnly.getPixel(7, 7)).toEqual([120, 180, 240, 255]);
  });
});

describe("ImageEditProvider wire adapters", () => {
  test("OpenAiImagesProvider 使用 image[] 多图字段、反转 alpha 遮罩并裁回精确 ROI 尺寸", async () => {
    const target = new RgbaImage(80, 60);
    const mask = new RgbaImage(80, 60);
    mask.setPixel(40, 30, 255, 64, 96, 255);
    const exOcc = new RgbaImage(32, 32);
    const exClean = new RgbaImage(32, 32);

    const fakeOut = new RgbaImage(1536, 1024);
    for (let y = 0; y < 1024; y++) {
      for (let x = 0; x < 1536; x++) fakeOut.setPixel(x, y, 245, 210, 195, 255);
    }
    const b64 = encodePngBytes(fakeOut).toString("base64");

    const origFetch = globalThis.fetch;
    let capturedUrl = "";
    let capturedForm: FormData | null = null;
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        capturedUrl = String(input);
        capturedForm = init?.body as FormData;
        return Response.json({ data: [{ b64_json: b64 }, { b64_json: b64 }] });
      },
      { preconnect: origFetch.preconnect },
    ) as typeof fetch;

    const noopLog = { info() {}, warn() {}, error() {} } as unknown as Logger;
    try {
      const provider = new OpenAiImagesProvider(
        {
          api: "openai-images",
          model: "gpt-image-1.5",
          baseUrl: "https://gw.example/v1",
          apiKey: "sk-test",
          headers: {},
        },
        noopLog,
      );
      const res = await provider.edit({
        target,
        editMask: mask,
        context: target,
        exemplars: [{ label: "ex", occluded: exOcc, clean: exClean }],
        references: [],
        prompt: "inpaint skin",
        count: 2,
        quality: "high",
      });
      expect(capturedUrl).toBe("https://gw.example/v1/images/edits");
      const imageArr = capturedForm!.getAll("image[]");
      expect(imageArr.length).toBe(4);
      const wireMaskFile = capturedForm!.get("mask") as Blob;
      const wireMaskBytes = Buffer.from(await wireMaskFile.arrayBuffer());
      const wireMaskImg = await decodeImageBytes(wireMaskBytes);
      expect(wireMaskImg.width).toBe(1536);
      expect(wireMaskImg.height).toBe(1024);
      expect(res.candidates.length).toBe(2);
      expect(res.candidates[0]!.width).toBe(80);
      expect(res.candidates[0]!.height).toBe(60);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("GeminiImagesProvider 组装 generateContent 图文交错 parts 并解码候选图", async () => {
    const target = new RgbaImage(48, 48);
    const mask = new RgbaImage(48, 48);
    mask.setPixel(24, 24, 255, 64, 96, 255);
    const outPng = encodePngBytes(target).toString("base64");

    const origFetch = globalThis.fetch;
    let callsCount = 0;
    let lastUrl = "";
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request) => {
        callsCount++;
        lastUrl = String(input);
        return Response.json({
          candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: outPng } }] } }],
        });
      },
      { preconnect: origFetch.preconnect },
    ) as typeof fetch;

    const noopLog = { info() {}, warn() {}, error() {} } as unknown as Logger;
    try {
      const provider = new GeminiImagesProvider(
        {
          api: "gemini-native",
          model: "gemini-3-pro-image-preview",
          baseUrl: "https://generativelanguage.googleapis.com/v1beta",
          apiKey: "gm-key",
          headers: {},
        },
        noopLog,
      );
      const res = await provider.edit({
        target,
        editMask: mask,
        context: undefined,
        exemplars: [],
        references: [],
        prompt: "fill face",
        count: 2,
        quality: "medium",
      });
      expect(callsCount).toBe(2);
      expect(lastUrl).toContain("/models/gemini-3-pro-image-preview:generateContent");
      expect(res.candidates.length).toBe(2);
      expect(res.candidates[0]!.width).toBe(48);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
