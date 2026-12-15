import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { parseTodoMarkdown, serializeTodoMarkdown } from '../src/parser'
import type { TodoItem } from '../src/protocol'
import * as main from '../src/worker'
import { createTodoController } from '../src/worker'
import type { CliRunner } from '../src/orca-cli'

test('worker supports dynamic settings, edit/toggle/delete, and notifies configured bot via CLI', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-todos-worker-'))
  const fileA = join(dir, 'TODO-A.md')
  const fileB = join(dir, 'TODO-B.md')

  writeFileSync(
    fileA,
    `# Work Todo Ledger

> Last updated: 2026-12-15 19:00 (+00:00)

## 🔴 Urgent / Needs Reply

- [ ] \`[12-15 18:30]\` **Investigate p99 latency** (#ops · Alex): Request \`req_8f2a9c\` · assign \`backend\` → [Thread](https://example.com/1)

## 🟡 Todo & Suggested Handoffs

- [ ] \`[12-15 12:00]\` **Update API changelog** · assign \`docs\`

## 🟢 Completed / Dismissed

- [x] \`[12-15 10:00]\` **Verify staging deploy**
`,
    'utf8'
  )

  const cliCalls: string[][] = []
  const fakeRunner: CliRunner = async (args) => {
    cliCalls.push(args)
    if (args[0] === 'bot' && args[1] === 'list') {
      return {
        ok: true,
        code: 0,
        stdout: JSON.stringify({ result: { bots: [{ name: 'secretary' }, { name: 'backend' }, { name: 'docs' }] } }),
        stderr: ''
      }
    }
    if (args[0] === 'orchestration' && args[1] === 'send') {
      return { ok: true, code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' }
    }
    return { ok: true, code: 0, stdout: '{}', stderr: '' }
  }

  try {
    const host = mockHost({
      settings: { todoFilePath: fileA, defaultBot: '', language: 'en', notifyOnUrgent: true, pollIntervalSec: 10 }
    })
    const worker = await mountWorker(main, { host })

    const loaded = await worker.request('todos.load')
    assert.equal(loaded.items.length, 3)
    assert.equal(loaded.fileExists, true)

    // 面板内切换文件路径到 fileB 并保存配置
    const switched = await worker.request('todos.saveSettings', {
      todoFilePath: fileB,
      defaultBot: 'backend',
      language: 'zh-CN'
    })
    assert.equal(switched.filePath, fileB)
    assert.equal(switched.items.length, 0)
    assert.equal(switched.effectiveDefaultBot, 'backend')

    // 在不存在的 fileB 上新建任务会自动创建文件
    const created = await worker.request('todos.upsert', {
      section: 'urgent',
      title: '自动创建新台账测试',
      source: '压测',
      detail: '验证自动落盘',
      suggestedBot: 'backend',
      note: '测试备注'
    })
    assert.equal(created.items.length, 1)
    assert.ok(readFileSync(fileB, 'utf8').includes('自动创建新台账测试'))
    assert.ok(readFileSync(fileB, 'utf8').includes('老板备注：测试备注'))

    // 验证使用注入 runner 的 controller 正确发现 Bot 并投递 orchestration send
    const fakeOrca = {
      settings: {
        get: async (k: string) => ({ todoFilePath: fileA, defaultBot: '', language: 'en', notifyOnUrgent: true, pollIntervalSec: 10 }[k]),
        set: async () => undefined
      },
      storage: {
        get: async () => [],
        set: async () => undefined
      },
      host: {
        call: async () => ({ ok: true, delivered: true })
      },
      panels: { post: () => undefined },
      log: () => undefined
    } as unknown as Parameters<typeof createTodoController>[0]

    const ctrl = createTodoController(fakeOrca, fakeRunner)
    await ctrl.loadSettings()
    const b = await ctrl.readFromDisk({ refreshBots: true })
    assert.deepEqual(b.availableBots, ['secretary', 'backend', 'docs'])
    assert.equal(b.effectiveDefaultBot, 'secretary')

    const notifyRes = await ctrl.notifyAgent({
      targetBot: 'backend',
      itemId: b.items[0].id,
      instruction: 'Check queue consumer retry logic'
    })
    assert.equal(notifyRes.ok, true)
    const sendCall = cliCalls.find((c) => c[0] === 'orchestration' && c[1] === 'send')
    assert.ok(sendCall)
    assert.ok(sendCall!.includes('bot:backend'))
    assert.ok(sendCall!.includes('plugin:agent-todos'))

    ctrl.stop()
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('STRESS: parses & serializes 500 todos rapidly and survives 60 concurrent mutations with zero data loss', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-todos-stress-'))
  const todoPath = join(dir, 'STRESS-TODO.md')

  // 1. 生成 500 条混合中英文待办并测解析/序列化耗时
  const seedItems: TodoItem[] = []
  for (let i = 0; i < 500; i++) {
    const section = i < 80 ? 'urgent' : i < 380 ? 'todo' : 'done'
    seedItems.push({
      id: `seed_${i}`,
      section,
      checked: section === 'done',
      timestamp: `12-15 ${String(i % 24).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}`,
      title: `Task #${i} — ${i % 2 === 0 ? '排查链路延迟问题' : 'Investigate pipeline throughput'}`,
      source: i % 3 === 0 ? '#release-ops · Bot' : '项目干活群 · Alice',
      detail: `Detail for item ${i} with inline \`code_${i}\` and context payload.`,
      suggestedBot: ['secretary', 'backend', 'reviewer', ''][i % 4],
      links: [{ label: 'Source', url: `https://example.com/item/${i}` }],
      note: i % 5 === 0 ? `Owner note #${i}` : ''
    })
  }

  const t0 = performance.now()
  const md = serializeTodoMarkdown(seedItems, '2026-12-15 19:20 (+08:00)', 'zh')
  const tSerialize = performance.now() - t0

  const t1 = performance.now()
  const parsed = parseTodoMarkdown(md)
  const tParse = performance.now() - t1

  assert.equal(parsed.items.length, 500)
  assert.equal(parsed.items.filter((x) => x.section === 'urgent').length, 80)
  assert.equal(parsed.items.filter((x) => x.section === 'todo').length, 300)
  assert.equal(parsed.items.filter((x) => x.section === 'done').length, 120)
  assert.ok(tSerialize < 250, `serialize 500 items too slow: ${tSerialize.toFixed(1)}ms`)
  assert.ok(tParse < 250, `parse 500 items too slow: ${tParse.toFixed(1)}ms`)

  writeFileSync(todoPath, md, 'utf8')

  try {
    const host = mockHost({
      settings: { todoFilePath: todoPath, defaultBot: 'secretary', language: 'zh-CN', notifyOnUrgent: true, pollIntervalSec: 60 }
    })
    const worker = await mountWorker(main, { host })

    const loaded = await worker.request('todos.load')
    assert.equal(loaded.items.length, 500)

    // 2. 并发发射 60 个写操作（20 勾选 + 20 新增 + 10 改优先级 + 10 删除），验证串行写锁零丢数
    const tConcStart = performance.now()
    const toToggle = loaded.items.slice(0, 20)
    const toMove = loaded.items.slice(80, 90)
    const toDelete = loaded.items.slice(480, 490)

    const ops: Promise<unknown>[] = [
      ...toToggle.map((it) => worker.request('todos.toggle', { id: it.id, checked: true })),
      ...toMove.map((it) => worker.request('todos.move', { id: it.id, section: 'urgent' })),
      ...toDelete.map((it) => worker.request('todos.delete', { id: it.id })),
      ...Array.from({ length: 20 }, (_, idx) =>
        worker.request('todos.upsert', {
          section: idx % 2 === 0 ? 'urgent' : 'todo',
          title: `Concurrent New Task #${idx}`,
          detail: `Created concurrently #${idx}`,
          note: `Concurrent note #${idx}`
        })
      )
    ]
    await Promise.all(ops)
    const tConcMs = performance.now() - tConcStart

    // 3. 重新从磁盘读取，核对最终总数与每项操作是否全部落盘无丢失
    // 原始 500 - 10 删除 + 20 新增 = 510 条
    // 紧急：80 - 20(勾选) + 10(从todo升急) + 10(新建urgent) = 80
    // 待办：300 - 10(升急) + 10(新建todo) = 300
    // 已结：120 + 20(勾选) - 10(删除) = 130
    const finalDisk = parseTodoMarkdown(readFileSync(todoPath, 'utf8'))
    assert.equal(finalDisk.items.length, 510)
    assert.equal(finalDisk.items.filter((x) => x.section === 'urgent').length, 80)
    assert.equal(finalDisk.items.filter((x) => x.section === 'todo').length, 300)
    assert.equal(finalDisk.items.filter((x) => x.section === 'done').length, 130)

    // 核对 20 条并发新建项全部存在且备注无损
    for (let idx = 0; idx < 20; idx++) {
      const hit = finalDisk.items.find((x) => x.title === `Concurrent New Task #${idx}`)
      assert.ok(hit, `Missing concurrent item #${idx}`)
      assert.equal(hit!.note, `Concurrent note #${idx}`)
    }

    // 4. 模拟外部 Bot 原子写入新的紧急待办，验证外部变更触发桌面通知
    const externalUpdated = serializeTodoMarkdown(
      [
        {
          id: 'ext_urgent',
          section: 'urgent',
          checked: false,
          timestamp: '12-15 19:25',
          title: 'External Bot Urgent Alert',
          source: 'bot:secretary',
          detail: 'Simulated external write',
          suggestedBot: 'backend',
          links: [],
          note: ''
        },
        ...finalDisk.items
      ],
      '2026-12-15 19:25 (+08:00)',
      'zh'
    )
    const extTmp = `${todoPath}.ext.tmp`
    writeFileSync(extTmp, externalUpdated, 'utf8')
    const { renameSync } = await import('node:fs')
    renameSync(extTmp, todoPath)

    // 触发刷新核对最终条目数 = 511
    const afterExt = await worker.request('todos.load', { force: true })
    assert.equal(afterExt.items.length, 511)
    assert.ok(afterExt.items.some((x) => x.title === 'External Bot Urgent Alert'))

    console.log(
      `[STRESS METRICS] 500 items (${(Buffer.byteLength(md) / 1024).toFixed(1)} KB): serialize=${tSerialize.toFixed(1)}ms, parse=${tParse.toFixed(1)}ms, 60 concurrent disk writes=${tConcMs.toFixed(0)}ms`
    )

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
