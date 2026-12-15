export type TodoSection = 'urgent' | 'todo' | 'done'

export type LanguageMode = 'auto' | 'en' | 'zh-CN'
export type ResolvedLocale = 'en' | 'zh-CN'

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
  links: TodoLink[]
  note: string
}

export type PendingChange = {
  id: string
  at: string
  summary: string
}

export type PluginConfig = {
  todoFilePath: string
  resolvedFilePath: string
  defaultBot: string
  language: LanguageMode
  notifyOnUrgent: boolean
  pollIntervalSec: number
}

export type TodoBoard = {
  filePath: string
  fileExists: boolean
  docHash: string
  updatedAt: string
  loadedAt: number
  items: TodoItem[]
  totalItems: number
  truncated: boolean
  pendingChanges: PendingChange[]
  legacyPendingCount?: number
  availableBots: string[]
  effectiveDefaultBot: string
  config: PluginConfig
  lastMutatedId?: string
  lastMutatedRev?: string
  conflict?: string
  configWarning?: string
  storageError?: string
  error?: string
}

export type TodoLoadInput = {
  force?: boolean
  limit?: number
}

export type TodoToggleInput = {
  id: string
  expectedRev?: string
  checked?: boolean
  restoreSection?: TodoSection
  expectedFilePath?: string
}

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
  links?: TodoLink[]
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

export type NotifyAgentInput = {
  targetBot?: string
  itemId?: string
  expectedItemRev?: string
  expectedFilePath?: string
  instruction: string
  clearPendingChanges?: boolean
}

export type NotifyAgentResult = {
  ok: boolean
  targetBot: string
  message: string
  board?: TodoBoard
}

export type SaveSettingsInput = {
  todoFilePath?: string
  defaultBot?: string
  language?: LanguageMode
  notifyOnUrgent?: boolean
  pollIntervalSec?: number
}

declare module 'orca' {
  interface PluginRequests {
    'todos.load': { input: TodoLoadInput | undefined; output: TodoBoard }
    'todos.toggle': { input: TodoToggleInput; output: TodoBoard }
    'todos.upsert': { input: TodoUpsertInput; output: TodoBoard }
    'todos.move': { input: TodoMoveInput; output: TodoBoard }
    'todos.delete': { input: TodoDeleteInput; output: TodoBoard }
    'todos.openFile': { output: { ok: boolean; error?: string } }
    'todos.notifyAgent': { input: NotifyAgentInput; output: NotifyAgentResult }
    'todos.clearPending': {
      input: { expectedFilePath?: string; adoptLegacy?: boolean; dismissLegacy?: boolean } | undefined
      output: TodoBoard
    }
    'todos.saveSettings': { input: SaveSettingsInput; output: TodoBoard }
  }

  interface PluginPanelEvents {
    'todos.changed': TodoBoard
  }
}
