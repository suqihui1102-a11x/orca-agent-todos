import { assert, test } from 'orca/testing'
import type { TodoBoard, TodoItem } from '../src/protocol'
import { createQuickCaptureController } from '../src/web/board'
import { buildCard, type CardHandlers } from '../src/web/card'
import { createPanelActions, type RenderCallbacks } from '../src/web/actions'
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

    // 7. 已有 itemChats 绑定时默认选中 reuse，切换目标 Bot 与手工切换 chatMode 走原位抽屉更新并透传 chatMode/chatId
    const linkedChatId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    actions.handleBoardBroadcast(
      makeBoard({
        snapshotVersion: 20,
        filePath: '/tmp/ledger-A.md',
        availableBots: ['secretary', 'xiaoer'],
        effectiveDefaultBot: 'secretary',
        itemChats: { item_1: { xiaoer: linkedChatId } }
      })
    )
    actions.startDispatch(state.board!.items[0])
    assert.equal(state.dispatchTarget, 'secretary')
    assert.equal(state.dispatchChatMode, 'new')
    actions.setDispatchTarget('xiaoer')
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
    deferredResolve!({ ok: true, targetBot: 'xiaoer', message: 'sent', chatId: linkedChatId })
    await pReuse

    const tickets = ['1', '2'].map((id) => ({
      ...boardA.items[0], id, links: [{ label: 'Ticket', url: `https://example.com/${id}` }]
    }))
    actions.handleBoardBroadcast(makeBoard({
      snapshotVersion: 21, items: tickets, totalItems: 2, itemChats: { '1': { secretary: linkedChatId } }
    }))
    actions.startDispatch(tickets[0])
    assert.equal(state.dispatchChatMode, 'reuse')
    actions.startDispatch(tickets[1])
    assert.equal(state.dispatchChatMode, 'new')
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
      suggestedBot: 'xiaoer',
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
    const doingWithNote: TodoItem = { ...doingItem, note: '17:48 已派 xiaoer 跟进' }
    actions.handleBoardBroadcast(makeBoard({ snapshotVersion: 35, items: [doingWithNote] }))
    const pOpen1 = actions.openItemChat(doingWithNote, state.board!.filePath)
    assert.equal(state.openingChatItemId, doingWithNote.id)
    await actions.openItemChat(doingWithNote, state.board!.filePath) // 在途期间忽略第二次点击
    assert.equal(openReqs.length, 1)
    assert.deepEqual(openReqs[0], {
      itemId: doingWithNote.id,
      bot: 'xiaoer',
      expectedFilePath: state.board!.filePath
    })
    releaseOpen({
      ok: true,
      bot: 'xiaoer',
      chatId: 'chat-found-1',
      message: '已跳转到 xiaoer 对应对话',
      board: makeBoard({
        snapshotVersion: 36,
        items: [doingWithNote],
        itemChats: { [doingWithNote.id]: { xiaoer: 'chat-found-1' } }
      })
    })
    await pOpen1
    assert.equal(state.openingChatItemId, null)
    assert.equal(state.board?.itemChats?.[doingWithNote.id]?.xiaoer, 'chat-found-1')
  } finally {
    if (prevOrca === undefined) delete (globalThis as Record<string, unknown>).orca
    else (globalThis as Record<string, unknown>).orca = prevOrca
  }
})

// Node 测试只模拟控件事件与焦点，渲染仍走实际的卡片构造和面板 actions。
class TestControl extends EventTarget {
  className = ''
  value = ''
  children: TestControl[] = []
  setAttribute(name: string, value: string) {
    if (name === 'value') this.value = value
  }
  append(...nodes: TestControl[]) { this.children.push(...nodes) }
  replaceChildren(...nodes: TestControl[]) { this.children = nodes }
  contains(node: TestControl) { return this.children.includes(node) }
  cloneNode() { return new TestControl() }
  closest(selector: string) { return selector === '.inline-note-wrap' && this.className === 'inline-note-input' }
}

