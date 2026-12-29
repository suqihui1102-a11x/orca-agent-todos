// 用 Playwright 在空白页加载 bun build src/web/main.ts --target browser 的产物。
// node test/panel.playwright.cjs <浏览器包路径> [截图前缀]，不加载真实宿主或台账。
const { chromium } = require('playwright')
const assert = require('node:assert/strict')

async function checkPanel(browser, width, language, theme) {
  const page = await browser.newPage({ offline: true, viewport: { width, height: 1100 } })
  page.setDefaultTimeout(2500)
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  const zh = language === 'zh-CN'
  const capture = process.argv[3] && [320, 340, 405, 460].includes(width) &&
    zh === [340, 460].includes(width) && theme === ([320, 460].includes(width) ? 'light' : 'dark')
  const shot = async (scene) => {
    if (capture) await page.screenshot({ path: process.argv[3] + '-' + [width, language, theme, scene, scene === 'restored' ? 'fix3' : 'fix2'].join('-') + '.png', animations: 'disabled', fullPage: true })
  }
  const find = (selector) => page.locator(selector)
  const key = (value) => page.keyboard.press(value)
  const active = () => find('.card-row.is-active').getAttribute('data-item-id')
  const overflow = async () => {
    const bad = await page.evaluate(() => Array.from(document.querySelectorAll(
      'body,.sync-banner,.sync-banner-actions,.drawer,.related-row,.related-actions,.dispatch-target-row,.triage-actions,.topbar'
    )).filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => [el.className, el.scrollWidth, el.clientWidth]))
    assert.deepEqual(bad, [])
  }
  await page.evaluate(({ language, theme, zh }) => {
    const titles = zh ? ['校对发布说明', '复查演示流程', '今晚跟进设计反馈', '已承诺补齐文档示例'] :
      ['Review release notes', 'Check the demo', 'Follow up on design', 'Promised examples']
    const items = titles.map((title, i) => ({
      title, id: 'ABCD'[i], section: ['urgent', 'urgent', 'doing', 'todo'][i], rev: 'r' + i,
      note: '', detail: '', checked: false, source: zh ? '发布计划' : 'Release', links: [], attachmentLinks: [],
      timestamp: '12-21 16:20', suggestedBot: 'review'
    }))
    const filePath = 'sample.md'
    const defaultBot = 'release-assistant-staging-bot'
    const board = {
      items, filePath, fileExists: true, docHash: 'sample', updatedAt: '2026-12-21 16:20',
      loadedAt: 1, snapshotVersion: 1, totalItems: items.length, truncated: false,
      pendingChanges: [{ id: 'a', summary: titles[0] }], availableBots: ['studio', 'review', defaultBot],
      effectiveDefaultBot: defaultBot, config: { language, defaultBot, todoFilePath: filePath, resolvedFilePath: filePath }
    }
    window.calls = []
    window.orca = {
      locale: language, on: (_, receive) => receive({ colorScheme: theme }),
      plugin: { on() {}, async request(method, input) {
        window.calls.push([method, input])
        if (method === 'todos.active') return null
        if (method === 'todos.load') return board
        if (method === 'todos.listRelatedItems') return { items: [{
          number: 1234, title: (zh ? '讨论演示流程与发布说明的最后一次修改' : 'Review the demo with final release notes') + ' — long-title-without-breaks',
          status: 'needs-you', chatKind: 'chat', chatId: 'sample'
        }], partial: false, error: false }
        if (method === 'todos.notifyAgent' || method === 'todos.upsert') {
          const send = method === 'todos.notifyAgent'
          const next = { ...items[0], section: 'doing', rev: send ? 'moved' : 'saved', note: input.note || '' }
          const updated = { ...board, items: [next, ...items.slice(1)], snapshotVersion: send ? 2 : 3,
            lastMutatedId: next.id, lastMutatedRev: next.rev }
          return send ? { ok: true, board: updated, message: 'Sent' } : updated
        }
        throw new Error(method)
      } }
    }
  }, { language, theme, zh })
  await page.addScriptTag({ path: process.argv[2] })
  const a = find('[data-item-id=A]')
  await a.waitFor()
  await overflow()
  await key('x')
  await a.locator('.chk').focus()
  await page.evaluate(() => {
    for (const options of [{ key: 'x', repeat: true }, { key: 'j', isComposing: true }]) {
      document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { ...options, bubbles: true }))
    }
  })
  assert.equal(await active(), 'A')
  for (const [press, id] of [['j', 'B'], ['k', 'A'], ['j', 'B']]) {
    await key(press)
    assert.equal(await active(), id)
    assert.equal(await page.evaluate(() => document.activeElement.closest('.card-row')?.dataset.itemId), id)
    assert.equal(await find('.dock-title').textContent(), await find('.is-active .card-title').textContent())
  }
  if (width === 460) await shot('focus')
  await key('Space')
  await key('Enter')
  assert.equal(await find('.is-expanded').getAttribute('data-item-id'), 'B')
  await find('#search-toggle-btn').click()
  await find('[data-chip=promised]').click()
  await key('f')
  await find('.triage-actions').waitFor()
  await overflow()
  if (width === 320) await shot('triage')
  await key('f')
  assert.equal(await find('[data-chip=promised]').getAttribute('aria-pressed'), 'true')
  assert.deepEqual(await find('.card-row').evaluateAll((nodes) => nodes.map((el) => el.dataset.itemId)), ['C', 'D'])
  if (width === 405) await shot('filter')
  await find('[data-chip=all]').click()
  await a.locator('.card-title').click()
  await key('a')
  await find('.drawer .textarea').fill('Custom instruction')
  await find('[data-tab=todo]').click()
  await key('f')
  await find('.triage-actions').waitFor()
  assert.equal(await find('.drawer').count(), 0)
  await key('a')
  assert.equal(await find('.triage-card .drawer .textarea').inputValue(), 'Custom instruction')
  await shot('restored')
  await key('a')
  assert.equal(await find('.drawer').count(), 0)
  await key('f')
  await find('[data-tab=open]').click()
  const draft = zh ? '确认时间后补上演示链接' : 'Add demo link'
  await find('.inline-note-input').fill(draft)
  assert.ok(await find('.note-dirty').isVisible())
  await a.locator('.card-title').click()
  await a.locator('.note-pill.is-dirty').waitFor()
  if (width === 340) await shot('collapsed')
  await a.locator('.card-title').click()
  await a.getByRole('button', { name: zh ? '编辑' : 'Edit', exact: true }).click()
  assert.ok((await find('.composer input').evaluateAll((inputs) => inputs.map((el) => el.value))).includes(draft))
  if (width === 460) await shot('editor')
  await find('.composer-head button').click()
  await a.locator('.agent-trigger').focus()
  await key('Space')
  await find('.related-actions button').first().waitFor()
  assert.ok(await find('.dispatch-note-hint').isVisible())
  assert.ok((await find('.dispatch-select').boundingBox()).width >= 110)
  const actions = await find('.related-actions button').evaluateAll((nodes) => nodes.map((el) => el.offsetTop))
  assert.equal(actions.length, 2)
  assert.equal(actions[0], actions[1])
  await overflow()
  await find('.drawer .textarea').fill(zh ? '请核对演示流程' : 'Check the demo')
  await find('.drawer .btn-primary').focus()
  for (const press of ['j', 'k', 'i', 'x', 'f', 'Tab', 'Tab', 'Shift+Tab']) {
    await key(press)
    assert.equal(await active(), 'A')
    assert.equal(await find('.action-dock').count(), 0)
    assert.equal(await find('[data-item-id=B] :focus').count(), 0)
  }
  await find('[data-item-id=B] .chk').evaluate((el) => el.focus())
  assert.equal(await active(), 'A')
  await find('.dispatch-select').focus()
  await page.evaluate(() => window.scrollTo(0, 0))
  await shot('drawer')
  await find('[data-tab=todo]').click()
  assert.equal(await find('.drawer').count(), 0)
  await key('j')
  assert.equal(await active(), 'D')
  await key('k')
  assert.equal(await active(), 'D')
  await key('Escape')
  await key('f')
  await find('.triage-actions').waitFor()
  await key('f')
  await find('[data-tab=open]').click()
  assert.equal(await find('.drawer .textarea').inputValue(), zh ? '请核对演示流程' : 'Check the demo')
  assert.equal(await active(), 'A')
  assert.equal(await find('.dispatch-auto-doing input').isChecked(), true)
  await find('.drawer .btn-primary').click()
  await find('[data-tab=doing]').click()
  await a.locator('.card-title').click()
  assert.equal(await find('.inline-note-input').inputValue(), draft)
  if (width === 340) await shot('moved')
  await find('.inline-note-save').click()
  await find('.inline-note-wrap.is-dirty').waitFor({ state: 'hidden' })
  assert.ok(await page.evaluate(() => window.calls.some(([name, active]) => name === 'todos.active' && active)))
  const writes = await page.evaluate(() => window.calls.filter(([name]) => !['todos.load', 'todos.active', 'todos.listRelatedItems'].includes(name)))
  assert.deepEqual(writes.map(([method]) => method), ['todos.notifyAgent', 'todos.upsert'])
  assert.ok(writes[0][1].moveToDoing)
  assert.equal(writes[1][1].expectedRev, 'moved')
  assert.equal(writes[1][1].section, 'doing')
  assert.equal(writes[1][1].note, draft)
  assert.deepEqual(errors, [])
  await page.close()
}

async function run() {
  const browser = await chromium.launch({ channel: 'chrome' })
  try {
    for (const width of [320, 340, 380, 405, 420, 460]) {
      for (const language of ['en', 'zh-CN']) {
        await Promise.all(['light', 'dark'].map((theme) => checkPanel(browser, width, language, theme)))
        console.log(width, language, 'light + dark passed')
      }
    }
  } finally {
    await browser.close()
  }
}
run().catch((error) => { console.error(error); process.exitCode = 1 })
