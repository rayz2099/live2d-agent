# decompose-mcp

Unified asynchronous Streamable HTTP MCP gateway for GPU layer-decomposition models (`Ming-Image-0.2-Design-Layer`).

## Features

- **Single-GPU Mutex Queue**: `JobManager` serializes GPU subprocess runs so low-VRAM (24GB) cards never OOM under concurrent requests; VRAM is released when each worker exits.
- **Category-based Engine Registry**:
  - `macro_layered`: `ming-image` (low-VRAM subprocess or `bf16_resident` mode for 80GB+ GPUs)
- **Async MCP Contract**: `decompose_capabilities`, `decompose_submit`, `decompose_status`, `decompose_result`, `decompose_cancel` (plus backward-compatible synchronous `decompose_layers`).

## Environment Variables

All paths must be supplied explicitly via environment variables (no host-specific defaults):

| Variable | Description |
| --- | --- |
| `DECOMPOSE_ENGINES` | Comma-separated engine IDs (`ming-image`) |
| `DECOMPOSE_DEFAULT_ENGINE` | Default engine ID |
| `DECOMPOSE_WORK_DIR` | Scratch directory for embeds cache |
| `MING_MODE` | `low_vram` (24GB subprocess) or `bf16_resident` (80GB+) |
| `MING_RUN_SCRIPT` | Path to low-VRAM runner script (`low_vram` mode) |
| `MING_MODEL_DIR` | Path to `Ming-Image-0.2-Design-Layer` weights |
| `MING_REPO_DIR` | Path to `Ming-Image` repository (`bf16_resident` mode) |

## Local Deployment

Copy `deploy/decompose-mcp/inventory.example.ini` and `deploy/decompose-mcp/vars.example.yml` to `inventory.ini` and `vars.yml` (gitignored), then run `just deploy-decompose-mcp`.
