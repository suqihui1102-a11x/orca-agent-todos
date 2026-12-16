import type { OrcaWorkerApi } from 'orca/worker'
import type { TodoItem } from '../protocol'
import { hashText } from './disk'

const MAX_TRACKED_ITEMS = 120

export interface SavedChatEntry {
  chatId: string
  updatedAt: number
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
          cleanBots[bot] = { chatId: entry.chatId.trim(), updatedAt: entry.updatedAt }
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
        out.batchSync[bot] = { chatId: entry.chatId.trim(), updatedAt: entry.updatedAt }
      }
    }
  }
  return out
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

  async function getItemChat(ledgerPath: string, itemId: string, bot: string): Promise<string> {
    const data = await read(ledgerPath)
    return data.items[itemId]?.[bot]?.chatId ?? ''
  }

  async function setItemChat(ledgerPath: string, itemId: string, bot: string, chatId: string): Promise<void> {
    const clean = chatId.trim()
    if (!itemId || !bot || !clean) return
    const data = await read(ledgerPath)
    if (!data.items[itemId]) data.items[itemId] = {}
    data.items[itemId][bot] = { chatId: clean, updatedAt: Date.now() }
    await write(ledgerPath, data)
  }

  async function clearItemChat(ledgerPath: string, itemId: string, bot: string): Promise<void> {
    const data = await read(ledgerPath)
    if (!data.items[itemId]?.[bot]) return
    delete data.items[itemId][bot]
    if (Object.keys(data.items[itemId]).length === 0) {
      delete data.items[itemId]
    }
    await write(ledgerPath, data)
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
      const botMap = data.items[item.id]
      if (!botMap) continue
      const flat: Record<string, string> = {}
      for (const [bot, entry] of Object.entries(botMap)) {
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
    setItemChat,
    clearItemChat,
    getBatchSyncChat,
    setBatchSyncChat,
    clearBatchSyncChat,
    getVisibleItemChats
  }
}
