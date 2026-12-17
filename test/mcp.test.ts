import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { request, type Server } from 'node:http'
import { Duplex, PassThrough } from 'node:stream'
import { createMcpServer } from '../src/worker/mcp-server'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { createTodoController } from '../src/worker'
import { agentTools } from '../src/worker/agent-tools'
import { canonicalAnchor } from '../src/worker/dedupe'
import { hashText } from '../src/worker/disk'

function fixture(port?: number) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'todos-mcp-')))
  const file = join(dir, 'TODO.md')
  const settings: Record<string, unknown> = { todoFilePath: file, language: 'en', pollIntervalSec: 60 }
  const storage = new Map<string, unknown>()
  const events: string[] = []
  const orca = {
    settings: {
      get: async (key: string) => settings[key],
      set: async (key: string, value: unknown) => { settings[key] = value }
    },
    storage: {
      get: async (key: string) => storage.get(key),
      set: async (key: string, value: unknown) => { storage.set(key, structuredClone(value)) }
    },
    panels: { post: (event: string) => events.push(event) },
    host: { call: async (method: string) => { events.push(method) } },
    log: () => undefined
  } as unknown as Parameters<typeof createTodoController>[0]
  const create = (mcpPort?: number) => createTodoController(orca,
    async () => ({ ok: true, code: 0, stderr: '', stdout: '{}' }), { mcpPort })
  const ctrl = create(port)
  return {
    ctrl, file, dir, create, events, storage,
    cleanup() {
      ctrl.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

// 沙箱禁止监听端口时，让 Node HTTP 客户端和服务端通过双工流收发原始 HTTP 报文。
function memoryConnection(server: Server, port: number) {
  const incoming = new PassThrough()
  const outgoing = new PassThrough()
  const client = Duplex.from({ readable: outgoing, writable: incoming })
  const peer = Duplex.from({ readable: incoming, writable: outgoing })
  Object.assign(peer, { localPort: port })
  server.emit('connection', peer)
  return client
}

function send(server: Server | undefined, port: number, body: unknown, headers: Record<string, string> = {}, method = 'POST', path = '/mcp') {
  return new Promise<{ status: number; body: string; headers: import('node:http').IncomingHttpHeaders }>((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port, method, path,
      ...(server ? { createConnection: () => memoryConnection(server, port) } : {}),
      headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers }
    }, (res) => {
      let data = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { data += chunk })
      res.on('end', () => resolve({ status: res.statusCode!, body: data, headers: res.headers }))
    })
    req.on('error', reject)
    req.end(typeof body === 'string' ? body : JSON.stringify(body))
  })
}

const ping = { jsonrpc: '2.0', id: 0, method: 'ping' }
const initialized = { jsonrpc: '2.0', method: 'notifications/initialized' }

