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
    ctrl, file, dir, create, events, storage, orca,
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
      ...(server ? { createConnection: () => memoryConnection(server, port) } : { agent: false }),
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
    let port = ctrl.mcpPort ?? 47921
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
    for (const protocolVersion of ['2025-06-18', '2025-03-26', '2024-11-05', 'unknown']) {
      const init = await http(port, { ...ping, method: 'initialize', params: { protocolVersion } })
      assert.ok(init.headers['mcp-session-id'])
      const { result } = JSON.parse(init.body)
      assert.equal(result.protocolVersion, protocolVersion === 'unknown' ? '2025-06-18' : protocolVersion)
      assert.deepEqual(result.serverInfo, { name: 'agent-todos', version: '0.7.2' })
      assert.deepEqual(result.capabilities, { tools: { listChanged: false } })
      assert.match(result.instructions, /clear action.*@mentions.*greetings/)
    }
    const notice = await http(port, initialized)
    assert.equal(notice.status, 202)
    assert.equal(notice.body, '')
    const batch = await http(port, [initialized, ping, { ...ping, id: 'tools', method: 'tools/list' }], { 'Mcp-Session-Id': 'stale' })
    const replies = JSON.parse(batch.body)
    assert.equal(replies.length, 2)
    assert.deepEqual(replies[0], { jsonrpc: '2.0', id: 0, result: {} })
    assert.equal(replies[1].result.tools.length, 6)
    const addTool = replies[1].result.tools.find((tool: { name: string }) => tool.name === 'agent_todos_add')
    assert.match(addTool.description, /clear action.*@mentions.*greetings/)
    await ctrl.handleSaveSettings({ agentAccess: 'off' })
    assert.equal(ctrl.mcpPort, undefined)
    assert.equal((await ctrl.callAgentTool('agent_todos_list', {})).code, 'ACCESS_DENIED')
    if (!server) await assert.rejects(http(port, ping), /ECONNREFUSED/)
    await ctrl.handleSaveSettings({ agentAccess: 'read' })
    if (!server) {
      assert.ok(ctrl.mcpPort)
      port = ctrl.mcpPort
    }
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
    const loadedPending = (await ctrl.handleLoad()).pendingChanges
    assert.equal(loadedPending.length, 1)
    assert.deepEqual(
      { ...loadedPending[0], sealIds: undefined },
      { ...manual.pendingChanges[0], afterRev: '', noteOwnerId: updated.id, noteEpoch: 1, sealIds: undefined }
    )
    assert.equal(loadedPending[0].sealIds?.length, 1)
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

test('MCP rejects invalid versions, ids and oversized batches before executing tools', async () => {
  let calls = 0
  const server = createMcpServer(async () => ({ ok: true, calls: ++calls }))
  const http = send.bind(null, server, 47921)
  const call = { ...ping, method: 'tools/call', params: { name: 'agent_todos_add' } }
  assert.equal((await http(call, { 'MCP-Protocol-Version': 'unknown' })).status, 400)
  assert.equal((await http(Array(21).fill(call))).status, 413)
  for (const id of [null, 1.5, Number.MAX_SAFE_INTEGER + 1, false, {}, []]) {
    const response = JSON.parse((await http({ ...call, id })).body)
    assert.equal(response.error.code, -32600)
    assert.equal(response.id, null)
  }
  const infiniteId = JSON.stringify(call).replace('"id":0', '"id":1e999')
  assert.equal(JSON.parse((await http(infiniteId)).body).error.code, -32600)
  assert.equal((await http({ ...call, id: undefined })).status, 202)
  assert.equal(calls, 0)
  const batch = Array.from({ length: 20 }, (_, id) => ({ ...call, id }))
  assert.equal((await http(batch, { 'MCP-Protocol-Version': '2025-06-18' })).status, 200)
  assert.equal(calls, 20)
})

