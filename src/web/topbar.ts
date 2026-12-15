import { getEffectiveLocale, getStrings } from '../i18n'
import { el, ICONS, svgIcon } from './dom'
import { deriveBoardView } from './selectors'
import type { AppState, FilterTab } from './state'

export interface TopbarHandlers {
  onNew: () => void
  onRefresh: () => void
  onOpenFile: () => void
  onToggleSettings: () => void
  onTabChange: (tab: FilterTab) => void
  onSearchChange: (q: string) => void
  onBotFilterChange: (bot: string) => void
}

/** 持久顶栏管理器：搜索输入框 DOM 仅构建一次，永远不因外部刷新或 Toast 而丢焦点/断中文 IME */
export function createTopbarController(mount: HTMLElement, state: AppState, handlers: TopbarHandlers) {
  let built = false
  let builtLocale = ''
  let searchInputEl: HTMLInputElement | null = null

  function invalidateLocale(): void {
    built = false
  }

  function updateMetaAndCounts(): void {
    if (!built) return
    const locale = getEffectiveLocale(state.board?.config.language ?? 'auto', orca.locale)
    const s = getStrings(locale)
    const view = deriveBoardView(state.board)

    const metaWrap = mount.querySelector<HTMLElement>('#sync-meta-wrap')
    const metaText = mount.querySelector<HTMLElement>('#sync-meta-text')
    if (metaWrap && metaText) {
      const updatedShort = state.board?.updatedAt
        ? state.board.updatedAt.replace(/^\d{4}-/, '').replace(/\s*\([^)]+\)/, '')
        : '…'
      const fileName = (state.board?.config.todoFilePath || '~/orca/TODO.md').split('/').pop() || 'TODO.md'
      metaWrap.title = state.board?.filePath || ''
      metaText.textContent = `${fileName} · ${updatedShort}`
    }

    const settingsBtn = mount.querySelector<HTMLElement>('#settings-btn')
    settingsBtn?.classList.toggle('active', state.settingsOpen)

    for (const id of ['open', 'urgent', 'todo', 'done'] as const) {
      const btn = mount.querySelector<HTMLElement>(`button[data-tab="${id}"]`)
      const badge = mount.querySelector<HTMLElement>(`span[data-count="${id}"]`)
      if (btn) {
        btn.classList.toggle('active', state.tab === id)
        btn.classList.toggle('urgent-tab', id === 'urgent' && view.counts.urgent > 0)
      }
      if (badge) badge.textContent = String(view.counts[id])
    }

    const botFilter = mount.querySelector<HTMLSelectElement>('#bot-filter-select')
    if (botFilter) {
      const desiredValues = ['all', ...view.filterBots, 'none']
      const existingValues = Array.from(botFilter.options).map((o) => o.value)
      if (desiredValues.join('\0') !== existingValues.join('\0')) {
        botFilter.replaceChildren()
        botFilter.append(el('option', { value: 'all' }, s.allBots))
        for (const b of view.filterBots) botFilter.append(el('option', { value: b }, b))
        botFilter.append(el('option', { value: 'none' }, s.unassignedBot))
      }
      if (!desiredValues.includes(state.botFilter)) state.botFilter = 'all'
      botFilter.value = state.botFilter
    }
  }

  function ensure(): void {
    const localeKey = getEffectiveLocale(state.board?.config.language ?? 'auto', orca.locale)
    if (built && builtLocale === localeKey) {
      updateMetaAndCounts()
      return
    }
    built = true
    builtLocale = localeKey
    const s = getStrings(localeKey)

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
    addBtn.addEventListener('click', handlers.onNew)

    const refreshBtn = el('button', { class: 'btn-icon', type: 'button', title: s.refreshTip }, svgIcon(ICONS.refresh, 14))
    refreshBtn.addEventListener('click', handlers.onRefresh)

    const openFileBtn = el('button', { class: 'btn-icon', type: 'button', title: s.openFileTip }, svgIcon(ICONS.file, 14))
    openFileBtn.addEventListener('click', handlers.onOpenFile)

    const settingsBtn = el('button', { id: 'settings-btn', class: 'btn-icon', type: 'button', title: s.settingsTip }, svgIcon(ICONS.settings, 14))
    settingsBtn.addEventListener('click', handlers.onToggleSettings)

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
      btn.addEventListener('click', () => handlers.onTabChange(id))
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
      handlers.onSearchChange(searchInputEl?.value ?? '')
    })
    searchInputEl.addEventListener('input', () => {
      if (composing) return
      handlers.onSearchChange(searchInputEl?.value ?? '')
    })
    searchWrap.append(searchInputEl)

    const botFilter = el('select', { class: 'bot-select', id: 'bot-filter-select' })
    botFilter.addEventListener('change', () => handlers.onBotFilterChange(botFilter.value))

    toolbar.append(searchWrap, botFilter)
    topbar.append(toolbar)
    mount.replaceChildren(topbar)
    updateMetaAndCounts()
  }

  return { ensure, updateMetaAndCounts, invalidateLocale }
}
