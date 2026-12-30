/**
 * 拆图遮挡补底几何辅助与离线 EDT 出血补色算子（从 service.ts 拆出以控制单文件体积）。
 */
import type { RgbaImage } from "../inpaint/image";
import type { PixelRect } from "../inpaint/raster-ops";
import type { PsdDocLayerNode, PsdDocManifest, PsdDocNode, PsdDocStore } from "../psd-doc";
import { dilateByteMask } from "./inpaint-adapter";
import { expandBoundsWithMaskStrokes } from "./service-cleanup-ops";
import { convertBbox1000ToCanvasRect } from "./accel-jobs";
import { rasterizeGeometryMask } from "./layer-cleanup";
import { computeLocalBleedFill } from "./local-bleed-inpaint";
import { toRgbaImage } from "./rgba-utils";
import {
  assertRect,
  blitRgbaInto,
  clampRect,
  DecomposeServiceError,
  sliceRgba,
  type DecomposeStateView,
} from "./service-helpers";
import type { CanvasRect, LocalBleedLayerInput, RgbaBuffer } from "./types";

export interface BleedOpsDeps {
  psdDoc: PsdDocStore;
  requireLeafNode(manifest: PsdDocManifest, lyid: number, label: string): PsdDocLayerNode;
  inspect(): Promise<DecomposeStateView>;
}

/** 按 PsdDocStore 自底向上绘制顺序遍历节点树，返回每个可见/叶子图层 lyid 到绘制序号的映射。 */
export function collectLeafDrawOrder(nodes: PsdDocNode[]): Map<number, number> {
  const order = new Map<number, number>();
  let idx = 0;
  const walk = (list: PsdDocNode[]): void => {
    for (const node of list) {
      if (node.kind === "group") {
        walk(node.children);
      } else {
        order.set(node.lyid, idx++);
      }
    }
  };
  walk(nodes);
  return order;
}

/** 将整张合图上下文精确裁切成与局部工作窗口 1:1 同尺度对齐的子画布，杜绝尺度错位幻觉。 */
export function cropContextToRect(charCtx: RgbaBuffer, rect: CanvasRect): RgbaBuffer {
  const out: RgbaBuffer = {
    width: rect.width,
    height: rect.height,
    data: new Uint8ClampedArray(rect.width * rect.height * 4),
  };
  blitRgbaInto(out, charCtx, -rect.x, -rect.y);
  return out;
}

/** 将大面积遮挡层精确裁剪到局部关节 roiRect 内，避免整个躯干/裙摆进入局部补底遮罩。 */
export function clipOccludersToRect(
  occluders: ReadonlyArray<{ img: RgbaImage; box: PixelRect }>,
  roi: CanvasRect,
): Array<{ img: RgbaImage; box: PixelRect }> {
  const out: Array<{ img: RgbaImage; box: PixelRect }> = [];
  for (const occ of occluders) {
    const ix0 = Math.max(occ.box.x, roi.x);
    const iy0 = Math.max(occ.box.y, roi.y);
    const ix1 = Math.min(occ.box.x + occ.box.width, roi.x + roi.width);
    const iy1 = Math.min(occ.box.y + occ.box.height, roi.y + roi.height);
    if (ix1 <= ix0 || iy1 <= iy0) continue;
    const sliced = sliceRgba(
      { width: occ.img.width, height: occ.img.height, data: new Uint8ClampedArray(occ.img.data) },
      { x: ix0 - occ.box.x, y: iy0 - occ.box.y, width: ix1 - ix0, height: iy1 - iy0 },
    );
    out.push({
      img: toRgbaImage(sliced),
      box: { x: ix0, y: iy0, width: ix1 - ix0, height: iy1 - iy0 },
    });
  }
  return out;
}

/**
 * 识别紧贴切口（与 rawEditMask 相邻）并向目标不透明体内延伸的邻层暗色描边残线：
 * 仅从紧邻切口的可达暗线连通域入手，避免误伤较亮的主体色或外围正常描边。
 */
