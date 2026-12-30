import { PsdDocError, type PsdBlendMode } from "./types";

/** 限制浮点通道值在 [0, 1] 范围内。 */
export function clamp01(val: number): number {
  if (val <= 0) return 0;
  if (val >= 1) return 1;
  return val;
}

/** 计算 W3C Compositing Level 1 感知亮度（与 Live2D 着色器权重 0.3/0.59/0.11 一致）。 */
function lum(r: number, g: number, b: number): number {
  return 0.3 * r + 0.59 * g + 0.11 * b;
}

/** 将越界 RGB 按亮度比例回裁到 [0, 1] 色域内（W3C ClipColor）。 */
function clipColor(r: number, g: number, b: number): [number, number, number] {
  const l = lum(r, g, b);
  const n = Math.min(r, g, b);
  const x = Math.max(r, g, b);
  let nr = r;
  let ng = g;
  let nb = b;
  if (n < 0 && l !== n) {
    const f = l / (l - n);
    nr = l + (nr - l) * f;
    ng = l + (ng - l) * f;
    nb = l + (nb - l) * f;
  }
  if (x > 1 && x !== l) {
    const f = (1 - l) / (x - l);
    nr = l + (nr - l) * f;
    ng = l + (ng - l) * f;
    nb = l + (nb - l) * f;
  }
  return [clamp01(nr), clamp01(ng), clamp01(nb)];
}

/** 保持色相/饱和度比例并替换亮度分量（W3C SetLum）。 */
function setLum(r: number, g: number, b: number, targetLum: number): [number, number, number] {
  const d = targetLum - lum(r, g, b);
  return clipColor(r + d, g + d, b + d);
}

/** 计算 RGB 饱和度跨度（max - min）。 */
function sat(r: number, g: number, b: number): number {
  return Math.max(r, g, b) - Math.min(r, g, b);
}

/** 在保持通道大小顺序前提下调整饱和度（W3C SetSat）。 */
function setSat(r: number, g: number, b: number, targetSat: number): [number, number, number] {
  const c: [number, number, number] = [r, g, b];
  let iMin = 0;
  let iMid = 1;
  let iMax = 2;
  if (c[iMin]! > c[iMid]!) [iMin, iMid] = [iMid, iMin];
  if (c[iMid]! > c[iMax]!) [iMid, iMax] = [iMax, iMid];
  if (c[iMin]! > c[iMid]!) [iMin, iMid] = [iMid, iMin];
  const minV = c[iMin]!;
  const midV = c[iMid]!;
  const maxV = c[iMax]!;
  const out: [number, number, number] = [0, 0, 0];
  if (maxV > minV) {
    out[iMid] = ((midV - minV) * targetSat) / (maxV - minV);
    out[iMax] = targetSat;
  } else {
    out[iMid] = 0;
    out[iMax] = 0;
  }
  out[iMin] = 0;
  return out;
}

/** 溶解模式使用的坐标确定性哈希（输出 [0, 1)），确保多次渲染结果完全可复现。 */
export function dissolveHash(x: number, y: number): number {
  let h = (Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h = h ^ (h >>> 16);
  return (h >>> 0) / 4294967296;
}

function colorDodge(cb: number, cs: number): number {
  if (cb <= 0) return 0;
  if (cs >= 1) return 1;
  const ratio = cb / (1 - cs);
  return ratio > 1 ? 1 : ratio;
}

function colorBurn(cb: number, cs: number): number {
  if (cb >= 1) return 1;
  if (cs <= 0) return 0;
  const ratio = (1 - cb) / cs;
  const clamped = ratio > 1 ? 1 : ratio;
  return 1 - clamped;
}

/** 计算单通道分离式混合公式 B(Cb, Cs)；遇到非分离式或未实现模式显式抛错，杜绝静默降级。 */
export function blendChannel(mode: PsdBlendMode, cb: number, cs: number): number {
  switch (mode) {
    case "normal":
    case "dissolve":
      return cs;
    case "multiply":
      return cb * cs;
    case "screen":
      return cb + cs - cb * cs;
    case "linear dodge": {
      const sum = cb + cs;
      return sum > 1 ? 1 : sum;
    }
    case "darken":
      return cb < cs ? cb : cs;
    case "lighten":
      return cb > cs ? cb : cs;
    case "overlay":
      return cb <= 0.5 ? 2 * cb * cs : 1 - 2 * (1 - cb) * (1 - cs);
    case "hard light":
      return cs <= 0.5 ? 2 * cb * cs : 1 - 2 * (1 - cb) * (1 - cs);
    case "soft light": {
      if (cs <= 0.5) {
        return cb - (1 - 2 * cs) * cb * (1 - cb);
      }
      const d = cb <= 0.25 ? ((16 * cb - 12) * cb + 4) * cb : Math.sqrt(cb);
      return cb + (2 * cs - 1) * (d - cb);
    }
    case "color dodge":
      return colorDodge(cb, cs);
    case "color burn":
      return colorBurn(cb, cs);
    case "linear burn": {
      const val = cb + cs - 1;
      return val < 0 ? 0 : val;
    }
    case "vivid light":
      return cs <= 0.5 ? colorBurn(cb, 2 * cs) : colorDodge(cb, 2 * cs - 1);
    case "linear light":
      return clamp01(cb + 2 * cs - 1);
    case "pin light":
      return cs <= 0.5 ? Math.min(cb, 2 * cs) : Math.max(cb, 2 * cs - 1);
    case "hard mix":
      // Photoshop 实色混合精确阈值：底层与源通道之和 >= 1 输出 1，否则 0。
      return cb + cs >= 1 ? 1 : 0;
    case "difference": {
      const diff = cb - cs;
      return diff < 0 ? -diff : diff;
    }
    case "exclusion":
      return cb + cs - 2 * cb * cs;
    case "subtract":
    case "subtraction": {
      const diff = cb - cs;
      return diff < 0 ? 0 : diff;
    }
    case "divide": {
      if (cs <= 0) return cb <= 0 ? 0 : 1;
      const ratio = cb / cs;
      return ratio > 1 ? 1 : ratio;
    }
    default:
      throw new PsdDocError(`合成引擎不支持可见混合模式: ${mode}`, "UNSUPPORTED_BLEND_MODE");
  }
}

/** 计算 RGB 三通道混合结果，统一支持 20 种分离式与 6 种非分离式（lighter/darker color 与 HSL）模式。 */
export function blendRgb(
  mode: PsdBlendMode,
  br: number,
  bg: number,
  bb: number,
  sr: number,
  sg: number,
  sb: number,
): [number, number, number] {
  switch (mode) {
    case "lighter color":
      return lum(sr, sg, sb) > lum(br, bg, bb) ? [sr, sg, sb] : [br, bg, bb];
    case "darker color":
      return lum(sr, sg, sb) < lum(br, bg, bb) ? [sr, sg, sb] : [br, bg, bb];
    case "hue": {
      const [tr, tg, tb] = setSat(sr, sg, sb, sat(br, bg, bb));
      return setLum(tr, tg, tb, lum(br, bg, bb));
    }
    case "saturation": {
      const [tr, tg, tb] = setSat(br, bg, bb, sat(sr, sg, sb));
      return setLum(tr, tg, tb, lum(br, bg, bb));
    }
    case "color":
      return setLum(sr, sg, sb, lum(br, bg, bb));
    case "luminosity":
      return setLum(br, bg, bb, lum(sr, sg, sb));
    default:
      return [
        blendChannel(mode, br, sr),
        blendChannel(mode, bg, sg),
        blendChannel(mode, bb, sb),
      ];
  }
}
