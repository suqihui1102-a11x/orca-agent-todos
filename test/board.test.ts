import { applyBoardPatch, createBoardPatch } from '../src/board-patch'
import { assert, test } from 'orca/testing'
import type { TodoBoard, TodoItem } from '../src/protocol'
import { capBoardDual, capBoardForIpc, POST_MAX_BYTES, RESPONSE_MAX_BYTES } from '../src/worker/board'

function makeSampleBoard(count: number, overrides: Partial<TodoBoard> = {}): TodoBoard {
  const items: TodoItem[] = Array.from({ length: count }, (_, i) => ({
    id: `td_${i}`,
    rev: `rev_${i}`,
    section: i < 200 ? 'urgent' : i < 1600 ? 'todo' : 'done',
    checked: i >= 1600,
    timestamp: '12-15 21:00',
    title: `Task #${i} — Stress IPC payload verification`,
    source: '#ops · Bot',
    detail: `Detailed context line #${i} `.repeat(4),
    suggestedBot: 'backend',
    links: [{ label: 'Source', url: `https://example.com/item/${i}` }],
    note: i % 3 === 0 ? `Owner note #${i}` : ''
  }))
  return {
    filePath: '/tmp/TODO.md',
    fileExists: true,
    docHash: 'a'.repeat(40),
    updatedAt: '2026-12-15 21:00 (+08:00)',
    loadedAt: 1797340000000,
    items,
    totalItems: count,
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
    ...overrides
  }
}

test('single-pass capBoardForIpc and capBoardDual match exact budgets cleanly on 2,000 items', () => {
  const board = makeSampleBoard(2000)
  const postOnly = capBoardForIpc(board, POST_MAX_BYTES)
  const respOnly = capBoardForIpc(board, RESPONSE_MAX_BYTES)
  const dual = capBoardDual(board, POST_MAX_BYTES, RESPONSE_MAX_BYTES)

  assert.equal(dual.postBoard.items.length, postOnly.items.length)
  assert.equal(dual.responseBoard.items.length, respOnly.items.length)
  assert.ok(Buffer.byteLength(JSON.stringify(dual.postBoard), 'utf8') <= POST_MAX_BYTES)
  assert.ok(Buffer.byteLength(JSON.stringify(dual.responseBoard), 'utf8') <= RESPONSE_MAX_BYTES)
  assert.equal(dual.postBoard.truncated, true)
  assert.equal(dual.responseBoard.truncated, true)
  assert.equal(dual.postBoard.totalItems, 2000)
  assert.ok(!dual.postBoard.truncatedMeta)
  assert.ok(!dual.responseBoard.truncatedMeta)
})

test('extreme metadata fallback clamps oversized config.defaultBot and updatedAt under IPC caps', () => {
  const hugeBot = 'B'.repeat(900_000)
  const board = makeSampleBoard(5, {
    updatedAt: 'U'.repeat(900_000),
    pendingOverflow: true,
    pendingChanges: [{ id: 'ovf_3', at: '', summary: 'Earlier edits truncated', overflowOnly: true, overflow: true, overflowGeneration: 3 }],
    effectiveDefaultBot: hugeBot,
    config: {
      todoFilePath: '~/orca/TODO.md',
      resolvedFilePath: '/tmp/TODO.md',
      defaultBot: hugeBot,
      language: 'auto',
      agentAccess: 'read-write',
      notifyOnUrgent: true,
      pollIntervalSec: 5
    }
  })

  const post = capBoardForIpc(board, POST_MAX_BYTES)
  const resp = capBoardForIpc(board, RESPONSE_MAX_BYTES)
  assert.ok(Buffer.byteLength(JSON.stringify(post), 'utf8') <= POST_MAX_BYTES)
  assert.ok(Buffer.byteLength(JSON.stringify(resp), 'utf8') <= RESPONSE_MAX_BYTES)
  assert.ok(post.config.defaultBot.length <= 64)
  assert.deepEqual(post.pendingChanges, board.pendingChanges)
  assert.deepEqual(resp.pendingChanges, board.pendingChanges)
  assert.equal(post.truncatedMeta, true)
  assert.equal(resp.truncatedMeta, true)
})

test('大台账补丁可还原裁剪窗口内的换位、同 ID 更新、待同步队列与关联删除', () => {
  const prev = capBoardForIpc(makeSampleBoard(2000, {
    snapshotVersion: 1,
    itemChats: { td_0: { a: 'chat' } },
    pendingChanges: [{ id: 'edit', at: '1', summary: 'old' }],
    mcpWarning: 'occupied',
    lastDispatches: { td_0: { bot: 'a', chatId: 'chat', at: 1 } }
  }), RESPONSE_MAX_BYTES)
  const next = makeSampleBoard(2000, {
    snapshotVersion: 2,
    pendingChanges: [{ id: 'edit', at: '1', summary: 'changed' }, { id: 'new', at: '2', summary: 'added' }],
    lastDispatches: { td_1: { bot: 'b', chatId: 'other', at: 2 } }
  })
  next.items.splice(0, 1)
  next.totalItems--
  next.items.splice(33, 0, next.items.splice(2, 1)[0])
  next.items[3].note = 'changed'
  const expected = capBoardForIpc(next, RESPONSE_MAX_BYTES)
  assert.ok(prev.truncated && expected.truncated)
  const patch = createBoardPatch(prev, expected)
  assert.ok(patch)
  const wire = JSON.stringify(patch)
  assert.ok(Buffer.byteLength(wire) < 4096)
  assert.deepEqual(JSON.parse(JSON.stringify(applyBoardPatch(prev, JSON.parse(wire)))), expected)
  assert.equal(applyBoardPatch({ ...prev, filePath: 'other' }, patch), undefined)
  assert.equal(applyBoardPatch({ ...prev, truncatedMeta: true }, patch), undefined)
  assert.equal(applyBoardPatch(capBoardForIpc(prev, POST_MAX_BYTES), patch), undefined)
  assert.equal(createBoardPatch(prev, { ...expected, filePath: 'other' }), undefined)
})

test('改变单条 Inbox 时不重发整个关联表，清空后不遗留旧项', () => {
  const prev = makeSampleBoard(500, { snapshotVersion: 1, itemInbox: {} })
  const next = makeSampleBoard(500, { snapshotVersion: 2, itemInbox: {} })
  for (const { id } of prev.items) {
    const row = { bot: 'b', number: 1, title: id, status: 'working', chatId: 'chat', updatedAt: 1 }
    prev.itemInbox![id] = next.itemInbox![id] = { primary: row, items: [row], allDone: false }
  }
  delete next.itemInbox!.td_0
  const done = { ...prev.itemInbox!.td_1.primary, status: 'done' }
  next.itemInbox!.td_1 = { primary: done, items: [done], allDone: true }
  const patch = createBoardPatch(prev, next)!
  assert.ok(Buffer.byteLength(JSON.stringify(patch)) < 2048)
  assert.deepEqual(applyBoardPatch(prev, patch)?.itemInbox, next.itemInbox)
  assert.ok(prev.itemInbox?.td_0)
})
