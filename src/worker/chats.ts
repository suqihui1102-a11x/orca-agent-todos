import type { OrcaWorkerApi } from 'orca/worker'
import type { TodoItem } from '../protocol'
import { hashText } from './disk'

const MAX_TRACKED_ITEMS = 120

export interface SavedChatEntry {
  chatId: string
  updatedAt: number
  title?: string
  primaryUrl?: string
}

export interface ItemChatMeta {
  title?: string
  primaryUrl?: string
}

export interface LedgerChatBindings {
  items: Record<string, Record<string, SavedChatEntry>>
  batchSync: Record<string, SavedChatEntry>
}

function chatStorageKey(ledgerPath: string): string {
  return `dispatchChats:${hashText(ledgerPath).slice(0, 16)}`
}

function isSavedChatEntry(v: unknown): v is SavedChatEntry {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const rec = v as Record<string, unknown>
  return typeof rec.chatId === 'string' && rec.chatId.trim().length > 0 && typeof rec.updatedAt === 'number'
}

function normalizeEntry(entry: SavedChatEntry): SavedChatEntry {
  const out: SavedChatEntry = { chatId: entry.chatId.trim(), updatedAt: entry.updatedAt }
  if (typeof entry.title === 'string' && entry.title.trim()) out.title = entry.title.trim()
  if (typeof entry.primaryUrl === 'string' && entry.primaryUrl.trim()) out.primaryUrl = entry.primaryUrl.trim()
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
      if (bot && isSavedChatEntry(entry)) {
        out.batchSync[bot] = normalizeEntry(entry)
      }
    }
  }
  return out
}

function collectCandidates(data: LedgerChatBindings, item: TodoItem) {
  // 主链接优先。某个 Bot 的同名历史可能属于多个工单，不能按时间猜测。
  const primaryUrl = (item.links[0]?.url || '').trim()
  const title = item.title.trim()
  const candidates = new Map<string, {
    urls: Map<string, SavedChatEntry>
    titles: Map<string, SavedChatEntry>
    conflicts: Set<string>
  }>()
  for (const botMap of Object.values(data.items)) {
    for (const [bot, entry] of Object.entries(botMap)) {
      let group = candidates.get(bot)
      if (!group) {
        group = { urls: new Map(), titles: new Map(), conflicts: new Set() }
        candidates.set(bot, group)
      }
      if (primaryUrl && entry.primaryUrl) {
        if (entry.primaryUrl === primaryUrl) group.urls.set(entry.chatId, entry)
        else group.conflicts.add(entry.chatId)
      } else if (title && title === entry.title) {
        group.titles.set(entry.chatId, entry)
      }
    }
  }
  for (const { titles, conflicts } of candidates.values()) {
    for (const id of conflicts) titles.delete(id)
  }
  return candidates
}

function resolveEntriesForItem(data: LedgerChatBindings, item: TodoItem): Record<string, SavedChatEntry> | undefined {
  const exact = data.items[item.id]
  if (exact && Object.keys(exact).length > 0) return exact

  const matched: Record<string, SavedChatEntry> = {}
  for (const [bot, { urls, titles }] of collectCandidates(data, item)) {
    const choices = urls.size ? urls : titles
    if (choices.size === 1) matched[bot] = choices.values().next().value!
  }
  return Object.keys(matched).length > 0 ? matched : undefined
}

