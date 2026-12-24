import type { Strings } from '../i18n'
import type { TodoItem, TodoSection } from '../protocol'
import { buildDispatchPill, buildInlineNoteRow, getVisibleAttachmentLinks, type CardHandlers } from './card'
import { buildDispatchDrawer } from './dispatch-drawer'
import { botColorClass, el, ICONS, renderRichText, svgIcon } from './dom'
import { splitTimestampAndStatus } from './selectors'
import type { AppState } from './state'

/** Superhuman 逐条专注清零卡片（一次只决策 1 条待办） */
export function buildTriageView(
  openItems: TodoItem[],
  boundFilePath: string,
  state: AppState,
  verifiedBots: string[],
  s: Strings,
  handlers: CardHandlers & { onExitTriage: () => void; onSkipTriage: () => void }
): HTMLElement {
  const wrap = el('div', { class: 'triage-wrap' })

  if (openItems.length === 0) {
    wrap.append(
      el(
        'div',
        { class: 'triage-zero' },
        el('div', { class: 'triage-zero-icon' }, svgIcon(ICONS.check, 24)),
        el('h2', { class: 'triage-zero-title' }, s.triageInboxZeroTitle),
        el('p', { class: 'triage-zero-sub' }, s.triageInboxZeroSub),
        (() => {
          const btn = el('button', { class: 'btn btn-primary', type: 'button' }, s.triageExit)
          btn.addEventListener('click', handlers.onExitTriage)
          return btn
        })()
      )
    )
    return wrap
  }

  const idx = ((state.triageIndex % openItems.length) + openItems.length) % openItems.length
  const item = openItems[idx]
  const attachments = getVisibleAttachmentLinks(item)
  const { time, statusTag } = splitTimestampAndStatus(item.timestamp)

  const progressBar = el(
    'div',
    { class: 'triage-header' },
    el('span', { class: 'triage-progress' }, `${idx + 1} / ${openItems.length}`),
    (() => {
      const exitBtn = el('button', { class: 'ghost-btn', type: 'button' }, `${s.triageExit} (Esc)`)
      exitBtn.addEventListener('click', handlers.onExitTriage)
      return exitBtn
    })()
  )
  const track = el(
    'div',
    { class: 'triage-track', 'aria-hidden': 'true' },
    el('div', { class: 'triage-track-fill', style: `width:${Math.round(((idx + 1) / openItems.length) * 100)}%` })
  )
  wrap.append(progressBar, track)

  const card = el('article', { class: `triage-card ${item.section}` })
  const eyebrow = el('div', { class: 'triage-eyebrow' })
  eyebrow.append(
    el(
      'span',
      { class: `pri-badge ${item.section}` },
      item.section === 'urgent' ? s.optUrgent : item.section === 'doing' ? s.optDoing : s.optTodo
    )
  )
  if (statusTag) eyebrow.append(el('span', { class: 'status-tag' }, statusTag))
  if (time) eyebrow.append(el('span', { class: 'time-text', title: item.timestamp }, time))
  if (item.source) {
    const cleanSource = item.source.replace(/`([^`]+)`/g, '$1')
    eyebrow.append(el('span', { class: 'source-chip', title: cleanSource }, cleanSource))
  }
  if (item.suggestedBot) {
    eyebrow.append(
      el('span', { class: `bot-pill ${botColorClass(item.suggestedBot)}` }, s.suggestBadge(item.suggestedBot))
    )
  }
  const lastDispatch = buildDispatchPill(item, boundFilePath, state, s, handlers)
  if (lastDispatch) eyebrow.append(lastDispatch)
  card.append(eyebrow)

  const titleEl = el('h2', { class: 'triage-title' })
  renderRichText(titleEl, item.title, handlers.onOpenExternal)
  card.append(titleEl)

  if (item.detail) {
    const detailEl = el('p', { class: 'card-detail is-full triage-detail' })
    const lines = item.detail.split('\n')
    lines.forEach((ln, lineIdx) => {
      if (lineIdx > 0) detailEl.append(document.createElement('br'))
      renderRichText(detailEl, ln, handlers.onOpenExternal)
    })
    card.append(detailEl)
  }

  if (attachments.length > 0) {
    const linksRow = el('div', { class: 'links-row' })
    for (const l of attachments) {
      const label = l.label || 'Link'
      const btn = el(
        'button',
        { class: 'link-chip', type: 'button', title: l.label ? `${l.label} (${l.url})` : l.url },
        el('span', { class: 'link-chip-label' }, label),
        svgIcon(ICONS.ext, 10)
      )
      btn.addEventListener('click', () => handlers.onOpenExternal(l.url))
      linksRow.append(btn)
    }
    card.append(linksRow)
  }

  card.append(buildInlineNoteRow(item, boundFilePath, state, s, handlers))

  const decisions = el('div', { class: 'triage-actions' })
  const btnAgent = el(
    'button',
    { class: 'btn btn-soft triage-btn', type: 'button' },
    el('kbd', { class: 'kbd' }, 'A'),
    s.sendToAgent
  )
  btnAgent.addEventListener('click', () => handlers.onStartDispatch(item))

  const btnDone = el(
    'button',
    { class: 'btn btn-primary triage-btn', type: 'button', disabled: state.busy },
    el('kbd', { class: 'kbd on-primary' }, 'X'),
    s.dockHints.done
  )
  btnDone.addEventListener('click', () => handlers.onToggle(item, boundFilePath))

  const moveTarget: TodoSection = item.section === 'urgent' ? 'todo' : 'urgent'
  const btnMove = el(
    'button',
    { class: 'btn triage-btn', type: 'button', disabled: state.busy },
    el('kbd', { class: 'kbd' }, 'P'),
    moveTarget === 'urgent' ? s.markUrgent : s.demoteTodo
  )
  btnMove.addEventListener('click', () => handlers.onMove(item, moveTarget, boundFilePath))

  const btnDoing = el(
    'button',
    { class: 'btn triage-btn', type: 'button', disabled: state.busy },
    el('kbd', { class: 'kbd' }, 'I'),
    s.markDoing
  )
  btnDoing.addEventListener('click', () => handlers.onMove(item, 'doing', boundFilePath))

  const btnSkip = el(
    'button',
    { class: 'btn triage-btn', type: 'button' },
    el('kbd', { class: 'kbd' }, 'S'),
    s.triageSkip
  )
  btnSkip.addEventListener('click', handlers.onSkipTriage)

  decisions.append(btnAgent, btnDone, btnMove, btnDoing, btnSkip)
  card.append(decisions)

  if (state.dispatchFromTriage && state.dispatchId === item.id) {
    card.append(buildDispatchDrawer(item, state, verifiedBots, s, handlers))
  }

  wrap.append(card)
  return wrap
}
