import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { bindSelection } from '../ui/selection.mjs'
import { glycerol } from './fixtures/molecules.mjs'

// Orthographic projection of the two overlapping H atoms in the bundled
// glycerol preset, at 640 × 480 with yaw = 15°. Smaller z faces the camera.
const points = [
  {id:'H9', x:334.298, y:271.630, z:112.413, r:18.857},
  {id:'H12', x:330.053, y:290.138, z:-137.091, r:18.857},
]

function scene(t, options = {}) {
  const mol = glycerol()
  mol.atoms.push({id:'He15', element:'He', x:8, y:8, z:8})
  const hovered = [], changes = [], singles = []
  let capture, render, layer
  const win = Object.assign(new EventTarget(), {
    devicePixelRatio:2, ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame(fn) { render = fn; return 1 }, cancelAnimationFrame() { render = null },
  })
  const rect = {left:32.5, top:61.75, width:640, height:480}
  const ctx = new Proxy({}, {get: (obj, k) => obj[k] ?? (() => {})})
  const doc = {
    defaultView:win,
    createElement:() => Object.assign(new EventTarget(), {
      setAttribute() {}, focus() {}, append(canvas, status) { this.status = status },
      clientWidth:640, clientHeight:480, getBoundingClientRect:() => rect, getContext:() => ctx,
      setPointerCapture(id) { capture = id }, hasPointerCapture:id => capture === id,
      releasePointerCapture() { capture = null }, remove() {},
    })
  }
  const viewer = {
    ownerDocument:doc, after(el) { layer = el }, parentElement:{querySelector:() => null},
    clientWidth:640, clientHeight:480, getBoundingClientRect:() => rect,
  }
  const api = bindSelection(viewer, {
    getMol:() => mol, getProjection:() => points,
    onHover:hit => hovered.push(hit), onSelection:(ids, info) => changes.push([ids, info]),
    onSingleClick:(ids, info) => singles.push([ids, info]), ...options
  })
  api.enable(true)
  t.after(() => api.destroy())
  function send(type, x = 334, y = 272, extra) {
    layer.dispatchEvent(Object.assign(new Event(type), {
      button:0, pointerId:1, isPrimary:true, clientX:x + rect.left, clientY:y + rect.top, ...extra
    }))
    const draw = render
    render = null
    draw?.()
  }
  function click(extra) {
    send('pointerdown', 334, 272, extra)
    send('pointerup', 334, 272, extra)
  }
  return {api, send, click, hovered, changes, singles, win, status:layer.status}
}

test('选取 · 甘油 15° 旧接口按可见球面命中 H12，反向框选包含 H9 和 H12', t => {
  const {api, click, send, status, changes} = scene(t)
  click()
  assert.deepEqual(api.get(), ['H12'])
  send('pointerdown', 341, 295)
  send('pointermove', 324, 268)
  assert.match(status.textContent, /预选 2 .*遮挡/)
  assert.deepEqual(api.get(), ['H12'])
  send('pointerup', 324, 268)
  assert.deepEqual(changes.at(-1), [['H9','H12'], {kind:'box'}])
})

test('选取 · 悬停与单击使用相同画布局部 CSS 坐标和可见键，空白尊重拾取器结果', t => {
  let hit = {id:'H12'}
  const {api, hovered, send, click} = scene(t, {
    pick:(x,y) => x === 334 && y === 272 ? hit : null,
  })
  send('pointermove')
  send('pointermove')
  assert.deepEqual(hovered, [{id:'H12'}])
  click()
  assert.deepEqual(api.get(), ['H12'])
  hit = {bond:{a:'C5', b:'H12', order:1}}
  send('pointermove')
  assert.deepEqual(hovered.at(-1), hit)
  send('pointerleave')
  assert.equal(hovered.at(-1), null)
  click()
  assert.deepEqual(api.get(), ['C5','H12'])
  hit = null
  click()
  assert.deepEqual(api.get(), [])
})

