export const STYLES = `
:root {
  --canvas: var(--orca-background, #16171a);
  --surface: var(--orca-card, #1f2126);
  --surface-2: color-mix(in srgb, var(--orca-muted, #282b32) 86%, var(--canvas));
  --surface-elevated: color-mix(in srgb, var(--orca-muted, #262930) 74%, var(--surface));
  --surface-raised: color-mix(in srgb, var(--orca-muted, #2c303a) 88%, var(--surface));
  --fg: var(--orca-card-foreground, var(--orca-foreground, #f1f2f5));
  --muted-fg: var(--orca-muted-foreground, #9096a3);
  --subtle-fg: color-mix(in srgb, var(--muted-fg) 84%, transparent);
  --muted: var(--orca-muted, #262930);
  --border: var(--orca-border, rgba(255, 255, 255, 0.08));
  --border-soft: rgba(255, 255, 255, 0.06);
  --border-strong: color-mix(in srgb, var(--fg) 16%, transparent);
  --hover: color-mix(in srgb, var(--orca-accent, #ffffff) 6%, transparent);
  --input-bg: color-mix(in srgb, var(--orca-input, #252830) 85%, var(--surface));
  --ring: var(--orca-ring, #6e8efb);

  --urgent: #f87171;
  --urgent-bg: rgba(248, 113, 113, 0.13);
  --urgent-border: rgba(248, 113, 113, 0.28);

  --doing: #60a5fa;
  --doing-bg: rgba(96, 165, 250, 0.13);
  --doing-border: rgba(96, 165, 250, 0.28);

  --todo: #fbbf24;
  --todo-bg: rgba(251, 191, 36, 0.13);
  --todo-border: rgba(251, 191, 36, 0.26);

  --done: #34d399;
  --done-bg: rgba(52, 211, 153, 0.13);
  --done-border: rgba(52, 211, 153, 0.26);
  --done-btn-fg: #052e16;

  --accent: #6e8efb;
  --accent-bg: rgba(110, 142, 251, 0.14);
  --accent-border: rgba(110, 142, 251, 0.28);

  /* 语义对比度令牌：确保深色主按钮、已结项对勾与反色 Toast 撤销均满足 WCAG AA */
  --btn-primary-bg: #3b63f6;
  --btn-primary-fg: #ffffff;
  --check-bg: var(--done);
  --check-fg: #052e16;
  --toast-action: #2563eb;
  --toggle-off: rgba(255, 255, 255, 0.16);
  --toggle-knob: #ffffff;

  --bot-0: #60a5fa;
  --bot-1: #c084fc;
  --bot-2: #34d399;
  --bot-3: #f472b6;
  --bot-4: #fb923c;
  --bot-5: #a78bfa;

  --note-bg: rgba(251, 191, 36, 0.08);
  --note-border: rgba(251, 191, 36, 0.20);
  --group-shadow: 0 1px 2px rgba(0, 0, 0, 0.34), 0 6px 20px rgba(0, 0, 0, 0.20);
  --elevated-shadow: 0 10px 28px rgba(0, 0, 0, 0.36), 0 1px 3px rgba(0, 0, 0, 0.22);
  --menu-shadow: 0 10px 26px rgba(0, 0, 0, 0.42);
  --radius: 14px;
  --dock-h: 36px;
}

:root.light {
  --canvas: var(--orca-background, #f3f4f7);
  --surface: var(--orca-card, #ffffff);
  --surface-2: color-mix(in srgb, var(--orca-muted, #e9ecf1) 92%, var(--canvas));
  --surface-elevated: color-mix(in srgb, var(--orca-muted, #f0f2f6) 76%, var(--surface));
  --surface-raised: var(--orca-popover, #ffffff);
  --fg: var(--orca-card-foreground, var(--orca-foreground, #14171f));
  --muted-fg: var(--orca-muted-foreground, #606775);
  --subtle-fg: color-mix(in srgb, var(--muted-fg) 84%, transparent);
  --muted: var(--orca-muted, #eceff4);
  --border: var(--orca-border, rgba(15, 23, 42, 0.08));
  --border-soft: rgba(15, 23, 42, 0.06);
  --border-strong: rgba(15, 23, 42, 0.16);
  --hover: rgba(15, 23, 42, 0.038);
  --input-bg: color-mix(in srgb, var(--orca-input, #f4f6f9) 82%, var(--surface));

  --urgent: #dc2626;
  --urgent-bg: rgba(220, 38, 38, 0.09);
  --urgent-border: rgba(220, 38, 38, 0.22);

  --doing: #2563eb;
  --doing-bg: rgba(37, 99, 235, 0.09);
  --doing-border: rgba(37, 99, 235, 0.22);

  --todo: #d97706;
  --todo-bg: rgba(217, 119, 6, 0.10);
  --todo-border: rgba(217, 119, 6, 0.22);

  --done: #16a34a;
  --done-bg: rgba(22, 163, 74, 0.10);
  --done-border: rgba(22, 163, 74, 0.22);
  --done-btn-fg: #ffffff;

  --accent: #3b63f6;
  --accent-bg: rgba(59, 99, 246, 0.10);
  --accent-border: rgba(59, 99, 246, 0.22);

  --btn-primary-bg: #3b63f6;
  --btn-primary-fg: #ffffff;
  --check-bg: #16a34a;
  --check-fg: #ffffff;
  --toast-action: #60a5fa;
  --toggle-off: rgba(15, 23, 42, 0.16);
  --toggle-knob: #ffffff;

  --bot-0: #075f92;
  --bot-1: #7c3aed;
  --bot-2: #06684a;
  --bot-3: #ac175c;
  --bot-4: #a13e09;
  --bot-5: #4f46e5;

  --note-bg: rgba(217, 119, 6, 0.07);
  --note-border: rgba(217, 119, 6, 0.18);
  --group-shadow: 0 1px 2px rgba(15, 23, 42, 0.05), 0 4px 14px rgba(15, 23, 42, 0.045);
  --elevated-shadow: 0 10px 26px rgba(15, 23, 42, 0.09), 0 1px 3px rgba(15, 23, 42, 0.06);
  --menu-shadow: 0 10px 24px rgba(15, 23, 42, 0.14);
}

* { box-sizing: border-box; }
[hidden] { display: none !important; }

html, body {
  margin: 0;
  padding: 0;
  background: var(--canvas);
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
  padding-bottom: 16px;
}
:root.has-dock .app {
  padding-bottom: calc(var(--dock-h) + 24px);
}

/* ── Sticky Topbar (方向 B：Things 3 / macOS 柔和留白风，极净两层) ── */
.topbar {
  position: sticky;
  top: 0;
  z-index: 24;
  background: color-mix(in srgb, var(--canvas) 94%, transparent);
  backdrop-filter: blur(14px);
  border-bottom: none;
  padding: 16px 16px 10px;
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
  display: none;
}

.brand-title {
  font-size: 15px;
  font-weight: 650;
  letter-spacing: -0.02em;
  margin: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.sync-meta {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  color: var(--muted-fg);
  margin-top: 2px;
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
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--done);
  flex: none;
}
.sync-dot.is-warn { background: var(--todo); }
.sync-dot.is-error { background: var(--urgent); }

.topbar-actions {
  display: flex;
  align-items: center;
  gap: 5px;
  flex: none;
}

.topbar-quiet-btn {
  position: relative;
  color: var(--subtle-fg);
}
.topbar-quiet-btn.has-filter::after {
  content: "";
  position: absolute;
  top: 5px;
  right: 5px;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--accent);
}

.topbar-menu-wrap {
  position: relative;
}
.topbar-menu {
  position: absolute;
  right: 0;
  top: calc(100% + 6px);
  z-index: 40;
  min-width: 176px;
  padding: 5px;
  border-radius: 13px;
  background: var(--surface-raised);
  border: 1px solid var(--border);
  box-shadow: var(--menu-shadow);
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.menu-divider {
  height: 1px;
  margin: 4px 6px;
  background: var(--border-soft);
}
.menu-item-grow {
  flex: 1;
}
.menu-check {
  color: var(--accent);
  font-weight: 650;
  font-size: 11px;
}

.new-pill-btn {
  height: 29px;
  padding: 0 12px;
  border-radius: 999px;
  background: var(--accent);
  color: #ffffff;
  font-size: 12px;
  font-weight: 560;
  box-shadow: none;
}
.new-pill-btn:hover {
  background: color-mix(in srgb, var(--accent) 88%, #000000);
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
  height: 28px;
  padding: 0 11px;
  border-radius: 999px;
  border: 1px solid transparent;
  background: var(--surface-2);
  font-size: 11.5px;
  font-weight: 550;
  transition: background 0.14s ease, box-shadow 0.14s ease, transform 0.08s ease;
  white-space: nowrap;
}
.btn:hover { background: color-mix(in srgb, var(--fg) 10%, var(--surface-2)); }
.btn:active { transform: translateY(0.5px); }
.btn:disabled { opacity: 0.45; cursor: not-allowed; }

.btn-primary {
  background: var(--btn-primary-bg);
  border-color: transparent;
  color: var(--btn-primary-fg);
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(59, 99, 246, 0.28);
}
.btn-primary:hover {
  background: color-mix(in srgb, var(--btn-primary-bg) 88%, #000000);
  border-color: transparent;
}

.btn-soft {
  background: var(--accent-bg);
  border-color: transparent;
  color: var(--accent);
  font-weight: 600;
}
.btn-soft:hover {
  background: color-mix(in srgb, var(--accent) 20%, transparent);
}

.btn-triage {
  background: var(--surface-2);
  border-color: transparent;
  color: var(--fg);
  padding: 0 9px;
}
.triage-btn-count {
  display: none;
  font-variant-numeric: tabular-nums;
}
.btn-triage.active {
  background: var(--accent-bg);
  color: var(--accent);
  font-weight: 600;
}

.btn-icon {
  width: 28px;
  height: 28px;
  padding: 0;
  border-radius: 999px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--muted-fg);
  display: grid;
  place-items: center;
  transition: background 0.14s ease, color 0.14s ease;
}
.btn-icon:hover, .btn-icon.active {
  background: var(--surface-2);
  color: var(--fg);
}

.btn-xs {
  height: 24px;
  padding: 0 10px;
  font-size: 11px;
  border-radius: 999px;
}

.btn-danger {
  color: var(--urgent);
  border-color: transparent;
  background: var(--urgent-bg);
}

.tabs {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 3px;
  margin-top: 12px;
  padding: 3.5px;
  background: var(--surface-2);
  border-radius: 12px;
}

.tab {
  display: flex;
  align-items: center;
  justify-content: center;
  min-width: 0;
  overflow: hidden;
  height: 27px;
  padding: 0 4px;
  border: none;
  border-radius: 9px;
  background: transparent;
  color: var(--muted-fg);
  font-size: 12px;
  font-weight: 500;
  transition: background 0.14s ease, color 0.14s ease, box-shadow 0.14s ease;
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
  font-weight: 580;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.14);
}

.filter-tray {
  margin-top: 10px;
}

.toolbar {
  display: flex;
  align-items: center;
  gap: 7px;
  margin-top: 8px;
}

.search-wrap {
  position: relative;
  flex: 1;
  min-width: 0;
}
.search-icon {
  position: absolute;
  left: 10px;
  top: 50%;
  transform: translateY(-50%);
  color: var(--muted-fg);
  pointer-events: none;
  display: flex;
}
.search-input {
  width: 100%;
  height: 30px;
  padding: 0 10px 0 28px;
  border-radius: 10px;
  border: 1px solid transparent;
  background: var(--surface);
  box-shadow: var(--group-shadow);
  color: var(--fg);
  font-size: 12px;
  outline: none;
  transition: border-color 0.14s ease, box-shadow 0.14s ease;
}
.search-input:focus { border-color: var(--ring); }
.search-input::placeholder { color: var(--muted-fg); }

.bot-select {
  height: 30px;
  padding: 0 9px;
  border-radius: 10px;
  border: 1px solid transparent;
  background: var(--surface);
  box-shadow: var(--group-shadow);
  color: var(--fg);
  font-size: 11.5px;
  outline: none;
  max-width: 112px;
}
.bot-select:focus,
.dispatch-select:focus {
  border-color: var(--ring);
}

.semantic-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 8px;
  flex-wrap: wrap;
}
.sem-chip {
  height: 23px;
  padding: 0 10px;
  border-radius: 999px;
  border: 1px solid transparent;
  background: var(--surface-2);
  color: var(--muted-fg);
  font-size: 11px;
  font-weight: 500;
  transition: all 0.12s ease;
}
.sem-chip:hover { color: var(--fg); }
.sem-chip.active {
  background: var(--accent-bg);
  color: var(--accent);
  font-weight: 600;
}
.search-trunc-hint {
  font-size: 10.5px;
  color: var(--todo);
  margin-left: auto;
}

/* ── Quick Capture (Things 3 柔和圆角卡片) ── */
.quick-capture-wrap {
  padding: 10px 14px 2px;
}
.quick-capture {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 36px;
  padding: 0 12px;
  border-radius: 12px;
  border: 1px solid transparent;
  background: var(--surface);
  box-shadow: var(--group-shadow);
  transition: border-color 0.14s ease, box-shadow 0.14s ease;
}
.quick-capture:hover {
  border-color: var(--border);
}
.quick-capture:focus-within {
  border-color: var(--ring);
}
.quick-capture-icon {
  color: var(--accent);
  display: flex;
  flex: none;
  opacity: 0.9;
}
.quick-capture-input {
  flex: 1;
  min-width: 0;
  border: none;
  background: transparent;
  color: var(--fg);
  font: inherit;
  font-size: 12.5px;
  outline: none;
  padding: 7px 0;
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
  padding: 1.5px 7px;
  border-radius: 999px;
}
.qc-tag.urgent { background: var(--urgent-bg); color: var(--urgent); }
.qc-tag.bot { background: var(--accent-bg); color: var(--accent); }

/* ── Banners & Composer ── */
.sync-banner {
  margin: 10px 14px 0;
  padding: 9px 12px;
  border-radius: 13px;
  background: color-mix(in srgb, var(--accent-bg) 52%, var(--surface));
  border: none;
  box-shadow: var(--group-shadow);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.sync-banner.is-warn {
  background: color-mix(in srgb, var(--note-bg) 70%, var(--surface));
}
.sync-banner.conflict-box {
  background: color-mix(in srgb, var(--note-bg) 75%, var(--surface));
  margin: 0;
  flex-direction: column;
  align-items: stretch;
  gap: 6px;
}
.sync-banner-text {
  font-size: 11.5px;
  color: var(--fg);
  min-width: 0;
}
.sync-banner-title {
  font-weight: 600;
}
.sync-banner-sub {
  font-size: 11px;
  color: var(--muted-fg);
  margin-top: 2px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.conflict-preview {
  white-space: normal;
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
.link-field-row {
  align-items: stretch;
}
.link-label-input {
  flex: 0 1 110px;
  min-width: 84px;
}
.link-url-input {
  flex: 2 1 160px;
  min-width: 0;
}
.shortcut-hint {
  font-size: 11px;
  color: var(--muted-fg);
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

/* ── macOS Sequoia Grouped Inset Settings Sheet ── */
.composer.settings-view {
  margin: 4px 14px 12px;
  padding: 4px 0 8px;
  border-radius: 0;
  background: transparent;
  border: none;
  box-shadow: none;
  gap: 16px;
}
.settings-head {
  padding: 2px 2px 0;
}
.settings-head-title {
  font-size: 14px;
  font-weight: 650;
  letter-spacing: -0.015em;
}
.settings-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.settings-group-title {
  font-size: 11.5px;
  font-weight: 560;
  color: var(--muted-fg);
  padding: 0 4px;
}
.settings-group {
  display: flex;
  flex-direction: column;
  background: var(--surface);
  border-radius: 14px;
  box-shadow: var(--group-shadow);
  overflow: hidden;
}
.settings-inset-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 13px;
}
.settings-inset-row + .settings-inset-row {
  border-top: 1px solid var(--border-soft);
}
.settings-inset-row.is-stack {
  flex-direction: column;
  align-items: stretch;
  gap: 6px;
}
.settings-inset-row.is-toggle {
  align-items: center;
}
.settings-row-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
}
.settings-row-label {
  font-size: 12.5px;
  font-weight: 520;
  color: var(--fg);
  line-height: 1.35;
}
.settings-inset-row .field-hint {
  margin-top: 0;
  line-height: 1.4;
}
.settings-compact-select {
  width: auto;
  min-width: 112px;
  flex: none;
  border-radius: 8px;
  background: var(--surface-2);
  border-color: transparent;
}
input.input.settings-poll-input {
  width: 72px;
  flex: none;
  text-align: center;
  font-variant-numeric: tabular-nums;
  border-radius: 8px;
  background: var(--surface-2);
  border-color: transparent;
}
.composer-footer.settings-footer {
  justify-content: flex-end;
  padding-top: 2px;
  border-top: none;
}
.settings-save-btn {
  height: 30px;
  padding: 0 16px;
  font-size: 12px;
}

/* ── macOS 圆润滑动开关 ── */
.mac-switch {
  position: relative;
  display: inline-flex;
  align-items: center;
  flex: none;
  cursor: pointer;
}
.mac-switch-input {
  position: absolute;
  opacity: 0;
  width: 34px;
  height: 20px;
  margin: 0;
  cursor: pointer;
}
.mac-switch-track {
  position: relative;
  width: 34px;
  height: 20px;
  border-radius: 999px;
  background: var(--toggle-off);
  transition: background 0.18s ease;
  display: inline-block;
}
.mac-switch-knob {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: var(--toggle-knob);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.24);
  transition: transform 0.18s cubic-bezier(0.22, 1, 0.36, 1);
}
.mac-switch-input:checked + .mac-switch-track.green {
  background: var(--done);
}
.mac-switch-input:checked + .mac-switch-track.accent {
  background: var(--accent);
}
.mac-switch-input:checked + .mac-switch-track .mac-switch-knob {
  transform: translateX(14px);
}
.mac-switch-input:focus-visible + .mac-switch-track {
  outline: 2px solid color-mix(in srgb, var(--ring) 70%, transparent);
  outline-offset: 2px;
}

/* ── Things 3 / macOS 无硬边框柔和分组列表 ── */
.content {
  padding: 6px 16px 20px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.section-group {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.section-group.is-collapsed + .section-group.is-collapsed {
  margin-top: -6px;
}

.section-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 2px 4px;
}

.section-toggle {
  width: 100%;
  border: 1px solid transparent;
  border-radius: 9px;
  background: transparent;
  text-align: left;
  transition: background 0.14s ease, color 0.14s ease;
}
.section-toggle:hover {
  background: var(--hover);
}
.section-toggle:hover .section-title {
  color: var(--fg);
}
.section-toggle:focus-visible {
  outline: none;
  border-color: var(--ring);
}
.section-group.is-collapsed .section-toggle {
  padding: 10px 14px;
  border-radius: 15px;
  background: var(--surface);
  box-shadow: var(--group-shadow);
}
.section-group.is-collapsed .section-toggle:hover {
  background: color-mix(in srgb, var(--hover) 72%, var(--surface));
}

.section-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 520;
  color: var(--muted-fg);
}

.section-chevron {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--subtle-fg);
  transition: transform 0.14s ease, opacity 0.14s ease, color 0.14s ease;
  flex: none;
}
.section-chevron.is-quiet {
  opacity: 0;
}
.section-toggle:hover .section-chevron.is-quiet,
.section-toggle:focus-visible .section-chevron.is-quiet {
  opacity: 1;
}
.section-group.is-collapsed .section-chevron {
  transform: rotate(-90deg);
  opacity: 0.75;
}

.section-meta {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
}

.section-count {
  font-size: 11.5px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  color: var(--subtle-fg);
}

.section-collapsed-hint {
  font-size: 11px;
  font-weight: 500;
  color: var(--subtle-fg);
}
.section-toggle:hover .section-collapsed-hint {
  color: var(--muted-fg);
}

.sec-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex: none;
}
.sec-dot.urgent { background: var(--urgent); }
.sec-dot.doing { background: var(--doing); }
.sec-dot.todo { background: var(--muted-fg); }
.sec-dot.done { background: var(--done); }

/* 连续无硬边框圆角分组块（方向 B 招牌视觉） */
.row-list {
  display: flex;
  flex-direction: column;
  gap: 0;
  background: var(--surface);
  border-radius: 16px;
  box-shadow: var(--group-shadow);
}

.card-row {
  position: relative;
  border-radius: 0;
  border: 1px solid transparent;
  background: transparent;
  padding: 12px 14px;
  transition: background 0.14s ease, box-shadow 0.16s ease;
  cursor: pointer;
}
.card-row:first-child {
  border-top-left-radius: 16px;
  border-top-right-radius: 16px;
}
.card-row:last-child {
  border-bottom-left-radius: 16px;
  border-bottom-right-radius: 16px;
}
.card-row + .card-row::before {
  content: "";
  position: absolute;
  left: 0;
  right: 0;
  top: 0;
  height: 1px;
  background: var(--border-soft);
  pointer-events: none;
}
.card-row:hover {
  background: var(--hover);
}
.card-row.is-active {
  background: color-mix(in srgb, var(--accent-bg) 52%, transparent);
}
.card-row.is-expanded {
  padding: 13px 14px 13px;
  background: color-mix(in srgb, var(--surface-raised) 58%, var(--surface));
  cursor: default;
}

.card-main {
  display: flex;
  align-items: flex-start;
  gap: 12px;
}

.chk {
  width: 18px;
  height: 18px;
  margin-top: 1px;
  border-radius: 50%;
  border: 1.75px solid var(--muted-fg);
  background: transparent;
  display: grid;
  place-items: center;
  flex: none;
  padding: 0;
  transition: all 0.14s ease;
  color: var(--check-fg);
}
.chk.urgent-ring { border-color: var(--urgent); }
.chk.doing-ring { border-color: var(--doing); }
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

.card-title {
  margin: 0;
  font-size: 13px;
  font-weight: 520;
  color: var(--fg);
  line-height: 1.42;
  word-break: break-word;
}
.card-row.done .card-title {
  text-decoration: line-through;
  color: var(--muted-fg);
  font-weight: 480;
}

.card-subline {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 5px;
}
.subline-left {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1;
}

.time-text {
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  color: var(--subtle-fg);
  white-space: nowrap;
  flex: none;
}

.expanded-meta {
  margin-top: 8px;
}

.status-tag {
  font-size: 10.5px;
  font-weight: 540;
  padding: 1.5px 7px;
  border-radius: 999px;
  background: var(--surface-2);
  color: var(--muted-fg);
  white-space: nowrap;
}

.pill-action-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 26px;
  padding: 0 12px;
  border-radius: 999px;
  border: none;
  background: var(--surface-2);
  color: var(--fg);
  font-size: 11.5px;
  font-weight: 520;
  white-space: nowrap;
  transition: filter 0.14s ease, background 0.14s ease;
}
.pill-action-btn:hover { filter: brightness(1.06); }
.pill-action-btn:disabled { opacity: 0.5; cursor: wait; }
.pill-action-btn.is-accent {
  background: var(--accent-bg);
  color: var(--accent);
  font-weight: 580;
}
.pill-action-btn.is-accent.active {
  background: var(--accent);
  color: #ffffff;
}
.action-group.primary-pills {
  gap: 6px;
}

.meta-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 4px;
}

.source-chip {
  font-size: 11.5px;
  color: var(--muted-fg);
  max-width: 210px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 克制降噪的 Bot 标签，避免卡片变成彩虹贴纸 */
.bot-pill {
  font-size: 10.5px;
  font-weight: 520;
  padding: 1px 7px;
  border-radius: 999px;
  border: none;
  color: var(--muted-fg);
  background: var(--surface-2);
}
.bot-pill.dispatch-pill {
  color: var(--doing);
  background: var(--doing-bg);
}

.note-pill {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 10.5px;
  font-weight: 520;
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--note-bg);
  color: var(--todo);
}

/* ── Bot Inbox 实时关联状态条 + 一键结项按钮 ── */
.inbox-link-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 6px;
}
.inbox-status-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 100%;
  padding: 2.5px 8px;
  border-radius: 999px;
  border: none;
  font-size: 11px;
  font-weight: 540;
  transition: filter 0.14s ease, transform 0.08s ease;
}
.inbox-status-pill:hover { filter: brightness(1.06); }
.inbox-status-pill:disabled { opacity: 0.55; cursor: not-allowed; }
.inbox-status-pill.is-done { background: var(--done-bg); color: var(--done); }
.inbox-status-pill.is-needs-you { background: var(--todo-bg); color: var(--todo); }
.inbox-status-pill.is-working { background: var(--doing-bg); color: var(--doing); }
.inbox-status-pill.is-muted { background: var(--surface-2); color: var(--muted-fg); }
.inbox-status-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
  flex: none;
}
.inbox-status-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.inbox-complete-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 22px;
  padding: 0 10px;
  border-radius: 999px;
  border: none;
  background: var(--done);
  color: var(--done-btn-fg);
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
  flex: none;
  transition: filter 0.14s ease, transform 0.08s ease;
}
.inbox-complete-btn:hover { filter: brightness(1.05); }
.inbox-complete-btn:active { transform: translateY(0.5px); }
.inbox-complete-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.inbox-summary-box {
  margin-top: 8px;
  padding: 7px 10px;
  border-radius: 9px;
  background: var(--surface-2);
  color: var(--muted-fg);
  font-size: 11.5px;
  line-height: 1.45;
  word-break: break-word;
}
.inbox-summary-prefix {
  color: var(--fg);
  font-weight: 560;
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
  transition: border-color 0.14s ease, box-shadow 0.14s ease;
}
.inline-note-wrap:focus-within {
  border-color: var(--ring);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--ring) 22%, transparent);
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
  color: var(--muted-fg);
  border-color: transparent;
  background: transparent;
}
.card-row:hover .ghost-btn.agent-trigger,
.card-row.is-active .ghost-btn.agent-trigger,
.card-row.is-expanded .ghost-btn.agent-trigger,
.ghost-btn.agent-trigger:hover,
.ghost-btn.agent-trigger:focus-visible,
.ghost-btn.agent-trigger.active {
  color: var(--accent);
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
  border: 1px solid var(--border-strong);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.drawer-section {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.drawer-section-label {
  font-size: 10px;
  font-weight: 650;
  letter-spacing: 0.03em;
  color: var(--subtle-fg);
  text-transform: uppercase;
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
.triage-track {
  width: 100%;
  height: 3px;
  border-radius: 999px;
  background: var(--muted);
  overflow: hidden;
}
.triage-track-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--accent);
  transition: width 0.18s ease;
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
  height: var(--dock-h);
  padding: 0 14px;
  background: color-mix(in srgb, var(--canvas) 94%, transparent);
  backdrop-filter: blur(14px);
  border-top: 1px solid var(--border-soft);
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
  left: 14px;
  right: 14px;
  bottom: 14px;
  z-index: 50;
  padding: 9px 14px;
  border-radius: 12px;
  background: color-mix(in srgb, var(--fg) 94%, var(--surface));
  color: var(--surface);
  font-size: 12px;
  font-weight: 500;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.30);
}
:root.has-dock .toast {
  bottom: calc(var(--dock-h) + 8px);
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
button.dispatch-pill:focus-visible,
.inbox-status-pill:focus-visible,
.inbox-complete-btn:focus-visible {
  outline: 2px solid color-mix(in srgb, var(--ring) 70%, transparent);
  outline-offset: 1px;
}

.sync-banner .btn-soft { color: #93c5fd; }
:root.light .sync-banner .btn-soft { color: #1d4ed8; }

@media (max-width: 460px) {
  .topbar { padding: 14px 14px 9px; }
  .content { padding: 4px 14px 18px; }
  .quick-capture-wrap { padding: 6px 14px 2px; }
  .sync-banner { margin: 6px 14px 0; flex-wrap: wrap; gap: 5px; }
  .sync-banner-text { flex: 1 1 100%; overflow-wrap: anywhere; }
  .sync-banner-actions { max-width: 100%; margin-left: auto; flex-wrap: wrap; }
  .sync-banner-actions .btn { max-width: 100%; white-space: normal; height: auto; min-height: 24px; overflow-wrap: anywhere; }
  .tab { font-size: 11.5px; padding: 0 2px; }
  .related-row { flex-wrap: wrap; }
  .related-row > span { flex: 1 1 100%; white-space: normal; overflow-wrap: anywhere; }
  .dispatch-select { min-width: 110px; max-width: 100%; flex: 1 1 135px; }
  .dispatch-quick-btn { max-width: 100%; overflow-wrap: anywhere; white-space: normal; height: auto; min-height: 24px; }
  .action-dock { padding: 0 10px; gap: 6px; }
  .dock-actions { gap: 3px; }
  .dock-btn { padding: 0 5px; gap: 3px; }
  .dock-btn-secondary { padding: 0 5px; gap: 0; }
  .dock-btn-secondary .dock-btn-label { display: none; }
}

@media (max-width: 400px) {
  .triage-btn { padding: 4px 6px; gap: 4px; }
  .brand-title { font-size: 14.5px; }
  .topbar-actions { gap: 4px; }
  .topbar-actions .btn-icon { width: 26px; height: 26px; }
  .new-pill-btn { height: 27px; padding: 0 10px; font-size: 11.5px; }
  .tab { font-size: 11px; padding: 0 2px; }
  .link-field-row { flex-direction: column; }
  .link-label-input, .link-url-input { flex: none; width: 100%; }
}

@media (max-width: 360px) {
  .tabs { gap: 2px; padding: 3px; }
  .tab { font-size: 10.5px; padding: 0 1px; }
  .action-dock { padding: 0 8px; gap: 0; }
  .dock-left { display: none; }
  .dock-actions { flex: 1; gap: 3px; }
  .dock-btn { padding: 0 5px; gap: 3px; }
  .dock-btn-secondary { padding: 0 4px; gap: 0; }
}

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    transition-duration: 0.01ms !important;
    animation-duration: 0.01ms !important;
  }
}
`
