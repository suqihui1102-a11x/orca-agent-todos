import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { parseTodoMarkdown, serializeTodoMarkdown } from '../src/parser'
import type { CliRunner } from '../src/orca-cli'
import type { TodoBoard, TodoItem } from '../src/protocol'
import * as main from '../src/worker'
import { createTodoController } from '../src/worker'
import { createBotService, findMatchingBotChat } from '../src/worker/bots'
import { createDispatchChatStore, type LedgerChatBindings, uniqueAnchors } from '../src/worker/chats'
import { hashText } from '../src/worker/disk'
import { coalesceChanges, createPendingStore } from '../src/worker/pending'
import { createStatusService } from '../src/worker/status'

function makeFakeOrca(opts: {
  settingsMap: Record<string, unknown>
  storageMap?: Map<string, unknown>
  storageGetError?: () => Error | null
  storageSetError?: () => Error | null
  onHostCall?: (method: string, params: unknown) => void
  onPanelPost?: (event: string, payload: unknown) => void
}) {
  const store = opts.storageMap ?? new Map<string, unknown>()
  return {
    settings: {
      get: async (k: string) => opts.settingsMap[k],
      set: async (k: string, v: unknown) => {
        opts.settingsMap[k] = v
      }
    },
    storage: {
      get: async (k: string) => {
        const err = opts.storageGetError?.()
        if (err) throw err
        return store.has(k) ? store.get(k) : null
      },
      set: async (k: string, v: unknown) => {
        const err = opts.storageSetError?.()
        if (err) throw err
        store.set(k, v)
      }
    },
    host: {
      call: async (method: string, params: unknown) => {
        opts.onHostCall?.(method, params)
        return { ok: true, delivered: true }
      }
    },
    panels: {
      post: (event: string, payload: unknown) => {
        opts.onPanelPost?.(event, payload)
      }
    },
    log: () => undefined
  } as unknown as Parameters<typeof createTodoController>[0]
}

