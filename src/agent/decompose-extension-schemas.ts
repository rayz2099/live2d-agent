import { createCanvas, loadImage } from "@napi-rs/canvas";
import { Type } from "typebox";
import type { DecomposeService } from "../decompose/service";

export const VISION_MAX_LONG_EDGE = 1024;

export const RECT_SCHEMA = Type.Object({
  x: Type.Integer(),
  y: Type.Integer(),
  width: Type.Integer({ minimum: 1 }),
  height: Type.Integer({ minimum: 1 }),
});

export const MASK_STROKE_SCHEMA = Type.Object({
  mode: Type.Union([Type.Literal("add"), Type.Literal("erase")]),
  shape: Type.Union([Type.Literal("rect"), Type.Literal("brush")]),
  points: Type.Array(Type.Number()),
  radius: Type.Optional(Type.Number({ minimum: 1 })),
});

export const FACING_SCHEMA = Type.Union([Type.Literal("left"), Type.Literal("right"), Type.Literal("front")]);

export const PART_KIND_SCHEMA = Type.Union([
  Type.Literal("peel"),
  Type.Literal("cut"),
  Type.Literal("inpaint_base"),
  Type.Literal("variant"),
  Type.Literal("prop"),
]);

export const PART_STATUS_SCHEMA = Type.Union([
  Type.Literal("planned"),
  Type.Literal("candidate_ready"),
  Type.Literal("approved"),
]);

export const QUALITY_SCHEMA = Type.Optional(Type.Union([Type.Literal("medium"), Type.Literal("high")]));

export const DEFORM_MODE_SCHEMA = Type.Union([
  Type.Literal("rigid"),
  Type.Literal("mesh_branch"),
  Type.Literal("mesh_axial"),
  Type.Literal("tucked_limb"),
]);

export const MOTION_BUDGET_SCHEMA = Type.Object({
  source_video_id: Type.Optional(Type.String()),
  target_action_summary: Type.Optional(Type.String()),
  head_tilt_deg: Type.Optional(Type.Number({ minimum: 5, maximum: 60 })),
  arm_swing_deg: Type.Optional(Type.Number({ minimum: 10, maximum: 140 })),
  leg_stride_deg: Type.Optional(Type.Number({ minimum: 10, maximum: 75 })),
  torso_lean_deg: Type.Optional(Type.Number({ minimum: 0, maximum: 45 })),
});

/** 将磁盘 PNG 按最长边上限等比缩放并编码为 Base64，防止多模态视觉回传触发上下文或网关载荷超限。 */
export async function loadResizedPngBase64(pngPath: string, maxEdge = VISION_MAX_LONG_EDGE): Promise<string> {
  const bytes = await Bun.file(pngPath).bytes();
  const img = await loadImage(Buffer.from(bytes));
  const longEdge = Math.max(img.width, img.height);
  if (longEdge <= maxEdge) {
    return Buffer.from(bytes).toString("base64");
  }
  const scale = maxEdge / longEdge;
  const outW = Math.max(1, Math.round(img.width * scale));
  const outH = Math.max(1, Math.round(img.height * scale));
  const canvas = createCanvas(outW, outH);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(img, 0, 0, outW, outH);
  return canvas.toBuffer("image/png").toString("base64");
}

/** 懒初始化编辑态 PSD 文档，保证画师首次调用拆图或编辑算子前自动建立 rev-0001 与基线 RSI。 */
export async function ensureInitialized(service: DecomposeService): Promise<void> {
  if (!(await service.psdDoc.exists())) {
    await service.init();
  }
}

/** 解码候选批次中全部预览图为内联图像块，供模型直接目视挑选最优候选。 */
export async function loadBatchPreviewImages(
  service: DecomposeService,
  batchId: string,
  count: number,
): Promise<Array<{ type: "image"; data: string; mimeType: string }>> {
  const parts: Array<{ type: "image"; data: string; mimeType: string }> = [];
  for (let i = 0; i < count; i++) {
    const p = service.resolveBatchFilePath(batchId, `cand-${i}-preview.png`);
    const b64 = await loadResizedPngBase64(p, 768);
    parts.push({ type: "image", data: b64, mimeType: "image/png" });
  }
  return parts;
}
