import test from 'node:test'
import assert from 'node:assert/strict'
import { tools } from '../ui/atom-tools.mjs'
import { draftGjf, parseGjf } from '../ui/gjf.mjs'
import { defaults } from '../ui/flow.mjs'

const [basis, fragments, amber] = tools
function sample(symbols, pairs = []) {
  const atoms = symbols.split(' ').map((element,i) => ({ id:'unique-' + (100-i), element, x:i, y:0, z:0 }))
  const bonds = pairs.map(([a,b,order=1]) => ({ a:atoms[a].id, b:atoms[b].id, order }))
  return { settings:{ ...defaults }, ids:[], mol:{ atoms, bonds } }
}

function roundtrip(ctx, result) {
  const draft = draftGjf(ctx.mol,{...ctx.settings,...result.settings},'Sample')
  const input = result.body ? draft.split('\n\n').slice(0,2).join('\n\n') + '\n\n' + result.body.join('\n') + '\n\n'
    : draft + result.tail.join('\n') + '\n\n'
  const parsed = parseGjf(input)
  assert.deepEqual(parsed.errors,[])
  assert.deepEqual(parsed.mol.atoms.map(a => a.element),ctx.mol.atoms.map(a => a.element))
  return parsed
}

test('按元素合并内置基组，GenECP 势段与基组之间只留一个空行', () => {
  const ctx = sample('H Br H Br')
  ctx.settings.route = 'Opt SCF=(Tight,XQC) EmpiricalDispersion=GD3BJ Pseudo=Read'
  const state = basis.init(ctx)
  for (const a of state.atoms.filter(a => a.element === 'Br')) a.ecp = a.basis = 'LANL2DZ'
  const result = basis.build(ctx, state)
  assert.deepEqual(result.settings,{basis:'GenECP',route:'Opt SCF=(Tight,XQC) EmpiricalDispersion=GD3BJ'})
  assert.match(result.note,/Pseudo=Read/)
  assert.deepEqual(result.tail,['H 0','6-31G(d)','****','Br 0','LANL2DZ','****','','Br 0','LANL2DZ'])
  roundtrip(ctx,result)
})

test('同种元素单独指定时，不叠加元素默认基组；重排后用当前行号', () => {
  const ctx = sample('O H H')
  const state = basis.init(ctx)
  state.atoms[2].basis = 'def2TZVP'
  ctx.mol.atoms.reverse()
  const before = structuredClone({ctx,state})
  const result = basis.build(ctx, JSON.parse(JSON.stringify(state)))
  assert.equal(result.settings.basis,'Gen')
  assert.deepEqual(result.tail,['1 0','def2TZVP','****','2 O 0','6-31G(d)','****'])
  assert.deepEqual({ctx,state},before)
  roundtrip(ctx,result)
})

test('重元素需匹配赝势，错误基组、伪造的类型和遗漏中心不能生成', () => {
  const ctx = sample('Au H')
  const state = basis.init(ctx)
  assert.throws(() => basis.build(ctx,state),/不覆盖/)
  state.atoms[0].basis = 'def2TZVP'
  assert.throws(() => basis.build(ctx,state),/赝势/)
  state.atoms[0].ecp = 'Def2'
  assert.deepEqual(basis.build(ctx,state).tail.slice(-3),['','Au 0','Def2'])
  state.atoms[0].basis = 'SDD\n@file'
  assert.throws(() => basis.build(ctx,state),/基组/)
  state.atoms[0] = state.atoms[1]
  assert.throws(() => basis.build(ctx,state),/分配缺失/)
  state.atoms.pop()
  assert.throws(() => basis.build(ctx,state),/未覆盖/)
})

