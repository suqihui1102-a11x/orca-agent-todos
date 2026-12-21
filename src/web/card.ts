import type { Strings } from '../i18n'
import { canContinueItem, type DispatchChatMode, type DispatchIntent, type TodoItem, type TodoLink, type TodoSection } from '../protocol'
import { botColorClass, el, extractInlineUrls, ICONS, renderRichText, svgIcon } from './dom'
import { buildEditorForm, type EditorHandlers } from './editor'
import { resolveItemChatTarget, splitTimestampAndStatus } from './selectors'
import { draftCacheKey, type AppState } from './state'

export interface CardHandlers {
  editor: EditorHandlers
  onOpenExternal: (url: string) => void
  onToggle: (item: TodoItem, boundFilePath: string) => void
  onToggleExpand: (itemId: string) => void
  onToggleMenu: (itemId: string) => void
  onSelectActive: (itemId: string) => void
  onSaveInlineNote: (item: TodoItem, note: string, boundFilePath: string) => void
  onInlineNoteBlur: () => void
  onStartEdit: (item: TodoItem) => void
  onMove: (item: TodoItem, target: TodoSection, boundFilePath: string) => void
  onStartDispatch: (item: TodoItem) => void
  onOpenChat: (item: TodoItem, boundFilePath: string, override?: { bot?: string; chatId?: string }) => void
  onAskDelete: (item: TodoItem, boundFilePath: string) => void
  onConfirmDelete: () => void
  onCancelDelete: () => void
  onDispatchTargetChange: (bot: string) => void
  onDispatchIntentChange: (intent: DispatchIntent) => void
  onDispatchChatModeChange: (mode: DispatchChatMode, number?: number) => void
  onRefreshRelated: () => void
  onDispatchCustomInput: (text: string) => void
  onDispatchClose: () => void
  onDispatchSend: (itemId: string) => void
}

/** 仅返回独立附件链接（自动过滤正文内联已渲染过的 URL，彻底消除 `#675` / `#141` 双份链接） */
export function getVisibleAttachmentLinks(item: TodoItem): TodoLink[] {
  const source = item.attachmentLinks ?? item.links
  if (source.length === 0) return []
  const inlineUrls = extractInlineUrls(`${item.title}\n${item.detail}`)
  if (inlineUrls.size === 0) return source
  return source.filter((l) => !inlineUrls.has(l.url))
}

function buildDispatchPill(item: TodoItem, filePath: string, state: AppState, s: Strings, handlers: CardHandlers) {
  const sent = state.board?.lastDispatches?.[item.id]
  if (!sent) return null
  const { bot, chatId, at } = sent
  const pill = el('button', {
    type: 'button', class: 'bot-pill dispatch-pill', title: s.openChatTip(bot, true), disabled: !!state.openingChatItemId
  }, s.sentAt(bot, new Date(at).toTimeString().slice(0, 5)))
  pill.addEventListener('click', (e) => {
    e.stopPropagation()
    handlers.onOpenChat(item, filePath, { bot, chatId })
  })
  return pill
}

