// node tests/island-ui.cjs — real workbench, no server, Tauri IPC, disk projects or solver.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const {chromium} = require(process.env.PLAYWRIGHT_PATH || 'playwright')
const csp = require('../src-tauri/tauri.conf.json').app.security.csp
const origin = 'http://localhost'
const shots = process.env.ORBNEST_QA_DIR || fs.mkdtempSync(path.join(require('node:os').tmpdir(),'orbnest-island-'))
const normal = {width:1360,height:840}
const narrow = {width:940,height:620}
const wide = {width:1920,height:1080}
const caption = '#islandCaption', action = '#islandAction', details = '#islandDetails'
const stepName = '[name=stepName]'

function memoryDesktop() {
  const qa = window.qa = {files:{}, requests:[], writes:[], hits:[], windowActions:[], errors:[]}
  addEventListener('securitypolicyviolation', e => qa.errors.push(e.violatedDirective + ' ' + e.blockedURI))
  window.__TAURI__ = {core:{invoke:async (command,args) => {
    switch (command) {
      case 'window_action': qa.windowActions.push(args.action); return false
      case 'job_status': return {available:false, cores:4}
      case 'job_list': case 'recent_files': return []
      case 'open_files':
        if (args.kind === 'structure') return [{name:'water.xyz', path:'water.xyz',
          text:'3\nWater\nO 0 0 0\nH 0.96 0 0\nH -0.24 0.93 0\n'}]
        break
      case 'save_text': {
        qa.requests.push(args.path)
        if (qa.finish || (!args.path && !args.newOnly)) break
        const result = await new Promise(resolve => { qa.finish = resolve })
        delete qa.finish
        if (!result) return null
        if (result.error) throw Error(result.error)
        const path = args.path || result.path
        if (!path || (!args.path && qa.files[path])) break
        const project = JSON.parse(args.text)
        if (!args.path) project.name = path.replace(/\.orbp$/i,'')
        qa.files[path] = project
        qa.writes.push(path)
        return args.path || {path,name:project.name,warning:result.warning}
      }
    }
    qa.errors.push('Unexpected IPC: ' + command)
    throw Error(command)
  }}}
}

async function session(browser, test, viewport = normal, reduce = false) {
  const ctx = await browser.newContext({offline:true, serviceWorkers:'block', viewport,
    reducedMotion:reduce ? 'reduce' : 'no-preference', deviceScaleFactor:reduce ? 2 : 1})
  const errors = []
  const types = {mjs:'text/javascript',html:'text/html; charset=utf-8',css:'text/css',svg:'image/svg+xml'}
  await ctx.route('**/*', route => {
    const url = new URL(route.request().url())
    const file = /^\/([\w-]+\.(mjs|html|css|svg))$/.exec(url.pathname)
    if (url.origin !== origin || !file || route.request().method() !== 'GET') {
      errors.push(url.href)
      return route.abort()
    }
    return route.fulfill({path:path.join(__dirname,'../ui',file[1]),contentType:types[file[2]],
      headers:{'Content-Security-Policy':csp}})
  })
  const page = await ctx.newPage()
  page.setDefaultTimeout(6000)
  page.on('pageerror', error => errors.push(error.message))
  await page.addInitScript(memoryDesktop)
  try {
    await page.goto(origin + '/index.html')
    await page.locator('body[data-ready=yes] #new').waitFor({timeout:30000})
    assert.equal(await page.evaluate(() => navigator.onLine || '__workbenchTest' in window),false)
    await page.locator('[data-page=work]').click()
    await expectDirty(page)
    await test(page)
    assert.deepEqual(await page.evaluate(() => qa.errors),[])
    assert.deepEqual(errors,[])
    console.log('PASS',test.name,viewport,reduce ? 'reduce DPR 2' : 'motion DPR 1')
  } catch (e) {
    console.error(test.name,errors,await page.locator('#islandCaption,#islandAction,#toast,dialog[open]').allTextContents())
    await shot(page,test.name + '-failed').catch(() => {})
    throw e
  } finally { await ctx.close() }
}

const shot = (page,name) => page.screenshot({path:path.join(shots,name+'.png')})
async function expectDirty(page) {
  await page.locator('#saveState').filter({hasText:'未保存'}).waitFor()
  await page.locator('#islandActive').waitFor({state:'hidden'})
}
const expectCaption = (page,hasText) => page.locator(caption).filter({hasText}).waitFor()
const expectAction = (page,hasText) => page.locator(action).filter({hasText}).waitFor()
async function finish(page,result) {
  await page.waitForFunction(() => !!qa.finish)
  await page.evaluate(value => qa.finish(value),result)
  await page.waitForFunction(() => !qa.finish && !document.querySelector('#shell').inert)
}

