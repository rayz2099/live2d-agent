# SekiLive

[English](./README.md) | [简体中文](./README.zh-CN.md) | [Homepage](https://live2d.linran.top) | [Releases](https://github.com/rayz2099/sekilive/releases)

> Latest release: **`v0.0.11`** · Repository: [`rayz2099/sekilive`](https://github.com/rayz2099/sekilive)

**AI-assisted 2D character rigging and animation workbench** — combining an interactive **Live2D Cubism 5.3 editor**, an interactive **Spine 4.2 skeletal editor**, 30–40 layer commercial decomposition & PS-grade cleanup, three-format alpha video export, and a local **`/mcp` external Agent gateway** in pure TypeScript (zero JVM dependency). Available as a lightweight **desktop app** (macOS Apple Silicon & Windows x64) and a **self-hosted multi-user web server**.

---

## One-Click Install & Launch

### Option A — Let Your AI Agent Install & Launch It (Copy-Paste Prompt)

Paste this prompt into **`agy` / Antigravity / Codex / Cursor** (or any MCP-capable coding agent) to install the desktop app, install all 4 SekiLive Skills, launch the GUI, and connect `/mcp` automatically:

```text
Please install, launch, and connect SekiLive for me:
1. Detect my OS and install the latest SekiLive desktop release:
   - macOS (Apple Silicon / arm64): run
     curl -fsSL https://raw.githubusercontent.com/rayz2099/sekilive/master/scripts/install-mac.sh | bash
   - Windows (x64): download and install the latest v* release installer from
     https://github.com/rayz2099/sekilive/releases (ignore env-v* runtime packs).
2. Install the 4 SekiLive Skills (sekilive, sekilive-decompose, sekilive-live2d, sekilive-spine) into ~/.agents/skills/<name>/SKILL.md:
   - If inside a cloned sekilive repo, run `just install-skills`.
   - Otherwise, download each file directly from
     https://raw.githubusercontent.com/rayz2099/sekilive/master/.agents/skills/<name>/SKILL.md
     (leave unrelated skills untouched).
3. Launch SekiLive (`open -a SekiLive` on macOS, or `& "$env:LOCALAPPDATA\Programs\SekiLive\SekiLive.exe"` on Windows PowerShell) and poll http://127.0.0.1:10800/api/health until it returns HTTP 200.
4. Connect to the local Streamable HTTP MCP server at http://127.0.0.1:10800/mcp (no built-in LLM key is required), verify tool discovery works, and confirm everything is ready.
```

### Option B — One-Click Desktop Install (Manual)

- **macOS (Apple Silicon / arm64)** — fetches the latest release, strips quarantine, and ad-hoc signs locally so Gatekeeper never prompts:

```bash
curl -fsSL https://raw.githubusercontent.com/rayz2099/sekilive/master/scripts/install-mac.sh | bash
open -a SekiLive
```

- **Windows (x64)** — download the latest **`v0.0.11`** installer from [GitHub Releases](https://github.com/rayz2099/sekilive/releases) (ignore `env-v*` archives).

**Desktop highlights:**
- **Split Lite App & `env-v1` Runtime**: Portable `bun` + static `ffmpeg` / `ffprobe` are decoupled into the standalone `env-v1` pack. First launch downloads and installs it in one click; subsequent app updates never re-download the runtime.
- **Zero-Login & High-Performance Mode**: Runs login-free for local single-user workflows with discrete GPU preference and hardware video encoder probing.
- **6-Section Settings & Trust-Free Updates**: Quick model templates, customizable **Keymapping** shortcuts, and one-click in-app updates.
- **Single-Instance Lock & Always-On `/mcp`**: Prevents duplicate windows/port conflicts and keeps `http://127.0.0.1:10800/mcp` live while open.

### Option C — One-Click Local Dev / Self-Hosted Server

Requires [Bun](https://bun.sh/) (v1.4+), [just](https://github.com/casey/just), `curl`, and `unzip`. Static `ffmpeg` / `ffprobe` are fetched automatically into `./bin/` by `just install`.

```bash
git clone https://github.com/rayz2099/sekilive.git
cd sekilive
just install          # install deps, fetch ffmpeg/ffprobe, build web assets
just dev              # start the unified dual-editor server (or `just desktop-dev` for Electron hot-reload)
```

For multi-user server deployments, copy `config.example.yaml` to `config.yaml` and configure `users:` (when omitted, default login is **`ray` / `ray`** — change it immediately for any shared or LAN deployment). Omit `provider` to run purely in external `/mcp` mode.

---

## Dual-Brain AI Co-Editing, Skills & Auto-Detection

SekiLive uses a **single editing kernel with two interchangeable brains**: the built-in AI assistant for artists out of the box, and external agents (`agy` / Antigravity / Codex / Cursor) via `/mcp` + Skills for power users and batch pipelines.

### 4 Built-in Agent Skills (`.agents/skills/`)

| Skill | Purpose |
| --- | --- |
| `sekilive` | Health probe (`/api/health`), automatic desktop GUI launch, `/mcp` setup, `project_create`, and routing |
| `sekilive-decompose` | Commercial 30–40 layer decomposition, built-in `/v1beta/interactions` auto-detection or external PNG ingestion via `psd_edit_doc` (`add_layer` / `replace_layer_pixels`), RSI audit & publish |
| `sekilive-live2d` | Live2D Cubism 5.3 rigging, physics, 9-grid QA (≥ 80), `.cmo3`/`.can3`/`.moc3` & WebM Alpha / MP4 / GIF delivery |
| `sekilive-spine` | Spine 4.2 PSD sync, ground-aligned Auto-Rig, IK & weights, 8-phase audit (0 penetration / 0 warnings), bundle & video export |

From inside the repository, symlink all 4 skills into `~/.agents/skills/` idempotently (leaves unrelated skills untouched):

```bash
just install-skills
```

### Zero-Config `/mcp` & `/v1beta/interactions` Auto-Detection

- **Zero built-in LLM required**: External agents connect directly to `http://127.0.0.1:10800/mcp` and drive live editors via `project_create` / `project_call` / `job_wait`. Self-generated PNG layers can be written directly into the editable PSD via `psd_edit_doc` (`add_layer` / `replace_layer_pixels`, supporting `file_path` or `pixels_base64`).
- **Built-in assistant defaults**: Uses `gpt-6.3` with `reasoning: "medium"` as the default template. When a weaker model or lower reasoning level (`off` / `minimal` / `low` or older/lightweight models) is selected, a **soft confirmation bar** recommends flagship reasoning models (`GPT-6.3+` / `Medium`+) without hard-blocking execution.
- **Deterministic `/v1beta/interactions` auto-detection**: If `decomposeImage` is left unset (not explicitly disabled via `null`), SekiLive automatically detects `gemini-interactions` from any configured provider that declares a `nano-banana-*` model or points to `generativelanguage.googleapis.com`, normalizes the endpoint to `/v1beta`, and displays the detected source explicitly in Settings with one-click override or disable.

---

## Core Capabilities

- **Interactive Live2D Editor (`live2d-editor`)**: Real-time WebGL2 editing of ArtMeshes, warp/rotation deformers, parameters, physics, and motion curves. Pure TypeScript compiler/exporter for **Live2D Cubism 5.3** (`.cmo3`, `.can3`, `.moc3`, `.model3.json`). Shared document state and undo stack between artist and AI Agent.
- **Interactive Spine Skeletal Editor (`spine-editor`)**: Integrated with the MIT-licensed **Bone 2D** core (`packages/bone2d/`). Visual rigging, weighted meshes, IK/transform/path/physics constraints, dopesheet & graph editor. Direct **Spine 4.2** export (`.json` + `.atlas` + PMA textures) without external Spine software or CLI.
- **Progressive Layer Decomposition & PS-Grade Cleanup**: Single-part peeling, occlusion inpainting, offline EDT color-bleed filling, floating-island/dust inspection, magic-wand/lasso/brush erasing, edge defringing, and DAG Undo/Redo. Optional unified async GPU MCP (`services/decompose-mcp/`) for self-hosted models such as **Ming-Image-0.2-Design-Layer**.
- **Three-Format Action Video Export**: **`WebM Alpha`** (default VP9 + `yuva420p` inline preview), **`MOV`** (Apple ProRes 4444 16-bit alpha master for AE/NLE), and **`MP4`** (H.264 universal sharing). Deterministic offscreen WebGL2 rendering with physics warm-up and HTTP `206 Range` playback.

---

## Desktop Packaging & Optional Cubism Core

```bash
# Launch Electron desktop shell with full auto hot-reload
just desktop-dev

# Build macOS arm64 standalone runtime pack (env-v1)
just pack-env-mac

# Build macOS arm64 lightweight desktop installer (.dmg + .zip)
just pack-desktop-mac
```

- **Automated GitHub Actions Releases**:
  - Pushing a `v*` tag (e.g. `v0.0.11`) triggers [`.github/workflows/release.yml`](./.github/workflows/release.yml) to build and publish **macOS arm64** and **Windows x64** Lite App installers with `SHA256SUMS.txt`.
  - Pushing an `env-v*` tag (e.g. `env-v1`) triggers [`.github/workflows/release-env.yml`](./.github/workflows/release-env.yml) to build and publish the standalone cross-platform runtime packs.

### Optional: Live2D Cubism Core (for Read-Only Runtime Preview)

To preview compiled `.moc3` runtime bundles in the library view, download the official **Live2D Cubism SDK for Web** under Live2D's license agreement and place `Core/live2dcubismcore.min.js` at:

```text
web/vendor/live2dcubismcore.min.js
```

`web/vendor/` is gitignored and preserved across builds and deployments.

---

## Configuration Separation (Runtime vs Deployment)

Runtime settings and server deployment settings are intentionally decoupled. All real secrets, accounts, hostnames, IPs, proxies, and remote paths are excluded from Git via `.gitignore`.

| Layer | Template (committed) | Local Real File (gitignored) | Responsibility |
| --- | --- | --- | --- |
| **Startup / Runtime** | `config.example.yaml` | `config.yaml` | Listen host/port, multi-user accounts (defaults to `ray / ray`), LLM & image providers, `/mcp` token, external decomposition MCP endpoints, logging & `dataDir` |
| **App Deployment** | `deploy/app/inventory.example.ini`<br>`deploy/app/vars.example.yml` | `deploy/app/inventory.ini`<br>`deploy/app/vars.yml` | SSH target, `deploy_dir`, `sync_mode` (`rsync` / `git`), `service_manager` (`systemd_user` / `nohup`), proxies, registry mirrors |
| **GPU Decompose MCP** | `deploy/decompose-mcp/inventory.example.ini`<br>`deploy/decompose-mcp/vars.example.yml`<br>`deploy/decompose-mcp/colab.env.example` | `deploy/decompose-mcp/inventory.ini`<br>`deploy/decompose-mcp/vars.yml`<br>`deploy/decompose-mcp/colab.env` | GPU host paths for `Ming-Image`, Python environment, listen port, optional Colab launcher overrides |
| **Optional Spine MCP** | `deploy/spine-mcp/deploy.env.example` | `deploy/spine-mcp/deploy.env` | Optional Windows desktop Spine MCP host paths, LAN CIDR, and port forwarding settings |

`config.yaml` supports `$VAR` / `${VAR}` environment expansion (missing variables fail fast). The entrypoint also honors `LIVE2D_CONFIG`, `LIVE2D_HOST`, `LIVE2D_PORT`, and `LIVE2D_DATA_DIR` (CLI flags take precedence).

---

## Optional Self-Hosted Deployment

Copy the corresponding `*.example.*` templates to their gitignored real files first, fill in your host details, then invoke the control plane recipes:

```bash
# Deploy the main workbench server via Ansible (supports rsync/git and systemd_user/nohup)
just deploy          # uses deploy/app/{inventory,vars}.*
just deploy staging  # uses deploy/app/{inventory,vars}.staging.*

# Deploy the unified async GPU decomposition MCP service
just deploy-decompose-mcp

# Optional elastic Colab 80G BF16 node (stop afterwards to avoid billing)
just colab-decompose-up
just colab-decompose-status
just colab-decompose-stop

# Optional external Windows desktop Spine MCP bridge
just submodules
just deploy-spine-mcp
```

---

## License & Access Notice

- **Primary License**: **GNU Affero General Public License v3.0 only (`AGPL-3.0-only`)**. See [`LICENSE`](./LICENSE). If you modify and run this software as a network service, you must make the complete corresponding source code available to its users under `AGPL-3.0-only`.
- **Third-Party Notices**:
  - `packages/bone2d/` is derived from [Bone 2D](https://github.com/iamgatz/Bone-2D) under the **MIT License** (`packages/bone2d/LICENSE`).
  - Optional Live2D Cubism and Esoteric Software Spine runtimes remain governed by their respective upstream license agreements. See [`NOTICE`](./NOTICE).
- **AI / TDM Opt-Out & Anthropic / Claude Restriction**: Expressly pursuant to applicable copyright law and EU DSM Directive Art. 4(3), **Anthropic / Claude** (including Claude Code, ClaudeBot, Claude-Web, Claude-User, Claude-SearchBot, and `anthropic-ai`) are **not authorized** to read, crawl, index, summarize, or train on this repository or hosted instances. See [`NOTICE`](./NOTICE), [`CLAUDE.md`](./CLAUDE.md), [`.claude/settings.json`](./.claude/settings.json), [`.claudeignore`](./.claudeignore), and [`robots.txt`](./robots.txt).
