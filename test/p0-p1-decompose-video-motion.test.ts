import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createCanvas } from "@napi-rs/canvas";
import { initializeCanvas, writePsdBuffer, type Layer } from "ag-psd";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDecomposeExtension } from "../src/agent/decompose-extension";
import {
  alignCandidateToUnmaskedAnchors,
  auditStandaloneJointParts,
  DecomposeInpaintAdapter,
  DecomposeService,
  matchGrainAndTone,
  measureInteriorSeamBarPx,
  measureTextureGrain,
  renderPoseStressRsi,
  type RgbaBuffer,
} from "../src/decompose";
import { RgbaImage } from "../src/inpaint/image";
import { OpenAiImagesProvider } from "../src/inpaint/openai-images";
import type { ImageEditProvider, ImageEditReq, ImageEditRes } from "../src/inpaint/provider";
import { encodePngBytes } from "../src/inpaint/raster-ops";
import type { Logger } from "../src/log";
import { closePsdDocWorker, decodePngRgba } from "../src/psd-doc";
import { SessionStore } from "../src/session/store";

initializeCanvas((w, h) => createCanvas(w, h) as unknown as HTMLCanvasElement);

const SILENT_LOG = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() {
    return this;
  },
} as unknown as Logger;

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

function makeLayerFromRgba(id: number, name: string, x: number, y: number, rgba: RgbaBuffer): Layer {
  const cvs = createCanvas(rgba.width, rgba.height);
  const ctx = cvs.getContext("2d");
  const imgData = ctx.createImageData(rgba.width, rgba.height);
  imgData.data.set(rgba.data);
  ctx.putImageData(imgData, 0, 0);
  return {
    id,
    name,
    left: x,
    top: y,
    right: x + rgba.width,
    bottom: y + rgba.height,
    hidden: false,
    opacity: 1,
    blendMode: "normal",
    clipping: false,
    imageData: ctx.getImageData(0, 0, rgba.width, rgba.height),
  };
}

function makePartPngFile(
  w: number,
  h: number,
  rect: { x: number; y: number; w: number; h: number },
  color: string,
  name: string,
): File {
  const cvs = createCanvas(w, h);
  const ctx = cvs.getContext("2d");
  ctx.fillStyle = color;
  ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
  return new File([new Uint8Array(cvs.toBuffer("image/png"))], `${name}.png`, { type: "image/png" });
}

let tempRoot: string;

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "p0p1-diag-"));
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

afterAll(async () => {
  await closePsdDocWorker();
});

