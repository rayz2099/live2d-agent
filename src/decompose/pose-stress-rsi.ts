import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createCanvas, type Canvas } from "@napi-rs/canvas";
import { scanContourVNotches, traceLargestOuterContour, type ContourNotchHit } from "./part-audit";
import { assertValidRgba, writeFileAtomic } from "./rgba-utils";
import type { DecomposeMotionBudget, RgbaBuffer, RsiLayerInput } from "./types";

export interface PoseStressLayerInput extends RsiLayerInput {
  tags?: string[];
}

export interface PoseStressRsiOptions {
  canvas: { width: number; height: number };
  layers: PoseStressLayerInput[];
  outputDir: string;
  maxSeamSlitPixels?: number;
  motionBudget?: DecomposeMotionBudget;
}

export interface PoseStressMetrics {
  tearSlitPixels: number;
  headGapPixels: number;
  shoulderGapPixels: number;
  hipGapPixels: number;
  wingGapPixels?: number;
  expressionsTested: number;
}

export interface PoseStressRsiReport {
  passed: boolean;
  issues: string[];
  metrics: PoseStressMetrics;
  artifactPath: string;
}

import {
  classifyPoseStressLayers,
  pickExpressionVariants,
  type LayerBox,
} from "./pose-stress-classify";
import {
  DEFAULT_MAX_SEAM_SLIT_PX,
  renderFourPanelGrid,
  rgbaToOffscreenCanvas,
  rgbLuma,
  type StressPanelData,
} from "./pose-stress-render";

/** 计算单层有效像素在主画布坐标系下的紧包围盒，用于自动推导颈/肩/髋旋转支点。 */
function computeLayerBox(layer: PoseStressLayerInput): LayerBox {
  const { width: w, height: h, data } = layer.rgba;
  let minX = w, minY = h, maxX = -1, maxY = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (data[(y * w + x) * 4 + 3]! < 16) continue;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
    }
  }
  if (maxX < minX || maxY < minY) return { x0: 0, y0: 0, x1: 0, y1: 0, cx: 0, cy: 0, empty: true };
  const ox = Math.round(layer.left), oy = Math.round(layer.top);
  const x0 = ox + minX, y0 = oy + minY, x1 = ox + maxX, y1 = oy + maxY;
  return { x0, y0, x1, y1, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, empty: false };
}

function unionBoxes(indices: number[], boxes: LayerBox[]): LayerBox | null {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, ok = false;
  for (const idx of indices) {
    const b = boxes[idx]!;
    if (b.empty) continue;
    ok = true;
    if (b.x0 < x0) x0 = b.x0; if (b.y0 < y0) y0 = b.y0;
    if (b.x1 > x1) x1 = b.x1; if (b.y1 > y1) y1 = b.y1;
  }
  return ok ? { x0, y0, x1, y1, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, empty: false } : null;
}

/** 按指定图层子集与仿射变换表合成主画布快照，统一服务压测渲染与运动/锚点掩码提取。 */
function renderLayerSubset(
  cw: number,
  ch: number,
  layers: PoseStressLayerInput[],
  canvases: Canvas[],
  activeSet: Set<number>,
  transforms: Map<number, LayerTransform>,
): RgbaBuffer {
  const c = createCanvas(cw, ch);
  const ctx = c.getContext("2d");
  for (let i = 0; i < layers.length; i++) {
    if (!activeSet.has(i)) continue;
    const layer = layers[i]!;
    const tf = transforms.get(i);
    ctx.save();
    if (tf) {
      if (tf.parent && tf.parent.rotateDeg) {
        ctx.translate(tf.parent.px, tf.parent.py);
        ctx.rotate((tf.parent.rotateDeg * Math.PI) / 180);
        ctx.translate(-tf.parent.px, -tf.parent.py);
      }
      ctx.translate(tf.px, tf.py);
      if (tf.rotateDeg) ctx.rotate((tf.rotateDeg * Math.PI) / 180);
      if (tf.skewX || tf.scaleX !== undefined || tf.scaleY !== undefined) {
        ctx.transform(tf.scaleX ?? 1, 0, tf.skewX ?? 0, tf.scaleY ?? 1, 0, 0);
      }
      ctx.translate(-tf.px, -tf.py);
    }
    ctx.drawImage(canvases[i]!, Math.round(layer.left), Math.round(layer.top));
    ctx.restore();
  }
  const img = ctx.getImageData(0, 0, cw, ch);
  return { width: cw, height: ch, data: img.data };
}

/** 层级仿射变换参数：支持父级骨骼旋转以模拟肩袖带动大臂的差动形变。 */
interface LayerTransform {
  px: number;
  py: number;
  rotateDeg?: number;
  scaleX?: number;
  scaleY?: number;
  skewX?: number;
  parent?: { px: number; py: number; rotateDeg: number };
}

/**
 * 关节撕裂透明缝与隐藏硬切暗边检测：
 * 沿关节真实垂直/水平分离轴（head/hip 为垂直轴、shoulder 为水平轴）限定在静息接触带投影内检测，
 * 精准捕捉旋转拉裂出的夹心透明缝与暴露暗边，避免把正常抬臂腋下或下巴外侧空气误判为撕裂。
 */
