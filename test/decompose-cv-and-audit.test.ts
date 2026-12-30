/**
 * Apache-2.0 开源库（sharp + @techstark/opencv-js）与 Clean-Room 5 项 L2D 防穿帮质量门禁单测。
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  estimateSimilarityTransform,
  registerImageToReference,
  warpRgbaPremultiplied,
} from "../src/decompose/cv-register";
import {
  fastCropRgba,
  fastDecodeImage,
  fastDownsampleToGrid,
  fastPngEncode,
  isJpegMagic,
  isPngMagic,
} from "../src/decompose/fast-image";
import {
  auditRearHairCoverage,
  compositeRearHairUnderlay,
  detectDuplicateOverlapPairs,
  detectFakeCheckerboard,
  healEnclosedPinholes,
  renderRearHairShiftDiagnostic,
  runL2dLayerAudit,
} from "../src/decompose/l2d-audit";
import {
  OpenAiImagesProvider,
  probeImageProviderHealth,
  sanitizeEndpointUrl,
  stripContentTypeHeader,
} from "../src/inpaint/openai-images";
import { RgbaImage } from "../src/inpaint/image";
import type { Logger } from "../src/log";
import { applyOccluderLockMerge } from "../src/decompose/occluder-lock";
import { DecomposeInpaintAdapter } from "../src/decompose/inpaint-adapter";
import { DecomposeService } from "../src/decompose/service";
import type { DecomposeAcceleratorPort, RgbaBuffer } from "../src/decompose/types";

const tempDirs: string[] = [];
async function makeTemp(prefix: string): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}
afterEach(async () => {
  while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

/** 生成带丰富角点/纹路的合成二次元局部特征图（保证 ORB 稳定检出特征）。 */
function makeRichPattern(w: number, h: number): RgbaBuffer {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      const inMargin = x >= 24 && x < w - 24 && y >= 24 && y < h - 24;
      if (!inMargin) continue;
      // 叠加不同尺度的方格、圆环与斜线模拟头发/饰品高对比线稿特征。
      const c1 = ((Math.floor(x / 17) + Math.floor(y / 23)) % 2) === 0 ? 70 : 210;
      const dx = x - w * 0.45;
      const dy = y - h * 0.48;
      const ring = Math.abs(Math.hypot(dx, dy) - 62) < 8 ? 1 : 0;
      const cross = Math.abs((x * 1.1) - y) < 5 || Math.abs((x + y) - w * 0.95) < 5 ? 1 : 0;
      const v = ring ? 30 : cross ? 245 : c1;
      const dot = ((x * 13 + y * 29) % 97) < 9 ? 255 : v;
      data[o] = Math.min(255, dot);
      data[o + 1] = Math.min(255, Math.max(0, v - 30));
      data[o + 2] = Math.min(255, ring ? 200 : ((x * 7 + y * 11) % 180) + 40);
      data[o + 3] = 255;
    }
  }
  return { width: w, height: h, data };
}

/** 构造人工平移 + 缩放的测试候选图。 */
async function shiftAndScale(src: RgbaBuffer, tx: number, ty: number, scale: number): Promise<RgbaBuffer> {
  const inv = 1 / scale;
  return warpRgbaPremultiplied(
    src,
    { a: inv, b: 0, tx: -tx * inv, ty: -ty * inv, scale: inv, angleDeg: 0, inliers: 99, skipped: false },
    src.width,
    src.height,
  );
}

