import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { OrcaWorkerApi } from 'orca/worker'
import type { DispatchIntent, TodoBoard, TodoItem } from '../protocol'
import { canonicalAnchor } from './dedupe'
import { hashText } from './disk'

const MAX_TRACKED_ITEMS = 120
const MAX_MIGRATIONS = 20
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

export type LedgerChatBindings = {
  appliedMigrations?: string[]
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

  if (Array.isArray(rec.appliedMigrations)) {
    out.appliedMigrations = rec.appliedMigrations.filter((id): id is string => typeof id === 'string').slice(-MAX_MIGRATIONS)
  }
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

// 只有同一 Bot、同一唯一链接且版本仍匹配的父键才是延迟清理的副本。
function currentAlias(entries: Map<string, SavedChatEntry>): string | undefined {
  const candidates = new Set(entries.keys())
  for (const child of entries.values()) {
    if (!child.migratedFrom) continue
    const parent = entries.get(child.migratedFrom)
    if (parent && parent.primaryUrl === child.primaryUrl && parent.updatedAt === child.migratedFromUpdatedAt) {
      candidates.delete(child.migratedFrom)
    }
  }
  return candidates.size === 1 ? candidates.values().next().value : undefined
}

function itemUrls(item: TodoItem, anchors: Set<string>) {
  return new Set(item.links.map((link) => link.url).filter((url) => anchors.has(url)))
}

function legacyAliases(
  data: LedgerChatBindings, urls: Set<string>,
  eligible: (id: string, url: string) => boolean
) {
  const aliases = new Map<string, Map<string, SavedChatEntry>>()
  if (!urls.size) return aliases
  for (const [id, botMap] of Object.entries(data.items)) {
    for (const [bot, entry] of Object.entries(botMap)) {
      if (!entry.primaryUrl || !urls.has(entry.primaryUrl) || !eligible(id, entry.primaryUrl)) continue
      const entries = aliases.get(bot) ?? new Map<string, SavedChatEntry>()
      entries.set(id, entry)
      aliases.set(bot, entries)
    }
  }
  return aliases
}

function removeBinding(items: LedgerChatBindings['items'], id: string, bot: string) {
  delete items[id][bot]
  if (!Object.keys(items[id]).length) delete items[id]
}

function resolveEntriesForItem(data: LedgerChatBindings, item: TodoItem, anchors: Set<string>, liveIds: Set<string>) {
  const matched: Record<string, SavedChatEntry & { sourceItemId?: string }> = { ...data.items[item.id] }
  for (const [bot, entries] of legacyAliases(data, itemUrls(item, anchors), (id) => !liveIds.has(id))) {
    const id = currentAlias(entries)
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
  return { ...b, items: prunedItems }
}

type PendingMigration = {
  id: string
  moves: [string, string][]
  refreshes: string[]
  deleted: Set<string>
  deletedAnchors: Map<string, Set<string>>
  inserted: Set<string>
  prevUrlsById: Map<string, Set<string>>
  prevAllUrlsById: Map<string, Set<string>>
  anchors: Set<string>
  items: Map<string, { id: string; title: string; urls: string[]; allUrls: Set<string> }>
}

function linksChanged(before: TodoItem, after: TodoItem) {
  return before.links.length !== after.links.length || before.links.some(({ url }, i) => url !== after.links[i].url)
}

// 重放只需要变更前的链接归属和提交后的唯一锚点，不保留整份任务正文。
export function createChatMigration(
  saved: Map<string, TodoItem>, prevItems: TodoItem[], items: TodoItem[]
): PendingMigration {
  const anchors = uniqueAnchors(items)
  const prevAnchors = uniqueAnchors(prevItems)
  const moves: [string, string][] = []
  for (const [id, item] of saved) {
    if (id !== item.id) moves.push([id, item.id])
  }
  const refreshes: string[] = []
  for (const item of prevItems) {
    const after = saved.get(item.id)
    if (after?.id !== item.id) continue
    // 其他任务增删同一链接，也会改变本任务的唯一锚点。
    if (linksChanged(item, after) || item.links.some(({ url }) => prevAnchors.has(url) !== anchors.has(url))) {
      refreshes.push(item.id)
    }
  }
  const kept = new Set(prevItems.map((item) => saved.get(item.id)?.id).filter((id): id is string => !!id))
  const deletedItems = prevItems.filter((item) => !saved.has(item.id))
  const deletedAnchors = new Map<string, Set<string>>()
  for (const item of deletedItems) {
    const urls = itemUrls(item, prevAnchors)
    if (urls.size) deletedAnchors.set(item.id, urls)
  }
  return {
    id: randomUUID().slice(0, 12),
    moves,
    refreshes,
    deleted: new Set(deletedItems.map((item) => item.id)),
    deletedAnchors,
    inserted: new Set(items.filter((item) => !kept.has(item.id)).map((item) => item.id)),
    prevUrlsById: new Map(prevItems.map((item) => [item.id, itemUrls(item, anchors)])),
    prevAllUrlsById: new Map(prevItems.map((item) => [item.id, new Set(item.links.map((link) => link.url))])),
    anchors,
    items: new Map(items.map((item) => [item.id, {
      id: item.id, title: item.title, urls: [...itemUrls(item, anchors)],
      allUrls: new Set(item.links.map((link) => link.url))
    }]))
  }
}

// 所有来源都从旧快照取，目标键可能正好是另一条待办的来源键。
function applyMigration(data: LedgerChatBindings, migration: PendingMigration): boolean {
  if (data.appliedMigrations?.includes(migration.id)) return false
  const { moves, refreshes, deleted, deletedAnchors, inserted, prevUrlsById, prevAllUrlsById, anchors, items } = migration
  const old = data.items
  const baseId = (id: string) => id.replace(/^(td_[0-9a-f]{10})_\d+$/, '$1')
  // 只有同种子组成员变化（删、增、改名进出）触发后缀顺移时才可能存在占位挤占；纯分区换位或正常改名的存活任务不借出会话。
  const changedBases = new Set([
    ...deleted,
    ...inserted,
    ...moves.filter(([a, b]) => baseId(a) !== baseId(b)).flatMap(([a, b]) => [a, b])
  ].map(baseId))
  const shifted = new Set(moves.filter(([a, b]) => baseId(a) === baseId(b) && changedBases.has(baseId(a))).map(([a]) => a))
  const sameSeedTargets = new Set(moves.filter(([a, b]) => baseId(a) === baseId(b)).map(([, b]) => b))
  const shiftedTargets = new Set(moves.filter(([a]) => shifted.has(a)).map(([, b]) => b))
  // 只有顺移后恰好回到原被占键（id === ownerId）且唯一链接匹配的同种子项，才确认为原任务归位。
  const canRescueFor = (id: string, ownerId: string) => id === ownerId && shiftedTargets.has(ownerId)
  const vacated = new Set([...deleted, ...shifted])
  const affected = new Set([...deleted, ...moves.map(([id]) => id), ...moves.map(([, id]) => id)])
  if (![...affected, ...refreshes].some((id) => old[id]) && !deletedAnchors.size) return false
  const next = { ...old }
  for (const id of affected) delete next[id]
  const pruneChain = (startId: string, bot: string, startEntry: SavedChatEntry) => {
    let cur = startEntry
    const seen = new Set<string>([startId])
    while (cur.migratedFrom && !seen.has(cur.migratedFrom)) {
      const parentId = cur.migratedFrom
      seen.add(parentId)
      if (prevAllUrlsById.has(parentId) && !deleted.has(parentId)) break
      const parent = old[parentId]?.[bot]
      if (!parent || parent.updatedAt !== cur.migratedFromUpdatedAt) break
      if (next[parentId]?.[bot] === parent) {
        next[parentId] = { ...next[parentId] }
        removeBinding(next, parentId, bot)
      }
      cur = parent
    }
  }
  // 删除任务时一并清理直接绑定与经由唯一链接关联的已核实迁移链，避免旧键被后续新建同链接任务错误继承。
  for (const delId of deleted) {
    for (const [bot, entry] of Object.entries(old[delId] ?? {})) {
      pruneChain(delId, bot, entry)
    }
    const delUrls = deletedAnchors.get(delId)
    if (!delUrls?.size) continue
    for (const [bot, entries] of legacyAliases(data, delUrls, (id) => !prevAllUrlsById.has(id))) {
      if (old[delId]?.[bot]) continue
      const source = currentAlias(entries)
      if (!source) continue
      const entry = entries.get(source)!
      if (next[source]?.[bot] === entry) {
        next[source] = { ...next[source] }
        removeBinding(next, source, bot)
      }
      pruneChain(source, bot, entry)
    }
  }

  const sameBaseHasUrl = (id: string, url: string, checkRescue = false) => {
    const base = baseId(id)
    for (const item of items.values()) {
      if (baseId(item.id) !== base || !item.allUrls.has(url)) continue
      if (checkRescue ? !canRescueFor(id, item.id) : !sameSeedTargets.has(item.id)) continue
      return true
    }
    return false
  }
  // 旧 ID 被挤占时，唯一链接不属于占位任务的会话只能按链接找回本次顺移方向一致的同种子兄弟任务；纯换位无法确认归属时不自动转交。
  function eligible(id: string, url: string, ownerId?: string) {
    const prevUrls = prevUrlsById.get(id)
    if (!prevUrls) return true
    if (!vacated.has(id) || prevUrls.has(url)) return false
    return ownerId ? canRescueFor(id, ownerId) : sameBaseHasUrl(id, url, true)
  }
  const hasVerifiedTargetBinding = (target: string, item: { id: string; urls: string[]; allUrls: Set<string> }) => {
    if (!prevAllUrlsById.has(target)) {
      for (const entry of Object.values(old[target] ?? {})) {
        if (entry.primaryUrl && item.allUrls.has(entry.primaryUrl)) return true
      }
    }
    return item.urls.length > 0 && legacyAliases(data, new Set(item.urls), (k, url) => eligible(k, url, item.id)).size > 0
  }
  const unverified = new Set<string>()
  const unverifiedOwners = new Set<string>()
  for (const [id, target] of moves) {
    if (!old[id]) continue
    const item = items.get(target)!
    const entries = Object.entries(old[id])
    const sourceHasMismatch = entries.some(([, e]) => !!(e.primaryUrl && !prevAllUrlsById.get(id)?.has(e.primaryUrl)))
    // 同种子顺移且来源存在链接失配时，先保护目标键上未失配的孤立绑定，避免被已删除任务的失配会话覆盖。
    if (shifted.has(id) && sourceHasMismatch && !prevAllUrlsById.has(target) && old[target]) {
      for (const [tBot, tEntry] of Object.entries(old[target])) {
        if (tEntry.primaryUrl && !item.allUrls.has(tEntry.primaryUrl)) continue
        if (tEntry.primaryUrl && anchors.has(tEntry.primaryUrl)) continue
        next[target] ??= {}
        next[target][tBot] = normalizeEntry({ ...tEntry, title: item.title, primaryUrl: item.urls[0] })
      }
    }
    for (const [bot, entry] of entries) {
      const verifiedSource = !!(entry.primaryUrl && prevAllUrlsById.get(id)?.has(entry.primaryUrl))
      const mismatch = !!(entry.primaryUrl && !verifiedSource)
      const displaced = shifted.has(id) && mismatch
      const swapAmbiguous = !displaced && baseId(id) === baseId(target) && mismatch && sameBaseHasUrl(id, entry.primaryUrl!)
      const unprovenShift = shifted.has(id) && !verifiedSource
      // 同种子顺移或同种子换位且旧链接落在兄弟任务上时，来源绑定归属不明一律停迁，顺移场景再由唯一锚点找回。
      if (displaced || swapAmbiguous) continue
      const targetEntry = unprovenShift && !prevAllUrlsById.has(target) ? old[target]?.[bot] : undefined
      if (targetEntry?.primaryUrl && item.allUrls.has(targetEntry.primaryUrl) && !anchors.has(targetEntry.primaryUrl)) {
        next[target] ??= {}
        next[target][bot] = normalizeEntry({ ...targetEntry, title: item.title, primaryUrl: item.urls[0] })
        continue
      }
      if (unprovenShift && (hasVerifiedTargetBinding(target, item) || (!prevAllUrlsById.has(target) && !!old[target]))) continue
      next[target] ??= {}
      next[target][bot] = normalizeEntry({ ...entry, title: item.title, primaryUrl: item.urls[0] })
      if (unprovenShift) {
        unverified.add(`${target}\0${bot}`)
        unverifiedOwners.add(target)
      }
    }
  }

  for (const id of refreshes) {
    if (!old[id]) continue
    const primaryUrl = items.get(id)!.urls[0]
    for (const [bot, entry] of Object.entries(old[id])) {
      if (entry.primaryUrl === primaryUrl || (entry.primaryUrl && !prevAllUrlsById.get(id)?.has(entry.primaryUrl))) continue
      if (next[id] === old[id]) next[id] = { ...old[id] }
      next[id][bot] = normalizeEntry({ ...entry, primaryUrl })
    }
  }

  const affectedUrls = new Set<string>()
  for (const id of affected) {
    for (const { primaryUrl } of Object.values(old[id] ?? {})) {
      if (primaryUrl && anchors.has(primaryUrl) && eligible(id, primaryUrl)) affectedUrls.add(primaryUrl)
    }
  }
  for (const owner of items.values()) {
    if (!owner.urls.some((url) => affectedUrls.has(url)) && !unverifiedOwners.has(owner.id)) continue
    const primaryUrl = owner.urls[0]
    for (const [bot, entries] of legacyAliases(data, new Set(owner.urls), (id, url) => eligible(id, url, owner.id))) {
      const replace = unverified.has(`${owner.id}\0${bot}`)
      if (!replace && ![...entries.keys()].some((id) => affected.has(id))) continue
      const source = currentAlias(entries)
      // 被覆盖的是独立候选时，不能让剩余旧键变成唯一匹配。只清理旧快照中的同组条目。
      for (const [id, entry] of entries) {
        if (next[id]?.[bot] !== entry) continue
        next[id] = { ...next[id] }
        removeBinding(next, id, bot)
      }
      if (!source) {
        if (replace && next[owner.id]?.[bot]) removeBinding(next, owner.id, bot)
        continue
      }
      if (next[owner.id]?.[bot] && !replace) continue
      const entry = entries.get(source)!
      next[owner.id] = {
        ...next[owner.id],
        [bot]: normalizeEntry({ ...entry, title: owner.title, primaryUrl })
      }
    }
  }
  if (isDeepStrictEqual(next, old)) return false
  data.items = next
  data.appliedMigrations = [...(data.appliedMigrations ?? []).slice(1 - MAX_MIGRATIONS), migration.id]
  return true
}

/** 持久化管理「待办/批量同步 ↔ Bot 独立会话 ID」绑定，空闲轮询零 storage.get */
export function createDispatchChatStore(orca: OrcaWorkerApi) {
  const cache = new Map<string, LedgerChatBindings>()
  const failedSyncChats = new Set<string>()

  function invalidateCache(ledgerPath?: string): void {
    if (ledgerPath) cache.delete(chatStorageKey(ledgerPath))
    else cache.clear()
  }

  const writes = new Map<string, Promise<void>>()
  const pendingMigrations = new Map<string, PendingMigration[]>()

  function replay(ledgerPath: string, data: LedgerChatBindings): boolean {
    const pending = pendingMigrations.get(ledgerPath)
    if (!pending) return false
    // 先核对持久化回执，不能把本次内存重放生成的 ID 当作写入成功。
    // 同一台账按序写入，最后一条已确认回执之前的空操作也已完成。
    let start = pending.length
    while (start && !data.appliedMigrations?.includes(pending[start - 1].id)) start--
    if (start) pending.splice(0, start)
    if (!pending.length) {
      pendingMigrations.delete(ledgerPath)
      return false
    }
    let changed = false
    for (const migration of pending) {
      if (applyMigration(data, migration)) changed = true
    }
    return changed
  }

  async function read(
    ledgerPath: string, options: { useCache?: boolean; allowCachedOnError?: boolean } = {}
  ): Promise<LedgerChatBindings> {
    const key = chatStorageKey(ledgerPath)
    await writes.get(key)
    let data = options.useCache ? cache.get(key) : undefined
    if (!data) {
      try {
        data = normalizeBindings(await orca.storage.get(key))
        if (!writes.has(key)) cache.set(key, data)
      } catch (e) {
        data = options.allowCachedOnError ? cache.get(key) : undefined
        if (!data) throw e
      }
    }
    // 缓存只存已落盘的快照，避免重复读取时再次交换 ID。
    if (!pendingMigrations.has(ledgerPath)) return data
    const view = { ...data }
    replay(ledgerPath, view)
    return view
  }

  // 失败迁移在释放队列前入队，之后的写入必须先重放，不能用空数据覆盖持久化记录。
  async function update(
    ledgerPath: string, change: PendingMigration | ((data: LedgerChatBindings) => boolean)
  ): Promise<void> {
    const key = chatStorageKey(ledgerPath)
    const op = (writes.get(key) ?? Promise.resolve()).then(async () => {
      const data = normalizeBindings(await orca.storage.get(key))
      if (typeof change !== 'function') cache.set(key, { ...data })
      else if (pendingMigrations.has(ledgerPath)) cache.set(key, structuredClone(data))
      const hadPending = replay(ledgerPath, data)
      const changed = typeof change === 'function' ? change(data) : applyMigration(data, change)
      if (!changed && !hadPending) {
        pendingMigrations.delete(ledgerPath)
        return
      }
      const next = pruneBindings(data)
      await orca.storage.set(key, next)
      pendingMigrations.delete(ledgerPath)
      cache.set(key, next)
    })
    const tail = op.catch(() => {
      if (typeof change !== 'function' && (change.moves.length || change.deleted.size || change.refreshes.length)) {
        const pending = pendingMigrations.get(ledgerPath) ?? []
        pending.push(change)
        pendingMigrations.set(ledgerPath, pending)
      }
    })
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
      const aliases = legacyAliases(data, itemUrls(item, anchors), (id) => id !== item.id && !liveIds.has(id)).get(bot)
      const candidate = aliases && currentAlias(aliases)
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
      if (aliasId && aliases && !deferPrune) {
        for (const id of aliases.keys()) removeBinding(data.items, id, bot)
      }
      return true
    })
  }

  function needsMigration(saved: Map<string, TodoItem>, prevItems: TodoItem[], items: TodoItem[]) {
    return prevItems.length !== items.length || prevItems.some((item) => {
      const after = saved.get(item.id)
      return after?.id !== item.id || linksChanged(item, after)
    })
  }

  // 队列满时，下一次变更 ID 或链接前必须先落盘。
  function flushIfFull(ledgerPath: string, saved: Map<string, TodoItem>, prevItems: TodoItem[], items: TodoItem[]) {
    if ((pendingMigrations.get(ledgerPath)?.length ?? 0) >= MAX_MIGRATIONS && needsMigration(saved, prevItems, items)) {
      return update(ledgerPath, () => false)
    }
  }

  async function migrateItemChats(
    ledgerPath: string,
    saved: Map<string, TodoItem>,
    prevItems: TodoItem[],
    items: TodoItem[]
  ): Promise<void> {
    if (!needsMigration(saved, prevItems, items)) {
      if (pendingMigrations.has(ledgerPath)) await update(ledgerPath, () => false)
      return
    }
    await update(ledgerPath, createChatMigration(saved, prevItems, items))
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
    if (!entry || failedSyncChats.has(JSON.stringify([ledgerPath, bot, entry.chatId])) ||
        new Date(entry.createdAt ?? entry.updatedAt).toDateString() !== new Date(now).toDateString() ||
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
    }).catch((e) => {
      // 消息已送达但计数未落盘，本进程不再复用该会话。
      failedSyncChats.add(JSON.stringify([ledgerPath, bot, chatId]))
      throw e
    })
  }

  async function getVisibleItemChatState(
    ledgerPath: string,
    items: TodoItem[],
    options: { useCache?: boolean; strict?: boolean } = {}
  ): Promise<Pick<TodoBoard, 'itemChats' | 'lastDispatches'> & { ok: boolean; entriesByItem: Record<string, Record<string, SavedChatEntry>> }> {
    const data = await read(ledgerPath, {
      useCache: options.useCache,
      allowCachedOnError: !options.strict
    }).catch(() => undefined)
    if (!data) return { ok: false, entriesByItem: {} }
    if (!Object.keys(data.items).length) return { ok: true, entriesByItem: {} }
    const anchors = uniqueAnchors(items)
    const liveIds = new Set(items.map((i) => i.id))

    // 单趟构建「唯一原始链接 → Bot → 历史任务映射」反向索引，并记录存储原序保证等时间戳下与旧版遍历顺序完全一致
    const deadByUrl = new Map<string, Map<string, Map<string, SavedChatEntry>>>()
    const botFirstOrder = new Map<string, number>()
    let scanSeq = 0
    if (anchors.size > 0) {
      for (const [id, botMap] of Object.entries(data.items)) {
        if (liveIds.has(id)) continue
        for (const [bot, entry] of Object.entries(botMap)) {
          if (!entry.primaryUrl || !anchors.has(entry.primaryUrl)) continue
          const orderKey = `${id}\0${bot}`
          if (!botFirstOrder.has(orderKey)) botFirstOrder.set(orderKey, scanSeq++)
          let byBot = deadByUrl.get(entry.primaryUrl)
          if (!byBot) {
            byBot = new Map()
            deadByUrl.set(entry.primaryUrl, byBot)
          }
          let byId = byBot.get(bot)
          if (!byId) {
            byId = new Map()
            byBot.set(bot, byId)
          }
          byId.set(id, entry)
        }
      }
    }

    const itemChats: NonNullable<TodoBoard['itemChats']> = {}
    const lastDispatches: NonNullable<TodoBoard['lastDispatches']> = {}
    const entriesByItem: Record<string, Record<string, SavedChatEntry>> = {}
    for (const item of items) {
      const direct = data.items[item.id]
      const matched = new Map<string, { entry: SavedChatEntry; order: number }>()
      let directOrder = -1_000_000
      if (direct) {
        for (const [bot, entry] of Object.entries(direct)) {
          matched.set(bot, { entry, order: directOrder++ })
        }
      }

      if (deadByUrl.size > 0 && item.links.length > 0) {
        let singleHit: Map<string, Map<string, SavedChatEntry>> | undefined
        let mergedHit: Map<string, Map<string, SavedChatEntry>> | undefined
        let seenUrls: Set<string> | undefined
        for (const link of item.links) {
          if (!anchors.has(link.url)) continue
          if (seenUrls?.has(link.url)) continue
          const byBot = deadByUrl.get(link.url)
          if (!byBot) continue
          if (!singleHit && !mergedHit) {
            singleHit = byBot
            seenUrls = new Set([link.url])
          } else {
            seenUrls!.add(link.url)
            if (!mergedHit) {
              mergedHit = new Map()
              for (const [bot, entries] of singleHit!) mergedHit.set(bot, new Map(entries))
            }
            for (const [bot, entries] of byBot) {
              let dest = mergedHit.get(bot)
              if (!dest) {
                dest = new Map()
                mergedHit.set(bot, dest)
              }
              for (const [oldId, entry] of entries) dest.set(oldId, entry)
            }
          }
        }
        const aliases = mergedHit ?? singleHit
        if (aliases) {
          for (const [bot, entries] of aliases) {
            if (matched.has(bot)) continue
            const id = currentAlias(entries)
            if (id) {
              // 保留该 Bot 在原始存储扫描中首次出现的顺序，保证 updatedAt 相同时与旧版完全等价
              let minOrder = Number.MAX_SAFE_INTEGER
              for (const oldId of entries.keys()) {
                const ord = botFirstOrder.get(`${oldId}\0${bot}`)
                if (ord !== undefined && ord < minOrder) minOrder = ord
              }
              matched.set(bot, { entry: data.items[id][bot], order: minOrder })
            }
          }
        }
      }

      if (!matched.size) continue
      const entries = Array.from(matched.entries())
      entries.sort((a, b) => b[1].entry.updatedAt - a[1].entry.updatedAt || a[1].order - b[1].order)
      for (const [bot, { entry }] of entries) {
        entriesByItem[item.id] ??= {}
        entriesByItem[item.id][bot] = entry
        if (!entry.chatId) continue
        itemChats[item.id] ??= {}
        itemChats[item.id][bot] = entry.chatId
        if (entry.lastDispatchedAt && !lastDispatches[item.id]) {
          lastDispatches[item.id] = { bot, chatId: entry.chatId, at: entry.lastDispatchedAt }
        }
      }
    }
    return {
      ok: true,
      ...(Object.keys(itemChats).length ? { itemChats } : {}),
      ...(Object.keys(lastDispatches).length ? { lastDispatches } : {}),
      entriesByItem
    }
  }

  async function getVisibleItemChats(
    ledgerPath: string,
    items: TodoItem[],
    options: { useCache?: boolean } = {}
  ): Promise<Pick<TodoBoard, 'itemChats' | 'lastDispatches'>> {
    const { itemChats, lastDispatches } = await getVisibleItemChatState(ledgerPath, items, options)
    return {
      ...(itemChats ? { itemChats } : {}),
      ...(lastDispatches ? { lastDispatches } : {})
    }
  }

  return {
    invalidateCache,
    getItemEntries,
    setItemChat,
    migrateItemChats,
    flushIfFull,
    clearItemChat,
    getBatchSyncChat,
    setBatchSyncChat,
    getVisibleItemChats,
    getVisibleItemChatState
  }
}
