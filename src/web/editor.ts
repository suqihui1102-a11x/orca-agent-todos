import type { Strings } from '../i18n'
import type { TodoItem, TodoSection } from '../protocol'
import { el } from './dom'
import type { AppState } from './state'

export interface EditorHandlers {
  onCancel: () => void
  onToggleCreateDetails: () => void
  onSubmitCreate: () => void
  onSubmitEdit: (item: TodoItem) => void
  onReloadLatest: (latest: TodoItem) => void
  onForceOverwrite: (latest: TodoItem) => void
}

const VALID_HTTP_URL_RE = /^https?:\/\/\S+$/i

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
    const latest =
      mode === 'edit' && item && !state.editConflictCrossFile
        ? state.board?.items.find((i) => i.id === item.id)
        : undefined
    const conflictBox = el('div', {
      class: 'sync-banner conflict-box'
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

  const triggerSubmit = () => {
    if (state.editConflictCrossFile) return
    if (mode === 'create') handlers.onSubmitCreate()
    else if (item) handlers.onSubmitEdit(item)
  }

  const submitShortcut = (e: KeyboardEvent) => {
    if (!e.isComposing && (e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault()
      triggerSubmit()
    }
  }

  const titleInput = el('input', {
    id: 'draft-title',
    class: 'input composer-title-input',
    type: 'text',
    placeholder: s.titlePlaceholder,
    value: state.draft.title
  })
  titleInput.addEventListener('input', () => {
    state.draft.title = titleInput.value
  })
  titleInput.addEventListener('keydown', (e) => {
    if (e.isComposing) return
    if (e.key === 'Enter' && (mode === 'create' || e.metaKey || e.ctrlKey)) {
      e.preventDefault()
      triggerSubmit()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      handlers.onCancel()
    }
  })
  form.append(titleInput)

  const showFullFields = mode === 'edit' || state.createExpanded

  // 极简新建模式：标题下仅露优先级切换 + “+ 添加详情”折叠开关，其余高级字段按需展开
  if (mode === 'create') {
    const compactBar = el('div', { class: 'composer-compact-row' })
    const priGroup = el('div', { class: 'pri-toggle-group', role: 'group' })

    const todoPill = el(
      'button',
      { class: `pri-pill${state.draft.section === 'todo' ? ' active' : ''}`, type: 'button' },
      s.optTodo
    )
    const doingPill = el(
      'button',
      { class: `pri-pill doing${state.draft.section === 'doing' ? ' active' : ''}`, type: 'button' },
      s.optDoing
    )
    const urgentPill = el(
      'button',
      { class: `pri-pill urgent${state.draft.section === 'urgent' ? ' active' : ''}`, type: 'button' },
      s.optUrgent
    )
    const setPri = (sec: TodoSection) => {
      state.draft.section = sec
      todoPill.classList.toggle('active', sec === 'todo')
      doingPill.classList.toggle('active', sec === 'doing')
      urgentPill.classList.toggle('active', sec === 'urgent')
    }
    todoPill.addEventListener('click', () => setPri('todo'))
    doingPill.addEventListener('click', () => setPri('doing'))
    urgentPill.addEventListener('click', () => setPri('urgent'))
    priGroup.append(todoPill, doingPill, urgentPill)

    const toggleDetailsBtn = el(
      'button',
      { class: 'ghost-btn', type: 'button' },
      state.createExpanded ? s.hideDetailsToggle : s.addDetailsToggle
    )
    toggleDetailsBtn.addEventListener('click', handlers.onToggleCreateDetails)

    compactBar.append(priGroup, toggleDetailsBtn)
    form.append(compactBar)
  }

  if (showFullFields) {
    const row1 = el('div', { class: 'field-row' })
    if (mode === 'edit') {
      const secSelect = el('select', { class: 'select field-half' })
      for (const [val, label] of [
        ['urgent', s.optUrgent],
        ['doing', s.optDoing],
        ['todo', s.optTodo],
        ['done', s.optDone]
      ] as const) {
        secSelect.append(el('option', { value: val, selected: state.draft.section === val }, label))
      }
      secSelect.addEventListener('change', () => {
        state.draft.section = secSelect.value as TodoSection
      })
      row1.append(secSelect)
    }

    const botSelect = el('select', { class: mode === 'edit' ? 'select field-half' : 'select' })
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
    row1.append(botSelect)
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
    sourceInput.addEventListener('keydown', submitShortcut)
    form.append(sourceInput)

    const detailInput = el('textarea', { class: 'textarea', placeholder: s.detailPlaceholder })
    detailInput.value = state.draft.detail
    detailInput.addEventListener('input', () => {
      state.draft.detail = detailInput.value
    })
    detailInput.addEventListener('keydown', submitShortcut)
    form.append(detailInput)

    const noteInput = state.draft.note.includes('\n')
      ? el('textarea', { class: 'textarea', placeholder: s.notePlaceholder })
      : el('input', { class: 'input', type: 'text', placeholder: s.notePlaceholder })
    noteInput.value = state.draft.note
    noteInput.addEventListener('input', () => {
      state.draft.note = noteInput.value
    })
    noteInput.onkeydown = submitShortcut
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
    const urlErrEl = el('div', { class: 'field-error', hidden: true }, s.toastInvalidUrl)
    const linkUrl = el('input', {
      class: 'input',
      style: 'flex: 1; min-width: 140px;',
      type: 'url',
      placeholder: s.linkUrlPlaceholder,
      value: state.draft.linkUrl
    })
    const syncUrlValidation = () => {
      const trimmed = linkUrl.value.trim()
      const invalid = Boolean(trimmed) && !VALID_HTTP_URL_RE.test(trimmed)
      linkUrl.classList.toggle('is-invalid', invalid)
      urlErrEl.hidden = !invalid
    }
    linkUrl.addEventListener('input', () => {
      state.draft.linkUrl = linkUrl.value
      syncUrlValidation()
    })
    linkUrl.addEventListener('keydown', submitShortcut)
    syncUrlValidation()
    linkRow.append(linkLabel, linkUrl)
    form.append(linkRow, urlErrEl)
  }

  const footer = el('div', { class: 'composer-footer' })
  const metaTruncated = Boolean(state.board?.truncatedMeta)
  const defBot = mode === 'create' ? (metaTruncated ? '' : state.draftNotifyBot) : state.board?.effectiveDefaultBot || ''
  if (mode === 'create' && defBot && !metaTruncated) {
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
  saveBtn.addEventListener('click', triggerSubmit)
  footer.append(saveBtn)
  form.append(footer)

  return form
}
