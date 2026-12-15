import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ResolvedLocale, TodoItem, TodoLink, TodoSection } from './protocol'

export type DocStyle = 'zh' | 'en'

export interface ParsedTodoDoc {
  updatedAt: string
  style: DocStyle
  items: TodoItem[]
}

const HEADINGS: Record<DocStyle, Record<TodoSection, string>> = {
  zh: {
    urgent: '## 🔴 需立即回复 / 拍板',
    todo: '## 🟡 待办与建议委派',
    done: '## 🟢 近期已结项 / 已忽略'
  },
  en: {
    urgent: '## 🔴 Urgent / Needs Reply',
    todo: '## 🟡 Todo & Suggested Handoffs',
    done: '## 🟢 Completed / Dismissed'
  }
}

export function expandUserPath(rawPath: string, home: string = homedir()): string {
  const trimmed = (rawPath || '').trim() || '~/orca/TODO.md'
  if (trimmed === '~') return home
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(home, trimmed.slice(2))
  }
  return resolve(trimmed)
}

function detectSection(heading: string): TodoSection | null {
  const h = heading.trim()
  if (!/^##\s+/.test(h)) return null
  const low = h.toLowerCase()
  if (h.includes('🔴') || h.includes('立即') || h.includes('拍板') || h.includes('紧急') || low.includes('urgent') || low.includes('needs reply') || low.includes('blocker')) {
    return 'urgent'
  }
  if (h.includes('🟢') || h.includes('已结项') || h.includes('已完成') || h.includes('已忽略') || low.includes('done') || low.includes('completed') || low.includes('dismissed')) {
    return 'done'
  }
  if (h.includes('🟡') || h.includes('待办') || h.includes('委派') || h.includes('建议') || low.includes('todo') || low.includes('action') || low.includes('handoff') || low.includes('backlog')) {
    return 'todo'
  }
  return null
}

function makeStableId(seed: string, used: Set<string>): string {
  const base = createHash('sha1').update(seed).digest('hex').slice(0, 10)
  let id = `td_${base}`
  let n = 2
  while (used.has(id)) {
    id = `td_${base}_${n++}`
  }
  used.add(id)
  return id
}

function extractLinksFromTail(line: string): { body: string; links: TodoLink[] } {
  const links: TodoLink[] = []
  const arrowIdx = line.lastIndexOf('→')
  if (arrowIdx >= 0) {
    const tail = line.slice(arrowIdx + 1)
    const linkRe = /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g
    let m: RegExpExecArray | null
    while ((m = linkRe.exec(tail)) !== null) {
      links.push({ label: m[1].trim(), url: m[2].trim() })
    }
    if (links.length > 0) {
      return { body: line.slice(0, arrowIdx).trim(), links }
    }
  }
  return { body: line.trim(), links }
}

function extractInlineLinks(text: string, existing: TodoLink[]): TodoLink[] {
  const seen = new Set(existing.map((l) => l.url))
  const out = [...existing]
  const linkRe = /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g
  let m: RegExpExecArray | null
  while ((m = linkRe.exec(text)) !== null) {
    const url = m[2].trim()
    if (!seen.has(url)) {
      seen.add(url)
      out.push({ label: m[1].trim(), url })
    }
  }
  return out
}

function extractSuggestedBot(text: string): { cleaned: string; bot: string } {
  // 支持中文 `· 建议交 `bot`` 与英文 `· assign `bot`` / `· suggest `bot``
  const re = /(?:\s*[·•|｜]\s*)?(?:建议交|assign(?:\s+to)?|suggest(?:ed)?[：:]?)\s*`?([a-zA-Z0-9._-]+)`?\s*$/i
  const m = text.match(re)
  if (m && m[1]) {
    return { cleaned: text.slice(0, m.index).trim(), bot: m[1].trim() }
  }
  return { cleaned: text, bot: '' }
}

function parseSingleItem(rawLine: string, section: TodoSection, checked: boolean, usedIds: Set<string>): TodoItem {
  let work = rawLine.trim()
  let note = ''

  // 兼容行内备注 `｜ 📝 老板备注：...` / `| Note: ...`
  const inlineNoteMatch = work.match(/\s*[|｜]\s*(?:📝\s*)?(?:(?:老板)?备注|note)[：:]\s*(.+)$/i)
  if (inlineNoteMatch && inlineNoteMatch.index !== undefined) {
    note = inlineNoteMatch[1].trim()
    work = work.slice(0, inlineNoteMatch.index).trim()
  }

  const { body: beforeLinks, links: tailLinks } = extractLinksFromTail(work)
  let rest = beforeLinks

  let timestamp = ''
  const tsMatch = rest.match(/^`?\[([^\]]+)\]`?\s*/)
  if (tsMatch) {
    timestamp = tsMatch[1].trim()
    rest = rest.slice(tsMatch[0].length).trim()
  }

  const { cleaned: withoutBot, bot: suggestedBot } = extractSuggestedBot(rest)
  rest = withoutBot

  let title = ''
  let source = ''
  let detail = ''

  const boldMatch = rest.match(/^\*\*([^*]+)\*\*\s*(.*)$/)
  if (boldMatch) {
    title = boldMatch[1].trim()
    let afterTitle = boldMatch[2].trim()
    const srcMatch = afterTitle.match(/^[（(]([^）)]+)[）)]\s*(.*)$/)
    if (srcMatch) {
      source = srcMatch[1].trim()
      afterTitle = srcMatch[2].trim()
    }
    detail = afterTitle.replace(/^[：:]\s*/, '').trim()
  } else {
    const colonIdx = rest.search(/[：:]/)
    if (colonIdx > 0 && colonIdx <= 56 && !rest.slice(0, colonIdx).includes('http')) {
      title = rest.slice(0, colonIdx).trim()
      detail = rest.slice(colonIdx + 1).trim()
    } else {
      title = rest.trim()
      detail = ''
    }
  }

  const allLinks = extractInlineLinks(`${title} ${detail}`, tailLinks)
  const seed = tailLinks[0]?.url || `${title}|${timestamp}|${source}`
  const id = makeStableId(seed, usedIds)

  return {
    id,
    section: checked ? 'done' : section,
    checked,
    timestamp,
    title: title || '(Untitled)',
    source,
    detail,
    suggestedBot,
    links: allLinks,
    note
  }
}

