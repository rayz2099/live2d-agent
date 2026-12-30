import { afterEach, expect, test } from "bun:test";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parsePsd } from "../src/inspection/psd-decode";
import { parseCan3, sceneToMotion3Json, type Can3Scene } from "../src/library/can3";
import { AssetLibrary } from "../src/library";

const REPO = resolve(import.meta.dir, "..");
const HIYORI_DIR = resolve(REPO, "data/example/hiyori_zh-Hans/hiyori_pro");
const EPSILON_DIR = resolve(REPO, "data/example/epsilon_ja/epsilon_pro");

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const tmpl = join(tmpdir(), prefix);
  const dir = await mkdtemp(tmpl);
  tempDirs.push(dir);
  return dir;
}

/** 构造最小 26 字节 PSD 文件头用于验证分辨率上限校验。 */
function fakePsdHeader(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(26);
  const view = new DataView(buf.buffer);
  buf.set([0x38, 0x42, 0x50, 0x53], 0); // 8BPS
  view.setUint16(4, 1, false);
  view.setUint16(12, 4, false);
  view.setUint32(14, height, false);
  view.setUint32(18, width, false);
  view.setUint16(22, 8, false);
  view.setUint16(24, 3, false);
  return buf;
}

test("parseCan3 & sceneToMotion3Json parses real Hiyori & Epsilon can3 cleanly", async () => {
  const hiyoriCanPath = join(HIYORI_DIR, "hiyori_pro_t04.can3");
  const hiyoriRaw = await readFile(hiyoriCanPath);
  const hiyoriDoc = parseCan3(new Uint8Array(hiyoriRaw));
  expect(hiyoriDoc.linkedModel).toBe("hiyori_pro_t11.cmo3");
  expect(hiyoriDoc.scenes.length).toBe(10);

  const m01 = hiyoriDoc.scenes.find((s) => s.name === "hiyori_m01");
  expect(m01).toBeDefined();
  const m01Text = sceneToMotion3Json(m01!);
  expect(m01Text).not.toBeNull();
  const m01Json = JSON.parse(m01Text!) as {
    Version: number;
    Meta: { Duration: number; Fps: number; CurveCount: number; TotalSegmentCount: number; TotalPointCount: number };
    Curves: Array<{ Target: string; Id: string; Segments: number[] }>;
  };
  expect(m01Json.Version).toBe(3);
  expect(m01Json.Curves.length).toBe(31);
  expect(m01Json.Meta.CurveCount).toBe(31);
  expect(m01Json.Meta.TotalSegmentCount).toBe(135);
  expect(m01Json.Meta.TotalPointCount).toBe(374);
  expect(m01Json.Curves.some((c) => c.Target === "Parameter" && c.Id === "ParamAngleX")).toBe(true);
  expect(m01Json.Curves.some((c) => c.Id === "PARAM_ANGLE_X")).toBe(false);

  const epsilonCanPath = join(EPSILON_DIR, "Epsilon_motions_t02.can3");
  const epsilonRaw = await readFile(epsilonCanPath);
  const epsilonDoc = parseCan3(new Uint8Array(epsilonRaw));
  expect(epsilonDoc.linkedModel).toBe("Epsilon_t02.cmo3");
  expect(epsilonDoc.scenes.length).toBe(15);
});

