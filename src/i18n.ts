import type { AgentAccess, DispatchIntent, LanguageMode, ResolvedLocale } from './protocol'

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
  searchToggleTip: string
  moreMenuTip: string
  quickCaptureToggle: string
  tabOpen: string
  tabUrgent: string
  tabDoing: string
  tabTodo: string
  tabDone: string
  secUrgent: string
  secDoing: string
  secTodo: string
  secDone: string
  sectionCollapsedHint: string
  collapseSectionTip: string
  expandSectionTip: string
  searchPlaceholder: string
  allBots: string
  unassignedBot: string
  chipAll: (n: number) => string
  chipUrgent: (n: number) => string
  chipPromised: (n: number) => string
  triageEnter: (n: number) => string
  triageExit: string
  triageSkip: string
  triageInboxZeroTitle: string
  triageInboxZeroSub: string
  quickCapturePlaceholder: string
  quickUrgentTag: string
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
  optDoing: string
  optTodo: string
  optDone: string
  botNone: string
  botSuggestPrefix: string
  sourcePlaceholder: string
  detailPlaceholder: string
  notePlaceholder: string
  inlineNotePlaceholder: string
  linkLabelPlaceholder: string
  linkUrlPlaceholder: string
  addDetailsToggle: string
  hideDetailsToggle: string
  notifyAfterCreate: (bot: string) => string
  shortcutHint: string
  addSubmit: string
  saveSubmit: string
  editBtn: string
  markUrgent: string
  demoteTodo: string
  markDoing: string
  unmarkDoing: string
  sendToAgent: string
  openChatShort: string
  openChatLabel: (bot: string) => string
  openChatTip: (bot: string, bound: boolean) => string
  openSavedChatBtn: string
  openingChat: string
  confirmDelete: string
  deleteBtn: string
  deleteTip: string
  moreActionsTip: string
  notePrefix: string
  hasNoteTag: string
  unsaved: string
  noteDraft: string
  draftNotSent: string
  suggestBadge: (bot: string) => string
  sendTargetLabel: string
  quickPickBot: (bot: string) => string
  suggestedBotLabel: string
  presetCheck: string
  presetCheckText: string
  presetDirectFollowup: string
  presetDirectFollowupText: string
  presetDraft: string
  presetDraftText: string
  intentBoundary: (intent: DispatchIntent) => string
  targetChangedHint: (bot: string) => string
  dispatchPlaceholder: string
  dispatchVia: (bot: string) => string
  dispatchRouteLabel: string
  dispatchIntentLabel: string
  chatModeReuse: string
  chatModeNew: string
  relatedTitle: string
  relatedRefresh: string
  relatedUnavailable: string
  relatedPartial: string
  routeUnavailable: string
  openItem: string
  continueItem: (n: number) => string
  itemStatuses: Record<string, string>
  sentAt: (bot: string, time: string) => string
  dispatchAutoDoingLabel: string
  collapse: string
  expand: string
  sending: string
  sendBtn: (bot: string) => string
  emptyFilterTitle: string
  emptyFilterSub: string
  emptyDoneTitle: string
  emptyAllClearTitle: string
  emptyAllClearSub: string
  jumpToDoneMatches: (n: number) => string
  searchTruncatedScope: (shown: number, total: number) => string
  undo: string
  toastCompleted: (t: string) => string
  toastReopened: (t: string) => string
  toastSaved: string
  toastNoteSaved: string
  toastSavedNotifyFailed: (msg: string) => string
  toastDeleted: string
  toastUrgent: string
  toastDoing: string
  toastTodo: string
  toastNeedTitle: string
  toastInvalidUrl: string
  toastSynced: (bot: string) => string
  toastSettingsSaved: string
  settingsTitle: string
  settingsGroupFile: string
  settingsGroupAgent: string
  settingsGroupUi: string
  settingsPathLabel: string
  settingsPathHint: string
  settingsBotLabel: string
  settingsBotAuto: string
  settingsLangLabel: string
  pendingOverflow: string
  settingsAccessLabel: string
  settingsAccessModes: Record<AgentAccess, string>
  settingsPollLabel: string
  settingsNotifyLabel: string
  settingsInboxAutoLabel: string
  settingsInboxAutoHint: string
  settingsSave: string
  inboxCompleteBtn: string
  inboxStatusLabel: (bot: string, num: number, statusText: string) => string
  inboxMoreCount: (extra: number) => string
  inboxSummaryPrefix: string
  toastInboxCompleted: (bot: string, num: number) => string
  toastInboxAutoCompleted: (bot: string, num: number) => string
  toastInboxAutoCompletedBatch: (count: number) => string
  openSummarySubtitle: (open: number, updated: string) => string
  noBotsHint: string
  unverifiedBotTag: string
  moreBotsPlaceholder: string
  showMore: (rem: number) => string
  truncatedHint: (shown: number, total: number) => string
  truncatedMetaHint: string
  conflictHint: string
  crossLedgerConflictHint: string
  openExternalBlocked: string
  conflictReloadLatest: string
  conflictOverwriteAnyway: string
  legacyPendingHint: (n: number) => string
  legacyAdoptBtn: string
  legacyDismissBtn: string
  dockHints: { expand: string; done: string; reopen: string; priority: string; doing: string; chat: string; idle: string }
  statusClear: string
  statusSummary: (u: number, d: number, t: number) => string
}

