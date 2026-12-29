import { mock } from 'node:test'
import type { BoardPatch } from '../src/board-patch'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import type { JsonValue } from 'orca'
import type { OrcaWorkerApi } from 'orca/worker'
import type { TodoBoard } from '../src/protocol'
import { createTodoController } from '../src/worker/controller'
import { hashText } from '../src/worker/disk'

function makeHost(settings: Record<string, unknown>, storage: Record<string, unknown> = {}) {
  const posted: (TodoBoard | BoardPatch)[] = []
  const storageListeners: (() => void)[] = []
  const emitStorageChange = () => {
    for (const fn of storageListeners) fn()
  }
  const orca = {
    log() {},
    settings: {
      async get(key: string) {
        return settings[key]
      },
      async set(key: string, val: unknown) {
        settings[key] = val
      },
      onDidChange() {
        return { dispose() {} }
      }
    },
    storage: {
      async get(key: string) {
        return storage[key] as JsonValue
      },
      async set(key: string, val: JsonValue) {
        storage[key] = val
      },
      onDidChange(cb: () => void) {
        storageListeners.push(cb)
        return {
          dispose() {
            const idx = storageListeners.indexOf(cb)
            if (idx >= 0) storageListeners.splice(idx, 1)
          }
        }
      }
    },
    panels: {
      post(_event: string, data: TodoBoard | BoardPatch) {
        posted.push(data)
      },
      open() {}
    },
    host: {
      async call() {
        return undefined
      }
    }
  } as unknown as OrcaWorkerApi
  return { orca, posted, settings, storage, emitStorageChange }
}

