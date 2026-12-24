const MAX_LINK_URL_SCAN = 4_096

/** 严格单趟 O(n) 扫描 Markdown `[label](https://...)` 链接，支持 URL 内平衡括号且免疫连续 `[` 二次退化 */
export function scanMarkdownLinks(text: string, allowEscapes = true): { label: string; url: string; start: number; end: number }[] {
  const out: { label: string; url: string; start: number; end: number }[] = []
  const len = text.length
  let lastOpen = -1
  let i = 0
  while (i < len) {
    const ch = text[i]
    if (allowEscapes && ch === '\\' && lastOpen >= 0 && /[\\[\]]/.test(text[i + 1])) {
      i += 2
      continue
    }
    if (ch === '[') {
      lastOpen = i
      i++
      continue
    }
    if (ch === ']' && lastOpen >= 0 && i + 1 < len && text[i + 1] === '(') {
      const urlStart = i + 2
      const scanCap = Math.min(len, urlStart + MAX_LINK_URL_SCAN)
      let j = urlStart
      let depth = 1
      let hasSpace = false
      while (j < scanCap && depth > 0) {
        const c = text[j]
        if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
          hasSpace = true
          break
        }
        if (c === '(') depth++
        else if (c === ')') depth--
        j++
      }
      if (!hasSpace && depth === 0) {
        const raw = text.slice(lastOpen + 1, i).trim()
        const label = allowEscapes ? raw.replace(/\\([\\[\]])/g, '$1') : raw
        const url = text.slice(urlStart, j - 1).trim()
        if (label && /^https?:\/\//i.test(url)) {
          out.push({ label, url, start: lastOpen, end: j })
          lastOpen = -1
          i = j
          continue
        }
      }
      lastOpen = -1
      i++
      continue
    }
    if (ch === ']') {
      lastOpen = -1
    }
    i++
  }
  return out
}

/** 合并独立附件链接与正文/详情中的内联链接（附件优先，按 URL 去重） */
export function mergeAllLinks(
  title: string,
  detail: string,
  attachmentLinks: readonly { label: string; url: string }[]
): { label: string; url: string }[] {
  const seen = new Set<string>()
  const out: { label: string; url: string }[] = []
  const push = (label: string, url: string) => {
    if (!seen.has(url)) {
      seen.add(url)
      out.push({ label, url })
    }
  }
  for (const l of attachmentLinks) push(l.label, l.url)
  for (const l of scanMarkdownLinks(title)) push(l.label, l.url)
  for (const l of scanMarkdownLinks(detail)) push(l.label, l.url)
  return out
}
