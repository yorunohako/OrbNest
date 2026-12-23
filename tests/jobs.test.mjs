import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright')
const ui = new URL('../ui/', import.meta.url)
const capacity = {physical:8, logical:16, cores:7, parallel:4, totalMib:16384, freeMib:10240,
  memoryMib:13926, availableMib:8192}
async function snapshot(el, name) {
  if (process.env.ORBNEST_QUEUE_SNAPSHOTS === '1') {
    await el.screenshot({path:fileURLToPath(new URL('../qa/v4-queue-' + name + '.png', import.meta.url))})
  }
}
let browser
before(async () => {
  browser = await chromium.launch({ headless:true, args:['--disable-background-networking'],
    channel:'msedge', executablePath:process.env.EDGE_PATH })
})
after(() => browser?.close())

// 全部请求由测试路由截获，测试页没有原生桥接或文件系统访问权。
const fixture = `
import { bindJobs } from './jobs.mjs'
import { createProject, editStep } from './flow.mjs'
import { parseGjf } from './gjf.mjs'
const mol = { atoms:[{id:'H1', element:'H', x:0, y:0, z:0}, {id:'H2',element:'H',x:0,y:0,z:0.74}],
  bonds:[{a:'H1',b:'H2',order:1}] }
const p = createProject('模拟 <img src=x>', mol)
window.project = editStep(p, {type:'add', id:p.activeId})
window.calls = []
window.historyJobs = ['running','succeeded','failed'].map((status,i) => ({
  id:'id-' + i, name:'模拟步骤' + i, project:'模拟项目', status, created:1750000000000 + i, message:'进度 ' + i }))
window.env = { available:true, cores:8, exe:'mock.exe', root:'mock-queue' }
const file = (id,text) => ({name:id,path:'test/' + id,text})
const api = {
  status:async () => env, choose:async () => ({ ...env, exe:'chosen.exe' }),
  list:async () => {
    const snapshot = structuredClone(historyJobs)
    if (window.nextList) {
      const deferred = window.nextList
      window.nextList = null
      await deferred
    } else if (window.listIssue) throw Error(window.listIssue)
    return snapshot
  },
  restartPreview:async id => {
    if (window.previewIssue) throw Error(window.previewIssue)
    return {sourceId:id, method:'HF/STO-3G', input:window.restartInput}
  },
  submit:async batch => {
    if (window.fail) throw Error('模拟磁盘不足')
    calls.push(batch)
    await new Promise(resolve => setTimeout(resolve,50))
    if (batch[0].restartFrom) historyJobs.push({...batch[0],id:'restart-id',created:Date.now(),status:'queued'})
    return batch
  },
  cancel:async id => { calls.push('cancel ' + id); historyJobs.find(job => job.id === id).cancelRequested = true },
  remove:async (id,deleteFiles) => {
    calls.push(['remove',id,deleteFiles])
    await window.deferRemove
    if (window.removeIssue) throw Error(window.removeIssue)
    const child=historyJobs.find(row=>[row.after,row.seed,row.restartFrom].includes(id))
    if (child) throw Error('请先删除下游任务「'+child.name+'」 · '+child.id)
    window.historyJobs=historyJobs.filter(row=>row.id!==id)
  },
  removeMany:async (ids,deleteFiles) => {
    calls.push(['removeMany',ids,deleteFiles])
    await window.deferRemove
    if (window.partial) {
      window.historyJobs=historyJobs.filter(row=>row.id!==ids[0])
      throw Error('已删除 1 项，未删除 1 项。回收站不可用。')
    }
    window.historyJobs=historyJobs.filter(row=>!ids.includes(row.id))
  },
  folder:async id => calls.push('folder ' + id),
  input:async id => file(id,'actual'),
  source:async id => { await window.defer; return file(id,window.sources?.[id] || 'source') },
  read:async id => file(id,'<script>text</script>')
}
const root = document.querySelector('main')
window.mockApi = api
if (!location.search) window.__TAURI__ = {core:{invoke(){ throw Error('禁止原生调用') }}}
window.ctrl = bindJobs({ getProject:() => project, getPath:() => null, api,
  notify:text => { window.notice = text }, showJobs:() => ctrl.show(root),
  onLog:(file,job) => calls.push(['log',file.text,job.id]),
  onRecover:(file,job) => calls.push(['recover',file.text,job.id]),
  draftFromSource:file => {
    const parsed = parseGjf(file.text)
    if (parsed.errors.length) throw Error(parsed.errors.join(' · '))
    return {...createProject('copy',parsed.mol || {atoms:[],bonds:[]}).steps[0],raw:file.text,rawEdited:true}
  },
  onBranch:drafts => {
    project = {...project,steps:drafts,activeId:drafts[0].id}
    calls.push(['branch',drafts.map(draft=>draft.recovery.jobId)])
  },
  onDraft:(file,job) => calls.push(['draft',file.text,job.id]) })
window.ready = true
`

async function setup(t, mode = '') {
  const page = await browser.newPage({viewport:{width:940, height:620},reducedMotion:'reduce'})
  const errors = []
  page.setDefaultTimeout(3500)
  page.on('pageerror', e => errors.push(e.message))
  t.after(async () => { await page.close(); assert.deepEqual(errors, []) })
  await page.route('**/*', route => {
    const { origin, pathname } = new URL(route.request().url())
    if (origin !== 'http://localhost' || !/^\/[\w.-]+$/.test(pathname)) return route.abort()
    if (pathname === '/test') return route.fulfill({contentType:'text/html; charset=utf-8',body:
      '<!doctype html><link rel="stylesheet" href="style.css"><link rel="stylesheet" href="jobs.css">' +
      '<main style="height:519px;width:762px"></main><script type="module" src="init.mjs"></script>'})
    if (pathname === '/init.mjs') return route.fulfill({contentType:'application/javascript',body:fixture})
    return route.fulfill({path:fileURLToPath(new URL(pathname.slice(1),ui))})
  })
  await page.goto('http://localhost/test' + mode)
  await page.waitForFunction(() => window.ready)
  await page.context().setOffline(true)
  return {page, $:selector => page.locator(selector), calls:() => page.evaluate(() => window.calls) }
}