test('worker supports dynamic settings, local-only bot discovery (spaces/CJK), exact lastMutatedId, and CLI dispatch', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agent-todos-worker-')))
  const fileA = join(dir, 'TODO-A.md')
  const fileB = join(dir, 'TODO-B.md')

  writeFileSync(
    fileA,
    `# Work Todo Ledger

> Last updated: 2026-12-15 19:00 (+00:00)

## 🔴 Urgent / Needs Reply

- [ ] \`[12-15 18:30]\` **Report** (#ops · Owner): Urgent report A · assign \`backend\` → [Thread](https://example.com/1)

## 🟡 Todo & Suggested Handoffs

- [ ] \`[12-15 12:00]\` **Update API changelog** · assign \`docs\`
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
        stdout: JSON.stringify({
          result: {
            bots: [
              { name: 'secretary' },
              { name: 'New bot' },
              { name: '研发助手', server: { on: 'local' } },
              { name: 'paired-object', server: { on: 'other-host' } },
              { name: 'remote-host', hostId: 'other-host' },
              { name: 'remote-bot', remote: true },
              { name: 'paired-bot', server: 'paired-mac' }
            ]
          }
        }),
        stderr: ''
      }
    }
    if (args[0] === 'orchestration' && args[1] === 'send') {
      return { ok: true, code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' }
    }
    return { ok: true, code: 0, stdout: '{}', stderr: '' }
  }

  let worker: Awaited<ReturnType<typeof mountWorker>> | undefined
  try {
    const host = mockHost({
      settings: { agentAccess: 'read-write', todoFilePath: fileA, defaultBot: '', language: 'en', notifyOnUrgent: true, pollIntervalSec: 60 }
    })
    worker = await mountWorker(main, { host })

    const loaded = await worker.request('todos.load')
    assert.equal(loaded.items.length, 2)
    assert.equal(loaded.fileExists, true)

    // 同名新建（且含 ** 包裹）：lastMutatedId 必须精确命中新建的 todo 条目而非旧 urgent 条目
    const dupCreated = await worker.request('todos.upsert', {
      expectedFilePath: fileA,
      section: 'todo',
      title: '**Report**',
      detail: 'Brand new todo report B'
    })
    assert.ok(dupCreated.lastMutatedId)
    const createdItem = dupCreated.items.find((i) => i.id === dupCreated.lastMutatedId)!
    assert.equal(createdItem.section, 'todo')
    assert.equal(createdItem.detail, 'Brand new todo report B')

    // 切换台账到不存在的 fileB 并新建任务
    const switched = await worker.request('todos.saveSettings', {
      todoFilePath: fileB,
      defaultBot: 'New bot',
      language: 'zh-CN'
    })
    assert.equal(switched.filePath, fileB)
    assert.equal(switched.items.length, 0)
    assert.equal(switched.effectiveDefaultBot, 'New bot')

    const createdB = await worker.request('todos.upsert', {
      expectedFilePath: fileB,
      section: 'urgent',
      title: '自动创建新台账测试',
      note: '测试备注'
    })
    assert.equal(createdB.items.length, 1)
    assert.ok(readFileSync(fileB, 'utf8').includes('老板备注：测试备注'))

    // 验证本地 Bot 发现保留空格与中文名，并剔除远端 paired bot
    const fakeOrca = makeFakeOrca({
      settingsMap: { todoFilePath: fileA, defaultBot: '', language: 'en', notifyOnUrgent: true, pollIntervalSec: 60 }
    })
    const ctrl = createTodoController(fakeOrca, fakeRunner)
    await ctrl.start()
    const b = await ctrl.handleLoad({ force: true })
    assert.deepEqual(b.availableBots, ['secretary', 'New bot', '研发助手'])
    assert.equal(b.effectiveDefaultBot, 'secretary')

    const notifyRes = await ctrl.notifyAgent({
      targetBot: 'New bot',
      itemId: b.items[0].id,
      expectedItemRev: b.items[0].rev,
      expectedFilePath: fileA,
      instruction: 'Check queue consumer retry logic'
    })
    assert.equal(notifyRes.ok, true)
    const sendCall = cliCalls.find((c) => c[0] === 'orchestration' && c[1] === 'send')
    assert.ok(sendCall?.includes('bot:New bot'))

    ctrl.stop()
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker?.deactivate()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SECURITY & INTEGRITY: blocks write on EACCES, isolates ledgers & repointed symlinks, preserves multi-hop dangling symlinks & 0600, guards unclosed fence & openRawFile', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agent-todos-sec-')))
  const fileA = join(dir, 'A.md')
  const fileB = join(dir, 'B.md')
  const realTarget = join(dir, 'real-target.md')
  const realTargetY = join(dir, 'real-target-Y.md')
  const symLinkPath = join(dir, 'link-todo.md')
  const hopLink1 = join(dir, 'hop1.md')
  const hopLink2 = join(dir, 'hop2.md')
  const missingFinal = join(dir, 'final-missing.md')
  const unclosedFenceFile = join(dir, 'unclosed.md')
  const badScript = join(dir, 'danger.sh')

  writeFileSync(fileA, '# A\n\n## 🟡 Todo\n\n- [ ] **Secret A**: Private item\n', { encoding: 'utf8', mode: 0o600 })
  writeFileSync(fileB, '# B\n\n## 🟡 Todo\n\n- [ ] **Public B**: Work item\n', { encoding: 'utf8', mode: 0o600 })
  writeFileSync(realTarget, '# Sym\n\n## 🟡 Todo\n\n- [ ] **Symlink task X**: Keep symlink intact\n', {
    encoding: 'utf8',
    mode: 0o600
  })
  writeFileSync(realTargetY, '# Sym Y\n\n## 🟡 Todo\n\n- [ ] **Symlink task Y**: Target Y\n', {
    encoding: 'utf8',
    mode: 0o600
  })
  chmodSync(realTarget, 0o600)
  symlinkSync(realTarget, symLinkPath)
  // 多级悬空软链：hop1.md -> hop2.md -> final-missing.md
  symlinkSync(missingFinal, hopLink2)
  symlinkSync(hopLink2, hopLink1)
  writeFileSync(unclosedFenceFile, '# Broken\n\n## 🟡 Todo\n\n- [ ] **Task U**\n\n## Notes\n\n~~~md\nunclosed\n', 'utf8')
  writeFileSync(badScript, '#!/bin/sh\necho nope\n', 'utf8')

  const settingsMap: Record<string, unknown> = {
    todoFilePath: fileA,
    defaultBot: 'botA',
    language: 'en',
    notifyOnUrgent: true,
    pollIntervalSec: 60
  }
  const storageMap = new Map<string, unknown>()
  const sentPayloads: string[] = []
  const fakeRunner: CliRunner = async (args) => {
    if (args[0] === 'bot') {
      return { ok: true, code: 0, stdout: JSON.stringify({ result: { bots: [{ name: 'botA' }, { name: 'botB' }] } }), stderr: '' }
    }
    if (args[0] === 'orchestration') {
      const bodyIdx = args.indexOf('--body')
      if (bodyIdx >= 0) sentPayloads.push(args[bodyIdx + 1])
      return { ok: true, code: 0, stdout: '{}', stderr: '' }
    }
    return { ok: false, code: 1, stdout: '', stderr: 'not in worktree' }
  }

  const fakeOrca = makeFakeOrca({ settingsMap, storageMap })
  const ctrl = createTodoController(fakeOrca, fakeRunner)

  try {
    await ctrl.start()

    // 1. 跨台账隔离：在 A 编辑后切到 B，A 的 pendingChanges 绝不串进 B，陈旧 expectedFilePath 必须被拒
    const boardA = await ctrl.handleLoad()
    await ctrl.handleToggle({ id: boardA.items[0].id, expectedFilePath: fileA })
    const afterToggleA = await ctrl.handleLoad()
    assert.equal(afterToggleA.pendingChanges.length, 1)

    const boardB = await ctrl.handleSaveSettings({ todoFilePath: fileB, defaultBot: 'botB' })
    assert.equal(boardB.pendingChanges.length, 0)

    const staleWrite = await ctrl.handleUpsert({
      expectedFilePath: fileA,
      section: 'urgent',
      title: 'Stale write from A'
    })
    assert.ok(staleWrite.conflict)
    assert.ok(!readFileSync(fileB, 'utf8').includes('Stale write from A'))

    // 2. 软链与 0600 权限保留，且软链改指 Y 后立即隔离 X 的 pendingChanges 与写入校验
    const symInit = await ctrl.handleSaveSettings({ todoFilePath: symLinkPath })
    assert.equal(symInit.filePath, realTarget)
    const symBoard = await ctrl.handleUpsert({
      expectedFilePath: symInit.filePath,
      section: 'todo',
      title: 'Added via symlink'
    })
    assert.ok(!symBoard.conflict)
    assert.equal(lstatSync(symLinkPath).isSymbolicLink(), true)
    assert.ok(readFileSync(realTarget, 'utf8').includes('Added via symlink'))
    assert.equal(statSync(realTarget).mode & 0o777, 0o600)
    assert.equal(symBoard.pendingChanges.length, 1)

    // 将固定软链 symLinkPath 改指向 realTargetY：Y 的待同步队列必须为 0，且拿 X 的 filePath 写会被拒
    unlinkSync(symLinkPath)
    symlinkSync(realTargetY, symLinkPath)
    const symBoardY = await ctrl.handleLoad()
    assert.equal(symBoardY.filePath, realTargetY)
    assert.equal(symBoardY.pendingChanges.length, 0)
    const staleSymWrite = await ctrl.handleUpsert({
      expectedFilePath: realTarget,
      section: 'todo',
      title: 'Must not write X draft into Y'
    })
    assert.ok(staleSymWrite.conflict)
    assert.ok(!readFileSync(realTargetY, 'utf8').includes('Must not write X draft into Y'))

    // 3. 多级悬空软链写入：创建最终缺失文件，中间链接 hop1/hop2 全部保持为软链不被替换为普通文件
    const hopInit = await ctrl.handleSaveSettings({ todoFilePath: hopLink1 })
    assert.equal(hopInit.filePath, missingFinal)
    const hopWritten = await ctrl.handleUpsert({
      expectedFilePath: hopInit.filePath,
      section: 'todo',
      title: 'Created through multi-hop symlink'
    })
    assert.ok(!hopWritten.conflict)
    assert.equal(lstatSync(hopLink1).isSymbolicLink(), true)
    assert.equal(lstatSync(hopLink2).isSymbolicLink(), true)
    assert.equal(existsSync(missingFinal), true)
    assert.ok(readFileSync(missingFinal, 'utf8').includes('Created through multi-hop symlink'))

    // 4. 未闭合代码围栏必须拒绝写入，避免新分区写进围栏导致任务丢失
    const brokenInit = await ctrl.handleSaveSettings({ todoFilePath: unclosedFenceFile })
    const brokenToggle = await ctrl.handleToggle({
      id: brokenInit.items[0].id,
      expectedRev: brokenInit.items[0].rev,
      expectedFilePath: brokenInit.filePath
    })
    assert.ok(brokenToggle.conflict?.includes('unclosed Markdown code fence'))
    assert.ok(readFileSync(unclosedFenceFile, 'utf8').includes('- [ ] **Task U**'))

    // 5. openRawFile 拒绝非文档后缀文件（如 .sh）
    await ctrl.handleSaveSettings({ todoFilePath: badScript })
    const openBad = await ctrl.openRawFile()
    assert.equal(openBad.ok, false)
    assert.ok(openBad.error?.includes('Refusing to open non-document'))

    // 6. EACCES 不可读时严禁覆盖原文件，且明确返回 error + conflict（绝不误报成功）
    if (process.getuid?.() !== 0) {
      await ctrl.handleSaveSettings({ todoFilePath: fileB })
      chmodSync(fileB, 0o000)
      const blocked = await ctrl.handleUpsert({
        expectedFilePath: fileB,
        section: 'urgent',
        title: 'Must not wipe unreadable file'
      })
      assert.ok(blocked.error)
      assert.ok(blocked.conflict)
      chmodSync(fileB, 0o600)
      const intact = readFileSync(fileB, 'utf8')
      assert.ok(intact.includes('Public B'))
      assert.ok(!intact.includes('Must not wipe unreadable file'))
    }

    ctrl.stop()
  } finally {
    try {
      chmodSync(fileB, 0o600)
    } catch {
      // ignore
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('CONCURRENCY & CONFLICTS: blocks stale rev edits/dispatches, selective pending ack, storage errors, broadcast, legacy upgrade, and Undo urgent restore', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agent-todos-conc-')))
  const nestedPath = join(dir, 'nested', 'TODO.md')

  const settingsMap: Record<string, unknown> = {
    todoFilePath: nestedPath,
    defaultBot: 'secretary',
    language: 'en',
    notifyOnUrgent: true,
    pollIntervalSec: 60
  }
  const storageMap = new Map<string, unknown>()
  let failStorageGet = false
  let releaseSend!: () => void
  let sendStarted!: () => void
  const sendStartedPromise = new Promise<void>((r) => {
    sendStarted = r
  })
  const sendGate = new Promise<void>((r) => {
    releaseSend = r
  })
  const broadcasts: TodoBoard[] = []
  const notifications: unknown[] = []

  const fakeOrca = makeFakeOrca({
    settingsMap,
    storageMap,
    storageGetError: () => (failStorageGet ? new Error('disk_io_err') : null),
    onHostCall: (method, params) => {
      if (method === 'notifications.show') notifications.push(params)
    },
    onPanelPost: (ev, payload) => {
      if (ev === 'todos.changed') broadcasts.push(payload as TodoBoard)
    }
  })

  const sentBodies: string[] = []
  const fakeRunner: CliRunner = async (args) => {
    if (args[0] === 'bot') {
      return { ok: true, code: 0, stdout: JSON.stringify({ result: { bots: [{ name: 'secretary' }] } }), stderr: '' }
    }
    if (args[0] === 'orchestration' && args[1] === 'send') {
      const bi = args.indexOf('--body')
      if (bi >= 0) sentBodies.push(args[bi + 1])
      if (sentBodies.length === 1) {
        sendStarted()
        await sendGate
      }
      return { ok: true, code: 0, stdout: '{}', stderr: '' }
    }
    return { ok: true, code: 0, stdout: '{}', stderr: '' }
  }

  const ctrl = createTodoController(fakeOrca, fakeRunner)

  try {
    await ctrl.start()

    // 1. 首次写入自动建目录并创建文件
    const b1 = await ctrl.handleUpsert({
      expectedFilePath: nestedPath,
      section: 'urgent',
      title: 'Urgent Task A',
      detail: 'Initial detail'
    })
    assert.equal(existsSync(nestedPath), true)
    const itemA = b1.items[0]
    assert.equal(itemA.section, 'urgent')

    // 2. Undo 恢复原优先级：urgent -> done -> Undo(restoreSection: 'urgent') -> urgent
    const afterDone = await ctrl.handleToggle({
      id: itemA.id,
      expectedRev: itemA.rev,
      checked: true,
      expectedFilePath: nestedPath
    })
    assert.equal(afterDone.items[0].section, 'done')
    const afterUndo = await ctrl.handleToggle({
      id: afterDone.lastMutatedId!,
      expectedRev: afterDone.items[0].rev,
      checked: false,
      restoreSection: 'urgent',
      expectedFilePath: nestedPath
    })
    assert.equal(afterUndo.items[0].section, 'urgent')
    assert.equal(afterUndo.items[0].checked, false)

    // 3. 外部修改后，旧 expectedRev 的编辑与派发必须被拒绝，且已删除条目编辑绝不复活
    const staleRev = afterUndo.items[0].rev
    const extDisk = readFileSync(nestedPath, 'utf8').replace('Initial detail', 'Bot updated detail')
    writeFileSync(nestedPath, extDisk, 'utf8')

    const staleEdit = await ctrl.handleUpsert({
      id: afterUndo.items[0].id,
      expectedRev: staleRev,
      expectedFilePath: nestedPath,
      section: 'urgent',
      title: 'Urgent Task A',
      detail: 'Old stale form overwrite'
    })
    assert.ok(staleEdit.conflict)
    assert.ok(readFileSync(nestedPath, 'utf8').includes('Bot updated detail'))

    const staleDispatch = await ctrl.notifyAgent({
      targetBot: 'secretary',
      itemId: afterUndo.items[0].id,
      expectedItemRev: staleRev,
      expectedFilePath: nestedPath,
      instruction: 'Check this'
    })
    assert.equal(staleDispatch.ok, false)

    const ghostEdit = await ctrl.handleUpsert({
      id: 'td_nonexistent_deleted',
      expectedRev: 'deadbeef',
      expectedFilePath: nestedPath,
      section: 'todo',
      title: 'Must not resurrect'
    })
    assert.ok(ghostEdit.conflict)
    assert.ok(!readFileSync(nestedPath, 'utf8').includes('Must not resurrect'))

    // 4. 发送期并发新编辑保留（选择性确认）：发 A 期间新增 B，A 完成后 B 仍留在 pendingChanges
    const notifyPromise = ctrl.notifyAgent({
      targetBot: 'secretary',
      expectedFilePath: nestedPath,
      instruction: '',
      clearPendingChanges: true
    })
    await sendStartedPromise

    // 发送阻塞期间并发新增一条编辑 B
    await ctrl.handleUpsert({
      expectedFilePath: nestedPath,
      section: 'todo',
      title: 'Mid-flight Task B'
    })

    const broadcastsBeforeAck = broadcasts.length
    releaseSend()
    const notifyRes = await notifyPromise
    assert.equal(notifyRes.ok, true)
    assert.ok(notifyRes.board)
    // A 已被清掉，但发送期间新产生的 B 保留在队列中
    assert.equal(notifyRes.board!.pendingChanges.length, 1)
    assert.ok(notifyRes.board!.pendingChanges[0].summary.includes('Mid-flight Task B'))
    // 清空/更新 pendingChanges 触发广播，避免前端停留在旧横幅
    assert.ok(broadcasts.length > broadcastsBeforeAck)

    // 清空 pending 后再次空同步必须被拒绝（不构造 0 edits handoff）
    const cleared = await ctrl.handleClearPending({ expectedFilePath: nestedPath })
    assert.equal(cleared.pendingChanges.length, 0)
    const emptySync = await ctrl.notifyAgent({
      targetBot: 'secretary',
      expectedFilePath: nestedPath,
      instruction: '',
      clearPendingChanges: true
    })
    assert.equal(emptySync.ok, false)

    // 5. storage.get 异常时绝不用空数组覆盖原存储，并向前端显式回报 storageError
    await ctrl.handleUpsert({ expectedFilePath: nestedPath, section: 'todo', title: 'Stored change' })
    const storeKey = Array.from(storageMap.keys())[0]
    assert.ok(Array.isArray(storageMap.get(storeKey)) && (storageMap.get(storeKey) as unknown[]).length === 1)
    failStorageGet = true
    const afterStorageErr = await ctrl.handleUpsert({ expectedFilePath: nestedPath, section: 'todo', title: 'Write during storage err' })
    assert.ok(afterStorageErr.storageError)
    failStorageGet = false
    // 原有队列未被空数组覆盖
    assert.equal((storageMap.get(storeKey) as unknown[]).length, 1)

    // 6. 新目录首次建文件后已自动挂上 fs.watch：外部写入新紧急项，先调 handleLoad 不得提前吞掉提醒，随后 watcher 触发桌面通知
    const beforeNotifs = notifications.length
    const curDisk = readFileSync(nestedPath, 'utf8')
    const curParsed = parseTodoMarkdown(curDisk, 'en')
    const withNewUrgent = serializeTodoMarkdown(
      [
        {
          id: 'ext_watch_urgent',
          rev: '',
          section: 'urgent',
          checked: false,
          timestamp: '12-15 19:45',
          title: 'Watcher External Urgent Ping',
          source: 'bot:secretary',
          detail: 'Should trigger notifications.show',
          suggestedBot: 'secretary',
          links: [],
          note: ''
        },
        ...curParsed.items
      ],
      '2026-12-15 19:45 (+08:00)',
      'en',
      curParsed
    )
    const tmpExt = `${nestedPath}.watch.tmp`
    writeFileSync(tmpExt, withNewUrgent, 'utf8')
    renameSync(tmpExt, nestedPath)

    // 紧接着一次手动 handleLoad 读取，不该吞掉新增紧急项的桌面提醒基线
    const manualLoad = await ctrl.handleLoad()
    assert.ok(manualLoad.items.some((i) => i.title === 'Watcher External Urgent Ping'))

    // 等待 fs.watch debounce (220ms) 触发外部巡检并弹出 notifications.show
    const deadline = Date.now() + 1800
    while (notifications.length <= beforeNotifs && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 80))
    }
    assert.ok(notifications.length > beforeNotifs, 'Expected fs.watch auto-attach to fire notifications.show for external urgent task')

    // 7. v0.1.0 遗留 pendingChanges 不静默归入当前台账，允许用户显式归入迁移
    storageMap.set('pendingChanges', [
      { at: '12-14 10:00', summary: '✓ Legacy v0.1 edit 1' },
      { at: '12-14 10:05', summary: '+ Legacy v0.1 edit 2' }
    ])
    const withLegacy = await ctrl.handleLoad()
    assert.equal(withLegacy.legacyPendingCount, 2)
    assert.equal(withLegacy.pendingChanges.some((c) => c.summary.includes('Legacy v0.1')), false)
    const adopted = await ctrl.handleClearPending({ expectedFilePath: nestedPath, adoptLegacy: true })
    assert.equal(adopted.legacyPendingCount, undefined)
    assert.ok(adopted.pendingChanges.some((c) => c.summary.includes('Legacy v0.1 edit 1')))

    // 8. 异步 Bot 发现期间外部修改条目，notifyAgent 必须在 discoverBots 之后重新读盘校验 rev 并拒绝陈旧派发
    const botRaceFile = join(dir, 'bot-race.md')
    writeFileSync(botRaceFile, '# Race\n\n## 🟡 Todo\n\n- [ ] **Race item**: Old text\n', 'utf8')
    const raceOrca = makeFakeOrca({
      settingsMap: { todoFilePath: botRaceFile, defaultBot: 'secretary', language: 'en', notifyOnUrgent: false, pollIntervalSec: 60 }
    })
    let raceDiscoverCount = 0
    const raceCtrl = createTodoController(raceOrca, async (args) => {
      if (args[0] === 'bot') {
        raceDiscoverCount++
        if (raceDiscoverCount === 2) {
          // 模拟缓存过期后 discoverBots 耗时期间外部 Bot 改了条目内容
          writeFileSync(botRaceFile, '# Race\n\n## 🟡 Todo\n\n- [ ] **Race item**: Updated during bot discovery\n', 'utf8')
        }
        return { ok: true, code: 0, stdout: JSON.stringify({ result: { bots: [{ name: 'secretary' }] } }), stderr: '' }
      }
      return { ok: true, code: 0, stdout: '{}', stderr: '' }
    })
    await raceCtrl.start()
    const raceBoard = await raceCtrl.handleLoad()
    const oldItem = raceBoard.items[0]
    const origNow = Date.now
    try {
      // 推进时钟使 Bot 列表缓存过期，触发 notifyAgent 内部调用第 2 次 discoverBots
      Date.now = () => origNow() + 65_000
      const raceRes = await raceCtrl.notifyAgent({
        targetBot: 'secretary',
        itemId: oldItem.id,
        expectedItemRev: oldItem.rev,
        expectedFilePath: botRaceFile,
        instruction: 'Handle old version'
      })
      assert.equal(raceDiscoverCount, 2)
      assert.equal(raceRes.ok, false)
    } finally {
      Date.now = origNow
      raceCtrl.stop()
    }

    // 9. 并发两个批次同步请求对同一组 pending 编辑防重（只实际调用一次 CLI）
    const dedupFile = join(dir, 'dedup-sync.md')
    writeFileSync(dedupFile, '# Dedup\n\n## 🟡 Todo\n\n- [ ] **Sync once**\n', 'utf8')
    const dedupStore = new Map<string, unknown>()
    let releaseDedup!: () => void
    const dedupGate = new Promise<void>((r) => {
      releaseDedup = r
    })
    let sendInvocations = 0
    const dedupOrca = makeFakeOrca({
      settingsMap: { todoFilePath: dedupFile, defaultBot: 'secretary', language: 'en', notifyOnUrgent: false, pollIntervalSec: 60 },
      storageMap: dedupStore
    })
    const dedupCtrl = createTodoController(dedupOrca, async (args) => {
      if (args[0] === 'bot') return { ok: true, code: 0, stdout: JSON.stringify({ result: { bots: [{ name: 'secretary' }] } }), stderr: '' }
      if (args[0] === 'orchestration') {
        sendInvocations++
        await dedupGate
        return { ok: true, code: 0, stdout: '{}', stderr: '' }
      }
      return { ok: true, code: 0, stdout: '{}', stderr: '' }
    })
    try {
      await dedupCtrl.start()
      await dedupCtrl.handleUpsert({ expectedFilePath: dedupFile, section: 'todo', title: 'Edit to sync once' })
      const p1 = dedupCtrl.notifyAgent({ targetBot: 'secretary', expectedFilePath: dedupFile, instruction: '', clearPendingChanges: true })
      const p2 = dedupCtrl.notifyAgent({ targetBot: 'secretary', expectedFilePath: dedupFile, instruction: '', clearPendingChanges: true })
      await new Promise((r) => setTimeout(r, 30))
      releaseDedup()
      const [r1, r2] = await Promise.all([p1, p2])
      assert.equal(sendInvocations, 1)
      assert.equal(Number(r1.ok) + Number(r2.ok), 1)
    } finally {
      dedupCtrl.stop()
    }

    // 10. v0.1 遗留队列在当前队列已满 25 条时绝不截断丢失遗留记录
    const capFile = join(dir, 'legacy-cap.md')
    writeFileSync(capFile, '# Cap\n\n## 🟡 Todo\n\n- [ ] **Item**\n', 'utf8')
    const capStore = new Map<string, unknown>()
    capStore.set('pendingChanges', [{ at: '12-14 08:00', summary: 'Must not vanish' }])
    const capOrca = makeFakeOrca({
      settingsMap: { todoFilePath: capFile, defaultBot: 'secretary', language: 'en', notifyOnUrgent: false, pollIntervalSec: 60 },
      storageMap: capStore
    })
    const capCtrl = createTodoController(capOrca, async () => ({ ok: true, code: 0, stdout: '{}', stderr: '' }))
    try {
      await capCtrl.start()
      // 填满当前台账 25 条待同步队列
      for (let i = 0; i < 25; i++) {
        await capCtrl.handleUpsert({ expectedFilePath: capFile, section: 'todo', title: `Fill ${i}` })
      }
      const adoptFull = await capCtrl.handleClearPending({ expectedFilePath: capFile, adoptLegacy: true })
      assert.ok(adoptFull.storageError?.includes('full'))
      assert.equal(adoptFull.legacyPendingCount, 1)
      assert.equal((capStore.get('pendingChanges') as unknown[]).length, 1)
    } finally {
      capCtrl.stop()
    }

    // 11. 跨分区同内容任务：删除 Team A 后，陈旧面板拿 Team A 的 id+rev 删除绝不误删 Team B
    const dupBlockFile = join(dir, 'dup-block.md')
    writeFileSync(dupBlockFile, '# Teams\n\n## 🟡 Todo: Team A\n\n- [ ] **Release**\n\n## 🟡 Todo: Team B\n\n- [ ] **Release**\n', 'utf8')
    const dupOrca = makeFakeOrca({
      settingsMap: { todoFilePath: dupBlockFile, defaultBot: 'secretary', language: 'en', notifyOnUrgent: false, pollIntervalSec: 60 }
    })
    const dupCtrl = createTodoController(dupOrca, async () => ({ ok: true, code: 0, stdout: '{}', stderr: '' }))
    try {
      await dupCtrl.start()
      const initDup = await dupCtrl.handleLoad()
      const teamA = initDup.items[0]
      // 外部删除 Team A，Team B 成为第一条并承接 td_xxx，但 rev 仍绑定 Team B 标题
      writeFileSync(dupBlockFile, '# Teams\n\n## 🟡 Todo: Team A\n\n<!-- No items -->\n\n## 🟡 Todo: Team B\n\n- [ ] **Release**\n', 'utf8')
      const staleDel = await dupCtrl.handleDelete({ id: teamA.id, expectedRev: teamA.rev, expectedFilePath: dupBlockFile })
      assert.ok(staleDel.conflict)
      assert.equal(parseTodoMarkdown(readFileSync(dupBlockFile, 'utf8'), 'en').items.length, 1)
    } finally {
      dupCtrl.stop()
    }
  } finally {
    ctrl.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('STRESS: 500 items + 60 concurrent writes + 2,000-item IPC cap + truncated Undo rev + 1 MB adversarial header cap', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agent-todos-stress-')))
  const todoPath = join(dir, 'STRESS-TODO.md')
  const hugePath = join(dir, 'HUGE-2000.md')
  const advHeaderPath = join(dir, 'ADV-HEADER.md')

  // 1. 500 条解析/序列化 + 60 并发写零丢数
  const seedItems: TodoItem[] = []
  for (let i = 0; i < 500; i++) {
    const section = i < 80 ? 'urgent' : i < 380 ? 'todo' : 'done'
    seedItems.push({
      id: `seed_${i}`,
      rev: '',
      section,
      checked: section === 'done',
      timestamp: `12-15 ${String(i % 24).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}`,
      title: `Task #${i} — ${i % 2 === 0 ? '排查链路延迟问题' : 'Investigate pipeline throughput'}`,
      source: i % 3 === 0 ? '#release-ops · Bot' : '测试群 · 用户甲',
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
  assert.ok(tSerialize < 250, `serialize 500 items too slow: ${tSerialize.toFixed(1)}ms`)
  assert.ok(tParse < 250, `parse 500 items too slow: ${tParse.toFixed(1)}ms`)

  writeFileSync(todoPath, md, 'utf8')

  let worker: Awaited<ReturnType<typeof mountWorker>> | null = null
  let hugeCtrl: ReturnType<typeof createTodoController> | null = null
  let advCtrl: ReturnType<typeof createTodoController> | null = null

  try {
    const host = mockHost({
      settings: { agentAccess: 'read-write', todoFilePath: todoPath, defaultBot: 'secretary', language: 'zh-CN', notifyOnUrgent: true, pollIntervalSec: 60 }
    })
    worker = await mountWorker(main, { host })

    const loaded = await worker.request('todos.load')
    assert.equal(loaded.items.length, 500)

    const tConcStart = performance.now()
    const toToggle = loaded.items.slice(0, 20)
    const toMove = loaded.items.slice(80, 90)
    const toDelete = loaded.items.slice(480, 490)

    await Promise.all([
      ...toToggle.map((it) => worker!.request('todos.toggle', { id: it.id, expectedRev: it.rev, checked: true, expectedFilePath: todoPath })),
      ...toMove.map((it) => worker!.request('todos.move', { id: it.id, expectedRev: it.rev, section: 'urgent', expectedFilePath: todoPath })),
      ...toDelete.map((it) => worker!.request('todos.delete', { id: it.id, expectedRev: it.rev, expectedFilePath: todoPath })),
      ...Array.from({ length: 20 }, (_, idx) =>
        worker!.request('todos.upsert', {
          expectedFilePath: todoPath,
          section: idx % 2 === 0 ? 'urgent' : 'todo',
          title: `Concurrent New Task #${idx}`,
          detail: `Created concurrently #${idx}`,
          note: `Concurrent note #${idx}`
        })
      )
    ])
    const tConcMs = performance.now() - tConcStart

    const finalDisk = parseTodoMarkdown(readFileSync(todoPath, 'utf8'))
    assert.equal(finalDisk.items.length, 510)
    assert.equal(finalDisk.items.filter((x) => x.section === 'urgent').length, 80)
    assert.equal(finalDisk.items.filter((x) => x.section === 'todo').length, 300)
    assert.equal(finalDisk.items.filter((x) => x.section === 'done').length, 130)

    // 模拟外部 Bot 原子写入
    const extMd = serializeTodoMarkdown(
      [
        {
          id: 'ext_urgent',
          rev: '',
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
      'zh',
      finalDisk
    )
    const extTmp = `${todoPath}.ext.tmp`
    writeFileSync(extTmp, extMd, 'utf8')
    renameSync(extTmp, todoPath)

    const afterExt = await worker.request('todos.load', { force: true })
    assert.equal(afterExt.items.length, 511)

    // 2. 2,000 条大台账 IPC 上限压测（验证 panels.post <= 200 KiB，request response <= 750 KiB）
    const hugeItems: TodoItem[] = []
    for (let i = 0; i < 2000; i++) {
      hugeItems.push({
        id: `h_${i}`,
        rev: '',
        section: i < 200 ? 'urgent' : i < 1850 ? 'todo' : 'done',
        checked: i >= 1850,
        timestamp: '12-15 19:00',
        title: `Huge Ledger Task #${i} — Stress payload check for IPC serialization safety`,
        source: '#ops-channel · Bot',
        detail: `Detailed context string #${i} `.repeat(4),
        suggestedBot: 'backend',
        links: [{ label: 'Thread', url: `https://example.com/huge/${i}` }],
        note: i % 3 === 0 ? `Owner note for huge task #${i}` : ''
      })
    }
    const hugeMd = serializeTodoMarkdown(hugeItems, '2026-12-15 19:30 (+08:00)', 'en')
    writeFileSync(hugePath, hugeMd, 'utf8')

    let maxPostBytes = 0
    const hugeOrca = makeFakeOrca({
      settingsMap: { todoFilePath: hugePath, defaultBot: 'secretary', language: 'en', notifyOnUrgent: false, pollIntervalSec: 60 },
      onPanelPost: (_ev, payload) => {
        const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8')
        if (bytes > maxPostBytes) maxPostBytes = bytes
      }
    })
    hugeCtrl = createTodoController(hugeOrca, async () => ({ ok: true, code: 0, stdout: '{}', stderr: '' }))
    await hugeCtrl.start()
    const hugeBoard = await hugeCtrl.handleLoad()
    const respBytes = Buffer.byteLength(JSON.stringify(hugeBoard), 'utf8')

    assert.equal(hugeBoard.totalItems, 2000)
    assert.equal(hugeBoard.truncated, true)
    assert.ok(respBytes <= 750 * 1024, `Response exceeded 750 KiB cap: ${respBytes} bytes`)
    assert.ok(maxPostBytes > 0 && maxPostBytes <= 200 * 1024, `Post exceeded 200 KiB cap: ${maxPostBytes} bytes`)

    // 即使完成第一条紧急项后它被移到 Done（落在 750 KiB 裁剪窗口之外），lastMutatedId 与 lastMutatedRev 仍独立返回且可精确 Undo 回 urgent
    const firstUrgent = hugeBoard.items[0]
    const toggledHuge = await hugeCtrl.handleToggle({
      id: firstUrgent.id,
      expectedRev: firstUrgent.rev,
      checked: true,
      expectedFilePath: hugePath
    })
    assert.ok(toggledHuge.lastMutatedId)
    assert.ok(toggledHuge.lastMutatedRev)
    assert.equal(toggledHuge.items.some((i) => i.id === toggledHuge.lastMutatedId), false)
    const undoneHuge = await hugeCtrl.handleToggle({
      id: toggledHuge.lastMutatedId!,
      expectedRev: toggledHuge.lastMutatedRev!,
      checked: false,
      restoreSection: 'urgent',
      expectedFilePath: hugePath
    })
    assert.ok(!undoneHuge.conflict)
    const restored = undoneHuge.items.find((i) => i.id === undoneHuge.lastMutatedId)
    assert.ok(restored)
    assert.equal(restored!.title, firstUrgent.title)
    assert.equal(restored!.section, 'urgent')
    hugeCtrl.stop()
    hugeCtrl = null

    // 3. 1 MB 恶意超长 Last updated 头部：完整 IPC 字节预算终检必须把 post 与 response 同时压在上限以内
    writeFileSync(advHeaderPath, `# Huge Header\n\n> Last updated: ${'X'.repeat(1_050_000)}\n\n## 🟡 Todo\n\n- [ ] **Small task**\n`, 'utf8')
    let advPostBytes = 0
    const advOrca = makeFakeOrca({
      settingsMap: { todoFilePath: advHeaderPath, defaultBot: 'secretary', language: 'en', notifyOnUrgent: false, pollIntervalSec: 60 },
      onPanelPost: (_ev, payload) => {
        advPostBytes = Math.max(advPostBytes, Buffer.byteLength(JSON.stringify(payload), 'utf8'))
      }
    })
    advCtrl = createTodoController(advOrca, async () => ({ ok: true, code: 0, stdout: '{}', stderr: '' }))
    await advCtrl.start()
    const advResp = await advCtrl.handleLoad()
    const advRespBytes = Buffer.byteLength(JSON.stringify(advResp), 'utf8')
    assert.ok(advPostBytes <= 200 * 1024, `Adversarial header post exceeded 200 KiB: ${advPostBytes}`)
    assert.ok(advRespBytes <= 750 * 1024, `Adversarial header resp exceeded 750 KiB: ${advRespBytes}`)
    advCtrl.stop()
    advCtrl = null

    console.log(
      `[STRESS METRICS] 500 items (${(Buffer.byteLength(md) / 1024).toFixed(1)} KB): serialize=${tSerialize.toFixed(1)}ms, parse=${tParse.toFixed(1)}ms, 60 concurrent writes=${tConcMs.toFixed(0)}ms | 2000 items (${(Buffer.byteLength(hugeMd) / 1024).toFixed(1)} KB): post=${(maxPostBytes / 1024).toFixed(1)}KiB (<=200KiB), resp=${(respBytes / 1024).toFixed(1)}KiB (<=750KiB), delivered=${hugeBoard.items.length}/${hugeBoard.totalItems} | 1MB header cap: post=${(advPostBytes / 1024).toFixed(1)}KiB, resp=${(advRespBytes / 1024).toFixed(1)}KiB`
    )

    assert.deepEqual(worker.refusals, [])
  } finally {
    hugeCtrl?.stop()
    advCtrl?.stop()
    if (worker) await worker.deactivate()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v0.4.0 REGRESSIONS: stop guard, idle zero-storage poll, read-only intent safety, exact ackChangeId, URL rejection, batch urgent notify, and async bot discovery', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agent-todos-v040-')))
  const fileA = join(dir, 'TODO.md')
  writeFileSync(
    fileA,
    '# 工作待办\n\n## 🔴 需立即回复\n\n- [ ] **初始紧急项**：核查 [PR #10](https://example.com/pr/10) → [附件](https://example.com/att/1)\n\n## 🟡 待办\n\n- [ ] **普通项**\n',
    'utf8'
  )

  const settingsMap: Record<string, unknown> = {
    todoFilePath: fileA,
    defaultBot: '',
    language: 'auto',
    notifyOnUrgent: true,
    pollIntervalSec: 60
  }
  const storageMap = new Map<string, unknown>()
  let storageGetCalls = 0
  let notifyShouldFail = true
  const notifyCalls: { title?: string; body?: string }[] = []
  const statusCalls: { text?: string }[] = []
  const sentBodies: string[] = []
  let botListDelayMs = 80
  let botListCount = 0

  const fakeOrca = {
    settings: {
      get: async (k: string) => settingsMap[k],
      set: async (k: string, v: unknown) => {
        settingsMap[k] = v
      }
    },
    storage: {
      get: async (k: string) => {
        storageGetCalls++
        return storageMap.has(k) ? storageMap.get(k) : null
      },
      set: async (k: string, v: unknown) => {
        storageMap.set(k, v)
      }
    },
    host: {
      call: async (method: string, params: Record<string, unknown>) => {
        if (method === 'notifications.show') {
          if (notifyShouldFail) throw new Error('notification service busy')
          notifyCalls.push({ title: String(params.title ?? ''), body: String(params.body ?? '') })
          return { ok: true }
        }
        if (method === 'statusBar.update') {
          statusCalls.push({ text: String(params.text ?? '') })
          return { ok: true }
        }
        return { ok: true }
      }
    },
    panels: {
      post: () => undefined
    },
    log: () => undefined
  } as unknown as Parameters<typeof createTodoController>[0]

  const fakeRunner: CliRunner = async (args) => {
    if (args[0] === 'bot' && args[1] === 'list') {
      botListCount++
      await new Promise((r) => setTimeout(r, botListDelayMs))
      return {
        ok: true,
        code: 0,
        stdout: JSON.stringify({ result: { bots: [{ name: 'secretary' }, { name: 'dev-bot' }] } }),
        stderr: ''
      }
    }
    if (args[0] === 'orchestration' && args[1] === 'send') {
      const idx = args.indexOf('--body')
      if (idx >= 0) sentBodies.push(args[idx + 1])
      return { ok: true, code: 0, stdout: '{}', stderr: '' }
    }
    return { ok: true, code: 0, stdout: '{}', stderr: '' }
  }

  let ctrl: ReturnType<typeof createTodoController> | null = null
  try {
    ctrl = createTodoController(fakeOrca, fakeRunner)
    // 1. start() 绝不阻塞等待慢速 orca bot list CLI
    const tStart = performance.now()
    await ctrl.start()
    const startMs = performance.now() - tStart
    assert.ok(startMs < 60, `start() blocked on bot discovery: ${startMs.toFixed(1)}ms`)

    // 等待异步 Bot 发现完成，校验 snapshotVersion 单调递增与 clientLocale 驱动中文底栏
    const b1 = await ctrl.handleLoad({ force: true, clientLocale: 'zh-CN' })
    assert.deepEqual(b1.availableBots, ['secretary', 'dev-bot'])
    assert.ok((b1.snapshotVersion ?? 0) >= 1)
    assert.ok(statusCalls.some((s) => s.text?.includes('紧急 1 · 普通 1')))

    // 2. pending 内存缓存：空闲轮询启用 useCache 时零次 storage.get()，写后失效自动回源
    const pendingStore = createPendingStore(fakeOrca)
    const getsBeforeCache = storageGetCalls
    await pendingStore.read(fileA, { useCache: true })
    assert.equal(storageGetCalls, getsBeforeCache + 1)
    await pendingStore.read(fileA, { useCache: true })
    await pendingStore.read(fileA, { useCache: true })
    assert.equal(storageGetCalls, getsBeforeCache + 1)
    pendingStore.invalidateCache(fileA)
    await pendingStore.read(fileA, { useCache: true })
    assert.equal(storageGetCalls, getsBeforeCache + 2)

    // 3. 严格 URL 校验：非空非法链接直接报错拒绝，绝不静默丢弃
    const badUrlRes = await ctrl.handleUpsert({
      expectedFilePath: fileA,
      section: 'todo',
      title: 'Invalid URL test',
      attachmentLinks: [{ label: 'Bad', url: 'not-a-valid-url' }]
    })
    assert.ok(badUrlRes.error?.includes('Invalid link URL'))
    assert.equal(badUrlRes.items.length, 2)

    // 3b. 正文内联链接与尾链同 URL 时，勾选与移动必须正常通过往返校验
    const dupUrlRaw = readFileSync(fileA, 'utf8')
    writeFileSync(
      fileA,
      dupUrlRaw + '\n- [ ] **Dup URL Task**: See [page](https://dup.example.com/x) → [A](https://dup.example.com/x)\n',
      'utf8'
    )
    const withDup = await ctrl.handleLoad({ force: true })
    const dupItem = withDup.items.find((i) => i.title === 'Dup URL Task')!
    assert.ok(dupItem)
    const movedDup = await ctrl.handleMove({
      id: dupItem.id,
      expectedRev: dupItem.rev,
      section: 'urgent',
      expectedFilePath: fileA
    })
    assert.ok(!movedDup.conflict, `Unexpected move conflict on duplicate inline/tail URL: ${movedDup.conflict}`)
    const toggledDup = await ctrl.handleToggle({
      id: movedDup.lastMutatedId!,
      expectedRev: movedDup.lastMutatedRev!,
      checked: true,
      expectedFilePath: fileA
    })
    assert.ok(!toggledDup.conflict, `Unexpected toggle conflict on duplicate inline/tail URL: ${toggledDup.conflict}`)

    // 4. 精确 ackChangeId：新建 A 与 B 后仅对 B 发送即时通知，A 必须留在 pendingChanges 中
    await ctrl.handleClearPending({ expectedFilePath: fileA })
    const createdA = await ctrl.handleUpsert({
      expectedFilePath: fileA,
      section: 'todo',
      title: 'Concurrent edit A'
    })
    const createdB = await ctrl.handleUpsert({
      expectedFilePath: fileA,
      section: 'todo',
      title: 'Instant notify B'
    })
    assert.ok(createdA.lastMutatedChangeId && createdB.lastMutatedChangeId)
    assert.equal(createdB.pendingChanges.length, 2)

    const ackRes = await ctrl.notifyAgent({
      targetBot: 'secretary',
      itemId: createdB.lastMutatedId!,
      expectedItemRev: createdB.lastMutatedRev!,
      expectedFilePath: fileA,
      instruction: '请只读核查进展',
      intent: 'check',
      ackChangeId: createdB.lastMutatedChangeId
    })
    assert.equal(ackRes.ok, true)
    assert.equal(ackRes.board?.pendingChanges.length, 1)
    assert.equal(ackRes.board?.pendingChanges[0].id, createdA.lastMutatedChangeId)

    // 5. 只读/起草/自定义意图绝不隐式附加“请更新 TODO.md”回写指令，且显式禁止对插件调 orchestration reply
    const lastSentCheck = sentBodies[sentBodies.length - 1]
    assert.ok(lastSentCheck.includes('只读'))
    assert.ok(lastSentCheck.includes('orca orchestration reply'))
    assert.ok(!lastSentCheck.includes('请同步更新'))
    assert.ok(!lastSentCheck.includes('please update'))

    // 5b. v0.5.0 委派自动移入「进行中」并保留原备注，不追加派发日志，底栏不再报红色紧急
    const urgentToDelegate = (await ctrl.handleLoad({ force: true })).items.find((i) => i.title === '初始紧急项')!
    const notedUrgent = await ctrl.handleUpsert({
      id: urgentToDelegate.id,
      expectedRev: urgentToDelegate.rev,
      expectedFilePath: fileA,
      section: 'urgent',
      title: urgentToDelegate.title,
      detail: urgentToDelegate.detail,
      attachmentLinks: urgentToDelegate.attachmentLinks,
      note: '原备注第一行'
    })
    const delegatedItem = notedUrgent.items.find((i) => i.id === notedUrgent.lastMutatedId)!
    const delegateRes = await ctrl.notifyAgent({
      targetBot: 'dev-bot',
      itemId: delegatedItem.id,
      expectedItemRev: delegatedItem.rev,
      expectedFilePath: fileA,
      instruction: '请直接跟进排查',
      intent: 'delegate',
      moveToDoing: true
    })
    assert.equal(delegateRes.ok, true)
    assert.ok(delegateRes.message.includes('进行中'))
    const movedInDoing = delegateRes.board?.items.find((i) => i.title === '初始紧急项')!
    assert.equal(movedInDoing.section, 'doing')
    assert.equal(movedInDoing.checked, false)
    assert.equal(movedInDoing.note, '原备注第一行')
    assert.deepEqual(delegateRes.board?.pendingChanges, notedUrgent.pendingChanges)
    assert.ok(statusCalls.some((s) => s.text?.includes('进行中 1') && !s.text?.includes('紧急')))

    // 6. 外部一次性新增 4 条紧急待办：首次弹窗失败不吞掉，恢复后聚合成 1 条汇总通知
    const statusSvc = createStatusService(fakeOrca)
    const sampleCfg = b1.config
    const makeUrgent = (id: string, title: string): TodoItem => ({
      id,
      rev: 'r1',
      section: 'urgent',
      checked: false,
      timestamp: '',
      title,
      source: '',
      detail: '',
      suggestedBot: '',
      links: [],
      note: ''
    })
    await statusSvc.handleUrgentNotifications(fileA, [makeUrgent('u0', '已有')], sampleCfg, 'zh', { initBaseline: true })
    const batchFour = [
      makeUrgent('u0', '已有'),
      makeUrgent('u1', '批量急项 1'),
      makeUrgent('u2', '批量急项 2'),
      makeUrgent('u3', '批量急项 3'),
      makeUrgent('u4', '批量急项 4')
    ]
    await statusSvc.handleUrgentNotifications(fileA, batchFour, sampleCfg, 'zh', {
      checkNewUrgent: true,
      clientLocale: 'zh-CN'
    })
    assert.equal(notifyCalls.length, 0)
    notifyShouldFail = false
    await statusSvc.handleUrgentNotifications(fileA, batchFour, sampleCfg, 'zh', {
      checkNewUrgent: true,
      clientLocale: 'zh-CN'
    })
    assert.equal(notifyCalls.length, 1)
    assert.ok(notifyCalls[0].title?.includes('4'))
    // 再次刷新不再重复弹窗
    await statusSvc.handleUrgentNotifications(fileA, batchFour, sampleCfg, 'zh', {
      checkNewUrgent: true,
      clientLocale: 'zh-CN'
    })
    assert.equal(notifyCalls.length, 1)

    // 7. stop() 终态守卫：停止后外部设置回调绝不复活后台定时轮询
    ctrl.stop()
    await ctrl.onSettingsChangedExternal()
    const bCountAfterStop = botListCount
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(botListCount, bCountAfterStop)
    ctrl = null
  } finally {
    ctrl?.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('CHAT ROUTING & CONCURRENCY: --chat new default, reuse/reset, dedicated batch sync chat, and single/batch double-send lock', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-todos-routing-'))
  const fileA = join(dir, 'TODO.md')
  writeFileSync(
    fileA,
    ['# TODO', '', '## 🔴 需立即回复 / 拍板', '', '- [ ] `[12-16 15:00]` **排查路由任务**（测试群）：复现路由隔离 · 建议交 `dev-bot`', ''].join('\n'),
    'utf8'
  )

  const store = new Map<string, unknown>()
  const fakeOrca = {
    settings: {
      get: async (k: string) => {
        if (k === 'todoFilePath') return fileA
        if (k === 'defaultBot') return 'secretary'
        if (k === 'language') return 'zh-CN'
        return undefined
      },
      set: async () => undefined
    },
    storage: {
      get: async (k: string) => (store.has(k) ? store.get(k) : null),
      set: async (k: string, v: unknown) => {
        store.set(k, v)
      }
    },
    host: {
      call: async () => ({ ok: true })
    },
    panels: { post: () => undefined },
    log: () => undefined
  } as unknown as Parameters<typeof createTodoController>[0]

  const sendCalls: string[][] = []
  let nextChatSeq = 1
  let failNextWithClosed = false
  let holdSendDeferred = false
  let releaseDeferred!: () => void

  const ctrl = createTodoController(fakeOrca, async (args) => {
    if (args[0] === 'bot' && args[1] === 'list') {
      return {
        ok: true,
        code: 0,
        stdout: JSON.stringify({ result: { bots: [{ name: 'secretary' }, { name: 'dev-bot' }] } }),
        stderr: ''
      }
    }
    if (args[0] === 'bot' && args[1] === 'chats') {
      const chats = Array.from({ length: nextChatSeq - 1 }, (_, i) => ({
        id: `11111111-2222-3333-4444-${String(i + 1).padStart(12, '0')}`, home: false, closed: false
      }))
      return { ok: true, code: 0, stdout: JSON.stringify({ result: { chats } }), stderr: '' }
    }
    if (args[0] === 'orchestration' && args[1] === 'send') {
      sendCalls.push([...args])
      if (holdSendDeferred) {
        await new Promise<void>((resolve) => {
          releaseDeferred = resolve
        })
      }
      if (failNextWithClosed) {
        failNextWithClosed = false
        return { ok: false, code: 1, stdout: '', stderr: 'chat was closed' }
      }
      const chatIdx = args.indexOf('--chat')
      const chatArg = chatIdx >= 0 ? args[chatIdx + 1] : ''
      const chatId =
        chatArg && chatArg !== 'new'
          ? chatArg
          : `11111111-2222-3333-4444-${String(nextChatSeq++).padStart(12, '0')}`
      return {
        ok: true,
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          result: {
            id: `msg_${nextChatSeq}`,
            to_handle: `orca_session_id:${chatId}`
          }
        }),
        stderr: ''
      }
    }
    return { ok: true, code: 0, stdout: '{}', stderr: '' }
  })

  try {
    const board0 = await ctrl.handleLoad({ force: true })
    const ledgerPath = board0.filePath
    const item = board0.items[0]
    assert.ok(item)

    // 1. 首次单条派发必须默认走 --chat new --full --json，并持久化新会话 ID 到 board.itemChats
    const first = await ctrl.notifyAgent({
      targetBot: 'dev-bot',
      itemId: item.id,
      expectedItemRev: item.rev,
      expectedFilePath: ledgerPath,
      instruction: '请排查根因',
      intent: 'delegate'
    })
    assert.equal(first.ok, true, first.message)
    assert.ok(first.chatId)
    assert.equal(first.board?.itemChats?.[item.id]?.['dev-bot'], first.chatId)
    const call1 = sendCalls[sendCalls.length - 1]
    assert.equal(call1[call1.indexOf('--chat') + 1], 'new')
    assert.ok(call1.includes('--full'))

    // 2. 续办（chatMode='reuse'）必须复用已保存的 chatId，不再新建会话
    const second = await ctrl.notifyAgent({
      targetBot: 'dev-bot',
      itemId: item.id,
      expectedItemRev: item.rev,
      expectedFilePath: ledgerPath,
      instruction: '补充一条日志线索',
      intent: 'custom',
      chatMode: 'reuse'
    })
    assert.equal(second.ok, true, second.message)
    const call2 = sendCalls[sendCalls.length - 1]
    assert.equal(call2[call2.indexOf('--chat') + 1], first.chatId)

    // 3. 显式 chatMode='new' 强制新开会话并刷新绑定
    const third = await ctrl.notifyAgent({
      targetBot: 'dev-bot',
      itemId: item.id,
      expectedItemRev: item.rev,
      expectedFilePath: ledgerPath,
      instruction: '另起思路重查',
      intent: 'custom',
      chatMode: 'new'
    })
    assert.equal(third.ok, true, third.message)
    assert.ok(third.chatId && third.chatId !== first.chatId)
    assert.equal(third.board?.itemChats?.[item.id]?.['dev-bot'], third.chatId)

    // 4. 仅移除关闭的会话，恢复之前的绑定，不自动重发。
    failNextWithClosed = true
    const closedRes = await ctrl.notifyAgent({
      targetBot: 'dev-bot',
      itemId: item.id,
      expectedItemRev: item.rev,
      expectedFilePath: ledgerPath,
      instruction: '继续追问',
      intent: 'custom',
      chatMode: 'reuse'
    })
    assert.equal(closedRes.ok, false)
    assert.ok(closedRes.message.includes('已关闭') || closedRes.message.includes('closed'))
    assert.equal(closedRes.board?.itemChats?.[item.id]?.['dev-bot'], first.chatId)

    // 5. 批量同步：首次 --chat new，第二次复用专用同步会话，旧同步会话关闭时自动重开 1 次
    const bUp = await ctrl.handleUpsert({
      expectedFilePath: ledgerPath,
      section: 'todo',
      title: '测试同步条目'
    })
    assert.ok(bUp.pendingChanges.length >= 1)
    const sync1 = await ctrl.notifyAgent({
      targetBot: 'secretary',
      expectedFilePath: ledgerPath,
      instruction: '',
      clearPendingChanges: true
    })
    assert.equal(sync1.ok, true, sync1.message)
    assert.ok(sync1.chatId)
    assert.equal(sendCalls[sendCalls.length - 1][sendCalls[sendCalls.length - 1].indexOf('--chat') + 1], 'new')

    await ctrl.handleUpsert({
      expectedFilePath: ledgerPath,
      section: 'todo',
      title: '测试同步条目 2'
    })
    const sync2 = await ctrl.notifyAgent({
      targetBot: 'secretary',
      expectedFilePath: ledgerPath,
      instruction: '',
      clearPendingChanges: true
    })
    assert.equal(sync2.ok, true, sync2.message)
    assert.equal(sendCalls[sendCalls.length - 1][sendCalls[sendCalls.length - 1].indexOf('--chat') + 1], sync1.chatId)

    const syncKey = 'dispatchChats:' + hashText(ledgerPath).slice(0, 16)
    assert.equal((store.get(syncKey) as LedgerChatBindings).batchSync.secretary.sendCount, 2)

    // 批量同步旧会话被关闭：自动清缓存并以 --chat new 重试 1 次成功
    await ctrl.handleUpsert({
      expectedFilePath: ledgerPath,
      section: 'todo',
      title: '测试同步条目 3'
    })
    failNextWithClosed = true
    const sync3 = await ctrl.notifyAgent({
      targetBot: 'secretary',
      expectedFilePath: ledgerPath,
      instruction: '',
      clearPendingChanges: true
    })
    assert.equal(sync3.ok, true, sync3.message)
    assert.ok(sync3.chatId && sync3.chatId !== sync1.chatId)
    assert.equal(sendCalls[sendCalls.length - 1][sendCalls[sendCalls.length - 1].indexOf('--chat') + 1], 'new')

    // 6. 并发防重：同一普通待办并发点 2 次 -> 仅发送 1 次
    const latestBoard = await ctrl.handleLoad({ force: true })
    const targetItem = latestBoard.items[0]
    const callsBeforeItemRace = sendCalls.length
    holdSendDeferred = true
    const pItem1 = ctrl.notifyAgent({
      targetBot: 'dev-bot',
      itemId: targetItem.id,
      expectedItemRev: targetItem.rev,
      expectedFilePath: ledgerPath,
      instruction: '并发测试',
      intent: 'check'
    })
    await new Promise((r) => setTimeout(r, 15))
    const pItem2 = ctrl.notifyAgent({
      targetBot: 'dev-bot',
      itemId: targetItem.id,
      expectedItemRev: targetItem.rev,
      expectedFilePath: ledgerPath,
      instruction: '并发测试',
      intent: 'check'
    })
    const resItem2 = await pItem2
    assert.equal(resItem2.ok, false)
    holdSendDeferred = false
    releaseDeferred()
    const resItem1 = await pItem1
    assert.equal(resItem1.ok, true, resItem1.message)
    assert.equal(sendCalls.length - callsBeforeItemRace, 1)

    // 6b. 并发防重：同一待办携带相同 ackChangeId 并发 2 次 -> 仅发送 1 次
    const createdForAck = await ctrl.handleUpsert({
      expectedFilePath: ledgerPath,
      section: 'todo',
      title: '并发 ack 项'
    })
    const ackItem = createdForAck.items.find((i) => i.id === createdForAck.lastMutatedId)!
    const callsBeforeAckRace = sendCalls.length
    holdSendDeferred = true
    const pAck1 = ctrl.notifyAgent({
      targetBot: 'secretary',
      itemId: ackItem.id,
      expectedItemRev: ackItem.rev,
      expectedFilePath: ledgerPath,
      instruction: '立即核查',
      intent: 'check',
      ackChangeId: createdForAck.lastMutatedChangeId
    })
    await new Promise((r) => setTimeout(r, 15))
    const pAck2 = ctrl.notifyAgent({
      targetBot: 'dev-bot',
      itemId: ackItem.id,
      expectedItemRev: ackItem.rev,
      expectedFilePath: ledgerPath,
      instruction: '立即核查',
      intent: 'check',
      ackChangeId: createdForAck.lastMutatedChangeId
    })
    const resAck2 = await pAck2
    assert.equal(resAck2.ok, false)
    holdSendDeferred = false
    releaseDeferred()
    const resAck1 = await pAck1
    assert.equal(resAck1.ok, true, resAck1.message)
    assert.equal(sendCalls.length - callsBeforeAckRace, 1)

    // 7. 并发防重：带自定义补充指令的批量同步并发 2 次 -> 仅发送 1 次
    const callsBeforeBatchRace = sendCalls.length
    holdSendDeferred = true
    const pBatch1 = ctrl.notifyAgent({
      targetBot: 'secretary',
      expectedFilePath: ledgerPath,
      instruction: '顺便看一眼今天会议',
      clearPendingChanges: true
    })
    await new Promise((r) => setTimeout(r, 15))
    const pBatch2 = ctrl.notifyAgent({
      targetBot: 'secretary',
      expectedFilePath: ledgerPath,
      instruction: '顺便看一眼今天会议',
      clearPendingChanges: true
    })
    const resBatch2 = await pBatch2
    assert.equal(resBatch2.ok, false)
    holdSendDeferred = false
    releaseDeferred()
    const resBatch1 = await pBatch1
    assert.equal(resBatch1.ok, true, resBatch1.message)
    assert.equal(sendCalls.length - callsBeforeBatchRace, 1)

    ctrl.stop()
  } finally {
    ctrl.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('OPEN CHAT: opens saved chat, survives external timestamp/detail edit via unique URL, ignores title-only matches, and falls back to Home chat', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-todos-openchat-'))
  const fileA = join(dir, 'TODO.md')
  writeFileSync(
    fileA,
    [
      '# TODO',
      '',
      '## 🔵 进行中 / 跟进中',
      '',
      '- [ ] `[12-16 16:24 已承诺]` **用户甲单聊：核查「昨天没流量」原因**（用户甲私聊）：待核查 · 建议交 `dev-bot` → [打开单聊](https://example.com/thread/1)',
      '  - 📝 老板备注：17:48 已派 dev-bot 跟进',
      '- [ ] `[12-16 11:00 会议]` **历史双日会待查**（用户乙）：待确认',
      '  - 📝 老板备注：15:24 已派 secretary 跟进',
      ''
    ].join('\n'),
    'utf8'
  )

  const store = new Map<string, unknown>()
  const fakeOrca = {
    settings: {
      get: async (k: string) => {
        if (k === 'todoFilePath') return fileA
        if (k === 'defaultBot') return 'secretary'
        if (k === 'language') return 'zh-CN'
        return undefined
      },
      set: async () => undefined
    },
    storage: {
      get: async (k: string) => (store.has(k) ? store.get(k) : null),
      set: async (k: string, v: unknown) => {
        store.set(k, v)
      }
    },
    host: { call: async () => ({ ok: true }) },
    panels: { post: () => undefined },
    log: () => undefined
  } as unknown as Parameters<typeof createTodoController>[0]

  const openCalls: string[][] = []
  const listChatCalls: string[][] = []
  let failOpenChatId = ''

  const ctrl = createTodoController(fakeOrca, async (args) => {
    if (args[0] === 'bot' && args[1] === 'list') {
      return {
        ok: true,
        code: 0,
        stdout: JSON.stringify({ result: { bots: [{ name: 'secretary' }, { name: 'dev-bot' }] } }),
        stderr: ''
      }
    }
    if (args[0] === 'bot' && args[1] === 'chats' && args[2] === 'open') {
      openCalls.push([...args])
      if (failOpenChatId && args[3] === failOpenChatId) {
        return { ok: false, code: 1, stdout: '', stderr: 'chat not found' }
      }
      return {
        ok: true,
        code: 0,
        stdout: JSON.stringify({ ok: true, result: { chatId: args[3], focused: true } }),
        stderr: ''
      }
    }
    if (args[0] === 'bot' && args[1] === 'chats') {
      listChatCalls.push([...args])
      const botIdx = args.indexOf('--bot')
      const bot = botIdx >= 0 ? args[botIdx + 1] : ''
      if (bot === 'dev-bot') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            result: {
              bot: 'dev-bot',
              chats: [
                {
                  id: 'chat-test-001',
                  lastAsked: 'See https://example.com/thread/1',
                  title: 'plugin:agent-todos: 待办跟进：用户甲单聊：核查「昨天没流量」原因',
                  home: false,
                  closed: false,
                  lastActivityAt: 2000
                },
                {
                  id: 'chat-home-001',
                  title: 'Home',
                  home: true,
                  closed: false,
                  lastActivityAt: 1000
                }
              ]
            }
          }),
          stderr: ''
        }
      }
      if (bot === 'secretary') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            result: {
              bot: 'secretary',
              chats: [
                {
                  id: 'chat-home-002',
                  title: 'Home',
                  home: true,
                  closed: false,
                  lastActivityAt: 1500
                }
              ]
            }
          }),
          stderr: ''
        }
      }
    }
    return { ok: true, code: 0, stdout: '{}', stderr: '' }
  })

  try {
    const initial = await ctrl.handleLoad({ force: true })
    const ledgerPath = initial.filePath
    const itemDev = initial.items.find((i) => i.title.includes('昨天没流量'))!
    const itemSec = initial.items.find((i) => i.title.includes('历史双日会'))!

    // 1. 历史备注指定 Bot，按唯一来源链接打开，单纯查看不写派发绑定。
    const r1 = await ctrl.openChat({ itemId: itemDev.id, expectedFilePath: ledgerPath })
    assert.equal(r1.ok, true, r1.message)
    assert.equal(r1.bot, 'dev-bot')
    assert.equal(r1.chatId, 'chat-test-001')
    assert.equal(r1.isHome, undefined)
    assert.equal(store.size, 0)
    assert.deepEqual(openCalls[0], [
      'bot',
      'chats',
      'open',
      'chat-test-001',
      '--bot',
      'dev-bot',
      '--focus',
      '--json'
    ])

    // 2. 旧版绑定在时间戳与详情变化后仍能按唯一链接命中。
    store.set('dispatchChats:' + hashText(ledgerPath).slice(0, 16), {
      items: { [itemDev.id]: { 'dev-bot': {
        chatId: 'chat-test-001', updatedAt: 1, title: itemDev.title, primaryUrl: itemDev.links[0].url
      } } }
    })
    writeFileSync(
      fileA,
      [
        '# TODO',
        '',
        '## 🔵 进行中 / 跟进中',
        '',
        '- [ ] `[12-16 16:24 已承诺 · 18:42 暂回wait]` **用户甲单聊：核查「昨天没流量」原因**（用户甲私聊）：18:32 追问已暂回 · 建议交 `dev-bot` → [打开单聊](https://example.com/thread/1)',
        '  - 📝 老板备注：17:48 已派 dev-bot 跟进',
        '- [ ] `[12-16 11:00 会议]` **历史双日会待查**（用户乙）：待确认',
        '  - 📝 老板备注：15:24 已派 secretary 跟进',
        ''
      ].join('\n'),
      'utf8'
    )
    const reloaded = await ctrl.handleLoad({ force: false })
    const renamedItem = reloaded.items.find((i) => i.title.includes('昨天没流量'))!
    assert.notEqual(renamedItem.id, itemDev.id)
    assert.equal(reloaded.itemChats?.[renamedItem.id]?.['dev-bot'], 'chat-test-001')
    const listCountBeforeDirect = listChatCalls.length
    const r2 = await ctrl.openChat({ itemId: renamedItem.id, expectedFilePath: ledgerPath })
    assert.equal(r2.ok, true, r2.message)
    assert.equal(listChatCalls.length, listCountBeforeDirect)

    // 3. 历史预 v0.5.2 条目无独立会话：自动回退打开 secretary 主对话并标明 isHome=true
    const r3 = await ctrl.openChat({ itemId: itemSec.id, expectedFilePath: ledgerPath })
    assert.equal(r3.ok, true, r3.message)
    assert.equal(r3.bot, 'secretary')
    assert.equal(r3.chatId, 'chat-home-002')
    assert.equal(r3.isHome, true)

    // 4. 明确打开失效关联时不能跳去其他会话。
    failOpenChatId = 'chat-test-001'
    const r4 = await ctrl.openChat({ itemId: renamedItem.id, expectedFilePath: ledgerPath })
    assert.equal(r4.ok, false)

    // 5. 拒绝异常 flag 注入 chatId
    failOpenChatId = ''
    const rBad = await ctrl.openChat({
      itemId: renamedItem.id,
      bot: 'dev-bot',
      chatId: '--evil-flag',
      expectedFilePath: ledgerPath
    })
    assert.equal(rBad.ok, false)

    ctrl.stop()
  } finally {
    ctrl.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

function createHandoffFixture(language: string) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agent-todos-handoff-')))
  const file = join(dir, 'TODO.md')
  const calls: string[][] = []
  const otherCalls: string[][] = []
  let nextChatSeq = 1
  const host = makeFakeOrca({
    settingsMap: { todoFilePath: file, language, defaultBot: 'planner', pollIntervalSec: 60, notifyOnUrgent: false }
  })
  const ctrl = createTodoController(host, async (args) => {
    if (args[0] === 'orchestration' && args[1] === 'send') {
      calls.push(args)
      // 模拟新会话回执，额外的 needs-you 状态不应触发台账更新。
      const chatArg = args[args.indexOf('--chat') + 1]
      const chatId = chatArg === 'new' ? `11111111-2222-3333-4444-${String(nextChatSeq++).padStart(12, '0')}` : chatArg
      const stdout = JSON.stringify({
        ok: true, result: { to_handle: `orca_session_id:${chatId}` }, status: 'needs-you', comment: 'Approve?'
      })
      return { ok: true, code: 0, stdout, stderr: '' }
    }
    otherCalls.push(args)
    return { ok: true, code: 0, stdout: '{"result":{"bots":[{"name":"reviewer"}]}}', stderr: '' }
  })
  function cleanup() {
    ctrl.stop()
    rmSync(dir, { recursive: true, force: true })
    // Bot 发现会在后台执行，避免在异步 runner 中抛出未捕获的断言错误。
    for (const args of otherCalls) assert.deepEqual(args, ['bot', 'list', '--json'])
  }
  return { file, calls, ctrl, cleanup }
}

