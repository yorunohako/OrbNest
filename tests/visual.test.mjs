import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createProject,editStep,validateProject} from '../ui/flow.mjs'
import {readXyz} from '../ui/molecule.mjs'
import {visualPatch,visualInput,visualLabel} from '../ui/visual.mjs'

const water = () => createProject('Water',readXyz('3\nWater\nO 0 0 0\nH 0.757 0 0.586\nH -0.757 0 0.586\n'))
const frozen = {rows:[{ids:['O1','H2'],action:'F'}]}
function configure(project,id,state) {
  const patch = visualPatch(project.steps[0],id,state)
  return editStep(project,{type:'update',id:project.activeId,patch})
}

test('应用约束、保存重开及复制后按当前结构生成 GJF',()=>{
  const p=water(), configured=configure(p,'constraints',frozen)
  const restored=validateProject(JSON.parse(JSON.stringify(configured)))
  assert.equal(restored.version,2)
  assert.throws(()=>validateProject({...restored,version:1}))
  assert.equal(editStep(restored,{type:'update',id:restored.activeId,patch:{visual:null}}).version,1)
  const s=restored.steps[0]
  assert.match(visualLabel(s),/约束/)
  assert.equal(s.visual.original.route,'Opt Freq')
  assert.match(visualInput(s),/Opt=ModRedundant[\s\S]*\nB 1 2 F\n\n$/)
  const copy=editStep(restored,{type:'copy',id:s.id}).steps[1]
  assert.ok(visualInput(copy).includes(copy.id))
  assert.ok(!visualInput(copy).includes(s.id))
  assert.equal(p.steps[0].visual,undefined)
})

test('专项不能覆盖导入原文或静默忽略未知表单，结构变更阻止旧编号提交',()=>{
  const p=water()
  assert.throws(()=>visualPatch({...p.steps[0],raw:'custom'},'constraints',frozen))
  assert.throws(()=>visualPatch(p.steps[0],'unknown',{}))
  const s=structuredClone(configure(p,'constraints',frozen).steps[0])
  s.visual.state.rows[0].ids[1]='H42'
  assert.throws(()=>visualInput(s))
  assert.throws(()=>validateProject({...p,steps:[{...s,raw:'custom',mol:p.steps[0].mol}]}))
  const injected=configure(p,'constraints',frozen)
  injected.steps[0].visual.original.charge=1
  assert.throws(()=>validateProject(injected))
})

test('修改核数不丢失专项输入或手动资源意图',()=>{
  const p=configure(water(),'constraints',frozen)
  const next=editStep(p,{type:'update',id:p.activeId,patch:{settings:{cores:2}}})
  assert.equal(next.steps[0].autoResources,false)
  assert.match(visualInput(next.steps[0]),/^%nprocshared=2\n/)
  assert.throws(()=>validateProject({...p,steps:[{...p.steps[0],autoResources:'yes'}]}))
})

test('检查点读取按所选范围省略坐标，独立输入和上游不能共用同一文件',()=>{
  const state={source:'all',readGuess:true,task:'SP'}
  const input=source=>visualInput(configure(water(),'checkpoint',{...state,source}).steps[0])
  assert.match(input('all'),/%oldchk=seed.chk\n%chk=step-.*\n#p .* SP Geom=AllCheck Guess=Read\n\n$/)
  assert.match(input('geometry'),/Geom=Check Guess=Read\n\nstep-.*\n\n0 1\n\n$/)
  assert.match(input('guess'),/SP Guess=Read\n\nstep-.*\n\n0 1\nO 0.0/)
  assert.throws(()=>configure(water(),'checkpoint',{...state,task:'Stable',readGuess:false}))
})
