import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { placeStudioBar, studioShortcut, toggleLocks } from '../ui/studio.mjs'

const frame = {width:380, height:196, barWidth:204, barHeight:34, ids:['O1']}
test('窄画布四角选中后，浮条不出界、不压住原子或手柄', () => {
  for (const x of [4, 376]) for (const y of [4, 192]) {
    const points = [{id:'O1', x, y, r:17}, {id:'H2', x:107, y:102, r:19}]
    const grip = {left:210, top:85, right:242, bottom:112}
    const box = placeStudioBar({...frame,points,obstacles:[grip]})
    assert.ok(box)
    assert.ok(box.left >= 0 && box.left+204 <= 380 && box.top >= 0 && box.top+34 <= 196)
    for (const p of points) {
      const dx = Math.max(box.left-p.x, 0, p.x-box.left-204)
      const dy = Math.max(box.top-p.y, 0, p.y-box.top-34)
      assert.ok(Math.hypot(dx,dy) > p.r)
    }
    assert.ok(box.left > 242 || box.left+204 < 210 || box.top > 112 || box.top+34 < 85)
  }
})

test('选区换边、缩放、离开画面与空间不足时重新定位或退回画布外', () => {
  const at = (y, r = 20) => placeStudioBar({...frame,points:[{id:'O1', x:184, y, r}]})
  assert.ok(at(8).top > 28)
  assert.ok(at(180).top + 34 < 160)
  assert.equal(at(98,250),null)
  assert.equal(at(-78),null)
  assert.equal(placeStudioBar({...frame,points:[{id:'H',x:10,y:5,r:2}]}),null)
  assert.equal(placeStudioBar({...frame,width:190,points:[{id:'O1',x:45,y:38,r:2}]}),null)
})

test('未选原子和手柄透明命中边缘同样保留点击空间', () => {
  const points = [{id:'O1',x:190,y:98,r:10},{id:'H2',x:190,y:38,r:16}]
  const obstacles = [{left:152,right:218,top:130,bottom:134}]
  const box = placeStudioBar({...frame,points,obstacles})
  if (box) {
    assert.ok(box.top > 54 || box.top+34 < 22)
    assert.ok(box.top > 145 || box.top+34 < 119)
  }
  assert.ok(placeStudioBar({...frame,points}), '没有手柄时，选区下方仍可容纳浮条')
})

test('混合选区先整体锁定，再只解锁所选，保留其它锁与原数据', () => {
  const old = Object.freeze(['H1','O1'])
  const locked = toggleLocks(old,['H1','C1'])
  assert.deepEqual(locked,['H1','O1','C1'])
  assert.deepEqual(toggleLocks(locked,['H1','C1']),['O1'])
  assert.deepEqual(toggleLocks(old,[]),['H1','O1'])
})

test('快捷键避开表单、可编辑容器、输入法、修饰组合和已消费的按键', () => {
  const key = {key:'g',target:{closest:()=>null}}
  assert.equal(studioShortcut(key),'handles')
  assert.equal(studioShortcut({...key,key:'s'}),'select')
  assert.equal(studioShortcut({...key,key:'i'}),'inspector')
  for (const name of ['ctrlKey','metaKey','shiftKey','altKey','isComposing','repeat','defaultPrevented']) {
    assert.equal(studioShortcut({...key,[name]:true}),null)
  }
  for (const tagName of ['INPUT','SELECT','TEXTAREA']) {
    assert.equal(studioShortcut({...key,target:{tagName,closest:()=>null}}),null)
  }
  assert.equal(studioShortcut({...key,target:{isContentEditable:true}}),null)
  assert.equal(studioShortcut({...key,key:'Delete'}),null)
})

