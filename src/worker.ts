import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  watch,
  writeFileSync,
  type FSWatcher
} from 'node:fs'
import { basename, dirname, extname, join, resolve } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { getEffectiveLocale, getStrings } from './i18n'
import { defaultCliRunner, type CliRunner } from './orca-cli'
import {
  expandUserPath,
  formatNowLocal,
  formatShortTimestampLocal,
  parseTodoMarkdown,
  serializeTodoMarkdown,
  serializeTodoMarkdownDetailed,
  styleFromLocale,
  type DocStyle,
  type ParsedTodoDoc
} from './parser'
import type {
  LanguageMode,
  NotifyAgentInput,
  NotifyAgentResult,
  PendingChange,
  PluginConfig,
  SaveSettingsInput,
  TodoBoard,
  TodoDeleteInput,
  TodoItem,
  TodoLoadInput,
  TodoMoveInput,
  TodoSection,
  TodoToggleInput,
  TodoUpsertInput
} from './protocol'

const DEFAULT_TODO_PATH = '~/orca/TODO.md'
const STATUS_ITEM_ID = 'todos-badge'
const BOT_CACHE_MS = 60_000
const POST_MAX_BYTES = 200 * 1024 // 安全低于 Orca 256 KiB panels.post 上限
const RESPONSE_MAX_BYTES = 750 * 1024 // 安全低于 Orca 1 MiB request 响应上限
const ALLOWED_OPEN_EXTS = new Set(['.md', '.markdown', '.txt'])

let activeCleanup: (() => void) | null = null

function hashText(s: string): string {
  return createHash('sha1').update(s).digest('hex')
}

function clampPollSec(v: unknown): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : 5
  return Math.max(2, Math.min(120, n))
}

function normalizeLanguage(v: unknown): LanguageMode {
  return v === 'en' || v === 'zh-CN' || v === 'auto' ? v : 'auto'
}

function pendingStorageKey(resolvedPath: string): string {
  return `pending:${hashText(resolvedPath).slice(0, 16)}`
}

interface DiskSnapshot {
  fileExists: boolean
  raw: string
  docHash: string
  targetPath: string
  mode: number
  error?: string
}

/** 递归解析多级软链（含悬空链）到最终目标路径，检测循环并拒绝超深链接 */
function resolveSymlinkTargetSync(inputPath: string): { ok: true; targetPath: string } | { ok: false; error: string } {
  const MAX_HOPS = 40
  let cur = resolve(inputPath)
  const visited = new Set<string>([cur])

  for (let hop = 0; hop < MAX_HOPS; hop++) {
    let lst
    try {
      lst = lstatSync(cur)
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT') {
        // 目标尚不存在：规范化其已存在的父目录，保留最终缺失文件名
        const parent = dirname(cur)
        let canonParent = parent
        try {
          if (existsSync(parent)) canonParent = realpathSync(parent)
        } catch {
          // 保留原父目录
        }
        return { ok: true, targetPath: join(canonParent, basename(cur)) }
      }
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }

    if (!lst.isSymbolicLink()) {
      try {
        return { ok: true, targetPath: realpathSync(cur) }
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) }
      }
    }

    let rawTarget: string
    try {
      rawTarget = readlinkSync(cur)
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
    const next = resolve(dirname(cur), rawTarget)
    if (visited.has(next)) {
      return { ok: false, error: `Symlink cycle detected at: ${cur}` }
    }
    visited.add(next)
    cur = next
  }

  return { ok: false, error: `Symlink depth limit exceeded: ${inputPath}` }
}

function readDiskSync(resolvedPath: string): DiskSnapshot {
  const modeDefault = 0o600
  const sym = resolveSymlinkTargetSync(resolvedPath)
  if (!sym.ok) {
    return {
      fileExists: false,
      raw: '',
      docHash: '',
      targetPath: resolvedPath,
      mode: modeDefault,
      error: sym.error
    }
  }
  const targetPath = sym.targetPath
  try {
    const st = statSync(targetPath)
    if (!st.isFile()) {
      return {
        fileExists: false,
        raw: '',
        docHash: '',
        targetPath,
        mode: modeDefault,
        error: `Configured TODO path is not a regular file: ${targetPath}`
      }
    }
    const mode = (st.mode & 0o777) || modeDefault
    const raw = readFileSync(targetPath, 'utf8')
    return { fileExists: true, raw, docHash: hashText(raw), targetPath, mode }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') {
      return { fileExists: false, raw: '', docHash: hashText(''), targetPath, mode: modeDefault }
    }
    return {
      fileExists: false,
      raw: '',
      docHash: '',
      targetPath,
      mode: modeDefault,
      error: e instanceof Error ? e.message : String(e)
    }
  }
}

type WriteExpectation = { existed: false } | { existed: true; hash: string }

function writeAtomicSync(targetPath: string, content: string, mode: number, expect: WriteExpectation): void {
  const dir = dirname(targetPath)
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }

  // 首次创建采用内核排他 wx，若外部 Bot 并发建出文件则立即冲突拒绝，绝不覆盖
  if (!expect.existed) {
    try {
      writeFileSync(targetPath, content, { encoding: 'utf8', flag: 'wx', mode })
      try {
        chmodSync(targetPath, mode)
      } catch {
        // Windows 或受限文件系统允许忽略 chmod
      }
      return
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'EEXIST') {
        throw new Error('CONFLICT_EXTERNAL_WRITE')
      }
      throw e
    }
  }

  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode })
    try {
      chmodSync(tmpPath, mode)
    } catch {
      // Windows 或受限文件系统允许忽略 chmod
    }
    // 紧邻 rename 前二次校验目标文件仍存在且内容未被外部并发修改（外部删除亦报冲突而非复活）
    if (!existsSync(targetPath)) {
      throw new Error('CONFLICT_EXTERNAL_WRITE')
    }
    const latestHash = hashText(readFileSync(targetPath, 'utf8'))
    if (latestHash !== expect.hash) {
      throw new Error('CONFLICT_EXTERNAL_WRITE')
    }
    renameSync(tmpPath, targetPath)
  } catch (e) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath)
    } catch {
      // ignore cleanup error
    }
    throw e
  }
}

