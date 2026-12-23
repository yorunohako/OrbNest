import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createProject, addBranches, editStep, checkProject, validateProject, defaults,
  compatibleSource, structureIssue, projectStepIssues, displayStepName
} from '../ui/flow.mjs'
import { findSites, inferBonds } from '../ui/molecule.mjs'
import { glycerol } from './fixtures/molecules.mjs'
import { makeGjf, parseGjf } from '../ui/gjf.mjs'
import { editMolecule } from '../ui/builder-core.mjs'

// 用甘油测试分支，项目和历史记录在内存中构造。
const example = () => createProject('供氢位点', glycerol())
const update = (project, id, patch) => editStep(project, { type: 'update', id, patch })
const branchProject = () => {
  const project = example()
  return addBranches(project, findSites(project.steps[0].mol))
}
const active = p => p.steps.find(step => step.id === p.activeId)
const reopen = p => validateProject(JSON.parse(JSON.stringify(p)))
const gjf = s => makeGjf(s.mol, s.settings, 'step')

test('预设水的分支名与报错使用母体编号，导出的 GJF 仍按分支坐标顺序编号', () => {
  const mol = editMolecule({atoms:[],bonds:[]},{type:'fragment',fragment:'solvWater',ids:[]})
  const p = createProject('水',mol)
  const sites = findSites(mol)
  const next = reopen(addBranches(p,sites))
  const [root,a,b] = next.steps
  assert.deepEqual([a.name,b.name],['O1–H2','O1–H3'])
  assert.equal(a.site.h,root.mol.atoms[1].id)
  assert.deepEqual(a.mol.atoms,[mol.atoms[0],mol.atoms[2]])
  assert.deepEqual(parseGjf(gjf(a)).mol.atoms.map(atom => atom.id),['O1','H2'])
  assert.equal(structureIssue({...a,raw:gjf(a)}),'')
  assert.throws(() => addBranches(p,[sites[0],sites[0]]),/重复.*O1–H2/)
  assert.throws(() => addBranches(p,[sites[1]],[{charge:0,multiplicity:1}]),/O1–H3.*电子数/)
})

test('旧草稿只转换自动生成的位点名和副本后缀，保留自定名和缺失来源的名字', () => {
  const mol = editMolecule({atoms:[],bonds:[]},{type:'fragment',fragment:'solvWater',ids:[]})
  const [site] = findSites(mol)
  const legacy = site.o + '–' + site.h
  const step = {site,name:legacy}
  assert.equal(displayStepName(step,mol),'O1–H2')
  assert.equal(displayStepName(step),legacy)
  assert.equal(displayStepName(step,{atoms:[]}),legacy)
  assert.equal(displayStepName({...step,name:legacy+' · 后续 · 副本'},mol),'O1–H2 · 后续 · 副本')
  assert.equal(displayStepName({...step,name:legacy+' · 自定'},mol),legacy+' · 自定')
  assert.equal(displayStepName({...step,name:'水 · 优化'},mol),'水 · 优化')
  assert.equal(step.name,legacy)
})

// 隔开的合成 XHn 片段只用于验证键与项目 ID 映射，不代表实验构型。
function fragments(...elements) {
  const atoms = [], bonds = [], sites = []
  const nH = { C: 4, N: 3, S: 2, O: 2 }
  const length = { C: 1.09, N: 1.01, S: 1.34, O: 0.96 }
  const axes = [[1,1,1], [1,-1,-1], [-1,1,-1], [-1,-1,1]]
  for (const [i, element] of elements.entries()) {
    const o = '中心' + i
    const d = length[element] / Math.sqrt(3)
    atoms.push({ id: o, element, x: i * 6, y: 0, z: 0 })
    for (const [x, y, z] of axes.slice(0, nH[element])) {
      const h = '氢' + atoms.length
      atoms.push({ id: h, element: 'H', x: i * 6 + d * x, y: d * y, z: d * z })
      bonds.push({ a: h, b: o, order: 1 })
      sites.push({ o, h })
    }
  }
  return { mol: { atoms, bonds }, sites }
}

