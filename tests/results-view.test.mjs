import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { importLogs, linkRecord, checkSteps } from '../ui/results-view.mjs'
import { createProject, addBranches, editStep } from '../ui/flow.mjs'
import { compareRecords, removeRecord, validateRecord } from '../ui/results.mjs'
import { selectReference } from '../ui/thermo-view.mjs'

// 合成的失败尝试，仅用于检查引用、文本边界及操作，不是实测输出。
const sample = {
  name: '试验.log',
  path: 'test/试验.log',
  text: ' SCF Done:  E(UB3LYP) = -5.4321 A.U.\n Error termination via Lnk1e'
}

test('取消不动原项目，同一来源同一内容可恢复，改过的文件保留两次尝试', async () => {
  const original = []
  assert.equal(await importLogs(original, []), original)
  const records = await importLogs(original, [sample, sample])
  assert.equal(records.length, 1)
  assert.equal(original.length, 0)
  const [record] = records
  assert.equal(record.source, sample.path)
  assert.equal(record.digest, createHash('sha256').update(sample.text).digest('hex'))
  assert.equal(record.active, false)
  const changed = await importLogs(records, [{ ...sample, text: sample.text + '\n' }])
  assert.equal(changed.length, 2)
  assert.notEqual(changed[1].id, record.id)
  assert.equal(changed[0].available, false)
  assert.equal(records[0].available, true)
  const restored = await importLogs(changed, [sample])
  assert.deepEqual(restored.map(r => r.available), [true, false])
})

test('中断记录保留来源与关联，可排除，但不能因手工确认撤下原有选项', async () => {
  const [first, next] = await importLogs([], [sample, { ...sample, path: 'test/续算.log' }])
  const history = [{ ...first, active: true, branch: 'A' }, next]
  const patch = { stepId: 'removed', branch: 'A', restartOf: first.id, review: '初次尝试失败' }
  const linked = linkRecord(history, next.id, patch, false)
  assert.equal(linked[0].active, true)
  assert.equal(linked[1].review, patch.review)
  assert.equal(linked[1].restartOf, first.id)
  assert.equal(next.active, false)
  assert.ok(checkSteps(linked, [])[1].stepIssue)
  assert.throws(() => linkRecord(history, next.id, patch, true))
  assert.equal(history[0].active, true)
  assert.throws(() => linkRecord(history, 'unknown', patch, false))
})

// 模拟三原子片段，焓差 0.002 Hartree 应显示为 5.251 kJ/mol。
function fixture(b, stable) {
  const name = (b ? '比较' : '参照') + (stable ? '稳定性' : '') + '.log'
  const text = [
    ' #p B3LYP/6-31G(d) ' + (stable ? 'Stable=Opt' : 'Opt Freq'),
    ' ------------------', ' Charge = 0 Multiplicity = 2',
    ' Input orientation:', ' -----------------',
    ' Center Atomic Atomic Coordinates (Angstroms)', ' Number Number Type X Y Z', ' -----------------',
    ' 1 6 0 0.0 0.0 0.0', ' 2 1 0 1.0 0.0 0.0', ' 3 8 0 0.0 ' + (b ? 1.3 : 1.2) + ' 0.0',
    ' -----------------', ' SCF Done: E(UB3LYP) = ' + (b ? -113.24 : -113.26) + ' A.U. after 5 cycles',
    ' S**2 before annihilation 0.773, after 0.752',
    ...(stable ? [' The wavefunction is stable under the perturbations considered.'] : [
      ' Optimization completed.', ' Frequencies -- 11.23 220.58 3031.490',
      ' Temperature 298.150 Kelvin. Pressure 1.00000 Atm.',
      ' Zero-point correction= 0.034 (Hartree/Particle)',
      ' Sum of electronic and thermal Enthalpies= ' + (b ? '-113.098000' : '-113.100000'),
      ' Sum of electronic and thermal Free Energies= -113.135'
    ]),
    ' Normal termination of Gaussian 16'
  ].join('\n')
  return { name, path: 'test/' + name, text }
}

const examples = [fixture(false, false), fixture(true, false), fixture(false, true), fixture(true, true)]

test('移除显式或自动选用的稳定性证据，要重新核对关联，原记录可供撤销', async () => {
  for (const explicit of [false, true]) {
    const records = await importLogs([], examples)
    const [a, b, proof] = records
    Object.assign(a, {branch:'A', active:true, review:'复核 A', thermoReference:true})
    Object.assign(b, {branch:'B', active:true, review:'复核 B'})
    if (explicit) {
      a.stabilityId = proof.id
      records.push({...proof, id:'another', source:'another.log'})
    }
    assert.ok(compareRecords(records).delta)
    const original = structuredClone(records)
    const {remaining, affected} = removeRecord(records, proof.id)
    assert.equal(affected, 1)
    assert.equal(remaining.some(r => r.id === proof.id), false)
    assert.equal(remaining[0].stabilityId, '')
    assert.equal(remaining[0].active, false)
    assert.equal(remaining[0].thermoReference, undefined)
    assert.equal(remaining[0].review, a.review)
    assert.equal(remaining[1], b)
    assert.equal(compareRecords(remaining).delta, null)
    JSON.parse(JSON.stringify(remaining)).forEach(validateRecord)
    assert.deepEqual(records, original)
    assert.throws(() => removeRecord(remaining, proof.id), /找不到/)
  }
})

