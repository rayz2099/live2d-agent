import { afterAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPsd } from "ag-psd";
import { DeliveryError, serveSessionExportDownload } from "./export-delivery";
import { closePsdDocWorker, encodePngRgba, PsdDocStore } from "./psd-doc";
import { exportProjectPsd, hasProjectPsd } from "./psd-export";
import type { SessionMeta } from "./session/store";

afterAll(closePsdDocWorker);

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "l2a-psd-export-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function makeSamplePng(): Uint8Array {
  const data = new Uint8ClampedArray(8 * 8 * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = 240;
    data[i + 1] = 120;
    data[i + 2] = 60;
    data[i + 3] = 255;
  }
  return encodePngRgba({ width: 8, height: 8, data });
}

function sampleMeta(overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: "20261201-120000-abcd",
    name: "毛衣鸟",
    createdAt: "2026-12-01T04:00:00.000Z",
    psdName: "bird.psd",
    psdBytes: 128,
    engine: "spine-editor",
    inputKind: "psd",
    ...overrides,
  };
}

test("psd-doc 已初始化时优先物化当前 HEAD 并支持直接下载 .psd", async () => {
  await withTempDir(async (dir) => {
    const sessionRoot = join(dir, "sessions", "20261201-120000-abcd");
    const dataDir = join(dir, "data");
    await mkdir(join(sessionRoot, "spine-editor"), { recursive: true });
    await Bun.write(join(sessionRoot, "spine-editor", "source.psd"), "STALE_SOURCE_PSD");

    const pngPath = join(dir, "base.png");
    await Bun.write(pngPath, makeSamplePng());
    const docStore = new PsdDocStore(sessionRoot);
    const rev = await docStore.initFromPng(pngPath, "角色底图");

    const meta = sampleMeta();
    expect(await hasProjectPsd(meta, sessionRoot)).toBe(true);

    const record = await exportProjectPsd({
      sessionId: meta.id,
      meta,
      sessionRoot,
      dataDir,
    });

    expect(record.target).toBe("psd");
    expect(record.historyNodeId).toBe(rev.revId);
    expect(record.fileName).toBe("毛衣鸟.psd");
    expect(record.filePath).toBe(join(record.outputDir!, "毛衣鸟.psd"));
    expect(record.downloadUrl).toBe(`/api/projects/${meta.id}/exports/download?file=${encodeURIComponent("毛衣鸟.psd")}`);
    expect(record.report).toEqual({ source: "psd-doc", revId: rev.revId });

    const outBytes = await Bun.file(record.filePath!).bytes();
    const parsed = readPsd(Buffer.from(outBytes), { skipLayerImageData: true, skipCompositeImageData: true });
    expect(parsed.width).toBe(8);
    expect(parsed.height).toBe(8);
    expect(parsed.children?.some((child) => child.name === "角色底图")).toBe(true);

    const res = await serveSessionExportDownload({
      sessionId: meta.id,
      projectName: meta.name,
      sessionRoot,
      reqUrl: `http://localhost/api/projects/${meta.id}/exports/download`,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/vnd.adobe.photoshop");
    expect(res.headers.get("Content-Disposition")).toContain(encodeURIComponent("毛衣鸟.psd"));
    const dlBytes = new Uint8Array(await res.arrayBuffer());
    expect(dlBytes.byteLength).toBe(outBytes.byteLength);
  });
});

test("无 psd-doc 时 spine-editor 回退 spine-editor/source.psd 且 live2d-editor 回退 input.psd 并支持自定义 outputDir", async () => {
  await withTempDir(async (dir) => {
    const dataDir = join(dir, "data");

    const spineRoot = join(dir, "sessions", "sp-1");
    await mkdir(join(spineRoot, "spine-editor"), { recursive: true });
    await Bun.write(join(spineRoot, "spine-editor", "source.psd"), "8BPS_SPINE_SOURCE");
    const spineMeta = sampleMeta({ id: "sp-1", name: "Spine角色", engine: "spine-editor", inputKind: "spine-editor" });
    expect(await hasProjectPsd(spineMeta, spineRoot)).toBe(true);

    const customSpineOut = join(dir, "custom-spine-out");
    const spineRec = await exportProjectPsd({
      sessionId: spineMeta.id,
      meta: spineMeta,
      sessionRoot: spineRoot,
      dataDir,
      outputDir: customSpineOut,
    });
    expect(spineRec.outputDir).toBe(customSpineOut);
    expect(spineRec.fileName).toBe("Spine角色.psd");
    expect(spineRec.report).toEqual({ source: "source-psd" });
    expect(await Bun.file(spineRec.filePath!).text()).toBe("8BPS_SPINE_SOURCE");

    const l2dRoot = join(dir, "sessions", "l2d-1");
    await mkdir(l2dRoot, { recursive: true });
    await Bun.write(join(l2dRoot, "input.psd"), "8BPS_L2D_INPUT");
    const l2dMeta = sampleMeta({ id: "l2d-1", name: "Live2D角色", engine: "live2d-editor", inputKind: "psd" });
    expect(await hasProjectPsd(l2dMeta, l2dRoot)).toBe(true);

    const l2dRec = await exportProjectPsd({
      sessionId: l2dMeta.id,
      meta: l2dMeta,
      sessionRoot: l2dRoot,
      dataDir,
    });
    expect(l2dRec.fileName).toBe("Live2D角色.psd");
    expect(l2dRec.report).toEqual({ source: "source-psd" });
    expect(await Bun.file(l2dRec.filePath!).text()).toBe("8BPS_L2D_INPUT");
  });
});

test("既无 psd-doc 也无源 PSD 时 hasProjectPsd 为 false 且 exportProjectPsd 抛出 404 不留空目录", async () => {
  await withTempDir(async (dir) => {
    const dataDir = join(dir, "data");
    const cmo3Root = join(dir, "sessions", "cmo3-1");
    await mkdir(cmo3Root, { recursive: true });
    const cmo3Meta = sampleMeta({ id: "cmo3-1", name: "模型工程", engine: "live2d-editor", inputKind: "cmo3", psdName: "m.cmo3" });

    expect(await hasProjectPsd(cmo3Meta, cmo3Root)).toBe(false);
    await expect(
      exportProjectPsd({
        sessionId: cmo3Meta.id,
        meta: cmo3Meta,
        sessionRoot: cmo3Root,
        dataDir,
      }),
    ).rejects.toThrow(DeliveryError);

    try {
      await exportProjectPsd({
        sessionId: cmo3Meta.id,
        meta: cmo3Meta,
        sessionRoot: cmo3Root,
        dataDir,
      });
    } catch (err) {
      expect(err).toBeInstanceOf(DeliveryError);
      expect((err as DeliveryError).status).toBe(404);
    }

    const outputSessionDir = join(dataDir, "output", cmo3Meta.id);
    if (existsSync(outputSessionDir)) {
      const children = await readdir(outputSessionDir);
      expect(children).toHaveLength(0);
    }

    const pngSpineRoot = join(dir, "sessions", "sp-png");
    await mkdir(join(pngSpineRoot, "spine-editor"), { recursive: true });
    const pngSpineMeta = sampleMeta({ id: "sp-png", name: "多图项目", engine: "spine-editor", inputKind: "spine-editor" });
    expect(await hasProjectPsd(pngSpineMeta, pngSpineRoot)).toBe(false);
  });
});