test('单独的 N–H、S–H、C–H 和混合分子可逐个去氢，保留原子 ID 与剩余位点', () => {
  for (const elements of [['N'], ['S'], ['C'], ['N','S','C','O']]) {
    const { mol, sites } = fragments(...elements)
    const p = createProject('自定义手绘', mol)
    const states = sites.map(() => ({ charge: 0, multiplicity: 2 }))
    const branches = addBranches(p, sites, states)
    assert.equal(branches.steps.length, sites.length + 1)
    assert.deepEqual(active(p).mol, mol)
    for (const [i, s] of branches.steps.slice(1).entries()) {
      const { o, h } = sites[i]
      assert.deepEqual(s.site, { o, h })
      assert.equal(s.name, o + '–' + h)
      assert.deepEqual(s.mol.atoms, mol.atoms.filter(a => a.id !== h))
      assert.deepEqual(s.mol.bonds, mol.bonds.filter(b => b.a !== h))
      assert.ok(compatibleSource(s, active(p)))
      assert.equal(s.settings.multiplicity, 2)
    }
    for (const s of branches.steps) s.raw = gjf(s)
    assert.deepEqual(checkProject(reopen(branches)), [])
  }
})

test('同一 N 上不同 H 各有独立来源，重排不串分支，循环只影响本支', () => {
  const { mol, sites } = fragments('N')
  const p = addBranches(createProject('手绘', mol), sites)
  const [root, a, b] = p.steps
  assert.throws(() => addBranches({ ...p, activeId: root.id }, [sites[1]]), /重复/)
  assert.throws(() => update(p, a.id, { parentId: b.id }), /分支/)
  const added = editStep(p, { type: 'add', id: a.id })
  const moved = editStep(added, { type: 'move', id: added.activeId, direction: 1 })
  assert.equal(active(moved).parentId, a.id)
  assert.deepEqual(checkProject(reopen(moved)), [])
  const cyclic = update(moved, a.id, { parentId: moved.activeId })
  const issues = projectStepIssues(cyclic.steps)
  assert.match(issues.get(a.id), /循环/)
  assert.match(issues.get(moved.activeId), /循环/)
  assert.equal(issues.has(b.id), false)
})

test('非氧供氢原子被替换或余氢换位后，旧分支不再匹配原始母体', () => {
  const { mol, sites } = fragments('N', 'S', 'C')
  const p = addBranches(createProject('手绘', mol), [sites[0]])
  const [root, branch] = p.steps
  const altered = structuredClone(mol)
  altered.atoms[0].element = 'C'
  const changed = update(p, root.id, { mol: altered })
  assert.match(projectStepIssues(changed.steps).get(branch.id), /原子/)
  assert.equal(compatibleSource(branch, active(changed)), false)
  assert.throws(() => editStep(changed, { type: 'add', id: branch.id }), /母体/)
  const rewritten = structuredClone(branch.mol)
  rewritten.bonds[0].b = sites.at(-1).o
  const wrong = update(p, branch.id, { mol: rewritten })
  assert.equal(compatibleSource(active(wrong), root), false)
  assert.match(projectStepIssues(wrong.steps).get(branch.id), /位点/)
  const stale = structuredClone(branch.mol)
  stale.atoms[1].z += 4
  assert.match(structureIssue({ ...branch, mol: stale, raw: gjf({ ...branch, mol: stale }) }), /位点/)
})

test('显式键支持没有推断半径的元素，坐标没有提供成键信息时不能凭空去氢', () => {
  const raw = '# HF/STO-3G Geom=Connectivity\n\ntest\n\n0 2\nFe 0 0 0\nH 0 0 1.5\n\n1 2 1.0\n2\n\n'
  const { mol, settings } = parseGjf(raw)
  const site = { o: 'Fe1', h: 'H2' }
  const base = createProject('显式键', mol)
  const p = update(base, base.activeId, { raw, settings })
  const next = addBranches(p, [site])
  assert.deepEqual(checkProject(reopen(next)), [])
  assert.deepEqual(active(next).mol.atoms.map(a => a.id), ['Fe1'])
  assert.equal(active(next).settings.multiplicity, null)
  const inferred = { atoms: mol.atoms, bonds: inferBonds(mol.atoms) }
  assert.throws(() => addBranches(createProject('仅坐标', inferred), [site]), /位点/)
})

