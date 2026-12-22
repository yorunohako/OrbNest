import test from 'node:test'
import assert from 'node:assert/strict'
import { tools } from '../ui/property-tools.mjs'
import { draftGjf, parseGjf } from '../ui/gjf.mjs'

// 手工构造的水分子。ID 刻意不按序号排列，检验同位素与原子身份的对应。
const mol = {atoms:[
  {id:'O9',element:'O',x:0,y:0,z:0},
  {id:'H20',element:'H',x:0.96,y:0,z:0},
  {id:'H7',element:'H',x:-0.23,y:0.93,z:0}
],bonds:[{a:'O9',b:'H20',order:1},{a:'O9',b:'H7',order:1}]}
const ctx = (route='Opt Freq SCF=(Tight,XQC) EmpiricalDispersion=GD3BJ') => ({
  mol:structuredClone(mol),ids:['H20'],settings:{method:'B3LYP',basis:'6-31G(d)',charge:0,multiplicity:1,memMB:512,cores:2,route}
})
const [iso,light,solvent,nbo] = tools
const built = (tool,route,patch) => {
  const c = ctx(route)
  return tool.build(c,{...tool.init(c),...patch})
}

test('四份专项表单能保存重开，草稿和附加行不污染原步骤', () => {
  assert.deepEqual(tools.map(t=>t.id), ['isotopes','light','solvent','nbo'])
  for (const tool of tools) {
    const c = ctx()
    const before = structuredClone(c)
    const s = tool.init(c)
    const state = JSON.parse(JSON.stringify(s))
    const result = tool.build(c,state)
    assert.deepEqual(result,tool.build(c,s))
    assert.deepEqual(c,before)
    assert.deepEqual(state,s)
    const {settings,tail} = result
    assert.match(settings.route,/SCF=\(Tight,XQC\)/)
    assert.match(settings.route,/EmpiricalDispersion=GD3BJ/)
    assert.equal(typeof tool.mount,'function')
    assert.ok(tail.length && tail.every(v=>typeof v==='string' && v.trim() && !/[\r\n]/.test(v)))
    const gjf=draftGjf(c.mol,{...c.settings,...settings},'Synthetic water')+tail.join('\n')+'\n\n'
    assert.match(gjf,/^#p B3LYP\/6-31G\(d\)/m)
    assert.deepEqual(parseGjf(gjf).errors,[])
    const applied={...c,settings:{...c.settings,...settings}}
    const rebuilt=tool.build(applied,state)
    assert.deepEqual(rebuilt.settings,settings)
    assert.deepEqual(rebuilt.tail,tail)
  }
})

test('同位素按稳定 ID 回写当前原子顺序，区分质量数与精确质量', () => {
  const c = ctx('SP Temperature=300 Pressure=2 Scale=0.9')
  const state = iso.init(c)
  state.masses[0].value = '18'
  state.masses[1].value = '2.01410178'
  ;[c.mol.atoms[1],c.mol.atoms[2]] = [c.mol.atoms[2],c.mol.atoms[1]]
  const result = iso.build(c,state)
  assert.equal(result.settings.route,'Freq=ReadIsotopes')
  assert.deepEqual(result.tail,['300.0 2.0 0.9','18','1','2.01410178'])
  assert.deepEqual(built(iso,'Freq=Raman',{scale:''}).tail,['298.15 1.0','16','1','1'])
  assert.match(built(iso,'Opt=Tight Freq=(Raman,ReadIso)').settings.route,/Opt=Tight Freq=\(Raman,ReadIsotopes\)/)
  c.mol.atoms[1].id='H55'
  assert.throws(()=>iso.build(c,state),/原子/)
})

test('同位素质量、数量、温压和缩放非法时拒绝，不能注入附加行', () => {
  const c=ctx()
  for(const bad of ['','-1','999','16\n%chk=a','0','Infinity',{},true]) {
    const s=iso.init(c)
    s.masses[0].value=bad
    assert.throws(()=>iso.build(c,s),/质量|同位素/)
  }
  for(const patch of [{temperature:0},{pressure:'1e999'},{scale:'-1'},{masses:[]}])
    assert.throws(()=>built(iso,'Freq',patch))
})

test('单行光频可混合 Hartree、波长和波数，保留零频；切换模式只改任务', () => {
  const frequencies=[{value:'589.3',unit:'nm'},{value:'0',unit:'au'},{value:'10000',unit:'cm'}]
  const r=built(light,undefined,{frequencies})
  assert.match(r.settings.route,/Polar CPHF=RdFreq/)
  assert.doesNotMatch(r.settings.route,/\bOpt\b|\bFreq\b/)
  assert.deepEqual(r.tail,['589.3nm 0.0 10000.0cm'])
  assert.match(built(light,'Polar=OptRot CPHF=(RdFreq,NoStatic)').settings.route,/Polar=OptRot CPHF=\(NoStatic,RdFreq\)/)
  for(const row of [{value:'0',unit:'nm'},{value:'-1',unit:'au'},{value:'1',unit:'%chk'},{value:'1\n2',unit:'cm'}])
    assert.throws(()=>built(light,'Polar',{frequencies:[row]}))
  assert.throws(()=>built(light,'Polar',{frequencies:[]}))
})

test('Polar=ROA 和 Raman 保留意图但缺少力常数时阻止应用，Freq 路径可独立生成', () => {
  for(const mode of ['ROA','Raman']){
    const c = ctx('Polar='+mode+' Geom=Check Guess=Read')
    const state=light.init(c)
    assert.equal(state.task,'Polar='+mode)
    assert.throws(()=>light.build(c,state),/检查点.*Freq=/)
    const r=built(light,'Freq='+mode)
    assert.equal(r.settings.route,'Freq='+mode+' CPHF=RdFreq')
  }
  const c=ctx('Polar')
  c.settings.method='MP2'
  assert.throws(()=>light.build(c,light.init(c)),/HF.*DFT/)
})

test('自定义 SMD 精确七项，PCM 不携带 SMD 专属参数', () => {
  assert.equal(solvent.init(ctx('Opt SCRF=(CPCM,Read)')).model,'CPCM')
  assert.equal(solvent.init(ctx('SP SCRF=Read')).model,'IEFPCM')
  const s = built(solvent,'SP SCRF=(SMD,Solvent=Water)',{model:'SMD'})
  assert.equal(s.settings.route,'SP SCRF=(SMD,Solvent=Generic,Read)')
  assert.deepEqual(s.tail.map(line=>line.split('=')[0]),['Eps','EpsInf','HbondAcidity','HbondBasicity',
    'SurfaceTensionAtInterface','CarbonAromaticity','ElectronegativeHalogenicity'])
  assert.ok(s.tail.every(v=>/=\d+\.\d+$/.test(v)))
  const p = built(solvent,'Opt Freq',{model:'CPCM',Eps:'20',EpsInf:'1.8'})
  assert.deepEqual(p.tail,['Eps=20.0','EpsInf=1.8'])
  for(const patch of [{model:'SMD\nX'},{Eps:0},{HbondAcidity:''},{CarbonAromaticity:1.1},{SurfaceTensionAtInterface:'3.1@x'}])
    assert.throws(()=>built(solvent,'SP',{model:'SMD',...patch}))
})

test('内置 NBO 白名单只生成一条完整指令，不能注入文件命令或额外列表', () => {
  const r = built(nbo,'SP Pop=(Full,NBO)',{options:['DIPOLE','BNDIDX']})
  assert.equal(r.settings.route,'SP Pop=(Full,NBORead)')
  assert.deepEqual(r.tail,[' $NBO BNDIDX DIPOLE $END'])
  for(const options of [['ARCHIVE'],['FILE=out'],['BNDIDX $END'],['DIPOLE\n%chk=x'],['BNDIDX','BNDIDX']])
    assert.throws(()=>built(nbo,'SP',{options}))
})

test('附加段之间冲突、路径指令、损坏状态和自定义基组不能静默混写',()=>{
  for (const tool of tools) {
    for(const route of ['SP\n%chk=out','SP @file','SP --Link1--','Opt=ModRedundant','SP Guess=Read','Geom=AllCheck','SP External=job','SP Output=WFN','SP Pop=ReadAtRadii','Freq=ReadAnharmonic','SP ExtraOverlays','SP Pop=NBODel'])
      assert.throws(()=>built(tool,route),route)
    assert.throws(()=>built(tool,'Freq=ReadIsotopes Pop=NBORead'))
    assert.throws(()=>tool.build(ctx(),null))
    const c=ctx()
    c.settings.basis='GenECP'
    assert.throws(()=>tool.build(c,tool.init(c)),/基组|Gen/)
  }
})
