import assert from 'node:assert/strict'
import test from 'node:test'
import { editMolecule as edit, measureGeometry } from '../ui/builder-core.mjs'
import { findHydrogenSites, readXyz } from '../ui/molecule.mjs'
import * as checks from '../ui/structure-check.mjs'

const empty = { atoms:[], bonds:[] }
const preset = fragment => edit(empty,{type:'fragment',fragment})
const heavy = fragment => edit(preset(fragment),{type:'removeHydrogens'})
const singlet = {charge:0, multiplicity:1}
const step = (mol,settings = singlet) => ({mol,settings})
const hydrogenate = {type:'addHydrogens'}
const atom = (id,element,x,y=0,z=0) => ({id,element,x,y,z})
const bond = (a,b,order=1) => ({a,b,order})
const chain = () => ({
  atoms:[atom('A','C',0,1),atom('B','C',0),atom('C','C',1),atom('D','C',1,0,1),atom('E','C',2,1,1)],
  bonds:[bond('A','B'),bond('B','C'),bond('C','D'),bond('D','E')]
})

test('步骤的总电荷与自旋覆盖单原子的中性价态，拒绝时不改结构或设置', () => {
  const mol = heavy('solvEthanol')
  for (const settings of [
    {charge:-1,multiplicity:2}, {charge:2,multiplicity:1}, {charge:0,multiplicity:3},
    {charge:null,multiplicity:1}, {charge:0,multiplicity:0}, {charge:0,multiplicity:null},
  ]) {
    const saved = structuredClone({mol,settings})
    assert.throws(() => edit(mol,hydrogenate,{settings}), /电荷|多重度|电子态/)
    assert.deepEqual({mol,settings},saved)
  }
})

test('坐标推断的单键不当作确定的键级，手工改一个键仍保留来源', () => {
  const mol = readXyz('2\nC2\nC 0 0 0\nC 1.34 0 0')
  const saved = structuredClone(mol)
  assert.throws(() => edit(mol,hydrogenate),/推断/)
  const changed = edit(mol,{type:'bond',ids:['C1','C2'],order:2})
  assert.equal(changed.bondsInferred,true)
  assert.throws(() => edit(changed,hydrogenate),/推断/)
  assert.deepEqual(mol,saved)
})

test('锁定冲突涵盖未选中的支链、批量移动、替换和删除', () => {
  const mol = chain(), saved = structuredClone(mol)
  for (const operation of [
    {type:'geometry',ids:['A','B'],value:1.5},
    {type:'geometry',ids:['A','B','C'],value:120},
    {type:'geometry',ids:['A','B','C','D'],value:-155},
    {type:'position',ids:['E'],position:[0,1,2]},
    {type:'translate',delta:[1,0,0]}, {type:'rotate',angle:60,axis:'z'},
    {type:'replace',ids:['A','E'],element:'N'}, {type:'delete',ids:['E']}, {type:'clear'}
  ]) {
    assert.throws(() => edit(mol,operation,{locks:['E']}),/锁定/)
    assert.deepEqual(mol,saved)
  }
  const turn = edit(mol,{type:'geometry',ids:['A','B','C','D'],value:-155},{locks:['A','B','C']})
  assert.deepEqual(turn.atoms.slice(0,3),saved.atoms.slice(0,3))
  assert.ok(Math.abs(measureGeometry(turn,['A','B','C','D']) + 155) < 1e-6)
})

test('锁定的氢即使由去氢或接枝隐式移除也会阻止整次操作', () => {
  const mol = preset('methyl'), saved = structuredClone(mol)
  const {o,h} = findHydrogenSites(mol)[0]
  for (const op of [{type:'removeHydrogens',ids:[o]}, {type:'fragment',fragment:'hydroxyl',ids:[o]}])
    assert.throws(() => edit(mol,op,{locks:[h]}),/锁定/)
  assert.deepEqual(mol,saved)
})

test('整理几何把锁点当作固定边界，只有锁点时拒绝', () => {
  const mol = {atoms:[atom('A','C',-1),atom('B','C',3)],bonds:[bond('A','B')]}
  const next = edit(mol,{type:'tidy'},{locks:['A']})
  assert.deepEqual(next.atoms[0],mol.atoms[0])
  assert.ok(Math.abs(next.atoms[1].x - .54) < 1e-6)
  assert.throws(() => edit(mol,{type:'tidy',ids:['A']},{locks:['A']}),/锁定/)
  assert.throws(() => edit(mol,{type:'tidy'},{locks:['A','B']}),/锁定/)
})

