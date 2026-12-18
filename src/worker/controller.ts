import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, extname } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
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
import type {
  LanguageMode,
  ListRelatedItemsInput,
  RelatedItemsResult,
  TodoItem,
  NotifyAgentInput,
  NotifyAgentResult,
  OpenChatInput,
  OpenChatResult,
  PluginConfig,
  ResolvedLocale,
  SaveSettingsInput,
  TodoBoard,
  TodoDeleteInput,
  TodoLoadInput,
  TodoMoveInput,
  TodoToggleInput,
  TodoUpsertInput
} from '../protocol'
import {
  buildBoardObject,
  capBoardDual,
  capBoardForIpc,
  observableFingerprint,
  POST_MAX_BYTES,
  RESPONSE_MAX_BYTES
} from './board'
import { canContinueItem } from '../protocol'
import { createBotService, extractDelegatedBotFromNote, findHomeBotChat, findMatchingBotChat, type BotChatSummary } from './bots'
import { createDispatchChatStore, isItemAnchor, uniqueAnchors } from './chats'
import { createDiskReader, hashText, resolveSymlinkTargetSync, writeAtomicSync, type DiskSnapshot } from './disk'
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
import { createStatusService } from './status'
import { createLedgerWatcher } from './watcher'

const DEFAULT_TODO_PATH = '~/orca/TODO.md'
const ALLOWED_OPEN_EXTS = new Set(['.md', '.markdown', '.txt'])

function clampPollSec(v: unknown): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : 5
  return Math.max(2, Math.min(120, n))
}

function normalizeLanguage(v: unknown): LanguageMode {
  return v === 'en' || v === 'zh-CN' || v === 'auto' ? v : 'auto'
}

