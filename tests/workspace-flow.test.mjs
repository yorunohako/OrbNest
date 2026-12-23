import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createProject,addBranches,validateProject} from '../ui/flow.mjs'
import {editMolecule} from '../ui/builder-core.mjs'
import {workspaceProject,studioPatch,stepLocks} from '../ui/workspace-project.mjs'
import {findSites} from '../ui/molecule.mjs'
import {createBatch} from '../ui/batch-steps.mjs'
import {getInput} from '../ui/panels.mjs'
import {parseGjf} from '../ui/gjf.mjs'
import {fitOverlay} from '../ui/overlay-fit.mjs'

test('同一份甘油预设经过锁定、分支、批改、保存重开、GJF 回读与重原子叠合', () => {
  const mol = editMolecule({atoms:[],bonds:[]},{type:'fragment',fragment:'solvGlycerol',ids:[]})
  const initial = workspaceProject(createProject('甘油',mol))
  const locked = mol.atoms[11].id
  const camera = {x:0,y:0,z:0,panX:4,panY:-5,zoom:1.15,yaw:Math.PI/12,pitch:.2}
  const draft = studioPatch(initial,{display:{projection:'perspective'},views:[{name:'甘油透视',camera}],
    locks:{[initial.activeId]:[locked]}})
  const before = addBranches(draft,findSites(mol))
  assert.deepEqual(before.steps.map(s=>s.mol.atoms.length),[14,13,13,13])
  assert.deepEqual(stepLocks(before),[])
  const preview = createBatch(before).preview(before.steps.map(s=>s.id),{
    method:'PBE1PBE',basis:'def2SVP',solvent:'Water'
  })
  assert.equal(preview.conflicts,0)
  let project
  preview.commit(next=>{project=workspaceProject(validateProject(JSON.parse(JSON.stringify(next))))})
  assert.deepEqual(project.studio,draft.studio)
  assert.deepEqual(stepLocks(project,initial.activeId),[locked])
  assert.equal(project.version,3)
  assert.deepEqual(project.steps[0].mol,mol)
  for (const [i,step] of project.steps.entries()) {
    const gjf = getInput(step)
    assert.match(gjf,/PBE1PBE\/def2SVP.*Solvent=Water/i)
    const parsed = parseGjf(gjf)
    assert.deepEqual(parsed.errors,[])
    assert.deepEqual([parsed.settings.charge,parsed.settings.multiplicity],[0,i ? 2 : 1])
    assert.deepEqual(parsed.mol.atoms.map(a=>a.element),step.mol.atoms.map(a=>a.element))
    if (!i) continue
    assert.throws(()=>fitOverlay(project.steps[0],step,{mode:'heavy'}),/确认配对/)
    const aligned=fitOverlay(project.steps[0],step,{mode:'heavy',confirmed:true})
    assert.equal(aligned.count,6)
    assert.ok(aligned.rmsd < 1e-9)
  }
  assert.equal(before.steps[0].settings.method,'B3LYP')
})
