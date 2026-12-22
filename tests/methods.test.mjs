import test from 'node:test'
import assert from 'node:assert/strict'
import { METHODS, BASES, TASKS, getTask, setTask, setParameter, reviewParameters, supportsStable, casscfMethod } from '../ui/methods.mjs'
import { parseGjf, patchGjf, requiresBasis } from '../ui/gjf.mjs'

const review = (route, method = 'B3LYP', basis = '6-31G(d,p)') => reviewParameters({method, basis, route})
const errors = (...args) => review(...args).errors.join(' ')
const notes = (...args) => review(...args).notes.join(' ')

test('任务预设可往返，保留分隔符、嵌套参数和手写项', () => {
  for (const {value} of TASKS) {
    const route = setTask('SP  IOp(3/33=1)  Custom=(abc,(x,y))', value)
    assert.equal(getTask(route), value)
    assert.equal(errors(route),'',route)
    assert.equal(setTask(route, 'Freq'),'Freq  IOp(3/33=1)  Custom=(abc,(x,y))')
  }
  assert.equal(getTask('Pop=(Full,NBO) Guess=Read'),'SP')
  assert.equal(getTask('fReQ,SCF=(XQC,MaxCycle=234) OPT'),'Opt Freq')
  assert.equal(setTask('Freq,SCF=(XQC,MaxCycle=234) OPT','Scan'),'Scan,SCF=(XQC,MaxCycle=234)')
  assert.equal(setTask('opt  freq','Opt Freq'),'opt  freq')
})

test('切换任务拒绝覆盖非预设选项，嵌套单词不被当作任务', () => {
  for (const route of ['Opt=(Tight,CalcFC) Freq', 'Freq Freq', 'IRC=Restart', 'TD=(Root=2) Opt', 'ADMP', 'Opt=(']) {
    assert.equal(getTask(route),'')
    assert.throws(() => setTask(route,'SP'))
  }
  assert.equal(getTask('Stable=Opt SCF=(NoSymm,XQC)'),'Stable=Opt')
  assert.equal(getTask('Custom=(Opt,Freq)'),'SP')
  assert.throws(() => setTask('SP','Unknown'))
})

test('编辑组内参数仅替换同类项，保留其他关键词和原始大小写', () => {
  const route = 'IOp(3/33=1)   sCf = (QC, MaxCycle = 300,Foo=(x,y))  NoSymm'
  assert.equal(setParameter(route,'SCF=XQC'),'IOp(3/33=1)   sCf=(XQC,MaxCycle = 300,Foo=(x,y))  NoSymm')
  assert.equal(setParameter(route,'SCF=MaxCycle',512),'IOp(3/33=1)   sCf=(QC,MaxCycle=512,Foo=(x,y))  NoSymm')
  assert.equal(setParameter('Opt=(TS,CalcFC) Freq','Opt=Tight'),'Opt=(TS,CalcFC,Tight) Freq')
  assert.equal(setParameter('Opt=(TS,CalcFC,Tight) Freq','Opt=VeryTight'),'Opt=(TS,CalcFC,VeryTight) Freq')
  assert.equal(setParameter('Integral=(Grid=FineGrid,Acc2E=12)','Int=UltraFine'),'Integral=(UltraFine,Acc2E=12)')
  assert.equal(setParameter('SCF=(Tight,XQC)','SCF=Conver',10),'SCF=(Conver=10,XQC)')
  assert.equal(setParameter('SCF=(Conver=10,XQC)','SCF=Tight'),'SCF=(Tight,XQC)')
  assert.equal(setParameter('SCF=tight,Opt','SCF=Tight'),'Opt')
  assert.equal(setParameter('Opt,FREQ=Raman','Freq=Raman'),'Opt,FREQ')
  assert.equal(setParameter('Opt Symmetry=Loose','NoSymm'),'Opt NoSymm')
  assert.equal(setParameter('Freq NoSymm','NoSymm'),'Freq')
  assert.throws(() => setParameter('SCF=XQC scf=QC','SCF=MaxCycle',512),/重复/)
  assert.throws(() => setParameter('Density=(Check,Transition=2)','Density=Current'),/自定义/)
})

