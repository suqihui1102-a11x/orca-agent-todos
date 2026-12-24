import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, extname } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { getEffectiveLocale } from '../i18n'
import type { CliRunner } from '../orca-cli'
import { formatNowLocal, serializeTodoMarkdown, styleFromLocale, type DocStyle, type ParsedTodoDoc } from '../parser'
import { extractDelegatedBotFromNote, type OpenChatInput, type OpenChatResult, type PluginConfig, type ResolvedLocale, type TodoBoard, type TodoItem } from '../protocol'
import { findHomeBotChat, findMatchingBotChat, type BotChatSummary, type createBotService } from './bots'
import { uniqueAnchors, type createDispatchChatStore } from './chats'
import { resolveSymlinkTargetSync, type DiskSnapshot } from './disk'

const ALLOWED_OPEN_EXTS = new Set(['.md', '.markdown', '.txt'])

export interface FileOpenerDeps {
  orca: OrcaWorkerApi
  runner: CliRunner
  botsService: ReturnType<typeof createBotService>
  chatStore: ReturnType<typeof createDispatchChatStore>
  getConfig: () => PluginConfig
  getLocaleContext: () => { docStyle: DocStyle; clientLocale?: ResolvedLocale }
  ensureInitialized: () => Promise<void>
  withTxLock: <T>(fn: () => Promise<T>) => Promise<T>
  readDiskFresh: () => DiskSnapshot
  invalidateDisk: () => void
  ensureWatcher: () => void
  parseCached: (snap: DiskSnapshot) => ParsedTodoDoc
  refreshBoard: () => Promise<TodoBoard>
}

