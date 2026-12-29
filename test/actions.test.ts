import { createBoardPatch } from '../src/board-patch'
import { assert, test } from 'orca/testing'
import type { TodoBoard, TodoItem } from '../src/protocol'
import { createPanelActions, type RenderCallbacks } from '../src/web/actions'
import { createBoardController, createQuickCaptureController, type BoardHandlers } from '../src/web/board'
import { getStrings } from '../src/i18n'
import { buildSettingsDrawer } from '../src/web/settings'
import { buildCard, buildTriageView, type CardHandlers } from '../src/web/card'
import { buildEditorForm, type EditorHandlers } from '../src/web/editor'
import { createInitialState, draftCacheKey } from '../src/web/state'
import { createTopbarController } from '../src/web/topbar'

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
        suggestedBot: 'dev-bot',
        links: [],
        attachmentLinks: [],
        note: 'Original note'
      }
    ],
    totalItems: 1,
    truncated: false,
    pendingChanges: [],
    availableBots: ['secretary', 'dev-bot'],
    effectiveDefaultBot: 'secretary',
    config: {
      todoFilePath: '~/orca/TODO.md',
      resolvedFilePath: '/tmp/ledger-A.md',
      defaultBot: '',
      language: 'zh-CN',
      agentAccess: 'read-write',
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
        if (method === 'todos.listRelatedItems') return { items: [], partial: false, error: false }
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

    // 4b. 切换接收人与派发意图必须走原位抽屉更新，绝不触发整板 renderBoard() 引起滚动条弹回顶部；未完成待办默认保持移入进行中
    const rendersBeforeSwitch = renderBoardCount
    const drawersBeforeSwitch = updateDrawerCount
    actions.setDispatchIntent('check')
    assert.equal(state.dispatchMoveToDoing, true)
    actions.setDispatchIntent('delegate')
    assert.equal(state.dispatchMoveToDoing, true)
    actions.setDispatchTarget('dev-bot')
    assert.equal(renderBoardCount, rendersBeforeSwitch)
    assert.equal(updateDrawerCount, drawersBeforeSwitch + 3)

    // 5. 发送中途关闭抽屉后，在途请求结束必须正常释放 state.dispatching 锁，只携带 moveToDoing
    const sendPromise = actions.sendDispatch(state.board!.items[0].id)
    assert.equal(state.dispatching, true)
    const lastNotifyReq = requests[requests.length - 1]
    assert.equal(lastNotifyReq.method, 'todos.notifyAgent')
    assert.equal((lastNotifyReq.input as { moveToDoing?: boolean }).moveToDoing, true)
    assert.ok(!('appendDelegationNote' in (lastNotifyReq.input as object)))
    actions.closeDispatch()
    deferredResolve!({ ok: true, targetBot: 'secretary', message: 'sent' })
    await sendPromise
    assert.equal(state.dispatching, false)

    // 6. toggleItem 释放 busy 后必须调用 syncQuickCapture() 解锁速记输入框
    const beforeToggleSync = syncQuickCount
    await actions.toggleItem(state.board!.items[0], state.board!.filePath)
    assert.equal(state.busy, false)
    assert.ok(syncQuickCount >= beforeToggleSync + 1)

    // 7. 已有 itemChats 绑定时默认选中 reuse，切换目标 Bot 与手工切换 chatMode 走原位抽屉更新并透传 chatMode/chatId
    const linkedChatId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    actions.handleBoardBroadcast(
      makeBoard({
        snapshotVersion: 20,
        filePath: '/tmp/ledger-A.md',
        availableBots: ['secretary', 'dev-bot'],
        effectiveDefaultBot: 'secretary',
        itemChats: { item_1: { 'dev-bot': linkedChatId } }
      })
    )
    actions.startDispatch(state.board!.items[0])
    assert.equal(state.dispatchTarget, 'dev-bot')
    assert.equal(state.dispatchIntent, 'check')
    await Promise.resolve()
    assert.equal(state.dispatchChatMode, 'reuse')
    const rendersBeforeChatSwitch = renderBoardCount
    actions.setDispatchChatMode('new')
    assert.equal(state.dispatchChatMode, 'new')
    assert.equal(renderBoardCount, rendersBeforeChatSwitch)
    actions.setDispatchChatMode('reuse')
    const pReuse = actions.sendDispatch(state.board!.items[0].id)
    const reuseReq = requests[requests.length - 1].input as { chatMode?: string; chatId?: string }
    assert.equal(reuseReq.chatMode, 'reuse')
    assert.equal(reuseReq.chatId, linkedChatId)
    deferredResolve!({ ok: true, targetBot: 'dev-bot', message: 'sent', chatId: linkedChatId })
    await pReuse
  } finally {
    if (prevOrca === undefined) delete (globalThis as Record<string, unknown>).orca
    else (globalThis as Record<string, unknown>).orca = prevOrca
  }
})

