import { getEffectiveLocale, getStrings, type Strings } from '../i18n'
import type { LanguageMode, TodoBoard, TodoItem, TodoLink, TodoSection } from '../protocol'
import { deriveBoardView } from './selectors'
import { PAGE_LIMIT, type AppState, type FilterTab, type ToastState } from './state'

export interface RenderCallbacks {
  renderTopbar: () => void
  updateTopbar: () => void
  invalidateTopbarLocale: () => void
  renderBoard: () => void
  renderToast: () => void
  focusDraftTitle: () => void
}

export function createPanelActions(state: AppState, ui: RenderCallbacks) {
  let toastTimer: ReturnType<typeof setTimeout> | null = null
  let resyncingShrink = false

  function t(): Strings {
    const mode: LanguageMode = state.board?.config.language ?? 'auto'
    return getStrings(getEffectiveLocale(mode, orca.locale))
  }

  function showToast(toast: ToastState, ms = 3800): void {
    state.toast = toast
    if (toastTimer) clearTimeout(toastTimer)
    toastTimer = setTimeout(() => {
      state.toast = null
      ui.renderToast()
    }, ms)
    ui.renderToast()
  }

  async function openExternalSafe(url: string): Promise<void> {
    if (!/^https?:\/\//i.test(url)) return
    const shellApi = orca.shell
    if (!shellApi) {
      showToast({ message: t().openExternalBlocked })
      return
    }
    try {
      const res = await shellApi.openExternal(url)
      if (!res.opened && res.reason !== 'cancelled') {
        showToast({ message: t().openExternalBlocked })
      }
    } catch {
      showToast({ message: t().openExternalBlocked })
    }
  }

  function applyBoardResponse(next: TodoBoard): boolean {
    state.board = next
    ui.updateTopbar()
    if (next.conflict) {
      showToast({ message: next.conflict }, 4500)
      return false
    }
    if (next.error) {
      showToast({ message: next.error }, 5000)
      return false
    }
    if (next.storageError) {
      showToast({ message: next.storageError }, 4500)
    }
    return true
  }

  async function loadBoard(force = false): Promise<void> {
    state.loading = !state.board
    ui.renderTopbar()
    ui.renderBoard()
    ui.renderToast()
    try {
      const next = await orca.plugin.request('todos.load', { force })
      state.board = next
    } catch (e) {
      showToast({ message: `Load failed: ${e instanceof Error ? e.message : String(e)}` })
    } finally {
      state.loading = false
      ui.renderTopbar()
      ui.renderBoard()
      ui.renderToast()
    }
  }

  function handleBoardBroadcast(nextBoard: TodoBoard): void {
    const prevBoard = state.board
    const prevPath = prevBoard?.filePath || ''
    const pathSwitched = Boolean(prevPath && nextBoard.filePath !== prevPath)

    // 若广播受 200 KiB 裁剪导致可见条目数骤缩（同一台账），保留旧列表并静默回拉 750 KiB 全量快照
    if (
      !pathSwitched &&
      prevBoard &&
      nextBoard.truncated &&
      nextBoard.items.length < prevBoard.items.length &&
      !resyncingShrink
    ) {
      state.board = {
        ...nextBoard,
        items: prevBoard.items,
        truncated: prevBoard.items.length < nextBoard.totalItems
      }
      state.loading = false
      ui.renderTopbar()
      resyncingShrink = true
      void orca.plugin
        .request('todos.load', { force: false })
        .then((fullResp) => {
          if (fullResp.filePath === nextBoard.filePath) {
            state.board = fullResp
            ui.renderTopbar()
            if (!state.creating && !state.editingId && !state.dispatchId && !state.settingsOpen) {
              ui.renderBoard()
            }
          }
        })
        .catch(() => undefined)
        .finally(() => {
          resyncingShrink = false
        })
      return
    }

    state.board = nextBoard
    state.loading = false
    ui.renderTopbar()

    // 跨台账切换时，立即使旧台账的删除确认与派发抽屉失效；若正在编辑/新建，保留草稿但标为跨台账禁写并提示
    if (pathSwitched) {
      state.confirmDelete = null
      if (state.dispatchId && state.dispatchFilePath !== nextBoard.filePath) {
        state.dispatchId = null
        state.dispatchRev = ''
        state.dispatchFilePath = ''
      }
      if (state.creating || state.editingId) {
        state.editConflict = t().crossLedgerConflictHint
        state.editConflictCrossFile = true
        ui.renderBoard()
        return
      }
    }

    if (!state.creating && !state.editingId && !state.dispatchId && !state.settingsOpen) {
      ui.renderBoard()
    }
  }

  function openCreateComposer(): void {
    state.creating = !state.creating
    state.settingsOpen = false
    state.editingId = null
    state.editingRev = ''
    state.editingItemSnapshot = null
    state.editConflict = null
    state.editConflictCrossFile = false
    state.dispatchId = null
    if (state.creating) {
      state.draftFilePath = state.board?.filePath || ''
      state.draftNotifyBot = state.board?.effectiveDefaultBot || ''
      state.draft = {
        section: state.tab === 'todo' ? 'todo' : 'urgent',
        title: '',
        source: '',
        detail: '',
        suggestedBot: '',
        note: '',
        linkLabel: '',
        linkUrl: '',
        notifyDefaultBot: false
      }
    }
    ui.renderBoard()
    if (state.creating) ui.focusDraftTitle()
  }

  function toggleSettings(): void {
    state.settingsOpen = !state.settingsOpen
    state.creating = false
    state.editingId = null
    state.editingItemSnapshot = null
    state.editConflict = null
    state.editConflictCrossFile = false
    state.dispatchId = null
    if (state.settingsOpen && state.board) {
      state.settingsDraft = {
        todoFilePath: state.board.config.todoFilePath,
        defaultBot: state.board.config.defaultBot,
        language: state.board.config.language,
        notifyOnUrgent: state.board.config.notifyOnUrgent,
        pollIntervalSec: state.board.config.pollIntervalSec
      }
    }
    ui.updateTopbar()
    ui.renderBoard()
  }

  function startEdit(item: TodoItem): void {
    state.editingId = item.id
    state.editingRev = item.rev
    state.editingItemSnapshot = item
    state.editConflict = null
    state.editConflictCrossFile = false
    state.draftFilePath = state.board?.filePath || ''
    state.creating = false
    state.settingsOpen = false
    state.dispatchId = null
    state.confirmDelete = null
    state.draft = {
      section: item.section,
      title: item.title,
      source: item.source,
      detail: item.detail,
      suggestedBot: item.suggestedBot,
      note: item.note,
      linkLabel: item.links[0]?.label ?? '',
      linkUrl: item.links[0]?.url ?? '',
      notifyDefaultBot: false
    }
    ui.renderBoard()
  }

  function cancelEditor(): void {
    state.creating = false
    state.editingId = null
    state.editingRev = ''
    state.editingItemSnapshot = null
    state.editConflict = null
    state.editConflictCrossFile = false
    ui.renderBoard()
  }

  function startDispatch(item: TodoItem): void {
    if (state.dispatchId === item.id) {
      state.dispatchId = null
      state.dispatchRev = ''
      state.dispatchFilePath = ''
      ui.renderBoard()
      return
    }
    const s = t()
    const view = deriveBoardView(state.board)
    const defBot = state.board?.effectiveDefaultBot || view.verifiedBots[0] || ''
    state.dispatchId = item.id
    state.dispatchRev = item.rev
    state.dispatchFilePath = state.board?.filePath || ''
    state.editingId = null
    state.editingItemSnapshot = null
    state.editConflict = null
    state.editConflictCrossFile = false
    state.creating = false
    state.settingsOpen = false
    state.confirmDelete = null
    state.dispatchTarget = defBot
    state.dispatchText =
      item.suggestedBot && item.suggestedBot !== defBot
        ? s.presetDelegateText(item.suggestedBot)
        : s.presetCheckText
    ui.renderBoard()
  }

  async function submitCreate(): Promise<void> {
    if (state.busy || state.editConflictCrossFile) return
    const s = t()
    const expectedPath = state.draftFilePath || state.board?.filePath || ''
    if (state.board?.filePath && expectedPath && state.board.filePath !== expectedPath) {
      state.editConflict = s.crossLedgerConflictHint
      state.editConflictCrossFile = true
      showToast({ message: s.crossLedgerConflictHint }, 4500)
      ui.renderBoard()
      return
    }

    const title = state.draft.title.trim()
    if (!title) {
      showToast({ message: s.toastNeedTitle })
      return
    }
    const links: TodoLink[] = /^https?:\/\//i.test(state.draft.linkUrl.trim())
      ? [{ label: state.draft.linkLabel.trim() || 'Link', url: state.draft.linkUrl.trim() }]
      : []

    const shouldNotify = state.draft.notifyDefaultBot
    const targetBot = state.draftNotifyBot
    const noteVal = state.draft.note.trim()

    state.busy = true
    ui.renderBoard()
    try {
      const nextBoard = await orca.plugin.request('todos.upsert', {
        expectedFilePath: expectedPath,
        section: state.draft.section,
        title,
        source: state.draft.source,
        detail: state.draft.detail,
        suggestedBot: state.draft.suggestedBot,
        note: noteVal,
        links
      })
      const ok = applyBoardResponse(nextBoard)
      if (!ok) {
        if (nextBoard.filePath !== expectedPath) {
          state.editConflict = s.crossLedgerConflictHint
          state.editConflictCrossFile = true
        }
        ui.renderBoard()
        return
      }
      state.creating = false
      state.editConflict = null
      state.editConflictCrossFile = false
      ui.renderBoard()

      if (shouldNotify && targetBot && nextBoard.lastMutatedId && nextBoard.lastMutatedRev) {
        const res = await orca.plugin.request('todos.notifyAgent', {
          targetBot,
          itemId: nextBoard.lastMutatedId,
          expectedItemRev: nextBoard.lastMutatedRev,
          expectedFilePath: nextBoard.filePath,
          instruction: noteVal ? `${s.presetCheckText} (${noteVal})` : s.presetCheckText
        })
        showToast({ message: res.ok ? s.toastSynced(targetBot) : res.message })
      } else {
        showToast({ message: s.toastSaved })
      }
    } catch (e) {
      showToast({ message: `Save failed: ${e instanceof Error ? e.message : String(e)}` }, 5000)
    } finally {
      state.busy = false
      ui.renderBoard()
    }
  }

  async function submitEdit(item: TodoItem): Promise<void> {
    if (state.busy || state.editConflictCrossFile) return
    const s = t()
    const expectedPath = state.draftFilePath || state.board?.filePath || ''
    if (state.board?.filePath && expectedPath && state.board.filePath !== expectedPath) {
      state.editConflict = s.crossLedgerConflictHint
      state.editConflictCrossFile = true
      showToast({ message: s.crossLedgerConflictHint }, 4500)
      ui.renderBoard()
      return
    }

    const title = state.draft.title.trim()
    if (!title) {
      showToast({ message: s.toastNeedTitle })
      return
    }
    const nextLinks: TodoLink[] = []
    if (/^https?:\/\//i.test(state.draft.linkUrl.trim())) {
      nextLinks.push({ label: state.draft.linkLabel.trim() || 'Link', url: state.draft.linkUrl.trim() })
    }
    for (const extra of item.links.slice(1)) {
      if (!nextLinks.some((l) => l.url === extra.url)) nextLinks.push(extra)
    }

    state.busy = true
    ui.renderBoard()
    try {
      const nextBoard = await orca.plugin.request('todos.upsert', {
        id: item.id,
        expectedRev: state.editingRev,
        expectedFilePath: expectedPath,
        section: state.draft.section,
        title,
        timestamp: item.timestamp,
        source: state.draft.source,
        detail: state.draft.detail,
        suggestedBot: state.draft.suggestedBot,
        note: state.draft.note,
        links: nextLinks
      })
      const ok = applyBoardResponse(nextBoard)
      if (ok) {
        state.editingId = null
        state.editingRev = ''
        state.editingItemSnapshot = null
        state.editConflict = null
        state.editConflictCrossFile = false
        showToast({ message: s.toastSaved })
      } else if (nextBoard.conflict) {
        state.editConflict = nextBoard.conflict
        state.editConflictCrossFile = Boolean(expectedPath && nextBoard.filePath !== expectedPath)
      }
    } catch (e) {
      showToast({ message: `Save failed: ${e instanceof Error ? e.message : String(e)}` }, 5000)
    } finally {
      state.busy = false
      ui.renderBoard()
    }
  }

  function forceOverwriteLatest(latest: TodoItem): void {
    // 跨文件冲突严禁强行覆盖
    if (state.editConflictCrossFile || (state.draftFilePath && state.board?.filePath !== state.draftFilePath)) {
      showToast({ message: t().crossLedgerConflictHint }, 4500)
      return
    }
    state.editingRev = latest.rev
    state.editingItemSnapshot = latest
    state.editConflict = null
    void submitEdit(latest)
  }

  async function toggleItem(item: TodoItem, boundFilePath: string): Promise<void> {
    if (state.busy) return
    const s = t()
    const prevChecked = item.checked
    const prevSection = item.section
    state.busy = true
    try {
      const next = await orca.plugin.request('todos.toggle', {
        id: item.id,
        expectedRev: item.rev,
        checked: !prevChecked,
        expectedFilePath: boundFilePath
      })
      if (applyBoardResponse(next)) {
        const shortTitle = item.title.slice(0, 22)
        showToast({
          message: !prevChecked ? s.toastCompleted(shortTitle) : s.toastReopened(shortTitle),
          ...(next.lastMutatedId && next.lastMutatedRev
            ? {
                undoItemId: next.lastMutatedId,
                undoRev: next.lastMutatedRev,
                undoFilePath: next.filePath,
                undoChecked: prevChecked,
                undoSection: prevSection
              }
            : {})
        })
      }
    } catch (e) {
      showToast({ message: `Toggle failed: ${e instanceof Error ? e.message : String(e)}` }, 5000)
    } finally {
      state.busy = false
      ui.renderBoard()
    }
  }

  async function undoToggle(undo: {
    id: string
    rev: string
    filePath?: string
    checked: boolean
    restoreSection?: TodoSection
  }): Promise<void> {
    if (state.busy) return
    state.toast = null
    ui.renderToast()
    state.busy = true
    try {
      const next = await orca.plugin.request('todos.toggle', {
        id: undo.id,
        expectedRev: undo.rev,
        checked: undo.checked,
        restoreSection: undo.restoreSection,
        expectedFilePath: undo.filePath
      })
      applyBoardResponse(next)
    } catch (e) {
      showToast({ message: `Undo failed: ${e instanceof Error ? e.message : String(e)}` })
    } finally {
      state.busy = false
      ui.renderBoard()
    }
  }

  async function moveItem(item: TodoItem, target: TodoSection, boundFilePath: string): Promise<void> {
    if (state.busy) return
    const s = t()
    state.busy = true
    try {
      const next = await orca.plugin.request('todos.move', {
        id: item.id,
        expectedRev: item.rev,
        section: target,
        expectedFilePath: boundFilePath
      })
      if (applyBoardResponse(next)) {
        showToast({ message: target === 'urgent' ? s.toastUrgent : s.toastTodo })
      }
    } catch (e) {
      showToast({ message: `Move failed: ${e instanceof Error ? e.message : String(e)}` }, 5000)
    } finally {
      state.busy = false
      ui.renderBoard()
    }
  }

  function askDelete(item: TodoItem, boundFilePath: string): void {
    state.confirmDelete = { filePath: boundFilePath, id: item.id, rev: item.rev }
    ui.renderBoard()
  }

  async function confirmDelete(): Promise<void> {
    const target = state.confirmDelete
    if (state.busy || !target) return
    const s = t()
    state.confirmDelete = null
    state.busy = true
    try {
      const next = await orca.plugin.request('todos.delete', {
        id: target.id,
        expectedRev: target.rev,
        expectedFilePath: target.filePath
      })
      if (applyBoardResponse(next)) {
        showToast({ message: s.toastDeleted })
      }
    } catch (e) {
      showToast({ message: `Delete failed: ${e instanceof Error ? e.message : String(e)}` }, 5000)
    } finally {
      state.busy = false
      ui.renderBoard()
    }
  }

  async function sendDispatch(itemId: string): Promise<void> {
    if (state.dispatching || !state.dispatchTarget) return
    state.dispatching = true
    ui.renderBoard()
    try {
      const res = await orca.plugin.request('todos.notifyAgent', {
        targetBot: state.dispatchTarget,
        itemId,
        expectedItemRev: state.dispatchRev,
        expectedFilePath: state.dispatchFilePath || state.board?.filePath,
        instruction: state.dispatchText.trim()
      })
      if (res.board) applyBoardResponse(res.board)
      if (res.ok) {
        state.dispatchId = null
        state.dispatchRev = ''
        state.dispatchFilePath = ''
        showToast({ message: `✓ ${res.message}` })
      } else {
        showToast({ message: res.message }, 5000)
      }
    } catch (e) {
      showToast({ message: `Dispatch failed: ${e instanceof Error ? e.message : String(e)}` }, 5000)
    } finally {
      state.dispatching = false
      ui.renderBoard()
    }
  }

  async function syncPending(boundFilePath: string, boundBot: string): Promise<void> {
    if (state.syncingPending) return
    const s = t()
    if (state.board?.filePath && boundFilePath && state.board.filePath !== boundFilePath) {
      showToast({ message: s.crossLedgerConflictHint }, 4500)
      ui.renderBoard()
      return
    }
    if (!boundBot) {
      showToast({ message: s.noBotsHint })
      return
    }
    state.syncingPending = true
    ui.renderBoard()
    try {
      const res = await orca.plugin.request('todos.notifyAgent', {
        targetBot: boundBot,
        expectedFilePath: boundFilePath,
        instruction: '',
        clearPendingChanges: true
      })
      if (res.board) applyBoardResponse(res.board)
      showToast({ message: res.ok ? s.toastSynced(boundBot) : res.message }, 4200)
    } catch (e) {
      showToast({ message: `Sync failed: ${e instanceof Error ? e.message : String(e)}` }, 5000)
    } finally {
      state.syncingPending = false
      ui.renderBoard()
    }
  }

  async function clearPending(boundFilePath: string, extra?: { adoptLegacy?: boolean; dismissLegacy?: boolean }): Promise<void> {
    try {
      const next = await orca.plugin.request('todos.clearPending', {
        expectedFilePath: boundFilePath,
        ...extra
      })
      applyBoardResponse(next)
      ui.renderBoard()
    } catch (e) {
      showToast({ message: `Pending update failed: ${e instanceof Error ? e.message : String(e)}` })
    }
  }

  async function saveSettings(): Promise<void> {
    if (state.busy) return
    state.busy = true
    ui.renderBoard()
    try {
      const next = await orca.plugin.request('todos.saveSettings', {
        todoFilePath: state.settingsDraft.todoFilePath,
        defaultBot: state.settingsDraft.defaultBot,
        language: state.settingsDraft.language,
        notifyOnUrgent: state.settingsDraft.notifyOnUrgent,
        pollIntervalSec: state.settingsDraft.pollIntervalSec
      })
      state.board = next
      state.settingsOpen = false
      ui.invalidateTopbarLocale()
      ui.renderTopbar()
      ui.renderBoard()
      ui.renderToast()
      showToast({ message: t().toastSettingsSaved })
    } catch (e) {
      showToast({ message: `Settings save failed: ${e instanceof Error ? e.message : String(e)}` }, 5000)
    } finally {
      state.busy = false
      ui.renderBoard()
    }
  }

  async function openRawFile(): Promise<void> {
    try {
      const res = await orca.plugin.request('todos.openFile')
      if (!res.ok) showToast({ message: res.error || 'Failed to open file' })
    } catch (e) {
      showToast({ message: `Open failed: ${e instanceof Error ? e.message : String(e)}` })
    }
  }

  function setTab(tab: FilterTab): void {
    state.tab = tab
    state.visibleLimit = PAGE_LIMIT
    ui.updateTopbar()
    ui.renderBoard()
  }

  function setSearch(q: string): void {
    state.search = q
    state.visibleLimit = PAGE_LIMIT
    ui.renderBoard()
  }

  function setBotFilter(bot: string): void {
    state.botFilter = bot
    state.visibleLimit = PAGE_LIMIT
    ui.renderBoard()
  }

  return {
    t,
    openExternalSafe,
    loadBoard,
    handleBoardBroadcast,
    openCreateComposer,
    toggleSettings,
    startEdit,
    cancelEditor,
    startDispatch,
    submitCreate,
    submitEdit,
    forceOverwriteLatest,
    toggleItem,
    undoToggle,
    moveItem,
    askDelete,
    confirmDelete,
    cancelDelete: () => {
      state.confirmDelete = null
      ui.renderBoard()
    },
    setDispatchTarget: (bot: string) => {
      state.dispatchTarget = bot
      ui.renderBoard()
    },
    setDispatchPreset: (text: string) => {
      state.dispatchText = text
      ui.renderBoard()
    },
    closeDispatch: () => {
      state.dispatchId = null
      state.dispatchRev = ''
      state.dispatchFilePath = ''
      ui.renderBoard()
    },
    sendDispatch,
    syncPending,
    clearPending,
    saveSettings,
    openRawFile,
    setTab,
    setSearch,
    setBotFilter
  }
}
