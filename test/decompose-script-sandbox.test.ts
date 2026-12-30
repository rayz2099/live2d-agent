/**
 * `@anthropic-ai/sandbox-runtime` 双语言（TS / Python）拆图脚本沙箱测试：
 * 验证只读探索、CoW 原子提交、Python CV 栈、密钥读取屏蔽、网络阻断与零静默回退。
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rgbaBufferToPng } from "../src/decompose/rgba-utils";
import { checkDecomposeSandboxHealth } from "../src/decompose/script-sandbox";
import { DecomposeService, DecomposeServiceError } from "../src/decompose/service";
import type { RgbaBuffer } from "../src/decompose/types";

function solidRgba(w: number, h: number, rgba: [number, number, number, number]): RgbaBuffer {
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

const tempDirs: string[] = [];
async function makeSvc(): Promise<{ dir: string; svc: DecomposeService }> {
  const dir = await mkdtemp(join(tmpdir(), "l2d-sandbox-"));
  tempDirs.push(dir);
  const svc = new DecomposeService({ sessionId: "s-sbx", sessionDir: dir, engine: "live2d" });
  const png = rgbaBufferToPng(solidRgba(64, 64, [240, 210, 200, 255]));
  await svc.initFromUpload(new Uint8Array(png), "orig.png");
  return { dir, svc };
}

afterEach(async () => {
  while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

describe("decompose_run_script OS sandbox", () => {
  test("checkDecomposeSandboxHealth 报告本地依赖与 Python CV 就绪状态", () => {
    const h = checkDecomposeSandboxHealth();
    expect(h.ready).toBe(true);
    expect(h.pythonReady).toBe(true);
  });

  test("严格零回退：缺 socatPath / pythonPath 时直接抛出 503 且绝不降级裸跑", async () => {
    const { svc } = await makeSvc();
    await expect(
      svc.runScript({ lang: "ts", code: "console.log('hi');" }, undefined, {
        socatPath: "/nonexistent/socat-missing",
      }),
    ).rejects.toBeInstanceOf(DecomposeServiceError);
    await expect(
      svc.runScript({ lang: "py", code: "print('hi')" }, undefined, {
        pythonPath: "/nonexistent/python-missing",
      }),
    ).rejects.toThrow("just sandbox-py-install");
  });

  test("TS 只读脚本返回 preview 且零落盘新修订", async () => {
    const { svc } = await makeSvc();
    const before = (await svc.inspect()).revId;
    const res = await svc.runScript({
      lang: "ts",
      code: `
        const orig = await ctx.loadOriginal();
        await ctx.preview(orig, "orig-check");
        console.log("size=" + orig.width + "x" + orig.height);
      `,
    });
    expect(res.committed).toBe(false);
    expect(res.revId).toBeNull();
    expect(res.stdout).toContain("size=64x64");
    expect(res.previews.length).toBe(1);
    expect((await svc.inspect()).revId).toBe(before);
  });

  test("TS 修改脚本通过 ctx.ops.diffMatteFromUnderlay + commit 原子追加 rev-0002", async () => {
    const { svc } = await makeSvc();
    const res = await svc.runScript({
      lang: "ts",
      code: `
        const orig = await ctx.loadOriginal();
        const under = { width: 64, height: 64, data: new Uint8ClampedArray(orig.data) };
        const prop = { width: 64, height: 64, data: new Uint8ClampedArray(64 * 64 * 4) };
        const dm = ctx.ops.diffMatteFromUnderlay({ orig, underlay: under, proposal: prop });
        const patch = { width: 16, height: 16, data: new Uint8ClampedArray(16 * 16 * 4) };
        for (let i = 0; i < 16 * 16; i++) {
          patch.data[i * 4] = 200; patch.data[i * 4 + 1] = 80; patch.data[i * 4 + 2] = 90; patch.data[i * 4 + 3] = 255;
        }
        await ctx.addLayer("mouth_fixed", patch, { left: 24, top: 32 });
        await ctx.preview(patch, "mouth-patch");
        ctx.commit("TS 沙箱新增嘴部测试层");
        console.log("dm=" + dm.mattePixels);
      `,
    });
    expect(res.committed).toBe(true);
    expect(res.revId).toBe("rev-0002");
    expect(res.actionsCount).toBe(1);
    expect(res.previews.length).toBe(1);
    const st = await svc.inspect();
    expect(st.revId).toBe("rev-0002");
    expect(st.layers.some((l) => l.name === "mouth_fixed")).toBe(true);
  });

  test("Python CV 脚本导入 numpy/cv2/PIL 并原子提交新修订与预览", async () => {
    const { svc } = await makeSvc();
    const res = await svc.runScript({
      lang: "py",
      code: [
        "orig = ctx.load_original()",
        "assert orig.shape == (64, 64, 4)",
        "patch = np.zeros((20, 20, 4), dtype=np.uint8)",
        "cv2.circle(patch, (10, 10), 8, (120, 180, 240, 255), -1)",
        'ctx.add_layer("py_circle", patch, left=10, top=12)',
        'ctx.preview(patch, "py-circle")',
        'ctx.commit("Python CV 新增圆点层")',
        'print("PY_OK", cv2.__version__, np.__version__)',
      ].join("\n"),
    });
    expect(res.committed).toBe(true);
    expect(res.revId).toBe("rev-0002");
    expect(res.stdout).toContain("PY_OK");
    expect(res.previews.length).toBe(1);
    expect((await svc.inspect()).layers.some((l) => l.name === "py_circle")).toBe(true);
  });

  test("安全隔离：沙箱内禁止读取 data/ 凭证、聊天记录、同级会话与访问外网，且剥离 API Key", async () => {
    const baseData = await mkdtemp(join(tmpdir(), "l2d-data-root-"));
    tempDirs.push(baseData);
    const sessDir = join(baseData, "sessions", "sess-a");
    const otherSessDir = join(baseData, "sessions", "sess-b");
    await Bun.write(join(baseData, "auth-sessions.json"), "AUTH_SECRET_TOK");
    await Bun.write(join(baseData, "users", "ray", "settings.yaml"), "apiKey: sk-secret-user");
    await Bun.write(join(otherSessDir, "session.yaml"), "other: SECRET_OTHER");
    const svc = new DecomposeService({ sessionId: "sess-a", sessionDir: sessDir, dataDir: baseData, engine: "live2d" });
    await svc.initFromUpload(new Uint8Array(rgbaBufferToPng(solidRgba(64, 64, [240, 210, 200, 255]))), "orig.png");
    const secretFile = join(sessDir, "pi", "secret-chat.jsonl");
    await Bun.write(secretFile, "SUPER_SECRET_SENTINEL");
    await writeFile(join(sessDir, "session.yaml"), "secret_token: TOP_SECRET\n");

    const prevKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "sk-should-not-leak";
    try {
      for (const blockedPath of [
        secretFile,
        join(baseData, "auth-sessions.json"),
        join(baseData, "users", "ray", "settings.yaml"),
        join(otherSessDir, "session.yaml"),
      ]) {
        await expect(
          svc.runScript({
            lang: "ts",
            code: `const fs = await import("node:fs"); console.log(fs.readFileSync(${JSON.stringify(blockedPath)}, "utf8"));`,
          }),
        ).rejects.toThrow();
      }

      const envRes = await svc.runScript({
        lang: "ts",
        code: `console.log("HAS_KEY=" + Boolean(process.env.OPENAI_API_KEY));`,
      });
      expect(envRes.stdout).toContain("HAS_KEY=false");

      await expect(
        svc.runScript({
          lang: "py",
          code: `import urllib.request; urllib.request.urlopen("https://example.com", timeout=3)`,
          timeoutMs: 10000,
        }),
      ).rejects.toThrow();
    } finally {
      if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevKey;
    }
  });

  test("安全隔离：拒收 out/ 符号链接逃逸，且超时/异常后清理临时目录", async () => {
    const { dir, svc } = await makeSvc();
    const secretTarget = join(dir, "session.yaml");
    await writeFile(secretTarget, "SECRET_VIA_SYMLINK");
    await expect(
      svc.runScript({
        lang: "ts",
        code: `
          const fs = await import("node:fs");
          const path = await import("node:path");
          fs.symlinkSync(${JSON.stringify(secretTarget)}, path.join(ctx.workDir, "out", "preview-1.png"));
          fs.writeFileSync(path.join(ctx.workDir, "out", "result.json"), JSON.stringify({
            committed: false,
            actions: [],
            previews: [{ label: "evil", file: "preview-1.png", width: 1, height: 1 }],
          }));
          ctx.flush = () => {};
        `,
      }),
    ).rejects.toThrow("符号链接");

    // 校验超时报错并清理 script-runs
    await expect(
      svc.runScript({
        lang: "ts",
        code: `await new Promise((r) => setTimeout(r, 5000));`,
        timeoutMs: 1000,
      }),
    ).rejects.toThrow("超时");
    const runs = await import("node:fs/promises").then((fs) => fs.readdir(join(dir, "decompose", "script-runs")).catch(() => []));
    expect(runs.length).toBe(0);
  });

  test("TS 与 Python replaceLayer/replace_layer 在局部缓冲 + trim 时保留原 (left, top) 且 Python 支持多行三引号", async () => {
    const { svc } = await makeSvc();
    const crop = solidRgba(16, 16, [0, 0, 0, 0]);
    for (let y = 4; y < 12; y++) {
      for (let x = 4; x < 12; x++) {
        const o = (y * 16 + x) * 4;
        crop.data[o] = 200; crop.data[o + 1] = 80; crop.data[o + 2] = 90; crop.data[o + 3] = 255;
      }
    }
    const { revId } = await svc.psdDoc.applyOps(
      [{ op: "add_layer", name: "local_part", pixels: crop, left: 20, top: 30 }],
      "seed local",
    );
    expect(revId).toBe("rev-0002");

    let st = await svc.inspect();
    let part = st.layers.find((l) => l.name === "local_part")!;
    // psdDoc 入库时已自动裁切 4px 透明边，真实世界坐标为 (24, 34)。
    expect(part.left).toBe(24);
    expect(part.top).toBe(34);

    await svc.runScript({
      lang: "ts",
      code: `
        const { meta, rgba } = await ctx.loadLayer("local_part");
        await ctx.replaceLayer(meta.lyid, rgba, { trim: true });
        ctx.commit("TS local trim");
      `,
    });
    st = await svc.inspect();
    part = st.layers.find((l) => l.name === "local_part")!;
    expect(part.left).toBe(24);
    expect(part.top).toBe(34);

    const pyRes = await svc.runScript({
      lang: "py",
      code: `msg = """line1
line2"""
meta, arr = ctx.load_layer("local_part")
ctx.replace_layer(meta.lyid, arr, trim=True)
ctx.commit("Py local trim")
print(msg)
`,
    });
    expect(pyRes.stdout).toContain("line1\nline2");
    st = await svc.inspect();
    part = st.layers.find((l) => l.name === "local_part")!;
    expect(part.left).toBe(24);
    expect(part.top).toBe(34);
  });

  test("TS 与 Python 支持 createGroup / addLayer({ group }) / moveLayers（含嵌套路径、新旧层与歧义报错）", async () => {
    const { svc } = await makeSvc();
    const tsRes = await svc.runScript({
      lang: "ts",
      code: `
        const orig = await ctx.loadOriginal();
        const patch = { width: 12, height: 12, data: new Uint8ClampedArray(12 * 12 * 4) };
        for (let i = 0; i < 12 * 12; i++) {
          patch.data[i * 4] = 220; patch.data[i * 4 + 1] = 100; patch.data[i * 4 + 2] = 90; patch.data[i * 4 + 3] = 255;
        }
        ctx.createGroup("面部");
        ctx.createGroup("眼部", { parentGroup: "面部" });
        await ctx.addLayer("左眼高光", patch, { left: 10, top: 10, group: "面部/眼部" });
        await ctx.addLayer("临时挂件", patch, { left: 20, top: 20 });
        ctx.moveLayers(["临时挂件", orig ? ctx.layers[0].lyid : 1], "面部/眼部");
        ctx.commit("TS 分组与移动测试");
      `,
    });
    expect(tsRes.committed).toBe(true);
    let head = await svc.psdDoc.getHead();
    const findPaths = (nodes: typeof head.manifest.nodes, p: string[] = []): Map<string, string[]> => {
      const m = new Map<string, string[]>();
      for (const n of nodes) {
        if (n.kind === "group") {
          for (const [k, v] of findPaths(n.children, [...p, n.name])) m.set(k, v);
        } else {
          m.set(n.name, p);
        }
      }
      return m;
    };
    let paths = findPaths(head.manifest.nodes);
    expect(paths.get("左眼高光")).toEqual(["面部", "眼部"]);
    expect(paths.get("临时挂件")).toEqual(["面部", "眼部"]);
    expect(paths.get("orig")).toEqual(["面部", "眼部"]);

    // Python 侧将「临时挂件」移回根目录并新增到嵌套分组 "饰品/挂件"
    const pyRes = await svc.runScript({
      lang: "py",
      code: [
        'assert len(ctx.groups) >= 2',
        'patch = np.zeros((10, 10, 4), dtype=np.uint8)',
        'patch[:, :] = [120, 180, 240, 255]',
        'ctx.create_group("饰品")',
        'ctx.add_layer("耳坠", patch, left=4, top=4, group="饰品/挂件")',
        'ctx.move_layers(["临时挂件"], None)',
        'ctx.commit("Python 分组与回根测试")',
      ].join("\n"),
    });
    expect(pyRes.committed).toBe(true);
    head = await svc.psdDoc.getHead();
    paths = findPaths(head.manifest.nodes);
    expect(paths.get("耳坠")).toEqual(["饰品", "挂件"]);
    expect(paths.get("临时挂件")).toEqual([]);

    // 存在同名短名歧义时显式报错 400
    await svc.psdDoc.applyOps([
      { op: "create_group", name: "左侧", parentGroupLyid: null },
      { op: "create_group", name: "细节", parentGroupLyid: null },
    ], "seed dup groups");
    const h2 = await svc.psdDoc.getHead();
    const gLeft = h2.manifest.nodes.find((n) => n.kind === "group" && n.name === "左侧")!;
    const gRight = h2.manifest.nodes.find((n) => n.kind === "group" && n.name === "细节")!;
    await svc.psdDoc.applyOps([
      { op: "create_group", name: "高光", parentGroupLyid: gLeft.lyid },
      { op: "create_group", name: "高光", parentGroupLyid: gRight.lyid },
    ], "dup short names");
    await expect(
      svc.runScript({
        lang: "ts",
        code: `ctx.moveLayers(["临时挂件"], "高光"); ctx.commit("ambiguous");`,
      }),
    ).rejects.toThrow("歧义");

    // 根目录建组与已存在唯一嵌套短名互不劫持；新增同名层不劫持既有图层引用
    const rootRes = await svc.runScript({
      lang: "ts",
      code: `
        const patch = { width: 8, height: 8, data: new Uint8ClampedArray(8 * 8 * 4) };
        for (let i = 0; i < 8 * 8; i++) { patch.data[i * 4] = 90; patch.data[i * 4 + 3] = 255; }
        ctx.createGroup("独立组");
        ctx.createGroup("眼部", { parentGroup: null });
        await ctx.addLayer("orig", patch, { left: 2, top: 2 });
        ctx.moveLayers(["orig"], "独立组");
        ctx.commit("root createGroup & same-name add guard");
      `,
    });
    expect(rootRes.committed).toBe(true);
    const h3 = await svc.psdDoc.getHead();
    expect(h3.manifest.nodes.some((n) => n.kind === "group" && n.name === "眼部")).toBe(true);
    const indep = h3.manifest.nodes.find((n) => n.kind === "group" && n.name === "独立组")!;
    expect(indep.kind === "group" && indep.children.some((c) => c.name === "orig")).toBe(true);
  });

  test("TS 与 Python ctx.composite() ROI 原地合成与分块 composite_source_over/diff_matte 精确一致", async () => {
    const { svc } = await makeSvc();
    const base = solidRgba(20, 20, [200, 120, 80, 255]);
    const semi = solidRgba(24, 24, [40, 180, 240, 128]);
    const negClip = solidRgba(16, 16, [255, 60, 100, 200]);
    const hiddenLayer = solidRgba(64, 64, [0, 255, 0, 255]);
    await svc.psdDoc.applyOps(
      [
        { op: "add_layer", name: "base_small", pixels: base, left: 10, top: 10 },
        { op: "add_layer", name: "semi_over", pixels: semi, left: 18, top: 18 },
        { op: "add_layer", name: "neg_clip", pixels: negClip, left: -6, top: -4 },
        { op: "add_layer", name: "hidden_skip", pixels: hiddenLayer, left: 0, top: 0, hidden: true },
      ],
      "seed roi composite",
    );

    const tsRes = await svc.runScript({
      lang: "ts",
      code: `
        const compAll = await ctx.composite();
        const ids = ctx.layers.filter((l) => l.name === "base_small" || l.name === "semi_over").map((l) => l.lyid);
        const compSub = await ctx.composite(ids);
        const px = (img, x, y) => {
          const o = (y * img.width + x) * 4;
          return [img.data[o], img.data[o + 1], img.data[o + 2], img.data[o + 3]];
        };
        console.log("TS_PX=" + JSON.stringify({
          overlap: px(compAll, 22, 22),
          negInside: px(compAll, 2, 2),
          subOverlap: px(compSub, 22, 22),
          subOutside: px(compSub, 2, 2),
        }));
      `,
    });

    const pyRes = await svc.runScript({
      lang: "py",
      code: `import json
comp_all = ctx.composite()
ids = [m.lyid for m in ctx.layers if m.name in ("base_small", "semi_over")]
comp_sub = ctx.composite(ids)
print("PY_PX=" + json.dumps({
  "overlap": [int(x) for x in comp_all[22, 22]],
  "negInside": [int(x) for x in comp_all[2, 2]],
  "subOverlap": [int(x) for x in comp_sub[22, 22]],
  "subOutside": [int(x) for x in comp_sub[2, 2]],
}))

# 校验高度 > 512 跨越 _TILE_ROWS 边界时 composite_source_over 与 diff_matte 无分块接缝误差
rng = np.random.default_rng(42)
top_img = rng.integers(0, 256, size=(600, 32, 4), dtype=np.uint8)
bot_img = rng.integers(0, 256, size=(600, 32, 4), dtype=np.uint8)
tiled_over = composite_source_over(top_img, bot_img)
tf = top_img.astype(np.float32)
bf = bot_img.astype(np.float32)
sa = tf[:, :, 3:4] / np.float32(255.0)
da = bf[:, :, 3:4] / np.float32(255.0)
out_a = sa + da * (np.float32(1.0) - sa)
safe_a = np.maximum(out_a, np.float32(1e-6))
out_rgb = (tf[:, :, :3] * sa + bf[:, :, :3] * da * (np.float32(1.0) - sa)) / safe_a
ref_over = np.zeros_like(top_img)
mask = out_a[:, :, 0] > np.float32(1e-6)
ref_over[:, :, :3][mask] = np.clip(np.round(out_rgb[mask]), 0, 255).astype(np.uint8)
ref_over[:, :, 3:4] = np.clip(np.round(out_a * np.float32(255.0)), 0, 255).astype(np.uint8)
max_over_diff = int(np.max(np.abs(tiled_over.astype(np.int16) - ref_over.astype(np.int16))))

orig_t = rng.integers(0, 256, size=(600, 32, 4), dtype=np.uint8)
under_t = orig_t.copy()
under_t[500:540, 4:28, :3] = (under_t[500:540, 4:28, :3].astype(np.int16) ^ 64).astype(np.uint8)
under_t[:, :, 3] = 255
dm = ctx.diff_matte(orig_t, under_t)
assert dm.shape == (600, 32, 4)
seam_ok = int(dm[511, 10, 3]) > 200 and int(dm[512, 10, 3]) > 200 and int(dm[100, 10, 3]) == 0
print(f"TILE_OK max_over_diff={max_over_diff} seam_ok={seam_ok}")
`,
    });

    const tsPx = JSON.parse(tsRes.stdout.split("TS_PX=")[1]!.trim()) as Record<string, number[]>;
    const pyPx = JSON.parse(pyRes.stdout.split("PY_PX=")[1]!.split("\n")[0]!.trim()) as Record<string, number[]>;
    for (const key of ["overlap", "negInside", "subOverlap", "subOutside"] as const) {
      for (let c = 0; c < 4; c++) {
        expect(Math.abs(tsPx[key]![c]! - pyPx[key]![c]!)).toBeLessThanOrEqual(1);
      }
    }
    expect(pyRes.stdout).toContain("TILE_OK max_over_diff=0 seam_ok=True");
  });
});
