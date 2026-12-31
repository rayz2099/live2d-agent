import { createCanvas } from "@napi-rs/canvas";
import { writePsdBuffer } from "ag-psd";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 项目沿用既有磁盘身份，新增生命周期字段不得改写历史会话输入。
import { PsdDocStore } from "../src/psd-doc";
import { ensureProjectThumbnailPath, resolveProjectThumbnailPath, SessionNotFound, SessionStore } from "../src/session/store";

function makeTinyPsd(): Uint8Array<ArrayBuffer> {
  const cvs = createCanvas(8, 8);
  const ctx = cvs.getContext("2d");
  ctx.fillStyle = "#38bdf8";
  ctx.fillRect(1, 1, 6, 6);
  return Uint8Array.from(
    writePsdBuffer({
      width: 8,
      height: 8,
      canvas: cvs as unknown as HTMLCanvasElement,
      children: [{ name: "body", canvas: cvs as unknown as HTMLCanvasElement }],
    }),
  );
}

test("创建、读取、列表按时间倒序", async () => {
  const store = new SessionStore(await mkdtemp(join(tmpdir(), "l2a-store-")));
  const a = await store.create("甲", new Blob(["psd-a"]), "a.psd");
  await Bun.sleep(1100);
  const b = await store.create("乙", new Blob(["psd-bb"]), "b.psd");
  expect(await store.get(a.id)).toEqual(a);
  expect(b.psdBytes).toBe(6);
  expect(await Bun.file(store.paths(b.id).psd).text()).toBe("psd-bb");
  expect((await store.list()).map((m) => m.id)).toEqual([b.id, a.id]);
});

test("项目输入格式保持真实扩展名，不把成品工程伪装为 PSD", async () => {
  const store = new SessionStore(await mkdtemp(join(tmpdir(), "l2a-project-input-")));
  const a = await store.create("CMO", new Blob(["cmo"]), "author.cmo3", "cmo3");
  expect(store.inputPath(a)).toEndWith("input.cmo3");
  expect(await Bun.file(store.inputPath(a)).text()).toBe("cmo");
  expect(await Bun.file(store.paths(a.id).psd).exists()).toBe(false);
  const b = await store.create("编辑", new Blob(["editor"]), "work.live2d-editor", "live2d-editor");
  expect(store.inputPath(b)).toEndWith("input.live2d-editor");
});

test("最近打开与保存独立记录，空项目不伪造导出状态", async () => {
  const store = new SessionStore(await mkdtemp(join(tmpdir(), "l2a-project-recent-")));
  const a = await store.create("A", new Blob(["a"]), "a.psd");
  await Bun.sleep(20);
  const b = await store.create("B", new Blob(["b"]), "b.psd");
  const before = await store.summary(a);
  expect(before.savedAt).toBeNull();
  expect(before.lastExportAt).toBeNull();
  await Bun.sleep(20);
  await store.touch(a.id);
  expect((await store.recent()).map((m) => m.id)).toEqual([a.id, b.id]);
  expect((await store.summary(await store.get(a.id))).savedAt).toBeNull();
  const editorProj = join(store.paths(a.id).root, "live2d-editor", "project.json");
  await mkdir(join(store.paths(a.id).root, "live2d-editor"), { recursive: true });
  await Bun.write(editorProj, "snapshot");
  expect((await store.summary(a)).savedAt).not.toBeNull();
  expect((await store.summary(a)).lastExportAt).toBeNull();
});

test("非法或不存在的会话 ID 报错，防止路径穿越", async () => {
  const store = new SessionStore(await mkdtemp(join(tmpdir(), "l2a-store-")));
  expect(() => store.paths("../etc")).toThrow(SessionNotFound);
  expect(store.get("20260101-000000-abcd")).rejects.toThrow(SessionNotFound);
});

