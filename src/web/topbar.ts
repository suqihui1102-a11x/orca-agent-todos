import { getEffectiveLocale, getStrings, type Strings } from '../i18n'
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
  onToggleSearch?: () => void
  onToggleQuickCapture?: () => void
  onToggleTopbarMenu?: () => void
}

const TAB_DEFS: readonly { id: FilterTab; label: (s: Strings) => string }[] = [
  { id: 'open', label: (s) => s.tabOpen },
  { id: 'urgent', label: (s) => s.tabUrgent },
  { id: 'doing', label: (s) => s.tabDoing },
  { id: 'todo', label: (s) => s.tabTodo },
  { id: 'done', label: (s) => s.tabDone }
]

/** 方向 B 极净两层顶栏：首行仅留标题、搜索图标、更多菜单与「+ 新建」胶囊，搜索筛选条与工具项按需展开 */
export function createTopbarController(mount: HTMLElement, state: AppState, handlers: TopbarHandlers) {
  let built = false
  let builtLocale = ''
  let searchInputEl: HTMLInputElement | null = null
  let metaWrapEl: HTMLElement | null = null
  let metaTextEl: HTMLElement | null = null
  let syncDotEl: HTMLElement | null = null
  let searchToggleBtnEl: HTMLButtonElement | null = null
  let moreBtnEl: HTMLButtonElement | null = null
  let topbarMenuEl: HTMLElement | null = null
  let triageBtnEl: HTMLButtonElement | null = null
  let triageLabelEl: HTMLElement | null = null
  let quickToggleMarkEl: HTMLElement | null = null
  let settingsBtnEl: HTMLButtonElement | null = null
  let navWrapEl: HTMLElement | null = null
  let filterTrayEl: HTMLElement | null = null
  let botFilterEl: HTMLSelectElement | null = null
  let chipBarEl: HTMLElement | null = null
  let chipAllEl: HTMLButtonElement | null = null
  let chipPromisedEl: HTMLButtonElement | null = null
  let truncHintEl: HTMLElement | null = null
  const tabEls = new Map<FilterTab, HTMLButtonElement>()

  function invalidateLocale(): void {
    built = false
  }

  function focusSearch(): void {
    if (!state.searchOpen) {
      if (handlers.onToggleSearch) handlers.onToggleSearch()
      else {
        state.searchOpen = true
        updateMetaAndCounts()
      }
    }
    if (!searchInputEl) return
    searchInputEl.focus()
    searchInputEl.select()
  }

  function updateMetaAndCounts(): void {
    if (!built) return
    const locale = getEffectiveLocale(state.board?.config.language ?? 'auto', orca.locale)
    const s = getStrings(locale)
    const view = deriveBoardView(state.board)

    if (metaWrapEl && metaTextEl) {
      const updatedShort = state.board?.updatedAt
        ? state.board.updatedAt.replace(/^\d{4}-/, '').replace(/\s*\([^)]+\)/, '')
        : '…'
      metaWrapEl.title = state.board?.filePath || ''
      metaTextEl.textContent = s.openSummarySubtitle(view.counts.open, updatedShort)
    }

    if (syncDotEl) {
      const hasError = Boolean(state.board?.error)
      const hasWarn = Boolean(
        !hasError && (state.board?.configWarning || state.board?.storageError || state.board?.mcpWarning)
      )
      syncDotEl.hidden = !hasError && !hasWarn
      syncDotEl.classList.toggle('is-error', hasError)
      syncDotEl.classList.toggle('is-warn', hasWarn)
    }

    const triageCount = view.counts.urgent + view.counts.todo
    if (triageBtnEl) {
      const triageLabel = state.triageMode ? s.triageExit : s.triageEnter(triageCount)
      triageBtnEl.classList.toggle('active', state.triageMode)
      triageBtnEl.setAttribute('aria-pressed', String(state.triageMode))
      triageBtnEl.disabled = !state.triageMode && triageCount === 0
      triageBtnEl.title = `${triageLabel} (F)`
      triageBtnEl.setAttribute('aria-label', `${triageLabel} (F)`)
      if (triageLabelEl) triageLabelEl.textContent = triageLabel
    }

    if (quickToggleMarkEl) {
      quickToggleMarkEl.textContent = state.quickCaptureOpen ? '✓' : ''
    }

    if (settingsBtnEl) {
      settingsBtnEl.disabled = !state.board
      settingsBtnEl.classList.toggle('active', state.settingsOpen)
    }

    const hasActiveFilter = Boolean(state.search.trim() || state.botFilter !== 'all' || state.semanticChip !== 'all')
    if (searchToggleBtnEl) {
      searchToggleBtnEl.hidden = state.triageMode || state.settingsOpen
      searchToggleBtnEl.classList.toggle('active', state.searchOpen)
      searchToggleBtnEl.classList.toggle('has-filter', hasActiveFilter)
      searchToggleBtnEl.setAttribute('aria-expanded', String(state.searchOpen || hasActiveFilter))
    }

    if (moreBtnEl && topbarMenuEl) {
      moreBtnEl.classList.toggle('active', state.topbarMenuOpen)
      moreBtnEl.setAttribute('aria-expanded', String(state.topbarMenuOpen))
      topbarMenuEl.hidden = !state.topbarMenuOpen
    }

    const hideNav = state.triageMode || state.settingsOpen
    if (navWrapEl) {
      navWrapEl.hidden = hideNav
    }
    if (hideNav) return

    const filtered = computeFilteredBoard(view, state.search, state.botFilter)

    for (const def of TAB_DEFS) {
      const btn = tabEls.get(def.id)
      if (!btn) continue
      const cnt = filtered.counts[def.id]
      btn.classList.toggle('active', state.tab === def.id)
      btn.setAttribute('aria-selected', String(state.tab === def.id))
      btn.setAttribute('data-count', String(cnt))
      btn.setAttribute('aria-label', `${def.label(s)} (${cnt})`)
      btn.title = `${def.label(s)} · ${cnt}`
    }

    if (filterTrayEl) {
      filterTrayEl.hidden = !state.searchOpen && !hasActiveFilter
    }

    if (searchInputEl && searchInputEl.value !== state.search && document.activeElement !== searchInputEl) {
      searchInputEl.value = state.search
    }

    if (botFilterEl) {
      const desiredValues = ['all', ...view.filterBots, 'none']
      const existingValues = Array.from(botFilterEl.options ?? []).map((o) => o.value)
      if (desiredValues.join('\0') !== existingValues.join('\0')) {
        botFilterEl.replaceChildren()
        botFilterEl.append(el('option', { value: 'all' }, s.allBots))
        for (const b of view.filterBots) botFilterEl.append(el('option', { value: b }, b))
        botFilterEl.append(el('option', { value: 'none' }, s.unassignedBot))
      }
      if (!desiredValues.includes(state.botFilter)) state.botFilter = 'all'
      botFilterEl.value = state.botFilter
    }

    if (chipBarEl) {
      const tabPromisedCount = state.tab === 'done' ? 0 : filtered.promisedCounts[state.tab]
      const showChips = state.tab !== 'done' && tabPromisedCount > 0
      const showTruncNotice = Boolean(state.board?.truncated && state.search.trim())
      if (!showChips && state.semanticChip !== 'all') {
        state.semanticChip = 'all'
      }
      chipBarEl.hidden = !showChips && !showTruncNotice
      if (chipAllEl && chipPromisedEl) {
        chipAllEl.hidden = !showChips
        chipPromisedEl.hidden = !showChips
        if (showChips) {
          chipAllEl.textContent = s.chipAll(filtered.counts[state.tab])
          chipAllEl.classList.toggle('active', state.semanticChip === 'all')
          chipAllEl.setAttribute('aria-pressed', String(state.semanticChip === 'all'))
          chipPromisedEl.textContent = s.chipPromised(tabPromisedCount)
          chipPromisedEl.classList.toggle('active', state.semanticChip === 'promised')
          chipPromisedEl.setAttribute('aria-pressed', String(state.semanticChip === 'promised'))
        }
      }
      if (truncHintEl) {
        truncHintEl.hidden = !showTruncNotice
        if (showTruncNotice && state.board) {
          truncHintEl.textContent = s.searchTruncatedScope(state.board.items.length, state.board.totalItems)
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
    tabEls.clear()
    const s = getStrings(localeKey)

    const topbar = el('header', { class: 'topbar' })
    const topRow = el('div', { class: 'topbar-row' })

    syncDotEl = el('span', { class: 'sync-dot', hidden: true })
    metaTextEl = el('span', { class: 'sync-meta-text', id: 'sync-meta-text' }, '…')
    metaWrapEl = el('div', { class: 'sync-meta', id: 'sync-meta-wrap' }, syncDotEl, metaTextEl)

    const brand = el(
      'div',
      { class: 'brand' },
      el('div', { class: 'brand-text' }, el('h1', { class: 'brand-title' }, s.appTitle), metaWrapEl)
    )

    searchToggleBtnEl = el(
      'button',
      {
        id: 'search-toggle-btn',
        class: 'btn-icon topbar-quiet-btn',
        type: 'button',
        title: s.searchToggleTip,
        'aria-label': s.searchToggleTip,
        'aria-expanded': 'false'
      },
      svgIcon(ICONS.search, 14)
    )
    searchToggleBtnEl.addEventListener('click', () => {
      if (handlers.onToggleSearch) {
        handlers.onToggleSearch()
      } else {
        state.searchOpen = !state.searchOpen
        updateMetaAndCounts()
      }
      if (state.searchOpen) {
        searchInputEl?.focus()
      }
    })

    const moreWrap = el('div', { class: 'topbar-menu-wrap' })
    moreBtnEl = el(
      'button',
      {
        id: 'topbar-more-btn',
        class: 'btn-icon topbar-quiet-btn',
        type: 'button',
        title: s.moreMenuTip,
        'aria-label': s.moreMenuTip,
        'aria-haspopup': 'menu',
        'aria-expanded': 'false'
      },
      svgIcon(ICONS.dots, 14)
    )
    moreBtnEl.addEventListener('click', (e) => {
      e.stopPropagation()
      if (handlers.onToggleTopbarMenu) handlers.onToggleTopbarMenu()
      else {
        state.topbarMenuOpen = !state.topbarMenuOpen
        updateMetaAndCounts()
      }
    })

    const closeMenuAfter = (fn: () => void) => () => {
      state.topbarMenuOpen = false
      updateMetaAndCounts()
      fn()
    }

    triageLabelEl = el('span', undefined, s.triageEnter(0))
    triageBtnEl = el(
      'button',
      {
        id: 'triage-btn',
        class: 'menu-item',
        type: 'button',
        role: 'menuitem',
        title: `${s.triageEnter(0)} (F)`,
        'aria-label': `${s.triageEnter(0)} (F)`
      },
      svgIcon(ICONS.spark, 13),
      triageLabelEl
    )
    triageBtnEl.addEventListener('click', closeMenuAfter(handlers.onToggleTriage))

    quickToggleMarkEl = el('span', { class: 'menu-check' }, '')
    const quickToggleBtn = el(
      'button',
      {
        id: 'quick-capture-toggle-btn',
        class: 'menu-item',
        type: 'button',
        role: 'menuitem'
      },
      svgIcon(ICONS.plus, 13),
      el('span', { class: 'menu-item-grow' }, s.quickCaptureToggle),
      quickToggleMarkEl
    )
    quickToggleBtn.addEventListener(
      'click',
      closeMenuAfter(() => {
        if (handlers.onToggleQuickCapture) handlers.onToggleQuickCapture()
      })
    )

    const refreshBtn = el(
      'button',
      { class: 'menu-item', type: 'button', role: 'menuitem', title: s.refreshTip, 'aria-label': s.refreshTip },
      svgIcon(ICONS.refresh, 13),
      el('span', undefined, s.refreshTip)
    )
    refreshBtn.addEventListener('click', closeMenuAfter(handlers.onRefresh))

    const openFileBtn = el(
      'button',
      { class: 'menu-item', type: 'button', role: 'menuitem', title: s.openFileTip, 'aria-label': s.openFileTip },
      svgIcon(ICONS.file, 13),
      el('span', undefined, s.openFileTip)
    )
    openFileBtn.addEventListener('click', closeMenuAfter(handlers.onOpenFile))

    settingsBtnEl = el(
      'button',
      { id: 'settings-btn', class: 'menu-item', type: 'button', role: 'menuitem', title: s.settingsTip, 'aria-label': s.settingsTip },
      svgIcon(ICONS.settings, 13),
      el('span', undefined, s.settingsTitle)
    )
    settingsBtnEl.addEventListener('click', closeMenuAfter(handlers.onToggleSettings))

    topbarMenuEl = el(
      'div',
      { class: 'topbar-menu', id: 'topbar-menu', role: 'menu', hidden: true },
      triageBtnEl,
      quickToggleBtn,
      refreshBtn,
      openFileBtn,
      el('div', { class: 'menu-divider', role: 'separator' }),
      settingsBtnEl
    )
    topbarMenuEl.addEventListener('click', (e) => e.stopPropagation())
    moreWrap.append(moreBtnEl, topbarMenuEl)

    const addBtn = el(
      'button',
      { id: 'new-btn', class: 'btn btn-primary new-pill-btn', type: 'button', title: `${s.newBtn} (C)` },
      svgIcon(ICONS.plus, 12),
      el('span', { class: 'new-btn-label' }, s.newBtn)
    )
    addBtn.addEventListener('click', handlers.onNew)

    topRow.append(brand, el('div', { class: 'topbar-actions' }, searchToggleBtnEl, moreWrap, addBtn))
    topbar.append(topRow)

    navWrapEl = el('div', { id: 'topbar-nav-wrap' })
    const tabs = el('nav', { class: 'tabs', id: 'tabs-nav', role: 'tablist' })
    for (const def of TAB_DEFS) {
      const btn = el(
        'button',
        { class: 'tab', 'data-tab': def.id, type: 'button', role: 'tab' },
        el('span', { class: 'tab-label' }, def.label(s))
      )
      btn.addEventListener('click', () => handlers.onTabChange(def.id))
      tabEls.set(def.id, btn)
      tabs.append(btn)
    }
    navWrapEl.append(tabs)

    filterTrayEl = el('div', { class: 'filter-tray', id: 'filter-tray', hidden: true })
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
    searchInputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !searchInputEl?.value && state.botFilter === 'all' && state.semanticChip === 'all') {
        state.searchOpen = false
        updateMetaAndCounts()
      }
    })
    searchWrap.append(searchInputEl)

    botFilterEl = el('select', { class: 'bot-select', id: 'bot-filter-select', 'aria-label': s.allBots })
    botFilterEl.addEventListener('change', () => handlers.onBotFilterChange(botFilterEl!.value))

    toolbar.append(searchWrap, botFilterEl)
    filterTrayEl.append(toolbar)

    chipBarEl = el('div', { class: 'semantic-bar', id: 'semantic-bar', hidden: true })
    chipAllEl = el('button', { class: 'sem-chip active', 'data-chip': 'all', type: 'button' }, s.chipAll(0))
    chipAllEl.addEventListener('click', () => handlers.onChipChange('all'))
    chipPromisedEl = el('button', { class: 'sem-chip', 'data-chip': 'promised', type: 'button' }, s.chipPromised(0))
    chipPromisedEl.addEventListener('click', () => handlers.onChipChange('promised'))
    truncHintEl = el('span', { class: 'search-trunc-hint', id: 'search-trunc-hint', hidden: true })
    chipBarEl.append(chipAllEl, chipPromisedEl, truncHintEl)
    filterTrayEl.append(chipBarEl)

    navWrapEl.append(filterTrayEl)
    topbar.append(navWrapEl)
    mount.replaceChildren(topbar)
    updateMetaAndCounts()
  }

  return { ensure, updateMetaAndCounts, invalidateLocale, focusSearch }
}
