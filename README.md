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
  <img alt="Orca Plugin" src="https://img.shields.io/badge/Orca%20Plugin-%3E%3D1.4.276-2563EB?style=flat-square" />
  <img alt="Zero Dependencies" src="https://img.shields.io/badge/Dependencies-0-16A34A?style=flat-square" />
  <img alt="License MIT" src="https://img.shields.io/badge/License-MIT-64748B?style=flat-square" />
  <img alt="Local First" src="https://img.shields.io/badge/Telemetry-Zero-0F172A?style=flat-square" />
</p>

---

## Why Agent Todos?

When Orca bots run scheduled automations or `Look around` sweeps, their findings often end up buried inside collapsed chat bubbles across individual bot conversations. **Agent Todos** gives both you and your bots a single, human-friendly shared surface:

- **Global visibility across every workspace**: A live status-bar badge (`Urgent 2 · Doing 1 · Normal 4`) follows you across every Git worktree and bot chat. Moving a delegated item into **In Progress** clears its urgent red pressure while keeping it tracked.
- **Calm list, Magic Expansion & Focus Triage**: Borderless task rows keep 6–8 items scannable at once with `**bold**`, `` `code` ``, and deduplicated attachment chips. Click any row to elevate it in place with full details and **inline multi-line note editing** (`Enter` to save, `Shift+Enter` for newline), or press `F` to enter **Focus Triage** (automatically skipping `In Progress` tasks) and clear untouched items one card at a time.
- **Keyboard-first speed**: Persistent top **Quick Capture** (`!urgent @bot` natural syntax), live **cross-tab search hit counts** across 5 tabs (`Open / Urgent / Doing / Normal / Done`) with 1-click jump to Done matches, semantic filter chips, full shortcuts (`J/K`, `Enter`, `A`, `I`, `X`, `P`, `C`, `/`, `F`, `Esc`), and a 1-line bottom **Context Action Dock**.
- **Bidirectional Markdown sync (0 tokens on routine edits)**: Every checkbox toggle, new task, priority/In-Progress shift, and owner note writes atomically to your configured Markdown file (default `~/orca/TODO.md`). When your bot updates the file on disk, the panel and status bar refresh in real time via `fs.watch`.
- **Two-way agent awareness with explicit intent boundaries**:
  - **Passive (0 tokens)**: Bots read your latest checked items and `📝 Note:` lines on their next scheduled run.
  - **Notify** groups consecutive edits to the same task into a status-only digest. The bot may reread the file only if the 25-entry queue overflowed. Each bot reuses one sync chat per local day, rotating to a fresh chat on a local date change or after 30 sends.
- **Direct dispatch and continuity (v0.6.0)**: Keep commitments in `TODO.md` and execution and review in Bot Inbox. **Send to Agent** selects the verified suggested bot, then a verified previous recipient, then the default. Fresh suggestions default to **Follow up**. Existing work defaults to a read-only **Check status**.
  - The drawer checks up to 100 open items on demand for the selected bot. It uses saved bindings or unique message, thread, PR, MR or issue links. Continue an item, reuse the last chat or start a **New sub-task**. Home items are view-only. Refresh if the status is unavailable or incomplete.
  - Click the **Sent to** badge to reopen the chat. Dispatch history stays in local plugin storage. An automatic move to **In Progress** leaves owner notes intact and adds no pending sync.
- **Smart urgent desktop alerts**: Optional native notification whenever an external bot appends 🔴 Urgent items (individual alerts for 1–2 items, automatically aggregated into 1 summary for batches of 3+).
- **Native Dark & Light themes + Bilingual UI**: Automatically matches Orca's color scheme (`--orca-*` CSS variables) and UI locale (`Auto` / `English` / `简体中文`, synced between panel and status bar).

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
| `defaultBot` | *(auto-detect)* | Bot for edit notifications and fallback dispatch. Leave blank to prefer `secretary` or your first Orca bot. |
| `language` | `auto` | `auto` (follow Orca locale), `en`, or `zh-CN`. |
| `agentAccess` | `read-write` | Local MCP tool access. Choose `read-write`, `read` or `off`. Choosing `off` closes the local HTTP listener, including health checks. |
| `notifyOnUrgent` | `true` | Send a desktop notification when an external agent adds a new 🔴 Urgent task. |
| `pollIntervalSec` | `5` | Safety fallback poll interval (2–120s) alongside `fs.watch`. |

---

## Talk to Agent Todos (v0.7.0)

Orca 1.4.276+ offers the built-in `agent-todos` Streamable HTTP MCP server to agents it launches. No separate install is needed. Try “Add two Agent Todos for the release, then mark the checklist in progress.”

The six tools (`list`, `search`, `get`, `add`, `update`, `set_status`, all prefixed with `agent_todos_`) work only on the configured ledger. List or search first for `ledgerId`. Edits require the current `expectedRev`. Reuse a write's `requestId` only for identical retries (last 50 receipts). Adds check up to 20 tasks per call against the entire ledger and the batch. Completed matches stay closed. Owner notes are read-only. Agent edits never enter the manual sync queue.

For both `list` and `search`, pass `nextCursor` as `cursor` with the same filters (including `query`, `urls`, `sections`) and `limit` (1–50, default 20). Stop when `nextCursor` is absent.

The endpoint `http://127.0.0.1:47921/mcp` rejects browser origins and checks the Host header. Other local processes can also call it without a token. Set `agentAccess` to `read` or `off` to restrict access. If the port is busy, the panel shows a warning and continues working.

## Shared Markdown Contract (`TODO.md`)

Agent Todos reads and preserves standard GitHub-flavored task lists organized into up to four sections (both English and Chinese headings are recognized automatically; `## 🔵 In Progress` is created on demand only when items move into Doing):

```markdown
# Work Todo Ledger (Agent Todos)

> Last updated: 2026-12-15 19:00 (+08:00)

## 🔴 Urgent / Needs Reply

- [ ] `[12-15 18:30]` **Investigate p99 latency spike** (#release-ops): Request `req_8f2a9c` retry loop · assign `backend` → [Thread](https://example.com/thread/1)
  - 📝 Note: Check dedupe key fix before tomorrow standup.

## 🔵 In Progress

- [ ] `[12-15 14:20]` **Verify canary route fallback** (#ops): Dispatched for trace check · assign `backend`
  - 📝 Note: Confirm the rollback plan before rollout.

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

- **Zero runtime npm dependencies**: Pure TypeScript (`src/worker.ts`, `src/parser.ts`, `src/web/main.ts`) transpiled natively by Orca (`>=1.4.276`), with localized card DOM reuse, in-place cursor updates, non-blocking async bot discovery, and zero-storage-read idle polling.
- **Atomic writes + serialized write queue**: Concurrent edits in the panel are serialized in-process, verified for full-field Markdown round-trip fidelity + monotonic snapshot versioning, and written via temp-file + `renameSync` — preventing torn reads or race conditions with active bots.
- **Minimal permissions & zero telemetry**: Declares only `storage:own`, `settings:own`, and `notifications:show`. MCP listens only on loopback. Bot dispatches run locally via `orca orchestration send`.
- **XSS-safe & ReDoS-safe rendering**: Single-pass `O(n)` link scanning and DOM text-node rendering with strict `http(s)://` URL validation — never `innerHTML`.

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