test('修改溶剂、色散与激发态数，保留当前模型和其他选项', () => {
  let route = setParameter('TD=(NStates=6,Root=1)','SCRF=SMD')
  route = setParameter(route,'SCRF=Solvent=Ethanol')
  route = setParameter(route,'EmpiricalDispersion=GD3BJ')
  route = setParameter(route,'TD=Root',3)
  assert.equal(route,'TD=(NStates=6,Root=3) SCRF=(SMD,Solvent=Ethanol) EmpiricalDispersion=GD3BJ')
  assert.equal(errors(route),'')
  assert.equal(setParameter(route,'SCRF=Solvent=Water'),route.replace('Ethanol','Water'))
  assert.equal(setParameter('Freq','Temperature','298.15'),'Freq Temperature=298.15')
  for (const n of ['','0','1.5','NaN','1 Opt','-3']) assert.throws(() => setParameter('TD','TD=Root',n))
  assert.throws(() => setParameter('SP','Counterpoise','1'))
})

test('预设的拼写可由 GJF 解析器识别，免基组方法与稳定性分类一致', () => {
  for (const method of METHODS) {
    const basis = requiresBasis(method) ? 'def2SVP' : ''
    const raw = '#p ' + method + (basis ? '/' + basis : '') + '\n\ntitle\n\n0 1\nHe 0 0 0\n\n'
    assert.equal(parseGjf(raw).settings.method,method)
    assert.equal(errors('',method,basis),'')
  }
  for (const basis of BASES) assert.equal(errors('','HF',basis),'')
  assert.ok(supportsStable('UB3LYP'))
  assert.ok(!supportsStable('MP2'))
  assert.match(errors('Opt','PM6'),/基组/)
  assert.match(errors('Freq','G4',''),/组合方法/)
})

test('常见冲突给出原因，需附加输入时给出操作提示', () => {
  for (const route of ['Opt=(','Opt IRC','SCF=(XQC,QC)','SCF=(MaxCycle=0)','TD=(Root=3,NStates=2)',
    'NoSymm Symmetry=None','5D 6D','Opt Opt','Opt=','Freq\n--Link1--','Pressure=0','Counterpoise=1',
    'SCF=(QC)(Tight)','SCF=(Tight,Conver=9)','IRC=Forward','HF/STO-3G SP']) assert.ok(errors(route),route)
  assert.match(errors('EmpiricalDispersion=GD3BJ','wB97XD'),/色散/)
  assert.match(errors('Stable=Opt','MP2'),/稳定性/)
  assert.match(notes('Opt=ModRedundant'),/扫描段/)
  assert.match(notes('Freq=ReadIsotopes'),/质量/)
  assert.match(notes('Geom=AllCheck Guess=Read'),/检查点/)
  assert.match(notes('Opt=QST3'),/过渡态初猜/)
  assert.match(notes('SP','HF','GenECP'),/赝势/)
})

test('GJF 表单回填仅影响首段，保留额外段和 Link1', () => {
  const tail = '\r\n\r\nT\r\n\r\n0 1\r\nHe 0 0 0\r\n\r\nextra\r\n\r\n--Link1--\r\n#p PM6 Opt\r\n\r\n'
  const original = '%mem=2GB\r\n#p B3LYP/6-31G(d,p) Opt Foo=(X,Y)' + tail
  const route = setParameter(parseGjf(original).settings.route,'SCF=XQC')
  assert.equal(patchGjf(original,{method:'M062X',basis:'def2TZVP',route}),'%mem=2GB\r\n#p M062X/def2TZVP Opt Foo=(X,Y) SCF=XQC' + tail)
})

test('有符号步长和能级移动允许合法的负值，同时拒绝零、非整数及重复设置', () => {
  const irc = setParameter('IRC=(CalcFC,StepSize=4)','IRC=StepSize',-10)
  assert.equal(irc,'IRC=(CalcFC,StepSize=-10)')
  assert.equal(errors(irc),'')
  assert.equal(errors(setParameter(irc,'IRC=ReCalc',-3)),'')
  assert.throws(() => setParameter(irc,'IRC=ReCalc',0))
  assert.equal(errors('SCF=(VShift=-1,MaxCycle=300)'),'')
  assert.equal(setParameter('SCF=(XQC,NoVShift)','SCF=VShift',100),'SCF=(XQC,VShift=100)')
  for (const route of ['IRC=(CalcFC,StepSize=0)','IRC=(CalcFC,StepSize=-1.2)','SCF=VShift=-2',
    'SCF=(VShift=100,NoVShift)','SCF=(MaxCycle=-1)','IRC=(CalcFC,MaxPoints=-1)']) assert.ok(errors(route),route)
  for (const value of ['0','-2','2 OPT','+','']) assert.throws(() => setParameter('SCF','SCF=VShift',value))
})

