import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { agentTools, type ToolResult } from './agent-tools'

const versions = ['2025-06-18', '2025-03-26', '2024-11-05']
const maxBytes = 256 * 1024
type CallTool = (name: string, args: unknown) => Promise<ToolResult>

function error(code: number, message: string, id: unknown = null) {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

async function rpc(input: unknown, res: ServerResponse, callTool: CallTool) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return error(-32600, 'Invalid Request')
  const { jsonrpc, id, method, params } = input as Record<string, unknown>
  if (jsonrpc !== '2.0' || typeof method !== 'string' ||
      (id !== undefined && id !== null && typeof id !== 'string' && typeof id !== 'number')) {
    return error(-32600, 'Invalid Request')
  }
  if (id === undefined) return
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
        serverInfo: { name: 'agent-todos', version: '0.7.0' },
        instructions: 'Agent Todos / 待办: List or search first. Use ledgerId, the latest rev as expectedRev, and a unique requestId per write. Retry only identical requests. Owner notes are read-only.'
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
      const payload = await callTool(args.name, args.arguments === undefined ? {} : args.arguments)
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
  let body: unknown
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return res.writeHead(400).end(JSON.stringify(error(-32700, 'Parse error')))
  }
  const requests: unknown[] = Array.isArray(body) ? body : [body]
  if (!requests.length) return res.end(JSON.stringify(error(-32600, 'Invalid Request')))
  const replies = []
  for (const request of requests) {
    const reply = await rpc(request, res, callTool)
    if (reply) replies.push(reply)
  }
  if (!replies.length) return res.writeHead(202).end()
  res.end(JSON.stringify(Array.isArray(body) ? replies : replies[0]))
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