test('删除续算源只解除直接引用，暂停依赖链选用，不删除后续日志或误删同名记录', async () => {
  const [item] = await importLogs([], [sample])
  const records = [item, {...item,id:'retry', restartOf:item.id}, {...item,id:'final', restartOf:'retry', active:true}]
  const {remaining, affected} = removeRecord(records, item.id)
  assert.equal(affected, 2)
  assert.deepEqual(remaining.map(r=>[r.id,r.restartOf,r.active]), [['retry','',false],['final','retry',false]])
  assert.equal(records[2].active, true)
})

test('移除另一分支专属的核验记录不影响当前有效位点，移除否定性证据不会自动放行', async () => {
  const records = await importLogs([], examples)
  Object.assign(records[0], {branch:'A', active:true, review:'复核 A'})
  const other = {...records[2], id:'other', source:'other.log', branch:'无关分支'}
  const all = [...records, other]
  assert.equal(compareRecords(all).rows[0].state, 'eligible')
  assert.equal(removeRecord(all,other.id).remaining[0],records[0])
  other.stability = 'unstable'
  assert.equal(compareRecords(all).rows[0].state, 'excluded')
  assert.equal(removeRecord(all, other.id).remaining[0].active, false)
})

// 模拟额外的自定义位点、闭壳层母体和双重态氢参考，供离线 UI 核对三种量及其单位。
function thermoExamples() {
  const stable = ' The wavefunction is stable under the perturbations considered.\n'
  const site = examples[1].text.replace('1.3 0.0','1.4 0.0').replace('-113.24','-113.25')
    .replace('-113.098000','-113.090000').replace('0.034','0.032')
    .replace(' Frequencies -- ',stable+' Frequencies -- ')
  const parent = examples[0].text.replace(' 1.2 0.0',' 1.2 0.0\n 4 1 0 0.0 2.2 0.0')
    .replace('Multiplicity = 2','Multiplicity = 1').replace('UB3LYP','RB3LYP')
    .replace(/ S\*\*2 .+\n/,'').replace(' Frequencies -- ',stable+' Frequencies -- 102 201 310\n Frequencies -- ')
    .replace('-113.26','-113.96').replace('-113.100000','-113.800000').replace('0.034','0.044')
  const atom = examples[0].text.replace(/ 1 6 0[\s\S]+? 1.2 0.0/,' 1 1 0 0.0 0.0 0.0')
    .replace('Opt Freq','Freq').replace(' Optimization completed.\n','').replace(/ Frequencies --[^\n]+/,'')
    .replace('0.034','0.000').replace('-113.26','-0.5').replace('-113.100000','-0.497')
    .replace('0.773, after 0.752','0.750, after 0.750')
  return [...examples,{path:'site.log',text:site},{path:'parent.log',text:parent},{path:'hydrogen.log',text:atom}]
}

test('手选参照持久化，指定项失效不自动降级，改回自动也不改动作业',async () => {
  const records=await importLogs([],examples)
  for(const [i,branch] of ['A','B'].entries()) Object.assign(records[i],{branch,review:'核对自旋、温压与共同参考',active:true})
  const changed=selectReference(records,records[1].id)
  assert.equal(compareRecords(changed).reference.id,records[1].id)
  assert.equal(records[1].thermoReference,undefined)
  const restored=await importLogs(JSON.parse(JSON.stringify(changed)),examples)
  assert.equal(compareRecords(restored).reference.id,records[1].id)
  restored[1].available=false
  assert.equal(compareRecords(restored).reference,null)
  assert.throws(()=>selectReference(restored,records[1].id))
  assert.throws(()=>selectReference(records,records[2].id))
  assert.equal(compareRecords(selectReference(restored,'')).reference.id,records[0].id)
  assert.equal(restored[1].thermoReference,true)
})

test('再导入相同原文重新解析科学字段，保留人工选用与关联', async () => {
  const records = await importLogs([], examples)
  const edited = {
    ...records[0], branch: 'A', active: true, review: '已复查', stepId: 'step-1',
    restartOf: 'prev-1', stabilityId: records[2].id
  }
  for (const available of [true, false]) {
    const altered = structuredClone(edited)
    altered.available = available
    altered.enthalpy = altered.steps[0].enthalpy = -55
    altered.evidence.enthalpy.text = '错误数值'
    const repaired = await importLogs([altered], [examples[0]])
    assert.deepEqual(repaired, [edited])
    assert.equal(altered.enthalpy, -55)
  }
})

