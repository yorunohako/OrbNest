import test from 'node:test'
import assert from 'node:assert/strict'
import { geometryFromLog } from '../ui/end-geometry.mjs'
import { createProject, addBranches, validateProject } from '../ui/flow.mjs'
import { readXyz, findSites } from '../ui/molecule.mjs'
import { getInput } from '../ui/panels.mjs'

function fixture(){
  const project=createProject('Water',readXyz('3\nwater\nO 0 0 0\nH 0.8 0 0.6\nH -0.8 0 0.6\n'))
  const [s]=project.steps
  s.mol.atoms[0].id='O39'
  for(const b of s.mol.bonds) if (b.a==='O1') b.a='O39'
  return {project,r:{stepId:s.id,kind:'calculation',available:true,optimized:true,status:'normal',
    source:'job/output.log',label:'job',digest:'0'.repeat(64),charge:0,multiplicity:1,
    method:'B3LYP',basis:'6-31G(d)',phase:'gas',unit:'Hartree',dispersion:'',
    route:'#p B3LYP/6-31G(d) Opt=(Tight,CalcFC) Freq SCF=XQC',
    geometry:[[8,0,0,0],[1,0.7,0,0.6],[1,-0.7,0,0.6]],evidence:{geometry:{line:100}}}}
}

test('末态继承保持原子身份与参数，新建独立副本和供氢分支',()=>{
  const {project,r}=fixture()
  const copy=geometryFromLog(project,r)
  assert.equal(copy.geometrySource.line,100)
  assert.equal(copy.mol.atoms[0].id,'O39')
  assert.equal(copy.mol.atoms[1].x,0.7)
  assert.equal(project.steps[0].mol.atoms[1].x,0.8)
  assert.equal(copy.parentId,null)
  assert.match(getInput(copy),/Opt=\(Tight,CalcFC\) Freq SCF=XQC/)
  const next=validateProject({...project,steps:[...project.steps,copy],activeId:copy.id})
  const p=addBranches(next,[findSites(copy.mol)[0]])
  assert.equal(p.steps[2].site.o,'O39')
  assert.equal(p.steps[2].mol.atoms.length,2)
  assert.deepEqual(validateProject(JSON.parse(JSON.stringify(p))),p)
})

test('失败作业只能从完整坐标起步，拒绝缺失或不匹配的原件，不能冒用优化结果',()=>{
  const {project,r}=fixture()
  const copy=geometryFromLog(project,r,{recoveryOnly:true})
  assert.equal(copy.geometrySource.optimized,false)
  assert.match(copy.name,/恢复草稿/)
  assert.equal(geometryFromLog(project,{...r,status:'error'}).geometrySource.optimized,false)
  for (const patch of [{available:false},{geometry:[]},{multiplicity:2},{geometry:[[8,0,0,0]]},{linkIssue:'conflict'}])
    assert.throws(()=>geometryFromLog(project,{...r,...patch}))
  const custom=geometryFromLog(project,{...r,route:r.route+' Guess=Read'})
  assert.equal(custom.settings.method,'')
  assert.equal(custom.geometrySource.retained,false)
})
