import { afterEach, expect, test } from "bun:test";
import { createProject, folderForm } from "./model";
const original = globalThis.fetch;
afterEach(() => { globalThis.fetch = original; });

/** 浏览器目录上传的相对路径是资源包身份，不能扁平化。 */
function file(name: string, path: string) {
  const value = new File(["test"], name);
  Object.defineProperty(value, "webkitRelativePath", { value: path });
  return value;
}
test("文件夹上传保留层级并排除隐藏与非模型文件", () => {
  const files = [file("a.psd", "models/a.psd"), file("a.png", "models/textures/a.png"), file("note.txt", "models/note.txt"), file("a.json", "models/.private/a.json")];
  const upload = folderForm(files);
  expect(upload.count).toBe(2);
  expect(upload.skipped).toBe(2);
  expect(JSON.parse(String(upload.form.get("paths")))).toEqual(["models/a.psd", "models/textures/a.png"]);
  expect(upload.form.getAll("files")).toHaveLength(2);
});
test("没有模型文件直接报错，不发起空导入", () => {
  expect(() => folderForm([file("note.txt", "models/note.txt")])).toThrow("没有支持的模型");
});
test("创建和复制沿用现有接口，失败原样抛出", async () => {
  const calls: { path: string; body: unknown }[] = [];
  globalThis.fetch = (async (path: string, options: RequestInit) => {
    calls.push({ path, body: JSON.parse(String(options.body)) });
    return Response.json({ id: "new" });
  }) as typeof fetch;
  await createProject({ type: "asset", assetId: "a", mode: "input" }, "新项目");
  await createProject({ type: "copy-project", id: "old" }, "副本");
  expect(calls).toEqual([{ path: "/api/projects", body: { assetId: "a", mode: "input", name: "新项目" } }, { path: "/api/projects/old/copy", body: { name: "副本" } }]);
  globalThis.fetch = Object.assign(async () => Response.json({ error: "工程不可复制" }, { status: 400 }), { preconnect: original.preconnect });
  expect(createProject({ type: "copy-project", id: "old" }, "副本")).rejects.toThrow("工程不可复制");
});
