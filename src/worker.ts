import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, watch, writeFileSync, type FSWatcher } from 'node:fs'
import { dirname } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { getEffectiveLocale, getStrings } from './i18n'
import { defaultCliRunner, type CliRunner } from './orca-cli'
import {
  expandUserPath,
  formatNowLocal,
  formatShortTimestampLocal,
  parseTodoMarkdown,
  serializeTodoMarkdown,
  styleFromLocale,
  type DocStyle
} from './parser'
import type {
  LanguageMode,
  NotifyAgentInput,
  NotifyAgentResult,
  PendingChange,
  PluginConfig,
  SaveSettingsInput,
  TodoBoard,
  TodoItem,
  TodoSection,
  TodoUpsertInput
} from './protocol'

const DEFAULT_TODO_PATH = '~/orca/TODO.md'
const PENDING_CHANGES_KEY = 'pendingChanges'
const STATUS_ITEM_ID = 'todos-badge'
const BOT_CACHE_MS = 60_000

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
  let lastDiskHash = ''
  let lastSelfWriteHash = ''
  let seenUrgentIds: Set<string> | null = null
  let board: TodoBoard | null = null
  let availableBots: string[] = []
  let botsFetchedAt = 0
  let watcher: FSWatcher | null = null
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let debounceTimer: ReturnType<typeof setTimeout> | null = null

  // 串行写队列，防止高并发快速勾选/编辑写盘竞态
  let writeChain: Promise<unknown> = Promise.resolve()

  function withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = writeChain.then(fn, fn)
    writeChain = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  async function loadSettings(): Promise<void> {
    const [fpRaw, botRaw, langRaw, notifyRaw, pollRaw] = await Promise.all([
      orca.settings.get('todoFilePath').catch(() => undefined),
      orca.settings.get('defaultBot').catch(() => undefined),
      orca.settings.get('language').catch(() => undefined),
      orca.settings.get('notifyOnUrgent').catch(() => undefined),
      orca.settings.get('pollIntervalSec').catch(() => undefined)
    ])

    const todoFilePath = typeof fpRaw === 'string' && fpRaw.trim() ? fpRaw.trim() : DEFAULT_TODO_PATH
    config = {
      todoFilePath,
      resolvedFilePath: expandUserPath(todoFilePath),
      defaultBot: typeof botRaw === 'string' ? botRaw.trim() : '',
      language: normalizeLanguage(langRaw),
      notifyOnUrgent: notifyRaw !== false,
      pollIntervalSec: clampPollSec(pollRaw)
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
      const parsed = JSON.parse(res.stdout) as { result?: { bots?: { name?: unknown }[] } }
      const names = (parsed.result?.bots ?? [])
        .map((b) => (typeof b?.name === 'string' ? b.name.trim() : ''))
        .filter(Boolean)
      availableBots = Array.from(new Set(names))
    } catch {
      // 忽略解析异常，保留缓存列表
    }
    return availableBots
  }

  function resolveDefaultBot(bots: string[]): string {
    if (config.defaultBot) return config.defaultBot
    if (bots.includes('secretary')) return 'secretary'
    return bots[0] ?? 'secretary'
  }

  async function getPendingChanges(): Promise<PendingChange[]> {
    const raw = await orca.storage.get(PENDING_CHANGES_KEY).catch(() => null)
    if (!Array.isArray(raw)) return []
    return raw.filter(
      (x): x is PendingChange =>
        Boolean(x && typeof x === 'object' && typeof (x as PendingChange).at === 'string' && typeof (x as PendingChange).summary === 'string')
    )
  }

  async function savePendingChanges(changes: PendingChange[]): Promise<void> {
    await orca.storage.set(PENDING_CHANGES_KEY, changes.slice(-25)).catch(() => undefined)
  }

  async function appendPendingChange(summary: string): Promise<PendingChange[]> {
    const prev = await getPendingChanges()
    const next = [...prev, { at: formatShortTimestampLocal(), summary }].slice(-25)
    await savePendingChanges(next)
    return next
  }

  async function updateStatusBar(current: TodoBoard): Promise<void> {
    const locale = getEffectiveLocale(config.language, docStyle === 'zh' ? 'zh-CN' : 'en')
    const t = getStrings(locale)
    const urgent = current.items.filter((i) => i.section === 'urgent' && !i.checked)
    const normal = current.items.filter((i) => i.section === 'todo' && !i.checked)

    let text = t.statusClear
    let tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' = 'success'
    let icon: 'bell' | 'flag' | 'check' = 'check'

    if (urgent.length > 0 && normal.length > 0) {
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
    for (const item of urgent.slice(0, 3)) {
      tipLines.push(`• [!] ${item.title}`)
    }
    if (urgent.length === 0) {
      for (const item of normal.slice(0, 3)) {
        tipLines.push(`• ${item.title}`)
      }
    }
    tipLines.push(locale === 'zh-CN' ? '点击打开工作待办侧栏' : 'Click to open Agent Todos sidebar')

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

  async function readFromDisk(options: { broadcast?: boolean; checkNewUrgent?: boolean; refreshBots?: boolean } = {}): Promise<TodoBoard> {
    const [pendingChanges, bots] = await Promise.all([
      getPendingChanges(),
      discoverBots(Boolean(options.refreshBots))
    ])

    const fp = config.resolvedFilePath
    const fileExists = existsSync(fp)
    const fallbackStyle = styleFromLocale(getEffectiveLocale(config.language))
    let md = ''
    let readErr: string | undefined

    try {
      if (fileExists) {
        md = readFileSync(fp, 'utf8')
      } else {
        md = serializeTodoMarkdown([], formatNowLocal(), fallbackStyle)
      }
    } catch (e) {
      readErr = e instanceof Error ? e.message : String(e)
    }

    const diskHash = hashText(md)
    const parsed = parseTodoMarkdown(md, fallbackStyle)
    docStyle = parsed.style

    const nextBoard: TodoBoard = {
      filePath: fp,
      fileExists,
      updatedAt: parsed.updatedAt || formatNowLocal(),
      loadedAt: Date.now(),
      items: parsed.items,
      pendingChanges,
      availableBots: bots,
      effectiveDefaultBot: resolveDefaultBot(bots),
      config: { ...config },
      ...(readErr ? { error: readErr } : {})
    }

    const currentUrgent = parsed.items.filter((i) => i.section === 'urgent' && !i.checked)
    if (seenUrgentIds === null) {
      seenUrgentIds = new Set(currentUrgent.map((i) => i.id))
    } else if (options.checkNewUrgent && config.notifyOnUrgent && diskHash !== lastSelfWriteHash) {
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
      for (const item of currentUrgent) {
        seenUrgentIds.add(item.id)
      }
    } else {
      for (const item of currentUrgent) {
        seenUrgentIds.add(item.id)
      }
    }

    const changed = diskHash !== lastDiskHash || !board
    lastDiskHash = diskHash
    board = nextBoard

    await updateStatusBar(nextBoard)
    if (options.broadcast && changed) {
      orca.panels.post('todos.changed', nextBoard)
    }
    return nextBoard
  }

  async function writeItemsToDisk(items: TodoItem[], changeSummary?: string): Promise<TodoBoard> {
    const fp = config.resolvedFilePath
    const updatedAt = formatNowLocal()
    const writeStyle: DocStyle =
      config.language === 'zh-CN' ? 'zh' : config.language === 'en' ? 'en' : docStyle
    const md = serializeTodoMarkdown(items, updatedAt, writeStyle)
    const dir = dirname(fp)
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true })
    }
    const tmpPath = `${fp}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`
    writeFileSync(tmpPath, md, 'utf8')
    renameSync(tmpPath, fp)

    const h = hashText(md)
    lastSelfWriteHash = h
    lastDiskHash = h

    const pendingChanges = changeSummary ? await appendPendingChange(changeSummary) : await getPendingChanges()
    const reparsed = parseTodoMarkdown(md, writeStyle)
    docStyle = reparsed.style
    seenUrgentIds = new Set(reparsed.items.filter((i) => i.section === 'urgent' && !i.checked).map((i) => i.id))

    const nextBoard: TodoBoard = {
      filePath: fp,
      fileExists: true,
      updatedAt,
      loadedAt: Date.now(),
      items: reparsed.items,
      pendingChanges,
      availableBots,
      effectiveDefaultBot: resolveDefaultBot(availableBots),
      config: { ...config }
    }
    board = nextBoard
    await updateStatusBar(nextBoard)
    orca.panels.post('todos.changed', nextBoard)
    return nextBoard
  }

  function restartWatcherAndTimer(): void {
    if (watcher) {
      try {
        watcher.close()
      } catch {
        // ignore
      }
      watcher = null
    }
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }

    const dir = dirname(config.resolvedFilePath)
    if (existsSync(dir)) {
      try {
        watcher = watch(dir, (_eventType, filename) => {
          if (filename && !config.resolvedFilePath.endsWith(String(filename))) return
          if (debounceTimer) clearTimeout(debounceTimer)
          debounceTimer = setTimeout(() => {
            void readFromDisk({ broadcast: true, checkNewUrgent: true })
          }, 220)
        })
        watcher.on('error', () => {
          // 异常时由轮询兜底
        })
      } catch {
        // 轮询兜底
      }
    }

    pollTimer = setInterval(() => {
      void readFromDisk({ broadcast: true, checkNewUrgent: true })
    }, config.pollIntervalSec * 1_000)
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

  async function openRawFile(): Promise<{ ok: boolean; error?: string }> {
    const fp = config.resolvedFilePath
    if (!existsSync(fp)) {
      await withWriteLock(async () => writeItemsToDisk(board?.items ?? []))
    }
    const res = await runner(['file', 'open', fp, '--focus', '--json'], 8_000)
    if (res.ok) return { ok: true }

    // 若文件不在已注册 worktree 内，回退到系统默认编辑器打开
    const opener = process.platform === 'darwin' ? 'open' : process.platform === 'linux' ? 'xdg-open' : ''
    if (opener) {
      return new Promise((resolve) => {
        execFile(opener, [fp], { timeout: 6_000 }, (err) => {
          if (err) resolve({ ok: false, error: res.stderr || err.message })
          else resolve({ ok: true })
        })
      })
    }
    return { ok: false, error: res.stderr || res.stdout || 'Failed to open file' }
  }

  async function notifyAgent(input: NotifyAgentInput): Promise<NotifyAgentResult> {
    const current = board ?? (await readFromDisk())
    const targetBot = (input.targetBot || current.effectiveDefaultBot || 'secretary').trim()
    if (!targetBot || !/^[a-zA-Z0-9._-]+$/.test(targetBot)) {
      return { ok: false, targetBot: '', message: 'Invalid target bot name.' }
    }

    const instruction = (input.instruction || '').trim()
    const isZh = getEffectiveLocale(config.language, docStyle === 'zh' ? 'zh-CN' : 'en') === 'zh-CN'
    let subject = isZh ? '工作待办变更同步' : 'Todo Board Update Sync'
    const bodyLines: string[] = []

    if (input.itemId) {
      const item = current.items.find((i) => i.id === input.itemId)
      if (!item) {
        return { ok: false, targetBot, message: isZh ? '未找到对应待办条目，请先刷新。' : 'Todo item not found; please refresh.' }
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
        bodyLines.push('', `（台账源文件：\`${config.resolvedFilePath}\`，如有状态更新请同步回写。）`)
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
        bodyLines.push('', `(Shared TODO file: \`${config.resolvedFilePath}\`. Keep it updated if status changes.)`)
      }
    } else {
      const changes = current.pendingChanges
      subject = isZh ? `TODO.md 变更同步（${changes.length} 项）` : `TODO.md sync (${changes.length} edits)`
      if (isZh) {
        bodyLines.push(`老板刚刚在 Orca「Agent Todos」面板中更新了 \`${config.resolvedFilePath}\`，请立即感知最新状态：`, '')
        if (changes.length > 0) {
          bodyLines.push('**面板变更记录**：')
          for (const c of changes) bodyLines.push(`- \`${c.at}\` ${c.summary}`)
          bodyLines.push('')
        }
        if (instruction) bodyLines.push(`**补充说明**：${instruction}`, '')
        bodyLines.push(`请读取最新 \`${config.resolvedFilePath}\`，尊重老板的勾选、优先级调整与备注，在后续巡视中按新状态跟进。`)
      } else {
        bodyLines.push(`Your owner updated \`${config.resolvedFilePath}\` from the Agent Todos panel:`, '')
        if (changes.length > 0) {
          bodyLines.push('**Recent edits**:')
          for (const c of changes) bodyLines.push(`- \`${c.at}\` ${c.summary}`)
          bodyLines.push('')
        }
        if (instruction) bodyLines.push(`**Note**: ${instruction}`, '')
        bodyLines.push(`Please read \`${config.resolvedFilePath}\` and respect the updated checkboxes, priorities, and owner notes.`)
      }
    }

    const res = await runner(
      [
        'orchestration',
        'send',
        '--to',
        `bot:${targetBot}`,
        '--type',
        'handoff',
        '--from',
        'plugin:agent-todos',
        '--subject',
        subject,
        '--body',
        bodyLines.join('\n'),
        '--json'
      ],
      18_000
    )

    if (!res.ok) {
      const errDetail = (res.stderr || res.stdout || 'send failed').trim().slice(0, 220)
      return { ok: false, targetBot, message: isZh ? `发送给 ${targetBot} 失败：${errDetail}` : `Failed to notify ${targetBot}: ${errDetail}` }
    }

    if (input.clearPendingChanges) {
      await savePendingChanges([])
      await readFromDisk({ broadcast: true })
    }

    return { ok: true, targetBot, message: isZh ? `已发送给 ${targetBot}` : `Sent to ${targetBot}` }
  }

  function handleToggle(id: string, forcedChecked?: boolean): Promise<TodoBoard> {
    return withWriteLock(async () => {
      const current = await readFromDisk()
      let summary = ''
      const next = current.items.map((item) => {
        if (item.id !== id) return item
        const checked = forcedChecked !== undefined ? forcedChecked : !item.checked
        const section: TodoSection = checked ? 'done' : item.section === 'done' ? 'todo' : item.section
        summary = checked ? `✓ ${item.title}` : `↺ ${item.title}`
        return { ...item, checked, section }
      })
      return writeItemsToDisk(next, summary || undefined)
    })
  }

  function handleMove(id: string, section: TodoSection): Promise<TodoBoard> {
    return withWriteLock(async () => {
      const current = await readFromDisk()
      const badge: Record<TodoSection, string> = { urgent: '🔴', todo: '🟡', done: '🟢' }
      let summary = ''
      const next = current.items.map((item) => {
        if (item.id !== id) return item
        summary = `${badge[section]} ${item.title}`
        return { ...item, section, checked: section === 'done' }
      })
      return writeItemsToDisk(next, summary || undefined)
    })
  }

  function handleUpsert(input: TodoUpsertInput): Promise<TodoBoard> {
    return withWriteLock(async () => {
      const current = await readFromDisk()
      const title = (input.title || '').trim()
      if (!title) return current
      const section: TodoSection = input.section === 'urgent' || input.section === 'done' ? input.section : 'todo'
      const checked = section === 'done'
      const suggestedBot = (input.suggestedBot || '').trim().replace(/[^a-zA-Z0-9._-]/g, '')
      const links = (input.links ?? []).filter((l) => l && typeof l.url === 'string' && /^https?:\/\//i.test(l.url.trim()))

      if (input.id) {
        let matched = false
        const next = current.items.map((item) => {
          if (item.id !== input.id) return item
          matched = true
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
        if (matched) {
          const noteSuffix = input.note?.trim() ? ` [note: ${input.note.trim().slice(0, 28)}]` : ''
          return writeItemsToDisk(next, `✎ ${title}${noteSuffix}`)
        }
      }

      const newItem: TodoItem = {
        id: `td_new_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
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
      return writeItemsToDisk([newItem, ...current.items], `+ ${title}`)
    })
  }

  function handleDelete(id: string): Promise<TodoBoard> {
    return withWriteLock(async () => {
      const current = await readFromDisk()
      const target = current.items.find((i) => i.id === id)
      if (!target) return current
      const next = current.items.filter((i) => i.id !== id)
      return writeItemsToDisk(next, `✕ ${target.title}`)
    })
  }

  async function handleSaveSettings(input: SaveSettingsInput): Promise<TodoBoard> {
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
    await loadSettings()
    seenUrgentIds = null
    restartWatcherAndTimer()
    return readFromDisk({ broadcast: true, refreshBots: true })
  }

  async function start(): Promise<void> {
    await loadSettings()
    await readFromDisk({ broadcast: true, checkNewUrgent: false, refreshBots: true })
    restartWatcherAndTimer()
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
    }
  }

  return {
    start,
    stop,
    loadSettings,
    restartWatcherAndTimer,
    readFromDisk,
    handleToggle,
    handleMove,
    handleUpsert,
    handleDelete,
    handleSaveSettings,
    openPanel,
    openRawFile,
    notifyAgent,
    clearPending: async () => {
      await savePendingChanges([])
      return readFromDisk({ broadcast: true })
    }
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  const ctrl = createTodoController(orca)

  orca.commands.register('agent-todos.open', () => ctrl.openPanel())
  orca.commands.register('agent-todos.refresh', async () => {
    const b = await ctrl.readFromDisk({ broadcast: true, refreshBots: true })
    const open = b.items.filter((i) => !i.checked).length
    return `Refreshed Agent Todos: ${open} open items`
  })

  orca.panels.handle('todos.load', async (input) => ctrl.readFromDisk({ broadcast: false, refreshBots: Boolean(input?.force) }))
  orca.panels.handle('todos.toggle', async ({ id, checked }) => ctrl.handleToggle(id, checked))
  orca.panels.handle('todos.move', async ({ id, section }) => ctrl.handleMove(id, section))
  orca.panels.handle('todos.upsert', async (input) => ctrl.handleUpsert(input))
  orca.panels.handle('todos.delete', async ({ id }) => ctrl.handleDelete(id))
  orca.panels.handle('todos.openFile', async () => ctrl.openRawFile())
  orca.panels.handle('todos.notifyAgent', async (input) => ctrl.notifyAgent(input))
  orca.panels.handle('todos.clearPending', async () => ctrl.clearPending())
  orca.panels.handle('todos.saveSettings', async (input) => ctrl.handleSaveSettings(input))

  orca.settings.onDidChange(() => {
    void ctrl.loadSettings().then(() => {
      ctrl.restartWatcherAndTimer()
      return ctrl.readFromDisk({ broadcast: true, refreshBots: true })
    })
  })

  void ctrl.start()
  activeCleanup = () => ctrl.stop()
}

export function deactivate(): void {
  activeCleanup?.()
  activeCleanup = null
}
