import { assert, test } from 'orca/testing'
import type { TodoBoard } from '../src/protocol'
import {
  computeFilteredBoard,
  deriveBoardView,
  initialDispatchTarget,
  isSectionCollapsedInView,
  parseQuickCapture,
  resolveItemChatTarget,
  selectFilteredSections,
  splitTimestampAndStatus
} from '../src/web/selectors'

test('deriveBoardView groups items in a single pass and caches view per board snapshot', () => {
  const board: TodoBoard = {
    filePath: '/tmp/TODO.md',
    fileExists: true,
    docHash: 'h1',
    updatedAt: '2026-12-15',
    loadedAt: 1,
    totalItems: 3,
    truncated: false,
    pendingChanges: [],
    availableBots: ['secretary', 'backend'],
    effectiveDefaultBot: 'secretary',
    config: {
      todoFilePath: '~/orca/TODO.md',
      resolvedFilePath: '/tmp/TODO.md',
      defaultBot: '',
      language: 'auto',
      agentAccess: 'read-write',
      notifyOnUrgent: true,
      pollIntervalSec: 5
    },
    items: [
      {
        id: '1',
        rev: 'r1',
        section: 'urgent',
        checked: false,
        timestamp: '',
        title: 'Fix latency spike',
        source: '#ops',
        detail: 'Check Redis pool',
        suggestedBot: 'backend',
        links: [],
        note: 'ASAP'
      },
      {
        id: '2',
        rev: 'r2',
        section: 'todo',
        checked: false,
        timestamp: '',
        title: 'Write release notes',
        source: '',
        detail: '',
        suggestedBot: 'external-bot',
        links: [],
        note: ''
      },
      {
        id: '3',
        rev: 'r3',
        section: 'done',
        checked: true,
        timestamp: '',
        title: 'Deploy staging',
        source: '',
        detail: '',
        suggestedBot: '',
        links: [],
        note: ''
      }
    ]
  }

  const v1 = deriveBoardView(board)
  const v2 = deriveBoardView(board)
  assert.equal(v1, v2)
  assert.deepEqual(v1.counts, { open: 2, urgent: 1, doing: 0, todo: 1, done: 1 })
  assert.deepEqual(v1.verifiedBots, ['secretary', 'backend'])
  assert.ok(v1.filterBots.includes('external-bot'))

  const filtered = selectFilteredSections(v1, 'open', 'redis', 'backend')
  assert.equal(filtered[0].items.length, 1)
  assert.equal(filtered[0].items[0].id, '1')
  assert.equal(filtered[1].items.length, 0)
  assert.equal(filtered[2].items.length, 0)

  const unassignedDone = selectFilteredSections(v1, 'done', '', 'none')
  assert.equal(unassignedDone[0].items.length, 1)
  assert.equal(unassignedDone[0].items[0].id, '3')
})

