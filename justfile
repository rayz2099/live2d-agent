# sekilive control plane
set shell := ["bash", "-cu"]

default:
    @just --list

# Initialize optional submodules (e.g. vendor/spine-mcp)
submodules:
    git submodule update --init --recursive

# Install dependencies and build browser assets
install: submodules ffmpeg-install
    mise exec -- bun install
    mise exec -- bun run build

# Create isolated Python CV virtualenv (.venv-decompose) via uv for sandboxed decompose scripts
sandbox-py-install:
    #!/usr/bin/env bash
    set -euo pipefail
    uv_bin="$(command -v uv || true)"
    if [ -z "$uv_bin" ] && [ -x "$HOME/.local/bin/uv" ]; then
        uv_bin="$HOME/.local/bin/uv"
    fi
    if [ -z "$uv_bin" ]; then
        echo "Missing uv. Install uv first (https://docs.astral.sh/uv/)." >&2
        exit 1
    fi
    if [ ! -x .venv-decompose/bin/python ]; then
        "$uv_bin" venv --python '>=3.12,<3.14' .venv-decompose
    fi
    "$uv_bin" pip install --python .venv-decompose/bin/python pillow==13.0.0 numpy==2.6.0 opencv-python-headless==5.1.0.95

# Download static ffmpeg and ffprobe into ./bin/ (auto-detects OS/arch)
ffmpeg-install:
    #!/usr/bin/env bash
    set -euo pipefail
    mkdir -p bin
    os="$(uname -s | tr '[:upper:]' '[:lower:]')"
    arch="$(uname -m)"
    case "${os}:${arch}" in
      darwin:arm64)  plat="macos/arm64" ;;
      darwin:x86_64) plat="macos/amd64" ;;
      linux:x86_64)  plat="linux/amd64" ;;
      linux:aarch64|linux:arm64) plat="linux/arm64" ;;
      *) echo "Unsupported platform ${os}/${arch}; install ffmpeg manually or set LIVE2D_ENV_FFMPEG" >&2; exit 1 ;;
    esac
    if [ ! -x bin/ffmpeg ]; then
        echo "Downloading static ffmpeg (${plat}) to ./bin/ffmpeg..."
        curl -fL "https://ffmpeg.martin-riedl.de/redirect/latest/${plat}/release/ffmpeg.zip" -o bin/ffmpeg.zip
        unzip -qo bin/ffmpeg.zip -d bin/
        rm -f bin/ffmpeg.zip
        chmod +x bin/ffmpeg
    fi
    if [ ! -x bin/ffprobe ]; then
        echo "Downloading static ffprobe (${plat}) to ./bin/ffprobe..."
        curl -fL "https://ffmpeg.martin-riedl.de/redirect/latest/${plat}/release/ffprobe.zip" -o bin/ffprobe.zip
        unzip -qo bin/ffprobe.zip -d bin/
        rm -f bin/ffprobe.zip
        chmod +x bin/ffprobe
    fi

# Full build (player runtimes + React web app)
build:
    mise exec -- bun run build

# Rebuild web frontend only
web-build:
    mise exec -- bun run build:web

# Rebuild browser player runtimes
players-build:
    mise exec -- bun run build:players

# Stop any running instance listening on the configured port
stop config="config.yaml":
    #!/usr/bin/env bash
    set -euo pipefail
    cfg="{{config}}"
    port=""
    if [ -f "$cfg" ]; then
        port=$(grep -E '^[[:space:]]*port:' "$cfg" 2>/dev/null | head -n 1 | awk '{print $2}' | tr -d '\r' || true)
    fi
    port="${port:-10800}"
    pid=$(lsof -nP -tiTCP:"$port" -sTCP:LISTEN 2>/dev/null || true)
    if [ -n "$pid" ]; then
        echo "Stopping process $pid on port $port..."
        while read -r p; do
            [ -n "$p" ] && kill "$p" 2>/dev/null || true
        done <<< "$pid"
        for _ in {1..20}; do
            lsof -nP -tiTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1 || break
            sleep 0.1
        done
    fi

# Start the unified dual-editor workbench server
_start-dev config="config.yaml" *args:
    #!/usr/bin/env bash
    set -euo pipefail
    cfg="{{config}}"
    extra_args=()
    if [ ! -f "$cfg" ] && [ "$cfg" = "config.yaml" ]; then
        common_git_dir="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
        if [ -n "$common_git_dir" ]; then
            main_cfg="$(dirname "$common_git_dir")/config.yaml"
            if [ -f "$main_cfg" ]; then
                cfg="$main_cfg"
                case " {{args}} " in
                    *" --data-dir="*) ;;
                    *) extra_args+=(--data-dir="$(pwd)/data") ;;
                esac
            fi
        fi
    fi
    export LIVE2D_ENV_FFMPEG="$(pwd)/bin/ffmpeg"
    export LIVE2D_ENV_FFPROBE="$(pwd)/bin/ffprobe"
    exec mise exec -- bun run src/main.ts "$cfg" --open ${extra_args[@]+"${extra_args[@]}"} {{args}}

# Build and start sekilive (opens browser)
dev config="config.yaml" *args: (stop config) ffmpeg-install players-build web-build
    @just _start-dev "{{config}}" {{args}}

