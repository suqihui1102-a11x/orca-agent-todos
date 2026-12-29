import { createPanelActions } from './actions'
import { createBoardController, createQuickCaptureController } from './board'
import { resolveItemChatTarget } from './selectors'
import { createInitialState } from './state'
import { STYLES } from './style'
import { renderToastView } from './toast'
import { createTopbarController } from './topbar'

const styleEl = document.createElement('style')
styleEl.textContent = STYLES
document.head.append(styleEl)

// 持久容器分离：顶栏、自然语法速记栏、列表内容区、Raycast 底部动作坞与 Toast 独立挂载，绝不打断输入法与滚动
const appRoot = document.createElement('div')
appRoot.className = 'app'
const topbarMount = document.createElement('div')
const quickMount = document.createElement('div')
const boardMount = document.createElement('div')
const dockMount = document.createElement('div')
const toastMount = document.createElement('div')
toastMount.setAttribute('role', 'status')
toastMount.setAttribute('aria-live', 'polite')
appRoot.append(topbarMount, quickMount, boardMount, dockMount, toastMount)
document.body.append(appRoot)

orca.on('theme', ({ colorScheme }) => {
  document.documentElement.classList.toggle('light', colorScheme === 'light')
})

const state = createInitialState()

let topbar!: ReturnType<typeof createTopbarController>
let quickCapture!: ReturnType<typeof createQuickCaptureController>
let boardCtrl!: ReturnType<typeof createBoardController>

const renderBoard = () => {
  boardCtrl.render(actions.t())
}

const renderToast = () => {
  renderToastView(toastMount, state, actions.t(), {
    onUndo: (undo) => void actions.undoToggle(undo)
  })
}

const actions = createPanelActions(state, {
  renderTopbar: () => topbar.ensure(),
  updateTopbar: () => topbar.updateMetaAndCounts(),
  invalidateTopbarLocale: () => {
    topbar.invalidateLocale()
    boardCtrl.clearCache()
  },
  syncQuickCapture: () => quickCapture.sync(),
  renderBoard,
  updateDispatchDrawer: () => boardCtrl.updateDispatchDrawer(actions.t()),
  updateActiveAndDock: (scrollIntoView) => boardCtrl.updateActiveAndDock(actions.t(), scrollIntoView),
  getVisibleItems: () => boardCtrl.getRenderedItems(),
  hasMoreVisibleItems: () => boardCtrl.hasMoreItems(),
  getTriageItems: () => boardCtrl.getTriageItems(),
  renderToast,
  focusDraftTitle: () => boardMount.querySelector<HTMLInputElement>('#draft-title')?.focus()
})

boardCtrl = createBoardController(boardMount, dockMount, state, {
  card: {
    editor: {
      onCancel: actions.cancelEditor,
      onToggleCreateDetails: actions.toggleCreateDetails,
      onSubmitCreate: () => void actions.submitCreate(),
      onSubmitEdit: (item) => void actions.submitEdit(item),
      onReloadLatest: (latest) => actions.startEdit(latest, true),
      onForceOverwrite: actions.forceOverwriteLatest
    },
    onOpenExternal: (url) => void actions.openExternalSafe(url),
    onToggle: (item, boundPath, fromInboxSync) => void actions.toggleItem(item, boundPath, fromInboxSync),
    onToggleExpand: actions.toggleExpand,
    onToggleMenu: actions.toggleMenu,
    onSelectActive: actions.selectActive,
    onSaveInlineNote: (item, note, boundPath) => void actions.saveInlineNote(item, note, boundPath),
    onInlineNoteBlur: actions.flushDeferredBoardRender,
    onStartEdit: (item) => actions.startEdit(item),
    onMove: (item, target, boundPath) => void actions.moveItem(item, target, boundPath),
    onStartDispatch: actions.startDispatch,
    onOpenChat: (item, boundPath, override) => void actions.openItemChat(item, boundPath, override),
    onAskDelete: actions.askDelete,
    onConfirmDelete: () => void actions.confirmDelete(),
    onCancelDelete: actions.cancelDelete,
    onDispatchTargetChange: actions.setDispatchTarget,
    onDispatchIntentChange: actions.setDispatchIntent,
    onDispatchChatModeChange: actions.setDispatchChatMode,
    onRefreshRelated: () => {
      void actions.refreshRelatedItems()
      boardCtrl.updateDispatchDrawer(actions.t())
    },
    onDispatchCustomInput: actions.setDispatchCustomInput,
    onDispatchClose: actions.closeDispatch,
    onDispatchSend: (itemId) => void actions.sendDispatch(itemId)
  },
  settings: {
    onClose: actions.toggleSettings,
    onSave: () => void actions.saveSettings()
  },
  onSyncPending: (boundPath, boundBot, pendingSnapshot) =>
    void actions.syncPending(boundPath, boundBot, pendingSnapshot),
  onClearPending: (boundPath, pendingSnapshot) => void actions.clearPending(boundPath, { pendingSnapshot }),
  onAdoptLegacy: (boundPath) => void actions.clearPending(boundPath, { adoptLegacy: true }),
  onDismissLegacy: (boundPath) => void actions.clearPending(boundPath, { dismissLegacy: true }),
  onJumpToDone: () => actions.setTab('done'),
  onToggleSectionCollapse: actions.toggleSectionCollapse,
  onExitTriage: actions.exitTriage,
  onSkipTriage: actions.skipTriage
})

