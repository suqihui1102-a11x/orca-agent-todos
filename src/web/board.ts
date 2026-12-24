import { getEffectiveLocale, getStrings, type Strings } from '../i18n'
import type { PendingSnapshot, TodoItem, TodoSection } from '../protocol'
import {
  buildCard,
  buildDispatchDrawer,
  buildTriageView,
  getVisibleAttachmentLinks,
  syncCardTransientControls,
  type CardHandlers
} from './card'
import { el, ICONS, svgIcon } from './dom'
import { buildEditorForm } from './editor'
import {
  computeFilteredBoard,
  deriveBoardView,
  isSectionCollapsedInView,
  parseQuickCapture,
  resolveItemChatTarget,
  selectFilteredSections
} from './selectors'
import { buildSettingsDrawer, type SettingsHandlers } from './settings'
import { draftCacheKey, PAGE_LIMIT, type AppState } from './state'

export interface QuickCaptureHandlers {
  onInput: (text: string) => void
  onSubmit: () => void
}

/** 持久顶部自然语法速记栏：不随面板重绘销毁，保障中文 IME 连续录入 */
export function createQuickCaptureController(mount: HTMLElement, state: AppState, handlers: QuickCaptureHandlers) {
  let builtPath = ''
  let inputEl: HTMLInputElement | null = null
  let previewEl: HTMLElement | null = null
  let wrapEl: HTMLElement | null = null

  function updatePreview(): void {
    if (!previewEl) return
    const locale = getEffectiveLocale(state.board?.config.language ?? 'auto', orca.locale)
    const s = getStrings(locale)
    const view = deriveBoardView(state.board)
    const parsed = parseQuickCapture(state.quickCaptureText, view.filterBots)
    previewEl.replaceChildren()
    if (parsed.urgent) {
      previewEl.append(el('span', { class: 'qc-tag urgent' }, `⚡ ${s.quickUrgentTag}`))
    }
    if (parsed.suggestedBot) {
      previewEl.append(el('span', { class: 'qc-tag bot' }, `@${parsed.suggestedBot}`))
    }
  }

  function syncVisibilityAndValue(): void {
    const locale = getEffectiveLocale(state.board?.config.language ?? 'auto', orca.locale)
    if (!inputEl || builtPath !== state.quickCaptureFilePath) {
      buildInput(state.quickCaptureFilePath)
    }
    if (wrapEl) {
      wrapEl.hidden = !state.quickCaptureOpen || state.settingsOpen || state.triageMode || state.creating || state.loading
    }
    if (inputEl && inputEl.value !== state.quickCaptureText && document.activeElement !== inputEl) {
      inputEl.value = state.quickCaptureText
    }
    if (inputEl) {
      inputEl.placeholder = getStrings(locale).quickCapturePlaceholder
      inputEl.disabled = state.busy
    }
    updatePreview()
  }

  function buildInput(path: string): void {
    builtPath = path

    wrapEl = el('div', { class: 'quick-capture-wrap' })
    const box = el('div', { class: 'quick-capture' })
    box.append(el('span', { class: 'quick-capture-icon' }, svgIcon(ICONS.plus, 13)))

    const input = el('input', {
      id: 'quick-capture-input',
      class: 'quick-capture-input',
      type: 'text',
      value: state.quickCaptureText
    })
    inputEl = input
    // A → B → A 后路径相同，仍须拒绝旧节点迟到的组合输入事件。
    const isCurrent = () => input === inputEl && path === state.quickCaptureFilePath
    let composing = false
    input.addEventListener('compositionstart', () => {
      if (isCurrent()) composing = true
    })
    input.addEventListener('compositionend', () => {
      if (!isCurrent()) return
      composing = false
      handlers.onInput(input.value)
      updatePreview()
    })
    input.addEventListener('input', () => {
      if (!isCurrent() || composing) return
      handlers.onInput(input.value)
      updatePreview()
    })
    input.addEventListener('keydown', (e) => {
      if (!isCurrent() || composing || e.isComposing) return
      if (e.key === 'Enter') {
        e.preventDefault()
        handlers.onSubmit()
      } else if (e.key === 'Escape') {
        e.preventDefault()
        input.blur()
      }
    })

    previewEl = el('div', { class: 'qc-preview' })
    box.append(input, previewEl)
    wrapEl.append(box)
    mount.replaceChildren(wrapEl)
  }

  function focus(): void {
    if (!inputEl) return
    inputEl.focus()
  }

  return { ensure: syncVisibilityAndValue, sync: syncVisibilityAndValue, focus }
}

