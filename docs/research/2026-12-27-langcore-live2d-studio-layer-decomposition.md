# `Misakago/langcore-live2d-studio` 图层拆分（Layer Decomposition）机制深度源码调研

> 调研日期：2026-12-27  
> 目标仓库：<https://github.com/Misakago/langcore-live2d-studio>  
> 调研基线 `HEAD`：`ed9bac7d9dfe6778d2f4704fc6e0cacab9eafb78`（`2026-12-27 01:03:46 +0900`，`Merge pull request #760 from Misakago/test/ai-girls-real-layers`）  
> 开源协议：**AGPL-3.0-only**（见 `package.json#L5`、`LICENSE#L1-L2`；官方部分角色美术素材另附 CC BY-NC-ND 4.0）  
> 合规声明：本调研严格遵循 **Clean-Room** 原则，仅分析并记录公开仓库的架构思路与工程模式，**严禁在 `live2d-agent` 中复制、直译或衍生目标仓库的任何代码、提示词原文或美术资源**。

---

## 1. 核心结论（Executive Summary）

1. **零本地拆层模型路线：纯云端原生 RGBA 生成 + 确定性视觉后处理 + 浏览器组装**：
   - `langcore-live2d-studio` **不依赖** See-through、Ming-Image、SAM 或任何本地扩散/分割权重。其核心拆层路线完全建立在 **Google Gemini Interactions API（默认模型 `gemini-nano-banana-3`，简称 NB3）单次返回多张原生透明 RGBA PNG** 的能力之上（`scripts/nb3-batch-split/batch_split.py#L36-L37,L199-L209`）。
   - 仓库明确反对默认走“纯色背景 + Python 抠图”路线（`.agents/skills/nb3-live2d-studio/SKILL.md#L33-L45`、`.agents/skills/nb3-live2d-studio/references/nb3-part-decomposition.md#L10-L12`）：纯色背景易导致模型返回有损 JPEG，4:2:0 色度子采样会在深色线稿边缘混出暗橄榄/暗青杂边，且易生成画在像素里的“假棋盘格”。`#00FF00` 绿幕与纯白底边界漫水仅作为显式请求的旧素材/回退通道保留（`scripts/rigkit/index.mjs#L608-L717`、`docs/FAQ_REMAKE.md#L18-L20`）。

2. **四轮 DAG 批拆（`P1 → (P2 ∥ P3) → P4`）+ 单件重绘闭环 + 异构超采样存储**：
   - `batch_split.py` 用 4 次 API 调用（P1 全身 6 层 → P2 脸部 5 层 ∥ P3 头发 5 层 → P4 眼部 6 层）产出最多 21 个起步角色件与 1 张背景，补齐 47 件商业拓扑的剩余部件（口腔套件、闭眼、独立耳、颈影等）则通过 `batch_split.py --part` + `prompts/part.txt` 或头部放大裁切两步提示词逐件生成（`scripts/nb3-batch-split/batch_split.py#L46-L64,L620-L786,L820-L971`、`.agents/skills/nb3-live2d-studio/references/nb3-part-decomposition.md#L112-L178`）。
   - 工程上最有价值的三项抗失真机制是：① **强制 SIFT 相似变换配准 + float32 预乘仿射变换**（抑制 NB3 偶发 2–3× 缩放偏移与黑边晕，`batch_split.py#L301-L403`）；② **`parts_native/` 原生超采样切片 + 逻辑 `bounds` 映射**（眼睛等小件保留 1536 局部裁切的 4×–10× 清晰度，不经全画布降采样，`batch_split.py#L448-L538,L753-L761`）；③ **后发脸后覆盖专检与条件暗面衬底**（`check_rear_hair.py#L18-L87`，仅在 P1 脸后留洞时把 P3 Layer 4 衬在原后发下方）。

3. **端到端质量门禁直连播放器解析与视频评审**：
   - 打包侧由 `scripts/rigkit/` 提供原子目录切换（`createAtomicPackWriter`）、局部前景估计去溢色（`decontaminateEdges`）、眼白封闭小针孔自动修补（`healScleraPinholes`，`≤2%` 面积自愈、`>2%` 撕裂留待重绘）、纯数值解剖契约推导（`anatomy.mjs`）以及多维度静态审计（`audit-layers.mjs`，含 256 网格跨层双影检测、微尘膨胀、VRAM/尺寸硬上限、真实 `parseRigManifest` 校验与符号链接逃逸防护）。
   - 验收侧由 `scripts/qa/review-motion.mjs` + `review-schema.mjs` 将 60fps 渲染视频与母图对比，输出带 `part_ids`、`kind: "art_defect"`、`remedy: "repaint"` 与 `repaint_prompt` 的结构化裁决，形成“动态渲染发现瑕疵 → 定向 NB3 `--part` 单件重绘”闭环（`tests/nb3RepaintLoop.test.mjs#L31-L364`）。

4. **与 `live2d-agent` 互补明显**：
   - `live2d-agent` 在**本地 GPU 专用拆层加速（Ming-Image / See-through MCP）、高清原画可见区回填（`preserveSourcePixels` / `maskOnly`）、可逆材质剥离（`material-peel.ts`）与 1:1 关节几何完整性审计（`part-audit.ts`）**方面显著领先；而 `langcore-live2d-studio` 的 **SIFT 相似变换自动配准、后发遮挡专检与条件衬底、眼白针孔分档自愈、跨层双影重叠审计、两步参考小部件重绘及 WebGL2 非预乘导出** 非常值得 `live2d-agent` 按 Clean-Room 方式吸收。

---

## 2. 总体架构与技术路线

### 2.1 核心判断：纯生成式原生 RGBA 管线，无专用拆层模型

通过通读全仓脚本与依赖清单（`package.json#L22-L48`、`scripts/nb3-batch-split/batch_split.py`、`scripts/rigkit/`、`src/packages/`、`src/export/`），确认其技术路线如下：

- **无专用拆层模型**：不使用 See-through、Ming-Image-Design-Layer、LayerDiffuse 或本地分割/修补模型；全部图元拆分与遮挡补全均通过向 Gemini Interactions API 提交多图+结构化分层 Prompt，请求一次返回 2–6 张原生透明 `image/png` 完成（`batch_split.py#L194-L210`）。
- **原生 RGBA 优先，色度键严格降级为显式 Legacy**：`SKILL.md#L33-L45` 与 `nb3-part-decomposition.md#L11-L12,L99-L110` 强制规定默认必须请求原生 RGBA PNG，严禁静默降级为纯色背景抠图或有损 JPG；`loadRequiredPng`（`scripts/rigkit/index.mjs#L27-L44`）直接以魔数 `FF D8 FF` 拒收伪装 `.png` 的 JPEG；`detectFakeCheckerboard`（`index.mjs#L368-L400`）拒收绘制假透明棋盘格的图片。
- **双轨资产装配**：
  1. **离线工程管线（Python + Node `rigkit`）**：面向批量/高质量角色包，输出 `public/characters/<id>/`（`rig.json` schema 2 + `parts/*.png` + `avatar.png` + `LICENSE.md`）与 `src/characters/<id>/pack.json`。
  2. **浏览器纯前端自助拼装（`LayerAssemblerModal` + `layerAssembler.ts`）**：面向已有透明分层的画师或离线产物，零后端完成角色归类、锚点估算、蒙版连线、`parseRigManifest` 校验、即时预览与 ZIP 下载，并可通过 `exportCubismPackage` 反出分层 PSD（`writePsd`）与 Cubism 表达式包。

### 2.2 端到端数据流架构图

