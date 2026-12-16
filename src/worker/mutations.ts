import { formatShortTimestampLocal, scanMarkdownLinks, type ParsedTodoDoc } from '../parser'
import type {
  TodoDeleteInput,
  TodoItem,
  TodoLink,
  TodoMoveInput,
  TodoSection,
  TodoToggleInput,
  TodoUpsertInput
} from '../protocol'

export interface MutationOutcome {
  items?: TodoItem[]
  summary?: string
  trackInputId?: string
  /** 本次操作实际新增或修改的目标条目，用于写入前全字段往返校验与精准更新紧急基线 */
  mutatedExpected?: {
    title: string
    section: TodoSection
    checked: boolean
    note: string
    detail: string
    source: string
    suggestedBot: string
    attachmentLinks: TodoLink[]
    isNewUrgent: boolean
  }
  conflict?: string
  error?: string
}

function validateAndNormalizeLinks(rawLinks: TodoLink[] | undefined): { ok: true; links: TodoLink[] } | { ok: false; error: string } {
  const out: TodoLink[] = []
  const seen = new Set<string>()
  for (const l of rawLinks ?? []) {
    if (!l || typeof l.url !== 'string') continue
    const url = l.url.trim()
    if (!url) continue
    if (!/^https?:\/\/\S+$/i.test(url)) {
      return {
        ok: false,
        error: `Invalid link URL "${url.slice(0, 60)}" — URLs must start with http:// or https:// without spaces.`
      }
    }
    if (!seen.has(url)) {
      seen.add(url)
      out.push({ label: (l.label || '').trim() || 'Link', url })
    }
  }
  return { ok: true, links: out }
}

function mergeAllLinks(title: string, detail: string, attachmentLinks: TodoLink[]): TodoLink[] {
  const seen = new Set<string>()
  const out: TodoLink[] = []
  const push = (label: string, url: string) => {
    if (!seen.has(url)) {
      seen.add(url)
      out.push({ label, url })
    }
  }
  for (const l of attachmentLinks) push(l.label, l.url)
  for (const l of scanMarkdownLinks(title)) push(l.label, l.url)
  for (const l of scanMarkdownLinks(detail)) push(l.label, l.url)
  return out
}