function panelFixture(request: (method: string, input: Record<string, unknown>) => Promise<unknown>) {
  const globals = globalThis as Record<string, unknown>
  const previous = { orca: globals.orca, document: globals.document, Node: globals.Node, HTMLElement: globals.HTMLElement }
  const controls: TestControl[] = []
  const doc = {
    activeElement: null as TestControl | null,
    createElement: () => {
      const node = new TestControl()
      controls.push(node)
      return node
    },
    createElementNS: () => new TestControl(),
    createTextNode: () => new TestControl()
  }
  Object.assign(globals, { orca: { locale: 'en', plugin: { request } }, document: doc, Node: TestControl, HTMLElement: TestControl })
  const state = createInitialState()
  const noop = () => undefined
  const ui: RenderCallbacks = {
    renderTopbar: noop, updateTopbar: noop, invalidateTopbarLocale: noop, syncQuickCapture: noop,
    renderBoard: noop, updateDispatchDrawer: noop, updateActiveAndDock: noop, renderToast: noop,
    getVisibleItems: () => [], hasMoreVisibleItems: () => false, getTriageItems: () => [], focusDraftTitle: noop
  }
  const actions = createPanelActions(state, ui)
  actions.handleBoardBroadcast(makeBoard())
  return {
    actions, state, ui, doc, controls,
    restore() {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete globals[key]
        else globals[key] = value
      }
    }
  }
}

test('inline note: save retains focus, ignores repeated commits, and consumes deferred renders before DOM changes', async () => {
  const requests: Record<string, unknown>[] = []
  let respond!: (board: TodoBoard) => void
  const { state, actions, ui, doc, controls, restore } = panelFixture(async (_, input) => {
    requests.push(input)
    return new Promise<TodoBoard>((resolve) => { respond = resolve })
  })
  try {
    const { filePath, items: [item] } = state.board!
    state.expandedId = item.id
    let pending!: Promise<void>
    buildCard(item, filePath, state, [], actions.t(), {
      onSaveInlineNote: (it, note, path) => { pending = actions.saveInlineNote(it, note, path) },
      onInlineNoteBlur: actions.flushDeferredBoardRender
    } as CardHandlers)
    const input = controls.find((el) => el.className === 'inline-note-input')!
    const save = controls.find((el) => el.className.includes('inline-note-save'))!
    const wrap = controls.find((el) => el.className === 'inline-note-wrap')!
    let renders = 0
    ui.renderBoard = () => {
      renders++
      doc.activeElement = null
      wrap.dispatchEvent(new Event('focusout'))
    }
    doc.activeElement = input
    input.value = 'First\nSecond'
    input.dispatchEvent(new Event('input'))
    actions.handleBoardBroadcast(makeBoard({ snapshotVersion: 2 }))
    wrap.dispatchEvent(Object.assign(new Event('focusout'), { relatedTarget: save }))
    await Promise.resolve()
    assert.equal(renders, 0)
    assert.equal(save.dispatchEvent(new Event('mousedown', { cancelable: true })), false)
    save.dispatchEvent(new Event('click'))
    input.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Enter' }))
    assert.equal(requests.length, 1)
    assert.equal(requests[0].note, input.value)
    const updated = makeBoard({ snapshotVersion: 3, items: [{ ...item, rev: 'saved', note: input.value }] })
    actions.handleBoardBroadcast(updated)
    assert.equal(renders, 0)
    respond(updated)
    await pending
    await Promise.resolve()
    assert.equal(renders, 1)
    assert.equal(state.busy, false)

    doc.activeElement = input
    actions.handleBoardBroadcast(makeBoard({ snapshotVersion: 4 }))
    doc.activeElement = null
    wrap.dispatchEvent(new Event('focusout'))
    assert.equal(renders, 1)
    await Promise.resolve()
    assert.equal(renders, 2)
  } finally {
    restore()
  }
})

