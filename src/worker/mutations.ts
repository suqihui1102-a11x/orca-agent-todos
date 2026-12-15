import { formatShortTimestampLocal, type ParsedTodoDoc } from '../parser'
import type {
  TodoDeleteInput,
  TodoItem,
  TodoMoveInput,
  TodoSection,
  TodoToggleInput,
  TodoUpsertInput
} from '../protocol'

export interface MutationOutcome {
  items?: TodoItem[]
  summary?: string
  trackInputId?: string
  /** 本次操作实际新增或修改的目标条目，用于写入前核心字段往返校验与精准更新紧急基线 */
  mutatedExpected?: {
    title: string
    section: TodoSection
    checked: boolean
    note: string
    isNewUrgent: boolean
  }
  conflict?: string
}

export function applyToggleMutation(doc: ParsedTodoDoc, input: TodoToggleInput): MutationOutcome {
  const existing = doc.items.find((i) => i.id === input.id)
  if (!existing) return { conflict: 'Todo item no longer exists; refreshed board.' }
  if (input.expectedRev && existing.rev !== input.expectedRev) {
    return { conflict: 'Todo item was modified externally; board refreshed.' }
  }
  const checked = input.checked !== undefined ? input.checked : !existing.checked
  // 撤销完成时支持恢复原分区（如 urgent -> done -> Undo -> urgent）
  const section: TodoSection = checked
    ? 'done'
    : input.restoreSection && input.restoreSection !== 'done'
      ? input.restoreSection
      : existing.section === 'done'
        ? 'todo'
        : existing.section
  const summary = checked ? `✓ ${existing.title}` : `↺ ${existing.title}`
  const next = doc.items.map((item) => (item.id === input.id ? { ...item, checked, section } : item))
  return {
    items: next,
    summary,
    trackInputId: input.id,
    mutatedExpected: {
      title: existing.title,
      section,
      checked,
      note: existing.note,
      isNewUrgent: section === 'urgent' && !checked
    }
  }
}

export function applyMoveMutation(doc: ParsedTodoDoc, input: TodoMoveInput): MutationOutcome {
  const existing = doc.items.find((i) => i.id === input.id)
  if (!existing) return { conflict: 'Todo item no longer exists; refreshed board.' }
  if (input.expectedRev && existing.rev !== input.expectedRev) {
    return { conflict: 'Todo item was modified externally; board refreshed.' }
  }
  const badge: Record<TodoSection, string> = { urgent: '🔴', todo: '🟡', done: '🟢' }
  const summary = `${badge[input.section]} ${existing.title}`
  const checked = input.section === 'done'
  const next = doc.items.map((item) => (item.id === input.id ? { ...item, section: input.section, checked } : item))
  return {
    items: next,
    summary,
    trackInputId: input.id,
    mutatedExpected: {
      title: existing.title,
      section: input.section,
      checked,
      note: existing.note,
      isNewUrgent: input.section === 'urgent' && !checked
    }
  }
}

export function applyUpsertMutation(doc: ParsedTodoDoc, input: TodoUpsertInput): MutationOutcome {
  const title = (input.title || '').replace(/\r\n?/g, '\n').replace(/\n+/g, ' ').trim()
  if (!title) return {}

  const section: TodoSection = input.section === 'urgent' || input.section === 'done' ? input.section : 'todo'
  const checked = section === 'done'
  const suggestedBot = (input.suggestedBot || '').replace(/[\r\n`]/g, '').trim()
  const links = (input.links ?? []).filter((l) => l && typeof l.url === 'string' && /^https?:\/\//i.test(l.url.trim()))

  if (input.id) {
    const existing = doc.items.find((i) => i.id === input.id)
    if (!existing) {
      // 绝不将失效的编辑降级为新建复活已删除任务
      return { conflict: 'This item was removed or changed externally while you were editing; board refreshed.' }
    }
    if (input.expectedRev && existing.rev !== input.expectedRev) {
      return { conflict: 'This item was updated externally while you were editing; board refreshed.' }
    }

    const nextNote = input.note !== undefined ? input.note.trim() : existing.note
    const next = doc.items.map((item) => {
      if (item.id !== input.id) return item
      return {
        ...item,
        section,
        checked,
        timestamp: input.timestamp !== undefined ? input.timestamp.trim() : item.timestamp,
        title,
        source: input.source !== undefined ? input.source.trim() : item.source,
        detail: input.detail !== undefined ? input.detail.trim() : item.detail,
        suggestedBot,
        links,
        note: nextNote
      }
    })
    const noteSuffix = input.note?.trim() ? ` [note: ${input.note.trim().slice(0, 28)}]` : ''
    return {
      items: next,
      summary: `✎ ${title}${noteSuffix}`,
      trackInputId: input.id,
      mutatedExpected: {
        title,
        section,
        checked,
        note: nextNote,
        isNewUrgent: section === 'urgent' && !checked
      }
    }
  }

  const newNote = (input.note || '').trim()
  const newItem: TodoItem = {
    id: `td_new_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    rev: '',
    section,
    checked,
    timestamp: (input.timestamp || formatShortTimestampLocal()).trim(),
    title,
    source: (input.source || '').trim(),
    detail: (input.detail || '').trim(),
    suggestedBot,
    links,
    note: newNote
  }
  return {
    items: [newItem, ...doc.items],
    summary: `+ ${title}`,
    trackInputId: newItem.id,
    mutatedExpected: {
      title,
      section,
      checked,
      note: newNote,
      isNewUrgent: section === 'urgent' && !checked
    }
  }
}

export function applyDeleteMutation(doc: ParsedTodoDoc, input: TodoDeleteInput): MutationOutcome {
  const target = doc.items.find((i) => i.id === input.id)
  if (!target) return { conflict: 'Todo item already removed; board refreshed.' }
  if (input.expectedRev && target.rev !== input.expectedRev) {
    return { conflict: 'Todo item was modified externally; please review before deleting.' }
  }
  const next = doc.items.filter((i) => i.id !== input.id)
  return { items: next, summary: `✕ ${target.title}` }
}