test("AssetLibrary deterministically pairs renamed single can3 with cmo3 and flags ambiguous/orphan can3", async () => {
  const dataDir = await makeTempDir("l2d-can3-data-");
  const lib = new AssetLibrary(dataDir, REPO);

  const cmo3Path = join(HIYORI_DIR, "hiyori_pro_t11.cmo3");
  const can3Path = join(HIYORI_DIR, "hiyori_pro_t04.can3");
  const cmo3Bytes = new Uint8Array(await readFile(cmo3Path));
  const can3Bytes = new Uint8Array(await readFile(can3Path));
  const cmo3Blob = new Blob([cmo3Bytes]);
  const can3Blob = new Blob([can3Bytes]);

  // 场景 1：画师重命名雨男动画+建模单文件上传配对
  const paired = await lib.registerFiles([
    { path: "rain男建模文件.cmo3", file: cmo3Blob },
    { path: "rain男动画文件.can3", file: can3Blob },
  ]);
  expect(paired.length).toBe(1);
  const rainAsset = paired[0]!;
  expect(rainAsset.kind).toBe("live2d");
  expect(rainAsset.supported).toBe(true);
  expect(rainAsset.compiledPreview).toBe(true);
  expect(rainAsset.sourceFormat).toBe("cmo3");
  expect(rainAsset.editableEntry).toBe("rain男建模文件.cmo3");
  expect(rainAsset.companionFiles).toEqual(["rain男动画文件.can3"]);
  expect(await lib.editablePath(rainAsset.id)).toContain("rain男建模文件.cmo3");

  // 场景 2：无 cmo3 的孤立 can3，必须生成显式诊断条目，不能报“未发现”
  const orphan = await lib.registerFiles([
    { path: "孤立动画.can3", file: can3Blob },
  ]);
  expect(orphan.length).toBe(1);
  expect(orphan[0]!.supported).toBe(false);
  expect(orphan[0]!.sourceFormat).toBe("can3");
  expect(orphan[0]!.issues.length).toBeGreaterThan(0);

  // 场景 3：同目录多个不匹配 cmo3 + 一个 can3，绝不猜测配对目标
  const ambiguous = await lib.registerFiles([
    { path: "a.cmo3", file: cmo3Blob },
    { path: "b.cmo3", file: cmo3Blob },
    { path: "renamed.can3", file: can3Blob },
  ]);
  expect(ambiguous.length).toBe(3);
  const diagCan3 = ambiguous.find((a) => a.entry === "renamed.can3");
  expect(diagCan3).toBeDefined();
  expect(diagCan3!.supported).toBe(false);
  expect(diagCan3!.issues[0]).toContain("多个 .cmo3");
});

test("AssetLibrary compiles standalone cmo3 + can3 end-to-end via pure-TS Cubism compiler with whitelist isolation", async () => {
  const dataDir = await makeTempDir("l2d-compile-data-");
  const lib = new AssetLibrary(dataDir, REPO);

  const cmo3Path = join(HIYORI_DIR, "hiyori_pro_t11.cmo3");
  const can3Path = join(HIYORI_DIR, "hiyori_pro_t04.can3");
  const cmo3Bytes = new Uint8Array(await readFile(cmo3Path));
  const can3Bytes = new Uint8Array(await readFile(can3Path));
  const assets = await lib.registerFiles([
    { path: "rain男建模文件.cmo3", file: new Blob([cmo3Bytes]) },
    { path: "rain男动画文件.can3", file: new Blob([can3Bytes]) },
  ]);
  expect(assets.length).toBe(1);
  const asset = assets[0]!;

  // 编译并读取生成的 model.model3.json
  const modelFile = await lib.file(asset.id, "model.model3.json");
  const modelText = await modelFile.text();
  const modelDoc = JSON.parse(modelText) as {
    FileReferences: {
      Moc?: string;
      Textures?: string[];
      Physics?: string;
      Motions?: Record<string, Array<{ File: string }>>;
    };
  };
  expect(modelDoc.FileReferences.Moc).toBe("model.moc3");
  expect(modelDoc.FileReferences.Textures?.length).toBeGreaterThan(0);
  expect(modelDoc.FileReferences.Physics).toBe("model.physics3.json");
  const motionGroups = Object.keys(modelDoc.FileReferences.Motions ?? {});
  expect(motionGroups.length).toBe(10);
  expect(motionGroups).toContain("hiyori_m01");

  const firstMotionRel = modelDoc.FileReferences.Motions!.hiyori_m01![0]!.File;
  const motionFile = await lib.file(asset.id, firstMotionRel);
  const motionText = await motionFile.text();
  const motionDoc = JSON.parse(motionText) as { Version: number; Curves: unknown[] };
  expect(motionDoc.Version).toBe(3);
  expect(motionDoc.Curves.length).toBeGreaterThan(0);

  // 原工程静态结构快照应一并随 moc3 导出并可读取
  const authoringFile = await lib.file(asset.id, "model.authoring.json");
  const authoringDoc = JSON.parse(await authoringFile.text()) as {
    version: number;
    parts: unknown[];
    deformers: unknown[];
    drawables: unknown[];
    parameters: unknown[];
  };
  expect(authoringDoc.version).toBe(1);
  expect(authoringDoc.parts.length).toBeGreaterThan(0);
  expect(authoringDoc.deformers.length).toBeGreaterThan(0);
  expect(authoringDoc.parameters.length).toBeGreaterThan(0);

  // 未授权源文件、缓存索引和目录穿越必须拒绝 403
  await expect(lib.file(asset.id, "rain男建模文件.cmo3")).rejects.toMatchObject({ status: 403 });
  await expect(lib.file(asset.id, "rain男动画文件.can3")).rejects.toMatchObject({ status: 403 });
  await expect(lib.file(asset.id, "bundle-index.json")).rejects.toMatchObject({ status: 403 });
  await expect(lib.file(asset.id, "../secret.txt")).rejects.toMatchObject({ status: 403 });
});

