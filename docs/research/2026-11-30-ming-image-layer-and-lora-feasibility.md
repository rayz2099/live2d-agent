# Ming-Image-0.2-Design 拆层调研、同类模型对比与内部 PSD LoRA 可行性分析

> 调研日期：2026-11-30  
> 目标场景：二次元立绘 / 厚涂复杂原画的 Live2D 自动化拆层与遮挡补全，评估 `Ming-Image-0.2-Design-Layer` 与 2025–2026 同类开源模型能力边界，以及基于 10 个内部同风格复杂 PSD 训练专用 LoRA 的工程可行性。

---

## 1. 核心结论（Executive Summary）

1. **`Ming-Image-0.2-Design-Layer` 的定位是“串联互补”，而非直接替代 `See-through`**：
   - `Ming-Image-Design-Layer` 在**宏观分层画质、自然语言可控性、半透明边缘（头纱/丝带/特效）与遮挡补全**上显著优于 `See-through`。
   - 但它本质上是面向平面设计的通用拆层底座（官方规划规范明确将“完整人物主体”归为单一层），缺少 Live2D 所需的五官/睫毛/瞳孔/口型/关节解剖拓扑与出血区（bleed）。
   - 最优工程落地方案为**两阶段串联流水线**：`Stage 1` 用 `Ming-Image-Design-Layer` 剥离背景、前景特效、半透明头纱与手持道具；`Stage 2` 仅把纯净人物主体交由 `See-through`（或五官专拆 LoRA）做 Live2D 解剖拆件，并回贴原图高频像素保持笔触锐度。
2. **仅用 10 个内部 PSD 可通过“合成树放大 + 分级 LoRA”落地，但绝不能直接训全参**：
   - 10 张完整立绘直接全参微调或从头训练必然发生灾难性过拟合。
   - 利用 PSD 天然携带的合成 DAG（有向无环图），通过**子图组合采样 + 多尺度局部裁切 + 风格内几何/色彩增强**，可将 10 个 100 层级精拆 PSD 无损放大为 **2,000~5,000 组高纯度 `(合成输入, 独立 RGBA 层)` 真值对**，跨过 DiT LoRA 微调门槛。
   - 训练前必须先执行 **PSD 归一化烘焙**：将静态混合模式（叠加/柔光/颜色减淡等）与装饰性剪贴蒙版烘焙为纯 `Normal` 混合模式的独立 RGBA 部件层；而 Live2D 运行时真正需要的动态裁切蒙版（瞳孔→眼白、舌头→口腔、刘海阴影→脸底）及 `Multiply` / `Additive` 混合属性，交由下游 Rigging 引擎按语义规则自动重新挂载。

---

## 2. Ming-Image-0.2-Design & Design-Layer 深度调研

### 2.1 发布主体、时间线与开源状态

| 维度 | 事实核查（截至 2026-11-30） |
| --- | --- |
| **研发团队** | 蚂蚁集团 inclusionAI（`@AntLingAGI`），仓库 `inclusionAI/Ming-Image` |
| **2026-11-26 发布** | 公布 `Ming-Image-0.2-Design` 与 `Ming-Image-0.2-Design-Layer`；前者在 Artificial Analysis `AA-Image-T2I v2.1` 榜单以 **1,095 Elo** 位居开源权重第 1 |
| **当前权重状态** | `Ming-Image-0.2-Design`、`Ming-Image-0.1-Design`、`Ming-Image-0.1-Design-Layer` 已在 Hugging Face / ModelScope 开源；**`Ming-Image-0.2-Design-Layer` 尚未放出权重**（官宣推文写明计划一周后开源，预计近期上线） |
| **开源协议** | **MIT License**（允许商用、微调与二次分发） |

### 2.2 核心技术架构与推理特征

