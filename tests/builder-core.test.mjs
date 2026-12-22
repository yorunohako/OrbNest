import assert from 'node:assert/strict'
import test from 'node:test'
import { editMolecule as edit, FRAGMENTS, measureGeometry as measure } from '../ui/builder-core.mjs'
import { findHydrogenSites, findSites, inferBonds, validateMol } from '../ui/molecule.mjs'
import { glycerol } from './fixtures/molecules.mjs'

const empty = { atoms:[], bonds:[] }
const fragment = (id, mol = empty, ids = []) => edit(mol,{ type:'fragment', fragment:id, ids })
const add = (element, mol = empty, ids = []) => edit(mol,{ type:'add', element, ids })
const close = (a,b) => assert.ok(Math.abs(a-b) < 1e-6, a + ' ≠ ' + b)
const pairs = bonds => bonds.map(b => [b.a,b.b].sort().join('-')).sort()
const idsOf = mol => mol.atoms.map(a => a.id)
function chain(points) {
  return {
    atoms: points.map(([x,y,z],i) => ({ id:'C'+i, element:'C', x,y,z })),
    bonds: points.slice(1).map((_,i) => ({ a:'C'+i, b:'C'+(i+1), order:1 })),
  }
}
function verifyNeutral(mol) {
  validateMol(mol)
  const valence = { C:4, N:3, O:2, H:1, S:2, F:1 }
  for (const a of mol.atoms) {
    const incident = mol.bonds.filter(b => b.a === a.id || b.b === a.id)
    assert.equal(incident.reduce((sum,b) => sum+b.order,0),valence[a.element],a.id)
  }
  assert.deepEqual(pairs(inferBonds(mol.atoms)),pairs(mol.bonds))
}

test('多选换元素后保持坐标、顺序和关联键，删后重建不复用分支中的身份', () => {
  const original = glycerol()
  original.example = 'fixture'
  original.extra = { note:'测试' }
  original.atoms[0].freeze = -1
  const before = structuredClone(original)
  const next = edit(original,{ type:'replace', ids:['O1','H7','C2'], element:'C' })
  const [a,b] = [next.atoms[0],next.atoms[6]]
  assert.ok(!idsOf(original).includes(a.id) && !idsOf(original).includes(b.id))
  assert.equal(a.freeze,-1)
  assert.equal(a.element,'C')
  assert.deepEqual(next.atoms[1],before.atoms[1])
  assert.ok(next.bonds.some(edge => edge.a === a.id && edge.b === b.id))
  assert.equal(next.example,undefined)
  next.extra.note = '独立副本'
  const back = edit(JSON.parse(JSON.stringify(next)),{ type:'replace', ids:[a.id], element:'O' })
  assert.notEqual(back.atoms[0].id,'O1')
  const removed = edit(original,{ type:'delete', ids:['H7'] })
  assert.equal(removed.atoms.length,13)
  assert.equal(removed.bonds.length,12)
  const restored = edit(JSON.parse(JSON.stringify(removed)),{ type:'addHydrogens' })
  assert.equal(restored.atoms.length,14)
  assert.ok(!idsOf(restored).includes('H7'))
  assert.equal(findSites(restored).length,3)
  assert.deepEqual(original,before)
  assert.deepEqual(edit(original,{ type:'clear' }),empty)
})

test('从空白放置原子、单选延伸，双向选键修改、断开和重连都不产生重复键', () => {
  const carbon = edit(empty,{ type:'add', element:'C', position:[2,3,-4] })
  const mol = add('N',carbon,idsOf(carbon))
  const ids = idsOf(mol)
  close(measure(mol,ids),1.47)
  const triple = edit(mol,{ type:'bond', ids:ids.slice().reverse(), order:3 })
  assert.deepEqual(triple.bonds,[{ a:ids[0], b:ids[1], order:3 }])
  const detached = edit(triple,{ type:'unbond', ids })
  assert.deepEqual(detached.bonds,[])
  assert.throws(() => edit(detached,{ type:'unbond', ids }),/没有化学键/)
  assert.deepEqual(edit(detached,{ type:'bond', ids }).bonds,mol.bonds)
  assert.equal(edit(triple,{ type:'addHydrogens' }).atoms.length,3)
  assert.throws(() => edit(mol,{ type:'bond', ids, order:5 }),/键级/)
  assert.throws(() => edit(mol,{ type:'add', element:'N', position:[2,3,-4] }),/重叠/)
})