test("AssetLibrary deduplicates example cmo3 references & supports same-folder model3/cmo3", async () => {
  const dataDir = await makeTempDir("l2d-dedup-data-");
  const uploadDir = await makeTempDir("l2d-same-folder-");

  // 拷贝官方 runtime + cmo3 到同目录，应保持合并为一条且不额外生成源工程预览条
  const runtimeSrc = join(HIYORI_DIR, "runtime");
  const cmo3Src = join(HIYORI_DIR, "hiyori_pro_t11.cmo3");
  const cmo3Dst = join(uploadDir, "hiyori_pro_t11.cmo3");
  await cp(runtimeSrc, uploadDir, { recursive: true });
  await cp(cmo3Src, cmo3Dst);

  const lib = new AssetLibrary(dataDir, REPO);
  const list = await lib.list();
  const hiyoriPros = list.filter((a) => a.name.includes("Hiyori") || a.name === "hiyori_pro_t11");
  expect(hiyoriPros.filter((a) => a.compiledPreview).length).toBe(0);

  const registered = await lib.register(uploadDir);
  const sameFolderLive2d = registered.filter((a) => a.kind === "live2d");
  expect(sameFolderLive2d.length).toBe(1);
  expect(sameFolderLive2d[0]!.editableEntry).toBe("hiyori_pro_t11.cmo3");
  expect(sameFolderLive2d[0]!.compiledPreview).toBeUndefined();
});

test("PSD pixel budget allows 36MP commercial PSD headers and rejects >100MP or >30000px", () => {
  const okBytes = fakePsdHeader(6000, 6000);
  const overPixelsBytes = fakePsdHeader(10001, 10001);
  const overAxisBytes = fakePsdHeader(30001, 10);

  // 36MP 不再在尺寸上限处被 413 拦截（会因缺少像素体报非 413 错误）
  let err36: unknown;
  try { parsePsd(okBytes); }
  catch (e) { err36 = e; }
  expect(err36).toBeDefined();
  expect((err36 as { status?: number }).status).not.toBe(413);

  // >100MP 与 >30000px 单边均明确返回 413 尺寸超限
  expect(() => parsePsd(overPixelsBytes)).toThrow("上限");
  try { parsePsd(overPixelsBytes); }
  catch (e) { expect((e as { status?: number }).status).toBe(413); }

  expect(() => parsePsd(overAxisBytes)).toThrow("上限");
  try { parsePsd(overAxisBytes); }
  catch (e) { expect((e as { status?: number }).status).toBe(413); }
});