test('活性空间按电子和轨道数填写，有限电场只替换已识别的轴向分量', () => {
  assert.equal(casscfMethod('4','6'),'CASSCF(4,6)')
  assert.equal(errors('SP',casscfMethod(3,4)),'')
  assert.match(errors('SP','CASSCF(7,3)'),/轨道/)
  assert.match(errors('SP','CASSCF'),/指定/)
  assert.match(errors('SP','CASSCF(n,m)'),/指定/)
  for (const pair of [[0,4],[2,0],[-1,4],[3.5,4],[4,1],['1,3',4]]) assert.throws(() => casscfMethod(...pair))
  assert.equal(setParameter('SP Field=X+10 Custom=(A,B)','Field','z-25'),'SP Field=Z-25 Custom=(A,B)')
  assert.match(notes('SP Field=Z-25'),/-0\.0025 a\.u\./)
  for (const input of ['X+0','F+1','XX+100','X+1 Opt','X0','+1']) assert.throws(() => setParameter('SP','Field',input))
  assert.throws(() => setParameter('SP Field=XX+10','Field','X+1'),/自定义/)
})

test('激发态与响应设置可组合，自定义数值保留在所属模型内', () => {
  const tda = setParameter('TDA=(Triplets,Root=1,NStates=10) Opt','TDA=Conver',7)
  assert.equal(tda,'TDA=(Triplets,Root=1,NStates=10,Conver=7) Opt')
  assert.equal(errors(tda),'')
  assert.equal(setParameter('TDA=EqSolv','TDA=NonEqSolv'),'TDA=NonEqSolv')
  assert.equal(setParameter('Int=UltraFine','Int=Grid=SG1'),'Int=(Grid=SG1)')
  assert.equal(setParameter('Polar CPHF=RdFreq','CPHF=Conver',9),'Polar CPHF=(RdFreq,Conver=9)')
  for (const route of ['TD TDA','TDA=(NStates=3,Root=4)','TD=(EqSolv,NonEqSolv)','TDA=(Singlets,Triplets)',
    'Int=(Grid=SG1,UltraFine)','Freq=(Step=0,Numerical)']) assert.ok(errors(route),route)
  for (const method of ['DSDPBEP86','mPW2PLYPD','B2PLYPD','B2PLYPD3'])
    assert.match(errors('EmpiricalDispersion=GD3BJ',method),/色散/)
})

test('所有受支持的附加段都指向专项设置，溶剂切换不破坏用户参数', () => {
  const generic = setParameter('SCRF=(SMD,Solvent=Water,Custom=Yes)','SCRF=Solvent=Generic')
  assert.equal(generic,'SCRF=(SMD,Solvent=Generic,Custom=Yes,Read)')
  assert.match(notes(generic),/七项实数/)
  assert.match(errors('SCRF=(SMD,Solvent=Generic)'),/Read/)
  assert.equal(setParameter('SCRF=(SMD,Read)','SCRF=Solvent=Generic'),'SCRF=(SMD,Read,Solvent=Generic)')
  assert.throws(() => setParameter('SCRF=(SMD,Solvent=N,N-Dimethylformamide)','SCRF=Solvent=Water'),/逗号/)
  for (const route of ['Opt=QST2','Opt=QST3','Opt=ModRedundant','Scan','Counterpoise=2','Freq=ReadIsotopes',
    'Polar CPHF=RdFreq','Freq=ROA','Polar=ROA','SCRF=Read','Pop=NBORead']) assert.match(notes(route),/专项设置/,route)
  for (const basis of ['Gen','GenECP']) assert.match(notes('SP','HF',basis),/专项设置/)
  assert.match(notes('SP','AMBER',''),/专项设置/)
  assert.match(notes('Polar=ROA'),/检查点.*Freq=ROA/)
  assert.match(notes('Polar=Raman'),/检查点.*Freq=Raman/)
})
