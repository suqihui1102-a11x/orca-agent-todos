import { formatNowLocal, type ParsedTodoDoc } from '../parser'
import type { PendingChange, PluginConfig, TodoBoard } from '../protocol'
import type { DiskSnapshot } from './disk'

export const POST_MAX_BYTES = 200 * 1024 // 安全低于 Orca 256 KiB panels.post 上限
export const RESPONSE_MAX_BYTES = 750 * 1024 // 安全低于 Orca 1 MiB request 响应上限

export interface BoardExtras {
  snapshotVersion?: number
  lastMutatedId?: string
  lastMutatedRev?: string
  lastMutatedChangeId?: string
  legacyPendingCount?: number
  itemChats?: Record<string, Record<string, string>>
  lastDispatches?: TodoBoard['lastDispatches']
  itemInbox?: TodoBoard['itemInbox']
  autoCompleted?: TodoBoard['autoCompleted']
  conflict?: string
  configWarning?: string
  accessBlocked?: boolean
  mcpWarning?: string
  storageError?: string
}

export function buildBoardObject(
  ledgerPath: string,
  snap: DiskSnapshot,
  parsed: ParsedTodoDoc,
  pendingItems: PendingChange[],
  bots: string[],
  effectiveDefaultBot: string,
  config: PluginConfig,
  extra: BoardExtras = {}
): TodoBoard {
  return {
    filePath: ledgerPath,
    fileExists: snap.fileExists,
    docHash: snap.docHash,
    updatedAt: parsed.updatedAt || formatNowLocal(),
    loadedAt: Date.now(),
    ...(extra.snapshotVersion !== undefined ? { snapshotVersion: extra.snapshotVersion } : {}),
    items: parsed.items,
    totalItems: parsed.items.length,
    truncated: false,
    pendingChanges: pendingItems,
    ...(pendingItems[0]?.overflow ? { pendingOverflow: true } : {}),
    ...(extra.mcpWarning ? { mcpWarning: extra.mcpWarning } : {}),
    ...(extra.legacyPendingCount ? { legacyPendingCount: extra.legacyPendingCount } : {}),
    availableBots: bots,
    effectiveDefaultBot,
    ...(extra.itemChats && Object.keys(extra.itemChats).length > 0 ? { itemChats: extra.itemChats } : {}),
    ...(extra.lastDispatches ? { lastDispatches: extra.lastDispatches } : {}),
    ...(extra.itemInbox && Object.keys(extra.itemInbox).length > 0 ? { itemInbox: extra.itemInbox } : {}),
    ...(extra.autoCompleted && extra.autoCompleted.length > 0 ? { autoCompleted: extra.autoCompleted } : {}),
    config: { ...config },
    ...(extra.lastMutatedId ? { lastMutatedId: extra.lastMutatedId } : {}),
    ...(extra.lastMutatedRev ? { lastMutatedRev: extra.lastMutatedRev } : {}),
    ...(extra.lastMutatedChangeId ? { lastMutatedChangeId: extra.lastMutatedChangeId } : {}),
    ...(extra.conflict ? { conflict: extra.conflict } : {}),
    ...(extra.configWarning ? { configWarning: extra.configWarning } : {}),
    ...(extra.accessBlocked ? { accessBlocked: true } : {}),
    ...(extra.storageError ? { storageError: extra.storageError } : {}),
    ...(snap.error ? { error: snap.error } : {})
  }
}

export function observableFingerprint(b: TodoBoard): string {
  return JSON.stringify([
    b.filePath,
    b.fileExists,
    b.docHash,
    b.pendingChanges,
    b.legacyPendingCount ?? 0,
    b.availableBots,
    b.effectiveDefaultBot,
    b.itemChats ?? null,
    b.lastDispatches ?? null,
    b.itemInbox ?? null,
    b.autoCompleted ?? null,
    b.config,
    b.error ?? '',
    b.mcpWarning ?? '',
    b.configWarning ?? '',
    b.accessBlocked ?? false,
    b.storageError ?? ''
  ])
}

function clampConfigForFallback(cfg: PluginConfig): PluginConfig {
  return {
    todoFilePath: cfg.todoFilePath.slice(0, 256),
    resolvedFilePath: cfg.resolvedFilePath.slice(0, 256),
    defaultBot: cfg.defaultBot.slice(0, 64),
    language: cfg.language,
    agentAccess: cfg.agentAccess,
    notifyOnUrgent: cfg.notifyOnUrgent,
    inboxAutoComplete: Boolean(cfg.inboxAutoComplete),
    pollIntervalSec: cfg.pollIntervalSec
  }
}