function cloneBindings(b: LedgerChatBindings): LedgerChatBindings {
  const items: Record<string, Record<string, SavedChatEntry>> = {}
  for (const [itemId, botMap] of Object.entries(b.items)) {
    items[itemId] = {}
    for (const [bot, entry] of Object.entries(botMap)) {
      items[itemId][bot] = { ...entry }
    }
  }
  const batchSync: Record<string, SavedChatEntry> = {}
  for (const [bot, entry] of Object.entries(b.batchSync)) {
    batchSync[bot] = { ...entry }
  }
  return { items, batchSync }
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

  async function read(ledgerPath: string, options: { useCache?: boolean } = {}): Promise<LedgerChatBindings> {
    const key = chatStorageKey(ledgerPath)
    if (options.useCache && cache.has(key)) {
      return cloneBindings(cache.get(key)!)
    }
    try {
      const raw = await orca.storage.get(key)
      const norm = normalizeBindings(raw)
      cache.set(key, cloneBindings(norm))
      return norm
    } catch {
      return cache.has(key) ? cloneBindings(cache.get(key)!) : { items: {}, batchSync: {} }
    }
  }

  async function write(ledgerPath: string, next: LedgerChatBindings): Promise<void> {
    const key = chatStorageKey(ledgerPath)
    const pruned = pruneBindings(next)
    try {
      await orca.storage.set(key, pruned)
      cache.set(key, cloneBindings(pruned))
    } catch {
      // 会话映射持久化失败绝不阻塞已成功的派发，保持内存缓存可用
      cache.set(key, cloneBindings(pruned))
    }
  }

  async function getItemChat(ledgerPath: string, itemId: string, bot: string, item?: TodoItem): Promise<string> {
    const data = await read(ledgerPath)
    const exact = data.items[itemId]?.[bot]?.chatId
    if (exact) return exact
    if (item) {
      return resolveEntriesForItem(data, item)?.[bot]?.chatId ?? ''
    }
    return ''
  }

  async function findBestItemChat(
    ledgerPath: string,
    item: TodoItem,
    preferredBot?: string
  ): Promise<{ bot: string; chatId: string } | null> {
    const data = await read(ledgerPath)
    const entries = resolveEntriesForItem(data, item)
    if (!entries) return null
    if (preferredBot && entries[preferredBot]?.chatId) {
      return { bot: preferredBot, chatId: entries[preferredBot].chatId }
    }
    let best: { bot: string; entry: SavedChatEntry } | null = null
    for (const [bot, entry] of Object.entries(entries)) {
      if (!best || entry.updatedAt > best.entry.updatedAt) {
        best = { bot, entry }
      }
    }
    return best ? { bot: best.bot, chatId: best.entry.chatId } : null
  }

  async function getLiveChatExclusions(ledgerPath: string, item: TodoItem, bot: string): Promise<Set<string> | null> {
    const data = await read(ledgerPath, { useCache: true })
    const group = collectCandidates(data, item).get(bot)
    // 已有多个候选时，即使实时列表只返回其中一个，也不能靠标题补绑。
    if (group && (group.urls.size || group.titles.size) > 1) return null
    return group?.conflicts ?? new Set()
  }

  async function setItemChat(
    ledgerPath: string,
    itemId: string,
    bot: string,
    chatId: string,
    meta?: ItemChatMeta
  ): Promise<void> {
    const clean = chatId.trim()
    if (!itemId || !bot || !clean) return
    const data = await read(ledgerPath)
    if (!data.items[itemId]) data.items[itemId] = {}
    const prev = data.items[itemId][bot]
    const nextEntry: SavedChatEntry = {
      chatId: clean,
      updatedAt: Date.now(),
      ...(meta?.title?.trim() || prev?.title ? { title: (meta?.title?.trim() || prev?.title)! } : {}),
      ...(meta?.primaryUrl?.trim() || prev?.primaryUrl ? { primaryUrl: (meta?.primaryUrl?.trim() || prev?.primaryUrl)! } : {})
    }
    data.items[itemId][bot] = nextEntry
    await write(ledgerPath, data)
  }

  async function migrateItemChats(
    ledgerPath: string,
    oldId: string,
    newId: string,
    meta?: ItemChatMeta
  ): Promise<void> {
    if (!oldId || !newId || oldId === newId) return
    const data = await read(ledgerPath)
    const prevMap = data.items[oldId]
    if (!prevMap) return
    const merged: Record<string, SavedChatEntry> = { ...(data.items[newId] ?? {}) }
    for (const [bot, entry] of Object.entries(prevMap)) {
      const existing = merged[bot]
      if (!existing || entry.updatedAt >= existing.updatedAt) {
        merged[bot] = {
          ...entry,
          ...(meta?.title?.trim() ? { title: meta.title.trim() } : {}),
          ...(meta?.primaryUrl?.trim() ? { primaryUrl: meta.primaryUrl.trim() } : {})
        }
      }
    }
    data.items[newId] = merged
    delete data.items[oldId]
    await write(ledgerPath, data)
  }

  async function clearItemChat(ledgerPath: string, itemId: string, bot: string, chatId?: string): Promise<void> {
    const data = await read(ledgerPath)
    let dirty = false
    if (data.items[itemId]?.[bot]) {
      delete data.items[itemId][bot]
      if (Object.keys(data.items[itemId]).length === 0) {
        delete data.items[itemId]
      }
      dirty = true
    }
    // 同时清理旧 itemId 下指向同一失效 chatId 的条目，避免标题/链接兜底命中失效会话
    if (chatId) {
      for (const [key, botMap] of Object.entries(data.items)) {
        if (botMap[bot]?.chatId === chatId) {
          delete botMap[bot]
          if (Object.keys(botMap).length === 0) delete data.items[key]
          dirty = true
        }
      }
    }
    if (dirty) {
      await write(ledgerPath, data)
    }
  }

  async function getBatchSyncChat(ledgerPath: string, bot: string): Promise<string> {
    const data = await read(ledgerPath)
    return data.batchSync[bot]?.chatId ?? ''
  }

  async function setBatchSyncChat(ledgerPath: string, bot: string, chatId: string): Promise<void> {
    const clean = chatId.trim()
    if (!bot || !clean) return
    const data = await read(ledgerPath)
    data.batchSync[bot] = { chatId: clean, updatedAt: Date.now() }
    await write(ledgerPath, data)
  }

  async function clearBatchSyncChat(ledgerPath: string, bot: string): Promise<void> {
    const data = await read(ledgerPath)
    if (!data.batchSync[bot]) return
    delete data.batchSync[bot]
    await write(ledgerPath, data)
  }

  async function getVisibleItemChats(
    ledgerPath: string,
    items: TodoItem[],
    options: { useCache?: boolean } = {}
  ): Promise<Record<string, Record<string, string>> | undefined> {
    const data = await read(ledgerPath, options)
    const out: Record<string, Record<string, string>> = {}
    let count = 0
    for (const item of items) {
      const botMap = resolveEntriesForItem(data, item)
      if (!botMap) continue
      const flat: Record<string, string> = {}
      // 按最近更新时间降序写入，前端取首个即最近活跃会话
      const sorted = Object.entries(botMap).sort((a, b) => b[1].updatedAt - a[1].updatedAt)
      for (const [bot, entry] of sorted) {
        flat[bot] = entry.chatId
      }
      if (Object.keys(flat).length > 0) {
        out[item.id] = flat
        count++
      }
    }
    return count > 0 ? out : undefined
  }

  return {
    invalidateCache,
    getItemChat,
    findBestItemChat,
    getLiveChatExclusions,
    setItemChat,
    migrateItemChats,
    clearItemChat,
    getBatchSyncChat,
    setBatchSyncChat,
    clearBatchSyncChat,
    getVisibleItemChats
  }
}
