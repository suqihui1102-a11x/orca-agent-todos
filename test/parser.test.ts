import { assert, test } from 'orca/testing'
import { expandUserPath, parseTodoMarkdown, scanMarkdownLinks, serializeTodoMarkdown } from '../src/parser'

test('expands ~ paths cleanly across home directories', () => {
  assert.equal(expandUserPath('~/orca/TODO.md', '/home/alice'), '/home/alice/orca/TODO.md')
  assert.equal(expandUserPath('~', '/home/alice'), '/home/alice')
  assert.equal(expandUserPath('/var/data/TODO.md', '/home/alice'), '/var/data/TODO.md')
})

test('round-trips handwritten tasks even when the title contains only mentions', () => {
  const titles = ['@alice @bob', '@张三、@李四！', 'Reply to @alice']
  const doc = parseTodoMarkdown('## Todo\n' + titles.map((title) => '- [ ] **' + title + '**\n').join(''), 'en')
  assert.deepEqual(doc.items.map((item) => item.title), titles)
  const written = serializeTodoMarkdown(doc.items, doc.updatedAt, 'en', doc)
  assert.deepEqual(parseTodoMarkdown(written, 'en').items.map((item) => item.title), titles)
})

test('round-trips both English and Chinese TODO Markdown without losing links, bots, or notes', () => {
  const enDoc = `# Work Todo Ledger (Agent Todos)

> Last updated: 2026-12-15 19:00 (+00:00)

## 🔴 Urgent / Needs Reply

- [ ] \`[12-15 18:30]\` **Investigate p99 latency spike** (#ops · Owner): Request \`req_8f2a9c\` retry loop · assign \`backend\` → [Thread](https://example.com/t/1)
  - 📝 Note: Check dedupe key before standup

## 🟡 Todo & Suggested Handoffs

- [ ] \`[PR]\` **Fix CI lint on [#142](https://example.com/pr/142)**: Rebase needed · assign \`reviewer\`

## 🟢 Completed / Dismissed

- [x] \`[12-15 15:20]\` **Confirm staging endpoint**: Verified green → [Status](https://example.com/s/1)
`
  const parsedEn = parseTodoMarkdown(enDoc, 'en')
  assert.equal(parsedEn.style, 'en')
  assert.equal(parsedEn.items.length, 3)
  assert.equal(parsedEn.items[0].suggestedBot, 'backend')
  assert.equal(parsedEn.items[0].note, 'Check dedupe key before standup')
  assert.equal(parsedEn.items[1].links[0].url, 'https://example.com/pr/142')
  assert.equal(parsedEn.items[2].checked, true)

  const roundEn = parseTodoMarkdown(serializeTodoMarkdown(parsedEn.items, parsedEn.updatedAt, 'en', parsedEn), 'en')
  assert.equal(roundEn.items.length, 3)
  assert.equal(roundEn.items[0].note, 'Check dedupe key before standup')
  assert.equal(roundEn.items[0].links[0].url, 'https://example.com/t/1')

  const zhDoc = `# 工作待办台账

> 最后更新：2026-12-15 19:00 (+08:00)

## 🔴 需立即回复 / 拍板

- [ ] \`[12-15 18:33]\` **排查服务超时**（项目群 · 用户甲）：检查队列积压 · 建议交 \`backend\` → [原话题](https://example.com/t/2)
  - 📝 老板备注：明早会前给结论

## 🟡 待办与建议委派

- [ ] 简单无加粗待办项 → [文档](https://example.com/doc/1)

## 🟢 近期已结项 / 已忽略

- [x] \`[12-15 16:47]\` 测试环境联调确认：已完成
`
  const parsedZh = parseTodoMarkdown(zhDoc, 'en')
  assert.equal(parsedZh.style, 'zh')
  assert.equal(parsedZh.items.length, 3)
  assert.equal(parsedZh.items[0].note, '明早会前给结论')
  assert.equal(parsedZh.items[0].suggestedBot, 'backend')
  assert.equal(parsedZh.items[1].links[0].url, 'https://example.com/doc/1')
  assert.equal(parsedZh.items[2].checked, true)
})

