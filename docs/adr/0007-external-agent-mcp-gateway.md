# 外部 Agent 通过统一 Streamable HTTP MCP 网关直接驱动建模工程

在「无需内置模型密钥，由外部强 Agent（如 `agy` / Codex / Claude）直接操作 `live2d-agent` 工程并由画师在浏览器工作台实时观看效果」的场景下，在现有 Bun HTTP 服务上挂载统一 Streamable HTTP MCP 端点（`/mcp`），并通过零改写工具采集器将双引擎运行时与 `pi` SDK 解耦。

## Considered Options

- **继续复用内置 `pi` 对话（ADR-0006 跨机带教模式）**：所有建模动作仍需经由工作台内置模型转译，存在双重模型成本、上下文衰减与无密钥无法启动的限制。
- **将 50+ 工作区工具与 `psd2live` 全部操作直接平铺到 MCP `tools/list`**：单次握手即向外部 Agent 注入海量 Schema，显著挤占推理上下文窗口，且跨工程切换困难。
- **精简统一 MCP 网关 + 零改写工具采集 + 异步任务保底（采用）**：
  - 仅在 `/mcp` 暴露 11 个高内聚网关工具（`library_list`、`project_create`、`project_list`、`project_clone`、`project_context`、`tool_schema`、`project_call`、`job_wait`、`job_cancel`、`skill_list`、`skill_read`）：支持直接从素材库/示例建项；`project_context` 默认返回轻量首包（元信息、计数、顶层分组统计与精简核心铁律），完整图层/坐标/参数/操作清单/全量提示词通过 `include` 按需拉取；`tool_schema` 支持 `tools` 批量查询；`project_call` 支持 `include_images: false` 按需省略内联图片；全部 JSON 采用紧凑序列化控制多轮上下文 Token 消耗。
  - 通过轻量 `ToolCollector` 直接采集现有 9 个扩展文件注册的全部工作区工具，并将 Live2D 工程的 `psd2live` 操作经 `Psd2liveClient` 透传，完整保留 Base64 PNG 作为 MCP `ImageContent` 支撑视觉自检（RSI）。
  - 允许 `config.yaml` 省略 `provider`，将运行时激活（`activateRuntime`）与内置 `pi` 对话（`activateHost`）解耦；在 `SessionService` 维护独立事件总线与项目级写锁，围绕外部调用向 `/ws/sessions/:id` 实时广播 `external_busy` 与 `project_updated`。
  - 默认允许较长同步等待（`defaultSyncTimeoutMs` 默认 `120000` ms，单次最高 `600000` ms），超时不丢弃结果而是平滑转为可续等的 `job_id`。
  - 局域网安全边界：配置 `mcp.token` 时强制 `Authorization: Bearer <token>`；未配置时不启用鉴权。

## Consequences

- `live2d-agent` 支持零内置模型密钥启动，既服务画师浏览器预览与人工交互，又作为外部强 Agent 的无头/可视化 2D 建模执行底座。
- 现有 Live2D 与 Spine 扩展无需重写即可与内置 `pi` 保持 100% 工具同源，杜绝双份维护漂移。
- 外部 Agent 调用 `project_clone(mode="source_only")` 时仅复制原始输入素材与附件，不会污染既有源工程或继承旧建模修改。
- 搭配 `scripts/mcp-cli.ts`（`just mcp`），无原生远程 MCP 配置的终端 Agent 也可通过标准 Streamable HTTP 协议驱动远端节点，并将返回的 `ImageContent` 自动落盘用于视觉核验。