export function createFileAndChatOpener(deps: FileOpenerDeps) {
  async function openPanel(): Promise<void> {
    const listRes = await deps.runner(['plugin', 'list', '--json'], 8_000)
    if (!listRes.ok) {
      deps.orca.log(`openPanel plugin list failed: ${listRes.stderr}`)
      return
    }
    try {
      const parsed = JSON.parse(listRes.stdout) as { result?: { plugins?: { pluginKey?: unknown }[] } }
      const key = parsed.result?.plugins
        ?.map((p) => p.pluginKey)
        .find((k): k is string => typeof k === 'string' && k.endsWith('.agent-todos'))
      if (key) {
        await deps.runner(['plugin', 'open', key, '--panel', 'todos', '--json'], 8_000)
      }
    } catch (e) {
      deps.orca.log(`openPanel parse error: ${String(e)}`)
    }
  }

  async function findOwningWorkspacePath(filePath: string): Promise<string | null> {
    const res = await deps.runner(['worktree', 'ps', '--limit', '100', '--json'], 6_000)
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
    await deps.ensureInitialized()
    const targetPath = await deps.withTxLock(async () => {
      const config = deps.getConfig()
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
          deps.invalidateDisk()
          deps.ensureWatcher()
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
      const res = await deps.runner(['file', 'open', targetPath, '--worktree', `path:${wsRoot}`, '--focus', '--json'], 8_000)
      if (res.ok) return { ok: true }
    }

    let cur = dirname(targetPath)
    for (let depth = 0; depth < 3; depth++) {
      if (!cur || cur === dirname(cur)) break
      const res = await deps.runner(['file', 'open', targetPath, '--worktree', `path:${cur}`, '--focus', '--json'], 6_000)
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

  async function openChat(input: OpenChatInput): Promise<OpenChatResult> {
    await deps.ensureInitialized()
    const bots = await deps.botsService.discover(false)

    const prep = await deps.withTxLock(async () => {
      const config = deps.getConfig()
      const { docStyle, clientLocale } = deps.getLocaleContext()
      const snap = deps.readDiskFresh()
      const ledgerPath = snap.targetPath
      const isZh = getEffectiveLocale(config.language, clientLocale ?? (docStyle === 'zh' ? 'zh-CN' : 'en')) === 'zh-CN'
      if (input.expectedFilePath && input.expectedFilePath !== ledgerPath) {
        const responseBoard = await deps.refreshBoard()
        return {
          ok: false as const,
          message: isZh ? '台账路径已切换，面板已刷新，请重试。' : 'Active TODO file changed; board refreshed.',
          board: responseBoard
        }
      }
      if (snap.error) {
        return { ok: false as const, message: snap.error }
      }
      const parsed = deps.parseCached(snap)
      const item = parsed.items.find((i) => i.id === input.itemId)
      if (!item) {
        const responseBoard = await deps.refreshBoard()
        return {
          ok: false as const,
          message: isZh ? '该待办已被删除或更新，面板已刷新。' : 'This item was removed or updated; board refreshed.',
          board: responseBoard
        }
      }
      const unique = uniqueAnchors(parsed.items)
      const anchors = new Set(item.links.map((l) => l.url).filter((url) => unique.has(url)))
      const entries = input.chatId
        ? {}
        : await deps.chatStore.getItemEntries(
            ledgerPath,
            item,
            unique,
            new Set(parsed.items.map((i) => i.id))
          )
      const bot =
        input.bot ||
        Object.keys(entries)
          .filter((name) => entries[name].chatId)
          .sort((a, b) => entries[b].updatedAt - entries[a].updatedAt)[0]
      return { ok: true as const, isZh, item, anchors, bot, chatId: input.chatId || entries[bot]?.chatId }
    })

    if (!prep.ok) {
      return { ok: false, message: prep.message, ...(prep.board ? { board: prep.board } : {}) }
    }

    const { isZh, item, anchors, bot, chatId } = prep
    // 查看关联任务（含 Home）不能改变最后一次派发的绑定或时间。
    if (bot && chatId) {
      const opened = await deps.botsService.openBotChat(bot, chatId)
      return {
        ok: opened.ok,
        bot,
        chatId,
        message: opened.ok
          ? isZh
            ? `已跳转到 ${bot} 对应对话`
            : `Opened ${bot} chat`
          : isZh
            ? `打开对话失败：${opened.error}`
            : `Failed to open chat: ${opened.error}`
      }
    }

    // 历史条目只按唯一来源链接查找独立会话。
    const rawCandidates = [
      input.bot?.trim() || '',
      extractDelegatedBotFromNote(item.note),
      item.suggestedBot.trim(),
      deps.botsService.resolveDefaultBot(deps.getConfig().defaultBot, bots)
    ].filter(Boolean)
    const dedupCandidates = Array.from(new Set(rawCandidates))
    const candidates = bots.length > 0 ? dedupCandidates.filter((b) => bots.includes(b)) : dedupCandidates

    if (candidates.length === 0) {
      return {
        ok: false,
        message: isZh
          ? '未找到可用的本地 Bot，请先点「交给 Agent」发起对话。'
          : 'No local Orca bot found for this item. Use "Send to Agent" first.'
      }
    }

    const scanned: { bot: string; chats: BotChatSummary[] }[] = []
    for (const candidateBot of candidates.slice(0, 2)) {
      const chats = await deps.botsService.listBotChats(candidateBot, true)
      if (!chats) continue
      scanned.push({ bot: candidateBot, chats })
      const matched = findMatchingBotChat(chats, anchors)
      if (matched) {
        const openRes = await deps.botsService.openBotChat(candidateBot, matched.id)
        if (!openRes.ok) {
          return {
            ok: false,
            bot: candidateBot,
            chatId: matched.id,
            message: isZh
              ? `打开 ${candidateBot} 对话失败：${openRes.error || '未知错误'}`
              : `Failed to open ${candidateBot} chat: ${openRes.error || 'unknown error'}`
          }
        }
        return {
          ok: true,
          bot: candidateBot,
          chatId: matched.id,
          message: isZh ? `已跳转到 ${candidateBot} 对应对话` : `Opened ${candidateBot} chat`
        }
      }
    }

    // 兼容早期派发进主对话的历史「进行中」任务：回退打开首要目标 Bot 的 Home 对话
    for (const entry of scanned) {
      const homeChat = findHomeBotChat(entry.chats)
      if (!homeChat) continue
      const openRes = await deps.botsService.openBotChat(entry.bot, homeChat.id)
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

  return { openPanel, openRawFile, openChat }
}
