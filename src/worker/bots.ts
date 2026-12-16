import type { CliRunner } from '../orca-cli'
import type { DispatchIntent, PendingChange, TodoItem } from '../protocol'

const BOT_CACHE_MS = 60_000

export interface SendHandoffOptions {
  /** 指定目标会话：`new` 新开独立会话，或已有 chatId；省略则落入目标 Bot Home */
  chat?: string
}

export interface BotChatSummary {
  id: string
  title: string
  home: boolean
  closed: boolean
  lastActivityAt: number
}

const SESSION_HANDLE_RE = /orca_session_id:([0-9a-f-]{8,64})/i
const PLAIN_CHAT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SAFE_CHAT_ARG_RE = /^(?:chat:(?:orca_session_id:)?)?[0-9a-zA-Z_-]{6,128}$/

/** 从老板备注提取最近一次委派的目标 Bot（兼容中英文备注格式） */
export function extractDelegatedBotFromNote(note: string): string {
  const lines = (note || '').split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const ln = lines[i].trim()
    const zh = ln.match(/已派\s+([^\s，,。;；]+)\s+跟进/)
    if (zh?.[1]) return zh[1].trim()
    const en = ln.match(/Dispatched to\s+([^\s,.;]+)/i)
    if (en?.[1]) return en[1].trim()
  }
  return ''
}

/** 按待办标题在 Bot 历史会话中精准匹配由本插件或同名标题发起的独立会话（优先活跃且最近更新） */
export function findMatchingBotChat(chats: BotChatSummary[], itemTitle: string): BotChatSummary | null {
  const cleanTitle = (itemTitle || '').trim().toLowerCase()
  if (!cleanTitle) return null

  const fullTag = cleanTitle.slice(0, 40)
  const shortTag = cleanTitle.length >= 12 ? cleanTitle.slice(0, 20) : ''
  const zhSubject = `待办跟进：${fullTag}`
  const enSubject = `todo follow-up: ${fullTag}`

  const scoreChat = (c: BotChatSummary): number => {
    if (c.home) return 0
    const title = c.title.toLowerCase()
    if (!title) return 0
    if (title.includes(zhSubject) || title.includes(enSubject)) return 3
    if (fullTag.length >= 6 && title.includes(fullTag)) return 2
    if (shortTag && title.includes(shortTag)) return 1
    return 0
  }

  let best: { chat: BotChatSummary; score: number } | null = null
  for (const chat of chats) {
    const score = scoreChat(chat)
    if (score <= 0) continue
    if (!best) {
      best = { chat, score }
      continue
    }
    if (score !== best.score) {
      if (score > best.score) best = { chat, score }
      continue
    }
    if (chat.closed !== best.chat.closed) {
      if (!chat.closed) best = { chat, score }
      continue
    }
    if (chat.lastActivityAt > best.chat.lastActivityAt) {
      best = { chat, score }
    }
  }
  return best?.chat ?? null
}

export function findHomeBotChat(chats: BotChatSummary[]): BotChatSummary | null {
  return chats.find((c) => c.home && !c.closed) ?? chats.find((c) => c.home) ?? null
}

function extractChatIdFromValue(val: unknown): string {
  if (typeof val !== 'string') return ''
  const trimmed = val.trim()
  if (!trimmed) return ''
  const handleMatch = trimmed.match(SESSION_HANDLE_RE)
  if (handleMatch) return handleMatch[1]
  if (PLAIN_CHAT_ID_RE.test(trimmed)) return trimmed
  return ''
}

export function extractChatIdFromSendOutput(stdout: string): string {
  const raw = (stdout || '').trim()
  if (!raw) return ''
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const result = (parsed.result && typeof parsed.result === 'object' ? parsed.result : parsed) as Record<string, unknown>
    const message = (result.message && typeof result.message === 'object' ? result.message : undefined) as
      | Record<string, unknown>
      | undefined
    const candidates: unknown[] = [
      result.chatId,
      result.chat_id,
      result.sessionId,
      result.session_id,
      result.to_handle,
      result.toHandle,
      result.to,
      message?.chatId,
      message?.chat_id,
      message?.to_handle,
      message?.toHandle,
      message?.to
    ]
    for (const c of candidates) {
      const id = extractChatIdFromValue(c)
      if (id) return id
    }
  } catch {
    const handleMatch = raw.match(SESSION_HANDLE_RE)
    if (handleMatch) return handleMatch[1]
  }
  return ''
}