function exampleBranch(ids = ['C1','H2','O3','H4']) {
  const atoms = [['C',0,0],['H',1,0],['O',0,1.2],['H',0,2.2]]
    .map(([element,x,y],i) => ({ id:ids[i], element, x, y, z:0 }))
  const bonds = [[0,1],[0,2],[2,3]].map(([a,b]) => ({ a:ids[a],b:ids[b],order:1 }))
  return addBranches(createProject('合成片段', { atoms, bonds }), [{o:ids[2],h:ids[3]}])
}

test('关联步骤重建母体和位点，移除后撤销旧身份', async () => {
  const [r] = await importLogs([], examples.slice(0, 1))
  const {steps} = exampleBranch()
  const step = steps[1]
  const [linked] = checkSteps([{...r, stepId:step.id}], steps)
  assert.equal(linked.originId, steps[0].id)
  assert.deepEqual(linked.site, step.site)
  const [removed] = checkSteps([linked], [])
  assert.equal(removed.originId, '')
  assert.equal(removed.site, null)
})

test('断开母体、原文冲突或循环仅排除所依赖的结果', async () => {
  const project = exampleBranch()
  const [parent, branch] = project.steps
  const list = await importLogs([], examples)
  Object.assign(list[0], { stepId:branch.id, branch:'A', active:true, review:'复查完成' })
  Object.assign(list[1], { branch:'B', active:true, review:'复查完成' })
  const compare = steps => compareRecords(checkSteps(list, steps))
  const unrelated = { ...parent, id:'other', stable:{...parent.stable, parentId:'other'}, rawConflict:'其他错误' }
  assert.equal(compare([...project.steps, unrelated]).delta.toFixed(3), '5.251')
  const withCopy = editStep(project, {type:'copy', id:branch.id})
  const cyclic = withCopy.steps.map(s => s.id === branch.id ? {...s,parentId:withCopy.activeId} : s)
  for (const [steps,reason] of [
    [[branch], /母体|来源/],
    [[parent,{...branch,rawConflict:'原文与画布的原子数或元素顺序不一致'}], /画布/],
    [[parent,{...branch,site:{o:'O3',h:'H2'}}], /位点/],
    [cyclic, /循环/]
  ]) {
    const result = compare(steps)
    assert.equal(result.delta, null)
    assert.match(result.rows[0].reason, reason)
    assert.equal(result.rows[1].state, 'eligible')
  }
})

test('同分支选用另一个有效版本时只撤下旧版本，不改写历史', async () => {
  const records = await importLogs([], [...examples, { ...examples[0], path: 'new.log' }])
  const patch = { branch: 'A', review: '已检查自旋、频率和共同参照' }
  const first = linkRecord(records, records[0].id, patch, true)
  const second = linkRecord(first, records[4].id, patch, true)
  assert.equal(first[0].active, true)
  assert.deepEqual(second.map(r => r.active), [false, false, false, false, true])
  assert.equal(second[0].review, patch.review)
})