test('选取 · 双击原子或键只选所在连通结构，Ctrl 双击从首次点选前的集合切换', t => {
  t.mock.timers.enable({apis:['setTimeout']})
  for (const hit of [{id:'H12'}, {bond:{a:'C5', b:'H12', order:1}}]) {
    const {api, click, send, singles, changes} = scene(t, {pick:() => hit})
    function twice(keys) {
      click(keys)
      click(keys)
      send('dblclick', 334, 272, keys)
      t.mock.timers.tick(1000)
    }
    const ids = glycerol().atoms.map(a => a.id)
    twice()
    assert.deepEqual(api.get(), ids)
    assert.equal(changes.at(-1)[1].kind, 'connected')
    api.set(['He15','H12'])
    twice({ctrlKey:true})
    assert.deepEqual(api.get(), ['He15', ...ids.filter(id => id !== 'H12')])
    assert.deepEqual(singles, [])
  }
})

test('选取 · 普通单击才触发位点，修饰键、框选及取消不能误触', t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const {api, click, send, singles, win} = scene(t, {pick:() => ({id:'H12'})})
  click()
  assert.deepEqual(singles, [])
  t.mock.timers.tick(1000)
  assert.deepEqual(singles, [[['H12'], {kind:'click', id:'H12'}]])
  api.set(['He15'])
  click({shiftKey:true})
  assert.deepEqual(api.get(), ['He15','H12'])
  click({altKey:true})
  assert.deepEqual(api.get(), ['He15'])
  click({ctrlKey:true})
  assert.deepEqual(api.get(), ['He15','H12'])
  click({metaKey:true})
  assert.deepEqual(api.get(), ['He15'])
  send('pointerdown', 330, 270)
  send('pointerup', 334, 270)
  assert.deepEqual(api.get(), [])
  t.mock.timers.tick(1000)
  for (const cancel of [() => win.dispatchEvent(new Event('blur')), () => send('blur'),
    () => send('keydown', 0, 0, {key:'Escape'}), () => api.enable(false), () => api.clear()]) {
    click()
    cancel()
    t.mock.timers.tick(1000)
    api.enable(true)
  }
  assert.equal(singles.length, 1)
})

test('选取 · Esc、失焦、捕获丢失和指针取消均保留框选前的原子', t => {
  const {api, send, changes, win} = scene(t)
  api.set(['He15'])
  for (const type of ['keydown','blur','window-blur','pointercancel','lostpointercapture']) {
    send('pointerdown', 310, 262)
    send('pointermove', 360, 300)
    if (type === 'window-blur') win.dispatchEvent(new Event('blur'))
    else send(type, 0, 0, {key:'Escape'})
    send('pointerup', 360, 300)
    assert.deepEqual(api.get(), ['He15'])
    assert.equal(changes.length, 0)
  }
})

test('选取 · 连续点击不同位点各触发一次，切换分子或销毁后不再触发旧回调', t => {
  t.mock.timers.enable({apis:['setTimeout']})
  let mol = glycerol()
  const {api, click, send, singles} = scene(t, {
    getMol:() => mol, pick:(x,y) => x === 334 && y === 272 ? {id:'H12'} : {id:'H7'}
  })
  click()
  send('pointerdown', 483, 160)
  send('pointerup', 483, 160)
  t.mock.timers.tick(1000)
  assert.deepEqual(singles.map(([,info]) => info.id), ['H12','H7'])
  click()
  mol = glycerol()
  t.mock.timers.tick(1000)
  click()
  api.destroy()
  t.mock.timers.tick(1000)
  assert.equal(singles.length, 2)
})

test('选取 · 修饰键框选基于原选区，移动预览不累计切换', t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const {api, send, singles} = scene(t)
  api.set(['He15','H12'])
  function box(keys) {
    send('pointerdown', 320, 260, keys)
    send('pointermove', 340, 300, keys)
    send('pointermove', 340, 278, keys)
    send('pointerup', 340, 300, keys)
  }
  box({ctrlKey:true})
  assert.deepEqual(api.get(), ['He15','H9'])
  box({shiftKey:true})
  assert.deepEqual(api.get(), ['He15','H9','H12'])
  box({altKey:true})
  assert.deepEqual(api.get(), ['He15'])
  t.mock.timers.tick(1000)
  assert.deepEqual(singles, [])
})