test('逐个片段独立放置、选氢接枝均得到相符的中性价态与空间邻接', () => {
  const names = FRAGMENTS.map(f => f.id)
  assert.equal(new Set(names).size,names.length)
  const base = fragment('benzene')
  const { o,h } = findHydrogenSites(base)[2]
  assert.equal(base.atoms.length,12)
  assert.equal(base.bonds.filter(b => b.order === 2).length,3)
  for (const id of names) {
    const single = fragment(id)
    verifyNeutral(single)
    const child = fragment(id,base,[h])
    verifyNeutral(child)
    assert.deepEqual(child.atoms.slice(0,11),base.atoms.filter(a => a.id !== h))
    assert.equal(child.atoms.length,base.atoms.length+single.atoms.length-2,id)
    assert.ok(child.bonds.some(b => b.a === o && b.b === child.atoms[11].id),id)
  }
  assert.equal(findHydrogenSites(base).length,6)
})

test('选重原子接枝时优先用空价，已饱和时只取代一个端氢，独立插入不误连', () => {
  const carbon = add('C')
  const carboxyl = fragment('carboxyl',carbon,idsOf(carbon))
  const acid = edit(carboxyl,{ type:'addHydrogens' })
  assert.equal(findSites(acid).length,1)
  assert.equal(acid.atoms.length,8)
  verifyNeutral(acid)
  const methane = fragment('methyl')
  const methanol = fragment('hydroxyl',methane,[methane.atoms[0].id])
  verifyNeutral(methanol)
  assert.equal(findSites(methanol).length,1)
  assert.equal(methanol.atoms.length,6)
  const both = fragment('amino',methanol)
  assert.equal(both.atoms.length,10)
  verifyNeutral(both)
  const ring = fragment('benzene')
  assert.throws(() => fragment('methyl',ring,idsOf(ring)),/一个/)
  assert.throws(() => fragment('methyl',acid,[acid.atoms[1].id]),/空价/)
})

test('按选区补氢和去氢，排除非端氢、不明确价态、带电和过价中心', () => {
  const heavy = edit(fragment('ethyl'),{ type:'removeHydrogens' })
  const [c1,c2] = idsOf(heavy)
  const partial = edit(heavy,{ type:'addHydrogens', ids:[c2] })
  assert.equal(partial.atoms.length,5)
  assert.ok(findHydrogenSites(partial).every(site => site.o === c2))
  const full = edit(partial,{ type:'addHydrogens' })
  verifyNeutral(full)
  assert.throws(() => edit(full,{ type:'addHydrogens' }),/补氢/)
  const removed = edit(full,{ type:'removeHydrogens', ids:[c1,partial.atoms[2].id] })
  assert.equal(removed.atoms.length,4)
  const aromatic = edit(fragment('benzene'),{ type:'removeHydrogens' })
  for (const b of aromatic.bonds) b.order = 4
  assert.equal(edit(aromatic,{ type:'addHydrogens' }).atoms.length,12)
  const charged = add('N')
  charged.atoms[0].charge = 1
  const over = edit(heavy,{ type:'replace', ids:[c1], element:'O' })
  over.bonds[0].order = 3
  for (const mol of [charged,over,add('Fe')]) assert.throws(() => edit(mol,{ type:'addHydrogens' }),/价态/)
  const bridge = chain([[0,0,0],[1,0,0],[2,0,0]])
  bridge.atoms[1].element = 'H'
  assert.throws(() => edit(bridge,{ type:'addHydrogens' }),/归属/)
  assert.throws(() => edit(bridge,{ type:'removeHydrogens' }),/端氢/)
  assert.throws(() => fragment('amino',bridge,['C1']),/端氢/)
})