# Show or switch active provider alias (redacted summary only)
provider name="" config="config.yaml":
    #!/usr/bin/env bash
    set -euo pipefail
    mise exec -- bun -e '
      import { loadConfig, parseConfig } from "./src/config.ts";
      const [name, cfgPath] = process.argv.slice(1);
      const summarize = (cfg: Awaited<ReturnType<typeof loadConfig>>) => ({
        provider: cfg.provider ? (cfg.providerName ?? "inline") : "disabled",
        model: cfg.provider?.model ?? null,
        baseUrl: cfg.provider?.baseUrl ?? null,
        imageModel: cfg.image?.model ?? null,
      });
      if (!name) {
        const cfg = await loadConfig(cfgPath);
        console.log(JSON.stringify(summarize(cfg), null, 2));
        process.exit(0);
      }
      if (/[\r\n\s#:]/.test(name)) throw new Error(`Invalid provider alias: ${name}`);
      const file = Bun.file(cfgPath);
      if (!(await file.exists())) throw new Error(`Config file not found: ${cfgPath}`);
      const raw = await file.text();
      const parsed = Bun.YAML.parse(raw) as Record<string, unknown> | null;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || typeof parsed.provider !== "string") {
        throw new Error(`${cfgPath} must use alias mode (provider: <alias>) to switch profiles`);
      }
      const lineRe = /^provider:[ \t]*[^\r\n]*$/m;
      if (!lineRe.test(raw)) throw new Error(`Missing top-level provider alias line in ${cfgPath}`);
      const updated = raw.replace(lineRe, `provider: ${name}`);
      const nextCfg = parseConfig(updated, cfgPath);
      await Bun.write(cfgPath, updated);
      console.log(JSON.stringify(summarize(nextCfg), null, 2));
    ' "{{name}}" "{{config}}"

# Inspect or manage external decomposition accelerator MCP entries (redacted output)
accelerator *args:
    mise exec -- bun run scripts/manage-accelerator.ts {{args}}

# Typecheck and test suite
check:
    mise exec -- bun run check

# Deploy sekilive via Ansible using local gitignored deploy/app/{inventory,vars} files
deploy target="":
    #!/usr/bin/env bash
    set -euo pipefail
    suffix=""
    [ -n "{{target}}" ] && suffix=".{{target}}"
    inv="deploy/app/inventory${suffix}.ini"
    vars="deploy/app/vars${suffix}.yml"
    if [ ! -f "$inv" ] || [ ! -f "$vars" ]; then
      echo "Missing deployment config: $inv or $vars" >&2
      echo "Copy deploy/app/inventory.example.ini -> $inv and deploy/app/vars.example.yml -> $vars" >&2
      exit 1
    fi
    ansible-playbook -i "$inv" -e "@$vars" deploy/app/deploy.yml

# Deploy unified async decompose-mcp service via Ansible
deploy-decompose-mcp target="":
    #!/usr/bin/env bash
    set -euo pipefail
    suffix=""
    [ -n "{{target}}" ] && suffix=".{{target}}"
    inv="deploy/decompose-mcp/inventory${suffix}.ini"
    vars="deploy/decompose-mcp/vars${suffix}.yml"
    if [ ! -f "$inv" ] || [ ! -f "$vars" ]; then
      echo "Missing deployment config: $inv or $vars" >&2
      echo "Copy deploy/decompose-mcp/inventory.example.ini -> $inv and deploy/decompose-mcp/vars.example.yml -> $vars" >&2
      exit 1
    fi
    ansible-playbook -i "$inv" -e "@$vars" deploy/decompose-mcp/deploy.yml

# Deploy optional external Windows Spine MCP (requires deploy/spine-mcp/deploy.env)
deploy-spine-mcp:
    bash deploy/spine-mcp/deploy.sh

# Launch optional Colab 80G BF16 decompose-mcp session (stop afterwards to avoid billing)
colab-decompose-up session="ming-decompose-mcp":
    COLAB_DECOMPOSE_SESSION="{{session}}" bash deploy/decompose-mcp/colab-start.sh

# Check Colab decompose-mcp session status
colab-decompose-status session="ming-decompose-mcp":
    bash "${COLAB_GPU_SH:-$HOME/.agents/skills/colab-gpu/scripts/colab-gpu.sh}" status -s "{{session}}"

# Stop Colab session and release GPU VM
colab-decompose-stop session="ming-decompose-mcp":
    COLAB_DECOMPOSE_SESSION="{{session}}" bash deploy/decompose-mcp/colab-stop.sh

# Launch Electron desktop shell in local dev mode with auto hot-reload
desktop-dev *args:
    mise exec -- bun run desktop:dev {{args}}

# Build local platform Runtime Env Pack (env-v1)
desktop-pack-env *args:
    mise exec -- bun run scripts/pack-env.ts {{args}}

# Build macOS arm64 Runtime Env Pack (env-v1)
pack-env-mac:
    mise exec -- bun run scripts/pack-env.ts --platform darwin --arch arm64

# Build Lite App desktop installer (e.g. --mac, --win, --all)
desktop-pack *args:
    mise exec -- bun run scripts/pack-desktop.ts {{args}}

# Build macOS arm64 Lite App installer (.dmg + .zip)
pack-desktop-mac:
    mise exec -- bun run scripts/pack-desktop.ts --mac

# Symlink repo .agents/skills/sekilive* into ~/.agents/skills/ (idempotent, never touches unrelated skills)
install-skills:
    #!/usr/bin/env bash
    set -euo pipefail
    src_dir="$(pwd)/.agents/skills"
    dst_dir="$HOME/.agents/skills"
    mkdir -p "$dst_dir"
    count=0
    for skill in "$src_dir"/sekilive*; do
        [ -d "$skill" ] || continue
        name="$(basename "$skill")"
        target="$dst_dir/$name"
        if [ -e "$target" ] && [ ! -L "$target" ]; then
            echo "Refusing to overwrite non-symlink path: $target" >&2
            exit 1
        fi
        ln -sfn "$skill" "$target"
        echo "Linked $target -> $skill"
        count=$((count + 1))
    done
    if [ "$count" -eq 0 ]; then
        echo "No sekilive* skills found in $src_dir" >&2
        exit 1
    fi
