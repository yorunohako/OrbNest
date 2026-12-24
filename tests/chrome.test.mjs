import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright')
const ui = new URL('../ui/', import.meta.url)
const wide = {width:1360, height:840}

// 用实际页面和桌面适配器，仅替换应用启动及原生窗口调用。全部请求在浏览器内拦截。
const init = `
import { bindChrome, animatePage, resetWidths, widthPreferences } from './chrome.mjs'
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
const dialog = document.querySelector('#dialog')
document.querySelector('#prefs').onclick = () => {
  dialog.innerHTML = '<form method="dialog">' + widthPreferences() +
    '<button formnovalidate value="">关闭</button><button formnovalidate value="ok">重置全部栏宽</button></form>'
  dialog.returnValue = ''
  dialog.showModal()
  dialog.onclose = () => { if (dialog.returnValue === 'ok') resetWidths() }
}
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
  const drag = async (selector, dx, ratio = .5) => {
    const {x,y,width,height} = await $(selector).boundingBox()
    await page.mouse.move(x + width * ratio, y + height/2)
    await page.mouse.down()
    await page.mouse.move(x + width * ratio + dx, y + height/2, {steps:4})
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
  for (const key of ['ArrowLeft','Shift+ArrowRight','Home','End','Enter']) await $('.params-h').press(key)
  assert.deepEqual(await widths(), [edited[0],original[1],edited[2]])
  assert.doesNotMatch(await $('.params-h').getAttribute('title'), /方向键|Shift|Home|End|Enter/)
  await $('#prefs').click()
  const field = key => $('[data-pane-width=' + key + ']')
  const applyWidths = $('[data-apply-widths]')
  await field('steps').fill('230')
  await field('nav').fill('301')
  await applyWidths.click()
  assert.ok(await field('nav').evaluate(node => node.matches(':invalid')))
  assert.deepEqual(await widths(), [edited[0],original[1],edited[2]])
  await field('nav').fill('224')
  await field('params').fill('390')
  await field('params').press('Enter')
  const manual = [224,230,390]
  assert.deepEqual(await widths(), manual)
  assert.equal(await $('.pane-widths output').textContent(),'栏宽已保存')
  await field('nav').fill('188')
  assert.match(await $('.pane-widths output').textContent(),/右侧合栏/)
  await press('Escape')
  await page.reload()
  assert.deepEqual(await widths(), manual)
  await page.setViewportSize({width:1080, height:620})
  await $('.steps-h').waitFor({state:'hidden'})
  await $('#prefs').click()
  assert.equal(await field('steps').inputValue(),'230')
  await field('nav').fill('212')
  await applyWidths.click()
  await press('Escape')
  await page.setViewportSize(wide)
  await page.waitForFunction(() => document.querySelector('#panel').offsetWidth === 390)
  assert.deepEqual(await widths(),[212,230,390])
  await $('#prefs').click()
  await field('params').fill('')
  await $('#dialog [value=ok]').click()
  await page.waitForFunction(n => document.querySelector('aside').offsetWidth === n,original[0])
  await page.reload()
  assert.deepEqual(await widths(), original)
  await $('#prefs').click()
  await field('nav').fill('221')
  await page.setViewportSize({width:940,height:620})
  const editedWidths = () => $('[data-pane-width]').evaluateAll(inputs => inputs.map(input => input.valueAsNumber))
  await page.waitForFunction(() => document.querySelector('#panel').offsetWidth === 288)
  assert.deepEqual(await editedWidths(),[221,180,288])
  await page.setViewportSize(wide)
  await page.waitForFunction(n => document.querySelector('#panel').offsetWidth === n,original[2])
  assert.deepEqual(await editedWidths(),[221,original[1],original[2]])
  await press('Escape')

  const begin = async handle => {
    const {x,y,width,height} = await handle.boundingBox()
    await page.mouse.move(x + width/2, y + height/2)
    await handle.evaluate(el => el.addEventListener('pointerdown', e => { el.origin = e }, {once:true}))
    await page.mouse.down()
    return {x:x+width/2, y:y+height/2}
  }
  // 真实按下并取得捕获。固定后续事件的时刻，避免机器负载改变快慢和松手位置。
  const gesture = async (selector, points, end = 'pointerup') => {
    const handle = $(selector)
    await begin(handle)
    const samples = await handle.evaluate((el, {points,end}) => {
      const {pointerId,clientX,timeStamp} = el.origin
      const stored = () => localStorage.getItem('orbnest.widths.v1')
      const before = stored()
      return points.map(([dt,dx],i) => {
        const type = i === points.length - 1 ? end : 'pointermove'
        const event = new PointerEvent(type,{pointerId,clientX:clientX+dx,isPrimary:true})
        Object.defineProperty(event,'timeStamp',{value:timeStamp+dt})
        el.dispatchEvent(event)
        if (type !== 'pointerup' && stored() !== before) throw Error('松手前不应写入偏好')
        return Number(el.getAttribute('aria-valuenow'))
      })
    }, {points,end})
    await page.mouse.up()
    return samples
  }
  for (const [i,selector] of ['.nav-h','.steps-h','.params-h'].entries()) {
    const sign = i === 0 ? 1 : -1
    await drag(selector,24 * sign)
    const [preview,final] = await gesture(selector,[[80,-19 * sign],[90,-19 * sign]])
    assert.ok(original[i] + 3 < preview && preview < original[i] + 5)
    assert.equal(final,original[i])
    assert.deepEqual(await widths(),original)
  }
  const nav = original[0]
  await drag('.nav-h',-20)
  assert.deepEqual(await gesture('.nav-h',[[80,17],[90,17]]),[nav-2,nav])
  await drag('.nav-h',30)
  assert.deepEqual(await gesture('.nav-h',[[8,-25],[10,-25]]),[nav+5,nav+5]) // 快拖
  assert.deepEqual(await gesture('.nav-h',[[80,-3],[90,-3]]),[nav+2,nav+2]) // 微调
  assert.deepEqual(await gesture('.nav-h',[[90,20],[150,4],[175,6]]),[nav+22,nav+5,nav+8]) // 松手前折返
  await drag('.nav-h',20)
  assert.equal((await gesture('.nav-h',[[80,-21],[110,-21]])).at(-1),nav+7)
  await drag('.nav-h',20)
  assert.equal((await gesture('.nav-h',[[80,-14],[110,-21]])).at(-1),nav)
  assert.equal((await gesture('.nav-h',[[15,25]])).at(-1),nav+25) // 未收到 move
  assert.deepEqual(await gesture('.nav-h',[[50,10],[100,20]],'pointercancel'),[nav+35,nav+25])
  const handle = $('.nav-h')
  const point = await begin(handle)
  await page.mouse.move(point.x+15,point.y)
  assert.equal((await widths())[0],nav+40)
  await handle.evaluate(el => el.releasePointerCapture(el.origin.pointerId))
  await page.mouse.move(point.x+30,point.y)
  await page.mouse.up()
  assert.equal((await widths())[0],nav+25)
  await page.reload()
  assert.equal((await widths())[0],nav+25)
  await $('.nav-h').dblclick()
  assert.deepEqual(await widths(),original)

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

  await $('#island').dblclick()
  await drag('#island', 30)
  assert.equal(await page.evaluate(() => calls.includes('toggle_maximize') || calls.includes('drag')),false)
  await $('header').dblclick({position:{x:200,y:22}})
  await drag('header', 30, .25)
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
  await $('#prefs').click()
  await field('nav').fill('223')
  await applyWidths.click()
  assert.match(await $('.pane-widths output').textContent(),/无法保存本机栏宽/)
  assert.equal((await widths())[0],223)
  assert.deepEqual(errors, [])
})
