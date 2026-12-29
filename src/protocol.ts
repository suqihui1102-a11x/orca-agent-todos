export type TodoSection = 'urgent' | 'doing' | 'todo' | 'done'

export type LanguageMode = 'auto' | 'en' | 'zh-CN'
export type ResolvedLocale = 'en' | 'zh-CN'
export type DispatchIntent = 'check' | 'delegate' | 'draft' | 'custom'
export type DispatchChatMode = 'new' | 'reuse' | 'item'

export type RelatedItem = {
  number: number
  title: string
  status: string
  chatId: string
  chatKind: string
  updatedAt: number
  hasQuestion: boolean
  activeWorkers: number
}

export type LinkedInboxItem = {
  bot: string
  number: number
  title: string
  status: string
  chatId: string
  closeNote?: string
  updatedAt: number
}

export type TodoInboxLink = {
  items: LinkedInboxItem[]
  /** 全部已关联 Bot Inbox 条目均已完成（done） */
  allDone: boolean
  /** 展示优先级最高的一条摘要 */
  primary: LinkedInboxItem
}

export type AutoCompletedNotice = {
  token: string
  itemId: string
  rev: string
  title: string
  previousSection: TodoSection
  bot: string
  itemNumber: number
}

export function isOpenItem(item: RelatedItem): boolean {
  return ['planned', 'working', 'waiting', 'needs-you', 'in-progress'].includes(item.status)
}

export function canContinueItem(item: RelatedItem): boolean {
  return isOpenItem(item) && !!item.chatId && ['chat', 'thread', 'automation'].includes(item.chatKind)
}

/** 从备注中提取最近一次委派的目标 Bot（兼容中英文备注格式） */
export function extractDelegatedBotFromNote(note: string): string {
  const lines = (note || '').split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const ln = lines[i].trim()
    const zh = ln.match(/已派\s+([^\s，,。;；]+)\s+跟进/)
    if (zh?.[1]) return zh[1].trim()
    const en = ln.match(/Dispatched to\s+([^\s,.;]+)/i)
    if (en?.[1]) return en[1].trim()
  }
  return ''
}

export type ListRelatedItemsInput = { itemId: string; targetBot: string; expectedFilePath: string }
export type RelatedItemsResult = {
  items: RelatedItem[]
  partial: boolean
  error: boolean
  savedChatActive?: boolean
}

export type TodoLink = {
  label: string
  url: string
}

export type TodoItem = {
  id: string
  rev: string
  section: TodoSection
  checked: boolean
  timestamp: string
  title: string
  source: string
  detail: string
  suggestedBot: string
  /** 全部去重链接（独立附件 + 正文内联，供 Agent 上下文与向后兼容读取） */
  links: TodoLink[]
  /** 仅独立尾部附件链接（`→ [...]`，供编辑器修改与卡片防重复展示） */
  attachmentLinks?: TodoLink[]
  note: string
}

export type PendingChange = {
  id: string
  at: string
  summary: string
  itemId?: string
  previousItemId?: string
  previousRev?: string
  afterRev?: string
  /** 记录产生时的封链纪元，用于隔离跨非面板换位前后的备注归属。 */
  editEpoch?: number
  /** 经由非面板提交改名或删改后，该条记录对应任务当前的实时 ID（已删除时为空字符串）及生效纪元。 */
  noteOwnerId?: string
  noteEpoch?: number
  /** 已持久化到本条记录的封链批次 ID，防止写盘超时重放时重复换位。 */
  sealIds?: string[]
  /** 跨编辑合并清空 previousItemId 后，仍需透传的早期未撤回备注记录 ID。 */
  carriedNoteId?: string
  /** 删除记录若被同种子顺移的幸存任务立即占回原 ID，记下该幸存任务的 rev 以精确区分外部删改与重号占位。 */
  reoccupiedRev?: string
  kind?: 'add' | 'update' | 'move' | 'complete' | 'reopen' | 'delete'
  section?: TodoSection
  title?: string
  changedFields?: string[]
  notePreview?: string
  /** 队首之前有因容量限制丢弃的编辑，随批量回执一起清除。 */
  overflow?: boolean
  overflowGeneration?: number
  overflowOnly?: true
}

export type AgentAccess = 'read-write' | 'read' | 'off'

export type PluginConfig = {
  agentAccess: AgentAccess
  todoFilePath: string
  resolvedFilePath: string
  defaultBot: string
  language: LanguageMode
  notifyOnUrgent: boolean
  inboxAutoComplete?: boolean
  pollIntervalSec: number
}

