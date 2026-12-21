import { randomUUID } from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import { formatShortTimestampLocal } from '../parser'
import type { PendingChange } from '../protocol'
import { hashText } from './disk'

export const MAX_PENDING_CHANGES = 25
const MAX_PENDING_SEALS = 20

// 只沿同一任务的版本链合并，合并结果排在最后一次编辑的位置。旧记录没有版本时仍按 ID 衔接。
export function coalesceChanges(changes: PendingChange[], inFlight?: Set<string>, noteOwners?: Map<string, string>): PendingChange[] {
  const out: PendingChange[] = []
  const latest = new Map<string, PendingChange>()
  const lastNote = new Map<string, string>()
  // 同一备注来源只由最新一条 carriedNoteId 承载记录登记归属，避免多次压缩后的旧中间记录抢占索引。
  const lastCarrierIdx = new Map<string, number>()
  for (let i = 0; i < changes.length; i++) {
    const cid = changes[i].carriedNoteId
    if (cid) lastCarrierIdx.set(cid, i)
  }
  const mergedInto = new Map<string, string>()
  const resolveNoteId = (id: string | undefined): string | undefined => {
    let cur = id
    while (cur && mergedInto.has(cur)) cur = mergedInto.get(cur)
    return cur
  }
  let pendingPromotions: { epoch: number; owner: string; id: string }[] = []
  for (let i = 0; i < changes.length; i++) {
    let change = changes[i]
    const cEpoch = change.editEpoch ?? 0
    if (pendingPromotions.length) {
      const ready = pendingPromotions.filter((p) => p.epoch <= cEpoch).sort((a, b) => a.epoch - b.epoch)
      if (ready.length) {
        pendingPromotions = pendingPromotions.filter((p) => p.epoch > cEpoch)
        for (const p of ready) {
          if (p.owner) lastNote.set(p.owner, p.id)
        }
      }
    }
    const { itemId, kind, previousRev } = change
    const from = change.previousItemId ?? itemId
    const active = !!itemId && !!kind && !inFlight?.has(change.id)
    const candidate = active && from && kind !== 'add' && previousRev !== '' ? latest.get(from) : undefined
    const prev =
      candidate &&
      candidate.afterRev !== '' &&
      (candidate.afterRev === previousRev || (candidate.afterRev === undefined && !change.reoccupiedRev))
        ? candidate
        : undefined

    // 被打断的版本链永久封住前向连接，即使打断它的记录之后被合并或抵消。
    // 若删除记录的版本与存活未封链记录失配（例如删除外部头插的同名重复项），保留原任务的链和备注归属。
    const evictedFrom = from ? latest.get(from) : undefined
    const resolvedCarried = resolveNoteId(change.carriedNoteId)
    const prevNoteId = resolvedCarried ?? resolveNoteId(kind !== 'add' && from ? lastNote.get(from) : undefined)
    const prevNoteIdx = prevNoteId && prevNoteId !== prev?.id ? out.findIndex((c) => c.id === prevNoteId) : -1
    const deleteSrcRev = evictedFrom?.afterRev ?? (prevNoteIdx >= 0 ? out[prevNoteIdx].afterRev : undefined)
    const unmatchedDelete =
      kind === 'delete' &&
      !prev &&
      !!change.reoccupiedRev &&
      (deleteSrcRev === undefined || (!!deleteSrcRev && deleteSrcRev === change.reoccupiedRev))
    if (!unmatchedDelete) {
      for (const key of [from, itemId]) {
        if (!key) continue
        const evicted = latest.get(key)
        latest.delete(key)
        if (evicted && evicted !== prev) out[out.indexOf(evicted)] = { ...evicted, afterRev: '' }
      }
      if (from) lastNote.delete(from)
      if (itemId) lastNote.delete(itemId)
    }
    if (prev) {
      // 跨过其他编辑或跨封链纪元后，旧 ID 可能已被复用。清空来源并封住回链，仍允许后续编辑接到 afterRev。
      const sealed =
        prev !== out.at(-1) ||
        prev.previousRev === '' ||
        (prev.noteEpoch ?? 0) > (prev.editEpoch ?? 0) ||
        cEpoch > (prev.editEpoch ?? 0)
      out.splice(out.indexOf(prev), 1)
      if (prev.kind === 'add' && kind === 'delete') continue
      mergedInto.set(prev.id, change.id)
      const prevCarrier = lastCarrierIdx.get(prev.id)
      if (prevCarrier !== undefined) {
        lastCarrierIdx.set(change.id, Math.max(lastCarrierIdx.get(change.id) ?? -1, prevCarrier))
      }
      const section = change.section ?? prev.section
      const carry = kind === 'update' && !(prev.kind === 'complete' && section !== 'done')
      const nextNotePreview = change.notePreview ?? prev.notePreview
      const keepCarriedNoteId = sealed && nextNotePreview === undefined && prevNoteId && prevNoteId !== prev.id ? prevNoteId : undefined
      const { carriedNoteId: _dropCarried, ...baseChange } = change
      change = {
        ...baseChange,
        previousItemId: sealed ? undefined : prev.previousItemId ?? prev.itemId,
        previousRev: sealed ? '' : prev.previousRev,
        kind: prev.kind === 'add' || carry ? prev.kind : kind,
        title: change.title ?? prev.title,
        section,
        changedFields: [...new Set([...(prev.changedFields ?? []), ...(change.changedFields ?? [])])],
        notePreview: nextNotePreview,
        ...(keepCarriedNoteId ? { carriedNoteId: keepCarriedNoteId } : {})
      }
    } else if (resolvedCarried && resolvedCarried !== change.carriedNoteId) {
      change = { ...change, carriedNoteId: resolvedCarried }
    }
    // 按原始时间序剥离同一任务已被后续改写、清空或确认删除的旧备注；带未来纪元的迁移归属延后到对应纪元再写入索引。
    let carriedNoteId: string | undefined
    if (change.notePreview !== undefined || (change.kind === 'delete' && !unmatchedDelete)) {
      if (prevNoteId && prevNoteId !== prev?.id) {
        const idx = out.findIndex((c) => c.id === prevNoteId)
        if (idx >= 0) {
          const { notePreview: _dropped, ...rest } = out[idx]
          out[idx] = rest
        }
      }
      carriedNoteId = change.kind === 'delete' ? undefined : change.id
    } else if (change.kind !== 'delete') {
      carriedNoteId = prevNoteId
    }
    const supersededCarrier = carriedNoteId !== undefined && (lastCarrierIdx.get(carriedNoteId) ?? -1) > i
    if (carriedNoteId && change.kind !== 'delete' && !supersededCarrier) {
      const owner = change.noteOwnerId !== undefined ? change.noteOwnerId : itemId
      // 封链后的备注可能由后续记录携带，投递时按最后携带者的当前归属核验。
      if (owner !== undefined) noteOwners?.set(carriedNoteId, owner)
      if (change.noteEpoch !== undefined && change.noteEpoch > cEpoch) {
        pendingPromotions.push({ epoch: change.noteEpoch, owner: owner ?? '', id: carriedNoteId })
      } else if (owner) {
        lastNote.set(owner, carriedNoteId)
      }
    }
    out.push(change)
    if (active && itemId && kind !== 'delete') latest.set(itemId, change)
  }
  return out
}

