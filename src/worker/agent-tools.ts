import type { JsonValue } from 'orca'
import type { OrcaWorkerApi } from 'orca/worker'
import type { ParsedTodoDoc } from '../parser'
import type { AgentAccess, TodoItem, TodoLink, TodoSection } from '../protocol'
import { canonicalAnchor, createDedupeIndex, itemAnchors } from './dedupe'
import { hashText } from './disk'
import { applyMoveMutation, applyUpsertMutation } from './mutations'

type Schema =
  | { type: 'string'; enum?: string[]; minLength?: number }
  | { type: 'integer'; minimum: number; maximum: number; default: number }
  | { type: 'array'; items: Schema; minItems?: number; maxItems?: number }
  | { type: 'object'; properties: Record<string, Schema>; required: string[]; additionalProperties: false }

const string: Schema = { type: 'string' }
const nonempty: Schema = { type: 'string', minLength: 1 }
const section: Schema = { type: 'string', enum: ['urgent', 'doing', 'todo', 'done'] }
const object = (properties: Record<string, Schema>, required: string[] = []): Schema =>
  ({ type: 'object', properties, required, additionalProperties: false })
const links: Schema = { type: 'array', items: object({ label: string, url: nonempty }, ['label', 'url']) }
const fields = { title: nonempty, source: string, detail: string, suggestedBot: string }
const filters: Record<string, Schema> = {
  sections: { type: 'array', items: section },
  limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 }
}
const write = { ledgerId: nonempty, requestId: nonempty }
const edit = { ...write, id: nonempty, expectedRev: nonempty }
const prefix = 'Agent Todos (agent-todos) · TODO 待办 — '

export const agentTools = [
  {
    name: 'agent_todos_list',
    description: prefix + 'List tasks and get ledgerId, id and rev before writing. 分页查看待办，获取台账和版本标识。',
    inputSchema: object({ ...filters, cursor: nonempty })
  },
  {
    name: 'agent_todos_search',
    description: prefix + 'Search all tasks by text or specific URLs. 按关键词或消息、会议、代码链接搜索全部待办。',
    inputSchema: object({ ...filters, query: string, urls: { type: 'array', items: nonempty } })
  },
  {
    name: 'agent_todos_get',
    description: prefix + 'Read details, links and owner note. 查看详情、附件和只读老板备注。',
    inputSchema: object({ ledgerId: nonempty, id: nonempty }, ['ledgerId', 'id'])
  },
  {
    name: 'agent_todos_add',
    description: prefix + 'Add up to 20 tasks with deduplication. 记下或批量新增待办，自动查重，重试用相同 requestId。',
    inputSchema: object({ ...write, items: {
      type: 'array', minItems: 1, maxItems: 20,
      items: object({ ...fields, section: { type: 'string', enum: ['urgent', 'doing', 'todo'] }, links }, ['title'])
    } }, [...Object.keys(write), 'items'])
  },
  {
    name: 'agent_todos_update',
    description: prefix + 'Patch fields or append links with expectedRev. 按版本修改待办或追加链接，保留老板备注。',
    inputSchema: object({ ...edit, patch: object({ ...fields, appendLinks: links }) }, [...Object.keys(edit), 'patch'])
  },
  {
    name: 'agent_todos_set_status',
    description: prefix + 'Move, complete or reopen with expectedRev. 调整优先级、完成或重新打开待办。',
    inputSchema: object({ ...edit, section }, [...Object.keys(edit), 'section'])
  }
]

// MCP 客户端可绕过 schema 直接发请求，按同一份声明在入口拒绝额外字段及非法类型。
function valid(schema: Schema, value: unknown): boolean {
  switch (schema.type) {
    case 'string':
      return typeof value === 'string' && (!schema.minLength || !!value.trim()) && (!schema.enum || schema.enum.includes(value))
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value) && value >= schema.minimum && value <= schema.maximum
    case 'array':
      return Array.isArray(value) && value.length >= (schema.minItems ?? 0) && value.length <= (schema.maxItems ?? Infinity) &&
        value.every((v) => valid(schema.items, v))
    case 'object':
      return !!value && typeof value === 'object' && !Array.isArray(value) &&
        schema.required.every((k) => Object.hasOwn(value, k)) &&
        Object.entries(value).every(([k, v]) => Object.hasOwn(schema.properties, k) && valid(schema.properties[k], v))
  }
}

