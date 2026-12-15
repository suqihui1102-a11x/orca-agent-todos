import { getEffectiveLocale, getStrings, type Strings } from '../i18n'
import type { LanguageMode, TodoBoard, TodoItem, TodoLink, TodoSection } from '../protocol'
import { STYLES } from './style'

type FilterTab = 'open' | 'urgent' | 'todo' | 'done'

interface ToastState {
  message: string
  undoItemId?: string
  undoRev?: string
  undoFilePath?: string
  undoChecked?: boolean
  undoSection?: TodoSection
}

const PAGE_LIMIT = 60

const styleEl = document.createElement('style')
styleEl.textContent = STYLES
document.head.append(styleEl)

// 分离持久顶栏、动态内容区和独立 Toast 容器，避免重绘打断搜索框中文 IME 与正在编辑的表单
const appRoot = document.createElement('div')
appRoot.className = 'app'
const topbarMount = document.createElement('div')
const boardMount = document.createElement('div')
const toastMount = document.createElement('div')
appRoot.append(topbarMount, boardMount, toastMount)
document.body.append(appRoot)

orca.on('theme', ({ colorScheme }) => {
  document.documentElement.classList.toggle('light', colorScheme === 'light')
})

const state: {
  board: TodoBoard | null
  loading: boolean
  busy: boolean
  tab: FilterTab
  search: string
  botFilter: string
  visibleLimit: number
  creating: boolean
  settingsOpen: boolean
  editingId: string | null
  editingRev: string
  editConflict: string | null
  draftFilePath: string
  draftNotifyBot: string
  dispatchId: string | null
  dispatchRev: string
  dispatchFilePath: string
  dispatchTarget: string
  dispatchText: string
  dispatching: boolean
  syncingPending: boolean
  confirmDeleteId: string | null
  toast: ToastState | null
  draft: {
    section: TodoSection
    title: string
    source: string
    detail: string
    suggestedBot: string
    note: string
    linkLabel: string
    linkUrl: string
    notifyDefaultBot: boolean
  }
  settingsDraft: {
    todoFilePath: string
    defaultBot: string
    language: LanguageMode
    notifyOnUrgent: boolean
  }
} = {
  board: null,
  loading: true,
  busy: false,
  tab: 'open',
  search: '',
  botFilter: 'all',
  visibleLimit: PAGE_LIMIT,
  creating: false,
  settingsOpen: false,
  editingId: null,
  editingRev: '',
  editConflict: null,
  draftFilePath: '',
  draftNotifyBot: '',
  dispatchId: null,
  dispatchRev: '',
  dispatchFilePath: '',
  dispatchTarget: '',
  dispatchText: '',
  dispatching: false,
  syncingPending: false,
  confirmDeleteId: null,
  toast: null,
  draft: {
    section: 'urgent',
    title: '',
    source: '',
    detail: '',
    suggestedBot: '',
    note: '',
    linkLabel: '',
    linkUrl: '',
    notifyDefaultBot: false
  },
  settingsDraft: {
    todoFilePath: '~/orca/TODO.md',
    defaultBot: '',
    language: 'auto',
    notifyOnUrgent: true
  }
}

let toastTimer: ReturnType<typeof setTimeout> | null = null
let searchInputEl: HTMLInputElement | null = null
let topbarBuilt = false
let topbarLocaleKey = ''

function t(): Strings {
  const mode: LanguageMode = state.board?.config.language ?? 'auto'
  return getStrings(getEffectiveLocale(mode, orca.locale))
}

function showToast(toast: ToastState, ms = 3800): void {
  state.toast = toast
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    state.toast = null
    renderToast()
  }, ms)
  renderToast()
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string | boolean | undefined>,
  ...children: (Node | string | null | undefined)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === false) continue
      if (k === 'class') node.className = String(v)
      else if (v === true) node.setAttribute(k, '')
      else node.setAttribute(k, String(v))
    }
  }
  for (const child of children) {
    if (child == null) continue
    node.append(typeof child === 'string' ? document.createTextNode(child) : child)
  }
  return node
}

function svgIcon(pathD: string, size = 14): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const s = document.createElementNS(ns, 'svg')
  s.setAttribute('width', String(size))
  s.setAttribute('height', String(size))
  s.setAttribute('viewBox', '0 0 24 24')
  s.setAttribute('fill', 'none')
  s.setAttribute('stroke', 'currentColor')
  s.setAttribute('stroke-width', '2')
  s.setAttribute('stroke-linecap', 'round')
  s.setAttribute('stroke-linejoin', 'round')
  for (const seg of pathD.split('|')) {
    const p = document.createElementNS(ns, 'path')
    p.setAttribute('d', seg)
    s.append(p)
  }
  return s
}

const ICONS = {
  flag: 'M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z|M4 22v-7',
  plus: 'M12 5v14|M5 12h14',
  refresh: 'M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8|M3 3v5h5|M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16|M16 16h5v5',
  file: 'M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z|M14 2v6h6',
  settings: 'M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z|M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
  search: 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z|M21 21l-4.35-4.35',
  check: 'M20 6L9 17l-5-5',
  edit: 'M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7|M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z',
  zap: 'M13 2L3 14h9l-1 8 10-12h-9l1-8z',
  ext: 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6|M15 3h6v6|M10 14L21 3',
  trash: 'M3 6h18|M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2',
  send: 'M22 2L11 13|M22 2l-7 20-4-9-9-4 20-7z'
}

