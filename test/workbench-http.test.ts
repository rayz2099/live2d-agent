import { createCanvas } from "@napi-rs/canvas";
import { writePsdBuffer } from "ag-psd";
import { expect, test } from "bun:test";

function makeTinyPsd(): Uint8Array<ArrayBuffer> {
  const cvs = createCanvas(4, 4);
  const ctx = cvs.getContext("2d");
  ctx.fillStyle = "#a78bfa";
  ctx.fillRect(0, 0, 4, 4);
  return Uint8Array.from(writePsdBuffer({ width: 4, height: 4, children: [{ name: "body", canvas: cvs as unknown as HTMLCanvasElement }] }));
}
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppConfig } from "../src/config";
import type { Logger } from "../src/log";
import { startServer } from "../src/server";
import type { SessionService } from "../src/session/service";
import { Live2dEditorStore } from "../src/live2d-editor/store";
import { SpineEditorStore } from "../src/spine-editor/store";
import { SessionStore } from "../src/session/store";

/** 通过真实 HTTP 路由回归通配符、文件夹发现和项目输入，不能只测库函数。 */
test("首页、Spine关联文件、PSD新建、下载与最近项目通过真实HTTP访问", async () => {
  const root = await mkdtemp(join(tmpdir(), "l2a-workbench-http-"));
  const web = join(root, "web");
  const input = join(root, "input");
  await mkdir(web);
  await mkdir(input);
  await Bun.write(join(web, "dashboard.html"), "<h1>项目首页</h1>");
  await Bun.write(join(web, "index.html"), "<h1>项目工作台</h1>");
  await Bun.write(join(input, "test.json"), JSON.stringify({ skeleton: { spine: "4.2.120" }, bones: [{ name: "root" }] }));
  await Bun.write(join(input, "test.atlas"), "page.png\nsize: 1,1\n");
  await Bun.write(join(input, "page.png"), "test-texture");
  const tinyPsd = makeTinyPsd();
  await Bun.write(join(input, "author.psd"), tinyPsd);
  await Bun.write(join(input, "private.json"), "private-data");
  const cfg = {
    server: { host: "127.0.0.1", port: 0 },
    dataDir: join(root, "data"),
    provider: { model: "no-model" },
    image: { api: "openai-images", model: "gpt-image-2", baseUrl: "http://127.0.0.1", apiKey: "k", headers: {} },
  } as AppConfig;
  const store = new SessionStore(join(root, "sessions"));
  const log = { info() {}, warn() {}, error() {} } as unknown as Logger;
  const sessions = {
    store,
    live2dEditorStore: new Live2dEditorStore(store),
    spineEditorStore: new SpineEditorStore(store),
    create: store.create.bind(store),
    isActive: () => false,
    getRunState: () => ({ busy: false, phase: "空闲", startedAt: null }),
    trashProject: (id: string) => store.trash(id),
    restoreProject: (id: string) => store.restore(id),
    renameProject: (id: string, name: string) => store.rename(id, name),
  } as unknown as SessionService;
  const server = startServer({ cfg, sessions, log, webDir: web });
  const base = `http://127.0.0.1:${server.port}`;
  const post = (path: string, body: unknown) =>
    fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  try {
    expect(await (await fetch(base + "/")).text()).toContain("项目首页");
    const response = await post("/api/library/folders", { path: input });
    expect(response.status).toBe(201);
    const assets = (await response.json()) as { id: string; kind: string; atlas?: string }[];
    const spine = assets.find((a) => a.kind === "spine")!;
    const psd = assets.find((a) => a.kind === "psd")!;
    expect(spine.atlas).toBe("test.atlas");
    const files = `/api/library/assets/${spine.id}/files/`;
    expect((await fetch(base + files + "test.json")).status).toBe(200);
    expect(await (await fetch(base + files + "page.png")).text()).toBe("test-texture");
    expect((await fetch(base + files + "private.json")).status).toBe(403);
    const created = await post("/api/projects", { assetId: psd.id, mode: "input", name: "HTTP project" });
    expect(created.status).toBe(201);
    const meta = (await created.json()) as { id: string };
    expect(await (await fetch(base + `/projects/${meta.id}`)).text()).toContain("项目工作台");
    expect(await (await fetch(base + `/s/${meta.id}`)).text()).toContain("项目工作台");
    expect((await fetch(base + "/js/missing-player.js")).status).toBe(404);
    expect((await post(`/api/projects/${meta.id}/open`, {})).status).toBe(200);
    const list = (await (await fetch(base + "/api/projects")).json()) as { id: string; savedAt: string | null }[];
    expect(list[0]!.id).toBe(meta.id);
    expect(list[0]!.savedAt).toBeTruthy();

    // PSD 源文件下载响应头验证
    const dlRes = await fetch(`${base}/api/sessions/${meta.id}/psd/download`);
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get("content-type")).toBe("image/vnd.adobe.photoshop");
    expect(new Uint8Array(await dlRes.arrayBuffer())).toEqual(tinyPsd);

    // 软删除到回收站、回收站列表与缩略图读取、恢复回正常列表
    await Bun.write(join(sessions.store.paths(meta.id).root, "thumbnail.png"), "png-thumb");
    const delResp = await fetch(base + `/api/projects/${meta.id}`, { method: "DELETE" });
    expect(delResp.status).toBe(200);
    expect(((await delResp.json()) as { ok: boolean; project: { trashedAt?: string } }).project.trashedAt).toBeTruthy();
    expect((await (await fetch(base + "/api/projects")).json()) as unknown[]).toHaveLength(0);

    const trashList = (await (await fetch(base + "/api/projects/trash")).json()) as { id: string; thumbnail: boolean }[];
    expect(trashList.map((p) => p.id)).toEqual([meta.id]);
    expect(await (await fetch(base + `/api/projects/${meta.id}/thumbnail`)).status).toBe(404);
    expect(await (await fetch(base + `/api/projects/${meta.id}/thumbnail?trash=1`)).text()).toBe("png-thumb");

    const restoreResp = await post(`/api/projects/${meta.id}/restore`, {});
    expect(restoreResp.status).toBe(200);
    expect(((await (await fetch(base + "/api/projects")).json()) as { id: string }[]).map((p) => p.id)).toEqual([meta.id]);
    expect((await (await fetch(base + "/api/projects/trash")).json()) as unknown[]).toHaveLength(0);
  } finally {
    server.stop(true);
    await rm(root, { recursive: true });
  }
});