test('乙醇按明确键级补 3、2、1 个氢，保留坐标、电荷和自旋', () => {
  const mol = heavy('solvEthanol'), settings = {...singlet}
  const saved = structuredClone({mol,settings})
  const filled = edit(mol,hydrogenate,{settings})
  assert.deepEqual(filled.atoms.slice(0,3),saved.mol.atoms)
  assert.deepEqual(findHydrogenSites(filled).map(s => s.o),
    [0,0,0,1,1,2].map(i => mol.atoms[i].id))
  assert.deepEqual({mol,settings},saved)
  assert.deepEqual(checks.checkStructure(step(filled)),[])
  const pending = checks.checkStructure(step(mol))
  assert.deepEqual(pending.map(p => p.ids),mol.atoms.map(a => [a.id]))
  assert.ok(pending.every(p => p.level === 'warning' && /价态/.test(p.message)))
})

test('两种明确苯环写法均只补六个氢，孤立芳香键提示键级需复核', () => {
  const ring = heavy('benzene')
  for (const order of ['alternating','aromatic']) {
    if (order === 'aromatic') for (const b of ring.bonds) b.order = 4
    const full = edit(ring,hydrogenate)
    assert.equal(findHydrogenSites(full).length,6)
    assert.deepEqual(checks.checkStructure(step(full)),[])
  }
  ring.bonds.pop()
  assert.throws(() => edit(ring,hydrogenate),/键级|芳香/)
  assert.ok(checks.checkStructure(step(ring)).some(p => /键级|芳香/.test(p.message)))
})

test('推断键和未解析的连接表都需复核，不能给出错误的确定价态', () => {
  const mol = readXyz('2\nCO\nC 0 0 0\nO 1.14 0 0')
  const issues = checks.checkStructure(step(mol))
  assert.ok(issues.some(p => p.level === 'warning' && /推断/.test(p.message)))
  assert.ok(!issues.some(p => /缺氢|价态不足/.test(p.message)))
  const unresolved = step({...mol,bondsInferred:false,connectivityUnresolved:true})
  assert.throws(() => checks.guardEdit(unresolved,hydrogenate,[]),/连接表/)
  assert.ok(checks.checkStructure(unresolved).some(p => p.level === 'error' && /连接表/.test(p.message)))
})

test('钙氧配位不报告重叠，仅选氧也不按中性规则补氢。真实重叠能按 ID 定位', () => {
  const mol = {atoms:[atom('metal','Ca',0),atom('oxygen','O',2.3)],bonds:[bond('metal','oxygen')]}
  const before = structuredClone(mol)
  const issues = checks.checkStructure(step(mol))
  assert.ok(issues.some(p => p.ids.includes('metal') && /配位/.test(p.message)))
  assert.ok(!issues.some(p => p.level === 'error' || /重叠|缺氢/.test(p.message)))
  assert.throws(() => edit(mol,{...hydrogenate,ids:['oxygen']}),/配位/)
  assert.deepEqual(mol,before)
  const close = edit(mol,{type:'position',ids:['oxygen'],position:[0,.09,.12]})
  const overlap = checks.checkStructure(step(close)).find(p => /重叠/.test(p.message))
  assert.equal(overlap.level,'error')
  assert.match(overlap.message,/0\.15.*Å/)
  assert.deepEqual(overlap.ids,['metal','oxygen'])
})

test('已成键与未成键的过近重原子都需提示，不能误报正常氢分子', () => {
  for (const bonds of [[],[bond('left','right')]]) {
    const mol = {atoms:[atom('left','C',0),atom('right','C',.7)],bonds}
    assert.ok(checks.checkStructure(step(mol)).some(p => p.level === 'error' && /重叠/.test(p.message)))
    assert.throws(() => checks.guardEdit(step(mol),hydrogenate),/重叠/)
  }
  const h2 = {atoms:[atom('one','H',0),atom('two','H',.74)],bonds:[bond('one','two')]}
  assert.deepEqual(checks.checkStructure(step(h2)),[])
})

test('重叠定位顺序与原子表一致，跨越负坐标和空间分区的近邻各只报一次', () => {
  const mol = {atoms:[atom('first','O',.02,-.01,1.65),atom('second','C',-.03,.04,1.68),
    atom('third','C',-.17,0,-.05),atom('fourth','H',.22,.04,.05)],bonds:[]}
  const issues = checks.checkStructure(step(mol)).filter(p => /重叠/.test(p.message))
  assert.deepEqual(issues.map(p => p.ids),[['first','second'],['third','fourth']])
})