```mermaid
flowchart TD
    Master["母图输入\n3:4 正面中立立绘 (如 864x1152)"] --> P1["Pass 1: p1_body (2K 全图)\n返回 6 层: 背景/后发/身体/双臂/整头/头饰"]
    P1 --> Reg1["SIFT 特征配准 + 预乘仿射纠偏\nregister_layers / warp_rgba"]
    Reg1 --> HeadCrop["头部方形裁切 (1536x1536)\n限高 1.25*hw 防长鬓发拖垮比例"]

    HeadCrop --> P2["Pass 2: p2_face (5 层)\n其余/脸底/眉/整眼/鼻嘴"]
    HeadCrop --> P3["Pass 3: p3_hair (5 层, 与 P2 并行)\n其余/前发/右鬓/左鬓/脸后暗面发片"]

    P2 --> Reg2["SIFT 配准 (Layer0 兜底)\n映射回全画布"]
    P3 --> Reg3["SIFT 配准 + 长鬓发框外接续\n(P1 头部层框外 3% 重叠拼入 hair_side)"]

    Reg2 --> RearQA["check_rear_hair.py 专项质检\n脸部核心腐蚀区查缺口"]
    Reg3 --> RearQA
    RearQA -->|"有洞且有 P3 Layer4"| InsertFill["脸部+运动裕度内\nP3 暗面发片衬底合成"]
    RearQA -->|"仍有缺口"| RepairExit["返回非零退出码\n打印 --part back_hair 修复命令"]
    InsertFill --> EyeCrop["眼部方形裁切 (1536x1536)\n边长 1.4*eye_span (单眼 >=400px)"]
    RearQA -->|"无缺口"| EyeCrop

    EyeCrop --> P4["Pass 4: p4_eyes (6 层)\n裸肤/眼白/完整虹膜/高光/上睫+褶皱/下睫"]
    P4 --> Reg4["SIFT 配准 + split_lr 左右劈分\n双分辨率导出 parts/ + parts_native/"]

    Reg4 --> SinglePart["按需补齐 47 件规范\nbatch_split.py --part (--prompt/--ref/--layer)\n口腔4件套/闭眼/双耳/颈影"]
    SinglePart --> Rigkit["Node rigkit + recipe.mjs\n原生 Alpha 校验 / 去尘 / 去溢色 / 眼白修孔\nanatomy.mjs 推导 + createAtomicPackWriter 原子提交"]

    Rigkit --> Audit["audit-layers.mjs 静态门禁\n双影重叠 / 尘埃 / 针孔 / VRAM / parseRigManifest"]
    Audit --> MotionQA["capture-motion.mjs + review-motion.mjs\n60fps 渲染录制 + 多模态对照母图评审"]
    MotionQA -->|"art_defect + remedy:repaint"| SinglePart
    MotionQA -->|"pass"| Runtime["banana-live2d-player 渲染\n或 Cubism 分层 PSD 导出 (writePsd)"]

    ArtistPNG["画师已有对齐 RGBA PNG 组"] --> BrowserAsm["浏览器 LayerAssemblerModal\n角色猜测 / 自动锚点与 clipBy / 即时预览或导出 ZIP"]
    BrowserAsm --> Runtime
```

---

## 3. 分层策略与部件拆解拓扑

### 3.1 四轮分阶段批次设计与分工原因

NB3 Interactions API 单次调用上限为 **6 个图层**（Layer 0 为背景或“其余区域”，Layer 1–5 为独立透明前景件），同时在全图（如 `864×1152`）尺度下，嘴部仅约 `35px` 宽、单眼像素不足，直接全图拆分会导致睫毛与虹膜粘连或唇线溃散（`.agents/skills/nb3-live2d-studio/references/nb3-batch-split-template.md#L12-L26`、`nb3-part-decomposition.md#L116`）。因此拆解按依赖关系编排为 **4 轮有向无环图 `P1 → (P2 ∥ P3) → P4`**，每轮基于上一轮定位的局部包围盒放大至 `1536×1536` 精拆（`batch_split.py#L636-L692`）：

| 阶段 | Prompt 文件 | 输入规格 | 返回层数与内容 | 产出映射（`PARTS`） |
| :--- | :--- | :--- | :--- | :--- |
| **P1 全身** | `prompts/p1_body.txt` | 整图补边至最近支持比例（`1:1`/`2:3`/`3:4`/`9:16`），长边上限 2752px，请求 `2K` | 6 层：`0` 纯背景、`1` 后发+背后尾/翼/披风、`2` 躯干颈腿鞋（无手臂）、`3` 双臂与手持物、`4` 整个头（含五官/刘海/鬓发/人耳）、`5` 头饰（无则全透明） | `00_background`、`01_back_hair`、`02_body_inner`、`03_arms`、`15_headwear` + `ref_head_whole` |
| **P2 五官** | `prompts/p2_face.txt` | 基于 P1 Layer 4 头部 `robust_bbox` 裁正方形，**高度封顶 `1.25×hw`**，外扩 `1.15×`，缩放至 `1536×1536` | 5 层：`0` 其余、`1` 无五官无发干净脸底（含人耳/腮红）、`2` 双眉、`3` 整对眼睛、`4` 鼻+嘴 | `04_face_base`、`05_nose_mouth`、`11_brow_{R,L}` + `ref_eyes_whole` |
| **P3 头发** | `prompts/p3_hair.txt` | 与 P2 相同 `head_in` 裁切框，**与 P2 并发执行** | 5 层：`0` 其余（补全刘海下额头与眉毛）、`1` 前刘海+呆毛、`2` 画面左鬓发（角色右 `R`）、`3` 画面右鬓发（角色左 `L`）、`4` **新建脸后暗面发片**（仅作内部衬底） | `14_hair_bangs`、`12_hair_side_R`、`13_hair_side_L`；Layer 4 仅喂给 `check_rear_hair` |
| **P4 眼睛** | `prompts/p4_eyes.txt` | 基于 P2 Layer 3 整眼 `robust_bbox` 裁正方形，边长 `1.4×max(ew,eh)`，缩放至 `1536×1536`（要求单眼 ≥400px 宽） | 6 层：`0` 裸肤、`1` 双眼白（带上部软影、自然下弧）、`2` 完整圆形虹膜+瞳孔（无高光）、`3` 高光点、`4` 上睫毛+双眼皮褶皱、`5` 下睫毛+下眼睑线+内眼角线 | `06_eye_{R,L}_sclera`、`07_eye_{R,L}_iris`、`08_eye_{R,L}_highlight_main`、`09_eye_{R,L}_lashes_lower`、`10_eye_{R,L}_lashes_upper` |
| **单件补全** | `prompts/part.txt` | 目标局部包围盒 `1.4×` 方形裁切（`1536×1536`）+ 可选 `--ref` 参考图 | 2 层：`0` 移除目标部件并补全底层后的输入图、`1` 仅目标部件的透明 RGBA | 补全 47 件中未涵盖件（口腔 4 件套、`mouth_pout`、`eye_*_closed`、独立耳、颈影、双臂分拆、独立衣裙等）及修复瑕疵件 |

> **命名坐标系约定**：全局遵循 Live2D 角色自身视角——`_R` 表示角色右侧（画面左侧），`_L` 表示角色左侧（画面右侧）（`batch_split.py#L14,L541-L543`、`nb3-batch-split-template.md#L64`）。

### 3.2 商业级 47 件拓扑与运行时 `rig.json` 映射实证

仓库在 `.agents/skills/nb3-live2d-studio/references/nb3-part-decomposition.md#L14-L54` 定义了完整的 `zIndex 0..46` 47 件层级标准，并通过两个真实生产包体现其从 Schema 1 向 Schema 2 的演进：