describe("sharp fast-image & OpenCV similarity registration", () => {
  test("fast-image lossless encode/decode, crop, grid downsample and magic byte checks", async () => {
    const img = makeRichPattern(120, 100);
    const png = await fastPngEncode(img);
    expect(isPngMagic(png)).toBe(true);
    expect(isJpegMagic(png)).toBe(false);
    expect(isJpegMagic(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe(true);

    const decoded = await fastDecodeImage(png, { strictPng: true });
    expect(decoded.width).toBe(120);
    expect(decoded.height).toBe(100);
    const cropped = await fastCropRgba(decoded, { x: 24, y: 24, width: 40, height: 30 });
    expect(cropped.width).toBe(40);
    expect(cropped.height).toBe(30);
    const grid = await fastDownsampleToGrid(decoded, 60);
    expect(grid.width).toBe(60);
    expect(grid.height).toBe(50);

    await expect(fastDecodeImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]), { strictPng: true })).rejects.toThrow("JPEG");
  });

  test("OpenCV ORB + 2-point RANSAC recovers shift (+14, -9) and scale (1.12x) without dark edge halo", async () => {
    const ref = makeRichPattern(320, 320);
    const cand = await shiftAndScale(ref, -14, 9, 1 / 1.12);
    const est = await estimateSimilarityTransform(ref, cand);
    expect(est).not.toBeNull();
    expect(est!.skipped).toBe(false);
    expect(est!.inliers).toBeGreaterThanOrEqual(10);
    expect(Math.abs(est!.scale - 1 / 1.12)).toBeLessThan(0.05);

    const reg = await registerImageToReference(ref, cand);
    expect(reg.warped).toBe(true);
    // 验证配准后与参考图在内部重叠区的平均像素误差显著低于未配准图。
    const mae = (a: RgbaBuffer, b: RgbaBuffer) => {
      let sum = 0;
      let cnt = 0;
      for (let y = 60; y < 260; y += 2) {
        for (let x = 60; x < 260; x += 2) {
          const o = (y * a.width + x) * 4;
          if (a.data[o + 3]! < 200) continue;
          sum += (Math.abs(a.data[o]! - b.data[o]!) + Math.abs(a.data[o + 1]! - b.data[o + 1]!) + Math.abs(a.data[o + 2]! - b.data[o + 2]!)) / 3;
          cnt++;
        }
      }
      return cnt > 0 ? sum / cnt : 255;
    };
    const errBefore = mae(ref, cand);
    const errAfter = mae(ref, reg.rgba);
    expect(errAfter).toBeLessThan(errBefore * 0.4);
  });
});