export type TodoBoard = {
  filePath: string
  fileExists: boolean
  docHash: string
  updatedAt: string
  loadedAt: number
  /** 单调递增快照版本号，防止旧文件或迟到异步响应覆盖新面板 */
  snapshotVersion?: number
  items: TodoItem[]
  totalItems: number
  truncated: boolean
  /** 当极端情况下元数据/Bot 名称被 IPC 预算截断时为 true，前端需禁用高危操作 */
  truncatedMeta?: boolean
  pendingChanges: PendingChange[]
  pendingOverflow?: boolean
  mcpWarning?: string
  legacyPendingCount?: number
  availableBots: string[]
  effectiveDefaultBot: string
  /** 已派发条目在各 Bot 下关联的独立会话 ID（itemId -> bot -> chatId），用于续办复用 */
  itemChats?: Record<string, Record<string, string>>
  lastDispatches?: Record<string, { bot: string; chatId: string; at: number }>
  /** 每条待办实时关联的 Bot Inbox 条目状态与聚合结论 */
  itemInbox?: Record<string, TodoInboxLink>
  /** 本轮因 Bot Inbox 全单完成而自动结项的提示（供前端展示 4 秒撤销 Toast） */
  autoCompleted?: AutoCompletedNotice[]
  config: PluginConfig
  lastMutatedId?: string
  lastMutatedRev?: string
  lastMutatedChangeId?: string
  conflict?: string
  configWarning?: string
  /** 权限撤销写入失败导致本地强制熔断为 off，需用户在设置中显式确认。 */
  accessBlocked?: boolean
  storageError?: string
  error?: string
}

export type TodoLoadInput = {
  force?: boolean
  limit?: number
  clientLocale?: ResolvedLocale
}

export type TodoToggleInput = {
  id: string
  expectedRev?: string
  checked?: boolean
  restoreSection?: TodoSection
  expectedFilePath?: string
  fromInboxSync?: boolean
}

export type TodoLinkInput = { label?: string; url: string }

export type TodoUpsertInput = {
  id?: string
  expectedRev?: string
  expectedFilePath?: string
  section: TodoSection
  title: string
  timestamp?: string
  source?: string
  detail?: string
  suggestedBot?: string
  links?: TodoLinkInput[]
  attachmentLinks?: TodoLinkInput[]
  note?: string
}

export type TodoMoveInput = {
  id: string
  expectedRev?: string
  section: TodoSection
  expectedFilePath?: string
}

export type TodoDeleteInput = {
  id: string
  expectedRev?: string
  expectedFilePath?: string
}

export type PendingSnapshot = Pick<PendingChange, 'id' | 'overflowGeneration'>[]

export type NotifyAgentInput = {
  targetBot?: string
  itemId?: string
  expectedItemRev?: string
  expectedFilePath?: string
  instruction: string
  intent?: DispatchIntent
  clearPendingChanges?: boolean
  /** 新建即时通知成功后仅确认对应单条变更 ID，不误清并发的其他编辑 */
  ackChangeId?: string
  /** 委派发送成功后自动移入「进行中」分区 */
  moveToDoing?: boolean
  chatMode?: DispatchChatMode
  /** 续办时锁定抽屉显示的会话，防止用户确认后路由改变 */
  chatId?: string
  itemNumber?: number
  boardTruncated?: boolean
} & (
  // 横幅确认整个队列，显式选择 ID 的调用只同步指定子集。
  | { pendingSnapshot: PendingSnapshot; expectedChangeIds?: never; expectedFilePath: string }
  | { pendingSnapshot?: never; expectedChangeIds?: string[] }
)

export type NotifyAgentResult = {
  ok: boolean
  targetBot: string
  warning?: boolean
  message: string
  chatId?: string
  closedChatId?: string
  board?: TodoBoard
}

export type OpenChatInput = {
  itemId: string
  bot?: string
  chatId?: string
  expectedFilePath?: string
}

export type OpenChatResult = {
  ok: boolean
  bot?: string
  chatId?: string
  isHome?: boolean
  message: string
  board?: TodoBoard
}

export type SaveSettingsInput = {
  expectedAgentAccess?: AgentAccess
  expectedFilePath?: string
  agentAccess?: AgentAccess
  todoFilePath?: string
  defaultBot?: string
  language?: LanguageMode
  notifyOnUrgent?: boolean
  inboxAutoComplete?: boolean
  pollIntervalSec?: number
}

declare module 'orca' {
  interface PluginRequests {
    'todos.active': { input: boolean; output: null }
    'todos.load': { input: TodoLoadInput | undefined; output: TodoBoard }
    'todos.toggle': { input: TodoToggleInput; output: TodoBoard }
    'todos.upsert': { input: TodoUpsertInput; output: TodoBoard }
    'todos.move': { input: TodoMoveInput; output: TodoBoard }
    'todos.delete': { input: TodoDeleteInput; output: TodoBoard }
    'todos.openFile': { output: { ok: boolean; error?: string } }
    'todos.listRelatedItems': { input: ListRelatedItemsInput; output: RelatedItemsResult }
    'todos.openChat': { input: OpenChatInput; output: OpenChatResult }
    'todos.notifyAgent': { input: NotifyAgentInput; output: NotifyAgentResult }
    'todos.clearPending': {
      input: { expectedFilePath?: string; pendingSnapshot?: PendingSnapshot; adoptLegacy?: boolean; dismissLegacy?: boolean } | undefined
      output: TodoBoard
    }
    'todos.saveSettings': { input: SaveSettingsInput; output: TodoBoard }
  }

  interface PluginPanelEvents {
    'todos.changed': TodoBoard | import('./board-patch').BoardPatch
  }
}
