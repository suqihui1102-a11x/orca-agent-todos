import type { JsonValue } from 'orca'
import type { OrcaWorkerApi } from 'orca/worker'
import type { ParsedTodoDoc } from '../parser'
import type { AgentAccess, TodoItem, TodoLinkInput, TodoSection } from '../protocol'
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
const links: Schema = { type: 'array', items: object({ label: string, url: nonempty }, ['url']) }
const fields = { title: nonempty, source: string, detail: string, suggestedBot: string }
const filters: Record<string, Schema> = {
  cursor: nonempty,
  sections: { type: 'array', items: section },
  limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 }
}
const write = { ledgerId: nonempty, requestId: nonempty }
const edit = { ...write, id: nonempty, expectedRev: nonempty }
const prefix = 'Agent Todos (agent-todos) · TODO 待办 — '
export const addGuidance = 'Add only tasks with a clear action. Skip placeholders based solely on bare @mentions or greetings.'

export const agentTools = [
  {
    name: 'agent_todos_list',
    description: prefix + 'List tasks and get ledgerId, id and rev before writing. 分页查看待办，获取台账和版本标识。',
    inputSchema: object(filters)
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
    description: prefix + 'Add up to 20 tasks with deduplication. ' + addGuidance + ' 仅新增有明确动作的待办，勿凭裸 @ 或寒暄占位。自动查重，重试用相同 requestId。',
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
function validationError(schema: Schema, value: unknown, path = ''): string | undefined {
  const field = path || 'arguments'
  switch (schema.type) {
    case 'string':
      if (typeof value !== 'string' || /[\uD800-\uDFFF]/u.test(value)) return field + ': expected a valid string'
      if (schema.minLength && !value.trim()) return field + ': expected a nonempty string'
      if (schema.enum && !schema.enum.includes(value)) return field + ': expected ' + schema.enum.join(' or ')
      break
    case 'integer':
      if (typeof value !== 'number' || !Number.isInteger(value) || value < schema.minimum || value > schema.maximum) {
        return field + ': expected an integer from ' + schema.minimum + ' to ' + schema.maximum
      }
      break
    case 'array':
      if (!Array.isArray(value)) return field + ': expected an array'
      if (value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? Infinity)) {
        return field + ': expected ' + schema.minItems + ' to ' + schema.maxItems + ' entries'
      }
      for (const [index, child] of value.entries()) {
        const error = validationError(schema.items, child, path + '[' + index + ']')
        if (error) return error
      }
      break
    case 'object': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return field + ': expected an object'
      const prefix = path ? path + '.' : ''
      for (const key of schema.required) {
        if (!Object.hasOwn(value, key)) return prefix + key + ': required'
      }
      for (const [key, child] of Object.entries(value)) {
        if (!Object.hasOwn(schema.properties, key)) {
          const unknown = /^[a-zA-Z_]\w{0,39}$/.test(key) ? prefix + key : field
          return unknown + ': unexpected field, use only declared properties'
        }
        const error = validationError(schema.properties[key], child, prefix + key)
        if (error) return error
      }
    }
  }
}

type Editable = { title?: string; source?: string; detail?: string; suggestedBot?: string }
type Args = {
  sections?: TodoSection[]; limit?: number; cursor?: string; query?: string; urls?: string[]
  ledgerId: string; requestId: string; id: string; expectedRev: string; section: TodoSection
  items: (Editable & { title: string; section?: TodoSection; links?: TodoLinkInput[] })[]
  patch: Editable & { appendLinks?: TodoLinkInput[] }
}
export type ToolResult = { ok: boolean } & Record<string, JsonValue>
type Receipt = { key: string; hash: string; result: ToolResult }
type Ledger = {
  ledgerId: string
  doc: ParsedTodoDoc
  commit: (items: TodoItem[]) => Promise<{ saved?: Map<string, TodoItem>; conflict?: string; warning?: string }>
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
    return { ok: false, code: 'INVALID_ARGUMENTS', message: 'cursor: expected a nonnegative decimal offset' }
  }
  const end = start + (args.limit ?? 20)
  return {
    ok: true, ledgerId, total: matches.length, items: matches.slice(start, end).map(summary),
    ...(end < matches.length ? { nextCursor: String(end) } : {})
  }
}

function isBareMentionTitle(title: string): boolean {
  // 无分隔符时只识别短汉字姓名，避免把紧随其后的整句动作吞掉。
  const rest = title.replace(/<at(?:\s[^<>]*?)?(?:\/>|>[^<>]*<\/at>)|@[\p{Script=Latin}\p{M}\p{N}_.-]+|@\p{Script=Han}{1,4}/gu, '')
  return rest !== title && /^[\s\p{P}]*$/u.test(rest)
}

