import { join } from "node:path";
import { evaluateProject } from "../../packages/live2d-editor/src/core/eval";
import type { EvaluatedMesh } from "../../packages/live2d-editor/src/core/evalState";
import type { ColorBlend, Live2dProject } from "../../packages/live2d-editor/src/core/model";
import { evaluateClip } from "../../packages/live2d-editor/src/core/motion";
import { decodePngRgba, encodePngRgba, flattenPsdDocLayers, type PsdDocStore, type RgbaBuffer } from "../psd-doc";

export interface StoryboardFrameSpec {
  label: string;
  clipId?: string;
  time?: number;
  params?: Record<string, number>;
  crop?: { x: number; y: number; w: number; h: number };
}

export interface StoryboardRenderOptions {
  /** 每行分镜格数，默认自动取 `Math.ceil(Math.sqrt(frames.length))`。 */
  cols?: number;
  /** 单格正方形边长（像素），默认 512。 */
  cellSize?: number;
  /** 格间边框像素，默认 4。 */
  gap?: number;
  /** 格背景色（直通 RGBA 0..255），默认深石板底色便于检查透明白边/黑边。 */
  background?: readonly [number, number, number, number];
  /** 单源图层模式下直接从 psd-doc 读取内容寻址 Blob。 */
  psdDoc?: PsdDocStore;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function sampleBilinear(tex: RgbaBuffer, u: number, v: number, out: [number, number, number, number]): void {
  // 越界 UV（outerMargin 外扩缓冲或擦边缩框）直接采样为透明，杜绝边缘像素拉伸。
  if (u < 0 || u > 1 || v < 0 || v > 1) {
    out[0] = 0;
    out[1] = 0;
    out[2] = 0;
    out[3] = 0;
    return;
  }
  const tw = tex.width;
  const th = tex.height;
  const data = tex.data;
  // 对齐 WebGL2 GL_LINEAR 像素中心映射：i 号像素中心位于 (i + 0.5) / size，避免跨图集位置迁移产生最高 1px 偏移。
  const fx = Math.max(0, Math.min(tw - 1, u * tw - 0.5));
  const fy = Math.max(0, Math.min(th - 1, v * th - 0.5));
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = x0 + 1 < tw ? x0 + 1 : x0;
  const y1 = y0 + 1 < th ? y0 + 1 : y0;
  const tx = fx - x0;
  const ty = fy - y0;
  const i00 = (y0 * tw + x0) * 4;
  const i10 = (y0 * tw + x1) * 4;
  const i01 = (y1 * tw + x0) * 4;
  const i11 = (y1 * tw + x1) * 4;
  const w00 = (1 - tx) * (1 - ty);
  const w10 = tx * (1 - ty);
  const w01 = (1 - tx) * ty;
  const w11 = tx * ty;
  for (let c = 0; c < 4; c++) {
    out[c] = (data[i00 + c]! * w00 + data[i10 + c]! * w10 + data[i01 + c]! * w01 + data[i11 + c]! * w11) / 255;
  }
}

function blendPixel(
  dstR: number,
  dstG: number,
  dstB: number,
  srcR: number,
  srcG: number,
  srcB: number,
  mode: ColorBlend,
): [number, number, number] {
  switch (mode) {
    case "ADD":
    case "ADD_PREMULTIPLIED":
    case "ADD_GLOW":
      return [Math.min(1, dstR + srcR), Math.min(1, dstG + srcG), Math.min(1, dstB + srcB)];
    case "MULTIPLY":
    case "MULTIPLY_PREMULTIPLIED":
      return [dstR * srcR, dstG * srcG, dstB * srcB];
    case "SCREEN":
      return [1 - (1 - dstR) * (1 - srcR), 1 - (1 - dstG) * (1 - srcG), 1 - (1 - dstB) * (1 - srcB)];
    default:
      return [srcR, srcG, srcB];
  }
}

function rasterizeMeshTriangles(
  buf: Float32Array,
  maskBuf: Float32Array | null,
  width: number,
  height: number,
  mesh: EvaluatedMesh,
  indices: readonly number[],
  uvs: readonly number[],
  tex: RgbaBuffer,
  mapX: (wx: number) => number,
  mapY: (wy: number) => number,
  invertMask: boolean,
  isMaskPass: boolean,
): void {
  const pos = mesh.positions;
  const sample: [number, number, number, number] = [0, 0, 0, 0];
  const mulR = mesh.multiply.red;
  const mulG = mesh.multiply.green;
  const mulB = mesh.multiply.blue;
  const scrR = mesh.screen.red;
  const scrG = mesh.screen.green;
  const scrB = mesh.screen.blue;

  for (let i = 0; i + 2 < indices.length; i += 3) {
    const a = indices[i]!;
    const b = indices[i + 1]!;
    const c = indices[i + 2]!;
    const ax = mapX(pos[a * 2]!);
    const ay = mapY(pos[a * 2 + 1]!);
    const bx = mapX(pos[b * 2]!);
    const by = mapY(pos[b * 2 + 1]!);
    const cx = mapX(pos[c * 2]!);
    const cy = mapY(pos[c * 2 + 1]!);
    const denom = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
    if (Math.abs(denom) < 1e-6) continue;
    const invD = 1 / denom;

    const minX = Math.max(0, Math.floor(Math.min(ax, bx, cx)));
    const maxX = Math.min(width - 1, Math.ceil(Math.max(ax, bx, cx)));
    const minY = Math.max(0, Math.floor(Math.min(ay, by, cy)));
    const maxY = Math.min(height - 1, Math.ceil(Math.max(ay, by, cy)));

    const au = uvs[a * 2] ?? 0;
    const av = uvs[a * 2 + 1] ?? 0;
    const bu = uvs[b * 2] ?? 0;
    const bv = uvs[b * 2 + 1] ?? 0;
    const cu = uvs[c * 2] ?? 0;
    const cv = uvs[c * 2 + 1] ?? 0;

    for (let py = minY; py <= maxY; py++) {
      const sy = py + 0.5;
      for (let px = minX; px <= maxX; px++) {
        const sx = px + 0.5;
        const w0 = ((by - cy) * (sx - cx) + (cx - bx) * (sy - cy)) * invD;
        const w1 = ((cy - ay) * (sx - cx) + (ax - cx) * (sy - cy)) * invD;
        const w2 = 1 - w0 - w1;
        if (w0 < -1e-4 || w1 < -1e-4 || w2 < -1e-4) continue;

        const u = w0 * au + w1 * bu + w2 * cu;
        const v = w0 * av + w1 * bv + w2 * cv;
        sampleBilinear(tex, u, v, sample);
        const alpha = sample[3] * mesh.opacity;
        if (alpha <= 0.002) continue;
        const pIdx = py * width + px;

        if (isMaskPass) {
          if (maskBuf) maskBuf[pIdx] = Math.min(1, maskBuf[pIdx]! + alpha);
          continue;
        }

        let effAlpha = alpha;
        if (maskBuf) {
          const m = maskBuf[pIdx]!;
          effAlpha *= invertMask ? 1 - m : m;
          if (effAlpha <= 0.002) continue;
        }

        const sr = clamp01(sample[0] * mulR + scrR * (1 - sample[0] * mulR));
        const sg = clamp01(sample[1] * mulG + scrG * (1 - sample[1] * mulG));
        const sb = clamp01(sample[2] * mulB + scrB * (1 - sample[2] * mulB));
        const dOff = pIdx * 4;
        const da = buf[dOff + 3]!;
        const dr = buf[dOff]!;
        const dg = buf[dOff + 1]!;
        const db = buf[dOff + 2]!;
        const [br, bg, bb] = blendPixel(dr, dg, db, sr, sg, sb, mesh.blend);
        const outA = effAlpha + da * (1 - effAlpha);
        if (outA > 1e-5) {
          buf[dOff] = (br * effAlpha + dr * da * (1 - effAlpha)) / outA;
          buf[dOff + 1] = (bg * effAlpha + dg * da * (1 - effAlpha)) / outA;
          buf[dOff + 2] = (bb * effAlpha + db * da * (1 - effAlpha)) / outA;
          buf[dOff + 3] = outA;
        }
      }
    }
  }
}

/**
 * 纯 TypeScript 离线渲染多帧分镜 PNG（支持 `maskedBy`/`invertMask` 与常用混合模式）。
 * 供画师与 AI 建模完成后无需启动浏览器即可快速肉眼检验表情、遮罩与大动态撕裂问题。
 */
export async function renderProjectStoryboard(
  project: Live2dProject,
  imagesDir: string,
  frames: readonly StoryboardFrameSpec[],
  opts: StoryboardRenderOptions = {},
): Promise<Uint8Array> {
  if (frames.length === 0) throw new Error("renderProjectStoryboard 至少需要 1 个分镜帧");
  const cols = Math.max(1, Math.round(opts.cols ?? Math.ceil(Math.sqrt(frames.length))));
  const rows = Math.ceil(frames.length / cols);
  const cellSize = Math.max(128, Math.round(opts.cellSize ?? 512));
  const gap = Math.max(0, Math.round(opts.gap ?? 4));
  const bg = opts.background ?? [24, 28, 38, 255];

  const pageTextures = new Map<number, RgbaBuffer>();
  const tileTextures = new Map<string, RgbaBuffer>();
  const usesAtlas = project.textures.uvsAddressPages && project.textures.pages.length > 0;
  if (usesAtlas) {
    for (let i = 0; i < project.textures.pages.length; i++) {
      const p = project.textures.pages[i]!;
      const rel = (p.pngFile ?? `page-${i}.png`).replace(/^images\//i, "");
      const bytes = await Bun.file(join(imagesDir, rel)).bytes();
      pageTextures.set(i, await decodePngRgba(bytes));
    }
  } else if (opts.psdDoc && (await opts.psdDoc.exists())) {
    const head = await opts.psdDoc.getHead();
    const byLyid = new Map(flattenPsdDocLayers(head.manifest, { includeHidden: true }).map((l) => [l.lyid, l]));
    const blobCache = new Map<string, RgbaBuffer>();
    const loadBlob = async (hash: string) => {
      const hit = blobCache.get(hash);
      if (hit) return hit;
      const buf = await opts.psdDoc!.blobs.getRgba(hash);
      blobCache.set(hash, buf);
      return buf;
    };
    const assetsArr = Array.isArray(project.assets) ? project.assets : [];
    for (const a of assetsArr) {
      const hash = a.blobHash ?? (typeof a.lyid === "number" ? byLyid.get(a.lyid)?.blobHash : undefined);
      if (!hash) continue;
      const buf = await loadBlob(hash);
      tileTextures.set(a.assetId, buf);
      if (a.filename) tileTextures.set(a.filename, buf);
    }
    for (const m of project.meshes) {
      if (!m.tile || tileTextures.has(m.tile)) continue;
      const match = /^lyid_(\d+)_/i.exec(m.tile) ?? (typeof m.userData === "string" ? /psdLyid:(\d+)/.exec(m.userData) : null);
      if (!match) continue;
      const layer = byLyid.get(Number(match[1]));
      if (layer) tileTextures.set(m.tile, await loadBlob(layer.blobHash));
    }
  }
  const resolveTex = (em: EvaluatedMesh): RgbaBuffer | undefined => {
    if (em.tile && tileTextures.has(em.tile)) return tileTextures.get(em.tile);
    if (em.page >= 0 && pageTextures.has(em.page)) return pageTextures.get(em.page);
    return undefined;
  };

  const outW = cols * cellSize + (cols + 1) * gap;
  const outH = rows * cellSize + (rows + 1) * gap;
  const sheet = new Uint8ClampedArray(outW * outH * 4);
  for (let i = 0; i < outW * outH; i++) {
    sheet[i * 4] = bg[0];
    sheet[i * 4 + 1] = bg[1];
    sheet[i * 4 + 2] = bg[2];
    sheet[i * 4 + 3] = bg[3];
  }

  const meshById = new Map(project.meshes.map((m) => [m.id, m]));
  const baseDefaults: Record<string, number> = {};
  for (const p of project.parameters) baseDefaults[p.id] = p.default;

  const cellBuf = new Float32Array(cellSize * cellSize * 4);
  const maskBuf = new Float32Array(cellSize * cellSize);

  for (let fIdx = 0; fIdx < frames.length; fIdx++) {
    const spec = frames[fIdx]!;
    let params = { ...baseDefaults, ...(spec.params ?? {}) };
    let modelOpacity: number | undefined;
    let partOpacities: Record<string, number> | undefined;
    if (spec.clipId) {
      const clip = project.clips.find((c) => c.id === spec.clipId || c.name === spec.clipId);
      if (clip) {
        const ev = evaluateClip(clip, spec.time ?? 0, params, 1, { roles: project.parameterRoles });
        params = ev.parameters;
        if (ev.modelOpacity !== null) modelOpacity = ev.modelOpacity;
        if (Object.keys(ev.partOpacity).length > 0) partOpacities = ev.partOpacity;
      }
    }
    const scene = evaluateProject(project, params, { modelOpacity, partOpacities, bypassCache: true });

    const crop = spec.crop ?? { x: 0, y: 0, w: project.canvas.width, h: project.canvas.height };
    const scale = Math.min(cellSize / Math.max(1, crop.w), cellSize / Math.max(1, crop.h));
    const padX = (cellSize - crop.w * scale) * 0.5;
    const padY = (cellSize - crop.h * scale) * 0.5;
    const mapX = (wx: number) => (wx - crop.x) * scale + padX;
    const mapY = (wy: number) => (wy - crop.y) * scale + padY;

    for (let i = 0; i < cellSize * cellSize; i++) {
      cellBuf[i * 4] = bg[0] / 255;
      cellBuf[i * 4 + 1] = bg[1] / 255;
      cellBuf[i * 4 + 2] = bg[2] / 255;
      cellBuf[i * 4 + 3] = bg[3] / 255;
    }

    for (const em of scene.orderedMeshes) {
      if (!em.visible || em.opacity <= 0.002) continue;
      const src = meshById.get(em.id);
      const tex = resolveTex(em);
      if (!src?.geometry || !tex) continue;

      let activeMask: Float32Array | null = null;
      if (em.maskedBy.length > 0) {
        maskBuf.fill(0);
        for (const mId of em.maskedBy) {
          const mEval = scene.meshes[mId];
          const mSrc = meshById.get(mId);
          const mTex = mEval ? resolveTex(mEval) : undefined;
          if (!mEval || !mSrc?.geometry || !mTex) continue;
          rasterizeMeshTriangles(
            cellBuf,
            maskBuf,
            cellSize,
            cellSize,
            mEval,
            mSrc.geometry.indices,
            mSrc.geometry.uvs,
            mTex,
            mapX,
            mapY,
            false,
            true,
          );
        }
        activeMask = maskBuf;
      }

      rasterizeMeshTriangles(
        cellBuf,
        activeMask,
        cellSize,
        cellSize,
        em,
        src.geometry.indices,
        src.geometry.uvs,
        tex,
        mapX,
        mapY,
        em.invertMask,
        false,
      );
    }

    const col = fIdx % cols;
    const row = Math.floor(fIdx / cols);
    const dstX = gap + col * (cellSize + gap);
    const dstY = gap + row * (cellSize + gap);
    for (let y = 0; y < cellSize; y++) {
      for (let x = 0; x < cellSize; x++) {
        const sOff = (y * cellSize + x) * 4;
        const dOff = ((dstY + y) * outW + (dstX + x)) * 4;
        sheet[dOff] = Math.round(clamp01(cellBuf[sOff]!) * 255);
        sheet[dOff + 1] = Math.round(clamp01(cellBuf[sOff + 1]!) * 255);
        sheet[dOff + 2] = Math.round(clamp01(cellBuf[sOff + 2]!) * 255);
        sheet[dOff + 3] = Math.round(clamp01(cellBuf[sOff + 3]!) * 255);
      }
    }
  }

  return encodePngRgba({ width: outW, height: outH, data: sheet });
}