quickCapture = createQuickCaptureController(quickMount, state, {
  onInput: actions.setQuickCaptureText,
  onSubmit: () => void actions.quickCreate()
})

topbar = createTopbarController(topbarMount, state, {
  onNew: actions.openCreateComposer,
  onRefresh: () => void actions.loadBoard(true),
  onOpenFile: () => void actions.openRawFile(),
  onToggleSettings: actions.toggleSettings,
  onToggleTriage: actions.toggleTriage,
  onTabChange: actions.setTab,
  onChipChange: actions.setSemanticChip,
  onSearchChange: actions.setSearch,
  onBotFilterChange: actions.setBotFilter,
  onToggleSearch: actions.toggleSearchOpen,
  onToggleQuickCapture: () => {
    actions.toggleQuickCapture()
    if (state.quickCaptureOpen) quickCapture.focus()
  },
  onToggleTopbarMenu: actions.toggleTopbarMenu
})

// 点击空白处收起顶部「⋯」菜单与卡片菜单，鼠标点击任务区时保持底部键盘动作坞安静退场
document.addEventListener('click', (e) => {
  const target = e.target as HTMLElement | null
  if (state.topbarMenuOpen && !target?.closest('.topbar-menu-wrap')) {
    actions.closeTopbarMenu()
  }
  if (state.menuOpenId && !target?.closest('.row-menu, .menu-trigger')) {
    actions.closeMenu()
  }
  if (state.keyboardNavActive && !target?.closest('.action-dock')) {
    actions.setKeyboardNavActive(false)
  }
})