function pendingStorageKey(ledgerPath: string): string {
  return `pending:${hashText(ledgerPath).slice(0, 16)}`
}

function readChange(x: unknown): PendingChange[] {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return []
  const rec = x as Record<string, unknown>
  const { id, at, summary, kind, section, changedFields, overflowGeneration } = rec
  if (typeof id !== 'string' || typeof at !== 'string' || typeof summary !== 'string') return []
  if (rec.overflowOnly === true && rec.overflow !== true) return []
  const change: PendingChange = { id, at, summary }
  for (const key of ['itemId', 'previousItemId', 'previousRev', 'afterRev', 'noteOwnerId', 'carriedNoteId', 'reoccupiedRev', 'title', 'notePreview'] as const) {
    if (typeof rec[key] === 'string') change[key] = rec[key]
  }
  if (kind === 'add' || kind === 'update' || kind === 'move' || kind === 'complete' || kind === 'reopen' || kind === 'delete') {
    change.kind = kind
  }
  if (section === 'urgent' || section === 'doing' || section === 'todo' || section === 'done') change.section = section
  if (Array.isArray(changedFields) && changedFields.every((key) => typeof key === 'string')) change.changedFields = changedFields
  if (typeof rec.editEpoch === 'number' && Number.isSafeInteger(rec.editEpoch) && rec.editEpoch > 0) change.editEpoch = rec.editEpoch
  if (typeof rec.noteEpoch === 'number' && Number.isSafeInteger(rec.noteEpoch) && rec.noteEpoch > 0) change.noteEpoch = rec.noteEpoch
  if (Array.isArray(rec.sealIds) && rec.sealIds.every((id) => typeof id === 'string')) change.sealIds = rec.sealIds
  if (rec.overflowOnly === true) change.overflowOnly = true
  if (rec.overflow === true) {
    change.overflow = true
    change.overflowGeneration = typeof overflowGeneration === 'number' && Number.isSafeInteger(overflowGeneration) &&
      overflowGeneration >= 0 ? overflowGeneration : 0
  }
  return [change]
}

