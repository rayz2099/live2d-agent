import { createCanvas } from "@napi-rs/canvas";
import { writePsdBuffer } from "ag-psd";
import { describe, expect, it } from "bun:test";

function makeTinyPsd(): Uint8Array<ArrayBuffer> {
  const cvs = createCanvas(4, 4);
  const ctx = cvs.getContext("2d");
  ctx.fillStyle = "#34d399";
  ctx.fillRect(0, 0, 4, 4);
  return Uint8Array.from(writePsdBuffer({ width: 4, height: 4, children: [{ name: "body", canvas: cvs as unknown as HTMLCanvasElement }] }));
}
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppConfig } from "../src/config";
import { ProjectUploadError } from "../src/library/project-create";
import type { Logger } from "../src/log";
import { McpGateway } from "../src/mcp/gateway";
import { mcpRoutes } from "../src/mcp/http";
import { MAX_MCP_UPLOAD_BYTES, resolveMcpUploadInput } from "../src/mcp/project-upload";
import { encodePngRgba } from "../src/psd-doc";
import { SessionService } from "../src/session/service";
import { SessionStore } from "../src/session/store";

const noopLog = {
  child() {
    return noopLog;
  },
  debug() {},
  info() {},
  warn() {},
  error() {},
} as unknown as Logger;

function makeTinyPng(): Uint8Array<ArrayBuffer> {
  const encoded = encodePngRgba({
    width: 2,
    height: 2,
    data: new Uint8ClampedArray([
      255, 0, 0, 255, 0, 255, 0, 255,
      0, 0, 255, 255, 255, 255, 255, 255,
    ]),
  });
  return new Uint8Array(encoded);
}

