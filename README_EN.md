<div align="center">

<img src="./assets/hero-banner.svg" alt="Feishu Remote Banner" width="100%" />

<br />

[![CI](https://github.com/handais/antigravity-feishu-remote/actions/workflows/ci.yml/badge.svg)](https://github.com/handais/antigravity-feishu-remote/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/handais/antigravity-feishu-remote)](https://github.com/handais/antigravity-feishu-remote/releases)
[![Node](https://img.shields.io/badge/node-%3E%3D22.5.0-brightgreen)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)

**English** · [简体中文 (README.md)](./README.md) · [Changelog](./CHANGELOG.md)

</div>

# Antigravity Feishu Remote — Feishu / Lark Remote Control & MCP Plugin for Google Antigravity

Control your local **Google Antigravity (`agy`)** CLI and Desktop IDE directly from **Feishu** or **Lark** (mobile or desktop) over a **WebSocket long connection**—no public IP, reverse proxy, FRP tunnel, or webhook server required. Designed for remote AI coding and agent orchestration on the go, it bundles **CardKit 2.0** typewriter streaming, Topic Group parallel threads, `/guard` high-risk command approval, **bidirectional Desktop ⇄ Mobile session handoff** (`/desktop`, `/handoff`, `feishu_read_mobile_session`), **safe in-chat self-updates & mobile self-iteration** (`/update`, `/reload`, snapshot `/rollback`), an official **Feishu MCP Server** (`tools`), and a `Stop` completion notification hook. Pair it with [**`antigravity-mac-control` v2.0**](https://github.com/handais/antigravity-mac-control) to automate native macOS desktop apps in the background (zero cursor hijack) and send screenshots straight back to Feishu.

---

## Keynote Preview

<div align="center">
  <img src="./assets/keynote-demo.gif" alt="Feishu Remote Keynote Demo" width="100%" />
  <br />
  <sub>01 Highlights → 02 CardKit 2.0 Live Streaming → 03 Multi-Topic &amp; Control Panel → 04 <code>/guard</code> Command Approval → 05 Session Handoff &amp; Mobile Self-Iteration</sub>
</div>

---

## Architecture & Security Model

<div align="center">
  <img src="./assets/architecture-flow.svg" alt="Feishu Remote Architecture" width="100%" />
</div>

---

## Security & Privacy Model

- **Strict Secret Isolation**: Personal `appId`, `appSecret`, `allowedOpenIds`, and runtime state are stored exclusively outside the plugin directory at `~/.config/antigravity-feishu/` (Windows: `%USERPROFILE%\.config\antigravity-feishu\`; POSIX mode `0700` dir / `0600` files). The plugin repository and packaged `.zip` never contain credentials or personal identifiers.
- **Owner Allowlist**: By default, `autoBindFirstUser` locks the bot to the very first private-chat sender's `open_id` (or you can pre-bind via `--allow-open-id`). Unauthorized users are blocked immediately.
- **Secret Masking**: `cli.mjs status`, `cli.mjs setup`, and the `feishu_bridge_status` MCP tool always mask `appSecret` before output.
- **Scoped Permissions & Auto-Revert**: Supports `accept-edits`, `plan`, `auto`, `default`, and `full` execution modes, plus temporary full-permission grants (`/mode full 30m`) that automatically revert to a safe mode upon expiry.
- **Loop Prevention**: Child sessions spawned by the bridge receive `FEISHU_REMOTE_BRIDGE_CHILD=1`, so the `Stop` hook automatically skips them to prevent notification loops.
- **Proxy Isolation**: Strips local `http_proxy` / `https_proxy` / `all_proxy` env vars for Feishu WebSocket/REST traffic (to avoid `socks5://` breakage) while passing `config.agy.proxy` only to spawned `agy` subprocesses.

---

## Installation

### Prerequisites

- **Node.js `>= 22.5.0`** (required for built-in `node:sqlite` used by `/desktop` session indexing)
- **Antigravity CLI (`agy`)** installed and authenticated
- **OS Support**: macOS (`launchd`), Linux (`systemd --user`), native Windows (detached PID daemon + `GetLastInputInfo` idle probe), and WSL2
- **Plugin Directory**: `~/.gemini/config/plugins/feishu-remote` on macOS/Linux, or `%USERPROFILE%\.gemini\config\plugins\feishu-remote` (`$HOME\.gemini\config\plugins\feishu-remote` in PowerShell) on Windows

> [!NOTE]
> **Platform Support Status**
> - **macOS (Primary / Daily-Driven)**: Actively developed and end-to-end verified on real macOS hardware (`launchd` persistence, `/desktop` takeover, and idle detection).
> - **Linux / Native Windows (Experimental)**: Cross-platform adapted and verified in GitHub Actions CI across `ubuntu-latest`, `windows-latest`, and `macos-latest`, **not yet end-to-end verified by the author on physical Linux or Windows machines**. Issues and PRs with `cli.mjs status` / `cli.mjs logs` output are very welcome.

### Option A — Install via Antigravity CLI (Recommended)

```bash
agy plugin install https://github.com/handais/antigravity-feishu-remote
```

Then install runtime Node dependencies inside the installed plugin folder (`~/.gemini/config/plugins/feishu-remote/` on macOS/Linux, `$HOME\.gemini\config\plugins\feishu-remote\` on Windows PowerShell, or your workspace `.agents/plugins/` folder):

```bash
# macOS / Linux
cd ~/.gemini/config/plugins/feishu-remote && npm install --omit=dev
```
```powershell
# Windows (PowerShell)
Set-Location "$HOME\.gemini\config\plugins\feishu-remote"; npm install --omit=dev
```

### Option B — Manual Git Clone

```bash
# macOS / Linux
mkdir -p ~/.gemini/config/plugins
git clone https://github.com/handais/antigravity-feishu-remote.git ~/.gemini/config/plugins/feishu-remote
cd ~/.gemini/config/plugins/feishu-remote && npm install --omit=dev
```
```powershell
# Windows (PowerShell)
New-Item -ItemType Directory -Force "$HOME\.gemini\config\plugins" | Out-Null
git clone https://github.com/handais/antigravity-feishu-remote.git "$HOME\.gemini\config\plugins\feishu-remote"
Set-Location "$HOME\.gemini\config\plugins\feishu-remote"; npm install --omit=dev
```

### Option C — Agent Quickstart

Paste this prompt into Antigravity (or another coding agent with terminal/browser access; note that runtime execution requires `agy` CLI installed and logged in locally):

```text
Please install and set up the Feishu Remote plugin from:
https://github.com/handais/antigravity-feishu-remote
Follow README_EN.md: install into the global Antigravity plugin directory (~/.gemini/config/plugins/feishu-remote on macOS/Linux, or %USERPROFILE%\.gemini\config\plugins\feishu-remote on Windows—use PowerShell syntax on Windows and never pass unexpanded ~ or `mkdir -p` in Windows shells). Run npm install --omit=dev, scripts/cli.mjs check, and scripts/smoke-test.mjs, then help me configure Feishu/Lark credentials via scripts/cli.mjs setup (--cwd ~) and start the daemon before configuring WebSocket events/callbacks. Run scripts/cli.mjs scopes only after publishing the Feishu app version, never write appSecret inside the plugin directory or echo it in replies, and remind Windows users to re-run cli.mjs start after reboot (detached PID mode).
```

---

## Feishu / Lark Open Platform Setup Checklist

1. Open [Feishu Open Platform](https://open.feishu.cn/app) (or [Lark Developer Console](https://open.larksuite.com/app) if using `--domain lark`) and create an **Enterprise Self-built App**.
2. Enable **Bot** under **App Capabilities**.
3. Under **Permissions**, batch-import the following tenant scopes JSON:
   ```json
   {
     "scopes": {
       "tenant": [
         "im:message",
         "im:message:send_as_bot",
         "im:message.p2p_msg:readonly",
         "im:message.group_at_msg:readonly",
         "im:message:readonly",
         "im:resource",
         "im:message.reactions:write_only",
         "im:message.reactions:read",
         "cardkit:card:write",
         "cardkit:card:read",
         "docx:document",
         "docs:permission.member:create",
         "docx:document:readonly",
         "docx:document:write_only",
         "docx:document.block:convert",
         "wiki:node:read"
       ]
     }
   }
   ```
   *(Optional: add `im:message.group_msg` if you plan to use `--group-policy all` in a private topic group without `@mention`.)*
4. Configure credentials locally and start the daemon first (so Feishu sees an active WebSocket client when enabling long connection):
   ```bash
   node ~/.gemini/config/plugins/feishu-remote/scripts/cli.mjs setup \
     --app-id "<APP_ID>" \
     --app-secret-stdin \
     --allow-open-id "<YOUR_OPEN_ID>" \
     --domain feishu \
     --cwd "$HOME" \
     --mode accept-edits \
     --notify-mode away

   node ~/.gemini/config/plugins/feishu-remote/scripts/cli.mjs start
   node ~/.gemini/config/plugins/feishu-remote/scripts/cli.mjs status
   ```
   *(Use `--domain lark` for international Lark workspaces. For backwards compatibility, `--auto-bind true` can opt in to first-P2P auto-binding; by default `autoBindFirstUser` is `false` / fail-closed unless `--allow-open-id` is set.)*
5. Under **Events & Callbacks**:
   - **Events**: Select **Receive events via persistent connection (WebSocket)** and subscribe to `im.message.receive_v1` and `application.bot.menu_v6`.
   - **Callbacks**: Select **Receive callbacks via persistent connection (WebSocket)** and subscribe to `card.action.trigger`.
6. *(Optional)* Under **Bot Custom Menu**, add menu buttons pushing event keys `menu_panel`, `menu_commands`, `menu_new`, `menu_stop` (also supports `menu_skills`, `menu_dirs`, `menu_effort`, `menu_git`, `menu_scopes`, `menu_queue`, `menu_mode_temp_full`, `menu_ops`, `menu_reload`, `menu_sessions`, `menu_models`, `menu_usage`, `menu_mode_full`, `menu_goal`, `menu_swarm`, `menu_schedule`, `menu_plan`, `menu_help`).
7. Under **Version Management & Release**, create and publish a version (can be scoped to yourself or test users).
8. Message your bot once in private chat (e.g. `hi` or `/help`) to verify the welcome/control panel.

---

## CLI Reference (`scripts/cli.mjs`)

| Command | Description |
| :--- | :--- |
| `setup` | Save Feishu/Lark credentials (`--app-secret-stdin` or `FEISHU_APP_SECRET` recommended), proxy, allowlist (`--allow-open-id`), default cwd/mode/model/effort, and notify mode to `~/.config/antigravity-feishu/config.json` |
| `auth` | Authorize Feishu User OAuth for Task v2 (`--status\|--logout\|--url\|--no-browser`) |
| `start` / `stop` / `restart` | Manage background daemon (`launchd` / `systemd --user` / Windows PID) |
| `check` | Two-stage syntax (`node --check`) and ESM import/export verification |
| `safe-restart` | Run `check`, save a snapshot, and restart only if validation passes |
| `snapshot` / `backups` / `rollback` | Manage deduplicated code snapshots in `~/.config/antigravity-feishu/backups/` (max 5) |
| `check-update` / `update` | Check GitHub Releases & `origin/main` updates and safely backup, fast-forward pull, preflight-check, and restart |
| `status` / `logs [--lines N]` | Inspect daemon status, masked config, and stdout/stderr logs |
| `test-send [--panel\|--dirs]` | Send a test or interactive control card to the bound user |
| `send-file <path> [--as-file]` | Upload and send a local image or file to Feishu/Lark (sensitive paths blocked) |
| `scopes` | Query Feishu Open Platform scope grant status |
| `read-doc` / `write-doc` | Read (including comments) or create/append Feishu Docx/Wiki documents |
| `tasks` / `task-create` / `task-done` | Manage Feishu Task v2 tasks via User OAuth (`cli.mjs auth`) |
| `desktop [--query kw]` | Read-only scan & FTS5 search of local CLI and Desktop conversations |
| `handoff [--conv <id>\|--copy cli\|desktop]` | Inspect or copy mobile session handoff snippets & resume commands |
| `pack [--out path.zip]` | Build a lean shareable `.zip` (excludes `node_modules`, `.git`, tests, README marketing GIF/banners, logs/envs/dbs/zips, and all user credentials) |

Run verification locally at any time:

```bash
node ~/.gemini/config/plugins/feishu-remote/scripts/cli.mjs check
node ~/.gemini/config/plugins/feishu-remote/scripts/smoke-test.mjs
```

---

## Feishu Chat Commands

- **Control & Navigation**: `/panel` (interactive control panel), `/dirs [-a]` (browse/pin directories, toggle hidden dot-directories), `/cd <path|keyword>`, `/add-dir [path|rm <path>|clear]` (attach extra `--add-dir` workspace directories), `/pin`, `/` or `/skills` (built-in `agy` commands, command boards & local skills), `/status`, `/help`
- **Command Dashboards**: `/goal`, `/swarm` / `/teamwork`, `/schedule`, `/plan` / `/grill-me` (open dedicated launch, live team/step telemetry, cron preset, and plan-approval dashboards when invoked without arguments)
- **Execution Controls**: `/engine [acp|stream-json]` (default single-process `agy acp --stdio` engine with 4 ms hot mode/model/effort switching, native multimodal inline blocks & zero-polling permission cards, auto-routing async workflows to `stream-json`), `/mode [accept-edits|plan|auto|full|default|full 30m]`, `/model [id|default]`, `/usage [refresh]` (`/quota` — check 5h/weekly account quota & reset countdown with low-quota footer alerts), `/effort [none|low|medium|high|xhigh|max|default]`, `/timeout [minutes|0]`, `/guard [on|off]`, `/queue`, `/stop`
- **Sessions & Handoff**: `/new`, `/compact` (official Antigravity native Checkpoint compaction in-place), `/sessions [all|here]`, `/use <index|id>`, `/desktop [keyword]` (`/pc` — preview & take over local CLI/Desktop sessions), `/topic [set|clear]`, `/unlink`, `/handoff [cli|desktop]` (`/back`)
- **Files, Docs & Ops**: `/send <path> [--file]` (sensitive paths blocked), `/doc ...`, `/tasks` (`/todo`), `/git`, `/scopes`, `/notify [on|away [min]|off]`, `/update`, `/ops` (includes snapshot/rollback and 1-tap `🧹 磁盘瘦身` / `🗑️ 清理旧会话` via `agy conversations compact / clean`), `/check`, `/reload`, `/snapshot`, `/rollback`

---

## Bundled Plugin Components

- **MCP Server (`mcp_config.json` -> `tools`)**:
  - `feishu_send_message` — send text to Feishu/Lark
  - `feishu_send_card` — send interactive markdown cards
  - `feishu_send_file` — upload and send local images/files
  - `feishu_read_doc` / `feishu_write_doc` — read (including inline/whole comments) or create/append Docx & Wiki pages
  - `feishu_list_tasks` / `feishu_create_task` / `feishu_complete_task` — list, create, and complete Feishu Task v2 tasks via User OAuth (`cli.mjs auth`)
  - `feishu_bridge_status` / `feishu_manage_bridge` — inspect masked config and start/stop/restart/read daemon logs
  - `feishu_list_mobile_sessions` / `feishu_read_mobile_session` — sync recent mobile Feishu CLI transcripts and modified files back to Desktop App
- **Lifecycle Hooks (`hooks.json`)**:
  - `feishu-stop-notify` (`Stop`): fires when local desktop/CLI Antigravity sessions finish, sending a completion card with **Take Over Session**, **Switch Directory**, and 1-tap `desktop_ask_answer` takeover buttons when paused on `ask_question` (respecting `on` / `away` / `off` notify modes and skipping child sessions).
  - `feishu-risky-command-guard` (`PreToolUse` on `run_command`, `write_file`, `edit_file`): evaluates risky shell commands or writes targeting sensitive directories in bridge-spawned runs, sending a fail-closed Feishu approval card when enabled (`/guard on|off`).
  - `feishu-ask-question-bridge` (`PreToolUse` on `ask_question`): renders single/multi-select Feishu interactive cards for `ask_question` prompts in bridge-spawned runs and forwards the user's selection back to Antigravity.
- **Skill (`skills/feishu-remote/SKILL.md`)** & **Rules (`rules/AGENTS.md`)**:
  - Guides Antigravity on setup, troubleshooting, packaging, and strict credential isolation.

---

## Packaging & Sharing

```bash
node ~/.gemini/config/plugins/feishu-remote/scripts/cli.mjs pack --out ~/Desktop/feishu-remote-plugin.zip
```

The generated archive excludes `node_modules`, `.git`, and `~/.config/antigravity-feishu/`, so it contains zero personal credentials.

## Companion Plugin: `mac-control` v2.0

Need to drive native macOS desktop apps from Feishu/Lark on your phone without disturbing local desktop work? Pair `feishu-remote` with [**`antigravity-mac-control` v2.0**](https://github.com/handais/antigravity-mac-control):

1. Send a desktop instruction from mobile Feishu (e.g., *"Reload my Obsidian plugin, click the new button, and send me a screenshot"*);
2. Local Antigravity runs native app CLIs or `mac-control` v2.0's **native Swift background engine** (~94ms `ScreenCaptureKit` capture even for occluded windows, zero-focus `AXUIElement` actions, `CGEvent.postToPid` background input, `batch` execution, and quiet Swift HUD);
3. `feishu-remote`'s `feishu_send_file` MCP tool delivers the captured Retina screenshot straight back to your phone.

---

## Comparison: Why `antigravity-feishu-remote`?

| Dimension | SSH / FRP Tunnel | Plain Webhook Bot | **`antigravity-feishu-remote`** |
|---|---|---|---|
| **Public IP / Reverse Proxy** | Requires VPS or tunnel setup | Requires public HTTPS endpoint | **None required** (outbound Feishu/Lark WebSocket) |
| **Mobile UX** | Typing CLI commands on a phone screen | Static text notifications only | **Live CardKit 2.0 streaming cards** & tap-to-run buttons |
| **Concurrency & Threading** | Manual `tmux` panes | Messages collide in one chat | **Per-thread Topic Group isolation** (up to 4 concurrent runs) |
| **Desktop ⇄ Mobile Handoff** | No push from desktop sessions | One-way alerts only | Auto idle-aware alerts + **1-tap takeover** & `/handoff` sync |
| **Security Guardrails** | Full shell exposure | Secrets mixed in project files | **Fail-closed `/guard` card approval** & isolated `0600` credentials |
| **Updates & Recovery** | Manual SSH pull & restart | No built-in rollback | **In-chat `/update` / Settings check**, snapshot & auto-rollback |

---

## FAQ

### How does `antigravity-feishu-remote` differ from Google Antigravity's built-in browser Remote Control?

Antigravity's built-in Remote Control connects through `antigravity.google.com` in a web browser, whereas `antigravity-feishu-remote` embeds your local `agy` workflow directly inside **Feishu / Lark**:
- **Topic-thread concurrency & CardKit 2.0**: Run isolated tasks per Topic Group thread with live streaming cards, Diff buttons, and `/ps` live monitoring;
- **Enterprise Feishu/Lark tools**: Read and write Feishu Docx/comments and Task v2 natively inside the same chat;
- **Proactive away alerts & `/guard`**: Automatically push desktop completions when you step away (`--notify-mode away`), block risky shell commands with fail-closed mobile approval cards, and pair with `antigravity-mac-control` v2.0 for background macOS app automation.

### How do I remotely control Google Antigravity from Feishu or Lark without a public IP?

Create a Feishu/Lark custom app with **Persistent Connection (WebSocket)** enabled for events and card callbacks, then configure and start the local daemon with `cli.mjs setup` and `cli.mjs start`. Because the bridge initiates outbound WebSocket connections, no public IP, domain, or FRP tunnel is needed.

### Which operating systems are supported?

**macOS is the primary daily-driven platform** (full `launchd` persistence, `/desktop` session indexing, and idle detection). **Linux (`systemd --user`) and native Windows (including `GetLastInputInfo` idle probe & WSL2)** are cross-platform adapted and verified in 3-OS GitHub Actions CI.

### Does sharing the plugin leak my Feishu App Secret or chat history?

**No.** Credentials (`config.json`), session state (`state.json`), OAuth tokens (`user-auth.json`), logs, and snapshots reside strictly in `~/.config/antigravity-feishu/` (`0700`/`0600`). Running `cli.mjs pack` generates a clean shareable `.zip` with zero personal secrets.

### How does `/guard` prevent accidental destructive shell commands from mobile?

When `feishu-risky-command-guard` (`PreToolUse`) is enabled, destructive patterns such as `rm -rf`, `git push --force`, `sudo`, or `curl | sh` pause execution and send an interactive Feishu approval card with a fail-closed timeout.

---

## Acknowledgments

Thanks to the [LINUX DO](https://linux.do) community for support and discussions.

## License

[MIT](./LICENSE)