test('section collapse: defaults doing/todo collapsed, persists explicit booleans via storage, guards late hydrate, clears section transient state, separates search overrides, and auto-expands on create', async () => {
  const prevOrca = (globalThis as Record<string, unknown>).orca
  const storageMap = new Map<string, unknown>()

  ;(globalThis as Record<string, unknown>).orca = {
    locale: 'zh-CN',
    storage: {
      get: async (key: string) => storageMap.get(key),
      set: async (key: string, value: unknown) => {
        storageMap.set(key, value)
      }
    },
    plugin: {
      request: async (method: string) => {
        if (method === 'todos.upsert' || method === 'todos.move') {
          return makeBoard({ snapshotVersion: 30, lastMutatedId: 'item_new' })
        }
        return makeBoard({ snapshotVersion: 30 })
      }
    }
  }

  let renderCount = 0
  const state = createInitialState()
  const ui = {
    renderTopbar: () => undefined,
    updateTopbar: () => undefined,
    invalidateTopbarLocale: () => undefined,
    syncQuickCapture: () => undefined,
    renderBoard: () => {
      renderCount++
    },
    updateDispatchDrawer: () => undefined,
    updateActiveAndDock: () => undefined,
    getVisibleItems: () => state.board?.items ?? [],
    hasMoreVisibleItems: () => false,
    getTriageItems: () => state.board?.items ?? [],
    renderToast: () => undefined,
    focusDraftTitle: () => undefined
  }

  try {
    const actions = createPanelActions(state, ui)
    const doingItem: TodoItem = {
      id: 'item_doing',
      rev: 'rev_d1',
      section: 'doing',
      checked: false,
      timestamp: '12:00',
      title: 'Doing task',
      source: '',
      detail: '',
      suggestedBot: 'dev-bot',
      links: [],
      attachmentLinks: [],
      note: ''
    }
    const todoItem: TodoItem = {
      id: 'item_todo',
      rev: 'rev_t1',
      section: 'todo',
      checked: false,
      timestamp: '12:05',
      title: 'Normal task',
      source: '',
      detail: '',
      suggestedBot: '',
      links: [],
      attachmentLinks: [],
      note: ''
    }
    actions.handleBoardBroadcast(makeBoard({ snapshotVersion: 1, items: [doingItem, todoItem] }))

    // 0. 首次默认仅「紧急处理」展开，「进行中」与「普通待办」默认折叠；空 storage 不触发无谓重绘
    assert.deepEqual(state.collapsedSections, { doing: true, todo: true })
    const rendersBeforeEmptyHydrate = renderCount
    await actions.hydrateCollapsedSections()
    assert.deepEqual(state.collapsedSections, { doing: true, todo: true })
    assert.equal(renderCount, rendersBeforeEmptyHydrate)

    // 1. 从 storage 恢复显式保存的全展开偏好（忽略无效 key 与 done），且正确触发重绘
    storageMap.set('ui.collapsedSections', { urgent: false, doing: false, todo: false, invalid: true, done: true })
    const rendersBeforeHydrate = renderCount
    await actions.hydrateCollapsedSections()
    assert.deepEqual(state.collapsedSections, {})
    assert.equal(renderCount, rendersBeforeHydrate + 1)

    // 2. 折叠包含打开抽屉/菜单/游标的分组时，清理该分组内的瞬态交互态，并持久化显式布尔值
    actions.startDispatch(doingItem)
    state.menuOpenId = doingItem.id
    state.activeId = doingItem.id
    actions.toggleSectionCollapse('doing') // 折叠 doing
    assert.deepEqual(state.collapsedSections, { doing: true })
    assert.deepEqual(storageMap.get('ui.collapsedSections'), { urgent: false, doing: true, todo: false })
    assert.equal(state.dispatchId, null)
    assert.equal(state.expandedId, null)
    assert.equal(state.menuOpenId, null)
    assert.equal(state.activeId, null)

    // 3. 关键词搜索期间折叠走临时覆盖，不污染持久化偏好；清空搜索后恢复常态
    actions.setSearch('Doing')
    assert.deepEqual(state.searchCollapsedOverrides, {})
    actions.toggleSectionCollapse('doing')
    assert.deepEqual(state.searchCollapsedOverrides, { doing: true })
    assert.deepEqual(state.collapsedSections, { doing: true })
    actions.toggleSectionCollapse('todo')
    assert.deepEqual(state.searchCollapsedOverrides, { doing: true, todo: true })
    assert.deepEqual(state.collapsedSections, { doing: true })
    actions.setSearch('')
    assert.deepEqual(state.searchCollapsedOverrides, {})
    assert.deepEqual(state.collapsedSections, { doing: true })

    // 4. 在单独分组 Tab 下忽略折叠点击
    actions.setTab('doing')
    actions.toggleSectionCollapse('doing')
    assert.deepEqual(state.collapsedSections, { doing: true })
    actions.setTab('open')

    // 5. 移动条目到已折叠的 doing 时保持 doing 折叠；速记新建到已折叠的 todo 时自动展开 todo
    actions.toggleSectionCollapse('todo')
    assert.deepEqual(state.collapsedSections, { doing: true, todo: true })
    await actions.moveItem(todoItem, 'doing', state.board!.filePath)
    assert.equal(state.collapsedSections.doing, true)
    actions.setQuickCaptureText('Brand new normal task')
    await actions.quickCreate()
    assert.equal(state.collapsedSections.todo, undefined)
    assert.equal(state.collapsedSections.doing, true)
    assert.deepEqual(storageMap.get('ui.collapsedSections'), { urgent: false, doing: true, todo: false })

    // 6. 用户先于慢速 hydrate 点击折叠后，迟到的 storage.get 绝不覆盖用户操作
    const freshState = createInitialState()
    const freshActions = createPanelActions(freshState, ui)
    let releaseSlow!: (v: unknown) => void
    ;(globalThis as Record<string, unknown>).orca = {
      ...(globalThis as Record<string, unknown>).orca as Record<string, unknown>,
      storage: {
        get: () =>
          new Promise((resolve) => {
            releaseSlow = resolve
          }),
        set: async (key: string, value: unknown) => {
          storageMap.set(key, value)
        }
      }
    }
    const slowHydrate = freshActions.hydrateCollapsedSections()
    freshActions.toggleSectionCollapse('urgent')
    assert.deepEqual(freshState.collapsedSections, { urgent: true, doing: true, todo: true })
    releaseSlow({ urgent: false, doing: false, todo: false })
    await slowHydrate
    assert.deepEqual(freshState.collapsedSections, { urgent: true, doing: true, todo: true })

    // 7. openItemChat: 防双击并发锁、透传显式/自动目标与 expectedFilePath、回填 res.board 并释放锁
    const openReqs: unknown[] = []
    let releaseOpen!: (v: unknown) => void
    ;(globalThis as Record<string, unknown>).orca = {
      ...(globalThis as Record<string, unknown>).orca as Record<string, unknown>,
      plugin: {
        request: (method: string, input?: unknown) => {
          if (method === 'todos.openChat') {
            openReqs.push(input)
            return new Promise((resolve) => {
              releaseOpen = resolve
            })
          }
          return Promise.resolve(makeBoard({ snapshotVersion: 40 }))
        }
      }
    }
    const doingWithNote: TodoItem = { ...doingItem, note: '17:48 已派 dev-bot 跟进' }
    actions.handleBoardBroadcast(makeBoard({ snapshotVersion: 35, items: [doingWithNote] }))
    const pOpen1 = actions.openItemChat(doingWithNote, state.board!.filePath)
    assert.equal(state.openingChatItemId, doingWithNote.id)
    await actions.openItemChat(doingWithNote, state.board!.filePath) // 在途期间忽略第二次点击
    assert.equal(openReqs.length, 1)
    assert.deepEqual(openReqs[0], {
      itemId: doingWithNote.id,
      bot: 'dev-bot',
      expectedFilePath: state.board!.filePath
    })
    releaseOpen({
      ok: true,
      bot: 'dev-bot',
      chatId: 'chat-found-1',
      message: '已跳转到 dev-bot 对应对话',
      board: makeBoard({
        snapshotVersion: 36,
        items: [doingWithNote],
        itemChats: { [doingWithNote.id]: { 'dev-bot': 'chat-found-1' } }
      })
    })
    await pOpen1
    assert.equal(state.openingChatItemId, null)
    assert.equal(state.board?.itemChats?.[doingWithNote.id]?.['dev-bot'], 'chat-found-1')
  } finally {
    if (prevOrca === undefined) delete (globalThis as Record<string, unknown>).orca
    else (globalThis as Record<string, unknown>).orca = prevOrca
  }
})

function dispatchActions(state: ReturnType<typeof createInitialState>, ui: Partial<RenderCallbacks> = {}) {
  const noop = () => undefined
  return createPanelActions(state, {
    renderBoard: noop, renderToast: noop, renderTopbar: noop, updateTopbar: noop, updateDispatchDrawer: noop,
    syncQuickCapture: noop, invalidateTopbarLocale: noop, updateActiveAndDock: noop, focusDraftTitle: noop,
    getVisibleItems: () => [], getTriageItems: () => [], hasMoreVisibleItems: () => false,
    ...ui
  })
}

test('v0.6: async discovery, explicit intent, stale related results, Home and sub-task routing', async () => {
  const globals = globalThis as Record<string, unknown>
  const prev = globals.orca
  const state = createInitialState()
  const queries: { input: unknown; resolve: (value: unknown) => void }[] = []
  const sends: unknown[] = []
  globals.orca = {
    locale: 'en',
    plugin: {
      request(method: string, input: unknown) {
        if (method === 'todos.listRelatedItems') {
          return new Promise((resolve) => queries.push({ input, resolve }))
        }
        assert.equal(method, 'todos.notifyAgent')
        sends.push(input)
        return Promise.resolve({ ok: true, message: 'sent' })
      }
    }
  }
  const actions = dispatchActions(state)
  const linked = { number: 50, status: 'working', chatId: 'chat-dev', chatKind: 'chat' }
  const home = { number: 36, status: 'needs-you', chatId: 'chat-home', chatKind: 'home' }
  const empty = { items: [], error: false, partial: false }
  try {
    const board = makeBoard({ availableBots: [] })
    const [item] = board.items
    actions.handleBoardBroadcast(board)
    actions.startDispatch(item)
    assert.equal(queries.length, 0)
    assert.equal(state.dispatchIntent, 'check')
    actions.handleBoardBroadcast(makeBoard({ snapshotVersion: 2 }))
    assert.equal(state.dispatchTarget, 'dev-bot')
    assert.equal(state.dispatchIntent, 'delegate')
    assert.equal(state.dispatchMoveToDoing, true)
    assert.deepEqual(queries[0].input, { itemId: item.id, targetBot: 'dev-bot', expectedFilePath: board.filePath })
    await actions.sendDispatch(item.id)
    assert.equal(sends.length, 0)
    actions.setDispatchCustomInput('Only write a summary')
    assert.equal(state.dispatchIntent, 'custom')
    assert.equal(state.dispatchMoveToDoing, true)
    state.dispatchMoveToDoing = false
    state.dispatchMoveToDoingTouched = true
    actions.setDispatchCustomInput('Only write a summary here')
    assert.equal(state.dispatchMoveToDoing, false)
    actions.setDispatchTarget('secretary')
    queries[1].resolve(empty)
    queries[0].resolve({ ...empty, items: [linked] })
    await Promise.resolve()
    assert.equal(state.dispatchText, 'Only write a summary here')
    assert.equal(state.dispatchChatMode, 'new')
    assert.equal(state.dispatchTargetChangedNotice, true)
    actions.setDispatchIntent('delegate')
    assert.equal(state.dispatchText, actions.t().presetDirectFollowupText)
    assert.ok(!state.dispatchText.includes('dev-bot'))
    actions.handleBoardBroadcast(makeBoard({ snapshotVersion: 3 }))
    assert.equal(queries.length, 2)

    actions.closeDispatch()
    actions.startDispatch(item)
    queries[2].resolve({ ...empty, items: [home] })
    await Promise.resolve()
    assert.equal(state.dispatchIntent, 'check')
    assert.equal(state.dispatchChatMode, 'new')
    const refresh = actions.refreshRelatedItems()
    queries[3].resolve({ ...empty, items: [home, linked] })
    await refresh
    assert.equal(state.dispatchChatMode, 'item')
    assert.equal(state.dispatchItemNumber, 50)
    assert.equal(state.dispatchMoveToDoing, true)
    await actions.sendDispatch(item.id)
    assert.deepEqual(sends[0], {
      targetBot: 'dev-bot', itemId: item.id, expectedItemRev: item.rev, expectedFilePath: board.filePath,
      intent: 'check', instruction: actions.t().presetCheckText, moveToDoing: true,
      chatMode: 'item', chatId: linked.chatId, itemNumber: 50
    })

    actions.startDispatch(item)
    actions.setDispatchChatMode('new')
    queries[4].resolve({ ...empty, items: [linked] })
    await Promise.resolve()
    assert.equal(state.dispatchChatMode, 'new')
    await actions.sendDispatch(item.id)
    assert.equal((sends[1] as { chatMode: string }).chatMode, 'new')
    assert.ok(!('chatId' in (sends[1] as object)))
    actions.startDispatch(item)
    queries[5].resolve({ ...empty, partial: true })
    await Promise.resolve()
    assert.equal(state.dispatchIntent, 'check')
    assert.equal(state.relatedItems.partial, true)
  } finally {
    if (prev === undefined) delete globals.orca
    else globals.orca = prev
  }
})