test("长耗时路由组会关闭单请求空闲超时", async () => {
  const { workbenchRoutes } = await import("../src/workbench-routes");
  const { inspectionRoutes } = await import("../src/inspection/routes");
  const calls: number[] = [];
  const fakeSrv = {
    timeout(_req: Request, seconds: number) {
      calls.push(seconds);
    },
  };
  const log = { info() {}, warn() {}, error() {} } as unknown as Logger;
  const library = { list: async () => [], sourcePath: async () => "/nonexistent" } as never;
  const sessions = {
    list: async () => [],
    get: async () => {
      throw new Error("missing");
    },
  } as unknown as SessionService;

  const wb = workbenchRoutes({ library, sessions, dataDir: "/tmp", log });
  const insp = inspectionRoutes({ library, log });

  const baseReq = new Request("http://127.0.0.1/api/test");
  const fakeReq = Object.assign(baseReq, { params: { id: "a1" } }) as unknown as Bun.BunRequest;
  await wb["/api/library"].GET(fakeReq, fakeSrv);
  await insp["/api/library/assets/:id/psd"].GET(fakeReq, fakeSrv);
  expect(calls).toEqual([0, 0]);
});

test("对话区参考视频上传校验 10MB 上限、FFmpeg 时序抽帧与 Range 流式回放", async () => {
  const root = await mkdtemp(join(tmpdir(), "l2a-video-chat-"));
  const web = join(root, "web");
  await mkdir(web);
  const store = new SessionStore(join(root, "sessions"));
  const meta = await store.create("Video2建模测试", new Blob(["psd-data"]), "hero.psd");
  const cfg = { server: { host: "127.0.0.1", port: 0 }, dataDir: join(root, "data"), provider: { model: "no-model" } } as AppConfig;
  const log = { info() {}, warn() {}, error() {} } as unknown as Logger;
  const sessions = { store, isActive: () => false } as unknown as SessionService;
  const server = startServer({ cfg, sessions, log, webDir: web });
  const base = `http://127.0.0.1:${server.port}`;

  try {
    // 1. 生成一段真实短 MP4，验证项目内置 ./bin/ffmpeg 与 ffprobe 可独立工作
    const { resolveFfmpegBin } = await import("../src/export-delivery");
    const sampleMp4 = join(root, "ref-motion.mp4");
    const genProc = Bun.spawnSync(
      [resolveFfmpegBin(), "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=orange:s=128x96:d=1.2", "-c:v", "libx264", "-pix_fmt", "yuv420p", sampleMp4],
      { stdout: "ignore", stderr: "pipe" },
    );
    expect(genProc.exitCode).toBe(0);

    // 2. 超过 10MB 拒绝接收
    const oversizedForm = new FormData();
    oversizedForm.append("video", new File([new Uint8Array(10 * 1024 * 1024 + 512)], "huge.mp4", { type: "video/mp4" }));
    const tooBigRes = await fetch(`${base}/api/sessions/${meta.id}/video-attachments`, { method: "POST", body: oversizedForm });
    expect(tooBigRes.status).toBe(400);
    expect(((await tooBigRes.json()) as { error: string }).error).toContain("10 MB");

    // 3. 10MB 以内真实视频上传：提取时序分镜图与首中尾关键帧
    const validForm = new FormData();
    const mp4Bytes = await Bun.file(sampleMp4).bytes();
    validForm.append("video", new File([mp4Bytes], "ref-motion.mp4", { type: "video/mp4" }));
    const upRes = await fetch(`${base}/api/sessions/${meta.id}/video-attachments`, { method: "POST", body: validForm });
    expect(upRes.status).toBe(201);
    const upJson = (await upRes.json()) as {
      videoId: string;
      duration: number;
      width: number;
      height: number;
      videoUrl: string;
      contactSheet: { mimeType: string; data: string };
      keyframes: Array<{ data: string }>;
    };
    expect(upJson.width).toBe(128);
    expect(upJson.height).toBe(96);
    expect(upJson.duration).toBeGreaterThan(1);
    expect(upJson.contactSheet.mimeType).toBe("image/jpeg");
    expect(upJson.contactSheet.data.length).toBeGreaterThan(100);
    expect(upJson.keyframes).toHaveLength(3);

    // 4. Range 分片读取与 /robots.txt + ClaudeBot 403 拦截校验
    const rangeRes = await fetch(`${base}${upJson.videoUrl}`, { headers: { Range: "bytes=0-63" } });
    expect(rangeRes.status).toBe(206);
    expect((await rangeRes.arrayBuffer()).byteLength).toBe(64);

    const claudeRes = await fetch(`${base}/api/health`, { headers: { "User-Agent": "ClaudeBot/1.0" } });
    expect(claudeRes.status).toBe(403);
    expect(claudeRes.headers.get("X-Robots-Tag")).toContain("noai");
    const robotsRes = await fetch(`${base}/robots.txt`);
    expect(robotsRes.status).toBe(200);
    expect(await robotsRes.text()).toContain("ClaudeBot");
  } finally {
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});

test("PATCH /api/projects/:id 持久化重命名到 session.yaml，校验空名超长 400 与缺失或回收站 404", async () => {
  const root = await mkdtemp(join(tmpdir(), "l2a-rename-http-"));
  const web = join(root, "web");
  await mkdir(web);
  const store = new SessionStore(join(root, "sessions"));
  const created = await store.create("初始项目名", new Blob(["psd-data"]), "hero.psd");
  await store.touch(created.id);
  const before = await store.summary(await store.get(created.id));
  await Bun.sleep(25);

  const cfg = {
    server: { host: "127.0.0.1", port: 0 },
    dataDir: join(root, "data"),
    provider: { model: "no-model" },
    image: { api: "openai-images", model: "gpt-image-2", baseUrl: "http://127.0.0.1", apiKey: "k", headers: {} },
  } as AppConfig;
  const log = { child() { return this; }, info() {}, warn() {}, error() {} } as unknown as Logger;
  const { SessionService } = await import("../src/session/service");
  const deps = { cfg, model: {} as never, agentDir: root, systemTpl: "", log };
  const sessions = new SessionService(store, deps, log);
  const server = startServer({ cfg, sessions, log, webDir: web });
  const base = `http://127.0.0.1:${server.port}`;

  const patch = (id: string, body: unknown) => {
    const json = JSON.stringify(body);
    return fetch(`${base}/api/projects/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: json,
    });
  };

  try {
    const okRes = await patch(created.id, { name: "  重命名后的项目  " });
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as {
      ok: boolean;
      project: { id: string; name: string; savedAt: string | null; lastOpenedAt?: string };
    };
    expect(okJson.ok).toBe(true);
    expect(okJson.project.id).toBe(created.id);
    expect(okJson.project.name).toBe("重命名后的项目");
    expect(okJson.project.savedAt).toBe(before.savedAt);
    expect(okJson.project.lastOpenedAt).toBe(before.lastOpenedAt);

    const diskMeta = await store.get(created.id);
    expect(diskMeta.name).toBe("重命名后的项目");
    expect(diskMeta.lastOpenedAt).toBe(before.lastOpenedAt);

    const listRes = await fetch(`${base}/api/projects`);
    const listJson = (await listRes.json()) as { id: string; name: string }[];
    expect(listJson.find((p) => p.id === created.id)?.name).toBe("重命名后的项目");

    for (const badBody of [{ name: "" }, { name: "   " }, { name: "长".repeat(121) }, { name: 123 }, []]) {
      const badRes = await patch(created.id, badBody);
      expect(badRes.status).toBe(400);
    }

    const missingRes = await patch("20260101-000000-0000", { name: "不存在" });
    expect(missingRes.status).toBe(404);

    const trashRes = await fetch(`${base}/api/projects/${created.id}`, { method: "DELETE" });
    expect(trashRes.status).toBe(200);
    const trashedPatch = await patch(created.id, { name: "回收站项目改名" });
    expect(trashedPatch.status).toBe(404);
  } finally {
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});

test("项目列表与缩略图路由对含 decompose/original.png 的项目直接返回 PNG 并支持 ETag 与回收站", async () => {
  const root = await mkdtemp(join(tmpdir(), "l2a-thumb-http-"));
  const web = join(root, "web");
  await mkdir(web);
  const store = new SessionStore(join(root, "sessions"));
  const withPng = await store.create("luofei-ban", new Blob(["psd-data"]), "luofei.psd");
  const withoutPng = await store.create("empty-proj", new Blob(["psd-data"]), "empty.psd");

  const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const decomposeDir = join(store.paths(withPng.id).root, "decompose");
  await mkdir(decomposeDir, { recursive: true });
  await Bun.write(join(decomposeDir, "original.png"), fakePng);

  const cfg = {
    server: { host: "127.0.0.1", port: 0 },
    dataDir: join(root, "data"),
    provider: { model: "no-model" },
    image: { api: "openai-images", model: "gpt-image-2", baseUrl: "http://127.0.0.1", apiKey: "k", headers: {} },
  } as AppConfig;
  const log = { child() { return this; }, info() {}, warn() {}, error() {} } as unknown as Logger;
  const { SessionService } = await import("../src/session/service");
  const deps = { cfg, model: {} as never, agentDir: root, systemTpl: "", log };
  const sessions = new SessionService(store, deps, log);
  const server = startServer({ cfg, sessions, log, webDir: web });
  const base = `http://127.0.0.1:${server.port}`;

  try {
    const listRes = await fetch(`${base}/api/projects`);
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as Array<{ id: string; thumbnail: boolean; thumbnailUrl?: string | null }>;
    const pngItem = listJson.find((p) => p.id === withPng.id);
    const emptyItem = listJson.find((p) => p.id === withoutPng.id);
    expect(pngItem?.thumbnail).toBe(true);
    expect(pngItem?.thumbnailUrl).toBe(`/api/projects/${withPng.id}/thumbnail`);
    expect(emptyItem?.thumbnail).toBe(false);
    expect(emptyItem?.thumbnailUrl).toBeNull();

    const thumbRes = await fetch(`${base}${pngItem!.thumbnailUrl}`);
    expect(thumbRes.status).toBe(200);
    expect(thumbRes.headers.get("content-type")).toBe("image/png");
    const etag = thumbRes.headers.get("etag");
    expect(etag).toBeTruthy();
    expect(new Uint8Array(await thumbRes.arrayBuffer())).toEqual(fakePng);

    const notModified = await fetch(`${base}${pngItem!.thumbnailUrl}`, {
      headers: { "If-None-Match": etag! },
    });
    expect(notModified.status).toBe(304);

    const missingRes = await fetch(`${base}/api/projects/${withoutPng.id}/thumbnail`);
    expect(missingRes.status).toBe(404);

    // 移入回收站后仍可通过 ?trash=1 读取原图缩略图
    const trashRes = await fetch(`${base}/api/projects/${withPng.id}`, { method: "DELETE" });
    expect(trashRes.status).toBe(200);
    const trashList = (await (await fetch(`${base}/api/projects/trash`)).json()) as Array<{
      id: string;
      thumbnail: boolean;
      thumbnailUrl?: string | null;
    }>;
    const trashedItem = trashList.find((p) => p.id === withPng.id);
    expect(trashedItem?.thumbnail).toBe(true);
    expect(trashedItem?.thumbnailUrl).toBe(`/api/projects/${withPng.id}/thumbnail?trash=1`);
    const trashThumb = await fetch(`${base}${trashedItem!.thumbnailUrl}`);
    expect(trashThumb.status).toBe(200);
    expect(new Uint8Array(await trashThumb.arrayBuffer())).toEqual(fakePng);
  } finally {
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});

test("仅有 input.psd / psd-doc 的 Spine 骨骼项目通过 /api/projects/:id/thumbnail 按需合成有效 PNG 并落盘缓存", async () => {
  const root = await mkdtemp(join(tmpdir(), "l2a-spine-thumb-http-"));
  const web = join(root, "web");
  await mkdir(web);
  const store = new SessionStore(join(root, "sessions"));
  const tinyPsd = makeTinyPsd();
  const spineProj = await store.create("spineboy-stress", new Blob([tinyPsd]), "input.psd", "psd", undefined, {
    engine: "spine-editor",
  });
  const projRoot = store.paths(spineProj.id).root;
  await mkdir(join(projRoot, "spine-editor", "images"), { recursive: true });
  const { PsdDocStore } = await import("../src/psd-doc");
  const docStore = new PsdDocStore(projRoot);
  await docStore.initFromPsd(store.inputPath(spineProj));

  const cfg = {
    server: { host: "127.0.0.1", port: 0 },
    dataDir: join(root, "data"),
    provider: { model: "no-model" },
    image: { api: "openai-images", model: "gpt-image-2", baseUrl: "http://127.0.0.1", apiKey: "k", headers: {} },
  } as AppConfig;
  const log = { child() { return this; }, info() {}, warn() {}, error() {} } as unknown as Logger;
  const { SessionService } = await import("../src/session/service");
  const deps = { cfg, model: {} as never, agentDir: root, systemTpl: "", log };
  const sessions = new SessionService(store, deps, log);
  const server = startServer({ cfg, sessions, log, webDir: web });
  const base = `http://127.0.0.1:${server.port}`;

  try {
    const listRes = await fetch(`${base}/api/projects`);
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as Array<{
      id: string;
      engine?: string;
      thumbnail: boolean;
      thumbnailUrl?: string | null;
    }>;
    const item = listJson.find((p) => p.id === spineProj.id);
    expect(item?.engine).toBe("spine-editor");
    expect(item?.thumbnail).toBe(true);
    expect(item?.thumbnailUrl).toBe(`/api/projects/${spineProj.id}/thumbnail`);

    // 首次请求按需从 psd-doc 合成 PNG 并缓存落盘为 thumbnail.png
    const thumbRes = await fetch(`${base}${item!.thumbnailUrl}`);
    expect(thumbRes.status).toBe(200);
    expect(thumbRes.headers.get("content-type")).toBe("image/png");
    const etag = thumbRes.headers.get("etag");
    expect(etag).toBeTruthy();
    const pngBytes = new Uint8Array(await thumbRes.arrayBuffer());
    expect(Array.from(pngBytes.slice(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(await Bun.file(join(projRoot, "thumbnail.png")).exists()).toBe(true);

    // 二次请求命中 ETag 返回 304
    const cachedRes = await fetch(`${base}${item!.thumbnailUrl}`, {
      headers: { "If-None-Match": etag! },
    });
    expect(cachedRes.status).toBe(304);
  } finally {
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});