const ui = new URL('../ui/', import.meta.url)
const fixture = `<!doctype html><meta charset="utf-8">
<link href="style.css" rel="stylesheet"><link href="selection.css" rel="stylesheet">
<div id="stage" style="margin:32px 48px;height:calc(100vh - 140px)">
  <div id="viewer"><canvas style="width:100%;height:100%"></canvas></div>
  <div class="toolbox"><button>选择</button></div>
  <button id="camera" class="float">复位</button>
</div>
<input value="保护输入">
<script type="module">
import {bindSelection} from './selection.mjs'
const viewer = document.querySelector('#viewer')
const canvas = viewer.firstElementChild
const atoms = [{id:'O'}, {id:'H'}, {id:'C'}, {id:'N'}]
const mol = {atoms, bonds:[{a:'O', b:'H', order:1}]}
window.calls = []
window.deleted = []
window.notices = []
window.underlying = []
let offset = 0
window.addEventListener('wheel', e => { if (e.isTrusted) window.originalDelta = e.deltaY }, true)
canvas.onwheel = e => { underlying.push(e.deltaY); offset += 40 }
canvas.onpointerdown = () => underlying.push('pointer')
document.querySelector('#camera').onclick = () => { offset = 0 }
function getProjection() {
  const x = Math.round(viewer.clientWidth / 2) + offset
  return [
    {id:'O', x:x-40, y:110, z:0}, {id:'H', x:x+40, y:110, z:1},
    {id:'C', x, y:180, z:9}, {id:'N', x, y:180, z:-2},
  ]
}
window.api = bindSelection(viewer, {getMol:()=>mol, getProjection,
  onSelection:(ids,info)=>calls.push([ids,info]), onDelete:ids=>deleted.push(ids),
  notify:text=>notices.push(text)})
</script>`

