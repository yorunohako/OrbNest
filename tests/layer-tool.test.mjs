import assert from 'node:assert/strict'
import test from 'node:test'
import { tools } from '../ui/layer-tool.mjs'
import { defaults } from '../ui/flow.mjs'
import { draftHeader, parseGjf } from '../ui/gjf.mjs'
import { visualPatch, visualInput } from '../ui/visual.mjs'

const [layers] = tools
function sample(elements, edges, selection) {
  const atoms = elements.split(' ').map((element,i) => ({id:'atom_' + (20-i),element,x:1.5*i,y:0,z:0}))
  const bonds = edges.map(([a,b,order=1]) => ({a:atoms[a].id,b:atoms[b].id,order}))
  return {mol:{atoms,bonds},ids:selection.map(i => atoms[i].id),settings:{...defaults}}
}
function ethane() {
  return sample('C C H H H H H H',[[1,0],[0,2],[0,3],[0,4],[1,5],[1,6],[1,7]],[0,2,3,4])
}
function roundtrip(ctx,result) {
  const header = draftHeader({...ctx.settings,...result.settings},'Layers')
  const parsed = parseGjf(header + 'Layers\n\n' + result.body.join('\n') + '\n\n')
  assert.deepEqual(parsed.errors,[])
  assert.equal(parsed.settings.method,result.settings.method)
  assert.equal(parsed.mol.bonds.length,ctx.mol.bonds.length)
  return parsed
}

test('两层 ONIOM 按选区分配，跨层链接氢写在低层行，指向高层行号', () => {
  const ctx = ethane()
  ctx.mol.atoms[1].freeze = -1
  const state = layers.init(ctx)
  const before = structuredClone({ctx,state})
  const result = layers.build(ctx,state)
  assert.deepEqual(result.settings,{method:'ONIOM(B3LYP/6-31G(d):PM6)',basis:'',route:'Opt Freq Geom=Connectivity'})
  assert.deepEqual(result.body.slice(0,3),['0 1 0 1 0 1','C 0 0.0 0.0 0.0 H','C -1 1.5 0.0 0.0 L H 1'])
  assert.equal(result.body[9],'')
  assert.equal(result.body[10],'1 2 1.0 3 1.0 4 1.0 5 1.0')
  assert.equal(result.body.at(-1),'8')
  const parsed = roundtrip(ctx,result)
  assert.equal(parsed.mol.atoms[1].linkedTo,1)
  assert.deepEqual({ctx,state},before)
})

test('重排时按 ID 找回分层并更新链接锚点，模型电荷和自旋单独核对', () => {
  const ctx = ethane()
  const state = layers.init(ctx)
  ctx.mol.atoms.reverse()
  state.modelCharge = 1
  assert.throws(() => layers.build(ctx,state),/模型.*电子数为 9/)
  state.modelMultiplicity = 2
  const result = layers.build(ctx,JSON.parse(JSON.stringify(state)))
  assert.equal(result.body[0],'0 1 1 2 1 2')
  assert.match(result.body[7],/ L H 8$/)
  assert.match(result.body[8],/ H$/)
  roundtrip(ctx,result)
  ctx.mol.atoms[0].element = 'F'
  assert.throws(() => layers.build(ctx,state),/结构已变/)
})

test('无跨层键时不生成链接氢，兼容 SCF 和积分网格，保留真实与模型不同电荷', () => {
  const ctx = sample('O H H Cl',[[0,1],[0,2]],[0,1,2])
  Object.assign(ctx.settings,{charge:-1,route:'SP SCF=(Tight, XQC, MaxCycle=512) Int=(Grid=UltraFine) NoSymm'})
  const state = {...layers.init(ctx),high:'HF',basis:'6-31G(d,p)',low:'AM1'}
  const result = layers.build(ctx,state)
  assert.equal(result.settings.method,'ONIOM(HF/6-31G(d,p):AM1)')
  assert.equal(result.settings.route,'SP SCF=(Tight,XQC,MaxCycle=512) Int=(Grid=UltraFine) NoSymm Geom=Connectivity')
  assert.equal(result.body[0],'-1 1 0 1 0 1')
  assert.ok(result.body.slice(1,5).every(line => line.split(' ').length === 6))
  roundtrip(ctx,result)
})

