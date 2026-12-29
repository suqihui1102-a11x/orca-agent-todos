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
import { mock } from 'node:test'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { parseTodoMarkdown, scanMarkdownLinks, serializeTodoMarkdown } from '../src/parser'
import { defaultCliRunner, resolveOrcaBinary, type CliRunner } from '../src/orca-cli'
import type { TodoBoard, TodoItem } from '../src/protocol'
import * as main from '../src/worker'
import { createTodoController } from '../src/worker'
import { createPanelActions } from '../src/web/actions'
import { createInitialState, draftCacheKey } from '../src/web/state'
import { createBotService, findMatchingBotChat } from '../src/worker/bots'
import { createChatMigration, createDispatchChatStore, type LedgerChatBindings, uniqueAnchors } from '../src/worker/chats'
import { createDiskReader, hashText, writeAtomicSync } from '../src/worker/disk'
import { coalesceChanges, createPendingStore } from '../src/worker/pending'
import { createStatusService } from '../src/worker/status'

function makeFakeOrca(opts: {
  settingsMap: Record<string, unknown>
  storageMap?: Map<string, unknown>
  settingsGetError?: (key: string) => Error | null
  storageGetError?: () => Error | null
  storageSetError?: () => Error | null
  onHostCall?: (method: string, params: unknown) => void
  onPanelPost?: (event: string, payload: unknown) => void
}) {
  const store = opts.storageMap ?? new Map<string, unknown>()
  return {
    settings: {
      get: async (k: string) => {
        const err = opts.settingsGetError?.(k)
        if (err) throw err
        return opts.settingsMap[k]
      },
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
    assert.equal(delegateRes.board?.pendingChanges.length, notedUrgent.pendingChanges.length)
    assert.deepEqual(delegateRes.board?.pendingChanges.slice(0, -1), notedUrgent.pendingChanges.slice(0, -1))
    assert.deepEqual(
      { ...delegateRes.board?.pendingChanges.at(-1), sealIds: undefined },
      { ...notedUrgent.pendingChanges.at(-1), afterRev: '', sealIds: undefined }
    )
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

function createHandoffFixture(
  language: string, onSend?: () => Promise<void>, settingsGetError?: (key: string) => Error | null
) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agent-todos-handoff-')))
  const file = join(dir, 'TODO.md')
  const calls: string[][] = []
  const otherCalls: string[][] = []
  let nextChatSeq = 1
  const storageMap = new Map<string, unknown>()
  const host = makeFakeOrca({
    storageMap, settingsGetError,
    settingsMap: { todoFilePath: file, language, defaultBot: 'planner', pollIntervalSec: 60, notifyOnUrgent: false }
  })
  const ctrl = createTodoController(host, async (args) => {
    if (args[0] === 'orchestration' && args[1] === 'send') {
      calls.push(args)
      await onSend?.()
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
  return { file, calls, ctrl, cleanup, storageMap, host }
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
  await store.ackSentIds('file', items.map((c) => c.id), items[0].overflowGeneration)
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

test('settings switch keeps both ledgers safe on every partial write and reloads persisted access', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'todos-settings-')))
  const oldPath = join(dir, 'old.md')
  const newPath = join(dir, 'new.md')
  try {
    for (const [from, to, revokeFirst] of [
      ['read-write', 'off', true], ['read-write', 'read', true], ['read', 'off', true], ['off', 'off', true],
      ['off', 'read-write', false], ['off', 'read', false], ['read', 'read-write', false], ['read', 'read', false]
    ] as const) {
      const sequence = [...(revokeFirst ? ['off'] : []), newPath, 'bot', 'en', false, 8, ...(to === 'off' ? [] : [to])]
      for (let failAt = 0; failAt <= sequence.length; failAt++) {
        const settingsMap = { todoFilePath: oldPath, agentAccess: from }
        const host = makeFakeOrca({ settingsMap })
        const writes: unknown[] = []
        const set = host.settings.set
        host.settings.set = async (key, value) => {
          writes.push(value)
          if (writes.length === failAt + 1) throw new Error('settings failed')
          await set(key, value)
        }
        const ctrl = createTodoController(host, async () => ({ ok: true, code: 0, stdout: '{}', stderr: '' }))
        try {
          const saving = ctrl.handleSaveSettings({
            todoFilePath: newPath, agentAccess: to, defaultBot: 'bot', language: 'en', notifyOnUrgent: false, pollIntervalSec: 8
          })
          if (failAt === sequence.length) {
            await saving
            assert.deepEqual(writes, sequence)
            assert.equal(settingsMap.agentAccess, to)
          } else {
            await assert.rejects(saving, /settings failed/)
            const exposed = failAt >= sequence.indexOf(newPath)
            assert.deepEqual(writes, [...sequence.slice(0, failAt + 1), ...(exposed ? ['off'] : [])])
            assert.equal(settingsMap.agentAccess, exposed || (revokeFirst && failAt > 0) ? 'off' : from)
          }
          const board = await ctrl.handleLoad()
          assert.equal(board.filePath, settingsMap.todoFilePath)
          assert.equal(board.config.agentAccess, settingsMap.agentAccess)
          assert.equal((await ctrl.callAgentTool('agent_todos_list', {})).ok, settingsMap.agentAccess !== 'off')
        } finally {
          ctrl.stop()
        }
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('unknown stored access blocks ledger switches and fails closed until settings recover', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'todos-access-')))
  let failRead = false
  let access = 'read-write'
  const settingsMap = {
    todoFilePath: join(dir, 'before.md'),
    get agentAccess() {
      if (failRead) throw new Error('read failed')
      return access
    },
    set agentAccess(value: string) { access = value }
  }
  const host = makeFakeOrca({ settingsMap })
  const ctrl = createTodoController(host, async () => ({ ok: true, code: 0, stdout: '{}', stderr: '' }))
  try {
    await ctrl.start()
    const todoFilePath = join(dir, 'after.md')
    failRead = true
    await assert.rejects(ctrl.handleSaveSettings({ todoFilePath, agentAccess: 'read' }), /read failed/)
    assert.equal(settingsMap.todoFilePath, join(dir, 'before.md'))
    assert.equal((await ctrl.callAgentTool('agent_todos_list', {})).code, 'ACCESS_DENIED')
    failRead = false
    await assert.rejects(ctrl.handleSaveSettings({ todoFilePath, agentAccess: null as never }), /Invalid agent access/)
    assert.equal(settingsMap.todoFilePath, join(dir, 'before.md'))
    const board = await ctrl.handleSaveSettings({ todoFilePath, agentAccess: 'read' })
    assert.equal(board.filePath, todoFilePath)
    assert.equal(board.config.agentAccess, 'read')
  } finally {
    ctrl.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('receipt and refresh failures both survive a successful MCP write', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'todos-warnings-')))
  const file = join(dir, 'TODO.md')
  let fail = false
  const host = makeFakeOrca({
    settingsMap: { todoFilePath: file },
    storageSetError: () => fail ? new Error('receipt failed') : null,
    onPanelPost: () => { if (fail) throw new Error('panel failed') }
  })
  const ctrl = createTodoController(host, async () => ({ ok: true, code: 0, stdout: '{}', stderr: '' }))
  try {
    const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
    fail = true
    const result = await ctrl.callAgentTool('agent_todos_add', { ledgerId, requestId: 'write', items: [{ title: 'Saved' }] })
    assert.ok(result.ok)
    assert.match(String(result.warning), /Receipt saved in memory only.*Panel refresh failed/)
    assert.match(readFileSync(file, 'utf8'), /Saved/)
  } finally {
    ctrl.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('panel reordering swaps complete chat histories atomically and never merges bots', async () => {
  const { file, ctrl, storageMap, cleanup } = createHandoffFixture('en')
  try {
    writeFileSync(file, '## Urgent\n- [ ] **Same**\n  - Note: first\n## Todo\n- [ ] **Same**\n  - Note: second\n## Done\n')
    const [a, b] = (await ctrl.handleLoad()).items
    const key = 'dispatchChats:' + hashText(file).slice(0, 16)
    const first = { chatId: 'first', chatIds: ['prior', 'first'], itemNumbers: [1], updatedAt: 1 }
    const second = { chatId: 'second', itemNumbers: [2], updatedAt: 2 }
    storageMap.set(key, { items: { [a.id]: { bot: first }, [b.id]: { bot: second, extra: second } } })
    const moved = await ctrl.handleToggle({ id: a.id, checked: true })
    assert.equal(moved.lastMutatedId, b.id)
    assert.equal(moved.items[0].note, 'second')
    assert.deepEqual((storageMap.get(key) as LedgerChatBindings).items, {
      [a.id]: { bot: { ...second, title: 'Same' }, extra: { ...second, title: 'Same' } },
      [b.id]: { bot: { ...first, title: 'Same' } }
    })
  } finally {
    cleanup()
  }
})

test('in-flight receipt and dispatch lock follow MCP rename and panel ID shift, never a reused ID', async () => {
  let duringSend: () => Promise<void>
  const { ctrl, file, cleanup } = createHandoffFixture('en', () => duringSend())
  try {
    const input = { title: 'Original', section: 'todo' as const, timestamp: '11:00' }
    const [original] = (await ctrl.handleUpsert(input)).items
    const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
    const request = { itemId: original.id, instruction: '', targetBot: 'planner' }
    duringSend = async () => {
      const updated = await ctrl.callAgentTool('agent_todos_update', {
        ledgerId, id: original.id, expectedRev: original.rev, requestId: 'rename', patch: { title: 'Renamed' }
      })
      assert.ok(updated.ok)
      await ctrl.handleUpsert(input)
      const shifted = await ctrl.handleUpsert({ ...input, title: 'Renamed', note: 'different' })
      const target = shifted.items.find((i) => i.title === 'Renamed' && !i.note)!
      assert.equal(target.id, updated.id + '_2')
      duringSend = async () => assert.fail('duplicate send')
      const duplicate = await ctrl.notifyAgent({ ...request, itemId: target.id })
      assert.match(duplicate.message, /already being dispatched/)
    }
    const sent = await ctrl.notifyAgent(request)
    assert.ok(sent.ok && sent.chatId && !sent.warning)
    const board = await ctrl.handleLoad()
    const target = board.items.find((i) => i.title === 'Renamed' && !i.note)!
    assert.deepEqual(board.itemChats, { [target.id]: { planner: sent.chatId } })

    duringSend = async () => {
      await ctrl.handleDelete({ id: original.id })
      const recreated = await ctrl.handleUpsert(input)
      assert.equal(recreated.lastMutatedRev, original.rev)
    }
    const deleted = await ctrl.notifyAgent(request)
    assert.ok(deleted.ok && deleted.warning)
    assert.equal(deleted.board?.itemChats?.[original.id], undefined)
    duringSend = async () => {
      writeFileSync(file, '## Todo\n- [ ] [11:00] **Original**\n  - Note: external\n')
    }
    const external = await ctrl.notifyAgent(request)
    assert.ok(external.ok && external.warning)
    assert.equal(external.board?.items[0].id, original.id)
    assert.equal(external.board?.itemChats?.[original.id], undefined)
  } finally {
    cleanup()
  }
})

test('failed persistence of send 30 retires only that batch chat in memory', async () => {
  const storageMap = new Map<string, unknown>()
  const key = 'dispatchChats:' + hashText('file').slice(0, 16)
  const entry = { chatId: 'old', sendCount: 29, updatedAt: Date.now() }
  storageMap.set(key, { batchSync: { bot: entry, other: entry } })
  let fail = true
  const store = createDispatchChatStore(makeFakeOrca({ settingsMap: {}, storageMap,
    storageSetError: () => fail ? new Error('save failed') : null }))
  await assert.rejects(store.setBatchSyncChat('file', 'bot', 'old'), /save failed/)
  store.invalidateCache()
  assert.equal(await store.getBatchSyncChat('file', 'bot'), '')
  assert.equal(await store.getBatchSyncChat('file', 'other'), 'old')
  fail = false
  await store.setBatchSyncChat('file', 'bot', 'new-chat', true)
  assert.equal(await store.getBatchSyncChat('file', 'bot'), 'new-chat')
})

test('an older batch ack preserves overflow first raised or raised again while sending', async () => {
  for (const alreadyOverflowed of [false, true]) {
    let append = true
    const { file, ctrl, calls, storageMap, cleanup } = createHandoffFixture('en', async () => {
      if (append) await ctrl.handleUpsert({ title: 'During send', section: 'todo' })
    })
    try {
      const records = Array.from({ length: 25 }, (_, i) => ({ at: '', id: String(i), summary: 'Edit ' + i }))
      if (alreadyOverflowed) Object.assign(records[0], { overflow: true })
      storageMap.set('pending:' + hashText(file).slice(0, 16), records)
      const input = { instruction: '', clearPendingChanges: true }
      const first = await ctrl.notifyAgent(input)
      assert.equal(first.board?.pendingOverflow, true)
      assert.equal(first.board?.pendingChanges.length, 1)
      assert.equal(first.board?.pendingChanges[0].title, 'During send')
      assert.ok(first.board!.pendingChanges[0].overflowGeneration! > 0)
      assert.equal(calls[0].join(' ').includes('Overflow:'), alreadyOverflowed)
      append = false
      await ctrl.handleUpsert({ title: 'Later', section: 'todo' })
      const second = await ctrl.notifyAgent({ ...input, expectedChangeIds: [first.board!.pendingChanges[0].id] })
      assert.match(calls[1].join(' '), /Overflow:/)
      assert.equal(second.board?.pendingChanges[0].title, 'Later')
      assert.ok(!second.board?.pendingOverflow)
    } finally {
      cleanup()
    }
  }
})

test('overflow generations survive restarts, item acks and stale scoped batch acks', async () => {
  const host = makeFakeOrca({ settingsMap: {} })
  const records = Array.from({ length: 26 }, (_, i) => ({ at: '', id: String(i), summary: 'Edit ' + i }))
  const first = await createPendingStore(host).write('file', records)
  assert.ok(first.ok)
  const generation = first.items[0].overflowGeneration!
  const store = createPendingStore(host)
  const next = await store.append('file', 'next')
  const current = next.items[0].overflowGeneration!
  assert.ok(current > generation)
  await store.ackSentIds('file', [next.items[0].id], generation)
  assert.equal((await store.read('file')).items[0].overflowGeneration, current)
  await store.ackSentIds('file', [next.items[1].id])
  assert.equal((await store.read('file')).items[0].overflowGeneration, current)
  await store.ackSentIds('file', [next.addedId!], current)
  assert.ok(!(await store.read('file')).items[0].overflow)
})

test('MCP reopen breaks completion continuity and the digest ends with the actual section', async () => {
  const { ctrl, calls, cleanup } = createHandoffFixture('en')
  try {
    const [task] = (await ctrl.handleUpsert({ title: 'Review', section: 'todo' })).items
    await ctrl.handleClearPending()
    const [done] = (await ctrl.handleToggle({ id: task.id })).items
    const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
    const reopened = await ctrl.callAgentTool('agent_todos_set_status', {
      ledgerId, id: done.id, expectedRev: done.rev, requestId: 'reopen', section: 'todo'
    })
    assert.ok(reopened.ok)
    const board = await ctrl.handleUpsert({ id: done.id, title: task.title, section: 'todo', note: 'check again' })
    const [complete, update] = board.pendingChanges
    assert.equal(complete.afterRev, '')
    assert.equal(update.previousRev, reopened.rev)
    assert.notEqual(complete.afterRev, update.previousRev)
    assert.deepEqual(coalesceChanges(board.pendingChanges), [complete, update])
    const legacy = coalesceChanges([{ ...complete, afterRev: undefined }, { ...update, previousRev: undefined }])
    assert.equal(legacy[0].kind, 'update')
    await ctrl.notifyAgent({ instruction: '' })
    const body = calls[0][calls[0].indexOf('--body') + 1]
    assert.match(body, /Completed[\s\S]+Review[\s\S]+Updated[\s\S]+Review.*todo.*check again/)
  } finally {
    cleanup()
  }
})

test('interleaved edits fold continuous chains and preserve chronology across external revisions', () => {
  const service = createBotService(async () => { throw new Error() })
  const move = { at: '', summary: '', kind: 'move' as const, itemId: 'a', title: 'Task A' }
  for (const [first, final] of [['urgent', 'doing'], ['doing', 'urgent']] as const) {
    const a = { ...move, id: '1', section: first, previousRev: 'old', afterRev: 'middle' }
    const b = { ...move, id: '2', itemId: 'b', title: 'Task B', section: 'todo' as const }
    const last = { ...move, id: '3', section: final, previousRev: 'middle', afterRev: 'new' }
    const edits = [a, b, last]
    const compact = coalesceChanges(edits)
    assert.deepEqual(compact.map((c) => c.id), ['2', '3'])
    assert.equal(compact[1].previousRev, '')
    assert.equal(compact[1].previousItemId, undefined)
    assert.equal(compact[1].section, final)
    assert.equal(coalesceChanges(edits, new Set(['1'])).length, 3)
    const heading = final === 'doing' ? 'In Progress' : 'Urgent'
    const folded = service.buildBatchSyncMessage(edits, 'file', '', false).body
    assert.equal(folded.match(/Task A/g)?.length, 1)
    assert.ok(folded.includes('**' + heading + '**\n- Task A'))
    const broken = service.buildBatchSyncMessage([a, b, { ...last, previousRev: 'external' }], 'file', '', false).body
    assert.equal(broken.match(/Task A/g)?.length, 2)
    assert.ok(broken.indexOf('Task A') < broken.indexOf('Task B') && broken.indexOf('Task B') < broken.indexOf(heading))
  }
})

test('cancelled batch skips the bot and sync chat, clearing only requested records when asked', async () => {
  for (const language of ['en', 'zh-CN']) {
    const { file, ctrl, calls, storageMap, cleanup } = createHandoffFixture(language)
    try {
      const chatKey = 'dispatchChats:' + hashText(file).slice(0, 16)
      const chat = { batchSync: { planner: { chatId: 'sync', sendCount: 29, updatedAt: Date.now() } } }
      storageMap.set(chatKey, chat)
      const created = await ctrl.handleUpsert({ title: 'Temporary', section: 'todo' })
      const canceled = await ctrl.handleDelete({ id: created.lastMutatedId! })
      await ctrl.handleUpsert({ title: 'Keep', section: 'todo' })
      const input = { instruction: '', expectedChangeIds: canceled.pendingChanges.map((c) => c.id) }
      const kept = await ctrl.notifyAgent(input)
      assert.equal(kept.ok, false)
      assert.equal(kept.board?.pendingChanges.length, 3)
      const cleared = await ctrl.notifyAgent({ ...input, clearPendingChanges: true })
      assert.equal(cleared.ok, false)
      assert.equal(cleared.targetBot, 'planner')
      assert.match(cleared.message, language === 'en' ? /cancelled.*cleared without notifying/ : /抵消.*已清除.*未通知/)
      assert.deepEqual(cleared.board?.pendingChanges.map((c) => c.title), ['Keep'])
      assert.equal(calls.length, 0)
      assert.deepEqual(storageMap.get(chatKey), chat)
    } finally {
      cleanup()
    }
  }
})

test('invalid optional pending metadata is stripped and message failures leave both dispatch locks free', async () => {
  const { file, ctrl, calls, storageMap, cleanup } = createHandoffFixture('en')
  try {
    const created = await ctrl.handleUpsert({ title: 'Task', section: 'todo' })
    const record = { id: 'broken', at: '', summary: 'Legacy edit' }
    storageMap.set('pending:' + hashText(file).slice(0, 16), [null, {
      ...record, title: {}, kind: 'invalid', section: 'invalid', itemId: 1, previousItemId: [],
      changedFields: ['note', 1], notePreview: 1, previousRev: {}, afterRev: [], overflow: 'false'
    }, { ...record, id: 'other', changedFields: 'detail' }])
    assert.deepEqual((await ctrl.handleLoad()).pendingChanges, [record, { ...record, id: 'other' }])
    // 在构造正文时抛错，重试必须能拿到同一条变更和同一目标的锁。
    const instruction = { trim: () => ({ toString() { throw new Error('render failed') } }) } as unknown as string
    const item = { itemId: created.lastMutatedId, ackChangeId: record.id }
    await assert.rejects(ctrl.notifyAgent({ ...item, instruction }), /render failed/)
    await assert.rejects(ctrl.notifyAgent({ instruction }), /render failed/)
    assert.equal(calls.length, 0)
    const synced = await ctrl.notifyAgent({ instruction: '' })
    assert.ok(synced.ok)
    assert.match(calls[0].join(' '), /2 edits.*Legacy edit/s)
    assert.ok((await ctrl.notifyAgent({ ...item, instruction: '' })).ok)
    assert.equal(calls.length, 2)
  } finally {
    cleanup()
  }
})

test('access changes reject a stale resolved ledger before any setting is written, including symlink switches', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'todos-ledger-access-')))
  const a = join(dir, 'a.md')
  const b = join(dir, 'b.md')
  const link = join(dir, 'active.md')
  const settingsMap = { todoFilePath: link, agentAccess: 'off', language: 'en' }
  const host = makeFakeOrca({ settingsMap })
  const writes: string[] = []
  const set = host.settings.set
  host.settings.set = async (key, value) => {
    writes.push(key)
    await set(key, value)
  }
  const ctrl = createTodoController(host, async () => ({ ok: true, code: 0, stdout: '{}', stderr: '' }))
  try {
    writeFileSync(a, '## Todo\n- [ ] **A**\n')
    writeFileSync(b, '## Todo\n- [ ] **B**\n')
    symlinkSync(a, link)
    const original = await ctrl.handleLoad()
    assert.equal(original.filePath, a)
    unlinkSync(link)
    symlinkSync(b, link)
    const rejected = await ctrl.handleSaveSettings({
      expectedFilePath: original.filePath, agentAccess: 'read-write', defaultBot: 'other', language: 'zh-CN'
    })
    assert.match(rejected.conflict ?? '', /file changed/)
    assert.equal(rejected.filePath, b)
    assert.equal(rejected.items[0].title, 'B')
    assert.deepEqual(writes, [])
    assert.equal((await ctrl.callAgentTool('agent_todos_list', {})).code, 'ACCESS_DENIED')
    await ctrl.handleSaveSettings({ expectedFilePath: b, agentAccess: 'read' })
    assert.deepEqual(writes, ['agentAccess'])
    await ctrl.handleSaveSettings({ expectedFilePath: a, todoFilePath: a, agentAccess: 'off' })
    assert.deepEqual(writes, ['agentAccess', 'agentAccess', 'todoFilePath'])
    assert.ok((await ctrl.handleSaveSettings({ expectedFilePath: b, agentAccess: 'read' })).conflict)
    assert.equal(settingsMap.agentAccess, 'off')
  } finally {
    ctrl.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('same-ledger tightening survives a later defaultBot failure', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'todos-tighten-')))
  const file = join(dir, 'TODO.md')
  const settingsMap = { todoFilePath: file, agentAccess: 'read-write' }
  const host = makeFakeOrca({ settingsMap })
  const set = host.settings.set
  host.settings.set = async (key, value) => {
    if (key === 'defaultBot') throw new Error('bot rejected')
    await set(key, value)
  }
  const ctrl = createTodoController(host, async () => ({ ok: true, code: 0, stdout: '{}', stderr: '' }))
  try {
    await assert.rejects(ctrl.handleSaveSettings({
      agentAccess: 'off', defaultBot: 'other', expectedFilePath: file
    }), /bot rejected/)
    assert.equal(settingsMap.agentAccess, 'off')
    assert.equal((await ctrl.callAgentTool('agent_todos_list', {})).code, 'ACCESS_DENIED')
  } finally {
    ctrl.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('chat migration selects only a post-commit unique anchor and clears it when none remains', async () => {
  const { ctrl, file, storageMap, cleanup } = createHandoffFixture('en')
  const shared = { label: 'Shared', url: 'https://example.org/repo/issues/1' }
  const unique = { label: 'Unique', url: 'https://example.org/repo/issues/2' }
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  try {
    await ctrl.handleUpsert({ title: 'Other', section: 'todo', links: [shared] })
    const [task] = (await ctrl.handleUpsert({ title: 'First', section: 'todo', links: [unique] })).items
    storageMap.set(key, { items: { [task.id]: { bot: { chatId: 'linked', updatedAt: 1 } } } })
    const changed = await ctrl.handleUpsert({
      id: task.id, title: 'Second', section: 'todo', links: [shared, unique]
    })
    const read = (id: string) => (storageMap.get(key) as LedgerChatBindings).items[id].bot
    assert.equal(read(changed.lastMutatedId!).primaryUrl, unique.url)
    const moved = await ctrl.handleUpsert({
      id: changed.lastMutatedId, title: 'Third', section: 'todo', links: [shared]
    })
    assert.equal(read(moved.lastMutatedId!).chatId, 'linked')
    assert.equal(read(moved.lastMutatedId!).primaryUrl, undefined)
    await ctrl.handleDelete({ id: moved.lastMutatedId! })
    assert.equal((await ctrl.handleLoad()).itemChats, undefined)
  } finally {
    cleanup()
  }
})

test('MCP rename back recovers only verified orphan bots and prefers the current exact binding', async () => {
  const { ctrl, file, storageMap, cleanup } = createHandoffFixture('en')
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  const url = 'https://example.org/repo/pull/7'
  const shared = 'https://example.org/repo/pull/8'
  const original = '## Todo\n- [ ] **Original** → [shared](' + shared + ') [unique](' + url + ')\n' +
    '- [ ] **Other** → [shared](' + shared + ')\n'
  try {
    writeFileSync(file, original)
    const [old] = (await ctrl.handleLoad()).items
    writeFileSync(file, original.replace('Original', 'External'))
    const [live] = (await ctrl.handleLoad({ force: true })).items
    const legacy = { chatId: 'verified', title: 'Prior', updatedAt: 9, primaryUrl: url, itemNumbers: [4] }
    storageMap.set(key, { items: {
      [old.id]: {
        keep: legacy, bot: legacy, shared: { ...legacy, primaryUrl: shared },
        unrelated: { ...legacy, primaryUrl: 'https://example.org/repo/pull/9' }, noUrl: { chatId: 'lost', updatedAt: 2 }
      },
      [live.id]: { bot: { chatId: 'current', updatedAt: 1 } }
    } })
    assert.equal((await ctrl.handleLoad()).itemChats?.[live.id]?.keep, 'verified')
    const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
    const updated = await ctrl.callAgentTool('agent_todos_update', {
      requestId: 'back', ledgerId, id: live.id, expectedRev: live.rev, patch: { title: old.title }
    })
    assert.equal(updated.id, old.id)
    const { items } = storageMap.get(key) as LedgerChatBindings
    assert.equal(items[live.id], undefined)
    assert.deepEqual(items[old.id], {
      keep: { ...legacy, title: old.title },
      bot: { chatId: 'current', updatedAt: 1, title: old.title, primaryUrl: url }
    })
  } finally {
    cleanup()
  }
})

test('dispatch lock survives invalidation and restoration while receipts and auto-move stay invalid', async () => {
  const original = '## Todo\n- [ ] **Task**\n'
  const request = { itemId: parseTodoMarkdown(original).items[0].id, targetBot: 'planner', instruction: '' }
  const { ctrl, file, calls, cleanup } = createHandoffFixture('en', async () => {
    if (calls.length > 1) return
    writeFileSync(file, original + '  - Note: external\n')
    await ctrl.handleUpsert({ title: 'Another', section: 'todo' })
    writeFileSync(file, original)
    const blocked = await ctrl.notifyAgent(request)
    assert.match(blocked.message, /already being dispatched/)
  })
  try {
    writeFileSync(file, original)
    const sent = await ctrl.notifyAgent({ ...request, moveToDoing: true })
    assert.ok(sent.ok && sent.warning)
    assert.equal(calls.length, 1)
    assert.equal(sent.board?.items[0].section, 'todo')
    assert.equal(sent.board?.itemChats, undefined)
    assert.ok((await ctrl.notifyAgent(request)).ok)
    assert.equal(calls.length, 2)
  } finally {
    cleanup()
  }
})

test('compaction to zero preserves overflow through restart, subsequent edits and a scoped sync', async () => {
  const { ctrl, file, calls, storageMap, cleanup } = createHandoffFixture('en')
  const host = makeFakeOrca({ settingsMap: {}, storageMap })
  try {
    const changes = Array.from({ length: 13 }, (_, i) => {
      const change = { at: '', summary: 'Cancelled', itemId: String(i) }
      return [
        { ...change, id: 'a' + i, kind: 'add' as const },
        { ...change, id: 'd' + i, kind: 'delete' as const }
      ]
    }).flat()
    Object.assign(changes[0], { overflow: true, overflowGeneration: 7 })
    const saved = await createPendingStore(host).write(file, changes)
    assert.ok(saved.ok)
    const [notice] = saved.items
    assert.equal(saved.items.length, 1)
    assert.equal(notice.id, 'ovf_7')
    assert.ok(notice.overflowOnly && notice.overflow)
    const board = await ctrl.handleLoad()
    assert.ok(board.pendingOverflow && board.pendingChanges[0].overflowOnly)
    const edited = await ctrl.handleUpsert({ title: 'Real edit', section: 'todo' })
    assert.equal(edited.pendingChanges.length, 1)
    assert.equal(edited.pendingChanges[0].overflowOnly, undefined)
    assert.equal(edited.pendingChanges[0].overflowGeneration, 7)
    const sent = await ctrl.notifyAgent({
      instruction: '', clearPendingChanges: true, expectedChangeIds: [edited.lastMutatedChangeId!]
    })
    assert.ok(sent.ok)
    assert.match(calls[0].join(' '), /1 edits.*Real edit.*Overflow:/s)
    assert.deepEqual(sent.board?.pendingChanges, [])
  } finally {
    cleanup()
  }
})

test('stale or item-only ack of the last ID leaves only an overflow notice until the right batch ack', async () => {
  const { ctrl, file, calls, storageMap, cleanup } = createHandoffFixture('en', async () => {
    const edited = await ctrl.handleUpsert({ title: 'Concurrent edit', section: 'todo' })
    assert.deepEqual(edited.pendingChanges.map((c) => c.id), ['ovf_9', edited.lastMutatedChangeId])
  })
  try {
    const store = createPendingStore(makeFakeOrca({ settingsMap: {}, storageMap }))
    for (const generation of [undefined, 8]) {
      await store.write(file, [{ id: 'last', at: '', summary: 'Final', overflow: true, overflowGeneration: 9 }])
      await store.ackSentIds(file, ['last'], generation)
      const { items } = await store.read(file)
      assert.equal(items.length, 1)
      assert.ok(items[0].overflowOnly && items[0].overflow)
      assert.equal(items[0].overflowGeneration, 9)
    }
    const sent = await ctrl.notifyAgent({ instruction: '', clearPendingChanges: true })
    assert.ok(sent.ok)
    const body = calls[0][calls[0].indexOf('--body') + 1]
    assert.match(body, /Overflow: earlier edits/)
    assert.ok(!/Earlier edits truncated|^- /m.test(body))
    assert.equal(sent.board?.pendingOverflow, undefined)
    assert.deepEqual(sent.board?.pendingChanges.map((c) => c.title), ['Concurrent edit'])
  } finally {
    cleanup()
  }
})

for (const field of ['agentAccess', 'todoFilePath'] as const) {
  test('settings verify persisted ' + field + ' before any write, even after a failed read', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'todos-settings-baseline-')))
    const a = join(dir, 'a.md')
    const b = join(dir, 'b.md')
    const settingsMap = { todoFilePath: a, agentAccess: 'off', language: 'en' }
    const writes: string[] = []
    let failRead = false
    const host = makeFakeOrca({
      settingsMap,
      settingsGetError: (key) => failRead && key === field ? new Error('settings unavailable') : null
    })
    const set = host.settings.set
    host.settings.set = async (key, value) => {
      writes.push(key)
      await set(key, value)
    }
    const ctrl = createTodoController(host, async () => ({ ok: true, code: 0, stdout: '{}', stderr: '' }))
    try {
      const initial = await ctrl.handleLoad()
      const request = field === 'agentAccess'
        ? { todoFilePath: b, expectedAgentAccess: initial.config.agentAccess, defaultBot: 'other' }
        : { agentAccess: 'read-write' as const, expectedFilePath: initial.filePath, defaultBot: 'other' }
      // 模拟另一面板已写入，当前 Worker 因读取失败还保留旧快照。
      if (field === 'agentAccess') settingsMap.agentAccess = 'read-write'
      else settingsMap.todoFilePath = b
      failRead = true
      await ctrl.loadSettings()
      assert.equal((await ctrl.handleLoad()).filePath, a)
      await assert.rejects(ctrl.handleSaveSettings(request), /settings unavailable/)
      assert.deepEqual(writes, [])
      assert.equal((await ctrl.callAgentTool('agent_todos_list', {})).code, 'ACCESS_DENIED')

      failRead = false
      const rejected = await ctrl.handleSaveSettings(request)
      assert.match(rejected.conflict ?? '', /Reopen Settings/)
      assert.deepEqual(writes, [])
      assert.equal(rejected.filePath, settingsMap.todoFilePath)
      assert.equal(rejected.config.agentAccess, settingsMap.agentAccess)
      assert.equal(rejected.config.defaultBot, '')
      const confirmed = await ctrl.handleSaveSettings(field === 'agentAccess'
        ? { todoFilePath: b, expectedAgentAccess: rejected.config.agentAccess }
        : { agentAccess: 'read-write', expectedFilePath: rejected.filePath })
      assert.equal(confirmed.conflict, undefined)
      assert.equal(confirmed.filePath, b)
      assert.equal(confirmed.config.agentAccess, 'read-write')
    } finally {
      ctrl.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

test('dispatch locks the original revision across MCP rename and external revert, not a different revision', async () => {
  const original = '## Todo\n- [ ] **Original**\n'
  const [item] = parseTodoMarkdown(original).items
  const input = { itemId: item.id, targetBot: 'planner', instruction: '' }
  const { ctrl, file, calls, cleanup } = createHandoffFixture('en', async () => {
    if (calls.length !== 1) return
    const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
    const renamed = await ctrl.callAgentTool('agent_todos_update', {
      ledgerId, id: item.id, expectedRev: item.rev, requestId: 'rename', patch: { title: 'Changed' }
    })
    assert.ok(renamed.ok && renamed.id !== item.id)
    writeFileSync(file, original)
    const blocked = await ctrl.notifyAgent({ ...input, expectedItemRev: item.rev })
    assert.match(blocked.message, /already being dispatched/)
    assert.equal(calls.length, 1)
    writeFileSync(file, original + '  - Note: distinct\n')
    const different = await ctrl.notifyAgent(input)
    assert.ok(different.ok && different.chatId)
    assert.equal(different.board?.itemChats?.[item.id]?.planner, different.chatId)
  })
  try {
    writeFileSync(file, original)
    const sent = await ctrl.notifyAgent(input)
    assert.ok(sent.ok && sent.warning)
    assert.equal(calls.length, 2)
    assert.notEqual(sent.board?.itemChats?.[item.id]?.planner, sent.chatId)
    writeFileSync(file, original)
    assert.ok((await ctrl.notifyAgent(input)).ok)
  } finally {
    cleanup()
  }
})

test('a new task taking an orphan ID rescues chats only for their uniquely verified owner', async () => {
  const { file, ctrl, storageMap, cleanup } = createHandoffFixture('en')
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  const url = 'https://example.org/repo/issues/11'
  const otherUrl = 'https://example.org/repo/issues/12'
  // 续行链接不参与 ID 种子，后来无链接的新任务可以占用旧键。
  const original = '## Todo\n- [ ] [11:00] **Review**: start\n  > [first](' + url + ') [second](' + otherUrl + ')\n'
  try {
    writeFileSync(file, original)
    const [old] = (await ctrl.handleLoad()).items
    writeFileSync(file, original.replace('Review', 'Renamed'))
    const [owner] = (await ctrl.handleLoad({ force: true })).items
    const entry = { chatId: 'verified', updatedAt: 3, title: old.title, primaryUrl: otherUrl, itemNumbers: [7] }
    const direct = { chatId: 'direct', updatedAt: 1 }
    storageMap.set(key, { items: {
      [old.id]: { keep: entry, exact: entry, ambiguous: entry, unrelated: { ...entry, primaryUrl: 'https://example.org/issues/42' } },
      [owner.id]: { exact: direct },
      orphan: { ambiguous: { ...entry, primaryUrl: url, chatId: 'second' } }
    } })
    const before = await ctrl.handleLoad()
    assert.equal(before.itemChats?.[owner.id]?.keep, 'verified')
    assert.equal(before.itemChats?.[owner.id]?.ambiguous, undefined)
    const board = await ctrl.handleUpsert({ title: old.title, section: 'todo', timestamp: old.timestamp, detail: 'start' })
    assert.equal(board.lastMutatedId, old.id)
    assert.equal(board.itemChats?.[old.id], undefined)
    const { items } = storageMap.get(key) as LedgerChatBindings
    assert.equal(items[old.id], undefined)
    assert.deepEqual(items[owner.id], { exact: direct, keep: { ...entry, title: owner.title, primaryUrl: url } })
    assert.equal((await ctrl.handleLoad()).itemChats?.[owner.id]?.keep, 'verified')
  } finally {
    cleanup()
  }
})

test('a concurrent bot acknowledging the same overflow removes the first in-flight notice immediately', async () => {
  const { file, ctrl, storageMap, calls, cleanup } = createHandoffFixture('en', async () => {
    if (calls.length !== 1) return
    const edited = await ctrl.handleUpsert({ title: 'New edit', section: 'todo' })
    assert.ok(edited.pendingChanges[0].overflowOnly)
    const second = await ctrl.notifyAgent({ targetBot: 'reviewer', instruction: '', clearPendingChanges: true })
    assert.ok(second.ok)
    assert.deepEqual(second.board?.pendingChanges, [])
    assert.deepEqual(storageMap.get(key), [])
    await ctrl.handleUpsert({ title: 'Later', section: 'todo' })
  })
  const key = 'pending:' + hashText(file).slice(0, 16)
  try {
    storageMap.set(key, [{ id: 'ovf_7', at: '', summary: 'Earlier edits truncated',
      overflow: true, overflowOnly: true, overflowGeneration: 7 }])
    const result = await ctrl.notifyAgent({ instruction: '', clearPendingChanges: true })
    assert.ok(result.ok)
    assert.equal(calls.length, 2)
    assert.deepEqual(result.board?.pendingChanges.map((c) => c.title), ['Later'])
    assert.equal(result.board?.pendingOverflow, undefined)
  } finally {
    cleanup()
  }
})

test('flagless overflow placeholders cannot survive storage reads or in-flight writes', async () => {
  const storageMap = new Map<string, unknown>()
  const store = createPendingStore(makeFakeOrca({ settingsMap: {}, storageMap }))
  const key = 'pending:' + hashText('file').slice(0, 16)
  const notice = { id: 'ovf_8', at: '', summary: 'Earlier edits truncated', overflowOnly: true as const }
  const real = { id: 'real', at: '', summary: 'Edit' }
  storageMap.set(key, [notice, real])
  assert.deepEqual((await store.read('file')).items, [real])
  store.markInFlight('file', [notice.id])
  await store.write('file', [notice, real])
  assert.deepEqual(storageMap.get(key), [real])
})

test('switching ledgers writes the path before the bot and disables access on a mismatch or read failure', async () => {
  for (const failure of ['path', 'access', 'read', 'off']) {
    const writes: string[] = []
    const { ctrl, file, host, cleanup } = createHandoffFixture('en', undefined, (key) =>
      failure === 'read' && key === 'agentAccess' && writes.length === 1 ? new Error('unavailable') : null)
    const other = file + '.other'
    try {
      await ctrl.handleSaveSettings({ agentAccess: 'off' })
      const { get, set } = host.settings
      host.settings.set = async (key, value) => {
        writes.push(key)
        if (failure === 'path' && key === 'todoFilePath') throw new Error('path failed')
        if (failure === 'off' && writes.length > 1) throw new Error('storage offline')
        await set(key, value)
        if (value === other && failure !== 'read') await set('agentAccess', 'read-write')
      }
      const saving = ctrl.handleSaveSettings({
        todoFilePath: other, expectedAgentAccess: 'off', defaultBot: 'other', language: 'zh-CN', pollIntervalSec: 2
      })
      if (failure === 'path') {
        await assert.rejects(saving, /path failed/)
        assert.deepEqual(writes, ['todoFilePath', 'agentAccess'])
      } else {
        const board = await saving
        assert.match(board.conflict ?? '', /access changed/)
        assert.deepEqual(writes, ['todoFilePath', 'agentAccess'])
        assert.equal(board.filePath, other)
        assert.equal(board.config.agentAccess, 'off')
        if (failure === 'off') assert.match(board.configWarning ?? '', /blocked locally/)
        else assert.equal(await get('agentAccess'), 'off')
        await ctrl.onSettingsChangedExternal()
        assert.equal((await ctrl.callAgentTool('agent_todos_list', {})).code, 'ACCESS_DENIED')
        if (failure === 'off') {
          host.settings.set = set
          const confirmed = await ctrl.handleSaveSettings({ expectedFilePath: other, agentAccess: 'off' })
          assert.equal(confirmed.configWarning, undefined)
          assert.equal(await get('agentAccess'), 'off')
        }
      }
      assert.equal(await get('defaultBot'), 'planner')
      assert.equal(await get('language'), 'en')
      if (failure === 'path') assert.equal(await get('todoFilePath'), file)
    } finally {
      cleanup()
    }
  }
})

test('access grants verify the ledger after ordinary settings and again after the grant', async () => {
  for (const failure of ['before', 'after', 'read', 'externalOff']) {
    const writes: unknown[] = []
    const { ctrl, file, host, cleanup } = createHandoffFixture('en', undefined, (key) =>
      failure === 'read' && key === 'todoFilePath' && writes.length === 2 ? new Error('unavailable') : null)
    try {
      await ctrl.handleSaveSettings({ agentAccess: 'read' })
      const { set } = host.settings
      host.settings.set = async (key, value) => {
        writes.push(value)
        await set(key, value)
        if (key === (failure === 'before' ? 'pollIntervalSec' : 'agentAccess') && failure !== 'read') {
          await set('todoFilePath', file + '.other')
          if (failure === 'externalOff') await set('agentAccess', 'off')
        }
      }
      const result = await ctrl.handleSaveSettings({ expectedFilePath: file, agentAccess: 'read-write', pollIntervalSec: 5 })
      assert.match(result.conflict ?? '', /file changed/)
      assert.deepEqual(writes, failure === 'before' ? [5, 'off'] : [5, 'read-write', 'off'])
      assert.equal(result.config.agentAccess, 'off')
      assert.equal(await host.settings.get('agentAccess'), 'off')
      if (failure === 'externalOff') assert.equal(result.filePath, file + '.other')
      assert.equal((await ctrl.callAgentTool('agent_todos_add', {})).code, 'ACCESS_DENIED')
    } finally {
      cleanup()
    }
  }
})

test('queue compaction and digest never join One → Temp → Final to Two → One', async () => {
  const { file, ctrl, calls, cleanup } = createHandoffFixture('en')
  try {
    writeFileSync(file, '## Todo\n- [ ] **One**\n- [ ] **Two**\n')
    const [one, two] = (await ctrl.handleLoad()).items
    for (let i = 0; i < 22; i++) await ctrl.handleUpsert({ title: 'Filler ' + i, section: 'todo' })
    const temp = await ctrl.handleUpsert({ id: one.id, section: 'todo', title: 'Temp' })
    const reused = await ctrl.handleUpsert({ id: two.id, section: 'todo', title: 'One' })
    assert.equal(reused.lastMutatedId, one.id)
    assert.equal(reused.lastMutatedRev, one.rev)
    await ctrl.handleUpsert({ id: temp.lastMutatedId, section: 'todo', title: 'Final' })
    const { pendingChanges } = await ctrl.handleLoad()
    assert.equal(pendingChanges.length, 24)
    assert.deepEqual(pendingChanges.slice(-2).map((c) => c.title), ['One', 'Final'])
    assert.equal(pendingChanges.at(-1)?.previousRev, '')
    assert.equal(pendingChanges.at(-1)?.previousItemId, undefined)
    assert.deepEqual(coalesceChanges(pendingChanges), pendingChanges)
    assert.ok((await ctrl.notifyAgent({ instruction: '' })).ok)
    const body = calls[0][calls[0].indexOf('--body') + 1]
    assert.match(body, /- One.*\n- Final/)
    const next = await ctrl.handleUpsert({ id: pendingChanges.at(-1)?.itemId, section: 'todo', title: 'Latest' })
    assert.deepEqual(next.pendingChanges.slice(-2).map((c) => c.title), ['One', 'Latest'])
    assert.equal(next.pendingChanges.at(-1)?.previousRev, '')
  } finally {
    cleanup()
  }
})

test('MCP rename back keeps the deferred dispatch and never promotes an independent orphan', async () => {
  const { ctrl, file, host, storageMap, cleanup } = createHandoffFixture('en')
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  const url = 'https://example.org/repo/issues/7'
  const store = createDispatchChatStore(host)
  function rename(title: string) {
    const raw = '## Todo\n- [ ] **' + title + '** → [Issue](' + url + ')\n'
    writeFileSync(file, raw)
    return parseTodoMarkdown(raw).items[0]
  }
  try {
    const first = rename('First')
    const original = { chatId: 'chat-1', updatedAt: 1, primaryUrl: url }
    storageMap.set(key, { items: { [first.id]: { bot: original, independent: original, stale: original } } })
    const second = rename('Second')
    await store.setItemChat(file, second, 'bot', 'chat-2', {
      anchors: uniqueAnchors([second]), liveIds: new Set([second.id]), deferPrune: true
    })
    const before = (storageMap.get(key) as LedgerChatBindings).items
    assert.equal(before[second.id].bot.migratedFrom, first.id)
    before[second.id].independent = { ...original, updatedAt: 2, chatId: 'unrelated' }
    before[second.id].stale = { ...before[second.id].bot, migratedFromUpdatedAt: 0 }
    const third = rename('Third')
    assert.deepEqual((await ctrl.handleLoad()).itemChats, { [third.id]: { bot: 'chat-2' } })
    const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
    const saved = await ctrl.callAgentTool('agent_todos_update', {
      requestId: 'back', ledgerId, id: third.id, expectedRev: third.rev, patch: { title: second.title }
    })
    assert.equal(saved.id, second.id)
    const { items } = storageMap.get(key) as LedgerChatBindings
    assert.equal(items[first.id], undefined)
    assert.deepEqual(items[second.id].bot.chatIds, ['chat-1', 'chat-2'])
    assert.deepEqual((await ctrl.handleLoad()).itemChats, { [second.id]: { bot: 'chat-2' } })
  } finally {
    cleanup()
  }
})

test('deleting a prepended duplicate rescues only a displaced unique link absent from the deleted task', async () => {
  const { ctrl, file, storageMap, cleanup } = createHandoffFixture('en')
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  const first = 'https://example.org/repo/issues/1'
  const second = 'https://example.org/repo/issues/2'
  const shared = 'https://example.org/repo/issues/3'
  const row = (url: string) => '- [ ] **Review**: start\n  > [Issue](' + url + ') [Shared](' + shared + ')\n'
  try {
    writeFileSync(file, '## Todo\n' + row(first))
    const [original] = (await ctrl.handleLoad()).items
    const history = { chatId: 'chat-1', updatedAt: 1, primaryUrl: first, itemNumbers: [7] }
    storageMap.set(key, { items: { [original.id]: {
      keep: history, noUrl: { chatId: 'deleted', updatedAt: 1 },
      deleted: { ...history, primaryUrl: second }, shared: { ...history, primaryUrl: shared }
    } } })
    writeFileSync(file, '## Todo\n' + row(second) + row(first))
    const [prepended, shifted] = (await ctrl.handleLoad({ force: true })).items
    assert.equal(prepended.id, original.id)
    assert.equal(shifted.id, original.id + '_2')
    const deleted = await ctrl.handleDelete({ id: prepended.id, expectedRev: prepended.rev })
    assert.equal(deleted.items[0].id, original.id)
    assert.deepEqual(deleted.itemChats, { [original.id]: { keep: 'chat-1' } })
    assert.deepEqual((storageMap.get(key) as LedgerChatBindings).items, {
      [original.id]: { keep: { ...history, title: 'Review' } }
    })
    await ctrl.handleDelete({ id: original.id })
    assert.deepEqual((storageMap.get(key) as LedgerChatBindings).items, {})
  } finally {
    cleanup()
  }
})

test('failed swap is visible immediately and replays before delete without losing the survivor', async () => {
  const { ctrl, file, host, storageMap, cleanup } = createHandoffFixture('en')
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  try {
    writeFileSync(file, '## Urgent\n- [ ] **Same**\n  - Note: first\n## Todo\n- [ ] **Same**\n  - Note: second\n## Done\n')
    const [a, b] = (await ctrl.handleLoad()).items
    const first = { chatId: 'first', chatIds: ['prior', 'first'], itemNumbers: [1], updatedAt: 1 }
    const old = { [a.id]: { bot: first }, [b.id]: { bot: { chatId: 'second', updatedAt: 2 } } }
    storageMap.set(key, { items: old })
    const { set } = host.storage
    host.storage.set = async (k, value) => {
      if (k === key) throw new Error('swap failed')
      if (k.startsWith('pending:')) throw new Error('pending failed')
      await set(k, value)
    }
    const swapped = await ctrl.handleToggle({ id: a.id, checked: true })
    assert.match(swapped.storageError ?? '', /Chat bindings queued.*storage update failed.*Pending queue.*pending failed/)
    assert.deepEqual((storageMap.get(key) as LedgerChatBindings).items, old)
    assert.deepEqual(swapped.itemChats, { [a.id]: { bot: 'second' }, [b.id]: { bot: 'first' } })
    assert.deepEqual((await ctrl.handleLoad()).itemChats, swapped.itemChats)
    host.storage.set = set
    const remaining = await ctrl.handleDelete({ id: a.id })
    assert.equal(remaining.storageError, undefined)
    assert.equal(remaining.items[0].note, 'first')
    assert.deepEqual(remaining.itemChats, { [a.id]: { bot: 'first' } })
    assert.deepEqual((storageMap.get(key) as LedgerChatBindings).items, {
      [a.id]: { bot: { ...first, title: 'Same' } }
    })
    assert.deepEqual((await ctrl.handleLoad()).itemChats, remaining.itemChats)
  } finally {
    cleanup()
  }
})

test('MCP preserves receipt and refresh warnings alongside a failed chat migration', async () => {
  const { ctrl, file, host, storageMap, cleanup } = createHandoffFixture('en')
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  try {
    writeFileSync(file, '## Todo\n- [ ] **Original**\n')
    const [old] = (await ctrl.handleLoad()).items
    storageMap.set(key, { items: { [old.id]: { bot: { chatId: 'saved', updatedAt: 1 } } } })
    const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
    host.storage.set = async () => { throw new Error('offline') }
    host.panels.post = () => { throw new Error('post failed') }
    const saved = await ctrl.callAgentTool('agent_todos_update', {
      ledgerId, id: old.id, expectedRev: old.rev, requestId: 'rename', patch: { title: 'New' }
    })
    assert.ok(saved.ok && typeof saved.id === 'string')
    assert.match(String(saved.warning), /Receipt saved.*Chat bindings queued.*storage update failed.*refresh failed/)
    assert.deepEqual((await ctrl.handleLoad()).itemChats, { [saved.id]: { bot: 'saved' } })
  } finally {
    cleanup()
  }
})

test('queued read and write failures replay in order on a no-op chat write, once per ledger', async () => {
  const file = 'ledger'
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  const [a, b, c] = parseTodoMarkdown('## Todo\n- [ ] **A**\n- [ ] **B**\n- [ ] **C**\n').items
  const entry = { chatId: 'linked', updatedAt: 1, itemNumbers: [9] }
  const storageMap = new Map<string, unknown>([[key, { items: { [a.id]: { bot: entry } } }]])
  let failure = ''
  const store = createDispatchChatStore(makeFakeOrca({
    settingsMap: {}, storageMap,
    storageGetError: () => failure === 'get' ? new Error('read failed') : null,
    storageSetError: () => failure === 'set' ? new Error('write failed') : null
  }))
  await store.getVisibleItemChats(file, [a])
  failure = 'get'
  await assert.rejects(store.migrateItemChats(file, new Map([[a.id, b]]), [a], [b]), /read failed/)
  assert.deepEqual((await store.getVisibleItemChats(file, [b])).itemChats, { [b.id]: { bot: 'linked' } })
  failure = 'set'
  await assert.rejects(store.migrateItemChats(file, new Map([[b.id, c]]), [b], [c]), /write failed/)
  failure = ''
  await store.setBatchSyncChat('other', 'bot', 'batch')
  const read = () => store.getItemEntries(file, c, new Set(), new Set([c.id]))
  assert.equal((await read()).bot.chatId, 'linked')
  await store.clearItemChat(file, a.id, 'bot', 'missing')
  assert.deepEqual((storageMap.get(key) as LedgerChatBindings).items, { [c.id]: { bot: { ...entry, title: 'C' } } })
  assert.equal((await read()).bot.chatId, 'linked')
})

test('compaction keeps a revision barrier even when the edit carrying it moves away', () => {
  const edits = [
    ['a', 'b', '1', '2'],
    ['b', 'c', 'external', '4'],
    ['d', 'e', '5', '6'],
    ['c', 'f', '4', '7'],
    ['b', 'g', '2', '8']
  ].map(([previousItemId, itemId, previousRev, afterRev], i) => ({
    id: String(i), at: '', summary: '', kind: 'update' as const, previousItemId, itemId, previousRev, afterRev
  }))
  const compact = coalesceChanges(edits)
  assert.deepEqual(compact.map((entry) => entry.itemId), ['b', 'e', 'f', 'g'])
  assert.deepEqual(coalesceChanges(compact), compact)
})

test('combined path and access saves reject external switches before or after the grant', async () => {
  for (const trigger of ['todoFilePath', 'language', 'agentAccess', 'prematureGrant', 'tighten']) {
    const { ctrl, file, host, cleanup } = createHandoffFixture('en')
    const b = file + '.b'
    const c = file + '.c'
    try {
      if (trigger !== 'tighten') await ctrl.handleSaveSettings({ agentAccess: 'off' })
      const { set, get } = host.settings
      const writes: unknown[] = []
      host.settings.set = async (key, value) => {
        writes.push(value)
        await set(key, value)
        if (key === trigger && value !== 'off') {
          await set('todoFilePath', c)
          await set('agentAccess', 'off')
        } else if (key === 'todoFilePath' && (trigger === 'prematureGrant' || trigger === 'tighten')) {
          await set('agentAccess', 'read-write')
        }
      }
      const saved = await ctrl.handleSaveSettings({
        todoFilePath: b, agentAccess: trigger === 'tighten' ? 'read' : 'read-write', language: 'en'
      })
      assert.ok(saved.conflict)
      assert.equal(await get('todoFilePath'), ['prematureGrant', 'tighten'].includes(trigger) ? b : c)
      assert.equal(await get('agentAccess'), 'off')
      assert.equal(writes.at(-1), 'off')
      assert.equal(writes.includes('read-write'), trigger === 'agentAccess')
      assert.equal((await ctrl.callAgentTool('agent_todos_list', {})).code, 'ACCESS_DENIED')
    } finally {
      cleanup()
    }
  }
})

test('a bot-only draft cannot write to a different ledger, and invalid target paths reject before writing', async () => {
  const { ctrl, file, host, cleanup } = createHandoffFixture('en')
  try {
    const board = await ctrl.handleLoad()
    await host.settings.set('todoFilePath', file + '.other')
    const rejected = await ctrl.handleSaveSettings({ defaultBot: 'other', expectedFilePath: board.filePath })
    assert.match(rejected.conflict ?? '', /file changed/)
    assert.equal(await host.settings.get('defaultBot'), 'planner')
    symlinkSync(file, file)
    await assert.rejects(ctrl.handleSaveSettings({ todoFilePath: file, agentAccess: 'off' }), /symlink/i)
    assert.equal(await host.settings.get('todoFilePath'), file + '.other')
    assert.equal(await host.settings.get('agentAccess'), undefined)
  } finally {
    cleanup()
  }
})

test('three identical seeds recover both displaced chats when the prepended task is deleted', async () => {
  const { ctrl, file, storageMap, cleanup } = createHandoffFixture('en')
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  const row = (issue: number) => '- [ ] **Review**: start\n  > [Issue](https://example.org/repo/issues/' + issue + ')\n'
  try {
    writeFileSync(file, '## Todo\n' + row(1) + row(2))
    const [one, two] = (await ctrl.handleLoad()).items
    const first = { chatId: 'chat-1', primaryUrl: one.links[0].url, updatedAt: 1, itemNumbers: [1] }
    const second = { chatId: 'chat-2', primaryUrl: two.links[0].url, updatedAt: 2, itemNumbers: [2] }
    storageMap.set(key, { items: { [one.id]: { bot: first }, [two.id]: { bot: second } } })
    writeFileSync(file, '## Todo\n' + row(3) + row(1) + row(2))
    const [prepended, shifted, last] = (await ctrl.handleLoad({ force: true })).items
    assert.deepEqual([prepended.id, shifted.id, last.id], [one.id, two.id, one.id + '_3'])
    const result = await ctrl.handleDelete({ id: prepended.id, expectedRev: prepended.rev })
    assert.deepEqual(result.itemChats, { [one.id]: { bot: 'chat-1' }, [two.id]: { bot: 'chat-2' } })
    assert.deepEqual((storageMap.get(key) as LedgerChatBindings).items, {
      [one.id]: { bot: { ...first, title: 'Review' } }, [two.id]: { bot: { ...second, title: 'Review' } }
    })
  } finally {
    cleanup()
  }
})

test('write-then-timeout receipts prevent double swap on read and on the following delete', async () => {
  for (const reload of [false, true]) {
    const { ctrl, file, host, storageMap, cleanup } = createHandoffFixture('en')
    const key = 'dispatchChats:' + hashText(file).slice(0, 16)
    try {
      writeFileSync(file, '## Urgent\n- [ ] **Same**\n  - Note: first\n## Todo\n- [ ] **Same**\n  - Note: second\n## Done\n')
      const [a, b] = (await ctrl.handleLoad()).items
      const first = { chatId: 'first', updatedAt: 1, itemNumbers: [10] }
      const second = { chatId: 'second', updatedAt: 2 }
      storageMap.set(key, { items: { [a.id]: { bot: first }, [b.id]: { bot: second } } })
      const { set } = host.storage
      host.storage.set = async (k, value) => {
        await set(k, value)
        if (k === key) throw new Error('timeout after write')
      }
      const swapped = await ctrl.handleToggle({ id: a.id, checked: true })
      assert.equal(swapped.storageError, 'Chat bindings queued in memory; storage update failed.')
      assert.deepEqual(swapped.itemChats, { [a.id]: { bot: 'second' }, [b.id]: { bot: 'first' } })
      const read = () => storageMap.get(key) as LedgerChatBindings
      const receipts = read().appliedMigrations!
      assert.equal(receipts.length, 1)
      assert.equal(receipts[0].length, 12)
      host.storage.set = set
      if (reload) {
        assert.deepEqual((await ctrl.handleLoad()).itemChats, swapped.itemChats)
        assert.deepEqual((await ctrl.handleLoad()).itemChats, swapped.itemChats)
      }
      const result = await ctrl.handleDelete({ id: a.id })
      assert.equal(result.items[0].note, 'first')
      assert.deepEqual(read().items, { [a.id]: { bot: { ...first, title: 'Same' } } })
      assert.equal(read().appliedMigrations?.length, 2)
      assert.equal(read().appliedMigrations?.[0], receipts[0])
      assert.notEqual(read().appliedMigrations?.[1], receipts[0])
    } finally {
      cleanup()
    }
  }
})

test('migration snapshots retain identity, titles and link URLs, never task bodies', () => {
  const url = 'https://example.org/repo/issues/1'
  const text = 'large'.repeat(100000)
  const [base] = parseTodoMarkdown('## Todo\n- [ ] **Review**\n').items
  const before = { ...base, detail: text, note: text, source: text, links: [
    { label: text, url }, { label: text, url: 'https://example.org/wiki/page' }
  ] }
  const after = { ...before, id: 'next', title: 'Changed' }
  const migration = createChatMigration(new Map([[base.id, after]]), [before], [after])
  assert.deepEqual(migration.moves, [[base.id, after.id]])
  assert.deepEqual(migration.prevUrlsById, new Map([[base.id, new Set([url])]]))
  assert.deepEqual(migration.prevAllUrlsById, new Map([[base.id, new Set([url, 'https://example.org/wiki/page'])]]))
  assert.deepEqual(migration.items, new Map([[after.id, {
    id: after.id, title: 'Changed', urls: [url], allUrls: new Set([url, 'https://example.org/wiki/page'])
  }]]))
  const serialized = JSON.stringify(migration, (_, value) => value instanceof Map || value instanceof Set ? [...value] : value)
  assert.ok(serialized.length < 1000)
})

test('a full migration queue preserves all renames and drains before another ID change', async () => {
  const { ctrl, file, host, storageMap, cleanup } = createHandoffFixture('en')
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  try {
    writeFileSync(file, '## Todo\n- [ ] **Start**\n')
    let [item] = (await ctrl.handleLoad()).items
    storageMap.set(key, { items: { [item.id]: { bot: { chatId: 'kept', updatedAt: 1 } } } })
    const { set } = host.storage
    host.storage.set = async (k, value) => {
      if (k === key) throw new Error('offline')
      await set(k, value)
    }
    for (let i = 0; i < 20; i++) {
      const result = await ctrl.handleUpsert({ id: item.id, section: 'todo', title: 'Rename ' + i })
      item = result.items[0]
      assert.equal(result.itemChats?.[item.id]?.bot, 'kept')
    }
    const noted = await ctrl.handleUpsert({ id: item.id, title: item.title, section: 'todo', note: 'Still editable' })
    assert.equal(noted.items[0].note, 'Still editable')
    assert.equal(noted.conflict, undefined)
    const request = { id: item.id, section: 'todo' as const, title: 'Last' }
    assert.match((await ctrl.handleUpsert(request)).conflict ?? '', /queue full/)
    assert.equal((await ctrl.handleLoad()).items[0].id, item.id)
    host.storage.set = set
    const result = await ctrl.handleUpsert(request)
    assert.equal(result.items[0].title, 'Last')
    const saved = storageMap.get(key) as LedgerChatBindings
    assert.equal(saved.items[result.items[0].id].bot.chatId, 'kept')
    assert.equal(saved.appliedMigrations?.length, 20)
    assert.equal(new Set(saved.appliedMigrations).size, 20)
  } finally {
    cleanup()
  }
})

test('a sealed add survives compaction and deletion of a new same-minute MCP duplicate', async () => {
  const { ctrl, file, host, cleanup } = createHandoffFixture('en')
  try {
    mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1, 12) })
    for (let i = 0; i < 21; i++) await ctrl.handleUpsert({ title: 'Filler ' + i, section: 'todo' })
    const b = await ctrl.handleUpsert({ title: 'B', section: 'todo' })
    const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
    const moved = await ctrl.callAgentTool('agent_todos_set_status', {
      ledgerId, requestId: 'move', id: b.lastMutatedId, expectedRev: b.lastMutatedRev, section: 'doing'
    })
    assert.ok(moved.ok)
    const c = await ctrl.handleUpsert({ id: b.lastMutatedId, title: 'C', section: 'doing' })
    await ctrl.handleUpsert({ title: 'E', section: 'todo' })
    await ctrl.handleUpsert({ id: c.lastMutatedId, title: 'F', section: 'doing' })
    const { items } = await createPendingStore(host).read(file)
    assert.deepEqual(items.slice(-3).map((entry) => entry.title), ['B', 'E', 'F'])
    assert.equal(items.at(-3)?.afterRev, '')
    const added = await ctrl.callAgentTool('agent_todos_add', {
      ledgerId, requestId: 'new', items: [{ title: 'B' }]
    })
    assert.ok(added.ok)
    const duplicate = (await ctrl.handleLoad()).items.find((item) => item.title === 'B')!
    assert.equal(duplicate.id, b.lastMutatedId)
    assert.equal(duplicate.rev, b.lastMutatedRev)
    const deleted = await ctrl.handleDelete({ id: duplicate.id, expectedRev: duplicate.rev })
    assert.deepEqual(deleted.pendingChanges.slice(-4).map((entry) => [entry.title, entry.kind]), [
      ['B', 'add'], ['E', 'add'], ['F', 'update'], ['B', 'delete']
    ])
    assert.deepEqual(coalesceChanges(deleted.pendingChanges), deleted.pendingChanges)
  } finally {
    mock.timers.reset()
    cleanup()
  }
})

