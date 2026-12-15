import type { OrcaWorkerApi } from 'orca/worker'
import { getEffectiveLocale, getStrings } from '../i18n'
import type { DocStyle } from '../parser'
import type { PluginConfig, TodoBoard, TodoItem } from '../protocol'

const STATUS_ITEM_ID = 'todos-badge'

export function createStatusService(orca: OrcaWorkerApi) {
  let lastStatusJson = ''
  let seenUrgentIds: Set<string> | null = null
  let seenUrgentPath = ''

  function resetUrgentBaseline(ledgerPath?: string, urgentIds?: string[]): void {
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
      seenUrgentPath = ledgerPath
      return
    }
    seenUrgentIds.add(itemId)
  }

  async function handleUrgentNotifications(
    ledgerPath: string,
    currentUrgent: TodoItem[],
    config: PluginConfig,
    docStyle: DocStyle,
    options: { initBaseline?: boolean; checkNewUrgent?: boolean; hasError?: boolean }
  ): Promise<void> {
    if (options.initBaseline || seenUrgentIds === null || seenUrgentPath !== ledgerPath) {
      seenUrgentIds = new Set(currentUrgent.map((i) => i.id))
      seenUrgentPath = ledgerPath
      return
    }
    if (!options.checkNewUrgent || options.hasError) return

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
    for (const item of currentUrgent) seenUrgentIds.add(item.id)
  }

  /** 缓存上次状态栏负载，无实质变化时跳过冗余 Host IPC */
  async function updateStatusBar(current: TodoBoard, config: PluginConfig, docStyle: DocStyle): Promise<void> {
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
