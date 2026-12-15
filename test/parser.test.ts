import { assert, test } from 'orca/testing'
import { expandUserPath, parseTodoMarkdown, serializeTodoMarkdown } from '../src/parser'

test('expands ~ paths cleanly across home directories', () => {
  assert.equal(expandUserPath('~/orca/TODO.md', '/home/alice'), '/home/alice/orca/TODO.md')
  assert.equal(expandUserPath('~', '/home/alice'), '/home/alice')
  assert.equal(expandUserPath('/var/data/TODO.md', '/home/alice'), '/var/data/TODO.md')
})

test('round-trips both English and Chinese TODO Markdown without losing links, bots, or notes', () => {
  const enDoc = `# Work Todo Ledger (Agent Todos)

> Last updated: 2026-12-15 19:00 (+00:00)

## 🔴 Urgent / Needs Reply

- [ ] \`[12-15 18:30]\` **Investigate p99 latency spike** (#ops · Alex): Request \`req_8f2a9c\` retry loop · assign \`backend\` → [Thread](https://example.com/t/1)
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

  const roundEn = parseTodoMarkdown(serializeTodoMarkdown(parsedEn.items, parsedEn.updatedAt, 'en'), 'en')
  assert.equal(roundEn.items.length, 3)
  assert.equal(roundEn.items[0].note, 'Check dedupe key before standup')
  assert.equal(roundEn.items[0].links[0].url, 'https://example.com/t/1')

  const zhDoc = `# 工作待办台账

> 最后更新：2026-12-15 19:00 (+08:00)

## 🔴 需立即回复 / 拍板

- [ ] \`[12-15 18:33]\` **排查服务超时**（项目群 · 张三）：检查队列积压 · 建议交 \`backend\` → [原话题](https://example.com/t/2)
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

test('handles malformed, duplicate-title, and edge-case Markdown inputs safely', () => {
  const messy = `
random header line
- [ ]
- [ ] duplicate title
- [ ] duplicate title
- [X] uppercase checked item | Note: inline note works
  - 📝 Note: second line note
`
  const parsed = parseTodoMarkdown(messy)
  assert.equal(parsed.items.length, 3)
  // 重复标题仍获得唯一稳定 ID
  assert.notEqual(parsed.items[0].id, parsed.items[1].id)
  assert.equal(parsed.items[2].checked, true)
  assert.equal(parsed.items[2].note, 'inline note works\nsecond line note')
})