test('MCP retains earlier replies and stops tools at the cumulative UTF-8 response limit', async () => {
  const text = '界'.repeat(260000)
  let calls = 0
  const server = createMcpServer(async () => ({ ok: true, text, calls: ++calls }))
  const batch = Array.from({ length: 20 }, (_, id) => ({ ...ping, id, method: 'tools/call', params: { name: 'agent_todos_get' } }))
  const single = await send(server, 47921, batch[0])
  assert.equal(JSON.parse(JSON.parse(single.body).result.content[0].text).text.length, text.length)
  calls = 0
  const response = await send(server, 47921, batch)
  const replies = JSON.parse(response.body)
  assert.ok(Buffer.byteLength(response.body) <= 4 * 1024 * 1024)
  assert.equal(replies.length, 20)
  assert.equal(calls, 6)
  assert.equal(replies[4].result.isError, false)
  assert.equal(replies[5].error.code, -32000)
  assert.match(replies[19].error.message, /stopped/)
})

test('explicit PR anchors beat content matches even for repositories named like shared pages', async () => {
  for (const repo of ['docs', 'wiki', 'base']) {
    for (const kind of ['pull', 'pulls', 'pull_requests', 'merge_requests', 'mr', 'pr', 'issues', 'issue']) {
      assert.ok(canonicalAnchor('https://example.org/team/' + repo + '/' + kind + '/1'))
    }
    assert.equal(canonicalAnchor('https://example.org/' + repo + '/page?messageId=1'), undefined)
  }
  const { ctrl, file, cleanup } = fixture()
  try {
    writeFileSync(file, '## Todo\n- [x] **Review** → [PR](https://github.com/org/docs/pull/1)\n')
    const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
    const items = [2, 1, 3, 2].map((n) => ({
      title: 'Review', links: [{ label: 'PR', url: 'https://github.com/org/docs/pull/' + n }]
    }))
    const { results } = await ctrl.callAgentTool('agent_todos_add', { ledgerId, requestId: 'prs', items })
    assert.deepEqual((results as { status: string }[]).map((r) => r.status), ['created', 'already_done', 'created', 'duplicate'])
  } finally {
    cleanup()
  }
})

test('batch add remaps existing duplicate, already_done and needs_review receipts and both chats', async () => {
  const { ctrl, file, storage, cleanup } = fixture()
  const one = { label: 'first', url: 'https://example.org/repo/issues/1' }
  const two = { label: 'second', url: 'https://example.org/repo/issues/2' }
  try {
    // 勾选项尚在普通分区，写盘时会排到另一条同种子任务之后。
    writeFileSync(file, '## 🟡 Todo\n- [x] **Review**: start\n  > [first](' + one.url +
      ')\n- [ ] **Review**: start\n  > [second](' + two.url + ')\n')
    const [done, open] = (await ctrl.handleLoad()).items
    assert.equal(open.id, done.id + '_2')
    storage.set('dispatchChats:' + hashText(file).slice(0, 16), { items: {
      [done.id]: { bot: { chatId: 'done', updatedAt: 1 } },
      [open.id]: { bot: { chatId: 'open', updatedAt: 2 } }
    } })
    const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
    const { results } = await ctrl.callAgentTool('agent_todos_add', {
      ledgerId, requestId: 'remap', items: [{ title: 'New' }, { title: 'A', links: [one] },
        { title: 'B', links: [two] }, { title: 'Both', links: [one, two] }]
    })
    assert.ok(Array.isArray(results))
    assert.deepEqual(results.slice(1), [
      { status: 'already_done', matchedId: open.id },
      { status: 'duplicate', matchedId: done.id },
      { status: 'needs_review', candidates: [open.id, done.id] }
    ])
    const board = await ctrl.handleLoad()
    assert.equal(board.items.find((i) => i.checked)?.id, open.id)
    assert.deepEqual(board.itemChats, { [open.id]: { bot: 'done' }, [done.id]: { bot: 'open' } })
  } finally {
    cleanup()
  }
})