test('结果核验按 ID 隔离同名步骤，并沿来源传递冲突及循环', () => {
  const base = branchProject()
  const [root, a, b] = base.steps
  const next = editStep(base, { type: 'add', id: a.id })
  const tail = editStep(next, { type: 'add', id: next.activeId })
  const steps = tail.steps.map(s => ({ ...s, name: '同名' })).reverse()
  const first = steps.find(s => s.id === a.id)
  assert.equal(projectStepIssues(steps).size, 0)
  first.rawConflict = '坐标冲突'
  const conflict = projectStepIssues(steps)
  for (const id of [a.id, next.activeId, tail.activeId]) assert.match(conflict.get(id), /坐标冲突/)
  assert.equal(conflict.has(b.id), false)
  assert.equal(conflict.has(root.id), false)
  first.rawConflict = ''
  first.parentId = next.activeId
  const cycle = projectStepIssues(steps)
  for (const id of [a.id, next.activeId, tail.activeId]) assert.match(cycle.get(id), /循环/)
  assert.equal(cycle.has(b.id), false)
  first.parentId = root.id
  first.raw = gjf(b)
  assert.match(projectStepIssues(steps).get(tail.activeId), /位点/)
  first.raw = ''
  const removed = steps.filter(s => s.id !== root.id)
  const detached = projectStepIssues(removed)
  for (const s of removed) assert.match(detached.get(s.id), /母体/)
  assert.equal(projectStepIssues(steps).size, 0)
})

test('不完整步骤及不兼容来源不掩盖其他步骤的判断', () => {
  const p = branchProject()
  const [, a, b] = p.steps
  a.parentId = b.id
  const invalid = { id: 'bad', name: '未完成' }
  const issues = projectStepIssues([...p.steps, invalid])
  assert.match(issues.get(a.id), /不兼容/)
  assert.ok(issues.get(invalid.id))
  assert.equal(issues.has(b.id), false)
})

test('初始母体、稳定性草稿和可重开的空白或不完整设置', () => {
  const mol = glycerol()
  const p = createProject('构象', mol)
  assert.equal(p.version, 1)
  assert.equal(p.steps.length, 1)
  const step = active(p)
  assert.equal(step.parentId, null)
  assert.equal(step.originId, null)
  assert.equal(step.site, null)
  assert.equal(step.locked, false)
  assert.equal(step.raw, '')
  assert.deepEqual(step.settings, {
    charge: 0, multiplicity: 1, cores: 4, memMB: 4096,
    method: 'B3LYP', basis: '6-31G(d)', route: 'Opt Freq'
  })
  assert.deepEqual(defaults, step.settings)
  assert.deepEqual(step.stable, { parentId: step.id, route: 'Stable=Opt', raw: '' })
  mol.atoms.pop()
  assert.equal(step.mol.atoms.length, 14)
  assert.deepEqual(reopen(p), p)

  const empty = createProject('检查点输入', { atoms: [], bonds: [] })
  const draft = update(empty, empty.activeId, {
    settings: { charge: null, cores: null, method: '', basis: null }, raw: '# Geom=AllCheck\n\n'
  })
  assert.deepEqual(reopen(draft), draft)
})

