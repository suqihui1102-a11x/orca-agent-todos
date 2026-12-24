import { extractDelegatedBotFromNote, type TodoBoard, type TodoItem, type TodoSection } from '../protocol'
import type { FilterTab, SemanticChip } from './state'

export interface DerivedBoardView {
  urgent: TodoItem[]
  doing: TodoItem[]
  todo: TodoItem[]
  done: TodoItem[]
  counts: Record<FilterTab, number>
  /** 仅包含真正从本地 Orca 发现到的已验证 Bot */
  verifiedBots: string[]
  /** 筛选下拉可选 Bot（含任务中出现过的建议 Bot 与默认配置值） */
  filterBots: string[]
}

const boardViewCache = new WeakMap<TodoBoard, DerivedBoardView>()
const promisedItemCache = new WeakMap<TodoItem, boolean>()
const knownBotsMapCache = new WeakMap<string[], Map<string, string>>()
const searchTextCache = new Map<string, string>()
const MAX_SEARCH_CACHE_ENTRIES = 2_500
const MAX_SEARCH_CACHE_CHARS = 1_500_000
let searchCacheChars = 0

let lastFilteredKey: { view: DerivedBoardView; search: string; botFilter: string; result: FilteredBoardSnapshot } | null = null

const EMPTY_VIEW: DerivedBoardView = {
  urgent: [],
  doing: [],
  todo: [],
  done: [],
  counts: { open: 0, urgent: 0, doing: 0, todo: 0, done: 0 },
  verifiedBots: [],
  filterBots: []
}

const PROMISED_RE = /(已承诺|承诺|催排期|催办|早会前|今晚|晚间|待兑现|promised|follow[\s-]?up|deadline)/i

/** 单趟扫描对当前 Board 快照完成分区归类、计数与 Bot 名单提取，并按引用缓存 */
export function deriveBoardView(board: TodoBoard | null): DerivedBoardView {
  if (!board) return EMPTY_VIEW
  const hit = boardViewCache.get(board)
  if (hit) return hit

  const urgent: TodoItem[] = []
  const doing: TodoItem[] = []
  const todo: TodoItem[] = []
  const done: TodoItem[] = []

  // verifiedBots 严格只含实际在 Orca 发现到的本地 Bot，不把未验证的手工配置值伪装为已验证
  const verifiedBots = [...board.availableBots]
  const filterSet = new Set<string>(verifiedBots)
  if (board.config.defaultBot) filterSet.add(board.config.defaultBot)

  for (const item of board.items) {
    if (item.checked || item.section === 'done') done.push(item)
    else if (item.section === 'urgent') urgent.push(item)
    else if (item.section === 'doing') doing.push(item)
    else todo.push(item)
    if (item.suggestedBot) filterSet.add(item.suggestedBot)
  }

  const view: DerivedBoardView = {
    urgent,
    doing,
    todo,
    done,
    counts: {
      open: urgent.length + doing.length + todo.length,
      urgent: urgent.length,
      doing: doing.length,
      todo: todo.length,
      done: done.length
    },
    verifiedBots,
    filterBots: Array.from(filterSet)
  }
  boardViewCache.set(board, view)
  return view
}

/** 按 `id:rev` 缓存小写检索文本（按条目数与字符总量双重有界），避免高频搜索拼接与内存膨胀 */
export function getSearchHaystack(item: TodoItem): string {
  const key = `${item.id}:${item.rev}`
  const cached = searchTextCache.get(key)
  if (cached !== undefined) return cached

  const value = `${item.title} ${item.source} ${item.detail} ${item.note} ${item.suggestedBot} ${item.timestamp}`.toLowerCase()
  while (
    searchTextCache.size > 0 &&
    (searchTextCache.size >= MAX_SEARCH_CACHE_ENTRIES || searchCacheChars + value.length > MAX_SEARCH_CACHE_CHARS)
  ) {
    const oldestKey = searchTextCache.keys().next().value as string
    const oldestVal = searchTextCache.get(oldestKey) ?? ''
    searchTextCache.delete(oldestKey)
    searchCacheChars = Math.max(0, searchCacheChars - oldestVal.length)
  }
  searchTextCache.set(key, value)
  searchCacheChars += value.length
  return value
}

