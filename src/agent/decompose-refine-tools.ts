/**
 * 拆图精修扩展工具：仅保留高层生成式智能补图 `decompose_smart_inpaint`；
 * 遮罩归属修正、局部细缝延拓、批量切层与单层重拆已统一收敛至 `decompose_run_script` SDK。
 */

import { defineTool, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { DecomposeService } from "../decompose/service";
import type { CanvasRect, CleanupMaskStroke } from "../decompose/types";

const MASK_STROKES_SCHEMA = Type.Array(
  Type.Object({
    mode: Type.Union([Type.Literal("add"), Type.Literal("erase")]),
    shape: Type.Union([Type.Literal("rect"), Type.Literal("brush")]),
    points: Type.Array(Type.Number(), { minItems: 2 }),
    radius: Type.Optional(Type.Number({ minimum: 1, maximum: 256 })),
  }),
);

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
  { description: "0..1000 归一化边界框 [x1, y1, x2, y2]（与 region_rect 互斥）" },
);

/** 向 pi 扩展上下文注册统一智能补图工具。 */
export function registerDecomposeRefineTools(
  pi: Parameters<ExtensionFactory>[0],
  service: DecomposeService,
  ensureInitialized: (svc: DecomposeService) => Promise<void>,
): void {
  const smartInpaintTool = defineTool({
    name: "decompose_smart_inpaint",
    label: "统一智能补图（一步落盘）",
    description:
      "按缺口面积与生图配置自动选择纹理延拓或生成式原位补底并直接写入 PSD（无需二轮 apply_candidate）。mode='auto'|'texture'|'generative'。",
    parameters: Type.Object({
      target_lyid: Type.Integer({ minimum: 1 }),
      region_rect: Type.Optional(RECT_SCHEMA),
      bbox_1000: Type.Optional(BBOX_1000_SCHEMA),
      polygon: Type.Optional(Type.Array(Type.Array(Type.Number(), { minItems: 2, maxItems: 2 }), { minItems: 3 })),
      mask_strokes: Type.Optional(MASK_STROKES_SCHEMA),
      occluder_lyids: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), { minItems: 1 })),
      mode: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("texture"), Type.Literal("generative")])),
      prompt: Type.Optional(Type.String()),
      feather_px: Type.Optional(Type.Number({ minimum: 0, maximum: 64 })),
      match_grain: Type.Optional(Type.Boolean()),
    }),
    async execute(_id, params, signal) {
      await ensureInitialized(service);
      const res = await service.smartInpaint({
        targetLyid: params.target_lyid,
        regionRect: params.region_rect as CanvasRect | undefined,
        bbox1000: params.bbox_1000,
        polygon: params.polygon?.map((pt) => [pt[0]!, pt[1]!] as [number, number]),
        maskStrokes: params.mask_strokes as CleanupMaskStroke[] | undefined,
        occluderLyids: params.occluder_lyids,
        mode: params.mode,
        prompt: params.prompt,
        featherPx: params.feather_px,
        matchGrain: params.match_grain,
      }, signal);
      const text = `已完成智能补图（lyid=${params.target_lyid}，策略=${res.strategyUsed}，面积 ${res.holeAreaPx}px，修订 ${res.revId}）。`;
      return {
        content: [{ type: "text" as const, text }],
        details: { revId: res.revId, strategyUsed: res.strategyUsed, holeAreaPx: res.holeAreaPx },
      };
    },
  });

  pi.registerTool(smartInpaintTool);
}