export function parseTodoMarkdown(markdown: string, fallbackStyle: DocStyle = 'en'): ParsedTodoDoc {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  let updatedAt = ''
  let currentSection: TodoSection = 'todo'
  let detectedStyle: DocStyle | null = null
  const items: TodoItem[] = []
  const usedIds = new Set<string>()

  for (const rawLine of lines) {
    const updMatch = rawLine.match(/(?:最后更新|Last updated)[：:]\s*(.+)$/i)
    if (updMatch) {
      updatedAt = updMatch[1].trim()
      if (rawLine.includes('最后更新')) detectedStyle = 'zh'
      else if (!detectedStyle) detectedStyle = 'en'
      continue
    }

    const sec = detectSection(rawLine)
    if (sec) {
      currentSection = sec
      if (/[\u4e00-\u9fff]/.test(rawLine)) detectedStyle = 'zh'
      else if (!detectedStyle) detectedStyle = 'en'
      continue
    }

    const subNoteMatch = rawLine.match(/^\s{2,}-\s+(?:📝\s*)?(?:(?:老板)?备注|note)[：:]\s*(.+)$/i)
    if (subNoteMatch && items.length > 0) {
      const prev = items[items.length - 1]
      const extra = subNoteMatch[1].trim()
      prev.note = prev.note ? `${prev.note}\n${extra}` : extra
      continue
    }

    const taskMatch = rawLine.match(/^\s*-\s+\[([ xX])\]\s+(.+)$/)
    if (taskMatch) {
      const checked = taskMatch[1].toLowerCase() === 'x'
      items.push(parseSingleItem(taskMatch[2], currentSection, checked, usedIds))
    }
  }

  const style: DocStyle = detectedStyle ?? (/[\u4e00-\u9fff]/.test(markdown) ? 'zh' : fallbackStyle)
  return { updatedAt, style, items }
}

