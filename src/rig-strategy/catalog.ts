/** 建模策略唯一标识，决定源图预检阈值、拆图拓扑策略、视角边界与 AI 建模指令。 */
export type RigStrategyId =
  | "front-25d"
  | "three-quarter-sd"
  | "multi-view-turnaround"
  | "hybrid-pose-swap";

/** 目标交互式编辑器引擎类型。 */
export type RigEngine = "live2d-editor" | "spine-editor";

/** 建模策略不可兼容动作关键词配置，用于在预检和动作编写阶段提前预警透视穿帮。 */
export interface StrategyMotionConstraint {
  keywords: string[];
  reason: string;
  recommendedStrategies: RigStrategyId[];
}

/** 拆图前对称度预检阈值，使 3/4 侧或多视图策略不会因构图不对称而被误判失败。 */
export interface StrategySymmetryThreshold {
  passMin: number;
  warnMin: number;
  note: string;
}

/** 行业级建模策略完整规格，统一驱动后端预检、提示词注入与前端策略选择器。 */
export interface RigStrategySpec {
  id: RigStrategyId;
  name: string;
  shortLabel: string;
  badge: string;
  tagline: string;
  recommendedInputs: string;
  supportedEngines: RigEngine[];
  bestForMotions: string[];
  incompatibleMotionKeywords: StrategyMotionConstraint;
  preflightSymmetry: StrategySymmetryThreshold;
  headTopologyRule: string;
  softClothRule: string;
  viewBoundaryRule: string;
  promptDirectives: string[];
  quickStarterPrompt: Record<RigEngine, string>;
}

/** 策略动作兼容性检测结果。 */
export interface StrategyMotionCompatibilityResult {
  compatible: boolean;
  warnings: string[];
  recommendedStrategies: RigStrategyId[];
}

/** 全部受支持的建模策略 ID 列表（按推荐展示顺序排列）。 */
export const RIG_STRATEGY_IDS: readonly RigStrategyId[] = [
  "front-25d",
  "three-quarter-sd",
  "multi-view-turnaround",
  "hybrid-pose-swap",
] as const;

const RIG_STRATEGY_ID_SET = new Set<string>(RIG_STRATEGY_IDS);

