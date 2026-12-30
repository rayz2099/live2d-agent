import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { ImageStoreError, SessionImageStore } from "../src/attachments/image-store";
import {
  compositeSourceOver,
  createDecomposeAccelerator,
  DecomposeAcceleratorError,
  DecomposeInpaintAdapter,
  peelMaterial,
  pngToRgbaBuffer,
  renderRsiArtifacts,
  renderStripComparison,
  rgbaBufferToPng,
  type RgbaBuffer,
  type RsiLayerInput,
} from "../src/decompose";
import {
  checkAcceleratorHealth,
  DEFAULT_ACCELERATOR_TIMEOUT_MS,
  McpHttpDecomposeAccelerator,
} from "../src/decompose/mcp-accelerator";
import { RgbaImage } from "../src/inpaint/image";
import type { ImageEditProvider, ImageEditReq, ImageEditRes } from "../src/inpaint/provider";

/** 构造纯色或自定义像素函数的直通 Alpha 图像，方便测试精确断言每个通道值。 */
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

function getPx(buf: RgbaBuffer, x: number, y: number): [number, number, number, number] {
  const o = (y * buf.width + x) * 4;
  return [buf.data[o]!, buf.data[o + 1]!, buf.data[o + 2]!, buf.data[o + 3]!];
}

function clampByte(v: number): number {
  return Math.max(0, Math.min(255, Math.round(v)));
}

