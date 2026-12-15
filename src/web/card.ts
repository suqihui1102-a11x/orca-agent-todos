import type { Strings } from '../i18n'
import type { TodoItem, TodoSection } from '../protocol'
import { botColorClass, el, ICONS, renderRichText, svgIcon } from './dom'
import { buildEditorForm, type EditorHandlers } from './editor'
import type { AppState } from './state'

export interface CardHandlers {
  editor: EditorHandlers
  onOpenExternal: (url: string) => void
  onToggle: (item: TodoItem, boundFilePath: string) => void
  onStartEdit: (item: TodoItem) => void
  onMove: (item: TodoItem, target: TodoSection, boundFilePath: string) => void
  onStartDispatch: (item: TodoItem) => void
  onAskDelete: (item: TodoItem, boundFilePath: string) => void
  onConfirmDelete: () => void
  onCancelDelete: () => void
  onDispatchTargetChange: (bot: string) => void
  onDispatchPreset: (text: string) => void
  onDispatchClose: () => void
  onDispatchSend: (itemId: string) => void
}

export function buildCard(
  item: TodoItem,
  boundFilePath: string,
  state: AppState,
  verifiedBots: string[],
  s: Strings,
  handlers: CardHandlers
): HTMLElement {
  if (state.editingId === item.id) {
    return buildEditorForm('edit', state, verifiedBots, s, handlers.editor, item)
  }

  const card = el('article', { class: `card ${item.section}` })
  const main = el('div', { class: 'card-main' })

  const chk = el(
    'button',
    { class: `chk${item.checked ? ' checked' : ''}`, type: 'button', disabled: state.busy },
    item.checked ? svgIcon(ICONS.check, 12) : null
  )
  chk.addEventListener('click', () => handlers.onToggle(item, boundFilePath))
  main.append(chk)

  const body = el('div', { class: 'card-body' })

  if (item.timestamp || item.source || item.suggestedBot) {
    const meta = el('div', { class: 'meta-row' })
    if (item.timestamp) meta.append(el('span', { class: 'time-chip' }, item.timestamp))
    if (item.source) meta.append(el('span', { class: 'source-chip', title: item.source }, item.source))
    if (item.suggestedBot) {
      meta.append(el('span', { class: `bot-pill ${botColorClass(item.suggestedBot)}` }, `→ ${item.suggestedBot}`))
    }
    body.append(meta)
  }

  const titleEl = el('h3', { class: 'card-title' })
  renderRichText(titleEl, item.title, handlers.onOpenExternal)
  body.append(titleEl)

  if (item.detail) {
    const detailEl = el('p', { class: 'card-detail' })
    const detailLines = item.detail.split('\n')
    detailLines.forEach((ln, idx) => {
      if (idx > 0) detailEl.append(document.createElement('br'))
      renderRichText(detailEl, ln, handlers.onOpenExternal)
    })
    body.append(detailEl)
  }

  if (item.note) {
    body.append(el('div', { class: 'note-box' }, el('span', { class: 'note-label' }, s.notePrefix), item.note))
  }

  if (item.links.length > 0) {
    const linksRow = el('div', { class: 'links-row' })
    for (const l of item.links) {
      const btn = el('button', { class: 'link-chip', type: 'button', title: l.url }, l.label || 'Link', svgIcon(ICONS.ext, 10))
      btn.addEventListener('click', () => handlers.onOpenExternal(l.url))
      linksRow.append(btn)
    }
    body.append(linksRow)
  }

  const actions = el('div', { class: 'card-actions' })
  const leftGroup = el('div', { class: 'action-group' })

  const editBtn = el('button', { class: 'ghost-btn', type: 'button' }, svgIcon(ICONS.edit, 11), s.editBtn)
  editBtn.addEventListener('click', () => handlers.onStartEdit(item))
  leftGroup.append(editBtn)

  if (!item.checked) {
    const moveTarget: TodoSection = item.section === 'urgent' ? 'todo' : 'urgent'
    const moveBtn = el(
      'button',
      { class: 'ghost-btn', type: 'button', disabled: state.busy },
      moveTarget === 'urgent' ? s.markUrgent : s.demoteTodo
    )
    moveBtn.addEventListener('click', () => handlers.onMove(item, moveTarget, boundFilePath))
    leftGroup.append(moveBtn)
  }

  const agentBtn = el('button', { class: 'ghost-btn agent-trigger', type: 'button' }, svgIcon(ICONS.zap, 11), s.sendToAgent)
  agentBtn.addEventListener('click', () => handlers.onStartDispatch(item))
  leftGroup.append(agentBtn)

  const rightGroup = el('div', { class: 'action-group' })
  const isConfirmingThis =
    state.confirmDelete !== null &&
    state.confirmDelete.id === item.id &&
    state.confirmDelete.filePath === boundFilePath

  if (isConfirmingThis) {
    const delConfirm = el('button', { class: 'btn btn-xs btn-danger', type: 'button', disabled: state.busy }, s.confirmDelete)
    delConfirm.addEventListener('click', handlers.onConfirmDelete)
    const delCancel = el('button', { class: 'ghost-btn', type: 'button' }, s.cancel)
    delCancel.addEventListener('click', handlers.onCancelDelete)
    rightGroup.append(delConfirm, delCancel)
  } else {
    const delBtn = el('button', { class: 'ghost-btn danger', type: 'button', title: s.deleteTip }, svgIcon(ICONS.trash, 11))
    delBtn.addEventListener('click', () => handlers.onAskDelete(item, boundFilePath))
    rightGroup.append(delBtn)
  }

  actions.append(leftGroup, rightGroup)
  body.append(actions)

  if (state.dispatchId === item.id) {
    const drawer = el('div', { class: 'drawer' })
    const botRow = el('div', { class: 'bot-pills-row' }, el('span', { style: 'font-size:11px;color:var(--muted-fg);' }, s.sendTargetLabel))

    if (verifiedBots.length === 0) {
      botRow.append(el('span', { style: 'font-size:11px;color:var(--muted-fg);' }, s.noBotsHint))
    } else {
      for (const b of verifiedBots.slice(0, 6)) {
        const label = item.suggestedBot === b ? `${b} ★` : b
        const choice = el('button', { class: `bot-choice${state.dispatchTarget === b ? ' selected' : ''}`, type: 'button' }, label)
        choice.addEventListener('click', () => handlers.onDispatchTargetChange(b))
        botRow.append(choice)
      }
      if (verifiedBots.length > 6) {
        const moreSelect = el('select', { class: 'bot-select', style: 'height:23px;font-size:11px;' })
        moreSelect.append(el('option', { value: '', selected: !verifiedBots.slice(6).includes(state.dispatchTarget) }, s.moreBotsPlaceholder))
        for (const b of verifiedBots.slice(6)) {
          moreSelect.append(el('option', { value: b, selected: state.dispatchTarget === b }, b))
        }
        moreSelect.addEventListener('change', () => {
          if (moreSelect.value) handlers.onDispatchTargetChange(moreSelect.value)
        })
        botRow.append(moreSelect)
      }
    }
    drawer.append(botRow)

    if (item.suggestedBot && !verifiedBots.includes(item.suggestedBot)) {
      drawer.append(el('div', { class: 'field-hint', style: 'margin-top:0;' }, `${s.unverifiedBotTag}: ${item.suggestedBot}`))
    }

    const presets = el('div', { class: 'preset-row' })
    const presetList: [string, string][] = [
      [s.presetCheck, s.presetCheckText],
      ...(item.suggestedBot && item.suggestedBot !== state.dispatchTarget
        ? [[s.presetDelegate(item.suggestedBot), s.presetDelegateText(item.suggestedBot)] as [string, string]]
        : []),
      [s.presetDraft, s.presetDraftText]
    ]
    for (const [label, text] of presetList) {
      const pb = el('button', { class: 'preset-chip', type: 'button' }, label)
      pb.addEventListener('click', () => handlers.onDispatchPreset(text))
      presets.append(pb)
    }
    drawer.append(presets)

    const ta = el('textarea', { class: 'textarea', placeholder: s.dispatchPlaceholder })
    ta.value = state.dispatchText
    ta.addEventListener('input', () => {
      state.dispatchText = ta.value
    })
    ta.addEventListener('keydown', (e) => {
      if (!e.isComposing && (e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault()
        handlers.onDispatchSend(item.id)
      }
    })
    drawer.append(ta)

    const dFooter = el(
      'div',
      { class: 'composer-footer' },
      el('span', { style: 'font-size:10.5px;color:var(--muted-fg);' }, state.dispatchTarget ? s.dispatchVia(state.dispatchTarget) : ''),
      el(
        'div',
        { class: 'action-group' },
        (() => {
          const c = el('button', { class: 'btn btn-xs', type: 'button' }, s.collapse)
          c.addEventListener('click', handlers.onDispatchClose)
          return c
        })(),
        (() => {
          const sendBtn = el(
            'button',
            { class: 'btn btn-primary btn-xs', type: 'button', disabled: state.dispatching || !state.dispatchTarget },
            svgIcon(ICONS.send, 11),
            state.dispatching ? s.sending : s.sendBtn(state.dispatchTarget || 'bot')
          )
          sendBtn.addEventListener('click', () => handlers.onDispatchSend(item.id))
          return sendBtn
        })()
      )
    )
    drawer.append(dFooter)
    body.append(drawer)
  }

  main.append(body)
  card.append(main)
  return card
}