test('inline note conflict keeps the multiline draft and original rev only in the submitting ledger', async () => {
  const original = makeBoard()
  const [item] = original.items
  const latest = { ...item, rev: 'external', note: 'External note' }
  const conflict = makeBoard({ snapshotVersion: 2, conflict: 'Updated externally', items: [latest] })
  const { state, actions, restore } = panelFixture(async () => conflict)
  try {
    const draft = 'Line one\n\n  Line two'
    await actions.saveInlineNote(item, draft, original.filePath)
    assert.equal(state.draft.note, draft)
    assert.equal(state.editingRev, item.rev)
    assert.equal(state.draftFilePath, original.filePath)
    assert.equal(state.editConflict, conflict.conflict)
    assert.equal(state.board?.items[0].note, latest.note)
    assert.equal(state.busy, false)
    actions.cancelEditor()
    const pending = actions.saveInlineNote(item, draft, original.filePath)
    actions.handleBoardBroadcast(makeBoard({ snapshotVersion: 3, filePath: 'B.md' }))
    await pending
    assert.equal(state.board?.filePath, 'B.md')
    assert.equal(state.editingId, null)
    assert.equal(state.editConflict, null)
  } finally {
    restore()
  }
})

test('dispatch follows the saved note revision and keeps the instruction when the item ID changes', async () => {
  const [item] = makeBoard().items
  const saved = { ...item, id: 'saved-id', rev: 'saved-rev', note: 'New note' }
  const sends: Record<string, unknown>[] = []
  const { actions, state, restore } = panelFixture(async (method, input) => {
    if (method === 'todos.upsert') {
      return makeBoard({ snapshotVersion: 2, items: [saved], lastMutatedId: saved.id, lastMutatedRev: saved.rev })
    }
    sends.push(input)
    return { ok: true, message: 'Sent' }
  })
  try {
    actions.startDispatch(item)
    actions.setDispatchCustomInput('Review my note')
    await actions.saveInlineNote(item, saved.note, state.board!.filePath)
    assert.equal(state.dispatchId, saved.id)
    assert.equal(state.dispatchRev, saved.rev)
    await actions.sendDispatch(saved.id)
    assert.equal(sends.length, 1)
    assert.equal(sends[0].itemId, saved.id)
    assert.equal(sends[0].expectedItemRev, saved.rev)
    assert.equal(sends[0].instruction, 'Review my note')
    assert.equal(state.dispatchId, null)
  } finally {
    restore()
  }
})

test('dispatch rejects an external edit first and sends the displayed revision only after a second click', async () => {
  const [item] = makeBoard().items
  const external = { ...item, rev: 'external', note: 'New context' }
  const board = makeBoard({ snapshotVersion: 2, items: [external] })
  const revisions: unknown[] = []
  const { actions, state, restore } = panelFixture(async (_, input) => {
    revisions.push(input.expectedItemRev)
    return input.expectedItemRev === external.rev
      ? { ok: true, message: 'Sent' }
      : { ok: false, board, message: 'Review latest' }
  })
  try {
    actions.startDispatch(item)
    actions.setDispatchCustomInput('Manual instruction')
    actions.handleBoardBroadcast(board)
    await actions.sendDispatch(item.id)
    assert.deepEqual(revisions, [item.rev])
    assert.equal(state.toast?.message, 'Review latest')
    assert.equal(state.board?.items[0].note, external.note)
    assert.equal(state.dispatchId, item.id)
    assert.equal(state.dispatchText, 'Manual instruction')
    await actions.sendDispatch(item.id)
    assert.deepEqual(revisions, [item.rev, external.rev])
    assert.equal(state.dispatchId, null)
  } finally {
    restore()
  }
})

