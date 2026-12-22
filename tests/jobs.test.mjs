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
  list:async () => structuredClone(historyJobs),
  submit:async batch => {
    if (window.fail) throw Error('模拟磁盘不足')
    calls.push(batch)
    await new Promise(resolve => setTimeout(resolve,50))
    return batch
  },
  cancel:async id => { calls.push('cancel ' + id); historyJobs.find(job => job.id === id).cancelRequested = true },
  folder:async id => calls.push('folder ' + id),
  input:async id => file(id,'actual'),
  source:async id => { await window.defer; return file(id,'source') },
  read:async id => file(id,'<script>text</script>')
}
const root = document.querySelector('main')
if (!location.search) window.__TAURI__ = {core:{invoke(){ throw Error('禁止原生调用') }}}
window.ctrl = bindJobs({ getProject:() => project, getPath:() => null, api,
  notify:text => { window.notice = text }, showJobs:() => ctrl.show(root),
  onLog:(file,job) => calls.push(['log',file.text,job.id]),
  onRecover:(file,job) => calls.push(['recover',file.text,job.id]),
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
  await page.evaluate(() => ctrl.check(true))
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
  assert.equal(second.after, first.key)
  assert.equal(second.seed, null)
  assert.equal(stable.stepId, second.stepId)
  assert.equal(stable.after, second.key)
  assert.equal(stable.seed, second.key)
  assert.match(stable.input, /Stable=Opt Geom=AllCheck Guess=Read/)
})

test('历史检查点只可选成功记录，历史来源须显式选择，原文无改写', async t => {
  const {page,$,calls} = await setup(t)
  const raw = '%oldchk=previous.chk\n%chk=next.chk\n# HF/STO-3G Geom=Check Guess=Read\n\ntest\n\n0 1\n\n'
  await page.evaluate(text => {
    project.activeId = project.steps[0].id
    Object.assign(historyJobs[1], {project:project.name, stepId:project.activeId})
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
  assert.equal(job.input, raw)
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
  await page.evaluate(() => { project.steps[1].settings.cores = 9; return ctrl.check(false) })
  assert.match(await $('dialog[open]').innerText(), /超过本机可用的 8 核/)
  assert.ok(await $('[data-next]').isDisabled())
  await page.keyboard.press('Escape')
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
  assert.match(await main.innerText(), /本次运行 7 核 \/ 7104 MiB/)
  assert.match(await child.innerText(), /本次运行 4 核 \/ 4096 MiB/)
  await $('[data-parallel]').selectOption('2')
  await snapshot($('dialog[open]'), 'selection')
  await $('[data-batch-mode]').selectOption('manual')
  assert.match(await main.innerText(), /本次运行 4 核 \/ 4096 MiB/)
  await $('[data-batch-mode]').selectOption('auto')
  await child.locator('[data-stable]').check()
  await child.locator('[data-mode-choice]').first().selectOption('manual')
  assert.equal(await $('[data-batch-mode]').inputValue(), 'mixed')
  await $('[data-next]').click()
  assert.match(await $('[data-confirm]').innerText(), /并行上限 2 项/)
  assert.match(await $('[data-confirm] article').first().innerText(), /原值 4 核 \/ 4096MB[\s\S]*本次运行 7 核 \/ 7104 MiB/)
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
  assert.match(await $('article').first().innerText(), /512 MiB.*排队等待/)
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
  assert.equal(await $('[data-confirm] article').filter({hasText:/手动预设.*4 核 \/ 512 MiB/}).count(),2)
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
      status:'queued', message:'等待空闲内存，至少需要 4096 MiB' })
    return ctrl.show(document.querySelector('main'))
  },capacity)
  const row = $('.jobs-list button').filter({hasText:'频率计算'})
  await row.focus()
  await page.evaluate(() => ctrl.show(document.querySelector('main')))
  assert.ok(await row.evaluate(el => document.activeElement === el))
  assert.match(await $('.jobs-capacity summary').innerText(), /7 核.*8192.*13926.*4 项/)
  assert.match(await $('.jobs-inspector').innerText(), /自动分配 · 3 核 \/ 3840 MiB/)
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
  assert.match(await $('.jobs-inspector').innerText(), /手动预设 · 4 核 \/ 512 MiB/)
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
