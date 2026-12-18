import type { OrcaWorkerApi } from 'orca/worker'
import type { DispatchIntent, TodoBoard, TodoItem } from '../protocol'
import { canonicalAnchor } from './dedupe'
import { hashText } from './disk'

const MAX_TRACKED_ITEMS = 120
const MAX_BATCH_SYNC_SENDS = 30

export type SavedChatEntry = {
  // 最后一个会话关闭后仍保留任务编号和派发历史。
  chatId?: string
  updatedAt: number
  chatIds?: string[]
  itemNumbers?: number[]
  lastDispatchedAt?: number
  lastIntent?: DispatchIntent
  /** 裁剪快照无法确认旧键是否已失效，保留实际迁移来源供下次核实。 */
  migratedFrom?: string
  migratedFromUpdatedAt?: number
  title?: string
  primaryUrl?: string
}

export interface ItemChatMeta {
  title?: string
  primaryUrl?: string
}

export type LedgerChatBindings = {
  items: Record<string, Record<string, SavedChatEntry>>
  batchSync: Record<string, { chatId: string; createdAt?: number; updatedAt: number; sendCount?: number }>
}

function chatStorageKey(ledgerPath: string): string {
  return `dispatchChats:${hashText(ledgerPath).slice(0, 16)}`
}

function isSavedChatEntry(v: unknown): v is SavedChatEntry {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const rec = v as Record<string, unknown>
  if (typeof rec.updatedAt !== 'number') return false
  if (rec.chatId === undefined) return Array.isArray(rec.itemNumbers) || typeof rec.lastDispatchedAt === 'number'
  return typeof rec.chatId === 'string' && rec.chatId.trim().length > 0
}

function normalizeEntry(entry: SavedChatEntry): SavedChatEntry {
  const out: SavedChatEntry = { updatedAt: entry.updatedAt }
  if (entry.chatId) out.chatId = entry.chatId.trim()
  if (typeof entry.title === 'string' && entry.title.trim()) out.title = entry.title.trim()
  if (typeof entry.primaryUrl === 'string' && entry.primaryUrl.trim()) out.primaryUrl = entry.primaryUrl.trim()
  if (Array.isArray(entry.chatIds)) out.chatIds = entry.chatIds.filter((id) => typeof id === 'string' && !!id)
  if (Array.isArray(entry.itemNumbers)) out.itemNumbers = entry.itemNumbers.filter((n) => Number.isSafeInteger(n) && n > 0)
  if (typeof entry.migratedFrom === 'string') out.migratedFrom = entry.migratedFrom
  if (typeof entry.migratedFromUpdatedAt === 'number') out.migratedFromUpdatedAt = entry.migratedFromUpdatedAt
  if (typeof entry.lastDispatchedAt === 'number') out.lastDispatchedAt = entry.lastDispatchedAt
  if (entry.lastIntent && ['check', 'delegate', 'draft', 'custom'].includes(entry.lastIntent)) out.lastIntent = entry.lastIntent
  return out
}

function normalizeBindings(raw: unknown): LedgerChatBindings {
  const out: LedgerChatBindings = { items: {}, batchSync: {} }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  const rec = raw as Record<string, unknown>

  if (rec.items && typeof rec.items === 'object' && !Array.isArray(rec.items)) {
    for (const [itemId, botMap] of Object.entries(rec.items as Record<string, unknown>)) {
      if (!itemId || !botMap || typeof botMap !== 'object' || Array.isArray(botMap)) continue
      const cleanBots: Record<string, SavedChatEntry> = {}
      for (const [bot, entry] of Object.entries(botMap as Record<string, unknown>)) {
        if (bot && isSavedChatEntry(entry)) {
          cleanBots[bot] = normalizeEntry(entry)
        }
      }
      if (Object.keys(cleanBots).length > 0) {
        out.items[itemId] = cleanBots
      }
    }
  }

  if (rec.batchSync && typeof rec.batchSync === 'object' && !Array.isArray(rec.batchSync)) {
    for (const [bot, entry] of Object.entries(rec.batchSync as Record<string, unknown>)) {
      if (bot && isSavedChatEntry(entry) && entry.chatId) {
        const { createdAt, sendCount } = entry as LedgerChatBindings['batchSync'][string]
        out.batchSync[bot] = {
          chatId: entry.chatId.trim(), updatedAt: entry.updatedAt,
          createdAt: typeof createdAt === 'number' ? createdAt : entry.updatedAt,
          sendCount: typeof sendCount === 'number' && Number.isSafeInteger(sendCount) && sendCount > 0 ? sendCount : 1
        }
      }
    }
  }
  return out
}

// 只允许指向具体消息、讨论或代码事项的永久链接，拒绝共享页面与整段私聊。
export function isItemAnchor(value: string): boolean {
  return canonicalAnchor(value) !== undefined
}