describe("5 Clean-Room L2D quality gates", () => {
  test("detectFakeCheckerboard catches RGB checkerboard and ignores real transparency & vertical stripes", () => {
    const w = 128, h = 128;
    const checker = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4;
        const c = ((Math.floor(x / 16) + Math.floor(y / 16)) % 2) === 0 ? 235 : 195;
        checker[o] = c; checker[o + 1] = c; checker[o + 2] = c; checker[o + 3] = 255;
      }
    }
    expect(detectFakeCheckerboard({ width: w, height: h, data: checker }).detected).toBe(true);

    // 真实透明背景不应误报
    const realTrans = new Uint8ClampedArray(checker);
    for (let i = 0; i < w * h / 2; i++) realTrans[i * 4 + 3] = 0;
    expect(detectFakeCheckerboard({ width: w, height: h, data: realTrans }).detected).toBe(false);

    // 单向竖条纹不应误报（无纵向交替跳变）
    const stripes = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4;
        const c = Math.floor(x / 16) % 2 === 0 ? 235 : 195;
        stripes[o] = c; stripes[o + 1] = c; stripes[o + 2] = c; stripes[o + 3] = 255;
      }
    }
    expect(detectFakeCheckerboard({ width: w, height: h, data: stripes }).detected).toBe(false);
  });

  test("detectDuplicateOverlapPairs flags duplicate parts and skips backdrop/clipping", async () => {
    const mkBox = (lyid: number, name: string, rgb: [number, number, number], clipping = false) => {
      const data = new Uint8ClampedArray(128 * 128 * 4);
      for (let y = 20; y < 80; y++) {
        for (let x = 20; x < 80; x++) {
          const o = (y * 128 + x) * 4;
          data[o] = rgb[0]; data[o + 1] = rgb[1]; data[o + 2] = rgb[2]; data[o + 3] = 255;
        }
      }
      return { lyid, name, left: 0, top: 0, rgba: { width: 128, height: 128, data }, hidden: false, clipping };
    };
    const pairs = await detectDuplicateOverlapPairs(
      [
        mkBox(1, "background", [200, 120, 100]),
        mkBox(2, "arm_l", [200, 120, 100]),
        mkBox(3, "arm_copy", [202, 118, 98]),
        mkBox(4, "clip_shadow", [200, 120, 100], true),
      ],
      { width: 128, height: 128 },
    );
    expect(pairs.length).toBe(1);
    expect(pairs[0]!.lowerLyid).toBe(2);
    expect(pairs[0]!.upperLyid).toBe(3);

    // 合法衬底层对（脸底+小眼白、后发+小刘海）必须豁免，而 1:1 等大克隆双影仍必须拦截
    const smallPart = (lyid: number, name: string, rgb: [number, number, number]) => {
      const data = new Uint8ClampedArray(128 * 128 * 4);
      for (let y = 25; y < 55; y++) {
        for (let x = 25; x < 55; x++) {
          const o = (y * 128 + x) * 4;
          data[o] = rgb[0]; data[o + 1] = rgb[1]; data[o + 2] = rgb[2]; data[o + 3] = 255;
        }
      }
      return { lyid, name, left: 0, top: 0, rgba: { width: 128, height: 128, data }, hidden: false, clipping: false };
    };
    const backingPairs = await detectDuplicateOverlapPairs(
      [
        mkBox(16, "后发·主体衬底", [175, 45, 50]),
        smallPart(51, "前发·画右刘海", [178, 48, 52]),
        mkBox(19, "脸部·脸底与耳", [240, 215, 200]),
        smallPart(24, "眼部·画右眼白", [245, 232, 220]),
        mkBox(2, "arm_l", [200, 120, 100]),
        mkBox(3, "arm_copy", [202, 118, 98]),
        mkBox(20, "脸底", [240, 215, 200]),
        mkBox(21, "眼部·克隆脸底", [241, 216, 201]),
      ],
      { width: 128, height: 128 },
    );
    expect(backingPairs.some((p) => p.lowerLyid === 16 && p.upperLyid === 51)).toBe(false);
    expect(backingPairs.some((p) => p.lowerLyid === 19 && p.upperLyid === 24)).toBe(false);
    expect(backingPairs.some((p) => p.lowerLyid === 2 && p.upperLyid === 3)).toBe(true);
    expect(backingPairs.some((p) => p.lowerLyid === 20 && p.upperLyid === 21)).toBe(true);
  });

  test("auditRearHairCoverage detects face-core gap, underlay heals keeping outer hair intact, and diagnostic PNG renders", async () => {
    const cw = 128, ch = 128;
    const face = new Uint8ClampedArray(cw * ch * 4);
    const back = new Uint8ClampedArray(cw * ch * 4);
    const underlay = new Uint8ClampedArray(cw * ch * 4);
    for (let y = 0; y < ch; y++) {
      for (let x = 0; x < cw; x++) {
        const o = (y * cw + x) * 4;
        if (x >= 36 && x <= 92 && y >= 24 && y <= 84) {
          face[o] = 250; face[o + 1] = 220; face[o + 2] = 200; face[o + 3] = 255;
        }
        // 后发故意在脸心挖空 [48..80, 38..72]
        const inHair = x >= 24 && x <= 104 && y >= 18 && y <= 112;
        const inHole = x >= 48 && x <= 80 && y >= 38 && y <= 72;
        if (inHair && !inHole) {
          back[o] = 160; back[o + 1] = 60; back[o + 2] = 80; back[o + 3] = 255;
        }
        if (x >= 40 && x <= 88 && y >= 30 && y <= 80) {
          underlay[o] = 90; underlay[o + 1] = 30; underlay[o + 2] = 45; underlay[o + 3] = 255;
        }
      }
    }
    const backL = { lyid: 1, name: "back_hair", left: 0, top: 0, rgba: { width: cw, height: ch, data: back }, hidden: false };
    const faceL = { lyid: 2, name: "face_base", left: 0, top: 0, rgba: { width: cw, height: ch, data: face }, hidden: false };

    const covBefore = await auditRearHairCoverage(backL, faceL, { width: cw, height: ch });
    expect(covBefore.passed).toBe(false);
    expect(covBefore.missingPixels).toBeGreaterThan(200);

    const healed = await compositeRearHairUnderlay(backL.rgba, { width: cw, height: ch, data: underlay }, faceL.rgba);
    // 外缘原后发像素逐字节不变
    const outerIdx = (20 * cw + 28) * 4;
    expect(healed.data[outerIdx]).toBe(160);
    expect(healed.data[outerIdx + 3]).toBe(255);

    const covAfter = await auditRearHairCoverage({ ...backL, rgba: healed }, faceL, { width: cw, height: ch });
    expect(covAfter.passed).toBe(true);

    const diagPng = renderRearHairShiftDiagnostic(backL, faceL, { width: cw, height: ch });
    expect(isPngMagic(diagPng)).toBe(true);
  });

  test("healEnclosedPinholes heals <=2% pinhole freezing exterior AA and refuses >2% tear", () => {
    const w = 100, h = 100;
    const mkSclera = (holeSide: number): RgbaBuffer => {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let y = 10; y < 90; y++) {
        for (let x = 10; x < 90; x++) {
          const o = (y * w + x) * 4;
          const isEdge = y === 10 || y === 89 || x === 10 || x === 89;
          data[o] = 250; data[o + 1] = 248; data[o + 2] = 245;
          data[o + 3] = isEdge ? 140 : 255;
        }
      }
      for (let y = 45; y < 45 + holeSide; y++) {
        for (let x = 45; x < 45 + holeSide; x++) {
          data[(y * w + x) * 4 + 3] = 0;
        }
      }
      return { width: w, height: h, data };
    };

    const small = mkSclera(4); // 16 / 6400 = 0.25% <= 2%
    const r1 = healEnclosedPinholes(small);
    expect(r1.status).toBe("healed");
    expect(r1.changed).toBe(true);
    expect(r1.rgba.data[(46 * w + 46) * 4 + 3]).toBe(255);
    // 外缘抗锯齿像素逐位冻结
    expect(r1.rgba.data[(10 * w + 20) * 4 + 3]).toBe(140);

    const tear = mkSclera(22); // 484 / 6400 = 7.5% > 2%
    const r2 = healEnclosedPinholes(tear);
    expect(r2.status).toBe("tear_exceeds_limit");
    expect(r2.changed).toBe(false);
    expect(r2.rgba.data[(50 * w + 50) * 4 + 3]).toBe(0);
  });

  test("regenerateLayer transactional guard rejects >2% sclera tear without overwriting HEAD", async () => {
    const dir = await makeTemp("l2d-regen-guard-");
    const w = 80, h = 80;
    const good = new Uint8ClampedArray(w * h * 4);
    const bad = new Uint8ClampedArray(w * h * 4);
    for (let y = 10; y < 70; y++) {
      for (let x = 10; x < 70; x++) {
        const o = (y * w + x) * 4;
        good[o] = 248; good[o + 1] = 248; good[o + 2] = 248; good[o + 3] = 255;
        const inTear = x >= 25 && x < 55 && y >= 25 && y < 55;
        if (!inTear) {
          bad[o] = 248; bad[o + 1] = 248; bad[o + 2] = 248; bad[o + 3] = 255;
        }
      }
    }
    await Bun.write(join(dir, "decompose", "original.png"), await fastPngEncode({ width: w, height: h, data: good }));
    const badPng = await fastPngEncode({ width: w, height: h, data: bad });
    const mockPort: DecomposeAcceleratorPort = {
      name: "ming",
      async decompose() {
        return {
          kind: "layers",
          canvas: { width: w, height: h },
          layers: [{ name: "eye_sclera_L", left: 0, top: 0, png: badPng }],
        };
      },
    };
    const svc = new DecomposeService({
      sessionId: "regen-guard",
      sessionDir: dir,
      engine: "live2d",
      accelerators: { ming: { name: "ming", transport: "mcp-http", url: "http://127.0.0.1:18420/mcp" } },
      acceleratorFactory: () => mockPort,
    });
    await svc.init();
    await svc.applyPsdOps([{ op: "rename_node", lyid: 1, name: "eye_sclera_L" }], "rename sclera");
    const beforeHead = await svc.psdDoc.getHead();

    await expect(
      svc.regenerateLayer({ targetLyid: 1, acceleratorName: "ming", padPx: 0 }),
    ).rejects.toThrow("蒙版撕裂");
    const afterHead = await svc.psdDoc.getHead();
    expect(afterHead.revId).toBe(beforeHead.revId);

    const audit = await runL2dLayerAudit(
      [{ lyid: 1, name: "eye_sclera_L", left: 0, top: 0, rgba: { width: w, height: h, data: good }, hidden: false }],
      { width: w, height: h },
    );
    expect(audit.passed).toBe(true);
  });

  test("auditRearHairCoverage & runL2dLayerAudit flag blurry smear inside textured back hair", async () => {
    const cw = 220, ch = 220;
    const faceData = new Uint8ClampedArray(cw * ch * 4);
    const backData = new Uint8ClampedArray(cw * ch * 4);
    for (let y = 0; y < ch; y++) {
      for (let x = 0; x < cw; x++) {
        const o = (y * cw + x) * 4;
        if (x >= 60 && x < 160 && y >= 60 && y < 160) {
          faceData[o] = 245; faceData[o + 1] = 215; faceData[o + 2] = 195; faceData[o + 3] = 255;
        }
        if (x >= 10 && x < 210 && y >= 10 && y < 210) {
          const inSmear = x >= 50 && x < 170 && y >= 50 && y < 170;
          if (inSmear) {
            backData[o] = 160; backData[o + 1] = 40; backData[o + 2] = 50; backData[o + 3] = 255;
          } else {
            const bright = x % 4 < 2;
            backData[o] = bright ? 225 : 85;
            backData[o + 1] = bright ? 70 : 20;
            backData[o + 2] = bright ? 80 : 30;
            backData[o + 3] = 255;
          }
        }
      }
    }
    const backL = { lyid: 47, name: "后发·画右披发", left: 0, top: 0, rgba: { width: cw, height: ch, data: backData }, hidden: false };
    const faceL = { lyid: 37, name: "脸底与耳", left: 0, top: 0, rgba: { width: cw, height: ch, data: faceData }, hidden: false };
    const cov = await auditRearHairCoverage(backL, faceL, { width: cw, height: ch });
    expect(cov.missingRatio).toBe(0);
    expect(cov.blurryFillDetected).toBe(true);
    expect(cov.passed).toBe(false);

    const report = await runL2dLayerAudit([backL, faceL], { width: cw, height: ch });
    expect(report.passed).toBe(false);
    expect(report.remediations.some((r) => r.defectKind === "blurry_inpaint_smear" && r.lyid === 47)).toBe(true);

    // 贴合 4K 厚涂低梯度实测场景（outerSharpness≈6, coreSharpness≈1）必须检出，而纯平涂（outerSharpness<4）不误报
    const painterlyBack = new Uint8ClampedArray(cw * ch * 4);
    const flatBack = new Uint8ClampedArray(cw * ch * 4);
    for (let y = 0; y < ch; y++) {
      for (let x = 0; x < cw; x++) {
        const o = (y * cw + x) * 4;
        if (x >= 10 && x < 210 && y >= 10 && y < 210) {
          flatBack[o] = 160; flatBack[o + 1] = 40; flatBack[o + 2] = 50; flatBack[o + 3] = 255;
          const inSmear = x >= 50 && x < 170 && y >= 50 && y < 170;
          const d = inSmear ? (x % 4 < 2 ? 1 : 0) : (x % 4 < 2 ? 6 : 0);
          painterlyBack[o] = 160 + d;
          painterlyBack[o + 1] = 40 + d;
          painterlyBack[o + 2] = 50 + d;
          painterlyBack[o + 3] = 255;
        }
      }
    }
    const covPainterly = await auditRearHairCoverage(
      { ...backL, rgba: { width: cw, height: ch, data: painterlyBack } },
      faceL,
      { width: cw, height: ch },
    );
    expect(covPainterly.outerSharpness).toBeGreaterThanOrEqual(4);
    expect(covPainterly.outerSharpness).toBeLessThan(10);
    expect(covPainterly.coreSharpness).toBeLessThan(3);
    expect(covPainterly.blurryFillDetected).toBe(true);
    expect(covPainterly.passed).toBe(false);

    const covFlat = await auditRearHairCoverage(
      { ...backL, rgba: { width: cw, height: ch, data: flatBack } },
      faceL,
      { width: cw, height: ch },
    );
    expect(covFlat.blurryFillDetected).toBeUndefined();
    expect(covFlat.passed).toBe(true);
  });
});

