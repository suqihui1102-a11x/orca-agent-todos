import type { LanguageMode, ResolvedLocale } from './protocol'

export function resolveLocale(setting: unknown, hostLocale?: string): ResolvedLocale {
  if (setting === 'en' || setting === 'zh-CN') return setting
  const raw = (hostLocale || (typeof navigator !== 'undefined' ? navigator.language : '') || 'en').toLowerCase()
  return raw.startsWith('zh') ? 'zh-CN' : 'en'
}

export interface Strings {
  appTitle: string
  loading: string
  newBtn: string
  refreshTip: string
  openFileTip: string
  settingsTip: string
  tabOpen: string
  tabUrgent: string
  tabTodo: string
  tabDone: string
  secUrgent: string
  secTodo: string
  secDone: string
  searchPlaceholder: string
  allBots: string
  unassignedBot: string
  pendingTitle: (n: number) => string
  pendingLatest: (s: string) => string
  notifyBot: (bot: string) => string
  syncing: string
  dismissPendingTip: string
  createHeading: string
  editHeading: string
  cancel: string
  titlePlaceholder: string
  optUrgent: string
  optTodo: string
  optDone: string
  botNone: string
  botSuggestPrefix: string
  sourcePlaceholder: string
  detailPlaceholder: string
  notePlaceholder: string
  linkLabelPlaceholder: string
  linkUrlPlaceholder: string
  notifyAfterCreate: (bot: string) => string
  shortcutHint: string
  addSubmit: string
  saveSubmit: string
  editBtn: string
  markUrgent: string
  demoteTodo: string
  sendToAgent: string
  confirmDelete: string
  deleteTip: string
  notePrefix: string
  sendTargetLabel: string
  presetCheck: string
  presetCheckText: string
  presetDelegate: (bot: string) => string
  presetDelegateText: (bot: string) => string
  presetDraft: string
  presetDraftText: string
  dispatchPlaceholder: string
  dispatchVia: (bot: string) => string
  collapse: string
  sending: string
  sendBtn: (bot: string) => string
  emptyFilterTitle: string
  emptyFilterSub: string
  emptyDoneTitle: string
  emptyAllClearTitle: string
  emptyAllClearSub: string
  undo: string
  toastCompleted: (t: string) => string
  toastReopened: (t: string) => string
  toastSaved: string
  toastDeleted: string
  toastUrgent: string
  toastTodo: string
  toastNeedTitle: string
  toastSynced: (bot: string) => string
  toastSettingsSaved: string
  settingsTitle: string
  settingsPathLabel: string
  settingsPathHint: string
  settingsBotLabel: string
  settingsBotAuto: string
  settingsLangLabel: string
  settingsPollLabel: string
  settingsNotifyLabel: string
  settingsSave: string
  noBotsHint: string
  unverifiedBotTag: string
  moreBotsPlaceholder: string
  showMore: (rem: number) => string
  truncatedHint: (shown: number, total: number) => string
  conflictHint: string
  crossLedgerConflictHint: string
  openExternalBlocked: string
  conflictReloadLatest: string
  conflictOverwriteAnyway: string
  legacyPendingHint: (n: number) => string
  legacyAdoptBtn: string
  legacyDismissBtn: string
  statusClear: string
  statusUrgentAndTodo: (u: number, t: number) => string
  statusUrgentOnly: (u: number) => string
  statusTodoOnly: (t: number) => string
}