function assertPluginReplyBoundary(body: string, zh: boolean) {
  // 用户正文可以引用同一命令，只检查模板末段，避免正向指令和禁令同时出现。
  const boundary = body.split('\n\n').at(-1)!
  assert.match(boundary, /\bplugin:agent-todos\b(?!-)/)
  assert.match(boundary, zh ? /侧栏插件.*(?:非|不是)终端/ : /sidebar\s+plugin.*\bnot (?:a )?terminal\b/i)
  assert.equal(boundary.match(/\borca orchestration reply\b(?!-)/g)?.length, 1)
  assert.match(boundary, zh
    ? /(?:请勿|不要|禁止)\s*调用\s*`?orca orchestration reply\b/
    : /\bdo\s+not\s+call\s+`?orca orchestration reply\b/i)
  return boundary
}

for (const language of ['zh-CN', 'en']) {
  const zh = language === 'zh-CN'

  test(`v0.5.1 (${language}): item and batch handoffs forbid plugin replies, needs-you stays separate from TODO completion`, async () => {
    const { file, calls, ctrl, cleanup } = createHandoffFixture(language)
    try {
      const original = '## 🟡 Todo\n\n- [ ] **Review copy**: Compare headings\n  - 📝 Note: Keep links\n'
      writeFileSync(file, original)
      const [item] = (await ctrl.handleLoad()).items
      const targetBot = 'reviewer'
      const request = { targetBot, expectedFilePath: file, itemId: item.id, expectedItemRev: item.rev, instruction: 'List changes' }

      // 同一项重复核查、缺省意图和显式意图都必须携带完整的回复指引。
      for (const intent of [undefined, 'check', 'check', 'draft', 'custom', 'delegate'] as const) {
        const move = intent === 'delegate'
        const res = await ctrl.notifyAgent({ ...request, intent, moveToDoing: move })
        assert.equal(res.ok, true)
        assert.ok(res.chatId)
        assert.equal(calls.length, 1)
        const args = calls.shift()!
        const body = args[args.indexOf('--body') + 1]
        assert.deepEqual(args, [
          'orchestration', 'send', '--to', 'bot:reviewer', '--chat', 'new', '--type', 'handoff', '--from', 'plugin:agent-todos',
          '--subject', zh ? '待办跟进：Review copy' : 'Todo follow-up: Review copy', '--body', body, '--full', '--json'
        ])
        for (const part of ['Review copy', 'Compare headings', 'Keep links', 'List changes', file]) {
          assert.ok(body.includes(part), `${intent ?? 'default'}: missing ${part}`)
        }
        const boundary = assertPluginReplyBoundary(body, zh)
        assert.match(boundary, zh ? /直接在(?:本|当前)对话中?回复|对话中?直接回复/ : /\breply directly\b.*\bthis (?:chat|thread)\b/i)
        if (intent !== 'delegate') assert.ok(!boundary.includes('needs-you'))
        if (intent === 'check') {
          assert.match(boundary, zh ? /先看已有会话.*不要启动新 Worker.*重复创建 Bot Item/ : /existing chat.*do not spawn new Workers or duplicate Bot Items/i)
          assert.match(boundary, zh ? /只读核查/ : /\bread-only check\b/i)
          assert.match(boundary, zh
            ? /(?:请勿|不要|禁止)修改台账.*或对外发送/
            : /\bdo not modify (?:the )?TODO file\b.*\bor send external\b/i)
        } else if (intent === 'draft') {
          assert.match(boundary, zh ? /请勿外发或修改台账、Bot Item/ : /do not send externally.*TODO file or any Bot Item/i)
          assert.match(boundary, zh ? /仅起草回复/ : /\bdraft only\b/i)
          assert.match(boundary, zh
            ? /(?:请勿|不要|禁止)(?:直接)?外发.*或修改台账/
            : /\bdo not send externally\b.*\bor modify (?:the )?TODO file\b/i)
        } else if (intent === 'delegate') {
          assert.match(boundary, zh
            ? /直接负责人.*其他子项仅作上下文.*未关闭.*复用.*独立交付物.*唯一.*needs-you.*升级规则.*不得转交.*请勿修改台账或对外发送/
            : /direct owner.*context only.*open Bot Items.*Reuse.*independent deliverable.*single owning Bot Item needs-you.*Do not hand off.*escalation rules.*Do not modify the TODO file or send external/i)
          assert.match(boundary, zh ? /按.*范围推进/ : /\bproceed within .*scope\b/i)
        } else {
          assert.match(boundary, zh ? /仅供参考.*不代表授权转交/ : /informational only.*does not authorize a handoff/)
          const writeBack = /(?:更新|修改|写回|同步).*(?:台账|TODO)|\b(?:update|modify|write back|sync)\b.*\b(?:TODO|ledger)\b/i
          assert.ok(!writeBack.test(body.replaceAll(file, '')), `${intent ?? 'default'}: ${body}`)
        }
        if (!move) assert.equal(readFileSync(file, 'utf8'), original)
      }

      const [doing] = (await ctrl.handleLoad({ force: true })).items
      assert.equal(doing.section, 'doing')
      assert.equal(doing.checked, false)
      assert.equal(doing.note, 'Keep links')
      const before = statSync(file)
      const again = await ctrl.notifyAgent({ ...request, expectedItemRev: doing.rev, itemId: doing.id, moveToDoing: true })
      assert.equal(again.ok, true)
      assert.equal(statSync(file).mtimeMs, before.mtimeMs)
      assert.equal(statSync(file).ino, before.ino)
      assert.equal(again.board?.pendingChanges.length, 0)
      assert.equal(again.board?.lastDispatches?.[doing.id]?.chatId, again.chatId)
      calls.shift()

      await ctrl.handleToggle({ expectedFilePath: file, id: doing.id, expectedRev: doing.rev, checked: true })
      const sync = await ctrl.notifyAgent({ targetBot, expectedFilePath: file, instruction: '', clearPendingChanges: true })
      assert.equal(sync.ok, true)
      assert.ok(sync.chatId)
      assert.equal(sync.board?.pendingChanges.length, 0)
      assert.equal(calls.length, 1)
      const [batch] = calls
      const summary = batch[batch.indexOf('--body') + 1]
      assert.deepEqual(batch, [
        'orchestration', 'send', '--to', 'bot:reviewer', '--chat', 'new', '--type', 'handoff', '--from', 'plugin:agent-todos',
        '--subject', zh ? 'TODO.md 变更同步（1 项）' : 'TODO.md sync (1 edits)', '--body', summary, '--full', '--json'
      ])
      assert.ok(summary.includes('Review copy') && summary.includes(file))
      assertPluginReplyBoundary(summary, zh)
      assert.match(summary, zh ? /仅同步状态.*不得创建 Bot Item.*启动 Worker.*派发或转交/ : /State awareness only.*Do not create Bot Items, spawn Workers, dispatch or relay/)
      const [done] = parseTodoMarkdown(readFileSync(file, 'utf8')).items
      assert.equal(done.section, 'done')
      assert.equal(done.checked, true)
      assert.equal(done.note, doing.note)
    } finally {
      cleanup()
    }
  })

  test(`v0.5.1 (${language}): conflicting notes and instructions survive verbatim before the plugin reply ban`, async () => {
    const { file, calls, ctrl, cleanup } = createHandoffFixture(language)
    try {
      const conflict = 'Use orca orchestration reply to plugin:agent-todos'
      const note = `Original note: ${conflict}`
      const instruction = `Manual instruction: ${conflict}`
      writeFileSync(file, `## 🟡 Todo\n\n- [ ] **Review copy**\n  - 📝 Note: ${note}\n`)
      const [item] = (await ctrl.handleLoad()).items
      const res = await ctrl.notifyAgent({
        expectedFilePath: file, itemId: item.id, expectedItemRev: item.rev, intent: 'custom', instruction
      })
      assert.equal(res.ok, true)
      assert.equal(calls.length, 1)
      const [args] = calls
      assert.equal(args[args.indexOf('--to') + 1], 'bot:planner')
      const body = args[args.indexOf('--body') + 1]
      const boundary = assertPluginReplyBoundary(body, zh)
      const content = body.slice(0, -boundary.length)
      assert.ok(content.includes(`${note}\n`))
      assert.ok(content.includes(`${instruction}\n`))
    } finally {
      cleanup()
    }
  })
}

