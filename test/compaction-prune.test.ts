import { describe, expect, test } from "bun:test";
import {
  DEFAULT_MAX_KEEP_TOOL_IMAGES,
  DEFAULT_TOOL_IMAGE_PRUNE_STEP,
  pruneHistoricalToolImages,
} from "../src/agent/compaction";
import { formatPsdInspectResult } from "../src/agent/psd-inspect-format";

function imgPart(tag: string) {
  return { type: "image", data: `b64-${tag}`, mimeType: "image/webp" };
}

describe("上下文防膨胀：工具图滑动窗口与 psd_inspect 紧凑输出", () => {
  test("pruneHistoricalToolImages 仅保留最新 5 张工具图且完整保留所有用户参考图", () => {
    const messages = [
      { role: "user", content: [{ type: "text", text: "参考原画" }, imgPart("user-ref-1")] },
      { role: "toolResult", content: [{ type: "text", text: "m0" }, imgPart("t0")] },
      { role: "toolResult", content: [{ type: "text", text: "m1" }, imgPart("t1")] },
      { role: "toolResult", content: [{ type: "text", text: "m2" }, imgPart("t2")] },
      { role: "user", content: [{ type: "text", text: "补充参考" }, imgPart("user-ref-2")] },
      { role: "toolResult", content: [{ type: "text", text: "m3" }, imgPart("t3")] },
      { role: "toolResult", content: [{ type: "text", text: "m4" }, imgPart("t4")] },
      { role: "toolResult", content: [{ type: "text", text: "m5" }, imgPart("t5")] },
      { role: "toolResult", content: [{ type: "text", text: "m6" }, imgPart("t6")] },
    ];
    const snapshot = JSON.stringify(messages);
    const pruned = pruneHistoricalToolImages(messages, 5);

    // 不原地修改输入数组
    expect(JSON.stringify(messages)).toBe(snapshot);

    // 所有 user 参考图完好保留
    expect((pruned[0]!.content as Array<{ type: string; data?: string }>)[1]!.data).toBe("b64-user-ref-1");
    expect((pruned[4]!.content as Array<{ type: string; data?: string }>)[1]!.data).toBe("b64-user-ref-2");

    // 最早 2 张 toolResult 图被折叠成文本占位符
    const old0 = (pruned[1]!.content as Array<{ type: string; text?: string }>)[1]!;
    const old1 = (pruned[2]!.content as Array<{ type: string; text?: string }>)[1]!;
    expect(old0.type).toBe("text");
    expect(old0.text).toContain("已折叠");
    expect(old1.type).toBe("text");

    // 最新 5 张 toolResult 图（t2..t6）保留
    for (const idx of [3, 5, 6, 7, 8]) {
      expect((pruned[idx]!.content as Array<{ type: string }>)[1]!.type).toBe("image");
    }

    // 低于上限时原引用直接返回
    const small = messages.slice(0, 4);
    expect(pruneHistoricalToolImages(small, 5)).toBe(small);
  });

  test("pruneHistoricalToolImages 高水位分批折叠 (20, 12) 连续 12 轮新增看图保持前缀字节不变", () => {
    expect(DEFAULT_MAX_KEEP_TOOL_IMAGES).toBe(20);
    expect(DEFAULT_TOOL_IMAGE_PRUNE_STEP).toBe(12);

    const makeToolMsg = (startIdx: number, count: number): {
      role: string;
      content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
    } => ({
      role: "toolResult",
      content: [
        { type: "text", text: `call-${startIdx}` },
        ...Array.from({ length: count }, (_, k) => imgPart(`b-${startIdx + k}`)),
      ],
    });

    const base: Array<{ role: string; content: Array<{ type: string; text?: string; data?: string }> }> = [
      { role: "user", content: [{ type: "text", text: "参考原画" }, imgPart("user-keep")] },
    ];
    for (let i = 0; i < 20; i++) base.push(makeToolMsg(i, 1));
    // <= 20 张时返回原引用
    expect(pruneHistoricalToolImages(base, DEFAULT_MAX_KEEP_TOOL_IMAGES, DEFAULT_TOOL_IMAGE_PRUNE_STEP)).toBe(base);

    // 21 张触发首批折叠：折叠最旧 12 张，保留最新 9 张（索引 13..21）
    const msgs = [...base, makeToolMsg(20, 1)];
    let prevPruned = pruneHistoricalToolImages(msgs, DEFAULT_MAX_KEEP_TOOL_IMAGES, DEFAULT_TOOL_IMAGE_PRUNE_STEP);
    const countImages = (arr: typeof prevPruned) =>
      arr.reduce(
        (sum, m) => sum + (m.role === "toolResult" ? m.content.filter((p) => p.type === "image").length : 0),
        0,
      );
    expect(countImages(prevPruned)).toBe(9);
    expect(prevPruned[0]!.content[1]!.data).toBe("b64-user-keep");
    for (let i = 1; i <= 12; i++) expect(prevPruned[i]!.content[1]!.type).toBe("text");
    for (let i = 13; i <= 21; i++) expect(prevPruned[i]!.content[1]!.type).toBe("image");

    // 21 -> 32 张（含单条 toolResult 返回 3 张图如 verify_rsi）期间，既有前缀完全冻结不击穿 KV Cache
    const batches = [1, 3, 1, 3, 1, 2]; // +11 张，累计 32 张
    let cursor = 21;
    for (const batchSize of batches) {
      const prevLen = prevPruned.length;
      msgs.push(makeToolMsg(cursor, batchSize));
      cursor += batchSize;
      const nextPruned = pruneHistoricalToolImages(msgs, DEFAULT_MAX_KEEP_TOOL_IMAGES, DEFAULT_TOOL_IMAGE_PRUNE_STEP);
      expect(nextPruned.slice(0, prevLen)).toEqual(prevPruned);
      prevPruned = nextPruned;
    }
    expect(countImages(prevPruned)).toBe(20);

    // 达到 33 张时才跨批折叠至 24 张，保留最新 9 张
    msgs.push(makeToolMsg(cursor, 1));
    const afterSecondBatch = pruneHistoricalToolImages(msgs, DEFAULT_MAX_KEEP_TOOL_IMAGES, DEFAULT_TOOL_IMAGE_PRUNE_STEP);
    expect(countImages(afterSecondBatch)).toBe(9);
    for (let i = 1; i <= 12; i++) expect(afterSecondBatch[i]!.content[1]!.type).toBe("text");
    expect(afterSecondBatch[0]!.content[1]!.data).toBe("b64-user-keep");
  });

  test("formatPsdInspectResult 默认精简并按 maxLayers / lyids 截断筛选", () => {
    const layers = Array.from({ length: 150 }, (_, i) => ({
      lyid: i + 1,
      name: `图层_${i + 1}`,
      kind: "pixel",
      hidden: i % 10 === 0,
      opacity: 1,
      blendMode: "normal",
      left: 10,
      top: 20,
      width: 100,
      height: 100,
      filePath: `/very/long/redundant/internal/path/${i}.png`,
      sha256: "a".repeat(64),
    }));
    const state = { initialized: true, revId: "rev-0005", isFlatSingleLayer: false, canvas: { width: 1000, height: 1000 }, layers };

    const full = JSON.stringify(state, null, 2);
    const compact = formatPsdInspectResult(state, { compact: true, maxLayers: 40 });
    expect(compact.length).toBeLessThan(full.length * 0.25);

    const parsed = JSON.parse(compact) as { totalLayers: number; returnedLayers: number; truncated: boolean; hint?: string };
    expect(parsed.totalLayers).toBe(150);
    expect(parsed.returnedLayers).toBe(40);
    expect(parsed.truncated).toBe(true);
    expect(parsed.hint).toContain("lyids");

    const filtered = JSON.parse(formatPsdInspectResult(state, { lyids: [7, 42] })) as {
      layers: Array<{ lyid: number; name: string }>;
    };
    expect(filtered.layers.map((l) => l.lyid)).toEqual([7, 42]);

    // 3 层嵌套组：未超限完整保留孙节点，超限时准确标记 totalLayers 与 childrenTruncated
    const nestedState = {
      initialized: true,
      revId: "rev-0006",
      isFlatSingleLayer: false,
      canvas: { width: 1000, height: 1000 },
      layers: [
        {
          lyid: 1,
          name: "Group",
          kind: "group",
          children: [
            {
              lyid: 2,
              name: "NestedGroup",
              kind: "group",
              children: [{ lyid: 3, name: "Leaf", kind: "pixel" }],
            },
          ],
        },
      ],
    };
    const nestedFull = JSON.parse(formatPsdInspectResult(nestedState, { maxLayers: 10 })) as {
      totalLayers: number;
      returnedLayers: number;
      truncated: boolean;
      layers: Array<{ children: Array<{ children: Array<{ lyid: number }> }> }>;
    };
    expect(nestedFull.totalLayers).toBe(3);
    expect(nestedFull.returnedLayers).toBe(3);
    expect(nestedFull.truncated).toBe(false);
    expect(nestedFull.layers[0]!.children[0]!.children[0]!.lyid).toBe(3);

    const nestedCut = JSON.parse(formatPsdInspectResult(nestedState, { maxLayers: 2 })) as {
      totalLayers: number;
      returnedLayers: number;
      truncated: boolean;
      layers: Array<{ children: Array<{ totalChildren?: number; childrenTruncated?: boolean }> }>;
    };
    expect(nestedCut.totalLayers).toBe(3);
    expect(nestedCut.returnedLayers).toBe(2);
    expect(nestedCut.truncated).toBe(true);
    expect(nestedCut.layers[0]!.children[0]!.childrenTruncated).toBe(true);
    expect(nestedCut.layers[0]!.children[0]!.totalChildren).toBe(1);
  });
});