export function detectSeamCutOutlineMask(
  workRgba: RgbaBuffer,
  baseMask: Uint8Array,
  radius: number,
): { cutLineMask: Uint8Array; hasCutLine: boolean } {
  const w = workRgba.width;
  const h = workRgba.height;
  const total = w * h;
  const cutLineMask = new Uint8Array(total);
  if (radius <= 0) return { cutLineMask, hasCutLine: false };

  const d = workRgba.data;
  const hist = new Int32Array(256);
  let sampleCount = 0;
  for (let i = 0; i < total; i++) {
    if (baseMask[i]! > 0) continue;
    const o = i * 4;
    if (d[o + 3]! < 200) continue;
    const lum = Math.min(255, Math.max(0, Math.round(0.299 * d[o]! + 0.587 * d[o + 1]! + 0.114 * d[o + 2]!)));
    hist[lum] = hist[lum]! + 1;
    sampleCount++;
  }
  if (sampleCount < 32) return { cutLineMask, hasCutLine: false };

  const targetRank = Math.floor(sampleCount * 0.7);
  let acc = 0;
  let bodyLuma = 0;
  for (let b = 0; b < 256; b++) {
    acc += hist[b]!;
    if (acc >= targetRank) {
      bodyLuma = b;
      break;
    }
  }
  if (bodyLuma < 110) return { cutLineMask, hasCutLine: false };

  const darkCutoff = Math.min(95, bodyLuma - 35);
  const fringeCutoff = Math.min(115, bodyLuma - 22);
  const band = dilateByteMask(baseMask, w, h, radius);
  const lumaAt = (idx: number): number => {
    const o = idx * 4;
    return 0.299 * d[o]! + 0.587 * d[o + 1]! + 0.114 * d[o + 2]!;
  };
  const isDarkPx = (idx: number, cut: number, minA: number): boolean =>
    band[idx]! > 0 && baseMask[idx]! === 0 && d[idx * 4 + 3]! >= minA && lumaAt(idx) <= cut;

  const q = new Int32Array(total);
  let head = 0;
  let tail = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      if (!isDarkPx(idx, darkCutoff, 128)) continue;
      let touchesMask = false;
      for (let dy = -1; dy <= 1 && !touchesMask; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= w) continue;
          if (baseMask[ny * w + nx]! > 0) {
            touchesMask = true;
            break;
          }
        }
      }
      if (touchesMask) {
        cutLineMask[idx] = 255;
        q[tail++] = idx;
      }
    }
  }
  if (tail === 0) return { cutLineMask, hasCutLine: false };

  while (head < tail) {
    const cur = q[head++]!;
    const cx = cur % w;
    const cy = Math.floor(cur / w);
    for (let dy = -1; dy <= 1; dy++) {
      const ny = cy + dy;
      if (ny < 0 || ny >= h) continue;
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const nx = cx + dx;
        if (nx < 0 || nx >= w) continue;
        const nb = ny * w + nx;
        if (cutLineMask[nb]! > 0 || !isDarkPx(nb, darkCutoff, 128)) continue;
        cutLineMask[nb] = 255;
        q[tail++] = nb;
      }
    }
  }

  // 扩展 1px 吞并切口描边外缘半透明暗灰抗锯齿过渡像素
  const fringeDilated = dilateByteMask(cutLineMask, w, h, 1);
  for (let i = 0; i < total; i++) {
    if (cutLineMask[i]! > 0 || fringeDilated[i]! === 0) continue;
    if (isDarkPx(i, fringeCutoff, 64)) cutLineMask[i] = 255;
  }
  return { cutLineMask, hasCutLine: true };
}


export const MAX_SAFE_BLEED_EXPAND_PX = 48;
export const DEFAULT_SAFE_BLEED_EXPAND_PX = 32;
export const MAX_SAFE_BLEED_SMOOTH_WIN = 25;
export const MAX_SAFE_BLEED_AREA_PX = 40_000;
const DEFAULT_SAFE_SMOOTH_PASSES = [13, 7, 5];