test('v0.7: MCP HTTP routing, access modes, transactions, idempotency and listener lifecycle', async () => {
  const { ctrl, file, dir, events, storage, create, cleanup } = fixture(0)
  try {
    await ctrl.start()
    const port = ctrl.mcpPort ?? 47921
    let server: Server | undefined
    if (ctrl.mcpPort === undefined) {
      const board = await ctrl.handleLoad()
      assert.match(board.mcpWarning ?? '', /listen EPERM/)
      assert.equal(board.error, undefined)
      console.log('listen EPERM: testing HTTP via in-memory streams. TCP binding, EADDRINUSE and rebind unverified.')
      server = createMcpServer(ctrl.callAgentTool)
    } else {
      const collision = create(port)
      try {
        const board = await collision.handleLoad()
        assert.match(board.mcpWarning ?? '', /EADDRINUSE/)
        assert.equal(board.error, undefined)
      } finally {
        collision.stop()
      }
    }
    const http = send.bind(null, server)
    for (const host of ['evil.test:' + port, '127.0.0.1:1', 'localhost', '[::1]:' + port]) {
      assert.equal((await http(port, ping, { Host: host })).status, 403)
    }
    assert.equal((await http(port, ping, { Host: 'localhost:' + port })).status, 200)
    assert.equal((await http(port, ping, { Origin: 'null' })).status, 403)
    assert.equal((await http(port, ping, { Origin: '' })).status, 403)
    assert.equal((await http(port, ping, { 'Content-Type': 'text/plain' })).status, 415)
    const big = 'x'.repeat(256 * 1024 + 1)
    assert.equal((await http(port, big)).status, 413)
    assert.equal((await http(port, big, { 'Transfer-Encoding': 'chunked' })).status, 413)
    assert.equal((await http(port, '', {}, 'POST', '/other')).status, 404)
    const get = await http(port, '', {}, 'GET')
    assert.equal(get.status, 405)
    assert.equal(get.headers.allow, 'POST, DELETE')
    assert.equal((await http(port, '', {}, 'DELETE')).status, 204)
    assert.equal(JSON.parse((await http(port, '{')).body).error.code, -32700)
    assert.equal(JSON.parse((await http(port, [])).body).error.code, -32600)
    assert.equal(JSON.parse((await http(port, { ...ping, method: 'unknown' })).body).error.code, -32601)

    const call = async (name: string, args: unknown = {}) => {
      const response = await http(port, { ...ping, method: 'tools/call', params: { name: 'agent_todos_' + name, arguments: args } })
      assert.equal(response.status, 200)
      const result = JSON.parse(response.body).result
      assert.equal(result.content[0].type, 'text')
      const payload = JSON.parse(result.content[0].text)
      assert.equal(result.isError, !payload.ok)
      return payload
    }
    assert.equal((await ctrl.handleLoad()).config.agentAccess, 'read-write')
    await ctrl.handleSaveSettings({ agentAccess: 'off' })
    for (const protocolVersion of ['2025-06-18', '2025-03-26', '2024-11-05', 'unknown']) {
      const init = await http(port, { ...ping, method: 'initialize', params: { protocolVersion } })
      assert.ok(init.headers['mcp-session-id'])
      const { result } = JSON.parse(init.body)
      assert.equal(result.protocolVersion, protocolVersion === 'unknown' ? '2025-06-18' : protocolVersion)
      assert.deepEqual(result.serverInfo, { name: 'agent-todos', version: '0.7.0' })
      assert.deepEqual(result.capabilities, { tools: { listChanged: false } })
    }
    const notice = await http(port, initialized)
    assert.equal(notice.status, 202)
    assert.equal(notice.body, '')
    const batch = await http(port, [initialized, ping, { ...ping, id: 'tools', method: 'tools/list' }], { 'Mcp-Session-Id': 'stale' })
    const replies = JSON.parse(batch.body)
    assert.equal(replies.length, 2)
    assert.deepEqual(replies[0], { jsonrpc: '2.0', id: 0, result: {} })
    assert.equal(replies[1].result.tools.length, 6)
    assert.equal((await call('list')).code, 'ACCESS_DENIED')
    await ctrl.handleSaveSettings({ agentAccess: 'read' })
    const { ledgerId } = await call('list')
    assert.ok(ledgerId && !ledgerId.includes(file))
    for (const name of ['add', 'update', 'set_status']) assert.equal((await call(name)).code, 'ACCESS_DENIED')
    const manual = await ctrl.handleUpsert({
      section: 'todo', title: 'Manual', source: 'owner', detail: 'body', note: 'keep\nme', suggestedBot: 'dev',
      attachmentLinks: [{ label: 'PR', url: 'https://github.com/a/b/pull/1' }]
    })
    const [original] = manual.items
    const target = { ledgerId, id: original.id }
    assert.equal((await call('get', target)).item.note, 'keep\nme')
    assert.equal((await call('search', { urls: ['https://github.com/A/B/pull/1/files?x=2'] })).total, 1)
    await ctrl.handleSaveSettings({ agentAccess: 'read-write' })
    events.length = 0
    const link = { label: 'issue', url: 'https://example.com/repo/issues/23' }
    const add = { ledgerId, requestId: 'a', items: [
      { title: 'First', links: [link] }, { title: 'Second', section: 'urgent' },
      { title: 'Repeated', links: [{ ...link, url: link.url + '#comment' }] },
      { title: 'Second' }, { title: 'Manual', source: 'owner', detail: 'body' }
    ] }
    const created = await call('add', add)
    assert.deepEqual(created.results.map((r: { status: string }) => r.status),
      ['created', 'created', 'duplicate', 'duplicate', 'duplicate'])
    const [first, second] = created.results
    assert.equal(created.results[2].matchedId, first.id)
    assert.equal(created.results[3].matchedId, second.id)
    assert.equal(created.results[4].matchedId, original.id)
    assert.ok(events.includes('notifications.show') && events.includes('statusBar.update') && events.includes('todos.changed'))
    const before = statSync(file)
    assert.deepEqual(await call('add', add), created)
    assert.equal(statSync(file).ino, before.ino)
    assert.equal((await call('add', { ...add, items: [{ title: 'different' }] })).code, 'REQUEST_ID_CONFLICT')
    const page = await call('list', { limit: 1 })
    assert.equal(page.total, 3)
    assert.equal(page.items[0].id, second.id)
    assert.equal(page.items[0].detail, undefined)
    assert.equal((await call('list', { cursor: page.nextCursor })).items.length, 2)

    const chatKey = 'dispatchChats:' + hashText(file).slice(0, 16)
    storage.set(chatKey, { items: { [original.id]: { dev: { chatId: 'linked', updatedAt: 1 } } } })
    const patch = { ...target, requestId: 'b', expectedRev: original.rev, patch: { title: 'Edited', appendLinks: [link] } }
    const updated = await call('update', patch)
    assert.ok(updated.id && updated.id !== original.id)
    assert.deepEqual(await call('update', patch), updated)
    const { item } = await call('get', { ledgerId, id: updated.id })
    assert.equal(item.note, original.note)
    assert.equal(item.source, original.source)
    assert.equal(item.detail, original.detail)
    assert.equal(item.suggestedBot, original.suggestedBot)
    assert.deepEqual(item.attachmentLinks, [...original.attachmentLinks!, link])
    assert.equal((await ctrl.handleLoad()).itemChats?.[item.id]?.dev, 'linked')
    assert.equal((await call('update', { ...patch, requestId: 'gone' })).code, 'NOT_FOUND')
    const revMismatch = await call('update', { ...patch, id: item.id, requestId: 'stale-update' })
    assert.equal(revMismatch.code, 'REV_CONFLICT')
    assert.equal(revMismatch.latest.rev, item.rev)
    const review = await call('add', { ledgerId, requestId: 'review', items: [{ title: 'Review', links: [link] }] })
    assert.equal(review.results[0].status, 'needs_review')
    assert.equal(review.results[0].candidates.length, 2)
    const complete = { ledgerId, id: second.id, expectedRev: second.rev, requestId: 'c', section: 'done' }
    const done = await call('set_status', complete)
    assert.deepEqual(await call('set_status', complete), done)
    assert.equal((await call('get', { ledgerId, id: done.id })).item.checked, true)
    const sameStatusIno = statSync(file).ino
    assert.deepEqual(await call('set_status', { ...complete, requestId: 'again', expectedRev: done.rev }), done)
    assert.equal(statSync(file).ino, sameStatusIno)
    const stale = await call('set_status', { ...complete, requestId: 'stale' })
    assert.equal(stale.code, 'REV_CONFLICT')
    assert.equal(stale.latest.rev, done.rev)
    const duplicate = await call('add', { ledgerId, requestId: 'd', items: [{ title: 'Second' }] })
    assert.equal(duplicate.results[0].status, 'already_done')
    const reopened = await call('set_status', { ...complete, id: done.id, requestId: 'e', expectedRev: done.rev, section: 'doing' })
    const doing = (await call('get', { ledgerId, id: reopened.id })).item
    assert.equal(doing.checked, false)
    assert.equal(doing.section, 'doing')
    assert.deepEqual((await ctrl.handleLoad()).pendingChanges, manual.pendingChanges)
    await ctrl.handleSaveSettings({ todoFilePath: join(dir, 'other.md') })
    assert.equal((await call('add', add)).code, 'LEDGER_CHANGED')
    assert.equal((await call('get', target)).code, 'LEDGER_CHANGED')
    ctrl.stop()
    if (!server) {
      const restarted = create(port)
      try {
        await restarted.start()
        assert.equal(restarted.mcpPort, port)
      } finally {
        restarted.stop()
      }
    }
  } finally {
    cleanup()
  }
})

