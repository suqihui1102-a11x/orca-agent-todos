import { getEffectiveLocale, getStrings, type Strings } from '../i18n'
import type { LanguageMode, TodoBoard, TodoItem, TodoLink, TodoSection } from '../protocol'
import { STYLES } from './style'

type FilterTab = 'open' | 'urgent' | 'todo' | 'done'

interface ToastState {
  message: string
  undoItemId?: string
  undoChecked?: boolean
}

const PAGE_LIMIT = 60

const styleEl = document.createElement('style')
styleEl.textContent = STYLES
document.head.append(styleEl)

const root = document.createElement('div')
root.className = 'app'
document.body.append(root)

orca.on('theme', ({ colorScheme }) => {
  document.documentElement.classList.toggle('light', colorScheme === 'light')
})

const state: {
  board: TodoBoard | null
  loading: boolean
  tab: FilterTab
  search: string
  botFilter: string
  visibleLimit: number
  creating: boolean
  settingsOpen: boolean
  editingId: string | null
  dispatchId: string | null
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
  tab: 'open',
  search: '',
  botFilter: 'all',
  visibleLimit: PAGE_LIMIT,
  creating: false,
  settingsOpen: false,
  editingId: null,
  dispatchId: null,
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

function t(): Strings {
  const mode: LanguageMode = state.board?.config.language ?? 'auto'
  return getStrings(getEffectiveLocale(mode, orca.locale))
}

function showToast(toast: ToastState, ms = 3600): void {
  state.toast = toast
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    state.toast = null
    render()
  }, ms)
  render()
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

