import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { editMolecule } from '../ui/builder-core.mjs'
import { findSites } from '../ui/molecule.mjs'
import * as flow from '../ui/flow.mjs'

function water() {
  const mol = editMolecule({atoms:[],bonds:[]},{type:'fragment',fragment:'solvWater',ids:[]})
  return flow.addBranches(flow.createProject('水',mol),findSites(mol))
}

function review(project,id) {
  const next = flow.editStep(project,{type:'remove',id})
  return flow.stepRemovalChanges(project,next,id)
}

test('母体缺失时来源 ID 不变，两支各计一次。没有关联的叶节点直接移除', () => {
  const project = water(), [root,a,b] = project.steps
  const before = structuredClone(project)
  assert.deepEqual(review(project,b.id),[])
  const changes = review(project,root.id)
  assert.deepEqual(changes.map(row=>row.name),['2 · O1–H2','3 · O1–H3'])
  for (const row of changes) assert.match(row.detail,/原始母体.*来源/)
  const next = flow.editStep(project,{type:'remove',id:root.id})
  assert.deepEqual(next.steps,[a,b])
  assert.equal(flow.projectStepIssues(next.steps).size,changes.length)
  assert.deepEqual(project,before)
})

test('区分自动换源、固定来源缺失和后续受阻，忽略另一支原有问题', () => {
  const initial = water(), [,a,b] = initial.steps
  b.rawConflict = '既有问题'
  const follow = flow.editStep(initial,{type:'add',id:a.id})
  const auto = review(follow,a.id)
  assert.equal(auto.length,1)
  assert.match(auto[0].detail,/2 · O1–H2.*→.*1 · 母体/)
  const fixed = flow.editStep(follow,{type:'update',id:follow.activeId,patch:{parentId:a.id}})
  const chain = flow.editStep(fixed,{type:'add',id:fixed.activeId})
  const changes = review(chain,a.id)
  assert.equal(changes.length,2)
  assert.match(changes[0].detail,/固定来源.*失效/)
  assert.match(changes[1].detail,/前置步骤/)
  const lostRoot = review(chain,initial.steps[0].id)
  assert.equal(lostRoot.length,4)
  assert.match(lostRoot[1].detail,/原始母体/)
})

test('关联结果和重做草稿也需提示，原记录保持不变', () => {
  const project = water(), [root,a,b] = project.steps
  project.records.push({id:'log',stepId:b.id,branch:'水',label:'合成结果',active:false,source:'本地日志'})
  const draft = flow.createProject('重做',root.mol).steps[0]
  draft.recovery = {jobId:'old',afterId:a.id,seedId:a.id,seedStepId:a.id}
  project.steps.push(draft)
  const before = structuredClone(project)
  const result = review(project,b.id)
  assert.equal(result.length,1)
  assert.match(result[0].name,/合成结果/)
  assert.match(result[0].detail,/重新核对/)
  const redo = review(project,a.id)
  assert.equal(redo.length,1)
  assert.match(redo[0].detail,/顺序.*检查点/)
  assert.deepEqual(project,before)
})

// node tests/step-removal.test.mjs --browser · 在内存中使用预设水，不连接桌面端。
if (process.argv.includes('--browser')) test('工作台移除母体先确认，取消保留历史，撤销和重做还原两支，普通叶节点无需确认', async t => {
  const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright')
  const browser = await chromium.launch({channel:'msedge',headless:true,executablePath:process.env.EDGE_PATH,
    args:['--disable-background-networking']})
  t.after(() => browser.close())
  const page = await browser.newPage({offline:true,serviceWorkers:'block',viewport:{width:1360,height:840},reducedMotion:'reduce'})
  const errors = []
  page.on('pageerror',error => errors.push(error.message))
  page.setDefaultTimeout(5000)
  await page.route('**/*',route => {
    const {origin,pathname} = new URL(route.request().url())
    if (origin !== 'http://localhost' || !/^\/[\w-]+\.(?:mjs|css|svg|html)$/.test(pathname)) return route.abort()
    return route.fulfill({path:fileURLToPath(new URL('../ui'+pathname,import.meta.url))})
  })
  const $ = s => page.locator(s)
  const current = () => page.evaluate(() => window.__workbenchTest.getProject())
  await page.goto('http://localhost/index.html?workbenchTest&software')
  await page.waitForFunction(() => document.body.dataset.ready === 'yes')
  await page.evaluate(() => window.__workbenchTest.openPreset('solvWater'))
  for (const s of ['#allSites','#branch','#confirmBranch','#add','#undo']) await $(s).click()
  const initial = await current()
  assert.equal(initial.steps.length,3)
  const removeRoot = $('#stepList [data-remove="0"]')
  await removeRoot.click()
  const rows = $('#dialog[open] .step-changes > div')
  assert.equal(await rows.count(),2)
  assert.match(await rows.nth(0).innerText(),/O1–H2[\s\S]*原始母体/)
  assert.match(await rows.nth(1).innerText(),/O1–H3[\s\S]*原始母体/)
  await $('#dialog button[value=""]').click()
  assert.deepEqual(await current(),initial)
  assert.ok(await $('#redo').isEnabled())
  await removeRoot.click()
  await $('#confirmRemoveStep').click()
  await $('#islandAction').filter({hasText:'撤销'}).waitFor()
  await $('#islandCaption').filter({hasText:/影响2项/}).waitFor()
  assert.deepEqual((await current()).steps,initial.steps.slice(1))
  assert.ok(await $('#redo').isDisabled())
  await $('#islandBody').click()
  const details = await $('#islandDetails').innerText()
  assert.match(details,/关联变更.*2[\s\S]*O1–H2[\s\S]*O1–H3/)
  await $('#islandBody').click()
  await $('#islandAction').click()
  assert.deepEqual(await current(),initial)
  await $('#islandAction').filter({hasText:'重做'}).click()
  assert.deepEqual((await current()).steps,initial.steps.slice(1))
  assert.match(await $('#toast').textContent(),/关联变更.*2/)
  await $('#undo').click()
  await $('#removeStep').click()
  assert.equal(await $('#dialog[open]').count(),0)
  assert.equal((await current()).steps.length,2)
  await $('#undo').click()
  assert.deepEqual(await current(),initial)
  await $('[name=stepName]').fill('分支 <img src=x>')
  await $('[name=stepName]').blur()
  await removeRoot.click()
  assert.equal(await rows.locator('img').count(),0)
  assert.match(await rows.nth(0).innerText(),/分支 <img src=x>/)
  await page.evaluate(() => window.__workbenchTest.openPreset('solvWater'))
  const other = await current()
  await $('#confirmRemoveStep').click()
  await $('#toast').filter({hasText:'步骤已变化'}).waitFor({state:'attached'})
  assert.deepEqual(await current(),other)
  assert.ok(await $('#undo').isDisabled())
  assert.deepEqual(errors,[])
})
