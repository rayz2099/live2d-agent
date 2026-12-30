import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPsd, writePsdBuffer, type Psd } from "ag-psd";
import { createDecomposeExtension } from "../src/agent/decompose-extension";
import { AgentHost, type AgentDeps } from "../src/agent/host";
import {
  DecomposeInpaintAdapter,
  DecomposeService,
  DecomposeServiceError,
  rgbaBufferToPng,
  type AcceleratorConfig,
  type AcceleratorOutput,
  type DecomposeAcceleratorPort,
  type DecomposePlan,
  type RgbaBuffer,
} from "../src/decompose";
import { RgbaImage } from "../src/inpaint/image";
import type { ImageEditProvider, ImageEditReq, ImageEditRes } from "../src/inpaint/provider";
import type { Logger } from "../src/log";
import { closePsdDocWorker, encodePngRgba } from "../src/psd-doc";
import { SessionService } from "../src/session/service";
import { SessionStore } from "../src/session/store";

function makeSolidBuffer(w: number, h: number, rgba: [number, number, number, number]): RgbaBuffer {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    data[o] = rgba[0];
    data[o + 1] = rgba[1];
    data[o + 2] = rgba[2];
    data[o + 3] = rgba[3];
  }
  return { width: w, height: h, data };
}

function fillRectRgba(
  buf: RgbaBuffer,
  x: number,
  y: number,
  w: number,
  h: number,
  rgba: [number, number, number, number],
): void {
  for (let yy = y; yy < y + h; yy++) {
    for (let xx = x; xx < x + w; xx++) {
      if (xx < 0 || yy < 0 || xx >= buf.width || yy >= buf.height) continue;
      const o = (yy * buf.width + xx) * 4;
      buf.data[o] = rgba[0];
      buf.data[o + 1] = rgba[1];
      buf.data[o + 2] = rgba[2];
      buf.data[o + 3] = rgba[3];
    }
  }
}

function makeMockPsdBuffer(w: number, h: number): Buffer {
  const makeImageData = (rgba: [number, number, number, number], lw: number, lh: number) => {
    const data = new Uint8ClampedArray(lw * lh * 4);
    for (let i = 0; i < lw * lh; i++) {
      data[i * 4] = rgba[0];
      data[i * 4 + 1] = rgba[1];
      data[i * 4 + 2] = rgba[2];
      data[i * 4 + 3] = rgba[3];
    }
    return { width: lw, height: lh, data };
  };
  const psd: Psd = {
    width: w,
    height: h,
    children: [
      {
        name: "身体底图",
        id: 10,
        left: 10,
        top: 10,
        right: 50,
        bottom: 50,
        imageData: makeImageData([60, 170, 90, 255], 40, 40),
      },
      {
        name: "前发饰品",
        id: 20,
        left: 20,
        top: 15,
        right: 40,
        bottom: 35,
        imageData: makeImageData([230, 50, 60, 255], 20, 20),
      },
    ],
  };
  return Buffer.from(writePsdBuffer(psd));
}

/** 可控生图桩：根据 prompt 关键字精确返回去部件底图、遮挡补底图或透明附件变体。 */
class MockImageProvider implements ImageEditProvider {
  readonly id = "mock-img";
  readonly defaultModel = "mock-v1";
  readonly calls: ImageEditReq[] = [];

  async edit(req: ImageEditReq): Promise<ImageEditRes> {
    this.calls.push(req);
    const w = req.target.width;
    const h = req.target.height;

    if (req.prompt.includes("Cleanly remove ONLY the foreground part")) {
      // 返回移除了红色前景块、露出纯绿底图的候选
      const base = makeSolidBuffer(w, h, [50, 180, 90, 255]);
      const img = new RgbaImage(w, h, new Uint8Array(base.data));
      return { provider: this.id, model: this.defaultModel, candidates: [img] };
    }

    if (req.prompt.includes("Reconstruct the occluded underlying area")) {
      // 在目标区域内填入统一紫蓝色修补像素，用于验证遮罩外冻结与原位替换
      const filled = req.target.clone();
      for (let i = 0; i < w * h; i++) {
        if (req.editMask.data[i * 4 + 3]! > 0) {
          const o = i * 4;
          filled.data[o] = 110;
          filled.data[o + 1] = 130;
          filled.data[o + 2] = 220;
          filled.data[o + 3] = 255;
        }
      }
      return { provider: this.id, model: this.defaultModel, candidates: [filled] };
    }

    // 变体/道具生成：在中央绘制黄色不透明灯泡，其余保持透明
    const variant = new RgbaImage(w, h);
    for (let y = 4; y < h - 4; y++) {
      for (let x = 4; x < w - 4; x++) {
        variant.setPixel(x, y, 250, 220, 40, 255);
      }
    }
    return { provider: this.id, model: this.defaultModel, candidates: [variant] };
  }
}

afterAll(async () => {
  await closePsdDocWorker();
});