function filterNonInlineAttachments(title: string, detail: string, raw: TodoLink[] | undefined): TodoLink[] {
  const list = raw ?? []
  if (list.length === 0) return []
  const inlineUrls = new Set([
    ...scanMarkdownLinks(title).map((l) => l.url),
    ...scanMarkdownLinks(detail).map((l) => l.url)
  ])
  if (inlineUrls.size === 0) return list
  return list.filter((l) => !inlineUrls.has(l.url))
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
  const expectedAttachments = filterNonInlineAttachments(existing.title, existing.detail, existing.attachmentLinks)
  const next = doc.items.map((item) =>
    item.id === input.id ? { ...item, checked, section, attachmentLinks: expectedAttachments } : item
  )
  return {
    items: next,
    summary,
    trackInputId: input.id,
    mutatedExpected: {
      title: existing.title,
      section,
      checked,
      note: existing.note,
      detail: existing.detail,
      source: existing.source,
      suggestedBot: existing.suggestedBot,
      attachmentLinks: expectedAttachments,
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
  const badge: Record<TodoSection, string> = { urgent: '🔴', doing: '🔵', todo: '🟡', done: '🟢' }
  const summary = `${badge[input.section]} ${existing.title}`
  const checked = input.section === 'done'
  const expectedAttachments = filterNonInlineAttachments(existing.title, existing.detail, existing.attachmentLinks)
  const next = doc.items.map((item) =>
    item.id === input.id ? { ...item, section: input.section, checked, attachmentLinks: expectedAttachments } : item
  )
  return {
    items: next,
    summary,
    trackInputId: input.id,
    mutatedExpected: {
      title: existing.title,
      section: input.section,
      checked,
      note: existing.note,
      detail: existing.detail,
      source: existing.source,
      suggestedBot: existing.suggestedBot,
      attachmentLinks: expectedAttachments,
      isNewUrgent: input.section === 'urgent' && !checked
    }
  }
}

// 与 Markdown 写入规则一致：备注逐行去空白，详情续行保留缩进与空行。
function normalizeNoteForMarkdown(raw: string): string {
  return raw.replace(/\r\n?/g, '\n').split('\n').map((line) => line.trim()).filter(Boolean).join('\n')
}

function normalizeDetailForMarkdown(raw: string): string {
  const lines = raw.replace(/\r\n?/g, '\n').trim().split('\n')
  lines[0] = lines[0].trim()
  return lines.join('\n')
}

export function applyUpsertMutation(doc: ParsedTodoDoc, input: TodoUpsertInput): MutationOutcome {
  const title = (input.title || '').replace(/\r\n?/g, '\n').replace(/\n+/g, ' ').trim()
  if (!title) return {}

  const section: TodoSection =
    input.section === 'urgent' || input.section === 'doing' || input.section === 'done' ? input.section : 'todo'
  const checked = section === 'done'
  const suggestedBot = (input.suggestedBot || '').replace(/[\r\n`]/g, '').trim()

  const source = input.source?.replace(/[\r\n]+/g, ' ').trim()
  const detail = input.detail !== undefined ? normalizeDetailForMarkdown(input.detail) : undefined
  const note = input.note !== undefined ? normalizeNoteForMarkdown(input.note) : undefined

  const rawLinkInput = input.attachmentLinks !== undefined ? input.attachmentLinks : input.links
  const linkCheck = validateAndNormalizeLinks(rawLinkInput)
  if (!linkCheck.ok) {
    return { error: linkCheck.error }
  }

  if (input.id) {
    const existing = doc.items.find((i) => i.id === input.id)
    if (!existing) {
      // 绝不将失效的编辑降级为新建复活已删除任务
      return { conflict: 'This item was removed or changed externally while you were editing; board refreshed.' }
    }
    if (input.expectedRev && existing.rev !== input.expectedRev) {
      return { conflict: 'This item was updated externally while you were editing; board refreshed.' }
    }

    const nextSource = source ?? existing.source
    const nextDetail = detail ?? existing.detail
    const nextNote = note ?? existing.note
    // 若调用方未显式传 links/attachmentLinks（如原位快捷写备注），完整保留原附件
    const baseAttachmentLinks = rawLinkInput !== undefined ? linkCheck.links : (existing.attachmentLinks ?? [])
    const inlineUrls = new Set([
      ...scanMarkdownLinks(title).map((l) => l.url),
      ...scanMarkdownLinks(nextDetail).map((l) => l.url)
    ])
    const attachmentLinks = baseAttachmentLinks.filter((l) => !inlineUrls.has(l.url))
    const allLinks = mergeAllLinks(title, nextDetail, attachmentLinks)

    const next = doc.items.map((item) => {
      if (item.id !== input.id) return item
      return {
        ...item,
        section,
        checked,
        timestamp: input.timestamp !== undefined ? input.timestamp.trim() : item.timestamp,
        title,
        source: nextSource,
        detail: nextDetail,
        suggestedBot,
        links: allLinks,
        attachmentLinks,
        note: nextNote
      }
    })
    const noteSuffix = note ? ` [note: ${note.slice(0, 28)}]` : ''
    return {
      items: next,
      summary: `✎ ${title}${noteSuffix}`,
      trackInputId: input.id,
      mutatedExpected: {
        title,
        section,
        checked,
        note: nextNote,
        detail: nextDetail,
        source: nextSource,
        suggestedBot,
        attachmentLinks,
        isNewUrgent: section === 'urgent' && !checked
      }
    }
  }

  const newSource = source ?? ''
  const newDetail = detail ?? ''
  const newNote = note ?? ''
  const inlineUrls = new Set([
    ...scanMarkdownLinks(title).map((l) => l.url),
    ...scanMarkdownLinks(newDetail).map((l) => l.url)
  ])
  const attachmentLinks = linkCheck.links.filter((l) => !inlineUrls.has(l.url))
  const allLinks = mergeAllLinks(title, newDetail, attachmentLinks)

  const newItem: TodoItem = {
    id: `td_new_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    rev: '',
    section,
    checked,
    timestamp: (input.timestamp || formatShortTimestampLocal()).trim(),
    title,
    source: newSource,
    detail: newDetail,
    suggestedBot,
    links: allLinks,
    attachmentLinks,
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
      detail: newDetail,
      source: newSource,
      suggestedBot,
      attachmentLinks,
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

/** 委派发送成功后原子移入「进行中」并按需追加带时间戳的委派备注 */
export function applyDispatchDoingMutation(
  doc: ParsedTodoDoc,
  input: {
    id: string
    expectedRev?: string
    targetBot: string
    isZh: boolean
    appendDelegationNote: boolean
  }
): MutationOutcome {
  const existing = doc.items.find((i) => i.id === input.id)
  if (!existing) return { conflict: 'Todo item no longer exists; refreshed board.' }
  if (input.expectedRev && existing.rev !== input.expectedRev) {
    return { conflict: 'Todo item was modified externally; board refreshed.' }
  }
  const cleanBot = input.targetBot.replace(/[\r\n`]/g, '').trim()
  let nextNote = existing.note
  if (input.appendDelegationNote && cleanBot) {
    const shortTs = formatShortTimestampLocal()
    const hhmm = shortTs.split(' ')[1] || shortTs
    const line = input.isZh ? `${hhmm} 已派 ${cleanBot} 跟进` : `${hhmm} Dispatched to ${cleanBot}`
    const prevLines = existing.note ? existing.note.split('\n') : []
    if (prevLines[prevLines.length - 1]?.trim() !== line) {
      nextNote = existing.note ? `${existing.note}\n${line}` : line
    }
  }
  const expectedAttachments = filterNonInlineAttachments(existing.title, existing.detail, existing.attachmentLinks)
  const next = doc.items.map((item) =>
    item.id === input.id
      ? { ...item, section: 'doing' as const, checked: false, note: nextNote, attachmentLinks: expectedAttachments }
      : item
  )
  return {
    items: next,
    summary: `🔵 ${existing.title} → ${cleanBot}`,
    trackInputId: input.id,
    mutatedExpected: {
      title: existing.title,
      section: 'doing',
      checked: false,
      note: nextNote,
      detail: existing.detail,
      source: existing.source,
      suggestedBot: existing.suggestedBot,
      attachmentLinks: expectedAttachments,
      isNewUrgent: false
    }
  }
}