/** 离线确定性遮挡补底：基于 EDT 从干净源像素向遮挡区延拓并多尺度平滑，原位保留 lyid。 */
export async function localBleedLayerOp(
  deps: BleedOpsDeps,
  input: LocalBleedLayerInput,
): Promise<{ revId: string; filledPixels: number; state: DecomposeStateView }> {

      const head = await deps.psdDoc.getHead();
      const cw = head.manifest.canvas.width;
      const ch = head.manifest.canvas.height;
      const target = deps.requireLeafNode(head.manifest, input.targetLyid, "本地补底目标图层");
      const targetRgba = await deps.psdDoc.loadLayerRgba(target.lyid, head.revId);

      // 构造画布空间的待补区域掩码：支持 occluderLyids / fillRect / bbox1000 / fillPolygon / maskStrokes 任意组合。
      const hasRect = Boolean(input.fillRect || input.bbox1000);
      const hasPoly = Boolean(input.fillPolygon && input.fillPolygon.length >= 3);
      const hasOcc = Boolean(input.occluderLyids && input.occluderLyids.length > 0);
      const hasStrokes = Boolean(input.maskStrokes && input.maskStrokes.length > 0);
      if (!hasRect && !hasPoly && !hasOcc && !hasStrokes) {
        throw new DecomposeServiceError("localBleedLayer 至少需要 fillRect、bbox1000、fillPolygon、maskStrokes 或 occluderLyids 之一", 400);
      }

      const expandPx = Math.max(1, Math.round(input.expandPx ?? DEFAULT_SAFE_BLEED_EXPAND_PX));
      if (expandPx > MAX_SAFE_BLEED_EXPAND_PX) {
        throw new DecomposeServiceError(
          `localBleedLayer 仅用于 <=${MAX_SAFE_BLEED_EXPAND_PX}px 细缝防漏白（当前 expandPx=${expandPx}），大面积遮挡延拓会产生严重模糊色块，请改用生成式 decompose_inpaint_layer 或 decompose_smart_inpaint(mode="generative")`,
          400,
        );
      }
      const smoothPasses = input.smoothPasses ?? DEFAULT_SAFE_SMOOTH_PASSES;
      for (const win of smoothPasses) {
        if (win > MAX_SAFE_BLEED_SMOOTH_WIN) {
          throw new DecomposeServiceError(
            `localBleedLayer 平滑窗口不能超过 ${MAX_SAFE_BLEED_SMOOTH_WIN}px（当前 ${win}px），大窗口模糊会破坏原画锐度，请改用生成式 decompose_inpaint_layer`,
            400,
          );
        }
      }
      const pad = expandPx + Math.max(16, Math.round(input.erodeSourcePx ?? 6) * 2);
      const reqRect: CanvasRect | null = input.bbox1000
        ? convertBbox1000ToCanvasRect(input.bbox1000, cw, ch)
        : input.fillRect
          ? clampRect(assertRect(input.fillRect, "fillRect"), cw, ch)
          : null;

      let roiX0 = target.left - pad;
      let roiY0 = target.top - pad;
      let roiX1 = target.left + target.width + pad;
      let roiY1 = target.top + target.height + pad;
      if (reqRect) {
        roiX0 = Math.min(roiX0, reqRect.x - 16);
        roiY0 = Math.min(roiY0, reqRect.y - 16);
        roiX1 = Math.max(roiX1, reqRect.x + reqRect.width + 16);
        roiY1 = Math.max(roiY1, reqRect.y + reqRect.height + 16);
      }
      if (hasPoly) {
        for (const [px, py] of input.fillPolygon!) {
          roiX0 = Math.min(roiX0, Math.floor(px) - 16);
          roiY0 = Math.min(roiY0, Math.floor(py) - 16);
          roiX1 = Math.max(roiX1, Math.ceil(px) + 16);
          roiY1 = Math.max(roiY1, Math.ceil(py) + 16);
        }
      }
      if (hasStrokes) {
        const expanded = expandBoundsWithMaskStrokes(input.maskStrokes, { x0: roiX0, y0: roiY0, x1: roiX1, y1: roiY1 });
        roiX0 = expanded.x0;
        roiY0 = expanded.y0;
        roiX1 = expanded.x1;
        roiY1 = expanded.y1;
      }
      const x0 = Math.max(0, roiX0);
      const y0 = Math.max(0, roiY0);
      const rw = Math.min(cw, roiX1) - x0;
      const rh = Math.min(ch, roiY1) - y0;
      if (rw <= 0 || rh <= 0) {
        throw new DecomposeServiceError("本地补底 ROI 与画布无交集", 400);
      }

      const workRgba: RgbaBuffer = { width: rw, height: rh, data: new Uint8ClampedArray(rw * rh * 4) };
      blitRgbaInto(workRgba, targetRgba, target.left - x0, target.top - y0);

      const fillMask = new Uint8Array(rw * rh);
      if (reqRect) {
        const fx0 = Math.max(0, reqRect.x - x0);
        const fy0 = Math.max(0, reqRect.y - y0);
        const fx1 = Math.min(rw, reqRect.x + reqRect.width - x0);
        const fy1 = Math.min(rh, reqRect.y + reqRect.height - y0);
        for (let y = fy0; y < fy1; y++) {
          for (let x = fx0; x < fx1; x++) fillMask[y * rw + x] = 255;
        }
      }
      if (hasPoly) {
        const poly = input.fillPolygon!;
        const inPoly = (px: number, py: number): boolean => {
          let inside = false;
          for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
            const xi = poly[i]![0], yi = poly[i]![1];
            const xj = poly[j]![0], yj = poly[j]![1];
            if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi) inside = !inside;
          }
          return inside;
        };
        for (let y = 0; y < rh; y++) {
          for (let x = 0; x < rw; x++) {
            if (inPoly(x0 + x, y0 + y)) fillMask[y * rw + x] = 255;
          }
        }
      }
      if (hasStrokes) {
        const strokeMask = rasterizeGeometryMask(rw, rh, x0, y0, { maskStrokes: input.maskStrokes });
        if (strokeMask) {
          for (let i = 0; i < strokeMask.length; i++) {
            if (strokeMask[i]) fillMask[i] = 255;
          }
        }
      }
      if (hasOcc) {
        for (const occId of input.occluderLyids!) {
          const occNode = deps.requireLeafNode(head.manifest, occId, "遮挡参考图层");
          const occRgba = await deps.psdDoc.loadLayerRgba(occNode.lyid, head.revId);
          for (let oy = 0; oy < occRgba.height; oy++) {
            const wy = occNode.top + oy - y0;
            if (wy < 0 || wy >= rh) continue;
            for (let ox = 0; ox < occRgba.width; ox++) {
              const wx = occNode.left + ox - x0;
              if (wx < 0 || wx >= rw) continue;
              if (occRgba.data[(oy * occRgba.width + ox) * 4 + 3]! >= 32) {
                fillMask[wy * rw + wx] = 255;
              }
            }
          }
        }
      }

      const filled = computeLocalBleedFill(workRgba, {
        fillMask,
        expandPx,
        erodeSourcePx: input.erodeSourcePx,
        tangentSlope: input.tangentSlope,
        smoothPasses,
        overwriteOpaque: input.overwriteOpaque,
        excludeColor: input.excludeColor,
        edgeFeatherPx: input.edgeFeatherPx,
        fillHoles: input.fillHoles,
      });
      if (filled.filledPixels > MAX_SAFE_BLEED_AREA_PX) {
        throw new DecomposeServiceError(
          `localBleedLayer 待填面积 ${filled.filledPixels}px 超过离线延拓安全上限 (${MAX_SAFE_BLEED_AREA_PX}px)，严禁大面积涂抹，请改用生成式 decompose_inpaint_layer`,
          400,
        );
      }
      if (filled.filledPixels === 0) {
        return { revId: head.revId, filledPixels: 0, state: await deps.inspect() };
      }

      const rev = await deps.psdDoc.applyOps(
        [{ op: "replace_layer_pixels", lyid: target.lyid, pixels: filled.rgba, left: x0, top: y0 }],
        `local-bleed lyid=${target.lyid} (${filled.filledPixels}px)`,
      );
      return { revId: rev.revId, filledPixels: filled.filledPixels, state: await deps.inspect() };

}
