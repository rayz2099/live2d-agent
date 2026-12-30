import { describe, expect, test } from "bun:test";
import { createCanvas, loadImage, type Canvas } from "@napi-rs/canvas";
import { Window } from "happy-dom";
import {
  MeshAttachment as Mesh42,
  PathAttachment as Path42,
  RegionAttachment as Region42,
  Skin as Skin42,
} from "spine-core-42";
import {
  MeshAttachment as Mesh43,
  PathAttachment as Path43,
  RegionAttachment as Region43,
  Sequence as Sequence43,
  Skin as Skin43,
} from "spine-core-43";
import type { InspectBridge, PlaybackState, RuntimeSnapshot } from "../../src/inspection/types";
import {
  assetUrl,
  captureStagePngBlob,
  localUrl,
  resolveStageBackground,
  type PlayerAsset,
  type PlayerUI,
} from "./common";
import { createOverlay, inTriangle, projectPoint } from "./inspect-overlay";
import {
  atlasPages,
  atlasPremultipliedAlpha,
  binaryVersion,
  pickDefaultAnimation,
  pickDefaultSkin,
  runtimeVersion,
  spineAlphaConfig,
  spinePhaseTime,
  syncSpineSelectValues,
} from "./spine";
import { attachSpineControls, buildSpineKeyframeSummary } from "./spine-controls";

const asset = { baseUrl: "/api/library/assets/test/files/" };

/** 为 happy-dom 画布节点挂载 @napi-rs/canvas 真实 2D 后端，使离屏合成与 PNG 解码能在无头测试中闭环验证。 */
function installReal2dCanvas(win: Window): WeakMap<object, Canvas> {
  const map = new WeakMap<object, Canvas>();
  const origCreate = win.document.createElement.bind(win.document);
  win.document.createElement = ((tag: string, opts?: unknown) => {
    const el = origCreate(tag, opts as never);
    if (String(tag).toLowerCase() !== "canvas") return el;
    const canvas = el as unknown as HTMLCanvasElement;
    const backing = createCanvas(300, 150);
    map.set(canvas, backing);
    Object.defineProperty(canvas, "width", {
      get: () => backing.width,
      set: (val: number) => {
        const nextW = Number(val) || 0;
        backing.width = nextW;
      },
      configurable: true,
    });
    Object.defineProperty(canvas, "height", {
      get: () => backing.height,
      set: (val: number) => {
        const nextH = Number(val) || 0;
        backing.height = nextH;
      },
      configurable: true,
    });
    canvas.getContext = ((kind: string) => {
      if (kind !== "2d") return null;
      const ctx = backing.getContext("2d");
      const origDraw = ctx.drawImage.bind(ctx);
      ctx.drawImage = ((img: unknown, ...args: number[]) => {
        const mapped = img && typeof img === "object" ? map.get(img) : undefined;
        const src = mapped ? mapped : img;
        const fn = origDraw as (...params: unknown[]) => void;
        fn(src, ...args);
      }) as typeof ctx.drawImage;
      return ctx as unknown as CanvasRenderingContext2D;
    }) as HTMLCanvasElement["getContext"];
    canvas.toBlob = ((cb: BlobCallback, type?: string, quality?: unknown) => {
      backing.toBlob(cb, type, quality);
    }) as HTMLCanvasElement["toBlob"];
    canvas.toDataURL = ((type?: string, quality?: unknown) => {
      return backing.toDataURL(type, quality);
    }) as HTMLCanvasElement["toDataURL"];
    return el;
  }) as typeof win.document.createElement;
  return map;
}

/** 解码 PNG Blob 并读取指定坐标像素 RGBA，用于验证合成截图确实包含底图与覆盖层颜色。 */
async function readPngPixel(blob: Blob, x: number, y: number): Promise<number[]> {
  const ab = await blob.arrayBuffer();
  const buf = Buffer.from(ab);
  const img = await loadImage(buf);
  const out = createCanvas(img.width, img.height);
  const ctx = out.getContext("2d");
  ctx.drawImage(img, 0, 0);
  const imgData = ctx.getImageData(x, y, 1, 1);
  return Array.from(imgData.data);
}

