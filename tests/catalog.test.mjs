import assert from 'node:assert/strict'
import test from 'node:test'
import { catalog, catalogWithDrawings, preset, electronicState, spinChoices } from '../ui/catalog.mjs'
import { editMolecule } from '../ui/builder-core.mjs'
import { createProject, validateProject } from '../ui/flow.mjs'
import { spinIssue } from '../ui/gjf.mjs'

const empty = {atoms:[], bonds:[]}
function insert(id, mol = empty, ids = []) {
  return editMolecule(mol, {type:'fragment',fragment:id,ids})
}

test('结构库图、分子式、坐标、电荷与独立插入逐项一致', async () => {
  const items = await catalogWithDrawings()
  assert.ok(items.length >= 450)
  assert.equal(new Set(items.map(i => i.id)).size, items.length)
  for (const p of items) {
    assert.match(p.svg,/^<svg .+<\/svg>$/,p.id)
    assert.doesNotMatch(p.svg,/<(script|style|image|foreignObject)\b|onload=|href=|url\(/i)
    const counts = new Map()
    for (const [element,x,y,z] of p.atoms) {
      counts.set(element,(counts.get(element) ?? 0)+1)
      assert.ok([x,y,z].every(Number.isFinite),p.id)
    }
    for (const [,el,n] of p.formula.matchAll(/([A-Z][a-z]?)(\d*)/g)) counts.set(el,counts.get(el) - Number(n||1))
    assert.ok([...counts.values()].every(v => v === 0),p.id+' '+p.formula)
    if (p.attachOnly) {
      assert.throws(() => insert(p.id),/必须连接/)
      continue
    }
    const mol = insert(p.id)
    assert.equal(mol.atoms.length,p.atoms.length,p.id)
    assert.equal(mol.bonds.length,p.bonds.length,p.id)
    assert.equal(mol.atoms.reduce((n,a) => n+(a.formalCharge||0),0),p.charge,p.id)
    assert.ok(!spinIssue(mol.atoms,p),p.id)
    const project = createProject(p.label,mol)
    Object.assign(project.steps[0].settings, electronicState(p,false,{}))
    assert.deepEqual(validateProject(JSON.parse(JSON.stringify(project))).steps[0].mol, mol, p.id)
  }
})

test('可连接预设在甲烷与苯环上替换单个端氢，独立放置项禁止误接', () => {
  for (const base of ['methyl','benzene']) {
    const parent = insert(base)
    const h = parent.atoms.find(a => a.element === 'H').id
    for (const p of catalog) {
      if (!p.attachable) {
        assert.throws(() => insert(p.id,parent,[h]),/仅可独立/)
        continue
      }
      const child = insert(p.id,parent,[h])
      assert.equal(child.atoms.length,parent.atoms.length+p.atoms.length-2,p.id)
      assert.equal(child.bonds.length,parent.bonds.length+p.bonds.length-1,p.id)
      assert.ok(!child.atoms.some(a => a.id===h))
      assert.equal(child.atoms[parent.atoms.length-1].element,p.atoms[p.site][0],p.id)
      assert.ok(!spinIssue(child.atoms,{charge:0,multiplicity:1}),p.id)
    }
  }
})

test('独立加入离子累加电荷，开放壳层组合需选择总多重度', () => {
  const ca = electronicState(preset('ionCalcium'),false,{})
  assert.deepEqual(ca,{charge:2,multiplicity:1})
  assert.deepEqual(electronicState(preset('ionChloride'),true,ca),{charge:1,multiplicity:1})
  const doublet = {charge:0,multiplicity:2}
  assert.deepEqual(spinChoices(2,3),[2,4])
  for (const n of [undefined,1,3]) assert.throws(() => electronicState(preset('inorgOxygen'),true,doublet,n),/总自旋/)
  assert.equal(electronicState(preset('inorgOxygen'),true,doublet,4).multiplicity,4)
})
