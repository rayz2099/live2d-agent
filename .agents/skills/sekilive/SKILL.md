---
name: sekilive
description: SekiLive 总控入口与桌面端自启路由。处理任何 Live2D / Spine / 拆层 / 绑骨 / 动作视频任务前先调用本 Skill，自动探测与拉起桌面端、接入 `/mcp` 网关、创建工程并路由到专用子 Skill。
---

# SekiLive 总控与自启入口

面向外部 Agent（`agy` / Antigravity 等）的统一入口。无需在 SekiLive 内配置内置 LLM `provider`，可直接通过本地 `/mcp` 网关驱动全部编辑器能力。

## 1. 推理档位软提示（不硬封死）

发起商业级拆图或建模前，先检查当前会话模型与推理强度：

- 推荐：**旗舰推理模型 + `Medium` 及以上思考强度**（例如 `GPT-6.3+` 或同级模型）。
- 若当前运行在**轻量/旧代模型**（如 `mini` / `nano` / `flash` / `lite` / `haiku` / 较早代际）或**低推理强度**（`off` / `minimal` / `low`），先向用户做一次简洁的**二次确认提醒**（说明低档位易出现拆层不全、遮挡漏补或网格畸变）；用户确认继续后正常执行，**不要硬性阻断**。

## 2. 探测并自动拉起 SekiLive

先探测健康检查接口：

```bash
curl -sf http://127.0.0.1:10800/api/health
```

若不可达，按当前平台**自动拉起桌面端 GUI 窗口**（编辑态工具依赖活跃的浏览器/桌面端写租约）：

- **macOS**：`open -a SekiLive`
- **Windows (PowerShell)**：`& "$env:LOCALAPPDATA\Programs\SekiLive\SekiLive.exe"`
- **仓库开发态回退**：提示或在仓库目录执行 `just desktop-dev`（纯 Web 服务模式可用 `just dev`）

启动后每 1 秒轮询 `http://127.0.0.1:10800/api/health`（上限约 30 秒），直到返回 HTTP 200（响应含当前版本号与服务状态）。

## 3. 接入 `/mcp` 网关

- **端点**：`http://127.0.0.1:10800/mcp`（Streamable HTTP）。
- 本地桌面版默认免登录、`mcp` 与 `/api/health` 免令牌；自托管服务端若配置了 `mcp.token`，请求头附加 `Authorization: Bearer <token>`。
- 常用网关工具（精简核心集）：
  - `library_list` / `project_list` / `project_clone`
  - `project_create`（建项）
  - `project_context`（激活工程运行时，按需传 `include: ["layers", "parameters", "ops", "prompt"]`）
  - `tool_schema`（建议用 `tools: [...]` 批量查询子工具 schema，默认 `compact: true` 省上下文）
  - `project_call`（执行任意 `decompose_*` / `psd_*` / `l2d_*` / `editor_*` 子工具；耗时操作传 `async: true` 后用 `job_wait` 轮询；纯数据调用可传 `include_images: false` 省视觉 Token）
  - `job_wait` / `job_cancel`
  - `skill_list` / `skill_read`（读取工作台内置专业工艺手册，如 `live2d-commercial-craft`、`live2d-rig-playbook`）

## 4. 创建工程（`project_create`）

支持四种互斥输入源（支持 `.png` / `.jpg` / `.webp` / `.psd` / `.cmo3`，单文件上限 500 MB）：

- `file_path`：本地文件绝对路径（同机直连首选）。
- `file_base64`：Base64 或 data URI 内容（**必须**同时传含扩展名的 `file_name`）。
- `file_url`：HTTP / HTTPS 下载地址（支持局域网/内网）。
- `asset_id`：来自 `library_list` 的素材库或内置示例 ID（支持 `mode: "copy"` 复制 `.cmo3`）。

按目标引擎设置 `engine`：`live2d-editor`（默认）或 `spine-editor`；无输入文件时可传 `empty: true`。

## 5. 任务路由

完成启动与建项后，按任务类型切换到对应 Skill 执行：

| 任务目标 | 路由 Skill |
| --- | --- |
| 原画拆层、30–40 层商业 PSD、遮挡补底、外部 PNG 写入与审计发布 | `sekilive-decompose` |
| Live2D 网格、正交变形器、物理摆动、9 宫格质检、Cubism 5.3 与视频导出 | `sekilive-live2d` |
| Spine 4.2 骨骼绑定、接地 Auto-Rig、权重 IK、8 相位审计与运行包导出 | `sekilive-spine` |

## 阶段边界

- 用户只要求拆图/分层时，完成 `sekilive-decompose` 并汇报后立即停手，未经授权不得抢跑建模工具。
- 工程已有合格多层 PSD 且用户只要求建模/动画时，直接进入 `sekilive-live2d` 或 `sekilive-spine`，不得擅自重拆或覆盖像素。
