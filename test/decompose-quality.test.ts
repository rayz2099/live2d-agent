import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadImage } from "@napi-rs/canvas";
import { writePsdBuffer } from "ag-psd";
import { createDecomposeExtension } from "../src/agent/decompose-extension";
import {
  auditStandaloneJointParts,
  DecomposeService,
  detectBackdropKind,
  extractChromaKey,
  featherSeamEdge,
  matchGrainAndTone,
  measureTextureGrain,
  renderPoseStressRsi,
  runArtworkPreflight,
  type PoseStressLayerInput,
  type RgbaBuffer,
} from "../src/decompose";
import { closePsdDocWorker, encodePngRgba } from "../src/psd-doc";

afterAll(async () => {
  await closePsdDocWorker();
});

/** 构造直通 Alpha 像素缓冲，便于单测精确控制每个区域的通道与抗锯齿权重。 */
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
  const r = Math.round(v);
  return r <= 0 ? 0 : r >= 255 ? 255 : r;
}

/** 合成确定性蜡笔噪点，用于测试纹理测量与补丁颗粒重建。 */
function chalkDelta(x: number, y: number): number {
  const h = (Math.imul(x, 374761393) + Math.imul(y, 668265263)) | 0;
  const m = Math.imul(h ^ (h >>> 13), 1274126177);
  const u = ((m ^ (m >>> 16)) >>> 0) / 4294967295;
  return Math.round((u - 0.5) * 34);
}

/** 绘制带可选圆角/实心区域的图层矩形缓冲，简化多部件压测用例构造。 */
function makeSolidRectLayer(
  w: number,
  h: number,
  rgb: [number, number, number],
  drawExtra?: (x: number, y: number) => [number, number, number, number] | null,
): RgbaBuffer {
  return makeRgba(w, h, (x, y) => {
    const extra = drawExtra?.(x, y);
    if (extra) return extra;
    return [rgb[0], rgb[1], rgb[2], 255];
  });
}

/** 在给定画布上绘制标准 A-Pose 角色（含头、躯干、45°张臂、分开双腿），支持绿幕/透明及肌理开关。 */
function buildSyntheticAPose(opts: {
  size: number;
  marginRatio: number;
  backdrop: "chroma_green" | "transparent" | "complex";
  gluedLimbs?: boolean;
  chalkGrain?: boolean;
  pantsColorDiff?: boolean;
}): RgbaBuffer {
  const s = opts.size;
  const pad = Math.round(s * opts.marginRatio);
  const cx = s / 2;
  const charH = s - pad * 2;
  const charW = charH * 0.72;
  const topY = pad;

  return makeRgba(s, s, (x, y) => {
    const ny = (y - topY) / charH;
    const nx = (x - cx) / (charW / 2);

    // 1. 头部圆形（ny: 0.0..0.34）
    const headCy = 0.17;
    const headDist = Math.hypot(nx / 0.42, (ny - headCy) / 0.17);
    const inHead = headDist <= 1.0;

    // 2. 躯干上衣（ny: 0.30..0.66）
    const inTorso = ny >= 0.30 && ny <= 0.66 && Math.abs(nx) <= 0.34;

    // 3. 双臂：A-Pose 45° 斜向外展 vs 紧贴躯干
    let inArm = false;
    if (ny >= 0.34 && ny <= 0.66) {
      if (opts.gluedLimbs) {
        inArm = Math.abs(nx) <= 0.44;
      } else {
        const armCenter = 0.34 + (ny - 0.34) * 1.45;
        inArm = Math.abs(Math.abs(nx) - armCenter) <= 0.11 && Math.abs(nx) >= 0.46;
      }
    }

    // 4. 下身肚皮（ny: 0.60..0.74）+ 双腿（ny: 0.72..1.00）
    const inBelly = ny >= 0.60 && ny <= 0.74 && Math.abs(nx) <= 0.32;
    let inLegs = false;
    if (ny >= 0.72 && ny <= 1.0) {
      if (opts.gluedLimbs) {
        inLegs = Math.abs(nx) <= 0.30;
      } else {
        inLegs = Math.abs(Math.abs(nx) - 0.19) <= 0.11;
      }
    }

    const inside = inHead || inTorso || inArm || inBelly || inLegs;
    if (!inside) {
      if (opts.backdrop === "transparent") return [0, 0, 0, 0];
      if (opts.backdrop === "chroma_green") return [0, 255, 0, 255];
      // 复杂多色棋盘渐变背景
      const tile = ((Math.floor(x / 16) + Math.floor(y / 16)) % 2) === 0;
      return tile ? [clampByte((x / s) * 255), 80, 180, 255] : [220, clampByte((y / s) * 255), 60, 255];
    }

    // 内部配色与颗粒
    const g = opts.chalkGrain ? chalkDelta(x, y) : 0;
    if (inTorso && ny < 0.60) {
      return [clampByte(235 + g), clampByte(230 + g), clampByte(220 + g), 255];
    }
    if (opts.pantsColorDiff && inLegs && ny >= 0.75) {
      return [clampByte(62 + g), clampByte(112 + g), clampByte(198 + g), 255];
    }
    return [clampByte(190 + g), clampByte(142 + g), clampByte(96 + g), 255];
  });
}

