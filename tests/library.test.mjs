import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {fileURLToPath} from 'node:url'
import {mkdir} from 'node:fs/promises'

const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright')

test('离线工作台从空项目浏览结构库、插入、连接、撤销、选择自旋和更改电荷',async t => {
  const browser = await chromium.launch({headless:true,
    channel:'msedge', executablePath:process.env.EDGE_PATH,
    args:['--disable-background-networking','--enable-unsafe-swiftshader','--use-angle=swiftshader']})
  t.after(() => browser.close())
  const page = await browser.newPage({offline:true,viewport:{width:1360,height:840},reducedMotion:'reduce'})
  const root = new URL('../ui/',import.meta.url), origin='https://orbnest.invalid'
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  page.setDefaultTimeout(6000)
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) { errors.push(url.origin); return route.abort() }
    return route.fulfill({path:fileURLToPath(new URL(url.pathname.slice(1) || 'index.html',root))})
  })
  const $ = sel => page.locator(sel)
  const click = sel => $(sel).click()
  const snap = async name => {
    if (!process.env.ORBNEST_CAPTURE) return
    await mkdir(new URL('../qa/',import.meta.url), {recursive:true})
    await page.screenshot({path:fileURLToPath(new URL('../qa/v5-'+name+'.png',import.meta.url))})
  }
  const open = async () => {
    await click('#builder [data-action=library]')
    await $('#structureLibrary[open]').waitFor()
  }
  const search = async (term,id) => {
    await $('#structureLibrary input[type=search]').fill(term)
    await click('[data-structure="'+id+'"]')
  }
  const insert = async () => {
    await click('#structureLibrary [data-insert]')
    await $('#structureLibrary').waitFor({state:'hidden'})
  }
  const count = n => $('#formula').filter({hasText:n+' 个原子'}).waitFor()
  const undo = () => click('#builder [data-action=undo]')
  await page.goto(origin)
  await page.waitForFunction(() => document.body.dataset.ready==='yes',null,{timeout:30000})
  await snap('welcome')
  await click('[data-page=build]')
  await open()
  await $('.lib-grid svg').first().waitFor()
  await snap('library')
  await $('#structureLibrary input[type=search]').fill('H₂O')
  assert.equal(await $('.lib-grid [aria-selected=true]').getAttribute('data-structure'),'solvWater')
  await search('硝基','funcNitro')
  assert.ok(await $('[data-field=multiplicity]').isHidden())
  assert.ok(await $('[data-insert]').isDisabled())
  await search('Benzene','benzene')
  await click('[data-preview="3d"]')
  const canvas = $('.lib-picture canvas')
  await canvas.waitFor()
  const pixels = async () => {
    await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))))
    return canvas.evaluate(c=>c.toDataURL())
  }
  const original=await pixels(), rect=await canvas.boundingBox()
  for(const button of ['middle','right','left']){
    const y=rect.y+rect.height*(button==='right' ? .25 : .5)
    await page.mouse.move(rect.x+rect.width/2,y)
    await page.mouse.down({button})
    await page.mouse.move(rect.x+rect.width/2+23,y+7)
    await page.mouse.up({button})
    assert.ok((await pixels())!==original,button+' 应改变预览')
    await canvas.press('0')
    assert.ok((await pixels())===original,'应恢复预览')
  }
  await canvas.press('ArrowRight')
  await canvas.press('0')
  await snap('preview')
  await insert()
  await count(12)
  await click('#builder [data-pane=list]')
  await click('#builder [data-index="0"]')
  await click('#builder [data-pane=build]')
  await open()
  await search('硝基','funcNitro')
  assert.ok(await $('[data-mode=place]').isDisabled())
  await insert()
  await count(14)
  assert.match(await $('#formula').innerText(),/C₆H₅NO₂/)
  await undo()
  await count(12)
  await undo()
  await page.setViewportSize({width:940,height:620})
  await open()
  await snap('compact')
  await search('Ca²⁺','ionCalcium')
  await insert()
  await count(1)
  await click('[data-page=work]')
  assert.equal(await $('#panel [name=charge]').inputValue(),'2')
  await click('[data-page=build]')
  await undo()
  await open()
  await search('羟基自由基','radHydroxyl')
  await insert()
  await count(2)
  await open()
  await search('氧气','inorgOxygen')
  assert.ok(await $('[data-insert]').isDisabled())
  await $('[data-spin]').selectOption('4')
  await insert()
  await count(4)
  await click('[data-page=work]')
  assert.equal(await $('#panel [name=multiplicity]').inputValue(),'4')
  assert.equal(await $('#panel [name=charge]').inputValue(),'0')
  assert.deepEqual(errors,[])
})