- **骨干网络**：6B 参数 Diffusion Transformer（DiT），配合 4 通道 **`AutoencoderKLQwenImage`** RGBA 变分自编码器，原生编码透明通道（Alpha）。
- **多帧联合生成（`multi_frame_output: true`）**：模型通过 `transformer/config.json` 声明 `alignment_padding_mode: "learned"` 与 `multi_frame_output: true`，单次推理输出 1 张参考合成图 + `N` 个独立透明 RGBA 图层。
- **典型推理超参**：采样步数 **`12` 步**、`CFG = 2.0`、`BF16` 精度；拆层任务工作分辨率桶推荐 **`1024px`**（可选 `512px` 提速），自动保持原图宽高比。
- **单次输出层数**：典型支持 **2~9 层**；`--num-layers` 或文本 Layer Plan 驱动。

### 2.3 驱动机制：VLM 前置规划 + 声明式 Layer Plan

与 `See-through` 写死 23 个二次元槽位的做法不同，`Ming-Image-Design-Layer` 采用类似后端**声明式 Schema 解析**的两步驱动流程：

1. **前置 VLM 改写（Prompt Enhancement）**：使用 `Ling-3.0-flash-VL` 或 `qwen3.8-27B` 等视觉语言模型，将粗糙的拆层意图改写为严格的 Z-order 清单：
   - `Layer 1` 为最前景，`Layer N` 为最底层背景；
   - 文本层、支撑卡片/徽章、主视觉主体、背景吸收物各自成层。
2. **标准输入协议格式**：

```text
Decompose this image into N layers with the following specifications:

Number of layers: N
Layer 1: <front-most layer>
Layer 2: <...>
Layer N: <background/environment layer>
```

3. **推理与部署栈**：原生提供 `infer.py --task layer-decompose`，官方同时给出 **vLLM-Omni** 与 **SGLang** 服务端部署方案，适合封装为异步推理微服务。

### 2.4 相比 `See-through` 的优势与 Live2D 场景短板

#### 明显优势（为什么效果看起来更干净）

1. **自然语言按需拆层**：不再受限于固定槽位，可通过 Layer Plan 明确要求剥离前景飘雪/花瓣、半透明头纱、手持独立道具（如 Q 版人偶/武器）以及完整背景，直接补齐昨天 `sample-wedding.png` 在 `See-through` 中暴露出的**丢背景、吞人偶**缺陷。
2. **原生 4 通道 RGBA + 6B DiT 边缘质量**：半透明薄纱、柔光丝带与抗锯齿边缘直接由 RGBA-VAE 解码生成，大幅减轻 SDXL/LayerDiff 3D 管线常见的边缘灰边与脏块现象。

#### Live2D 场景下的 3 个硬短板

1. **缺少二次元解剖拓扑**：官方设计拆层数据集中于 UI、海报、电商卡片（Crello 评测集），官方 Prompt 规范直接要求*将完整角色主体归为单个 Layer*。在不微调的前提下，它无法稳定理解“左眼上睫毛 / 瞳孔 / 眼白 / 左脸颊阴影 / 后发内层”等 Live2D 专属语义和转头出血区。
2. **分辨率与递归衰减瓶颈**：Live2D 精拆常需 40~100+ 图层，而该模型工作分辨率桶为 `1024px`、单次 2~9 层。若通过多次串联递归拆层凑层数，每次都需经过 RGBA-VAE 重编码与去噪，会导致原画厚涂笔触和细线条逐级发虚。
3. **显存部署门槛**：官方验证最低部署配置为**单卡 80GB VRAM（A100/H100，BF16）**。本地单张 RTX 4090（24GB）无法直接以官方原生 BF16 跑通，需等待 FP8/INT4 量化 + CPU Offload 适配，或部署在云端大显存节点调用。

---

## 3. 同类开源图像拆层模型全景对比（2025–2026）

