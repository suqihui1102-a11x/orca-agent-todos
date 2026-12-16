export const ICONS = {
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
  send: 'M22 2L11 13|M22 2l-7 20-4-9-9-4 20-7z',
  dots: 'M5 12h.01|M12 12h.01|M19 12h.01',
  chevDown: 'M6 9l6 6 6-6',
  chevRight: 'M9 18l6-6-6-6',
  spark: 'M12 3l1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2z',
  note: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z|M14 2v6h6|M16 13H8|M16 17H8',
  clock: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20z|M12 6v6l4 2',
  chat: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z',
  urgentSig: 'M12 9v4|M12 17h.01|M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z'
} as const

export function el<K extends keyof HTMLElementTagNameMap>(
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

const svgTemplateCache = new Map<string, SVGSVGElement>()

/** 缓存静态 SVG 模板并 cloneNode(true)，降低高频卡片渲染 DOM 分配开销 */
export function svgIcon(pathD: string, size = 14): SVGSVGElement {
  const key = `${size}:${pathD}`
  let tmpl = svgTemplateCache.get(key)
  if (!tmpl) {
    const ns = 'http://www.w3.org/2000/svg'
    tmpl = document.createElementNS(ns, 'svg')
    tmpl.setAttribute('width', String(size))
    tmpl.setAttribute('height', String(size))
    tmpl.setAttribute('viewBox', '0 0 24 24')
    tmpl.setAttribute('fill', 'none')
    tmpl.setAttribute('stroke', 'currentColor')
    tmpl.setAttribute('stroke-width', pathD === ICONS.dots ? '2.8' : '2')
    tmpl.setAttribute('stroke-linecap', 'round')
    tmpl.setAttribute('stroke-linejoin', 'round')
    for (const seg of pathD.split('|')) {
      const p = document.createElementNS(ns, 'path')
      p.setAttribute('d', seg)
      tmpl.append(p)
    }
    svgTemplateCache.set(key, tmpl)
  }
  return tmpl.cloneNode(true) as SVGSVGElement
}

export function botColorClass(name: string): string {
  let h = 0
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0
  return `c${h % 6}`
}

const MAX_INLINE_URL_SCAN = 4_096

/** 严格单趟扫描内联 `**bold**`、`code` 与平衡括号 `[label](https://...)`，零 ReDoS 且零 innerHTML */
export function renderRichText(container: HTMLElement, text: string, onOpenUrl: (url: string) => void): void {
  const len = text.length
  let i = 0
  let plainStart = 0

  const flushPlain = (end: number) => {
    if (end > plainStart) container.append(document.createTextNode(text.slice(plainStart, end)))
  }

  while (i < len) {
    const ch = text[i]
    if (ch === '*' && text[i + 1] === '*') {
      const close = text.indexOf('**', i + 2)
      if (close > i + 2) {
        flushPlain(i)
        const strong = el('strong', { class: 'rich-bold' })
        renderRichText(strong, text.slice(i + 2, close), onOpenUrl)
        container.append(strong)
        i = close + 2
        plainStart = i
        continue
      }
    } else if (ch === '`') {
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
        const urlStart = closeBracket + 2
        const scanCap = Math.min(len, urlStart + MAX_INLINE_URL_SCAN)
        let j = urlStart
        let depth = 1
        let bad = false
        while (j < scanCap && depth > 0) {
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
          const url = text.slice(urlStart, j - 1).trim()
          if (label && /^https?:\/\//i.test(url)) {
            flushPlain(i)
            const a = el('a', { class: 'inline-link', href: '#', title: url }, label)
            a.addEventListener('click', (e) => {
              e.preventDefault()
              e.stopPropagation()
              onOpenUrl(url)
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

/** 提取正文里的内联链接 URL 集合（用于过滤卡片附件芯片，杜绝 `#675` / `#141` 双份显示） */
export function extractInlineUrls(text: string): Set<string> {
  const urls = new Set<string>()
  const len = text.length
  let lastOpen = -1
  let i = 0
  while (i < len) {
    const ch = text[i]
    if (ch === '[') {
      lastOpen = i
      i++
      continue
    }
    if (ch === ']' && lastOpen >= 0 && i + 1 < len && text[i + 1] === '(') {
      const urlStart = i + 2
      const scanCap = Math.min(len, urlStart + MAX_INLINE_URL_SCAN)
      let j = urlStart
      let depth = 1
      let bad = false
      while (j < scanCap && depth > 0) {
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
        const url = text.slice(urlStart, j - 1).trim()
        if (/^https?:\/\//i.test(url)) {
          urls.add(url)
          lastOpen = -1
          i = j
          continue
        }
      }
      lastOpen = -1
    } else if (ch === ']') {
      lastOpen = -1
    }
    i++
  }
  return urls
}