function openExternalSafe(url: string): void {
  if (!/^https?:\/\//i.test(url)) return
  void orca.shell.openExternal(url)
}

function botColorClass(name: string): string {
  let h = 0
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0
  return `c${h % 6}`
}

function collectBotNames(): string[] {
  const set = new Set<string>()
  const def = state.board?.effectiveDefaultBot
  if (def) set.add(def)
  for (const b of state.board?.availableBots ?? []) set.add(b)
  for (const item of state.board?.items ?? []) {
    if (item.suggestedBot) set.add(item.suggestedBot)
  }
  return Array.from(set)
}

function renderRichText(container: HTMLElement, text: string): void {
  const tokenRe = /(`[^`]+`|\[[^\]]+\]\(https?:\/\/[^)\s]+\))/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = tokenRe.exec(text)) !== null) {
    if (m.index > last) container.append(document.createTextNode(text.slice(last, m.index)))
    const tok = m[0]
    if (tok.startsWith('`') && tok.endsWith('`')) {
      container.append(el('code', undefined, tok.slice(1, -1)))
    } else {
      const lm = tok.match(/^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/)
      if (lm) {
        const a = el('a', { class: 'inline-link', title: lm[2] }, lm[1])
        a.addEventListener('click', (e) => {
          e.preventDefault()
          openExternalSafe(lm[2])
        })
        container.append(a)
      } else {
        container.append(document.createTextNode(tok))
      }
    }
    last = m.index + tok.length
  }
  if (last < text.length) container.append(document.createTextNode(text.slice(last)))
}

function openCreateComposer(): void {
  state.creating = !state.creating
  state.settingsOpen = false
  state.editingId = null
  state.dispatchId = null
  if (state.creating) {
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
  render()
  if (state.creating) {
    root.querySelector<HTMLInputElement>('#draft-title')?.focus()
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
  render()
}

function startEdit(item: TodoItem): void {
  state.editingId = item.id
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
  render()
}

function startDispatch(item: TodoItem): void {
  if (state.dispatchId === item.id) {
    state.dispatchId = null
    render()
    return
  }
  const s = t()
  const defBot = state.board?.effectiveDefaultBot || 'secretary'
  state.dispatchId = item.id
  state.editingId = null
  state.creating = false
  state.settingsOpen = false
  state.confirmDeleteId = null
  state.dispatchTarget = defBot
  state.dispatchText =
    item.suggestedBot && item.suggestedBot !== defBot
      ? s.presetDelegateText(item.suggestedBot)
      : s.presetCheckText
  render()
}

async function loadBoard(force = false): Promise<void> {
  state.loading = !state.board
  render()
  try {
    state.board = await orca.plugin.request('todos.load', { force })
  } catch (e) {
    showToast({ message: `Load failed: ${e instanceof Error ? e.message : String(e)}` })
  } finally {
    state.loading = false
    render()
  }
}

async function submitCreate(): Promise<void> {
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
  const targetBot = state.board?.effectiveDefaultBot || 'secretary'
  const noteVal = state.draft.note.trim()

  const nextBoard = await orca.plugin.request('todos.upsert', {
    section: state.draft.section,
    title,
    source: state.draft.source,
    detail: state.draft.detail,
    suggestedBot: state.draft.suggestedBot,
    note: noteVal,
    links
  })
  state.board = nextBoard
  state.creating = false
  render()

  if (shouldNotify) {
    const newItem = nextBoard.items.find((i) => i.title === title)
    const res = await orca.plugin.request('todos.notifyAgent', {
      targetBot,
      itemId: newItem?.id,
      instruction: noteVal ? `${s.presetCheckText} (${noteVal})` : s.presetCheckText
    })
    showToast({ message: res.ok ? s.toastSynced(targetBot) : res.message })
  } else {
    showToast({ message: s.toastSaved })
  }
}

async function submitEdit(item: TodoItem): Promise<void> {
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

  state.board = await orca.plugin.request('todos.upsert', {
    id: item.id,
    section: state.draft.section,
    title,
    timestamp: item.timestamp,
    source: state.draft.source,
    detail: state.draft.detail,
    suggestedBot: state.draft.suggestedBot,
    note: state.draft.note,
    links: nextLinks
  })
  state.editingId = null
  showToast({ message: s.toastSaved })
}

async function sendDispatch(itemId: string): Promise<void> {
  if (state.dispatching) return
  state.dispatching = true
  render()
  try {
    const res = await orca.plugin.request('todos.notifyAgent', {
      targetBot: state.dispatchTarget,
      itemId,
      instruction: state.dispatchText.trim()
    })
    if (res.ok) {
      state.dispatchId = null
      showToast({ message: `✓ ${res.message}` })
    } else {
      showToast({ message: res.message }, 5000)
    }
  } finally {
    state.dispatching = false
    render()
  }
}

async function syncPendingToDefaultBot(): Promise<void> {
  if (state.syncingPending) return
  const s = t()
  const target = state.board?.effectiveDefaultBot || 'secretary'
  state.syncingPending = true
  render()
  try {
    const res = await orca.plugin.request('todos.notifyAgent', {
      targetBot: target,
      instruction: '',
      clearPendingChanges: true
    })
    showToast({ message: res.ok ? s.toastSynced(target) : res.message }, 4200)
  } finally {
    state.syncingPending = false
    render()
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
          render()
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
  const bots = collectBotNames()
  if (state.settingsDraft.defaultBot && !bots.includes(state.settingsDraft.defaultBot)) {
    bots.unshift(state.settingsDraft.defaultBot)
  }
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

  const saveBtn = el('button', { class: 'btn btn-primary btn-xs', type: 'button' }, s.settingsSave)
  saveBtn.addEventListener('click', async () => {
    state.board = await orca.plugin.request('todos.saveSettings', {
      todoFilePath: state.settingsDraft.todoFilePath,
      defaultBot: state.settingsDraft.defaultBot,
      language: state.settingsDraft.language,
      notifyOnUrgent: state.settingsDraft.notifyOnUrgent
    })
    state.settingsOpen = false
    showToast({ message: t().toastSettingsSaved })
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
        render()
      })
      return cancel
    })()
  )
  form.append(head)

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
  titleInput.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      void (mode === 'create' ? submitCreate() : item && submitEdit(item))
    }
  })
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
  const botNames = collectBotNames()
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
  const defBot = state.board?.effectiveDefaultBot || 'secretary'
  if (mode === 'create') {
    const chk = el('input', { type: 'checkbox', checked: state.draft.notifyDefaultBot })
    chk.addEventListener('change', () => {
      state.draft.notifyDefaultBot = chk.checked
    })
    footer.append(el('label', { class: 'check-label' }, chk, s.notifyAfterCreate(defBot)))
  } else {
    footer.append(el('span', { style: 'font-size: 11px; color: var(--muted-fg);' }, s.shortcutHint))
  }

  const saveBtn = el('button', { class: 'btn btn-primary btn-xs', type: 'button' }, mode === 'create' ? s.addSubmit : s.saveSubmit)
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
    { class: `chk${item.checked ? ' checked' : ''}`, type: 'button' },
    item.checked ? svgIcon(ICONS.check, 12) : null
  )
  chk.addEventListener('click', async () => {
    const prevChecked = item.checked
    state.board = await orca.plugin.request('todos.toggle', { id: item.id, checked: !prevChecked })
    const shortTitle = item.title.slice(0, 22)
    showToast({
      message: !prevChecked ? s.toastCompleted(shortTitle) : s.toastReopened(shortTitle),
      undoItemId: item.id,
      undoChecked: prevChecked
    })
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

  body.append(el('h3', { class: 'card-title' }, item.title))

  if (item.detail) {
    const detailEl = el('p', { class: 'card-detail' })
    renderRichText(detailEl, item.detail)
    body.append(detailEl)
  }

  if (item.note) {
    body.append(el('div', { class: 'note-box' }, el('span', { class: 'note-label' }, s.notePrefix), item.note))
  }

  if (item.links.length > 0) {
    const linksRow = el('div', { class: 'links-row' })
    for (const l of item.links) {
      const btn = el('button', { class: 'link-chip', type: 'button', title: l.url }, l.label || 'Link', svgIcon(ICONS.ext, 10))
      btn.addEventListener('click', () => openExternalSafe(l.url))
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
    const moveBtn = el('button', { class: 'ghost-btn', type: 'button' }, moveTarget === 'urgent' ? s.markUrgent : s.demoteTodo)
    moveBtn.addEventListener('click', async () => {
      state.board = await orca.plugin.request('todos.move', { id: item.id, section: moveTarget })
      showToast({ message: moveTarget === 'urgent' ? s.toastUrgent : s.toastTodo })
    })
    leftGroup.append(moveBtn)
  }

  const agentBtn = el('button', { class: 'ghost-btn agent-trigger', type: 'button' }, svgIcon(ICONS.zap, 11), s.sendToAgent)
  agentBtn.addEventListener('click', () => startDispatch(item))
  leftGroup.append(agentBtn)

  const rightGroup = el('div', { class: 'action-group' })
  if (state.confirmDeleteId === item.id) {
    const delConfirm = el('button', { class: 'btn btn-xs btn-danger', type: 'button' }, s.confirmDelete)
    delConfirm.addEventListener('click', async () => {
      state.confirmDeleteId = null
      state.board = await orca.plugin.request('todos.delete', { id: item.id })
      showToast({ message: s.toastDeleted })
    })
    const delCancel = el('button', { class: 'ghost-btn', type: 'button' }, s.cancel)
    delCancel.addEventListener('click', () => {
      state.confirmDeleteId = null
      render()
    })
    rightGroup.append(delConfirm, delCancel)
  } else {
    const delBtn = el('button', { class: 'ghost-btn danger', type: 'button', title: s.deleteTip }, svgIcon(ICONS.trash, 11))
    delBtn.addEventListener('click', () => {
      state.confirmDeleteId = item.id
      render()
    })
    rightGroup.append(delBtn)
  }

  actions.append(leftGroup, rightGroup)
  body.append(actions)

  if (state.dispatchId === item.id) {
    const drawer = el('div', { class: 'drawer' })
    const botChoices = collectBotNames()
    const botRow = el('div', { class: 'bot-pills-row' }, el('span', { style: 'font-size:11px;color:var(--muted-fg);' }, s.sendTargetLabel))
    if (botChoices.length === 0) {
      botRow.append(el('span', { style: 'font-size:11px;color:var(--muted-fg);' }, s.noBotsHint))
    } else {
      for (const b of botChoices.slice(0, 8)) {
        const label = item.suggestedBot === b ? `${b} ★` : b
        const choice = el('button', { class: `bot-choice${state.dispatchTarget === b ? ' selected' : ''}`, type: 'button' }, label)
        choice.addEventListener('click', () => {
          state.dispatchTarget = b
          render()
        })
        botRow.append(choice)
      }
    }
    drawer.append(botRow)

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
        render()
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
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') void sendDispatch(item.id)
    })
    drawer.append(ta)

    const dFooter = el(
      'div',
      { class: 'composer-footer' },
      el('span', { style: 'font-size:10.5px;color:var(--muted-fg);' }, s.dispatchVia(state.dispatchTarget || 'bot')),
      el(
        'div',
        { class: 'action-group' },
        (() => {
          const c = el('button', { class: 'btn btn-xs', type: 'button' }, s.collapse)
          c.addEventListener('click', () => {
            state.dispatchId = null
            render()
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

function render(): void {
  const s = t()
  const frag = document.createDocumentFragment()
  const items = state.board?.items ?? []
  const urgentItems = items.filter((i) => i.section === 'urgent' && !i.checked)
  const todoItems = items.filter((i) => i.section === 'todo' && !i.checked)
  const doneItems = items.filter((i) => i.checked || i.section === 'done')
  const openCount = urgentItems.length + todoItems.length
  const defBot = state.board?.effectiveDefaultBot || 'secretary'

  const topbar = el('header', { class: 'topbar' })
  const topRow = el('div', { class: 'topbar-row' })

  const updatedShort = state.board?.updatedAt
    ? state.board.updatedAt.replace(/^\d{4}-/, '').replace(/\s*\([^)]+\)/, '')
    : '…'
  const fileName = (state.board?.config.todoFilePath || '~/orca/TODO.md').split('/').pop() || 'TODO.md'

  const brand = el(
    'div',
    { class: 'brand' },
    el('div', { class: 'brand-icon' }, svgIcon(ICONS.flag, 14)),
    el(
      'div',
      undefined,
      el('h1', { class: 'brand-title' }, s.appTitle),
      el(
        'div',
        { class: 'sync-meta', title: state.board?.filePath || '' },
        el('span', { class: 'sync-dot' }),
        el('span', undefined, `${fileName} · ${updatedShort}`)
      )
    )
  )

  const addBtn = el('button', { class: 'btn btn-primary', type: 'button' }, svgIcon(ICONS.plus, 13), s.newBtn)
  addBtn.addEventListener('click', openCreateComposer)

  const refreshBtn = el('button', { class: 'btn-icon', type: 'button', title: s.refreshTip }, svgIcon(ICONS.refresh, 14))
  refreshBtn.addEventListener('click', () => void loadBoard(true))

  const openFileBtn = el('button', { class: 'btn-icon', type: 'button', title: s.openFileTip }, svgIcon(ICONS.file, 14))
  openFileBtn.addEventListener('click', async () => {
    const res = await orca.plugin.request('todos.openFile', {})
    if (!res.ok) showToast({ message: res.error || 'Failed to open file' })
  })

  const settingsBtn = el(
    'button',
    { class: `btn-icon${state.settingsOpen ? ' active' : ''}`, type: 'button', title: s.settingsTip },
    svgIcon(ICONS.settings, 14)
  )
  settingsBtn.addEventListener('click', toggleSettings)

  topRow.append(brand, el('div', { class: 'topbar-actions' }, addBtn, refreshBtn, openFileBtn, settingsBtn))
  topbar.append(topRow)

  const tabs = el('nav', { class: 'tabs' })
  const tabDefs: { id: FilterTab; label: string; count: number; extraClass?: string }[] = [
    { id: 'open', label: s.tabOpen, count: openCount },
    { id: 'urgent', label: s.tabUrgent, count: urgentItems.length, extraClass: urgentItems.length > 0 ? 'urgent-tab' : '' },
    { id: 'todo', label: s.tabTodo, count: todoItems.length },
    { id: 'done', label: s.tabDone, count: doneItems.length }
  ]
  for (const td of tabDefs) {
    const btn = el(
      'button',
      { class: `tab${state.tab === td.id ? ' active' : ''}${td.extraClass ? ` ${td.extraClass}` : ''}`, type: 'button' },
      el('span', undefined, td.label),
      el('span', { class: 'tab-count' }, String(td.count))
    )
    btn.addEventListener('click', () => {
      state.tab = td.id
      state.visibleLimit = PAGE_LIMIT
      render()
    })
    tabs.append(btn)
  }
  topbar.append(tabs)

  const toolbar = el('div', { class: 'toolbar' })
  const searchWrap = el('div', { class: 'search-wrap' }, el('span', { class: 'search-icon' }, svgIcon(ICONS.search, 13)))
  const searchInput = el('input', {
    class: 'search-input',
    type: 'search',
    placeholder: s.searchPlaceholder,
    value: state.search
  })
  let composing = false
  const applySearch = () => {
    state.search = searchInput.value
    state.visibleLimit = PAGE_LIMIT
    render()
    const nextInput = root.querySelector<HTMLInputElement>('.search-input')
    if (nextInput) {
      nextInput.focus()
      nextInput.setSelectionRange(nextInput.value.length, nextInput.value.length)
    }
  }
  searchInput.addEventListener('compositionstart', () => {
    composing = true
  })
  searchInput.addEventListener('compositionend', () => {
    composing = false
    applySearch()
  })
  searchInput.addEventListener('input', () => {
    if (!composing) applySearch()
  })
  searchWrap.append(searchInput)

  const botFilter = el('select', { class: 'bot-select' })
  botFilter.append(el('option', { value: 'all', selected: state.botFilter === 'all' }, s.allBots))
  for (const b of collectBotNames()) {
    botFilter.append(el('option', { value: b, selected: state.botFilter === b }, b))
  }
  botFilter.append(el('option', { value: 'none', selected: state.botFilter === 'none' }, s.unassignedBot))
  botFilter.addEventListener('change', () => {
    state.botFilter = botFilter.value
    state.visibleLimit = PAGE_LIMIT
    render()
  })

  toolbar.append(searchWrap, botFilter)
  topbar.append(toolbar)
  frag.append(topbar)

  if (state.board?.error) {
    frag.append(el('div', { class: 'error-banner' }, state.board.error))
  }

  if (state.settingsOpen) {
    frag.append(buildSettingsDrawer())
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
        (() => {
          const notifyBtn = el(
            'button',
            { class: 'btn btn-soft btn-xs', type: 'button', disabled: state.syncingPending },
            svgIcon(ICONS.send, 11),
            state.syncingPending ? s.syncing : s.notifyBot(defBot)
          )
          notifyBtn.addEventListener('click', () => void syncPendingToDefaultBot())
          return notifyBtn
        })(),
        (() => {
          const dismissBtn = el('button', { class: 'ghost-btn', type: 'button', title: s.dismissPendingTip }, '×')
          dismissBtn.addEventListener('click', async () => {
            state.board = await orca.plugin.request('todos.clearPending', {})
            render()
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
          render()
        })
        content.append(moreBtn)
      }
    }
  }

  frag.append(content)

  if (state.toast) {
    const toastObj = state.toast
    const toastEl = el('div', { class: 'toast' }, el('span', undefined, toastObj.message))
    if (toastObj.undoItemId !== undefined && toastObj.undoChecked !== undefined) {
      const undo = el('button', { class: 'toast-undo', type: 'button' }, s.undo)
      undo.addEventListener('click', async () => {
        const id = toastObj.undoItemId!
        const chk = toastObj.undoChecked!
        state.toast = null
        state.board = await orca.plugin.request('todos.toggle', { id, checked: chk })
        render()
      })
      toastEl.append(undo)
    }
    frag.append(toastEl)
  }

  root.replaceChildren(frag)
}

orca.plugin.on('todos.changed', (nextBoard) => {
  state.board = nextBoard
  state.loading = false
  if (!state.creating && !state.editingId && !state.dispatchId && !state.settingsOpen) {
    render()
  }
})

void loadBoard(false)
