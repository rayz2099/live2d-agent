import { defineTool, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Live2dEditorBridge } from "../live2d-editor/bridge";
import {
  COMPACT_MCP_GUIDE_LIVE2D_EDITOR,
  imageToolResult,
  renderLive2dEditorSystemPrompt,
  textToolResult,
} from "../live2d-editor/prompts";
import { syncPsdToLive2dEditor } from "../live2d-editor/psd-sync";
import { compileAndPackCubism53Export } from "../live2d-editor/native-cubism-compiler";
import { runCubismRoundtripCheck } from "../live2d-editor/roundtrip-service";
import type { Live2dEditorStore } from "../live2d-editor/store";
import {
  Live2dEditorError,
  type CompileCubism53Request,
  type CubismRuntimeTarget,
} from "../live2d-editor/types";
import type { SessionStore } from "../session/store";

export { COMPACT_MCP_GUIDE_LIVE2D_EDITOR, renderLive2dEditorSystemPrompt };

export interface Live2dEditorExtensionDeps {
  sessionId: string;
  sessionName: string;
  sessionRoot: string;
  dataDir: string;
  store: SessionStore;
  editorStore: Live2dEditorStore;
  bridge: Live2dEditorBridge;
  registerLibraryDir?: (dir: string) => Promise<string[]>;
}

/**
 * 注册 28 个与浏览器 Live2D 编辑器同源共编的 Agent 工具：
 * 挂载至内置 pi AgentHost 与外部 /mcp ToolCollector，共享零改写 Schema 与单写锁。
 */
