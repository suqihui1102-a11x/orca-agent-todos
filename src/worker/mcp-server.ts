import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { addGuidance, agentTools, isReadOnlyTool, type ToolResult } from './agent-tools'

const versions = ['2025-06-18', '2025-03-26', '2024-11-05']
const maxBytes = 256 * 1024
const maxBatchSize = 20
const maxResponseBytes = 4 * 1024 * 1024
const writeReserve = 32 * 1024
const responseLimit = 'Response byte limit exceeded'
const batchStopped = 'Batch stopped: ' + responseLimit
type CallTool = (name: string, args: unknown, receiptBudget: number) => Promise<ToolResult>

function error(code: number, message: string, id: unknown = null) {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

function validId(id: unknown): boolean {
  return typeof id === 'string' || Number.isSafeInteger(id)
}

async function rpc(input: unknown, res: ServerResponse, callTool: CallTool, budget: number | undefined) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return error(-32600, 'Invalid Request')
  const { jsonrpc, id, method, params } = input as Record<string, unknown>
  if (jsonrpc !== '2.0' || typeof method !== 'string' ||
      (id !== undefined && !validId(id))) {
    return error(-32600, 'Invalid Request')
  }
  if (id === undefined) return
  if (budget === undefined) return error(-32000, batchStopped, id)
  if (params !== undefined && (!params || typeof params !== 'object' || Array.isArray(params))) {
    return error(-32602, 'Invalid params', id)
  }
  const args = (params ?? {}) as Record<string, unknown>
  let result: unknown
  switch (method) {
    case 'initialize':
      res.setHeader('Mcp-Session-Id', randomUUID())
      result = {
        protocolVersion: versions.find((v) => v === args.protocolVersion) ?? versions[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'agent-todos', version: '0.7.2' },
        instructions: 'Agent Todos / 待办: List or search first. Use ledgerId, the latest rev as expectedRev, and a unique requestId per write. Retry only identical requests. Owner notes are read-only. ' + addGuidance
      }
      break
    case 'ping':
      result = {}
      break
    case 'tools/list':
      result = { tools: agentTools }
      break
    case 'tools/call': {
      if (typeof args.name !== 'string') return error(-32602, 'Invalid params', id)
      if (!isReadOnlyTool(args.name) && budget < writeReserve) return error(-32000, responseLimit, id)
      const payload = await callTool(args.name, args.arguments === undefined ? {} : args.arguments, budget)
      if (payload.code === 'RESPONSE_LIMIT') return error(-32000, responseLimit, id)
      result = { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: !payload.ok }
      break
    }
    default:
      return error(-32601, 'Method not found', id)
  }
  return { jsonrpc: '2.0', id, result }
}

async function handle(req: IncomingMessage, res: ServerResponse, callTool: CallTool) {
  const { host, origin } = req.headers
  const port = req.socket.localPort
  if (origin !== undefined || (host !== '127.0.0.1:' + port && host !== 'localhost:' + port) ||
      req.headersDistinct.host?.length !== 1) {
    return res.writeHead(403).end()
  }
  if (req.url !== '/mcp') return res.writeHead(404).end()
  if (req.method === 'DELETE') return res.writeHead(204).end()
  if (req.method !== 'POST') return res.writeHead(405, { Allow: 'POST, DELETE' }).end()
  const version = req.headers['mcp-protocol-version']
  if (version !== undefined && (typeof version !== 'string' || !versions.includes(version))) {
    return res.writeHead(400).end()
  }
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return res.writeHead(415).end()
  }
  if (Number(req.headers['content-length']) > maxBytes) return res.writeHead(413, { Connection: 'close' }).end()
  const chunks: Buffer[] = []
  let size = 0
  // 超限时先发完 413，再由 Connection: close 关闭连接。
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > maxBytes) return res.writeHead(413, { Connection: 'close' }).end()
    chunks.push(chunk)
  }

  res.setHeader('Content-Type', 'application/json')
  const json = Buffer.concat(chunks).toString('utf8')
  let body: unknown
  try {
    body = JSON.parse(json)
  } catch {
    return res.writeHead(400).end(JSON.stringify(error(-32700, 'Parse error')))
  }
  const requests: unknown[] = Array.isArray(body) ? body : [body]
  if (!requests.length) return res.end(JSON.stringify(error(-32600, 'Invalid Request')))
  if (requests.length > maxBatchSize) return res.writeHead(413).end(JSON.stringify(error(-32600, 'Batch too large')))
  const replies: string[] = []
  // 先按实际 ID 预留每条错误回执和数组标点。写工具只能使用扣除这些开销后的预算。
  const reserves = requests.map((request) => {
    const id = (request as { id?: unknown } | null)?.id
    return Buffer.byteLength(JSON.stringify(error(-32000, batchStopped, validId(id) ? id : null)))
  })
  let remaining = maxResponseBytes - (Array.isArray(body) ? requests.length + 1 : 0)
  for (const reserve of reserves) remaining -= reserve
  let exhausted = false
  for (const [i, request] of requests.entries()) {
    const reply = await rpc(request, res, callTool, exhausted ? undefined : remaining)
    remaining += reserves[i]
    if (!reply) continue
    const encoded = JSON.stringify(reply)
    const bytes = Buffer.byteLength(encoded)
    if (bytes > remaining) {
      exhausted = true
      const rejected = JSON.stringify(error(-32000, responseLimit, reply.id))
      remaining -= Buffer.byteLength(rejected)
      replies.push(rejected)
    } else {
      if ('error' in reply && reply.error.code === -32000) exhausted = true
      remaining -= bytes
      replies.push(encoded)
    }
  }
  if (!replies.length) return res.writeHead(202).end()
  res.end(Array.isArray(body) ? '[' + replies.join(',') + ']' : replies[0])
}

export function createMcpServer(callTool: CallTool) {
  return createServer((req, res) => {
    void handle(req, res, callTool).catch(() => {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  })
}

export async function startMcpServer(port: number, callTool: CallTool) {
  const server = createMcpServer(callTool)
  await new Promise<void>((resolve, reject) => {
    server.on('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  const address = server.address()
  return {
    port: address && typeof address !== 'string' ? address.port : port,
    close() {
      server.close()
      server.closeAllConnections()
    }
  }
}
