import type { Asset } from "../features/library/model";
import { assetUrl, readBlob, readBytes } from "./common";
import { loadLive2dCore } from "./live2d-core";
import { loadLive2dRuntime } from "./vendor-types";

interface Model3ThumbManifest {
  FileReferences?: {
    Moc?: string;
    Textures?: string[];
    Pose?: string;
  };
}

/** 离屏渲染 Live2D 模型默认姿态首帧为透明 PNG，供资源列表与详情缩略图缓存使用。 */
export async function renderLive2dThumbnailBlob(
  asset: Pick<Asset, "entry" | "baseUrl">,
  signal: AbortSignal,
): Promise<Blob> {
  if (typeof document === "undefined") throw new Error("仅浏览器环境支持生成缩略图");
  const canvas = document.createElement("canvas");
  canvas.width = 260;
  canvas.height = 310;
  const gl = typeof canvas.getContext === "function"
    ? canvas.getContext("webgl2", {
        alpha: true,
        premultipliedAlpha: true,
        antialias: true,
        preserveDrawingBuffer: true,
      })
    : null;
  if (!gl) throw new Error("当前环境不支持 WebGL2");

  const textures: WebGLTexture[] = [];
  let releaseFramework: (() => void) | undefined;
  let releaseModel: (() => void) | undefined;

  try {
    await loadLive2dCore("/vendor/live2dcubismcore.min.js");
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    const rt = await loadLive2dRuntime();
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    releaseFramework = rt.acquireFramework();

    const entry = assetUrl(asset, asset.entry);
    const bytes = await readBytes(entry, signal);
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    const manifest = JSON.parse(new TextDecoder().decode(bytes)) as Model3ThumbManifest;
    const refs = manifest.FileReferences;
    if (!refs?.Moc || !Array.isArray(refs.Textures) || !refs.Textures.length) {
      throw new Error("model3 缺少 Moc 或纹理");
    }

    const dir = asset.entry.includes("/") ? asset.entry.slice(0, asset.entry.lastIndexOf("/") + 1) : "";
    const fileUrl = (name: string) => assetUrl(asset, dir + name);

    const settings = new rt.CubismModelSettingJson(bytes, bytes.byteLength);
    const model = new rt.OfficialModel();
    releaseModel = () => {
      model.deleteRenderer();
      model.release();
    };

    const moc = await readBytes(fileUrl(refs.Moc), signal);
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    model.loadModel(moc, true);
    if (!model.valid) throw new Error("官方 Cubism Core 无法读取此 MOC3");
    model.configure(settings);

    if (refs.Pose) {
      const poseBytes = await readBytes(fileUrl(refs.Pose), signal);
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      model.loadPose(poseBytes, poseBytes.byteLength);
    }

    model.createRenderer(canvas.width, canvas.height);
    const renderer = model.getRenderer();
    renderer.startUp(gl);
    renderer.setIsPremultipliedAlpha(true);

    for (let i = 0; i < refs.Textures.length; i++) {
      const blob = await readBlob(fileUrl(refs.Textures[i]!), signal);
      const bitmap = await createImageBitmap(blob, { premultiplyAlpha: "premultiply", imageOrientation: "none" });
      if (signal.aborted) {
        bitmap.close();
        throw new DOMException("Aborted", "AbortError");
      }
      const tex = gl.createTexture();
      if (!tex) {
        bitmap.close();
        throw new Error("无法分配 Cubism 纹理");
      }
      textures.push(tex);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
      bitmap.close();
      renderer.bindTexture(i, tex);
    }

    model.update(0);
    const matrix = new rt.CubismMatrix44();
    const ratio = canvas.width / canvas.height;
    if (ratio > 1) matrix.scale(1 / ratio, 1);
    else matrix.scale(1, ratio);
    matrix.multiplyByMatrix(model.matrix);

    const drawFrame = () => {
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      renderer.setMvpMatrix(matrix);
      renderer.setModelColor(1, 1, 1, model.getOpacity());
      renderer.setRenderState(null, [0, 0, canvas.width, canvas.height]);
      renderer.drawModel("/vendor/cubism-shaders/");
    };

    // CubismRenderer_WebGL 首次 drawModel 会异步加载着色器，需轮询直到画布出现非透明像素。
    const pixels = new Uint8Array(canvas.width * canvas.height * 4);
    await new Promise<void>((resolve, reject) => {
      let raf = 0;
      const deadline = Date.now() + 10000;
      const onAbort = () => {
        cancelAnimationFrame(raf);
        reject(new DOMException("Aborted", "AbortError"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      const tick = () => {
        if (signal.aborted) return;
        drawFrame();
        gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        let hasPixel = false;
        for (let i = 3; i < pixels.length; i += 16) {
          if (pixels[i]! > 0) {
            hasPixel = true;
            break;
          }
        }
        if (hasPixel) {
          signal.removeEventListener("abort", onAbort);
          resolve();
          return;
        }
        if (Date.now() > deadline) {
          signal.removeEventListener("abort", onAbort);
          reject(new Error("等待 Live2D 缩略图着色器加载超时"));
          return;
        }
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
    });

    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error("无法导出 Live2D 缩略图"));
      }, "image/png");
    });
  } finally {
    try { releaseModel?.(); } catch { /* 忽略清理期异常 */ }
    for (const tex of textures) gl.deleteTexture(tex);
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    releaseFramework?.();
  }
}
