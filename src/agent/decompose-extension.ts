import { stat } from "node:fs/promises";
import { formatPsdInspectResult } from "./psd-inspect-format";
import { defineTool, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { countLeafNodes } from "../decompose/service-helpers";
import type { DecomposeService } from "../decompose/service";
import type {
  CanvasRect,
  DecomposeMotionBudget,
  DecomposePartSpec,
  DecomposePlan,
  ExpandedMeshSyncNotice,
  PartDeformMode,
} from "../decompose/types";
import { registerDecomposePipelineTools } from "./decompose-pipeline-tools";
import { registerDecomposePixelTools } from "./decompose-pixel-tools";
import { registerDecomposeRefineTools } from "./decompose-refine-tools";
import { registerDecomposeScriptTool } from "./decompose-script-tool";
import type { MaskStroke } from "../inpaint/raster-ops";
import { isPngBytes, type PsdDocEditOp } from "../psd-doc";

export interface PublishToEngineDetailedResult {
  psdPath: string;
  expandedMeshes?: ExpandedMeshSyncNotice[];
}

export interface DecomposeExtDeps {
  sessionId: string;
  service: DecomposeService;
  onPublishToEngine(
    sessionId: string,
    materializedPsdPath: string,
  ): Promise<string | PublishToEngineDetailedResult | void>;
}

export type DecomposeExtensionOptions = DecomposeExtDeps;

import {
  DEFORM_MODE_SCHEMA,
  ensureInitialized,
  FACING_SCHEMA,
  loadBatchPreviewImages,
  loadResizedPngBase64,
  MASK_STROKE_SCHEMA,
  MOTION_BUDGET_SCHEMA,
  PART_KIND_SCHEMA,
  PART_STATUS_SCHEMA,
  QUALITY_SCHEMA,
  RECT_SCHEMA,
} from "./decompose-extension-schemas";

/**
 * 引擎无关的拆图与编辑态 PSD 工具扩展：
 * 同时挂载到 Live2D 与 Spine 会话中，统一提供图层树编辑、可逆材质剥离、原位遮挡补底、
 * 透明变体生成、可选 MCP 加速器、视觉 RSI 门禁以及一键发布同步到下游绑定引擎。
 */
/** 判定 joints-audit 问题文本是否构成阻断级硬伤，避免严重缺角/涂抹色块被误降级为提示。 */
export function isBlockingJointAuditIssue(msg: string): boolean {
  if (msg.includes("暗色拼接线") || msg.includes("内衬/补丁碎片层")) return true;
  const flatMatch = /含\s*([\d.]+)%\s*零颗粒平坦几何补丁/.exec(msg);
  if (flatMatch && Number(flatMatch[1]) >= 5.0) return true;
  const notchMatch = /外轮廓存在\s*([\d.]+)px\s*锐利内凹缺角/.exec(msg);
  if (notchMatch && Number(notchMatch[1]) >= 40) return true;
  const razorMatch = /存在\s*([\d.]+)px\s*未羽化轴向硬切直边/.exec(msg);
  if (razorMatch && Number(razorMatch[1]) >= 60) return true;
  return false;
}

/** 解码 base64 或 data URL 为 PNG 字节并校验魔数，拒绝非法或空输入。 */
function decodePngBase64(raw: string, opName: string): Uint8Array {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error(`${opName}: pixels_base64 不能为空`);
  const payload = trimmed.includes(",") ? trimmed.slice(trimmed.indexOf(",") + 1).trim() : trimmed;
  if (!payload) throw new Error(`${opName}: pixels_base64 内容为空`);
  const bytes = new Uint8Array(Buffer.from(payload, "base64"));
  if (bytes.byteLength === 0 || !isPngBytes(bytes)) {
    throw new Error(`${opName}: pixels_base64 不是有效的 PNG 字节数据`);
  }
  return bytes;
}

/** 从磁盘读取 PNG 文件字节，路径不存在、非普通文件或非 PNG 时显式报错。 */
async function readPngFile(filePath: string, opName: string): Promise<Uint8Array> {
  const trimmed = filePath.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error(`${opName}: file_path 非法或为空`);
  }
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(trimmed);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    throw new Error(`${opName}: 无法访问 file_path「${trimmed}」${code ? ` (${code})` : ""}`);
  }
  if (!info.isFile()) {
    throw new Error(`${opName}: file_path「${trimmed}」不是普通文件`);
  }
  const bytes = new Uint8Array(await Bun.file(trimmed).bytes());
  if (bytes.byteLength === 0 || !isPngBytes(bytes)) {
    throw new Error(`${opName}: file_path「${trimmed}」不是有效的 PNG 文件`);
  }
  return bytes;
}

/** 将 MCP 编辑算子中的 file_path / pixels_base64 转换为与 HTTP routes.ts 一致的 Uint8Array PNG 载荷。 */
async function normalizePsdEditOps(rawOps: Array<Record<string, unknown>>): Promise<PsdDocEditOp[]> {
  const out: PsdDocEditOp[] = [];
  for (let i = 0; i < rawOps.length; i++) {
    const raw = rawOps[i]!;
    const opName = String(raw.op ?? "");
    if (opName !== "add_layer" && opName !== "replace_layer_pixels") {
      out.push(raw as unknown as PsdDocEditOp);
      continue;
    }
    const label = `ops[${i}](${opName})`;
    const hasFilePath = typeof raw.file_path === "string";
    const hasBase64 = typeof raw.pixels_base64 === "string";
    if (hasFilePath === hasBase64) {
      throw new Error(`${label}: 必须且只能提供 file_path 或 pixels_base64 之一`);
    }
    if (typeof raw.left !== "number" || !Number.isInteger(raw.left) || typeof raw.top !== "number" || !Number.isInteger(raw.top)) {
      throw new Error(`${label}: left 与 top 必须是整数`);
    }
    if (opName === "add_layer" && (typeof raw.name !== "string" || !raw.name.trim())) {
      throw new Error(`${label}: add_layer 必须提供非空 name`);
    }
    if (opName === "replace_layer_pixels" && (typeof raw.lyid !== "number" || !Number.isInteger(raw.lyid) || raw.lyid < 1)) {
      throw new Error(`${label}: replace_layer_pixels 必须提供正整数 lyid`);
    }
    const pixels = hasFilePath
      ? await readPngFile(raw.file_path as string, label)
      : decodePngBase64(raw.pixels_base64 as string, label);
    const { file_path: _fp, pixels_base64: _b64, ...rest } = raw;
    out.push({ ...rest, op: opName, pixels } as unknown as PsdDocEditOp);
  }
  return out;
}