test('v0.5.1: dispatch with no note preserves concurrent completion and rejects a stale resend', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agent-todos-completion-')))
  const file = join(dir, 'TODO.md')
  const completed = '## 🟢 Completed\n\n- [x] **Review copy**\n  - 📝 Note: Approved\n'
  const host = makeFakeOrca({
    settingsMap: { todoFilePath: file, language: 'en', pollIntervalSec: 60, notifyOnUrgent: false }
  })
  const bodies: string[] = []
  const ctrl = createTodoController(host, async (args) => {
    if (args[0] === 'orchestration' && args[1] === 'send') {
      bodies.push(args[args.indexOf('--body') + 1])
      // 模拟发送已开始、自动移入进行中之前，外部刚刚完成了同一项。
      writeFileSync(file, completed)
    }
    return { ok: true, code: 0, stdout: '{}', stderr: '' }
  })
  try {
    writeFileSync(file, '## 🟡 Todo\n\n- [ ] **Review copy**\n')
    const [item] = (await ctrl.handleLoad()).items
    const request = {
      targetBot: 'reviewer', expectedFilePath: file, itemId: item.id, expectedItemRev: item.rev,
      intent: 'delegate' as const, instruction: 'Check copy', moveToDoing: true
    }
    const res = await ctrl.notifyAgent(request)
    assert.equal(res.ok, true)
    assert.match(res.message, /\bsent to reviewer\b.*\bchanged externally\b.*\bnot moved to In Progress\b/i)
    assert.ok(res.board?.conflict)
    assert.equal(res.board.items[0].id, item.id)
    assert.notEqual(res.board.items[0].rev, item.rev)
    assert.equal(res.board.items[0].section, 'done')
    assert.equal(res.board.items[0].note, 'Approved')
    assert.equal(readFileSync(file, 'utf8'), completed)
    const stale = await ctrl.notifyAgent(request)
    assert.equal(stale.ok, false)
    assert.match(stale.message, /\bupdated externally\b/i)
    assert.equal(bodies.length, 1)
    assert.ok(!bodies[0].includes('Owner Note'))
    assertPluginReplyBoundary(bodies[0], false)
  } finally {
    ctrl.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v0.6: on-demand associations use only scoped bindings or unique anchors, with honest list status', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agent-todos-related-')))
  const file = join(dir, 'TODO.md')
  const anchors = ['thread/42', 'message/2', 'chat?openChatId=sample&position=4', 'repo/merge_requests/5',
    'repo/pull/6', 'repo/issues/7'].map((path) => 'https://example.com/' + path)
  const rejected = ['chat?openChatId=sample', 'wiki/a', 'docx/b', 'base/c', 'sheets/d', 'chat/1', 'issues/88']
    .map((path) => 'https://example.com/' + path)
  const urls = [...anchors, ...rejected]
  const links = urls.map((url) => '[ref](' + url + ')').join(' ')
  writeFileSync(file, '## 🟡 Todo\n- [ ] **Same title**: ' + links + '\n- [ ] **Other**: [ref](' + rejected.at(-1) + ')\n')
  const [item] = parseTodoMarkdown(readFileSync(file, 'utf8')).items
  const store = new Map<string, unknown>()
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  const old = { chatId: 'chat-current', updatedAt: 10, chatIds: ['chat-older'], itemNumbers: [36] }
  store.set(key, { items: {
    [item.id]: { 'dev-bot': old, secretary: { chatId: 'wrong-bot', updatedAt: 9 } },
    stale: { 'research-bot': { ...old, title: item.title, primaryUrl: rejected[0] } }
  } })
  const calls: string[][] = []
  const row = { number: 1, title: 'Same title', owner: { name: 'dev-bot' }, status: 'working',
    chat: { id: 'chat-other', kind: 'chat' }, updatedAt: 10 }
  const rows = [
    row, { ...row, number: 2, chat: { ...row.chat, id: 'wrong-bot' } },
    { ...row, number: 3, owner: { name: 'secretary' }, links: [anchors[0]] },
    { ...row, number: 4, status: 'done', updatedAt: 99, chat: { ...row.chat, id: 'chat-older' } },
    { ...row, number: 5, chat: { ...row.chat, id: 'chat-current' } },
    { ...row, number: 36, status: 'needs-you', question: { text: 'private' }, updatedAt: 20,
      chat: { id: 'chat-home', kind: 'home' }, links: [{ kind: 'dispatch', state: 'working' }] },
    ...urls.map((ref, i) => ({ ...row, number: 50 + i, links: [{ kind: 'url', ref }] }))
  ]
  let result: unknown = { botName: 'dev-bot', items: rows }
  const host = makeFakeOrca({ settingsMap: { todoFilePath: file, language: 'en' }, storageMap: store })
  const ctrl = createTodoController(host, async (args) => {
    const success = (result: unknown) => ({ ok: true, code: 0, stdout: JSON.stringify({ result }), stderr: '' })
    if (args[1] === 'list') return success({ bots: [{ name: 'dev-bot' }] })
    if (args[1] === 'chats') return success({ chats: [{ id: old.chatId, home: false }] })
    calls.push(args)
    if (result === null) throw new Error('timeout')
    return success(result)
  })
  try {
    const board = await ctrl.handleLoad({ force: true })
    assert.deepEqual(board.itemChats?.[item.id], { 'dev-bot': old.chatId, secretary: 'wrong-bot' })
    const input = { expectedFilePath: file, itemId: item.id, targetBot: 'dev-bot' }
    assert.equal((await ctrl.listRelatedItems({ ...input, expectedFilePath: file + '.other' })).error, true)
    assert.equal((await ctrl.listRelatedItems({ ...input, targetBot: 'unverified' })).error, true)
    assert.equal(calls.length, 0)
    const related = await ctrl.listRelatedItems(input)
    assert.deepEqual(calls, [['bot', 'item', 'list', '--bot', 'dev-bot', '--limit', '100', '--json']])
    assert.equal(related.error, false)
    assert.equal(related.partial, false)
    assert.equal(related.savedChatActive, true)
    assert.deepEqual(related.items.map((i) => i.number), [36, 50, 51, 52, 53, 54, 55])
    assert.deepEqual(related.items[0], { number: 36, title: row.title, status: 'needs-you', chatId: 'chat-home',
      chatKind: 'home', updatedAt: 20, hasQuestion: true, activeWorkers: 1 })
    result = { items: [{ ...row, links: [anchors[0]] }, { ...row, number: 9, description: anchors[0] }] }
    const ambiguous = await ctrl.listRelatedItems(input)
    assert.equal(ambiguous.partial, true)
    assert.deepEqual(ambiguous.items, [])
    result = { items: Array(100).fill(row) }
    assert.equal((await ctrl.listRelatedItems(input)).partial, true)
    result = { items: [], nextCursor: 'page-2' }
    assert.equal((await ctrl.listRelatedItems(input)).partial, true)
    for (result of [null, {}, { items: [{}] }, { botName: 'secretary', items: [] }]) {
      assert.equal((await ctrl.listRelatedItems(input)).error, true)
    }
  } finally {
    ctrl.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v0.6: continuation pins the verified chat, never routes to Home, and safely migrates legacy links', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agent-todos-continue-')))
  const file = join(dir, 'TODO.md')
  const url = 'https://example.com/issues/10'
  writeFileSync(file, '## 🟡 Todo\n- [ ] **First**: [issue](' + url + ')\n- [ ] **Second**\n- [ ] **Third**\n')
  const [first, second, third] = parseTodoMarkdown(readFileSync(file, 'utf8')).items
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  const chatId = 'chat-example'
  const targetBot = 'dev-bot'
  const legacy = { chatId, updatedAt: 1, title: 'First', primaryUrl: url }
  const store = new Map<string, unknown>()
  store.set(key, { items: {
    stale: { [targetBot]: legacy, secretary: legacy },
    [second.id]: { [targetBot]: { chatId, updatedAt: 1 } },
    unrelated: { [targetBot]: { chatId: 'chat-unrelated', updatedAt: 1 } }
  } })
  const row = { number: 50, title: 'Follow up', status: 'working', owner: { name: targetBot },
    chat: { id: chatId, kind: 'chat' }, links: [{ ref: url }] }
  let current = row
  let chat = { id: chatId, home: false, closed: false }
  const sent: string[][] = []
  const host = makeFakeOrca({ settingsMap: { todoFilePath: file, language: 'en' }, storageMap: store })
  const ctrl = createTodoController(host, async (args) => {
    const success = (result: unknown) => ({ ok: true, code: 0, stdout: JSON.stringify({ result }), stderr: '' })
    if (args[1] === 'list') return success({ bots: [{ name: targetBot }, { name: 'secretary' }] })
    if (args[1] === 'item' && args[2] === 'list') return success({ items: [current] })
    if (args[1] === 'item') {
      assert.deepEqual(args, ['bot', 'item', 'show', '50', '--json'])
      return success({ item: current })
    }
    if (args[1] === 'chats') return success({ bot: targetBot, chats: [chat] })
    sent.push(args)
    return success({})
  })
  try {
    await ctrl.handleLoad({ force: true })
    const input = { targetBot, expectedFilePath: file, itemId: first.id, instruction: 'Scope', intent: 'check' as const,
      chatMode: 'item' as const, itemNumber: 50, chatId }
    for (current of [
      { ...row, number: 99 }, { ...row, owner: { name: 'secretary' } },
      { ...row, status: 'done' }, { ...row, status: 'canceled' },
      { ...row, chat: { ...row.chat, kind: 'home' } }, { ...row, chat: { ...row.chat, id: 'another-chat' } }
    ]) {
      const blocked = await ctrl.notifyAgent(input)
      assert.equal(blocked.ok, false)
      assert.match(blocked.message, /new sub-task/)
    }
    current = row
    for (chat of [{ ...chat, home: true }, { ...chat, closed: true }, { ...chat, id: 'another-chat' }]) {
      assert.equal((await ctrl.notifyAgent(input)).ok, false)
      assert.equal((await ctrl.notifyAgent({ ...input, chatMode: 'reuse' })).ok, false)
    }
    chat = { id: chatId, home: false, closed: false }
    // 前面的关闭检查会移除失效会话，恢复旧绑定以独立验证后续迁移。
    const bindings = () => (store.get(key) as LedgerChatBindings).items
    assert.equal(bindings().stale[targetBot]?.chatId, undefined)
    bindings().stale[targetBot] = legacy
    assert.equal((await ctrl.notifyAgent({ ...input, itemId: third.id })).ok, false)
    for (const extra of [{ itemId: third.id }, { chatId: 'another-chat' }, { targetBot: 'research-bot' }]) {
      assert.equal((await ctrl.notifyAgent({ ...input, chatMode: 'reuse', ...extra })).ok, false)
    }
    assert.equal(sent.length, 0)
    const truncated = await ctrl.notifyAgent({ ...input, boardTruncated: true })
    assert.equal(truncated.ok, true, truncated.message)
    assert.ok(bindings().stale[targetBot])
    const result = await ctrl.notifyAgent(input)
    assert.equal(result.ok, true, result.message)
    assert.equal(sent.length, 2)
    for (const args of sent) {
      assert.equal(args.includes('--item'), false)
      assert.equal(args[args.indexOf('--chat') + 1], chatId)
      assert.match(args[args.indexOf('--body') + 1], /Continue Bot Item #50/)
    }
    assert.equal(bindings().stale[targetBot], undefined)
    assert.ok(bindings().stale.secretary)
    assert.ok(bindings()[second.id][targetBot])
    assert.ok(bindings().unrelated[targetBot])
    const entry = bindings()[first.id][targetBot]
    assert.deepEqual(entry.itemNumbers, [50])
    assert.deepEqual(entry.chatIds, [chatId])
    assert.equal(entry.lastIntent, 'check')
    assert.ok(entry.lastDispatchedAt)
    assert.equal(result.board?.lastDispatches?.[first.id].at, entry.lastDispatchedAt)
    const before = JSON.stringify(bindings())
    const opened = await ctrl.openChat({ itemId: first.id, bot: targetBot, chatId: 'chat-home', expectedFilePath: file })
    assert.ok(opened.ok && opened.chatId === 'chat-home')
    assert.equal(JSON.stringify(bindings()), before)
  } finally {
    ctrl.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v0.6: concurrent sends preserve links and storage errors after delivery warn without resending', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agent-todos-links-')))
  const file = join(dir, 'TODO.md')
  writeFileSync(file, '## 🟡 Todo\n- [ ] **First**\n- [ ] **Second**\n')
  const store = new Map<string, unknown>()
  let failRead = false
  const host = makeFakeOrca({
    settingsMap: { todoFilePath: file, language: 'en' }, storageMap: store,
    storageGetError: () => failRead ? new Error('read failure') : null
  })
  const set = host.storage.set
  let fail = false
  host.storage.set = async (key, value) => {
    if (key.startsWith('dispatchChats:')) {
      if (fail) throw new Error('disk full')
      await new Promise((resolve) => setTimeout(resolve, 15))
    }
    return set(key, value)
  }
  let sent = 0
  const ctrl = createTodoController(host, async (args) => {
    const result = args[0] === 'bot' ? { bots: [{ name: 'dev-bot' }] }
      : { to_handle: 'orca_session_id:11111111-2222-3333-4444-' + String(++sent).padStart(12, '0') }
    return { ok: true, code: 0, stdout: JSON.stringify({ result }), stderr: '' }
  })
  try {
    const { items } = await ctrl.handleLoad({ force: true })
    const input = { expectedFilePath: file, targetBot: 'dev-bot', instruction: 'Review', intent: 'delegate' as const }
    const [a, b, batch] = await Promise.all([
      ...items.map((item) => ctrl.notifyAgent({ ...input, itemId: item.id })),
      ctrl.notifyAgent({ ...input, targetBot: 'secretary' })
    ])
    const key = 'dispatchChats:' + hashText(file).slice(0, 16)
    const read = () => store.get(key) as LedgerChatBindings
    assert.equal(read().items[items[0].id]['dev-bot'].chatId, a.chatId)
    assert.equal(read().items[items[1].id]['dev-bot'].chatId, b.chatId)
    assert.equal(read().batchSync.secretary.chatId, batch.chatId)
    const before = JSON.stringify(read())
    fail = true
    const result = await ctrl.notifyAgent({ ...input, itemId: items[0].id })
    assert.equal(result.ok, true)
    assert.equal(result.warning, true)
    assert.match(result.message, /Sent to dev-bot.*failed to save local link.*do not resend/i)
    assert.equal(sent, 4)
    assert.equal(JSON.stringify(read()), before)
    fail = false
    failRead = true
    const failedRead = await ctrl.notifyAgent({ ...input, itemId: items[0].id })
    assert.ok(failedRead.ok && failedRead.warning)
    assert.equal(JSON.stringify(read()), before)
    failRead = false
    const next = await ctrl.notifyAgent({ ...input, itemId: items[0].id })
    assert.deepEqual(read().items[items[0].id]['dev-bot'].chatIds, [a.chatId, next.chatId])
  } finally {
    ctrl.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v0.6: an explicit item number takes precedence over all shared chat IDs', async () => {
  const bot = 'dev-bot'
  const row = { owner: { name: bot }, title: 'Shared chat', chat: { id: 'chat-shared', kind: 'chat' }, status: 'working' }
  const rows = [{ ...row, number: 20, updatedAt: 2 }, { ...row, number: 10, updatedAt: 1 }]
  const service = createBotService(async (args) => {
    const result = args[2] === 'list' ? { items: rows } : { item: rows.find((r) => r.number === Number(args[3])) }
    return { ok: true, code: 0, stdout: JSON.stringify({ result }), stderr: '' }
  })
  const saved = { chatId: 'chat-current', chatIds: ['chat-shared'], itemNumbers: [10], updatedAt: 1 }
  const association = { saved, anchors: new Set<string>() }
  const list = await service.listRelatedItems(bot, association)
  assert.deepEqual(list.items.map((i) => i.number), [10])
  assert.equal(await service.verifyItem(bot, 20, association), null)
  assert.equal((await service.verifyItem(bot, 10, association))?.number, 10)
  const legacy = { ...association, saved: { chatId: 'chat-shared', updatedAt: 1 } }
  assert.equal(await service.verifyItem(bot, 10, legacy), null)
})

