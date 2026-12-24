import test from 'node:test'
import assert from 'node:assert/strict'
import { geometryBounds, scanBounds, thermalBounds } from '../ui/fine-slider.mjs'
import { manualLimit, requested, planResources } from '../ui/resources.mjs'

test('热化学窗口覆盖预设与手输的域外正数，不截断原值', () => {
  for (const [name,min,max] of [['temperature',200,400],['pressure',.1,5],['scale',.8,1.2]]) {
    const limits = thermalBounds(name,(min+max)/2)
    assert.equal(limits.min,min)
    assert.equal(limits.max,max)
    for (const value of [min/100,max*20]) {
      const b = thermalBounds(name,value)
      assert.ok(b.min > 0 && b.min < value && b.max > value && b.step > 0)
    }
    assert.throws(() => thermalBounds(name,0),/正数/)
  }
})

test('几何微调保留角度边界，扫描步数取整，步长有符号且拒绝零', () => {
  assert.ok(geometryBounds(2,.13).min > 0)
  assert.equal(geometryBounds(3,179).max,180)
  assert.equal(geometryBounds(4,-175).min,-180)
  assert.throws(() => geometryBounds(3,0),/键角/)
  assert.throws(() => geometryBounds(4,181),/二面角/)
  assert.deepEqual(scanBounds('steps',2,5),{min:1,max:100,step:1})
  assert.ok(scanBounds('steps',2,153).max >= 153)
  assert.throws(() => scanBounds('steps',2,1.5),/正整数/)
  assert.throws(() => scanBounds('increment',2,0),/非零/)
  for (const n of [2,3,4]) {
    const b = scanBounds('increment',n,-.05)
    assert.ok(b.min < 0 && b.max > 0)
  }
})

test('手动微调上限与正式预检一致，可用内存不足时保留排队语义', () => {
  const cap = {logical:16,physical:8,memoryMib:8192,availableMib:1024,parallel:2}
  const request = (cores,mem) => planResources([{key:'a',request:requested(cores,mem+'MB')}],cap,1)
  const cores = manualLimit(cap,'cores'), mem = manualLimit(cap,'memMB')
  assert.match(request(cores,mem).planned.get('a').note,/排队/)
  assert.throws(() => request(cores+1,mem),/逻辑处理器/)
  assert.throws(() => request(cores,mem+1),/内存预算/)
  assert.equal(manualLimit(undefined,'cores'),undefined)
  assert.equal(manualLimit({},'memMB'),undefined)
})