test('三个互不干扰的去氢分支可从原始母体编号回溯，设置与记录保留', () => {
  const before = example()
  before.custom = { note: '项目' }
  before.records.push({ id: 'run', label: '测试', source: 'test.log', branch: 'A', active: true })
  const root = active(before)
  root.settings.cores = 8
  root.raw = gjf(root)
  root.settings.extra = ['溶剂']
  const sites = findSites(root.mol)
  const p = addBranches(before, sites)
  const branches = p.steps.slice(1)
  assert.equal(before.steps.length, 1)
  assert.equal(p.steps[0].mol.atoms.length, 14)
  assert.deepEqual(branches.map(s => s.mol.atoms.length), [13, 13, 13])
  assert.deepEqual(branches.map(s => s.site.h), ['H7', 'H11', 'H14'])
  assert.deepEqual(branches.map(s => s.name), ['O1–H7', 'O4–H11', 'O6–H14'])
  assert.equal(active(p), branches[0])
  for (const [i, s] of branches.entries()) {
    assert.equal(s.parentId, root.id)
    assert.equal(s.originId, root.id)
    assert.equal(s.raw, '')
    assert.equal(s.stable.parentId, s.id)
    assert.deepEqual(s.settings, { ...root.settings, multiplicity: 2 })
    assert.deepEqual(s.mol.atoms, root.mol.atoms.filter(a => a.id !== sites[i].h))
  }
  const edited = update(p, branches[0].id, {
    settings: { cores: 2 }, stable: { raw: '稳定性草稿' }, note: { custom: true }
  })
  assert.equal(active(edited).settings.cores, 2)
  assert.equal(active(edited).stable.route, 'Stable=Opt')
  assert.equal(active(edited).stable.raw, '稳定性草稿')
  assert.equal(edited.steps[2].settings.cores, 8)
  assert.equal(active(p).settings.cores, 8)
  assert.deepEqual(edited.records, before.records)
  assert.deepEqual(edited.custom, before.custom)
  assert.deepEqual(reopen(edited), edited)
  assert.deepEqual(checkProject(edited), [])
})

test('从选中的自定义母体生成，拒绝重复、无效位点及从分支再次去氢', () => {
  const p = example()
  const copy = editStep(p, { type: 'copy', id: p.activeId })
  const mol = structuredClone(active(copy).mol)
  const changed = update(copy, copy.activeId, { mol, settings: { charge: 1, multiplicity: 2 } })
  const [site] = findSites(mol)
  const branch = addBranches(changed, [site])
  assert.equal(active(branch).originId, copy.activeId)
  assert.equal(active(branch).settings.charge, 1)
  assert.equal(active(branch).settings.multiplicity, null)
  const confirmed = addBranches(changed, [site], [{charge:1, multiplicity:3}])
  assert.equal(active(confirmed).settings.multiplicity, 3)
  assert.throws(() => addBranches(changed, [site], [{charge:1,multiplicity:2}]), /电子数/)
  assert.match(active(branch).name, /O1.*H7/)
  assert.throws(() => addBranches(changed, [site, site]), /重复/)
  assert.throws(() => addBranches(changed, [site, { o: 'O4', h: 'H7' }]), /位点/)
  assert.throws(() => addBranches(branch, [site]), /母体/)
  assert.throws(() => addBranches({ ...branch, activeId: copy.activeId }, [site]), /重复/)
  assert.deepEqual(checkProject(branch), [])
})

test('跨过其他分支重排，同一位点自动继承最近来源，手动锁定可恢复自动', () => {
  const p = branchProject()
  const [root, a, b] = p.steps
  const next = editStep(p, { type: 'add', id: a.id, patch: { name: '后续' } })
  const second = active(next)
  assert.equal(second.name, '后续')
  assert.equal(second.parentId, a.id)
  const across = editStep(next, { type: 'move', id: second.id, direction: 1 })
  assert.equal(across.steps[2].id, b.id)
  assert.equal(active(across).parentId, a.id)
  const moved = editStep(next, { type: 'move', id: second.id, direction: -1 })
  assert.equal(active(moved).parentId, root.id)
  assert.equal(moved.steps[2].parentId, second.id)
  assert.equal(active(next).parentId, a.id) // 撤销恢复到持有的上一份项目
  assert.deepEqual(checkProject(reopen(moved)), [])
  const locked = update(across, second.id, { parentId: root.id })
  assert.equal(active(locked).locked, true)
  const reordered = editStep(locked, { type: 'move', id: second.id, direction: -1 })
  assert.equal(active(reopen(reordered)).parentId, root.id)
  const copied = editStep(locked, { type: 'copy', id: second.id })
  assert.equal(active(copied).parentId, root.id)
  assert.equal(active(copied).locked, true)
  assert.notEqual(active(copied).id, second.id)
  assert.equal(active(copied).stable.parentId, copied.activeId)
  const unlocked = update(reopen(copied), copied.activeId, { locked: false })
  assert.equal(active(unlocked).parentId, second.id)
  assert.deepEqual(checkProject(unlocked), [])
})

