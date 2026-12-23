import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createProject, editStep, validateProject} from '../ui/flow.mjs'
import {getInput, getStableInput} from '../ui/panels.mjs'
import {readXyz} from '../ui/molecule.mjs'
import {visualPatch} from '../ui/visual.mjs'
import {parseGjf} from '../ui/gjf.mjs'
import {createBatch} from '../ui/batch-steps.mjs'

const water = () => createProject('两种电子态', readXyz('3\nwater\nO 0 0 0\nH 0.757 0 0.586\nH -0.757 0 0.586\n'))
const ids = project => project.steps.map(step => step.id)
function pair() {
  const p = water()
  p.steps[0].settings.route = 'Opt Freq SCRF=(SMD,Solvent=Water) SCF=(XQC,Tight)'
  return editStep(p, {type:'copy', id:p.activeId, patch:{
    name:'阳离子', settings:{charge:1, multiplicity:2, method:'UB3LYP', basis:'STO-3G', route:'Opt NoSymm'}
  }})
}

test('逐步预览方法、基组和溶剂，取消不写，确认只产生一份可撤销的项目快照', () => {
  const p = pair()
  const independent = getStableInput(p.steps[0])
  Object.assign(p.steps[0].stable, {raw:independent, rawEdited:true})
  const original = structuredClone(p)
  const history = [p]
  const preview = createBatch(p).preview(ids(p), {method:'PBE1PBE', basis:'def2SVP', solvent:'Ethanol'})
  assert.deepEqual(p, original)
  assert.equal(preview.changed, 2)
  assert.equal(preview.conflicts, 0)
  assert.deepEqual(preview.rows.map(r => [r.before.method,r.before.basis,r.after.method,r.after.basis]), [
    ['B3LYP','6-31G(d)','PBE1PBE','def2SVP'], ['UB3LYP','STO-3G','PBE1PBE','def2SVP']
  ])
  assert.match(preview.rows[0].before.solvent, /Water/)
  assert.match(preview.rows[0].after.solvent, /Ethanol/)
  assert.match(preview.rows[0].note, /稳定性/)
  preview.commit(next => history.push(next))
  const next = history.at(-1)
  assert.equal(history.length, 2)
  assert.equal(next.activeId, p.activeId)
  assert.equal(next.records, p.records)
  assert.deepEqual(next.steps.map(s => [s.settings.charge,s.settings.multiplicity]), [[0,1],[1,2]])
  assert.match(getInput(next.steps[0]), /PBE1PBE\/def2SVP Opt Freq SCRF=\(SMD,Solvent=Ethanol\) SCF=\(XQC,Tight\)\n\n.+\n\n0 1\n/)
  assert.match(getInput(next.steps[1]), /PBE1PBE\/def2SVP Opt NoSymm SCRF=\(Solvent=Ethanol\)\n\n.+\n\n1 2\n/)
  assert.equal(getStableInput(next.steps[0]), independent)
  assert.match(getStableInput(next.steps[1]), /PBE1PBE\/def2SVP NoSymm SCRF=\(Solvent=Ethanol\) Stable/)
  history.pop()
  assert.deepEqual(history, [original])
})

test('未选步骤不变，空选、不变及未知步骤不能入撤销栈', () => {
  const p = pair()
  const [a,b] = ids(p)
  const batch = createBatch(p)
  const changes = []
  const apply = next => changes.push(next)
  for (const [selected,patch] of [[[],{method:'HF'}], [[a],{}], [[a],{solvent:'Water'}]]) {
    const preview = batch.preview(selected,patch)
    assert.equal(preview.changed, 0)
    assert.throws(() => preview.commit(apply))
  }
  assert.throws(() => batch.preview([a,'missing'], {method:'HF'}), /步骤/)
  assert.equal(changes.length, 0)
  batch.preview([b], {basis:'def2TZVP'}).commit(apply)
  assert.equal(changes[0].steps[0], p.steps[0])
  assert.deepEqual(changes[0].steps[1].settings, {...p.steps[1].settings, basis:'def2TZVP'})
})

