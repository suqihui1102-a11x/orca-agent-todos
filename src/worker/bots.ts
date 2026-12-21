import { escapeMarkdownLinkLabel } from '../parser'
import type { CliRunner } from '../orca-cli'
import { canContinueItem, isOpenItem, type DispatchIntent, type PendingChange, type RelatedItem, type RelatedItemsResult, type TodoItem } from '../protocol'
import type { SavedChatEntry } from './chats'
import { coalesceChanges } from './pending'

const BOT_CACHE_MS = 60_000

export interface SendHandoffOptions {
  /** 指定目标会话：`new` 新开独立会话，或已有 chatId */
  chat: string
}

export interface BotChatSummary {
  id: string
  home: boolean
  closed: boolean
  title?: string
  subject?: string
  lastAsked: string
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

function matchingUrls(text: string, anchors: Set<string>): string[] {
  return (text.match(/https?:\/\/[^\s<>"\]]+/g) ?? []).map((url) => url.replace(/[),.。]+$/, '')).filter((url) => anchors.has(url))
}

export function findMatchingBotChat(chats: BotChatSummary[], anchors: Set<string>): BotChatSummary | null {
  const batch = /TODO\.md (?:变更同步|sync)|面板变更记录|Recent edits/i
  const matches = chats.filter((c) => !c.home && !c.closed &&
    ![c.title, c.subject, c.lastAsked].some((text) => text && batch.test(text)) &&
    matchingUrls(c.lastAsked, anchors).length > 0)
  return matches.length === 1 ? matches[0] : null
}

type ItemLink = { ref?: string; url?: string; kind?: string; state?: string; pr?: { url?: string } }
type NativeItem = {
  number: number
  title: string
  status: string
  owner?: { name?: string; botId?: string }
  botName?: string
  bot?: string
  chat?: { id?: string; kind?: string }
  chatId?: string
  chatKind?: string
  updatedAt?: number
  closedAt?: number | null
  question?: unknown
  hasQuestion?: boolean
  activeWorkers?: number
  description?: string | null
  links?: (ItemLink | string)[]
}

export interface ItemAssociation {
  saved?: SavedChatEntry
  anchors: Set<string>
}

function rowAnchors(row: NativeItem, anchors: Set<string>): Set<string> {
  const matched = new Set(matchingUrls(row.description ?? '', anchors))
  for (const link of row.links ?? []) {
    const urls = typeof link === 'string' ? [link] : [link.url, link.ref, link.pr?.url]
    for (const url of urls) {
      if (url && anchors.has(url)) matched.add(url)
    }
  }
  return matched
}

// 仅投影面板需要的字段，问题正文、链接和 Worker 报告不穿过 IPC。
function projectItem(row: NativeItem, targetBot: string): RelatedItem | null {
  if (!Number.isSafeInteger(row.number) || row.number <= 0 || typeof row.status !== 'string' || typeof row.title !== 'string') {
    throw new Error('Invalid Bot Item')
  }
  if ([row.owner?.name, row.botName, row.bot].some((bot) => bot !== undefined && bot !== targetBot)) return null
  const chatId = row.chat?.id ?? row.chatId ?? ''
  const chatKind = row.chat?.kind ?? row.chatKind ?? ''
  if (typeof chatId !== 'string' || typeof chatKind !== 'string') throw new Error('Invalid Item chat')
  const links = row.links ?? []
  return {
    number: row.number,
    title: row.title.slice(0, 300),
    status: row.closedAt && !['done', 'canceled'].includes(row.status) ? 'closed' : row.status,
    chatId, chatKind, updatedAt: typeof row.updatedAt === 'number' ? row.updatedAt : 0,
    hasQuestion: !!(row.hasQuestion || row.question),
    activeWorkers: typeof row.activeWorkers === 'number' ? row.activeWorkers :
      links.filter((l) => typeof l !== 'string' && l.kind === 'dispatch' && l.state === 'working').length
  }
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
            if (b?.server && typeof b.server === 'object' && 'on' in b.server && b.server.on && b.server.on !== 'local') return false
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
    const scope = isZh ? {
      delegate: '你是直接负责人。只按老板明确指令的范围推进，其他子项仅作上下文。先查已有未关闭的 Bot Item，同一交付物复用原项，仅独立交付物可新建。如需老板确认或验收，将唯一负责该交付物的 Bot Item 设为 needs-you。除非明确指示或升级规则要求，不得转交其他 Bot。请勿修改台账或对外发送消息。',
      check: '仅限只读核查，先看已有会话和 Bot Item 的结果。不要启动新 Worker 或重复创建 Bot Item，请勿修改台账或对外发送消息。',
      draft: '仅起草回复供确认，请勿外发或修改台账、Bot Item。',
      custom: '只遵循老板明确指令。建议负责 Bot 仅供参考，不代表授权转交。'
    } : {
      delegate: 'You are the direct owner. Proceed within the explicit instruction scope only. Other sub-items are context only. Check open Bot Items first. Reuse the same deliverable’s Item and create one only for an independent deliverable. Mark the single owning Bot Item needs-you if owner review is needed. Do not hand off to another Bot unless explicitly instructed or required by escalation rules. Do not modify the TODO file or send external messages.',
      check: 'Read-only check. Inspect existing chat and Bot Item results first. Do not spawn new Workers or duplicate Bot Items. Do not modify the TODO file or send external messages.',
      draft: 'Draft only for review. Do not send externally or modify the TODO file or any Bot Item.',
      custom: 'Follow only the explicit instruction. Suggested Bot is informational only and does not authorize a handoff.'
    }
    const boundaryLine = isZh
      ? `（参考台账：\`${ledgerPath}\`。${scope[intent ?? 'custom']} \`plugin:agent-todos\` 是侧栏插件而非终端，请勿调用 \`orca orchestration reply\` 回传，直接在本对话回复。）`
      : `(Reference TODO file: \`${ledgerPath}\`. ${scope[intent ?? 'custom']} \`plugin:agent-todos\` is a sidebar plugin, not a terminal. Do not call \`orca orchestration reply\`. Reply directly in this chat.)`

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
      if (item.links.length > 0) lines.push(`- **原链接**：${item.links.map((l) => `[${escapeMarkdownLinkLabel(l.label)}](${l.url})`).join(' · ')}`)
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
      if (item.links.length > 0) lines.push(`- **Links**: ${item.links.map((l) => `[${escapeMarkdownLinkLabel(l.label)}](${l.url})`).join(' · ')}`)
      lines.push('', `**Instruction**: ${instruction || 'Please check the latest status of this task (read-only) and suggest next steps.'}`)
      lines.push('', boundaryLine)
    }
    return { subject, body: lines.join('\n') }
  }

  function buildBatchSyncMessage(
    changes: PendingChange[],
    ledgerPath: string,
    instruction: string,
    isZh: boolean,
    overflow = changes.some((c) => c.overflow),
    liveItems: Pick<TodoItem, 'id' | 'note'>[] = []
  ) {
    const noteOwners = new Map<string, string>()
    const edits = coalesceChanges(changes.filter((c) => !c.overflowOnly), undefined, noteOwners)
    const subject = isZh ? `TODO.md 变更同步（${edits.length} 项）` : `TODO.md sync (${edits.length} edits)`
    const lines = [`${isZh ? '面板变更记录' : 'Recent edits'} · \`${ledgerPath}\``]
    // 按编辑时间分段，避免跨版本未合并的旧状态排在最终状态后面。
    let lastGroup = ''
    for (const c of edits) {
      let group = isZh ? '已更新' : 'Updated'
      if (c.kind === 'delete') group = isZh ? '已删除' : 'Deleted'
      else if (c.section === 'done' || (!c.section && c.kind === 'complete')) group = isZh ? '已完成' : 'Completed'
      else if (c.section === 'doing') group = isZh ? '进行中' : 'In Progress'
      else if (c.section === 'urgent') group = isZh ? '紧急' : 'Urgent'
      else if (c.kind === 'add') group = isZh ? '新增' : 'Added'
      if (group !== lastGroup) lines.push('', `**${group}**`)
      lastGroup = group

      const fields = c.changedFields?.filter((key) => key !== 'note') ?? []
      if (c.kind === 'reopen') fields.push(isZh ? '重新打开' : 'reopened')
      if (c.section === 'todo' && c.kind !== 'add') fields.push(isZh ? '普通' : 'todo')
      // 局部确认、存储失败或外部编辑可能使撤回记录不在本批次，发送前以台账为准。
      const preview = c.notePreview
      const owner = noteOwners.get(c.id) ?? c.noteOwnerId ?? c.itemId
      const withdrawn = preview && liveItems.find((item) => item.id === owner)?.note.slice(0, 100) !== preview
      if (preview !== undefined && !withdrawn) {
        fields.push(`${isZh ? '备注' : 'note'}: ${c.notePreview || '—'}`)
      }
      const suffix = c.kind !== 'delete' && fields.length ? ` (${fields.join(', ')})` : ''
      const title = c.title || (withdrawn ? c.summary.replace(/ \[note: [\s\S]*$/, '') : c.summary)
      lines.push(`- ${title}${suffix}`.replace(/[\r\n]+/g, ' '))
    }
    if (instruction) lines.push('', instruction)
    lines.push('', overflow
      ? isZh ? 'overflow：早期编辑已截断，必要时可重读 TODO.md。' : 'Overflow: earlier edits were truncated. Re-read TODO.md only if needed.'
      : isZh ? '依据此增量摘要，不要重读整个 TODO.md。' : 'Use this incremental digest. Do NOT re-read the entire TODO.md.')
    lines.push('', isZh
      ? '仅同步状态，不得创建 Bot Item、启动 Worker、派发或转交任务、修改 TODO.md。`plugin:agent-todos` 是侧栏插件而非终端，请勿调用 `orca orchestration reply`。'
      : 'State awareness only. Do not create Bot Items, spawn Workers, dispatch or relay tasks, or modify TODO.md. `plugin:agent-todos` is a sidebar plugin, not a terminal. Do NOT call `orca orchestration reply`.')
    return { subject, editCount: edits.length, body: lines.join('\n').replace(/https?:\/\/[^\s<>]+/gi, '[link]') }
  }

  async function sendHandoff(targetBot: string, subject: string, body: string, options: SendHandoffOptions) {
    const args = ['orchestration', 'send', '--to', `bot:${targetBot}`]
    args.push('--chat', options.chat)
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

  async function listMatches(targetBot: string, { saved, anchors }: ItemAssociation) {
    const res = await runner(['bot', 'item', 'list', '--bot', targetBot, '--limit', '100', '--json'], 5_000)
    const { ok, result } = JSON.parse(res.stdout)
    if (!res.ok || ok === false || !Array.isArray(result?.items) ||
        (result.botName && result.botName !== targetBot)) throw new Error('Item list unavailable')
    const rows: NativeItem[] = result.items.slice(0, 100)
    let partial = !!(result.nextCursor || result.truncated || result.hasMore || rows.length >= 100)
    const seen = new Set<string>()
    const chatCounts = new Map<string, number>()
    const candidates = []
    for (const row of rows) {
      const item = projectItem(row, targetBot)
      if (!item) continue
      chatCounts.set(item.chatId, (chatCounts.get(item.chatId) ?? 0) + 1)
      const urls = rowAnchors(row, anchors)
      for (const url of urls) {
        if (seen.has(url)) partial = true
        seen.add(url)
      }
      candidates.push({ item, urls })
    }

    // 只有完整列表才能证明会话或链接唯一。已有编号时，不能再按会话推断其他任务。
    const matches: { item: RelatedItem; matchedAnchor?: string }[] = []
    for (const { item, urls } of candidates) {
      if (saved?.itemNumbers?.includes(item.number)) {
        matches.push({ item })
        continue
      }
      if (partial) continue
      const { chatId, chatKind } = item
      if (saved && !saved.itemNumbers?.length && chatId && chatKind !== 'home' &&
          (saved.chatId === chatId || saved.chatIds?.includes(chatId)) && chatCounts.get(chatId) === 1) {
        matches.push({ item })
      } else if (urls.size) {
        matches.push({ item, matchedAnchor: urls.values().next().value })
      }
    }
    return { matches, partial }
  }

  async function listRelatedItems(targetBot: string, association: ItemAssociation): Promise<RelatedItemsResult> {
    try {
      const { matches, partial } = await listMatches(targetBot, association)
      const items = matches.map(({ item }) => item)
      items.sort((a, b) => Number(isOpenItem(b)) - Number(isOpenItem(a)) || b.updatedAt - a.updatedAt)
      return { items, partial, error: false }
    } catch {
      return { items: [], partial: false, error: true }
    }
  }

  async function verifyItem(
    targetBot: string,
    number: number,
    association: ItemAssociation
  ): Promise<(RelatedItem & { matchedAnchor?: string }) | null> {
    try {
      const res = await runner(['bot', 'item', 'show', String(number), '--json'], 5_000)
      const { ok, result } = JSON.parse(res.stdout)
      const row: NativeItem = result?.item
      if (!res.ok || ok === false || row?.number !== number || row.owner?.name !== targetBot) return null
      const item = projectItem(row, targetBot)
      if (!item || !canContinueItem(item)) return null
      if (association.saved?.itemNumbers?.includes(number)) return item

      // show 只证明单条任务的归属，发送前还要核对会话或同一链接在完整列表中仍唯一。
      const { matches } = await listMatches(targetBot, {
        saved: association.saved, anchors: rowAnchors(row, association.anchors)
      })
      const match = matches.find(({ item: i }) => i.number === number && i.chatId === item.chatId && canContinueItem(i))
      return match ? { ...match.item, matchedAnchor: match.matchedAnchor } : null
    } catch {
      return null
    }
  }

  async function listBotChats(targetBot: string, includeClosed = true): Promise<BotChatSummary[] | null> {
    if (!targetBot || targetBot.startsWith('-')) return null
    const args = ['bot', 'chats', '--bot', targetBot]
    if (includeClosed) args.push('--all')
    args.push('--json')
    try {
      const res = await runner(args, 5_000)
      const { ok, result } = JSON.parse(res.stdout)
      if (!res.ok || ok === false || !Array.isArray(result?.chats) || result.truncated || result.hasMore || result.nextCursor ||
          (result.bot && result.bot !== targetBot) || (result.botName && result.botName !== targetBot)) return null
      return result.chats.map((chat: BotChatSummary) => {
        if (typeof chat.id !== 'string' || !chat.id || typeof chat.home !== 'boolean' ||
            (chat.closed !== undefined && typeof chat.closed !== 'boolean')) throw new Error('Invalid chat')
        return { id: chat.id, title: chat.title, subject: chat.subject, home: chat.home, closed: !!chat.closed, lastAsked: chat.lastAsked ?? '' }
      })
    } catch {
      return null
    }
  }

  async function chatStatus(bot: string, chatId: string): Promise<'active' | 'missing' | 'home' | 'unknown'> {
    if (!SAFE_CHAT_ARG_RE.test(chatId) || chatId.startsWith('-')) return 'unknown'
    const chats = await listBotChats(bot, false)
    if (!chats) return 'unknown'
    const chat = chats.find((c) => c.id === chatId)
    if (chat?.home) return 'home'
    return !chat || chat.closed ? 'missing' : 'active'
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
    listRelatedItems,
    verifyItem,
    chatStatus,
    listBotChats,
    openBotChat,
    extractChatId: extractChatIdFromSendOutput,
    isMissingChatError
  }
}
