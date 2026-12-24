import type { OrcaWorkerApi } from 'orca/worker'
import { getEffectiveLocale } from '../i18n'
import { expandUserPath } from '../parser'
import type { LanguageMode, PluginConfig, ResolvedLocale, SaveSettingsInput, TodoBoard } from '../protocol'
import { resolveSymlinkTargetSync } from './disk'

export const DEFAULT_TODO_PATH = '~/orca/TODO.md'

export function clampPollSec(v: unknown): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : 5
  return Math.max(2, Math.min(120, n))
}

export function normalizeTodoPath(value: unknown): string {
  return typeof value === 'string' && value.trim() ? value.trim() : DEFAULT_TODO_PATH
}

export function normalizeAgentAccess(value: unknown): PluginConfig['agentAccess'] {
  return value == null || value === 'read-write' ? 'read-write' : value === 'read' ? 'read' : 'off'
}

export function normalizeLanguage(v: unknown): LanguageMode {
  return v === 'en' || v === 'zh-CN' || v === 'auto' ? v : 'auto'
}

export interface SettingsTxDeps {
  orca: OrcaWorkerApi
  getConfig: () => PluginConfig
  getClientLocale: () => ResolvedLocale | undefined
  isDisposed: () => boolean
  setAccessBlocked: (blocked: boolean) => void
  loadSettingsPreserveOnFailure: () => Promise<void>
  restartWatcher: () => void
  refreshAfterSave: (initUrgentBaseline: boolean) => Promise<TodoBoard>
}