type Editable = { title?: string; source?: string; detail?: string; suggestedBot?: string }
type Args = {
  sections?: TodoSection[]; limit?: number; cursor?: string; query?: string; urls?: string[]
  ledgerId: string; requestId: string; id: string; expectedRev: string; section: TodoSection
  items: (Editable & { title: string; section?: TodoSection; links?: TodoLink[] })[]
  patch: Editable & { appendLinks?: TodoLink[] }
}
export type ToolResult = { ok: boolean } & Record<string, JsonValue>
type Receipt = { key: string; hash: string; result: ToolResult }
type Ledger = {
  ledgerId: string
  doc: ParsedTodoDoc
  commit: (items: TodoItem[], targets: TodoItem[]) => { saved?: Map<string, TodoItem>; conflict?: string }
}

function summary({ id, rev, section, checked, timestamp, title, source, suggestedBot, links, note }: TodoItem) {
  return { id, rev, section, checked, timestamp, title, source, suggestedBot, linkCount: links.length, hasNote: !!note }
}

function listItems(name: string, args: Args, { ledgerId, doc }: Ledger): ToolResult {
  const search = name === 'agent_todos_search'
  const query = args.query?.toLowerCase()
  const anchors = new Set(args.urls?.map(canonicalAnchor).filter(Boolean))
  const matches = doc.items.filter((item) => {
    if (args.sections && !args.sections.includes(item.section)) return false
    if (!search || (!query && !args.urls?.length)) return true
    if (query && [item.title, item.detail, item.source, item.suggestedBot, item.note, ...item.links.flatMap((l) => [l.label, l.url])]
      .some((s) => s.toLowerCase().includes(query))) return true
    return anchors.size > 0 && [...itemAnchors(item)].some((key) => anchors.has(key))
  })
  const start = Number(args.cursor ?? 0)
  if (!Number.isSafeInteger(start) || start < 0 || (args.cursor && String(start) !== args.cursor)) {
    return { ok: false, code: 'INVALID_ARGUMENTS' }
  }
  const end = start + (args.limit ?? 20)
  return {
    ok: true, ledgerId, total: matches.length, items: matches.slice(start, end).map(summary),
    ...(!search && end < matches.length ? { nextCursor: String(end) } : {})
  }
}

function addItems(args: Args, { doc, commit }: Ledger): ToolResult {
  const index = createDedupeIndex(doc.items)
  const added: TodoItem[] = []
  const matches: TodoItem[][] = []
  for (const input of args.items) {
    const outcome = applyUpsertMutation({ items: [] }, { ...input, section: input.section ?? 'todo' })
    if (!outcome.items) return { ok: false, code: 'INVALID_ARGUMENTS', message: outcome.error ?? 'Invalid input' }
    const candidate = outcome.items[0]
    candidate.id = 'td_new_' + added.length
    const found = index.match(candidate)
    matches.push(found)
    if (!found.length) {
      added.push(candidate)
      index.add(candidate)
    }
  }
  // 序列化按分区重新排序，回执必须把批内临时 ID 映射到写盘后的真实 ID。
  const { saved, conflict } = added.length ? commit([...added, ...doc.items], added) : { saved: new Map<string, TodoItem>() }
  if (!saved) return { ok: false, code: 'WRITE_CONFLICT', message: conflict ?? 'Save failed' }
  const resolve = (item: TodoItem) => saved.get(item.id) ?? item
  let next = 0
  const results = matches.map((found): JsonValue => {
    if (!found.length) {
      const { id, rev } = resolve(added[next++])
      return { status: 'created', id, rev }
    }
    if (found.length > 1) return { status: 'needs_review', candidates: found.map((item) => resolve(item).id) }
    const item = resolve(found[0])
    return { status: item.checked ? 'already_done' : 'duplicate', matchedId: item.id }
  })
  return { ok: true, results }
}

