# AI 辅助 2D 制作工作台：模型、工具链与人机协作调研

- 研究日期：**2026-11-10**。
- 最后更新：**2026-11-10**。
- 研究对象：live2d-agent，以及面向画师、VTuber 和 2D 游戏角色的制作流程。
- 文档性质：外部资料调研与产品方向讨论记录，**不是已批准的实施方案，也不是功能验收记录**。
- 数据口径：GitHub stars、维护状态与 HF Space 状态均为本次查询快照，不代表后续实时状态。能力与许可引用官方资料；未运行模型或验收导出资产。

## 0. 日期记录与结论演变

| 日期 | 阶段 | 结论与变化 | 依据 |
| --- | --- | --- | --- |
| 2026-11-10 | 初始调研 | 从 GitHub 高 star 与 HF 模型出发，区分素材拆层、可编辑绑定、运行时与视频生成，避免混淆不同交付物 | 官方仓库、模型卡、许可与 API，见来源索引 |
| 2026-11-10 | 目标澄清 | 核心不是一键得到可用 Live2D，而是 AI 与人的制作流程融合；源工程可编辑是协作基础，不是唯一产品目标 | 本次用户讨论 |
| 2026-11-10 | 定位调整 | AI 只作为辅助，产品考虑从 Agent 主导转向用户主导的制作工作台；工程与编辑器是主体，Agent 是可选入口 | 本次用户讨论；具体模块划分仍为研究建议 |
| 2026-11-10 | 研究归档 | 将原 `docs/ai-driven-2d-modeling.md` 归档至 `docs/research/2026-11-10-ai-assisted-2d-workbench.md`，补充协作要求与选型标准 | 本次文档沉淀 |

后续记录规则：事实变化需注明重新查询日期、来源和旧值/新值；同日补充在本节追加，不编造具体时间顺序。跨日期的重要重评另建日期化研究文件并相互引用，保留本次快照；勘误则在本文件注明更正日期与原因。现有架构文档与 ADR 不因本研究自动失效。

### 0.1 产品判断：AI 辅助的制作工作台

**目标不是让人替 AI 收尾，而是让 AI 在人的制作过程中承担局部、重复、批量或探索性工作。** 产品应能在不使用 AI 的情况下完成正常编辑；AI 不可用时明确停止相关辅助任务，不影响人工操作，也不静默替换模型或伪造结果。

串行的“AI 拆层 → 人修图 → AI 绑定 → 人验收”可以是初始流程，但不是协作的终态。目标是人和 AI 共享同一份工程：用户能随时选择对象、拖动关键点、调整参数、锁定满意区域，再要求 AI 在限定范围内继续修改。自然语言与直接操作互补，而不是用聊天取代鼠标。

典型目标交互（均为产品设想，不代表现有实现）：

- 选中一束头发，只补全其遮挡区域，保留其他已确认图层。
- 锁定左眼结构，要求右眼参考其闭眼方式，同时保留原画不对称性。
- 在转头预览中标出露底位置，要求辅助定位缺图、网格或参数问题，而不是重做整个角色。
- 手动修正关节点后，后续绑定继续使用该修正，不重新猜测并覆盖它。

### 0.2 选型标准：从生成效果转向协作成本

GitHub stars 用于发现生态和关注度，不能直接证明集成价值。模型、传统工具和 Agent 应按下列标准共同评估：

| 维度 | 核心问题 | 验证方式 |
| --- | --- | --- |
| 可约束 | 能否接受遮罩、关节点、参考姿态或锁定区域？ | 在固定样本上指定范围，检查约束是否被遵守 |
| 可局部修改 | 能否只处理选中部件，而不是重新生成全部角色？ | 对比范围内外变化与重新处理成本 |
| 可编辑中间结果 | 是否保留图层、mask、网格、权重或参数？ | 人工修改后保存、重开并继续处理 |
| 人工成果保留 | 后续处理能否利用人工修正与锁定信息？ | 进行多轮交替编辑，检查是否覆盖已确认成果 |
| 可预览与撤销 | 修改范围、效果与副作用是否可见？ | 候选对比、逐项接受、拒绝与撤销 |
| 工程连续性 | 换贴图或改图层后，能否定位受影响的绑定？ | 检查依赖失效提示，避免无差别重建 |
| 授权与运维 | 代码、权重、基础模型与运行时能否用于目标场景？ | 分别核查许可、运行依赖和维护状态 |

据此，See-through / Qwen 是可替换的拆层辅助候选；AnimatedDrawings 的中间配置具有研究价值；Stretchy / Rigby 的手动纠错、编辑与导出流程值得试用。不能仅凭 README 判定这些工具已经支持完整的增量协作。高 star 视频模型可用于预览或独立视频功能，但无法代替共享工程。

### 0.3 建议职责边界：先拆模块，不急于拆仓库

| 模块 | 建议责任 | 边界 |
| --- | --- | --- |
| 工程内核 | 管理部件、资源引用、网格、绑定、参数、依赖关系、版本和修改记录 | 不依赖聊天历史或某个模型；工程是唯一事实来源 |
| 制作工作台 | 画布、选择、部件树、属性、参数预览、时间轴、保存与撤销重做 | 人工编辑不经过 Agent，也不要求使用自然语言 |
| 辅助能力层 | 拆层、补图、识别、批量编辑、诊断与自然语言操作 | 通过受约束的工程操作修改数据，不直接任意覆盖工程文件 |

AI 模型不等于 Agent：点击“自动拆层”可以直接调用模型；需要自主分析和多步操作的任务才考虑 Agent。GUI、自动化脚本与 Agent 应复用工程命令、约束校验和修改记录。是否拆包、拆服务或拆仓库，需要另行检查现有实现，本研究不作已定决策。

界面建议以画布与作品为中心，部件树和属性在两侧，参数/时间轴按任务展开；辅助对话、进度与候选结果放在可收起面板。明确、高频的辅助能力用按钮，表达复杂意图时再使用对话。

### 0.4 协作机制与首个验证闭环

建议的 AI 修改路径：**读取工程版本与选择范围 → 生成独立候选 → 对比预览与校验 → 用户接受 → 提交正式工程**。候选任务与状态需要留记录，但未接受结果不作为正式工程修改。接受后纳入统一撤销/重做；也可撤销到接受前状态。