export function formatNowLocal(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  const offMin = -date.getTimezoneOffset()
  const sign = offMin >= 0 ? '+' : '-'
  const absOff = Math.abs(offMin)
  const tz = `${sign}${pad(Math.floor(absOff / 60))}:${pad(absOff % 60)}`
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())} (${tz})`
}

export function formatShortTimestampLocal(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function serializeItem(item: TodoItem, style: DocStyle): string {
  const mark = item.checked || item.section === 'done' ? 'x' : ' '
  const parts: string[] = [`- [${mark}]`]
  if (item.timestamp.trim()) {
    parts.push(`\`[${item.timestamp.trim()}]\``)
  }

  const titleClean = item.title.replace(/\*\*/g, '').trim()
  let mainText = `**${titleClean}**`
  if (item.source.trim()) {
    mainText += style === 'zh' ? `（${item.source.trim()}）` : ` (${item.source.trim()})`
  }
  if (item.detail.trim()) {
    mainText += style === 'zh' ? `：${item.detail.trim()}` : `: ${item.detail.trim()}`
  }
  const bot = item.suggestedBot.trim()
  if (bot && /^[a-zA-Z0-9._-]+$/.test(bot)) {
    mainText += style === 'zh' ? ` · 建议交 \`${bot}\`` : ` · assign \`${bot}\``
  }
  parts.push(mainText)

  const extraLinks = item.links.filter(
    (l) => l.url.trim() && !item.title.includes(l.url.trim()) && !item.detail.includes(l.url.trim())
  )
  if (extraLinks.length > 0) {
    const linkText = extraLinks.map((l) => `[${(l.label || (style === 'zh' ? '链接' : 'Link')).trim()}](${l.url.trim()})`).join(' · ')
    parts.push(`→ ${linkText}`)
  }

  const outLines = [parts.join(' ')]
  if (item.note.trim()) {
    const notePrefix = style === 'zh' ? '  - 📝 老板备注：' : '  - 📝 Note: '
    for (const ln of item.note.trim().split('\n')) {
      const trimmed = ln.trim()
      if (trimmed) outLines.push(`${notePrefix}${trimmed}`)
    }
  }
  return outLines.join('\n')
}

export function serializeTodoMarkdown(
  items: TodoItem[],
  updatedAt: string = formatNowLocal(),
  style: DocStyle = 'en'
): string {
  const buckets: Record<TodoSection, TodoItem[]> = {
    urgent: [],
    todo: [],
    done: []
  }

  for (const item of items) {
    const target: TodoSection = item.checked || item.section === 'done' ? 'done' : item.section === 'urgent' ? 'urgent' : 'todo'
    buckets[target].push({ ...item, section: target, checked: target === 'done' })
  }

  const out: string[] =
    style === 'zh'
      ? [
          '# 工作待办台账（Agent Todos）',
          '',
          '> **维护约定**：由你的 Orca Bot 与「Agent Todos」插件共同增量维护。只合并新增与状态变更，**绝不覆盖你手工勾选 `[x]` 或填写的「备注」**；相同消息/MR/会议按来源链接去重。',
          '>',
          `> 最后更新：${updatedAt}`,
          ''
        ]
      : [
          '# Work Todo Ledger (Agent Todos)',
          '',
          '> **Convention**: Shared bidirectionally between your Orca bots and the Agent Todos sidebar plugin. Agents merge updates incrementally and never overwrite your checked `[x]` items or `📝 Note` lines.',
          '>',
          `> Last updated: ${updatedAt}`,
          ''
        ]

  for (const sec of ['urgent', 'todo', 'done'] as const) {
    out.push(HEADINGS[style][sec])
    out.push('')
    if (buckets[sec].length === 0) {
      out.push(style === 'zh' ? '<!-- 暂无条目 -->' : '<!-- No items -->')
    } else {
      for (const item of buckets[sec]) {
        out.push(serializeItem(item, style))
      }
    }
    out.push('')
  }

  return out.join('\n').trimEnd() + '\n'
}

export function styleFromLocale(locale: ResolvedLocale): DocStyle {
  return locale === 'zh-CN' ? 'zh' : 'en'
}