function buildInlineNoteRow(
  item: TodoItem,
  boundFilePath: string,
  state: AppState,
  s: Strings,
  handlers: CardHandlers
): HTMLElement {
  const wrap = el('div', { class: 'inline-note-wrap' })
  wrap.addEventListener('click', (e) => e.stopPropagation())
  wrap.append(el('span', { class: 'inline-note-icon', title: s.notePrefix }, svgIcon(ICONS.note, 13)))

  // 使用支持换行的 textarea（单行备注默认 rows=1 保持紧凑，多行备注完整保留换行不丢失）
  const calcRows = (val: string) => Math.min(4, Math.max(1, val.split('\n').length))
  const input = el('textarea', {
    class: 'inline-note-input',
    rows: String(calcRows(item.note)),
    placeholder: s.inlineNotePlaceholder,
    'aria-label': s.inlineNotePlaceholder,
    disabled: state.busy
  })
  const key = draftCacheKey(boundFilePath, item.id)
  input.value = state.inlineNotes[key]?.value ?? item.note

  const saveBtn = el(
    'button',
    { class: 'btn btn-xs btn-soft inline-note-save', type: 'button', hidden: true, disabled: state.busy },
    s.addSubmit
  )

  const dirty = el('span', { class: 'note-dirty' }, s.unsaved)
  const syncDirty = () => {
    input.rows = calcRows(input.value)
    saveBtn.hidden = input.value.trim() === item.note.trim()
    dirty.hidden = saveBtn.hidden
    wrap.classList.toggle('is-dirty', !saveBtn.hidden)
  }
  syncDirty()

  const commit = () => {
    if (state.busy) return
    const nextVal = input.value.trim()
    if (nextVal === item.note.trim()) return
    handlers.onSaveInlineNote(state.inlineNotes[key]?.item ?? item, nextVal, boundFilePath)
  }

  input.addEventListener('input', () => {
    syncDirty()
    if (saveBtn.hidden && !state.busy) delete state.inlineNotes[key]
    else state.inlineNotes[key] = { item: state.inlineNotes[key]?.item ?? item, value: input.value }
  })
  wrap.addEventListener('focusout', (e) => {
    if (e.relatedTarget instanceof Node && wrap.contains(e.relatedTarget)) return
    handlers.onInlineNoteBlur()
  })
  input.addEventListener('keydown', (e) => {
    if (e.isComposing) return
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      commit()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      delete state.inlineNotes[key]
      input.value = item.note
      syncDirty()
      input.blur()
    }
  })
  saveBtn.addEventListener('mousedown', (e) => e.preventDefault())
  saveBtn.addEventListener('click', commit)
  wrap.append(input, dirty, saveBtn)
  return wrap
}