export function uniqueAnchors(items: TodoItem[]): Set<string> {
  const seen = new Set<string>()
  const duplicates = new Set<string>()
  for (const item of items) {
    for (const { url } of item.links) {
      if (seen.has(url)) duplicates.add(url)
      else if (isItemAnchor(url)) seen.add(url)
    }
  }
  for (const url of duplicates) seen.delete(url)
  return seen
}

// 记录唯一命中的旧键。同一 Bot 有多个候选时，即使会话相同也不能确定来源。
function legacyAliases(data: LedgerChatBindings, item: TodoItem, anchors: Set<string>, liveIds: Set<string>) {
  const urls = new Set(item.links.map((link) => link.url).filter((url) => anchors.has(url)))
  const aliases = new Map<string, string | null>()
  if (!urls.size) return aliases
  for (const [id, botMap] of Object.entries(data.items)) {
    if (id === item.id || liveIds.has(id)) continue
    for (const [bot, entry] of Object.entries(botMap)) {
      if (!entry.primaryUrl || !urls.has(entry.primaryUrl)) continue
      aliases.set(bot, aliases.has(bot) ? null : id)
    }
  }
  return aliases
}

function resolveEntriesForItem(data: LedgerChatBindings, item: TodoItem, anchors: Set<string>, liveIds: Set<string>) {
  const matched: Record<string, SavedChatEntry & { sourceItemId?: string }> = { ...data.items[item.id] }
  for (const [bot, id] of legacyAliases(data, item, anchors, liveIds)) {
    if (id) matched[bot] ??= { ...data.items[id][bot], sourceItemId: id }
  }
  return matched
}

function pruneBindings(b: LedgerChatBindings): LedgerChatBindings {
  const entries = Object.entries(b.items)
  if (entries.length <= MAX_TRACKED_ITEMS) return b
  // 按最近更新时间保留最新的 MAX_TRACKED_ITEMS 条待办会话映射，防止插件存储无限增长
  const ranked = entries
    .map(([itemId, botMap]) => ({
      itemId,
      botMap,
      latest: Math.max(...Object.values(botMap).map((e) => e.updatedAt), 0)
    }))
    .sort((a, b2) => b2.latest - a.latest)
    .slice(0, MAX_TRACKED_ITEMS)
  const prunedItems: Record<string, Record<string, SavedChatEntry>> = {}
  for (const r of ranked) prunedItems[r.itemId] = r.botMap
  return { items: prunedItems, batchSync: b.batchSync }
}

