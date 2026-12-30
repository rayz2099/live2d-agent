/**
 * Agent 专用单层高清视检工具（仿射纹理克隆已收敛至 decompose_run_script SDK）。
 */
import { defineTool, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { DecomposeService } from "../decompose/service";
import type { CanvasRect, InspectLayerVisionInput } from "../decompose/types";

const RECT_SCHEMA = Type.Object({
  x: Type.Integer(),
  y: Type.Integer(),
  width: Type.Integer({ minimum: 1 }),
  height: Type.Integer({ minimum: 1 }),
});

const BBOX_1000_SCHEMA = Type.Tuple(
  [
    Type.Number({ minimum: 0, maximum: 1000 }),
    Type.Number({ minimum: 0, maximum: 1000 }),
    Type.Number({ minimum: 0, maximum: 1000 }),
    Type.Number({ minimum: 0, maximum: 1000 }),
  ],
  { description: "0..1000 归一化边界框 [x1, y1, x2, y2]（与对应 Rect 字段互斥）" },
);

/** 向 pi 扩展上下文注册单层高清视检工具。 */
export function registerDecomposePixelTools(
  pi: Parameters<ExtensionFactory>[0],
  service: DecomposeService,
  ensureInitialized: (svc: DecomposeService) => Promise<void>,
): void {
  const inspectLayerTool = defineTool({
    name: "decompose_inspect_layer",
    label: "高清单层像素与重叠视检（带坐标网格）",
    description:
      "单独放大检查任意图层的真实像素与边界，附图叠加世界画布坐标网格：view='rgba' 看棋盘格原色与涂抹/断边；view='alpha' 看遮罩（洋红=半透明、青色=封闭针孔）；view='overlap' 看与 compare_lyids 或其余可见层的重叠（黄=重叠）；view='composite_diff' 看 ROI 原画/合图/5x差分三联对比。修复翅膀/发丝/缺口前必须先调用。",
    parameters: Type.Object({
      target_lyid: Type.Integer({ minimum: 1 }),
      view: Type.Union([
        Type.Literal("rgba"),
        Type.Literal("alpha"),
        Type.Literal("overlap"),
        Type.Literal("composite_diff"),
      ]),
      compare_lyids: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }))),
      region_rect: Type.Optional(RECT_SCHEMA),
      bbox_1000: Type.Optional(BBOX_1000_SCHEMA),
      max_edge: Type.Optional(Type.Integer({ minimum: 256, maximum: 1600 })),
      grid_step_px: Type.Optional(Type.Integer({ minimum: 0, maximum: 1000 })),
    }),
    async execute(_id, params) {
      await ensureInitialized(service);
      const input: InspectLayerVisionInput = {
        targetLyid: params.target_lyid,
        view: params.view,
        compareLyids: params.compare_lyids,
        regionRect: params.region_rect as CanvasRect | undefined,
        bbox1000: params.bbox_1000,
        maxEdge: params.max_edge,
        gridStepPx: params.grid_step_px,
      };
      const res = await service.inspectLayer(input);
      const b64 = Buffer.from(await Bun.file(res.artifactPath).bytes()).toString("base64");
      const summary = {
        revId: res.revId,
        targetLyid: res.targetLyid,
        layerName: res.layerName,
        view: res.view,
        roi: res.roi,
        gridStepPx: res.gridStepPx,
        layerBounds: res.layerBounds,
        opaquePixels: res.opaquePixels,
        semiTransparentPixels: res.semiTransparentPixels,
        enclosedHolePixels: res.enclosedHolePixels,
        rgbQuantiles: res.rgbQuantiles,
        ...(res.overlapPixels !== undefined
          ? {
              overlapPixels: res.overlapPixels,
              overlapBbox: res.overlapBbox,
              overlapBbox1000: res.overlapBbox1000,
              overlappingLayers: res.overlappingLayers?.slice(0, 12),
            }
          : {}),
        previewUrl: res.previewUrl,
      };
      return {
        content: [
          {
            type: "text" as const,
            text:
              `已完成图层 #${res.targetLyid}（${res.layerName}）高清视检 [${res.view}]：` +
              `不透明=${res.opaquePixels}px、半透明=${res.semiTransparentPixels}px、封闭内孔=${res.enclosedHolePixels}px` +
              `${res.overlapPixels !== undefined ? `、重叠=${res.overlapPixels}px` : ""}。\n` +
              JSON.stringify(summary),
          },
          { type: "image" as const, data: b64, mimeType: "image/png" },
        ],
        details: summary,
      };
    },
  });

  pi.registerTool(inspectLayerTool);
}
