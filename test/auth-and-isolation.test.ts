import { createCanvas } from "@napi-rs/canvas";
import { writePsdBuffer } from "ag-psd";
import { describe, expect, test } from "bun:test";

function makeTinyPsd(): Uint8Array {
  const cvs = createCanvas(4, 4);
  const ctx = cvs.getContext("2d");
  ctx.fillStyle = "#f472b6";
  ctx.fillRect(0, 0, 4, 4);
  return new Uint8Array(writePsdBuffer({ width: 4, height: 4, children: [{ name: "body", canvas: cvs as unknown as HTMLCanvasElement }] }));
}
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig, type AppConfig } from "../src/config";
import type { Logger } from "../src/log";
import { startServer } from "../src/server";
import type { SessionService } from "../src/session/service";
import { Live2dEditorStore } from "../src/live2d-editor/store";
import { SpineEditorStore } from "../src/spine-editor/store";
import { SessionStore } from "../src/session/store";

const BASE_YAML = `
server: { host: 127.0.0.1, port: 10800 }
provider:
  api: openai-responses
  baseUrl: https://api.example.com/v1
  apiKey: test-key
  model: gpt-test
  reasoning: medium
  contextWindow: 1000000
  maxTokens: 128000
image: { model: img-test }
psd2live: { home: ./vendor/psd2live, portRange: [23881, 23890], readyTimeoutMs: 60000 }
logging: { dir: ./logs, level: info }
dataDir: ./data
`;

function extractCookie(res: Response): string {
  const raw = res.headers.get("set-cookie") ?? "";
  return raw.split(";")[0] ?? "";
}