test('add, in-flight edits and target collisions permanently seal evicted revisions', () => {
  const old = { id: '1', at: '', summary: '', itemId: 'B', afterRev: 'b', kind: 'add' as const }
  for (const next of [
    { ...old, id: '2' },
    { ...old, id: '3', kind: 'update' as const, previousRev: 'b' },
    { ...old, id: '4', kind: 'update' as const, previousItemId: 'A' }
  ]) {
    const inFlight = new Set(['3'])
    const compact = coalesceChanges([old, next], inFlight)
    assert.equal(compact[0].afterRev, '')
    assert.equal(old.afterRev, 'b')
    assert.deepEqual(coalesceChanges(compact, inFlight), compact)
  }
})

test('an access-only pre-grant conflict leaves external settings untouched', async () => {
  let reads = 0
  let armed = false
  const { ctrl, file, host, cleanup } = createHandoffFixture('en', undefined, (key) =>
    armed && key === 'todoFilePath' && ++reads === 2 ? new Error('read failed') : null)
  try {
    await ctrl.handleSaveSettings({ agentAccess: 'read' })
    const writes: unknown[] = []
    const { set } = host.settings
    host.settings.set = async (key, value) => {
      writes.push(value)
      await set(key, value)
    }
    armed = true
    const result = await ctrl.handleSaveSettings({ expectedFilePath: file, agentAccess: 'read-write' })
    assert.match(result.conflict ?? '', /file changed/)
    assert.deepEqual(writes, [])
    assert.equal(result.config.agentAccess, 'read')
  } finally {
    cleanup()
  }
})