test('补氢或接枝方向被其他原子占据时明确拒绝，不留下半个片段', () => {
  const mol = chain([[0,0,0],[1.1,0,0]])
  mol.bonds = []
  const before = structuredClone(mol)
  assert.throws(() => edit(mol,{ type:'addHydrogens', ids:['C0'] }),/过近/)
  assert.throws(() => fragment('hydroxyl',mol,['C0']),/过近/)
  assert.deepEqual(mol,before)
})

test('调整长度、角度和有符号二面角时仅刚性移动末端支链', () => {
  const initial = chain([[0,1,0],[0,0,0],[1,0,0],[1,0,1],[2,1,1]])
  const ids = idsOf(initial)
  close(measure(initial,ids.slice(0,4)),90)
  let mol = initial
  for (const [n,value] of [[2,1.6],[3,123],[4,-60],[4,158],[4,0]]) {
    const pick = ids.slice(0,n)
    const side = n === 2 ? 1 : 2
    const after = edit(mol,{ type:'geometry', ids:pick, value })
    close(measure(after,pick),value)
    assert.deepEqual(after.atoms.slice(0,n-1),mol.atoms.slice(0,n-1))
    for (const id of ids.slice(side,-1)) close(measure(after,[id,ids[4]]),measure(mol,[id,ids[4]]))
    assert.deepEqual(after.bonds,mol.bonds)
    mol = after
  }
  const line = chain([[0,0,0],[1,0,0],[2,0,0],[2,1,0]])
  assert.throws(() => measure(line,idsOf(line)),/共线/)
  const pick = idsOf(line).slice(0,3)
  close(measure(edit(line,{ type:'geometry', ids:pick, value:115 }),pick),115)
  const ring = fragment('benzene')
  assert.throws(() => edit(ring,{ type:'geometry', ids:idsOf(ring).slice(0,2), value:1.5 }),/环/)
  assert.throws(() => edit(initial,{ type:'geometry', ids:['C0','C2'], value:2 }),/成键/)
  assert.throws(() => edit(initial,{ type:'geometry', ids:pick, value:181 }),/键角/)
})

test('坐标、选区平移、绕中心旋转和局部草图规整保留未选原子', () => {
  const start = chain([[0,0,0],[4,0,0],[5,0,0]])
  const positioned = edit(start,{ type:'position', ids:['C2'], position:[3,0,0] })
  const mol = edit(positioned,{ type:'translate', ids:['C1'], delta:[-3,0,0] })
  const rotated = edit(mol,{ type:'rotate', axis:'z', angle:90, ids:['C1','C2'] })
  assert.deepEqual(rotated.atoms[0],start.atoms[0])
  close(rotated.atoms[1].x,2)
  close(rotated.atoms[1].y,-1)
  close(rotated.atoms[2].y,1)
  const moved = edit(rotated,{ type:'translate', delta:[0,0,2] })
  assert.ok(moved.atoms.every(a => a.z === 2))
  const long = chain([[0,0,0],[5,1,0]])
  const tidied = edit(long,{ type:'tidy', ids:['C1'] })
  assert.match(tidied.source,/草图/)
  assert.deepEqual(tidied.atoms[0],long.atoms[0])
  close(measure(tidied,idsOf(long)),1.54)
})

test('无效选区和参数拒绝修改，源分子保持不变', () => {
  const mol = glycerol()
  const saved = structuredClone(mol)
  for (const op of [
    { type:'unknown' }, { type:'replace', ids:['O1'], element:'R' }, { type:'delete' },
    { type:'delete', ids:['O1','O1'] }, { type:'replace', ids:['x'], element:'N' },
    { type:'add', element:'' }, { type:'fragment', fragment:'x' }, { type:'bond', ids:['O1'] },
    { type:'translate', delta:[1,null,3] }, { type:'rotate', axis:'z', angle:Infinity },
    { type:'position', ids:['O1'], position:[0,NaN,0] },
  ]) assert.throws(() => edit(mol,op))
  assert.throws(() => edit({ ...mol, connectivityUnresolved:true },{ type:'tidy' }),/连接表/)
  assert.deepEqual(mol,saved)
})
