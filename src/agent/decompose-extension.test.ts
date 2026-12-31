import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DecomposeService } from "../decompose/service";
import { encodePngRgba, type RgbaBuffer } from "../psd-doc";
import { createDecomposeExtension } from "./decompose-extension";

function makeSolidBuffer(w: number, h: number, rgba: [number, number, number, number]): RgbaBuffer {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = rgba[0];
    data[i * 4 + 1] = rgba[1];
    data[i * 4 + 2] = rgba[2];
    data[i * 4 + 3] = rgba[3];
  }
  return { width: w, height: h, data };
}

type RegisteredTool = {
  name: string;
  execute: (
    id: string,
    params: Record<string, unknown>,
  ) => Promise<{ content: Array<{ type: string; text?: string }>; details?: Record<string, unknown> }>;
};

async function createHarness() {
  const dir = await mkdtemp(join(tmpdir(), "l2a-dec-edit-doc-"));
  await mkdir(join(dir, "decompose"), { recursive: true });
  await Bun.write(join(dir, "decompose", "original.png"), encodePngRgba(makeSolidBuffer(32, 32, [60, 120, 200, 255])));

  const svc = new DecomposeService({
    sessionId: "20261231-120000-aa01",
    sessionDir: dir,
    engine: "live2d",
  });
  const ext = createDecomposeExtension({
    sessionId: svc.sessionId,
    service: svc,
    onPublishToEngine: async (_sid, p) => p,
  });
  const tools = new Map<string, RegisteredTool>();
  ext({
    registerTool(t: RegisteredTool) {
      tools.set(t.name, t);
    },
  } as never);
  return {
    dir,
    svc,
    editDoc: tools.get("psd_edit_doc")!,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

describe("psd_edit_doc 支持 add_layer 与 replace_layer_pixels", () => {
  test("支持 file_path 与 pixels_base64/data URL 新增与原位替换图层", async () => {
    const h = await createHarness();
    try {
      const redPng = encodePngRgba(makeSolidBuffer(12, 10, [255, 0, 0, 255]));
      const greenPng = encodePngRgba(makeSolidBuffer(8, 6, [0, 255, 0, 255]));
      const bluePng = encodePngRgba(makeSolidBuffer(14, 14, [0, 0, 255, 255]));
      const redPath = join(h.dir, "red.png");
      const bluePath = join(h.dir, "blue.png");
      await writeFile(redPath, redPng);
      await writeFile(bluePath, bluePng);

      const addRes = await h.editDoc.execute("t1", {
        summary: "通过 file_path 与 pixels_base64 新增两层",
        ops: [
          { op: "add_layer", name: "红方块", left: 2, top: 3, file_path: redPath },
          {
            op: "add_layer",
            name: "绿方块",
            left: 10,
            top: 12,
            pixels_base64: `data:image/png;base64,${Buffer.from(greenPng).toString("base64")}`,
          },
        ],
      });
      const added = JSON.parse(addRes.content[0]!.text!) as {
        revId: string;
        layers: Array<{ lyid: number; name: string; left: number; top: number; width: number; height: number }>;
      };
      expect(added.revId).toBe("rev-0002");
      const redLayer = added.layers.find((l) => l.name === "红方块")!;
      const greenLayer = added.layers.find((l) => l.name === "绿方块")!;
      expect(redLayer).toMatchObject({ left: 2, top: 3, width: 12, height: 10 });
      expect(greenLayer).toMatchObject({ left: 10, top: 12, width: 8, height: 6 });

      // 使用 file_path 与裸 base64 原位替换像素，验证 lyid 保持不变
      const repRes = await h.editDoc.execute("t2", {
        summary: "原位替换红绿两层像素",
        ops: [
          { op: "replace_layer_pixels", lyid: redLayer.lyid, left: 4, top: 5, file_path: bluePath },
          {
            op: "replace_layer_pixels",
            lyid: greenLayer.lyid,
            left: 6,
            top: 7,
            pixels_base64: Buffer.from(redPng).toString("base64"),
          },
        ],
      });
      const replaced = JSON.parse(repRes.content[0]!.text!) as {
        revId: string;
        layers: Array<{ lyid: number; name: string; left: number; top: number; width: number; height: number }>;
      };
      expect(replaced.revId).toBe("rev-0003");
      expect(replaced.layers.find((l) => l.lyid === redLayer.lyid)).toMatchObject({
        name: "红方块",
        left: 4,
        top: 5,
        width: 14,
        height: 14,
      });
      expect(replaced.layers.find((l) => l.lyid === greenLayer.lyid)).toMatchObject({
        name: "绿方块",
        left: 6,
        top: 7,
        width: 12,
        height: 10,
      });
    } finally {
      await h.cleanup();
    }
  });

  test("路径不存在、非普通文件、非 PNG 与参数冲突均显式报错", async () => {
    const h = await createHarness();
    try {
      const validPng = encodePngRgba(makeSolidBuffer(4, 4, [255, 255, 0, 255]));
      const validB64 = Buffer.from(validPng).toString("base64");
      const textPath = join(h.dir, "fake.png");
      await writeFile(textPath, "not a png file");

      await expect(
        h.editDoc.execute("e1", {
          summary: "missing path",
          ops: [{ op: "add_layer", name: "x", left: 0, top: 0, file_path: join(h.dir, "nope.png") }],
        }),
      ).rejects.toThrow(/无法访问 file_path/);

      await expect(
        h.editDoc.execute("e2", {
          summary: "directory path",
          ops: [{ op: "add_layer", name: "x", left: 0, top: 0, file_path: h.dir }],
        }),
      ).rejects.toThrow(/不是普通文件/);

      await expect(
        h.editDoc.execute("e3", {
          summary: "fake png",
          ops: [{ op: "add_layer", name: "x", left: 0, top: 0, file_path: textPath }],
        }),
      ).rejects.toThrow(/不是有效的 PNG 文件/);

      await expect(
        h.editDoc.execute("e4", {
          summary: "bad base64",
          ops: [{ op: "add_layer", name: "x", left: 0, top: 0, pixels_base64: "bm90LXBuZw==" }],
        }),
      ).rejects.toThrow(/不是有效的 PNG 字节数据/);

      await expect(
        h.editDoc.execute("e5", {
          summary: "both sources",
          ops: [{ op: "add_layer", name: "x", left: 0, top: 0, file_path: textPath, pixels_base64: validB64 }],
        }),
      ).rejects.toThrow(/必须且只能提供 file_path 或 pixels_base64 之一/);

      await expect(
        h.editDoc.execute("e6", {
          summary: "no source",
          ops: [{ op: "replace_layer_pixels", lyid: 1, left: 0, top: 0 }],
        }),
      ).rejects.toThrow(/必须且只能提供 file_path 或 pixels_base64 之一/);
    } finally {
      await h.cleanup();
    }
  });
});
