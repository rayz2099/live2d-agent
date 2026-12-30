# 交互式 Live2D 编辑器并行路径与 Cubism 5.3 客户端权威共编架构

为使画师能够像在 Live2D Cubism Editor 中一样直接在浏览器画布上拖拽 Warp 网格、Rotation 枢轴、ArtMesh 顶点、编辑参数关键形/物理/动作曲线，并与内置 `pi` Agent 或外部 `/mcp` Agent 共享同一份工程与撤销栈，同时继续无损产出标准 **Cubism 5.3**（`.cmo3` / `.can3` / `.moc3` / `.model3.json`），我们在保持既有 `live2d`（纯 `psd2live` 会话模式）与 `spine` 引擎零改动的前提下，新增独立并行引擎 `live2d-editor`。

## Considered Options

- **继续仅依赖无头 `psd2live` MCP 会话 (`engine: "live2d"`)**：现有 `live2d` 引擎擅长意图驱动批处理建模，但缺乏低延迟的浏览器实时网格/晶格拖拽、关键形反射/四角合成、Ghost 残影叠加以及画师手动修形与 Agent 共用 300 步 Undo 栈的交互体验。
- **在浏览器端用 TS 重写 `.cmo3` / `.moc3` 二进制序列化器**：`cmo3`（CAFF 容器）与 `moc3`（v5/v6 运行时二进制）内部结构极其复杂且与 `vendor/psd2live` 已有经过验证的 `umamo` 编译器重复造轮子，容易引入兼容性分叉。
- **一期采用「浏览器客户端权威编辑器 + 无头 `psd2live` 编译桥接」架构（采纳）**：
  - **前端底座 (`packages/live2d-editor/`)**：纯 TS/React/WebGL2 数据模型与实时渲染器（对齐 `RigIR` 字段与 `p2l.js` 全 18×5 混合模式及隔离组合成规则），提供 300 步 Immer Undo/Redo 栈、Ghost 残影、3×3 多姿态 RSI 截帧矩阵与完整参数/变形器/物理/动画工作台；
  - **超薄服务端桥接 (`src/live2d-editor/`)**：仅负责 `<sessionRoot>/live2d-editor/` 下的可读 `project.json` + 独立 `images/` + 不可变 `checkpoints/` 持久化、`PsdDocStore` 稳定 `lyid` 非破坏同步、`tabLease` 单写锁与 WS-RPC 转发（`l2d_rpc_req` / `l2d_rpc_res` / `l2d_rpc_abort` / `l2d_lease`）；
  - **无头编译与导入 (`psd2live-compiler.ts`)**：不常驻 JVM！仅在导入（`.cmo3`/`.psd`/`.psd2live` → `ir-import`）和导出（`RigIR JSON` → `ir-export --targets cmo3,moc3 --runtime Cubism53`）时复用 `vendor/psd2live/build/run/jvm.args` 启动短生命周期无头子进程，校验 `CAFF` 魔数、`MOC3` 魔数与版本字节（`5`/`6`）以及显式 `losses` 报告后打包交付 ZIP。

## Consequences

- **零破坏并行演进与内存收敛**：`SessionMeta.engine` 扩展 `"live2d-editor"`，既有 `live2d` 与 `spine` 的会话目录、接口及测试零变更；交互编辑期间无需为每个 `live2d-editor` 工程常驻数 GB 的 `psd2live` JVM，仅编译导入/导出瞬间按需调用。
- **人机同源工具与严格共编纪律**：`src/agent/live2d-editor-extension.ts` 注册 15 个 `l2d_*` 工具（同时服务内置 `pi` Agent 与外部 `/mcp` 网关），强制遵循正交变形器层级、单变形器/网格参数绑定 `<= 2` 个、`ParameterGroups` 分组、先十字后四角合成（`synthesize_corners`）、对称镜像反射（`reflect_keyform`）以及每次结构变更后必做 3×3 多姿态 RSI 自检（`l2d_render_pose_grid`）。
- **无静默降级与显式损失报告**：缺少 `vendor/psd2live/build/run/jvm.args` 或 Java 运行时立即报错给出可执行命令；导出目标默认 **Cubism 5.3**，禁止隐式回退 `Cubism50` 或伪造 `.cmo3`/`.moc3`，所有 `losses` 原样返回工作台与 Agent。
- **已知边界**：首期客户端权威模式下，`l2d_*` RPC 工具要求至少有一个浏览器标签页打开该工程并持有 `tabLease`；离线建项/PSD 同步通过 `applyPsdManifestOffline` 安全更新 `assetMap` 与 `project.assets` 且不破坏已有网格与变形器。