describe("多用户配置解析与认证隔离", () => {
  test("parseConfig 省略 users 时默认注入 ray/ray，支持自定义 users 与环境变量展开及重复校验", () => {
    const defCfg = parseConfig(BASE_YAML, "/tmp/c.yaml", {});
    expect(defCfg.users).toEqual([{ username: "ray", password: "ray" }]);

    const customYaml = `${BASE_YAML}
users:
  - username: ray
    password: ray
  - username: alice
    password: $ALICE_PASS
`;
    const customCfg = parseConfig(customYaml, "/tmp/c.yaml", { ALICE_PASS: "alice-secret" });
    expect(customCfg.users).toEqual([
      { username: "ray", password: "ray" },
      { username: "alice", password: "alice-secret" },
    ]);

    const dupYaml = `${BASE_YAML}
users:
  - username: ray
    password: ray
  - username: ray
    password: other
`;
    expect(() => parseConfig(dupYaml, "/tmp/c.yaml", {})).toThrow("重复的用户名");
    expect(() => parseConfig(`${BASE_YAML}\nusers: []`, "/tmp/c.yaml", {})).toThrow("非空数组");
  });

  test("登录态 Cookie、项目/回收站/素材库用户隔离、example 共享、WS 鉴权及 /mcp 兼容", async () => {
    const root = await mkdtemp(join(tmpdir(), "l2a-auth-iso-"));
    const web = join(root, "web");
    const dataDir = join(root, "data");
    const exampleDir = join(dataDir, "example", "demo-char");
    await mkdir(web, { recursive: true });
    await mkdir(exampleDir, { recursive: true });
    await Bun.write(join(web, "dashboard.html"), "<h1>首页</h1>");
    await Bun.write(join(web, "index.html"), "<h1>工作台</h1>");
    await Bun.write(join(exampleDir, "demo.psd"), makeTinyPsd());

    const cfg: AppConfig = {
      server: { host: "127.0.0.1", port: 0 },
      users: [
        { username: "ray", password: "ray" },
        { username: "alice", password: "alice123" },
      ],
      provider: {
        api: "openai-responses",
        baseUrl: "https://api.example.com/v1",
        apiKey: "k",
        model: "gpt-test",
        reasoning: "medium",
        contextWindow: 1000000,
        maxTokens: 128000,
        headers: {},
      },
      image: { api: "openai-images", model: "img-test", baseUrl: "https://api.example.com/v1", apiKey: "k", headers: {} },
      mcp: { token: "mcp-bearer-token" },
      logging: { dir: join(root, "logs"), level: "info" },
      dataDir,
    };

    const store = new SessionStore(join(dataDir, "sessions"));
    const hostStub = {
      busy: false,
      history: () => [],
      subscribe: () => () => undefined,
      getRunState: () => ({ busy: false, phase: "空闲", startedAt: null }),
    };
    const sessions = {
      store,
      live2dEditorStore: new Live2dEditorStore(store),
      spineEditorStore: new SpineEditorStore(store),
      hasBuiltInModel: true,
      isActive: () => false,
      isExternalBusy: () => false,
      getRunState: () => ({ busy: false, phase: "空闲", startedAt: null }),
      activateHost: async () => hostStub,
      create: store.create.bind(store),
      trashProject: (id: string) => store.trash(id),
      restoreProject: (id: string) => store.restore(id),
      renameProject: (id: string, name: string) => store.rename(id, name),
    } as unknown as SessionService;
    const log = { info() {}, warn() {}, error() {}, child() { return this; } } as unknown as Logger;
    const server = startServer({ cfg, sessions, log, webDir: web });
    const base = `http://127.0.0.1:${server.port}`;

    try {
      // 1) 未登录时健康检查开放，/api/auth/me 与业务 API / WS 返回 401
      expect((await fetch(`${base}/api/health`)).status).toBe(200);
      expect((await fetch(`${base}/api/auth/me`)).status).toBe(401);
      expect((await fetch(`${base}/api/projects`)).status).toBe(401);
      expect((await fetch(`${base}/api/library`)).status).toBe(401);
      expect((await fetch(`${base}/ws/sessions/20261111-120000-abcd`)).status).toBe(401);

      // 2) 错误密码拒绝，ray/ray 与 alice 登录签发 HttpOnly Cookie
      const badLogin = await fetch(`${base}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "ray", password: "wrong" }),
      });
      expect(badLogin.status).toBe(401);

      const rayLogin = await fetch(`${base}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "ray", password: "ray" }),
      });
      expect(rayLogin.status).toBe(200);
      expect(rayLogin.headers.get("set-cookie")).toContain("HttpOnly");
      const rayCookie = extractCookie(rayLogin);

      const aliceLogin = await fetch(`${base}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: "alice", password: "alice123" }),
      });
      expect(aliceLogin.status).toBe(200);
      const aliceCookie = extractCookie(aliceLogin);

      // 3) ray 上传 PSD 建项目与上传素材库文件
      const form = new FormData();
      form.append("name", "Ray 的角色");
      form.append("psd", new File([new Uint8Array(makeTinyPsd())], "ray.psd"));
      const createRay = await fetch(`${base}/api/sessions`, {
        method: "POST",
        headers: { Cookie: rayCookie },
        body: form,
      });
      expect(createRay.status).toBe(201);
      const rayMeta = (await createRay.json()) as { id: string; owner: string };
      expect(rayMeta.owner).toBe("ray");

      const uploadForm = new FormData();
      uploadForm.append("paths", JSON.stringify(["ray-asset.psd"]));
      uploadForm.append("files", new File(["ASSET-DATA"], "ray-asset.psd"));
      const uploadRes = await fetch(`${base}/api/library/upload`, {
        method: "POST",
        headers: { Cookie: rayCookie },
        body: uploadForm,
      });
      expect(uploadRes.status).toBe(201);
      const uploadedAssets = (await uploadRes.json()) as Array<{ id: string; owner?: string }>;
      expect(uploadedAssets[0]!.owner).toBe("ray");
      const rayAssetId = uploadedAssets[0]!.id;

      // 4) ray 可见自己项目与上传素材 + 内置 example；alice 看不到 ray 的项目与素材，但能看到共享 example
      const rayProjects = (await (await fetch(`${base}/api/projects`, { headers: { Cookie: rayCookie } })).json()) as Array<{ id: string }>;
      expect(rayProjects.map((p) => p.id)).toEqual([rayMeta.id]);

      const aliceProjects = (await (await fetch(`${base}/api/projects`, { headers: { Cookie: aliceCookie } })).json()) as Array<{ id: string }>;
      expect(aliceProjects).toEqual([]);

      const rayLib = (await (await fetch(`${base}/api/library`, { headers: { Cookie: rayCookie } })).json()) as Array<{ id: string; example?: boolean }>;
      const aliceLib = (await (await fetch(`${base}/api/library`, { headers: { Cookie: aliceCookie } })).json()) as Array<{ id: string; example?: boolean }>;
      expect(rayLib.some((a) => a.id === rayAssetId)).toBe(true);
      expect(aliceLib.some((a) => a.id === rayAssetId)).toBe(false);
      const sharedExample = aliceLib.find((a) => a.example);
      expect(sharedExample).toBeTruthy();

      // 5) alice 越权访问 ray 的项目、素材与 WebSocket 均返回 403
      expect((await fetch(`${base}/api/projects/${rayMeta.id}/open`, { method: "POST", headers: { Cookie: aliceCookie } })).status).toBe(403);
      expect((await fetch(`${base}/api/sessions/${rayMeta.id}/decompose`, { headers: { Cookie: aliceCookie } })).status).toBe(403);
      expect((await fetch(`${base}/api/library/assets/${rayAssetId}`, { headers: { Cookie: aliceCookie } })).status).toBe(403);
      expect((await fetch(`${base}/ws/sessions/${rayMeta.id}`, { headers: { Cookie: aliceCookie } })).status).toBe(403);

      // 6) alice 可从共享 example 创建自己的项目，并且只有 alice 能看见和操作
      const aliceCreate = await fetch(`${base}/api/projects`, {
        method: "POST",
        headers: { Cookie: aliceCookie, "Content-Type": "application/json" },
        body: JSON.stringify({ assetId: sharedExample!.id, mode: "input", name: "Alice 示例项目" }),
      });
      expect(aliceCreate.status).toBe(201);
      const aliceMeta = (await aliceCreate.json()) as { id: string; owner: string };
      expect(aliceMeta.owner).toBe("alice");

      // 7) 软删除回收站隔离与跨用户恢复拦截
      expect((await fetch(`${base}/api/projects/${rayMeta.id}`, { method: "DELETE", headers: { Cookie: rayCookie } })).status).toBe(200);
      const aliceTrash = (await (await fetch(`${base}/api/projects/trash`, { headers: { Cookie: aliceCookie } })).json()) as unknown[];
      expect(aliceTrash).toEqual([]);
      expect((await fetch(`${base}/api/projects/${rayMeta.id}/restore`, { method: "POST", headers: { Cookie: aliceCookie } })).status).toBe(403);
      expect((await fetch(`${base}/api/projects/${rayMeta.id}/restore`, { method: "POST", headers: { Cookie: rayCookie } })).status).toBe(200);

      // 8) /mcp 保持 Bearer token 鉴权且以默认用户 ray 访问
      const mcpRes = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer mcp-bearer-token",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "project_list", arguments: {} } }),
      });
      expect(mcpRes.status).toBe(200);
      const mcpJson = (await mcpRes.json()) as { result: { content: Array<{ text: string }> } };
      const parsedMcp = JSON.parse(mcpJson.result.content[0]!.text) as { projects: Array<{ id: string }> };
      expect(parsedMcp.projects.map((p) => p.id)).toEqual([rayMeta.id]);

      // 9) 登出清除会话
      const logoutRes = await fetch(`${base}/api/auth/logout`, {
        method: "POST",
        headers: { Cookie: rayCookie },
      });
      expect(logoutRes.status).toBe(200);
      expect((await fetch(`${base}/api/auth/me`, { headers: { Cookie: rayCookie } })).status).toBe(401);
    } finally {
      await server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  });
});
