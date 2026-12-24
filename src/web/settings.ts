import type { Strings } from '../i18n'
import type { AgentAccess, LanguageMode } from '../protocol'
import { el } from './dom'
import type { AppState } from './state'

export interface SettingsHandlers {
  onClose: () => void
  onSave: () => void
}

/** macOS 风格圆润滑动开关（保留原生 checkbox 语义与无障碍键盘支持） */
function buildMacSwitch(
  checked: boolean,
  label: string,
  onChange: (next: boolean) => void,
  hint?: string,
  tone: 'green' | 'accent' = 'green'
): HTMLElement {
  const input = el('input', {
    type: 'checkbox',
    class: 'mac-switch-input',
    checked,
    'aria-label': label
  })
  input.addEventListener('change', () => onChange(input.checked))
  const track = el('span', { class: `mac-switch-track ${tone}`, 'aria-hidden': 'true' }, el('span', { class: 'mac-switch-knob' }))
  const toggle = el('label', { class: 'mac-switch' }, input, track)

  const textCol = el(
    'div',
    { class: 'settings-row-text' },
    el('span', { class: 'settings-row-label' }, label),
    hint ? el('span', { class: 'field-hint' }, hint) : null
  )
  return el('div', { class: 'settings-inset-row is-toggle' }, textCol, toggle)
}

export function buildSettingsDrawer(
  state: AppState,
  verifiedBots: string[],
  s: Strings,
  handlers: SettingsHandlers
): HTMLElement {
  const box = el('div', { class: 'composer settings-view' })
  box.append(
    el(
      'div',
      { class: 'composer-head settings-head' },
      el('span', { class: 'settings-head-title' }, s.settingsTitle),
      (() => {
        const close = el('button', { class: 'ghost-btn settings-close-btn', type: 'button' }, s.cancel)
        close.addEventListener('click', handlers.onClose)
        return close
      })()
    )
  )

  // 1. 文件与同步（macOS Sequoia Grouped Inset 卡片）
  const fileSec = el('section', { class: 'settings-section' })
  fileSec.append(el('div', { class: 'settings-group-title' }, s.settingsGroupFile))
  const fileCard = el('div', { class: 'settings-group' })

  const pathField = el('div', { class: 'settings-inset-row is-stack' })
  pathField.append(el('label', { class: 'settings-row-label', for: 'settings-todo-path' }, s.settingsPathLabel))
  const pathInput = el('input', {
    id: 'settings-todo-path',
    class: 'input',
    type: 'text',
    value: state.settingsDraft.todoFilePath,
    placeholder: '~/orca/TODO.md'
  })
  pathInput.addEventListener('input', () => {
    state.settingsDraft.todoFilePath = pathInput.value
  })
  pathField.append(pathInput, el('div', { class: 'field-hint' }, s.settingsPathHint))

  const pollRow = el('div', { class: 'settings-inset-row' })
  pollRow.append(el('label', { class: 'settings-row-label', for: 'settings-poll-sec' }, s.settingsPollLabel))
  const pollInput = el('input', {
    id: 'settings-poll-sec',
    class: 'input settings-poll-input',
    type: 'number',
    'aria-label': s.settingsPollLabel,
    min: '2',
    max: '120',
    value: String(state.settingsDraft.pollIntervalSec)
  })
  pollInput.addEventListener('input', () => {
    if (pollInput.value === '') return
    const n = Number(pollInput.value)
    if (Number.isFinite(n)) state.settingsDraft.pollIntervalSec = Math.max(2, Math.min(120, Math.round(n)))
  })
  pollInput.addEventListener('blur', () => {
    pollInput.value = String(state.settingsDraft.pollIntervalSec)
  })
  pollRow.append(pollInput)

  const notifyRow = buildMacSwitch(
    state.settingsDraft.notifyOnUrgent,
    s.settingsNotifyLabel,
    (next) => {
      state.settingsDraft.notifyOnUrgent = next
    },
    undefined,
    'green'
  )

  fileCard.append(pathField, pollRow, notifyRow)
  fileSec.append(fileCard)
  box.append(fileSec)

  // 2. Bot Inbox 与 Agent 协作
  const agentSec = el('section', { class: 'settings-section' })
  agentSec.append(el('div', { class: 'settings-group-title' }, s.settingsGroupAgent))
  const agentCard = el('div', { class: 'settings-group' })

  const inboxAutoRow = buildMacSwitch(
    state.settingsDraft.inboxAutoComplete,
    s.settingsInboxAutoLabel,
    (next) => {
      state.settingsDraft.inboxAutoComplete = next
    },
    s.settingsInboxAutoHint,
    'green'
  )

  const botField = el('div', { class: 'settings-inset-row is-stack' })
  botField.append(el('label', { class: 'settings-row-label', for: 'settings-default-bot' }, s.settingsBotLabel))
  const botSelect = el('select', { id: 'settings-default-bot', class: 'select' })
  botSelect.append(el('option', { value: '', selected: state.settingsDraft.defaultBot === '' }, s.settingsBotAuto))
  if (state.settingsDraft.defaultBot && !verifiedBots.includes(state.settingsDraft.defaultBot)) {
    botSelect.append(
      el(
        'option',
        { value: state.settingsDraft.defaultBot, selected: true },
        `${state.settingsDraft.defaultBot} (${s.unverifiedBotTag})`
      )
    )
  }
  for (const b of verifiedBots) {
    botSelect.append(el('option', { value: b, selected: state.settingsDraft.defaultBot === b }, b))
  }
  botSelect.addEventListener('change', () => {
    state.settingsDraft.defaultBot = botSelect.value
  })
  botField.append(botSelect)

  const accessField = el('div', { class: 'settings-inset-row is-stack' })
  accessField.append(el('label', { class: 'settings-row-label', for: 'settings-agent-access' }, s.settingsAccessLabel))
  const access = el('select', { id: 'settings-agent-access', class: 'select' })
  for (const [value, label] of Object.entries(s.settingsAccessModes)) {
    access.append(el('option', { value, selected: state.settingsDraft.agentAccess === value }, label))
  }
  access.addEventListener('change', () => {
    state.settingsDraft.agentAccess = access.value as AgentAccess
  })
  accessField.append(access)

  agentCard.append(inboxAutoRow, botField, accessField)
  agentSec.append(agentCard)
  box.append(agentSec)

  // 3. 界面
  const uiSec = el('section', { class: 'settings-section' })
  uiSec.append(el('div', { class: 'settings-group-title' }, s.settingsGroupUi))
  const uiCard = el('div', { class: 'settings-group' })
  const langField = el('div', { class: 'settings-inset-row' })
  langField.append(el('label', { class: 'settings-row-label', for: 'settings-language' }, s.settingsLangLabel))
  const langSelect = el('select', { id: 'settings-language', class: 'select settings-compact-select' })
  for (const [val, label] of [
    ['auto', 'Auto'],
    ['en', 'English'],
    ['zh-CN', '简体中文']
  ] as const) {
    langSelect.append(el('option', { value: val, selected: state.settingsDraft.language === val }, label))
  }
  langSelect.addEventListener('change', () => {
    state.settingsDraft.language = langSelect.value as LanguageMode
  })
  langField.append(langSelect)
  uiCard.append(langField)
  uiSec.append(uiCard)
  box.append(uiSec)

  const saveBtn = el('button', { class: 'btn btn-primary settings-save-btn', type: 'button', disabled: state.busy }, s.settingsSave)
  saveBtn.addEventListener('click', handlers.onSave)

  box.append(el('div', { class: 'composer-footer settings-footer' }, saveBtn))
  return box
}
