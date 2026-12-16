import { assert, test } from 'orca/testing'
import type { TodoBoard, TodoItem } from '../src/protocol'
import { createPanelActions } from '../src/web/actions'
import { createInitialState } from '../src/web/state'

function makeBoard(overrides: Partial<TodoBoard> = {}): TodoBoard {
  return {
    filePath: '/tmp/ledger-A.md',
    fileExists: true,
    docHash: 'h1',
    updatedAt: '2026-12-16 11:00',
    loadedAt: 1,
    snapshotVersion: 1,
    items: [
      {
        id: 'item_1',
        rev: 'rev_v1',
        section: 'urgent',
        checked: false,
        timestamp: '11:00',
        title: 'Task 1',
        source: '#ops',
        detail: 'Detail 1',
        suggestedBot: 'xiaoer',
        links: [],
        attachmentLinks: [],
        note: 'Original note'
      }
    ],
    totalItems: 1,
    truncated: false,
    pendingChanges: [],
    availableBots: ['secretary', 'xiaoer'],
    effectiveDefaultBot: 'secretary',
    config: {
      todoFilePath: '~/orca/TODO.md',
      resolvedFilePath: '/tmp/ledger-A.md',
      defaultBot: '',
      language: 'zh-CN',
      notifyOnUrgent: true,
      pollIntervalSec: 5
    },
    ...overrides
  }
}

