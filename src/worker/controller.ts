import type { OrcaWorkerApi } from 'orca/worker'
import { createBoardPatch } from '../board-patch'
import { getEffectiveLocale } from '../i18n'
import { defaultCliRunner, type CliRunner } from '../orca-cli'
import {
  expandUserPath,
  formatNowLocal,
  parseTodoMarkdown,
  serializeTodoMarkdown,
  serializeTodoMarkdownDetailed,
  styleFromLocale,
  type DocStyle,
  type ParsedTodoDoc
} from '../parser'
import {
  canContinueItem,
  type AutoCompletedNotice,
  type ListRelatedItemsInput,
  type NotifyAgentInput,
  type NotifyAgentResult,
  type PendingSnapshot,
  type PluginConfig,
  type RelatedItemsResult,
  type ResolvedLocale,
  type SaveSettingsInput,
  type TodoBoard,
  type TodoDeleteInput,
  type TodoItem,
  type TodoLink,
  type TodoLoadInput,
  type TodoMoveInput,
  type TodoSection,
  type TodoToggleInput,
  type TodoUpsertInput
} from '../protocol'
import {
  buildBoardObject,
  capBoardDual,
  capBoardForIpc,
  observableFingerprint,
  POST_MAX_BYTES,
  RESPONSE_MAX_BYTES
} from './board'
import { createBotService } from './bots'
import { createDispatchChatStore, uniqueAnchors } from './chats'
import { createDiskReader, hashText, resolveSymlinkTargetSync, writeAtomicSync, type DiskSnapshot } from './disk'
import { createFileAndChatOpener } from './file-opener'
import { createInboxSyncService, INBOX_CACHE_TTL_MS } from './inbox'
import {
  applyDeleteMutation,
  applyDispatchDoingMutation,
  applyMoveMutation,
  applyToggleMutation,
  applyUpsertMutation,
  type MutationOutcome
} from './mutations'
import { createAgentTools, type ToolResult } from './agent-tools'
import { startMcpServer } from './mcp-server'
import { createPendingStore } from './pending'
import {
  clampPollSec,
  DEFAULT_TODO_PATH,
  executeSaveSettingsTx,
  normalizeAgentAccess,
  normalizeLanguage,
  normalizeTodoPath
} from './settings-tx'
import { createStatusService } from './status'
import { createLedgerWatcher } from './watcher'

function linksEqual(a: readonly TodoLink[] | undefined, b: readonly TodoLink[] | undefined): boolean {
  const la = a ?? []
  const lb = b ?? []
  if (la.length !== lb.length) return false
  for (let i = 0; i < la.length; i++) {
    if (la[i].label !== lb[i].label || la[i].url !== lb[i].url) return false
  }
  return true
}

function diffMutatedItems(
  prevItems: readonly TodoItem[],
  saved: Map<string, TodoItem>,
  skipId?: string
): { affectedIds: Set<string>; movedIds: Map<string, string>; prevRevs: Map<string, string> } {
  const affectedIds = new Set<string>()
  const movedIds = new Map<string, string>()
  const prevRevs = new Map<string, string>()
  for (const item of prevItems) {
    if (skipId !== undefined && item.id === skipId) continue
    const next = saved.get(item.id)
    if (next?.id !== item.id) {
      affectedIds.add(item.id)
      movedIds.set(item.id, next?.id ?? '')
      prevRevs.set(item.id, item.rev)
    } else if (next.rev !== item.rev) {
      affectedIds.add(item.id)
      prevRevs.set(item.id, item.rev)
    }
  }
  return { affectedIds, movedIds, prevRevs }
}

