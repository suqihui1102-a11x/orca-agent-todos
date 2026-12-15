import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ResolvedLocale, TodoItem, TodoLink, TodoSection } from './protocol'

export type DocStyle = 'zh' | 'en'

export interface ManagedSectionBlock {
  kind: 'managed'
  section: TodoSection
  headingLine: string
  preambleLines: string[]
  trailingLines: string[]
}

export interface CustomBlock {
  kind: 'custom'
  lines: string[]
}

export type DocBlock = ManagedSectionBlock | CustomBlock

export interface ParsedTodoDoc {
  updatedAt: string
  updatedAtLineIndex: number
  style: DocStyle
  items: TodoItem[]
  itemOriginBlock: Map<string, number>
  headerLines: string[]
  blocks: DocBlock[]
  hasManagedSections: boolean
  hasUnclosedFence: boolean
}

const DEFAULT_HEADINGS: Record<DocStyle, Record<TodoSection, string>> = {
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

function detectManagedSection(heading: string): TodoSection | null {
  const h = heading.trim()
  if (!/^##\s+/.test(h)) return null
  const low = h.toLowerCase()
  if (
    h.includes('🔴') ||
    h.includes('立即') ||
    h.includes('拍板') ||
    h.includes('紧急') ||
    /\b(urgent|needs reply|blockers?)\b/.test(low)
  ) {
    return 'urgent'
  }
  if (
    h.includes('🟢') ||
    h.includes('已结项') ||
    h.includes('已完成') ||
    h.includes('已忽略') ||
    /\b(done|completed|dismissed|finished)\b/.test(low)
  ) {
    return 'done'
  }
  if (
    h.includes('🟡') ||
    h.includes('待办') ||
    h.includes('委派') ||
    h.includes('建议') ||
    /\b(todo|todos|action items?|handoffs?|backlog)\b/.test(low)
  ) {
    return 'todo'
  }
  return null
}

/** 线性扫描 Markdown `[label](https://...)` 链接，支持 URL 内平衡括号且防 ReDoS */
export function scanMarkdownLinks(text: string): { label: string; url: string; start: number; end: number }[] {
  const out: { label: string; url: string; start: number; end: number }[] = []
  const len = text.length
  let i = 0
  while (i < len) {
    const openBracket = text.indexOf('[', i)
    if (openBracket < 0) break
    const closeBracket = text.indexOf(']', openBracket + 1)
    if (closeBracket < 0) break
    // 若中间嵌套了另一个 `[`，从内部 `[` 重新尝试，保持 O(n)
    const nested = text.indexOf('[', openBracket + 1)
    if (nested >= 0 && nested < closeBracket) {
      i = nested
      continue
    }
    if (closeBracket + 1 >= len || text[closeBracket + 1] !== '(') {
      i = closeBracket + 1
      continue
    }
    const urlStart = closeBracket + 2
    let j = urlStart
    let depth = 1
    let hasSpace = false
    while (j < len && depth > 0) {
      const ch = text[j]
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
        hasSpace = true
        break
      }
      if (ch === '(') depth++
      else if (ch === ')') depth--
      j++
    }
    if (!hasSpace && depth === 0) {
      const label = text.slice(openBracket + 1, closeBracket).trim()
      const url = text.slice(urlStart, j - 1).trim()
      if (label && /^https?:\/\//i.test(url)) {
        out.push({ label, url, start: openBracket, end: j })
        i = j
        continue
      }
    }
    i = closeBracket + 1
  }
  return out
}

/** 仅当 `→` 之后完全由链接与分隔符组成时，才剥离为尾部链接区，绝不截断正文 */
function extractLinksFromTail(line: string): { body: string; links: TodoLink[] } {
  const arrowIdx = line.lastIndexOf('→')
  if (arrowIdx < 0) return { body: line.trim(), links: [] }
  const tail = line.slice(arrowIdx + 1)
  const scanned = scanMarkdownLinks(tail)
  if (scanned.length === 0) return { body: line.trim(), links: [] }

  // 检查除链接外是否仅剩空白或常见连接符（· • , | /）
  let cursor = 0
  for (const l of scanned) {
    const gap = tail.slice(cursor, l.start)
    if (!/^[\s·•,|｜/]*$/.test(gap)) {
      return { body: line.trim(), links: [] }
    }
    cursor = l.end
  }
  const trailing = tail.slice(cursor)
  if (!/^[\s·•,|｜/]*$/.test(trailing)) {
    return { body: line.trim(), links: [] }
  }

  return {
    body: line.slice(0, arrowIdx).trim(),
    links: scanned.map((l) => ({ label: l.label, url: l.url }))
  }
}

function collectAllLinks(title: string, detail: string, tailLinks: TodoLink[]): TodoLink[] {
  const seen = new Set<string>()
  const out: TodoLink[] = []
  const push = (label: string, url: string) => {
    if (!seen.has(url)) {
      seen.add(url)
      out.push({ label, url })
    }
  }
  for (const l of tailLinks) push(l.label, l.url)
  for (const l of scanMarkdownLinks(title)) push(l.label, l.url)
  for (const l of scanMarkdownLinks(detail)) push(l.label, l.url)
  return out
}

/** 仅匹配带显式分隔符的约定委派标记，绝不误伤 `fix assignment` / `don't reassign Bob` */
function extractSuggestedBot(text: string): { cleaned: string; bot: string } {
  const quoted = text.match(/(?:\s+[·•|｜]\s+)(?:建议交|assign(?:\s+to)?|suggest(?:ed)?[：:]?)\s+`([^`]+)`\s*$/i)
  if (quoted && quoted.index !== undefined && quoted[1].trim()) {
    return { cleaned: text.slice(0, quoted.index).trim(), bot: quoted[1].trim() }
  }
  const plain = text.match(/(?:\s+[·•|｜]\s+)(?:建议交|assign(?:\s+to)?|suggest(?:ed)?[：:]?)\s+([a-zA-Z0-9._-]+)\s*$/i)
  if (plain && plain.index !== undefined && plain[1].trim()) {
    return { cleaned: text.slice(0, plain.index).trim(), bot: plain[1].trim() }
  }
  return { cleaned: text, bot: '' }
}

export function computeItemRev(item: Omit<TodoItem, 'id' | 'rev'>): string {
  const payload = JSON.stringify([
    item.section,
    item.checked,
    item.timestamp,
    item.title,
    item.source,
    item.detail,
    item.suggestedBot,
    item.links,
    item.note
  ])
  return createHash('sha1').update(payload).digest('hex').slice(0, 12)
}

function makeStableId(seed: string, seedCounts: Map<string, number>): string {
  const base = createHash('sha1').update(seed).digest('hex').slice(0, 10)
  const count = (seedCounts.get(base) ?? 0) + 1
  seedCounts.set(base, count)
  return count === 1 ? `td_${base}` : `td_${base}_${count}`
}

function parseSingleItem(
  rawLine: string,
  section: TodoSection,
  checked: boolean,
  seedCounts: Map<string, number>
): TodoItem {
  let work = rawLine.trim()
  let note = ''

  const inlineNoteMatch = work.match(/\s+[|｜]\s+(?:📝\s*)?(?:(?:老板)?备注|note)[：:]\s*(.+)$/i)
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

  const allLinks = collectAllLinks(title, detail, tailLinks)
  // 以真实 checkbox 状态为准：若在 Done 分区被手工改为 `[ ]`，不静默覆写回 done
  const effectiveSection: TodoSection = checked ? 'done' : section === 'done' ? 'todo' : section
  // 种子包含完整首行详情与建议 Bot，确保同名不同内容任务移动分组后 ID 不互换
  const seed = `${tailLinks[0]?.url || ''}|${title}|${timestamp}|${source}|${detail}|${suggestedBot}`
  const id = makeStableId(seed, seedCounts)

  const base: Omit<TodoItem, 'id' | 'rev'> = {
    section: effectiveSection,
    checked,
    timestamp,
    title: title || '(Untitled)',
    source,
    detail,
    suggestedBot,
    links: allLinks,
    note
  }

  return {
    id,
    rev: computeItemRev(base),
    ...base
  }
}

function finalizeItemRev(item: TodoItem): void {
  item.rev = computeItemRev({
    section: item.section,
    checked: item.checked,
    timestamp: item.timestamp,
    title: item.title,
    source: item.source,
    detail: item.detail,
    suggestedBot: item.suggestedBot,
    links: item.links,
    note: item.note
  })
}

export function parseTodoMarkdown(markdown: string, fallbackStyle: DocStyle = 'en'): ParsedTodoDoc {
  const cleanMd = markdown.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const lines = cleanMd.split('\n')

  let updatedAt = ''
  let updatedAtLineIndex = -1
  let detectedStyle: DocStyle | null = null
  const items: TodoItem[] = []
  const itemOriginBlock = new Map<string, number>()
  const seedCounts = new Map<string, number>()

  const headerLines: string[] = []
  const blocks: DocBlock[] = []
  let activeBlock: DocBlock | null = null
  let activeBlockIndex = -1
  let seenAnyH2 = false
  let hasManagedSections = false
  let currentManagedSawTask = false
  let inManagedFlatFallback = false

  // 代码围栏状态追踪（支持 ``` 与 ~~~，至少 3 个字符）
  let fenceChar = ''
  let fenceLen = 0
  let lastManagedItem: TodoItem | null = null

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/)
    if (fenceMatch) {
      const ch = fenceMatch[1][0]
      const flen = fenceMatch[1].length
      if (!fenceChar) {
        fenceChar = ch
        fenceLen = flen
      } else if (ch === fenceChar && flen >= fenceLen && trimmed === ch.repeat(flen)) {
        fenceChar = ''
        fenceLen = 0
      }
      lastManagedItem = null
      if (!seenAnyH2) headerLines.push(rawLine)
      else if (activeBlock?.kind === 'custom') activeBlock.lines.push(rawLine)
      else if (activeBlock?.kind === 'managed') {
        if (currentManagedSawTask) activeBlock.trailingLines.push(rawLine)
        else activeBlock.preambleLines.push(rawLine)
      }
      continue
    }

    if (fenceChar) {
      if (!seenAnyH2) headerLines.push(rawLine)
      else if (activeBlock?.kind === 'custom') activeBlock.lines.push(rawLine)
      else if (activeBlock?.kind === 'managed') {
        if (currentManagedSawTask) activeBlock.trailingLines.push(rawLine)
        else activeBlock.preambleLines.push(rawLine)
      }
      continue
    }

    // 仅在文档头部（首个 ## 分区之前且不在围栏内）的引用行解析更新时间，并记录行号避免误改代码示例
    if (!seenAnyH2) {
      const updMatch = rawLine.match(/^\s*>\s*(?:最后更新|Last updated)[：:]\s*(.+)$/i)
      if (updMatch) {
        updatedAt = updMatch[1].trim()
        updatedAtLineIndex = headerLines.length
        if (rawLine.includes('最后更新')) detectedStyle = 'zh'
        else if (!detectedStyle) detectedStyle = 'en'
        headerLines.push(rawLine)
        continue
      }
    }

    // H2 分区标题
    if (/^##\s+/.test(trimmed)) {
      seenAnyH2 = true
      lastManagedItem = null
      currentManagedSawTask = false
      const mapped = detectManagedSection(trimmed)
      if (mapped) {
        hasManagedSections = true
        if (/[\u4e00-\u9fff]/.test(trimmed)) detectedStyle = 'zh'
        else if (!detectedStyle) detectedStyle = 'en'
        activeBlock = {
          kind: 'managed',
          section: mapped,
          headingLine: rawLine,
          preambleLines: [],
          trailingLines: []
        }
        activeBlockIndex = blocks.length
        blocks.push(activeBlock)
      } else {
        activeBlock = {
          kind: 'custom',
          lines: [rawLine]
        }
        activeBlockIndex = blocks.length
        blocks.push(activeBlock)
      }
      continue
    }

    // 自定义分区原样保留，不把其中的列表当成托管任务篡改
    if (activeBlock?.kind === 'custom') {
      activeBlock.lines.push(rawLine)
      continue
    }

    // 托管任务续行备注与多行详情续行（允许与父任务间隔单个/多个空行，符合 Markdown 宽松列表规范）
    if (lastManagedItem) {
      const subNoteMatch = rawLine.match(/^\s{2,}-\s+(?:📝\s*)?(?:(?:老板)?备注|note)[：:]\s*(.+)$/i)
      if (subNoteMatch) {
        const extra = subNoteMatch[1].trim()
        lastManagedItem.note = lastManagedItem.note ? `${lastManagedItem.note}\n${extra}` : extra
        finalizeItemRev(lastManagedItem)
        continue
      }
      const subDetailMatch = rawLine.match(/^\s{2,}>\s?(.*)$/)
      if (subDetailMatch) {
        const extra = subDetailMatch[1]
        lastManagedItem.detail = lastManagedItem.detail ? `${lastManagedItem.detail}\n${extra}` : extra
        lastManagedItem.links = collectAllLinks(lastManagedItem.title, lastManagedItem.detail, lastManagedItem.links)
        finalizeItemRev(lastManagedItem)
        continue
      }
    }

    // 托管任务行
    const taskMatch = rawLine.match(/^\s*-\s+\[([ xX])\]\s+(.+)$/)
    if (taskMatch && (activeBlock?.kind === 'managed' || !seenAnyH2)) {
      const checked = taskMatch[1].toLowerCase() === 'x'
      const sec: TodoSection = activeBlock?.kind === 'managed' ? activeBlock.section : 'todo'
      if (!seenAnyH2) inManagedFlatFallback = true
      const parsedItem = parseSingleItem(taskMatch[2], sec, checked, seedCounts)
      items.push(parsedItem)
      if (activeBlock?.kind === 'managed' && activeBlockIndex >= 0) {
        itemOriginBlock.set(parsedItem.id, activeBlockIndex)
      }
      lastManagedItem = parsedItem
      currentManagedSawTask = true
      continue
    }

    // 占位注释忽略（序列化时按需重新生成）
    if (/^\s*<!--\s*(?:暂无条目|No items)\s*-->\s*$/i.test(rawLine)) {
      lastManagedItem = null
      continue
    }

    // 托管任务后的空行不切断与后续缩进备注的关联，也不当作尾部普通正文堆积
    if (trimmed === '' && lastManagedItem) {
      continue
    }

    lastManagedItem = null
    if (!seenAnyH2) {
      if (!inManagedFlatFallback || trimmed !== '') headerLines.push(rawLine)
    } else if (activeBlock?.kind === 'managed') {
      if (currentManagedSawTask) activeBlock.trailingLines.push(rawLine)
      else activeBlock.preambleLines.push(rawLine)
    }
  }

  const style: DocStyle = detectedStyle ?? (/[\u4e00-\u9fff]/.test(cleanMd) ? 'zh' : fallbackStyle)
  return {
    updatedAt,
    updatedAtLineIndex,
    style,
    items,
    itemOriginBlock,
    headerLines,
    blocks,
    hasManagedSections,
    hasUnclosedFence: Boolean(fenceChar)
  }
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

