## 目标

实现 `live2d-agent`（自 `v0.0.1` 起全面围绕双交互式 Web 编辑器运转，不再依赖 `psd2live` JVM 子模块）：
1. 面向画师的意图驱动 2D 角色建模工作台（`live2d-editor` 与 `spine-editor`），支持浏览器实时可视化编辑、AI 共编与拆图补图。
2. 技术栈为 Bun + TypeScript + React + Tailwind v4，提供标准 OpenAI 兼容模型接入与 `/mcp` 外部 Agent 网关，纯 TS 编解码导出 Cubism 5.3（`.cmo3`/`.can3`/`.moc3`）、Spine 4.2 运行包及动作视频。

## 架构约束

1. `justfile` 作为控制平面，`just dev` 启动统一双编辑器服务并暴露局域网地址供画师访问。
2. 使用 YAML 作为启动配置文件（见 `config.example.yaml`）；部署主机/代理/路径与启动配置分离（见 `deploy/*/*.example.*`，真实部署文件被 `.gitignore` 排除）。
3. 会话与工程持久化隔离存储在独立 `data/` 目录，输入 PSD/PNG/CMO3 与导出成品互不污染。
4. 页面顶栏与 `/api/health` 均展示当前 `package.json` 版本号（如 `v0.0.1`），后续迭代随版本发布。
5. 单个代码文件禁止超过 1000 行，超过时按职责拆分抽象。
6. 主分支直接提交即可；并行开发使用 git worktree。
7. 修改 `web/` 前端后须执行 `bun run build:web` 再做页面验收；`SpinePlayer` 搭配 2D 覆盖层时须保持 `viewport: { transitionTime: 0 }`、`showLoading: false` 与预加载 `/css/player.css`。

## 核心模块

- **Live2D 编辑器内核**：`packages/live2d-editor` + `src/live2d-editor/` + `web/features/live2d-editor/`（纯 TS 编解码与 WebGL 实时渲染，零 JVM 依赖）。
- **Spine 骨骼编辑器内核**：`packages/bone2d`（MIT） + `src/spine-editor/` + `web/features/spine-editor/`（直出 Spine 4.2 运行包）。
- **可选 Spine 外部 MCP**：`vendor/spine-mcp` Git 子模块（仅用于可选能力探测与外部桌面 Spine 协作，`spine-editor` 本体不依赖它）。
- **拆图与异步加速**：`src/decompose/` + `services/decompose-mcp/`（统一异步拆图 MCP）。