test("sceneToMotion3Json clips workspace range, subdivides cubic Beziers via De Casteljau, and shifts userData", () => {
  const evalCubic = (p0: number, p1: number, p2: number, p3: number, t: number): number => {
    const mt = 1 - t;
    return mt ** 3 * p0 + 3 * mt ** 2 * t * p1 + 3 * mt * t ** 2 * p2 + t ** 3 * p3;
  };
  // 一条跨越 [-15, 45] 的三次贝塞尔曲线与一条滞后于 startFrame=0 的曲线，工作区限制为 [0, 30]
  const scene: Can3Scene = {
    name: "clip_test",
    fps: 30,
    startFrame: 0,
    frames: 30,
    loop: false,
    bezierRestricted: false,
    curves: [
      {
        target: "Parameter",
        id: "ParamAngleX",
        points: [
          { frame: -15, value: -10, prevPosF: -15, prevValue: -10, nextPosF: 0, nextValue: -10 },
          { frame: 45, value: 30, prevPosF: 30, prevValue: 30, nextPosF: 45, nextValue: 30 },
        ],
        curveTypes: ["BEZIER"],
      },
      {
        target: "Parameter",
        id: "ParamEyeLOpen",
        points: [
          { frame: 15, value: 0.4, prevPosF: 15, prevValue: 0.4, nextPosF: 20, nextValue: 0.6 },
          { frame: 24, value: 1.0, prevPosF: 22, prevValue: 0.9, nextPosF: 24, nextValue: 1.0 },
        ],
        curveTypes: ["LINEAR"],
      },
    ],
    userData: [
      { time: roundSec(15 / 30), value: "mid" },
    ],
  };
  function roundSec(n: number) { return Math.round(n * 1000) / 1000; }

  const text = sceneToMotion3Json(scene);
  expect(text).not.toBeNull();
  const doc = JSON.parse(text!) as {
    Meta: { Duration: number; AreBeziersRestricted: boolean };
    Curves: Array<{ Id: string; Segments: number[] }>;
  };
  expect(doc.Meta.Duration).toBe(1);
  expect(doc.Meta.AreBeziersRestricted).toBe(false);

  const angleSegs = doc.Curves.find((c) => c.Id === "ParamAngleX")!.Segments;
  // [-15, 45] 在 t in [0, 1] 恰好对应原始 Bezier 的 u in [0.25, 0.75] 附近（对称 S 曲线在 t=0.5s 处等于 10）
  expect(angleSegs[0]).toBe(0);
  expect(angleSegs[2]).toBe(1); // Cubic Bezier segment id = 1
  expect(angleSegs[7]).toBe(1); // Clipped end time = 1.0s
  // 验证分割后端点与中点均严格对齐原始未裁剪 Bezier 曲线求解
  const solveOriginalU = (targetX: number) => {
    let lo = 0;
    let hi = 1;
    for (let k = 0; k < 60; k++) {
      const m = 0.5 * (lo + hi);
      if (evalCubic(-15, 0, 30, 45, m) < targetX) lo = m;
      else hi = m;
    }
    return 0.5 * (lo + hi);
  };
  const p0 = [angleSegs[0]!, angleSegs[1]!];
  const p1 = [angleSegs[3]!, angleSegs[4]!];
  const p2 = [angleSegs[5]!, angleSegs[6]!];
  const p3 = [angleSegs[7]!, angleSegs[8]!];
  const midX = evalCubic(p0[0]!, p1[0]!, p2[0]!, p3[0]!, 0.5);
  const midY = evalCubic(p0[1]!, p1[1]!, p2[1]!, p3[1]!, 0.5);
  expect(midX).toBeCloseTo(0.5, 3);
  expect(midY).toBeCloseTo(10, 3);
  expect(angleSegs[1]!).toBeCloseTo(evalCubic(-10, -10, 30, 30, solveOriginalU(0)), 4);
  expect(angleSegs[8]!).toBeCloseTo(evalCubic(-10, -10, 30, 30, solveOriginalU(30)), 4);
  // 任意中间采样 x=7.5 帧 (0.25s) 也应与原曲线在 7.5 帧处一致
  const clippedT = solveOriginalU(0);
  expect(clippedT).toBeGreaterThan(0);
  const subX = evalCubic(p0[0]!, p1[0]!, p2[0]!, p3[0]!, 0.25);
  const subY = evalCubic(p0[1]!, p1[1]!, p2[1]!, p3[1]!, 0.25);
  expect(subY).toBeCloseTo(evalCubic(-10, -10, 30, 30, solveOriginalU(subX * 30)), 2);

  // Lagging curve prepends [0, vFirst, 0, tFirst, vFirst] and trailing hold to duration=1
  const eyeSegs = doc.Curves.find((c) => c.Id === "ParamEyeLOpen")!.Segments;
  expect(eyeSegs.slice(0, 5)).toEqual([0, 0.4, 0, 0.5, 0.4]);
  expect(eyeSegs.slice(-3)).toEqual([0, 1, 1]);
});