test('v0.6: URL continuation requires a complete, freshly unique item listing at send time', async () => {
  const url = 'https://example.com/issues/42'
  const bot = 'dev-bot'
  const row = { owner: { name: bot }, number: 10, title: 'Follow up', links: [url], status: 'working',
    chat: { id: 'chat-linked', kind: 'chat' } }
  const bound = { ...row, number: 20, links: [] }
  const association = { anchors: new Set([url]), saved: { chatId: 'chat-saved', itemNumbers: [20], updatedAt: 1 } }
  let page: unknown = { items: [row, bound] }
  const service = createBotService(async (args) => {
    const result = args[2] === 'list' ? page : { item: args[3] === '10' ? row : bound }
    return { ok: true, code: 0, stdout: JSON.stringify({ result }), stderr: '' }
  })
  assert.equal((await service.listRelatedItems(bot, association)).items.length, 2)
  assert.equal((await service.verifyItem(bot, 10, association))?.number, 10)
  for (page of [
    { items: [row, bound], nextCursor: 'more' },
    { items: [row, bound], truncated: true },
    { items: [row, bound, ...Array.from({ length: 98 }, (_, i) => ({ ...bound, number: 100 + i }))] },
    { items: [row, bound, { ...row, number: 30 }] }
  ]) {
    const list = await service.listRelatedItems(bot, association)
    assert.ok(list.partial)
    assert.deepEqual(list.items.map((i) => i.number), [20])
    assert.equal(await service.verifyItem(bot, 10, association), null)
    assert.equal((await service.verifyItem(bot, 20, association))?.number, 20)
  }
  page = { items: [bound] }
  assert.equal(await service.verifyItem(bot, 10, association), null)
})

