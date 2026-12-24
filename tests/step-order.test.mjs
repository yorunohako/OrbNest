import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { createProject, addBranches, editStep, prepareStepMove, projectStepIssues } from '../ui/flow.mjs'
import { findSites } from '../ui/molecule.mjs'
import { editMolecule } from '../ui/builder-core.mjs'
import { workspaceProject } from '../ui/workspace-project.mjs'

function water() {
  const mol = editMolecule({atoms:[],bonds:[]},{type:'fragment',fragment:'solvWater',ids:[]})
  const branches = addBranches(workspaceProject(createProject('水',mol)),findSites(mol))
  return editStep(branches,{type:'add',id:branches.activeId})
}
const parent = (project,id,parentId) => editStep(project,{type:'update',id,patch:{parentId}})
const ids = project => project.steps.map(step => step.id)

test('预设水的跨位点预览不换来源，同位点交换显示移动前编号与两处变化，原始数据独立', () => {
  const project = water()
  project.records.push({id:'one',label:'旧记录',source:'合成',branch:'水',active:true})
  const [root,a,follow,b] = project.steps
  project.studio.locks[follow.id] = [follow.mol.atoms[0].id]
  const before = structuredClone(project)
  const plan = prepareStepMove(project,follow.id)
  assert.deepEqual(plan(3).changes,[])
  assert.deepEqual(ids(plan(3).next),[root.id,a.id,b.id,follow.id])
  const {next,changes} = plan(1)
  assert.deepEqual(changes,[
    {name:'2 · '+a.name, before:'1 · 母体', after:'3 · '+follow.name},
    {name:'3 · '+follow.name, before:'2 · '+a.name, after:'1 · 母体'}
  ])
  assert.deepEqual(next,editStep(project,{type:'move',id:follow.id,direction:-1}))
  assert.equal(plan(2).next,project)
  assert.equal(next.records,project.records)
  assert.equal(next.studio,project.studio)
  for (const step of next.steps) {
    assert.equal(step.stable.parentId,step.id)
    assert.equal(step.mol,project.steps.find(source => source.id === step.id).mol)
  }
  assert.deepEqual(project,before)
  for (const to of [-1,.5,4,NaN]) assert.throws(() => plan(to),/移动位置/)
})

test('固定依赖可以指向下面的步骤，拒绝新环但允许直接跨过会成环的位置', () => {
  const initial = water()
  const [root,a,follow] = initial.steps
  const locked = parent(initial,follow.id,a.id)
  const extra = editStep(locked,{type:'add',id:follow.id})
  const project = parent(extra,extra.activeId,root.id)
  const plan = prepareStepMove(project,a.id)
  assert.match(plan(2).conflict,/2 · O1–H2.*3 · O1–H2.*循环依赖/)
  assert.equal(plan(2).next,null)
  assert.throws(() => editStep(project,{type:'move',id:a.id,direction:1}),/循环依赖/)
  const moved = editStep(project,{type:'move',id:a.id,to:3})
  assert.deepEqual(moved,plan(3).next)
  assert.equal(moved.steps[1].parentId,a.id)
  assert.equal(moved.steps[3].parentId,extra.activeId)
  assert.equal(projectStepIssues(moved.steps).size,0)
})

test('既有循环只影响原分支，不以已有问题阻止其他步骤调整', () => {
  const start = water()
  const [,a,follow,b] = start.steps
  const cyclic = parent(start,a.id,follow.id)
  const extra = editStep(cyclic,{type:'add',id:b.id})
  const moved = editStep(extra,{type:'move',id:extra.activeId,to:2})
  assert.deepEqual(new Set(projectStepIssues(moved.steps).keys()),new Set([a.id,follow.id]))
  assert.equal(moved.steps.find(s => s.id === b.id).parentId,extra.activeId)
})

test('排序跳过原子身份不兼容的前项，失配仍由原结构复核指出', () => {
  const project = water()
  const [root,a,follow] = project.steps
  a.mol.atoms[0].element = 'N'
  const moved = editStep(project,{type:'move',id:follow.id,to:3})
  assert.equal(moved.steps[3].parentId,root.id)
  assert.match(projectStepIssues(moved.steps).get(a.id),/原子身份/)
})

