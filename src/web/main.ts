import { createPanelActions } from './actions'
import { renderBoardView } from './board'
import { createInitialState } from './state'
import { STYLES } from './style'
import { renderToastView } from './toast'
import { createTopbarController } from './topbar'

const styleEl = document.createElement('style')
styleEl.textContent = STYLES
document.head.append(styleEl)

// 分离持久顶栏、动态内容区和独立 Toast 容器，避免重绘打断搜索框中文 IME 与正在编辑的表单
const appRoot = document.createElement('div')
appRoot.className = 'app'
const topbarMount = document.createElement('div')
const boardMount = document.createElement('div')
const toastMount = document.createElement('div')
appRoot.append(topbarMount, boardMount, toastMount)
document.body.append(appRoot)

orca.on('theme', ({ colorScheme }) => {
  document.documentElement.classList.toggle('light', colorScheme === 'light')
})

const state = createInitialState()

let topbar!: ReturnType<typeof createTopbarController>

const renderBoard = () => {
  renderBoardView(boardMount, state, actions.t(), {
    card: {
      editor: {
        onCancel: actions.cancelEditor,
        onSubmitCreate: () => void actions.submitCreate(),
        onSubmitEdit: (item) => void actions.submitEdit(item),
        onReloadLatest: actions.startEdit,
        onForceOverwrite: actions.forceOverwriteLatest
      },
      onOpenExternal: (url) => void actions.openExternalSafe(url),
      onToggle: (item, boundPath) => void actions.toggleItem(item, boundPath),
      onStartEdit: actions.startEdit,
      onMove: (item, target, boundPath) => void actions.moveItem(item, target, boundPath),
      onStartDispatch: actions.startDispatch,
      onAskDelete: actions.askDelete,
      onConfirmDelete: () => void actions.confirmDelete(),
      onCancelDelete: actions.cancelDelete,
      onDispatchTargetChange: actions.setDispatchTarget,
      onDispatchPreset: actions.setDispatchPreset,
      onDispatchClose: actions.closeDispatch,
      onDispatchSend: (itemId) => void actions.sendDispatch(itemId)
    },
    settings: {
      onClose: () => {
        state.settingsOpen = false
        topbar.updateMetaAndCounts()
        renderBoard()
      },
      onSave: () => void actions.saveSettings()
    },
    onSyncPending: (boundPath, boundBot) => void actions.syncPending(boundPath, boundBot),
    onClearPending: (boundPath) => void actions.clearPending(boundPath),
    onAdoptLegacy: (boundPath) => void actions.clearPending(boundPath, { adoptLegacy: true }),
    onDismissLegacy: (boundPath) => void actions.clearPending(boundPath, { dismissLegacy: true })
  })
}

const renderToast = () => {
  renderToastView(toastMount, state, actions.t(), {
    onUndo: (undo) => void actions.undoToggle(undo)
  })
}

const actions = createPanelActions(state, {
  renderTopbar: () => topbar.ensure(),
  updateTopbar: () => topbar.updateMetaAndCounts(),
  invalidateTopbarLocale: () => topbar.invalidateLocale(),
  renderBoard,
  renderToast,
  focusDraftTitle: () => boardMount.querySelector<HTMLInputElement>('#draft-title')?.focus()
})

topbar = createTopbarController(topbarMount, state, {
  onNew: actions.openCreateComposer,
  onRefresh: () => void actions.loadBoard(true),
  onOpenFile: () => void actions.openRawFile(),
  onToggleSettings: actions.toggleSettings,
  onTabChange: actions.setTab,
  onSearchChange: actions.setSearch,
  onBotFilterChange: actions.setBotFilter
})

orca.plugin.on('todos.changed', actions.handleBoardBroadcast)

void actions.loadBoard(false)
