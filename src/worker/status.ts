import type { OrcaWorkerApi } from 'orca/worker'
import { getEffectiveLocale, getStrings } from '../i18n'
import type { DocStyle } from '../parser'
import type { PluginConfig, ResolvedLocale, TodoBoard, TodoItem } from '../protocol'

const STATUS_ITEM_ID = 'todos-badge'
const MAX_RECENT_SELF_IDS = 100

export function createStatusService(orca: OrcaWorkerApi) {
  let lastStatusJson = ''
  let seenUrgentIds: Set<string> | null = null
  let recentSelfUrgentIds: string[] = []
  let seenUrgentPath = ''

  function resetUrgentBaseline(ledgerPath?: string, urgentIds?: string[]): void {
    recentSelfUrgentIds = []
    if (!ledgerPath || !urgentIds) {
      seenUrgentIds = null
      seenUrgentPath = ''
      return
    }
    seenUrgentIds = new Set(urgentIds)
    seenUrgentPath = ledgerPath
  }

  /** 仅将本次自身实际创建或移入紧急区的单个 ID 纳入基线，绝不顺带吞掉外部刚写入的紧急待办 */
  function recordSelfUrgent(ledgerPath: string, itemId: string): void {
    if (!seenUrgentIds || seenUrgentPath !== ledgerPath) {
      seenUrgentIds = new Set([itemId])
      recentSelfUrgentIds = [itemId]
      seenUrgentPath = ledgerPath
      return
    }
    seenUrgentIds.add(itemId)
    recentSelfUrgentIds.push(itemId)
    if (recentSelfUrgentIds.length > MAX_RECENT_SELF_IDS) {
      recentSelfUrgentIds = recentSelfUrgentIds.slice(-MAX_RECENT_SELF_IDS)
    }
  }

  function resolveUiLocale(config: PluginConfig, docStyle: DocStyle, clientLocale?: ResolvedLocale): ResolvedLocale {
    return getEffectiveLocale(config.language, clientLocale ?? (docStyle === 'zh' ? 'zh-CN' : 'en'))
  }

  async function handleUrgentNotifications(
    ledgerPath: string,
    currentUrgent: TodoItem[],
    config: PluginConfig,
    docStyle: DocStyle,
    options: { initBaseline?: boolean; checkNewUrgent?: boolean; hasError?: boolean; clientLocale?: ResolvedLocale }
  ): Promise<void> {
    if (options.initBaseline || seenUrgentIds === null || seenUrgentPath !== ledgerPath) {
      seenUrgentIds = new Set(currentUrgent.map((i) => i.id))
      seenUrgentPath = ledgerPath
      return
    }
    if (!options.checkNewUrgent || options.hasError) return

    const currentIds = new Set(currentUrgent.map((i) => i.id))
    const newlyAdded = currentUrgent.filter((i) => !seenUrgentIds!.has(i.id))
    const nextSeen = new Set<string>()
    // 保留当前仍在紧急区的旧 ID + 近期自身写入 ID，避免长期运行内存只增不减
    for (const id of seenUrgentIds) {
      if (currentIds.has(id)) nextSeen.add(id)
    }
    for (const id of recentSelfUrgentIds) {
      if (currentIds.has(id)) nextSeen.add(id)
    }

    if (config.notifyOnUrgent && newlyAdded.length > 0) {
      const isZh = resolveUiLocale(config, docStyle, options.clientLocale) === 'zh-CN'
      if (newlyAdded.length <= 2) {
        for (const item of newlyAdded) {
          let ok = true
          try {
            await orca.host.call('notifications.show', {
              title: isZh ? 'Agent Todos · 新增紧急待办' : 'Agent Todos · New Urgent Task',
              body: `${item.title}${item.source ? ` (${item.source})` : ''}`
            })
          } catch {
            ok = false
          }
          if (ok) nextSeen.add(item.id)
        }
      } else {
        // 同一批外部新增 >= 3 条紧急待办时聚合为 1 条总览通知，既不刷屏也不漏报第 3+ 条
        const preview = newlyAdded
          .slice(0, 2)
          .map((i) => i.title.slice(0, 28))
          .join(isZh ? '、' : ', ')
        const rest = newlyAdded.length - 2
        let ok = true
        try {
          await orca.host.call('notifications.show', {
            title: isZh
              ? `Agent Todos · 新增 ${newlyAdded.length} 条紧急待办`
              : `Agent Todos · ${newlyAdded.length} New Urgent Tasks`,
            body: isZh ? `${preview} 等另外 ${rest} 项` : `${preview} and ${rest} more`
          })
        } catch {
          ok = false
        }
        if (ok) {
          for (const item of newlyAdded) nextSeen.add(item.id)
        }
      }
    } else if (!config.notifyOnUrgent) {
      for (const item of newlyAdded) nextSeen.add(item.id)
    }

    seenUrgentIds = nextSeen
  }

  /** 缓存上次状态栏负载，无实质变化时跳过冗余 Host IPC */
  async function updateStatusBar(
    current: TodoBoard,
    config: PluginConfig,
    docStyle: DocStyle,
    clientLocale?: ResolvedLocale
  ): Promise<void> {
    const locale = resolveUiLocale(config, docStyle, clientLocale)
    const t = getStrings(locale)
    const urgent = current.items.filter((i) => i.section === 'urgent' && !i.checked)
    const doing = current.items.filter((i) => i.section === 'doing' && !i.checked)
    const normal = current.items.filter((i) => i.section === 'todo' && !i.checked)

    let text = t.statusClear
    let tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' = 'success'
    let icon: 'bell' | 'flag' | 'check' | 'warning' = 'check'

    if (current.error) {
      text = locale === 'zh-CN' ? '待办 异常' : 'Todos Error'
      tone = 'warning'
      icon = 'warning'
    } else if (urgent.length > 0) {
      text = t.statusSummary(urgent.length, doing.length, normal.length)
      tone = 'danger'
      icon = 'bell'
    } else if (doing.length > 0 || normal.length > 0) {
      text = t.statusSummary(0, doing.length, normal.length)
      tone = 'accent'
      icon = 'flag'
    }

    const tipLines =
      locale === 'zh-CN'
        ? [`工作待办：紧急 ${urgent.length} 条 · 进行中 ${doing.length} 条 · 普通 ${normal.length} 条`]
        : [`Agent Todos: ${urgent.length} urgent · ${doing.length} doing · ${normal.length} todo`]
    for (const item of urgent.slice(0, 3)) tipLines.push(`• [!] ${item.title}`)
    if (urgent.length === 0) {
      for (const item of [...doing, ...normal].slice(0, 3)) {
        tipLines.push(`• ${item.section === 'doing' ? '[~] ' : ''}${item.title}`)
      }
    }
    tipLines.push(locale === 'zh-CN' ? '点击打开 Agent Todos 侧栏' : 'Click to open Agent Todos sidebar')

    const payload = {
      id: STATUS_ITEM_ID,
      text,
      icon,
      tone,
      tooltip: tipLines.join('\n'),
      visible: true
    }
    const serialized = JSON.stringify(payload)
    if (serialized === lastStatusJson) return
    lastStatusJson = serialized

    await orca.host.call('statusBar.update', payload).catch(() => {
      // 发送失败时清缓存，允许下次重试
      lastStatusJson = ''
    })
  }

  return {
    resetUrgentBaseline,
    recordSelfUrgent,
    handleUrgentNotifications,
    updateStatusBar
  }
}