/** 在临时 happy-dom 浏览器全局下执行播放器 DOM 控件测试，结束后精确还原全局变量。 */
async function withDomGlobals(run: (win: Window) => Promise<void> | void): Promise<void> {
  const win = new Window({ url: "http://localhost:3000/" });
  const keys = [
    "window",
    "document",
    "HTMLCanvasElement",
    "HTMLElement",
    "HTMLInputElement",
    "HTMLButtonElement",
    "HTMLSelectElement",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "MediaRecorder",
    "URL",
  ] as const;
  const saved = new Map(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  const patched: Record<string, unknown> = {
    window: win,
    document: win.document,
    HTMLCanvasElement: win.HTMLCanvasElement,
    HTMLElement: win.HTMLElement,
    HTMLInputElement: win.HTMLInputElement,
    HTMLButtonElement: win.HTMLButtonElement,
    HTMLSelectElement: win.HTMLSelectElement,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    URL: win.URL,
  };
  for (const [k, v] of Object.entries(patched)) {
    Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
  }
  try {
    await run(win);
  } finally {
    for (const k of keys) {
      const desc = saved.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc);
      else Reflect.deleteProperty(globalThis, k);
    }
    void win.happyDOM.close();
  }
}

/** 路径与版本在运行时加载前失败，避免把外站资源或不兼容骨骼交给官方播放器。 */
describe("播放器加载与几何边界", () => {
  test("Spine 循环反馈使用相位，非循环钳制结束时间", () => {
    expect(spinePhaseTime(45.5, 2, true)).toBe(1.5);
    expect(spinePhaseTime(46, 2, true)).toBe(0);
    expect(spinePhaseTime(45.5, 2, false)).toBe(2);
    expect(spinePhaseTime(1, 0, true)).toBe(0);
    expect(() => spinePhaseTime(Infinity, 2, true)).toThrow();
  });
  test("资源路径逐段编码且限制在资产目录", () => {
    const old = Reflect.get(globalThis, "location");
    Reflect.set(globalThis, "location", { origin: "http://localhost:3000" });
    try {
      const encoded = assetUrl(asset, "角色/runtime/model.model3.json");
      expect(encoded).toBe("http://localhost:3000/api/library/assets/test/files/%E8%A7%92%E8%89%B2/runtime/model.model3.json");
      for (const bad of ["../secret", "/secret", "https://example.com/model", "model?upload=1", "a\\b"]) {
        expect(() => assetUrl(asset, bad)).toThrow();
      }
      expect(() => localUrl("https://example.com/private.png")).toThrow();
    } finally {
      if (old === undefined) Reflect.deleteProperty(globalThis, "location");
      else Reflect.set(globalThis, "location", old);
    }
  });

  test("仅选择明确对应的 Spine 版本", () => {
    expect(runtimeVersion("4.2.120")).toBe("4.2");
    expect(runtimeVersion("4.3.13")).toBe("4.3");
    for (const ver of ["", "3.8.99", "4.1.0", "4.30.0", "5.0.0"]) {
      expect(() => runtimeVersion(ver)).toThrow();
    }
  });

  test("读取二进制版本头而非猜测文件扩展名", () => {
    const ver = new TextEncoder().encode("4.3.13");
    const buf = new Uint8Array(9 + ver.length);
    buf[8] = ver.length + 1;
    buf.set(ver, 9);
    expect(binaryVersion(buf.buffer)).toBe("4.3.13");
    expect(() => binaryVersion(new ArrayBuffer(8))).toThrow();
    expect(() => binaryVersion(new ArrayBuffer(10))).toThrow();
  });

  test("atlas PMA按官方页面语义选择，省略为false，混合页面明确拒绝", () => {
    const straight = "page.png\nsize: 64,64\nregion\nbounds: 0,0,64,64\n";
    const explicitFalse = straight.replace("size: 64,64", "size: 64,64\npma: false");
    const pma = straight.replace("size: 64,64", "size: 64,64\npma: true");
    expect(atlasPremultipliedAlpha(straight)).toBe(false);
    expect(atlasPremultipliedAlpha(explicitFalse)).toBe(false);
    expect(atlasPremultipliedAlpha(pma)).toBe(true);
    expect(spineAlphaConfig("4.2", straight)).toEqual({ premultipliedAlpha: false });
    expect(spineAlphaConfig("4.3", straight)).toEqual({});
    expect(spineAlphaConfig("4.3", pma + "\n" + straight)).toEqual({});
    expect(atlasPremultipliedAlpha(pma + "\n" + pma.replace("page.png", "second.png"))).toBe(true);
    expect(() => atlasPremultipliedAlpha(pma + "\n" + straight.replace("page.png", "second.png"))).toThrow("混合");
    expect(() => atlasPremultipliedAlpha(pma.replace("pma: true", "pma: maybe"))).toThrow("true或false");
  });

  test("atlas 多页解析与非法页名拒绝", () => {
    const atlas = "one.png\nsize: 64,64\npiece\n bounds: 0,0,64,64\n\ntwo.png\nsize: 32,32\npart\n bounds: 0,0,32,32\n";
    expect(atlasPages(atlas)).toEqual(["one.png", "two.png"]);
    expect(() => atlasPages("https://example.com/texture.png\nsize: 64,64")).toThrow();
    expect(() => atlasPages("")).toThrow();
  });

  test("MVP 投影与三角形命中排除透明外框", () => {
    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    expect(projectPoint(identity, 0, 0, 200, 100)).toEqual([100, 50]);
    expect(inTriangle([2, 2], [0, 0], [10, 0], [0, 10])).toBe(true);
    expect(inTriangle([9, 9], [0, 0], [10, 0], [0, 10])).toBe(false);
  });

  test("Spine 关键帧摘要在播放态与检查偏转态均附带 revision 与关节参数", () => {
    const play = buildSpineKeyframeSummary({
      revision: "rev-1234",
      inspectMode: false,
      boneOffsets: {},
      state: { paused: true, timeSec: 0.5, durationSec: 1.2, motionKey: "walk", motionLabel: "walk" },
    });
    expect(play.summaryText).toContain("[Spine revision=rev-1234]");
    expect(play.summaryText).toContain("动作=walk");
    expect(play.activeParams).toEqual({});

    const inspect = buildSpineKeyframeSummary({
      revision: "rev-1234",
      inspectMode: true,
      boneOffsets: { thigh_left: 20, upperarm_right: -15 },
      state: { paused: true, timeSec: 0, durationSec: 1.2, motionKey: "walk", motionLabel: "walk" },
    });
    expect(inspect.summaryText).toContain("[Spine revision=rev-1234]");
    expect(inspect.summaryText).toContain("thigh_left=+20°");
    expect(inspect.summaryText).toContain("upperarm_right=-15°");
    expect(inspect.activeParams).toEqual({ "bone:thigh_left": 20, "bone:upperarm_right": -15 });
  });

  test("Spine 控件条支持时间轴拖动、±0.1s 微调、检查态截图与服务端视频导出回调", async () => {
    await withDomGlobals(async (win) => {
      const ctrl = new AbortController();
      const stage = win.document.createElement("div") as unknown as HTMLDivElement;
      const controls = win.document.createElement("div") as unknown as HTMLDivElement;
      const details = win.document.createElement("div") as unknown as HTMLDivElement;
      const canvas = win.document.createElement("canvas") as unknown as HTMLCanvasElement;
      Object.assign(canvas, {
        toBlob: (cb: (blob: Blob | null) => void) => cb(new Blob(["png-data"], { type: "image/png" })),
        captureStream: () => ({ getTracks: () => [{ stop() {} }] }),
      });

      class FakeRecorder {
        state = "inactive";
        mimeType = "video/webm";
        ondataavailable: ((ev: { data: Blob }) => void) | null = null;
        onstop: (() => void) | null = null;
        onerror: (() => void) | null = null;
        static isTypeSupported() { return true; }
        start() {
          this.state = "recording";
          setTimeout(() => {
            this.ondataavailable?.({ data: new Blob(["webm-bytes"], { type: "video/webm" }) });
            this.state = "inactive";
            this.onstop?.();
          }, 5);
        }
        stop() {
          if (this.state !== "inactive") {
            this.state = "inactive";
            this.onstop?.();
          }
        }
      }
      Object.defineProperty(globalThis, "MediaRecorder", { configurable: true, writable: true, value: FakeRecorder });

      let paused = false;
      let timeSec = 0.05;
      let inspectMode = true;
      let loop = true;
      let selected = "walk";
      const seeks: number[] = [];
      const playbackEvents: PlaybackState[] = [];
      const captures: string[] = [];
      const videoExports: Array<{ motion: string; duration: number; size: number }> = [];

      const ui: PlayerUI = {
        stage,
        controls,
        details,
        signal: ctrl.signal,
        status() {},
        error(err) { throw err; },
        cleanup() {},
      };
      const testAsset: PlayerAsset = {
        id: "sp-1",
        name: "小浣熊",
        kind: "spine",
        entry: "model.json",
        atlas: "model.atlas",
        baseUrl: "/api/spine/projects/sp-1/revisions/rev-1/files/",
        folder: "",
        supported: true,
        issues: [],
        onPlaybackChange: (s) => playbackEvents.push(s),
        onCaptureKeyframe: (cap) => { captures.push(cap.summaryText); },
        onExportMotionVideo: (p) => { videoExports.push({ motion: p.motion, duration: p.duration, size: p.blob.size }); },
      };

      const handle = attachSpineControls(ui, testAsset, {
        getAnimations: () => [{ name: "walk", duration: 1.2 }],
        getSkins: () => [{ name: "default" }],
        getSelectedAnimation: () => selected,
        setSelectedAnimation: (name, nextLoop) => { selected = name; loop = nextLoop; },
        selectSkin: () => {},
        isPaused: () => paused,
        setPaused: (next) => { paused = next; return paused; },
        getLoop: () => loop,
        setLoop: (next) => { loop = next; },
        setSpeed: () => {},
        seekTime: (t) => { timeSec = t; seeks.push(t); return t; },
        getPlaybackState: () => ({ paused, timeSec, durationSec: 1.2, motionKey: selected, motionLabel: selected }),
        getBonePoseOffsets: () => ({ thigh_left: 25 }),
        getInspectMode: () => inspectMode,
        getRevision: () => "rev-1",
        getCanvas: () => canvas,
      });

      const slider = controls.querySelector('input[aria-label="关键帧时间轴"]') as HTMLInputElement;
      expect(slider).toBeTruthy();

      // 验证在 inspectMode（含关节偏转）下仍可一键截图且带上 revision 与偏转角。
      const capture = await handle.captureKeyframe();
      expect(capture.summaryText).toContain("[Spine revision=rev-1]");
      expect(capture.summaryText).toContain("thigh_left=+25°");
      expect(captures).toHaveLength(1);

      // 切换回播放态验证时间轴滑杆与 ±0.1s 微调按钮。
      inspectMode = false;
      handle.syncUi();
      const buttons = Array.from(controls.querySelectorAll("button"));
      const backBtn = buttons.find((b) => b.textContent === "◀ -0.1s")!;
      const fwdBtn = buttons.find((b) => b.textContent === "+0.1s ▶")!;
      backBtn.click();
      await Promise.resolve();
      expect(seeks.at(-1)).toBeCloseTo(1.15, 3);
      fwdBtn.click();
      await Promise.resolve();
      expect(seeks.at(-1)).toBeCloseTo(0.05, 3);

      slider.value = "0.60";
      slider.dispatchEvent(new win.Event("input") as unknown as Event);
      expect(seeks.at(-1)).toBeCloseTo(0.6, 3);
      expect(playbackEvents.length).toBeGreaterThan(0);

      // 验证走 onExportMotionVideo 服务端转码回调。
      await handle.exportMotionVideo();
      expect(videoExports).toEqual([{ motion: "walk", duration: 1.2, size: 10 }]);
      ctrl.abort();
    });
  });

  test("pickDefaultAnimation 跳过 0 秒姿态并按展示优先级选出 spineboy/raptor/chibi-stickers/mix-and-match 默认动画", () => {
    const spineboyAnims = [
      { name: "aim", duration: 0 },
      { name: "death", duration: 4.933 },
      { name: "idle", duration: 1.667 },
      { name: "run", duration: 0.667 },
      { name: "walk", duration: 1.0 },
    ];
    expect(pickDefaultAnimation(spineboyAnims)).toBe("walk");

    const raptorAnims = [
      { name: "gun-grab", duration: 0.667 },
      { name: "gun-holster", duration: 0.667 },
      { name: "jump", duration: 1.533 },
      { name: "roar", duration: 2.133 },
      { name: "walk", duration: 1.267 },
    ];
    expect(pickDefaultAnimation(raptorAnims)).toBe("walk");

    // chibi-stickers 同时包含 interactive/head/idle(2.0s) 与 movement/trot-front(1.0s)，应选全身小跑。
    const chibiAnims = [
      { name: "emotes/wave", duration: 1.0 },
      { name: "interactive/head/down", duration: 0 },
      { name: "interactive/head/idle", duration: 2.0 },
      { name: "movement/idle-front", duration: 1.3 },
      { name: "movement/trot-front", duration: 1.0 },
    ];
    expect(pickDefaultAnimation(chibiAnims)).toBe("movement/trot-front");

    const mixMatchAnims = [
      { name: "aware", duration: 1.067 },
      { name: "blink", duration: 1.032 },
      { name: "dance", duration: 0.5 },
      { name: "dress-up", duration: 2.767 },
      { name: "idle", duration: 1.167 },
      { name: "walk", duration: 0.667 },
    ];
    expect(pickDefaultAnimation(mixMatchAnims)).toBe("walk");

    const customAnims = [
      { name: "pose", duration: 0 },
      { name: "cast_spell", duration: 0.8 },
      { name: "stand", duration: 1.2 },
    ];
    expect(pickDefaultAnimation(customAnims)).toBe("cast_spell");

    const staticOnly = [
      { name: "aim", duration: 0 },
      { name: "setup", duration: 0 },
    ];
    expect(pickDefaultAnimation(staticOnly)).toBe("aim");
    expect(pickDefaultAnimation([])).toBeUndefined();
  });

  test("pickDefaultSkin 兼容 Spine 4.2/4.3 识别完整角色皮肤并排除纯路径附件", () => {
    const makeRegion43 = (label: string) => new Region43(label, new Sequence43(1, false));
    const makeMesh43 = (label: string) => new Mesh43(label, new Sequence43(1, false));

    // chibi-stickers: default 仅 16 个公共部件，erikari 含 77 个完整角色部件。
    const chibiDefault = new Skin43("default");
    for (let i = 0; i < 16; i += 1) chibiDefault.setAttachment(i, `shadow_${i}`, makeRegion43(`shadow_${i}`));
    const chibiDavide = new Skin43("davide");
    for (let i = 0; i < 62; i += 1) chibiDavide.setAttachment(i, `part_${i}`, makeMesh43(`part_${i}`));
    const chibiErikari = new Skin43("erikari");
    for (let i = 0; i < 77; i += 1) chibiErikari.setAttachment(i, `part_${i}`, makeRegion43(`part_${i}`));
    expect(pickDefaultSkin([chibiDefault, chibiDavide, chibiErikari])).toBe("erikari");

    // mix-and-match: default 仅含 PathAttachment，优先从 full-skins/* 挑选附件最多的完整套装。
    const mixDefault = new Skin43("default");
    for (let i = 0; i < 4; i += 1) mixDefault.setAttachment(i, `path_${i}`, new Path43(`path_${i}`));
    const hairSkin = new Skin43("hair/long-blue-with-scarf");
    for (let i = 0; i < 21; i += 1) hairSkin.setAttachment(i, `hair_${i}`, makeMesh43(`hair_${i}`));
    const fullBoy = new Skin43("full-skins/boy");
    for (let i = 0; i < 43; i += 1) fullBoy.setAttachment(i, `boy_${i}`, makeRegion43(`boy_${i}`));
    const fullGirl = new Skin43("full-skins/girl");
    for (let i = 0; i < 52; i += 1) fullGirl.setAttachment(i, `girl_${i}`, makeMesh43(`girl_${i}`));
    expect(pickDefaultSkin([mixDefault, hairSkin, fullBoy, fullGirl])).toBe("full-skins/girl");

    // Spine 4.2: default 已含主体部件时保持 default 不切换。
    const v42Default = new Skin42("default");
    for (let i = 0; i < 25; i += 1) v42Default.setAttachment(i, `body_${i}`, new Region42(`body_${i}`, `body_${i}`));
    v42Default.setAttachment(25, "cape_mesh", new Mesh42("cape_mesh", "cape_mesh"));
    const v42Alt = new Skin42("hat");
    v42Alt.setAttachment(26, "hat_path", new Path42("hat_path"));
    v42Alt.setAttachment(27, "hat", new Region42("hat", "hat"));
    expect(pickDefaultSkin([v42Default, v42Alt])).toBe("default");

    // 单皮肤直接返回唯一皮肤名。
    expect(pickDefaultSkin([v42Default])).toBe("default");
    expect(pickDefaultSkin([])).toBeUndefined();
  });

  test("attachSpineControls 配合 syncSpineSelectValues 使动画与皮肤下拉框同初始画布一致", async () => {
    await withDomGlobals(async (win) => {
      const ctrl = new AbortController();
      const stage = win.document.createElement("div") as unknown as HTMLDivElement;
      const controls = win.document.createElement("div") as unknown as HTMLDivElement;
      const details = win.document.createElement("div") as unknown as HTMLDivElement;
      const ui: PlayerUI = {
        stage,
        controls,
        details,
        signal: ctrl.signal,
        status() {},
        error(err) { throw err; },
        cleanup() {},
      };
      const testAsset: PlayerAsset = {
        id: "sp-mix",
        name: "Mix and Match",
        kind: "spine",
        entry: "mix-and-match-pro.json",
        atlas: "mix-and-match-pma.atlas",
        baseUrl: "/api/library/assets/sp-mix/files/",
        folder: "",
        supported: true,
        issues: [],
      };

      const anims = [
        { name: "aware", duration: 1.067 },
        { name: "walk", duration: 0.667 },
      ];
      const skins = [{ name: "default" }, { name: "full-skins/girl" }];
      const selectedAnim = pickDefaultAnimation(anims);
      const selectedSkin = "full-skins/girl";

      const handle = attachSpineControls(ui, testAsset, {
        getAnimations: () => anims,
        getSkins: () => skins,
        getSelectedAnimation: () => selectedAnim,
        setSelectedAnimation: () => {},
        selectSkin: () => {},
        isPaused: () => false,
        setPaused: () => false,
        getLoop: () => true,
        setLoop: () => {},
        setSpeed: () => {},
        seekTime: () => 0,
        getPlaybackState: () => ({
          paused: false,
          timeSec: 0,
          durationSec: 0.67,
          motionKey: selectedAnim ?? null,
          motionLabel: selectedAnim ?? null,
        }),
        getBonePoseOffsets: () => ({}),
        getInspectMode: () => false,
        getRevision: () => undefined,
        getCanvas: () => null,
      });
      syncSpineSelectValues(controls, selectedAnim, selectedSkin);
      handle.syncUi();

      const animSelect = controls.querySelector('select[aria-label="动画"]') as HTMLSelectElement;
      const skinSelect = controls.querySelector('select[aria-label="皮肤"]') as HTMLSelectElement;
      expect(animSelect.value).toBe("walk");
      expect(skinSelect.value).toBe("full-skins/girl");
      ctrl.abort();
    });
  });

  test("resolveStageBackground 区分无舞台节点、黑底、白底与棋盘格", async () => {
    await withDomGlobals((win) => {
      const nullBg = resolveStageBackground(null);
      expect(nullBg).toBe("transparent");

      const stage = win.document.createElement("div") as unknown as HTMLElement;
      const defaultBg = resolveStageBackground(stage);
      expect(defaultBg).toBe("checker");

      stage.style.backgroundColor = "#000000";
      const hexBlack = resolveStageBackground(stage);
      expect(hexBlack).toBe("black");

      stage.style.backgroundColor = "rgb(0, 0, 0)";
      const rgbBlack = resolveStageBackground(stage);
      expect(rgbBlack).toBe("black");

      stage.style.backgroundColor = "#ffffff";
      const hexWhite = resolveStageBackground(stage);
      expect(hexWhite).toBe("white");

      stage.style.backgroundColor = "rgb(255, 255, 255)";
      const rgbWhite = resolveStageBackground(stage);
      expect(rgbWhite).toBe("white");
    });
  });

  test("buildSpineKeyframeSummary 按 overlayFlags 显式标注骨骼线与 Mesh 网格覆盖层", () => {
    const bonesOnly = buildSpineKeyframeSummary({
      revision: "rev-2",
      inspectMode: true,
      boneOffsets: {},
      state: { paused: true, timeSec: 0, durationSec: 1.0, motionKey: null, motionLabel: null },
      overlayFlags: { bones: true, mesh: false },
    });
    expect(bonesOnly.summaryText).toContain("含骨骼线覆盖层");

    const bothPlay = buildSpineKeyframeSummary({
      revision: "rev-2",
      inspectMode: false,
      boneOffsets: {},
      state: { paused: true, timeSec: 0.25, durationSec: 1.0, motionKey: "walk", motionLabel: "walk" },
      overlayFlags: { bones: true, mesh: true },
    });
    expect(bothPlay.summaryText).toContain("含骨骼线与Mesh网格覆盖层");

    const meshOnly = buildSpineKeyframeSummary({
      revision: "rev-2",
      inspectMode: false,
      boneOffsets: {},
      state: { paused: true, timeSec: 0.25, durationSec: 1.0, motionKey: "walk", motionLabel: "walk" },
      overlayFlags: { bones: false, mesh: true },
    });
    expect(meshOnly.summaryText).toContain("含Mesh网格覆盖层");

    const noneOn = buildSpineKeyframeSummary({
      revision: "rev-2",
      inspectMode: false,
      boneOffsets: {},
      state: { paused: true, timeSec: 0.25, durationSec: 1.0, motionKey: "walk", motionLabel: "walk" },
      overlayFlags: { bones: false, mesh: false },
    });
    expect(noneOn.summaryText).not.toContain("覆盖层");
  });

  test("captureStagePngBlob 在缺尺寸或无 2D 上下文时显式报错，且能合成背景、主画布与覆盖层像素", async () => {
    await withDomGlobals(async (win) => {
      const badCanvas = win.document.createElement("canvas") as unknown as HTMLCanvasElement;
      badCanvas.width = 0;
      badCanvas.height = 0;
      const sizeErrTask = captureStagePngBlob({ canvas: badCanvas, background: "black" });
      await expect(sizeErrTask).rejects.toThrow("无法确定截图画布尺寸");

      const plainCanvas = win.document.createElement("canvas") as unknown as HTMLCanvasElement;
      plainCanvas.width = 32;
      plainCanvas.height = 32;
      const ctxErrTask = captureStagePngBlob({ canvas: plainCanvas, background: "white" });
      await expect(ctxErrTask).rejects.toThrow("无法创建 2D 合成画布上下文");

      installReal2dCanvas(win);
      const base = win.document.createElement("canvas") as unknown as HTMLCanvasElement;
      base.width = 40;
      base.height = 40;
      const baseCtx = base.getContext("2d")!;
      baseCtx.fillStyle = "#ff0000";
      baseCtx.fillRect(10, 10, 20, 20);

      const overlay = win.document.createElement("canvas") as unknown as HTMLCanvasElement;
      overlay.width = 40;
      overlay.height = 40;
      const ovCtx = overlay.getContext("2d")!;
      ovCtx.fillStyle = "#a3e635";
      ovCtx.fillRect(0, 24, 40, 4);

      const checkerBlob = await captureStagePngBlob({ canvas: base, overlayCanvas: overlay, background: "checker" });
      const lightCell = await readPngPixel(checkerBlob, 2, 2);
      const darkCell = await readPngPixel(checkerBlob, 18, 2);
      const bodyPx = await readPngPixel(checkerBlob, 15, 15);
      const boneOverBody = await readPngPixel(checkerBlob, 15, 25);
      const boneOutsideBody = await readPngPixel(checkerBlob, 5, 25);
      expect(lightCell).toEqual([238, 242, 246, 255]);
      expect(darkCell).toEqual([223, 229, 236, 255]);
      expect(bodyPx).toEqual([255, 0, 0, 255]);
      expect(boneOverBody).toEqual([163, 230, 53, 255]);
      expect(boneOutsideBody).toEqual([163, 230, 53, 255]);

      const blackBlob = await captureStagePngBlob({ canvas: base, overlayCanvas: null, background: "black" });
      const blackBgPx = await readPngPixel(blackBlob, 2, 2);
      expect(blackBgPx).toEqual([0, 0, 0, 255]);

      const whiteBlob = await captureStagePngBlob({ canvas: base, overlayCanvas: null, background: "white" });
      const whiteBgPx = await readPngPixel(whiteBlob, 2, 2);
      expect(whiteBgPx).toEqual([255, 255, 255, 255]);
    });
  });

  test("attachSpineControls captureKeyframe 合成舞台背景与骨骼覆盖层并在文案附带含骨骼线标记", async () => {
    await withDomGlobals(async (win) => {
      installReal2dCanvas(win);
      const ctrl = new AbortController();
      const stage = win.document.createElement("div") as unknown as HTMLDivElement;
      stage.style.backgroundColor = "#000000";
      const controls = win.document.createElement("div") as unknown as HTMLDivElement;
      const details = win.document.createElement("div") as unknown as HTMLDivElement;
      const baseCanvas = win.document.createElement("canvas") as unknown as HTMLCanvasElement;
      baseCanvas.width = 48;
      baseCanvas.height = 48;
      const baseCtx = baseCanvas.getContext("2d")!;
      baseCtx.fillStyle = "#0000ff";
      baseCtx.fillRect(16, 16, 16, 16);

      const overlayCanvas = win.document.createElement("canvas") as unknown as HTMLCanvasElement;
      overlayCanvas.width = 48;
      overlayCanvas.height = 48;
      const ovCtx = overlayCanvas.getContext("2d")!;
      ovCtx.fillStyle = "#a3e635";
      ovCtx.fillRect(20, 4, 4, 40);

      let capturedBlob: Blob | null = null;
      let capturedText = "";
      const ui: PlayerUI = {
        stage,
        controls,
        details,
        signal: ctrl.signal,
        status() {},
        error(err) { throw err; },
        cleanup() {},
      };
      const testAsset: PlayerAsset = {
        id: "sp-ov",
        name: "Raptor",
        kind: "spine",
        entry: "raptor.json",
        atlas: "raptor.atlas",
        baseUrl: "/api/spine/projects/sp-ov/revisions/rev-9/files/",
        folder: "",
        supported: true,
        issues: [],
        onCaptureKeyframe: (cap) => {
          capturedBlob = cap.blob;
          capturedText = cap.summaryText;
        },
      };

      const handle = attachSpineControls(ui, testAsset, {
        getAnimations: () => [{ name: "walk", duration: 1.0 }],
        getSkins: () => [{ name: "default" }],
        getSelectedAnimation: () => "walk",
        setSelectedAnimation: () => {},
        selectSkin: () => {},
        isPaused: () => false,
        setPaused: () => true,
        getLoop: () => true,
        setLoop: () => {},
        setSpeed: () => {},
        seekTime: () => 0,
        getPlaybackState: () => ({ paused: true, timeSec: 0.4, durationSec: 1.0, motionKey: "walk", motionLabel: "walk" }),
        getBonePoseOffsets: () => ({}),
        getInspectMode: () => false,
        getRevision: () => "rev-9",
        getCanvas: () => baseCanvas,
        getOverlayCanvas: () => overlayCanvas,
        getOverlayFlags: () => ({ bones: true, mesh: false }),
        getStage: () => stage,
      });

      const capture = await handle.captureKeyframe();
      expect(capturedText).toContain("含骨骼线");
      expect(capture.summaryText).toContain("含骨骼线");
      expect(capturedBlob).toBeTruthy();

      const bgPx = await readPngPixel(capture.blob, 2, 2);
      const bodyPx = await readPngPixel(capture.blob, 17, 24);
      const overlayPx = await readPngPixel(capture.blob, 22, 10);
      expect(bgPx).toEqual([0, 0, 0, 255]);
      expect(bodyPx).toEqual([0, 0, 255, 255]);
      expect(overlayPx).toEqual([163, 230, 53, 255]);
      ctrl.abort();
    });
  });

  test("createOverlay flushForCapture 在无 DOM 布局下对齐画布尺寸并随开关切换绘制深底亮色骨骼线", async () => {
    await withDomGlobals((win) => {
      const backingMap = installReal2dCanvas(win);
      const ctrl = new AbortController();
      const cleaners: Array<() => void> = [];
      const stage = win.document.createElement("div") as unknown as HTMLDivElement;
      const controls = win.document.createElement("div") as unknown as HTMLDivElement;
      const details = win.document.createElement("div") as unknown as HTMLDivElement;
      const canvas = win.document.createElement("canvas") as unknown as HTMLCanvasElement;
      canvas.width = 120;
      canvas.height = 80;
      stage.append(canvas);

      const ui: PlayerUI = {
        stage,
        controls,
        details,
        signal: ctrl.signal,
        status() {},
        error(err) { throw err; },
        cleanup(fn) { cleaners.push(fn); },
      };
      const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
      const bridge: InspectBridge = { publish() {}, select() {} };
      const overlay = createOverlay(ui, canvas, () => identity, bridge);

      const snap: RuntimeSnapshot = {
        format: "spine",
        nodes: [
          {
            id: "bone:1",
            parentId: null,
            kind: "bone",
            name: "thigh",
            props: { "世界 X": 0, "世界 Y": 0, a: 1, c: 0, 长度: 0.5 },
          },
        ],
        meshes: [
          {
            nodeId: "mesh:1",
            vertices: [-0.5, -0.5, -0.1, -0.5, -0.5, -0.1],
            triangles: [0, 1, 2],
            uvs: [0, 0, 1, 0, 0, 1],
            texture: 0,
          },
        ],
        params: [],
        textures: [],
        notes: [],
      };
      overlay.setSnapshot(snap);

      // 覆盖层全关时返回 null。
      overlay.update({ selected: null, bones: false, mesh: false });
      const hiddenLayer = overlay.flushForCapture();
      expect(hiddenLayer).toBeNull();

      // 开启骨骼线：在无布局矩形（0x0）时按画布像素 120x80 对齐，并先绘深色衬底再叠 #a3e635 亮绿骨骼。
      overlay.update({ selected: null, bones: true, mesh: false });
      const boneLayer = overlay.flushForCapture();
      expect(boneLayer).toBeTruthy();
      expect(boneLayer!.width).toBe(120);
      expect(boneLayer!.height).toBe(80);
      const backing = backingMap.get(boneLayer!)!;
      const bctx = backing.getContext("2d");
      const centerData = bctx.getImageData(75, 40, 1, 1);
      const centerPx = Array.from(centerData.data);
      expect(centerPx).toEqual([163, 230, 53, 255]);
      // 距离中心线 2px 的外缘应出现深色描边衬底过渡像素而非完全透明。
      const rimData = bctx.getImageData(75, 38, 1, 1);
      const rimPx = Array.from(rimData.data);
      expect(rimPx[3]!).toBeGreaterThan(0);

      // 选中骨骼时应使用高亮橙色 #f59e0b 覆盖，即使 bones 开关关闭。
      overlay.update({ selected: "bone:1", bones: false, mesh: false });
      const selectedLayer = overlay.flushForCapture();
      expect(selectedLayer).toBeTruthy();
      const selBacking = backingMap.get(selectedLayer!)!;
      const selCtx = selBacking.getContext("2d");
      const selData = selCtx.getImageData(75, 40, 1, 1);
      const selPx = Array.from(selData.data);
      expect(selPx).toEqual([245, 158, 11, 255]);

      // 仅开启 Mesh 网格时应返回非空画布。
      overlay.update({ selected: null, bones: false, mesh: true });
      const meshLayer = overlay.flushForCapture();
      expect(meshLayer).toBeTruthy();

      // 关闭全部覆盖层后再次 flush 应清空画布并返回 null。
      overlay.update({ selected: null, bones: false, mesh: false });
      const clearedLayer = overlay.flushForCapture();
      expect(clearedLayer).toBeNull();
      const clearedData = bctx.getImageData(75, 40, 1, 1);
      const clearedPx = Array.from(clearedData.data);
      expect(clearedPx).toEqual([0, 0, 0, 0]);

      ctrl.abort();
      for (const fn of cleaners) fn();
    });
  });
});