test('v0.4.0 actions state machine: draft rev guard, quickCapture ledger isolation, truncatedMeta notify block, dispatch lock release, async bot fill, and busy unlock', async () => {
  const prevOrca = (globalThis as Record<string, unknown>).orca
  const requests: { method: string; input: unknown }[] = []
  let deferredResolve: ((v: unknown) => void) | null = null

  ;(globalThis as Record<string, unknown>).orca = {
    locale: 'zh-CN',
    plugin: {
      request: async (method: string, input?: unknown) => {
        requests.push({ method, input })
        if (method === 'todos.notifyAgent' && deferredResolve === null) {
          return new Promise((resolve) => {
            deferredResolve = resolve
          })
        }
        if (method === 'todos.upsert') {
          return makeBoard({
            snapshotVersion: 10,
            truncatedMeta: true,
            lastMutatedId: 'new_1',
            lastMutatedRev: 'rev_new',
            lastMutatedChangeId: 'chg_1'
          })
        }
        if (method === 'todos.toggle') {
          return makeBoard({ snapshotVersion: 20 })
        }
        return makeBoard()
      }
    }
  }

  let syncQuickCount = 0
  let renderBoardCount = 0
  let updateDrawerCount = 0
  const state = createInitialState()
  const ui = {
    renderTopbar: () => undefined,
    updateTopbar: () => undefined,
    invalidateTopbarLocale: () => undefined,
    syncQuickCapture: () => {
      syncQuickCount++
    },
    renderBoard: () => {
      renderBoardCount++
    },
    updateDispatchDrawer: () => {
      updateDrawerCount++
    },
    updateActiveAndDock: () => undefined,
    getVisibleItems: () => state.board?.items ?? [],
    hasMoreVisibleItems: () => false,
    getTriageItems: () => state.board?.items ?? [],
    renderToast: () => undefined,
    focusDraftTitle: () => undefined
  }

  try {
    const actions = createPanelActions(state, ui)
    const boardA = makeBoard({ snapshotVersion: 1, filePath: '/tmp/ledger-A.md' })
    actions.handleBoardBroadcast(boardA)

    // 1. 恢复编辑草稿必须保留原 rev 并在外部修改时显式标出 editConflict（绝不静默覆盖外部更新）
    actions.startEdit(boardA.items[0])
    state.draft.title = 'Edited locally'
    actions.toggleSettings() // 切到设置，自动暂存草稿与 rev_v1
    const updatedExternalItem: TodoItem = { ...boardA.items[0], rev: 'rev_v2', note: 'Bot updated note' }
    actions.handleBoardBroadcast(makeBoard({ snapshotVersion: 2, items: [updatedExternalItem] }))
    actions.toggleSettings() // 关设置
    actions.startEdit(updatedExternalItem)
    assert.equal(state.draft.title, 'Edited locally')
    assert.equal(state.editingRev, 'rev_v1')
    assert.ok(state.editConflict)
    actions.cancelEditor()

    // 2. 顶部速记按台账路径隔离：A 台账输入后切换到 B，草稿清空且绝不误写进 B
    actions.setQuickCaptureText('Only for Ledger A')
    assert.equal(state.quickCaptureFilePath, '/tmp/ledger-A.md')
    actions.handleBoardBroadcast(makeBoard({ snapshotVersion: 3, filePath: '/tmp/ledger-B.md' }))
    assert.equal(state.quickCaptureText, '')
    assert.equal(state.quickCaptureFilePath, '/tmp/ledger-B.md')
    // 切回 A 时，A 的草稿完好恢复
    actions.handleBoardBroadcast(makeBoard({ snapshotVersion: 4, filePath: '/tmp/ledger-A.md' }))
    assert.equal(state.quickCaptureText, 'Only for Ledger A')

    // 3. truncatedMeta 为 true 时，新建表单禁止初始化 draftNotifyBot，提交也绝不调用 notifyAgent
    actions.handleBoardBroadcast(
      makeBoard({
        snapshotVersion: 5,
        filePath: '/tmp/ledger-A.md',
        truncatedMeta: true,
        effectiveDefaultBot: 'trunc'
      })
    )
    actions.openCreateComposer()
    assert.equal(state.draftNotifyBot, '')
    state.draft.title = 'Create under truncated meta'
    state.draft.notifyDefaultBot = true
    await actions.submitCreate()
    assert.equal(requests.some((r) => r.method === 'todos.notifyAgent'), false)

    // 4. 异步 Bot 发现完成后，自动为已打开的空目标派发抽屉补齐收件人并保留手写指令
    actions.handleBoardBroadcast(
      makeBoard({
        snapshotVersion: 11,
        filePath: '/tmp/ledger-A.md',
        availableBots: [],
        effectiveDefaultBot: ''
      })
    )
    actions.startDispatch(state.board!.items[0])
    assert.equal(state.dispatchTarget, '')
    actions.setDispatchCustomInput('My manual instruction')
    actions.handleBoardBroadcast(
      makeBoard({
        snapshotVersion: 12,
        filePath: '/tmp/ledger-A.md',
        availableBots: ['secretary'],
        effectiveDefaultBot: 'secretary'
      })
    )
    assert.equal(state.dispatchTarget, 'secretary')
    assert.equal(state.dispatchText, 'My manual instruction')

    // 4b. 切换接收人与派发意图必须走原位抽屉更新，绝不触发整板 renderBoard() 引起滚动条弹回顶部，并正确联动 dispatchMoveToDoing
    const rendersBeforeSwitch = renderBoardCount
    const drawersBeforeSwitch = updateDrawerCount
    actions.setDispatchIntent('check')
    assert.equal(state.dispatchMoveToDoing, false)
    actions.setDispatchIntent('delegate')
    assert.equal(state.dispatchMoveToDoing, true)
    actions.setDispatchTarget('xiaoer')
    assert.equal(renderBoardCount, rendersBeforeSwitch)
    assert.equal(updateDrawerCount, drawersBeforeSwitch + 3)

    // 5. 发送中途关闭抽屉后，在途请求结束必须正常释放 state.dispatching 锁，且携带 moveToDoing/appendDelegationNote
    const sendPromise = actions.sendDispatch(state.board!.items[0].id)
    assert.equal(state.dispatching, true)
    const lastNotifyReq = requests[requests.length - 1]
    assert.equal(lastNotifyReq.method, 'todos.notifyAgent')
    assert.equal((lastNotifyReq.input as { moveToDoing?: boolean; appendDelegationNote?: boolean }).moveToDoing, true)
    assert.equal((lastNotifyReq.input as { moveToDoing?: boolean; appendDelegationNote?: boolean }).appendDelegationNote, true)
    actions.closeDispatch()
    deferredResolve!({ ok: true, targetBot: 'secretary', message: 'sent' })
    await sendPromise
    assert.equal(state.dispatching, false)

    // 6. toggleItem 释放 busy 后必须调用 syncQuickCapture() 解锁速记输入框
    const beforeToggleSync = syncQuickCount
    await actions.toggleItem(state.board!.items[0], state.board!.filePath)
    assert.equal(state.busy, false)
    assert.ok(syncQuickCount >= beforeToggleSync + 1)
  } finally {
    if (prevOrca === undefined) delete (globalThis as Record<string, unknown>).orca
    else (globalThis as Record<string, unknown>).orca = prevOrca
  }
})
