import type { AgentAccess, DispatchChatMode, DispatchIntent, LanguageMode, RelatedItemsResult, TodoBoard, TodoItem, TodoSection } from '../protocol'

export type FilterTab = 'open' | 'urgent' | 'doing' | 'todo' | 'done'
export type SemanticChip = 'all' | 'promised'

export const PAGE_LIMIT = 60

export interface UndoToggleItem {
  id: string
  rev: string
  filePath?: string
  checked: boolean
  restoreSection?: TodoSection
}

export interface ToastState {
  message: string
  undoItemId?: string
  undoRev?: string
  undoFilePath?: string
  undoChecked?: boolean
  undoSection?: TodoSection
  /** 同一轮自动结项命中多条待办时，支持一键批量撤销全部条目 */
  undoBatch?: UndoToggleItem[]
}

export interface ConfirmDeleteTarget {
  filePath: string
  id: string
  rev: string
}

export interface EditorDraft {
  section: TodoSection
  title: string
  source: string
  detail: string
  suggestedBot: string
  note: string
  linkLabel: string
  linkUrl: string
  notifyDefaultBot: boolean
}

export interface CachedEditorDraft {
  draft: EditorDraft
  rev: string
}

export interface SettingsDraft {
  todoFilePath: string
  defaultBot: string
  language: LanguageMode
  agentAccess: AgentAccess
  notifyOnUrgent: boolean
  inboxAutoComplete: boolean
  pollIntervalSec: number
}

export interface AppState {
  board: TodoBoard | null
  loading: boolean
  busy: boolean
  tab: FilterTab
  semanticChip: SemanticChip
  search: string
  botFilter: string
  /** 「未完成」视图下持久化保存的分组折叠状态 */
  collapsedSections: Partial<Record<TodoSection, boolean>>
  /** 搜索或筛选期间的临时分组折叠覆盖（不污染常态折叠偏好） */
  searchCollapsedOverrides: Partial<Record<TodoSection, boolean>>
  visibleLimit: number
  /** Things 3 原位浮起展开的条目 ID */
  expandedId: string | null
  /** Linear 键盘流当前高亮游标 ID */
  activeId: string | null
  /** `⋯` 更多菜单展开的条目 ID */
  menuOpenId: string | null
  /** Superhuman 逐条专注清零模式 */
  triageMode: boolean
  triageIndex: number
  /** 搜索/筛选条、顶部速记栏、更多工具菜单与键盘动作坞均按需显隐，保持首屏方向 B 极净 */
  searchOpen: boolean
  quickCaptureOpen: boolean
  topbarMenuOpen: boolean
  keyboardNavActive: boolean
  /** Linear / Todoist 顶部自然语法速记输入（按台账路径隔离，防跨文件误写） */
  quickCaptureText: string
  quickCaptureFilePath: string
  quickCaptureByPath: Record<string, string>
  creating: boolean
  createExpanded: boolean
  settingsOpen: boolean
  editingId: string | null
  editingRev: string
  editingItemSnapshot: TodoItem | null
  editConflict: string | null
  editConflictCrossFile: boolean
  draftFilePath: string
  draftNotifyBot: string
  /** 会话内草稿暂存（按 filePath::create 或 filePath::itemId 隔离，并保留原 rev 防覆盖外部更新） */
  inlineNotes: Record<string, { item: TodoItem; value: string }>
  draftCache: Record<string, CachedEditorDraft>
  dispatchId: string | null
  dispatchFromTriage: boolean
  dispatchRev: string
  dispatchFilePath: string
  dispatchTarget: string
  dispatchIntent: DispatchIntent
  dispatchChatMode: DispatchChatMode
  dispatchText: string
  dispatchMoveToDoing: boolean
  dispatchMoveToDoingTouched: boolean
  dispatchIntentTouched: boolean
  dispatchModeTouched: boolean
  dispatchSavedChatId: string
  dispatchItemNumber?: number
  relatedItems: RelatedItemsResult
  relatedLoading: boolean
  dispatchTargetChangedNotice: boolean
  dispatchGen: number
  dispatching: boolean
  /** 正在跳转打开对应 Bot 会话的条目 ID */
  openingChatItemId: string | null
  syncingPending: boolean
  confirmDelete: ConfirmDeleteTarget | null
  toast: ToastState | null
  draft: EditorDraft
  settingsTouched?: Set<keyof SettingsDraft>
  settingsBaseline?: SettingsDraft
  settingsBaselineFilePath?: string
  settingsDraft: SettingsDraft
  /** 单调快照版本与请求代次，彻底杜绝旧文件迟到响应覆盖当前面板 */
  lastAppliedVersion: number
  loadReqSeq: number
}

export function draftCacheKey(filePath: string, itemId: string | null): string {
  return `${filePath || '__default__'}::${itemId || 'create'}`
}

export function createEmptyDraft(section: TodoSection = 'todo'): EditorDraft {
  return {
    section,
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

export function createDefaultCollapsedSections(): Partial<Record<TodoSection, boolean>> {
  return { doing: true, todo: true }
}

export function createInitialState(): AppState {
  return {
    board: null,
    loading: true,
    busy: false,
    tab: 'open',
    semanticChip: 'all',
    search: '',
    botFilter: 'all',
    collapsedSections: createDefaultCollapsedSections(),
    searchCollapsedOverrides: {},
    visibleLimit: PAGE_LIMIT,
    expandedId: null,
    activeId: null,
    menuOpenId: null,
    triageMode: false,
    triageIndex: 0,
    searchOpen: false,
    quickCaptureOpen: false,
    topbarMenuOpen: false,
    keyboardNavActive: false,
    quickCaptureText: '',
    quickCaptureFilePath: '',
    quickCaptureByPath: {},
    creating: false,
    createExpanded: false,
    settingsOpen: false,
    editingId: null,
    editingRev: '',
    editingItemSnapshot: null,
    editConflict: null,
    editConflictCrossFile: false,
    draftFilePath: '',
    draftNotifyBot: '',
    inlineNotes: {},
    draftCache: {},
    dispatchId: null,
    dispatchFromTriage: false,
    dispatchRev: '',
    dispatchFilePath: '',
    dispatchTarget: '',
    dispatchIntent: 'check',
    dispatchChatMode: 'new',
    dispatchText: '',
    dispatchMoveToDoing: false,
    dispatchMoveToDoingTouched: false,
    dispatchIntentTouched: false,
    dispatchModeTouched: false,
    dispatchSavedChatId: '',
    relatedItems: { items: [], partial: false, error: false },
    relatedLoading: false,
    dispatchTargetChangedNotice: false,
    dispatchGen: 0,
    dispatching: false,
    openingChatItemId: null,
    syncingPending: false,
    confirmDelete: null,
    toast: null,
    draft: createEmptyDraft('todo'),
    settingsDraft: {
      todoFilePath: '~/orca/TODO.md',
      defaultBot: '',
      language: 'auto',
      agentAccess: 'read-write',
      notifyOnUrgent: true,
      inboxAutoComplete: false,
      pollIntervalSec: 5
    },
    lastAppliedVersion: 0,
    loadReqSeq: 0
  }
}
