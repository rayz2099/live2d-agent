/**
 * 参考视频定量测轨只读扩展（video_measure_motion）。
 *
 * 为 live2d-editor 会话提供定量感知能力，直接输出可喂给
 * l2d_motion_ops(generate_organic_curve) 的归一化反转点、主导周期与相对相位滞后。
 */

import { join } from "node:path";
import { defineTool, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { measureVideoMotion, type MotionTrackMode } from "../video/motion-track";
import { resolveOptionalSessionVideo } from "../video/service";

export interface VideoMeasureExtDeps {
  sessionRoot: string;
}

const BBOX_1000_SCHEMA = Type.Tuple(
  [
    Type.Number({ minimum: 0, maximum: 1000 }),
    Type.Number({ minimum: 0, maximum: 1000 }),
    Type.Number({ minimum: 0, maximum: 1000 }),
    Type.Number({ minimum: 0, maximum: 1000 }),
  ],
  { description: "0..1000 归一化框选 [x1, y1, x2, y2]" },
);

/** 注册 video_measure_motion 只读定量测轨工具。 */
export function createVideoMeasureExtension(deps: VideoMeasureExtDeps): ExtensionFactory {
  const attachmentsDir = join(deps.sessionRoot, "attachments");

  const measureTool = defineTool({
    name: "video_measure_motion",
    label: "定量测量参考视频运动轨与相位滞后",
    description:
      "对参考视频中指定 ROI 执行灰度梯度 NCC 跟踪（flow_xy）或边缘跨度测量（span_x/span_y），输出归一化反转点 reversals、主导周期 dominantCycleSec 与相对首 ROI 的相位滞后 lagSec，可直接传给 l2d_motion_ops(action='generate_organic_curve')。",
    parameters: Type.Object(
      {
        video_id: Type.Optional(Type.String({ description: "可选：参考视频 video_id；省略则自动取会话最新上传视频" })),
        sample_fps: Type.Optional(Type.Number({ minimum: 5, maximum: 30, description: "采样帧率（默认 12）" })),
        max_frames: Type.Optional(Type.Integer({ minimum: 12, maximum: 360, description: "最多采样帧数（默认 180）" })),
        rois: Type.Array(
          Type.Object({
            id: Type.String({ minLength: 1, description: "轨道标识（如 upper_wing_l / hair_tip）" }),
            bbox_1000: BBOX_1000_SCHEMA,
            mode: Type.Union([
              Type.Literal("span_x"),
              Type.Literal("span_y"),
              Type.Literal("flow_xy"),
            ]),
          }),
          { minItems: 1, maxItems: 8 },
        ),
      },
      { additionalProperties: false },
    ),
    async execute(_id, params) {
      const resolved = await resolveOptionalSessionVideo(attachmentsDir, params.video_id);
      if (!resolved) {
        throw new Error(
          params.video_id
            ? `未找到指定参考视频: ${params.video_id}`
            : "当前会话暂无已上传的参考视频附件",
        );
      }
      const rois = params.rois.map((r) => ({
        id: r.id,
        bbox1000: r.bbox_1000,
        mode: r.mode as MotionTrackMode,
      }));
      const output = await measureVideoMotion({
        videoPath: resolved.path,
        rois,
        sampleFps: params.sample_fps,
        maxFrames: params.max_frames,
      });
      const payload = {
        ok: true,
        videoId: resolved.meta.videoId,
        ...output,
      };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(payload) }],
        details: payload,
      };
    },
  });

  return (pi) => {
    pi.registerTool(measureTool);
  };
}
