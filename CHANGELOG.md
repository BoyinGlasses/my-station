# Changelog

All notable changes to **My Station** are documented here.

## [1.0.0] - 2026-12-04

### Standardized 4-Harness AI Office (Web v1.0)
- **Focused on 4 supported harnesses:** Claude Code, Codex, OpenCode, and Antigravity (removed ZCode across CLI, server, Web UI, tests, and docs).
- **Standalone Brand & Packaging:** Published as `my-station` (`bin: my-station`, data dir `~/.my-station`, service IDs `com.my-station` / `my-station.service` / `My Station.vbs`), with full backwards-compatible fallback for `OFFICE_*` environment variables and automatic migration of legacy `my-office` hooks/plugins.
- **1-Command Setup & Offline Doctor:** Added `my-station install --all`, `my-station doctor --all`, offline `doctor --agent <x>`, and safe per-agent `uninstall` that preserves shared services while other harness bridges remain installed.

### Core RPC, Approvals & Security Fixes
- **No more Alt-Tab auto-decline:** Headless RPC (`Codex`, `OpenCode`, `Antigravity`) and `claude -p` approval/question cards stay pending up to 10 minutes across tab blurs and `macApprove=false`, hiding misleading "Answer in IDE" actions on headless runs.
- **Windows/Linux Phone Away-Mode:** Enabled phone hold mode without macOS HID idle checks, plus 600s `--wait` and `async: true` for Codex hooks.
- **Windows Pipe Close & Runtime Timeouts:** Fixed `createAgentRpc.close()` hanging permanently when grandchild processes inherit stdio handles on Windows; enforced configurable max-runtime timeouts on RPC and `claude -p` runs.
- **Security & Tool Normalization:** Closed `dangerKey` bypasses for Claude `PowerShell`, Codex `write_stdin`, PowerShell recursive delete aliases (`rd -r`, `del -r`, `ri -r`), Antigravity 2.0 tools (`read_file`, `edit_file`, `write_file`, `list_dir`, `Path`, `mcp_*`), and wrapped shell commands in test runner detection.
- **ACP Subagent & Variant Support:** Forwarded child subagent `session/request_permission` requests, accepted `allow`/`reject` option kinds, and stripped OpenCode `#variant` on legacy `session/set_model`.

### Per-Harness Fixes
- **Claude Code:** Auto-fork open Windows/Terminal sessions (`--resume --fork-session`), safe Windows `shareWithMain` NTFS hardlink/copy fallback (never deletes secondary `settings.json` on `EPERM`), `--add-dir` for task images + 24h auto-pruning, `Stop`/`StopFailure` hooks in `bgSettings`, Named Pipe flush in `steer.mjs`, `auto-resume` spawn error/windowsHide guards, and `--port` forwarding for `status-line.mjs`.
- **Codex:** Separated `phase: 'commentary'` from `final_answer`, tracked `item/started` and all item types (`fileChange`, `mcpToolCall`, `webSearch`, `collabAgentToolCall`), deduplicated hook vs RPC permission cards, preserved `readCodexHistory` on forked branches, and fixed Windows quoted `codex.exe` process detection + unique atomic tmp files.
- **OpenCode:** Fixed Windows discovery falling through broken PATH shims to OpenCode Desktop (`%APPDATA%\ai.opencode.desktop\cli\*\opencode-cli.exe`), captured OpenCode v2 assistant replies on `Stop`, and increased resilient `cwd` resolution.
- **Antigravity:** Dropped `PreToolUse` hook (honoring Antigravity's decision contract and cutting synchronous hook latency in half) using `--fast` + clean Windows `node` quoting + valid JSON output in `hooks/send.mjs`, batched `.db`/`.db-wal` watcher without clobbering `wait`/`rest`, unlocked ACP `fork` on `agy 1.5.23+`, and replaced brittle `state.vscdb` hacks with official cross-platform read-only quota via `agy usage --json`.

### Web UI, Privacy & Release Pipeline
- **Control Center Upgrades:** Added top **Attention Queue**, first-run **4-Harness Setup & Health Checklist**, **searchable & provider-grouped Model Picker** (for 234+ OpenCode models), and mixed **4-Agent Demo Mode**.
- **Web Stability (`R08`/`R10`/`R11`/`R12`):** Eliminated WebGL fallback 20Hz infinite loop and guarded headless renderer calls, merged late-arriving `sid` rows in timeline, removed fake `$0.00` cost on non-Claude sessions, hid Claude-only tabs/rewriter on non-Claude sessions, fixed `A)/B)` quick-choice routing and `macBusy` ↔ `notBusy` steer deadlock.
- **Privacy Defaults:** Made Google Translate opt-in (default OFF) and added one-click **Offline / Privacy mode** disabling external translate, weather, tunnel, and Web Push.
- **CI & Release:** Added `multi-agent.spec.ts` + `no-webgl.spec.ts` to CI and tag-driven `.github/workflows/release.yml`.