export function createDecomposeExtension(deps: DecomposeExtDeps): ExtensionFactory {
  const { sessionId, service, onPublishToEngine } = deps;

  const inspectTool = defineTool({
    name: "psd_inspect",
    label: "查看编辑态 PSD 与拆图状态",
    description:
      "查看当前会话编辑态 PSD 的画布尺寸、修订历史、图层树（默认 compact=true 精简输出防止上下文膨胀，可传 lyids 精确筛选或 compact=false 查看全量）。传入 init=true 可在尚未初始化时自动从源素材初始化。",
    parameters: Type.Object({
      init: Type.Optional(Type.Boolean({ description: "为 true 且尚未初始化时自动从源 PSD/PNG 建立编辑态文档" })),
      compact: Type.Optional(Type.Boolean({ description: "默认 true：输出精简字段并截断超长图层列表；false 返回完整 JSON" })),
      lyids: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), { description: "可选：仅查看指定 lyid 节点详情" })),
      maxLayers: Type.Optional(Type.Integer({ minimum: 1, maximum: 500, description: "compact 模式最多返回节点数（默认 120）" })),
    }),
    async execute(_id, params) {
      const state = params.init ? await service.init() : await service.inspect();
      const text = formatPsdInspectResult(state as unknown as Record<string, unknown>, {
        compact: params.compact,
        lyids: params.lyids,
        maxLayers: params.maxLayers,
      });
      return {
        content: [{ type: "text" as const, text }],
        details: {
          initialized: state.initialized,
          revId: state.revId,
          isFlatSingleLayer: state.isFlatSingleLayer,
        },
      };
    },
  });

  const editDocTool = defineTool({
    name: "psd_edit_doc",
    label: "原子编辑 PSD 图层树与像素结构",
    description:
      "在编辑态 PSD 上按序执行一组可组合算子并生成新不可变修订。支持算子：add_layer、replace_layer_pixels（二者需且仅需传 file_path 或 pixels_base64 之一，且须为合法 PNG）、rename_node、set_layer_props、move_nodes、create_group、duplicate_layer、delete_nodes、split_connected、split_polygon、merge_layers、flatten_group、flip_canvas_horizontal（整画布与全部图层水平镜像翻转）。所有节点均按稳定正整数 lyid 引用。",
    parameters: Type.Object({
      ops: Type.Array(
        Type.Object(
          {
            op: Type.Union([
              Type.Literal("add_layer"),
              Type.Literal("replace_layer_pixels"),
              Type.Literal("rename_node"),
              Type.Literal("set_layer_props"),
              Type.Literal("move_nodes"),
              Type.Literal("create_group"),
              Type.Literal("duplicate_layer"),
              Type.Literal("delete_nodes"),
              Type.Literal("split_connected"),
              Type.Literal("split_polygon"),
              Type.Literal("merge_layers"),
              Type.Literal("flatten_group"),
              Type.Literal("flip_canvas_horizontal"),
            ]),
            file_path: Type.Optional(Type.String({ description: "add_layer / replace_layer_pixels 可选：本地 PNG 文件路径" })),
            pixels_base64: Type.Optional(Type.String({ description: "add_layer / replace_layer_pixels 可选：PNG base64 或 data URL" })),
            lyid: Type.Optional(Type.Integer({ minimum: 1 })),
            lyids: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }))),
            groupLyid: Type.Optional(Type.Integer({ minimum: 1 })),
            targetGroupLyid: Type.Optional(Type.Union([Type.Integer({ minimum: 1 }), Type.Null()])),
            parentGroupLyid: Type.Optional(Type.Union([Type.Integer({ minimum: 1 }), Type.Null()])),
            index: Type.Optional(Type.Integer({ minimum: 0 })),
            name: Type.Optional(Type.String()),
            newName: Type.Optional(Type.String()),
            groupName: Type.Optional(Type.String()),
            partName: Type.Optional(Type.String()),
            remainderName: Type.Optional(Type.String()),
            polygon: Type.Optional(Type.Array(Type.Array(Type.Number(), { minItems: 2, maxItems: 2 }))),
            overlapPx: Type.Optional(Type.Integer({ minimum: 0, maximum: 64 })),
            minPixels: Type.Optional(Type.Integer({ minimum: 1 })),
            keepChildren: Type.Optional(Type.Boolean()),
            opacity: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
            blendMode: Type.Optional(Type.String()),
            clipping: Type.Optional(Type.Boolean()),
            hidden: Type.Optional(Type.Boolean()),
            left: Type.Optional(Type.Integer()),
            top: Type.Optional(Type.Integer()),
            tags: Type.Optional(Type.Array(Type.String())),
            variantRole: Type.Optional(
              Type.Union([
                Type.Literal("base"),
                Type.Literal("variant"),
                Type.Literal("prop"),
                Type.Literal("reference"),
              ]),
            ),
          },
          { additionalProperties: false },
        ),
        { minItems: 1 },
      ),
      summary: Type.String({ minLength: 1, description: "本次修订的简明中文摘要" }),
    }),
    async execute(_id, params) {
      await ensureInitialized(service);
      const ops = await normalizePsdEditOps(params.ops as unknown as Array<Record<string, unknown>>);
      const res = await service.applyPsdOps(ops, params.summary);
      const text = JSON.stringify(
        {
          revId: res.revId,
          layerCount: res.state.layers.length,
          isFlatSingleLayer: res.state.isFlatSingleLayer,
          layers: res.state.layers,
        },
        null,
        2,
      );
      return { content: [{ type: "text" as const, text }], details: { revId: res.revId } };
    },
  });

  const checkoutTool = defineTool({
    name: "psd_checkout",
    label: "回滚或切换编辑态 PSD 修订",
    description: "无损切换编辑态 PSD 的 HEAD 至任意历史修订 rev-XXXX（不会删除后续历史）。",
    parameters: Type.Object({
      rev_id: Type.String({ description: "目标修订号，例如 rev-0001" }),
    }),
    async execute(_id, params) {
      const res = await service.checkout(params.rev_id);
      const text = `已无损切换至修订 ${res.revId}，当前顶层节点数：${res.state.layers.length}。`;
      return { content: [{ type: "text" as const, text }], details: { revId: res.revId } };
    },
  });

  const diffTool = defineTool({
    name: "psd_diff",
    label: "对比两次编辑态 PSD 修订差异",
    description: "返回两次修订之间新增、删除、修改像素、修改属性及移动位置的节点 lyid 清单。",
    parameters: Type.Object({
      from_rev_id: Type.String({ description: "起始修订号，例如 rev-0001" }),
      to_rev_id: Type.String({ description: "目标修订号，例如 rev-0003" }),
    }),
    async execute(_id, params) {
      const diff = await service.diff(params.from_rev_id, params.to_rev_id);
      return { content: [{ type: "text" as const, text: JSON.stringify(diff, null, 2) }], details: diff };
    },
  });

  const planTool = defineTool({
    name: "decompose_plan",
    label: "制定或更新角色拆图与动作建模预算规划",
    description:
      "登记角色画风描述、原始/目标朝向、动作驱动建模预算（motion_budget：来自参考视频的头摆角/摆臂角/步幅角/躯干前倾与每个部件 max_swing_deg / tuck_margin_px / deform_mode）及部件拆层清单。拓扑与预算铁律：1) 先按参考视频动作包络定预算再拆图，严禁新增「羽衬/内衬/补丁」独立碎片层，腹部等被衣摆遮挡的躯干须向上补成完整连续实体；2) 严格遵循物理前后 Z 序（高领领口须在头颈前方、袖口遮住翼根）；3) 严禁用 duplicate_layer + merge_layers 平移拼腿制造双黑线。",
    parameters: Type.Object({
      character_desc: Type.String({ minLength: 1, description: "角色视觉与画风特征描述（如蜡笔手绘质感、粗轮廓线、配色）" }),
      facing: FACING_SCHEMA,
      target_facing: Type.Optional(FACING_SCHEMA),
      motion_budget: Type.Optional(MOTION_BUDGET_SCHEMA),
      parts: Type.Array(
        Type.Object({
          id: Type.String({ minLength: 1 }),
          zh_name: Type.String({ minLength: 1 }),
          group: Type.Optional(Type.String()),
          z_order: Type.Integer(),
          kind: PART_KIND_SCHEMA,
          status: PART_STATUS_SCHEMA,
          lyid: Type.Optional(Type.Integer({ minimum: 1 })),
          occlusion_behind: Type.Array(Type.String()),
          notes: Type.Optional(Type.String()),
          reference_image_id: Type.Optional(Type.String()),
          reference_crop: Type.Optional(RECT_SCHEMA),
          max_swing_deg: Type.Optional(Type.Number({ minimum: 0, maximum: 180 })),
          tuck_margin_px: Type.Optional(Type.Number({ minimum: 0, maximum: 120 })),
          deform_mode: Type.Optional(DEFORM_MODE_SCHEMA),
        }),
      ),
    }),
    async execute(_id, params) {
      const parts: DecomposePartSpec[] = params.parts.map((pt) => ({
        id: pt.id,
        zhName: pt.zh_name,
        ...(pt.group ? { group: pt.group } : {}),
        zOrder: pt.z_order,
        kind: pt.kind,
        status: pt.status,
        ...(pt.lyid !== undefined ? { lyid: pt.lyid } : {}),
        occlusionBehind: pt.occlusion_behind,
        ...(pt.notes ? { notes: pt.notes } : {}),
        ...(pt.reference_image_id ? { referenceImageId: pt.reference_image_id } : {}),
        ...(pt.reference_crop ? { referenceCrop: pt.reference_crop } : {}),
        ...(pt.max_swing_deg !== undefined ? { maxSwingDeg: pt.max_swing_deg } : {}),
        ...(pt.tuck_margin_px !== undefined ? { tuckMarginPx: pt.tuck_margin_px } : {}),
        ...(pt.deform_mode ? { deformMode: pt.deform_mode as PartDeformMode } : {}),
      }));
      const mb = params.motion_budget;
      const motionBudget: DecomposeMotionBudget | undefined = mb
        ? {
            ...(mb.source_video_id ? { sourceVideoId: mb.source_video_id } : {}),
            ...(mb.target_action_summary ? { targetActionSummary: mb.target_action_summary } : {}),
            ...(mb.head_tilt_deg !== undefined ? { headTiltDeg: mb.head_tilt_deg } : {}),
            ...(mb.arm_swing_deg !== undefined ? { armSwingDeg: mb.arm_swing_deg } : {}),
            ...(mb.leg_stride_deg !== undefined ? { legStrideDeg: mb.leg_stride_deg } : {}),
            ...(mb.torso_lean_deg !== undefined ? { torsoLeanDeg: mb.torso_lean_deg } : {}),
          }
        : undefined;
      const plan: DecomposePlan = {
        version: 1,
        characterDesc: params.character_desc,
        facing: params.facing,
        ...(params.target_facing ? { targetFacing: params.target_facing } : {}),
        ...(motionBudget ? { motionBudget } : {}),
        parts,
      };
      const state = await service.setPlan(plan);
      const msg = `已保存拆图规划（共 ${parts.length} 个部件，朝向 ${plan.facing}${plan.targetFacing ? ` -> ${plan.targetFacing}` : ""}）。`;
      return { content: [{ type: "text" as const, text: msg }], details: { partCount: state.plan?.parts.length ?? 0 } };
    },
  });

  const peelTool = defineTool({
    name: "decompose_peel_part",
    label: "材质级剥离前景部件候选",
    description:
      "从目标图层中剥离指定前景部件（如刘海、手臂、头饰、尾巴），产出独立前景 part 与修补底图 base（选区外零漂移）。支持 bbox_1000（[x1, y1, x2, y2]，0..1000 归一化坐标，与 region_rect 互斥）直接定位目标部件；无外部 GPU 时可配合内置 Nano Banana/GPT Image 逐件自主拆层。采纳前务必目视检查 cand-*-part.png。",
    parameters: Type.Object({
      target_lyid: Type.Integer({ minimum: 1, description: "被剥离的源图层 lyid" }),
      part_name: Type.String({ minLength: 1, description: "剥离出的新前景图层规范中文名" }),
      group_name: Type.Optional(Type.String({ description: "可选目标分组名" })),
      prompt: Type.String({ minLength: 1, description: "描述要剥离的前景部件以及其背后应露出的底图结构" }),
      mask_strokes: Type.Optional(Type.Array(MASK_STROKE_SCHEMA)),
      region_rect: Type.Optional(RECT_SCHEMA),
      bbox_1000: Type.Optional(
        Type.Tuple(
          [
            Type.Number({ minimum: 0, maximum: 1000 }),
            Type.Number({ minimum: 0, maximum: 1000 }),
            Type.Number({ minimum: 0, maximum: 1000 }),
            Type.Number({ minimum: 0, maximum: 1000 }),
          ],
          { description: "0..1000 归一化边界框 [x1, y1, x2, y2]（与 region_rect 互斥）" },
        ),
      ),
      keep_seeds: Type.Optional(Type.Array(Type.Array(Type.Number(), { minItems: 2, maxItems: 2 }))),
      reference_image_id: Type.Optional(Type.String({ description: "可选会话参考图 ID（来自对话附件或 session_images_list）" })),
      reference_crop: Type.Optional(RECT_SCHEMA),
      candidate_count: Type.Optional(Type.Integer({ minimum: 1, maximum: 4 })),
      quality: QUALITY_SCHEMA,
      dilate_px: Type.Optional(Type.Integer({ minimum: 0, maximum: 64, description: "去底遮罩外扩半径（0..64，默认 6）" })),
      feather_px: Type.Optional(Type.Integer({ minimum: 0, maximum: 32, description: "去底遮罩羽化半径（0..32，默认 4）" })),
    }),
    async execute(_id, params, signal) {
      await ensureInitialized(service);
      const seeds = params.keep_seeds?.map((pt) => [pt[0]!, pt[1]!] as [number, number]);
      const res = await service.peelPart(
        {
          targetLyid: params.target_lyid,
          partName: params.part_name,
          groupName: params.group_name,
          prompt: params.prompt,
          maskStrokes: params.mask_strokes as MaskStroke[] | undefined,
          regionRect: params.region_rect as CanvasRect | undefined,
          bbox1000: params.bbox_1000,
          keepSeeds: seeds,
          referenceImageId: params.reference_image_id,
          referenceCrop: params.reference_crop as CanvasRect | undefined,
          candidateCount: params.candidate_count,
          quality: params.quality,
          dilatePx: params.dilate_px,
          featherPx: params.feather_px,
        },
        signal,
      );
      const imgs = await loadBatchPreviewImages(service, res.batch.batchId, res.batch.candidates.length);
      const summary = [
        `已生成材质剥离候选批次 ${res.batch.batchId}（部件「${res.batch.name}」，共 ${res.batch.candidates.length} 张候选）：`,
        ...res.batch.candidates.map((c) => `- 候选 #${c.index}: ${JSON.stringify(c.metrics ?? {})}`),
        "请仔细核对下方预览与 cand-*-part.png（确认浅色/白色部件无内部镂空及撕裂残留）后调用 decompose_apply_candidate 采纳。",
      ].join("\n");
      return {
        content: [{ type: "text" as const, text: summary }, ...imgs],
        details: { batchId: res.batch.batchId, candidateCount: res.batch.candidates.length },
      };
    },
  });

  const inpaintTool = defineTool({
    name: "decompose_inpaint_layer",
    label: "生成遮挡底层原位补全候选",
    description:
      '为被遮挡底层生成动作级激进补全候选（保留原 lyid，且 context 自动与 target 1:1 同尺度对齐）。大遮挡层（如完整腹部/毛衣）请同时传 occluder_lyids + roi_rect：系统会自动只取交集局部遮挡带（不误伤整层）、自动剥除紧贴切口的邻层黑描边（strip_cut_outline_px），并向遮挡区与透明外部延伸 25-45px（推荐 dilate_px: 14~28、feather_px: 4~8、match_grain: true、quality: "high"）。',
    parameters: Type.Object({
      target_lyid: Type.Integer({ minimum: 1 }),
      occluder_lyids: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }))),
      mask_strokes: Type.Optional(Type.Array(MASK_STROKE_SCHEMA)),
      roi_rect: Type.Optional(RECT_SCHEMA),
      prompt: Type.String({ minLength: 1 }),
      reference_image_id: Type.Optional(Type.String()),
      reference_crop: Type.Optional(RECT_SCHEMA),
      candidate_count: Type.Optional(Type.Integer({ minimum: 1, maximum: 4 })),
      quality: QUALITY_SCHEMA,
      dilate_px: Type.Optional(
        Type.Integer({ minimum: 0, maximum: 64, description: "遮罩外扩像素（0..64；关节补底推荐 14~28）" }),
      ),
      feather_px: Type.Optional(
        Type.Integer({ minimum: 0, maximum: 32, description: "遮罩羽化像素（0..32；关节补底推荐 4~8）" }),
      ),
      bleed_depth: Type.Optional(Type.Integer({ minimum: 0, maximum: 64, description: "边缘溢色扩展深度（0..64，默认 24）" })),
      strip_cut_outline_px: Type.Optional(
        Type.Integer({ minimum: 0, maximum: 24, description: "切口邻层暗色描边向内清除半径（0..24；传入 occluder/dilate 时默认自动取 min(dilate_px, 10)）" }),
      ),
      match_grain: Type.Optional(Type.Boolean({ description: "为 true 时对补全遮罩区自动应用手绘颗粒与 CIE Lab 色温对齐（自动避开外描边）" })),
      grain_ref_lyid: Type.Optional(Type.Integer({ minimum: 1, description: "颗粒参考图层 lyid；省略时从目标图层自身内部采样" })),
    }),
    async execute(_id, params, signal) {
      await ensureInitialized(service);
      const res = await service.inpaintLayer(
        {
          targetLyid: params.target_lyid,
          occluderLyids: params.occluder_lyids,
          maskStrokes: params.mask_strokes as MaskStroke[] | undefined,
          roiRect: params.roi_rect as CanvasRect | undefined,
          prompt: params.prompt,
          referenceImageId: params.reference_image_id,
          referenceCrop: params.reference_crop as CanvasRect | undefined,
          candidateCount: params.candidate_count,
          quality: params.quality,
          dilatePx: params.dilate_px,
          featherPx: params.feather_px,
          bleedDepth: params.bleed_depth,
          stripCutOutlinePx: params.strip_cut_outline_px,
          matchGrain: params.match_grain,
          grainRefLyid: params.grain_ref_lyid,
        },
        signal,
      );
      const imgs = await loadBatchPreviewImages(service, res.batch.batchId, res.batch.candidates.length);
      const summary = `已生成原位补底候选批次 ${res.batch.batchId}（目标 lyid=${params.target_lyid}，共 ${res.batch.candidates.length} 张候选），请目视挑选后调用 decompose_apply_candidate 采纳。`;
      return {
        content: [{ type: "text" as const, text: summary }, ...imgs],
        details: { batchId: res.batch.batchId, candidateCount: res.batch.candidates.length },
      };
    },
  });

  const variantTool = defineTool({
    name: "decompose_generate_variant",
    label: "生成透明底变体或道具候选",
    description:
      "在指定画布 ROI 内生成透明底独立替换部件（variant，如闭眼/笑眼/张嘴/动作手势）或道具层（prop，如悬浮灯泡/特效），支持引用参考图精确局部裁剪；采纳时默认作为隐藏变体层写入 PSD。",
    parameters: Type.Object({
      name: Type.String({ minLength: 1, description: "新变体或道具图层规范中文名" }),
      variant_role: Type.Union([Type.Literal("variant"), Type.Literal("prop")]),
      roi_rect: RECT_SCHEMA,
      prompt: Type.String({ minLength: 1 }),
      context_lyids: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }))),
      reference_image_id: Type.Optional(Type.String()),
      reference_crop: Type.Optional(RECT_SCHEMA),
      candidate_count: Type.Optional(Type.Integer({ minimum: 1, maximum: 4 })),
      quality: QUALITY_SCHEMA,
    }),
    async execute(_id, params, signal) {
      await ensureInitialized(service);
      const res = await service.generateVariant(
        {
          name: params.name,
          variantRole: params.variant_role,
          roiRect: params.roi_rect as CanvasRect,
          prompt: params.prompt,
          contextLyids: params.context_lyids,
          referenceImageId: params.reference_image_id,
          referenceCrop: params.reference_crop as CanvasRect | undefined,
          candidateCount: params.candidate_count,
          quality: params.quality,
        },
        signal,
      );
      const imgs = await loadBatchPreviewImages(service, res.batch.batchId, res.batch.candidates.length);
      const summary = `已生成${params.variant_role === "prop" ? "道具" : "变体"}候选批次 ${res.batch.batchId}（名称「${params.name}」，共 ${res.batch.candidates.length} 张候选），请目视确认轮廓与画风一致后调用 decompose_apply_candidate 采纳。`;
      return {
        content: [{ type: "text" as const, text: summary }, ...imgs],
        details: { batchId: res.batch.batchId, candidateCount: res.batch.candidates.length },
      };
    },
  });

  const accelerateHealthTool = defineTool({
    name: "decompose_accelerators_health",
    label: "检查外部 MCP 拆图加速器与生图网关可达性",
    description:
      "轻量探测生图拆层网关（imageProvider，如 Nano Banana / gemini-interactions，优先使用）、可选外部异步拆图 MCP 加速器（如 ming-image，默认禁用）与本地沙箱运行时（sandbox，供 decompose_run_script 使用）的脱敏可达性与依赖状态。",
    parameters: Type.Object({}),
    async execute() {
      const [accelerators, imageProvider] = await Promise.all([
        service.checkAcceleratorsHealth(),
        service.checkImageProviderHealth(),
      ]);
      const sandbox = service.getSandboxHealth();
      const payload = { accelerators, imageProvider, sandbox };
      const text = JSON.stringify(payload, null, 2);
      return { content: [{ type: "text" as const, text }], details: payload };
    },
  });

  const applyCandidateTool = defineTool({
    name: "decompose_apply_candidate",
    label: "采纳拆图/补底/变体候选写入 PSD",
    description:
      "将候选批次中选定的 candidate_index 原子提交到编辑态 PSD（peel 替换底图并叠加前景；inpaint 原位替换保持 lyid 不变；variant 新增隐藏变体层）。",
    parameters: Type.Object({
      batch_id: Type.String({ minLength: 1 }),
      candidate_index: Type.Integer({ minimum: 0 }),
      parent_group_lyid: Type.Optional(Type.Union([Type.Integer({ minimum: 1 }), Type.Null()])),
      hidden: Type.Optional(Type.Boolean()),
      tags: Type.Optional(Type.Array(Type.String())),
    }),
    async execute(_id, params) {
      const res = await service.applyBatch({
        batchId: params.batch_id,
        candidateIndex: params.candidate_index,
        parentGroupLyid: params.parent_group_lyid,
        hidden: params.hidden,
        tags: params.tags,
      });
      const text = `已采纳批次 ${params.batch_id} 的候选 #${params.candidate_index} 并提交至修订 ${res.revId}。`;
      return { content: [{ type: "text" as const, text }], details: { revId: res.revId } };
    },
  });

  const verifyRsiTool = defineTool({
    name: "decompose_verify_rsi",
    label: "执行拆图 RSI 视觉自检门禁",
    description:
      "渲染当前可见非变体图层合成还原图、5x 原图差分热图（diff.png）、明暗双棋盘格杂边图（checker.png）、4 列全图层接触表（contact.png）以及 1:1 可动结构/关节完整性审视图（joints-audit.png），返回量化指标并内联附带 diff.png、contact.png 与 joints-audit.png（可选 include_checker=true 附带 checker.png）供你直接目视验收；发布到 Spine/Live2D 前必须先审阅 joints-audit.png。",
    parameters: Type.Object({
      reset_baseline: Type.Optional(
        Type.Boolean({
          description: "多造型/含背景 PSD 筛选完目标造型后设为 true，将当前 HEAD 锁定为后续拆层的新 RSI 对比基准，避免继续与未筛选的全量 rev-0001 差分报错",
        }),
      ),
      include_checker: Type.Optional(
        Type.Boolean({ description: "是否同时内联返回明暗双棋盘格杂边检查图 checker.png" }),
      ),
    }),
    async execute(_id, params) {
      await ensureInitialized(service);
      const { rsi, state } = await service.verifyRsi({ resetBaseline: params.reset_baseline === true });
      const diffPath = service.resolveRsiArtifactPath(rsi.revId, "diff.png");
      const contactPath = service.resolveRsiArtifactPath(rsi.revId, "contact.png");
      const hasJointsAudit = Boolean(rsi.jointsAudit && rsi.jointsAudit.partCount > 0);
      const [diffB64, contactB64, jointsB64, checkerB64] = await Promise.all([
        loadResizedPngBase64(diffPath),
        loadResizedPngBase64(contactPath),
        hasJointsAudit
          ? loadResizedPngBase64(service.resolveRsiArtifactPath(rsi.revId, "joints-audit.png"))
          : Promise.resolve(null),
        params.include_checker
          ? loadResizedPngBase64(service.resolveRsiArtifactPath(rsi.revId, "checker.png"))
          : Promise.resolve(null),
      ]);
      const auditIssues = rsi.jointsAudit?.issues ?? [];
      const blockingAuditIssues = auditIssues.filter(isBlockingJointAuditIssue);
      const blockingSet = new Set(blockingAuditIssues);
      const advisoryAuditIssues = auditIssues.filter((msg) => !blockingSet.has(msg));
      const auditLines =
        rsi.jointsAudit && rsi.jointsAudit.partCount > 0
          ? [
              `- 关节独立完整性审计 (${rsi.jointsAudit.partCount} 个可动部件): ${
                rsi.jointsAudit.passed
                  ? "通过 (PASSED)"
                  : blockingAuditIssues.length > 0
                    ? "存在缺陷须检查修复 (ACTION REQUIRED)"
                    : "仅发现轻微形态提示 (ADVISORY)"
              }`,
              ...(blockingAuditIssues.length > 0
                ? [
                    `- ACTION REQUIRED — 检出严重拼接疤/涂抹色块/大缺角/硬切边（发布与建模前必须先调用 decompose_inspect_layer(view="rgba"|"alpha"|"overlap") 放大目检并修补）：\n  - ${blockingAuditIssues.join("\n  - ")}`,
                  ]
                : []),
              ...(advisoryAuditIssues.length > 0
                ? [
                    `- 轻微形态提示（仍建议对关键翅膀/发丝调用 decompose_inspect_layer 确认无涂抹）：\n  - ${advisoryAuditIssues.join("\n  - ")}`,
                  ]
                : []),
            ]
          : [];
      const imageNoteParts = [
        "1) 原图/合成/5x差分热图 (diff.png)",
        "2) 全图层接触表 (contact.png)",
      ];
      if (jointsB64) imageNoteParts.push("3) 1:1 独立可动部件完整性审计图 (joints-audit.png)");
      if (checkerB64) imageNoteParts.push(`${imageNoteParts.length + 1}) 明暗双棋盘格杂边图 (checker.png)`);
      const imageNote = `下方附图依次为：${imageNoteParts.join("；")}。`;
      const baseHint = rsi.baselineRevId ? `，基准 ${rsi.baselineRevId}` : "";
      const l2dLines = rsi.l2dAudit
        ? [
            `- L2D 静态质检: ${rsi.l2dAudit.passed ? "通过 (PASSED)" : "存在缺陷 (ACTION REQUIRED)"}（双影=${rsi.l2dAudit.duplicatePairs.length}、后发=${
              rsi.l2dAudit.rearHair
                ? rsi.l2dAudit.rearHair.blurryFillDetected
                  ? "模糊色块涂抹"
                  : rsi.l2dAudit.rearHair.passed
                    ? "通过"
                    : "有缺口"
                : "未检出"
            }）`,
            ...(rsi.l2dAudit.remediations.length > 0
              ? [`- L2D 修复建议：\n  - ${rsi.l2dAudit.remediations.map((r) => r.summary).join("\n  - ")}`]
              : []),
          ]
        : [];
      const ps = state.latestPoseStress;
      const poseLines =
        !ps || ps.revId !== rsi.revId
          ? [`- 动态压测状态：当前修订 ${rsi.revId} 尚未运行 decompose_pose_stress_rsi，请勿仅凭静态 RMSE 判定可动件完整`]
          : ps.passed
            ? [`- 动态压测状态 (${ps.revId})：通过 (PASSED)`]
            : [
                `- 动态压测状态 (${ps.revId})：失败 (FAILED, tearSlitPixels=${ps.metrics.tearSlitPixels})，严禁通过 psd_checkout 回退旧修订掩盖失败：\n  - ${ps.issues.join("\n  - ")}`,
              ];
      const lines = [
        `RSI 视觉自检结果（修订 ${rsi.revId}${baseHint}）：${rsi.passed ? "通过 (PASSED)" : "待修复 (FAILED)"}`,
        `- compositeRmse: ${rsi.metrics.compositeRmse}`,
        `- maxChannelDiff: ${rsi.metrics.maxChannelDiff}`,
        `- outsideMaskDriftPct: ${rsi.metrics.outsideMaskDriftPct}%`,
        `- alphaHaloPixels: ${rsi.metrics.alphaHaloPixels}`,
        `- 图层总数: ${rsi.metrics.layerCount}（可见 ${rsi.metrics.visibleLayerCount}）`,
        ...(rsi.metrics.emptyLayerLyids.length > 0
          ? [`- 空图层 lyid: ${rsi.metrics.emptyLayerLyids.join(", ")}`]
          : []),
        ...(rsi.issues.length > 0 ? [`- 问题清单：\n  - ${rsi.issues.join("\n  - ")}`] : []),
        ...(!rsi.passed && rsi.issues.some((s) => s.includes("RMSE"))
          ? [
              "- 边界提示：若当前为原生多层 RGBA（如 Nano Banana）或画师已确认的既有分层，外围细发丝/飘羽差异可能抬高静态 RMSE；建模/动画任务勿以此阻断绑骨，亦勿循环多边形手修硬压 RMSE（单轮修图上限 <= 3 轮）。",
            ]
          : []),
        ...auditLines,
        ...l2dLines,
        ...poseLines,
        imageNote,
      ];
      const images: Array<{ type: "image"; data: string; mimeType: string }> = [
        { type: "image" as const, data: diffB64, mimeType: "image/png" },
        { type: "image" as const, data: contactB64, mimeType: "image/png" },
      ];
      if (jointsB64) {
        images.push({ type: "image" as const, data: jointsB64, mimeType: "image/png" });
      }
      if (checkerB64) {
        images.push({ type: "image" as const, data: checkerB64, mimeType: "image/png" });
      }
      return {
        content: [{ type: "text" as const, text: lines.join("\n") }, ...images],
        details: {
          revId: rsi.revId,
          passed: rsi.passed,
          metrics: rsi.metrics,
          issues: rsi.issues,
          ...(rsi.jointsAudit ? { jointsAudit: rsi.jointsAudit } : {}),
        },
      };
    },
  });

  const poseStressTool = defineTool({
    name: "decompose_pose_stress_rsi",
    label: "执行 4 面板极端姿态压测门禁",
    description:
      "对当前编辑态 PSD 全量图层（含隐藏表情变体与道具）执行 4 面板极端姿态压测；若 decompose_plan 已设置 motion_budget 则按视频预算的头摆/摆臂/双腿双向步幅动态加压（默认头 +20°、高举 +105°/差动袖摆、腿 ±22° 双向迈步），检测颈/肩/髋透明撕裂缝、暴露暗切边与五官残影，并内联附带 pose-stress.png。",
    parameters: Type.Object({
      max_seam_slit_pixels: Type.Optional(Type.Integer({ minimum: 0, description: "允许的单关节最大撕裂缝像素阈值（默认 8）" })),
    }),
    async execute(_id, params) {
      const { stressRsi } = await service.runPoseStressRsi({
        maxSeamSlitPixels: params.max_seam_slit_pixels,
      });
      const stressPath = service.resolveRsiArtifactPath(stressRsi.revId, "pose-stress.png");
      const stressB64 = await loadResizedPngBase64(stressPath);
      const m = stressRsi.metrics;
      const lines = [
        `4 面板姿态压测结果（修订 ${stressRsi.revId}）：${stressRsi.passed ? "通过 (PASSED)" : "发现接缝/残影风险 (FAILED)"}`,
        `- tearSlitPixels: ${m.tearSlitPixels}（颈=${m.headGapPixels}, 肩=${m.shoulderGapPixels}, 髋=${m.hipGapPixels}）`,
        `- expressionsTested: ${m.expressionsTested}`,
        ...(stressRsi.issues.length > 0 ? [`- 问题清单：\n  - ${stressRsi.issues.join("\n  - ")}`] : []),
        "下方附图为 4 面板极端姿态压测图（pose-stress.png，品红高亮处为透明撕裂缝，琥珀色高亮处为外轮廓开放缺角）。",
      ];
      return {
        content: [
          { type: "text" as const, text: lines.join("\n") },
          { type: "image" as const, data: stressB64, mimeType: "image/png" },
        ],
        details: {
          revId: stressRsi.revId,
          passed: stressRsi.passed,
          metrics: m,
          issues: stressRsi.issues,
          artifactUrl: stressRsi.artifactUrl,
        },
      };
    },
  });

  const publishTool = defineTool({
    name: "decompose_publish",
    label: "发布分层 PSD 到当前绑定引擎",
    description:
      "将编辑态 PSD 当前 HEAD 物化为标准 8-bit RGBA PSD 文件，并同步到当前会话的 Live2D 或 Spine 工程源 PSD，供后续网格、骨骼与动画绑定使用。",
    parameters: Type.Object({
      allow_single_layer: Type.Optional(
        Type.Boolean({
          description: "是否显式允许在存在多层拆图历史时仍发布单层原画（默认 false，防止误将回退后的 rev-0001 覆盖绑定源 PSD）",
        }),
      ),
    }),
    async execute(_id, params) {
      await ensureInitialized(service);
      const state = await service.inspect();
      let singleLayerWarn = "";
      if (state.isFlatSingleLayer && params.allow_single_layer !== true) {
        const revisions = await service.psdDoc.listRevisions();
        const multiLayerRevs = revisions.filter((rev) => countLeafNodes(rev.manifest.nodes) > 1);
        if (multiLayerRevs.length > 0) {
          const revSummary = multiLayerRevs
            .map((r) => `${r.revId} (${countLeafNodes(r.manifest.nodes)} 层: ${r.summary})`)
            .join("、");
          throw new Error(
            `拒绝发布单层修订 ${state.revId ?? "当前 HEAD"}：当前文档已有 ${multiLayerRevs.length} 个多层拆图修订（${revSummary}）。请先调用 psd_checkout 切回目标多层修订后再执行 decompose_publish；如确需发布单层底图请显式传入 allow_single_layer=true。`,
          );
        }
        singleLayerWarn = "\n⚠️ 注意：当前发布的修订仍为未拆层单图，后续拆图完成后请再次执行 decompose_publish。";
      }
      const exported = await service.exportPsd();
      const published = await onPublishToEngine(sessionId, exported.outPath);
      const psdPath =
        typeof published === "string"
          ? published || exported.outPath
          : published && typeof published === "object" && typeof published.psdPath === "string" && published.psdPath.length > 0
            ? published.psdPath
            : exported.outPath;
      const expandedMeshes =
        published && typeof published === "object" && Array.isArray(published.expandedMeshes)
          ? published.expandedMeshes
          : [];
      const mb = (exported.bytes / 1048576).toFixed(2);
      const baseText = `已将修订 ${exported.revId} 物化为分层 PSD（${mb} MB，透传 ${exported.passthroughLayers} 层，重编码 ${exported.encodedLayers} 层）并同步至 ${psdPath}。${singleLayerWarn}`;
      const warningText =
        expandedMeshes.length > 0
          ? [
              "",
              `⚠️ 扩边 Mesh 网格裁剪警告：以下 ${expandedMeshes.length} 个已绑定 Mesh 图层尺寸已扩大，但既有网格 hull 仍只覆盖旧包围盒，新补绘的外扩区域在旋转/变形时仍会被旧网格裁剪：`,
              ...expandedMeshes.map((m) => {
                const lyidPart = m.lyid !== undefined ? `, lyid=${m.lyid}` : "";
                return `- slot=${m.slot}, attachment=${m.attachment}, layerId=${m.layerId}${lyidPart} (${m.prevBox.width}x${m.prevBox.height}@${m.prevBox.x},${m.prevBox.y} -> ${m.nextBox.width}x${m.nextBox.height}@${m.nextBox.x},${m.nextBox.y})`;
              }),
              "请立即调用 spine_patch_binding(upsertMeshes) 重建上述图层网格 hull，然后重新执行 spine_render_stress_check / spine_audit_motion_frames 复检。",
            ].join("\n")
          : "";
      const text = `${baseText}${warningText}`;
      return {
        content: [{ type: "text" as const, text }],
        details: {
          revId: exported.revId,
          psdPath,
          bytes: exported.bytes,
          ...(expandedMeshes.length > 0 ? { expandedMeshes } : {}),
        },
      };
    },
  });

  const listImagesTool = defineTool({
    name: "session_images_list",
    label: "查看当前会话参考图附件列表",
    description:
      "列出当前会话已落盘的全部画师参考图（含 image_id 与精确像素尺寸 width/height），供拆图、补底与变体生成工具通过 reference_image_id 和 reference_crop 精确引用。",
    parameters: Type.Object({}),
    async execute() {
      const list = await service.images.listImages();
      const text =
        list.length === 0
          ? "当前会话暂无已保存的参考图附件。"
          : JSON.stringify(
              list.map((m) => ({
                image_id: m.id,
                filename: m.filename,
                width: m.width,
                height: m.height,
                created_at: m.createdAt,
              })),
              null,
              2,
            );
      return { content: [{ type: "text" as const, text }], details: { count: list.length } };
    },
  });

  const batchInpaintTool = defineTool({
    name: "decompose_batch_inpaint_layers",
    label: "并发批量生成遮挡底层补全并原子提交",
    description:
      "针对多处高遮挡底层（1..6 个不重复 target_lyid）一次并发调用生图补底（内置 Occluder-Lock），默认按乐观并发校验将全部成功项原子提交为 1 条不可变修订，彻底消除逐个串行补底与多轮手动催促。",
    parameters: Type.Object({
      items: Type.Array(
        Type.Object({
          target_lyid: Type.Integer({ minimum: 1 }),
          occluder_lyids: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }))),
          mask_strokes: Type.Optional(Type.Array(MASK_STROKE_SCHEMA)),
          roi_rect: Type.Optional(RECT_SCHEMA),
          prompt: Type.String({ minLength: 1 }),
          reference_image_id: Type.Optional(Type.String()),
          reference_crop: Type.Optional(RECT_SCHEMA),
          quality: QUALITY_SCHEMA,
          dilate_px: Type.Optional(Type.Integer({ minimum: 0, maximum: 64 })),
          feather_px: Type.Optional(Type.Integer({ minimum: 0, maximum: 32 })),
          bleed_depth: Type.Optional(Type.Integer({ minimum: 0, maximum: 64 })),
          strip_cut_outline_px: Type.Optional(Type.Integer({ minimum: 0, maximum: 24 })),
          match_grain: Type.Optional(Type.Boolean()),
          grain_ref_lyid: Type.Optional(Type.Integer({ minimum: 1 })),
        }),
        { minItems: 1, maxItems: 6 },
      ),
      auto_apply: Type.Optional(Type.Boolean({ description: "默认 true：成功项原子提交为 1 条新修订" })),
      concurrency: Type.Optional(Type.Integer({ minimum: 1, maximum: 6, description: "并发上限（默认 4，最大 6）" })),
      summary: Type.Optional(Type.String({ description: "提交修订摘要" })),
    }),
    async execute(_id, params, signal) {
      await ensureInitialized(service);
      const res = await service.batchInpaintLayers(
        {
          items: params.items.map((it) => ({
            targetLyid: it.target_lyid,
            occluderLyids: it.occluder_lyids,
            maskStrokes: it.mask_strokes as MaskStroke[] | undefined,
            roiRect: it.roi_rect as CanvasRect | undefined,
            prompt: it.prompt,
            referenceImageId: it.reference_image_id,
            referenceCrop: it.reference_crop as CanvasRect | undefined,
            candidateCount: 1,
            quality: it.quality,
            dilatePx: it.dilate_px,
            featherPx: it.feather_px,
            bleedDepth: it.bleed_depth,
            stripCutOutlinePx: it.strip_cut_outline_px,
            matchGrain: it.match_grain,
            grainRefLyid: it.grain_ref_lyid,
          })),
          autoApply: params.auto_apply,
          concurrency: params.concurrency,
          summary: params.summary,
        },
        signal,
      );
      const lines = [
        `批量并发补底完成：applied=${res.appliedCount}，failed=${res.failedCount}，revId=${res.revId ?? "未提交"}。`,
        ...res.items.map((it) =>
          it.ok
            ? `- ✅ #${it.targetLyid}「${it.name}」batch=${it.batchId} (${it.applied ? "已入库" : "待采纳"})`
            : `- ❌ #${it.targetLyid}「${it.name}」失败：${it.error}`,
        ),
      ];
      const imgs: Array<{ type: "image"; data: string; mimeType: string }> = [];
      for (const it of res.items) {
        if (!it.ok || !it.batchId || !it.previewFile) continue;
        const p = service.resolveBatchFilePath(it.batchId, it.previewFile);
        const bytes = await Bun.file(p).bytes().catch(() => null);
        if (bytes) imgs.push({ type: "image", data: Buffer.from(bytes).toString("base64"), mimeType: "image/png" });
      }
      return {
        content: [{ type: "text" as const, text: lines.join("\n") }, ...imgs],
        details: { revId: res.revId, appliedCount: res.appliedCount, failedCount: res.failedCount, items: res.items },
      };
    },
  });

  return (pi) => {
    pi.registerTool(inspectTool);
    pi.registerTool(editDocTool);
    pi.registerTool(checkoutTool);
    pi.registerTool(diffTool);
    pi.registerTool(planTool);
    pi.registerTool(peelTool);
    pi.registerTool(inpaintTool);
    pi.registerTool(batchInpaintTool);
    pi.registerTool(variantTool);
    pi.registerTool(accelerateHealthTool);
    pi.registerTool(applyCandidateTool);
    pi.registerTool(verifyRsiTool);
    pi.registerTool(poseStressTool);
    pi.registerTool(publishTool);
    pi.registerTool(listImagesTool);
    registerDecomposeRefineTools(pi, service, ensureInitialized);
    registerDecomposePipelineTools(pi, service, ensureInitialized);
    registerDecomposePixelTools(pi, service, ensureInitialized);
    registerDecomposeScriptTool(pi, service, ensureInitialized);
  };
}