| 对比维度 | `public/model/rig.json`（语核酱 LangCore v3） | `public/characters/ai-claude/rig.json`（AI Girls 现代产线） |
| :--- | :--- | :--- |
| **Schema 与坐标** | Schema 1（隐式），锚点与 `pivot` 采用归一化 `[0, 1]`，画布 `864×1152`（`#L2-L26`） | **`schema: 2`**，所有 `headPivot` / `neckPivot` / `pivot` / `bounds` 统一像素坐标，画布 `1152×1536`（留足顶部安全边距防移动端顶栏裁切，`#L1-L26,L837-L839`） |
| **部件总数与结构** | **47 件**（`zIndex 0..46`）：含独立 `ribbon_R`、`strap_R/L`、`hip_pouch_ribbon_L`、`cat_ear_R/L`、`ear_R/L`、每眼 9 层（含 `highlight_sub`、`starry`、`crease`、`closed`）、口腔 6 层（`cavity/tongue/teeth/lip_open/pout/closed`）、`ahoge` | **41 件**（`zIndex 0..40`）：`back_hair`→`body_inner`→`neck_shadow`→`skirt_pleated`→`jacket_torso`→`apron_recovered`（声明 `"role": "cloth_sway"`）→`collar_front`→`arm_R/L`→`ear_R/L`→`face_base`→`nose`→每眼 8 层（合并 `highlight_main`，省略 `highlight_sub`）→口腔 6 层→`brow_R/L`→`hair_side_R/L`→`hair_bangs`→`headdress_main` |
| **硬件蒙版（`clipBy`）** | `neck_shadow → body_inner`；左右 `iris / highlight_sub / highlight_main / starry → eye_{R,L}_sclera`；`mouth_tongue / mouth_teeth → mouth_cavity` | 完全一致的 Stencil 拓扑（`#L901,L1150,L1170,L1190,L1310,L1330,L1350,L1501,L1521`）；若含外露虎牙则严禁 `clipBy`，z 序置于 `mouth_cavity` 之上（`audit-layers.mjs#L628-L636`） |
| **触碰绑定与姿态约束** | 无 `grip`，有 `bust` 与 `faceTurn: { chinHeight: 0.98 }`（`#L27,L1074-L1076`） | `arm_L` 声明 `"grip": { "part": "skirt_pleated", "at": [773, 837] }`（`#L1011-L1018`），且在 `ai-girls.recipe.mjs#L186-L199` 强制校验该点在两层上均不透明；另有 `hairHang: 0.94`、`headRange`、`faceTurn: { chinHeight: 1.121, hairModel: "analytic" }`、`jawMesh`、`mouth` 及 12 条数组化 `physics.chains`（`#L40-L836`） |
| **高密网格与转头耦合** | `body_inner` `16×36`（三段颈弯防头颈脱离）、`neck_shadow` `42×26`、`eye_*_lashes_upper` `24×10`；启用 `faceTurn` 后 `face_base` 网格在渲染侧加密至 `28×28` 供 `SkullSurface` 曲面投影（`docs/FACE_TURN.md#L33-L41`） | 沿用 `body_inner` `16×36`、`back_hair` `16×14`、`face_base` `14×14`、`skirt_pleated` `16×14`、`arm_R/L` `10×14`，并结合 `anatomy.mjs` 数值推导消除引擎内角色硬编码分支 |

### 3.3 控制漂移、重绘误差与遮挡出血的工程策略

1. **提示词约束与安全词避坑**：
   - 每轮提示词首句锁定“保留原位置、比例、线稿与颜色，不重画可见像素”，同时按部件列表显式列出隐藏补全区（`nb3-batch-split-template.md#L92-L109`）：例如 `body_inner` 颈部向上伸入下颌约角色身高的 `2%`（`p1_body.txt#L5`，细化规范建议 `+24px`，`nb3-part-decomposition.md#L58`）；`arms` 补齐隐藏圆肩关节帽（`p1_body.txt#L6`）；`iris` 补成完整圆盘并擦除高光填虹膜色（`p4_eyes.txt#L5`）；`sclera` 补全被虹膜和睫毛遮挡部分且保留自然下弧（`p4_eyes.txt#L4`）。
   - 单件生成将 `Canvas lock` 放在提示词最前段以降低模型自动裁切居中概率（`nb3-part-decomposition.md#L69-L80`）。
   - 规避内容过滤：实测禁用 `girl` 与 `skull`（触发 `HTTP 400 prohibited_content`），改用 `anime character` 与 `top of the head`（`nb3-batch-split-template.md#L27`、`scripts/nb3-batch-split/README.md#L27`）。
2. **长鬓发截断零成本接续**：
   - P3 仅处理头部方框，垂至胸前的长鬓发或麻花辫会被下边截断。`batch_split.py#L694-L709` 从全图 P1 Layer 4（整头层）截取方框**之外**的像素（在底边保留 `3%` 重叠带防接缝），以方框中线 `cx = bx0 + bs // 2` 左右劈分，并把左右半截分别垫在 P3 的 `hair_side_R/L` **下方**合成（`ext.alpha_composite(p3_full[idx])`），无需额外 API 调用。
3. **口腔套件与闭眼的两步对齐法**：
   - `nb3-part-decomposition.md#L112-L163` 针对 `864×1152` 上嘴部过小问题，先将头部裁切并放大到 `≥1024×1024`（若原画张嘴则先闭合），**Step 1** 先在完整头部图上生成一张**不透明**张嘴参考图，**Step 2** 再将该参考图附为第二输入（对应 `batch_split.py --ref`）分别拆分 `mouth_cavity / mouth_teeth / mouth_tongue / mouth_lip_open`，从而保证 4 层轮廓共享同一几何基准；同时允许 `mouth_teeth` 与 `mouth_tongue` 略微超出开口边界，由硬件 Stencil `mouth_cavity` 裁剪遮蔽。
4. **单运动归属原则（Single Motion Owner）**：
   - `nb3-batch-split-template.md#L51-L57` 要求在装入 rig 前逐层隐藏复核：若隐藏前景层后，底图仍残留同一只手、袖口、丝带或背包带，必须从原图重拆（防摆动重影）；双手共持物品须独立成层并绑定双点 `grip`（`grip.at` + `grip.at2`）。

---

## 4. 核心源码机制拆解

### 4.1 `batch_split.py`：并发编排、缓存、重试与 SIFT 配准引擎

1. **API 协议与双层并发限流（`batch_split.py#L36-L40,L169-L291,L663-L692,L1178-L1204`）**：
   - 调用 `POST https://generativelanguage.googleapis.com/v1beta/interactions`，请求头带 `Api-Revision: 2026-05-20`，请求体开启 `generation_config: {"thinking_level": "high"}` 与 `response_format: {"type": "image", "aspect_ratio": aspect, "mime_type": "image/png", "image_size": "2K"}`。
   - 并发由外层角色池 `ThreadPoolExecutor(min(len(items), workers))` + 单角色内 `ThreadPoolExecutor(2)`（并行执行 `p2_face` 与 `p3_hair`）组成，所有网络请求共享全局 `threading.Semaphore(workers)`。
   - **关键工程细节**：`call_api()` 在 `with sem:` 块内仅包裹 HTTP 请求，遇到重试时先退出 `with sem:` **释放信号量后再 `time.sleep(retry_wait)`**（`#L207-L240`），避免失败退避期间占死并发名额；最多尝试 5 次，400 安全拦截（`prohibited`/`safety`/`blocked`）直接抛 `Blocked` 终止该图，其他 HTTP 错误退避 `30*(attempt+1)s`，超时/JSON 异常/返回层数不符/非原生透明或损坏 PNG 退避 `20*(attempt+1)s`，且末次失败不再空等。

