import type { Strings } from '../i18n'
import { canContinueItem, type DispatchChatMode, type DispatchIntent, type TodoItem } from '../protocol'
import { el, ICONS, svgIcon } from './dom'
import type { AppState } from './state'

export interface DispatchDrawerHandlers {
  onOpenChat: (item: TodoItem, boundFilePath: string, override?: { bot?: string; chatId?: string }) => void
  onDispatchTargetChange: (bot: string) => void
  onDispatchIntentChange: (intent: DispatchIntent) => void
  onDispatchChatModeChange: (mode: DispatchChatMode, number?: number) => void
  onRefreshRelated: () => void
  onDispatchCustomInput: (text: string) => void
  onDispatchClose: () => void
  onDispatchSend: (itemId: string) => void
}

/** 统一意图派发抽屉（按「接收人 → 关联/会话方式 → 执行意图 → 指令与边界」清晰分层） */
export function buildDispatchDrawer(
  item: TodoItem,
  state: AppState,
  verifiedBots: string[],
  s: Strings,
  handlers: DispatchDrawerHandlers
): HTMLElement {
  const drawer = el('div', { class: 'drawer' })
  drawer.append(el('div', { class: 'dispatch-warn dispatch-note-hint' }, s.draftNotSent))
  drawer.addEventListener('click', (e) => e.stopPropagation())

  // 1. 接收人行（仅给已验证的建议 Bot 显示徽章或直选按钮）
  const targetRow = el('div', { class: 'dispatch-target-row' })
  targetRow.append(el('span', { class: 'dispatch-label' }, s.sendTargetLabel))

  if (verifiedBots.length === 0 && !state.dispatchTarget) {
    targetRow.append(el('span', { class: 'dispatch-empty-hint' }, s.noBotsHint))
  } else {
    const select = el('select', { class: 'dispatch-select', 'aria-label': s.sendTargetLabel })
    if (state.dispatchTarget && !verifiedBots.includes(state.dispatchTarget)) {
      select.append(
        el('option', { value: state.dispatchTarget, selected: true }, `${state.dispatchTarget} (${s.unverifiedBotTag})`)
      )
    }
    for (const b of verifiedBots) {
      select.append(el('option', { value: b, selected: state.dispatchTarget === b }, b))
    }
    select.addEventListener('change', () => {
      if (select.value) handlers.onDispatchTargetChange(select.value)
    })
    targetRow.append(select)

    if (item.suggestedBot && verifiedBots.includes(item.suggestedBot) && item.suggestedBot !== state.dispatchTarget) {
      const quickBtn = el(
        'button',
        { class: 'btn btn-xs btn-soft dispatch-quick-btn', type: 'button' },
        svgIcon(ICONS.zap, 11),
        s.quickPickBot(item.suggestedBot)
      )
      quickBtn.addEventListener('click', () => handlers.onDispatchTargetChange(item.suggestedBot))
      targetRow.append(quickBtn)
    } else if (item.suggestedBot && verifiedBots.includes(item.suggestedBot)) {
      targetRow.append(el('span', { class: 'bot-pill dispatch-pill' }, s.suggestedBotLabel))
    }
  }
  drawer.append(targetRow)

  if (item.suggestedBot && !verifiedBots.includes(item.suggestedBot)) {
    drawer.append(el('div', { class: 'dispatch-warn' }, `${s.unverifiedBotTag}: ${item.suggestedBot}`))
  }

  // 2. 关联任务与会话方式
  const related = state.relatedItems
  const savedChatId = state.dispatchSavedChatId
  const canReuse = !!savedChatId && related.savedChatActive !== false
  const modeChip = (mode: DispatchChatMode, label: string, number?: number) => {
    const selected = state.dispatchChatMode === mode && state.dispatchItemNumber === number
    const button = el(
      'button',
      { class: `preset-chip${selected ? ' active' : ''}`, type: 'button', 'aria-pressed': String(selected) },
      label
    )
    button.addEventListener('click', () => handlers.onDispatchChatModeChange(mode, number))
    return button
  }
  const openButton = (chatId: string, label: string) => {
    const btn = el(
      'button',
      { class: 'preset-chip chat-open-chip', type: 'button', disabled: !!state.openingChatItemId },
      label
    )
    btn.addEventListener('click', () =>
      handlers.onOpenChat(item, state.dispatchFilePath, { bot: state.dispatchTarget, chatId })
    )
    return btn
  }

  if (verifiedBots.includes(state.dispatchTarget)) {
    const refresh = el(
      'button',
      {
        class: 'btn-icon',
        type: 'button',
        title: s.relatedRefresh,
        'aria-label': s.relatedRefresh,
        disabled: state.relatedLoading
      },
      svgIcon(ICONS.refresh, 12)
    )
    refresh.addEventListener('click', handlers.onRefreshRelated)
    targetRow.append(refresh)
    if (state.relatedLoading || related.error || related.partial) {
      drawer.append(
        el(
          'div',
          { class: 'dispatch-empty-hint' },
          state.relatedLoading ? `${s.relatedTitle}…` : related.error ? s.relatedUnavailable : s.relatedPartial
        )
      )
    }
    if (related.items.length) {
      const block = el('div', { class: 'related-items' }, el('strong', {}, s.relatedTitle))
      for (const linked of related.items) {
        const row = el(
          'div',
          { class: 'related-row' },
          el('span', { title: linked.title }, `#${linked.number} · ${linked.title}`),
          s.itemStatuses[linked.status] || linked.status
        )
        if (linked.chatId) {
          const actions = el('div', { class: 'related-actions' }, openButton(linked.chatId, s.openItem))
          if (canContinueItem(linked)) actions.append(modeChip('item', s.continueItem(linked.number), linked.number))
          row.append(actions)
        }
        block.append(row)
      }
      drawer.append(block)
    }
  }

  const routeSection = el('div', { class: 'drawer-section' })
  routeSection.append(el('span', { class: 'drawer-section-label' }, s.dispatchRouteLabel))
  const modeRow = el('div', { class: 'preset-row' })
  if (canReuse) modeRow.append(modeChip('reuse', s.chatModeReuse), openButton(savedChatId, s.openSavedChatBtn))
  modeRow.append(modeChip('new', s.chatModeNew))
  routeSection.append(modeRow)
  drawer.append(routeSection)

  // 3. 执行意图预设
  const intentSection = el('div', { class: 'drawer-section' })
  intentSection.append(el('span', { class: 'drawer-section-label' }, s.dispatchIntentLabel))
  const intentRow = el('div', { class: 'preset-row' })
  const intents: [DispatchIntent, string][] = [
    ['check', s.presetCheck],
    ['delegate', s.presetDirectFollowup],
    ['draft', s.presetDraft]
  ]
  for (const [intent, label] of intents) {
    const pb = el(
      'button',
      {
        class: `preset-chip${state.dispatchIntent === intent ? ' active' : ''}`,
        type: 'button',
        'aria-pressed': String(state.dispatchIntent === intent)
      },
      label
    )
    pb.addEventListener('click', () => handlers.onDispatchIntentChange(intent))
    intentRow.append(pb)
  }
  intentSection.append(intentRow)
  drawer.append(intentSection)

  if (state.dispatchTargetChangedNotice && state.dispatchTarget) {
    drawer.append(el('div', { class: 'dispatch-warn' }, s.targetChangedHint(state.dispatchTarget)))
  }

  // 4. 指令与执行边界
  const boundaryEl = el(
    'div',
    { class: `dispatch-boundary intent-${state.dispatchIntent}` },
    s.intentBoundary(state.dispatchIntent)
  )

  const ta = el('textarea', {
    class: 'textarea',
    placeholder: s.dispatchPlaceholder,
    'aria-label': s.dispatchPlaceholder
  })
  ta.value = state.dispatchText
  ta.addEventListener('input', () => {
    handlers.onDispatchCustomInput(ta.value)
    autoDoingChk.checked = state.dispatchMoveToDoing
    // 原位刷新边界徽章与意图高亮，绝不整板重绘打断光标/输入法
    boundaryEl.textContent = s.intentBoundary(state.dispatchIntent)
    boundaryEl.className = `dispatch-boundary intent-${state.dispatchIntent}`
    for (const btn of Array.from(intentRow.querySelectorAll<HTMLButtonElement>('.preset-chip'))) {
      btn.classList.remove('active')
      btn.setAttribute('aria-pressed', 'false')
    }
  })
  ta.addEventListener('keydown', (e) => {
    if (!e.isComposing && (e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault()
      handlers.onDispatchSend(item.id)
    } else if (!e.isComposing && e.key === 'Escape') {
      e.preventDefault()
      handlers.onDispatchClose()
    }
  })
  drawer.append(ta, boundaryEl)

  const autoDoingChk = el('input', { type: 'checkbox', checked: state.dispatchMoveToDoing })
  autoDoingChk.addEventListener('change', () => {
    state.dispatchMoveToDoing = autoDoingChk.checked
    state.dispatchMoveToDoingTouched = true
  })
  if (item.section !== 'doing') {
    drawer.append(el('label', { class: 'check-label dispatch-auto-doing' }, autoDoingChk, s.dispatchAutoDoingLabel))
  }

  const truncatedMeta = Boolean(state.board?.truncatedMeta)
  const dFooter = el(
    'div',
    { class: 'composer-footer' },
    el('span', { class: 'dispatch-via' }, state.dispatchTarget ? s.dispatchVia(state.dispatchTarget) : ''),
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
          {
            class: 'btn btn-primary btn-xs',
            type: 'button',
            disabled: state.dispatching || state.relatedLoading || !state.dispatchTarget || truncatedMeta
          },
          svgIcon(ICONS.send, 11),
          state.dispatching ? s.sending : s.sendBtn(state.dispatchTarget || 'bot')
        )
        sendBtn.addEventListener('click', () => handlers.onDispatchSend(item.id))
        return sendBtn
      })()
    )
  )
  drawer.append(dFooter)
  return drawer
}