| 模型 / 项目 | 发布机构与时间 | 开源协议 | 核心架构与底座 | 可控性与层数 | 硬件 / 显存需求 | Live2D 适用性评价 |
| --- | --- | --- | --- | --- | --- | --- |
| **Ming-Image-0.1 / 0.2-Design-Layer** | 蚂蚁 inclusionAI (2026.09 / 11) | **MIT** | 6B DiT + 4ch `AutoencoderKLQwenImage` RGBA VAE | 文本 Layer Plan 驱动，典型 **2~9 层**；`1024px` 桶 | 官方 **80GB BF16**；量化/Offload 后可下探 24GB | **宏观剥离首选**：背景/半透明纱/道具极强，需接二阶段或 LoRA 补全五官解剖 |
| **Qwen-Image-Layered** | 阿里 Qwen (`arXiv:2512.15603`, 2025.12) | **Apache-2.0** | ~20B VLD-MMDiT + RGBA-VAE，基于真实 PSD 数据训练 | 可变 **3~10+ 层**，原生支持**递归再拆** | 推理门槛高，社区已有 AI Toolkit / DiffSynth-Studio LoRA 方案（Offload 6~24GB） | **通用插画与 LoRA 底座备选**：真实 PSD 训练集基础扎实，可变层数与递归能力强，但默认仍非 Live2D 五官粒度 |
| **See-through** | Shitagaki-lab (SIGGRAPH 2026, `arXiv:2602.03749`) | 开源研究协议（多组件组合） | SDXL / LayerDiff 3D + Marigold 伪深度 + SAM | 固定 **~23 个二次元人体槽位**；内部 `~1280px` | **单卡 24GB（RTX 4090 可原生跑，约 156s/张）** | **五官/人体解剖现成可用**：实测脸/眼/发丝拓扑直接对接 Live2D，但丢背景、糊薄纱、吞手持道具 |
| **RevealLayer** | 360 AI Research + 温州大学 (ICML 2026) | 代码与 `RevealLayer-100K` 数据集 **Apache-2.0**（受 `FLUX.1-dev` 底座协议约束） | `FLUX.1-dev` (12B) + LoRA + 透明解码器 (`transparent_decoder_ckpt.pth`) | 遮挡感知多层 RGBA 分解 | **24GB+ VRAM**（RTX 3090/4090 + flash-attn） | 主打通用遮挡感知分层，公开了 100K 数据集与 LoRA 训练范式，适合作为 FLUX 系 LoRA 参考实现 |
| **OmniPSD** | NUS Show Lab / Lovart AI (`arXiv:2512.09247`, 2025.12) | 论文 CC BY-SA 4.0，仓库自定义研究协议 | `FLUX.1-dev` / `FLUX.1-Kontext-dev` + `FLUX.1-dev-alpha` RGBA-VAE | 统一 Text-to-PSD 与 Image-to-PSD 双向转换 | **24GB+ VRAM** | 学术原型完整，但商用受 FLUX.1-dev 与仓库研究协议双重限制 |
| **LayerD** | CyberAgent AI Lab (`CyberAgentAILab/LayerD`, ICCV 2025) | 开源 | 迭代式无遮挡前景提取 + 平色精修 | 逐层剥离海报/UI 元素 | 轻量 | 基于平面海报扁平纯色假设，**不适合二次元厚涂渐变与半透明材质** |
| **ImgDecom / Stable-Layers** | CVPR 2026 / 2026 社区研究 | 开源研究 | 循环一致性 LoRA（ImgDecom） / VLM 评分 RL 微调（Stable-Layers） | 目标对象分离与多层质量强化 | 依赖对应扩散底座 | 方法论价值高：证明 **循环一致 LoRA** 与 **VLM-RL** 可显著降低跨层色彩渗漏 |

### 选型小节

- **商用协议干净的强底座**：仅 `Ming-Image-Design-Layer`（MIT）与 `Qwen-Image-Layered`（Apache-2.0）没有 FLUX.1-dev 的非商用传染限制，最适合内部商业产线沉淀模型资产。
- **二次元专精解剖**：`See-through` 目前仍是唯一开箱自带“前发/后发/眉眼嘴/服饰”23 槽位拓扑的开源方案，短时间内仍应作为纯角色局部解剖的兜底参考或协同模块。