async function saveTransactions(page) {
  const $ = s => page.locator(s)
  await $('#save').click()
  await finish(page,{path:'甲.orbp'})
  await $('#name span').filter({hasText:'甲'}).waitFor()
  await $(stepName).fill('保留的草稿')
  await $(stepName).blur()
  await expectDirty(page)
  await $('#saveAs').click()
  await page.waitForFunction(() => !!qa.finish)
  if (await $(caption).isVisible()) assert.doesNotMatch(await $(caption).textContent(),/已保存|成功|正在保存|正在另存/)
  await finish(page,null)
  await expectDirty(page)
  assert.equal(await $('#name span').innerText(),'甲')
  assert.ok(await $('#undo').isEnabled())

  await page.keyboard.press('Control+s')
  await expectCaption(page,/正在保存|保存中/)
  assert.ok(await $('#shell').evaluate(el => el.inert))
  await page.keyboard.press('Control+Shift+s')
  await page.keyboard.press('Control+s')
  await page.keyboard.press('Control+z')
  assert.deepEqual(await page.evaluate(() => qa.requests),[null,null,'甲.orbp'])
  await finish(page,{error:'模拟写入受阻'})
  await expectAction(page,'重试')
  await expectCaption(page,/失败/)
  assert.equal(await $(stepName).inputValue(),'保留的草稿')
  assert.ok(await $('#undo').isEnabled())
  assert.deepEqual(await page.evaluate(() => qa.writes),['甲.orbp'])
  await shot(page,'write-failure')
  await $(action).click()
  await finish(page,{})
  await expectCaption(page,/已保存|保存成功/)
  const original = await page.evaluate(() => qa.files['甲.orbp'])
  assert.equal(original.steps[0].name,'保留的草稿')
  await $(stepName).fill('副本草稿')
  await $(stepName).blur()
  await expectDirty(page)
  await page.keyboard.press('Control+Shift+s')
  await finish(page,{error:'模拟副本重名'})
  await expectAction(page,'重试')
  assert.equal(await $('#name span').innerText(),'甲')
  assert.equal(await $(stepName).inputValue(),'副本草稿')
  await $(action).click()
  await finish(page,{path:'乙.orbp'})
  await $('#name span').filter({hasText:'乙'}).waitFor()
  assert.ok(await $('#undo').isDisabled() && await $('#redo').isDisabled())
  await $(stepName).fill('只改副本')
  await page.keyboard.press('Control+s')
  await finish(page,{})
  await expectCaption(page,/已保存|保存成功/)
  const {files,writes,requests} = await page.evaluate(() => qa)
  assert.deepEqual(requests,[null,null,'甲.orbp','甲.orbp',null,null,'乙.orbp'])
  assert.deepEqual(writes,['甲.orbp','甲.orbp','乙.orbp','乙.orbp'])
  assert.deepEqual(files['甲.orbp'],original)
  assert.notEqual(files['乙.orbp'].projectId,original.projectId)
  assert.equal(files['乙.orbp'].steps[0].name,'只改副本')
  await $('#saveAs').click()
  await finish(page,{path:'丙.orbp',warning:'最近列表模拟只读'})
  await expectCaption(page,/列表未/)
  assert.equal(await $('#saveState').innerText(),'已保存')
  assert.equal(await $('#name span').innerText(),'丙')
  await page.mouse.click(...await midpoint(page,caption))
  await $(details).filter({hasText:'最近列表模拟只读'}).waitFor()
  assert.equal(await $(details).getByText('重试',{exact:true}).count(),0)
}

async function midpoint(page,selector) {
  const {x,y,width,height} = await page.locator(selector).boundingBox()
  return [x + width/2,y + height/2]
}

async function checkBar(page) {
  const rects = await page.evaluate(() => {
    const rect = sel => document.querySelector(sel).getBoundingClientRect().toJSON()
    return {width:innerWidth,scroll:document.documentElement.scrollWidth,
      bar:rect('header'),island:rect('#island'), buttons:['#name','#open','#save','#saveAs'].map(rect)}
  })
  const {width,scroll,bar,island,buttons} = rects
  assert.ok(scroll <= width)
  assert.ok(island.top >= bar.top && island.bottom <= bar.bottom)
  assert.deepEqual([island.width,island.height],[160,34])
  for (const b of buttons) {
    assert.ok(b.width > 0 && b.left >= 0 && b.right <= width)
    assert.ok(b.right <= island.left || b.left >= island.right,'文件操作与顶栏反馈重叠')
  }
}