/** 行业级 4 大建模策略规格表：将视角能力边界显式化，阻断用单面原画硬做跨视角动作的幻觉。 */
export const RIG_STRATEGIES: Record<RigStrategyId, RigStrategySpec> = {
  "front-25d": {
    id: "front-25d",
    name: "正面 2.5D · 立绘/互动",
    shortLabel: "正面 2.5D",
    badge: "立绘首推",
    tagline: "单张对称正面 A-Pose 实现呼吸、眨眼、微转头与上半身互动演出",
    recommendedInputs: "1 张正面 A-Pose 立绘（双臂自然斜下张开 35°–75°，中性睁眼微闭嘴）",
    supportedEngines: ["live2d-editor", "spine-editor"],
    bestForMotions: ["idle", "breath", "blink", "talk", "curious", "wave", "cheer"],
    incompatibleMotionKeywords: {
      keywords: ["run", "walk", "sprint", "奔跑", "行走", "跑动", "冲刺", "转身"],
      reason: "纯正面 A-Pose 缺少侧面纵深、跨步腿侧轮廓与远侧遮挡像素，强行做奔跑/行走/转身会产生纸片滑步与平面压缩畸变",
      recommendedStrategies: ["three-quarter-sd", "multi-view-turnaround"],
    },
    preflightSymmetry: {
      passMin: 0.72,
      warnMin: 0.55,
      note: "正面 2.5D 依赖左右对称底图实现均衡九宫格转头与双臂微摆（建议对称度 ≥ 0.72）",
    },
    headTopologyRule:
      "head_base 保持刚性颅骨（仅绑单一头部控制骨/旋转器），ear_L/ear_R 拆为独立图层垫于脑后；五官通过 2.5D 视差偏移（XYZ）表达微转头，禁止非均匀缩放压扁或耳骨拉扯头皮。",
    softClothRule:
      "短袖连体上衣（torso_shirt + sleeve_L + sleeve_R）与无裤装连体下身（lower_body）保持连续一体化网格，采用渐变/分支权重自然随动。",
    viewBoundaryRule:
      "仅在正面 ±25° 视差区间内活动；禁止用纯正面网格强行模拟侧面奔跑、侧向行走或大角度转身。",
    promptDirectives: [
      "严格限定在正面 2.5D 互动演出域（待机呼吸、眨眼笑眼、说话口型、歪头好奇、轻挥手/欢呼），不做侧面跑动步态。",
      "面部转头优先使用五官 2.5D 视差微位移与前后发层次错位，保持 head_base 颅骨轮廓稳定不变形。",
      "若画师临时要求奔跑、行走或转身，必须先提醒纯正面缺侧面纵深，建议切换 three-quarter-sd 或 multi-view-turnaround 策略并补全对应朝向素材。",
    ],
    quickStarterPrompt: {
      "live2d-editor": "按「正面 2.5D · 立绘/互动」策略在 Live2D 编辑器构建正交层级（BodyZ→BodyXY→HeadZ→HeadXY），单个变形器 ≤2 参数，十字键后合成四角并通过 3×3 多姿态 RSI 校验。",
      "spine-editor": "按「正面 2.5D · 立绘/互动」策略在骨骼编辑器完成 Spine 4.2 绑骨与动画：head_base 仅单骨刚性绑定、ear_L/ear_R 垫脑后独立随动，输出 3.00s 待机与 3.20s 好奇互动动作，并用 editor_render_frame 视觉自检。",
    },
  },
  "three-quarter-sd": {
    id: "three-quarter-sd",
    name: "3/4 微侧通用 · Q 版首选",
    shortLabel: "3/4 微侧",
    badge: "横版游戏通用",
    tagline: "单张 3/4 微侧 A-Pose 覆盖待机、行走、奔跑、跳跃与攻击全循环，支持 FlipX 镜像复用",
    recommendedInputs: "1 张 3/4 微侧（30°~45°）A-Pose 立绘（FlipX 左右朝向可镜像复用，前后侧肢体轮廓清晰）",
    supportedEngines: ["live2d-editor", "spine-editor"],
    bestForMotions: ["idle", "walk", "run", "jump", "attack", "curious", "dash"],
    incompatibleMotionKeywords: {
      keywords: [],
      reason: "3/4 微侧天然具备纵深透视与前后肢层次，可兼容常规待机、行走、奔跑、跳跃与轻攻击循环",
      recommendedStrategies: [],
    },
    preflightSymmetry: {
      passMin: 0.38,
      warnMin: 0.25,
      note: "3/4 微侧透视下远近侧轮廓天然不对称，对称度 ≥ 0.38 即为正常构图，不按正面标准误报",
    },
    headTopologyRule:
      "head_base 保持刚性颅骨不变形，远侧耳/近侧耳各自独立拆分并分列头部前后 drawOrder；五官按 3/4 透视中心做有限视差偏移。",
    softClothRule:
      "衣袖与躯干连体软布使用分支/轴向蒙皮网格，远侧臂/远侧腿与近侧臂/近侧腿严格拆分，避免跨步交叉时粘连。",
    viewBoundaryRule:
      "必须严格分离远侧（far-side）与近侧（near-side）drawOrder 渲染层序，并配置双脚地面 IK 锁定脚底防穿地打滑；水平 FlipX 即可左右转身。",
    promptDirectives: [
      "严格区分远侧与近侧肢体 drawOrder（远侧臂/腿/耳位于躯干或头底之后，近侧位于之前），避免迈步或摆臂时穿插错层。",
      "双腿配置双骨 IK 与根级脚底 IK 目标骨，行走/奔跑周期确保支撑脚贴地锁稳、腾空脚呈自然抬起弧线且首尾严格闭合。",
      "保持 head_base 刚性颅骨，禁止为追求跑动冲击感而压扁头部或让耳骨撕扯头底像素。",
    ],
    quickStarterPrompt: {
      "live2d-editor": "按「3/4 微侧通用」策略在 Live2D 编辑器配置远近侧部件绘制顺序与正交变形器层级，使用 l2d_render_pose_grid 校验 3×3 姿态与发丝物理。",
      "spine-editor": "按「3/4 微侧通用」策略在骨骼编辑器完成 Spine 4.2 绑骨：严格分离远近侧肢体/耳层 drawOrder 并装配双脚 IK 锁地，制作待机（3.00s）、行走（2.00s）与奔跑（1.60s）闭环动作。",
    },
  },
  "multi-view-turnaround": {
    id: "multi-view-turnaround",
    name: "多朝向分片 · 正+3/4 侧",
    shortLabel: "多朝向分片",
    badge: "跨视角演出",
    tagline: "多张朝向原画按 Skin/Slot 独立分片路由，彻底消除跨视角扭曲与纸片旋转",
    recommendedInputs: "2+ 张多朝向设定图/分视图（如正面立绘 + 3/4 侧 / 全侧面 / 背面，保持比例与身高基准线一致）",
    supportedEngines: ["live2d-editor", "spine-editor"],
    bestForMotions: ["turnaround", "walk", "run", "idle", "emote", "combat"],
    incompatibleMotionKeywords: {
      keywords: [],
      reason: "多朝向分片策略通过独立视角资产切换支持跨朝向演出",
      recommendedStrategies: [],
    },
    preflightSymmetry: {
      passMin: 0.35,
      warnMin: 0.2,
      note: "多朝向三视图/侧视图在预检阶段允许更低左右镜像度（≥ 0.35 放行），重点核对各朝向身高与留白对齐",
    },
    headTopologyRule:
      "每个朝向视图各自的 head_base 保持刚性颅骨且独立挂耳；严禁将正面 head_base 与侧面 head_base 混合进同一个可形变网格。",
    softClothRule:
      "各朝向视图独立维护自己的连续软布分支网格（如 front_torso、side_torso），通过 Skin 或 Slot 附件切换整体替换。",
    viewBoundaryRule:
      "严禁把正面像素与侧面像素混入同一个可形变 Mesh！跨朝向切换必须通过 Spine Skin / Slot 路由组（或 Live2D 部件显隐切换组）整体切分。",
    promptDirectives: [
      "按朝向建立清晰分组（如 front/ 与 side_3q/），每个朝向使用独立的附件与 Skin/Slot 路由，绝不混用正侧像素于同一网格。",
      "转身关键帧在动作过渡拐点切换朝向插槽或 Skin，配合 2–3 帧轻微缩放缓冲与衣摆跟随隐藏切换痕迹。",
      "严格统一多视图的脚底基准线（GND）与头部重心高度，防止切换朝向时角色身高跳变。",
    ],
    quickStarterPrompt: {
      "live2d-editor": "按「多朝向分片」策略在 Live2D 编辑器用独立 Part 隔离各朝向网格并配合 Pose/参数切换，通过 3×3 姿态矩阵逐朝向核验。",
      "spine-editor": "按「多朝向分片」策略在骨骼编辑器组织 Spine 4.2 工程：按 Skin/Slot 路由正面与 3/4 侧独立分片（严禁混入同一网格），对齐 GND 基准线并实现视角切换与多向动作。",
    },
  },
  "hybrid-pose-swap": {
    id: "hybrid-pose-swap",
    name: "骨骼+局部换件 · A-Pose+姿态图",
    shortLabel: "骨骼+局部换件",
    badge: "复杂手势首选",
    tagline: "标准 A-Pose 骨骼为主干，大角度遮挡或透视手势用独立变体/道具插槽无缝替换",
    recommendedInputs: "1 张标准 A-Pose 立绘 + 1 张目标姿态参考图或参考视频（用于精准补齐屈臂/握拳/持物换件）",
    supportedEngines: ["live2d-editor", "spine-editor"],
    bestForMotions: ["cheer", "attack", "skill", "video2rig", "emote", "interact"],
    incompatibleMotionKeywords: {
      keywords: [],
      reason: "支持通过局部换件扩展超出 A-Pose 旋转边界的复杂手势与道具动作",
      recommendedStrategies: [],
    },
    preflightSymmetry: {
      passMin: 0.45,
      warnMin: 0.28,
      note: "A-Pose 主体配合局部不对称手势参考时放宽对称阈值（≥ 0.45 放行），保留单侧换件空间",
    },
    headTopologyRule:
      "head_base 保持刚性颅骨与独立耳层；不同表情、吐舌或闭眼变体使用独立隐藏替换层挂载在 head_base 之上。",
    softClothRule:
      "基础 A-Pose 衣袖与下身维持连续软布分支网格；当替换大跨度屈臂件（如 腕B_胸前握拳）时，确保新部件袖口透视与主躯干材质颗粒一致。",
    viewBoundaryRule:
      "凡关节旋转超过 ±45° 或发生前后透视翻转（如垂臂变胸前屈肘握拳、手背转掌心），严禁硬旋转原网格，必须生成 variant/prop 隐藏替换插槽在过渡帧无缝换件。",
    promptDirectives: [
      "旋转幅度 ≤ ±45° 且透视一致的动作由主骨骼直接驱动；一旦超过 ±45° 或发生透视翻转，立即走补图生成独立 variant/prop 替换件。",
      "换件切换必须配合 0→0.3 过渡段收拢原部件、同步交叉切换 opacity/attachment，并保证新旧部件颗粒与描边粗细一致。",
      "道具（灯泡、武器、饰品）在 setup 态默认隐藏（defaultAttachment: null），仅在需要时刻通过插槽帧激活。",
    ],
    quickStarterPrompt: {
      "live2d-editor": "按「骨骼+局部换件」策略在 Live2D 编辑器以正交变形器驱动常规运动，超 ±45° 姿态使用独立 ArtMesh 与透明度关键形无缝替换。",
      "spine-editor": "按「骨骼+局部换件」策略在骨骼编辑器制作 Spine 4.2 工程：A-Pose 骨架驱动常规运动，大透视/超 ±45° 姿态通过多附件插槽（slots attachment 切换）无缝替换变体与道具。",
    },
  },
};

