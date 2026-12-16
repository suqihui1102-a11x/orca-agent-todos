import { getEffectiveLocale, getStrings, type Strings } from '../i18n'
import type { DispatchChatMode, DispatchIntent, LanguageMode, TodoBoard, TodoItem, TodoLink, TodoSection } from '../protocol'
import { deriveBoardView, parseQuickCapture, resolveItemChatTarget } from './selectors'
import {
  createDefaultCollapsedSections,
  createEmptyDraft,
  PAGE_LIMIT,
  type AppState,
  type FilterTab,
  type SemanticChip,
  type ToastState
} from './state'

export interface RenderCallbacks {
  renderTopbar: () => void
  updateTopbar: () => void
  invalidateTopbarLocale: () => void
  syncQuickCapture: () => void
  renderBoard: () => void
  updateDispatchDrawer: () => void
  updateActiveAndDock: (scrollIntoView?: boolean) => void
  getVisibleItems: () => TodoItem[]
  hasMoreVisibleItems: () => boolean
  getTriageItems: () => TodoItem[]
  renderToast: () => void
  focusDraftTitle: () => void
}

const VALID_HTTP_URL_RE = /^https?:\/\/\S+$/i
const COLLAPSED_SECTIONS_KEY = 'ui.collapsedSections'
const COLLAPSIBLE_SECTIONS: readonly TodoSection[] = ['urgent', 'doing', 'todo']

function computePresetText(item: TodoItem, targetBot: string, intent: DispatchIntent, s: Strings): string {
  if (intent === 'check') return s.presetCheckText
  if (intent === 'draft') return s.presetDraftText
  if (intent === 'delegate') {
    return item.suggestedBot && item.suggestedBot !== targetBot
      ? s.presetDelegateText(item.suggestedBot)
      : s.presetDirectFollowupText
  }
  return ''
}