function sanitizeSingleLine(s: string): string {
  return s.replace(/\r\n?/g, '\n').replace(/\n+/g, ' ').trim()
}

function serializeItem(item: TodoItem, style: DocStyle): string {
  const mark = item.checked ? 'x' : ' '
  const parts: string[] = [`- [${mark}]`]
  const ts = sanitizeSingleLine(item.timestamp)
  if (ts) {
    parts.push(`\`[${ts}]\``)
  }

  const titleClean = sanitizeSingleLine(item.title).replace(/\*\*/g, '').trim() || '(Untitled)'
  const sourceClean = sanitizeSingleLine(item.source).replace(/[（）()]/g, '')
  const detailLines = (item.detail || '').replace(/\r\n?/g, '\n').split('\n')
  const detailFirst = detailLines[0].trim()
  const detailRest = detailLines.slice(1)

  let mainText = `**${titleClean}**`
  if (sourceClean) {
    mainText += style === 'zh' ? `（${sourceClean}）` : ` (${sourceClean})`
  }
  if (detailFirst) {
    mainText += style === 'zh' ? `：${detailFirst}` : `: ${detailFirst}`
  }

  const bot = sanitizeSingleLine(item.suggestedBot).replace(/`/g, '')
  if (bot) {
    mainText += style === 'zh' ? ` · 建议交 \`${bot}\`` : ` · assign \`${bot}\``
  }
  parts.push(mainText)

  // 基于实际已解析出的内联链接 URL 集合精确去重（避免子串误判）
  const inlineUrls = new Set([
    ...scanMarkdownLinks(titleClean).map((l) => l.url),
    ...scanMarkdownLinks(item.detail || '').map((l) => l.url)
  ])
  const extraLinks = item.links.filter((l) => /^https?:\/\//i.test(l.url.trim()) && !inlineUrls.has(l.url.trim()))
  if (extraLinks.length > 0) {
    const linkText = extraLinks
      .map((l) => `[${sanitizeSingleLine(l.label || (style === 'zh' ? '链接' : 'Link')).replace(/[\[\]]/g, '')}](${l.url.trim()})`)
      .join(' · ')
    parts.push(`→ ${linkText}`)
  }

  const outLines = [parts.join(' ')]

  // 多行详情使用可逆缩进引用续行，既不破坏 Markdown 渲染也不可能伪造新任务/标题
  for (const dl of detailRest) {
    outLines.push(`  > ${dl}`)
  }

  if (item.note.trim()) {
    const notePrefix = style === 'zh' ? '  - 📝 老板备注：' : '  - 📝 Note: '
    for (const ln of item.note.replace(/\r\n?/g, '\n').split('\n')) {
      const trimmed = ln.trim()
      if (trimmed) outLines.push(`${notePrefix}${trimmed}`)
    }
  }
  return outLines.join('\n')
}

function trimBlankEdges(lines: string[]): string[] {
  let start = 0
  let end = lines.length
  while (start < end && lines[start].trim() === '') start++
  while (end > start && lines[end - 1].trim() === '') end--
  return lines.slice(start, end)
}

function updateHeaderTimestamp(
  headerLines: string[],
  updatedAt: string,
  style: DocStyle,
  updatedAtLineIndex = -1
): string[] {
  const next = headerLines.slice()
  // 仅替换解析阶段确认（且不在代码围栏内）的时间戳行，绝不误改头部代码示例
  if (updatedAtLineIndex >= 0 && updatedAtLineIndex < next.length) {
    next[updatedAtLineIndex] = style === 'zh' ? `> 最后更新：${updatedAt}` : `> Last updated: ${updatedAt}`
  }
  const cleaned = trimBlankEdges(next)
  if (cleaned.length === 0) {
    return style === 'zh'
      ? [
          '# 工作待办台账（Agent Todos）',
          '',
          '> **维护约定**：由你的 Orca Bot 与「Agent Todos」插件共同增量维护。只合并新增与状态变更，**绝不覆盖你手工勾选 `[x]` 或填写的「备注」**。',
          '>',
          `> 最后更新：${updatedAt}`
        ]
      : [
          '# Work Todo Ledger (Agent Todos)',
          '',
          '> **Convention**: Shared bidirectionally between your Orca bots and the Agent Todos sidebar plugin. Agents merge updates incrementally and never overwrite your checked `[x]` items or `📝 Note` lines.',
          '>',
          `> Last updated: ${updatedAt}`
        ]
  }
  return cleaned
}

export function serializeTodoMarkdownDetailed(
  items: TodoItem[],
  updatedAt: string = formatNowLocal(),
  style: DocStyle = 'en',
  existingDoc?: ParsedTodoDoc
): { markdown: string; emittedIds: string[] } {
  // 按原始托管块索引独立分桶，完整保留同名同类型分区（如 ## Todo: Team A 与 ## Todo: Team B）的标题与各自任务归属
  const blockBuckets = new Map<number, TodoItem[]>()
  const firstBlockForSection = new Map<TodoSection, number>()
  if (existingDoc) {
    existingDoc.blocks.forEach((b, idx) => {
      if (b.kind === 'managed') {
        blockBuckets.set(idx, [])
        if (!firstBlockForSection.has(b.section)) firstBlockForSection.set(b.section, idx)
      }
    })
  }

  const fallbackBuckets: Record<TodoSection, TodoItem[]> = {
    urgent: [],
    todo: [],
    done: []
  }

  for (const item of items) {
    // 严格以 checked 为准，未勾选条目绝不静默标为完成
    const targetSec: TodoSection = item.checked ? 'done' : item.section === 'urgent' ? 'urgent' : 'todo'
    const normalized: TodoItem = { ...item, section: targetSec, checked: targetSec === 'done' }
    const origIdx = existingDoc?.itemOriginBlock.get(item.id)
    if (origIdx !== undefined) {
      const origBlock = existingDoc?.blocks[origIdx]
      if (origBlock?.kind === 'managed' && origBlock.section === targetSec) {
        blockBuckets.get(origIdx)!.push(normalized)
        continue
      }
    }
    const primaryIdx = firstBlockForSection.get(targetSec)
    if (primaryIdx !== undefined) {
      blockBuckets.get(primaryIdx)!.push(normalized)
    } else {
      fallbackBuckets[targetSec].push(normalized)
    }
  }

  const out: string[] = []
  const emittedIds: string[] = []
  const header = updateHeaderTimestamp(
    existingDoc?.headerLines ?? [],
    updatedAt,
    style,
    existingDoc?.updatedAtLineIndex ?? -1
  )
  out.push(...header, '')

  const emittedSections = new Set<TodoSection>()

  const renderManagedBlock = (
    sec: TodoSection,
    headingLine: string,
    preamble: string[],
    trailing: string[],
    list: TodoItem[]
  ) => {
    out.push(headingLine, '')
    const pre = trimBlankEdges(preamble)
    if (pre.length > 0) out.push(...pre, '')
    if (list.length === 0) {
      out.push(style === 'zh' ? '<!-- 暂无条目 -->' : '<!-- No items -->')
    } else {
      for (const item of list) {
        out.push(serializeItem(item, style))
        emittedIds.push(item.id)
      }
    }
    const post = trimBlankEdges(trailing)
    if (post.length > 0) out.push('', ...post)
    out.push('')
    emittedSections.add(sec)
  }

  if (existingDoc && existingDoc.blocks.length > 0) {
    existingDoc.blocks.forEach((block, idx) => {
      if (block.kind === 'custom') {
        const preserved = trimBlankEdges(block.lines)
        if (preserved.length > 0) out.push(...preserved, '')
      } else {
        renderManagedBlock(
          block.section,
          block.headingLine,
          block.preambleLines,
          block.trailingLines,
          blockBuckets.get(idx) ?? []
        )
      }
    })
  }

  // 补齐缺失的标准分区
  for (const sec of ['urgent', 'todo', 'done'] as const) {
    if (!emittedSections.has(sec)) {
      if (!existingDoc || existingDoc.blocks.length === 0 || fallbackBuckets[sec].length > 0 || existingDoc.hasManagedSections) {
        renderManagedBlock(sec, DEFAULT_HEADINGS[style][sec], [], [], fallbackBuckets[sec])
      }
    }
  }

  return { markdown: out.join('\n').trimEnd() + '\n', emittedIds }
}

export function serializeTodoMarkdown(
  items: TodoItem[],
  updatedAt: string = formatNowLocal(),
  style: DocStyle = 'en',
  existingDoc?: ParsedTodoDoc
): string {
  return serializeTodoMarkdownDetailed(items, updatedAt, style, existingDoc).markdown
}

export function styleFromLocale(locale: ResolvedLocale): DocStyle {
  return locale === 'zh-CN' ? 'zh' : 'en'
}
