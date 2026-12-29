import type { CliRunner } from '../orca-cli'
import type { LinkedInboxItem, TodoInboxLink, TodoItem } from '../protocol'
import { uniqueAnchors, type SavedChatEntry } from './chats'

export const INBOX_CACHE_TTL_MS = 30_000
const SYNC_CONCURRENCY = 2
const MAX_ITEMS_PER_TODO = 6

type NativeLink = { ref?: string; url?: string; pr?: { url?: string } }
type NativeInboxRow = {
  number?: unknown
  title?: unknown
  status?: unknown
  owner?: { name?: unknown }
  botName?: unknown
  bot?: unknown
  chat?: { id?: unknown; kind?: unknown }
  chatId?: unknown
  chatKind?: unknown
  closeNote?: unknown
  close_note?: unknown
  updatedAt?: unknown
  closedAt?: unknown
  description?: unknown
  links?: (NativeLink | string)[]
}

interface CachedNativeItem {
  item: LinkedInboxItem
  chatKind: string
  urls: Set<string>
}

interface BotInboxCacheEntry {
  fetchedAt: number
  partial: boolean
  staleAfterError: boolean
  rows: CachedNativeItem[]
}

export interface InboxSyncOutcome {
  changed: boolean
  succeededBots: Set<string>
}

export interface ItemInboxSnapshot {
  links: Record<string, TodoInboxLink>
  /** 未截断前存在非 done 关联项的精确键集合（bot#number） */
  nonDoneKeysByItem: Map<string, Set<string>>
  /** 未截断前处于 done 状态的精确键集合（bot#number） */
  doneKeysByItem: Map<string, Set<string>>
  /** 每条待办实际参与判定的全部 Bot（含已绑定与命中项，未受展示上限 6 条影响） */
  involvedBotsByItem: Map<string, Set<string>>
}

const URL_RE = /https?:\/\/[^\s<>"\]]+/g

function extractUrls(text: string): string[] {
  return (text.match(URL_RE) ?? []).map((u) => u.replace(/[),.。]+$/, ''))
}

export function normalizeInboxStatus(rawStatus: string, closedAt?: unknown): string {
  const clean = rawStatus.trim().toLowerCase().replace(/_/g, '-')
  if (closedAt && clean !== 'done' && clean !== 'canceled') return 'closed'
  return clean
}

function statusPriority(status: string): number {
  switch (status) {
    case 'needs-you':
      return 6
    case 'working':
    case 'in-progress':
      return 5
    case 'waiting':
      return 4
    case 'planned':
      return 3
    case 'done':
      return 2
    case 'canceled':
    case 'closed':
      return 1
    default:
      return 0
  }
}

function cacheEntrySignature(partial: boolean, rows: CachedNativeItem[]): string {
  return JSON.stringify([partial, rows.map((r) => [r.item, r.chatKind, Array.from(r.urls).sort()])])
}

function projectNativeRow(row: NativeInboxRow, targetBot: string): CachedNativeItem | null {
  if (
    typeof row.number !== 'number' ||
    !Number.isSafeInteger(row.number) ||
    row.number <= 0 ||
    typeof row.status !== 'string' ||
    typeof row.title !== 'string'
  ) {
    return null
  }
  const ownerCandidates = [row.owner?.name, row.botName, row.bot]
  if (ownerCandidates.some((b) => b !== undefined && b !== targetBot)) return null

  const chatId = typeof row.chat?.id === 'string' ? row.chat.id : typeof row.chatId === 'string' ? row.chatId : ''
  const chatKind =
    typeof row.chat?.kind === 'string' ? row.chat.kind : typeof row.chatKind === 'string' ? row.chatKind : ''
  const rawClose = typeof row.closeNote === 'string' ? row.closeNote : typeof row.close_note === 'string' ? row.close_note : ''
  const closeNote = rawClose.trim().slice(0, 220) || undefined
  const updatedAt = typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt) ? row.updatedAt : 0

  const urls = new Set<string>()
  if (typeof row.description === 'string' && row.description) {
    for (const u of extractUrls(row.description)) urls.add(u)
  }
  if (Array.isArray(row.links)) {
    for (const l of row.links) {
      if (typeof l === 'string') {
        if (l.startsWith('http://') || l.startsWith('https://')) urls.add(l)
      } else if (l && typeof l === 'object') {
        for (const u of [l.url, l.ref, l.pr?.url]) {
          if (typeof u === 'string' && (u.startsWith('http://') || u.startsWith('https://'))) urls.add(u)
        }
      }
    }
  }

  return {
    item: {
      bot: targetBot,
      number: row.number,
      title: row.title.trim().slice(0, 180),
      status: normalizeInboxStatus(row.status, row.closedAt),
      chatId,
      ...(closeNote ? { closeNote } : {}),
      updatedAt
    },
    chatKind,
    urls
  }
}

