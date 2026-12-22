import test from 'node:test'
import assert from 'node:assert/strict'
import { tools } from '../ui/geometry-tools.mjs'
import { defaults } from '../ui/flow.mjs'
import { parseGjf } from '../ui/gjf.mjs'
import { visualPatch, visualInput } from '../ui/visual.mjs'

const {constraints,qst,scan} = Object.fromEntries(tools.map(t => [t.id,t]))

// 合成 HOOH。项目 ID 故意与坐标行号不同，确保写出的序号来自实际原子表。
function context(ids = ['O9','O4']) {
  const atoms = [
    {id:'H12',element:'H',x:0,y:1,z:0}, {id:'O9',element:'O',x:0,y:0,z:0},
    {id:'O4',element:'O',x:1.5,y:0,z:0}, {id:'H3',element:'H',x:1.5,y:0,z:1},
  ]
  const bonds = atoms.slice(1).map((a,i) => ({a:atoms[i].id,b:a.id,order:1}))
  const mol = {atoms,bonds}
  const settings = {...defaults,route:'Opt Freq SCF=(XQC,MaxCycle=100) EmpiricalDispersion=GD3BJ'}
  const step = {mol,settings,id:'source',name:'反应物'}
  const product = structuredClone({...step,id:'p',name:'产物 <img src=x>'})
  product.mol.atoms[3].z = -1
  const ts = structuredClone({...step,id:'t',name:'过渡态'})
  ts.mol.atoms[3].z = 0.2
  return {step, mol, settings, ids, project:{steps:[step,product,ts]}}
}

function qstState(ctx) {
  const copy = n => ({sourceId:ctx.project.steps[n].id,charge:0,multiplicity:1,
    atoms:structuredClone(ctx.project.steps[n].mol.atoms)})
  return {mode:'QST3',product:copy(1),ts:copy(2)}
}

test('约束按当前行号和点选次序输出，兼容的选项保留，切换主任务时说明替换内容', () => {
  const ctx = context(['H3','O4','O9','H12'])
  const state = constraints.init(ctx)
  ctx.ids.reverse()
  state.rows[0].action = 'S'
  state.rows[0].increment = -15
  state.rows.push({ids:['H12'],action:'F'},{ids:['O9','O4'],action:'F'},
    {ids:['H12','O9','O4'],action:'S',steps:4,increment:2.5})
  const {tail,settings,note} = constraints.build(ctx,state)
  assert.deepEqual(tail,['D 4 3 2 1 S 10 -15','X 1 F','B 2 3 F','A 1 2 3 S 4 2.5'])
  assert.equal(settings.route,'Opt=ModRedundant SCF=(XQC,MaxCycle=100) EmpiricalDispersion=GD3BJ')
  assert.match(note,/Freq/)
  ctx.mol.atoms.reverse()
  assert.equal(constraints.build(ctx,state).tail[0],'D 1 2 3 4 S 10 -15')
})

test('拒绝约束冲突、无效行号、不可定义的角与越界扫描', () => {
  const ctx = context()
  const bad = (rows,pattern) => assert.throws(() => constraints.build(ctx,{rows}),pattern)
  const row = {...constraints.init(ctx).rows[0],action:'S'}
  bad([], /添加/)
  bad([row,{ids:['O4','O9'],action:'F'}],/第 2 条.*重复/)
  bad([{...row,ids:['missing','H3']}],/行号/)
  bad([{...row,ids:['H3','H3']}],/重复/)
  bad([{...row,ids:['O9']}],/键长/)
  bad([{...row,steps:.5}],/步数/)
  bad([{...row,increment:0}],/步长/)
  bad([{...row,increment:-.15}],/键长/)
  bad([{...row,ids:['H12','O9','O4'],increment:9}],/键角/)
  ctx.mol.atoms[0].x = -1
  ctx.mol.atoms[0].y = 0
  bad([{...row,ids:['H12','O9','O4','H3']}],/共线/)
})