test('浏览器只检查，不调用模拟队列。桌面程序不可用时可进入设置', async t => {
  const preview = await setup(t, '?browser')
  await preview.page.evaluate(() => ctrl.check(true))
  assert.match(await preview.$('dialog').innerText(), /不会提交计算/)
  assert.equal(await preview.$('[data-submit],img').count(), 0)
  assert.deepEqual(await preview.calls(), [])
  const {page,$} = await setup(t)
  await page.evaluate(() => { env.available = false; return ctrl.check(false) })
  assert.equal(await $('[data-submit]').count(), 0)
  await $('[data-settings]').click()
  await $('[data-choose]').click()
  assert.match(await $('dialog[open]').innerText(), /chosen.exe/)
})

test('只运行本步，二次确认、返回、提交失败与防重复', async t => {
  const {page,$,calls} = await setup(t)
  await page.evaluate(() => ctrl.check(false))
  assert.equal(await $('article').count(), 1)
  assert.match(await $('dialog').innerText(), /草稿坐标.*2 个原子.*4 核.*4096MB/)
  await $('[data-next]').click()
  assert.match(await $('[data-risk]').innerText(), /占用处理器/)
  await $('[data-back]').click()
  assert.deepEqual(await calls(), [])
  await page.evaluate(() => { window.fail = true })
  await $('[data-next]').click()
  await $('[data-submit]').click()
  assert.match(await $('[role=alert]').innerText(), /磁盘不足/)
  await page.evaluate(() => {
    window.fail = false
    const submit = document.querySelector('[data-submit]')
    submit.click(); submit.click()
  })
  await $('.jobs-center').waitFor()
  const batches = await calls()
  assert.equal(batches.length, 1)
  assert.equal(batches[0].length, 1)
  assert.equal(batches[0][0].stepId, await page.evaluate(() => project.activeId))
  assert.equal(batches[0][0].after, null)
  assert.equal(batches[0][0].seed, null)
})

test('流程可取消选择、核对依赖，独立稳定性只复制对应父项检查点', async t => {
  const {page,$,calls} = await setup(t)
  const projectId = await page.evaluate(async () => {
    project.projectId = crypto.randomUUID()
    await ctrl.check(true)
    return project.projectId
  })
  const pick = $('[data-main]')
  await pick.first().uncheck()
  assert.match(await $('article').last().innerText(), /不等待上游/)
  await pick.last().uncheck()
  assert.ok(await $('[data-next]').isDisabled())
  await pick.first().check()
  await pick.last().check()
  await $('[data-stable]').last().check()
  await $('[data-next]').click()
  assert.equal(await $('[data-confirm] article').count(), 3)
  assert.ok(await $('dialog').evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight))
  await $('[data-submit]').click()
  const [[first, second, stable]] = await calls()
  assert.deepEqual([first.projectId,second.projectId,stable.projectId],[projectId,projectId,projectId])
  assert.equal(second.after, first.key)
  assert.equal(second.seed, null)
  assert.equal(stable.stepId, second.stepId)
  assert.equal(stable.after, second.key)
  assert.equal(stable.seed, second.key)
  assert.equal(stable.seedStepId, second.stepId)
  assert.match(stable.input, /Stable=Opt Geom=AllCheck Guess=Read/)
})

test('历史检查点只可选成功记录，历史来源须显式选择，原文无改写', async t => {
  const {page,$,calls} = await setup(t)
  const raw = '%oldchk=previous.chk\n%chk=next.chk\n# HF/STO-3G Geom=Check Guess=Read\n\ntest\n\n0 1\n\n'
  await page.evaluate(text => {
    project.activeId = project.steps[0].id
    Object.assign(historyJobs[1], {project:project.name, stepId:project.activeId,checkpointReady:true})
    project.steps[0].raw = text
    project.steps[0].mol = {atoms:[],bonds:[]}
    return ctrl.check(false)
  }, raw)
  assert.ok(await $('[data-next]').isDisabled())
  assert.equal(await $('[data-seed] option').count(), 2)
  await $('[data-recent-seed]').click()
  assert.equal(await $('[data-seed]').inputValue(), 'id-1')
  await $('[data-next]').click()
  assert.match(await $('[data-confirm]').innerText(), /模拟步骤1.*seed.chk/)
  await $('[data-submit]').click()
  const [[job]] = await calls()
  assert.equal(job.seed, 'id-1')
  assert.equal(job.seedStepId, await page.evaluate(() => project.activeId))
  assert.equal(job.input, raw)
})

test('同一项目另名保存仍可显式选择原检查点，另存副本不混入历史', async t => {
  const {page,$,calls} = await setup(t)
  const raw = '%chk=c.chk\n# HF/STO-3G Guess=Read\n\ntest\n\n0 1\nH 0 0 0\nH 0 0 0.74\n\n'
  const projectId = await page.evaluate(async text => {
    project.projectId = crypto.randomUUID()
    const old = historyJobs[1]
    Object.assign(old,{project:project.name,projectId:project.projectId,stepId:project.steps[0].id,checkpointReady:true})
    project.name = '首次保存'
    project.steps[1].raw = text
    historyJobs.push({...old,id:'copy',project:project.name,projectId:crypto.randomUUID()})
    historyJobs.push({...old,id:'same-title',project:project.name,projectId:null})
    await ctrl.check(false)
    return project.projectId
  },raw)
  assert.deepEqual(await $('[data-seed] option').evaluateAll(opts=>opts.map(o=>o.value)),['','id-1'])
  assert.ok(await $('[data-next]').isDisabled())
  await $('[data-recent-seed]').click()
  await $('[data-next]').click()
  await $('[data-submit]').click()
  await $('.jobs-center').waitFor()
  const [[job]] = await calls()
  assert.equal(job.project,'首次保存')
  assert.equal(job.projectId,projectId)
  assert.equal(job.seed,'id-1')
  assert.equal(job.legacyProjectName,undefined)
})

test('旧版检查点须匹配迁移原名和指定步骤，注明来源且不提供最近任务快捷选择', async t => {
  const {page,$,calls} = await setup(t)
  const raw = '%chk=c.chk\n# HF/STO-3G Guess=Read\n\ntest\n\n0 1\nH 0 0 0\nH 0 0 0.74\n\n'
  await page.evaluate(text => {
    Object.assign(project,{projectId:crypto.randomUUID(),legacyProjectName:'项目旧名',name:'当前名称'})
    const old = historyJobs[1]
    Object.assign(old,{project:'项目旧名',stepId:project.steps[0].id,checkpointReady:true})
    historyJobs.push({...old,id:'sibling',stepId:'other'}, {...old,id:'new-name',project:project.name})
    project.steps[1].raw = text
    return ctrl.check(false)
  },raw)
  assert.deepEqual(await $('[data-seed] option').evaluateAll(opts=>opts.map(o=>o.value)),['','id-1'])
  assert.equal(await $('[data-recent-seed]').count(),0)
  assert.match(await $('[data-seed] option[value="id-1"]').innerText(),/旧版.*项目旧名/)
  assert.ok(await $('[data-next]').isDisabled())
  await $('[data-seed]').selectOption('id-1')
  await $('[data-next]').click()
  assert.match(await $('[data-confirm]').innerText(),/旧版.*项目旧名/)
  await $('[data-submit]').click()
  await $('.jobs-center').waitFor()
  const [[job]] = await calls()
  assert.equal(job.legacyProjectName,'项目旧名')
  assert.equal(job.project,'当前名称')
  assert.equal(job.projectId,await page.evaluate(()=>project.projectId))
  assert.equal(job.seedStepId,await page.evaluate(()=>project.steps[0].id))
})

