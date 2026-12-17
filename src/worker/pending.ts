import type { OrcaWorkerApi } from 'orca/worker'
import { formatShortTimestampLocal } from '../parser'
import type { PendingChange } from '../protocol'
import { hashText } from './disk'

export const MAX_PENDING_CHANGES = 25

// 只合并连续且有明确 ID 链的编辑。正在发送的记录必须保留原 ID，供回执单独确认。
export function coalesceChanges(changes: PendingChange[], inFlight?: Set<string>): PendingChange[] {
  const out: PendingChange[] = []
  for (const change of changes) {
    const prev = out.at(-1)
    if (!prev?.itemId || !prev.kind || prev.kind === 'delete' || !change.itemId || !change.kind ||
        change.kind === 'add' || prev.itemId !== (change.previousItemId ?? change.itemId) ||
        inFlight?.has(prev.id) || inFlight?.has(change.id)) {
      out.push(change)
      continue
    }
    out.pop()
    if (prev.kind === 'add' && change.kind === 'delete') continue
    out.push({
      ...change,
      previousItemId: prev.previousItemId ?? prev.itemId,
      kind: prev.kind === 'add' ? 'add' : change.kind === 'update' ? prev.kind : change.kind,
      title: change.title ?? prev.title,
      section: change.section ?? prev.section,
      changedFields: [...new Set([...(prev.changedFields ?? []), ...(change.changedFields ?? [])])],
      notePreview: change.notePreview ?? prev.notePreview
    })
  }
  return out
}

function pendingStorageKey(ledgerPath: string): string {
  return `pending:${hashText(ledgerPath).slice(0, 16)}`
}

function isPendingChangeRecord(x: unknown): x is PendingChange {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return false
  const rec = x as Record<string, unknown>
  return typeof rec.id === 'string' && typeof rec.at === 'string' && typeof rec.summary === 'string'
}

export type LegacyPendingRecord = {
  at: string
  summary: string
}