---

## 4. 基于 10 个内部同风格复杂 PSD 训练 LoRA 的可行性分析

### 4.1 为什么“10 个 PSD 直接训练”一定会失败？

拆层模型需要同时解决两个强耦合问题：
1. **Z-order 与像素归属路由**（前后遮挡边界在哪里，半透明像素分别属于哪几层）；
2. **被遮挡区域的内容补全**（掀开刘海/手臂/头纱后，底下的皮肤和布料纹样怎么长出来）。

用后端缓存系统类比：6B DiT 是一个通用视觉渲染引擎，10 张完整立绘仅相当于 10 条固定构图的冷数据条目。直接用 10 条全图样本训练，模型只会死记硬背这 10 个角色的衣服轮廓与发色；第 11 个新角色只要动作或发型变化就会立刻触发 **Cache Miss**，补全区会出现前序训练角色的五官或布料残影。

### 4.2 数据放大工程：如何将 10 个 PSD 无损扩增至 2,000~5,000 组真值对

PSD 与扁平图片最大的差异在于它是一棵**自带血缘关系（Lineage）的合成 DAG**。10 个 100 层级的高精内部 PSD，在工程上可无损派生出数千条零标注噪声的训练样本：

| 数据放大策略 | 具体做法 | 解决的瓶颈 |
| --- | --- | --- |
| **1. 合成树子图组合采样（Sub-graph Sampling）** | 从一个 100 层 PSD 中，每次随机抽取 **2~6 个存在真实前后遮挡的相邻图层/部件组**（例如 `头纱 + 裙身 + 背景`、`刘海 + 五官 + 脸底 + 后发`、`手部 + 道具 + 衣袖`），实时合成为新输入图，原始独立层即为 100% 精确的 Ground Truth。 | 单 PSD 可组合出上百种不同复杂度的遮挡场景，消除模型对单一完整构图的死记硬背。 |
| **2. 多尺度局部裁切（Multi-scale Crop）** | 按部件包围盒额外裁切出「头部特写」「眼部单区」「手部与袖口」「裙摆与薄纱」的 `1024×1024` 局部窗口。 | 将样本数量放大 3~5 倍，同时**绕开模型原生 1024px 桶分辨率上限**，让五官与发丝获得亚像素级训练监督。 |
| **3. 风格内几何与色彩增强** | 水平镜像翻转（注意同步交换左右眼/左右手标签）、微幅缩放与平移（±10%）、对非皮肤图层施加局部 HSV 色相与明度扰动。 | 在严格保留你们内部厚涂笔触与描边质感的前提下，低成本造出“不同发色、不同瞳色、不同服饰配色”的新样本，大幅提升 LoRA 泛化力。 |

> 经上述 3 步放大后，8 个训练集 PSD（严格留出 2 个盲测）可稳定生成 **2,000~5,000 组高纯度 `(合成图, 目标 RGBA 栈 + 文本 Layer Plan)` 训练对**，完全跨过 DiT LoRA 微调的有效数据阈值。

---

### 4.3 核心数据治理前提：PSD 蒙版与混合模式的处理边界

在实际清洗内部 PSD 前，必须明确区分**“PS 绘画过程特效”**与**“Live2D 运行时刚需”**。

#### A. Live2D（及 `psd2live`）原生支持且依赖的运行时能力

从 `vendor/psd2live` 渲染管线（`GlCanvasRenderer.kt`、`P2lrtGlRenderer.kt`）源码可知，Live2D 运行时并非只有普通图层，而是明确保留了两类核心渲染原语：
1. **裁切蒙版（Clipping Mask，含反向遮罩 `invertMask`）**：
   - 瞳孔/高光裁切到眼白（眼球转动不越界，闭眼自动随眼白压扁隐藏）；
   - 牙齿/舌头裁切到嘴内底（张嘴/口型变形不穿帮）；
   - 刘海投影裁切到脸底（转头/晃发时阴影只在脸颊轮廓内滑动）。