test('检查点与依赖分开选择，取消本批来源后须重选。输入冲突阻止提交', async t => {
  const {page,$,calls} = await setup(t)
  await page.evaluate(() => {
    project.steps[1].raw = '%chk=next.chk\n# HF/STO-3G Guess=(Read,Mix)\n\ntest\n\n0 1\nH 0 0 0\nH 0 0 0.74\n\n'
    return ctrl.check(true)
  })
  await $('[data-seed]').selectOption({index:1})
  assert.ok(await $('[data-next]').isEnabled())
  await $('[data-main]').first().uncheck()
  assert.ok(await $('[data-next]').isDisabled())
  await page.keyboard.press('Escape')
  await page.evaluate(() => { project.steps[1].rawConflict = '位点不同'; return ctrl.check(false) })
  assert.match(await $('dialog[open]').innerText(), /位点不同/)
  assert.ok(await $('[data-next]').isDisabled())
  assert.deepEqual(await calls(), [])
})

test('普通单点不显示自动稳定性，核数越界与 Link1 均在提交前拦下', async t => {
  const {page,$,calls} = await setup(t)
  await page.evaluate(() => {
    Object.assign(project.steps[1].settings, {method:'PM6',basis:'',route:'SP'})
    return ctrl.check(false)
  })
  assert.equal(await $('[data-stable]').count(), 0)
  assert.match(await $('dialog[open]').innerText(), /PM6 SP/)
  await page.keyboard.press('Escape')
  await $('dialog.jobs-dialog').waitFor({state:'detached'})
  await page.evaluate(() => { project.steps[1].settings.cores = 9; return ctrl.check(false) })
  assert.match(await $('dialog[open]').innerText(), /超过本机可用的 8 核/)
  assert.ok(await $('[data-next]').isDisabled())
  await page.keyboard.press('Escape')
  await $('dialog.jobs-dialog').waitFor({state:'detached'})
  await page.evaluate(() => {
    project.steps[1].raw = '# HF/STO-3G SP\n\ntest\n\n0 1\nH 0 0 0\nH 0 0 0.74\n\n--Link1--\n# HF\n\n'
    return ctrl.check(false)
  })
  assert.match(await $('dialog[open]').innerText(), /Link1/)
  assert.ok(await $('[data-next]').isDisabled())
  assert.deepEqual(await calls(), [])
})

test('自动分配只传入执行资源，后续保持整链预算，提交时核对指定值', async t => {
  const {page,$,calls} = await setup(t)
  await page.evaluate(cap => {
    env.capacity = cap
    project.name = '氢分子 · 结构与稳定性'
    project.steps[0].autoResources = true
    delete project.steps[1].autoResources
    return ctrl.check(true)
  }, capacity)
  const main = $('article').first(), child = $('article').last()
  assert.equal(await main.locator('[data-mode-choice]').first().inputValue(), 'auto')
  assert.equal(await child.locator('[data-mode-choice]').first().inputValue(), 'manual')
  assert.match(await main.innerText(), /本次运行 7 核 \/ 7104 MB/)
  assert.match(await child.innerText(), /本次运行 4 核 \/ 4096 MB/)
  await $('[data-parallel]').selectOption('2')
  await snapshot($('dialog[open]'), 'selection')
  await $('[data-batch-mode]').selectOption('manual')
  assert.match(await main.innerText(), /本次运行 4 核 \/ 4096 MB/)
  await $('[data-batch-mode]').selectOption('auto')
  await child.locator('[data-stable]').check()
  await child.locator('[data-mode-choice]').first().selectOption('manual')
  assert.equal(await $('[data-batch-mode]').inputValue(), 'mixed')
  await $('[data-next]').click()
  assert.match(await $('[data-confirm]').innerText(), /并行上限 2 项/)
  assert.match(await $('[data-confirm] article').first().innerText(), /原值 4 核 \/ 4096MB[\s\S]*本次运行 7 核 \/ 7104 MB/)
  assert.ok(await $('dialog').evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight))
  await snapshot($('dialog[open]'), 'confirm')
  await $('[data-submit]').click()
  const [[first,second,stable]] = await calls()
  for (const item of [first,second,stable]) {
    assert.equal(item.maxParallel, 2)
    assert.match(item.input, /%nprocshared=4\n%mem=4096MB/)
  }
  assert.deepEqual(first.allocation, {cores:7,memoryBytes:7104 * 1024 ** 2})
  assert.equal(Object.hasOwn(second,'allocation'), false)
  assert.deepEqual(stable.allocation, first.allocation)
})

test('手动越界可以改为自动，原始 GJF 逐字保留，临时内存不足有提示', async t => {
  const {page,$,calls} = await setup(t)
  const raw = '%nprocshared=20\r\n%mem=100MW\r\n# HF/STO-3G SP\r\n\r\ntest\r\n\r\n0 1\r\nH 0 0 0\r\nH 0 0 0.74\r\n\r\n'
  await page.evaluate(({cap,raw}) => {
    env.capacity = {...cap, availableMib:100}
    Object.assign(project.steps[1], {raw,autoResources:false})
    return ctrl.check(false)
  }, {cap:capacity,raw})
  assert.ok(await $('[data-next]').isDisabled())
  assert.match(await $('[role=alert]').innerText(), /逻辑处理器/)
  await $('[data-mode-choice]').first().selectOption('auto')
  assert.ok(await $('[data-next]').isEnabled())
  assert.match(await $('article').first().innerText(), /512 MB.*排队等待/)
  await $('[data-next]').click()
  await $('[data-submit]').click()
  const [[job]] = await calls()
  assert.equal(job.input, raw)
  assert.equal(job.allocation.memoryBytes, 512 * 1024 ** 2)
})