// node tests/step-order.test.mjs --browser · 只使用合成项目和离线页面。
async function offlinePage(t) {
  const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright')
  const browser = await chromium.launch({channel:'msedge',headless:true,executablePath:process.env.EDGE_PATH,
    args:['--disable-background-networking']})
  t.after(() => browser.close())
  const page = await browser.newPage({offline:true,viewport:{width:1360,height:840},deviceScaleFactor:1.5,serviceWorkers:'block'})
  const errors = []
  page.on('pageerror',error => errors.push(error.message))
  page.setDefaultTimeout(5000)
  await page.route('**/*',route => {
    const {origin,pathname} = new URL(route.request().url())
    if (origin !== 'http://localhost') return route.abort()
    if (pathname === '/') return route.fulfill({contentType:'text/html',body:
      '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="style.css">' +
      '<link rel="stylesheet" href="studio.css"><link rel="stylesheet" href="step-order.css">' +
      '<button id="prior">之前的焦点</button><div id="work" class="studio-on" style="display:block;width:432px;margin:30px">' +
      '<section id="steps" style="width:205px;height:310px"><div id="stepList"></div></section></div>' +
      '<dialog><form method="dialog"><section></section><button value="">取消</button><button value="ok">确认移动</button></form></dialog>'})
    if (!/^\/[\w-]+\.(?:mjs|css|svg|html)$/.test(pathname)) return route.abort()
    return route.fulfill({path:fileURLToPath(new URL('../ui'+pathname,import.meta.url))})
  })
  return {page,errors}
}

if (process.argv.includes('--browser')) test('拖柄、上下按钮、来源确认、失效回执和横纵边缘滚动（离线 Edge）',async t => {
  const {page,errors} = await offlinePage(t)
  await page.goto('http://localhost/')
  const initial = water()
  initial.steps[1].name += '<img>'
  await page.evaluate(async initial => {
    const {bindStepOrder,reorderButtons} = await import('./step-order.mjs')
    const list = document.querySelector('#stepList'), dialog = document.querySelector('dialog')
    window.state = {project:initial,history:[],notices:[],blocked:false}
    list.addEventListener('pointerdown',event => { state.pointer = event.pointerId })
    list.addEventListener('click',event => {
      const button = event.target.closest('[data-step-id]')
      if (button) state.project = {...state.project,activeId:button.dataset.stepId}
    })
    const order = bindStepOrder(list,{
      getProject:() => state.project, canEdit:() => !state.blocked && !dialog.open,
      notify:text => state.notices.push(text),
      select:id => { state.project = {...state.project,activeId:id}; state.render() },
      confirm(html) {
        dialog.querySelector('section').innerHTML = html
        dialog.showModal()
        return new Promise(resolve => dialog.onclose = () => resolve(dialog.returnValue === 'ok'))
      },
      commit(next,info) {
        state.history.push(state.project)
        state.project = next
        state.info = info
        state.render()
      }
    })
    state.render = () => order.render(state.project.steps.map((s,i) => {
      const active = state.project.activeId === s.id
      return '<div class="step' + (active ? ' active' : '') + '"><button class="entry" data-step-id="' + s.id +
        '"><span class="num">' + (i+1) + '</span><div><b>' + s.name.replaceAll('<','&lt;') + '</b><small>Opt Freq</small></div></button>' +
        (active ? reorderButtons(i,state.project.steps.length) : '') + '<button class="minus">−</button></div>'
    }).join(''))
    state.render()
  },initial)
  const list = page.locator('#stepList')
  const grip = i => list.locator('.step-grip').nth(i)
  const note = page.locator('.step-drop-note')
  const mouse = page.mouse
  const point = async i => {
    const r = await grip(i).boundingBox()
    return [r.x+r.width/2,r.y+r.height/2]
  }
  const drag = async (from,to) => {
    await mouse.move(...await point(from))
    await mouse.down()
    await mouse.move(...to)
  }
  const history = () => page.evaluate(() => state.history.length)
  const active = () => page.evaluate(() => state.project.activeId)
  const [x,y] = await point(1)
  await drag(1,[x,y+4])
  assert.equal(await note.count(),0)
  await mouse.up()
  assert.equal(await active(),initial.steps[1].id)
  await page.locator('#prior').focus()
  await drag(2,await point(1))
  assert.match(await note.innerText(),/第 2 位.*2 处来源/)
  await mouse.up()
  assert.equal(await page.locator('.step-changes > div').count(),2)
  assert.equal(await page.locator('.step-changes img').count(),0)
  await page.getByText('取消',{exact:true}).click()
  await page.waitForFunction(() => document.activeElement.id === 'prior')
  assert.equal(await history(),0)
  assert.equal(await active(),initial.steps[1].id)
  await page.locator('#down').click()
  await page.getByText('确认移动').click()
  await page.waitForFunction(() => state.history.length === 1)
  assert.deepEqual(await page.evaluate(() => state.info),{kind:'down',position:3,count:4,distance:1})
  await page.evaluate(() => { state.project = state.history.pop(); state.render() })
  assert.deepEqual(await page.evaluate(() => state.project),{...initial,activeId:initial.steps[1].id})
  await page.locator('#down').click()
  await page.evaluate(() => { state.project = {...state.project,name:'替换项目'} })
  await page.getByText('确认移动').click()
  await page.waitForFunction(() => state.notices.length)
  assert.equal(await history(),0)
  await drag(2,await point(3))
  assert.match(await note.innerText(),/0 处来源/)
  await mouse.up()
  assert.equal(await history(),1)
  assert.deepEqual(await page.evaluate(() => state.info),{kind:'down',position:4,count:4,distance:1})
  await page.emulateMedia({reducedMotion:'reduce'})
  const many = Array.from({length:12},(_,i) => createProject('水'+i,initial.steps[0].mol).steps[0])
  await page.evaluate(steps => {
    state.project = {...state.project,steps,activeId:steps[0].id}
    state.render()
  },many)
  const rect = await list.boundingBox()
  await drag(0,[x,rect.y+rect.height-4])
  await page.waitForFunction(() => document.querySelector('#stepList').scrollTop > 65)
  await mouse.move(rect.x-4,rect.y+rect.height-4)
  assert.equal(await note.innerText(),'松开取消')
  await mouse.up()
  assert.equal(await list.evaluate(e => e.scrollTop),0)
  await drag(0,await point(2))
  await page.keyboard.press('Escape')
  await mouse.up()
  assert.equal(await note.count(),0)
  const origin = await point(1)
  await drag(1,await point(2))
  await list.evaluate(e => e.releasePointerCapture(state.pointer))
  await mouse.move(...origin)
  await mouse.up()
  assert.equal(await note.count(),0)
  assert.equal(await active(),many[0].id)
  await drag(1,[origin[0]+7,origin[1]])
  await mouse.up()
  assert.equal(await active(),many[0].id)
  await drag(1,await point(2))
  await page.evaluate(() => { state.project = {...state.project,name:'拖动中切换'} })
  await mouse.up()
  assert.equal(await page.evaluate(() => state.project.name),'拖动中切换')
  assert.equal(await history(),1)
  await drag(0,await point(1))
  await page.evaluate(() => { state.blocked = true })
  await mouse.up()
  assert.equal(await history(),1)
  await page.evaluate(() => {
    state.blocked = false
    document.querySelector('#steps').style.width = '410px'
  })
  await page.setViewportSize({width:940,height:620})
  const strip = await list.boundingBox()
  await drag(0,[strip.x+strip.width-3,strip.y+strip.height/2])
  await page.waitForFunction(() => document.querySelector('#stepList').scrollLeft > 250)
  await mouse.up()
  const moved = await page.evaluate(() => state.info)
  assert.equal(moved.kind,'down')
  assert.ok(moved.position >= 3)
  assert.equal(moved.distance,moved.position-1)
  assert.equal(await history(),2)
  assert.deepEqual(errors,[])
})