describe("P0.1: 补图 1:1 上下文对齐、局部遮挡带交集与切口黑线自动剥除", () => {
  test("peelPart 与 inpaintLayer 传入与工作窗口 1:1 同尺度的 context，且 OpenAiImagesProvider 声明同尺度配准提示", async () => {
    const dir = join(tempRoot, "roi-ctx");
    const leg = makeLayerFromRgba(
      10,
      "近侧腿足",
      220,
      360,
      makeRgba(60, 80, () => [245, 190, 175, 255]),
    );
    const belly = makeLayerFromRgba(
      11,
      "腹部",
      80,
      200,
      makeRgba(220, 180, () => [248, 240, 210, 255]),
    );
    const psdBuf = Buffer.from(writePsdBuffer({ width: 512, height: 512, children: [leg, belly] }, { noBackground: true }));
    await mkdir(join(dir, "spine"), { recursive: true });
    await Bun.write(join(dir, "spine", "source.psd"), psdBuf);

    const capturedReqs: ImageEditReq[] = [];
    const mockProv: ImageEditProvider = {
      id: "mock",
      defaultModel: "mock-1",
      async edit(req: ImageEditReq): Promise<ImageEditRes> {
        capturedReqs.push(req);
        return {
          provider: "mock",
          model: "mock-1",
          candidates: [new RgbaImage(req.target.width, req.target.height, new Uint8Array(req.target.data))],
        };
      },
    };
    const svc = new DecomposeService({
      sessionId: "20261201-100000-ctx1",
      sessionDir: dir,
      engine: "spine",
      inpaintAdapter: new DecomposeInpaintAdapter(mockProv),
    });
    const initView = await svc.init();
    const legLyid = initView.layers.find((l) => l.name === "近侧腿足")!.lyid;
    const bellyLyid = initView.layers.find((l) => l.name === "腹部")!.lyid;

    // 1. peelPart 局部剥离：context 必须裁剪为 parentRoi 尺寸而非整张 512x512
    await svc.peelPart({
      targetLyid: bellyLyid,
      partName: "局部标记",
      prompt: "peel mark",
      regionRect: { x: 140, y: 240, width: 48, height: 48 },
      candidateCount: 1,
    });
    expect(capturedReqs[0]!.context).toBeDefined();
    expect(capturedReqs[0]!.context!.width).toBe(capturedReqs[0]!.target.width);
    expect(capturedReqs[0]!.context!.height).toBe(capturedReqs[0]!.target.height);
    expect(capturedReqs[0]!.context!.width).toBeLessThan(200);

    // 2. inpaintLayer 同时传巨型 occluder (belly) + 局部关节 roiRect：workRect 仅围绕 target ∪ roiRect，context 与 target 同尺寸
    await svc.inpaintLayer({
      targetLyid: legLyid,
      occluderLyids: [bellyLyid],
      roiRect: { x: 215, y: 348, width: 70, height: 24 },
      prompt: "extend leg behind belly",
      candidateCount: 1,
      dilatePx: 14,
      featherPx: 4,
      bleedDepth: 0,
    });
    const req1 = capturedReqs[1]!;
    expect(req1.context).toBeDefined();
    expect(req1.context!.width).toBe(req1.target.width);
    expect(req1.context!.height).toBe(req1.target.height);
    // workRect ≈ leg(220..280, 360..440) ∪ roi(215..285, 348..372) + pad 18 = 106x128，绝非 belly 的 220x180+
    expect(req1.target.width).toBeLessThan(140);
    expect(req1.target.height).toBeLessThan(150);

    // 3. 验证 OpenAiImagesProvider 对同尺寸 context 输出像素对齐提示词
    const origFetch = globalThis.fetch;
    let postedPrompt = "";
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const form = init?.body as FormData;
      postedPrompt = String(form.get("prompt") ?? "");
      const outPng = encodePngBytes(new RgbaImage(64, 64, new Uint8Array(64 * 64 * 4).fill(200)));
      return new Response(JSON.stringify({ data: [{ b64_json: outPng.toString("base64") }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;
    try {
      const prov = new OpenAiImagesProvider(
        { api: "openai-images", baseUrl: "http://127.0.0.1:9/v1", apiKey: "test", model: "img-1", headers: {} },
        SILENT_LOG,
      );
      const tgt = new RgbaImage(80, 90, new Uint8Array(80 * 90 * 4).fill(180));
      const msk = new RgbaImage(80, 90, new Uint8Array(80 * 90 * 4).fill(255));
      const ctx = new RgbaImage(80, 90, new Uint8Array(80 * 90 * 4).fill(220));
      await prov.edit({ target: tgt, editMask: msk, context: ctx, exemplars: [], references: [], prompt: "test", count: 1, quality: "high" });
      expect(postedPrompt).toContain("pixel-aligned assembled character context cropped to the exact same region and scale as Image 1");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("inpaintLayer 自动剥除紧贴切口的邻层黑线（送图前置空且混合全透明无黑边残留），并保持暴露像素零改动", async () => {
    const dir = join(tempRoot, "strip-cut");
    // 构造一条粉色小腿（60x90 @ 100,180）：顶部 y=6..11（画布 y=186..191）粘了一条深棕腹底横线 [62, 42, 32]
    const legRgba = makeRgba(60, 90, (x, y) => {
      if (y < 6) return [0, 0, 0, 0];
      if (y <= 11) return [62, 42, 32, 255];
      if (x < 4 || x >= 56) return [120, 88, 72, 255];
      return [245, 190, 175, 255];
    });
    const bellyRgba = makeRgba(200, 95, () => [248, 240, 210, 255]);
    const psdBuf = Buffer.from(
      writePsdBuffer(
        {
          width: 512,
          height: 512,
          children: [makeLayerFromRgba(10, "近侧腿足", 100, 180, legRgba), makeLayerFromRgba(11, "腹部", 40, 92, bellyRgba)],
        },
        { noBackground: true },
      ),
    );
    await mkdir(join(dir, "spine"), { recursive: true });
    await Bun.write(join(dir, "spine", "source.psd"), psdBuf);

    let reqSeen!: ImageEditReq;
    const mockProv: ImageEditProvider = {
      id: "mock",
      defaultModel: "mock-1",
      async edit(req: ImageEditReq): Promise<ImageEditRes> {
        reqSeen = req;
        const out = req.target.clone();
        for (let i = 0; i < req.target.width * req.target.height; i++) {
          if (req.editMask.data[i * 4 + 3]! > 0) {
            const o = i * 4;
            out.data[o] = 245;
            out.data[o + 1] = 190;
            out.data[o + 2] = 175;
            out.data[o + 3] = 255;
          }
        }
        return { provider: "mock", model: "mock-1", candidates: [out] };
      },
    };
    const svc = new DecomposeService({
      sessionId: "20261201-100000-cut1",
      sessionDir: dir,
      engine: "spine",
      inpaintAdapter: new DecomposeInpaintAdapter(mockProv),
    });
    const view = await svc.init();
    const legLyid = view.layers.find((l) => l.name === "近侧腿足")!.lyid;
    const bellyLyid = view.layers.find((l) => l.name === "腹部")!.lyid;

    // 传入 roiRect 覆盖 y=170..187（紧挨 y=186 顶部黑线下方仅 1px 交界，黑线本身 y=186..191 在 roiRect 下沿外被检测并剥除）
    const out = await svc.inpaintLayer({
      targetLyid: legLyid,
      occluderLyids: [bellyLyid],
      roiRect: { x: 96, y: 170, width: 68, height: 17 },
      prompt: "remove belly cut line and extend leg upward",
      candidateCount: 1,
      dilatePx: 14,
      featherPx: 4,
      bleedDepth: 0,
    });

    // workRect = (96..164, 170..270) + pad 18 = x: 78..182 (w=104), y: 152..288 (h=136)
    const ox = 78;
    const oy = 152;
    const toIdx = (cx: number, cy: number) => ((cy - oy) * reqSeen.target.width + (cx - ox)) * 4;

    // 1. 送入生图模型前，切口黑线像素 (130, 189) 已被清空（alpha=0）且纳入 editMask（alpha=255）
    const cutIdx = toIdx(130, 189);
    expect(reqSeen.editMask.data[cutIdx + 3]).toBe(255);
    expect(reqSeen.target.data[cutIdx + 3]).toBe(0);

    // 2. 落盘候选中该黑线区域已被彻底替换成满透明通道（255）的连续粉色肉色，零残灰线
    const full = decodePngRgba(await Bun.file(svc.resolveBatchFilePath(out.batch.batchId, "cand-0-full.png")).bytes());
    expect(full.data[cutIdx + 3]).toBe(255);
    expect(full.data[cutIdx]).toBe(245);
    expect(full.data[cutIdx + 1]).toBe(190);
    expect(full.data[cutIdx + 2]).toBe(175);

    // 3. 暴露腿部下端像素 (130, 240) 保持 100% 原始字节不动
    const lowerIdx = toIdx(130, 240);
    expect(full.data[lowerIdx]).toBe(245);
    expect(full.data[lowerIdx + 1]).toBe(190);
    expect(full.data[lowerIdx + 2]).toBe(175);
    expect(full.data[lowerIdx + 3]).toBe(255);
  });

  test("matchGrainAndTone 保护掩码内的深色手绘描边不被漂白，同时正常对齐填充区域色温与颗粒", () => {
    const w = 80;
    const h = 80;
    const refImg = makeRgba(w, h, (x, y) => {
      const g = ((x * 23 + y * 11) % 19) - 9;
      return [Math.min(255, Math.max(0, 235 + g)), Math.min(255, Math.max(0, 200 + g)), Math.min(255, Math.max(0, 155 + g)), 255];
    });
    const refProfile = measureTextureGrain(refImg);

    // 目标图内包含一条 4px 深棕手绘描边 x=24..27 [48, 30, 22] 以及光滑冷灰补底色 [148, 154, 158]
    const target = makeRgba(w, h, (x, y) => {
      if (x >= 20 && x <= 25 && y >= 15 && y <= 65) return [48, 30, 22, 255];
      if (x >= 26 && x <= 60 && y >= 15 && y <= 65) return [148, 154, 158, 255];
      return [235, 200, 155, 255];
    });
    const mask = new Uint8Array(w * h);
    for (let y = 15; y <= 65; y++) {
      for (let x = 20; x <= 60; x++) mask[y * w + x] = 255;
    }

    const res = matchGrainAndTone(target, mask, refProfile, { toneStrength: 0.95, grainStrength: 1.0, seed: 42 });
    // 深棕描边核心点 (22, 40) 保持原色不被洗淡
    const strokeOff = (40 * w + 22) * 4;
    expect(res.data[strokeOff]).toBe(48);
    expect(res.data[strokeOff + 1]).toBe(30);
    expect(res.data[strokeOff + 2]).toBe(22);

    // 光滑填充区中心点 (45, 40) 被显著向暖色参考偏移
    const fillOff = (40 * w + 45) * 4;
    expect(res.data[fillOff]!).toBeGreaterThan(190);
  });

  test("occluderLyids + maskStrokes + featherPx=5 时钳制笔迹与羽化外溢，且 ROI context 排除遮挡层防止串色", async () => {
    const dir = join(tempRoot, "occ-clamp-ctx");
    // 头部在底层 (y=40..180, x=100..260)，高领毛衣在顶层压住 y=155..230
    const headRgba = makeRgba(160, 140, (x, y) => {
      if (x >= 35 && x <= 55 && y >= 70 && y <= 90) return [245, 110, 80, 255]; // 脸颊红晕（在遮挡外 y=110..130）
      return [252, 238, 120, 255];
    });
    const sweaterRgba = makeRgba(180, 80, () => [125, 110, 115, 255]); // 暖灰毛衣
    const psdBuf = Buffer.from(
      writePsdBuffer(
        {
          width: 400,
          height: 320,
          children: [
            makeLayerFromRgba(10, "头部", 100, 40, headRgba),
            makeLayerFromRgba(11, "高领毛衣", 90, 155, sweaterRgba),
          ],
        },
        { noBackground: true },
      ),
    );
    await mkdir(join(dir, "spine"), { recursive: true });
    await Bun.write(join(dir, "spine", "source.psd"), psdBuf);

    let reqSeen!: ImageEditReq;
    const mockProv: ImageEditProvider = {
      id: "mock",
      defaultModel: "mock-1",
      async edit(req: ImageEditReq): Promise<ImageEditRes> {
        reqSeen = req;
        // 故意把整张候选填成纯绿色，验证外部可见像素（包含 >3px 的脸颊与越界笔迹）100% 不被改写
        const out = new RgbaImage(req.target.width, req.target.height);
        for (let i = 0; i < req.target.width * req.target.height; i++) {
          const o = i * 4;
          out.data[o] = 20;
          out.data[o + 1] = 230;
          out.data[o + 2] = 40;
          out.data[o + 3] = 255;
        }
        return { provider: "mock", model: "mock-1", candidates: [out] };
      },
    };
    const svc = new DecomposeService({
      sessionId: "20261201-100000-clmp",
      sessionDir: dir,
      engine: "spine",
      inpaintAdapter: new DecomposeInpaintAdapter(mockProv),
    });
    const view = await svc.init();
    const headLyid = view.layers.find((l) => l.name === "头部")!.lyid;
    const sweaterLyid = view.layers.find((l) => l.name === "高领毛衣")!.lyid;

    // 传入故意向上伸入脸颊区（y=105..160）的粗放笔迹 + dilatePx=20, featherPx=5
    const res = await svc.inpaintLayer({
      targetLyid: headLyid,
      occluderLyids: [sweaterLyid],
      roiRect: { x: 90, y: 145, width: 180, height: 60 },
      maskStrokes: [{ mode: "add", shape: "rect", points: [120, 105, 80, 70] }],
      prompt: "extend yellow neck behind sweater collar",
      candidateCount: 1,
      dilatePx: 20,
      featherPx: 5,
      bleedDepth: 0,
    });

    // 1. context 与 target 同尺寸，且不含高领毛衣的灰紫色 [125,110,115]
    expect(reqSeen.context).toBeDefined();
    expect(reqSeen.context!.width).toBe(reqSeen.target.width);
    expect(reqSeen.context!.height).toBe(reqSeen.target.height);
    let sawSweaterGrey = false;
    for (let i = 0; i < reqSeen.context!.width * reqSeen.context!.height; i++) {
      const o = i * 4;
      if (
        reqSeen.context!.data[o + 3]! > 200 &&
        Math.abs(reqSeen.context!.data[o]! - 125) <= 2 &&
        Math.abs(reqSeen.context!.data[o + 1]! - 110) <= 2
      ) {
        sawSweaterGrey = true;
        break;
      }
    }
    expect(sawSweaterGrey).toBe(false);

    // 2. workRect = head(100..260, 40..180) ∪ roi(90..270, 145..205) ∪ stroke(120..200,105..175) + pad 25 -> x:65..295, y:15..230
    const workX = 65;
    const workY = 15;
    const full = decodePngRgba(await Bun.file(svc.resolveBatchFilePath(res.batch.batchId, "cand-0-full.png")).bytes());
    const pxAt = (cx: number, cy: number) => {
      const o = ((cy - workY) * full.width + (cx - workX)) * 4;
      return [full.data[o]!, full.data[o + 1]!, full.data[o + 2]!, full.data[o + 3]!];
    };

    // 脸颊点 (145, 120) 虽被粗糙 stroke 扫中且 featherPx=5，但在遮挡外 >5px 仍必须保持 100% 原始橘红像素
    expect(pxAt(145, 120)).toEqual([245, 110, 80, 255]);
    // 笔迹重叠区上方 6px 处 (180, 149) 与无笔迹区上方 4px 处 (250, 151) 均保持原始淡黄 [252, 238, 120, 255] 零羽化外溢
    expect(pxAt(180, 149)).toEqual([252, 238, 120, 255]);
    expect(pxAt(250, 151)).toEqual([252, 238, 120, 255]);
    // 遮挡带正中 (180, 170) 与毛衣下透明扩展区 (180, 190) 已被正常补涂
    expect(pxAt(180, 170)[1]).toBe(230);
    expect(pxAt(180, 190)[1]).toBe(230);
  });

  test("alignCandidateToUnmaskedAnchors 与 inpaintOccludedLayer 自动拉回下移 +40px 候选并防重影", async () => {
    const w = 160;
    const h = 180;
    const target = makeRgba(w, h, (x, y) => {
      if (y < 20 || y >= 110 || x < 24 || x >= 136) return [0, 0, 0, 0];
      // 深色头顶外轮廓 + 橘红左/右脸颊锚点（高对比局部地标）
      if (y <= 25 || x <= 29 || x >= 131) return [55, 38, 28, 255];
      if ((x - 52) ** 2 + (y - 72) ** 2 <= 10 ** 2) return [245, 110, 80, 255];
      if ((x - 108) ** 2 + (y - 72) ** 2 <= 10 ** 2) return [245, 110, 80, 255];
      return [252, 236, 125, 255];
    });
    const editMask = new Uint8Array(w * h);
    for (let y = 110; y < 155; y++) {
      for (let x = 30; x < 130; x++) editMask[y * w + x] = 255;
    }

    // 构造一个已完美对齐（clean）的候选图，再复制出向下整体平移 +40px（drifted）的候选图
    const targetImg = new RgbaImage(w, h, new Uint8Array(target.data));
    const cleanImg = targetImg.clone();
    for (let y = 110; y < 155; y++) {
      for (let x = 30; x < 130; x++) {
        const o = (y * w + x) * 4;
        cleanImg.data[o] = 252;
        cleanImg.data[o + 1] = 236;
        cleanImg.data[o + 2] = 125;
        cleanImg.data[o + 3] = 255;
      }
    }
    const drifted = new RgbaImage(w, h);
    for (let y = 40; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const dst = (y * w + x) * 4;
        const src = ((y - 40) * w + x) * 4;
        drifted.data[dst] = cleanImg.data[src]!;
        drifted.data[dst + 1] = cleanImg.data[src + 1]!;
        drifted.data[dst + 2] = cleanImg.data[src + 2]!;
        drifted.data[dst + 3] = cleanImg.data[src + 3]!;
      }
    }

    // 1. 直接验证 alignCandidateToUnmaskedAnchors 不会动已对齐图，并能精确纠偏 +40px 下移图
    const untouched = alignCandidateToUnmaskedAnchors(targetImg, cleanImg, editMask);
    expect(untouched.data[(72 * w + 52) * 4]).toBe(245);
    const fixed = alignCandidateToUnmaskedAnchors(targetImg, drifted, editMask);
    // 原本 drifted 里 (52, 112) 的下移腮红被拉回原位 (52, 72)，而下颌补区 (52, 115) 恢复为纯净淡黄
    expect(fixed.data[(72 * w + 52) * 4]).toBe(245);
    expect(fixed.data[(115 * w + 52) * 4]).toBe(252);
    expect(fixed.data[(115 * w + 52) * 4 + 1]).toBe(236);

    // 2. 端到端通过 DecomposeInpaintAdapter.inpaintOccludedLayer 验证不会把下移腮红烤进下颌
    const mockProv: ImageEditProvider = {
      id: "mock",
      defaultModel: "mock-1",
      async edit(): Promise<ImageEditRes> {
        return { provider: "mock", model: "mock-1", candidates: [drifted.clone()] };
      },
    };
    const adapter = new DecomposeInpaintAdapter(mockProv);
    const inpRes = await adapter.inpaintOccludedLayer({
      targetLayer: target,
      editMask,
      instruction: "extend neck",
      count: 1,
      dilatePx: 0,
      featherPx: 0,
      bleedDepth: 0,
    });
    const out = inpRes.candidates[0]!.layer;
    const chinOff = (115 * w + 52) * 4;
    expect(out.data[chinOff]).toBe(252);
    expect(out.data[chinOff + 1]).toBe(236);
    expect(out.data[chinOff + 2]).toBe(125);
    expect(out.data[chinOff + 3]).toBe(255);
  });

  test("OpenAiImagesProvider 在网关返回与请求画幅不同的尺寸时先等比归一化再解包，保持坐标配准", async () => {
    const origFetch = globalThis.fetch;
    // 请求 256x256（chooseCanvasSize -> 1024x1024，square letterbox fill 1024x1024），但模拟网关返回 512x512
    globalThis.fetch = (async () => {
      const half = new RgbaImage(512, 512);
      for (let y = 0; y < 512; y++) {
        for (let x = 0; x < 512; x++) {
          const o = (y * 512 + x) * 4;
          // 在 512x512 中心右侧象限 (x>=256, y>=256) 涂蓝，对应 256x256 右下象限 (x>=128, y>=128)
          const inQuad = x >= 256 && y >= 256;
          half.data[o] = inQuad ? 30 : 220;
          half.data[o + 1] = inQuad ? 120 : 210;
          half.data[o + 2] = inQuad ? 245 : 60;
          half.data[o + 3] = 255;
        }
      }
      return new Response(JSON.stringify({ data: [{ b64_json: encodePngBytes(half).toString("base64") }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;
    try {
      const prov = new OpenAiImagesProvider(
        { api: "openai-images", baseUrl: "http://127.0.0.1:9/v1", apiKey: "test", model: "img-1", headers: {} },
        SILENT_LOG,
      );
      const tgt = new RgbaImage(256, 256, new Uint8Array(256 * 256 * 4).fill(200));
      const msk = new RgbaImage(256, 256, new Uint8Array(256 * 256 * 4).fill(255));
      const res = await prov.edit({ target: tgt, editMask: msk, exemplars: [], references: [], prompt: "test", count: 1, quality: "high" });
      const cand = res.candidates[0]!;
      expect(cand.width).toBe(256);
      expect(cand.height).toBe(256);
      // 左上角 (64, 64) 应为暖黄色，右下角 (192, 192) 应为蓝色
      const tl = (64 * 256 + 64) * 4;
      const br = (192 * 256 + 192) * 4;
      expect(cand.data[tl]!).toBeGreaterThan(200);
      expect(cand.data[br + 2]!).toBeGreaterThan(220);
      expect(cand.data[br]!).toBeLessThan(60);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("P0.2 & P1.1: 内部拼接黑疤审计、内衬碎片拦截与分解期视频运动预算", () => {
  test("auditStandaloneJointParts 拦住腿内黑拼接线、头底黑领线与「羽衬/内衬」碎片层，放行干净肢体", async () => {
    // 1. 克隆拼腿留下的内部横贯暗色拼接线（#lyid 34 类症状）
    const scarredLeg = makeRgba(120, 140, (x, y) => {
      if (x < 32 || x >= 88 || y < 8 || y >= 132) return [0, 0, 0, 0];
      if (x < 38 || x >= 82) return [120, 88, 72, 255];
      if (y >= 28 && y <= 33) return [64, 42, 30, 255];
      return [244, 188, 172, 255];
    });
    // 2. 下巴粘连深色衣领线的头部
    const scarredHead = makeRgba(180, 160, (x, y) => {
      if (x < 12 || x >= 168 || y < 10 || y >= 150) return [0, 0, 0, 0];
      if (y >= 126 && y <= 132) return [72, 64, 62, 255];
      return [248, 232, 130, 255];
    });
    // 3. 额外拆出的「前腹羽衬」补丁层
    const linerScrap = makeRgba(90, 40, () => [246, 240, 210, 255]);
    // 4. 干净无疤腿层（带抗锯齿柔和轮廓，无硬切直线、无平涂补丁、无横贯黑疤）
    const cleanLeg = makeRgba(120, 140, (x, y) => {
      if (y < 8 || y >= 132 || x < 32 || x >= 88) return [0, 0, 0, 0];
      const dx = Math.min(x - 32, 87 - x);
      const dy = Math.min(y - 8, 131 - y);
      const dEdge = Math.min(dx, dy);
      const alpha = dEdge === 0 ? 120 : dEdge === 1 ? 210 : 255;
      const g = ((x * 19 + y * 13) % 15) - 7;
      if (dx < 5) return [Math.min(255, 120 + g), Math.min(255, 88 + g), Math.min(255, 72 + g), alpha];
      return [Math.min(255, 240 + g), Math.min(255, 186 + g), Math.min(255, 170 + g), alpha];
    });

    expect(measureInteriorSeamBarPx(scarredLeg, "远侧腿足")).toBeGreaterThanOrEqual(14);
    expect(measureInteriorSeamBarPx(scarredHead, "头部")).toBeGreaterThanOrEqual(24);
    expect(measureInteriorSeamBarPx(cleanLeg, "近侧腿足")).toBe(0);

    const failReport = await auditStandaloneJointParts({
      outputDir: join(tempRoot, "audit-fail"),
      layers: [
        { lyid: 39, name: "远侧腿足", left: 0, top: 0, rgba: scarredLeg, hidden: false, variantRole: "base" },
        { lyid: 20, name: "头部", left: 0, top: 0, rgba: scarredHead, hidden: false, variantRole: "base" },
        { lyid: 48, name: "前腹羽衬", left: 0, top: 0, rgba: linerScrap, hidden: false, variantRole: "base" },
      ],
    });
    expect(failReport.passed).toBe(false);
    expect(failReport.issues.some((s) => s.includes("#lyid=39") && s.includes("暗色拼接线"))).toBe(true);
    expect(failReport.issues.some((s) => s.includes("#lyid=20") && s.includes("暗色拼接线"))).toBe(true);
    expect(failReport.issues.some((s) => s.includes("#lyid=48") && s.includes("内衬/补丁碎片层"))).toBe(true);

    const passReport = await auditStandaloneJointParts({
      outputDir: join(tempRoot, "audit-pass"),
      layers: [{ lyid: 34, name: "近侧腿足", left: 0, top: 0, rgba: cleanLeg, hidden: false, variantRole: "base" }],
    });
    expect(passReport.passed).toBe(true);
    expect(passReport.parts[0]!.interiorSeamBarPx).toBe(0);
  });

  test("decompose_plan 校验并持久化 motion_budget，pose-stress 按预算角度双向加压且单层工程视频分析注入预算指引", async () => {
    const dir = join(tempRoot, "budget-plan");
    const torso = makeLayerFromRgba(
      1,
      "毛衣",
      50,
      50,
      makeRgba(80, 58, () => [140, 125, 120, 255]),
    );
    const legL = makeLayerFromRgba(
      2,
      "近侧腿",
      55,
      106,
      makeRgba(24, 50, () => [244, 188, 172, 255]),
    );
    const psdBuf = Buffer.from(writePsdBuffer({ width: 200, height: 200, children: [legL, torso] }, { noBackground: true }));
    await mkdir(join(dir, "spine"), { recursive: true });
    await Bun.write(join(dir, "spine", "source.psd"), psdBuf);

    const svc = new DecomposeService({ sessionId: "20261201-100000-bud1", sessionDir: dir, engine: "spine" });
    await svc.init();

    const tools = new Map<string, { name: string; execute: (id: string, p: Record<string, unknown>) => Promise<{ content: Array<{ text?: string }> }> }>();
    createDecomposeExtension({ sessionId: svc.sessionId, service: svc, onPublishToEngine: async () => {} })({
      registerTool(t: never) {
        const tool = t as { name: string; execute: (id: string, p: Record<string, unknown>) => Promise<{ content: Array<{ text?: string }> }> };
        tools.set(tool.name, tool);
      },
    } as never);

    await tools.get("decompose_plan")!.execute("p1", {
      character_desc: "手绘毛衣鸟",
      facing: "left",
      target_facing: "right",
      motion_budget: {
        source_video_id: "vid-123",
        target_action_summary: "朝右三轮行走",
        head_tilt_deg: 28,
        arm_swing_deg: 45,
        leg_stride_deg: 34,
        torso_lean_deg: 8,
      },
      parts: [
        {
          id: "near_leg",
          zh_name: "近侧腿",
          z_order: 0,
          kind: "peel",
          status: "planned",
          occlusion_behind: ["torso"],
          max_swing_deg: 34,
          tuck_margin_px: 35,
          deform_mode: "tucked_limb",
        },
      ],
    });
    const inspected = await svc.inspect();
    expect(inspected.plan?.motionBudget).toEqual({
      sourceVideoId: "vid-123",
      targetActionSummary: "朝右三轮行走",
      headTiltDeg: 28,
      armSwingDeg: 45,
      legStrideDeg: 34,
      torsoLeanDeg: 8,
    });
    expect(inspected.plan?.parts[0]?.maxSwingDeg).toBe(34);
    expect(inspected.plan?.parts[0]?.deformMode).toBe("tucked_limb");

    // 对比 renderPoseStressRsi 传 motionBudget：±15° 与 ±38° 下髋部撕裂明显增大
    const stressOut = await tools.get("decompose_pose_stress_rsi")!.execute("s1", {});
    expect(stressOut.content[0]!.text).toContain("4 面板姿态压测结果");

    const mild = await renderPoseStressRsi({
      canvas: { width: 200, height: 200 },
      layers: [
        { lyid: 2, name: "近侧腿", left: 55, top: 106, rgba: makeRgba(24, 50, () => [244, 188, 172, 255]), hidden: false },
        { lyid: 1, name: "毛衣", left: 50, top: 50, rgba: makeRgba(80, 58, () => [140, 125, 120, 255]), hidden: false },
      ],
      outputDir: join(tempRoot, "mild-stress"),
      motionBudget: { headTiltDeg: 12, legStrideDeg: 15 },
    });
    const wide = await renderPoseStressRsi({
      canvas: { width: 200, height: 200 },
      layers: [
        { lyid: 2, name: "近侧腿", left: 55, top: 106, rgba: makeRgba(24, 50, () => [244, 188, 172, 255]), hidden: false },
        { lyid: 1, name: "毛衣", left: 50, top: 50, rgba: makeRgba(80, 58, () => [140, 125, 120, 255]), hidden: false },
      ],
      outputDir: join(tempRoot, "wide-stress"),
      motionBudget: { headTiltDeg: 35, legStrideDeg: 45 },
    });
    expect(wide.metrics.hipGapPixels).toBeGreaterThan(mild.metrics.hipGapPixels);
    expect(wide.passed).toBe(false);
    expect(wide.issues.some((i) => i.includes("±45°"))).toBe(true);
  });

});
