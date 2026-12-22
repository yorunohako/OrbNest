import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright')
const ui = new URL('../ui/', import.meta.url)
const wide = {width:1360, height:840}

// 用实际页面和桌面适配器，仅替换应用启动及原生窗口调用。全部请求在浏览器内拦截。
const init = `
import { bindChrome, animatePage, resetWidths } from './chrome.mjs'
import { icons } from './icons.mjs'
icons()
window.calls = []
window.notices = []
let full = false
window.__TAURI__ = {core:{invoke:async (cmd,{action}) => {
  if (cmd !== 'window_action') throw Error(cmd)
  calls.push(action)
  if (action === 'toggle_fullscreen') full = !full
  if (action === 'exit_fullscreen') full = false
  return full
}}}
document.querySelector('#shell').classList.remove('no-project')
document.querySelector('#other').hidden = true
document.querySelector('#work').hidden = false
document.querySelector('#work').dataset.tab = 'params'
document.querySelector('[data-page=work]').classList.add('active')
for (const button of document.querySelectorAll('[data-page]')) button.onclick = () => {
  const last = document.querySelector('nav .active')
  last.classList.remove('active')
  button.classList.add('active')
  animatePage(last, button)
}
bindChrome({notify:message => notices.push(message)})
window.resetWidths = resetWidths
`

test('分栏、导航、标题栏与快捷键（隐藏 Edge，离线）', async t => {
  const browser = await chromium.launch({headless:true, args:['--disable-background-networking'],
    channel:'msedge', executablePath:process.env.EDGE_PATH})
  t.after(() => browser.close())
  const page = await browser.newPage({viewport:wide, reducedMotion:'reduce'})
  page.setDefaultTimeout(3500)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.origin !== 'http://localhost' || !/^\/[\w.-]+$/.test(url.pathname)) return route.abort()
    if (url.pathname === '/app.mjs') return route.fulfill({body:init, contentType:'application/javascript'})
    return route.fulfill({path:fileURLToPath(new URL(url.pathname.slice(1),ui))})
  })
  await page.goto('http://localhost/index.html')
  const $ = selector => page.locator(selector)
  const press = key => page.keyboard.press(key)
  const drag = async (selector, dx) => {
    const {x,y,width,height} = await $(selector).boundingBox()
    await page.mouse.move(x + width/2, y + height/2)
    await page.mouse.down()
    await page.mouse.move(x + width/2 + dx, y + height/2, {steps:4})
    await page.mouse.up()
  }
  const widths = () => page.evaluate(() => ['aside','#steps','#panel'].map(s => document.querySelector(s).offsetWidth))
  assert.deepEqual(errors, [])
  const original = await widths()
  await drag('.nav-h', 35)
  await drag('.steps-h', -38)
  await drag('.params-h', -54)
  const edited = original.map((n,i) => n + [35,38,54][i])
  assert.deepEqual(await widths(), edited)
  await page.reload()
  assert.deepEqual(await widths(), edited)
  await page.setViewportSize({width:940, height:620})
  await page.waitForFunction(() => document.querySelector('#model').offsetWidth >= 360)
  assert.equal(await $('.steps-h').isVisible(), false)
  assert.equal(await page.evaluate(() => ['aside','nav','html'].every(s => {
    const el = document.querySelector(s)
    return el.scrollWidth <= el.clientWidth
  })), true)
  await page.setViewportSize(wide)
  await page.waitForFunction(n => document.querySelector('aside').offsetWidth === n, edited[0])
  assert.deepEqual(await widths(), edited)
  await $('.steps-h').dblclick()
  assert.deepEqual(await widths(), [edited[0],original[1],edited[2]])
  await $('.params-h').press('ArrowLeft')
  assert.ok((await widths())[2] > edited[2])
  await page.evaluate(() => window.resetWidths())
  await page.reload()
  assert.deepEqual(await widths(), original)

  await press('Control+k')
  assert.equal(await page.evaluate(() => document.activeElement.id), 'search')
  await $('#search').fill('任务')
  assert.deepEqual(await $('nav button:visible').allTextContents(), ['计算任务','任务中心'])
  await press('ArrowDown')
  await press('Enter')
  assert.equal(await $('nav .active').textContent(), '任务中心')
  assert.equal(await $('nav button:visible').count(),6)
  await $('#search').fill('IRC')
  assert.deepEqual(await $('nav button:visible').allTextContents(),['科研分析'])
  await $('#search').fill('不存在')
  assert.equal(await $('#missingNav').isVisible(),true)
  await press('Escape')
  assert.equal(await $('#search').inputValue(),'')
  await $('#search').fill('结果')
  await $('[data-page=results]').click()
  assert.equal(await $('#search').inputValue(),'')
  const atRest = () => page.evaluate(() => getComputedStyle(document.querySelector('main')).translate === 'none')
  assert.ok(await atRest())
  await page.emulateMedia({reducedMotion:'no-preference'})
  const displacement = await page.evaluate(() => {
    document.querySelector('[data-page=build]').click()
    document.querySelector('[data-page=jobs]').click()
    const transform = getComputedStyle(document.querySelector('nav .active'),'::before').transform
    return new DOMMatrix(transform).m42
  })
  assert.ok(displacement < 0)
  await page.waitForFunction(() => getComputedStyle(document.querySelector('main')).translate === 'none')
  assert.equal(await $('nav .active').textContent(), '任务中心')

  await $('header').dblclick()
  await drag('header', 30)
  await $('#save').dblclick()
  await $('[data-window=minimize]').click()
  await $('[data-window=close]').click()
  await press('F11')
  await page.evaluate(() => document.querySelector('dialog').showModal())
  await press('Control+k')
  await press('Escape')
  await $('dialog').waitFor({state:'hidden'})
  assert.equal(await page.evaluate(() => calls.includes('exit_fullscreen')), false)
  await press('Escape')
  await $('[data-window=toggle_fullscreen]').click()
  await press('F11')
  assert.deepEqual(await page.evaluate(() => calls.filter(c => !c.startsWith('is_'))),
    ['toggle_maximize','drag','minimize','close','toggle_fullscreen','exit_fullscreen','toggle_fullscreen','toggle_fullscreen'])
  assert.deepEqual(await page.evaluate(() => notices), [])
  await page.evaluate(() => {
    localStorage.setItem('orbnest.widths.v1','{')
  })
  await page.reload()
  assert.deepEqual(await widths(),original)
  await page.evaluate(() => {
    Storage.prototype.setItem = () => { throw new DOMException('已禁用', 'SecurityError') }
  })
  await drag('.nav-h', 16)
  assert.equal((await widths())[0], original[0] + 16)
  assert.match(await page.evaluate(() => notices.at(-1)), /无法保存本机栏宽/)
  assert.deepEqual(errors, [])
})
