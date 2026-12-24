import { isComposite, isOniom, requiresBasis, routeTokens, supportsStable } from './gjf.mjs'
import { thermalSlider } from './fine-slider.mjs'
export { isComposite, supportsStable }

// Values are Gaussian route spellings. Labels, aliases and translations are search-only.
const methodGroups = [
  ['DFT · 杂化泛函', 'B3LYP UB3LYP RB3LYP B3PW91 B3P86 PBE1PBE PBEh1PBE TPSSh BMK BHandH BHandHLYP O3LYP X3LYP B1B95 B98 B971 B972 PW6B95 APF APFD'],
  ['DFT · 长程校正与屏蔽杂化', 'CAM-B3LYP LC-wHPBE wB97 wB97X wB97XD HSEH1PBE N12SX MN12SX'],
  ['DFT · Minnesota', 'M05 M052X M06 M062X M06L M06HF M08HX M11 M11L MN15 MN15L SOGGA11X'],
  ['DFT · 局域与梯度近似', 'SVWN SVWN5 BLYP BP86 BPW91 PBEPBE TPSSTPSS B97D B97D3 VSXC HCTH HCTH93 tHCTH'],
  ['DFT · 双杂化', 'B2PLYP B2PLYPD B2PLYPD3 mPW2PLYP mPW2PLYPD DSDPBEP86 PBE0DH PBEQIDH'],
  ['Hartree–Fock · 限制与非限制', 'HF RHF UHF ROHF'],
  ['微扰理论 MPn', 'MP2 UMP2 ROMP2 MP2(Full) MP3 MP4 MP4(DQ) MP4(SDQ) MP5'],
  ['耦合簇与组态相互作用', 'CCD CCSD CCSD(T) QCISD QCISD(T) CID CISD CIS EOMCCSD'],
  ['多组态自洽场 · 活性空间', 'CASSCF(4,6)'],
  ['半经验与分子力学 · 无独立基组', 'PM3 PM3MM PM6 PM7 PM7MOPAC AM1 MNDO MINDO3 PDDG CNDO INDO UFF DREIDING AMBER'],
  ['组合方法 · 自带计算流程', 'G1 G2 G2MP2 G3 G3MP2 G3B3 G3MP2B3 G4 G4MP2 CBS-QB3 ROCBS-QB3 CBS-4M CBS-APNO W1BD W1U W1RO'],
]
const basisGroups = [
  ['Pople · 最小与分裂价基组', 'STO-3G 3-21G 4-31G 6-31G 6-31G(d) 6-31G(d,p) 6-31G(2d,p) 6-31+G 6-31+G(d) 6-31+G(d,p) 6-31+G(2d,p) 6-31++G 6-31++G(d) 6-31++G(d,p) 6-31++G(2d,2p)'],
  ['Pople · 三重分裂价', '6-311G 6-311G(d) 6-311G(d,p) 6-311G(2d,p) 6-311G(2df,2p) 6-311+G 6-311+G(d) 6-311+G(d,p) 6-311+G(2d,p) 6-311+G(2df,p) 6-311+G(2df,2p) 6-311++G 6-311++G(d) 6-311++G(d,p) 6-311++G(2d,p) 6-311++G(2df,2p) 6-311++G(3df,3pd)'],
  ['Ahlrichs · Karlsruhe', 'def2SV def2SVP def2SVPP def2TZV def2TZVP def2TZVPP def2QZV def2QZVP def2QZVPP SV SVP TZV TZVP QZVP'],
  ['Dunning · 相关一致及弥散增强', 'cc-pVDZ cc-pVTZ cc-pVQZ cc-pV5Z cc-pV6Z aug-cc-pVDZ aug-cc-pVTZ aug-cc-pVQZ aug-cc-pV5Z aug-cc-pV6Z'],
  ['赝势与专用基组', 'LANL2DZ LANL2MB SDD SDDAll SHC CEP-4G CEP-31G CEP-121G D95 D95V MTSmall EPR-II EPR-III'],
  ['通用基组 · 全轨道或价轨道极化', 'UGBS UGBS1P UGBS2P UGBS3P UGBS1V UGBS2V UGBS3V'],
  ['自定义基组与有效芯势 ECP', 'Gen GenECP'],
]
const flatten = groups => groups.flatMap(([, values]) => values.split(' '))
export const METHODS = flatten(methodGroups)
export const BASES = flatten(basisGroups)
const taskGroups = [
  ['能量与结构', [
    ['SP','单点能'], ['Opt','结构优化'], ['Freq','振动频率'], ['Opt Freq','优化与频率'],
    ['Force','计算梯度'], ['Opt=CalcFC','计算初始力常数并优化'], ['Opt=Tight','严格收敛优化'],
    ['Opt=Tight Freq','严格优化与频率'], ['Opt Freq=Raman','优化与拉曼'],
  ]],
  ['振动光谱与热化学', [
    ['Freq=Raman','拉曼光谱'], ['Freq=VCD','振动圆二色谱'], ['Freq=ROA','拉曼光学活性'],
    ['Freq=Anharmonic','非谐频率'], ['Freq=HinderedRotor','受阻转子热化学'],
    ['Freq=ReadIsotopes','同位素分析'], ['Freq=ReadFC','读取力常数'], ['Freq=Numerical','数值频率'],
  ]],
  ['过渡态与反应路径', [
    ['Opt=(TS,CalcFC)','过渡态搜索'], ['Opt=(TS,CalcFC) Freq','过渡态与频率'],
    ['Opt=QST2','双结构搜索'], ['Opt=QST3','三结构搜索'],
    ['IRC=CalcFC','双向反应路径'], ['IRC=(CalcFC,Forward)','正向 IRC'], ['IRC=(CalcFC,Reverse)','反向 IRC'],
    ['IRC=RCFC','检查点力常数 IRC'], ['IRC=(RCFC,Forward)','检查点正向 IRC'], ['IRC=(RCFC,Reverse)','检查点反向 IRC'],
    ['Opt=ModRedundant','柔性扫描或约束'], ['Scan','刚性扫描'],
  ]],
  ['波函数与激发态', [
    ['Stable','稳定性检查'], ['Stable=Opt','稳定性优化'], ['TD=(NStates=10,Root=1)','垂直激发'],
    ['TD=(NStates=10,Root=1) Opt','激发态优化'], ['TD=(Triplets,NStates=10,Root=1)','三重态激发'],
    ['TDA=(NStates=10,Root=1)','Tamm–Dancoff 激发'], ['TDA=(NStates=10,Root=1) Opt','TDA 激发态优化'],
  ]],
  ['核磁与电磁性质', [
    ['NMR=GIAO','核磁屏蔽'], ['NMR=SpinSpin','自旋耦合'], ['NMR=CSGT','连续规范变换'], ['NMR=IGAIM','原子规范原点'],
    ['Polar','极化率'], ['Polar=OptRot','旋光度'], ['Polar=ROA','检查点 ROA'],
    ['Prop=EFG','电场梯度'], ['Prop=Field','电场'], ['Prop=Potential','静电势'], ['Prop=EPR','超精细耦合'], ['Volume','分子体积'],
  ]],
]
export const TASKS = taskGroups.flatMap(([, jobs]) => jobs.map(([value,label]) => ({value,label})))
const compact = s => s.replace(/\s/g,'').toLowerCase()
const aliases = new Map(Object.entries({
  integral:'int', population:'pop', geometry:'geom', symm:'symmetry', nosymmetry:'nosymm',
  optimization:'opt', frequency:'freq', polarizability:'polar', properties:'prop',
}))
function key(text) {
  const name = text.split(/[=(]/,1)[0].trim().toLowerCase()
  return aliases.get(name) ?? name
}
const jobKeys = new Set('sp opt freq force stable irc ircmax scan td tda nmr polar prop volume admp bomd restart'.split(' '))
const jobTokens = route => routeTokens(route).filter(t => jobKeys.has(key(t.text)))
const signature = tokens => tokens.map(t => compact(t.text)).sort().join(' ')
const signatures = new Map(TASKS.map(({value}) => [signature(jobTokens(value)),value]))

export function getTask(route) {
  try {
    const jobs = jobTokens(route)
    return signatures.get(signature(jobs)) ?? (jobs.length ? '' : 'SP')
  } catch {
    return ''
  }
}

function replace(route, token, value) {
  if (!token) return (route && !/[,\s]$/.test(route) ? route + ' ' : route) + value
  let before = route.slice(0, token.start), after = route.slice(token.end)
  if (!value) {
    if (/[^\s,]/.test(before)) before = before.replace(/[,\s]+$/,'')
    else after = after.replace(/^[,\s]+/,'')
  }
  return before + value + after
}

export function setTask(route, value) {
  if (!TASKS.some(t => t.value === value)) throw new Error('请选择已有的计算任务。')
  const jobs = jobTokens(route)
  if (jobs.length && !signatures.has(signature(jobs)))
    throw new Error('当前任务含自定义选项或多个任务。请先在关键词中核对，再切换预设。')
  if (signature(jobs) === signature(jobTokens(value))) return route
  for (let i = jobs.length - 1; i > 0; i--) route = replace(route, jobs[i], '')
  return replace(route, jobs[0], value)
}

// Each option row is one mutually exclusive family. Independent flags get separate rows.
const sections = []
function add(category, title, kind, choices, keyword = '', hint = '') {
  const entries = (typeof choices === 'string' ? choices.split(' ') : choices).map(item => {
    const [value, label = '', example] = Array.isArray(item) ? item : [item]
    const code = keyword ? keyword + '=' + value : value
    return { kind, keyword, value, label, code, example }
  })
  sections.push({ category, title, entries, hint })
}
for (const [title, tasks] of taskGroups) add('计算任务',title,'task',tasks)
for (const [title, names] of methodGroups) {
  if (names.startsWith('CASSCF(')) {
    add('理论方法',title,'cas','CASSCF','','按电子数、轨道数指定活性空间。请核对初猜轨道及占据，示例数值不代表适用于当前分子。')
  } else add('理论方法',title,'method',names)
}
for (const [title, names] of basisGroups) add('基组与赝势',title,'basis',names)
const flags = (category, title, choices, hint) => add(category,title,'flag',choices,'',hint)
const options = (category, title, keyword, choices, hint) => add(category,title,'option',choices,keyword,hint)
const numbers = (category, title, keyword, choices, hint = '') =>
  add(category,title,'number',choices,keyword,hint || '编辑数值后按回车，或点击参数名写入关键词。')
const opt = '优化与路径', freq = '频率与激发', sol = '溶剂与色散', scf = 'SCF 与积分'
const pop = '布居与性质', wave = '波函数与几何', basis = '基组与赝势'
flags(basis,'d 函数','5D 6D')
flags(basis,'f 函数','7F 10F')
flags(basis,'自定义赝势','Pseudo=Read','搭配 Gen 时，应用后在「专项设置」中填写赝势段。')
flags(basis,'基组输出','GFInput GFPrint')
options(opt,'结构收敛','Opt','Loose Tight VeryTight')
options(opt,'初始力常数','Opt','CalcFC CalcAll ReadFC RCFC CalcHFFC')
options(opt,'优化坐标','Opt','Cartesian Z-Matrix Redundant')
options(opt,'冗余内坐标约束','Opt','ModRedundant','应用后在「专项设置」中填写约束或扫描段。')
options(opt,'优化目标','Opt','TS QST2 QST3','QST2、QST3 需在「专项设置」中提供两组、三组原子顺序一致的结构。')
options(opt,'过渡态曲率检验','Opt','EigenTest NoEigenTest','仅在明确原因时才关闭曲率检验。')
numbers(opt,'优化步数与步长','Opt',[['MaxCycles','最多步数',128],['MaxStep','步长上限',10],['RecalcFC','重算间隔',5]],'MaxStep 按 0.01 bohr 或弧度计。RecalcFC 指重新计算力常数的步数间隔。')
options(opt,'反应路径方向','IRC','Forward Reverse','从过渡态向两侧追踪时省略方向选项，先检查虚频振动方向。')
options(opt,'反应路径力常数','IRC','CalcFC RCFC CalcAll')
options(opt,'反应路径算法','IRC','HPC EulerPC LQA DVV Euler')
options(opt,'反应路径坐标','IRC','MassWeighted Cartesian')
options(opt,'反应路径收敛','IRC','Tight VeryTight')
numbers(opt,'反应路径采样','IRC',[['MaxPoints','每侧点数',20],['StepSize','步长',10],['MaxCycle','迭代上限',30],['ReCalc','重算间隔',5]],'StepSize 正值以 0.01 bohr 计，负值以 0.01 amu½·bohr 计。ReCalc 正值按预测步、负值按校正步重算力常数。')
options(freq,'频率算法','Freq','Analytic Numerical ReadFC')
numbers(freq,'数值微分步长','Freq',[['Step','位移步长',10]],'默认坐标单位下，每单位步长对应 0.0001 Å。')
options(freq,'拉曼强度','Freq','Raman NoRaman')
for (const [label, value] of [['振动圆二色谱','VCD'],['拉曼光学活性','ROA'],['非谐性','Anharmonic'],['受阻转子','HinderedRotor'],
  ['振转耦合','VibRot'],['内坐标振型','InternalModes'],['保存简正振型','SaveNormalModes'],
  ['高精度振型','HPModes'],['同位素与热化学附加段','ReadIsotopes']]) options(freq,label,'Freq',value)
numbers(freq,'热化学条件','',[['Temperature','温度 K',298.15],['Pressure','压力 atm',1],['Scale','频率缩放',1]],
  '拖动微调后松手写入下方关键词。直接输入后按回车，或点击参数名。')
for (const model of ['TD','TDA']) {
  numbers(freq,model === 'TD' ? '含时激发态 TD-DFT' : 'Tamm–Dancoff 近似',model,[['NStates','激发态数',10],['Root','目标态',1],['Conver','收敛指数',6]])
  options(freq,'闭壳层激发自旋',model,[['Singlets','单重态'],['Triplets','三重态'],['50-50','两类自旋']])
  options(freq,'激发态溶剂化',model,[['EqSolv','平衡'],['NonEqSolv','非平衡']])
  options(freq,'激发态初猜',model,'IVOGuess NoIVOGuess')
  options(freq,'非绝热耦合',model,'NAC NoNAC')
}
options(sol,'连续介质模型','SCRF','SMD PCM IEFPCM CPCM','单独指定溶剂时采用默认模型，单独指定模型时默认溶剂为水。')
const solvents = [
  ['Water','水'],['Methanol','甲醇'],['Ethanol','乙醇'],['Acetonitrile','乙腈'],['Acetone','丙酮'],
  ['Dichloromethane','二氯甲烷'],['Chloroform','氯仿'],['Benzene','苯'],['Toluene','甲苯'],['Pyridine','吡啶'],
  ['Tetrahydrofuran','四氢呋喃 THF'],['DiethylEther','乙醚'],['DimethylSulfoxide','二甲基亚砜 DMSO'],
  ['n-Hexane','正己烷'],['EthylEthanoate','乙酸乙酯'],['CarbonTetrachloride','四氯化碳'],
  ['DiChloroEthane','二氯乙烷'],['ChloroBenzene','氯苯'],['FluoroBenzene','氟苯'],['BromoBenzene','溴苯'],
  ['CycloHexane','环己烷'],['CycloPentane','环戊烷'],['n-Pentane','正戊烷'],['Heptane','庚烷'],['n-Octane','正辛烷'],
  ['NitroMethane','硝基甲烷'],['NitroBenzene','硝基苯'],['EthylBenzene','乙苯'],['o-Xylene','邻二甲苯'],
  ['m-Xylene','间二甲苯'],['o-DiChloroBenzene','邻二氯苯'],['Aniline','苯胺'],['BenzoNitrile','苯甲腈'],
  ['2-Propanol','异丙醇'],['1-Butanol','正丁醇'],['2-Butanol','仲丁醇'],['2-Methyl-2-Propanol','叔丁醇'],
  ['n-Octanol','正辛醇'],['FormicAcid','甲酸'],['AceticAcid','乙酸'],['Formamide','甲酰胺'],
  ['Butanone','丁酮'],['CarbonDiSulfide','二硫化碳'],['Generic','自定义溶剂'],
]
export {solvents as SOLVENTS}
options(sol,'溶剂','SCRF',solvents.map(([solvent,label]) => ['Solvent=' + solvent,label]))
options(sol,'读取溶剂附加段','SCRF','Read','选择 Generic 时自动加入 Read。应用后请在「专项设置」中补全参数。')
flags(sol,'经验色散',['GD2','GD3','GD3BJ'].map(x => 'EmpiricalDispersion=' + x),'请核对所选泛函是否有对应参数，避免叠加已有的色散项。')
options(scf,'自洽场迭代算法','SCF','XQC QC YQC DIIS CDIIS Fermi SD SSD')
options(scf,'动态阻尼','SCF','Damp NoDamp')
options(scf,'自洽场收敛','SCF','Tight')
options(scf,'积分存储方式','SCF','Direct InCore Conventional')
options(scf,'可变精度','SCF','VarAcc NoVarAcc')
options(scf,'关闭轨道对称性限制','SCF','NoSymm')
numbers(scf,'迭代与能级移动','SCF',[['MaxCycle','迭代上限',512],['Conver','收敛指数',8],['VShift','能级移动',100],
  ['NDamp','阻尼步数',10],['MaxConventionalCycles','常规迭代上限',128]],'VShift 以 mHartree 计，填 −1 可关闭能级移动。')
options(scf,'DFT 积分网格','Int','FineGrid UltraFine SuperFineGrid Grid=SG1 Grid=Coarse')
numbers(scf,'积分精度','Int',[['Acc2E','双电子积分精度指数',12],['ECPAcc','赝势精度指数',12]])
options(wave,'初猜轨道','Guess','Harris Huckel Core INDO Read')
options(wave,'混合前线轨道','Guess','Mix')
options(wave,'每步重建初猜','Guess','Always')
options(wave,'几何来源','Geom','Check AllCheck','Check 保留标题、电荷及多重度。AllCheck 连同这些信息一起从检查点读取。')
options(wave,'显式连接表','Geom','Connectivity')
flags(wave,'分子对称性','NoSymm Symmetry=Loose Symmetry=Follow Symmetry=None')
flags(wave,'电子密度','Density=Current Density=SCF Density=All')
options(pop,'轨道输出量','Pop','Full Regular Minimal None')
options(pop,'原子电荷分析','Pop','Hirshfeld MBS')
options(pop,'静电势拟合电荷','Pop','MK CHelp CHelpG HLY')
options(pop,'自然布居与键轨道','Pop','NPA NBO NBORead')
options(pop,'自然轨道','Pop','NaturalOrbitals NaturalTransitionOrbitals')
options(pop,'每步布居分析','Pop','Always')
options(pop,'核磁共振','NMR','GIAO CSGT IGAIM SingleOrigin All')
options(pop,'核自旋耦合','NMR','SpinSpin')
options(pop,'电性质','Prop','EFG Potential Field EPR')
options(pop,'极化与旋光','Polar','OptRot Raman ROA')
options(pop,'频率依赖响应','CPHF','RdFreq','应用后在「专项设置」中补充入射光频率或波长。')
options(pop,'静态响应','CPHF','Static NoStatic')
options(pop,'响应方程求解','CPHF','Simultaneous Separate')
numbers(pop,'响应方程收敛','CPHF',[['Conver','收敛指数',8],['MaxInv','内存求逆维度上限',5000]])
add(pop,'有限电场','field','Field','','选择轴向并输入非零整数。每单位为 0.0001 a.u.，请核对分子取向。')
numbers(pop,'基组重叠误差校正','',[['Counterpoise','片段数',2]])

const searchNames = new Map(Object.entries({
  PBE1PBE:'PBE0', wB97XD:'ωB97X-D wb97x-d', M062X:'M06-2X', M052X:'M05-2X', HSEH1PBE:'HSE06',
  '6-31G(d)':'6-31G*', '6-31G(d,p)':'6-31G**', 'Hirshfeld':'CM5', NBO:'自然键轨道',
  'Solvent=EthylEthanoate':'EthylAcetate EtOAc', 'Solvent=2-Propanol':'IPA Isopropanol',
  'Solvent=Dichloromethane':'DCM CH2Cl2', 'Solvent=Acetonitrile':'MeCN CH3CN',
  'Solvent=Water':'H2O', 'Solvent=Methanol':'MeOH', 'Solvent=Ethanol':'EtOH',
  'Solvent=DiChloroEthane':'DCE', 'Solvent=AceticAcid':'AcOH', 'Solvent=Chloroform':'CHCl3',
  'Solvent=Generic':'自定义介电常数 Eps EpsInf',
}))
function searchable(text) { return compact(text).replaceAll('-','') }
for (const section of sections) for (const item of section.entries) {
  item.index = searchable([section.category,section.title,item.label,item.code,searchNames.get(item.value)].join(' '))
}

const parameterRows = sections.filter(s => !['task','method','basis','cas'].includes(s.entries[0].kind))
const numbersOnly = new Set(['temperature','pressure','scale'])
const knownKeys = new Set([...jobKeys,...parameterRows.flatMap(r => r.entries.map(e => key(e.code)))])
const scalarFields = parameterRows.flatMap(r => r.entries.filter(e => !e.keyword && e.kind === 'number'))
const fieldRows = new Map()
for (const row of parameterRows) {
  const name = key(row.entries[0].keyword)
  if (!name) continue
  if (!fieldRows.has(name)) fieldRows.set(name,[])
  fieldRows.get(name).push(row)
}
function sameFamily(a,b) {
  if (key(a) === key(b)) return true
  const names = [key(a), key(b)]
  return names.includes('nosymm') && names.includes('symmetry')
}
function familyMatches(row, text) {
  const value = compact(text)
  if (row.entries.some(e => sameFamily(text, e.value))) return true
  if (row.entries[0].code === 'Int=FineGrid') return /^grid=|^(?:fine|ultrafinegrid|superfine)$/.test(value)
  if (row.entries[0].code === 'Geom=Check') return value === 'checkpoint'
  return false
}
function splitKeyword(token) {
  const match = token.text.match(/^([a-z0-9]+)\s*(?:=\s*)?(.*)$/i)
  if (!match) throw new Error('请在关键词中手动核对此项。')
  const [, name, raw] = match
  const body = raw.startsWith('(') && raw.endsWith(')') ? raw.slice(1,-1) : raw
  return { name, options: routeTokens(body).map(t => t.text) }
}
function optionMatches(row, text, target) {
  if (target.kind === 'number') {
    if (/^maxcycles?$/i.test(target.value)) return /^maxcycles?$/.test(key(text))
    if (target.code === 'SCF=Conver') return ['conver','tight'].includes(key(text))
    if (target.code === 'SCF=VShift') return ['vshift','novshift'].includes(key(text))
    return key(text) === key(target.value)
  }
  if (target.code === 'SCF=Tight' && key(text) === 'conver') return true
  return familyMatches(row,text)
}
function validateNumber(entry, input) {
  if (entry.code === 'IRC=StepSize' || entry.code === 'IRC=ReCalc') {
    if (!/^[+-]?\d+$/.test(input) || !Number.isSafeInteger(+input) || !+input)
      throw new Error('IRC ' + entry.label + '须为非零整数。')
    return
  }
  if (entry.code === 'SCF=VShift' && input === '-1') return
  const decimal = numbersOnly.has(key(entry.value))
  const n = Number(input)
  if (!Number.isFinite(n) || n <= 0 || !(decimal ? /^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i : /^\d+$/).test(input) ||
      (!decimal && !Number.isSafeInteger(n))) throw new Error(entry.label + '须为' + (decimal ? '正数。' : '正整数。'))
  if (entry.value === 'Counterpoise' && n < 2) throw new Error('片段数至少为 2。')
}

export function casscfMethod(electrons, orbitals) {
  for (const n of [electrons,orbitals]) {
    if (!/^\d+$/.test(n) || !Number.isSafeInteger(+n) || +n <= 0) throw new Error('活性电子数与轨道数都须为正整数。')
  }
  if (+electrons > 2 * +orbitals) throw new Error('每个活性轨道最多容纳两个电子。')
  return 'CASSCF(' + Number(electrons) + ',' + Number(orbitals) + ')'
}

const fieldValue = /^([XYZ])([+-]\d+)$/i
function dipoleField(input) {
  const match = input.match(fieldValue)
  if (!match || !Number.isSafeInteger(+match[2]) || !Number(match[2]))
    throw new Error('请选择电场方向并填写非零整数场强。')
  return 'Field=' + match[1].toUpperCase() + match[2]
}

function choose(route, row, item, input) {
  if (item.kind === 'task') return setTask(route,item.value)
  if (item.kind === 'number') validateNumber(item,input)
  const selected = item.kind === 'number' ? item.value + '=' + input : item.value
  const matches = routeTokens(route).filter(token => item.keyword ? key(token.text) === key(item.keyword)
    : optionMatches(row,token.text,item))
  if (matches.length > 1) throw new Error('关键词重复，请先在原文中核对 ' + (item.keyword || item.value) + '。')
  const token = matches[0]
  const remove = text => item.kind !== 'number' && compact(text) === compact(selected)
  if (item.kind === 'field') {
    if (token && !/^field\s*=\s*[xyz][+-]\d+$/i.test(token.text))
      throw new Error('已有自定义 Field 设置，请在关键词中手动调整。')
    return replace(route,token,dipoleField(input))
  }
  if (!item.keyword) {
    if (token && item.kind === 'flag' && !row.entries.some(e => compact(e.value) === compact(token.text)))
      throw new Error('已有自定义设置 ' + token.text + '，请在关键词中手动调整。')
    return replace(route,token,token && remove(token.text) ? '' : selected)
  }
  const { name, options } = token ? splitKeyword(token) : { name:item.keyword, options:[] }
  const current = options.filter(option => optionMatches(row,option,item))
  if (current.length > 1) throw new Error(name + ' 有多个同类选项，请在关键词中核对。')
  if (item.keyword === 'SCRF' && key(item.value) === 'solvent' && current.length &&
      /^solvent=(?:[a-z]|\d+)$/i.test(compact(current[0])))
    throw new Error('溶剂名可能包含逗号，请在关键词中手动调整。')
  if (!current.length) options.push(selected)
  else {
    const idx = options.indexOf(current[0])
    if (remove(current[0])) options.splice(idx,1)
    else options[idx] = selected
  }
  if (selected === 'Solvent=Generic' && options.includes(selected) && !options.some(o => key(o) === 'read'))
    options.push('Read')
  let updated = ''
  if (options.length) {
    const grouped = options.length > 1 || options[0].includes('=')
    updated = name + '=' + (grouped ? '(' + options.join(',') + ')' : options[0])
  } else if (jobKeys.has(key(name))) updated = name
  return replace(route, token, updated)
}

export function setParameter(route, code, input) {
  for (const row of parameterRows) {
    const item = row.entries.find(e => e.code === code)
    if (item) return choose(route,row,item,String(input))
  }
  throw new Error('未找到该参数。')
}


function inspectRoute(route) {
  const groups = new Map()
  for (const token of routeTokens(route)) {
    const k = key(token.text)
    if (!groups.has(k)) groups.set(k, [])
    groups.get(k).push(token)
  }
  return groups
}

export function reviewParameters({method, basis, route}) {
  const errors = [], notes = []
  const name = /^[a-z\d][a-z\d+*.'_-]*(?:\([a-z\d+*.,'_-]+\)[a-z\d+*.'_-]*)*$/i
  if (!name.test(method) && !isOniom(method)) errors.push('请填写单个方法名。')
  const cas = method?.match(/^CASSCF\((\d+),(\d+)\)$/i)
  if (cas) {
    try { casscfMethod(cas[1],cas[2]) } catch (e) { errors.push(e.message) }
    notes.push('请核对活性空间的电子数、轨道数和初猜轨道顺序。')
  } else if (/^CASSCF(?:$|\([^,)]*(?:,[^,)]*)?\)$)/i.test(method)) errors.push('请指定活性电子数与轨道数，例如 CASSCF(4,6)。')
  if (/^(?:U|R)?MP5$/i.test(method)) notes.push('Gaussian 16 的 MP5 采用开壳层实现，请核对自旋和磁盘需求。')
  if (/^aug-cc-pV6Z$/i.test(basis)) notes.push('请核对元素范围，aug-cc-pV6Z 仅覆盖 H、B、C、N、O。')
  if (requiresBasis(method) ? !name.test(basis) : basis !== '')
    errors.push(requiresBasis(method) ? '请填写单个基组名。' : '该方法不使用独立基组。')
  if (/[#%!\r\n\0]/.test(route) || /--link1--/i.test(route) || /[\\/:@]/.test(route.replace(/\bIOp\([\d/,+\s=-]+\)/gi,'')))
    errors.push('关键词只填写一行，方法与基组请分栏填写。其他指令和注释请在 GJF 原文编辑。')
  let groups
  try { groups = inspectRoute(route) } catch (e) {
    return { errors:[...errors,e.message], notes }
  }
  const has = k => groups.has(k)
  const group = k => groups.get(k)?.[0]?.text ?? ''
  for (const [k, tokens] of groups) {
    if (!knownKeys.has(k)) continue
    if (tokens.length > 1) errors.push('请合并重复关键词 ' + k.toUpperCase() + '。')
    if (/(?:=\s*$|=\s*\(\s*\)|=\s*[,)]|,\s*,)/.test(tokens[0].text)) errors.push('请补全选项 ' + k.toUpperCase() + '。')
    const scalar = scalarFields.find(e => key(e.value) === k)
    if (scalar) {
      const value = tokens[0].text.split('=')[1]?.trim()
      if (value && !value.startsWith('(')) {
        try { validateNumber(scalar,value) } catch (e) { errors.push(e.message) }
      }
    }
    const rows = fieldRows.get(k)
    if (!rows) continue
    let opts
    try { opts = splitKeyword(tokens[0]).options } catch (e) { errors.push(e.message); continue }
    for (const row of rows) {
      const fields = row.entries[0].kind === 'number' ? row.entries : row.entries.slice(0,1)
      for (const field of fields) {
        const found = opts.filter(o => optionMatches(row,o,field))
        if (found.length > 1 && field.code !== 'SCF=Conver') errors.push(row.title + '选项冲突，请核对 ' + found.join('、') + '。')
        if (field.kind === 'number' && found.length) {
          const val = found[0].split('=')[1]
          if (val != null && !(field.value === 'NStates' && /^read$/i.test(val.trim()))) {
            try { validateNumber(field,val.trim()) } catch (e) { errors.push(e.message) }
          }
        }
      }
    }
  }
  const jobs = [...groups.keys()].filter(k => jobKeys.has(k))
  if (jobs.length > 1 && jobs.some(k => ['sp','stable','irc','scan'].includes(k)))
    errors.push('请拆分当前任务，核对 ' + jobs.join('、') + ' 的组合。')
  if (has('stable') && !supportsStable(method)) errors.push('稳定性检查需使用已识别的 HF 或 DFT 方法。')
  if (isComposite(method) && jobs.length)
    errors.push('组合方法已包含计算流程，请清除独立任务关键词。')
  if (has('nosymm') && has('symmetry')) errors.push('请只选一种分子对称性设置。')
  if (has('5d') && has('6d') || has('7f') && has('10f')) errors.push('同一角动量的基函数表示方式冲突。')
  if (has('empiricaldispersion') && /^(?:RO|R|U)?(?:wB97XD|APFD|B97D3?|B2PLYPD3?|mPW2PLYPD|DSDPBEP86)$/i.test(method))
    errors.push('该方法已包含色散修正，请移除额外的 EmpiricalDispersion。')
  if (has('td') && has('tda')) errors.push('TD 和 TDA 请选择一种激发态模型。')
  if (has('td') || has('tda')) {
    const td = group('td') || group('tda')
    const root = td.match(/\bRoot\s*=\s*(\d+)/i)?.[1]
    const count = td.match(/\bNStates\s*=\s*(\d+)/i)?.[1]
    if (count && Number(root) > Number(count)) errors.push('目标态 Root 不能超过激发态数 NStates。')
    if (!supportsStable(method)) notes.push('请核对所选方法对激发态模型的支持。')
    if (/\b(?:Singlets|Triplets|50-50)\b/i.test(td)) notes.push('激发自旋选项适用于闭壳层单重态参考波函数。')
  }
  if (has('field') && /^field\s*=\s*[xyz][+-]\d+$/i.test(group('field'))) {
    const value = group('field').split('=')[1].trim()
    try {
      dipoleField(value)
      const strength = Number(value.slice(1)) / 10000
      notes.push(value[0].toUpperCase() + ' 轴电场为 ' + strength + ' a.u.，请核对分子取向。')
    } catch (e) { errors.push(e.message) }
  }
  if (has('irc') && !/\b(?:RCFC|CalcFC|CalcAll|ReadCartesianFC|Restart|GradientOnly)\b/i.test(group('irc')))
    errors.push('IRC 需指定初始力常数来源，可选 CalcFC 或从检查点读取 RCFC。')
  if (/\b(?:ReadFC|RCFC|Restart|AllCheck|Check|Checkpoint)\b/i.test(route) || /\bRead\b/i.test(group('guess')))
    notes.push('请在原文核对 %chk、%oldchk 及检查点内容。Geom=Check 不写坐标，AllCheck 还需省略标题和电荷多重度。')
  const extra = []
  if (/^Gen(?:ECP)?$/i.test(basis)) extra.push('分元素基组')
  if (/^GenECP$/i.test(basis) || /\bread\b/i.test(group('pseudo'))) extra.push('赝势段')
  if (/\bModRedundant\b/i.test(route)) extra.push('约束或扫描段')
  if (/\bQST[23]\b/i.test(group('opt'))) extra.push('原子顺序一致的反应物与产物结构，QST3 还需过渡态初猜')
  if (has('scan')) extra.push('刚性扫描的 Z 矩阵及扫描变量')
  if (has('counterpoise')) extra.push('片段归属、总体系及各片段的电荷与多重度')
  if (/^AMBER$/i.test(method)) extra.push('AMBER 原子类型与电荷')
  if (/\bReadIsotopes\b/i.test(route)) extra.push('温度、压力、可选缩放系数和逐原子同位素质量')
  if (/\bNBORead\b/i.test(group('pop'))) extra.push('$NBO 指令段')
  const checkpointSpectrum = group('polar').match(/\b(ROA|Raman)\b/i)?.[1]
  if (checkpointSpectrum) {
    notes.push('Polar=' + checkpointSpectrum + ' 需要前序频率检查点的力常数。无检查点时可在「专项设置」用 Freq=' + checkpointSpectrum + ' 同步计算。')
  } else if (/\bRdFreq\b/i.test(group('cphf')) || /\bROA\b/i.test(group('freq'))) {
    extra.push('入射光频率或波长')
    if (!has('freq') && !has('polar')) notes.push('请将 CPHF=RdFreq 与 Freq 或 Polar 一起使用。')
  }
  const scrf = group('scrf')
  const generic = /\bSolvent\s*=\s*Generic\b/i.test(scrf)
  if (generic && !/\bRead\b/i.test(scrf)) errors.push('自定义溶剂需要 SCRF 的 Read 选项。')
  if (/\bRead\b/i.test(scrf)) extra.push(generic && /\bSMD\b/i.test(scrf) ? '自定义 SMD 溶剂的七项实数参数' : '溶剂模型参数段')
  if (extra.length) notes.unshift('应用后请到「专项设置」核对' + extra.join('、') + '。')
  if (/\bConnectivity\b/i.test(group('geom'))) notes.push('请核对坐标后的原子连接表及键级。')
  if (has('scf') && /\b(?:QC|XQC)\b/i.test(group('scf')) && /^ROHF$/i.test(method)) notes.push('请核对 ROHF 与二次收敛算法的适用性。')
  return { errors, notes }
}