/** 持久化管理「待办/批量同步 ↔ Bot 独立会话 ID」绑定，空闲轮询零 storage.get */
export function createDispatchChatStore(orca: OrcaWorkerApi) {
  const cache = new Map<string, LedgerChatBindings>()

  function invalidateCache(ledgerPath?: string): void {
    if (ledgerPath) cache.delete(chatStorageKey(ledgerPath))
    else cache.clear()
  }

  const writes = new Map<string, Promise<void>>()

  async function read(ledgerPath: string, useCache = false): Promise<LedgerChatBindings> {
    const key = chatStorageKey(ledgerPath)
    await writes.get(key)
    if (useCache && cache.has(key)) return cache.get(key)!
    const data = normalizeBindings(await orca.storage.get(key))
    if (!writes.has(key)) cache.set(key, data)
    return data
  }

  // 仅读改写持有同一台账的队列。读失败不得用空数据覆盖持久化记录。
  async function update(ledgerPath: string, mutate: (data: LedgerChatBindings) => boolean): Promise<void> {
    const key = chatStorageKey(ledgerPath)
    const op = (writes.get(key) ?? Promise.resolve()).then(async () => {
      const data = normalizeBindings(await orca.storage.get(key))
      if (!mutate(data)) return
      const next = pruneBindings(data)
      await orca.storage.set(key, next)
      cache.set(key, next)
    })
    const tail = op.catch(() => undefined)
    writes.set(key, tail)
    try {
      await op
    } finally {
      if (writes.get(key) === tail) writes.delete(key)
    }
  }

  async function getItemEntries(ledgerPath: string, item: TodoItem, anchors: Set<string>, liveIds: Set<string>) {
    return resolveEntriesForItem(await read(ledgerPath), item, anchors, liveIds)
  }

  async function setItemChat(
    ledgerPath: string,
    item: TodoItem,
    bot: string,
    chatId: string,
    options: { anchors: Set<string>; intent?: DispatchIntent; itemNumber?: number; liveIds?: Set<string>; deferPrune?: boolean }
  ): Promise<void> {
    const { anchors, intent, itemNumber, liveIds = new Set<string>() } = options
    const deferPrune = options.deferPrune || !liveIds.has(item.id)
    await update(ledgerPath, (data) => {
      const exact = data.items[item.id]?.[bot]
      const candidate = legacyAliases(data, item, anchors, liveIds).get(bot)
      // 延迟清理只认实际迁移过的版本，旧键有新派发时保留。
      const aliasId = candidate && (!exact || (exact.migratedFrom === candidate &&
        exact.migratedFromUpdatedAt === data.items[candidate][bot].updatedAt)) ? candidate : undefined
      const prev = exact ?? (aliasId ? data.items[aliasId][bot] : undefined)
      const chatIds = new Set(prev?.chatIds)
      if (prev?.chatId) chatIds.add(prev.chatId)
      chatIds.delete(chatId)
      chatIds.add(chatId)
      const itemNumbers = new Set(prev?.itemNumbers)
      if (itemNumber) itemNumbers.add(itemNumber)
      const primaryUrl = item.links.find((l) => anchors.has(l.url))?.url
      const now = Date.now()
      data.items[item.id] ??= {}
      data.items[item.id][bot] = {
        chatId, updatedAt: now, title: item.title,
        ...(primaryUrl ? { primaryUrl } : {}),
        ...(aliasId && deferPrune ? {
          migratedFrom: aliasId, migratedFromUpdatedAt: data.items[aliasId][bot].updatedAt
        } : {}),
        chatIds: [...chatIds], itemNumbers: [...itemNumbers],
        lastDispatchedAt: now, ...(intent ? { lastIntent: intent } : {})
      }
      if (aliasId && !deferPrune) {
        delete data.items[aliasId][bot]
        if (!Object.keys(data.items[aliasId]).length) delete data.items[aliasId]
      }
      return true
    })
  }

  async function migrateItemChats(ledgerPath: string, oldId: string, newId: string, meta: ItemChatMeta): Promise<void> {
    await update(ledgerPath, (data) => {
      const prevMap = data.items[oldId]
      if (!prevMap) return false
      const merged = data.items[newId] ?? {}
      for (const [bot, entry] of Object.entries(prevMap)) {
        if (!merged[bot] || entry.updatedAt >= merged[bot].updatedAt) merged[bot] = normalizeEntry({ ...entry, ...meta })
      }
      data.items[newId] = merged
      delete data.items[oldId]
      return true
    })
  }

  async function clearItemChat(ledgerPath: string, itemId: string, bot: string, chatId: string): Promise<void> {
    await update(ledgerPath, (data) => {
      const entry = data.items[itemId]?.[bot]
      if (!entry || (entry.chatId !== chatId && !entry.chatIds?.includes(chatId))) return false
      entry.chatIds = (entry.chatIds ?? []).filter((id) => id !== chatId)
      if (entry.chatId === chatId) {
        const previous = entry.chatIds.at(-1)
        if (previous) entry.chatId = previous
        else delete entry.chatId
      }
      return true
    })
  }

  async function getBatchSyncChat(ledgerPath: string, bot: string): Promise<string> {
    const entry = (await read(ledgerPath)).batchSync[bot]
    const now = Date.now()
    if (!entry || new Date(entry.createdAt ?? entry.updatedAt).toDateString() !== new Date(now).toDateString() ||
        (entry.sendCount ?? 1) >= MAX_BATCH_SYNC_SENDS) return ''
    return entry.chatId
  }

  async function setBatchSyncChat(ledgerPath: string, bot: string, chatId: string, fresh = false): Promise<void> {
    await update(ledgerPath, (data) => {
      const now = Date.now()
      const prev = data.batchSync[bot]
      const reuse = !fresh && prev?.chatId === chatId
      data.batchSync[bot] = {
        chatId, updatedAt: now,
        createdAt: reuse ? prev.createdAt ?? prev.updatedAt : now,
        sendCount: reuse ? (prev.sendCount ?? 1) + 1 : 1
      }
      return true
    })
  }

  async function getVisibleItemChats(
    ledgerPath: string,
    items: TodoItem[],
    options: { useCache?: boolean } = {}
  ): Promise<Pick<TodoBoard, 'itemChats' | 'lastDispatches'>> {
    const data = await read(ledgerPath, options.useCache).catch(() => cache.get(chatStorageKey(ledgerPath)))
    if (!data || !Object.keys(data.items).length) return {}
    const anchors = uniqueAnchors(items)
    const liveIds = new Set(items.map((i) => i.id))
    const itemChats: NonNullable<TodoBoard['itemChats']> = {}
    const lastDispatches: NonNullable<TodoBoard['lastDispatches']> = {}
    for (const item of items) {
      const entries = Object.entries(resolveEntriesForItem(data, item, anchors, liveIds))
      if (!entries.length) continue
      entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt)
      for (const [bot, entry] of entries) {
        if (!entry.chatId) continue
        itemChats[item.id] ??= {}
        itemChats[item.id][bot] = entry.chatId
        if (entry.lastDispatchedAt && !lastDispatches[item.id]) {
          lastDispatches[item.id] = { bot, chatId: entry.chatId, at: entry.lastDispatchedAt }
        }
      }
    }
    return {
      ...(Object.keys(itemChats).length ? { itemChats } : {}),
      ...(Object.keys(lastDispatches).length ? { lastDispatches } : {})
    }
  }

  return {
    invalidateCache,
    getItemEntries,
    setItemChat,
    migrateItemChats,
    clearItemChat,
    getBatchSyncChat,
    setBatchSyncChat,
    getVisibleItemChats
  }
}