export function createLive2dEditorExtension(deps: Live2dEditorExtensionDeps): ExtensionFactory {
  const { sessionId, sessionName, sessionRoot, dataDir, store, editorStore, bridge, registerLibraryDir } =
    deps;

  const invokeText = async (
    op: string,
    params: unknown,
    label: string,
    lock: boolean,
    signal?: AbortSignal,
    fallback: unknown = { ok: true },
    timeoutMs?: number,
  ) => {
    const res = await bridge.invoke(sessionId, op, params as Record<string, unknown>, {
      label,
      lock,
      signal,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
    return textToolResult(res.result ?? fallback);
  };

  const l2dGetContext = defineTool({
    name: "l2d_get_context",
    label: "读取 Live2D 画布上下文",
    description:
      "读取浏览器 Live2D 编辑器实时画布上下文：当前模式、选中 Part/Deformer/ArtMesh/Parameter、当前参数快照、时间轴位置与撤销/重做栈状态。",
    parameters: Type.Object(
      { includeSummary: Type.Optional(Type.Boolean({ description: "是否附带工程轻量计数摘要" })) },
      { additionalProperties: false },
    ),
    execute: (_id, params, signal) => invokeText("l2d_get_context", params, "读取 Live2D 画布上下文", false, signal, {}),
  });

  const l2dInspect = defineTool({
    name: "l2d_inspect",
    label: "检查 Live2D 工程结构",
    description:
      "按 scope（all/parts/deformers/meshes/parameters/physics/clips/glues/issues/showcase）和可选 target/targets 批量检查工程结构、语义 motionRole、商业动感子评分（subScores）与图集占用。支持 fields/clip/includeParameterTree/includeTopMovingMeshes/includeRecommendations 精简返回体积，以及 scope=showcase 配 checkPixels=true 触发透明底真实像素漏边检测。",
    parameters: Type.Object(
      {
        scope: Type.Optional(
          Type.Union([
            Type.Literal("all"),
            Type.Literal("parts"),
            Type.Literal("deformers"),
            Type.Literal("meshes"),
            Type.Literal("parameters"),
            Type.Literal("physics"),
            Type.Literal("clips"),
            Type.Literal("glues"),
            Type.Literal("issues"),
            Type.Literal("showcase"),
            Type.Literal("performance"),
          ]),
        ),
        target: Type.Optional(Type.String({ description: "可选：单个对象 ID 或名称精确筛选" })),
        targets: Type.Optional(Type.Array(Type.String(), { description: "可选：批量对象 ID/名称筛选，消除循环单查" })),
        compact: Type.Optional(Type.Boolean({ description: "默认 true：省略巨大 lattice/deltas 原始点阵以节省上下文" })),
        includeGeometry: Type.Optional(Type.Boolean({ description: "显式 true 返回全量 lattice/pivot/shapes/channels/paths" })),
        pose: Type.Optional(Type.Union([Type.Literal("rest"), Type.Literal("current")], { description: "几何求值姿态（默认 rest）" })),
        sampleSteps: Type.Optional(Type.Number({ minimum: 2, maximum: 64, description: "仅 scope=showcase 生效的采样步数（默认 16）" })),
        clip: Type.Optional(Type.String({ description: "可选：仅筛选指定 clip 评分或像素覆盖率检测" })),
        fields: Type.Optional(Type.Array(Type.String(), { minItems: 1, description: "可选：仅保留指定顶层返回字段以节省上下文" })),
        includeParameterTree: Type.Optional(Type.Boolean({ description: "传 target/targets 时默认 false，否则 true" })),
        includeTopMovingMeshes: Type.Optional(Type.Boolean({ description: "默认 true；false 移除 topMovingMeshes 与 unusedHighAreaMeshes" })),
        includeRecommendations: Type.Optional(Type.Boolean({ description: "默认 true；false 移除 recommendations" })),
        checkPixels: Type.Optional(Type.Boolean({ description: "仅 scope=showcase：true 时执行透明底 WebGL2 readPixels 漏边与 safeOpaqueRoi 检测" })),
        pixelScanMode: Type.Optional(Type.Union([Type.Literal("sampled"), Type.Literal("frame_by_frame")], { description: "像素覆盖扫描模式（inspect 默认 sampled，传 frame_by_frame 逐帧全扫）" })),
        pixelFps: Type.Optional(Type.Integer({ minimum: 10, maximum: 60, description: "逐帧像素扫描帧率" })),
        pixelSampleCount: Type.Optional(Type.Integer({ minimum: 1, maximum: 1800, description: "sampled 模式采样帧数（默认 16）" })),
        includePhysics: Type.Optional(Type.Boolean({ description: "像素覆盖或场景评分检测是否包含物理模拟（默认 true）" })),
        scenario: Type.Optional(
          Type.Union([
            Type.Literal("commercial_promo"),
            Type.Literal("idle_stream"),
            Type.Literal("wind_showcase"),
            Type.Literal("facial_closeup"),
          ], { description: "仅 scope=showcase：计算指定业务场景权重评分与角色画像" }),
        ),
        platform: Type.Optional(Type.Union([Type.Literal("mobile"), Type.Literal("web"), Type.Literal("vtuber_desktop"), Type.Literal("broadcast_4k")], { description: "仅 scope=performance：目标平台预算分级" })),
        benchIterations: Type.Optional(Type.Integer({ minimum: 5, maximum: 60, description: "仅 scope=performance：CPU 求值基准迭代次数" })),
      },
      { additionalProperties: false },
    ),
    execute: (_id, params, signal) =>
      invokeText(
        "l2d_inspect",
        params,
        "检查 Live2D 工程",
        false,
        signal,
        {},
        params.checkPixels === true && (params.pixelScanMode === "frame_by_frame" || params.pixelFps !== undefined) ? 90_000 : undefined,
      ),
  });

  const l2dToolSchema = defineTool({
    name: "l2d_tool_schema",
    label: "查询 Live2D 工具字段契约",
    description:
      "只读自描述工具：返回指定 tool/action 的允许字段、必填项、默认值、单位、互斥条件、dryRun 与是否修改静态几何/可撤销标记。",
    parameters: Type.Object(
      {
        tool: Type.Optional(Type.String({ description: "工具名，如 l2d_curve_ops；省略返回全部工具摘要" })),
        action: Type.Optional(Type.String({ description: "动作名，如 smooth_curve" })),
      },
      { additionalProperties: false },
    ),
    execute: (_id, params, signal) => invokeText("l2d_tool_schema", params, "查询 Live2D 工具 Schema", false, signal, {}),
  });

  const l2dTransaction = defineTool({
    name: "l2d_transaction",
    label: "跨工具原子事务与预览提交",
    description:
      "支持 begin（记录 savepoint 与基准 documentRevision）、status、validate（几何与可选动态检查，动态验证支持 includePhysics 与成片导出对齐）、commit（将多步写操作折叠为 1 步共享 Undo）、rollback（若存在外部并发修改则拒绝盲目回滚，除非 force=true）、close_keep_changes（冲突时保留当前工程内容仅释放事务）以及 apply_preview（消费 dryRun previewToken 严格重放同一份正式修改）。",
    parameters: Type.Object(
      {
        action: Type.Union([
          Type.Literal("begin"),
          Type.Literal("status"),
          Type.Literal("validate"),
          Type.Literal("commit"),
          Type.Literal("rollback"),
          Type.Literal("close_keep_changes"),
          Type.Literal("apply_preview"),
        ]),
        txId: Type.Optional(Type.String()),
        label: Type.Optional(Type.String()),
        expectedRevision: Type.Optional(Type.Integer()),
        validateGeometry: Type.Optional(Type.Boolean()),
        validateMotion: Type.Optional(Type.Boolean()),
        clipId: Type.Optional(Type.String()),
        clip: Type.Optional(Type.String()),
        includePhysics: Type.Optional(Type.Boolean({ description: "validateMotion=true 时是否启用 Physics3 模拟（默认 true）" })),
        requireValid: Type.Optional(Type.Boolean()),
        checkpointLabel: Type.Optional(Type.String()),
        force: Type.Optional(Type.Boolean()),
        previewToken: Type.Optional(Type.String()),
      },
      { additionalProperties: false },
    ),
    execute: (_id, params, signal) => {
      const readonly = params.action === "status" || params.action === "validate";
      return invokeText("l2d_transaction", params, readonly ? "查询事务状态" : `AI: 事务 ${params.action}`, !readonly, signal);
    },
  });

  const l2dCameraOps = defineTool({
    name: "l2d_camera_ops",
    label: "管理独立摄影机与取景框",
    description:
      "创建、更新、设置关键帧（支持 linear/easeInOut/easeIn/easeOut/stepped 与旋转角）、删除、列出及预览摄影机轨。导出 .can3 时自动同步首帧画幅与 VisualDefault 构图，导出 MP4 支持动态运镜。",
    parameters: Type.Object(
      {
        action: Type.Union([
          Type.Literal("create_camera"),
          Type.Literal("update_camera"),
          Type.Literal("set_keyframes"),
          Type.Literal("delete_camera"),
          Type.Literal("list_cameras"),
          Type.Literal("preview_pose"),
        ]),
        id: Type.Optional(Type.String()),
        name: Type.Optional(Type.String()),
        width: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
        height: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
        clipId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
        keyframes: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()), { minItems: 1 })),
        time: Type.Optional(Type.Number({ minimum: 0 })),
        expectedRevision: Type.Optional(Type.Integer()),
      },
      { additionalProperties: false },
    ),
    execute: (_id, params, signal) => {
      const readonly = params.action === "list_cameras" || params.action === "preview_pose";
      return invokeText("l2d_camera_ops", params, readonly ? "查询摄影机" : "AI: 编辑摄影机轨", !readonly, signal);
    },
  });

  const l2dAutoRig = defineTool({
    name: "l2d_auto_rig",
    label: "智能自动绑骨与建层",
    description: "基于当前 PSD 最新图层重建标准正交父子变形器、基础网格、核心参数组与初始关键形（替换非空工程前自动存检查点备份），作为人工与 AI 精修起点。",
    parameters: Type.Object(
      {
        preset: Type.Optional(Type.Union([Type.Literal("minimal"), Type.Literal("default"), Type.Literal("full")])),
        createPhysics: Type.Optional(Type.Boolean({ description: "是否生成基础发丝/衣摆物理摆动组" })),
        createBlinkLip: Type.Optional(Type.Boolean({ description: "是否生成眨眼与口型参数" })),
      },
      { additionalProperties: false },
    ),
    execute: (_id, params, signal) => invokeText("l2d_auto_rig", params, "AI: 自动搭建 Live2D 层级", true, signal),
  });

  const l2dSyncPsd = defineTool({
    name: "l2d_sync_psd",
    label: "非破坏同步编辑态 PSD",
    description:
      "从 PsdDocStore 提取最新图层 PNG 并下发给浏览器按稳定 lyid 非破坏同步贴图与扩边边界，保留既有变形器、权重与关键形。",
    parameters: Type.Object(
      {
        includeHidden: Type.Optional(Type.Boolean({ description: "是否同步隐藏变体/表情图层（默认 true）" })),
        createMeshesForNew: Type.Optional(Type.Boolean({ description: "是否为新增图层自动生成初始 ArtMesh（4K 合图工程将自动无损重排）" })),
        targetLyids: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), { description: "可选：仅同步指定 PSD lyid 列表" })),
        repackIfExpanded: Type.Optional(Type.Boolean({ description: "4K 图集检测到图层扩边或新增时是否自动无损重排（默认 true，保留全部绑骨/动画）" })),
        pruneMissing: Type.Optional(Type.Boolean({ description: "是否清理在当前 PSD 中已不存在的废弃旧图层网格与残留资产（默认 false；整体重拆图层后欲仅保留新图层时设为 true）" })),
      },
      { additionalProperties: false },
    ),
    async execute(_id, params, signal) {
      const lease = bridge.getLeaseInfo(sessionId);
      if (!lease.activeLeaseId) {
        throw new Live2dEditorError(
          "当前 Live2D 编辑器未连接活跃浏览器标签页（无编辑写租约）。请在浏览器打开该项目标签页并获取编辑权后重试。",
          409,
          "NO_ACTIVE_EDITOR_LEASE",
        );
      }
      const includeHidden = params.includeHidden !== false;
      const manifest = await syncPsdToLive2dEditor(sessionId, store, editorStore, { includeHidden });
      const args = {
        manifest,
        includeHidden,
        createMeshesForNew: params.createMeshesForNew === true,
        ...(params.targetLyids?.length ? { targetLyids: params.targetLyids } : {}),
        ...(params.repackIfExpanded !== undefined ? { repackIfExpanded: params.repackIfExpanded } : {}),
        ...(params.pruneMissing === true ? { pruneMissing: true } : {}),
      };
      const fallback = { ok: true, revision: manifest.revision, layerCount: manifest.layers.length };
      return invokeText("l2d_sync_psd", args, "AI: 同步 PSD 图层", true, signal, fallback);
    },
  });

  const l2dPartOps = defineTool({
    name: "l2d_part_ops",
    label: "批量操作 Part 部件",
    description: "创建、重命名、重排序、调整显隐/透明度/混合模式/遮罩或移动子节点（Part/ArtMesh），打包为 1 步可撤销操作。",
    parameters: Type.Object(
      {
        ops: Type.Array(Type.Record(Type.String(), Type.Unknown()), { minItems: 1 }),
        expectedRevision: Type.Optional(Type.Integer()),
      },
      { additionalProperties: false },
    ),
    execute: (_id, params, signal) => invokeText("l2d_part_ops", params, "AI: 编辑 Part 部件", true, signal),
  });

  const READONLY_DEFORMER_ACTIONS = new Set(["detect_joint", "inspect_joint", "solve_ik"]);
  const l2dDeformerOps = defineTool({
    name: "l2d_deformer_ops",
    label: "批量操作变形器（Warp/Rotation）",
    description:
      "支持 action：create_warp/create_rotation、update、reparent、scale_keyforms、sanitize_motion、rename_id、set_lattice、set_pivot、detect_joint（只读）、fit_pivot（Rest 零漂移拟合枢轴，支持 dryRun）、inspect_joint（只读）、solve_ik（只读 2D 双骨 IK）、apply_ik（支持 dryRun）、bake_ik_clip（支持 dryRun）、bend_spine、apply_sway、apply_hinge_projection（刚性翼面共轴 3D 正交透视折叠）、apply_wave_field（多相连续行波）、sculpt_soft、set_blendshape/delete_blendshape、set_channel_keyforms、delete。",
    parameters: Type.Object(
      {
        ops: Type.Array(Type.Record(Type.String(), Type.Unknown()), { minItems: 1 }),
        expectedRevision: Type.Optional(Type.Integer()),
      },
      { additionalProperties: false },
    ),
    execute: (_id, params, signal) => {
      const mutating = params.ops.some((op) => {
        if (!op || typeof op !== "object") return false;
        const dry = op.dryRun;
        if (dry !== undefined && typeof dry !== "boolean") throw new Error("l2d_deformer_ops.dryRun 必须是 boolean");
        return !READONLY_DEFORMER_ACTIONS.has(String(op.action ?? "")) && dry !== true;
      });
      return invokeText("l2d_deformer_ops", params, mutating ? "AI: 编辑变形器" : "检查关节连续性", mutating, signal);
    },
  });

  const READONLY_MESH_ACTIONS = new Set(["detect_seam", "preview_glue_stress"]);
  const l2dMeshOps = defineTool({
    name: "l2d_mesh_ops",
    label: "批量操作 ArtMesh 与 Glue",
    description:
      "支持 action：generate/auto_mesh/remesh、batch_remesh、update、rename_id、set_geometry、translate_vertices、set_offsets、create_glue/update_glue/delete_glue、detect_seam（只读）、auto_glue（支持 dryRun）、smooth_glue_weight（支持 dryRun）、preview_glue_stress（只读）、apply_sway、apply_hinge_projection（3D 透视折叠）、apply_wave_field（多相连续行波）、sculpt_soft、set_blendshape/delete_blendshape、set_channel_keyforms、deform_path_create/bend/shape/delete、delete。",
    parameters: Type.Object(
      {
        ops: Type.Array(Type.Record(Type.String(), Type.Unknown()), { minItems: 1 }),
        expectedRevision: Type.Optional(Type.Integer()),
      },
      { additionalProperties: false },
    ),
    execute: (_id, params, signal) => {
      const mutating = params.ops.some((op) => {
        if (!op || typeof op !== "object") return false;
        const dry = op.dryRun;
        if (dry !== undefined && typeof dry !== "boolean") throw new Error("l2d_mesh_ops.dryRun 必须是 boolean");
        return !READONLY_MESH_ACTIONS.has(String(op.action ?? "")) && dry !== true;
      });
      return invokeText("l2d_mesh_ops", params, mutating ? "AI: 编辑 ArtMesh" : "检测网格接缝", mutating, signal);
    },
  });

  const l2dParameterOps = defineTool({
    name: "l2d_parameter_ops",
    label: "操作参数、分组、联动与关键形合成",
    description:
      "管理参数 CRUD、设值（set_value）、关键形镜像反射（reflect_keyform）、双轴十字键自动四角合成（synthesize_corners）、ParameterGroup 管理（group_ops）与双轴联动（link_ops），单步可撤销。",
    parameters: Type.Object(
      {
        ops: Type.Array(
          Type.Object(
            {
              action: Type.Union([
                Type.Literal("create"),
                Type.Literal("update"),
                Type.Literal("delete"),
                Type.Literal("set_value"),
                Type.Literal("add_keyform"),
                Type.Literal("delete_keyform"),
                Type.Literal("copy_keyform"),
                Type.Literal("paste_keyform"),
                Type.Literal("interpolate_keyform"),
                Type.Literal("reset_keyform"),
                Type.Literal("reflect_keyform"),
                Type.Literal("synthesize_corners"),
                Type.Literal("group_ops"),
                Type.Literal("link_ops"),
              ]),
            },
            { additionalProperties: true },
          ),
          { minItems: 1 },
        ),
        expectedRevision: Type.Optional(Type.Integer()),
      },
      { additionalProperties: false },
    ),
    execute: (_id, params, signal) => invokeText("l2d_parameter_ops", params, "AI: 编辑参数与关键形", true, signal),
  });

  const READONLY_PHYSICS_ACTIONS = new Set(["detect_conflicts", "debug_simulate"]);
  const l2dPhysicsOps = defineTool({
    name: "l2d_physics_ops",
    label: "编辑与调试物理摆动组",
    description:
      "创建、更新、重排或删除 Physics3 摆动组、set_fps、create_preset，以及调试诊断 detect_conflicts（只读）/debug_simulate（只读）/set_group_enabled（dryRun）/set_blend_mode（override|physics_only|animation_only|additive|weighted|baked，dryRun）。",
    parameters: Type.Object(
      {
        ops: Type.Array(Type.Record(Type.String(), Type.Unknown()), { minItems: 1 }),
        expectedRevision: Type.Optional(Type.Integer()),
      },
      { additionalProperties: false },
    ),
    execute: (_id, params, signal) => {
      const mutating = params.ops.some((op) => {
        if (!op || typeof op !== "object") return false;
        const dry = op.dryRun;
        if (dry !== undefined && typeof dry !== "boolean") throw new Error("l2d_physics_ops.dryRun 必须是 boolean");
        return !READONLY_PHYSICS_ACTIONS.has(String(op.action ?? "")) && dry !== true;
      });
      return invokeText("l2d_physics_ops", params, mutating ? "AI: 编辑物理摆动组" : "调试物理仿真", mutating, signal);
    },
  });

  const l2dMotionOps = defineTool({
    name: "l2d_motion_ops",
    label: "编辑动作 Clip 与曲线",
    description:
      "支持 action：create_clip、update_clip（patch 或顶层仅限 name/duration/fps/loop）、delete_clip、upsert_keyframe（parameterId/parameter, time, value, easing?）、upsert_keyframes（parameterId/parameter, keyframes: [{time, value, easing?}], replace?: true 可整条原子替换）、delete_curve（parameterId/parameter）、move_keyframe、delete_keyframe、set_easing、upsert_curve（curve 必填 { parameter, startTime, startValue, segments: [{ kind: 'linear'|'stepped'|'inverseStepped', time, value } | { kind: 'bezier', c1Time, c1Value, c2Time, c2Value, time, value }], fadeIn?: number|null, fadeOut?: number|null }）、upsert_target_curve、generate_organic_curve（由极值反转点合成 C1 闭合贝塞尔曲线或滞后跟随曲线）、set_events、bake_physics、set_active。clipId 兼容 clipId/clip/id（省略则取当前激活片段）。",
    parameters: Type.Object(
      {
        ops: Type.Array(Type.Record(Type.String(), Type.Unknown()), { minItems: 1 }),
        expectedRevision: Type.Optional(Type.Integer()),
      },
      { additionalProperties: false },
    ),
    execute: (_id, params, signal) => invokeText("l2d_motion_ops", params, "AI: 编辑动作与曲线", true, signal),
  });

  const l2dGhostPreview = defineTool({
    name: "l2d_ghost_preview",
    label: "切换或预览 Ghost 残影",
    description: "在画布上启用/关闭或配置 Ghost 残影对比（显示参考参数姿态或上一步轮廓与当前帧叠加）。",
    parameters: Type.Object(
      {
        enabled: Type.Boolean(),
        referenceParams: Type.Optional(Type.Record(Type.String(), Type.Number())),
        opacity: Type.Optional(Type.Number({ minimum: 0.05, maximum: 1 })),
        tint: Type.Optional(Type.String({ description: "十六进制着色，如 #38bdf8" })),
      },
      { additionalProperties: false },
    ),
    execute: (_id, params, signal) => invokeText("l2d_ghost_preview", params, "切换 Ghost 残影预览", false, signal),
  });

  const l2dRenderFrame = defineTool({
    name: "l2d_render_frame",
    label: "渲染 WebGL2 实时预览帧",
    description: "按当前参数姿态或指定 parameterValues/clip/time 在浏览器 WebGL2 渲染器截取高清 PNG，供视觉自检。",
    parameters: Type.Object(
      {
        parameterValues: Type.Optional(Type.Record(Type.String(), Type.Number())),
        clip: Type.Optional(Type.String()),
        time: Type.Optional(Type.Number()),
        width: Type.Optional(Type.Integer({ minimum: 128, maximum: 2048 })),
        height: Type.Optional(Type.Integer({ minimum: 128, maximum: 2048 })),
        showMesh: Type.Optional(Type.Boolean()),
        showDeformers: Type.Optional(Type.Boolean()),
        transparent: Type.Optional(Type.Boolean()),
        camera: Type.Optional(Type.String({ description: "可选：使用指定摄影机轨构图渲染" })),
      },
      { additionalProperties: false },
    ),
    async execute(_id, params, signal) {
      const res = await bridge.invoke(sessionId, "l2d_render_frame", params as Record<string, unknown>, {
        label: "渲染 Live2D 预览帧",
        lock: false,
        signal,
      });
      return imageToolResult("l2d_render_frame", res.result, res.images);
    },
  });

  const l2dRenderPoseGrid = defineTool({
    name: "l2d_render_pose_grid",
    label: "渲染 3×3 多姿态 RSI 矩阵",
    description:
      "在 WebGL2 中渲染 3×3 九宫格多姿态检验图（默认 AngleX/AngleY 四角+四向+中心，或自定义 poses 数组）并返回撕裂、翻转三角形、越界等量化指标。",
    parameters: Type.Object(
      {
        xParam: Type.Optional(Type.String({ description: "横向轴参数 ID，默认 ParamAngleX" })),
        yParam: Type.Optional(Type.String({ description: "纵向轴参数 ID，默认 ParamAngleY" })),
        poses: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Number()), { minItems: 1, maxItems: 9 })),
        stressMode: Type.Optional(Type.Union([Type.Literal("random"), Type.Literal("extremes"), Type.Literal("corners")])),
        trackingPreset: Type.Optional(Type.Union([Type.Literal("gaze_grid"), Type.Literal("figure8"), Type.Literal("nod_shake"), Type.Literal("custom")])),
        cursorPoints: Type.Optional(Type.Array(Type.Array(Type.Number(), { minItems: 2, maxItems: 2 }), { minItems: 1, maxItems: 9 })),
        mapping: Type.Optional(Type.Array(Type.Object({ parameter: Type.String(), axis: Type.Union([Type.Literal("x"), Type.Literal("y"), Type.Literal("xy")]), scale: Type.Optional(Type.Number()), invert: Type.Optional(Type.Boolean()) }), { minItems: 1 })),
        includePhysics: Type.Optional(Type.Boolean()),
        includeBreath: Type.Optional(Type.Boolean()),
        includeBlink: Type.Optional(Type.Boolean()),
        smoothingSec: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
        holdSec: Type.Optional(Type.Number({ minimum: 0.05, maximum: 5 })),
        fps: Type.Optional(Type.Number({ minimum: 5, maximum: 60 })),
        parameterIds: Type.Optional(Type.Array(Type.String())),
        seed: Type.Optional(Type.Integer()),
        count: Type.Optional(Type.Integer({ minimum: 9, maximum: 64 })),
        tileSize: Type.Optional(Type.Integer({ minimum: 160, maximum: 640 })),
        showMesh: Type.Optional(Type.Boolean()),
        showDeformers: Type.Optional(Type.Boolean()),
      },
      { additionalProperties: false },
    ),
    async execute(_id, params, signal) {
      const res = await bridge.invoke(sessionId, "l2d_render_pose_grid", params as Record<string, unknown>, {
        label: "渲染 3×3 多姿态 RSI 矩阵",
        lock: false,
        signal,
      });
      return imageToolResult("l2d_render_pose_grid", res.result, res.images);
    },
  });

  const l2dUndoRedo = defineTool({
    name: "l2d_undo_redo",
    label: "撤销、重做或创建检查点",
    description: "操作人机共享撤销栈（undo/redo/history）或保存不可变工程检查点（checkpoint）。",
    parameters: Type.Object(
      {
        action: Type.Union([
          Type.Literal("undo"),
          Type.Literal("redo"),
          Type.Literal("history"),
          Type.Literal("checkpoint"),
        ]),
        steps: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
        label: Type.Optional(Type.String()),
      },
      { additionalProperties: false },
    ),
    execute: (_id, params, signal) => {
      const label =
        params.action === "redo" ? "AI: 重做" : params.action === "checkpoint" ? "AI: 创建检查点" : "AI: 撤销";
      return invokeText("l2d_undo_redo", params, label, params.action !== "history", signal);
    },
  });

  const l2dExportCubism53 = defineTool({
    name: "l2d_export_cubism53",
    label: "编译导出 Cubism 5.3 交付包",
    description:
      "从浏览器导出标准 RigIR JSON 并通过服务端纯 TypeScript Cubism 编解码器编译为 Cubism 5.3（.cmo3/.can3/.moc3/.model3.json/sidecars），校验魔数与损失报告后打包交付 ZIP（以项目名命名）。",
    parameters: Type.Object(
      {
        stem: Type.Optional(Type.String()),
        runtime: Type.Optional(Type.Union([Type.Literal("Cubism53"), Type.Literal("Cubism50")])),
        targets: Type.Optional(Type.Array(Type.String())),
        outputDir: Type.Optional(Type.String()),
        openInFinder: Type.Optional(Type.Boolean()),
      },
      { additionalProperties: false },
    ),
    async execute(_id, params, signal) {
      const res = await bridge.invoke(sessionId, "l2d_export_cubism53", params as Record<string, unknown>, {
        label: "AI: 导出 Cubism 5.3 交付包",
        lock: true,
        signal,
      });
      const payload = res.result as Record<string, unknown> | null;
      if (payload && typeof payload === "object" && payload.rigIr && typeof payload.rigIr === "object") {
        const ePaths = editorStore.paths(sessionId);
        const input: CompileCubism53Request = {
          stem: typeof payload.stem === "string" ? payload.stem : params.stem,
          runtime: (params.runtime as CubismRuntimeTarget | undefined) ?? "Cubism53",
          targets: params.targets,
          ...(typeof params.outputDir === "string" ? { outputDir: params.outputDir } : {}),
          ...(params.openInFinder === true ? { openInFinder: true } : {}),
        };
        const packed = await compileAndPackCubism53Export({
          sessionId,
          projectName: sessionName,
          sessionRoot,
          dataDir,
          imagesDir: ePaths.images,
          exportsDir: ePaths.exports,
          rigIr: payload.rigIr as Record<string, unknown>,
          input,
          registerLibraryDir,
        });
        return textToolResult(packed);
      }
      return textToolResult(res.result ?? { ok: true });
    },
  });

  const l2dOptimizeAtlases = defineTool({
    name: "l2d_optimize_atlases",
    label: "MaxRects 无损重排图集",
    description:
      "调用浏览器权威工程与服务端 MaxRects-BSSF + 90° 顺时针旋转装箱器无损重排图集页、自动重写精确 UV 并保存检查点，显著降低 4K 图集页数与显存占用。",
    parameters: Type.Object(
      {
        allowRotate: Type.Optional(Type.Boolean({ description: "是否允许顺时针 90° 旋转提升装箱率，默认 true" })),
        force: Type.Optional(Type.Boolean({ description: "即使未缩减像素也强制重排，默认 false" })),
        maxPageSize: Type.Optional(Type.Integer({ minimum: 256, maximum: 4096, description: "单页最大边长，默认 4096" })),
      },
      { additionalProperties: false },
    ),
    async execute(_id, params, signal) {
      const lease = bridge.getLeaseInfo(sessionId);
      if (!lease.activeLeaseId) {
        throw new Live2dEditorError(
          "当前 Live2D 编辑器未连接活跃浏览器标签页（无编辑写租约）。请在浏览器打开该项目标签页并获取编辑权后重试。",
          409,
          "NO_ACTIVE_EDITOR_LEASE",
        );
      }
      return invokeText("l2d_optimize_atlases", params, "AI: 优化图集装箱", true, signal);
    },
  });

  const l2dRenderRegion = defineTool({
    name: "l2d_render_region",
    label: "渲染局部高清特写与多帧接触表",
    description:
      "按 target（ArtMesh/Part/Deformer）或 roi 自动裁切高清局部，默认输出压缩 WebP（transparent 为 PNG）。支持 times 最多 9 帧接触表、removeParentMotion=true（Procrustes 抵消头/躯干刚体晃动只看内部形变）、showNeighbors=false 图层隔离、showWeightMap 权重热力图。",
    parameters: Type.Object(
      {
        target: Type.Optional(Type.String()),
        targets: Type.Optional(Type.Array(Type.String(), { minItems: 1, maxItems: 9, description: "批量多目标同屏接触表（最多 9 个）" })),
        roi: Type.Optional(Type.Object({ x: Type.Number(), y: Type.Number(), width: Type.Number(), height: Type.Number() })),
        padding: Type.Optional(Type.Number({ minimum: 0 })),
        clip: Type.Optional(Type.String()),
        clipId: Type.Optional(Type.String({ description: "clip 同义兼容字段" })),
        time: Type.Optional(Type.Number()),
        times: Type.Optional(Type.Array(Type.Number(), { minItems: 1, maxItems: 9 })),
        columns: Type.Optional(Type.Integer({ minimum: 1, maximum: 6 })),
        storyboard: Type.Optional(Type.Boolean({ description: "true 时生成连续动作关键帧分镜接触表（与 compare*/times 互斥）" })),
        focus: Type.Optional(Type.Union([Type.Literal("anomalies"), Type.Literal("uniform"), Type.Literal("peaks")], { description: "分镜选帧策略（默认 anomalies）" })),
        count: Type.Optional(Type.Integer({ minimum: 2, maximum: 16, description: "分镜帧数（默认 9）" })),
        startTime: Type.Optional(Type.Number({ minimum: 0 })),
        endTime: Type.Optional(Type.Number({ minimum: 0 })),
        fps: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 60 })),
        motionTrail: Type.Optional(Type.Boolean({ description: "分镜图是否叠加青→洋红质心轨迹线（默认 true）" })),
        width: Type.Optional(Type.Integer({ minimum: 160, maximum: 1024 })),
        height: Type.Optional(Type.Integer({ minimum: 160, maximum: 1024 })),
        parameterValues: Type.Optional(Type.Record(Type.String(), Type.Number())),
        showNeighbors: Type.Optional(Type.Boolean()),
        isolateTargets: Type.Optional(Type.Array(Type.String())),
        removeParentMotion: Type.Optional(Type.Boolean()),
        showMesh: Type.Optional(Type.Boolean()),
        showDeformers: Type.Optional(Type.Boolean()),
        showWeightMap: Type.Optional(Type.String()),
        compareCheckpoint: Type.Optional(Type.String({ description: "与指定检查点 revId 或 \"latest\" 生成 Old|New|Diff 三联对比图" })),
        compareUndoSteps: Type.Optional(Type.Integer({ minimum: 1, maximum: 300, description: "与撤销 N 步前快照生成 Old|New|Diff 三联对比图" })),
        background: Type.Optional(Type.Union([Type.Literal("dark"), Type.Literal("light"), Type.Literal("checker"), Type.Literal("transparent")])),
        includePhysics: Type.Optional(Type.Boolean()),
      },
      { additionalProperties: false },
    ),
    async execute(_id, params, signal) {
      const res = await bridge.invoke(sessionId, "l2d_render_region", params as Record<string, unknown>, {
        label: "渲染局部特写接触表",
        lock: false,
        signal,
      });
      return imageToolResult("l2d_render_region", res.result, res.images);
    },
  });

  const l2dRenderVideo = defineTool({
    name: "l2d_render_video",
    label: "异步离屏导出 WebM / MOV / MP4 视频",
    description:
      "基于不可变工程快照与独立离屏 WebGL2 上下文分块流式导出视频（含 Physics3 与 ffprobe 校验，不锁画布）。默认 format=\"webm\"（VP9 Alpha 透明预览，体积小，浏览器可直接透明播放）；mov 为 Apple ProRes 4444 16-bit Alpha 透明母版（交 AE/PR/剪映后期）；mp4 为 H.264 不透明视频（适合发微信/飞书给别人预览，不支持 transparent 背景）。支持 action=\"start\"（默认，1080p/长视频或透明 WebM/MOV 建议传 async=true，否则最多同步等 waitMs 默认 30000ms）、action=\"status\"（传 jobId 与可选 waitMs<=45000 长轮询）、action=\"cancel\"、action=\"list\"。",
    parameters: Type.Object(
      {
        action: Type.Optional(
          Type.Union([
            Type.Literal("start"),
            Type.Literal("status"),
            Type.Literal("cancel"),
            Type.Literal("list"),
          ]),
        ),
        jobId: Type.Optional(Type.String({ description: "status/cancel 必填的任务 ID" })),
        async: Type.Optional(Type.Boolean({ description: "true 时立即返回运行态 jobId；false/省略时最多等 waitMs 后返回进度或成品" })),
        waitMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 45000, description: "本次 RPC 最长等待毫秒数（0..45000）" })),
        clip: Type.Optional(Type.String()),
        startTime: Type.Optional(Type.Number({ minimum: 0 })),
        endTime: Type.Optional(Type.Number({ minimum: 0.2 })),
        durationSec: Type.Optional(Type.Number({ minimum: 0.2, maximum: 30 })),
        fps: Type.Optional(Type.Integer({ minimum: 10, maximum: 60 })),
        width: Type.Optional(Type.Integer({ minimum: 256, maximum: 1920 })),
        height: Type.Optional(Type.Integer({ minimum: 256, maximum: 1920 })),
        includePhysics: Type.Optional(Type.Boolean()),
        background: Type.Optional(
          Type.Union([Type.Literal("dark"), Type.Literal("light"), Type.Literal("transparent")], {
            description: "背景模式（webm/mov 默认 transparent，mp4 默认 dark 且不支持 transparent）",
          }),
        ),
        format: Type.Optional(
          Type.Union([Type.Literal("webm"), Type.Literal("mov"), Type.Literal("mp4")], {
            description: "视频格式：webm（VP9 Alpha 透明预览，默认）、mov（Apple ProRes 4444 16-bit Alpha 交 AE/后期）或 mp4（H.264 不透明，发给别人分享预览）",
          }),
        ),
        roi: Type.Optional(
          Type.Object({
            x: Type.Number(),
            y: Type.Number(),
            width: Type.Number({ exclusiveMinimum: 0 }),
            height: Type.Number({ exclusiveMinimum: 0 }),
          }),
        ),
        fitMode: Type.Optional(Type.Union([Type.Literal("cover"), Type.Literal("contain")])),
        camera: Type.Optional(Type.String({ description: "独立摄影机轨 ID/名称（与 roi 互斥）" })),
        cameraId: Type.Optional(Type.String({ description: "camera 同义项" })),
      },
      { additionalProperties: false },
    ),
    execute: (_id, params, signal) =>
      invokeText("l2d_render_video", params, "AI: 离屏渲染导出 WebM/MOV/MP4 视频", false, signal, { ok: true }, 65_000),
  });

  const l2dAnalyzeMotion = defineTool({
    name: "l2d_analyze_motion",
    label: "连续动画动力学分析",
    description:
      "按 10~60fps 连续采样动画片段与可选 Physics3，返回速度/加速度/加加速度峰值、精确顿挫时间戳（velocity_discontinuity）、刚体木板跟随（仅 flexible 语义角色）、根部漂移、翻转与循环断点。",
    parameters: Type.Object(
      {
        clip: Type.Optional(Type.String()),
        startTime: Type.Optional(Type.Number({ minimum: 0 })),
        endTime: Type.Optional(Type.Number({ minimum: 0 })),
        fps: Type.Optional(Type.Integer({ minimum: 10, maximum: 60 })),
        targets: Type.Optional(Type.Array(Type.String())),
        includePhysics: Type.Optional(Type.Boolean()),
        checkPixelCoverage: Type.Optional(Type.Boolean({ description: "true 时同步执行透明底 WebGL2 四边覆盖率检测（默认按 fps 逐帧扫描）" })),
        pixelScanMode: Type.Optional(Type.Union([Type.Literal("sampled"), Type.Literal("frame_by_frame")], { description: "默认 frame_by_frame（传 pixelSampleCount 时默认 sampled）" })),
        pixelSampleCount: Type.Optional(Type.Integer({ minimum: 1, maximum: 1800 })),
        pixelWidth: Type.Optional(Type.Integer({ minimum: 64, maximum: 512 })),
        pixelHeight: Type.Optional(Type.Integer({ minimum: 64, maximum: 512 })),
        fitMode: Type.Optional(Type.Union([Type.Literal("cover"), Type.Literal("contain")])),
        roi: Type.Optional(
          Type.Object({
            x: Type.Number(),
            y: Type.Number(),
            width: Type.Number({ exclusiveMinimum: 0 }),
            height: Type.Number({ exclusiveMinimum: 0 }),
          }),
        ),
        camera: Type.Optional(Type.String()),
        cameraId: Type.Optional(Type.String()),
      },
      { additionalProperties: false },
    ),
    execute: (_id, params, signal) =>
      invokeText(
        "l2d_analyze_motion",
        params,
        "连续动画动力学分析",
        false,
        signal,
        { ok: true },
        params.checkPixelCoverage === true ? 90_000 : undefined,
      ),
  });

  const l2dWeightOps = defineTool({
    name: "l2d_weight_ops",
    label: "测地局部权重与表面附着",
    description:
      "管理持久化 VertexGroup 测地局部权重图（create_weight_map/smooth_weight_map/mirror_weight_map/delete_weight_map/list_weight_maps）及重心表面附着与形变传递（surface_attach/shape_transfer，支持 strength/maxAttachDistance/maxShiftPx/replaceOffsets 并返回 insideCoveragePct/maxOutDistPx/sourceMaxShiftPx/attachmentErrorPx）。全部写操作支持 dryRun=true 预演。",
    parameters: Type.Object(
      {
        ops: Type.Array(Type.Record(Type.String(), Type.Unknown()), { minItems: 1 }),
        expectedRevision: Type.Optional(Type.Integer()),
      },
      { additionalProperties: false },
    ),
    execute: (_id, params, signal) => {
      const mutating = params.ops.some((op) => {
        if (!op || typeof op !== "object") return false;
        const dry = op.dryRun;
        if (dry !== undefined && typeof dry !== "boolean") {
          throw new Error("l2d_weight_ops.dryRun 必须是 boolean");
        }
        return op.action !== "list_weight_maps" && dry !== true;
      });
      return invokeText("l2d_weight_ops", params, mutating ? "AI: 编辑权重与表面附着" : "查询权重图", mutating, signal);
    },
  });

  const READONLY_CURVE_ACTIONS = new Set(["inspect", "check_loop", "get_curve", "layer_list"]);
  const l2dCurveOps = defineTool({
    name: "l2d_curve_ops",
    label: "检查、精修与分层管理动画曲线",
    description:
      "支持 action：inspect（可选 includeSegments=true）、get_curve（完整段与控制柄）、check_loop、smooth_curve（精确拆分边界段，默认 preserveBoundaryContinuity=true 与 clampToParameterRange=true，dryRun 返回 previewToken）、edit_handles（默认保护 restrictedBeziers，dryRun 返回 previewToken），以及非破坏动画分层 layer_list/layer_create/layer_update/layer_delete/layer_set_curve/layer_bake。",
    parameters: Type.Object(
      {
        ops: Type.Array(Type.Record(Type.String(), Type.Unknown()), { minItems: 1 }),
        expectedRevision: Type.Optional(Type.Integer()),
      },
      { additionalProperties: false },
    ),
    execute: (_id, params, signal) => {
      const mutating = params.ops.some((op) => {
        if (!op || typeof op !== "object") return false;
        const dry = op.dryRun;
        if (dry !== undefined && typeof dry !== "boolean") {
          throw new Error("l2d_curve_ops.dryRun 必须是 boolean");
        }
        return !READONLY_CURVE_ACTIONS.has(String(op.action ?? "")) && dry !== true;
      });
      return invokeText("l2d_curve_ops", params, mutating ? "AI: 优化动画曲线" : "分析动画曲线", mutating, signal);
    },
  });

  const l2dSculptOps = defineTool({
    name: "l2d_sculpt_ops",
    label: "精细网格雕刻与父级运动继承补偿",
    description:
      "提供 15 个 PBD 保长保厚雕刻算子（move_brush/rotate_brush/inflate/pinch/smooth/relax/bend/twist/shear/taper/preserve_volume/preserve_length/restore/straighten/ripple）及父级运动继承抵消规则（set_inheritance/list_inheritance/delete_inheritance）。默认写入目标关键形或 BlendShape（拒绝静默修改静态基础网格，除非显式 editStatic=true），支持 dryRun 签发 previewToken。",
    parameters: Type.Object(
      {
        ops: Type.Array(Type.Record(Type.String(), Type.Unknown()), { minItems: 1 }),
        expectedRevision: Type.Optional(Type.Integer()),
      },
      { additionalProperties: false },
    ),
    execute: (_id, params, signal) => {
      const mutating = params.ops.some((op) => {
        if (!op || typeof op !== "object") return false;
        const dry = op.dryRun;
        if (dry !== undefined && typeof dry !== "boolean") {
          throw new Error("l2d_sculpt_ops.dryRun 必须是 boolean");
        }
        return op.action !== "list_inheritance" && dry !== true;
      });
      return invokeText("l2d_sculpt_ops", params, mutating ? "AI: 网格雕刻与继承补偿" : "查询继承规则", mutating, signal);
    },
  });

  const READONLY_PATH_ACTIONS = new Set(["preview_path", "list_paths"]);
  const l2dPathOps = defineTool({
    name: "l2d_path_ops",
    label: "多段曲线与分支变形路径建模",
    description:
      "支持自动中轴与分支路径提取（extract_centerline/extract_branches）、控制点编辑、路径拆分/合并（split_path/join_path）、多网格绑定（bind_mesh/bind_multiple_meshes）、根锁与段刚度（set_root_lock/set_segment_stiffness）、弧长与横截面保形塑形烘焙（set_curvature/bake_keyforms）、多段延迟跟随链（create_follow_chain）、查询（preview_path/list_paths）与删除（delete_path）。全部写操作支持 dryRun。",
    parameters: Type.Object(
      {
        ops: Type.Array(Type.Record(Type.String(), Type.Unknown()), { minItems: 1 }),
        expectedRevision: Type.Optional(Type.Integer()),
      },
      { additionalProperties: false },
    ),
    execute: (_id, params, signal) => {
      const mutating = params.ops.some((op) => {
        if (!op || typeof op !== "object") return false;
        const dry = op.dryRun;
        if (dry !== undefined && typeof dry !== "boolean") {
          throw new Error("l2d_path_ops.dryRun 必须是 boolean");
        }
        return !READONLY_PATH_ACTIONS.has(String(op.action ?? "")) && dry !== true;
      });
      return invokeText("l2d_path_ops", params, mutating ? "AI: 分支路径建模" : "查询变形路径", mutating, signal);
    },
  });

  const READONLY_VARIANT_ACTIONS = new Set([
    "list_expressions",
    "eval_expression",
    "get_pose",
    "resolve_pose",
    "list_hit_areas",
  ]);
  const l2dVariantOps = defineTool({
    name: "l2d_variant_ops",
    label: "表情、Pose 互斥组、变体开关与 HitArea",
    description:
      "管理 Cubism 5.3 表情（list_expressions/upsert_expression/delete_expression/eval_expression）、互斥姿态组（get_pose/set_pose/resolve_pose）、时间线安全的互斥变体开关（create_variant_switch，展开至 ArtMesh OPACITY 通道）与命中区（list_hit_areas/upsert_hit_area/delete_hit_area，同步双字段）。全部写操作支持 dryRun 签发 previewToken。",
    parameters: Type.Object(
      {
        ops: Type.Array(Type.Record(Type.String(), Type.Unknown()), { minItems: 1 }),
        expectedRevision: Type.Optional(Type.Integer()),
      },
      { additionalProperties: false },
    ),
    execute: (_id, params, signal) => {
      const mutating = params.ops.some((op) => {
        if (!op || typeof op !== "object") return false;
        const dry = op.dryRun;
        if (dry !== undefined && typeof dry !== "boolean") {
          throw new Error("l2d_variant_ops.dryRun 必须是 boolean");
        }
        return !READONLY_VARIANT_ACTIONS.has(String(op.action ?? "")) && dry !== true;
      });
      return invokeText("l2d_variant_ops", params, mutating ? "AI: 编辑变体/表情/姿态" : "查询变体/表情/姿态", mutating, signal);
    },
  });

  const l2dRoundtripCompare = defineTool({
    name: "l2d_roundtrip_compare",
    label: "Cubism 5.3 往返一致性验证",
    description:
      "纯 TS 内存编译并解码 .cmo3/.moc3/.can3，验证实体 ID、多姿态顶点/透明度/绘制序漂移、Sidecar JSON 合法性与 losses；includeVisualDiff=true 返回 Original|Roundtripped|Diff 三联图。",
    parameters: Type.Object(
      {
        action: Type.Optional(Type.Literal("verify")),
        formats: Type.Optional(Type.Array(Type.Union([Type.Literal("cmo3"), Type.Literal("moc3"), Type.Literal("can3")]), { minItems: 1 })),
        runtime: Type.Optional(Type.Union([Type.Literal("Cubism53"), Type.Literal("Cubism50")])),
        poses: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Number()), { minItems: 1, maxItems: 16 })),
        vertexTolPx: Type.Optional(Type.Number({ minimum: 0 })),
        opacityTol: Type.Optional(Type.Number({ minimum: 0 })),
        drawOrderTol: Type.Optional(Type.Number({ minimum: 0 })),
        includeVisualDiff: Type.Optional(Type.Boolean()),
        target: Type.Optional(Type.String()),
        roi: Type.Optional(Type.Object({ x: Type.Number(), y: Type.Number(), width: Type.Number(), height: Type.Number() })),
        padding: Type.Optional(Type.Number({ minimum: 0 })),
        parameterValues: Type.Optional(Type.Record(Type.String(), Type.Number())),
        width: Type.Optional(Type.Integer({ minimum: 160, maximum: 1024 })),
        height: Type.Optional(Type.Integer({ minimum: 160, maximum: 1024 })),
        background: Type.Optional(Type.Union([Type.Literal("dark"), Type.Literal("light")])),
      },
      { additionalProperties: false },
    ),
    async execute(_id, params, signal) {
      const snapRes = await bridge.invoke(sessionId, "l2d_roundtrip_compare", { action: "snapshot" }, {
        label: "校验 Cubism 往返一致性",
        lock: false,
        signal,
      });
      const payload = snapRes.result as Record<string, unknown> | null;
      if (!payload || typeof payload !== "object" || !payload.rigIr) {
        throw new Live2dEditorError("l2d_roundtrip_compare 未收到浏览器 RigIR 快照", 502, "MISSING_RIG_IR");
      }
      const checked = runCubismRoundtripCheck(payload.rigIr, {
        formats: params.formats,
        runtime: params.runtime,
        poses: params.poses,
        vertexTolPx: params.vertexTolPx,
        opacityTol: params.opacityTol,
        drawOrderTol: params.drawOrderTol,
        includeVisualDiff: params.includeVisualDiff === true,
      });
      if (params.includeVisualDiff === true && checked.roundtripRigIr) {
        const diffRes = await bridge.invoke(
          sessionId,
          "l2d_roundtrip_compare",
          {
            action: "visual_diff",
            roundtripRigIr: checked.roundtripRigIr,
            target: params.target,
            roi: params.roi,
            padding: params.padding,
            parameterValues: params.parameterValues,
            width: params.width,
            height: params.height,
            background: params.background,
          },
          { label: "渲染往返视觉差分图", lock: false, signal },
        );
        const diffMeta = (diffRes.result && typeof diffRes.result === "object" ? diffRes.result : {}) as Record<string, unknown>;
        return imageToolResult("l2d_roundtrip_compare", { ...checked.report, visualDiff: diffMeta }, diffRes.images);
      }
      return textToolResult(
        checked.visualDiffSkipped
          ? { ...checked.report, visualDiffSkipped: checked.visualDiffSkipped }
          : checked.report,
      );
    },
  });

  const tools = [
    l2dGetContext,
    l2dInspect,
    l2dToolSchema,
    l2dTransaction,
    l2dCameraOps,
    l2dAutoRig,
    l2dSyncPsd,
    l2dPartOps,
    l2dDeformerOps,
    l2dMeshOps,
    l2dParameterOps,
    l2dPhysicsOps,
    l2dMotionOps,
    l2dGhostPreview,
    l2dRenderFrame,
    l2dRenderPoseGrid,
    l2dRenderRegion,
    l2dRenderVideo,
    l2dAnalyzeMotion,
    l2dWeightOps,
    l2dCurveOps,
    l2dSculptOps,
    l2dPathOps,
    l2dVariantOps,
    l2dUndoRedo,
    l2dExportCubism53,
    l2dRoundtripCompare,
    l2dOptimizeAtlases,
  ];

  return (pi) => {
    for (const tool of tools) {
      pi.registerTool(tool);
    }
  };
}
