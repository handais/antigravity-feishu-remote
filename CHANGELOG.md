# Changelog / 更新日志

All notable changes to **Feishu Remote (飞书远程控制)** are documented in this file.

---

## [Unreleased]

---

## [1.3.1] - 2026-12-24

### Added / 新增
- **Style 1 Native `<text_tag>` Pill Footers (`card-primitives.mjs`, `task-runner.mjs`)**: Compact native pill tags for status, context size, quota alerts, duration (`Xm Ys`), and tool count with cleaner metadata lines and HTML-safe escaping.
- **Model & Reasoning Effort Decoupling (`/models`, `bridge-helpers.mjs`)**: Folds CLI effort-suffixed model entries into concise base models so all available model families (Gemini Neon/Carbon/Helium/Hydrogen, Orchestrator, Claude Opus/Sonnet, GPT) display cleanly without truncation.
- **Schedule & Multi-Step Streaming UX (`task-runner.mjs`, `agy-session-pool.mjs`, `command-boards.mjs`)**:
  - Inserts clean horizontal timestamp dividers (`🕒 HH:MM 进展更新`) across long-gap multi-step wakeups; renders friendly `⏰ 等待定时唤醒（已等 Xm Ys）` heartbeats and active `schedule` status items; defers turn timeout while an active `schedule` is pending; adds parallel new-topic guidance on queued cards.
  - Expanded natural-language async watch routing (`NATURAL_ASYNC_RE`) and unified compact `Xm Ys` duration formatting across `/status`, `/ps`, `/queue`, and schedule boards.
- **Golden Replay & Card Quality Audit Suite (`tests/card-audit-replay.test.mjs`)**: Replays realistic tool payloads and 23-line `agy models` output across all major Feishu cards to block `[object Object]`, `undefined`/`NaN`, raw `>=60s` seconds, and overcrowded mobile button rows.

### Fixed & Improved / 修复与优化
- **Tool Summary Cleanliness (`agy-runner.mjs`, `command-boards.mjs`)**: Fixed `call_mcp_tool` nested object / JSON-stringified `Arguments` showing `[object Object]`; prioritizes `toolSummary`, `update_steps` progress, and `ask_question` prompts while suppressing noisy control flags (`format`, `action_speed`, `observe`, etc.).
- **Caching & Reliability (`agy-runner.mjs`, `desktop-sessions.mjs`, `agy-acp-client.mjs`, `security.mjs`, `slash-commands.mjs`)**: Added 24h Stale-While-Revalidate cache for `listAgyModels`, inode+mtime `TURNS_CACHE` for desktop session transcripts, ACP `session/load` fallback, artifact path allowlist in `security.mjs`, and compact 3-column button rows in `/status`.

---

## [1.3.0] - 2026-12-19

### Added / 新增
- **Official `agy acp --stdio` Single-Process Hybrid Engine (`agy-acp-client.mjs`, `/engine`)**
  - Defaults to a single persistent `agy acp --stdio` process shared across all Feishu chats & topic threads (cutting memory by ~60–75% vs multi-process pools), with 4–6 ms zero-restart hot-switching for `/mode`, `/model`, and `/effort`, startup pre-warming (`prewarm()` + instant `/model` cache seeding), and automatic seamless fallback to `stream-json` for older binaries or async workflows (`/swarm`, `/schedule`, natural-language timers/subagents, or mid-turn async tool handoff).
  - Native ACP `session/request_permission` interactive Feishu cards with zero-polling in-memory resolution and automatic card expiry patching (`⏱️ 工具授权请求已超时`); `full` mode auto-approves non-risky calls in <1 ms.
  - Native ACP multimodal prompt blocks (`image` / `audio`, capped at 3.5 MiB per file / 12 MiB total) eliminating the extra `read_file` LLM round-trip for screenshots and voice notes.
  - Added `/engine [acp|stream-json]` command and live engine/session telemetry in `/status`.
- **Official CLI Alignments & Gemini Helium Support**
  - Switched `/compact` to official Antigravity native Checkpoint compaction (`agy acp` / `agy -p "/compact"`), preserving `conversationId` in-place with automatic `plan`-mode safeguard.
  - Added `🗑️ 清理旧会话` in `/ops` backed by official `agy conversations clean --older-than 30d --keep-recent 20` (`--dry-run` preview + confirmation).
  - Added background `agy plugin list --json` sync to filter disabled plugin skills from `/` menus without slowing down the 7.5 ms local scanner.
  - Added first-class `Gemini Helium` (`gemini-helium` / `low|medium|high|xhigh`) support in `/model` quick buttons, ACP model-suffix-to-`thought_level` mapping, and `/usage` quota group matching.