function capBoardForIpc(board: TodoBoard, maxBytes: number, requestedLimit?: number): TodoBoard {
  const items = requestedLimit && requestedLimit > 0 ? board.items.slice(0, requestedLimit) : board.items
  let candidate: TodoBoard = {
    ...board,
    items,
    totalItems: board.totalItems,
    truncated: items.length < board.totalItems
  }
  if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= maxBytes) {
    return candidate
  }
  // 二分裁剪条目数
  let lo = 0
  let hi = items.length
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    const probe: TodoBoard = { ...candidate, items: items.slice(0, mid), truncated: mid < board.totalItems }
    if (Buffer.byteLength(JSON.stringify(probe), 'utf8') <= maxBytes) lo = mid
    else hi = mid - 1
  }
  candidate = {
    ...candidate,
    items: items.slice(0, lo),
    truncated: lo < board.totalItems
  }
  if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= maxBytes) {
    return candidate
  }

  // 终检兜底：若非条目字段（如超长 updatedAt/pendingChanges/error）本身超限，对元数据做有界裁剪
  candidate = {
    ...candidate,
    updatedAt: candidate.updatedAt.slice(0, 128),
    pendingChanges: candidate.pendingChanges.slice(-10).map((c) => ({
      id: c.id.slice(0, 48),
      at: c.at.slice(0, 32),
      summary: c.summary.slice(0, 160)
    })),
    availableBots: candidate.availableBots.slice(0, 50).map((b) => b.slice(0, 64)),
    ...(candidate.error ? { error: candidate.error.slice(0, 512) } : {}),
    ...(candidate.storageError ? { storageError: candidate.storageError.slice(0, 512) } : {}),
    ...(candidate.conflict ? { conflict: candidate.conflict.slice(0, 512) } : {}),
    items: [],
    truncated: board.totalItems > 0
  }
  if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= maxBytes) {
    return candidate
  }

  // 极端兜底（确保任何情况下绝不超出宿主 IPC 上限）
  return {
    filePath: candidate.filePath.slice(0, 512),
    fileExists: candidate.fileExists,
    docHash: candidate.docHash.slice(0, 64),
    updatedAt: '',
    loadedAt: candidate.loadedAt,
    items: [],
    totalItems: board.totalItems,
    truncated: true,
    pendingChanges: [],
    availableBots: [],
    effectiveDefaultBot: candidate.effectiveDefaultBot.slice(0, 64),
    config: candidate.config,
    error: 'Board metadata exceeded IPC byte budget; open the Markdown file directly.'
  }
}

function isPendingChangeRecord(x: unknown): x is PendingChange {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return false
  const rec = x as Record<string, unknown>
  return typeof rec.id === 'string' && typeof rec.at === 'string' && typeof rec.summary === 'string'
}