test('两个独立母体的原子编号相同时也不能相互继承', () => {
  const p = branchProject()
  const other = branchProject()
  p.steps.push(...other.steps)
  const [root, firstA] = other.steps
  const edited = update(p, root.id, { name: '另一个母体' })
  assert.equal(active(edited).parentId, null)
  assert.equal(edited.steps.find(s => s.id === firstA.id).parentId, root.id)
  assert.throws(() => update(p, firstA.id, { parentId: p.steps[1].id }), /分支/)
  assert.throws(() => update(p, root.id, { parentId: p.steps[0].id }), /分支/)
  assert.deepEqual(checkProject(reopen(edited)), [])
})

test('移除保留手动来源和历史，断开引用、跨位点、循环和原子身份冲突均可检查', () => {
  const p = branchProject()
  const [root, a, b] = p.steps
  const next = editStep(p, { type: 'add', id: a.id })
  const fixed = update(next, next.activeId, { parentId: a.id })
  const removed = editStep(fixed, { type: 'remove', id: a.id })
  assert.equal(removed.steps.find(s => s.id === next.activeId).parentId, a.id)
  assert.match(checkProject(reopen(removed)).join(), /来源.*(缺失|不存在|丢失)/)
  const lost = editStep(p, { type: 'remove', id: root.id })
  assert.match(checkProject(reopen(lost)).join(), /母体/)
  assert.match(checkProject(update(next, a.id, { parentId: next.activeId })).join(), /循环/)
  const invalid = structuredClone(p)
  invalid.steps[1].parentId = b.id
  assert.match(checkProject(invalid).join(), /分支|位点/)
  const wrong = structuredClone(p)
  wrong.steps[1].mol = wrong.steps[2].mol
  assert.match(checkProject(wrong).join(), /位点|原子/)
  assert.deepEqual(checkProject(p), [])
})

test('编辑拒绝不存在的步骤或非法动作，最后一步不能移除', () => {
  const p = example()
  const id = p.activeId
  for (const action of [
    { type: 'update', id: '已删除', patch: {} }, { type: 'remove', id },
    { type: 'move', id, direction: 2 }, { type: 'unknown', id },
    { type: 'update', id, patch: { id: '替换身份' } }
  ]) assert.throws(() => editStep(p, action))
  assert.deepEqual(editStep(p, { type: 'move', id, direction: -1 }), p)
})

test('新建后续移除旧原文编辑标记，复制仍保留手工原文与扩展字段', () => {
  const p = example()
  const raw = { raw: gjf(active(p)), rawEdited: true, rawConflict: '', custom: 42 }
  const edited = update(p, p.activeId, { ...raw, stable: raw })
  const added = editStep(edited, { type: 'add', id: edited.activeId })
  for (const draft of [active(added), active(added).stable]) {
    assert.equal(draft.raw, '')
    assert.ok(!draft.rawEdited && !draft.rawConflict)
    assert.equal(draft.custom, 42)
  }
  const copy = editStep(edited, { type: 'copy', id: edited.activeId })
  for (const draft of [active(copy), active(copy).stable]) {
    assert.equal(draft.raw, raw.raw)
    assert.equal(draft.rawEdited, true)
    assert.equal(draft.rawConflict, '')
    assert.equal(draft.custom, 42)
  }
})

