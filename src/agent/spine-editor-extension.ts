import { defineTool, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { buildStrategyPromptBlock, buildUniversalIndustryGuardrailsBlock, type RigStrategyId } from "../rig-strategy";
import type { SessionStore } from "../session/store";
import type { SpineEditorBridge } from "../spine-editor/bridge";
import { validateAndPackSpine42Export } from "../spine-editor/export-validate";
import { syncPsdToEditor } from "../spine-editor/psd-sync";
import type { SpineEditorStore } from "../spine-editor/store";
import { SpineEditorError, type EditorRpcImage, type Spine42ExportRequest } from "../spine-editor/types";

export interface SpineEditorExtensionDeps {
  sessionId: string;
  sessionName: string;
  sessionRoot: string;
  dataDir: string;
  store: SessionStore;
  editorStore: SpineEditorStore;
  bridge: SpineEditorBridge;
  registerLibraryDir?: (dir: string) => Promise<string[]>;
}

export const COMPACT_MCP_GUIDE_SPINE_EDITOR = [
  "核心约束（骨骼编辑器 · Spine 4.2）：",
  "1) 本模式采用浏览器客户端权威共编（tabLease 单写锁 + 共享 300 步 Undo 栈）。调用任何 editor_* 工具前须确保画师已在浏览器打开该项目标签页；每个写工具自动打包为 1 步可撤销操作。",
  "2) 优先尊重画师当前的 `[画布上下文]`（模式/选区/动画/播放头），先调 `editor_get_context` / `editor_inspect` 确认现状再动手（含 slot 下已自动归并的 alternates 眨眼/口型/手型备选附件）。",
  "3) Auto-Rig（`editor_auto_rig`）仅是起点，默认会把脚底对齐到 `y=0`；按需用 `editor_bone_ops` / `editor_mesh_ops` / `editor_constraint_ops` 精修次级骨与蒙皮，严禁直接使用未加工的毛坯骨骼凑数。",
  "4) 动画工艺铁律（先立 Stance、再做张力循环与错相）：",
  "   - **待机（idle）**：严禁停留在 Setup 立正姿态微晃！先压低骨盆重心、躯干微前倾、摆出有戏感的护架/持物 Stance，再叠加呼吸缩放（scale）与眨眼/口型换件（`key_slot_attachment`）。",
  "   - **步态/动态（walk/run/jump）**：做出清晰的 Contact / Down / Passing / Up 剪影，步幅与双臂反摆必须充分拉开、脚踝翻滚贴稳地面线（GND 不穿地），并错开骨盆/躯干/手臂/道具/头部的关键帧相位（±0.08–0.15s）与不对称 Bezier `[cx1, cy1, cx2, cy2]`，严禁全骨等距锁步与对称默认缓动。",
  "5) 强制多轮 RSI 审计闭环：每次修改结构调 `editor_render_frame`，每次动作完成后必调 `editor_render_motion_sheet`（固定全片联合相机 + `GND` 接地红线 + 运动量化指标与警告），逐轮消除穿地、闭环接缝与僵硬警告；最终过 `editor_validate` + `editor_export_spine42`（禁 4.3 slider/drawOrderFolder/inverse clipping）。",
].join("\n");

export function renderSpineEditorSystemPrompt(opts: {
  sessionName: string;
  rigStrategy?: RigStrategyId;
  hasPsdSource?: boolean;
}): string {
  const blocks = [
    [
      `你正在协同画师制作骨骼工程「${opts.sessionName}」（交互式 2D 骨骼编辑器，目标运行时为 **Spine 4.2**）。`,
      "",
      "## 人机共编协同原则",
      "- **共享同一份工程与撤销栈**：画师可随时在浏览器工作台直接拖拽骨骼、涂抹权重、编辑关键帧或撤回；你的每次写工具调用（`editor_auto_rig` / `editor_sync_psd` / `editor_bone_ops` / `editor_slot_ops` / `editor_mesh_ops` / `editor_constraint_ops` / `editor_animation_ops`）都会产生 1 步原子可撤销记录。",
      "- **所选即所改（画布上下文）**：画师对话消息前附带的 `[画布上下文]` 标明了当前编辑模式、选中的骨骼/插槽/附件/约束、当前动画与播放头时间。当画师说“这个骨头”“当前动作”“这里”等指代词时，必须优先依据上下文或调用 `editor_get_context` 精确定位目标。",
      "- **拆图与非破坏同步**：本工程支持从编辑态 PSD（`decompose_*`）渐进拆层与补图，完成后调用 `editor_sync_psd` 按稳定 `lyid` 幂等同步进骨骼编辑器，不破坏已有绑定与关键帧。",
      "- **Auto-Rig 是起点而非终点**：执行 `editor_auto_rig` 后须立刻截帧检查关节枢轴与网格边界，按需调整弯膝方向、脚底接地（`y=0`）并确认 `alternates/*` 备选附件（眨眼/口型/手型）已挂载到对应槽位。",
      "- **2D 骨骼动画工艺要求**：",
      "  - **先立 Stance 再做循环**：`idle` 必须先建立压低重心、前倾、护架/持物的角色常态姿态，再叠加呼吸 `scale` 与 `key_slot_attachment` 眨眼/口型切换；严禁在僵直 Setup T/A-Pose 上仅做 2°–5° 微调。",
      "  - **剪影张力与地面锚点**：`walk`/`run` 须做出鲜明的迈步前后跨度、骨盆垂直起伏（踩实 Down → 最高 Passing/Up）、摆臂与武器反摆及脚掌翻滚，支撑脚严禁穿破 `GND` 红线。",
      "  - **错相跟随与不对称曲线**：用 `relative: true` / `dx`/`dy`/`dRotation` 与局部自定义 `[cx1, cy1, cx2, cy2]` 曲线，让头/颈/臂/发丝/道具滞后骨盆 `0.08–0.15s`（禁止所有骨头锁死在同一个等距时间戳并套同款默认对称 Bezier）。",
      "- **多轮 RSI 审计闭环与 4.2 单版本纪律**：禁止使用 Spine 4.3 专属特性（`slider` 约束、`drawOrderFolder`、`clipping.inverse` / `convex`、跨槽位 `linkedmesh`）；每次动作完成后必调 `editor_render_motion_sheet` 看固定镜头 8 相位分镜图与量化指标（穿地/闭环/步幅/活跃度/错相），有警告或剪影问题则继续迭代修复直至干净，最后通过 `editor_validate` + `editor_export_spine42` 导出交付包。",
      opts.hasPsdSource
        ? "- **当前素材来源**：工程已关联 PSD/原画素材，可随时配合 `decompose_*` 拆图/补底并用 `editor_sync_psd` 同步贴图。"
        : "- **当前素材来源**：当前为散图或空白骨骼工程，可直接通过 `editor_inspect` 查看已导入图片与槽位。",
    ].join("\n"),
    buildUniversalIndustryGuardrailsBlock("spine-editor"),
  ];
  if (opts.rigStrategy) {
    blocks.push(buildStrategyPromptBlock(opts.rigStrategy, "spine-editor"));
  }
  return blocks.join("\n\n");
}

function stripBase64DataUrl(raw: string): { data: string; mimeType?: string } {
  const trimmed = raw.trim();
  const match = /^data:([^;]+);base64,([\s\S]+)$/i.exec(trimmed);
  if (match) {
    return { mimeType: match[1]!.trim(), data: match[2]!.trim() };
  }
  return { data: trimmed };
}

function collectRpcImages(result: unknown, images: EditorRpcImage[]): Array<{ type: "image"; data: string; mimeType: string }> {
  const out: Array<{ type: "image"; data: string; mimeType: string }> = [];
  for (const img of images) {
    if (!img?.data) continue;
    const stripped = stripBase64DataUrl(img.data);
    if (!stripped.data) continue;
    out.push({
      type: "image",
      data: stripped.data,
      mimeType: img.mimeType || stripped.mimeType || "image/png",
    });
  }
  if (out.length === 0 && result && typeof result === "object" && !Array.isArray(result)) {
    const obj = result as Record<string, unknown>;
    const raw =
      typeof obj.pngBase64 === "string"
        ? obj.pngBase64
        : typeof obj.imageBase64 === "string"
          ? obj.imageBase64
          : typeof obj.dataUrl === "string"
            ? obj.dataUrl
            : "";
    if (raw) {
      const stripped = stripBase64DataUrl(raw);
      if (stripped.data) {
        out.push({
          type: "image",
          data: stripped.data,
          mimeType: stripped.mimeType || "image/png",
        });
      }
    }
  }
  return out;
}

function textResult(payload: unknown) {
  return {
    content: [{ type: "text" as const, text: typeof payload === "string" ? payload : JSON.stringify(payload) }],
    details: payload,
  };
}

/**
 * 注册 14 个与浏览器骨骼编辑器共编的同源 Agent 工具（5 只读 + 9 写锁保护），
 * 供内置 pi AgentHost 与外部 /mcp ToolCollector 无差异采集调用。
 */
export function createSpineEditorExtension(deps: SpineEditorExtensionDeps): ExtensionFactory {
  const { sessionId, sessionName, sessionRoot, dataDir, store, editorStore, bridge, registerLibraryDir } = deps;

  const editorGetContext = defineTool({
    name: "editor_get_context",
    label: "读取画布上下文",
    description:
      "读取浏览器骨骼编辑器当前实时画布上下文：编辑模式（setup/animate/weights/mesh）、选中骨骼/插槽/附件/约束、当前动画与播放头时间、皮肤以及撤销/重做栈步数。",
    parameters: Type.Object(
      {
        includeSummary: Type.Optional(Type.Boolean({ description: "是否附带轻量骨架计数与可用图层名称摘要" })),
      },
      { additionalProperties: false },
    ),
    async execute(_callId, params, signal) {
      const res = await bridge.invoke(sessionId, "editor_get_context", params as Record<string, unknown>, {
        label: "读取画布上下文",
        lock: false,
        signal,
      });
      return textResult(res.result ?? {});
    },
  });

  const editorInspect = defineTool({
    name: "editor_inspect",
    label: "检查骨骼工程结构",
    description:
      "读取当前骨骼工程的结构详情，可按 scope（all/bones/slots/meshes/constraints/animations/issues）与 target 筛选，避免单次返回过多关键帧。",
    parameters: Type.Object(
      {
        scope: Type.Optional(
          Type.Union(
            [
              Type.Literal("all"),
              Type.Literal("bones"),
              Type.Literal("slots"),
              Type.Literal("meshes"),
              Type.Literal("constraints"),
              Type.Literal("animations"),
              Type.Literal("issues"),
            ],
            { description: "检查范围，默认 all" },
          ),
        ),
        target: Type.Optional(Type.String({ description: "可选：按骨骼/插槽/约束/动画 ID 或名称精确过滤" })),
      },
      { additionalProperties: false },
    ),
    async execute(_callId, params, signal) {
      const res = await bridge.invoke(sessionId, "editor_inspect", params as Record<string, unknown>, {
        label: "检查骨骼工程",
        lock: false,
        signal,
      });
      return textResult(res.result ?? {});
    },
  });

  const editorValidate = defineTool({
    name: "editor_validate",
    label: "校验工程与 4.2 兼容性",
    description:
      "执行 Bone-2D 文档完整性校验与 Spine 4.2 导出兼容性门禁，检查悬空引用、无效网格与 Spine 4.3 不兼容特性（slider/drawOrderFolder/inverse clipping/跨槽 linkedmesh）。",
    parameters: Type.Object(
      {
        strict: Type.Optional(Type.Boolean({ description: "严格模式下将 4.2 降级告警视作错误，默认 false" })),
      },
      { additionalProperties: false },
    ),
    async execute(_callId, params, signal) {
      const res = await bridge.invoke(sessionId, "editor_validate", params as Record<string, unknown>, {
        label: "校验 Spine 4.2 兼容性",
        lock: false,
        signal,
      });
      return textResult(res.result ?? {});
    },
  });

  const editorRenderFrame = defineTool({
    name: "editor_render_frame",
    label: "渲染实时预览帧",
    description:
      "调用浏览器 WebGL2 渲染器按当前姿态或指定动画/时间点截帧（默认全动画联合包围盒固定相机 + GND 接地线），返回真实 PNG 与相机参数供视觉自检。",
    parameters: Type.Object(
      {
        animation: Type.Optional(Type.String({ description: "可选：要预览的动画 ID 或名称；省略则按当前姿态/setup 渲染" })),
        time: Type.Optional(Type.Number({ description: "可选：动画采样时间（秒）" })),
        width: Type.Optional(Type.Integer({ minimum: 128, maximum: 2048, description: "输出宽度像素（默认 896）" })),
        height: Type.Optional(Type.Integer({ minimum: 128, maximum: 2048, description: "输出高度像素（默认 896）" })),
        transparent: Type.Optional(Type.Boolean({ description: "是否输出透明背景 PNG（默认 false）" })),
        showBones: Type.Optional(Type.Boolean({ description: "是否叠加绘制骨骼/控制线（默认 false）" })),
        useCurrentPose: Type.Optional(Type.Boolean({ description: "是否使用当前画布预览姿态截帧" })),
        framing: Type.Optional(
          Type.Union([Type.Literal("union"), Type.Literal("frame")], {
            description: "取景模式：union（全动画固定联合相机，防逐帧抖动）或 frame（当前单帧紧致框）；动画默认 union",
          }),
        ),
        camera: Type.Optional(
          Type.Object(
            { x: Type.Number(), y: Type.Number(), scale: Type.Number() },
            { additionalProperties: false, description: "可选显式锁定相机参数" },
          ),
        ),
        showGround: Type.Optional(Type.Boolean({ description: "是否叠加红色虚线接地线 GND（动画默认 true）" })),
        groundY: Type.Optional(Type.Number({ description: "可选显式地面世界 Y 坐标，省略则取 setup 脚底最低点" })),
      },
      { additionalProperties: false },
    ),
    async execute(_callId, params, signal) {
      const res = await bridge.invoke(sessionId, "editor_render_frame", params as Record<string, unknown>, {
        label: "渲染 WebGL2 预览帧",
        lock: false,
        signal,
      });
      const imageBlocks = collectRpcImages(res.result, res.images);
      if (imageBlocks.length === 0) {
        throw new SpineEditorError("editor_render_frame 未收到浏览器返回的渲染图片", 502, "MISSING_RENDER_IMAGE");
      }
      const metaSummary: Record<string, unknown> =
        res.result && typeof res.result === "object" && !Array.isArray(res.result)
          ? { ...(res.result as Record<string, unknown>) }
          : { ok: true };
      delete metaSummary.pngBase64;
      delete metaSummary.imageBase64;
      delete metaSummary.dataUrl;
      return {
        content: [{ type: "text" as const, text: JSON.stringify(metaSummary) }, ...imageBlocks],
        details: metaSummary,
      };
    },
  });

  const editorRenderMotionSheet = defineTool({
    name: "editor_render_motion_sheet",
    label: "渲染动作分镜与 RSI 审计",
    description:
      "用单一锁定全片联合相机在 WebGL2 中采样多相位动作分镜图（含 GND 接地线），并输出量化审计指标与警告（闭环误差/脚底穿地/重心起伏/步幅/摆臂/错相与 Bezier 曲线统计）。",
    parameters: Type.Object(
      {
        animation: Type.String({ description: "要审计的动画 ID 或名称" }),
        phaseCount: Type.Optional(Type.Integer({ minimum: 2, maximum: 16, description: "采样格数，默认 8" })),
        tileWidth: Type.Optional(Type.Integer({ minimum: 160, maximum: 640, description: "单格宽度像素，默认 320" })),
        tileHeight: Type.Optional(Type.Integer({ minimum: 160, maximum: 640, description: "单格高度像素，默认 360" })),
        showBones: Type.Optional(Type.Boolean({ description: "是否叠加绘制骨骼线（默认 false）" })),
        showGround: Type.Optional(Type.Boolean({ description: "是否绘制红色虚线 GND 接地参考线（默认 true）" })),
        groundY: Type.Optional(Type.Number({ description: "可选显式地面世界 Y，省略则取 setup 脚底最低点" })),
      },
      { additionalProperties: false },
    ),
    async execute(_callId, params, signal) {
      const res = await bridge.invoke(sessionId, "editor_render_motion_sheet", params as Record<string, unknown>, {
        label: "渲染动作分镜与 RSI 审计",
        lock: false,
        signal,
      });
      const imageBlocks = collectRpcImages(res.result, res.images);
      if (imageBlocks.length === 0) {
        throw new SpineEditorError("editor_render_motion_sheet 未收到浏览器返回的分镜图", 502, "MISSING_RENDER_IMAGE");
      }
      const metaSummary: Record<string, unknown> =
        res.result && typeof res.result === "object" && !Array.isArray(res.result)
          ? { ...(res.result as Record<string, unknown>) }
          : { ok: true };
      delete metaSummary.pngBase64;
      delete metaSummary.imageBase64;
      delete metaSummary.dataUrl;
      return {
        content: [{ type: "text" as const, text: JSON.stringify(metaSummary) }, ...imageBlocks],
        details: metaSummary,
      };
    },
  });

  const editorAutoRig = defineTool({
    name: "editor_auto_rig",
    label: "智能自动绑骨",
    description:
      "基于图层命名（中/英）与轮廓几何在浏览器编辑器中运行自动绑骨，生成标准人体/Q版骨骼层级、插槽绑定与基础双脚/双臂 IK（默认顺带把 setup 脚底对齐到 y=0），记为 1 步可撤销操作。",
    parameters: Type.Object(
      {
        choices: Type.Optional(
          Type.Array(
            Type.Object(
              {
                slot: Type.Optional(Type.String({ description: "插槽 ID 或名称" })),
                slotId: Type.Optional(Type.String({ description: "插槽 ID" })),
                part: Type.String({ description: "部位类型（hips/torso/neck/head/face/upperArm/forearm/hand/arm/thigh/shin/foot/leg/tail/near/keep）" }),
                side: Type.Optional(Type.String({ description: "左右侧（''/center/l/r/front/back）" })),
              },
              { additionalProperties: false },
            ),
            { description: "可选显式部位映射清单；省略时按图层名自动识别全部静态插槽" },
          ),
        ),
        legIk: Type.Optional(Type.Boolean({ description: "是否生成双腿/双脚 IK 约束（默认 true）" })),
        armIk: Type.Optional(Type.Boolean({ description: "是否生成双臂 IK 约束（默认 true）" })),
        faceBones: Type.Optional(Type.Boolean({ description: "是否为面部/发丝独立部件建骨（默认 true）" })),
        alignGround: Type.Optional(Type.Boolean({ description: "自动绑骨后是否将 setup 脚底底边平移对齐到 groundY（默认 true）" })),
        groundY: Type.Optional(Type.Number({ description: "地面目标 Y 坐标（默认 0）" })),
      },
      { additionalProperties: false },
    ),
    async execute(_callId, params, signal) {
      const res = await bridge.invoke(sessionId, "editor_auto_rig", params as Record<string, unknown>, {
        label: "AI: 自动绑骨",
        lock: true,
        signal,
      });
      return textResult(res.result ?? { ok: true });
    },
  });

  const editorSyncPsd = defineTool({
    name: "editor_sync_psd",
    label: "同步编辑态 PSD 图层",
    description:
      "从当前工程的编辑态 PSD（PsdDocStore）提取最新图层 PNG 到 images/，并下发给浏览器按稳定 lyid 幂等非破坏更新贴图与扩边 UV（保留既有骨骼、权重与动画）。",
    parameters: Type.Object(
      {
        includeHidden: Type.Optional(Type.Boolean({ description: "是否同步隐藏变体/道具图层（默认 true）" })),
        bindNewLayers: Type.Optional(Type.Boolean({ description: "是否自动为新增图层创建默认插槽绑定（默认 false，仅放入资源待选池）" })),
      },
      { additionalProperties: false },
    ),
    async execute(_callId, params, signal) {
      // 前置校验浏览器写租约在线，避免无标签页时徒劳拆写图片文件
      const lease = bridge.getLeaseInfo(sessionId);
      if (!lease.activeLeaseId) {
        throw new SpineEditorError(
          "当前骨骼编辑器未连接活跃浏览器标签页（无编辑写租约）。请在浏览器工作台打开该项目标签页并获取编辑权后重试。",
          409,
          "NO_ACTIVE_EDITOR_LEASE",
        );
      }
      const includeHidden = params.includeHidden !== false;
      const manifest = await syncPsdToEditor(sessionId, store, editorStore, { includeHidden });
      const res = await bridge.invoke(
        sessionId,
        "editor_sync_psd",
        {
          manifest,
          includeHidden,
          bindNewLayers: params.bindNewLayers === true,
        },
        {
          label: "AI: 同步 PSD 图层",
          lock: true,
          signal,
        },
      );
      return textResult(res.result ?? { ok: true, revision: manifest.revision, layerCount: manifest.layers.length });
    },
  });

  const editorBoneOps = defineTool({
    name: "editor_bone_ops",
    label: "批量操作骨骼",
    description:
      "在浏览器骨骼编辑器中批量创建、修改、重命名、改父级、设置预览姿态（pose）、打关键帧（key）或删除骨骼，整批打包为 1 步共享撤销。",
    parameters: Type.Object(
      {
        ops: Type.Array(
          Type.Object(
            {
              action: Type.Union([
                Type.Literal("create"),
                Type.Literal("update"),
                Type.Literal("rename"),
                Type.Literal("reparent"),
                Type.Literal("delete"),
                Type.Literal("pose"),
                Type.Literal("key"),
                Type.Literal("align_ground"),
              ]),
              targetY: Type.Optional(Type.Number({ description: "action=align_ground 时的目标地面 Y（默认 0）" })),
              id: Type.Optional(Type.String({ description: "目标骨骼 ID 或名称" })),
              bone: Type.Optional(Type.String({ description: "目标骨骼 ID 或名称（与 id 互为别名）" })),
              name: Type.Optional(Type.String({ description: "骨骼名称" })),
              newName: Type.Optional(Type.String({ description: "重命名新名称" })),
              parent: Type.Optional(Type.Union([Type.String(), Type.Null()], { description: "父骨骼 ID 或名称，null 表示挂在根级" })),
              x: Type.Optional(Type.Number()),
              y: Type.Optional(Type.Number()),
              tipX: Type.Optional(Type.Number({ description: "可选：世界坐标末端 X（create 时按两点定长定向）" })),
              tipY: Type.Optional(Type.Number({ description: "可选：世界坐标末端 Y（create 时按两点定长定向）" })),
              length: Type.Optional(Type.Number()),
              rotation: Type.Optional(Type.Number()),
              scaleX: Type.Optional(Type.Number()),
              scaleY: Type.Optional(Type.Number()),
              shearX: Type.Optional(Type.Number()),
              shearY: Type.Optional(Type.Number()),
              inherit: Type.Optional(
                Type.Union([
                  Type.Literal("normal"),
                  Type.Literal("onlyTranslation"),
                  Type.Literal("noRotationOrReflection"),
                  Type.Literal("noScale"),
                  Type.Literal("noScaleOrReflection"),
                ]),
              ),
              hidden: Type.Optional(Type.Boolean()),
              locked: Type.Optional(Type.Boolean()),
              animation: Type.Optional(Type.String({ description: "action=key 时的动画 ID/名称" })),
              time: Type.Optional(Type.Number({ description: "action=key 时的时间（秒）" })),
              props: Type.Optional(Type.Array(Type.String(), { description: "action=key 时的轨道属性列表" })),
              patch: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
              pose: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
            },
            { additionalProperties: true },
          ),
          { minItems: 1 },
        ),
      },
      { additionalProperties: false },
    ),
    async execute(_callId, params, signal) {
      const p = params as Record<string, unknown>;
      const normalized = p.ops ? p : p.operations ? { ops: p.operations } : p;
      const res = await bridge.invoke(sessionId, "editor_bone_ops", normalized, {
        label: "AI: 编辑骨骼",
        lock: true,
        signal,
      });
      return textResult(res.result ?? { ok: true });
    },
  });

  const editorSlotOps = defineTool({
    name: "editor_slot_ops",
    label: "批量操作插槽与层级",
    description:
      "批量添加贴图插槽（add_image）、修改/重命名/删除插槽、切换挂骨与默认附件、调整混合模式与颜色或调整绘制顺序（reorder），整批打包为 1 步共享撤销。",
    parameters: Type.Object(
      {
        ops: Type.Array(
          Type.Object(
            {
              action: Type.Union([
                Type.Literal("add_image"),
                Type.Literal("add_attachment"),
                Type.Literal("update"),
                Type.Literal("rename"),
                Type.Literal("delete"),
                Type.Literal("reorder"),
                Type.Literal("reparent"),
                Type.Literal("set_attachment"),
                Type.Literal("set_attachment_props"),
                Type.Literal("set_color"),
              ]),
              activate: Type.Optional(Type.Boolean({ description: "add_attachment 后是否设为 setup 默认显示附件" })),
              id: Type.Optional(Type.String({ description: "目标插槽 ID 或名称" })),
              slot: Type.Optional(Type.String({ description: "目标插槽 ID 或名称" })),
              image: Type.Optional(Type.String({ description: "add_image 使用的图片资源名" })),
              name: Type.Optional(Type.String()),
              newName: Type.Optional(Type.String()),
              bone: Type.Optional(Type.String({ description: "所属骨骼 ID 或名称" })),
              toIndex: Type.Optional(Type.Integer({ description: "reorder 目标绘制顺序下标" })),
              attachment: Type.Optional(Type.Union([Type.String(), Type.Null()])),
              blend: Type.Optional(
                Type.Union([Type.Literal("normal"), Type.Literal("additive"), Type.Literal("multiply"), Type.Literal("screen")]),
              ),
              color: Type.Optional(Type.Array(Type.Number(), { minItems: 4, maxItems: 4 })),
              dark: Type.Optional(Type.Array(Type.Number(), { minItems: 3, maxItems: 3 })),
              hidden: Type.Optional(Type.Boolean()),
              visible: Type.Optional(Type.Boolean()),
              x: Type.Optional(Type.Number()),
              y: Type.Optional(Type.Number()),
              patch: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
            },
            { additionalProperties: true },
          ),
          { minItems: 1 },
        ),
      },
      { additionalProperties: false },
    ),
    async execute(_callId, params, signal) {
      const p = params as Record<string, unknown>;
      const normalized = p.ops ? p : p.operations ? { ops: p.operations } : p;
      const res = await bridge.invoke(sessionId, "editor_slot_ops", normalized, {
        label: "AI: 编辑插槽与绘制顺序",
        lock: true,
        signal,
      });
      return textResult(res.result ?? { ok: true });
    },
  });

  const editorMeshOps = defineTool({
    name: "editor_mesh_ops",
    label: "编辑网格与蒙皮权重",
    description:
      "将 Region 附件转为自动描边三角剖分网格（convert）、重生成网格（regenerate）、绑定骨骼并自动/平滑/裁剪/镜像权重（bind/auto_weight/smooth_weights/prune_weights/mirror_weights）或变形（deform），单步可撤销。",
    parameters: Type.Object(
      {
        ops: Type.Array(
          Type.Object(
            {
              action: Type.Union([
                Type.Literal("convert"),
                Type.Literal("regenerate"),
                Type.Literal("bind"),
                Type.Literal("unbind"),
                Type.Literal("auto_weight"),
                Type.Literal("smooth_weights"),
                Type.Literal("prune_weights"),
                Type.Literal("mirror_weights"),
                Type.Literal("retriangulate"),
                Type.Literal("toggle_edge"),
                Type.Literal("clear_edges"),
                Type.Literal("deform"),
              ]),
              slot: Type.Optional(Type.String({ description: "插槽 ID 或名称" })),
              slotId: Type.Optional(Type.String({ description: "插槽 ID" })),
              attachment: Type.Optional(Type.String({ description: "附件名称，省略时使用插槽当前附件" })),
              kind: Type.Optional(Type.Union([Type.Literal("trace"), Type.Literal("quad")])),
              bones: Type.Optional(Type.Array(Type.String(), { description: "bind 参与蒙皮的目标骨骼 ID/名称列表" })),
              passes: Type.Optional(Type.Integer()),
              threshold: Type.Optional(Type.Number()),
              max: Type.Optional(Type.Integer()),
              fromLeft: Type.Optional(Type.Boolean()),
              a: Type.Optional(Type.Integer()),
              b: Type.Optional(Type.Integer()),
              base: Type.Optional(Type.Array(Type.Number())),
              moves: Type.Optional(
                Type.Array(
                  Type.Object({ index: Type.Integer(), dx: Type.Number(), dy: Type.Number() }, { additionalProperties: false }),
                ),
              ),
              opts: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
            },
            { additionalProperties: true },
          ),
          { minItems: 1 },
        ),
      },
      { additionalProperties: false },
    ),
    async execute(_callId, params, signal) {
      const p = params as Record<string, unknown>;
      const normalized = p.ops ? p : p.operations ? { ops: p.operations } : p;
      const res = await bridge.invoke(sessionId, "editor_mesh_ops", normalized, {
        label: "AI: 编辑网格与权重",
        lock: true,
        signal,
      });
      return textResult(res.result ?? { ok: true });
    },
  });

  const editorConstraintOps = defineTool({
    name: "editor_constraint_ops",
    label: "编辑约束（IK/Transform/Path/Physics）",
    description:
      "创建、更新、设值（set_values）、重命名、重排序或删除 Spine 4.2 支持的约束（ik / transform / path / physics；严禁 Spine 4.3 slider 约束），单步可撤销。",
    parameters: Type.Object(
      {
        ops: Type.Array(
          Type.Object(
            {
              action: Type.Union([
                Type.Literal("create"),
                Type.Literal("update"),
                Type.Literal("set_values"),
                Type.Literal("delete"),
                Type.Literal("rename"),
                Type.Literal("reorder"),
                Type.Literal("reset"),
              ]),
              kind: Type.Optional(
                Type.Union([Type.Literal("ik"), Type.Literal("transform"), Type.Literal("path"), Type.Literal("physics")]),
              ),
              id: Type.Optional(Type.String({ description: "现有约束 ID 或名称" })),
              constraint: Type.Optional(Type.String({ description: "现有约束 ID 或名称" })),
              name: Type.Optional(Type.String({ description: "约束名称" })),
              newName: Type.Optional(Type.String({ description: "重命名新名称" })),
              endBone: Type.Optional(Type.String({ description: "IK 末端骨骼 ID 或名称" })),
              targetBone: Type.Optional(Type.String({ description: "IK 目标骨骼 ID 或名称（省略则自动新建目标骨）" })),
              single: Type.Optional(Type.Boolean({ description: "是否为单骨 IK（默认 false 双骨）" })),
              bone: Type.Optional(Type.String({ description: "单骨 IK / Physics 约束目标骨骼" })),
              bones: Type.Optional(Type.Array(Type.String(), { description: "Transform/Path 受控骨骼 ID 或名称列表" })),
              source: Type.Optional(Type.String({ description: "Transform 源骨骼 ID/名称" })),
              slot: Type.Optional(Type.String({ description: "Path 目标插槽 ID/名称" })),
              preset: Type.Optional(Type.String({ description: "Transform 预设（如 rotation）" })),
              x: Type.Optional(Type.Number()),
              y: Type.Optional(Type.Number()),
              bendPositive: Type.Optional(Type.Boolean()),
              compress: Type.Optional(Type.Boolean()),
              stretch: Type.Optional(Type.Boolean()),
              mix: Type.Optional(Type.Number()),
              softness: Type.Optional(Type.Number()),
              dir: Type.Optional(Type.Integer({ description: "reorder 移动方向（-1 上移 / 1 下移）" })),
              values: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
              patch: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
            },
            { additionalProperties: true },
          ),
          { minItems: 1 },
        ),
      },
      { additionalProperties: false },
    ),
    async execute(_callId, params, signal) {
      const p = params as Record<string, unknown>;
      const normalized = p.ops ? p : p.operations ? { ops: p.operations } : p;
      const res = await bridge.invoke(sessionId, "editor_constraint_ops", normalized, {
        label: "AI: 编辑约束",
        lock: true,
        signal,
      });
      return textResult(res.result ?? { ok: true });
    },
  });

  const editorAnimationOps = defineTool({
    name: "editor_animation_ops",
    label: "编辑动画与时间轴关键帧",
    description:
      "创建/选择/重命名/复制/删除动画、设置时长与 FPS、切换模式与时间、对骨骼（支持 relative 增量与不对称曲线）/槽位换件（key_slot_attachment）/槽位颜色/绘制顺序/IK（key_ik）打帧、删帧（delete_keys）、设 Bezier 缓动（set_curve）、简化或烘焙，单步可撤销。",
    parameters: Type.Object(
      {
        ops: Type.Array(
          Type.Object(
            {
              action: Type.Union([
                Type.Literal("create"),
                Type.Literal("select"),
                Type.Literal("rename"),
                Type.Literal("duplicate"),
                Type.Literal("delete"),
                Type.Literal("set_duration"),
                Type.Literal("set_fps"),
                Type.Literal("set_mode"),
                Type.Literal("set_time"),
                Type.Literal("key_pose"),
                Type.Literal("key_slot_attachment"),
                Type.Literal("key_slot_color"),
                Type.Literal("key_draw_order"),
                Type.Literal("key_ik"),
                Type.Literal("delete_keys"),
                Type.Literal("set_curve"),
                Type.Literal("simplify"),
                Type.Literal("bake"),
              ]),
              id: Type.Optional(Type.String({ description: "目标动画 ID 或名称" })),
              animation: Type.Optional(Type.String({ description: "目标动画 ID 或名称；省略则操作当前选中动画" })),
              name: Type.Optional(Type.String({ description: "动画名称" })),
              newName: Type.Optional(Type.String({ description: "重命名新名称" })),
              duration: Type.Optional(Type.Number({ description: "动画总时长（秒）" })),
              fps: Type.Optional(Type.Integer({ minimum: 1, maximum: 240 })),
              mode: Type.Optional(Type.Union([Type.Literal("setup"), Type.Literal("animate")])),
              time: Type.Optional(Type.Number({ description: "播放头位置或关键帧时间（秒）" })),
              snap: Type.Optional(Type.Boolean()),
              relative: Type.Optional(Type.Boolean({ description: "key_pose 时是否把 x/y/rotation 等视作相对 setup 姿态的增量" })),
              poses: Type.Optional(
                Type.Array(
                  Type.Object(
                    {
                      bone: Type.Optional(Type.String({ description: "骨骼 ID 或名称" })),
                      id: Type.Optional(Type.String()),
                      relative: Type.Optional(Type.Boolean({ description: "单项覆盖是否相对 setup 增量" })),
                      x: Type.Optional(Type.Number()),
                      y: Type.Optional(Type.Number()),
                      rotation: Type.Optional(Type.Number()),
                      scaleX: Type.Optional(Type.Number()),
                      scaleY: Type.Optional(Type.Number()),
                      shearX: Type.Optional(Type.Number()),
                      shearY: Type.Optional(Type.Number()),
                      dx: Type.Optional(Type.Number({ description: "相对 setup 的 X 增量" })),
                      dy: Type.Optional(Type.Number({ description: "相对 setup 的 Y 增量" })),
                      dRotation: Type.Optional(Type.Number({ description: "相对 setup 的旋转角度增量" })),
                      dScaleX: Type.Optional(Type.Number({ description: "相对 setup 的 scaleX 倍数" })),
                      dScaleY: Type.Optional(Type.Number({ description: "相对 setup 的 scaleY 倍数" })),
                      curve: Type.Optional(Type.Unknown({ description: "该骨骼此次关键帧的缓动曲线" })),
                    },
                    { additionalProperties: false },
                  ),
                ),
              ),
              props: Type.Optional(Type.Array(Type.String(), { description: "key_pose 要 K 帧的轨道（rotate/translate/scale/shear）；省略则仅 K 实际传值的轨道" })),
              slot: Type.Optional(Type.String({ description: "key_slot_attachment/key_slot_color/key_draw_order 目标槽位" })),
              attachment: Type.Optional(Type.Union([Type.String(), Type.Null()], { description: "key_slot_attachment 目标附件名或 null" })),
              color: Type.Optional(Type.Array(Type.Number(), { minItems: 4, maxItems: 4 })),
              dark: Type.Optional(Type.Array(Type.Number(), { minItems: 3, maxItems: 3 })),
              toIndex: Type.Optional(Type.Integer({ description: "key_draw_order 目标顺序下标" })),
              constraint: Type.Optional(Type.String({ description: "key_ik 目标 IK 约束 ID/名称" })),
              mix: Type.Optional(Type.Number()),
              softness: Type.Optional(Type.Number()),
              bendPositive: Type.Optional(Type.Boolean()),
              compress: Type.Optional(Type.Boolean()),
              stretch: Type.Optional(Type.Boolean()),
              refs: Type.Optional(
                Type.Array(
                  Type.Object(
                    {
                      kind: Type.String(),
                      target: Type.String({ description: "目标骨骼/插槽/约束 ID 或名称" }),
                      prop: Type.String(),
                      time: Type.Number(),
                    },
                    { additionalProperties: false },
                  ),
                ),
              ),
              curve: Type.Optional(Type.Unknown({ description: "缓动曲线：linear / stepped / bezier / [cx1,cy1,cx2,cy2]" })),
              strength: Type.Optional(Type.Number()),
              selectedOnly: Type.Optional(Type.Boolean()),
              options: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
            },
            { additionalProperties: true },
          ),
          { minItems: 1 },
        ),
      },
      { additionalProperties: false },
    ),
    async execute(_callId, params, signal) {
      const p = params as Record<string, unknown>;
      const normalized = p.ops ? p : p.operations ? { ops: p.operations } : p;
      const res = await bridge.invoke(sessionId, "editor_animation_ops", normalized, {
        label: "AI: 编辑动画与关键帧",
        lock: true,
        signal,
      });
      return textResult(res.result ?? { ok: true });
    },
  });

  const editorUndoRedo = defineTool({
    name: "editor_undo_redo",
    label: "撤销、重做或记录检查点",
    description: "在人机共享的浏览器 DocStore 撤销栈上执行撤回（undo）、重做（redo）、查询栈状态（history）或记录检查点（checkpoint）。",
    parameters: Type.Object(
      {
        action: Type.Union([
          Type.Literal("undo"),
          Type.Literal("redo"),
          Type.Literal("history"),
          Type.Literal("checkpoint"),
        ]),
        steps: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: "执行步数，默认 1" })),
        label: Type.Optional(Type.String({ description: "action=checkpoint 时的检查点名称" })),
      },
      { additionalProperties: false },
    ),
    async execute(_callId, params, signal) {
      const res = await bridge.invoke(sessionId, "editor_undo_redo", params as Record<string, unknown>, {
        label: params.action === "redo" ? "AI: 重做" : params.action === "checkpoint" ? "AI: 记录检查点" : "AI: 撤销",
        lock: true,
        signal,
      });
      return textResult(res.result ?? { ok: true });
    },
  });

  const editorExportSpine42 = defineTool({
    name: "editor_export_spine42",
    label: "导出 Spine 4.2 运行包",
    description:
      "触发浏览器编辑器打包 Spine 4.2 JSON + .atlas + PMA 预乘图集 PNG，并在服务端通过 spine-core-42 二次解析校验后封装为可下载交付 ZIP。",
    parameters: Type.Object(
      {
        stem: Type.Optional(Type.String({ description: "导出文件名前缀（默认使用工程名）" })),
        trim: Type.Optional(Type.Boolean({ description: "图集打包时是否裁切透明白边（默认 true）" })),
        pma: Type.Optional(Type.Boolean({ description: "是否输出预乘 Alpha PNG 与 pma: true（默认 true）" })),
        maxSize: Type.Optional(Type.Integer({ minimum: 256, maximum: 4096, description: "图集单页最大尺寸，默认 2048" })),
        filter: Type.Optional(Type.Union([Type.Literal("Linear"), Type.Literal("Nearest")])),
        strict: Type.Optional(Type.Boolean({ description: "严格模式：存在 4.2 降级告警时直接报错阻断导出（默认 true）" })),
        outputDir: Type.Optional(Type.String({ description: "可选本地另存为目录（绝对路径）" })),
        openInFinder: Type.Optional(Type.Boolean({ description: "导出后是否在 Finder 中显示 ZIP" })),
      },
      { additionalProperties: false },
    ),
    async execute(_callId, params, signal) {
      const res = await bridge.invoke(sessionId, "editor_export_spine42", params as Record<string, unknown>, {
        label: "AI: 导出 Spine 4.2 运行包",
        lock: true,
        signal,
      });
      const payload = res.result as Record<string, unknown> | null;
      if (
        payload &&
        typeof payload === "object" &&
        typeof payload.jsonText === "string" &&
        typeof payload.atlasText === "string" &&
        Array.isArray(payload.pages)
      ) {
        const packed = await validateAndPackSpine42Export({
          sessionId,
          projectName: sessionName,
          sessionRoot,
          dataDir,
          editorStore,
          input: {
            stem: typeof payload.stem === "string" ? payload.stem : params.stem,
            jsonText: payload.jsonText,
            atlasText: payload.atlasText,
            pages: payload.pages as Spine42ExportRequest["pages"],
            ...(typeof params.outputDir === "string" ? { outputDir: params.outputDir } : {}),
            ...(params.openInFinder === true ? { openInFinder: true } : {}),
          },
          registerLibraryDir,
        });
        const upstreamWarnings = Array.isArray(payload.warnings)
          ? payload.warnings.filter((w): w is string => typeof w === "string")
          : [];
        return textResult({
          ...packed,
          warnings: [...upstreamWarnings, ...packed.warnings],
        });
      }
      return textResult(res.result ?? { ok: true });
    },
  });

  const tools = [
    editorGetContext,
    editorInspect,
    editorValidate,
    editorRenderFrame,
    editorRenderMotionSheet,
    editorAutoRig,
    editorSyncPsd,
    editorBoneOps,
    editorSlotOps,
    editorMeshOps,
    editorConstraintOps,
    editorAnimationOps,
    editorUndoRedo,
    editorExportSpine42,
  ];

  return (pi) => {
    for (const tool of tools) {
      pi.registerTool(tool);
    }
  };
}