function detectJointTearSlits(
  restMoving: RgbaBuffer,
  restAnchor: RgbaBuffer,
  moved: RgbaBuffer,
  anchor: RgbaBuffer,
  panel: RgbaBuffer,
  restFull: RgbaBuffer,
  axis: "vertical" | "horizontal",
  slitMask: Uint8Array,
  clipRoi?: { x0: number; y0: number; x1: number; y1: number },
): { gapPixels: number; darkSeamPixels: number } {
  const { width: w, height: h } = panel;
  const rm = restMoving.data, ra = restAnchor.data;
  const mv = moved.data, an = anchor.data, pn = panel.data, rf = restFull.data;

  const cy0 = clipRoi ? Math.max(0, clipRoi.y0) : 0;
  const cy1 = clipRoi ? Math.min(h - 1, clipRoi.y1) : h - 1;
  const cx0 = clipRoi ? Math.max(0, clipRoi.x0) : 0;
  const cx1 = clipRoi ? Math.min(w - 1, clipRoi.x1) : w - 1;

  let sx0 = w, sy0 = h, sx1 = -1, sy1 = -1;
  const findContact = (reach: number): void => {
    for (let y = cy0; y <= cy1; y++) {
      for (let x = cx0; x <= cx1; x++) {
        if (rm[(y * w + x) * 4 + 3]! < 64) continue;
        let hit = false;
        const y0 = Math.max(0, y - reach), y1 = Math.min(h - 1, y + reach);
        const x0 = Math.max(0, x - reach), x1 = Math.min(w - 1, x + reach);
        for (let ny = y0; ny <= y1 && !hit; ny++) {
          for (let nx = x0; nx <= x1; nx++) {
            if (ra[(ny * w + nx) * 4 + 3]! >= 64) { hit = true; break; }
          }
        }
        if (!hit) continue;
        if (x < sx0) sx0 = x; if (x > sx1) sx1 = x;
        if (y < sy0) sy0 = y; if (y > sy1) sy1 = y;
      }
    }
  };
  findContact(2);
  if (sx1 < sx0) findContact(8);
  if (sx1 < sx0) return { gapPixels: 0, darkSeamPixels: 0 };

  const roiPad = Math.max(10, Math.min(32, Math.round(Math.max(sx1 - sx0 + 1, sy1 - sy0 + 1) * 0.45)));
  const rx0 = Math.max(cx0, axis === "vertical" ? sx0 : sx0 - roiPad);
  const rx1 = Math.min(cx1, axis === "vertical" ? sx1 : sx1 + roiPad);
  const ry0 = Math.max(cy0, axis === "horizontal" ? sy0 : sy0 - roiPad);
  const ry1 = Math.min(cy1, axis === "horizontal" ? sy1 : sy1 + roiPad);
  const rayLen = Math.max(10, Math.min(32, roiPad));
  const dx = axis === "horizontal" ? 1 : 0;
  const dy = axis === "vertical" ? 1 : 0;

  // 首撞可见性射线：遇到首个不透明像素即终止并记录距离，防止穿透实心部件误判或把远端正常腋下空气当成夹心缝
  const firstHit = (x: number, y: number, stepX: number, stepY: number): { who: "mv" | "an" | "none"; dist: number } => {
    for (let k = 1; k <= rayLen; k++) {
      const nx = x + stepX * k, ny = y + stepY * k;
      if (nx < 0 || nx >= w || ny < 0 || ny >= h) return { who: "none", dist: k };
      const no = (ny * w + nx) * 4;
      if (pn[no + 3]! < 64) continue;
      const isMv = mv[no + 3]! >= 64;
      const isAn = an[no + 3]! >= 64;
      if (isMv && !isAn) return { who: "mv", dist: k };
      if (isAn && !isMv) return { who: "an", dist: k };
      return { who: "none", dist: k };
    }
    return { who: "none", dist: rayLen + 1 };
  };

  let gapPixels = 0, darkSeamPixels = 0;
  for (let y = ry0; y <= ry1; y++) {
    for (let x = rx0; x <= rx1; x++) {
      const idx = y * w + x, o = idx * 4, pAlpha = pn[o + 3]!;
      if (pAlpha < 32) {
        const inCore = x >= sx0 && x <= sx1 && y >= sy0 && y <= sy1;
        if (rf[o + 3]! < 128 && !inCore) continue;
        const pos = firstHit(x, y, dx, dy);
        const neg = firstHit(x, y, -dx, -dy);
        const isOpposite = (pos.who === "mv" && neg.who === "an") || (pos.who === "an" && neg.who === "mv");
        if (isOpposite) {
          // 接触带之外跳过宽于 10px 的大跨度开放腋窝空间；
          // 若当前像素上方紧邻已与躯干重叠相连的倾斜袖底/臂体且下方直通外部空间，则为正常抬袖后的腋下留空而非撕裂缝
          const gapSpan = pos.dist + neg.dist - 1;
          let underAttachedSleeve = false;
          if (axis === "horizontal") {
            let hitMvAbove = false;
            for (let ky = 1; ky <= 8 && y - ky >= 0; ky++) {
              const uo = ((y - ky) * w + x) * 4;
              if (pn[uo + 3]! >= 64) { hitMvAbove = mv[uo + 3]! >= 64; break; }
            }
            let openBelow = true;
            for (let ky = 1; ky <= rayLen && y + ky < h; ky++) {
              if (pn[((y + ky) * w + x) * 4 + 3]! >= 64) { openBelow = false; break; }
            }
            if (hitMvAbove && openBelow) {
              // 确认该处上方运动部件与锚点仍存在实心重叠（确为已连接手臂下的腋窝，而非悬空断臂）
              for (let ay = Math.max(0, y - 20); ay < y && !underAttachedSleeve; ay++) {
                for (let ax = Math.max(0, x - rayLen); ax <= Math.min(w - 1, x + rayLen); ax++) {
                  const ao = (ay * w + ax) * 4;
                  if (mv[ao + 3]! >= 64 && an[ao + 3]! >= 64) { underAttachedSleeve = true; break; }
                }
              }
            }
          }
          if ((inCore || gapSpan <= 10) && !underAttachedSleeve) {
            slitMask[idx] = 1;
            gapPixels++;
          }
        }
        continue;
      }
      // 检出运动部件旋转后在实心重叠区新暴露出的硬切暗边
      if (pAlpha >= 200 && mv[o + 3]! >= 128 && an[o + 3]! >= 128 && rf[o + 3]! >= 200) {
        const curLuma = rgbLuma(pn[o]!, pn[o + 1]!, pn[o + 2]!);
        const restLuma = rgbLuma(rf[o]!, rf[o + 1]!, rf[o + 2]!);
        if (curLuma < 65 && restLuma > 125) {
          const edge =
            (x > 0 && mv[(idx - 1) * 4 + 3]! < 64) || (x + 1 < w && mv[(idx + 1) * 4 + 3]! < 64) ||
            (y > 0 && mv[(idx - w) * 4 + 3]! < 64) || (y + 1 < h && mv[(idx + w) * 4 + 3]! < 64);
          if (edge) darkSeamPixels++;
        }
      }
    }
  }
  return { gapPixels, darkSeamPixels };
}

/**
 * 检测差动挥臂压测下肩袖口与大臂/躯干之间暴露的内部透明空洞（棋盘格漏洞）：
 * 1) 在肩袖包围盒走廊内从边界做 4 连通空气泛洪，捕获被 {sleeve, arm, torso} 围闭的封闭透明空腔；
 * 2) 扫描 4 方向射线，捕获开口处至少 2 条轴线或正交轴线在静息实心区内被撕开的袖口 V 型缺口，
 *    避免把正常腋下外侧开放空间或单角台阶误判为接缝撕裂。
 */