test('有冲突整批不写，解除选择后可恢复。免基组方法明确列出基组变更', () => {
  const p = pair(), [a,b] = ids(p)
  const batch = createBatch(p)
  const written = []
  const bad = batch.preview([a,b], {method:'RHF'})
  assert.match(bad.rows[1].issue, /RHF|单重态/)
  assert.equal(bad.conflicts, 1)
  assert.throws(() => bad.commit(next => written.push(next)))
  for (const patch of [{method:'PM6',basis:'def2SVP'}, {method:'HF\n%chk=x'}, {basis:'GenECP'},
    {basis:'6-31G(d) Opt'}, {solvent:'Unknown'}, {method:'G4'}]) {
    assert.throws(() => batch.preview([a],patch).commit(next => written.push(next)))
  }
  assert.equal(written.length, 0)
  batch.preview([a], {method:'RHF'}).commit(next => written.push(next))
  const free = batch.preview([b], {method:'PM6'})
  assert.equal(free.rows[1].after.basis, '')
  free.commit(next => written.push(next))
  assert.match(getInput(written[1].steps[1]), /#p PM6 Opt NoSymm/)
})

test('SCRF 保留各自的模型和其他选项，气相只移除简单溶剂项', () => {
  const p = pair()
  const step = p.steps[0]
  function update(route, solvent) {
    step.settings.route = route
    let next
    createBatch(p).preview([step.id], {solvent}).commit(value => {next=value})
    return next.steps[0].settings.route
  }
  assert.equal(update('Opt  SCRF=CPCM   NoSymm','Water'), 'Opt  SCRF=(CPCM,Solvent=Water)   NoSymm')
  assert.equal(update('Opt  SCRF=(SMD,Solvent=Water,NoIterative)   NoSymm','Acetone'),
    'Opt  SCRF=(SMD,Solvent=Acetone,NoIterative)   NoSymm')
  assert.equal(update('Opt,SCRF=(SMD,Solvent=Water),NoSymm','gas'), 'Opt,NoSymm')
  for (const route of ['Opt SCRF=PCM SCRF=SMD', 'Opt SCRF=(SMD,Solvent=Generic,Read)',
    'Opt SCRF=(PCM,Solvent=Water,Solvent=Ethanol)', 'Opt SCRF=(SMD,Solvent=1,2-Dichloroethane)',
    'Opt SCRF=(PCM,Solvent=Water', 'Opt Solvent=Acetone']) {
    assert.throws(() => update(route,'Benzene'), undefined, route)
  }
  assert.throws(() => update('Opt SCRF=(PCM,Solvent=Water,NoIterative)','gas'))
})

test('可定位 GJF 须单独确认，仅更新首段关键词，保留标题、换行、坐标和 Link1', () => {
  const p = pair()
  const [step] = p.steps
  const tail = '\r\n\r\nUnchanged\r\n\r\n0 1\r\nO 0 0 0\r\nH 0.757 0 0.586\r\nH -0.757 0 0.586\r\n\r\n--Link1--\r\n# HF/STO-3G SP\r\n\r\nnext\r\n\r\n0 1\r\nHe 0 0 0\r\n\r\n'
  const head = '%mem=2GB\r\n#p '
  step.raw = head + 'B3LYP/6-31G(d) Opt' + tail
  step.rawEdited = true
  step.autoResources = false
  Object.assign(step.settings, parseGjf(step.raw).settings)
  const before = structuredClone(p)
  const batch = createBatch(p)
  const changes = {method:'HF', solvent:'Water'}
  const unconfirmed = batch.preview(ids(p), changes)
  assert.match(unconfirmed.rows[0].issue, /原文/)
  assert.match(unconfirmed.rows[0].note, /Link1/)
  const written = []
  assert.throws(() => unconfirmed.commit(x => written.push(x)))
  assert.equal(written.length, 0)
  batch.preview(ids(p), changes, [step.id]).commit(x => written.push(x))
  assert.equal(getInput(written[0].steps[0]), head + 'HF/6-31G(d) Opt SCRF=(Solvent=Water)' + tail)
  assert.equal(written[0].steps[0].settings.route, 'Opt SCRF=(Solvent=Water)')
  assert.deepEqual(p, before)
})

test('原文锁定、原文与表单或画布冲突、未完成原文均明确列出，授权也不会覆盖', () => {
  const p = pair()
  const step = p.steps[0]
  const raw = getInput(step)
  step.rawEdited = true
  for (const [text, conflict] of [[raw, '画布冲突'], ['', ''], [raw.replace('B3LYP','HF'), ''],
    [raw.replace('Freq', 'Freq ! note'), ''], [raw.replace('0.757', '0.717'), '']]) {
    Object.assign(step, {raw:text, rawConflict:conflict})
    const before = structuredClone(p)
    const preview = createBatch(p).preview(ids(p), {method:'HF'}, [step.id])
    assert.match(preview.rows[0].issue, /原文|画布/)
    assert.throws(() => preview.commit(() => {throw new Error('不应提交')}), /原文|画布|冲突/)
    assert.deepEqual(p, before)
  }
})

test('约束专项仍能生成相同独立段，损坏的专项不能回落成普通草稿', () => {
  const base = water()
  const state = {rows:[{ids:['O1','H2'], action:'F'}]}
  const patch = visualPatch(base.steps[0], 'constraints', state)
  const p = editStep(base, {type:'update', id:base.activeId, patch})
  const before = structuredClone(p)
  let next
  createBatch(p).preview(ids(p), {method:'PBE1PBE',basis:'def2SVP'}).commit(value => {next=value})
  const reopened = validateProject(JSON.parse(JSON.stringify(next)))
  assert.deepEqual(reopened.steps[0].visual, p.steps[0].visual)
  assert.match(getInput(reopened.steps[0]), /PBE1PBE\/def2SVP Opt=ModRedundant[^]*\nB 1 2 F\n\n$/)
  assert.deepEqual(p,before)
  p.steps[0].visual.state.rows[0].ids[1] = 'H99'
  const rejected = createBatch(p).preview(ids(p), {method:'HF'})
  assert.equal(rejected.conflicts,1)
  assert.throws(() => rejected.commit(() => {}))
})

test('默认全选只纳入可改表单。安全原文单独授权，冲突原文始终只读', () => {
  const p = pair()
  const first = p.steps[0]
  first.raw = getInput(first)
  first.autoResources = false
  const batch = createBatch(p)
  assert.deepEqual(batch.formIds, [p.steps[1].id])
  assert.equal(batch.preview(batch.formIds, {method:'HF'}).rows[0].selected, false)
  first.rawConflict = '坐标待核对'
  const conflict = createBatch(p)
  assert.equal(conflict.preview(conflict.formIds, {}).rows[0].locked.includes('坐标待核对'), true)
})

test('切换溶剂后专项可重开，保留约束与原始任务，单次确认不能重复提交', () => {
  const base = water()
  const patch = visualPatch(base.steps[0], 'constraints', {rows:[{ids:['O1','H2'], action:'F'}]})
  const p = editStep(base, {type:'update', id:base.activeId, patch})
  const preview = createBatch(p).preview(ids(p), {solvent:'Methanol'})
  const history = []
  preview.commit(value => history.push(value))
  assert.throws(() => preview.commit(value => history.push(value)))
  assert.equal(history.length,1)
  const reopened = validateProject(JSON.parse(JSON.stringify(history[0])))
  assert.equal(reopened.steps[0].visual.original.route, 'Opt Freq SCRF=(Solvent=Methanol)')
  assert.equal(p.steps[0].visual.original.route,'Opt Freq')
  assert.match(getInput(reopened.steps[0]), /Opt=ModRedundant SCRF=\(Solvent=Methanol\)[^]*\nB 1 2 F\n\n$/)
})

test('气相变更不能静默消解模型冲突，基组变更不能脱离原有赝势段', () => {
  for (const [route,patch] of [
    ['Opt SCRF=(SMD,PCM,Solvent=Water)',{solvent:'gas'}],
    ['Opt SCRF=()',{solvent:'Methanol'}],
    ['Opt Pseudo=Read',{basis:'def2SVP'}],
    ['Opt ExtraBasis',{basis:'def2SVP'}],
    ['Counterpoise=2',{solvent:'Water'}]
  ]) {
    const p = water()
    p.steps[0].settings.route = route
    const preview = createBatch(p).preview(ids(p),patch)
    assert.equal(preview.conflicts,1,route)
    assert.equal(preview.changed,0,route)
  }
})

test('无法回读的 Z 矩阵或电荷行不会因首段授权而放行', () => {
  for (const body of ['0 1\nH\nH 1 R\n\nR 0.74', '0 1 1\nHe 0 0 0']) {
    const raw = '# HF/STO-3G SP\n\nTest\n\n' + body + '\n\n'
    const parsed = parseGjf(raw)
    const p = createProject('原文', {atoms:[],bonds:[]})
    const step = p.steps[0]
    step.raw = raw
    step.rawEdited = true
    for (const key of Object.keys(step.settings)) step.settings[key] = parsed.settings[key] ?? null
    const preview = createBatch(p).preview([step.id], {basis:'def2SVP'}, [step.id])
    assert.match(preview.rows[0].locked,/原文/)
    assert.equal(preview.conflicts,1)
  }
})