const ZH: Strings = {
  appTitle: '工作待办',
  loading: '正在加载待办台账…',
  newBtn: '新建',
  refreshTip: '重新读取 TODO 文件',
  openFileTip: '在编辑器中打开 Markdown 原文',
  settingsTip: '配置 TODO 路径与默认 Bot',
  tabOpen: '全部未结',
  tabUrgent: '紧急',
  tabTodo: '待办',
  tabDone: '已结项',
  secUrgent: '需立即回复 / 拍板',
  secTodo: '待办与建议委派',
  secDone: '近期已结项 / 已忽略',
  searchPlaceholder: '搜标题、来源、详情、备注…',
  allBots: '全部 Bot',
  unassignedBot: '未指派',
  pendingTitle: (n) => `你有 ${n} 条编辑已落盘 TODO.md`,
  pendingLatest: (s) => `最新：${s}`,
  notifyBot: (bot) => `通知 ${bot}`,
  syncing: '同步中…',
  dismissPendingTip: '仅保留文件同步，暂不主动唤醒 Bot',
  createHeading: '新建待办',
  editHeading: '编辑待办与备注',
  cancel: '取消',
  titlePlaceholder: '待办标题（必填）',
  optUrgent: '🔴 需立即回复 / 拍板',
  optTodo: '🟡 待办与建议委派',
  optDone: '🟢 近期已结项',
  botNone: '建议 Bot：不指定',
  botSuggestPrefix: '建议交 ',
  sourcePlaceholder: '来源群 / 发起人（可选）',
  detailPlaceholder: '详细说明 / 关键上下文（可选）',
  notePlaceholder: '📝 备注（写入 Markdown，Agent 下轮巡视必读）',
  linkLabelPlaceholder: '链接名',
  linkUrlPlaceholder: 'https://...（可选原消息或文档链接）',
  notifyAfterCreate: (bot) => `保存后立即通知 ${bot}`,
  shortcutHint: '⌘+Enter 快速保存',
  addSubmit: '添加待办',
  saveSubmit: '保存修改',
  editBtn: '编辑/备注',
  markUrgent: '↑ 标紧急',
  demoteTodo: '↓ 降待办',
  sendToAgent: '发给 Agent',
  confirmDelete: '确认删除',
  deleteTip: '删除这条待办',
  notePrefix: '📝 备注：',
  sendTargetLabel: '发送给：',
  presetCheck: '核查进展',
  presetCheckText: '请只读核查这条待办的最新进展，告诉我目前是否已解决以及还缺什么。',
  presetDelegate: (bot) => `转交 ${bot}`,
  presetDelegateText: (bot) => `请把这条待办整理好上下文转交给 ${bot} 跟进排查并给出结论。`,
  presetDraft: '起草回复',
  presetDraftText: '请结合这条待办和原消息上下文，帮我起草一句简洁回复（先给我看，不要外发）。',
  dispatchPlaceholder: '输入要给 Agent 的指令…',
  dispatchVia: (bot) => `通过 orca orchestration 直达 bot:${bot}`,
  collapse: '收起',
  sending: '发送中…',
  sendBtn: (bot) => `发给 ${bot}`,
  emptyFilterTitle: '没有匹配的待办项',
  emptyFilterSub: '试试清空搜索词或切换 Bot 筛选',
  emptyDoneTitle: '暂无已结项记录',
  emptyAllClearTitle: '当前无未处理待办 🎉',
  emptyAllClearSub: '点右上角「新建」添加待办，或等待你的 Orca Bot 自动写入 TODO 文件',
  undo: '撤销',
  toastCompleted: (t) => `已完成「${t}」`,
  toastReopened: (t) => `已重新打开「${t}」`,
  toastSaved: '已保存到 TODO.md',
  toastDeleted: '已删除并更新 TODO.md',
  toastUrgent: '已移至🔴紧急',
  toastTodo: '已移至🟡待办',
  toastNeedTitle: '请先填写待办标题',
  toastSynced: (bot) => `✓ 已同步通知 ${bot}`,
  toastSettingsSaved: '✓ 配置已保存并重载台账',
  settingsTitle: '插件配置',
  settingsPathLabel: 'TODO Markdown 路径（支持 ~）',
  settingsPathHint: '留空默认 ~/orca/TODO.md；文件不存在时新增待办会自动创建。',
  settingsBotLabel: '默认协作 Bot',
  settingsBotAuto: '自动检测（优先 secretary 或首个 Bot）',
  settingsLangLabel: '界面语言',
  settingsPollLabel: '兜底轮询间隔（秒）',
  settingsNotifyLabel: '外部新增紧急待办时弹窗提醒',
  settingsSave: '保存配置',
  noBotsHint: '未检测到本机 Orca Bot，请先在 Orca 中创建 Bot。',
  unverifiedBotTag: '未在 Orca 中找到该建议 Bot',
  moreBotsPlaceholder: '更多 Bot…',
  showMore: (rem) => `展开其余 ${rem} 条`,
  truncatedHint: (shown, total) => `台账共 ${total} 条，当前已加载前 ${shown} 条（超出 IPC 传输预算部分已折叠）`,
  conflictHint: '该条目已被外部更新或删除，面板已刷新最新内容，请确认后再操作。',
  crossLedgerConflictHint: '当前台账已切换，原草稿/操作来自旧台账，已阻止跨文件写入。',
  openExternalBlocked: '外部链接未打开（已取消或宿主不可用）',
  conflictReloadLatest: '加载最新版本',
  conflictOverwriteAnyway: '保留草稿并强行覆盖',
  legacyPendingHint: (n) => `检测到升级前遗留的 ${n} 条未同步编辑（未自动归属当前台账）。`,
  legacyAdoptBtn: '归入当前台账',
  legacyDismissBtn: '忽略清理',
  statusClear: '待办 清零',
  statusUrgentAndTodo: (u, t) => `待办 ${u}急·${t}`,
  statusUrgentOnly: (u) => `待办 ${u}急`,
  statusTodoOnly: (t) => `待办 ${t}`
}

