import type { Strings } from '../i18n'
import type { AgentAccess, LanguageMode } from '../protocol'
import { el } from './dom'
import type { AppState } from './state'

export interface SettingsHandlers {
  onClose: () => void
  onSave: () => void
}

export function buildSettingsDrawer(
  state: AppState,
  verifiedBots: string[],
  s: Strings,
  handlers: SettingsHandlers
): HTMLElement {
  const box = el('div', { class: 'composer' })
  box.append(
    el(
      'div',
      { class: 'composer-head' },
      el('span', undefined, s.settingsTitle),
      (() => {
        const close = el('button', { class: 'ghost-btn', type: 'button' }, s.cancel)
        close.addEventListener('click', handlers.onClose)
        return close
      })()
    )
  )

  box.append(el('label', { class: 'field-label' }, s.settingsPathLabel))
  const pathInput = el('input', {
    class: 'input',
    type: 'text',
    value: state.settingsDraft.todoFilePath,
    placeholder: '~/orca/TODO.md'
  })
  pathInput.addEventListener('input', () => {
    state.settingsDraft.todoFilePath = pathInput.value
  })
  box.append(pathInput, el('div', { class: 'field-hint' }, s.settingsPathHint))

  const row = el('div', { class: 'field-row' })
  const botCol = el('div', { class: 'field-half', style: 'display:flex;flex-direction:column;gap:5px;' })
  botCol.append(el('label', { class: 'field-label', style: 'margin-bottom:0;' }, s.settingsBotLabel))
  const botSelect = el('select', { class: 'select' })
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
  botCol.append(botSelect)

  const langCol = el('div', { class: 'field-half', style: 'display:flex;flex-direction:column;gap:5px;' })
  langCol.append(el('label', { class: 'field-label', style: 'margin-bottom:0;' }, s.settingsLangLabel))
  const langSelect = el('select', { class: 'select' })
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
  langCol.append(langSelect)
  row.append(botCol, langCol)
  box.append(row)

  const access = el('select', { class: 'select' })
  for (const [value, label] of Object.entries(s.settingsAccessModes)) {
    access.append(el('option', { value, selected: state.settingsDraft.agentAccess === value }, label))
  }
  access.addEventListener('change', () => {
    state.settingsDraft.agentAccess = access.value as AgentAccess
  })
  box.append(el('label', { class: 'field-label' }, s.settingsAccessLabel), access)

  const pollRow = el('div', { class: 'field-row', style: 'align-items:center;' })
  pollRow.append(el('label', { class: 'field-label', style: 'margin-bottom:0;white-space:nowrap;' }, s.settingsPollLabel))
  const pollInput = el('input', {
    class: 'input',
    type: 'number',
    'aria-label': s.settingsPollLabel,
    min: '2',
    max: '120',
    value: String(state.settingsDraft.pollIntervalSec),
    style: 'width:84px;flex:none;'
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
  box.append(pollRow)

  const notifyChk = el('input', { type: 'checkbox', checked: state.settingsDraft.notifyOnUrgent })
  notifyChk.addEventListener('change', () => {
    state.settingsDraft.notifyOnUrgent = notifyChk.checked
  })

  const saveBtn = el('button', { class: 'btn btn-primary btn-xs', type: 'button', disabled: state.busy }, s.settingsSave)
  saveBtn.addEventListener('click', handlers.onSave)

  box.append(
    el('div', { class: 'composer-footer' }, el('label', { class: 'check-label' }, notifyChk, s.settingsNotifyLabel), saveBtn)
  )
  return box
}
