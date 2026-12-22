import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright')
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