test('v0.4.0 selectors: live cross-tab search counts, strict verifiedBots, promised chip, status split, and quick capture', () => {
  const board: TodoBoard = {
    filePath: '/tmp/TODO.md',
    fileExists: true,
    docHash: 'h2',
    updatedAt: '2026-12-16',
    loadedAt: 2,
    totalItems: 3,
    truncated: false,
    pendingChanges: [],
    availableBots: ['secretary', 'dev-bot'],
    effectiveDefaultBot: 'secretary',
    config: {
      todoFilePath: '~/orca/TODO.md',
      resolvedFilePath: '/tmp/TODO.md',
      defaultBot: 'ghost-unverified-bot',
      language: 'zh-CN',
      agentAccess: 'read-write',
      notifyOnUrgent: true,
      pollIntervalSec: 5
    },
    items: [
      {
        id: '1',
        rev: 'r1',
        section: 'urgent',
        checked: false,
        timestamp: '12-15 18:13 / 18:50 已承诺',
        title: '回复用户甲',
        source: '单聊',
        detail: '今晚完成验证',
        suggestedBot: 'dev-bot',
        links: [],
        note: ''
      },
      {
        id: '2',
        rev: 'r2',
        section: 'todo',
        checked: false,
        timestamp: '12-15 11:00',
        title: '整理文档',
        source: '',
        detail: '普通排期',
        suggestedBot: '',
        links: [],
        note: ''
      },
      {
        id: '3',
        rev: 'r3',
        section: 'done',
        checked: true,
        timestamp: '12-15 09:00',
        title: 'research-bot 告警核查',
        source: '#alert',
        detail: 'research-bot 已恢复',
        suggestedBot: 'research-bot',
        links: [],
        note: ''
      }
    ]
  }

  const view = deriveBoardView(board)
  // 未验证的手工配置 defaultBot 绝不伪装进入 verifiedBots
  assert.deepEqual(view.verifiedBots, ['secretary', 'dev-bot'])
  assert.ok(view.filterBots.includes('ghost-unverified-bot'))

  // 搜 research-bot：五个 Tab 实时命中数准确联动（未完成 0 · 已结项 1）
  const filtered = computeFilteredBoard(view, 'research-bot', 'all')
  assert.deepEqual(filtered.counts, { open: 0, urgent: 0, doing: 0, todo: 0, done: 1 })

  // 各分区独立统计已承诺/催办数量，避免紧急/进行中/普通 Tab 计数串扰
  const allFiltered = computeFilteredBoard(view, '', 'all')
  assert.deepEqual(allFiltered.promisedCounts, { open: 1, urgent: 1, doing: 0, todo: 0 })

  // 语义切片：仅保留已承诺/催办项
  const promised = selectFilteredSections(view, 'open', '', 'all', 'promised')
  assert.equal(promised[0].items.length, 1)
  assert.equal(promised[0].items[0].id, '1')
  assert.equal(promised[1].items.length, 0)
  assert.equal(promised[2].items.length, 0)

  // 时间戳与业务状态拆分
  assert.deepEqual(splitTimestampAndStatus('12-15 18:13 / 18:50 已承诺'), { time: '18:50', statusTag: '已承诺' })
  assert.deepEqual(splitTimestampAndStatus('12-15 10:30'), { time: '10:30', statusTag: '' })

  // 自然语法速记解析
  assert.deepEqual(parseQuickCapture('!紧急 核对发版清单 @dev-bot', ['secretary', 'dev-bot']), {
    title: '核对发版清单',
    urgent: true,
    suggestedBot: 'dev-bot'
  })
  assert.deepEqual(parseQuickCapture('!直接高优 @unknown', ['secretary', 'dev-bot']), {
    title: '直接高优 @unknown',
    urgent: true,
    suggestedBot: ''
  })

  // 分组折叠判定：仅「未完成」视图生效；关键词搜索时默认展开且仅受临时覆盖控制
  assert.equal(isSectionCollapsedInView('open', 'doing', '', { doing: true }, {}), true)
  assert.equal(isSectionCollapsedInView('open', 'doing', '', { doing: true }, {}, 'reviewer'), false)
  assert.equal(isSectionCollapsedInView('open', 'doing', '', { doing: true }, {}, 'all', 'promised'), false)
  assert.equal(isSectionCollapsedInView('open', 'doing', '', {}, { doing: true }, 'reviewer'), true)
  assert.equal(isSectionCollapsedInView('open', 'urgent', '', { doing: true }, {}), false)
  assert.equal(isSectionCollapsedInView('doing', 'doing', '', { doing: true }, {}), false)
  assert.equal(isSectionCollapsedInView('done', 'done', '', { done: true }, {}), false)
  assert.equal(isSectionCollapsedInView('open', 'doing', '没流量', { doing: true }, {}), false)
  assert.equal(isSectionCollapsedInView('open', 'doing', '没流量', { doing: true }, { doing: true }), true)

  // 对话跳转目标解析：优先已绑定 itemChats，其次「进行中」备注中的委派 Bot / 建议 Bot / 默认 Bot；未绑定的普通项不展示
  const boundBoard: TodoBoard = {
    ...board,
    itemChats: {
      '1': { 'dev-bot': 'chat-1' }
    }
  }
  const [item] = board.items
  const verified = ['secretary', 'dev-bot', 'research-bot']
  assert.equal(initialDispatchTarget({ ...item, suggestedBot: 'research-bot' }, boundBoard, verified), 'research-bot')
  assert.equal(initialDispatchTarget({ ...item, suggestedBot: 'unknown' }, boundBoard, verified), 'dev-bot')
  assert.equal(initialDispatchTarget({ ...item, suggestedBot: '' }, boundBoard, ['secretary']), 'secretary')
  assert.equal(initialDispatchTarget({ ...item, suggestedBot: 'unknown' }, board, verified), board.effectiveDefaultBot)
  assert.deepEqual(resolveItemChatTarget(board.items[0], boundBoard), {
    bot: 'dev-bot',
    chatId: 'chat-1',
    bound: true
  })
  assert.equal(resolveItemChatTarget(board.items[1], boundBoard), null)
  const doingFromNote = {
    ...board.items[1],
    id: 'doing_1',
    section: 'doing' as const,
    note: '14:00 已派 secretary 跟进\n15:24 已派 dev-bot 跟进'
  }
  assert.deepEqual(resolveItemChatTarget(doingFromNote, boundBoard), {
    bot: 'dev-bot',
    chatId: '',
    bound: false
  })
  const doingEnNote = {
    ...board.items[1],
    id: 'doing_2',
    section: 'doing' as const,
    note: '16:00 Dispatched to research-bot'
  }
  assert.deepEqual(resolveItemChatTarget(doingEnNote, boundBoard), {
    bot: 'research-bot',
    chatId: '',
    bound: false
  })
})

test('computeFilteredBoard memoizes identical view/search/botFilter queries and invalidates on change', () => {
  const board: TodoBoard = {
    filePath: '/tmp/TODO.md',
    fileExists: true,
    docHash: 'h-memo',
    updatedAt: '2026-12-24',
    loadedAt: 10,
    totalItems: 2,
    truncated: false,
    pendingChanges: [],
    availableBots: ['secretary', 'dev-bot'],
    effectiveDefaultBot: 'secretary',
    config: {
      todoFilePath: '~/orca/TODO.md',
      resolvedFilePath: '/tmp/TODO.md',
      defaultBot: '',
      language: 'zh-CN',
      agentAccess: 'read-write',
      notifyOnUrgent: true,
      pollIntervalSec: 5
    },
    items: [
      {
        id: 'm1',
        rev: 'r1',
        section: 'urgent',
        checked: false,
        timestamp: '12-24 14:00 已承诺',
        title: '排查导出并发池',
        source: '后端群',
        detail: '压测定位',
        suggestedBot: 'dev-bot',
        links: [],
        note: ''
      },
      {
        id: 'm2',
        rev: 'r2',
        section: 'todo',
        checked: false,
        timestamp: '12-24 15:00',
        title: '整理文档',
        source: '',
        detail: '',
        suggestedBot: 'secretary',
        links: [],
        note: ''
      }
    ]
  }
  const view = deriveBoardView(board)
  const first = computeFilteredBoard(view, '导出', 'all')
  const second = computeFilteredBoard(view, '导出', 'all')
  assert.equal(first, second)
  assert.equal(first.counts.urgent, 1)
  assert.equal(first.promisedCounts.urgent, 1)

  const changed = computeFilteredBoard(view, '文档', 'all')
  assert.notEqual(changed, first)
  assert.equal(changed.counts.todo, 1)
  assert.equal(changed.counts.urgent, 0)
})