test('preserves custom sections, prose, tables, and fenced code blocks verbatim on write-back', () => {
  const doc = `\uFEFF# Team Ledger\r\n\r\n> Last updated: 2026-12-15 10:00 (+00:00)\r\n\r\n## 🔴 Urgent / Needs Reply\r\n\r\n- [ ] **Real urgent task**: Fix lock\r\n\r\n\`\`\`markdown\r\n## 🔴 Urgent / Needs Reply\r\n- [ ] **Fenced example task**: Must not become real\r\n\`\`\`\r\n\r\n## Project Architecture Notes\r\n\r\n| Service | Owner |\r\n| --- | --- |\r\n| API | Owner |\r\n\r\n- [ ] Custom section checklist stays untouched\r\n\r\n~~~\r\n- [ ] Tilde fenced example\r\n~~~\r\n\r\n## 🟡 Todo & Suggested Handoffs\r\n\r\n- [ ] **Normal task**: Write tests\r\n`
  const parsed = parseTodoMarkdown(doc, 'en')
  assert.equal(parsed.items.length, 2)
  assert.equal(parsed.items[0].title, 'Real urgent task')
  assert.equal(parsed.items[1].title, 'Normal task')

  const written = serializeTodoMarkdown(parsed.items, '2026-12-15 11:00 (+00:00)', 'en', parsed)
  assert.ok(written.includes('## Project Architecture Notes'))
  assert.ok(written.includes('| API | Owner |'))
  assert.ok(written.includes('- [ ] Custom section checklist stays untouched'))
  assert.ok(written.includes('**Fenced example task**'))
  assert.ok(written.includes('Tilde fenced example'))

  const reparsed = parseTodoMarkdown(written, 'en')
  assert.equal(reparsed.items.length, 2)
})

test('respects checkbox state under Done, anchors Last updated to header, and round-trips multi-line detail', () => {
  const doc = `# Ledger

> Last updated: 2026-12-15 10:00 (+00:00)

## 🟡 Todo

- [ ] **Review**: Last updated: yesterday
  - 📝 Note: 最后更新：明天确认

## 🟢 Completed

- [ ] **Manually reopened item**: Should not be forced back to checked
- [x] **Truly done item**
`
  const parsed = parseTodoMarkdown(doc, 'en')
  assert.equal(parsed.updatedAt, '2026-12-15 10:00 (+00:00)')
  assert.equal(parsed.items.length, 3)
  assert.equal(parsed.items[0].title, 'Review')
  assert.equal(parsed.items[0].detail, 'Last updated: yesterday')
  assert.equal(parsed.items[0].note, '最后更新：明天确认')

  const reopened = parsed.items.find((i) => i.title === 'Manually reopened item')!
  assert.equal(reopened.checked, false)
  assert.equal(reopened.section, 'todo')

  // 多行详情含伪造任务和伪造分区标题，必须可逆编解码且绝不产生脏条目
  parsed.items[0].detail = 'Line one\nLine two\n- [ ] Fake injected task\n## 🔴 Urgent'
  const serialized = serializeTodoMarkdown(parsed.items, '2026-12-15 12:00 (+00:00)', 'en', parsed)
  const reparsed = parseTodoMarkdown(serialized, 'en')
  assert.equal(reparsed.items.length, 3)
  assert.equal(reparsed.items[0].detail, 'Line one\nLine two\n- [ ] Fake injected task\n## 🔴 Urgent')
  assert.equal(reparsed.items.find((i) => i.title === 'Manually reopened item')!.checked, false)
})

