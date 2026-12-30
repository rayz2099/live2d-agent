# StandRig 远程项目研究

研究日期：2026-11-12。范围仅限 [sayaka-aiart/StandRig](https://github.com/sayaka-aiart/StandRig) 的官方 README、目录、关键源码和 GitHub 元数据；**未读取、分析或验证当前本地业务代码**。源码链接固定至本次检查的提交 [`c3166aa138f07bc289027c7a9060fc64cc0f082a`](https://github.com/sayaka-aiart/StandRig/commit/c3166aa138f07bc289027c7a9060fc64cc0f082a)。仅获取文本，未安装依赖、运行远程代码，也未读取 `.env`、环境变量或凭据文件。

## 1. 先回答：这是什么，是否同类

**它是“供 AI 操作的独立 2D 建模引擎＋浏览器播放运行时”，不是单图自动生成原生 Live2D/Spine 的工具。** 官方定位是：输入已经拆好部件的 PSD，由外部 MCP 兼容 AI 客户端编辑网格、变形器和参数关键形，最后用数字参数驱动播放；版本为早期开发者版 0.2.0。[S1]

若比较的是“自然语言意图→AI 调用工具→2D 建模→Web 预览”，属于同一问题域；若比较的是“产出可交给 Live2D Cubism 或 Spine 原生编辑器继续制作的工程”，**不能视为相同交付链路**：StandRig 的已确认交付物是自有 JSON / `.srig` / `standrig-bundle`，并明确不生成、转换或播放 `.cmo3` / `.moc3`。Spine 原生工程导出在本次目录与导出入口核查中未找到支持证据。这里不对本地项目作实现程度判断。[S1][S4][S8][S9][S10][S19]

用后端工程类比：外部 AI 客户端类似调用方，MCP 是工具协议适配层，本地 HTTP 服务是应用服务，自有建模核心是领域逻辑，自有播放器是执行环境；并非把 MCP 接到 Cubism 后直接输出 Cubism 原生模型。该调用关系由架构文档和 MCP 的实际 HTTP 转发代码共同确认。[S4][S5]

## 2. 目标用户与实际工作流

官方面向早期开发者；从其接入条件看，直接使用者需要准备分层素材、配置外部 AI 客户端，并负责目视验收；应用开发者也可不依赖 MCP，直接嵌入 `core` / `runtime`。当前浏览器 UI 使用日文标签。[S1][S2][S4]

1. **先准备素材**：画师提供已分部件的 PSD；眼、口、头发、脸、脖子等需按运动需求独立分层，并补齐运动后露出的背面及连接区域。不是上传任意平面图就能开始绑定。[S3]
2. **本地导入与检查**：浏览器解析 PSD，把图层图像、位置和层级转换为 StandRig 模型，保存至本地服务；人工核对位置、遮挡、颜色和可见性。源码实际使用 `ag-psd`，逐层创建图像资产及 Part。[S3][S6]
3. **连接外部 AI**：用户另行配置支持 stdio MCP 的客户端；先读取当前模型，再提出“做眨眼”等任务。AI 订阅、费用和工具权限由客户端管理，StandRig 不提供内置 AI 模型。[S1][S2]
4. **制作与验收**：准备参考图和清单，执行 dry-run、数值 QA，再提交并检查最大姿态的视觉效果。源码存在版本校验、QA 门禁、提交前检查点；但**数值通过不是视觉完成证明**，参考图绘制也不是 MCP 自带能力。[S2][S5][S7]
5. **播放及交付**：滑杆、外部数值或自有 motion JSON 驱动模型；导出 StandRig JSON、含图片的 `.srig` 或 bundle。需要摄像头和原生推流时，另用 StandRig Connect；需要 OBS 时还须独立安装 OBS。[S1][S8]

## 3. 输入输出与自动化边界

| 问题 | 查证结论 | 证据级别与来源 |
| --- | --- | --- |
| 能否自动拆图？ | **不支持单图自动拆部件**。素材入口只接受 PSD，至少两个含实际画面内容的图像层；直接 PNG、单层/合并 PSD、PSB 不支持。 | README 明确限制；源码校验扩展名、PSD 文件头和有效图层数。[S1][S3][S6] |
| 导入 PSD 后会自动动起来吗？ | **不会自动得到完整绑定或动作**。导入器创建图层资产、Part、默认参数和空物理链；官方要求随后制作参数绑定。 | 宣传说明与导入器返回结构一致。[S1][S6] |
| 是否真的能制作绑定？ | **有实现，不只是规划**。`modelingOps.ts` 实际生成规则网格或按透明度筛选的网格，并写入参数绑定和关键值；另有网格关键形、变形器绑定等操作。它是可编程制作工具，不等于自动理解任意 PSD 后一键完成全角色绑定。 | 源码已核实网格生成及参数绑定写入；完整自动绑定被 README 明确否定。[S10][S1] |
| 模型文件可输入什么？ | 自有 `rig.json`、含图片 JSON / `.srig`、StandRig bundle。`.srig` 仍是 JSON，不含原始 PSD 或 Connect 设置。 | README 文档声明；bundle 解析器检查自有格式与版本。[S8][S9] |
| 可输出什么？ | 自有模型 JSON、含图片 `.srig`、自包含 `standrig-bundle`；MCP 导出入口明确声明不做 Cubism 转换。 | README 与 bundle 实现、MCP 导出工具一致。[S8][S9][S5] |
| 是否生成/播放原生 Live2D？ | **不生成、不转换、不播放 `.cmo3` / `.moc3`**。可交换有限范围的 `.exp3.json` 表情，但这不是完整 Live2D 模型兼容；`.motion3.json` 导入未实现。 | 官方明确限制；MCP motion 工具也明确排除 Live2D motion3。[S1][S5] |
| Cubism Bridge 是否意味着原生建模？ | **不是**。StandRig 适配器可读 Editor 信息，以及设置/清除临时参数；不提供持久化编辑、自动同步、文件保存、模型转换或动作导入。Bridge 自身的独立 API 不应算作 StandRig 已有能力。 | 官方专门文档；MCP 实际暴露 status/read/pose 三类工具。[S11][S5] |
| 是否生成 Spine？ | **未发现已实现的 Spine 导入、导出或播放器证据**。不能因其具有网格、蒙皮或物理概念，就认定支持 Spine 工程格式。 | 本次完整目录与自有输出格式核查的有限否定结论，不扩大为对所有关联项目的结论。[S19][S9][S5] |
| 摄像头、直播输出是否内置？ | 本仓库不含摄像头追踪模型、OBS 控制或 Spout2 sender；透明网页可供 OBS Browser Source 使用。摄像头及原生输出由独立 Connect 提供，本次未审计 Connect 实现。 | 官方能力分界。[S1][S4] |

## 4. AI 模型与算法依赖

**这里的“AI”主要是外部调用方式，不是仓库自带的生成模型。** README 明确不提供 AI 模型、自动拆图或图像生成服务；架构明确核心引擎不依赖 AI provider 或 MCP 客户端。MCP 源码负责工具注册、输入校验、文档资源和调用本地 HTTP 服务；该入口没有模型推理逻辑。不能据此认定必须使用某一家大模型，也不能把“无需指定模型”理解为无需外部 AI 客户端就能完成自然语言建模。[S1][S4][S5]

已确认依赖及算法：

- **素材解析与编码**：核心直接依赖 `ag-psd 31.0.2`、`pako 2.1.0`、`pngjs 7.0.0`；MCP 依赖官方 `@modelcontextprotocol/server 2.0.0` 和 `zod 4.4.3`。构建使用 TypeScript / Vite。这些是格式、传输和开发工具，不是 AI 权重。[S12]
- **网格生成**：实际调用规则网格或 alpha-aware 网格生成；后者从规则格子出发，跳过中心点透明度低于阈值的格子，并整理顶点，不能解释为神经网络分割或自动拆图。[S10][S13]
- **参数驱动**：关键值采样与插值已实现，包括线性、smoothstep、hold、arc、自定义曲线。[S14]
- **确定性变形**：官方所谓“AI deformation”是 smooth、relax、inflate、pinch、bend、contour-follow 六种数值操作和 Blend Shape，不是图像生成；须有明确目标、坐标、半径、位移限制等输入。[S15]
- **局部蒙皮辅助**：核心有沿网格局部 V 轴生成 root/middle/tip 权重的函数，要求三个不同的变形器 ID；这是有条件的算法辅助，不是任意骨架自动绑定的证据。本次未核验该辅助函数的完整 UI/MCP 端到端入口。[S16]

音频能力存在需要澄清的文档口径：README 功能表将音频口型列入 StandRig，但后文又明确“音频估计/采集与同步调整属于 Connect，而非 StandRig 本身”，并提及 Connect 的 uLipSync MFCC 适配。本次不把该功能计入本仓库已验证能力，也未进一步核对外部 Connect 模型或依赖。[S1，L22–35、L198–200]

## 5. 部署成熟度与许可

- **成熟度定位**：官方自称早期开发者版 `0.2.0`，workspace 包为 `private:true`，未发布 npm；从源码安装、构建后启动，不是现成桌面发行包。Node 要求 `^22.12.0 || >=24.0.0`，官方本地测试环境为 Windows + Node 24。[S1][S12][S17]
- **公开验证证据**：CI 配置包含 Windows / Ubuntu × Node 22 / 24 的构建、测试及 API 文档一致性检查；本次对应提交的 GitHub Actions [运行 43019766297](https://github.com/sayaka-aiart/StandRig/actions/runs/43019766297) 实际状态为 `completed / success`。这是公开自动化验证，不证明任意生产画稿的绑定质量。[S18][S20]
- **发行现状**：研究时 GitHub Releases API 返回 `[]`，tags API 返回 `[]`；仓库有源码打包流程，但该事实不能写成“已经发布可下载 Release”。发布文档也明确生成的 source ZIP 不是预编译可执行文件。[S17][S21]
- **服务边界**：本地、单所有者工具，只绑定回环地址，校验 Host / Origin，**没有账号或鉴权**；官方禁止通过反代、公网隧道或 LAN 暴露。本仓库不能直接视为可部署的多租户云产品。[S22][S4]
- **兼容性未完成项**：下一版 `0.3.0` 的 runtime compatibility 策略已经决定，但文档明确当前 `0.2.0` 尚未实施强制兼容校验。这是后续工作，不是现有保障。[S23]
- **许可**：原创代码、文档与几何样例采用 **Apache-2.0**；第三方依赖保留各自许可。导入 PSD、用户角色图片和 README 截图角色不受仓库许可证授权。复用源码仍需遵循许可证及 NOTICE 条款，不能顺带使用展示角色素材。[S24]

## 6. 明确限制与尚不确定项

1. **已明确不支持**：单图自动拆层、PSD 导入即完整绑定、原生 `.cmo3` / `.moc3` 生成/转换/播放、`.motion3.json` 导入，以及经 StandRig Bridge 持久化修改 Cubism 工程。[S1][S11]
2. **PSD 不完全兼容 Photoshop**：图层效果、调整层、矢量蒙版、文本、智能对象等需逐项比对；大画布/多图层的上限及性能尚未认证；模型 JSON 请求上限为 128 MiB，图片编码后可能比 PSD 本身更大。[S3]
3. **视觉质量不能由 CI 代替**：官方记录“据项目所有者确认，生产角色 E2E 已完成”，但角色 PSD / 模型不公开；本次无法复核，也没有运行样例或目视验收。应把该记录归为维护者陈述，而非本次已验证效果。[S1][S4，L81–85]
4. **Spine 与视频文件导出**：本次未找到支持证据；透明网页/OBS 接入不等于工具自带 MP4 等离线视频编码输出。若这些是采购或集成前提，需向作者确认，不应凭产品名称补全能力。[S1][S19]
5. **部分文档有更新滞后**：例如架构图仍称 Bridge 为 Future，但当前 README、专门文档与 MCP 源码已有只读/临时参数接入；MCP 文档开头的固定工具数也与源码新增入口不一致。本文按具体入口描述，不引用旧数量。[S4][S11][S5][S2]

**判断边界**：足以确认它与“AI 辅助 2D 建模工作台”同类；不足以把它称为“自动拆图并生成原生 Live2D/Spine 的同类实现”。是否与你的项目实质重合，仍应按输入素材前提、AI 是否内置、原生工程交付、人工验收责任这四项自行对照。[S1][S5][S8][S11]

## 来源索引

以下源码和文档均固定至研究提交；API / Actions 是研究时快照。

- [S1] [官方英文 README：定位、功能边界、运行要求、AI 客户端及外部集成](https://github.com/sayaka-aiart/StandRig/blob/c3166aa138f07bc289027c7a9060fc64cc0f082a/README.en.md#L5-L221)。关键行：定位 L5–7；不提供拆图/模型 L34；Live2D 边界 L60；PSD L107–113；外部客户端 L115–143；motion L145–149；音频口径 L22–35、L198–200。
- [S2] [MCP 设置、工具及操作流程](https://github.com/sayaka-aiart/StandRig/blob/c3166aa138f07bc289027c7a9060fc64cc0f082a/docs/MCP.md#L1-L95)。
- [S3] [PSD 素材要求、导入过程与明确限制](https://github.com/sayaka-aiart/StandRig/blob/c3166aa138f07bc289027c7a9060fc64cc0f082a/docs/PSD.md#L3-L28)。
- [S4] [架构、包职责、输出格式、未实现项和 E2E 陈述](https://github.com/sayaka-aiart/StandRig/blob/c3166aa138f07bc289027c7a9060fc64cc0f082a/docs/ARCHITECTURE.md#L3-L85)。
- [S5] [MCP 实际实现：本地 HTTP 转发、事务、导出、motion、Bridge 工具](https://github.com/sayaka-aiart/StandRig/blob/c3166aa138f07bc289027c7a9060fc64cc0f082a/packages/mcp/src/server.mjs#L21-L117)。
- [S6] [PSD 导入实现](https://github.com/sayaka-aiart/StandRig/blob/c3166aa138f07bc289027c7a9060fc64cc0f082a/packages/core/src/importers.ts#L50-L287)：文件校验 L50–62；图层资产/Part L188–218；有效图层数及返回模型 L259–287。
- [S7] [建模应用服务：版本校验、QA 与检查点提交](https://github.com/sayaka-aiart/StandRig/blob/c3166aa138f07bc289027c7a9060fc64cc0f082a/apps/service/src/application/modelingService.ts#L23-L159)。
- [S8] [README：保存、模型 JSON、`.srig` 与 bundle 输入输出](https://github.com/sayaka-aiart/StandRig/blob/c3166aa138f07bc289027c7a9060fc64cc0f082a/README.en.md#L151-L175)。
- [S9] [自有 bundle 格式、创建及解析代码](https://github.com/sayaka-aiart/StandRig/blob/c3166aa138f07bc289027c7a9060fc64cc0f082a/packages/core/src/bundle.ts#L11-L65)。
- [S10] [实际网格生成及绑定写入实现](https://github.com/sayaka-aiart/StandRig/blob/c3166aa138f07bc289027c7a9060fc64cc0f082a/packages/core/src/modelingOps.ts#L314-L388)。
- [S11] [Cubism Bridge 专门范围说明](https://github.com/sayaka-aiart/StandRig/blob/c3166aa138f07bc289027c7a9060fc64cc0f082a/docs/CUBISM-BRIDGE.md#L3-L41)。
- [S12] [根 package.json](https://github.com/sayaka-aiart/StandRig/blob/c3166aa138f07bc289027c7a9060fc64cc0f082a/package.json#L1-L34)、[核心依赖](https://github.com/sayaka-aiart/StandRig/blob/c3166aa138f07bc289027c7a9060fc64cc0f082a/packages/core/package.json#L1-L28)、[MCP 依赖](https://github.com/sayaka-aiart/StandRig/blob/c3166aa138f07bc289027c7a9060fc64cc0f082a/packages/mcp/package.json#L1-L12)。
- [S13] [透明度感知网格算法](https://github.com/sayaka-aiart/StandRig/blob/c3166aa138f07bc289027c7a9060fc64cc0f082a/packages/core/src/artMesh.ts#L180-L239)。
- [S14] [参数绑定采样与插值](https://github.com/sayaka-aiart/StandRig/blob/c3166aa138f07bc289027c7a9060fc64cc0f082a/packages/core/src/bindings.ts#L20-L80)。
- [S15] [确定性 Brush / Blend Shape 定义与限制](https://github.com/sayaka-aiart/StandRig/blob/c3166aa138f07bc289027c7a9060fc64cc0f082a/docs/DEFORM.md#L1-L30)。
- [S16] [root/middle/tip 蒙皮权重生成函数](https://github.com/sayaka-aiart/StandRig/blob/c3166aa138f07bc289027c7a9060fc64cc0f082a/packages/core/src/skinning.ts#L25-L53)。
- [S17] [源码发行方式、CI 及认证边界](https://github.com/sayaka-aiart/StandRig/blob/c3166aa138f07bc289027c7a9060fc64cc0f082a/docs/RELEASING.md#L3-L33)。
- [S18] [实际 CI 配置](https://github.com/sayaka-aiart/StandRig/blob/c3166aa138f07bc289027c7a9060fc64cc0f082a/.github/workflows/ci.yml#L1-L27)。
- [S19] [固定提交的完整文件树 API](https://api.github.com/repos/sayaka-aiart/StandRig/git/trees/c3166aa138f07bc289027c7a9060fc64cc0f082a?recursive=1)。仅用于目录及未发现项的有限核查，不把文件名当成实现证明。
- [S20] [对应提交的成功 Actions 运行](https://github.com/sayaka-aiart/StandRig/actions/runs/43019766297)、[运行 API](https://api.github.com/repos/sayaka-aiart/StandRig/actions/runs/43019766297)。
- [S21] [GitHub Releases API](https://api.github.com/repos/sayaka-aiart/StandRig/releases)、[tags API](https://api.github.com/repos/sayaka-aiart/StandRig/tags)：2026-11-12 查询均为空数组。
- [S22] [官方安全与部署边界](https://github.com/sayaka-aiart/StandRig/blob/c3166aa138f07bc289027c7a9060fc64cc0f082a/SECURITY.md#L1-L5)。
- [S23] [尚未实施的运行时兼容策略及 0.3.0 计划](https://github.com/sayaka-aiart/StandRig/blob/c3166aa138f07bc289027c7a9060fc64cc0f082a/docs/RUNTIME_COMPATIBILITY.md#L1-L13)。
- [S24] [LICENSE](https://github.com/sayaka-aiart/StandRig/blob/c3166aa138f07bc289027c7a9060fc64cc0f082a/LICENSE)、[NOTICE](https://github.com/sayaka-aiart/StandRig/blob/c3166aa138f07bc289027c7a9060fc64cc0f082a/NOTICE#L1-L11)、[第三方许可声明](https://github.com/sayaka-aiart/StandRig/blob/c3166aa138f07bc289027c7a9060fc64cc0f082a/THIRD_PARTY_NOTICES.md#L1-L7)、[README 的画稿授权范围](https://github.com/sayaka-aiart/StandRig/blob/c3166aa138f07bc289027c7a9060fc64cc0f082a/README.en.md#L261-L263)。
