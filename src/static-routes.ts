import { resolve, sep } from "node:path";

/** HTML 与打包产物禁用启发式强缓存，避免 Electron/浏览器在重新构建后继续加载旧版顶栏与脚本。 */
function shouldDisableCache(path: string): boolean {
  return path === "/" || path.startsWith("/build/") || path.endsWith(".html");
}

/** 页面入口与引擎资源共用原静态根目录，避免整理模块时改变播放器的动态 URL。 */
export function staticRoutes(webDir: string) {
  const page = Bun.file(resolve(webDir, "index.html"));
  const pageHandler = () => new Response(page, { headers: { "Cache-Control": "no-cache" } });
  return {
    routes: {
      "/projects/:id": pageHandler,
      // 保留历史深链，页面是否存在项目仍由工作台按原协议判断。
      "/s/:id": pageHandler,
    },
    /** 未匹配业务路由的请求只查静态目录，不能把缺失资源伪装成首页。 */
    async fetch(req: Request) {
      const path = new URL(req.url).pathname;
      const file = resolve(webDir, `.${path === "/" ? "/dashboard.html" : path}`);
      if (!file.startsWith(webDir + sep)) return new Response("Not Found", { status: 404 });
      const asset = Bun.file(file);
      if (!(await asset.exists())) return new Response("Not Found", { status: 404 });
      return shouldDisableCache(path)
        ? new Response(asset, { headers: { "Cache-Control": "no-cache" } })
        : new Response(asset);
    },
  };
}