/** 构造多部件压测角色夹具，支持精确切换颈/肩/髋重叠裕量、一体化下身与底图残影缺陷。 */
function buildStressFixture(cfg: {
  neckOverlap: boolean;
  shoulderOverlap: boolean;
  hipOverlap: boolean;
  unifiedLowerBody?: boolean;
  ghostEyeOnHeadBase?: boolean;
}): { canvas: { width: number; height: number }; layers: PoseStressLayerInput[] } {
  const cw = 160;
  const ch = 180;
  const fur: [number, number, number] = [192, 145, 98];
  const shirt: [number, number, number] = [242, 238, 228];
  const strap: [number, number, number] = [245, 222, 42];
  const collar: [number, number, number] = [62, 128, 215];

  const layers: PoseStressLayerInput[] = [];
  let lyid = 1;

  // 下身：一体化 lower_body 或分离左右腿
  if (cfg.unifiedLowerBody) {
    const lbTop = cfg.hipOverlap ? 104 : 118;
    const lbH = 162 - lbTop;
    const lbBuf = makeRgba(60, lbH, (x, y) => {
      if (y < 24) return [fur[0], fur[1], fur[2], 255];
      if (x < 24 || x >= 36) return [fur[0], fur[1], fur[2], 255];
      return [0, 0, 0, 0];
    });
    layers.push({ lyid: lyid++, name: "lower_body", left: 50, top: lbTop, rgba: lbBuf, hidden: false, variantRole: "base" });
  } else {
    const legTop = cfg.hipOverlap ? 102 : 118;
    const legH = 162 - legTop;
    layers.push({
      lyid: lyid++, name: "leg_L", left: 54, top: legTop,
      rgba: makeSolidRectLayer(22, legH, fur), hidden: false, variantRole: "base",
    });
    layers.push({
      lyid: lyid++, name: "leg_R", left: 84, top: legTop,
      rgba: makeSolidRectLayer(22, legH, fur), hidden: false, variantRole: "base",
    });
  }

  // 左右 A-Pose 45° 手臂（高举 +105° 压测，验证肩袖重叠与零重叠撕裂）
  const armOv = cfg.shoulderOverlap ? 14 : 0;
  const makeAPoseArm = (side: "L" | "R"): { left: number; top: number; rgba: RgbaBuffer } => {
    const w = 32 + armOv;
    const h = 42;
    const left = side === "L" ? 18 : 110 - armOv;
    const top = 70;
    const ax = side === "L" ? 48 + armOv : 112 - armOv;
    const ay = 76;
    const bx = side === "L" ? 22 : 138;
    const by = 104;
    const vx = bx - ax;
    const vy = by - ay;
    const lenSq = vx * vx + vy * vy;
    const rgba = makeRgba(w, h, (x, y) => {
      const cx = left + x;
      const cy = top + y;
      const t = Math.max(0, Math.min(1, ((cx - ax) * vx + (cy - ay) * vy) / lenSq));
      const d = Math.hypot(cx - (ax + t * vx), cy - (ay + t * vy));
      const withinSeam = side === "L" ? cx <= 50 + armOv : cx >= 110 - armOv;
      return d <= 7 && withinSeam ? [fur[0], fur[1], fur[2], 255] : [0, 0, 0, 0];
    });
    return { left, top, rgba };
  };
  const armL = makeAPoseArm("L");
  const armR = makeAPoseArm("R");
  layers.push({ lyid: lyid++, name: "arm_L", left: armL.left, top: armL.top, rgba: armL.rgba, hidden: false, variantRole: "base" });
  layers.push({ lyid: lyid++, name: "arm_R", left: armR.left, top: armR.top, rgba: armR.rgba, hidden: false, variantRole: "base" });

  // 躯干上衣 + 颈部补底（是否向头部延伸决定颈部重叠）
  const torsoTop = cfg.neckOverlap ? 52 : 68;
  const torsoH = 118 - torsoTop;
  const torsoBuf = makeSolidRectLayer(60, torsoH, shirt, (x, y) => {
    if (y < 14 && x >= 14 && x < 46) return [collar[0], collar[1], collar[2], 255];
    if ((x >= 6 && x < 14) || (x >= 46 && x < 54)) return [strap[0], strap[1], strap[2], 255];
    return null;
  });
  layers.push({ lyid: lyid++, name: "torso_shirt", left: 50, top: torsoTop, rgba: torsoBuf, hidden: false, variantRole: "base" });

  // 头部基础层（可选注入未擦干净的深色底眼以验证残影检出）
  const headBaseBuf = makeSolidRectLayer(64, 48, fur, (x, y) => {
    if (cfg.ghostEyeOnHeadBase && x >= 16 && x < 28 && y >= 16 && y < 28) {
      return [25, 20, 18, 255];
    }
    return null;
  });
  layers.push({ lyid: lyid++, name: "head_base", left: 48, top: 20, rgba: headBaseBuf, hidden: false, variantRole: "base" });

  // 基础睁眼与基础微笑嘴
  layers.push({
    lyid: lyid++, name: "eye_open", left: 64, top: 36,
    rgba: makeSolidRectLayer(12, 12, [30, 22, 18]), hidden: false, variantRole: "base",
  });
  layers.push({
    lyid: lyid++, name: "mouth_open", left: 72, top: 52,
    rgba: makeSolidRectLayer(16, 8, [185, 70, 72]), hidden: false, variantRole: "base",
  });

  // 隐藏表情变体与灵感灯泡道具（面板 4 切换测试）
  layers.push({
    lyid: lyid++, name: "eye_closed", left: 64, top: 41,
    rgba: makeSolidRectLayer(12, 3, [45, 30, 24]), hidden: true, variantRole: "variant",
  });
  layers.push({
    lyid: lyid++, name: "mouth_curious", left: 75, top: 53,
    rgba: makeSolidRectLayer(10, 6, [150, 60, 62]), hidden: true, variantRole: "variant",
  });
  layers.push({
    lyid: lyid++, name: "prop_lightbulb", left: 118, top: 14,
    rgba: makeSolidRectLayer(18, 22, [252, 232, 85]), hidden: true, variantRole: "prop",
  });

  return { canvas: { width: cw, height: ch }, layers };
}

