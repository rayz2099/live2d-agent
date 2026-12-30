import { blendChannel, blendRgb, dissolveHash } from "../psd-doc/blend-math";
import { SUPPORTED_COMPOSITE_BLENDS, type PsdBlendMode } from "../psd-doc/types";

export { blendChannel, blendRgb };

/** Photoshop 简体中文版标准混合模式名称，供后端检查与前端详情统一复用。 */
export const PSD_BLENDS: Record<string, string> = {
  normal: "正常",
  "pass through": "穿透",
  dissolve: "溶解",
  darken: "变暗",
  multiply: "正片叠底",
  "color burn": "颜色加深",
  "linear burn": "线性加深",
  "darker color": "深色",
  lighten: "变亮",
  screen: "滤色",
  "color dodge": "颜色减淡",
  "linear dodge": "线性减淡（添加）",
  "lighter color": "浅色",
  overlay: "叠加",
  "soft light": "柔光",
  "hard light": "强光",
  "vivid light": "亮光",
  "linear light": "线性光",
  "pin light": "点光",
  "hard mix": "实色混合",
  difference: "差值",
  exclusion: "排除",
  subtract: "减去",
  subtraction: "减去",
  divide: "划分",
  hue: "色相",
  saturation: "饱和度",
  color: "颜色",
  luminosity: "明度",
};

/** 浏览器 Canvas 2D 原生精确支持的 Photoshop 混合模式映射，可直接走 GPU 加速绘制。 */
export const CANVAS_BLEND_OPS: Readonly<Record<string, GlobalCompositeOperation>> = {
  normal: "source-over",
  multiply: "multiply",
  screen: "screen",
  overlay: "overlay",
  darken: "darken",
  lighten: "lighten",
  "color dodge": "color-dodge",
  "color burn": "color-burn",
  "hard light": "hard-light",
  "soft light": "soft-light",
  difference: "difference",
  exclusion: "exclusion",
  hue: "hue",
  saturation: "saturation",
  color: "color",
  luminosity: "luminosity",
};

/** Canvas 2D 缺少精确原语但可通过确定性像素公式精确重合成的 2D 混合模式。 */
export const PIXEL_BLEND_MODES: ReadonlySet<string> = new Set([
  "linear dodge",
  "linear burn",
  "subtract",
  "subtraction",
  "divide",
  "lighter color",
  "darker color",
  "vivid light",
  "linear light",
  "pin light",
  "hard mix",
  "dissolve",
]);

/** 支持 source-atop 剪贴蒙版与像素级精确合成的 2D 混合模式集合（复用 psd-doc/blend-math）。 */
export const SEPARABLE_BLENDS: ReadonlySet<string> = SUPPORTED_COMPOSITE_BLENDS as ReadonlySet<string>;

/** 统一校验后端准入与前端重合成是否精确支持当前图层混合模式。 */
export function isSupportedLayerBlend(blend: string, isGroup: boolean, clipping: boolean): boolean {
  if (isGroup && blend === "pass through") return true;
  if (clipping) return SUPPORTED_COMPOSITE_BLENDS.has(blend as PsdBlendMode);
  return Object.hasOwn(CANVAS_BLEND_OPS, blend) || PIXEL_BLEND_MODES.has(blend);
}

/** 将同尺寸源直通 RGBA 缓冲按精确混合公式或 source-atop 剪贴语义叠加到目标缓冲。 */
export function compositeRgbaBuffers(
  dst: Uint8ClampedArray,
  src: Uint8ClampedArray,
  opacity: number,
  mode: string,
  atop: boolean,
  width?: number,
): void {
  if (!SUPPORTED_COMPOSITE_BLENDS.has(mode as PsdBlendMode)) {
    throw new Error(`不支持像素级合成混合模式：${mode}`);
  }
  if (mode === "dissolve" && (!width || !Number.isFinite(width) || width <= 0)) {
    throw new Error("dissolve 像素合成必须传入正整数 width（用于确定性散点哈希）");
  }
  if (opacity <= 0) return;

  const blendMode = mode as PsdBlendMode;
  const inv255 = 1 / 255;
  const len = dst.length;
  for (let i = 0; i < len; i += 4) {
    const rawA = src[i + 3]!;
    if (rawA === 0) continue;

    let sa = rawA * inv255 * opacity;
    if (blendMode === "dissolve") {
      const px = i >>> 2;
      const cx = px % width!;
      const cy = Math.floor(px / width!);
      if (dissolveHash(cx, cy) >= sa) continue;
      sa = 1;
    }
    const ba = dst[i + 3]! * inv255;
    if (atop && ba <= 0) continue;

    const sr = src[i]! * inv255;
    const sg = src[i + 1]! * inv255;
    const sb = src[i + 2]! * inv255;
    if (!atop && ba <= 0) {
      dst[i] = Math.round(sr * 255);
      dst[i + 1] = Math.round(sg * 255);
      dst[i + 2] = Math.round(sb * 255);
      dst[i + 3] = Math.round(sa * 255);
      continue;
    }

    const br = dst[i]! * inv255;
    const bg = dst[i + 1]! * inv255;
    const bb = dst[i + 2]! * inv255;
    const [mr, mg, mb] = blendRgb(blendMode, br, bg, bb, sr, sg, sb);

    if (atop) {
      const invSa = 1 - sa;
      dst[i] = Math.round((invSa * br + sa * mr) * 255);
      dst[i + 1] = Math.round((invSa * bg + sa * mg) * 255);
      dst[i + 2] = Math.round((invSa * bb + sa * mb) * 255);
      continue;
    }

    const invBa = 1 - ba;
    const outA = sa + ba * (1 - sa);
    const wSrc = sa * invBa;
    const wBlend = sa * ba;
    const wDst = ba * (1 - sa);
    dst[i] = Math.round(((wSrc * sr + wBlend * mr + wDst * br) / outA) * 255);
    dst[i + 1] = Math.round(((wSrc * sg + wBlend * mg + wDst * bg) / outA) * 255);
    dst[i + 2] = Math.round(((wSrc * sb + wBlend * mb + wDst * bb) / outA) * 255);
    dst[i + 3] = Math.round(outA * 255);
  }
}
