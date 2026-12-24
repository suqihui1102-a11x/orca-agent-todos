import type { Strings } from '../i18n'
import { el } from './dom'
import type { AppState, UndoToggleItem } from './state'

export interface ToastHandlers {
  onUndo: (undo: UndoToggleItem | UndoToggleItem[]) => void
}

export function renderToastView(mount: HTMLElement, state: AppState, s: Strings, handlers: ToastHandlers): void {
  mount.replaceChildren()
  if (!state.toast) return
  const toastObj = state.toast
  const toastEl = el('div', { class: 'toast' }, el('span', undefined, toastObj.message))

  if (toastObj.undoBatch && toastObj.undoBatch.length > 0) {
    const batch = toastObj.undoBatch
    const undo = el('button', { class: 'toast-undo', type: 'button' }, s.undo)
    undo.addEventListener('click', () => handlers.onUndo(batch))
    toastEl.append(undo)
  } else if (toastObj.undoItemId !== undefined && toastObj.undoRev !== undefined && toastObj.undoChecked !== undefined) {
    // 严格要求 id + rev 均存在才渲染 Undo 按钮，绝不执行无版本撤销
    const undo = el('button', { class: 'toast-undo', type: 'button' }, s.undo)
    undo.addEventListener('click', () => {
      handlers.onUndo({
        id: toastObj.undoItemId!,
        rev: toastObj.undoRev!,
        filePath: toastObj.undoFilePath,
        checked: toastObj.undoChecked!,
        restoreSection: toastObj.undoSection
      })
    })
    toastEl.append(undo)
  }

  mount.append(toastEl)
}
