import type { Strings } from '../i18n'
import type { DispatchChatMode, DispatchIntent, TodoItem, TodoLink, TodoSection } from '../protocol'
import { buildDispatchDrawer } from './dispatch-drawer'
import { botColorClass, el, extractInlineUrls, ICONS, renderRichText, svgIcon } from './dom'
import { buildEditorForm, type EditorHandlers } from './editor'
import { resolveItemChatTarget, splitTimestampAndStatus } from './selectors'
import { draftCacheKey, type AppState } from './state'

export { buildDispatchDrawer } from './dispatch-drawer'
export { buildTriageView } from './triage'

export interface CardHandlers {
  editor: EditorHandlers
  onOpenExternal: (url: string) => void
  onToggle: (item: TodoItem, boundFilePath: string, fromInboxSync?: { bot: string; num: number }) => void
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

interface CardControlRefs {
  chk: HTMLButtonElement
  dispatchPill?: HTMLButtonElement
  inboxPill?: HTMLButtonElement
  inboxDoneBtn?: HTMLButtonElement
  chatBtn?: HTMLButtonElement
  chatLabelEl?: HTMLElement
}

const cardControlRefs = new WeakMap<HTMLElement, CardControlRefs>()
const visibleAttachmentsCache = new WeakMap<TodoItem, TodoLink[]>()

/** 仅返回独立附件链接（自动过滤正文内联已渲染过的 URL，按条目引用缓存） */
export function getVisibleAttachmentLinks(item: TodoItem): TodoLink[] {
  const cached = visibleAttachmentsCache.get(item)
  if (cached) return cached
  const source = item.attachmentLinks ?? item.links
  if (source.length === 0) {
    visibleAttachmentsCache.set(item, source)
    return source
  }
  const inlineUrls = extractInlineUrls(`${item.title}\n${item.detail}`)
  const result = inlineUrls.size === 0 ? source : source.filter((l) => !inlineUrls.has(l.url))
  visibleAttachmentsCache.set(item, result)
  return result
}

/** 原位同步复用卡片的瞬态交互控件（busy、跳转中、active），避免每次操作重建整表 DOM */
export function syncCardTransientControls(cardEl: HTMLElement, itemId: string, state: AppState, s: Strings): void {
  cardEl.inert = false
  cardEl.classList.toggle('is-active', state.activeId === itemId)
  const refs = cardControlRefs.get(cardEl)
  if (!refs) return
  refs.chk.disabled = state.busy
  const openingAny = Boolean(state.openingChatItemId)
  if (refs.dispatchPill) refs.dispatchPill.disabled = openingAny
  if (refs.inboxPill) refs.inboxPill.disabled = openingAny
  if (refs.inboxDoneBtn) refs.inboxDoneBtn.disabled = state.busy
  if (refs.chatBtn) {
    refs.chatBtn.disabled = openingAny
    if (refs.chatLabelEl) {
      refs.chatLabelEl.textContent = state.openingChatItemId === itemId ? s.openingChat : s.openChatShort
    }
  }
}

export function buildDispatchPill(
  item: TodoItem,
  filePath: string,
  state: AppState,
  s: Strings,
  handlers: CardHandlers
): HTMLButtonElement | null {
  const sent = state.board?.lastDispatches?.[item.id]
  if (!sent) return null
  const { bot, chatId, at } = sent
  const pill = el(
    'button',
    {
      type: 'button',
      class: 'bot-pill dispatch-pill',
      title: s.openChatTip(bot, true),
      disabled: !!state.openingChatItemId
    },
    s.sentAt(bot, new Date(at).toTimeString().slice(0, 5))
  )
  pill.addEventListener('click', (e) => {
    e.stopPropagation()
    handlers.onOpenChat(item, filePath, { bot, chatId })
  })
  return pill
}

export function buildInlineNoteRow(
  item: TodoItem,
  boundFilePath: string,
  state: AppState,
  s: Strings,
  handlers: CardHandlers
): HTMLElement {
  const wrap = el('div', { class: 'inline-note-wrap' })
  wrap.addEventListener('click', (e) => e.stopPropagation())
  wrap.append(el('span', { class: 'inline-note-icon', title: s.notePrefix }, svgIcon(ICONS.note, 13)))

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

/**
 * 方向 B（Things 3 / macOS 柔和留白风）任务行：
 * - 折叠态极净 2–3 行：圆圈 + 标题、来源 + 右侧时间、以及可选 Bot Inbox 胶囊 + 一键结项；
 * - 点击行原位展开：展示详情、建议 Bot、原位备注、附件链接、打开对话/交给 Agent 与完整操作。
 */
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
  const isConfirmingThis =
    state.confirmDelete !== null &&
    state.confirmDelete.id === item.id &&
    state.confirmDelete.filePath === boundFilePath
  const attachments = getVisibleAttachmentLinks(item)
  const chatTarget = resolveItemChatTarget(item, state.board)
  const isOpeningChat = state.openingChatItemId === item.id
  const { time, statusTag } = splitTimestampAndStatus(item.timestamp)

  const card = el('article', {
    class: `card-row ${item.section}${isExpanded ? ' is-expanded' : ''}${isActive ? ' is-active' : ''}`,
    tabindex: '-1',
    'data-item-id': item.id
  })

  card.addEventListener('focusin', () => handlers.onSelectActive(item.id))

  card.addEventListener('click', (e) => {
    const target = e.target as HTMLElement | null
    if (target?.closest('button, a, input, textarea, select')) return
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

  // Line 1: 纯净标题（零冗余角标干扰）
  const titleEl = el('h3', { class: 'card-title' })
  renderRichText(titleEl, item.title, handlers.onOpenExternal)
  body.append(titleEl)

  // Line 2: 左侧来源（及未保存备注草稿标记） + 右侧安静时间（严格对齐方向 B 范例）
  const hasDraft = !!state.inlineNotes[draftCacheKey(boundFilePath, item.id)]
  const cleanSource = item.source ? item.source.replace(/`([^`]+)`/g, '$1') : ''
  if (cleanSource || time || (!isExpanded && hasDraft)) {
    const subline = el('div', { class: 'card-subline' })
    const leftMeta = el('div', { class: 'subline-left' })
    if (cleanSource) {
      leftMeta.append(el('span', { class: 'source-chip', title: cleanSource }, cleanSource))
    }
    if (!isExpanded && hasDraft) {
      leftMeta.append(el('span', { class: 'note-pill is-dirty' }, svgIcon(ICONS.note, 10), s.noteDraft))
    }
    subline.append(leftMeta)
    if (time) {
      subline.append(el('span', { class: 'time-text', title: item.timestamp }, time))
    }
    body.append(subline)
  }

  // Line 3: Bot Inbox 实时关联胶囊 + 全单完成时的「一键结项」按钮
  const linkedInbox = state.board?.itemInbox?.[item.id]
  let inboxPillBtn: HTMLButtonElement | undefined
  let inboxDoneBtn: HTMLButtonElement | undefined
  if (linkedInbox) {
    const primary = linkedInbox.primary
    const statusText = s.itemStatuses[primary.status] ?? primary.status
    const toneClass =
      primary.status === 'done'
        ? 'is-done'
        : primary.status === 'needs-you'
          ? 'is-needs-you'
          : primary.status === 'working' || primary.status === 'in-progress'
            ? 'is-working'
            : 'is-muted'
    const labelText =
      s.inboxStatusLabel(primary.bot, primary.number, statusText) +
      (linkedInbox.items.length > 1 ? ` ${s.inboxMoreCount(linkedInbox.items.length - 1)}` : '')

    const inboxRow = el('div', { class: 'inbox-link-row' })
    inboxPillBtn = el(
      'button',
      {
        type: 'button',
        class: `inbox-status-pill ${toneClass}`,
        disabled: Boolean(state.openingChatItemId),
        title: primary.closeNote ? `${primary.title} — ${primary.closeNote}` : primary.title
      },
      el('span', { class: 'inbox-status-dot', 'aria-hidden': 'true' }),
      el('span', { class: 'inbox-status-text' }, labelText)
    )
    inboxPillBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      handlers.onOpenChat(item, boundFilePath, {
        bot: primary.bot,
        ...(primary.chatId ? { chatId: primary.chatId } : {})
      })
    })
    inboxRow.append(inboxPillBtn)

    if (!item.checked && linkedInbox.allDone) {
      inboxDoneBtn = el(
        'button',
        {
          type: 'button',
          class: 'inbox-complete-btn',
          disabled: state.busy,
          title: primary.closeNote ? `${s.inboxSummaryPrefix}${primary.closeNote}` : s.inboxCompleteBtn
        },
        s.inboxCompleteBtn
      )
      inboxDoneBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        handlers.onToggle(item, boundFilePath, { bot: primary.bot, num: primary.number })
      })
      inboxRow.append(inboxDoneBtn)
    }
    body.append(inboxRow)
  }

  if (!isExpanded) {
    cardControlRefs.set(card, {
      chk,
      inboxPill: inboxPillBtn,
      inboxDoneBtn
    })
  } else {
    // 展开态：柔和元数据条（状态标签、建议处理人、最近派发）
    const rawLastDispatch = buildDispatchPill(item, boundFilePath, state, s, handlers)
    const lastDispatch =
      rawLastDispatch && linkedInbox && state.board?.lastDispatches?.[item.id]?.bot === linkedInbox.primary.bot
        ? null
        : rawLastDispatch
    if (statusTag || item.suggestedBot || lastDispatch) {
      const metaRow = el('div', { class: 'meta-row expanded-meta' })
      if (statusTag) metaRow.append(el('span', { class: 'status-tag' }, statusTag))
      if (item.suggestedBot) {
        metaRow.append(el('span', { class: `bot-pill ${botColorClass(item.suggestedBot)}` }, s.suggestBadge(item.suggestedBot)))
      }
      if (lastDispatch) metaRow.append(lastDispatch)
      body.append(metaRow)
    }

    if (item.detail) {
      const fullDetail = el('p', { class: 'card-detail is-full' })
      const lines = item.detail.split('\n')
      lines.forEach((ln, idx) => {
        if (idx > 0) fullDetail.append(document.createElement('br'))
        renderRichText(fullDetail, ln, handlers.onOpenExternal)
      })
      body.append(fullDetail)
    }

    if (linkedInbox?.primary.closeNote) {
      body.append(
        el(
          'div',
          { class: 'inbox-summary-box' },
          el('span', { class: 'inbox-summary-prefix' }, s.inboxSummaryPrefix),
          el('span', undefined, linkedInbox.primary.closeNote)
        )
      )
    }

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

    // 方向 B 展开态操作底栏：左侧次要整理操作，右侧圆润胶囊主动作（打开对话 / 交给 Agent）
    const actions = el('div', { class: 'card-actions' })
    const leftGroup = el('div', { class: 'action-group' })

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
      leftGroup.append(delConfirm, delCancel)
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
      leftGroup.append(delBtn)
    }

    const rightGroup = el('div', { class: 'action-group primary-pills' })
    let expandedChatBtn: HTMLButtonElement | undefined
    if (chatTarget && !lastDispatch) {
      expandedChatBtn = el(
        'button',
        {
          class: 'pill-action-btn chat-jump-btn',
          type: 'button',
          disabled: Boolean(state.openingChatItemId),
          title: s.openChatTip(chatTarget.bot, chatTarget.bound)
        },
        isOpeningChat ? s.openingChat : s.openChatLabel(chatTarget.bot)
      )
      expandedChatBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        handlers.onOpenChat(item, boundFilePath)
      })
      rightGroup.append(expandedChatBtn)
    }

    const agentBtn = el(
      'button',
      {
        class: `pill-action-btn is-accent agent-trigger${state.dispatchId === item.id ? ' active' : ''}`,
        type: 'button'
      },
      s.sendToAgent
    )
    agentBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      handlers.onStartDispatch(item)
    })
    rightGroup.append(agentBtn)

    actions.append(leftGroup, rightGroup)
    body.append(actions)

    if (state.dispatchId === item.id) {
      body.append(buildDispatchDrawer(item, state, verifiedBots, s, handlers))
    }

    cardControlRefs.set(card, {
      chk,
      dispatchPill: lastDispatch ?? undefined,
      inboxPill: inboxPillBtn,
      inboxDoneBtn,
      chatBtn: expandedChatBtn
    })
  }

  main.append(body)
  card.append(main)
  return card
}