function overflowNotice(generation: number): PendingChange {
  return {
    id: 'ovf_' + generation, at: formatShortTimestampLocal(), summary: 'Earlier edits truncated',
    overflow: true, overflowGeneration: generation, overflowOnly: true
  }
}

function maxQueueEpoch(items: PendingChange[]): number {
  let maxEpoch = 0
  for (const c of items) {
    if (c.editEpoch && c.editEpoch > maxEpoch) maxEpoch = c.editEpoch
    if (c.noteEpoch && c.noteEpoch > maxEpoch) maxEpoch = c.noteEpoch
  }
  return maxEpoch
}

function sealOpenTips(
  items: PendingChange[],
  affectedIds: Set<string>,
  movedIds?: Map<string, string>,
  sealId?: string,
  prevRevs?: Map<string, string>
): { items: PendingChange[]; changed: boolean } {
  if (sealId && items.some((c) => c.sealIds?.includes(sealId))) return { items, changed: false }
  // 只封住每条链尾并按单调纪元更新其当前任务 ID，隔离同种子交叉换位并支持写盘超时后的幂等重放。
  const ownerEpoch = (c: PendingChange) => Math.max(c.editEpoch ?? 0, c.noteEpoch ?? 0)
  const latest = new Map<string, number>()
  const clearBeforeEpoch = (key: string | undefined, epoch: number) => {
    if (!key) return
    const existing = latest.get(key)
    if (existing !== undefined && ownerEpoch(items[existing]) <= epoch) latest.delete(key)
  }
  for (let i = 0; i < items.length; i++) {
    const { itemId, kind, noteOwnerId, editEpoch, reoccupiedRev } = items[i]
    const cEpoch = editEpoch ?? 0
    const oEpoch = ownerEpoch(items[i])
    const from = items[i].previousItemId ?? itemId
    const owner = noteOwnerId !== undefined ? noteOwnerId : itemId
    // 删除外部头插重复项且原幸存任务以匹配 rev 占回该 ID 时，不能在封链扫描中抹掉幸存任务的链尾。
    if (kind === 'delete' && reoccupiedRev && from) {
      const existing = latest.get(from)
      if (existing !== undefined && items[existing].afterRev === reoccupiedRev) continue
    }
    clearBeforeEpoch(from, cEpoch)
    clearBeforeEpoch(itemId, cEpoch)
    clearBeforeEpoch(owner, oEpoch)
    if (owner && kind && kind !== 'delete') {
      const existing = latest.get(owner)
      if (existing === undefined || ownerEpoch(items[existing]) <= oEpoch) latest.set(owner, i)
    }
  }
  const nextEpoch = maxQueueEpoch(items) + 1
  let changed = false
  const next = items.slice()
  for (const [id, idx] of latest) {
    if (!affectedIds.has(id) && !movedIds?.has(id)) continue
    const entry = next[idx]
    // 链尾保留着未封链的具体 rev 且与提交前占据该 ID 的任务 rev 不一致时，说明该 ID 已被外部插入临时占位，不迁移其归属。
    const preRev = prevRevs?.get(id)
    if (preRev && entry.afterRev && entry.afterRev !== preRev) continue
    const moved = !!movedIds?.has(id)
    const targetOwner = moved ? movedIds!.get(id)! : (entry.noteOwnerId !== undefined ? entry.noteOwnerId : entry.itemId)
    const ownerChanged = moved && targetOwner !== (entry.noteOwnerId !== undefined ? entry.noteOwnerId : entry.itemId)
    if (entry.afterRev === '' && !ownerChanged) continue
    const nextSealIds = sealId ? [...(entry.sealIds ?? []).slice(1 - MAX_PENDING_SEALS), sealId] : entry.sealIds
    const { noteOwnerId: _prevOwner, noteEpoch: _prevEpoch, ...rest } = entry
    next[idx] = {
      ...rest,
      afterRev: '',
      ...(moved ? { noteOwnerId: targetOwner, noteEpoch: nextEpoch } : entry.noteOwnerId !== undefined ? { noteOwnerId: entry.noteOwnerId, ...(entry.noteEpoch !== undefined ? { noteEpoch: entry.noteEpoch } : {}) } : {}),
      ...(nextSealIds?.length ? { sealIds: nextSealIds } : {})
    }
    changed = true
  }
  return { items: next, changed }
}

