import { localUrl } from "./common";

declare global {
  interface Window {
    Live2DCubismCore?: unknown;
  }
}

const coreLoads = new Map<string, Promise<void>>();

/** 按官方使用协议从本地加载 Cubism Core，并在多个播放器与缩略图渲染器间共享加载态。 */
export async function loadLive2dCore(path = "/vendor/live2dcubismcore.min.js"): Promise<void> {
  if (window.Live2DCubismCore) return;
  const url = localUrl(path);
  let pending = coreLoads.get(url);
  if (!pending) {
    pending = new Promise<void>((resolve, reject) => {
      const script = document.createElement("script");
      const finish = (err: Error | null) => {
        clearTimeout(timer);
        script.onload = null;
        script.onerror = null;
        if (err) {
          script.remove();
          reject(err);
        } else {
          resolve();
        }
      };
      const timer = setTimeout(() => finish(new Error("本地 Cubism Core 加载超时")), 20000);
      script.src = url;
      script.onload = () => finish(window.Live2DCubismCore ? null : new Error("文件未提供 Live2DCubismCore"));
      script.onerror = () => finish(new Error("本地 Cubism Core 文件缺失或加载失败"));
      document.head.append(script);
    }).catch((err: unknown) => {
      coreLoads.delete(url);
      throw err;
    });
    coreLoads.set(url, pending);
  }
  try {
    await pending;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`${msg}。请按官方使用协议从 Cubism SDK 独立安装 live2dcubismcore.min.js 到 web/vendor/live2dcubismcore.min.js，保留 Core 许可与再分发清单；或设置 asset.coreUrl 指向同源 Core 文件。这不是付费激活检查，发行授权需另行判断。不会使用静态图冒充播放。`);
  }
}