/** 常规轮询仅跟进绑定和进行中任务；有唯一链接时按需探测建议 Bot */
export function collectRelevantBots(
  items: TodoItem[],
  availableBots: string[],
  entriesByItem: Record<string, Record<string, SavedChatEntry>>,
  includeSuggestions = false
): Set<string> {
  const allowed = new Set(availableBots)
  const targets = new Set<string>()
  for (const item of items) {
    if (item.checked) continue
    const saved = entriesByItem[item.id]
    if (saved) {
      for (const bot of Object.keys(saved)) {
        if (allowed.has(bot)) targets.add(bot)
      }
    }
    if ((item.section === 'doing' || includeSuggestions) && item.suggestedBot && allowed.has(item.suggestedBot)) {
      targets.add(item.suggestedBot)
    }
  }
  return targets
}

interface LedgerInboxState {
  botCache: Map<string, BotInboxCacheEntry>
  /**
   * 按待办 ID 精确记录「本生命周期内（或上次重开/结项后）真实观测到处于非 done 的关联项键（bot#number）」。
   * 只有当这些曾观测到的未完成关联项全部真实转为 done、且全单完整并全部关联 Bot 本轮均拉取成功时，才允许自动结项。
   * 杜绝未完成项消失/解绑后因剩余 done 项误触自动结项，同时免疫启动存量 done、元数据刷新与容量淘汰。
   */
  observedActiveKeysByItem: Map<string, Set<string>>
}