test("移入回收站保留磁盘数据，支持列表查询与一键恢复", async () => {
  const store = new SessionStore(await mkdtemp(join(tmpdir(), "l2a-trash-")));
  const created = await store.create("角色甲", new Blob(["psd-data"]), "char.psd");
  await Bun.write(join(store.paths(created.id).root, "thumbnail.png"), "thumb");

  const trashed = await store.trash(created.id);
  expect(trashed.trashedAt).toBeTruthy();
  expect(trashed.thumbnail).toBe(true);
  expect(await store.list()).toHaveLength(0);
  expect(store.get(created.id)).rejects.toThrow(SessionNotFound);

  const trashList = await store.listTrash();
  expect(trashList.map((m) => m.id)).toEqual([created.id]);
  expect(await Bun.file(store.trashPaths(created.id).psd).text()).toBe("psd-data");

  const restored = await store.restore(created.id);
  expect(restored.trashedAt).toBeUndefined();
  expect((await store.list()).map((m) => m.id)).toEqual([created.id]);
  expect(await store.listTrash()).toHaveLength(0);
  expect(await Bun.file(store.paths(created.id).psd).text()).toBe("psd-data");
});

test("重命名项目仅更新 session.yaml 中的展示名，不篡改 savedAt、lastOpenedAt 与目录 ID", async () => {
  const store = new SessionStore(await mkdtemp(join(tmpdir(), "l2a-rename-")));
  const created = await store.create("原始名称", new Blob(["psd-data"]), "char.psd");
  await store.touch(created.id);
  const paths = store.paths(created.id);
  await mkdir(join(paths.root, "live2d-editor"), { recursive: true });
  await Bun.write(join(paths.root, "live2d-editor", "project.json"), "snapshot-bytes");
  const touched = await store.get(created.id);
  const beforeSummary = await store.summary(touched);
  await Bun.sleep(25);

  const renamed = await store.rename(created.id, "  更新后名称  ");
  expect(renamed.id).toBe(created.id);
  expect(renamed.name).toBe("更新后名称");
  expect(renamed.createdAt).toBe(beforeSummary.createdAt);
  expect(renamed.lastOpenedAt).toBe(beforeSummary.lastOpenedAt);
  expect(renamed.savedAt).toBe(beforeSummary.savedAt);

  const reloaded = await store.get(created.id);
  expect(reloaded.name).toBe("更新后名称");
  expect(reloaded.lastOpenedAt).toBe(touched.lastOpenedAt);

  expect(store.rename(created.id, "   ")).rejects.toThrow("1~120");
  const tooLong = "甲".repeat(121);
  expect(store.rename(created.id, tooLong)).rejects.toThrow("1~120");

  await store.trash(created.id);
  expect(store.rename(created.id, "已进回收站")).rejects.toThrow(SessionNotFound);
});

test("项目缩略图按优先级自动解析项目内 PNG，兼容回收站并阻断越界软链接", async () => {
  const baseDir = await mkdtemp(join(tmpdir(), "l2a-thumb-"));
  const store = new SessionStore(join(baseDir, "sessions"));
  const created = await store.create("单图导入角色", new Blob(["psd-data"]), "luofei.psd");
  const root = store.paths(created.id).root;

  // 1. 尚无任何 PNG 时返回 false / null
  const empty = await store.summary(created);
  expect(empty.thumbnail).toBe(false);
  expect(empty.thumbnailUrl).toBeNull();

  // 2. 越界软链接不得被识别为有效缩略图
  const outsidePng = join(baseDir, "outside.png");
  await Bun.write(outsidePng, "outside-png");
  await symlink(outsidePng, join(root, "input.png"));
  expect(await resolveProjectThumbnailPath(root, created.engine)).toBeNull();

  // 3. 按从低到高优先级逐级覆盖验证
  const editorDir = join(root, "live2d-editor", "images");
  await mkdir(editorDir, { recursive: true });
  await Bun.write(join(editorDir, "part_b.png"), "part-b");
  await Bun.write(join(editorDir, "part_a.png"), "part-a");
  expect(await resolveProjectThumbnailPath(root, created.engine)).toEndWith(join("live2d-editor", "images", "part_a.png"));
  const withEditorPng = await store.summary(created);
  expect(withEditorPng.thumbnail).toBe(true);
  expect(withEditorPng.thumbnailUrl).toBe(`/api/projects/${created.id}/thumbnail`);

  await Bun.write(join(root, "attachments", "ref.png"), "att-png");
  expect(await resolveProjectThumbnailPath(root, created.engine)).toEndWith(join("attachments", "ref.png"));

  await mkdir(join(root, "psd-doc"), { recursive: true });
  await Bun.write(join(root, "psd-doc", "original.png"), "psd-doc-orig");
  expect(await resolveProjectThumbnailPath(root, created.engine)).toEndWith(join("psd-doc", "original.png"));

  await mkdir(join(root, "decompose"), { recursive: true });
  await Bun.write(join(root, "decompose", "original.png"), "decompose-orig");
  expect(await resolveProjectThumbnailPath(root, created.engine)).toEndWith(join("decompose", "original.png"));

  await Bun.write(join(root, "preview.png"), "preview-png");
  expect(await resolveProjectThumbnailPath(root, created.engine)).toEndWith("preview.png");

  await Bun.write(join(root, "thumbnail.png"), "thumb-png");
  expect(await resolveProjectThumbnailPath(root, created.engine)).toEndWith("thumbnail.png");

  // 4. 移入回收站后 thumbnailUrl 自动附带 ?trash=1
  const trashed = await store.trash(created.id);
  expect(trashed.thumbnail).toBe(true);
  expect(trashed.thumbnailUrl).toBe(`/api/projects/${created.id}/thumbnail?trash=1`);
});