test('a failed path switch from read-write to read never grants access to an external ledger', async () => {
  const { ctrl, file, host, cleanup } = createHandoffFixture('en')
  try {
    await ctrl.handleSaveSettings({ agentAccess: 'read-write' })
    const { set, get } = host.settings
    const writes: unknown[] = []
    host.settings.set = async (key, value) => {
      if (!writes.length) {
        await set('todoFilePath', file + '.c')
        await set('agentAccess', 'off')
      }
      writes.push(value)
      if (key === 'todoFilePath') throw new Error('path rejected')
      await set(key, value)
    }
    await assert.rejects(ctrl.handleSaveSettings({ todoFilePath: file + '.b', agentAccess: 'read' }), /path rejected/)
    assert.deepEqual(writes, ['off', file + '.b', 'off'])
    assert.equal(await get('todoFilePath'), file + '.c')
    assert.equal(await get('agentAccess'), 'off')
    assert.equal((await ctrl.callAgentTool('agent_todos_list', {})).code, 'ACCESS_DENIED')
  } finally {
    cleanup()
  }
})

test('explicit off persists before any access read even when verification is unavailable', async () => {
  for (const switching of [false, true]) {
    const events: unknown[] = []
    const { ctrl, file, host, cleanup } = createHandoffFixture('en')
    const { set, get } = host.settings
    const accessRead = mock.method(host.settings, 'get', (key: string) => {
      if (key !== 'agentAccess') return get(key)
      events.push('read failed')
      if (switching) return Promise.reject(new Error('access unavailable'))
      throw new Error('access unavailable')
    })
    try {
      await set('agentAccess', 'read-write')
      await ctrl.start()
      events.length = 0
      host.settings.set = async (key, value) => {
        events.push(value)
        await set(key, value)
      }
      const target = switching ? file + '.b' : file
      const result = await ctrl.handleSaveSettings({
        agentAccess: 'off', expectedFilePath: file, todoFilePath: switching ? target : undefined
      })
      assert.deepEqual(events.slice(0, switching ? 3 : 2), switching ? ['off', target, 'read failed'] : ['off', 'read failed'])
      assert.equal(result.config.agentAccess, 'off')
      assert.equal(await get('agentAccess'), 'off')
      assert.equal(await get('todoFilePath'), target)
    } finally {
      accessRead.mock.restore()
      cleanup()
    }
  }
})

test('same-ledger read tightening verifies both sides of the write and closes on later errors', async () => {
  for (const trigger of ['before', 'after', 'ordinary', 'blocked']) {
    let pathReads = 0
    let armed = false
    const { ctrl, file, host, cleanup } = createHandoffFixture('en', undefined, (key) =>
      armed && key === 'todoFilePath' && ++pathReads === 2 && trigger === 'before' ? new Error('path unavailable') : null)
    try {
      await ctrl.handleSaveSettings({ agentAccess: 'read-write' })
      const writes: unknown[] = []
      const { set, get } = host.settings
      host.settings.set = async (key, value) => {
        writes.push(value)
        if (key === 'defaultBot') throw new Error('bot rejected')
        if (trigger === 'blocked' && value === 'off') throw new Error('revocation failed')
        await set(key, value)
        if (trigger === 'after' && value === 'read') await set('todoFilePath', file + '.c')
      }
      armed = true
      const saving = ctrl.handleSaveSettings({ expectedFilePath: file, agentAccess: 'read', defaultBot: 'other' })
      if (trigger === 'ordinary' || trigger === 'blocked') await assert.rejects(saving, /bot rejected/)
      else assert.match((await saving).conflict ?? '', /file changed/)
      assert.deepEqual(writes, trigger === 'before' ? [] : trigger === 'after' ? ['read', 'off'] : ['read', 'other', 'off'])
      if (trigger === 'blocked') {
        assert.equal(await get('agentAccess'), 'read')
        await ctrl.onSettingsChangedExternal()
        assert.equal((await ctrl.callAgentTool('agent_todos_list', {})).code, 'ACCESS_DENIED')
      } else assert.equal(await get('agentAccess'), trigger === 'before' ? 'read-write' : 'off')
    } finally {
      cleanup()
    }
  }
})

test('a displaced chat whose issue became shared cannot move with the task occupying its ID', async () => {
  const { ctrl, file, storageMap, cleanup } = createHandoffFixture('en')
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  const row = (issue: number, title = 'Review') =>
    '- [ ] **' + title + '**: start\n  > [Issue](https://example.org/repo/issues/' + issue + ')\n'
  try {
    writeFileSync(file, '## Todo\n' + row(1) + row(2))
    const [one, two] = (await ctrl.handleLoad()).items
    storageMap.set(key, { items: {
      [one.id]: { bot: { chatId: 'chat1', primaryUrl: one.links[0].url, updatedAt: 1 } },
      [two.id]: { bot: { chatId: 'chat2', primaryUrl: two.links[0].url, updatedAt: 2 } }
    } })
    writeFileSync(file, '## Todo\n' + row(3) + row(1) + row(2) + row(2, 'Other'))
    const [prepended, shifted, last] = (await ctrl.handleLoad({ force: true })).items
    assert.deepEqual([prepended.id, shifted.id, last.id], [one.id, two.id, one.id + '_3'])
    const result = await ctrl.handleDelete({ id: prepended.id, expectedRev: prepended.rev })
    assert.deepEqual(result.itemChats, { [one.id]: { bot: 'chat1' } })
    assert.equal((storageMap.get(key) as LedgerChatBindings).items[one.id].bot.primaryUrl, one.links[0].url)
  } finally {
    cleanup()
  }
})

test('moving a unique second link from A to B refreshes stable IDs before A is renamed', async () => {
  const { ctrl, file, storageMap, host, cleanup } = createHandoffFixture('en')
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  const shared = { label: 'Shared', url: 'https://example.org/repo/issues/1' }
  const unique = { label: 'U', url: 'https://example.org/repo/issues/2' }
  try {
    const b = await ctrl.handleUpsert({ section: 'todo', title: 'B', links: [shared] })
    const a = await ctrl.handleUpsert({ section: 'todo', title: 'A', links: [shared, unique] })
    const id = a.lastMutatedId!
    const history = { chatId: 'chat-A', primaryUrl: unique.url, updatedAt: 1, itemNumbers: [7] }
    storageMap.set(key, { items: { [id]: { bot: history } } })
    const { set } = host.storage
    let writes = 0
    host.storage.set = async (k, value) => {
      if (k === key) writes++
      await set(k, value)
    }
    const removed = await ctrl.handleUpsert({ id, section: 'todo', title: 'A', links: [shared] })
    assert.equal(removed.lastMutatedId, id)
    assert.equal((storageMap.get(key) as LedgerChatBindings).items[id].bot.primaryUrl, undefined)
    const added = await ctrl.handleUpsert({ id: b.lastMutatedId, section: 'todo', title: 'B', links: [shared, unique] })
    assert.equal(added.lastMutatedId, b.lastMutatedId)
    assert.equal(writes, 1)
    const renamed = await ctrl.handleUpsert({ id, section: 'todo', title: 'Renamed' })
    assert.notEqual(renamed.lastMutatedId, id)
    assert.deepEqual(renamed.itemChats, { [renamed.lastMutatedId!]: { bot: 'chat-A' } })
    assert.deepEqual((storageMap.get(key) as LedgerChatBindings).items, {
      [renamed.lastMutatedId!]: { bot: { chatId: 'chat-A', updatedAt: 1, itemNumbers: [7], title: 'Renamed' } }
    })
  } finally {
    cleanup()
  }
})

test('MCP rename seals the original panel add before a same-minute replacement is deleted', async () => {
  const { ctrl, calls, cleanup } = createHandoffFixture('en')
  try {
    mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1, 12) })
    const a = await ctrl.handleUpsert({ title: 'A', section: 'todo' })
    const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
    const renamed = await ctrl.callAgentTool('agent_todos_update', {
      ledgerId, requestId: 'rename', id: a.lastMutatedId, expectedRev: a.lastMutatedRev, patch: { title: 'Renamed' }
    })
    assert.ok(renamed.ok)
    const other = await ctrl.handleUpsert({ title: 'Other', section: 'todo' })
    const added = await ctrl.callAgentTool('agent_todos_add', { ledgerId, requestId: 'new', items: [{ title: 'A' }] })
    assert.ok(added.ok)
    const replacement = (await ctrl.handleLoad()).items.find((item) => item.title === 'A')!
    assert.equal(replacement.id, a.lastMutatedId)
    assert.equal(replacement.rev, a.lastMutatedRev)
    const deleted = await ctrl.handleDelete({ id: replacement.id, expectedRev: replacement.rev })
    assert.equal(deleted.pendingChanges[0].afterRev, '')
    assert.equal(deleted.pendingChanges[1].afterRev, other.lastMutatedRev)
    assert.ok((await ctrl.notifyAgent({ instruction: '' })).ok)
    assert.match(calls[0][calls[0].indexOf('--body') + 1], /\*\*Added\*\*\n- A\n- Other\n\n\*\*Deleted\*\*\n- A\n/)
  } finally {
    mock.timers.reset()
    cleanup()
  }
})