test('MCP add rejects bare mentions atomically and accepts actions with mentions', async () => {
  const { ctrl, file, cleanup } = fixture()
  try {
    const original = '## Todo\n- [ ] **Keep**\n'
    writeFileSync(file, original)
    const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
    const action = { title: 'Reply to @alice about release timeline' }
    for (const title of ['@alice @bob', '<at id="1">Alice</at>', '<at id="1"/>', '@张三、@李四！', '@Renée, @bob-2']) {
      const result = await ctrl.callAgentTool('agent_todos_add', {
        ledgerId, requestId: 'invalid-' + title, items: [action, { title }]
      })
      assert.equal(result.code, 'INVALID_ARGUMENTS')
      assert.match(String(result.message), /^items\[1\]\.title:/)
      assert.equal(readFileSync(file, 'utf8'), original)
    }
    const items = [action, { title: '排查 @张三 反馈的接口超时' }, { title: '@张三请确认排期' },
      { title: '<at id="1" /> please review the draft' }]
    const { results } = await ctrl.callAgentTool('agent_todos_add', { ledgerId, requestId: 'actions', items })
    assert.deepEqual((results as { status: string }[]).map((r) => r.status), items.map(() => 'created'))
    for (const { title } of items) assert.ok(readFileSync(file, 'utf8').includes(title))
  } finally {
    cleanup()
  }
})

test('MCP and panel reject lossy UTF-8 or stray notes attaching to untouched entries', async () => {
  const { ctrl, file, cleanup } = fixture()
  try {
    const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
    for (const bad of ['\ud800', '\udfff']) {
      const invalid = await ctrl.callAgentTool('agent_todos_add', { ledgerId, requestId: 'bad', items: [{ title: 'T', detail: bad }] })
      assert.equal(invalid.code, 'INVALID_ARGUMENTS')
      assert.match((await ctrl.handleUpsert({ title: bad, section: 'todo' })).conflict ?? '', /UTF-8/)
    }
    const board = await ctrl.handleUpsert({ title: 'Valid 🚀', section: 'todo' })
    assert.equal(board.docHash, hashText(readFileSync(file, 'utf8')))
    assert.equal(board.items[0].title, 'Valid 🚀')
    const original = '## 🟡 Todo\n- [ ] **Keep**\n<!-- No items -->\n  - 📝 Note: stray\n'
    writeFileSync(file, original)
    const result = await ctrl.callAgentTool('agent_todos_add', { ledgerId, requestId: 'stray', items: [{ title: 'New' }] })
    assert.equal(result.code, 'WRITE_CONFLICT')
    assert.match((await ctrl.handleUpsert({ title: 'New', section: 'urgent' })).conflict ?? '', /round-trip/)
    assert.equal(readFileSync(file, 'utf8'), original)
  } finally {
    cleanup()
  }
})

test('MCP reserves escaped response IDs and stops a near-limit batch before any write', async () => {
  const limit = 4 * 1024 * 1024
  const calls: string[] = []
  const server = createMcpServer(async (name) => {
    calls.push(name)
    return { ok: true, text: name === 'agent_todos_get' ? 'x'.repeat(limit - 44000) : 'saved' }
  })
  const get = { ...ping, method: 'tools/call', params: { name: 'agent_todos_get' } }
  const write = { ...get, id: 1, params: { name: 'agent_todos_add', arguments: { title: 'y'.repeat(50000) } } }
  const tail = { ...ping, id: '界"'.repeat(4000) }
  const response = await send(server, 47921, [get, write, tail])
  const replies = JSON.parse(response.body)
  assert.ok(Buffer.byteLength(response.body) <= limit)
  assert.equal(replies[0].result.isError, false)
  assert.equal(replies[1].error.code, -32000)
  assert.equal(replies[2].id, tail.id)
  assert.match(replies[2].error.message, /stopped/)
  assert.deepEqual(calls, ['agent_todos_get'])
  const enough = await send(server, 47921, [get, write])
  assert.equal(JSON.parse(enough.body)[1].result.isError, false)
  assert.deepEqual(calls, ['agent_todos_get', 'agent_todos_get', 'agent_todos_add'])
})

