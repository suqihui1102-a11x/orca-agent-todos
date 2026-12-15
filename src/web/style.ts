export const STYLES = `
:root {
  --surface: var(--orca-card, #16171a);
  --surface-elevated: color-mix(in srgb, var(--orca-muted, #23252a) 55%, var(--surface));
  --fg: var(--orca-card-foreground, var(--orca-foreground, #eef0f4));
  --muted-fg: var(--orca-muted-foreground, #98a0ad);
  --muted: var(--orca-muted, #24272d);
  --border: var(--orca-border, rgba(255, 255, 255, 0.09));
  --border-strong: color-mix(in srgb, var(--fg) 18%, transparent);
  --hover: color-mix(in srgb, var(--orca-accent, #3a3f4a) 50%, transparent);
  --input-bg: color-mix(in srgb, var(--orca-input, #1e2026) 80%, var(--surface));
  --ring: var(--orca-ring, #6ea8fe);

  --urgent: #f87171;
  --urgent-bg: rgba(248, 113, 113, 0.12);
  --urgent-border: rgba(248, 113, 113, 0.32);

  --todo: #fbbf24;
  --todo-bg: rgba(251, 191, 36, 0.12);
  --todo-border: rgba(251, 191, 36, 0.30);

  --done: #4ade80;
  --done-bg: rgba(74, 222, 128, 0.12);
  --done-border: rgba(74, 222, 128, 0.28);

  --accent: #60a5fa;
  --accent-bg: rgba(96, 165, 250, 0.14);
  --accent-border: rgba(96, 165, 250, 0.34);

  --bot-0: #38bdf8;
  --bot-1: #c084fc;
  --bot-2: #34d399;
  --bot-3: #f472b6;
  --bot-4: #fb923c;
  --bot-5: #a78bfa;

  --note-bg: rgba(251, 191, 36, 0.08);
  --note-border: rgba(251, 191, 36, 0.24);
  --radius: 10px;
}

:root.light {
  --surface: var(--orca-card, #ffffff);
  --surface-elevated: color-mix(in srgb, var(--orca-muted, #f4f5f7) 72%, var(--surface));
  --fg: var(--orca-card-foreground, var(--orca-foreground, #181a1f));
  --muted-fg: var(--orca-muted-foreground, #646c79);
  --muted: var(--orca-muted, #f1f3f6);
  --border: var(--orca-border, rgba(15, 23, 42, 0.10));
  --border-strong: rgba(15, 23, 42, 0.18);
  --hover: color-mix(in srgb, var(--orca-accent, #e6e9ef) 65%, transparent);
  --input-bg: #f8f9fb;

  --urgent: #dc2626;
  --urgent-bg: rgba(220, 38, 38, 0.08);
  --urgent-border: rgba(220, 38, 38, 0.24);

  --todo: #d97706;
  --todo-bg: rgba(217, 119, 6, 0.09);
  --todo-border: rgba(217, 119, 6, 0.24);

  --done: #16a34a;
  --done-bg: rgba(22, 163, 74, 0.09);
  --done-border: rgba(22, 163, 74, 0.24);

  --accent: #2563eb;
  --accent-bg: rgba(37, 99, 235, 0.09);
  --accent-border: rgba(37, 99, 235, 0.25);

  --bot-0: #0284c7;
  --bot-1: #7c3aed;
  --bot-2: #059669;
  --bot-3: #db2777;
  --bot-4: #ea580c;
  --bot-5: #4f46e5;

  --note-bg: rgba(217, 119, 6, 0.07);
  --note-border: rgba(217, 119, 6, 0.22);
}

* { box-sizing: border-box; }

html, body {
  margin: 0;
  padding: 0;
  background: var(--surface);
  color: var(--fg);
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Helvetica Neue", sans-serif;
  font-size: 13px;
  line-height: 1.45;
  -webkit-font-smoothing: antialiased;
  overflow-x: hidden;
}

::-webkit-scrollbar { width: 8px; height: 8px; }
::-webkit-scrollbar-thumb {
  background: color-mix(in srgb, var(--muted-fg) 26%, transparent);
  border: 2px solid transparent;
  border-radius: 999px;
  background-clip: padding-box;
}
::-webkit-scrollbar-track { background: transparent; }

.app {
  display: flex;
  flex-direction: column;
  min-height: 100vh;
  padding-bottom: 56px;
}

.topbar {
  position: sticky;
  top: 0;
  z-index: 20;
  background: color-mix(in srgb, var(--surface) 92%, transparent);
  backdrop-filter: blur(10px);
  border-bottom: 1px solid var(--border);
  padding: 12px 14px 10px;
}

.topbar-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.brand {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.brand-icon {
  width: 24px;
  height: 24px;
  border-radius: 7px;
  background: var(--accent-bg);
  border: 1px solid var(--accent-border);
  color: var(--accent);
  display: grid;
  place-items: center;
  flex: none;
}

.brand-title {
  font-size: 14px;
  font-weight: 650;
  letter-spacing: -0.01em;
  margin: 0;
  white-space: nowrap;
}

.sync-meta {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  color: var(--muted-fg);
  margin-top: 1px;
  max-width: 175px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sync-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--done);
  flex: none;
}

.topbar-actions {
  display: flex;
  align-items: center;
  gap: 5px;
  flex: none;
}

button {
  font: inherit;
  color: inherit;
  cursor: pointer;
}

.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 28px;
  padding: 0 10px;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--surface-elevated);
  font-size: 12px;
  font-weight: 500;
  transition: background 0.14s ease, border-color 0.14s ease, transform 0.08s ease;
  white-space: nowrap;
}
.btn:hover { background: var(--hover); border-color: var(--border-strong); }
.btn:active { transform: translateY(0.5px); }
.btn:disabled { opacity: 0.5; cursor: not-allowed; }

.btn-primary {
  background: var(--accent);
  border-color: transparent;
  color: #ffffff;
  font-weight: 600;
}
.btn-primary:hover {
  background: color-mix(in srgb, var(--accent) 88%, #000000);
  border-color: transparent;
}

.btn-soft {
  background: var(--accent-bg);
  border-color: var(--accent-border);
  color: var(--accent);
  font-weight: 600;
}
.btn-soft:hover {
  background: color-mix(in srgb, var(--accent-bg) 140%, transparent);
}

.btn-icon {
  width: 28px;
  height: 28px;
  padding: 0;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: transparent;
  color: var(--muted-fg);
  display: grid;
  place-items: center;
  transition: background 0.14s ease, color 0.14s ease, border-color 0.14s ease;
}
.btn-icon:hover, .btn-icon.active { background: var(--hover); color: var(--fg); border-color: var(--border-strong); }

.btn-xs {
  height: 24px;
  padding: 0 8px;
  font-size: 11px;
  border-radius: 6px;
}

.btn-danger {
  color: var(--urgent);
  border-color: var(--urgent-border);
  background: var(--urgent-bg);
}

.tabs {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 4px;
  margin-top: 10px;
  padding: 3px;
  background: var(--muted);
  border-radius: 9px;
}

.tab {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 26px;
  padding: 0 5px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--muted-fg);
  font-size: 11.5px;
  font-weight: 500;
  transition: background 0.14s ease, color 0.14s ease;
  white-space: nowrap;
}
.tab:hover { color: var(--fg); }
.tab.active {
  background: var(--surface);
  color: var(--fg);
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.14);
}
.tab-count {
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
  padding: 0 5px;
  height: 16px;
  line-height: 16px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--muted-fg) 14%, transparent);
}
.tab.urgent-tab .tab-count {
  background: var(--urgent-bg);
  color: var(--urgent);
  font-weight: 650;
}

.toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 8px;
}

.search-wrap {
  position: relative;
  flex: 1;
  min-width: 0;
}
.search-icon {
  position: absolute;
  left: 8px;
  top: 50%;
  transform: translateY(-50%);
  color: var(--muted-fg);
  pointer-events: none;
  display: flex;
}
.search-input {
  width: 100%;
  height: 28px;
  padding: 0 10px 0 28px;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--input-bg);
  color: var(--fg);
  font-size: 12px;
  outline: none;
  transition: border-color 0.14s ease;
}
.search-input:focus { border-color: var(--ring); }
.search-input::placeholder { color: var(--muted-fg); }

.bot-select {
  height: 28px;
  padding: 0 8px;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--input-bg);
  color: var(--fg);
  font-size: 11.5px;
  outline: none;
  max-width: 112px;
}

.sync-banner {
  margin: 10px 14px 0;
  padding: 9px 11px;
  border-radius: var(--radius);
  background: var(--accent-bg);
  border: 1px solid var(--accent-border);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.sync-banner-text {
  font-size: 12px;
  color: var(--fg);
  min-width: 0;
}
.sync-banner-sub {
  font-size: 11px;
  color: var(--muted-fg);
  margin-top: 2px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.sync-banner-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: none;
}

.composer {
  margin: 10px 14px 2px;
  padding: 12px;
  border-radius: var(--radius);
  background: var(--surface-elevated);
  border: 1px solid var(--accent-border);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.composer-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
  font-weight: 600;
}

.field-label {
  font-size: 11px;
  font-weight: 600;
  color: var(--muted-fg);
  margin-bottom: -4px;
}
.field-hint {
  font-size: 10.5px;
  color: var(--muted-fg);
  margin-top: -4px;
}

.field-row {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

.input, .textarea, .select {
  width: 100%;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--input-bg);
  color: var(--fg);
  font: inherit;
  font-size: 12px;
  padding: 6px 9px;
  outline: none;
}
.input:focus, .textarea:focus, .select:focus { border-color: var(--ring); }
.textarea { resize: vertical; min-height: 54px; line-height: 1.45; }
.field-half { flex: 1; min-width: 115px; }

.composer-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 2px;
  flex-wrap: wrap;
}

.check-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: var(--muted-fg);
  cursor: pointer;
}

.content {
  padding: 10px 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.section-group {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.section-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 2px 2px 0;
}

.section-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  font-weight: 650;
  letter-spacing: 0.02em;
  color: var(--muted-fg);
  text-transform: uppercase;
}

.sec-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
}
.sec-dot.urgent { background: var(--urgent); }
.sec-dot.todo { background: var(--todo); }
.sec-dot.done { background: var(--done); }

.card {
  position: relative;
  border-radius: var(--radius);
  border: 1px solid var(--border);
  background: var(--surface-elevated);
  padding: 10px 12px 10px 14px;
  transition: border-color 0.14s ease, background 0.14s ease, opacity 0.15s ease;
  overflow: hidden;
}

.card::before {
  content: "";
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 3px;
}
.card.urgent::before { background: var(--urgent); }
.card.todo::before { background: var(--todo); }
.card.done::before { background: var(--done); }

.card:hover { border-color: var(--border-strong); }
.card.done { opacity: 0.72; }
.card.done:hover { opacity: 0.96; }

.card-main {
  display: flex;
  align-items: flex-start;
  gap: 10px;
}

.chk {
  width: 18px;
  height: 18px;
  margin-top: 2px;
  border-radius: 5px;
  border: 1.5px solid var(--border-strong);
  background: transparent;
  display: grid;
  place-items: center;
  flex: none;
  padding: 0;
  transition: all 0.14s ease;
  color: #ffffff;
}
.chk:hover { border-color: var(--accent); background: var(--accent-bg); }
.card.urgent .chk:hover { border-color: var(--urgent); background: var(--urgent-bg); }
.chk.checked {
  background: var(--done);
  border-color: var(--done);
}

.card-body {
  flex: 1;
  min-width: 0;
}

.meta-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  margin-bottom: 4px;
}

.time-chip {
  font-family: ui-monospace, "SF Mono", Menlo, monospace;
  font-size: 10.5px;
  color: var(--muted-fg);
  background: color-mix(in srgb, var(--muted-fg) 10%, transparent);
  padding: 1px 5px;
  border-radius: 4px;
}

.source-chip {
  font-size: 11px;
  color: var(--muted-fg);
  max-width: 190px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.bot-pill {
  font-size: 10.5px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 999px;
  border: 1px solid transparent;
  letter-spacing: 0.01em;
}
.bot-pill.c0 { color: var(--bot-0); background: color-mix(in srgb, var(--bot-0) 14%, transparent); border-color: color-mix(in srgb, var(--bot-0) 30%, transparent); }
.bot-pill.c1 { color: var(--bot-1); background: color-mix(in srgb, var(--bot-1) 14%, transparent); border-color: color-mix(in srgb, var(--bot-1) 30%, transparent); }
.bot-pill.c2 { color: var(--bot-2); background: color-mix(in srgb, var(--bot-2) 14%, transparent); border-color: color-mix(in srgb, var(--bot-2) 30%, transparent); }
.bot-pill.c3 { color: var(--bot-3); background: color-mix(in srgb, var(--bot-3) 14%, transparent); border-color: color-mix(in srgb, var(--bot-3) 30%, transparent); }
.bot-pill.c4 { color: var(--bot-4); background: color-mix(in srgb, var(--bot-4) 14%, transparent); border-color: color-mix(in srgb, var(--bot-4) 30%, transparent); }
.bot-pill.c5 { color: var(--bot-5); background: color-mix(in srgb, var(--bot-5) 14%, transparent); border-color: color-mix(in srgb, var(--bot-5) 30%, transparent); }

.card-title {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--fg);
  line-height: 1.4;
  word-break: break-word;
}
.card.done .card-title {
  text-decoration: line-through;
  color: var(--muted-fg);
}

.card-detail {
  margin: 4px 0 0;
  font-size: 12px;
  color: var(--muted-fg);
  line-height: 1.5;
  word-break: break-word;
}
.card-detail code {
  font-family: ui-monospace, "SF Mono", Menlo, monospace;
  font-size: 11px;
  padding: 1px 4px;
  border-radius: 4px;
  background: color-mix(in srgb, var(--fg) 8%, transparent);
  color: var(--fg);
}

.inline-link {
  color: var(--accent);
  text-decoration: none;
  border-bottom: 1px solid color-mix(in srgb, var(--accent) 40%, transparent);
  cursor: pointer;
}
.inline-link:hover { border-bottom-color: var(--accent); }

.note-box {
  margin-top: 7px;
  padding: 6px 9px;
  border-radius: 7px;
  background: var(--note-bg);
  border: 1px solid var(--note-border);
  font-size: 11.5px;
  color: var(--fg);
  line-height: 1.45;
  white-space: pre-wrap;
  word-break: break-word;
}
.note-label {
  font-weight: 600;
  color: var(--todo);
  margin-right: 4px;
}

.links-row {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin-top: 7px;
}

.link-chip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px 7px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--accent);
  font-size: 11px;
  font-weight: 500;
  transition: background 0.14s ease, border-color 0.14s ease;
}
.link-chip:hover {
  background: var(--accent-bg);
  border-color: var(--accent-border);
}

.card-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin-top: 8px;
  padding-top: 7px;
  border-top: 1px dashed color-mix(in srgb, var(--border) 90%, transparent);
  flex-wrap: wrap;
}

.action-group {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}

.ghost-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 23px;
  padding: 0 7px;
  border: 1px solid transparent;
  border-radius: 5px;
  background: transparent;
  color: var(--muted-fg);
  font-size: 11px;
  font-weight: 500;
  transition: background 0.12s ease, color 0.12s ease, border-color 0.12s ease;
}
.ghost-btn:hover {
  background: var(--hover);
  color: var(--fg);
  border-color: var(--border);
}
.ghost-btn.agent-trigger {
  color: var(--accent);
  background: var(--accent-bg);
  border-color: color-mix(in srgb, var(--accent-border) 70%, transparent);
}
.ghost-btn.agent-trigger:hover {
  background: color-mix(in srgb, var(--accent-bg) 150%, transparent);
}
.ghost-btn.danger:hover {
  color: var(--urgent);
  background: var(--urgent-bg);
  border-color: var(--urgent-border);
}

.drawer {
  margin-top: 8px;
  padding: 10px;
  border-radius: 8px;
  background: var(--surface);
  border: 1px solid var(--accent-border);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.bot-pills-row {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}
.bot-choice {
  height: 23px;
  padding: 0 8px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--surface-elevated);
  color: var(--muted-fg);
  font-size: 11px;
  font-weight: 500;
}
.bot-choice.selected {
  background: var(--accent-bg);
  border-color: var(--accent);
  color: var(--accent);
  font-weight: 650;
}

.preset-row {
  display: flex;
  gap: 4px;
  flex-wrap: wrap;
}
.preset-chip {
  height: 22px;
  padding: 0 7px;
  border-radius: 5px;
  border: 1px solid var(--border);
  background: var(--muted);
  color: var(--muted-fg);
  font-size: 10.5px;
}
.preset-chip:hover { color: var(--fg); border-color: var(--border-strong); }

.show-more-btn {
  width: 100%;
  height: 30px;
  border-radius: 8px;
  border: 1px dashed var(--border-strong);
  background: transparent;
  color: var(--muted-fg);
  font-size: 12px;
  font-weight: 500;
}
.show-more-btn:hover { background: var(--hover); color: var(--fg); }

.empty {
  text-align: center;
  padding: 36px 20px;
  color: var(--muted-fg);
}
.empty-title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--fg);
  margin: 8px 0 4px;
}
.error-banner {
  margin: 10px 14px 0;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--urgent-bg);
  border: 1px solid var(--urgent-border);
  color: var(--urgent);
  font-size: 12px;
}

.toast {
  position: fixed;
  left: 14px;
  right: 14px;
  bottom: 12px;
  z-index: 50;
  padding: 8px 12px;
  border-radius: 9px;
  background: color-mix(in srgb, var(--fg) 92%, var(--surface));
  color: var(--surface);
  font-size: 12px;
  font-weight: 500;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
}
.toast-undo {
  border: none;
  background: transparent;
  color: #60a5fa;
  font-weight: 650;
  font-size: 12px;
  padding: 2px 6px;
}
`