export function createTodoController(orca: OrcaWorkerApi, runner: CliRunner = defaultCliRunner, options: { mcpPort?: number } = {}) {
  let config: PluginConfig = {
    todoFilePath: DEFAULT_TODO_PATH,
    resolvedFilePath: expandUserPath(DEFAULT_TODO_PATH),
    defaultBot: '',
    language: 'auto',
    agentAccess: 'read-write',
    notifyOnUrgent: true,
    pollIntervalSec: 5
  }

  const disk = createDiskReader()
  const pendingStore = createPendingStore(orca)
  const chatStore = createDispatchChatStore(orca)
  const botsService = createBotService(runner)
  const statusService = createStatusService(orca)
  // 并发防重锁：覆盖单条待办派发（含普通待办与带 ackChangeId）及批量同步（含自定义补充指令），杜绝双击/并发起双会话
  const inFlightDispatches = new Map<string, number>()

  let docStyle: DocStyle = 'en'
  let clientLocale: ResolvedLocale | undefined
  let cachedDocHash = ''
  let cachedDocPath = ''
  let cachedFileExists = false
  let cachedParsed: ParsedTodoDoc | null = null
  let lastBroadcastFp = ''
  const agentTools = createAgentTools(orca)
  let mcp: Awaited<ReturnType<typeof startMcpServer>> | undefined
  let mcpWarning: string | undefined
  let configWarning: string | undefined
  let snapshotVersion = 0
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
    const readOne = async (key: string): Promise<{ ok: boolean; value: unknown }> => {
      try {
        return { ok: true, value: await orca.settings.get(key) }
      } catch (e) {
        configWarning = `Settings read warning (${key}): ${e instanceof Error ? e.message : String(e)}`
        return { ok: false, value: undefined }
      }
    }

    const [fpRes, botRes, langRes, notifyRes, pollRes, accessRes] = await Promise.all([
      readOne('todoFilePath'),
      readOne('defaultBot'),
      readOne('language'),
      readOne('notifyOnUrgent'),
      readOne('pollIntervalSec'),
      readOne('agentAccess')
    ])

    if (fpRes.ok && botRes.ok && langRes.ok && notifyRes.ok && pollRes.ok && accessRes.ok) {
      configWarning = undefined
    }

    const todoFilePath = fpRes.ok
      ? typeof fpRes.value === 'string' && fpRes.value.trim()
        ? fpRes.value.trim()
        : DEFAULT_TODO_PATH
      : config.todoFilePath
    const nextResolved = expandUserPath(todoFilePath)

    if (nextResolved !== config.resolvedFilePath) {
      statusService.resetUrgentBaseline()
      disk.invalidate()
      cachedDocHash = ''
      cachedDocPath = ''
      cachedParsed = null
    }

    config = {
      todoFilePath,
      resolvedFilePath: nextResolved,
      defaultBot: botRes.ok ? (typeof botRes.value === 'string' ? botRes.value.trim() : '') : config.defaultBot,
      language: langRes.ok ? normalizeLanguage(langRes.value) : config.language,
      agentAccess: !accessRes.ok || !fpRes.ok ? 'off'
        : accessRes.value == null || accessRes.value === 'read-write' ? 'read-write'
        : accessRes.value === 'read' ? 'read' : 'off',
      notifyOnUrgent: notifyRes.ok ? notifyRes.value !== false : config.notifyOnUrgent,
      pollIntervalSec: pollRes.ok ? clampPollSec(pollRes.value) : config.pollIntervalSec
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

  async function publishBroadcastIfNeeded(fullBoard: TodoBoard, preCappedPost?: TodoBoard, forceBroadcast = false): Promise<void> {
    if (disposed) return
    await statusService.updateStatusBar(fullBoard, config, docStyle, clientLocale)
    const fp = observableFingerprint(fullBoard)
    if (forceBroadcast || fp !== lastBroadcastFp) {
      lastBroadcastFp = fp
      orca.panels.post('todos.changed', preCappedPost ?? capBoardForIpc(fullBoard, POST_MAX_BYTES))
    }
  }

  async function refreshInternal(options: {
    broadcast?: boolean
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
    const [pendingRes, legacyPending, bots, itemChats] = await Promise.all([
      pendingStore.read(ledgerPath, { useCache: usePendingCache }),
      pendingStore.readLegacy({ useCache: usePendingCache }),
      options.refreshBots ? botsService.discover(true) : Promise.resolve(botsService.getCached()),
      chatStore.getVisibleItemChats(ledgerPath, parsed.items, { useCache: usePendingCache })
    ])

    const currentUrgent = snap.error ? [] : parsed.items.filter((i) => i.section === 'urgent' && !i.checked)

    await statusService.handleUrgentNotifications(ledgerPath, currentUrgent, config, docStyle, {
      initBaseline: options.initUrgentBaseline,
      checkNewUrgent: options.checkNewUrgent,
      hasError: Boolean(snap.error),
      clientLocale
    })

    const nextVer = ++snapshotVersion
    const fullBoard = buildBoardObject(
      ledgerPath,
      snap,
      parsed,
      pendingRes.items,
      bots,
      botsService.resolveDefaultBot(config.defaultBot, bots),
      config,
      {
        snapshotVersion: nextVer,
        legacyPendingCount: legacyPending.length,
        ...itemChats,
        mcpWarning,
        configWarning,
        storageError: options.extraStorageError || (pendingRes.ok ? undefined : `Pending queue read failed: ${pendingRes.error}`)
      }
    )

    // 后台 watcher / poll 刷新无人消费 750 KiB 响应，直接跳过响应裁剪省去大量 CPU
    if (options.broadcastOnly) {
      await publishBroadcastIfNeeded(fullBoard, undefined, false)
      return { fullBoard, responseBoard: fullBoard }
    }

    if (options.broadcast) {
      const fp = observableFingerprint(fullBoard)
      if (fp !== lastBroadcastFp) {
        const { postBoard, responseBoard } = options.limit
          ? { postBoard: capBoardForIpc(fullBoard, POST_MAX_BYTES), responseBoard: capBoardForIpc(fullBoard, RESPONSE_MAX_BYTES, options.limit) }
          : capBoardDual(fullBoard)
        await publishBroadcastIfNeeded(fullBoard, postBoard, true)
        return { fullBoard, responseBoard }
      }
      await statusService.updateStatusBar(fullBoard, config, docStyle, clientLocale)
      return { fullBoard, responseBoard: capBoardForIpc(fullBoard, RESPONSE_MAX_BYTES, options.limit) }
    }

    await statusService.updateStatusBar(fullBoard, config, docStyle, clientLocale)
    return { fullBoard, responseBoard: capBoardForIpc(fullBoard, RESPONSE_MAX_BYTES, options.limit) }
  }

  // 面板和 MCP 共用一次序列化、逐项往返校验和原子写入，校验完成前不产生副作用。
  function commitLedger(snap: DiskSnapshot, parsed: ParsedTodoDoc, items: TodoItem[], targets: TodoItem[]) {
    const writeStyle: DocStyle = config.language === 'zh-CN' ? 'zh' : config.language === 'en' ? 'en' : parsed.style
    const { markdown: nextMd, emittedIds } = serializeTodoMarkdownDetailed(
      items, formatNowLocal(), writeStyle, snap.fileExists ? parsed : undefined
    )
    const reparsed = parseTodoMarkdown(nextMd, writeStyle)
    if (reparsed.hasUnclosedFence || reparsed.items.length !== items.length) {
      return { conflict: 'Aborted save: serialized Markdown round-trip item count mismatch (possible malformed fence/structure).' }
    }
    const saved = new Map<string, TodoItem>()
    for (const target of targets) {
      const round = reparsed.items[emittedIds.indexOf(target.id)]
      if (!round || round.title !== target.title || round.section !== target.section || round.checked !== target.checked ||
          round.note !== target.note || round.detail !== target.detail || round.source !== target.source ||
          round.timestamp !== target.timestamp || round.suggestedBot !== target.suggestedBot ||
          JSON.stringify(round.attachmentLinks ?? []) !== JSON.stringify(target.attachmentLinks ?? [])) {
        return { conflict: 'Aborted save: Markdown serialization could not round-trip the edited fields losslessly.' }
      }
      saved.set(target.id, round)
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

    return { saved, reparsed, nextSnap }
  }

  async function migrateChat(ledgerPath: string, oldId: string, item: TodoItem) {
    if (oldId === item.id) return
    await chatStore.migrateItemChats(ledgerPath, oldId, item.id, {
      title: item.title,
      primaryUrl: item.links.find((l) => isItemAnchor(l.url))?.url
    }).catch((e) => orca.log('Failed to migrate chat binding: ' + String(e)))
  }

  async function callAgentTool(name: string, args: unknown): Promise<ToolResult> {
    await ensureInitialized()
    return withTxLock(async () => {
      if (disposed) return { ok: false, code: 'ACCESS_DENIED' }
      let committed: { path: string; saved: Map<string, TodoItem> } | undefined
      try {
        const result = await agentTools(name, args, config.agentAccess, () => {
          if (disposed) throw new Error('Worker stopped')
          const snap = disk.readSync(config.resolvedFilePath, { useStatCache: false })
          if (snap.error) throw new Error(snap.error)
          const doc = parseCached(snap)
          return {
            ledgerId: hashText(snap.targetPath).slice(0, 16), doc,
            commit(items, targets) {
              const write = commitLedger(snap, doc, items, targets)
              if (write.saved) committed = { path: snap.targetPath, saved: write.saved }
              return write
            }
          }
        })
        if (committed) {
          if (name !== 'agent_todos_add') {
            for (const [id, item] of committed.saved) await migrateChat(committed.path, id, item)
          }
          await refreshInternal({ broadcastOnly: true, checkNewUrgent: true }).catch((e) => {
            orca.log('MCP refresh failed: ' + String(e))
            result.warning = 'Saved. Panel refresh failed.'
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
        const { responseBoard } = await refreshInternal({ broadcast: true })
        return { ...responseBoard, conflict: 'Active TODO file changed; refreshed latest ledger.' }
      }

      if (snap.error) {
        const { responseBoard } = await refreshInternal({ broadcast: true })
        return {
          ...responseBoard,
          error: snap.error,
          conflict: `Write blocked — cannot read TODO file: ${snap.error}`
        }
      }

      const parsed = parseCached(snap)
      if (snap.fileExists && parsed.hasUnclosedFence) {
        const { responseBoard } = await refreshInternal({ broadcast: true })
        return {
          ...responseBoard,
          conflict: 'Cannot safely write TODO file: an unclosed Markdown code fence (``` or ~~~) was detected. Please close it first.'
        }
      }

      const outcome = mutator(parsed, snap)
      if (outcome.error || outcome.conflict || !outcome.items) {
        const { responseBoard } = await refreshInternal({ broadcast: true })
        return {
          ...responseBoard,
          ...(outcome.error ? { error: outcome.error } : {}),
          ...(outcome.conflict ? { conflict: outcome.conflict } : {})
        }
      }

      const before = parsed.items.find((item) => item.id === outcome.trackInputId)
      const target = outcome.items.find((item) => item.id === outcome.trackInputId)
      const result = commitLedger(snap, parsed, outcome.items, target ? [target] : [])
      if (!result.saved) {
        const { responseBoard } = await refreshInternal({ broadcast: true, checkNewUrgent: true })
        return { ...responseBoard, conflict: result.conflict }
      }
      const { nextSnap, reparsed } = result
      const after = target && result.saved.get(target.id)
      const lastMutatedId = after?.id
      const lastMutatedRev = after?.rev
      if (after?.section === 'urgent' && !after.checked) statusService.recordSelfUrgent(ledgerPath, after.id)
      if (before && after) await migrateChat(ledgerPath, before.id, after)
      const changedFields = before && after
        ? (['title', 'source', 'detail', 'suggestedBot', 'note', 'timestamp', 'attachmentLinks'] as const)
            .filter((field) => JSON.stringify(before[field]) !== JSON.stringify(after[field]))
        : []
      const [pendingResult, legacyPending, itemChats] = await Promise.all([
        outcome.summary
          ? pendingStore.append(ledgerPath, outcome.summary, {
              itemId: after?.id ?? before?.id,
              previousItemId: before?.id,
              kind: !after ? 'delete' : !before ? 'add' : before.checked !== after.checked
                ? after.checked ? 'complete' : 'reopen'
                : before.section !== after.section ? 'move' : 'update',
              section: after?.section ?? before?.section,
              title: after?.title ?? before?.title,
              changedFields,
              notePreview: after && (changedFields.includes('note') || (!before && after.note))
                ? after.note.slice(0, 100) : undefined
            })
          : pendingStore.read(ledgerPath).then((r) => ({ items: r.items, addedId: undefined, storageError: r.ok ? undefined : r.error })),
        pendingStore.readLegacy({ useCache: true }),
        chatStore.getVisibleItemChats(ledgerPath, reparsed.items, { useCache: true })
      ])

      const bots = botsService.getCached()
      const nextVer = ++snapshotVersion
      const fullBoard = buildBoardObject(
        ledgerPath,
        nextSnap,
        reparsed,
        pendingResult.items,
        bots,
        botsService.resolveDefaultBot(config.defaultBot, bots),
        config,
        {
          snapshotVersion: nextVer,
          lastMutatedId,
          lastMutatedRev,
          lastMutatedChangeId: pendingResult.addedId,
          legacyPendingCount: legacyPending.length,
          ...itemChats,
          mcpWarning,
          configWarning,
          storageError: pendingResult.storageError
        }
      )

      // 单次扫描同时算出 200 KiB 广播包与 750 KiB 响应包
      const { postBoard, responseBoard } = capBoardDual(fullBoard)
      await publishBroadcastIfNeeded(fullBoard, postBoard, true)
      return responseBoard
    })
  }

  async function openPanel(): Promise<void> {
    const listRes = await runner(['plugin', 'list', '--json'], 8_000)
    if (!listRes.ok) {
      orca.log(`openPanel plugin list failed: ${listRes.stderr}`)
      return
    }
    try {
      const parsed = JSON.parse(listRes.stdout) as { result?: { plugins?: { pluginKey?: unknown }[] } }
      const key = parsed.result?.plugins
        ?.map((p) => p.pluginKey)
        .find((k): k is string => typeof k === 'string' && k.endsWith('.agent-todos'))
      if (key) {
        await runner(['plugin', 'open', key, '--panel', 'todos', '--json'], 8_000)
      }
    } catch (e) {
      orca.log(`openPanel parse error: ${String(e)}`)
    }
  }

  async function findOwningWorkspacePath(filePath: string): Promise<string | null> {
    const res = await runner(['worktree', 'ps', '--limit', '100', '--json'], 6_000)
    if (!res.ok) return null
    try {
      const parsed = JSON.parse(res.stdout) as {
        result?: { worktrees?: { path?: unknown }[]; workspaces?: { path?: unknown; folderPath?: unknown }[] }
      }
      const rawPaths: string[] = []
      for (const w of parsed.result?.worktrees ?? []) {
        if (typeof w?.path === 'string') rawPaths.push(w.path)
      }
      for (const w of parsed.result?.workspaces ?? []) {
        if (typeof w?.path === 'string') rawPaths.push(w.path)
        if (typeof w?.folderPath === 'string') rawPaths.push(w.folderPath)
      }
      const normFile = filePath.replace(/\\/g, '/')
      let best: string | null = null
      for (const p of rawPaths) {
        const normP = p.replace(/\\/g, '/').replace(/\/+$/, '')
        if (normFile === normP || normFile.startsWith(`${normP}/`)) {
          if (!best || normP.length > best.length) best = p
        }
      }
      return best
    } catch {
      return null
    }
  }

  async function openRawFile(): Promise<{ ok: boolean; error?: string }> {
    await ensureInitialized()
    const targetPath = await withTxLock(async () => {
      const fp = config.resolvedFilePath
      const sym = resolveSymlinkTargetSync(fp)
      if (!sym.ok) throw new Error(sym.error)
      const realFp = sym.targetPath
      const ext = extname(fp).toLowerCase()
      const realExt = extname(realFp).toLowerCase()
      if (!ALLOWED_OPEN_EXTS.has(ext) || !ALLOWED_OPEN_EXTS.has(realExt)) {
        throw new Error(`Refusing to open non-document file (${realExt || ext || 'no extension'}): ${realFp}`)
      }
      const dir = dirname(realFp)
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
      if (!existsSync(realFp)) {
        const style = styleFromLocale(getEffectiveLocale(config.language))
        const emptyMd = serializeTodoMarkdown([], formatNowLocal(), style)
        try {
          writeFileSync(realFp, emptyMd, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
          disk.invalidate()
          ledgerWatcher.ensureWatcher()
        } catch (e) {
          if ((e as NodeJS.ErrnoException)?.code !== 'EEXIST') throw e
        }
      }
      const st = statSync(realFp)
      if (!st.isFile()) throw new Error(`Target is not a regular file: ${realFp}`)
      return realFp
    }).catch((e) => ({ err: e instanceof Error ? e.message : String(e) }))

    if (typeof targetPath !== 'string') {
      return { ok: false, error: targetPath.err }
    }

    const wsRoot = await findOwningWorkspacePath(targetPath)
    if (wsRoot) {
      const res = await runner(['file', 'open', targetPath, '--worktree', `path:${wsRoot}`, '--focus', '--json'], 8_000)
      if (res.ok) return { ok: true }
    }

    let cur = dirname(targetPath)
    for (let depth = 0; depth < 3; depth++) {
      if (!cur || cur === dirname(cur)) break
      const res = await runner(['file', 'open', targetPath, '--worktree', `path:${cur}`, '--focus', '--json'], 6_000)
      if (res.ok) return { ok: true }
      cur = dirname(cur)
    }

    if (process.platform === 'darwin' || process.platform === 'linux') {
      const opener = process.platform === 'darwin' ? 'open' : 'xdg-open'
      return new Promise((resolveOpen) => {
        execFile(opener, [targetPath], { timeout: 6_000 }, (err) => {
          if (err) resolveOpen({ ok: false, error: err.message })
          else resolveOpen({ ok: true })
        })
      })
    }
    if (process.platform === 'win32') {
      return new Promise((resolveOpen) => {
        execFile('cmd.exe', ['/c', 'start', '', targetPath], { timeout: 6_000 }, (err) => {
          if (err) resolveOpen({ ok: false, error: err.message })
          else resolveOpen({ ok: true })
        })
      })
    }
    return { ok: false, error: 'Unsupported platform for opening file externally.' }
  }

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

  async function openChat(input: OpenChatInput): Promise<OpenChatResult> {
    await ensureInitialized()
    const bots = await botsService.discover(false)

    const prep = await withTxLock(async () => {
      const snap = disk.readSync(config.resolvedFilePath, { useStatCache: false })
      const ledgerPath = snap.targetPath
      const isZh = getEffectiveLocale(config.language, clientLocale ?? (docStyle === 'zh' ? 'zh-CN' : 'en')) === 'zh-CN'
      if (input.expectedFilePath && input.expectedFilePath !== ledgerPath) {
        const { responseBoard } = await refreshInternal({ broadcast: true })
        return {
          ok: false as const,
          message: isZh ? '台账路径已切换，面板已刷新，请重试。' : 'Active TODO file changed; board refreshed.',
          board: responseBoard
        }
      }
      if (snap.error) {
        return { ok: false as const, message: snap.error }
      }
      const parsed = parseCached(snap)
      const item = parsed.items.find((i) => i.id === input.itemId)
      if (!item) {
        const { responseBoard } = await refreshInternal({ broadcast: true })
        return {
          ok: false as const,
          message: isZh ? '该待办已被删除或更新，面板已刷新。' : 'This item was removed or updated; board refreshed.',
          board: responseBoard
        }
      }
      const unique = uniqueAnchors(parsed.items)
      const anchors = new Set(item.links.map((l) => l.url).filter((url) => unique.has(url)))
      const entries = input.chatId ? {} : await chatStore.getItemEntries(
        ledgerPath, item, unique, new Set(parsed.items.map((i) => i.id))
      )
      const bot = input.bot || Object.keys(entries).filter((name) => entries[name].chatId).sort((a, b) => entries[b].updatedAt - entries[a].updatedAt)[0]
      return { ok: true as const, isZh, item, anchors, bot, chatId: input.chatId || entries[bot]?.chatId }
    })

    if (!prep.ok) {
      return { ok: false, message: prep.message, ...(prep.board ? { board: prep.board } : {}) }
    }

    const { isZh, item, anchors, bot, chatId } = prep
    // 查看关联任务（含 Home）不能改变最后一次派发的绑定或时间。
    if (bot && chatId) {
      const opened = await botsService.openBotChat(bot, chatId)
      return {
        ok: opened.ok, bot, chatId,
        message: opened.ok
          ? isZh ? `已跳转到 ${bot} 对应对话` : `Opened ${bot} chat`
          : isZh ? `打开对话失败：${opened.error}` : `Failed to open chat: ${opened.error}`
      }
    }

    // 历史条目只按唯一来源链接查找独立会话。
    const rawCandidates = [
      input.bot?.trim() || '',
      extractDelegatedBotFromNote(item.note),
      item.suggestedBot.trim(),
      botsService.resolveDefaultBot(config.defaultBot, bots)
    ].filter(Boolean)
    const dedupCandidates = Array.from(new Set(rawCandidates))
    const candidates =
      bots.length > 0 ? dedupCandidates.filter((b) => bots.includes(b)) : dedupCandidates

    if (candidates.length === 0) {
      return {
        ok: false,
        message: isZh
          ? '未找到可用的本地 Bot，请先点「交给 Agent」发起对话。'
          : 'No local Orca bot found for this item. Use "Send to Agent" first.'
      }
    }

    const scanned: { bot: string; chats: BotChatSummary[] }[] = []
    for (const bot of candidates.slice(0, 2)) {
      const chats = await botsService.listBotChats(bot, true)
      if (!chats) continue
      scanned.push({ bot, chats })
      const matched = findMatchingBotChat(chats, anchors)
      if (matched) {
        const openRes = await botsService.openBotChat(bot, matched.id)
        if (!openRes.ok) {
          return {
            ok: false,
            bot,
            chatId: matched.id,
            message: isZh
              ? `打开 ${bot} 对话失败：${openRes.error || '未知错误'}`
              : `Failed to open ${bot} chat: ${openRes.error || 'unknown error'}`
          }
        }
        return {
          ok: true,
          bot,
          chatId: matched.id,
          message: isZh ? `已跳转到 ${bot} 对应对话` : `Opened ${bot} chat`
        }
      }
    }

    // 3. 兼容 v0.5.2 之前派发进主对话的历史「进行中」任务：回退打开首要目标 Bot 的 Home 对话
    for (const entry of scanned) {
      const homeChat = findHomeBotChat(entry.chats)
      if (!homeChat) continue
      const openRes = await botsService.openBotChat(entry.bot, homeChat.id)
      if (!openRes.ok) {
        return {
          ok: false,
          bot: entry.bot,
          chatId: homeChat.id,
          message: isZh
            ? `打开 ${entry.bot} 主对话失败：${openRes.error || '未知错误'}`
            : `Failed to open ${entry.bot} Home chat: ${openRes.error || 'unknown error'}`
        }
      }
      return {
        ok: true,
        bot: entry.bot,
        chatId: homeChat.id,
        isHome: true,
        message: isZh
          ? `未找到独立会话，已打开 ${entry.bot} 主对话`
          : `No dedicated chat found; opened ${entry.bot} Home chat`
      }
    }

    return {
      ok: false,
      bot: candidates[0],
      message: isZh
        ? `未找到 ${candidates[0]} 的关联对话，可先点「交给 Agent」发起新会话。`
        : `No linked chat found for ${candidates[0]}. Use "Send to Agent" to start one.`
    }
  }

  async function notifyAgent(input: NotifyAgentInput): Promise<NotifyAgentResult> {
    await ensureInitialized()

    // 在进入事务锁前完成异步 Bot 发现，避免阻塞后续读写或造成发现窗口期内的陈旧快照
    const bots = await botsService.discover(false)

    type NotifyPrep =
      | { ok: false; error: string }
      | ({
          ok: true
          dispatchKey: string
          ledgerPath: string
          targetBot: string
          subject: string
          body: string
          sentChangeIds: string[]
          chatArg: string
          isZh: boolean
        } & ({ kind: 'item'; item: TodoItem; items: TodoItem[] } | { kind: 'batch' }))

    const prep: NotifyPrep = await withTxLock(async (): Promise<NotifyPrep> => {
      const snap = disk.readSync(config.resolvedFilePath, { useStatCache: false })
      const ledgerPath = snap.targetPath
      const isZh = getEffectiveLocale(config.language, clientLocale ?? (docStyle === 'zh' ? 'zh-CN' : 'en')) === 'zh-CN'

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

        const dispatchKey = `item:${ledgerPath}::${item.id}::${targetBot}`
        if (inFlightDispatches.has(dispatchKey)) {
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

        if (input.chatMode === 'item' && (!Number.isSafeInteger(input.itemNumber) || !input.itemNumber || input.itemNumber < 1)) {
          return { ok: false, error: isZh ? '关联任务编号无效。' : 'Invalid related item number.' }
        }
        if (input.chatMode !== undefined && !['new', 'reuse', 'item'].includes(input.chatMode)) {
          return { ok: false, error: 'Invalid chat mode.' }
        }
        inFlightDispatches.set(dispatchKey, Date.now())
        if (ackIds.length > 0) pendingStore.markInFlight(ledgerPath, ackIds)
        const msg = botsService.buildItemMessage(item, ledgerPath, instruction, isZh, input.intent)
        return {
          ok: true,
          kind: 'item',
          dispatchKey,
          ledgerPath,
          targetBot,
          item,
          items: parsed.items,
          subject: msg.subject,
          body: msg.body,
          sentChangeIds: ackIds,
          chatArg: 'new',
          isZh
        }
      }

      const dispatchKey = `batch:${ledgerPath}::${targetBot}`
      if (inFlightDispatches.has(dispatchKey)) {
        return {
          ok: false,
          error: isZh
            ? `正在向 ${targetBot} 同步变更，请勿重复提交。`
            : `Already syncing edits to ${targetBot}.`
        }
      }

      const pendingRes = await pendingStore.read(ledgerPath)
      if (!pendingRes.ok) {
        return { ok: false, error: `Pending queue read failed: ${pendingRes.error}` }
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
      const savedSync = input.chatMode === 'new' ? '' : await chatStore.getBatchSyncChat(ledgerPath, targetBot).catch(() => null)
      if (savedSync === null) return { ok: false, error: isZh ? '读取同步会话失败。' : 'Cannot read the sync chat.' }
      if (input.chatMode === 'reuse' && savedSync && input.chatId && input.chatId !== savedSync) {
        return { ok: false, error: isZh ? '无法验证同步会话。' : 'Cannot verify the sync chat.' }
      }

      const sentChangeIds = eligible.map((c) => c.id)
      inFlightDispatches.set(dispatchKey, Date.now())
      if (sentChangeIds.length > 0) pendingStore.markInFlight(ledgerPath, sentChangeIds)
      const msg = botsService.buildBatchSyncMessage(eligible, ledgerPath, instruction, isZh, !!pendingRes.items[0]?.overflow)
      return {
        ok: true,
        kind: 'batch',
        dispatchKey,
        ledgerPath,
        targetBot,
        subject: msg.subject,
        body: msg.body,
        sentChangeIds,
        chatArg: savedSync || 'new',
        isZh
      }
    })

    if (!prep.ok) {
      const { responseBoard } = await withTxLock(() => refreshInternal({ broadcast: true }))
      return { ok: false, targetBot: input.targetBot || '', message: prep.error, board: responseBoard }
    }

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
        const { responseBoard } = await withTxLock(() => refreshInternal({ broadcast: true }))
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
          if (!items.some((i) => i.id === prep.item.id && i.rev === prep.item.rev) ||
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
            const latest = disk.readSync(ledgerPath, { useStatCache: false })
            const parsed = latest.error ? undefined : parseCached(latest)
            const items = parsed?.items ?? prep.items
            await chatStore.setItemChat(ledgerPath, prep.item, targetBot, resolvedChatId, {
              anchors: uniqueAnchors(items),
              intent: input.intent,
              itemNumber: input.chatMode === 'item' ? input.itemNumber : undefined,
              liveIds: new Set(items.map((i) => i.id)),
              deferPrune: input.boardTruncated || !parsed || parsed.hasUnclosedFence
            })
          } else {
            await chatStore.setBatchSyncChat(ledgerPath, targetBot, resolvedChatId, usedChatArg === 'new')
          }
        } catch {
          warning = true
        }
      }

      let updatedBoard: TodoBoard | undefined
      let finalMessage = isZh
        ? usedChatArg === 'new' ? `已新开会话发送给 ${targetBot}` : `已在原会话发送给 ${targetBot}`
        : `Sent to ${targetBot} (${usedChatArg === 'new' ? 'new' : 'existing'} chat)`

      if ((input.clearPendingChanges || input.ackChangeId) && prep.sentChangeIds.length > 0) {
        updatedBoard = await withTxLock(async () => {
          const ack = await pendingStore.ackSentIds(prep.ledgerPath, prep.sentChangeIds, prep.kind === 'batch')
          const { responseBoard } = await refreshInternal({ broadcast: true, extraStorageError: ack.storageError })
          return responseBoard
        })
      }

      // 发送已经成功，台账冲突与关联存储失败都不能触发重复派发。
      if (prep.kind === 'item' && input.moveToDoing && prep.item.section !== 'doing') {
        try {
          const movedBoard = await mutateTodoLedger(prep.ledgerPath, (doc) =>
            applyDispatchDoingMutation(doc, {
              id: prep.item.id,
              expectedRev: prep.item.rev
            })
          )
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
        updatedBoard = (await withTxLock(() => refreshInternal({ broadcast: true }))).responseBoard
      }

      return {
        ok: true,
        targetBot: prep.targetBot,
        ...(warning ? { warning: true } : {}),
        message: warning ? finalMessage + (isZh ? '，但本地关联保存失败，请勿重复发送' : ' — failed to save local link, do not resend') : finalMessage,
        ...(resolvedChatId ? { chatId: resolvedChatId } : {}),
        ...(updatedBoard ? { board: updatedBoard } : {})
      }
    } finally {
      inFlightDispatches.delete(prep.dispatchKey)
      if (prep.sentChangeIds.length > 0) {
        pendingStore.releaseInFlight(prep.ledgerPath, prep.sentChangeIds)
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
    const prevResolved = config.resolvedFilePath
    const prevPoll = config.pollIntervalSec
    const res = await withTxLock(async () => {
      if (input.todoFilePath !== undefined) {
        await orca.settings.set('todoFilePath', input.todoFilePath.trim() || DEFAULT_TODO_PATH)
      }
      if (input.defaultBot !== undefined) {
        await orca.settings.set('defaultBot', input.defaultBot.trim())
      }
      if (input.language !== undefined) {
        await orca.settings.set('language', normalizeLanguage(input.language))
      }
      if (input.agentAccess !== undefined) {
        await orca.settings.set('agentAccess', input.agentAccess)
      }
      if (input.notifyOnUrgent !== undefined) {
        await orca.settings.set('notifyOnUrgent', Boolean(input.notifyOnUrgent))
      }
      if (input.pollIntervalSec !== undefined) {
        await orca.settings.set('pollIntervalSec', clampPollSec(input.pollIntervalSec))
      }
      await loadSettingsPreserveOnFailure()
      if (!disposed && (config.resolvedFilePath !== prevResolved || config.pollIntervalSec !== prevPoll)) {
        ledgerWatcher.restart()
      }
      const { responseBoard } = await refreshInternal({
        broadcast: true,
        refreshBots: false,
        initUrgentBaseline: config.resolvedFilePath !== prevResolved
      })
      return responseBoard
    })
    // 后台刷新 Bot 列表（不阻塞设置保存响应）
    if (!disposed) {
      void botsService.discover(true).then(async () => {
        if (disposed) return
        await withTxLock(() => refreshInternal({ broadcastOnly: true, useStatCache: true }))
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
        broadcast: false,
        checkNewUrgent: false,
        refreshBots: false,
        useStatCache: !input?.force,
        limit: input?.limit
      })
    )
    return responseBoard
  }

  /** 供命令面板刷新命令使用：基于完整未裁剪台账统计准确未结数 */
  async function handleRefreshCommand(): Promise<string> {
    await ensureInitialized()
    await botsService.discover(true)
    const { fullBoard } = await withTxLock(() =>
      refreshInternal({ broadcast: true, checkNewUrgent: false, refreshBots: false, useStatCache: false })
    )
    const open = fullBoard.items.filter((i) => !i.checked).length
    return `Refreshed Agent Todos: ${open} open items`
  }

  async function handleClearPending(input?: {
    expectedFilePath?: string
    adoptLegacy?: boolean
    dismissLegacy?: boolean
  }): Promise<TodoBoard> {
    await ensureInitialized()
    return withTxLock(async () => {
      const snap = disk.readSync(config.resolvedFilePath, { useStatCache: false })
      const ledgerPath = snap.targetPath
      if (input?.expectedFilePath && input.expectedFilePath !== ledgerPath) {
        const { responseBoard } = await refreshInternal({ broadcast: true })
        return responseBoard
      }
      if (input?.dismissLegacy) {
        await pendingStore.dismissLegacy()
        const { responseBoard } = await refreshInternal({ broadcast: true })
        return responseBoard
      }
      if (input?.adoptLegacy) {
        const res = await pendingStore.adoptLegacy(ledgerPath)
        const { responseBoard } = await refreshInternal({ broadcast: true, extraStorageError: res.storageError })
        return responseBoard
      }
      const saved = await pendingStore.write(ledgerPath, [])
      const { responseBoard } = await refreshInternal({
        broadcast: true,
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
      if (options.mcpPort !== undefined) {
        try {
          mcp = await startMcpServer(options.mcpPort, callAgentTool)
        } catch (e) {
          mcpWarning = `Agent Todos MCP (127.0.0.1:${options.mcpPort}): ${e instanceof Error ? e.message : String(e)}`
          orca.log(mcpWarning)
        }
        if (disposed) {
          mcp?.close()
          return
        }
      }
      await refreshInternal({ broadcast: true, checkNewUrgent: false, refreshBots: false, initUrgentBaseline: true })
      if (disposed) return
      ledgerWatcher.restart()
    })
    void bgBots.then(async () => {
      if (disposed) return
      await withTxLock(async () => {
        if (disposed) return
        await refreshInternal({ broadcastOnly: true, useStatCache: true })
      })
    })
  }

  function stop(): void {
    disposed = true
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
    onSettingsChangedExternal: async () => {
      if (disposed) return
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
          broadcast: true,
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
      })
    }
  }
}