if (process.argv.includes('--browser')) test('五步工作台整行拖动，与轻点、取消及独立操作区分',async t => {
  const {page,errors} = await offlinePage(t)
  const $ = selector => page.locator(selector)
  const list = $('#stepList'), rows = list.locator('.step'), mouse = page.mouse
  const current = () => page.evaluate(() => window.__workbenchTest.getProject())
  const settled = () => page.waitForFunction(() => !document.querySelector('#stepList').getAnimations({subtree:true}).length)
  await page.goto('http://localhost/index.html?workbenchTest&software')
  await page.waitForFunction(() => document.body.dataset.ready === 'yes')
  await page.evaluate(() => window.__workbenchTest.openPreset('solvWater'))
  for (const selector of ['#allSites','#branch','#confirmBranch','#add','#add']) await $(selector).click()
  await settled()
  const initial = await current()
  assert.equal(initial.steps.length,5)
  const point = async (index,part) => {
    const row = rows.nth(index)
    const box = await (part === 'padding' ? row : row.locator(part === 'dots' ? '.num' : part)).boundingBox()
    const y = part === 'padding' ? 5 : part === 'dots' ? box.height+8 : box.height/2
    return [box.x+box.width/2,box.y+y]
  }
  const start = async (index,part,to) => {
    await mouse.move(...await point(index,part))
    await mouse.down()
    await mouse.move(...to,{steps:4})
  }
  // 最后一支与另一支的后续步骤相互独立，首尾互拖都无需确认。
  for (const [i,part] of ['b','small','padding','.num','dots'].entries()) {
    const from = i%2 ? 0 : 4, to = 4-from
    await start(from,part,await point(to,'.minus'))
    assert.equal(await $('.step-drop-note').textContent({timeout:1000}),'第 '+(to+1)+' 位 · 0 处来源变化',part)
    assert.deepEqual(await current(),initial)
    await mouse.up()
    const moved = await current()
    assert.equal(moved.activeId,initial.steps[from].id)
    const expected = ids(initial)
    expected.splice(to,0,...expected.splice(from,1))
    assert.deepEqual(ids(moved),expected,part)
    await $('#undo').click()
    assert.deepEqual(await current(),initial)
    await settled()
  }
  for (const part of ['b','padding','dots']) {
    const index = part === 'padding' ? 1 : 4
    await mouse.click(...await point(index,part))
    assert.equal((await current()).activeId,initial.steps[index].id)
  }
  const selected = await current()
  await start(1,'small',await point(3,'b'))
  assert.match(await $('.step-drop-note').innerText(),/第 4 位.*来源变化/)
  await mouse.up()
  assert.ok(await $('.step-changes > div').count() > 0)
  await $('#dialog button[value=""]').click()
  assert.deepEqual(await current(),selected)
  await start(1,'b',await point(2,'.minus'))
  await page.keyboard.press('Escape')
  await mouse.move(...await point(1,'b'))
  await mouse.up()
  assert.deepEqual(await current(),selected)
  assert.equal(await $('.step-drop-note,.step-float').count(),0)
  for (const part of ['#up','#down','.minus']) {
    await start(4,part,await point(0,'b'))
    assert.equal(await $('.step-drop-note').count(),0)
    await mouse.up()
    assert.deepEqual(await current(),selected)
  }
  await rows.nth(2).locator('.entry').press('Enter')
  assert.equal((await current()).activeId,initial.steps[2].id)
  await page.emulateMedia({reducedMotion:'reduce'})
  await page.setViewportSize({width:940,height:620})
  await $('button[data-tab=steps]').click()
  await rows.first().locator('.entry').press('Enter')
  const strip = await list.boundingBox()
  const first = await current()
  for (const [from,to] of [[0,4],[4,0]]) {
    const edge = to === 4 ? strip.width-4 : 4
    await start(from,'b',[strip.x+edge,strip.y+strip.height/2])
    await $('.step-drop-note').filter({hasText:'第 '+(to+1)+' 位'}).waitFor()
    await mouse.up()
    assert.equal((await current()).steps[to].id,first.activeId)
  }
  assert.deepEqual(await current(),first)
  assert.deepEqual(errors,[])
})

