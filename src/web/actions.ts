import { applyBoardPatch, type BoardPatch } from '../board-patch'
import { getEffectiveLocale, getStrings, type Strings } from '../i18n'
import { canContinueItem, isOpenItem, type DispatchChatMode, type DispatchIntent, type LanguageMode, type PendingSnapshot, type SaveSettingsInput, type TodoBoard, type TodoItem, type TodoLink, type TodoSection } from '../protocol'
import { deriveBoardView, initialDispatchTarget, parseQuickCapture, resolveItemChatTarget } from './selectors'
import {
  createDefaultCollapsedSections,
  createEmptyDraft,
  draftCacheKey,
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

function computePresetText(intent: DispatchIntent, s: Strings): string {
  if (intent === 'check') return s.presetCheckText
  if (intent === 'draft') return s.presetDraftText
  if (intent === 'delegate') return s.presetDirectFollowupText
  return ''
}

export function createPanelActions(state: AppState, ui: RenderCallbacks) {
  let toastTimer: ReturnType<typeof setTimeout> | null = null
  let resyncVersion = 0
  let resyncing = false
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

  let relatedRequest = 0

  const defaultMoveToDoing = (item: TodoItem | undefined): boolean =>
    Boolean(item && !item.checked && item.section !== 'doing')

  function applyDispatchDefaults(item: TodoItem): void {
    const { items, savedChatActive, error, partial } = state.relatedItems
    const canReuse = !!state.dispatchSavedChatId && savedChatActive !== false
    if (!state.dispatchModeTouched) {
      const linked = items.find(canContinueItem)
      state.dispatchItemNumber = linked?.number
      state.dispatchChatMode = linked ? 'item' : canReuse ? 'reuse' : 'new'
    }
    if (!state.dispatchMoveToDoingTouched) {
      state.dispatchMoveToDoing = defaultMoveToDoing(item)
    }
    if (state.dispatchIntentTouched) return
    const suggested = item.suggestedBot && item.suggestedBot === state.dispatchTarget &&
      state.board?.availableBots.includes(item.suggestedBot)
    const fresh = !item.checked && !canReuse && !items.some(isOpenItem) && !error && !partial
    state.dispatchIntent = suggested && fresh ? 'delegate' : 'check'
    state.dispatchText = computePresetText(state.dispatchIntent, t())
  }

  async function refreshRelatedItems(): Promise<void> {
    const request = ++relatedRequest
    const { dispatchId: itemId, dispatchTarget: targetBot, dispatchFilePath: expectedFilePath, dispatchGen } = state
    const item = state.board?.items.find((i) => i.id === itemId)
    if (!itemId || !item || !targetBot || !state.board?.availableBots.includes(targetBot) || state.board.truncatedMeta) {
      state.relatedLoading = false
      return
    }
    state.relatedLoading = true
    state.dispatchSavedChatId = state.board.itemChats?.[item.id]?.[targetBot] || ''
    let result
    try {
      result = await orca.plugin.request('todos.listRelatedItems', { itemId, targetBot, expectedFilePath })
    } catch {
      result = { items: [], partial: false, error: true }
    }
    if (request !== relatedRequest || state.dispatchGen !== dispatchGen || state.dispatchId !== itemId) return
    state.relatedLoading = false
    state.relatedItems = result
    applyDispatchDefaults(item)
    ui.updateDispatchDrawer()
  }

  function initDispatchTarget(item: TodoItem, bot: string): void {
    state.dispatchTarget = bot
    state.dispatchSavedChatId = state.board?.itemChats?.[item.id]?.[bot] || ''
    state.relatedItems = { items: [], partial: false, error: false }
    applyDispatchDefaults(item)
    void refreshRelatedItems()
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

  function initSettingsDraft(board: TodoBoard): void {
    const { todoFilePath, defaultBot, language, agentAccess, notifyOnUrgent, pollIntervalSec } = board.config
    state.settingsDraft = {
      todoFilePath,
      defaultBot,
      language,
      agentAccess,
      notifyOnUrgent,
      inboxAutoComplete: Boolean(board.config.inboxAutoComplete),
      pollIntervalSec
    }
    state.settingsTouched = new Set()
    if (board.accessBlocked) state.settingsTouched.add('agentAccess')
    state.settingsBaseline = { ...state.settingsDraft }
    state.settingsBaselineFilePath = board.filePath
  }

  const seenAutoCompleteTokens = new Set<string>()
  function surfaceAutoCompletedToast(board: Pick<TodoBoard, 'autoCompleted' | 'filePath'>): void {
    const list = board.autoCompleted
    if (!list || list.length === 0) return
    const fresh = list.filter((n) => !seenAutoCompleteTokens.has(n.token))
    if (fresh.length === 0) return
    for (const n of fresh) {
      seenAutoCompleteTokens.add(n.token)
      if (seenAutoCompleteTokens.size > 100) {
        const first = seenAutoCompleteTokens.values().next().value
        if (first !== undefined) seenAutoCompleteTokens.delete(first)
      }
    }
    if (fresh.length === 1) {
      const only = fresh[0]
      showToast(
        {
          message: t().toastInboxAutoCompleted(only.bot, only.itemNumber),
          ...(only.itemId && only.rev
            ? {
                undoItemId: only.itemId,
                undoRev: only.rev,
                undoFilePath: board.filePath,
                undoChecked: false,
                undoSection: only.previousSection
              }
            : {})
        },
        4500
      )
      return
    }
    const undoBatch = fresh
      .filter((n) => n.itemId && n.rev)
      .map((n) => ({
        id: n.itemId,
        rev: n.rev,
        filePath: board.filePath,
        checked: false,
        restoreSection: n.previousSection
      }))
    showToast(
      {
        message: t().toastInboxAutoCompletedBatch(fresh.length),
        ...(undoBatch.length > 0 ? { undoBatch } : {})
      },
      5000
    )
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
    if (state.board?.filePath !== next.filePath) state.inlineNotes = {}
    state.board = next
    if (state.settingsOpen && !state.settingsBaseline) initSettingsDraft(next)
    surfaceAutoCompletedToast(next)
    syncQuickCaptureForPath(next.filePath)
    ui.updateTopbar()
    ui.syncQuickCapture()
    return true
  }

  // 同名项换位时先在空表中重排，避免写入新 ID 时覆盖尚未迁移的兄弟草稿。
  function remapInlineNotes(next: TodoBoard, prevBoard: TodoBoard | null, previous?: Pick<TodoItem, 'id' | 'rev'>): void {
    const entries = Object.entries(state.inlineNotes)
    if (!entries.length || next.filePath !== state.board?.filePath) return
    const saved = next.items.find((item) => item.id === next.lastMutatedId && item.rev === next.lastMutatedRev)
    const byRev = new Map<string, TodoItem | null>()
    for (const item of next.items) {
      if (item !== saved) byRev.set(item.rev, byRev.has(item.rev) ? null : item)
    }
    const remapped: AppState['inlineNotes'] = {}
    const unresolved: typeof entries = []
    for (const [key, draft] of entries) {
      const original = draft.item
      if (key !== draftCacheKey(next.filePath, original.id)) {
        // 已隔离的冲突草稿不能在后续无关写入时重新认领一个被复用的 ID。
        unresolved.push([key, draft])
        continue
      }
      // 兄弟项只有在写入前仍持有起草版本时才能迁移，避免过期草稿追随被复用的版本。
      const isTarget = previous?.id === original.id && previous.rev === original.rev
      const match = isTarget ? saved : prevBoard?.filePath === next.filePath &&
        prevBoard.items.some((item) => item.id === original.id && item.rev === original.rev) && byRev.get(original.rev)
      const target = match && draftCacheKey(next.filePath, match.id)
      if (match && target && !remapped[target]) {
        if (draft.value.trim() !== match.note.trim()) remapped[target] = { item: match, value: draft.value }
      } else {
        unresolved.push([key, draft])
      }
    }
    for (const [key, draft] of unresolved) {
      // 无法确认归属时保留原版本；原键已由确认过的任务占用则隔离，避免串卡。
      let slot = key
      while (remapped[slot] || (saved && slot === draftCacheKey(next.filePath, saved.id))) slot += '::conflict'
      remapped[slot] = draft
    }
    state.inlineNotes = remapped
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
      const prevBoard = state.board
      if (acceptSnapshot(next, mySeq)) syncDispatchAfterDiscovery(prevBoard, next)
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

  // 手动刷新、普通广播与裁剪后的回拉共用发现逻辑，避免在后续台账刷新时重复查询。
  function syncDispatchAfterDiscovery(prev: TodoBoard | null, next: TodoBoard): void {
    if (!state.dispatchId || state.dispatchFilePath !== next.filePath || next.truncatedMeta || !next.availableBots.length) return
    if (state.dispatchTarget && prev?.availableBots.length) return
    const item = next.items.find((i) => i.id === state.dispatchId)
    if (!item) return
    const target = initialDispatchTarget(item, next, deriveBoardView(next).verifiedBots)
    if (target !== state.dispatchTarget) {
      state.dispatchTargetChangedNotice = state.dispatchIntent === 'custom'
      // 新子项不绑定具体 Bot，发现完成后仍尊重用户的显式选择。
      if (state.dispatchChatMode !== 'new') state.dispatchModeTouched = false
    }
    initDispatchTarget(item, target)
    ui.updateDispatchDrawer()
  }

  function handleBoardBroadcast(event: TodoBoard | BoardPatch): void {
    const patch = 'version' in event
    const version = patch ? event.version : event.snapshotVersion ?? 0
    if (version && version < state.lastAppliedVersion) return
    if (patch && version === state.lastAppliedVersion) return
    const next = patch ? applyBoardPatch(state.board, event) : event
    if (next && (patch || !next.truncated)) {
      applyBroadcast(next)
      return
    }

    // 首屏、断档或超预算广播只回拉一次；旧前缀不能冒充新版本参与下一次合并。
    if (next && state.board?.filePath !== next.filePath) applyBroadcast(next)
    else if (event.autoCompleted && event.filePath === state.board?.filePath) surfaceAutoCompletedToast(event)
    resyncVersion = Math.max(resyncVersion, version)
    if (!resyncing) void resyncBoard()
  }

  async function resyncBoard(): Promise<void> {
    resyncing = true
    const target = resyncVersion
    // 回拉由 resyncVersion 排序，只观察前台加载序号，不能作废在途首屏请求。
    const loadSeq = state.loadReqSeq
    try {
      const full = await orca.plugin.request('todos.load', { force: false, clientLocale: currentClientLocale() })
      if (loadSeq === state.loadReqSeq && (full.snapshotVersion ?? 0) >= resyncVersion) applyBroadcast(full)
    } catch {
      // 保留原版本，后续广播仍可重新触发回拉。
    } finally {
      if (resyncVersion > target && resyncVersion > state.lastAppliedVersion) void resyncBoard()
      else {
        resyncVersion = 0
        resyncing = false
      }
    }
  }

  function applyBroadcast(nextBoard: TodoBoard): void {
    const nextVer = nextBoard.snapshotVersion ?? 0
    if (nextVer > 0 && nextVer < state.lastAppliedVersion) return
    const prevBoard = state.board
    const pathSwitched = Boolean(prevBoard?.filePath && nextBoard.filePath !== prevBoard.filePath)

    if (nextVer > state.lastAppliedVersion) state.lastAppliedVersion = nextVer
    state.board = nextBoard
    state.loading = false
    surfaceAutoCompletedToast(nextBoard)
    syncQuickCaptureForPath(nextBoard.filePath)
    ui.renderTopbar()
    ui.syncQuickCapture()

    // 跨台账切换时，立即使旧台账的删除确认、行内备注焦点与派发抽屉失效并强制重绘，杜绝旧列表残留误操作
    if (pathSwitched) {
      state.inlineNotes = {}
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

    if (state.settingsOpen && !state.settingsBaseline) {
      initSettingsDraft(nextBoard)
      ui.renderBoard()
      return
    }
    syncDispatchAfterDiscovery(prevBoard, nextBoard)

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
    // 移动缓存卡片也会同步触发失焦，等 DOM 更新完成再检查焦点和刷新标志。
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
    closeSettings()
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

  function closeSettings(): void {
    state.settingsOpen = false
    state.settingsTouched = undefined
    state.settingsBaseline = undefined
    state.settingsBaselineFilePath = undefined
  }

  function toggleSettings(): void {
    if (state.settingsOpen) closeSettings()
    else {
      stashCurrentDraft()
      state.settingsOpen = true
      if (state.board) initSettingsDraft(state.board)
    }
    state.creating = false
    state.editingId = null
    state.editingItemSnapshot = null
    state.editConflict = null
    state.editConflictCrossFile = false
    state.dispatchId = null
    state.menuOpenId = null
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
    closeSettings()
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
      const inline = ignoreCache ? undefined : state.inlineNotes[draftCacheKey(filePath, item.id)]
      if (inline) {
        state.editingRev = inline.item.rev
        if (inline.item.rev !== item.rev) state.editConflict = t().conflictHint
      }
      // 仅编辑独立附件链接（attachmentLinks），绝不把正文内联链接塞进附件框
      const atts = item.attachmentLinks ?? item.links
      state.draft = {
        section: item.section,
        title: item.title,
        source: item.source,
        detail: item.detail,
        suggestedBot: item.suggestedBot,
        note: inline?.value ?? item.note,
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
      if (state.dispatchFromTriage !== state.triageMode) {
        state.dispatchFromTriage = state.triageMode
        state.expandedId = item.id
        state.activeId = item.id
        ui.renderBoard()
        return
      }
      state.dispatchGen++
      state.dispatchId = null
      state.dispatchRev = ''
      state.dispatchFilePath = ''
      state.dispatchTargetChangedNotice = false
      ui.renderBoard()
      return
    }
    stashCurrentDraft()
    const target = initialDispatchTarget(item, state.board, deriveBoardView(state.board).verifiedBots)

    state.dispatchGen++
    state.dispatchFromTriage = state.triageMode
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
    closeSettings()
    state.menuOpenId = null
    state.confirmDelete = null
    state.dispatchIntentTouched = false
    state.dispatchModeTouched = false
    state.dispatchMoveToDoingTouched = false
    state.dispatchTargetChangedNotice = false
    initDispatchTarget(item, target)
    ui.syncQuickCapture()
    ui.renderBoard()
  }

  function setDispatchTarget(bot: string): void {
    const item = state.board?.items.find((i) => i.id === state.dispatchId)
    if (!item || state.dispatchTarget === bot) return
    state.dispatchTargetChangedNotice = state.dispatchIntent === 'custom'
    state.dispatchModeTouched = false
    initDispatchTarget(item, bot)
    ui.updateDispatchDrawer()
  }

  function setDispatchIntent(intent: DispatchIntent): void {
    state.dispatchIntentTouched = true
    state.dispatchIntent = intent
    if (!state.dispatchMoveToDoingTouched) {
      const item = state.board?.items.find((i) => i.id === state.dispatchId)
      state.dispatchMoveToDoing = defaultMoveToDoing(item)
    }
    state.dispatchTargetChangedNotice = false
    state.dispatchText = computePresetText(intent, t())
    ui.updateDispatchDrawer()
  }

  function setDispatchChatMode(mode: DispatchChatMode, number?: number): void {
    state.dispatchModeTouched = true
    state.dispatchChatMode = mode
    state.dispatchItemNumber = number
    ui.updateDispatchDrawer()
  }

  function setDispatchCustomInput(text: string): void {
    state.dispatchText = text
    state.dispatchIntentTouched = true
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
      const prevBoard = state.board
      const nextBoard = await orca.plugin.request('todos.upsert', {
        expectedFilePath: expectedPath,
        section,
        title: parsed.title,
        suggestedBot: parsed.suggestedBot
      })
      if (state.board?.filePath !== expectedPath) {
        if (nextBoard.filePath === expectedPath && !nextBoard.conflict && !nextBoard.error) {
          state.quickCaptureByPath[expectedPath] = ''
        }
        return
      }
      if (applyBoardResponse(nextBoard)) {
        remapInlineNotes(nextBoard, prevBoard)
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
      if (state.board?.filePath === expectedPath) {
        showToast({ message: `Save failed: ${e instanceof Error ? e.message : String(e)}` }, 5000)
      }
    } finally {
      finishBusy()
    }
  }

  async function saveInlineNote(item: TodoItem, nextNote: string, boundFilePath: string): Promise<void> {
    if (state.busy) return
    const s = t()
    const dispatchGen = state.dispatchGen
    const key = draftCacheKey(boundFilePath, item.id)
    const submitted = state.inlineNotes[key]
    state.busy = true
    try {
      const prevBoard = state.board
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
        const { lastMutatedId, lastMutatedRev } = nextBoard
        if (state.inlineNotes[key] === submitted) delete state.inlineNotes[key]
        remapInlineNotes(nextBoard, prevBoard, item)
        if (lastMutatedId && state.dispatchGen === dispatchGen && nextBoard.filePath === boundFilePath) {
          state.expandedId = lastMutatedId
          state.activeId = lastMutatedId
          // 只认本次写回且仍在展示的版本，不能替用户确认更晚的外部更新。
          if (state.dispatchId === item.id && state.dispatchFilePath === boundFilePath &&
              lastMutatedId === item.id && lastMutatedRev &&
              state.board.items.some((i) => i.id === item.id && i.rev === lastMutatedRev)) {
            state.dispatchRev = lastMutatedRev
          }
        }
        showToast({ message: s.toastNoteSaved })
      } else if (nextBoard.conflict && nextBoard.filePath === boundFilePath) {
        // 保留起草时的快照和版本，覆盖最新内容仍需人工确认。
        prepareEdit(item, true)
        state.draft.note = state.inlineNotes[key]?.value ?? nextNote
        state.editConflict = nextBoard.conflict
        ui.updateTopbar()
      }
    } catch (e) {
      if (state.inlineNotes[key]?.value.trim() === item.note.trim()) delete state.inlineNotes[key]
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
      const prevBoard = state.board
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
      remapInlineNotes(nextBoard, prevBoard)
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
            ackChangeId: nextBoard.lastMutatedChangeId,
            ...(nextBoard.truncated ? { boardTruncated: true } : {})
          })
          if (res.board) acceptSnapshot(res.board)
          showToast({ message: res.warning ? res.message : res.ok ? s.toastSynced(targetBot) : s.toastSavedNotifyFailed(res.message) }, 4500)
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
      const prevBoard = state.board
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
        delete state.inlineNotes[draftCacheKey(expectedPath, item.id)]
        remapInlineNotes(nextBoard, prevBoard)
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

  async function toggleItem(item: TodoItem, boundFilePath: string, fromInboxSync?: { bot: string; num: number }): Promise<void> {
    if (state.busy) return
    const s = t()
    const prevChecked = item.checked
    const prevSection = item.section
    state.busy = true
    state.menuOpenId = null
    try {
      const prevBoard = state.board
      const next = await orca.plugin.request('todos.toggle', {
        id: item.id,
        expectedRev: item.rev,
        checked: !prevChecked,
        expectedFilePath: boundFilePath,
        ...(fromInboxSync ? { fromInboxSync: true } : {})
      })
      if (applyBoardResponse(next)) {
        remapInlineNotes(next, prevBoard, item)
        if (state.expandedId === item.id) state.expandedId = null
        if (state.dispatchId === item.id) {
          state.dispatchGen++
          state.dispatchId = null
        }
        const shortTitle = item.title.slice(0, 22)
        showToast(
          {
            message: !prevChecked
              ? fromInboxSync
                ? s.toastInboxCompleted(fromInboxSync.bot, fromInboxSync.num)
                : s.toastCompleted(shortTitle)
              : s.toastReopened(shortTitle),
            ...(next.lastMutatedId && next.lastMutatedRev
              ? {
                  undoItemId: next.lastMutatedId,
                  undoRev: next.lastMutatedRev,
                  undoFilePath: next.filePath,
                  undoChecked: prevChecked,
                  undoSection: prevSection
                }
              : {})
          },
          4200
        )
      }
    } catch (e) {
      showToast({ message: `Toggle failed: ${e instanceof Error ? e.message : String(e)}` }, 5000)
    } finally {
      finishBusy()
    }
  }

  async function undoToggle(
    undo:
      | { id: string; rev: string; filePath?: string; checked: boolean; restoreSection?: TodoSection }
      | { id: string; rev: string; filePath?: string; checked: boolean; restoreSection?: TodoSection }[]
  ): Promise<void> {
    if (state.busy) return
    const items = Array.isArray(undo) ? undo : [undo]
    if (items.length === 0) return
    state.toast = null
    ui.renderToast()
    state.busy = true
    try {
      const isBatch = items.length > 1
      for (const entry of items) {
        const prevBoard = state.board
        const exactMatch = prevBoard?.items.find((i) => i.id === entry.id && i.rev === entry.rev)
        const liveId = exactMatch
          ? entry.id
          : isBatch
            ? (prevBoard?.items.find((i) => i.rev === entry.rev && i.checked !== entry.checked)?.id ?? entry.id)
            : entry.id
        const next = await orca.plugin.request('todos.toggle', {
          id: liveId,
          expectedRev: entry.rev,
          checked: entry.checked,
          restoreSection: entry.restoreSection,
          expectedFilePath: entry.filePath
        })
        if (applyBoardResponse(next)) remapInlineNotes(next, prevBoard, { id: liveId, rev: entry.rev })
      }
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
      const prevBoard = state.board
      const next = await orca.plugin.request('todos.move', {
        id: item.id,
        expectedRev: item.rev,
        section: target,
        expectedFilePath: boundFilePath
      })
      if (applyBoardResponse(next)) {
        if (next.lastMutatedId) state.activeId = next.lastMutatedId
        remapInlineNotes(next, prevBoard, item)
        if (state.expandedId === item.id && next.lastMutatedId) state.expandedId = next.lastMutatedId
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
      const prevBoard = state.board
      const next = await orca.plugin.request('todos.delete', {
        id: target.id,
        expectedRev: target.rev,
        expectedFilePath: target.filePath
      })
      if (applyBoardResponse(next)) {
        if (state.expandedId === target.id) state.expandedId = null
        delete state.inlineNotes[draftCacheKey(target.filePath, target.id)]
        remapInlineNotes(next, prevBoard)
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
    if (state.dispatching || state.relatedLoading || state.dispatchId !== itemId || !state.dispatchTarget) return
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
    const chatMode = state.dispatchChatMode
    const linked = state.relatedItems.items.find((i) => i.number === state.dispatchItemNumber && canContinueItem(i))
    if ((chatMode === 'item' && !linked) || (chatMode === 'reuse' &&
        (!state.dispatchSavedChatId || state.relatedItems.savedChatActive === false))) {
      showToast({ message: t().routeUnavailable })
      return
    }
    const moveToDoing = state.dispatchMoveToDoing

    activeDispatchRequests++
    state.dispatching = true
    ui.updateDispatchDrawer()
    try {
      const prevBoard = state.board
      const res = await orca.plugin.request('todos.notifyAgent', {
        targetBot,
        itemId,
        expectedItemRev: rev,
        expectedFilePath: filePath,
        instruction,
        intent,
        chatMode,
        ...(chatMode === 'reuse' ? { chatId: state.dispatchSavedChatId } : {}),
        ...(chatMode === 'item' && linked ? { itemNumber: linked.number, chatId: linked.chatId } : {}),
        ...(state.board?.truncated ? { boardTruncated: true } : {}),
        moveToDoing
      })
      if (res.board && state.board?.filePath === filePath && applyBoardResponse(res.board) &&
          res.ok && moveToDoing && res.board.lastMutatedId) {
        remapInlineNotes(res.board, prevBoard, { id: itemId, rev })
      }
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
        showToast({ message: res.warning ? res.message : `✓ ${res.message}` }, res.warning ? 6500 : undefined)
      } else {
        // 首次拒发后展示已通过快照门禁的当前版本，等待用户再次确认发送。
        if (res.board && res.board.filePath === filePath && state.board?.filePath === filePath &&
            state.dispatchGen === myGen && state.dispatchId === itemId) {
          const latest = state.board.items.find((i) => i.id === itemId)
          if (latest?.rev) state.dispatchRev = latest.rev
        }
        if (res.closedChatId && state.dispatchGen === myGen && state.dispatchId === itemId &&
            state.dispatchTarget === targetBot && state.board?.filePath === filePath) {
          const saved = state.board?.itemChats?.[itemId]?.[targetBot]
          if (saved !== state.dispatchSavedChatId) state.relatedItems.savedChatActive = undefined
          state.dispatchSavedChatId = saved && saved !== res.closedChatId ? saved : ''
          state.relatedItems.items = state.relatedItems.items.filter((i) => i.chatId !== res.closedChatId)
          if (state.dispatchChatMode === chatMode && state.dispatchItemNumber === linked?.number) {
            state.dispatchItemNumber = undefined
            state.dispatchChatMode = state.dispatchSavedChatId && state.relatedItems.savedChatActive !== false ? 'reuse' : 'new'
          }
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

  async function syncPending(boundFilePath: string, boundBot: string, pendingSnapshot: PendingSnapshot): Promise<void> {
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
        pendingSnapshot
      })
      if (res.board) applyBoardResponse(res.board)
      showToast({ message: res.ok && !res.warning ? s.toastSynced(boundBot) : res.message }, 4200)
    } catch (e) {
      showToast({ message: `Sync failed: ${e instanceof Error ? e.message : String(e)}` }, 5000)
    } finally {
      state.syncingPending = false
      ui.renderBoard()
    }
  }

  async function clearPending(boundFilePath: string, extra: { pendingSnapshot?: PendingSnapshot; adoptLegacy?: boolean; dismissLegacy?: boolean }): Promise<void> {
    if (extra.pendingSnapshot && state.board?.truncatedMeta) {
      showToast({ message: t().truncatedMetaHint }, 5000)
      return
    }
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
    const baseline = state.settingsBaseline
    if (state.busy || !baseline) return
    state.busy = true
    ui.renderBoard()
    try {
      // 请求失败时部分字段可能已经落盘，改回原值也要重提这些字段。
      const touched = state.settingsTouched ??= new Set()
      const keys = Object.keys(state.settingsDraft) as (keyof typeof baseline)[]
      for (const key of keys) {
        if (state.settingsDraft[key] !== baseline[key]) touched.add(key)
      }
      const changes: SaveSettingsInput = Object.fromEntries([...touched].map((key) => [key, state.settingsDraft[key]]))
      if (changes.todoFilePath === undefined && (changes.agentAccess !== undefined || changes.defaultBot !== undefined)) {
        changes.expectedFilePath = state.settingsBaselineFilePath
      } else if (changes.todoFilePath !== undefined && changes.agentAccess === undefined) {
        changes.expectedAgentAccess = baseline.agentAccess
      }
      const next = await orca.plugin.request('todos.saveSettings', changes)
      const saved = applyBoardResponse(next)
      closeSettings()
      ui.invalidateTopbarLocale()
      ui.renderTopbar()
      ui.syncQuickCapture()
      ui.renderBoard()
      ui.renderToast()
      if (saved) showToast({ message: t().toastSettingsSaved })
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

  function toggleSearchOpen(): void {
    state.searchOpen = !state.searchOpen
    state.topbarMenuOpen = false
    if (!state.searchOpen && (state.search || state.botFilter !== 'all' || state.semanticChip !== 'all')) {
      state.search = ''
      state.botFilter = 'all'
      state.semanticChip = 'all'
      state.searchCollapsedOverrides = {}
      ui.renderBoard()
    }
    ui.updateTopbar()
  }

  function toggleQuickCapture(): void {
    state.quickCaptureOpen = !state.quickCaptureOpen
    state.topbarMenuOpen = false
    ui.updateTopbar()
    ui.syncQuickCapture()
  }

  function toggleTopbarMenu(): void {
    state.topbarMenuOpen = !state.topbarMenuOpen
    ui.updateTopbar()
  }

  function closeTopbarMenu(): void {
    if (!state.topbarMenuOpen) return
    state.topbarMenuOpen = false
    ui.updateTopbar()
  }

  function setKeyboardNavActive(active: boolean): void {
    if (state.keyboardNavActive === active) return
    state.keyboardNavActive = active
    ui.updateActiveAndDock(false)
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
    state.searchCollapsedOverrides = {}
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
    if (state.search.trim() || state.botFilter !== 'all' || state.semanticChip !== 'all') {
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
    state.searchCollapsedOverrides = {}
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
    if (state.menuOpenId) state.confirmDelete = null
    state.menuOpenId = null
    state.activeId = itemId
    ui.updateActiveAndDock(false)
  }

  function moveCursor(delta: 1 | -1): void {
    if (state.triageMode) {
      const items = ui.getTriageItems()
      if (items.length <= 1) return
      state.triageIndex = (state.triageIndex + delta + items.length) % items.length
      if (state.dispatchFromTriage) state.dispatchId = null
      ui.renderBoard()
      return
    }
    if (state.menuOpenId) state.confirmDelete = null
    state.menuOpenId = null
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
    state.keyboardNavActive = true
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
    return items.find((i) => i.id === state.activeId)
  }

  function toggleTriage(): void {
    if (!state.triageMode) {
      stashCurrentDraft()
      state.creating = false
      state.editingId = null
      closeSettings()
      state.menuOpenId = null
      state.triageIndex = 0
    } else if (state.dispatchFromTriage) {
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
    if (state.dispatchFromTriage) state.dispatchId = null
    ui.updateTopbar()
    ui.syncQuickCapture()
    ui.renderBoard()
  }

  function skipTriage(): void {
    const items = ui.getTriageItems()
    if (items.length <= 1) return
    state.triageIndex = (state.triageIndex + 1) % items.length
    if (state.dispatchFromTriage) state.dispatchId = null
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
    refreshRelatedItems,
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
    toggleSearchOpen,
    toggleQuickCapture,
    toggleTopbarMenu,
    closeTopbarMenu,
    setKeyboardNavActive,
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