async function historyBurst(page) {
  const ids = () => page.locator('[data-step-id]').evaluateAll(nodes => nodes.map(n => n.dataset.stepId))
  await page.locator('#importBtn').click()
  await page.locator('#formula').filter({hasText:'3 个原子'}).waitFor()
  await expectDirty(page)
  for (const button of ['#add','#copy']) {
    await page.locator(button).click()
    assert.ok(await page.locator('#islandActive').isHidden(),'添加、复制不应抢占顶栏')
  }
  const before = await ids()
  assert.equal(before.length,3)
  await page.evaluate(() => {
    qa.clicks = []
    document.addEventListener('click', e => {
      if (e.target.closest('#islandAction')) qa.clicks.push(e.timeStamp)
    },true)
  })
  await page.locator('#removeStep').click()
  // Use the first visible action position even while the island is opening.
  const first = await page.waitForFunction(() => {
    const button = document.querySelector('#islandAction')
    if (button.textContent !== '撤销' || +getComputedStyle(button).opacity <= .1) return
    const {x,y,width,height} = button.getBoundingClientRect()
    const point = [x+width/2,y+height/2]
    if (document.elementFromPoint(...point) === button) return point
  })
  const target = await first.jsonValue()
  assert.deepEqual(await ids(),before.slice(0,-1))
  for (let i=0;i<6;i++) {
    if (i) await page.waitForTimeout(85)
    await page.mouse.click(...target)
    assert.deepEqual(await ids(),i%2 ? before.slice(0,-1) : before,'连点第 '+(i+1)+' 次的步骤和顺序')
  }
  const times = await page.evaluate(() => qa.clicks)
  assert.equal(times.length,6)
  assert.ok(times[5]-times[0] < 1000,'未在一秒内完成六次点击')
  console.log('撤销与重做六连点间隔（毫秒）',times.map(t => Math.round(t-times[0])))
  await expectAction(page,'撤销')
  assert.deepEqual(await midpoint(page,action),target,'按钮相对入场位置有偏移')
  await shot(page,'history-burst')
  await page.locator('#copy').click()
  const replacement = await ids()
  assert.equal(replacement.length,3)
  assert.notDeepEqual(replacement,before)
  await page.mouse.click(...target)
  assert.deepEqual(await ids(),replacement,'旧撤销不能应用于新编辑')
}

async function push(page,event) {
  await page.evaluate(async event => {
    const {island} = await import('./island.mjs')
    if (event.action) event.run = () => { qa.hits.push(event.key) }
    island.push(event)
  },event)
}

async function changingActions(page) {
  const error = {kind:'save',key:'A',text:'甲失败',state:'failure',detail:'甲稿写入受阻',action:'重试'}
  await push(page,error)
  await expectAction(page,'重试')
  const target = await midpoint(page,action)
  await page.mouse.move(...target)
  await page.mouse.down()
  await push(page,{...error,kind:'notice',key:'B',text:'乙失败',detail:'乙稿写入受阻'})
  await expectCaption(page,'乙失败')
  await page.mouse.up()
  assert.deepEqual(await page.evaluate(() => qa.hits),[],'按下后反馈更新，松手应取消操作')
  await page.mouse.click(...await midpoint(page,caption))
  await page.locator(details).filter({hasText:'甲稿写入受阻'}).waitFor()
  await page.keyboard.press('Escape')
  await page.locator(details).waitFor({state:'hidden'})
  assert.ok(await page.evaluate(() => document.activeElement.closest('#island') !== null))
  await push(page,{kind:'save',key:'A',text:'甲成功',state:'success'})
  await push(page,{kind:'export',key:'C',text:'已导出',state:'success'})
  await page.mouse.move(300,300)
  await page.locator('#save').focus()
  await expectCaption(page,'乙失败')
  await page.mouse.click(...await midpoint(page,caption))
  await page.locator(details).filter({hasText:'乙稿写入受阻'}).waitFor()
  assert.doesNotMatch(await page.locator(details).innerText(),/甲稿写入受阻/)
  await page.keyboard.press('Escape')
  await page.locator(action).click()
  assert.deepEqual(await page.evaluate(() => qa.hits),['B'])
  await page.locator(action).focus()
  await page.keyboard.down('Space')
  await push(page,{...error,kind:'notice',key:'D',text:'丁失败',detail:'丁稿写入受阻'})
  await expectCaption(page,'丁失败')
  await page.keyboard.up('Space')
  assert.deepEqual(await page.evaluate(() => qa.hits),['B'],'按住空格时反馈更新，松手不能触发新动作')
  await page.locator(action).press('Space')
  assert.deepEqual(await page.evaluate(() => qa.hits),['B','D'])
}