test('requires explicit bot delimiters and preserves balanced-paren URLs, prose arrows, and exact link dedup', () => {
  const doc = `# Ledger

## 🟡 Todo

- [ ] **fix assignment**: don't reassign Bob
- [ ] **Spaced bot task**: Verify output · assign \`New bot\`
- [ ] **CJK bot task**：同步状态 · 建议交 \`研发助手\`
- [ ] **Arrow prose**: Investigate → [metric](https://example.org/id_(1)) follow up
- [ ] **Balanced tail**: Read docs → [Wiki](https://en.wikipedia.org/wiki/Orca_(software))
- [ ] **Substring URL**: Check [PR #10](https://example.com/pr/10) → [PR #1](https://example.com/pr/1)
`
  const parsed = parseTodoMarkdown(doc, 'en')
  assert.equal(parsed.items.length, 6)

  // 普通英文不被误拆为 bot 委派
  assert.equal(parsed.items[0].title, 'fix assignment')
  assert.equal(parsed.items[0].detail, "don't reassign Bob")
  assert.equal(parsed.items[0].suggestedBot, '')

  // 带反引号的空格 Bot 和中文 Bot 正常识别
  assert.equal(parsed.items[1].suggestedBot, 'New bot')
  assert.equal(parsed.items[2].suggestedBot, '研发助手')

  // 箭头后还有正文时绝不截断正文，且平衡括号 URL 完整提取
  assert.ok(parsed.items[3].detail.includes('follow up'))
  assert.equal(parsed.items[3].links[0].url, 'https://example.org/id_(1)')

  // 纯链接尾部剥离正常且平衡括号完整
  assert.equal(parsed.items[4].detail, 'Read docs')
  assert.equal(parsed.items[4].links[0].url, 'https://en.wikipedia.org/wiki/Orca_(software)')

  // 精确 URL 去重，不因 /pr/1 是 /pr/10 前缀而误删
  const written = serializeTodoMarkdown(parsed.items, '2026-12-15 12:00 (+00:00)', 'en', parsed)
  assert.ok(written.includes('https://example.com/pr/10'))
  assert.ok(written.includes('https://example.com/pr/1)'))
  assert.ok(written.includes('follow up'))
})

test('duplicate-title items with different details never swap IDs across section moves', () => {
  const doc = `# Ledger

## 🟡 Todo

- [ ] **Report**: Quarterly metrics A
- [ ] **Report**: Security audit B
`
  const first = parseTodoMarkdown(doc, 'en')
  const idA = first.items[0].id
  const idB = first.items[1].id
  assert.notEqual(idA, idB)

  // 完成 A 移入 Done（顺序变到 B 之后），两者 ID 必须保持不变
  const movedItems = first.items.map((it) => (it.id === idA ? { ...it, checked: true, section: 'done' as const } : it))
  const second = parseTodoMarkdown(serializeTodoMarkdown(movedItems, '2026-12-15 12:00 (+00:00)', 'en', first), 'en')
  const afterA = second.items.find((i) => i.detail === 'Quarterly metrics A')!
  const afterB = second.items.find((i) => i.detail === 'Security audit B')!
  assert.equal(afterA.id, idA)
  assert.equal(afterB.id, idB)
})

test('STRESS & SECURITY: linear-time parsing on 20k unclosed brackets (anti-ReDoS) and 4,000 duplicate-seed items', () => {
  // 1. 20,000 个未闭合 `[` 字符绝不触发回溯爆炸
  const pathological = '['.repeat(20_000) + ' [ok](https://example.com/ok)'
  const t0 = performance.now()
  const links = scanMarkdownLinks(pathological)
  const tScan = performance.now() - t0
  assert.equal(links.length, 1)
  assert.equal(links[0].url, 'https://example.com/ok')
  assert.ok(tScan < 100, `scanMarkdownLinks ReDoS regression: ${tScan.toFixed(1)}ms`)

  // 2. 4,000 条完全相同种子的重复条目必须是 O(n) 耗时
  const dupLines = ['# Stress', '', '## 🟡 Todo', '']
  for (let i = 0; i < 4000; i++) {
    dupLines.push('- [ ] **Identical Task**: Same detail')
  }
  const t1 = performance.now()
  const parsed = parseTodoMarkdown(dupLines.join('\n'), 'en')
  const tDup = performance.now() - t1
  assert.equal(parsed.items.length, 4000)
  assert.equal(new Set(parsed.items.map((i) => i.id)).size, 4000)
  assert.ok(tDup < 350, `duplicate-seed parsing O(n^2) regression: ${tDup.toFixed(1)}ms`)
})