test('an unusually large needs_review receipt is rejected before an accompanying add reaches disk', async () => {
  const { ctrl, file, storage, cleanup } = fixture()
  try {
    const original = '## Todo\n' + '- [ ] **Review**\n'.repeat(2400)
    writeFileSync(file, original)
    const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
    const server = createMcpServer(async (name, args, budget) => {
      if (name === 'agent_todos_get') return { ok: true, text: 'x'.repeat(4 * 1024 * 1024 - 40000) }
      return ctrl.callAgentTool(name, args, budget)
    })
    const args = { ledgerId, requestId: 'large', items: [{ title: 'New' }, { title: 'Review' }] }
    const get = { ...ping, method: 'tools/call', params: { name: 'agent_todos_get' } }
    const write = { ...get, id: 1, params: { name: 'agent_todos_add', arguments: args } }
    const response = await send(server, 47921, [get, write])
    assert.equal(JSON.parse(response.body)[1].error.code, -32000)
    assert.equal(readFileSync(file, 'utf8'), original)
    assert.equal(storage.has('agentWriteReceipts'), false)
    const retried = await send(server, 47921, write)
    const payload = JSON.parse(JSON.parse(retried.body).result.content[0].text)
    assert.equal(payload.results[0].status, 'created')
    assert.equal(payload.results[1].candidates.length, 2400)
  } finally {
    cleanup()
  }
})

test('a 40 KiB chat storage error stays in the log and fits a near-limit MCP batch receipt', async () => {
  const { ctrl, file, storage, orca, cleanup } = fixture()
  try {
    writeFileSync(file, '## Todo\n- [ ] **Start**\n')
    const [item] = (await ctrl.handleLoad()).items
    const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
    const key = 'dispatchChats:' + hashText(file).slice(0, 16)
    storage.set(key, { items: { [item.id]: { bot: { chatId: 'chat', updatedAt: 1 } } } })
    const detail = 'x'.repeat(40 * 1024)
    const logs: string[] = []
    orca.log = (message) => { logs.push(message) }
    const { set } = orca.storage
    orca.storage.set = async (k, value) => {
      if (k === key) throw new Error(detail)
      await set(k, value)
    }
    const server = createMcpServer(async (name, args, budget) => {
      if (name === 'agent_todos_get') return { ok: true, text: 'x'.repeat(4 * 1024 * 1024 - 36000) }
      return ctrl.callAgentTool(name, args, budget)
    })
    const get = { ...ping, method: 'tools/call', params: { name: 'agent_todos_get' } }
    const update = { ...get, id: 1, params: { name: 'agent_todos_update', arguments: {
      ledgerId, requestId: 'rename', id: item.id, expectedRev: item.rev, patch: { title: 'Updated' }
    } } }
    const response = await send(server, 47921, [get, update])
    assert.equal(response.status, 200)
    const reply = JSON.parse(response.body)[1]
    assert.equal(reply.error, undefined)
    const payload = JSON.parse(reply.result.content[0].text)
    assert.ok(payload.ok)
    assert.equal(payload.warning, 'Chat bindings queued in memory; storage update failed.')
    assert.equal(Buffer.byteLength(payload.warning), 54)
    assert.ok(logs.some((log) => log.includes(detail)))
    assert.equal((await ctrl.handleLoad()).items[0].title, 'Updated')
  } finally {
    cleanup()
  }
})

test('unanchored dedupe matches are isolated from later additions in the same batch', async () => {
  const { ctrl, file, cleanup } = fixture()
  try {
    writeFileSync(file, '## Todo\n- [ ] **Review** → [PR](https://github.com/org/repo/pull/1)\n')
    const [existing] = (await ctrl.handleLoad()).items
    const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
    const res = await ctrl.callAgentTool('agent_todos_add', {
      ledgerId,
      requestId: 'batch-iso',
      items: [
        { title: 'Review' },
        { title: 'Review', links: [{ label: 'PR', url: 'https://github.com/org/repo/pull/2' }] }
      ]
    })
    assert.equal(res.ok, true)
    const results = res.results as { status: string; matchedId?: string }[]
    assert.equal(results[0].status, 'duplicate')
    assert.equal(results[0].matchedId, existing.id)
    assert.equal(results[1].status, 'created')
  } finally {
    cleanup()
  }
})

