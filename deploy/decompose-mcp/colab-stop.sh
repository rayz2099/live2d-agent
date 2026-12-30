#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ -f "${SCRIPT_DIR}/colab.env" ]]; then
  # shellcheck disable=SC1091
  source "${SCRIPT_DIR}/colab.env"
fi
SESSION_NAME="${COLAB_DECOMPOSE_SESSION:-ming-decompose-mcp}"
COLAB_GPU_SH="${COLAB_GPU_SH:-${HOME}/.agents/skills/colab-gpu/scripts/colab-gpu.sh}"

bash "${COLAB_GPU_SH}" stop -s "${SESSION_NAME}"
