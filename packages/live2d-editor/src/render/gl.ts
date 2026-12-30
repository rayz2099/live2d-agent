/**
 * WebGL2 实时渲染器（对齐 vendor/psd2live/targets/web/p2l.js 预乘合成语义）。
 *
 * - 支持全部 18 种颜色混合与 5 种 Alpha 混合模式。
 * - NORMAL+OVER、ADD_PREMULTIPLIED、MULTIPLY_PREMULTIPLIED 走硬件混合快速路径。
 * - 其余组合通过 copyTexSubImage2D 拷贝包围盒内的下层像素至 uDestination 纹理并在着色器中合成，避免反馈环。
 * - 嵌套 ISOLATED 组使用按深度惰性分配的离屏 FBO 栈；蒙版通过独立 RGBA8 离屏纹理实现抗锯齿软 Alpha 裁切。
 */

import type { EvaluatedMesh, EvaluatedPart, EvaluatedScene } from '../core/eval';
import { alphaBlendIndex, colorBlendIndex } from '../core/model';
import {
  applyFixedBlend,
  computeMeshScissorRect,
  createLayerTarget,
  createTargetTexture,
  isFixedFunction,
  linkProgram,
  touchRect,
  uploadPremultipliedTexture,
} from './glResources';
import type {
  CachedTexture,
  CameraView,
  GhostRenderOptions,
  LayerTarget,
  MeshGpuBuffers,
  ProgramHandle,
  RGBA,
  RenderOptions,
  TextureEntry,
  TextureSource,
} from './glResources';
import { MESH_VS, QUAD_VS, buildGroupFs, buildMeshFs } from './shaders';

export type {
  CachedTexture,
  CameraView,
  GhostRenderOptions,
  RGBA,
  RenderOptions,
  TextureEntry,
  TextureSource,
};

export class GLRenderer {
  readonly gl: WebGL2RenderingContext;
  source: TextureSource | null = null;
  private programs: Record<'mesh' | 'meshComposite' | 'group' | 'groupComposite', ProgramHandle>;
  private current: ProgramHandle | null = null;
  private positionBuffer: WebGLBuffer;
  private quadBuffer: WebGLBuffer;
  private meshBuffers = new Map<string, MeshGpuBuffers>();
  private textures = new Map<string, CachedTexture>();
  private destination: WebGLTexture;
  private maskTexture: WebGLTexture;
  private maskFramebuffer: WebGLFramebuffer;
  private depthStencil: WebGLRenderbuffer;
  private layers: LayerTarget[] = [];
  private targetWidth = 0;
  private targetHeight = 0;
  private isolation = true;
  private transform: [number, number, number, number] = [1, 1, 0, 0];
  private posScratch = new Float32Array(0);
  private posBufCapacity = 0;
  private lastViewKey = '';