test("仅有 input.psd 或 psd-doc 的 Spine 项目返回可生成缩略图并按需合成落盘缓存", async () => {
  const baseDir = await mkdtemp(join(tmpdir(), "l2a-spine-thumb-"));
  const store = new SessionStore(join(baseDir, "sessions"));
  const psdBytes = makeTinyPsd();

  // 场景 A：仅有合法 input.psd（尚无 psd-doc 与任何 PNG）
  const psdOnly = await store.create("spineboy-psd-only", new Blob([psdBytes]), "spineboy.psd", "psd", undefined, {
    engine: "spine-editor",
  });
  const psdOnlySummary = await store.summary(psdOnly);
  expect(psdOnlySummary.thumbnail).toBe(true);
  expect(psdOnlySummary.thumbnailUrl).toBe(`/api/projects/${psdOnly.id}/thumbnail`);

  const generatedA = await ensureProjectThumbnailPath(store.paths(psdOnly.id).root, psdOnly.engine);
  expect(generatedA).toEndWith("thumbnail.png");
  const bytesA = await Bun.file(generatedA!).bytes();
  expect(Array.from(bytesA.slice(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  // 场景 B：有 psd-doc（spine-editor/images 为空，模拟零拷贝建项的 spineboy-stress）
  const withPsdDoc = await store.create("spineboy-stress", new Blob([psdBytes]), "input.psd", "psd", undefined, {
    engine: "spine-editor",
  });
  const docRoot = store.paths(withPsdDoc.id).root;
  await mkdir(join(docRoot, "spine-editor", "images"), { recursive: true });
  const docStore = new PsdDocStore(docRoot);
  await docStore.initFromPsd(store.inputPath(withPsdDoc));

  // 未合成前静态 PNG 路径为 null，但 summary 已标示存在缩略图
  expect(await resolveProjectThumbnailPath(docRoot, withPsdDoc.engine)).toBeNull();
  const docSummary = await store.summary(withPsdDoc);
  expect(docSummary.thumbnail).toBe(true);
  expect(docSummary.thumbnailUrl).toBe(`/api/projects/${withPsdDoc.id}/thumbnail`);

  const generatedB = await ensureProjectThumbnailPath(docRoot, withPsdDoc.engine);
  expect(generatedB).toEndWith("thumbnail.png");
  const bytesB = await Bun.file(generatedB!).bytes();
  expect(Array.from(bytesB.slice(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  // 落盘缓存后静态探测直接命中 thumbnail.png
  expect(await resolveProjectThumbnailPath(docRoot, withPsdDoc.engine)).toBe(generatedB);
});
