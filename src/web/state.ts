import type { LanguageMode, TodoBoard, TodoItem, TodoSection } from '../protocol'

export type FilterTab = 'open' | 'urgent' | 'todo' | 'done'

export const PAGE_LIMIT = 60

export interface ToastState {
  message: string
  undoItemId?: string
  undoRev?: string
  undoFilePath?: string
  undoChecked?: boolean
  undoSection?: TodoSection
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

export interface SettingsDraft {
  todoFilePath: string
  defaultBot: string
  language: LanguageMode
  notifyOnUrgent: boolean
  pollIntervalSec: number
}

export interface AppState {
  board: TodoBoard | null
  loading: boolean
  busy: boolean
  tab: FilterTab
  search: string
  botFilter: string
  visibleLimit: number
  creating: boolean
  settingsOpen: boolean
  editingId: string | null
  editingRev: string
  editingItemSnapshot: TodoItem | null
  editConflict: string | null
  editConflictCrossFile: boolean
  draftFilePath: string
  draftNotifyBot: string
  dispatchId: string | null
  dispatchRev: string
  dispatchFilePath: string
  dispatchTarget: string
  dispatchText: string
  dispatching: boolean
  syncingPending: boolean
  confirmDelete: ConfirmDeleteTarget | null
  toast: ToastState | null
  draft: EditorDraft
  settingsDraft: SettingsDraft
}

export function createInitialState(): AppState {
  return {
    board: null,
    loading: true,
    busy: false,
    tab: 'open',
    search: '',
    botFilter: 'all',
    visibleLimit: PAGE_LIMIT,
    creating: false,
    settingsOpen: false,
    editingId: null,
    editingRev: '',
    editingItemSnapshot: null,
    editConflict: null,
    editConflictCrossFile: false,
    draftFilePath: '',
    draftNotifyBot: '',
    dispatchId: null,
    dispatchRev: '',
    dispatchFilePath: '',
    dispatchTarget: '',
    dispatchText: '',
    dispatching: false,
    syncingPending: false,
    confirmDelete: null,
    toast: null,
    draft: {
      section: 'urgent',
      title: '',
      source: '',
      detail: '',
      suggestedBot: '',
      note: '',
      linkLabel: '',
      linkUrl: '',
      notifyDefaultBot: false
    },
    settingsDraft: {
      todoFilePath: '~/orca/TODO.md',
      defaultBot: '',
      language: 'auto',
      notifyOnUrgent: true,
      pollIntervalSec: 5
    }
  }
}