需优先验证的机制：

1. **稳定对象标识**：图层重命名或顺序改变后，仍能定位同一部件及其关联数据。
2. **明确修改范围**：锁定与人工修正成为可执行约束，而非仅记录在提示词里。
3. **版本与冲突检查**：生成期间用户修改了相关对象，结果回来后提示冲突，不直接覆盖；无关对象的修改不应无故使全部任务失效。
4. **依赖影响检查**：换贴图或调整网格后，标记需要重查的绑定、参数或动作，不默认全部重建，也不假定完全不受影响。
5. **可恢复任务状态**：错误、取消和失败明确展示；正式工程与候选资源分离，失败不破坏用户成果。

**首个验证闭环应从已有分层、已有初版绑定的工程开始**：打开工程 → 人工编辑部件 → 调用一次局部辅助 → 对比并接受 → 人工继续精修 → 撤销/重做 → 保存并重开。这样先验证“协作是否成立”，而非将所有风险堆到从单图开始的全链路生成。

主要指标是同等可接受质量下的主动操作时间、返工时间、人工成果保留情况、局部修改范围外的非预期变化，以及工程保存/重开后的连续性；不以“一键完成率”作为核心指标。下一阶段才是用 See-through 与 Qwen 同图比较，验证上游素材准备带来的实际收益。

## 1. 技术调研结论：为工作台选择辅助能力

**最值得投入的是“AI 拆层/补全 → 人工纠错 → 确定性绑定编辑器 → 原生资产验收”，而不是把 image-to-video 接到 Live2D 导出按钮上。** 当前最贴近需求的新增发现是 **See-through**：它针对动漫角色生成带遮挡补全和顺序的分层 PSD，官方同时明确说明“不包含 Live2D 绑定”。因此应将它看作现有 psd2live 的上游候选，而不是替代品。[S1][S2]

优先研究八项，按用途而非 stars 排序：

| 优先项 | 实测 GitHub stars | 建议与理由 |
| --- | ---: | --- |
| **See-through** | **5,574** | 单图进入可编辑资产链的首选候选；动漫部件拆层、补全、PSD 输出与目标直接匹配。[S1] |
| **Qwen-Image-Layered** | **2,178** | 通用拆层对照组；代码和权重 Apache-2.0，但不能指定每一层的语义，不等于角色绑定素材已经齐全。[S3] |
| **psd2live** | **885** | 保持 Live2D 主链；分层 PSD 到网格/参数/物理，再导出 CMO3/MOC3。质量和官方兼容性仍需真实验收。[S4] |
| **Stretchy Studio** | **527** | 最值得快速对比的浏览器绑定方案；直接衔接 See-through PSD，支持可编辑工程及 Spine 4.0 JSON 导出。[S5] |
| **Rigby2D** | **190** | 游戏角色制作链候选；PSD/SVG AutoRig、权重网格、IK、动画及多引擎运行时，明确处于 public beta。[S6] |
| **AnimatedDrawings** | **12,806** | 高 star、真正包含检测/骨架/重定向的算法基线；有可修正配置，不只是黑盒视频，但仓库已归档。[S7] |
| **LivePortrait** | **19,442** | 高 star 头像动画体验基线；适合独立的视频功能，不应当作 Live2D/骨骼资产生成器。[S8] |
| **官方 Cubism Web Framework** | **238** | 非 AI；是 Live2D 输出兼容性的对照播放器，不是建模工具；仍依赖专有 Core。[S9] |

**推荐落地顺序**：先拿同一张角色图比较 See-through 与 Qwen 的拆层结果；把画师接受的 PSD 送入现有 psd2live；并行比较 Stretchy Studio / Rigby2D 的绑定交互与游戏导出，不替换尚未验证的主链。视频模型独立立项，不能以视频观感替代源工程交付。

## 2. 调研口径、来源与限制

- 先检查了仓库目录及根 `AGENTS.md`。初稿参照 `docs/live2d-direction.md` 放在 `docs/`；用户随后指定归档至 **`docs/research/`**，最终采用日期化文件名。不修改原方向文档、ADR 和业务代码。
- 实际访问了 GitHub 官方 REST API、官方仓库页面、原始 README/许可，以及 Hugging Face 官方模型卡、模型和 Space API。普通 WebSearch 因服务端模型不可用而失败；本研究用上述直接来源完成，不以搜索摘要代替证据。
- GitHub REST API 中途出现公开接口限流，停止依赖该接口补数据；其余仓库改读官方页面内的精确 `starCount` / star 计数和 `isArchived`。下表逐行注明来源，未拿 `1.2k` 四舍五入值充当精确数。
- API 的 `pushed_at` 只证明仓库最后推送时间，不证明代码质量、稳定发布或维护者仍提供支持。标记为“未归档”也不等于活跃维护。
- **未运行模型、未实际操作在线 Demo、未导入 Cubism/Spine/Godot 验收**。能力说明来自官方实现文档，性能来自作者报告，均不是本机测试成绩。
- HF `likes` / `downloads` 与 GitHub stars 完全不同，本研究没有用前两者替换 stars。Space API `RUNNING` 只证明查询时进程状态，不证明推理成功、免费配额或输出质量。
- 本文讨论的“AI”分为神经网络模型、姿态识别辅助、以及 Agent 调用传统编辑器三类。出现 MCP/自然语言控制不意味着项目训练了新的自动绑定模型。

### 交付层级必须分开

| 层级 | 真正交付的内容 | 仍然缺什么 |
| --- | --- | --- |
| 素材层 | RGBA 图层、遮挡补全、分层 PSD | 网格、关节、蒙皮、物理与动作 |
| 可编辑角色层 | 编辑器工程、网格/权重、骨骼/参数、动作曲线 | 指定引擎适配与目标编辑器兼容性验证 |
| 运行时层 | MOC3 文件族、骨骼 JSON/二进制、贴图集 | 不一定保留完整制作源工程 |
| 视频层 | MP4/GIF/逐帧图像 | 可任意驱动的角色、可精修绑定与标准资产格式 |

