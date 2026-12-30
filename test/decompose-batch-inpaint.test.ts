/**
 * 并发批量生成式补底 `batchInpaintLayers` 单元测试：
 * 校验真实并发执行、单修订原子提交、重复 targetLyid 拒绝、乐观锁 409 冲突保护、部分失败明示与全败报错。
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ImageEditProvider, ImageEditReq, ImageEditRes } from "../src/inpaint/provider";
import { encodePngRgba } from "../src/psd-doc";
import { DecomposeInpaintAdapter } from "../src/decompose/inpaint-adapter";
import { DecomposeService, DecomposeServiceError } from "../src/decompose/service";
import type { RgbaBuffer } from "../src/decompose/types";

function solid(w: number, h: number, rgba: [number, number, number, number]): RgbaBuffer {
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
afterEach(async () => {
  while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

async function setupService(provider: ImageEditProvider): Promise<{ svc: DecomposeService; ids: number[] }> {
  const dir = await mkdtemp(join(tmpdir(), "l2d-batch-inpaint-"));
  tempDirs.push(dir);
  const svc = new DecomposeService({
    sessionId: "s-batch",
    sessionDir: dir,
    engine: "live2d",
    inpaintAdapter: new DecomposeInpaintAdapter(provider),
  });
  await svc.initFromUpload(new Uint8Array(encodePngRgba(solid(80, 80, [200, 180, 170, 255]))), "orig.png");
  const { revId } = await svc.psdDoc.applyOps(
    [
      { op: "add_layer", name: "torso", pixels: solid(40, 40, [160, 140, 130, 255]), left: 10, top: 10 },
      { op: "add_layer", name: "arm", pixels: solid(40, 40, [180, 150, 140, 255]), left: 30, top: 10 },
      { op: "add_layer", name: "occ", pixels: solid(20, 40, [50, 60, 80, 255]), left: 25, top: 10 },
    ],
    "seed layers",
  );
  expect(revId).toBe("rev-0002");
  const st = await svc.inspect();
  return {
    svc,
    ids: [
      st.layers.find((l) => l.name === "torso")!.lyid,
      st.layers.find((l) => l.name === "arm")!.lyid,
      st.layers.find((l) => l.name === "occ")!.lyid,
    ],
  };
}

describe("DecomposeService.batchInpaintLayers", () => {
  test("真并发执行多项补底并原子提交为单条新修订", async () => {
    let active = 0;
    let peakActive = 0;
    const fakeProvider: ImageEditProvider = {
      id: "fake",
      defaultModel: "fake-img",
      async edit(req: ImageEditReq): Promise<ImageEditRes> {
        active++;
        if (active > peakActive) peakActive = active;
        await new Promise((r) => setTimeout(r, 80));
        active--;
        return {
          provider: "fake",
          model: "fake-img",
          candidates: [req.target],
        };
      },
    };
    const { svc, ids } = await setupService(fakeProvider);
    const [torsoId, armId, occId] = ids as [number, number, number];
    const res = await svc.batchInpaintLayers({
      items: [
        { targetLyid: torsoId, occluderLyids: [occId], prompt: "补齐躯干" },
        { targetLyid: armId, occluderLyids: [occId], prompt: "补齐手臂" },
      ],
      concurrency: 2,
      summary: "parallel-2",
    });
    expect(peakActive).toBe(2);
    expect(res.appliedCount).toBe(2);
    expect(res.failedCount).toBe(0);
    expect(res.revId).toBe("rev-0003");
    expect(res.items.every((it) => it.ok && it.applied && Boolean(it.batchId))).toBe(true);
  });

  test("拒绝重复 targetLyid，并正确处理部分失败与全败抛错", async () => {
    let callIdx = 0;
    const partialProvider: ImageEditProvider = {
      id: "partial",
      defaultModel: "partial-img",
      async edit(req: ImageEditReq): Promise<ImageEditRes> {
        callIdx++;
        if (callIdx === 2) throw new Error("upstream 502 boom");
        return { provider: "partial", model: "partial-img", candidates: [req.target] };
      },
    };
    const { svc, ids } = await setupService(partialProvider);
    const [torsoId, armId, occId] = ids as [number, number, number];

    await expect(
      svc.batchInpaintLayers({
        items: [
          { targetLyid: torsoId, occluderLyids: [occId], prompt: "a" },
          { targetLyid: torsoId, occluderLyids: [occId], prompt: "b" },
        ],
      }),
    ).rejects.toThrow("重复 targetLyid");

    const partialRes = await svc.batchInpaintLayers({
      items: [
        { targetLyid: torsoId, occluderLyids: [occId], prompt: "ok" },
        { targetLyid: armId, occluderLyids: [occId], prompt: "fail" },
      ],
      concurrency: 1,
    });
    expect(partialRes.appliedCount).toBe(1);
    expect(partialRes.failedCount).toBe(1);
    expect(partialRes.items[1]!.ok).toBe(false);
    expect(partialRes.items[1]!.error).toContain("502");

    const failAllProvider: ImageEditProvider = {
      id: "down",
      defaultModel: "down-img",
      async edit() {
        throw new Error("gateway down");
      },
    };
    const downSetup = await setupService(failAllProvider);
    await expect(
      downSetup.svc.batchInpaintLayers({
        items: [{ targetLyid: downSetup.ids[0]!, occluderLyids: [downSetup.ids[2]!], prompt: "x" }],
      }),
    ).rejects.toThrow("全部失败");
  });

  test("并发期间 HEAD 修订变化时抛出 409 冲突保护且不覆盖新修订", async () => {
    let mutated = false;
    let svcRef!: DecomposeService;
    const racingProvider: ImageEditProvider = {
      id: "race",
      defaultModel: "race-img",
      async edit(req: ImageEditReq): Promise<ImageEditRes> {
        if (!mutated) {
          mutated = true;
          await svcRef.psdDoc.applyOps(
            [{ op: "rename_node", lyid: (await svcRef.inspect()).layers[0]!.lyid, name: "concurrent_edit" }],
            "concurrent change",
          );
        }
        return { provider: "race", model: "race-img", candidates: [req.target] };
      },
    };
    const { svc, ids } = await setupService(racingProvider);
    svcRef = svc;
    let caught: unknown;
    try {
      await svc.batchInpaintLayers({
        items: [{ targetLyid: ids[0]!, occluderLyids: [ids[2]!], prompt: "race" }],
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DecomposeServiceError);
    expect((caught as DecomposeServiceError).status).toBe(409);
    expect((await svc.psdDoc.getHead()).revId).toBe("rev-0003");
    // 409 抛错前必须已将成功批次写入 state.batches 供手工复核采纳（零孤儿目录）
    const stAfter = await svc.inspect();
    expect(stAfter.batches.some((b) => b.targetLyid === ids[0] && b.appliedIndex === undefined)).toBe(true);

    // 非法 NaN concurrency 应显式抛 400
    await expect(
      svc.batchInpaintLayers({
        items: [{ targetLyid: ids[0]!, occluderLyids: [ids[2]!], prompt: "bad-conc" }],
        concurrency: Number.NaN,
      }),
    ).rejects.toThrow("有限数字");
  });
});
