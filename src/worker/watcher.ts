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
  let watcherDir = ''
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
      watcherDir = ''
    }
  }

  function ensureWatcher(): void {
    if (stopped || disposed) return
    const targetPath = hooks.getTargetPath()
    const dir = dirname(targetPath)
    if (watcher && watcherDir === dir) return
    closeWatcher()
    if (!existsSync(dir)) return
    try {
      watcher = watch(dir, (_eventType, filename) => {
        if (stopped || disposed) return
        if (filename) {
          const expectedName = basename(hooks.getTargetPath())
          if (String(filename) !== expectedName) return
        }
        if (debounceTimer) clearTimeout(debounceTimer)
        debounceTimer = setTimeout(() => {
          debounceTimer = null
          scheduleBackgroundTick()
        }, 220)
      })
      watcher.on('error', () => {
        // 清空失效句柄，使下一次保底轮询可自动重建监听而不是永久退化
        closeWatcher()
      })
      watcherDir = dir
    } catch {
      // 轮询兜底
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