/** 统一意图派发抽屉（选择接收人、关联任务与指令范围） */
export function buildDispatchDrawer(
  item: TodoItem,
  state: AppState,
  verifiedBots: string[],
  s: Strings,
  handlers: CardHandlers
): HTMLElement {
  const drawer = el('div', { class: 'drawer' })
  drawer.append(el('div', { class: 'dispatch-warn dispatch-note-hint' }, s.draftNotSent))
  drawer.addEventListener('click', (e) => e.stopPropagation())

  // 仅给已验证的建议 Bot 显示徽章或直选按钮。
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

  const related = state.relatedItems
  const savedChatId = state.dispatchSavedChatId
  const canReuse = !!savedChatId && related.savedChatActive !== false
  const modeRow = el('div', { class: 'preset-row' })
  const modeChip = (mode: DispatchChatMode, label: string, number?: number) => {
    const selected = state.dispatchChatMode === mode && state.dispatchItemNumber === number
    const button = el('button', { class: `preset-chip${selected ? ' active' : ''}`, type: 'button', 'aria-pressed': String(selected) }, label)
    button.addEventListener('click', () => handlers.onDispatchChatModeChange(mode, number))
    return button
  }
  const openButton = (chatId: string, label: string) => {
    const btn = el('button', {
      class: 'preset-chip chat-open-chip', type: 'button', disabled: !!state.openingChatItemId
    }, label)
    btn.addEventListener('click', () => handlers.onOpenChat(item, state.dispatchFilePath, { bot: state.dispatchTarget, chatId }))
    return btn
  }
  if (verifiedBots.includes(state.dispatchTarget)) {
    const refresh = el('button', {
      class: 'btn-icon', type: 'button', title: s.relatedRefresh, 'aria-label': s.relatedRefresh, disabled: state.relatedLoading
    }, svgIcon(ICONS.refresh, 12))
    refresh.addEventListener('click', handlers.onRefreshRelated)
    targetRow.append(refresh)
    if (state.relatedLoading || related.error || related.partial) {
      drawer.append(el('div', { class: 'dispatch-empty-hint' },
        state.relatedLoading ? s.relatedTitle + '…' : related.error ? s.relatedUnavailable : s.relatedPartial))
    }
    if (related.items.length) {
      const block = el('div', { class: 'related-items' }, el('strong', {}, s.relatedTitle))
      for (const linked of related.items) {
        const row = el('div', { class: 'related-row' },
          el('span', { title: linked.title }, `#${linked.number} · ${linked.title}`),
          s.itemStatuses[linked.status] || linked.status)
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
  if (canReuse) modeRow.append(modeChip('reuse', s.chatModeReuse), openButton(savedChatId, s.openSavedChatBtn))
  modeRow.append(modeChip('new', s.chatModeNew))
  drawer.append(modeRow)

  const intentRow = el('div', { class: 'preset-row' })
  const intents: [DispatchIntent, string][] = [
    ['check', s.presetCheck],
    ['delegate', s.presetDirectFollowup],
    ['draft', s.presetDraft]
  ]
  for (const [intent, label] of intents) {
    const pb = el(
      'button',
      { class: `preset-chip${state.dispatchIntent === intent ? ' active' : ''}`, type: 'button', 'aria-pressed': String(state.dispatchIntent === intent) },
      label
    )
    pb.addEventListener('click', () => handlers.onDispatchIntentChange(intent))
    intentRow.append(pb)
  }
  drawer.append(intentRow)

  if (state.dispatchTargetChangedNotice && state.dispatchTarget) {
    drawer.append(el('div', { class: 'dispatch-warn' }, s.targetChangedHint(state.dispatchTarget)))
  }

  const boundaryEl = el('div', { class: `dispatch-boundary intent-${state.dispatchIntent}` }, s.intentBoundary(state.dispatchIntent))

  const ta = el('textarea', { class: 'textarea', placeholder: s.dispatchPlaceholder, 'aria-label': s.dispatchPlaceholder })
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

/** Things 3 纸面呼吸 + 原位浮起展开卡片 */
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

  const isExpanded = state.expandedId === item.id || state.dispatchId === item.id
  const isActive = state.activeId === item.id
  const isMenuOpen = !isExpanded && state.menuOpenId === item.id
  const isConfirmingThis =
    state.confirmDelete !== null &&
    state.confirmDelete.id === item.id &&
    state.confirmDelete.filePath === boundFilePath
  const attachments = getVisibleAttachmentLinks(item)
  const chatTarget = resolveItemChatTarget(item, state.board)
  const isOpeningChat = state.openingChatItemId === item.id
  const { time, statusTag } = splitTimestampAndStatus(item.timestamp)

  const card = el('article', {
    class: `card-row ${item.section}${isExpanded ? ' is-expanded' : ''}${isActive ? ' is-active' : ''}${isMenuOpen ? ' is-menu-open' : ''}`,
    tabindex: '-1',
    'data-item-id': item.id
  })

  card.addEventListener('focusin', () => handlers.onSelectActive(item.id))

  // 点击行任意空白区触发 Things 3 原位浮起展开/收起
  card.addEventListener('click', (e) => {
    const target = e.target as HTMLElement | null
    if (target?.closest('button, a, input, textarea, select, .row-menu')) return
    handlers.onToggleExpand(item.id)
  })

  const main = el('div', { class: 'card-main' })

  const chkLabel = `${item.checked ? s.dockHints.reopen : s.dockHints.done}: ${item.title}`
  const chk = el(
    'button',
    {
      class: `chk${item.checked ? ' checked' : ''}${!item.checked && item.section === 'urgent' ? ' urgent-ring' : ''}${!item.checked && item.section === 'doing' ? ' doing-ring' : ''}`,
      type: 'button',
      disabled: state.busy,
      'aria-label': chkLabel,
      'aria-pressed': String(item.checked),
      title: chkLabel
    },
    item.checked ? svgIcon(ICONS.check, 11) : null
  )
  chk.addEventListener('click', (e) => {
    e.stopPropagation()
    handlers.onToggle(item, boundFilePath)
  })
  main.append(chk)

  const body = el('div', { class: 'card-body' })

  // Line 1: 标题 + 右侧极简状态与短时间
  const headLine = el('div', { class: 'row-head' })
  const titleEl = el('h3', { class: 'card-title' })
  renderRichText(titleEl, item.title, handlers.onOpenExternal)
  headLine.append(titleEl)

  if (statusTag || time) {
    const headRight = el('div', { class: 'row-head-right' })
    if (statusTag) headRight.append(el('span', { class: 'status-tag' }, statusTag))
    if (time) headRight.append(el('span', { class: 'time-text', title: item.timestamp }, time))
    headLine.append(headRight)
  }
  body.append(headLine)

  // Line 2: 来源 + 建议 Bot + 折叠态备注提示
  const lastDispatch = buildDispatchPill(item, boundFilePath, state, s, handlers)
  const hasDraft = !!state.inlineNotes[draftCacheKey(boundFilePath, item.id)]
  if (item.source || item.suggestedBot || lastDispatch || (!isExpanded && (item.note || hasDraft))) {
    const subMeta = el('div', { class: 'meta-row' })
    if (item.source) {
      const cleanSource = item.source.replace(/`([^`]+)`/g, '$1')
      subMeta.append(el('span', { class: 'source-chip', title: cleanSource }, cleanSource))
    }
    if (item.suggestedBot) {
      subMeta.append(el('span', { class: `bot-pill ${botColorClass(item.suggestedBot)}` }, s.suggestBadge(item.suggestedBot)))
    }
    if (lastDispatch) subMeta.append(lastDispatch)
    if (!isExpanded && hasDraft) {
      subMeta.append(el('span', { class: 'note-pill is-dirty' }, svgIcon(ICONS.note, 10), s.noteDraft))
    } else if (!isExpanded && item.note) {
      subMeta.append(el('span', { class: 'note-pill', title: item.note }, svgIcon(ICONS.note, 10), s.hasNoteTag))
    }
    body.append(subMeta)
  }

  // Line 3: 折叠态 1 行关键详情（1A），展开态完整多行
  if (item.detail) {
    if (!isExpanded) {
      const compactDetail = el('p', { class: 'card-detail is-clamped' })
      const flat = item.detail
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .join(' · ')
      renderRichText(compactDetail, flat, handlers.onOpenExternal)
      body.append(compactDetail)
    } else {
      const fullDetail = el('p', { class: 'card-detail is-full' })
      const lines = item.detail.split('\n')
      lines.forEach((ln, idx) => {
        if (idx > 0) fullDetail.append(document.createElement('br'))
        renderRichText(fullDetail, ln, handlers.onOpenExternal)
      })
      body.append(fullDetail)
    }
  }

  if (!isExpanded) {
    // 折叠态轻量底行：至多 1 个主附件链接 + 悬停/聚焦显露的「交给 Agent」与「⋯」
    const collapsedBar = el('div', { class: 'row-collapsed-bar' })
    const leftSide = el('div', { class: 'row-collapsed-links' })
    if (attachments.length > 0) {
      const primary = attachments[0]
      const primaryLabel = primary.label || 'Link'
      const btn = el(
        'button',
        { class: 'link-chip', type: 'button', title: primary.label ? `${primary.label} (${primary.url})` : primary.url },
        el('span', { class: 'link-chip-label' }, primaryLabel),
        svgIcon(ICONS.ext, 10)
      )
      btn.addEventListener('click', (e) => {
        e.stopPropagation()
        handlers.onOpenExternal(primary.url)
      })
      leftSide.append(btn)
      if (attachments.length > 1) {
        leftSide.append(el('span', { class: 'more-links-tag' }, `+${attachments.length - 1}`))
      }
    }

    const rightSide = el('div', { class: 'row-hover-actions' })
    if (chatTarget && !lastDispatch) {
      const chatBtn = el(
        'button',
        {
          class: 'ghost-btn chat-jump-btn',
          type: 'button',
          disabled: Boolean(state.openingChatItemId),
          title: s.openChatTip(chatTarget.bot, chatTarget.bound)
        },
        svgIcon(ICONS.chat, 11),
        isOpeningChat ? s.openingChat : s.openChatShort
      )
      chatBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        handlers.onOpenChat(item, boundFilePath)
      })
      rightSide.append(chatBtn)
    }
    const agentBtn = el(
      'button',
      { class: 'ghost-btn agent-trigger', type: 'button' },
      svgIcon(ICONS.zap, 11),
      s.sendToAgent
    )
    agentBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      handlers.onStartDispatch(item)
    })
    const moreBtn = el(
      'button',
      {
        class: `ghost-btn menu-trigger${isMenuOpen ? ' active' : ''}`,
        type: 'button',
        title: s.moreActionsTip,
        'aria-label': s.moreActionsTip,
        'aria-haspopup': 'menu',
        'aria-expanded': String(isMenuOpen)
      },
      svgIcon(ICONS.dots, 13)
    )
    moreBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      handlers.onToggleMenu(item.id)
    })
    rightSide.append(agentBtn, moreBtn)
    collapsedBar.append(leftSide, rightSide)
    body.append(collapsedBar)

    if (isMenuOpen) {
      const menu = el('div', { class: 'row-menu', role: 'menu' })
      menu.addEventListener('click', (e) => e.stopPropagation())

      const expandOpt = el('button', { class: 'menu-item', type: 'button', role: 'menuitem' }, svgIcon(ICONS.chevDown, 12), s.expand)
      expandOpt.addEventListener('click', () => handlers.onToggleExpand(item.id))
      menu.append(expandOpt)

      const editOpt = el('button', { class: 'menu-item', type: 'button', role: 'menuitem' }, svgIcon(ICONS.edit, 12), s.editBtn)
      editOpt.addEventListener('click', () => handlers.onStartEdit(item))
      menu.append(editOpt)

      if (!item.checked) {
        const doingTarget: TodoSection = item.section === 'doing' ? 'todo' : 'doing'
        const doingOpt = el(
          'button',
          { class: 'menu-item', type: 'button', role: 'menuitem', disabled: state.busy },
          svgIcon(ICONS.clock, 12),
          doingTarget === 'doing' ? s.markDoing : s.unmarkDoing
        )
        doingOpt.addEventListener('click', () => handlers.onMove(item, doingTarget, boundFilePath))
        menu.append(doingOpt)

        const moveTarget: TodoSection = item.section === 'urgent' ? 'todo' : 'urgent'
        const moveOpt = el(
          'button',
          { class: 'menu-item', type: 'button', role: 'menuitem', disabled: state.busy },
          svgIcon(ICONS.urgentSig, 12),
          moveTarget === 'urgent' ? s.markUrgent : s.demoteTodo
        )
        moveOpt.addEventListener('click', () => handlers.onMove(item, moveTarget, boundFilePath))
        menu.append(moveOpt)
      }

      if (isConfirmingThis) {
        const confirmRow = el('div', { class: 'menu-confirm-row' })
        const confirmBtn = el(
          'button',
          { class: 'btn btn-xs btn-danger', type: 'button', disabled: state.busy },
          s.confirmDelete
        )
        confirmBtn.addEventListener('click', handlers.onConfirmDelete)
        const cancelBtn = el('button', { class: 'ghost-btn', type: 'button' }, s.cancel)
        cancelBtn.addEventListener('click', handlers.onCancelDelete)
        confirmRow.append(confirmBtn, cancelBtn)
        menu.append(confirmRow)
      } else {
        const delOpt = el(
          'button',
          { class: 'menu-item danger', type: 'button', role: 'menuitem' },
          svgIcon(ICONS.trash, 12),
          s.deleteBtn
        )
        delOpt.addEventListener('click', () => handlers.onAskDelete(item, boundFilePath))
        menu.append(delOpt)
      }

      card.append(menu)
    }
  } else {
    // Things 3 原位浮起展开区：原位速记备注 + 全部附件链接 + 清晰动作底栏 + 统一派发抽屉
    body.append(buildInlineNoteRow(item, boundFilePath, state, s, handlers))

    if (attachments.length > 0) {
      const linksRow = el('div', { class: 'links-row' })
      for (const l of attachments) {
        const label = l.label || 'Link'
        const btn = el(
          'button',
          { class: 'link-chip', type: 'button', title: l.label ? `${l.label} (${l.url})` : l.url },
          el('span', { class: 'link-chip-label' }, label),
          svgIcon(ICONS.ext, 10)
        )
        btn.addEventListener('click', (e) => {
          e.stopPropagation()
          handlers.onOpenExternal(l.url)
        })
        linksRow.append(btn)
      }
      body.append(linksRow)
    }

    const actions = el('div', { class: 'card-actions' })
    const leftGroup = el('div', { class: 'action-group' })

    const agentBtn = el(
      'button',
      {
        class: `ghost-btn agent-trigger${state.dispatchId === item.id ? ' active' : ''}`,
        type: 'button'
      },
      svgIcon(ICONS.zap, 11),
      s.sendToAgent
    )
    agentBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      handlers.onStartDispatch(item)
    })
    leftGroup.append(agentBtn)

    if (chatTarget && !lastDispatch) {
      const chatBtn = el(
        'button',
        {
          class: 'ghost-btn chat-jump-btn',
          type: 'button',
          disabled: Boolean(state.openingChatItemId),
          title: s.openChatTip(chatTarget.bot, chatTarget.bound)
        },
        svgIcon(ICONS.chat, 11),
        isOpeningChat ? s.openingChat : s.openChatLabel(chatTarget.bot)
      )
      chatBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        handlers.onOpenChat(item, boundFilePath)
      })
      leftGroup.append(chatBtn)
    }

    const editBtn = el('button', { class: 'ghost-btn', type: 'button' }, svgIcon(ICONS.edit, 11), s.editBtn)
    editBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      handlers.onStartEdit(item)
    })
    leftGroup.append(editBtn)

    if (!item.checked) {
      const doingTarget: TodoSection = item.section === 'doing' ? 'todo' : 'doing'
      const doingBtn = el(
        'button',
        { class: 'ghost-btn', type: 'button', disabled: state.busy },
        doingTarget === 'doing' ? s.markDoing : s.unmarkDoing
      )
      doingBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        handlers.onMove(item, doingTarget, boundFilePath)
      })
      leftGroup.append(doingBtn)

      const moveTarget: TodoSection = item.section === 'urgent' ? 'todo' : 'urgent'
      const moveBtn = el(
        'button',
        { class: 'ghost-btn', type: 'button', disabled: state.busy },
        moveTarget === 'urgent' ? s.markUrgent : s.demoteTodo
      )
      moveBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        handlers.onMove(item, moveTarget, boundFilePath)
      })
      leftGroup.append(moveBtn)
    }

    const rightGroup = el('div', { class: 'action-group' })
    if (isConfirmingThis) {
      const delConfirm = el(
        'button',
        { class: 'btn btn-xs btn-danger', type: 'button', disabled: state.busy },
        s.confirmDelete
      )
      delConfirm.addEventListener('click', (e) => {
        e.stopPropagation()
        handlers.onConfirmDelete()
      })
      const delCancel = el('button', { class: 'ghost-btn', type: 'button' }, s.cancel)
      delCancel.addEventListener('click', (e) => {
        e.stopPropagation()
        handlers.onCancelDelete()
      })
      rightGroup.append(delConfirm, delCancel)
    } else {
      const delBtn = el(
        'button',
        { class: 'ghost-btn danger', type: 'button', title: s.deleteTip, 'aria-label': s.deleteTip },
        svgIcon(ICONS.trash, 11)
      )
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        handlers.onAskDelete(item, boundFilePath)
      })
      rightGroup.append(delBtn)
    }

    const collapseBtn = el('button', { class: 'ghost-btn', type: 'button' }, s.collapse)
    collapseBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      handlers.onToggleExpand(item.id)
    })
    rightGroup.append(collapseBtn)

    actions.append(leftGroup, rightGroup)
    body.append(actions)

    if (state.dispatchId === item.id) {
      body.append(buildDispatchDrawer(item, state, verifiedBots, s, handlers))
    }
  }

  main.append(body)
  card.append(main)
  return card
}

/** Superhuman 逐条专注清零卡片（一次只决策 1 条待办） */
export function buildTriageView(
  openItems: TodoItem[],
  boundFilePath: string,
  state: AppState,
  verifiedBots: string[],
  s: Strings,
  handlers: CardHandlers & { onExitTriage: () => void; onSkipTriage: () => void }
): HTMLElement {
  const wrap = el('div', { class: 'triage-wrap' })

  if (openItems.length === 0) {
    wrap.append(
      el(
        'div',
        { class: 'triage-zero' },
        el('div', { class: 'triage-zero-icon' }, svgIcon(ICONS.check, 24)),
        el('h2', { class: 'triage-zero-title' }, s.triageInboxZeroTitle),
        el('p', { class: 'triage-zero-sub' }, s.triageInboxZeroSub),
        (() => {
          const btn = el('button', { class: 'btn btn-primary', type: 'button' }, s.triageExit)
          btn.addEventListener('click', handlers.onExitTriage)
          return btn
        })()
      )
    )
    return wrap
  }

  const idx = ((state.triageIndex % openItems.length) + openItems.length) % openItems.length
  const item = openItems[idx]
  const attachments = getVisibleAttachmentLinks(item)
  const { time, statusTag } = splitTimestampAndStatus(item.timestamp)

  const progressBar = el(
    'div',
    { class: 'triage-header' },
    el('span', { class: 'triage-progress' }, `${idx + 1} / ${openItems.length}`),
    (() => {
      const exitBtn = el('button', { class: 'ghost-btn', type: 'button' }, `${s.triageExit} (Esc)`)
      exitBtn.addEventListener('click', handlers.onExitTriage)
      return exitBtn
    })()
  )
  wrap.append(progressBar)

  const card = el('article', { class: `triage-card ${item.section}` })
  const eyebrow = el('div', { class: 'triage-eyebrow' })
  eyebrow.append(
    el(
      'span',
      { class: `pri-badge ${item.section}` },
      item.section === 'urgent' ? s.optUrgent : item.section === 'doing' ? s.optDoing : s.optTodo
    )
  )
  if (statusTag) eyebrow.append(el('span', { class: 'status-tag' }, statusTag))
  if (time) eyebrow.append(el('span', { class: 'time-text', title: item.timestamp }, time))
  if (item.source) {
    const cleanSource = item.source.replace(/`([^`]+)`/g, '$1')
    eyebrow.append(el('span', { class: 'source-chip', title: cleanSource }, cleanSource))
  }
  if (item.suggestedBot) {
    eyebrow.append(el('span', { class: `bot-pill ${botColorClass(item.suggestedBot)}` }, s.suggestBadge(item.suggestedBot)))
  }
  const lastDispatch = buildDispatchPill(item, boundFilePath, state, s, handlers)
  if (lastDispatch) eyebrow.append(lastDispatch)
  card.append(eyebrow)

  const titleEl = el('h2', { class: 'triage-title' })
  renderRichText(titleEl, item.title, handlers.onOpenExternal)
  card.append(titleEl)

  if (item.detail) {
    const detailEl = el('p', { class: 'card-detail is-full triage-detail' })
    const lines = item.detail.split('\n')
    lines.forEach((ln, lineIdx) => {
      if (lineIdx > 0) detailEl.append(document.createElement('br'))
      renderRichText(detailEl, ln, handlers.onOpenExternal)
    })
    card.append(detailEl)
  }

  if (attachments.length > 0) {
    const linksRow = el('div', { class: 'links-row' })
    for (const l of attachments) {
      const label = l.label || 'Link'
      const btn = el(
        'button',
        { class: 'link-chip', type: 'button', title: l.label ? `${l.label} (${l.url})` : l.url },
        el('span', { class: 'link-chip-label' }, label),
        svgIcon(ICONS.ext, 10)
      )
      btn.addEventListener('click', () => handlers.onOpenExternal(l.url))
      linksRow.append(btn)
    }
    card.append(linksRow)
  }

  card.append(buildInlineNoteRow(item, boundFilePath, state, s, handlers))

  const decisions = el('div', { class: 'triage-actions' })
  const btnAgent = el(
    'button',
    { class: 'btn btn-soft triage-btn', type: 'button' },
    el('kbd', { class: 'kbd' }, 'A'),
    s.sendToAgent
  )
  btnAgent.addEventListener('click', () => handlers.onStartDispatch(item))

  const btnDone = el(
    'button',
    { class: 'btn btn-primary triage-btn', type: 'button', disabled: state.busy },
    el('kbd', { class: 'kbd on-primary' }, 'X'),
    s.dockHints.done
  )
  btnDone.addEventListener('click', () => handlers.onToggle(item, boundFilePath))

  const moveTarget: TodoSection = item.section === 'urgent' ? 'todo' : 'urgent'
  const btnMove = el(
    'button',
    { class: 'btn triage-btn', type: 'button', disabled: state.busy },
    el('kbd', { class: 'kbd' }, 'P'),
    moveTarget === 'urgent' ? s.markUrgent : s.demoteTodo
  )
  btnMove.addEventListener('click', () => handlers.onMove(item, moveTarget, boundFilePath))

  const btnDoing = el(
    'button',
    { class: 'btn triage-btn', type: 'button', disabled: state.busy },
    el('kbd', { class: 'kbd' }, 'I'),
    s.markDoing
  )
  btnDoing.addEventListener('click', () => handlers.onMove(item, 'doing', boundFilePath))

  const btnSkip = el(
    'button',
    { class: 'btn triage-btn', type: 'button' },
    el('kbd', { class: 'kbd' }, 'S'),
    s.triageSkip
  )
  btnSkip.addEventListener('click', handlers.onSkipTriage)

  decisions.append(btnAgent, btnDone, btnMove, btnDoing, btnSkip)
  card.append(decisions)

  if (state.dispatchFromTriage && state.dispatchId === item.id) {
    card.append(buildDispatchDrawer(item, state, verifiedBots, s, handlers))
  }

  wrap.append(card)
  return wrap
}