### Changed / 优化
- **Cross-Platform Polyglot Hook Pre-Filters (`run-bridge-hook.cmd`, `run-stop-hook.cmd`)**: cut desktop `PreToolUse` no-op hook latency from ~81 ms to ~3.6 ms and mobile `Stop` no-op latency from ~74 ms to ~3.1 ms across macOS, Linux, and Windows.
- **Network & CardKit Stream Hardening (`feishu-api.mjs`, `cardkit-stream.mjs`, `bridge-daemon.mjs`)**: added 1x transient TLS/network disconnect retry, automatic `patchCard` fallback on CardKit `code=300308`, single-line Axios error logging, and tighter 2 MB daemon log pruning.

---

## [1.2.0] - 2026-12-04

### Added / 新增
- **Account Quota Usage (`/usage` / `/quota`) & Low-Quota Footer Alerts (`agy-usage.mjs`)**
  - View 5-hour and weekly remaining quota plus reset countdown per model group (`Gemini Models`, `Claude and GPT models`) via `/usage`, `/quota`, `/status`, Settings, or Bot Menu (`menu_usage`), backed by a 5-minute in-memory async cache with request deduplication and failure backoff.
  - Keeps turn footers clean when healthy and automatically appends a concise footer warning (`⚠️` ≤ 20%, `🚨` ≤ 5%) and `📊 查看额度` button only when the active model group's quota is low.
- **`ask_question` Interactive Card Bridge & Desktop 1-Tap Answer (`pre-tool-ask-question.mjs`, `ask-question-bridge.mjs`)**
  - Added `feishu-ask-question-bridge` `PreToolUse` hook to render single/multi-select Feishu interactive cards for bridge-spawned `ask_question` prompts.
  - Added 1-tap `desktop_ask_answer` takeover buttons on desktop `Stop` notification cards when a desktop session pauses on `ask_question`.
- **In-Chat & CLI Safe Self-Upgrade (`/update`, `plugin-update.mjs`)**
  - Check GitHub Releases / `origin/main` updates and run backup-snapshot → fast-forward merge → dependency sync → preflight check → safe restart with automatic rollback on failure (`cli.mjs check-update` / `update`, Settings `⬆️ 检查更新`).
- **Command Dashboards, Persistent Workflow Sessions & MCP Topic Routing (`agy-session-pool.mjs`, `command-boards.mjs`)**
  - Dedicated interactive dashboards for `/goal`, `/swarm` / `/teamwork`, `/schedule`, and `/plan` / `/grill-me`, plus `buildNewSessionCard` summary cards on `/new` and `menu_new`, `/goal` automatic unlimited `full` escalation, `/timeout` settings sub-page, and MCP active topic-thread auto-routing.
  - Persistent open-stdin `agy` session pool for long-running workflows and unsolicited background wakeups, plus per-chat timeout isolation and callback `threadRootId` self-routing across daemon restarts.
- **Security, Guardrails & CLI Hardening**
  - Added `--app-secret-stdin` (with TTY check) / `FEISHU_APP_SECRET` setup support, advisory file locks (`withFileLock`) around `updateState` / `updateConfig` (including `cli.mjs setup`) and `stop-notify` dedup state, sensitive file enforcement in `sendLocalMedia()` (blocking `~/.gemini/`, `~/.config/gcloud/`, `~/.git-credentials`, histories, `*.p8`/`*.kdbx`), external doc/task prompt-injection framing, `write_file`/`edit_file` path protection in `PreToolUse`, and `0600` daemon log permission enforcement.

### Changed / 优化
- Changed default `security.autoBindFirstUser` to `false` (fail-closed unless `--allow-open-id` or `--auto-bind true` is configured).
- Excluded README marketing media (`keynote-demo.gif`, banner SVGs) and local config/DB artifacts from `cli.mjs pack`, shrinking shareable plugin archives by ~97%.
- Batched SQLite metadata lookups in `mobile-handoff.mjs`, switched Feishu media downloads to temp-file streaming with collision-safe suffixes, made `turn_send_file` and slow card actions asynchronous (with error-card fallback) to avoid Feishu's 3-second callback timeout, skipped redundant `updateState` writes on non-expired slash commands, and pinned CI action commit SHAs.
- Improved README GEO/SEO structure, added companion `antigravity-mac-control` cross-reference, and removed the redundant `reset_frequent_actions` button from Settings.

