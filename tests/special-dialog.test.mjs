import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright')
const ui = new URL('../ui/', import.meta.url)

async function openFixture(browser, t, width, height) {
  const page = await browser.newPage({ viewport: { width, height }, offline: true })
  t.after(() => page.close())
  page.setDefaultTimeout(3500)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  t.after(() => assert.deepEqual(errors, []))
  await page.route('**/*', route => {
    const { origin, pathname } = new URL(route.request().url())
    if (origin !== 'http://localhost') return route.abort()
    if (pathname === '/') return route.fulfill({
      contentType: 'text/html', body: '<!doctype html><meta charset="utf-8">' +
        '<link rel="stylesheet" href="style.css"><link rel="stylesheet" href="methods.css">' +
        '<link rel="stylesheet" href="special-dialog.css"><button id="open">专项设置</button>',
    })
    if (!/^\/[a-z-]+\.(?:css|mjs)$/.test(pathname)) return route.abort()
    return route.fulfill({ path: fileURLToPath(new URL(pathname.slice(1), ui)) })
  })
  await page.goto('http://localhost/')
  await page.evaluate(async () => {
    const { openSpecial } = await import('/special-dialog.mjs')
    window.calls = []
    window.fail = true
    window.original = { ids: ['H7', 'O1'], step: { name: '<img src=x> 母体' }, mol: { atoms: [] } }
    window.saved = { draft: { value: '1.3' } }
    const mock = (id, label) => ({
      id, label,
      init(ctx) { return { draft: { value: ctx.ids.join(' ') } } },
      mount(el, ctx, state, changed) {
        if (window.failMount === id) throw Error('无法载入参数')
        // Deliberately mutate a nested field to check isolation from the host.
        ctx.ids.reverse()
        el.innerHTML = '<div class="spec-group"><div class="spec-grid"><label>原子或参数<input name="edit"></label>' +
          '<label>选项<select><option>使用当前参数</option></select></label></div>' +
          '<p class="spec-hint">选择要参与操作的原子。</p></div>'
        if (id === 'scan') el.insertAdjacentHTML('beforeend', '<div class="spec-row spec-atoms">' +
          [1, 2, 3, 4].map(n => '<label>原子 ' + n + '<input type="number"></label>').join('') + '</div>')
        if (id === 'nbo') el.insertAdjacentHTML('beforeend',
          '<label class="spec-row"><input type="checkbox">键级指数 · BNDIDX</label>')
        const field = el.querySelector('input')
        field.value = state.draft.value
        field.oninput = () => { state.draft.value = field.value; changed() }
      },
    })
    const tools = [
      mock('constraints', '几何约束'), mock('qst', 'QST2 / QST3'), mock('scan', '刚性扫描'),
      mock('basis', '基组与赝势'), mock('fragments', '片段与对消'), mock('amber', 'Amber 力场'),
      mock('isotopes', '同位素与温度'), mock('light', '响应性质'), mock('solvent', '溶剂模型'), mock('nbo', 'NBO 分析'),
      mock('layers', '两层 ONIOM'), mock('checkpoint', '检查点续算'),
    ]
    function preview(id, state) {
      if (window.noPreview) return { text: '  ' }
      if (!state.draft.value) throw Error('请填写原子 <img src=x>')
      return { text: '#p ' + id + '\n\n标题 <img src=x>\n\n0 1\n' + state.draft.value + '\n\n', note: '核对 <img src=x>' }
    }
    function onApply(id, state) {
      if (fail) { state.draft.value = '已破坏'; throw Error('保存失败 <img src=x>') }
      calls.push({ id, state })
    }
    document.querySelector('#open').onclick = () => {
      window.sheet = openSpecial({ tools, ctx: original, id: 'scan', state: saved, preview, onApply })
    }
  })
  await page.click('#open')
  return page
}