test("compiled qiqi_girl & rain_girl previews exclude hidden cover layers and clip motions to workspaceEnd", async () => {
  const qiqiDir = join(REPO, "data/example/qiqi_girl");
  const rainDir = join(REPO, "data/example/rain_girl");
  const corePath = join(REPO, "web/vendor/live2dcubismcore.min.js");
  if (!existsSync(qiqiDir) || !existsSync(rainDir) || !existsSync(corePath)) return;

  if (!Reflect.get(globalThis, "Live2DCubismCore")) {
    const code = await readFile(corePath, "utf8");
    const run = new Function("__dirname", `${code}; return Live2DCubismCore;`);
    Reflect.set(globalThis, "Live2DCubismCore", run(dirname(corePath)));
  }
  const core = Reflect.get(globalThis, "Live2DCubismCore") as {
    Moc: { fromArrayBuffer(buf: ArrayBuffer): { _ptr?: number } };
    Model: { fromMoc(moc: unknown): { drawables: { ids: string[] }; release(): void } };
  };

  for (const spec of [
    { dir: qiqiDir, hiddenName: "图层 166", expectedDur: 6.967 },
    { dir: rainDir, hiddenName: "图层 105", expectedDur: 7.967 },
  ]) {
    const dataDir = await makeTempDir("l2d-artist-ex-");
    const lib = new AssetLibrary(dataDir, REPO);
    const registered = await lib.register(spec.dir);
    expect(registered.length).toBe(1);
    const asset = registered[0]!;

    const modelText = await (await lib.file(asset.id, "model.model3.json")).text();
    const modelDoc = JSON.parse(modelText) as {
      FileReferences: { Motions?: Record<string, Array<{ File: string }>> };
    };
    const firstMotion = Object.values(modelDoc.FileReferences.Motions ?? {})[0]?.[0]?.File;
    expect(firstMotion).toBeDefined();
    const motionDoc = JSON.parse(await (await lib.file(asset.id, firstMotion!)).text()) as {
      Meta: { Duration: number; AreBeziersRestricted: boolean };
    };
    expect(motionDoc.Meta.Duration).toBeCloseTo(spec.expectedDur, 3);
    expect(motionDoc.Meta.AreBeziersRestricted).toBe(false);

    const authoringDoc = JSON.parse(await (await lib.file(asset.id, "model.authoring.json")).text()) as {
      drawables: Array<{ id: string; name: string }>;
    };
    const hiddenDrawable = authoringDoc.drawables.find((d) => d.name === spec.hiddenName);
    expect(hiddenDrawable).toBeDefined();

    const mocBuf = await (await lib.file(asset.id, "model.moc3")).arrayBuffer();
    const moc = core.Moc.fromArrayBuffer(mocBuf);
    const liveModel = core.Model.fromMoc(moc);
    try {
      expect(liveModel.drawables.ids).not.toContain(hiddenDrawable!.id);
    } finally {
      liveModel.release();
    }
  }
}, 90_000);