const ZH: Strings = {
  appTitle: '工作待办',
  loading: '正在加载待办…',
  newBtn: '新建',
  refreshTip: '刷新列表',
  openFileTip: '打开 Markdown 源文件',
  settingsTip: '设置',
  searchToggleTip: '搜索与筛选 (/)',
  moreMenuTip: '更多工具',
  quickCaptureToggle: '顶部速记栏',
  tabOpen: '待处理',
  tabUrgent: '紧急',
  tabDoing: '进行中',
  tabTodo: '待安排',
  tabDone: '已完成',
  secUrgent: '需立即处理',
  secDoing: '推进中',
  secTodo: '待安排',
  secDone: '已结项',
  sectionCollapsedHint: '已收起',
  collapseSectionTip: '点击收起该分组',
  expandSectionTip: '点击展开该分组',
  searchPlaceholder: '搜标题、来源、详情、备注… (/)',
  allBots: '全部 Bot',
  unassignedBot: '未指定',
  chipAll: (n) => `全部 ${n}`,
  chipUrgent: (n) => `仅紧急 ${n}`,
  chipPromised: (n) => `已承诺 / 催办 ${n}`,
  triageEnter: (n) => `专注清零 (${n})`,
  triageExit: '退出专注',
  triageSkip: '暂不动，下一条 →',
  triageInboxZeroTitle: 'Inbox Zero · 全部清零',
  triageInboxZeroSub: '当前所有未完成事项均已处理完毕，安心继续工作。',
  quickCapturePlaceholder: '快速记一条… 支持 !紧急 和 @bot，回车保存',
  quickUrgentTag: '紧急',
  pendingTitle: (n) => `已保存 ${n} 项更改 · 尚未通知秘书`,
  pendingLatest: (s) => `最新：${s}`,
  notifyBot: (bot) => `通知 ${bot}`,
  syncing: '同步中…',
  dismissPendingTip: '清除本批提醒，保留本地待办',
  createHeading: '新建待办',
  editHeading: '编辑待办',
  cancel: '取消',
  titlePlaceholder: '输入待办标题…（回车直接保存）',
  optUrgent: '紧急处理',
  optDoing: '进行中',
  optTodo: '普通待办',
  optDone: '已结项',
  botNone: '建议处理人：不指定',
  botSuggestPrefix: '建议 ',
  sourcePlaceholder: '来源群 / 发起人（可选）',
  detailPlaceholder: '关键上下文或说明（支持 **粗体** 和 `代码`）',
  notePlaceholder: '我的备注（写入 TODO.md 供 Agent 参考）',
  inlineNotePlaceholder: '原位写一句备注，回车保存给 Agent 看…',
  linkLabelPlaceholder: '链接名',
  linkUrlPlaceholder: 'https://...（独立附件链接，非空时保存前校验）',
  addDetailsToggle: '+ 添加详情',
  hideDetailsToggle: '收起详情',
  notifyAfterCreate: (bot) => `保存后通知 ${bot}`,
  shortcutHint: '⌘+Enter 保存',
  addSubmit: '保存',
  saveSubmit: '保存修改',
  editBtn: '编辑',
  markUrgent: '标为紧急',
  demoteTodo: '取消紧急',
  markDoing: '标为进行中',
  unmarkDoing: '移回普通',
  sendToAgent: '交给 Agent',
  openChatShort: '对话',
  openChatLabel: (bot) => `打开 ${bot} 对话`,
  openChatTip: (bot, bound) => (bound ? `跳转到 ${bot} 关联对话` : `查找并跳转到 ${bot} 对应对话`),
  openSavedChatBtn: '打开会话',
  openingChat: '跳转中…',
  confirmDelete: '确认删除',
  deleteBtn: '删除',
  deleteTip: '删除这条待办',
  moreActionsTip: '更多操作',
  notePrefix: '备注：',
  hasNoteTag: '有备注',
  unsaved: '未保存',
  noteDraft: '备注草稿',
  draftNotSent: '备注草稿尚未保存，不会随派发发送。',
  suggestBadge: (bot) => `建议 ${bot}`,
  sendTargetLabel: '接收人',
  quickPickBot: (bot) => `直选 ${bot}`,
  suggestedBotLabel: '建议处理人',
  presetCheck: '核查进展',
  presetCheckText: '请只读核查这条待办的最新进展，告诉我目前是否已解决以及还缺什么。',
  presetDirectFollowup: '跟进处理',
  presetDirectFollowupText: '请直接跟进排查这条待办，完成后给我核心结论和下一步建议。',
  presetDraft: '起草回复',
  presetDraftText: '请结合这条待办和原消息上下文，帮我起草一句简洁回复供我确认，不要直接外发。',
  intentBoundary: (intent) => {
    if (intent === 'check') return '只读核查 · 不修改待办、不外发消息'
    if (intent === 'draft') return '仅起草回复 · 不外发、不修改待办'
    if (intent === 'delegate') return '明确授权跟进 · 按目标 Bot 职责推进'
    return '自定义指令 · 不隐式附加回写要求'
  },
  targetChangedHint: (bot) => `已切换接收人为 ${bot}，保留了你的手写指令，发送前请确认。`,
  dispatchPlaceholder: '写给 Agent 的指令…',
  dispatchVia: (bot) => `直达 bot:${bot}`,
  dispatchRouteLabel: '会话方式',
  dispatchIntentLabel: '执行意图',
  chatModeReuse: '续用上次会话',
  chatModeNew: '派发新子项',
  relatedTitle: '关联任务',
  relatedRefresh: '刷新关联任务',
  relatedUnavailable: '关联状态未知',
  relatedPartial: '结果不完整，其他关联状态未知',
  routeUnavailable: '会话或任务不可用，请刷新或派发新子项。',
  openItem: '打开',
  continueItem: (n) => `继续 #${n}`,
  itemStatuses: { working: '进行中', 'in-progress': '进行中', 'needs-you': '待验收', waiting: '等待中', planned: '计划中', done: '已完成', canceled: '已取消', closed: '已关闭' },
  sentAt: (bot, time) => `已交 ${bot} · ${time}`,
  dispatchAutoDoingLabel: '发送后移入「进行中」',
  collapse: '收起',
  expand: '展开',
  sending: '发送中…',
  sendBtn: (bot) => `发给 ${bot}`,
  emptyFilterTitle: '当前分区没有匹配项',
  emptyFilterSub: '试试清空搜索词或切换筛选',
  emptyDoneTitle: '暂无已结项记录',
  emptyAllClearTitle: '当前全部清零',
  emptyAllClearSub: '在上方快速录入，或等待你的 Orca Bot 自动同步待办',
  jumpToDoneMatches: (n) => `查看已结项中的 ${n} 条结果 →`,
  searchTruncatedScope: (shown, total) => `搜索范围仅限已加载的前 ${shown}/${total} 条`,
  undo: '撤销',
  toastCompleted: (t) => `已结项「${t}」`,
  toastReopened: (t) => `已恢复「${t}」`,
  toastSaved: '已保存',
  toastNoteSaved: '备注已保存',
  toastSavedNotifyFailed: (msg) => `已保存到本地，但通知失败：${msg}`,
  toastDeleted: '已删除',
  toastUrgent: '已标为紧急',
  toastDoing: '已移入进行中',
  toastTodo: '已移至普通待办',
  toastNeedTitle: '请先填写待办标题',
  toastInvalidUrl: '链接格式无效：须以 http:// 或 https:// 开头且不含空格',
  toastSynced: (bot) => `✓ 已通知 ${bot}`,
  toastSettingsSaved: '✓ 设置已保存',
  settingsTitle: '设置',
  settingsGroupFile: '文件与同步',
  settingsGroupAgent: 'Agent 协作',
  settingsGroupUi: '界面',
  settingsPathLabel: 'TODO Markdown 路径（支持 ~）',
  settingsPathHint: '默认 ~/orca/TODO.md；文件不存在时新增待办会自动创建。',
  settingsBotLabel: '默认协作 Bot',
  settingsBotAuto: '自动检测（优先 secretary 或首个 Bot）',
  settingsLangLabel: '界面语言',
  pendingOverflow: '较早的编辑已截断，通知时会提示 Bot 按需查阅原文件。',
  settingsAccessLabel: '本机 Agent 访问权限（MCP）',
  settingsAccessModes: { 'read-write': '读写', read: '只读', off: '关闭' },
  settingsPollLabel: '后台检查间隔（秒）',
  settingsNotifyLabel: '外部新增紧急待办时弹窗提醒',
  settingsInboxAutoLabel: 'Bot Inbox 全单完成后自动结项',
  settingsInboxAutoHint: '关闭时卡片浮出「一键结项」按钮；开启后自动勾选并支持 4 秒撤销',
  settingsSave: '保存设置',
  inboxCompleteBtn: '一键结项',
  inboxStatusLabel: (bot, num, statusText) => `${bot} #${num} ${statusText}`,
  inboxMoreCount: (extra) => `+${extra}`,
  inboxSummaryPrefix: 'Bot Inbox 进展：',
  toastInboxCompleted: (bot, num) => `✓ 已随 ${bot} #${num} 结项`,
  toastInboxAutoCompleted: (bot, num) => `✓ 已随 ${bot} #${num} 自动结项`,
  toastInboxAutoCompletedBatch: (count) => `✓ 已随 Bot Inbox 自动结项 ${count} 项`,
  openSummarySubtitle: (open, updated) => `${open} 项待处理 · ${updated}`,
  noBotsHint: '未检测到本机 Orca Bot，请先在 Orca 中创建 Bot。',
  unverifiedBotTag: '未在 Orca 中找到该 Bot',
  moreBotsPlaceholder: '更多 Bot…',
  showMore: (rem) => `加载其余 ${rem} 条`,
  truncatedHint: (shown, total) => `已显示前 ${shown} 条，共 ${total} 条 · 可点右上角打开源文件查看全部`,
  truncatedMetaHint: '当前台账元数据超出传输上限，已暂停直接派发与同步，请刷新或打开源文件。',
  conflictHint: '该条目已被外部更新或删除，面板已刷新最新内容，请确认后再操作。',
  crossLedgerConflictHint: '当前台账已切换，原草稿/操作来自旧文件，已阻止跨文件写入。',
  openExternalBlocked: '外部链接未打开（已取消或宿主不可用）',
  conflictReloadLatest: '加载最新版本',
  conflictOverwriteAnyway: '保留草稿并覆盖',
  legacyPendingHint: (n) => `检测到旧版遗留的 ${n} 条未同步编辑（未自动归属当前台账）。`,
  legacyAdoptBtn: '归入当前台账',
  legacyDismissBtn: '忽略',
  dockHints: {
    expand: '展开',
    done: '结项',
    reopen: '恢复',
    priority: '紧急',
    doing: '进行中',
    chat: '对话',
    idle: 'J/K 移动 · ↵ 展开 · A 委派 · G 对话 · I 进行中 · X 结项'
  },
  statusClear: '待办已清空',
  statusSummary: (u, d, t) => {
    const parts: string[] = []
    if (u > 0) parts.push(`紧急 ${u}`)
    if (d > 0) parts.push(`进行中 ${d}`)
    if (t > 0) parts.push(`普通 ${t}`)
    return parts.join(' · ') || '待办已清空'
  }
}