async function callMcpJsonRpc(
  mcpUrl: string,
  method: string,
  params: Record<string, unknown>,
  sessionId?: string,
) {
  const res = await fetch(mcpUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const sid = res.headers.get("mcp-session-id") ?? sessionId;
  const body = (await res.json()) as {
    result?: { content?: Array<{ type: string; text?: string }>; isError?: boolean };
    error?: { code: number; message: string };
  };
  return { status: res.status, sid, body };
}

describe("MCP project_create 文件上传解析", () => {
  it("支持 500MB 单文件上限常量并正确解析 file_path / file_base64 / file_url", async () => {
    expect(MAX_MCP_UPLOAD_BYTES).toBe(500 * 1024 * 1024);

    const root = await mkdtemp(join(tmpdir(), "mcp-upload-unit-"));
    const pngBytes = makeTinyPng();
    const localPngPath = join(root, "character.png");
    await Bun.write(localPngPath, pngBytes);

    const fileServer = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/remote/avatar.png" || url.pathname === "/download") {
          return new Response(new Uint8Array(pngBytes), {
            headers: { "Content-Type": "image/png", "Content-Length": String(pngBytes.byteLength) },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      // 1) file_path 正常读取
      const byPath = await resolveMcpUploadInput({ filePath: localPngPath });
      expect(byPath.source).toBe("file_path");
      expect(byPath.fileName).toBe("character.png");
      expect(new Uint8Array(await byPath.file.arrayBuffer())).toEqual(pngBytes);

      // 2) file_path 拒绝相对路径与不支持的扩展名
      await expect(resolveMcpUploadInput({ filePath: "relative.png" })).rejects.toBeInstanceOf(ProjectUploadError);
      const txtPath = join(root, "note.txt");
      await Bun.write(txtPath, "hello");
      await expect(resolveMcpUploadInput({ filePath: txtPath })).rejects.toBeInstanceOf(ProjectUploadError);

      // 3) file_base64 支持纯 Base64 与 data URI
      const b64 = Buffer.from(pngBytes).toString("base64");
      const byB64 = await resolveMcpUploadInput({
        fileBase64: `data:image/png;base64,${b64}`,
        fileName: "sprite.png",
      });
      expect(byB64.source).toBe("file_base64");
      expect(byB64.fileName).toBe("sprite.png");
      expect(new Uint8Array(await byB64.file.arrayBuffer())).toEqual(pngBytes);

      await expect(resolveMcpUploadInput({ fileBase64: b64 })).rejects.toBeInstanceOf(ProjectUploadError);
      await expect(
        resolveMcpUploadInput({ fileBase64: "not-valid-base64!!!", fileName: "bad.png" }),
      ).rejects.toBeInstanceOf(ProjectUploadError);

      // 4) file_url 支持内网/回环 HTTP 地址及 file_name 覆盖
      const urlBase = `http://127.0.0.1:${fileServer.port}`;
      const byUrl = await resolveMcpUploadInput({ fileUrl: `${urlBase}/remote/avatar.png` });
      expect(byUrl.source).toBe("file_url");
      expect(byUrl.fileName).toBe("avatar.png");
      expect(new Uint8Array(await byUrl.file.arrayBuffer())).toEqual(pngBytes);

      const byUrlOverride = await resolveMcpUploadInput({
        fileUrl: `${urlBase}/download`,
        fileName: "named.png",
      });
      expect(byUrlOverride.fileName).toBe("named.png");

      await expect(resolveMcpUploadInput({ fileUrl: "file:///etc/passwd", fileName: "a.png" })).rejects.toBeInstanceOf(
        ProjectUploadError,
      );
      await expect(resolveMcpUploadInput({ fileUrl: `${urlBase}/missing.png` })).rejects.toBeInstanceOf(
        ProjectUploadError,
      );
    } finally {
      await fileServer.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("MCP /mcp project_create 端到端上传建项", () => {
  it("支持通过 file_base64、file_path 与 file_url 创建 Live2D / Spine 工程并校验互斥参数", async () => {
    const root = await mkdtemp(join(tmpdir(), "mcp-upload-e2e-"));
    const dataDir = join(root, "data");
    const skillsDir = join(root, "skills");
    await mkdir(dataDir, { recursive: true });
    await mkdir(skillsDir, { recursive: true });

    const cfg: AppConfig = {
      server: { host: "127.0.0.1", port: 0 },
      dataDir,
      logging: { dir: join(root, "logs"), level: "error" },
    };
    const store = new SessionStore(dataDir);
    const sessions = new SessionService(
      store,
      { cfg, agentDir: join(root, "pi"), systemTpl: "角色：{{sessionName}} {{psdPath}} {{projectPath}}", log: noopLog, skillsDir },
      noopLog,
      dataDir,
    );
    const gateway = new McpGateway({ cfg, sessions, log: noopLog, skillsDir });
    const routes = mcpRoutes({ cfg, gateway, log: noopLog });

    const pngBytes = makeTinyPng();
    const localPsdBytes = makeTinyPsd();
    const localPsdPath = join(root, "model.psd");
    await Bun.write(localPsdPath, localPsdBytes);

    const fileServer = Bun.serve({
      port: 0,
      fetch() {
        return new Response(new Uint8Array(pngBytes), {
          headers: { "Content-Type": "image/png" },
        });
      },
    });

    const mcpServer = Bun.serve({
      port: 0,
      routes: {
        "/mcp": routes["/mcp"],
      },
    });

    try {
      const mcpUrl = `http://127.0.0.1:${mcpServer.port}/mcp`;
      const init = await callMcpJsonRpc(mcpUrl, "initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      });
      expect(init.status).toBe(200);
      const sid = init.sid!;
      expect(sid).toBeTruthy();

      // 1) file_base64 上传 PNG 创建 Live2D 工程（自动封包单层 PSD + original.png）
      const b64Res = await callMcpJsonRpc(
        mcpUrl,
        "tools/call",
        {
          name: "project_create",
          arguments: {
            file_base64: Buffer.from(pngBytes).toString("base64"),
            file_name: "hero.png",
            name: "MCPBase64平面图",
          },
        },
        sid,
      );
      expect(b64Res.body.error).toBeUndefined();
      const b64Payload = JSON.parse(b64Res.body.result!.content![0]!.text!) as {
        ok: boolean;
        source: string;
        file_name: string;
        project: { id: string; name: string; engine: string; inputKind: string; psdBytes: number };
      };
      expect(b64Payload.ok).toBe(true);
      expect(b64Payload.source).toBe("file_base64");
      expect(b64Payload.file_name).toBe("hero.png");
      expect(b64Payload.project.name).toBe("MCPBase64平面图");
      expect(b64Payload.project.engine).toBe("live2d-editor");
      expect(b64Payload.project.inputKind).toBeUndefined();
      expect(b64Payload.project.psdBytes).toBeGreaterThan(0);
      expect(await Bun.file(join(store.paths(b64Payload.project.id).root, "decompose", "original.png")).exists()).toBe(
        true,
      );

      // 2) file_path 上传本地 PSD 创建 Live2D 工程
      const pathRes = await callMcpJsonRpc(
        mcpUrl,
        "tools/call",
        {
          name: "project_create",
          arguments: {
            file_path: localPsdPath,
          },
        },
        sid,
      );
      expect(pathRes.body.error).toBeUndefined();
      const pathPayload = JSON.parse(pathRes.body.result!.content![0]!.text!) as {
        ok: boolean;
        source: string;
        project: { id: string; name: string; inputKind?: string };
      };
      expect(pathPayload.ok).toBe(true);
      expect(pathPayload.source).toBe("file_path");
      expect(pathPayload.project.name).toBe("model");
      expect(pathPayload.project.inputKind).toBeUndefined();
      expect(new Uint8Array(await Bun.file(store.paths(pathPayload.project.id).psd).bytes())).toEqual(localPsdBytes);

      // 3) file_url（内网地址）上传 PNG 创建 Spine 工程
      const urlRes = await callMcpJsonRpc(
        mcpUrl,
        "tools/call",
        {
          name: "project_create",
          arguments: {
            file_url: `http://127.0.0.1:${fileServer.port}/character.png`,
            engine: "spine-editor",
            name: "MCPSpine远程图",
          },
        },
        sid,
      );
      expect(urlRes.body.error).toBeUndefined();
      const urlPayload = JSON.parse(urlRes.body.result!.content![0]!.text!) as {
        ok: boolean;
        source: string;
        project: { id: string; name: string; engine: string; inputKind: string };
      };
      expect(urlPayload.ok).toBe(true);
      expect(urlPayload.source).toBe("file_url");
      expect(urlPayload.project.engine).toBe("spine-editor");
      expect(urlPayload.project.inputKind).toBeUndefined();
      // 单源架构零冗余：仅初始化 psd-doc/ 与 project.json，不再急切复制 source.psd
      expect(await Bun.file(join(store.paths(urlPayload.project.id).root, "psd-doc", "head.json")).exists()).toBe(true);
      expect(await Bun.file(join(store.paths(urlPayload.project.id).root, "spine-editor", "source.psd")).exists()).toBe(false);

      // 4) 互斥参数与 mode=copy 拦截（JSON-RPC -32602）
      const conflictRes = await callMcpJsonRpc(
        mcpUrl,
        "tools/call",
        {
          name: "project_create",
          arguments: {
            asset_id: "sample",
            file_path: localPsdPath,
          },
        },
        sid,
      );
      expect(conflictRes.body.error?.code).toBe(-32602);

      const copyModeRes = await callMcpJsonRpc(
        mcpUrl,
        "tools/call",
        {
          name: "project_create",
          arguments: {
            file_path: localPsdPath,
            mode: "copy",
          },
        },
        sid,
      );
      expect(copyModeRes.body.error?.code).toBe(-32602);

      const emptyRes = await callMcpJsonRpc(
        mcpUrl,
        "tools/call",
        {
          name: "project_create",
          arguments: {},
        },
        sid,
      );
      expect(emptyRes.body.error?.code).toBe(-32602);
    } finally {
      await fileServer.stop(true);
      await mcpServer.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  });
});