function editItem(name: string, args: Args, { doc, commit }: Ledger): ToolResult {
  const existing = doc.items.find((item) => item.id === args.id)
  if (!existing) return { ok: false, code: 'NOT_FOUND' }
  if (args.expectedRev !== existing.rev) return { ok: false, code: 'REV_CONFLICT', latest: summary(existing) }
  const { id, rev } = existing
  if (name === 'agent_todos_set_status' && args.section === existing.section && existing.checked === (args.section === 'done')) {
    return { ok: true, id, rev }
  }
  const outcome = name === 'agent_todos_set_status'
    ? applyMoveMutation(doc, { id, section: args.section })
    : applyUpsertMutation(doc, {
        id, section: existing.section,
        title: args.patch.title ?? existing.title,
        suggestedBot: args.patch.suggestedBot ?? existing.suggestedBot,
        source: args.patch.source, detail: args.patch.detail,
        attachmentLinks: args.patch.appendLinks && [...(existing.attachmentLinks ?? []), ...args.patch.appendLinks]
      })
  if (!outcome.items) return { ok: false, code: 'INVALID_ARGUMENTS', message: outcome.error ?? 'Invalid input' }
  const target = outcome.items.find((item) => item.id === id)!
  const result = commit(outcome.items, [target])
  const saved = result.saved?.get(id)
  return saved ? { ok: true, id: saved.id, rev: saved.rev } : { ok: false, code: 'WRITE_CONFLICT', message: result.conflict ?? 'Save failed' }
}

export function createAgentTools(orca: OrcaWorkerApi) {
  const storageKey = 'agentWriteReceipts'
  let receipts: Receipt[] | undefined
  return async function call(name: string, input: unknown, access: AgentAccess, read: () => Ledger): Promise<ToolResult> {
    const writes = !['agent_todos_list', 'agent_todos_search', 'agent_todos_get'].includes(name)
    if (access === 'off' || (writes && access !== 'read-write')) return { ok: false, code: 'ACCESS_DENIED' }
    const tool = agentTools.find((t) => t.name === name)
    if (!tool) return { ok: false, code: 'UNKNOWN_TOOL' }
    if (!valid(tool.inputSchema, input)) return { ok: false, code: 'INVALID_ARGUMENTS' }
    const args = input as Args
    if (writes && !receipts) {
      const stored = await orca.storage.get(storageKey)
      receipts = Array.isArray(stored) ? stored.slice(-50) as Receipt[] : []
    }
    const ledger = read()
    if (name === 'agent_todos_list' || name === 'agent_todos_search') return listItems(name, args, ledger)
    if (args.ledgerId !== ledger.ledgerId) return { ok: false, code: 'LEDGER_CHANGED' }
    if (name === 'agent_todos_get') {
      const item = ledger.doc.items.find((candidate) => candidate.id === args.id)
      return item ? { ok: true, item } : { ok: false, code: 'NOT_FOUND' }
    }

    const key = hashText(JSON.stringify([args.ledgerId, args.requestId]))
    const hash = hashText(JSON.stringify([name, args], (_, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value))
    const prior = receipts!.find((r) => r.key === key)
    if (prior) return prior.hash === hash ? prior.result : { ok: false, code: 'REQUEST_ID_CONFLICT' }
    if (ledger.doc.hasUnclosedFence) return { ok: false, code: 'WRITE_CONFLICT', message: 'Unclosed Markdown fence.' }
    const result = name === 'agent_todos_add' ? addItems(args, ledger) : editItem(name, args, ledger)
    if (!result.ok) return result
    receipts = [...receipts!.slice(-49), { key, hash, result }]
    try {
      await orca.storage.set(storageKey, receipts)
    } catch {
      result.warning = 'Receipt saved in memory only. Do not resend after restart.'
    }
    return result
  }
}
