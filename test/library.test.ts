import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import { writePsd } from "ag-psd";
import { AssetLibrary, LibraryError } from "../src/library";
import type { Logger } from "../src/log";
import { Live2dEditorStore } from "../src/live2d-editor/store";
import { SpineEditorStore } from "../src/spine-editor/store";
import { SessionStore } from "../src/session/store";
import type { SessionService } from "../src/session/service";
import { workbenchRoutes } from "../src/workbench-routes";
import { assetBadgeLabel, createProject } from "../web/features/library/model";

let root: string;
let data: string;
let repo: string;
let lib: AssetLibrary;

async function put(path: string, value: string | object = "fixture") {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof value === "string" ? value : JSON.stringify(value));
}
async function model(folder: string, name = "avatar", refs: object = {}) {
  await put(resolve(folder, `${name}.model3.json`), {
    Version: 3,
    FileReferences: { Moc: `${name}.moc3`, Textures: ["textures/0.png"], ...refs },
  });
  await put(resolve(folder, `${name}.moc3`));
  await put(resolve(folder, "textures/0.png"));
}

beforeEach(async () => {
  root = await mkdtemp(resolve(tmpdir(), "asset-library-"));
  // macOS 的 /var 本身是软链接；用规范根路径隔离真正的资源越界测试。
  root = await realpath(root);
  data = resolve(root, "data");
  repo = resolve(root, "repo");
  await mkdir(repo, { recursive: true });
  lib = new AssetLibrary(data, repo);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe("folder asset library", () => {
  test("seeds actual example assets and metadata without exposing provenance or sessions", async () => {
    const example = resolve(repo, "data/examples/starter");
    await put(resolve(example, "input.psd"));
    await put(resolve(example, "preview.png"));
    await put(resolve(example, "provenance.json"), { owner: "fixture" });
    await put(resolve(repo, "config/examples.json"), { samples: [{ psd: "data/examples/starter/input.psd", scope: "呼吸练习" }] });
    await put(resolve(data, "sessions/hidden/input.psd"));
    const assets = await lib.list();
    expect(assets).toHaveLength(1);
    const asset = assets[0]!;
    expect(asset.example).toBe(true);
    expect(asset.description).toBe("呼吸练习");
    expect(asset.previewUrl).toBe(`${asset.baseUrl}preview.png`);
    expect(await (await lib.file(asset.id, "preview.png")).text()).toBe("fixture");
    await expect(lib.file(asset.id, "provenance.json")).rejects.toBeInstanceOf(LibraryError);
    const text = await readFile(resolve(data, "library/catalog.json"), "utf8");
    expect(JSON.parse(text).assets).toHaveLength(1);
  });

  test("register discovers every PSD and model separately; IDs persist across reloads", async () => {
    const folder = resolve(root, "input");
    await put(resolve(folder, "source/input.psd"));
    await model(resolve(folder, "rig/a"));
    await model(resolve(folder, "rig/b"), "second");
    const assets = await lib.register(folder);
    expect(assets).toHaveLength(3);
    expect(assets.filter((a) => a.kind === "live2d")).toHaveLength(2);
    const psd = assets.find((a) => a.kind === "psd")!;
    expect(await lib.sourcePath(psd.id)).toBe(resolve(folder, "source/input.psd"));
    const reload = new AssetLibrary(data, repo);
    expect((await reload.list()).map((a) => a.id).sort()).toEqual(assets.map((a) => a.id).sort());
    const fresh = await lib.register(folder);
    expect(fresh.map((a) => a.id)).toEqual(assets.map((a) => a.id));
    await expect(lib.sourcePath(assets.find((a) => a.kind === "live2d")!.id)).rejects.toThrow("不是 PSD");
    await expect(lib.register("relative/path")).rejects.toThrow("绝对");
    await expect(lib.get("absent")).rejects.toMatchObject({ status: 404 });
  });

  test("model3 validates every declared reference and only exposes associated files", async () => {
    const folder = resolve(root, "model");
    await model(folder, "avatar", {
      Physics: "avatar.physics3.json", Pose: "missing.pose3.json", UserData: "avatar.userdata3.json",
      DisplayInfo: "avatar.cdi3.json", Expressions: [{ File: "expressions/smile.exp3.json" }],
      Motions: { Idle: [{ File: "motions/idle.motion3.json", Sound: "sound.wav" }] },
    });
    for (const file of ["avatar.physics3.json", "avatar.userdata3.json", "avatar.cdi3.json", "expressions/smile.exp3.json", "motions/idle.motion3.json"]) await put(resolve(folder, file), {});
    await put(resolve(folder, "sound.wav"));
    await put(resolve(folder, "private.json"), { private: true });
    await put(resolve(folder, "run.js"), "secret");
    const [asset] = await lib.register(folder);
    expect(asset!.issues).toHaveLength(1);
    expect(asset!.issues[0]).toContain("missing.pose3.json");
    expect(asset!.version).toBe("3");
    for (const file of ["avatar.moc3", "textures/0.png", "expressions/smile.exp3.json", "motions/idle.motion3.json", "sound.wav"]) expect((await lib.file(asset!.id, file)).size).toBeGreaterThan(0);
    for (const file of ["private.json", "run.js", "../input.psd", "/etc/passwd", "textures\\0.png", "%2e%2e/private.json", ".env"]) await expect(lib.file(asset!.id, file)).rejects.toMatchObject({ status: 403 });
  });

  test("rejects reference escape, symlink files and links swapped after registration", async () => {
    const folder = resolve(root, "model");
    await model(folder, "avatar", { Physics: "../outside.json", Pose: "secrets.json" });
    await put(resolve(root, "outside.json"), { hidden: true });
    await put(resolve(folder, "secrets.json"), { hidden: true });
    await put(resolve(root, "outside.png"), "outside");
    await symlink(resolve(root, "outside.png"), resolve(folder, "preview.png"));
    const [asset] = await lib.register(folder);
    expect(asset!.issues.some((s) => s.includes("非法引用"))).toBe(true);
    expect(asset!.previewUrl).toBeUndefined();
    await unlink(resolve(folder, "textures/0.png"));
    await symlink(resolve(root, "outside.png"), resolve(folder, "textures/0.png"));
    await expect(lib.file(asset!.id, "textures/0.png")).rejects.toMatchObject({ status: 403 });
    const linked = resolve(folder, "external");
    await symlink(root, linked);
    expect(await lib.register(folder)).toHaveLength(1);
  });

  test("Spine detection pairs same-name atlas, includes all pages and reports ambiguity", async () => {
    const folder = resolve(root, "spine");
    await put(resolve(folder, "hero.json"), { skeleton: { spine: "4.2.0" }, bones: [{ name: "root" }] });
    await put(resolve(folder, "hero.atlas"), "page1.png\nsize: 2,2\nformat: RGBA8888\nregion\n  bounds: 0,0,2,2\n\npage2.png\nsize: 2,2\n");
    await put(resolve(folder, "other.atlas"), "other.png\nsize: 2,2\n");
    await put(resolve(folder, "page1.png"));
    await put(resolve(folder, "page2.png"));
    await put(resolve(folder, "other.json"), { unrelated: true });
    await put(resolve(folder, "binary.skel"));
    await put(resolve(folder, "project.spine"));
    const assets = await lib.register(folder);
    expect(assets).toHaveLength(3);
    const hero = assets.find((a) => a.entry === "hero.json")!;
    expect(hero.kind).toBe("spine");
    expect(hero.version).toBe("4.2.0");
    expect(hero.issues).toEqual([]);
    expect((await lib.file(hero.id, "page2.png")).size).toBeGreaterThan(0);
    await expect(lib.file(hero.id, "other.atlas")).rejects.toMatchObject({ status: 403 });
    expect(assets.find((a) => a.entry === "binary.skel")!.issues.join()).toContain("多个 atlas");
    const native = assets.find((a) => a.entry === "project.spine")!;
    expect(native.supported).toBe(false);
    expect(native.issues.join()).toContain("不支持播放");
  });

  test("single atlas pairs explicitly, missing page reported, malformed model remains diagnosable", async () => {
    const folder = resolve(root, "broken");
    await put(resolve(folder, "hero.skel"));
    await put(resolve(folder, "shared.atlas"), "missing.png\nsize: 2,2\n");
    await put(resolve(folder, "broken.model3.json"), "{bad");
    const assets = await lib.register(folder);
    expect(assets).toHaveLength(2);
    expect(assets.find((a) => a.entry === "hero.skel")!.issues.join()).toContain("missing.png");
    expect(assets.find((a) => a.kind === "live2d")!.issues.join()).toContain("JSON 无法解析");
  });

  test("editable source is exact same-name cmo3 only and not publicly served", async () => {
    const folder = resolve(root, "editable");
    await model(folder);
    await model(folder, "second");
    await put(resolve(folder, "avatar.cmo3"));
    const assets = await lib.register(folder);
    const avatar = assets.find((a) => a.name === "avatar")!;
    expect(avatar.editableEntry).toBe("avatar.cmo3");
    expect(await lib.editablePath(avatar.id)).toBe(resolve(folder, "avatar.cmo3"));
    await expect(lib.file(avatar.id, "avatar.cmo3")).rejects.toMatchObject({ status: 403 });
    await expect(lib.editablePath(assets.find((a) => a.name === "second")!.id)).rejects.toThrow("仅运行包");
  });

  test("folder upload preserves paths and does not silently pick one candidate", async () => {
    const assets = await lib.registerFiles([
      { path: "pack/input.psd", file: new Blob(["psd"]) },
      { path: "pack/rig/hero.skel", file: new Blob(["skel"]) },
      { path: "pack/rig/hero.atlas", file: new Blob(["page.png\nsize: 2,2\n"]) },
      { path: "pack/rig/page.png", file: new Blob(["image"]) },
    ]);
    expect(assets).toHaveLength(2);
    expect(assets.every((a) => a.folder.startsWith(resolve(data, "input")))).toBe(true);
    expect(assets.find((a) => a.kind === "spine")!.issues).toEqual([]);
    for (const path of ["../escape.psd", ".env", "pack/run.js", "/tmp/input.psd"]) await expect(lib.registerFiles([{ path, file: new Blob(["bad"]) }])).rejects.toBeInstanceOf(LibraryError);
    await expect(lib.registerFiles([{ path: "input.psd", file: new Blob(["x"]) }, { path: "input.psd", file: new Blob(["y"]) }])).rejects.toThrow("重复");
  });

  test("serial concurrent registration preserves both catalog entries", async () => {
    const a = resolve(root, "a");
    const b = resolve(root, "b");
    await put(resolve(a, "a.psd"));
    await put(resolve(b, "b.psd"));
    await Promise.all([lib.register(a), lib.register(b)]);
    expect(await lib.list()).toHaveLength(2);
    const reload = new AssetLibrary(data, repo);
    expect(await reload.list()).toHaveLength(2);
  });

  test("v2 catalog from previous build migrates cleanly back to v1", async () => {
    const folder = resolve(root, "v2");
    await put(resolve(folder, "char.psd"));
    const [created] = await lib.register(folder);
    const catalogFile = resolve(data, "library/catalog.json");
    const doc = JSON.parse(await Bun.file(catalogFile).text());
    doc.version = 2;
    doc.assets[0].registration = { libraryKey: "old", root: folder, relativeEntry: "char.psd" };
    doc.assets[0].asset.inspectionRef = { stableId: "x", revision: "y" };
    await Bun.write(catalogFile, JSON.stringify(doc));
    const reload = new AssetLibrary(data, repo);
    const listed = await reload.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]!.id).toBe(created!.id);
    expect("inspectionRef" in listed[0]!).toBe(false);
    expect(JSON.parse(await Bun.file(catalogFile).text()).version).toBe(1);
  });

  test("Spine -pro/-ess pairs -pma atlas deterministically and deduplicates .skel/.spine", async () => {
    const folder = resolve(root, "spineboy_43");
    const exportDir = resolve(folder, "export");
    const skeletonJson = { skeleton: { spine: "4.3.75-beta" }, bones: [{ name: "root" }] };
    await put(resolve(folder, "spineboy-ess.spine"), "binary-ess");
    await put(resolve(folder, "spineboy-pro.spine"), "binary-pro");
    await put(resolve(exportDir, "spineboy-ess.json"), skeletonJson);
    await put(resolve(exportDir, "spineboy-ess.skel"), "skel-ess");
    await put(resolve(exportDir, "spineboy-pro.json"), skeletonJson);
    await put(resolve(exportDir, "spineboy-pro.skel"), "skel-pro");
    await put(resolve(exportDir, "spineboy.atlas"), "spineboy.png\nsize: 2,2\n");
    await put(resolve(exportDir, "spineboy-pma.atlas"), "spineboy-pma.png\nsize: 2,2\n\tpma: true\n");
    await put(resolve(exportDir, "spineboy-run.atlas"), "spineboy-run.png\nsize: 2,2\n");
    await put(resolve(exportDir, "spineboy.png"), "std");
    await put(resolve(exportDir, "spineboy-pma.png"), "pma");
    await put(resolve(exportDir, "spineboy-run.png"), "run");

    const assets = await lib.register(folder);
    expect(assets).toHaveLength(2);
    expect(assets.some((a) => a.supported === false)).toBe(false);

    const ess = assets.find((a) => a.entry === "spineboy-ess.json")!;
    const pro = assets.find((a) => a.entry === "spineboy-pro.json")!;
    expect(ess.atlas).toBe("spineboy-pma.atlas");
    expect(pro.atlas).toBe("spineboy-pma.atlas");
    expect(ess.companionFiles).toEqual(["spineboy-ess.skel"]);
    expect(pro.companionFiles).toEqual(["spineboy-pro.skel"]);
    expect(ess.editableEntry).toBe("spineboy-ess.spine");
    expect(pro.editableEntry).toBe("spineboy-pro.spine");
    expect(ess.sourceFormat).toBe("spine");
    expect(pro.sourceFormat).toBe("spine");
    expect(ess.issues).toEqual([]);
    expect(pro.issues).toEqual([]);

    expect(await (await lib.file(pro.id, "spineboy-pma.png")).text()).toBe("pma");
    await expect(lib.file(pro.id, "spineboy.atlas")).rejects.toMatchObject({ status: 403 });
    await expect(lib.file(pro.id, "spineboy-run.atlas")).rejects.toMatchObject({ status: 403 });
    await expect(lib.file(pro.id, "spineboy-pro.spine")).rejects.toMatchObject({ status: 403 });
    await expect(lib.editablePath(pro.id)).rejects.toThrow("不支持该编辑源格式");
  });

  test("Spine keeps standalone .skel when .json is absent or non-Spine, and keeps orphan .spine", async () => {
    const folder = resolve(root, "mixed-spine");
    const validSpine = { skeleton: { spine: "4.3.13" }, bones: [{ name: "root" }] };
    await put(resolve(folder, "owl-pro.json"), validSpine);
    await put(resolve(folder, "owl-pro.skel"), "dup-skel");
    await put(resolve(folder, "owl-pro.atlas"), "owl-pro.png\nsize: 2,2\n");
    await put(resolve(folder, "owl-pro.png"), "png");
    await put(resolve(folder, "nonspine.json"), { hello: "world" });
    await put(resolve(folder, "nonspine.skel"), "kept-skel");
    const orphanDir = resolve(root, "orphan-spine");
    await put(resolve(orphanDir, "alone.spine"), "native-only");

    const assets = await lib.register(folder);
    expect(assets).toHaveLength(2);
    const owl = assets.find((a) => a.entry === "owl-pro.json")!;
    expect(owl.atlas).toBe("owl-pro.atlas");
    expect(owl.companionFiles).toEqual(["owl-pro.skel"]);
    const nonspine = assets.find((a) => a.entry === "nonspine.skel")!;
    expect(nonspine.atlas).toBe("owl-pro.atlas");
    expect(nonspine.issues).toEqual([]);

    const orphanAssets = await lib.register(orphanDir);
    expect(orphanAssets).toHaveLength(1);
    expect(orphanAssets[0]!.entry).toBe("alone.spine");
    expect(orphanAssets[0]!.supported).toBe(false);
    expect(orphanAssets[0]!.sourceFormat).toBe("spine");
  });

  test("seeds Spine examples with defaultEngine, relatedPsdId, and deduplicated .spine source", async () => {
    const owlPsd = resolve(repo, "data/input/examples/spine_owl/input.psd");
    const owlExport = resolve(repo, "data/example/spine/owl_43/export");
    const owlSpine = resolve(repo, "data/example/spine/owl_43/owl-pro.spine");
    const sbPsd = resolve(repo, "data/input/examples/spine_spineboy/input.psd");
    const sbExport = resolve(repo, "data/example/spine/spineboy_43/export");
    const sbEssSpine = resolve(repo, "data/example/spine/spineboy_43/spineboy-ess.spine");
    const sbProSpine = resolve(repo, "data/example/spine/spineboy_43/spineboy-pro.spine");
    const skel43 = { skeleton: { spine: "4.3.75-beta" }, bones: [{ name: "root" }] };

    await put(owlPsd, "owl-psd");
    await put(resolve(repo, "data/input/examples/spine_owl/provenance.json"), {});
    await put(owlSpine, "owl-spine");
    await put(resolve(owlExport, "owl-pro.json"), skel43);
    await put(resolve(owlExport, "owl-pro.skel"), "owl-skel");
    await put(resolve(owlExport, "owl-pma.atlas"), "owl-pma.png\nsize: 2,2\n\tpma: true\n");
    await put(resolve(owlExport, "owl-pma.png"), "owl-png");
    await put(resolve(owlExport, "preview.png"), "owl-preview");

    await put(sbPsd, "sb-psd");
    await put(resolve(repo, "data/input/examples/spine_spineboy/provenance.json"), {});
    await put(sbEssSpine, "sb-ess");
    await put(sbProSpine, "sb-pro");
    await put(resolve(sbExport, "spineboy-ess.json"), skel43);
    await put(resolve(sbExport, "spineboy-pro.json"), skel43);
    await put(resolve(sbExport, "spineboy-pma.atlas"), "spineboy-pma.png\nsize: 2,2\n\tpma: true\n");
    await put(resolve(sbExport, "spineboy-pma.png"), "sb-png");

    await put(resolve(repo, "config/examples.json"), {
      samples: [
        {
          id: "spine_owl",
          name: "Owl 猫头鹰",
          engine: "spine",
          stars: 2,
          scope: "猫头鹰入门",
          psd: "data/input/examples/spine_owl/input.psd",
          provenance: "data/input/examples/spine_owl/provenance.json",
          reference: { entry: "data/example/spine/owl_43/export/owl-pro.json", editable: "data/example/spine/owl_43/owl-pro.spine" },
        },
        {
          id: "spine_spineboy_ess",
          name: "Spineboy 标准动作",
          engine: "spine",
          stars: 3,
          scope: "标准动作",
          psd: "data/input/examples/spine_spineboy/input.psd",
          provenance: "data/input/examples/spine_spineboy/provenance.json",
          reference: { entry: "data/example/spine/spineboy_43/export/spineboy-ess.json", editable: "data/example/spine/spineboy_43/spineboy-ess.spine" },
        },
        {
          id: "spine_spineboy_pro",
          name: "Spineboy PRO 进阶参考",
          engine: "spine",
          stars: 4,
          scope: "PRO 参考",
          psd: null,
          provenance: "data/input/examples/spine_spineboy/provenance.json",
          reference: { entry: "data/example/spine/spineboy_43/export/spineboy-pro.json", editable: "data/example/spine/spineboy_43/spineboy-pro.spine" },
        },
      ],
    });

    const listed = await lib.list();
    expect(listed).toHaveLength(5);
    expect(listed.some((a) => a.entry.endsWith(".spine"))).toBe(false);

    const owlPsdAsset = listed.find((a) => a.name === "Owl 猫头鹰" && a.kind === "psd")!;
    const owlRefAsset = listed.find((a) => a.name === "Owl 猫头鹰" && a.kind === "spine")!;
    expect(owlPsdAsset.defaultEngine).toBe("spine-editor");
    expect(owlRefAsset.defaultEngine).toBe("spine-editor");
    expect(owlRefAsset.sourceFormat).toBe("spine");
    expect(owlRefAsset.editableEntry).toBe("owl-pro.spine");
    expect(owlRefAsset.relatedPsdId).toBe(owlPsdAsset.id);
    expect(owlRefAsset.previewUrl).toBe(`${owlRefAsset.baseUrl}preview.png`);

    const sbEssRef = listed.find((a) => a.name === "Spineboy 标准动作" && a.kind === "spine")!;
    const sbProRef = listed.find((a) => a.name === "Spineboy PRO 进阶参考" && a.kind === "spine")!;
    const sbPsdAsset = listed.find((a) => a.name === "Spineboy 标准动作" && a.kind === "psd")!;
    expect(sbEssRef.relatedPsdId).toBe(sbPsdAsset.id);
    expect(sbProRef.relatedPsdId).toBeUndefined();
    expect(assetBadgeLabel(owlPsdAsset)).toBe("PSD · Spine");
    expect(assetBadgeLabel(owlRefAsset)).toBe("Spine");
  });

  test("POST /api/projects creates spine-editor session from library PSD when engine is spine-editor", async () => {
    const inputFolder = resolve(root, "psd-pack");
    const canvas = createCanvas(32, 32);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ff4466";
    ctx.fillRect(4, 4, 20, 20);
    const psdBuf = writePsd({
      width: 32,
      height: 32,
      children: [{ name: "body", canvas: canvas as unknown as HTMLCanvasElement }],
    });
    await mkdir(inputFolder, { recursive: true });
    await writeFile(resolve(inputFolder, "hero.psd"), new Uint8Array(psdBuf));
    const [psdAsset] = await lib.register(inputFolder);

    const store = new SessionStore(join(data, "sessions"));
    const log = { info() {}, warn() {}, error() {} } as unknown as Logger;
    const fakeSessions = {
      store,
      live2dEditorStore: new Live2dEditorStore(store),
      spineEditorStore: new SpineEditorStore(store),
      isActive: () => false,
      create: store.create.bind(store),
    } as unknown as SessionService;

    const routes = workbenchRoutes({ library: lib, sessions: fakeSessions, dataDir: data, log });
    const postProjects = routes["/api/projects"].POST;

    const spineReq = new Request("http://127.0.0.1/api/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ assetId: psdAsset!.id, mode: "input", engine: "spine-editor", name: "Spine 库创建" }),
    }) as unknown as Bun.BunRequest;
    const spineRes = await postProjects(spineReq);
    expect(spineRes.status).toBe(201);
    const meta = (await spineRes.json()) as { id: string; engine?: string; inputKind?: string; psdName: string };
    expect(meta.engine).toBe("spine-editor");
    expect(meta.inputKind).toBeUndefined();
    expect(meta.psdName).toBe("hero.psd");

    const sessionRoot = store.paths(meta.id).root;
    expect(await Bun.file(join(sessionRoot, "spine-editor/project.json")).exists()).toBe(true);
    expect(await Bun.file(join(sessionRoot, "psd-doc/head.json")).exists()).toBe(true);
    expect(await Bun.file(join(sessionRoot, "spine-editor/source.psd")).exists()).toBe(false);

    const badReq = new Request("http://127.0.0.1/api/projects", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ assetId: psdAsset!.id, mode: "input", engine: "unreal" }),
    }) as unknown as Bun.BunRequest;
    const badRes = await postProjects(badReq);
    expect(badRes.status).toBe(400);
  });

  test("config/examples.json includes 8 public Spine seeds and createProject forwards engine", async () => {
    const examplesPath = resolve(import.meta.dir, "../config/examples.json");
    const examplesDoc = JSON.parse(await readFile(examplesPath, "utf8")) as {
      samples: Array<{ id: string; engine?: string; psd: string | null; reference?: { entry: string; editable?: string } }>;
    };
    const spineSamples = examplesDoc.samples.filter((s) => s.engine === "spine");
    expect(spineSamples.map((s) => s.id)).toEqual([
      "spine_owl",
      "spine_spineboy_ess",
      "spine_spineboy_pro",
      "spine_windmill",
      "spine_dragon",
      "spine_raptor",
      "spine_chibi_stickers",
      "spine_mix_and_match",
    ]);
    expect(spineSamples.find((s) => s.id === "spine_spineboy_pro")?.psd).toBeNull();
    expect(spineSamples.find((s) => s.id === "spine_owl")?.reference?.entry).toBe("data/example/spine/owl_43/export/owl-pro.json");
    expect(spineSamples.find((s) => s.id === "spine_raptor")?.reference).toEqual({
      entry: "data/example/spine/raptor_43/export/raptor-pro.json",
      editable: "data/example/spine/raptor_43/raptor-pro.spine",
    });
    expect(spineSamples.find((s) => s.id === "spine_chibi_stickers")?.reference).toEqual({
      entry: "data/example/spine/chibi_stickers_43/export/chibi-stickers.json",
      editable: "data/example/spine/chibi_stickers_43/chibi-stickers-pro.spine",
    });
    expect(spineSamples.find((s) => s.id === "spine_mix_and_match")?.reference).toEqual({
      entry: "data/example/spine/mix_and_match_43/export/mix-and-match-pro.json",
      editable: "data/example/spine/mix_and_match_43/mix-and-match-pro.spine",
    });

    const originalFetch = globalThis.fetch;
    let sentBody = "";
    try {
      globalThis.fetch = Object.assign(
        async (_url: string | URL | Request, opts?: RequestInit) => {
          sentBody = String(opts?.body ?? "");
          return Response.json({ id: "proj-1" });
        },
        { preconnect: originalFetch.preconnect },
      ) as typeof fetch;
      const result = await createProject({ type: "asset", assetId: "psd-1", mode: "input", engine: "spine-editor" }, "SpineTest");
      expect(result.id).toBe("proj-1");
      expect(JSON.parse(sentBody)).toEqual({ assetId: "psd-1", mode: "input", engine: "spine-editor", name: "SpineTest" });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("seeds runtime-only Spine 4.2 example without editable source and links relatedPsdId", async () => {
    const otterPsd = resolve(repo, "data/input/examples/sample_otter/input.psd");
    const otterExport = resolve(repo, "data/example/spine/sample_otter_42/export");
    await put(otterPsd, "otter-psd");
    await put(resolve(repo, "data/input/examples/sample_otter/preview.png"), "otter-psd-preview");
    await put(resolve(repo, "data/input/examples/sample_otter/provenance.json"), {});
    await put(resolve(otterExport, "sample-otter.json"), { skeleton: { spine: "4.2.00" }, bones: [{ name: "root" }] });
    await put(
      resolve(otterExport, "sample-otter.atlas"),
      "sample-otter.png\nsize: 2,2\n\tpma: true\n\nsample-otter_2.png\nsize: 2,2\n\tpma: true\n",
    );
    await put(resolve(otterExport, "sample-otter.png"), "page-1");
    await put(resolve(otterExport, "sample-otter_2.png"), "page-2");
    await put(resolve(otterExport, "preview.png"), "otter-spine-preview");
    await put(resolve(repo, "config/examples.json"), {
      samples: [
        {
          id: "spine_sample_otter",
          name: "sample-otter",
          engine: "spine",
          stars: 3,
          scope: "正面 2.5D 水獭 Spine 4.2 示例",
          psd: "data/input/examples/sample_otter/input.psd",
          provenance: "data/input/examples/sample_otter/provenance.json",
          reference: {
            entry: "data/example/spine/sample_otter_42/export/sample-otter.json",
          },
        },
      ],
    });

    const listed = await lib.list();
    expect(listed).toHaveLength(2);
    const psdAsset = listed.find((a) => a.kind === "psd")!;
    const spineAsset = listed.find((a) => a.kind === "spine")!;
    expect(psdAsset.name).toBe("sample-otter");
    expect(psdAsset.example).toBe(true);
    expect(psdAsset.defaultEngine).toBe("spine-editor");
    expect(psdAsset.issues).toEqual([]);
    expect(psdAsset.previewUrl).toBe(`${psdAsset.baseUrl}preview.png`);

    expect(spineAsset.name).toBe("sample-otter");
    expect(spineAsset.example).toBe(true);
    expect(spineAsset.defaultEngine).toBe("spine-editor");
    expect(spineAsset.version).toBe("4.2.00");
    expect(spineAsset.atlas).toBe("sample-otter.atlas");
    expect(spineAsset.editableEntry).toBeUndefined();
    expect(spineAsset.relatedPsdId).toBe(psdAsset.id);
    expect(spineAsset.previewUrl).toBe(`${spineAsset.baseUrl}preview.png`);
    expect(spineAsset.issues).toEqual([]);

    expect(await (await lib.file(spineAsset.id, "sample-otter.atlas")).text()).toContain("sample-otter_2.png");
    expect(await (await lib.file(spineAsset.id, "sample-otter.png")).text()).toBe("page-1");
    expect(await (await lib.file(spineAsset.id, "sample-otter_2.png")).text()).toBe("page-2");
  });

  test("Spine -pro/-ess baseStem pairing binds chibi-stickers-pro.spine deterministically and rejects ambiguity", async () => {
    const folder = resolve(root, "chibi_43");
    const exportDir = resolve(folder, "export");
    const skel43 = { skeleton: { spine: "4.3.75-beta" }, bones: [{ name: "root" }] };
    await put(resolve(folder, "chibi-stickers-pro.spine"), "chibi-spine");
    await put(resolve(exportDir, "chibi-stickers.json"), skel43);
    await put(resolve(exportDir, "chibi-stickers.skel"), "chibi-skel");
    await put(resolve(exportDir, "chibi-stickers-pma.atlas"), "chibi.png\nsize: 2,2\n\tpma: true\n");
    await put(resolve(exportDir, "chibi.png"), "png");
    // 同目录存在另一套运行时条目，仍应按去 -pro 后的 baseStem 唯一配对 chibi-stickers。
    await put(resolve(exportDir, "bonus-stage.json"), skel43);
    await put(resolve(exportDir, "bonus-stage.atlas"), "bonus.png\nsize: 2,2\n");
    await put(resolve(exportDir, "bonus.png"), "bonus");

    const assets = await lib.register(folder);
    expect(assets).toHaveLength(2);
    expect(assets.some((a) => a.entry.endsWith(".spine"))).toBe(false);
    const chibi = assets.find((a) => a.entry === "chibi-stickers.json")!;
    expect(chibi.editableEntry).toBe("chibi-stickers-pro.spine");
    expect(chibi.sourceFormat).toBe("spine");
    expect(chibi.companionFiles).toEqual(["chibi-stickers.skel"]);
    expect(chibi.atlas).toBe("chibi-stickers-pma.atlas");

    // 同主干存在 -ess 与 -pro 两个运行包而 .spine 不带后缀时，拒绝猜测关联。
    const ambiguousDir = resolve(root, "ambiguous-base");
    const ambExport = resolve(ambiguousDir, "export");
    await put(resolve(ambiguousDir, "hero.spine"), "hero-spine");
    await put(resolve(ambExport, "hero-ess.json"), skel43);
    await put(resolve(ambExport, "hero-pro.json"), skel43);
    await put(resolve(ambExport, "hero.atlas"), "hero.png\nsize: 2,2\n");
    await put(resolve(ambExport, "hero.png"), "hero");
    const ambAssets = await lib.register(ambiguousDir);
    const diag = ambAssets.find((a) => a.entry === "hero.spine")!;
    expect(diag.supported).toBe(false);
    expect(ambAssets.find((a) => a.entry === "hero-ess.json")!.editableEntry).toBeUndefined();
  });

  test("AssetLibrary hot-reloads examples in list() and get() when config/examples.json changes", async () => {
    const userDir = resolve(root, "user-input");
    await put(resolve(userDir, "custom.psd"), "user-psd");
    const [userPsd] = await lib.register(userDir);

    const owlPsd = resolve(repo, "data/input/examples/spine_owl/input.psd");
    const owlExport = resolve(repo, "data/example/spine/owl_43/export");
    const owlSpine = resolve(repo, "data/example/spine/owl_43/owl-pro.spine");
    const chibiPsd = resolve(repo, "data/input/examples/spine_chibi_stickers/input.psd");
    const chibiExport = resolve(repo, "data/example/spine/chibi_stickers_43/export");
    const chibiSpine = resolve(repo, "data/example/spine/chibi_stickers_43/chibi-stickers-pro.spine");
    const skel43 = { skeleton: { spine: "4.3.75-beta" }, bones: [{ name: "root" }] };

    await put(owlPsd, "owl-psd");
    await put(resolve(repo, "data/input/examples/spine_owl/provenance.json"), {});
    await put(owlSpine, "owl-spine");
    await put(resolve(owlExport, "owl-pro.json"), skel43);
    await put(resolve(owlExport, "owl-pma.atlas"), "owl.png\nsize: 2,2\n\tpma: true\n");
    await put(resolve(owlExport, "owl.png"), "owl-png");

    await put(chibiPsd, "chibi-psd");
    await put(resolve(repo, "data/input/examples/spine_chibi_stickers/provenance.json"), {});
    await put(chibiSpine, "chibi-spine");
    await put(resolve(chibiExport, "chibi-stickers.json"), skel43);
    await put(resolve(chibiExport, "chibi-stickers-pma.atlas"), "chibi.png\nsize: 2,2\n\tpma: true\n");
    await put(resolve(chibiExport, "chibi.png"), "chibi-png");

    // 初始尚未存在 config/examples.json，先触发一次 list() 记录 mtimeMs = null。
    const initial = await lib.list();
    expect(initial.some((a) => a.id === userPsd!.id)).toBe(true);
    expect(initial.some((a) => a.name === "Owl 猫头鹰")).toBe(false);

    const examplesPath = resolve(repo, "config/examples.json");
    await put(examplesPath, {
      samples: [
        {
          id: "spine_owl",
          name: "Owl 猫头鹰",
          engine: "spine",
          stars: 2,
          scope: "初版范围",
          psd: "data/input/examples/spine_owl/input.psd",
          provenance: "data/input/examples/spine_owl/provenance.json",
          reference: { entry: "data/example/spine/owl_43/export/owl-pro.json", editable: "data/example/spine/owl_43/owl-pro.spine" },
        },
      ],
    });
    const firstTouch = new Date(Date.now() + 2000);
    await utimes(examplesPath, firstTouch, firstTouch);

    // 新增 config/examples.json 后，list() 自动刷新内置示例且保留用户手工登记资源。
    const afterAdd = await lib.list();
    expect(afterAdd.some((a) => a.id === userPsd!.id)).toBe(true);
    const owlRef = afterAdd.find((a) => a.name === "Owl 猫头鹰" && a.kind === "spine");
    expect(owlRef?.description).toBe("初版范围");
    expect(owlRef?.editableEntry).toBe("owl-pro.spine");

    // 更新 config/examples.json 后直接调用 get()，同样触发热刷新并返回最新元数据。
    await put(examplesPath, {
      samples: [
        {
          id: "spine_owl",
          name: "Owl 猫头鹰",
          engine: "spine",
          stars: 2,
          scope: "热更新范围",
          psd: "data/input/examples/spine_owl/input.psd",
          provenance: "data/input/examples/spine_owl/provenance.json",
          reference: { entry: "data/example/spine/owl_43/export/owl-pro.json", editable: "data/example/spine/owl_43/owl-pro.spine" },
        },
        {
          id: "spine_chibi_stickers",
          name: "Chibi Stickers 二头身表情角色",
          engine: "spine",
          stars: 3,
          scope: "多皮肤新增",
          psd: "data/input/examples/spine_chibi_stickers/input.psd",
          provenance: "data/input/examples/spine_chibi_stickers/provenance.json",
          reference: { entry: "data/example/spine/chibi_stickers_43/export/chibi-stickers.json", editable: "data/example/spine/chibi_stickers_43/chibi-stickers-pro.spine" },
        },
      ],
    });
    const secondTouch = new Date(Date.now() + 4000);
    await utimes(examplesPath, secondTouch, secondTouch);

    const updatedOwl = await lib.get(owlRef!.id);
    expect(updatedOwl.description).toBe("热更新范围");

    const afterUpdate = await lib.list();
    const chibiRef = afterUpdate.find((a) => a.name === "Chibi Stickers 二头身表情角色" && a.kind === "spine")!;
    const chibiPsdAsset = afterUpdate.find((a) => a.name === "Chibi Stickers 二头身表情角色" && a.kind === "psd")!;
    expect(chibiRef.editableEntry).toBe("chibi-stickers-pro.spine");
    expect(chibiRef.relatedPsdId).toBe(chibiPsdAsset.id);
    expect(afterUpdate.some((a) => a.id === userPsd!.id)).toBe(true);
  });

  test("单模型目录省略 FileReferences.Motions 时自动发现并授权同级 *.motion3.json", async () => {
    const validMotion = {
      Version: 3,
      Meta: { Duration: 1, Fps: 30 },
      Curves: [{ Target: "Parameter", Id: "ParamAngleX", Segments: [0, 0, 0, 1, 10] }],
    };

    const singleDir = resolve(root, "single-no-motions");
    await model(singleDir, "solo");
    await put(resolve(singleDir, "wave.motion3.json"), validMotion);
    await put(resolve(singleDir, "idle.motion3.json"), validMotion);
    await put(resolve(singleDir, "broken.motion3.json"), "{ not-json");

    const declaredDir = resolve(root, "single-with-motions");
    await model(declaredDir, "declared", { Motions: { Idle: [{ File: "declared.motion3.json" }] } });
    await put(resolve(declaredDir, "declared.motion3.json"), validMotion);
    await put(resolve(declaredDir, "extra.motion3.json"), validMotion);

    const multiDir = resolve(root, "multi-models");
    await model(multiDir, "first");
    await model(multiDir, "second");
    await put(resolve(multiDir, "shared.motion3.json"), validMotion);

    const singleAssets = await lib.register(singleDir);
    expect(singleAssets).toHaveLength(1);
    const solo = singleAssets[0]!;
    expect(solo.discoveredMotions).toEqual([
      { name: "idle", file: "idle.motion3.json" },
      { name: "wave", file: "wave.motion3.json" },
    ]);
    expect(await (await lib.file(solo.id, "idle.motion3.json")).text()).toContain("ParamAngleX");
    await expect(lib.file(solo.id, "broken.motion3.json")).rejects.toMatchObject({ status: 403 });

    const [declared] = await lib.register(declaredDir);
    expect(declared!.discoveredMotions).toBeUndefined();
    await expect(lib.file(declared!.id, "extra.motion3.json")).rejects.toMatchObject({ status: 403 });

    const multiAssets = await lib.register(multiDir);
    expect(multiAssets).toHaveLength(2);
    for (const item of multiAssets) {
      expect(item.discoveredMotions).toBeUndefined();
      await expect(lib.file(item.id, "shared.motion3.json")).rejects.toMatchObject({ status: 403 });
    }
  });

  test("制作后的输出文件（data/output 或 output 选项）不出现在 list()，但仍可通过 get()/file() 预览", async () => {
    const outFolder = resolve(data, "output/20261123-183153-be19/export-01");
    await model(outFolder, "input");
    const [outAsset] = await lib.register(outFolder);

    const customOut = resolve(root, "custom-export");
    await model(customOut, "custom");
    const [customAsset] = await lib.register(customOut, { output: true });

    const listedIds = (await lib.list()).map((a) => a.id);
    expect(listedIds).not.toContain(outAsset!.id);
    expect(listedIds).not.toContain(customAsset!.id);

    expect((await lib.get(outAsset!.id)).name).toBe("input");
    expect((await lib.get(customAsset!.id)).name).toBe("custom");
    expect(await (await lib.file(outAsset!.id, "input.model3.json")).text()).toContain("input.moc3");

    // 模拟历史 catalog.json 中未带 output 标记但位于 data/output 的记录，重启后也应自动过滤
    const catalogPath = resolve(data, "library/catalog.json");
    const rawCatalog = JSON.parse(await readFile(catalogPath, "utf8")) as {
      version: number;
      assets: Array<{ asset: { id: string }; output?: boolean }>;
    };
    for (const rec of rawCatalog.assets) {
      if (rec.asset.id === outAsset!.id) delete rec.output;
    }
    await writeFile(catalogPath, JSON.stringify(rawCatalog, null, 2));

    const reloaded = new AssetLibrary(data, repo);
    const reloadedIds = (await reloaded.list()).map((a) => a.id);
    expect(reloadedIds).not.toContain(outAsset!.id);
    expect(reloadedIds).not.toContain(customAsset!.id);
    expect((await reloaded.get(outAsset!.id)).id).toBe(outAsset!.id);
  });
});
