import type { Strings } from '../i18n'
import type { TodoItem, TodoSection } from '../protocol'
import { buildCard, type CardHandlers } from './card'
import { el, ICONS, svgIcon } from './dom'
import { buildEditorForm } from './editor'
import { deriveBoardView, selectFilteredSections } from './selectors'
import { buildSettingsDrawer, type SettingsHandlers } from './settings'
import { PAGE_LIMIT, type AppState } from './state'

export interface BoardHandlers {
  card: CardHandlers
  settings: SettingsHandlers
  onSyncPending: (boundFilePath: string, boundBot: string) => void
  onClearPending: (boundFilePath: string) => void
  onAdoptLegacy: (boundFilePath: string) => void
  onDismissLegacy: (boundFilePath: string) => void
}

function sectionLabel(sec: TodoSection, s: Strings): string {
  return sec === 'urgent' ? s.secUrgent : sec === 'done' ? s.secDone : s.secTodo
}

/** 渲染主体内容区，支持增量「展开更多」避免重绘已有卡片，并在外部改标题导致 ID 变更时独立挂载编辑草稿 */
export function renderBoardView(mount: HTMLElement, state: AppState, s: Strings, handlers: BoardHandlers): void {
  const frag = document.createDocumentFragment()
  const board = state.board
  const boundFilePath = board?.filePath || ''
  const view = deriveBoardView(board)
  const defBot = board?.effectiveDefaultBot || ''

  if (board?.error) {
    frag.append(el('div', { class: 'error-banner' }, board.error))
  }

  if (board?.configWarning) {
    frag.append(
      el(
        'div',
        { class: 'sync-banner', style: 'background:var(--note-bg);border-color:var(--note-border);' },
        el('div', { class: 'sync-banner-text' }, board.configWarning)
      )
    )
  }

  if (board?.storageError) {
    frag.append(
      el(
        'div',
        { class: 'sync-banner', style: 'background:var(--note-bg);border-color:var(--note-border);' },
        el('div', { class: 'sync-banner-text' }, board.storageError)
      )
    )
  }

  if (board?.truncated) {
    frag.append(
      el(
        'div',
        { class: 'sync-banner', style: 'background:var(--note-bg);border-color:var(--note-border);' },
        el('div', { class: 'sync-banner-text' }, s.truncatedHint(board.items.length, board.totalItems))
      )
    )
  }

  if (state.settingsOpen) {
    frag.append(buildSettingsDrawer(state, view.verifiedBots, s, handlers.settings))
  }

  const legacyCount = board?.legacyPendingCount ?? 0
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
          adoptBtn.addEventListener('click', () => handlers.onAdoptLegacy(boundFilePath))
          return adoptBtn
        })(),
        (() => {
          const disBtn = el('button', { class: 'ghost-btn', type: 'button' }, s.legacyDismissBtn)
          disBtn.addEventListener('click', () => handlers.onDismissLegacy(boundFilePath))
          return disBtn
        })()
      )
    )
    frag.append(legBanner)
  }

  const pending = board?.pendingChanges ?? []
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
              // 绑定渲染时的台账路径与目标 Bot，切换台账后旧横幅绝不误发给新 Bot
              notifyBtn.addEventListener('click', () => handlers.onSyncPending(boundFilePath, defBot))
              return notifyBtn
            })()
          : null,
        (() => {
          const dismissBtn = el('button', { class: 'ghost-btn', type: 'button', title: s.dismissPendingTip }, '×')
          dismissBtn.addEventListener('click', () => handlers.onClearPending(boundFilePath))
          return dismissBtn
        })()
      )
    )
    frag.append(banner)
  }

  if (state.creating) {
    frag.append(buildEditorForm('create', state, view.verifiedBots, s, handlers.card.editor))
  }

  const sections = selectFilteredSections(view, state.tab, state.search, state.botFilter)

  // 若正在编辑的条目因外部改标题/删改或切换台账而不在当前渲染列表中，在顶部独立挂载草稿避免用户输入丢失
  if (state.editingId) {
    const stillVisible = sections.some((sec) => sec.items.some((i) => i.id === state.editingId))
    if (!stillVisible && state.editingItemSnapshot) {
      frag.append(buildEditorForm('edit', state, view.verifiedBots, s, handlers.card.editor, state.editingItemSnapshot))
    }
  }

  const content = el('main', { class: 'content' })

  if (state.loading) {
    content.append(el('div', { class: 'empty' }, el('div', { class: 'empty-title' }, s.loading)))
  } else {
    const totalVisible = sections.reduce((acc, sec) => acc + sec.items.length, 0)
    const q = state.search.trim()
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
      const sectionEls = new Map<TodoSection, HTMLElement>()
      const renderedPerSection = new Map<TodoSection, number>()
      let renderedCount = 0

      const appendUpToLimit = (limit: number) => {
        for (const sec of sections) {
          if (sec.items.length === 0) continue
          const already = renderedPerSection.get(sec.key) ?? 0
          if (already >= sec.items.length) continue
          const budget = limit - renderedCount
          if (budget <= 0) break

          let group = sectionEls.get(sec.key)
          if (!group) {
            group = el('section', { class: 'section-group' })
            group.append(
              el(
                'div',
                { class: 'section-header' },
                el(
                  'div',
                  { class: 'section-title' },
                  el('span', { class: `sec-dot ${sec.key}` }),
                  `${sectionLabel(sec.key, s)} · ${sec.items.length}`
                )
              )
            )
            sectionEls.set(sec.key, group)
            content.append(group)
          }

          const batch: TodoItem[] = sec.items.slice(already, already + budget)
          const batchFrag = document.createDocumentFragment()
          for (const item of batch) {
            batchFrag.append(buildCard(item, boundFilePath, state, view.verifiedBots, s, handlers.card))
          }
          group.append(batchFrag)
          renderedPerSection.set(sec.key, already + batch.length)
          renderedCount += batch.length
        }
      }

      appendUpToLimit(state.visibleLimit)

      // 增量追加按钮：点击只创建下一批 60 张卡片，保留之前已挂载的卡片 DOM
      if (totalVisible > renderedCount) {
        const moreBtn = el('button', { class: 'show-more-btn', type: 'button' }, s.showMore(totalVisible - renderedCount))
        moreBtn.addEventListener('click', () => {
          state.visibleLimit += PAGE_LIMIT
          moreBtn.remove()
          appendUpToLimit(state.visibleLimit)
          if (totalVisible > renderedCount) {
            moreBtn.textContent = s.showMore(totalVisible - renderedCount)
            content.append(moreBtn)
          }
        })
        content.append(moreBtn)
      }
    }
  }

  frag.append(content)
  mount.replaceChildren(frag)
}