describe("SessionImageStore", () => {
  test("保存 PNG 与 JPEG 参考图、列举元数据并精确裁剪 data URL", async () => {
    const dir = await mkdtemp(join(tmpdir(), "l2a-img-store-"));
    try {
      const store = new SessionImageStore(dir);

      // 构造 40x20 双色图：左半红、右半蓝，便于校验局部裁剪像素精确度
      const pngSrc = makeRgba(40, 20, (x) => (x < 20 ? [220, 40, 50, 255] : [30, 90, 230, 255]));
      const pngBuf = rgbaBufferToPng(pngSrc);
      const meta1 = await store.saveImage(pngBuf, "sheet-a.png", "image/png");
      expect(meta1.width).toBe(40);
      expect(meta1.height).toBe(20);
      expect(meta1.filename).toBe("sheet-a.png");
      expect(meta1.mimeType).toBe("image/png");

      // 用 canvas 生成真实 JPEG 输入验证跨格式归一化为 PNG
      const jpgCanvas = createCanvas(24, 16);
      const jctx = jpgCanvas.getContext("2d");
      jctx.fillStyle = "#34a853";
      jctx.fillRect(0, 0, 24, 16);
      const jpgBuf = jpgCanvas.toBuffer("image/jpeg", 90);
      const meta2 = await store.saveImage(jpgBuf, "ref-pose.jpg", "image/jpeg");
      expect(meta2.width).toBe(24);
      expect(meta2.height).toBe(16);
      expect(meta2.mimeType).toBe("image/png");

      const listed = await store.listImages();
      expect(listed.length).toBe(2);
      const fetchedMeta = await store.getImageMeta(meta1.id);
      expect(fetchedMeta.id).toBe(meta1.id);

      const savedPath = store.getImagePath(meta1.id);
      expect(savedPath.endsWith(`${meta1.id}.png`)).toBe(true);
      const rawRead = await store.readImageBuffer(meta1.id);
      const decodedFull = await pngToRgbaBuffer(rawRead);
      expect(decodedFull.width).toBe(40);
      expect(decodedFull.height).toBe(20);

      // 裁剪右半蓝色区域 (x=22, y=2, 10x8)
      const cropUrl = await store.extractCropDataUrl(meta1.id, { x: 22, y: 2, width: 10, height: 8 });
      expect(cropUrl.startsWith("data:image/png;base64,")).toBe(true);
      const cropBytes = Buffer.from(cropUrl.slice("data:image/png;base64,".length), "base64");
      const cropImg = await pngToRgbaBuffer(cropBytes);
      expect(cropImg.width).toBe(10);
      expect(cropImg.height).toBe(8);
      expect(getPx(cropImg, 5, 4)).toEqual([30, 90, 230, 255]);

      // 不传 cropRect 返回整图 data URL
      const fullUrl = await store.extractCropDataUrl(meta1.id);
      expect(fullUrl.startsWith("data:image/png;base64,")).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("越界裁剪、缺失 ID、路径穿越与损坏图片必须显式报错", async () => {
    const dir = await mkdtemp(join(tmpdir(), "l2a-img-store-err-"));
    try {
      const store = new SessionImageStore(dir);
      const src = makeRgba(16, 16, () => [100, 120, 140, 255]);
      const meta = await store.saveImage(rgbaBufferToPng(src), "small.png", "image/png");

      await expect(store.extractCropDataUrl(meta.id, { x: 10, y: 0, width: 8, height: 8 })).rejects.toBeInstanceOf(
        ImageStoreError,
      );
      await expect(store.extractCropDataUrl(meta.id, { x: -1, y: 0, width: 4, height: 4 })).rejects.toThrow();
      await expect(store.extractCropDataUrl(meta.id, { x: 1.5, y: 0, width: 4, height: 4 })).rejects.toThrow();
      await expect(store.extractCropDataUrl(meta.id, { x: 0, y: 0, width: 0, height: 4 })).rejects.toThrow();
      await expect(store.getImageMeta("img-missing-00000000")).rejects.toBeInstanceOf(ImageStoreError);
      expect(() => store.getImagePath("img-missing-00000000")).toThrow(ImageStoreError);
      await expect(store.readImageBuffer("../escape")).rejects.toBeInstanceOf(ImageStoreError);
      await expect(store.saveImage(Buffer.from("not-an-image"), "bad.png", "image/png")).rejects.toBeInstanceOf(
        ImageStoreError,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("peelMaterial", () => {
  test("在全局色偏与 Lab 色调偏移下可逆剥离前景，且遮罩外像素 100% 字节冻结并完成 Color Bleed", () => {
    const w = 96;
    const h = 96;

    // 带暖调蜡笔渐变与纹理起伏的底图（确保外围环带在 Lab 空间具备有效方差）
    const trueBg = makeRgba(w, h, (x, y) => {
      const grain = ((x * 7 + y * 13) % 15) - 7;
      const r = clampByte(195 + Math.round((x / w) * 35) + grain);
      const g = clampByte(162 + Math.round((y / h) * 32) + grain);
      const b = clampByte(120 + Math.round(((x + y) / (w + h)) * 28) - grain);
      return [r, g, b, 255];
    });

    // 中心 40x40 蜡笔红围巾前景（带 2px 半透明抗锯齿边界）
    const truePart = makeRgba(w, h, (x, y) => {
      if (x < 28 || x > 67 || y < 28 || y > 67) return [0, 0, 0, 0];
      const edgeDist = Math.min(x - 28, 67 - x, y - 28, 67 - y);
      const alpha = edgeDist === 0 ? 110 : edgeDist === 1 ? 210 : 255;
      const tex = ((x * 11 + y * 5) % 11) - 5;
      return [clampByte(215 + tex), clampByte(55 + tex), clampByte(62 + tex), alpha];
    });

    const before = compositeSourceOver(truePart, trueBg);

    // 模拟生图模型输出的去前景底图：施加全局 RGB 漂移 (+18, -14, +12) + 对比度缩放 + 掩码外杂点
    const revealed = makeRgba(w, h, (x, y) => {
      const bg = getPx(trueBg, x, y);
      if (x >= 4 && x <= 12 && y >= 4 && y <= 12) {
        return [20, 220, 210, 255];
      }
      const r = clampByte((bg[0] - 180) * 1.15 + 180 + 18);
      const g = clampByte((bg[1] - 160) * 0.9 + 160 - 14);
      const b = clampByte((bg[2] - 130) * 1.1 + 130 + 12);
      return [r, g, b, 255];
    });

    const regionMask = new Uint8Array(w * h);
    for (let y = 24; y <= 71; y++) {
      for (let x = 24; x <= 71; x++) {
        regionMask[y * w + x] = 255;
      }
    }

    const res = peelMaterial({
      before,
      revealed,
      options: {
        regionMask,
        colorMatchBand: 16,
        bleedDepth: 12,
        diffThreshold: [8, 30],
      },
    });

    expect(res.metrics.labColorMatched).toBe(true);
    expect(res.metrics.touchedPixels).toBeGreaterThan(1200);
    expect(res.metrics.maxReconErr).toBeLessThanOrEqual(2);
    expect(res.metrics.rmseRecon).toBeLessThan(0.5);
    expect(Math.abs(res.metrics.medianShiftRgb[0] - 18)).toBeLessThanOrEqual(8);
    expect(Math.abs(res.metrics.medianShiftRgb[1] - -14)).toBeLessThanOrEqual(8);
    expect(Math.abs(res.metrics.medianShiftRgb[2] - 12)).toBeLessThanOrEqual(8);

    // 独立验证 source-over(part, base) 与 before 逐像素误差 <= 2
    const recon = compositeSourceOver(res.part, res.base);
    let maxCheckErr = 0;
    for (let i = 0; i < before.data.length; i++) {
      const diff = Math.abs(recon.data[i]! - before.data[i]!);
      if (diff > maxCheckErr) maxCheckErr = diff;
    }
    expect(maxCheckErr).toBeLessThanOrEqual(2);

    // 验证掩码外 pixels 在 base 上 100% 字节完全一致且 part alpha === 0（包括杂点区 [4..12]）
    let outsideDrift = 0;
    let outsidePartAlpha = 0;
    for (let i = 0; i < w * h; i++) {
      if (regionMask[i]! > 0) continue;
      const o = i * 4;
      const identical =
        res.base.data[o] === before.data[o] &&
        res.base.data[o + 1] === before.data[o + 1] &&
        res.base.data[o + 2] === before.data[o + 2] &&
        res.base.data[o + 3] === before.data[o + 3];
      if (!identical) outsideDrift++;
      if (res.part.data[o + 3]! !== 0) outsidePartAlpha++;
    }
    expect(outsideDrift).toBe(0);
    expect(outsidePartAlpha).toBe(0);

    // 验证 Lab 配色将揭露底图拉回原始暖调（远优于未校正前的 ~18 色偏）
    const baseCenter = getPx(res.base, 48, 48);
    const trueBgCenter = getPx(trueBg, 48, 48);
    expect(Math.abs(baseCenter[0] - trueBgCenter[0])).toBeLessThan(12);
    expect(Math.abs(baseCenter[1] - trueBgCenter[1])).toBeLessThan(12);
    expect(Math.abs(baseCenter[2] - trueBgCenter[2])).toBeLessThan(12);

    // 验证 part 边界透明邻域已写入 Color Bleed 前景色且 alpha 仍为 0
    let bledHit = false;
    for (let x = 25; x <= 28; x++) {
      const px = getPx(res.part, x, 48);
      if (px[3] === 0 && px[0] > 150) {
        bledHit = true;
        break;
      }
    }
    expect(bledHit).toBe(true);
  });

  test("支持等比缩放 revealed，拒绝非等比尺寸，并支持 keepSeeds 连通域过滤", () => {
    const w = 64;
    const h = 64;
    const bg = makeRgba(w, h, () => [210, 195, 175, 255]);
    const fg = makeRgba(w, h, (x, y) => {
      const inBlob1 = x >= 8 && x <= 22 && y >= 8 && y <= 22;
      const inBlob2 = x >= 42 && x <= 56 && y >= 42 && y <= 56;
      if (inBlob1 || inBlob2) return [40, 80, 200, 255];
      return [0, 0, 0, 0];
    });
    const before = compositeSourceOver(fg, bg);

    // 等比半分辨率 revealed（32x32）正常剥离，且仅保留 blob1
    const halfBg = makeRgba(32, 32, () => [210, 195, 175, 255]);
    const scaledRes = peelMaterial({
      before,
      revealed: halfBg,
      options: { keepSeeds: [[15, 15]], bleedDepth: 4 },
    });
    expect(scaledRes.metrics.maxReconErr).toBeLessThanOrEqual(2);
    expect(getPx(scaledRes.part, 15, 15)[3]).toBeGreaterThan(200);
    expect(getPx(scaledRes.part, 49, 49)[3]).toBe(0);

    // 非等比尺寸必须显式报错
    const mismatched = makeRgba(50, 30, () => [210, 195, 175, 255]);
    expect(() => peelMaterial({ before, revealed: mismatched })).toThrow("非等比缩放");

    // 越界或未命中前景的 keepSeed 必须显式报错
    expect(() => peelMaterial({ before, revealed: bg, options: { keepSeeds: [[100, 100]] } })).toThrow();
    expect(() => peelMaterial({ before, revealed: bg, options: { keepSeeds: [[5, 60]] } })).toThrow();
  });
});

describe("renderRsiArtifacts & renderStripComparison", () => {
  test("精确合图生成 4 张可解码 PNG 且 RMSE=0 通过门禁；缺块、空层与杂边均被检出", async () => {
    const dir = await mkdtemp(join(tmpdir(), "l2a-rsi-test-"));
    try {
      const w = 64;
      const h = 64;
      const bodyLayer = makeRgba(40, 40, () => [180, 140, 110, 255]);
      const scarfLayer = makeRgba(20, 12, () => [220, 50, 60, 255]);
      const variantLayer = makeRgba(16, 16, () => [250, 220, 40, 255]);

      const layers: RsiLayerInput[] = [
        { lyid: 1, name: "身体", left: 12, top: 16, rgba: bodyLayer, hidden: false, variantRole: "base" },
        { lyid: 2, name: "红领巾", left: 22, top: 24, rgba: scarfLayer, hidden: false, variantRole: "base" },
        { lyid: 3, name: "开心嘴型", left: 24, top: 18, rgba: variantLayer, hidden: true, variantRole: "variant" },
      ];

      // 生成严格匹配的参考原图
      const original = makeRgba(w, h, (x, y) => {
        if (x >= 22 && x < 42 && y >= 24 && y < 36) return [220, 50, 60, 255];
        if (x >= 12 && x < 52 && y >= 16 && y < 56) return [180, 140, 110, 255];
        return [0, 0, 0, 0];
      });

      const passDir = join(dir, "pass");
      const okReport = await renderRsiArtifacts({ original, layers, outputDir: passDir });
      expect(okReport.passed).toBe(true);
      expect(okReport.issues).toEqual([]);
      expect(okReport.metrics.compositeRmse).toBe(0);
      expect(okReport.metrics.maxChannelDiff).toBe(0);
      expect(okReport.metrics.emptyLayerLyids).toEqual([]);
      expect(okReport.metrics.layerCount).toBe(3);
      expect(okReport.metrics.visibleLayerCount).toBe(2);

      // 验证全部 4 张 PNG 文件落盘且可由 @napi-rs/canvas 完整解码
      const artifactPaths = [
        okReport.artifacts.compositePath,
        okReport.artifacts.diffPath,
        okReport.artifacts.checkerPath,
        okReport.artifacts.contactPath,
      ];
      for (const p of artifactPaths) {
        const bytes = await Bun.file(p).bytes();
        const img = await loadImage(Buffer.from(bytes));
        expect(img.width).toBeGreaterThan(0);
        expect(img.height).toBeGreaterThan(0);
      }

      // 制造缺失像素块 + 空图层 + 遮罩外漂移 + 明显白色透明杂边
      const chippedScarf = makeRgba(20, 12, (x, y) => {
        if (x >= 6 && x < 16 && y >= 2 && y < 10) return [0, 0, 0, 0];
        if (x === 0) return [255, 255, 255, 32]; // 贴着深色/中色调的白色半透明杂边
        return [30, 30, 30, 255];
      });
      const emptyLayer = makeRgba(12, 12, () => [0, 0, 0, 0]);
      const driftedAfter = makeRgba(w, h, (x, y) => {
        if (x === 0 && y === 0) return [255, 0, 0, 255];
        return getPx(original, x, y);
      });
      const editMask = new Uint8Array(w * h);
      editMask[32 * w + 32] = 255;

      const failDir = join(dir, "fail");
      const failReport = await renderRsiArtifacts({
        original,
        layers: [
          layers[0]!,
          { lyid: 2, name: "缺损领巾", left: 22, top: 24, rgba: chippedScarf, hidden: false },
          { lyid: 99, name: "空白层", left: 0, top: 0, rgba: emptyLayer, hidden: false },
        ],
        outputDir: failDir,
        maxRmseThreshold: 2.0,
        maxAlphaHaloPixels: 2,
        maskFreezeCheck: { before: original, after: driftedAfter, editMask },
      });

      expect(failReport.passed).toBe(false);
      expect(failReport.metrics.compositeRmse).toBeGreaterThan(2.0);
      expect(failReport.metrics.emptyLayerLyids).toEqual([99]);
      expect(failReport.metrics.outsideMaskDriftPct).toBeGreaterThan(0);
      expect(failReport.metrics.alphaHaloPixels).toBeGreaterThan(2);
      expect(failReport.issues.length).toBeGreaterThanOrEqual(4);

      // renderStripComparison 验证
      const stripPng = renderStripComparison([
        { label: "Frame A", rgba: original },
        { label: "Frame B", rgba: original },
      ]);
      const stripImg = await loadImage(stripPng);
      expect(stripImg.width).toBeGreaterThan(240);
      expect(() => renderStripComparison([])).toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("40+ 多层精细拆图总杂边按层数自适应放行，但单层异常超标仍精准报出 #lyid", async () => {
    const dir = await mkdtemp(join(tmpdir(), "l2a-rsi-halo-scale-"));
    try {
      const w = 64;
      const h = 64;
      const baseBudget = Math.max(64, Math.round(w * h * 0.002)); // 64px
      // 构造 40 个各有 2px 杂边像素的小层（总 80px > 单层阈值 64，但远低于自适应上限 228px）
      const smallLayers: RsiLayerInput[] = Array.from({ length: 40 }, (_, idx) => {
        const rgba = makeRgba(10, 10, (x, y) => {
          if (y === 0 && (x === 2 || x === 3)) return [255, 255, 255, 32];
          if (y >= 1 && y <= 5 && x >= 1 && x <= 5) return [30, 30, 30, 255];
          return [0, 0, 0, 0];
        });
        return { lyid: idx + 1, name: `hair_${idx}`, left: 4, top: 4, rgba, hidden: false };
      });
      const origSmall = makeRgba(w, h, (x, y) =>
        x >= 5 && x <= 9 && y >= 5 && y <= 9 ? [30, 30, 30, 255] : [0, 0, 0, 0],
      );
      const passMulti = await renderRsiArtifacts({
        original: origSmall,
        layers: smallLayers,
        outputDir: join(dir, "multi-ok"),
        maxRmseThreshold: 20,
      });
      expect(passMulti.metrics.alphaHaloPixels).toBeGreaterThan(baseBudget);
      expect(passMulti.issues.some((s) => s.includes("杂边"))).toBe(false);

      // 将第 12 层替换为含 80px 杂边的脏层（仍低于总额 228，但超过单层阈值 64）
      const dirtyLayer = makeRgba(60, 60, (x, y) => {
        if ((y === 1 || y === 3) && x >= 4 && x < 44) return [255, 255, 255, 32];
        if (y === 2 && x >= 4 && x < 44) return [20, 20, 20, 255];
        return [0, 0, 0, 0];
      });
      const dirtyList = smallLayers.map((l, i) => (i === 11 ? { ...l, name: "脏边层", rgba: dirtyLayer } : l));
      const failSpike = await renderRsiArtifacts({
        original: origSmall,
        layers: dirtyList,
        outputDir: join(dir, "single-spike"),
        maxRmseThreshold: 20,
      });
      expect(failSpike.passed).toBe(false);
      expect(failSpike.issues.some((s) => s.includes("#12") && s.includes("脏边层"))).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("McpHttpDecomposeAccelerator", () => {
  test("通过 Streamable HTTP MCP 显式传输 Base64 并支持 psd / layers / resource 载荷，且错误场景零降级", async () => {
    const sampleImg = makeRgba(32, 32, () => [120, 160, 200, 255]);
    const samplePng = rgbaBufferToPng(sampleImg);
    const fakePsdBytes = Buffer.from("8BPS\x00\x01mock-psd-payload");

    let mode: "psd" | "layers_sse" | "resource_psd" | "http_500" | "empty_layers" | "malformed" | "rpc_err" | "slow" =
      "psd";
    const capturedCalls: Array<{
      method: string;
      token: string | null;
      args?: Record<string, unknown>;
    }> = [];

    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        if (mode === "http_500") {
          return new Response("internal backend crash", { status: 500 });
        }
        const body = (await req.json()) as {
          id?: number;
          method: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        capturedCalls.push({
          method: body.method,
          token: req.headers.get("X-Test-Token"),
          args: body.params?.arguments,
        });

        if (body.method === "initialize") {
          return Response.json(
            {
              jsonrpc: "2.0",
              id: body.id,
              result: { protocolVersion: "2025-03-26", serverInfo: { name: "mock-mcp", version: "1" } },
            },
            { headers: { "Mcp-Session-Id": "sid-mock-1" } },
          );
        }
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (mode === "slow") {
          await new Promise((r) => setTimeout(r, 250));
          return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [] } });
        }
        if (mode === "rpc_err") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            error: { code: -32602, message: "invalid tool args" },
          });
        }
        if (mode === "malformed") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { structuredContent: { format: "unknown_blob" } },
          });
        }
        if (mode === "empty_layers") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              structuredContent: {
                format: "layers",
                canvas: { width: 32, height: 32 },
                layers: [],
              },
            },
          });
        }
        if (mode === "psd") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              structuredContent: {
                format: "psd",
                psdBase64: fakePsdBytes.toString("base64"),
              },
            },
          });
        }
        if (mode === "resource_psd") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              content: [
                {
                  type: "resource",
                  resource: {
                    uri: "memory://result.psd",
                    mimeType: "image/vnd.adobe.photoshop",
                    blob: fakePsdBytes.toString("base64"),
                  },
                },
              ],
            },
          });
        }
        // layers_sse: 以 Streamable HTTP SSE 帧回传多层 JSON
        const payload = {
          jsonrpc: "2.0",
          id: body.id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  format: "layers",
                  canvas: { width: 32, height: 32 },
                  layers: [
                    {
                      name: "头部",
                      group: "角色",
                      left: 4,
                      top: 2,
                      pngBase64: samplePng.toString("base64"),
                      tags: ["head"],
                      hidden: false,
                    },
                  ],
                }),
              },
            ],
          },
        };
        const sse = `event: message\ndata: ${JSON.stringify(payload)}\n\n`;
        return new Response(sse, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    });

    const endpoint = `http://127.0.0.1:${server.port}/mcp`;
    try {
      // 1. PSD 载荷 + Base64 传输（严禁出现宿主机路径字段）
      const accPsd = createDecomposeAccelerator({
        name: "ming-image-mock",
        transport: "mcp-http",
        url: endpoint,
        headers: { "X-Test-Token": "tok-abc" },
        timeoutMs: 5000,
      });
      const outPsd = await accPsd.decompose({ imagePng: samplePng, width: 32, height: 32, prompt: "chibi bear" });
      expect(outPsd.kind).toBe("psd");
      if (outPsd.kind === "psd") {
        expect(outPsd.psdBuffer.equals(fakePsdBytes)).toBe(true);
      }
      const toolCall = capturedCalls.find((c) => c.method === "tools/call");
      expect(toolCall).toBeDefined();
      expect(toolCall!.token).toBe("tok-abc");
      expect(toolCall!.args?.imageBase64).toBe(samplePng.toString("base64"));
      const serializedArgs = JSON.stringify(toolCall!.args);
      expect(serializedArgs).not.toContain("/Users/");
      expect(serializedArgs).not.toContain("filePath");

      // 2. Layers SSE 载荷
      mode = "layers_sse";
      const outLayers = await accPsd.decompose({ imagePng: samplePng, width: 32, height: 32 });
      expect(outLayers.kind).toBe("layers");
      if (outLayers.kind === "layers") {
        expect(outLayers.canvas).toEqual({ width: 32, height: 32 });
        expect(outLayers.layers.length).toBe(1);
        expect(outLayers.layers[0]!.name).toBe("头部");
        expect(outLayers.layers[0]!.group).toBe("角色");
        expect(outLayers.layers[0]!.png.equals(samplePng)).toBe(true);
      }

      // 3. MCP resource/blob PSD 载荷
      mode = "resource_psd";
      const outRes = await accPsd.decompose({ imagePng: samplePng, width: 32, height: 32 });
      expect(outRes.kind).toBe("psd");

      // 4. 异常场景严格抛错，零降级
      mode = "http_500";
      await expect(accPsd.decompose({ imagePng: samplePng, width: 32, height: 32 })).rejects.toThrow(
        DecomposeAcceleratorError,
      );

      mode = "empty_layers";
      await expect(accPsd.decompose({ imagePng: samplePng, width: 32, height: 32 })).rejects.toThrow("空的图层列表");

      mode = "malformed";
      await expect(accPsd.decompose({ imagePng: samplePng, width: 32, height: 32 })).rejects.toThrow("未知 format");

      mode = "rpc_err";
      await expect(accPsd.decompose({ imagePng: samplePng, width: 32, height: 32 })).rejects.toThrow(
        DecomposeAcceleratorError,
      );

      mode = "slow";
      const fastTimeoutAcc = createDecomposeAccelerator({
        name: "timeout-mock",
        transport: "mcp-http",
        url: endpoint,
        timeoutMs: 60,
      });
      await expect(fastTimeoutAcc.decompose({ imagePng: samplePng, width: 32, height: 32 })).rejects.toThrow("超时");

      // 非法配置直接抛错
      expect(() =>
        createDecomposeAccelerator({ name: "bad", transport: "mcp-http", url: "" }),
      ).toThrow(DecomposeAcceleratorError);
    } finally {
      server.stop(true);
    }

    // 停服后不可达端口必须直接报错
    const deadAcc = createDecomposeAccelerator({
      name: "dead-mock",
      transport: "mcp-http",
      url: endpoint,
      timeoutMs: 1000,
    });
    await expect(deadAcc.decompose({ imagePng: samplePng, width: 32, height: 32 })).rejects.toThrow(
      DecomposeAcceleratorError,
    );
  });

  test("有状态 Streamable HTTP MCP 握手回传 mcp-session-id、默认 600s 超时、options 透传与 structuredContent=null 兼容", async () => {
    const sampleImg = makeRgba(24, 24, () => [80, 140, 210, 255]);
    const samplePng = rgbaBufferToPng(sampleImg);
    const fakePsd = Buffer.from("8BPS\x00\x01stateful-gpu-psd");

    const trace: Array<{ method: string; sid: string | null; options?: unknown }> = [];
    let notifSeen = false;

    const srv = Bun.serve({
      port: 0,
      async fetch(req) {
        const sid = req.headers.get("mcp-session-id");
        const body = (await req.json()) as {
          id?: number;
          method: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        trace.push({ method: body.method, sid, options: body.params?.arguments?.options });

        if (body.method === "initialize") {
          return Response.json(
            { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } } },
            { headers: { "mcp-session-id": "sid-gpu-9001" } },
          );
        }
        if (body.method === "notifications/initialized") {
          if (sid !== "sid-gpu-9001") {
            return new Response("missing mcp-session-id on initialized", { status: 400 });
          }
          notifSeen = true;
          return new Response(null, { status: 202 });
        }
        if (body.method === "tools/call") {
          if (sid !== "sid-gpu-9001" || !notifSeen) {
            return new Response("stateful handshake incomplete", { status: 400 });
          }
          // 模拟 Python MCP SDK 将未使用的 structuredContent 序列化为 null 的真实响应形态
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              structuredContent: null,
              isError: false,
              content: [
                {
                  type: "text",
                  text: JSON.stringify({ format: "psd", psdBase64: fakePsd.toString("base64") }),
                },
              ],
            },
          });
        }
        return new Response("unexpected method", { status: 400 });
      },
    });

    try {
      const url = `http://127.0.0.1:${srv.port}/mcp`;
      const defaultAcc = new McpHttpDecomposeAccelerator({
        name: "ming-default",
        transport: "mcp-http",
        url,
      });
      expect(defaultAcc.timeoutMs).toBe(DEFAULT_ACCELERATOR_TIMEOUT_MS);
      expect(defaultAcc.timeoutMs).toBe(600_000);

      const customAcc = new McpHttpDecomposeAccelerator({
        name: "ming-custom",
        transport: "mcp-http",
        url,
        timeoutMs: 45_000,
      });
      expect(customAcc.timeoutMs).toBe(45_000);

      const gpuOpts = {
        resolution: 1280,
        resolution_depth: 768,
        inference_steps: 30,
        tblr_split: true,
        seed: 42,
      };
      const out = await defaultAcc.decompose({
        imagePng: samplePng,
        width: 24,
        height: 24,
        prompt: "anime portrait",
        options: gpuOpts,
      });
      expect(out.kind).toBe("psd");
      if (out.kind === "psd") {
        expect(out.psdBuffer.equals(fakePsd)).toBe(true);
      }
      expect(trace.map((t) => t.method)).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/call"]);
      expect(trace[1]!.sid).toBe("sid-gpu-9001");
      expect(trace[2]!.sid).toBe("sid-gpu-9001");
      expect(trace[3]!.sid).toBe("sid-gpu-9001");
      expect(trace[3]!.options).toEqual(gpuOpts);
    } finally {
      srv.stop(true);
    }
  });

  test("checkAcceleratorHealth 支持 GET /health 脱敏摘要、纯 MCP tools/list 探活与超时/不可达状态", async () => {
    // 1. 支持 GET /health 的 GPU 服务（如远端 GPU Ming-Image）
    const healthSrv = Bun.serve({
      port: 0,
      fetch(req) {
        if (new URL(req.url).pathname === "/health") {
          return Response.json({
            ok: true,
            status: "ready",
            gpu: "RTX 4090",
            vramFreeMb: 20480,
            apiKey: "must-never-leak",
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    // 2. 仅暴露 /mcp、无 /health（返回 404）的纯 MCP 服务
    const mcpOnlySrv = Bun.serve({
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/health") return new Response("not found", { status: 404 });
        const body = (await req.json()) as { id?: number; method: string };
        if (body.method === "initialize") {
          return Response.json(
            { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } },
            { headers: { "mcp-session-id": "sid-probe-1" } },
          );
        }
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (body.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { tools: [{ name: "decompose_layers" }] },
          });
        }
        return new Response("bad", { status: 400 });
      },
    });

    // 3. 卡顿超时服务
    const slowSrv = Bun.serve({
      port: 0,
      async fetch() {
        await new Promise((r) => setTimeout(r, 250));
        return Response.json({ ok: true, status: "ready" });
      },
    });

    const deadPort = healthSrv.port;
    try {
      const h1 = await checkAcceleratorHealth({
        name: "local-ming",
        transport: "mcp-http",
        url: `http://127.0.0.1:${healthSrv.port}/mcp`,
        headers: { Authorization: "Bearer secret-tok" },
      });
      expect(h1.reachable).toBe(true);
      expect(h1.status).toBe("ready");
      expect(h1.latencyMs).toBeGreaterThanOrEqual(0);
      expect(h1.details?.gpu).toBe("RTX 4090");
      expect(h1.details?.vramFreeMb).toBe(20480);
      expect(JSON.stringify(h1)).not.toContain("must-never-leak");
      expect(JSON.stringify(h1)).not.toContain("secret-tok");

      const h2 = await checkAcceleratorHealth({
        name: "pure-mcp",
        transport: "mcp-http",
        url: `http://127.0.0.1:${mcpOnlySrv.port}/mcp`,
        toolName: "decompose_layers",
      });
      expect(h2.reachable).toBe(true);
      expect(h2.status).toBe("ready");
      expect(h2.tools).toEqual(["decompose_layers"]);

      const hMissing = await checkAcceleratorHealth({
        name: "pure-mcp-missing",
        transport: "mcp-http",
        url: `http://127.0.0.1:${mcpOnlySrv.port}/mcp`,
        toolName: "other_tool",
      });
      expect(hMissing.reachable).toBe(true);
      expect(hMissing.status).toBe("tool_missing");
      expect(hMissing.error).toContain("other_tool");

      const hSlow = await checkAcceleratorHealth(
        { name: "slow-gpu", transport: "mcp-http", url: `http://127.0.0.1:${slowSrv.port}/mcp` },
        60,
      );
      expect(hSlow.reachable).toBe(false);
      expect(hSlow.status).toBe("timeout");
      expect(hSlow.error).toContain("超时");
    } finally {
      healthSrv.stop(true);
      mcpOnlySrv.stop(true);
      slowSrv.stop(true);
    }

    const hDead = await checkAcceleratorHealth({
      name: "dead-gpu",
      transport: "mcp-http",
      url: `http://127.0.0.1:${deadPort}/mcp`,
    });
    expect(hDead.reachable).toBe(false);
    expect(hDead.status).toBe("unreachable");
    expect((hDead.error ?? "").length).toBeGreaterThan(0);
  });
});