test('自由基和局部电荷即使不在选区也保护，过价和桥氢保留可定位信息', () => {
  for (const [marker,why] of [[{radical:1},/自由基/],[{formalCharge:1},/电荷/]]) {
    const mol = heavy('solvEthanol')
    Object.assign(mol.atoms[0],marker)
    const saved = structuredClone(mol)
    assert.throws(() => edit(mol,{...hydrogenate,ids:[mol.atoms[2].id]}),why)
    assert.ok(checks.checkStructure(step(mol)).some(p => why.test(p.message) && p.ids.includes(mol.atoms[0].id)))
    assert.deepEqual(mol,saved)
  }
  for (const element of ['H','O']) {
    const mol = {atoms:[atom('a','C',-1.2),atom('x',element,0),atom('b','C',1.2)],
      bonds:[bond('a','x'),bond('x','b',element === 'O' ? 2 : 1)]}
    assert.ok(checks.checkStructure(step(mol)).some(p => p.ids.includes('x') && /归属|价态/.test(p.message)))
    assert.throws(() => edit(mol,hydrogenate),/归属|价态/)
  }
})

test('按当前电子数检查多重度和总电荷，已标记的自由基不假定闭壳层', () => {
  const mol = preset('radMethyl')
  for (const [multiplicity,expected] of [[1,'error'],[2,'warning']]) {
    const issues = checks.checkStructure(step(mol,{charge:0,multiplicity}))
    assert.ok(issues.some(p => p.level === expected && /电子数|自旋|多重度/.test(p.message)))
    if (multiplicity === 2) assert.ok(!issues.some(p => p.level === 'error'))
  }
  const ca = preset('ionCalcium')
  const issues = checks.checkStructure(step(ca,{charge:2,multiplicity:1}))
  assert.ok(issues.some(p => /电荷/.test(p.message)) && !issues.some(p => p.level === 'error'))
  assert.ok(checks.checkStructure(step(ca)).some(p => /形式电荷/.test(p.message)))
  assert.ok(checks.checkStructure(step(ca,{charge:2,multiplicity:null})).some(p => p.level === 'error'))
})

test('按身份校验编辑候选，调序无影响，任何坐标改变和身份替换均拒绝', () => {
  const mol = chain(), next = structuredClone(mol)
  next.atoms.reverse()
  assert.doesNotThrow(() => checks.assertLocks(mol,next,['B']))
  next.atoms[3].z = 1e-12
  assert.throws(() => checks.assertLocks(mol,next,['B']),/锁定/)
  next.atoms[3].z = 0
  next.atoms[3].element = 'N'
  assert.throws(() => checks.assertLocks(mol,next,['B']),/锁定/)
  assert.throws(() => checks.guardEdit(step(mol),{type:'translate',delta:[0,0,1]},['C']),/锁定/)
})

test('结构检查中的定位选中原始 ID，关闭和无问题状态都不改变原选区', t => {
  function element(tag) {
    return {
      tag, style:{}, children:[], setAttribute(k,v) {this[k]=v},
      append(...nodes) { this.children.push(...nodes) },
      showModal() { this.open = true },
      close() { this.open = false; this.onclose?.() },
      remove() { this.removed = true }
    }
  }
  const original = globalThis.document
  t.after(() => { if (original) globalThis.document = original; else delete globalThis.document })
  const body = element('body')
  globalThis.document = {body,createElement:element}
  const selections = []
  const select = ids => selections.push(ids)
  const buttons = el => el.tag === 'button' ? [el] : el.children.flatMap(buttons)
  const mol = {atoms:[atom('Br_001122334455','Br',0),atom('H-site','H',.10)],bonds:[bond('Br_001122334455','H-site')]}
  const before = structuredClone(mol)
  checks.openChecks(step(mol),select,assert.fail)
  const dialog = body.children.at(-1)
  assert.equal(dialog.open,true)
  buttons(dialog).find(b => /定位/.test(b.textContent)).onclick()
  assert.deepEqual(selections,[['Br_001122334455','H-site']])
  assert.equal(dialog.open,false)
  assert.deepEqual(mol,before)
  checks.openChecks(step(preset('solvEthanol')),select,assert.fail)
  const clear = body.children.at(-1)
  assert.ok(!buttons(clear).some(b => /定位/.test(b.textContent)))
  clear.close()
  assert.equal(selections.length,1)
  const water = preset('solvWater')
  const [o,h2,h3] = water.atoms
  const branch = edit(water,{type:'delete',ids:[h2.id]})
  Object.assign(branch.atoms[1],{x:o.x,y:o.y,z:o.z})
  const checked = checks.openChecks(step(branch),select,assert.fail,water)
  const locate = buttons(checked).find(b => b.textContent === '定位')
  assert.equal(locate['aria-label'],'定位 O1、H3')
  locate.onclick()
  assert.deepEqual(selections.at(-1),[o.id,h3.id])
})