if (process.argv.includes('--browser')) test('实际工作台从预设水建立分支，跨支、换源、一次撤销、锁定成环与窄屏回归',async t => {
  const {page,errors} = await offlinePage(t)
  const $ = selector => page.locator(selector)
  const current = () => page.evaluate(() => window.__workbenchTest.getProject())
  await page.goto('http://localhost/index.html?workbenchTest&software')
  await page.waitForFunction(() => document.body.dataset.ready === 'yes')
  await page.evaluate(() => window.__workbenchTest.openPreset('solvWater'))
  for (const selector of ['#allSites','#branch','#confirmBranch','#add']) await $(selector).click()
  const initial = await current()
  assert.equal(initial.steps.length,4)
  await $('#down').click()
  assert.equal((await current()).steps[3].id,initial.activeId)
  await $('#undo').click()
  assert.deepEqual(await current(),initial)
  await page.waitForFunction(() => !document.querySelector('#stepList').getAnimations({subtree:true}).length)
  const grip = i => $('#stepList .step-grip').nth(i).boundingBox()
  const a = await grip(2), b = await grip(1)
  await page.mouse.move(a.x+10,a.y+10)
  await page.mouse.down()
  await page.mouse.move(b.x+10,b.y+10,{steps:4})
  assert.match(await $('.step-drop-note').innerText(),/第 2 位.*2 处来源/)
  await page.mouse.up()
  assert.equal(await $('.step-changes > div').count(),2)
  await $('#confirmMove').click()
  await page.waitForFunction(() => document.querySelector('#stepList .active .num').innerText === '2')
  const moved = await current()
  assert.equal(moved.steps[2].parentId,initial.activeId)
  assert.equal(moved.steps[1].parentId,initial.steps[0].id)
  await $('#undo').click()
  assert.deepEqual(await current(),initial)
  await $('#parent').selectOption({label:'固定 · O1–H2'})
  const locked = await current()
  await $('#up').click()
  assert.deepEqual(await current(),locked)
  assert.match(await $('#toast').textContent(),/循环依赖/)
  await page.setViewportSize({width:940,height:620})
  await $('button[data-tab=steps]').click()
  await $('#down').click()
  assert.equal((await current()).steps[3].id,initial.activeId)
  await $('#undo').click()
  assert.deepEqual(await current(),locked)
  assert.deepEqual(errors,[])
})