function element(tag, text, className) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text) node.textContent = text
  return node
}

export function openMethods({ method = '', basis = '', route = '', search = '', onApply }) {
  const dialog = element('dialog', '', 'methods')
  dialog.setAttribute('aria-label','专业参数库')
  dialog.innerHTML = [
    '<div class="ml-head"><h2>专业参数库</h2><input name="methodSearch" type="search" autofocus aria-label="搜索专业参数" placeholder="搜索任务、方法、基组或关键词">',
    '<button type="button" data-cancel-methods aria-label="关闭">×</button></div>',
    '<div class="ml-body"><div class="ml-categories"></div><div class="ml-list"></div></div>',
    '<div class="ml-draft"><label>方法<input name="draftMethod"></label><label>基组<input name="draftBasis"></label>',
    '<label>计算关键词<input name="draftRoute" placeholder="可直接编辑，省略 #、方法和基组"></label></div>',
    '<div class="ml-foot"><p role="status" aria-live="polite"></p><button type="button" data-reset-methods>还原</button>',
    '<button type="button" data-apply-methods class="primary">应用到本步</button></div>',
  ].join('')
  const $ = selector => dialog.querySelector(selector)
  const nav = $('.ml-categories'), list = $('.ml-list'), status = $('[role=status]')
  const filter = $('[name=methodSearch]'), methodBox = $('[name=draftMethod]'), basisBox = $('[name=draftBasis]')
  const routeBox = $('[name=draftRoute]'), apply = $('[data-apply-methods]')
  const categories = [...new Set(sections.map(s => s.category))]
  let category = categories[0], lastBasis = basis
  filter.value = search
  const read = () => ({ method:methodBox.value.trim(), basis:basisBox.value.trim(), route:routeBox.value })
  const show = (message,error = false) => {
    status.textContent = message
    status.classList.toggle('ml-error',error)
    status.scrollTop = 0
  }
  const items = new Map()
  const sliders = new Map(), pendingNumbers = new Map()
  let activeSpace, electric
  function sync() {
    const draft = read()
    const task = isComposite(draft.method) ? '' : getTask(draft.route)
    const { errors, notes } = reviewParameters(draft)
    apply.disabled = errors.length > 0
    show((errors.length ? errors : notes).join(' ') || '仅调整本步草稿。应用前请核对方法、元素覆盖及版本兼容性。', !!errors.length)
    let groups
    const optionsByKey = new Map()
    try {
      groups = inspectRoute(draft.route)
      for (const [k, tokens] of groups) {
        if (fieldRows.has(k)) optionsByKey.set(k, splitKeyword(tokens[0]).options)
      }
    } catch { groups = new Map() }
    if (activeSpace) {
      const match = draft.method.match(/^CASSCF\((\d+),(\d+)\)$/i)
      activeSpace.electrons.value = match?.[1] ?? ''
      activeSpace.orbitals.value = match?.[2] ?? ''
      activeSpace.button.classList.toggle('ml-set',!!match)
    }
    if (electric) {
      const match = groups.get('field')?.[0].text.match(/^Field\s*=\s*([xyz])([+-]\d+)$/i)
      electric.axis.value = match?.[1].toUpperCase() ?? 'X'
      electric.strength.value = match?.[2] ?? ''
      electric.button.classList.toggle('ml-set',!!match)
    }
    for (const [button, item] of items) {
      const token = groups.get(key(item.code))?.[0]
      const opts = optionsByKey.get(key(item.keyword)) ?? []
      button.disabled = item.kind === 'basis' && basisBox.disabled
      if (item.kind === 'cas' || item.kind === 'field') continue
      if (item.kind === 'number') {
        const input = button.parentElement.querySelector('input')
        const current = item.keyword ? opts.find(o => key(o) === key(item.value)) : token?.text
        input.placeholder = String(item.example)
        input.value = pendingNumbers.get(item) ?? current?.split('=')[1]?.trim() ?? ''
        sliders.get(item)?.refresh()
        button.classList.toggle('ml-set',Boolean(current))
        continue
      }
      const selected = item.kind === 'method' ? compact(draft.method) === compact(item.value) :
        item.kind === 'basis' ? compact(draft.basis) === compact(item.value) :
        item.kind === 'task' ? task === item.value :
        item.keyword ? opts.some(o => compact(o) === compact(item.value)) : token && compact(token.text) === compact(item.value)
      button.setAttribute('aria-pressed',String(!!selected))
    }
    if (pendingNumbers.size) {
      apply.disabled = true
      show('请先写入未确认的数值，或点击「还原」。' + [...pendingNumbers.keys()].map(item => item.code).join('、'))
    }
  }
  function updateBasis() {
    const free = !requiresBasis(methodBox.value.trim())
    if (free && !basisBox.disabled) { lastBasis = basisBox.value; basisBox.value = '' }
    if (!free && basisBox.disabled) basisBox.value = lastBasis
    basisBox.disabled = free
    basisBox.placeholder = free ? '无需基组' : '输入基组'
  }
  function reset() {
    pendingNumbers.clear()
    methodBox.value = method
    basisBox.disabled = false
    basisBox.value = lastBasis = basis
    routeBox.value = route
    updateBasis()
    sync()
  }
  function compoundEntry(target, button, item) {
    const isCas = item.kind === 'cas'
    const fields = element('div','','ml-number ml-compound')
    function control(name,label,example) {
      const input = element(example ? 'input' : 'select')
      input.name = name
      input.setAttribute('aria-label',label)
      if (example) {
        input.placeholder = example
        input.inputMode = 'numeric'
        input.addEventListener('keydown',e => {
          if (e.key === 'Enter') { e.preventDefault(); button.click() }
        })
      } else {
        for (const axis of ['X','Y','Z']) input.append(element('option',axis))
      }
      input.addEventListener('input',() => {
        apply.disabled = true
        let message = '按回车或点击 ' + item.code + ' 写入当前设置。'
        if (!isCas && /^[+-]?\d+$/.test(electric.strength.value)) {
          message = electric.axis.value + ' 轴电场为 ' + Number(electric.strength.value) / 10000 + ' a.u.。' + message
        }
        show(message)
      })
      const wrapper = element('label', label)
      wrapper.append(input)
      fields.append(wrapper)
      return input
    }
    if (isCas) {
      activeSpace = { button, electrons:control('activeElectrons','活性电子数','4'), orbitals:control('activeOrbitals','活性轨道数','6') }
    } else {
      electric = { button, axis:control('fieldAxis','方向'), strength:control('fieldStrength','场强系数','+10') }
    }
    button.textContent = item.code
    button.addEventListener('click',() => {
      try {
        if (isCas) {
          methodBox.value = casscfMethod(activeSpace.electrons.value.trim(),activeSpace.orbitals.value.trim())
          updateBasis()
        } else {
          const n = electric.strength.value.trim()
          routeBox.value = setParameter(routeBox.value,'Field',electric.axis.value + (/^\d/.test(n) ? '+' : '') + n)
        }
        sync()
      } catch (e) { show(e.message,true) }
    })
    fields.append(button)
    target.append(fields)
  }
  function render() {
    const query = searchable(filter.value)
    for (const slider of sliders.values()) slider.destroy()
    sliders.clear()
    items.clear()
    activeSpace = electric = null
    list.replaceChildren()
    list.scrollTop = 0
    for (const button of nav.children) {
      button.setAttribute('aria-pressed',String(!query && category === button.textContent))
    }
    for (const row of sections) {
      if (!query && category !== row.category) continue
      const entries = row.entries.filter(e => e.index.includes(query))
      if (!entries.length) continue
      const block = element('div','','ml-section')
      const title = element('h3',row.title)
      if (row.entries[0].keyword) title.append(element('code',row.entries[0].keyword))
      block.append(title)
      if (row.hint) block.append(element('p',row.hint))
      const buttons = element('div','','ml-values')
      for (const item of entries) {
        const button = element('button')
        button.type = 'button'
        button.dataset.parameter = item.code
        button.title = item.code
        items.set(button,item)
        if (item.kind === 'cas' || item.kind === 'field') {
          compoundEntry(buttons,button,item)
          continue
        }
        let number
        if (item.kind === 'number') {
          const thermal = numbersOnly.has(key(item.value))
          const field = element(thermal ? 'div' : 'label',thermal ? item.label.split(' ')[0] : item.label,'ml-number')
          number = element('input')
          number.inputMode = 'decimal'
          number.setAttribute('aria-label', item.label)
          number.addEventListener('input',() => {
            pendingNumbers.set(item,number.value)
            apply.disabled = true
            show('按回车或点击 ' + item.value + ' 写入当前数值。')
          })
          button.textContent = item.value
          button.setAttribute('aria-label','设置 ' + item.code)
          number.addEventListener('keydown',e => { if (e.key === 'Enter') { e.preventDefault(); button.click() } })
          field.append(number,button)
          buttons.append(field)
          if (thermal) sliders.set(item,thermalSlider(number,key(item.value),{
            row:field,
            fallback:() => pendingNumbers.has(item) ? undefined : item.example,
            validate:value => validateNumber(item,value.trim()),
            onCommit:() => button.click(),
          }))
        } else {
          if (item.label) button.append(element('span',item.label))
          button.append(element('code',item.value.replace(/^Solvent=/,'')))
          buttons.append(button)
        }
        button.addEventListener('click',() => {
          try {
            if (item.kind === 'method') { methodBox.value = item.value; updateBasis() }
            else if (item.kind === 'basis') basisBox.value = item.value
            else routeBox.value = choose(routeBox.value,row,item,number && (number.value.trim() || number.placeholder))
            pendingNumbers.delete(item)
            sync()
          } catch (e) { show(e.message,true) }
        })
      }
      block.append(buttons)
      list.append(block)
    }
    if (!items.size) list.append(element('p','未找到匹配项。可直接在下方编辑方法、基组和关键词。'))
    sync()
  }
  for (const name of categories) {
    const button = element('button',name)
    button.type = 'button'
    button.addEventListener('click',() => { filter.value = ''; category = name; render() })
    nav.append(button)
  }
  filter.addEventListener('input',render)
  methodBox.addEventListener('input',() => { updateBasis(); sync() })
  basisBox.addEventListener('input',sync)
  routeBox.addEventListener('input',sync)
  $('[data-reset-methods]').addEventListener('click',reset)
  $('[data-cancel-methods]').addEventListener('click',() => dialog.close())
  apply.addEventListener('click', async () => {
    try {
      apply.disabled = true
      await onApply(read())
      dialog.close()
    } catch (e) {
      apply.disabled = false
      show(e.message,true)
    }
  })
  dialog.addEventListener('close',() => dialog.remove(),{once:true})
  dialog.addEventListener('keydown',e => e.stopPropagation())
  reset()
  render()
  document.body.append(dialog)
  dialog.showModal()
  return dialog
}