async function addItems(args: Args, { doc, commit }: Ledger, receiptBudget: number): Promise<ToolResult> {
  const index = createDedupeIndex(doc.items)
  const added: TodoItem[] = []
  const matches: TodoItem[][] = []
  for (const [i, input] of args.items.entries()) {
    const outcome = applyUpsertMutation({ items: [] }, { ...input, section: input.section ?? 'todo' })
    if (!outcome.items) return {
      ok: false, code: 'INVALID_ARGUMENTS',
      message: `items[${i}].links[${outcome.invalidLinkIndex}].url: ${outcome.error}`
    }
    const candidate = outcome.items[0]
    if (isBareMentionTitle(candidate.title)) return {
      ok: false, code: 'INVALID_ARGUMENTS',
      message: `items[${i}].title: expected an actionable task title, got only @mentions`
    }
    candidate.id = 'td_new_' + added.length
    const found = index.match(candidate)
    matches.push(found)
    if (!found.length) {
      added.push(candidate)
      index.add(candidate)
    }
  }
  // 最多 20 条固定回执和警告预留 4 KiB，另为每个候选 ID（含序号和两层 JSON 转义）预留 32 字节。
  const candidates = matches.reduce((count, found) => count + (found.length > 1 ? found.length : 0), 0)
  if (4096 + candidates * 32 > receiptBudget) return { ok: false, code: 'RESPONSE_LIMIT' }
  // 分区重排可能改变已有任务的 ID，新增和查重回执都取写盘后的映射。
  const { saved, conflict, warning } = added.length ? await commit([...added, ...doc.items]) : { saved: new Map<string, TodoItem>(), warning: undefined }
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
  return { ok: true, results, ...(warning ? { warning } : {}) }
}

async function editItem(name: string, args: Args, { doc, commit }: Ledger): Promise<ToolResult> {
  const index = doc.items.findIndex((item) => item.id === args.id)
  const existing = doc.items[index]
  if (!existing) return { ok: false, code: 'NOT_FOUND', message: 'List or search again to find the current task id.' }
  if (args.expectedRev !== existing.rev) return { ok: false, code: 'REV_CONFLICT', latest: summary(existing) }
  const { id, rev } = existing
  if (name === 'agent_todos_update' && !Object.keys(args.patch).length) return { ok: true, id, rev }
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
  if (!outcome.items) return {
    ok: false, code: 'INVALID_ARGUMENTS',
    message: `patch.appendLinks[${outcome.invalidLinkIndex! - (existing.attachmentLinks?.length ?? 0)}].url: ${outcome.error}`
  }
  const next = outcome.items[index]
  if (name === 'agent_todos_update' && existing.title === next.title && existing.source === next.source &&
      existing.detail === next.detail && existing.suggestedBot === next.suggestedBot &&
      JSON.stringify(existing.attachmentLinks) === JSON.stringify(next.attachmentLinks)) {
    return { ok: true, id, rev }
  }
  const result = await commit(outcome.items)
  const saved = result.saved?.get(id)
  return saved
    ? { ok: true, id: saved.id, rev: saved.rev, ...(result.warning ? { warning: result.warning } : {}) }
    : { ok: false, code: 'WRITE_CONFLICT', message: result.conflict ?? 'Save failed' }
}

export function isReadOnlyTool(name: string): boolean {
  return name === 'agent_todos_list' || name === 'agent_todos_search' || name === 'agent_todos_get'
}

export function createAgentTools(orca: OrcaWorkerApi) {
  const storageKey = 'agentWriteReceipts'
  let receipts: Receipt[] | undefined
  return async function call(
    name: string, input: unknown, access: AgentAccess, read: () => Ledger, receiptBudget = Infinity
  ): Promise<ToolResult> {
    const writes = !isReadOnlyTool(name)
    if (access === 'off' || (writes && access !== 'read-write')) return { ok: false, code: 'ACCESS_DENIED', message: 'Ask the owner to check agentAccess in settings.' }
    const tool = agentTools.find((t) => t.name === name)
    if (!tool) return { ok: false, code: 'UNKNOWN_TOOL' }
    const message = validationError(tool.inputSchema, input)
    if (message) return { ok: false, code: 'INVALID_ARGUMENTS', message }
    const args = input as Args
    if (writes && !receipts) {
      const stored = await orca.storage.get(storageKey)
      receipts = Array.isArray(stored) ? stored.slice(-50) as Receipt[] : []
    }
    const ledger = read()
    if (name === 'agent_todos_list' || name === 'agent_todos_search') return listItems(name, args, ledger)
    if (args.ledgerId !== ledger.ledgerId) return { ok: false, code: 'LEDGER_CHANGED', message: 'List or search again and confirm the current ledgerId before retrying.' }
    if (name === 'agent_todos_get') {
      const item = ledger.doc.items.find((candidate) => candidate.id === args.id)
      return item ? { ok: true, item } : { ok: false, code: 'NOT_FOUND', message: 'List or search again to find the current task id.' }
    }

    const key = hashText(JSON.stringify([args.ledgerId, args.requestId]))
    const hash = hashText(JSON.stringify([name, args], (_, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value))
    const prior = receipts!.find((r) => r.key === key)
    if (prior) return prior.hash === hash ? { ...prior.result } : { ok: false, code: 'REQUEST_ID_CONFLICT', message: 'Retry with identical arguments or use a new requestId for a different write.' }
    if (ledger.doc.hasUnclosedFence) return { ok: false, code: 'WRITE_CONFLICT', message: 'Unclosed Markdown fence.' }
    const result = name === 'agent_todos_add' ? await addItems(args, ledger, receiptBudget) : await editItem(name, args, ledger)
    if (!result.ok) return result
    receipts = [...receipts!.slice(-49), { key, hash, result }]
    try {
      await orca.storage.set(storageKey, receipts)
    } catch {
      result.warning = ['Receipt saved in memory only. Do not resend after restart.', result.warning].filter(Boolean).join(' ')
    }
    return { ...result }
  }
}