2. **极少数混合模式与染色**：仅保留 `Normal`、`Multiply`（正片叠底，阴影/腮红压暗）、`Additive`（线性减淡，高光/光效）以及乘算色/滤色（`multiplyColor` / `screenColor`）。

#### B. 在 Live2D 与拆层训练中无效/必须剥离的 PS 特性

- `Overlay`（叠加）、`Soft Light`（柔光）、`Hard Light`（强光）、`Color Dodge`（颜色减淡）、`Hue/Color` 等绝大多数 PS 混合模式；
- 调整图层（曲线、色阶、色相饱和度）、图层样式（外发光、投影、描边）、矢量蒙版；
- 画师为了方便局部上色留下的**静态剪贴蒙版**（例如挂在裙面上的 4~5 层明暗折痕剪贴层，动画期不会相对裙面独立运动）。

#### C. 训练与推理的职责解耦规范

所有开源 RGBA 拆层模型（`Ming-Image` / `Qwen-Image-Layered` / `RevealLayer`）的合成数学底座都是标准的 **`Normal` Alpha-over 叠加**（$C_{out} = \alpha_f C_f + (1-\alpha_f) C_b$），模型**只输出像素，不输出混合模式元数据**。

因此工程上必须实行两段解耦：
1. **训练前清洗（Pre-training Baking）**：将画师原稿中所有调色层、不支持的混合模式及静态上色剪贴蒙版，按所属独立动画部件**向下烘焙合并为纯 `Normal` 的独立 RGBA 图层**，确保训练样本满足 `Alpha-over(所有输出层) == 输入合成图`。
2. **推理后装配（Post-decompose Rigging）**：拆层模型只需吐出干净的 `Normal` 部件（如独立出「眼白」「瞳孔」「高光」「口腔」「舌头」「刘海阴影」）；随后由 `live2d-agent` / `psd2live` 在自动绑定阶段根据图层语义自动重新挂载 `mask=眼白`、`blend_mode=Additive/Multiply`。

---

### 4.4 三条工程微调路线对比与算力成本

| 路线 | 技术方案 | 对 10 个 PSD 放大数据的适配度 | 显存与算力成本 | 核心优缺点 |
| --- | --- | --- | --- | --- |
| **路线 A（推荐）：强底座 + 分级双 LoRA** | 基于 `Ming-Image-0.2-Design-Layer`（开源后）或 `Qwen-Image-Layered`，分别训练 **2 个专用 LoRA**：<br>1) **宏观剥离 LoRA**：全图 1024px 拆 6~8 组（前景特效/头纱/道具/前发/头部/躯干/后发/背景）<br>2) **头部精拆 LoRA**：头部特写窗口拆 6~8 层（眉/上睫毛/瞳孔/眼白/嘴/脸底） | **高**：底座负责通用透视与补全泛化，LoRA 只负责对齐内部厚涂画风、半透明纱与统一分组 Schema | 标准 BF16 LoRA 约需 **20~24GB+ VRAM**（开启 Gradient Checkpointing + 文本编码器离线缓存）；INT8/INT4 + CPU Offload 可压至 **10~16GB**。若租用单卡 **80G A100/H100**，单轮训练仅需数小时（百元级算力成本） | **投入产出比最高**。缺点：单次仍受 1024px 桶限制，极精细线条需配合原图高频像素回贴 |
| **路线 B（最保原画锐度）：轻量分割/Matting + 局部 Inpaint** | 用放大后的 10 个 PSD 切片微调轻量级 **SAM2 语义分割 + Alpha Matting** 模型（数亿参数级别），仅用于扣取**可见像素**；被遮挡空洞调用局部 Inpaint 模型补全 | **极高**：分割模型对数据量要求最低，10 个 PSD 放大后泛化非常稳 | **本地单卡 24GB RTX 4090 数十分钟即可完成微调** | **100% 零原画画质损失**，完美避开 VAE 重编码造成的厚涂笔触模糊和薄纱发灰；缺点：高度重叠区域（如多层穿插发丝）需依赖二阶段 Inpaint |
| **路线 C（不推荐）：微调 `See-through`** | 直接修改并微调 `See-through` 内的 LayerDiff / Depth 模块 | **低** | 多模块分别训练维护成本高 | SDXL 多模块耦合沉重、23 槽位拓扑写死，半透明薄纱与复杂背景属于架构性短板，收益远不如路线 A/B |

