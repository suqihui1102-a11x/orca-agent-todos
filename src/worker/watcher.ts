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

  function scheduleBackgroundTick(): void {
    if (stopped) return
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
    if (stopped) return
    const targetPath = hooks.getTargetPath()
    const dir = dirname(targetPath)
    if (watcher && watcherDir === dir) return
    closeWatcher()
    if (!existsSync(dir)) return
    try {
      watcher = watch(dir, (_eventType, filename) => {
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
        // 轮询兜底
      })
      watcherDir = dir
    } catch {
      // 轮询兜底
    }
  }

  function restart(): void {
    stopped = false
    closeWatcher()
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    ensureWatcher()
    pollTimer = setInterval(() => {
      ensureWatcher()
      scheduleBackgroundTick()
    }, hooks.getPollIntervalSec() * 1_000)
  }

  function stop(): void {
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