test('v0.7: schemas and canonical anchors distinguish shared pages and individual resources', () => {
  function check(value: unknown) {
    if (!value || typeof value !== 'object') return
    const obj = value as Record<string, unknown>
    if (obj.type === 'array') assert.ok(obj.items)
    assert.equal(obj.pattern, undefined)
    Object.values(obj).forEach(check)
  }
  for (const tool of agentTools) {
    check(tool.inputSchema)
    assert.match(tool.description, /Agent Todos.*agent-todos.*TODO.*待办/)
  }
  for (const path of ['wiki/abc', 'docx/123', 'sheets/XYZ', 'base/a', 'wiki/abc?messageId=41', 'chat?openChatId=A']) {
    assert.equal(canonicalAnchor('https://acme.feishu.cn/' + path), undefined)
  }
  for (const url of [
    'https://github.com/test/app/pull/8', 'https://gitlab.com/repo/my-app/-/merge_requests/42',
    'https://code.example.com/org/project/issues/3', 'https://acme.feishu.cn/minutes/abc',
    'https://applink.feishu.cn/client/chat/open?openChatId=oc_12&position=11',
    'https://applink.feishu.cn/client/chat/open?messageId=om_9',
    'https://applink.feishu.cn/client/chat/open?threadId=thread42',
    'https://vc.feishu.cn/j/123456'
  ]) {
    const key = canonicalAnchor(url)
    assert.ok(key)
    assert.equal(canonicalAnchor(url + (url.includes('?') ? '&' : '?') + 'from=app#tab'), key)
  }
  assert.ok(canonicalAnchor('https://github.com/test/app/pull/8') !== canonicalAnchor('https://github.com/test/app/issues/8'))
  // 兼容飞书真实下划线/小写参数与 larkoffice.com 会议链接
  assert.equal(
    canonicalAnchor('https://applink.feishu.cn/client/thread/open?open_chat_id=oc_1&open_thread_id=omt_9&thread_position=-1'),
    canonicalAnchor('https://applink.feishu.cn/client/thread/open?openThreadId=omt_9')
  )
  assert.equal(
    canonicalAnchor('https://applink.feishu.cn/client/chat/open?open_chat_id=oc_1&position=42'),
    canonicalAnchor('https://applink.feishu.cn/client/chat/open?openChatId=oc_1&position=42')
  )
  assert.equal(
    canonicalAnchor('https://applink.larkoffice.com/client/vctab/open?source=chat&action=detail&meetingId=7719360034582055957'),
    canonicalAnchor('https://applink.larkoffice.com/client/vctab/open?meeting_id=7719360034582055957')
  )
})