test('拒绝跨层多键、氢或杂原子边界、低层多锚点和不完整连接表', () => {
  for (const ctx of [sample('C C',[[0,1,2]],[0]),sample('C O',[[0,1]],[0]),sample('C H',[[0,1]],[0])])
    assert.throws(() => layers.build(ctx,layers.init(ctx)),/碳碳单键/)
  const multi = sample('C C C',[[1,0],[1,2]],[0,2])
  assert.throws(() => layers.build(multi,layers.init(multi)),/多个高层/)
  const ctx = ethane()
  ctx.mol.connectivityUnresolved = true
  assert.throws(() => layers.build(ctx,layers.init(ctx)),/读取连接表/)
  ctx.mol.connectivityUnresolved = false
  ctx.mol.bondsInferred = true
  assert.throws(() => layers.build(ctx,layers.init(ctx)),/推断/)
})

test('拒绝层缺失、过期原子、类型越界、错误的真实电荷和多重度', () => {
  const ctx = ethane()
  const state = layers.init(ctx)
  assert.throws(() => layers.build(ctx,{...state,atoms:[]}),/覆盖/)
  assert.throws(() => layers.build({...ctx,settings:{...ctx.settings,charge:1}},state),/真实体系/)
  assert.throws(() => layers.build(ctx,{...state,modelMultiplicity:0}),/多重度/)
  state.atoms[0].layer = 'M'
  assert.throws(() => layers.build(ctx,state),/分层缺失/)
  for (const item of state.atoms) item.layer = 'H'
  assert.throws(() => layers.build(ctx,state),/至少一个/)
  const metal = sample('Fe Cl',[],[0])
  assert.throws(() => layers.build(metal,layers.init(metal)),/未核实 Fe/)
})

test('只输出受支持的内联方法，拒绝额外段、文件引用和不支持的关键词', () => {
  const ctx = ethane()
  const state = layers.init(ctx)
  for (const [k,v] of [['high','External'],['basis','GenECP'],['low','PM6)\n@abc'],['low',['PM6']]])
    assert.throws(() => layers.build(ctx,{...state,[k]:v}),/从列表/)
  for (const route of ['Opt=ModRedundant','SP Geom=Check','Guess=Read','SP\n%chk=x','SCF=(XQC,External)',
    'SP Opt','Freq=ReadFC','@layer','SCF=QC SCF=XQC','SCF=(MaxCycle=4294967296)','Int=FineGrid Integral=UltraFine'])
    assert.throws(() => layers.build({...ctx,settings:{...ctx.settings,route}},state),/关键词|ONIOM|单点/)
})

test('专项预览、保存后重建和带有分层标记的原文副本保持同一套输入', () => {
  const ctx = ethane()
  const step = { ...ctx,id:'layers-1',name:'ethane' }
  const patch = visualPatch(step,'layers',{...layers.init(ctx),modelCharge:1,modelMultiplicity:2})
  const saved = JSON.parse(JSON.stringify({...step,...patch,settings:{...step.settings,...patch.settings}}))
  const text = visualInput(saved)
  assert.match(text,/#p ONIOM\(B3LYP\/6-31G\(d\):PM6\) Opt Freq Geom=Connectivity/)
  const parsed = parseGjf(text)
  const copy = { ...step,settings:saved.settings,mol:parsed.mol,ids:['unrelated'] }
  assert.throws(() => layers.build(copy,layers.init(copy)),/模型体系的电荷/)
  Object.assign(copy.mol,{modelCharge:parsed.modelCharge,modelMultiplicity:parsed.modelMultiplicity})
  const update = visualPatch(copy,'layers',layers.init(copy))
  assert.equal(visualInput({...copy,...update,settings:{...copy.settings,...update.settings}}),text)
})