function drawerTest(
  name: string,
  run: (actions: ReturnType<typeof createPanelActions>, state: ReturnType<typeof createInitialState>, calls: string[]) => Promise<void>
) {
  test(name, async () => {
    const globals = globalThis as Record<string, unknown>
    const prev = globals.orca
    const state = createInitialState()
    const calls: string[] = []
    globals.orca = {
      locale: 'en',
      plugin: {
        request: async (method: string) => {
          calls.push(method)
          if (method === 'todos.load') return makeBoard({ snapshotVersion: 3 })
          return { items: [], partial: false, error: false }
        }
      }
    }
    try {
      await run(dispatchActions(state), state, calls)
    } finally {
      if (prev === undefined) delete globals.orca
      else globals.orca = prev
    }
  })
}

drawerTest('v0.6: same recipient discovery preserves an explicit new sub-task and custom text', async (actions, state, calls) => {
  const board = makeBoard({
    effectiveDefaultBot: 'dev-bot',
    itemChats: { item_1: { 'dev-bot': 'chat-saved' } }
  })
  actions.handleBoardBroadcast({ ...board, availableBots: [] })
  actions.startDispatch(board.items[0])
  assert.equal(state.dispatchChatMode, 'reuse')
  actions.setDispatchChatMode('new')
  actions.setDispatchCustomInput('Start a separate deliverable')
  actions.handleBoardBroadcast({ ...board, snapshotVersion: 2 })
  await Promise.resolve()
  assert.deepEqual(calls, ['todos.listRelatedItems'])
  assert.equal(state.dispatchModeTouched, true)
  assert.equal(state.dispatchChatMode, 'new')
  assert.equal(state.dispatchIntent, 'custom')
  assert.equal(state.dispatchText, 'Start a separate deliverable')
  actions.closeDispatch()
  actions.startDispatch(board.items[0])
  assert.equal(state.dispatchChatMode, 'reuse')
})

drawerTest('v0.6: truncated discovery refreshes drawer from the full response', async (actions, state, calls) => {
  const board = makeBoard({ availableBots: [] })
  actions.handleBoardBroadcast(board)
  actions.startDispatch(board.items[0])
  assert.equal(state.dispatchTarget, 'secretary')
  actions.handleBoardBroadcast(makeBoard({ snapshotVersion: 2, items: [], truncated: true }))
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(state.board?.snapshotVersion, 3)
  assert.equal(state.dispatchTarget, 'dev-bot')
  assert.equal(state.dispatchIntent, 'delegate')
  assert.deepEqual(calls, ['todos.load', 'todos.listRelatedItems'])
})

drawerTest('v0.6: a checked TODO defaults to read-only before and after discovery', async (actions, state) => {
  const item: TodoItem = { ...makeBoard().items[0], checked: true, section: 'done' }
  actions.handleBoardBroadcast(makeBoard({ items: [item] }))
  actions.startDispatch(item)
  assert.equal(state.dispatchTarget, 'dev-bot')
  assert.equal(state.dispatchIntent, 'check')
  assert.equal(state.dispatchMoveToDoing, false)
  await Promise.resolve()
  assert.equal(state.dispatchIntent, 'check')
  assert.equal(state.dispatchMoveToDoing, false)
  assert.equal(state.dispatchText, actions.t().presetCheckText)
})

drawerTest('v0.6: manual refresh discovers the recipient without resetting an explicit route or text', async (actions, state, calls) => {
  const board = makeBoard({ availableBots: [], itemChats: { item_1: { secretary: 'chat-last' } } })
  actions.handleBoardBroadcast(board)
  actions.startDispatch(board.items[0])
  assert.equal(state.dispatchTarget, 'secretary')
  actions.setDispatchChatMode('new')
  actions.setDispatchCustomInput('Separate task')
  await actions.loadBoard(true)
  assert.deepEqual(calls, ['todos.load', 'todos.listRelatedItems'])
  assert.equal(state.dispatchTarget, 'dev-bot')
  assert.equal(state.dispatchModeTouched, true)
  assert.equal(state.dispatchChatMode, 'new')
  assert.equal(state.dispatchText, 'Separate task')
  assert.equal(state.dispatchIntent, 'custom')
})

test('v0.6: a closed item chat updates the open drawer without retrying or losing the instruction', async () => {
  const globals = globalThis as Record<string, unknown>
  const prev = globals.orca
  const state = createInitialState()
  const actions = dispatchActions(state)
  const board = makeBoard({ itemChats: { item_1: { 'dev-bot': 'chat-current' } } })
  const linked = { number: 42, status: 'working', chatId: 'chat-current', chatKind: 'chat' }
  const sends: string[] = []
  globals.orca = {
    locale: 'en',
    plugin: {
      async request(method: string, input: { chatId: string }) {
        if (method === 'todos.listRelatedItems') return { items: [linked], error: false, partial: false }
        sends.push(input.chatId)
        return {
          ok: false, message: 'Closed', closedChatId: linked.chatId,
          board: makeBoard({ snapshotVersion: 2, itemChats: { item_1: { 'dev-bot': 'chat-older' } } })
        }
      }
    }
  }
  try {
    actions.handleBoardBroadcast(board)
    actions.startDispatch(board.items[0])
    await Promise.resolve()
    actions.setDispatchCustomInput('Keep this text')
    await actions.sendDispatch(board.items[0].id)
    assert.deepEqual(sends, ['chat-current'])
    assert.equal(state.dispatchId, board.items[0].id)
    assert.equal(state.dispatchSavedChatId, 'chat-older')
    assert.equal(state.dispatchChatMode, 'reuse')
    assert.equal(state.dispatchItemNumber, undefined)
    assert.deepEqual(state.relatedItems.items, [])
    assert.equal(state.dispatchText, 'Keep this text')
  } finally {
    if (prev === undefined) delete globals.orca
    else globals.orca = prev
  }
})

// 只模拟控件、焦点与事件，卡片和编辑器均走实际构造函数。
class TestControl extends EventTarget {
  style = {}
  textContent = ''
  id = ''
  disabled = false
  className = ''
  value = ''
  placeholder = ''
  children: TestControl[] = []
  classList = { toggle: () => undefined }
  constructor(readonly tag: string) { super() }
  setAttribute(name: string, value: string) {
    if (name === 'disabled') this.disabled = true
    if (name === 'value' || name === 'placeholder' || name === 'id') this[name] = value
  }
  append(...nodes: TestControl[]) { this.children.push(...nodes) }
  replaceChildren(...nodes: TestControl[]) { this.children = nodes }
  contains(node: TestControl) { return this.children.includes(node) }
  cloneNode() { return new TestControl(this.tag) }
  closest(selector: string) { return selector === '.inline-note-wrap' && this.className.includes('inline-note-') }
  blur() { this.dispatchEvent(new Event('blur')) }
  key(key: string, options = {}) {
    return this.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key, ...options }))
  }
}

