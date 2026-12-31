# SekiLive

[English](./README.md) | [简体中文](./README.zh-CN.md) | [Homepage](https://live2d.linran.top) | [Releases](https://github.com/rayz2099/sekilive/releases)

> Latest release: **`v0.0.10`** · Repository: [`rayz2099/sekilive`](https://github.com/rayz2099/sekilive)

**AI-assisted 2D character rigging and animation workbench** — available as a lightweight **desktop app** (macOS Apple Silicon & Windows x64) and a **self-hosted multi-user web server**. Combines an interactive **Live2D editor**, an interactive **Spine skeletal editor**, progressive layer decomposition & cleanup, multi-format alpha video export, and a standard `/mcp` external Agent gateway in pure TypeScript (zero JVM dependency).

---

## Key Capabilities

- **Interactive Live2D Editor (`live2d-editor`)**
  - Real-time WebGL2 editing of ArtMeshes, warp/rotation deformers, parameters, physics, and motion curves.
  - Pure TypeScript compiler/exporter for **Live2D Cubism 5.3** (`.cmo3`, `.can3`, `.moc3`, `.model3.json`).
  - Shared document state and undo stack between the artist and AI Agents.

- **Interactive Spine Skeletal Editor (`spine-editor`)**
  - Deeply integrated with the MIT-licensed **Bone 2D** core (`packages/bone2d/`).
  - Visual bone rigging, weighted meshes, IK/transform/path/physics constraints, dopesheet & graph editor.
  - Direct export of **Spine 4.2** runtime bundles (`.json` + `.atlas` + PMA textures) with no external desktop Spine software or CLI required.

- **Progressive Layer Decomposition & PS-Grade Cleanup**
  - Built-in single-part peeling, occlusion inpainting, offline deterministic EDT color-bleed filling, floating-island/dust inspection, magic-wand/lasso/brush erasing, and edge defringing.
  - Optional unified async MCP gateway (`services/decompose-mcp/`) to plug in self-hosted open-source GPU decomposition models such as **Ming-Image-0.2-Design-Layer**, with post-processing for source-pixel reprojection, mask-only extraction, original alpha preservation, ROI inference, and automatic Z-order correction.

- **Three-Format Action Video Export**
  - **`WebM Alpha` (default)**: VP9 + `yuva420p` transparent video with compact size for direct browser and inline chat preview (on checkerboard backdrop).
  - **`MOV` (AE / NLE master)**: Apple ProRes 4444 (`yuva444p10le`, 16-bit alpha) for After Effects, Premiere Pro, Jianying, and Final Cut Pro.
  - **`MP4` (universal sharing)**: H.264 (`yuv420p`, opaque background) for quick sharing on mobile and messaging apps.
  - Deterministic offscreen WebGL2 rendering with physics warm-up and HTTP `206 Range` playback support across both editors.

- **Flexible AI Co-Editing & External `/mcp` Gateway**
  - Works with OpenAI Responses / Completions compatible LLM gateways and `openai-images` / `gemini-native` image models.
  - Exposes a Streamable HTTP `/mcp` gateway so external MCP-compatible agents can inspect and edit projects live while artists watch changes in real time. Omit `provider` in `config.yaml` to run strictly in external-Agent mode.

---

## Desktop App (Out-of-the-Box)

Prebuilt lightweight installers for **macOS (Apple Silicon / arm64)** and **Windows (x64)** are published on [GitHub Releases](https://github.com/rayz2099/sekilive/releases).

**macOS one-line trust-free install** (downloads the latest release, strips quarantine, and ad-hoc signs locally so Gatekeeper never prompts):

```bash
curl -fsSL https://raw.githubusercontent.com/rayz2099/sekilive/master/scripts/install-mac.sh | bash
```

- **Split App & `env-v1` Runtime Architecture**: The lightweight desktop app is decoupled from the standalone `env-v1` runtime pack (portable `bun` + static `ffmpeg` / `ffprobe`). On first launch, SekiLive downloads and installs the runtime pack in one click; subsequent app upgrades only update the app layer without re-downloading the runtime.
- **Zero-Login & Hardware Acceleration**: Runs login-free by default for local single-user workflows, with high-performance mode, discrete GPU preference, and automatic hardware video encoder probing.
- **6-Section Settings Panel**: Unified desktop settings covering quick model templates, customizable **Keymapping** shortcuts, and **one-click in-app trust-free updates**.
- **Single-Instance Process Lock**: Enforces one active desktop instance to prevent duplicate windows and local port collisions.
- **Always-On Local `/mcp` Endpoint**: Keeps `http://127.0.0.1:10800/mcp` available while the app is running so **Codex**, **Claude Code**, and other MCP clients can connect directly.

---

## Agent Skills (`agy` / Antigravity) & Direct `/mcp`

SekiLive ships 4 concise, executable skills under `.agents/skills/` for external agents such as **`agy` / Antigravity**, allowing end-to-end driving **without configuring a built-in LLM `provider`** in `config.yaml`:

| Skill | Purpose |
| --- | --- |
| `sekilive` | Health probe (`/api/health`), automatic desktop GUI launch, `/mcp` setup, `project_create`, and routing |
| `sekilive-decompose` | Commercial 30–40 layer decomposition, built-in `/v1beta/interactions` auto-detection or external PNG ingestion via `psd_edit_doc` (`add_layer` / `replace_layer_pixels`), RSI audit & publish |
| `sekilive-live2d` | Live2D Cubism 5.3 rigging, physics, 9-grid QA (≥ 80), `.cmo3`/`.can3`/`.moc3` & WebM Alpha / MP4 / GIF delivery |
| `sekilive-spine` | Spine 4.2 PSD sync, ground-aligned Auto-Rig, IK & weights, 8-phase audit (0 penetration / 0 warnings), bundle & video export |

Install all 4 skills into `~/.agents/skills/` with one idempotent command (only links `sekilive*` entries and leaves unrelated skills untouched):

```bash
just install-skills
```

- **Zero built-in LLM required**: External agents connect directly to `http://127.0.0.1:10800/mcp` and operate live editors through `project_create` / `project_call` / `job_wait`.
- **Auto-detected `/v1beta/interactions`**: When a native Gemini Interactions image endpoint is configured, `decompose_auto_pipeline(backend="auto")` automatically routes multi-layer transparent RGBA decomposition through `POST /v1beta/interactions` with strict PNG, alpha, and checkerboard gates.

---

## Quick Start (Development & Self-Hosted Server)

### Prerequisites

- [Bun](https://bun.sh/) (v1.4+)
- [just](https://github.com/casey/just)
- `curl` and `unzip` (static `ffmpeg` / `ffprobe` binaries are downloaded automatically into `./bin/` by `just ffmpeg-install`)

### Run Locally (Self-Hosted Server Mode)

```bash
git clone https://github.com/rayz2099/sekilive.git
cd sekilive

# 1. Install dependencies, fetch static ffmpeg/ffprobe, and build frontend assets
just install

# 2. Create your private runtime config (never committed)
cp config.example.yaml config.yaml
# Edit config.yaml with your API keys (or omit `provider` for external /mcp mode)

# 3. Start the unified dual-editor workbench server
just dev
```

Self-hosted server mode supports **multi-user account isolation** via `users:` in `config.yaml`. When `users` is omitted, the default login is **`ray` / `ray`** — change it immediately for any shared or LAN deployment.

### Desktop Development & Packaging

```bash
# Launch Electron desktop shell with full auto hot-reload
just desktop-dev

# Build macOS arm64 standalone runtime pack (env-v1)
just pack-env-mac

# Build macOS arm64 lightweight desktop installer (.dmg + .zip)
just pack-desktop-mac
```

- **Automated Releases (GitHub Actions)**:
  - Pushing a `v*` tag (e.g. `v0.0.10`) triggers [`.github/workflows/release.yml`](./.github/workflows/release.yml) to build and publish **macOS arm64** and **Windows x64** Lite App installers with `SHA256SUMS.txt`.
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