/** 运行时类型守卫：仅承认严格定义的 4 种行业建模策略 ID，拒绝隐式回退。 */
export function isRigStrategyId(value: unknown): value is RigStrategyId {
  return typeof value === "string" && RIG_STRATEGY_ID_SET.has(value);
}

/** 根据 ID 获取建模策略规格；未知 ID 显式抛出 Error，严格遵守 no-fallback 原则。 */
export function getRigStrategy(id: string): RigStrategySpec {
  if (!isRigStrategyId(id)) {
    throw new Error(`未知建模策略 ID: "${id}"（可选：${RIG_STRATEGY_IDS.join(", ")}）`);
  }
  return RIG_STRATEGIES[id];
}

/** 列出全部建模策略，或按目标引擎筛选并严格校验 engine 参数合法性。 */
export function listRigStrategies(engine?: RigEngine): RigStrategySpec[] {
  if (engine !== undefined && engine !== "live2d-editor" && engine !== "spine-editor") {
    throw new Error(`未知建模引擎: "${String(engine)}"（仅支持 live2d-editor 或 spine-editor）`);
  }
  const all = RIG_STRATEGY_IDS.map((id) => RIG_STRATEGIES[id]);
  return engine ? all.filter((s) => s.supportedEngines.includes(engine)) : all;
}