### Fixed / 修复
- Auto-recovered from stale `conversation not found` errors (`agy 1.5.20+`) and added `agy 1.5.21` headless auto-denied permission diagnosis with mode-switch recovery buttons.
- Filtered Feishu CardKit 2.0 client-upgrade fallback placeholder text in `extractInteractiveCardText()` when quoting interactive cards.
- Used plain title and summary on desktop takeover topic root cards.
- Deferred `DONE` reactions until background subagent/workflow sessions actually complete (`Typing` while active -> `🔄 后台协作新进展（进行中）` -> `✅ 后台协作新进展（已完成）` + swap `Typing` to `DONE`), preventing member status checks or dispatch completion from suppressing final notifications.
- Fixed `asyncTurn` vs `runTurn` collisions, orphaned detached `agy` exit cleanup, temp-`full` expiry persistent session release, desktop takeover state reset, slash-command newline preservation, `defaultReceiveId` group `oc_...` `open_id` assumptions, Windows `cmd.exe` parameter & OAuth URL `&` handling, `getBotOpenId()` fail-open group mentions, empty fenced-block chunking, and skills pagination/prefix filtering.

---

## [1.1.0] - 2026-11-27

### Added / 新增
- **高危命令飞书卡片审批 (`/guard on|off`) & 安全加固**
  - Added `PreToolUse` hook approval (`pre-tool-approval.mjs`) for high-risk shell commands via interactive Feishu cards with configurable timeout and fail-closed defaults.
  - Hardened security across MCP target allowlists, Fail-Closed operator checks when `allowedOpenIds` is empty, sensitive path/diff filtering, bridge child stop/restart guards, and symlink path deduplication.
- **新版分组控制面板 & 本地技能入口**
  - Redesigned the Control Panel into clear sections with dynamic `⭐ 常用操作` (top-4 recency-weighted frequent actions) and a dedicated `🛠️ 设置` sub-page (`guard_toggle`, desktop notify mode, scope check, `safe_restart`, rollback snapshots, and reset frequent actions).
  - Added `/` / `/skills` command & local Skills browser (`menu_commands`) with one-tap `/compact` and `/agy <raw>` passthrough.
- **跨话题 / 跨窗口「最近会话」聚合 (`collectFeishuSessions`)**
  - `/sessions [all|here]` now aggregates recent sessions across private chats and topic threads with source tags (`[本话题]` / `[本窗口]` / `[私聊]` / `[话题]`), remembers the active view scope, and syncs working directory (`cwd`) automatically on cross-chat `/use`.
- **守护进程日志本地时间戳**
  - Added local wall-clock timestamps (`YYYY-MM-DD HH:mm:ss.SSS±HH:MM`) to all `bridge-daemon` logs (`formatLocalTimestamp` / `installTimestampedConsole`) and unified `lark-event` stderr logging.
- **模块化重构 & 自动化单测**
  - Split card builders and action handlers into focused modules (`scripts/lib/actions/*.mjs`) and added 38 automated unit tests across `tests/*.test.mjs`.

### Changed / 优化
- Shortened Control Panel button labels for cleaner mobile layout:
  - `浏览目录` → `切换目录`
  - `系统与设置` → `设置`
  - `⚡ 临时全权30m` → `⚡ 30m全权` (active countdown displays `⚡ 全权剩XXm`)
  - `命令与技能` → `命令`
- Documentation improvements: clarified Windows paths and platform test status (`macOS` verified vs `Linux`/`Windows` CI smoke-tested), refined the AI quickstart SOP order, and acknowledged the LINUX DO community.

### Fixed / 修复
- Kept `withTimeout` timer ref'd on Node 22 and fixed Homebrew Cellar prefix matching on macOS (`resolveStableNodeBin`).
- Passed `pluginRoot` as `cwd` in preflight checks (`cli.mjs check`) so isolated import checks resolve dependencies reliably.

---

## [1.0.0] - 2026-11-25

### Added / 新增
- Initial public release of **Feishu Remote (飞书远程控制)** for Antigravity:
  - WebSocket long-connection bridge (`bridge-daemon.mjs`, no public IP or webhook required).
  - CardKit 2.0 typewriter streaming with automatic `patchCard` fallback, smart chunking, and per-chat FIFO queuing.
  - Topic group concurrency (`chatId#threadRootId`), inbound/outbound media, quoted reply context, and automatic Feishu Docx/Wiki link reading.
  - Built-in MCP server (`feishu-remote-tools`) for proactive messages/cards/files, Docx read/write, Task Center v2 OAuth, and mobile-to-desktop session sync.
  - Desktop `Stop` notification hook (`stop-notify.mjs`) with 3-mode away detection and dual-track topic/P2P takeover.
  - Cross-platform support (macOS `launchd`, Linux `systemd --user`, native Windows) and GitHub Actions CI across `ubuntu-latest`, `windows-latest`, and `macos-latest`.
