import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

export interface DiskSnapshot {
  fileExists: boolean
  raw: string
  docHash: string
  targetPath: string
  mode: number
  error?: string
}

export type WriteExpectation = { existed: false } | { existed: true; hash: string }

interface StatCacheEntry {
  targetPath: string
  ino: number
  size: number
  mtimeMs: number
  ctimeMs: number
  snapshot: DiskSnapshot
}

export function hashText(s: string): string {
  return createHash('sha1').update(s).digest('hex')
}

/** 递归解析多级软链（含悬空链）到最终目标路径，检测环路并拒绝超深链接 */
export function resolveSymlinkTargetSync(inputPath: string): { ok: true; targetPath: string } | { ok: false; error: string } {
  const MAX_HOPS = 40
  let cur = resolve(inputPath)
  const visited = new Set<string>([cur])

  for (let hop = 0; hop < MAX_HOPS; hop++) {
    let lst
    try {
      lst = lstatSync(cur)
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT') {
        const parent = dirname(cur)
        let canonParent = parent
        try {
          if (existsSync(parent)) canonParent = realpathSync(parent)
        } catch {
          // 保留原父目录
        }
        return { ok: true, targetPath: join(canonParent, basename(cur)) }
      }
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }

    if (!lst.isSymbolicLink()) {
      try {
        return { ok: true, targetPath: realpathSync(cur) }
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) }
      }
    }

    let rawTarget: string
    try {
      rawTarget = readlinkSync(cur)
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
    const next = resolve(dirname(cur), rawTarget)
    if (visited.has(next)) {
      return { ok: false, error: `Symlink cycle detected at: ${cur}` }
    }
    visited.add(next)
    cur = next
  }

  return { ok: false, error: `Symlink depth limit exceeded: ${inputPath}` }
}

/** 带轻量 stat 快路径的磁盘读取器（后台轮询可复用未变更快照，写事务强制直读磁盘） */
export function createDiskReader() {
  let statCache: StatCacheEntry | null = null

  function invalidate(): void {
    statCache = null
  }

  function readSync(resolvedPath: string, options: { useStatCache?: boolean } = {}): DiskSnapshot {
    const modeDefault = 0o600
    const sym = resolveSymlinkTargetSync(resolvedPath)
    if (!sym.ok) {
      statCache = null
      return {
        fileExists: false,
        raw: '',
        docHash: '',
        targetPath: resolvedPath,
        mode: modeDefault,
        error: sym.error
      }
    }
    const targetPath = sym.targetPath
    try {
      const st = statSync(targetPath)
      if (!st.isFile()) {
        statCache = null
        return {
          fileExists: false,
          raw: '',
          docHash: '',
          targetPath,
          mode: modeDefault,
          error: `Configured TODO path is not a regular file: ${targetPath}`
        }
      }
      if (
        options.useStatCache &&
        statCache &&
        statCache.targetPath === targetPath &&
        statCache.ino === st.ino &&
        statCache.size === st.size &&
        statCache.mtimeMs === st.mtimeMs &&
        statCache.ctimeMs === st.ctimeMs
      ) {
        return statCache.snapshot
      }
      const mode = (st.mode & 0o777) || modeDefault
      const raw = readFileSync(targetPath, 'utf8')
      const snapshot: DiskSnapshot = { fileExists: true, raw, docHash: hashText(raw), targetPath, mode }
      statCache = { targetPath, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, snapshot }
      return snapshot
    } catch (e) {
      statCache = null
      const code = (e as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT') {
        return { fileExists: false, raw: '', docHash: hashText(''), targetPath, mode: modeDefault }
      }
      return {
        fileExists: false,
        raw: '',
        docHash: '',
        targetPath,
        mode: modeDefault,
        error: e instanceof Error ? e.message : String(e)
      }
    }
  }

  return { readSync, invalidate }
}

/**
 * 原子写入台账文件：
 * - 首次创建采用内核排他 `wx`（防外部并发建文件被静默覆盖）
 * - 已有文件写临时文件并保留原 mode，紧邻 `renameSync` 前二次校验存在性与 SHA-1
 * 注：POSIX `renameSync` 无跨进程 CAS 锁语义，极端微秒级跨进程竞态需写入方协同锁才能绝对消除
 */
export function writeAtomicSync(targetPath: string, content: string, mode: number, expect: WriteExpectation): void {
  const dir = dirname(targetPath)
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }

  if (!expect.existed) {
    try {
      writeFileSync(targetPath, content, { encoding: 'utf8', flag: 'wx', mode })
      try {
        chmodSync(targetPath, mode)
      } catch {
        // Windows 或受限文件系统允许忽略 chmod
      }
      return
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'EEXIST') {
        throw new Error('CONFLICT_EXTERNAL_WRITE')
      }
      throw e
    }
  }

  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode })
    try {
      chmodSync(tmpPath, mode)
    } catch {
      // Windows 或受限文件系统允许忽略 chmod
    }
    if (!existsSync(targetPath)) {
      throw new Error('CONFLICT_EXTERNAL_WRITE')
    }
    const latestHash = hashText(readFileSync(targetPath, 'utf8'))
    if (latestHash !== expect.hash) {
      throw new Error('CONFLICT_EXTERNAL_WRITE')
    }
    renameSync(tmpPath, targetPath)
  } catch (e) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath)
    } catch {
      // ignore cleanup error
    }
    throw e
  }
}
