import { getEffectiveLocale, getStrings } from '../i18n'
import { el, ICONS, svgIcon } from './dom'
import { computeFilteredBoard, deriveBoardView } from './selectors'
import type { AppState, FilterTab, SemanticChip } from './state'

export interface TopbarHandlers {
  onNew: () => void
  onRefresh: () => void
  onOpenFile: () => void
  onToggleSettings: () => void
  onToggleTriage: () => void
  onTabChange: (tab: FilterTab) => void
  onChipChange: (chip: SemanticChip) => void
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

  function focusSearch(): void {
    if (!searchInputEl) return
    searchInputEl.focus()
    searchInputEl.select()
  }

  function updateMetaAndCounts(): void {
    if (!built) return
    const locale = getEffectiveLocale(state.board?.config.language ?? 'auto', orca.locale)
    const s = getStrings(locale)
    const view = deriveBoardView(state.board)
    const filtered = computeFilteredBoard(view, state.search, state.botFilter)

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

    // 专注清零只计待决策的紧急 + 普通项，自动跳过已移入「进行中」等待跟进的条目
    const triageCount = view.counts.urgent + view.counts.todo
    const triageBtn = mount.querySelector<HTMLButtonElement>('#triage-btn')
    if (triageBtn) {
      const labelEl = triageBtn.querySelector<HTMLElement>('.triage-btn-label')
      const countEl = triageBtn.querySelector<HTMLElement>('.triage-btn-count')
      const triageLabel = state.triageMode ? s.triageExit : s.triageEnter(triageCount)
      triageBtn.classList.toggle('active', state.triageMode)
      triageBtn.setAttribute('aria-pressed', String(state.triageMode))
      triageBtn.disabled = !state.triageMode && triageCount === 0
      triageBtn.title = `${triageLabel} (F)`
      triageBtn.setAttribute('aria-label', `${triageLabel} (F)`)
      if (labelEl) {
        labelEl.textContent = triageLabel
      }
      if (countEl) {
        countEl.textContent = String(triageCount)
      }
    }

    const settingsBtn = mount.querySelector<HTMLButtonElement>('#settings-btn')
    if (settingsBtn) {
      settingsBtn.disabled = !state.board
      settingsBtn.classList.toggle('active', state.settingsOpen)
    }

    const navWrap = mount.querySelector<HTMLElement>('#topbar-nav-wrap')
    if (navWrap) {
      navWrap.hidden = state.triageMode
    }

    // 五个 Tab 显示当前搜索与 Bot 过滤下的实时命中数
    for (const id of ['open', 'urgent', 'doing', 'todo', 'done'] as const) {
      const btn = mount.querySelector<HTMLElement>(`button[data-tab="${id}"]`)
      const badge = mount.querySelector<HTMLElement>(`span[data-count="${id}"]`)
      if (btn) {
        btn.classList.toggle('active', state.tab === id)
        btn.setAttribute('aria-selected', String(state.tab === id))
        btn.classList.toggle('urgent-tab', id === 'urgent' && filtered.counts.urgent > 0)
        btn.classList.toggle('doing-tab', id === 'doing' && filtered.counts.doing > 0)
      }
      if (badge) badge.textContent = String(filtered.counts[id])
    }

    if (searchInputEl && searchInputEl.value !== state.search && document.activeElement !== searchInputEl) {
      searchInputEl.value = state.search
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

    // 语义切片条：严格按当前 Tab 计算「已承诺/催办」命中数，避免在紧急 Tab 误显示普通区的计数
    const chipBar = mount.querySelector<HTMLElement>('#semantic-bar')
    if (chipBar) {
      const tabPromisedCount =
        state.tab === 'urgent'
          ? filtered.promisedCounts.urgent
          : state.tab === 'doing'
            ? filtered.promisedCounts.doing
            : state.tab === 'todo'
              ? filtered.promisedCounts.todo
              : state.tab === 'open'
                ? filtered.promisedCounts.open
                : 0
      const showChips = !state.triageMode && state.tab !== 'done' && tabPromisedCount > 0
      const showTruncNotice = Boolean(!state.triageMode && state.board?.truncated && state.search.trim())
      if (!state.triageMode && !showChips && state.semanticChip !== 'all') {
        state.semanticChip = 'all'
      }
      chipBar.hidden = !showChips && !showTruncNotice
      const chipAll = chipBar.querySelector<HTMLButtonElement>('button[data-chip="all"]')
      const chipPromised = chipBar.querySelector<HTMLButtonElement>('button[data-chip="promised"]')
      const truncHint = chipBar.querySelector<HTMLElement>('#search-trunc-hint')
      if (chipAll && chipPromised) {
        chipAll.hidden = !showChips
        chipPromised.hidden = !showChips
        if (showChips) {
          const baseCount =
            state.tab === 'urgent'
              ? filtered.counts.urgent
              : state.tab === 'doing'
                ? filtered.counts.doing
                : state.tab === 'todo'
                  ? filtered.counts.todo
                  : filtered.counts.open
          chipAll.textContent = s.chipAll(baseCount)
          chipAll.classList.toggle('active', state.semanticChip === 'all')
          chipAll.setAttribute('aria-pressed', String(state.semanticChip === 'all'))
          chipPromised.textContent = s.chipPromised(tabPromisedCount)
          chipPromised.classList.toggle('active', state.semanticChip === 'promised')
          chipPromised.setAttribute('aria-pressed', String(state.semanticChip === 'promised'))
        }
      }
      if (truncHint) {
        truncHint.hidden = !showTruncNotice
        if (showTruncNotice && state.board) {
          truncHint.textContent = s.searchTruncatedScope(state.board.items.length, state.board.totalItems)
        }
      }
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
        { class: 'brand-text' },
        el('h1', { class: 'brand-title' }, s.appTitle),
        el('div', { class: 'sync-meta', id: 'sync-meta-wrap' }, el('span', { class: 'sync-dot' }), el('span', { class: 'sync-meta-text', id: 'sync-meta-text' }, '…'))
      )
    )

    const triageBtn = el(
      'button',
      { id: 'triage-btn', class: 'btn btn-triage', type: 'button', title: `${s.triageEnter(0)} (F)`, 'aria-label': `${s.triageEnter(0)} (F)` },
      svgIcon(ICONS.spark, 12),
      el('span', { class: 'triage-btn-label' }, s.triageEnter(0)),
      el('span', { class: 'triage-btn-count', 'aria-hidden': 'true' }, '0')
    )
    triageBtn.addEventListener('click', handlers.onToggleTriage)

    const addBtn = el('button', { id: 'new-btn', class: 'btn btn-primary', type: 'button', title: `${s.newBtn} (C)` }, svgIcon(ICONS.plus, 13), s.newBtn)
    addBtn.addEventListener('click', handlers.onNew)

    const refreshBtn = el('button', { class: 'btn-icon', type: 'button', title: s.refreshTip, 'aria-label': s.refreshTip }, svgIcon(ICONS.refresh, 14))
    refreshBtn.addEventListener('click', handlers.onRefresh)

    const openFileBtn = el('button', { class: 'btn-icon', type: 'button', title: s.openFileTip, 'aria-label': s.openFileTip }, svgIcon(ICONS.file, 14))
    openFileBtn.addEventListener('click', handlers.onOpenFile)

    const settingsBtn = el(
      'button',
      { id: 'settings-btn', class: 'btn-icon', type: 'button', title: s.settingsTip, 'aria-label': s.settingsTip },
      svgIcon(ICONS.settings, 14)
    )
    settingsBtn.addEventListener('click', handlers.onToggleSettings)

    topRow.append(brand, el('div', { class: 'topbar-actions' }, triageBtn, addBtn, refreshBtn, openFileBtn, settingsBtn))
    topbar.append(topRow)

    const navWrap = el('div', { id: 'topbar-nav-wrap' })
    const tabs = el('nav', { class: 'tabs', id: 'tabs-nav', role: 'tablist' })
    for (const id of ['open', 'urgent', 'doing', 'todo', 'done'] as const) {
      const label =
        id === 'open'
          ? s.tabOpen
          : id === 'urgent'
            ? s.tabUrgent
            : id === 'doing'
              ? s.tabDoing
              : id === 'todo'
                ? s.tabTodo
                : s.tabDone
      const btn = el(
        'button',
        { class: 'tab', 'data-tab': id, type: 'button', role: 'tab' },
        el('span', { class: 'tab-label' }, label),
        el('span', { class: 'tab-count', 'data-count': id }, '0')
      )
      btn.addEventListener('click', () => handlers.onTabChange(id))
      tabs.append(btn)
    }
    navWrap.append(tabs)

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

    const botFilter = el('select', { class: 'bot-select', id: 'bot-filter-select', 'aria-label': s.allBots })
    botFilter.addEventListener('change', () => handlers.onBotFilterChange(botFilter.value))

    toolbar.append(searchWrap, botFilter)
    navWrap.append(toolbar)

    const chipBar = el('div', { class: 'semantic-bar', id: 'semantic-bar', hidden: true })
    const chipAll = el('button', { class: 'sem-chip active', 'data-chip': 'all', type: 'button' }, s.chipAll(0))
    chipAll.addEventListener('click', () => handlers.onChipChange('all'))
    const chipPromised = el('button', { class: 'sem-chip', 'data-chip': 'promised', type: 'button' }, s.chipPromised(0))
    chipPromised.addEventListener('click', () => handlers.onChipChange('promised'))
    const truncHint = el('span', { class: 'search-trunc-hint', id: 'search-trunc-hint', hidden: true })
    chipBar.append(chipAll, chipPromised, truncHint)
    navWrap.append(chipBar)

    topbar.append(navWrap)
    mount.replaceChildren(topbar)
    updateMetaAndCounts()
  }

  return { ensure, updateMetaAndCounts, invalidateLocale, focusSearch }
}
