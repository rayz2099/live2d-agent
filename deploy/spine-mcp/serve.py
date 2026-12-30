"""Parameterized LAN HTTP entrypoint wrapping the optional vendor/spine-mcp tool registry."""

import os
from mcp.server.transport_security import TransportSecuritySettings
from spine_mcp.server import mcp


def main() -> None:
    host_ip = os.environ.get("SPINE_MCP_HOST_IP", "").strip()
    listen_port = int(os.environ.get("SPINE_MCP_LISTEN_PORT", "10801"))
    internal_port = int(os.environ.get("SPINE_MCP_INTERNAL_PORT", "10802"))

    mcp.settings.host = "127.0.0.1"
    mcp.settings.port = internal_port
    allowed_hosts = ["127.0.0.1:*", "localhost:*"]
    allowed_origins = ["http://127.0.0.1:*", "http://localhost:*"]
    if host_ip:
        allowed_hosts.append(f"{host_ip}:{listen_port}")
        allowed_origins.append(f"http://{host_ip}:{listen_port}")
    mcp.settings.transport_security = TransportSecuritySettings(
        enable_dns_rebinding_protection=True,
        allowed_hosts=allowed_hosts,
        allowed_origins=allowed_origins,
    )
    mcp.settings.stateless_http = True
    mcp.settings.json_response = True
    mcp.run(transport="streamable-http")


if __name__ == "__main__":
    main()