test('anchor refresh replays after storage failure and skips displaced or unchanged bots', async () => {
  const file = 'ledger'
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  const [a, b] = parseTodoMarkdown('## Todo\n- [ ] **A**\n- [ ] **B**\n').items
  const link = { label: 'Issue', url: 'https://example.org/repo/issues/1' }
  const other = { label: 'Other', url: 'https://example.org/repo/issues/2' }
  const original = { ...a, links: [link] }
  const shared = { ...b, links: [link] }
  const own = { chatId: 'own', updatedAt: 1 }
  const displaced = { chatId: 'displaced', updatedAt: 2, primaryUrl: other.url }
  const storageMap = new Map<string, unknown>([[key, { items: {
    [a.id]: { bot: { ...own, primaryUrl: link.url }, displaced }
  } }]])
  let attempts = 0
  const store = createDispatchChatStore(makeFakeOrca({
    settingsMap: {}, storageMap, storageSetError: () => ++attempts === 1 ? new Error('offline') : null
  }))
  const saved = new Map([[a.id, original], [b.id, shared]])
  await assert.rejects(store.migrateItemChats(file, saved, [original, b], [original, shared]), /offline/)
  const entries = await store.getItemEntries(file, original, new Set(), new Set([a.id, b.id]))
  assert.deepEqual(entries, { bot: own, displaced })
  const changed = { ...shared, links: [link, other] }
  await store.migrateItemChats(file, new Map([[a.id, original], [b.id, changed]]), [original, shared], [original, changed])
  const data = storageMap.get(key) as LedgerChatBindings
  assert.deepEqual(data.items[a.id], { bot: own, displaced })
  assert.equal(data.appliedMigrations?.length, 1)
  await store.migrateItemChats(file, saved, [original, changed], [original, shared])
  assert.equal(attempts, 2)
  await store.migrateItemChats(file, new Map([[a.id, original], [b.id, b]]), [original, shared], [original, b])
  assert.deepEqual((storageMap.get(key) as LedgerChatBindings).items[a.id], {
    bot: { ...own, primaryUrl: link.url }, displaced
  })
})

test('MCP status reordering seals both old IDs, including the unchanged task that shifted', async () => {
  const { ctrl, file, host, cleanup } = createHandoffFixture('en')
  try {
    const first = await ctrl.handleUpsert({ section: 'urgent', title: 'Same', timestamp: '01-01 10:00', note: 'first' })
    const second = await ctrl.handleUpsert({ section: 'todo', title: 'Same', timestamp: '01-01 10:00', note: 'second' })
    assert.equal(second.lastMutatedId, first.lastMutatedId + '_2')
    const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
    const moved = await ctrl.callAgentTool('agent_todos_set_status', {
      ledgerId, requestId: 'move', id: first.lastMutatedId, expectedRev: first.lastMutatedRev, section: 'done'
    })
    assert.equal(moved.id, second.lastMutatedId)
    const [shifted] = (await ctrl.handleLoad()).items
    assert.equal(shifted.id, first.lastMutatedId)
    assert.equal(shifted.rev, second.lastMutatedRev)
    const { items } = await createPendingStore(host).read(file)
    assert.deepEqual(items.map((c) => [c.itemId, c.afterRev]), [[first.lastMutatedId, ''], [second.lastMutatedId, '']])
  } finally {
    cleanup()
  }
})

test('sealing skips empty sets, unrelated edits and previously sealed chains without redundant I/O', async () => {
  let reads = 0
  let writes = 0
  const store = createPendingStore(makeFakeOrca({
    settingsMap: {},
    storageGetError: () => { reads++; return null },
    storageSetError: () => { writes++; return null }
  }))
  await store.sealItems('file', new Set())
  assert.deepEqual([reads, writes], [0, 0])
  await store.append('file', 'older edit', { itemId: 'A', kind: 'add' })
  await store.append('file', 'latest edit', { itemId: 'A', kind: 'update', afterRev: 'r1' })
  await store.sealItems('file', new Set(['B']))
  assert.equal(writes, 2)
  await store.sealItems('file', new Set(['A']))
  await store.sealItems('file', new Set(['A']))
  assert.equal(writes, 3)
  assert.deepEqual((await store.read('file')).items.map((c) => c.afterRev), [undefined, ''])
})

test('pending seal failures return a bounded MCP warning and survive fresh reads until the next write', async () => {
  for (const failure of ['read', 'write']) {
    const { ctrl, file, host, cleanup } = createHandoffFixture('en')
    try {
      const a = await ctrl.handleUpsert({ title: 'A', section: 'todo' })
      const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
      const detail = 'x'.repeat(40 * 1024)
      const logs: string[] = []
      host.log = (message) => { logs.push(message) }
      const { get, set } = host.storage
      host.storage.get = async (key) => {
        if (failure === 'read' && key.startsWith('pending:')) throw new Error(detail)
        return get(key)
      }
      host.storage.set = async (key, value) => {
        if (failure === 'write' && key.startsWith('pending:')) throw new Error(detail)
        await set(key, value)
      }
      const result = await ctrl.callAgentTool('agent_todos_update', {
        ledgerId, requestId: 'rename', id: a.lastMutatedId, expectedRev: a.lastMutatedRev, patch: { title: 'Renamed' }
      }, 32 * 1024)
      assert.ok(result.ok)
      assert.equal(result.warning, 'Pending sync chain sealed in memory; storage update failed.')
      assert.ok(logs.some((message) => message.includes(detail)))
      host.storage.get = get
      host.storage.set = set
      assert.equal((await ctrl.handleLoad()).pendingChanges[0].afterRev, '')
      const other = await ctrl.handleUpsert({ title: 'Other', section: 'todo' })
      const { items } = await createPendingStore(host).read(file)
      assert.deepEqual(items.map((c) => c.afterRev), ['', other.lastMutatedRev])
    } finally {
      cleanup()
    }
  }
})

test('write-then-timeout during access grant still fails closed to off', async () => {
  const { ctrl, file, host, cleanup } = createHandoffFixture('en')
  const fileB = file + '.b'
  writeFileSync(fileB, '## Todo\n- [ ] **Secret B**\n')
  try {
    await ctrl.handleSaveSettings({ agentAccess: 'off' })
    const { set, get } = host.settings
    host.settings.set = async (key, value) => {
      if (key === 'agentAccess' && value === 'read-write') {
        await set('todoFilePath', fileB)
        await set('agentAccess', 'read-write')
        throw new Error('settings timeout')
      }
      await set(key, value)
    }
    await assert.rejects(ctrl.handleSaveSettings({ agentAccess: 'read-write', expectedFilePath: file }), /timeout/)
    assert.equal(await get('agentAccess'), 'off')
    assert.equal((await ctrl.callAgentTool('agent_todos_list', {})).code, 'ACCESS_DENIED')
  } finally {
    cleanup()
  }
})

test('defaultBot-only save reports conflict when ledger switches mid-write without disabling target access', async () => {
  const { ctrl, file, host, cleanup } = createHandoffFixture('en')
  const fileB = file + '.b'
  writeFileSync(fileB, '## Todo\n- [ ] **B task**\n')
  try {
    await ctrl.handleSaveSettings({ agentAccess: 'read-write' })
    const { set, get } = host.settings
    host.settings.set = async (key, value) => {
      await set(key, value)
      if (key === 'defaultBot') await set('todoFilePath', fileB)
    }
    const res = await ctrl.handleSaveSettings({ defaultBot: 'bot-a', expectedFilePath: file })
    assert.ok(res.conflict)
    assert.equal(await get('agentAccess'), 'read-write')
  } finally {
    cleanup()
  }
})

test('MCP sealing preserves earlier continuous panel edits so retracted notes do not leak', async () => {
  const { ctrl, calls, cleanup } = createHandoffFixture('en')
  try {
    const added = await ctrl.handleUpsert({ title: 'Task', section: 'todo', note: 'old draft' })
    await ctrl.handleUpsert({
      id: added.lastMutatedId, expectedRev: added.lastMutatedRev, title: 'Task', section: 'todo', note: 'final note'
    })
    const latest = (await ctrl.handleLoad()).items[0]
    const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
    const renamed = await ctrl.callAgentTool('agent_todos_update', {
      ledgerId, requestId: 'r', id: latest.id, expectedRev: latest.rev, patch: { title: 'Renamed' }
    })
    assert.ok(renamed.ok)
    const synced = await ctrl.notifyAgent({ instruction: '', clearPendingChanges: true })
    assert.ok(synced.ok)
    const body = calls[0][calls[0].indexOf('--body') + 1]
    assert.ok(body.includes('final note'))
    assert.ok(!body.includes('old draft'))
  } finally {
    cleanup()
  }
})

test('renaming a live task never reassigns its chat to another task that externally took its link', async () => {
  const { ctrl, file, storageMap, cleanup } = createHandoffFixture('en')
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  const link = 'https://example.org/repo/pull/55'
  try {
    writeFileSync(file, `## Todo\n- [ ] **Task A**: start\n  > [PR](${link})\n- [ ] **Task B**: start\n`)
    const [a, b] = (await ctrl.handleLoad()).items
    storageMap.set(key, {
      items: { [a.id]: { bot: { chatId: 'chat-a', updatedAt: 5, primaryUrl: link, itemNumbers: [7] } } }
    })
    // 外部编辑将链接移到 B，A 的 ID 不变；随后面板重命名 A，会话必须留在 A。
    writeFileSync(file, `## Todo\n- [ ] **Task A**: start\n- [ ] **Task B**: start\n  > [PR](${link})\n`)
    const reloaded = (await ctrl.handleLoad({ force: true })).items
    const aLive = reloaded.find((i) => i.title === 'Task A')!
    const bLive = reloaded.find((i) => i.title === 'Task B')!
    const renamed = await ctrl.handleUpsert({
      id: aLive.id, expectedRev: aLive.rev, title: 'Task A Renamed', section: 'todo', detail: 'start'
    })
    const bindings = (storageMap.get(key) as LedgerChatBindings).items
    assert.equal(bindings[bLive.id]?.bot, undefined)
    assert.equal(bindings[renamed.lastMutatedId!]?.bot?.chatId, 'chat-a')
    assert.deepEqual(bindings[renamed.lastMutatedId!]?.bot?.itemNumbers, [7])
  } finally {
    cleanup()
  }
})

test('panel insert shifting duplicate-seed IDs seals shifted records before deleting the displaced sibling', async () => {
  const { ctrl, file, calls, cleanup } = createHandoffFixture('en')
  try {
    writeFileSync(file, '## Todo\n- [ ] `[12-15 10:00]` **Same**\n  - 📝 Note: shared\n- [ ] `[12-15 10:00]` **Same**\n  - 📝 Note: old\n')
    const [a0, b0] = (await ctrl.handleLoad()).items
    assert.equal(b0.id, a0.id + '_2')
    // 先把 B 的备注改成与 A 一致，再在顶部插入同种子 C 使 A 占住 _2，最后删除 A；B 的更新不能被 A 的删除吞掉。
    await ctrl.handleUpsert({
      id: b0.id, expectedRev: b0.rev, title: 'Same', timestamp: '12-15 10:00', section: 'todo', note: 'shared'
    })
    await ctrl.handleUpsert({ title: 'Same', timestamp: '12-15 10:00', section: 'todo', note: 'brand new' })
    const afterC = (await ctrl.handleLoad()).items
    const shiftedA = afterC.find((i) => i.id === b0.id)!
    await ctrl.handleDelete({ id: shiftedA.id, expectedRev: shiftedA.rev })
    const synced = await ctrl.notifyAgent({ instruction: '', clearPendingChanges: true })
    assert.ok(synced.ok)
    const body = calls[0][calls[0].indexOf('--body') + 1]
    assert.match(body, /Updated[\s\S]*Same.*note: shared/)
    assert.match(body, /Deleted[\s\S]*Same/)
  } finally {
    cleanup()
  }
})

test('write-then-timeout during path switch with expectedAgentAccess=off still fails closed to off', async () => {
  const { ctrl, file, host, cleanup } = createHandoffFixture('en')
  const fileB = file + '.b'
  writeFileSync(fileB, '## Todo\n- [ ] **Secret B**\n')
  try {
    await ctrl.handleSaveSettings({ agentAccess: 'off' })
    const { set, get } = host.settings
    host.settings.set = async (key, value) => {
      if (key === 'todoFilePath') {
        await set('agentAccess', 'read-write')
        await set('todoFilePath', value)
        throw new Error('path write timeout')
      }
      await set(key, value)
    }
    await assert.rejects(
      ctrl.handleSaveSettings({ todoFilePath: fileB, expectedAgentAccess: 'off' }),
      /path write timeout/
    )
    assert.equal(await get('agentAccess'), 'off')
    assert.equal((await ctrl.callAgentTool('agent_todos_list', {})).code, 'ACCESS_DENIED')
  } finally {
    cleanup()
  }
})

test('independent settings (language, pollIntervalSec) save even when agentAccess read fails', async () => {
  const { ctrl, host, cleanup } = createHandoffFixture('en', undefined, (key) =>
    key === 'agentAccess' ? new Error('access read transient error') : null)
  try {
    const board = await ctrl.handleSaveSettings({ language: 'zh-CN', pollIntervalSec: 30, notifyOnUrgent: false })
    assert.equal(board.conflict, undefined)
    assert.equal(await host.settings.get('language'), 'zh-CN')
    assert.equal(await host.settings.get('pollIntervalSec'), 30)
    assert.equal(await host.settings.get('notifyOnUrgent'), false)
    assert.equal(board.config.agentAccess, 'off')
  } finally {
    cleanup()
  }
})

test('all-digit SHA-1 task hashes distinguish base ID from _2 ordinal during duplicate deletion', async () => {
  const { ctrl, file, storageMap, cleanup } = createHandoffFixture('en')
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  const u1 = 'https://example.org/repo/issues/101'
  const u2 = 'https://example.org/repo/issues/102'
  const u3 = 'https://example.org/repo/issues/103'
  try {
    // 标题 "Review 11" 的 SHA-1 前 10 位为纯数字（td_3988550852）。
    const base = `## Todo\n- [ ] **Review 11**: start\n  > [i1](${u1})\n- [ ] **Review 11**: start\n  > [i2](${u2})\n`
    writeFileSync(file, base)
    const [t1, t2] = (await ctrl.handleLoad()).items
    assert.match(t1.id, /^td_\d{10}$/)
    assert.equal(t2.id, t1.id + '_2')
    storageMap.set(key, {
      items: {
        [t1.id]: { bot: { chatId: 'chat-1', updatedAt: 1, primaryUrl: u1 } },
        [t2.id]: { bot: { chatId: 'chat-2', updatedAt: 2, primaryUrl: u2 } }
      }
    })
    writeFileSync(file, `## Todo\n- [ ] **Review 11**: start\n  > [i3](${u3})\n- [ ] **Review 11**: start\n  > [i1](${u1})\n- [ ] **Review 11**: start\n  > [i2](${u2})\n`)
    const [prepended] = (await ctrl.handleLoad({ force: true })).items
    await ctrl.handleDelete({ id: prepended.id, expectedRev: prepended.rev })
    const items = (storageMap.get(key) as LedgerChatBindings).items
    assert.equal(items[t1.id]?.bot?.chatId, 'chat-1')
    assert.equal(items[t2.id]?.bot?.chatId, 'chat-2')
  } finally {
    cleanup()
  }
})

test('pure section swap of same-seed tasks never reassigns a live task chat after external link move', async () => {
  const { ctrl, file, storageMap, cleanup } = createHandoffFixture('en')
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  const link = 'https://example.org/repo/issues/88'
  try {
    writeFileSync(file, `## Urgent\n- [ ] **Same**: body\n  > [i](${link})\n## Todo\n- [ ] **Same**: body\n- [ ] **Third**: body\n`)
    const [first, , third] = (await ctrl.handleLoad()).items
    storageMap.set(key, { items: { [first.id]: { bot: { chatId: 'chat-first', updatedAt: 5, primaryUrl: link } } } })
    writeFileSync(file, `## Urgent\n- [ ] **Same**: body\n## Todo\n- [ ] **Same**: body\n- [ ] **Third**: body\n  > [i](${link})\n`)
    const [firstReloaded] = (await ctrl.handleLoad({ force: true })).items
    const toggled = await ctrl.handleToggle({ id: firstReloaded.id, expectedRev: firstReloaded.rev, checked: true })
    const bindings = (storageMap.get(key) as LedgerChatBindings).items
    assert.equal(bindings[third.id]?.bot, undefined)
    assert.equal(bindings[toggled.lastMutatedId!]?.bot?.chatId, 'chat-first')
  } finally {
    cleanup()
  }
})

test('deleting a task also prunes its verified deferred-prune migratedFrom ancestor', async () => {
  const { ctrl, file, storageMap, host, cleanup } = createHandoffFixture('en')
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  const link = 'https://example.org/repo/issues/77'
  try {
    writeFileSync(file, `## Todo\n- [ ] **Old Name** → [PR](${link})\n`)
    const [oldItem] = (await ctrl.handleLoad()).items
    storageMap.set(key, {
      items: { [oldItem.id]: { bot: { chatId: 'chat-old', updatedAt: 10, primaryUrl: link, itemNumbers: [12] } } }
    })
    writeFileSync(file, `## Todo\n- [ ] **New Name** → [PR](${link})\n`)
    const [newItem] = (await ctrl.handleLoad({ force: true })).items
    await createDispatchChatStore(host).setItemChat(file, newItem, 'bot', 'chat-new', {
      anchors: new Set([link]),
      liveIds: new Set([newItem.id]),
      deferPrune: true
    })
    await ctrl.handleDelete({ id: newItem.id, expectedRev: newItem.rev })
    const afterDelete = (storageMap.get(key) as LedgerChatBindings).items
    assert.equal(afterDelete[newItem.id], undefined)
    assert.equal(afterDelete[oldItem.id], undefined)
    const brandNew = await ctrl.handleUpsert({ title: 'Unrelated', section: 'todo', links: [{ label: 'PR', url: link }] })
    assert.equal(brandNew.itemChats?.[brandNew.lastMutatedId!]?.bot, undefined)
  } finally {
    cleanup()
  }
})

test('dispatch moveToDoing changing item ID seals old pending chain before duplicate delete', async () => {
  const { ctrl, file, calls, cleanup } = createHandoffFixture('en')
  try {
    // 无 Doing 分区时，首个移入 Doing 的条目会插入在 Todo 与 Done 之间，导致同种子 ID 互换。
    writeFileSync(file, '## Todo\n- [ ] `[12-15 10:00]` **Same**\n## Done\n')
    const added = await ctrl.handleUpsert({ title: 'Same', timestamp: '12-15 10:00', section: 'todo' })
    const sent = await ctrl.notifyAgent({
      targetBot: 'planner', itemId: added.lastMutatedId, expectedItemRev: added.lastMutatedRev,
      instruction: 'go', moveToDoing: true
    })
    assert.ok(sent.ok)
    await ctrl.handleUpsert({ title: 'Other', section: 'todo' })
    const original = (await ctrl.handleLoad()).items.find((i) => i.section === 'todo' && i.title === 'Same')!
    assert.equal(original.id, added.lastMutatedId)
    await ctrl.handleDelete({ id: original.id, expectedRev: original.rev })
    const synced = await ctrl.notifyAgent({ instruction: '', clearPendingChanges: true })
    assert.ok(synced.ok)
    const body = calls[calls.length - 1][calls[calls.length - 1].indexOf('--body') + 1]
    assert.match(body, /Added[\s\S]*Same/)
    assert.match(body, /Deleted[\s\S]*Same/)
  } finally {
    cleanup()
  }
})

test('retracted owner note is suppressed in batch digest even across broken revision chains', async () => {
  const { ctrl, calls, cleanup } = createHandoffFixture('en')
  try {
    const added = await ctrl.handleUpsert({ title: 'Secret Draft', section: 'todo', note: 'draft secret' })
    const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
    const moved = await ctrl.callAgentTool('agent_todos_set_status', {
      ledgerId, requestId: 'm1', id: added.lastMutatedId, expectedRev: added.lastMutatedRev, section: 'urgent'
    })
    assert.ok(moved.ok)
    await ctrl.handleUpsert({
      id: moved.id as string, expectedRev: moved.rev as string, title: 'Secret Draft', section: 'urgent', note: ''
    })
    const synced = await ctrl.notifyAgent({ instruction: '', clearPendingChanges: true })
    assert.ok(synced.ok)
    const body = calls[0][calls[0].indexOf('--body') + 1]
    assert.ok(!body.includes('draft secret'))
    assert.ok(body.includes('note: —'))
  } finally {
    cleanup()
  }
})

test('tightening access alongside language re-verifies access after ordinary settings complete', async () => {
  for (const target of ['off', 'read'] as const) {
    const { ctrl, host, cleanup } = createHandoffFixture('en')
    try {
      await ctrl.handleSaveSettings({ agentAccess: 'read-write' })
      const { set, get } = host.settings
      host.settings.set = async (key, value) => {
        await set(key, value)
        if (key === 'language') await set('agentAccess', 'read-write')
      }
      const res = await ctrl.handleSaveSettings({ agentAccess: target, language: 'zh-CN' })
      assert.match(res.conflict ?? '', /access changed|访问权限已变化/)
      assert.equal(await get('agentAccess'), 'off')
      assert.equal((await ctrl.callAgentTool('agent_todos_list', {})).code, 'ACCESS_DENIED')
    } finally {
      cleanup()
    }
  }
})

test('clearing a note then deleting a task still suppresses the retracted note across broken chains', async () => {
  const { ctrl, calls, cleanup } = createHandoffFixture('en')
  try {
    const added = await ctrl.handleUpsert({ title: 'Temp Secret', section: 'todo', note: 'do not send' })
    const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
    const moved = await ctrl.callAgentTool('agent_todos_set_status', {
      ledgerId, requestId: 'mv', id: added.lastMutatedId, expectedRev: added.lastMutatedRev, section: 'urgent'
    })
    assert.ok(moved.ok)
    const cleared = await ctrl.handleUpsert({
      id: moved.id as string, expectedRev: moved.rev as string, title: 'Temp Secret', section: 'urgent', note: ''
    })
    await ctrl.handleDelete({ id: cleared.lastMutatedId!, expectedRev: cleared.lastMutatedRev })
    const synced = await ctrl.notifyAgent({ instruction: '', clearPendingChanges: true })
    assert.ok(synced.ok)
    const body = calls[0][calls[0].indexOf('--body') + 1]
    assert.ok(!body.includes('do not send'))
  } finally {
    cleanup()
  }
})

test('renaming another task onto a vacated ID does not suppress the original task note', async () => {
  const { ctrl, calls, cleanup } = createHandoffFixture('en')
  try {
    const a = await ctrl.handleUpsert({ title: 'Task A', timestamp: '12-15 10:00', section: 'todo', note: 'note A' })
    const b = await ctrl.handleUpsert({ title: 'Task B', timestamp: '12-15 10:00', section: 'todo' })
    const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
    const renamedA = await ctrl.callAgentTool('agent_todos_update', {
      ledgerId, requestId: 'ra', id: a.lastMutatedId, expectedRev: a.lastMutatedRev, patch: { title: 'Task C' }
    })
    assert.ok(renamedA.ok)
    await ctrl.handleUpsert({
      id: b.lastMutatedId, expectedRev: b.lastMutatedRev, title: 'Task A', timestamp: '12-15 10:00', section: 'todo', note: 'note B'
    })
    const synced = await ctrl.notifyAgent({ instruction: '', clearPendingChanges: true })
    assert.ok(synced.ok)
    const body = calls[0][calls[0].indexOf('--body') + 1]
    assert.ok(body.includes('note A'))
    assert.ok(body.includes('note B'))
  } finally {
    cleanup()
  }
})