if (process.env.ORBNEST_BROWSER === '1') {
  async function offlinePage(t) {
    const { chromium } = await import('playwright')
    const browser = await chromium.launch({ channel:'msedge', executablePath:process.env.EDGE_PATH, headless: true })
    t.after(() => browser.close())
    const page = await browser.newPage({ offline: true })
    page.setDefaultTimeout(3500)
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    await page.route('**/*', route => {
      const file = new URL(route.request().url()).pathname.slice(1)
      if (!file) return route.fulfill({ contentType: 'text/html', body:
        '<meta charset="utf-8"><link rel="stylesheet" href="style.css"><link rel="stylesheet" href="results.css"><link rel="stylesheet" href="spin-view.css"><style>body{margin:44px 0 0 210px}#root{height:calc(100vh - 44px)}</style><div id="root"></div>' })
      if (!['results.mjs','results-view.mjs','thermo-view.mjs','site-map.mjs','research-molecule.mjs','results.css','icons.mjs',
        'navigation.mjs','navigation-feedback.mjs','gpu-scene.mjs',
        'spin-view.css','style.css','molecule.mjs','flow.mjs','workspace-project.mjs','gjf.mjs','section-checks.mjs'].includes(file)) return route.abort()
      return route.fulfill({ path: fileURLToPath(new URL('../ui/' + file, import.meta.url)),
        contentType: file.endsWith('css') ? 'text/css' : 'text/javascript' })
    })
    await page.goto('https://orbnest.invalid/')
    await page.evaluate(async files => {
      const { renderResults, importLogs } = await import('./results-view.mjs')
      const { restoreRecord } = await import('./results.mjs')
      window.openCount = 0
      window.drafts = []
      window.checks = 0
      window.changes = 0
      function draw(project, restoredRecordId) {
        window.project = project
        renderResults(document.querySelector('#root'), project, {
          restoredRecordId,
          openLogs: async opts => { window.openCount++; return opts?.folder ? files : window.toOpen || [] },
          onDraft: dirty => window.drafts.push(dirty),
          onChange: next => { window.changes++; draw(next) },
          onGeometry: record => { window.copied = record },
          onResearch: record => { window.research = record },
          checkSources: async records => {
            window.checks++
            if (window.failCheck) throw Error('核验服务不可用')
            const checked = records.map(r => {
              const i = files.findIndex(file => file.path === r.source)
              const file = files[i] ?? window.toOpen?.find(file => file.path === r.source)
              return !file || i === window.missing ? {...r, available:false} : restoreRecord(r, file.text)
            })
            if (window.holdNext) {
              window.holdNext = false
              await new Promise(resolve => { window.resumeCheck = resolve })
            }
            return checked
          },
          exportText: async (name, text) => {
            if (window.failWrite) throw new Error('目标不可写')
            window.saved = { name, text }
          }
        })
      }
      window.draw = draw
      window.drawThermo = async inputs => {
        files = inputs
        window.failWrite = false
        window.missing = undefined
        const records = await importLogs([], inputs)
        for (const [index,branch] of ['A','B','','','自选位点','母体','H·'].entries()) {
          if (branch) Object.assign(records[index],{branch,review:'核对自旋、温压与共同参考',active:true})
        }
        draw({name:'三位点合成例',steps:[],records})
      }
      draw({ name:'测试', records:[], steps:[] })
    }, [...examples, { ...sample, path: 'test/<img src=x onerror=alert(1)>.log' },
      { ...examples[2], path: 'another/参照稳定性.log' },
      {path:'test/停止.log',text:examples[1].text.split(' Optimization completed.')[0]+' Optimization stopped.\n Error termination via Lnk1e'}])
    const button = name => page.getByRole('button', { name, exact: true })
    return {page, button, errors}
  }

  test('返回结果页按原件重新核验，等待和缺件时不显示焓差，旧页回调不能改新页或产生撤销项', async t => {
    const {page, button, errors} = await offlinePage(t)
    await page.evaluate(inputs => window.drawThermo(inputs), thermoExamples())
    const delta = page.locator('.r-delta strong')
    assert.equal(await delta.innerText(), '+5.251')
    const before = await page.evaluate(() => window.project)
    await page.evaluate(() => { window.holdNext = true; window.draw(window.project) })
    assert.equal(await page.getByText('+5.251', {exact:true}).count(), 0)
    await page.evaluate(() => { window.missing = 3; window.draw(window.project) })
    assert.equal(await delta.innerText(), '—')
    await page.evaluate(() => window.resumeCheck())
    assert.equal(await delta.innerText(), '—')
    assert.match(await page.locator('.r-list tbody tr').nth(3).innerText(), /来源失效/)
    assert.doesNotMatch(await page.locator('.r-thermo').innerText(), /5\.251/)
    assert.deepEqual(await page.evaluate(() => window.project), before)
    assert.deepEqual(await page.evaluate(() => [window.changes, window.checks, window.drafts]), [0,3,[]])
    await page.evaluate(() => { window.missing = undefined; window.draw(window.project) })
    assert.equal(await delta.innerText(), '+5.251')
    await page.evaluate(() => { window.holdNext = true })
    await button('确认选用').click()
    assert.equal(await delta.isVisible(), false)
    await page.evaluate(() => { window.draw({...window.project,records:[]}); window.resumeCheck() })
    await page.getByText('尚未导入计算结果').waitFor()
    assert.deepEqual(await page.evaluate(() => [window.changes, window.checks, window.drafts]), [0,5,[]])
    await page.evaluate(inputs => window.drawThermo(inputs), thermoExamples())
    await button('删除记录 · site.log').click()
    await page.evaluate(() => { window.missing = 3 })
    await button('删除记录').click()
    await button('删除记录 · site.log').waitFor({state:'detached'})
    assert.equal(await delta.innerText(), '—')
    assert.equal(await page.locator(':focus').innerText(), 'test/参照.log')
    assert.match(await page.getByRole('status').innerText(), /已移除/)
    assert.equal(await page.evaluate(() => window.changes), 1)
    assert.deepEqual(errors, [])
  })

  test('撤销移除只在原行短暂标明恢复，保留原选择和缺件提示，减少动效时仍可见', async t => {
    const {page, button, errors} = await offlinePage(t)
    const marker = page.getByText('已恢复',{exact:true})
    const rows = page.locator('.r-list tbody tr')
    for (const [width,height,reducedMotion] of [[1360,840,'no-preference'],[940,620,'reduce']]) {
      await page.setViewportSize({width,height})
      await page.emulateMedia({reducedMotion,forcedColors:width===940?'active':'none'})
      const inputs = thermoExamples()
      const name = width===940 ? '很长的中文合成氢原子日志'.repeat(5)+'.log' : 'hydrogen.log'
      inputs[6].path = name
      await page.evaluate(inputs => window.drawThermo(inputs),inputs)
      await button('test/参照.log').click()
      await page.evaluate(() => { window.beforeRemoval = window.project })
      const remove = button('删除记录 · '+name)
      await remove.click()
      await button('删除记录').click()
      await remove.waitFor({state:'detached'})
      assert.equal(await marker.count(),0)
      await page.evaluate(() => {
        window.missing = 6
        window.holdNext = true
        window.draw(window.beforeRemoval,window.beforeRemoval.records[6].id)
      })
      assert.equal(await marker.count(),0)
      await page.evaluate(() => window.resumeCheck())
      await marker.waitFor()
      assert.equal(await rows.count(),7)
      assert.match(await rows.nth(6).innerText(),/已恢复/)
      assert.match(await rows.nth(6).innerText(),/来源失效/)
      assert.equal(await rows.first().getAttribute('aria-selected'),'true')
      assert.ok(await marker.evaluate(badge => {
        const rect = badge.getBoundingClientRect()
        return document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2) === badge &&
          badge.parentElement.querySelector('.r-name').getBoundingClientRect().right <= rect.left
      }),'恢复标记应在滚动列表可见区域内且不遮挡文件名')
      const controls = () => rows.nth(6).locator('button').evaluateAll(buttons => buttons.map(button => {
        const {x,y} = button.getBoundingClientRect()
        return [x,y]
      }))
      const marked = await controls()
      await marker.waitFor({state:'detached'})
      assert.deepEqual(await controls(),marked,'提示消失时不能挪动操作入口')
      assert.equal(await rows.nth(6).locator('.r-name').innerText(),name)
      await page.evaluate(() => window.draw(window.project))
      await button(name).waitFor()
      assert.equal(await marker.count(),0)
    }
    assert.deepEqual(await page.evaluate(() => [window.changes,window.drafts]),[2,[]])
    assert.deepEqual(errors,[])
  })

  test('撤销核验迟到不能标记另一项目的同 ID 结果', async t => {
    const {page,button,errors} = await offlinePage(t)
    await page.evaluate(inputs => window.drawThermo(inputs),thermoExamples())
    await button('site.log').waitFor()
    await page.evaluate(() => {
      const original = window.project
      window.holdNext = true
      window.draw(original,original.records[4].id)
      window.draw({...original,name:'另一项目'})
      window.resumeCheck()
    })
    await button('site.log').waitFor()
    assert.equal(await page.getByText('已恢复',{exact:true}).count(),0)
    assert.equal(await page.evaluate(() => window.changes),0)
    assert.deepEqual(errors,[])
  })

  test('确认选用前重核全部原件，证据丢失或核验失败撤下对照，保留未提交的复核说明和证据选择', async t => {
    const {page, button, errors} = await offlinePage(t)
    await page.evaluate(inputs => window.drawThermo(inputs), thermoExamples())
    await button('test/比较.log').click()
    const id = await page.evaluate(() => window.project.records[3].id)
    await page.getByLabel('稳定证据').selectOption(id)
    const review = page.getByLabel('复核说明')
    await review.fill('补充核验  ')
    await page.evaluate(() => { window.missing = 3 })
    await button('确认选用').click()
    assert.equal(await page.locator('.r-delta strong').innerText(), '—')
    assert.doesNotMatch(await page.locator('.r-thermo').innerText(), /5\.251/)
    assert.match(await page.getByRole('status').innerText(), /稳定性证据/)
    assert.match(await page.locator('.r-reason').innerText(), /稳定性证据/)
    assert.match(await page.locator('.r-list tbody tr').nth(3).innerText(), /来源失效/)
    assert.equal(await page.getByLabel('稳定证据').inputValue(), id)
    assert.equal(await review.inputValue(), '补充核验  ')
    assert.deepEqual(await page.evaluate(() => [window.changes, window.checks, window.drafts]), [0,2,[true]])
    await page.evaluate(() => { window.failCheck = true; window.missing = undefined })
    await button('确认选用').click()
    assert.match(await page.getByRole('status').innerText(), /核验服务不可用/)
    assert.equal(await page.locator('.r-delta strong').innerText(), '—')
    assert.equal(await review.inputValue(), '补充核验  ')
    await page.evaluate(() => { window.failCheck = false })
    await button('确认选用').click()
    assert.equal(await page.locator('.r-delta strong').innerText(), '+5.251')
    assert.deepEqual(await page.evaluate(() => [window.changes, window.drafts, window.project.records[1].review]),
      [1,[true,false],'补充核验'])
    await page.evaluate(() => { window.missing = 3; window.draw(window.project) })
    assert.equal(await page.locator('.r-delta strong').innerText(), '—')
    assert.equal(await page.evaluate(() => window.changes), 1)
    await button('导出 CSV').click()
    assert.doesNotMatch(await page.evaluate(() => window.saved.text), /5\.251/)
    assert.deepEqual(errors, [])
  })

  test('频率含无效值、缺项或多项时，列表和详情与对照资格一致，不能标为无虚频', async t => {
    const {page, errors} = await offlinePage(t)
    for (const values of ['***** 220 310', '***** 110 220 310', '110 220', '110 220 310 400', '-110 220', '']) {
      const inputs = thermoExamples()
      inputs[0] = {...inputs[0], text:inputs[0].text.replace('11.23 220.58 3031.490', values)}
      await page.evaluate(inputs => window.drawThermo(inputs), inputs)
      assert.equal(await page.locator('.r-delta strong').innerText(), '—')
      const reason = await page.locator('.r-reason').innerText()
      assert.match(reason, /频率/)
      for (const node of [page.locator('.r-list tbody tr').first(),page.locator('.r-evidence summary').first()]) {
        const label = await node.innerText()
        assert.doesNotMatch(label, /无虚频/, values)
        assert.ok(label.includes(reason), label)
      }
    }
    assert.deepEqual(errors, [])
  })

  test('离线导入、追溯、确认和复核后导出，宽窄屏可用', async t => {
    const {page, button, errors} = await offlinePage(t)
    assert.ok(await button('导出 CSV').isDisabled())
    await button('导入日志').click()
    await button('导入目录').click()
    await page.getByLabel('复核说明').fill('尚未提交')
    assert.deepEqual(await page.evaluate(() => window.drafts), [true])
    for (const action of ['导入目录','导入日志','导出 CSV','test/比较.log','从末态建副本','科研分析','删除记录 · test/比较.log']) {
      await button(action).click()
      assert.match(await page.getByRole('status').innerText(), /保存关联.*放弃/)
      assert.equal(await page.getByLabel('复核说明').inputValue(), '尚未提交')
    }
    assert.equal(await page.evaluate(() => window.openCount), 2)
    assert.equal(await page.evaluate(() => window.saved), undefined)
    await button('重置复核编辑').click()
    assert.deepEqual(await page.evaluate(() => window.drafts), [true,false])
    assert.equal(await page.getByLabel('复核说明').inputValue(), '')
    assert.equal(await page.evaluate(() => window.project.records[0].active), false)
    await page.getByLabel('稳定证据').selectOption({ index: 1 })
    assert.equal(await page.evaluate(() => window.drafts.at(-1)), true)
    await page.getByLabel('稳定证据').selectOption({ index: 0 })
    assert.equal(await page.evaluate(() => window.drafts.at(-1)), false)
    await button('test/<img src=x onerror=alert(1)>.log').click()
    await page.getByLabel('对照角色').selectOption('B')
    await button('确认选用').click()
    assert.match(await page.getByRole('status').innerText(), /错误/)
    assert.equal(await page.evaluate(() => window.drafts.at(-1)), true)
    await button('保存关联').click()
    assert.equal(await page.evaluate(() => window.drafts.at(-1)), false)
    assert.equal(await page.evaluate(() => window.project.records[4].active), false)
    assert.equal(await page.evaluate(() => window.project.records[4].branch), 'B')
    for (const [file, branch] of [['参照.log','A'], ['比较.log','B']]) {
      await button('test/' + file).click()
      await page.getByLabel('对照角色').selectOption(branch)
      if (branch === 'B') {
        await page.getByLabel('续算自').selectOption({ index: 2 })
      }
      await page.getByLabel('复核说明').fill('已核对频率、自旋、共同母体和 H· 参考')
      if (branch === 'A') {
        await button('确认选用').click()
        assert.match(await page.getByRole('status').innerText(), /多份/)
        const id = await page.evaluate(() => window.project.records[5].id)
        await page.getByLabel('稳定证据').selectOption(id)
      }
      await button('确认选用').click()
    }
    await page.getByText('+5.251', { exact: true }).waitFor()
    const bId=await page.evaluate(()=>window.project.records[1].id)
    await page.evaluate(()=>{window.project.records[1].geometry[0][0]=99})
    await button('科研分析').click()
    assert.equal(await page.evaluate(()=>window.research.geometry[0][0]),6)
    assert.equal(await page.evaluate(()=>window.research.id),bId)
    await button('从末态建副本').click()
    assert.match(await page.getByRole('dialog').innerText(),/比较\.log · 第 4 行/)
    await button('取消').click()
    assert.equal(await page.evaluate(()=>window.copied),undefined)
    await button('从末态建副本').click()
    await button('创建独立副本').click()
    await page.waitForFunction(()=>!!window.copied)
    assert.equal(await page.evaluate(()=>window.copied.id),bId)
    await button('test/停止.log').click()
    await button('从末态建副本').click()
    assert.match(await page.getByRole('dialog').innerText(),/未收敛|未确认收敛/)
    await button('创建独立副本').click()
    await page.waitForFunction(()=>window.copied.status==='error')
    await page.evaluate(()=>{window.missing=6})
    await button('从末态建副本').click()
    await page.waitForFunction(()=>!window.project.records[6].available)
    assert.equal(await page.getByRole('dialog').count(),0)
    await page.evaluate(()=>{window.missing=undefined})
    await button('test/比较.log').click()
    await page.locator('.r-thermo summary').click()
    const thermo = page.getByRole('table',{name:'多位点热化学对照'})
    assert.equal(await thermo.locator('tbody tr').count(),2)
    assert.match(await thermo.innerText(),/5\.251/)
    await button('筛查条件').click()
    assert.match(await page.locator('.r-thermo').innerText(),/−30 cm⁻¹/)
    await button('筛查条件').click()
    await button('绝对值').click()
    assert.doesNotMatch(await thermo.innerText(),/5\.251/)
    assert.match(await page.locator('.r-thermo').innerText(),/H·/)
    await button('相对值').click()
    const reference=page.getByLabel('多位点参照')
    await reference.selectOption(bId)
    await page.waitForFunction(()=>window.project.records[1].thermoReference===true)
    assert.match(await thermo.innerText(),/-5\.251/)
    await reference.selectOption('')
    await page.waitForFunction(()=>!window.project.records[1].thermoReference)
    await page.getByLabel('续算自').selectOption({index:0})
    await button('重置复核编辑').click()
    assert.equal(await page.evaluate(() => window.project.records[1].active), true)
    await page.getByLabel('复核说明').fill('补充理由，已核对共同参考与自旋')
    await button('保存关联').click()
    assert.equal(await page.evaluate(() => window.project.records[1].active), false)
    assert.equal(await page.getByText('+5.251', { exact: true }).count(), 0)
    await button('确认选用').click()
    await page.getByText('+5.251', { exact: true }).waitFor()
    await page.getByRole('table').getByRole('button', { name: '-113.098000' }).click()
    assert.match(await page.locator(':focus').innerText(), /Enthalpies=.*-113\.098000/)
    assert.equal(await page.locator('img').count(), 0)
    for (const [width, height] of [[1360,840],[940,620]]) {
      await page.setViewportSize({ width, height })
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
        document.querySelector('.results-page').scrollWidth <= innerWidth - 210))
    }
    await page.evaluate(() => {
      window.project.records[1].enthalpy = -55
      window.draw(window.project)
    })
    await button('导出 CSV').click()
    await page.waitForFunction(() => !!window.saved || !!document.querySelector('.r-message').textContent)
    assert.equal(await page.locator('.r-message').textContent(),'')
    assert.match(await page.evaluate(() => window.saved.text), /5\.251/)
    assert.equal(await page.evaluate(() => window.project.records[1].enthalpy), -113.098000)
    assert.equal(await page.evaluate(() => window.project.records[0].stabilityId === window.project.records[5].id), true)
    await page.evaluate(steps => {
      window.project.steps = steps
      steps[1].settings.basis = 'STO-3G'
      window.project.records[0].stepId = steps[1].id
      window.draw(window.project)
    }, exampleBranch(['C1','H2','O_123456789abc','H_123456789abc']).steps)
    const choices = await page.getByLabel('项目步骤').innerText()
    assert.match(choices, /O3–H4/)
    assert.doesNotMatch(choices, /_123456789abc/)
    assert.equal(await page.getByText('+5.251', { exact: true }).count(), 0)
    await button('导出 CSV').click()
    assert.match(await page.evaluate(() => window.saved.text), /基组不一致/)
    assert.doesNotMatch(await page.evaluate(() => window.saved.text), /5\.251/)
    await page.evaluate(() => {
      window.project.steps[1].settings.basis = '6-31G(d)'
      window.draw(window.project)
    })
    await page.getByText('+5.251', { exact: true }).waitFor()
    await page.evaluate(() => { window.missing = 5 })
    await button('导出 CSV').click()
    assert.doesNotMatch(await page.evaluate(() => window.saved.text), /5\.251/)
    await page.evaluate(() => { window.missing = 1 })
    await button('test/比较.log').click()
    await button('导出 CSV').click()
    const { name, text } = await page.evaluate(() => window.saved)
    assert.match(name, /\.csv$/)
    assert.doesNotMatch(text, /5\.251/)
    assert.match(text, /比较.log/)
    assert.equal(await page.getByText('+5.251', { exact: true }).count(), 0)
    await page.evaluate(log => {
      window.toOpen = [log]
      window.project.records[1].enthalpy = -55
      window.draw(window.project)
    }, examples[0])
    await page.getByLabel('项目步骤').selectOption({index:1})
    await button('重新定位').click()
    assert.match(await page.getByRole('status').innerText(), /保存关联.*放弃/)
    assert.equal(await page.evaluate(() => window.openCount), 2)
    await button('重置复核编辑').click()
    await button('重新定位').click()
    assert.match(await page.getByRole('status').innerText(), /内容一致/)
    await page.evaluate(log => { window.toOpen = [log] }, { ...examples[1], path: 'new/比较.log' })
    await button('重新定位').click()
    await page.getByText('+5.251', { exact: true }).waitFor()
    assert.equal(await page.evaluate(() => window.project.records[1].source), 'new/比较.log')
    await page.evaluate(() => { window.failWrite = true })
    await button('导出 CSV').click()
    assert.match(await page.getByRole('status').innerText(), /目标不可写/)
    await button('排除').click()
    assert.equal(await page.evaluate(() => window.project.records[1].active), false)
    await page.evaluate(inputs=>window.drawThermo(inputs),thermoExamples())
    assert.match(await page.locator('.r-list').innerText(),/氢原子 · 无振动模式/)
    const energyRow = i=>thermo.locator('tbody tr').nth(i).locator('.r-energy').allTextContents()
    assert.equal(await thermo.locator('tbody tr').count(),3)
    assert.deepEqual(await energyRow(2),['26.255','21.004','26.255'])
    await button('绝对值').click()
    assert.deepEqual(await energyRow(0),['525.100','498.845','532.976'])
    await thermo.getByRole('button',{name:'498.845'}).click()
    assert.match(await page.locator(':focus').innerText(),/Zero-point correction=/)
    const customId=await page.evaluate(()=>window.project.records[4].id)
    await page.getByLabel('复核说明').fill('未保存的核验信息')
    await reference.selectOption(customId)
    assert.match(await page.getByRole('status').innerText(),/保存关联.*放弃/)
    assert.equal(await reference.inputValue(),'')
    await button('重置复核编辑').click()
    await reference.selectOption(customId)
    await button('相对值').click()
    assert.deepEqual(await energyRow(0),['-26.255','-21.004','-26.255'])
    await button('导出 CSV').click()
    const csv=await page.evaluate(()=>window.saved.text)
    assert.match(csv,/相对 D₀ kJ\/mol/)
    assert.ok(csv.includes('"' + customId + '","自选位点"'))
    await page.evaluate(()=>{window.missing=4})
    await button('导出 CSV').click()
    assert.deepEqual(await energyRow(0),['—','—','—'])
    assert.match(await page.locator('.r-thermo').innerText(),/未通过核验/)
    const list = page.locator('.r-list')
    const remove = button('删除记录 · test/比较.log')
    const before = await page.evaluate(() => window.project)
    assert.ok(await remove.evaluate(button => {
      const list = button.closest('.r-list')
      list.scrollLeft = 0
      return button.getBoundingClientRect().right <= list.getBoundingClientRect().right
    }))
    await remove.focus()
    await page.keyboard.press('Enter')
    assert.equal(await page.locator(':focus').innerText(), '取消')
    assert.match(await page.getByRole('dialog').innerText(), /保留.*原始日志.*任务/)
    await page.keyboard.press('Escape')
    await page.getByRole('dialog').waitFor({state:'detached'})
    assert.ok(await remove.evaluate(el => document.activeElement === el))
    assert.deepEqual(await page.evaluate(()=>window.project), before)
    await remove.click()
    await button('取消').click()
    await page.getByRole('dialog').waitFor({state:'detached'})
    assert.deepEqual(await page.evaluate(()=>window.project), before)
    await button('test/比较.log').click()
    await remove.click()
    await button('删除记录').click()
    await remove.waitFor({state:'detached'})
    assert.equal(await list.locator('tbody tr').count(), before.records.length - 1)
    assert.equal(await list.locator('[aria-selected=true]').getAttribute('data-id'), before.records[2].id)
    await page.evaluate(() => window.draw({...window.project, records:window.project.records.slice(-1)}))
    await list.getByRole('button',{name:/^删除记录 ·/}).click()
    await button('删除记录').click()
    await page.getByText('尚未导入计算结果').waitFor()
    assert.ok(await button('导出 CSV').isDisabled())
    assert.equal(await page.evaluate(()=>window.project.records.length), 0)
    assert.deepEqual(errors, [])
  })
}
