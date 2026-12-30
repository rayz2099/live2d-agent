import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toHistory } from "../src/agent/events";
import { AgentHost, type AgentDeps } from "../src/agent/host";
import { createModelHandle } from "../src/agent/model";
import {
  compactSkillPromptForHistory,
  createSkillsExtension,
  defaultSkillsDir,
  expandSlashSkillPrompt,
  formatSkillsPromptBlock,
  listGlobalSkillSummaries,
  loadGlobalSkills,
} from "../src/agent/skills";
import type { AppConfig } from "../src/config";
import type { Logger } from "../src/log";
import { startServer } from "../src/server";
import { SessionService } from "../src/session/service";
import { SessionStore } from "../src/session/store";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("global skills", () => {
  test("默认目录加载 config/skills/grill-me/SKILL.md 并生成摘要", async () => {
    const skills = await loadGlobalSkills(defaultSkillsDir());
    const grill = skills.find((s) => s.name === "grill-me");
    expect(grill).toBeDefined();
    expect(grill!.description).toContain("深度需求访谈");
    expect(grill!.body).toContain("访谈期间严禁修改工程");
    expect(grill!.body).toContain("一次只问一个核心问题");

    const summaries = await listGlobalSkillSummaries(defaultSkillsDir());
    expect(summaries.some((s) => s.name === "grill-me")).toBe(true);
    expect(Object.keys(summaries[0]!)).not.toContain("filePath");
  });

  test("不存在目录返回空列表，越界软链接与非法 frontmatter 显式报错", async () => {
    const root = await makeTempDir("skills-sec-");
    expect(await loadGlobalSkills(join(root, "missing"))).toEqual([]);

    const skillsDir = join(root, "skills");
    const outsideDir = join(root, "outside");
    await mkdir(join(skillsDir, "escape"), { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(outsideDir, "secret.md"), "---\nname: escape\ndescription: bad\n---\nsecret");
    await symlink(join(outsideDir, "secret.md"), join(skillsDir, "escape", "SKILL.md"));
    await expect(loadGlobalSkills(skillsDir)).rejects.toThrow("拒绝加载越界技能文件");

    const badDir = join(root, "bad-skills");
    await mkdir(join(badDir, "broken"), { recursive: true });
    await writeFile(join(badDir, "broken", "SKILL.md"), "# no frontmatter");
    await expect(loadGlobalSkills(badDir)).rejects.toThrow("缺少 YAML frontmatter");
  });

  test("formatSkillsPromptBlock 过滤 disable-model-invocation 并格式化目录", async () => {
    const block = formatSkillsPromptBlock([
      { name: "grill-me", description: "深度访谈" },
      { name: "manual-only", description: "仅显式调用", disableModelInvocation: true },
    ]);
    expect(block).toContain("`grill-me`：深度访谈");
    expect(block).toContain("read_skill");
    expect(block).not.toContain("manual-only");
  });

  test("expandSlashSkillPrompt 展开已注册斜杠技能且不误伤未知路径，历史回放折叠为简洁指令", async () => {
    const skills = await loadGlobalSkills(defaultSkillsDir());
    const expanded = expandSlashSkillPrompt("/grill-me 想做眨眼和呼吸", skills);
    expect(expanded).not.toBeNull();
    expect(expanded!.skillName).toBe("grill-me");
    expect(expanded!.expanded).toContain("访谈期间严禁修改工程");
    expect(expanded!.expanded).toContain("想做眨眼和呼吸");

    expect(expandSlashSkillPrompt("/Users/demo/input.psd", skills)).toBeNull();
    expect(expandSlashSkillPrompt("普通消息", skills)).toBeNull();

    const compacted = compactSkillPromptForHistory(
      `[参考图已落盘 image_id="img-1" size=512x512]\n${expanded!.expanded}`,
    );
    expect(compacted).toBe('[参考图已落盘 image_id="img-1" size=512x512]\n/grill-me 想做眨眼和呼吸');

    const bare = expandSlashSkillPrompt("/grill-me", skills)!;
    const hist = toHistory([{ role: "user", content: [{ type: "text", text: bare.expanded }] }]);
    expect(hist).toEqual([{ role: "user", text: "/grill-me", images: [] }]);
  });

  test("createSkillsExtension 的 read_skill 工具仅读取合法全局技能并拒绝未知技能", async () => {
    const ext = createSkillsExtension(defaultSkillsDir());
    let registered: { name: string; execute: (id: string, params: { name: string }) => Promise<{ content: Array<{ text?: string }> }> } | undefined;
    ext({
      registerTool(tool: typeof registered) {
        registered = tool;
      },
    } as never);

    expect(registered?.name).toBe("read_skill");
    const res = await registered!.execute("call-1", { name: "grill-me" });
    expect(res.content[0]?.text).toContain("2D 建模深度访谈");
    await expect(registered!.execute("call-2", { name: "../secret" })).rejects.toThrow("未找到全局技能");
  });

  test("GET /api/skills 返回全局技能列表，且双引擎会话均注入技能目录、read_skill 与 /<skill> 展开", async () => {
    const root = await makeTempDir("skills-srv-");
    const skillsDir = join(root, "skills");
    await mkdir(join(skillsDir, "grill-me"), { recursive: true });
    await writeFile(
      join(skillsDir, "grill-me", "SKILL.md"),
      "---\nname: grill-me\ndescription: 测试深度访谈技能\n---\n\n请先检查工程再逐轮提问。",
    );

    const capturedBodies: string[] = [];
    const providerServer = Bun.serve({
      port: 0,
      async fetch(req) {
        const bodyText = await req.text();
        capturedBodies.push(bodyText);
        const sse = [
          `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "收到，开始访谈。" }, finish_reason: null }] })}\n\n`,
          `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
          "data: [DONE]\n\n",
        ].join("");
        return new Response(sse, { headers: { "Content-Type": "text/event-stream" } });
      },
    });

    const store = new SessionStore(join(root, "sessions"));
    const agentDir = join(root, "pi-agent");
    const logDir = join(root, "logs");
    const baseUrl = `${providerServer.url}v1`;
    const cfg = {
      server: { host: "127.0.0.1", port: 0 },
      dataDir: root,
      provider: {
        api: "openai-completions",
        baseUrl,
        apiKey: "test-key",
        model: "test-model",
        reasoning: "minimal",
        contextWindow: 128000,
        maxTokens: 4096,
        headers: {},
      },
      image: { api: "openai-images", model: "test-img", baseUrl, apiKey: "test-key", headers: {} },
      logging: { dir: logDir, level: "error" },
    } as AppConfig;
    const log = { child() { return this; }, info() {}, warn() {}, error() {} } as unknown as Logger;
    const model = await createModelHandle(cfg.provider!, agentDir);
    const deps: AgentDeps = { cfg, model, agentDir, systemTpl: "", log, skillsDir };
    const sessions = new SessionService(store, deps, log);
    const server = startServer({ cfg, sessions, log, webDir: root, skillsDir });

    try {
      const apiRes = await fetch(`http://127.0.0.1:${server.port}/api/skills`);
      expect(apiRes.status).toBe(200);
      const apiJson = (await apiRes.json()) as { skills: Array<{ name: string; description: string }> };
      expect(apiJson.skills).toEqual([{ name: "grill-me", description: "测试深度访谈技能" }]);

      // 验证 Live2D 会话通过 AgentHost.openEngine 自动注入技能摘要与 read_skill 工具
      const l2dMeta = await store.create("l2d-skill", new Blob(["psd"]), "a.psd");
      const l2dHost = await AgentHost.openEngine(deps, l2dMeta, store.paths(l2dMeta.id), [], "基础提示");
      const done = new Promise<void>((resolve) => {
        const unsub = l2dHost.subscribe((e) => {
          if (e.type === "status" && !e.busy) {
            unsub();
            resolve();
          }
        });
      });
      l2dHost.send("你好", []);
      await done;
      l2dHost.dispose();

      expect(capturedBodies.length).toBeGreaterThanOrEqual(1);
      expect(capturedBodies[0]).toContain("grill-me");
      expect(capturedBodies[0]).toContain("测试深度访谈技能");
      expect(capturedBodies[0]).toContain("read_skill");
    } finally {
      await sessions.shutdown();
      await server.stop(true);
      providerServer.stop(true);
    }
  });
});