async function layoutAndMotion(page) {
  const project = '水的几何与频率验证'.repeat(7)
  await page.locator('#save').click()
  await finish(page,{path:project+'.orbp'})
  await page.locator('#name span').filter({hasText:project}).waitFor()
  const reduced = await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches)
  for (const [i,kind] of ['import','export','up','down','submit','result'].entries()) {
    await push(page,{kind,state:'success',key:'item'+i,text:'反馈'+(i+1)})
    if (!reduced) await page.waitForTimeout(95)
  }
  await expectCaption(page,'反馈6')
  await checkBar(page)
  await shot(page,reduced ? 'reduced-narrow' : 'stack-wide')
  await push(page,{kind:'notice',state:'failure',key:'check',text:'待核对',
    detail:'离线演示，核对详情。'.repeat(50),action:'查看'})
  await expectAction(page,'查看')
  if (reduced) {
    assert.equal(await page.locator('#island').evaluate(el => el.getAnimations({subtree:true}).length),0)
  } else {
    await page.setViewportSize(narrow)
  }
  await checkBar(page)
  await page.mouse.click(...await midpoint(page,caption))
  const panel = page.locator(details)
  await panel.waitFor()
  const box = await panel.boundingBox()
  assert.ok(box.x >= 0 && box.y >= 0 && box.x+box.width <= narrow.width && box.y+box.height <= narrow.height)
  assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth))
  await shot(page,reduced ? 'reduced-details' : 'narrow-details')
  await page.keyboard.press('Escape')
  await panel.waitFor({state:'hidden'})
  const [x,y] = await midpoint(page,caption)
  await page.mouse.dblclick(x,y)
  await page.mouse.move(x,y)
  await page.mouse.down()
  await page.mouse.move(x+24,y+8,{steps:4})
  await page.mouse.up()
  await page.keyboard.press('Escape')
  assert.deepEqual(await page.evaluate(() => qa.windowActions.filter(a => /drag|maximize$/.test(a))),[])
  await page.locator('#name').click()
  await page.locator('dialog[open] #projectName').waitFor()
  await page.mouse.click(...await midpoint(page,action))
  assert.deepEqual(await page.evaluate(() => qa.hits),[],'模态框期间不得触发顶栏操作')
  await page.keyboard.press('Escape')
}

async function copyNotice(page) {
  const title='已复制当前几何。新步骤使用默认计算设置，保留电荷与多重度。'
  const $=s=>page.locator(s)
  await $('#importBtn').click()
  await $('#formula').filter({hasText:'3 个原子'}).waitFor()
  await expectDirty(page)
  await $('#copy').click()
  await $('[data-page=build]').click()
  await $('[data-action=copyGeometry]').click()
  await $('#islandActive:not([hidden])').waitFor()
  const read = () => page.evaluate(()=>{
    const label=document.getElementById('islandCaption')
    const ball=document.querySelector('#islandIcon circle')
    return {
      x:Number(label.getAttribute('x')),length:label.getComputedTextLength(),
      title:label.textContent,
      dot:ball && [ball.getAttribute('cx'),ball.getAttribute('cy')],
      head:Number(document.getElementById('islandHeadMark')?.getAttribute('opacity')),
      tail:Number(document.getElementById('islandTailMark')?.getAttribute('opacity'))
    }
  })
  await page.waitForTimeout(410)
  const first=await read()
  await page.waitForTimeout(210)
  const still=await read()
  assert.ok(first.dot && still.dot)
  assert.notDeepEqual(still.dot,first.dot,'普通提示的橙点应沿轨道运动')
  assert.equal(first.title,title)
  assert.equal(first.head,0)
  assert.equal(first.tail,1)
  assert.ok(Math.abs(first.x-still.x)<1,'先停留，再滑动')
  await page.waitForTimeout(1100)
  const during=await read()
  await page.waitForTimeout(180)
  const later=await read()
  assert.ok(later.x<during.x && during.x<first.x)
  assert.notDeepEqual(later.dot,during.dot,'文字仍在滑动时轨道也应继续')
  await page.waitForFunction(()=>document.querySelector('#islandHeadMark')?.getAttribute('opacity')==='1')
  const end=await read()
  assert.equal(end.tail,0)
  assert.ok(end.x+end.length<=152 && end.x+end.length>135)
  await page.waitForTimeout(400)
  assert.equal((await read()).x,end.x)
  assert.ok(await $('#islandActive').isVisible())
  await $('#islandActive').waitFor({state:'hidden',timeout:2500})
}