export function createPanelActions(state: AppState, ui: RenderCallbacks) {
  let toastTimer: ReturnType<typeof setTimeout> | null = null
  let resyncingShrink = false
  let activeDispatchRequests = 0
  let deferredBoardRender = false
  let collapsedTouched = false

  function persistCollapsedSections(): void {
    const storage = orca.storage
    if (!storage || typeof storage.set !== 'function') return
    // 显式记录每个分组的布尔值，区分「用户主动全部展开」与「首次未配置（默认折叠进行中/普通）」
    const payload: Record<'urgent' | 'doing' | 'todo', boolean> = {
      urgent: Boolean(state.collapsedSections.urgent),
      doing: Boolean(state.collapsedSections.doing),
      todo: Boolean(state.collapsedSections.todo)
    }
    void storage.set(COLLAPSED_SECTIONS_KEY, payload).catch(() => undefined)
  }

  async function hydrateCollapsedSections(): Promise<void> {
    const storage = orca.storage
    if (!storage || typeof storage.get !== 'function') return
    try {
      const raw = await storage.get(COLLAPSED_SECTIONS_KEY)
      if (collapsedTouched || !raw || typeof raw !== 'object' || Array.isArray(raw)) return
      const rec = raw as Record<string, unknown>
      const defaults = createDefaultCollapsedSections()
      const next: Partial<Record<TodoSection, boolean>> = {}
      for (const key of COLLAPSIBLE_SECTIONS) {
        const val = typeof rec[key] === 'boolean' ? rec[key] : Boolean(defaults[key])
        if (val) next[key] = true
      }
      const changed = COLLAPSIBLE_SECTIONS.some((key) => Boolean(next[key]) !== Boolean(state.collapsedSections[key]))
      state.collapsedSections = next
      if (changed && !state.creating && !state.editingId && !state.dispatchId && !state.settingsOpen) {
        ui.renderBoard()
      }
    } catch {
      // UI 折叠偏好读取失败不影响主面板可用性
    }
  }

  function clearTransientStateInSection(section: TodoSection): void {
    const items = state.board?.items
    if (!items) return
    const inSec = (id: string | null | undefined): boolean => {
      if (!id) return false
      const found = items.find((i) => i.id === id)
      return Boolean(found && !found.checked && found.section === section)
    }
    if (inSec(state.menuOpenId)) state.menuOpenId = null
    if (inSec(state.confirmDelete?.id)) state.confirmDelete = null
    if (inSec(state.expandedId)) state.expandedId = null
    if (inSec(state.activeId)) state.activeId = null
    if (inSec(state.dispatchId)) {
      state.dispatchGen++
      state.dispatchId = null
      state.dispatchRev = ''
      state.dispatchFilePath = ''
      state.dispatchTargetChangedNotice = false
    }
  }

  function ensureSectionExpandedForCreate(section: TodoSection): void {
    if (!COLLAPSIBLE_SECTIONS.includes(section)) return
    if (state.collapsedSections[section]) {
      collapsedTouched = true
      const next = { ...state.collapsedSections }
      delete next[section]
      state.collapsedSections = next
      persistCollapsedSections()
    }
    if (state.searchCollapsedOverrides[section]) {
      const nextSearch = { ...state.searchCollapsedOverrides }
      delete nextSearch[section]
      state.searchCollapsedOverrides = nextSearch
    }
  }

  function defaultChatModeFor(itemId: string | null, bot: string): DispatchChatMode {
    if (!itemId || !bot) return 'new'
    return state.board?.itemChats?.[itemId]?.[bot] ? 'reuse' : 'new'
  }

  function finishBusy(): void {
    deferredBoardRender = false
    state.busy = false
    ui.syncQuickCapture()
    ui.renderBoard()
  }

  /** 切台账时同步切换按路径隔离的顶部速记草稿，防止把台账 A 的输入误写入台账 B */
  function syncQuickCaptureForPath(nextPath: string): void {
    if (!nextPath) return
    if (state.quickCaptureFilePath && state.quickCaptureFilePath !== nextPath) {
      state.quickCaptureByPath[state.quickCaptureFilePath] = state.quickCaptureText
      state.quickCaptureText = state.quickCaptureByPath[nextPath] ?? ''
    }
    state.quickCaptureFilePath = nextPath
  }

  function setQuickCaptureText(text: string): void {
    const activePath = state.board?.filePath || ''
    state.quickCaptureText = text
    state.quickCaptureFilePath = activePath
    if (activePath) {
      state.quickCaptureByPath[activePath] = text
    }
  }

  function t(): Strings {
    const mode: LanguageMode = state.board?.config.language ?? 'auto'
    return getStrings(getEffectiveLocale(mode, orca.locale))
  }

  function currentClientLocale() {
    const mode: LanguageMode = state.board?.config.language ?? 'auto'
    return getEffectiveLocale(mode, orca.locale)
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

  function draftCacheKey(filePath: string, itemId: string | null): string {
    return `${filePath || '__default__'}::${itemId || 'create'}`
  }

  /** 切到设置/委派/专注模式时保留未提交草稿及原 rev，返回编辑时严格校验版本防静默覆盖外部更新 */
  function stashCurrentDraft(): void {
    if (!state.creating && !state.editingId) return
    const key = draftCacheKey(state.draftFilePath || state.board?.filePath || '', state.editingId)
    const hasContent = Boolean(
      state.draft.title.trim() ||
        state.draft.detail.trim() ||
        state.draft.note.trim() ||
        state.draft.source.trim() ||
        state.draft.linkUrl.trim()
    )
    if (hasContent) {
      state.draftCache[key] = { draft: { ...state.draft }, rev: state.editingRev }
    }
  }

  function clearCachedDraft(filePath: string, itemId: string | null): void {
    delete state.draftCache[draftCacheKey(filePath, itemId)]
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

  /** 统一快照写入门禁：严格校验单调 snapshotVersion 与请求序号，彻底阻止旧文件迟到响应覆盖当前面板 */
  function acceptSnapshot(next: TodoBoard, reqSeq?: number): boolean {
    if (reqSeq !== undefined && reqSeq < state.loadReqSeq) return false
    const nextVer = next.snapshotVersion ?? 0
    if (nextVer > 0 && state.lastAppliedVersion > 0 && nextVer < state.lastAppliedVersion) {
      return false
    }
    if (nextVer > state.lastAppliedVersion) {
      state.lastAppliedVersion = nextVer
    }
    state.board = next
    syncQuickCaptureForPath(next.filePath)
    ui.updateTopbar()
    ui.syncQuickCapture()
    return true
  }

  function applyBoardResponse(next: TodoBoard): boolean {
    acceptSnapshot(next)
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
    const mySeq = ++state.loadReqSeq
    state.loading = !state.board
    ui.renderTopbar()
    ui.syncQuickCapture()
    ui.renderBoard()
    ui.renderToast()
    try {
      const next = await orca.plugin.request('todos.load', { force, clientLocale: currentClientLocale() })
      acceptSnapshot(next, mySeq)
    } catch (e) {
      if (mySeq === state.loadReqSeq) {
        showToast({ message: `Load failed: ${e instanceof Error ? e.message : String(e)}` })
      }
    } finally {
      if (mySeq === state.loadReqSeq) {
        state.loading = false
        ui.renderTopbar()
        ui.syncQuickCapture()
        ui.renderBoard()
        ui.renderToast()
      }
    }
  }

  function handleBoardBroadcast(nextBoard: TodoBoard): void {
    const nextVer = nextBoard.snapshotVersion ?? 0
    if (nextVer > 0 && state.lastAppliedVersion > 0 && nextVer < state.lastAppliedVersion) {
      return
    }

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
      if (nextVer > state.lastAppliedVersion) state.lastAppliedVersion = nextVer
      state.board = {
        ...nextBoard,
        items: prevBoard.items,
        truncated: prevBoard.items.length < nextBoard.totalItems
      }
      state.loading = false
      ui.renderTopbar()
      ui.syncQuickCapture()
      resyncingShrink = true
      const expectedPath = nextBoard.filePath
      const mySeq = ++state.loadReqSeq
      void orca.plugin
        .request('todos.load', { force: false, clientLocale: currentClientLocale() })
        .then((fullResp) => {
          if (fullResp.filePath === expectedPath && acceptSnapshot(fullResp, mySeq)) {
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

    if (nextVer > state.lastAppliedVersion) state.lastAppliedVersion = nextVer
    const prevBotsLen = prevBoard?.availableBots.length ?? 0
    state.board = nextBoard
    state.loading = false
    syncQuickCaptureForPath(nextBoard.filePath)
    ui.renderTopbar()
    ui.syncQuickCapture()

    // 跨台账切换时，立即使旧台账的删除确认、行内备注焦点与派发抽屉失效并强制重绘，杜绝旧列表残留误操作
    if (pathSwitched) {
      deferredBoardRender = false
      if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement && document.activeElement.closest('.inline-note-wrap')) {
        document.activeElement.blur()
      }
      state.confirmDelete = null
      state.menuOpenId = null
      state.expandedId = null
      state.activeId = null
      if (state.dispatchId && state.dispatchFilePath !== nextBoard.filePath) {
        state.dispatchGen++
        state.dispatchId = null
        state.dispatchRev = ''
        state.dispatchFilePath = ''
      }
      if (state.creating || state.editingId) {
        state.editConflict = t().crossLedgerConflictHint
        state.editConflictCrossFile = true
      }
      ui.renderBoard()
      return
    }

    // 异步 Bot 发现完成后，若派发抽屉正打开且尚未拿到默认收件人，补齐目标并刷新下拉选项（保留手写指令）
    if (state.dispatchId && !nextBoard.truncatedMeta) {
      const botsBecameAvailable = prevBotsLen === 0 && nextBoard.availableBots.length > 0
      const resolved = nextBoard.effectiveDefaultBot || nextBoard.availableBots[0] || ''
      if ((!state.dispatchTarget && resolved) || botsBecameAvailable) {
        if (!state.dispatchTarget && resolved) {
          state.dispatchTarget = resolved
          state.dispatchChatMode = defaultChatModeFor(state.dispatchId, resolved)
          const item = nextBoard.items.find((i) => i.id === state.dispatchId)
          if (item && !state.dispatchManualEdited) {
            const nextIntent: DispatchIntent = item.suggestedBot && item.suggestedBot !== resolved ? 'delegate' : state.dispatchIntent
            state.dispatchIntent = nextIntent
            state.dispatchMoveToDoing = nextIntent === 'delegate'
            state.dispatchText = computePresetText(item, resolved, nextIntent, t())
          }
        }
        ui.updateDispatchDrawer()
        return
      }
    }

    const typingInlineNote =
      typeof document !== 'undefined' && Boolean(document.activeElement?.closest('.inline-note-wrap'))
    if (typingInlineNote) {
      deferredBoardRender = true
      return
    }
    if (!state.creating && !state.editingId && !state.dispatchId && !state.settingsOpen) {
      deferredBoardRender = false
      ui.renderBoard()
    }
  }

  function flushDeferredBoardRender(): void {
    if (!deferredBoardRender) return
    // 移动缓存卡片时也会同步失焦，等当前 DOM 操作结束后再判断是否仍需刷新。
    queueMicrotask(() => {
      if (!deferredBoardRender || state.busy || document.activeElement?.closest('.inline-note-wrap')) return
      deferredBoardRender = false
      if (!state.creating && !state.editingId && !state.dispatchId && !state.settingsOpen) {
        ui.renderBoard()
      }
    })
  }

  function openCreateComposer(): void {
    if (state.creating) {
      stashCurrentDraft()
      state.creating = false
      ui.syncQuickCapture()
      ui.renderBoard()
      return
    }
    stashCurrentDraft()
    state.creating = true
    state.settingsOpen = false
    state.triageMode = false
    state.editingId = null
    state.editingRev = ''
    state.editingItemSnapshot = null
    state.editConflict = null
    state.editConflictCrossFile = false
    state.dispatchId = null
    state.menuOpenId = null
    state.draftFilePath = state.board?.filePath || ''
    state.draftNotifyBot = state.board?.truncatedMeta ? '' : state.board?.effectiveDefaultBot || ''

    // 选项 2A：新建默认「普通待办」，在「紧急/进行中」Tab 下新建自动沿用当前分区
    const defaultSection: TodoSection =
      state.tab === 'urgent' ? 'urgent' : state.tab === 'doing' ? 'doing' : 'todo'
    const cached = state.draftCache[draftCacheKey(state.draftFilePath, null)]
    if (cached) {
      state.draft = { ...cached.draft }
      state.createExpanded = Boolean(
        cached.draft.detail || cached.draft.source || cached.draft.note || cached.draft.linkUrl || cached.draft.suggestedBot
      )
    } else {
      state.draft = createEmptyDraft(defaultSection)
      state.createExpanded = false
    }
    ui.updateTopbar()
    ui.syncQuickCapture()
    ui.renderBoard()
    ui.focusDraftTitle()
  }

  function toggleCreateDetails(): void {
    state.createExpanded = !state.createExpanded
    ui.renderBoard()
  }

  function toggleSettings(): void {
    if (!state.settingsOpen) {
      stashCurrentDraft()
    }
    state.settingsOpen = !state.settingsOpen
    state.creating = false
    state.editingId = null
    state.editingItemSnapshot = null
    state.editConflict = null
    state.editConflictCrossFile = false
    state.dispatchId = null
    state.menuOpenId = null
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
    ui.syncQuickCapture()
    ui.renderBoard()
  }

  function prepareEdit(item: TodoItem, ignoreCache: boolean): void {
    if (state.editingId !== item.id) {
      stashCurrentDraft()
    }
    const filePath = state.board?.filePath || ''
    state.editingId = item.id
    state.editingRev = item.rev
    state.editingItemSnapshot = item
    state.editConflict = null
    state.editConflictCrossFile = false
    state.draftFilePath = filePath
    state.creating = false
    state.settingsOpen = false
    state.triageMode = false
    state.dispatchId = null
    state.menuOpenId = null
    state.confirmDelete = null
    state.activeId = item.id

    const cached = ignoreCache ? undefined : state.draftCache[draftCacheKey(filePath, item.id)]
    if (cached) {
      state.draft = { ...cached.draft }
      // 恢复草稿时沿用起草时的原 rev；若外部已修改该条目，立刻展示冲突确认栏绝不静默覆盖
      if (cached.rev) {
        state.editingRev = cached.rev
        if (cached.rev !== item.rev) {
          state.editConflict = t().conflictHint
        }
      }
    } else {
      // 仅编辑独立附件链接（attachmentLinks），绝不把正文内联链接塞进附件框
      const atts = item.attachmentLinks ?? item.links
      state.draft = {
        section: item.section,
        title: item.title,
        source: item.source,
        detail: item.detail,
        suggestedBot: item.suggestedBot,
        note: item.note,
        linkLabel: atts[0]?.label ?? '',
        linkUrl: atts[0]?.url ?? '',
        notifyDefaultBot: false
      }
    }
  }

  function startEdit(item: TodoItem, ignoreCache = false): void {
    prepareEdit(item, ignoreCache)
    ui.updateTopbar()
    ui.syncQuickCapture()
    ui.renderBoard()
    ui.focusDraftTitle()
  }

  function cancelEditor(): void {
    clearCachedDraft(state.draftFilePath || state.board?.filePath || '', state.editingId)
    state.creating = false
    state.createExpanded = false
    state.editingId = null
    state.editingRev = ''
    state.editingItemSnapshot = null
    state.editConflict = null
    state.editConflictCrossFile = false
    ui.syncQuickCapture()
    ui.renderBoard()
  }

  function startDispatch(item: TodoItem): void {
    if (state.dispatchId === item.id) {
      state.dispatchGen++
      state.dispatchId = null
      state.dispatchRev = ''
      state.dispatchFilePath = ''
      state.dispatchTargetChangedNotice = false
      ui.renderBoard()
      return
    }
    stashCurrentDraft()
    const s = t()
    const view = deriveBoardView(state.board)
    // 选项 3A：默认选中配置的默认 Bot（如 secretary），旁边提供 1-click「直发 <suggestedBot>」
    const defBot = state.board?.effectiveDefaultBot || view.verifiedBots[0] || ''
    const initialIntent: DispatchIntent = item.suggestedBot && item.suggestedBot !== defBot ? 'delegate' : 'check'

    state.dispatchGen++
    state.dispatchId = item.id
    state.dispatchRev = item.rev
    state.dispatchFilePath = state.board?.filePath || ''
    state.expandedId = item.id
    state.activeId = item.id
    state.editingId = null
    state.editingItemSnapshot = null
    state.editConflict = null
    state.editConflictCrossFile = false
    state.creating = false
    state.settingsOpen = false
    state.menuOpenId = null
    state.confirmDelete = null
    state.dispatchTarget = defBot
    state.dispatchIntent = initialIntent
    state.dispatchChatMode = defaultChatModeFor(item.id, defBot)
    state.dispatchMoveToDoing = initialIntent === 'delegate'
    state.dispatchText = computePresetText(item, defBot, initialIntent, s)
    state.dispatchManualEdited = false
    state.dispatchTargetChangedNotice = false
    ui.syncQuickCapture()
    ui.renderBoard()
  }

  function setDispatchTarget(bot: string): void {
    const s = t()
    const item = state.board?.items.find((i) => i.id === state.dispatchId)
    state.dispatchTarget = bot
    state.dispatchChatMode = defaultChatModeFor(state.dispatchId, bot)
    if (item && !state.dispatchManualEdited) {
      // 未手工修改指令时，切换接收人自动同步意图文案（杜绝“让 xiaoer 转交给 xiaoer”）
      state.dispatchText = computePresetText(item, bot, state.dispatchIntent, s)
      state.dispatchTargetChangedNotice = false
    } else if (state.dispatchManualEdited) {
      // 手工修改过则保留原文并显式提醒用户复核
      state.dispatchTargetChangedNotice = true
    }
    ui.updateDispatchDrawer()
  }

  function setDispatchIntent(intent: DispatchIntent): void {
    const s = t()
    const item = state.board?.items.find((i) => i.id === state.dispatchId)
    state.dispatchIntent = intent
    state.dispatchMoveToDoing = intent === 'delegate'
    state.dispatchManualEdited = false
    state.dispatchTargetChangedNotice = false
    if (item) {
      state.dispatchText = computePresetText(item, state.dispatchTarget, intent, s)
    }
    ui.updateDispatchDrawer()
  }

  function setDispatchChatMode(mode: DispatchChatMode): void {
    state.dispatchChatMode = mode
    ui.updateDispatchDrawer()
  }

  function setDispatchCustomInput(text: string): void {
    state.dispatchText = text
    state.dispatchManualEdited = true
    state.dispatchIntent = 'custom'
    state.dispatchTargetChangedNotice = false
  }

  function closeDispatch(): void {
    state.dispatchGen++
    state.dispatchId = null
    state.dispatchRev = ''
    state.dispatchFilePath = ''
    state.dispatchTargetChangedNotice = false
    ui.renderBoard()
  }

  async function quickCreate(): Promise<void> {
    if (state.busy) return
    const s = t()
    const expectedPath = state.quickCaptureFilePath || state.board?.filePath || ''
    if (state.board?.filePath && expectedPath && state.board.filePath !== expectedPath) {
      showToast({ message: s.crossLedgerConflictHint }, 4500)
      syncQuickCaptureForPath(state.board.filePath)
      ui.syncQuickCapture()
      return
    }
    const view = deriveBoardView(state.board)
    const parsed = parseQuickCapture(state.quickCaptureText, view.filterBots)
    if (!parsed.title) {
      showToast({ message: s.toastNeedTitle })
      return
    }
    const section: TodoSection =
      parsed.urgent || state.tab === 'urgent' ? 'urgent' : state.tab === 'doing' ? 'doing' : 'todo'

    state.busy = true
    ui.syncQuickCapture()
    try {
      const nextBoard = await orca.plugin.request('todos.upsert', {
        expectedFilePath: expectedPath,
        section,
        title: parsed.title,
        suggestedBot: parsed.suggestedBot
      })
      if (state.quickCaptureFilePath !== expectedPath) {
        // 旧台账的迟到回执只能清理该次提交的草稿。
        if (nextBoard.filePath === expectedPath && !nextBoard.conflict && !nextBoard.error) {
          state.quickCaptureByPath[expectedPath] = ''
        }
        return
      }
      if (applyBoardResponse(nextBoard)) {
        state.quickCaptureText = ''
        if (expectedPath) state.quickCaptureByPath[expectedPath] = ''
        ensureSectionExpandedForCreate(section)
        if (nextBoard.lastMutatedId) {
          state.activeId = nextBoard.lastMutatedId
        }
        if (state.tab === 'done') {
          state.tab = 'open'
          ui.updateTopbar()
        }
        showToast({ message: s.toastSaved })
      }
    } catch (e) {
      showToast({ message: `Save failed: ${e instanceof Error ? e.message : String(e)}` }, 5000)
    } finally {
      finishBusy()
    }
  }

  async function saveInlineNote(item: TodoItem, nextNote: string, boundFilePath: string): Promise<void> {
    if (state.busy) return
    const s = t()
    state.busy = true
    try {
      const nextBoard = await orca.plugin.request('todos.upsert', {
        id: item.id,
        expectedRev: item.rev,
        expectedFilePath: boundFilePath,
        section: item.section,
        title: item.title,
        timestamp: item.timestamp,
        source: item.source,
        detail: item.detail,
        suggestedBot: item.suggestedBot,
        attachmentLinks: item.attachmentLinks ?? item.links,
        note: nextNote
      })
      if (state.board?.filePath !== boundFilePath) return
      if (applyBoardResponse(nextBoard)) {
        if (nextBoard.lastMutatedId) {
          state.expandedId = nextBoard.lastMutatedId
          state.activeId = nextBoard.lastMutatedId
          if (state.dispatchId === item.id && state.dispatchFilePath === boundFilePath && nextBoard.lastMutatedRev) {
            state.dispatchId = nextBoard.lastMutatedId
            state.dispatchRev = nextBoard.lastMutatedRev
          }
        }
        showToast({ message: s.toastNoteSaved })
      } else if (nextBoard.conflict && nextBoard.filePath === boundFilePath) {
        // 用起草时的快照和版本进入冲突编辑，只有用户确认后才可覆盖。
        prepareEdit(item, true)
        state.draft.note = nextNote
        state.editConflict = nextBoard.conflict
        ui.updateTopbar()
      }
    } catch (e) {
      showToast({ message: `Note save failed: ${e instanceof Error ? e.message : String(e)}` }, 5000)
    } finally {
      finishBusy()
    }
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
    const rawUrl = state.draft.linkUrl.trim()
    if (rawUrl && !VALID_HTTP_URL_RE.test(rawUrl)) {
      showToast({ message: s.toastInvalidUrl }, 4200)
      return
    }
    const attachmentLinks: TodoLink[] = rawUrl ? [{ label: state.draft.linkLabel.trim() || 'Link', url: rawUrl }] : []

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
        attachmentLinks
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
      clearCachedDraft(expectedPath, null)
      state.creating = false
      state.createExpanded = false
      state.editConflict = null
      state.editConflictCrossFile = false
      ensureSectionExpandedForCreate(state.draft.section)
      if (nextBoard.lastMutatedId) state.activeId = nextBoard.lastMutatedId
      ui.syncQuickCapture()
      ui.renderBoard()

      if (
        shouldNotify &&
        targetBot &&
        !state.board?.truncatedMeta &&
        !nextBoard.truncatedMeta &&
        nextBoard.lastMutatedId &&
        nextBoard.lastMutatedRev
      ) {
        try {
          const res = await orca.plugin.request('todos.notifyAgent', {
            targetBot,
            itemId: nextBoard.lastMutatedId,
            expectedItemRev: nextBoard.lastMutatedRev,
            expectedFilePath: nextBoard.filePath,
            instruction: noteVal ? `${s.presetCheckText} (${noteVal})` : s.presetCheckText,
            intent: 'check',
            chatMode: 'new',
            // 仅销掉本次新建产生的单条变更 ID，保留其他未通知编辑
            ackChangeId: nextBoard.lastMutatedChangeId
          })
          if (res.board) acceptSnapshot(res.board)
          showToast({ message: res.ok ? s.toastSynced(targetBot) : s.toastSavedNotifyFailed(res.message) }, 4500)
        } catch (err) {
          showToast({ message: s.toastSavedNotifyFailed(err instanceof Error ? err.message : String(err)) }, 4500)
        }
      } else {
        showToast({ message: s.toastSaved })
      }
    } catch (e) {
      showToast({ message: `Save failed: ${e instanceof Error ? e.message : String(e)}` }, 5000)
    } finally {
      finishBusy()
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
    const rawUrl = state.draft.linkUrl.trim()
    if (rawUrl && !VALID_HTTP_URL_RE.test(rawUrl)) {
      showToast({ message: s.toastInvalidUrl }, 4200)
      return
    }

    const prevAttachments = item.attachmentLinks ?? item.links
    const nextAttachments: TodoLink[] = []
    if (rawUrl) {
      nextAttachments.push({ label: state.draft.linkLabel.trim() || 'Link', url: rawUrl })
    }
    for (const extra of prevAttachments.slice(1)) {
      if (!nextAttachments.some((l) => l.url === extra.url)) nextAttachments.push(extra)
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
        attachmentLinks: nextAttachments
      })
      const ok = applyBoardResponse(nextBoard)
      if (ok) {
        clearCachedDraft(expectedPath, item.id)
        state.editingId = null
        state.editingRev = ''
        state.editingItemSnapshot = null
        state.editConflict = null
        state.editConflictCrossFile = false
        if (nextBoard.lastMutatedId) {
          state.activeId = nextBoard.lastMutatedId
          if (state.expandedId === item.id) state.expandedId = nextBoard.lastMutatedId
        }
        showToast({ message: s.toastSaved })
      } else if (nextBoard.conflict) {
        state.editConflict = nextBoard.conflict
        state.editConflictCrossFile = Boolean(expectedPath && nextBoard.filePath !== expectedPath)
      }
    } catch (e) {
      showToast({ message: `Save failed: ${e instanceof Error ? e.message : String(e)}` }, 5000)
    } finally {
      finishBusy()
    }
  }

  function forceOverwriteLatest(latest: TodoItem): void {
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
    state.menuOpenId = null
    try {
      const next = await orca.plugin.request('todos.toggle', {
        id: item.id,
        expectedRev: item.rev,
        checked: !prevChecked,
        expectedFilePath: boundFilePath
      })
      if (applyBoardResponse(next)) {
        if (state.expandedId === item.id) state.expandedId = null
        if (state.dispatchId === item.id) {
          state.dispatchGen++
          state.dispatchId = null
        }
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
      finishBusy()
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
      finishBusy()
    }
  }

  async function moveItem(item: TodoItem, target: TodoSection, boundFilePath: string): Promise<void> {
    if (state.busy) return
    const s = t()
    state.busy = true
    state.menuOpenId = null
    try {
      const next = await orca.plugin.request('todos.move', {
        id: item.id,
        expectedRev: item.rev,
        section: target,
        expectedFilePath: boundFilePath
      })
      if (applyBoardResponse(next)) {
        if (next.lastMutatedId) state.activeId = next.lastMutatedId
        showToast({ message: target === 'urgent' ? s.toastUrgent : target === 'doing' ? s.toastDoing : s.toastTodo })
      }
    } catch (e) {
      showToast({ message: `Move failed: ${e instanceof Error ? e.message : String(e)}` }, 5000)
    } finally {
      finishBusy()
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
    state.menuOpenId = null
    state.busy = true
    try {
      const next = await orca.plugin.request('todos.delete', {
        id: target.id,
        expectedRev: target.rev,
        expectedFilePath: target.filePath
      })
      if (applyBoardResponse(next)) {
        if (state.expandedId === target.id) state.expandedId = null
        if (state.activeId === target.id) state.activeId = null
        showToast({ message: s.toastDeleted })
      }
    } catch (e) {
      showToast({ message: `Delete failed: ${e instanceof Error ? e.message : String(e)}` }, 5000)
    } finally {
      finishBusy()
    }
  }

  async function sendDispatch(itemId: string): Promise<void> {
    if (state.dispatching || !state.dispatchTarget) return
    if (state.board?.truncatedMeta) {
      showToast({ message: t().truncatedMetaHint }, 5000)
      return
    }
    const myGen = state.dispatchGen
    const targetBot = state.dispatchTarget
    const rev = state.dispatchRev
    const filePath = state.dispatchFilePath || state.board?.filePath
    const instruction = state.dispatchText.trim()
    const intent = state.dispatchIntent
    const savedChatId = state.board?.itemChats?.[itemId]?.[targetBot] || ''
    const chatMode: DispatchChatMode = state.dispatchChatMode === 'reuse' && savedChatId ? 'reuse' : 'new'
    const moveToDoing = state.dispatchMoveToDoing

    activeDispatchRequests++
    state.dispatching = true
    ui.updateDispatchDrawer()
    try {
      const res = await orca.plugin.request('todos.notifyAgent', {
        targetBot,
        itemId,
        expectedItemRev: rev,
        expectedFilePath: filePath,
        instruction,
        intent,
        chatMode,
        ...(chatMode === 'reuse' && savedChatId ? { chatId: savedChatId } : {}),
        moveToDoing,
        appendDelegationNote: moveToDoing
      })
      if (res.board) applyBoardResponse(res.board)
      if (res.ok) {
        // 仅当抽屉未切换至新条目/新会话代次时才关闭并更新焦点，防止异步竞态误关新抽屉或抢占新条目焦点
        if (state.dispatchGen === myGen && state.dispatchId === itemId) {
          state.dispatchId = null
          state.dispatchRev = ''
          state.dispatchFilePath = ''
          state.dispatchTargetChangedNotice = false
          if (moveToDoing && state.expandedId === itemId) {
            state.expandedId = null
          }
          if (moveToDoing && res.board?.lastMutatedId && res.board.filePath === state.board?.filePath) {
            state.activeId = res.board.lastMutatedId
          }
        }
        showToast({ message: `✓ ${res.message}` })
      } else {
        // 拒发后以面板实际展示的版本供下次人工确认，绝不自动重发。
        if (
          res.board && res.board.filePath === filePath && state.board?.filePath === filePath &&
          state.dispatchGen === myGen && state.dispatchId === itemId
        ) {
          const latest = state.board.items.find((item) => item.id === itemId)
          if (latest && latest.rev !== rev) state.dispatchRev = latest.rev
        }
        showToast({ message: res.message }, 5000)
      }
    } catch (e) {
      showToast({ message: `Dispatch failed: ${e instanceof Error ? e.message : String(e)}` }, 5000)
    } finally {
      // 发送锁按独立在途计数释放，避免中途切抽屉或切台账导致新抽屉永久卡死在发送中
      activeDispatchRequests = Math.max(0, activeDispatchRequests - 1)
      state.dispatching = activeDispatchRequests > 0
      ui.renderBoard()
    }
  }

  async function syncPending(boundFilePath: string, boundBot: string, expectedChangeIds: string[]): Promise<void> {
    if (state.syncingPending) return
    const s = t()
    if (state.board?.truncatedMeta) {
      showToast({ message: s.truncatedMetaHint }, 5000)
      return
    }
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
        clearPendingChanges: true,
        expectedChangeIds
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
      acceptSnapshot(next)
      state.settingsOpen = false
      ui.invalidateTopbarLocale()
      ui.renderTopbar()
      ui.syncQuickCapture()
      ui.renderBoard()
      ui.renderToast()
      showToast({ message: t().toastSettingsSaved })
    } catch (e) {
      showToast({ message: `Settings save failed: ${e instanceof Error ? e.message : String(e)}` }, 5000)
    } finally {
      finishBusy()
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

  async function openItemChat(
    item: TodoItem,
    boundFilePath: string,
    override?: { bot?: string; chatId?: string }
  ): Promise<void> {
    if (state.openingChatItemId) return
    const resolved = resolveItemChatTarget(item, state.board)
    const targetBot = override?.bot?.trim() || resolved?.bot || undefined
    const targetChatId = override?.chatId?.trim() || (override?.bot ? undefined : resolved?.chatId) || undefined

    state.openingChatItemId = item.id
    if (state.dispatchId === item.id) {
      ui.updateDispatchDrawer()
    } else {
      ui.renderBoard()
    }
    try {
      const res = await orca.plugin.request('todos.openChat', {
        itemId: item.id,
        ...(targetBot ? { bot: targetBot } : {}),
        ...(targetChatId ? { chatId: targetChatId } : {}),
        expectedFilePath: boundFilePath
      })
      if (res.board) acceptSnapshot(res.board)
      showToast({ message: res.ok ? `✓ ${res.message}` : res.message }, res.ok ? 2600 : 4500)
    } catch (e) {
      showToast({ message: `Open chat failed: ${e instanceof Error ? e.message : String(e)}` }, 4500)
    } finally {
      state.openingChatItemId = null
      if (state.dispatchId === item.id) {
        ui.updateDispatchDrawer()
      } else {
        ui.renderBoard()
      }
    }
  }

  function setTab(tab: FilterTab): void {
    state.tab = tab
    state.visibleLimit = PAGE_LIMIT
    state.menuOpenId = null
    if (tab === 'done') state.semanticChip = 'all'
    ui.updateTopbar()
    ui.renderBoard()
  }

  function setSemanticChip(chip: SemanticChip): void {
    state.semanticChip = chip
    state.visibleLimit = PAGE_LIMIT
    state.menuOpenId = null
    ui.updateTopbar()
    ui.renderBoard()
  }

  function setSearch(q: string): void {
    const prevActive = Boolean(state.search.trim())
    const nextActive = Boolean(q.trim())
    state.search = q
    state.visibleLimit = PAGE_LIMIT
    state.menuOpenId = null
    // 进入或退出关键词搜索时重置本次搜索的临时折叠覆盖，保留常态持久化折叠偏好
    if (!prevActive || !nextActive) {
      state.searchCollapsedOverrides = {}
    }
    // 搜索联动顶栏 5 个 Tab 实时计数
    ui.updateTopbar()
    ui.renderBoard()
  }

  function toggleSectionCollapse(section: TodoSection): void {
    if (state.tab !== 'open' || !COLLAPSIBLE_SECTIONS.includes(section)) return
    if (state.search.trim()) {
      const nextCollapsed = !Boolean(state.searchCollapsedOverrides[section])
      const next = { ...state.searchCollapsedOverrides }
      if (nextCollapsed) {
        next[section] = true
        clearTransientStateInSection(section)
      } else {
        delete next[section]
      }
      state.searchCollapsedOverrides = next
    } else {
      collapsedTouched = true
      const nextCollapsed = !Boolean(state.collapsedSections[section])
      const next = { ...state.collapsedSections }
      if (nextCollapsed) {
        next[section] = true
        clearTransientStateInSection(section)
      } else {
        delete next[section]
      }
      state.collapsedSections = next
      persistCollapsedSections()
    }
    ui.renderBoard()
  }

  function setBotFilter(bot: string): void {
    state.botFilter = bot
    state.visibleLimit = PAGE_LIMIT
    state.menuOpenId = null
    ui.updateTopbar()
    ui.renderBoard()
  }

  function toggleExpand(itemId: string): void {
    state.menuOpenId = null
    state.confirmDelete = null
    state.activeId = itemId
    if (state.expandedId === itemId) {
      state.expandedId = null
      if (state.dispatchId === itemId) {
        state.dispatchGen++
        state.dispatchId = null
      }
    } else {
      state.expandedId = itemId
    }
    ui.renderBoard()
  }

  function toggleMenu(itemId: string): void {
    state.activeId = itemId
    state.confirmDelete = null
    state.menuOpenId = state.menuOpenId === itemId ? null : itemId
    ui.renderBoard()
  }

  function closeMenu(): void {
    if (!state.menuOpenId) return
    state.menuOpenId = null
    state.confirmDelete = null
    ui.renderBoard()
  }

  function selectActive(itemId: string): void {
    if (state.activeId === itemId) return
    state.activeId = itemId
    ui.updateActiveAndDock(false)
  }

  function moveCursor(delta: 1 | -1): void {
    if (state.triageMode) {
      const items = ui.getTriageItems()
      if (items.length <= 1) return
      state.triageIndex = (state.triageIndex + delta + items.length) % items.length
      state.dispatchId = null
      ui.renderBoard()
      return
    }
    let items = ui.getVisibleItems()
    if (items.length === 0) return
    const idx = state.activeId ? items.findIndex((i) => i.id === state.activeId) : -1
    if (delta > 0 && idx === items.length - 1 && ui.hasMoreVisibleItems()) {
      // 游标触达分页末尾时自动加载下一页，绝不指向未挂载的条目
      state.visibleLimit += PAGE_LIMIT
      ui.renderBoard()
      items = ui.getVisibleItems()
    }
    const nextIdx = idx < 0 ? (delta > 0 ? 0 : items.length - 1) : Math.max(0, Math.min(items.length - 1, idx + delta))
    state.activeId = items[nextIdx].id
    ui.updateActiveAndDock(true)
  }

  function getFocusedItem(): TodoItem | undefined {
    if (state.triageMode) {
      const items = ui.getTriageItems()
      if (items.length === 0) return undefined
      const idx = ((state.triageIndex % items.length) + items.length) % items.length
      return items[idx]
    }
    const items = ui.getVisibleItems()
    if (!state.activeId) return items[0]
    return items.find((i) => i.id === state.activeId) ?? items[0]
  }

  function toggleTriage(): void {
    if (!state.triageMode) {
      stashCurrentDraft()
      state.creating = false
      state.editingId = null
      state.settingsOpen = false
      state.menuOpenId = null
      state.dispatchId = null
      state.triageIndex = 0
    } else {
      state.dispatchId = null
    }
    state.triageMode = !state.triageMode
    ui.updateTopbar()
    ui.syncQuickCapture()
    ui.renderBoard()
  }

  function exitTriage(): void {
    if (!state.triageMode) return
    state.triageMode = false
    state.dispatchId = null
    ui.updateTopbar()
    ui.syncQuickCapture()
    ui.renderBoard()
  }

  function skipTriage(): void {
    const items = ui.getTriageItems()
    if (items.length <= 1) return
    state.triageIndex = (state.triageIndex + 1) % items.length
    state.dispatchId = null
    ui.renderBoard()
  }

  return {
    t,
    openExternalSafe,
    loadBoard,
    hydrateCollapsedSections,
    handleBoardBroadcast,
    openCreateComposer,
    toggleCreateDetails,
    toggleSettings,
    startEdit,
    cancelEditor,
    startDispatch,
    setDispatchTarget,
    setDispatchIntent,
    setDispatchChatMode,
    setDispatchCustomInput,
    closeDispatch,
    sendDispatch,
    setQuickCaptureText,
    flushDeferredBoardRender,
    quickCreate,
    saveInlineNote,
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
    syncPending,
    clearPending,
    saveSettings,
    openRawFile,
    openItemChat,
    setTab,
    setSemanticChip,
    setSearch,
    setBotFilter,
    toggleSectionCollapse,
    toggleExpand,
    toggleMenu,
    closeMenu,
    selectActive,
    moveCursor,
    getFocusedItem,
    toggleTriage,
    exitTriage,
    skipTriage
  }
}