export function createTodoController(
  orca: OrcaWorkerApi,
  runner: CliRunner = defaultCliRunner,
  options: { mcpPort?: number; enableInboxSync?: boolean } = {}
) {
  let config: PluginConfig = {
    todoFilePath: DEFAULT_TODO_PATH,
    resolvedFilePath: expandUserPath(DEFAULT_TODO_PATH),
    defaultBot: '',
    language: 'auto',
    agentAccess: 'read-write',
    notifyOnUrgent: true,
    inboxAutoComplete: false,
    pollIntervalSec: 5
  }

  const disk = createDiskReader()
  const pendingStore = createPendingStore(orca)
  const chatStore = createDispatchChatStore(orca)
  const botsService = createBotService(runner)
  const inboxService = createInboxSyncService(runner)
  const statusService = createStatusService(orca)
  // 并发防重锁：覆盖单条待办派发（含普通待办与带 ackChangeId）及批量同步（含自定义补充指令），杜绝双击/并发起双会话
  type Dispatch = {
    ok: true
    ledgerPath: string
    targetBot: string
    subject: string
    body: string
    sentChangeIds: string[]
    chatArg: string
    isZh: boolean
  } & (
    { kind: 'item'; lockItemId: string; current: TodoItem | undefined; item: TodoItem; items: TodoItem[] } |
    { kind: 'batch'; overflowGeneration?: number }
  )
  const inFlightDispatches = new Set<Dispatch>()

  let docStyle: DocStyle = 'en'
  let clientLocale: ResolvedLocale | undefined
  let cachedDocHash = ''
  let cachedDocPath = ''
  let cachedFileExists = false
  let cachedParsed: ParsedTodoDoc | null = null
  let lastBroadcastFp = ''
  let lastBroadcast: TodoBoard | undefined
  const agentTools = createAgentTools(orca)
  let mcp: Awaited<ReturnType<typeof startMcpServer>> | undefined
  let mcpWarning: string | undefined
  let configWarning: string | undefined
  let accessBlocked = false
  let snapshotVersion = 0
  let inboxGen = 0
  let disposed = false
  const externalDisposables: (() => void)[] = []

  // 若宿主 SDK 支持 storage.onDidChange，监听外部存储变动以精确失效 pending 缓存
  const maybeStorage = orca.storage as unknown as { onDidChange?: (cb: () => void) => unknown }
  if (typeof maybeStorage?.onDidChange === 'function') {
    const sub = maybeStorage.onDidChange(() => {
      if (!disposed) {
        pendingStore.invalidateCache()
        chatStore.invalidateCache()
      }
    })
    if (typeof sub === 'function') {
      externalDisposables.push(sub as () => void)
    } else if (sub && typeof (sub as { dispose?: unknown }).dispose === 'function') {
      externalDisposables.push(() => (sub as { dispose: () => void }).dispose())
    }
  }

  // 全局唯一串行事务队列：保护配置切换、读写校验、pending 更新与 openRawFile 强一致
  let txChain: Promise<unknown> = Promise.resolve()
  function withTxLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = txChain.then(fn, fn)
    txChain = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  let initPromise: Promise<void> | null = null
  function ensureInitialized(): Promise<void> {
    if (!initPromise) {
      initPromise = start()
    }
    return initPromise
  }

  const ledgerWatcher = createLedgerWatcher({
    getTargetPath: () => {
      const sym = resolveSymlinkTargetSync(config.resolvedFilePath)
      return sym.ok ? sym.targetPath : config.resolvedFilePath
    },
    getPollIntervalSec: () => config.pollIntervalSec,
    onExternalTick: () =>
      withTxLock(async () => {
        if (disposed) return
        await refreshInternal({ broadcastOnly: true, checkNewUrgent: true, useStatCache: true })
      }),
    onLog: (msg) => orca.log(msg)
  })

  async function loadSettingsPreserveOnFailure(): Promise<void> {
    let all: Record<string, unknown> | undefined
    try {
      all = await orca.settings.get()
    } catch {
      // 不支持整组读取的宿主继续逐键获取，单键失败沿用原有的权限保护。
    }
    const readOne = async (key: string): Promise<{ ok: boolean; value: unknown }> => {
      try {
        if (all && Object.hasOwn(all, key) && all[key] !== undefined) return { ok: true, value: all[key] }
        return { ok: true, value: await orca.settings.get(key) }
      } catch (e) {
        configWarning = `Settings read warning (${key}): ${e instanceof Error ? e.message : String(e)}`
        return { ok: false, value: undefined }
      }
    }

    const [fpRes, botRes, langRes, notifyRes, pollRes, accessRes, inboxAutoRes] = await Promise.all([
      readOne('todoFilePath'),
      readOne('defaultBot'),
      readOne('language'),
      readOne('notifyOnUrgent'),
      readOne('pollIntervalSec'),
      readOne('agentAccess'),
      readOne('inboxAutoComplete')
    ])

    if (fpRes.ok && botRes.ok && langRes.ok && notifyRes.ok && pollRes.ok && accessRes.ok && inboxAutoRes.ok) {
      configWarning = undefined
    }

    const todoFilePath = fpRes.ok ? normalizeTodoPath(fpRes.value) : config.todoFilePath
    const nextResolved = expandUserPath(todoFilePath)

    const autoComplete = fpRes.ok && inboxAutoRes.ok && inboxAutoRes.value === true
    // 开关影响建议 Bot 的探测范围，切换前发出的窄范围请求不能用于切换后自动结项。
    if (nextResolved !== config.resolvedFilePath || autoComplete !== config.inboxAutoComplete) inboxGen++
    // 重新开启时按新一轮拉取建立基线，旧缓存也不能在首拉失败后重新提供 working 证据。
    if (nextResolved !== config.resolvedFilePath || (autoComplete && !config.inboxAutoComplete)) {
      inboxService.resetLedger()
    }
    if (nextResolved !== config.resolvedFilePath) {
      statusService.resetUrgentBaseline()
      disk.invalidate()
      cachedDocHash = ''
      cachedDocPath = ''
      cachedParsed = null
    }

    // 关闭权限写入失败时，后续 onDidChange 也不能重新开放未确认的组合；自动结项读取失败同样 fail-closed 为关闭。
    if (accessRes.ok && accessRes.value === 'off') accessBlocked = false
    if (accessBlocked) configWarning = 'Failed to disable agent access. Agent access blocked locally. Confirm access in Settings.'
    config = {
      todoFilePath,
      resolvedFilePath: nextResolved,
      defaultBot: botRes.ok ? (typeof botRes.value === 'string' ? botRes.value.trim() : '') : config.defaultBot,
      language: langRes.ok ? normalizeLanguage(langRes.value) : config.language,
      agentAccess: !accessBlocked && accessRes.ok && fpRes.ok ? normalizeAgentAccess(accessRes.value) : 'off',
      notifyOnUrgent: notifyRes.ok ? notifyRes.value !== false : config.notifyOnUrgent,
      inboxAutoComplete: autoComplete,
      pollIntervalSec: pollRes.ok ? clampPollSec(pollRes.value) : config.pollIntervalSec
    }

    if (disposed || options.mcpPort === undefined) return
    if (config.agentAccess === 'off') {
      mcp?.close()
      mcp = undefined
      mcpWarning = undefined
    } else if (!mcp) {
      try {
        mcp = await startMcpServer(options.mcpPort, callAgentTool)
        mcpWarning = undefined
        if (disposed) {
          mcp.close()
          mcp = undefined
        }
      } catch (e) {
        mcpWarning = `Agent Todos MCP (127.0.0.1:${options.mcpPort}): ${e instanceof Error ? e.message : String(e)}`
        orca.log(mcpWarning)
      }
    }
  }

  function parseCached(snap: DiskSnapshot): ParsedTodoDoc {
    const fallbackStyle = styleFromLocale(getEffectiveLocale(config.language))
    if (snap.error) {
      return parseTodoMarkdown('', fallbackStyle)
    }
    if (
      cachedParsed &&
      cachedDocPath === snap.targetPath &&
      cachedDocHash === snap.docHash &&
      cachedFileExists === snap.fileExists
    ) {
      return cachedParsed
    }
    const text = snap.fileExists ? snap.raw : serializeTodoMarkdown([], formatNowLocal(), fallbackStyle)
    const parsed = parseTodoMarkdown(text, fallbackStyle)
    cachedDocPath = snap.targetPath
    cachedDocHash = snap.docHash
    cachedFileExists = snap.fileExists
    cachedParsed = parsed
    docStyle = parsed.style
    return parsed
  }

  async function publishBroadcastIfNeeded(fullBoard: TodoBoard, force = false): Promise<TodoBoard | undefined> {
    if (disposed) return
    await statusService.updateStatusBar(fullBoard, config, docStyle, clientLocale)
    const fp = observableFingerprint(fullBoard)
    if (!force && fp === lastBroadcastFp) return

    // 同一版本以 750 KiB 请求窗口为基准，不能拿 200 KiB 的广播前缀做增量。
    fullBoard.snapshotVersion = ++snapshotVersion
    const initial = lastBroadcast?.filePath !== fullBoard.filePath ? capBoardDual(fullBoard) : undefined
    const response = initial?.responseBoard ?? capBoardForIpc(fullBoard, RESPONSE_MAX_BYTES)
    const patch = lastBroadcast && createBoardPatch(lastBroadcast, response)
    const event = patch && Buffer.byteLength(JSON.stringify(patch)) <= POST_MAX_BYTES
      ? patch : initial?.postBoard ?? capBoardForIpc(fullBoard, POST_MAX_BYTES)
    lastBroadcastFp = fp
    lastBroadcast = response
    orca.panels.post('todos.changed', event)
    return response
  }

  async function refreshInternal(options: {
    broadcastOnly?: boolean
    checkNewUrgent?: boolean
    refreshBots?: boolean
    initUrgentBaseline?: boolean
    useStatCache?: boolean
    limit?: number
    extraStorageError?: string
  } = {}): Promise<{ fullBoard: TodoBoard; responseBoard: TodoBoard }> {
    const snap = disk.readSync(config.resolvedFilePath, { useStatCache: options.useStatCache })
    const ledgerPath = snap.targetPath
    // 空闲后台 5s 轮询使用内存缓存（0 storage.get）；显式 load / 写入始终直读最新存储
    const usePendingCache = Boolean(options.broadcastOnly)

    const parsed = parseCached(snap)
    const [pendingRes, legacyPending, bots, chatState] = await Promise.all([
      pendingStore.read(ledgerPath, { useCache: usePendingCache }),
      pendingStore.readLegacy({ useCache: usePendingCache }),
      options.refreshBots ? botsService.discover(true) : Promise.resolve(botsService.getCached()),
      chatStore.getVisibleItemChatState(ledgerPath, parsed.items, { useCache: usePendingCache })
    ])
    const itemInbox = inboxService.computeItemInbox(
      ledgerPath,
      parsed.items,
      bots,
      chatState.entriesByItem,
      uniqueAnchors(parsed.items)
    )

    const currentUrgent = snap.error ? [] : parsed.items.filter((i) => i.section === 'urgent' && !i.checked)

    await statusService.handleUrgentNotifications(ledgerPath, currentUrgent, config, docStyle, {
      initBaseline: options.initUrgentBaseline,
      checkNewUrgent: options.checkNewUrgent,
      hasError: Boolean(snap.error),
      clientLocale
    })

    const fullBoard = buildBoardObject(
      ledgerPath,
      snap,
      parsed,
      pendingRes.items,
      bots,
      botsService.resolveDefaultBot(config.defaultBot, bots),
      config,
      {
        snapshotVersion,
        legacyPendingCount: legacyPending.length,
        ...(chatState.itemChats ? { itemChats: chatState.itemChats } : {}),
        ...(chatState.lastDispatches ? { lastDispatches: chatState.lastDispatches } : {}),
        ...(Object.keys(itemInbox).length > 0 ? { itemInbox } : {}),
        mcpWarning,
        configWarning,
        accessBlocked,
        storageError: options.extraStorageError || (pendingRes.ok ? undefined : `Pending queue read failed: ${pendingRes.error}`)
      }
    )

    const published = await publishBroadcastIfNeeded(fullBoard)
    if (options.broadcastOnly) return { fullBoard, responseBoard: fullBoard }
    const responseBoard = published && !options.limit
      ? published : capBoardForIpc(fullBoard, RESPONSE_MAX_BYTES, options.limit)
    return { fullBoard, responseBoard }
  }

  // 面板和 MCP 共用一次序列化、逐项往返校验和原子写入，校验完成前不产生副作用。
  async function commitLedger(snap: DiskSnapshot, parsed: ParsedTodoDoc, items: TodoItem[]) {
    const writeStyle: DocStyle = config.language === 'zh-CN' ? 'zh' : config.language === 'en' ? 'en' : parsed.style
    const { markdown, emittedIds } = serializeTodoMarkdownDetailed(
      items, formatNowLocal(), writeStyle, snap.fileExists ? parsed : undefined
    )
    const nextMd = Buffer.from(markdown, 'utf8').toString('utf8')
    if (nextMd !== markdown) return { conflict: 'Aborted save: text cannot round-trip through UTF-8.' }
    const reparsed = parseTodoMarkdown(nextMd, writeStyle)
    if (reparsed.hasUnclosedFence || reparsed.items.length !== items.length) {
      return { conflict: 'Aborted save: serialized Markdown round-trip item count mismatch (possible malformed fence/structure).' }
    }
    const saved = new Map(emittedIds.map((id, i) => [id, reparsed.items[i]]))
    for (const target of items) {
      const round = saved.get(target.id)
      if (!round || round.title !== target.title || round.section !== target.section || round.checked !== target.checked ||
          round.note !== target.note || round.detail !== target.detail || round.source !== target.source ||
          round.timestamp !== target.timestamp || round.suggestedBot !== target.suggestedBot ||
          !linksEqual(round.attachmentLinks, target.attachmentLinks)) {
        return { conflict: 'Aborted save: Markdown serialization could not round-trip all fields losslessly.' }
      }
    }

    const flush = chatStore.flushIfFull(snap.targetPath, saved, parsed.items, reparsed.items)
    if (flush) {
      try {
        await flush
      } catch {
        return { conflict: 'Chat migration queue full. Restore storage before saving more changes.' }
      }
    }
    const needsSeal = parsed.items.some((item) => {
      const s = saved.get(item.id)
      return s?.id !== item.id || s.rev !== item.rev
    })
    if (needsSeal && !(await pendingStore.flushSealsIfFull(snap.targetPath)).ok) {
      return { conflict: 'Pending sync seal queue full. Restore storage before saving more changes.' }
    }
    try {
      writeAtomicSync(
        snap.targetPath,
        nextMd,
        snap.mode,
        snap.fileExists ? { existed: true, hash: snap.docHash } : { existed: false }
      )
    } catch (e) {
      if (e instanceof Error && e.message === 'CONFLICT_EXTERNAL_WRITE') {
        disk.invalidate()
        return { conflict: 'TODO file was created, modified, or removed externally while saving; refreshed latest content.' }
      }
      throw e
    }

    disk.invalidate()
    ledgerWatcher.ensureWatcher()

    const nextSnap: DiskSnapshot = {
      fileExists: true,
      raw: nextMd,
      docHash: hashText(nextMd),
      targetPath: snap.targetPath,
      mode: snap.mode
    }
    cachedDocPath = nextSnap.targetPath
    cachedDocHash = nextSnap.docHash
    cachedFileExists = true
    cachedParsed = reparsed
    docStyle = reparsed.style

    // 只跟随提交前仍匹配的身份。删除或外部改写后即使旧 ID 重现也不再绑定。
    for (const dispatch of inFlightDispatches) {
      if (dispatch.kind !== 'item' || dispatch.ledgerPath !== snap.targetPath || !dispatch.current) continue
      const { id, rev } = dispatch.current
      dispatch.current = parsed.itemOriginalRev.get(id) === rev ? saved.get(id) : undefined
      // 失去回执归属时仍锁住最后一次确认的 ID，直到本次发送结束。
      if (dispatch.current) dispatch.lockItemId = dispatch.current.id
    }
    const migrateChats = async () => {
      try {
        await chatStore.migrateItemChats(snap.targetPath, saved, parsed.items, reparsed.items)
      } catch (e) {
        orca.log('Chat migration failed: ' + (e instanceof Error ? e.message : String(e)))
        return 'Chat bindings queued in memory; storage update failed.'
      }
    }
    return { saved, reparsed, nextSnap, migrateChats }
  }

  async function callAgentTool(name: string, args: unknown, receiptBudget?: number): Promise<ToolResult> {
    await ensureInitialized()
    return withTxLock(async () => {
      if (disposed) return { ok: false, code: 'ACCESS_DENIED', message: 'Reconnect to the active plugin before retrying.' }
      let committed = false
      try {
        const result = await agentTools(name, args, config.agentAccess, () => {
          if (disposed) throw new Error('Worker stopped')
          const snap = disk.readSync(config.resolvedFilePath, { useStatCache: false })
          if (snap.error) throw new Error(snap.error)
          const doc = parseCached(snap)
          return {
            ledgerId: hashText(snap.targetPath).slice(0, 16), doc,
            async commit(items) {
              const write = await commitLedger(snap, doc, items)
              if (!write.saved) return write
              committed = true
              // MCP 不追加面板变更，先封链并迁移会话，把潜在告警一并写入持久化回执。
              const { affectedIds, movedIds, prevRevs } = diffMutatedItems(doc.items, write.saved)
              inboxService.migrateItemIds(snap.targetPath, movedIds)
              const reopenedIds: string[] = []
              for (const prev of doc.items) {
                const next = write.saved.get(prev.id)
                if (prev.checked && next && !next.checked) reopenedIds.push(next.id)
              }
              if (reopenedIds.length > 0) inboxService.clearObservedActive(snap.targetPath, reopenedIds)
              const { storageError } = await pendingStore.sealItems(snap.targetPath, affectedIds, movedIds, prevRevs)
              if (storageError) orca.log('Pending sync chain seal failed: ' + storageError)
              const migrationWarning = await write.migrateChats()
              const warning = [storageError && 'Pending sync chain sealed in memory; storage update failed.', migrationWarning]
                .filter(Boolean).join(' ')
              return warning ? { ...write, warning } : write
            }
          }
        }, receiptBudget)
        if (committed) {
          await refreshInternal({ broadcastOnly: true, checkNewUrgent: true }).catch((e) => {
            orca.log('MCP refresh failed: ' + String(e))
            result.warning = [result.warning, 'Saved. Panel refresh failed.'].filter(Boolean).join(' ')
          })
        }
        return result
      } catch (e) {
        orca.log('MCP tool failed: ' + String(e))
        return { ok: false, code: 'IO_ERROR' }
      }
    })
  }

  function mutateTodoLedger(
    expectedFilePath: string | undefined,
    mutator: (doc: ParsedTodoDoc, snap: DiskSnapshot) => MutationOutcome
  ): Promise<TodoBoard> {
    return withTxLock(async () => {
      const snap = disk.readSync(config.resolvedFilePath, { useStatCache: false })
      const ledgerPath = snap.targetPath

      if (expectedFilePath && expectedFilePath !== ledgerPath) {
        const { responseBoard } = await refreshInternal()
        return { ...responseBoard, conflict: 'Active TODO file changed; refreshed latest ledger.' }
      }

      if (snap.error) {
        const { responseBoard } = await refreshInternal()
        return {
          ...responseBoard,
          error: snap.error,
          conflict: `Write blocked — cannot read TODO file: ${snap.error}`
        }
      }

      const parsed = parseCached(snap)
      if (snap.fileExists && parsed.hasUnclosedFence) {
        const { responseBoard } = await refreshInternal()
        return {
          ...responseBoard,
          conflict: 'Cannot safely write TODO file: an unclosed Markdown code fence (``` or ~~~) was detected. Please close it first.'
        }
      }

      const outcome = mutator(parsed, snap)
      if (outcome.error || outcome.conflict || !outcome.items) {
        const { responseBoard } = await refreshInternal()
        return {
          ...responseBoard,
          ...(outcome.error ? { error: outcome.error } : {}),
          ...(outcome.conflict ? { conflict: outcome.conflict } : {})
        }
      }

      const before = parsed.items.find((item) => item.id === outcome.trackInputId)
      const result = await commitLedger(snap, parsed, outcome.items)
      if (!result.saved) {
        const { responseBoard } = await refreshInternal({ checkNewUrgent: true })
        return { ...responseBoard, conflict: result.conflict }
      }
      const { nextSnap, reparsed } = result
      const after = outcome.trackInputId ? result.saved.get(outcome.trackInputId) : undefined
      const lastMutatedId = after?.id
      const lastMutatedRev = after?.rev
      if (after?.section === 'urgent' && !after.checked) statusService.recordSelfUrgent(ledgerPath, after.id)
      const migrationError = await result.migrateChats()
      // 面板写入可能引起其他任务 ID 顺移，或无摘要变更（如自动移入进行中）改变了目标 ID/rev，均需封住旧版本链。
      const {
        affectedIds: nonTargetAffected,
        movedIds: nonTargetMoved,
        prevRevs: nonTargetPrevRevs
      } = diffMutatedItems(parsed.items, result.saved, outcome.summary ? outcome.trackInputId : undefined)
      const sealRes = !outcome.summary && nonTargetAffected.size
        ? await pendingStore.sealItems(ledgerPath, nonTargetAffected, nonTargetMoved, nonTargetPrevRevs)
        : {}
      const changedFields = before && after
        ? (['title', 'source', 'detail', 'suggestedBot', 'note', 'timestamp', 'attachmentLinks'] as const)
            .filter((field) => JSON.stringify(before[field]) !== JSON.stringify(after[field]))
        : []
      const [pendingResult, legacyPending, chatState] = await Promise.all([
        outcome.summary
          ? pendingStore.append(ledgerPath, outcome.summary, {
              itemId: after?.id ?? before?.id,
              previousItemId: before?.id,
              previousRev: before?.rev,
              afterRev: after?.rev,
              reoccupiedRev: !after && before ? reparsed.items.find((item) => item.id === before.id)?.rev : undefined,
              kind: !after ? 'delete' : !before ? 'add' : before.checked !== after.checked
                ? after.checked ? 'complete' : 'reopen'
                : before.section !== after.section ? 'move' : 'update',
              section: after?.section ?? before?.section,
              title: after?.title ?? before?.title,
              changedFields,
              notePreview: after && (changedFields.includes('note') || (!before && after.note))
                ? after.note.slice(0, 100) : undefined
            }, nonTargetAffected.size ? { affected: nonTargetAffected, moved: nonTargetMoved, prevRevs: nonTargetPrevRevs } : undefined)
          : pendingStore.read(ledgerPath).then((r) => ({ items: r.items, addedId: undefined, storageError: r.ok ? undefined : r.error })),
        pendingStore.readLegacy({ useCache: true }),
        chatStore.getVisibleItemChatState(ledgerPath, reparsed.items, { useCache: true })
      ])
      const bots = botsService.getCached()
      const itemInbox = inboxService.computeItemInbox(
        ledgerPath,
        reparsed.items,
        bots,
        chatState.entriesByItem,
        uniqueAnchors(reparsed.items)
      )
      // 在事务锁内原子迁移（含删除目标 before.id -> ''）并仅清除重开后的目标最终 ID，避免误伤顶替旧 ID 的同种子兄弟项
      const allMoved = new Map(nonTargetMoved)
      if (before) {
        if (!after) allMoved.set(before.id, '')
        else if (before.id !== after.id) allMoved.set(before.id, after.id)
      }
      inboxService.migrateItemIds(ledgerPath, allMoved)
      if (before?.checked && after && !after.checked) {
        inboxService.clearObservedActive(ledgerPath, [after.id])
      }
      const fullBoard = buildBoardObject(
        ledgerPath,
        nextSnap,
        reparsed,
        pendingResult.items,
        bots,
        botsService.resolveDefaultBot(config.defaultBot, bots),
        config,
        {
          snapshotVersion,
          lastMutatedId,
          lastMutatedRev,
          lastMutatedChangeId: pendingResult.addedId,
          legacyPendingCount: legacyPending.length,
          ...(chatState.itemChats ? { itemChats: chatState.itemChats } : {}),
          ...(chatState.lastDispatches ? { lastDispatches: chatState.lastDispatches } : {}),
          ...(Object.keys(itemInbox).length > 0 ? { itemInbox } : {}),
          mcpWarning,
          configWarning,
          accessBlocked,
          storageError: [migrationError, sealRes.storageError, pendingResult.storageError].filter(Boolean).join(' ')
        }
      )

      return (await publishBroadcastIfNeeded(fullBoard, true)) ?? capBoardForIpc(fullBoard, RESPONSE_MAX_BYTES)
    })
  }

  const { openPanel, openRawFile, openChat } = createFileAndChatOpener({
    orca,
    runner,
    botsService,
    chatStore,
    getConfig: () => config,
    getLocaleContext: () => ({ docStyle, clientLocale }),
    ensureInitialized,
    withTxLock,
    readDiskFresh: () => disk.readSync(config.resolvedFilePath, { useStatCache: false }),
    invalidateDisk: () => disk.invalidate(),
    ensureWatcher: () => ledgerWatcher.ensureWatcher(),
    parseCached,
    refreshBoard: async () => (await refreshInternal()).responseBoard
  })

  async function itemAssociation(ledgerPath: string, items: TodoItem[], item: TodoItem, targetBot: string) {
    const unique = uniqueAnchors(items)
    const liveIds = new Set(items.map((i) => i.id))
    const saved = (await chatStore.getItemEntries(ledgerPath, item, unique, liveIds))[targetBot]
    const anchors = new Set(item.links.map((l) => l.url).filter((url) => unique.has(url)))
    return { saved, anchors }
  }

  async function listRelatedItems(input: ListRelatedItemsInput): Promise<RelatedItemsResult> {
    const unavailable = { items: [], partial: false, error: true }
    try {
      await ensureInitialized()
      const { targetBot } = input
      if (!targetBot || targetBot.startsWith('-') || !(await botsService.discover()).includes(targetBot)) return unavailable
      const snap = disk.readSync(config.resolvedFilePath, { useStatCache: false })
      if (snap.error || input.expectedFilePath !== snap.targetPath) return unavailable
      const { items } = parseCached(snap)
      const item = items.find((i) => i.id === input.itemId)
      if (!item) return unavailable
      const association = await itemAssociation(snap.targetPath, items, item, targetBot)
      const [result, status] = await Promise.all([
        botsService.listRelatedItems(targetBot, association),
        association.saved?.chatId ? botsService.chatStatus(targetBot, association.saved.chatId) : undefined
      ])
      if (status === 'unknown') result.error = true
      const savedChatActive = !status || status === 'unknown' ? undefined : status === 'active'
      return { ...result, savedChatActive }
    } catch {
      return unavailable
    }
  }

  function pendingChanged(isZh: boolean): string {
    return isZh ? '待同步内容已变化，请重新确认。' : 'Pending edits changed. Review and confirm again.'
  }

  function matchesPending(ledgerPath: string, items: TodoBoard['pendingChanges'], snapshot: PendingSnapshot): boolean {
    return Array.isArray(snapshot) && snapshot.length === items.length &&
      items.every((item, i) => item.id === snapshot[i]?.id && item.overflowGeneration === snapshot[i].overflowGeneration) &&
      pendingStore.filterNotInFlight(ledgerPath, items).length === items.length
  }

  function ackWarning(isZh: boolean): string {
    return isZh ? '已发送，队列清理失败，请勿重发。' : 'Sent, but pending queue cleanup failed. Do not resend.'
  }

  async function notifyAgent(input: NotifyAgentInput): Promise<NotifyAgentResult> {
    await ensureInitialized()

    // 在进入事务锁前完成异步 Bot 发现，避免阻塞后续读写或造成发现窗口期内的陈旧快照
    const bots = await botsService.discover(false)

    type NotifyPrep =
      | { ok: false; error: string; targetBot?: string; storageError?: string }
      | { ok: true; kind: 'ack'; result: NotifyAgentResult }
      | Dispatch

    function register(dispatch: Dispatch) {
      inFlightDispatches.add(dispatch)
      if (dispatch.sentChangeIds.length) pendingStore.markInFlight(dispatch.ledgerPath, dispatch.sentChangeIds)
      return dispatch
    }

    async function retryAck(ledgerPath: string, ids: string[], generation: number | undefined, targetBot: string, isZh: boolean): Promise<NotifyPrep> {
      const ack = await pendingStore.ackSentIds(ledgerPath, ids, generation)
      const { responseBoard } = await refreshInternal({ extraStorageError: ack.storageError })
      return { ok: true, kind: 'ack', result: {
        ok: true, targetBot, board: responseBoard, warning: true,
        message: ack.storageError ? ackWarning(isZh) :
          isZh ? '已清理上次发送的记录，未重复发送。' : 'Cleared previously sent edits without resending.'
      } }
    }

    const prep: NotifyPrep = await withTxLock(async (): Promise<NotifyPrep> => {
      const snap = disk.readSync(config.resolvedFilePath, { useStatCache: false })
      const ledgerPath = snap.targetPath
      const isZh = getEffectiveLocale(config.language, clientLocale ?? (docStyle === 'zh' ? 'zh-CN' : 'en')) === 'zh-CN'

      if (input.pendingSnapshot !== undefined &&
          (input.expectedFilePath !== ledgerPath || input.expectedChangeIds !== undefined || input.itemId)) {
        return { ok: false, error: pendingChanged(isZh) }
      }
      if (input.expectedFilePath && input.expectedFilePath !== ledgerPath) {
        return {
          ok: false,
          error: isZh ? '台账路径已切换，面板已刷新，请确认后再发送。' : 'Active TODO file changed; please refresh and retry.'
        }
      }
      if (snap.error) return { ok: false, error: snap.error }

      const parsed = parseCached(snap)
      const targetBot = (input.targetBot || botsService.resolveDefaultBot(config.defaultBot, bots)).trim()
      if (!targetBot) {
        return { ok: false, error: isZh ? '未配置或未发现可用的目标 Bot。' : 'No available target Orca bot found.' }
      }
      if (/[\r\n\0]/.test(targetBot)) {
        return { ok: false, error: 'Invalid target bot name.' }
      }

      const instruction = (input.instruction || '').trim()

      if (input.itemId) {
        const item = parsed.items.find((i) => i.id === input.itemId)
        if (!item) {
          return {
            ok: false,
            error: isZh ? '该待办已被删除或修改，请刷新确认后再发送。' : 'This item was removed or changed externally. Please refresh first.'
          }
        }
        if (input.expectedItemRev && item.rev !== input.expectedItemRev) {
          return {
            ok: false,
            error: isZh ? '该待办内容已被外部更新，面板已刷新，请重新确认后再发送。' : 'This item was updated externally. Please review the latest text before sending.'
          }
        }

        if ([...inFlightDispatches].some((d) => d.kind === 'item' && d.ledgerPath === ledgerPath &&
            d.targetBot === targetBot && (d.current?.id === item.id || d.lockItemId === item.id ||
              (d.item.id === item.id && d.item.rev === item.rev)))) {
          return {
            ok: false,
            error: isZh
              ? `该待办正在发送给 ${targetBot}，请勿重复提交。`
              : `This item is already being dispatched to ${targetBot}.`
          }
        }

        const ackIds = input.ackChangeId ? [input.ackChangeId] : []
        if (
          ackIds.length > 0 &&
          pendingStore.filterNotInFlight(ledgerPath, [{ id: ackIds[0], at: '', summary: '' }]).length === 0
        ) {
          return {
            ok: false,
            error: isZh
              ? '该条变更正在通知中，请勿重复提交。'
              : 'This edit is already being notified.'
          }
        }

        if (input.ackChangeId && pendingStore.getUnacked(ledgerPath)?.ids.has(input.ackChangeId)) {
          return retryAck(ledgerPath, ackIds, undefined, targetBot, isZh)
        }

        if (input.chatMode === 'item' && (!Number.isSafeInteger(input.itemNumber) || !input.itemNumber || input.itemNumber < 1)) {
          return { ok: false, error: isZh ? '关联任务编号无效。' : 'Invalid related item number.' }
        }
        if (input.chatMode !== undefined && !['new', 'reuse', 'item'].includes(input.chatMode)) {
          return { ok: false, error: 'Invalid chat mode.' }
        }
        const msg = botsService.buildItemMessage(item, ledgerPath, instruction, isZh, input.intent)
        return register({
          ok: true,
          kind: 'item',
          lockItemId: item.id,
          current: item,
          ledgerPath,
          targetBot,
          item,
          items: parsed.items,
          subject: msg.subject,
          body: msg.body,
          sentChangeIds: ackIds,
          chatArg: 'new',
          isZh
        })
      }

      const pendingRes = await pendingStore.read(ledgerPath)
      if (!pendingRes.ok) {
        return { ok: false, error: `Pending queue read failed: ${pendingRes.error}` }
      }
      if (input.pendingSnapshot !== undefined && !matchesPending(ledgerPath, pendingRes.items, input.pendingSnapshot)) {
        return { ok: false, error: pendingChanged(isZh) }
      }
      if ([...inFlightDispatches].some((d) => d.kind === 'batch' && d.ledgerPath === ledgerPath && d.targetBot === targetBot)) {
        return {
          ok: false,
          error: isZh
            ? `正在向 ${targetBot} 同步变更，请勿重复提交。`
            : `Already syncing edits to ${targetBot}.`
        }
      }

      // 跨面板/跨请求并发防重：排除另一路正在发送中的变更 ID，并支持绑定面板可见变更范围
      const expectedSet = input.expectedChangeIds && input.expectedChangeIds.length > 0 ? new Set(input.expectedChangeIds) : null
      const scoped = expectedSet ? pendingRes.items.filter((c) => expectedSet.has(c.id)) : pendingRes.items
      const eligible = pendingStore.filterNotInFlight(ledgerPath, scoped)
      if (eligible.length === 0 && !instruction) {
        const alreadySending = scoped.length > 0
        return {
          ok: false,
          error: alreadySending
            ? isZh
              ? '该批变更正在同步发送中，请勿重复提交。'
              : 'These edits are already being synced to the bot.'
            : isZh
              ? '当前没有待同步的本地编辑记录。'
              : 'No pending local edits to sync.'
        }
      }

      // 批量同步默认走目标 Bot 的专用同步会话（同自然日内复用，跨日或单会话满 30 次时轮换新会话）
      if (input.chatMode === 'item') return { ok: false, error: 'Item routing requires a TODO.' }
      const sentChangeIds = eligible.map((c) => c.id)
      const overflowGeneration = pendingRes.items[0]?.overflowGeneration
      const sent = pendingStore.getUnacked(ledgerPath)
      const unsent = sent ? eligible.filter((c) => !sent.ids.has(c.id)) : eligible
      const newOverflow = overflowGeneration !== undefined && sent?.generation !== overflowGeneration
      if (sent && input.clearPendingChanges && sentChangeIds.length && !unsent.length && !newOverflow && !instruction) {
        return retryAck(ledgerPath, sentChangeIds, overflowGeneration, targetBot, isZh)
      }
      const msg = botsService.buildBatchSyncMessage(unsent, ledgerPath, instruction, isZh, newOverflow, parsed.items)
      if (!msg.editCount && !instruction && !newOverflow) {
        const ack = input.clearPendingChanges ? await pendingStore.ackSentIds(ledgerPath, sentChangeIds) : undefined
        const cleared = ack && !ack.storageError
        return {
          ok: false, targetBot, storageError: ack?.storageError,
          error: isZh
            ? cleared ? '编辑已相互抵消，已清除记录，未通知 Bot。' : '编辑已相互抵消，记录未清除，未通知 Bot。'
            : cleared ? 'Edits cancelled out and were cleared without notifying the bot.'
              : 'Edits cancelled out. Records kept, bot not notified.'
        }
      }
      const savedSync = input.chatMode === 'new' ? '' : await chatStore.getBatchSyncChat(ledgerPath, targetBot).catch(() => null)
      if (savedSync === null) return { ok: false, error: isZh ? '读取同步会话失败。' : 'Cannot read the sync chat.' }
      if (input.chatMode === 'reuse' && savedSync && input.chatId && input.chatId !== savedSync) {
        return { ok: false, error: isZh ? '无法验证同步会话。' : 'Cannot verify the sync chat.' }
      }

      return register({
        ok: true,
        kind: 'batch',
        overflowGeneration,
        ledgerPath,
        targetBot,
        subject: msg.subject,
        body: msg.body,
        sentChangeIds,
        chatArg: savedSync || 'new',
        isZh
      })
    })

    if (!prep.ok) {
      const { responseBoard } = await withTxLock(() => refreshInternal({ extraStorageError: prep.storageError }))
      return { ok: false, targetBot: prep.targetBot ?? input.targetBot ?? '', message: prep.error, board: responseBoard }
    }

    if (prep.kind === 'ack') return prep.result

    try {
      let usedChatArg = prep.chatArg
      const { targetBot, ledgerPath, isZh } = prep
      const unavailable = {
        ok: false, targetBot,
        message: isZh ? '任务或会话已关闭、归属不符或无法验证，请刷新或选择「派发新子项」。'
          : 'Item or chat closed, mismatched or unverified. Refresh or start a new sub-task.'
      }
      let body = prep.body
      let bindingId: string | undefined
      let matchedAnchor: string | undefined
      async function closedChat() {
        if (bindingId) {
          await chatStore.clearItemChat(ledgerPath, bindingId, targetBot, usedChatArg).catch((e) => {
            orca.log('Failed to clear closed chat: ' + String(e))
          })
        }
        const { responseBoard } = await withTxLock(() => refreshInternal())
        return { ...unavailable, board: responseBoard, closedChatId: usedChatArg }
      }

      if (input.chatMode === 'reuse' || input.chatMode === 'item') {
        if (!bots.includes(targetBot) || targetBot.startsWith('-')) return unavailable
        if (prep.kind === 'item') {
          const association = await itemAssociation(ledgerPath, prep.items, prep.item, targetBot).catch(() => null)
          if (!association) return unavailable
          bindingId = association.saved?.sourceItemId ?? prep.item.id
          if (association.saved?.sourceItemId) matchedAnchor = association.saved.primaryUrl
          if (input.chatMode === 'item') {
            const linked = await botsService.verifyItem(targetBot, input.itemNumber!, association)
            if (!linked || !canContinueItem(linked)) return unavailable
            // --item 在会话消失时会回落到 Home，固定已验证的 --chat，关闭后直接失败。
            matchedAnchor = linked.matchedAnchor ?? matchedAnchor
            usedChatArg = linked.chatId
            body = (isZh ? `继续 Bot Item #${linked.number}\n` : `Continue Bot Item #${linked.number}\n`) + body
          } else {
            if (!association.saved?.chatId) return unavailable
            usedChatArg = association.saved.chatId
          }
        }
        if (input.chatId && input.chatId !== usedChatArg) return unavailable
        const status = await botsService.chatStatus(targetBot, usedChatArg)
        if (status === 'missing' && bindingId) return await closedChat()
        if (status !== 'active') return unavailable

        // CLI 校验期间可能发生外部编辑，重新核对实际命中的链接和旧键归属。
        const latest = disk.readSync(config.resolvedFilePath, { useStatCache: false })
        if (latest.error || latest.targetPath !== ledgerPath) return unavailable
        if (prep.kind === 'item') {
          const { items } = parseCached(latest)
          if (prep.current?.id !== prep.item.id || prep.current.rev !== prep.item.rev ||
              !items.some((i) => i.id === prep.item.id && i.rev === prep.item.rev) ||
              (bindingId !== prep.item.id && items.some((i) => i.id === bindingId)) ||
              (matchedAnchor && !uniqueAnchors(items).has(matchedAnchor))) return unavailable
        }
      }
      let res = await botsService.sendHandoff(targetBot, prep.subject, body, { chat: usedChatArg })
      if (!res.ok && usedChatArg !== 'new' && botsService.isMissingChatError(res.stderr || res.stdout)) {
        if (prep.kind === 'batch' && !input.chatMode) {
          usedChatArg = 'new'
          res = await botsService.sendHandoff(targetBot, prep.subject, body, { chat: 'new' })
        } else {
          return await closedChat()
        }
      }

      if (!res.ok) {
        const errDetail = (res.stderr || res.stdout || 'send failed').trim().slice(0, 220)
        return {
          ok: false,
          targetBot: prep.targetBot,
          message: prep.isZh ? `发送给 ${prep.targetBot} 失败：${errDetail}` : `Failed to notify ${prep.targetBot}: ${errDetail}`
        }
      }

      const resolvedChatId =
        botsService.extractChatId(res.stdout) || (usedChatArg && usedChatArg !== 'new' ? usedChatArg : '')
      let warning = !resolvedChatId
      if (resolvedChatId) {
        try {
          if (prep.kind === 'item') {
            await withTxLock(async () => {
              const latest = disk.readSync(ledgerPath, { useStatCache: false })
              const current = prep.current
              const doc = !latest.error && latest.targetPath === ledgerPath ? parseCached(latest) : undefined
              const item = current && doc?.items.find((i) => i.id === current.id && i.rev === current.rev)
              if (!doc || !item) {
                warning = true
                return
              }
              await chatStore.setItemChat(ledgerPath, item, targetBot, resolvedChatId, {
                anchors: uniqueAnchors(doc.items),
                intent: input.intent,
                itemNumber: input.chatMode === 'item' ? input.itemNumber : undefined,
                liveIds: new Set(doc.items.map((i) => i.id)),
                deferPrune: input.boardTruncated || doc.hasUnclosedFence
              })
            })
          } else {
            await chatStore.setBatchSyncChat(ledgerPath, targetBot, resolvedChatId, usedChatArg === 'new')
          }
        } catch {
          warning = true
        }
      }

      let updatedBoard: TodoBoard | undefined
      let ackFailed = false
      let finalMessage = isZh
        ? usedChatArg === 'new' ? `已新开会话发送给 ${targetBot}` : `已在原会话发送给 ${targetBot}`
        : `Sent to ${targetBot} (${usedChatArg === 'new' ? 'new' : 'existing'} chat)`

      if ((input.clearPendingChanges || input.ackChangeId) && prep.sentChangeIds.length > 0) {
        updatedBoard = await withTxLock(async () => {
          const generation = prep.kind === 'batch' ? prep.overflowGeneration : undefined
          const ack = await pendingStore.ackSentIds(prep.ledgerPath, prep.sentChangeIds, generation)
          if (ack.storageError) {
            ackFailed = true
            pendingStore.rememberSent(prep.ledgerPath, prep.sentChangeIds, generation)
          }
          const { responseBoard } = await refreshInternal({ extraStorageError: ack.storageError })
          return responseBoard
        })
      }

      // 发送已经成功，台账冲突与关联存储失败都不能触发重复派发。
      if (prep.kind === 'item' && input.moveToDoing && prep.item.section !== 'doing') {
        try {
          const movedBoard = await mutateTodoLedger(prep.ledgerPath, (doc) => {
            if (!prep.current || prep.current.rev !== prep.item.rev) {
              return { conflict: 'Dispatched item was modified or removed.' }
            }
            return applyDispatchDoingMutation(doc, { id: prep.current.id, expectedRev: prep.current.rev })
          })
          updatedBoard = movedBoard
          if (movedBoard.conflict || movedBoard.error) {
            finalMessage = prep.isZh
              ? `已发送给 ${prep.targetBot}（但台账刚被外部修改，未自动移入进行中）`
              : `Sent to ${prep.targetBot} (file changed externally; not moved to In Progress)`
          } else {
            finalMessage = prep.isZh
              ? `${finalMessage}，并移入进行中`
              : `${finalMessage} & moved to In Progress`
          }
        } catch (moveErr) {
          const detail = (moveErr instanceof Error ? moveErr.message : String(moveErr)).slice(0, 140)
          finalMessage = prep.isZh
            ? `已发送给 ${prep.targetBot}（但自动移入进行中写盘失败：${detail}）`
            : `Sent to ${prep.targetBot} (auto-move write failed: ${detail})`
        }
      } else if (prep.kind === 'item' && !updatedBoard) {
        updatedBoard = (await withTxLock(() => refreshInternal())).responseBoard
      }

      return {
        ok: true,
        targetBot: prep.targetBot,
        ...(warning || ackFailed ? { warning: true } : {}),
        message: ackFailed ? ackWarning(isZh) : warning ? finalMessage + (isZh ? '，但本地关联保存失败，请勿重复发送' : ' — failed to save local link, do not resend') : finalMessage,
        ...(resolvedChatId ? { chatId: resolvedChatId } : {}),
        ...(updatedBoard ? { board: updatedBoard } : {})
      }
    } finally {
      inFlightDispatches.delete(prep)
      if (prep.sentChangeIds.length > 0) {
        pendingStore.releaseInFlight(prep.ledgerPath, prep.sentChangeIds)
      }
      if (!disposed && prep.kind === 'item') {
        void runInboxSync(true)
      }
    }
  }

  const activePanels = new Map<string, number>()
  let initialDiscoveryDone = false
  let inboxTimer: ReturnType<typeof setTimeout> | undefined

  function panelActive(): boolean {
    const now = Date.now()
    for (const [id, expires] of activePanels) {
      if (expires <= now) activePanels.delete(id)
    }
    return activePanels.size > 0
  }

  // 与文件 watcher 解耦，用户将磁盘轮询调到 120 秒也不影响后台自动结项。
  function scheduleInboxSync(): void {
    clearTimeout(inboxTimer)
    const active = panelActive()
    if (disposed || (!active && !config.inboxAutoComplete)) return
    inboxTimer = setTimeout(() => {
      if (panelActive() || config.inboxAutoComplete) void runInboxSync()
    }, active ? INBOX_CACHE_TTL_MS : 60_000)
  }

  async function setPanelActive(id: string, active: boolean): Promise<void> {
    await ensureInitialized()
    if (disposed) return
    const wasActive = panelActive()
    if (active) activePanels.set(id, Date.now() + 45_000)
    else activePanels.delete(id)
    if (active && !wasActive && initialDiscoveryDone) void runInboxSync(true)
    if (!active && wasActive && !panelActive()) scheduleInboxSync()
  }

  let inboxSyncInFlight: Promise<void> | null = null
  let pendingForceSync = false

  async function runInboxSyncOnce(force: boolean): Promise<void> {
    if (disposed || (!options.enableInboxSync && !config.inboxAutoComplete)) return
    const syncGen = inboxGen
    const snap = disk.readSync(config.resolvedFilePath, { useStatCache: !force })
    if (snap.error) return
    const syncLedgerPath = snap.targetPath
    const parsed = parseCached(snap)
    const bots = botsService.getCached()
    if (bots.length === 0 || parsed.items.length === 0) return
    const chatState = await chatStore.getVisibleItemChatState(syncLedgerPath, parsed.items, { useCache: true })
    const outcome = await inboxService.syncRelevantBots(
      syncLedgerPath,
      parsed.items,
      bots,
      chatState.entriesByItem,
      force,
      config.inboxAutoComplete
    )
    if (disposed || syncGen !== inboxGen) return

    await withTxLock(async () => {
      if (disposed || syncGen !== inboxGen) return
      const latestSnap = disk.readSync(config.resolvedFilePath, { useStatCache: !force })
      if (latestSnap.error || latestSnap.targetPath !== syncLedgerPath) return
      const latestParsed = parseCached(latestSnap)
      const ledgerPath = latestSnap.targetPath
      const latestBots = botsService.getCached()
      const latestChats = await chatStore.getVisibleItemChatState(ledgerPath, latestParsed.items, {
        useCache: true,
        strict: true
      })
      if (!latestChats.ok) {
        if (outcome.changed) {
          await refreshInternal({ broadcastOnly: true, useStatCache: true })
        }
        return
      }
      const inboxSnap = inboxService.computeItemInboxSnapshot(
        ledgerPath,
        latestParsed.items,
        latestBots,
        latestChats.entriesByItem,
        uniqueAnchors(latestParsed.items)
      )

      inboxService.reconcileObservedActive(ledgerPath, latestParsed.items, inboxSnap, Boolean(config.inboxAutoComplete))

      if (config.inboxAutoComplete && !latestParsed.hasUnclosedFence) {
        const candidates: { item: TodoItem; link: NonNullable<TodoBoard['itemInbox']>[string] }[] = []
        for (const item of latestParsed.items) {
          if (!inboxService.canAutoComplete(ledgerPath, item, inboxSnap, outcome.succeededBots)) continue
          const link = inboxSnap.links[item.id]
          if (link) candidates.push({ item, link })
        }

        if (candidates.length > 0) {
          const nextItems = latestParsed.items.slice()
          const completedMeta: { origId: string; prevSection: TodoSection; title: string; bot: string; num: number }[] = []
          for (const { item, link } of candidates) {
            const idx = nextItems.findIndex((x) => x.id === item.id)
            if (idx < 0 || nextItems[idx].checked) continue
            nextItems[idx] = { ...nextItems[idx], checked: true, section: 'done' }
            completedMeta.push({
              origId: item.id,
              prevSection: item.section,
              title: item.title,
              bot: link.primary.bot,
              num: link.primary.number
            })
          }
          if (completedMeta.length > 0) {
            const write = await commitLedger(latestSnap, latestParsed, nextItems)
            if (write.saved && write.reparsed && write.nextSnap) {
              const { affectedIds, movedIds, prevRevs } = diffMutatedItems(latestParsed.items, write.saved)
              // 先按提交后的新旧 ID 映射整体迁移存活条目的观测状态，再仅清除已结项条目的最终 ID，避免同种子换号误伤兄弟条目
              inboxService.migrateItemIds(ledgerPath, movedIds)
              const sealRes = affectedIds.size
                ? await pendingStore.sealItems(ledgerPath, affectedIds, movedIds, prevRevs)
                : {}
              const migrationError = await write.migrateChats()
              const autoCompleted: AutoCompletedNotice[] = []
              const nowMs = Date.now()
              for (let i = 0; i < completedMeta.length; i++) {
                const m = completedMeta[i]
                const after = write.saved.get(m.origId)
                const finalId = after?.id ?? m.origId
                inboxService.clearObservedActive(ledgerPath, [finalId])
                autoCompleted.push({
                  token: `${nowMs}_${i}_${finalId}`,
                  itemId: finalId,
                  rev: after?.rev ?? '',
                  title: m.title,
                  previousSection: m.prevSection,
                  bot: m.bot,
                  itemNumber: m.num
                })
              }
              const [pendingRes, legacyPending, postChats] = await Promise.all([
                pendingStore.read(ledgerPath, { useCache: true }),
                pendingStore.readLegacy({ useCache: true }),
                chatStore.getVisibleItemChatState(ledgerPath, write.reparsed.items, { useCache: true })
              ])
              const postInbox = inboxService.computeItemInbox(
                ledgerPath,
                write.reparsed.items,
                latestBots,
                postChats.entriesByItem,
                uniqueAnchors(write.reparsed.items)
              )
              const fullBoard = buildBoardObject(
                ledgerPath,
                write.nextSnap,
                write.reparsed,
                pendingRes.items,
                latestBots,
                botsService.resolveDefaultBot(config.defaultBot, latestBots),
                config,
                {
                  snapshotVersion,
                  legacyPendingCount: legacyPending.length,
                  ...(postChats.itemChats ? { itemChats: postChats.itemChats } : {}),
                  ...(postChats.lastDispatches ? { lastDispatches: postChats.lastDispatches } : {}),
                  ...(Object.keys(postInbox).length > 0 ? { itemInbox: postInbox } : {}),
                  autoCompleted,
                  mcpWarning,
                  configWarning,
                  accessBlocked,
                  storageError: [migrationError, sealRes.storageError].filter(Boolean).join(' ')
                }
              )
              await publishBroadcastIfNeeded(fullBoard, true)
              return
            }
          }
        }
      }

      if (outcome.changed) {
        await refreshInternal({ broadcastOnly: true, useStatCache: true })
      }
    })
  }

  /** 合并并发强制刷新请求为单次尾随轮次，避免多路 CLI 同步同时在飞 */
  async function runInboxSync(force = false): Promise<void> {
    if (disposed || (!options.enableInboxSync && !config.inboxAutoComplete)) return
    if (inboxSyncInFlight) {
      if (force) pendingForceSync = true
      await inboxSyncInFlight
      return
    }
    clearTimeout(inboxTimer)
    const runnerLoop = (async () => {
      let nextForce = force
      while (!disposed) {
        pendingForceSync = false
        try {
          await runInboxSyncOnce(nextForce)
        } catch {
          // Bot Inbox 同步为增强能力，CLI 异常不阻塞主台账
        }
        if (!pendingForceSync) break
        nextForce = true
      }
    })()
    inboxSyncInFlight = runnerLoop
    try {
      await runnerLoop
    } finally {
      if (inboxSyncInFlight === runnerLoop) {
        inboxSyncInFlight = null
        scheduleInboxSync()
      }
    }
  }

  async function handleToggle(input: TodoToggleInput): Promise<TodoBoard> {
    await ensureInitialized()
    return mutateTodoLedger(input.expectedFilePath, (doc) => applyToggleMutation(doc, input))
  }

  async function handleMove(input: TodoMoveInput): Promise<TodoBoard> {
    await ensureInitialized()
    return mutateTodoLedger(input.expectedFilePath, (doc) => applyMoveMutation(doc, input))
  }

  async function handleUpsert(input: TodoUpsertInput): Promise<TodoBoard> {
    await ensureInitialized()
    return mutateTodoLedger(input.expectedFilePath, (doc) => applyUpsertMutation(doc, input))
  }

  async function handleDelete(input: TodoDeleteInput): Promise<TodoBoard> {
    await ensureInitialized()
    return mutateTodoLedger(input.expectedFilePath, (doc) => applyDeleteMutation(doc, input))
  }

  async function handleSaveSettings(input: SaveSettingsInput): Promise<TodoBoard> {
    await ensureInitialized()
    const res = await withTxLock(() =>
      executeSaveSettingsTx(input, {
        orca,
        getConfig: () => config,
        getClientLocale: () => clientLocale,
        isDisposed: () => disposed,
        setAccessBlocked: (blocked) => {
          accessBlocked = blocked
        },
        loadSettingsPreserveOnFailure,
        restartWatcher: () => ledgerWatcher.restart(),
        refreshAfterSave: async (initUrgentBaseline) =>
          (await refreshInternal({ refreshBots: false, initUrgentBaseline })).responseBoard
      })
    )
    // 后台刷新 Bot 列表与关联 Bot Inbox（不阻塞设置保存响应）
    if (!disposed) {
      void botsService.discover(true).then(async () => {
        if (disposed) return
        await withTxLock(() => refreshInternal({ broadcastOnly: true, useStatCache: true }))
        if (panelActive() || config.inboxAutoComplete) void runInboxSync(true)
      })
    }
    return res
  }

  async function handleLoad(input?: TodoLoadInput): Promise<TodoBoard> {
    if (input?.clientLocale === 'en' || input?.clientLocale === 'zh-CN') {
      clientLocale = input.clientLocale
    }
    await ensureInitialized()
    if (input?.force) await botsService.discover(true)
    const { responseBoard } = await withTxLock(() =>
      refreshInternal({
        checkNewUrgent: false,
        refreshBots: false,
        useStatCache: !input?.force,
        limit: input?.limit
      })
    )
    if (input?.force && !disposed) {
      void runInboxSync(true)
    }
    return responseBoard
  }

  /** 供命令面板刷新命令使用：基于完整未裁剪台账统计准确未结数 */
  async function handleRefreshCommand(): Promise<string> {
    await ensureInitialized()
    await botsService.discover(true)
    const { fullBoard } = await withTxLock(() =>
      refreshInternal({ checkNewUrgent: false, refreshBots: false, useStatCache: false })
    )
    if (!disposed) void runInboxSync(true)
    const open = fullBoard.items.filter((i) => !i.checked).length
    return `Refreshed Agent Todos: ${open} open items`
  }

  async function handleClearPending(input?: {
    pendingSnapshot?: PendingSnapshot
    expectedFilePath?: string
    adoptLegacy?: boolean
    dismissLegacy?: boolean
  }): Promise<TodoBoard> {
    await ensureInitialized()
    return withTxLock(async () => {
      const snap = disk.readSync(config.resolvedFilePath, { useStatCache: false })
      const ledgerPath = snap.targetPath
      if (input?.pendingSnapshot !== undefined) {
        const current = await pendingStore.read(ledgerPath)
        if (!current.ok || input.expectedFilePath !== ledgerPath || !matchesPending(ledgerPath, current.items, input.pendingSnapshot)) {
          const { responseBoard } = await refreshInternal()
          const zh = getEffectiveLocale(config.language, clientLocale ?? (docStyle === 'zh' ? 'zh-CN' : 'en')) === 'zh-CN'
          return { ...responseBoard, conflict: current.ok ? pendingChanged(zh) : `Pending queue read failed: ${current.error}` }
        }
      }
      if (input?.expectedFilePath && input.expectedFilePath !== ledgerPath) {
        const { responseBoard } = await refreshInternal()
        return responseBoard
      }
      if (input?.dismissLegacy) {
        await pendingStore.dismissLegacy()
        const { responseBoard } = await refreshInternal()
        return responseBoard
      }
      if (input?.adoptLegacy) {
        const res = await pendingStore.adoptLegacy(ledgerPath)
        const { responseBoard } = await refreshInternal({ extraStorageError: res.storageError })
        return responseBoard
      }
      const saved = await pendingStore.write(ledgerPath, [])
      const { responseBoard } = await refreshInternal({
        extraStorageError: saved.ok ? undefined : `Pending queue clear failed: ${saved.error}`
      })
      return responseBoard
    })
  }

  async function start(): Promise<void> {
    if (disposed) return
    // 并行启动异步 Bot 发现，绝不让最多 6 秒的外部 CLI 卡住首屏本地 TODO.md 加载
    const bgBots = botsService.discover(true)
    await withTxLock(async () => {
      if (disposed) return
      await loadSettingsPreserveOnFailure()
      if (disposed) return
      await refreshInternal({ checkNewUrgent: false, refreshBots: false, initUrgentBaseline: true })
      if (disposed) return
      ledgerWatcher.restart()
    })
    void bgBots.then(async () => {
      if (disposed) return
      await withTxLock(async () => {
        if (disposed) return
        await refreshInternal({ broadcastOnly: true, useStatCache: true })
      })
      // 面板可能早于慢速 Bot 发现激活，首轮仍要立即探测 URL 关联。
      initialDiscoveryDone = true
      if (!disposed && (panelActive() || config.inboxAutoComplete)) void runInboxSync(true)
    })
  }

  function stop(): void {
    disposed = true
    clearTimeout(inboxTimer)
    mcp?.close()
    mcp = undefined
    ledgerWatcher.stop()
    while (externalDisposables.length > 0) {
      const fn = externalDisposables.pop()
      try {
        fn?.()
      } catch {
        // ignore
      }
    }
  }

  return {
    start: ensureInitialized,
    get mcpPort() { return mcp?.port },
    callAgentTool,
    stop,
    loadSettings: loadSettingsPreserveOnFailure,
    restartWatcherAndTimer: () => {
      if (!disposed) ledgerWatcher.restart()
    },
    handleLoad,
    handleRefreshCommand,
    handleToggle,
    handleMove,
    handleUpsert,
    handleDelete,
    handleSaveSettings,
    handleClearPending,
    openPanel,
    openRawFile,
    listRelatedItems,
    openChat,
    notifyAgent,
    syncInbox: runInboxSync,
    setPanelActive,
    onSettingsChangedExternal: async () => {
      if (disposed) return
      const prevAuto = config.inboxAutoComplete
      const prevResolved = config.resolvedFilePath
      const prevPoll = config.pollIntervalSec
      await withTxLock(async () => {
        if (disposed) return
        await loadSettingsPreserveOnFailure()
        if (disposed) return
        if (config.resolvedFilePath !== prevResolved || config.pollIntervalSec !== prevPoll) {
          ledgerWatcher.restart()
        }
        await refreshInternal({
          refreshBots: false,
          initUrgentBaseline: config.resolvedFilePath !== prevResolved
        })
      })
      if (disposed) return
      void botsService.discover(true).then(async () => {
        if (disposed) return
        await withTxLock(async () => {
          if (disposed) return
          await refreshInternal({ broadcastOnly: true, useStatCache: true })
        })
        if ((prevAuto !== config.inboxAutoComplete || prevResolved !== config.resolvedFilePath) &&
          (panelActive() || config.inboxAutoComplete)) void runInboxSync(true)
      })
    }
  }
}