async function longFeedback(page) {
  const $=s=>page.locator(s)
  const ball=()=>$('#islandIcon circle').first().evaluate(e=>[e.cx.baseVal.value,e.cy.baseVal.value])
  await push(page,{key:'slow',kind:'save',state:'pending',text:'正在保存'})
  await page.waitForTimeout(2100)
  const parked=await ball()
  await page.waitForTimeout(180)
  assert.notDeepEqual(await ball(),parked,'等待回执时不能停在轨道顶端')
  await push(page,{key:'slow',kind:'save',state:'failure',text:'保存失败',action:'重试'})
  await expectAction(page,'重试')
  const message='已删5条，2条未删'
  await push(page,{key:'batch',kind:'erase',state:'failure',caption:message,
    text:'已删 5 条，未删 2 条 · 「隔离任务示例」',action:'查看'})
  await expectCaption(page,message)
  await expectAction(page,'查看')
  await page.waitForTimeout(450)
  assert.equal(await $('#islandTailMark').getAttribute('opacity'),'1')
  const target=await midpoint(page,action)
  await page.waitForFunction(()=>document.querySelector('#islandHeadMark').getAttribute('opacity')==='1')
  await page.waitForTimeout(1250)
  assert.ok(await $('#islandActive').isVisible(),'部分失败在显示完后仍需保留')
  assert.deepEqual(await midpoint(page,action),target)
  assert.ok(await page.evaluate(()=>{
    const end=document.querySelector('#islandCaption').getBoundingClientRect()
    const mark=document.querySelector('#islandHeadMark').getBoundingClientRect()
    const action=document.querySelector('#islandAction').getBoundingClientRect()
    return end.right<=action.left && end.right-mark.right>30
  }))
  await page.mouse.click(...target)
  assert.deepEqual(await page.evaluate(()=>qa.hits),['batch'])
  await page.mouse.move(60,300)
  const text='已取优化末态 · 日志第 32 行。请核对键级。'
  await push(page,{kind:'notice',key:'next',text})
  await expectCaption(page,text)
  await page.waitForTimeout(320)
  assert.equal(await $('#islandHeadMark').getAttribute('opacity'),'0')
  assert.equal(await $('#islandTailMark').getAttribute('opacity'),'1')
  await push(page,{kind:'notice',key:'next',text:'已完成'})
  await expectCaption(page,'已完成')
  assert.equal(await $('#islandTailMark').getAttribute('opacity'),'0')
  await $('#islandBody').click()
  assert.ok((await $(details).innerText()).includes('隔离任务示例'))
  assert.ok(!(await $(details).innerText()).includes('日志第 32 行'))
}

async function stillFeedback(page) {
  const text='已取优化末态 · 日志第 32 行。请核对键级和资源。'
  await push(page,{kind:'notice',key:'test',text})
  await expectCaption(page,text)
  const capture=()=>page.locator('#islandIcon,#islandCaption').evaluateAll(list=>list.map(n=>n.outerHTML))
  const start=await capture()
  await page.waitForTimeout(1450)
  assert.deepEqual(await capture(),start,'减少动态效果时不绕行或滚动')
  await page.locator('#islandBody').click()
  assert.ok((await page.locator(details).innerText()).includes(text))
}

async function run() {
  fs.mkdirSync(shots,{recursive:true})
  const browser = await chromium.launch({headless:true,channel:'msedge',executablePath:process.env.EDGE_PATH,
    args:['--disable-background-networking']})
  console.log(new Date().toISOString(),process.version,'Edge',browser.version(),shots)
  try {
    await session(browser,copyNotice)
    await session(browser,longFeedback,narrow)
    await session(browser,stillFeedback,narrow,true)
    if(process.argv.includes('--caption')) return
    await session(browser,saveTransactions)
    await session(browser,historyBurst)
    await session(browser,changingActions)
    await session(browser,layoutAndMotion,wide)
    await session(browser,layoutAndMotion,narrow,true)
  } finally { await browser.close() }
}
run().catch(e => {console.error(e);process.exitCode=1})