test('批量手动 4 核预设不改写原文，独立草稿才会并行，确认页显示真实目录', async t => {
  const {page,$,calls} = await setup(t)
  const root = 'X:\\mock-app\\Data\\runs'
  await page.evaluate(({cap,root}) => {
    env.capacity = {...cap, availableMib:1536}
    env.root = root
    return ctrl.check(true)
  },{cap:capacity,root})
  assert.match(await $('.jobs-budget').innerText(), /全手动 8 核.*含自动 7 核/)
  await $('[data-batch-mode]').selectOption('four')
  await $('[data-parallel]').selectOption('2')
  assert.equal(await $('[data-independent]').isChecked(),false)
  assert.match(await $('.jobs-total').innerText(), /并行 1 项/)
  await $('[data-independent]').check()
  assert.match(await $('.jobs-total').innerText(), /并行 2 项/)
  await $('[data-next]').click()
  assert.ok((await $('[data-confirm]').innerText()).includes(root))
  assert.equal(await $('[data-confirm] article').filter({hasText:/手动预设.*4 核 \/ 512 MB/}).count(),2)
  assert.match(await $('[data-confirm]').innerText(), /不等待结构来源/)
  await $('[data-submit]').click()
  const [batch] = await calls()
  assert.equal(batch.length,2)
  for (const item of batch) {
    assert.match(item.input, /%mem=4096MB/)
    assert.equal(item.after, null)
    assert.equal(item.seed, null)
    assert.equal(item.maxParallel,2)
    assert.equal(Object.hasOwn(item,'allocation'),false)
    assert.deepEqual(item.manualAllocation, {cores:4,memoryBytes:536870912})
  }
})

test('草稿独立运行保留稳定性和读取检查点的依赖', async t => {
  const {page,$,calls} = await setup(t)
  await page.evaluate(cap => {
    env.capacity = cap
    const step = structuredClone(project.steps[1])
    step.id = 'third'
    step.stable.parentId = step.id
    step.autoResources = false
    step.raw = '%chk=next.chk\n# HF/STO-3G Guess=Read\n\ntest\n\n0 1\nH 0 0 0\nH 0 0 0.74\n\n'
    project.steps.push(step)
    return ctrl.check(true)
  },capacity)
  await $('[data-stable]').first().check()
  await $('[data-independent]').check()
  assert.ok(await $('[data-next]').isDisabled())
  await $('[data-seed]').selectOption({index:1})
  await $('[data-next]').click()
  await $('[data-submit]').click()
  const [[main,stable,plain,checkpoint]] = await calls()
  assert.equal(plain.after, null)
  for (const dependent of [stable,checkpoint]) {
    assert.equal(dependent.after, main.key)
    assert.equal(dependent.seed, main.key)
  }
})

test('刚性扫描按 Z 矩阵展示，内置 NBORead 保留单行附加段', async t => {
  const {page,$,calls} = await setup(t)
  const scan = '# HF/STO-3G Scan\n\nfixture\n\n0 1\nH\nH 1 R1\n\nR1 0.74 5 0.01\n\n'
  const nbo = '# HF/STO-3G Pop=NBORead\n\nfixture\n\n0 1\nH 0.0 0.0 0.0\nH 0.0 0.0 0.74\n\n $NBO BNDIDX $END\n\n'
  await page.evaluate(({cap,scan,nbo}) => {
    env.capacity = cap
    Object.assign(project.steps[0], {raw:scan, mol:{atoms:[],bonds:[]},autoResources:false})
    Object.assign(project.steps[1], {parentId:null,originId:null,raw:nbo,autoResources:false})
    return ctrl.check(true)
  }, {cap:capacity,scan,nbo})
  assert.match(await $('dialog[open]').innerText(), /刚性扫描 · Z 矩阵/)
  assert.ok(await $('[data-next]').isEnabled())
  await $('[data-batch-mode]').selectOption('auto')
  assert.match(await $('.jobs-total').innerText(), /并行 2 项/)
  await $('[data-parallel]').selectOption('1')
  assert.match(await $('.jobs-total').innerText(), /并行 1 项/)
  await $('[data-next]').click()
  await $('[data-submit]').click()
  const [[first,second]] = await calls()
  assert.equal(first.input, scan)
  assert.equal(second.input, nbo)
  assert.equal(second.maxParallel, 1)
  assert.equal(second.allocation.cores, capacity.cores)
})

test('手编 NBORead 外部文件选项不能通过提交检查', async t => {
  const {page,$,calls} = await setup(t)
  await page.evaluate(() => {
    project.steps[1].raw = '# HF/STO-3G Pop=NBORead\n\nfixture\n\n0 1\nH 0 0 0\nH 0 0 0.74\n\n $NBO FILE=x $END\n\n'
    return ctrl.check(false)
  })
  assert.match(await $('dialog[open]').innerText(), /NBORead/)
  assert.ok(await $('[data-next]').isDisabled())
  assert.deepEqual(await calls(), [])
})

test('队列容量、资源计划与等待原因按当前作业显示，刷新保留焦点', async t => {
  const {page,$} = await setup(t)
  await page.evaluate(cap => {
    env.capacity = cap
    project.name = '氢分子 · 结构与稳定性'
    const resources = { cores:3, memoryBytes:3840 * 1024 ** 2 }
    Object.assign(historyJobs[0], { name:'频率计算', resources, allocation:resources, maxParallel:2,
      status:'queued', message:'等待空闲内存，至少需要 4096 MB' })
    return ctrl.show(document.querySelector('main'))
  },capacity)
  const row = $('.jobs-list button').filter({hasText:'频率计算'})
  await row.focus()
  await page.evaluate(() => ctrl.show(document.querySelector('main')))
  assert.ok(await row.evaluate(el => document.activeElement === el))
  assert.match(await $('.jobs-capacity summary').innerText(), /7 核.*8192.*13926 MB.*4 项/)
  assert.match(await $('.jobs-inspector').innerText(), /自动分配 · 3 核 \/ 3840 MB/)
  assert.match(await $('.jobs-inspector [data-message]').innerText(), /等待原因.*空闲内存/)
  await snapshot($('.jobs-center'), 'center')
  await $('.jobs-capacity summary').click()
  assert.match(await $('.jobs-capacity p').innerText(), /8 个物理核.*16 个逻辑处理器/)
  assert.ok(await $('.jobs-center').evaluate(el => el.scrollWidth <= el.clientWidth))
})