// node tests/fine-slider.test.mjs --browser
if (process.argv.includes('--browser')) test('用真实表单核对手势、草稿、校验和窄窗排版', async t => {
  const { chromium } = await import('playwright')
  const { readFile } = await import('node:fs/promises')
  const browser = await chromium.launch({headless:true,channel:'msedge',executablePath:process.env.EDGE_PATH,
    args:['--disable-background-networking']})
  t.after(() => browser.close())
  const page = await browser.newPage({offline:true,viewport:{width:940,height:620},deviceScaleFactor:1.5,
    reducedMotion:'reduce',serviceWorkers:'block'})
  page.setDefaultTimeout(3500)
  const issues = []
  page.on('pageerror',error => issues.push(error.message))
  await page.route('**/*',async route => {
    const {origin,pathname} = new URL(route.request().url())
    if (origin !== 'http://localhost') return route.abort()
    if (pathname === '/') return route.fulfill({contentType:'text/html',body:
      '<!doctype html><meta charset="utf-8">' +
      ['style','builder','panels','methods','special-dialog','fine-slider'].map(id =>
        '<link rel="stylesheet" href="/'+id+'.css">').join('') +
      '<body style="display:flex"><section id="panel" style="width:280px;height:100vh"></section>' +
      '<div id="work" class="build"><section id="builder" style="width:300px;height:100vh"></section></div>' +
      '<div id="live"><input type="number" value="0.0200" step="any"></div></body>'})
    if (!/^\/[\w-]+\.(?:css|mjs)$/.test(pathname)) return route.abort()
    await route.fulfill({contentType:pathname.endsWith('.css')?'text/css':'text/javascript',
      body:await readFile(new URL('../ui'+pathname,import.meta.url))})
  })
  await page.goto('http://localhost/')
  await page.evaluate(async () => {
    const { renderPanel } = await import('./panels.mjs')
    const { createProject, editStep } = await import('./flow.mjs')
    const { bindBuilder } = await import('./builder.mjs')
    const { fineSlider } = await import('./fine-slider.mjs')
    const mol = {atoms:[{id:'H1',element:'H',x:0,y:0,z:0},{id:'H2',element:'H',x:.74,y:0,z:0}],
      bonds:[{a:'H1',b:'H2',order:1}]}
    const ids = ['H1','H2']
    window.project = createProject('微调',mol)
    window.cap = {logical:8,memoryMib:8192}
    window.back = []
    window.render = () => renderPanel(document.querySelector('#panel'),project,{
      getCapacity:() => cap, getSelection:() => ids, notify:message => {window.notice = message},
      onPatch(patch) {
        const next = editStep(project,{type:'update',id:project.activeId,patch})
        back.push(project)
        window.project = next
      },
    })
    render()
    window.actions = []
    const builder = bindBuilder(document.querySelector('#builder'),{
      apply:op => actions.push(op), notify:message => {window.notice = message},
    })
    builder.update({mol,ids,element:'H',tool:'select',readOnly:false})
    const input = document.querySelector('#live input')
    window.events = []
    input.oninput = event => events.push([event.detail,input.value])
    input.onchange = () => events.push(['change',input.value])
    fineSlider(input,{label:'等值',unit:()=>'a.u.',live:true,bounds:v=>({min:v/2,max:v*1.5,step:v/1000})})
  })

  const $ = selector => page.locator(selector)
  const count = () => page.evaluate(() => back.length)
  const open = async selector => {
    const field = $(selector).locator('xpath=ancestor::*[contains(@class,"fine-field")][1]')
    await field.locator('.fine-toggle').click()
    return field.locator('[type=range]')
  }
  const down = async (range,fraction) => {
    await range.scrollIntoViewIfNeeded()
    const {x,y,width,height} = await range.boundingBox()
    const move = f => page.mouse.move(x+7+f*(width-14),y+height/2)
    await move(fraction)
    await page.mouse.down()
    return move
  }
  const layout = async () => assert.deepEqual(await page.evaluate(() =>
    [...document.querySelectorAll('.fine-field,.fine-row,.fine-track,.spec-form,.ml-list,.param-content')]
      .filter(e=>e.scrollWidth > e.clientWidth+1).map(e=>e.className)),[])
  const core = await open('[name=cores]')
  assert.equal(await core.getAttribute('max'),'8')
  assert.equal(await count(),0)
  let move = await down(core,3/7)
  await move(1)
  await move(3/7)
  await page.mouse.up()
  assert.equal(await count(),0)
  move = await down(core,.1)
  await move(.9)
  assert.equal(await count(),0)
  assert.equal(await $('[name=autoResources]').isChecked(),true)
  await page.keyboard.press('Escape')
  await page.mouse.up()
  assert.equal(await $('[name=cores]').inputValue(),'4')
  assert.equal(await count(),0)
  move = await down(core,.1)
  await move(.9)
  await page.evaluate(() => window.dispatchEvent(new Event('blur')))
  await page.mouse.up()
  assert.equal(await $('[name=cores]').inputValue(),'4')
  assert.equal(await count(),0)
  move = await down(core,0)
  await move(.6)
  await move(.2)
  await page.evaluate(() => {cap.logical=12})
  await move(1)
  await page.mouse.up()
  assert.equal(await count(),1)
  assert.equal(await $('[name=cores]').inputValue(),'8')
  assert.equal(await $('[name=autoResources]').isChecked(),false)
  await page.evaluate(() => {window.project=back.pop(); render()})
  assert.equal(await $('[name=cores]').inputValue(),'4')
  assert.equal(await $('[name=autoResources]').isChecked(),true)
  const memory = await open('[name=memMB]')
  assert.equal(await memory.getAttribute('max'),'7936')
  await $('[name=memMB]').fill('12e')
  assert.equal(await memory.isVisible(),false)
  assert.equal(await $('[name=memMB]').inputValue(),'12e')
  await $('[data-restore-pending]').click()
  assert.equal(await memory.isVisible(),true)
  await layout()
  await page.evaluate(() => {window.cap=undefined;render()})
  assert.equal(await (await open('[name=cores]')).isVisible(),false)
  assert.match(await $('.param-cores .fine-note').textContent(),/预算/)
  await $('.open-library').click()
  await $('[name=methodSearch]').fill('热化学')
  const temp = await open('[aria-label="温度 K"]')
  assert.equal(await $('[name=draftRoute]').inputValue(),'Opt Freq')
  await $('[aria-label="压力 atm"]').fill('1e-')
  move = await down(temp,.1)
  await move(1)
  assert.equal(await $('[name=draftRoute]').inputValue(),'Opt Freq')
  await page.mouse.up()
  assert.match(await $('[name=draftRoute]').inputValue(),/Temperature=400/)
  assert.equal(await $('[aria-label="压力 atm"]').inputValue(),'1e-')
  assert.equal(await $('[data-apply-methods]').isDisabled(),true)
  assert.equal(await count(),0)
  await $('[aria-label="压力 atm"]').fill('1.005')
  await $('[aria-label="压力 atm"]').press('Enter')
  await layout()
  await $('[data-apply-methods]').click()
  assert.equal(await count(),1)
  assert.match(await $('[name=route]').inputValue(),/Temperature=400 Pressure=1.005/)
  await $('[data-visual]').click()
  await $('[data-special-id=isotopes]').click()
  const isotope = await open('.spec-grid [aria-label="温度 · K"]')
  await $('.spec-grid [aria-label="温度 · K"]').fill('523.123456')
  assert.ok(Number(await isotope.getAttribute('max')) > 523.123456)
  move = await down(isotope,.85)
  await page.keyboard.press('Escape')
  await page.mouse.up()
  assert.equal(await $('.spec-grid [aria-label="温度 · K"]').inputValue(),'523.123456')
  const pressure = await open('.spec-grid [aria-label="压力 · atm"]')
  await $('.spec-grid [aria-label="压力 · atm"]').fill('0.0000001')
  await pressure.press('End')
  assert.equal(await $('.spec-grid [aria-label="压力 · atm"]').inputValue(),'0.00000015')
  assert.match(await $('.spec-preview pre').textContent(),/523.123456 0.00000015/)
  assert.equal(await $('[data-special-apply]').isEnabled(),true)
  assert.equal(await count(),1)
  await $('[data-special-id=scan]').click()
  const increment = await open('[name=coord-0-increment]')
  assert.match(await $('.spec-form .fine-ends').last().textContent(),/Å/)
  await $('[name=coord-0-increment]').fill('0')
  assert.equal(await increment.isVisible(),false)
  assert.equal(await $('[data-special-apply]').isDisabled(),true)
  await $('[name=coord-0-increment]').fill('-.02')
  assert.equal(await increment.isVisible(),true)
  await down(increment,.5)
  await page.mouse.up()
  assert.equal(Number(await $('[name=coord-0-increment]').inputValue()),-.02)
  await $('[name=coord-0-increment]').fill('-.001')
  await increment.press('ArrowRight')
  assert.equal(Number(await $('[name=coord-0-increment]').inputValue()),.001)
  await layout()
  await $('[data-special-cancel]').click()
  assert.equal(await count(),1)
  await $('[data-pane=geo]').click()
  const geo = await open('[name=value]')
  await down(geo,.7)
  await page.mouse.up()
  assert.equal(await page.evaluate(() => actions.length),0)
  await $('[data-op=geometry] .primary').click()
  assert.equal(await page.evaluate(() => actions.length),1)
  assert.equal(await page.evaluate(() => actions[0].value),Number(await $('[name=value]').inputValue()))
  await layout()
  const live = await open('#live input[type=number]')
  move = await down(live,.1)
  await move(.9)
  await page.keyboard.press('Escape')
  await page.mouse.up()
  assert.deepEqual(await page.evaluate(() => events.at(-1)),['cancel','0.0200'])
  await page.evaluate(() => {events.length=0})
  await down(live,1)
  await page.mouse.up()
  assert.deepEqual(await page.evaluate(() => events),[['preview','0.03'],['change','0.03']])
  move = await down(live,1)
  await move(0)
  await move(1)
  await page.mouse.up()
  assert.equal(await live.inputValue(),'0.03')
  assert.equal(await $('#live input[type=number]').inputValue(),'0.03')
  assert.deepEqual(issues,[])
})