test('moveToDoing refuses to move a different item that later took a modified item migrated ID with the original rev', async () => {
  let releaseSend!: () => void
  const sendBlocked = new Promise<void>((resolve) => { releaseSend = resolve })
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agent-todos-move-guard-')))
  const file = join(dir, 'TODO.md')
  writeFileSync(file, '## Todo\n- [ ] `[12-15 10:00]` **Same**\n')
  const host = makeFakeOrca({ settingsMap: { todoFilePath: file, defaultBot: 'planner', language: 'en' } })
  const ctrl = createTodoController(host, async (args) => {
    if (args[0] === 'bot' && args[1] === 'list') return { ok: true, code: 0, stdout: JSON.stringify({ result: { bots: [{ name: 'planner' }] } }), stderr: '' }
    if (args[0] === 'orchestration' && args[1] === 'send') {
      await sendBlocked
      return { ok: true, code: 0, stdout: JSON.stringify({ ok: true, result: { chatId: 'chat-1' } }), stderr: '' }
    }
    return { ok: true, code: 0, stdout: '{}', stderr: '' }
  })
  try {
    await ctrl.start()
    const [orig] = (await ctrl.handleLoad()).items
    const sending = ctrl.notifyAgent({
      targetBot: 'planner', itemId: orig.id, expectedItemRev: orig.rev, instruction: 'run', moveToDoing: true
    })
    await new Promise((r) => setTimeout(r, 15))
    // 发送期间修改原任务备注并顶部插入同种子任务（原任务移到 _2 且 rev 变化），再外部对调两行让 _2 恰好拥有原 rev。
    const edited = await ctrl.handleUpsert({
      id: orig.id, expectedRev: orig.rev, title: 'Same', timestamp: '12-15 10:00', section: 'todo', note: 'changed'
    })
    assert.ok(!edited.conflict)
    await ctrl.handleUpsert({ title: 'Same', timestamp: '12-15 10:00', section: 'todo' })
    writeFileSync(file, '## Todo\n- [ ] `[12-15 10:00]` **Same**\n  - 📝 Note: changed\n- [ ] `[12-15 10:00]` **Same**\n')
    releaseSend()
    const res = await sending
    assert.ok(res.ok)
    assert.match(res.message, /not moved to In Progress/)
    const finalItems = (await ctrl.handleLoad({ force: true })).items
    assert.equal(finalItems.some((i) => i.section === 'doing'), false)
  } finally {
    ctrl.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('deleting one of two same-seed items after an external link move never reassigns the mismatched chat to an unrelated task', async () => {
  const { ctrl, file, storageMap, cleanup } = createHandoffFixture('en')
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  const link = 'https://example.org/repo/issues/99'
  try {
    writeFileSync(file, `## Todo\n- [ ] **Same**: body\n  - 📝 Note: one\n- [ ] **Same**: body\n  > [i](${link})\n  - 📝 Note: two\n- [ ] **Other**: three\n`)
    const [first, second, other] = (await ctrl.handleLoad()).items
    assert.equal(second.id, first.id + '_2')
    storageMap.set(key, { items: { [second.id]: { bot: { chatId: 'chat-2', updatedAt: 5, primaryUrl: link } } } })
    writeFileSync(file, `## Todo\n- [ ] **Same**: body\n  - 📝 Note: one\n- [ ] **Same**: body\n  - 📝 Note: two\n- [ ] **Other**: three\n  > [i](${link})\n`)
    const [firstReloaded] = (await ctrl.handleLoad({ force: true })).items
    const deleted = await ctrl.handleDelete({ id: firstReloaded.id, expectedRev: firstReloaded.rev })
    const bindings = (storageMap.get(key) as LedgerChatBindings).items
    assert.equal(bindings[other.id]?.bot, undefined)
    assert.equal(bindings[first.id]?.bot, undefined)
    assert.equal(deleted.itemChats, undefined)
  } finally {
    cleanup()
  }
})

test('retracted note stays suppressed when clear-note and rename coalesce across an interleaved edit', async () => {
  const { ctrl, calls, cleanup } = createHandoffFixture('en')
  try {
    const a = await ctrl.handleUpsert({ title: 'Task A', section: 'todo', note: 'secret note' })
    const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
    const moved = await ctrl.callAgentTool('agent_todos_set_status', {
      ledgerId, requestId: 'mv-interleave', id: a.lastMutatedId, expectedRev: a.lastMutatedRev, section: 'urgent'
    })
    assert.ok(moved.ok)
    const cleared = await ctrl.handleUpsert({
      id: moved.id as string, expectedRev: moved.rev as string, title: 'Task A', section: 'urgent', note: ''
    })
    await ctrl.handleUpsert({ title: 'Task B', section: 'todo' })
    await ctrl.handleUpsert({
      id: cleared.lastMutatedId!, expectedRev: cleared.lastMutatedRev, title: 'Task C', section: 'urgent', note: ''
    })
    const synced = await ctrl.notifyAgent({ instruction: '', clearPendingChanges: true })
    assert.ok(synced.ok)
    const body = calls[0][calls[0].indexOf('--body') + 1]
    assert.ok(body.includes('Task C'))
    assert.ok(body.includes('note: —'))
    assert.ok(!body.includes('secret note'))
  } finally {
    cleanup()
  }
})

test('MCP add reusing a vacated ID does not suppress the original task note even after a prior same-ID MCP edit', async () => {
  const { ctrl, calls, cleanup } = createHandoffFixture('en')
  try {
    mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1, 12) })
    const a = await ctrl.handleUpsert({ title: 'Reuse A', section: 'todo', note: 'note A' })
    const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
    // 先由 MCP 同 ID 改分区（仅断 rev 链），再由 MCP 改名腾空旧 ID，最后同分钟 MCP 新增同名任务复用旧 ID。
    const moved = await ctrl.callAgentTool('agent_todos_set_status', {
      ledgerId, requestId: 'mv-a', id: a.lastMutatedId, expectedRev: a.lastMutatedRev, section: 'urgent'
    })
    assert.ok(moved.ok)
    const renamed = await ctrl.callAgentTool('agent_todos_update', {
      ledgerId, requestId: 'rn-a', id: moved.id, expectedRev: moved.rev, patch: { title: 'Renamed C' }
    })
    assert.ok(renamed.ok)
    await ctrl.handleUpsert({ title: 'Other', section: 'todo' })
    const recreated = await ctrl.callAgentTool('agent_todos_add', {
      ledgerId, requestId: 'add-a', items: [{ title: 'Reuse A' }]
    })
    assert.ok(recreated.ok)
    const replacement = (await ctrl.handleLoad()).items.find((i) => i.title === 'Reuse A')!
    assert.equal(replacement.id, a.lastMutatedId)
    await ctrl.handleUpsert({
      id: replacement.id, expectedRev: replacement.rev, title: 'Reuse A', section: 'todo', note: 'note B'
    })
    const synced = await ctrl.notifyAgent({ instruction: '', clearPendingChanges: true })
    assert.ok(synced.ok)
    const body = calls[0][calls[0].indexOf('--body') + 1]
    assert.ok(body.includes('note A'))
    assert.ok(body.includes('note B'))
  } finally {
    mock.timers.reset()
    cleanup()
  }
})

test('re-inserting a same-seed item after external deletion preserves the verified target chat binding', async () => {
  const { ctrl, file, storageMap, cleanup } = createHandoffFixture('en')
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  const u1 = 'https://example.org/repo/issues/201'
  const u2 = 'https://example.org/repo/issues/202'
  const u3 = 'https://example.org/repo/issues/203'
  const row = (url: string) => `- [ ] \`[12-15 10:00]\` **Review**: start\n  > [Issue](${url})\n`
  try {
    writeFileSync(file, '## Todo\n' + row(u1) + row(u2))
    const [one, two] = (await ctrl.handleLoad()).items
    assert.equal(two.id, one.id + '_2')
    storageMap.set(key, {
      items: {
        [one.id]: { bot: { chatId: 'chat-1', updatedAt: 1, primaryUrl: u1 } },
        [two.id]: { bot: { chatId: 'chat-2', updatedAt: 2, primaryUrl: u2 } }
      }
    })
    writeFileSync(file, '## Todo\n' + row(u2))
    await ctrl.handleLoad({ force: true })
    const inserted = await ctrl.handleUpsert({
      section: 'todo', timestamp: '12-15 10:00', title: 'Review', detail: `start\n> [Issue](${u3})`
    })
    assert.equal(inserted.lastMutatedId, one.id)
    const bindings = (storageMap.get(key) as LedgerChatBindings).items
    assert.equal(bindings[two.id]?.bot?.chatId, 'chat-2')
    assert.equal(bindings[one.id]?.bot, undefined)
    assert.deepEqual(inserted.itemChats, { [two.id]: { bot: 'chat-2' } })
  } finally {
    cleanup()
  }
})

test('MCP round-trip rename preserves note ownership so clearing the note suppresses the retracted draft', async () => {
  const { ctrl, calls, cleanup } = createHandoffFixture('en')
  try {
    const a = await ctrl.handleUpsert({ title: 'Draft A', section: 'todo', note: 'draft secret' })
    const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
    const toX = await ctrl.callAgentTool('agent_todos_update', {
      ledgerId, requestId: 'to-x', id: a.lastMutatedId, expectedRev: a.lastMutatedRev, patch: { title: 'Temp X' }
    })
    assert.ok(toX.ok)
    const back = await ctrl.callAgentTool('agent_todos_update', {
      ledgerId, requestId: 'back-a', id: toX.id, expectedRev: toX.rev, patch: { title: 'Draft A' }
    })
    assert.ok(back.ok)
    assert.equal(back.id, a.lastMutatedId)
    await ctrl.handleUpsert({
      id: back.id as string, expectedRev: back.rev as string, title: 'Draft A', section: 'todo', note: ''
    })
    const synced = await ctrl.notifyAgent({ instruction: '', clearPendingChanges: true })
    assert.ok(synced.ok)
    const body = calls[0][calls[0].indexOf('--body') + 1]
    assert.ok(body.includes('note: —'))
    assert.ok(!body.includes('draft secret'))
  } finally {
    cleanup()
  }
})

test('persisted MCP write receipts retain chat migration warnings across worker restarts', async () => {
  const { ctrl, file, host, storageMap, cleanup } = createHandoffFixture('en')
  const chatKey = 'dispatchChats:' + hashText(file).slice(0, 16)
  try {
    const added = await ctrl.handleUpsert({ title: 'Original', section: 'todo' })
    storageMap.set(chatKey, { items: { [added.lastMutatedId!]: { bot: { chatId: 'c1', updatedAt: 1 } } } })
    const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
    const { set } = host.storage
    host.storage.set = async (k, v) => {
      if (k === chatKey) throw new Error('chat storage down')
      await set(k, structuredClone(v))
    }
    const req = {
      ledgerId, requestId: 'warn-persist', id: added.lastMutatedId, expectedRev: added.lastMutatedRev,
      patch: { title: 'Renamed' }
    }
    const first = await ctrl.callAgentTool('agent_todos_update', req)
    assert.ok(first.ok)
    assert.match(String(first.warning ?? ''), /Chat bindings queued/)
    host.storage.set = set
    const restarted = createTodoController(host, async () => ({ ok: true, code: 0, stdout: '{}', stderr: '' }))
    try {
      await restarted.start()
      const replayed = await restarted.callAgentTool('agent_todos_update', req)
      assert.deepEqual(replayed, first)
    } finally {
      restarted.stop()
    }
  } finally {
    cleanup()
  }
})

test('saveSettings rejects non-string todoFilePath inputs instead of resetting to the default ledger', async () => {
  const { ctrl, file, host, cleanup } = createHandoffFixture('en')
  try {
    for (const bad of [null, 123, { path: file }]) {
      await assert.rejects(
        ctrl.handleSaveSettings({ todoFilePath: bad as unknown as string }),
        /Invalid TODO file path/
      )
    }
    assert.equal(await host.settings.get('todoFilePath'), file)
  } finally {
    cleanup()
  }
})

test('same-seed ID swap isolates pre-swap note history and still suppresses retracted notes after swap', async () => {
  for (const secondNote of ['note two', undefined]) {
    const { ctrl, file, calls, cleanup } = createHandoffFixture('en')
    try {
      writeFileSync(file, '## Todo\n- [ ] `[12-15 10:00]` **Same**: body\n  - 📝 Note: init 1\n- [ ] `[12-15 10:00]` **Same**: body\n  - 📝 Note: init 2\n## Done\n')
      const [first, second] = (await ctrl.handleLoad()).items
      assert.equal(second.id, first.id + '_2')
      const e1 = await ctrl.handleUpsert({
        id: first.id, expectedRev: first.rev, section: 'todo', timestamp: '12-15 10:00', title: 'Same', detail: 'body', note: 'secret 1'
      })
      const e2 = await ctrl.handleUpsert({
        id: second.id, expectedRev: second.rev, section: 'todo', timestamp: '12-15 10:00', title: 'Same',
        detail: secondNote ? 'body' : 'body\nmore detail', note: secondNote ?? second.note
      })
      const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
      // MCP 将第一条移至 Done，与第二条发生 X <-> X_2 ID 互换。
      const moved = await ctrl.callAgentTool('agent_todos_set_status', {
        ledgerId, requestId: 'swap', id: e1.lastMutatedId, expectedRev: e1.lastMutatedRev, section: 'done'
      })
      assert.ok(moved.ok)
      assert.equal(moved.id, second.id)
      // 互换后清空原第一条（现位于 _2）的备注：原第一条的 secret 1 必须被抑制，原第二条的备注不能被误删。
      await ctrl.handleUpsert({
        id: moved.id as string, expectedRev: moved.rev as string, section: 'done',
        timestamp: '12-15 10:00', title: 'Same', detail: 'body', note: ''
      })
      const synced = await ctrl.notifyAgent({ instruction: '', clearPendingChanges: true })
      assert.ok(synced.ok)
      const body = calls[0][calls[0].indexOf('--body') + 1]
      assert.ok(!body.includes('secret 1'))
      if (secondNote) assert.ok(body.includes('note two'))
      assert.ok(e2.lastMutatedId)
    } finally {
      cleanup()
    }
  }
})

test('re-inserting a fourth same-seed item after deleting the first recovers both surviving chats across multi-level shifts', async () => {
  const { ctrl, file, storageMap, cleanup } = createHandoffFixture('en')
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  const u1 = 'https://example.org/repo/issues/301'
  const u2 = 'https://example.org/repo/issues/302'
  const u3 = 'https://example.org/repo/issues/303'
  const u4 = 'https://example.org/repo/issues/304'
  const row = (url: string) => `- [ ] \`[12-15 10:00]\` **Review**: start\n  > [Issue](${url})\n`
  try {
    writeFileSync(file, '## Todo\n' + row(u1) + row(u2) + row(u3))
    const [one, two, three] = (await ctrl.handleLoad()).items
    assert.deepEqual([two.id, three.id], [one.id + '_2', one.id + '_3'])
    storageMap.set(key, {
      items: {
        [one.id]: { bot: { chatId: 'chat-1', updatedAt: 1, primaryUrl: u1 } },
        [two.id]: { bot: { chatId: 'chat-2', updatedAt: 2, primaryUrl: u2 } },
        [three.id]: { bot: { chatId: 'chat-3', updatedAt: 3, primaryUrl: u3 } }
      }
    })
    writeFileSync(file, '## Todo\n' + row(u2) + row(u3))
    await ctrl.handleLoad({ force: true })
    const inserted = await ctrl.handleUpsert({
      section: 'todo', timestamp: '12-15 10:00', title: 'Review', detail: `start\n> [Issue](${u4})`
    })
    assert.equal(inserted.lastMutatedId, one.id)
    const bindings = (storageMap.get(key) as LedgerChatBindings).items
    assert.equal(bindings[one.id]?.bot, undefined)
    assert.equal(bindings[two.id]?.bot?.chatId, 'chat-2')
    assert.equal(bindings[three.id]?.bot?.chatId, 'chat-3')
    assert.deepEqual(inserted.itemChats, { [two.id]: { bot: 'chat-2' }, [three.id]: { bot: 'chat-3' } })
  } finally {
    cleanup()
  }
})

test('write-then-timeout during pending seal swap never replays a double swap on next read', async () => {
  const { ctrl, file, host, calls, cleanup } = createHandoffFixture('en')
  const pendingKey = 'pending:' + hashText(file).slice(0, 16)
  try {
    writeFileSync(file, '## Todo\n- [ ] `[12-15 10:00]` **Swap**: body\n  - 📝 Note: a0\n- [ ] `[12-15 10:00]` **Swap**: body\n  - 📝 Note: b0\n## Done\n')
    const [first, second] = (await ctrl.handleLoad()).items
    const e1 = await ctrl.handleUpsert({
      id: first.id, expectedRev: first.rev, section: 'todo', timestamp: '12-15 10:00', title: 'Swap', detail: 'body', note: 'secret-swap'
    })
    await ctrl.handleUpsert({
      id: second.id, expectedRev: second.rev, section: 'todo', timestamp: '12-15 10:00', title: 'Swap', detail: 'body', note: 'keep-second'
    })
    const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
    const { set } = host.storage
    host.storage.set = async (k, v) => {
      await set(k, structuredClone(v))
      if (k === pendingKey) throw new Error('timeout after pending write')
    }
    const moved = await ctrl.callAgentTool('agent_todos_set_status', {
      ledgerId, requestId: 'swap-timeout', id: e1.lastMutatedId, expectedRev: e1.lastMutatedRev, section: 'done'
    })
    assert.ok(moved.ok)
    assert.equal(moved.id, second.id)
    assert.match(String(moved.warning ?? ''), /Pending sync chain sealed/)
    host.storage.set = set
    await ctrl.handleUpsert({
      id: moved.id as string, expectedRev: moved.rev as string, section: 'done',
      timestamp: '12-15 10:00', title: 'Swap', detail: 'body', note: ''
    })
    const synced = await ctrl.notifyAgent({ instruction: '', clearPendingChanges: true })
    assert.ok(synced.ok)
    const body = calls[0][calls[0].indexOf('--body') + 1]
    assert.ok(!body.includes('secret-swap'))
    assert.ok(body.includes('keep-second'))
  } finally {
    cleanup()
  }
})

test('panel complete or delete shifting a same-seed sibling preserves sibling note and suppresses retracted sibling note', async () => {
  // 场景 1：给第二条 B 写备注，再将第一条 A 完成并写备注导致 ID 互换，双方备注均应保留。
  {
    const { ctrl, file, calls, cleanup } = createHandoffFixture('en')
    try {
      writeFileSync(file, '## Todo\n- [ ] `[12-15 10:00]` **Dup**: body\n- [ ] `[12-15 10:00]` **Dup**: body\n## Done\n')
      const [a, b] = (await ctrl.handleLoad()).items
      await ctrl.handleUpsert({
        id: b.id, expectedRev: b.rev, section: 'todo', timestamp: '12-15 10:00', title: 'Dup', detail: 'body', note: 'note B'
      })
      await ctrl.handleUpsert({
        id: a.id, expectedRev: a.rev, section: 'done', timestamp: '12-15 10:00', title: 'Dup', detail: 'body', note: 'note A'
      })
      const synced = await ctrl.notifyAgent({ instruction: '', clearPendingChanges: true })
      assert.ok(synced.ok)
      const body = calls[0][calls[0].indexOf('--body') + 1]
      assert.ok(body.includes('note A'))
      assert.ok(body.includes('note B'))
    } finally {
      cleanup()
    }
  }
  // 场景 2：给第二条 B 写备注，删除第一条 A 使 B 移至基础 ID，随后清空 B 备注，已撤回的 note B 不应发送。
  {
    const { ctrl, file, calls, cleanup } = createHandoffFixture('en')
    try {
      writeFileSync(file, '## Todo\n- [ ] `[12-15 10:00]` **Dup**: body\n- [ ] `[12-15 10:00]` **Dup**: body\n')
      const [a, b] = (await ctrl.handleLoad()).items
      await ctrl.handleUpsert({
        id: b.id, expectedRev: b.rev, section: 'todo', timestamp: '12-15 10:00', title: 'Dup', detail: 'body', note: 'retract B'
      })
      await ctrl.handleDelete({ id: a.id, expectedRev: a.rev })
      const [shiftedB] = (await ctrl.handleLoad()).items
      assert.equal(shiftedB.id, a.id)
      await ctrl.handleUpsert({
        id: shiftedB.id, expectedRev: shiftedB.rev, section: 'todo', timestamp: '12-15 10:00', title: 'Dup', detail: 'body', note: ''
      })
      const synced = await ctrl.notifyAgent({ instruction: '', clearPendingChanges: true })
      assert.ok(synced.ok)
      const body = calls[0][calls[0].indexOf('--body') + 1]
      assert.ok(body.includes('note: —'))
      assert.ok(!body.includes('retract B'))
    } finally {
      cleanup()
    }
  }
})

test('renaming a prepended duplicate out of a seed group rescues the displaced sibling chat', async () => {
  const { ctrl, file, storageMap, cleanup } = createHandoffFixture('en')
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  const u1 = 'https://example.org/repo/issues/401'
  const u2 = 'https://example.org/repo/issues/402'
  const u3 = 'https://example.org/repo/issues/403'
  const row = (url: string) => `- [ ] \`[12-15 10:00]\` **Review**: start\n  > [Issue](${url})\n`
  try {
    writeFileSync(file, '## Todo\n' + row(u1) + row(u2))
    const [one, two] = (await ctrl.handleLoad()).items
    assert.equal(two.id, one.id + '_2')
    storageMap.set(key, { items: { [two.id]: { bot: { chatId: 'chat-2', updatedAt: 2, primaryUrl: u2 } } } })
    writeFileSync(file, '## Todo\n' + row(u3) + row(u1) + row(u2))
    const [prepended] = (await ctrl.handleLoad({ force: true })).items
    const renamed = await ctrl.handleUpsert({
      id: prepended.id, expectedRev: prepended.rev, section: 'todo', timestamp: '12-15 10:00', title: 'Separate', detail: `start\n> [Issue](${u3})`
    })
    const bindings = (storageMap.get(key) as LedgerChatBindings).items
    assert.equal(bindings[one.id]?.bot, undefined)
    assert.equal(bindings[two.id]?.bot?.chatId, 'chat-2')
    assert.equal(bindings[two.id]?.bot?.primaryUrl, u2)
    assert.deepEqual(renamed.itemChats, { [two.id]: { bot: 'chat-2' } })
  } finally {
    cleanup()
  }
})

test('eleven consecutive write-then-timeout swaps keep seal receipts idempotent without inverting notes', async () => {
  const { ctrl, file, host, calls, cleanup } = createHandoffFixture('en')
  const pendingKey = 'pending:' + hashText(file).slice(0, 16)
  try {
    writeFileSync(file, '## Todo\n- [ ] `[12-15 10:00]` **Flip**: body\n- [ ] `[12-15 10:00]` **Flip**: body\n## Done\n')
    const [first, second] = (await ctrl.handleLoad()).items
    const e1 = await ctrl.handleUpsert({
      id: first.id, expectedRev: first.rev, section: 'todo', timestamp: '12-15 10:00', title: 'Flip', detail: 'body', note: 'secret A'
    })
    await ctrl.handleUpsert({
      id: second.id, expectedRev: second.rev, section: 'todo', timestamp: '12-15 10:00', title: 'Flip', detail: 'body', note: 'keep B'
    })
    const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
    const { set } = host.storage
    host.storage.set = async (k, v) => {
      await set(k, structuredClone(v))
      if (k === pendingKey) throw new Error('timeout after write')
    }
    let curId = e1.lastMutatedId!
    let curRev = e1.lastMutatedRev!
    for (let i = 0; i < 11; i++) {
      const moved = await ctrl.callAgentTool('agent_todos_set_status', {
        ledgerId, requestId: 'flip-' + i, id: curId, expectedRev: curRev, section: i % 2 === 0 ? 'done' : 'todo'
      })
      assert.ok(moved.ok)
      curId = moved.id as string
      curRev = moved.rev as string
    }
    host.storage.set = set
    // 第 11 次（奇数次）后原第一条 A 位于 Done（_2），清空 A 的备注必须抑制 secret A 且保留 keep B。
    await ctrl.handleUpsert({
      id: curId, expectedRev: curRev, section: 'done', timestamp: '12-15 10:00', title: 'Flip', detail: 'body', note: ''
    })
    const synced = await ctrl.notifyAgent({ instruction: '', clearPendingChanges: true })
    assert.ok(synced.ok)
    const body = calls[0][calls[0].indexOf('--body') + 1]
    assert.ok(!body.includes('secret A'))
    assert.ok(body.includes('keep B'))
  } finally {
    cleanup()
  }
})

