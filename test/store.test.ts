import { expect, test } from "bun:test";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 项目沿用既有磁盘身份，新增生命周期字段不得改写历史会话输入。
import { SessionNotFound, SessionStore } from "../src/session/store";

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