function panelFixture(
  request: (method: string, input: Record<string, unknown>) => Promise<unknown>,
  ui: Partial<RenderCallbacks> = {}
) {
  const globals = globalThis as Record<string, unknown>
  const previous = { orca: globals.orca, document: globals.document, Node: globals.Node, HTMLElement: globals.HTMLElement }
  const controls: TestControl[] = []
  const doc = {
    activeElement: null as TestControl | null,
    createElement(tag: string) {
      const node = new TestControl(tag)
      controls.push(node)
      return node
    },
    createElementNS: () => new TestControl('svg'),
    createDocumentFragment: () => new TestControl('fragment'),
    createTextNode: (textContent: string) => Object.assign(new TestControl('text'), { textContent })
  }
  Object.assign(globals, { orca: { locale: 'en', plugin: { request } }, document: doc, Node: TestControl, HTMLElement: TestControl })
  const state = createInitialState()
  const actions = dispatchActions(state, ui)
  actions.handleBoardBroadcast(makeBoard())
  return {
    actions, state, doc, controls,
    restore() {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete globals[key]
        else globals[key] = value
      }
    }
  }
}

test('own note save advances drawer rev', async () => {
  const sends: Record<string, unknown>[] = []
  const board = makeBoard({ itemChats: { item_1: { 'dev-bot': 'chat-current' } } })
  const [item] = board.items
  const updated = { ...item, rev: 'r2', note: 'New note' }
  const saved = { ...board, items: [updated], snapshotVersion: 2, lastMutatedId: item.id, lastMutatedRev: updated.rev }
  const { actions, state, restore } = panelFixture(async (method, input) => {
    if (method === 'todos.listRelatedItems') return { items: [], partial: false, error: false }
    if (method === 'todos.upsert') return saved
    sends.push(input)
    return { ok: true, message: 'Sent' }
  })
  try {
    actions.handleBoardBroadcast(board)
    actions.startDispatch(item)
    const gen = state.dispatchGen
    await Promise.resolve()
    assert.equal(state.dispatchChatMode, 'reuse')
    actions.setDispatchChatMode('new')
    actions.setDispatchIntent('draft')
    const preset = state.dispatchText
    const pending = actions.saveInlineNote(item, updated.note, board.filePath)
    actions.handleBoardBroadcast(saved)
    assert.equal(state.dispatchRev, item.rev)
    await pending
    assert.equal(state.dispatchRev, updated.rev)
    assert.equal(state.dispatchGen, gen)
    assert.equal(state.dispatchIntent, 'draft')
    assert.equal(state.dispatchText, preset)
    await actions.sendDispatch(item.id)
    assert.deepEqual(sends.map((s) => s.expectedItemRev), ['r2'])
    assert.equal(sends[0].chatMode, 'new')
    assert.equal(sends[0].instruction, preset)
    assert.equal(state.dispatchId, null)
  } finally {
    restore()
  }
})

test('external rev requires one rejection and manual retry', async () => {
  const board = makeBoard({ itemChats: { item_1: { 'dev-bot': 'chat-current' } } })
  const [item] = board.items
  const latest = { ...board, snapshotVersion: 3, items: [{ ...item, rev: 'r2', note: 'External note' }] }
  const sends: Record<string, unknown>[] = []
  const { actions, state, restore } = panelFixture(async (method, input) => {
    if (method === 'todos.listRelatedItems') return { items: [], partial: false, error: false }
    sends.push(input)
    if (sends.length === 1) return { ok: false, message: 'Review changes', board: latest }
    return { ok: true, message: 'Sent' }
  })
  try {
    actions.handleBoardBroadcast(board)
    actions.startDispatch(item)
    const gen = state.dispatchGen
    await Promise.resolve()
    actions.setDispatchChatMode('new')
    actions.setDispatchCustomInput('Keep this instruction')
    actions.handleBoardBroadcast(latest)
    assert.equal(state.dispatchRev, item.rev)
    await actions.sendDispatch(item.id)
    assert.deepEqual(sends.map((s) => s.expectedItemRev), [item.rev])
    assert.equal(state.dispatching, false)
    assert.equal(state.dispatchGen, gen)
    assert.equal(state.dispatchId, item.id)
    assert.equal(state.dispatchRev, 'r2')
    assert.equal(state.board?.items[0].note, 'External note')
    assert.equal(state.dispatchChatMode, 'new')
    assert.equal(state.dispatchIntent, 'custom')
    assert.equal(state.dispatchText, 'Keep this instruction')
    await actions.sendDispatch(item.id)
    assert.deepEqual(sends.map((s) => s.expectedItemRev), [item.rev, 'r2'])
    assert.equal(sends[1].instruction, 'Keep this instruction')
    assert.equal(sends[1].chatMode, 'new')
    assert.equal(state.dispatchId, null)
  } finally {
    restore()
  }
})

test('late note and dispatch responses cannot authorize another drawer or a different item', async () => {
  const board = makeBoard()
  const [item] = board.items
  for (const operation of ['note', 'dispatch']) {
    for (const change of ['reopen', 'ledger', 'different id', 'missing', 'newer snapshot', 'missing rev']) {
      const updated = {
        ...item,
        id: change === 'different id' ? 'item_2' : item.id,
        rev: change === 'missing rev' ? '' : 'r2'
      }
      const response = makeBoard({
        snapshotVersion: 2, items: change === 'missing' ? [] : [updated],
        lastMutatedId: updated.id, lastMutatedRev: updated.rev
      })
      const { actions, state, restore } = panelFixture(async (method) => {
        if (method === 'todos.listRelatedItems') return { items: [], partial: false, error: false }
        if (method === 'todos.upsert') return response
        return { ok: false, message: 'Review changes', board: response }
      })
      try {
        actions.startDispatch(item)
        await Promise.resolve()
        const pending = operation === 'note'
          ? actions.saveInlineNote(item, 'Draft', board.filePath)
          : actions.sendDispatch(item.id)
        if (change === 'ledger') {
          actions.handleBoardBroadcast(makeBoard({ snapshotVersion: 3, filePath: 'B.md' }))
          actions.startDispatch(item)
        } else if (change === 'reopen') {
          actions.closeDispatch()
          actions.startDispatch(item)
        } else if (change === 'newer snapshot') {
          actions.handleBoardBroadcast(makeBoard({ snapshotVersion: 3, items: [{ ...item, rev: 'r3' }] }))
        }
        actions.setDispatchCustomInput('Current instruction')
        await pending
        assert.equal(state.dispatchRev, operation === 'dispatch' && change === 'newer snapshot' ? 'r3' : item.rev)
        assert.equal(state.dispatchFilePath, change === 'ledger' ? 'B.md' : board.filePath)
        assert.equal(state.dispatchId, item.id)
        assert.equal(state.dispatchText, 'Current instruction')
        assert.equal(state.dispatching, false)
        assert.equal(state.busy, false)
      } finally {
        restore()
      }
    }
  }
})

test('inline note: broadcast before response never re-enters render', async () => {
  const requests: Record<string, unknown>[] = []
  let respond!: (board: TodoBoard) => void
  let renders = 0
  let onRender = () => {}
  const { actions, state, doc, restore } = panelFixture(async (_, input) => {
    requests.push(input)
    return new Promise<TodoBoard>((resolve) => { respond = resolve })
  }, { renderBoard: () => onRender() })
  try {
    const { filePath, items: [item] } = state.board!
    const input = new TestControl('textarea')
    input.className = 'inline-note-input'
    doc.activeElement = input
    onRender = () => {
      renders++
      doc.activeElement = null
      actions.flushDeferredBoardRender()
    }
    const pending = actions.saveInlineNote(item, 'First\nSecond', filePath)
    const updated = makeBoard({ snapshotVersion: 2, items: [{ ...item, rev: 'r2', note: 'First\nSecond' }] })
    actions.handleBoardBroadcast(updated)
    await actions.saveInlineNote(item, 'Duplicate', filePath)
    assert.equal(requests.length, 1)
    assert.equal(renders, 0)
    respond(updated)
    await pending
    await Promise.resolve()
    assert.equal(renders, 1)
    assert.equal(state.busy, false)

    doc.activeElement = input
    actions.handleBoardBroadcast(makeBoard({ snapshotVersion: 3 }))
    doc.activeElement = null
    actions.flushDeferredBoardRender()
    assert.equal(renders, 1)
    await Promise.resolve()
    assert.equal(renders, 2)
  } finally {
    restore()
  }
})

