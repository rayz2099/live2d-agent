import { describe, expect, test } from "bun:test";
import type { ReconcileSourceLayersResult } from "../../../packages/live2d-editor/src/core/psdSync";
import { formatPsdDocChangedNotice, type PsdDocChangedEventPayload } from "./live-layer-sync";

function makeEvent(overrides?: Partial<PsdDocChangedEventPayload>): PsdDocChangedEventPayload {
  return {
    type: "psd_doc_changed",
    revId: "rev-0411",
    prevRevId: "rev-0410",
    summary: "仅查看 #107 eye_lashes_upper_R",
    canvas: { width: 1024, height: 1024 },
    changedLyids: [],
    addedLyids: [],
    removedLyids: [],
    layers: [],
    ...overrides,
  };
}

function makeResult(overrides?: Partial<ReconcileSourceLayersResult>): ReconcileSourceLayersResult {
  return {
    changed: true,
    updatedLyids: [],
    addedLyids: [],
    removedLyids: [],
    protectedRemovedMeshes: [],
    expandedBeyondMesh: [],
    replacedTileKeys: [],
    ...overrides,
  };
}

describe("formatPsdDocChangedNotice", () => {
  test("ignores pre-existing orphaned protected meshes on visibility/Solo events", () => {
    const preExisting = Array.from({ length: 35 }, (_, i) => ({
      meshId: `ArtMesh_${i}`,
      name: `旧网格_${i}`,
      lyid: 200 + i,
    }));
    const ev = makeEvent({ removedLyids: [] });
    const notice = makeResult({ protectedRemovedMeshes: preExisting });
    expect(formatPsdDocChangedNotice(ev, notice, null)).toBeNull();
  });

  test("truncates newly deleted protected meshes to 4 names and deduplicates repeated signatures", () => {
    const ev = makeEvent({ removedLyids: [10, 11, 12, 13, 14] });
    const notice = makeResult({
      protectedRemovedMeshes: [
        { meshId: "m10", name: "浮羽·腕旁", lyid: 10 },
        { meshId: "m11", name: "浮羽·书旁", lyid: 11 },
        { meshId: "m12", name: "魔法书", lyid: 12 },
        { meshId: "m13", name: "握杖臂", lyid: 13 },
        { meshId: "m14", name: "头冠", lyid: 14 },
        { meshId: "m99", name: "无关历史网格", lyid: 99 },
      ],
    });
    const first = formatPsdDocChangedNotice(ev, notice, null);
    expect(first).not.toBeNull();
    expect(first?.text).toBe("图层已删除但网格已绑骨，已保留占位：浮羽·腕旁、浮羽·书旁、魔法书、握杖臂 等 5 个");
    expect(first?.nextProtectedSig).toBe("m10,m11,m12,m13,m14");

    // 相同签名再次推送时不再重复弹窗。
    expect(formatPsdDocChangedNotice(ev, notice, first!.nextProtectedSig)).toBeNull();
  });

  test("gates expandedBeyondMesh notice on changedLyids or addedLyids", () => {
    const notice = makeResult({ expandedBeyondMesh: ["m1", "m2"] });
    expect(formatPsdDocChangedNotice(makeEvent({ changedLyids: [], addedLyids: [] }), notice, null)).toBeNull();

    const hit = formatPsdDocChangedNotice(makeEvent({ changedLyids: [10] }), notice, "prev");
    expect(hit).toEqual({
      text: "检测到 2 个图层大幅扩边超出网格，建议按需重建网格",
      kind: "info",
      nextProtectedSig: "prev",
    });
  });
});