test('full pending seal queue refuses further ID mutations until pending storage recovers without dropping early renames', async () => {
  const { ctrl, file, host, calls, cleanup } = createHandoffFixture('en')
  const pendingKey = 'pending:' + hashText(file).slice(0, 16)
  try {
    const a = await ctrl.handleUpsert({ title: 'Chain 0', section: 'todo', note: 'retract me' })
    const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
    const { get } = host.storage
    host.storage.get = async (k) => {
      if (k === pendingKey) throw new Error('pending storage offline')
      return get(k)
    }
    let curId = a.lastMutatedId!
    let curRev = a.lastMutatedRev!
    for (let i = 1; i <= 20; i++) {
      const res = await ctrl.callAgentTool('agent_todos_update', {
        ledgerId, requestId: 'rn-' + i, id: curId, expectedRev: curRev, patch: { title: 'Chain ' + i }
      })
      assert.ok(res.ok)
      curId = res.id as string
      curRev = res.rev as string
    }
    // 队列已达 20 项上限且存储仍离线时，拒绝第 21 次改名而非静默丢弃第 1 项映射。
    const blocked = await ctrl.callAgentTool('agent_todos_update', {
      ledgerId, requestId: 'rn-21', id: curId, expectedRev: curRev, patch: { title: 'Chain 21' }
    })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.code, 'WRITE_CONFLICT')
    assert.match(String(blocked.message ?? ''), /seal queue full/)
    host.storage.get = get
    // 存储恢复后第 21 次改名自动冲刷前 20 条映射并成功，清空最终任务备注仍能撤回最初的备注。
    const recovered = await ctrl.callAgentTool('agent_todos_update', {
      ledgerId, requestId: 'rn-21-ok', id: curId, expectedRev: curRev, patch: { title: 'Chain 21' }
    })
    assert.ok(recovered.ok)
    await ctrl.handleUpsert({
      id: recovered.id as string, expectedRev: recovered.rev as string, section: 'todo', title: 'Chain 21', note: ''
    })
    const synced = await ctrl.notifyAgent({ instruction: '', clearPendingChanges: true })
    assert.ok(synced.ok)
    const body = calls[0][calls[0].indexOf('--body') + 1]
    assert.ok(body.includes('note: —'))
    assert.ok(!body.includes('retract me'))
  } finally {
    cleanup()
  }
})

test('re-inserting a same-seed item after external deletion never leaks deleted sibling chat from another bot', async () => {
  const { ctrl, file, storageMap, cleanup } = createHandoffFixture('en')
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  const u1 = 'https://example.org/repo/issues/501'
  const u2 = 'https://example.org/repo/issues/502'
  const u3 = 'https://example.org/repo/issues/503'
  const row = (url: string) => `- [ ] \`[12-15 10:00]\` **Review**: start\n  > [Issue](${url})\n`
  try {
    writeFileSync(file, '## Todo\n' + row(u1) + row(u2))
    const [a, b] = (await ctrl.handleLoad()).items
    assert.equal(b.id, a.id + '_2')
    storageMap.set(key, {
      items: {
        [a.id]: { botA: { chatId: 'chat-a', updatedAt: 10, primaryUrl: u1 } },
        [b.id]: { botB: { chatId: 'chat-b', updatedAt: 5, primaryUrl: u2 } }
      }
    })
    writeFileSync(file, '## Todo\n' + row(u2))
    await ctrl.handleLoad({ force: true })
    const inserted = await ctrl.handleUpsert({
      section: 'todo', timestamp: '12-15 10:00', title: 'Review', detail: `start\n> [Issue](${u3})`
    })
    const bindings = (storageMap.get(key) as LedgerChatBindings).items
    assert.equal(bindings[a.id], undefined)
    assert.deepEqual(Object.keys(bindings[b.id] ?? {}), ['botB'])
    assert.equal(bindings[b.id]?.botB?.chatId, 'chat-b')
    assert.deepEqual(inserted.itemChats, { [b.id]: { botB: 'chat-b' } })
  } finally {
    cleanup()
  }
})

test('older pre-swap sibling edits never overwrite a migrated tip when a second MCP rename runs', async () => {
  const { ctrl, file, calls, cleanup } = createHandoffFixture('en')
  try {
    writeFileSync(file, '## Todo\n- [ ] `[12-15 10:00]` **Pair**: body\n- [ ] `[12-15 10:00]` **Pair**: body\n## Done\n')
    const [a, b] = (await ctrl.handleLoad()).items
    const ea = await ctrl.handleUpsert({
      id: a.id, expectedRev: a.rev, section: 'todo', timestamp: '12-15 10:00', title: 'Pair', detail: 'body', note: 'secret A'
    })
    const eb1 = await ctrl.handleUpsert({
      id: b.id, expectedRev: b.rev, section: 'todo', timestamp: '12-15 10:00', title: 'Pair', detail: 'body\nline 1', note: ''
    })
    const eb2 = await ctrl.handleUpsert({
      id: eb1.lastMutatedId!, expectedRev: eb1.lastMutatedRev, section: 'todo', timestamp: '12-15 10:00', title: 'Pair', detail: 'body\nline 2', note: ''
    })
    const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
    // MCP 1 完成 A 触发 A <-> B 互换，MCP 2 将 B 改名使 A 回到基础 ID。
    const doneA = await ctrl.callAgentTool('agent_todos_set_status', {
      ledgerId, requestId: 'done-a', id: ea.lastMutatedId, expectedRev: ea.lastMutatedRev, section: 'done'
    })
    assert.ok(doneA.ok)
    const renamedB = await ctrl.callAgentTool('agent_todos_update', {
      ledgerId, requestId: 'rn-b', id: a.id, expectedRev: eb2.lastMutatedRev, patch: { title: 'Separate B' }
    })
    assert.ok(renamedB.ok)
    const latestA = (await ctrl.handleLoad()).items.find((i) => i.title === 'Pair')!
    assert.equal(latestA.id, a.id)
    await ctrl.handleUpsert({
      id: latestA.id, expectedRev: latestA.rev, section: 'done', timestamp: '12-15 10:00', title: 'Pair', detail: 'body', note: ''
    })
    const synced = await ctrl.notifyAgent({ instruction: '', clearPendingChanges: true })
    assert.ok(synced.ok)
    const body = calls[0][calls[0].indexOf('--body') + 1]
    assert.ok(!body.includes('secret A'))
  } finally {
    cleanup()
  }
})

test('compacting an interleaved broken-chain rename still suppresses the original note when cleared later', async () => {
  const { ctrl, calls, cleanup } = createHandoffFixture('en')
  try {
    const a = await ctrl.handleUpsert({ title: 'Orig A', section: 'todo', note: 'draft A' })
    const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
    const moved = await ctrl.callAgentTool('agent_todos_set_status', {
      ledgerId, requestId: 'mv-orig', id: a.lastMutatedId, expectedRev: a.lastMutatedRev, section: 'urgent'
    })
    assert.ok(moved.ok)
    const temp = await ctrl.handleUpsert({
      id: moved.id as string, expectedRev: moved.rev as string, section: 'urgent', title: 'Temp A', note: 'draft A'
    })
    await ctrl.handleUpsert({ title: 'Other X', section: 'todo' })
    const fin = await ctrl.handleUpsert({
      id: temp.lastMutatedId!, expectedRev: temp.lastMutatedRev, section: 'urgent', title: 'Final A', note: 'draft A'
    })
    for (let i = 0; i < 21; i++) {
      await ctrl.handleUpsert({ title: 'Pad ' + i, section: 'todo' })
    }
    await ctrl.handleUpsert({
      id: fin.lastMutatedId!, expectedRev: fin.lastMutatedRev, section: 'urgent', title: 'Final A', note: ''
    })
    const synced = await ctrl.notifyAgent({ instruction: '', clearPendingChanges: true })
    assert.ok(synced.ok)
    const body = calls[0][calls[0].indexOf('--body') + 1]
    assert.ok(body.includes('Final A'))
    assert.ok(body.includes('note: —'))
    assert.ok(!body.includes('draft A'))
  } finally {
    cleanup()
  }
})

test('ordinary rename preserves a live task direct chat even after externally adopting a deleted task link', async () => {
  const { ctrl, file, storageMap, cleanup } = createHandoffFixture('en')
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  const uA = 'https://example.org/repo/issues/601'
  const uZ = 'https://example.org/repo/issues/602'
  try {
    writeFileSync(file, `## Todo\n- [ ] **Task A**: body\n  > [A](${uA})\n- [ ] **Task Z**: body\n  > [Z](${uZ})\n`)
    const [a, z] = (await ctrl.handleLoad()).items
    storageMap.set(key, {
      items: {
        [a.id]: { bot: { chatId: 'chat-A', updatedAt: 1, primaryUrl: uA } },
        [z.id]: { bot: { chatId: 'chat-Z', updatedAt: 2, primaryUrl: uZ } }
      }
    })
    writeFileSync(file, `## Todo\n- [ ] **Task A**: body\n  > [Z](${uZ})\n`)
    const [reloadedA] = (await ctrl.handleLoad({ force: true })).items
    assert.equal(reloadedA.id, a.id)
    const renamed = await ctrl.handleUpsert({
      id: reloadedA.id, expectedRev: reloadedA.rev, section: 'todo', title: 'Task A Renamed', detail: `body\n> [Z](${uZ})`
    })
    const bindings = (storageMap.get(key) as LedgerChatBindings).items
    assert.equal(bindings[renamed.lastMutatedId!]?.bot?.chatId, 'chat-A')
    assert.equal(bindings[renamed.lastMutatedId!]?.bot?.primaryUrl, uZ)
    assert.deepEqual(renamed.itemChats, { [renamed.lastMutatedId!]: { bot: 'chat-A' } })
  } finally {
    cleanup()
  }
})

test('compacting an adjacent cross-epoch merge isolates its old previousItemId from a task MCP renamed into that ID', async () => {
  const { ctrl, calls, cleanup } = createHandoffFixture('en')
  try {
    for (let i = 0; i < 22; i++) await ctrl.handleUpsert({ title: 'Fill ' + i, section: 'todo' })
    const a = await ctrl.handleUpsert({ title: 'Task A', timestamp: '12-15 10:00', section: 'todo', note: 'secret A' })
    const b = await ctrl.handleUpsert({ title: 'Task B', timestamp: '12-15 10:00', section: 'todo' })
    const c = await ctrl.handleUpsert({
      id: b.lastMutatedId!, expectedRev: b.lastMutatedRev, title: 'Task C', timestamp: '12-15 10:00', section: 'todo'
    })
    const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
    // MCP 将 A 改名为 Task B（复用 B 的旧 ID，触发纪元推进）。
    const mcpMoved = await ctrl.callAgentTool('agent_todos_update', {
      ledgerId, requestId: 'a-to-b', id: a.lastMutatedId, expectedRev: a.lastMutatedRev, patch: { title: 'Task B' }
    })
    assert.ok(mcpMoved.ok)
    assert.equal(mcpMoved.id, b.lastMutatedId)
    // 面板移动 C（与上一条 B->C 相邻但跨纪元，触发 25 条压缩），再清空新 B 的备注。
    await ctrl.handleMove({ id: c.lastMutatedId!, expectedRev: c.lastMutatedRev, section: 'urgent' })
    await ctrl.handleUpsert({
      id: mcpMoved.id as string, expectedRev: mcpMoved.rev as string,
      title: 'Task B', timestamp: '12-15 10:00', section: 'todo', note: ''
    })
    const synced = await ctrl.notifyAgent({ instruction: '', clearPendingChanges: true })
    assert.ok(synced.ok)
    const body = calls[0][calls[0].indexOf('--body') + 1]
    assert.ok(body.includes('note: —'))
    assert.ok(!body.includes('secret A'))
  } finally {
    cleanup()
  }
})

test('compacting a same-seed swap preserves both sibling notes when carriedNoteId detaches the moved source', async () => {
  const { ctrl, file, calls, cleanup } = createHandoffFixture('en')
  try {
    writeFileSync(file, '## Urgent\n## Todo\n- [ ] `[12-15 10:00]` **Twin**: body\n- [ ] `[12-15 10:00]` **Twin**: body\n## Done\n')
    for (let i = 0; i < 21; i++) await ctrl.handleUpsert({ title: 'Pad ' + i, section: 'todo' })
    const [first, second] = (await ctrl.handleLoad()).items.filter((i) => i.title === 'Twin')
    const e1 = await ctrl.handleUpsert({
      id: first.id, expectedRev: first.rev, section: 'todo', timestamp: '12-15 10:00', title: 'Twin', detail: 'body', note: 'keep first'
    })
    const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
    const mcpSameId = await ctrl.callAgentTool('agent_todos_set_status', {
      ledgerId, requestId: 'same-id', id: e1.lastMutatedId, expectedRev: e1.lastMutatedRev, section: 'urgent'
    })
    assert.ok(mcpSameId.ok)
    assert.equal(mcpSameId.id, first.id)
    // 面板完成第一条导致两项 ID 互换（无非目标待同步记录），再给现位于 first.id 的第二条写备注，再改第一条非备注字段触发压缩。
    const doneFirst = await ctrl.handleToggle({ id: mcpSameId.id as string, expectedRev: mcpSameId.rev as string, checked: true })
    assert.equal(doneFirst.lastMutatedId, second.id)
    const curSecond = doneFirst.items.find((i) => i.id === first.id)!
    await ctrl.handleUpsert({
      id: curSecond.id, expectedRev: curSecond.rev, section: 'todo', timestamp: '12-15 10:00', title: 'Twin', detail: 'body', note: 'keep second'
    })
    await ctrl.handleUpsert({
      id: doneFirst.lastMutatedId!, expectedRev: doneFirst.lastMutatedRev, section: 'done',
      timestamp: '12-15 10:00', title: 'Twin', detail: 'body\nextra', note: 'keep first'
    })
    const synced = await ctrl.notifyAgent({ instruction: '', clearPendingChanges: true })
    assert.ok(synced.ok)
    const body = calls[0][calls[0].indexOf('--body') + 1]
    assert.ok(body.includes('keep first'))
    assert.ok(body.includes('keep second'))
  } finally {
    cleanup()
  }
})

test('same-seed shift preserves a verified target binding over an unproven linkless source chat', async () => {
  const { ctrl, file, storageMap, cleanup } = createHandoffFixture('en')
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  const u2 = 'https://example.org/repo/issues/702'
  const u3 = 'https://example.org/repo/issues/703'
  try {
    writeFileSync(file, `## Todo\n- [ ] \`[12-15 10:00]\` **Review**: start\n- [ ] \`[12-15 10:00]\` **Review**: start\n  > [Issue](${u2})\n`)
    const [a, b] = (await ctrl.handleLoad()).items
    assert.equal(b.id, a.id + '_2')
    storageMap.set(key, {
      items: {
        [a.id]: { bot: { chatId: 'chat-A', updatedAt: 10 } },
        [b.id]: { bot: { chatId: 'chat-B', updatedAt: 5, primaryUrl: u2 } }
      }
    })
    writeFileSync(file, `## Todo\n- [ ] \`[12-15 10:00]\` **Review**: start\n  > [Issue](${u2})\n`)
    await ctrl.handleLoad({ force: true })
    const inserted = await ctrl.handleUpsert({
      section: 'todo', timestamp: '12-15 10:00', title: 'Review', detail: `start\n> [Issue](${u3})`
    })
    const bindings = (storageMap.get(key) as LedgerChatBindings).items
    assert.equal(bindings[b.id]?.bot?.chatId, 'chat-B')
    assert.equal(bindings[b.id]?.bot?.primaryUrl, u2)
    assert.equal(bindings[a.id], undefined)
    assert.deepEqual(inserted.itemChats, { [b.id]: { bot: 'chat-B' } })
  } finally {
    cleanup()
  }
})

test('deleting a task added in v0.7.1 without afterRev cancels the legacy add without leaking its note', () => {
  const service = createBotService(async () => { throw new Error() })
  const legacyAdd = {
    id: 'leg-1', at: '12-21 10:00', summary: '+ Temp', itemId: 'td_legacy', kind: 'add' as const,
    section: 'todo' as const, title: 'Temp', notePreview: 'legacy secret'
  }
  const v072Delete = {
    id: 'del-2', at: '12-21 10:05', summary: '- Temp', itemId: 'td_legacy', previousItemId: 'td_legacy',
    previousRev: 'rev_after_upgrade', kind: 'delete' as const, section: 'todo' as const, title: 'Temp'
  }
  assert.deepEqual(coalesceChanges([legacyAdd, v072Delete]), [])
  const sealedLegacy = { ...legacyAdd, afterRev: '' }
  assert.equal(coalesceChanges([sealedLegacy, v072Delete]).length, 2)
  const digest = service.buildBatchSyncMessage([legacyAdd, v072Delete], 'file', '', false)
  assert.equal(digest.editCount, 0)
  assert.ok(!digest.body.includes('legacy secret'))
})

test('same-seed shift excludes an unproven linkless chat from another bot when the target has a verified link binding', async () => {
  const { ctrl, file, storageMap, cleanup } = createHandoffFixture('en')
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  const u2 = 'https://example.org/repo/issues/802'
  const u3 = 'https://example.org/repo/issues/803'
  try {
    writeFileSync(file, `## Todo\n- [ ] \`[12-15 10:00]\` **Review**: start\n- [ ] \`[12-15 10:00]\` **Review**: start\n  > [Issue](${u2})\n`)
    const [a, b] = (await ctrl.handleLoad()).items
    assert.equal(b.id, a.id + '_2')
    storageMap.set(key, {
      items: {
        [a.id]: { botA: { chatId: 'chat-A', updatedAt: 20 } },
        [b.id]: { botB: { chatId: 'chat-B', updatedAt: 5, primaryUrl: u2 } }
      }
    })
    writeFileSync(file, `## Todo\n- [ ] \`[12-15 10:00]\` **Review**: start\n  > [Issue](${u2})\n`)
    await ctrl.handleLoad({ force: true })
    const inserted = await ctrl.handleUpsert({
      section: 'todo', timestamp: '12-15 10:00', title: 'Review', detail: `start\n> [Issue](${u3})`
    })
    const bindings = (storageMap.get(key) as LedgerChatBindings).items
    assert.equal(bindings[a.id], undefined)
    assert.deepEqual(Object.keys(bindings[b.id] ?? {}), ['botB'])
    assert.equal(bindings[b.id]?.botB?.chatId, 'chat-B')
    assert.deepEqual(inserted.itemChats, { [b.id]: { botB: 'chat-B' } })
  } finally {
    cleanup()
  }
})

test('same-seed shift preserves a linkless target chat instead of overwriting it with a mismatched source chat', async () => {
  for (const [botA, botB] of [['bot', 'bot'], ['botA', 'botB']] as const) {
    const { ctrl, file, storageMap, cleanup } = createHandoffFixture('en')
    const key = 'dispatchChats:' + hashText(file).slice(0, 16)
    const u1 = 'https://example.org/repo/issues/901'
    try {
      writeFileSync(file, `## Todo\n- [ ] \`[12-15 10:00]\` **Review**: start\n  > [Issue](${u1})\n- [ ] \`[12-15 10:00]\` **Review**: start\n`)
      const [a, b] = (await ctrl.handleLoad()).items
      assert.equal(b.id, a.id + '_2')
      storageMap.set(key, {
        items: {
          [a.id]: { [botA]: { chatId: 'chat-A', updatedAt: 20, primaryUrl: u1 } },
          [b.id]: { [botB]: { chatId: 'chat-B', updatedAt: 5 } }
        }
      })
      writeFileSync(file, '## Todo\n- [ ] `[12-15 10:00]` **Review**: start\n')
      await ctrl.handleLoad({ force: true })
      const inserted = await ctrl.handleUpsert({
        section: 'todo', timestamp: '12-15 10:00', title: 'Review', detail: 'start'
      })
      const bindings = (storageMap.get(key) as LedgerChatBindings).items
      assert.equal(bindings[a.id], undefined)
      assert.deepEqual(Object.keys(bindings[b.id] ?? {}), [botB])
      assert.equal(bindings[b.id]?.[botB]?.chatId, 'chat-B')
      assert.deepEqual(inserted.itemChats, { [b.id]: { [botB]: 'chat-B' } })
    } finally {
      cleanup()
    }
  }
})

test('deleting a task across a broken revision chain strips its earlier unsent note from the batch digest', async () => {
  const { ctrl, calls, cleanup } = createHandoffFixture('en')
  try {
    const added = await ctrl.handleUpsert({ title: 'Ephemeral', section: 'todo', note: 'DRAFT SECRET' })
    const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
    const moved = await ctrl.callAgentTool('agent_todos_set_status', {
      ledgerId, requestId: 'mv-del', id: added.lastMutatedId, expectedRev: added.lastMutatedRev, section: 'urgent'
    })
    assert.ok(moved.ok)
    await ctrl.handleDelete({ id: moved.id as string, expectedRev: moved.rev as string })
    const synced = await ctrl.notifyAgent({ instruction: '', clearPendingChanges: true })
    assert.ok(synced.ok)
    const body = calls[0][calls[0].indexOf('--body') + 1]
    assert.ok(body.includes('Deleted'))
    assert.ok(!body.includes('DRAFT SECRET'))
  } finally {
    cleanup()
  }
})

test('explicit agentAccess=off still succeeds when the active ledger path cannot be resolved on disk', async () => {
  const { ctrl, file, host, cleanup } = createHandoffFixture('en')
  try {
    writeFileSync(file, 'not a directory')
    await host.settings.set('todoFilePath', join(file, 'TODO.md'))
    await host.settings.set('agentAccess', 'read-write')
    await ctrl.onSettingsChangedExternal()
    const res = await ctrl.handleSaveSettings({ agentAccess: 'off' })
    assert.equal(res.conflict, undefined)
    assert.equal(await host.settings.get('agentAccess'), 'off')
    assert.equal(res.config.agentAccess, 'off')
  } finally {
    cleanup()
  }
})

test('deleting an earlier duplicate never lets a linkless survivor inherit an externally deleted middle sibling chat', async () => {
  const { ctrl, file, storageMap, cleanup } = createHandoffFixture('en')
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  const uA = 'https://example.org/repo/issues/950'
  try {
    writeFileSync(
      file,
      `## Todo\n- [ ] \`[12-15 10:00]\` **Dup**: body\n- [ ] \`[12-15 10:00]\` **Dup**: body\n  > [A](${uA})\n- [ ] \`[12-15 10:00]\` **Dup**: body\n`
    )
    const [x, a] = (await ctrl.handleLoad()).items
    assert.equal(a.id, x.id + '_2')
    storageMap.set(key, { items: { [a.id]: { bot: { chatId: 'chat-A', itemNumbers: [42], updatedAt: 10, primaryUrl: uA } } } })
    writeFileSync(file, '## Todo\n- [ ] `[12-15 10:00]` **Dup**: body\n- [ ] `[12-15 10:00]` **Dup**: body\n')
    const [xReloaded] = (await ctrl.handleLoad({ force: true })).items
    const deleted = await ctrl.handleDelete({ id: xReloaded.id, expectedRev: xReloaded.rev })
    const bindings = (storageMap.get(key) as LedgerChatBindings).items
    assert.deepEqual(bindings, {})
    assert.equal(deleted.itemChats, undefined)
  } finally {
    cleanup()
  }
})

test('coalesceChanges remaps carriedNoteId when the original note record later merges after in-flight lock release', () => {
  const service = createBotService(async () => { throw new Error() })
  const e1 = {
    id: 'e1', at: '12-21 10:00', summary: '+ A', itemId: 'td_A', afterRev: 'r1',
    kind: 'add' as const, section: 'todo' as const, title: 'Task A', notePreview: 'DRAFT'
  }
  const e2 = {
    id: 'e2', at: '12-21 10:01', summary: '~ A', itemId: 'td_A', previousItemId: 'td_A',
    previousRev: 'r1', afterRev: 'r2', kind: 'update' as const, section: 'todo' as const, title: 'Task A'
  }
  const e3 = {
    id: 'e3', at: '12-21 10:02', summary: '~ A', itemId: 'td_A', previousItemId: 'td_A',
    previousRev: 'r2', afterRev: 'r3', kind: 'update' as const, section: 'urgent' as const, title: 'Task A'
  }
  const eB = {
    id: 'eB', at: '12-21 10:03', summary: '+ B', itemId: 'td_B', afterRev: 'rb',
    kind: 'add' as const, section: 'todo' as const, title: 'Task B'
  }
  const e4 = {
    id: 'e4', at: '12-21 10:04', summary: '~ A', itemId: 'td_A', previousItemId: 'td_A',
    previousRev: 'r3', afterRev: 'r4', kind: 'update' as const, section: 'doing' as const, title: 'Task A'
  }
  // e1、e2 正在发送时压缩：e3+e4 合并生成指向 e1 的 carriedNoteId。
  const compacted = coalesceChanges([e1, e2, e3, eB, e4], new Set(['e1', 'e2']))
  assert.equal(compacted.at(-1)?.carriedNoteId, 'e1')
  // 发送失败释放锁后，用户清空 A 备注：e1 合并进 e2，carriedNoteId 必须自动重定向到 e2 并剥离 DRAFT。
  const clearNote = {
    id: 'e5', at: '12-21 10:05', summary: '~ A', itemId: 'td_A', previousItemId: 'td_A',
    previousRev: 'r4', afterRev: 'r5', kind: 'update' as const, section: 'doing' as const, title: 'Task A', notePreview: ''
  }
  const digest = service.buildBatchSyncMessage([...compacted, clearNote], 'file', '', false)
  assert.ok(digest.body.includes('note: —'))
  assert.ok(!digest.body.includes('DRAFT'))
})

test('saving defaultBot alongside language still reports conflict if ledger switches while writing language', async () => {
  const { ctrl, file, host, cleanup } = createHandoffFixture('en')
  try {
    await ctrl.handleLoad()
    const { set } = host.settings
    host.settings.set = async (k, v) => {
      await set(k, v)
      if (k === 'language') await set('todoFilePath', file + '.b')
    }
    const res = await ctrl.handleSaveSettings({ expectedFilePath: file, defaultBot: 'bot-a', language: 'zh-CN' })
    assert.match(res.conflict ?? '', /file changed|台账路径已切换/)
    assert.equal(res.filePath, file + '.b')
    assert.equal((await ctrl.callAgentTool('agent_todos_list', {})).ok, true)
  } finally {
    cleanup()
  }
})