test('inline note: save survives focus transfer; IME, Shift+Enter and Escape', async () => {
  const { actions, state, doc, controls, restore } = panelFixture(async () => makeBoard())
  try {
    const { filePath, items: [item] } = state.board!
    state.expandedId = item.id
    const saves: string[] = []
    let exits = 0
    buildCard(item, filePath, state, [], actions.t(), {
      onSaveInlineNote: (_, note, path) => {
        assert.equal(path, filePath)
        saves.push(note)
      },
      onInlineNoteBlur: () => { exits++ }
    } as CardHandlers)
    const input = controls.find((el) => el.className === 'inline-note-input')!
    const save = controls.find((el) => el.className.includes('inline-note-save'))!
    const wrap = controls.find((el) => el.className === 'inline-note-wrap')!
    doc.activeElement = input
    input.value = 'First\nSecond'
    input.dispatchEvent(new Event('input'))
    actions.handleBoardBroadcast(makeBoard({ snapshotVersion: 2, items: [{ ...item, rev: 'r2' }] }))
    assert.equal(input.key('Enter', { isComposing: true }), true)
    assert.equal(input.key('Enter', { shiftKey: true }), true)
    assert.equal(saves.length, 0)
    wrap.dispatchEvent(Object.assign(new Event('focusout'), { relatedTarget: save }))
    assert.equal(exits, 0)
    assert.equal(save.dispatchEvent(new Event('mousedown', { cancelable: true })), false)
    save.dispatchEvent(new Event('click'))
    state.busy = true
    input.key('Enter')
    save.dispatchEvent(new Event('click'))
    state.busy = false
    assert.deepEqual(saves, ['First\nSecond'])
    assert.equal(input.key('Enter'), false)
    input.addEventListener('blur', () => { doc.activeElement = null })
    assert.equal(input.key('Escape'), false)
    assert.equal(input.value, item.note)
    assert.equal(doc.activeElement, null)
    assert.equal(saves.length, 2)
    wrap.dispatchEvent(new Event('focusout'))
    assert.equal(exits, 1)
  } finally {
    restore()
  }
})

test('inline note: conflict retains multiline note and original rev only on same ledger', async () => {
  const board = makeBoard()
  const [item] = board.items
  const latest = { ...item, rev: 'r2', note: 'Updated note' }
  const conflict = makeBoard({ snapshotVersion: 2, conflict: 'Updated externally', items: [latest] })
  const draft = 'Line one\n\n  Line two'
  for (const order of ['same', 'broadcast first', 'response first']) {
    const response = order === 'response first' ? { ...conflict, filePath: 'B.md' } : conflict
    const { state, actions, controls, restore } = panelFixture(async () => response)
    try {
      const pending = actions.saveInlineNote(item, draft, board.filePath)
      if (order === 'broadcast first') actions.handleBoardBroadcast(makeBoard({ snapshotVersion: 3, filePath: 'B.md' }))
      await pending
      assert.equal(state.busy, false)
      if (order !== 'same') {
        assert.equal(state.board?.filePath, 'B.md')
        assert.equal(state.editingId, null)
        assert.equal(state.editConflict, null)
        continue
      }
      assert.equal(state.editingItemSnapshot, item)
      assert.equal(state.editingRev, item.rev)
      assert.equal(state.draftFilePath, board.filePath)
      assert.equal(state.draft.note, draft)
      assert.equal(state.editConflict, conflict.conflict)
      assert.equal(state.board?.items[0].note, latest.note)
      buildEditorForm('edit', state, [], actions.t(), {} as EditorHandlers, latest)
      const field = controls.find((el) => el.placeholder === actions.t().notePlaceholder)!
      assert.equal(field.tag, 'textarea')
      assert.equal(field.value, draft)
    } finally {
      restore()
    }
  }
})

function quickFixture(request: (method: string, input: Record<string, unknown>) => Promise<unknown>) {
  let controller: ReturnType<typeof createQuickCaptureController>
  const panel = panelFixture(request, { syncQuickCapture: () => controller?.sync() })
  const { state, actions, controls } = panel
  const mount = document.createElement('div')
  let pending: Promise<void> | undefined
  controller = createQuickCaptureController(mount, state, {
    onInput: actions.setQuickCaptureText,
    onSubmit: () => { pending = actions.quickCreate() }
  })
  controller.sync()
  const input = () => controls.filter((node) => node.className === 'quick-capture-input').at(-1)!
  return { ...panel, input, submitted: () => pending }
}

test('focused quick capture follows ledger, ignores detached events', async () => {
  for (const cached of ['', 'B-only']) {
    const requests: Record<string, unknown>[] = []
    const { actions, state, input, doc, submitted, restore } = quickFixture(async (_, payload) => {
      requests.push(payload)
      return makeBoard({ filePath: 'B.md', snapshotVersion: 5 })
    })
    try {
      const pathA = state.board!.filePath
      if (cached) state.quickCaptureByPath['B.md'] = cached
      const old = input()
      doc.activeElement = old
      old.value = 'A-only'
      old.dispatchEvent(new Event('input'))
      old.dispatchEvent(new Event('compositionstart'))
      old.value += '中'
      actions.handleBoardBroadcast(makeBoard({ snapshotVersion: 2, filePath: 'B.md' }))
      const b = input()
      assert.ok(b !== old)
      assert.equal(b.value, cached)
      old.dispatchEvent(new Event('compositionend'))
      old.key('Enter')
      assert.equal(state.quickCaptureText, cached)
      doc.activeElement = b
      b.value += 'z'
      b.dispatchEvent(new Event('input'))
      actions.handleBoardBroadcast(makeBoard({ snapshotVersion: 3 }))
      assert.ok(input() !== old)
      assert.equal(input().value, 'A-only')
      old.dispatchEvent(new Event('input'))
      old.dispatchEvent(new Event('compositionend'))
      old.key('Enter')
      assert.equal(requests.length, 0)
      assert.equal(state.quickCaptureByPath[pathA], 'A-only')
      assert.equal(state.quickCaptureByPath['B.md'], cached + 'z')
      actions.handleBoardBroadcast(makeBoard({ snapshotVersion: 4, filePath: 'B.md' }))
      assert.equal(input().value, cached + 'z')
      input().key('Enter')
      await submitted()
      assert.deepEqual(requests, [{ expectedFilePath: 'B.md', section: 'todo', title: cached + 'z', suggestedBot: '' }])
      assert.equal(state.quickCaptureByPath['B.md'], '')
      assert.equal(state.quickCaptureByPath[pathA], 'A-only')
    } finally {
      restore()
    }
  }
})

test('late create clears only the originating draft on success', async () => {
  for (const outcome of ['success', 'conflict', 'error', 'rejected', 'wrong path']) {
    const calls: Record<string, unknown>[] = []
    const { actions, state, doc, input, submitted, restore } = quickFixture(async (_, payload) => {
      calls.push(payload)
      if (outcome === 'rejected') throw new Error('Failed')
      return makeBoard({
        snapshotVersion: 2, lastMutatedId: 'new-A',
        ...(outcome === 'conflict' ? { conflict: 'Conflict' } : {}),
        ...(outcome === 'error' ? { error: 'Failed' } : {}),
        ...(outcome === 'wrong path' ? { filePath: 'B.md' } : {})
      })
    })
    try {
      const pathA = state.board!.filePath
      state.quickCaptureByPath['B.md'] = 'B-only'
      input().value = 'A-only'
      input().dispatchEvent(new Event('input'))
      input().key('Enter')
      assert.equal(state.busy, true)
      actions.handleBoardBroadcast(makeBoard({ snapshotVersion: 3, filePath: 'B.md' }))
      const b = input()
      doc.activeElement = b
      state.tab = 'done'
      state.activeId = 'item_1'
      state.toast = { message: 'Current ledger' }
      await submitted()
      assert.equal(calls.length, 1)
      assert.equal(calls[0].expectedFilePath, pathA)
      assert.equal(calls[0].title, 'A-only')
      assert.equal(state.busy, false)
      assert.equal(state.tab, 'done')
      assert.equal(state.activeId, 'item_1')
      assert.equal(state.toast.message, 'Current ledger')
      assert.equal(input(), b)
      assert.equal(doc.activeElement, b)
      assert.equal(b.value, 'B-only')
      assert.equal(state.quickCaptureText, 'B-only')
      assert.equal(state.quickCaptureByPath['B.md'], 'B-only')
      assert.equal(state.quickCaptureByPath[pathA], outcome === 'success' ? '' : 'A-only')
    } finally {
      restore()
    }
  }
})