2. **内容寻址缓存、原生透明门禁与原子落盘（`batch_split.py#L115-L189,L258-L289`）**：
   - `request_dir()` 对 `json([MODEL, URL, "2K", aspect, n_layers, prompt]) + input_png + extra_bytes` 求 SHA-256，落盘至 `raw/<pass>/<sha256>/`，确保提示词、参考图或模型变化时绝不误复用旧缓存。
   - `read_layer()`（`#L140-L146`）对所有前景层（`index >= 1`）硬性校验 `im.format == "PNG"`、`im.mode == "RGBA"` 且 `getchannel("A").getextrema()[0] < 255`（禁止全不透明）；解码全部通过后才用 `_atomic_write_bytes()`（写入 `.tmp` 临时文件 + `os.replace()`）提交缓存，杜绝半写入坏缓存；若已有损坏缓存，在线模式先清理同目录全套兄弟层再重试，离线（无 `GEMINI_API_KEY`）模式保留现场并报明确错误。

3. **强制 SIFT 配准与 float32 预乘仿射（`batch_split.py#L295-L403`）**：
   - 背景痛点：实测 17 张立绘中有 3 张的 P1 头部层被 NB3 自动放大 `2.1×–2.95×` 并偏移（`nb3-batch-split-template.md#L31`）。
   - `estimate_shift()`：线程局部 `cv2.SIFT_create(nfeatures=6000)`，对前景层 `a > 128` 掩码做 5×5 腐蚀避开透明边缘干扰，BFMatcher knnMatch（Lowe 比例阈值 `0.75`，至少 10 个好匹配），`cv2.estimateAffinePartial2D(..., method=cv2.RANSAC, ransacReprojThreshold=3.0, maxIters=5000)` 拟合 4 自由度相似变换（旋转+等比缩放+平移），要求 `inliers >= 10`。
   - `register_layers()`：
     - 误差在 `|scale - 1| < 0.006` 且 `|dx|, |dy| < 2px` 内跳过形变保持原像素；`scale` 超出 `(0.25, 4)` 拒绝误匹配；
     - 在局部裁切轮（`use_layer0=True`，即 P2/P3/P4 及 `--part`），若高光/睫毛等微小部件特征点不足（`M is None`），自动借用同轮 Layer 0（整幅背景/底图）的变换矩阵；
     - P1 配准后额外做防呆熔断：若头部层顶边 `hy0 > 0.5*H` 或宽度 `> 0.8*W` 直接抛异常中止，避免浪费后续 P2–P4 费用（`#L655-L657`）。
   - `warp_rgba()`（`#L327-L358`）：仅对非透明 `painted` 矩形区域做 `float32` **预乘 Alpha → `cv2.warpAffine(..., INTER_CUBIC)` → 解乘回直通 RGBA**，既加速计算又彻底消除透明边界插值产生的黑边光晕（由 `test_batch_split.py#L1339-L1355` 严格单测锁定）。

4. **双分辨率输出与左右劈分（`batch_split.py#L448-L561,L715-L762`）**：
   - `split_lr()`：以 P2 眼对中心 `cx` 两侧 `±0.2 * eye_pair_width` 为搜索窗，找 `alpha >= 16` 像素数最少的列（并列时取最接近 `cx` 者）切分 `_R`（画面左）与 `_L`（画面右），避免单眼可见部件被错误对半劈开。
   - `extract_native_part()`：直接从未经全画布缩放的原始轮次图层（如 `1536×1536` 的 P4 眼部层）按紧致 Alpha 包围盒（`alpha >= 16` + `2px` 留白 + 1px 外圈清零防采样渗色 + `max_dim=2048` 封顶）提取高清精灵至 `parts_native/`，同步把像素矩形精准换算成全画布逻辑坐标 `bounds: {x, y, w, h}` 与 `native_scale` 写入 `manifest.json`。

5. **单件定向重绘与事务保护（`batch_split.py#L820-L971`）**：
   - `repaint_part()` 统一承接两条入口：① `--part <id> --prompt "..." [--box x,y,w,h] [--ref ref.png]`（按 `manifest.json` 已有 `bounds` 或指定 `--box` 外扩 `1.4×` 方形裁切至 1536 调用 2 层 `part.txt`）；② `--part <id> --layer ext.png [--box x,y,w,h]`（离线接入外部透明 PNG，校验宽高比与 `--box` 偏差 `≤15%` 或与全图偏差 `≤8%` 后做 SIFT 配准）。
   - 若目标为 `back_hair`，自动触发 `_inspect_rear_hair()`；**若候选仍为 `repair` 且盘上已有先前合格文件，则拒绝覆写 `parts/`、`parts_native/`、`manifest.json` 与审视图**，仅保留 `rear_hair.png/.json` 诊断文件并抛异常退出（`#L940-L968`）。

### 4.2 `check_rear_hair.py`：后发覆盖专项质检与条件衬底

`inspect_rear_hair(back, face, out, insert=None)`（`scripts/nb3-batch-split/check_rear_hair.py#L18-L87`）专门解决 NB3 在 P1 中常把脸背后掏出人脸形空洞的问题（历史 17 图样本正面叠回色差仅 3.9–9.8，却有 8 套脸后有洞，证明低正面色差无法检测隐藏缺口，`nb3-batch-split-template.md#L8`）：

1. **脸部核心区提取**：在对齐的全画布 RGBA 上，对 `face` 的 `alpha > 128` 做连通域分析（`cv2.connectedComponentsWithStats`）取最大连通域，以短边 `5%` 为半径腐蚀（`cv2.erode`）得 `core`，排除噪点、耳尖与抗锯齿边缘。
2. **缺口统计与条件垫底**：统计 `core & (back_alpha < 128)` 为 `missing_before_insert`。仅当存在缺口且传入 P3 Layer 4 `insert` 时，将脸部掩码向外膨胀 `4 * radius` 构造“脸部+运动裕度”掩码，裁剪 `insert` 的 Alpha 后**垫在原 `back` 之下**（`Image.alpha_composite(fill, back)`），既填补空洞又 100% 保护原后发外轮廓与已画像素。
3. **明暗诊断与视觉验证产物**：在下颌以下区域（`y >= y + 0.6*h`）分别计算脸内 `behind_jaw_luma` 与脸外邻域 `nearby_luma` 中位数及差值 `luma_delta`（仅供人工复核定位）；在青绿色背景 `#438984` 上渲染 4 联图 `rear_hair.png`（`Rear only` / 脸左移 `-13%` / `Front` / 脸右移 `+13%`）与 `rear_hair.json`。CLI 退出码严格分离：`0=review`、`1=repair`、`2=缺少依赖`（`#L13-L16,L98-L99`）。

### 4.3 `rigkit`：去溢色、微尘清理、眼白修孔、原子打包与解剖推导

1. **通用边缘去溢色（`decontaminateEdges`，`scripts/rigkit/index.mjs#L467-L597`）**：
   - 先由 `growEdgeDistance`（`#L406-L445`）从透明像素边界做 BFS 生成切比雪夫距离图（`0=透明`，`1..edgeRing=边缘环`，`255=深层不透明内域`）。
   - 对环带内每个待处理像素，在 `fgRadius` 邻域内优先均值采样深层内域像素（退而采样更内侧不透明像素）估计局部纯前景原色 `F`。
   - 将像素颜色 `C` 投影到 `keyRgb → F` 向量上得到参数 `t` 与正交残差 `residual`：
     - 若 `|F - K| <= minKeyDist`（默认 `60`，保护白色蕾丝/白发不被白底去边误伤）或 `t >= 0.97` 或残差超限，跳过不改；
     - 默认模式（`updateAlpha: false, maxAlpha: 250`）仅反解半透明边缘的直通 RGB（`F + residual / max(t, 0.35)`），**保持所有不透明内域像素与边缘 Alpha 逐位不变**；
     - 绿幕模式（`updateAlpha: true, maxAlpha: 255`）同步以 `af = clamp(t, 0, 1)` 更新边缘 Alpha 并执行反混。