export function isPromisedOrChased(item: TodoItem): boolean {
  const cached = promisedItemCache.get(item)
  if (cached !== undefined) return cached
  const matched = PROMISED_RE.test(`${item.timestamp} ${item.title} ${item.detail}`)
  promisedItemCache.set(item, matched)
  return matched
}

export function matchesFilters(item: TodoItem, queryLower: string, botFilter: string): boolean {
  if (botFilter === 'none' && item.suggestedBot !== '') return false
  if (botFilter !== 'all' && botFilter !== 'none' && item.suggestedBot !== botFilter) return false
  if (!queryLower) return true
  return getSearchHaystack(item).includes(queryLower)
}

export interface FilteredBoardSnapshot {
  urgent: TodoItem[]
  doing: TodoItem[]
  todo: TodoItem[]
  done: TodoItem[]
  counts: Record<FilterTab, number>
  promisedCount: number
  promisedCounts: { open: number; urgent: number; doing: number; todo: number }
}

/** 单次过滤同时产出各分区结果与五个 Tab 的实时命中数（同一快照与筛选条件直接命中缓存） */
export function computeFilteredBoard(view: DerivedBoardView, search: string, botFilter: string): FilteredBoardSnapshot {
  if (
    lastFilteredKey &&
    lastFilteredKey.view === view &&
    lastFilteredKey.search === search &&
    lastFilteredKey.botFilter === botFilter
  ) {
    return lastFilteredKey.result
  }
  const q = search.trim().toLowerCase()
  const active = Boolean(q || botFilter !== 'all')
  const filter = (list: TodoItem[]) => (active ? list.filter((it) => matchesFilters(it, q, botFilter)) : list)

  const urgent = filter(view.urgent)
  const doing = filter(view.doing)
  const todo = filter(view.todo)
  const done = filter(view.done)
  let promisedUrgent = 0
  let promisedDoing = 0
  let promisedTodo = 0
  for (const it of urgent) if (isPromisedOrChased(it)) promisedUrgent++
  for (const it of doing) if (isPromisedOrChased(it)) promisedDoing++
  for (const it of todo) if (isPromisedOrChased(it)) promisedTodo++
  const promisedCount = promisedUrgent + promisedDoing + promisedTodo

  const result: FilteredBoardSnapshot = {
    urgent,
    doing,
    todo,
    done,
    counts: {
      open: urgent.length + doing.length + todo.length,
      urgent: urgent.length,
      doing: doing.length,
      todo: todo.length,
      done: done.length
    },
    promisedCount,
    promisedCounts: {
      open: promisedCount,
      urgent: promisedUrgent,
      doing: promisedDoing,
      todo: promisedTodo
    }
  }
  lastFilteredKey = { view, search, botFilter, result }
  return result
}

export interface VisibleSectionSlice {
  key: TodoSection
  items: TodoItem[]
}

export function selectFilteredSections(
  view: DerivedBoardView,
  tab: FilterTab,
  search: string,
  botFilter: string,
  semanticChip: SemanticChip = 'all'
): VisibleSectionSlice[] {
  const filtered = computeFilteredBoard(view, search, botFilter)
  const applyChip = (list: TodoItem[]) =>
    semanticChip === 'promised' && tab !== 'done' ? list.filter(isPromisedOrChased) : list

  if (tab === 'open') {
    return [
      { key: 'urgent', items: applyChip(filtered.urgent) },
      { key: 'doing', items: applyChip(filtered.doing) },
      { key: 'todo', items: applyChip(filtered.todo) }
    ]
  }
  if (tab === 'urgent') return [{ key: 'urgent', items: applyChip(filtered.urgent) }]
  if (tab === 'doing') return [{ key: 'doing', items: applyChip(filtered.doing) }]
  if (tab === 'todo') return [{ key: 'todo', items: applyChip(filtered.todo) }]
  return [{ key: 'done', items: filtered.done }]
}

/** 计算某分组在当前视图下是否处于折叠态：仅「未完成」多分组视图生效，搜索或筛选时默认展开且用临时覆盖 */
export function isSectionCollapsedInView(
  tab: FilterTab,
  section: TodoSection,
  search: string,
  collapsedSections: Partial<Record<TodoSection, boolean>>,
  searchCollapsedOverrides: Partial<Record<TodoSection, boolean>>,
  botFilter = 'all',
  semanticChip: SemanticChip = 'all'
): boolean {
  if (tab !== 'open') return false
  return search.trim() || botFilter !== 'all' || semanticChip !== 'all'
    ? Boolean(searchCollapsedOverrides[section]) : Boolean(collapsedSections[section])
}