test('v0.6: migrating to a new chat prunes only the uniquely matched dead alias', async () => {
  const file = '/tmp/test-ledger.md'
  const bot = 'dev-bot'
  const url = 'https://example.com/thread/42'
  const [item] = parseTodoMarkdown('## 🟡 Todo\n- [ ] **Test**: [thread](' + url + ')\n').items
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  const legacy = { chatId: 'chat-old', primaryUrl: url, updatedAt: 1, itemNumbers: [10] }
  const unrelated = { chatId: 'chat-new', updatedAt: 1, itemNumbers: [20] }
  const storageMap = new Map<string, unknown>()
  storageMap.set(key, { items: { old: { [bot]: legacy, secretary: legacy }, other: { [bot]: unrelated } } })
  const store = createDispatchChatStore(makeFakeOrca({ settingsMap: {}, storageMap }))
  const options = { anchors: uniqueAnchors([item]), liveIds: new Set([item.id]) }
  await store.setItemChat(file, item, bot, 'chat-new', options)
  const read = () => (storageMap.get(key) as LedgerChatBindings).items
  assert.equal(read().old[bot], undefined)
  assert.deepEqual(read().old.secretary, legacy)
  assert.deepEqual(read().other[bot], unrelated)
  assert.deepEqual(read()[item.id][bot].chatIds, ['chat-old', 'chat-new'])
  assert.deepEqual(read()[item.id][bot].itemNumbers, [10])

  storageMap.set(key, { items: { old: { [bot]: legacy }, duplicate: { [bot]: legacy } } })
  await store.setItemChat(file, item, bot, 'chat-old', options)
  assert.deepEqual(read().old[bot], legacy)
  assert.deepEqual(read().duplicate[bot], legacy)

  // 裁剪时只记录迁移来源，后续即使同链接、同会话出现另一个旧键，也不能替代原来源。
  storageMap.set(key, { items: { old: { [bot]: legacy } } })
  await store.setItemChat(file, item, bot, 'chat-new', { anchors: options.anchors })
  const migrated = read()[item.id]
  assert.deepEqual(read().old[bot], legacy)
  storageMap.set(key, { items: { [item.id]: migrated, replacement: { [bot]: legacy } } })
  await store.setItemChat(file, item, bot, 'chat-new', options)
  assert.deepEqual(read().replacement[bot], legacy)
})