test('same-path broadcast preserves composition', async () => {
  const calls: Record<string, unknown>[] = []
  const { actions, state, doc, input, submitted, restore } = quickFixture(async (_, payload) => {
    calls.push(payload)
    return makeBoard({ snapshotVersion: 4 })
  })
  try {
    const board = state.board!
    const a = input()
    const placeholder = a.placeholder
    doc.activeElement = a
    a.value = '!urgent @secretary A'
    a.dispatchEvent(new Event('input'))
    a.dispatchEvent(new Event('compositionstart'))
    a.value += '中'
    a.dispatchEvent(new Event('input'))
    actions.handleBoardBroadcast(makeBoard({ snapshotVersion: 2 }))
    assert.equal(input(), a)
    actions.handleBoardBroadcast(makeBoard({ snapshotVersion: 3, config: { ...board.config, language: 'en' } }))
    assert.equal(input(), a)
    assert.equal(doc.activeElement, a)
    assert.ok(a.placeholder !== placeholder)
    assert.equal(a.value, '!urgent @secretary A中')
    a.key('Enter', { isComposing: true })
    a.key('Enter')
    assert.equal(calls.length, 0)
    a.dispatchEvent(new Event('compositionend'))
    a.key('Enter')
    await submitted()
    assert.deepEqual(calls, [{ expectedFilePath: board.filePath, section: 'urgent', title: 'A中', suggestedBot: 'secretary' }])
  } finally {
    restore()
  }
})

test('settings submit only edits since opening, including explicit access changes', async () => {
  const saves: unknown[] = []
  const config = { ...makeBoard().config, agentAccess: 'off' as const, defaultBot: 'other' }
  const { actions, state, restore } = panelFixture(async (method, input) => {
    if (method === 'todos.saveSettings') saves.push(input)
    return makeBoard({ config, snapshotVersion: 2 + saves.length })
  })
  try {
    actions.toggleSettings()
    state.settingsDraft.pollIntervalSec = 30
    actions.handleBoardBroadcast(makeBoard({ config, snapshotVersion: 2 }))
    await actions.saveSettings()
    actions.toggleSettings()
    state.settingsDraft.agentAccess = 'read'
    await actions.saveSettings()
    assert.deepEqual(saves, [{ pollIntervalSec: 30 }, { agentAccess: 'read', expectedFilePath: config.resolvedFilePath }])
  } finally {
    restore()
  }
})

test('access draft keeps the original ledger across broadcasts and a conflict closes the drawer', async () => {
  const saves: unknown[] = []
  const next = makeBoard({ snapshotVersion: 2, filePath: '/tmp/ledger-B.md' })
  next.config = { ...next.config, todoFilePath: next.filePath, resolvedFilePath: next.filePath, agentAccess: 'off' }
  const conflict = 'Reopen Settings to confirm access.'
  const { actions, state, restore } = panelFixture(async (_, input) => {
    saves.push(input)
    return { ...next, snapshotVersion: 3, conflict, updatedAt: 'latest' }
  })
  try {
    const original = state.board!.filePath
    actions.toggleSettings()
    state.settingsDraft.agentAccess = 'read'
    actions.handleBoardBroadcast(next)
    await actions.saveSettings()
    assert.deepEqual(saves, [{ agentAccess: 'read', expectedFilePath: original }])
    assert.equal(state.toast?.message, conflict)
    assert.equal(state.board?.updatedAt, 'latest')
    assert.equal(state.settingsOpen, false)
    assert.equal(state.settingsBaseline, undefined)
    assert.equal(state.settingsBaselineFilePath, undefined)
    actions.toggleSettings()
    assert.equal(state.settingsDraft.agentAccess, 'off')
    assert.equal(state.settingsBaselineFilePath, next.filePath)
    state.settingsDraft.todoFilePath = original
    state.settingsDraft.agentAccess = 'read'
    await actions.saveSettings()
    assert.deepEqual(saves[1], { todoFilePath: original, agentAccess: 'read' })
  } finally {
    restore()
  }
})

test('Settings stays disabled before load and an early drawer hydrates from either first snapshot', async () => {
  const board = makeBoard()
  board.config.agentAccess = 'off'
  const saves: unknown[] = []
  const { controls, restore } = panelFixture(async (method, input) => {
    if (method === 'todos.saveSettings') saves.push(input)
    return board
  })
  try {
    for (const first of ['load', 'broadcast']) {
      const state = createInitialState()
      const noop = () => undefined
      const mount = Object.assign(document.createElement('div'), {
        querySelector: (selector: string) => selector === '#settings-btn' ? controls.filter((c) => c.id === 'settings-btn').at(-1) : null
      })
      const topbar = createTopbarController(mount, state, {
        onNew: noop, onRefresh: noop, onOpenFile: noop, onToggleSettings: noop, onToggleTriage: noop,
        onTabChange: noop, onChipChange: noop, onSearchChange: noop, onBotFilterChange: noop
      })
      let renderedAccess = ''
      const actions = dispatchActions(state, {
        renderTopbar: topbar.ensure, updateTopbar: topbar.updateMetaAndCounts,
        renderBoard: () => { renderedAccess = state.settingsDraft.agentAccess }
      })
      topbar.ensure()
      assert.equal(mount.querySelector<HTMLButtonElement>('#settings-btn')?.disabled, true)
      const loading = first === 'load' ? actions.loadBoard() : undefined
      actions.toggleSettings()
      if (loading) await loading
      else actions.handleBoardBroadcast(board)
      assert.equal(mount.querySelector<HTMLButtonElement>('#settings-btn')?.disabled, false)
      assert.equal(renderedAccess, 'off')
      assert.equal(state.settingsBaselineFilePath, board.filePath)
      assert.deepEqual(state.settingsBaseline, state.settingsDraft)
      state.settingsDraft.agentAccess = 'read'
      await actions.saveSettings()
    }
    assert.deepEqual(saves, Array(2).fill({ agentAccess: 'read', expectedFilePath: board.filePath }))
  } finally {
    restore()
  }
})

test('path-only settings carry the original access even after another panel changes it', async () => {
  const saves: unknown[] = []
  const changed = makeBoard({ snapshotVersion: 3 })
  const { state, actions, restore } = panelFixture(async (_, input) => {
    saves.push(input)
    return { ...changed, conflict: 'Access changed' }
  })
  try {
    actions.handleBoardBroadcast(makeBoard({
      snapshotVersion: 2, config: { ...changed.config, agentAccess: 'off' }
    }))
    actions.toggleSettings()
    state.settingsDraft.todoFilePath = '/tmp/new.md'
    actions.handleBoardBroadcast(changed)
    await actions.saveSettings()
    assert.deepEqual(saves, [{ todoFilePath: '/tmp/new.md', expectedAgentAccess: 'off' }])
    assert.equal(state.toast?.message, 'Access changed')
    assert.equal(state.settingsOpen, false)
  } finally {
    restore()
  }
})

test('pending banner counts only real edits and preserves sync and clear actions for notices', () => {
  const { state, controls, restore } = panelFixture(async () => undefined)
  const notice = { id: 'ovf_3', at: '', summary: 'Earlier edits truncated', overflowOnly: true as const,
    overflow: true, overflowGeneration: 3 }
  const edit = { id: 'edit', at: '', summary: 'Real edit' }
  const sync: unknown[] = []
  const clear: unknown[] = []
  try {
    const board = createBoardController(document.createElement('div'), document.createElement('div'), state, {
      onSyncPending: (path, bot, snapshot) => { sync.push([path, bot, snapshot]) },
      onClearPending: (path, snapshot) => { clear.push([path, snapshot]) }
    } as BoardHandlers)
    for (const language of ['en', 'zh-CN'] as const) {
      const s = getStrings(language)
      for (const pendingChanges of [[notice], [edit, notice]]) {
        state.board = makeBoard({ items: [], totalItems: 0, pendingChanges, pendingOverflow: true,
          config: { ...makeBoard().config, language } })
        board.render(s)
        const [text, buttons] = controls.filter((node) => node.className === 'sync-banner').at(-1)!.children
        assert.deepEqual(text.children.map((node) => node.children[0].textContent),
          pendingChanges.length === 1 ? [s.pendingOverflow] : [s.pendingTitle(1), s.pendingOverflow, s.pendingLatest(edit.summary)])
        buttons.children[0].dispatchEvent(new Event('click'))
        buttons.children[1].dispatchEvent(new Event('click'))
        const snapshot = pendingChanges.map((c) => c === notice ? { id: c.id, overflowGeneration: 3 } : { id: c.id })
        assert.deepEqual(sync.at(-1), [state.board.filePath, state.board.effectiveDefaultBot, snapshot])
        assert.deepEqual(clear.at(-1), [state.board.filePath, snapshot])
        state.board.truncatedMeta = true
        board.render(s)
        const actions = controls.filter((node) => node.className === 'sync-banner').at(-1)!.children[1]
        assert.ok(actions.children[0].disabled && actions.children[1].disabled)
      }
    }
    assert.equal(clear.length, 4)
    assert.equal(sync.length, 4)
  } finally {
    restore()
  }
})