test('v0.7: full ledger lookup, atomic validation, concurrent writes and restart receipts', async () => {
  const { file, ctrl, cleanup, create, storage } = fixture()
  const link = { label: 'Meeting', url: 'https://acme.feishu.cn/minutes/abc' }
  const shared = { label: 'Doc', url: 'https://acme.feishu.cn/wiki/page' }
  const content = '## 🟡 Todo\n- [ ] **Long item**: ' + 'x'.repeat(780000) +
    '\n- [ ] **Hidden tail**: needle → [Meeting](' + link.url + ')\n- [x] **Done**: https://github.com/a/b/pull/5\n'
  writeFileSync(file, content)
  try {
    const board = await ctrl.handleLoad()
    assert.equal(board.truncated, true)
    assert.equal(ctrl.mcpPort, undefined)
    const call = ctrl.callAgentTool
    const { ledgerId, total } = await call('agent_todos_search', { query: 'needle', sections: ['todo'] })
    assert.equal(total, 1)
    const add = { ledgerId, requestId: 'add', items: [{ title: 'Hidden   tail', detail: 'needle' }] }
    const result = await call('agent_todos_add', add)
    assert.match(JSON.stringify(result.results), /duplicate/)
    assert.equal(readFileSync(file, 'utf8'), content)
    const byLink = await call('agent_todos_add', { ...add, requestId: 'anchor', items: [{ title: 'Meeting', links: [link] }] })
    assert.deepEqual(byLink.results, result.results)
    const closed = await call('agent_todos_add', {
      ledgerId, requestId: 'closed', items: [{ title: 'Closed PR', links: [{ label: 'PR', url: 'https://github.com/a/b/pull/5?tab=files' }] }]
    })
    assert.match(JSON.stringify(closed.results), /already_done/)

    for (const input of [
      { ...add, filePath: '/tmp/not-allowed' }, { ...add, items: [] }, { ...add, items: Array(21).fill({ title: 'test' }) },
      { ...add, items: [{ title: 'inject', note: 'x' }] }, { ...add, items: [{ title: 'closed', section: 'done' }] },
      { ...add, items: [{ title: 'bad link', links: [{ label: 'x', url: 'javascript:alert(1)' }] }], requestId: 'bad' }
    ]) {
      assert.equal((await call('agent_todos_add', input)).code, 'INVALID_ARGUMENTS')
    }
    for (const args of [{ sections: ['bad'] }, { limit: 51 }, { cursor: '-1' }, { limit: 1.5 }, { filePath: file }]) {
      assert.equal((await call('agent_todos_list', args)).code, 'INVALID_ARGUMENTS')
    }
    assert.equal((await call('agent_todos_update', { ledgerId, id: 'x', requestId: 'test', expectedRev: 'rev', patch: { note: '' } })).code, 'INVALID_ARGUMENTS')
    assert.equal((await call('agent_todos_delete', {})).code, 'UNKNOWN_TOOL')
    const invalid = await call('agent_todos_add', {
      ledgerId, requestId: 'malformed', items: [{ title: 'valid' }, { title: 'bad', source: 'unbalanced (' }]
    })
    assert.equal(invalid.code, 'WRITE_CONFLICT')
    assert.equal(readFileSync(file, 'utf8'), content)
    const additions = { ledgerId, requestId: 'same', items: [
      { title: 'one', links: [shared] }, { title: 'two', links: [shared] }
    ] }
    const [a, b] = await Promise.all([call('agent_todos_add', additions), call('agent_todos_add', additions)])
    assert.deepEqual(a, b)
    assert.equal(JSON.stringify(a).match(/created/g)?.length, 2)
    const ino = statSync(file).ino
    ctrl.stop()
    const next = create()
    try {
      await next.start()
      assert.deepEqual(await next.callAgentTool('agent_todos_add', additions), a)
      assert.equal(statSync(file).ino, ino)
      assert.equal((await next.callAgentTool('agent_todos_add', { ...add, requestId: 'same' })).code, 'REQUEST_ID_CONFLICT')
      assert.equal((storage.get('agentWriteReceipts') as unknown[]).length, 4)
    } finally {
      next.stop()
    }
  } finally {
    cleanup()
  }
})