  constructor(
    canvas: HTMLCanvasElement,
    opts: { alpha?: boolean; preserveDrawingBuffer?: boolean } = {},
  ) {
    const gl = canvas.getContext('webgl2', {
      alpha: opts.alpha ?? true,
      antialias: true,
      stencil: true,
      premultipliedAlpha: true,
      preserveDrawingBuffer: opts.preserveDrawingBuffer ?? false,
      // 桌面端双显卡设备优先调度独显，保证高面数 Live2D 网格变形帧率稳定。
      powerPreference: 'high-performance',
    });
    if (!gl) throw new Error('当前环境不支持 WebGL2');
    this.gl = gl;
    this.programs = {
      mesh: linkProgram(gl, MESH_VS, buildMeshFs(false)),
      meshComposite: linkProgram(gl, MESH_VS, buildMeshFs(true)),
      group: linkProgram(gl, QUAD_VS, buildGroupFs(false)),
      groupComposite: linkProgram(gl, QUAD_VS, buildGroupFs(true)),
    };
    const posBuf = gl.createBuffer();
    const quadBuf = gl.createBuffer();
    const ds = gl.createRenderbuffer();
    if (!posBuf || !quadBuf || !ds) throw new Error('无法分配 WebGL2 缓冲资源');
    this.positionBuffer = posBuf;
    this.quadBuffer = quadBuf;
    this.depthStencil = ds;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    this.destination = createTargetTexture(gl);
    this.maskTexture = createTargetTexture(gl);
    const maskFb = gl.createFramebuffer();
    if (!maskFb) throw new Error('无法分配 WebGL2 遮罩帧缓冲');
    this.maskFramebuffer = maskFb;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.maskFramebuffer);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.maskTexture, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  private ensureTargets(w: number, h: number): void {
    if (this.targetWidth === w && this.targetHeight === h) return;
    const gl = this.gl;
    this.targetWidth = w;
    this.targetHeight = h;
    const resizeTex = (tex: WebGLTexture): void => {
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    };
    resizeTex(this.destination);
    resizeTex(this.maskTexture);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.maskFramebuffer);
    const maskStatus = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (maskStatus !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error(`WebGL2 软遮罩 FBO 不完整（status=0x${maskStatus.toString(16)}）`);
    }
    gl.bindRenderbuffer(gl.RENDERBUFFER, this.depthStencil);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_STENCIL, w, h);
    for (let i = 0; i < this.layers.length; i++) {
      resizeTex(this.layers[i]!.texture);
      this.layers[i]!.used = null;
    }
  }

  private acquireLayer(depth: number, partId: string): LayerTarget | null {
    if (!this.isolation) return null;
    while (this.layers.length <= depth) {
      const layer = createLayerTarget(this.gl, this.targetWidth, this.targetHeight, this.depthStencil);
      if (!layer) {
        this.isolation = false;
        return null;
      }
      this.layers.push(layer);
    }
    const layer = this.layers[depth]!;
    layer.partId = partId;
    return layer;
  }

  /** 按键获取或按预乘 Alpha 上传 GL 纹理；缺失时返回 null 并清理旧缓存。 */
  getTexture(key: string): CachedTexture | null {
    const src = this.source?.get(key);
    if (!src) {
      const old = this.textures.get(key);
      if (old) {
        this.gl.deleteTexture(old.tex);
        this.textures.delete(key);
      }
      return null;
    }
    const cacheKey = src.key ?? key;
    const hit = this.textures.get(cacheKey);
    if (hit && hit.version === src.version) return hit;
    const tex = hit?.tex ?? this.gl.createTexture();
    if (!tex) throw new Error('无法创建 WebGL2 纹理');
    uploadPremultipliedTexture(this.gl, tex, src.bitmap);
    const entry: CachedTexture = { tex, version: src.version, w: src.bitmap.width, h: src.bitmap.height };
    this.textures.set(cacheKey, entry);
    return entry;
  }

  private resolveMeshTexture(mesh: EvaluatedMesh, scene: EvaluatedScene): CachedTexture | null {
    if (!this.source) return null;
    const target = mesh.textureSource ? scene.meshes[mesh.textureSource] ?? mesh : mesh;
    const candidates: string[] = [];
    if (target.tile !== null) candidates.push(target.tile);
    if (target.page >= 0) candidates.push(`page-${target.page}`, `page:${target.page}`);
    candidates.push(target.id);
    for (let i = 0; i < candidates.length; i++) {
      const tex = this.getTexture(candidates[i]!);
      if (tex) return tex;
    }
    return null;
  }

  private ensureMeshBuffers(mesh: EvaluatedMesh): MeshGpuBuffers {
    const gl = this.gl;
    let buf = this.meshBuffers.get(mesh.id);
    if (!buf) {
      const uvBuffer = gl.createBuffer();
      const indexBuffer = gl.createBuffer();
      if (!uvBuffer || !indexBuffer) throw new Error('无法分配网格缓冲');
      buf = { uvBuffer, indexBuffer, uvRef: null, uvLen: 0, indexRef: null, indexCount: 0 };
      this.meshBuffers.set(mesh.id, buf);
    }
    // 仅在 UV 或索引引用/长度变化时上传 GPU，消除每帧数百次静态 bufferData 拷贝。
    if (buf.uvRef !== mesh.uvs || buf.uvLen !== mesh.uvs.length) {
      gl.bindBuffer(gl.ARRAY_BUFFER, buf.uvBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(mesh.uvs), gl.STATIC_DRAW);
      buf.uvRef = mesh.uvs;
      buf.uvLen = mesh.uvs.length;
    }
    if (buf.indexRef !== mesh.indices || buf.indexCount !== mesh.indices.length) {
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, buf.indexBuffer);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint32Array(mesh.indices), gl.STATIC_DRAW);
      buf.indexRef = mesh.indices;
      buf.indexCount = mesh.indices.length;
    }
    return buf;
  }

  private use(name: 'mesh' | 'meshComposite' | 'group' | 'groupComposite'): Record<string, WebGLUniformLocation | null> {
    const p = this.programs[name];
    if (this.current !== p) {
      this.gl.useProgram(p.program);
      this.current = p;
    }
    return p.loc;
  }

  private setupView(cam: CameraView): void {
    const gl = this.gl;
    const w = Math.max(1, Math.round(cam.width));
    const h = Math.max(1, Math.round(cam.height));
    this.ensureTargets(w, h);
    const sx = ((cam.flip ? -2 : 2) * cam.scale) / w;
    const sy = (-2 * cam.scale) / h;
    const ox = -cam.x * sx;
    const oy = -cam.y * sy;
    const viewKey = `${w}:${h}:${sx}:${sy}:${ox}:${oy}`;
    if (this.lastViewKey === viewKey) return;
    this.lastViewKey = viewKey;
    this.transform = [sx, sy, ox, oy];
    for (const p of Object.values(this.programs)) {
      gl.useProgram(p.program);
      if (p.loc.uView) gl.uniform4f(p.loc.uView, sx, sy, ox, oy);
      if (p.loc.uTargetSize) gl.uniform2f(p.loc.uTargetSize, w, h);
      if (p.loc.uLayerSize) gl.uniform2f(p.loc.uLayerSize, w, h);
    }
    this.current = null;
  }

  private applyScissor(r: [number, number, number, number]): void {
    this.gl.scissor(r[0], r[1], r[2] - r[0], r[3] - r[1]);
  }

  private copyDestination(r: [number, number, number, number]): void {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.destination);
    gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, r[0], r[1], r[0], r[1], r[2] - r[0], r[3] - r[1]);
    gl.activeTexture(gl.TEXTURE0);
  }

  private drawMeshRaw(
    mesh: EvaluatedMesh,
    tex: CachedTexture,
    opacity: number,
    maskThreshold: number,
    flatColor: RGBA,
  ): void {
    const gl = this.gl;
    const loc = this.current!.loc;
    const bufs = this.ensureMeshBuffers(mesh);
    const posLen = mesh.positions.length;
    if (this.posScratch.length < posLen) {
      let nextCap = Math.max(256, this.posScratch.length);
      while (nextCap < posLen) nextCap *= 2;
      this.posScratch = new Float32Array(nextCap);
    }
    for (let i = 0; i < posLen; i++) this.posScratch[i] = mesh.positions[i]!;
    const view = this.posScratch.subarray(0, posLen);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.positionBuffer);
    if (this.posBufCapacity < posLen) {
      gl.bufferData(gl.ARRAY_BUFFER, this.posScratch.byteLength, gl.STREAM_DRAW);
      this.posBufCapacity = this.posScratch.length;
    }
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, view);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, bufs.uvBuffer);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, bufs.indexBuffer);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex.tex);
    if (loc.uOpacity) gl.uniform1f(loc.uOpacity, opacity);
    if (loc.uMaskThreshold) gl.uniform1f(loc.uMaskThreshold, maskThreshold);
    if (loc.uFlatColor) gl.uniform4f(loc.uFlatColor, ...flatColor);
    gl.drawElements(gl.TRIANGLES, bufs.indexCount, gl.UNSIGNED_INT, 0);
  }

  /** 将所有遮罩网格的真实抗锯齿 Alpha 渲染至独立离屏纹理，替代 1-bit Stencil 硬锯齿裁切。 */
  private renderSoftMask(
    scene: EvaluatedScene,
    maskIds: readonly string[],
    r: [number, number, number, number],
    returnFb: WebGLFramebuffer | null,
  ): void {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.maskFramebuffer);
    // 显式解除 TEXTURE2 绑定，避免 maskTexture 同时挂在当前绘制 FBO 与采样器 uMaskTex 触发反馈环告警。
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE0);
    this.applyScissor(r);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.disable(gl.STENCIL_TEST);
    gl.disable(gl.CULL_FACE);
    gl.enable(gl.BLEND);
    // 多遮罩联合取覆盖并集：alpha_out = a_s + a_d * (1 - a_s)。
    gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    const loc = this.use('mesh');
    if (loc.uMaskMode) gl.uniform1i(loc.uMaskMode, 0);
    if (loc.uMultiply) gl.uniform3f(loc.uMultiply, 1, 1, 1);
    if (loc.uScreen) gl.uniform3f(loc.uScreen, 0, 0, 0);
    for (let i = 0; i < maskIds.length; i++) {
      const m = scene.meshes[maskIds[i]!];
      if (!m || !m.visible || m.indices.length === 0) continue;
      const tex = this.resolveMeshTexture(m, scene);
      if (tex) this.drawMeshRaw(m, tex, 1, 0, [0, 0, 0, 0]);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, returnFb);
  }

  private bindMaskUniforms(loc: Record<string, WebGLUniformLocation | null>, hasMask: boolean, inverted: boolean): void {
    const gl = this.gl;
    if (loc.uTargetSize) gl.uniform2f(loc.uTargetSize, this.targetWidth, this.targetHeight);
    if (loc.uMaskMode) gl.uniform1i(loc.uMaskMode, hasMask ? (inverted ? -1 : 1) : 0);
    if (hasMask) {
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, this.maskTexture);
      gl.activeTexture(gl.TEXTURE0);
    } else {
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.activeTexture(gl.TEXTURE0);
    }
  }

  private compositeGroup(
    scene: EvaluatedScene,
    layer: LayerTarget,
    parent: { framebuffer: WebGLFramebuffer | null; used: [number, number, number, number] | null },
    part: EvaluatedPart,
    clippingEnabled: boolean,
    maskThreshold: number,
  ): void {
    const r = layer.used;
    if (!r || !(part.opacity > 0)) return;
    const gl = this.gl;
    gl.disable(gl.CULL_FACE);
    const hasMask = clippingEnabled && part.maskedBy.length > 0;
    if (hasMask) this.renderSoftMask(scene, part.maskedBy, r, parent.framebuffer);
    this.applyScissor(r);
    const fixed = isFixedFunction(part.blend, part.alphaBlend);
    let loc: Record<string, WebGLUniformLocation | null>;
    if (fixed) {
      loc = this.use('group');
      applyFixedBlend(gl, part.blend);
    } else {
      this.copyDestination(r);
      loc = this.use('groupComposite');
      gl.disable(gl.BLEND);
      if (loc.uColorBlend) gl.uniform1i(loc.uColorBlend, colorBlendIndex(part.blend));
      if (loc.uAlphaBlend) gl.uniform1i(loc.uAlphaBlend, alphaBlendIndex(part.alphaBlend));
    }
    this.bindMaskUniforms(loc, hasMask, part.invertMask);
    if (loc.uOpacity) gl.uniform1f(loc.uOpacity, Math.min(part.opacity, 1));
    if (loc.uMultiply) gl.uniform3f(loc.uMultiply, part.multiply.red, part.multiply.green, part.multiply.blue);
    if (loc.uScreen) gl.uniform3f(loc.uScreen, part.screen.red, part.screen.green, part.screen.blue);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, layer.texture);
    gl.disableVertexAttribArray(1);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    touchRect(parent, r);
  }

  /** 渲染完整的 EvaluatedScene。 */
  renderScene(scene: EvaluatedScene, cam: CameraView, opts: RenderOptions = {}): void {
    const gl = this.gl;
    this.setupView(cam);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.targetWidth, this.targetHeight);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.STENCIL_TEST);
    gl.colorMask(true, true, true, true);
    if (opts.clear !== false) {
      const c = opts.clear ?? [0, 0, 0, 0];
      gl.clearColor(c[0], c[1], c[2], c[3]);
      gl.stencilMask(0xff);
      gl.clearStencil(0);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
    }
    const clippingEnabled = opts.clippingEnabled !== false;
    const maskThreshold = opts.maskThreshold ?? 0.5;
    // Live2D 画布 Y 向下静态网格经 Y 翻转投影后正面为 CW；水平镜像时翻回 CCW，对齐 psd2live。
    gl.frontFace(cam.flip ? gl.CCW : gl.CW);
    gl.cullFace(gl.BACK);
    gl.enable(gl.SCISSOR_TEST);

    const stack: {
      framebuffer: WebGLFramebuffer | null;
      used: [number, number, number, number] | null;
      pass?: boolean;
      layer?: LayerTarget;
    }[] = [{ framebuffer: null, used: null }];

    for (let i = 0; i < scene.renderCommands.length; i++) {
      const cmd = scene.renderCommands[i]!;
      const top = stack[stack.length - 1]!;
      if (cmd.kind === 'openGroup') {
        const layer = this.acquireLayer(stack.length - 1, cmd.partId);
        if (!layer) {
          stack.push({ framebuffer: top.framebuffer, used: top.used, pass: true });
          continue;
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, layer.framebuffer);
        if (layer.used) {
          this.applyScissor(layer.used);
          gl.clearColor(0, 0, 0, 0);
          gl.clear(gl.COLOR_BUFFER_BIT);
        }
        layer.used = null;
        stack.push({ framebuffer: layer.framebuffer, used: null, layer });
      } else if (cmd.kind === 'closeGroup') {
        if (stack.length <= 1) continue;
        const popped = stack.pop()!;
        const parent = stack[stack.length - 1]!;
        if (popped.pass || !popped.layer) {
          parent.used = popped.used;
          continue;
        }
        popped.layer.used = popped.used;
        gl.bindFramebuffer(gl.FRAMEBUFFER, parent.framebuffer);
        const part = scene.parts[cmd.partId];
        if (part) this.compositeGroup(scene, popped.layer, parent, part, clippingEnabled, maskThreshold);
      } else {
        const mesh = scene.meshes[cmd.meshId];
        if (!mesh || !mesh.visible || !(mesh.opacity > 0) || mesh.indices.length === 0) continue;
        const tex = this.resolveMeshTexture(mesh, scene);
        if (!tex) continue;
        const r = computeMeshScissorRect(mesh, this.transform, this.targetWidth, this.targetHeight);
        if (!r) continue;
        const hasMask = clippingEnabled && mesh.maskedBy.length > 0;
        if (hasMask) this.renderSoftMask(scene, mesh.maskedBy, r, top.framebuffer);
        this.applyScissor(r);
        const fixed = isFixedFunction(mesh.blend, mesh.alphaBlend);
        let loc: Record<string, WebGLUniformLocation | null>;
        if (fixed) {
          loc = this.use('mesh');
          applyFixedBlend(gl, mesh.blend);
        } else {
          this.copyDestination(r);
          loc = this.use('meshComposite');
          gl.disable(gl.BLEND);
          if (loc.uColorBlend) gl.uniform1i(loc.uColorBlend, colorBlendIndex(mesh.blend));
          if (loc.uAlphaBlend) gl.uniform1i(loc.uAlphaBlend, alphaBlendIndex(mesh.alphaBlend));
        }
        this.bindMaskUniforms(loc, hasMask, mesh.invertMask);
        if (mesh.culling) gl.enable(gl.CULL_FACE);
        else gl.disable(gl.CULL_FACE);
        if (loc.uMultiply) gl.uniform3f(loc.uMultiply, mesh.multiply.red, mesh.multiply.green, mesh.multiply.blue);
        if (loc.uScreen) gl.uniform3f(loc.uScreen, mesh.screen.red, mesh.screen.green, mesh.screen.blue);
        this.drawMeshRaw(mesh, tex, Math.min(mesh.opacity, 1), 0, [0, 0, 0, 0]);
        touchRect(top, r);
      }
    }

    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE0);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.STENCIL_TEST);
    gl.disable(gl.CULL_FACE);
  }

  /** 在当前帧之上叠加半透明 Ghost 剪影，用于 AI 提案对比审阅。 */
  renderGhost(scene: EvaluatedScene, cam: CameraView, opts: GhostRenderOptions = {}): void {
    const gl = this.gl;
    this.setupView(cam);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.targetWidth, this.targetHeight);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.STENCIL_TEST);
    gl.disable(gl.CULL_FACE);
    applyFixedBlend(gl, 'NORMAL');
    const color = opts.color ?? [0.22, 0.74, 0.97, 0.35];
    const extraOp = opts.opacity ?? 1;
    const loc = this.use('mesh');
    if (loc.uMaskMode) gl.uniform1i(loc.uMaskMode, 0);
    if (loc.uMultiply) gl.uniform3f(loc.uMultiply, 1, 1, 1);
    if (loc.uScreen) gl.uniform3f(loc.uScreen, 0, 0, 0);
    for (let i = 0; i < scene.orderedMeshes.length; i++) {
      const m = scene.orderedMeshes[i]!;
      if (!m.visible || !(m.opacity > 0) || m.indices.length === 0) continue;
      const tex = this.resolveMeshTexture(m, scene);
      if (tex) this.drawMeshRaw(m, tex, Math.min(m.opacity * extraOp, 1), 0, color);
    }
  }

  dispose(): void {
    const gl = this.gl;
    for (const t of this.textures.values()) gl.deleteTexture(t.tex);
    for (const b of this.meshBuffers.values()) { gl.deleteBuffer(b.uvBuffer); gl.deleteBuffer(b.indexBuffer); }
    for (const l of this.layers) { gl.deleteFramebuffer(l.framebuffer); gl.deleteTexture(l.texture); }
    for (const p of Object.values(this.programs)) gl.deleteProgram(p.program);
    this.textures.clear();
    this.meshBuffers.clear();
    this.layers = [];
    gl.deleteBuffer(this.positionBuffer);
    gl.deleteBuffer(this.quadBuffer);
    gl.deleteTexture(this.destination);
    gl.deleteTexture(this.maskTexture);
    gl.deleteFramebuffer(this.maskFramebuffer);
    gl.deleteRenderbuffer(this.depthStencil);
  }
}
