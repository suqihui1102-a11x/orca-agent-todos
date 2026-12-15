import { assert, test } from 'orca/testing'
import type { TodoBoard } from '../src/protocol'
import { deriveBoardView, selectFilteredSections } from '../src/web/selectors'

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
  assert.deepEqual(v1.counts, { open: 2, urgent: 1, todo: 1, done: 1 })
  assert.deepEqual(v1.verifiedBots, ['secretary', 'backend'])
  assert.ok(v1.filterBots.includes('external-bot'))

  const filtered = selectFilteredSections(v1, 'open', 'redis', 'backend')
  assert.equal(filtered[0].items.length, 1)
  assert.equal(filtered[0].items[0].id, '1')
  assert.equal(filtered[1].items.length, 0)

  const unassignedDone = selectFilteredSections(v1, 'done', '', 'none')
  assert.equal(unassignedDone[0].items.length, 1)
  assert.equal(unassignedDone[0].items[0].id, '3')
})