可以类比后端：分层 PSD 是结构化输入数据，绑定编辑器是领域执行引擎，运行包是编译产物，视频是渲染后的响应。响应看起来正确，不能证明领域对象和源工程可以恢复或继续编辑。

## 3. 项目清单与实际热度

**所有表格的 stars 查询日期均为 2026-11-10。** API 链接用于说明取数字段来源，之后重新打开数值可能变化；本表保留本次查询快照。`页面` 表示 GitHub 官方仓库精确计数，不是 HF 数据。

### 3.1 拆层、绑定与可编辑资产

| 项目与 star 一手来源 | stars | 输入 → 输出；AI 角色 | 代码 / 权重许可与主要约束 | 维护证据 |
| --- | ---: | --- | --- | --- |
| [See-through](https://github.com/shitagaki-lab/see-through) · [API](https://api.github.com/repos/shitagaki-lab/see-through) | 5,574 | 动漫单图 → 最多 23 个语义图层、补全图像、绘制顺序、PSD；扩散+深度+分割。[S1] | 代码 Apache-2.0；生成/深度权重继承 Open RAIL 条款，不能统称全栈 Apache。[S2] | 未归档；最后推送 2026-10-05 |
| [Qwen-Image-Layered](https://github.com/QwenLM/Qwen-Image-Layered) · [API](https://api.github.com/repos/QwenLM/Qwen-Image-Layered) | 2,178 | 图像 → 多 RGBA 图层；官方应用导出 PSD/ZIP/PPTX；无绑定。[S3] | 代码与官方权重 Apache-2.0 | 未归档；最后推送 2025-12-31；不能据高热度推断近期仍在更新 |
| [LayerDiffuse](https://github.com/lllyasviel/LayerDiffuse) · [API](https://api.github.com/repos/lllyasviel/LayerDiffuse) | 2,221 | 项目入口；指向透明图层扩散的具体实现，不是完整角色拆层编辑器。[S10] | 代码 Apache-2.0；Diffusers 权重卡为 OpenRAIL | 未归档；最后推送 2024-06-16 |
| [sd-forge-layerdiffuse](https://github.com/lllyasviel/sd-forge-layerdiffuse) · [API](https://api.github.com/repos/lllyasviel/sd-forge-layerdiffuse) | 4,103 | 文本/图像及前景背景条件 → 透明前景、背景及合成图；Forge 扩展。[S10] | 代码 Apache-2.0；v1 权重 CreativeML OpenRAIL-M；基础模型另算 | 未归档；最后推送 2024-08-30；README 标为 WIP |
| [psd2live](https://github.com/tsunehimatoi/psd2live) · [API](https://api.github.com/repos/tsunehimatoi/psd2live) | 885 | 分层 PSD → 网格/变形器/参数/动作/物理、可编辑工程、CMO3/MOC3；自动化引擎+MCP。[S4] | 主应用/引擎/Cubism 导出 GPL-3.0；部分中立 IR/其他导出/运行时 MIT；不是基础生成模型 | 未归档；最后推送 2026-11-07 |
| [Stretchy Studio](https://github.com/MangoLion/stretchystudio) · 页面 | 527 | PSD/PNG → `.stretch` 工程、可编辑 mesh/形变/动作、Spine 4.0 JSON；DWPose 辅助自动绑定。[S5] | 代码 MIT；外部姿态模型及运行时仍需分别核对；无独立自研权重卡 | 页面 `isArchived=false`；本轮未取最后推送日期 |
| [Rigby2D](https://github.com/jaisurya-dev-art/rigby2d) · [API](https://api.github.com/repos/jaisurya-dev-art/rigby2d) | 190 | PSD/SVG → 可编辑骨骼、mesh/权重、IK、动画、JSON/`.skel`/atlas；含 MCP，不能直接等同神经网络绑定。[S6] | 源码 MIT 或 Apache-2.0 二选一；商标和演示素材另有条款；格式互操作不代表 Spine 官方授权 | 未归档；最后推送 2026-11-09；public beta |
| [AnimatedDrawings](https://github.com/facebookresearch/AnimatedDrawings) · [API](https://api.github.com/repos/facebookresearch/AnimatedDrawings) | 12,806 | 类人绘画+BVH 动作 → 检测/分割/关节点配置、网格变形与 GIF/MP4；存在可修改中间数据。[S7] | 代码、检测/姿态权重、Amateur Drawings 数据 MIT；ChildlikeSHAPES 数据 CC-BY 4.0 | **已归档**；最后推送 2025-09-03 |
| [Anime2.5DRig](https://github.com/852wa/Anime2.5DRig) · 页面 | 414 | 分层 PSD → 浏览器内实时头像、可保存的设置 JSON、PNG/WebM/MP4；自动化规则+MediaPipe 驱动。[S11] | 主代码 MIT；MediaPipe FaceMesh Apache-2.0；未发现官方自研生成权重 | 未归档；本轮未取最后推送日期 |
| [spine-animation-ai](https://github.com/GenielabsOpenSource/spine-animation-ai) · [API](https://api.github.com/repos/GenielabsOpenSource/spine-animation-ai) | 659 | 图片部件/Spine 资产+自然语言 → Agent 辅助绑定/动画/预览；不是独立权重模型。[S12] | **PolyForm Noncommercial 1.0.0**；商业用途须另行许可；Spine 本身授权另算 | 未归档；最后推送 2026-08-26；仅作为受限参考，排除商业主链 |

### 3.2 只有视频交付，不能替代绑定资产

| 项目与 star 一手来源 | stars | 输入 → 输出 | 代码 / 权重条款 | 维护与取舍 |
| --- | ---: | --- | --- | --- |
| [LivePortrait](https://github.com/KlingAIResearch/LivePortrait) · [API](https://api.github.com/repos/KlingAIResearch/LivePortrait) | 19,442 | 头像图+驱动视频/图像 → 肖像动画视频；可控眼口/表情不等于 Cubism 参数工程。[S8] | 主体 MIT；分发包包含的 InsightFace 预训练检测模型仅非商业研究，商用须移除并替换 | 未归档；最后推送 2026-06-01；推荐做视频基线 |
| [MagicAnimate](https://github.com/magic-research/magic-animate) · [API](https://api.github.com/repos/magic-research/magic-animate) | 10,884 | 参考人像+DensePose 序列 → 人物动画视频；没有标准骨骼资产导出证据。[S13] | 代码及自有 HF 权重标 BSD-3-Clause；SD1.5、VAE、DensePose 等依赖仍独立核查 | 未归档；最后推送 2025-08-29；HF Demo 查询时 RUNTIME_ERROR |
| [DynamiCrafter](https://github.com/Doubiiu/DynamiCrafter) · [API](https://api.github.com/repos/Doubiiu/DynamiCrafter) | 3,003 | 单图+运动文字描述 → 短视频；1024 模型卡说明 16 帧、约 2 秒。[S14] | 代码 Apache-2.0；1024 权重仓库独立 LICENSE 也是 Apache-2.0，虽然模型卡未填 license 字段 | 未归档；最后推送 2024-09-08；HF Demo 查询时 RUNTIME_ERROR |
| [MimicMotion](https://github.com/Tencent/MimicMotion) · [API](https://api.github.com/repos/Tencent/MimicMotion) | 2,690 | 参考人体图+姿态/驱动视频 → 人体动作视频；无可编辑 rig 输出证据。[S15] | 代码以 Apache-2.0 为主并列第三方条款；**官方权重禁止任何商业或生产用途**，且涉及 SVD 条款 | 未归档；最后推送 2025-11-18；排除商业主链 |
| [FollowYourEmoji](https://github.com/mayuelala/FollowYourEmoji) · [搜索 API](https://api.github.com/search/repositories?q=FollowYourEmoji&per_page=3) / 页面 | 444 | 肖像+MediaPipe 表情 landmark 序列 → 表情动画视频。[S16] | HF 权重可访问，但无模型卡/明确 license 字段；常见根 LICENSE 路径未找到，不推导可商用 | 未归档；未取最后推送日期；非资产生成器，授权不明不纳入主链 |

### 3.3 非 AI 的编辑器与运行时基线

| 项目与 star 一手来源 | stars | 实际作用 | 许可、维护与集成判断 |
| --- | ---: | --- | --- |
| [PixiJS](https://github.com/pixijs/pixijs) · [API](https://api.github.com/repos/pixijs/pixijs) | 48,659 | 通用 Web 2D 渲染基础设施，不生成骨骼或 Live2D 模型。[S17] | MIT；未归档；最后推送 2026-11-09；适合浏览器预览底座，但不能因其 MIT 推导 Spine/Cubism 组件也免费 |
| [Spine Runtimes](https://github.com/EsotericSoftware/spine-runtimes) · [API](https://api.github.com/repos/EsotericSoftware/spine-runtimes) | 5,356 | 播放 Spine 导出的骨骼/mesh/动画；不是自动建模器。[S18] | **Spine Runtimes License**，不是 MIT/Apache；与 Editor 许可关联；未归档；最后推送 2026-11-06 |
| [Inochi Creator](https://github.com/Inochi2D/inochi-creator) · 页面 | 1,263 | Inochi2D puppet 编辑器，以分层贴图形变制作实时角色。[S19] | BSD-2-Clause；未归档；没有据此证明导出 CMO3/MOC3；适合独立开放格式路线，不是 Cubism 即插即用替换 |
| [DragonBonesJS](https://github.com/DragonBones/DragonBonesJS) · 页面 | 860 | DragonBones JavaScript/TypeScript 运行时；列有 Pixi、Phaser、Egret、Hilo、Cocos 集成。[S20] | MIT；未归档；本轮未取最后推送日期；README 转而推荐 LoongBones，旧引擎目录不能证明兼容最新 Pixi |
| [Cubism Web Framework](https://github.com/Live2D/CubismWebFramework) · 页面 | 238 | 加载、显示、控制已导出的 Cubism 模型；配合 Core 使用。[S9] | Framework 为 Live2D Open Software License；Core 为专有许可；发布另查 Release License；未归档 |
| [AnimeRun](https://github.com/lisiyao21/AnimeRun) · 页面 | 100 | 二维动画视觉对应/光流/区域匹配数据和 API，**不是自动建模或动画成品模型**。[S21] | README 的 TODO 仍列“Add license”；未归档；授权未确认，不引入商业主链 |

以上为 **21 个去重仓库**。LayerDiffuse 入口和 Forge 实现是同一研究线，分列是为了避免把入口仓库与实际可运行实现的 star/许可混用，不算两种独立技术突破。

## 4. 八个重点项目：怎么用、哪里不能用

### 4.1 See-through：最贴近“单图到可编辑 PSD”

- 官方 SIGGRAPH 2026 项目，README 描述至多 23 个语义图层，涵盖头发、脸、眼睛、衣服和配饰，并推断绘制顺序、补全被遮挡部分。`inference_psd.py` 输出 PSD，附带深度图和分割 mask。[S1]
- **权重**：[LayerDiff 3D](https://huggingface.co/layerdifforg/seethroughv0.0.2_layerdiff3d)、[动漫深度模型](https://huggingface.co/24yearsold/seethroughv0.0.1_marigold)、[SAM 部件解析](https://huggingface.co/24yearsold/l2d_sam_iter2)。**Demo**：[官方 README 链接的 HF Space](https://huggingface.co/spaces/24yearsold/see-through-demo)，查询时 RUNNING。[S1][S2][S22]
- 作者报告：1280 分辨率默认约 12–16 GB 显存；提供 offload / NF4 / block swap 的约 8–10 GB 方案。HF 演示说明为登录后每天约 1–2 次、每次约 2–3 分钟；这是作者说明，不是配额承诺或本机测速。[S1]
- **可行边界**：它解决“素材准备”，不是眼口闭合、转头网格、骨骼权重、物理参数或动作曲线。官方限制章节明确排除 rigging，并指出专业 Live2D 的艺术设计不能由单工序替代。最多 23 层也不能等同专业画师所需的全部细分部件。[S1]
- **许可**：代码 Apache-2.0；生成模型卡明确继承 Animagine/SDXL 的 Open RAIL++-M、LayerDiffuse 的 Open RAIL-M 等，允许商用但有用途和传播约束；深度模型也有 Open RAIL++ 约束；SAM 模型 Apache-2.0。Space 自身 MIT 标签不改变模型条款。[S2][S22]
- **集成建议**：独立 Python/GPU 工序，输出 PSD+mask+方法版本，让画师确认后再进绑定引擎。不要将算法猜测的遮挡内容直接覆盖画师认可的源图。

### 4.2 Qwen-Image-Layered：通用拆层的良好对照组

- 真实发布的图像到多 RGBA 层模型，不是名称相似的普通图像编辑模型。官方应用支持将图层导出为 PSD、ZIP、PPTX，并支持层级进一步拆分。[S3]
- **权重**：[Qwen/Qwen-Image-Layered](https://huggingface.co/Qwen/Qwen-Image-Layered)；**Demo**：[官方 HF Space](https://huggingface.co/spaces/Qwen/Qwen-Image-Layered)，查询时 RUNNING。代码及模型卡均为 Apache-2.0。[S3][S22]
- **关键限制**：官方说明提示词用于描述整张图及可能遮挡的内容，**不能显式控制单层的具体语义**；发布权重专门微调于 image-to-multi-RGBA，text-to-multi-RGBA 能力有限。不能据“支持拆层”推导自动给出眼白、睫毛、瞳孔、内口等准确命名的完整 Live2D 素材。[S3]
- 可通过 Diffusers/Python 集成；官方示例使用 CUDA/bfloat16。此轮查阅材料没有足够可靠的统一最低显存指标，不写未经验证的数字。[S3]
- **判断**：授权更简单、适用面更广；针对动漫角色，应与 See-through 做同图对比后再选，不能只按 Qwen 品牌决定。

### 4.3 psd2live：继续保留为 Live2D 主执行链

- 当前上游 README 明确提供：按分层 PSD 自动生成网格、变形器、参数、动作和物理，保存完整 `.psd2live` 工程，导出 `.cmo3` 与 `.moc3` 文件族，支持 CLI/MCP。某些骨骼和模拟能力会烘焙或降级为 Cubism 结构，并产生损失报告。[S4]
- **权重/Demo**：不是独立神经网络模型，无必须下载的 HF 权重；[官方 Releases](https://github.com/tsunehimatoi/psd2live/releases) 和 [示例资产](https://github.com/tsunehimatoi/psd2live-examples) 是更合适的入口。示例素材权利不得自动套用代码许可。[S4]
- **真实边界**：需要合理分层和部件识别。官方说明导出成功不等于所有目标运行时效果一致；必须保存原工程，诊断 JSON 不是完整源工程。Spine/DragonBones/glTF 等导出仍标为实验性。[S4]
- **许可**：主应用、核心引擎、Cubism/PSD 导出 GPL-3.0；中立绑定 IR、部分导出框架和 Rust runtime 等 MIT。若分发或嵌入，按模块逐项确认，不把整个仓库简单标成 MIT。[S4]
- **对本仓判断**：现有 `AGENTS.md` 已要求复用 `vendor/psd2live`，已有方向研究也要求官方 Editor/运行时验收。因此优先增强上游素材准备和质量闭环，而非因新项目宣传改换引擎。本文核对的是远端当前 README，**没有证明本仓固定子模块版本具备远端全部最新功能**。

### 4.4 Stretchy Studio：最直接的“See-through 后半段”候选

- 官方 README 明确针对 See-through，支持 PSD/PNG 导入、自动 mesh、DWPose 姿态检测辅助绑定、顶点蒙皮、形状键、时间轴和 **Spine 4.0 JSON 导出**；支持重新打开 `.stretch` 工程。[S5]
- **Demo**：[浏览器编辑器](https://editor.stretchy.studio)。无独立官方训练权重卡；DWPose 为外部模型依赖，不能由主代码 MIT 推导整个模型链同许可。[S5]
- **集成性**：WebGL/JS 前端，技术形态接近本仓浏览器预览。适合比较关节点纠错、mesh 密度、遮挡层级和动画编辑交互，不要求将整个编辑器嵌进本仓。[S5]
- **边界**：Spine 4.0 JSON 不等于 `.spine` 编辑器源工程，更不等于 Live2D CMO3。README 宣称可导出，但此轮未实际在官方 Spine runtime/Editor 验证格式、版本和变形保真度。项目的“SOTA”“professional-grade”等宣传不作为质量结论。

### 4.5 Rigby2D：面向游戏资产的完整候选，而非已成熟标准

- 官方 README 提供 PSD/SVG AutoRig，生成骨骼、关节、可弯曲 mesh 和 IK；具备权重网格、约束、动作曲线、音频口型、Python 脚本与 MCP。提供 JavaScript、Rust、Godot、Unity 等运行时接入说明。[S6]
- **权重/Demo**：无经本轮核验的专用神经网络权重；[官方演示页](https://rigby2d.com/demos/)、[AutoRig 文档](https://rigby2d.com/docs/autorig.html)、[导出文档](https://rigby2d.com/docs/export.html)、[运行时文档](https://rigby2d.com/docs/runtimes.html) 是官方入口链接，本轮能力依据以已读取 README 为主。
- **许可**：源码 MIT OR Apache-2.0；项目商标和角色示例不属于这两个源码许可，一些 DragonBones 演示素材为 CC BY-NC-SA 4.0。[S6]
- **边界**：public beta、190 stars，只能称值得 PoC，不称成熟 Spine 替代。官方对 JSON/二进制 `.skel` 的 clean-room 互操作说明同时声明兼容性不保证；能够写同名格式不是目标引擎验证通过。[S6]
- 对游戏目标有吸引力；对必须交付 Cubism 原生工程的当前目标，优先级低于现有 psd2live。

### 4.6 AnimatedDrawings：不能误归为“只有视频”的高 star 项目

- 输入类人绘画后，检测、分割、估计关节，并将 BVH 动作重定向到二维角色。除了 GIF/MP4，还保留 `mask.png`、`texture.png`、`char_cfg.yaml`；官方支持网页修正关节点并重渲染。[S7]
- **权重**：[官方 GitHub Releases](https://github.com/facebookresearch/AnimatedDrawings/releases)，而非必须去 HF。**Demo**：[Meta 官方演示](https://sketch.metademolab.com/)，本轮未验证交互可用性。[S7]
- 代码和检测/姿态权重 MIT，是授权相对清晰的算法参考；仓库已归档，旧 TorchServe/OpenMMLab 依赖需要独立做安全和环境维护评估。[S7]
- **边界**：默认模型假设两臂两腿的类人骨架；不同骨架需要手工配置。可编辑的是其内部 mask/关节/动作配置，官方没有宣称输出 Live2D CMO3 或 Spine 权重工程。它适合作为绑定算法和动作重定向基线，不是专业面部拆层制作链。

### 4.7 LivePortrait：值得保留，但只放在视频产品线

- 参考头像和驱动输入生成肖像动画，提供 stitching、眼口 retargeting 等控制；不输出 Cubism 分层、mesh、Spine skeleton 或专业编辑器工程。[S8]
- **权重**：[KlingTeam/LivePortrait](https://huggingface.co/KlingTeam/LivePortrait)；**Demo**：[KlingTeam/LivePortrait Space](https://huggingface.co/spaces/KlingTeam/LivePortrait)，查询时 RUNNING。[S8][S22]
- **重要授权差异**：代码许可主体为 MIT，HF 模型卡也标 MIT，但官方 LICENSE 明确指出 InsightFace 检测模型仅供非商用研究，商业使用须移除并替换。HF 文件列表实际包含 `insightface/models/buffalo_l/`，不能忽略这个提醒。[S8][S22]
- **判断**：适合演示“头像会动”、生成视频素材或验证表情交互，不适合用它证明“自动生成可交给画师的 Live2D 模型”。

### 4.8 官方 Cubism Web Framework：交付对照，而非 AI 替代

- 官方说明其用途是显示和操控 Cubism Editor 输出的模型，必须配合 Cubism Core。当前 README 标出与 Cubism 5.3 的兼容说明。[S9]
- 无 HF 模型或 AI 权重。应使用官方模型文件族和官方 SDK 构建兼容性测试，不从任意第三方演示反推格式正确。
- Framework 的 Live2D Open Software License、Core 的专有许可、应用发布许可分别处理。仓库 LICENSE 对最近财年营业额约 1,000 万日元门槛列有 Release License 要求，但具体主体、用途、可扩展应用类别仍以完整官方条款为准，不能把单个阈值当成全面商业授权。[S9]
- **判断**：即使 stars 远低于 PixiJS，也比通用高 star 视频模型更能回答本项目的“导出后能不能正确播放”。它不替代 Editor 中打开、精修、保存重开的验证。

## 5. 其他候选为什么不优先

### LayerDiffuse / LayerDiffusion

它是透明图像生成和前景/背景联合生成的有用基础组件，尤其处理半透明边缘，而不是简单去背景。Forge 实现列出了透明 latent 的编码/解码及前景背景条件生成模型。但这不自动产生带眼口、左右肢体和绘制顺序的角色语义图层。建议先用专门的 See-through 和通用的 Qwen 做成品拆层对比；需要透明边缘或特定素材补图时，再下沉到 LayerDiffuse。[S10]

### MagicAnimate / MimicMotion / DynamiCrafter / FollowYourEmoji

- MagicAnimate 有 10,884 stars，但生成的是人物视频；官方 HF Demo 查询时为 RUNTIME_ERROR。代码和自有权重的 BSD 不覆盖所有基础模型/检测依赖。[S13][S22]
- MimicMotion 官方作者报告 72 帧模型在 16 GB 显存可运行，35 秒示例在 RTX 4090 上约 20 分钟；这是离线视频生成，不是实时骨骼角色。**权重 LICENSE 明确禁止商业和生产使用**；不能因 SVD 上游存在有限商业许可就忽略作者自己的限制。[S15]
- DynamiCrafter 1024 权重有独立 Apache-2.0 LICENSE，不能因模型卡缺 license 元数据就判定无授权，也不能把模型卡 HTML 注释中的旧“non-commercial”模板当成生效条款。它仍然只生成短视频，并明确列出人脸错误、文字不清和闪烁问题；Demo 查询时 RUNTIME_ERROR。[S14][S22]
- FollowYourEmoji 的官方 HF 权重存在，但仓库模型卡缺失、许可未确认；不把“下载得到”称为可商用开源。[S16][S22]

### Animer / AnimeRun / 同名与不相关项目

- 本轮官方 GitHub 搜索 `Animer`、`animer animation`、`Animer 2D`，没有确认到与本需求匹配且有一手输入输出/权重证据的高质量 “Animer” 2D 自动绑定项目。结果出现 Android 动画库、Unity tween、Animal Pose/Shape 等同名或近名项目；**不凭名称补齐推荐清单**。这不证明所有平台都不存在相关研究。[S23]
- AnimeRun 官方 README 明确是 NeurIPS 2022 二维视觉对应数据/API，包含光流和区域匹配，不是“一图生成可编辑角色”；README 还保留添加许可的 TODO，故仅作数据/算法线索。[S21]
- 不纳入只做三维人物/动物 mesh 自动蒙皮、3D 视频重建的项目；2D 截图或卡通渲染不改变它们的交付类别。
- spine-animation-ai 有源码和参考价值，但 PolyForm Noncommercial **不是无条件商用的开放源码许可**；从商业主链排除，而不是混入“全开源免费方案”。[S12]

## 6. 运行时路线怎么选

| 目标 | 建议组合 | 必须承认的边界 |
| --- | --- | --- |
| 交给 Live2D 画师/VTuber | PSD → psd2live → CMO3 + 原工程；官方 Cubism SDK 验证运行包 | CMO3 源工程、MOC3 运行包、视频是三份独立验收，不可互代 |
| Web 2D 游戏角色 | 比较 Stretchy/Rigby 的 rig 与动画导出；PixiJS 作为渲染基础 | PixiJS 不自带通用自动绑定；接入 Spine 时还受 Spine Runtime 许可约束 |
| 已有 Spine 商业管线 | 官方 Spine Editor/Runtime，AI 只辅助素材与命令 | Runtime 不是 MIT；要确认 Editor 许可和导出版本。JSON 文件本身不等于编辑器源项目 |
| Godot/Unity 等多引擎试验 | 先对 Rigby2D 自有 runtime 或 psd2live 实验性导出做小样验证 | 不能因 README 罗列引擎名字就承诺目标版本兼容；实测 mesh/权重/约束/贴图混合模式 |
| 完全开放格式的 VTuber | 单独评估 Inochi2D Creator/配套生态 | 这是另一种 puppet 格式，不是免费获得 Cubism 原生编辑兼容 |
| 既有 DragonBones 项目 | DragonBonesJS/MIT 可维持旧格式集成 | 明确核对引擎版本与维护成本；未证明兼容最新 Pixi，不建议仅因 MIT 就重建新主链 |

Spine Runtimes 当前 LICENSE 指向 Editor 许可第 2 节；其他集成路径要求产品每位用户取得相应 Editor 许可并保留通知。它不是一句“每个游戏玩家都必须买 Editor”的泛化规则，需按实际使用场景完整阅读条款。[S18]

## 7. 建议验证方案：最少工作回答关键问题

本节是模型与资产链的专项研究建议，不是已实施能力，也不是工期承诺。**产品整体优先验证第 0.4 节的人机协作闭环**；下列顺序只适用于上游拆层与绑定工具的对比，不代表产品要先追求全自动生成。

1. **固定 6–10 张真实样本**：至少覆盖正面/侧面、交叉肢体、长发遮脸、透明饰品、宽松衣服，以及已有画师分层 PSD 的对照图。输入与图权明确，不用随机最佳示例代替业务样本。
2. **只先比较拆层**：See-through 对 Qwen。保留每层 PNG、PSD、mask、画师纠错记录、模型版本及耗时。衡量主体重合成误差、遮挡露底、层语义正确率和画师返工分钟数，而非图层越多越好。
3. **检查分层契约**：将输出映射到绑定引擎需要的部件命名、左右侧、遮挡顺序；缺闭眼/内口/耳后发等素材时明确阻断并请求补画，不把缺素材伪装成绑定问题。
4. **绑定只做两条对照**：Live2D 主链继续 psd2live；游戏链选 Stretchy 或 Rigby 一项做 PoC。保留源工程、mesh/权重和动作，检查中性姿态、端点及连续组合姿态。
5. **验收真实交付**：Cubism Editor 打开/修改/保存/重开；官方 Core/Web Framework 播放；若走 Spine/Godot，固定目标版本并重测。逐项记录降级与损失，不用浏览器视频代替资产验收。
6. **最后再算产品收益**：同等画师接受质量下，比较总历时、主动工时、返工次数和 GPU/服务成本。对外宣传只覆盖实际验收的输入范围。

**最重要的可行边界**：现有一手证据支持“单图拆层和初版绑定可以自动化并保留部分可编辑结果”，不支持“任意角色图一键得到专业级、完全兼容、无人工修正的 Live2D/Spine 工程”。

## 8. 一手来源索引

以下来源均在 2026-11-10 实际获取；条目内注明的补充官方入口链接不代表本轮逐页执行或演示验收。

- **[S1] See-through**：[官方仓库与 README](https://github.com/shitagaki-lab/see-through)，[README 原文](https://raw.githubusercontent.com/shitagaki-lab/see-through/main/README.md)。重点：PSD 输出、23 层、显存说明、Limitations 中排除 rigging；论文入口 [arXiv 2602.03749](https://arxiv.org/abs/2602.03749) 为 README 引用。
- **[S2] See-through 权重卡**：[LayerDiff 3D](https://huggingface.co/layerdifforg/seethroughv0.0.2_layerdiff3d/blob/main/README.md)、[Marigold](https://huggingface.co/24yearsold/seethroughv0.0.1_marigold/blob/main/README.md)、[SAM](https://huggingface.co/24yearsold/l2d_sam_iter2/blob/main/README.md)。逐项说明上游模型和授权。
- **[S3] Qwen-Image-Layered**：[官方 README](https://github.com/QwenLM/Qwen-Image-Layered)、[官方 HF 模型卡](https://huggingface.co/Qwen/Qwen-Image-Layered/blob/main/README.md)。提示词限制、导出格式和 Apache-2.0；论文入口 [arXiv 2512.15603](https://arxiv.org/abs/2512.15603) 为 README 引用。
- **[S4] psd2live**：[官方 README](https://github.com/tsunehimatoi/psd2live)、[README 原文](https://raw.githubusercontent.com/tsunehimatoi/psd2live/master/README.md)。自动化、MCP、输出、实验性导出和按模块许可。
- **[S5] Stretchy Studio**：[官方 README](https://raw.githubusercontent.com/MangoLion/stretchystudio/master/README.md)、[MIT LICENSE](https://github.com/MangoLion/stretchystudio/blob/master/LICENSE)。DWPose、Spine 4.0 JSON 和工程输入。
- **[S6] Rigby2D**：[官方 README](https://raw.githubusercontent.com/jaisurya-dev-art/rigby2d/develop/README.md)。AutoRig、public beta、多引擎、双许可、素材例外和互操作免责声明。
- **[S7] AnimatedDrawings**：[官方 README](https://github.com/facebookresearch/AnimatedDrawings)、[MIT LICENSE](https://github.com/facebookresearch/AnimatedDrawings/blob/main/LICENSE)。中间 mask/texture/关节 YAML、BVH 重定向、权重许可；归档状态见 [API](https://api.github.com/repos/facebookresearch/AnimatedDrawings)。
- **[S8] LivePortrait**：[官方仓库](https://github.com/KlingAIResearch/LivePortrait)、[官方 LICENSE 原文](https://raw.githubusercontent.com/KlingAIResearch/LivePortrait/main/LICENSE)、[HF 模型卡](https://huggingface.co/KlingTeam/LivePortrait/blob/main/README.md)。旧 `KwaiVGI/LivePortrait` 仓库地址已重定向到当前主体，不重复计数。
- **[S9] Cubism Web Framework**：[官方 README](https://raw.githubusercontent.com/Live2D/CubismWebFramework/develop/README.md)、[官方 LICENSE](https://raw.githubusercontent.com/Live2D/CubismWebFramework/develop/LICENSE.md)。Framework/Core/发行许可分离。
- **[S10] LayerDiffuse**：[官方入口](https://github.com/lllyasviel/LayerDiffuse)、[Forge 实现 README](https://raw.githubusercontent.com/lllyasviel/sd-forge-layerdiffuse/main/README.md)、[Diffusers 权重卡](https://huggingface.co/lllyasviel/LayerDiffuse_Diffusers/blob/main/README.md)、[v1 权重卡](https://huggingface.co/LayerDiffusion/layerdiffusion-v1/blob/main/README.md)。原 `layerdiffusion/sd-forge-layerdiffuse` API 返回当前 `lllyasviel` 仓库，不重复计 star。
- **[S11] Anime2.5DRig**：[官方 README](https://raw.githubusercontent.com/852wa/Anime2.5DRig/main/README.md)、[MIT LICENSE](https://github.com/852wa/Anime2.5DRig/blob/main/LICENSE)。PSD+设置 JSON 保存、OBS、视频、MediaPipe；没有把它的设置 JSON 当成 Cubism 工程。
- **[S12] spine-animation-ai**：[官方 README](https://raw.githubusercontent.com/GenielabsOpenSource/spine-animation-ai/main/README.md)、[许可入口](https://github.com/GenielabsOpenSource/spine-animation-ai/blob/main/LICENSE)。README 明确 PolyForm Noncommercial 及商业另行许可。
- **[S13] MagicAnimate**：[官方 README](https://github.com/magic-research/magic-animate)、[BSD LICENSE](https://raw.githubusercontent.com/magic-research/magic-animate/main/LICENSE)、[官方权重卡](https://huggingface.co/zcxu-eric/MagicAnimate/blob/main/README.md)、[Demo](https://huggingface.co/spaces/zcxu-eric/magicanimate)。
- **[S14] DynamiCrafter**：[官方 README](https://github.com/Doubiiu/DynamiCrafter)、[1024 模型卡](https://huggingface.co/Doubiiu/DynamiCrafter_1024/blob/main/README.md)、[权重独立 LICENSE](https://huggingface.co/Doubiiu/DynamiCrafter_1024/blob/main/LICENSE)、[Demo](https://huggingface.co/spaces/Doubiiu/DynamiCrafter)。
- **[S15] MimicMotion**：[官方 README](https://github.com/Tencent/MimicMotion)、[代码 LICENSE](https://raw.githubusercontent.com/Tencent/MimicMotion/main/LICENSE)、[HF 模型卡](https://huggingface.co/tencent/MimicMotion/blob/main/README.md)、[权重 LICENSE](https://huggingface.co/tencent/MimicMotion/blob/main/LICENSE)、[NOTICE/SVD 条款](https://huggingface.co/tencent/MimicMotion/blob/main/NOTICE)。非商业/非生产限制直接来自权重 LICENSE。
- **[S16] FollowYourEmoji**：[官方 README](https://raw.githubusercontent.com/mayuelala/FollowYourEmoji/main/README.md)、[官方链接的权重仓库](https://huggingface.co/YueMafighting/FollowYourEmoji)、[HF API](https://huggingface.co/api/models/YueMafighting/FollowYourEmoji)。HF 无模型卡不代表仓库不存在；此轮没有确认可商用许可。
- **[S17] PixiJS**：[官方仓库](https://github.com/pixijs/pixijs)、[API](https://api.github.com/repos/pixijs/pixijs)。通用 2D renderer 定位与 MIT 许可。
- **[S18] Spine Runtimes**：[官方仓库](https://github.com/EsotericSoftware/spine-runtimes)、[4.3 分支 LICENSE 原文](https://raw.githubusercontent.com/EsotericSoftware/spine-runtimes/4.3/LICENSE)。不能由源码公开推导自由商用。
- **[S19] Inochi Creator**：[官方 README](https://raw.githubusercontent.com/Inochi2D/inochi-creator/v0_8/README.md)、[BSD-2-Clause LICENSE](https://raw.githubusercontent.com/Inochi2D/inochi-creator/v0_8/LICENSE)。
- **[S20] DragonBonesJS**：[官方 README](https://raw.githubusercontent.com/DragonBones/DragonBonesJS/master/README.md)、[MIT LICENSE](https://raw.githubusercontent.com/DragonBones/DragonBonesJS/master/LICENSE)、[官方仓库](https://github.com/DragonBones/DragonBonesJS)。
- **[S21] AnimeRun**：[官方 README](https://raw.githubusercontent.com/lisiyao21/AnimeRun/main/README.md)、[官方仓库](https://github.com/lisiyao21/AnimeRun)。数据/API 定位和许可 TODO。
- **[S22] HF 查询时状态**：[See-through Space API](https://huggingface.co/api/spaces/24yearsold/see-through-demo)、[Qwen Space API](https://huggingface.co/api/spaces/Qwen/Qwen-Image-Layered)、[LivePortrait 模型 API](https://huggingface.co/api/models/KlingTeam/LivePortrait)、[LivePortrait Space API](https://huggingface.co/api/spaces/KlingTeam/LivePortrait)、[MagicAnimate Space API](https://huggingface.co/api/spaces/zcxu-eric/magicanimate)、[DynamiCrafter Space API](https://huggingface.co/api/spaces/Doubiiu/DynamiCrafter)。`runtime.stage` 分别为 RUNNING、RUNNING、（模型非 Space）、RUNNING、RUNTIME_ERROR、RUNTIME_ERROR；均只是当时快照。
- **[S23] 候选发现用官方搜索 API**：[live2d automatic](https://api.github.com/search/repositories?q=live2d+automatic&sort=stars&per_page=8)、[2d character rigging](https://api.github.com/search/repositories?q=2d+character+rigging&sort=stars&per_page=8)、[image layered](https://api.github.com/search/repositories?q=image+layered&sort=stars&per_page=8)、[Animer](https://api.github.com/search/repositories?q=Animer&sort=stars&per_page=8)、[Animer 2D](https://api.github.com/search/repositories?q=Animer+2D&per_page=8)。搜索用于发现，不把搜索无结果当成技术不存在的证明。