2. **三段式绿幕抠图与去绿边（`chromaKeyGreen`，`scripts/rigkit/index.mjs#L608-L690`）**：
   - **Pass 1**：按 `greenness = g - max(r, b)` 区分硬键（`>=58` 且 `g>=135`）与软过渡（`smoothstep(14, 58)`），顺手做初步 G 通道抑制。
   - **Pass 2**：对硬键掩码建 3px 切比雪夫距离图，覆盖 JPEG 4:2:0 污边区域，并实测背景像素均值作为真实 `keyRgb`。
   - **Pass 3**：调用 `decontaminateEdges(..., { edgeRing: 2, updateAlpha: true, maxAlpha: 255 })` 做局部前景反混，再对 `1..3px` 环带按阶梯系数 `DESPILL_KEEP = [0, 0.25, 0.5, 0.75]` 压制残余绿溢。
3. **Alpha 微尘清理与眼白封闭针孔分档自愈（`index.mjs#L91-L246`）**：
   - `cleanAlphaDust(png, threshold = 7)`：将 `alpha <= 7` 像素 RGBA 全清零，防止噪点撑大裁切 `bounds`。
   - `healScleraPinholes(rgba, w, h, { alphaThreshold = 200, maxHoleRatio = 0.02 })`：从图像四边发起 4-连通 BFS 标记全部外部半透明/透明区，其余 `alpha < 200` 像素即为**严格封闭内孔**；当 `holeRatio <= 2%` 时，从周边不透明眼白像素向内逐层波前均值填充为 `alpha = 255`，**外轮廓抗锯齿像素逐位不变**；当 `holeRatio > 2%` 时判定为大面积撕裂，返回 `tear_exceeds_limit` 且**一字节不改**，倒逼人工走 `--part` 重新生成。
4. **原子角色包写入器与生产配方（`index.mjs#L723-L993`、`scripts/recipes/ai-girls.recipe.mjs`）**：
   - `createAtomicPackWriter` 在临时 `.staging` 目录同时支持全画布自动裁切（`2px` pad）与超采样 `nativePng + bounds`（`saveNativePart` + 可选 `autoCropNative` 按比例重映射逻辑框），对 `*_sclera` 默认自动触发 `healScleraPinholes`，拒绝重复部件 ID，自动剔除 0.9 废弃字段，并在全部文件落盘校验后通过 `renameSync`（原目录先改名 `.backup`）原子替换目标目录。
   - `ai-girls.recipe.mjs#L168-L199` 在打包前额外执行两道硬断言：① 逐像素扫描 `face_base` 非透明区，断言 `back_hair` 在对应逻辑坐标处 `alpha >= 128`；② 校验每个 `grip.at`/`grip.at2` 触点在施力层与受力层均落在非透明像素上。
5. **无物种硬编码的解剖推导（`scripts/rigkit/anatomy.mjs`）**：
   - `measureRigGeometry()`（`#L261-L325`）纯从 `rig.json` 几何尺寸量算 `eyeSpan`（钳位 `40..120px`）、`faceHeightRatio`、`chinHeight`（钳位 `0.5..1.5`）与可见长发下垂倍数 `maxHairV = (y + h - eyeMidY) / clampedEyeSpan`。
   - `deriveAnatomyRigPatch()`（`#L387-L482`）将抽象 Phase 0 `anatomy.json` 编译为播放器原生数值补丁：如 `faceHeightRatio >= 0.28` 自动识别 Q 版缩减 `headRange`；`maxHairV > 1.6` 自动分档推导 `hairHang`（`0.65 / 0.82 / 0.92`）；将 `hairWeight / clothWeight / tailWeight`（`light/medium/heavy`）映射为 `DEFAULT_PHYSICS_CHAINS` 的数组化刚度/阻尼系数，严禁输出已废除的 `mouthBlepClosed` 或对象映射型 `physics.chains`。

### 4.4 浏览器端图层组装协议（`layerAssembler`）

面向不走 Python 脚本、手头已有对齐透明 PNG/WebP 分层的用户，仓库在前端内置了零后端拼装引擎：

- **内存受控解码（`src/packages/layerAssemblerBrowser.ts#L60-L125`）**：`decodeLayerImageFile` 优先使用 `createImageBitmap(file, { premultiplyAlpha: 'none' })` 解码，在 2D Canvas 读像素后立即按 `alpha > 0` 裁出最小非透明矩形 `region`，只保留有效像素缓冲，大幅降低多张 2K–4K 稀疏全画布图层的浏览器内存占用。
- **角色归类与强校验（`src/packages/layerAssembler.ts#L99-L727`）**：
  - 将 `banana-live2d-player` 的 55 个标准 `RigRole` 分为 9 组，并为每个角色内置默认 `DEFAULT_Z_ORDER` 与分组；
  - `guessPartRoleFromFilename()`（`#L437-L478`）先去序号前缀调用播放器 `roleFromName()`，若落入泛型/兜底角色再经同义词规则 `matchSynonymRole()`（覆盖 `eyewhite/bangs/fringe/blep/sleeve` 等常见画师命名）细化并结合左右词缀确定 `side`；
  - `validateAssemblyLayers()`（`#L558-L727`）严格拒绝尺寸不一致（`CANVAS_MISMATCH`）、空透明层（`EMPTY_LAYER`）、超量部件、缺少基础层（`MISSING_BASE_LAYER`），重复角色自动加序号并给非阻塞告警。
- **纯几何锚点与自动布线（`layerAssembler.ts#L741-L934,L1133-L1249`）**：
  - `estimateRigAnchors()` 从 `face_base / body_inner / neck_shadow / sclera / mouth` 的 Alpha 包围盒直接推算 5 大锚点，按角色自动填充 `clipBy`（眼球相关→同侧 `sclera`、牙舌→`mouth_cavity`、`neck_shadow`→`body_inner`），根据 `sclera - iris` 宽高余量保守计算 `eyeGaze` 活动幅度，根据 `eyeSpan` 计算 `bangsShadow` 偏移，按 `clamp(round(dim/48), 4, 24)` 生成网格密度。
  - 最终组装前强制通过 `parseRigManifest()` 边界校验，输出同一份 `ZipEntry[]` 供 `LayerAssemblerModal.tsx`（`#L298-L355`）一键下载 ZIP 或即时注入工作台预览（通过 `commitPreviewPacksIfMounted` 防止弹窗提前关闭导致 ObjectURL 泄漏）。

### 4.5 PSD 合成与 Cubism 导出链

1. **WebGL2 无预乘直通像素回读（`src/export/cubismExport.ts#L96-L144`）**：
   - 浏览器 2D Canvas `drawImage + getImageData` 会经历预乘 Alpha 舍入，导致低 Alpha 边缘颜色失真。`StraightAlphaReader` 创建离屏 `WebGL2RenderingContext` + FBO，显式关闭 `UNPACK_PREMULTIPLY_ALPHA_WEBGL` 与色彩空间转换，通过 `gl.readPixels` 读取原始直通 RGBA，仅当纹理与目标导出尺寸不等或 WebGL2 不可用时才回退 `readViaCanvas`。
2. **面积加权统一分辨率导出（`cubismExport.ts#L244-L329`）**：
   - 鉴于现代角色包中不同部件超采样倍率不一（身体 `3×`、眼睛可达 `10×`），导出器计算每个部件的倍率 `round(bm.width / bounds.w)` 并按逻辑面积加权投票，取覆盖面积最大的整数倍率作为 PSD 画布基准（上限 `30000×30000`），其余部件重采样对齐。