/** 解析表单或 JSON 中的可选建模策略字段；非空且非法时显式抛错，杜绝静默忽略或回退。 */
export function parseOptionalRigStrategy(raw: unknown): RigStrategyId | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new Error("rigStrategy 必须是字符串");
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (!isRigStrategyId(trimmed)) {
    throw new Error(`未知建模策略: "${trimmed}"（可选：${RIG_STRATEGY_IDS.join(", ")}）`);
  }
  return trimmed;
}

/**
 * 校验动作名称/意图文本与所选建模策略的透视边界是否冲突：
 * 对 camelCase/snake_case 进行分词后匹配，避免如 "trunk" 误命中 "run"。
 */
export function checkStrategyMotionCompatibility(
  strategyId: RigStrategyId,
  motionText: string,
): StrategyMotionCompatibilityResult {
  const spec = getRigStrategy(strategyId);
  const { keywords, reason, recommendedStrategies } = spec.incompatibleMotionKeywords;
  if (!keywords.length || !motionText.trim()) {
    return { compatible: true, warnings: [], recommendedStrategies: [] };
  }

  const normalized = motionText.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
  const asciiWords: string[] = [];
  const cjkWords: string[] = [];
  for (const kw of keywords) {
    if (/^[a-z0-9_-]+$/i.test(kw)) asciiWords.push(kw.toLowerCase());
    else cjkWords.push(kw);
  }

  const matched: string[] = [];
  for (const aw of asciiWords) {
    const escaped = aw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(?<![a-z])${escaped}(?:ning|ing|s)?(?![a-z])`, "i");
    if (re.test(normalized)) matched.push(aw);
  }
  for (const cw of cjkWords) {
    if (motionText.includes(cw)) matched.push(cw);
  }

  if (!matched.length) {
    return { compatible: true, warnings: [], recommendedStrategies: [] };
  }

  const recLabels = recommendedStrategies.map((id) => `${RIG_STRATEGIES[id].name}(${id})`).join(" 或 ");
  const msg =
    `建模策略「${spec.name}」与动作 "${motionText}"（命中关键词: ${matched.join(", ")}）存在透视边界冲突：${reason}` +
    (recLabels ? `；建议改用 ${recLabels}` : "");
  return {
    compatible: false,
    warnings: [msg],
    recommendedStrategies: [...recommendedStrategies],
  };
}

/**
 * 生成跨会话恒定生效的行业通用底层铁律提示词块：
 * 固化刚性颅骨、连续软布、视角边界与反几何作弊审计门禁四大原则。
 */
export function buildUniversalIndustryGuardrailsBlock(engine: RigEngine): string {
  if (engine !== "live2d-editor" && engine !== "spine-editor") {
    throw new Error(`未知建模引擎: "${String(engine)}"（仅支持 live2d-editor 或 spine-editor）`);
  }
  const engineAuditLine =
    engine === "live2d-editor"
      ? "拆层完成后确认遮挡补底无明显穿帮即可进入绑骨，按需用 `decompose_verify_rsi` / `decompose_pose_stress_rsi` 定位问题；关键阶段与导出前用 `l2d_render_pose_grid` 抽检多姿态并显式汇报 Cubism 5.3 `losses`。"
      : "拆层完成后确认遮挡补底无明显穿帮即可同步绑骨（按需用 `decompose_verify_rsi` / `decompose_pose_stress_rsi` 复查）；绑骨后对齐脚底地面，每个动作完成后用 `editor_render_motion_sheet` 与 `editor_render_frame` 复核穿地与闭环接缝，最终用 `editor_validate` 过 Spine 4.2 门禁。";

  return [
    "# 行业通用底层铁律（所有策略恒定生效）",
    "",
    "1. **刚性颅骨 + 独立耳层 + 五官 2.5D 视差（Rigid Cranium + Independent Ear Layers）**：`head_base`（头部/颅骨底图）保持刚体归属头控变形器/骨骼，避免拉伸成“橡皮头”；耳朵、前发、侧发、后发、五官按需独立分层，五官优先采用 2.5D 视差位移、眉眼弧变与独立口型/闭眼替换层，而不是暴力压扁眼球或嘴线。",
    "2. **按材质力学处理形变与拆层（Material-Appropriate Layering & Deformation）**：鼓励精细语义拆层（多层发束、飘带、衣领、袖口、裙褶、羽翼、饰品），按刚性（饰品/金属纯跟随）、半刚性（羽翼/扇子分段滞后）、弹性（耳/脸颊/呼吸回弹）、流体（发丝/飘带/裙摆发根固定发梢滞后）区分驱动方式；连续衣袖/裙摆连接处使用渐变权重避免生硬折角，切忌把所有部件糊成整块大层。",
    "3. **视角边界与透视换件（View-Boundary & Perspective Slot Swap）**：发生大幅屈臂、掌背翻转或跨朝向切换时，避免违反透视的暴力硬旋转，改用独立 `variant`/`prop` 插槽或分片过渡。",
    `4. **真实纹理补底与高效验收（Clean Inpainting + Non-Blocking Verification）**：严禁粘贴零颗粒纯色假补丁或保留未羽化刀切直边（优先使用 \`decompose_smart_inpaint(mode=\"auto\")\` 保留原画纹理与透明空隙）；严禁为敷衍检查把已拆图层合并回单层原画。${engineAuditLine}`,
  ].join("\n");
}