function finalizeBoundedBoard(candidate: TodoBoard, maxBytes: number): TodoBoard {
  if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= maxBytes) {
    return candidate
  }

  // 元数据有界裁剪（标记 truncatedMeta=true，防止前端把截断后的 Bot 名或队列误用于真实投递）
  const trimmedMeta: TodoBoard = {
    ...candidate,
    updatedAt: candidate.updatedAt.slice(0, 128),
    pendingChanges: candidate.pendingChanges.slice(-10).map((c) => ({
      id: c.id.slice(0, 48),
      at: c.at.slice(0, 32),
      summary: c.summary.slice(0, 160),
      ...(c.overflowOnly ? { overflowOnly: c.overflowOnly, overflow: true, overflowGeneration: c.overflowGeneration } : {})
    })),
    availableBots: candidate.availableBots.slice(0, 50).map((b) => b.slice(0, 64)),
    effectiveDefaultBot: candidate.effectiveDefaultBot.slice(0, 64),
    itemChats: undefined,
    lastDispatches: undefined,
    itemInbox: undefined,
    autoCompleted: undefined,
    config: clampConfigForFallback(candidate.config),
    ...(candidate.error ? { error: candidate.error.slice(0, 512) } : {}),
    ...(candidate.configWarning ? { configWarning: candidate.configWarning.slice(0, 512) } : {}),
    ...(candidate.storageError ? { storageError: candidate.storageError.slice(0, 512) } : {}),
    ...(candidate.conflict ? { conflict: candidate.conflict.slice(0, 512) } : {}),
    items: [],
    truncated: candidate.totalItems > 0,
    truncatedMeta: true
  }
  if (Buffer.byteLength(JSON.stringify(trimmedMeta), 'utf8') <= maxBytes) {
    return trimmedMeta
  }

  // 极端兜底：对包含 config 在内的全部字段做强有界构造并终检
  const minimal: TodoBoard = {
    filePath: candidate.filePath.slice(0, 256),
    fileExists: candidate.fileExists,
    docHash: candidate.docHash.slice(0, 64),
    updatedAt: '',
    loadedAt: candidate.loadedAt,
    ...(candidate.snapshotVersion !== undefined ? { snapshotVersion: candidate.snapshotVersion } : {}),
    items: [],
    totalItems: candidate.totalItems,
    truncated: true,
    truncatedMeta: true,
    pendingChanges: [],
    availableBots: [],
    effectiveDefaultBot: candidate.effectiveDefaultBot.slice(0, 64),
    config: clampConfigForFallback(candidate.config),
    ...(candidate.lastMutatedId ? { lastMutatedId: candidate.lastMutatedId.slice(0, 64) } : {}),
    ...(candidate.lastMutatedRev ? { lastMutatedRev: candidate.lastMutatedRev.slice(0, 32) } : {}),
    error: 'Board metadata exceeded IPC byte budget; open the Markdown file directly.'
  }
  return minimal
}

/** 测算空 items 信封字节（`truncated: false` 比 `true` 多 1B，作保守上界，省去重复序列化） */
function measureEnvelopeBytes(board: TodoBoard): number {
  return Buffer.byteLength(JSON.stringify({ ...board, items: [], truncated: false }), 'utf8')
}

/**
 * 单趟线性字节累加裁剪（替代 O(N log N) 二分反复 JSON.stringify）：
 * 先测空 items 信封字节，再逐条累加 UTF-8 长度，超限即停，末了执行完整对象字节终检
 */
export function capBoardForIpc(board: TodoBoard, maxBytes: number, requestedLimit?: number): TodoBoard {
  const sourceItems = requestedLimit && requestedLimit > 0 ? board.items.slice(0, requestedLimit) : board.items
  const envelopeBase = measureEnvelopeBytes(board)
  if (envelopeBase > maxBytes) {
    return finalizeBoundedBoard({ ...board, items: [], truncated: board.totalItems > 0 }, maxBytes)
  }

  let used = envelopeBase
  let count = 0
  for (let i = 0; i < sourceItems.length; i++) {
    const itemBytes = Buffer.byteLength(JSON.stringify(sourceItems[i]), 'utf8') + (count > 0 ? 1 : 0)
    if (used + itemBytes > maxBytes) break
    used += itemBytes
    count++
  }

  const sliced = count === board.items.length ? board.items : sourceItems.slice(0, count)
  const candidate: TodoBoard = {
    ...board,
    items: sliced,
    totalItems: board.totalItems,
    truncated: sliced.length < board.totalItems
  }
  return finalizeBoundedBoard(candidate, maxBytes)
}

/** 单次扫描同时产出广播包（200 KiB）与响应包（750 KiB），避免大台账写入时重复序列化两次 */
export function capBoardDual(
  board: TodoBoard,
  postMaxBytes: number = POST_MAX_BYTES,
  respMaxBytes: number = RESPONSE_MAX_BYTES
): { postBoard: TodoBoard; responseBoard: TodoBoard } {
  const envelopeBase = measureEnvelopeBytes(board)

  if (envelopeBase > postMaxBytes) {
    return {
      postBoard: capBoardForIpc(board, postMaxBytes),
      responseBoard: capBoardForIpc(board, respMaxBytes)
    }
  }

  let used = envelopeBase
  let postCount = 0
  let respCount = 0
  let postSealed = false

  for (let i = 0; i < board.items.length; i++) {
    const itemBytes = Buffer.byteLength(JSON.stringify(board.items[i]), 'utf8') + (i > 0 ? 1 : 0)
    if (!postSealed) {
      if (used + itemBytes <= postMaxBytes) postCount = i + 1
      else postSealed = true
    }
    if (used + itemBytes <= respMaxBytes) {
      used += itemBytes
      respCount = i + 1
    } else {
      break
    }
  }

  const postItems = postCount === board.items.length ? board.items : board.items.slice(0, postCount)
  const respItems = respCount === board.items.length ? board.items : board.items.slice(0, respCount)

  const postBoard = finalizeBoundedBoard(
    { ...board, items: postItems, totalItems: board.totalItems, truncated: postItems.length < board.totalItems },
    postMaxBytes
  )
  // 常见场景广播与响应条目完全一致且未超广播上限，直接复用终检结果避免二次全量 JSON.stringify
  if (postItems === respItems && postMaxBytes <= respMaxBytes && !postBoard.truncatedMeta) {
    return { postBoard, responseBoard: postBoard }
  }

  return {
    postBoard,
    responseBoard: finalizeBoundedBoard(
      { ...board, items: respItems, totalItems: board.totalItems, truncated: respItems.length < board.totalItems },
      respMaxBytes
    )
  }
}