3. **直通合成与纯净预览（`src/export/psdComposite.ts#L4-L40`、`cubismExport.ts#L30,L306-L307`）**：
   - `compositeOver()` 以直通公式 `oa = sa + da*(1-sa)` 叠加可见层生成 PSD 合并预览图，但主动排除隐藏层及 `ALTERNATE_STATE_PART`（`eye_*_closed`、`eye_*_starry`、`mouth_pout/cavity/teeth/tongue/lip_open`），确保 PSD 缩略图呈自然中立表情而全部替换态仍作为独立图层保留。
4. **纯 TS 零依赖 PSD 编码与表达式包（`src/export/psdWriter.ts#L29-L247`、`cubismExport.ts#L82-L94,L331-L398`）**：
   - `writePsd()` 直接拼装 Photoshop v1 `8BPS` 二进制流：8-bit RGB + Alpha 4 通道、每扫描行手写 `packBitsRow` RLE 压缩、以**负图层数**（`-doc.layers.length`）告知宿主机合并图首 Alpha 为透明通道、写入 4 字节对齐 ASCII Pascal 名及 `8BIM luni` UTF-16BE Unicode 真实层名；刻意不写分组/蒙版/效果，输出最通用的扁平光栅 PSD。
   - 同 ZIP 打包 `expressions/*.exp3.json`（相对中性态增量 + `Blend: "Add"`，防止 `Overwrite` 冻结面捕眨眼）、`parts.json`、`parameters.json`、`reference/{vowels,expressions,pose-checks}.json`、`PROMPT.md` 与 VTS 转换脚本。

---

## 5. 质量门禁与测试体系

### 5.1 静态分层审计门禁（`scripts/rigkit/audit-layers.mjs`）

`auditRigDirectory()` 在打包后、合入前执行覆盖像素、语义、性能、契约与安全 5 大维度的机器可读审计（支持 `--json`、`--overlap-warn`、`--anatomy`）：

| 门禁维度 | 校验代码 | 核心算法与阈值 | 级别与处置 |
| :--- | :--- | :--- | :--- |
| **跨层双影重复** | `DUPLICATE_OVERLAP_PAIR`（`#L173-L289,L801-L833`） | 将所有可见层投影到 `256` 宽统一网格，按 `shouldCompareOverlapPair` 排除合法母子/裁剪/替换态/光影/底图对后，若 `overlapRatio >= 0.45` 且 `meanRgbDiff < 28` 触发告警 | Warning；`remediation` **明确指向 `batch_split.py --part <lower>` 重绘**，禁止代码盲填（由 `tests/nb3RepaintLoop.test.mjs#L303-L364` 锁定） |
| **眼白封闭针孔** | `SCLERA_PINHOLE`（`#L333-L377,L764-L781`） | 对 `*_sclera` 层四边 4-连通 BFS 计算严格封闭内部 `alpha < 200` 像素数 | Warning；提示用 `--part` 重生成实心眼白 |
| **微尘与框膨胀** | `ALPHA_DUST`（`#L291-L331,L745-L762`） | 扫描 `1 <= alpha <= 7` 像素占比（`>=32px` 且 `>=5%`）或导致包围盒膨胀 `>=4px` | Warning |
| **构图与长发物理** | `EYE_FRAMING_OUT_OF_RANGE` / `HAIR_HANG_RECOMMENDED`（`#L476-L506`） | 眼位竖向比超出 `[0.20, 0.36]`；或可见长发 `maxHairV > 1.6` 却未配 `hairHang`/`faceTurn` | Warning |
| **命名/语义/废弃键** | `TEETH_UPPER_CLIPPED` / `TAIL_UNCLASSIFIED` / `PROP_HAND_SUBSTRING` / `UNKNOWN_*_KEY` / `DEPRECATED_*`（`#L449-L686`） | 检查虎牙误裁剪、非 `whale_tail*` 尾巴漏标 `role: "tail"`、`prop_handbag` 非词边界误匹配、0.9 废弃字段 | Warning / Note |
| **硬契约与安全** | `CLIPBY_TARGET_MISSING` / `GRIP_TARGET_MISSING` / `INVALID_HAIR_MODE_ROLE` / `LEGACY_PHYSICS_CHAINS_OBJECT` / `RUNTIME_PARSE_FAILED` / `INVALID_PART_SRC`（`#L463-L845`） | 校验引用闭环、数组型 `physics.chains`、实调 `parseRigManifest()` 解析校验、路径清理前注入检测与 `realpathSync` 符号链接逃逸拦截 | **Error**（阻断退出码 1） |
| **分辨率与显存预算** | `PART_DIM_EXCEEDED` / `PACK_VRAM_WARN` / `PACK_VRAM_HARD`（`#L727-L742,L846-L860`、`scripts/perf-budget-config.mjs#L15-L21`） | 单件边长硬上限 `2048px`；估算 Mipmap VRAM（`w*h*4*4/3`）超 `48 MiB` 告警、超 `128 MiB` 报错 | Error / Warning |
| **解剖契约一致** | `ANATOMY_CONTRACT_DRIFT`（`#L862-L890`、`anatomy.mjs#L487-L568`） | 对比 Phase 0 `anatomy.json` 预期补丁与实装 `rig.json` 是否缺失字段 | Warning / Error |

### 5.2 动态渲染评审与 NB3 重绘闭环

`scripts/qa/capture-motion.mjs`、`review-motion.mjs` 与 `review-schema.mjs` 构建了第二道动态防退化闭环（由 `tests/nb3RepaintLoop.test.mjs` 验证）：

1. **增量同步与哈希指纹**：`syncPackToDist` 将改动后的角色包精确同步至 `dist/`、清除孤儿文件并计算确定性 SHA-256 `packHash`，确保录制与评审指向同一资产版本（`nb3RepaintLoop.test.mjs#L204-L299`）。
2. **客观运动能量 + 接触表证据包**：`review-motion.mjs#L166-L202` 用 `ffmpeg` 计算去 HUD 后逐帧亮度绝对差（`tblend=all_mode=difference`）并自动提取超过局部中位数 `3×` 的突刺帧（`motion.json`），同时生成 `15fps` 6×4 接触表弥补多模态模型视频低帧率抽帧短板。
3. **受约束的 `part_ids` 裁决与定向重绘**：`buildReviewSchema(partIds)`（`scripts/qa/review-schema.mjs#L3-L79`）将当前 `rig.json` 的真实部件 ID 注入 JSON Schema 枚举，对比原画 `--master` 识别 `kind: "art_defect"`，输出 `remedy: "repaint" | "rig" | "none"` 及可直接喂给 `batch_split.py --part` 的 `repaint_prompt`，将视觉 QA 问题精确闭环回单件重绘。

### 5.3 自动化单测防退化矩阵

- `tests/batchSplit.test.mjs` → 桥接执行 `scripts/nb3-batch-split/test_batch_split.py`（1455 行，覆盖 CJK/Windows 保留名去重、嵌套输出防自递归、重试前释放信号量、坏缓存/不透明前景自愈、`extract_native_part` 超采样、SIFT 半分辨率配准、预乘仿射零黑边、`--part`/`--ref`/`--layer` 失败不覆写旧件）与 `test_rear_hair.py`（基于真实 `ai-gpt` 资产验证 `inspect_rear_hair` 与请求指纹）。
- `tests/rigkitDecontaminate.test.mjs`：验证白边暗线去晕不损不透明内域、白蕾丝豁免，并用随机尺寸/孔洞率/环宽矩阵对比暴力真值距离图验证 BFS `growEdgeDistance` 零偏差。
- `tests/rigkitAndAudit.test.mjs`（1385 行）：覆盖 `cleanAlphaDust`、`healScleraPinholes`（5px 针孔自愈外 AA 位级一致 vs >20% 撕裂拒修）、`createAtomicPackWriter` 字段白名单、`anatomy.mjs` 边界校验、`auditRigDirectory` 全量错误/告警码与符号链接逃逸、`writeZip` 边界安全。
- `tests/nb3RepaintLoop.test.mjs`：锁定评审 Schema、`review-motion --dry-run --master`、`syncPackToDist` 及 `audit-layers` 修复建议必须指向 NB3 `--part`。

