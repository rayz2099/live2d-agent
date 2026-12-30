# Spine MCP 去 Windows 化：Linux 容器与 Windows 虚拟机

- 记录日期：2026-11-23。
- 范围：工作台的 Spine 链路、`vendor/spine-mcp` 和官方 Spine Editor CLI；不覆盖 `psd2live` 等其他依赖。
- 性质：源码与一手资料调研，未安装、构建、部署或触发现有远端 MCP。主仓源码基线 `4c921e0`，MCP 子模块 `ef483c0`。

**结论：优先移除工作台对 Windows 的部署耦合。** MCP 的 JSON 工具能做成纯 Linux 镜像；需要 `.spine` 时再验证一个 Linux amd64 的授权 Editor 转换 worker。Windows VM 是兼容性备选，不解决 Editor 授权、4.2 版本匹配或工作台取回文件的问题。依据与验收条件见下文。

## 1. 仓库里实际依赖 Windows 的位置

| 链路 | 当前行为 | 源码依据 |
| --- | --- | --- |
| 工作台：绑骨、动作、预览、运行包、视频 | 在本应用内处理；修订用 `spine-core-42` 校验，运行包和 Editor `Import Data` ZIP 本地写出，视频由本地渲染与 FFmpeg 编码。这里的「本地」指应用进程所在机器，不是用户电脑，也不意味着本次验证了整套服务可在 Linux 运行。 | [ADR 0004](../adr/0004-spine-revision-snapshot-and-web-zip-delivery.md)、[修订校验](../../src/spine/project.ts#L160-L212)、[打包与写盘](../../src/spine/export.ts#L48-L107)、[视频导出](../../src/spine/renderer.ts#L681-L777) |
| 工作台：原生 `.spine` 编辑器工程 | 远端只用于 MCP 握手与 `tools/list` 探测；远端连得通也不启用原生工程导入或导出。`spine-binary` 仍返回 409。 | [能力探测](../../src/spine/capabilities.ts#L3-L45)、[导出路由](../../src/spine/routes.ts#L190-L225) |
| MCP：创建、编辑、校验骨架 JSON | 不需要 Spine Editor。Python 包依赖 MCP SDK，CI 包含 Ubuntu；CLI 包装相关测试以模拟或 dry run 为主，这不是已授权 Editor 在容器里可运行的证据。 | [包声明](../../vendor/spine-mcp/pyproject.toml#L5-L27)、[CI 矩阵](../../vendor/spine-mcp/.github/workflows/ci.yml#L11-L49)、[JSON 工具说明](../../vendor/spine-mcp/spine_mcp/server.py#L27-L45)、[CLI 测试](../../vendor/spine-mcp/tests/test_cli.py#L29-L112) |
| MCP：原生工程转换与信息查询 | `spine_import_data` 把数据变成 `.spine`；`spine_export` 把原生工程导成 JSON 或运行时 `.skel`；`spine_cli_info` 读取工程元数据。三者都调用外部 CLI。`binary` 运行时导出并不等于生成 `.spine`。 | [工具注册](../../vendor/spine-mcp/spine_mcp/server.py#L680-L750)、[CLI 子进程与文件检查](../../vendor/spine-mcp/spine_mcp/cli.py#L172-L257) |

当前 Windows 是**部署形态**：启动脚本固定 `SpinePortable.exe` 4.3.26，计划任务启动 Python，LAN 端口代理转到回环地址上的 Streamable HTTP。Linux 不应照搬 `.cmd`、计划任务或当前写死 Host 的 HTTP 入口；如果只需要 stdio，包已提供入口。若要保留远程 MCP，就新增配置化的 HTTP 入口，同时处理认证和访问范围。现有工具接收服务端路径，例如 `Path.resolve()` 只解析路径，不限制在某个任务目录；`stateless_http=True` 也不是文件隔离。[部署说明](../../deploy/spine-mcp/README.md)、[启动脚本](../../deploy/spine-mcp/start-spine-http.cmd#L1-L6)、[HTTP 入口](../../deploy/spine-mcp/serve.py#L7-L23)、[stdio 入口](../../vendor/spine-mcp/spine_mcp/server.py#L753-L755)、[路径解析](../../vendor/spine-mcp/spine_mcp/api.py#L36-L53)

迁移原生转换还有一处版本陷阱：虽然 `find_spine_cli` 支持 Linux 的 `Spine.sh`，但 `SPINE_VERSION` 只在可执行文件叫 `SpinePortable.exe` 时被转成 `-u` 参数。直接给 Linux 进程设置相同变量并不能锁住编辑器版本。另外，`spine_doctor` 的探测会匹配 `Spine Launcher` 横幅，不能把这个数字当成任务真实运行的编辑器版本。工作台仍以 4.2 交付，不能以当前 4.3.26 服务可用替代 4.2 实际产物验收。[查找可执行文件与版本探测](../../vendor/spine-mcp/spine_mcp/cli.py#L26-L116)、[目标版本](../adr/0004-spine-revision-snapshot-and-web-zip-delivery.md#consequences)

## 2. 官方 Linux CLI：能跑什么

- **目标平台选 Linux x86_64（amd64）。** Esoteric 的下载页为 Linux 列出 64 位 Intel/AMD，未列 Linux arm64；macOS Apple Silicon 是另一个发行版本，不能当作 Linux arm64 镜像的依据。ARM 宿主可用 Docker 的 amd64 模拟做验证，但这不是 Spine 的原生支持，Docker 也提示模拟可能显著慢于原生。[Spine 下载与平台说明](https://esotericsoftware.com/spine-download)、[Docker 多架构镜像与模拟](https://docs.docker.com/build/building/multi-platform/)
- **数据转换可以按无桌面、无 GPU 规划。** 官方 CLI 区分真正 headless 的操作（包括数据导入导出、纹理合图等）与需要窗口系统和 OpenGL 的动画图像/视频渲染。图集 PNG 不等于渲染动画帧。本项目的视频已由本地实现承担，不需要把 Editor 渲染一起搬进容器。仍须在目标镜像上验证 4.2 转换与运行库依赖；官方 CLI 文档不是特定镜像的兼容声明。[Spine CLI 手册](https://esotericsoftware.com/spine-command-line-interface)、[本地视频实现](../../src/spine/renderer.ts#L681-L777)
- **真正要钉住的是 Editor 的精确版本，不是 launcher 或 npm 包版本。** 较新 Editor 可以打开旧 `.spine`，反向不成立；官方也规定回读导出的 JSON/二进制时用原导出 Editor 的精确版本，运行时匹配主次版本。工作台自生成的 JSON 不是 Editor 实导数据，头部 `4.2.00` 也不是可直接采用的 Editor 版本号；要选定具体 4.2 补丁版，用 `-u` 和真实回环验证覆盖，不硬改版本标签。[Spine 版本规则](https://esotericsoftware.com/spine-versioning)、[CLI 版本选择](https://esotericsoftware.com/spine-command-line-interface)、[工作台版本校验与初始数据](../../src/spine/project.ts#L160-L165)、[工作台初始骨架](../../src/spine/project.ts#L343-L347)

## 3. Docker 镜像、激活和授权

**推荐把「可分发的镜像」与「已授权安装」分开。** Linux 镜像装 Python/MCP 和需要的系统依赖；需要 `.spine` 的单独 worker 在部署端使用从 Esoteric 获取的正式 Editor/launcher 与持久安装状态，不把 Editor、激活码或已激活目录烘进通用镜像。只跑 JSON 工具时不用挂载 Editor。试用版不能保存、合图或导出数据、图像和视频，不能验收原生交付。[MCP 包与许可](../../vendor/spine-mcp/pyproject.toml#L5-L27)、[Spine 下载与试用限制](https://esotericsoftware.com/spine-download)、[Editor EULA §12](https://esotericsoftware.com/spine-editor-license)

- **激活与状态。** 官方说明初装、激活、更新或切换 Editor 版本涉及联网；Linux 用户状态在 `~/.spine/`。Esoteric 员工说明 CLI 可用于安装激活，指定的版本首次运行时下载；VM 即使已下载也可能每次启动 Editor 都要联网。给单实例保留专用服务用户和持久状态卷，不假设保留目录就一定不会再次激活，也不把可重建当作可无限复制。[官方支持 FAQ](https://esotericsoftware.com/support)、[官方用户状态目录](https://esotericsoftware.com/spine-troubleshooting#User-files)、[Esoteric 官方员工答复：CLI 激活与 VM](https://esotericsoftware.com/forum/d/23872)、[Docker 卷的生命周期](https://docs.docker.com/engine/storage/volumes/#a-volumes-lifecycle)
- **授权。** EULA §1.1 下 Essential/Pro 是指定个人使用，最多两台安装、同一时间只用一份；§1.2 下 Enterprise 的使用机器数受席位约束，不能无控制地共享同一安装。§12 限制复制、分发、未经书面授权向第三方开放 Editor 或其功能，也禁止绕过保护。私有镜像仓库不等于额外授权；若要做多人共享服务、向外部提供转换能力、分发含 Editor 的镜像或扩副本，先请 Esoteric 书面确认对应授权。[Spine Editor EULA §1、§12](https://esotericsoftware.com/spine-editor-license)
- **官方对 CI 容器有明确先例，但不是泛用许可。** Esoteric 员工在 Enterprise CI 讨论中要求为构建购买专用 seat，并说明这种 seat 可随构建在新容器中反复激活。不将该答复推广为普通 Pro、任意并发、镜像再分发或面向第三方的在线服务许可。持久化激活后的目录也只是部署建议，不是对重新激活行为的保证。[Esoteric 官方员工答复：构建专用席位](https://esotericsoftware.com/forum/d/26768-cicd-pipeline-for-building-art-assets/3)、[专用席位的重复激活](https://esotericsoftware.com/forum/d/26768-cicd-pipeline-for-building-art-assets/5)
- **构建阶段不激活。** Docker 文档明确不应用构建 `ARG` 或 `ENV` 传递秘密。即使用构建 secret 挂载，安装器生成的激活文件也不应写进镜像层；激活在部署端做。[Docker 构建秘密](https://docs.docker.com/build/building/secrets/)

## 4. 部署选型

如果需求只是 **Web 建模、预览、Cocos ZIP、视频或给画师手动 Import Data**，应用现有 Spine 链路不必部署 Editor 或 Windows。外部客户端若确实要 MCP 编辑工具，可以只把 Python 工具放在 Linux。只有需要自动交付 `.spine` 时，才引入一个单独的 Linux amd64 转换 worker，把授权、文件和故障隔离在这个边界；工作台可直接调用转换服务，不必经由 MCP，也不要把 worker 变成应用启动依赖。[工作台架构与交付契约](../adr/0004-spine-revision-snapshot-and-web-zip-delivery.md)、[可选配置](../../src/config.ts#L249-L265)、[当前能力探测](../../src/spine/capabilities.ts#L3-L45)

如果 Linux 上的指定 4.2 Editor 无法稳定通过验收，再考虑 **单台 Windows x64 VM**。优先用官方 Windows 11 x64 镜像和正式 Spine Editor，以减少和目前 Windows 部署的差异；微软给的 *最低* 规格是 2 核、4 GB RAM、64 GB 存储、支持 Secure Boot 的 UEFI 和 TPM 2.0，不是本项目的性能测量。Windows Server 2025 Core 的最低内存是 2 GB，无标准桌面，磁盘最低值 32 GB 仅是极限；没有证据表明目标版本的 Spine CLI 在 Core 上受支持或能稳定激活，不以降低系统开销为由优先选它。[Windows 11 要求](https://www.microsoft.com/en-us/windows/windows-11-specifications)、[Windows Server 2025 硬件要求](https://learn.microsoft.com/en-us/windows-server/get-started/hardware-requirements)、[Server Core 与 Desktop Experience](https://learn.microsoft.com/en-us/windows-server/get-started/install-options-server-core-desktop-experience)

- **已有 x86_64 Linux 虚拟化宿主：** 若有 Proxmox/KVM，按其 Windows 11 指南开 vTPM、UEFI，采用 VirtIO 磁盘/网卡与 QEMU Guest Agent，复用一台常驻 VM。若已有 Hyper-V，Windows 11 用 Gen 2。不要为一次原生转换先新增一套虚拟化平台。[Proxmox 的 Windows 11 指南](https://pve.proxmox.com/wiki/Windows_11_guest_best_practices)、[Hyper-V 支持的 Windows 客户机](https://learn.microsoft.com/en-us/windows-server/virtualization/hyper-v/supported-windows-guest-operating-systems-for-hyper-v-on-windows)
- **Apple Silicon 开发机：** Spine 官方有原生 macOS 版，适合先验证 4.2 数据与 CLI 参数；仍不能替代 Linux 镜像验收。微软给 M1–M3 的 Parallels 方案运行的是 Windows 11 Arm，x64 应用再由 Windows 模拟，不是原生 x64 VM，也不是 Spine 目标版本的兼容保证。[Spine 下载](https://esotericsoftware.com/spine-download)、[微软对 Apple Silicon Windows 方案的说明](https://support.microsoft.com/en-us/windows/experience/platform-variants/options-for-using-windows-11-with-mac-computers-with-apple-m1-m2-and-m3-chips)、[Windows on Arm 的 x86/x64 模拟](https://learn.microsoft.com/en-us/windows/arm/apps-on-arm-x86-emulation)

- **不把 Windows 容器当轻量 Windows VM。** 微软的 Windows Containers 不提供交互桌面或 RDP；`dockur/windows` 等项目则只用 Docker 包装安装和运行流程，底层仍是 Windows 客户机和 KVM，不会消除 Windows 客户机的运维与授权成本。[微软 Windows 容器迁移限制](https://learn.microsoft.com/en-us/virtualization/windowscontainers/quick-start/lift-shift-to-containers#what-cant-be-moved-to-windows-containers)、[`dockur/windows` 项目 README](https://github.com/dockur/windows)

## 5. 原生工程上线前怎么验收（建议，未执行）

1. **在目标宿主跑真实 4.2 转换。** 在 Linux 候选环境先不配置 `DISPLAY`、Xvfb 或 GPU；Editor 图像/视频渲染不在此验收范围。 从工作台取含贴图、皮肤、网格与至少一段动作的 4.2 `Import Data` 包，调用选定的 4.2 Editor 生成 `.spine`，然后回导 4.2 数据。确认工程能被同版本 Editor 打开、贴图路径可解析、回导数据能通过工作台运行时校验，并对比骨骼、插槽、皮肤、约束和动作。验收用真实产物，不以 `tools/list`、launcher 横幅或进程退出码代替。[打包契约](../adr/0004-spine-revision-snapshot-and-web-zip-delivery.md#consequences)、[工作台校验](../../src/spine/project.ts#L160-L212)、[MCP 产物检查](../../vendor/spine-mcp/spine_mcp/cli.py#L227-L257)
2. **验证进程生命周期。** 区分首次下载与激活、热运行、服务重启、保留卷并重建容器；记录耗时、峰值内存及重启后是否需要重新激活。先在单实例串行验证；不要把 license、可写目录或任务数据当成可跨副本复制的镜像层。
3. **验证文件交付再开门控。** 若工作台需要原生交付，在单独的转换接口中按任务导入工作台当次修订包、返回 `.spine` 及其图片资源；调用方不传宿主任意路径。MCP 面向可信客户端时仍应限制访问，不用裸露的现有 LAN 入口承担通用远程上传。原生转换未通过前维持明确 409，不改变已有 ZIP/视频路径。[现有能力门控](../../src/spine/capabilities.ts#L3-L20)、[现有 ZIP 路由和门控测试](../../test/spine-export.test.ts#L377-L486)