export function createPendingStore(orca: OrcaWorkerApi) {
  // 按台账追踪正在 CLI 发送中的变更 ID，防止多面板/并发请求重复派发同一批编辑
  const inFlightByLedger = new Map<string, Set<string>>()
  // 内存缓存：空闲 5s 轮询无需反复调用 storage.get()，由写入或 storage.onDidChange 精确失效
  const pendingCache = new Map<string, PendingChange[]>()
  let legacyCache: LegacyPendingRecord[] | null = null

  function invalidateCache(ledgerPath?: string): void {
    if (ledgerPath) pendingCache.delete(pendingStorageKey(ledgerPath))
    else pendingCache.clear()
    legacyCache = null
  }

  function getInFlightSet(ledgerPath: string): Set<string> {
    let set = inFlightByLedger.get(ledgerPath)
    if (!set) {
      set = new Set<string>()
      inFlightByLedger.set(ledgerPath, set)
    }
    return set
  }

  function markInFlight(ledgerPath: string, ids: string[]): void {
    const set = getInFlightSet(ledgerPath)
    for (const id of ids) set.add(id)
  }

  function releaseInFlight(ledgerPath: string, ids: string[]): void {
    const set = inFlightByLedger.get(ledgerPath)
    if (!set) return
    for (const id of ids) set.delete(id)
    if (set.size === 0) inFlightByLedger.delete(ledgerPath)
  }

  function filterNotInFlight(ledgerPath: string, items: PendingChange[]): PendingChange[] {
    const set = inFlightByLedger.get(ledgerPath)
    if (!set || set.size === 0) return items
    return items.filter((c) => !set.has(c.id))
  }

  async function read(
    ledgerPath: string,
    options: { useCache?: boolean } = {}
  ): Promise<{ ok: boolean; items: PendingChange[]; error?: string }> {
    const key = pendingStorageKey(ledgerPath)
    if (options.useCache && pendingCache.has(key)) {
      return { ok: true, items: pendingCache.get(key)!.map((c) => ({ ...c })) }
    }
    try {
      const raw = await orca.storage.get(key)
      const items = Array.isArray(raw) ? raw.filter(isPendingChangeRecord) : []
      pendingCache.set(key, items.map((c) => ({ ...c })))
      return { ok: true, items }
    } catch (e) {
      pendingCache.delete(key)
      return { ok: false, items: [], error: e instanceof Error ? e.message : String(e) }
    }
  }

  async function write(ledgerPath: string, changes: PendingChange[]) {
    const key = pendingStorageKey(ledgerPath)
    try {
      // Orca storage 只接收 JSON 值，不能带显式 undefined。
      const compact = changes.length >= MAX_PENDING_CHANGES
        ? coalesceChanges(changes, inFlightByLedger.get(ledgerPath)) : changes
      const payload = compact.slice(-MAX_PENDING_CHANGES).map((change) =>
        Object.fromEntries(Object.entries(change).filter(([, value]) => value !== undefined)) as PendingChange
      )
      if (payload.length && (compact.length > MAX_PENDING_CHANGES || changes.some((c) => c.overflow))) {
        for (const change of payload) delete change.overflow
        payload[0].overflow = true
      }
      await orca.storage.set(key, payload)
      pendingCache.set(key, payload.map((c) => ({ ...c })))
      return { ok: true as const, items: payload }
    } catch (e) {
      pendingCache.delete(key)
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) }
    }
  }

  async function append(
    ledgerPath: string,
    summary: string,
    metadata: Omit<PendingChange, 'id' | 'at' | 'summary'> = {}
  ): Promise<{ items: PendingChange[]; addedId?: string; storageError?: string }> {
    const prev = await read(ledgerPath)
    if (!prev.ok) {
      // 读取失败绝不用空数组覆盖已有存储
      return { items: [], storageError: `Pending queue read failed: ${prev.error}` }
    }
    const nextItem: PendingChange = {
      id: `chg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      at: formatShortTimestampLocal(),
      summary,
      ...metadata
    }
    const saved = await write(ledgerPath, [...prev.items, nextItem])
    if (!saved.ok) {
      return { items: prev.items, storageError: `Pending queue write failed: ${saved.error}` }
    }
    return { items: saved.items, addedId: saved.items.at(-1)?.id === nextItem.id ? nextItem.id : undefined }
  }

  async function ackSentIds(ledgerPath: string, sentIds: string[], batch = true): Promise<{ storageError?: string }> {
    const sentSet = new Set(sentIds)
    const latest = await read(ledgerPath)
    if (!latest.ok) {
      return { storageError: `Pending queue read failed after notify: ${latest.error}` }
    }
    // 仅移除本次实际发送的那批 ID，绝不误删发送期间新产生的编辑
    const remaining = latest.items.filter((c) => !sentSet.has(c.id))
    if (!batch && latest.items[0]?.overflow && remaining.length) remaining[0] = { ...remaining[0], overflow: true }
    const saved = await write(ledgerPath, remaining)
    if (!saved.ok) {
      return { storageError: `Pending queue clear failed after notify: ${saved.error}` }
    }
    return {}
  }

  async function readLegacy(options: { useCache?: boolean } = {}): Promise<LegacyPendingRecord[]> {
    if (options.useCache && legacyCache !== null) {
      return legacyCache.map((x) => ({ ...x }))
    }
    try {
      const raw = await orca.storage.get('pendingChanges')
      if (!Array.isArray(raw)) {
        legacyCache = []
        return []
      }
      const out: LegacyPendingRecord[] = []
      for (const x of raw) {
        if (!x || typeof x !== 'object' || Array.isArray(x)) continue
        const r = x as Record<string, unknown>
        if (typeof r.at === 'string' && typeof r.summary === 'string') {
          out.push({ at: r.at, summary: r.summary })
        }
      }
      legacyCache = out.map((x) => ({ ...x }))
      return out
    } catch {
      legacyCache = null
      return []
    }
  }

  async function writeLegacy(items: LegacyPendingRecord[]): Promise<{ ok: boolean; error?: string }> {
    try {
      const clean = items.map((x) => ({ at: x.at, summary: x.summary }))
      await orca.storage.set('pendingChanges', clean)
      legacyCache = clean.map((x) => ({ ...x }))
      return { ok: true }
    } catch (e) {
      legacyCache = null
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  }

  /**
   * 按当前队列剩余容量安全迁移 v0.1 遗留记录：
   * 只移除实际成功落盘进当前台账的那部分遗留项；容量不足时保留剩余项并显式提示，绝不静默截断丢数据
   */
  async function adoptLegacy(ledgerPath: string): Promise<{ migratedCount: number; remainingLegacy: number; storageError?: string }> {
    const legacy = await readLegacy()
    if (legacy.length === 0) return { migratedCount: 0, remainingLegacy: 0 }

    const cur = await read(ledgerPath)
    if (!cur.ok) {
      return { migratedCount: 0, remainingLegacy: legacy.length, storageError: `Pending queue read failed: ${cur.error}` }
    }

    const availableSlots = Math.max(0, MAX_PENDING_CHANGES - cur.items.length)
    if (availableSlots === 0) {
      return {
        migratedCount: 0,
        remainingLegacy: legacy.length,
        storageError: `Pending queue is full (${MAX_PENDING_CHANGES}/${MAX_PENDING_CHANGES}); sync or clear current edits before attaching legacy records.`
      }
    }

    const toAdopt = legacy.slice(0, availableSlots)
    const leftover = legacy.slice(availableSlots)
    const migrated: PendingChange[] = toAdopt.map((l, idx) => ({
      id: `leg_${Date.now()}_${idx}`,
      at: l.at,
      summary: l.summary
    }))
    const saved = await write(ledgerPath, [...migrated, ...cur.items])
    if (!saved.ok) {
      return { migratedCount: 0, remainingLegacy: legacy.length, storageError: `Pending queue migrate failed: ${saved.error}` }
    }

    const updatedLegacy = await writeLegacy(leftover)
    const partialWarning =
      leftover.length > 0
        ? `Attached ${toAdopt.length} legacy edit(s); ${leftover.length} left because queue reached ${MAX_PENDING_CHANGES} items.`
        : undefined
    return {
      migratedCount: toAdopt.length,
      remainingLegacy: leftover.length,
      storageError: !updatedLegacy.ok ? `Legacy cleanup failed: ${updatedLegacy.error}` : partialWarning
    }
  }

  return {
    read,
    write,
    append,
    ackSentIds,
    readLegacy,
    dismissLegacy: () => writeLegacy([]),
    adoptLegacy,
    markInFlight,
    releaseInFlight,
    filterNotInFlight,
    invalidateCache
  }
}