test('重新生成草稿时若已切换项目，原请求不可写入新项目', async t => {
  const {page,$,calls} = await setup(t)
  await page.evaluate(() => {
    window.defer = new Promise(resolve => { window.finish = resolve })
    return ctrl.show(document.querySelector('main'))
  })
  await $('.jobs-list button').filter({hasText:'模拟步骤2'}).click()
  await $('[data-draft]').click()
  await page.evaluate(() => { window.project = structuredClone(project); finish() })
  await page.waitForFunction(() => window.notice?.includes('项目已更改'))
  assert.deepEqual(await calls(), [])
})

test('失败和中断任务仅从日志末态新建草稿，区分当前作业与旧版保留目录', async t => {
  const {page,$,calls} = await setup(t)
  const root = 'X:\\mock-app\\Data\\runs', legacyRoot = 'C:\\mock-old\\runs'
  await page.evaluate(({root,legacyRoot,capacity}) => {
    Object.assign(env,{root,legacyRoot,capacity})
    const resources = {cores:4,memoryBytes:536870912}
    Object.assign(historyJobs[2],{resources,manualAllocation:resources})
    historyJobs[0].status = 'interrupted'
    return ctrl.show(document.querySelector('main'))
  },{root,legacyRoot,capacity})
  assert.ok((await $('[data-root]').innerText()).includes(root))
  assert.ok((await $('[data-legacy]').innerText()).includes(legacyRoot))
  assert.match(await $('[data-legacy]').innerText(), /当前队列不包含/)
  const rows = $('.jobs-list button')
  await rows.filter({hasText:'模拟步骤1'}).click()
  assert.equal(await $('[data-recover]').isVisible(),false)
  await rows.filter({hasText:'模拟步骤2'}).click()
  assert.ok((await $('.jobs-inspector').innerText()).includes(root + '\\id-2'))
  assert.match(await $('.jobs-inspector').innerText(), /手动预设 · 4 核 \/ 512 MB/)
  await $('[data-recover]').click()
  await rows.filter({hasText:'模拟步骤0'}).click()
  await $('[data-recover]').click()
  assert.deepEqual(await calls(), [['recover','<script>text</script>','id-2'],['recover','<script>text</script>','id-0']])
  await $('[data-config]').click()
  await $('dialog[open]').filter({hasText:'发现旧版任务目录'}).waitFor()
  assert.ok((await $('dialog[open]').innerText()).includes(legacyRoot))
})

test('任务状态更新保留焦点，查看日志和实际输入不导入，取消需确认，失败只重建草稿', async t => {
  const {page,$,calls} = await setup(t)
  await page.evaluate(() => ctrl.show(document.querySelector('main')))
  const rows = $('.jobs-list button')
  const running = rows.filter({hasText:'模拟步骤0'})
  await running.focus()
  await page.evaluate(() => { historyJobs[0].message = '新进度'; return ctrl.show(document.querySelector('main')) })
  assert.equal(await running.evaluate(el => document.activeElement === el), true)
  assert.equal(await $('[data-message]').innerText(), '新进度')
  assert.ok(await $('.jobs-center').evaluate(el => el.scrollWidth <= el.clientWidth))
  await $('[data-log]').click()
  assert.equal(await $('dialog pre').textContent(), '<script>text</script>')
  await page.keyboard.press('Escape')
  await $('[data-input]').click()
  assert.equal(await $('dialog pre').textContent(), 'actual')
  await page.keyboard.press('Escape')
  await $('[data-cancel]').click()
  await page.keyboard.press('Escape')
  assert.deepEqual(await calls(), [])
  await $('[data-cancel]').click()
  assert.match(await $('dialog[open]').innerText(),/任务编号 · id-0/)
  await $('[data-stop]').click()
  assert.equal(await $('[data-cancel]').isDisabled(), true)
  await rows.filter({hasText:'模拟步骤1'}).click()
  await $('[data-folder]').click()
  await $('[data-import]').click()
  await rows.filter({hasText:'模拟步骤2'}).click()
  await $('[data-draft]').click()
  assert.deepEqual(await calls(), ['cancel id-0','folder id-1',['log','<script>text</script>','id-1'],['draft','source','id-2']])
  await page.evaluate(() => ctrl.hide())
})

test('长日志查看只取预览，滚到底部仍显示原文件大小，导入和恢复读取原文', async t => {
  const {page,$,calls} = await setup(t)
  const note = '【仅预览末尾 1 MB，原日志 72 MB（75497472 字节）】'
  await page.evaluate(header => {
    mockApi.preview = async id => ({path:'mock/'+id,text:header+'\n'+'内容\n'.repeat(1000)+'结尾'})
    return ctrl.show(document.querySelector('main'))
  },note)
  await $('[data-log]').click()
  assert.match(await $('dialog pre').textContent(),/结尾$/)
  assert.ok(await $('dialog pre').evaluate(el=>el.scrollTop>0))
  assert.ok(await $('dialog').getByText(note,{exact:true}).isVisible())
  await page.keyboard.press('Escape')
  await $('.jobs-list button').filter({hasText:'模拟步骤2'}).click()
  await $('[data-recover]').click()
  await $('.jobs-list button').filter({hasText:'模拟步骤1'}).click()
  await $('[data-import]').click()
  assert.deepEqual(await calls(),[['recover','<script>text</script>','id-2'],['log','<script>text</script>','id-1']])
})

test('逐项解除等待仍按本步原始坐标提交，检查点失效和其他分支不可选', async t => {
  const {page,$,calls} = await setup(t)
  const raw = '# HF/STO-3G SP\n\nsecond\n\n0 1\nH 0 0 0\nH 0 0 0.74\n\n'
  await page.evaluate(text => {project.steps[1].raw=text; return ctrl.check(true)},raw)
  assert.match(await $('[data-order]').last().innerText(),/仅排顺序.*不读取上游文件/)
  await $('[data-wait]').uncheck()
  await $('[data-next]').click()
  await $('[data-submit]').click()
  await $('.jobs-center').waitFor()
  const [[,second]] = await calls()
  assert.equal(second.after,null)
  assert.equal(second.seed,null)
  assert.equal(second.input,raw)
  await page.evaluate(() => {
    const old = historyJobs[1]
    Object.assign(old,{project:project.name,stepId:project.steps[0].id,checkpointReady:false,checkpointIssue:'未收敛'})
    historyJobs.push({...old,id:'wrong',stepId:'sibling',checkpointReady:true,checkpointIssue:null})
    project.steps[1].raw = '%chk=c.chk\n# HF/STO-3G Guess=Read\n\ntest\n\n0 1\nH 0 0 0\nH 0 0 0.74\n\n'
    return ctrl.check(false)
  })
  assert.equal(await $('[data-seed] option[value="wrong"]').count(),0)
  const unverified = $('[data-seed] option[value="id-1"]')
  assert.deepEqual(await unverified.evaluate(o=>[o.disabled,o.matches(':disabled'),o.selected]),[true,true,false])
  assert.match(await unverified.innerText(),/未收敛/)
  assert.ok(await $('[data-next]').isDisabled())
  // 即使调用方绕开原生下拉框设置当前值，提交预检也必须重新核验。
  await $('[data-seed]').evaluate(el=>{el.value='id-1';el.dispatchEvent(new Event('change',{bubbles:true}))})
  assert.ok(await $('[data-next]').isDisabled())
  assert.equal((await calls()).length,1)
})