test('retry after a lost settings response resubmits reverted access without touching other settings', async () => {
  const board = makeBoard({ snapshotVersion: 2 })
  board.config.agentAccess = 'off'
  const persisted = { ...board.config }
  const saves: unknown[] = []
  const { state, actions, restore } = panelFixture(async (_, input) => {
    saves.push(input)
    Object.assign(persisted, input)
    if (saves.length === 1) throw new Error('panels.post failed')
    return { ...board, config: persisted, snapshotVersion: 3 }
  })
  try {
    actions.handleBoardBroadcast(board)
    actions.toggleSettings()
    state.settingsDraft.agentAccess = 'read-write'
    await actions.saveSettings()
    assert.equal(persisted.agentAccess, 'read-write')
    assert.ok(state.settingsOpen)
    assert.match(state.toast?.message ?? '', /panels.post failed/)
    state.settingsDraft.agentAccess = 'off'
    await actions.saveSettings()
    assert.deepEqual(saves, [
      { agentAccess: 'read-write', expectedFilePath: board.filePath },
      { agentAccess: 'off', expectedFilePath: board.filePath }
    ])
    assert.equal(persisted.agentAccess, 'off')
    assert.equal(state.settingsTouched, undefined)
    assert.equal(state.settingsOpen, false)
  } finally {
    restore()
  }
})

test('a settings warning explicitly confirms local off, and a bot-only edit keeps its opening ledger', async () => {
  const original = makeBoard({ snapshotVersion: 2, configWarning: 'Agent access blocked locally.', accessBlocked: true })
  original.config.agentAccess = 'off'
  const confirmed = { ...original, configWarning: undefined, accessBlocked: undefined, snapshotVersion: 3 }
  const saves: unknown[] = []
  const { actions, state, restore } = panelFixture(async (_, input) => {
    saves.push(input)
    return confirmed
  })
  try {
    actions.handleBoardBroadcast(original)
    actions.toggleSettings()
    await actions.saveSettings()
    actions.toggleSettings()
    state.settingsDraft.defaultBot = 'planner'
    actions.handleBoardBroadcast(makeBoard({ snapshotVersion: 4, filePath: '/tmp/other.md' }))
    await actions.saveSettings()
    assert.deepEqual(saves, [
      { agentAccess: 'off', expectedFilePath: original.filePath },
      { defaultBot: 'planner', expectedFilePath: original.filePath }
    ])
  } finally {
    restore()
  }
})

test('an unrelated configWarning with read-write does not resubmit agentAccess on poll edit', async () => {
  const warned = makeBoard({ snapshotVersion: 2, configWarning: 'Settings read warning (defaultBot): timeout' })
  warned.config.agentAccess = 'read-write'
  const closed = makeBoard({ snapshotVersion: 3 })
  closed.config.agentAccess = 'off'
  const saves: unknown[] = []
  const { actions, state, restore } = panelFixture(async (_, input) => {
    saves.push(input)
    return closed
  })
  try {
    actions.handleBoardBroadcast(warned)
    actions.toggleSettings()
    actions.handleBoardBroadcast(closed)
    state.settingsDraft.pollIntervalSec = 30
    await actions.saveSettings()
    assert.deepEqual(saves, [{ pollIntervalSec: 30 }])
  } finally {
    restore()
  }
})

test('an agentAccess read warning without accessBlocked does not submit agentAccess: off on poll edit', async () => {
  const warned = makeBoard({ snapshotVersion: 2, configWarning: 'Settings read warning (agentAccess): timeout' })
  warned.config.agentAccess = 'off'
  const saves: unknown[] = []
  const { actions, state, restore } = panelFixture(async (_, input) => {
    saves.push(input)
    return { ...warned, snapshotVersion: 3 }
  })
  try {
    actions.handleBoardBroadcast(warned)
    actions.toggleSettings()
    state.settingsDraft.pollIntervalSec = 45
    await actions.saveSettings()
    assert.deepEqual(saves, [{ pollIntervalSec: 45 }])
  } finally {
    restore()
  }
})

test('inline note restores across drawer, focus mode and redraw and keeps the original revision on conflict', async () => {
  const original = makeBoard()
  const item = original.items[0]
  const changed = { ...item, note: 'External', rev: 'external' }
  const requests: Record<string, unknown>[] = []
  const { state, actions, controls, restore } = panelFixture(async (method, input) => {
    if (method === 'todos.listRelatedItems') return { items: [], partial: false, error: false }
    requests.push(input)
    return makeBoard({ items: [changed], snapshotVersion: 3, conflict: 'Review changes' })
  })
  try {
    const path = original.filePath
    let save: Promise<void> | undefined
    const handlers = {
      onSaveInlineNote: (base, value, file) => { save = actions.saveInlineNote(base, value, file) },
      onRefreshRelated: () => undefined
    } as CardHandlers
    const latestInput = () => controls.filter((el) => el.className === 'inline-note-input').at(-1)!
    state.expandedId = item.id
    buildCard(item, path, state, [], actions.t(), handlers)
    latestInput().value = 'Keep draft'
    latestInput().dispatchEvent(new Event('input'))
    actions.startDispatch(item)
    buildCard(item, path, state, [], actions.t(), handlers)
    assert.equal(latestInput().value, 'Keep draft')
    actions.closeDispatch()
    actions.toggleTriage()
    buildTriageView([item], path, state, [], actions.t(), { ...handlers, onSkipTriage: actions.skipTriage, onExitTriage: actions.exitTriage })
    assert.equal(latestInput().value, 'Keep draft')
    actions.exitTriage()
    actions.handleBoardBroadcast(makeBoard({ snapshotVersion: 2, items: [changed] }))
    state.expandedId = item.id
    buildCard(changed, path, state, [], actions.t(), handlers)
    assert.equal(latestInput().value, 'Keep draft')
    latestInput().key('Enter')
    await save
    assert.equal(requests[0].expectedRev, item.rev)
    assert.equal(state.editConflict, 'Review changes')
    assert.equal(state.draft.note, 'Keep draft')
    assert.equal(state.editingRev, item.rev)
  } finally {
    restore()
  }
})

test('local move advances the draft revision, successful save, Escape and ledger switch release it', async () => {
  const original = makeBoard()
  const item = original.items[0]
  const moved = { ...item, section: 'doing' as const, rev: 'moved' }
  const path = original.filePath
  const { state, actions, controls, restore } = panelFixture(async (method) => {
    const next = method === 'todos.move' ? moved : { ...moved, note: 'Edited', rev: 'saved' }
    return makeBoard({ items: [next], lastMutatedId: next.id, lastMutatedRev: next.rev, snapshotVersion: 2 })
  })
  try {
    const typeDraft = (base: TodoItem) => {
      state.expandedId = base.id
      buildCard(base, path, state, [], actions.t(), {} as CardHandlers)
      const input = controls.filter((el) => el.className === 'inline-note-input').at(-1)!
      input.value = 'Edited'
      input.dispatchEvent(new Event('input'))
      assert.equal(Object.values(state.inlineNotes).length, 1)
      return input
    }
    typeDraft(item)
    await actions.moveItem(item, 'doing', path)
    const draft = Object.values(state.inlineNotes)[0]
    assert.equal(draft.item.rev, moved.rev)
    await actions.saveInlineNote(draft.item, draft.value, path)
    assert.deepEqual(state.inlineNotes, {})
    typeDraft(moved).key('Escape')
    assert.deepEqual(state.inlineNotes, {})
    typeDraft(moved)
    actions.handleBoardBroadcast(makeBoard({ filePath: '/tmp/other.md', snapshotVersion: 3 }))
    assert.deepEqual(state.inlineNotes, {})
  } finally {
    restore()
  }
})

test('focus selects the actual card, moving closes menus, filters do not change persisted collapse', () => {
  const [a] = makeBoard().items
  const b = { ...a, id: 'next' }
  const { state, actions, restore } = panelFixture(async () => undefined, { getVisibleItems: () => [a, b] })
  try {
    assert.equal(actions.getFocusedItem(), undefined)
    state.activeId = 'missing'
    assert.equal(actions.getFocusedItem(), undefined)
    actions.toggleMenu(a.id)
    const card = buildCard(b, state.board!.filePath, state, [], actions.t(), { onSelectActive: actions.selectActive } as CardHandlers)
    card.dispatchEvent(new Event('focusin'))
    assert.equal(actions.getFocusedItem()?.id, b.id)
    assert.equal(state.menuOpenId, null)
    actions.toggleMenu(b.id)
    actions.moveCursor(-1)
    assert.equal(state.menuOpenId, null)
    assert.equal(actions.getFocusedItem()?.id, a.id)
    actions.setBotFilter('dev-bot')
    actions.toggleSectionCollapse('doing')
    assert.deepEqual(state.searchCollapsedOverrides, { doing: true })
    actions.setBotFilter('all')
    actions.setSemanticChip('promised')
    actions.toggleSectionCollapse('todo')
    assert.deepEqual(state.searchCollapsedOverrides, { todo: true })
    actions.setSemanticChip('all')
    assert.deepEqual(state.searchCollapsedOverrides, {})
    assert.deepEqual(state.collapsedSections, { doing: true, todo: true })
  } finally {
    restore()
  }
})