test('search pages across 50 matches with filters and reports the first invalid field without its value', async () => {
  const { file, ctrl, cleanup } = fixture()
  try {
    writeFileSync(file, '## 🔴 Urgent\n- [ ] **Match skipped**\n## 🟡 Todo\n- [ ] **Other**\n' +
      Array.from({ length: 53 }, (_, i) => '- [ ] **Match ' + i + '**\n').join(''))
    const call = ctrl.callAgentTool
    const args = { query: 'match', urls: [], sections: ['todo'], limit: 50 }
    const first = await call('agent_todos_search', args)
    assert.equal(first.total, 53)
    assert.equal(first.nextCursor, '50')
    const last = await call('agent_todos_search', { ...args, cursor: first.nextCursor })
    assert.ok(Array.isArray(first.items) && Array.isArray(last.items))
    assert.equal(first.items.length, 50)
    assert.equal(last.nextCursor, undefined)
    assert.deepEqual(last.items.map((item) => (item as { title: string }).title), ['Match 50', 'Match 51', 'Match 52'])
    for (const patch of [{ cursor: '01' }, { limit: 51 }, { limit: 0 }]) {
      const invalid = await call('agent_todos_search', { ...args, ...patch })
      assert.equal(invalid.code, 'INVALID_ARGUMENTS')
      assert.match(String(invalid.message), /^(cursor|limit):/)
    }
    for (const url of ['https://example.com/private)', 'https://example.com/(private', { private: true }]) {
      const invalid = await call('agent_todos_add', {
        ledgerId: first.ledgerId, requestId: 'bad', items: [{ title: 'a' }, { title: 'b', links: [{ url }] }]
      })
      assert.equal(invalid.code, 'INVALID_ARGUMENTS')
      assert.match(String(invalid.message), /^items\[1\]\.links\[0\]\.url:/)
      assert.ok(!String(invalid.message).includes('private'))
    }
  } finally {
    cleanup()
  }
})

test('MCP round-trips literal notes, stars and label brackets, including a default link label', async () => {
  const { ctrl, cleanup } = fixture()
  try {
    const call = ctrl.callAgentTool
    const { ledgerId } = await call('agent_todos_list', {})
    const title = 'Review | Note: *.ts *'
    const source = 'Team (release) | Note: alpha'
    const urls = ['https://example.com/(a)', 'https://example.com/b']
    const result = await call('agent_todos_add', {
      ledgerId, requestId: 'add', items: [{ title, source, suggestedBot: 'reviewer',
        links: [{ url: urls[0], label: '[P0]\nRelease' }, { url: urls[1] }] }]
    })
    assert.ok(result.ok, String(result.message))
    const [item] = (await ctrl.handleLoad()).items
    assert.equal(item.title, title)
    assert.equal(item.source, source)
    assert.equal(item.note, '')
    assert.equal(item.suggestedBot, 'reviewer')
    assert.deepEqual(item.links, [{ label: '[P0] Release', url: urls[0] }, { label: 'Link', url: urls[1] }])
    const patch = { appendLinks: [{ url: 'https://example.com/c' }] }
    const updated = await call('agent_todos_update', { ledgerId, id: item.id, expectedRev: item.rev, requestId: 'edit', patch })
    assert.ok(updated.ok)
    assert.equal((await ctrl.handleLoad()).items[0].links.at(-1)?.label, 'Link')
  } finally {
    cleanup()
  }
})