test('复制受阻分支需确认，重提需重新指定检查点，保留顺序和归档输入', async t => {
  const {page,$,calls} = await setup(t)
  const first = '# HF/STO-3G SP\n\nHe\n\n0 1\nHe 0 0 0\n\n'
  const second = '%oldchk=p.chk\n%chk=c.chk\n# HF/STO-3G Geom=AllCheck Guess=Read\n\n'
  const before = await page.evaluate(({first,second}) => {
    window.sources = {'id-2':first,blocked:second}
    historyJobs[0].status = 'succeeded'
    Object.assign(historyJobs[2],{stepId:'original',project:project.name})
    historyJobs.push({id:'blocked',name:'受阻下游',project:project.name,stepId:'next',after:'id-2',seed:'id-2',
      status:'blocked',created:1750000000003,message:'前置作业失败'})
    ctrl.show(document.querySelector('main'))
    return structuredClone(historyJobs)
  },{first,second})
  await $('.jobs-list button').filter({hasText:'受阻下游'}).click()
  assert.match(await $('[data-message]').innerText(),/受阻.*前置作业失败/)
  await $('.jobs-list button').filter({hasText:'模拟步骤2'}).click()
  await $('[data-branch]').click()
  await page.keyboard.press('Escape')
  assert.deepEqual(await calls(),[])
  await $('[data-branch]').click()
  await page.evaluate(() => {
    const copy=document.querySelector('dialog[open] [data-copy-branch]')
    copy.click(); copy.click()
  })
  await $('dialog[open]').waitFor({state:'hidden'})
  assert.deepEqual(await calls(),[['branch',['id-2','blocked']]])
  assert.deepEqual(await page.evaluate(()=>historyJobs),before)
  await page.evaluate(()=>ctrl.check(true))
  assert.ok(await $('[data-next]').isDisabled())
  await $('[data-seed]').selectOption('step-1')
  await $('[data-next]').click()
  await $('[data-submit]').click()
  const [, [root,child]] = await calls()
  assert.equal(root.input,first)
  assert.equal(child.input,second)
  assert.equal(child.after,root.key)
  assert.equal(child.seed,root.key)
  assert.equal(child.seedStepId,root.stepId)
  assert.notEqual(root.stepId,'original')
})

test('Opt 重启只取核验后的实验预览，取消、失效和双击不会重复提交',async t=>{
  const {page,$,calls} = await setup(t)
  const input = '%nprocshared=1\n%mem=512MB\n%chk=state.chk\n#p HF/STO-3G Opt=Restart\n\n'
  await page.evaluate(text=>{
    historyJobs[0].status='succeeded'
    Object.assign(historyJobs[2],{stepId:'opt',status:'cancelled',started:1750000000002,restartable:true})
    window.restartInput=text
    window.previewIssue='检查点已被修改'
    return ctrl.show(document.querySelector('main'))
  },input)
  await $('[data-restart]').click()
  await $('dialog[open] [role=alert]').filter({hasText:'检查点已被修改'}).waitFor()
  assert.ok(await $('[data-submit-restart]').isDisabled())
  assert.match(await $('dialog[open]').innerText(),/日志末态/)
  await page.keyboard.press('Escape')
  await page.evaluate(()=>{window.previewIssue=''})
  await $('[data-restart]').click()
  assert.match(await $('dialog[open]').innerText(),/实验/)
  assert.equal(await $('dialog[open] pre').textContent(),input)
  assert.ok(await $('[data-submit-restart]').isDisabled())
  await page.keyboard.press('Escape')
  assert.deepEqual(await calls(),[])
  await $('[data-restart]').click()
  await $('[data-reviewed]').check()
  await page.evaluate(()=>{
    const submit=document.querySelector('dialog[open] [data-submit-restart]')
    submit.click();submit.click()
  })
  await $('dialog[open]').waitFor({state:'hidden'})
  await $('[data-restart]').waitFor({state:'hidden'})
  const batches=await calls()
  assert.equal(batches.length,1)
  assert.equal(batches[0].length,1)
  assert.equal(batches[0][0].restartFrom,'id-2')
  assert.equal(batches[0][0].input,input)
  assert.equal(await page.evaluate(()=>historyJobs[2].status),'cancelled')
})

test('同名任务按编号确认。默认仅删除记录，取消和重新打开不沿用回收选项',async t=>{
  const {page,$,calls}=await setup(t)
  const project = await page.evaluate(()=>{
    env.root='X:\\OrbNest\\Data\\runs\\'
    window.historyJobs=historyJobs.slice(1).map(row=>({...row,name:'乙醇 · 几何优化',project:'乙醇构象对照'}))
    return ctrl.show(document.querySelector('main')).then(()=>structuredClone(window.project))
  })
  const dialog=$('dialog[open]')
  const open=$('[data-remove]')
  const option=dialog.locator('[data-delete-files]')
  const confirm=dialog.locator('[data-confirm-remove]')
  await open.click()
  assert.match(await dialog.innerText(),/乙醇 · 几何优化[\s\S]*id-2/)
  assert.equal(await option.isChecked(),false)
  assert.equal(await dialog.locator('[data-close]').innerText(),'取消')
  assert.equal(await dialog.locator('[data-close]').evaluate(button=>button===document.activeElement),true)
  assert.equal(await confirm.innerText(),'删除记录')
  assert.match(await dialog.innerText(),/保留.*计算文件/)
  assert.equal(await dialog.locator('[data-remove-path]').isVisible(),false)
  await snapshot(dialog,'remove-record')
  await page.keyboard.press('Shift+Tab')
  assert.equal(await option.evaluate(input=>input===document.activeElement),true)
  await page.keyboard.press('Space')
  assert.equal(await dialog.locator('[data-remove-path]').innerText(),'X:\\OrbNest\\Data\\runs\\id-2')
  assert.match(await dialog.innerText(),/移至回收站[\s\S]*\.orbp.*外部原件/)
  assert.match(await dialog.innerText(),/日志引用可能失效/)
  assert.match(await confirm.innerText(),/移至回收站/)
  await snapshot(dialog,'remove-files')
  await page.keyboard.press('Escape')
  await open.click()
  assert.equal(await option.isChecked(),false)
  await dialog.locator('[data-close]').click()
  assert.deepEqual(await calls(),[])
  await open.click()
  await confirm.click()
  await dialog.waitFor({state:'hidden'})
  assert.deepEqual(await calls(),[['remove','id-2',false]])
  assert.equal(await $('.jobs-list button').count(),1)
  assert.match(await $('.jobs-inspector dl').innerText(),/id-1/)
  assert.doesNotMatch(await $('.jobs-inspector dl').innerText(),/id-2/)
  assert.deepEqual(await page.evaluate(()=>window.project),project)
})