function detectShoulderCuffGaps(
  sleeveBuf: RgbaBuffer,
  armBuf: RgbaBuffer,
  torsoBuf: RgbaBuffer,
  panelBuf: RgbaBuffer,
  restFull: RgbaBuffer,
  slitMask: Uint8Array,
): number {
  const { width: w, height: h } = panelBuf;
  const sv = sleeveBuf.data, am = armBuf.data, ts = torsoBuf.data;
  const pn = panelBuf.data, rf = restFull.data;

  let sx0 = w, sy0 = h, sx1 = -1, sy1 = -1;
  let hasArm = false;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      if (sv[o + 3]! >= 64) {
        if (x < sx0) sx0 = x; if (x > sx1) sx1 = x;
        if (y < sy0) sy0 = y; if (y > sy1) sy1 = y;
      }
      if (!hasArm && am[o + 3]! >= 64) hasArm = true;
    }
  }
  if (sx1 < sx0 || !hasArm) return 0;

  const pad = Math.max(14, Math.min(36, Math.round(Math.max(sx1 - sx0 + 1, sy1 - sy0 + 1) * 0.35)));
  const rx0 = Math.max(0, sx0 - pad), ry0 = Math.max(0, sy0 - pad);
  const rx1 = Math.min(w - 1, sx1 + pad), ry1 = Math.min(h - 1, sy1 + pad);
  const rw = rx1 - rx0 + 1, rh = ry1 - ry0 + 1;
  const cuffReach = Math.max(12, Math.min(28, pad));

  // 4 连通外部空气泛洪：不可达的透明像素即位于袖口/大臂/躯干闭合走廊内部的穿帮空洞
  const escaped = new Uint8Array(rw * rh);
  const qx = new Int32Array(rw * rh);
  const qy = new Int32Array(rw * rh);
  let head = 0, tail = 0;
  const trySeed = (x: number, y: number): void => {
    const li = (y - ry0) * rw + (x - rx0);
    if (escaped[li]) return;
    const o = (y * w + x) * 4;
    if (pn[o + 3]! >= 32 || sv[o + 3]! >= 64 || am[o + 3]! >= 64 || ts[o + 3]! >= 64) return;
    escaped[li] = 1;
    qx[tail] = x; qy[tail] = y; tail++;
  };
  for (let x = rx0; x <= rx1; x++) { trySeed(x, ry0); trySeed(x, ry1); }
  for (let y = ry0; y <= ry1; y++) { trySeed(rx0, y); trySeed(rx1, y); }
  while (head < tail) {
    const cx = qx[head]!, cy = qy[head]!; head++;
    if (cx > rx0) trySeed(cx - 1, cy);
    if (cx < rx1) trySeed(cx + 1, cy);
    if (cy > ry0) trySeed(cx, cy - 1);
    if (cy < ry1) trySeed(cx, cy + 1);
  }

  type HitPart = "sleeve" | "arm" | "torso" | "none";
  const castPart = (x: number, y: number, dx: number, dy: number): HitPart => {
    for (let k = 1; k <= cuffReach; k++) {
      const nx = x + dx * k, ny = y + dy * k;
      if (nx < rx0 || nx > rx1 || ny < ry0 || ny > ry1) return "none";
      const no = (ny * w + nx) * 4;
      if (sv[no + 3]! >= 64) return "sleeve";
      if (am[no + 3]! >= 64) return "arm";
      if (ts[no + 3]! >= 64) return "torso";
      if (pn[no + 3]! >= 64) return "none";
    }
    return "none";
  };

  const axes: ReadonlyArray<readonly [number, number]> = [[1, 0], [0, 1], [1, 1], [1, -1]];
  let gapPixels = 0;
  for (let y = ry0; y <= ry1; y++) {
    for (let x = rx0; x <= rx1; x++) {
      const idx = y * w + x, o = idx * 4;
      if (pn[o + 3]! >= 32) continue;

      let sawSleeve = false, sawArmOrTorso = false;
      let sleeveArmBridges = 0, orthoSleeveArmBridge = false;
      for (let a = 0; a < axes.length; a++) {
        const [dx, dy] = axes[a]!;
        const pHit = castPart(x, y, dx, dy);
        const nHit = castPart(x, y, -dx, -dy);
        if (pHit === "sleeve" || nHit === "sleeve") sawSleeve = true;
        if (pHit === "arm" || pHit === "torso" || nHit === "arm" || nHit === "torso") sawArmOrTorso = true;
        const bridgesSleeveArm =
          (pHit === "sleeve" && nHit === "arm") || (nHit === "sleeve" && pHit === "arm");
        if (bridgesSleeveArm) {
          sleeveArmBridges++;
          if (a < 2 && rf[o + 3]! >= 128) {
            orthoSleeveArmBridge = true;
          }
        }
      }

      const isEnclosed = escaped[(y - ry0) * rw + (x - rx0)] === 0;
      const hitEnclosed = isEnclosed && sawSleeve && sawArmOrTorso;
      const hitCuffNotch = sleeveArmBridges >= 2 || orthoSleeveArmBridge;
      if (hitEnclosed || hitCuffNotch) {
        if (!slitMask[idx]) gapPixels++;
        slitMask[idx] = 1;
      }
    }
  }
  return gapPixels;
}

/** 在面板掩码上以琥珀色（值 2）标出三角形开放缺角空腔，便于在 pose-stress.png 一眼定位缺肉处。 */
function markNotchBayOnMask(panelBuf: RgbaBuffer, hit: ContourNotchHit, mask: Uint8Array): number {
  const { width: w, height: h, data } = panelBuf;
  const { p0, p1, apex } = hit;
  const minX = Math.max(0, Math.floor(Math.min(p0.x, p1.x, apex.x)) - 1);
  const maxX = Math.min(w - 1, Math.ceil(Math.max(p0.x, p1.x, apex.x)) + 1);
  const minY = Math.max(0, Math.floor(Math.min(p0.y, p1.y, apex.y)) - 1);
  const maxY = Math.min(h - 1, Math.ceil(Math.max(p0.y, p1.y, apex.y)) + 1);
  const sign = (ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number =>
    (ax - cx) * (by - cy) - (bx - cx) * (ay - cy);

  let marked = 0;
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      const idx = y * w + x;
      if (data[idx * 4 + 3]! >= 64) continue;
      const d1 = sign(x, y, p0.x, p0.y, p1.x, p1.y);
      const d2 = sign(x, y, p1.x, p1.y, apex.x, apex.y);
      const d3 = sign(x, y, apex.x, apex.y, p0.x, p0.y);
      const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
      const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
      if (!(hasNeg && hasPos)) {
        if (!mask[idx]) marked++;
        mask[idx] = 2;
      }
    }
  }
  return Math.max(marked, Math.round(hit.depthPx));
}

/**
 * 双臂差动压测开放外轮廓缺角检测（Open Silhouette Notch / Concavity Delta）：
 * 比对 Panel 2 与静息态在肩袖-腋下-袖口外轮廓走廊内的锐利 V 型凹陷深度变化，
 * 捕获无封闭空洞但向外敞开的「缺了一角」三角形裁切/袖口斜切漏洞。
 */