const EN: Strings = {
  appTitle: 'Agent Todos',
  loading: 'Loading todos…',
  newBtn: 'New',
  refreshTip: 'Reload TODO file',
  openFileTip: 'Open Markdown source file',
  settingsTip: 'Settings',
  searchToggleTip: 'Search & Filter (/)',
  moreMenuTip: 'More tools',
  quickCaptureToggle: 'Quick capture bar',
  tabOpen: 'Open',
  tabUrgent: 'Urgent',
  tabDoing: 'Doing',
  tabTodo: 'Later',
  tabDone: 'Done',
  secUrgent: 'Urgent',
  secDoing: 'In Progress',
  secTodo: 'Normal',
  secDone: 'Done',
  sectionCollapsedHint: 'Collapsed',
  collapseSectionTip: 'Collapse section',
  expandSectionTip: 'Expand section',
  searchPlaceholder: 'Search title, source, details, notes… (/)',
  allBots: 'All bots',
  unassignedBot: 'Unassigned',
  chipAll: (n) => `All ${n}`,
  chipUrgent: (n) => `Urgent ${n}`,
  chipPromised: (n) => `Promised ${n}`,
  triageEnter: (n) => `Focus (${n})`,
  triageExit: 'Exit Focus',
  triageSkip: 'Skip for now →',
  triageInboxZeroTitle: 'Inbox Zero · All Clear',
  triageInboxZeroSub: 'Every open task has been triaged. Enjoy your deep work.',
  quickCapturePlaceholder: 'Quick add… use !urgent or @bot, press Enter',
  quickUrgentTag: 'Urgent',
  pendingTitle: (n) => `${n} local edit${n > 1 ? 's' : ''} saved · not synced yet`,
  pendingLatest: (s) => `Latest: ${s}`,
  notifyBot: (bot) => `Notify ${bot}`,
  syncing: 'Syncing…',
  dismissPendingTip: 'Clear these reminders and keep local tasks',
  createHeading: 'New Todo',
  editHeading: 'Edit Todo',
  cancel: 'Cancel',
  titlePlaceholder: 'Add a task… (Enter to save)',
  optUrgent: 'Urgent',
  optDoing: 'In Progress',
  optTodo: 'Normal',
  optDone: 'Done',
  botNone: 'Suggested bot: None',
  botSuggestPrefix: 'Suggest ',
  sourcePlaceholder: 'Source channel / sender (optional)',
  detailPlaceholder: 'Details & context (supports **bold** and `code`)',
  notePlaceholder: 'Your note (saved in TODO.md for agents)',
  inlineNotePlaceholder: 'Add a quick note inline, press Enter to save…',
  linkLabelPlaceholder: 'Link label',
  linkUrlPlaceholder: 'https://... (attachment link, validated before save)',
  addDetailsToggle: '+ Add details',
  hideDetailsToggle: 'Hide details',
  notifyAfterCreate: (bot) => `Notify ${bot} after saving`,
  shortcutHint: '⌘+Enter to save',
  addSubmit: 'Save',
  saveSubmit: 'Save',
  editBtn: 'Edit',
  markUrgent: 'Mark Urgent',
  demoteTodo: 'Remove Urgent',
  markDoing: 'In Progress',
  unmarkDoing: 'Back to Normal',
  sendToAgent: 'Send to Agent',
  openChatShort: 'Chat',
  openChatLabel: (bot) => `Open ${bot} chat`,
  openChatTip: (bot, bound) => (bound ? `Jump to linked ${bot} chat` : `Find & open ${bot} chat`),
  openSavedChatBtn: 'Open chat',
  openingChat: 'Opening…',
  confirmDelete: 'Confirm Delete',
  deleteBtn: 'Delete',
  deleteTip: 'Delete this item',
  moreActionsTip: 'More actions',
  notePrefix: 'Note: ',
  hasNoteTag: 'Note',
  unsaved: 'Unsaved',
  noteDraft: 'Note draft',
  draftNotSent: 'This unsaved note will not be sent with the task.',
  suggestBadge: (bot) => `Suggest ${bot}`,
  sendTargetLabel: 'Recipient',
  quickPickBot: (bot) => `Pick ${bot}`,
  suggestedBotLabel: 'Suggested',
  presetCheck: 'Check status',
  presetCheckText: 'Please check the latest status of this item (read-only) and summarize what is still pending.',
  presetDirectFollowup: 'Follow up',
  presetDirectFollowupText: 'Please investigate and follow up on this task directly, then share key findings and next steps.',
  presetDraft: 'Draft reply',
  presetDraftText: 'Based on this item and its source context, draft a concise reply for me to review (do not send externally).',
  intentBoundary: (intent) => {
    if (intent === 'check') return 'Read-only check · no file edits or external messages'
    if (intent === 'draft') return 'Draft only · no external send or file edits'
    if (intent === 'delegate') return 'Authorized follow-up within instruction scope'
    return 'Custom instruction · no implicit write-back appended'
  },
  targetChangedHint: (bot) => `Switched recipient to ${bot}. Your custom instruction was preserved—please review before sending.`,
  dispatchPlaceholder: 'Write an instruction for the agent…',
  dispatchVia: (bot) => `Direct to bot:${bot}`,
  dispatchRouteLabel: 'Session',
  dispatchIntentLabel: 'Intent',
  chatModeReuse: 'Continue last chat',
  chatModeNew: 'New sub-task',
  relatedTitle: 'Related Items',
  relatedRefresh: 'Refresh related items',
  relatedUnavailable: 'Status unavailable',
  relatedPartial: 'Partial list. Other statuses unavailable.',
  routeUnavailable: 'Item or chat unavailable. Refresh or start a new sub-task.',
  openItem: 'Open',
  continueItem: (n) => `Continue #${n}`,
  itemStatuses: { working: 'In progress', 'in-progress': 'In progress', 'needs-you': 'Needs review', waiting: 'Waiting', planned: 'Planned', done: 'Done', canceled: 'Canceled', closed: 'Closed' },
  sentAt: (bot, time) => `Sent to ${bot} · ${time}`,
  dispatchAutoDoingLabel: 'Move to In Progress after sending',
  collapse: 'Close',
  expand: 'Expand',
  sending: 'Sending…',
  sendBtn: (bot) => `Send to ${bot}`,
  emptyFilterTitle: 'No matches in this tab',
  emptyFilterSub: 'Try clearing the search query or switching tabs',
  emptyDoneTitle: 'No completed items yet',
  emptyAllClearTitle: 'All clear',
  emptyAllClearSub: 'Use Quick Add above, or let your Orca bot sync tasks automatically.',
  jumpToDoneMatches: (n) => `View ${n} match${n > 1 ? 'es' : ''} in Done →`,
  searchTruncatedScope: (shown, total) => `Searching first ${shown}/${total} loaded items only`,
  undo: 'Undo',
  toastCompleted: (t) => `Completed "${t}"`,
  toastReopened: (t) => `Reopened "${t}"`,
  toastSaved: 'Saved',
  toastNoteSaved: 'Note saved',
  toastSavedNotifyFailed: (msg) => `Saved locally, but notify failed: ${msg}`,
  toastDeleted: 'Deleted',
  toastUrgent: 'Marked Urgent',
  toastDoing: 'Moved to In Progress',
  toastTodo: 'Moved to Normal',
  toastNeedTitle: 'Please enter a title first',
  toastInvalidUrl: 'Invalid URL: must start with http:// or https:// with no spaces',
  toastSynced: (bot) => `✓ Notified ${bot}`,
  toastSettingsSaved: '✓ Settings saved',
  settingsTitle: 'Settings',
  settingsGroupFile: 'File & Sync',
  settingsGroupAgent: 'Agent',
  settingsGroupUi: 'Interface',
  settingsPathLabel: 'TODO Markdown Path (~ supported)',
  settingsPathHint: 'Defaults to ~/orca/TODO.md. Created automatically when you add a todo.',
  settingsBotLabel: 'Default Bot',
  settingsBotAuto: 'Auto-detect (secretary or first bot)',
  settingsLangLabel: 'Language',
  pendingOverflow: 'Earlier edits were truncated. The bot may check the file when notified.',
  settingsAccessLabel: 'Local agent access (MCP)',
  settingsAccessModes: { 'read-write': 'Read and write', read: 'Read only', off: 'Off' },
  settingsPollLabel: 'Background Check (sec)',
  settingsNotifyLabel: 'Desktop notification on new Urgent todos',
  settingsInboxAutoLabel: 'Auto-complete when linked Bot Inbox finishes',
  settingsInboxAutoHint: 'When off, cards show a Complete pill; when on, tasks auto-complete with a 4s Undo toast.',
  settingsSave: 'Save Settings',
  inboxCompleteBtn: 'Complete',
  inboxStatusLabel: (bot, num, statusText) => `${bot} #${num} ${statusText}`,
  inboxMoreCount: (extra) => `+${extra}`,
  inboxSummaryPrefix: 'Bot Inbox: ',
  toastInboxCompleted: (bot, num) => `✓ Completed with ${bot} #${num}`,
  toastInboxAutoCompleted: (bot, num) => `✓ Auto-completed with ${bot} #${num}`,
  toastInboxAutoCompletedBatch: (count) => `✓ Auto-completed ${count} tasks via Bot Inbox`,
  openSummarySubtitle: (open, updated) => `${open} open · ${updated}`,
  noBotsHint: 'No local Orca bots found. Create a bot in Orca first.',
  unverifiedBotTag: 'Bot not found locally in Orca',
  moreBotsPlaceholder: 'More bots…',
  showMore: (rem) => `Load ${rem} more`,
  truncatedHint: (shown, total) => `Showing ${shown} of ${total} items · open source file to view all`,
  truncatedMetaHint: 'Ledger metadata exceeded IPC budget; direct dispatch and sync are paused. Reload or open source file.',
  conflictHint: 'This item was modified or deleted externally. The board has been refreshed—please review and retry.',
  crossLedgerConflictHint: 'Active TODO ledger switched; blocked action from previous ledger.',
  openExternalBlocked: 'External link was not opened (cancelled or unavailable)',
  conflictReloadLatest: 'Load latest',
  conflictOverwriteAnyway: 'Keep draft & overwrite',
  legacyPendingHint: (n) => `Found ${n} unsynced v0.1 edit(s) from before upgrade (not auto-assigned).`,
  legacyAdoptBtn: 'Attach to this ledger',
  legacyDismissBtn: 'Dismiss',
  dockHints: {
    expand: 'Expand',
    done: 'Done',
    reopen: 'Reopen',
    priority: 'Urgent',
    doing: 'Doing',
    chat: 'Chat',
    idle: 'J/K move · ↵ expand · A agent · G chat · I doing · X done'
  },
  statusClear: 'Todos Clear',
  statusSummary: (u, d, t) => {
    const parts: string[] = []
    if (u > 0) parts.push(`Urgent ${u}`)
    if (d > 0) parts.push(`Doing ${d}`)
    if (t > 0) parts.push(`Normal ${t}`)
    return parts.join(' · ') || 'Todos Clear'
  }
}

export function getStrings(locale: ResolvedLocale): Strings {
  return locale === 'zh-CN' ? ZH : EN
}

export function getEffectiveLocale(mode: LanguageMode, hostLocale?: string): ResolvedLocale {
  return resolveLocale(mode, hostLocale)
}