export function createTodoController(orca: OrcaWorkerApi, runner: CliRunner = defaultCliRunner) {
  let config: PluginConfig = {
    todoFilePath: DEFAULT_TODO_PATH,
    resolvedFilePath: expandUserPath(DEFAULT_TODO_PATH),
    defaultBot: '',
    language: 'auto',
    notifyOnUrgent: true,
    pollIntervalSec: 5
  }

  let docStyle: DocStyle = 'en'
  let cachedDocHash = ''
  let cachedDocPath = ''
  let cachedFileExists = false
  let cachedParsed: ParsedTodoDoc | null = null
  let lastBroadcastFp = ''
  let seenUrgentIds: Set<string> | null = null
  let seenUrgentPath = ''
  let availableBots: string[] = []
  let botsFetchedAt = 0
  let watcher: FSWatcher | null = null
  let watcherDir = ''
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let configError: string | undefined

  // 全局串行事务队列（覆盖读/写/配置切换/pending 更新/openRawFile，杜绝跨台账与读写竞态）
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

  async function loadSettingsPreserveOnFailure(): Promise<void> {
    const readOne = async (key: string): Promise<{ ok: boolean; value: unknown }> => {
      try {
        return { ok: true, value: await orca.settings.get(key) }
      } catch (e) {
        configError = `Settings read error (${key}): ${e instanceof Error ? e.message : String(e)}`
        return { ok: false, value: undefined }
      }
    }

    const [fpRes, botRes, langRes, notifyRes, pollRes] = await Promise.all([
      readOne('todoFilePath'),
      readOne('defaultBot'),
      readOne('language'),
      readOne('notifyOnUrgent'),
      readOne('pollIntervalSec')
    ])

    if (fpRes.ok && botRes.ok && langRes.ok && notifyRes.ok && pollRes.ok) {
      configError = undefined
    }

    const todoFilePath = fpRes.ok
      ? typeof fpRes.value === 'string' && fpRes.value.trim()
        ? fpRes.value.trim()
        : DEFAULT_TODO_PATH
      : config.todoFilePath
    const nextResolved = expandUserPath(todoFilePath)

    if (nextResolved !== config.resolvedFilePath) {
      seenUrgentIds = null
      seenUrgentPath = ''
      cachedDocHash = ''
      cachedDocPath = ''
      cachedParsed = null
    }

    config = {
      todoFilePath,
      resolvedFilePath: nextResolved,
      defaultBot: botRes.ok ? (typeof botRes.value === 'string' ? botRes.value.trim() : '') : config.defaultBot,
      language: langRes.ok ? normalizeLanguage(langRes.value) : config.language,
      notifyOnUrgent: notifyRes.ok ? notifyRes.value !== false : config.notifyOnUrgent,
      pollIntervalSec: pollRes.ok ? clampPollSec(pollRes.value) : config.pollIntervalSec
    }
  }

  async function discoverBots(force = false): Promise<string[]> {
    if (!force && Date.now() - botsFetchedAt < BOT_CACHE_MS) {
      return availableBots
    }
    botsFetchedAt = Date.now()
    const res = await runner(['bot', 'list', '--json'], 6_000)
    if (!res.ok) return availableBots
    try {
      const parsed = JSON.parse(res.stdout) as {
        result?: { bots?: { name?: unknown; hostId?: unknown; server?: unknown; remote?: unknown }[] }
      }
      const names = (parsed.result?.bots ?? [])
        .filter((b) => {
          // 排除需要 --on 的远端配对服务器 Bot，只保留本机可直达 Bot
          if (b?.remote === true) return false
          if (typeof b?.server === 'string' && b.server && b.server !== 'local') return false
          if (typeof b?.hostId === 'string' && b.hostId && b.hostId !== 'local') return false
          return true
        })
        .map((b) => (typeof b?.name === 'string' ? b.name.trim() : ''))
        .filter(Boolean)
      availableBots = Array.from(new Set(names))
    } catch {
      // 忽略解析异常，保留缓存
    }
    return availableBots
  }

  function resolveDefaultBot(bots: string[]): string {
    if (config.defaultBot) return config.defaultBot
    if (bots.includes('secretary')) return 'secretary'
    return bots[0] ?? ''
  }

  async function readPendingChanges(resolvedPath: string): Promise<{ ok: boolean; items: PendingChange[]; error?: string }> {
    const key = pendingStorageKey(resolvedPath)
    try {
      const raw = await orca.storage.get(key)
      if (raw == null) return { ok: true, items: [] }
      if (!Array.isArray(raw)) return { ok: true, items: [] }
      return { ok: true, items: raw.filter(isPendingChangeRecord) }
    } catch (e) {
      return { ok: false, items: [], error: e instanceof Error ? e.message : String(e) }
    }
  }

  async function writePendingChanges(resolvedPath: string, changes: PendingChange[]): Promise<{ ok: boolean; error?: string }> {
    const key = pendingStorageKey(resolvedPath)
    try {
      const payload = changes.slice(-25).map((c) => ({ id: c.id, at: c.at, summary: c.summary }))
      await orca.storage.set(key, payload)
      return { ok: true }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  }

  async function appendPendingChange(resolvedPath: string, summary: string): Promise<{ items: PendingChange[]; storageError?: string }> {
    const prev = await readPendingChanges(resolvedPath)
    if (!prev.ok) {
      // 读取失败绝不用空数组覆盖已有存储
      return { items: [], storageError: `Pending queue read failed: ${prev.error}` }
    }
    const nextItem: PendingChange = {
      id: `chg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      at: formatShortTimestampLocal(),
      summary
    }
    const next = [...prev.items, nextItem].slice(-25)
    const saved = await writePendingChanges(resolvedPath, next)
    if (!saved.ok) {
      return { items: prev.items, storageError: `Pending queue write failed: ${saved.error}` }
    }
    return { items: next }
  }

  async function readLegacyPending(): Promise<{ at: string; summary: string }[]> {
    try {
      const raw = await orca.storage.get('pendingChanges')
      if (!Array.isArray(raw)) return []
      return raw
        .filter((x): x is { at: string; summary: string } => {
          if (!x || typeof x !== 'object' || Array.isArray(x)) return false
          const r = x as Record<string, unknown>
          return typeof r.at === 'string' && typeof r.summary === 'string'
        })
        .map((x) => ({ at: x.at, summary: x.summary }))
    } catch {
      return []
    }
  }

  async function clearLegacyPending(): Promise<void> {
    try {
      await orca.storage.set('pendingChanges', [])
    } catch {
      // ignore
    }
  }

  function parseCached(snap: DiskSnapshot): ParsedTodoDoc {
    const fallbackStyle = styleFromLocale(getEffectiveLocale(config.language))
    if (snap.error) {
      return parseTodoMarkdown('', fallbackStyle)
    }
    if (cachedParsed && cachedDocPath === snap.targetPath && cachedDocHash === snap.docHash && cachedFileExists === snap.fileExists) {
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

  function observableFingerprint(b: TodoBoard): string {
    return JSON.stringify([
      b.filePath,
      b.fileExists,
      b.docHash,
      b.pendingChanges,
      b.legacyPendingCount ?? 0,
      b.availableBots,
      b.effectiveDefaultBot,
      b.config,
      b.error ?? '',
      b.storageError ?? ''
    ])
  }

  async function updateStatusBar(current: TodoBoard): Promise<void> {
    const locale = getEffectiveLocale(config.language, docStyle === 'zh' ? 'zh-CN' : 'en')
    const t = getStrings(locale)
    const urgent = current.items.filter((i) => i.section === 'urgent' && !i.checked)
    const normal = current.items.filter((i) => i.section === 'todo' && !i.checked)

    let text = t.statusClear
    let tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' = 'success'
    let icon: 'bell' | 'flag' | 'check' | 'warning' = 'check'

    if (current.error) {
      text = locale === 'zh-CN' ? '待办 异常' : 'Todos Error'
      tone = 'warning'
      icon = 'warning'
    } else if (urgent.length > 0 && normal.length > 0) {
      text = t.statusUrgentAndTodo(urgent.length, normal.length)
      tone = 'danger'
      icon = 'bell'
    } else if (urgent.length > 0) {
      text = t.statusUrgentOnly(urgent.length)
      tone = 'danger'
      icon = 'bell'
    } else if (normal.length > 0) {
      text = t.statusTodoOnly(normal.length)
      tone = 'accent'
      icon = 'flag'
    }

    const tipLines =
      locale === 'zh-CN'
        ? [`工作待办：紧急 ${urgent.length} 条 · 待办 ${normal.length} 条`]
        : [`Agent Todos: ${urgent.length} urgent · ${normal.length} todo`]
    for (const item of urgent.slice(0, 3)) tipLines.push(`• [!] ${item.title}`)
    if (urgent.length === 0) {
      for (const item of normal.slice(0, 3)) tipLines.push(`• ${item.title}`)
    }
    tipLines.push(locale === 'zh-CN' ? '点击打开 Agent Todos 侧栏' : 'Click to open Agent Todos sidebar')

    await orca.host
      .call('statusBar.update', {
        id: STATUS_ITEM_ID,
        text,
        icon,
        tone,
        tooltip: tipLines.join('\n'),
        visible: true
      })
      .catch(() => undefined)
  }

  function buildBoardObject(
    ledgerPath: string,
    snap: DiskSnapshot,
    parsed: ParsedTodoDoc,
    pendingItems: PendingChange[],
    bots: string[],
    extra: {
      lastMutatedId?: string
      lastMutatedRev?: string
      legacyPendingCount?: number
      conflict?: string
      storageError?: string
    } = {}
  ): TodoBoard {
    const errMsg = snap.error || configError
    return {
      filePath: ledgerPath,
      fileExists: snap.fileExists,
      docHash: snap.docHash,
      updatedAt: parsed.updatedAt || formatNowLocal(),
      loadedAt: Date.now(),
      items: parsed.items,
      totalItems: parsed.items.length,
      truncated: false,
      pendingChanges: pendingItems,
      ...(extra.legacyPendingCount ? { legacyPendingCount: extra.legacyPendingCount } : {}),
      availableBots: bots,
      effectiveDefaultBot: resolveDefaultBot(bots),
      config: { ...config },
      ...(extra.lastMutatedId ? { lastMutatedId: extra.lastMutatedId } : {}),
      ...(extra.lastMutatedRev ? { lastMutatedRev: extra.lastMutatedRev } : {}),
      ...(extra.conflict ? { conflict: extra.conflict } : {}),
      ...(extra.storageError ? { storageError: extra.storageError } : {}),
      ...(errMsg ? { error: errMsg } : {})
    }
  }

  async function publishIfNeeded(fullBoard: TodoBoard, forceBroadcast = false): Promise<void> {
    await updateStatusBar(fullBoard)
    const fp = observableFingerprint(fullBoard)
    if (forceBroadcast || fp !== lastBroadcastFp) {
      lastBroadcastFp = fp
      orca.panels.post('todos.changed', capBoardForIpc(fullBoard, POST_MAX_BYTES))
    }
  }

  async function refreshInternal(options: {
    broadcast?: boolean
    checkNewUrgent?: boolean
    refreshBots?: boolean
    initUrgentBaseline?: boolean
    limit?: number
    extraStorageError?: string
  } = {}): Promise<TodoBoard> {
    const snap = readDiskSync(config.resolvedFilePath)
    // 以软链解析后的真实目标路径作为台账唯一身份，软链改指 Y 时立即隔离 X 的待同步队列
    const ledgerPath = snap.targetPath
    const [pendingRes, legacyPending, bots] = await Promise.all([
      readPendingChanges(ledgerPath),
      readLegacyPending(),
      discoverBots(Boolean(options.refreshBots))
    ])

    const parsed = parseCached(snap)
    const currentUrgent = snap.error ? [] : parsed.items.filter((i) => i.section === 'urgent' && !i.checked)

    if (options.initUrgentBaseline || seenUrgentIds === null || seenUrgentPath !== ledgerPath) {
      seenUrgentIds = new Set(currentUrgent.map((i) => i.id))
      seenUrgentPath = ledgerPath
    } else if (options.checkNewUrgent && !snap.error) {
      if (config.notifyOnUrgent) {
        const newlyAdded = currentUrgent.filter((i) => !seenUrgentIds!.has(i.id))
        const isZh = getEffectiveLocale(config.language, docStyle === 'zh' ? 'zh-CN' : 'en') === 'zh-CN'
        for (const item of newlyAdded.slice(0, 2)) {
          await orca.host
            .call('notifications.show', {
              title: isZh ? 'Agent Todos · 新增紧急待办' : 'Agent Todos · New Urgent Task',
              body: `${item.title}${item.source ? ` (${item.source})` : ''}`
            })
            .catch(() => undefined)
        }
      }
      // 仅在显式外部变更巡检时消费新增紧急项基线，普通 todos.load 不提前吞掉提醒
      for (const item of currentUrgent) seenUrgentIds.add(item.id)
    }

    const fullBoard = buildBoardObject(ledgerPath, snap, parsed, pendingRes.items, bots, {
      legacyPendingCount: legacyPending.length,
      storageError: options.extraStorageError || (pendingRes.ok ? undefined : `Pending queue read failed: ${pendingRes.error}`)
    })

    if (options.broadcast) {
      await publishIfNeeded(fullBoard, false)
    } else {
      await updateStatusBar(fullBoard)
    }
    return capBoardForIpc(fullBoard, RESPONSE_MAX_BYTES, options.limit)
  }

  function ensureWatcher(): void {
    const dir = dirname(config.resolvedFilePath)
    if (watcher && watcherDir === dir) return
    if (watcher) {
      try {
        watcher.close()
      } catch {
        // ignore
      }
      watcher = null
      watcherDir = ''
    }
    if (!existsSync(dir)) return
    try {
      watcher = watch(dir, (_eventType, filename) => {
        if (filename && !config.resolvedFilePath.endsWith(String(filename))) return
        if (debounceTimer) clearTimeout(debounceTimer)
        debounceTimer = setTimeout(() => {
          void withTxLock(() => refreshInternal({ broadcast: true, checkNewUrgent: true })).catch((e) => {
            orca.log(`watcher refresh error: ${String(e)}`)
          })
        }, 220)
      })
      watcher.on('error', () => {
        // 轮询兜底
      })
      watcherDir = dir
    } catch {
      // 轮询兜底
    }
  }

  function restartWatcherAndTimer(): void {
    if (watcher) {
      try {
        watcher.close()
      } catch {
        // ignore
      }
      watcher = null
      watcherDir = ''
    }
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    ensureWatcher()
    pollTimer = setInterval(() => {
      ensureWatcher()
      void withTxLock(() => refreshInternal({ broadcast: true, checkNewUrgent: true })).catch((e) => {
        orca.log(`poll refresh error: ${String(e)}`)
      })
    }, config.pollIntervalSec * 1_000)
  }

  /** 在单次串行事务内执行同步读盘 → 修改 → 原子写盘，杜绝外部覆写与跨台账串写 */
  function mutateTodoLedger(
    expectedFilePath: string | undefined,
    mutator: (doc: ParsedTodoDoc, snap: DiskSnapshot) => {
      items?: TodoItem[]
      summary?: string
      trackInputId?: string
      conflict?: string
    }
  ): Promise<TodoBoard> {
    return withTxLock(async () => {
      const snap = readDiskSync(config.resolvedFilePath)
      const ledgerPath = snap.targetPath

      if (expectedFilePath && expectedFilePath !== ledgerPath) {
        const fresh = await refreshInternal({ broadcast: true })
        return { ...fresh, conflict: 'Active TODO file changed; refreshed latest ledger.' }
      }

      if (snap.error) {
        // 读盘失败（如 EACCES/循环软链）绝对禁止写入，并显式返回失败避免前端误报成功丢草稿
        const fresh = await refreshInternal({ broadcast: true })
        return {
          ...fresh,
          error: snap.error,
          conflict: `Write blocked — cannot read TODO file: ${snap.error}`
        }
      }

      const parsed = parseCached(snap)
      if (snap.fileExists && parsed.hasUnclosedFence) {
        const fresh = await refreshInternal({ broadcast: true })
        return {
          ...fresh,
          conflict: 'Cannot safely write TODO file: an unclosed Markdown code fence (``` or ~~~) was detected. Please close it first.'
        }
      }

      const outcome = mutator(parsed, snap)
      if (outcome.conflict || !outcome.items) {
        const fresh = await refreshInternal({ broadcast: true })
        return { ...fresh, ...(outcome.conflict ? { conflict: outcome.conflict } : {}) }
      }

      const updatedAt = formatNowLocal()
      const writeStyle: DocStyle = config.language === 'zh-CN' ? 'zh' : config.language === 'en' ? 'en' : parsed.style
      const { markdown: nextMd, emittedIds } = serializeTodoMarkdownDetailed(
        outcome.items,
        updatedAt,
        writeStyle,
        snap.fileExists ? parsed : undefined
      )

      // 落盘前完整性验证：确保序列化结果可完整反解出所有预期条目
      const reparsed = parseTodoMarkdown(nextMd, writeStyle)
      if (reparsed.items.length !== outcome.items.length) {
        const fresh = await refreshInternal({ broadcast: true })
        return {
          ...fresh,
          conflict: 'Aborted save: serialized Markdown round-trip item count mismatch (possible malformed fence/structure).'
        }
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
          const fresh = await refreshInternal({ broadcast: true, checkNewUrgent: true })
          return { ...fresh, conflict: 'TODO file was created, modified, or removed externally while saving; refreshed latest content.' }
        }
        throw e
      }

      // 首次自动创建目录后立即挂上 fs.watch
      ensureWatcher()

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

      // 自身写入的紧急项纳入基线，避免对自己的操作弹桌面通知
      if (!seenUrgentIds || seenUrgentPath !== ledgerPath) {
        seenUrgentIds = new Set()
        seenUrgentPath = ledgerPath
      }
      for (const it of reparsed.items) {
        if (it.section === 'urgent' && !it.checked) seenUrgentIds.add(it.id)
      }

      // 独立于 IPC 裁剪列表，按精确输出序号返回本次变更条目的新 ID 与 rev
      let lastMutatedId: string | undefined
      let lastMutatedRev: string | undefined
      if (outcome.trackInputId) {
        const emittedPos = emittedIds.indexOf(outcome.trackInputId)
        if (emittedPos >= 0 && emittedPos < reparsed.items.length) {
          lastMutatedId = reparsed.items[emittedPos].id
          lastMutatedRev = reparsed.items[emittedPos].rev
        }
      }

      const [pendingResult, legacyPending, bots] = await Promise.all([
        outcome.summary
          ? appendPendingChange(ledgerPath, outcome.summary)
          : readPendingChanges(ledgerPath).then((r) => ({ items: r.items, storageError: r.ok ? undefined : r.error })),
        readLegacyPending(),
        discoverBots(false)
      ])

      const fullBoard = buildBoardObject(ledgerPath, nextSnap, reparsed, pendingResult.items, bots, {
        lastMutatedId,
        lastMutatedRev,
        legacyPendingCount: legacyPending.length,
        storageError: pendingResult.storageError
      })
      await publishIfNeeded(fullBoard, true)
      return capBoardForIpc(fullBoard, RESPONSE_MAX_BYTES)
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
      const parsed = JSON.parse(res.stdout) as { result?: { worktrees?: { path?: unknown }[]; workspaces?: { path?: unknown; folderPath?: unknown }[] } }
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
          // 排他创建（wx），绝不覆盖并发刚创建的文件，也绝不复活缓存旧条目
          writeFileSync(realFp, emptyMd, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
          ensureWatcher()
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

    // 1. 尝试动态匹配所属 Orca workspace，在 Orca 内原生打开
    const wsRoot = await findOwningWorkspacePath(targetPath)
    if (wsRoot) {
      const res = await runner(['file', 'open', targetPath, '--worktree', `path:${wsRoot}`, '--focus', '--json'], 8_000)
      if (res.ok) return { ok: true }
    }

    // 2. 沿父目录最多试 3 级 --worktree path:<dir>（覆盖 folder workspace）
    let cur = dirname(targetPath)
    for (let depth = 0; depth < 3; depth++) {
      if (!cur || cur === dirname(cur)) break
      const res = await runner(['file', 'open', targetPath, '--worktree', `path:${cur}`, '--focus', '--json'], 6_000)
      if (res.ok) return { ok: true }
      cur = dirname(cur)
    }

    // 3. 兜底用系统默认文本编辑器打开（已严格校验普通文件与 .md/.txt 后缀）
    if (process.platform === 'darwin' || process.platform === 'linux') {
      const opener = process.platform === 'darwin' ? 'open' : 'xdg-open'
      return new Promise((resolve) => {
        execFile(opener, [targetPath], { timeout: 6_000 }, (err) => {
          if (err) resolve({ ok: false, error: err.message })
          else resolve({ ok: true })
        })
      })
    }
    if (process.platform === 'win32') {
      return new Promise((resolve) => {
        execFile('cmd.exe', ['/c', 'start', '', targetPath], { timeout: 6_000 }, (err) => {
          if (err) resolve({ ok: false, error: err.message })
          else resolve({ ok: true })
        })
      })
    }
    return { ok: false, error: 'Unsupported platform for opening file externally.' }
  }

  async function notifyAgent(input: NotifyAgentInput): Promise<NotifyAgentResult> {
    await ensureInitialized()

    // 先完成可能耗时的异步 Bot 发现，再紧邻构造派发内容同步读盘与校验 rev（消除等待窗口内的陈旧读取）
    const bots = await discoverBots(false)

    type NotifyPrep =
      | { ok: false; error: string }
      | { ok: true; ledgerPath: string; targetBot: string; subject: string; body: string; sentChangeIds: string[]; isZh: boolean }

    const prep: NotifyPrep = await withTxLock(async (): Promise<NotifyPrep> => {
      const snap = readDiskSync(config.resolvedFilePath)
      const ledgerPath = snap.targetPath
      const isZh = getEffectiveLocale(config.language, docStyle === 'zh' ? 'zh-CN' : 'en') === 'zh-CN'

      if (input.expectedFilePath && input.expectedFilePath !== ledgerPath) {
        return {
          ok: false,
          error: isZh ? '台账路径已切换，面板已刷新，请确认后再发送。' : 'Active TODO file changed; please refresh and retry.'
        }
      }

      if (snap.error) {
        return { ok: false, error: snap.error }
      }
      const parsed = parseCached(snap)
      const targetBot = (input.targetBot || resolveDefaultBot(bots)).trim()
      if (!targetBot) {
        return { ok: false, error: isZh ? '未配置或未发现可用的目标 Bot。' : 'No available target Orca bot found.' }
      }
      if (/[\r\n\0]/.test(targetBot)) {
        return { ok: false, error: 'Invalid target bot name.' }
      }

      const instruction = (input.instruction || '').trim()
      let subject = isZh ? '工作待办变更同步' : 'Todo Board Update Sync'
      const bodyLines: string[] = []
      let sentChangeIds: string[] = []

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
        subject = isZh ? `待办跟进：${item.title.slice(0, 40)}` : `Todo follow-up: ${item.title.slice(0, 40)}`
        if (isZh) {
          bodyLines.push('老板在 Orca「Agent Todos」面板中对你发起了待办处理指令：', '')
          bodyLines.push(`- **待办标题**：${item.title}`)
          bodyLines.push(`- **当前分区**：${item.section === 'urgent' ? '🔴 紧急' : item.section === 'done' ? '🟢 已结项' : '🟡 待办'}`)
          if (item.timestamp) bodyLines.push(`- **时间**：${item.timestamp}`)
          if (item.source) bodyLines.push(`- **来源**：${item.source}`)
          if (item.detail) bodyLines.push(`- **详情**：${item.detail}`)
          if (item.suggestedBot) bodyLines.push(`- **建议负责 Bot**：${item.suggestedBot}`)
          if (item.note) bodyLines.push(`- **老板备注**：${item.note}`)
          if (item.links.length > 0) bodyLines.push(`- **原链接**：${item.links.map((l) => `[${l.label}](${l.url})`).join(' · ')}`)
          bodyLines.push('', `**老板指令**：${instruction || '请帮我核查这条待办的最新进展并给出下一步建议。'}`)
          bodyLines.push('', `（台账源文件：\`${ledgerPath}\`，如有状态更新请同步回写。）`)
        } else {
          bodyLines.push('Your owner sent a task instruction from the Orca Agent Todos panel:', '')
          bodyLines.push(`- **Title**: ${item.title}`)
          bodyLines.push(`- **Section**: ${item.section}`)
          if (item.timestamp) bodyLines.push(`- **Time**: ${item.timestamp}`)
          if (item.source) bodyLines.push(`- **Source**: ${item.source}`)
          if (item.detail) bodyLines.push(`- **Detail**: ${item.detail}`)
          if (item.suggestedBot) bodyLines.push(`- **Suggested Bot**: ${item.suggestedBot}`)
          if (item.note) bodyLines.push(`- **Owner Note**: ${item.note}`)
          if (item.links.length > 0) bodyLines.push(`- **Links**: ${item.links.map((l) => `[${l.label}](${l.url})`).join(' · ')}`)
          bodyLines.push('', `**Instruction**: ${instruction || 'Please check the latest status of this task and suggest next steps.'}`)
          bodyLines.push('', `(Shared TODO file: \`${ledgerPath}\`. Keep it updated if status changes.)`)
        }
      } else {
        const pendingRes = await readPendingChanges(ledgerPath)
        if (!pendingRes.ok) {
          return { ok: false, error: `Pending queue read failed: ${pendingRes.error}` }
        }
        if (pendingRes.items.length === 0 && !instruction) {
          return {
            ok: false,
            error: isZh ? '当前没有待同步的本地编辑记录。' : 'No pending local edits to sync.'
          }
        }
        sentChangeIds = pendingRes.items.map((c) => c.id)
        subject = isZh ? `TODO.md 变更同步（${pendingRes.items.length} 项）` : `TODO.md sync (${pendingRes.items.length} edits)`
        if (isZh) {
          bodyLines.push(`老板刚刚在 Orca「Agent Todos」面板中更新了 \`${ledgerPath}\`，请立即感知最新状态：`, '')
          if (pendingRes.items.length > 0) {
            bodyLines.push('**面板变更记录**：')
            for (const c of pendingRes.items) bodyLines.push(`- \`${c.at}\` ${c.summary}`)
            bodyLines.push('')
          }
          if (instruction) bodyLines.push(`**补充说明**：${instruction}`, '')
          bodyLines.push(`请读取最新 \`${ledgerPath}\`，尊重老板的勾选、优先级调整与备注，在后续巡视中按新状态跟进。`)
        } else {
          bodyLines.push(`Your owner updated \`${ledgerPath}\` from the Agent Todos panel:`, '')
          if (pendingRes.items.length > 0) {
            bodyLines.push('**Recent edits**:')
            for (const c of pendingRes.items) bodyLines.push(`- \`${c.at}\` ${c.summary}`)
            bodyLines.push('')
          }
          if (instruction) bodyLines.push(`**Note**: ${instruction}`, '')
          bodyLines.push(`Please read \`${ledgerPath}\` and respect the updated checkboxes, priorities, and owner notes.`)
        }
      }

      return { ok: true, ledgerPath, targetBot, subject, body: bodyLines.join('\n'), sentChangeIds, isZh }
    })

    if (!prep.ok) {
      const fresh = await withTxLock(() => refreshInternal({ broadcast: true }))
      return { ok: false, targetBot: input.targetBot || '', message: prep.error, board: fresh }
    }

    const res = await runner(
      [
        'orchestration',
        'send',
        '--to',
        `bot:${prep.targetBot}`,
        '--type',
        'handoff',
        '--from',
        'plugin:agent-todos',
        '--subject',
        prep.subject,
        '--body',
        prep.body,
        '--json'
      ],
      18_000
    )

    if (!res.ok) {
      const errDetail = (res.stderr || res.stdout || 'send failed').trim().slice(0, 220)
      return {
        ok: false,
        targetBot: prep.targetBot,
        message: prep.isZh ? `发送给 ${prep.targetBot} 失败：${errDetail}` : `Failed to notify ${prep.targetBot}: ${errDetail}`
      }
    }

    let updatedBoard: TodoBoard | undefined
    if (input.clearPendingChanges && prep.sentChangeIds.length > 0) {
      updatedBoard = await withTxLock(async () => {
        const sentSet = new Set(prep.sentChangeIds)
        const latestPending = await readPendingChanges(prep.ledgerPath)
        let extraStorageError: string | undefined
        if (!latestPending.ok) {
          extraStorageError = `Pending queue read failed after notify: ${latestPending.error}`
        } else {
          // 仅移除本次实际发送的那批 ID，绝不误删发送期间新产生的编辑
          const remaining = latestPending.items.filter((c) => !sentSet.has(c.id))
          const saved = await writePendingChanges(prep.ledgerPath, remaining)
          if (!saved.ok) {
            extraStorageError = `Pending queue clear failed after notify: ${saved.error}`
          }
        }
        return refreshInternal({ broadcast: true, extraStorageError })
      })
    }

    return {
      ok: true,
      targetBot: prep.targetBot,
      message: prep.isZh ? `已发送给 ${prep.targetBot}` : `Sent to ${prep.targetBot}`,
      ...(updatedBoard ? { board: updatedBoard } : {})
    }
  }

  async function handleToggle(input: TodoToggleInput): Promise<TodoBoard> {
    await ensureInitialized()
    return mutateTodoLedger(input.expectedFilePath, (doc) => {
      const existing = doc.items.find((i) => i.id === input.id)
      if (!existing) return { conflict: 'Todo item no longer exists; refreshed board.' }
      if (input.expectedRev && existing.rev !== input.expectedRev) {
        return { conflict: 'Todo item was modified externally; board refreshed.' }
      }
      const checked = input.checked !== undefined ? input.checked : !existing.checked
      // 撤销完成时支持恢复原分区（如 urgent -> done -> Undo -> urgent）
      const section: TodoSection = checked
        ? 'done'
        : input.restoreSection && input.restoreSection !== 'done'
          ? input.restoreSection
          : existing.section === 'done'
            ? 'todo'
            : existing.section
      const summary = checked ? `✓ ${existing.title}` : `↺ ${existing.title}`
      const next = doc.items.map((item) => (item.id === input.id ? { ...item, checked, section } : item))
      return { items: next, summary, trackInputId: input.id }
    })
  }

  async function handleMove(input: TodoMoveInput): Promise<TodoBoard> {
    await ensureInitialized()
    return mutateTodoLedger(input.expectedFilePath, (doc) => {
      const existing = doc.items.find((i) => i.id === input.id)
      if (!existing) return { conflict: 'Todo item no longer exists; refreshed board.' }
      if (input.expectedRev && existing.rev !== input.expectedRev) {
        return { conflict: 'Todo item was modified externally; board refreshed.' }
      }
      const badge: Record<TodoSection, string> = { urgent: '🔴', todo: '🟡', done: '🟢' }
      const summary = `${badge[input.section]} ${existing.title}`
      const next = doc.items.map((item) =>
        item.id === input.id ? { ...item, section: input.section, checked: input.section === 'done' } : item
      )
      return { items: next, summary, trackInputId: input.id }
    })
  }

  async function handleUpsert(input: TodoUpsertInput): Promise<TodoBoard> {
    await ensureInitialized()
    return mutateTodoLedger(input.expectedFilePath, (doc) => {
      const title = (input.title || '').replace(/\r\n?/g, '\n').replace(/\n+/g, ' ').trim()
      if (!title) return {}

      const section: TodoSection = input.section === 'urgent' || input.section === 'done' ? input.section : 'todo'
      const checked = section === 'done'
      const suggestedBot = (input.suggestedBot || '').replace(/[\r\n`]/g, '').trim()
      const links = (input.links ?? []).filter((l) => l && typeof l.url === 'string' && /^https?:\/\//i.test(l.url.trim()))

      if (input.id) {
        const existing = doc.items.find((i) => i.id === input.id)
        if (!existing) {
          // 绝不将失效的编辑降级为新建复活已删除任务
          return { conflict: 'This item was removed or changed externally while you were editing; board refreshed.' }
        }
        if (input.expectedRev && existing.rev !== input.expectedRev) {
          return { conflict: 'This item was updated externally while you were editing; board refreshed.' }
        }

        const next = doc.items.map((item) => {
          if (item.id !== input.id) return item
          return {
            ...item,
            section,
            checked,
            timestamp: input.timestamp !== undefined ? input.timestamp.trim() : item.timestamp,
            title,
            source: input.source !== undefined ? input.source.trim() : item.source,
            detail: input.detail !== undefined ? input.detail.trim() : item.detail,
            suggestedBot,
            links,
            note: input.note !== undefined ? input.note.trim() : item.note
          }
        })
        const noteSuffix = input.note?.trim() ? ` [note: ${input.note.trim().slice(0, 28)}]` : ''
        return { items: next, summary: `✎ ${title}${noteSuffix}`, trackInputId: input.id }
      }

      const newItem: TodoItem = {
        id: `td_new_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        rev: '',
        section,
        checked,
        timestamp: (input.timestamp || formatShortTimestampLocal()).trim(),
        title,
        source: (input.source || '').trim(),
        detail: (input.detail || '').trim(),
        suggestedBot,
        links,
        note: (input.note || '').trim()
      }
      const next = [newItem, ...doc.items]
      return { items: next, summary: `+ ${title}`, trackInputId: newItem.id }
    })
  }

  async function handleDelete(input: TodoDeleteInput): Promise<TodoBoard> {
    await ensureInitialized()
    return mutateTodoLedger(input.expectedFilePath, (doc) => {
      const target = doc.items.find((i) => i.id === input.id)
      if (!target) return { conflict: 'Todo item already removed; board refreshed.' }
      if (input.expectedRev && target.rev !== input.expectedRev) {
        return { conflict: 'Todo item was modified externally; please review before deleting.' }
      }
      const next = doc.items.filter((i) => i.id !== input.id)
      return { items: next, summary: `✕ ${target.title}` }
    })
  }

  async function handleSaveSettings(input: SaveSettingsInput): Promise<TodoBoard> {
    await ensureInitialized()
    return withTxLock(async () => {
      if (input.todoFilePath !== undefined) {
        await orca.settings.set('todoFilePath', input.todoFilePath.trim() || DEFAULT_TODO_PATH)
      }
      if (input.defaultBot !== undefined) {
        await orca.settings.set('defaultBot', input.defaultBot.trim())
      }
      if (input.language !== undefined) {
        await orca.settings.set('language', normalizeLanguage(input.language))
      }
      if (input.notifyOnUrgent !== undefined) {
        await orca.settings.set('notifyOnUrgent', Boolean(input.notifyOnUrgent))
      }
      if (input.pollIntervalSec !== undefined) {
        await orca.settings.set('pollIntervalSec', clampPollSec(input.pollIntervalSec))
      }
      await loadSettingsPreserveOnFailure()
      restartWatcherAndTimer()
      return refreshInternal({ broadcast: true, refreshBots: true, initUrgentBaseline: true })
    })
  }

  async function handleLoad(input?: TodoLoadInput): Promise<TodoBoard> {
    await ensureInitialized()
    return withTxLock(() =>
      refreshInternal({
        broadcast: false,
        checkNewUrgent: false,
        refreshBots: Boolean(input?.force),
        limit: input?.limit
      })
    )
  }

  async function handleClearPending(input?: {
    expectedFilePath?: string
    adoptLegacy?: boolean
    dismissLegacy?: boolean
  }): Promise<TodoBoard> {
    await ensureInitialized()
    return withTxLock(async () => {
      const snap = readDiskSync(config.resolvedFilePath)
      const ledgerPath = snap.targetPath
      if (input?.expectedFilePath && input.expectedFilePath !== ledgerPath) {
        return refreshInternal({ broadcast: true })
      }
      if (input?.dismissLegacy) {
        await clearLegacyPending()
        return refreshInternal({ broadcast: true })
      }
      if (input?.adoptLegacy) {
        const legacy = await readLegacyPending()
        let extraStorageError: string | undefined
        if (legacy.length > 0) {
          const cur = await readPendingChanges(ledgerPath)
          if (!cur.ok) {
            extraStorageError = `Pending queue read failed: ${cur.error}`
          } else {
            const migrated: PendingChange[] = legacy.map((l, idx) => ({
              id: `leg_${Date.now()}_${idx}`,
              at: l.at,
              summary: l.summary
            }))
            const saved = await writePendingChanges(ledgerPath, [...migrated, ...cur.items])
            if (saved.ok) await clearLegacyPending()
            else extraStorageError = `Pending queue migrate failed: ${saved.error}`
          }
        }
        return refreshInternal({ broadcast: true, extraStorageError })
      }
      const saved = await writePendingChanges(ledgerPath, [])
      return refreshInternal({
        broadcast: true,
        extraStorageError: saved.ok ? undefined : `Pending queue clear failed: ${saved.error}`
      })
    })
  }

  async function start(): Promise<void> {
    await withTxLock(async () => {
      await loadSettingsPreserveOnFailure()
      await refreshInternal({ broadcast: true, checkNewUrgent: false, refreshBots: true, initUrgentBaseline: true })
      restartWatcherAndTimer()
    })
  }

  function stop(): void {
    if (pollTimer) clearInterval(pollTimer)
    if (debounceTimer) clearTimeout(debounceTimer)
    pollTimer = null
    debounceTimer = null
    if (watcher) {
      try {
        watcher.close()
      } catch {
        // ignore
      }
      watcher = null
      watcherDir = ''
    }
  }

  return {
    start: ensureInitialized,
    stop,
    loadSettings: loadSettingsPreserveOnFailure,
    restartWatcherAndTimer,
    handleLoad,
    handleToggle,
    handleMove,
    handleUpsert,
    handleDelete,
    handleSaveSettings,
    handleClearPending,
    openPanel,
    openRawFile,
    notifyAgent,
    onSettingsChangedExternal: () =>
      withTxLock(async () => {
        await loadSettingsPreserveOnFailure()
        restartWatcherAndTimer()
        await refreshInternal({ broadcast: true, refreshBots: true, initUrgentBaseline: true })
      })
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  const ctrl = createTodoController(orca)

  orca.commands.register('agent-todos.open', () => ctrl.openPanel())
  orca.commands.register('agent-todos.refresh', async () => {
    const b = await ctrl.handleLoad({ force: true })
    const open = b.items.filter((i) => !i.checked).length
    return `Refreshed Agent Todos: ${open} open items`
  })

  orca.panels.handle('todos.load', async (input) => ctrl.handleLoad(input))
  orca.panels.handle('todos.toggle', async (input) => ctrl.handleToggle(input))
  orca.panels.handle('todos.move', async (input) => ctrl.handleMove(input))
  orca.panels.handle('todos.upsert', async (input) => ctrl.handleUpsert(input))
  orca.panels.handle('todos.delete', async (input) => ctrl.handleDelete(input))
  orca.panels.handle('todos.openFile', async () => ctrl.openRawFile())
  orca.panels.handle('todos.notifyAgent', async (input) => ctrl.notifyAgent(input))
  orca.panels.handle('todos.clearPending', async (input) => ctrl.handleClearPending(input))
  orca.panels.handle('todos.saveSettings', async (input) => ctrl.handleSaveSettings(input))

  orca.settings.onDidChange(() => {
    void ctrl.onSettingsChangedExternal().catch((e) => {
      orca.log(`settings reload error: ${String(e)}`)
    })
  })

  void ctrl.start().catch((e) => {
    orca.log(`startup error: ${String(e)}`)
  })
  activeCleanup = () => ctrl.stop()
}

export function deactivate(): void {
  activeCleanup?.()
  activeCleanup = null
}
