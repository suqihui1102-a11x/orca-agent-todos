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