test('Bot Inbox sync matches chatId (multi-item), unique URL anchor, and rejects shared chats', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-todos-inbox-'))
  const file = join(dir, 'TODO.md')
  writeFileSync(
    file,
    [
      '# 工作待办',
      '',
      '## 🔴 需立即回复 / 拍板',
      '- [ ] `[12-24 10:00]` **任务一：修复并发超时**（后端群） · 建议交 `code-reviewer` → [PR #1](https://github.com/example/repo/pull/1)',
      '- [ ] `[12-24 10:05]` **任务二：核查日志口径**（测试群） · 建议交 `docs-writer` → [PR #2](https://github.com/example/repo/pull/2)',
      ''
    ].join('\n'),
    'utf8'
  )

  const { orca, storage, emitStorageChange } = makeHost({
    todoFilePath: file,
    language: 'zh-CN',
    defaultBot: 'code-reviewer',
    notifyOnUrgent: false,
    inboxAutoComplete: false,
    pollIntervalSec: 60
  })

  let reviewerItems: unknown[] = [
    {
      number: 128,
      title: '定位连接池耗尽',
      status: 'done',
      owner: { name: 'code-reviewer' },
      chat: { id: 'chat-t1', kind: 'chat' },
      closeNote: '已补齐单测并提交 PR',
      updatedAt: 100
    },
    {
      number: 129,
      title: '复测预发双通道',
      status: 'done',
      owner: { name: 'code-reviewer' },
      chat: { id: 'chat-t1', kind: 'chat' },
      updatedAt: 200
    }
  ]
  const writerItems: unknown[] = [
    {
      number: 88,
      title: '日志口径分析',
      status: 'needs_you',
      owner: { name: 'docs-writer' },
      chat: { id: 'chat-home', kind: 'home' },
      description: '来源链接 https://github.com/example/repo/pull/2',
      updatedAt: 150
    }
  ]

  const ctrl = createTodoController(
    orca,
    async (args) => {
      const ok = (result: unknown) => ({ ok: true, code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '' })
      if (args[0] === 'bot' && args[1] === 'list') return ok({ bots: [{ name: 'code-reviewer' }, { name: 'docs-writer' }] })
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        const bot = args[args.indexOf('--bot') + 1]
        return ok({ botName: bot, items: bot === 'code-reviewer' ? reviewerItems : writerItems })
      }
      return { ok: false, code: 1, stdout: '', stderr: 'unexpected' }
    },
    { enableInboxSync: true }
  )

  try {
    const initial = await ctrl.handleLoad({ force: false })
    const t1 = initial.items[0]
    const t2 = initial.items[1]
    assert.ok(t1 && t2)

    // 写入任务一的独占非 Home 会话绑定
    await ctrl.handleSaveSettings({ notifyOnUrgent: false })
    const hash = hashText(initial.filePath).slice(0, 16)
    storage[`dispatchChats:${hash}`] = {
      items: {
        [t1.id]: {
          'code-reviewer': { chatId: 'chat-t1', updatedAt: 100, lastDispatchedAt: 100, title: t1.title }
        }
      }
    }
    emitStorageChange()

    await ctrl.syncInbox(true)
    const synced = await ctrl.handleLoad({ force: false })
    const link1 = synced.itemInbox?.[t1.id]
    const link2 = synced.itemInbox?.[t2.id]
    assert.ok(link1, '任务一应命中同会话下的 #128 与 #129')
    assert.equal(link1.items.length, 2)
    assert.equal(link1.allDone, true)
    assert.equal(link1.primary.number, 129)

    assert.ok(link2, '任务二应通过唯一 URL 锚点命中 #88')
    assert.equal(link2.allDone, false)
    assert.equal(link2.primary.status, 'needs-you')

    // 若其中一条仍为 working，allDone 必须为 false 且 primary 升为 working
    reviewerItems = [
      { ...(reviewerItems[0] as object) },
      { ...(reviewerItems[1] as object), status: 'working', updatedAt: 250 }
    ]
    await ctrl.syncInbox(true)
    const afterReopen = await ctrl.handleLoad({ force: false })
    assert.equal(afterReopen.itemInbox?.[t1.id]?.allDone, false)
    assert.equal(afterReopen.itemInbox?.[t1.id]?.primary.status, 'working')
  } finally {
    ctrl.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('inboxAutoComplete respects startup baseline, auto-completes newly finished items, and suppresses Undo loop', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-todos-auto-'))
  const file = join(dir, 'TODO.md')
  writeFileSync(
    file,
    [
      '# 工作待办',
      '',
      '## 🔴 需立即回复 / 拍板',
      '- [ ] `[12-24 10:00]` **存量已完成项**（群A） · 建议交 `code-reviewer` → [Issue #10](https://github.com/example/repo/issues/10)',
      '- [ ] `[12-24 10:10]` **进行中待结项**（群B） · 建议交 `code-reviewer` → [Issue #11](https://github.com/example/repo/issues/11)',
      ''
    ].join('\n'),
    'utf8'
  )

  const { orca, posted } = makeHost({
    todoFilePath: file,
    language: 'zh-CN',
    defaultBot: 'code-reviewer',
    notifyOnUrgent: false,
    inboxAutoComplete: true,
    pollIntervalSec: 60
  })

  let itemsList = [
    {
      number: 10,
      title: '存量任务',
      status: 'done',
      owner: { name: 'code-reviewer' },
      chat: { id: 'c1', kind: 'chat' },
      description: 'https://github.com/example/repo/issues/10',
      updatedAt: 100
    },
    {
      number: 11,
      title: '进行中任务',
      closeNote: '',
      status: 'working',
      owner: { name: 'code-reviewer' },
      chat: { id: 'c2', kind: 'chat' },
      description: 'https://github.com/example/repo/issues/11',
      updatedAt: 100
    }
  ]

  const ctrl = createTodoController(
    orca,
    async (args) => {
      const ok = (result: unknown) => ({ ok: true, code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '' })
      if (args[0] === 'bot' && args[1] === 'list') return ok({ bots: [{ name: 'code-reviewer' }] })
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') return ok({ botName: 'code-reviewer', items: itemsList })
      return { ok: false, code: 1, stdout: '', stderr: '' }
    },
    { enableInboxSync: true }
  )

  try {
    await ctrl.handleLoad({ force: false })
    await ctrl.syncInbox(true)
    // 首轮基线不应意外关闭启动前就已经 done 的存量项
    const afterBaseline = await ctrl.handleLoad({ force: false })
    assert.equal(afterBaseline.items[0].checked, false)
    assert.equal(afterBaseline.items[1].checked, false)

    // 当 #11 从 working 转为 done 后，自动结项并广播带撤销信息的 autoCompleted
    itemsList = [
      itemsList[0],
      { ...itemsList[1], status: 'done', updatedAt: 300 }
    ]
    await ctrl.syncInbox(true)
    const afterAuto = await ctrl.handleLoad({ force: false })
    const item2 = afterAuto.items.find((i) => i.title === '进行中待结项')!
    assert.equal(item2.checked, true)
    assert.equal(item2.section, 'done')
    const noticeBoard = [...posted].reverse().find((b) => b.autoCompleted && b.autoCompleted.length > 0)
    assert.ok(noticeBoard?.autoCompleted?.[0], '应广播 autoCompleted 提示')
    assert.equal(noticeBoard!.autoCompleted![0].itemNumber, 11)
    assert.equal(noticeBoard!.autoCompleted![0].previousSection, 'urgent')

    // 用户点撤销恢复未完成后，再次 syncInbox 绝不陷入重新自动结项死循环
    const reopened = await ctrl.handleToggle({
      id: item2.id,
      expectedRev: item2.rev,
      checked: false,
      restoreSection: 'urgent',
      expectedFilePath: afterAuto.filePath
    })
    const backItem = reopened.items.find((i) => i.title === '进行中待结项')!
    assert.equal(backItem.checked, false)
    assert.equal(backItem.section, 'urgent')

    await ctrl.syncInbox(true)
    const afterResync = await ctrl.handleLoad({ force: false })
    const stillOpen = afterResync.items.find((i) => i.title === '进行中待结项')!
    assert.equal(stillOpen.checked, false, '撤销后同一 done 指纹不得被再次自动结项')

    // 仅更新 updatedAt / closeNote 元数据时，也不得把刚撤销的条目再次自动结项
    itemsList = [
      itemsList[0],
      { ...itemsList[1], status: 'done', closeNote: '补充结项说明', updatedAt: 999 }
    ]
    await ctrl.syncInbox(true)
    const afterMetaUpdate = await ctrl.handleLoad({ force: false })
    assert.equal(
      afterMetaUpdate.items.find((i) => i.title === '进行中待结项')!.checked,
      false,
      '仅更新时间戳或结项备注不得重新触发自动结项'
    )

    // 真实回退到 working 后再重新 done，才允许触发新一轮自动结项
    itemsList = [
      itemsList[0],
      { ...itemsList[1], status: 'working', updatedAt: 1000 }
    ]
    await ctrl.syncInbox(true)
    itemsList = [
      itemsList[0],
      { ...itemsList[1], status: 'done', updatedAt: 1100 }
    ]
    await ctrl.syncInbox(true)
    const afterRealTransition = await ctrl.handleLoad({ force: false })
    assert.equal(
      afterRealTransition.items.find((i) => i.title === '进行中待结项')!.checked,
      true,
      '状态从 working 重新转为 done 后应允许再次自动结项'
    )
  } finally {
    ctrl.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('first-tick CLI failure still baselines pre-existing done items on recovery', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-todos-failbase-'))
  const file = join(dir, 'TODO.md')
  writeFileSync(
    file,
    [
      '# 工作待办',
      '',
      '## 🔴 需立即回复 / 拍板',
      '- [ ] `[12-24 10:00]` **启动前已完成项**（群A） · 建议交 `code-reviewer` → [Issue #21](https://github.com/example/repo/issues/21)',
      ''
    ].join('\n'),
    'utf8'
  )

  const { orca } = makeHost({
    todoFilePath: file,
    language: 'zh-CN',
    defaultBot: 'code-reviewer',
    notifyOnUrgent: false,
    inboxAutoComplete: true,
    pollIntervalSec: 60
  })

  let failFetch = true
  const ctrl = createTodoController(
    orca,
    async (args) => {
      const ok = (result: unknown) => ({ ok: true, code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '' })
      if (args[0] === 'bot' && args[1] === 'list') return ok({ bots: [{ name: 'code-reviewer' }] })
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        if (failFetch) return { ok: false, code: 1, stdout: '', stderr: 'timeout' }
        return ok({
          botName: 'code-reviewer',
          items: [
            {
              number: 21,
              title: '旧任务',
              status: 'done',
              owner: { name: 'code-reviewer' },
              chat: { id: 'c21', kind: 'chat' },
              description: 'https://github.com/example/repo/issues/21',
              updatedAt: 100
            }
          ]
        })
      }
      return { ok: false, code: 1, stdout: '', stderr: '' }
    },
    { enableInboxSync: true }
  )

  try {
    await ctrl.handleLoad({ force: false })
    await ctrl.syncInbox(true)
    failFetch = false
    await ctrl.syncInbox(true)
    const afterRecovery = await ctrl.handleLoad({ force: false })
    assert.equal(afterRecovery.items[0].checked, false, '首轮 CLI 失败后恢复拉取时，存量 done 项仍应仅建基线而不自动结项')
  } finally {
    ctrl.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('incomplete pages or missing explicit itemNumbers block allDone and preserve existing suppression', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-todos-partial-'))
  const file = join(dir, 'TODO.md')
  writeFileSync(
    file,
    [
      '# 工作待办',
      '',
      '## 🔴 需立即回复 / 拍板',
      '- [ ] `[12-24 10:00]` **分页任务**（群A） · 建议交 `code-reviewer` → [PR #31](https://github.com/example/repo/pull/31)',
      '- [ ] `[12-24 10:05]` **多编号任务**（群B） · 建议交 `code-reviewer`',
      ''
    ].join('\n'),
    'utf8'
  )

  const { orca, storage, emitStorageChange } = makeHost({
    todoFilePath: file,
    language: 'zh-CN',
    defaultBot: 'code-reviewer',
    notifyOnUrgent: false,
    inboxAutoComplete: true,
    pollIntervalSec: 60
  })

  let partial = false
  let rows = [
    {
      number: 31,
      title: '分页主任务',
      status: 'done',
      owner: { name: 'code-reviewer' },
      chat: { id: 'c31', kind: 'chat' },
      description: 'https://github.com/example/repo/pull/31',
      updatedAt: 100
    },
    {
      number: 32,
      title: '已返回编号',
      status: 'done',
      owner: { name: 'code-reviewer' },
      chat: { id: 'c32', kind: 'chat' },
      updatedAt: 100
    }
  ]

  const ctrl = createTodoController(
    orca,
    async (args) => {
      const ok = (result: unknown) => ({ ok: true, code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '' })
      if (args[0] === 'bot' && args[1] === 'list') return ok({ bots: [{ name: 'code-reviewer' }] })
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        return ok({ botName: 'code-reviewer', items: rows, ...(partial ? { hasMore: true, nextCursor: 'p2' } : {}) })
      }
      return { ok: false, code: 1, stdout: '', stderr: '' }
    },
    { enableInboxSync: true }
  )

  try {
    const init = await ctrl.handleLoad({ force: false })
    const hash = hashText(init.filePath).slice(0, 16)
    // 任务二声明了 #32 与 #33，但列表仅返回了 #32
    storage[`dispatchChats:${hash}`] = {
      items: {
        [init.items[1].id]: {
          'code-reviewer': { chatId: 'c32', itemNumbers: [32, 33], updatedAt: 100 }
        }
      }
    }
    emitStorageChange()

    // 首轮建基线：任务一存量 done 进入抑制；任务二缺失 #33 禁止 allDone
    await ctrl.syncInbox(true)
    const afterBase = await ctrl.handleLoad({ force: false })
    assert.equal(afterBase.itemInbox?.[init.items[0].id]?.allDone, true)
    assert.equal(afterBase.itemInbox?.[init.items[1].id]?.allDone, false, '显式 itemNumbers 未全部返回时 allDone 必须为 false')
    assert.equal(afterBase.items[0].checked, false)
    assert.equal(afterBase.items[1].checked, false)

    // 中途经历一次分页截断（partial=true）使任务一暂时 allDone=false，恢复完整页后仍不得误清原抑制
    partial = true
    await ctrl.syncInbox(true)
    const duringPartial = await ctrl.handleLoad({ force: false })
    assert.equal(duringPartial.itemInbox?.[init.items[0].id]?.allDone, false, '分页不完整时 allDone 必须为 false')

    partial = false
    await ctrl.syncInbox(true)
    const afterFullAgain = await ctrl.handleLoad({ force: false })
    assert.equal(afterFullAgain.items[0].checked, false, '短暂分页截断恢复后不得意外清掉原有存量抑制')
  } finally {
    ctrl.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('manual reopen via toggle/move/upsert before first bot sync suppresses immediate re-close', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-todos-reopen-'))
  const file = join(dir, 'TODO.md')
  writeFileSync(
    file,
    [
      '# 工作待办',
      '',
      '## ✅ 已结项',
      '- [x] `[12-24 09:00]` **通过勾选重开**（群A） · 建议交 `bot-a` → [PR #41](https://github.com/example/repo/pull/41)',
      '- [x] `[12-24 09:01]` **通过移区重开**（群B） · 建议交 `bot-b` → [PR #42](https://github.com/example/repo/pull/42)',
      '- [x] `[12-24 09:02]` **通过编辑重开**（群C） · 建议交 `bot-c` → [PR #43](https://github.com/example/repo/pull/43)',
      ''
    ].join('\n'),
    'utf8'
  )

  const { orca } = makeHost({
    todoFilePath: file,
    language: 'zh-CN',
    defaultBot: 'bot-a',
    notifyOnUrgent: false,
    inboxAutoComplete: true,
    pollIntervalSec: 60
  })

  const ctrl = createTodoController(
    orca,
    async (args) => {
      const ok = (result: unknown) => ({ ok: true, code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '' })
      if (args[0] === 'bot' && args[1] === 'list') {
        return ok({ bots: [{ name: 'bot-a' }, { name: 'bot-b' }, { name: 'bot-c' }] })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        const bot = args[args.indexOf('--bot') + 1]
        const num = bot === 'bot-a' ? 41 : bot === 'bot-b' ? 42 : 43
        return ok({
          botName: bot,
          items: [
            {
              number: num,
              title: `已完成 #${num}`,
              status: 'done',
              owner: { name: bot },
              chat: { id: `c-${num}`, kind: 'chat' },
              description: `https://github.com/example/repo/pull/${num}`,
              updatedAt: 100
            }
          ]
        })
      }
      return { ok: false, code: 1, stdout: '', stderr: '' }
    },
    { enableInboxSync: true }
  )

  try {
    // 初始 3 条均为已勾选，首轮 syncInbox 不会拉取 bot-a/b/c
    const init = await ctrl.handleLoad({ force: false })
    await ctrl.syncInbox(true)

    const tA = init.items.find((i) => i.title === '通过勾选重开')!
    const afterToggle = await ctrl.handleToggle({
      id: tA.id,
      expectedRev: tA.rev,
      checked: false,
      restoreSection: 'todo',
      expectedFilePath: init.filePath
    })

    const tB = afterToggle.items.find((i) => i.title === '通过移区重开')!
    const afterMove = await ctrl.handleMove({
      id: tB.id,
      expectedRev: tB.rev,
      section: 'doing',
      expectedFilePath: afterToggle.filePath
    })

    const tC = afterMove.items.find((i) => i.title === '通过编辑重开')!
    await ctrl.handleUpsert({
      id: tC.id,
      expectedRev: tC.rev,
      section: 'urgent',
      title: tC.title,
      source: tC.source,
      detail: tC.detail,
      suggestedBot: tC.suggestedBot,
      note: '手动重开补查',
      attachmentLinks: tC.attachmentLinks,
      expectedFilePath: afterMove.filePath
    })

    // 连续两轮 syncInbox 均不得把刚手动重开的 3 条再自动勾回去
    await ctrl.syncInbox(true)
    await ctrl.syncInbox(true)
    const finalBoard = await ctrl.handleLoad({ force: false })
    assert.equal(finalBoard.items.find((i) => i.title === '通过勾选重开')!.checked, false)
    assert.equal(finalBoard.items.find((i) => i.title === '通过移区重开')!.checked, false)
    assert.equal(finalBoard.items.find((i) => i.title === '通过编辑重开')!.checked, false)
  } finally {
    ctrl.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('switching ledgers clears cache, blocks cross-ledger URL leak, and discards stale in-flight sync', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-todos-ledger-'))
  const fileA = join(dir, 'A.md')
  const fileB = join(dir, 'B.md')
  writeFileSync(
    fileA,
    [
      '# 台账 A',
      '',
      '## 🔴 需立即回复 / 拍板',
      '- [ ] `[12-24 10:00]` **台账 A 任务**（群A） · 建议交 `bot-a` → [Issue #55](https://github.com/example/repo/issues/55)',
      ''
    ].join('\n'),
    'utf8'
  )
  writeFileSync(
    fileB,
    [
      '# 台账 B',
      '',
      '## 🔴 需立即回复 / 拍板',
      '- [ ] `[12-24 10:00]` **台账 B 独立任务**（群B） → [Issue #55](https://github.com/example/repo/issues/55)',
      ''
    ].join('\n'),
    'utf8'
  )

  const { orca, settings } = makeHost({
    todoFilePath: fileA,
    language: 'zh-CN',
    defaultBot: 'bot-a',
    notifyOnUrgent: false,
    inboxAutoComplete: true,
    pollIntervalSec: 60
  })

  let releaseSlowFetch!: () => void
  let delayNextFetch = false

  const ctrl = createTodoController(
    orca,
    async (args) => {
      const ok = (result: unknown) => ({ ok: true, code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '' })
      if (args[0] === 'bot' && args[1] === 'list') return ok({ bots: [{ name: 'bot-a' }] })
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        if (delayNextFetch) {
          delayNextFetch = false
          await new Promise<void>((resolve) => {
            releaseSlowFetch = resolve
          })
        }
        return ok({
          botName: 'bot-a',
          items: [
            {
              number: 55,
              title: '来自台账 A 的敏感记录',
              status: 'done',
              owner: { name: 'bot-a' },
              chat: { id: 'chat-a', kind: 'chat' },
              description: 'https://github.com/example/repo/issues/55',
              updatedAt: 100
            }
          ]
        })
      }
      return { ok: false, code: 1, stdout: '', stderr: '' }
    },
    { enableInboxSync: true }
  )

  try {
    await ctrl.handleLoad({ force: false })
    // 先发起一次慢同步（在台账 A 上）
    delayNextFetch = true
    const staleSync = ctrl.syncInbox(true)
    await new Promise((r) => setTimeout(r, 20))

    // 在台账 A 的异步 CLI 尚未返回时切换到台账 B（台账 B 未绑定也未建议 bot-a）
    settings.todoFilePath = fileB
    await ctrl.onSettingsChangedExternal()

    // 放行台账 A 的迟到响应
    releaseSlowFetch()
    await staleSync

    const boardB = await ctrl.handleLoad({ force: false })
    assert.equal(boardB.filePath, realpathSync(fileB))
    assert.equal(boardB.itemInbox, undefined, '切换到台账 B 后不得泄露台账 A 的 Bot Inbox 缓存')
    assert.equal(boardB.items[0].checked, false)
  } finally {
    ctrl.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('inboxAutoComplete read failure fails closed and preserves configWarning', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-todos-failclosed-'))
  const file = join(dir, 'TODO.md')
  writeFileSync(
    file,
    [
      '# 工作待办',
      '',
      '## 🔴 需立即回复 / 拍板',
      '- [ ] `[12-24 10:00]` **待验证自动关单**（群A） · 建议交 `code-reviewer` → [PR #61](https://github.com/example/repo/pull/61)',
      ''
    ].join('\n'),
    'utf8'
  )

  let throwInboxRead = false
  const settings: Record<string, unknown> = {
    todoFilePath: file,
    language: 'zh-CN',
    defaultBot: 'code-reviewer',
    notifyOnUrgent: false,
    inboxAutoComplete: true,
    pollIntervalSec: 60
  }
  const orca = {
    log() {},
    settings: {
      async get(key: string) {
        if (key === 'inboxAutoComplete' && throwInboxRead) throw new Error('settings store read timeout')
        return settings[key]
      },
      async set(key: string, val: unknown) {
        settings[key] = val
      },
      onDidChange() {
        return { dispose() {} }
      }
    },
    storage: {
      async get() {
        return undefined
      },
      async set() {}
    },
    panels: { post() {}, open() {} },
    host: { async call() { return undefined } }
  } as unknown as OrcaWorkerApi

  let status = 'working'
  const ctrl = createTodoController(
    orca,
    async (args) => {
      const ok = (result: unknown) => ({ ok: true, code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '' })
      if (args[0] === 'bot' && args[1] === 'list') return ok({ bots: [{ name: 'code-reviewer' }] })
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        return ok({
          botName: 'code-reviewer',
          items: [
            {
              number: 61,
              title: '变更任务',
              status,
              owner: { name: 'code-reviewer' },
              chat: { id: 'c61', kind: 'chat' },
              description: 'https://github.com/example/repo/pull/61',
              updatedAt: 100
            }
          ]
        })
      }
      return { ok: false, code: 1, stdout: '', stderr: '' }
    },
    { enableInboxSync: true }
  )

  try {
    await ctrl.handleLoad({ force: false })
    await ctrl.syncInbox(true)

    // 模拟回读 inboxAutoComplete 失败：必须 fail-closed 停止自动写盘并保留 configWarning
    throwInboxRead = true
    await ctrl.onSettingsChangedExternal()

    status = 'done'
    await ctrl.syncInbox(true)
    const after = await ctrl.handleLoad({ force: false })
    assert.equal(after.config.inboxAutoComplete, false, '读取 inboxAutoComplete 失败时应 fail-closed 为 false')
    assert.ok(after.configWarning?.includes('inboxAutoComplete'), '应保留 inboxAutoComplete 读取告警')
    assert.equal(after.items[0].checked, false, 'fail-closed 状态下禁止自动写盘结项')
  } finally {
    ctrl.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('supports >8 bots without truncation and broadcasts all multi-item auto-completions for batch Undo', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-todos-manybots-'))
  const file = join(dir, 'TODO.md')
  const botNames = Array.from({ length: 10 }, (_, idx) => `bot-${idx + 1}`)
  const lines = [
    '# 工作待办',
    '',
    '## 🔴 需立即回复 / 拍板',
    ...botNames.map(
      (b, idx) =>
        `- [ ] \`[12-24 10:0${idx}]\` **多 Bot 任务 ${idx + 1}**（群${idx + 1}） · 建议交 \`${b}\` → [Issue #${100 + idx}](https://github.com/example/repo/issues/${100 + idx})`
    ),
    ''
  ]
  writeFileSync(file, lines.join('\n'), 'utf8')

  const { orca, posted } = makeHost({
    todoFilePath: file,
    language: 'zh-CN',
    defaultBot: 'bot-1',
    notifyOnUrgent: false,
    inboxAutoComplete: true,
    pollIntervalSec: 60
  })

  const statusByBot = new Map(botNames.map((b) => [b, 'working']))
  const ctrl = createTodoController(
    orca,
    async (args) => {
      const ok = (result: unknown) => ({ ok: true, code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '' })
      if (args[0] === 'bot' && args[1] === 'list') return ok({ bots: botNames.map((name) => ({ name })) })
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        const bot = args[args.indexOf('--bot') + 1]
        const idx = botNames.indexOf(bot)
        return ok({
          botName: bot,
          items: [
            {
              number: 100 + idx,
              title: `Bot ${idx + 1} 任务`,
              status: statusByBot.get(bot) ?? 'working',
              owner: { name: bot },
              chat: { id: `chat-${idx}`, kind: 'chat' },
              description: `https://github.com/example/repo/issues/${100 + idx}`,
              updatedAt: 200
            }
          ]
        })
      }
      return { ok: false, code: 1, stdout: '', stderr: '' }
    },
    { enableInboxSync: true }
  )

  try {
    await ctrl.handleLoad({ force: false })
    await ctrl.syncInbox(true)
    const afterInit = await ctrl.handleLoad({ force: false })
    const item9 = afterInit.items.find((i) => i.title === '多 Bot 任务 9')!
    const item10 = afterInit.items.find((i) => i.title === '多 Bot 任务 10')!
    assert.ok(afterInit.itemInbox?.[item9.id], '第 9 个 Bot 不得被 8-bot 上限截断')
    assert.ok(afterInit.itemInbox?.[item10.id], '第 10 个 Bot 不得被 8-bot 上限截断')

    // 同时将第 9 和第 10 个 Bot 的任务置为 done，验证同一轮批量自动结项广播完整撤销元数据
    statusByBot.set('bot-9', 'done')
    statusByBot.set('bot-10', 'done')
    await ctrl.syncInbox(true)
    const afterBatch = await ctrl.handleLoad({ force: false })
    assert.equal(afterBatch.items.find((i) => i.title === '多 Bot 任务 9')!.checked, true)
    assert.equal(afterBatch.items.find((i) => i.title === '多 Bot 任务 10')!.checked, true)

    const batchNotice = [...posted].reverse().find((b) => (b.autoCompleted?.length ?? 0) === 2)
    assert.ok(batchNotice, '同轮完成两条待办时应广播包含两条完整撤销信息的 autoCompleted')
    assert.equal(batchNotice!.autoCompleted!.every((n) => Boolean(n.itemId && n.rev)), true)
  } finally {
    ctrl.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('first-tick partial page becoming complete done without ever observing non-done never auto-completes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-todos-first-partial-'))
  const file = join(dir, 'TODO.md')
  writeFileSync(
    file,
    [
      '# 工作待办',
      '',
      '## 🔴 需立即回复 / 拍板',
      '- [ ] `[12-24 10:00]` **首轮截断存量项**（群A） · 建议交 `code-reviewer` → [PR #71](https://github.com/example/repo/pull/71)',
      ''
    ].join('\n'),
    'utf8'
  )

  const { orca } = makeHost({
    todoFilePath: file,
    language: 'zh-CN',
    defaultBot: 'code-reviewer',
    notifyOnUrgent: false,
    inboxAutoComplete: true,
    pollIntervalSec: 60
  })

  let partial = true
  const ctrl = createTodoController(
    orca,
    async (args) => {
      const ok = (result: unknown) => ({ ok: true, code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '' })
      if (args[0] === 'bot' && args[1] === 'list') return ok({ bots: [{ name: 'code-reviewer' }] })
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        return ok({
          botName: 'code-reviewer',
          ...(partial ? { hasMore: true, nextCursor: 'next' } : {}),
          items: [
            {
              number: 71,
              title: '存量已完成',
              status: 'done',
              owner: { name: 'code-reviewer' },
              chat: { id: 'c71', kind: 'chat' },
              description: 'https://github.com/example/repo/pull/71',
              updatedAt: 100
            }
          ]
        })
      }
      return { ok: false, code: 1, stdout: '', stderr: '' }
    },
    { enableInboxSync: true }
  )

  try {
    await ctrl.handleLoad({ force: false })
    await ctrl.syncInbox(true)
    partial = false
    await ctrl.syncInbox(true)
    const after = await ctrl.handleLoad({ force: false })
    assert.equal(after.itemInbox?.[after.items[0].id]?.allDone, true)
    assert.equal(after.items[0].checked, false, '首轮截断恢复完整 done 但从未观测到非 done 时，绝不得自动结项')
  } finally {
    ctrl.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('missing bound bot or stale failed bot cache blocks allDone and auto-complete', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-todos-multibot-'))
  const file = join(dir, 'TODO.md')
  writeFileSync(
    file,
    [
      '# 工作待办',
      '',
      '## 🔴 需立即回复 / 拍板',
      '- [ ] `[12-24 10:00]` **双 Bot 协作项**（群A） · 建议交 `bot-a`',
      ''
    ].join('\n'),
    'utf8'
  )

  const { orca, storage, emitStorageChange } = makeHost({
    todoFilePath: file,
    language: 'zh-CN',
    defaultBot: 'bot-a',
    notifyOnUrgent: false,
    inboxAutoComplete: true,
    pollIntervalSec: 60
  })

  let botsList = [{ name: 'bot-a' }, { name: 'bot-b' }]
  let statusA = 'done'
  let statusB = 'working'
  let failA = false

  const ctrl = createTodoController(
    orca,
    async (args) => {
      const ok = (result: unknown) => ({ ok: true, code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '' })
      if (args[0] === 'bot' && args[1] === 'list') return ok({ bots: botsList })
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        const bot = args[args.indexOf('--bot') + 1]
        if (bot === 'bot-a') {
          if (failA) return { ok: false, code: 1, stdout: '', stderr: 'timeout' }
          return ok({
            botName: 'bot-a',
            items: [{ number: 81, title: 'A 任务', status: statusA, owner: { name: 'bot-a' }, chat: { id: 'ca', kind: 'chat' }, updatedAt: 100 }]
          })
        }
        return ok({
          botName: 'bot-b',
          items: [{ number: 82, title: 'B 任务', status: statusB, owner: { name: 'bot-b' }, chat: { id: 'cb', kind: 'chat' }, updatedAt: 100 }]
        })
      }
      return { ok: false, code: 1, stdout: '', stderr: '' }
    },
    { enableInboxSync: true }
  )

  try {
    const init = await ctrl.handleLoad({ force: false })
    const hash = hashText(init.filePath).slice(0, 16)
    storage[`dispatchChats:${hash}`] = {
      items: {
        [init.items[0].id]: {
          'bot-a': { chatId: 'ca', itemNumbers: [81], updatedAt: 100 },
          'bot-b': { chatId: 'cb', itemNumbers: [82], updatedAt: 100 }
        }
      }
    }
    emitStorageChange()

    // 第 1 轮：bot-a=done, bot-b=working -> 观测到真实非 done
    await ctrl.syncInbox(true)

    // 场景 A：bot-b 临时从本机列表消失时，不能因只剩 bot-a=done 就判定 allDone 或自动结项
    botsList = [{ name: 'bot-a' }]
    await ctrl.handleLoad({ force: true })
    await ctrl.syncInbox(true)
    const whenBMissing = await ctrl.handleLoad({ force: false })
    assert.equal(whenBMissing.itemInbox?.[init.items[0].id]?.allDone, false, '绑定 Bot 缺失于本机列表时 allDone 必须为 false')
    assert.equal(whenBMissing.items[0].checked, false)

    // 恢复 bot-b 列表，但本轮 bot-a 拉取超时失败、bot-b 变为 done：不得依赖 bot-a 旧缓存自动结项
    botsList = [{ name: 'bot-a' }, { name: 'bot-b' }]
    await ctrl.handleLoad({ force: true })
    failA = true
    statusB = 'done'
    await ctrl.syncInbox(true)
    const whenAFailed = await ctrl.handleLoad({ force: false })
    assert.equal(whenAFailed.items[0].checked, false, '存在关联 Bot 本轮拉取失败时不得凭旧缓存自动结项')

    // 下一轮 bot-a 与 bot-b 均成功拉取且全为 done，此时才允许自动结项
    failA = false
    await ctrl.syncInbox(true)
    const afterBothOk = await ctrl.handleLoad({ force: false })
    assert.equal(afterBothOk.items[0].checked, true)
  } finally {
    ctrl.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('over 6 done items, item removal after reopen, and URL/chatKind updates behave safely', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-todos-gt6-'))
  const file = join(dir, 'TODO.md')
  writeFileSync(
    file,
    [
      '# 工作待办',
      '',
      '## 🔴 需立即回复 / 拍板',
      '- [ ] `[12-24 10:00]` **超六项与链接变化测试**（群A） · 建议交 `code-reviewer` → [PR #90](https://github.com/example/repo/pull/90)',
      ''
    ].join('\n'),
    'utf8'
  )

  const { orca, posted, storage, emitStorageChange } = makeHost({
    todoFilePath: file,
    language: 'zh-CN',
    defaultBot: 'code-reviewer',
    notifyOnUrgent: false,
    inboxAutoComplete: true,
    pollIntervalSec: 60
  })

  let rows = Array.from({ length: 8 }, (_, idx) => ({
    number: 90 + idx,
    title: `子任务 #${90 + idx}`,
    status: idx === 7 ? 'working' : 'done',
    owner: { name: 'code-reviewer' },
    chat: { id: 'c-many', kind: 'chat' },
    description: idx === 0 ? 'https://github.com/example/repo/pull/90' : '',
    updatedAt: 100 + idx
  }))

  const ctrl = createTodoController(
    orca,
    async (args) => {
      const ok = (result: unknown) => ({ ok: true, code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '' })
      if (args[0] === 'bot' && args[1] === 'list') return ok({ bots: [{ name: 'code-reviewer' }] })
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') return ok({ botName: 'code-reviewer', items: rows })
      return { ok: false, code: 1, stdout: '', stderr: '' }
    },
    { enableInboxSync: true }
  )

  try {
    const init = await ctrl.handleLoad({ force: false })
    const hash = hashText(init.filePath).slice(0, 16)
    storage[`dispatchChats:${hash}`] = {
      items: { [init.items[0].id]: { 'code-reviewer': { chatId: 'c-many', updatedAt: 100 } } }
    }
    emitStorageChange()

    // 第 8 条仍在 working，随后全部完成触发自动结项
    await ctrl.syncInbox(true)
    rows = rows.map((r) => ({ ...r, status: 'done' }))
    await ctrl.syncInbox(true)
    const afterAuto = await ctrl.handleLoad({ force: false })
    assert.equal(afterAuto.items[0].checked, true)

    // 手动撤销重开
    await ctrl.handleToggle({
      id: afterAuto.items[0].id,
      expectedRev: afterAuto.items[0].rev,
      checked: false,
      restoreSection: 'urgent',
      expectedFilePath: afterAuto.filePath
    })

    // 刷新第 8 条 updatedAt（会改变前 6 条展示截断集合）+ 移走第 2 条，均不得重新触发自动结项
    rows = rows
      .filter((r) => r.number !== 91)
      .map((r) => (r.number === 97 ? { ...r, updatedAt: 9999 } : r))
    await ctrl.syncInbox(true)
    const afterMutateDone = await ctrl.handleLoad({ force: false })
    assert.equal(afterMutateDone.items[0].checked, false, '超过 6 项重排或关联增减均不得在无真实状态转换时重新自动结项')

    // 仅改变 chatKind（从 chat 变为 home，其他字段不变）必须触发 outcome.changed 并广播刷新
    const postedBefore = posted.length
    rows = rows.map((r) => ({ ...r, chat: { id: 'c-many', kind: 'home' } }))
    await ctrl.syncInbox(true)
    assert.ok(posted.length > postedBefore, '仅 chatKind/URL 发生变化时也应触发刷新广播')
  } finally {
    ctrl.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('todoFilePath read failure fails closed on inboxAutoComplete and same-seed auto-complete preserves sibling state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-todos-pathfail-'))
  const file = join(dir, 'TODO.md')
  writeFileSync(
    file,
    [
      '# 工作待办',
      '',
      '## 🔴 需立即回复 / 拍板',
      '- [ ] `[12-24 10:00]` **同种子任务**（群A） · 建议交 `bot-a`',
      '- [ ] `[12-24 10:00]` **同种子任务**（群A） · 建议交 `bot-b`',
      ''
    ].join('\n'),
    'utf8'
  )

  let throwPathRead = false
  const settings: Record<string, unknown> = {
    todoFilePath: file,
    language: 'zh-CN',
    defaultBot: 'bot-a',
    notifyOnUrgent: false,
    inboxAutoComplete: true,
    pollIntervalSec: 60
  }
  const storage: Record<string, unknown> = {}
  const storageListeners: (() => void)[] = []
  const emitStorageChange = () => {
    for (const fn of storageListeners) fn()
  }
  const orca = {
    log() {},
    settings: {
      async get(key: string) {
        if (key === 'todoFilePath' && throwPathRead) throw new Error('path read failed')
        return settings[key]
      },
      async set(key: string, val: unknown) {
        settings[key] = val
      },
      onDidChange() {
        return { dispose() {} }
      }
    },
    storage: {
      async get(key: string) {
        return storage[key] as JsonValue
      },
      async set(key: string, val: JsonValue) {
        storage[key] = val
      },
      onDidChange(cb: () => void) {
        storageListeners.push(cb)
        return { dispose() {} }
      }
    },
    panels: { post() {}, open() {} },
    host: { async call() { return undefined } }
  } as unknown as OrcaWorkerApi

  let statusA = 'working'
  let statusB = 'done'
  const ctrl = createTodoController(
    orca,
    async (args) => {
      const ok = (result: unknown) => ({ ok: true, code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '' })
      if (args[0] === 'bot' && args[1] === 'list') return ok({ bots: [{ name: 'bot-a' }, { name: 'bot-b' }] })
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        const bot = args[args.indexOf('--bot') + 1]
        return ok({
          botName: bot,
          items: [
            {
              number: bot === 'bot-a' ? 101 : 102,
              title: `任务 ${bot}`,
              status: bot === 'bot-a' ? statusA : statusB,
              owner: { name: bot },
              chat: { id: `chat-${bot}`, kind: 'chat' },
              updatedAt: 100
            }
          ]
        })
      }
      return { ok: false, code: 1, stdout: '', stderr: '' }
    },
    { enableInboxSync: true }
  )

  try {
    const init = await ctrl.handleLoad({ force: false })
    const hash = hashText(init.filePath).slice(0, 16)
    storage[`dispatchChats:${hash}`] = {
      items: {
        [init.items[0].id]: { 'bot-a': { chatId: 'chat-bot-a', updatedAt: 100 } },
        [init.items[1].id]: { 'bot-b': { chatId: 'chat-bot-b', updatedAt: 100 } }
      }
    }
    emitStorageChange()

    // 第 1 轮：item0(bot-a) 为 working，item1(bot-b) 存量 done
    await ctrl.syncInbox(true)

    // 先验证 todoFilePath 读取失败时 inboxAutoComplete 同步 fail-closed
    throwPathRead = true
    await ctrl.onSettingsChangedExternal()
    statusA = 'done'
    await ctrl.syncInbox(true)
    const duringPathFail = await ctrl.handleLoad({ force: false })
    assert.equal(duringPathFail.config.inboxAutoComplete, false)
    assert.equal(duringPathFail.items.every((i) => !i.checked), true, 'todoFilePath 读取失败时不得执行自动结项')

    // 恢复路径读取：item0 自动结项后，同种子 item1 顶替旧 ID 但仍应保持未勾选（不能被误关）
    throwPathRead = false
    await ctrl.onSettingsChangedExternal()
    statusA = 'working'
    await ctrl.syncInbox(true)
    statusA = 'done'
    await ctrl.syncInbox(true)
    await ctrl.syncInbox(true)
    const afterSwap = await ctrl.handleLoad({ force: false })
    assert.equal(afterSwap.items.filter((i) => i.checked).length, 1, '只有真实发生状态转换的第 1 条同种子待办应自动结项')
    assert.equal(afterSwap.items.filter((i) => !i.checked).length, 1, '换号后的第 2 条同种子待办不得被连带误关')
  } finally {
    ctrl.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('removing an active item, stale TTL cache after CLI error, or deleting active same-seed item never false-completes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-todos-r3-'))
  const file = join(dir, 'TODO.md')
  writeFileSync(
    file,
    [
      '# 工作待办',
      '',
      '## 🔴 需立即回复 / 拍板',
      '- [ ] `[12-24 10:00]` **移除未完成项与错后缓存**（群A） · 建议交 `bot-a`',
      '- [ ] `[12-24 10:05]` **同种子删除项**（群B） · 建议交 `bot-b`',
      '- [ ] `[12-24 10:05]` **同种子删除项**（群B） · 建议交 `bot-c`',
      ''
    ].join('\n'),
    'utf8'
  )

  const { orca, storage, emitStorageChange } = makeHost({
    todoFilePath: file,
    language: 'zh-CN',
    defaultBot: 'bot-a',
    notifyOnUrgent: false,
    inboxAutoComplete: true,
    pollIntervalSec: 60
  })

  let botAItems = [
    { number: 201, title: '已完成子项', status: 'done', owner: { name: 'bot-a' }, chat: { id: 'c-a', kind: 'chat' }, updatedAt: 100 },
    { number: 202, title: '进行中子项', status: 'working', owner: { name: 'bot-a' }, chat: { id: 'c-a', kind: 'chat' }, updatedAt: 100 }
  ]
  let failA = false

  const ctrl = createTodoController(
    orca,
    async (args) => {
      const ok = (result: unknown) => ({ ok: true, code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '' })
      if (args[0] === 'bot' && args[1] === 'list') return ok({ bots: [{ name: 'bot-a' }, { name: 'bot-b' }, { name: 'bot-c' }] })
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        const bot = args[args.indexOf('--bot') + 1]
        if (bot === 'bot-a') {
          if (failA) return { ok: false, code: 1, stdout: '', stderr: 'timeout' }
          return ok({ botName: 'bot-a', items: botAItems })
        }
        if (bot === 'bot-b') {
          return ok({
            botName: 'bot-b',
            items: [{ number: 203, title: '活跃 B', status: 'working', owner: { name: 'bot-b' }, chat: { id: 'c-b', kind: 'chat' }, updatedAt: 100 }]
          })
        }
        return ok({
          botName: 'bot-c',
          items: [{ number: 204, title: '存量 C', status: 'done', owner: { name: 'bot-c' }, chat: { id: 'c-c', kind: 'chat' }, updatedAt: 100 }]
        })
      }
      return { ok: false, code: 1, stdout: '', stderr: '' }
    },
    { enableInboxSync: true }
  )

  try {
    const init = await ctrl.handleLoad({ force: false })
    const hash = hashText(init.filePath).slice(0, 16)
    storage[`dispatchChats:${hash}`] = {
      items: {
        [init.items[0].id]: { 'bot-a': { chatId: 'c-a', updatedAt: 100 } },
        [init.items[1].id]: { 'bot-b': { chatId: 'c-b', updatedAt: 100 } },
        [init.items[2].id]: { 'bot-c': { chatId: 'c-c', updatedAt: 100 } }
      }
    }
    emitStorageChange()

    // 第 1 轮：任务一观测到 #202=working；任务二观测到 #203=working；任务三存量 #204=done
    await ctrl.syncInbox(true)

    // 场景 1：#202 被移除而非完成（仅剩 #201=done），不得误自动结项
    botAItems = [botAItems[0]]
    await ctrl.syncInbox(true)
    const afterRemoved = await ctrl.handleLoad({ force: false })
    assert.equal(afterRemoved.items[0].checked, false, '未完成关联项消失而非转为 done 时不得自动结项')

    // 场景 2：删除同种子第 1 条活跃待办后，第 2 条顶替旧 ID 但关联存量 done，绝不得被误关
    await ctrl.handleDelete({
      id: afterRemoved.items[1].id,
      expectedRev: afterRemoved.items[1].rev,
      expectedFilePath: afterRemoved.filePath
    })
    await ctrl.syncInbox(true)
    const afterDelete = await ctrl.handleLoad({ force: false })
    assert.equal(afterDelete.items.find((i) => i.title === '同种子删除项')!.checked, false, '删除活跃同种子待办后不得将活跃标记遗留给顶替 ID 的存量 done 兄弟项')

    // 场景 3：先将 #202 恢复为 done 但强制拉取失败，随后在 30s TTL 内非强制轮询不得复用失败缓存自动结项
    botAItems = [botAItems[0], { number: 202, title: '进行中子项', status: 'done', owner: { name: 'bot-a' }, chat: { id: 'c-a', kind: 'chat' }, updatedAt: 200 }]
    failA = true
    await ctrl.syncInbox(true)
    await ctrl.syncInbox(false)
    const afterStaleTtl = await ctrl.handleLoad({ force: false })
    assert.equal(afterStaleTtl.items[0].checked, false, 'CLI 失败后 TTL 内非强制轮询仍须重新拉取成功，不得凭旧缓存自动结项')
  } finally {
    ctrl.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('面板活动与自动结项分别控制轮询，隐藏仍能结项，过期心跳不会常驻', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-activity-'))
  const file = join(dir, 'TODO.md')
  const idle = () => new Promise<void>(resolve => setImmediate(resolve))
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.UTC(2026, 0, 1) })
  try {
    for (const auto of [false, true]) {
      writeFileSync(file, [
        '## 🔵 进行中 / 跟进中',
        '- [ ] **进行中** · 建议交 `active`',
        '## 🟡 普通待办',
        '- [ ] **旧建议** · 建议交 `old`',
        '- [ ] **已绑定**'
      ].join('\n'))
      const { orca, storage, emitStorageChange } = makeHost({ todoFilePath: file, inboxAutoComplete: auto, pollIntervalSec: 120 })
      const calls: string[] = []
      let status = 'working'
      const ctrl = createTodoController(orca, async args => {
        const bot = args[args.indexOf('--bot') + 1]
        if (args[1] === 'item') calls.push(bot)
        const result = args[1] === 'list'
          ? { bots: ['old', 'active', 'bound'].map(name => ({ name })) }
          : { botName: bot, items: [{ number: 1, title: 'linked', status, chatId: 'saved' }] }
        return { ok: true, code: 0, stdout: JSON.stringify({ result }), stderr: '' }
      }, { enableInboxSync: true })
      try {
        const board = await ctrl.handleLoad()
        await idle()
        assert.deepEqual(calls, auto ? ['active'] : [])
        const bound = board.items[2]
        storage['dispatchChats:' + hashText(board.filePath).slice(0, 16)] = {
          items: { [bound.id]: { bound: { chatId: 'saved', updatedAt: 1 } } }
        }
        emitStorageChange()
        calls.length = 0
        await ctrl.setPanelActive('first', true)
        await idle()
        assert.deepEqual(calls, ['active', 'bound'])
        await ctrl.setPanelActive('second', true)
        await ctrl.setPanelActive('first', false)
        mock.timers.tick(30_000)
        await idle()
        assert.deepEqual(calls, ['active', 'bound', 'active', 'bound'])
        await ctrl.setPanelActive('second', false)
        status = 'done'
        calls.length = 0
        mock.timers.tick(59_999)
        await idle()
        assert.deepEqual(calls, [])
        mock.timers.tick(1)
        await idle()
        assert.deepEqual(calls, auto ? ['active', 'bound'] : [])
        assert.equal((await ctrl.handleLoad()).items.find(i => i.title === bound.title)?.checked, auto)
        if (!auto) {
          await ctrl.handleLoad({ force: true })
          await idle()
          assert.deepEqual(calls, ['active', 'bound'])
          await ctrl.setPanelActive('lost', true)
          await idle()
          calls.length = 0
          mock.timers.tick(50_000)
          await idle()
          mock.timers.tick(60_000)
          await idle()
          assert.ok(calls.length <= 2)
        }
      } finally {
        ctrl.stop()
      }
    }
  } finally {
    mock.timers.reset()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('慢速 Bot 发现结束后为已激活面板补首轮 URL 匹配，未命中的旧建议不常驻', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-discovery-'))
  const file = join(dir, 'TODO.md')
  const url = 'https://github.com/example/repo/issues/2'
  writeFileSync(file, [
    '## Todo',
    '- [ ] **linked** · 建议交 `linked` → [issue](' + url + ')',
    '- [ ] **old** · 建议交 `old`'
  ].join('\n'))
  const { orca } = makeHost({ todoFilePath: file, inboxAutoComplete: false })
  let release!: () => void
  const discovery = new Promise<void>(resolve => { release = resolve })
  const calls: string[] = []
  const ctrl = createTodoController(orca, async args => {
    if (args[1] === 'list') await discovery
    const bot = args[args.indexOf('--bot') + 1]
    if (args[1] === 'item') calls.push(bot)
    const result = args[1] === 'list' ? { bots: [{ name: 'old' }, { name: 'linked' }] }
      : { botName: bot, items: bot === 'old' ? [] : [{ number: 1, title: 'linked', description: url, status: 'working' }] }
    return { ok: true, code: 0, stdout: JSON.stringify({ result }), stderr: '' }
  }, { enableInboxSync: true })
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.UTC(2026, 0, 1) })
  try {
    await ctrl.setPanelActive('first', true)
    assert.deepEqual(calls, [])
    release()
    await new Promise(resolve => setImmediate(resolve))
    const board = await ctrl.handleLoad()
    assert.equal(board.itemInbox?.[board.items[0].id]?.primary.status, 'working')
    calls.length = 0
    mock.timers.tick(30_000)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(calls, ['linked'])
  } finally {
    mock.timers.reset()
    ctrl.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('隐藏时开启自动结项丢弃关闭期间的 working，只处理新基线后的完成', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'inbox-enable-'))
  const file = join(dir, 'TODO.md')
  const url = 'https://github.com/example/repo/issues/42'
  writeFileSync(file, '## Todo\n- [ ] **linked** · 建议交 `bot` → [issue](' + url + ')\n')
  const { orca, settings } = makeHost({ todoFilePath: file, inboxAutoComplete: false })
  let status = 'working'
  const ctrl = createTodoController(orca, async args => {
    const result = args[1] === 'list' ? { bots: [{ name: 'bot' }] }
      : { botName: 'bot', items: [{ number: 42, title: 'linked', description: url, status }] }
    return { ok: true, code: 0, stdout: JSON.stringify({ result }), stderr: '' }
  }, { enableInboxSync: true })
  try {
    await ctrl.setPanelActive('panel', true)
    await new Promise(resolve => setImmediate(resolve))
    const board = await ctrl.handleLoad()
    const id = board.items[0].id
    assert.equal(board.itemInbox?.[id]?.primary.status, 'working')
    await ctrl.setPanelActive('panel', false)
    status = 'done'
    settings.inboxAutoComplete = true
    await ctrl.onSettingsChangedExternal()
    await new Promise(resolve => setImmediate(resolve))
    const baseline = await ctrl.handleLoad()
    assert.equal(baseline.items[0].checked, false)
    assert.equal(baseline.itemInbox?.[id]?.primary.status, 'done')
    status = 'working'
    await ctrl.syncInbox(true)
    status = 'done'
    await ctrl.syncInbox(true)
    assert.equal((await ctrl.handleLoad()).items[0].checked, true)
  } finally {
    ctrl.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})
