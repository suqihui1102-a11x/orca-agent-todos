import type { Strings } from '../i18n'
import type { TodoItem, TodoSection } from '../protocol'
import { el } from './dom'
import type { AppState } from './state'

export interface EditorHandlers {
  onCancel: () => void
  onSubmitCreate: () => void
  onSubmitEdit: (item: TodoItem) => void
  onReloadLatest: (latest: TodoItem) => void
  onForceOverwrite: (latest: TodoItem) => void
}

export function buildEditorForm(
  mode: 'create' | 'edit',
  state: AppState,
  verifiedBots: string[],
  s: Strings,
  handlers: EditorHandlers,
  item?: TodoItem
): HTMLElement {
  const form = el('div', { class: 'composer' })
  const head = el(
    'div',
    { class: 'composer-head' },
    el('span', undefined, mode === 'create' ? s.createHeading : s.editHeading),
    (() => {
      const cancel = el('button', { class: 'ghost-btn', type: 'button' }, s.cancel)
      cancel.addEventListener('click', handlers.onCancel)
      return cancel
    })()
  )
  form.append(head)

  // 冲突提示栏：同文件冲突允许“加载最新版本”或“明确强行覆盖”；跨台账冲突禁止跨文件强行覆盖
  if (state.editConflict) {
    const latest = mode === 'edit' && item && !state.editConflictCrossFile
      ? state.board?.items.find((i) => i.id === item.id)
      : undefined
    const conflictBox = el('div', {
      class: 'sync-banner',
      style: 'background:var(--note-bg);border-color:var(--note-border);margin:0;flex-direction:column;align-items:stretch;gap:6px;'
    })
    conflictBox.append(el('div', { class: 'sync-banner-text', style: 'font-weight:600;' }, state.editConflict))
    if (latest) {
      conflictBox.append(
        el(
          'div',
          { class: 'sync-banner-sub', style: 'white-space:normal;' },
          `${latest.title}${latest.detail ? ` — ${latest.detail}` : ''}${latest.note ? ` [📝 ${latest.note}]` : ''}`
        )
      )
      const actRow = el('div', { class: 'action-group' })
      const reloadBtn = el('button', { class: 'btn btn-xs', type: 'button' }, s.conflictReloadLatest)
      reloadBtn.addEventListener('click', () => handlers.onReloadLatest(latest))
      const forceBtn = el('button', { class: 'btn btn-primary btn-xs', type: 'button' }, s.conflictOverwriteAnyway)
      forceBtn.addEventListener('click', () => handlers.onForceOverwrite(latest))
      actRow.append(reloadBtn, forceBtn)
      conflictBox.append(actRow)
    }
    form.append(conflictBox)
  }

  const submitShortcut = (e: KeyboardEvent) => {
    if (!e.isComposing && (e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault()
      if (state.editConflictCrossFile) return
      if (mode === 'create') handlers.onSubmitCreate()
      else if (item) handlers.onSubmitEdit(item)
    }
  }

  const titleInput = el('input', {
    id: 'draft-title',
    class: 'input',
    type: 'text',
    placeholder: s.titlePlaceholder,
    value: state.draft.title
  })
  titleInput.addEventListener('input', () => {
    state.draft.title = titleInput.value
  })
  titleInput.addEventListener('keydown', submitShortcut)
  form.append(titleInput)

  const row1 = el('div', { class: 'field-row' })
  const secSelect = el('select', { class: 'select field-half' })
  for (const [val, label] of [
    ['urgent', s.optUrgent],
    ['todo', s.optTodo],
    ['done', s.optDone]
  ] as const) {
    secSelect.append(el('option', { value: val, selected: state.draft.section === val }, label))
  }
  secSelect.addEventListener('change', () => {
    state.draft.section = secSelect.value as TodoSection
  })

  const botSelect = el('select', { class: 'select field-half' })
  botSelect.append(el('option', { value: '', selected: state.draft.suggestedBot === '' }, s.botNone))
  const botNames = [...verifiedBots]
  if (state.draft.suggestedBot && !botNames.includes(state.draft.suggestedBot)) {
    botNames.unshift(state.draft.suggestedBot)
  }
  for (const b of botNames) {
    botSelect.append(el('option', { value: b, selected: state.draft.suggestedBot === b }, `${s.botSuggestPrefix}${b}`))
  }
  botSelect.addEventListener('change', () => {
    state.draft.suggestedBot = botSelect.value
  })
  row1.append(secSelect, botSelect)
  form.append(row1)

  const sourceInput = el('input', {
    class: 'input',
    type: 'text',
    placeholder: s.sourcePlaceholder,
    value: state.draft.source
  })
  sourceInput.addEventListener('input', () => {
    state.draft.source = sourceInput.value
  })
  form.append(sourceInput)

  const detailInput = el('textarea', { class: 'textarea', placeholder: s.detailPlaceholder })
  detailInput.value = state.draft.detail
  detailInput.addEventListener('input', () => {
    state.draft.detail = detailInput.value
  })
  detailInput.addEventListener('keydown', submitShortcut)
  form.append(detailInput)

  const noteInput = el('input', {
    class: 'input',
    type: 'text',
    placeholder: s.notePlaceholder,
    value: state.draft.note
  })
  noteInput.addEventListener('input', () => {
    state.draft.note = noteInput.value
  })
  noteInput.addEventListener('keydown', submitShortcut)
  form.append(noteInput)

  const linkRow = el('div', { class: 'field-row' })
  const linkLabel = el('input', {
    class: 'input',
    style: 'width: 100px; flex: none;',
    type: 'text',
    placeholder: s.linkLabelPlaceholder,
    value: state.draft.linkLabel
  })
  linkLabel.addEventListener('input', () => {
    state.draft.linkLabel = linkLabel.value
  })
  const linkUrl = el('input', {
    class: 'input',
    style: 'flex: 1; min-width: 140px;',
    type: 'url',
    placeholder: s.linkUrlPlaceholder,
    value: state.draft.linkUrl
  })
  linkUrl.addEventListener('input', () => {
    state.draft.linkUrl = linkUrl.value
  })
  linkRow.append(linkLabel, linkUrl)
  form.append(linkRow)

  const footer = el('div', { class: 'composer-footer' })
  const defBot = mode === 'create' ? state.draftNotifyBot : state.board?.effectiveDefaultBot || ''
  if (mode === 'create' && defBot) {
    const chk = el('input', { type: 'checkbox', checked: state.draft.notifyDefaultBot })
    chk.addEventListener('change', () => {
      state.draft.notifyDefaultBot = chk.checked
    })
    footer.append(el('label', { class: 'check-label' }, chk, s.notifyAfterCreate(defBot)))
  } else {
    footer.append(el('span', { style: 'font-size: 11px; color: var(--muted-fg);' }, s.shortcutHint))
  }

  const saveBtn = el(
    'button',
    { class: 'btn btn-primary btn-xs', type: 'button', disabled: state.busy || state.editConflictCrossFile },
    mode === 'create' ? s.addSubmit : s.saveSubmit
  )
  saveBtn.addEventListener('click', () => {
    if (state.editConflictCrossFile) return
    if (mode === 'create') handlers.onSubmitCreate()
    else if (item) handlers.onSubmitEdit(item)
  })
  footer.append(saveBtn)
  form.append(footer)

  return form
}
