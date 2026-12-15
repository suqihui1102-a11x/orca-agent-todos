export type TodoSection = 'urgent' | 'todo' | 'done'

export type LanguageMode = 'auto' | 'en' | 'zh-CN'
export type ResolvedLocale = 'en' | 'zh-CN'

export interface TodoLink {
  label: string
  url: string
}

export interface TodoItem {
  id: string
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

export interface PendingChange {
  at: string
  summary: string
}

export interface PluginConfig {
  todoFilePath: string
  resolvedFilePath: string
  defaultBot: string
  language: LanguageMode
  notifyOnUrgent: boolean
  pollIntervalSec: number
}

export interface TodoBoard {
  filePath: string
  fileExists: boolean
  updatedAt: string
  loadedAt: number
  items: TodoItem[]
  pendingChanges: PendingChange[]
  availableBots: string[]
  effectiveDefaultBot: string
  config: PluginConfig
  error?: string
}

export interface TodoUpsertInput {
  id?: string
  section: TodoSection
  title: string
  timestamp?: string
  source?: string
  detail?: string
  suggestedBot?: string
  links?: TodoLink[]
  note?: string
}

export interface NotifyAgentInput {
  targetBot?: string
  itemId?: string
  instruction: string
  clearPendingChanges?: boolean
}

export interface NotifyAgentResult {
  ok: boolean
  targetBot: string
  message: string
}

export interface SaveSettingsInput {
  todoFilePath?: string
  defaultBot?: string
  language?: LanguageMode
  notifyOnUrgent?: boolean
  pollIntervalSec?: number
}

declare module 'orca' {
  interface PluginRequests {
    'todos.load': { input?: { force?: boolean }; output: TodoBoard }
    'todos.toggle': { input: { id: string; checked?: boolean }; output: TodoBoard }
    'todos.upsert': { input: TodoUpsertInput; output: TodoBoard }
    'todos.move': { input: { id: string; section: TodoSection }; output: TodoBoard }
    'todos.delete': { input: { id: string }; output: TodoBoard }
    'todos.openFile': { input?: {}; output: { ok: boolean; error?: string } }
    'todos.notifyAgent': { input: NotifyAgentInput; output: NotifyAgentResult }
    'todos.clearPending': { input?: {}; output: TodoBoard }
    'todos.saveSettings': { input: SaveSettingsInput; output: TodoBoard }
  }

  interface PluginPanelEvents {
    'todos.changed': TodoBoard
  }
}
