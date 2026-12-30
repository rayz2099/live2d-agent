/**
 * WebGL2 资源编译、程序链接、离屏目标尺寸管理与包围盒裁剪工具。
 *
 * 从 gl.ts 拆分以控制单文件长度。
 */

import type { EvaluatedMesh } from '../core/eval';
import type { AlphaBlend, ColorBlend } from '../core/model';

export interface TextureEntry {
  bitmap: ImageBitmap | HTMLImageElement | HTMLCanvasElement;
  version: number;
  key?: string;
}

export interface TextureSource {
  get(key: string): TextureEntry | null;
}

export interface CameraView {
  /** 视口中心对应的画布世界坐标（y 向下）。 */
  x: number;
  y: number;
  /** 每画布像素对应的设备像素数。 */
  scale: number;
  /** 目标画布设备像素尺寸。 */
  width: number;
  height: number;
  flip?: boolean;
}

export type RGBA = [number, number, number, number];

export interface RenderOptions {
  clear?: RGBA | false;
  maskThreshold?: number;
  clippingEnabled?: boolean;
}

export interface GhostRenderOptions {
  color?: RGBA;
  opacity?: number;
  clippingEnabled?: boolean;
}

export interface ProgramHandle {
  program: WebGLProgram;
  loc: Record<string, WebGLUniformLocation | null>;
}

export interface MeshGpuBuffers {
  uvBuffer: WebGLBuffer;
  indexBuffer: WebGLBuffer;
  uvRef: readonly number[] | null;
  uvLen: number;
  indexRef: readonly number[] | null;
  indexCount: number;
}

export interface LayerTarget {
  texture: WebGLTexture;
  framebuffer: WebGLFramebuffer;
  used: [number, number, number, number] | null;
  partId: string;
}

export interface CachedTexture {
  tex: WebGLTexture;
  version: number;
  w: number;
  h: number;
}

const UNIFORM_NAMES = [
  'uView',
  'uTex',
  'uMultiply',
  'uScreen',
  'uOpacity',
  'uMaskThreshold',
  'uMaskTex',
  'uMaskMode',
  'uFlatColor',
  'uLayer',
  'uLayerSize',
  'uDestination',
  'uTargetSize',
  'uColorBlend',
  'uAlphaBlend',
];

/** 判断混合组合能否走硬件固定管线（其余组合必须读取 destination 像素）。 */
export function isFixedFunction(blend: ColorBlend, alphaBlend: AlphaBlend): boolean {
  return (
    blend === 'ADD_PREMULTIPLIED' ||
    blend === 'MULTIPLY_PREMULTIPLIED' ||
    (blend === 'NORMAL' && alphaBlend === 'OVER')
  );
}

export function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  src: string,
): WebGLShader {
  const sh = gl.createShader(type);
  if (!sh) throw new Error('无法创建 WebGL2 着色器对象');
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh) ?? 'unknown';
    gl.deleteShader(sh);
    throw new Error(`着色器编译失败: ${log}`);
  }
  return sh;
}

export function linkProgram(
  gl: WebGL2RenderingContext,
  vsSrc: string,
  fsSrc: string,
): ProgramHandle {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const prog = gl.createProgram();
  if (!prog) throw new Error('无法创建 WebGL2 Program');
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog) ?? 'unknown';
    gl.deleteProgram(prog);
    throw new Error(`着色器链接失败: ${log}`);
  }
  const loc: Record<string, WebGLUniformLocation | null> = {};
  for (let i = 0; i < UNIFORM_NAMES.length; i++) {
    const name = UNIFORM_NAMES[i]!;
    loc[name] = gl.getUniformLocation(prog, name);
  }
  gl.useProgram(prog);
  if (loc.uTex) gl.uniform1i(loc.uTex, 0);
  if (loc.uLayer) gl.uniform1i(loc.uLayer, 0);
  if (loc.uDestination) gl.uniform1i(loc.uDestination, 1);
  if (loc.uMaskTex) gl.uniform1i(loc.uMaskTex, 2);
  return { program: prog, loc };
}

export function createTargetTexture(gl: WebGL2RenderingContext): WebGLTexture {
  const tex = gl.createTexture();
  if (!tex) throw new Error('无法创建目标纹理');
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return tex;
}

export function computeMeshScissorRect(
  mesh: EvaluatedMesh,
  transform: [number, number, number, number],
  w: number,
  h: number,
): [number, number, number, number] | null {
  const v = mesh.positions;
  if (v.length === 0) return null;
  const [sx, sy, ox, oy] = transform;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (let i = 0; i < v.length; i += 2) {
    const px = v[i]!;
    const py = v[i + 1]!;
    if (!Number.isFinite(px) || !Number.isFinite(py)) return [0, 0, w, h];
    if (px < x0) x0 = px;
    if (px > x1) x1 = px;
    if (py < y0) y0 = py;
    if (py > y1) y1 = py;
  }
  const ax = ((x0 * sx + ox + 1) * 0.5) * w;
  const bx = ((x1 * sx + ox + 1) * 0.5) * w;
  const ay = ((y0 * sy + oy + 1) * 0.5) * h;
  const by = ((y1 * sy + oy + 1) * 0.5) * h;
  const rx0 = Math.max(0, Math.floor(Math.min(ax, bx)) - 1);
  const ry0 = Math.max(0, Math.floor(Math.min(ay, by)) - 1);
  const rx1 = Math.min(w, Math.ceil(Math.max(ax, bx)) + 1);
  const ry1 = Math.min(h, Math.ceil(Math.max(ay, by)) + 1);
  return rx0 < rx1 && ry0 < ry1 ? [rx0, ry0, rx1, ry1] : null;
}

export function applyFixedBlend(gl: WebGL2RenderingContext, mode: ColorBlend): void {
  gl.enable(gl.BLEND);
  if (mode === 'ADD_PREMULTIPLIED') {
    gl.blendFuncSeparate(gl.ONE, gl.ONE, gl.ZERO, gl.ONE);
  } else if (mode === 'MULTIPLY_PREMULTIPLIED') {
    gl.blendFuncSeparate(gl.DST_COLOR, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE);
  } else {
    gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }
}

export function touchRect(
  target: { used: [number, number, number, number] | null },
  r: [number, number, number, number],
): void {
  const u = target.used;
  if (!u) target.used = [...r];
  else {
    target.used = [
      Math.min(u[0], r[0]),
      Math.min(u[1], r[1]),
      Math.max(u[2], r[2]),
      Math.max(u[3], r[3]),
    ];
  }
}

export function createLayerTarget(
  gl: WebGL2RenderingContext,
  width: number,
  height: number,
  depthStencil: WebGLRenderbuffer,
): LayerTarget | null {
  const texture = createTargetTexture(gl);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  const framebuffer = gl.createFramebuffer();
  if (!framebuffer) {
    gl.deleteTexture(texture);
    return null;
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
  gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.RENDERBUFFER, depthStencil);
  const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  if (!ok) {
    gl.deleteFramebuffer(framebuffer);
    gl.deleteTexture(texture);
    return null;
  }
  return { texture, framebuffer, used: null, partId: '' };
}

export function uploadPremultipliedTexture(
  gl: WebGL2RenderingContext,
  tex: WebGLTexture,
  bitmap: ImageBitmap | HTMLImageElement | HTMLCanvasElement,
): void {
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
}