export function createInboxSyncService(runner: CliRunner) {
  let activeLedger = ''
  let state: LedgerInboxState = {
    botCache: new Map(),
    observedActiveKeysByItem: new Map()
  }
  const inFlight = new Map<string, Promise<{ ok: boolean; changed: boolean }>>()

  function ensureLedger(ledgerPath: string): LedgerInboxState {
    if (activeLedger !== ledgerPath) {
      activeLedger = ledgerPath
      state = {
        botCache: new Map(),
        observedActiveKeysByItem: new Map()
      }
      inFlight.clear()
    }
    return state
  }

  function resetLedger(ledgerPath?: string): void {
    if (!ledgerPath || activeLedger === ledgerPath) {
      activeLedger = ''
      state = {
        botCache: new Map(),
        observedActiveKeysByItem: new Map()
      }
      inFlight.clear()
    }
  }

  function migrateItemIds(ledgerPath: string, movedIds: Map<string, string>): void {
    if (movedIds.size === 0 || activeLedger !== ledgerPath) return
    const nextObserved = new Map(state.observedActiveKeysByItem)
    for (const [oldId] of movedIds) {
      nextObserved.delete(oldId)
    }
    for (const [oldId, newId] of movedIds) {
      if (newId) {
        const keys = state.observedActiveKeysByItem.get(oldId)
        if (keys && keys.size > 0) nextObserved.set(newId, new Set(keys))
      }
    }
    state.observedActiveKeysByItem = nextObserved
  }

  /** 手动重开或已结项时清除活跃观测标记，后续必须再次观测到真实非 done 状态才允许重新自动结项 */
  function clearObservedActive(ledgerPath: string, itemIds: string[]): void {
    if (activeLedger !== ledgerPath) return
    for (const id of itemIds) {
      if (id) state.observedActiveKeysByItem.delete(id)
    }
  }

  async function fetchBotItems(
    ledgerPath: string,
    bot: string,
    force: boolean
  ): Promise<{ ok: boolean; changed: boolean }> {
    if (!bot || bot.startsWith('-')) return { ok: false, changed: false }
    const st = ensureLedger(ledgerPath)
    const cached = st.botCache.get(bot)
    // 只有未曾失败过且在 TTL 内的新鲜缓存才复用；一旦上次 CLI 失败，必须真实重拉成功后才能重新获得自动结项资格
    if (!force && cached && !cached.staleAfterError && Date.now() - cached.fetchedAt < INBOX_CACHE_TTL_MS) {
      return { ok: true, changed: false }
    }
    const flightKey = `${ledgerPath}\0${bot}`
    const existing = inFlight.get(flightKey)
    if (existing) return existing

    const markError = () => {
      if (activeLedger === ledgerPath) {
        const cur = state.botCache.get(bot)
        if (cur) cur.staleAfterError = true
      }
      return { ok: false, changed: false }
    }

    const task = (async () => {
      try {
        const res = await runner(['bot', 'item', 'list', '--bot', bot, '--all', '--limit', '100', '--json'], 5_000)
        if (!res.ok) return markError()
        const parsed = JSON.parse(res.stdout) as {
          ok?: boolean
          result?: {
            botName?: string
            items?: NativeInboxRow[]
            nextCursor?: unknown
            truncated?: unknown
            hasMore?: unknown
          }
        }
        if (parsed.ok === false || !Array.isArray(parsed.result?.items)) return markError()
        if (parsed.result.botName && parsed.result.botName !== bot) return markError()

        // 若台账在异步 CLI 期间已切换，丢弃旧台账拉取结果
        if (activeLedger !== ledgerPath) return { ok: false, changed: false }

        const rawItems = parsed.result.items.slice(0, 100)
        const partial = Boolean(
          parsed.result.nextCursor || parsed.result.truncated || parsed.result.hasMore || rawItems.length >= 100
        )
        const projected: CachedNativeItem[] = []
        for (const row of rawItems) {
          const entry = projectNativeRow(row, bot)
          if (entry) projected.push(entry)
        }
        const prevSig = cached ? cacheEntrySignature(cached.partial, cached.rows) : ''
        const nextSig = cacheEntrySignature(partial, projected)
        st.botCache.set(bot, { fetchedAt: Date.now(), partial, staleAfterError: false, rows: projected })
        return { ok: true, changed: prevSig !== nextSig }
      } catch {
        return markError()
      }
    })()

    inFlight.set(flightKey, task)
    try {
      return await task
    } finally {
      if (inFlight.get(flightKey) === task) inFlight.delete(flightKey)
    }
  }

  /** 同步当前台账所有相关本机 Bot（并发上限 2），精确返回本轮成功拉取的 Bot 集合 */
  async function syncRelevantBots(
    ledgerPath: string,
    items: TodoItem[],
    availableBots: string[],
    entriesByItem: Record<string, Record<string, SavedChatEntry>>,
    force = false,
    autoComplete = false
  ): Promise<InboxSyncOutcome> {
    const st = ensureLedger(ledgerPath)
    // URL 可跨建议归属命中。自动结项和主动刷新保留原探测范围，常规轮询只续拉已命中的 Bot。
    const anchors = uniqueAnchors(items)
    const probe = (force || autoComplete) && anchors.size > 0
    const relevant = collectRelevantBots(items, availableBots, entriesByItem, probe)
    if (!probe && anchors.size) {
      for (const bot of collectRelevantBots(items, availableBots, entriesByItem, true)) {
        if (st.botCache.get(bot)?.rows.some(row => Array.from(row.urls).some(url => anchors.has(url)))) relevant.add(bot)
      }
    }
    for (const cachedBot of st.botCache.keys()) {
      if (!relevant.has(cachedBot)) st.botCache.delete(cachedBot)
    }

    const bots = Array.from(relevant)
    const succeededBots = new Set<string>()
    if (bots.length === 0) return { changed: false, succeededBots }

    let changed = false
    let cursor = 0
    const workers = Array.from({ length: Math.min(SYNC_CONCURRENCY, bots.length) }, async () => {
      while (cursor < bots.length) {
        const bot = bots[cursor++]
        const outcome = await fetchBotItems(ledgerPath, bot, force)
        if (outcome.changed) changed = true
        if (outcome.ok) succeededBots.add(bot)
      }
    })
    await Promise.all(workers)
    return { changed, succeededBots }
  }

  /**
   * 纯同步匹配：严格限定在当前台账的有效 Bot 范围内，按
   * 「显式 itemNumbers → 独占非 Home 会话 → 唯一 URL 锚点」关联；
   * 并在以下任意不完整场景强制 allDone=false：
   * 1) 已绑定 Bot 缺失于本机列表或尚未缓存；
   * 2) 对应 Bot 列表分页截断（partial）；
   * 3) 显式保存的 itemNumbers 未全部返回。
   */
  function computeItemInboxSnapshot(
    ledgerPath: string,
    items: TodoItem[],
    availableBots: string[],
    entriesByItem: Record<string, Record<string, SavedChatEntry>>,
    uniqueAnchorsSet: Set<string>
  ): ItemInboxSnapshot {
    const empty: ItemInboxSnapshot = {
      links: {},
      nonDoneKeysByItem: new Map(),
      doneKeysByItem: new Map(),
      involvedBotsByItem: new Map()
    }
    if (activeLedger !== ledgerPath || state.botCache.size === 0 || items.length === 0) return empty
    const relevantBots = collectRelevantBots(items, availableBots, entriesByItem, true)
    if (relevantBots.size === 0) return empty

    const chatOwnerCounts = new Map<string, Set<string>>()
    for (const item of items) {
      const saved = entriesByItem[item.id]
      if (!saved) continue
      for (const [bot, entry] of Object.entries(saved)) {
        if (!relevantBots.has(bot)) continue
        const chatIds = new Set<string>()
        if (entry.chatId) chatIds.add(entry.chatId)
        for (const cid of entry.chatIds ?? []) {
          if (cid) chatIds.add(cid)
        }
        for (const cid of chatIds) {
          const key = `${bot}\0${cid}`
          let owners = chatOwnerCounts.get(key)
          if (!owners) {
            owners = new Set()
            chatOwnerCounts.set(key, owners)
          }
          owners.add(item.id)
        }
      }
    }

    const urlToItemId = new Map<string, string>()
    for (const item of items) {
      for (const link of item.links) {
        if (uniqueAnchorsSet.has(link.url)) {
          urlToItemId.set(link.url, item.id)
        }
      }
    }

    const matchedByItem = new Map<string, Map<string, LinkedInboxItem>>()
    const involvedBotsByItem = new Map<string, Set<string>>()
    const incompleteItems = new Set<string>()
    const claimedBotItems = new Set<string>()

    const recordBot = (itemId: string, bot: string) => {
      let set = involvedBotsByItem.get(itemId)
      if (!set) {
        set = new Set()
        involvedBotsByItem.set(itemId, set)
      }
      set.add(bot)
    }

    const attach = (itemId: string, linked: LinkedInboxItem) => {
      let bucket = matchedByItem.get(itemId)
      if (!bucket) {
        bucket = new Map()
        matchedByItem.set(itemId, bucket)
      }
      bucket.set(`${linked.bot}#${linked.number}`, linked)
      recordBot(itemId, linked.bot)
    }

    // P1 & P2：按已保存的 itemNumbers 与独占非 Home chatId 精确认领
    for (const item of items) {
      const saved = entriesByItem[item.id]
      if (!saved) continue
      for (const [bot, entry] of Object.entries(saved)) {
        recordBot(item.id, bot)
        if (!relevantBots.has(bot)) {
          // 已绑定 Bot 不在当前发现列表中，无法证实其下的子任务状态，禁止判定 allDone
          incompleteItems.add(item.id)
          continue
        }
        const cached = state.botCache.get(bot)
        if (!cached) {
          incompleteItems.add(item.id)
          continue
        }
        if (cached.partial) incompleteItems.add(item.id)

        const explicitNums = new Set(entry.itemNumbers ?? [])
        const foundExplicitNums = new Set<number>()
        const ownedChats = new Set<string>()
        const allChats = [entry.chatId, ...(entry.chatIds ?? [])].filter(Boolean) as string[]
        for (const cid of allChats) {
          if ((chatOwnerCounts.get(`${bot}\0${cid}`)?.size ?? 0) === 1) {
            ownedChats.add(cid)
          }
        }

        for (const row of cached.rows) {
          const itemKey = `${bot}#${row.item.number}`
          if (explicitNums.has(row.item.number)) {
            attach(item.id, row.item)
            claimedBotItems.add(itemKey)
            foundExplicitNums.add(row.item.number)
            continue
          }
          if (row.chatKind !== 'home' && row.item.chatId && ownedChats.has(row.item.chatId)) {
            attach(item.id, row.item)
            claimedBotItems.add(itemKey)
          }
        }

        if (explicitNums.size > foundExplicitNums.size) {
          incompleteItems.add(item.id)
        }
      }
    }

    // P3：唯一 URL 锚点兜底（仅限定当前台账有效 Bot，且仅匹配未被其他待办认领的 Bot Item）
    if (urlToItemId.size > 0) {
      for (const bot of relevantBots) {
        const cached = state.botCache.get(bot)
        if (!cached) continue
        for (const row of cached.rows) {
          const itemKey = `${bot}#${row.item.number}`
          if (claimedBotItems.has(itemKey) || row.urls.size === 0) continue
          const hitItemIds = new Set<string>()
          for (const u of row.urls) {
            const ownerId = urlToItemId.get(u)
            if (ownerId) hitItemIds.add(ownerId)
          }
          if (hitItemIds.size === 1) {
            const [onlyItemId] = hitItemIds
            attach(onlyItemId, row.item)
            if (cached.partial) incompleteItems.add(onlyItemId)
          }
        }
      }
    }

    const links: Record<string, TodoInboxLink> = {}
    const nonDoneKeysByItem = new Map<string, Set<string>>()
    const doneKeysByItem = new Map<string, Set<string>>()
    for (const [itemId, bucket] of matchedByItem) {
      const list = Array.from(bucket.values())
      if (list.length === 0) continue
      list.sort((a, b) => statusPriority(b.status) - statusPriority(a.status) || b.updatedAt - a.updatedAt)
      const nonDoneKeys = new Set<string>()
      const doneKeys = new Set<string>()
      for (const entry of list) {
        const key = `${entry.bot}#${entry.number}`
        if (entry.status === 'done') doneKeys.add(key)
        else nonDoneKeys.add(key)
      }
      if (nonDoneKeys.size > 0) nonDoneKeysByItem.set(itemId, nonDoneKeys)
      if (doneKeys.size > 0) doneKeysByItem.set(itemId, doneKeys)
      const allDone = !incompleteItems.has(itemId) && nonDoneKeys.size === 0
      links[itemId] = {
        items: list.slice(0, MAX_ITEMS_PER_TODO),
        allDone,
        primary: list[0]
      }
    }
    return { links, nonDoneKeysByItem, doneKeysByItem, involvedBotsByItem }
  }

  function computeItemInbox(
    ledgerPath: string,
    items: TodoItem[],
    availableBots: string[],
    entriesByItem: Record<string, Record<string, SavedChatEntry>>,
    uniqueAnchorsSet: Set<string>
  ): Record<string, TodoInboxLink> {
    return computeItemInboxSnapshot(ledgerPath, items, availableBots, entriesByItem, uniqueAnchorsSet).links
  }

  /**
   * 推进「真实观测到非 done 关联项」状态机：
   * - 记录具体未完成关联项的 bot#number 集合，防止未完成项被移除/改绑后误判完成；
   * - 若自动结项开关关闭且已全单 done，则消耗旧观测记录，防止后续开启开关时批量关掉历史项。
   */
  function reconcileObservedActive(
    ledgerPath: string,
    items: TodoItem[],
    snapshot: ItemInboxSnapshot,
    autoCompleteEnabled: boolean
  ): void {
    const st = ensureLedger(ledgerPath)
    const liveOpenIds = new Set(items.filter((i) => !i.checked).map((i) => i.id))
    for (const id of Array.from(st.observedActiveKeysByItem.keys())) {
      if (!liveOpenIds.has(id)) st.observedActiveKeysByItem.delete(id)
    }
    for (const item of items) {
      if (item.checked) continue
      const nonDoneKeys = snapshot.nonDoneKeysByItem.get(item.id)
      if (nonDoneKeys && nonDoneKeys.size > 0) {
        let tracked = st.observedActiveKeysByItem.get(item.id)
        if (!tracked) {
          tracked = new Set()
          st.observedActiveKeysByItem.set(item.id, tracked)
        }
        for (const k of nonDoneKeys) tracked.add(k)
      } else if (!autoCompleteEnabled && snapshot.links[item.id]?.allDone) {
        st.observedActiveKeysByItem.delete(item.id)
      }
    }
  }

  /** 仅当先前观测到的全部非 done 项均已真实转为 done、全单完整且所有关联 Bot 本轮拉取成功时，允许自动结项 */
  function canAutoComplete(
    ledgerPath: string,
    item: TodoItem,
    snapshot: ItemInboxSnapshot,
    succeededBots: Set<string>
  ): boolean {
    if (item.checked || activeLedger !== ledgerPath) return false
    const link = snapshot.links[item.id]
    if (!link?.allDone) return false
    const observedKeys = state.observedActiveKeysByItem.get(item.id)
    if (!observedKeys || observedKeys.size === 0) return false
    const doneKeys = snapshot.doneKeysByItem.get(item.id)
    if (!doneKeys) return false
    for (const key of observedKeys) {
      if (!doneKeys.has(key)) return false
    }
    const involved = snapshot.involvedBotsByItem.get(item.id)
    if (!involved || involved.size === 0) return false
    for (const bot of involved) {
      if (!succeededBots.has(bot)) return false
    }
    return true
  }

  return {
    syncRelevantBots,
    computeItemInbox,
    computeItemInboxSnapshot,
    reconcileObservedActive,
    canAutoComplete,
    resetLedger,
    migrateItemIds,
    clearObservedActive
  }
}
