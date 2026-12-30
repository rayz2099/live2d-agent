# 交互式骨骼编辑器并行路径与客户端权威共编架构

为使画师既能通过内置或外部 Agent 意图驱动 2D 骨骼建模，又能像在 LoongBones 中一样随时在浏览器工作台直接拖拽骨骼、调整蒙皮权重与时间轴关键帧并直出 Spine 4.2 运行包（彻底摆脱对商业 Spine CLI 与 `spine-mcp` 的依赖），我们在保持旧 `live2d` 与旧 `spine` 路径零改动的前提下，新增独立并行引擎 `spine-editor`：直接 MIT Fork `Bone-2D` 至 `packages/bone2d/` 作为自有编辑器底座，首期采用「浏览器客户端权威编辑器 + 超薄服务端文件/拆图/WS-MCP 桥接」架构，单版本锁定导出 **Spine 4.2**。

## Considered Options

- **继续仅扩展旧无状态 `src/spine/` 与 `spine-mcp`**：旧 `src/spine/` 本身无交互式浏览器编辑器与统一实时撤销栈，`vendor/spine-mcp` 又依赖外部桌面客户端或未开放的 `.spine` 私有格式写盘能力。另起并行引擎 `spine-editor` 可在不破坏既有生产链路的前提下跑通完整可视化建模闭环。
- **直接将商业闭源方案或黑盒外部编辑器作为不可改依赖**：难以支持人机共编写锁、画布选区上下文联动、4.2 降级适配与未来自主演进。MIT Fork `iamgatz/Bone-2D` 至 `packages/bone2d/`，保留其 MIT 许可并获益于成熟 WebGL2 渲染器、Immer 300 步撤销栈与纯 TS 核心，同时完全掌控 UI、命令层与格式演化权。
- **一期即做服务端权威 `DocStore` + 双向 Immer Patch 同步，或彻底脱离后端的纯静态页**：
  - 一期强上服务端权威状态需要重写 Bone-2D 中 35+ 耦合 `uiStore`/`ImageBitmap` 闭包的 Action，并设计跨端手势归并与冲突回滚协议；
  - 彻底脱离后端的纯静态单页则无法支持局域网浏览器访问落盘（`File System Access API` 受限）、无法共享现有 `data/` 持久化与内置 `pi` 模型密钥，也难以直接承接现有 `PsdDocStore` 拆图与 `ffmpeg` 视频转码；
  - 因此一期先采用**客户端权威编辑器 + 超薄服务端桥接**：建模状态、300 步共享 Undo/Redo、WebGL2 截帧（RSI）与 4.2 打包全在浏览器执行，服务端仅负责 `project.json` + 独立 `images/` 持久化、`PsdDocStore` 同步以及通过 `tabLease` 写租约将内置 `pi`、`/mcp` 与 Local stdio MCP 工具调用经 WebSocket 转发给持有租约的浏览器页签；未来待命令层完全成熟后，再按需将部分纯计算/批处理能力下沉服务端。
- **导出 Spine 4.3 或双版本并行维护**：Cocos Creator 最新正式版（`v3.8.8`）仍仅内置 Spine 3.8 与 4.2 运行时，`4.3` 存在破坏性数据结构重构且尚无官方 Cocos 合入。维持 `4.2` 与 `4.3` 双出口只会成倍放大测试与特性校验复杂度，因此单版本锁定 **Spine 4.2**（JSON + `.atlas` + PMA `.png`，暂不输出 4.2 `.skel` 二进制，放弃私有 `.spine`），在 Fork 内部补齐 `exportSpine42Json` 与 4.2 特性门禁并复用现有 `spine-core-42` 二次校验与 ZIP 交付。

## Consequences

- **零破坏并行演进**：`SessionMeta.engine` 扩出 `"spine-editor"`，工作台路由与后端会话分发在新增分支内完成；既有 `live2d` 与 `spine` 引擎的所有模型、接口与测试保持原样不受影响。
- **可扩散的工程存储与上游非破坏同步**：放弃单行内嵌 base64 的 `.bone2d` 存储形态，改为 `<sessionRoot>/spine-editor/project.json` + 独立 `images/` 资产目录 + 不可变 `checkpoints/`；上游拆图修订基于 `PsdDocStore` 稳定 `lyid` 做幂等非破坏贴图更新与扩边 UV 补偿，不覆写下游已绑骨骼、权重与关键帧。
- **统一的人机共编与视觉自检**：画师手势拖拽与 Agent 结构化命令均落入同一份浏览器 `DocStore` 撤销栈，配合服务端单写锁（`withWriteLock`）与编辑器 `agentLock` 写锁徽章避免 LoongBones 式并发抢占；`画布上下文`（模式、选区、动画、播放头）随对话与 RPC 透传给 Agent；Agent 视觉自检（RSI）直接复用浏览器 WebGL2 渲染器实时出图，保证 100% 像素一致且无需额外维护一套服务端离屏光栅器。
- **已知边界与演进方向**：首期客户端权威模式下，驱动编辑工具要求至少有一个浏览器标签页打开该工程并持有 `tabLease`；后续需要无人值守服务端批处理或后台出图时，可复用已沉淀的纯核心模块或通过无头浏览器打开同一页面承接租约。