test('回收失败保留原任务，再确认只调用一次，删除最后一条后清空旧选区',async t=>{
  const {page,$,calls}=await setup(t)
  await page.evaluate(()=>{
    env.root='X:\\模拟目录\\Data\\runs'
    window.historyJobs=[{...historyJobs[1],name:'优化 <img src=x>',status:'interrupted'}]
    window.removeIssue='系统回收站不可用'
    return ctrl.show(document.querySelector('main'))
  })
  await $('[data-remove]').click()
  assert.equal(await $('dialog[open] img').count(),0)
  assert.match(await $('dialog[open]').innerText(),/优化 <img src=x>/)
  await $('[data-delete-files]').check()
  await $('[data-confirm-remove]').click()
  await $('dialog[open] [role=alert]').filter({hasText:'系统回收站不可用'}).waitFor()
  assert.equal(await $('.jobs-list button').count(),1)
  assert.match(await $('.jobs-inspector dl').innerText(),/id-1/)
  assert.ok(await $('[data-delete-files]').isChecked())
  await page.evaluate(()=>{
    window.removeIssue=''
    window.deferRemove=new Promise(resolve=>{window.finishRemove=resolve})
    const submit=document.querySelector('[data-confirm-remove]')
    submit.click();submit.click()
  })
  assert.ok(await $('[data-confirm-remove]').isDisabled())
  await page.keyboard.press('Escape')
  assert.equal(await $('dialog[open]').count(),1)
  await page.evaluate(()=>finishRemove())
  await $('.jobs-empty').waitFor()
  assert.deepEqual(await calls(),[['remove','id-1',true],['remove','id-1',true]])
  assert.equal(await $('.jobs-list [aria-current]').count(),0)
  assert.equal(await $('.jobs-inspector dl').textContent(),'')
  assert.equal(await $('.jobs-inspector [data-name]').textContent(),'')
  assert.match(await $('[data-count]').innerText(),/0 项/)
  assert.equal(await $('[data-reload]').evaluate(button=>button===document.activeElement),true)
})

test('排队或运行必须先取消，受阻依赖在删除前提示，删除下游后可再操作',async t=>{
  const {page,$,calls}=await setup(t)
  await page.evaluate(()=>{
    historyJobs[1].status='queued'
    historyJobs[2].status='cancelled'
    historyJobs.push({id:'child',name:'下游频率',project:'模拟项目',status:'blocked',after:'id-2',created:1750000000100})
    return ctrl.show(document.querySelector('main'))
  })
  const rows=$('.jobs-list button')
  for (const name of ['模拟步骤0','模拟步骤1']) {
    await rows.filter({hasText:name}).click()
    assert.equal(await $('[data-remove]').isDisabled(),true)
    assert.match(await $('[data-remove-hint]').innerText(),/先取消/)
  }
  assert.deepEqual(await calls(),[])
  await rows.filter({hasText:'模拟步骤2'}).click()
  assert.equal(await $('[data-remove]').isDisabled(),true)
  assert.match(await $('[data-remove-hint]').innerText(),/多选.*下游频率.*child/)
  assert.deepEqual(await calls(),[])
  assert.equal(await rows.count(),4)
  await rows.filter({hasText:'下游频率'}).click()
  await $('[data-remove]').click()
  await $('[data-confirm-remove]').click()
  await $('dialog[open]').waitFor({state:'hidden'})
  await rows.filter({hasText:'模拟步骤2'}).click()
  await $('[data-remove]').click()
  await $('[data-confirm-remove]').click()
  await $('dialog[open]').waitFor({state:'hidden'})
  assert.deepEqual(await calls(),[['remove','child',false],['remove','id-2',false]])
  assert.equal(await rows.count(),2)
})

test('删除成功后晚到的旧轮询不能恢复已删记录，刷新失败也不撤销本地更新',async t=>{
  const {page,$,calls}=await setup(t)
  await page.evaluate(()=>{
    historyJobs[0].status='cancelled'
    historyJobs[2].status='succeeded'
    return ctrl.show(document.querySelector('main'))
  })
  await page.evaluate(()=>{
    window.nextList=new Promise(resolve=>{window.finishList=resolve})
    window.pending=ctrl.show(document.querySelector('main'))
    window.listIssue='暂时无法刷新'
  })
  await $('[data-remove]').click()
  await $('[data-confirm-remove]').click()
  await $('.jobs-center [role=alert]').filter({hasText:'暂时无法刷新'}).waitFor()
  await page.evaluate(async()=>{finishList();await pending})
  assert.deepEqual(await calls(),[['remove','id-2',false]])
  assert.equal(await $('.jobs-list button').count(),2)
  assert.equal(await $('.jobs-list button').filter({hasText:'模拟步骤2'}).count(),0)
  assert.match(await $('.jobs-inspector dl').innerText(),/id-1/)
})

test('确认前目标目录或当前作业变动时不能误删。没有可核对的目录时禁用文件选项',async t=>{
  const {page,$,calls}=await setup(t)
  await page.evaluate(()=>{
    env.root='X:\\mock\\runs'
    historyJobs[0].status='cancelled'
    return ctrl.show(document.querySelector('main'))
  })
  await $('[data-remove]').click()
  await $('[data-delete-files]').check()
  await page.evaluate(()=>{env.root='';return ctrl.show(document.querySelector('main'))})
  await $('[data-confirm-remove]').click()
  assert.match(await $('dialog[open] [role=alert]').innerText(),/重新核对/)
  await page.keyboard.press('Escape')
  await $('[data-remove]').click()
  assert.ok(await $('dialog[open] [data-delete-files]').isDisabled())
  await page.evaluate(()=>{historyJobs.pop();return ctrl.show(document.querySelector('main'))})
  await $('dialog[open] [data-confirm-remove]').click()
  assert.match(await $('dialog[open] [role=alert]').innerText(),/重新核对/)
  assert.deepEqual(await calls(),[])
})