---

## 6. 与 `live2d-agent` 当前拆图链路对比与 Clean-Room 借鉴建议

> **开源许可红线提醒**：`Misakago/langcore-live2d-studio` 使用 **AGPL-3.0-only** 许可证。`live2d-agent` 在吸收下文架构思想时，**必须完全独立设计与编写代码及提示词（Clean-Room Implementation）**，不得复用、翻译或抄袭其源码、正则表达式、具体提示词模板或角色素材。

### 6.1 架构能力横向对比

| 维度 | `langcore-live2d-studio`（AGPL-3.0） | `live2d-agent`（当前仓库现状） | 优劣势研判 |
| :--- | :--- | :--- | :--- |
| **核心拆层引擎** | 纯云端 `gemini-nano-banana-3` 4 轮原生 RGBA 生成（零自托管 GPU），加 `--part` 单件补全 | 多引擎混合：统一异步 GPU MCP 网关（`services/decompose-mcp/server.py`：`Ming-Image-0.2-Design-Layer` + `See-through`）+ 材质剥离（`src/decompose/material-peel.ts`）+ 智能原位补底（`src/decompose/smart-ops.ts`、`service-gen-ops.ts`）+ 批量多边形切层（`batchSplitOp`） | `live2d-agent` 不绑死单一闭源多图层生图 API，具备本地 GPU 槽位拆层与可逆编辑优势；但在无 GPU 仅配云端多模态生图时，尚缺多轮分阶段自动编排模板 |
| **可见像素保真度** | 无原画可见区强制回贴；依赖模型自守“不重画可见区” + SIFT 对齐，历史样本正面叠回色差 `3.9–9.8` | 极强：`src/decompose/layer-postprocess.ts` 提供 `preserveSourcePixels`（按上层透射率 `smoothstep` 回填高清原画）、`maskOnly`（100% 原画取色）、`preserveSourceAlpha`、`exclusiveOwnership`；`material-peel.ts` 提供全局中位数色偏补偿 + CIE Lab 环带配色 + 可逆 Porter-Duff 反解 | **`live2d-agent` 显著领先**，应继续巩固“可见区像素绝对忠于原画”护城河 |
| **空间配准与局部超采样** | 每轮强制 SIFT + RANSAC 相似变换拉回 + float32 预乘仿射；双轨输出 `parts/` + `parts_native/`（局部 1536 裁切保留 4×–10× 清晰度与逻辑 `bounds`） | `service-accel-ops.ts` 与 `material-peel.ts` 仅校验等比画幅并做双线性缩放，**缺少针对生图网关随机微幅缩放/平移漂移的特征点自动配准**；`PsdDocStore` 统一全画布像素空间，无独立超采样精灵机制 | `langcore` 在对抗生图几何漂移与眼/嘴小件清晰度保护上更成熟 |
| **抠图与边缘去溢色** | 原生 Alpha 优先 + 假棋盘格拦截；`decontaminateEdges` 通过局部前景估计 `F` 投影到 `K→F` 线段反混去白/绿边（不损内域）；3-Pass `chromaKeyGreen` | `src/decompose/chroma-key.ts` 实现四边 BFS 连通色度键（绿/蓝/纯纸底）+ 3px 过渡带通道反混 + Despill + Color Bleed；`service.ts#L604` 提供 `defringeEdge` | 两者思路接近，`live2d-agent` 的四边 BFS 连通防内部误抠很稳，但可补强“假棋盘格检测”与“局部前景向量投影去白边” |
| **遮挡补全与修补** | 强调“首次拆分即带隐含补全”；`check_rear_hair.py` 专检脸后空洞并条件垫入 P3 暗面发片；`healScleraPinholes` 分档自愈眼白针孔（`≤2%`） | `smartInpaintOp` 按缺口面积（`6000px` 阈值）自动分流本地 EDT 纹理延拓（`localBleedLayerOp`）或生成式原位补底（`inpaintLayerOp`，带切口暗线检测与遮罩外逐字节冻结）；`clonePatchLayer` 仿射克隆补底 | `live2d-agent` 补底工具链更丰富、可控性更强；但缺“脸后后发覆盖专检”与“蒙版层小针孔分档自愈” |
| **质量门禁与视觉自检** | `audit-layers.mjs`（256 网格跨层双影重叠检测、微尘、针孔、VRAM、语义、真实播放器解析）+ `review-motion.mjs`（60fps 视频能量尖峰 + 母图对比→`repaint_prompt` 闭环） | 确定性 RSI 4 件套（`src/decompose/rsi.ts`：合图/5×差分热图/明暗棋盘格/4 列接触表 + RMSE + 遮罩外零漂移）+ 1:1 关节完整性审计（`src/decompose/part-audit.ts`：平坦假补丁/刀切直边/V 型缺角/内部黑线拼接疤）+ 4 面板极端姿态压测（`runPoseStressRsiAction`） | 高度互补：`live2d-agent` 静态几何/纹理门禁极强，但缺少“跨层双影重复巡检”与“姿态/动画问题结构化映射到单层重绘” |
| **浏览器组装与 PSD 导出** | 浏览器零后端 `LayerAssembler`（55 角色自动归类/锚点/蒙版/即时预览/ZIP）；WebGL2 FBO 无预乘直通读像素 + 纯 TS `writePsd` + Cubism 表达式包 | `PsdDocStore` 基于不可变修订树直接落盘/导出 PSD，并与双编辑器（Live2D/Spine）原生直连 | `live2d-agent` 编辑器一体化程度更高；其前端导出或浏览器像素读取场景可借鉴 WebGL2 非预乘回读思路 |

### 6.2 面向 `live2d-agent` 的 Clean-Room 工程借鉴建议

1. **在生图剥离与原位补底入口增加“特征点相似变换预配准 + 预乘仿射”**
   - **落点**：`src/decompose/inpaint-adapter.ts` / `src/decompose/material-peel.ts`（或独立纯 TS/OpenCV-WASM 工具模块）。
   - **做法**：在执行 `peelMaterial` 差分或 `inpaintLayerOp` 融合前，若外部生图网关返回图像存在微小缩放或平移，对非编辑参照区提取角点/特征并拟合 RANSAC 4-DOF 相似变换（设定微小位移直通死区与合理缩放门限），再用预乘 Alpha 浮点重采样拉回基准网格，消除“假差异”并避免边缘暗晕。
2. **为 RSI / 部件审计补齐“跨层双影重叠巡检（Duplicate Overlap Audit）”**
   - **落点**：`src/decompose/rsi.ts` 或 `src/decompose/part-audit.ts`。
   - **做法**：将所有可见非变体图层降采样投影到低分辨率网格（如 `256` 宽），排除合法 `clipping`、底图层及阴影/光效层，检测两层在重叠区同时满足“高面积重叠 + 低平均 RGB 差异”的异常对，直接在 RSI 报告中给出涉及的 `lyid` 对，并建议调用 `reassignMask(mode="deduplicate"|"subtract")` 或 `regenerateLayer` 自动消重。
3. **增加“遮罩/眼白封闭针孔分档自愈”与“假棋盘格前置拒收”**
   - **落点**：`src/decompose/layer-cleanup.ts`、`src/decompose/preflight.ts`、`src/decompose/service-quality.ts`。
   - **做法**：① 在上传素材与生图返回解码阶段新增边界交替灰白检测，第一时间拦截假透明棋盘格；② 对眼白、口腔内壁等裁剪蒙版层，通过边界 BFS 识别严格封闭内孔：面积占比低于保守阈值（如 `≤2%`）时仅做向内波前均值修补且严格冻结外轮廓抗锯齿像素，超出阈值则显式报错触发补底或重拆，杜绝渲染时蒙版漏洞。
