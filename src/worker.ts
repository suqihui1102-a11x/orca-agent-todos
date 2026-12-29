import type { OrcaWorkerApi } from 'orca/worker'
import { createTodoController } from './worker/controller'

export { createTodoController } from './worker/controller'

let activeCleanup: (() => void) | null = null

export default function activate(orca: OrcaWorkerApi): void {
  const ctrl = createTodoController(orca, undefined, { mcpPort: 47921, enableInboxSync: true })

  orca.commands.register('agent-todos.open', () => ctrl.openPanel())
  orca.commands.register('agent-todos.refresh', () => ctrl.handleRefreshCommand())

  orca.panels.handle('todos.active', async (active, { panel }) => {
    await ctrl.setPanelActive(panel.id, active)
    return null
  })
  orca.panels.handle('todos.load', async (input) => ctrl.handleLoad(input))
  orca.panels.handle('todos.toggle', async (input) => ctrl.handleToggle(input))
  orca.panels.handle('todos.move', async (input) => ctrl.handleMove(input))
  orca.panels.handle('todos.upsert', async (input) => ctrl.handleUpsert(input))
  orca.panels.handle('todos.delete', async (input) => ctrl.handleDelete(input))
  orca.panels.handle('todos.openFile', async () => ctrl.openRawFile())
  orca.panels.handle('todos.listRelatedItems', async (input) => ctrl.listRelatedItems(input))
  orca.panels.handle('todos.openChat', async (input) => ctrl.openChat(input))
  orca.panels.handle('todos.notifyAgent', async (input) => ctrl.notifyAgent(input))
  orca.panels.handle('todos.clearPending', async (input) => ctrl.handleClearPending(input))
  orca.panels.handle('todos.saveSettings', async (input) => ctrl.handleSaveSettings(input))

  let stopped = false
  const settingsSub = orca.settings.onDidChange(() => {
    if (stopped) return
    void ctrl.onSettingsChangedExternal().catch((e) => {
      orca.log(`settings reload error: ${String(e)}`)
    })
  }) as unknown

  void ctrl.start().catch((e) => {
    orca.log(`startup error: ${String(e)}`)
  })
  activeCleanup = () => {
    stopped = true
    if (typeof settingsSub === 'function') {
      try {
        ;(settingsSub as () => void)()
      } catch {
        // ignore
      }
    } else if (settingsSub && typeof (settingsSub as { dispose?: unknown }).dispose === 'function') {
      try {
        ;(settingsSub as { dispose: () => void }).dispose()
      } catch {
        // ignore
      }
    }
    ctrl.stop()
  }
}

export function deactivate(): void {
  activeCleanup?.()
  activeCleanup = null
}