test('列表上方可多选。等待下游时不代选，取消后保留选择，依赖整批一次提交',async t=>{
  const {page,$,calls}=await setup(t)
  await page.evaluate(()=>{
    historyJobs[1].seed='id-2'
    historyJobs[1].after='id-2'
    return ctrl.show(document.querySelector('main'))
  })
  const remove=$('[data-remove]'), enter=$('[data-multi]'), chosen=$('.jobs-list [aria-checked=true]')
  assert.equal(await $('.jobs-inspector [data-remove]').count(),0)
  assert.ok(await $('.jobs-toolbar [data-remove]').isVisible())
  await enter.click()
  assert.equal(await chosen.count(),0)
  assert.ok(await remove.isDisabled())
  const rows=page.getByRole('checkbox')
  assert.equal(await rows.count(),3)
  assert.ok(await rows.last().isDisabled())
  await rows.first().focus()
  await page.keyboard.press('Space')
  assert.ok(await remove.isDisabled())
  assert.equal(await chosen.count(),1)
  assert.match(await $('[data-remove-hint]').innerText(),/模拟步骤1/)
  await rows.nth(1).click()
  await page.evaluate(()=>ctrl.show(document.querySelector('main')))
  assert.equal(await chosen.count(),2)
  assert.ok(await remove.isEnabled())
  await remove.click()
  const dialog=$('dialog[open]')
  assert.match(await dialog.innerText(),/2 条[\s\S]*id-2[\s\S]*id-1/)
  assert.doesNotMatch(await dialog.innerText(),/id-0/)
  await $('[data-delete-files]').check()
  assert.match(await $('[data-remove-path]').innerText(),/id-2[\s\S]*id-1/)
  await page.keyboard.press('Escape')
  assert.equal(await chosen.count(),2)
  await remove.click()
  assert.ok(!await dialog.locator('[data-delete-files]').isChecked())
  await dialog.locator('[data-confirm-remove]').click()
  await dialog.waitFor({state:'hidden'})
  assert.deepEqual(await calls(),[['removeMany',['id-2','id-1'],false]])
  assert.equal(await $('.jobs-list button').count(),1)
  assert.ok(await remove.isDisabled())
  assert.equal(await enter.innerText(),'多选')
})

test('全选只含可删除项。部分回收成功刷新剩余记录，须重新确认',async t=>{
  const {page,$,calls}=await setup(t)
  await page.evaluate(()=>{
    window.partial=true
    historyJobs.push({id:'p',status:'succeeded',name:'供运行使用',project:'模拟项目',created:1})
    historyJobs[0].seed='p'
    return ctrl.show(document.querySelector('main'))
  })
  const chosen=$('.jobs-list [aria-checked=true]')
  await $('[data-multi]').click()
  await $('[data-select-all]').click()
  assert.equal(await chosen.count(),2)
  assert.equal(await $('.jobs-list button:disabled').count(),2)
  await $('[data-select-all]').click()
  assert.equal(await chosen.count(),0)
  await page.keyboard.press('Control+a')
  assert.equal(await chosen.count(),2)
  await $('[data-remove]').click()
  await $('[data-delete-files]').check()
  await page.evaluate(()=>{ const s=document.querySelector('[data-confirm-remove]');s.click();s.click() })
  await $('dialog[open] [role=alert]').filter({hasText:'已删除 1 项，未删除 1 项'}).waitFor()
  assert.ok(await $('[data-confirm-remove]').isDisabled())
  await $('dialog[open] [data-close]').click()
  assert.deepEqual(await calls(),[['removeMany',['id-2','id-1'],true]])
  assert.equal(await $('.jobs-list button').count(),3)
  assert.equal(await chosen.count(),1)
  await page.keyboard.press('Escape')
  assert.equal(await $('[data-multi]').innerText(),'多选')
  assert.equal(await chosen.count(),0)
})

test('批量删除确认期间选中任务状态或路径变化时停止，刷新失败时不接受新的删除操作',async t=>{
  const {page,$,calls}=await setup(t)
  await page.evaluate(()=>ctrl.show(document.querySelector('main')))
  await $('[data-multi]').click()
  await $('[data-select-all]').click()
  await $('[data-remove]').click()
  await page.evaluate(()=>{historyJobs[1].status='running';return ctrl.show(document.querySelector('main'))})
  await $('[data-confirm-remove]').click()
  assert.match(await $('dialog[open] [role=alert]').innerText(),/重新核对/)
  await page.keyboard.press('Escape')
  await page.evaluate(()=>{window.listIssue='模拟刷新失败';return ctrl.show(document.querySelector('main'))})
  assert.ok(await $('[data-remove]').isDisabled())
  assert.deepEqual(await calls(),[])
})

test('小窗口全选后轮询新增记录不扩大删除范围，取消多选可继续单删',async t=>{
  const {page,$,calls}=await setup(t)
  await page.evaluate(()=>{
    const root=document.querySelector('main')
    root.style.width='640px'
    historyJobs[2].project='另一项目'
    return ctrl.show(root)
  })
  await $('[data-multi]').click()
  await $('[data-select-all]').click()
  assert.ok(await $('.jobs-toolbar').evaluate(bar=>bar.scrollWidth<=bar.clientWidth && bar.offsetHeight<60))
  await $('[data-remove]').click()
  await page.evaluate(()=>{
    historyJobs.push({...historyJobs[1],name:'新完成的任务',id:'late',created:Date.now()})
    return ctrl.show(document.querySelector('main'))
  })
  assert.doesNotMatch(await $('dialog[open]').innerText(),/新完成的任务/)
  await $('[data-confirm-remove]').click()
  await $('dialog[open]').waitFor({state:'hidden'})
  assert.deepEqual(await calls(),[['removeMany',['id-2','id-1'],false]])
  const latest=$('.jobs-list button').filter({hasText:'新完成的任务'})
  await $('[data-multi]').click()
  await latest.click()
  await $('[data-multi]').click()
  await $('[data-remove]').click()
  await $('dialog[open] [data-confirm-remove]').click()
  await $('dialog[open]').waitFor({state:'hidden'})
  assert.deepEqual((await calls())[1],['remove','late',false])
})