describe("DecomposeInpaintAdapter", () => {
  test("串联去部件底图→material_peel、遮罩外硬冻结原位补全与去底变体附件对齐", async () => {
    const w = 48;
    const h = 48;
    const bg = makeRgba(w, h, () => [205, 180, 155, 255]);
    const fg = makeRgba(w, h, (x, y) => (x >= 16 && x <= 31 && y >= 16 && y <= 31 ? [210, 45, 55, 255] : [0, 0, 0, 0]));
    const parentRoi = compositeSourceOver(fg, bg);
    const removeMask = new Uint8Array(w * h);
    for (let y = 14; y <= 33; y++) {
      for (let x = 14; x <= 33; x++) removeMask[y * w + x] = 255;
    }

    let nextCand: RgbaImage = new RgbaImage(w, h);
    const mockProvider: ImageEditProvider = {
      id: "mock-edit",
      defaultModel: "mock-img-v1",
      async edit(req: ImageEditReq): Promise<ImageEditRes> {
        expect(req.prompt.length).toBeGreaterThan(10);
        return { provider: "mock-edit", model: "mock-img-v1", candidates: [nextCand.clone()] };
      },
    };
    const adapter = new DecomposeInpaintAdapter(mockProvider);

    // 1. generateRemovedUnderlay -> peelMaterial
    nextCand = new RgbaImage(w, h, new Uint8Array(bg.data));
    const underlayRes = await adapter.generateRemovedUnderlay({
      parentRoi,
      removeMask,
      partDescription: "red neckerchief",
      count: 1,
    });
    expect(underlayRes.candidates.length).toBe(1);
    const peeled = peelMaterial({
      before: parentRoi,
      revealed: underlayRes.candidates[0]!.underlay,
      options: { regionMask: removeMask, colorMatchBand: 8, bleedDepth: 6 },
    });
    expect(peeled.metrics.maxReconErr).toBeLessThanOrEqual(2);
    expect(getPx(peeled.part, 24, 24)[3]).toBeGreaterThan(200);

    // 2. inpaintOccludedLayer 100% 硬冻结遮罩外原像素
    const shiftedAll = makeRgba(w, h, () => [90, 140, 220, 255]);
    nextCand = new RgbaImage(w, h, new Uint8Array(shiftedAll.data));
    const inpaintRes = await adapter.inpaintOccludedLayer({
      targetLayer: parentRoi,
      editMask: removeMask,
      instruction: "reconstruct smooth fur under scarf",
      count: 1,
      bleedDepth: 6,
    });
    const outLayer = inpaintRes.candidates[0]!.layer;
    expect(getPx(outLayer, 2, 2)).toEqual(getPx(parentRoi, 2, 2));
    expect(getPx(outLayer, 24, 24)).toEqual([90, 140, 220, 255]);

    // 3. generateAttachmentVariant 自动清除纯白底板、紧缩裁切并精确对齐画布坐标
    const whiteBgBulb = new RgbaImage(20, 20);
    for (let y = 0; y < 20; y++) {
      for (let x = 0; x < 20; x++) {
        const inside = x >= 6 && x <= 13 && y >= 5 && y <= 14;
        if (inside) whiteBgBulb.setPixel(x, y, 250, 215, 60, 255);
        else whiteBgBulb.setPixel(x, y, 255, 255, 255, 255);
      }
    }
    nextCand = whiteBgBulb;
    const varRes = await adapter.generateAttachmentVariant({
      characterContext: parentRoi,
      targetRect: { x: 10, y: 8, width: 20, height: 20 },
      description: "floating glowing yellow lightbulb prop",
      count: 1,
      bleedDepth: 4,
    });
    const cand = varRes.candidates[0]!;
    expect(cand.canvasRect).toEqual({ x: 16, y: 13, width: 8, height: 10 });
    expect(cand.rgba.width).toBe(8);
    expect(cand.rgba.height).toBe(10);
    expect(getPx(cand.rgba, 4, 5)).toEqual([250, 215, 60, 255]);

    // 全透明变体候选必须显式报错
    nextCand = new RgbaImage(20, 20);
    await expect(
      adapter.generateAttachmentVariant({
        characterContext: parentRoi,
        targetRect: { x: 10, y: 8, width: 20, height: 20 },
        description: "empty prop",
        count: 1,
      }),
    ).rejects.toThrow("全透明");
  });
});
