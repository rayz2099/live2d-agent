# 以 pi SDK 作为 agent 框架

会话需要持久化与分支（对应工序打回）、复用实验工作区的 `.agents/skills`、连接 psd2live 的 streamable HTTP MCP、接收画师图片，并对接 OpenAI 兼容 provider。pi SDK（`@earendil-works/pi-coding-agent`）在 bun 进程内原生提供以上全部能力，因此选它而不自研循环。代价是必须以白名单禁用其内置的 bash/read/write 等编程工具，并锁定版本。

## Considered Options

- Vercel AI SDK / OpenAI Agents SDK：只提供工具循环与 MCP 客户端，会话分支、skill 加载、上下文压缩需自建。
- pi-rpc-web：通用聊天界面，切换会话即重启子进程，无法与 Live2D 预览同屏。