test('preserves blank-line-separated notes, multi-block same-section headings, header fenced timestamps, and detects unclosed fences', () => {
  // 1. 空行分隔的缩进备注仍绑定原任务 A，不遗留到 B 下方
  const looseNotes = `# Ledger

\`\`\`md
> Last updated: fixed sample inside header fence
\`\`\`

> Last updated: 2026-12-15 09:00 (+00:00)

## 🟡 Todo: Team A

- [ ] **Task A**: From team A

  - 📝 Note: Keep attached to A

## 🟡 Todo: Team B

- [ ] **Task B**: From team B
`
  const p = parseTodoMarkdown(looseNotes, 'en')
  assert.equal(p.hasUnclosedFence, false)
  assert.equal(p.updatedAt, '2026-12-15 09:00 (+00:00)')
  assert.equal(p.items.length, 2)
  assert.equal(p.items[0].note, 'Keep attached to A')
  assert.equal(p.items[1].note, '')

  // 完成 Task A 后写回：
  // - 头部代码围栏内的 fixed sample 必须原样不动，真实更新时间被刷新
  // - ## Todo: Team B 标题及 Task B 归属必须完整保留，不被并入 Team A
  const updated = p.items.map((it) => (it.title === 'Task A' ? { ...it, checked: true, section: 'done' as const } : it))
  const out = serializeTodoMarkdown(updated, '2026-12-15 10:30 (+00:00)', 'en', p)
  assert.ok(out.includes('> Last updated: fixed sample inside header fence'))
  assert.ok(out.includes('> Last updated: 2026-12-15 10:30 (+00:00)'))
  assert.ok(out.includes('## 🟡 Todo: Team A'))
  assert.ok(out.includes('## 🟡 Todo: Team B'))
  const teamBIdx = out.indexOf('## 🟡 Todo: Team B')
  const taskBIdx = out.indexOf('**Task B**')
  assert.ok(teamBIdx > 0 && taskBIdx > teamBIdx)

  const reparsed = parseTodoMarkdown(out, 'en')
  assert.equal(reparsed.items.find((i) => i.title === 'Task A')!.note, 'Keep attached to A')
  assert.equal(reparsed.items.find((i) => i.title === 'Task B')!.note, '')

  // 2. 未闭合代码围栏必须被显式检出
  const brokenFence = `# Ledger\n\n## 🟡 Todo\n\n- [ ] **Task X**\n\n## Appendix\n\n~~~md\nUnclosed fence\n`
  const parsedBroken = parseTodoMarkdown(brokenFence, 'en')
  assert.equal(parsedBroken.hasUnclosedFence, true)
})

test('preserves unmodified raw lines & custom sub-bullets, round-trips special chars, distinguishes cross-block duplicates, and parses 2,000-line detail linearly', () => {
  // 1. 同内容跨分区任务 rev 不同，防止删 Team A 后误删 Team B
  const crossBlock = `# Ledger

## 🟡 Todo: Team A

- [ ] **Release**
  - team: Alpha

## 🟡 Todo: Team B

- [ ] **Release**
- [ ] [PR](https://example.com/pr/1)
`
  const p = parseTodoMarkdown(crossBlock, 'en')
  assert.equal(p.items.length, 3)
  assert.notEqual(p.items[0].rev, p.items[1].rev)
  // [PR](https://...) 绝不被误判为时间戳
  assert.equal(p.items[2].timestamp, '')
  assert.equal(p.items[2].links[0].url, 'https://example.com/pr/1')

  // 添加一条无关任务后，A 的附属行 `  - team: Alpha` 紧跟 A 不漂移到 B 下方
  const added = [
    {
      id: 'new_1',
      rev: '',
      section: 'todo' as const,
      checked: false,
      timestamp: '',
      title: '2 ** 3 and Check *.ts',
      source: 'Ops (CN)',
      detail: 'review | Note: literally',
      suggestedBot: '',
      links: [],
      note: 'Real note'
    },
    ...p.items
  ]
  const out = serializeTodoMarkdown(added, '2026-12-15 21:00 (+00:00)', 'en', p)
  const idxA = out.indexOf('**Release**')
  const idxSub = out.indexOf('  - team: Alpha')
  const idxTeamB = out.indexOf('## 🟡 Todo: Team B')
  assert.ok(idxA > 0 && idxSub > idxA && idxSub < idxTeamB)

  const reparsed = parseTodoMarkdown(out, 'en')
  const newBack = reparsed.items[0]
  assert.equal(newBack.title, '2 ** 3 and Check *.ts')
  assert.equal(newBack.source, 'Ops (CN)')
  assert.equal(newBack.detail, 'review | Note: literally')
  assert.equal(newBack.note, 'Real note')

  // 2. 单条任务 2,000 行多行详情必须线性时间解析（消除平方级回溯/重算 rev）
  const longDetailLines = ['# Long Detail', '', '## 🟡 Todo', '', '- [ ] **Long Task**: line 0']
  for (let i = 1; i <= 2000; i++) {
    longDetailLines.push(`  > continuation line ${i} with context`)
  }
  const t0 = performance.now()
  const pLong = parseTodoMarkdown(longDetailLines.join('\n'), 'en')
  const tLong = performance.now() - t0
  assert.equal(pLong.items.length, 1)
  assert.equal(pLong.items[0].detail.split('\n').length, 2001)
  assert.ok(tLong < 80, `2,000-line detail quadratic regression: ${tLong.toFixed(1)}ms`)
})

