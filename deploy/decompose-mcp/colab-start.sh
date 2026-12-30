#!/usr/bin/env bash
set -euo pipefail

# 用途：通过 colab-gpu skill 抢占 >=80G 大显存卡（H100 -> G4 -> A100），
# 部署同一套 unified decompose-mcp（MING_MODE=bf16_resident），打印可直接注册的 Tunnel /mcp 地址。
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVICE_DIR="$(cd "${SCRIPT_DIR}/../../services/decompose-mcp" && pwd)"
if [[ -f "${SCRIPT_DIR}/colab.env" ]]; then
  # shellcheck disable=SC1091
  source "${SCRIPT_DIR}/colab.env"
fi
SESSION_NAME="${COLAB_DECOMPOSE_SESSION:-ming-decompose-mcp}"
GPUS="${COLAB_DECOMPOSE_GPUS:-H100,G4,A100}"
MIN_VRAM="${COLAB_DECOMPOSE_MIN_VRAM:-80}"
MODEL_REPO="${MING_MODEL_REPO:-inclusionAI/Ming-Image-0.2-Design-Layer}"
COLAB_GPU_SH="${COLAB_GPU_SH:-${HOME}/.agents/skills/colab-gpu/scripts/colab-gpu.sh}"

if [[ ! -f "${COLAB_GPU_SH}" ]]; then
  echo "ERROR: 未找到 colab-gpu 脚本: ${COLAB_GPU_SH}" >&2
  exit 1
fi

echo "[1/4] 抢占 Colab GPU 会话 '${SESSION_NAME}' (${GPUS}, min_vram=${MIN_VRAM}G)..."
bash "${COLAB_GPU_SH}" grab -s "${SESSION_NAME}" --gpus "${GPUS}" --min-vram "${MIN_VRAM}" --keepalive

echo "[2/4] 打包并上传 services/decompose-mcp 到 Colab..."
TMP_TAR="$(mktemp /tmp/decompose-mcp-XXXXXX.tar.gz)"
trap 'rm -f "${TMP_TAR}"' EXIT
tar -czf "${TMP_TAR}" -C "${SERVICE_DIR}" --exclude='__pycache__' --exclude='tests' --exclude='work' .
colab push -s "${SESSION_NAME}" "${TMP_TAR}" /content/decompose-mcp.tar.gz

echo "[3/4] 在 Colab 安装最小网关依赖并准备 Ming-Image 仓库/权重..."
colab exec -s "${SESSION_NAME}" <<EOF
import os, subprocess, pathlib
pathlib.Path("/content/decompose-mcp").mkdir(parents=True, exist_ok=True)
subprocess.check_call(["tar", "-xzf", "/content/decompose-mcp.tar.gz", "-C", "/content/decompose-mcp"])
subprocess.check_call(["pip", "install", "-q", "starlette", "uvicorn", "pillow", "numpy", "huggingface_hub"])
if not pathlib.Path("/content/Ming-Image").is_dir():
    subprocess.check_call(["git", "clone", "--depth", "1", "https://github.com/inclusionAI/Ming-Image.git", "/content/Ming-Image"])
model_dir = pathlib.Path("/content/models/Ming-Image-0.2-Design-Layer")
if not model_dir.is_dir():
    model_dir.mkdir(parents=True, exist_ok=True)
    subprocess.check_call(["huggingface-cli", "download", "${MODEL_REPO}", "--local-dir", str(model_dir)])
if not pathlib.Path("/usr/local/bin/cloudflared").is_file():
    subprocess.check_call([
        "bash", "-c",
        "curl -fsSL https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -o /usr/local/bin/cloudflared && chmod +x /usr/local/bin/cloudflared"
    ])
print("COLAB_SETUP_DONE")
EOF

echo "[4/4] 拉起 BF16 常驻 decompose-mcp 与 Cloudflare Tunnel..."
colab exec -s "${SESSION_NAME}" <<'EOF'
import os, re, subprocess, time, urllib.request
env = os.environ.copy()
env.update({
    "DECOMPOSE_ENGINES": "ming-image",
    "DECOMPOSE_DEFAULT_ENGINE": "ming-image",
    "MING_MODE": "bf16_resident",
    "MING_MODEL_DIR": "/content/models/Ming-Image-0.2-Design-Layer",
    "MING_REPO_DIR": "/content/Ming-Image",
})
subprocess.run(["pkill", "-f", "uvicorn server:app"], check=False)
subprocess.run(["pkill", "-f", "cloudflared tunnel"], check=False)
time.sleep(0.5)
with open("/tmp/decompose-mcp.log", "w") as logf:
    subprocess.Popen(
        ["python3", "-m", "uvicorn", "server:app", "--host", "127.0.0.1", "--port", "18420", "--app-dir", "/content/decompose-mcp"],
        env=env, stdout=logf, stderr=subprocess.STDOUT, start_new_session=True,
    )
with open("/tmp/cloudflared.log", "w") as cf:
    subprocess.Popen(
        ["/usr/local/bin/cloudflared", "tunnel", "--url", "http://127.0.0.1:18420", "--no-autoupdate"],
        stdout=cf, stderr=subprocess.STDOUT, start_new_session=True,
    )
for _ in range(30):
    try:
        with urllib.request.urlopen("http://127.0.0.1:18420/health", timeout=2) as r:
            if r.status == 200:
                break
    except Exception:
        time.sleep(1)
url = None
for _ in range(30):
    txt = open("/tmp/cloudflared.log").read()
    m = re.search(r"https://[a-z0-9-]+\.trycloudflare\.com", txt)
    if m:
        url = m.group(0)
        break
    time.sleep(1)
print(f"MCP_ENDPOINT={url}/mcp" if url else "MCP_ENDPOINT=NOT_READY")
EOF

echo "完成后请执行: just accelerator set colab-ming <上方 MCP_ENDPOINT> decompose_layers 600000"
echo "用完务必释放算力: just colab-decompose-stop"