test('原文冲突、坐标不可用或画布过期时禁止派生，仍能复制并保留原文', () => {
  const p = example()
  const root = active(p)
  const [site] = findSites(root.mol)
  const raw = gjf(root)
  for (const patch of [
    { raw, rawConflict: '原文与画布冲突' },
    { raw: '', rawEdited: true },
    { raw: raw.replace(String(root.mol.atoms[0].x), 'NaN') },
    { raw: raw.replace(String(root.mol.atoms[0].x), String(root.mol.atoms[0].x + 0.01)) },
    { raw: '%chk=old.chk\n# HF/STO-3G Geom=AllCheck\n\n' },
    { raw: '%chk=old.chk\n# HF/STO-3G Geom=Check\n\ntest\n\n0 1\n\n' }
  ]) {
    const changed = update(p, p.activeId, patch)
    assert.throws(() => addBranches(changed, [site]), /原文|坐标/)
    assert.throws(() => editStep(changed, { type: 'add', id: root.id }), /原文|坐标/)
    assert.match(checkProject(reopen(changed)).join(), /原文|坐标/)
    const copy = active(editStep(changed, { type: 'copy', id: root.id }))
    assert.equal(copy.raw, patch.raw)
    assert.equal(copy.rawConflict, patch.rawConflict)
  }
  const noMol = createProject('检查点', { atoms: [], bonds: [] })
  active(noMol).raw = '%chk=old.chk\n# HF/STO-3G Geom=AllCheck\n\n'
  assert.deepEqual(checkProject(noMol), [])
  assert.throws(() => editStep(noMol, { type: 'add', id: noMol.activeId }), /坐标/)
})

test('按原子顺序将原文坐标映射到缺号的母体 ID，识别错贴另一支的坐标', () => {
  const p = branchProject()
  const [root, a, b] = p.steps
  assert.ok(compatibleSource(a, root))
  assert.equal(compatibleSource(a, b), false)
  assert.equal(compatibleSource(a, a), false)
  for (const s of p.steps) s.raw = gjf(s)
  assert.deepEqual(checkProject(reopen(p)), [])
  assert.equal(structureIssue(a, parseGjf(a.raw)), '')
  a.raw = b.raw
  assert.match(checkProject(p).join(), /O–H|位点/)
  a.mol.atoms = b.mol.atoms.map((atom, i) => ({ ...atom, id: a.mol.atoms[i].id }))
  assert.match(checkProject(reopen(p)).join(), /O–H|位点/)
  assert.throws(() => editStep(p, { type: 'add', id: a.id }), /O–H|位点/)
  a.mol.bonds = inferBonds(a.mol.atoms)
  assert.match(checkProject(reopen(p)).join(), /位点/)
  assert.throws(() => editStep(p, { type: 'add', id: a.id }), /位点/)
})

test('显式连接表忽略键的方向与顺序，检查键级及冻结状态', () => {
  const a = active(branchProject())
  const parsed = parseGjf(gjf(a))
  const rowId = new Map(a.mol.atoms.map((atom, i) => [atom.id, parsed.mol.atoms[i].id]))
  parsed.mol.bondsInferred = false
  parsed.mol.bonds = a.mol.bonds.map(({ a, b, order }) => ({ a: rowId.get(b), b: rowId.get(a), order })).reverse()
  assert.equal(structureIssue(a, parsed), '')
  parsed.mol.atoms[0].freeze = -1
  assert.match(structureIssue(a, parsed), /冻结/)
  parsed.mol.atoms[0].freeze = 0
  assert.equal(structureIssue(a, parsed), '')
  parsed.mol.bonds.find(b => b.a.startsWith('C') && b.b.startsWith('C')).order = 2
  assert.match(structureIssue(a, parsed), /连接表|键级/)
})