// Linear × Superhuman 全键盘快捷键（自动避让输入框与 IME 组合态）
document.addEventListener('keydown', (e) => {
  if (e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return
  const target = e.target as HTMLElement | null
  const inEditable = Boolean(target?.closest('input, textarea, select, [contenteditable="true"]'))

  const drawerVisible = state.dispatchId && boardMount.querySelector('.drawer')?.getClientRects().length
  if (e.key === 'Escape') {
    if (inEditable) {
      target?.blur()
      return
    }
    if (state.topbarMenuOpen) {
      e.preventDefault()
      actions.closeTopbarMenu()
      return
    }
    if (state.menuOpenId) {
      e.preventDefault()
      actions.closeMenu()
      return
    }
    if (drawerVisible) {
      e.preventDefault()
      actions.closeDispatch()
      return
    }
    if (state.creating || state.editingId) {
      e.preventDefault()
      actions.cancelEditor()
      return
    }
    if (state.settingsOpen) {
      e.preventDefault()
      actions.toggleSettings()
      return
    }
    if (state.triageMode) {
      e.preventDefault()
      actions.exitTriage()
      return
    }
    if (state.expandedId) {
      e.preventDefault()
      state.expandedId = null
      renderBoard()
      return
    }
    if (state.keyboardNavActive) {
      e.preventDefault()
      actions.setKeyboardNavActive(false)
      return
    }
    if (state.searchOpen && !state.search && state.botFilter === 'all' && state.semanticChip === 'all') {
      e.preventDefault()
      actions.toggleSearchOpen()
    }
    return
  }

  if (inEditable || state.settingsOpen || state.creating || state.editingId) return

  const key = e.key.toLowerCase()
  if (drawerVisible && !(state.triageMode && key === 'a')) return
  if (e.repeat && ['x', 'i', 'p', 'a', 'c'].includes(key)) return
  if (state.menuOpenId && !['j', 'k', 'arrowup', 'arrowdown'].includes(key)) return
  const inInteractive = Boolean(target?.closest('button, a, summary, [role="button"], [role="menuitem"]'))
  if (key === '/' && !state.triageMode) {
    e.preventDefault()
    topbar.focusSearch()
  } else if (key === 'c' && !state.triageMode) {
    e.preventDefault()
    actions.openCreateComposer()
  } else if (key === 'f') {
    e.preventDefault()
    actions.toggleTriage()
  } else if (key === 'j' || e.key === 'ArrowDown') {
    e.preventDefault()
    actions.moveCursor(1)
  } else if (key === 'k' || e.key === 'ArrowUp') {
    e.preventDefault()
    actions.moveCursor(-1)
  } else if (e.key === 'Enter' && !state.triageMode && !inInteractive) {
    const item = actions.getFocusedItem()
    if (item) {
      e.preventDefault()
      actions.toggleExpand(item.id)
    }
  } else if (key === 'x') {
    const item = actions.getFocusedItem()
    if (item && state.board?.filePath) {
      e.preventDefault()
      void actions.toggleItem(item, state.board.filePath)
    }
  } else if (key === 'a') {
    const item = actions.getFocusedItem()
    if (item) {
      e.preventDefault()
      actions.startDispatch(item)
    }
  } else if (key === 'g' && !state.triageMode) {
    const item = actions.getFocusedItem()
    if (item && state.board?.filePath && resolveItemChatTarget(item, state.board)) {
      e.preventDefault()
      void actions.openItemChat(item, state.board.filePath)
    }
  } else if (key === 'i') {
    const item = actions.getFocusedItem()
    if (item && !item.checked && state.board?.filePath) {
      e.preventDefault()
      void actions.moveItem(item, item.section === 'doing' ? 'todo' : 'doing', state.board.filePath)
    }
  } else if (key === 'p') {
    const item = actions.getFocusedItem()
    if (item && !item.checked && state.board?.filePath) {
      e.preventDefault()
      void actions.moveItem(item, item.section === 'urgent' ? 'todo' : 'urgent', state.board.filePath)
    }
  } else if (key === 's' && state.triageMode) {
    e.preventDefault()
    actions.skipTriage()
  }
})

orca.plugin.on('todos.changed', actions.handleBoardBroadcast)

// 面板被直接销毁时可能收不到 pagehide，Worker 侧会让心跳过期。
let inView = false
let focused = true
function reportActivity(): void {
  void orca.plugin.request('todos.active', inView && focused && !document.hidden).catch(() => undefined)
}
new IntersectionObserver(([entry]) => {
  inView = entry.isIntersecting
  reportActivity()
}).observe(appRoot)
document.addEventListener('visibilitychange', reportActivity)
window.addEventListener('focus', () => {
  focused = true
  reportActivity()
})
window.addEventListener('blur', () => {
  focused = false
  reportActivity()
})
window.addEventListener('pagehide', () => {
  void orca.plugin.request('todos.active', false).catch(() => undefined)
})
window.addEventListener('pageshow', reportActivity)
setInterval(() => {
  if (inView && focused && !document.hidden) reportActivity()
}, 20_000)

void actions.hydrateCollapsedSections()
void actions.loadBoard(false)