test('框选、点击与键盘（离线无头 Edge）', async t => {
  const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright')
  const browser = await chromium.launch({headless:true, args:['--disable-background-networking'],
    channel:'msedge', executablePath:process.env.EDGE_PATH})
  t.after(() => browser.close())
  for (const [width, height, deviceScaleFactor] of [[410,400,1], [920,650,1.5], [612,480,2]]) {
    await t.test(width + ' × ' + height + ' @' + deviceScaleFactor, async t => {
      const page = await browser.newPage({viewport:{width,height}, deviceScaleFactor})
      t.after(() => page.close())
      page.setDefaultTimeout(3000)
      const errors = []
      page.on('pageerror', e => errors.push(e.message))
      await page.route('**/*', route => {
        const {origin,pathname} = new URL(route.request().url())
        if (origin !== 'http://localhost') return route.abort()
        if (pathname === '/') return route.fulfill({body:fixture,contentType:'text/html'})
        if (!['/style.css','/selection.css','/selection.mjs'].includes(pathname)) return route.abort()
        return route.fulfill({path:fileURLToPath(new URL(pathname.slice(1),ui))})
      })
      await page.goto('http://localhost/')
      const mouse = page.mouse, key = page.keyboard
      const x = width / 2, y = 32
      const click = (dx,dy) => mouse.click(x + dx, y + dy)
      const move = (dx,dy) => mouse.move(x + dx, y + dy)
      const start = async (dx,dy) => { await move(dx,dy); await mouse.down() }
      const selected = () => page.evaluate(() => api.get())
      const last = () => page.evaluate(() => calls.at(-1))
      const length = () => page.evaluate(() => calls.length)
      const status = page.getByRole('status')
      await click(0,110)
      await page.evaluate(() => { api.set(['N']); api.clear(); api.enable(true) })
      assert.equal(await length(), 0)
      assert.match(await page.evaluate(() => notices[0]), /遮挡/)
      await page.getByRole('button',{name:'选择'}).click()
      await page.getByRole('button',{name:'复位'}).click()
      await start(-40,110)
      await move(-37,110)
      await mouse.up()
      assert.deepEqual(await last(), [['O'], {kind:'click',id:'O'}])
      await click(0,110)
      assert.deepEqual(await last(), [['O','H'], {kind:'click',bond:{a:'O',b:'H'}}])
      await click(0,180)
      assert.deepEqual(await last(), [['N'], {kind:'click',id:'N'}])
      await click(80,165)
      assert.deepEqual(await last(), [[], {kind:'clear'}])
      await start(-42,108)
      await move(-38,108)
      await mouse.up()
      assert.deepEqual(await last(), [[], {kind:'box'}])
      await start(20,200)
      await move(-20,160)
      await status.filter({hasText:'预选 2'}).waitFor()
      assert.match(await status.textContent(), /预选 2 .*遮挡/)
      assert.deepEqual(await selected(), [])
      assert.equal(await length(), 5)
      await mouse.up()
      assert.deepEqual(await last(), [['C','N'],{kind:'box'}])
      await status.filter({hasText:'已选 2'}).waitFor()
      const outline = await page.locator('#stage > .selection-layer canvas').evaluate(el => {
        const scale = devicePixelRatio
        const alpha = offset => el.getContext('2d').getImageData(
          el.width/2 + offset * scale, 180 * scale, 1, 1).data[3]
        return { edge: alpha(13), center: alpha(0) }
      })
      assert.ok(outline.edge > 0)
      assert.equal(outline.center, 0)
      await key.down('Shift')
      await click(40,110)
      await key.up('Shift')
      assert.deepEqual(await selected(), ['C','N','H'])
      await key.down('Control')
      await start(-60,90)
      await move(60,130)
      await move(-55,96)
      await move(60,130)
      await mouse.up()
      await key.up('Control')
      assert.deepEqual(await selected(), ['C','N','O'])
      await key.down('Alt')
      await start(20,160)
      await move(-20,200)
      await mouse.up()
      await key.up('Alt')
      assert.deepEqual(await selected(), ['O'])
      const before = await length()
      for (const cancel of ['Escape','pointercancel','lostpointercapture','blur']) {
        await start(-80,80)
        await move(80,215)
        if (cancel === 'Escape') await key.press(cancel)
        else if (cancel === 'blur') await page.locator('input').focus()
        else await page.evaluate(type => {
          document.activeElement.dispatchEvent(new PointerEvent(type,{pointerId:1}))
        }, cancel)
        await mouse.up()
        assert.deepEqual(await selected(), ['O'])
        assert.equal(await length(), before)
      }
      await key.press('Control+a')
      await key.press('Delete')
      assert.equal(await page.locator('input').inputValue(), '')
      assert.deepEqual(await selected(), ['O'])
      assert.deepEqual(await page.evaluate(() => deleted), [])
      await start(-80,80)
      await move(width/2 - 5,130)
      await mouse.up()
      assert.deepEqual(await last(), [['O','H'],{kind:'box'}])
      await key.press('Control+a')
      assert.deepEqual(await last(), [['O','H','C','N'],{kind:'all'}])
      await key.press('Delete')
      assert.deepEqual(await page.evaluate(() => deleted), [['O','H','C','N']])
      await key.press('Escape')
      assert.deepEqual(await last(), [[],{kind:'clear'}])
      await move(0,110)
      await mouse.wheel(0,120)
      await page.waitForFunction(() => underlying.length === 2)
      const delta = await page.evaluate(() => originalDelta)
      assert.ok(delta > 0)
      assert.deepEqual(await page.evaluate(() => underlying), ['pointer',delta])
      await click(0,110)
      assert.deepEqual(await selected(), ['O'])
      await page.getByRole('button',{name:'复位'}).click()
      await click(0,110)
      assert.deepEqual(await selected(), ['O','H'])
      await page.evaluate(() => api.clear())
      await mouse.dblclick(x - 40, y + 110)
      assert.deepEqual(await selected(), ['O','H'])
      assert.equal((await last())[1].kind, 'connected')
      await page.evaluate(() => api.enable(false))
      await click(0,110)
      await page.evaluate(() => { api.enable(true); api.destroy() })
      await click(0,110)
      assert.deepEqual(await page.evaluate(() => underlying), ['pointer',delta,'pointer','pointer'])
      assert.equal(await page.locator('#stage canvas').count(), 1)
      assert.deepEqual(errors, [])
    })
  }
})