describe("DecomposeService 完整编排链路", () => {
  test("单层 PNG 懒初始化、规划、ops（split_polygon/flip）、peel/inpaint/variant/apply、RSI、checkout 与导出 PSD", async () => {
    const dir = await mkdtemp(join(tmpdir(), "l2a-dec-svc-"));
    try {
      // 准备 64x64 绿色底板 + 中央 20x20 红色前景徽章
      const artwork = makeSolidBuffer(64, 64, [50, 180, 90, 255]);
      fillRectRgba(artwork, 22, 20, 20, 20, [235, 45, 55, 255]);
      await mkdir(join(dir, "decompose"), { recursive: true });
      await Bun.write(join(dir, "decompose", "original.png"), encodePngRgba(artwork));

      const mockProvider = new MockImageProvider();
      const adapter = new DecomposeInpaintAdapter(mockProvider);
      const svc = new DecomposeService({
        sessionId: "20261119-160000-aa01",
        sessionDir: dir,
        engine: "live2d",
        inpaintAdapter: adapter,
      });

      // 未初始化前能识别为单层原画
      const before = await svc.inspect();
      expect(before.initialized).toBe(false);
      expect(before.isFlatSingleLayer).toBe(true);
      expect(before.accelerators).toEqual([]);

      // 懒初始化并生成基线 RSI
      const inited = await svc.init();
      expect(inited.initialized).toBe(true);
      expect(inited.revId).toBe("rev-0001");
      expect(inited.isFlatSingleLayer).toBe(true);
      expect(inited.canvas).toEqual({ width: 64, height: 64 });
      expect(inited.latestRsi?.passed).toBe(true);
      expect(inited.latestRsi?.metrics.compositeRmse).toBe(0);

      // 持久化参考图以测试 referenceImageId + referenceCrop 透传
      const refPng = rgbaBufferToPng(makeSolidBuffer(40, 40, [200, 150, 100, 255]));
      const refMeta = await svc.images.saveImage(refPng, "sheet.png", "image/png");

      // 设置拆图规划
      const plan: DecomposePlan = {
        version: 1,
        characterDesc: "蜡笔质感绿色角色与红色徽章",
        facing: "left",
        targetFacing: "right",
        parts: [
          {
            id: "badge",
            zhName: "胸前徽章",
            group: "配饰",
            zOrder: 2,
            kind: "peel",
            status: "planned",
            occlusionBehind: ["body"],
            referenceImageId: refMeta.id,
            referenceCrop: { x: 0, y: 0, width: 20, height: 20 },
          },
        ],
      };
      const planned = await svc.setPlan(plan);
      expect(planned.plan?.parts.length).toBe(1);
      expect(planned.plan?.targetFacing).toBe("right");

      const baseLyid = inited.layers[0]!.lyid;

      // 1. Peel 剥离红色徽章（不修改 PSD，直到 applyBatch）
      const peelRes = await svc.peelPart({
        targetLyid: baseLyid,
        partName: "胸前徽章",
        groupName: "配饰",
        prompt: "red chest badge",
        regionRect: { x: 18, y: 16, width: 28, height: 28 },
        referenceImageId: refMeta.id,
        referenceCrop: { x: 4, y: 4, width: 16, height: 16 },
        candidateCount: 1,
      });
      expect(peelRes.batch.kind).toBe("peel");
      expect(peelRes.batch.candidates.length).toBe(1);
      expect(peelRes.batch.candidates[0]!.partUrl).toContain("cand-0-part.png");
      expect(peelRes.batch.candidates[0]!.baseUrl).toContain("cand-0-base.png");
      expect(peelRes.state.revId).toBe("rev-0001"); // 未提前修改 PSD
      expect(mockProvider.calls[0]!.references.length).toBe(1);

      // 采纳剥离候选 -> rev-0002（替换 base + 在新分组「配饰」中叠加前景）
      const appliedPeel = await svc.applyBatch({
        batchId: peelRes.batch.batchId,
        candidateIndex: 0,
      });
      expect(appliedPeel.revId).toBe("rev-0002");
      expect(appliedPeel.state.isFlatSingleLayer).toBe(false);
      const accGroup = appliedPeel.state.layers.find((l) => l.kind === "group" && l.name === "配饰");
      expect(accGroup).toBeDefined();
      const peeledLyid = accGroup!.children![0]!.lyid;

      // 2. 原位补底 inpaintLayer -> applyBatch 保留原 lyid
      const inpRes = await svc.inpaintLayer({
        targetLyid: baseLyid,
        occluderLyids: [peeledLyid],
        prompt: "fill smooth green torso behind badge",
        candidateCount: 1,
      });
      expect(inpRes.batch.kind).toBe("inpaint");
      const appliedInp = await svc.applyBatch({
        batchId: inpRes.batch.batchId,
        candidateIndex: 0,
      });
      expect(appliedInp.revId).toBe("rev-0003");
      const stillBase = appliedInp.state.layers.find((l) => l.lyid === baseLyid);
      expect(stillBase?.kind).toBe("layer");

      // 3. 变体/道具层 generateVariant -> applyBatch 默认 hidden: true
      const varRes = await svc.generateVariant({
        name: "悬浮灯泡",
        variantRole: "prop",
        roiRect: { x: 4, y: 4, width: 20, height: 20 },
        prompt: "glowing cartoon lightbulb prop",
        candidateCount: 1,
      });
      expect(varRes.batch.kind).toBe("variant");
      const appliedVar = await svc.applyBatch({
        batchId: varRes.batch.batchId,
        candidateIndex: 0,
        tags: ["thinking"],
      });
      expect(appliedVar.revId).toBe("rev-0004");
      const propLayer = appliedVar.state.layers.find((l) => l.name === "悬浮灯泡");
      expect(propLayer?.hidden).toBe(true);
      expect(propLayer?.variantRole).toBe("prop");
      expect(propLayer?.tags).toEqual(["thinking"]);

      // 4. 验证 RSI（隐藏 prop 不影响基础合图还原误差）
      const rsiOut = await svc.verifyRsi();
      expect(rsiOut.rsi.revId).toBe("rev-0004");
      expect(rsiOut.rsi.metrics.compositeRmse).toBeLessThan(6);
      for (const art of ["composite.png", "diff.png", "checker.png", "contact.png"]) {
        const artPath = svc.resolveRsiArtifactPath("rev-0004", art);
        expect(await Bun.file(artPath).exists()).toBe(true);
      }

      // 5. split_polygon 与 flip_canvas_horizontal 算子
      const splitOut = await svc.applyPsdOps(
        [
          {
            op: "split_polygon",
            lyid: baseLyid,
            polygon: [
              [0, 0],
              [32, 0],
              [32, 64],
              [0, 64],
            ],
            partName: "左半身体",
            remainderName: "右半身体",
          },
        ],
        "多边形切分左右身体",
      );
      expect(splitOut.revId).toBe("rev-0005");

      const flipOut = await svc.applyPsdOps([{ op: "flip_canvas_horizontal" }], "水平镜像朝向");
      expect(flipOut.revId).toBe("rev-0006");

      // diff 与无损 checkout
      const diff = await svc.diff("rev-0001", "rev-0006");
      expect(diff.addedLyids.length).toBeGreaterThan(0);

      // 导出标准 PSD 并校验可读性
      const exported = await svc.exportPsd();
      const psdBytes = await Bun.file(exported.outPath).bytes();
      const parsedPsd = readPsd(psdBytes);
      expect(parsedPsd.width).toBe(64);
      expect(parsedPsd.height).toBe(64);
      expect((parsedPsd.children ?? []).length).toBeGreaterThanOrEqual(3);

      // checkout 回 rev-0001 不丢失 rev-0006
      const checked = await svc.checkout("rev-0001");
      expect(checked.revId).toBe("rev-0001");
      expect(checked.state.isFlatSingleLayer).toBe(true);
      expect(checked.state.revisions.length).toBe(6);

      // 单层 PNG 读取（紧致裁剪 & 全画布）
      const tightPng = await svc.readLayerPng(baseLyid, false);
      const fullPng = await svc.readLayerPng(baseLyid, true);
      expect(tightPng.byteLength).toBeGreaterThan(20);
      expect(fullPng.byteLength).toBeGreaterThan(20);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("未配置加速器时严格零回退报错；已配置加速器支持 layers 与 psd 两种导入", async () => {
    const dir = await mkdtemp(join(tmpdir(), "l2a-dec-acc-"));
    try {
      // 使用 Spine 源 PSD 初始化
      await mkdir(join(dir, "spine"), { recursive: true });
      const psdBuf = makeMockPsdBuffer(64, 64);
      await Bun.write(join(dir, "spine", "source.psd"), psdBuf);

      let nextOut: AcceleratorOutput = {
        kind: "layers",
        canvas: { width: 64, height: 64 },
        layers: [
          {
            name: "加速_头部",
            group: "头部组",
            left: 8,
            top: 8,
            png: rgbaBufferToPng(makeSolidBuffer(24, 24, [240, 200, 180, 255])),
            tags: ["accel"],
          },
          {
            name: "加速_躯干",
            left: 12,
            top: 30,
            png: rgbaBufferToPng(makeSolidBuffer(30, 28, [80, 120, 200, 255])),
          },
        ],
      };

      const mockPort: DecomposeAcceleratorPort = {
        name: "ming_gpu",
        async decompose() {
          return nextOut;
        },
      };

      const accCfg: AcceleratorConfig = {
        name: "ming_gpu",
        transport: "mcp-http",
        url: "http://127.0.0.1:19999/mcp",
      };

      const svc = new DecomposeService({
        sessionId: "20261119-160100-bb02",
        sessionDir: dir,
        engine: "spine",
        accelerators: { ming_gpu: accCfg },
        acceleratorFactory: () => mockPort,
      });

      // 未初始化前探测多图层 PSD -> isFlatSingleLayer=false
      const pre = await svc.inspect();
      expect(pre.initialized).toBe(false);
      expect(pre.isFlatSingleLayer).toBe(false);
      expect(pre.accelerators).toEqual(["ming_gpu"]);

      // 未配置名称必须显式报错，绝不回退到 ming_gpu
      await expect(svc.runAccelerator({ acceleratorName: "nonexistent" })).rejects.toThrow(DecomposeServiceError);

      // 1) layers 输出模式
      const r1 = await svc.runAccelerator({ acceleratorName: "ming_gpu", prompt: "split parts" });
      expect(r1.revId).toBe("rev-0002");
      expect(r1.state.layers.some((n) => n.kind === "group" && n.name === "头部组")).toBe(true);
      expect(r1.state.layers.some((n) => n.kind === "layer" && n.name === "加速_躯干")).toBe(true);

      // 2) psd 输出模式
      nextOut = { kind: "psd", psdBuffer: psdBuf };
      const r2 = await svc.runAccelerator({ acceleratorName: "ming_gpu" });
      expect(r2.revId).toBe("rev-0003");
      const leafNames = r2.state.layers.map((l) => l.name);
      expect(leafNames).toContain("身体底图");
      expect(leafNames).toContain("前发饰品");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("createDecomposeExtension 注册全部 18 个工具，decompose_verify_rsi 内联返回 diff/contact PNG", async () => {
    const dir = await mkdtemp(join(tmpdir(), "l2a-dec-ext-"));
    try {
      await mkdir(join(dir, "decompose"), { recursive: true });
      await Bun.write(join(dir, "decompose", "original.png"), encodePngRgba(makeSolidBuffer(48, 48, [90, 140, 210, 255])));

      const svc = new DecomposeService({
        sessionId: "20261119-160200-cc03",
        sessionDir: dir,
        engine: "live2d",
        inpaintAdapter: new DecomposeInpaintAdapter(new MockImageProvider()),
      });

      const publishedPaths: string[] = [];
      const ext = createDecomposeExtension({
        sessionId: svc.sessionId,
        service: svc,
        onPublishToEngine: async (_sid, p) => {
          publishedPaths.push(p);
          return p;
        },
      });

      type RegisteredTool = {
        name: string;
        execute: (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ type: string; data?: string; text?: string }> }>;
      };
      const tools = new Map<string, RegisteredTool>();
      ext({
        registerTool(t: RegisteredTool) {
          tools.set(t.name, t);
        },
      } as never);

      const expectedNames = [
        "psd_inspect",
        "psd_edit_doc",
        "psd_checkout",
        "psd_diff",
        "decompose_plan",
        "decompose_peel_part",
        "decompose_inpaint_layer",
        "decompose_generate_variant",
        "decompose_accelerators_health",
        "decompose_apply_candidate",
        "decompose_verify_rsi",
        "decompose_pose_stress_rsi",
        "decompose_publish",
        "session_images_list",
        "decompose_auto_pipeline",
        "decompose_audit_l2d",
        "decompose_inspect_layer",
        "decompose_smart_inpaint",
        "decompose_run_script",
      ];
      for (const name of expectedNames) {
        expect(tools.has(name)).toBe(true);
      }
      const removedNames = [
        "decompose_accelerate",
        "decompose_preflight",
        "decompose_chroma_key",
        "decompose_seam_polish",
        "decompose_heal_pinholes",
        "decompose_clone_patch",
        "decompose_reassign_mask",
        "decompose_regenerate_layer",
        "decompose_local_bleed",
        "decompose_batch_split",
        "decompose_inspect_artifacts",
        "decompose_erase_region",
        "decompose_restore_source",
        "decompose_defringe_edge",
      ];
      for (const name of removedNames) {
        expect(tools.has(name)).toBe(false);
      }

      // 调用 decompose_verify_rsi（自动懒初始化 + 返回 text + diff.png + contact.png 两个内联图像块）
      const rsiRes = await tools.get("decompose_verify_rsi")!.execute("call-1", {});
      expect(rsiRes.content.length).toBe(3);
      expect(rsiRes.content[0]!.type).toBe("text");
      expect(rsiRes.content[1]!.type).toBe("image");
      expect(rsiRes.content[2]!.type).toBe("image");
      expect((rsiRes.content[1]!.data ?? "").length).toBeGreaterThan(50);

      // 调用 decompose_publish
      const pubRes = await tools.get("decompose_publish")!.execute("call-2", {});
      expect(publishedPaths.length).toBe(1);
      expect(pubRes.content[0]!.text).toContain("已将修订 rev-0001 物化为分层 PSD");

      // 调用 session_images_list 与 decompose_accelerators_health
      const imgRes = await tools.get("session_images_list")!.execute("call-3", {});
      expect(imgRes.content[0]!.text).toContain("暂无已保存的参考图");

      const healthRes = await tools.get("decompose_accelerators_health")!.execute("call-4", {});
      expect(healthRes.content[0]!.text).toContain("未配置任何外部拆图加速器");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("SessionService 在 Spine 会话无条件挂载 decompose 扩展，并支持 Live2D/Spine PSD 原子发布", async () => {
    const dir = await mkdtemp(join(tmpdir(), "l2a-ses-dec-"));
    try {
      const store = new SessionStore(join(dir, "sessions"));
      const log = {
        debug() {},
        info() {},
        warn() {},
        error() {},
        child() {
          return this;
        },
      } as unknown as Logger;
      const deps = {
        cfg: {
          image: { api: "openai-images", model: "test", baseUrl: "http://127.0.0.1", apiKey: "k", headers: {} },
          dataDir: dir,
        },
        log,
      } as unknown as AgentDeps;
      const svc = new SessionService(store, deps, log, dir);

      // 1) 创建 spine-editor 会话，验证 activateHost 无条件挂载 decompose 扩展
      const spMeta = await store.create(
        "sp-dec",
        new Blob([JSON.stringify({ empty: true })]),
        "sp-dec.spine-editor",
        "spine-editor",
        undefined,
        { engine: "spine-editor" },
      );

      const fakeHost = { dispose() {} } as AgentHost;
      const openSpy = spyOn(AgentHost, "openEngine").mockResolvedValue(fakeHost);
      try {
        await svc.activateHost(spMeta.id);
        expect(openSpy).toHaveBeenCalledTimes(1);
        const exts = openSpy.mock.calls[0]![3];
        // 注册并检查包含 psd_inspect 与 decompose_publish
        const regNames: string[] = [];
        for (const factory of exts) {
          factory({
            registerTool(t: { name: string }) {
              regNames.push(t.name);
            },
            on() {},
          } as never);
        }
        expect(regNames).toContain("psd_inspect");
        expect(regNames).toContain("decompose_publish");
        expect(regNames).toContain("session_images_list");
      } finally {
        openSpy.mockRestore();
      }

      // 2) 验证 Spine 与 Live2D 的 publishDecomposedPsd 落盘路径与字节更新
      const psdBuf = makeMockPsdBuffer(64, 64);
      const tmpMat = join(dir, "materialized.psd");
      await Bun.write(tmpMat, psdBuf);

      const spDst = await svc.publishDecomposedPsd(spMeta.id, tmpMat);
      expect(spDst).toBe(join(store.paths(spMeta.id).root, "spine-editor", "source.psd"));
      expect((await Bun.file(spDst).bytes()).byteLength).toBe(psdBuf.byteLength);

      const l2dMeta = await store.create("l2d-dec", new Blob([new Uint8Array(psdBuf)]), "orig.psd", "psd");
      const l2dDst = await svc.publishDecomposedPsd(l2dMeta.id, tmpMat);
      expect(l2dDst).toBe(join(store.paths(l2dMeta.id).root, "live2d-editor", "source.psd"));
      expect((await store.get(l2dMeta.id)).psdBytes).toBe(psdBuf.byteLength);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("flip_canvas_horizontal 后 verifyRsi 对齐镜像底图零失真，且后续编辑保持镜像奇偶位", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dec-flip-rsi-"));
    try {
      const origDir = join(dir, "decompose");
      await mkdir(origDir, { recursive: true });
      // 构造左右强烈不对称画布：左半红、右半蓝，若 RSI 未同步镜像基准底图会产生极高 RMSE。
      const asym = makeSolidBuffer(64, 48, [0, 0, 0, 0]);
      fillRectRgba(asym, 4, 8, 20, 32, [220, 50, 40, 255]);
      fillRectRgba(asym, 42, 12, 16, 24, [40, 120, 230, 255]);
      await Bun.write(join(origDir, "original.png"), encodePngRgba(asym));

      const svc = new DecomposeService({
        sessionId: "s-flip-rsi",
        sessionDir: dir,
        engine: "spine",
      });
      const initView = await svc.init();
      expect(initView.latestRsi?.passed).toBe(true);
      expect(initView.latestRsi?.metrics.compositeRmse).toBe(0);
      const baseLyid = initView.layers[0]!.lyid;

      // 1) 水平镜像至目标朝向后，verifyRsi 必须零失真通过
      await svc.applyPsdOps([{ op: "flip_canvas_horizontal" }], "水平镜像对齐参考朝向");
      const flippedRsi = await svc.verifyRsi();
      expect(flippedRsi.rsi.passed).toBe(true);
      expect(flippedRsi.rsi.metrics.compositeRmse).toBe(0);
      expect(flippedRsi.rsi.metrics.maxChannelDiff).toBe(0);

      // 2) 镜像后继续编辑（触发 cloneManifest），镜像标记不得丢失
      await svc.applyPsdOps([{ op: "rename_node", lyid: baseLyid, name: "开心小熊_右朝向" }], "重命名图层");
      const afterEditRsi = await svc.verifyRsi();
      expect(afterEditRsi.rsi.passed).toBe(true);
      expect(afterEditRsi.rsi.metrics.compositeRmse).toBe(0);
      expect(afterEditRsi.rsi.metrics.maxChannelDiff).toBe(0);

      // 3) 再次镜像回到原朝向，奇偶位翻转恢复原状后仍零失真通过
      await svc.applyPsdOps([{ op: "flip_canvas_horizontal" }], "再次水平镜像恢复");
      const restoredRsi = await svc.verifyRsi();
      expect(restoredRsi.rsi.passed).toBe(true);
      expect(restoredRsi.rsi.metrics.compositeRmse).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("加速器跨分辨率 PSD（968x1280 -> 752x994）精确配准、去重命名、显式剥底纸、RSI 通过且拒绝宽高比失真", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dec-acc-reg-"));
    try {
      const docW = 752;
      const docH = 994;
      const accW = 968;
      const accH = 1280;
      const sx = accW / docW;
      const sy = accH / docH;

      // 构造 752x994 规范原画：躯干（绿）+ 围巾（红）+ 两束前发（蓝），背景透明
      const orig = makeSolidBuffer(docW, docH, [0, 0, 0, 0]);
      fillRectRgba(orig, 120, 200, 500, 660, [65, 175, 95, 255]);
      fillRectRgba(orig, 210, 420, 320, 140, [225, 55, 65, 255]);
      fillRectRgba(orig, 180, 110, 120, 140, [45, 95, 215, 255]);
      fillRectRgba(orig, 440, 110, 120, 140, [45, 95, 215, 255]);

      await mkdir(join(dir, "decompose"), { recursive: true });
      await Bun.write(join(dir, "decompose", "original.png"), encodePngRgba(orig));

      const makeLayerRect = (
        name: string,
        x: number,
        y: number,
        w: number,
        h: number,
        rgba: [number, number, number, number],
      ) => {
        const left = Math.round(x * sx);
        const top = Math.round(y * sy);
        const right = Math.round((x + w) * sx);
        const bottom = Math.round((y + h) * sy);
        const lw = right - left;
        const lh = bottom - top;
        const buf = makeSolidBuffer(lw, lh, rgba);
        return { name, left, top, right, bottom, imageData: { width: lw, height: lh, data: buf.data } };
      };

      const paperBuf = makeSolidBuffer(accW, accH, [255, 255, 255, 255]);
      const accPsd968: Psd = {
        width: accW,
        height: accH,
        children: [
          {
            name: "Background",
            left: 0,
            top: 0,
            right: accW,
            bottom: accH,
            imageData: { width: accW, height: accH, data: paperBuf.data },
          },
          makeLayerRect("身体", 120, 200, 500, 660, [65, 175, 95, 255]),
          makeLayerRect("围巾", 210, 420, 320, 140, [225, 55, 65, 255]),
          // 刻意使用重复语义名验证全局唯一去重
          makeLayerRect("前发", 180, 110, 120, 140, [45, 95, 215, 255]),
          makeLayerRect("前发", 440, 110, 120, 140, [45, 95, 215, 255]),
        ],
      };
      const psd968Bytes = Buffer.from(writePsdBuffer(accPsd968));

      // 构造严重失真画幅 968x640（宽高比相对 752x994 偏差 ~50%）
      const badBody = makeSolidBuffer(200, 200, [65, 175, 95, 255]);
      const distortedPsdBytes = Buffer.from(
        writePsdBuffer({
          width: 968,
          height: 640,
          children: [{ name: "身体", left: 50, top: 50, right: 250, bottom: 250, imageData: { width: 200, height: 200, data: badBody.data } }],
        }),
      );

      let nextOut: AcceleratorOutput = { kind: "psd", psdBuffer: psd968Bytes };
      let capturedOptions: Record<string, unknown> | undefined;
      const mockPort: DecomposeAcceleratorPort = {
        name: "ming_gpu",
        async decompose(req) {
          capturedOptions = req.options;
          return nextOut;
        },
      };

      const svc = new DecomposeService({
        sessionId: "s-acc-reg",
        sessionDir: dir,
        engine: "live2d",
        accelerators: {
          ming_gpu: { name: "ming_gpu", transport: "mcp-http", url: "http://127.0.0.1:18420/mcp" },
        },
        acceleratorFactory: () => mockPort,
      });

      // 1) 未显式开启 stripOpaqueBackground 时，不透明 Background 层不得被猜测删除
      const rKeepBg = await svc.runAccelerator({ acceleratorName: "ming_gpu" });
      expect(rKeepBg.state.layers.map((l) => l.name)).toContain("Background");

      // 2) 显式传入 stripOpaqueBackground: true 及推理 options 时，仅剥除满画布不透明底纸并配准到 752x994
      const gpuOpts = {
        resolution: 1280,
        resolution_depth: 768,
        inference_steps: 30,
        tblr_split: true,
        seed: 7,
        stripOpaqueBackground: true,
      };
      const rScaled = await svc.runAccelerator({ acceleratorName: "ming_gpu", options: gpuOpts });
      expect(capturedOptions).toEqual(gpuOpts);
      expect(rScaled.state.canvas).toEqual({ width: docW, height: docH });

      const names = rScaled.state.layers.map((l) => l.name);
      expect(names).not.toContain("Background");
      expect(names).toEqual(["身体", "围巾", "前发", "前发_2"]);
      const lyids = new Set(rScaled.state.layers.map((l) => l.lyid));
      expect(lyids.size).toBe(4);

      for (const layer of rScaled.state.layers) {
        expect(layer.left!).toBeGreaterThanOrEqual(0);
        expect(layer.top!).toBeGreaterThanOrEqual(0);
        expect(layer.left! + layer.width!).toBeLessThanOrEqual(docW);
        expect(layer.top! + layer.height!).toBeLessThanOrEqual(docH);
      }

      const revItem = rScaled.state.revisions.find((r) => r.revId === rScaled.revId);
      expect(revItem?.summary).toContain("ming_gpu");
      expect(revItem?.summary).toContain("4 layers");
      expect(revItem?.summary).toMatch(/\d+ms/);
      expect(revItem?.summary).toContain("968x1280->752x994");

      // 配准后的分层合图与 rev-0001 (752x994) 做 RSI 检验必须通过
      const rsi = await svc.verifyRsi();
      expect(rsi.rsi.passed).toBe(true);
      expect(rsi.rsi.metrics.compositeRmse).toBeLessThan(6);

      // 3) 严重宽高比失真（968x640 vs 752x994）必须显式报错，绝不静默拉伸，且不破坏 HEAD
      nextOut = { kind: "psd", psdBuffer: distortedPsdBytes };
      await expect(svc.runAccelerator({ acceleratorName: "ming_gpu" })).rejects.toThrow("比例严重失真");
      const afterErr = await svc.inspect();
      expect(afterErr.revId).toBe(rScaled.revId);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("绿幕 PNG 质量编排全链路：init -> preflight -> chroma-key 切换清洁基准 -> verifyRsi(RMSE=0) -> grain inpaint -> seam-polish -> stress-rsi 与 Agent 工具", async () => {
    const dir = await mkdtemp(join(tmpdir(), "l2a-dec-quality-wire-"));
    try {
      // 构造 96x96 #00FF00 绿幕图 + 带蜡笔纹理与顶部暗切边的居中角色（四周留白 16px >= 16%）
      const gs = makeSolidBuffer(96, 96, [0, 255, 0, 255]);
      for (let y = 16; y < 80; y++) {
        for (let x = 20; x < 76; x++) {
          const grain = ((x * 31 + y * 17) % 19) - 9;
          const isTopCut = y < 18;
          const o = (y * 96 + x) * 4;
          gs.data[o] = isTopCut ? 35 : Math.min(255, Math.max(0, 225 + grain));
          gs.data[o + 1] = isTopCut ? 25 : Math.min(255, Math.max(0, 175 + grain));
          gs.data[o + 2] = isTopCut ? 20 : Math.min(255, Math.max(0, 130 + grain));
          gs.data[o + 3] = 255;
        }
      }
      await mkdir(join(dir, "decompose"), { recursive: true });
      await Bun.write(join(dir, "decompose", "original.png"), encodePngRgba(gs));

      const svc = new DecomposeService({
        sessionId: "20261120-093000-qw01",
        sessionDir: dir,
        engine: "spine",
        inpaintAdapter: new DecomposeInpaintAdapter(new MockImageProvider()),
      });

      const inited = await svc.init();
      expect(inited.revId).toBe("rev-0001");
      expect(inited.latestPreflight).toBeNull();
      expect(inited.latestPoseStress).toBeNull();
      const baseLyid = inited.layers[0]!.lyid;

      // 1) 原画预检：识别 chroma_green 并持久化至 state.json
      const pre = await svc.runPreflight();
      expect(pre.preflight.backdrop.kind).toBe("chroma_green");
      expect(pre.state.latestPreflight?.backdrop.kind).toBe("chroma_green");

      // 2) 色度键抠图：清洗绿幕、更新 baselineRevId、清理过期 latestRsi 且保持原画幅 96x96
      const keyed = await svc.extractChromaKey({ padPx: 0 });
      expect(keyed.revId).toBe("rev-0002");
      expect(keyed.result.targetLyid).toBe(baseLyid);
      expect(keyed.result.keyedPixels).toBeGreaterThan(3000);
      expect(keyed.result.baselineUpdated).toBe(true);
      expect(keyed.state.canvas).toEqual({ width: 96, height: 96 });
      expect(keyed.state.latestRsi).toBeNull();
      expect(keyed.state.latestPreflight).toBeNull();
      const persisted = JSON.parse(await Bun.file(svc.statePath).text()) as { baselineRevId?: string };
      expect(persisted.baselineRevId).toBe("rev-0002");

      // 3) verifyRsi 以清洁后的 rev-0002 为基准，RMSE 必须严格为 0；镜像翻转后仍零失真
      const cleanRsi = await svc.verifyRsi();
      expect(cleanRsi.rsi.passed).toBe(true);
      expect(cleanRsi.rsi.metrics.compositeRmse).toBe(0);
      expect(cleanRsi.rsi.metrics.maxChannelDiff).toBe(0);

      await svc.applyPsdOps([{ op: "flip_canvas_horizontal" }], "水平镜像验证清洁基准奇偶位");
      const flipRsi = await svc.verifyRsi();
      expect(flipRsi.rsi.passed).toBe(true);
      expect(flipRsi.rsi.metrics.compositeRmse).toBe(0);
      await svc.applyPsdOps([{ op: "flip_canvas_horizontal" }], "恢复原朝向");

      // 4) inpaintLayer 支持 matchGrain=true 自动手绘颗粒对齐
      const inpGrain = await svc.inpaintLayer({
        targetLyid: baseLyid,
        roiRect: { x: 34, y: 34, width: 20, height: 20 },
        prompt: "reconstruct furry chest",
        candidateCount: 1,
        matchGrain: true,
      });
      expect(inpGrain.batch.candidates.length).toBe(1);

      // 5) seam-polish 支持边缘羽化+去暗边+颗粒对齐并保留原 lyid，无参数时严格报错
      await expect(svc.polishLayerSeam({ targetLyid: baseLyid })).rejects.toThrow(DecomposeServiceError);
      const polished = await svc.polishLayerSeam({
        targetLyid: baseLyid,
        edge: "top",
        featherPx: 6,
        stripDarkOutlinePx: 2,
        matchGrain: true,
        toneStrength: 0.5,
        grainStrength: 1.0,
      });
      expect(polished.state.layers.some((l) => l.lyid === baseLyid)).toBe(true);

      // 6) 4 面板姿态压测落盘 pose-stress.png 并通过 resolveRsiArtifactPath 可访问
      const stress = await svc.runPoseStressRsi({ maxSeamSlitPixels: 12 });
      expect(stress.stressRsi.revId).toBe(polished.revId);
      const expectUrl = `/api/sessions/${svc.sessionId}/decompose/rsi/${polished.revId}/pose-stress.png`;
      expect(stress.stressRsi.artifactUrl).toBe(expectUrl);
      expect(stress.state.latestPoseStress?.artifactUrl).toBe(expectUrl);
      const stressFile = svc.resolveRsiArtifactPath(polished.revId, "pose-stress.png");
      expect(await Bun.file(stressFile).exists()).toBe(true);

      // 7) Agent 工具扩展：执行 decompose_preflight 与 decompose_pose_stress_rsi（附带内联 PNG）
      type RegTool = {
        name: string;
        execute: (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ type: string; data?: string; text?: string }> }>;
      };
      const tools = new Map<string, RegTool>();
      const ext = createDecomposeExtension({
        sessionId: svc.sessionId,
        service: svc,
        onPublishToEngine: async (_sid, p) => p,
      });
      ext({ registerTool(t: RegTool) { tools.set(t.name, t); } } as never);

      const preRes = await svc.runPreflight();
      expect(preRes.preflight.backdrop.kind).toBe("transparent");

      const ckRes = await svc.extractChromaKey({ padPx: 0 });
      expect(ckRes.revId).toBeTruthy();

      const seamRes = await svc.polishLayerSeam({
        targetLyid: baseLyid,
        edge: "bottom",
        featherPx: 4,
      });
      expect(seamRes.revId).toBeTruthy();

      const stressToolRes = await tools.get("decompose_pose_stress_rsi")!.execute("q3", {});
      expect(stressToolRes.content.length).toBe(2);
      expect(stressToolRes.content[0]!.type).toBe("text");
      expect(stressToolRes.content[1]!.type).toBe("image");
      expect((stressToolRes.content[1]!.data ?? "").length).toBeGreaterThan(50);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("decompose_publish 阻止在存在多层拆图历史时误发布回退单层 rev-0001", async () => {
    const dir = await mkdtemp(join(tmpdir(), "l2a-pub-guard-"));
    try {
      const pngBytes = rgbaBufferToPng(makeSolidBuffer(64, 64, [90, 140, 220, 255]));
      const svc = new DecomposeService({ sessionId: "s-pub-guard", sessionDir: dir, engine: "live2d" });
      await svc.initFromUpload(new Uint8Array(pngBytes), "single.png");
      const initRev = (await svc.inspect()).revId!;
      await svc.psdDoc.applyOps(
        [{ op: "add_layer", name: "WingL", left: 4, top: 4, pixels: makeSolidBuffer(16, 24, [120, 180, 240, 255]) }],
        "split wing",
      );
      await svc.checkout(initRev);

      type RegTool = {
        name: string;
        execute: (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ type: string; text?: string }> }>;
      };
      const tools = new Map<string, RegTool>();
      const published: string[] = [];
      const ext = createDecomposeExtension({
        sessionId: svc.sessionId,
        service: svc,
        onPublishToEngine: async (_sid, p) => {
          published.push(p);
          return p;
        },
      });
      ext({ registerTool(t: RegTool) { tools.set(t.name, t); } } as never);

      await expect(tools.get("decompose_publish")!.execute("p1", {})).rejects.toThrow("拒绝发布单层修订");
      expect(published.length).toBe(0);

      const allowed = await tools.get("decompose_publish")!.execute("p2", { allow_single_layer: true });
      expect(allowed.content[0]!.text).toContain("已将修订");
      expect(published.length).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