test('focus mode offers I to move to doing, clearing the settings number keeps the previous interval', () => {
  const { state, actions, controls, restore } = panelFixture(async () => undefined)
  try {
    const { filePath, items } = state.board!
    const moves: unknown[] = []
    const handlers = { onMove: (item, section, file) => { moves.push([item.id, section, file]) } } as CardHandlers
    buildTriageView(items, filePath, state, [], actions.t(), { ...handlers, onExitTriage: actions.exitTriage, onSkipTriage: actions.skipTriage })
    const doing = controls.find((el) => el.className.includes('triage-btn') && el.children[0].children[0].textContent === 'I')!
    doing.dispatchEvent(new Event('click'))
    assert.deepEqual(moves, [[items[0].id, 'doing', filePath]])
    actions.toggleSettings()
    buildSettingsDrawer(state, [], actions.t(), { onSave: () => undefined, onClose: actions.toggleSettings })
    const poll = controls.find((el) => el.tag === 'input' && el.value === '5')!
    poll.value = ''
    poll.dispatchEvent(new Event('input'))
    assert.equal(state.settingsDraft.pollIntervalSec, 5)
    poll.blur()
    assert.equal(poll.value, '5')
  } finally {
    restore()
  }
})

test('typing during inline save keeps the latest input on the saved revision, even when reverting', async () => {
  for (const value of ['A', '', 'C', 'B']) {
    const item = { ...makeBoard().items[0], note: 'A' }
    const saved = { ...item, note: 'B', rev: 'saved' }
    let resolve!: (board: TodoBoard) => void
    const { actions, state, controls, restore } = panelFixture(() => new Promise<TodoBoard>((done) => { resolve = done }))
    try {
      state.expandedId = item.id
      const path = state.board!.filePath
      buildCard(item, path, state, [], actions.t(), {} as CardHandlers)
      const input = controls.find((el) => el.className === 'inline-note-input')!
      input.value = 'B'
      input.dispatchEvent(new Event('input'))
      const saving = actions.saveInlineNote(item, 'B', path)
      input.value = value
      input.dispatchEvent(new Event('input'))
      resolve(makeBoard({ items: [saved], lastMutatedId: saved.id, lastMutatedRev: saved.rev, snapshotVersion: 2 }))
      await saving
      assert.deepEqual(Object.values(state.inlineNotes), value === 'B' ? [] : [{ item: saved, value }])
    } finally {
      restore()
    }
  }
})

test('escaped inline labels display once when an attachment uses the same URL', () => {
  const { state, actions, controls, restore } = panelFixture(async () => undefined)
  try {
    const url = 'https://example.com/docs'
    const item = { ...state.board!.items[0], detail: '[Docs \\[v2\\]](' + url + ')', attachmentLinks: [{ label: 'Docs', url }] }
    state.expandedId = item.id
    buildCard(item, state.board!.filePath, state, [], actions.t(), {} as CardHandlers)
    const links = controls.filter((el) => el.tag === 'a' || el.className === 'link-chip')
    assert.equal(links.length, 1)
    assert.equal(links[0].children[0].textContent, 'Docs [v2]')
  } finally {
    restore()
  }
})

test('pending ACK warning takes precedence over the success toast', async () => {
  const board = makeBoard({ storageError: 'Queue cleanup failed' })
  const message = 'Sent, but pending queue cleanup failed. Do not resend.'
  const { actions, state, restore } = panelFixture(async () => ({ ok: true, warning: true, message, board }))
  try {
    await actions.syncPending(board.filePath, 'review', [{ id: 'first' }])
    assert.equal(state.toast?.message, message)
  } finally {
    restore()
  }
})

test('a prepended item cannot claim a sibling note, and the editor keeps the original revision after external edits', async () => {
  const [a] = makeBoard().items
  const sibling = { ...a, id: 'shifted' }
  const added = { ...a, rev: 'created', note: 'New' }
  const { actions, state, restore } = panelFixture(async () => makeBoard({
    items: [added, sibling], snapshotVersion: 2, lastMutatedId: added.id, lastMutatedRev: added.rev
  }))
  try {
    const key = (id: string) => draftCacheKey(state.board!.filePath, id)
    state.inlineNotes[key(a.id)] = { item: a, value: 'Draft' }
    actions.setQuickCaptureText(a.title)
    await actions.quickCreate()
    assert.equal(state.inlineNotes[key(added.id)], undefined)
    assert.deepEqual(state.inlineNotes[key(sibling.id)], { item: sibling, value: 'Draft' })
    const external = { ...sibling, rev: 'external', note: 'Changed' }
    actions.handleBoardBroadcast(makeBoard({ items: [added, external], snapshotVersion: 3 }))
    actions.startEdit(external)
    assert.equal(state.editingRev, a.rev)
    assert.equal(state.draft.note, 'Draft')
    assert.ok(state.editConflict)
  } finally {
    restore()
  }
})

test('triage restores a hidden list drawer and its custom instruction before toggling closed', () => {
  const { actions, state, restore } = panelFixture(async () => ({ items: [], partial: false, error: false }))
  try {
    const [urgent] = state.board!.items
    actions.startDispatch(urgent)
    actions.setDispatchCustomInput('Custom instruction')
    actions.setTab('todo')
    actions.toggleTriage()
    assert.equal(state.dispatchFromTriage, false)
    actions.startDispatch(urgent)
    assert.equal(state.dispatchFromTriage, true)
    assert.equal(state.dispatchId, urgent.id)
    assert.equal(state.dispatchText, 'Custom instruction')
    actions.startDispatch(urgent)
    assert.equal(state.dispatchId, null)
  } finally {
    restore()
  }
})

drawerTest('补丁只在基线吻合时合并，陈旧事件丢弃，断档回拉并保留同台账草稿', async (actions, state, calls) => {
  const base = makeBoard()
  const edited = makeBoard({ snapshotVersion: 2, items: [{ ...base.items[0], note: 'changed' }] })
  const next = makeBoard({ snapshotVersion: 3 })
  actions.handleBoardBroadcast(base)
  actions.handleBoardBroadcast(createBoardPatch(base, edited)!)
  assert.equal(state.board?.items[0].note, 'changed')
  actions.handleBoardBroadcast(base)
  assert.equal(state.board?.items[0].note, 'changed')
  assert.deepEqual(calls, [])
  state.inlineNotes.key = { item: edited.items[0], value: 'draft' }
  const gap = createBoardPatch(base, next)!
  actions.handleBoardBroadcast(gap)
  actions.handleBoardBroadcast(gap)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, ['todos.load'])
  assert.equal(state.board?.snapshotVersion, 3)
  assert.equal(state.inlineNotes.key.value, 'draft')
})

drawerTest('首屏先收到补丁时自动回拉，不跨台账套用差量', async (actions, state, calls) => {
  const prev = makeBoard({ filePath: '/tmp/B' })
  const patch = createBoardPatch(prev, { ...prev, snapshotVersion: 2 })!
  actions.handleBoardBroadcast(patch)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(state.board?.filePath, makeBoard().filePath)
  assert.deepEqual(calls, ['todos.load'])
})

test('首屏补丁回拉失败后仍接收原请求的同版快照并结束加载', async () => {
  const globals = globalThis as Record<string, unknown>
  const previous = globals.orca
  const state = createInitialState()
  const actions = dispatchActions(state)
  let finish!: (board: TodoBoard) => void
  let calls = 0
  globals.orca = {
    locale: 'en',
    plugin: {
      async request() {
        if (++calls === 1) return new Promise<TodoBoard>(resolve => { finish = resolve })
        throw new Error('resync failed')
      }
    }
  }
  try {
    const initial = actions.loadBoard()
    const board = makeBoard({ snapshotVersion: 2 })
    actions.handleBoardBroadcast(createBoardPatch(makeBoard(), board)!)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(calls, 2)
    finish(board)
    await initial
    assert.equal(state.loading, false)
    assert.equal(state.board?.snapshotVersion, 2)
  } finally {
    if (previous === undefined) delete globals.orca
    else globals.orca = previous
  }
})