// node tests/studio.test.mjs --browser · 在真实工作台布局里隔离桌面与计算调用
if (process.argv.includes('--browser')) test('键盘开关、窄窗抽屉、视角、选区与只读保护（离线 Edge）', async t => {
  const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright')
  const browser = await chromium.launch({channel:'msedge',headless:true,executablePath:process.env.EDGE_PATH,
    args:['--disable-background-networking']})
  t.after(()=>browser.close())
  const page = await browser.newPage({viewport:{width:940,height:620},offline:true,deviceScaleFactor:1.5,reducedMotion:'reduce'})
  const errors = []
  page.on('pageerror',e=>errors.push(e.message))
  page.setDefaultTimeout(3500)
  await page.route('**/*',route=>{
    const {origin,pathname} = new URL(route.request().url())
    if (origin !== 'http://localhost' || !/^\/[\w.-]+$/.test(pathname)) return route.abort()
    if (pathname === '/app.mjs') return route.fulfill({body:'',contentType:'application/javascript'})
    return route.fulfill({path:fileURLToPath(new URL('../ui'+pathname,import.meta.url))})
  })
  await page.goto('http://localhost/index.html')
  await page.evaluate(async () => {
    const {mountStudio} = await import('./studio.mjs')
    const {icons} = await import('./icons.mjs')
    icons()
    const $ = s=>document.querySelector(s)
    $('#shell').classList.remove('no-project')
    $('#work').hidden = false
    $('#work').dataset.tab = 'params'
    $('#other').hidden = true
    $('#panel').innerHTML = '<input aria-label="方法">'
    $('#modelName').textContent = '甘油'
    $('#formula').textContent = 'C₃H₈O₃ · 14 个原子'
    $('#siteBox').hidden = true
    $('#viewer').tabIndex = 0
    window.state = {ids:[],locks:[],tool:'select',readOnly:false,calls:[],display:{
      mode:'ball',material:'gloss',projection:'orthographic',shadows:true,ao:true,colors:{O:'#cc0000'}}}
    window.studio = mountStudio($('#viewer'), {
      view:{projectAtoms:()=>[{id:'O1',x:5,y:10,r:21}],backend:()=>'software',
        getDisplay:()=>state.display,setDisplay:v=>Object.assign(state.display,v),getColor:()=>state.display.colors.O || '#ff1111'},
      getStep:()=>({mol:{atoms:[{id:'O1',element:'O'}]}}),getSelection:()=>state.ids,
      getLocks:()=>state.locks,setLocks:ids=>{state.locks=ids},readOnly:()=>state.readOnly,
      getTool:()=>state.tool,setTool:name=>{state.tool=name},action:name=>state.calls.push(name),
      notify:msg=>{throw Error(msg)}
    })
  })
  const $ = s=>page.locator(s)
  const press = key=>page.keyboard.press(key)
  const button = name=>$('[data-studio="'+name+'"]')
  const focused = locator=>locator.evaluate(e=>e===document.activeElement)
  const panel = $('#panel')
  const width = async ()=>(await $('#viewer').boundingBox()).width
  const narrow = await width()
  await $('#panel input').focus()
  await press('i')
  assert.equal(await $('#panel input').inputValue(),'i')
  assert.equal(await panel.isVisible(),true)
  await $('#viewer').focus()
  await press('i')
  assert.equal(await panel.isVisible(),false)
  assert.ok(await width()>narrow)
  assert.equal(await $('#steps').isVisible(),true)
  await button('inspector').click()
  assert.equal(await width(),narrow)
  await button('display').focus()
  await press('Enter')
  const choice = value=>$('[data-setting=mode][value="'+value+'"]')
  assert.ok(await focused(choice('ball')))
  await press('ArrowRight')
  assert.ok(await focused(choice('space')))
  await press('Space')
  await $('[data-setting=projection][value=perspective]').click()
  await press('Escape')
  assert.ok(await focused(button('display')))
  assert.deepEqual(await page.evaluate(()=>state.display),{
    mode:'space',material:'gloss',projection:'perspective',shadows:true,ao:true,colors:{O:'#cc0000'}})
  await button('view').click()
  await button('saveView').click()
  assert.deepEqual(await page.evaluate(()=>state.calls),['saveView'])
  await page.evaluate(()=>{state.ids=['O1']; studio.refresh()})
  await button('lock').click()
  assert.deepEqual(await page.evaluate(()=>state.locks),['O1'])
  await button('lock').click()
  assert.deepEqual(await page.evaluate(()=>state.locks),[])
  await page.evaluate(()=>{
    document.querySelector('#work').classList.add('build')
    document.querySelector('#builder').hidden=false
    studio.refresh()
  })
  await button('inspector').click()
  assert.equal(await $('#builder').isVisible(),false)
  await page.evaluate(()=>{
    document.querySelector('#work').classList.remove('build')
    document.querySelector('#builder').hidden=true
    studio.refresh()
  })
  assert.equal(await panel.isVisible(),true)
  await page.evaluate(()=>{state.readOnly=true;studio.refresh()})
  assert.ok(await button('replace').isDisabled())
  assert.ok(await button('handles').isDisabled())
  await page.setViewportSize({width:1440,height:900})
  await button('inspector').click()
  assert.equal(await panel.isVisible(),false)
  await page.evaluate(()=>studio.destroy())
  assert.ok(await panel.isVisible())
  assert.ok(await $('#stage .toolbox').isVisible())
  assert.ok(await $('#stage #camera').isVisible())
  assert.deepEqual(errors,[])
})