describe("detectBackdropKind & extractChromaKey", () => {
  test("精准抠除 #00FF00 绿幕与暖棕抗锯齿边，零绿边光晕且 100% 保护内部黄背带/蓝领口/红领巾/内部绿点", () => {
    const w = 128;
    const h = 128;
    const green: [number, number, number] = [0, 255, 0];
    const brownEdge: [number, number, number] = [90, 58, 42];
    const yellowStrap: [number, number, number] = [245, 225, 40];
    const blueCollar: [number, number, number] = [60, 130, 220];
    const redScarf: [number, number, number] = [215, 50, 55];
    const whiteShirt: [number, number, number] = [245, 242, 235];
    const brownFur: [number, number, number] = [185, 135, 85];
    const innerGreenGem: [number, number, number] = [25, 220, 45];

    const blendOverGreen = (fg: [number, number, number], alpha: number): [number, number, number, number] => [
      clampByte(fg[0] * alpha + green[0] * (1 - alpha)),
      clampByte(fg[1] * alpha + green[1] * (1 - alpha)),
      clampByte(fg[2] * alpha + green[2] * (1 - alpha)),
      255,
    ];

    // 中心 [24..103, 24..103] 角色主体 + 3px 抗锯齿暖棕描边过渡带
    const src = makeRgba(w, h, (x, y) => {
      const dx = Math.max(24 - x, 0, x - 103);
      const dy = Math.max(24 - y, 0, y - 103);
      const outDist = Math.max(dx, dy);
      if (outDist >= 4) return [0, 255, 0, 255];
      if (outDist === 3) return blendOverGreen(brownEdge, 0.22);
      if (outDist === 2) return blendOverGreen(brownEdge, 0.55);
      if (outDist === 1) return blendOverGreen(brownEdge, 0.85);

      const inDist = Math.min(x - 24, 103 - x, y - 24, 103 - y);
      if (inDist <= 2) return [brownEdge[0], brownEdge[1], brownEdge[2], 255];
      if (x >= 32 && x <= 44 && y >= 32 && y <= 95) return [...yellowStrap, 255];
      if (x >= 48 && x <= 78 && y >= 32 && y <= 46) return [...blueCollar, 255];
      if (x >= 48 && x <= 78 && y >= 47 && y <= 60) return [...redScarf, 255];
      if (x >= 48 && x <= 78 && y >= 61 && y <= 82) return [...whiteShirt, 255];
      if (x >= 84 && x <= 94 && y >= 42 && y <= 52) return [...innerGreenGem, 255];
      return [...brownFur, 255];
    });

    const det = detectBackdropKind(src);
    expect(det.kind).toBe("chroma_green");
    expect(det.keyRgb).toEqual([0, 255, 0]);
    expect(det.borderUniformity).toBeGreaterThan(0.95);
    expect(det.borderOpaquePct).toBeGreaterThan(95);

    const res = extractChromaKey(src);
    expect(res.rgba.width).toBe(w);
    expect(res.rgba.height).toBe(h);
    expect(res.keyedPixels).toBeGreaterThan(8000);
    expect(res.despilledPixels).toBeGreaterThan(0);
    expect(res.remainingHaloPixels).toBe(0);

    // 校验外部背景纯净透明，紧邻轮廓的透明像素已完成暖棕 Color Bleed（而非绿底残留）
    expect(getPx(res.rgba, 2, 2)[3]).toBe(0);
    const nearEdge = getPx(res.rgba, 18, 64);
    expect(nearEdge[3]).toBe(0);
    expect(nearEdge[1] - Math.max(nearEdge[0], nearEdge[2])).toBeLessThanOrEqual(0);

    // 校验所有内部关键服饰色彩与封闭内部绿宝石 100% 原始像素零损伤
    expect(getPx(res.rgba, 38, 64)).toEqual([...yellowStrap, 255]);
    expect(getPx(res.rgba, 62, 39)).toEqual([...blueCollar, 255]);
    expect(getPx(res.rgba, 62, 54)).toEqual([...redScarf, 255]);
    expect(getPx(res.rgba, 62, 72)).toEqual([...whiteShirt, 255]);
    expect(getPx(res.rgba, 88, 72)).toEqual([...brownFur, 255]);
    expect(getPx(res.rgba, 89, 47)).toEqual([...innerGreenGem, 255]);

    // 校验轮廓过渡带零放射性绿边（排除被保护的内部绿宝石）
    let edgeGreenHalo = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (x >= 84 && x <= 94 && y >= 42 && y <= 52) continue;
        const [r, g, b, a] = getPx(res.rgba, x, y);
        if (a > 0 && g - Math.max(r, b) > 12) edgeGreenHalo++;
      }
    }
    expect(edgeGreenHalo).toBe(0);
  });

  test("支持蓝幕抠图、贴边自动补透明留白、透明直通，且复杂背景必须显式报错拒绝盲抠", () => {
    // 1. 蓝幕 + 贴近画布边缘触发自动 64px 扩边
    const tightBlue = makeRgba(80, 80, (x, y) =>
      x >= 2 && x <= 77 && y >= 2 && y <= 77 ? [210, 150, 100, 255] : [0, 0, 255, 255],
    );
    expect(detectBackdropKind(tightBlue).kind).toBe("chroma_blue");
    const blueRes = extractChromaKey(tightBlue);
    expect(blueRes.remainingHaloPixels).toBe(0);
    expect(blueRes.rgba.width).toBe(80 + 128);
    expect(blueRes.rgba.height).toBe(80 + 128);

    // 2. 纯色纸底与透明背景识别
    const paper = makeRgba(64, 64, (x, y) =>
      x >= 18 && x <= 46 && y >= 18 && y <= 46 ? [180, 90, 70, 255] : [245, 240, 232, 255],
    );
    expect(detectBackdropKind(paper).kind).toBe("solid_paper");
    const trans = makeRgba(64, 64, (x, y) =>
      x >= 18 && x <= 46 && y >= 18 && y <= 46 ? [180, 90, 70, 255] : [0, 0, 0, 0],
    );
    expect(detectBackdropKind(trans).kind).toBe("transparent");
    expect(extractChromaKey(trans).keyedPixels).toBe(0);

    // 3. 复杂多色边界必须被识别为 complex 且 extractChromaKey 显式抛错
    const complex = makeRgba(64, 64, (x, y) => {
      const band = Math.floor((x + y) / 8) % 3;
      if (band === 0) return [240, 40, 40, 255];
      if (band === 1) return [30, 180, 230, 255];
      return [240, 220, 40, 255];
    });
    expect(detectBackdropKind(complex).kind).toBe("complex");
    expect(() => extractChromaKey(complex)).toThrow("复杂非均匀背景");
  });
});

