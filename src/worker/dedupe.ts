import type { TodoItem } from '../protocol'

// 只接受能定位单个事项的链接。忽略追踪参数和片段，保留仓库、租户及区分大小写的资源 ID。
export function canonicalAnchor(value: string): string | undefined {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return
  }
  const { protocol, host, searchParams } = url
  const path = url.pathname.replace(/\/+$/, '')
  if (!['http:', 'https:'].includes(protocol)) return
  const code = path.match(/^(.*)\/(pulls?|pull_requests|merge_requests|mr|pr|issues?)\/((?:[A-Za-z0-9]+-)?\d+)(?:\/(?:files|commits|changes|diffs))?$/i)
  if (code) {
    const repo = code[1].replace(/\/-$/, '')
    const kind = code[2].toLowerCase()
    return JSON.stringify([host, host === 'github.com' ? repo.toLowerCase() : repo,
      kind.startsWith('issue') ? 'issue' : kind.startsWith('m') ? 'mr' : 'pr', code[3]])
  }
  if (/\/(?:wiki|docs?|docx|base|sheets?)(?:\/|$)/i.test(path)) return
  const params = new Map<string, string>()
  for (const [k, v] of searchParams) {
    const low = k.toLowerCase()
    if (v && !params.has(low)) params.set(low, v)
  }
  const get = (...keys: string[]) => keys.map((k) => params.get(k)).find(Boolean)
  const message = get('messageid', 'message_id', 'openmessageid', 'open_message_id')
  const thread = get('threadid', 'thread_id', 'openthreadid', 'open_thread_id')
  if (message || thread) return JSON.stringify([host, message ? 'message' : 'thread', message || thread])
  const chat = get('openchatid', 'open_chat_id')
  const position = get('position')
  if (chat && position) return JSON.stringify([host, 'chat', chat, position])
  if (/(^|\.)(feishu\.cn|larksuite\.com|larkoffice\.com)$/.test(url.hostname)) {
    const meeting = get('meetingid', 'meeting_id', 'meetingno', 'meeting_no')
    if (meeting) return JSON.stringify([host, 'meeting', meeting])
    if (/^vc\./.test(host) && /^\/j\/\d+$/.test(path)) return JSON.stringify([host, 'meeting', path.slice(3)])
  }
  const resource = path.match(/^(.*)\/(messages?|threads?|meetings?|minutes?)\/([^/]+)$/i)
  if (resource && !/^(open|join|list|link|share|detail)$/i.test(resource[3])) {
    const kind = resource[2].toLowerCase().replace(/s$/, '')
    return JSON.stringify([host + resource[1], kind, resource[3]])
  }
}

export function itemAnchors(item: TodoItem): Set<string> {
  const anchors = new Set<string>()
  for (const link of item.links) {
    const key = canonicalAnchor(link.url)
    if (key) anchors.add(key)
  }
  // 外部写入的 Markdown 也可能直接粘贴来源链接，未使用 [label](url)。
  for (const text of [item.source, item.title, item.detail]) {
    for (const match of text.matchAll(/(?:^|[\s<])(https?:\/\/[^\s<>]+)/gi)) {
      const key = canonicalAnchor(match[1].replace(/[),.。]+$/, ''))
      if (key) anchors.add(key)
    }
  }
  return anchors
}

function contentKey(item: TodoItem): string {
  return JSON.stringify([item.title, item.source, item.detail].map((s) => s.trim().replace(/\s+/g, ' ')))
}

export function createDedupeIndex(items: TodoItem[]) {
  const byAnchor = new Map<string, TodoItem[]>()
  const anchored = new Set<TodoItem>()
  const byContent = new Map<string, TodoItem[]>()

  function add(item: TodoItem) {
    for (const key of itemAnchors(item)) {
      anchored.add(item)
      if (!byAnchor.has(key)) byAnchor.set(key, [])
      byAnchor.get(key)!.push(item)
    }
    const key = contentKey(item)
    if (!byContent.has(key)) byContent.set(key, [])
    byContent.get(key)!.push(item)
  }
  items.forEach(add)

  function match(item: TodoItem): TodoItem[] {
    const matches = new Set<TodoItem>()
    const anchors = itemAnchors(item)
    for (const key of anchors) {
      for (const found of byAnchor.get(key) ?? []) matches.add(found)
    }
    if (matches.size) return [...matches]
    const sameContent = byContent.get(contentKey(item)) ?? []
    return anchors.size ? sameContent.filter((candidate) => !anchored.has(candidate)) : [...sameContent]
  }

  return { add, match }
}