export function isMissingChatError(detail: string): boolean {
  const low = (detail || '').toLowerCase()
  return (
    low.includes('chat not found') ||
    low.includes('chat_not_found') ||
    low.includes('chat was closed') ||
    low.includes('chat is closed') ||
    low.includes('chat_closed') ||
    low.includes('unknown chat') ||
    low.includes('session not found') ||
    low.includes('closed chat')
  )
}

export function createBotService(runner: CliRunner) {
  let availableBots: string[] = []
  let botsFetchedAt = 0
  let inFlightDiscovery: Promise<string[]> | null = null

  function getCached(): string[] {
    return availableBots
  }

  function isCacheFresh(): boolean {
    return botsFetchedAt > 0 && Date.now() - botsFetchedAt < BOT_CACHE_MS
  }

  /** 共享单次进行中的 Bot 发现请求（含并发 force），且仅在成功后才刷新缓存时间 */
  async function discover(force = false): Promise<string[]> {
    if (!force && isCacheFresh()) {
      return availableBots
    }
    if (inFlightDiscovery) {
      return inFlightDiscovery
    }
    const run = (async () => {
      const res = await runner(['bot', 'list', '--json'], 6_000)
      if (!res.ok) return availableBots
      try {
        const parsed = JSON.parse(res.stdout) as {
          result?: { bots?: { name?: unknown; hostId?: unknown; server?: unknown; remote?: unknown }[] }
        }
        const names = (parsed.result?.bots ?? [])
          .filter((b) => {
            if (b?.remote === true) return false
            if (typeof b?.server === 'string' && b.server && b.server !== 'local') return false
            if (typeof b?.hostId === 'string' && b.hostId && b.hostId !== 'local') return false
            return true
          })
          .map((b) => (typeof b?.name === 'string' ? b.name.trim() : ''))
          .filter(Boolean)
        availableBots = Array.from(new Set(names))
        botsFetchedAt = Date.now()
      } catch {
        // 忽略解析异常，不刷新缓存时间戳以便下次重试
      }
      return availableBots
    })()

    inFlightDiscovery = run
    try {
      return await run
    } finally {
      if (inFlightDiscovery === run) inFlightDiscovery = null
    }
  }

  function resolveDefaultBot(configuredDefault: string, bots: string[] = availableBots): string {
    if (configuredDefault) return configuredDefault
    if (bots.includes('secretary')) return 'secretary'
    return bots[0] ?? ''
  }

  function buildItemMessage(
    item: TodoItem,
    ledgerPath: string,
    instruction: string,
    isZh: boolean,
    intent?: DispatchIntent
  ): { subject: string; body: string } {
    const subject = isZh ? `待办跟进：${item.title.slice(0, 40)}` : `Todo follow-up: ${item.title.slice(0, 40)}`
    const lines: string[] = []
    // 按操作意图明确约束边界，严禁给「只读核查」「起草回复」「自定义指令」隐式追加写回台账要求，并明示勿对插件调 orchestration reply
    const boundaryLine = (() => {
      if (isZh) {
        const noReply = '注意：`plugin:agent-todos` 是侧栏插件而非终端，请勿调用 `orca orchestration reply` 回传；直接在本对话回复结论，如需老板确认/验收可将对应 Bot Item 设为 `needs-you`。'
        if (intent === 'check') return `（参考台账：\`${ledgerPath}\`。本次仅限只读核查与结论汇报，请勿修改台账或对外发送消息。${noReply}）`
        if (intent === 'draft') return `（参考台账：\`${ledgerPath}\`。本次仅起草回复供确认，请勿直接外发或修改台账。${noReply}）`
        if (intent === 'delegate') return `（参考台账：\`${ledgerPath}\`。按上述明确范围推进，有结论后反馈。${noReply}）`
        return `（参考台账：\`${ledgerPath}\`。${noReply}）`
      }
      const noReplyEn = 'Note: `plugin:agent-todos` is a sidebar plugin, not a terminal—do NOT call `orca orchestration reply`; reply directly in this chat (or mark your Bot Item `needs-you` if owner review is needed).'
      if (intent === 'check') return `(Reference TODO file: \`${ledgerPath}\`. Read-only check only—do not modify the TODO file or send external messages. ${noReplyEn})`
      if (intent === 'draft') return `(Reference TODO file: \`${ledgerPath}\`. Draft only for review—do not send externally or modify the TODO file. ${noReplyEn})`
      if (intent === 'delegate') return `(Reference TODO file: \`${ledgerPath}\`. Proceed within the instruction scope above and report back. ${noReplyEn})`
      return `(Reference TODO file: \`${ledgerPath}\`. ${noReplyEn})`
    })()

    if (isZh) {
      lines.push('老板在 Orca「Agent Todos」面板中对你发起了待办处理指令：', '')
      lines.push(`- **待办标题**：${item.title}`)
      lines.push(
        `- **当前分区**：${item.section === 'urgent' ? '🔴 紧急' : item.section === 'doing' ? '🔵 进行中' : item.section === 'done' ? '🟢 已结项' : '🟡 普通'}`
      )
      if (item.timestamp) lines.push(`- **时间**：${item.timestamp}`)
      if (item.source) lines.push(`- **来源**：${item.source}`)
      if (item.detail) lines.push(`- **详情**：${item.detail}`)
      if (item.suggestedBot) lines.push(`- **建议负责 Bot**：${item.suggestedBot}`)
      if (item.note) lines.push(`- **老板备注**：${item.note}`)
      if (item.links.length > 0) lines.push(`- **原链接**：${item.links.map((l) => `[${l.label}](${l.url})`).join(' · ')}`)
      lines.push('', `**老板指令**：${instruction || '请只读核查这条待办的最新进展并给出下一步建议。'}`)
      lines.push('', boundaryLine)
    } else {
      lines.push('Your owner sent a task instruction from the Orca Agent Todos panel:', '')
      lines.push(`- **Title**: ${item.title}`)
      lines.push(`- **Section**: ${item.section}`)
      if (item.timestamp) lines.push(`- **Time**: ${item.timestamp}`)
      if (item.source) lines.push(`- **Source**: ${item.source}`)
      if (item.detail) lines.push(`- **Detail**: ${item.detail}`)
      if (item.suggestedBot) lines.push(`- **Suggested Bot**: ${item.suggestedBot}`)
      if (item.note) lines.push(`- **Owner Note**: ${item.note}`)
      if (item.links.length > 0) lines.push(`- **Links**: ${item.links.map((l) => `[${l.label}](${l.url})`).join(' · ')}`)
      lines.push('', `**Instruction**: ${instruction || 'Please check the latest status of this task (read-only) and suggest next steps.'}`)
      lines.push('', boundaryLine)
    }
    return { subject, body: lines.join('\n') }
  }

  function buildBatchSyncMessage(
    changes: PendingChange[],
    ledgerPath: string,
    instruction: string,
    isZh: boolean
  ): { subject: string; body: string } {
    const subject = isZh ? `TODO.md 变更同步（${changes.length} 项）` : `TODO.md sync (${changes.length} edits)`
    const lines: string[] = []
    if (isZh) {
      lines.push(`老板刚刚在 Orca「Agent Todos」面板中更新了 \`${ledgerPath}\`，请立即感知最新状态：`, '')
      if (changes.length > 0) {
        lines.push('**面板变更记录**：')
        for (const c of changes) lines.push(`- \`${c.at}\` ${c.summary}`)
        lines.push('')
      }
      if (instruction) lines.push(`**补充说明**：${instruction}`, '')
      lines.push(
        `请读取最新 \`${ledgerPath}\`，尊重老板的勾选、优先级调整与备注，在后续巡视中按新状态跟进。（注意：\`plugin:agent-todos\` 是侧栏插件而非终端，请勿调用 \`orca orchestration reply\` 回传。）`
      )
    } else {
      lines.push(`Your owner updated \`${ledgerPath}\` from the Agent Todos panel:`, '')
      if (changes.length > 0) {
        lines.push('**Recent edits**:')
        for (const c of changes) lines.push(`- \`${c.at}\` ${c.summary}`)
        lines.push('')
      }
      if (instruction) lines.push(`**Note**: ${instruction}`, '')
      lines.push(
        `Please read \`${ledgerPath}\` and respect the updated checkboxes, priorities, and owner notes. (Note: \`plugin:agent-todos\` is a sidebar plugin, not a terminal—do NOT call \`orca orchestration reply\`.)`
      )
    }
    return { subject, body: lines.join('\n') }
  }

  async function sendHandoff(targetBot: string, subject: string, body: string, options: SendHandoffOptions = {}) {
    const args = ['orchestration', 'send', '--to', `bot:${targetBot}`]
    if (options.chat) {
      args.push('--chat', options.chat)
    }
    args.push(
      '--type',
      'handoff',
      '--from',
      'plugin:agent-todos',
      '--subject',
      subject,
      '--body',
      body,
      '--full',
      '--json'
    )
    return runner(args, 25_000)
  }

  async function listBotChats(targetBot: string, includeClosed = true): Promise<BotChatSummary[]> {
    const cleanBot = targetBot.trim()
    if (!cleanBot || cleanBot.startsWith('-')) return []
    const args = ['bot', 'chats', '--bot', cleanBot]
    if (includeClosed) args.push('--all')
    args.push('--json')
    const res = await runner(args, 8_000)
    if (!res.ok) return []
    try {
      const parsed = JSON.parse(res.stdout) as {
        result?: {
          chats?: {
            id?: unknown
            title?: unknown
            home?: unknown
            closed?: unknown
            lastActivityAt?: unknown
          }[]
        }
      }
      const list = parsed.result?.chats ?? []
      return list
        .filter((c) => typeof c?.id === 'string' && c.id.trim().length > 0)
        .map((c) => ({
          id: (c.id as string).trim(),
          title: typeof c.title === 'string' ? c.title.trim() : '',
          home: c.home === true,
          closed: c.closed === true,
          lastActivityAt: typeof c.lastActivityAt === 'number' ? c.lastActivityAt : 0
        }))
    } catch {
      return []
    }
  }

  async function openBotChat(
    targetBot: string,
    chatId: string
  ): Promise<{ ok: boolean; focused?: boolean; error?: string }> {
    const cleanBot = targetBot.trim()
    const cleanChatId = chatId.trim()
    if (!cleanBot || cleanBot.startsWith('-')) {
      return { ok: false, error: 'Invalid bot name' }
    }
    if (!cleanChatId || cleanChatId.startsWith('-') || !SAFE_CHAT_ARG_RE.test(cleanChatId)) {
      return { ok: false, error: 'Invalid chat id' }
    }
    const res = await runner(['bot', 'chats', 'open', cleanChatId, '--bot', cleanBot, '--focus', '--json'], 8_000)
    if (!res.ok) {
      return { ok: false, error: (res.stderr || res.stdout || 'Failed to open chat').trim().slice(0, 220) }
    }
    try {
      const parsed = JSON.parse(res.stdout) as { ok?: boolean; result?: { focused?: boolean }; error?: { message?: string } }
      if (parsed.ok === false) {
        return { ok: false, error: parsed.error?.message || 'Failed to open chat' }
      }
      return { ok: true, focused: parsed.result?.focused }
    } catch {
      return { ok: true }
    }
  }

  return {
    getCached,
    discover,
    resolveDefaultBot,
    buildItemMessage,
    buildBatchSyncMessage,
    sendHandoff,
    listBotChats,
    openBotChat,
    extractChatId: extractChatIdFromSendOutput,
    isMissingChatError
  }
}