export function initialDispatchTarget(item: TodoItem, board: TodoBoard | null, verifiedBots: string[]): string {
  if (item.suggestedBot && verifiedBots.includes(item.suggestedBot)) return item.suggestedBot
  const saved = board?.itemChats?.[item.id] ?? {}
  return Object.keys(saved).find((bot) => saved[bot] && verifiedBots.includes(bot)) ||
    board?.effectiveDefaultBot || verifiedBots[0] || ''
}

export interface ItemChatTarget {
  bot: string
  chatId: string
  /** true 表示已有持久化关联会话；false 表示「进行中」条目可按备注/建议 Bot 实时查找跳转 */
  bound: boolean
}

/** 解析待办项对应的可跳转 Bot 对话目标（已绑定独立会话，或「进行中」任务关联的跟进 Bot） */
export function resolveItemChatTarget(item: TodoItem, board: TodoBoard | null): ItemChatTarget | null {
  const savedMap = board?.itemChats?.[item.id]
  if (savedMap) {
    for (const [bot, chatId] of Object.entries(savedMap)) {
      if (bot && chatId) {
        return { bot, chatId, bound: true }
      }
    }
  }
  if (!item.checked && item.section === 'doing') {
    const bot = extractDelegatedBotFromNote(item.note) || item.suggestedBot.trim() || board?.effectiveDefaultBot || ''
    if (bot) {
      return { bot, chatId: '', bound: false }
    }
  }
  return null
}

/** 解析时间戳里混入的业务状态标签（如 `12-15 18:13 / 18:50 已承诺` -> `{ time: '18:50', statusTag: '已承诺' }`），不篡改原 Markdown */
export function splitTimestampAndStatus(raw: string): { time: string; statusTag: string } {
  const clean = (raw || '').trim()
  if (!clean) return { time: '', statusTag: '' }
  const statusMatch = clean.match(/\s+(已承诺|催排期|追加|已开完|会议|待确认|阻塞|逾期|P0|P1|MR)$/i)
  let statusTag = ''
  let rest = clean
  if (statusMatch && statusMatch.index !== undefined) {
    statusTag = statusMatch[1].trim()
    rest = clean.slice(0, statusMatch.index).trim()
  }
  // 多个时间点取最新一个展示更紧凑（完整时间保留在 title tooltip）
  const segments = rest.split(/\s*\/\s*/).filter(Boolean)
  const latest = segments[segments.length - 1] ?? rest
  const shortTime = latest.replace(/^\d{2}-\d{2}\s+/, '')
  return { time: shortTime || latest, statusTag }
}

/** Linear / Todoist 自然语法速记解析：支持 `!紧急` / 开头 `!` 与 `@botName` */
export function parseQuickCapture(raw: string, knownBots: string[]): { title: string; urgent: boolean; suggestedBot: string } {
  let text = (raw || '').trim()
  let urgent = false
  let suggestedBot = ''

  if (/^[!！]/.test(text) || /(?:^|\s)[!！](?:紧急|urgent)?(?=\s|$)/i.test(text)) {
    urgent = true
    text = text
      .replace(/(?:^|\s)[!！](?:紧急|urgent)(?=\s|$)/gi, ' ')
      .replace(/^[!！]\s*/, '')
      .replace(/(?:^|\s)[!！](?=\s|$)/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  }

  if (knownBots.length > 0) {
    let lowerMap = knownBotsMapCache.get(knownBots)
    if (!lowerMap) {
      lowerMap = new Map(knownBots.map((b) => [b.toLowerCase(), b]))
      knownBotsMapCache.set(knownBots, lowerMap)
    }
    text = text
      .replace(/(?:^|\s)@([a-zA-Z0-9._\u4e00-\u9fff-]+)/g, (full, name: string) => {
        const hit = lowerMap.get(name.toLowerCase())
        if (hit && !suggestedBot) {
          suggestedBot = hit
          return ' '
        }
        return full
      })
      .replace(/\s+/g, ' ')
      .trim()
  }

  return { title: text, urgent, suggestedBot }
}