4. **增设“脸后后发覆盖率专检 + 移位诊断面板”**
   - **落点**：`src/decompose/part-audit.ts` / `src/decompose/pose-stress-rsi.ts`。
   - **做法**：当图层清单同时存在后发与脸底时，在脸底最大连通域向内腐蚀后的核心区自动统计后发 `alpha < 128` 缺口像素数，并在姿态压测或专项审视图中渲染“单独后发 + 脸底左右刚性平移”诊断联图；发现空洞时引导用 `smartInpaint` 或局部暗面发片衬底修补，且严格保留原后发外轮廓。
5. **强化小部件（眼/口）局部高密拆层与两步共享参考工作流**
   - **落点**：`src/decompose/service-accel-ops.ts`（`runAcceleratorEnhanced` 的 ROI 模式）与 `src/decompose/service-gen-ops.ts`（`generateVariantOp`）。
   - **做法**：利用已有 ROI 局部加速能力，针对眼部与口型建立“自动按包围盒外扩放大至 ≥1024px 推理 + 内容寻址缓存防重复计费”的专用编排；生成多部件口型变体时采用“先生成单张闭合/张嘴对齐参考图，再以该参考图驱动各子层剥离/生成”的两步法，提升张嘴唇线与口腔内壁的几何一致性。
6. **打通“视觉/姿态门禁 → 结构化单层修复指令”闭环**
   - **落点**：`src/decompose/pose-stress-rsi.ts`、`src/decompose/part-audit.ts`、`src/decompose/service.ts`。
   - **做法**：让 `jointsAudit` 与 `poseStress` 不仅输出人类可读字符串 `issues[]`，同时输出绑定真实 `lyid` 枚举的结构化修复建议（如 `{ lyid, defectKind, suggestedAction: "regenerate" | "smart_inpaint" | "reassign_mask" | "seam_polish", roi }`），并在重绘/替换候选未通过复检时自动保持原修订不变，形成高可靠的自治拆图闭环。

---

## 7. 一手源码索引（基线 `ed9bac7d9dfe6778d2f4704fc6e0cacab9eafb78`）

| 分类 | 仓库相对路径 | 核心符号与关键行号 |
| :--- | :--- | :--- |
| **工作流与规范** | `.agents/skills/nb3-live2d-studio/SKILL.md` | Phase 1–6 全流程与 NB3 原生 RGBA 强制门禁（`#L29-L66,L103-L112`） |
| **47 件规范与提示词** | `.agents/skills/nb3-live2d-studio/references/nb3-part-decomposition.md` | 47 件层级表（`#L14-L54`）、原生 RGBA/Canvas Lock（`#L65-L97`）、口腔/闭眼两步法（`#L112-L178`） |
| **4 轮批拆规范** | `.agents/skills/nb3-live2d-studio/references/nb3-batch-split-template.md` | 4 轮拓扑与裁切规则（`#L12-L28`）、SIFT 配准（`#L30-L43`）、长鬓发接续与重绘规则（`#L45-L127`） |
| **最佳实践与专题** | `docs/LIVE2D_BEST_PRACTICES.md`、`docs/FACE_TURN.md`、`docs/FAQ_REMAKE.md` | 38/47 件绑定与 `head9Axis`、`SkullSurface` 曲面投影、纯白底漫水回退与单件补齐表 |
| **Python 批拆引擎** | `scripts/nb3-batch-split/batch_split.py` | `PARTS`（`#L46-L63`）、`request_dir`（`#L115`）、`call_api`（`#L169-L291`）、`estimate_shift`/`warp_rgba`/`register_layers`（`#L301-L403`）、`extract_native_part`（`#L448-L538`）、`split_lr`（`#L541-L561`）、`process`（`#L620-L786`）、`repaint_part`（`#L820-L971`） |
| **提示词模板** | `scripts/nb3-batch-split/prompts/{p1_body,p2_face,p3_hair,p4_eyes,part}.txt` | 各轮原生 RGBA 分层与遮挡补画约束、P3 Layer 4 暗面发片定义 |
| **后发专项质检** | `scripts/nb3-batch-split/check_rear_hair.py` | `inspect_rear_hair`（`#L18-L87`）、CLI 退出码（`#L13-L16,L90-L99`） |
| **生产配方参考** | `scripts/recipes/ai-girls.recipe.mjs` | `unpackPack`（`#L87-L140`）、`buildPack` 及后发/grip 像素校验（`#L142-L250`） |
| **Rigkit 后处理** | `scripts/rigkit/index.mjs` | `loadRequiredPng`（`#L27`）、`cleanAlphaDust`（`#L91`）、`healScleraPinholes`（`#L121`）、`saveNativePart`（`#L273`）、`hasNativeAlpha`/`detectFakeCheckerboard`（`#L352-L400`）、`decontaminateEdges`（`#L467-L597`）、`chromaKeyGreen`（`#L608-L690`）、`createAtomicPackWriter`（`#L723-L993`） |
| **解剖推导与契约** | `scripts/rigkit/anatomy.mjs` | `validateAnatomy`（`#L82`）、`measureRigGeometry`（`#L261`）、`deriveAnatomyRigPatch`（`#L387`）、`auditAnatomyContract`（`#L487`） |
| **静态分层审计** | `scripts/rigkit/audit-layers.mjs` | `shouldCompareOverlapPair`/`projectPartToGrid`/`measureGridOverlap`（`#L173-L289`）、`inspectAlphaDust`（`#L291`）、`countEnclosedScleraPinholes`（`#L333`）、`auditRigDirectory`（`#L386-L897`） |
| **动态评审闭环** | `scripts/qa/review-schema.mjs`、`scripts/qa/review-motion.mjs` | `buildReviewSchema`（`#L3-L79`）、`buildReviewPrompt`（`#L78-L137`） |
| **浏览器组装协议** | `src/packages/layerAssembler.ts`、`layerAssemblerBrowser.ts`、`src/components/LayerAssemblerModal.tsx` | `guessPartRoleFromFilename`（`#L437`）、`validateAssemblyLayers`（`#L558`）、`estimateRigAnchors`（`#L741`）、`assembleRigFromLayers`（`#L1133`）、`decodeLayerImageFile`（`#L60`） |
| **PSD 与 Cubism 导出** | `src/export/psdComposite.ts`、`psdWriter.ts`、`cubismExport.ts` | `compositeOver`（`#L4`）、`packBitsRow`/`writePsd`（`#L29,L117`）、`StraightAlphaReader`（`#L103`）、`exportCubismPackage`（`#L208`） |
| **运行时 Rig 样本** | `public/model/rig.json`、`public/characters/ai-claude/rig.json` | Schema 1 47 件样本 vs Schema 2 41 件（含 `grip`/`hairHang`/`faceTurn`/`physics.chains`） |
| **自动化单测套件** | `tests/{batchSplit,nb3RepaintLoop,rigkitDecontaminate,rigkitAndAudit}.test.mjs`、`scripts/nb3-batch-split/test_{batch_split,rear_hair}.py` | 覆盖全部缓存/配准/去溢色/修孔/审计/重绘闭环不变量 |
| **`live2d-agent` 对照** | `src/decompose/{service,layer-postprocess,smart-ops,service-quality,service-gen-ops,service-accel-ops,material-peel,chroma-key,part-audit,rsi}.ts`、`services/decompose-mcp/{server.py,README.md}` | 本地对照拆图编排、后处理、抠图、RSI 与 GPU 异步 MCP 网关 |