test('v0.4.0: separates attachmentLinks from inline links, protects detail arrows, and stays linear on 40k alternating brackets', () => {
  const doc = `# Ledger

## 🟡 Todo

- [ ] **Review PRs**: Check [#675](https://code.example.com/mr/675) and [#141](https://code.example.com/mr/141) → [Board](https://board.example.com/1)
- [ ] **Inline only**: See [Doc A](https://doc.example.com/a)
`
  const parsed = parseTodoMarkdown(doc, 'en')
  assert.equal(parsed.items[0].attachmentLinks?.length, 1)
  assert.equal(parsed.items[0].attachmentLinks?.[0].url, 'https://board.example.com/1')
  assert.equal(parsed.items[0].links.length, 3)

  // 正文内联链接不进入 attachmentLinks；编辑正文把 Doc A 换成 Doc B 时，绝不残留旧 Doc A 尾链
  assert.deepEqual(parsed.items[1].attachmentLinks, [])
  assert.equal(parsed.items[1].links.length, 1)
  const edited = parsed.items.map((it, idx) =>
    idx === 1 ? { ...it, detail: 'See [Doc B](https://doc.example.com/b)' } : it
  )
  const written = serializeTodoMarkdown(edited, '2026-12-16 10:00 (+08:00)', 'en', parsed)
  assert.ok(!written.includes('https://doc.example.com/a'))
  assert.ok(written.includes('https://doc.example.com/b'))

  // 正文末尾本身包含 `→ [link](url)` 且无独立附件时，往返解析必须保持 detail 完整
  const arrowDetailDoc = serializeTodoMarkdown(
    [
      {
        id: 'arrow_1',
        rev: '',
        section: 'todo',
        checked: false,
        timestamp: '',
        title: 'Arrow task',
        source: '',
        detail: 'Route A → [Hop](https://hop.example.com/1)',
        suggestedBot: '',
        links: [],
        attachmentLinks: [],
        note: ''
      }
    ],
    '2026-12-16 10:00 (+08:00)',
    'en'
  )
  const reparsedArrow = parseTodoMarkdown(arrowDetailDoc, 'en')
  assert.equal(reparsedArrow.items[0].detail, 'Route A → [Hop](https://hop.example.com/1)')
  assert.deepEqual(reparsedArrow.items[0].attachmentLinks, [])

  // 40,000 个 `[x` 交替输入（曾触发前瞻 O(n^2)）必须严格单趟线性完成
  const alternating = '[x'.repeat(40_000) + ' [ok](https://example.com/ok)'
  const t0 = performance.now()
  const scanned = scanMarkdownLinks(alternating)
  const elapsed = performance.now() - t0
  assert.equal(scanned.length, 1)
  assert.equal(scanned[0].url, 'https://example.com/ok')
  assert.ok(elapsed < 80, `40k alternating brackets took ${elapsed.toFixed(1)}ms`)
})