test('deleting a middle duplicate never reassigns a shifted sibling chat to an unmoved sibling after external link swap', async () => {
  const { ctrl, file, storageMap, cleanup } = createHandoffFixture('en')
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  const uA = 'https://example.org/repo/issues/960'
  const uB = 'https://example.org/repo/issues/961'
  const row = (url?: string) => `- [ ] \`[12-15 10:00]\` **Dup**: body\n${url ? `  > [Issue](${url})\n` : ''}`
  try {
    writeFileSync(file, '## Todo\n' + row(uB) + row() + row(uA))
    const [b, c, a] = (await ctrl.handleLoad()).items
    assert.deepEqual([c.id, a.id], [b.id + '_2', b.id + '_3'])
    storageMap.set(key, { items: { [a.id]: { bot: { chatId: 'chat-A', itemNumbers: [42], updatedAt: 10, primaryUrl: uA } } } })
    // 外部交换 A 与 B 的链接后，从面板删除中间的 C：B 从未移动，绝不能接走 A 的会话和任务编号。
    writeFileSync(file, '## Todo\n' + row(uA) + row() + row(uB))
    const [, cReloaded] = (await ctrl.handleLoad({ force: true })).items
    const deleted = await ctrl.handleDelete({ id: cReloaded.id, expectedRev: cReloaded.rev })
    const bindings = (storageMap.get(key) as LedgerChatBindings).items
    assert.equal(bindings[b.id], undefined)
    assert.equal(deleted.itemChats, undefined)
  } finally {
    cleanup()
  }
})

test('deleting an externally prepended duplicate never strips the surviving original task pending note', async () => {
  const { ctrl, file, calls, cleanup } = createHandoffFixture('en')
  try {
    writeFileSync(file, '## Todo\n- [ ] `[12-15 10:00]` **Dup**: body\n  > orig detail\n')
    const [a] = (await ctrl.handleLoad()).items
    await ctrl.handleUpsert({
      id: a.id, expectedRev: a.rev, section: 'todo', timestamp: '12-15 10:00', title: 'Dup',
      detail: a.detail, note: 'keep orig A'
    })
    await ctrl.handleUpsert({ title: 'Other Task', section: 'todo' })
    // 外部在 A 前插入同种子但续行不同的 B，使 A 顺移到 _2；随后面板删除 B，A 恢复原 ID 且原备注必须保留在同步摘要中。
    writeFileSync(
      file,
      '## Todo\n- [ ] `[12-15 10:00]` **Dup**: body\n  > prepended B\n- [ ] `[12-15 10:00]` **Dup**: body\n  > orig detail\n  - 📝 Note: keep orig A\n- [ ] **Other Task**\n'
    )
    const [prependedB] = (await ctrl.handleLoad({ force: true })).items
    assert.equal(prependedB.id, a.id)
    await ctrl.handleDelete({ id: prependedB.id, expectedRev: prependedB.rev })
    const synced = await ctrl.notifyAgent({ instruction: '', clearPendingChanges: true })
    assert.ok(synced.ok)
    const body = calls[0][calls[0].indexOf('--body') + 1]
    assert.ok(body.includes('keep orig A'))
  } finally {
    cleanup()
  }
})

test('dispatch moveToDoing with unchanged ID seals revision chain so later delete strips the retracted note', async () => {
  const { ctrl, calls, cleanup } = createHandoffFixture('en')
  try {
    const added = await ctrl.handleUpsert({ title: 'Solo Task', section: 'todo', note: 'secret before move' })
    const moved = await ctrl.notifyAgent({
      targetBot: 'planner', itemId: added.lastMutatedId!, expectedItemRev: added.lastMutatedRev,
      instruction: 'run', moveToDoing: true
    })
    assert.ok(moved.ok)
    const doing = moved.board!.items.find((i) => i.title === 'Solo Task')!
    assert.equal(doing.id, added.lastMutatedId)
    assert.equal(doing.section, 'doing')
    await ctrl.handleDelete({ id: doing.id, expectedRev: doing.rev })
    const synced = await ctrl.notifyAgent({ instruction: '', clearPendingChanges: true })
    assert.ok(synced.ok)
    const body = calls.at(-1)![calls.at(-1)!.indexOf('--body') + 1]
    assert.ok(body.includes('Deleted'))
    assert.ok(!body.includes('secret before move'))
  } finally {
    cleanup()
  }
})

test('deleting an externally prepended duplicate keeps original task note ownership so clearing it suppresses the old note', async () => {
  const { ctrl, file, calls, cleanup } = createHandoffFixture('en')
  try {
    writeFileSync(file, '## Todo\n- [ ] `[12-15 10:00]` **Dup**: body\n  > orig detail\n')
    const [a] = (await ctrl.handleLoad()).items
    await ctrl.handleUpsert({
      id: a.id, expectedRev: a.rev, section: 'todo', timestamp: '12-15 10:00', title: 'Dup',
      detail: a.detail, note: 'retract orig A'
    })
    writeFileSync(
      file,
      '## Todo\n- [ ] `[12-15 10:00]` **Dup**: body\n  > prepended B\n- [ ] `[12-15 10:00]` **Dup**: body\n  > orig detail\n  - 📝 Note: retract orig A\n'
    )
    const [prependedB] = (await ctrl.handleLoad({ force: true })).items
    await ctrl.handleDelete({ id: prependedB.id, expectedRev: prependedB.rev })
    const [restoredA] = (await ctrl.handleLoad()).items
    assert.equal(restoredA.id, a.id)
    await ctrl.handleUpsert({
      id: restoredA.id, expectedRev: restoredA.rev, section: 'todo', timestamp: '12-15 10:00', title: 'Dup',
      detail: restoredA.detail, note: ''
    })
    const synced = await ctrl.notifyAgent({ instruction: '', clearPendingChanges: true })
    assert.ok(synced.ok)
    const body = calls[0][calls[0].indexOf('--body') + 1]
    assert.ok(body.includes('note: —'))
    assert.ok(!body.includes('retract orig A'))
  } finally {
    cleanup()
  }
})

test('deleting a task matched only via unique link alias prunes its deferred-prune migratedFrom chain', async () => {
  const { ctrl, file, host, storageMap, cleanup } = createHandoffFixture('en')
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  const u1 = 'https://example.org/repo/issues/970'
  const store = createDispatchChatStore(host)
  const row = (title: string) => `## Todo\n- [ ] **${title}** → [Issue](${u1})\n`
  try {
    writeFileSync(file, row('Task A'))
    const [a] = (await ctrl.handleLoad()).items
    storageMap.set(key, { items: { [a.id]: { bot: { chatId: 'chat-A', updatedAt: 1, primaryUrl: u1 } } } })
    writeFileSync(file, row('Task B'))
    const [b] = (await ctrl.handleLoad({ force: true })).items
    await store.setItemChat(file, b, 'bot', 'chat-B', {
      anchors: uniqueAnchors([b]), liveIds: new Set([b.id]), deferPrune: true
    })
    writeFileSync(file, row('Task C'))
    const [c] = (await ctrl.handleLoad({ force: true })).items
    assert.deepEqual((await ctrl.handleLoad()).itemChats, { [c.id]: { bot: 'chat-B' } })
    await ctrl.handleDelete({ id: c.id, expectedRev: c.rev })
    assert.deepEqual((storageMap.get(key) as LedgerChatBindings).items, {})
    const created = await ctrl.handleUpsert({
      section: 'todo', title: 'Brand New', attachmentLinks: [{ label: 'Issue', url: u1 }]
    })
    assert.equal(created.itemChats, undefined)
  } finally {
    cleanup()
  }
})

test('deleting a task whose detail was edited externally still strips its unsent note when no sibling reoccupies its ID', async () => {
  const { ctrl, file, calls, cleanup } = createHandoffFixture('en')
  try {
    const added = await ctrl.handleUpsert({ title: 'Solo Note', section: 'todo', detail: 'v1', note: 'EXT DRAFT' })
    writeFileSync(file, `## Todo\n- [ ] \`[${added.items[0].timestamp}]\` **Solo Note**: v1\n  > external detail line\n  - 📝 Note: EXT DRAFT\n`)
    const [reloaded] = (await ctrl.handleLoad({ force: true })).items
    assert.equal(reloaded.id, added.lastMutatedId)
    assert.notEqual(reloaded.rev, added.lastMutatedRev)
    await ctrl.handleDelete({ id: reloaded.id, expectedRev: reloaded.rev })
    const synced = await ctrl.notifyAgent({ instruction: '', clearPendingChanges: true })
    assert.ok(synced.ok)
    const body = calls[0][calls[0].indexOf('--body') + 1]
    assert.ok(body.includes('Deleted'))
    assert.ok(!body.includes('EXT DRAFT'))
  } finally {
    cleanup()
  }
})

test('same-seed shift refuses to overwrite an unproven linkless target orphan with an unproven linkless source chat', async () => {
  const { ctrl, file, storageMap, cleanup } = createHandoffFixture('en')
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  try {
    writeFileSync(
      file,
      '## Todo\n- [ ] `[12-15 10:00]` **Plain**: body\n  - 📝 Note: A\n- [ ] `[12-15 10:00]` **Plain**: body\n  - 📝 Note: B\n'
    )
    const [a, b] = (await ctrl.handleLoad()).items
    assert.equal(b.id, a.id + '_2')
    storageMap.set(key, {
      items: {
        [a.id]: { bot: { chatId: 'chat-A', updatedAt: 10 } },
        [b.id]: { bot: { chatId: 'chat-B', updatedAt: 5 } }
      }
    })
    writeFileSync(file, '## Todo\n- [ ] `[12-15 10:00]` **Plain**: body\n  - 📝 Note: B\n')
    await ctrl.handleLoad({ force: true })
    const inserted = await ctrl.handleUpsert({
      section: 'todo', timestamp: '12-15 10:00', title: 'Plain', detail: 'body', note: 'C'
    })
    const bindings = (storageMap.get(key) as LedgerChatBindings).items
    assert.equal(bindings[b.id]?.bot, undefined)
    assert.equal(inserted.itemChats, undefined)
  } finally {
    cleanup()
  }
})

test('section reorder of an externally prepended checked duplicate refuses to misbind the original chat onto the duplicate', async () => {
  const { ctrl, file, storageMap, cleanup } = createHandoffFixture('en')
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  const u1 = 'https://example.org/repo/issues/981'
  const u2 = 'https://example.org/repo/issues/982'
  try {
    writeFileSync(file, `## Todo\n- [ ] \`[12-15 10:00]\` **Dup**: start\n  > [i1](${u1})\n## Done\n`)
    const [a] = (await ctrl.handleLoad()).items
    storageMap.set(key, { items: { [a.id]: { bot: { chatId: 'chat-A', updatedAt: 10, primaryUrl: u1 } } } })
    // 外部在 Todo 顶部插入已勾选的同种子任务 B（含 u2），使 A 移到 _2；新增无关任务触发分区重排，B 进入 Done 时绝不能继承 A 的会话。
    writeFileSync(
      file,
      `## Todo\n- [x] \`[12-15 10:00]\` **Dup**: start\n  > [i2](${u2})\n- [ ] \`[12-15 10:00]\` **Dup**: start\n  > [i1](${u1})\n## Done\n`
    )
    await ctrl.handleLoad({ force: true })
    const added = await ctrl.handleUpsert({ section: 'todo', title: 'Unrelated' })
    const bindings = (storageMap.get(key) as LedgerChatBindings).items
    assert.equal(bindings[a.id + '_2']?.bot, undefined)
    assert.equal(added.itemChats?.[a.id + '_2'], undefined)
  } finally {
    cleanup()
  }
})

test('deleting an externally detail-edited duplicate whose ID is reoccupied by a different sibling still strips the deleted note', async () => {
  const { ctrl, file, calls, cleanup } = createHandoffFixture('en')
  try {
    writeFileSync(file, '## Todo\n- [ ] `[12-15 10:00]` **Dup**: body\n  > first\n- [ ] `[12-15 10:00]` **Dup**: body\n  > second\n')
    const [first] = (await ctrl.handleLoad()).items
    await ctrl.handleUpsert({
      id: first.id, expectedRev: first.rev, section: 'todo', timestamp: '12-15 10:00', title: 'Dup',
      detail: first.detail, note: 'secret-draft'
    })
    writeFileSync(
      file,
      '## Todo\n- [ ] `[12-15 10:00]` **Dup**: body\n  > first edited\n  - 📝 Note: secret-draft\n- [ ] `[12-15 10:00]` **Dup**: body\n  > second\n'
    )
    const [editedFirst] = (await ctrl.handleLoad({ force: true })).items
    await ctrl.handleDelete({ id: editedFirst.id, expectedRev: editedFirst.rev })
    const synced = await ctrl.notifyAgent({ instruction: '', clearPendingChanges: true })
    assert.ok(synced.ok)
    const body = calls[0][calls[0].indexOf('--body') + 1]
    assert.ok(body.includes('Deleted'))
    assert.ok(!body.includes('secret-draft'))
  } finally {
    cleanup()
  }
})

test('deleting an externally prepended duplicate preserves the surviving tip across a subsequent MCP rename before note clear', async () => {
  const { ctrl, file, calls, cleanup } = createHandoffFixture('en')
  try {
    writeFileSync(file, '## Todo\n- [ ] `[12-15 10:00]` **Dup**: body\n  > orig\n')
    const [a] = (await ctrl.handleLoad()).items
    await ctrl.handleUpsert({
      id: a.id, expectedRev: a.rev, section: 'todo', timestamp: '12-15 10:00', title: 'Dup',
      detail: a.detail, note: 'secret before mcp'
    })
    writeFileSync(
      file,
      '## Todo\n- [ ] `[12-15 10:00]` **Dup**: body\n  > inserted B\n- [ ] `[12-15 10:00]` **Dup**: body\n  > orig\n  - 📝 Note: secret before mcp\n'
    )
    const [b] = (await ctrl.handleLoad({ force: true })).items
    await ctrl.handleDelete({ id: b.id, expectedRev: b.rev })
    const [restoredA] = (await ctrl.handleLoad()).items
    const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
    const renamed = await ctrl.callAgentTool('agent_todos_update', {
      ledgerId, requestId: 'rn-after-del', id: restoredA.id, expectedRev: restoredA.rev, patch: { title: 'Renamed A' }
    })
    assert.ok(renamed.ok)
    await ctrl.handleUpsert({
      id: renamed.id as string, expectedRev: renamed.rev as string, section: 'todo', timestamp: '12-15 10:00',
      title: 'Renamed A', detail: restoredA.detail, note: ''
    })
    const synced = await ctrl.notifyAgent({ instruction: '', clearPendingChanges: true })
    assert.ok(synced.ok)
    const body = calls[0][calls[0].indexOf('--body') + 1]
    assert.ok(body.includes('note: —'))
    assert.ok(!body.includes('secret before mcp'))
  } finally {
    cleanup()
  }
})

test('pure same-seed swap after external link move between two bound siblings keeps each sibling on its own chat', async () => {
  const { ctrl, file, storageMap, cleanup } = createHandoffFixture('en')
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  const u1 = 'https://example.org/repo/issues/991'
  const u2 = 'https://example.org/repo/issues/992'
  try {
    writeFileSync(
      file,
      `## Todo\n- [ ] \`[12-15 10:00]\` **Same**: body\n  > [i1](${u1})\n- [ ] \`[12-15 10:00]\` **Same**: body\n  > [i2](${u2})\n## Done\n`
    )
    const [a, b] = (await ctrl.handleLoad()).items
    assert.equal(b.id, a.id + '_2')
    storageMap.set(key, {
      items: {
        [a.id]: { botA: { chatId: 'chat-A', updatedAt: 10, primaryUrl: u1 } },
        [b.id]: { botB: { chatId: 'chat-B', updatedAt: 5, primaryUrl: u2 } }
      }
    })
    // 外部仅把 A 的链接移到 B 的详情续行，再从面板完成 A 使两者互换 ID：各自绑定必须留在原任务上。
    writeFileSync(
      file,
      `## Todo\n- [ ] \`[12-15 10:00]\` **Same**: body\n- [ ] \`[12-15 10:00]\` **Same**: body\n  > [i2](${u2})\n  > [i1](${u1})\n## Done\n`
    )
    const [aReloaded] = (await ctrl.handleLoad({ force: true })).items
    const toggled = await ctrl.handleToggle({ id: aReloaded.id, expectedRev: aReloaded.rev, checked: true })
    const bindings = (storageMap.get(key) as LedgerChatBindings).items
    assert.deepEqual(Object.keys(bindings[a.id] ?? {}), ['botB'])
    assert.equal(bindings[a.id]?.botB?.chatId, 'chat-B')
    assert.equal(bindings[b.id]?.botA, undefined)
    assert.deepEqual(toggled.itemChats, { [a.id]: { botB: 'chat-B' } })
  } finally {
    cleanup()
  }
})

test('pure same-seed swap after external link move to an unbound sibling never transfers the chat to that sibling', async () => {
  const { ctrl, file, storageMap, cleanup } = createHandoffFixture('en')
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  const u1 = 'https://example.org/repo/issues/995'
  try {
    writeFileSync(
      file,
      `## Todo\n- [ ] \`[12-15 10:00]\` **Same**: body\n  > [i1](${u1})\n- [ ] \`[12-15 10:00]\` **Same**: body\n## Done\n`
    )
    const [a, b] = (await ctrl.handleLoad()).items
    assert.equal(b.id, a.id + '_2')
    storageMap.set(key, { items: { [a.id]: { bot: { chatId: 'chat-A', updatedAt: 10, primaryUrl: u1 } } } })
    writeFileSync(
      file,
      `## Todo\n- [ ] \`[12-15 10:00]\` **Same**: body\n- [ ] \`[12-15 10:00]\` **Same**: body\n  > [i1](${u1})\n## Done\n`
    )
    const [aReloaded] = (await ctrl.handleLoad({ force: true })).items
    const toggled = await ctrl.handleToggle({ id: aReloaded.id, expectedRev: aReloaded.rev, checked: true })
    const bindings = (storageMap.get(key) as LedgerChatBindings).items
    assert.equal(bindings[a.id]?.bot, undefined)
    assert.equal(bindings[b.id]?.bot, undefined)
    assert.equal(toggled.itemChats, undefined)
  } finally {
    cleanup()
  }
})

test('multiple carriedNoteId records for the same source let only the latest carrier register note ownership', () => {
  const service = createBotService(async () => { throw new Error() })
  const eA = {
    id: 'eA', at: '12-21 10:00', summary: '+ A', itemId: 'td_R', afterRev: '',
    kind: 'add' as const, section: 'todo' as const, title: 'Task A', notePreview: 'keep A'
  }
  const midCarrier = {
    id: 'm1', at: '12-21 10:01', summary: '~ A', itemId: 'td_R', previousRev: '', afterRev: '',
    carriedNoteId: 'eA', kind: 'update' as const, section: 'urgent' as const, title: 'Task A'
  }
  const latestCarrier = {
    id: 'm2', at: '12-21 10:02', summary: '~ A', itemId: 'td_R_2', previousRev: '', afterRev: 'rA2',
    carriedNoteId: 'eA', kind: 'update' as const, section: 'done' as const, title: 'Task A'
  }
  const clearB = {
    id: 'cB', at: '12-21 10:03', summary: '~ B', itemId: 'td_R', previousItemId: 'td_R', previousRev: 'rB1',
    afterRev: 'rB2', kind: 'update' as const, section: 'todo' as const, title: 'Task B', notePreview: ''
  }
  const digest = service.buildBatchSyncMessage([eA, midCarrier, latestCarrier, clearB], 'file', '', false, false, [
    { id: latestCarrier.itemId, note: eA.notePreview }
  ])
  assert.ok(digest.body.includes('keep A'))
  assert.ok(digest.body.includes('note: —'))
})

test('deleting the first of three same-seed items after an upward external link move never lets the upper sibling steal the lower sibling chat', async () => {
  const { ctrl, file, storageMap, cleanup } = createHandoffFixture('en')
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  const uB = 'https://example.org/repo/issues/997'
  try {
    writeFileSync(
      file,
      `## Todo\n- [ ] \`[12-15 10:00]\` **Dup**: body\n- [ ] \`[12-15 10:00]\` **Dup**: body\n- [ ] \`[12-15 10:00]\` **Dup**: body\n  > [B](${uB})\n`
    )
    const [c, a, b] = (await ctrl.handleLoad()).items
    assert.deepEqual([a.id, b.id], [c.id + '_2', c.id + '_3'])
    storageMap.set(key, { items: { [b.id]: { bot: { chatId: 'chat-B', itemNumbers: [12], updatedAt: 10, primaryUrl: uB } } } })
    // 外部把 B 的链接移到 A，随后从面板删除 C 使 A、B 都向上顺移：A 位于前序位置，绝不能继承原 B（_3）的会话。
    writeFileSync(
      file,
      `## Todo\n- [ ] \`[12-15 10:00]\` **Dup**: body\n- [ ] \`[12-15 10:00]\` **Dup**: body\n  > [B](${uB})\n- [ ] \`[12-15 10:00]\` **Dup**: body\n`
    )
    const [cReloaded] = (await ctrl.handleLoad({ force: true })).items
    const deleted = await ctrl.handleDelete({ id: cReloaded.id, expectedRev: cReloaded.rev })
    const bindings = (storageMap.get(key) as LedgerChatBindings).items
    assert.equal(bindings[c.id]?.bot, undefined)
    assert.equal(deleted.itemChats, undefined)
  } finally {
    cleanup()
  }
})

test('deleting an externally prepended duplicate after upgrading from v0.7.1 preserves the unversioned legacy add and note', () => {
  const service = createBotService(async () => { throw new Error() })
  const legacyAdd = {
    id: 'leg-1', at: '12-21 10:00', summary: '+ Dup', itemId: 'td_dup', kind: 'add' as const,
    section: 'todo' as const, title: 'Dup', notePreview: 'legacy orig note'
  }
  const other = {
    id: 'oth-2', at: '12-21 10:01', summary: '+ Other', itemId: 'td_other', afterRev: 'rO',
    kind: 'add' as const, section: 'todo' as const, title: 'Other'
  }
  const delPrepended = {
    id: 'del-3', at: '12-21 10:02', summary: '- Dup', itemId: 'td_dup', previousItemId: 'td_dup',
    previousRev: 'rev_prepended', reoccupiedRev: 'rev_orig', kind: 'delete' as const, section: 'todo' as const, title: 'Dup'
  }
  const compact = coalesceChanges([legacyAdd, other, delPrepended])
  assert.equal(compact.length, 3)
  assert.equal(compact[0].notePreview, 'legacy orig note')
  const digest = service.buildBatchSyncMessage([legacyAdd, other, delPrepended], 'file', '', false, false, [
    { id: legacyAdd.itemId, note: legacyAdd.notePreview }
  ])
  assert.ok(digest.body.includes('legacy orig note'))
})

test('deleting the first of three same-seed items after a downward external link move never lets the third sibling steal the first chat', async () => {
  const { ctrl, file, storageMap, cleanup } = createHandoffFixture('en')
  const key = 'dispatchChats:' + hashText(file).slice(0, 16)
  const uA = 'https://example.org/repo/issues/998'
  try {
    writeFileSync(
      file,
      `## Todo\n- [ ] \`[12-15 10:00]\` **Dup**: body\n  > [A](${uA})\n- [ ] \`[12-15 10:00]\` **Dup**: body\n- [ ] \`[12-15 10:00]\` **Dup**: body\n`
    )
    const [a, b] = (await ctrl.handleLoad()).items
    storageMap.set(key, { items: { [a.id]: { bot: { chatId: 'chat-A', updatedAt: 10, primaryUrl: uA } } } })
    // 外部把 A 的链接移到第三条 C，随后面板删除 A：C 顺移到 _2（并非回到 A 的基础键），绝不能继承 A 的会话。
    writeFileSync(
      file,
      `## Todo\n- [ ] \`[12-15 10:00]\` **Dup**: body\n- [ ] \`[12-15 10:00]\` **Dup**: body\n- [ ] \`[12-15 10:00]\` **Dup**: body\n  > [A](${uA})\n`
    )
    const [aReloaded] = (await ctrl.handleLoad({ force: true })).items
    const deleted = await ctrl.handleDelete({ id: aReloaded.id, expectedRev: aReloaded.rev })
    const bindings = (storageMap.get(key) as LedgerChatBindings).items
    assert.equal(bindings[b.id]?.bot, undefined)
    assert.equal(deleted.itemChats, undefined)
  } finally {
    cleanup()
  }
})