export interface BoardHandlers {
  card: CardHandlers
  settings: SettingsHandlers
  onSyncPending: (boundFilePath: string, boundBot: string, pendingSnapshot: PendingSnapshot) => void
  onClearPending: (boundFilePath: string, pendingSnapshot: PendingSnapshot) => void
  onAdoptLegacy: (boundFilePath: string) => void
  onDismissLegacy: (boundFilePath: string) => void
  onJumpToDone: () => void
  onToggleSectionCollapse: (section: TodoSection) => void
  onExitTriage: () => void
  onSkipTriage: () => void
}

function sectionLabel(sec: TodoSection, s: Strings): string {
  return sec === 'urgent' ? s.secUrgent : sec === 'doing' ? s.secDoing : sec === 'done' ? s.secDone : s.secTodo
}

/**
 * 局部复用面板渲染器：
 * - 普通卡片按 `${filePath}:${item.id}` + 视觉签名缓存 DOM，切游标/改搜索/改单卡不重建未变兄弟卡片；
 * - 底部 1 行 Raycast 上下文动作坞随 `activeId` 独立原位更新，零全量 DOM 抖动。
 */
export function createBoardController(
  mount: HTMLElement,
  dockMount: HTMLElement,
  state: AppState,
  handlers: BoardHandlers
) {
  const cardCache = new Map<string, { el: HTMLElement; sig: string }>()
  const renderedById = new Map<string, HTMLElement>()
  let lastActiveId: string | null = null
  let lastCachedPath = ''
  let lastVisibleItems: TodoItem[] = []
  let lastRenderedItems: TodoItem[] = []
  let lastTriageItems: TodoItem[] = []
  let lastBoundFilePath = ''

  function clearCache(): void {
    cardCache.clear()
    renderedById.clear()
    lastActiveId = null
  }

  function getVisibleItems(): TodoItem[] {
    return lastVisibleItems
  }

  function getRenderedItems(): TodoItem[] {
    return lastRenderedItems
  }

  function hasMoreItems(): boolean {
    return lastRenderedItems.length < lastVisibleItems.length
  }

  function getTriageItems(): TodoItem[] {
    return lastTriageItems
  }

  function buildCardWithReuse(
    item: TodoItem,
    boundFilePath: string,
    verifiedBots: string[],
    locale: string,
    s: Strings,
    mountedKeys: Set<string>
  ): HTMLElement {
    const isEditing = state.editingId === item.id
    const isDispatchingThis = state.dispatchId === item.id
    const isExpanded = state.expandedId === item.id || isDispatchingThis
    const isMenuOpen = !isExpanded && state.menuOpenId === item.id
    const isConfirmingThis =
      state.confirmDelete !== null &&
      state.confirmDelete.id === item.id &&
      state.confirmDelete.filePath === boundFilePath

    // 编辑态、派发抽屉、菜单或确认删除态需实时反映表单/草稿，不走静态缓存；其余所有兄弟卡片直接复用原 DOM
    const cacheable = !isEditing && !isExpanded && !isMenuOpen && !isConfirmingThis
    const cacheKey = `${boundFilePath}:${item.id}`
    const sent = state.board?.lastDispatches?.[item.id]
    const chatTarget = resolveItemChatTarget(item, state.board)
    // 签名涵盖完整 lastDispatches 与 Bot Inbox 联动状态，并将 busy / openingChatItemId 拆为原位同步，避免每次操作全表重建
    const chatSig = `${sent?.at ?? ''}:${sent?.bot ?? ''}:${sent?.chatId ?? ''}:${chatTarget?.bot ?? ''}:${chatTarget?.chatId ?? ''}:${chatTarget?.bound ? 1 : 0}`
    const inbox = state.board?.itemInbox?.[item.id]
    const inboxSig = inbox
      ? `${inbox.allDone ? 1 : 0}:${inbox.items.length}:${inbox.primary.bot}#${inbox.primary.number}:${inbox.primary.status}:${inbox.primary.chatId}:${inbox.primary.title}:${inbox.primary.closeNote ?? ''}`
      : ''
    const hasDraft = !!state.inlineNotes[draftCacheKey(boundFilePath, item.id)]
    const sig = `${locale}|${item.rev}|${hasDraft}|${chatSig}|${inboxSig}`

    if (cacheable) {
      mountedKeys.add(cacheKey)
      const hit = cardCache.get(cacheKey)
      if (hit && hit.sig === sig) {
        syncCardTransientControls(hit.el, item.id, state, s)
        return hit.el
      }
    }

    const built = buildCard(item, boundFilePath, state, verifiedBots, s, handlers.card)
    if (cacheable) {
      cardCache.set(cacheKey, { el: built, sig })
    } else {
      cardCache.delete(cacheKey)
    }
    return built
  }

  /** 仅按 FIFO 淘汰未挂载到当前视图的旧卡片，避免加载超 400 条时整表清空震荡 */
  function pruneCardCache(mountedKeys: Set<string>): void {
    if (cardCache.size <= 400) return
    for (const key of cardCache.keys()) {
      if (cardCache.size <= 320) break
      if (!mountedKeys.has(key)) cardCache.delete(key)
    }
  }

  function syncDockBodyClass(visible: boolean): void {
    if (typeof document !== 'undefined' && document.documentElement) {
      document.documentElement.classList.toggle('has-dock', visible)
    }
  }

  function renderDock(s: Strings): void {
    const activeItem = state.activeId ? lastVisibleItems.find((i) => i.id === state.activeId) : undefined
    if (
      !state.keyboardNavActive ||
      !activeItem ||
      state.triageMode ||
      state.settingsOpen ||
      state.loading ||
      (state.dispatchId && mount.querySelector('.drawer'))
    ) {
      dockMount.replaceChildren()
      syncDockBodyClass(false)
      return
    }
    const dock = el('footer', { class: 'action-dock', role: 'toolbar' })
    syncDockBodyClass(true)

    const isExpanded = state.expandedId === activeItem.id || state.dispatchId === activeItem.id
    const left = el(
      'div',
      { class: 'dock-left' },
      el('span', { class: `sec-dot ${activeItem.section}` }),
      el('span', { class: 'dock-title', title: activeItem.title }, activeItem.title)
    )

    const right = el('div', { class: 'dock-actions' })

    const expandLabel = isExpanded ? s.collapse : s.dockHints.expand
    const expandBtn = el(
      'button',
      {
        class: 'dock-btn dock-btn-secondary',
        type: 'button',
        title: `${expandLabel} (↵)`,
        'aria-label': `${expandLabel} (↵)`
      },
      el('kbd', { class: 'kbd' }, '↵'),
      el('span', { class: 'dock-btn-label' }, expandLabel)
    )
    expandBtn.addEventListener('click', () => handlers.card.onToggleExpand(activeItem.id))
    right.append(expandBtn)

    const agentBtn = el(
      'button',
      {
        class: 'dock-btn accent',
        type: 'button',
        title: `${s.sendToAgent} (A)`,
        'aria-label': `${s.sendToAgent} (A)`
      },
      el('kbd', { class: 'kbd' }, 'A'),
      el('span', { class: 'dock-btn-label' }, s.sendToAgent)
    )
    agentBtn.addEventListener('click', () => handlers.card.onStartDispatch(activeItem))
    right.append(agentBtn)

    const dockChatTarget = resolveItemChatTarget(activeItem, state.board)
    if (dockChatTarget) {
      const chatTip = s.openChatTip(dockChatTarget.bot, dockChatTarget.bound)
      const chatBtn = el(
        'button',
        {
          class: 'dock-btn',
          type: 'button',
          disabled: Boolean(state.openingChatItemId),
          title: chatTip,
          'aria-label': chatTip
        },
        el('kbd', { class: 'kbd' }, 'G'),
        el('span', { class: 'dock-btn-label' }, s.dockHints.chat)
      )
      chatBtn.addEventListener('click', () => handlers.card.onOpenChat(activeItem, lastBoundFilePath))
      right.append(chatBtn)
    }

    const doneLabel = activeItem.checked ? s.dockHints.reopen : s.dockHints.done
    const doneBtn = el(
      'button',
      {
        class: 'dock-btn',
        type: 'button',
        disabled: state.busy,
        title: `${doneLabel} (X)`,
        'aria-label': `${doneLabel} (X)`
      },
      el('kbd', { class: 'kbd' }, 'X'),
      el('span', { class: 'dock-btn-label' }, doneLabel)
    )
    doneBtn.addEventListener('click', () => handlers.card.onToggle(activeItem, lastBoundFilePath))
    right.append(doneBtn)

    if (!activeItem.checked) {
      const doingTarget: TodoSection = activeItem.section === 'doing' ? 'todo' : 'doing'
      const doingLabel = doingTarget === 'doing' ? s.dockHints.doing : s.optTodo
      const doingBtn = el(
        'button',
        {
          class: 'dock-btn dock-btn-secondary',
          type: 'button',
          disabled: state.busy,
          title: `${doingLabel} (I)`,
          'aria-label': `${doingLabel} (I)`
        },
        el('kbd', { class: 'kbd' }, 'I'),
        el('span', { class: 'dock-btn-label' }, doingLabel)
      )
      doingBtn.addEventListener('click', () => handlers.card.onMove(activeItem, doingTarget, lastBoundFilePath))
      right.append(doingBtn)

      const moveTarget: TodoSection = activeItem.section === 'urgent' ? 'todo' : 'urgent'
      const priLabel = moveTarget === 'urgent' ? s.dockHints.priority : s.optTodo
      const priBtn = el(
        'button',
        {
          class: 'dock-btn dock-btn-secondary',
          type: 'button',
          disabled: state.busy,
          title: `${priLabel} (P)`,
          'aria-label': `${priLabel} (P)`
        },
        el('kbd', { class: 'kbd' }, 'P'),
        el('span', { class: 'dock-btn-label' }, priLabel)
      )
      priBtn.addEventListener('click', () => handlers.card.onMove(activeItem, moveTarget, lastBoundFilePath))
      right.append(priBtn)
    }

    const primaryLink = getVisibleAttachmentLinks(activeItem)[0] ?? activeItem.links[0]
    if (primaryLink) {
      const linkBtn = el(
        'button',
        {
          class: 'dock-btn dock-link',
          type: 'button',
          title: primaryLink.url,
          'aria-label': primaryLink.label || primaryLink.url
        },
        svgIcon(ICONS.ext, 10)
      )
      linkBtn.addEventListener('click', () => handlers.card.onOpenExternal(primaryLink.url))
      right.append(linkBtn)
    }

    dock.append(left, right)
    dockMount.replaceChildren(dock)
  }

  /** O(1) 原位更新游标高亮与底部动作坞（J/K 移动零全表遍历与零卡片重建） */
  function updateActiveAndDock(s: Strings, scrollIntoView = false): void {
    const closeMenuOnNode = (node: HTMLElement) => {
      if (node.classList.contains('is-menu-open') && state.menuOpenId !== node.dataset.itemId) {
        node.classList.remove('is-menu-open')
        node.querySelector('.row-menu')?.remove()
        const trigger = node.querySelector('.menu-trigger')
        trigger?.classList.remove('active')
        trigger?.setAttribute('aria-expanded', 'false')
      }
    }

    const prevNode = lastActiveId ? renderedById.get(lastActiveId) : undefined
    if (prevNode && lastActiveId !== state.activeId) {
      prevNode.classList.remove('is-active')
      closeMenuOnNode(prevNode)
    }

    // 清理可能挂在非活跃卡片上的溢出菜单
    if (!state.menuOpenId) {
      const openMenuCard = mount.querySelector<HTMLElement>('.card-row.is-menu-open')
      if (openMenuCard) closeMenuOnNode(openMenuCard)
    }

    const nextNode = state.activeId ? renderedById.get(state.activeId) : undefined
    if (nextNode) {
      nextNode.classList.add('is-active')
      closeMenuOnNode(nextNode)
      if (scrollIntoView) {
        const focused = document.activeElement
        if (focused instanceof HTMLElement && focused.closest('.card-row') && !nextNode.contains(focused)) {
          nextNode.focus({ preventScroll: true })
        }
        nextNode.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
      }
    }
    lastActiveId = state.activeId
    renderDock(s)
  }

  /** 原位替换当前打开的派发抽屉（切换接收人/意图/发送状态零整板重建，彻底杜绝滚动条弹回顶部） */
  function updateDispatchDrawer(s: Strings): void {
    if (!state.dispatchId || !state.board) {
      render(s)
      return
    }
    const item = state.board.items.find((i) => i.id === state.dispatchId)
    const hostCard = state.triageMode
      ? mount.querySelector<HTMLElement>('.triage-card')
      : Array.from(mount.querySelectorAll<HTMLElement>('.card-row[data-item-id]')).find(
          (node) => node.dataset.itemId === state.dispatchId
        )
    const existingDrawer = hostCard?.querySelector<HTMLElement>('.drawer')
    if (!item || !existingDrawer) {
      render(s)
      return
    }
    const view = deriveBoardView(state.board)
    const nextDrawer = buildDispatchDrawer(item, state, view.verifiedBots, s, handlers.card)
    const focused = existingDrawer.querySelector<HTMLTextAreaElement>('textarea:focus')
    existingDrawer.replaceWith(nextDrawer)
    if (focused) {
      const next = nextDrawer.querySelector('textarea')!
      next.focus({ preventScroll: true })
      next.setSelectionRange(focused.selectionStart, focused.selectionEnd)
    }
  }

  function render(s: Strings): void {
    // 捕获重绘前的滚动位置并临时锁定容器最小高度：防止复用卡片从 live DOM 挪入 DocumentFragment 瞬间导致文档高度塌缩、视口被浏览器强行弹回顶部
    const savedScrolls: { el: Element; top: number }[] = []
    if (typeof document !== 'undefined') {
      const rootScroll = document.scrollingElement || document.documentElement
      if (rootScroll && rootScroll.scrollTop > 0) {
        savedScrolls.push({ el: rootScroll, top: rootScroll.scrollTop })
      }
      let parent = mount.parentElement
      while (parent && parent !== rootScroll) {
        if (parent.scrollTop > 0) savedScrolls.push({ el: parent, top: parent.scrollTop })
        parent = parent.parentElement
      }
    }
    const prevMountHeight = mount.offsetHeight
    if (prevMountHeight > 0) {
      mount.style.minHeight = `${prevMountHeight}px`
    }

    const commitMount = (nodes: DocumentFragment) => {
      mount.replaceChildren(nodes)
      // 切回原标签时恢复抽屉目标，并从 Tab 顺序中排除背景任务。
      if (state.dispatchId && mount.querySelector('.drawer')) {
        state.activeId = state.dispatchId
        for (const card of Array.from(mount.querySelectorAll<HTMLElement>('.card-row'))) {
          card.inert = card.dataset.itemId !== state.dispatchId
          card.classList.toggle('is-active', !card.inert)
        }
      }
      mount.style.minHeight = ''
      for (const entry of savedScrolls) {
        if (entry.el.scrollTop !== entry.top) {
          entry.el.scrollTop = entry.top
        }
      }
    }

    const frag = document.createDocumentFragment()
    const board = state.board
    const boundFilePath = board?.filePath || ''
    lastBoundFilePath = boundFilePath
    if (boundFilePath !== lastCachedPath) {
      cardCache.clear()
      lastCachedPath = boundFilePath
    }

    const locale = getEffectiveLocale(board?.config.language ?? 'auto', orca.locale)
    const view = deriveBoardView(board)
    const defBot = board?.effectiveDefaultBot || ''
    lastTriageItems = [...view.urgent, ...view.todo]
    renderedById.clear()
    const mountedKeys = new Set<string>()

    try {
    if (board?.error) {
      frag.append(el('div', { class: 'error-banner' }, board.error))
    }

    if (board?.mcpWarning) {
      frag.append(el('div', { class: 'sync-banner is-warn' }, el('div', { class: 'sync-banner-text' }, board.mcpWarning)))
    }
    if (board?.configWarning) {
      frag.append(
        el('div', { class: 'sync-banner is-warn' }, el('div', { class: 'sync-banner-text' }, board.configWarning))
      )
    }

    if (board?.storageError) {
      frag.append(
        el('div', { class: 'sync-banner is-warn' }, el('div', { class: 'sync-banner-text' }, board.storageError))
      )
    }

    if (board?.truncatedMeta) {
      frag.append(
        el('div', { class: 'error-banner' }, s.truncatedMetaHint)
      )
    } else if (board?.truncated) {
      frag.append(
        el(
          'div',
          { class: 'sync-banner is-warn' },
          el('div', { class: 'sync-banner-text' }, s.truncatedHint(board.items.length, board.totalItems))
        )
      )
    }

    if (state.settingsOpen) {
      lastVisibleItems = []
      lastRenderedItems = []
      frag.append(buildSettingsDrawer(state, view.verifiedBots, s, handlers.settings))
      commitMount(frag)
      renderDock(s)
      return
    }

    // Superhuman 逐条专注清零模式
    if (state.triageMode) {
      lastVisibleItems = lastTriageItems
      lastRenderedItems = lastTriageItems
      frag.append(
        buildTriageView(lastTriageItems, boundFilePath, state, view.verifiedBots, s, {
          ...handlers.card,
          onExitTriage: handlers.onExitTriage,
          onSkipTriage: handlers.onSkipTriage
        })
      )
      commitMount(frag)
      renderDock(s)
      return
    }

    const legacyCount = board?.legacyPendingCount ?? 0
    if (legacyCount > 0) {
      const legBanner = el(
        'div',
        { class: 'sync-banner is-warn' },
        el('div', { class: 'sync-banner-text' }, s.legacyPendingHint(legacyCount)),
        el(
          'div',
          { class: 'sync-banner-actions' },
          (() => {
            const adoptBtn = el('button', { class: 'btn btn-xs', type: 'button' }, s.legacyAdoptBtn)
            adoptBtn.addEventListener('click', () => handlers.onAdoptLegacy(boundFilePath))
            return adoptBtn
          })(),
          (() => {
            const disBtn = el('button', { class: 'ghost-btn', type: 'button' }, s.legacyDismissBtn)
            disBtn.addEventListener('click', () => handlers.onDismissLegacy(boundFilePath))
            return disBtn
          })()
        )
      )
      frag.append(legBanner)
    }

    const pending = board?.pendingChanges ?? []
    if (pending.length > 0) {
      const realPending = pending.filter((p) => !p.overflowOnly)
      const latest = realPending.at(-1)
      const pendingSnapshot = pending.map(({ id, overflowGeneration }) =>
        overflowGeneration === undefined ? { id } : { id, overflowGeneration })
      const disabled = state.syncingPending || Boolean(board?.truncatedMeta)
      const banner = el(
        'div',
        { class: 'sync-banner' },
        el(
          'div',
          { class: 'sync-banner-text' },
          el('div', { class: 'sync-banner-title' }, latest ? s.pendingTitle(realPending.length) : s.pendingOverflow),
          latest && board?.pendingOverflow ? el('div', { class: 'sync-banner-sub' }, s.pendingOverflow) : null,
          latest ? el('div', { class: 'sync-banner-sub', title: latest.summary }, s.pendingLatest(latest.summary)) : null
        ),
        el(
          'div',
          { class: 'sync-banner-actions' },
          defBot
            ? (() => {
                const notifyBtn = el(
                  'button',
                  {
                    class: 'btn btn-soft btn-xs',
                    type: 'button',
                    disabled
                  },
                  svgIcon(ICONS.send, 11),
                  state.syncingPending ? s.syncing : s.notifyBot(defBot)
                )
                // 绑定渲染时的台账路径、目标 Bot 与精确待同步变更集合
                notifyBtn.addEventListener('click', () => handlers.onSyncPending(boundFilePath, defBot, pendingSnapshot))
                return notifyBtn
              })()
            : null,
          (() => {
            const dismissBtn = el('button', { class: 'ghost-btn', type: 'button', title: s.dismissPendingTip, 'aria-label': s.dismissPendingTip, disabled }, '×')
            dismissBtn.addEventListener('click', () => handlers.onClearPending(boundFilePath, pendingSnapshot))
            return dismissBtn
          })()
        )
      )
      frag.append(banner)
    }

    if (state.creating) {
      frag.append(buildEditorForm('create', state, view.verifiedBots, s, handlers.card.editor))
    }

    const filtered = computeFilteredBoard(view, state.search, state.botFilter)
    const sections = selectFilteredSections(view, state.tab, state.search, state.botFilter, state.semanticChip)
    const isCollapsibleTab = state.tab === 'open'
    const isCollapsedSec = (key: TodoSection) =>
      isSectionCollapsedInView(state.tab, key, state.search, state.collapsedSections, state.searchCollapsedOverrides, state.botFilter, state.semanticChip)
    const totalMatched = sections.reduce((sum, sec) => sum + sec.items.length, 0)
    lastVisibleItems = sections.flatMap((sec) => (isCollapsedSec(sec.key) ? [] : sec.items))
    lastRenderedItems = []

    // 若当前游标已不在可见列表中，自动复位（不强行抢占视线，只清无效引用）
    if (state.activeId && !lastVisibleItems.some((i) => i.id === state.activeId)) {
      state.activeId = null
    }

    const content = el('main', { class: 'content' })
    let mountedEditingInList = false

    if (state.loading) {
      content.append(el('div', { class: 'empty' }, el('div', { class: 'empty-title' }, s.loading)))
    } else {
      const totalExpandedVisible = lastVisibleItems.length
      const q = state.search.trim()
      if (totalMatched === 0) {
        const emptyBox = el(
          'div',
          { class: 'empty' },
          el(
            'div',
            { class: 'empty-title' },
            q || state.botFilter !== 'all' || state.semanticChip !== 'all'
              ? s.emptyFilterTitle
              : state.tab === 'done'
                ? s.emptyDoneTitle
                : s.emptyAllClearTitle
          ),
          el(
            'div',
            { class: 'empty-sub' },
            q || state.botFilter !== 'all' || state.semanticChip !== 'all' ? s.emptyFilterSub : s.emptyAllClearSub
          )
        )
        // 搜索无未完成命中但已结项有结果时，一键直跳已结项
        if ((q || state.botFilter !== 'all') && state.tab !== 'done' && filtered.counts.done > 0) {
          const jumpBtn = el(
            'button',
            { class: 'btn btn-soft empty-jump-btn', type: 'button' },
            s.jumpToDoneMatches(filtered.counts.done)
          )
          jumpBtn.addEventListener('click', handlers.onJumpToDone)
          emptyBox.append(jumpBtn)
        }
        content.append(emptyBox)
      } else {
        const sectionEls = new Map<TodoSection, HTMLElement>()
        const renderedPerSection = new Map<TodoSection, number>()
        let renderedCount = 0

        const buildSectionHeader = (secKey: TodoSection, count: number, collapsed: boolean): HTMLElement => {
          const titleEl = el(
            'span',
            { class: 'section-title' },
            el('span', { class: `sec-dot ${secKey}` }),
            sectionLabel(secKey, s),
            isCollapsibleTab
              ? el('span', { class: `section-chevron${collapsed ? ' is-collapsed' : ' is-quiet'}`, 'aria-hidden': 'true' }, svgIcon(ICONS.chevDown, 11))
              : null
          )
          const metaEl = el(
            'span',
            { class: 'section-meta' },
            collapsed ? el('span', { class: 'section-collapsed-hint' }, s.sectionCollapsedHint) : null,
            el('span', { class: 'section-count' }, String(count))
          )
          if (!isCollapsibleTab) {
            return el('div', { class: 'section-header' }, titleEl, metaEl)
          }
          const btn = el(
            'button',
            {
              class: 'section-header section-toggle',
              type: 'button',
              'data-section': secKey,
              'aria-expanded': collapsed ? 'false' : 'true',
              title: collapsed ? s.expandSectionTip : s.collapseSectionTip
            },
            titleEl,
            metaEl
          )
          btn.addEventListener('click', () => handlers.onToggleSectionCollapse(secKey))
          return btn
        }

        const appendUpToLimit = (limit: number) => {
          let blockedByBudget = false
          for (const sec of sections) {
            if (sec.items.length === 0) continue
            const collapsed = isCollapsedSec(sec.key)
            if (collapsed) {
              // 折叠分组不占用卡片分页预算，但需在前面未展开完的分组之后按原顺序挂载
              if (!sectionEls.has(sec.key) && !blockedByBudget) {
                const group = el('section', { class: 'section-group is-collapsed', 'data-section': sec.key })
                group.append(buildSectionHeader(sec.key, sec.items.length, true))
                sectionEls.set(sec.key, group)
                content.append(group)
              }
              continue
            }

            const already = renderedPerSection.get(sec.key) ?? 0
            if (already >= sec.items.length) continue
            const budget = limit - renderedCount
            if (budget <= 0) {
              blockedByBudget = true
              break
            }

            let group = sectionEls.get(sec.key)
            if (!group) {
              group = el('section', { class: 'section-group', 'data-section': sec.key })
              group.append(buildSectionHeader(sec.key, sec.items.length, false))
              const listBox = el('div', { class: 'row-list' })
              group.append(listBox)
              sectionEls.set(sec.key, group)
              content.append(group)
            }

            const listBox = group.querySelector<HTMLElement>('.row-list')!
            const batch: TodoItem[] = sec.items.slice(already, already + budget)
            const batchFrag = document.createDocumentFragment()
            for (const item of batch) {
              if (state.editingId === item.id) mountedEditingInList = true
              lastRenderedItems.push(item)
              const cardEl = buildCardWithReuse(item, boundFilePath, view.verifiedBots, locale, s, mountedKeys)
              renderedById.set(item.id, cardEl)
              batchFrag.append(cardEl)
            }
            listBox.append(batchFrag)
            const nextAlready = already + batch.length
            renderedPerSection.set(sec.key, nextAlready)
            renderedCount += batch.length
            if (nextAlready < sec.items.length) {
              blockedByBudget = true
            }
          }
        }

        appendUpToLimit(state.visibleLimit)

        if (totalExpandedVisible > renderedCount) {
          const moreBtn = el(
            'button',
            { class: 'show-more-btn', type: 'button' },
            s.showMore(totalExpandedVisible - renderedCount)
          )
          moreBtn.addEventListener('click', () => {
            state.visibleLimit += PAGE_LIMIT
            moreBtn.remove()
            appendUpToLimit(state.visibleLimit)
            if (totalExpandedVisible > renderedCount) {
              moreBtn.textContent = s.showMore(totalExpandedVisible - renderedCount)
              content.append(moreBtn)
            }
          })
          content.append(moreBtn)
        }
      }
    }

    // 若正在编辑的条目位于第 61+ 分页之外、或因外部改名/删除/切台账未出现在当前渲染批次中，在顶部独立挂载草稿绝不丢失
    if (state.editingId && !mountedEditingInList) {
      const targetItem = state.board?.items.find((i) => i.id === state.editingId) ?? state.editingItemSnapshot
      if (targetItem) {
        frag.append(buildEditorForm('edit', state, view.verifiedBots, s, handlers.card.editor, targetItem))
      }
    }

    if (state.activeId && !lastRenderedItems.some((i) => i.id === state.activeId)) {
      state.activeId = null
    }
    lastActiveId = state.activeId
    pruneCardCache(mountedKeys)

    frag.append(content)
    commitMount(frag)
    renderDock(s)
    if (state.menuOpenId) {
      const menu = mount.querySelector<HTMLElement>('.row-menu')
      const bottom = dockMount.firstElementChild?.getBoundingClientRect().top ?? window.innerHeight
      if (menu && menu.getBoundingClientRect().bottom > bottom) {
        menu.classList.add('opens-up')
      }
    }
    } finally {
      mount.style.minHeight = ''
    }
  }

  return {
    render,
    updateActiveAndDock,
    updateDispatchDrawer,
    getVisibleItems,
    getRenderedItems,
    hasMoreItems,
    getTriageItems,
    clearCache
  }
}