test('v0.5.0: parses & serializes In Progress (doing) cleanly, omits empty doing on legacy 3-section files, and inserts before Done', () => {
  const legacy3Sec = `# 工作待办

## 🔴 需立即回复 / 拍板

- [ ] **线上排查**：定位慢查询

## 🟡 待办与建议委派

- [ ] **整理文档**

## 🟢 近期已结项 / 已忽略

- [x] **已完结项**
`
  const p0 = parseTodoMarkdown(legacy3Sec, 'zh')
  // 无 doing 条目时不污染旧 3 分区文档
  const unchangedOut = serializeTodoMarkdown(p0.items, '2026-12-16 13:30 (+08:00)', 'zh', p0)
  assert.ok(!unchangedOut.includes('## 🔵'))

  // 将第一条移入 doing：自动生成 `## 🔵 进行中 / 跟进中` 且位于 `## 🟢` 之前
  const moved = p0.items.map((it, idx) =>
    idx === 0 ? { ...it, section: 'doing' as const, note: '13:30 已派 dev-bot 跟进' } : it
  )
  const withDoing = serializeTodoMarkdown(moved, '2026-12-16 13:31 (+08:00)', 'zh', p0)
  const idxDoing = withDoing.indexOf('## 🔵 进行中 / 跟进中')
  const idxDone = withDoing.indexOf('## 🟢 近期已结项 / 已忽略')
  assert.ok(idxDoing > 0 && idxDone > idxDoing)

  const reparsed = parseTodoMarkdown(withDoing, 'zh')
  const doingItem = reparsed.items.find((i) => i.title === '线上排查')!
  assert.equal(doingItem.section, 'doing')
  assert.equal(doingItem.checked, false)
  assert.equal(doingItem.note, '13:30 已派 dev-bot 跟进')

  // 英文标题同样识别，且不误伤自定义普通标题（如 Things worth doing someday）
  const enDoc = `# Ledger\n\n## 🔵 In Progress\n\n- [ ] **Active rollout**\n\n## Things worth doing someday\n\n- [x] Custom prose checklist\n`
  const pEn = parseTodoMarkdown(enDoc, 'en')
  assert.equal(pEn.items.length, 1)
  assert.equal(pEn.items[0].section, 'doing')
  assert.equal(pEn.items[0].title, 'Active rollout')
  const roundEn = serializeTodoMarkdown(pEn.items, '2026-12-16 13:40 (+00:00)', 'en', pEn)
  assert.ok(roundEn.includes('## Things worth doing someday'))
  assert.ok(roundEn.includes('- [x] Custom prose checklist'))
})

test('literal note delimiters and trailing stars round-trip independently of real notes in either style', () => {
  const [base] = parseTodoMarkdown('## 🟡 Todo\n- [ ] **Review**\n').items
  for (const style of ['en', 'zh'] as const) {
    for (const title of ['*', 'Review *', 'Review **', 'Review ***', 'Plan | Note: literal']) {
      const item = { ...base, title, source: 'Team | Note: literal', note: 'Actual', detail: 'Details', suggestedBot: 'reviewer' }
      const [round] = parseTodoMarkdown(serializeTodoMarkdown([item], '', style), style).items
      assert.equal(round.title, title)
      assert.equal(round.source, item.source)
      assert.equal(round.note, item.note)
      assert.equal(round.detail, item.detail)
      assert.equal(round.suggestedBot, item.suggestedBot)
    }
  }
  const [inline] = parseTodoMarkdown('## 🟡 Todo\n- [ ] **Plan | Note: literal** (source | Note: literal) | Note: actual\n').items
  assert.equal(inline.note, 'actual')
})

test('timestamp-only note, legacy trailing backslash and escaped brackets round-trip together', () => {
  const doc = '## Todo\n- [ ] `[12-22 10:00]` | Note: check budget\n' +
    '- [ ] **Review** · assign `planner` → [C:\\](https://example.com/a) · [B](https://example.com/b)\n' +
    '- [ ] **Read** → [Docs \\[v2\\]](https://example.com/c)\n'
  const items = parseTodoMarkdown(doc).items
  assert.equal(items[0].title, '(Untitled)')
  assert.equal(items[0].note, 'check budget')
  assert.equal(items[1].suggestedBot, 'planner')
  assert.deepEqual(items[1].attachmentLinks?.map((l) => l.label), ['C:\\', 'B'])
  assert.equal(items[2].attachmentLinks?.[0].label, 'Docs [v2]')
  const round = parseTodoMarkdown(serializeTodoMarkdown(items, '', 'en')).items
  assert.deepEqual(round.map((i) => i.attachmentLinks), items.map((i) => i.attachmentLinks))
  assert.equal(round[0].note, 'check budget')
})