describe("OpenAiImagesProvider hardening & health probe", () => {
  test("strips Content-Type, retries transient 503, sanitizes errors and probes health without leaking apiKey", async () => {
    expect(sanitizeEndpointUrl("https://user:pass@example.com/v1/images/edits?key=secret")).toBe(
      "https://example.com/v1/images/edits",
    );
    expect(stripContentTypeHeader({ "Content-Type": "application/json", "X-Test": "1" })).toEqual({ "X-Test": "1" });

    const silentLog = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } } as unknown as Logger;
    const outPng = await fastPngEncode({ width: 32, height: 32, data: new Uint8ClampedArray(32 * 32 * 4).fill(200) });
    let seenContentType = "";
    let attempts = 0;

    const srv = Bun.serve({
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname.endsWith("/models")) {
          return Response.json({ data: [{ id: "m1" }] });
        }
        attempts++;
        seenContentType = req.headers.get("content-type") ?? "";
        if (attempts === 1) {
          return new Response("upstream busy", { status: 503 });
        }
        return Response.json({ data: [{ b64_json: outPng.toString("base64") }] });
      },
    });
    try {
      const cfg = {
        api: "openai-images" as const,
        model: "work/gpt-image-2.6-flare",
        baseUrl: `http://127.0.0.1:${srv.port}/v1`,
        apiKey: "super-secret-key",
        headers: { "Content-Type": "application/json" },
      };
      const health = await probeImageProviderHealth(cfg, `http://127.0.0.1:${srv.port}/v1`);
      expect(health.reachable).toBe(true);
      expect(health.status).toBe("ok");
      expect(health.sameOriginAsProvider).toBe(true);
      expect(JSON.stringify(health)).not.toContain("super-secret-key");

      const prov = new OpenAiImagesProvider(cfg, silentLog, { retryBaseMs: 1, maxAttempts: 2 });
      const target = new RgbaImage(32, 32, new Uint8Array(32 * 32 * 4).fill(180));
      const editMask = new RgbaImage(32, 32, new Uint8Array(32 * 32 * 4).fill(255));
      const res = await prov.edit({
        prompt: "complete hair",
        target,
        editMask,
        exemplars: [],
        references: [],
        count: 1,
        quality: "high",
      });
      expect(attempts).toBe(2);
      expect(seenContentType.toLowerCase()).toContain("multipart/form-data");
      expect(res.candidates.length).toBe(1);
    } finally {
      srv.stop(true);
    }

    const deadHealth = await probeImageProviderHealth(
      {
        api: "openai-images",
        model: "work/gpt-image-2.6-flare",
        baseUrl: `http://127.0.0.1:${srv.port}/v1`,
        apiKey: "super-secret-key",
        headers: {},
      },
      undefined,
      1000,
    );
    expect(deadHealth.reachable).toBe(false);
    expect(deadHealth.status).toBe("unreachable");
    expect(JSON.stringify(deadHealth)).not.toContain("super-secret-key");
  });
});