async function openExternalSafe(url: string): Promise<void> {
  if (!/^https?:\/\//i.test(url)) return
  const shellApi = orca.shell
  if (!shellApi) {
    showToast({ message: t().openExternalBlocked })
    return
  }
  try {
    const res = await shellApi.openExternal(url)
    if (!res.opened && res.reason !== 'cancelled') {
      showToast({ message: t().openExternalBlocked })
    }
  } catch {
    showToast({ message: t().openExternalBlocked })
  }
}

function botColorClass(name: string): string {
  let h = 0
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0
  return `c${h % 6}`
}

/** 仅返回经宿主 Orca 验证存在的本机 Bot（不混入 Markdown 外部声明的任意字符串） */
function verifiedBotNames(): string[] {
  const list = [...(state.board?.availableBots ?? [])]
  const cfgBot = state.board?.config.defaultBot
  if (cfgBot && !list.includes(cfgBot)) list.unshift(cfgBot)
  return list
}

/** 筛选下拉可包含 Markdown 里出现过的建议 Bot 名称 */
function filterBotNames(): string[] {
  const set = new Set<string>(verifiedBotNames())
  for (const item of state.board?.items ?? []) {
    if (item.suggestedBot) set.add(item.suggestedBot)
  }
  return Array.from(set)
}

/** 线性扫描内联 `code` 与平衡括号 `[label](https://...)`，零 ReDoS 且零 innerHTML */
function renderRichText(container: HTMLElement, text: string): void {
  const len = text.length
  let i = 0
  let plainStart = 0

  const flushPlain = (end: number) => {
    if (end > plainStart) container.append(document.createTextNode(text.slice(plainStart, end)))
  }

  while (i < len) {
    const ch = text[i]
    if (ch === '`') {
      const close = text.indexOf('`', i + 1)
      if (close > i + 1) {
        flushPlain(i)
        container.append(el('code', undefined, text.slice(i + 1, close)))
        i = close + 1
        plainStart = i
        continue
      }
    } else if (ch === '[') {
      const closeBracket = text.indexOf(']', i + 1)
      const nested = closeBracket > i ? text.indexOf('[', i + 1) : -1
      if (closeBracket > i + 1 && (nested < 0 || nested > closeBracket) && text[closeBracket + 1] === '(') {
        let j = closeBracket + 2
        let depth = 1
        let bad = false
        while (j < len && depth > 0) {
          const c = text[j]
          if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
            bad = true
            break
          }
          if (c === '(') depth++
          else if (c === ')') depth--
          j++
        }
        if (!bad && depth === 0) {
          const label = text.slice(i + 1, closeBracket).trim()
          const url = text.slice(closeBracket + 2, j - 1).trim()
          if (label && /^https?:\/\//i.test(url)) {
            flushPlain(i)
            const a = el('a', { class: 'inline-link', title: url }, label)
            a.addEventListener('click', (e) => {
              e.preventDefault()
              void openExternalSafe(url)
            })
            container.append(a)
            i = j
            plainStart = i
            continue
          }
        }
      }
    }
    i++
  }
  flushPlain(len)
}

function applyBoardResponse(next: TodoBoard): boolean {
  state.board = next
  updateTopbarMetaAndCounts()
  if (next.conflict) {
    showToast({ message: next.conflict }, 4500)
    return false
  }
  if (next.error) {
    showToast({ message: next.error }, 5000)
    return false
  }
  if (next.storageError) {
    showToast({ message: next.storageError }, 4500)
  }
  return true
}

function openCreateComposer(): void {
  state.creating = !state.creating
  state.settingsOpen = false
  state.editingId = null
  state.editConflict = null
  state.dispatchId = null
  if (state.creating) {
    // 发起时固定台账路径与目标 Bot，外部切换台账后绝不串写或误派发
    state.draftFilePath = state.board?.filePath || ''
    state.draftNotifyBot = state.board?.effectiveDefaultBot || ''
    state.draft = {
      section: state.tab === 'todo' ? 'todo' : 'urgent',
      title: '',
      source: '',
      detail: '',
      suggestedBot: '',
      note: '',
      linkLabel: '',
      linkUrl: '',
      notifyDefaultBot: false
    }
  }
  renderBoard()
  if (state.creating) {
    boardMount.querySelector<HTMLInputElement>('#draft-title')?.focus()
  }
}

function toggleSettings(): void {
  state.settingsOpen = !state.settingsOpen
  state.creating = false
  state.editingId = null
  state.dispatchId = null
  if (state.settingsOpen && state.board) {
    state.settingsDraft = {
      todoFilePath: state.board.config.todoFilePath,
      defaultBot: state.board.config.defaultBot,
      language: state.board.config.language,
      notifyOnUrgent: state.board.config.notifyOnUrgent
    }
  }
  updateTopbarMetaAndCounts()
  renderBoard()
}

function startEdit(item: TodoItem): void {
  state.editingId = item.id
  state.editingRev = item.rev
  state.editConflict = null
  state.draftFilePath = state.board?.filePath || ''
  state.creating = false
  state.settingsOpen = false
  state.dispatchId = null
  state.confirmDeleteId = null
  state.draft = {
    section: item.section,
    title: item.title,
    source: item.source,
    detail: item.detail,
    suggestedBot: item.suggestedBot,
    note: item.note,
    linkLabel: item.links[0]?.label ?? '',
    linkUrl: item.links[0]?.url ?? '',
    notifyDefaultBot: false
  }
  renderBoard()
}

function startDispatch(item: TodoItem): void {
  if (state.dispatchId === item.id) {
    state.dispatchId = null
    renderBoard()
    return
  }
  const s = t()
  const verified = verifiedBotNames()
  const defBot = state.board?.effectiveDefaultBot || verified[0] || ''
  state.dispatchId = item.id
  state.dispatchRev = item.rev
  state.dispatchFilePath = state.board?.filePath || ''
  state.editingId = null
  state.editConflict = null
  state.creating = false
  state.settingsOpen = false
  state.confirmDeleteId = null
  state.dispatchTarget = defBot
  state.dispatchText =
    item.suggestedBot && item.suggestedBot !== defBot
      ? s.presetDelegateText(item.suggestedBot)
      : s.presetCheckText
  renderBoard()
}

async function loadBoard(force = false): Promise<void> {
  state.loading = !state.board
  renderAll()
  try {
    const next = await orca.plugin.request('todos.load', { force })
    state.board = next
  } catch (e) {
    showToast({ message: `Load failed: ${e instanceof Error ? e.message : String(e)}` })
  } finally {
    state.loading = false
    renderAll()
  }
}

async function submitCreate(): Promise<void> {
  if (state.busy) return
  const s = t()
  const title = state.draft.title.trim()
  if (!title) {
    showToast({ message: s.toastNeedTitle })
    return
  }
  const links: TodoLink[] = /^https?:\/\//i.test(state.draft.linkUrl.trim())
    ? [{ label: state.draft.linkLabel.trim() || 'Link', url: state.draft.linkUrl.trim() }]
    : []

  const shouldNotify = state.draft.notifyDefaultBot
  // 使用发起新建时锁定的台账路径与目标 Bot，绝不因外部切换台账而串写或发错 Bot
  const expectedPath = state.draftFilePath || state.board?.filePath
  const targetBot = state.draftNotifyBot
  const noteVal = state.draft.note.trim()

  state.busy = true
  renderBoard()
  try {
    const nextBoard = await orca.plugin.request('todos.upsert', {
      expectedFilePath: expectedPath,
      section: state.draft.section,
      title,
      source: state.draft.source,
      detail: state.draft.detail,
      suggestedBot: state.draft.suggestedBot,
      note: noteVal,
      links
    })
    const ok = applyBoardResponse(nextBoard)
    if (!ok) {
      renderBoard()
      return
    }
    state.creating = false
    renderBoard()

    // 独立于 IPC 裁剪列表直接使用 Worker 返回的 lastMutatedId + lastMutatedRev
    if (shouldNotify && targetBot && nextBoard.lastMutatedId && nextBoard.lastMutatedRev) {
      const res = await orca.plugin.request('todos.notifyAgent', {
        targetBot,
        itemId: nextBoard.lastMutatedId,
        expectedItemRev: nextBoard.lastMutatedRev,
        expectedFilePath: nextBoard.filePath,
        instruction: noteVal ? `${s.presetCheckText} (${noteVal})` : s.presetCheckText
      })
      showToast({ message: res.ok ? s.toastSynced(targetBot) : res.message })
    } else {
      showToast({ message: s.toastSaved })
    }
  } catch (e) {
    showToast({ message: `Save failed: ${e instanceof Error ? e.message : String(e)}` }, 5000)
  } finally {
    state.busy = false
    renderBoard()
  }
}