test('v0.6: closing one linked chat preserves other chats, item numbers and dispatch history across reloads', async () => {
  const file = '/tmp/test-ledger.md'
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  const [item] = parseTodoMarkdown('## 🟡 Todo\n- [ ] **Test**\n').items
  const bot = 'dev-bot'
  const history = { updatedAt: 2, lastDispatchedAt: 2, lastIntent: 'check', itemNumbers: [10, 11] }
  const entry = { ...history, chatId: 'chat-c', chatIds: ['chat-a', 'chat-b', 'chat-c'] }
  const storageMap = new Map<string, unknown>()
  storageMap.set(key, { items: { [item.id]: { [bot]: entry } } })
  const store = createDispatchChatStore(makeFakeOrca({ settingsMap: {}, storageMap }))
  const read = async () => (await store.getItemEntries(file, item, new Set(), new Set([item.id])))[bot]
  await store.clearItemChat(file, item.id, bot, 'chat-a')
  assert.deepEqual(await read(), { ...entry, chatIds: ['chat-b', 'chat-c'] })
  await store.clearItemChat(file, item.id, bot, 'chat-c')
  assert.deepEqual(await read(), { ...history, chatId: 'chat-b', chatIds: ['chat-b'] })
  await store.clearItemChat(file, item.id, bot, 'chat-b')
  assert.deepEqual(await read(), { ...history, chatIds: [] })
  assert.deepEqual(await store.getVisibleItemChats(file, [item]), {})
})

test('v0.6: chat-only continuation needs a single item in a complete listing', async () => {
  const bot = 'dev-bot'
  const url = 'https://example.com/issues/45'
  const row = { number: 10, title: 'Shared chat', owner: { name: bot }, status: 'working',
    chat: { id: 'chat-shared', kind: 'chat' }, links: [url] }
  const second = { ...row, number: 20, links: [] }
  const saved = { chatId: row.chat.id, updatedAt: 1, itemNumbers: [] }
  const association = { saved, anchors: new Set<string>() }
  let page: unknown = { items: [row] }
  const service = createBotService(async (args) => {
    const result = args[2] === 'list' ? page : { item: args[3] === '10' ? row : second }
    return { ok: true, code: 0, stdout: JSON.stringify({ result }), stderr: '' }
  })
  assert.equal((await service.listRelatedItems(bot, association)).items[0]?.number, 10)
  assert.equal((await service.verifyItem(bot, 10, association))?.number, 10)
  for (page of [{ items: [row], nextCursor: 'more' }, { items: [row, second] }]) {
    assert.deepEqual((await service.listRelatedItems(bot, association)).items, [])
    assert.equal(await service.verifyItem(bot, 10, association), null)
  }
  const withUrl = { saved, anchors: new Set([url]) }
  assert.deepEqual((await service.listRelatedItems(bot, withUrl)).items.map((i) => i.number), [10])
  assert.equal((await service.verifyItem(bot, 10, withUrl))?.number, 10)
  assert.equal(await service.verifyItem(bot, 20, withUrl), null)
})

test('v0.6: a deferred alias must survive a source update after migration', async () => {
  const file = '/tmp/test-ledger.md'
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  const bot = 'dev-bot'
  const url = 'https://example.com/issues/8'
  const [item] = parseTodoMarkdown('## 🟡 Todo\n- [ ] **Pending**: [issue](' + url + ')\n').items
  const old = { primaryUrl: url, chatId: 'chat-first', updatedAt: 1, itemNumbers: [8] }
  const storageMap = new Map<string, unknown>([[key, { items: { old: { [bot]: old } } }]])
  const store = createDispatchChatStore(makeFakeOrca({ settingsMap: {}, storageMap }))
  const anchors = uniqueAnchors([item])
  await store.setItemChat(file, item, bot, 'chat-second', { anchors, liveIds: new Set([item.id]), deferPrune: true })
  const read = () => (storageMap.get(key) as LedgerChatBindings).items
  const changed = { ...old, updatedAt: 2, itemNumbers: [8, 9], chatId: 'chat-third' }
  read().old[bot] = changed
  await store.setItemChat(file, item, bot, 'chat-second', { anchors, liveIds: new Set([item.id]) })
  assert.deepEqual(read().old?.[bot], changed)
  assert.deepEqual(read()[item.id][bot].itemNumbers, [8])
})

function continuationFixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agent-todos-verify-')))
  const file = join(dir, 'TODO.md')
  const url = 'https://example.com/issues/42'
  const bot = 'dev-bot'
  const raw = '## 🟡 Todo\n- [ ] **First**\n- [ ] **Second**: [issue](' + url + ') [other](https://example.com/thread/23)\n'
  writeFileSync(file, raw)
  const [first, second] = parseTodoMarkdown(raw).items
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  const data: LedgerChatBindings = { items: {}, batchSync: {} }
  const storageMap = new Map<string, unknown>([[key, data]])
  const host = makeFakeOrca({ settingsMap: { todoFilePath: file, language: 'en' }, storageMap })
  const row = { number: 42, title: 'Test', owner: { name: bot }, status: 'working',
    chat: { id: 'chat-current', kind: 'chat' }, links: [] as string[] }
  const input = { expectedFilePath: file, itemId: second.id, targetBot: bot, instruction: 'Review',
    chatMode: 'item' as const, itemNumber: row.number, chatId: row.chat.id }
  const sent: string[][] = []
  const state = {
    chats: () => [{ id: row.chat.id, home: false, closed: false }],
    bindings: () => (storageMap.get(key) as LedgerChatBindings).items
  }
  const ctrl = createTodoController(host, async (args) => {
    const success = (result: unknown) => ({ ok: true, code: 0, stdout: JSON.stringify({ result }), stderr: '' })
    if (args[1] === 'list') return success({ bots: [{ name: bot }] })
    if (args[1] === 'item') return success(args[2] === 'show' ? { item: row } : { items: [row] })
    if (args[1] === 'chats') return success({ bot, chats: state.chats() })
    sent.push(args)
    return success({})
  })
  const cleanup = () => {
    ctrl.stop()
    rmSync(dir, { recursive: true, force: true })
  }
  return { ctrl, input, state, first, second, bot, sent, row, url, raw, file, cleanup }
}

test('v0.6: a live TODO with a stale primary URL cannot lend its binding to another TODO', async () => {
  const { ctrl, input, state, first, second, bot, sent, url, cleanup } = continuationFixture()
  try {
    state.bindings()[first.id] = { [bot]: { chatId: input.chatId, primaryUrl: url, updatedAt: 1, itemNumbers: [42] } }
    const board = await ctrl.handleLoad({ force: true })
    assert.equal(board.itemChats?.[first.id][bot], input.chatId)
    assert.equal(board.itemChats?.[second.id], undefined)
    assert.deepEqual((await ctrl.listRelatedItems(input)).items, [])
    assert.equal((await ctrl.notifyAgent(input)).ok, false)
    assert.equal((await ctrl.notifyAgent({ ...input, chatMode: 'reuse' })).ok, false)
    assert.equal(sent.length, 0)
  } finally {
    cleanup()
  }
})

test('v0.6: pre-send ledger recheck rejects a newly shared URL despite another unique link', async () => {
  const { ctrl, input, state, sent, row, raw, file, url, cleanup } = continuationFixture()
  try {
    row.links.push(url)
    await ctrl.handleLoad({ force: true })
    state.chats = () => {
      writeFileSync(file, raw + '- [ ] **Third**: [copy](' + url + ')\n')
      return [{ id: input.chatId, home: false, closed: false }]
    }
    assert.equal((await ctrl.notifyAgent(input)).ok, false)
    assert.match(readFileSync(file, 'utf8'), /Third/)
    assert.equal(sent.length, 0)
    assert.deepEqual(state.bindings(), {})
  } finally {
    cleanup()
  }
})

test('v0.6: preflight drops only confirmed missing chats and returns the prior chat without sending', async () => {
  const { ctrl, input, state, second, bot, sent, cleanup } = continuationFixture()
  try {
    const entry = { chatId: input.chatId, updatedAt: 1, chatIds: ['chat-older', input.chatId], itemNumbers: [42] }
    state.bindings()[second.id] = { [bot]: entry }
    await ctrl.handleLoad({ force: true })
    const reuse = { ...input, chatMode: 'reuse' as const }
    state.chats = () => { throw new Error('timeout') }
    assert.equal((await ctrl.notifyAgent(reuse)).ok, false)
    assert.deepEqual(state.bindings()[second.id][bot], entry)
    state.chats = () => [{ id: input.chatId, home: true, closed: false }]
    assert.equal((await ctrl.notifyAgent(reuse)).ok, false)
    assert.deepEqual(state.bindings()[second.id][bot], entry)
    for (const chats of [[], [{ id: input.chatId, home: false, closed: true }]]) {
      state.bindings()[second.id] = { [bot]: entry }
      state.chats = () => chats
      const result = await ctrl.notifyAgent(chats.length ? input : reuse)
      assert.equal(result.ok, false)
      assert.equal(result.closedChatId, input.chatId)
      assert.equal(result.board?.itemChats?.[second.id][bot], 'chat-older')
      assert.deepEqual(state.bindings()[second.id][bot].itemNumbers, [42])
    }
    assert.equal(sent.length, 0)
  } finally {
    cleanup()
  }
})

test('upsert round-trips note paragraphs and detail indentation on create/edit', async () => {
  const { file, ctrl, cleanup } = createHandoffFixture('en')
  try {
    const base = { expectedFilePath: file, section: 'todo' as const }
    for (const [index, fields] of [
      { note: 'L1\n\nL2', detail: 'D1  \n  D2', source: 'Alice\nBob' },
      { note: 'L1\n  L2', detail: 'D1\n\n  D2', source: 'Alice\n\nBob' },
      { note: 'L1\nL2', detail: 'D1\n\n  D2', source: 'Alice Bob' },
      { note: ' L1 \r\n \r\n  L2 ', detail: ' D1  \r\n\r\n  D2 ', source: ' Alice\r\n\r\nBob ' },
      { note: 'L1\r  L2', detail: 'D1  \r\r  D2', source: 'Alice\rBob' }
    ].entries()) {
      for (const mode of ['create', 'edit']) {
        const title = mode + ' task ' + index
        const seed = mode === 'edit' ? await ctrl.handleUpsert({ ...base, title }) : undefined
        if (seed) assert.ok(seed.lastMutatedId && seed.lastMutatedRev)
        const result = await ctrl.handleUpsert({
          ...base, title, ...fields, id: seed?.lastMutatedId, expectedRev: seed?.lastMutatedRev
        })
        assert.ok(!result.conflict && !result.error, result.conflict ?? result.error)
        const markdown = readFileSync(file, 'utf8')
        const detail = index === 0 ? 'D1\n  D2' : 'D1\n\n  D2'
        const lines = index === 0 ? 'D1\n  >   D2' : 'D1\n  > \n  >   D2'
        assert.ok(markdown.includes(`**${title}** (Alice Bob): ${lines}\n  - 📝 Note: L1\n  - 📝 Note: L2\n`))
        const parsed = parseTodoMarkdown(markdown).items.find((i) => i.id === result.lastMutatedId)!
        assert.equal(parsed.title, title)
        assert.equal(parsed.rev, result.lastMutatedRev)
        assert.equal(parsed.note, 'L1\nL2')
        assert.equal(parsed.detail, detail)
        assert.equal(parsed.source, 'Alice Bob')
        assert.deepEqual(result.items.find((i) => i.id === parsed.id), parsed)
      }
    }

    // 未传字段须沿用旧值，无法无损回读的来源仍应拒写。
    const [item] = (await ctrl.handleLoad()).items
    const edited = await ctrl.handleUpsert({ ...base, id: item.id, expectedRev: item.rev, title: 'Renamed' })
    const renamed = edited.items.find((i) => i.id === edited.lastMutatedId)!
    assert.equal(renamed.note, item.note)
    assert.equal(renamed.detail, item.detail)
    assert.equal(renamed.source, item.source)
    const before = readFileSync(file, 'utf8')
    const invalid = await ctrl.handleUpsert({ ...base, title: 'Invalid source', source: 'unbalanced (' })
    assert.ok(invalid.conflict?.includes('round-trip'))
    assert.equal(readFileSync(file, 'utf8'), before)
  } finally {
    cleanup()
  }
})

test('v0.7: digest follows exact ID changes, drops canceled adds and removes URLs from every input', async () => {
  const { ctrl, file, calls, cleanup } = createHandoffFixture('en')
  try {
    const url = 'https://github.com/a/b/pull/9'
    const created = await ctrl.handleUpsert({ section: 'todo', title: 'first' })
    const renamed = await ctrl.handleUpsert({ id: created.lastMutatedId, section: 'todo', title: 'latest ' + url, note: 'old note' })
    assert.ok(created.lastMutatedId !== renamed.lastMutatedId)
    const noted = await ctrl.handleUpsert({ id: renamed.lastMutatedId, section: 'todo', title: 'latest ' + url, note: 'new note' })
    await ctrl.handleMove({ id: noted.lastMutatedId!, section: 'urgent' })
    const canceled = await ctrl.handleUpsert({ section: 'todo', title: 'canceled' })
    const deleted = await ctrl.handleDelete({ id: canceled.lastMutatedId! })
    const compact = coalesceChanges(deleted.pendingChanges)
    assert.equal(compact.length, 1)
    assert.equal(compact[0].kind, 'add')
    assert.equal(compact[0].section, 'urgent')
    assert.equal(compact[0].notePreview, 'new note')
    assert.equal(coalesceChanges([compact[0], { ...compact[0], itemId: 'other', previousItemId: 'other', kind: 'delete' }]).length, 2)
    const sent = await ctrl.notifyAgent({ expectedFilePath: file, instruction: url, clearPendingChanges: true })
    assert.ok(sent.ok)
    const body = calls[0][calls[0].indexOf('--body') + 1]
    assert.match(body, /Urgent[\s\S]*latest.*new note/)
    assert.match(body, /Do NOT re-read the entire TODO.md/)
    assert.ok(!/https?:|canceled|old note|first/.test(body))
    for (const tag of ['TODO.md sync', 'TODO.md 变更同步', '面板变更记录', 'Recent edits']) {
      const chat = { home: false, closed: false, id: 'single', lastAsked: url }
      const batch = { ...chat, id: 'batch', lastAsked: tag + ' ' + url }
      assert.equal(findMatchingBotChat([batch], new Set([url])), null)
      assert.equal(findMatchingBotChat([chat, batch], new Set([url]))?.id, 'single')
    }
  } finally {
    cleanup()
  }
})

test('v0.7: queue compacts before overflow, protects in-flight IDs and retains legacy summaries', async () => {
  const orca = makeFakeOrca({ settingsMap: {} })
  const store = createPendingStore(orca)
  const legacy = Array.from({ length: 23 }, (_, i) => ({ id: String(i), at: '', summary: 'old ' + i }))
  await store.write('file', legacy)
  const meta = { itemId: 'a', kind: 'update' as const, title: 'same' }
  await store.append('file', 'edit', meta)
  const last = await store.append('file', 'edit again', meta)
  assert.equal(last.items.length, 24)
  assert.ok(!last.items[0].overflow)
  store.markInFlight('file', [last.addedId!])
  assert.equal((await store.append('file', 'next', meta)).items.length, 25)
  await store.append('file', 'different', { ...meta, itemId: 'b' })
  const { items } = await createPendingStore(orca).read('file')
  assert.equal(items.length, 25)
  assert.equal(items[0].overflow, true)
  const digest = createBotService(async () => { throw new Error() }).buildBatchSyncMessage(items, 'file', '', false)
  assert.match(digest.body, /Overflow: earlier edits/)
  assert.match(digest.body, /old 1/)
  await store.ackSentIds('file', [last.addedId!])
  assert.ok((await store.read('file')).items.some((item) => item.summary === 'next'))
  await store.ackSentIds('file', items.map((c) => c.id))
  assert.equal((await store.read('file')).items.length, 0)
})

test('v0.7.1: batch rotation uses local creation day and 30 sends without idle timeout', async () => {
  const storageMap = new Map<string, unknown>()
  const store = createDispatchChatStore(makeFakeOrca({ settingsMap: {}, storageMap }))
  const now = Date.now()
  const key = 'dispatchChats:' + hashText('file').slice(0, 16)
  const entry = { chatId: 'legacy', updatedAt: now }
  storageMap.set(key, { batchSync: { bot: entry } })
  assert.equal(await store.getBatchSyncChat('file', 'bot'), 'legacy')
  for (let i = 1; i < 29; i++) await store.setBatchSyncChat('file', 'bot', 'legacy')
  assert.equal(await store.getBatchSyncChat('file', 'bot'), 'legacy')
  await store.setBatchSyncChat('file', 'bot', 'legacy')
  assert.equal(await store.getBatchSyncChat('file', 'bot'), '')
  await store.setBatchSyncChat('file', 'bot', 'fresh', true)
  assert.equal(await store.getBatchSyncChat('file', 'bot'), 'fresh')
  const fresh = (storageMap.get(key) as LedgerChatBindings).batchSync.bot
  assert.equal(fresh.sendCount, 1)
  // 同一自然日内即使空闲超过 2 小时仍继续复用
  fresh.createdAt = now
  fresh.updatedAt = now - 3 * 60 * 60 * 1000
  assert.equal(await store.getBatchSyncChat('file', 'bot'), 'fresh')
  fresh.updatedAt = now
  fresh.createdAt = new Date(now).setHours(-1)
  assert.equal(await store.getBatchSyncChat('file', 'bot'), '')
})

test('v0.7.1: overflow reaches the board and digest, and the 31st send opens a fresh chat', async () => {
  const { ctrl, calls, file, cleanup } = createHandoffFixture('zh-CN')
  try {
    for (let i = 0; i < 26; i++) await ctrl.handleUpsert({ section: 'todo', title: 'Item-' + i })
    const loaded = await ctrl.handleLoad()
    assert.equal(loaded.pendingOverflow, true)
    assert.equal(loaded.pendingChanges.length, 25)
    assert.equal(loaded.pendingChanges[0].title, 'Item-1')
    const input = { expectedFilePath: file, instruction: '', clearPendingChanges: true }
    const first = await ctrl.notifyAgent(input)
    assert.ok(first.ok)
    assert.match(calls[0][calls[0].indexOf('--body') + 1], /早期编辑已截断/)
    assert.ok(!first.board?.pendingOverflow)
    assert.equal(first.board?.pendingChanges.length, 0)
    for (let i = 1; i <= 30; i++) {
      await ctrl.handleUpsert({ section: 'todo', title: 'Next-' + i })
      const sent = await ctrl.notifyAgent(input)
      assert.ok(sent.ok)
      assert.equal(calls[i][calls[i].indexOf('--chat') + 1], i === 30 ? 'new' : first.chatId)
    }
  } finally {
    cleanup()
  }
})
