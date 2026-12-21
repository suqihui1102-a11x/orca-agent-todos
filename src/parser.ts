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
  itemOriginHeading: Map<string, string>
  itemOriginalRev: Map<string, string>
  itemOriginalSnapshot: Map<string, TodoItem>
  itemRawLines: Map<string, string[]>
  itemExtraSubLines: Map<string, string[]>
  headerLines: string[]
  blocks: DocBlock[]
  hasManagedSections: boolean
  hasUnclosedFence: boolean
}

const DEFAULT_HEADINGS: Record<DocStyle, Record<TodoSection, string>> = {
  zh: {
    urgent: '## 🔴 需立即回复 / 拍板',
    doing: '## 🔵 进行中 / 跟进中',
    todo: '## 🟡 待办与建议委派',
    done: '## 🟢 近期已结项 / 已忽略'
  },
  en: {
    urgent: '## 🔴 Urgent / Needs Reply',
    doing: '## 🔵 In Progress',
    todo: '## 🟡 Todo & Suggested Handoffs',
    done: '## 🟢 Completed / Dismissed'
  }
}

const INLINE_NOTE_RE = /\s+[|｜]\s+(?:📝\s*)?(?:(?:老板)?备注|note)[：:]\s*(.+)$/i
const SUB_NOTE_RE = /^\s{2,}-\s+(?:📝\s*)?(?:(?:老板)?备注|note)[：:]\s*(.+)$/i
const SUB_DETAIL_RE = /^\s{2,}>\s?(.*)$/
const INDENTED_SUBLINE_RE = /^\s{2,}\S/
const TASK_LINE_RE = /^\s*-\s+\[([ xX])\]\s+(.+)$/
const PLACEHOLDER_RE = /^\s*<!--\s*(?:暂无条目|No items)\s*-->\s*$/i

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
    h.includes('🔵') ||
    h.includes('进行中') ||
    h.includes('跟进中') ||
    h.includes('处理中') ||
    /^##\s+(?:[^\w\s]+\s*)?(?:in[\s-]?progress|doing|wip|waiting(?:\s+on)?)(?:\s*[/·|｜:：-].*|\s*)$/i.test(h)
  ) {
    return 'doing'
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

const MAX_LINK_URL_SCAN = 4_096

/** 严格单趟 O(n) 扫描 Markdown `[label](https://...)` 链接，支持 URL 内平衡括号且免疫连续 `[` 二次退化 */
export function scanMarkdownLinks(text: string): { label: string; url: string; start: number; end: number }[] {
  const out: { label: string; url: string; start: number; end: number }[] = []
  const len = text.length
  let lastOpen = -1
  let i = 0
  while (i < len) {
    const ch = text[i]
    if (ch === '\\' && lastOpen >= 0 && /[\\[\]]/.test(text[i + 1])) {
      i += 2
      continue
    }
    if (ch === '[') {
      lastOpen = i
      i++
      continue
    }
    if (ch === ']' && lastOpen >= 0 && i + 1 < len && text[i + 1] === '(') {
      const urlStart = i + 2
      const scanCap = Math.min(len, urlStart + MAX_LINK_URL_SCAN)
      let j = urlStart
      let depth = 1
      let hasSpace = false
      while (j < scanCap && depth > 0) {
        const c = text[j]
        if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
          hasSpace = true
          break
        }
        if (c === '(') depth++
        else if (c === ')') depth--
        j++
      }
      if (!hasSpace && depth === 0) {
        const label = text.slice(lastOpen + 1, i).replace(/\\([\\[\]])/g, '$1').trim()
        const url = text.slice(urlStart, j - 1).trim()
        if (label && /^https?:\/\//i.test(url)) {
          out.push({ label, url, start: lastOpen, end: j })
          lastOpen = -1
          i = j
          continue
        }
      }
      lastOpen = -1
      i++
      continue
    }
    if (ch === ']') {
      lastOpen = -1
    }
    i++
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

/** 解析平衡括号来源标签，如 `(Ops (CN))` 或 `（项目群（研发））`，绝不截断嵌套括号 */
function extractBalancedSource(text: string): { source: string; rest: string } {
  const open = text[0]
  if (open !== '(' && open !== '（') return { source: '', rest: text }
  const close = open === '(' ? ')' : '）'
  let depth = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === open) depth++
    else if (ch === close) {
      depth--
      if (depth === 0) {
        return {
          source: text.slice(1, i).trim(),
          rest: text.slice(i + 1).trim()
        }
      }
    }
  }
  return { source: '', rest: text }
}

