import { expect, test } from "bun:test";
import type { PsdLayer } from "../src/inspection/types";
import { ancestors, defaultScene, isVisible, pixelHits, restoreScene, toScreen, toSource, treeRows, zoomAt } from "../web/features/inspector/psd-model";

function layer(id: string, opacity = 1, children: PsdLayer[] = []): PsdLayer {
  return { id, name: "same", kind: children.length ? "group" : "pixel", bounds: { x: 0, y: 0, width: 1, height: 1 },
    visible: true, opacity, blend: "normal", props: {}, children };
}

test("坐标往返与围绕指针缩放不改变指针指向的源像素", () => {
  const v = { zoom: 8, center: [50, 50] as [number, number] };
  const size = { width: 300, height: 200 }, p: [number, number] = [92, 81];
  expect(toScreen(toSource(p, v, size), v, size)).toEqual(p);
  const next = zoomAt(p, 32, v, size);
  expect(toSource(p, next, size)).toEqual(toSource(p, v, size));
});

test("链接恢复过滤未知图层与非法数值，合法现场原样保留", () => {
  const tree = [layer("0"), layer("1", 1, [layer("1/0")])];
  const restored = restoreScene({ selected: "1/0", solo: "missing", visibility: { "0": false, bad: true }, zoom: 4, center: [10, 20], bg: "black", grid: false }, 64, 48, tree);
  expect(restored).toEqual({ selected: "1/0", solo: null, visibility: { "0": false }, zoom: 4, center: [10, 20], bg: "black", grid: false });
  expect(ancestors("1/0/2")).toEqual(["1", "1/0"]);
});

test("单独显示与像素命中：同名层按 ID 区分，命中按真实 alpha 从顶到底排列", () => {
  const a = layer("0"), b = layer("1"), c = layer("2", 0);
  const plane = (alpha: number) => ({ width: 1, height: 1, data: new Uint8ClampedArray([0, 0, 0, alpha]) });
  const planes = new Map([[a.id, plane(255)], [b.id, plane(128)], [c.id, plane(255)]]);
  const scene = defaultScene(1, 1);
  expect(pixelHits([a, b, c], scene, [0, 0], planes).map(l => l.id)).toEqual(["1", "0"]);
  expect(pixelHits([a], scene, [-1, 0], planes)).toEqual([]);
  expect(treeRows([a, b], new Set(), "same").map(row => row.layer.id)).toEqual(["1", "0"]);
  expect(isVisible(a, { ...scene, solo: "1" })).toBe(false);
  expect(isVisible(b, { ...scene, solo: "1" })).toBe(true);
});
