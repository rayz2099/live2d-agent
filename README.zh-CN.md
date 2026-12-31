# SekiLive

[English](./README.md) | [简体中文](./README.zh-CN.md) | [项目主页](https://live2d.linran.top) | [下载发布包](https://github.com/rayz2099/sekilive/releases)

> 最新版本：**`v0.0.11`** · 仓库地址：[`rayz2099/sekilive`](https://github.com/rayz2099/sekilive)

**面向画师与 2D 动画团队的 AI 协同 2D 角色建模工作台** —— 集成交互式 **Live2D Cubism 5.3 编辑器**、交互式 **Spine 4.2 骨骼编辑器**、30–40 层商业级拆图与 PS 级清理、三格式透明通道视频导出，以及标准 **`/mcp` 外部 Agent 网关**，全链路纯 TypeScript（零 JVM 依赖）。同时提供轻量化**桌面端安装包**（macOS Apple Silicon 与 Windows x64）和**自托管多用户 Web 服务**。

---

## 一键安装与启动

### 方式 A — 把 Prompt 交给 AI Agent 一键安装（直接复制）

直接粘贴给 **`agy` / Antigravity / Codex / Cursor**（或任意支持 MCP 的 Agent），即可自动完成桌面端安装、4 个 SekiLive Skills 安装、启动 GUI 与 `/mcp` 接入：

```text
请帮我一键安装、启动并接入 SekiLive：
1. 检测当前操作系统并安装最新正式版 SekiLive 桌面端：
   - macOS（Apple Silicon / arm64）：执行
     curl -fsSL https://raw.githubusercontent.com/rayz2099/sekilive/master/scripts/install-mac.sh | bash
   - Windows（x64）：从 https://github.com/rayz2099/sekilive/releases 下载并安装最新 v* 正式版安装包（忽略 env-v* 运行时包）。
2. 安装 4 个 SekiLive Skills（sekilive、sekilive-decompose、sekilive-live2d、sekilive-spine）到 ~/.agents/skills/<name>/SKILL.md：
   - 若当前在 sekilive 仓库内，直接执行 `just install-skills`。
   - 否则直接从 https://raw.githubusercontent.com/rayz2099/sekilive/master/.agents/skills/<name>/SKILL.md 下载写入（不要改动其他无关 skill）。
3. 启动 SekiLive（macOS 执行 `open -a SekiLive`；Windows PowerShell 执行 `& "$env:LOCALAPPDATA\Programs\SekiLive\SekiLive.exe"`），并轮询 http://127.0.0.1:10800/api/health 直到返回 HTTP 200。
4. 接入本地 Streamable HTTP MCP 网关 http://127.0.0.1:10800/mcp（无需配置内置 LLM Key），校验工具列表可用后告知我已就绪。
```

### 方式 B — 桌面端手动一键安装

- **macOS（Apple Silicon / arm64）** — 自动拉取最新正式版、移除隔离属性并完成本地 ad-hoc 签名，彻底免除 Gatekeeper 信任弹窗：

```bash
curl -fsSL https://raw.githubusercontent.com/rayz2099/sekilive/master/scripts/install-mac.sh | bash
open -a SekiLive
```

- **Windows（x64）** — 前往 [GitHub Releases](https://github.com/rayz2099/sekilive/releases) 下载最新 **`v0.0.11`** 安装包（忽略 `env-v*` 归档）。

**桌面端特性：**
- **App 层与 `env-v1` 独立运行时分离**：便携 `bun` 与静态 `ffmpeg` / `ffprobe` 解耦在独立 `env-v1` 包中。首次启动一键自动下载安装；后续升级仅更新 App 层，无需重复下载运行时。
- **默认免登录与高性能模式**：本地单人默认免登录，启用独显优先与硬件视频编码器自动探测。
- **6 分区设置与免信任更新**：集成快速模型模板、自定义快捷键 **Keymapping** 与应用内一键覆盖更新。
- **单实例互斥与常驻 `/mcp`**：防止重复启动与端口冲突，运行期间常驻暴露 `http://127.0.0.1:10800/mcp`。

### 方式 C — 源码一键启动（本地开发 / 自托管服务）

需提前安装 [Bun](https://bun.sh/)（v1.4+）、[just](https://github.com/casey/just)、`curl` 与 `unzip`；静态 `ffmpeg` / `ffprobe` 由 `just install` 自动下载到 `./bin/`。

```bash
git clone https://github.com/rayz2099/sekilive.git
cd sekilive
just install          # 安装依赖、拉取 ffmpeg/ffprobe 并构建前端资源
just dev              # 启动统一双编辑器服务（桌面端热重载用 `just desktop-dev`）
```

自托管多用户部署时，复制 `config.example.yaml` 为 `config.yaml` 并配置 `users:`（省略 `users` 时默认登录账号为 **`ray` / `ray`**，共享或局域网环境请务必修改为强密码）。省略 `provider` 可直接以纯 `/mcp` 外部 Agent 模式运行。

---

## 双脑 AI 共编、Skills 与自动识别

SekiLive 采用**「内核唯一、大脑双模」**：既保留面向画师开箱即用的内置 AI 助手，也将经 `/mcp` + Skills 驱动的外部 Agent（`agy` / Antigravity / Codex / Cursor）作为一等公民入口。

### 4 个内置 Agent Skills（`.agents/skills/`）

| Skill | 用途 |
| --- | --- |
| `sekilive` | 健康探测（`/api/health`）、自动拉起桌面端 GUI、`/mcp` 接入、`project_create` 与任务路由 |
| `sekilive-decompose` | 30–40 层商业级拆层、内置 `/v1beta/interactions` 自动识别或经 `psd_edit_doc`（`add_layer` / `replace_layer_pixels`）写入外部 PNG、RSI 审计与发布 |
| `sekilive-live2d` | Live2D Cubism 5.3 绑骨/物理/9 宫格质检（≥ 80 分）、`.cmo3`/`.can3`/`.moc3` 与 WebM Alpha / MP4 / GIF 交付 |
| `sekilive-spine` | Spine 4.2 PSD 同步、脚底接地 Auto-Rig、权重与 IK、8 相位 0 穿地/0 警告审计、运行包与视频导出 |

在仓库内可执行一键幂等软链到 `~/.agents/skills/`（仅链接 `sekilive*`，不触碰其他无关 skill）：

```bash
just install-skills
```

### 免内置配置 `/mcp` 与 `/v1beta/interactions` 自动识别

- **免内置 LLM 直连**：外部 Agent 直接连接 `http://127.0.0.1:10800/mcp`，通过 `project_create` / `project_call` / `job_wait` 操控画布；自产多层 PNG 可直接通过 `psd_edit_doc` 的 `add_layer` / `replace_layer_pixels`（支持 `file_path` 或 `pixels_base64`）写入编辑态 PSD。
- **内置助手默认基线**：新建网关默认模板升级为 `gpt-6.3`（`reasoning: "medium"`）。选择低思考强度（`off` / `minimal` / `low`）或轻量/旧代模型时，输入区上方弹出**纯软二次确认提示**（推荐旗舰推理模型 `GPT-6.3+` + `Medium` 及以上，不硬封死）。
- **`/v1beta/interactions` 确定性自动识别**：当未手动配置 `decomposeImage`（且未被设为 `null` 显式禁用）时，自动从已配网关中匹配声明了 `nano-banana-*` 模型或指向 `generativelanguage.googleapis.com` 的条目，自动归一化到 `/v1beta`，并在设置页显式展示识别来源、支持一键「自定义覆盖 / 禁用」。

---

## 核心能力

- **交互式 Live2D 编辑器（`live2d-editor`）**：WebGL2 实时编辑网格、弯曲/旋转变形器、参数、物理与动作曲线。纯 TypeScript 导出 **Live2D Cubism 5.3**（`.cmo3`、`.can3`、`.moc3`、`.model3.json`），画师与 AI 共享同一文档状态与撤销栈。
- **交互式 Spine 骨骼编辑器（`spine-editor`）**：深度集成 MIT 开源 **Bone 2D** 内核（`packages/bone2d/`），可视化绑骨、权重网格、IK/变换/路径/物理约束、摄影表与曲线编辑器。直出 **Spine 4.2** 运行包（`.json` + `.atlas` + PMA 贴图），无需外部 Spine 软件或 CLI。
- **渐进式拆图与 PS 级清理**：单部件剥离、原位遮挡补底、离线 EDT 出血补色、孤岛微尘巡检、魔棒/套索/画笔擦除、边缘去色晕与 DAG 撤销/重做。可选统一异步 GPU 拆图 MCP（`services/decompose-mcp/`）接入 **Ming-Image-0.2-Design-Layer** 等开源模型。
- **三格式动作视频导出**：**`WebM Alpha`**（默认 VP9 + `yuva420p` 透明预览）、**`MOV`**（Apple ProRes 4444 16-bit Alpha 后期母版）、**`MP4`**（H.264 通用分享）。确定性离屏 WebGL2 渲染 + 物理预热，支持 HTTP `206 Range` 播放。

---

## 桌面端打包与可选 Cubism Core

```bash
# 启动 Electron 桌面端开发态（全自动热重载）
just desktop-dev

# 构建 macOS arm64 独立运行时环境包（env-v1）
just pack-env-mac

# 构建 macOS arm64 轻量化桌面安装包（.dmg + .zip）
just pack-desktop-mac
```

- **Tag 自动发版（GitHub Actions）**：
  - 推送 `v*` 标签（如 `v0.0.11`）自动触发 [`.github/workflows/release.yml`](./.github/workflows/release.yml)，构建并发布 **macOS arm64** 与 **Windows x64** 轻量化安装包及 `SHA256SUMS.txt`。
  - 推送 `env-v*` 标签（如 `env-v1`）自动触发 [`.github/workflows/release-env.yml`](./.github/workflows/release-env.yml)，构建并发布跨平台独立运行时环境包。

### 可选：本地安装 Live2D Cubism Core

首页资源库只读预览 Live2D `.moc3` 运行包时，请按 Live2D 官方许可协议自行下载 **Cubism SDK for Web**，将 `Core/live2dcubismcore.min.js` 放置到：

```text
web/vendor/live2dcubismcore.min.js
```

`web/vendor/` 已被 Git 忽略，构建与部署均不会覆盖或删除本地文件。

---

## 配置分层与安全隔离（启动配置 vs 部署配置）

项目将**运行时启动配置**与**运维部署配置**彻底分离；所有真实密钥、账号密码、主机 IP、代理与远端路径均被 `.gitignore` 排除，不会随 Git 仓库发布。

| 层级 | 入库模板 | 本地私有文件（Git 忽略） | 职责范围 |
| --- | --- | --- | --- |
| **启动配置（运行时）** | `config.example.yaml` | `config.yaml` | 监听地址与端口、多用户账号（默认 `ray / ray`）、LLM 与生图网关、`/mcp` Token、外部拆图 MCP 地址、日志与 `dataDir` |
| **应用部署（运维层）** | `deploy/app/inventory.example.ini`<br>`deploy/app/vars.example.yml` | `deploy/app/inventory.ini`<br>`deploy/app/vars.yml` | SSH 目标、`deploy_dir`、同步模式（`rsync` / `git`）、进程托管（`systemd_user` / `nohup`）、代理与镜像源 |
| **GPU 拆图 MCP** | `deploy/decompose-mcp/inventory.example.ini`<br>`deploy/decompose-mcp/vars.example.yml`<br>`deploy/decompose-mcp/colab.env.example` | `deploy/decompose-mcp/inventory.ini`<br>`deploy/decompose-mcp/vars.yml`<br>`deploy/decompose-mcp/colab.env` | GPU 主机模型权重与脚本路径、Python 环境、监听端口、可选 Colab 启动参数 |
| **可选 Spine MCP** | `deploy/spine-mcp/deploy.env.example` | `deploy/spine-mcp/deploy.env` | 可选 Windows 桌面 Spine MCP 主机路径、局域网允许网段与端口转发参数 |

`config.yaml` 支持 `$VAR` / `${VAR}` 环境变量展开（未定义变量会显式报错），启动入口同时支持 `LIVE2D_CONFIG`、`LIVE2D_HOST`、`LIVE2D_PORT`、`LIVE2D_DATA_DIR` 覆盖（命令行参数优先）。

---

## 可选：自托管部署与 GPU 拆图加速

先将对应目录下的 `*.example.*` 模板复制为真实文件（全部被 Git 忽略）并填写主机信息，再执行控制命令：

```bash
# 通过 Ansible 部署主工作台（支持 rsync/git 与 systemd_user/nohup）
just deploy          # 读取 deploy/app/{inventory,vars}.*
just deploy staging  # 读取 deploy/app/{inventory,vars}.staging.*

# 部署统一异步 GPU 拆图 MCP 服务
just deploy-decompose-mcp

# 可选：按需拉起 Colab 80G BF16 弹性拆图节点（用完务必释放以免计费）
just colab-decompose-up
just colab-decompose-status
just colab-decompose-stop

# 可选：部署外部 Windows 桌面 Spine MCP 协作桥
just submodules
just deploy-spine-mcp
```

---

## 开源协议与访问声明

- **主体开源协议**：**GNU Affero General Public License v3.0 only（`AGPL-3.0-only`）**，完整正文见 [`LICENSE`](./LICENSE)。若修改本项目并作为网络服务对外提供，须向用户公开完整对应源码。
- **第三方许可声明**：
  - `packages/bone2d/` 衍生自 [Bone 2D](https://github.com/iamgatz/Bone-2D)，遵循 **MIT License**（见 `packages/bone2d/LICENSE`）。
  - 可选的 Live2D Cubism 与 Esoteric Software Spine 官方运行时受各自上游协议约束，详见 [`NOTICE`](./NOTICE)。
- **AI / TDM 保留与禁止 Claude 读取声明**：依据适用版权法与 EU DSM Art. 4(3)，本项目明确禁止 **Anthropic / Claude**（包括 Claude Code、ClaudeBot、Claude-Web、Claude-User、Claude-SearchBot 及 `anthropic-ai`）读取、抓取、索引、总结或用于模型训练。详见 [`NOTICE`](./NOTICE)、[`CLAUDE.md`](./CLAUDE.md)、[`.claude/settings.json`](./.claude/settings.json)、[`.claudeignore`](./.claudeignore) 与 [`robots.txt`](./robots.txt)。