test('no-op updates preserve ledger inode, timestamp and broadcast count, and still replay receipts', async () => {
  const { ctrl, file, cleanup, events } = fixture()
  try {
    const text = '# Tasks\n> Last updated: 2024-01-01 12:00\n## 🟡 Todo\n- [ ] **Review** → [Doc](https://example.com/doc)\n'
    writeFileSync(file, text)
    const before = statSync(file)
    const [item] = (await ctrl.handleLoad()).items
    const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
    const args = { ledgerId, id: item.id, expectedRev: item.rev, requestId: 'noop', patch: {} }
    const count = events.length
    const update = (input: unknown) => ctrl.callAgentTool('agent_todos_update', input)
    const ok = { ok: true, id: item.id, rev: item.rev }
    assert.deepEqual(await update(args), ok)
    assert.deepEqual(await update({ ...args, requestId: 'same', patch: {
      title: 'Review', appendLinks: [{ url: 'https://example.com/doc' }]
    } }), ok)
    assert.equal(events.length, count)
    assert.equal(readFileSync(file, 'utf8'), text)
    assert.equal(statSync(file).ino, before.ino)
    assert.equal(statSync(file).mtimeMs, before.mtimeMs)
    const conflict = await update({ ...args, patch: { title: 'Changed' } })
    assert.equal(conflict.code, 'REQUEST_ID_CONFLICT')
    assert.ok(conflict.message)
    assert.ok((await update({ ...args, requestId: 'real', patch: { title: 'Changed' } })).ok)
    assert.deepEqual(await update(args), ok)
  } finally {
    cleanup()
  }
})

test('detail updates preserve timestamp-only owner notes and legacy attachments on disk', async () => {
  const { ctrl, file, cleanup } = fixture()
  try {
    writeFileSync(file, '## Todo\n- [ ] `[12-22 10:00]` | Note: check budget\n' +
      '- [ ] **Review** · assign `planner` → [C:\\](https://example.com/b)\n')
    const { ledgerId } = await ctrl.callAgentTool('agent_todos_list', {})
    for (const item of (await ctrl.handleLoad()).items) {
      const result = await ctrl.callAgentTool('agent_todos_update', {
        ledgerId, id: item.id, requestId: item.id, expectedRev: item.rev, patch: { detail: 'Updated' }
      })
      assert.ok(result.ok)
    }
    const [a, b] = (await ctrl.handleLoad()).items
    assert.equal(a.note, 'check budget')
    assert.equal(a.detail, 'Updated')
    assert.equal(b.detail, 'Updated')
    assert.equal(b.suggestedBot, 'planner')
    assert.deepEqual(b.attachmentLinks, [{ label: 'C:\\', url: 'https://example.com/b' }])
    assert.match(readFileSync(file, 'utf8'), /Note: check budget/)
  } finally {
    cleanup()
  }
})

test('整组设置只读一次，缺项或读取失败时逐键确认并关闭监听，解除冲突后热恢复', async () => {
  const { ctrl, file, create, orca, cleanup } = fixture(0)
  const values: Record<string, string | boolean | number> = {
    todoFilePath: file, language: 'en', defaultBot: '', agentAccess: 'off',
    notifyOnUrgent: false, pollIntervalSec: 5, inboxAutoComplete: false
  }
  const calls: (string | undefined)[] = []
  let fail = false
  orca.settings.get = (async (key?: string) => {
    calls.push(key)
    if (fail && (!key || key === 'agentAccess')) throw new Error('offline')
    return key ? values[key] : { ...values }
  }) as typeof orca.settings.get
  try {
    await ctrl.start()
    assert.deepEqual(calls, [undefined])
    assert.equal(ctrl.mcpPort, undefined)
    values.agentAccess = 'read'
    await ctrl.onSettingsChangedExternal()
    const port = ctrl.mcpPort
    if (port === undefined) {
      assert.match((await ctrl.handleLoad()).mcpWarning ?? '', /listen EPERM/)
      return
    }
    const other = create(port)
    try {
      assert.match((await other.handleLoad()).mcpWarning ?? '', /EADDRINUSE/)
      calls.length = 0
      fail = true
      await ctrl.onSettingsChangedExternal()
      assert.equal(calls.length, 8)
      assert.equal((await ctrl.handleLoad()).config.agentAccess, 'off')
      assert.equal(ctrl.mcpPort, undefined)
      fail = false
      values.agentAccess = 'off'
      await other.onSettingsChangedExternal()
      assert.equal((await other.handleLoad()).mcpWarning, undefined)
      values.agentAccess = 'read-write'
      await other.onSettingsChangedExternal()
      assert.equal(other.mcpPort, port)
      assert.equal((await other.handleLoad()).mcpWarning, undefined)
    } finally {
      other.stop()
    }
  } finally {
    cleanup()
  }
})