test('选区和其余原子划成两片，保留交错坐标、冻结标志、总电荷和各片电荷', () => {
  const ctx = sample('O O H H H H')
  ctx.ids = [0,2,4].map(i => ctx.mol.atoms[i].id)
  ctx.mol.atoms[0].freeze = -1
  Object.assign(ctx.settings,{ charge:1, multiplicity:2, route:'Opt SCF=XQC Counterpoise=2' })
  const state = fragments.init(ctx)
  state.fragments[0] = {charge:1,multiplicity:2}
  const result = fragments.build(ctx,state)
  assert.equal(result.settings.route,'Opt SCF=XQC Counterpoise=2')
  assert.deepEqual(result.body.slice(0,3),['1 2 1 2 0 1','O(Fragment=1) -1 0.0 0.0 0.0','O(Fragment=2) 1.0 0.0 0.0'])
  assert.deepEqual(roundtrip(ctx,result).mol.atoms.map(a=>a.fragment),[1,2,1,2,1,2])
})

test('片段必须完整、连续，电荷自旋和方法需兼容', () => {
  const ctx = sample('He He')
  const state = fragments.init(ctx)
  assert.throws(() => fragments.build(ctx,state),/分配片段/)
  for(const a of state.atoms) a.fragment = 1
  assert.throws(() => fragments.build(ctx,state),/没有原子/)
  state.atoms[0].fragment = 2
  state.fragments[0].multiplicity = 2
  assert.throws(() => fragments.build(ctx,state),/多重度/)
  state.fragments[0].charge = 1
  assert.throws(() => fragments.build(ctx,state),/电荷合计/)
  state.fragments[0].charge = 0
  state.fragments[0].multiplicity = 1
  ctx.settings.route = 'SCRF=(SMD,Solvent=Water)'
  assert.throws(() => fragments.build(ctx,state),/SCRF/)
})

function water() {
  const ctx = sample('O H H',[[0,1],[2,0]])
  ctx.settings.route = 'Opt SCF=Tight EmpiricalDispersion=GD3BJ'
  const state = amber.init(ctx)
  Object.assign(state.atoms[0],{type:'OW',charge:'-0.834'})
  for(const h of state.atoms.slice(1)) Object.assign(h,{type:'HW',charge:0.417})
  return {ctx,state}
}

test('AMBER 显式部分电荷、负号与每个原子的连接行，消除量化方法相关关键词', () => {
  const {ctx,state} = water()
  const result = amber.build(ctx,state)
  assert.deepEqual(result.settings,{method:'AMBER',basis:'',route:'Opt Geom=Connectivity'})
  assert.match(result.note,/SCF=Tight/)
  assert.deepEqual(result.body,['0 1','O-OW--0.834 0.0 0.0 0.0','H-HW-0.417 1.0 0.0 0.0',
    'H-HW-0.417 2.0 0.0 0.0','','1 2 1.0 3 1.0','2','3'])
  const {mol} = roundtrip(ctx,result)
  assert.equal(mol.atoms[0].mmType,'OW')
  assert.equal(mol.atoms[0].partialCharge,-0.834)
  assert.equal(mol.bonds.length,2)
})

test('AMBER 拒绝未核对的推断键、悬空键、未填电荷、错误电荷总和和非法类型', () => {
  const {ctx,state} = water()
  ctx.mol.bondsInferred = true
  assert.throws(() => amber.build(ctx,state),/核对连接表/)
  ctx.mol.bondsInferred = false
  state.atoms[0].charge = ''
  assert.throws(() => amber.build(ctx,state),/部分电荷/)
  state.atoms[0].charge = 0
  assert.throws(() => amber.build(ctx,state),/合计/)
  state.atoms[0].type = 'CT\n@inject'
  assert.throws(() => amber.build(ctx,state),/原子类型/)
  ctx.mol.bonds[0].a = 'invalid'
  assert.throws(() => amber.build(ctx,state),/原子引用/)
})

test('三项表单均拒绝多行或含文件指令的关键词', () => {
  for(const tool of tools) {
    const ctx = sample('He He')
    const state = tool.init(ctx)
    for(const route of ['Opt\n--Link1--','SP @read','SP --Link1--','SP\u2028%chk=x']) {
      ctx.settings.route = route
      assert.throws(() => tool.build(ctx,state),/关键词/)
    }
  }
})