describe("Upper occluder-lock merge", () => {
  test("applyOccluderLockMerge locks exposed pixels, clears sky leak and keeps occluded generated underlay", () => {
    const w = 6, h = 1;
    const oldRgba = {
      width: w,
      height: h,
      data: new Uint8ClampedArray([
        // 0: exposed sky (old smudge) -> must clear to 0
        200, 0, 0, 255,
        // 1: exposed original -> must preserve byte-for-byte
        10, 80, 200, 255,
        // 2: occluded under upper -> must take generated
        50, 50, 50, 255,
        // 3: transition blend (~0.5)
        100, 100, 100, 255,
        // 4: occluded over empty sky -> must take generated
        0, 0, 0, 0,
        // 5: exposed sky (already empty)
        0, 0, 0, 0,
      ]),
    };
    const newRgba = {
      width: w,
      height: h,
      data: new Uint8ClampedArray([
        20, 220, 40, 255,
        20, 220, 40, 255,
        20, 220, 40, 255,
        200, 200, 200, 255,
        20, 220, 40, 255,
        20, 220, 40, 255,
      ]),
    };
    const upperAlpha = new Uint8Array([0, 0, 255, 108, 255, 0]);
    const origAlpha = new Uint8Array([0, 255, 255, 255, 0, 0]);

    const merged = applyOccluderLockMerge({ oldRgba, newRgba, upperAlpha, origAlpha });
    expect([...merged.rgba.data.subarray(0, 4)]).toEqual([0, 0, 0, 0]);
    expect([...merged.rgba.data.subarray(4, 8)]).toEqual([10, 80, 200, 255]);
    expect([...merged.rgba.data.subarray(8, 12)]).toEqual([20, 220, 40, 255]);
    expect(merged.rgba.data[12]!).toBeGreaterThan(100);
    expect(merged.rgba.data[12]!).toBeLessThan(200);
    expect([...merged.rgba.data.subarray(16, 20)]).toEqual([20, 220, 40, 255]);
    expect([...merged.rgba.data.subarray(20, 24)]).toEqual([0, 0, 0, 0]);
    expect(merged.keptNewPixels).toBe(2);
    expect(merged.clearedSkyPixels).toBe(2);
  });

  test("inpaintLayerOp automatically applies upper occluder-lock when upper visible layers exist", async () => {
    const dir = await makeTemp("l2d-occ-lock-e2e-");
    const w = 60, h = 40;
    // 原画仅在 x in [10, 50) 不透明；x in [0, 10) 和 [50, 60) 为透明天空。
    const orig = new Uint8ClampedArray(w * h * 4);
    const upper = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4;
        if (x >= 10 && x < 50) {
          orig[o] = 15; orig[o + 1] = 85; orig[o + 2] = 205; orig[o + 3] = 255;
        }
        // 上层遮挡覆盖 x in [30, 50)
        if (x >= 30 && x < 50) {
          upper[o] = 220; upper[o + 1] = 190; upper[o + 2] = 170; upper[o + 3] = 255;
        }
      }
    }
    await Bun.write(join(dir, "decompose", "original.png"), await fastPngEncode({ width: w, height: h, data: orig }));
    const mockProvider = {
      id: "mock-img",
      defaultModel: "mock",
      async edit(req: { target: RgbaImage }) {
        const tw = req.target.width;
        const th = req.target.height;
        const out = new RgbaImage(tw, th);
        for (let i = 0; i < tw * th; i++) {
          out.data[i * 4] = 20;
          out.data[i * 4 + 1] = 220;
          out.data[i * 4 + 2] = 40;
          out.data[i * 4 + 3] = 255;
        }
        return { provider: "mock-img", model: "mock", candidates: [out] };
      },
    };
    const svc = new DecomposeService({
      sessionId: "occ-lock",
      sessionDir: dir,
      engine: "live2d",
      inpaintAdapter: new DecomposeInpaintAdapter(mockProvider),
    });
    await svc.init();
    await svc.applyPsdOps(
      [{ op: "add_layer", parentGroupLyid: null, index: 1, name: "UpperOcc", pixels: { width: w, height: h, data: upper }, left: 0, top: 0 }],
      "add upper occluder",
    );
    const { batch } = await svc.inpaintLayer({
      targetLyid: 1,
      roiRect: { x: 0, y: 0, width: w, height: h },
      prompt: "fill background",
      candidateCount: 1,
      matchGrain: false,
    });
    const candPath = svc.resolveBatchFilePath(batch.batchId, "cand-0-full.png");
    const candRgba = await fastDecodeImage(Buffer.from(await Bun.file(candPath).bytes()));
    // 透空天空 (5, 20) 必须被置零
    expect(candRgba.data[(20 * w + 5) * 4 + 3]).toBe(0);
    // 暴露原画 (20, 20) 必须逐字节保留原蓝
    expect([...candRgba.data.subarray((20 * w + 20) * 4, (20 * w + 20) * 4 + 4)]).toEqual([15, 85, 205, 255]);
    // 遮挡区 (40, 20) 必须写入绿色生成底纹
    expect(candRgba.data[(20 * w + 40) * 4 + 1]).toBeGreaterThan(200);
    expect(candRgba.data[(20 * w + 40) * 4 + 3]).toBe(255);
  });
});
