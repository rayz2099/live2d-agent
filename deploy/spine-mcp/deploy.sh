#!/usr/bin/env bash
set -euo pipefail

# Deploy the optional vendor/spine-mcp submodule to a remote Windows host.
root="$(cd "$(dirname "$0")/../.." && pwd)"
source_dir="$root/vendor/spine-mcp"
runner_dir="$root/deploy/spine-mcp"
env_file="$runner_dir/deploy.env"

if [[ ! -f "$env_file" ]]; then
    printf 'Missing %s. Copy deploy.env.example to deploy.env first.\n' "$env_file" >&2
    exit 1
fi
# shellcheck disable=SC1090
source "$env_file"

: "${SPINE_MCP_REMOTE:?SPINE_MCP_REMOTE is required in deploy.env}"
: "${SPINE_MCP_WORKSPACE:?SPINE_MCP_WORKSPACE is required in deploy.env}"
: "${SPINE_MCP_REMOTE_DIR:?SPINE_MCP_REMOTE_DIR is required in deploy.env}"
: "${SPINE_MCP_RSYNC_BIN:?SPINE_MCP_RSYNC_BIN is required in deploy.env}"
: "${SPINE_MCP_UV_BIN:?SPINE_MCP_UV_BIN is required in deploy.env}"
: "${SPINE_MCP_PYTHON_BIN:?SPINE_MCP_PYTHON_BIN is required in deploy.env}"
: "${SPINE_MCP_HOST_IP:?SPINE_MCP_HOST_IP is required in deploy.env}"
: "${SPINE_MCP_ALLOWED_CIDR:?SPINE_MCP_ALLOWED_CIDR is required in deploy.env}"
: "${SPINE_MCP_ENDPOINT_URL:?SPINE_MCP_ENDPOINT_URL is required in deploy.env}"
: "${SPINE_MCP_SPINE_EXE:?SPINE_MCP_SPINE_EXE is required in deploy.env}"

listen_port="${SPINE_MCP_LISTEN_PORT:-10801}"
internal_port="${SPINE_MCP_INTERNAL_PORT:-10802}"
iface_alias="${SPINE_MCP_INTERFACE_ALIAS:-WLAN}"
spine_ver="${SPINE_MCP_SPINE_VERSION:-4.3.26}"

if [[ ! -f "$source_dir/pyproject.toml" ]]; then
    printf 'Spine MCP submodule not initialized. Run: just submodules\n' >&2
    exit 1
fi

tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT
cat > "$tmp_dir/start-spine-http.cmd" <<EOF
@echo off
set "SPINE_CLI_PATH=${SPINE_MCP_SPINE_EXE}"
set "SPINE_VERSION=${spine_ver}"
set "SPINE_MCP_HOST_IP=${SPINE_MCP_HOST_IP}"
set "SPINE_MCP_LISTEN_PORT=${listen_port}"
set "SPINE_MCP_INTERNAL_PORT=${internal_port}"
cd /d ${SPINE_MCP_WORKSPACE}\\work
${SPINE_MCP_WORKSPACE}\\venv\\Scripts\\python.exe ${SPINE_MCP_WORKSPACE}\\runner\\serve.py >> ${SPINE_MCP_WORKSPACE}\\work\\spine-mcp.log 2>&1
EOF

ssh "$SPINE_MCP_REMOTE" "cmd /c \"if not exist $SPINE_MCP_WORKSPACE\\source mkdir $SPINE_MCP_WORKSPACE\\source & if not exist $SPINE_MCP_WORKSPACE\\runner mkdir $SPINE_MCP_WORKSPACE\\runner & if not exist $SPINE_MCP_WORKSPACE\\work mkdir $SPINE_MCP_WORKSPACE\\work\""
rsync -rtv --delete --no-perms --no-owner --no-group \
    --exclude='.git' --exclude='.env' --exclude='.env.*' \
    --exclude='.venv' --exclude='__pycache__' --exclude='.pytest_cache' --exclude='*.egg-info' \
    --rsync-path="$SPINE_MCP_RSYNC_BIN" "$source_dir/" "$SPINE_MCP_REMOTE:$SPINE_MCP_REMOTE_DIR/source/"
rsync -rtv --no-perms --no-owner --no-group \
    --rsync-path="$SPINE_MCP_RSYNC_BIN" \
    "$runner_dir/serve.py" "$runner_dir/register-task.ps1" "$tmp_dir/start-spine-http.cmd" \
    "$SPINE_MCP_REMOTE:$SPINE_MCP_REMOTE_DIR/runner/"

ssh "$SPINE_MCP_REMOTE" "cmd /c \"if not exist $SPINE_MCP_WORKSPACE\\venv\\Scripts\\python.exe $SPINE_MCP_UV_BIN venv --python $SPINE_MCP_PYTHON_BIN $SPINE_MCP_WORKSPACE\\venv\""
ssh "$SPINE_MCP_REMOTE" "cmd /c \"$SPINE_MCP_UV_BIN pip install --python $SPINE_MCP_WORKSPACE\\venv\\Scripts\\python.exe -e $SPINE_MCP_WORKSPACE\\source mcp==1.30.0\""
ssh "$SPINE_MCP_REMOTE" "powershell -NoProfile -ExecutionPolicy Bypass -File $SPINE_MCP_WORKSPACE\\runner\\register-task.ps1 -Workspace '$SPINE_MCP_WORKSPACE' -LocalAddress '$SPINE_MCP_HOST_IP' -RemoteAddress '$SPINE_MCP_ALLOWED_CIDR' -ListenPort $listen_port -InternalPort $internal_port -InterfaceAlias '$iface_alias'"

request='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"deploy-check","version":"1"}}}'
for _ in {1..15}; do
    if curl --silent --fail --max-time 3 --output /dev/null \
        -H 'Accept: application/json, text/event-stream' \
        -H 'Content-Type: application/json' \
        -H 'MCP-Protocol-Version: 2025-03-26' \
        --data "$request" "$SPINE_MCP_ENDPOINT_URL"; then
        printf 'Spine MCP ready: %s\n' "$SPINE_MCP_ENDPOINT_URL"
        exit 0
    fi
    sleep 1
done
printf 'Spine MCP handshake failed: %s\n' "$SPINE_MCP_ENDPOINT_URL" >&2
exit 1