/** 根据选定策略与目标引擎渲染结构化策略约束提示词块，直接约束 AI 工具调用与决策边界。 */
export function buildStrategyPromptBlock(strategyId: RigStrategyId, engine: RigEngine): string {
  if (engine !== "live2d-editor" && engine !== "spine-editor") {
    throw new Error(`未知建模引擎: "${String(engine)}"（仅支持 live2d-editor 或 spine-editor）`);
  }
  const spec = getRigStrategy(strategyId);
  const incompatLine =
    spec.incompatibleMotionKeywords.keywords.length > 0
      ? `- **动作边界预警**：禁止在本策略下强行制作 \`${spec.incompatibleMotionKeywords.keywords.join(" / ")}\` 类动作——${spec.incompatibleMotionKeywords.reason}（推荐改用：${spec.incompatibleMotionKeywords.recommendedStrategies.join(" / ")}）。`
      : `- **动作兼容范围**：${spec.incompatibleMotionKeywords.reason}。`;

  return [
    `# 当前会话建模策略：${spec.name}（\`${spec.id}\`）`,
    "",
    `- **策略定位**：${spec.tagline}`,
    `- **建议输入素材**：${spec.recommendedInputs}`,
    `- **最适用动作**：${spec.bestForMotions.join("、")}`,
    incompatLine,
    `- **头耳拓扑规范**：${spec.headTopologyRule}`,
    `- **软布拓扑规范**：${spec.softClothRule}`,
    `- **视角切换边界**：${spec.viewBoundaryRule}`,
    "- **策略执行细则**：",
    ...spec.promptDirectives.map((d) => `  - ${d}`),
    `- **本引擎起步参考**：${spec.quickStarterPrompt[engine]}`,
  ].join("\n");
}
