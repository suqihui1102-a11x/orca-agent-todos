import { existsSync, watch, type FSWatcher } from 'node:fs'
import { basename, dirname } from 'node:path'

export interface WatcherHooks {
  getTargetPath: () => string
  getPollIntervalSec: () => number
  onExternalTick: () => Promise<void>
  onLog: (msg: string) => void
}

/**
 * 独占文件系统监听、防抖与兜底轮询：
 * - 精确按 `basename` 过滤事件，避免同目录其他文件误触发
 * - 合并尚未执行的后台刷新，高频外部写入时至多保留 1 次尾随刷新，不堵塞写事务队列
 */
export function createLedgerWatcher(hooks: WatcherHooks) {
  let watcher: FSWatcher | null = null
  let watchedPath = ''
  let watchedBasename = ''
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let tickRunning = false
  let tickPending = false
  let stopped = false
  let disposed = false

  function scheduleBackgroundTick(): void {
    if (stopped || disposed) return
    if (tickRunning) {
      tickPending = true
      return
    }
    tickRunning = true
    void (async () => {
      try {
        do {
          tickPending = false
          if (stopped) break
          await hooks.onExternalTick()
        } while (tickPending && !stopped)
      } catch (e) {
        hooks.onLog(`background refresh error: ${String(e)}`)
      } finally {
        tickRunning = false
      }
    })()
  }

  function closeWatcher(): void {
    if (watcher) {
      try {
        watcher.close()
      } catch {
        // ignore
      }
      watcher = null
      watchedPath = ''
      watchedBasename = ''
    }
  }

  function ensureWatcher(fileOnly = false): void {
    if (stopped || disposed) return
    const targetPath = hooks.getTargetPath()
    const targetName = basename(targetPath)
    const dir = dirname(targetPath)
    if (watcher && (watchedPath === dir || watchedPath === targetPath) && watchedBasename === targetName) return
    closeWatcher()
    const path = fileOnly ? targetPath : dir
    if (!existsSync(path)) return
    try {
      const current = watch(path, (eventType, filename) => {
        if (stopped || disposed || watcher !== current) return
        if (!fileOnly && filename && String(filename) !== watchedBasename) return
        if (fileOnly && eventType === 'rename') closeWatcher()
        if (debounceTimer) clearTimeout(debounceTimer)
        debounceTimer = setTimeout(() => {
          debounceTimer = null
          // 文件被原子替换后，旧监听仍指向原 inode。
          if (fileOnly) ensureWatcher(true)
          scheduleBackgroundTick()
        }, 220)
      })
      current.on('error', () => {
        if (watcher !== current) return
        closeWatcher()
        if (!fileOnly) {
          ensureWatcher(true)
          // 异步报告目录监听失败之前可能已发生写入，补读一次。
          scheduleBackgroundTick()
        }
      })
      watcher = current
      watchedPath = path
      watchedBasename = targetName
    } catch {
      // 目录事件不可用时监听单文件，两者均不可用则保留原轮询。
      if (!fileOnly) ensureWatcher(true)
    }
  }

  function restart(): void {
    if (disposed) return
    stopped = false
    closeWatcher()
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    ensureWatcher()
    pollTimer = setInterval(() => {
      if (stopped || disposed) return
      ensureWatcher()
      scheduleBackgroundTick()
    }, hooks.getPollIntervalSec() * 1_000)
  }

  function stop(): void {
    disposed = true
    stopped = true
    tickPending = false
    if (pollTimer) clearInterval(pollTimer)
    if (debounceTimer) clearTimeout(debounceTimer)
    pollTimer = null
    debounceTimer = null
    closeWatcher()
  }

  return { ensureWatcher, restart, stop }
}
