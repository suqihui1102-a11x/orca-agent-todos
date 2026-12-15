import type { TodoBoard, TodoItem, TodoSection } from '../protocol'
import type { FilterTab } from './state'

export interface DerivedBoardView {
  urgent: TodoItem[]
  todo: TodoItem[]
  done: TodoItem[]
  counts: Record<FilterTab, number>
  verifiedBots: string[]
  filterBots: string[]
}

const boardViewCache = new WeakMap<TodoBoard, DerivedBoardView>()
const searchTextCache = new Map<string, string>()
const MAX_SEARCH_CACHE = 4_000

const EMPTY_VIEW: DerivedBoardView = {
  urgent: [],
  todo: [],
  done: [],
  counts: { open: 0, urgent: 0, todo: 0, done: 0 },
  verifiedBots: [],
  filterBots: []
}

/** 单趟扫描对当前 Board 快照完成分区归类、计数与 Bot 名单提取，并按引用缓存 */
export function deriveBoardView(board: TodoBoard | null): DerivedBoardView {
  if (!board) return EMPTY_VIEW
  const hit = boardViewCache.get(board)
  if (hit) return hit

  const urgent: TodoItem[] = []
  const todo: TodoItem[] = []
  const done: TodoItem[] = []

  const verifiedBots = [...board.availableBots]
  if (board.config.defaultBot && !verifiedBots.includes(board.config.defaultBot)) {
    verifiedBots.unshift(board.config.defaultBot)
  }
  const filterSet = new Set<string>(verifiedBots)

  for (const item of board.items) {
    if (item.checked || item.section === 'done') done.push(item)
    else if (item.section === 'urgent') urgent.push(item)
    else todo.push(item)
    if (item.suggestedBot) filterSet.add(item.suggestedBot)
  }

  const view: DerivedBoardView = {
    urgent,
    todo,
    done,
    counts: {
      open: urgent.length + todo.length,
      urgent: urgent.length,
      todo: todo.length,
      done: done.length
    },
    verifiedBots,
    filterBots: Array.from(filterSet)
  }
  boardViewCache.set(board, view)
  return view
}

/** 按 `id:rev` 缓存小写检索文本，避免高频搜索输入反复拼接字符串 */
export function getSearchHaystack(item: TodoItem): string {
  const key = `${item.id}:${item.rev}`
  const cached = searchTextCache.get(key)
  if (cached !== undefined) return cached

  if (searchTextCache.size >= MAX_SEARCH_CACHE) {
    searchTextCache.clear()
  }
  const value = `${item.title} ${item.source} ${item.detail} ${item.note} ${item.suggestedBot}`.toLowerCase()
  searchTextCache.set(key, value)
  return value
}

export function matchesFilters(item: TodoItem, queryLower: string, botFilter: string): boolean {
  if (botFilter === 'none' && item.suggestedBot !== '') return false
  if (botFilter !== 'all' && botFilter !== 'none' && item.suggestedBot !== botFilter) return false
  if (!queryLower) return true
  return getSearchHaystack(item).includes(queryLower)
}

export interface VisibleSectionSlice {
  key: TodoSection
  items: TodoItem[]
}

export function selectFilteredSections(
  view: DerivedBoardView,
  tab: FilterTab,
  search: string,
  botFilter: string
): VisibleSectionSlice[] {
  const q = search.trim().toLowerCase()
  const filter = (list: TodoItem[]) => (q || botFilter !== 'all' ? list.filter((it) => matchesFilters(it, q, botFilter)) : list)

  if (tab === 'open') {
    return [
      { key: 'urgent', items: filter(view.urgent) },
      { key: 'todo', items: filter(view.todo) }
    ]
  }
  if (tab === 'urgent') return [{ key: 'urgent', items: filter(view.urgent) }]
  if (tab === 'todo') return [{ key: 'todo', items: filter(view.todo) }]
  return [{ key: 'done', items: filter(view.done) }]
}