---

## 5. 低成本 POC 验证路线图（4 步闭环）

建议严格遵循 **“先基线摸底 → 再数据放大 → 盲测量化验收 → MCP 插件化接入”** 的节奏推进，避免在数据未对齐前盲目炼丹：

### Step 1：数据盘点与自动化归一化脚本（0.5~1 天）
- 从内部挑选 10 个最具代表性的 100 层级复杂 PSD，**严格锁定 8 个作训练集、2 个永久留出作盲测验证集**（严禁以任何形式将这 2 个测试稿混入增强样本）。
- 梳理出一套统一的**二级语义分组字典**（例如：8 个宏观组 + 8 个头部核心组），将不同画师五花八门的图层名映射到标准词典。
- 编写 Python PSD 归一化脚本（基于 `psd-tools` / `Pillow`）：自动烘焙静态剪贴蒙版与非 `Normal` 混合模式，输出可直接无损 `Alpha-over` 还原原画的标准部件组，并生成子图采样训练对。

### Step 2：Zero-shot 基线评测（`Ming-Image-0.2-Design-Layer` 开源后 1 天内）
- 直接拿刚开源的 `Ming-Image-0.2-Design-Layer` 与 `Qwen-Image-Layered`，在 **2 个留出测试 PSD** 上跑 Zero-shot 拆层，不加任何训练。
- 与现有 `See-through` 基准对比记录 3 个量化指标：
  1. 合成还原 **RMSE**（评估色彩漂移与半透明纱还原度）；
  2. 关键部件 **Alpha IoU**（评估边界准确度）；
  3. 美术画师按最终 Live2D 交稿标准的**人工返工耗时**。
- 明确 Zero-shot 究竟错在“不懂内部语义边界”还是“薄纱/遮挡补全瑕疵”。

### Step 3：分级 LoRA 微调与 A/B 验收（2~3 天）
- 优先采用 **路线 A（宏观剥离 LoRA + 头部精拆 LoRA）** 在 8 个训练集 PSD 生成的 2,000~5,000 组合成数据上微调（可租用单卡 80G A100 快速跑通，或利用 AI Toolkit / DiffSynth-Studio 的量化 Offload 方案在 24GB 卡验证）。
- 在**同一组 2 个留出测试 PSD** 上跑微调前后对比，验证是否真正降低画师返工耗时且未出现过拟合残影。
- 若厚涂细节对清晰度要求极高，可并行测试 **路线 B**（原图可见区域精确抠图回贴 + LoRA 结果仅负责提供遮挡区域 Inpaint）。

### Step 4：零侵入接入 `live2d-agent`（0.5 天）
- 本项目 `src/decompose/mcp-accelerator.ts` 已抽象统一的 HTTP MCP 加速器协议（支持直接返回 `format: "layers"` 的 RGBA PNG 列表）。
- 验证达标后，只需将 `Ming-Image-Design-Layer`（或其微调 LoRA 服务）通过 vLLM-Omni / SGLang 包装成第二个 MCP 节点挂载进 `config.yaml` 的 `decompose.accelerators`，即可与现有 `seethrough` 组成**两阶段协同拆层管线**，主链路代码无需重构。