/** 串行事务内执行设置落盘：遵循撤权优先、切换前校验与失败 fail-closed */
export async function executeSaveSettingsTx(input: SaveSettingsInput, deps: SettingsTxDeps): Promise<TodoBoard> {
  const prevConfig = deps.getConfig()
  const prevResolved = prevConfig.resolvedFilePath
  const prevPoll = prevConfig.pollIntervalSec
  let conflict: 'path' | 'access' | undefined
  let exposed = false

  async function failClosedAccess() {
    // 不能回写旧路径或旧权限，外部可能已切换台账并收紧权限。
    try {
      await deps.orca.settings.set('agentAccess', 'off')
    } catch {
      deps.setAccessBlocked(true)
    }
  }

  try {
    const rank = { off: 0, read: 1, 'read-write': 2 }
    const access = input.agentAccess
    if (access !== undefined && (typeof access !== 'string' || !Object.hasOwn(rank, access))) {
      throw new Error('Invalid agent access mode.')
    }

    const switching = input.todoFilePath !== undefined
    if (switching && typeof input.todoFilePath !== 'string') throw new Error('Invalid TODO file path.')
    const needStoredAccess = (access !== undefined && access !== 'off') || (switching && access === undefined)
    const storedAccess = needStoredAccess ? normalizeAgentAccess(await deps.orca.settings.get('agentAccess')) : 'off'
    const tighten = access === 'read' && rank[access] < rank[storedAccess]
    const tightenHere = !switching && tighten
    const revokeFirst = access === 'off' || (switching && tighten)
    const beforeGrant = revokeFirst ? 'off' : storedAccess
    let expectedTargetPath = input.expectedFilePath

    function resolveTarget(raw: unknown) {
      return resolveSymlinkTargetSync(expandUserPath(normalizeTodoPath(raw)))
    }
    let verifyPath = true
    if (switching) {
      const target = resolveTarget(input.todoFilePath)
      if (!target.ok) throw new Error(target.error)
      expectedTargetPath = target.targetPath
      if (access === undefined && input.expectedAgentAccess !== undefined && storedAccess !== input.expectedAgentAccess) {
        conflict = 'access'
      }
    } else if (access === 'off' && input.defaultBot === undefined) {
      const current = await deps.orca.settings.get('todoFilePath').then(resolveTarget, () => ({ ok: false as const }))
      if (current.ok) {
        if (expectedTargetPath && current.targetPath !== expectedTargetPath) conflict = 'path'
        else expectedTargetPath = current.targetPath
      } else {
        // 当前台账路径不可解析时仍允许纯关闭 Agent 访问，避免文件系统故障永久阻止撤权。
        verifyPath = false
      }
    } else if (access !== undefined || input.defaultBot !== undefined) {
      const current = resolveTarget(await deps.orca.settings.get('todoFilePath'))
      if (!current.ok || (expectedTargetPath && current.targetPath !== expectedTargetPath)) conflict = 'path'
      else expectedTargetPath = current.targetPath
    }

    // 外部设置不受 withTxLock 保护。切换后、授权前后都核对同一组目标。
    async function verifyTarget(expectedAccess: PluginConfig['agentAccess']) {
      const [permission, path] = await Promise.allSettled(
        ['agentAccess', 'todoFilePath'].map(async (key) => deps.orca.settings.get(key))
      )
      if (verifyPath) {
        if (path.status === 'rejected') return 'path'
        const current = resolveTarget(path.value)
        if (!current.ok || current.targetPath !== expectedTargetPath) return 'path'
      }
      if (permission.status === 'rejected' || normalizeAgentAccess(permission.value) !== expectedAccess) return 'access'
    }

    if (!conflict) {
      // 切换时先撤权或保留原来的较低权限，任何非 off 授权都等目标台账确认后再写。
      if (revokeFirst) await deps.orca.settings.set('agentAccess', 'off')
      if (switching) {
        exposed = true
        await deps.orca.settings.set('todoFilePath', normalizeTodoPath(input.todoFilePath))
      }
      if (switching || revokeFirst || tightenHere) conflict = await verifyTarget(beforeGrant)
      if (!conflict && tightenHere) {
        exposed = true
        await deps.orca.settings.set('agentAccess', 'read')
        conflict = await verifyTarget('read')
      }
      let wrote = exposed || revokeFirst
      let ordinaryWrote = false
      if (!conflict) {
        const settings = {
          defaultBot: input.defaultBot?.trim(),
          language: input.language === undefined ? undefined : normalizeLanguage(input.language),
          notifyOnUrgent: input.notifyOnUrgent === undefined ? undefined : Boolean(input.notifyOnUrgent),
          inboxAutoComplete: input.inboxAutoComplete === undefined ? undefined : Boolean(input.inboxAutoComplete),
          pollIntervalSec: input.pollIntervalSec === undefined ? undefined : clampPollSec(input.pollIntervalSec)
        }
        for (const [key, value] of Object.entries(settings)) {
          if (value === undefined) continue
          await deps.orca.settings.set(key, value)
          wrote = true
          ordinaryWrote = true
          if (key === 'defaultBot' && expectedTargetPath) {
            const current = await deps.orca.settings.get('todoFilePath').then(resolveTarget, () => ({ ok: false as const }))
            if (!current.ok || current.targetPath !== expectedTargetPath) {
              conflict = 'path'
              break
            }
          }
        }
      }
      if (!conflict && access !== undefined && access !== 'off' && !tightenHere) {
        conflict = await verifyTarget(beforeGrant)
        if (!conflict) {
          exposed = true
          await deps.orca.settings.set('agentAccess', access)
          wrote = true
          conflict = await verifyTarget(access)
        }
      } else if (!conflict && ordinaryWrote && (revokeFirst || tightenHere || switching)) {
        conflict = await verifyTarget(tightenHere ? 'read' : beforeGrant)
      } else if (!conflict && ordinaryWrote && input.defaultBot !== undefined && expectedTargetPath) {
        const current = await deps.orca.settings.get('todoFilePath').then(resolveTarget, () => ({ ok: false as const }))
        if (!current.ok || current.targetPath !== expectedTargetPath) conflict = 'path'
      }
      if (conflict && (exposed || revokeFirst || (wrote && access !== undefined))) await failClosedAccess()
      if (!conflict && access !== undefined) deps.setAccessBlocked(false)
    }
  } catch (e) {
    if (exposed) await failClosedAccess()
    throw e
  } finally {
    await deps.loadSettingsPreserveOnFailure()
    const nextConfig = deps.getConfig()
    if (!deps.isDisposed() && (nextConfig.resolvedFilePath !== prevResolved || nextConfig.pollIntervalSec !== prevPoll)) {
      deps.restartWatcher()
    }
  }

  const nextConfig = deps.getConfig()
  const responseBoard = await deps.refreshAfterSave(nextConfig.resolvedFilePath !== prevResolved)
  if (!conflict) return responseBoard
  const isZh = getEffectiveLocale(nextConfig.language, deps.getClientLocale()) === 'zh-CN'
  const reason =
    conflict === 'path'
      ? isZh
        ? '台账路径已切换'
        : 'Active TODO file changed'
      : isZh
        ? 'Agent 访问权限已变化'
        : 'Agent access changed'
  return {
    ...responseBoard,
    conflict: isZh
      ? reason + '，部分设置可能未保存。请重新打开设置并确认权限。'
      : reason + '. Some settings may not have been saved. Reopen Settings to confirm access.'
  }
}