async function submitEdit(item: TodoItem): Promise<void> {
  if (state.busy) return
  const s = t()
  const title = state.draft.title.trim()
  if (!title) {
    showToast({ message: s.toastNeedTitle })
    return
  }
  const nextLinks: TodoLink[] = []
  if (/^https?:\/\//i.test(state.draft.linkUrl.trim())) {
    nextLinks.push({ label: state.draft.linkLabel.trim() || 'Link', url: state.draft.linkUrl.trim() })
  }
  for (const extra of item.links.slice(1)) {
    if (!nextLinks.some((l) => l.url === extra.url)) nextLinks.push(extra)
  }

  state.busy = true
  renderBoard()
  try {
    const nextBoard = await orca.plugin.request('todos.upsert', {
      id: item.id,
      expectedRev: state.editingRev,
      expectedFilePath: state.draftFilePath || state.board?.filePath,
      section: state.draft.section,
      title,
      timestamp: item.timestamp,
      source: state.draft.source,
      detail: state.draft.detail,
      suggestedBot: state.draft.suggestedBot,
      note: state.draft.note,
      links: nextLinks
    })
    const ok = applyBoardResponse(nextBoard)
    if (ok) {
      state.editingId = null
      state.editingRev = ''
      state.editConflict = null
      showToast({ message: s.toastSaved })
    } else if (nextBoard.conflict) {
      state.editConflict = nextBoard.conflict
    }
  } catch (e) {
    showToast({ message: `Save failed: ${e instanceof Error ? e.message : String(e)}` }, 5000)
  } finally {
    state.busy = false
    renderBoard()
  }
}

async function sendDispatch(itemId: string): Promise<void> {
  if (state.dispatching || !state.dispatchTarget) return
  state.dispatching = true
  renderBoard()
  try {
    const res = await orca.plugin.request('todos.notifyAgent', {
      targetBot: state.dispatchTarget,
      itemId,
      expectedItemRev: state.dispatchRev,
      expectedFilePath: state.dispatchFilePath || state.board?.filePath,
      instruction: state.dispatchText.trim()
    })
    if (res.board) applyBoardResponse(res.board)
    if (res.ok) {
      state.dispatchId = null
      state.dispatchRev = ''
      showToast({ message: `✓ ${res.message}` })
    } else {
      showToast({ message: res.message }, 5000)
    }
  } catch (e) {
    showToast({ message: `Dispatch failed: ${e instanceof Error ? e.message : String(e)}` }, 5000)
  } finally {
    state.dispatching = false
    renderBoard()
  }
}

async function syncPendingToDefaultBot(): Promise<void> {
  if (state.syncingPending) return
  const s = t()
  const target = state.board?.effectiveDefaultBot || ''
  if (!target) {
    showToast({ message: s.noBotsHint })
    return
  }
  state.syncingPending = true
  renderBoard()
  try {
    const res = await orca.plugin.request('todos.notifyAgent', {
      targetBot: target,
      expectedFilePath: state.board?.filePath,
      instruction: '',
      clearPendingChanges: true
    })
    if (res.board) applyBoardResponse(res.board)
    showToast({ message: res.ok ? s.toastSynced(target) : res.message }, 4200)
  } catch (e) {
    showToast({ message: `Sync failed: ${e instanceof Error ? e.message : String(e)}` }, 5000)
  } finally {
    state.syncingPending = false
    renderBoard()
  }
}

function buildSettingsDrawer(): HTMLElement {
  const s = t()
  const box = el('div', { class: 'composer' })
  box.append(
    el(
      'div',
      { class: 'composer-head' },
      el('span', undefined, s.settingsTitle),
      (() => {
        const close = el('button', { class: 'ghost-btn', type: 'button' }, s.cancel)
        close.addEventListener('click', () => {
          state.settingsOpen = false
          updateTopbarMetaAndCounts()
          renderBoard()
        })
        return close
      })()
    )
  )

  box.append(el('label', { class: 'field-label' }, s.settingsPathLabel))
  const pathInput = el('input', {
    class: 'input',
    type: 'text',
    value: state.settingsDraft.todoFilePath,
    placeholder: '~/orca/TODO.md'
  })
  pathInput.addEventListener('input', () => {
    state.settingsDraft.todoFilePath = pathInput.value
  })
  box.append(pathInput, el('div', { class: 'field-hint' }, s.settingsPathHint))

  const row = el('div', { class: 'field-row' })
  const botCol = el('div', { class: 'field-half', style: 'display:flex;flex-direction:column;gap:5px;' })
  botCol.append(el('label', { class: 'field-label', style: 'margin-bottom:0;' }, s.settingsBotLabel))
  const botSelect = el('select', { class: 'select' })
  botSelect.append(el('option', { value: '', selected: state.settingsDraft.defaultBot === '' }, s.settingsBotAuto))
  const bots = verifiedBotNames()
  for (const b of bots) {
    botSelect.append(el('option', { value: b, selected: state.settingsDraft.defaultBot === b }, b))
  }
  botSelect.addEventListener('change', () => {
    state.settingsDraft.defaultBot = botSelect.value
  })
  botCol.append(botSelect)

  const langCol = el('div', { class: 'field-half', style: 'display:flex;flex-direction:column;gap:5px;' })
  langCol.append(el('label', { class: 'field-label', style: 'margin-bottom:0;' }, s.settingsLangLabel))
  const langSelect = el('select', { class: 'select' })
  for (const [val, label] of [
    ['auto', 'Auto'],
    ['en', 'English'],
    ['zh-CN', '简体中文']
  ] as const) {
    langSelect.append(el('option', { value: val, selected: state.settingsDraft.language === val }, label))
  }
  langSelect.addEventListener('change', () => {
    state.settingsDraft.language = langSelect.value as LanguageMode
  })
  langCol.append(langSelect)
  row.append(botCol, langCol)
  box.append(row)

  const notifyChk = el('input', { type: 'checkbox', checked: state.settingsDraft.notifyOnUrgent })
  notifyChk.addEventListener('change', () => {
    state.settingsDraft.notifyOnUrgent = notifyChk.checked
  })

  const saveBtn = el('button', { class: 'btn btn-primary btn-xs', type: 'button', disabled: state.busy }, s.settingsSave)
  saveBtn.addEventListener('click', async () => {
    if (state.busy) return
    state.busy = true
    renderBoard()
    try {
      const next = await orca.plugin.request('todos.saveSettings', {
        todoFilePath: state.settingsDraft.todoFilePath,
        defaultBot: state.settingsDraft.defaultBot,
        language: state.settingsDraft.language,
        notifyOnUrgent: state.settingsDraft.notifyOnUrgent
      })
      state.board = next
      state.settingsOpen = false
      topbarBuilt = false
      renderAll()
      showToast({ message: t().toastSettingsSaved })
    } catch (e) {
      showToast({ message: `Settings save failed: ${e instanceof Error ? e.message : String(e)}` }, 5000)
    } finally {
      state.busy = false
      renderBoard()
    }
  })

  box.append(
    el('div', { class: 'composer-footer' }, el('label', { class: 'check-label' }, notifyChk, s.settingsNotifyLabel), saveBtn)
  )
  return box
}

