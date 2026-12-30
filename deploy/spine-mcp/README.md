# Optional Windows Spine MCP Deployment

This directory deploys the optional `vendor/spine-mcp` submodule to a Windows host over SSH + rsync. The main `spine-editor` works standalone without it.

1. Copy `deploy.env.example` to `deploy.env` (gitignored) and fill in your Windows host paths and LAN CIDR.
2. Run `just submodules` to initialize `vendor/spine-mcp`.
3. Run `just deploy-spine-mcp`.

`deploy.sh` generates `start-spine-http.cmd` dynamically from `deploy.env`, registers a startup scheduled task (`SpineMCP`), forwards `ListenPort` to `127.0.0.1:InternalPort`, and restricts inbound access to the configured `SPINE_MCP_ALLOWED_CIDR`.

**Security Note**: This HTTP MCP endpoint has no built-in authentication. Only expose it on a trusted LAN subnet.