function detectOpenSilhouetteNotches(params: {
  cw: number;
  ch: number;
  restSideArm: RgbaBuffer;
  posedSideArm: RgbaBuffer;
  restArmTorso: RgbaBuffer;
  posedArmTorso: RgbaBuffer;
  panelBuf: RgbaBuffer;
  armIds: number[];
  sleeveIds: number[];
  boxes: LayerBox[];
  slitMask: Uint8Array;
}): { notchPixels: number; maxDepthPx: number } {
  const { cw, ch, restSideArm, posedSideArm, restArmTorso, posedArmTorso, panelBuf, armIds, sleeveIds, boxes, slitMask } = params;
  const sideBox = unionBoxes(armIds, boxes);
  if (!sideBox) return { notchPixels: 0, maxDepthPx: 0 };
  const core = unionBoxes(sleeveIds, boxes) ?? sideBox;
  const pad = Math.max(20, Math.min(48, Math.round(Math.max(core.x1 - core.x0 + 1, core.y1 - core.y0 + 1) * 0.6)));
  const roi = {
    x0: Math.max(0, core.x0 - pad),
    y0: Math.max(0, core.y0 - pad),
    x1: Math.min(cw - 1, core.x1 + pad),
    y1: Math.min(ch - 1, core.y1 + pad),
  };

  let notchPixels = 0;
  let maxDepthPx = 0;

  // 1) 检视袖口+大臂自身外轮廓在差动摆臂后新出现的 V 型缺角
  const restArmHits = scanContourVNotches(restSideArm, traceLargestOuterContour(restSideArm), {
    minDepthPx: 5, minDepthRatio: 0.3, maxChordPx: 52, maxArcPx: 110, roi,
  });
  const restArmMax = restArmHits[0]?.depthPx ?? 0;
  const posedArmHits = scanContourVNotches(posedSideArm, traceLargestOuterContour(posedSideArm), {
    minDepthPx: 8, minDepthRatio: 0.32, maxChordPx: 52, maxArcPx: 110, roi,
  });
  const armDeltaHit = posedArmHits.find((h) => h.depthPx >= restArmMax + 4);
  if (armDeltaHit) {
    notchPixels += markNotchBayOnMask(panelBuf, armDeltaHit, slitMask);
    if (armDeltaHit.depthPx > maxDepthPx) maxDepthPx = armDeltaHit.depthPx;
  }

  // 2) 仅合成（当前侧手臂/袖口 + 躯干底板）对比静息态，避免误把抬臂手掌与头部之间的自然空隙当成缺角
  const restFullHits = scanContourVNotches(restArmTorso, traceLargestOuterContour(restArmTorso), {
    minDepthPx: 5, minDepthRatio: 0.3, maxChordPx: 52, maxArcPx: 110, roi,
  });
  const restFullMax = restFullHits[0]?.depthPx ?? 0;
  const posedFullHits = scanContourVNotches(posedArmTorso, traceLargestOuterContour(posedArmTorso), {
    minDepthPx: 9, minDepthRatio: 0.34, minArcRatio: 1.18, maxArcRatio: 2.35, minApexDot: -0.35, maxChordPx: 52, maxArcPx: 110, roi,
  });
  const fullDeltaHit = posedFullHits.find((h) => h.depthPx >= restFullMax + 4);
  if (fullDeltaHit) {
    notchPixels += markNotchBayOnMask(panelBuf, fullDeltaHit, slitMask);
    if (fullDeltaHit.depthPx > maxDepthPx) maxDepthPx = fullDeltaHit.depthPx;
  }

  return { notchPixels, maxDepthPx };
}

/** 检视表情切换时 head_base 未被变体覆盖的底眼/底嘴像素，并返回受检总面积供分辨率自适应阈值使用。 */
function detectExpressionGhosting(
  headBaseBuf: RgbaBuffer,
  baseFeatureBuf: RgbaBuffer,
  variantBuf: RgbaBuffer,
): { ghostPixels: number; checkedPixels: number } {
  const hb = headBaseBuf.data, bf = baseFeatureBuf.data, vf = variantBuf.data;
  const total = headBaseBuf.width * headBaseBuf.height;
  let skinSum = 0, skinCnt = 0;
  for (let i = 0; i < total; i++) {
    const o = i * 4;
    if (hb[o + 3]! < 220 || bf[o + 3]! >= 32) continue;
    const lum = rgbLuma(hb[o]!, hb[o + 1]!, hb[o + 2]!);
    if (lum >= 75) { skinSum += lum; skinCnt++; }
  }
  if (skinCnt < 20) return { ghostPixels: 0, checkedPixels: 0 };
  const skinLuma = skinSum / skinCnt;
  let ghostPixels = 0;
  let checkedPixels = 0;
  for (let i = 0; i < total; i++) {
    const o = i * 4;
    if (bf[o + 3]! < 128 || vf[o + 3]! >= 64 || hb[o + 3]! < 200) continue;
    checkedPixels++;
    if (Math.abs(rgbLuma(hb[o]!, hb[o + 1]!, hb[o + 2]!) - skinLuma) > 55) ghostPixels++;
  }
  return { ghostPixels, checkedPixels };
}