function buildEditorForm(mode: 'create' | 'edit', item?: TodoItem): HTMLElement {
  const s = t()
  const form = el('div', { class: 'composer' })
  const head = el(
    'div',
    { class: 'composer-head' },
    el('span', undefined, mode === 'create' ? s.createHeading : s.editHeading),
    (() => {
      const cancel = el('button', { class: 'ghost-btn', type: 'button' }, s.cancel)
      cancel.addEventListener('click', () => {
        state.creating = false
        state.editingId = null
        state.editingRev = ''
        state.editConflict = null
        renderBoard()
      })
      return cancel
    })()
  )
  form.append(head)

  // 编辑冲突恢复栏：展示最新外部版本详情，允许明确选择“加载最新版本”或“保留草稿强行覆盖”
  if (mode === 'edit' && state.editConflict && item) {
    const latest = state.board?.items.find((i) => i.id === item.id)
    const conflictBox = el('div', { class: 'sync-banner', style: 'background:var(--note-bg);border-color:var(--note-border);margin:0;flex-direction:column;align-items:stretch;gap:6px;' })
    conflictBox.append(el('div', { class: 'sync-banner-text', style: 'font-weight:600;' }, state.editConflict))
    if (latest) {
      conflictBox.append(
        el(
          'div',
          { class: 'sync-banner-sub', style: 'white-space:normal;' },
          `${latest.title}${latest.detail ? ` — ${latest.detail}` : ''}${latest.note ? ` [📝 ${latest.note}]` : ''}`
        )
      )
      const actRow = el('div', { class: 'action-group' })
      const reloadBtn = el('button', { class: 'btn btn-xs', type: 'button' }, s.conflictReloadLatest)
      reloadBtn.addEventListener('click', () => startEdit(latest))
      const forceBtn = el('button', { class: 'btn btn-primary btn-xs', type: 'button' }, s.conflictOverwriteAnyway)
      forceBtn.addEventListener('click', () => {
        state.editingRev = latest.rev
        state.draftFilePath = state.board?.filePath || state.draftFilePath
        state.editConflict = null
        void submitEdit(latest)
      })
      actRow.append(reloadBtn, forceBtn)
      conflictBox.append(actRow)
    }
    form.append(conflictBox)
  }

  const submitShortcut = (e: KeyboardEvent) => {
    if (!e.isComposing && (e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault()
      void (mode === 'create' ? submitCreate() : item && submitEdit(item))
    }
  }

  const titleInput = el('input', {
    id: 'draft-title',
    class: 'input',
    type: 'text',
    placeholder: s.titlePlaceholder,
    value: state.draft.title
  })
  titleInput.addEventListener('input', () => {
    state.draft.title = titleInput.value
  })
  titleInput.addEventListener('keydown', submitShortcut)
  form.append(titleInput)

  const row1 = el('div', { class: 'field-row' })
  const secSelect = el('select', { class: 'select field-half' })
  for (const [val, label] of [
    ['urgent', s.optUrgent],
    ['todo', s.optTodo],
    ['done', s.optDone]
  ] as const) {
    secSelect.append(el('option', { value: val, selected: state.draft.section === val }, label))
  }
  secSelect.addEventListener('change', () => {
    state.draft.section = secSelect.value as TodoSection
  })

  const botSelect = el('select', { class: 'select field-half' })
  botSelect.append(el('option', { value: '', selected: state.draft.suggestedBot === '' }, s.botNone))
  const botNames = verifiedBotNames()
  if (state.draft.suggestedBot && !botNames.includes(state.draft.suggestedBot)) {
    botNames.unshift(state.draft.suggestedBot)
  }
  for (const b of botNames) {
    botSelect.append(el('option', { value: b, selected: state.draft.suggestedBot === b }, `${s.botSuggestPrefix}${b}`))
  }
  botSelect.addEventListener('change', () => {
    state.draft.suggestedBot = botSelect.value
  })
  row1.append(secSelect, botSelect)
  form.append(row1)

  const sourceInput = el('input', {
    class: 'input',
    type: 'text',
    placeholder: s.sourcePlaceholder,
    value: state.draft.source
  })
  sourceInput.addEventListener('input', () => {
    state.draft.source = sourceInput.value
  })
  form.append(sourceInput)

  const detailInput = el('textarea', { class: 'textarea', placeholder: s.detailPlaceholder })
  detailInput.value = state.draft.detail
  detailInput.addEventListener('input', () => {
    state.draft.detail = detailInput.value
  })
  detailInput.addEventListener('keydown', submitShortcut)
  form.append(detailInput)

  const noteInput = el('input', {
    class: 'input',
    type: 'text',
    placeholder: s.notePlaceholder,
    value: state.draft.note
  })
  noteInput.addEventListener('input', () => {
    state.draft.note = noteInput.value
  })
  noteInput.addEventListener('keydown', submitShortcut)
  form.append(noteInput)

  const linkRow = el('div', { class: 'field-row' })
  const linkLabel = el('input', {
    class: 'input',
    style: 'width: 100px; flex: none;',
    type: 'text',
    placeholder: s.linkLabelPlaceholder,
    value: state.draft.linkLabel
  })
  linkLabel.addEventListener('input', () => {
    state.draft.linkLabel = linkLabel.value
  })
  const linkUrl = el('input', {
    class: 'input',
    style: 'flex: 1; min-width: 140px;',
    type: 'url',
    placeholder: s.linkUrlPlaceholder,
    value: state.draft.linkUrl
  })
  linkUrl.addEventListener('input', () => {
    state.draft.linkUrl = linkUrl.value
  })
  linkRow.append(linkLabel, linkUrl)
  form.append(linkRow)

  const footer = el('div', { class: 'composer-footer' })
  const defBot = mode === 'create' ? state.draftNotifyBot : state.board?.effectiveDefaultBot || ''
  if (mode === 'create' && defBot) {
    const chk = el('input', { type: 'checkbox', checked: state.draft.notifyDefaultBot })
    chk.addEventListener('change', () => {
      state.draft.notifyDefaultBot = chk.checked
    })
    footer.append(el('label', { class: 'check-label' }, chk, s.notifyAfterCreate(defBot)))
  } else {
    footer.append(el('span', { style: 'font-size: 11px; color: var(--muted-fg);' }, s.shortcutHint))
  }

  const saveBtn = el(
    'button',
    { class: 'btn btn-primary btn-xs', type: 'button', disabled: state.busy },
    mode === 'create' ? s.addSubmit : s.saveSubmit
  )
  saveBtn.addEventListener('click', () => {
    void (mode === 'create' ? submitCreate() : item && submitEdit(item))
  })
  footer.append(saveBtn)
  form.append(footer)

  return form
}

function buildCard(item: TodoItem): HTMLElement {
  if (state.editingId === item.id) {
    return buildEditorForm('edit', item)
  }

  const s = t()
  const card = el('article', { class: `card ${item.section}` })
  const main = el('div', { class: 'card-main' })

  const chk = el(
    'button',
    { class: `chk${item.checked ? ' checked' : ''}`, type: 'button', disabled: state.busy },
    item.checked ? svgIcon(ICONS.check, 12) : null
  )
  chk.addEventListener('click', async () => {
    if (state.busy) return
    const prevChecked = item.checked
    const prevSection = item.section
    state.busy = true
    try {
      const next = await orca.plugin.request('todos.toggle', {
        id: item.id,
        expectedRev: item.rev,
        checked: !prevChecked,
        expectedFilePath: state.board?.filePath
      })
      const ok = applyBoardResponse(next)
      if (ok) {
        const shortTitle = item.title.slice(0, 22)
        // 严格使用独立于 IPC 裁剪列表的 lastMutatedId + lastMutatedRev + filePath，缺准确回执时不提供无版本 Undo
        showToast({
          message: !prevChecked ? s.toastCompleted(shortTitle) : s.toastReopened(shortTitle),
          ...(next.lastMutatedId && next.lastMutatedRev
            ? {
                undoItemId: next.lastMutatedId,
                undoRev: next.lastMutatedRev,
                undoFilePath: next.filePath,
                undoChecked: prevChecked,
                undoSection: prevSection
              }
            : {})
        })
      }
    } catch (e) {
      showToast({ message: `Toggle failed: ${e instanceof Error ? e.message : String(e)}` }, 5000)
    } finally {
      state.busy = false
      renderBoard()
    }
  })
  main.append(chk)

  const body = el('div', { class: 'card-body' })

  if (item.timestamp || item.source || item.suggestedBot) {
    const meta = el('div', { class: 'meta-row' })
    if (item.timestamp) meta.append(el('span', { class: 'time-chip' }, item.timestamp))
    if (item.source) meta.append(el('span', { class: 'source-chip', title: item.source }, item.source))
    if (item.suggestedBot) {
      meta.append(el('span', { class: `bot-pill ${botColorClass(item.suggestedBot)}` }, `→ ${item.suggestedBot}`))
    }
    body.append(meta)
  }

  const titleEl = el('h3', { class: 'card-title' })
  renderRichText(titleEl, item.title)
  body.append(titleEl)

  if (item.detail) {
    const detailEl = el('p', { class: 'card-detail' })
    const detailLines = item.detail.split('\n')
    detailLines.forEach((ln, idx) => {
      if (idx > 0) detailEl.append(document.createElement('br'))
      renderRichText(detailEl, ln)
    })
    body.append(detailEl)
  }

  if (item.note) {
    body.append(el('div', { class: 'note-box' }, el('span', { class: 'note-label' }, s.notePrefix), item.note))
  }

  if (item.links.length > 0) {
    const linksRow = el('div', { class: 'links-row' })
    for (const l of item.links) {
      const btn = el('button', { class: 'link-chip', type: 'button', title: l.url }, l.label || 'Link', svgIcon(ICONS.ext, 10))
      btn.addEventListener('click', () => void openExternalSafe(l.url))
      linksRow.append(btn)
    }
    body.append(linksRow)
  }

  const actions = el('div', { class: 'card-actions' })
  const leftGroup = el('div', { class: 'action-group' })

  const editBtn = el('button', { class: 'ghost-btn', type: 'button' }, svgIcon(ICONS.edit, 11), s.editBtn)
  editBtn.addEventListener('click', () => startEdit(item))
  leftGroup.append(editBtn)

  if (!item.checked) {
    const moveTarget: TodoSection = item.section === 'urgent' ? 'todo' : 'urgent'
    const moveBtn = el('button', { class: 'ghost-btn', type: 'button', disabled: state.busy }, moveTarget === 'urgent' ? s.markUrgent : s.demoteTodo)
    moveBtn.addEventListener('click', async () => {
      if (state.busy) return
      state.busy = true
      try {
        const next = await orca.plugin.request('todos.move', {
          id: item.id,
          expectedRev: item.rev,
          section: moveTarget,
          expectedFilePath: state.board?.filePath
        })
        if (applyBoardResponse(next)) {
          showToast({ message: moveTarget === 'urgent' ? s.toastUrgent : s.toastTodo })
        }
      } catch (e) {
        showToast({ message: `Move failed: ${e instanceof Error ? e.message : String(e)}` }, 5000)
      } finally {
        state.busy = false
        renderBoard()
      }
    })
    leftGroup.append(moveBtn)
  }

  const agentBtn = el('button', { class: 'ghost-btn agent-trigger', type: 'button' }, svgIcon(ICONS.zap, 11), s.sendToAgent)
  agentBtn.addEventListener('click', () => startDispatch(item))
  leftGroup.append(agentBtn)

  const rightGroup = el('div', { class: 'action-group' })
  if (state.confirmDeleteId === item.id) {
    const delConfirm = el('button', { class: 'btn btn-xs btn-danger', type: 'button', disabled: state.busy }, s.confirmDelete)
    delConfirm.addEventListener('click', async () => {
      if (state.busy) return
      state.busy = true
      state.confirmDeleteId = null
      try {
        const next = await orca.plugin.request('todos.delete', {
          id: item.id,
          expectedRev: item.rev,
          expectedFilePath: state.board?.filePath
        })
        if (applyBoardResponse(next)) {
          showToast({ message: s.toastDeleted })
        }
      } catch (e) {
        showToast({ message: `Delete failed: ${e instanceof Error ? e.message : String(e)}` }, 5000)
      } finally {
        state.busy = false
        renderBoard()
      }
    })
    const delCancel = el('button', { class: 'ghost-btn', type: 'button' }, s.cancel)
    delCancel.addEventListener('click', () => {
      state.confirmDeleteId = null
      renderBoard()
    })
    rightGroup.append(delConfirm, delCancel)
  } else {
    const delBtn = el('button', { class: 'ghost-btn danger', type: 'button', title: s.deleteTip }, svgIcon(ICONS.trash, 11))
    delBtn.addEventListener('click', () => {
      state.confirmDeleteId = item.id
      renderBoard()
    })
    rightGroup.append(delBtn)
  }

  actions.append(leftGroup, rightGroup)
  body.append(actions)

  if (state.dispatchId === item.id) {
    const drawer = el('div', { class: 'drawer' })
    const botChoices = verifiedBotNames()
    const botRow = el('div', { class: 'bot-pills-row' }, el('span', { style: 'font-size:11px;color:var(--muted-fg);' }, s.sendTargetLabel))

    if (botChoices.length === 0) {
      botRow.append(el('span', { style: 'font-size:11px;color:var(--muted-fg);' }, s.noBotsHint))
    } else {
      for (const b of botChoices.slice(0, 6)) {
        const label = item.suggestedBot === b ? `${b} ★` : b
        const choice = el('button', { class: `bot-choice${state.dispatchTarget === b ? ' selected' : ''}`, type: 'button' }, label)
        choice.addEventListener('click', () => {
          state.dispatchTarget = b
          renderBoard()
        })
        botRow.append(choice)
      }
      // 超过 6 个 Bot 时提供完整下拉，不隐藏第 7+ 个 Bot
      if (botChoices.length > 6) {
        const moreSelect = el('select', { class: 'bot-select', style: 'height:23px;font-size:11px;' })
        moreSelect.append(el('option', { value: '', selected: !botChoices.slice(6).includes(state.dispatchTarget) }, s.moreBotsPlaceholder))
        for (const b of botChoices.slice(6)) {
          moreSelect.append(el('option', { value: b, selected: state.dispatchTarget === b }, b))
        }
        moreSelect.addEventListener('change', () => {
          if (moreSelect.value) {
            state.dispatchTarget = moreSelect.value
            renderBoard()
          }
        })
        botRow.append(moreSelect)
      }
    }
    drawer.append(botRow)

    if (item.suggestedBot && !botChoices.includes(item.suggestedBot)) {
      drawer.append(el('div', { class: 'field-hint', style: 'margin-top:0;' }, `${s.unverifiedBotTag}: ${item.suggestedBot}`))
    }

    const presets = el('div', { class: 'preset-row' })
    const presetList: [string, string][] = [
      [s.presetCheck, s.presetCheckText],
      ...(item.suggestedBot && item.suggestedBot !== state.dispatchTarget
        ? [[s.presetDelegate(item.suggestedBot), s.presetDelegateText(item.suggestedBot)] as [string, string]]
        : []),
      [s.presetDraft, s.presetDraftText]
    ]
    for (const [label, text] of presetList) {
      const pb = el('button', { class: 'preset-chip', type: 'button' }, label)
      pb.addEventListener('click', () => {
        state.dispatchText = text
        renderBoard()
      })
      presets.append(pb)
    }
    drawer.append(presets)

    const ta = el('textarea', { class: 'textarea', placeholder: s.dispatchPlaceholder })
    ta.value = state.dispatchText
    ta.addEventListener('input', () => {
      state.dispatchText = ta.value
    })
    ta.addEventListener('keydown', (e) => {
      if (!e.isComposing && (e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault()
        void sendDispatch(item.id)
      }
    })
    drawer.append(ta)

    const dFooter = el(
      'div',
      { class: 'composer-footer' },
      el('span', { style: 'font-size:10.5px;color:var(--muted-fg);' }, state.dispatchTarget ? s.dispatchVia(state.dispatchTarget) : ''),
      el(
        'div',
        { class: 'action-group' },
        (() => {
          const c = el('button', { class: 'btn btn-xs', type: 'button' }, s.collapse)
          c.addEventListener('click', () => {
            state.dispatchId = null
            state.dispatchRev = ''
            renderBoard()
          })
          return c
        })(),
        (() => {
          const sendBtn = el(
            'button',
            { class: 'btn btn-primary btn-xs', type: 'button', disabled: state.dispatching || !state.dispatchTarget },
            svgIcon(ICONS.send, 11),
            state.dispatching ? s.sending : s.sendBtn(state.dispatchTarget || 'bot')
          )
          sendBtn.addEventListener('click', () => void sendDispatch(item.id))
          return sendBtn
        })()
      )
    )
    drawer.append(dFooter)
    body.append(drawer)
  }

  main.append(body)
  card.append(main)
  return card
}

/** 构建持久顶栏：搜索输入框 DOM 仅构建一次，永远不因外部刷新或 Toast 而丢焦点/断中文 IME */
function ensureTopbar(): void {
  const localeKey = getEffectiveLocale(state.board?.config.language ?? 'auto', orca.locale)
  if (topbarBuilt && topbarLocaleKey === localeKey) {
    updateTopbarMetaAndCounts()
    return
  }
  topbarBuilt = true
  topbarLocaleKey = localeKey
  const s = t()

  const topbar = el('header', { class: 'topbar' })
  const topRow = el('div', { class: 'topbar-row' })

  const brand = el(
    'div',
    { class: 'brand' },
    el('div', { class: 'brand-icon' }, svgIcon(ICONS.flag, 14)),
    el(
      'div',
      undefined,
      el('h1', { class: 'brand-title' }, s.appTitle),
      el('div', { class: 'sync-meta', id: 'sync-meta-wrap' }, el('span', { class: 'sync-dot' }), el('span', { id: 'sync-meta-text' }, '…'))
    )
  )

  const addBtn = el('button', { class: 'btn btn-primary', type: 'button' }, svgIcon(ICONS.plus, 13), s.newBtn)
  addBtn.addEventListener('click', openCreateComposer)

  const refreshBtn = el('button', { class: 'btn-icon', type: 'button', title: s.refreshTip }, svgIcon(ICONS.refresh, 14))
  refreshBtn.addEventListener('click', () => void loadBoard(true))

  const openFileBtn = el('button', { class: 'btn-icon', type: 'button', title: s.openFileTip }, svgIcon(ICONS.file, 14))
  openFileBtn.addEventListener('click', async () => {
    try {
      const res = await orca.plugin.request('todos.openFile')
      if (!res.ok) showToast({ message: res.error || 'Failed to open file' })
    } catch (e) {
      showToast({ message: `Open failed: ${e instanceof Error ? e.message : String(e)}` })
    }
  })

  const settingsBtn = el('button', { id: 'settings-btn', class: 'btn-icon', type: 'button', title: s.settingsTip }, svgIcon(ICONS.settings, 14))
  settingsBtn.addEventListener('click', toggleSettings)

  topRow.append(brand, el('div', { class: 'topbar-actions' }, addBtn, refreshBtn, openFileBtn, settingsBtn))
  topbar.append(topRow)

  const tabs = el('nav', { class: 'tabs', id: 'tabs-nav' })
  for (const id of ['open', 'urgent', 'todo', 'done'] as const) {
    const label = id === 'open' ? s.tabOpen : id === 'urgent' ? s.tabUrgent : id === 'todo' ? s.tabTodo : s.tabDone
    const btn = el(
      'button',
      { class: 'tab', 'data-tab': id, type: 'button' },
      el('span', undefined, label),
      el('span', { class: 'tab-count', 'data-count': id }, '0')
    )
    btn.addEventListener('click', () => {
      state.tab = id
      state.visibleLimit = PAGE_LIMIT
      updateTopbarMetaAndCounts()
      renderBoard()
    })
    tabs.append(btn)
  }
  topbar.append(tabs)

  const toolbar = el('div', { class: 'toolbar' })
  const searchWrap = el('div', { class: 'search-wrap' }, el('span', { class: 'search-icon' }, svgIcon(ICONS.search, 13)))
  searchInputEl = el('input', {
    class: 'search-input',
    type: 'search',
    placeholder: s.searchPlaceholder,
    value: state.search
  })
  let composing = false
  searchInputEl.addEventListener('compositionstart', () => {
    composing = true
  })
  searchInputEl.addEventListener('compositionend', () => {
    composing = false
    state.search = searchInputEl?.value ?? ''
    state.visibleLimit = PAGE_LIMIT
    renderBoard()
  })
  searchInputEl.addEventListener('input', () => {
    if (composing) return
    state.search = searchInputEl?.value ?? ''
    state.visibleLimit = PAGE_LIMIT
    renderBoard()
  })
  searchWrap.append(searchInputEl)

  const botFilter = el('select', { class: 'bot-select', id: 'bot-filter-select' })
  botFilter.addEventListener('change', () => {
    state.botFilter = botFilter.value
    state.visibleLimit = PAGE_LIMIT
    renderBoard()
  })

  toolbar.append(searchWrap, botFilter)
  topbar.append(toolbar)
  topbarMount.replaceChildren(topbar)
  updateTopbarMetaAndCounts()
}

function updateTopbarMetaAndCounts(): void {
  if (!topbarBuilt) return
  const s = t()
  const items = state.board?.items ?? []
  const urgentCount = items.filter((i) => i.section === 'urgent' && !i.checked).length
  const todoCount = items.filter((i) => i.section === 'todo' && !i.checked).length
  const doneCount = items.filter((i) => i.checked || i.section === 'done').length
  const openCount = urgentCount + todoCount

  const metaWrap = topbarMount.querySelector<HTMLElement>('#sync-meta-wrap')
  const metaText = topbarMount.querySelector<HTMLElement>('#sync-meta-text')
  if (metaWrap && metaText) {
    const updatedShort = state.board?.updatedAt
      ? state.board.updatedAt.replace(/^\d{4}-/, '').replace(/\s*\([^)]+\)/, '')
      : '…'
    const fileName = (state.board?.config.todoFilePath || '~/orca/TODO.md').split('/').pop() || 'TODO.md'
    metaWrap.title = state.board?.filePath || ''
    metaText.textContent = `${fileName} · ${updatedShort}`
  }

  const settingsBtn = topbarMount.querySelector<HTMLElement>('#settings-btn')
  settingsBtn?.classList.toggle('active', state.settingsOpen)

  const counts: Record<FilterTab, number> = { open: openCount, urgent: urgentCount, todo: todoCount, done: doneCount }
  for (const id of ['open', 'urgent', 'todo', 'done'] as const) {
    const btn = topbarMount.querySelector<HTMLElement>(`button[data-tab="${id}"]`)
    const badge = topbarMount.querySelector<HTMLElement>(`span[data-count="${id}"]`)
    if (btn) {
      btn.classList.toggle('active', state.tab === id)
      btn.classList.toggle('urgent-tab', id === 'urgent' && urgentCount > 0)
    }
    if (badge) badge.textContent = String(counts[id])
  }

  const botFilter = topbarMount.querySelector<HTMLSelectElement>('#bot-filter-select')
  if (botFilter) {
    const botList = filterBotNames()
    const desiredValues = ['all', ...botList, 'none']
    const existingValues = Array.from(botFilter.options).map((o) => o.value)
    if (desiredValues.join('\0') !== existingValues.join('\0')) {
      botFilter.replaceChildren()
      botFilter.append(el('option', { value: 'all' }, s.allBots))
      for (const b of botList) botFilter.append(el('option', { value: b }, b))
      botFilter.append(el('option', { value: 'none' }, s.unassignedBot))
    }
    if (!desiredValues.includes(state.botFilter)) state.botFilter = 'all'
    botFilter.value = state.botFilter
  }
}

function renderBoard(): void {
  const s = t()
  const frag = document.createDocumentFragment()
  const items = state.board?.items ?? []
  const urgentItems = items.filter((i) => i.section === 'urgent' && !i.checked)
  const todoItems = items.filter((i) => i.section === 'todo' && !i.checked)
  const doneItems = items.filter((i) => i.checked || i.section === 'done')
  const defBot = state.board?.effectiveDefaultBot || ''

  if (state.board?.error) {
    frag.append(el('div', { class: 'error-banner' }, state.board.error))
  }

  if (state.board?.storageError) {
    frag.append(
      el(
        'div',
        { class: 'sync-banner', style: 'background:var(--note-bg);border-color:var(--note-border);' },
        el('div', { class: 'sync-banner-text' }, state.board.storageError)
      )
    )
  }

  if (state.board?.truncated) {
    frag.append(
      el(
        'div',
        { class: 'sync-banner', style: 'background:var(--note-bg);border-color:var(--note-border);' },
        el('div', { class: 'sync-banner-text' }, s.truncatedHint(state.board.items.length, state.board.totalItems))
      )
    )
  }

  if (state.settingsOpen) {
    frag.append(buildSettingsDrawer())
  }

  const legacyCount = state.board?.legacyPendingCount ?? 0
  if (legacyCount > 0 && !state.settingsOpen) {
    const legBanner = el(
      'div',
      { class: 'sync-banner', style: 'background:var(--note-bg);border-color:var(--note-border);' },
      el('div', { class: 'sync-banner-text' }, s.legacyPendingHint(legacyCount)),
      el(
        'div',
        { class: 'sync-banner-actions' },
        (() => {
          const adoptBtn = el('button', { class: 'btn btn-xs', type: 'button' }, s.legacyAdoptBtn)
          adoptBtn.addEventListener('click', async () => {
            try {
              const next = await orca.plugin.request('todos.clearPending', {
                expectedFilePath: state.board?.filePath,
                adoptLegacy: true
              })
              applyBoardResponse(next)
              renderBoard()
            } catch (e) {
              showToast({ message: `Adopt failed: ${e instanceof Error ? e.message : String(e)}` })
            }
          })
          return adoptBtn
        })(),
        (() => {
          const disBtn = el('button', { class: 'ghost-btn', type: 'button' }, s.legacyDismissBtn)
          disBtn.addEventListener('click', async () => {
            try {
              const next = await orca.plugin.request('todos.clearPending', {
                expectedFilePath: state.board?.filePath,
                dismissLegacy: true
              })
              applyBoardResponse(next)
              renderBoard()
            } catch (e) {
              showToast({ message: `Dismiss failed: ${e instanceof Error ? e.message : String(e)}` })
            }
          })
          return disBtn
        })()
      )
    )
    frag.append(legBanner)
  }

  const pending = state.board?.pendingChanges ?? []
  if (pending.length > 0 && !state.settingsOpen) {
    const latest = pending[pending.length - 1]
    const banner = el(
      'div',
      { class: 'sync-banner' },
      el(
        'div',
        { class: 'sync-banner-text' },
        el('div', { style: 'font-weight:600;' }, s.pendingTitle(pending.length)),
        el('div', { class: 'sync-banner-sub', title: latest.summary }, s.pendingLatest(latest.summary))
      ),
      el(
        'div',
        { class: 'sync-banner-actions' },
        defBot
          ? (() => {
              const notifyBtn = el(
                'button',
                { class: 'btn btn-soft btn-xs', type: 'button', disabled: state.syncingPending },
                svgIcon(ICONS.send, 11),
                state.syncingPending ? s.syncing : s.notifyBot(defBot)
              )
              notifyBtn.addEventListener('click', () => void syncPendingToDefaultBot())
              return notifyBtn
            })()
          : null,
        (() => {
          const dismissBtn = el('button', { class: 'ghost-btn', type: 'button', title: s.dismissPendingTip }, '×')
          dismissBtn.addEventListener('click', async () => {
            try {
              const next = await orca.plugin.request('todos.clearPending', { expectedFilePath: state.board?.filePath })
              applyBoardResponse(next)
              renderBoard()
            } catch (e) {
              showToast({ message: `Clear failed: ${e instanceof Error ? e.message : String(e)}` })
            }
          })
          return dismissBtn
        })()
      )
    )
    frag.append(banner)
  }

  if (state.creating) {
    frag.append(buildEditorForm('create'))
  }

  const q = state.search.trim().toLowerCase()
  const matches = (item: TodoItem): boolean => {
    if (state.botFilter === 'none' && item.suggestedBot !== '') return false
    if (state.botFilter !== 'all' && state.botFilter !== 'none' && item.suggestedBot !== state.botFilter) return false
    if (!q) return true
    return `${item.title} ${item.source} ${item.detail} ${item.note} ${item.suggestedBot}`.toLowerCase().includes(q)
  }

  const content = el('main', { class: 'content' })

  if (state.loading) {
    content.append(el('div', { class: 'empty' }, el('div', { class: 'empty-title' }, s.loading)))
  } else {
    const sectionsToShow: { key: TodoSection; title: string; list: TodoItem[] }[] = []
    if (state.tab === 'open') {
      sectionsToShow.push({ key: 'urgent', title: s.secUrgent, list: urgentItems.filter(matches) })
      sectionsToShow.push({ key: 'todo', title: s.secTodo, list: todoItems.filter(matches) })
    } else if (state.tab === 'urgent') {
      sectionsToShow.push({ key: 'urgent', title: s.secUrgent, list: urgentItems.filter(matches) })
    } else if (state.tab === 'todo') {
      sectionsToShow.push({ key: 'todo', title: s.secTodo, list: todoItems.filter(matches) })
    } else {
      sectionsToShow.push({ key: 'done', title: s.secDone, list: doneItems.filter(matches) })
    }

    const totalVisible = sectionsToShow.reduce((acc, sec) => acc + sec.list.length, 0)
    if (totalVisible === 0) {
      content.append(
        el(
          'div',
          { class: 'empty' },
          el(
            'div',
            { class: 'empty-title' },
            q || state.botFilter !== 'all' ? s.emptyFilterTitle : state.tab === 'done' ? s.emptyDoneTitle : s.emptyAllClearTitle
          ),
          el('div', undefined, q || state.botFilter !== 'all' ? s.emptyFilterSub : s.emptyAllClearSub)
        )
      )
    } else {
      let renderedCount = 0
      for (const sec of sectionsToShow) {
        if (sec.list.length === 0) continue
        const remainingBudget = state.visibleLimit - renderedCount
        if (remainingBudget <= 0) break
        const slice = sec.list.slice(0, remainingBudget)
        renderedCount += slice.length

        const group = el('section', { class: 'section-group' })
        group.append(
          el(
            'div',
            { class: 'section-header' },
            el('div', { class: 'section-title' }, el('span', { class: `sec-dot ${sec.key}` }), `${sec.title} · ${sec.list.length}`)
          )
        )
        for (const item of slice) {
          group.append(buildCard(item))
        }
        content.append(group)
      }

      if (totalVisible > renderedCount) {
        const moreBtn = el('button', { class: 'show-more-btn', type: 'button' }, s.showMore(totalVisible - renderedCount))
        moreBtn.addEventListener('click', () => {
          state.visibleLimit += PAGE_LIMIT
          renderBoard()
        })
        content.append(moreBtn)
      }
    }
  }

  frag.append(content)
  boardMount.replaceChildren(frag)
}

function renderToast(): void {
  toastMount.replaceChildren()
  if (!state.toast) return
  const s = t()
  const toastObj = state.toast
  const toastEl = el('div', { class: 'toast' }, el('span', undefined, toastObj.message))
  if (toastObj.undoItemId !== undefined && toastObj.undoRev !== undefined && toastObj.undoChecked !== undefined) {
    const undo = el('button', { class: 'toast-undo', type: 'button' }, s.undo)
    undo.addEventListener('click', async () => {
      if (state.busy) return
      const id = toastObj.undoItemId!
      const undoRev = toastObj.undoRev!
      const undoPath = toastObj.undoFilePath
      const chk = toastObj.undoChecked!
      const prevSec = toastObj.undoSection
      state.toast = null
      renderToast()
      state.busy = true
      try {
        const next = await orca.plugin.request('todos.toggle', {
          id,
          expectedRev: undoRev,
          checked: chk,
          restoreSection: prevSec,
          expectedFilePath: undoPath
        })
        applyBoardResponse(next)
      } catch (e) {
        showToast({ message: `Undo failed: ${e instanceof Error ? e.message : String(e)}` })
      } finally {
        state.busy = false
        renderBoard()
      }
    })
    toastEl.append(undo)
  }
  toastMount.append(toastEl)
}

function renderAll(): void {
  ensureTopbar()
  renderBoard()
  renderToast()
}

orca.plugin.on('todos.changed', (nextBoard) => {
  state.board = nextBoard
  state.loading = false
  ensureTopbar()
  // 编辑/新建/派发/设置表单打开时不覆盖用户草稿，只更新顶栏计数
  if (!state.creating && !state.editingId && !state.dispatchId && !state.settingsOpen) {
    renderBoard()
  }
})

void loadBoard(false)
