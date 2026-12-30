import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { staticRoutes } from "../src/static-routes";

/** 用真实 HTTP 保证拆分后深链、播放器分块和缺失资源仍遵守原静态协议。 */
test("页面深链与动态播放器文件沿用静态根目录，不吞掉 API 或缺失资源", async () => {
  const root = await mkdtemp(join(tmpdir(), "l2a-static-"));
  const webDir = join(root, "web");
  const assets = {
    "dashboard.html": "<h1>资源首页</h1>",
    "index.html": "<h1>编辑工作台</h1>",
    "build/app.css": ".editor { display: flex; }",
    "build/dashboard.js": "export const page = 'library';",
    "build/workbench.js": "export const page = 'workbench';",
    "js/asset-player.js": "export const mountAssetPlayer = () => {};",
    "js/player-spine.js": "export const mount = () => {};",
    "css/player.css": ".player { display: block; }",
    "vendor/spine-player-43.js": "export class SpinePlayer {}",
    "vendor/cubism-shaders/VertShaderSrc.vert": "void main() {}",
  };
  for (const [path, content] of Object.entries(assets)) {
    const file = join(webDir, path);
    const dir = dirname(file);
    await mkdir(dir, { recursive: true });
    await Bun.write(file, content);
  }
  await Bun.write(join(root, "outside.txt"), "不应通过静态服务读取");
  const web = staticRoutes(webDir);
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    routes: { ...web.routes, "/api/health": () => Response.json({ ok: true }) },
    fetch: web.fetch,
  });
  const base = `http://127.0.0.1:${server.port}`;
  try {
    for (const path of ["/", "/dashboard.html"]) expect(await (await fetch(base + path)).text()).toBe(assets["dashboard.html"]);
    for (const path of ["/projects/example", "/s/example", "/index.html"]) expect(await (await fetch(base + path)).text()).toBe(assets["index.html"]);
    for (const [path, content] of Object.entries(assets)) {
      const response = await fetch(`${base}/${path}`);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(content);
    }
    expect(await (await fetch(base + "/api/health")).json()).toEqual({ ok: true });
    expect((await fetch(base + "/build/app.css")).headers.get("content-type")).toContain("text/css");
    for (const path of ["/build/missing.js", "/vendor/live2dcubismcore.min.js", "/api/missing", "/outside.txt", "/..%2foutside.txt"]) {
      const response = await fetch(base + path);
      expect(response.status).toBe(404);
      expect(await response.text()).toBe("Not Found");
    }
  } finally {
    server.stop(true);
    await rm(root, { recursive: true });
  }
});