const EN: Strings = {
  appTitle: 'Agent Todos',
  loading: 'Loading TODO board…',
  newBtn: 'New',
  refreshTip: 'Reload TODO file',
  openFileTip: 'Open Markdown file in editor',
  settingsTip: 'Configure TODO path & default bot',
  tabOpen: 'Open',
  tabUrgent: 'Urgent',
  tabTodo: 'Todo',
  tabDone: 'Done',
  secUrgent: 'Urgent / Needs Reply',
  secTodo: 'Todo & Suggested Handoffs',
  secDone: 'Completed / Dismissed',
  searchPlaceholder: 'Search title, source, details, notes…',
  allBots: 'All bots',
  unassignedBot: 'Unassigned',
  pendingTitle: (n) => `${n} edit${n > 1 ? 's' : ''} saved to TODO.md`,
  pendingLatest: (s) => `Latest: ${s}`,
  notifyBot: (bot) => `Notify ${bot}`,
  syncing: 'Syncing…',
  dismissPendingTip: 'Keep file sync only without waking the bot',
  createHeading: 'New Todo',
  editHeading: 'Edit Todo & Note',
  cancel: 'Cancel',
  titlePlaceholder: 'Task title (required)',
  optUrgent: '🔴 Urgent / Needs Reply',
  optTodo: '🟡 Todo / Handoff',
  optDone: '🟢 Done',
  botNone: 'Suggested bot: None',
  botSuggestPrefix: 'Suggest ',
  sourcePlaceholder: 'Source channel / sender (optional)',
  detailPlaceholder: 'Details & context (optional)',
  notePlaceholder: '📝 Owner note (saved in Markdown for your bot to read)',
  linkLabelPlaceholder: 'Link label',
  linkUrlPlaceholder: 'https://... (optional source link)',
  notifyAfterCreate: (bot) => `Notify ${bot} immediately`,
  shortcutHint: '⌘+Enter to save',
  addSubmit: 'Add Todo',
  saveSubmit: 'Save',
  editBtn: 'Edit / Note',
  markUrgent: '↑ Urgent',
  demoteTodo: '↓ Todo',
  sendToAgent: 'Send to Bot',
  confirmDelete: 'Confirm Delete',
  deleteTip: 'Delete this item',
  notePrefix: '📝 Note: ',
  sendTargetLabel: 'Send to:',
  presetCheck: 'Check status',
  presetCheckText: 'Please check the latest status of this item (read-only) and summarize what is still pending.',
  presetDelegate: (bot) => `Handoff to ${bot}`,
  presetDelegateText: (bot) => `Please gather context for this item and hand it off to ${bot} for investigation.`,
  presetDraft: 'Draft reply',
  presetDraftText: 'Based on this item and its source context, draft a concise reply for me to review (do not send externally).',
  dispatchPlaceholder: 'Write an instruction for the bot…',
  dispatchVia: (bot) => `Delivered via orca orchestration to bot:${bot}`,
  collapse: 'Close',
  sending: 'Sending…',
  sendBtn: (bot) => `Send to ${bot}`,
  emptyFilterTitle: 'No matching todos',
  emptyFilterSub: 'Try clearing the search query or bot filter',
  emptyDoneTitle: 'No completed items yet',
  emptyAllClearTitle: 'All clear 🎉',
  emptyAllClearSub: 'Click "New" above to add a task, or let your Orca bot update your TODO file.',
  undo: 'Undo',
  toastCompleted: (t) => `Completed "${t}"`,
  toastReopened: (t) => `Reopened "${t}"`,
  toastSaved: 'Saved to TODO.md',
  toastDeleted: 'Deleted and updated TODO.md',
  toastUrgent: 'Moved to 🔴 Urgent',
  toastTodo: 'Moved to 🟡 Todo',
  toastNeedTitle: 'Please enter a title first',
  toastSynced: (bot) => `✓ Synced edits to ${bot}`,
  toastSettingsSaved: '✓ Settings saved & reloaded',
  settingsTitle: 'Plugin Settings',
  settingsPathLabel: 'TODO Markdown Path (~ supported)',
  settingsPathHint: 'Defaults to ~/orca/TODO.md. Created automatically when you add a todo.',
  settingsBotLabel: 'Default Bot',
  settingsBotAuto: 'Auto-detect (secretary or first bot)',
  settingsLangLabel: 'Language',
  settingsPollLabel: 'Backup Poll (sec)',
  settingsNotifyLabel: 'Desktop notification on new Urgent todos',
  settingsSave: 'Save Settings',
  noBotsHint: 'No local Orca bots found. Create a bot in Orca first.',
  unverifiedBotTag: 'Suggested bot not found in Orca',
  moreBotsPlaceholder: 'More bots…',
  showMore: (rem) => `Show ${rem} more items`,
  truncatedHint: (shown, total) => `Showing first ${shown} of ${total} items (capped to fit Orca IPC limit)`,
  conflictHint: 'This item was modified or deleted externally. The board has been refreshed—please review and retry.',
  crossLedgerConflictHint: 'Active TODO ledger switched; blocked action from previous ledger.',
  openExternalBlocked: 'External link was not opened (cancelled or unavailable)',
  conflictReloadLatest: 'Load latest',
  conflictOverwriteAnyway: 'Keep draft & overwrite',
  legacyPendingHint: (n) => `Found ${n} unsynced v0.1 edit(s) from before upgrade (not auto-assigned).`,
  legacyAdoptBtn: 'Attach to this ledger',
  legacyDismissBtn: 'Dismiss',
  statusClear: 'Todos Clear',
  statusUrgentAndTodo: (u, t) => `Todos ${u}! · ${t}`,
  statusUrgentOnly: (u) => `Todos ${u}!`,
  statusTodoOnly: (t) => `Todos ${t}`
}

export function getStrings(locale: ResolvedLocale): Strings {
  return locale === 'zh-CN' ? ZH : EN
}

export function getEffectiveLocale(mode: LanguageMode, hostLocale?: string): ResolvedLocale {
  return resolveLocale(mode, hostLocale)
}