test('QST2 与 QST3 使用独立坐标快照，标题和电荷行之间留空行', () => {
  const ctx = context()
  const state = qstState(ctx)
  ctx.project.steps.splice(1)
  const result = qst.build(ctx,state)
  assert.match(result.settings.route,/^Opt=QST3 SCF=/)
  assert.deepEqual(result.tail.slice(0,4),['Product','','0 1','H 0.0 1.0 0.0'])
  assert.deepEqual(result.tail.slice(6,11),['H 1.5 0.0 -1.0','','Transition state guess','','0 1'])
  assert.equal(result.tail.at(-1),'H 1.5 0.0 0.2')
  state.mode = 'QST2'
  const product = qst.build(ctx,state)
  assert.deepEqual(product.tail,result.tail.slice(0,7))
  assert.match(product.settings.route,/^Opt=QST2 SCF=/)
})

test('QST 检查快照来源、元素与同一项目的原子顺序、电荷和多重度', () => {
  const ctx = context()
  function reject(mutate,pattern) {
    const state = qstState(ctx)
    mutate(state)
    assert.throws(() => qst.build(ctx,state),pattern)
  }
  reject(s => s.product = null,/产物/)
  reject(s => s.ts = null,/过渡态初猜/)
  reject(s => s.ts.sourceId = s.product.sourceId,/不同步骤/)
  reject(s => s.product.atoms.pop(),/原子数/)
  reject(s => s.ts.atoms[2].element = 'F',/顺序/)
  reject(s => s.ts.atoms.reverse(),/顺序/)
  reject(s => s.ts.multiplicity = 3,/多重度/)
  reject(s => s.product.charge = 1,/电荷/)
  reject(s => s.product.atoms[0].y = Infinity,/坐标/)
})

test('刚性扫描生成 Z 矩阵并标记移动方向、步数与单点数，拒绝冻结原子', () => {
  const ctx = context(['O4','O9'])
  const state = {...scan.init(ctx),steps:5,increment:-.1}
  const result = scan.build(ctx,state)
  assert.match(result.settings.route,/^Scan SCF=/)
  assert.deepEqual(result.body.slice(0,3),['0 1','O','O 1 R1'])
  assert.deepEqual(result.body.slice(-2),['','R1 1.5000000000 5 -0.1000000000'])
  assert.match(result.note,/1\.5 → 1 Å.*6 个单点.*3 → 2/)
  ctx.mol.atoms[0].freeze = -1
  assert.throws(() => scan.build(ctx,state),/冻结/)
})

test('不可信的预设不能把伪指令或路径带入关键词、坐标与额外段', () => {
  const ctx = context()
  const state = qstState(ctx)
  state.product.atoms[0].element = 'N\n--Link1--'
  assert.throws(() => qst.build(ctx,state))
  assert.throws(() => constraints.build(ctx,{rows:[{ids:ctx.ids,action:'F\n%chk=bad'}]}),/冻结或柔性扫描/)
  assert.throws(() => scan.build(ctx,{...scan.init(ctx),increment:'1\n--link1--'}),/步长/)
  for (const route of ['Opt\n%chk=test','Opt --link1--','Opt @file','SP C:\\X']) {
    ctx.settings.route = route
    assert.throws(() => constraints.build(ctx,constraints.init(ctx)),/关键词/)
  }
  ctx.settings.route = 'Opt SCRF=(SMD,Read)'
  assert.throws(() => constraints.build(ctx,constraints.init(ctx)),/额外输入/)
})

test('三种专项经实际应用、序列化和重开后通过 GJF 校验，刚性扫描可识别为 Z 矩阵', () => {
  const ctx = context()
  for (const tool of tools) {
    const state = tool === qst ? qstState(ctx) : tool.init(ctx)
    const patch = visualPatch(ctx.step,tool.id,state)
    const step = {...ctx.step,visual:patch.visual,settings:{...ctx.settings,...patch.settings}}
    const input = visualInput(JSON.parse(JSON.stringify(step)))
    const parsed = parseGjf(input)
    assert.deepEqual(parsed.errors,[])
    assert.equal(parsed.settings.route,patch.settings.route)
    if (tool === scan) assert.ok(parsed.validScan)
  }
})