export function computeItemRev(item: Omit<TodoItem, 'id' | 'rev'>, originHeading = '', extraSubLines: string[] = []): string {
  const payload = JSON.stringify([
    originHeading,
    item.section,
    item.checked,
    item.timestamp,
    item.title,
    item.source,
    item.detail,
    item.suggestedBot,
    item.links,
    item.attachmentLinks ?? [],
    item.note,
    ...(extraSubLines.length ? [extraSubLines] : [])
  ])
  return createHash('sha1').update(payload).digest('hex').slice(0, 12)
}

function makeStableId(seed: string, seedCounts: Map<string, number>): string {
  const base = createHash('sha1').update(seed).digest('hex').slice(0, 10)
  const count = (seedCounts.get(base) ?? 0) + 1
  seedCounts.set(base, count)
  return count === 1 ? `td_${base}` : `td_${base}_${count}`
}

interface PendingItemDraft {
  id: string
  section: TodoSection
  checked: boolean
  timestamp: string
  title: string
  source: string
  detailLines: string[]
  suggestedBot: string
  tailLinks: TodoLink[]
  noteLines: string[]
  originBlockIndex: number
  originHeading: string
  rawLines: string[]
  extraSubLines: string[]
  trailingBlankCount: number
}

function parseItemHead(
  rawLine: string,
  lineContent: string,
  section: TodoSection,
  checked: boolean,
  originBlockIndex: number,
  originHeading: string,
  seedCounts: Map<string, number>
): PendingItemDraft {
  let work = lineContent.trim()
  const noteLines: string[] = []

  let timestamp = ''
  const tsMatch = work.match(/^`?\[([^\]]+)\]`?(?!\()\s*/)
  if (tsMatch) {
    timestamp = tsMatch[1].trim()
    work = work.slice(tsMatch[0].length).trim()
  }

  // 先取出加粗标题和平衡的来源，内部的 | Note: 属于原文。末尾三个星号中的第一个属于标题。
  const boldMatch = work.match(/^\*\*((?:\\\*\\\*|(?!\\\*\\\*|\*\*).)+\*?|\*)\*\*(.*)$/)
  let title = ''
  let source = ''
  let detailFirst = ''
  if (boldMatch) {
    title = boldMatch[1].replace(/\\\*\\\*/g, '**').trim()
    const extracted = extractBalancedSource(boldMatch[2].trim())
    source = extracted.source
    work = ' ' + extracted.rest
  }

  const inlineNoteMatch = work.match(INLINE_NOTE_RE)
  if (inlineNoteMatch && inlineNoteMatch.index !== undefined) {
    noteLines.push(inlineNoteMatch[1].trim())
    work = work.slice(0, inlineNoteMatch.index)
  }

  const { body: beforeLinks, links: tailLinks } = extractLinksFromTail(work)
  const { cleaned, bot: suggestedBot } = extractSuggestedBot(boldMatch ? ' ' + beforeLinks : beforeLinks)
  const rest = cleaned.trim()
  if (boldMatch) {
    detailFirst = rest.replace(/^[：:]\s*/, '').trim()
  } else {
    const colonIdx = rest.search(/[：:]/)
    if (colonIdx > 0 && colonIdx <= 56 && !rest.slice(0, colonIdx).includes('http')) {
      title = rest.slice(0, colonIdx).trim()
      detailFirst = rest.slice(colonIdx + 1).trim()
    } else {
      title = rest.trim()
      detailFirst = ''
    }
  }

  // 以真实 checkbox 状态为准：若在 Done 分区被手工改为 `[ ]`，不静默覆写回 done
  const effectiveSection: TodoSection = checked ? 'done' : section === 'done' ? 'todo' : section
  const seed = `${tailLinks[0]?.url || ''}|${title}|${timestamp}|${source}|${detailFirst}|${suggestedBot}`
  const id = makeStableId(seed, seedCounts)

  return {
    id,
    section: effectiveSection,
    checked,
    timestamp,
    title: title || '(Untitled)',
    source,
    detailLines: detailFirst ? [detailFirst] : [],
    suggestedBot,
    tailLinks,
    noteLines,
    originBlockIndex,
    originHeading,
    rawLines: [rawLine],
    extraSubLines: [],
    trailingBlankCount: 0
  }
}

export function parseTodoMarkdown(markdown: string, fallbackStyle: DocStyle = 'en'): ParsedTodoDoc {
  const cleanMd = markdown.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const lines = cleanMd.split('\n')

  let updatedAt = ''
  let updatedAtLineIndex = -1
  let detectedStyle: DocStyle | null = null
  const items: TodoItem[] = []
  const itemOriginBlock = new Map<string, number>()
  const itemOriginHeading = new Map<string, string>()
  const itemOriginalRev = new Map<string, string>()
  const itemOriginalSnapshot = new Map<string, TodoItem>()
  const itemRawLines = new Map<string, string[]>()
  const itemExtraSubLines = new Map<string, string[]>()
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
  let pending: PendingItemDraft | null = null

  /** 延迟在单条任务完整读完后一次性汇总链接与 rev，消除长多行详情的 O(L^2) 平方开销 */
  const flushPending = () => {
    if (!pending) return
    const d = pending
    pending = null
    // 剔除任务末尾游离空行，仅保留任务本体及紧邻/宽松附属子行
    if (d.trailingBlankCount > 0) {
      d.rawLines.splice(d.rawLines.length - d.trailingBlankCount, d.trailingBlankCount)
    }
    const detail = d.detailLines.join('\n')
    const note = d.noteLines.join('\n')
    const attachmentLinks = d.tailLinks.map((l) => ({ label: l.label, url: l.url }))
    const allLinks = collectAllLinks(d.title, detail, attachmentLinks)
    const base: Omit<TodoItem, 'id' | 'rev'> = {
      section: d.section,
      checked: d.checked,
      timestamp: d.timestamp,
      title: d.title,
      source: d.source,
      detail,
      suggestedBot: d.suggestedBot,
      links: allLinks,
      attachmentLinks,
      note
    }
    // rev 绑定来源分区标题（如 ## Todo: Team A vs Team B），杜绝同内容跨分区误删
    const rev = computeItemRev(base, d.originHeading, d.extraSubLines)
    const item: TodoItem = { id: d.id, rev, ...base }
    items.push(item)
    if (d.originBlockIndex >= 0) {
      itemOriginBlock.set(d.id, d.originBlockIndex)
    }
    itemOriginHeading.set(d.id, d.originHeading)
    itemOriginalRev.set(d.id, rev)
    // 保存字段独立快照，避免调用方原地修改 item 属性绕过变更检测，同时序列化比对零 SHA-1 开销
    itemOriginalSnapshot.set(d.id, {
      ...item,
      links: allLinks.map((l) => ({ ...l })),
      attachmentLinks: attachmentLinks.map((l) => ({ ...l }))
    })
    itemRawLines.set(d.id, d.rawLines)
    if (d.extraSubLines.length > 0) {
      itemExtraSubLines.set(d.id, d.extraSubLines)
    }
  }

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/)
    if (fenceMatch) {
      flushPending()
      const ch = fenceMatch[1][0]
      const flen = fenceMatch[1].length
      if (!fenceChar) {
        fenceChar = ch
        fenceLen = flen
      } else if (ch === fenceChar && flen >= fenceLen && trimmed === ch.repeat(flen)) {
        fenceChar = ''
        fenceLen = 0
      }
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

    // 仅在文档头部（首个 ## 之前且不在围栏内）的引用行解析更新时间，并记录精确行号
    if (!seenAnyH2) {
      const updMatch = rawLine.match(/^\s*>\s*(?:最后更新|Last updated)[：:]\s*(.+)$/i)
      if (updMatch) {
        flushPending()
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
      flushPending()
      seenAnyH2 = true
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

    // 自定义分区原样保留，不篡改其中的任何列表或内容
    if (activeBlock?.kind === 'custom') {
      activeBlock.lines.push(rawLine)
      continue
    }

    // 托管任务附属行（备注、多行详情续行、以及其他缩进子说明如 `  - team: Alpha`）
    if (pending) {
      const subNoteMatch = rawLine.match(SUB_NOTE_RE)
      if (subNoteMatch) {
        pending.noteLines.push(subNoteMatch[1].trim())
        pending.rawLines.push(rawLine)
        pending.trailingBlankCount = 0
        continue
      }
      const subDetailMatch = rawLine.match(SUB_DETAIL_RE)
      if (subDetailMatch) {
        pending.detailLines.push(subDetailMatch[1])
        pending.rawLines.push(rawLine)
        pending.trailingBlankCount = 0
        continue
      }
      // 保留紧跟在任务下的其他缩进子行（如 `  - team: Alpha`），避免写回时漂移到别的任务下方
      if (INDENTED_SUBLINE_RE.test(rawLine) && !TASK_LINE_RE.test(rawLine)) {
        pending.rawLines.push(rawLine)
        pending.extraSubLines.push(rawLine)
        pending.trailingBlankCount = 0
        continue
      }
      // 空行不立刻切断当前任务（允许宽松列表空行后跟缩进备注）
      if (trimmed === '') {
        pending.rawLines.push(rawLine)
        pending.trailingBlankCount++
        continue
      }
    }

    // 托管任务行
    const taskMatch = rawLine.match(TASK_LINE_RE)
    if (taskMatch && (activeBlock?.kind === 'managed' || !seenAnyH2)) {
      flushPending()
      const checked = taskMatch[1].toLowerCase() === 'x'
      const sec: TodoSection = activeBlock?.kind === 'managed' ? activeBlock.section : 'todo'
      const originHeading = activeBlock?.kind === 'managed' ? activeBlock.headingLine.trim() : ''
      if (!seenAnyH2) inManagedFlatFallback = true
      pending = parseItemHead(
        rawLine,
        taskMatch[2],
        sec,
        checked,
        activeBlock?.kind === 'managed' ? activeBlockIndex : -1,
        originHeading,
        seedCounts
      )
      currentManagedSawTask = true
      continue
    }

    // 占位注释忽略（序列化时按需重新生成）
    if (PLACEHOLDER_RE.test(rawLine)) {
      flushPending()
      continue
    }

    flushPending()
    if (!seenAnyH2) {
      if (!inManagedFlatFallback || trimmed !== '') headerLines.push(rawLine)
    } else if (activeBlock?.kind === 'managed') {
      if (currentManagedSawTask) activeBlock.trailingLines.push(rawLine)
      else activeBlock.preambleLines.push(rawLine)
    }
  }

  flushPending()

  const style: DocStyle = detectedStyle ?? (/[\u4e00-\u9fff]/.test(cleanMd) ? 'zh' : fallbackStyle)
  return {
    updatedAt,
    updatedAtLineIndex,
    style,
    items,
    itemOriginBlock,
    itemOriginHeading,
    itemOriginalRev,
    itemOriginalSnapshot,
    itemRawLines,
    itemExtraSubLines,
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

function serializeItem(item: TodoItem, style: DocStyle, extraSubLines?: string[]): string {
  const mark = item.checked ? 'x' : ' '
  const parts: string[] = [`- [${mark}]`]
  const ts = sanitizeSingleLine(item.timestamp)
  if (ts) {
    parts.push(`\`[${ts}]\``)
  }

  // 转义标题中的 `**` 为 `\*\*`，保持 CommonMark 渲染与无损反解
  const titleClean = sanitizeSingleLine(item.title).replace(/\*\*/g, '\\*\\*').trim() || '(Untitled)'
  const sourceClean = sanitizeSingleLine(item.source)
  const detailLines = (item.detail || '').replace(/\r\n?/g, '\n').split('\n')
  let detailFirst = detailLines[0].trim()
  let detailRest = detailLines.slice(1)

  // 若首行详情含行内备注分隔语法、建议 Bot 语法或尾部 `→ [link](url)` 易触发误拆，安全下沉为可逆 `  > ` 续行
  if (
    detailFirst &&
    (INLINE_NOTE_RE.test(` ${detailFirst}`) ||
      extractSuggestedBot(` ${detailFirst}`).bot !== '' ||
      extractLinksFromTail(detailFirst).links.length > 0)
  ) {
    detailRest = [detailFirst, ...detailRest]
    detailFirst = ''
  }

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

  // 优先基于独立附件 attachmentLinks 序列化，并精确排除正文已有的内联 URL（避免旧内联链接被残留在末尾）
  const inlineUrls = new Set([
    ...scanMarkdownLinks(item.title).map((l) => l.url),
    ...scanMarkdownLinks(item.detail || '').map((l) => l.url)
  ])
  const candidateAttachments = item.attachmentLinks !== undefined ? item.attachmentLinks : item.links
  const extraLinks = candidateAttachments.filter((l) => /^https?:\/\//i.test(l.url.trim()) && !inlineUrls.has(l.url.trim()))
  if (extraLinks.length > 0) {
    const linkText = extraLinks
      .map((l) => `[${sanitizeSingleLine(l.label || (style === 'zh' ? '链接' : 'Link')).replace(/[\\[\]]/g, '\\$&')}](${l.url.trim()})`)
      .join(' · ')
    parts.push(`→ ${linkText}`)
  }

  const outLines = [parts.join(' ')]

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

  if (extraSubLines && extraSubLines.length > 0) {
    for (const sub of extraSubLines) {
      outLines.push(sub)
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
  const blockBuckets = new Map<number, { item: TodoItem; unchanged: boolean }[]>()
  const firstBlockForSection = new Map<TodoSection, number>()
  if (existingDoc) {
    existingDoc.blocks.forEach((b, idx) => {
      if (b.kind === 'managed') {
        blockBuckets.set(idx, [])
        if (!firstBlockForSection.has(b.section)) firstBlockForSection.set(b.section, idx)
      }
    })
  }

  const fallbackBuckets: Record<TodoSection, { item: TodoItem; unchanged: boolean }[]> = {
    urgent: [],
    doing: [],
    todo: [],
    done: []
  }

  for (const item of items) {
    const targetSec: TodoSection = item.checked
      ? 'done'
      : item.section === 'urgent'
        ? 'urgent'
        : item.section === 'doing'
          ? 'doing'
          : 'todo'
    const normalized: TodoItem = { ...item, section: targetSec, checked: targetSec === 'done' }
    const origIdx = existingDoc?.itemOriginBlock.get(item.id)
    const origSnap = existingDoc?.itemOriginalSnapshot.get(item.id)
    // 零哈希字段级比对：既免疫原地修改对象，又避免 5,000 条场景计算无谓 SHA-1
    const origAtt = origSnap?.attachmentLinks ?? []
    const normAtt = normalized.attachmentLinks ?? normalized.links
    const unchanged =
      origSnap !== undefined &&
      existingDoc?.itemRawLines.has(item.id) === true &&
      origSnap.section === normalized.section &&
      origSnap.checked === normalized.checked &&
      origSnap.timestamp === normalized.timestamp &&
      origSnap.title === normalized.title &&
      origSnap.source === normalized.source &&
      origSnap.detail === normalized.detail &&
      origSnap.suggestedBot === normalized.suggestedBot &&
      origSnap.note === normalized.note &&
      origAtt.length === normAtt.length &&
      origAtt.every((l, idx) => l.label === normAtt[idx]?.label && l.url === normAtt[idx]?.url) &&
      origSnap.links.length === normalized.links.length &&
      origSnap.links.every((l, idx) => l.label === normalized.links[idx]?.label && l.url === normalized.links[idx]?.url)

    if (origIdx !== undefined) {
      const origBlock = existingDoc?.blocks[origIdx]
      if (origBlock?.kind === 'managed' && origBlock.section === targetSec) {
        blockBuckets.get(origIdx)!.push({ item: normalized, unchanged })
        continue
      }
    }
    const primaryIdx = firstBlockForSection.get(targetSec)
    if (primaryIdx !== undefined) {
      blockBuckets.get(primaryIdx)!.push({ item: normalized, unchanged })
    } else {
      fallbackBuckets[targetSec].push({ item: normalized, unchanged })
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
    list: { item: TodoItem; unchanged: boolean }[]
  ) => {
    out.push(headingLine, '')
    const pre = trimBlankEdges(preamble)
    if (pre.length > 0) out.push(...pre, '')
    if (list.length === 0) {
      out.push(style === 'zh' ? '<!-- 暂无条目 -->' : '<!-- No items -->')
    } else {
      for (const entry of list) {
        if (entry.unchanged) {
          const raw = existingDoc!.itemRawLines.get(entry.item.id)!
          out.push(raw.join('\n'))
        } else {
          out.push(serializeItem(entry.item, style, existingDoc?.itemExtraSubLines.get(entry.item.id)))
        }
        emittedIds.push(entry.item.id)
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
        // 若文档尚未建立「进行中」分区但本轮有条目录入，自然插入在「已结项」之前保持阅读顺畅
        if (block.section === 'done' && !emittedSections.has('doing') && fallbackBuckets.doing.length > 0) {
          renderManagedBlock('doing', DEFAULT_HEADINGS[style].doing, [], [], fallbackBuckets.doing)
        }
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

  for (const sec of ['urgent', 'doing', 'todo', 'done'] as const) {
    if (!emittedSections.has(sec)) {
      // 进行中分区仅在有实际条目时才按需创建，不给无进行中任务的旧三分区文档添空标题
      if (sec === 'doing') {
        if (fallbackBuckets.doing.length > 0) {
          renderManagedBlock('doing', DEFAULT_HEADINGS[style].doing, [], [], fallbackBuckets.doing)
        }
        continue
      }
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