test('专项设置使用独立草稿、即时预览与可恢复的应用流程', async t => {
  const browser = await chromium.launch({
    headless: true, args: ['--disable-background-networking'],
    channel:'msedge', executablePath:process.env.EDGE_PATH,
  })
  t.after(() => browser.close())
  await t.test('切换后保留未完成的编辑，输入缺失时不显示上次全文', async t => {
    const p = await openFixture(browser, t, 940, 620)
    const input = p.locator('[name=edit]')
    const preview = p.locator('.spec-preview pre')
    assert.equal(await input.inputValue(), '1.3')
    await input.fill('')
    assert.ok(await p.locator('[data-special-apply]').isDisabled())
    assert.equal(await preview.textContent(), '')
    assert.match(await p.locator('dialog').innerText(), /请填写原子 <img src=x>/)
    await p.click('[data-special-id=basis]')
    assert.equal(await input.inputValue(), 'H7 O1')
    await input.fill('def2SVP')
    await p.click('[data-special-id=scan]')
    assert.equal(await input.inputValue(), '')
    await input.fill('0.2')
    assert.equal(await preview.textContent(), '#p scan\n\n标题 <img src=x>\n\n0 1\n0.2\n\n')
    assert.equal(await p.locator('img').count(), 0)
    await p.click('[data-special-id=basis]')
    assert.equal(await input.inputValue(), 'def2SVP')
    const size = await p.evaluate(() => {
      const d = document.querySelector('dialog[open]')
      return [d.scrollWidth <= d.clientWidth, d.scrollHeight <= d.clientHeight,
        d.getBoundingClientRect().bottom <= innerHeight, d.querySelector('.spec-editor').clientWidth >= 350]
    })
    assert.deepEqual(size, [true, true, true, true])
    await p.click('[data-special-cancel]')
    assert.equal(await p.locator('dialog[open]').count(), 0)
    assert.deepEqual(await p.evaluate(() => [original.ids, saved.draft.value, calls]), [['H7', 'O1'], '1.3', []])
  })
  await t.test('失败后保留原文与可编辑项，重试成功只传当前草稿', async t => {
    const p = await openFixture(browser, t, 1360, 840)
    await p.fill('[name=edit]', '0.4')
    await p.click('[data-special-apply]')
    assert.match(await p.locator('dialog[open]').innerText(), /保存失败 <img src=x>/)
    assert.match(await p.locator('.spec-preview pre').textContent(), /0\.4/)
    assert.equal(await p.inputValue('[name=edit]'), '0.4')
    assert.equal(await p.locator('img').count(), 0)
    await p.evaluate(() => { window.fail = false })
    await p.click('[data-special-apply]')
    assert.equal(await p.locator('dialog[open]').count(), 0)
    assert.deepEqual(await p.evaluate(() => calls), [{ id: 'scan', state: { draft: { value: '0.4' } } }])
    assert.equal(await p.evaluate(() => saved.draft.value), '1.3')
  })
  await t.test('未能加载的表单可重试，提交前再次检查预览', async t => {
    const p = await openFixture(browser, t, 940, 620)
    await p.evaluate(() => { window.failMount = 'qst' })
    await p.click('[data-special-id=qst]')
    assert.equal(await p.locator('.spec-error').innerText(), '无法载入参数')
    assert.ok(await p.locator('[data-special-apply]').isDisabled())
    await p.click('[data-special-id=scan]')
    assert.equal(await p.inputValue('[name=edit]'), '1.3')
    await p.evaluate(() => { window.failMount = null; window.fail = false })
    await p.click('[data-special-id=qst]')
    await p.focus('.spec-preview pre')
    await p.keyboard.press('Control+a')
    const copied = await p.locator('.spec-preview pre').evaluate(el => {
      const data = new DataTransfer()
      el.dispatchEvent(new ClipboardEvent('copy', { clipboardData: data, cancelable: true, bubbles: true }))
      return data.getData('text/plain')
    })
    assert.equal(copied, await p.locator('.spec-preview pre').textContent())
    await p.evaluate(() => { window.noPreview = true })
    await p.click('[data-special-apply]')
    assert.equal(await p.locator('.spec-preview pre').textContent(), '')
    assert.ok(await p.locator('[data-special-apply]').isDisabled())
    assert.deepEqual(await p.evaluate(() => calls), [])
  })
  await t.test('键盘切换，按 Esc 取消并返回触发按钮', async t => {
    const p = await openFixture(browser, t, 940, 620)
    await p.focus('[data-special-id=scan]')
    await p.keyboard.press('ArrowDown')
    assert.match(await p.locator('.spec-preview pre').textContent(), /#p basis/)
    await p.fill('[name=edit]', '修改')
    await p.keyboard.press('Escape')
    assert.equal(await p.locator('dialog[open]').count(), 0)
    assert.equal(await p.evaluate(() => document.activeElement.id), 'open')
    assert.deepEqual(await p.evaluate(() => calls), [])
  })
  await t.test('窄窗口四个原子同排，复选框靠近标签，键盘可直接应用当前项', async t => {
    const p = await openFixture(browser, t, 940, 620)
    const boxes = await p.locator('.spec-atoms input').all()
    const bounds = await Promise.all(boxes.map(box => box.boundingBox()))
    assert.equal(bounds.length, 4)
    assert.ok(bounds.every(box => box.y === bounds[0].y && box.width >= 70))
    const nav = p.locator('.spec-tools')
    assert.equal(await nav.locator('button').count(), 12)
    assert.equal(await nav.locator('div:has([data-special-id=layers]) h4').innerText(), '原子与模型')
    assert.equal(await nav.locator('div:has([data-special-id=checkpoint]) h4').innerText(), '性质与环境')
    assert.ok(await nav.evaluate(e => e.scrollHeight <= e.clientHeight))
    await p.keyboard.press('End')
    await p.keyboard.press('ArrowUp')
    const checkbox = await p.getByRole('checkbox').boundingBox()
    const row = await p.locator('.spec-row').boundingBox()
    assert.ok(checkbox.width < 20 && checkbox.x - row.x < 5)
    await p.evaluate(() => { window.fail = false })
    await p.keyboard.press('Control+Enter')
    assert.deepEqual(await p.evaluate(() => calls), [{ id: 'nbo', state: { draft: { value: 'H7 O1' } } }])
    assert.equal(await p.locator('dialog[open]').count(), 0)
  })
})