test('quick capture replaces focused inputs only across ledgers and ignores events from detached inputs', async () => {
  const requests: Record<string, unknown>[] = []
  const { actions, state, ui, doc, controls, restore } = panelFixture(async (_, input) => {
    requests.push(input)
    return makeBoard({ snapshotVersion: 7, filePath: 'B.md', availableBots: ['Alice'] })
  })
  try {
    const pathA = state.board!.filePath
    let pending!: Promise<void>
    const quick = createQuickCaptureController(new TestControl() as unknown as HTMLElement, state, {
      onInput: actions.setQuickCaptureText,
      onSubmit: () => { pending = actions.quickCreate() }
    })
    ui.syncQuickCapture = quick.sync
    const current = () => controls.filter((el) => el.className === 'quick-capture-input').at(-1)!
    const enter = () => Object.assign(new Event('keydown'), { key: 'Enter' })
    quick.sync()
    const first = current()
    doc.activeElement = first
    first.value = 'Only A'
    first.dispatchEvent(new Event('input'))
    first.dispatchEvent(new Event('compositionstart'))
    first.value = 'Only A 中'
    actions.handleBoardBroadcast(makeBoard({ snapshotVersion: 2 }))
    assert.equal(current(), first)
    assert.equal(first.value, 'Only A 中')
    first.dispatchEvent(enter())
    assert.equal(requests.length, 0)
    actions.handleBoardBroadcast(makeBoard({ snapshotVersion: 3, filePath: 'B.md', availableBots: ['Alice'] }))
    const second = current()
    assert.notEqual(second, first)
    assert.equal(second.value, '')
    second.dispatchEvent(enter())
    assert.equal(requests.length, 0)
    doc.activeElement = second
    second.value = '!urgent @Alice Only B'
    second.dispatchEvent(new Event('input'))
    first.dispatchEvent(new Event('compositionend'))
    first.dispatchEvent(new Event('input'))
    first.dispatchEvent(enter())
    assert.equal(requests.length, 0)
    assert.equal(state.quickCaptureByPath[pathA], 'Only A')
    assert.equal(state.quickCaptureByPath['B.md'], second.value)
    actions.handleBoardBroadcast(makeBoard({ snapshotVersion: 4 }))
    assert.equal(current().value, 'Only A')
    first.dispatchEvent(new Event('input'))
    assert.equal(state.quickCaptureText, 'Only A')
    actions.handleBoardBroadcast(makeBoard({ snapshotVersion: 5, filePath: 'B.md', availableBots: ['Alice'] }))
    assert.equal(current().value, second.value)
    current().dispatchEvent(enter())
    await pending
    assert.deepEqual(requests, [{ expectedFilePath: 'B.md', section: 'urgent', title: 'Only B', suggestedBot: 'Alice' }])
    assert.equal(state.quickCaptureByPath['B.md'], '')
    assert.equal(state.quickCaptureByPath[pathA], 'Only A')
  } finally {
    restore()
  }
})

test('late quick create receipt clears only the submitting ledger while the other draft stays active', async () => {
  const requests: Record<string, unknown>[] = []
  let respond!: (board: TodoBoard) => void
  const { actions, state, restore } = panelFixture(async (_, input) => {
    requests.push(input)
    return new Promise<TodoBoard>((resolve) => { respond = resolve })
  })
  try {
    const pathA = state.board!.filePath
    actions.handleBoardBroadcast(makeBoard({ snapshotVersion: 2, filePath: 'B.md' }))
    actions.setQuickCaptureText('Only B')
    actions.handleBoardBroadcast(makeBoard({ snapshotVersion: 3 }))
    actions.setQuickCaptureText('Only A')
    const pending = actions.quickCreate()
    actions.handleBoardBroadcast(makeBoard({ snapshotVersion: 5, filePath: 'B.md' }))
    state.activeId = 'item_1'
    respond(makeBoard({ snapshotVersion: 4, lastMutatedId: 'created' }))
    await pending
    assert.deepEqual(requests, [{ expectedFilePath: pathA, section: 'todo', title: 'Only A', suggestedBot: '' }])
    assert.equal(state.activeId, 'item_1')
    assert.equal(state.board?.filePath, 'B.md')
    assert.equal(state.quickCaptureText, 'Only B')
    assert.equal(state.quickCaptureByPath['B.md'], 'Only B')
    assert.equal(state.quickCaptureByPath[pathA], '')
    assert.equal(state.busy, false)
    actions.handleBoardBroadcast(makeBoard({ snapshotVersion: 6 }))
    assert.equal(state.quickCaptureText, '')
  } finally {
    restore()
  }
})
