import type { CliRunner } from '../orca-cli'
import type { PendingChange, TodoItem } from '../protocol'

const BOT_CACHE_MS = 60_000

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

  /** 共享单次进行中的 Bot 发现请求，避免并发刷新反复拉起 CLI 子进程 */
  async function discover(force = false): Promise<string[]> {
    if (!force && isCacheFresh()) {
      return availableBots
    }
    if (inFlightDiscovery && !force) {
      return inFlightDiscovery
    }
    const run = (async () => {
      botsFetchedAt = Date.now()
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
      } catch {
        // 忽略解析异常，保留缓存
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
    isZh: boolean
  ): { subject: string; body: string } {
    const subject = isZh ? `待办跟进：${item.title.slice(0, 40)}` : `Todo follow-up: ${item.title.slice(0, 40)}`
    const lines: string[] = []
    if (isZh) {
      lines.push('老板在 Orca「Agent Todos」面板中对你发起了待办处理指令：', '')
      lines.push(`- **待办标题**：${item.title}`)
      lines.push(`- **当前分区**：${item.section === 'urgent' ? '🔴 紧急' : item.section === 'done' ? '🟢 已结项' : '🟡 待办'}`)
      if (item.timestamp) lines.push(`- **时间**：${item.timestamp}`)
      if (item.source) lines.push(`- **来源**：${item.source}`)
      if (item.detail) lines.push(`- **详情**：${item.detail}`)
      if (item.suggestedBot) lines.push(`- **建议负责 Bot**：${item.suggestedBot}`)
      if (item.note) lines.push(`- **老板备注**：${item.note}`)
      if (item.links.length > 0) lines.push(`- **原链接**：${item.links.map((l) => `[${l.label}](${l.url})`).join(' · ')}`)
      lines.push('', `**老板指令**：${instruction || '请帮我核查这条待办的最新进展并给出下一步建议。'}`)
      lines.push('', `（台账源文件：\`${ledgerPath}\`，如有状态更新请同步回写。）`)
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
      lines.push('', `**Instruction**: ${instruction || 'Please check the latest status of this task and suggest next steps.'}`)
      lines.push('', `(Shared TODO file: \`${ledgerPath}\`. Keep it updated if status changes.)`)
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
      lines.push(`请读取最新 \`${ledgerPath}\`，尊重老板的勾选、优先级调整与备注，在后续巡视中按新状态跟进。`)
    } else {
      lines.push(`Your owner updated \`${ledgerPath}\` from the Agent Todos panel:`, '')
      if (changes.length > 0) {
        lines.push('**Recent edits**:')
        for (const c of changes) lines.push(`- \`${c.at}\` ${c.summary}`)
        lines.push('')
      }
      if (instruction) lines.push(`**Note**: ${instruction}`, '')
      lines.push(`Please read \`${ledgerPath}\` and respect the updated checkboxes, priorities, and owner notes.`)
    }
    return { subject, body: lines.join('\n') }
  }

  async function sendHandoff(targetBot: string, subject: string, body: string) {
    return runner(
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
        body,
        '--json'
      ],
      18_000
    )
  }

  return {
    getCached,
    discover,
    resolveDefaultBot,
    buildItemMessage,
    buildBatchSyncMessage,
    sendHandoff
  }
}
