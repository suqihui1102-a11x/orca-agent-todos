export const STYLES = `
:root {
  --surface: var(--orca-card, #141619);
  --surface-elevated: color-mix(in srgb, var(--orca-muted, #1e2025) 68%, var(--surface));
  --surface-raised: color-mix(in srgb, var(--orca-muted, #24272f) 88%, var(--surface));
  --fg: var(--orca-card-foreground, var(--orca-foreground, #eef0f4));
  --muted-fg: var(--orca-muted-foreground, #929aa8);
  --subtle-fg: color-mix(in srgb, var(--muted-fg) 94%, transparent);
  --muted: var(--orca-muted, #1f2228);
  --border: var(--orca-border, rgba(255, 255, 255, 0.08));
  --border-strong: color-mix(in srgb, var(--fg) 18%, transparent);
  --hover: color-mix(in srgb, var(--orca-accent, #323742) 44%, transparent);
  --input-bg: color-mix(in srgb, var(--orca-input, #1b1d23) 82%, var(--surface));
  --ring: var(--orca-ring, #60a5fa);

  --urgent: #f87171;
  --urgent-bg: rgba(248, 113, 113, 0.12);
  --urgent-border: rgba(248, 113, 113, 0.30);

  --doing: #38bdf8;
  --doing-bg: rgba(56, 189, 248, 0.13);
  --doing-border: rgba(56, 189, 248, 0.32);

  --todo: #fbbf24;
  --todo-bg: rgba(251, 191, 36, 0.12);
  --todo-border: rgba(251, 191, 36, 0.28);

  --done: #4ade80;
  --done-bg: rgba(74, 222, 128, 0.12);
  --done-border: rgba(74, 222, 128, 0.26);

  --accent: #60a5fa;
  --accent-bg: rgba(96, 165, 250, 0.14);
  --accent-border: rgba(96, 165, 250, 0.32);

  /* 语义对比度令牌：确保深色主按钮、已结项对勾与反色 Toast 撤销均满足 WCAG AA */
  --btn-primary-bg: #2563eb;
  --btn-primary-fg: #ffffff;
  --check-bg: var(--done);
  --check-fg: #052e16;
  --toast-action: #1d4ed8;

  --bot-0: #38bdf8;
  --bot-1: #c084fc;
  --bot-2: #34d399;
  --bot-3: #f472b6;
  --bot-4: #fb923c;
  --bot-5: #a78bfa;

  --note-bg: rgba(251, 191, 36, 0.08);
  --note-border: rgba(251, 191, 36, 0.24);
  --elevated-shadow: 0 10px 28px rgba(0, 0, 0, 0.34), 0 1px 3px rgba(0, 0, 0, 0.22);
  --menu-shadow: 0 10px 26px rgba(0, 0, 0, 0.42);
  --radius: 10px;
}

:root.light {
  --surface: var(--orca-card, #ffffff);
  --surface-elevated: color-mix(in srgb, var(--orca-muted, #f6f7f9) 70%, var(--surface));
  --surface-raised: var(--orca-popover, color-mix(in srgb, #ffffff 82%, var(--surface)));
  --fg: var(--orca-card-foreground, var(--orca-foreground, #14171f));
  --muted-fg: var(--orca-muted-foreground, #616977);
  --subtle-fg: var(--muted-fg);
  --muted: var(--orca-muted, #f2f4f7);
  --border: var(--orca-border, rgba(15, 23, 42, 0.09));
  --border-strong: rgba(15, 23, 42, 0.18);
  --hover: color-mix(in srgb, var(--orca-accent, #e7ebf2) 56%, transparent);
  --input-bg: color-mix(in srgb, var(--orca-input, #f8f9fb) 72%, var(--surface));

  --urgent: #b91c1c;
  --urgent-bg: rgba(220, 38, 38, 0.08);
  --urgent-border: rgba(220, 38, 38, 0.24);

  --doing: #075f92;
  --doing-bg: rgba(2, 132, 199, 0.09);
  --doing-border: rgba(2, 132, 199, 0.25);

  --todo: #984605;
  --todo-bg: rgba(217, 119, 6, 0.09);
  --todo-border: rgba(217, 119, 6, 0.24);

  --done: #126b36;
  --done-bg: rgba(22, 163, 74, 0.09);
  --done-border: rgba(22, 163, 74, 0.24);

  --accent: #2563eb;
  --accent-bg: rgba(37, 99, 235, 0.09);
  --accent-border: rgba(37, 99, 235, 0.24);

  --btn-primary-bg: #2563eb;
  --btn-primary-fg: #ffffff;
  --check-bg: #15803d;
  --check-fg: #ffffff;
  --toast-action: #60a5fa;

  --bot-0: #075f92;
  --bot-1: #7c3aed;
  --bot-2: #06684a;
  --bot-3: #ac175c;
  --bot-4: #a13e09;
  --bot-5: #4f46e5;

  --note-bg: rgba(217, 119, 6, 0.07);
  --note-border: rgba(217, 119, 6, 0.22);
  --elevated-shadow: 0 10px 26px rgba(15, 23, 42, 0.09), 0 1px 3px rgba(15, 23, 42, 0.06);
  --menu-shadow: 0 10px 24px rgba(15, 23, 42, 0.14);
}

* { box-sizing: border-box; }
[hidden] { display: none !important; }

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
  background: color-mix(in srgb, var(--muted-fg) 24%, transparent);
  border: 2px solid transparent;
  border-radius: 999px;
  background-clip: padding-box;
}
::-webkit-scrollbar-track { background: transparent; }

.app {
  display: flex;
  flex-direction: column;
  min-height: 100vh;
  padding-bottom: 52px;
}

/* ── Sticky Topbar ── */
.topbar {
  position: sticky;
  top: 0;
  z-index: 24;
  background: color-mix(in srgb, var(--surface) 92%, transparent);
  backdrop-filter: blur(12px);
  border-bottom: 1px solid var(--border);
  padding: 10px 14px 9px;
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
  flex: 1;
  min-width: 0;
}

.brand-text {
  flex: 1;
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
  font-size: 13.5px;
  font-weight: 650;
  letter-spacing: -0.015em;
  margin: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.sync-meta {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 10.5px;
  color: var(--muted-fg);
  margin-top: 1px;
  min-width: 0;
  max-width: 100%;
}

.sync-meta-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sync-dot {
  width: 5.5px;
  height: 5.5px;
  border-radius: 50%;
  background: var(--done);
  flex: none;
}

.topbar-actions {
  display: flex;
  align-items: center;
  gap: 4px;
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
  gap: 4px;
  height: 27px;
  padding: 0 9px;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--surface-elevated);
  font-size: 11.5px;
  font-weight: 500;
  transition: background 0.14s ease, border-color 0.14s ease, transform 0.08s ease;
  white-space: nowrap;
}
.btn:hover { background: var(--hover); border-color: var(--border-strong); }
.btn:active { transform: translateY(0.5px); }
.btn:disabled { opacity: 0.45; cursor: not-allowed; }

.btn-primary {
  background: var(--btn-primary-bg);
  border-color: transparent;
  color: var(--btn-primary-fg);
  font-weight: 600;
}
.btn-primary:hover {
  background: color-mix(in srgb, var(--btn-primary-bg) 88%, #000000);
  border-color: transparent;
}

.btn-soft {
  background: var(--accent-bg);
  border-color: var(--accent-border);
  color: var(--accent);
  font-weight: 600;
}
.btn-soft:hover {
  background: color-mix(in srgb, var(--accent) 22%, transparent);
  border-color: var(--accent);
}

.btn-triage {
  background: transparent;
  border-color: var(--border);
  color: var(--fg);
  padding: 0 8px;
}
.triage-btn-count {
  display: none;
  font-variant-numeric: tabular-nums;
}
.btn-triage.active {
  background: var(--accent-bg);
  border-color: var(--accent-border);
  color: var(--accent);
  font-weight: 600;
}

.btn-icon {
  width: 27px;
  height: 27px;
  padding: 0;
  border-radius: 7px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--muted-fg);
  display: grid;
  place-items: center;
  transition: background 0.14s ease, color 0.14s ease, border-color 0.14s ease;
}
.btn-icon:hover, .btn-icon.active {
  background: var(--hover);
  color: var(--fg);
  border-color: var(--border);
}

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
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 2px;
  margin-top: 8px;
  padding: 2.5px;
  background: var(--muted);
  border-radius: 8px;
}

.tab {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  min-width: 0;
  overflow: hidden;
  height: 25px;
  padding: 0 4px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--muted-fg);
  font-size: 11.5px;
  font-weight: 500;
  transition: background 0.14s ease, color 0.14s ease;
  white-space: nowrap;
}
.tab-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tab:hover { color: var(--fg); }
.tab.active {
  background: var(--surface);
  color: var(--fg);
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12);
}
.tab-count {
  flex: none;
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
  padding: 0 5px;
  height: 15px;
  line-height: 15px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--muted-fg) 13%, transparent);
}
.tab.urgent-tab .tab-count {
  background: var(--urgent-bg);
  color: var(--urgent);
  font-weight: 650;
}
.tab.doing-tab .tab-count {
  background: var(--doing-bg);
  color: var(--doing);
  font-weight: 650;
}

.toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 7px;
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
  height: 27px;
  padding: 0 9px 0 26px;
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
  height: 27px;
  padding: 0 7px;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--input-bg);
  color: var(--fg);
  font-size: 11.5px;
  outline: none;
  max-width: 110px;
}
.bot-select:focus,
.dispatch-select:focus {
  border-color: var(--ring);
}

.semantic-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 7px;
  flex-wrap: wrap;
}
.sem-chip {
  height: 22px;
  padding: 0 8px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: transparent;
  color: var(--muted-fg);
  font-size: 11px;
  font-weight: 500;
  transition: all 0.12s ease;
}
.sem-chip:hover { color: var(--fg); border-color: var(--border-strong); }
.sem-chip.active {
  background: var(--accent-bg);
  border-color: var(--accent-border);
  color: var(--accent);
  font-weight: 600;
}
.search-trunc-hint {
  font-size: 10.5px;
  color: var(--todo);
  margin-left: auto;
}

/* ── Quick Capture (Linear / Todoist) ── */
.quick-capture-wrap {
  padding: 8px 14px 2px;
}
.quick-capture {
  display: flex;
  align-items: center;
  gap: 7px;
  min-height: 33px;
  padding: 0 10px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--input-bg);
  transition: border-color 0.14s ease, background 0.14s ease;
}
.quick-capture:focus-within {
  border-color: var(--ring);
  background: var(--surface);
}
.quick-capture-icon {
  color: var(--muted-fg);
  display: flex;
  flex: none;
}
.quick-capture-input {
  flex: 1;
  min-width: 0;
  border: none;
  background: transparent;
  color: var(--fg);
  font: inherit;
  font-size: 12px;
  outline: none;
  padding: 6px 0;
}
.quick-capture-input::placeholder { color: var(--muted-fg); }
.qc-preview {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: none;
}
.qc-tag {
  font-size: 10.5px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 999px;
}
.qc-tag.urgent { background: var(--urgent-bg); color: var(--urgent); }
.qc-tag.bot { background: var(--accent-bg); color: var(--accent); }

/* ── Banners & Composer ── */
.sync-banner {
  margin: 8px 14px 0;
  padding: 8px 11px;
  border-radius: var(--radius);
  background: var(--accent-bg);
  border: 1px solid var(--accent-border);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.sync-banner.is-warn {
  background: var(--note-bg);
  border-color: var(--note-border);
}
.sync-banner.conflict-box {
  background: var(--note-bg);
  border-color: var(--note-border);
  margin: 0;
  flex-direction: column;
  align-items: stretch;
  gap: 6px;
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
  margin: 8px 14px 2px;
  padding: 11px 12px;
  border-radius: var(--radius);
  background: var(--surface-raised);
  border: 1px solid var(--accent-border);
  box-shadow: var(--elevated-shadow);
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

.composer-compact-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.pri-toggle-group {
  display: inline-flex;
  padding: 2px;
  gap: 2px;
  border-radius: 7px;
  background: var(--muted);
}

.pri-pill {
  height: 22px;
  padding: 0 8px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--muted-fg);
  font-size: 11px;
  font-weight: 500;
}
.pri-pill.active {
  background: var(--surface);
  color: var(--fg);
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12);
}
.pri-pill.urgent.active {
  background: var(--urgent-bg);
  color: var(--urgent);
}
.pri-pill.doing.active {
  background: var(--doing-bg);
  color: var(--doing);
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
.field-error {
  font-size: 11px;
  color: var(--urgent);
  margin-top: -3px;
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
.input.is-invalid { border-color: var(--urgent); }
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

/* ── Things 3 Calm Content List & Magic Expansion ── */
.content {
  padding: 8px 10px 18px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.section-group {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.section-group.is-collapsed + .section-group.is-collapsed {
  margin-top: -6px;
}

.section-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 6px 5px;
}

.section-toggle {
  width: 100%;
  border: 1px solid transparent;
  border-radius: 7px;
  background: transparent;
  text-align: left;
  transition: background 0.14s ease, border-color 0.14s ease, color 0.14s ease;
}
.section-toggle:hover {
  background: color-mix(in srgb, var(--hover) 68%, transparent);
}
.section-toggle:hover .section-title {
  color: var(--fg);
}
.section-toggle:focus-visible {
  outline: none;
  border-color: var(--ring);
}
.section-group.is-collapsed .section-toggle {
  padding: 6px 8px;
  border-radius: 8px;
  background: var(--surface-elevated);
  border-color: var(--border);
}
.section-group.is-collapsed .section-toggle:hover {
  background: color-mix(in srgb, var(--hover) 72%, var(--surface-elevated));
  border-color: var(--border-strong);
}

.section-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  font-weight: 650;
  letter-spacing: 0.03em;
  color: var(--muted-fg);
  text-transform: uppercase;
}

.section-chevron {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--subtle-fg);
  transition: transform 0.14s ease, color 0.14s ease;
  flex: none;
}
.section-toggle:hover .section-chevron {
  color: var(--muted-fg);
}
.section-group.is-collapsed .section-chevron {
  transform: rotate(-90deg);
}

.section-collapsed-hint {
  font-size: 10.5px;
  font-weight: 500;
  color: var(--subtle-fg);
  letter-spacing: 0.01em;
}
.section-toggle:hover .section-collapsed-hint {
  color: var(--muted-fg);
}

.sec-dot {
  width: 6.5px;
  height: 6.5px;
  border-radius: 50%;
  flex: none;
}
.sec-dot.urgent { background: var(--urgent); }
.sec-dot.doing { background: var(--doing); }
.sec-dot.todo { background: var(--todo); }
.sec-dot.done { background: var(--done); }

.row-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

/* 平时无厚边框的纸面行；仅选中/悬停微浮，点击后原位浮起变形为焦点卡片 */
.card-row {
  position: relative;
  border-radius: 9px;
  border: 1px solid transparent;
  background: transparent;
  padding: 8px 10px;
  transition: background 0.14s ease, border-color 0.14s ease, box-shadow 0.18s ease, margin 0.16s ease;
  cursor: pointer;
}
.card-row + .card-row:not(.is-expanded)::before {
  content: "";
  position: absolute;
  left: 36px;
  right: 10px;
  top: -1px;
  height: 1px;
  background: color-mix(in srgb, var(--border) 75%, transparent);
  pointer-events: none;
}
.card-row:hover {
  background: color-mix(in srgb, var(--hover) 68%, transparent);
}
.card-row.is-active {
  background: var(--accent-bg);
  border-color: color-mix(in srgb, var(--accent-border) 75%, transparent);
}
.card-row.is-expanded {
  margin: 5px 0;
  padding: 12px 12px 11px;
  background: var(--surface-raised);
  border-color: var(--border-strong);
  box-shadow: var(--elevated-shadow);
  cursor: default;
}
.card-row.is-expanded.urgent {
  border-color: var(--urgent-border);
}
.card-row.is-expanded.doing {
  border-color: var(--doing-border);
}
.card-row.is-expanded + .card-row::before {
  display: none;
}
.card-row.is-menu-open {
  z-index: 15;
}

.card-main {
  display: flex;
  align-items: flex-start;
  gap: 10px;
}

.chk {
  width: 17px;
  height: 17px;
  margin-top: 2px;
  border-radius: 50%;
  border: 1.5px solid var(--border-strong);
  background: transparent;
  display: grid;
  place-items: center;
  flex: none;
  padding: 0;
  transition: all 0.14s ease;
  color: var(--check-fg);
}
.chk.urgent-ring {
  border-color: var(--urgent);
  background: color-mix(in srgb, var(--urgent-bg) 65%, transparent);
}
.chk.doing-ring {
  border-color: var(--doing);
  border-style: dashed;
  background: color-mix(in srgb, var(--doing-bg) 65%, transparent);
}
.chk:hover { border-color: var(--accent); background: var(--accent-bg); }
.chk.urgent-ring:hover { border-color: var(--urgent); background: var(--urgent-bg); }
.chk.doing-ring:hover { border-color: var(--doing); background: var(--doing-bg); }
.chk.checked {
  background: var(--check-bg);
  border-color: var(--check-bg);
  color: var(--check-fg);
}

.card-body {
  flex: 1;
  min-width: 0;
}

.row-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}

.row-head-right {
  display: flex;
  align-items: center;
  gap: 5px;
  flex: none;
  padding-top: 1px;
}

.status-tag {
  font-size: 10px;
  font-weight: 600;
  padding: 0.5px 5.5px;
  border-radius: 4px;
  background: var(--todo-bg);
  color: var(--todo);
  white-space: nowrap;
}

.time-text {
  font-family: ui-monospace, "SF Mono", Menlo, monospace;
  font-size: 10.5px;
  color: var(--subtle-fg);
  white-space: nowrap;
}

.card-title {
  margin: 0;
  font-size: 13px;
  font-weight: 560;
  color: var(--fg);
  line-height: 1.4;
  word-break: break-word;
}
/* 已结项仅用删除线与温和次级字色，彻底告别 opacity 0.72 发糊 */
.card-row.done .card-title {
  text-decoration: line-through;
  color: var(--muted-fg);
  font-weight: 500;
}

.meta-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  margin-top: 3px;
}

.source-chip {
  font-size: 11px;
  color: var(--muted-fg);
  max-width: 210px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.bot-pill {
  font-size: 10.5px;
  font-weight: 560;
  padding: 0.5px 6px;
  border-radius: 999px;
  border: 1px solid transparent;
}
.bot-pill.c0 { color: var(--bot-0); background: color-mix(in srgb, var(--bot-0) 13%, transparent); }
.bot-pill.c1 { color: var(--bot-1); background: color-mix(in srgb, var(--bot-1) 13%, transparent); }
.bot-pill.c2 { color: var(--bot-2); background: color-mix(in srgb, var(--bot-2) 13%, transparent); }
.bot-pill.c3 { color: var(--bot-3); background: color-mix(in srgb, var(--bot-3) 13%, transparent); }
.bot-pill.c4 { color: var(--bot-4); background: color-mix(in srgb, var(--bot-4) 13%, transparent); }
.bot-pill.c5 { color: var(--bot-5); background: color-mix(in srgb, var(--bot-5) 13%, transparent); }

.note-pill {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 10.5px;
  font-weight: 550;
  padding: 0.5px 6px;
  border-radius: 999px;
  background: var(--note-bg);
  color: var(--todo);
}

.card-detail {
  margin: 4px 0 0;
  font-size: 12px;
  color: var(--muted-fg);
  line-height: 1.5;
  word-break: break-word;
}
.card-detail.is-clamped {
  display: -webkit-box;
  -webkit-line-clamp: 1;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.card-detail .rich-bold, .card-title .rich-bold {
  font-weight: 650;
  color: var(--fg);
}
.card-detail code, .card-title code {
  font-family: ui-monospace, "SF Mono", Menlo, monospace;
  font-size: 11px;
  padding: 0.5px 4px;
  border-radius: 4px;
  background: color-mix(in srgb, var(--fg) 8%, transparent);
  color: var(--fg);
}

.inline-link {
  color: var(--accent);
  text-decoration: none;
  border-bottom: 1px solid color-mix(in srgb, var(--accent) 42%, transparent);
  cursor: pointer;
}
.inline-link:hover { border-bottom-color: var(--accent); }

.row-collapsed-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 5px;
  min-height: 22px;
}

.row-collapsed-links {
  display: flex;
  align-items: center;
  gap: 5px;
  flex: 1;
  min-width: 0;
  flex-wrap: nowrap;
  overflow: hidden;
}
.more-links-tag {
  font-size: 10.5px;
  color: var(--muted-fg);
  flex: none;
  white-space: nowrap;
}

.row-hover-actions {
  display: flex;
  align-items: center;
  gap: 3px;
  flex: none;
}

/* ── Inline Instant Note (Things 3 Expanded) ── */
.inline-note-wrap {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  margin-top: 9px;
  padding: 5px 8px;
  border-radius: 7px;
  background: var(--note-bg);
  border: 1px solid var(--note-border);
}
.inline-note-wrap.is-dirty { border: 1px dashed var(--todo); }
.note-dirty, .note-pill.is-dirty { color: var(--todo); font-weight: 600; }
.note-dirty { flex: none; padding-top: 3px; font-size: 11px; }
.card-row:not(:has(.inline-note-wrap.is-dirty)) .dispatch-note-hint,
.triage-card:not(:has(.inline-note-wrap.is-dirty)) .dispatch-note-hint { display: none; }
.inline-note-icon {
  color: var(--todo);
  display: flex;
  flex: none;
  padding-top: 3px;
}
.inline-note-input {
  flex: 1;
  min-width: 0;
  border: none;
  background: transparent;
  color: var(--fg);
  font: inherit;
  font-size: 11.5px;
  line-height: 1.45;
  outline: none;
  padding: 1px 0;
  resize: none;
  overflow-y: auto;
}
.inline-note-input::placeholder { color: var(--muted-fg); }

.links-row {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin-top: 8px;
}

.link-chip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  max-width: min(190px, 100%);
  min-width: 0;
  padding: 1.5px 7px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--accent);
  font-size: 11px;
  font-weight: 500;
  transition: background 0.12s ease, border-color 0.12s ease;
}
.links-row .link-chip {
  max-width: 100%;
}
.link-chip-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.link-chip svg {
  flex: none;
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
  margin-top: 9px;
  padding-top: 8px;
  border-top: 1px solid var(--border);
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
.ghost-btn:hover, .ghost-btn.active {
  background: var(--hover);
  color: var(--fg);
  border-color: var(--border);
}
.ghost-btn.agent-trigger {
  color: var(--accent);
  background: color-mix(in srgb, var(--accent-bg) 80%, transparent);
}
.ghost-btn.agent-trigger:hover, .ghost-btn.agent-trigger.active {
  background: var(--accent-bg);
  border-color: var(--accent-border);
}
.ghost-btn.chat-jump-btn {
  color: var(--doing);
  background: color-mix(in srgb, var(--doing-bg) 85%, transparent);
}
.ghost-btn.chat-jump-btn:hover {
  background: var(--doing-bg);
  border-color: var(--doing-border);
  color: var(--doing);
}
.ghost-btn:disabled {
  opacity: 0.55;
  cursor: wait;
}
.preset-chip.chat-open-chip {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--doing);
  border-color: var(--doing-border);
  background: color-mix(in srgb, var(--doing-bg) 75%, transparent);
}
.preset-chip.chat-open-chip:hover {
  background: var(--doing-bg);
  color: var(--doing);
}
.ghost-btn.danger:hover {
  color: var(--urgent);
  background: var(--urgent-bg);
  border-color: var(--urgent-border);
}

/* ── Overflow Menu ── */
.row-menu {
  position: absolute;
  right: 10px;
  top: calc(100% - 2px);
  z-index: 30;
  min-width: 146px;
  padding: 4px;
  border-radius: 8px;
  background: var(--surface-raised);
  border: 1px solid var(--border-strong);
  box-shadow: var(--menu-shadow);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.row-menu.opens-up { top: auto; bottom: 34px; }
.menu-item {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  padding: 6px 8px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--fg);
  font-size: 11.5px;
  text-align: left;
}
.menu-item:hover { background: var(--hover); }
.menu-item.danger { color: var(--urgent); }
.menu-item.danger:hover { background: var(--urgent-bg); }
.menu-confirm-row {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 4px 4px 2px;
}

/* ── Unified Dispatch Drawer ── */
.drawer {
  margin-top: 9px;
  padding: 10px;
  border-radius: 8px;
  background: var(--surface);
  border: 1px solid var(--accent-border);
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.dispatch-target-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.dispatch-label {
  font-size: 11px;
  font-weight: 600;
  color: var(--muted-fg);
}
.dispatch-select {
  height: 25px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid var(--border-strong);
  background: var(--input-bg);
  color: var(--fg);
  font-size: 11.5px;
  font-weight: 550;
  outline: none;
}
.dispatch-empty-hint {
  font-size: 11px;
  color: var(--muted-fg);
}
.dispatch-warn {
  font-size: 11px;
  padding: 5px 8px;
  border-radius: 6px;
  background: var(--note-bg);
  border: 1px solid var(--note-border);
  color: var(--fg);
}

.dispatch-pill {
  background: var(--accent-bg);
  color: var(--accent);
}
.related-actions { display: flex; gap: 4px; margin-left: auto; }
.related-actions .chat-open-chip { margin-left: 0; }
.related-items {
  background: var(--muted);
  border-radius: 7px;
  padding: 6px 8px;
  max-height: 154px;
  overflow-y: auto;
  font-size: 11px;
  color: var(--muted-fg);
}
.related-row {
  display: flex;
  align-items: center;
  gap: 5px;
  margin-top: 4px;
  white-space: nowrap;
}
.related-row > span {
  flex: 1;
  min-width: 0;
  color: var(--fg);
  overflow: hidden;
  text-overflow: ellipsis;
}
.preset-row {
  display: flex;
  gap: 4px;
  flex-wrap: wrap;
}
.preset-chip {
  height: 23px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--muted);
  color: var(--muted-fg);
  font-size: 11px;
  font-weight: 500;
}
.preset-chip:hover { color: var(--fg); border-color: var(--border-strong); }
.preset-chip.active {
  background: var(--accent-bg);
  border-color: var(--accent-border);
  color: var(--accent);
  font-weight: 600;
}

.dispatch-boundary {
  font-size: 10.5px;
  padding: 4px 8px;
  border-radius: 6px;
  background: var(--muted);
  color: var(--muted-fg);
}
.dispatch-boundary.intent-check, .dispatch-boundary.intent-draft {
  background: var(--done-bg);
  color: var(--done);
}
.dispatch-boundary.intent-delegate {
  background: var(--accent-bg);
  color: var(--accent);
}
.dispatch-via {
  font-size: 10.5px;
  color: var(--muted-fg);
}
.dispatch-auto-doing {
  font-size: 11px;
  color: var(--fg);
  padding: 1px 0;
}

/* ── Superhuman Focus Triage Mode ── */
.triage-wrap {
  padding: 12px 14px 20px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.triage-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.triage-progress {
  font-family: ui-monospace, "SF Mono", Menlo, monospace;
  font-size: 11.5px;
  font-weight: 650;
  color: var(--accent);
  background: var(--accent-bg);
  padding: 2px 9px;
  border-radius: 999px;
}
.triage-card {
  padding: 16px;
  border-radius: 12px;
  background: var(--surface-raised);
  border: 1px solid var(--border-strong);
  box-shadow: var(--elevated-shadow);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.triage-card.urgent { border-color: var(--urgent-border); }
.triage-eyebrow {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.pri-badge {
  font-size: 10.5px;
  font-weight: 650;
  padding: 1px 7px;
  border-radius: 999px;
}
.pri-badge.urgent { background: var(--urgent-bg); color: var(--urgent); }
.pri-badge.doing { background: var(--doing-bg); color: var(--doing); }
.pri-badge.todo { background: var(--todo-bg); color: var(--todo); }
.triage-title {
  margin: 2px 0 0;
  font-size: 15.5px;
  font-weight: 650;
  line-height: 1.4;
}
.triage-detail { font-size: 12.5px; }
.triage-actions {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 7px;
  margin-top: 6px;
}
.triage-btn:last-child { grid-column: 1 / -1; }
.triage-btn {
  min-height: 32px;
  height: auto;
  white-space: normal;
  justify-content: flex-start;
  padding: 0 10px;
}
.triage-zero {
  text-align: center;
  padding: 44px 20px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}
.triage-zero-icon {
  width: 44px;
  height: 44px;
  border-radius: 50%;
  background: var(--done-bg);
  color: var(--done);
  display: grid;
  place-items: center;
}
.triage-zero-title { margin: 4px 0 0; font-size: 15px; font-weight: 650; }
.triage-zero-sub { margin: 0 0 8px; font-size: 12px; color: var(--muted-fg); }

/* ── Raycast Bottom Context Action Dock ── */
.action-dock {
  position: fixed;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 25;
  height: 36px;
  padding: 0 12px;
  background: color-mix(in srgb, var(--surface) 94%, transparent);
  backdrop-filter: blur(12px);
  border-top: 1px solid var(--border);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.dock-idle {
  font-size: 11px;
  color: var(--muted-fg);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dock-left {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1;
}
.dock-title {
  font-size: 11.5px;
  font-weight: 550;
  color: var(--fg);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dock-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: 0 1 auto;
  min-width: 0;
  overflow-x: auto;
  scrollbar-width: none;
}
.dock-actions::-webkit-scrollbar {
  display: none;
}
.dock-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
  height: 23px;
  padding: 0 6px;
  border-radius: 5px;
  border: 1px solid var(--border);
  background: var(--surface-elevated);
  color: var(--fg);
  font-size: 10.5px;
  font-weight: 500;
  white-space: nowrap;
}
.dock-btn:hover { background: var(--hover); border-color: var(--border-strong); }
.dock-btn.accent {
  background: var(--accent-bg);
  border-color: var(--accent-border);
  color: var(--accent);
  font-weight: 600;
}
.dock-btn.dock-link { padding: 0 6px; color: var(--accent); }

.kbd {
  display: inline-grid;
  place-items: center;
  min-width: 15px;
  height: 15px;
  padding: 0 3px;
  border-radius: 3.5px;
  background: color-mix(in srgb, var(--fg) 10%, transparent);
  color: var(--muted-fg);
  font-family: ui-monospace, "SF Mono", Menlo, monospace;
  font-size: 9.5px;
  font-weight: 650;
}
.kbd.on-primary {
  background: rgba(255, 255, 255, 0.22);
  color: var(--btn-primary-fg);
}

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
.empty-sub { font-size: 12px; }
.empty-jump-btn { margin-top: 12px; }

.error-banner {
  margin: 8px 14px 0;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--urgent-bg);
  border: 1px solid var(--urgent-border);
  color: var(--urgent);
  font-size: 12px;
}

.toast {
  position: fixed;
  left: 12px;
  right: 12px;
  bottom: 44px;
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
  color: var(--toast-action);
  font-weight: 650;
  font-size: 12px;
  padding: 2px 6px;
  border-radius: 4px;
  white-space: nowrap;
  flex: none;
}
.toast-undo:hover {
  text-decoration: underline;
}

/* 统一键盘焦点环：鼠标点击不触发，键盘导航清晰可见 */
.btn:focus-visible,
.btn-icon:focus-visible,
.tab:focus-visible,
.sem-chip:focus-visible,
.pri-pill:focus-visible,
.chk:focus-visible,
.ghost-btn:focus-visible,
.link-chip:focus-visible,
.preset-chip:focus-visible,
.dock-btn:focus-visible,
.menu-item:focus-visible,
.show-more-btn:focus-visible,
.toast-undo:focus-visible,
.bot-select:focus-visible,
.dispatch-select:focus-visible,
button.dispatch-pill:focus-visible {
  outline: 2px solid color-mix(in srgb, var(--ring) 70%, transparent);
  outline-offset: 1px;
}

@media (max-width: 460px) {
  .action-dock { padding: 0 10px; gap: 6px; }
  .dock-actions { gap: 3px; }
  .dock-btn { padding: 0 5px; gap: 3px; }
  .dock-btn-secondary {
    padding: 0 5px;
    gap: 0;
  }
  .dock-btn-secondary .dock-btn-label {
    display: none;
  }
}

@media (max-width: 450px) {
  .topbar { padding: 9px 10px 8px; }
  .btn, .btn-triage { padding: 0 7px; font-size: 11px; }
  .tab { font-size: 11px; gap: 2.5px; padding: 0 2px; }
  .tab-count { padding: 0 4px; font-size: 10px; }
}

.sync-banner .btn-soft { color: #93c5fd; }
:root.light .sync-banner .btn-soft { color: #1d4ed8; }

@media (max-width: 460px) {
  .sync-banner { flex-wrap: wrap; gap: 5px; }
  .sync-banner-text { flex: 1 1 100%; overflow-wrap: anywhere; }
  .sync-banner-actions { max-width: 100%; margin-left: auto; flex-wrap: wrap; }
  .sync-banner-actions .btn { max-width: 100%; white-space: normal; height: auto; min-height: 24px; overflow-wrap: anywhere; }
  .related-row { flex-wrap: wrap; }
  .related-row > span { flex: 1 1 100%; white-space: normal; overflow-wrap: anywhere; }
  .dispatch-select { min-width: 110px; max-width: 100%; flex: 1 1 135px; }
  .dispatch-quick-btn { max-width: 100%; overflow-wrap: anywhere; white-space: normal; height: auto; min-height: 24px; }
}

@media (max-width: 400px) {
  .triage-btn { padding: 4px 6px; gap: 4px; }
  .brand { gap: 6px; }
  .brand-title { font-size: 13px; }
  .topbar-actions { gap: 3px; }
  .topbar-actions .btn-icon { width: 25px; height: 25px; }
  .topbar-actions .btn { height: 25px; padding: 0 6px; }
  .btn-triage:not(.active) .triage-btn-label { display: none; }
  .btn-triage:not(.active) .triage-btn-count { display: inline; }
}

@media (max-width: 390px) {
  .tab { font-size: 10.5px; gap: 2px; padding: 0 2px; }
  .tab-count { font-size: 9.5px; padding: 0 3.5px; height: 14px; line-height: 14px; }
}

@media (max-width: 360px) {
  .btn-triage.active .triage-btn-label { display: none; }
  .tabs { gap: 1px; padding: 2px; }
  .tab { font-size: 10px; gap: 1.5px; padding: 0 1px; }
  .tab-count { font-size: 9px; padding: 0 3px; height: 13.5px; line-height: 13.5px; }
  .action-dock { padding: 0 8px; gap: 0; }
  .dock-left { display: none; }
  .dock-actions { flex: 1; gap: 3px; }
  .dock-btn { padding: 0 5px; gap: 3px; }
  .dock-btn-secondary { padding: 0 4px; gap: 0; }
}
`