export type LegacyPendingRecord = {
  at: string
  summary: string
}

export function createPendingStore(orca: OrcaWorkerApi) {
  // 按台账追踪正在 CLI 发送中的变更 ID，防止多面板/并发请求重复派发同一批编辑
  const inFlightByLedger = new Map<string, Set<string>>()
  // 仅本 Worker 记住投递成功、存储确认失败的记录。队列压缩时不与新编辑合并。
  const unacked = new Map<string, { ids: Set<string>; generation?: number }>()
  // 内存缓存：空闲 5s 轮询无需反复调用 storage.get()，由写入或 storage.onDidChange 精确失效
  const pendingCache = new Map<string, PendingChange[]>()
  // 封链失败时按顺序保留每批封链 ID 与映射，重读时幂等重放，避免写盘超时后重复换位。
  const pendingSeals = new Map<string, { sealId: string; affected: Set<string>; moved: Map<string, string>; prevRevs?: Map<string, string> }[]>()
  let lastOverflowGeneration = 0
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

  function queueSeal(
    key: string,
    sealId: string,
    affected: Set<string>,
    moved: Map<string, string>,
    prevRevs?: Map<string, string>
  ) {
    const queue = pendingSeals.get(key) ?? []
    queue.push({ sealId, affected: new Set(affected), moved: new Map(moved), ...(prevRevs?.size ? { prevRevs: new Map(prevRevs) } : {}) })
    pendingSeals.set(key, queue)
  }

  function replaySeals(key: string, parsed: PendingChange[]): PendingChange[] {
    const queue = pendingSeals.get(key)
    if (!queue?.length) return parsed
    const persisted = new Set<string>()
    for (const c of parsed) {
      for (const id of c.sealIds ?? []) persisted.add(id)
    }
    // 同一台账按序落盘，最后一条已确认回执之前的封链均已持久化，直接从内存队列裁掉。
    let start = queue.length
    while (start && !persisted.has(queue[start - 1].sealId)) start--
    if (start) queue.splice(0, start)
    if (!queue.length) {
      pendingSeals.delete(key)
      return parsed
    }
    let items = parsed
    for (const seal of queue) items = sealOpenTips(items, seal.affected, seal.moved, seal.sealId, seal.prevRevs).items
    return items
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
      const parsed = Array.isArray(raw) ? raw.flatMap(readChange) : []
      const items = replaySeals(key, parsed)
      lastOverflowGeneration = Math.max(lastOverflowGeneration, items[0]?.overflowGeneration ?? 0)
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
      const marker = changes.find((c) => c.overflow)
      const inFlight = inFlightByLedger.get(ledgerPath)
      const edits = changes.filter((c) => !c.overflowOnly)
      const sent = unacked.get(ledgerPath)
      const protectedIds = sent ? new Set([...sent.ids, ...(inFlight ?? [])]) : inFlight
      const compact = changes.length >= MAX_PENDING_CHANGES ? coalesceChanges(edits, protectedIds) : edits
      // 正在发送的溢出通知保留原 ID，其他通知随下一条真实编辑一起发送。
      const sending = changes.find((c) => c.overflowOnly && c.overflow && inFlight?.has(c.id))
      const capacity = MAX_PENDING_CHANGES - (sending ? 1 : 0)
      const retained = compact.slice(-capacity)
      if (sending) retained.unshift(sending)
      // Orca storage 只接收 JSON 值，不能带显式 undefined。
      const payload: PendingChange[] = retained.map(({ id, at, summary, overflow, overflowGeneration, ...meta }) => ({
        id, at, summary,
        ...Object.fromEntries(Object.entries(meta).filter(([, value]) => value !== undefined))
      }))
      if (compact.length > capacity || marker) {
        lastOverflowGeneration = Math.max(lastOverflowGeneration, marker?.overflowGeneration ?? 0)
        const generation = compact.length > capacity ? ++lastOverflowGeneration : marker?.overflowGeneration ?? 0
        if (!payload.length) payload.push(overflowNotice(generation))
        else {
          payload[0].overflow = true
          payload[0].overflowGeneration = generation
        }
      }
      await orca.storage.set(key, payload)
      if (sent) {
        const retainedIds = new Set(payload.map((c) => c.id))
        for (const id of sent.ids) if (!retainedIds.has(id)) sent.ids.delete(id)
        if (!sent.ids.size) unacked.delete(ledgerPath)
      }
      pendingSeals.delete(key)
      pendingCache.set(key, payload.map((c) => ({ ...c })))
      return { ok: true as const, items: payload }
    } catch (e) {
      pendingCache.delete(key)
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) }
    }
  }

  async function flushSealsIfFull(ledgerPath: string): Promise<{ ok: boolean }> {
    const key = pendingStorageKey(ledgerPath)
    if ((pendingSeals.get(key)?.length ?? 0) < MAX_PENDING_SEALS) return { ok: true }
    const current = await read(ledgerPath)
    if (!current.ok) return { ok: false }
    if (!pendingSeals.has(key)) return { ok: true }
    const saved = await write(ledgerPath, current.items)
    return { ok: saved.ok }
  }

  async function sealItems(
    ledgerPath: string,
    affectedIds: Set<string>,
    movedIds?: Map<string, string>,
    prevRevs?: Map<string, string>
  ): Promise<{ storageError?: string }> {
    if (!affectedIds.size && !movedIds?.size) return {}
    const sealId = randomUUID().slice(0, 12)
    const key = pendingStorageKey(ledgerPath)
    const current = await read(ledgerPath)
    let storageError: string
    if (current.ok) {
      const sealed = sealOpenTips(current.items, affectedIds, movedIds, sealId, prevRevs)
      if (!sealed.changed && !pendingSeals.has(key)) return {}
      const saved = await write(ledgerPath, sealed.items)
      if (saved.ok) return {}
      storageError = `Pending queue write failed: ${saved.error}`
    } else {
      storageError = `Pending queue read failed: ${current.error}`
    }
    queueSeal(key, sealId, affectedIds, movedIds ?? new Map(), prevRevs)
    return { storageError }
  }

  async function append(
    ledgerPath: string,
    summary: string,
    metadata: Omit<PendingChange, 'id' | 'at' | 'summary'> = {},
    seal?: { affected: Set<string>; moved: Map<string, string>; prevRevs?: Map<string, string> }
  ): Promise<{ items: PendingChange[]; addedId?: string; storageError?: string }> {
    const hasSeal = !!(seal && (seal.affected.size || seal.moved.size))
    const sealId = hasSeal ? randomUUID().slice(0, 12) : undefined
    const key = pendingStorageKey(ledgerPath)
    const prev = await read(ledgerPath)
    if (!prev.ok) {
      if (hasSeal && sealId) queueSeal(key, sealId, seal!.affected, seal!.moved, seal!.prevRevs)
      // 读取失败绝不用空数组覆盖已有存储
      return { items: [], storageError: `Pending queue read failed: ${prev.error}` }
    }
    const preEpoch = maxQueueEpoch(prev.items)
    const base = hasSeal ? sealOpenTips(prev.items, seal!.affected, seal!.moved, sealId, seal!.prevRevs) : { items: prev.items, changed: false }
    const postEpoch = maxQueueEpoch(base.items)
    const nextItem: PendingChange = {
      id: `chg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      at: formatShortTimestampLocal(),
      summary,
      ...(preEpoch > 0 ? { editEpoch: preEpoch } : {}),
      ...(postEpoch > preEpoch && metadata.kind !== 'delete' ? { noteEpoch: postEpoch } : {}),
      ...metadata
    }
    const saved = await write(ledgerPath, [...base.items, nextItem])
    if (!saved.ok) {
      if (hasSeal && sealId) queueSeal(key, sealId, seal!.affected, seal!.moved, seal!.prevRevs)
      return { items: base.items, storageError: `Pending queue write failed: ${saved.error}` }
    }
    return { items: saved.items, addedId: saved.items.at(-1)?.id === nextItem.id ? nextItem.id : undefined }
  }

  function rememberSent(ledgerPath: string, ids: string[], generation?: number): void {
    const sent = unacked.get(ledgerPath) ?? { ids: new Set<string>() }
    for (const id of ids) sent.ids.add(id)
    if (generation !== undefined) sent.generation = generation
    unacked.set(ledgerPath, sent)
  }

  async function ackSentIds(ledgerPath: string, sentIds: string[], sentOverflowGeneration?: number): Promise<{ storageError?: string }> {
    const sentSet = new Set(sentIds)
    const latest = await read(ledgerPath)
    if (!latest.ok) {
      return { storageError: `Pending queue read failed after notify: ${latest.error}` }
    }
    // 仅移除本次实际发送的那批 ID，绝不误删发送期间新产生的编辑
    const generation = latest.items[0]?.overflowGeneration
    const overflowAcked = generation !== undefined && generation === sentOverflowGeneration
    const remaining = latest.items.filter((c) => !sentSet.has(c.id) && !(overflowAcked && c.overflowOnly))
    if (generation !== undefined && !overflowAcked && !remaining.length) {
      remaining.push(overflowNotice(generation))
    } else if (generation !== undefined && remaining.length) {
      if (overflowAcked) {
        delete remaining[0].overflow
        delete remaining[0].overflowGeneration
      } else {
        remaining[0].overflow = true
        remaining[0].overflowGeneration = generation
      }
    }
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
    flushSealsIfFull,
    sealItems,
    append,
    ackSentIds,
    rememberSent,
    getUnacked: (ledgerPath: string) => unacked.get(ledgerPath),
    readLegacy,
    dismissLegacy: () => writeLegacy([]),
    adoptLegacy,
    markInFlight,
    releaseInFlight,
    filterNotInFlight,
    invalidateCache
  }
}