test('显式连接表按原文派生，未识别连接表阻断后续，空白草稿仍可添加', () => {
  const blank = createProject('空白', { atoms: [], bonds: [] })
  assert.equal(editStep(blank, { type: 'add', id: blank.activeId }).steps.length, 2)
  const raw = '# HF/STO-3G Geom=Connectivity\n\nwater\n\n0 1\nO 0 0 0\nH .96 0 0\nH -.24 .93 0\n\n1 3 1.0\n2\n3\n\n'
  const input = text => {
    const { mol, settings } = parseGjf(text)
    const p = createProject('显式连接', mol)
    return update(p, p.activeId, { raw: text, settings })
  }
  const p = input(raw)
  assert.deepEqual(checkProject(p), [])
  const next = addBranches(p, [{ o: 'O1', h: 'H3' }])
  assert.deepEqual(checkProject(next), [])
  assert.equal(active(next).mol.bonds.length, 0)
  const distant = input(raw.replace('-.24 .93', '0 8'))
  assert.throws(() => addBranches(distant, [{ o: 'O1', h: 'H3' }]), /O–H|位点/)
  const bad = input(raw.replace('1 3 1.0', '1 3 1.5'))
  assert.throws(() => editStep(bad, { type: 'add', id: bad.activeId }), /连接表/)
})

test('母体原文已把氢移远时拒用过期的键，手绘显式键无原文时仍可编辑', () => {
  const water = {
    atoms: [
      { id: 'O1', element: 'O', x: 0, y: 0, z: 0 },
      { id: 'H2', element: 'H', x: 0, y: 0, z: 8 },
      { id: 'H3', element: 'H', x: 0.96, y: 0, z: 0 }
    ],
    bonds: [{ a: 'O1', b: 'H2', order: 1 }, { a: 'O1', b: 'H3', order: 1 }]
  }
  const p = createProject('手绘', water)
  assert.deepEqual(checkProject(p), [])
  const sites = findSites(water)
  assert.equal(addBranches(p, sites).steps.length, 3)
  const withText = update(p, p.activeId, { raw: gjf(active(p)) })
  assert.match(checkProject(withText).join(), /O–H|位点/)
  assert.throws(() => addBranches(withText, [sites[1]]), /O–H|位点/)
})

test('编辑中拒绝串用别的位点，来源丢失的外部草稿可诊断并恢复自动继承', () => {
  const p = branchProject()
  const [root, a, b] = p.steps
  assert.throws(() => update(p, a.id, { parentId: b.id }), /位点|分支/)
  a.parentId = null
  a.locked = true
  assert.match(checkProject(reopen(p)).join(), /来源/)
  const restored = update(p, a.id, { locked: false })
  assert.equal(active(restored).parentId, root.id)
  assert.deepEqual(checkProject(restored), [])
})

test('外部项目拒绝损坏结构、错误字段、重复 ID 及不合法原子', () => {
  const p = branchProject()
  const mutate = [
    x => { x.version = 2 }, x => { x.goal = {} }, x => { x.name = [] },
    x => { x.steps = [] }, x => { x.activeId = 'lost' },
    x => { x.steps[1].id = x.steps[0].id }, x => { x.steps[0].raw = 1 },
    x => { x.steps[0].settings.cores = '4' }, x => { x.steps[1].settings.route = [] },
    x => { x.steps[0].stable.parentId = x.steps[1].id },
    x => { x.steps[1].site.h = 24 }, x => { x.steps[1].originId = null },
    x => { x.steps[1].parentId = [] }, x => { x.steps[1].locked = 'false' },
    x => { x.steps[0].mol.atoms[1].x = Infinity },
    x => { x.steps[0].mol.bonds[0].a = 'missing' },
    x => { x.records = {} }, x => { x.records = [null] },
    x => { x.records = Array(2).fill({ id: 'x', source: '', label: 'x', branch: '', active: false }) }
  ]
  for (const corrupt of mutate) {
    const copy = structuredClone(p)
    corrupt(copy)
    assert.throws(() => validateProject(copy), String(corrupt))
  }
  assert.throws(() => validateProject(null))
})