test('deleting an externally prepended duplicate verifies pre-commit rev before migrating sibling note ownership', async () => {
  const { ctrl, file, calls, cleanup } = createHandoffFixture('en')
  try {
    writeFileSync(file, '## Todo\n- [ ] `[12-15 10:00]` **Dup**: body\n  > A\n- [ ] `[12-15 10:00]` **Dup**: body\n  > B\n')
    const [a, b] = (await ctrl.handleLoad()).items
    assert.equal(b.id, a.id + '_2')
    await ctrl.handleUpsert({
      id: a.id, expectedRev: a.rev, section: 'todo', timestamp: '12-15 10:00', title: 'Dup', detail: a.detail, note: 'note A'
    })
    await ctrl.handleUpsert({
      id: b.id, expectedRev: b.rev, section: 'todo', timestamp: '12-15 10:00', title: 'Dup', detail: b.detail, note: 'retract B'
    })
    // 外部在顶部插入同种子任务 X，使 A 移到 _2、B 移到 _3；删除 X 后 A/B 恢复各自原 ID，清空 B 的备注必须抑制 retract B。
    writeFileSync(
      file,
      '## Todo\n- [ ] `[12-15 10:00]` **Dup**: body\n  > X\n- [ ] `[12-15 10:00]` **Dup**: body\n  > A\n  - 📝 Note: note A\n- [ ] `[12-15 10:00]` **Dup**: body\n  > B\n  - 📝 Note: retract B\n'
    )
    const [x] = (await ctrl.handleLoad({ force: true })).items
    await ctrl.handleDelete({ id: x.id, expectedRev: x.rev })
    const [, restoredB] = (await ctrl.handleLoad()).items
    assert.equal(restoredB.id, b.id)
    await ctrl.handleUpsert({
      id: restoredB.id, expectedRev: restoredB.rev, section: 'todo', timestamp: '12-15 10:00',
      title: 'Dup', detail: restoredB.detail, note: ''
    })
    const synced = await ctrl.notifyAgent({ instruction: '', clearPendingChanges: true })
    assert.ok(synced.ok)
    const body = calls[0][calls[0].indexOf('--body') + 1]
    assert.ok(body.includes('note A'))
    assert.ok(body.includes('note: —'))
    assert.ok(!body.includes('retract B'))
  } finally {
    cleanup()
  }
})

test('external removal cannot transfer a delete confirmation to a sibling with different sublines', async () => {
  const { file, ctrl, cleanup } = createHandoffFixture('en')
  try {
    const heading = '## 🟡 Todo\n'
    const first = '- [ ] **Review**\n  - team: Alpha\n'
    const second = '- [ ] **Review**\n  - team: Beta\n'
    writeFileSync(file, heading + first + second)
    const [a, b] = (await ctrl.handleLoad()).items
    assert.notEqual(a.rev, b.rev)
    writeFileSync(file, heading + second)
    const rejected = await ctrl.handleDelete({ id: a.id, expectedRev: a.rev, expectedFilePath: file })
    assert.ok(rejected.conflict)
    assert.equal(rejected.items[0].id, a.id)
    assert.equal(rejected.items[0].rev, b.rev)
    assert.equal(readFileSync(file, 'utf8'), heading + second)
  } finally {
    cleanup()
  }
})

test('banner sync and clear reject additions, retractions and cross-ledger snapshots without side effects', async () => {
  for (const retract of [true, false]) {
    const { ctrl, calls, file, cleanup, storageMap } = createHandoffFixture('zh-CN')
    try {
      const added = await ctrl.handleUpsert({ section: 'todo', title: 'Review', note: 'obsolete draft' })
      const stale = { expectedFilePath: file, pendingSnapshot: added.pendingChanges.map(({ id }) => ({ id })) }
      const latest = await ctrl.handleUpsert(retract
        ? { section: 'todo', title: 'Review', id: added.lastMutatedId, expectedRev: added.lastMutatedRev, note: '' }
        : { section: 'todo', title: 'Other' })
      const current = { expectedFilePath: file, pendingSnapshot: latest.pendingChanges.map(({ id }) => ({ id })) }
      assert.equal(current.pendingSnapshot.length, 2)
      const original = structuredClone(storageMap)
      for (const input of [stale, { ...current, expectedFilePath: file + '.other' }]) {
        const result = await ctrl.notifyAgent({ ...input, instruction: '', clearPendingChanges: true })
        assert.equal(result.ok, false)
        assert.match(result.message, /待同步内容已变化，请重新确认/)
        assert.deepEqual(result.board?.pendingChanges, latest.pendingChanges)
        const clear = await ctrl.handleClearPending(input)
        assert.match(clear.conflict ?? '', /待同步内容已变化，请重新确认/)
        assert.deepEqual(clear.pendingChanges, latest.pendingChanges)
      }
      assert.deepEqual(storageMap, original)
      assert.equal(calls.length, 0)
      if (retract) {
        const sent = await ctrl.notifyAgent({ ...current, instruction: '', clearPendingChanges: true })
        assert.ok(sent.ok)
        assert.equal(calls.length, 1)
        assert.ok(!calls[0].join(' ').includes('obsolete draft'))
        assert.deepEqual(sent.board?.pendingChanges, [])
      } else {
        assert.deepEqual((await ctrl.handleClearPending(current)).pendingChanges, [])
      }
    } finally {
      cleanup()
    }
  }
})

test('banner checks overflow generation and fails closed when storage cannot be read', async () => {
  const { ctrl, calls, file, cleanup, storageMap, host } = createHandoffFixture('en')
  try {
    const key = 'pending:' + hashText(file).slice(0, 16)
    const records = [{ id: 'a', at: '', summary: 'Review', overflow: true, overflowGeneration: 2 }]
    storageMap.set(key, records)
    await ctrl.handleLoad()
    const get = host.storage.get
    for (const fail of [false, true]) {
      host.storage.get = async (k) => {
        if (fail && k === key) throw new Error('unavailable')
        return get(k)
      }
      const input = { expectedFilePath: file, pendingSnapshot: [{ id: 'a', overflowGeneration: fail ? 2 : 1 }] }
      const result = await ctrl.notifyAgent({ ...input, instruction: '', clearPendingChanges: true })
      const clear = await ctrl.handleClearPending(input)
      const reason = fail ? /read failed/ : /Pending edits changed/
      assert.match(result.message, reason)
      assert.match(clear.conflict ?? '', reason)
      assert.equal(calls.length, 0)
      assert.deepEqual(storageMap.get(key), records)
    }
  } finally {
    cleanup()
  }
})

test('a banner overlapping a partial send cannot send or clear the rest, and late appends survive ACK', async () => {
  const { ctrl, calls, file, cleanup } = createHandoffFixture('en', async () => {
    const current = await ctrl.handleLoad()
    const snapshot = { expectedFilePath: file, pendingSnapshot: current.pendingChanges.map(({ id }) => ({ id })) }
    const other = await ctrl.notifyAgent({ ...snapshot, instruction: '', targetBot: 'reviewer', clearPendingChanges: true })
    assert.match(other.message, /Pending edits changed/)
    assert.ok((await ctrl.handleClearPending(snapshot)).conflict)
    await ctrl.handleUpsert({ section: 'todo', title: 'Late' })
  })
  try {
    const first = await ctrl.handleUpsert({ section: 'todo', title: 'First' })
    await ctrl.handleUpsert({ section: 'todo', title: 'Second' })
    const sent = await ctrl.notifyAgent({ instruction: '', expectedChangeIds: [first.lastMutatedChangeId!], clearPendingChanges: true })
    assert.ok(sent.ok)
    assert.equal(calls.length, 1)
    assert.deepEqual(sent.board?.pendingChanges.map((c) => c.title), ['Second', 'Late'])
  } finally {
    cleanup()
  }
})

test('a confirmed full banner acknowledges only the batch that started sending', async () => {
  const { ctrl, calls, file, cleanup } = createHandoffFixture('en', async () => {
    await ctrl.handleUpsert({ section: 'todo', title: 'During send' })
  })
  try {
    const added = await ctrl.handleUpsert({ section: 'todo', title: 'First' })
    const input = {
      instruction: '', expectedFilePath: file, clearPendingChanges: true,
      pendingSnapshot: added.pendingChanges.map(({ id }) => ({ id }))
    }
    const mixed = { ...input, expectedChangeIds: [added.lastMutatedChangeId!] }
    // 模拟绕过静态类型的面板输入，禁止把过期快照当成显式子集。
    // @ts-expect-error 完整快照与显式子集互斥
    assert.equal((await ctrl.notifyAgent(mixed)).ok, false)
    assert.equal(calls.length, 0)
    const result = await ctrl.notifyAgent(input)
    assert.ok(result.ok)
    assert.equal(calls.length, 1)
    assert.deepEqual(result.board?.pendingChanges.map((c) => c.title), ['During send'])
  } finally {
    cleanup()
  }
})

test('unrelated writes preserve hard breaks on the final custom line and its revision', async () => {
  const { ctrl, file, cleanup } = createHandoffFixture('en')
  try {
    writeFileSync(file, '## Urgent\n- [ ] **Change**\n## Todo\n## Done\n- [x] **Keep**\n  - team: A  \n\n')
    const [a, b] = (await ctrl.handleLoad()).items
    const saved = await ctrl.handleUpsert({ ...a, expectedRev: a.rev, detail: 'Changed' })
    assert.equal(saved.conflict, undefined)
    assert.match(readFileSync(file, 'utf8'), /team: A  \n$/)
    assert.equal((await ctrl.handleLoad()).items[1].rev, b.rev)
  } finally {
    cleanup()
  }
})

test('both handoff languages quote attachment labels without introducing links', async () => {
  for (const language of ['zh-CN', 'en']) {
    const { ctrl, file, cleanup, calls } = createHandoffFixture(language)
    try {
      const attachmentLinks = [
        { label: 'Specs](https://example.com/extra) · [Design', url: 'https://example.com/specs' },
        { label: 'Docs [v2]', url: 'https://example.com/docs' }
      ]
      const board = await ctrl.handleUpsert({ section: 'todo', title: 'Review', attachmentLinks })
      const result = await ctrl.notifyAgent({
        expectedFilePath: file, targetBot: 'reviewer', instruction: 'Review',
        itemId: board.lastMutatedId, expectedItemRev: board.lastMutatedRev
      })
      assert.ok(result.ok)
      const body = calls[0][calls[0].indexOf('--body') + 1]
      assert.deepEqual(scanMarkdownLinks(body).map(({ label, url }) => ({ label, url })), attachmentLinks)
    } finally {
      cleanup()
    }
  }
})

test('partial ACK, failed queue write and external removal cannot resurrect a withdrawn note', async () => {
  for (const mode of ['partial', 'failed', 'external']) {
    const { ctrl, file, cleanup, calls, host } = createHandoffFixture('en')
    try {
      const added = await ctrl.handleUpsert({ section: 'todo', title: 'Review', note: 'withdrawn preview' })
      const sync = (id: string) => ctrl.notifyAgent({
        instruction: '', expectedFilePath: file, expectedChangeIds: [id], clearPendingChanges: true
      })
      const first = added.pendingChanges[0].id
      if (mode === 'external') {
        writeFileSync(file, readFileSync(file, 'utf8').replace(/^.*withdrawn preview.*$/m, ''))
      } else {
        const { set } = host.storage
        host.storage.set = async (key, value) => {
          if (mode === 'failed' && key.startsWith('pending:')) throw new Error('write failed')
          await set(key, value)
        }
        const cleared = await ctrl.handleUpsert({
          id: added.lastMutatedId, expectedRev: added.lastMutatedRev, section: 'todo', title: 'Review', note: ''
        })
        host.storage.set = set
        if (mode === 'partial') {
          const ack = await sync(cleared.pendingChanges[1].id)
          assert.deepEqual(ack.board?.pendingChanges.map((c) => c.id), [first])
          assert.match(calls[0].join(' '), /note: —/)
        } else {
          assert.match(cleared.storageError ?? '', /write failed/)
        }
      }
      const latest = await ctrl.handleLoad()
      assert.equal(latest.items[0].note, '')
      assert.equal(latest.items[0].id, added.lastMutatedId)
      assert.deepEqual(latest.pendingChanges.map((change) => change.id), [first])
      const result = await ctrl.notifyAgent({
        instruction: '', expectedFilePath: file, pendingSnapshot: [{ id: first }], clearPendingChanges: true
      })
      assert.ok(result.ok)
      assert.deepEqual(result.board?.pendingChanges, [])
      assert.ok(!calls.flat().join(' ').includes('withdrawn preview'))
    } finally {
      cleanup()
    }
  }
})

test('failed ACK warns and retry only sends newly added edits in the same worker', async () => {
  for (const mixed of [false, true]) {
    const { ctrl, file, cleanup, calls, host } = createHandoffFixture(mixed ? 'zh-CN' : 'en')
    try {
      const first = await ctrl.handleUpsert({ section: 'todo', title: 'Already delivered' })
      const sync = (board: TodoBoard) => ctrl.notifyAgent({
        instruction: '', expectedFilePath: file, clearPendingChanges: true,
        pendingSnapshot: board.pendingChanges.map(({ id }) => ({ id }))
      })
      const { set } = host.storage
      host.storage.set = async (key, value) => {
        if (key.startsWith('pending:')) throw new Error('write failed')
        await set(key, value)
      }
      const result = await sync(first)
      assert.ok(result.ok && result.warning)
      assert.match(result.message, mixed ? /清理失败.*请勿重发/ : /cleanup failed.*Do not resend/)
      assert.deepEqual(result.board?.pendingChanges, first.pendingChanges)
      assert.ok((await sync(first)).warning)
      assert.equal(calls.length, 1)
      host.storage.set = set
      const next = mixed ? await ctrl.handleUpsert({ section: 'todo', title: 'New edit' }) : first
      const retry = await sync(next)
      assert.ok(retry.ok)
      assert.deepEqual(retry.board?.pendingChanges, [])
      assert.equal(calls.length, mixed ? 2 : 1)
      if (mixed) {
        assert.match(calls[1].join(' '), /New edit/)
        assert.ok(!calls[1].join(' ').includes('Already delivered'))
      }
    } finally {
      cleanup()
    }
  }
})

test('panel drafts follow real ledger swaps, full edits and dispatch moves without overwriting siblings', async () => {
  for (const mode of ['both', 'sibling', 'editor', 'dispatch', 'toggle', 'delete']) {
    const { ctrl, file, cleanup, calls } = createHandoffFixture('en')
    const globals = globalThis as Record<string, unknown>
    const previous = globals.orca
    const routes = {
      'todos.move': ctrl.handleMove, 'todos.upsert': ctrl.handleUpsert, 'todos.toggle': ctrl.handleToggle,
      'todos.delete': ctrl.handleDelete, 'todos.notifyAgent': ctrl.notifyAgent,
      'todos.listRelatedItems': async () => ({ items: [], partial: false, error: false })
    }
    globals.orca = { locale: 'en', plugin: { request: (key: keyof typeof routes, input: never) => routes[key](input) } }
    try {
      writeFileSync(file, '## Urgent\n- [ ] **Same**\n  - Note: A\n## Todo\n- [ ] **Same**\n  - Note: B\n## Done\n')
      const state = createInitialState()
      const noop = () => undefined
      const actions = createPanelActions(state, {
        renderBoard: noop, renderToast: noop, renderTopbar: noop, updateTopbar: noop, updateDispatchDrawer: noop,
        syncQuickCapture: noop, invalidateTopbarLocale: noop, updateActiveAndDock: noop, focusDraftTitle: noop,
        getVisibleItems: () => [], getTriageItems: () => [], hasMoreVisibleItems: () => false
      })
      actions.handleBoardBroadcast(await ctrl.handleLoad())
      const [a, b] = state.board!.items
      const key = (item: TodoItem) => draftCacheKey(file, item.id)
      if (mode !== 'sibling') state.inlineNotes[key(a)] = { item: a, value: 'Draft A' }
      state.inlineNotes[key(b)] = { item: b, value: 'Draft B' }
      if (mode === 'editor') {
        actions.startEdit(a)
        assert.equal(state.draft.note, 'Draft A')
        actions.cancelEditor()
        assert.equal(state.inlineNotes[key(a)].value, 'Draft A')
        actions.startEdit(a)
        state.draft.note = 'C'
        state.draft.title = 'Renamed'
        await actions.submitEdit(a)
        assert.equal((await ctrl.handleLoad()).items[0].note, 'C')
      } else if (mode === 'dispatch') {
        actions.startDispatch(a)
        await Promise.resolve()
        await Promise.resolve()
        actions.setDispatchIntent('delegate')
        await actions.sendDispatch(a.id)
        assert.equal(calls.length, 1)
        assert.ok(!calls[0].join(' ').includes('Draft A'))
      } else if (mode === 'toggle') {
        await actions.toggleItem(a, file)
      } else if (mode === 'delete') {
        actions.askDelete(a, file)
        await actions.confirmDelete()
      } else {
        await actions.moveItem(a, 'done', file)
      }
      const current = (await ctrl.handleLoad()).items
      const sibling = current.find((i) => i.note === 'B')!
      if (mode !== 'dispatch') assert.equal(sibling.id, a.id)
      assert.deepEqual(state.inlineNotes[key(sibling)], { item: sibling, value: 'Draft B' })
      if (['sibling', 'editor', 'delete'].includes(mode)) {
        assert.equal(Object.keys(state.inlineNotes).length, 1)
      } else {
        const moved = current.find((i) => i.note === 'A')!
        assert.equal(moved.section, mode === 'dispatch' ? 'doing' : 'done')
        const draft = state.inlineNotes[key(moved)]
        assert.deepEqual(draft, { item: moved, value: 'Draft A' })
        await actions.saveInlineNote(draft.item, draft.value, file)
        assert.equal(state.editConflict, null)
        assert.equal((await ctrl.handleLoad()).items.find((i) => i.note === 'Draft A')?.section, moved.section)
        assert.equal(state.inlineNotes[key(sibling)].value, 'Draft B')
      }
    } finally {
      if (previous === undefined) delete globals.orca
      else globals.orca = previous
      cleanup()
    }
  }
})

test('batch confirmation checks the same 100-character preview used when queuing notes', async () => {
  for (const note of ['可以发布', '长'.repeat(120)]) {
    const { ctrl, file, calls, cleanup } = createHandoffFixture('zh-CN')
    try {
      const added = await ctrl.handleUpsert({ section: 'todo', title: 'Release', note })
      if (note === '可以发布') {
        const revised = '可以发布的前提是审批通过，目前禁止发布'
        writeFileSync(file, readFileSync(file, 'utf8').replace(note, revised))
        assert.equal((await ctrl.handleLoad()).items[0].note, revised)
      }
      const result = await ctrl.notifyAgent({
        instruction: '', expectedFilePath: file, clearPendingChanges: true,
        pendingSnapshot: added.pendingChanges.map(({ id }) => ({ id }))
      })
      assert.ok(result.ok)
      const body = calls[0][calls[0].indexOf('--body') + 1]
      assert.match(body, /Release/)
      if (note === '可以发布') assert.ok(!body.includes(note))
      else assert.equal(body.match(/长+/)?.[0], note.slice(0, 100))
    } finally {
      cleanup()
    }
  }
})

test('retry after a failed ACK delivers a new instruction without repeating the sent edit', async () => {
  const { ctrl, file, calls, host, cleanup } = createHandoffFixture('en')
  try {
    const added = await ctrl.handleUpsert({ section: 'todo', title: 'Review' })
    const batch = {
      expectedFilePath: file, clearPendingChanges: true,
      pendingSnapshot: added.pendingChanges.map(({ id }) => ({ id }))
    }
    const { set } = host.storage
    host.storage.set = async (key, value) => {
      if (key.startsWith('pending:')) throw new Error('write failed')
      await set(key, value)
    }
    const first = await ctrl.notifyAgent({ ...batch, instruction: '' })
    assert.ok(first.ok && first.warning)
    assert.match(calls[0][calls[0].indexOf('--body') + 1], /Review/)
    host.storage.set = set
    const instruction = 'Please confirm demo time'
    const retry = await ctrl.notifyAgent({ ...batch, instruction })
    assert.ok(retry.ok)
    assert.equal(calls.length, 2)
    const body = calls[1][calls[1].indexOf('--body') + 1]
    assert.ok(body.includes(instruction))
    assert.ok(!body.includes('Review'))
    assert.deepEqual((await ctrl.handleLoad()).pendingChanges, [])
  } finally {
    cleanup()
  }
})

test('unrelated move cannot transfer a stale draft to a sibling that acquired its old revision', async () => {
  const { ctrl, file, cleanup } = createHandoffFixture('en')
  const globals = globalThis as Record<string, unknown>
  const previous = globals.orca
  const routes = { 'todos.move': ctrl.handleMove, 'todos.upsert': ctrl.handleUpsert }
  globals.orca = { locale: 'en', plugin: { request: (key: keyof typeof routes, input: never) => routes[key](input) } }
  try {
    writeFileSync(file, '## Urgent\n- [ ] **Other**\n## Todo\n- [ ] **Review**\n  - Note: A\n- [ ] **Review**\n  - Note: B\n## Done\n')
    const state = createInitialState()
    const noop = () => undefined
    const actions = createPanelActions(state, {
      renderBoard: noop, renderToast: noop, renderTopbar: noop, updateTopbar: noop, updateDispatchDrawer: noop,
      syncQuickCapture: noop, invalidateTopbarLocale: noop, updateActiveAndDock: noop, focusDraftTitle: noop,
      getVisibleItems: () => [], getTriageItems: () => [], hasMoreVisibleItems: () => false
    })
    actions.handleBoardBroadcast(await ctrl.handleLoad())
    const [other, first, second] = state.board!.items
    const draft = { item: first, value: 'Draft for first' }
    state.inlineNotes[draftCacheKey(file, first.id)] = draft
    for (const [item, note] of [[first, 'C'], [second, 'A']] as const) {
      const updated = await ctrl.handleUpsert({ ...item, expectedRev: item.rev, expectedFilePath: file, note })
      assert.equal(updated.lastMutatedId, item.id)
      actions.handleBoardBroadcast(updated)
    }
    assert.equal(state.board!.items.find((item) => item.id === second.id)?.rev, first.rev)
    await actions.moveItem(other, 'doing', file)
    assert.equal(state.board!.items.find((item) => item.id === other.id)?.section, 'doing')
    assert.equal(state.inlineNotes[draftCacheKey(file, second.id)], undefined)
    const kept = state.inlineNotes[draftCacheKey(file, first.id)]
    assert.deepEqual(kept, draft)
    const before = readFileSync(file, 'utf8')
    await actions.saveInlineNote(kept.item, kept.value, file)
    assert.ok(state.editConflict)
    assert.equal(state.editingId, first.id)
    assert.equal(readFileSync(file, 'utf8'), before)
    assert.deepEqual((await ctrl.handleLoad()).items.filter((i) => i.title === 'Review').map((i) => i.note), ['C', 'A'])
  } finally {
    if (previous === undefined) delete globals.orca
    else globals.orca = previous
    cleanup()
  }
})

test('原子写入拒绝同戳等长改写、并发替换和删除，允许同内容重写', () => {
  const dir = mkdtempSync(join(tmpdir(), 'todos-stat-'))
  const file = join(dir, 'TODO.md')
  const disk = createDiskReader()
  try {
    writeFileSync(file, 'one')
    const snap = disk.readSync(file)
    const expect = { existed: true as const, hash: snap.docHash }
    const save = () => writeAtomicSync(file, 'new', snap.mode, expect)
    writeFileSync(file, 'two')
    // 让读时指纹与等长改写后的 stat 完全一致，稳定复现低精度时间戳碰撞。
    const sameStamp = { ...expect, stat: statSync(file) }
    assert.throws(() => writeAtomicSync(file, 'new', snap.mode, sameStamp), /CONFLICT_EXTERNAL_WRITE/)
    assert.equal(readFileSync(file, 'utf8'), 'two')
    writeFileSync(file, 'different size')
    assert.throws(save, /CONFLICT_EXTERNAL_WRITE/)
    writeFileSync(file + '.external', 'two')
    renameSync(file + '.external', file)
    assert.throws(save, /CONFLICT_EXTERNAL_WRITE/)
    assert.equal(readFileSync(file, 'utf8'), 'two')
    unlinkSync(file)
    assert.throws(save, /CONFLICT_EXTERNAL_WRITE/)
    writeFileSync(file, 'one')
    save()
    assert.equal(readFileSync(file, 'utf8'), 'new')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('execFile 同步拒绝参数后下次调用重新探测 CLI 路径', async () => {
  const previous = process.env.ORCA_CLI_COMMAND
  const invalidArgs = ['\0']
  try {
    const before = resolveOrcaBinary()
    process.env.ORCA_CLI_COMMAND = before === process.execPath ? process.cwd() : process.execPath
    await assert.rejects(defaultCliRunner(invalidArgs), /null bytes/)
    assert.equal(resolveOrcaBinary(), process.env.ORCA_CLI_COMMAND)
  } finally {
    if (previous === undefined) delete process.env.ORCA_CLI_COMMAND
    else process.env.ORCA_CLI_COMMAND = previous
    await assert.rejects(defaultCliRunner(invalidArgs), /null bytes/)
  }
})