describe("featherSeamEdge, measureTextureGrain & matchGrainAndTone", () => {
  test("featherSeamEdge 平滑余弦羽化内嵌边、中和硬切暗边并支持 radial_inner 周向柔化", () => {
    // 顶部 y=20..22 为人工硬切黑边，y=23..75 为暖棕填充
    const part = makeRgba(80, 80, (x, y) => {
      if (x < 16 || x > 63 || y < 20 || y > 70) return [0, 0, 0, 0];
      if (y <= 22) return [38, 24, 18, 255];
      return [190, 140, 95, 255];
    });

    const feathered = featherSeamEdge(part, {
      edge: "top",
      featherPx: 16,
      stripDarkOutlinePx: 4,
      bleedDepth: 12,
    });

    // 验证 Alpha 沿 top -> interior 严格单调递增（0 -> 255）
    const a0 = getPx(feathered, 40, 20)[3];
    const a4 = getPx(feathered, 40, 24)[3];
    const a8 = getPx(feathered, 40, 28)[3];
    const a12 = getPx(feathered, 40, 32)[3];
    const a16 = getPx(feathered, 40, 36)[3];
    expect(a0).toBe(0);
    expect(a4).toBeGreaterThan(a0);
    expect(a8).toBeGreaterThan(a4);
    expect(a12).toBeGreaterThan(a8);
    expect(a16).toBe(255);

    // 验证原硬切黑边 (y=21, 22) 已被中和为暖棕填充色而非暗黑边
    const strippedPx = getPx(feathered, 40, 22);
    expect(strippedPx[0]).toBeGreaterThan(150);
    expect(strippedPx[1]).toBeGreaterThan(105);

    // 验证 radial_inner 对外围四周同步羽化且中心保持完全不透明
    const radial = featherSeamEdge(part, { edge: "radial_inner", featherPx: 10 });
    expect(getPx(radial, 40, 45)[3]).toBe(255);
    expect(getPx(radial, 16, 45)[3]).toBeLessThan(30);
    expect(getPx(radial, 63, 45)[3]).toBeLessThan(30);
    expect(getPx(radial, 40, 70)[3]).toBeLessThan(30);
  });

  test("measureTextureGrain 与 matchGrainAndTone 恢复光滑补丁的蜡笔颗粒与色温且掩码外零漂移", () => {
    const w = 96;
    const h = 96;

    // 1. 构造带暖棕蜡笔纹理与外围深色轮廓的参考图
    const refImg = makeRgba(w, h, (x, y) => {
      if (x < 4 || x >= w - 4 || y < 4 || y >= h - 4) return [40, 26, 20, 255];
      const g = chalkDelta(x, y);
      return [clampByte(192 + g), clampByte(142 + g), clampByte(96 + g), 255];
    });
    const refProfile = measureTextureGrain(refImg);
    expect(refProfile.textureKind).toBe("chalk_crayon");
    expect(refProfile.grainStd).toBeGreaterThan(7);

    // 2. 构造含冷调光滑 AI 补丁 [24..71, 24..71] 的目标图
    const target = makeRgba(w, h, (x, y) => {
      if (x >= 24 && x <= 71 && y >= 24 && y <= 71) return [148, 152, 146, 255];
      return getPx(refImg, x, y);
    });
    const mask = new Uint8Array(w * h);
    const innerMask = new Uint8Array(w * h);
    for (let y = 24; y <= 71; y++) {
      for (let x = 24; x <= 71; x++) {
        mask[y * w + x] = 255;
        if (x >= 29 && x <= 66 && y >= 29 && y <= 66) innerMask[y * w + x] = 255;
      }
    }

    const beforePatch = measureTextureGrain(target, innerMask);
    expect(beforePatch.textureKind).toBe("smooth");
    expect(beforePatch.grainStd).toBeLessThan(0.5);

    const polished = matchGrainAndTone(target, mask, refProfile, {
      seed: 2026,
      toneStrength: 0.95,
      grainStrength: 1.0,
    });
    const polishedRepeat = matchGrainAndTone(target, mask, refProfile, {
      seed: 2026,
      toneStrength: 0.95,
      grainStrength: 1.0,
    });

    // 确定性复现
    expect(Buffer.from(polished.data).equals(Buffer.from(polishedRepeat.data))).toBe(true);

    // 掩码外像素 100% 字节级冻结零漂移
    let outsideDrift = 0;
    for (let i = 0; i < w * h; i++) {
      if (mask[i]! > 0) continue;
      const o = i * 4;
      const same =
        polished.data[o] === target.data[o] &&
        polished.data[o + 1] === target.data[o + 1] &&
        polished.data[o + 2] === target.data[o + 2] &&
        polished.data[o + 3] === target.data[o + 3];
      if (!same) outsideDrift++;
    }
    expect(outsideDrift).toBe(0);

    // 掩码内部色调对齐参考暖棕，且高频颗粒方差恢复为蜡笔级别
    const afterPatch = measureTextureGrain(polished, innerMask);
    expect(Math.abs(afterPatch.meanRgb[0] - refProfile.meanRgb[0])).toBeLessThan(12);
    expect(Math.abs(afterPatch.meanRgb[2] - refProfile.meanRgb[2])).toBeLessThan(12);
    expect(afterPatch.grainStd).toBeGreaterThan(refProfile.grainStd * 0.65);
    expect(afterPatch.grainStd).toBeLessThan(refProfile.grainStd * 1.4);
    expect(afterPatch.textureKind).toBe("chalk_crayon");
  });
});

describe("runArtworkPreflight", () => {
  test("绿幕 A-Pose 蜡笔毛绒连体立绘正确判定 needs_prep 并输出去底、颗粒与一体化分支网格建议", () => {
    const greenAPose = buildSyntheticAPose({
      size: 768,
      marginRatio: 0.14,
      backdrop: "chroma_green",
      chalkGrain: true,
      pantsColorDiff: false,
    });
    const report = runArtworkPreflight(greenAPose, { targetEngine: "spine" });

    expect(report.backdrop.kind).toBe("chroma_green");
    expect(report.readiness).toBe("needs_prep");
    expect(report.score).toBeGreaterThanOrEqual(55);
    expect(report.margins.minPct).toBeGreaterThanOrEqual(10);
    expect(report.symmetryScore).toBeGreaterThan(0.8);
    expect(report.limbSeparationScore).toBeGreaterThan(0.6);
    expect(report.grainProfile.textureKind).toBe("chalk_crayon");
    expect(report.recommendations.some((r) => r.includes("extractChromaKey"))).toBe(true);
    expect(report.recommendations.some((r) => r.includes("matchGrainAndTone"))).toBe(true);
    expect(report.recommendations.some((r) => r.includes("lower_body"))).toBe(true);
  });

  test("贴边低分辨率且肢体粘连的复杂背景输入被准确标记为 high_risk", () => {
    const risky = buildSyntheticAPose({
      size: 320,
      marginRatio: 0.02,
      backdrop: "complex",
      gluedLimbs: true,
      chalkGrain: false,
    });
    const report = runArtworkPreflight(risky, { targetEngine: "live2d" });

    expect(report.readiness).toBe("high_risk");
    expect(report.score).toBeLessThan(55);
    const byId = new Map(report.checks.map((c) => [c.id, c.status]));
    expect(byId.get("backdrop")).toBe("fail");
    expect(byId.get("resolution")).toBe("fail");
    expect(byId.get("margins")).toBe("fail");
    expect(byId.get("limb_separation")).toBe("fail");
  });
});

