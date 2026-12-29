import type { TodoBoard, TodoItem, PendingChange } from './protocol'

// 连续未变的行只发送旧数组中的 [起点, 长度]，增删和跨分区移动都保留新顺序。
type Rows<T> = (T | [number, number])[]
type Changes<T> = Record<string, T | null>
type MapName = 'itemChats' | 'lastDispatches' | 'itemInbox'
export type BoardPatch = Omit<TodoBoard, 'items' | 'pendingChanges' | 'snapshotVersion' | MapName> & {
  version: number
  prevVersion: number
  prevCount: number
  rows: Rows<TodoItem>
  pending: Rows<PendingChange>
} & { [K in MapName]?: Changes<NonNullable<TodoBoard[K]>[string]> }

function diffRows<T extends { id: string }>(before: T[], after: T[]): Rows<T> {
  const indices = new Map(before.map((row, index) => [row.id, index]))
  const rows: Rows<T> = []
  for (const row of after) {
    const index = indices.get(row.id)
    if (index === undefined || (row !== before[index] && JSON.stringify(row) !== JSON.stringify(before[index]))) {
      rows.push(row)
      continue
    }
    const last = rows.at(-1)
    if (Array.isArray(last) && last[0] + last[1] === index) last[1]++
    else rows.push([index, 1])
  }
  return rows
}

function diffMap<T>(before: Record<string, T> = {}, after: Record<string, T> = {}): Changes<T> | undefined {
  const changes: Changes<T> = {}
  for (const key of Object.keys(before)) if (!(key in after)) changes[key] = null
  for (const [key, value] of Object.entries(after)) {
    if (JSON.stringify(value) !== JSON.stringify(before[key])) changes[key] = value
  }
  return Object.keys(changes).length ? changes : undefined
}

export function createBoardPatch(prev: TodoBoard, next: TodoBoard): BoardPatch | undefined {
  if (prev.filePath !== next.filePath || prev.truncatedMeta || next.truncatedMeta ||
      !prev.snapshotVersion || !next.snapshotVersion) return
  const { items, pendingChanges, itemChats, lastDispatches, itemInbox, snapshotVersion, ...meta } = next
  return {
    ...meta, version: snapshotVersion, prevVersion: prev.snapshotVersion, prevCount: prev.items.length,
    rows: diffRows(prev.items, items),
    pending: diffRows(prev.pendingChanges, pendingChanges),
    itemChats: diffMap(prev.itemChats, itemChats),
    lastDispatches: diffMap(prev.lastDispatches, lastDispatches),
    itemInbox: diffMap(prev.itemInbox, itemInbox)
  }
}

function applyRows<T extends { id: string }>(before: T[], rows: Rows<T>): T[] {
  return rows.flatMap(row => Array.isArray(row) ? before.slice(row[0], row[0] + row[1]) : [row])
}

function applyMap<T>(before: Record<string, T> | undefined, changes?: Changes<T>): Record<string, T> | undefined {
  if (!changes) return before
  const result = { ...before }
  for (const [key, value] of Object.entries(changes)) {
    if (value === null) delete result[key]
    else result[key] = value
  }
  return Object.keys(result).length ? result : undefined
}

export function applyBoardPatch(prev: TodoBoard | null, patch: BoardPatch): TodoBoard | undefined {
  const { rows, pending, itemChats, lastDispatches, itemInbox, version, prevVersion, prevCount, ...meta } = patch
  if (!prev || prev.filePath !== patch.filePath || prev.snapshotVersion !== prevVersion ||
      prev.truncatedMeta || prev.items.length !== prevCount || version !== prevVersion + 1) return
  return {
    ...meta, snapshotVersion: version,
    items: applyRows(prev.items, rows),
    pendingChanges: applyRows(prev.pendingChanges, pending),
    itemChats: applyMap(prev.itemChats, itemChats),
    lastDispatches: applyMap(prev.lastDispatches, lastDispatches),
    itemInbox: applyMap(prev.itemInbox, itemInbox)
  }
}