// node tests/geometry-tools.test.mjs --browser
if (process.argv.includes('--browser')) test('三种几何专项在窄窗中支持带入、手动编号、刷新快照与即时预览', async t => {
  const { chromium } = await import('playwright')
  const { readFile } = await import('node:fs/promises')
  const browser = await chromium.launch({headless:true,channel:'msedge', executablePath:process.env.EDGE_PATH})
  t.after(() => browser.close())
  const page = await browser.newPage({offline:true,viewport:{width:940,height:620}})
  const errors = []
  page.on('pageerror', err => errors.push(err.message))
  page.setDefaultTimeout(3000)
  await page.route('**/*', async route => {
    const { origin, pathname } = new URL(route.request().url())
    if (origin !== 'http://localhost') return route.abort()
    if (pathname === '/') return route.fulfill({contentType:'text/html',body:
      '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/special-dialog.css"><body></body>'})
    if (!/^\/[a-z-]+\.(?:mjs|css)$/.test(pathname)) return route.abort()
    return route.fulfill({contentType:pathname.endsWith('.css') ? 'text/css' : 'text/javascript',
      body:await readFile(new URL('../ui'+pathname,import.meta.url))})
  })
  await page.goto('http://localhost/')
  await page.evaluate(async ctx => {
    const { tools } = await import('./geometry-tools.mjs')
    const { openSpecial } = await import('./special-dialog.mjs')
    openSpecial({tools,ctx,preview(id,state) {
      const result = tools.find(tool => tool.id === id).build(ctx,state)
      return {text:(result.body ?? result.tail).join('\n'),note:result.note}
    },onApply(id,state) { window.saved = state }})
  }, context(['H3','O4','O9','H12']))
  const preview = () => page.textContent('.spec-preview pre')
  const valid = () => page.isEnabled('[data-special-apply]')
  async function layout() {
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.spec-form,.spec-grid,.spec-group,.spec-row')]
      .filter(e => e.scrollWidth > e.clientWidth + 1).map(e => e.className)),[])
  }
  assert.equal(await preview(),'D 4 3 2 1 F')
  await layout()
  await page.selectOption('[name=coord-0-action]','S')
  await page.fill('[name=coord-0-steps]','7')
  await page.fill('[name=coord-0-increment]','-2.5')
  await page.click('[data-add]')
  assert.equal(await valid(),false)
  await page.fill('[name=coord-1-atom-0]','1')
  await page.fill('[name=coord-1-atom-1]','2')
  assert.equal(await preview(),'D 4 3 2 1 S 7 -2.5\nB 1 2 F')
  await page.locator('[data-pick]').last().click()
  assert.equal(await valid(),false)
  await page.locator('[data-remove]').last().click()
  assert.equal(await valid(),true)
  await page.click('[data-special-id=scan]')
  await layout()
  assert.match(await preview(),/D1 [-.\d]+ 10 5\.0+/)
  await page.click('[data-special-id=qst]')
  await page.selectOption('[name=qstMode]','QST3')
  await page.selectOption('[name=product]','0')
  assert.equal(await valid(),false)
  await page.selectOption('[name=ts]','1')
  await layout()
  await page.locator('[data-refresh]').first().click()
  assert.equal(await page.locator('img').count(),0)
  assert.match(await preview(),/Product[\s\S]+Transition state guess/)
  await page.click('[data-special-apply]')
  const saved = await page.evaluate(() => JSON.parse(JSON.stringify(window.saved)))
  assert.deepEqual(saved,qstState(context()))
  assert.deepEqual(errors,[])
})