describe("renderPoseStressRsi", () => {
  test("输出可解码的 4 面板 pose-stress.png，准确放行重叠规范分层并拦截零重叠撕裂与底图残影", async () => {
    const dir = await mkdtemp(join(tmpdir(), "l2a-pose-stress-"));
    try {
      // 1. 关节重叠完备且 head_base 干净的分层：压测全部通过
      const goodRig = buildStressFixture({ neckOverlap: true, shoulderOverlap: true, hipOverlap: true });
      const passDir = join(dir, "pass");
      const okReport = await renderPoseStressRsi({
        canvas: goodRig.canvas,
        layers: goodRig.layers,
        outputDir: passDir,
      });
      expect(okReport.passed).toBe(true);
      expect(okReport.issues).toEqual([]);
      expect(okReport.metrics.tearSlitPixels).toBe(0);
      expect(okReport.metrics.headGapPixels).toBe(0);
      expect(okReport.metrics.shoulderGapPixels).toBe(0);
      expect(okReport.metrics.hipGapPixels).toBe(0);
      expect(okReport.metrics.expressionsTested).toBe(3);

      // 校验生成的 4 面板 PNG 落盘完整且可由 canvas 解码
      const pngBytes = await Bun.file(okReport.artifactPath).bytes();
      const decoded = await loadImage(Buffer.from(pngBytes));
      expect(decoded.width).toBeGreaterThanOrEqual(560);
      expect(decoded.height).toBeGreaterThanOrEqual(480);

      // 2. 故意制造颈部、肩部与髋部零重叠：压测必须拦截并报告三处撕裂像素
      const gappedRig = buildStressFixture({ neckOverlap: false, shoulderOverlap: false, hipOverlap: false });
      const gapReport = await renderPoseStressRsi({
        canvas: gappedRig.canvas,
        layers: gappedRig.layers,
        outputDir: join(dir, "gapped"),
        maxSeamSlitPixels: 4,
      });
      expect(gapReport.passed).toBe(false);
      expect(gapReport.metrics.headGapPixels).toBeGreaterThan(4);
      expect(gapReport.metrics.shoulderGapPixels).toBeGreaterThan(4);
      expect(gapReport.metrics.hipGapPixels).toBeGreaterThan(4);
      expect(gapReport.metrics.tearSlitPixels).toBeGreaterThan(12);
      expect(gapReport.issues.length).toBeGreaterThanOrEqual(3);

      // 3. 故意在 head_base 残留未擦除底眼：表情切换面板必须揪出残影
      const ghostRig = buildStressFixture({
        neckOverlap: true,
        shoulderOverlap: true,
        hipOverlap: true,
        ghostEyeOnHeadBase: true,
      });
      const ghostReport = await renderPoseStressRsi({
        canvas: ghostRig.canvas,
        layers: ghostRig.layers,
        outputDir: join(dir, "ghost"),
      });
      expect(ghostReport.passed).toBe(false);
      expect(ghostReport.issues.some((i) => i.includes("重影"))).toBe(true);

      // 4. 一体化 lower_body 分支网格下蹲/步幅剪切压测通过
      const unifiedRig = buildStressFixture({
        neckOverlap: true,
        shoulderOverlap: true,
        hipOverlap: true,
        unifiedLowerBody: true,
      });
      const unifiedReport = await renderPoseStressRsi({
        canvas: unifiedRig.canvas,
        layers: unifiedRig.layers,
        outputDir: join(dir, "unified"),
      });
      expect(unifiedReport.passed).toBe(true);
      expect(unifiedReport.metrics.hipGapPixels).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("差动袖口压测拦截袖口下窄肩圆顶漏洞（shoulderGapPixels > 0），放行全袖口宽圆顶补底", async () => {
    const dir = await mkdtemp(join(tmpdir(), "l2a-cuff-stress-"));
    try {
      const buildCuffFixture = (wideDome: boolean): { canvas: { width: number; height: number }; layers: PoseStressLayerInput[] } => {
        const cw = 200;
        const ch = 200;
        const fur: [number, number, number] = [164, 135, 126];
        const sleeveCol: [number, number, number] = [222, 223, 228];
        const shirtCol: [number, number, number] = [242, 238, 228];

        // 对称构建左右袖口（含真实微弧袖口开口）与左右大臂（窄圆顶 vs 宽至全袖口圆顶）
        const makeArm = (side: "L" | "R"): RgbaBuffer => {
          const sx = side === "L" ? 74 : 126;
          const sy = 80;
          const bx = side === "L" ? 26 : 174;
          const by = 122;
          const vx = bx - sx;
          const vy = by - sy;
          const len = Math.hypot(vx, vy);
          const ux = vx / len;
          const uy = vy / len;
          return makeRgba(cw, ch, (x, y) => {
            const dx = x - sx;
            const dy = y - sy;
            const along = dx * ux + dy * uy;
            const perp = Math.abs(-dx * uy + dy * ux);
            if (along < 0 || along > len) return [0, 0, 0, 0];
            if (wideDome) {
              // 全袖口宽肩圆顶：围绕袖口旋转支点扩展为覆盖袖口全宽的圆形肩头并衔接前臂
              const inDomeCap = Math.hypot(along - 17, perp) <= 16.5;
              const inForearm = along >= 17 && perp <= 8;
              return inDomeCap || inForearm ? [...fur, 255] : [0, 0, 0, 0];
            }
            // 缺陷窄圆顶：仅在袖口偏外沿浅接，差动摆臂时暴露袖口内透明三角空洞
            if (along < 22) return [0, 0, 0, 0];
            return perp <= 7 ? [...fur, 255] : [0, 0, 0, 0];
          });
        };

        const makeSleeve = (side: "L" | "R"): RgbaBuffer => {
          const sx = side === "L" ? 74 : 126;
          const sy = 80;
          const ex = side === "L" ? 54 : 146;
          const ey = 96;
          const vx = ex - sx;
          const vy = ey - sy;
          const len = Math.hypot(vx, vy);
          const ux = vx / len;
          const uy = vy / len;
          return makeRgba(cw, ch, (x, y) => {
            const dx = x - sx;
            const dy = y - sy;
            const along = dx * ux + dy * uy;
            const perp = Math.abs(-dx * uy + dy * ux);
            if (along < -6 || along > len + 2) return [0, 0, 0, 0];
            if (along > len - 4 && perp < 8) return [0, 0, 0, 0];
            return perp <= 15 ? [...sleeveCol, 255] : [0, 0, 0, 0];
          });
        };

        const layers: PoseStressLayerInput[] = [
          { lyid: 1, name: "lower_body", left: 66, top: 118, rgba: makeSolidRectLayer(68, 62, fur), hidden: false, variantRole: "base" },
          { lyid: 2, name: "arm_L", left: 0, top: 0, rgba: makeArm("L"), hidden: false, variantRole: "base" },
          { lyid: 3, name: "arm_R", left: 0, top: 0, rgba: makeArm("R"), hidden: false, variantRole: "base" },
          { lyid: 4, name: "sleeve_L", left: 0, top: 0, rgba: makeSleeve("L"), hidden: false, variantRole: "base" },
          { lyid: 5, name: "sleeve_R", left: 0, top: 0, rgba: makeSleeve("R"), hidden: false, variantRole: "base" },
          { lyid: 6, name: "torso_shirt", left: 66, top: 52, rgba: makeSolidRectLayer(68, 76, shirtCol), hidden: false, variantRole: "base" },
          { lyid: 7, name: "head_base", left: 64, top: 18, rgba: makeSolidRectLayer(72, 52, fur), hidden: false, variantRole: "base" },
        ];
        return { canvas: { width: cw, height: ch }, layers };
      };

      const narrowRig = buildCuffFixture(false);
      const narrowReport = await renderPoseStressRsi({
        canvas: narrowRig.canvas,
        layers: narrowRig.layers,
        outputDir: join(dir, "narrow-cuff"),
        maxSeamSlitPixels: 4,
      });
      expect(narrowReport.passed).toBe(false);
      expect(narrowReport.metrics.shoulderGapPixels).toBeGreaterThan(0);
      expect(narrowReport.metrics.tearSlitPixels).toBeGreaterThan(0);

      const wideRig = buildCuffFixture(true);
      const wideReport = await renderPoseStressRsi({
        canvas: wideRig.canvas,
        layers: wideRig.layers,
        outputDir: join(dir, "wide-cuff"),
        maxSeamSlitPixels: 4,
      });
      expect(wideReport.passed).toBe(true);
      expect(wideReport.metrics.shoulderGapPixels).toBe(0);

      // 5. 开放外轮廓缺角（「缺了一角」）：无封闭透明洞，但在抬臂/差动摆臂时腋下-袖口外轮廓暴露锐利 V 型缺角
      const notchedSleeveL = makeRgba(200, 200, (x, y) => {
        const sx = 74, sy = 80, ex = 50, ey = 100;
        const vx = ex - sx, vy = ey - sy;
        const len = Math.hypot(vx, vy);
        const ux = vx / len, uy = vy / len;
        const dx = x - sx, dy = y - sy;
        const along = dx * ux + dy * uy;
        const signedPerp = -dx * uy + dy * ux;
        if (along < -6 || along > len + 6 || Math.abs(signedPerp) > 16) return [0, 0, 0, 0];
        // 在袖口下缘外侧切出斜角缺口，使静息时被大臂轻遮，抬臂差动时向外敞开成锐利缺角
        if (signedPerp > 2 && along > 6 && signedPerp > 20 - (along - 6) * 0.9) {
          return [0, 0, 0, 0];
        }
        return [222, 223, 228, 255];
      });
      const openNotchLayers = wideRig.layers.map((l) =>
        l.name === "sleeve_L" ? { ...l, rgba: notchedSleeveL } : l,
      );
      const openNotchReport = await renderPoseStressRsi({
        canvas: wideRig.canvas,
        layers: openNotchLayers,
        outputDir: join(dir, "open-notch"),
        maxSeamSlitPixels: 4,
      });
      expect(openNotchReport.passed).toBe(false);
      expect(openNotchReport.metrics.shoulderGapPixels).toBeGreaterThan(0);
      expect(openNotchReport.issues.some((i) => i.includes("开放缺角"))).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("auditStandaloneJointParts & joints-audit.png 接线", () => {
  test("放行带抗锯齿羽化的肌理部件并跳过眼嘴小精灵；精确拦截平涂假补丁、刀切直边与外轮廓缺角", async () => {
    const dir = await mkdtemp(join(tmpdir(), "l2a-part-audit-"));
    try {
      // 1. 干净带蜡笔肌理与羽化轮廓的椭圆手臂 + 微小眼睛精灵（应跳过眼睛并全票通过）
      const cleanArm = makeRgba(120, 120, (x, y) => {
        const d = Math.hypot((x - 60) / 42, (y - 60) / 36);
        if (d > 1.0) return [0, 0, 0, 0];
        const alpha = d > 0.88 ? Math.round(((1.0 - d) / 0.12) * 255) : 255;
        const g = chalkDelta(x, y);
        return [clampByte(192 + g), clampByte(142 + g), clampByte(96 + g), alpha];
      });
      const tinyEye = makeSolidRectLayer(16, 16, [25, 20, 18]);

      const passReport = await auditStandaloneJointParts({
        layers: [
          { lyid: 10, name: "arm_L", left: 0, top: 0, rgba: cleanArm, hidden: false, variantRole: "base" },
          { lyid: 11, name: "eye_open", left: 40, top: 40, rgba: tinyEye, hidden: false, variantRole: "base" },
        ],
        outputDir: join(dir, "clean"),
      });
      expect(passReport.passed).toBe(true);
      expect(passReport.issues).toEqual([]);
      expect(passReport.parts.length).toBe(1);
      expect(passReport.parts[0]!.lyid).toBe(10);
      expect(passReport.parts[0]!.flatPatchRatio).toBeLessThan(0.04);
      expect(passReport.parts[0]!.razorEdgePx).toBe(0);
      expect(passReport.parts[0]!.openNotchDepthPx).toBeLessThan(10);

      const cleanPng = await loadImage(Buffer.from(await Bun.file(passReport.artifactPath).bytes()));
      expect(cleanPng.width).toBeGreaterThanOrEqual(360);
      expect(cleanPng.height).toBeGreaterThanOrEqual(360);

      // 2. 缺陷袖子（顶部 56px 刀切直边 + 内部大块平涂矩形假补丁）+ 缺陷躯干（右侧 22px 深 V 型缺角）
      const hackedSleeve = makeRgba(100, 100, (x, y) => {
        if (x < 12 || x > 87 || y < 12 || y > 87) return [0, 0, 0, 0];
        // 顶部 y=12..87 x=12..87 全为 alpha=255，形成 76px 轴向硬切直边；内部 [24..58, 36..68] 为平涂纯色矩形补丁
        if (x >= 24 && x <= 58 && y >= 36 && y <= 68) return [230, 224, 214, 255];
        const g = chalkDelta(x, y);
        return [clampByte(220 + g), clampByte(214 + g), clampByte(205 + g), 255];
      });
      const notchedTorso = makeRgba(120, 120, (x, y) => {
        const d = Math.hypot((x - 60) / 46, (y - 60) / 46);
        if (d > 1.0) return [0, 0, 0, 0];
        // 右侧外轮廓切入一个 22px 深的锐利三角形缺角
        if (x >= 78 && Math.abs(y - 60) <= (x - 78) * 0.9) return [0, 0, 0, 0];
        const alpha = d > 0.9 ? Math.round(((1.0 - d) / 0.1) * 255) : 255;
        return [240, 234, 224, alpha];
      });

      const failReport = await auditStandaloneJointParts({
        layers: [
          { lyid: 20, name: "sleeve_L", left: 0, top: 0, rgba: hackedSleeve, hidden: false, variantRole: "base" },
          { lyid: 21, name: "torso_shirt", left: 100, top: 0, rgba: notchedTorso, hidden: false, variantRole: "base" },
        ],
        outputDir: join(dir, "fail"),
      });
      expect(failReport.passed).toBe(false);
      expect(failReport.parts.length).toBe(2);
      const sleeveAudit = failReport.parts.find((p) => p.lyid === 20)!;
      const torsoAudit = failReport.parts.find((p) => p.lyid === 21)!;
      expect(sleeveAudit.flatPatchRatio).toBeGreaterThanOrEqual(0.04);
      expect(sleeveAudit.razorEdgePx).toBeGreaterThanOrEqual(32);
      expect(torsoAudit.openNotchDepthPx).toBeGreaterThanOrEqual(10);
      expect(failReport.issues.length).toBeGreaterThanOrEqual(3);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("DecomposeService.verifyRsi 持久化 jointsAuditUrl 且 decompose_verify_rsi 内联返回 joints-audit.png", async () => {
    const dir = await mkdtemp(join(tmpdir(), "l2a-verify-joints-"));
    try {
      const base = makeRgba(100, 100, (x, y) =>
        x >= 16 && x < 84 && y >= 16 && y < 84 ? [220, 212, 200, 255] : [0, 0, 0, 0],
      );
      await mkdir(join(dir, "decompose"), { recursive: true });
      await Bun.write(join(dir, "decompose", "original.png"), encodePngRgba(base));

      const svc = new DecomposeService({
        sessionId: "20261121-100000-ja01",
        sessionDir: dir,
        engine: "spine",
      });
      const initView = await svc.init();
      const rootLyid = initView.layers[0]!.lyid;
      await svc.applyPsdOps([{ op: "rename_node", lyid: rootLyid, name: "sleeve_L" }], "重命名为可动袖层");

      const rsiOut = await svc.verifyRsi();
      expect(rsiOut.rsi.artifacts.jointsAuditUrl).toBe(
        `/api/sessions/${svc.sessionId}/decompose/rsi/${rsiOut.rsi.revId}/joints-audit.png`,
      );
      expect(rsiOut.rsi.jointsAudit?.partCount).toBe(1);
      expect(rsiOut.rsi.jointsAudit?.passed).toBe(false);
      const jointsPath = svc.resolveRsiArtifactPath(rsiOut.rsi.revId, "joints-audit.png");
      expect(await Bun.file(jointsPath).exists()).toBe(true);

      type RegTool = {
        name: string;
        execute: (id: string, params: Record<string, unknown>) => Promise<{
          content: Array<{ type: string; data?: string; text?: string }>;
          details?: Record<string, unknown>;
        }>;
      };
      const tools = new Map<string, RegTool>();
      const ext = createDecomposeExtension({
        sessionId: svc.sessionId,
        service: svc,
        onPublishToEngine: async (_sid, p) => p,
      });
      ext({ registerTool(t: RegTool) { tools.set(t.name, t); } } as never);

      const res = await tools.get("decompose_verify_rsi")!.execute("call-j", {});
      expect(res.content.length).toBe(4);
      expect(res.content[0]!.text).toContain("关节独立完整性审计");
      expect(res.content[0]!.text).toContain("joints-audit.png");
      expect(res.content[3]!.type).toBe("image");
      expect((res.content[3]!.data ?? "").length).toBeGreaterThan(50);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("PNG 局部拆层防误报、单层门禁与多造型基准重置", () => {
  test("2b11 5 层与 2395 3 层局部拆发/蝶翼通过压测，单层底图被拦截，zero motionBudget 跳过", async () => {
    const dir = await mkdtemp(join(tmpdir(), "l2a-wing-hair-"));
    try {
      const cw = 200;
      const ch = 200;
      const body = makeSolidRectLayer(60, 120, [210, 200, 195]);
      // 翼根向躯干内侧合理叠合 12px（左翼 40..82、右翼 118..160），防止 ±12° 扇动压测撕裂缝。
      const wingL = makeSolidRectLayer(42, 60, [100, 170, 235]);
      const wingR = makeSolidRectLayer(42, 60, [100, 170, 235]);
      const flushWingL = makeSolidRectLayer(30, 60, [100, 170, 235]);
      const flushWingR = makeSolidRectLayer(30, 60, [100, 170, 235]);
      const hairBack = makeSolidRectLayer(24, 50, [90, 150, 220]);
      const hairSide = makeSolidRectLayer(22, 48, [90, 150, 220]);

      const philo5 = await renderPoseStressRsi({
        canvas: { width: cw, height: ch },
        layers: [
          { lyid: 3, name: "左翼 WingL", left: 40, top: 50, rgba: wingL, hidden: false },
          { lyid: 5, name: "右翼 WingR", left: 118, top: 50, rgba: wingR, hidden: false },
          { lyid: 7, name: "左后发 HairBack", left: 66, top: 44, rgba: hairBack, hidden: false },
          { lyid: 8, name: "菲洛主体", left: 70, top: 40, rgba: body, hidden: false },
          { lyid: 9, name: "右飘发 HairSide", left: 112, top: 46, rgba: hairSide, hidden: false },
        ],
        outputDir: join(dir, "philo5"),
      });
      expect(philo5.passed).toBe(true);
      expect(philo5.metrics.headGapPixels).toBe(0);
      expect(philo5.metrics.shoulderGapPixels).toBe(0);
      expect(philo5.metrics.wingGapPixels).toBe(0);

      const xiaoyue3 = await renderPoseStressRsi({
        canvas: { width: cw, height: ch },
        layers: [
          { lyid: 3, name: "画左上翼 WingUpperL", left: 40, top: 50, rgba: wingL, hidden: false },
          { lyid: 5, name: "画右上翼 WingUpperR", left: 118, top: 50, rgba: wingR, hidden: false },
          { lyid: 8, name: "小月原位主体·发梢局部形变", left: 70, top: 40, rgba: body, hidden: false },
        ],
        outputDir: join(dir, "xiaoyue3"),
      });
      expect(xiaoyue3.passed).toBe(true);
      expect(xiaoyue3.metrics.tearSlitPixels).toBe(0);
      expect(xiaoyue3.metrics.wingGapPixels).toBe(0);

      // 零重叠齐边切断的翅膀在 ±12° 扇动时必须被检出翼根撕裂缝，防止劣质拆件混过门禁。
      const flushWing = await renderPoseStressRsi({
        canvas: { width: cw, height: ch },
        layers: [
          { lyid: 3, name: "左翼 WingL", left: 40, top: 50, rgba: flushWingL, hidden: false },
          { lyid: 5, name: "右翼 WingR", left: 130, top: 50, rgba: flushWingR, hidden: false },
          { lyid: 8, name: "菲洛主体", left: 70, top: 40, rgba: body, hidden: false },
        ],
        outputDir: join(dir, "flush-wing"),
      });
      expect(flushWing.passed).toBe(false);
      expect(flushWing.metrics.wingGapPixels ?? 0).toBeGreaterThan(8);

      const single = await renderPoseStressRsi({
        canvas: { width: cw, height: ch },
        layers: [{ lyid: 1, name: "小月", left: 70, top: 40, rgba: body, hidden: false }],
        outputDir: join(dir, "single"),
      });
      expect(single.passed).toBe(false);
      expect(single.issues.some((m) => m.includes("单个未拆层底图"))).toBe(true);

      const zeroBudget = await renderPoseStressRsi({
        canvas: { width: cw, height: ch },
        layers: [
          { lyid: 1, name: "torso", left: 70, top: 80, rgba: makeSolidRectLayer(60, 80, [140, 120, 110]), hidden: false },
          { lyid: 2, name: "head_base", left: 76, top: 40, rgba: makeSolidRectLayer(48, 42, [240, 210, 190]), hidden: false },
        ],
        motionBudget: { headTiltDeg: 0, armSwingDeg: 0, legStrideDeg: 0 },
        outputDir: join(dir, "zero-budget"),
      });
      expect(zeroBudget.passed).toBe(true);
      expect(zeroBudget.metrics.tearSlitPixels).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("多造型 PSD 隐藏非目标造型后通过 resetBaseline 重置 RSI 基准", async () => {
    const dir = await mkdtemp(join(tmpdir(), "l2a-reset-base-"));
    try {
      const psdBytes = writePsdBuffer({
        width: 64,
        height: 64,
        children: [
          { name: "OutfitA", left: 8, top: 8, right: 32, bottom: 56, imageData: { width: 24, height: 48, data: new Uint8ClampedArray(makeSolidRectLayer(24, 48, [40, 120, 220]).data) } },
          { name: "OutfitB", left: 32, top: 8, right: 56, bottom: 56, imageData: { width: 24, height: 48, data: new Uint8ClampedArray(makeSolidRectLayer(24, 48, [220, 60, 60]).data) } },
        ],
      });
      await Bun.write(join(dir, "input.psd"), new Uint8Array(psdBytes));
      const svc = new DecomposeService({ sessionId: "s-base", sessionDir: dir, engine: "live2d" });
      await svc.init();
      const initState = await svc.inspect();
      const outfitB = initState.layers.find((l) => l.name === "OutfitB")!;
      await svc.psdDoc.applyOps([{ op: "delete_nodes", lyids: [outfitB.lyid] }], "仅保留造型A");
      const failedOld = await svc.verifyRsi();
      expect(failedOld.rsi.passed).toBe(false);
      const resetOk = await svc.verifyRsi({ resetBaseline: true });
      expect(resetOk.rsi.passed).toBe(true);
      expect(resetOk.rsi.baselineRevId).toBe(resetOk.rsi.revId);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