/** 将 4 面板压测结果拼合为 2x2 中文标注 PNG，并在检测到的撕裂透明缝处叠加品红高亮警示。 */
export async function renderPoseStressRsi(opts: PoseStressRsiOptions): Promise<PoseStressRsiReport> {
  const { width: cw, height: ch } = opts.canvas;
  if (!Number.isInteger(cw) || !Number.isInteger(ch) || cw <= 0 || ch <= 0) {
    throw new Error(`renderPoseStressRsi 画布尺寸非法: ${cw}x${ch}`);
  }
  const outDir = opts.outputDir.trim();
  if (!outDir) throw new Error("renderPoseStressRsi outputDir 不能为空");
  if (opts.layers.length === 0) throw new Error("renderPoseStressRsi 图层列表不能为空");
  const maxSlit = opts.maxSeamSlitPixels ?? DEFAULT_MAX_SEAM_SLIT_PX;
  if (!Number.isInteger(maxSlit) || maxSlit < 0) {
    throw new Error(`renderPoseStressRsi maxSeamSlitPixels 必须为非负整数（当前 ${maxSlit}）`);
  }
  for (let i = 0; i < opts.layers.length; i++) assertValidRgba(opts.layers[i]!.rgba, `poseStress.layers[${i}]`);

  const boxes = opts.layers.map(computeLayerBox);
  const canvases = opts.layers.map((l) => rgbaToOffscreenCanvas(l.rgba));
  const visIdx: number[] = [];
  for (let i = 0; i < opts.layers.length; i++) {
    const l = opts.layers[i]!;
    if (!l.hidden && l.variantRole !== "reference" && l.variantRole !== "prop") visIdx.push(i);
  }
  const fullBox = unionBoxes(visIdx, boxes);
  const charCx = fullBox ? fullBox.cx : cw / 2;

  const cls = classifyPoseStressLayers(opts.layers, boxes, charCx);
  const baseSet = new Set(cls.baseIndices);
  const emptyTf = new Map<number, LayerTransform>();
  const restFull = renderLayerSubset(cw, ch, opts.layers, canvases, baseSet, emptyTf);
  const torsoBox = unionBoxes(cls.torsoStatic, boxes);

  const measureGroupsGap = (
    groups: number[][],
    anchorIds: number[],
    axis: "vertical" | "horizontal",
    tf: Map<number, LayerTransform>,
    panelRgba: RgbaBuffer,
    slitMask: Uint8Array,
    clipRoi?: { x0: number; y0: number; x1: number; y1: number },
  ): { gap: number; dark: number } => {
    const movedAll = new Set(groups.flat());
    const effectiveAnchor = anchorIds.length > 0 ? anchorIds : cls.baseIndices.filter((i) => !movedAll.has(i));
    const anchorSet = new Set(effectiveAnchor.filter((i) => !movedAll.has(i)));
    if (movedAll.size === 0 || anchorSet.size === 0) return { gap: 0, dark: 0 };
    const rAn = renderLayerSubset(cw, ch, opts.layers, canvases, anchorSet, emptyTf);
    let gap = 0, dark = 0;
    for (const grp of groups) {
      if (grp.length === 0) continue;
      const gSet = new Set(grp);
      const rMv = renderLayerSubset(cw, ch, opts.layers, canvases, gSet, emptyTf);
      const mv = renderLayerSubset(cw, ch, opts.layers, canvases, gSet, tf);
      const res = detectJointTearSlits(rMv, rAn, mv, rAn, panelRgba, restFull, axis, slitMask, clipRoi);
      gap += res.gapPixels;
      dark += res.darkSeamPixels;
    }
    return { gap, dark };
  };

  const clampDeg = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, Math.round(v)));
  const rawHeadDeg = opts.motionBudget?.headTiltDeg;
  const headDeg = rawHeadDeg === undefined ? 20 : rawHeadDeg <= 0 ? 0 : clampDeg(rawHeadDeg, 10, 45);
  const rawLegDeg = opts.motionBudget?.legStrideDeg;
  const legDeg = rawLegDeg === undefined ? 22 : rawLegDeg <= 0 ? 0 : clampDeg(rawLegDeg, 15, 50);
  const rawArmDeg = opts.motionBudget?.armSwingDeg;
  const skipArmStress = rawArmDeg !== undefined && rawArmDeg <= 0;
  const budgetArmDeg = rawArmDeg !== undefined && rawArmDeg > 0 ? clampDeg(rawArmDeg, 15, 130) : undefined;

  // 面板 1：头部歪转 +headDeg°（整组随头核支点旋转；撕裂检测限定于 headCore 颈领邻域防把长发尾误算颈缝）
  const headSlit = new Uint8Array(cw * ch);
  const headTf = new Map<number, LayerTransform>();
  const headBox = unionBoxes(cls.head, boxes);
  const headPivotBox = unionBoxes(cls.headCore, boxes) ?? headBox;
  let p1Rgba: RgbaBuffer;
  let headRes: { gap: number; dark: number };
  if (headDeg > 0 && headPivotBox) {
    const hh = headPivotBox.y1 - headPivotBox.y0;
    const rawPy = headPivotBox.y1 - hh * 0.12;
    const neckPy = torsoBox ? Math.min(headPivotBox.y1 - 2, Math.max(headPivotBox.y0 + hh * 0.65, torsoBox.y0 + 6)) : rawPy;
    for (const idx of cls.head) headTf.set(idx, { px: headPivotBox.cx, py: neckPy, rotateDeg: headDeg });
    p1Rgba = renderLayerSubset(cw, ch, opts.layers, canvases, baseSet, headTf);
    const padX = Math.round((headPivotBox.x1 - headPivotBox.x0 + 1) * 0.35);
    const neckRoi = {
      x0: Math.max(0, Math.floor(headPivotBox.x0 - padX)),
      y0: Math.max(0, Math.floor(headPivotBox.y0)),
      x1: Math.min(cw - 1, Math.ceil(headPivotBox.x1 + padX)),
      y1: Math.min(ch - 1, Math.ceil(headPivotBox.y1 + hh * 0.45)),
    };
    const neckTargets = cls.headCore.length > 0 ? [cls.headCore] : [cls.head];
    headRes = measureGroupsGap(neckTargets, cls.torsoStatic, "vertical", headTf, p1Rgba, headSlit, neckRoi);
  } else {
    p1Rgba = restFull;
    headRes = { gap: 0, dark: 0 };
  }

  // 面板 2：双臂高举与袖口差动压测（左高举 +105°/袖+35°，右水平差动 -55°/袖-20°，并补测下摆差动）
  let shoulderSlit = new Uint8Array(cw * ch);
  const torsoAnchorBuf = renderLayerSubset(
    cw,
    ch,
    opts.layers,
    canvases,
    new Set(cls.torsoStatic.length > 0 ? cls.torsoStatic : cls.lowerBody),
    emptyTf,
  );
  const computeSidePivots = (sleeveIds: number[], armIds: number[]) => {
    const grp = [...sleeveIds, ...armIds];
    const gBox = unionBoxes(grp, boxes);
    if (!gBox) return null;
    // 按屏幕几何而非角色视角名称判定靠躯干侧肩轴，兼容 Live2D 角色视角（back_wings_R/arm_R 在画左）命名。
    const onScreenLeft = gBox.cx < charCx;
    const sBox = unionBoxes(sleeveIds, boxes);
    const aBox = unionBoxes(armIds, boxes);
    const sPx = sBox
      ? onScreenLeft ? sBox.x1 - (sBox.x1 - sBox.x0 + 1) * 0.16 : sBox.x0 + (sBox.x1 - sBox.x0 + 1) * 0.16
      : onScreenLeft ? gBox.x1 - (gBox.x1 - gBox.x0 + 1) * 0.14 : gBox.x0 + (gBox.x1 - gBox.x0 + 1) * 0.14;
    const sPy = sBox ? sBox.y0 + (sBox.y1 - sBox.y0 + 1) * 0.22 : gBox.y0 + (gBox.y1 - gBox.y0 + 1) * 0.22;
    let aPx = sPx, aPy = sPy;
    if (sleeveIds.length > 0 && armIds.length > 0 && aBox) {
      const svRest = renderLayerSubset(cw, ch, opts.layers, canvases, new Set(sleeveIds), emptyTf).data;
      const amRest = renderLayerSubset(cw, ch, opts.layers, canvases, new Set(armIds), emptyTf).data;
      let sumX = 0, sumY = 0, cnt = 0;
      for (let y = Math.max(0, aBox.y0); y <= Math.min(ch - 1, aBox.y1); y++) {
        for (let x = Math.max(0, aBox.x0); x <= Math.min(cw - 1, aBox.x1); x++) {
          const o = (y * cw + x) * 4;
          if (svRest[o + 3]! >= 64 && amRest[o + 3]! >= 64) { sumX += x; sumY += y; cnt++; }
        }
      }
      if (cnt > 0) { aPx = sumX / cnt; aPy = sumY / cnt; }
      else {
        aPx = onScreenLeft ? aBox.x1 - (aBox.x1 - aBox.x0 + 1) * 0.14 : aBox.x0 + (aBox.x1 - aBox.x0 + 1) * 0.14;
        aPy = aBox.y0 + (aBox.y1 - aBox.y0 + 1) * 0.22;
      }
    }
    return { sPx, sPy, aPx, aPy };
  };
  const leftPiv = computeSidePivots(cls.sleeveLeft, cls.armOnlyLeft);
  const rightPiv = computeSidePivots(cls.sleeveRight, cls.armOnlyRight);
  const buildArmPoseTf = (lSleeve: number, lArm: number, rSleeve: number, rArm: number): Map<number, LayerTransform> => {
    const tf = new Map<number, LayerTransform>();
    const assignSide = (
      sleeveIds: number[],
      armIds: number[],
      piv: ReturnType<typeof computeSidePivots>,
      sDeg: number,
      aDeg: number,
    ): void => {
      if (!piv) return;
      if (sleeveIds.length > 0 && armIds.length > 0) {
        for (const idx of sleeveIds) tf.set(idx, { px: piv.sPx, py: piv.sPy, rotateDeg: sDeg });
        for (const idx of armIds) {
          tf.set(idx, { parent: { px: piv.sPx, py: piv.sPy, rotateDeg: sDeg }, px: piv.aPx, py: piv.aPy, rotateDeg: aDeg - sDeg });
        }
      } else {
        for (const idx of [...sleeveIds, ...armIds]) tf.set(idx, { px: piv.sPx, py: piv.sPy, rotateDeg: aDeg });
      }
    };
    assignSide(cls.sleeveLeft, cls.armOnlyLeft, leftPiv, lSleeve, lArm);
    assignSide(cls.sleeveRight, cls.armOnlyRight, rightPiv, rSleeve, rArm);
    return tf;
  };
  const evalArmPose = (lSleeve: number, lArm: number, rSleeve: number, rArm: number) => {
    const tf = buildArmPoseTf(lSleeve, lArm, rSleeve, rArm);
    const panel = renderLayerSubset(cw, ch, opts.layers, canvases, baseSet, tf);
    const mask = new Uint8Array(cw * ch);
    const res = measureGroupsGap([cls.armLeft, cls.armRight], cls.torsoStatic, "horizontal", tf, panel, mask);
    let cuffGap = 0;
    let notchPixels = 0;
    let maxNotchDepthPx = 0;
    for (const [sIds, aIds, grpIds] of [
      [cls.sleeveLeft, cls.armOnlyLeft, cls.armLeft],
      [cls.sleeveRight, cls.armOnlyRight, cls.armRight],
    ] as const) {
      if (sIds.length > 0 && aIds.length === 0) {
        // 仅存在单独标注袖层
      }
      if (sIds.length > 0 && aIds.length > 0) {
        const svBuf = renderLayerSubset(cw, ch, opts.layers, canvases, new Set(sIds), tf);
        const amBuf = renderLayerSubset(cw, ch, opts.layers, canvases, new Set(aIds), tf);
        cuffGap += detectShoulderCuffGaps(svBuf, amBuf, torsoAnchorBuf, panel, restFull, mask);
      }
      if (grpIds.length > 0) {
        const grpSet = new Set(grpIds);
        const torsoIds = cls.torsoStatic.length > 0 ? cls.torsoStatic : cls.lowerBody;
        const armTorsoSet = new Set([...grpIds, ...torsoIds]);
        const restSideArm = renderLayerSubset(cw, ch, opts.layers, canvases, grpSet, emptyTf);
        const posedSideArm = renderLayerSubset(cw, ch, opts.layers, canvases, grpSet, tf);
        const restArmTorso = renderLayerSubset(cw, ch, opts.layers, canvases, armTorsoSet, emptyTf);
        const posedArmTorso = renderLayerSubset(cw, ch, opts.layers, canvases, armTorsoSet, tf);
        const notch = detectOpenSilhouetteNotches({
          cw, ch, restSideArm, posedSideArm, restArmTorso, posedArmTorso, panelBuf: panel,
          armIds: grpIds, sleeveIds: sIds, boxes, slitMask: mask,
        });
        notchPixels += notch.notchPixels;
        if (notch.maxDepthPx > maxNotchDepthPx) maxNotchDepthPx = notch.maxDepthPx;
      }
    }
    return { panel, mask, gap: res.gap + cuffGap + notchPixels, dark: res.dark, notchPixels, maxNotchDepthPx };
  };

  const hasAnySleeve = cls.sleeveLeft.length > 0 || cls.sleeveRight.length > 0;
  let p2Rgba: RgbaBuffer;
  let armRes: { gap: number; dark: number; notchPixels: number; maxNotchDepthPx: number };
  if (skipArmStress) {
    p2Rgba = restFull;
    armRes = { gap: 0, dark: 0, notchPixels: 0, maxNotchDepthPx: 0 };
  } else {
    const primaryArm = evalArmPose(
      35,
      105,
      hasAnySleeve ? -20 : -105,
      hasAnySleeve ? -55 : -105,
    );
    p2Rgba = primaryArm.panel;
    shoulderSlit = primaryArm.mask;
    armRes = {
      gap: primaryArm.gap,
      dark: primaryArm.dark,
      notchPixels: primaryArm.notchPixels,
      maxNotchDepthPx: primaryArm.maxNotchDepthPx,
    };
    const extraArmPasses: Array<readonly [number, number, number, number]> = [];
    if (hasAnySleeve) {
      // 补测反向差动摆臂（下摆 -35°/-12° 与 +55°/+20° 及镜像高举），防止仅单侧袖口上缘缺肉逃逸
      extraArmPasses.push([-12, -35, 20, 55], [20, 55, -35, -105]);
    }
    if (budgetArmDeg !== undefined) {
      const sDeg = Math.round(budgetArmDeg * 0.45);
      extraArmPasses.push([sDeg, budgetArmDeg, -sDeg, -budgetArmDeg], [-sDeg, -budgetArmDeg, sDeg, budgetArmDeg]);
    }
    for (const [ls, la, rs, ra] of extraArmPasses) {
      const alt = evalArmPose(ls, la, rs, ra);
      if (alt.gap > armRes.gap) {
        p2Rgba = alt.panel;
        shoulderSlit = alt.mask;
        armRes.gap = alt.gap;
      }
      if (alt.notchPixels > armRes.notchPixels) armRes.notchPixels = alt.notchPixels;
      if (alt.maxNotchDepthPx > armRes.maxNotchDepthPx) armRes.maxNotchDepthPx = alt.maxNotchDepthPx;
      if (alt.dark > armRes.dark) armRes.dark = alt.dark;
    }
  }

  // 面板 3：下身迈步 / 下蹲压测（存在独立腿层时按正反双相迈步取最差撕裂值；无腿半身触底立绘自动跳过）
  const hasLegs = cls.legLeft.length > 0 || cls.legRight.length > 0;
  const lbBox = unionBoxes(cls.lowerBody, boxes);
  const isHalfBodyBottomCrop =
    !hasLegs &&
    (cls.lowerBody.length === 0 ||
      cls.torsoStatic.length === 0 ||
      Boolean(
        lbBox &&
          lbBox.y1 >= ch - Math.max(4, Math.round(ch * 0.015)) &&
          lbBox.y1 - lbBox.y0 > ch * 0.45,
      ));
  const skipHipStress = legDeg === 0 || isHalfBodyBottomCrop;
  const hipGroups = hasLegs ? [cls.legLeft, cls.legRight] : [cls.lowerBody];
  const hipAnchors = hasLegs ? [...cls.torsoStatic, ...cls.lowerBody] : cls.torsoStatic;
  const runHipPass = (sign: 1 | -1) => {
    const mask = new Uint8Array(cw * ch);
    const tf = new Map<number, LayerTransform>();
    if (hasLegs) {
      for (const grp of [cls.legLeft, cls.legRight]) {
        const lBox = unionBoxes(grp, boxes);
        if (!lBox) continue;
        const deg = (lBox.cx < charCx ? legDeg : -legDeg) * sign;
        const py = lBox.y0 + (lBox.y1 - lBox.y0) * 0.12;
        for (const idx of grp) tf.set(idx, { px: lBox.cx, py, rotateDeg: deg });
      }
    } else if (lbBox) {
      const py = lbBox.y0 + Math.min(8, (lbBox.y1 - lbBox.y0) * 0.1);
      for (const idx of cls.lowerBody) tf.set(idx, { px: lbBox.cx, py, scaleX: 1.04, scaleY: 0.88, skewX: 0.16 });
    }
    const panel = renderLayerSubset(cw, ch, opts.layers, canvases, baseSet, tf);
    const res = measureGroupsGap(hipGroups, hipAnchors, "vertical", tf, panel, mask);
    return { panel, mask, ...res };
  };
  let p3Rgba: RgbaBuffer;
  let hipSlit: Uint8Array;
  let hipRes: { gap: number; dark: number };
  if (skipHipStress) {
    p3Rgba = restFull;
    hipSlit = new Uint8Array(cw * ch);
    hipRes = { gap: 0, dark: 0 };
  } else {
    let bestHip = runHipPass(1);
    if (hasLegs) {
      const reverseHip = runHipPass(-1);
      if (reverseHip.gap > bestHip.gap || (reverseHip.gap === bestHip.gap && reverseHip.dark > bestHip.dark)) {
        bestHip = reverseHip;
      }
    }
    p3Rgba = bestHip.panel;
    hipSlit = bestHip.mask;
    hipRes = { gap: bestHip.gap, dark: bestHip.dark };
  }

  // 面板 4：表情与道具切换（闭眼成对、张嘴套件成组替换，防止单侧漏替产生假残影）
  const p4Set = new Set(cls.baseIndices);
  const { eyeVars, mouthVars } = pickExpressionVariants(opts.layers, cls.eyeVariants, cls.mouthVariants);
  let expressionsTested = 0;
  if (eyeVars.length > 0) {
    for (const i of cls.baseEye) p4Set.delete(i);
    for (const v of eyeVars) p4Set.add(v);
    expressionsTested += eyeVars.length;
  }
  if (mouthVars.length > 0) {
    for (const i of cls.baseMouth) p4Set.delete(i);
    for (const v of mouthVars) p4Set.add(v);
    expressionsTested += mouthVars.length;
  }
  for (const pIdx of cls.props) { p4Set.add(pIdx); expressionsTested++; }
  const p4Rgba = renderLayerSubset(cw, ch, opts.layers, canvases, p4Set, emptyTf);

  let ghostPixels = 0;
  let totalCheckedFeaturePx = 0;
  if (cls.headBase.length > 0) {
    const hbBuf = renderLayerSubset(cw, ch, opts.layers, canvases, new Set(cls.headBase), emptyTf);
    const checkGhost = (baseIds: number[], varIds: number[]): void => {
      if (varIds.length === 0 || baseIds.length === 0) return;
      const bf = renderLayerSubset(cw, ch, opts.layers, canvases, new Set(baseIds), emptyTf);
      const vf = renderLayerSubset(cw, ch, opts.layers, canvases, new Set(varIds), emptyTf);
      const res = detectExpressionGhosting(hbBuf, bf, vf);
      ghostPixels += res.ghostPixels;
      totalCheckedFeaturePx += res.checkedPixels;
    };
    checkGhost(cls.baseEye, eyeVars);
    checkGhost(cls.baseMouth, mouthVars);
  }
  const maxGhostPx = Math.max(6, Math.round(totalCheckedFeaturePx * 0.015));

  const issues: string[] = [];
  if (cls.baseIndices.length <= 1) {
    issues.push(
      "当前修订仅含单个未拆层底图（<= 1 个可见基础层），无法通过姿态压测门禁；请检出并保留多层拆图修订或先拆分目标活动部件，严禁回退至单层原画绕过检查",
    );
  }
  // 翼根 ±12° 扇动撕裂检查：按屏幕几何 wb.cx < charCx 定位靠躯干侧翼根支点与内侧 45% 翼根带，兼容角色视角 _L/_R 命名。
  let wingRes = { gap: 0, dark: 0 };
  if (cls.wings.length > 0) {
    const wingEntries: Array<{ grp: number[]; onScreenLeft: boolean; wb: LayerBox }> = [];
    for (const grp of [cls.wingLeft, cls.wingRight]) {
      if (grp.length === 0) continue;
      const wb = unionBoxes(grp, boxes);
      if (wb) wingEntries.push({ grp, onScreenLeft: wb.cx < charCx, wb });
    }
    const wingAnchors = cls.torsoStatic.length > 0 ? [...cls.torsoStatic, ...cls.headCore] : cls.head;
    for (const sign of [1, -1] as const) {
      const wtf = new Map<number, LayerTransform>();
      for (const { grp, onScreenLeft, wb } of wingEntries) {
        const ww = Math.max(1, wb.x1 - wb.x0 + 1);
        const px = onScreenLeft ? wb.x1 - ww * 0.1 : wb.x0 + ww * 0.1;
        const deg = (onScreenLeft ? -12 : 12) * sign;
        for (const idx of grp) wtf.set(idx, { px, py: wb.cy, rotateDeg: deg });
      }
      const wPanel = renderLayerSubset(cw, ch, opts.layers, canvases, baseSet, wtf);
      const wMask = new Uint8Array(cw * ch);
      let gap = 0, dark = 0;
      for (const { grp, onScreenLeft, wb } of wingEntries) {
        const ww = Math.max(1, wb.x1 - wb.x0 + 1);
        const pad = Math.max(24, Math.round(ww * 0.15));
        const wingRootRoi = onScreenLeft
          ? { x0: Math.max(0, Math.floor(wb.x1 - ww * 0.45)), y0: Math.max(0, wb.y0 - pad), x1: Math.min(cw - 1, wb.x1 + pad), y1: Math.min(ch - 1, wb.y1 + pad) }
          : { x0: Math.max(0, wb.x0 - pad), y0: Math.max(0, wb.y0 - pad), x1: Math.min(cw - 1, Math.ceil(wb.x0 + ww * 0.45)), y1: Math.min(ch - 1, wb.y1 + pad) };
        const r = measureGroupsGap([grp], wingAnchors, "horizontal", wtf, wPanel, wMask, wingRootRoi);
        gap += r.gap;
        dark += r.dark;
      }
      if (gap > wingRes.gap) wingRes = { gap, dark };
    }
  }

  const minDim = Math.min(cw, ch);
  const neckBleed = Math.max(40, Math.round(minDim * 0.03));
  const armBleed = Math.max(40, Math.round(minDim * 0.03));
  const wingBleed = Math.max(60, Math.round(minDim * 0.045));
  const tearSlitPixels = headRes.gap + armRes.gap + hipRes.gap + wingRes.gap;
  const armSeamGap = Math.max(0, armRes.gap - armRes.notchPixels);
  if (headRes.gap > maxSlit) issues.push(`头部歪转 +${headDeg}° 颈部/衣领接缝出现 ${headRes.gap}px 透明撕裂缝（阈值 ${maxSlit}px；建议颈部向领下内伸 >=${neckBleed}px）`);
  if (armSeamGap > maxSlit) issues.push(`双臂压测（高举与袖口差动摆臂）肩袖/腋下接缝出现 ${armSeamGap}px 透明撕裂缝或空洞（阈值 ${maxSlit}px；建议肩袖向躯干内伸 >=${armBleed}px）`);
  if (armRes.notchPixels > maxSlit) {
    issues.push(`双臂差动压测腋下/袖口外轮廓出现开放缺角（深度 ${armRes.maxNotchDepthPx}px，缺口 ${armRes.notchPixels}px），疑似斜切缺角或软袖硬拆`);
  }
  if (hipRes.gap > maxSlit) issues.push(`下身迈步/下蹲压测（±${legDeg}°）髋部接缝出现 ${hipRes.gap}px 透明撕裂缝（阈值 ${maxSlit}px）`);
  if (wingRes.gap > maxSlit) issues.push(`翅膀 ±12° 扇动压测翼根接缝出现 ${wingRes.gap}px 透明撕裂缝（阈值 ${maxSlit}px），请用 decompose_inpaint_layer（生成式）向躯干背后延伸真实羽根纹理 >=${wingBleed}px，严禁用 local_bleed 大面积拉伸`);
  const totalDark = headRes.dark + armRes.dark + hipRes.dark + wingRes.dark;
  if (totalDark > maxSlit) issues.push(`极端姿态下关节重叠区暴露 ${totalDark}px 硬切暗边，建议使用 featherSeamEdge 清理`);
  if (ghostPixels >= maxGhostPx) issues.push(`表情切换检测到 head_base 残留底眼/底嘴重影（残影 ${ghostPixels}px，阈值 ${maxGhostPx}px），需彻底擦除底图五官`);

  const wingNote = cls.wings.length > 0 ? ` · 翼根 ${wingRes.gap}px` : "";
  const panels: StressPanelData[] = [
    {
      title: headDeg === 0 ? "头部歪转（已跳过）" : `头部歪转 +${headDeg}°`,
      subtitle: `颈领撕裂 ${headRes.gap}px · 暗边 ${headRes.dark}px`,
      rgba: p1Rgba,
      slitMask: headSlit,
      failed: headRes.gap > maxSlit || headRes.dark > maxSlit,
    },
    {
      title: skipArmStress ? "双臂压测（已跳过）" : hasAnySleeve || budgetArmDeg !== undefined ? "双臂差动摆臂压测" : "双臂高举 +105°",
      subtitle: `肩袖撕裂 ${armRes.gap}px · 暗边 ${armRes.dark}px${wingNote}`,
      rgba: p2Rgba,
      slitMask: shoulderSlit,
      failed: armRes.gap > maxSlit || armRes.dark > maxSlit || wingRes.gap > maxSlit,
    },
    {
      title: skipHipStress ? "下身压测（已跳过）" : hasLegs ? `双腿双向迈步 ±${legDeg}°` : "下身迈步/下蹲压测",
      subtitle: `髋部撕裂 ${hipRes.gap}px · 暗边 ${hipRes.dark}px`,
      rgba: p3Rgba,
      slitMask: hipSlit,
      failed: hipRes.gap > maxSlit || hipRes.dark > maxSlit,
    },
    { title: "表情与道具切换", subtitle: `已替换 ${expressionsTested} 项 · 残影 ${ghostPixels}px（阈值 ${maxGhostPx}px）`, rgba: p4Rgba, slitMask: new Uint8Array(cw * ch), failed: ghostPixels >= maxGhostPx },
  ];

  await mkdir(outDir, { recursive: true });
  const artifactPath = join(outDir, "pose-stress.png");
  const gridPng = renderFourPanelGrid(panels);
  await writeFileAtomic(artifactPath, gridPng);
  const metrics: PoseStressMetrics = {
    tearSlitPixels, headGapPixels: headRes.gap, shoulderGapPixels: armRes.gap, hipGapPixels: hipRes.gap, ...(cls.wings.length > 0 ? { wingGapPixels: wingRes.gap } : {}), expressionsTested,
  };
  return { passed: issues.length === 0, issues, metrics, artifactPath };
}
