# live2d-agent 架构演进与规划

## 当前架构（v0.0.1，2026-12-24）

自 `v0.0.1` 起，项目完成向 **纯 TypeScript 双交互式编辑器** 的彻底收敛：

1. **淘汰旧工作流与 JVM 依赖**：移除 `vendor/psd2live` Git 子模块、Java/Gradle 构建链，以及旧版非编辑器 Live2D/Spine 流水线（`src/{psd2live,preview,rig,psd-edit}`、旧 `src/spine/*` 与旧工作台组件）。
2. **双编辑器成为唯一主干**：
   - `live2d-editor`：人机共编 `project.json`，纯 TS 编译导出 Cubism 5.3 `.cmo3`/`.can3`/`.moc3` 与 MP4/WebM/MOV（ProRes 4444 透明通道）。
   - `spine-editor`：人机共编骨骼工程，直出 Spine 4.2 运行包；`vendor/spine-mcp` 仅作为可选外部能力探测保留。
3. **统一版本与部署**：
   - 单一版本真源为 `package.json`（当前 `0.0.1`），通过 `src/version.ts` 与前端构建宏同步透出至 `/api/health`、MCP `serverInfo`、Dashboard 与双编辑器顶栏。
   - 应用部署配置（`deploy/app/`）与运行时配置（`config.yaml`）分离，异步拆图 MCP（`deploy/decompose-mcp/`）通过统一参数化模板部署。

相关 ADR：
- [ADR-0001: pi SDK 作为 Agent 框架](adr/0001-pi-sdk-as-agent-framework.md)
- [ADR-0005: 可组合 PSD 编辑与渐进式拆图](adr/0005-composable-psd-editing-and-progressive-decomposition.md)
- [ADR-0007: 外部 Agent Streamable HTTP MCP 网关](adr/0007-external-agent-mcp-gateway.md)
- [ADR-0010: 交互式骨骼编辑器与 Spine 4.2 人机共编](adr/0010-interactive-bone-editor-and-spine42-coediting.md)
- [ADR-0011: 交互式 Live2D 编辑器与 Cubism 5.3 人机共编](adr/0011-interactive-live2d-editor-and-cubism53-coediting.md)
