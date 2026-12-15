<p align="center">
  <img src="assets/cover.png" alt="Agent Todos for Orca" width="100%" />
</p>

<h1 align="center">Agent Todos for Orca</h1>

<p align="center">
  <strong>A global sidebar &amp; status-bar task board synced bidirectionally with any Markdown <code>TODO.md</code> — edit, annotate, prioritize, and dispatch tasks straight to your Orca bots.</strong>
</p>

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <img alt="Orca Plugin" src="https://img.shields.io/badge/Orca%20Plugin-%3E%3D1.4.265-2563EB?style=flat-square" />
  <img alt="Zero Dependencies" src="https://img.shields.io/badge/Dependencies-0-16A34A?style=flat-square" />
  <img alt="License MIT" src="https://img.shields.io/badge/License-MIT-64748B?style=flat-square" />
  <img alt="Local First" src="https://img.shields.io/badge/Telemetry-Zero-0F172A?style=flat-square" />
</p>

---

## Why Agent Todos?

When Orca bots run scheduled automations or `Look around` sweeps, their findings often end up buried inside collapsed chat bubbles across individual bot conversations. **Agent Todos** gives both you and your bots a single, human-friendly shared surface:

- **Global visibility across every workspace**: A live status-bar badge (`Todos 2! · 4`) follows you across every Git worktree and bot chat. Click it to toggle the sidebar panel anywhere in Orca.
- **Bidirectional Markdown sync (0 tokens on routine edits)**: Every checkbox toggle, new task, priority shift, and owner note writes atomically to your configured Markdown file (default `~/orca/TODO.md`). When your bot updates the file on disk, the panel and status bar refresh in real time via `fs.watch`.
- **Two-way agent awareness**:
  - **Passive (0 tokens)**: Bots read your latest checked items and `📝 Note:` lines on their next scheduled run.
  - **Active (one click)**: Click **Notify `<bot>`** on the pending-edit banner to push a concise summary of your edits, or open **Send to Bot** on any card to dispatch it directly to any bot on your Orca host via `orca orchestration send`.
- **Urgent desktop alerts**: Optional native notification whenever an external bot appends a brand-new 🔴 Urgent item to your TODO ledger.
- **Native Dark & Light themes + Bilingual UI**: Automatically matches Orca's color scheme (`--orca-*` CSS variables) and UI locale (`Auto` / `English` / `简体中文`).

---

## Preview

| Dark Theme | Light Theme |
| --- | --- |
| ![Dark Theme](assets/screenshot-dark.png) | ![Light Theme](assets/screenshot-light.png) |

---

## Installation

### Option 1: Install via Orca CLI (recommended)

```bash
orca plugin install suqihui1102-a11x/orca-agent-todos
```

Orca will display the plugin's execution profile (`trusted-worker`) and declared capabilities (`storage:own`, `settings:own`, `notifications:show`), then print the `--approve <fingerprint>` command to confirm.

### Option 2: Install from local clone

```bash
git clone https://github.com/suqihui1102-a11x/orca-agent-todos.git
orca plugin install ./orca-agent-todos
```

---

## Configuration

All paths and bots are **100% configurable** — either from **Orca Settings → Plugins → Agent Todos** or directly inside the panel's **⚙️ Settings** button:

| Setting | Default | Description |
| --- | --- | --- |
| `todoFilePath` | `~/orca/TODO.md` | Path to your shared Markdown TODO file (`~` expands to your home directory; auto-created on first write). |
| `defaultBot` | *(auto-detect)* | Default bot name for edit-sync notifications and quick dispatch. Leave blank to prefer `secretary` or your first Orca bot. |
| `language` | `auto` | `auto` (follow Orca locale), `en`, or `zh-CN`. |
| `notifyOnUrgent` | `true` | Send a desktop notification when an external agent adds a new 🔴 Urgent task. |
| `pollIntervalSec` | `5` | Safety fallback poll interval (2–120s) alongside `fs.watch`. |

---

## Shared Markdown Contract (`TODO.md`)

Agent Todos reads and preserves standard GitHub-flavored task lists organized into three sections (both English and Chinese headings are recognized automatically):

```markdown
# Work Todo Ledger (Agent Todos)

> Last updated: 2026-12-15 19:00 (+08:00)

## 🔴 Urgent / Needs Reply

- [ ] `[12-15 18:30]` **Investigate p99 latency spike** (#release-ops · Alex): Request `req_8f2a9c` retry loop · assign `backend` → [Thread](https://example.com/thread/1)
  - 📝 Note: Check dedupe key fix before tomorrow standup.

## 🟡 Todo & Suggested Handoffs

- [ ] `[12-15 11:00]` **Finalize sprint rollout schedule** (Design Review): Split into two waves · assign `secretary`

## 🟢 Completed / Dismissed

- [x] `[12-15 15:20]` **Confirm staging endpoint**: Verified green
```

### Connecting Your Orca Bot (`SOUL.md` / Automation Prompt)

Drop this snippet into your secretary / triage bot's `SOUL.md` or scheduled automation prompt so it cooperates seamlessly with the panel:

```markdown
- Maintain active work items incrementally in `~/orca/TODO.md` (or your configured path).
- Deduplicate by source link or task title.
- Never overwrite items the owner checked off (`- [x]`) or `📝 Note:` / `📝 老板备注：` lines added by the owner.
- Put time-sensitive replies/blockers under `## 🔴 Urgent / Needs Reply` and delegated/follow-up items under `## 🟡 Todo & Suggested Handoffs`.
```

---

## Architecture & Security

- **Zero runtime npm dependencies**: Pure TypeScript (`src/worker.ts`, `src/parser.ts`, `src/web/main.ts`) transpiled natively by Orca (`>=1.4.265`).
- **Atomic writes + serialized write queue**: Concurrent edits in the panel are serialized in-process and written via temp-file + `renameSync`, preventing torn reads or race conditions with active bots.
- **Minimal permissions & zero telemetry**: Declares only `storage:own`, `settings:own`, and `notifications:show`. Never sends data over the network; all bot dispatches run locally via `orca orchestration send`.
- **XSS-safe rendering**: Untrusted task text and links from external messages are rendered via DOM text nodes with strict `http(s)://` URL validation — never `innerHTML`.

---

## Local Development & Testing

```bash
# Generate Orca plugin typings
orca plugin types .

# Validate manifest & Host API usage
orca plugin validate .

# Run unit tests & concurrency stress tests
orca plugin test .

# Full plugin check
orca plugin check .
```

## License

[MIT](LICENSE)
