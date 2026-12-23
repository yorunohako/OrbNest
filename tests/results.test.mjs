import assert from 'node:assert/strict'
import test from 'node:test'
import { compareRecords, parseLog, restoreRecord, resultsCSV, validateRecord, verifyStep,
  isGeometryAvailable, HARTREE_TO_KJ_MOL } from '../ui/results.mjs'

// 模拟三原子片段，焓差 0.002 Hartree 应显示为 5.251 kJ/mol。
function log(branch, stability = false) {
  const a = branch === 'A'
  return ` %oldchk=seed.chk
 %chk=work.chk
 #p B3LYP/6-31+G(d) EmpiricalDispersion=GD3BJ ${stability ? 'Stable=Opt Geom=AllCheck' : 'Opt Freq'}
 ------------------
 Charge = 0 Multiplicity = 2
 Input orientation:
 -----------------
 Center Atomic Atomic Coordinates (Angstroms)
 Number Number Type X Y Z
 -----------------
 1 6 0 0.0 0.0 0.0
 2 1 0 1.0 0.0 0.0
 3 8 0 0.0 ${a ? 1.2 : 1.3} 0.0
 -----------------
 SCF Done: E(UB3LYP) = ${a ? '-113.23' : '-113.22'} A.U. after 5 cycles
 S**2 before annihilation 0.773, after 0.752
${stability ? ' The wavefunction is stable under the perturbations considered.' : ` Optimization completed.
 Low frequencies --- -1.5 -0.0001
 Frequencies -- 11.23 220.58 3031.490
 Temperature 298.150 Kelvin. Pressure 1.00000 Atm.
 Zero-point correction= 0.034D+00 (Hartree/Particle)
 Sum of electronic and thermal Enthalpies= ${a ? '-113.100000' : '-113.098000'}
 Sum of electronic and thermal Free Energies= -113.135`}
 Normal termination of Gaussian 16`
}
const select = (branch, text = log(branch)) => ({
  ...parseLog(text, branch + '.log'), branch, active: true, review: '核对自旋和共同母体、氢参考',
})
function pair() {
  return [...['A','B'].map(b => select(b)), ...['A','B'].map(b => parseLog(log(b, true), b + '-check.log'))]
}

test('核验原文后重算科学数据，丢弃伪造摘要、步骤和扩展字段，仅保留操作信息', () => {
  const valid = pair()
  const b = valid[1]
  const meta = {id:b.id, source:b.source, digest:'a'.repeat(64), active:true, review:b.review, branch:'B',
    restartOf:'', stepId:'s1', stabilityId:valid[3].id}
  Object.assign(b, meta, {available:false, label:'假标签', extra:'不保留', stepIssue:'过期', originId:'p'})
  b.steps[0].enthalpy = b.enthalpy = -112.098000
  valid[1] = restoreRecord(b, log('B'))
  assert.equal(valid[1].available, true)
  assert.equal(valid[1].stepIssue, '')
  assert.equal(valid[1].label, b.source)
  assert.equal(valid[1].extra, undefined)
  assert.equal(valid[1].originId, undefined)
  for (const [k,v] of Object.entries(meta)) assert.equal(valid[1][k],v)
  assert.equal(validateRecord(valid[1]).steps[0].enthalpy, -113.098000)
  assert.equal(compareRecords(valid).delta.toFixed(3),'5.251')
})

test('按原文定位数值，诊断低频不计入虚频，支持 CRLF 和 D 指数', () => {
  const text = log('A').replaceAll('\n', '\r\n')
  const r = parseLog(text, 'run/output.log')
  assert.equal(r.active, false)
  assert.equal(r.branch, '')
  assert.equal(r.zpe, 0.034)
  assert.equal(r.freeEnergy, -113.135)
  assert.equal(r.temperature, 298.15)
  assert.equal(r.pressure, 1)
  assert.equal(r.spinBefore, 0.773)
  assert.equal(r.spinAfter, 0.752)
  assert.equal(r.oldchk, 'seed.chk')
  assert.equal(r.chk, 'work.chk')
  assert.deepEqual(r.imaginary, [])
  assert.equal(r.frequencies.length, 3)
  assert.equal(text.split('\r\n')[r.evidence.enthalpy.line - 1], r.evidence.enthalpy.text)
  assert.deepEqual(validateRecord(JSON.parse(JSON.stringify(r))), r)
  assert.throws(() => validateRecord({ ...r, evidence: { enthalpy: {line: -2} } }))
  assert.throws(() => validateRecord({ ...r, enthalpy: 42 }))
})

test('明确选用并有稳定性证据时可比较，无 H· 时绝对焓为空', () => {
  const valid = pair()
  const { delta, rows, absoluteReason } = compareRecords(valid)
  assert.equal(delta.toFixed(3), '5.251')
  assert.equal(rows[0].absolute, null)
  assert.equal(rows[0].stabilityId, valid[2].id)
  assert.match(absoluteReason, /H·/)
  for (const field of ['temperature','pressure','phase','method','basis','dispersion','charge','multiplicity','unit']) {
    const mismatch = pair()
    mismatch[1][field] = typeof mismatch[1][field] === 'number' ? 2.1 : '不一致'
    assert.equal(compareRecords(mismatch).delta, null, field)
  }
})

test('中断及 40 步停止保留末次电子能和证据，选用续算仍保留旧尝试', () => {
  const old = parseLog(log('B').split(' Optimization completed.')[0], 'old.log')
  old.branch = 'B'
  assert.equal(old.status, 'interrupted')
  const stop = parseLog(log('B').split(' Optimization completed.')[0] +
    ' Optimization stopped.\n -- Number of steps exceeded, NStep= 40\n Error termination via Lnk1e', 'stop.log')
  assert.equal(stop.status, 'error')
  assert.equal(stop.electronic, -113.22)
  assert.equal(stop.maxSteps, 40)
  const valid = pair()
  valid[1].restartOf = old.id
  const { delta, rows } = compareRecords([...valid, old, stop])
  assert.equal(delta.toFixed(3), '5.251')
  assert.equal(rows.length, 6)
  assert.match(rows.at(-1).reason, /40/)
  old.branch = 'A'
  assert.equal(compareRecords([...valid, old]).delta, null)
})

test('前步成功后出错、中断或改用不相关任务，不能借用旧焓', () => {
  for (const end of ['Error termination via Lnk1e', 'Link1: Proceeding to internal job step number 2.',
    '#p HF/STO-3G\n -----\n Normal termination of Gaussian 16']) {
    const valid = pair()
    valid[1] = select('B', log('B') + '\n' + end)
    assert.equal(compareRecords(valid).delta, null)
    assert.equal(valid[1].steps[0].enthalpy, -113.098000)
  }
})

test('内部 Opt/Freq 两步须核对几何、方法、色散继承和优化状态', () => {
  const valid = pair()
  const first = log('A').split(' Low frequencies')[0] + ' Normal termination of Gaussian 16'
  const second = log('A').replace(/^ %oldchk=[\s\S]*?Opt Freq/, ' #P Geom=AllCheck Guess=TCheck SCRF=Check UB3LYP/6-31+G(d) Freq')
  const combine = (a,b) => select('A', a + '\n Link1: Proceeding to internal job step number 2.\n' + b)
  valid[0] = combine(first, second)
  assert.equal(valid[0].steps.length, 2)
  assert.equal(valid[0].dispersion, 'GD3BJ')
  assert.equal(valid[0].phase, 'gas')
  assert.equal(compareRecords(valid).delta.toFixed(3), '5.251')
  valid[0] = select('A',first + '\n Entering Gaussian System, Link 0=g16\n' + second)
  assert.equal(compareRecords(valid).delta, null)
  for (const bad of [combine(first.replace('completed', 'stopped'),second),
    combine(first,second.replace('1.2 0.0','1.3 0.0')), combine(first,second.replace('UB3LYP/', 'UHF/')),
    combine(first,second.replace('Freq','EmpiricalDispersion=GD3 Freq')),
    combine(first.replace('Opt Freq', 'SCRF=Water Opt Freq'), second)]) {
    valid[0] = bad
    assert.equal(compareRecords(valid).delta, null)
  }
})

test('完整 H· 和母体证据可给出绝对值，换温度只撤销绝对值', () => {
  const valid = pair()
  const stable = ' The wavefunction is stable under the perturbations considered.\n'
  const atom = log('A').replace(/ 1 6 0[\s\S]+? 1.2 0.0/, ' 1 1 0 0.0 0.0 0.0')
    .replace('Opt Freq','Freq Stable').replace(' Optimization completed.\n','')
    .replace('0.034D+00','0.000000').replace('-113.23','-0.500000')
    .replace('0.773, after 0.752','0.750, after 0.750')
    .replace(/ Frequencies --[^\n]+/,stable).replace('-113.100000','-0.497')
  const parent = log('A').replace(' 1.2 0.0',' 1.2 0.0\n 4 1 0 0.0 1.9 0.0')
    .replace('Multiplicity = 2','Multiplicity = 1').replace('UB3LYP','RB3LYP')
    .replace(' Frequencies -- ', stable + ' Frequencies -- 100 300 400\n Frequencies -- ')
    .replace('-113.100000','-113.800000')
  valid.push(select('母体',parent), select('H·',atom))
  const initial = compareRecords(valid)
  assert.ok(Math.abs(initial.rows[0].absolute - 0.203 * 2625.49963948) < 1e-8)
  valid.at(-1).temperature = 300
  const changed = compareRecords(valid)
  assert.equal(changed.rows[0].absolute, null)
  assert.equal(changed.delta.toFixed(3), '5.251')
  assert.match(changed.absoluteReason, /温度/)
})

test('无来源、冲突、缺证据及波函数不稳定不可豁免，虚频与自旋需人工记录', () => {
  for (const override of [{ source: '' }, { available: false }, { branch: '' }, { active: false },
    { stepIssue: '结构不同' }, { spinBefore: null }, { frequencies: [] }, { enthalpy: null },
    { restartOf: 'missing' }, { review: '' }]) {
    const valid = pair()
    Object.assign(valid[0], override)
    assert.equal(compareRecords(valid).delta, null, JSON.stringify(override))
  }
  for (const replacement of ['has an internal instability.', 'is unstable.', 'unknown']) {
    const valid = pair()
    valid[2] = parseLog(log('A', true).replace('is stable under the perturbations considered.', replacement), 'e.log')
    assert.equal(compareRecords(valid).delta, null)
  }
  const list = pair()
  const missing = pair()
  missing[2].available = false
  assert.equal(compareRecords(missing).delta, null)
  assert.ok(!resultsCSV(missing).includes('5.251'))
  assert.equal(compareRecords([...list, select('A')]).delta, null)
  assert.equal(compareRecords(list.slice(0, 2)).delta, null)
  list[0] = select('A', log('A').replace('11.23', '-11.23'))
  assert.deepEqual(list[0].imaginary, [-11.23])
  list[0].review = ''
  assert.equal(compareRecords(list).rows[0].state, 'review')
  list[0].review = '已复查自旋与低频振型，确认相同参照'
  assert.equal(compareRecords(list).delta.toFixed(3), '5.251')
})

test('草稿差异、来源一致性及稳定性对应结构需核实', () => {
  const list = pair()
  const step = {settings:{method:'B3LYP',basis:'6-31+G(d)',route:'EmpiricalDispersion=GD3BJ',charge:0,multiplicity:2},
    mol:{atoms:['C','H','O'].map(element => ({ element }))}}
  assert.equal(verifyStep(list[0],step), '')
  step.mol.atoms.pop()
  assert.match(verifyStep(list[0],step), /原子|结构/)
  list[2].geometry = list[3].geometry
  assert.equal(compareRecords(list).delta, null)
})

test('同一元素序列下，残余 O–H 位点冲突不能关联到另一去氢分支', () => {
  const record = select('A')
  const atoms = ['O1','O2','H4'].map(id => ({id, element:id[0], x:0,y:0,z:0}))
  const step = {mol:{atoms,bonds:[{a:'O2',b:'H4',order:1}]}, site:{o:'O1',h:'H3'},
    settings:{method:'B3LYP',basis:'6-31+G(d)',route:'EmpiricalDispersion=GD3BJ',charge:0,multiplicity:2}}
  record.geometry = [[8,0,0,0],[8,3,0,0],[1,4,0,0]]
  assert.equal(verifyStep(record,step), '')
  record.geometry[2][1] = 1
  assert.match(verifyStep(record,step), /位点/)
})

test('核对 N、S、C 的剩余 X–H，错配、无归属、同一 X 的多个氢均阻止比较', () => {
  for (const [element,z,d] of [['N',7,1.01],['S',16,1.34],['C',6,1.09]]) {
    const [x,y] = [element+'1',element+'2']
    const atoms = [x,y,'H4'].map(id => ({id,element:id[0],x:0,y:0,z:0}))
    const step = {mol:{atoms,bonds:[{a:y,b:'H4',order:1}]},site:{o:x,h:'H3'},
      settings:{method:'B3LYP',basis:'6-31+G(d)',route:'EmpiricalDispersion=GD3BJ',charge:0,multiplicity:2}}
    const r = select('A')
    r.geometry = [[z,0,0,0],[z,3,0,0],[1,3+d,0,0]]
    assert.equal(verifyStep(r,step),'')
    r.geometry[2][1] = d
    assert.match(verifyStep(r,step),/位点|归属/)
    step.mol.bonds[0].a = x
    assert.match(verifyStep(r,step),/多个氢|具体氢|区分/)
    step.mol.bonds = []
    r.geometry[2][1] = 10
    assert.match(verifyStep(r,step),/氢|位点/)
    const fixture = (branch, stable=false) => log(branch,stable).replace(/ 1 6 0[^\n]+\n 2 1 0[^\n]+\n 3 8 0[^\n]+/,
      ` 1 ${z} 0 0 0 0\n 2 ${z} 0 3 0 0\n 3 1 0 ${branch==='A'?3:0} ${d} 0`)
    const valid = [select('A',fixture('A')),select('B',fixture('B')),
      parseLog(fixture('A',true),'checkA.log'),parseLog(fixture('B',true),'checkB.log')]
    Object.assign(valid[0],{stepId:'a',originId:'parent',site:{o:x,h:'H3'}})
    Object.assign(valid[1],{stepId:'b',originId:'parent',site:{o:x,h:'H4'}})
    assert.equal(compareRecords(valid).delta,null)
    assert.ok(!resultsCSV(valid).includes('5.251'))
    valid[1].site = {o:y,h:'H3'}
    assert.equal(compareRecords(valid).delta,null)
    valid[1].site = {o:y,h:'H4'}
    for (const record of valid.slice(0,2)) {
      const {site} = record
      const retained = site.o === x ? 'H4' : 'H3'
      const branch = {site,settings:step.settings,mol:{
        atoms:[atoms[0],atoms[1],{...atoms[2],id:retained}],
        bonds:[{a:site.o === x ? y : x,b:retained,order:1}],
      }}
      record.stepIssue = verifyStep(record,branch)
      assert.equal(record.stepIssue,'')
    }
    assert.equal(compareRecords(valid).delta.toFixed(3),'5.251')
  }
})

test('推断范围外的原子和未移除目标氢的步骤无法验证位点', () => {
  const r = select('A')
  const atoms = ['Fe','H','O'].map((element,i)=>({id:element+(i+1),element,x:i,y:0,z:0}))
  const step = {mol:{atoms,bonds:[{a:'O3',b:'H2',order:1}]},site:{o:'Fe1',h:'H4'}}
  r.geometry[0][0] = 26
  assert.match(verifyStep(r,step),/Fe–H/)
  step.site = {o:'O3',h:'H2'}
  assert.match(verifyStep(r,step),/身份冲突/)
})

test('正常结束的合成 H₂ 单点保留 SCF 电子能和原文位置，不能当作解离焓结果', () => {
  const text = ` Entering Gaussian System, Link 0=g16
 #p HF/STO-3G SP
 --------------------
 Charge = 0 Multiplicity = 1
 Standard orientation:
 --------------------
 Center Atomic Atomic Coordinates (Angstroms)
 Number Number Type X Y Z
 --------------------
 1 1 0 0.000000 0.000000 -0.370000
 2 1 0 0.000000 0.000000  0.370000
 --------------------
 SCF Done:  E(RHF) =  -1.11675931     A.U. after    2 cycles
 Normal termination of Gaussian 16`
  const r = select('A',text)
  assert.equal(r.status,'normal')
  assert.equal(r.electronic,-1.11675931)
  assert.equal(r.evidence.electronic.line,13)
  assert.equal(r.evidence.electronic.text,text.split('\n')[12])
  assert.equal(r.enthalpy,null)
  const result = compareRecords([r])
  assert.equal(result.delta,null)
  assert.equal(result.rows[0].state,'excluded')
  assert.match(result.rows[0].reason,/单点/)
})

test('CSV 中文、排除理由、单位、数值来源、引号、换行与公式字符', () => {
  const valid = pair()
  valid[0].label = '=SUM(1,2)"测试"\n文本'
  const csv = resultsCSV([...valid, parseLog('Error termination', 'failed.log')])
  for (const word of ['\ufeff', 'Hartree', 'kJ/mol', 'H·', '5.251', 'A.log', 'A-check.log', 'failed.log', '错误', "'=SUM(1,2)\"\"测试\"\"\n文本"]) {
    assert.ok(csv.includes(word), word)
  }
})

test('中断的热化学段与后续单点不可拼接，旧稳定性和焓证据不可跨 SCF 使用', () => {
  const first = log('A').split(' Normal termination')[0]
  const changed = t => t.replace('-113.22','-112.33').replace('1.3 0.0','1.4 0.0')
  const single = changed(log('B').split(' Optimization completed.')[0].replace('Opt Freq','SP'))
  for (const start of [' Entering Gaussian System, Link 0=g16\n',' --Link1--\n','']) {
    const valid = pair()
    valid[0] = select('A',first + start + single + ' Normal termination of Gaussian 16')
    valid[2] = parseLog(changed(log('B',true)), 'new.log')
    assert.equal(compareRecords(valid).delta,null)
    assert.equal(valid[0].steps[0].status,'interrupted')
    assert.equal(valid[0].enthalpy,null)
  }
  for (const [i,pattern] of [[0,/ Sum of electronic and thermal Enthalpies=.*\n/],[2,/ The wavefunction.*\n/]]) {
    const valid = pair()
    const text = log('A',i===2)
    const moved = text.replace(pattern,'').replace(' Input orientation:',text.match(pattern)[0] + ' Input orientation:')
    valid[i] = i === 0 ? select('A',moved) : parseLog(moved,'check.log')
    assert.equal(compareRecords(valid).delta,null)
  }
})

test('续算链逐段检查来源、分支和已知分子身份，不要求中断作业收敛', () => {
  const valid = pair()
  const old = parseLog(log('B').split(' Optimization completed.')[0],'old.log')
  old.branch = 'B'
  const middle = {...parseLog(' Entering Gaussian System','middle.log'),branch:'B',restartOf:old.id}
  valid[1].restartOf = middle.id
  const compare = patch => compareRecords([...valid,middle,{...old,...patch}])
  assert.equal(compare({}).delta.toFixed(3),'5.251')
  for (const patch of [{available:false},{source:''},{stepIssue:'来源已更改'},{branch:'A'},
    {charge:1},{multiplicity:1},{geometry:[[7,0,0,0]]},{restartOf:middle.id}]) {
    assert.equal(compare(patch).delta,null,JSON.stringify(patch))
  }
})

test('指定稳定性记录时不得退回另一条证据，明确不稳定仍然阻断', () => {
  const valid = pair()
  valid.push(parseLog(log('A',true),'same.log'))
  assert.equal(compareRecords(valid).delta,null)
  valid[0].stabilityId = valid[2].id
  assert.equal(compareRecords(valid).delta.toFixed(3),'5.251')
  valid[2].available = false
  assert.equal(compareRecords(valid).delta,null)
  valid[0].stabilityId = valid[3].id
  assert.equal(compareRecords(valid).delta,null)
  valid[0].stabilityId = valid[4].id
  valid[2].available = true
  valid[2].stability = 'unstable'
  assert.equal(compareRecords(valid).delta,null)
})

test('Stable=Opt 重新优化后末态稳定，初始波函数的不稳定证据不可被新能量覆盖', () => {
  const before = log('A',true)
  const text = before.replace(' The wavefunction is stable', [
    ' The wavefunction has an internal instability.',
    ' SCF Done: E(UB3LYP) = -113.24 A.U. after 8 cycles',
    ' S**2 before annihilation 0.774, after 0.751',
    ' The wavefunction is stable'
  ].join('\n'))
  const check = validateRecord(JSON.parse(JSON.stringify(parseLog(text,'reoptimized.log'))))
  assert.equal(check.stability,'stable')
  assert.equal(check.electronic,-113.24)
  assert.deepEqual(check.unstableEnergies,[-113.23])
  assert.ok(check.evidence.initialElectronic.line < check.evidence.initialInstability.line)
  assert.ok(check.evidence.initialInstability.line < check.evidence.electronic.line)
  assert.ok(check.evidence.electronic.line < check.evidence.stability.line)
  const valid = pair()
  valid.push(check)
  const result = compareRecords(valid)
  assert.equal(result.delta,null)
  assert.match(result.rows[0].reason,/原电子态.*不稳定/)
  assert.match(result.rows.at(-1).reason,/末态稳定/)
  assert.equal(compareRecords([check]).rows[0].state,'evidence')
  valid[0] = select('A',log('A').replace('-113.23','-113.24'))
  assert.equal(compareRecords(valid).rows[0].stabilityId,check.id)
  const ambiguous = parseLog(text.replace('-113.24','-113.23'),'same.log')
  assert.equal(compareRecords([...pair(),ambiguous]).delta,null)
  assert.equal(parseLog(before.replace(' The wavefunction is stable',
    ' The wavefunction has an internal instability.\n The wavefunction is stable')).stability,'unstable')
})

test('副本位点和不同母体不可比较，温度冲突的 CSV 区分选用和对照资格', () => {
  const valid = pair()
  Object.assign(valid[0],{stepId:'one',originId:'p',site:{o:'O1',h:'H4'}})
  Object.assign(valid[1],{stepId:'copy',originId:'p',site:{o:'O1',h:'H4'}})
  assert.equal(compareRecords(valid).delta,null)
  valid[1].site = {o:'O2',h:'H5'}
  valid[1].originId = 'q'
  assert.equal(compareRecords(valid).delta,null)
  valid[1].originId = 'p'
  assert.equal(compareRecords(valid).delta.toFixed(3),'5.251')
  valid[1].temperature = 300
  const csv = resultsCSV(valid)
  assert.ok(csv.includes('温度不一致'))
  assert.ok(csv.includes('不可比较'))
  assert.ok(!csv.includes('"可比较"'))
})

test('拒绝未知热化学校正、振动数量与分子不符和明确单位冲突', () => {
  for (const [from,to] of [['Opt Freq','Opt Freq=ReadIsotopes'],['Opt Freq','Opt Freq Scale=0.9'],
    ['3 8 0 0.0 1.2 0.0','3 8 0 -1.2 0.0 0.0'],['11.23','11.23 15 23 27'],['A.U.','eV'],['Hartree/Particle','kJ/mol']]) {
    const valid = pair()
    valid[0] = select('A',log('A').replace(from,to))
    valid[2] = parseLog(log('A',true).replace(from,to),'check.log')
    assert.equal(compareRecords(valid).delta,null,to)
  }
})

test('无效值不能因其余频率恰好凑足自由度而通过，缺项和多项在 CSV 中给出同一排除原因', () => {
  for (const [values,reason] of [
    ['***** 110 220 310', /无效值/], ['', /未见振动频率/],
    ['110 220', /自由度/], ['110 220 310 400', /自由度/],
  ]) {
    const records = pair()
    records[0] = select('A', log('A').replace('11.23 220.58 3031.490', values))
    const {delta, rows} = compareRecords(records)
    assert.equal(delta, null)
    assert.match(rows[0].reason, reason)
    assert.ok(resultsCSV(records).includes(rows[0].reason))
  }
})

test('IRC 统计行不切分作业或覆盖最后 SCF，下一段真实路由仍切分', () => {
  const stats = '  # OF POINTS ALONG THE PATH =   1\n  # OF STEPS =   1'
  const path = ['#p HF/STO-3G IRC=(Forward,MaxPoints=2)',' --------',
    ' SCF Done: E(RHF) = -1.1 A.U.',stats,' SCF Done: E(RHF) = -1.2 A.U.',
    stats.replace('=   1','=   2'),' Maximum number of steps reached.',
    ' Normal termination of Gaussian 16'].join('\n')
  const parsed = parseLog(path,'irc.log')
  assert.equal(parsed.steps.length,1)
  assert.equal(parsed.linkIssue,'')
  assert.match(parsed.route,/IRC/)
  assert.equal(parsed.electronic,-1.2)
  assert.equal(parsed.evidence.electronic.line,6)
  const next = parseLog(path.split(' Maximum number')[0] + '# HF/STO-3G SP\n -----\n SCF Done: E(RHF) = -1.3 A.U.')
  assert.equal(next.steps.length,2)
  assert.equal(next.electronic,-1.3)
  assert.equal(parseLog(stats).route,'')
})

test('末态可以恢复中断优化的完整坐标，缺失来源或坐标、未关联的多段及稳定性不可恢复', () => {
  const input = log('A').split(' Optimization completed.')[0]
  const end = parseLog(input,'opt.log')
  assert.ok(isGeometryAvailable(end))
  assert.ok(!isGeometryAvailable({...end,available:false}))
  assert.ok(!isGeometryAvailable({...end,linkIssue:'无法证明'}))
  assert.ok(!isGeometryAvailable({...end,evidence:{}}))
  assert.ok(!isGeometryAvailable(parseLog(input.split(' 3 8 0')[0],'partial.log')))
  assert.ok(!isGeometryAvailable(parseLog(log('A',true),'stable.log')))
  assert.ok(!isGeometryAvailable(parseLog(input.replace('Opt Freq','SP'),'sp.log')))
  assert.equal(compareRecords([end]).rows[0].state,'excluded')
})

// H· 无振动模式；热化学数据来自同层级的独立单原子 Freq，不能以单点的电子能冒充。
function references() {
  const h = log('A').replace(/ 1 6 0[\s\S]+? 1.2 0.0/, ' 1 1 0 0.0 0.0 0.0')
    .replace('Opt Freq','Freq').replace(' Optimization completed.\n','')
    .replace(/ Frequencies --[^\n]+/,'').replace('0.034D+00','0.000000')
    .replace('-113.100000','-0.497').replace('-113.23','-0.500000')
    .replace('0.773, after 0.752','0.750, after 0.750').replace('B3LYP/','UB3LYP/')
  const parent = log('A').replace(' 1.2 0.0',' 1.2 0.0\n 4 1 0 0.0 1.9 0.0')
    .replace('Multiplicity = 2','Multiplicity = 1').replace('UB3LYP','RB3LYP')
    .replace(' S**2 before annihilation 0.773, after 0.752',' The wavefunction is stable under the perturbations considered.')
    .replace(' Frequencies -- ', ' Frequencies -- 100 300 400\n Frequencies -- ')
    .replace('-113.100000','-113.800000').replace('-113.23','-113.86').replace('0.034D+00','0.050')
  return [select('母体',parent),select('H·',h)]
}
function multi() {
  const other = log('A').replace('1.2 0.0','1.5 0.0').replace('-113.23','-113.21')
    .replace('0.034D+00','0.035').replace('-113.100000','-113.095000')
    .replace(' Optimization completed.', ' Optimization completed.\n The wavefunction is stable under the perturbations considered.')
  return [...pair(),select('自定义位点',other),...references()]
}
function checkEnergy(value, hartree) {
  assert.ok(Number.isFinite(value) && Math.abs(value - hartree * HARTREE_TO_KJ_MOL) < 1e-8)
}

test('位点逐一计算 Dₑ、含零点修正的 D₀ 与焓，切换相对参考保留历史 B−A', () => {
  const logs = multi()
  const result = compareRecords(logs)
  const {rows,reference,parent,hydrogen} = result
  assert.equal(reference,logs[0])
  assert.equal(parent,logs[5])
  assert.equal(hydrogen,logs[6])
  for (const i of [2,3,5,6]) assert.equal(rows[i].thermo,null)
  const t = rows[4].thermo
  checkEnergy(t.de,0.15)
  checkEnergy(t.d0,0.135)
  checkEnergy(t.dh,0.208)
  checkEnergy(t.relativeDe,0.02)
  checkEnergy(t.relativeD0,0.021)
  checkEnergy(t.relativeDh,0.005)
  const single = compareRecords(logs.slice(4))
  checkEnergy(single.rows[0].absolute,0.208)
  assert.equal(single.delta,null)
  logs[4].thermoReference=true
  const changed = compareRecords(logs)
  assert.equal(changed.reference,logs[4])
  assert.equal(changed.delta,result.delta)
  checkEnergy(changed.rows[0].thermo.relativeD0,-0.021)
  checkEnergy(changed.rows[1].thermo.relativeDh,-0.003)
  const [head,first] = resultsCSV(logs).slice(1).split('\r\n').map(line=>line.split(',').map(v=>v.replaceAll('"','')))
  const column = title => first[head.indexOf(title)]
  assert.equal(column('位点参照 ID'),logs[4].id)
  assert.equal(column('H· 记录 ID'),logs[6].id)
  assert.equal(column('零点能修正行'),String(logs[0].evidence.zpe.line))
  checkEnergy(+column('相对 D₀ kJ/mol'),-0.021)
  checkEnergy(+column('Dₑ kJ/mol'),0.13)
})

test('缺 H· 只留相对，缺零点修正只撤 D₀，指定参照不可用不替换', () => {
  const logs=multi()
  const missing = compareRecords(logs.slice(0,-1)).rows[4].thermo
  for (const name of ['de','d0','dh']) assert.equal(missing[name],null)
  assert.match(missing.absoluteReason,/H·/)
  checkEnergy(missing.relativeDh,0.005)
  logs[4].zpe=null
  const {thermo}=compareRecords(logs).rows[4]
  assert.equal(thermo.d0,null)
  assert.equal(thermo.relativeD0,null)
  assert.match(thermo.zpeReason,/零点/)
  checkEnergy(thermo.de,0.15)
  checkEnergy(thermo.relativeDh,0.005)
  logs[4].thermoReference=true
  logs[4].available=false
  const invalid=compareRecords(logs)
  assert.equal(invalid.reference,null)
  assert.equal(invalid.rows[1].thermo.relativeDh,null)
  assert.match(invalid.rows[1].thermo.relativeReason,/指定/)
  checkEnergy(invalid.rows[0].thermo.dh,0.203)
  logs[1].thermoReference=true
  assert.match(compareRecords(logs).referenceReason,/多份/)
})

test('多位点共同标准态、理论和身份严格配对，单点与错误的 H· 不产生绝对解离能', () => {
  for (const patch of [{temperature:310},{pressure:2},{dispersion:'GD3'},{basis:'def2SVP'},
    {method:'HF',scfMethod:'UHF'},{charge:1}]) {
    const logs=multi()
    Object.assign(logs[4],patch)
    const {thermo}=compareRecords(logs).rows[4]
    assert.equal(thermo.relativeDh,null)
    assert.equal(thermo.de,null)
  }
  const logs=multi()
  logs[4].originId='other'
  logs[0].originId=logs[5].stepId='parent'
  const incompatible=compareRecords(logs).rows[4].thermo
  assert.match(incompatible.relativeReason,/母体/)
  assert.match(incompatible.absoluteReason,/母体/)
  for (const patch of [{multiplicity:1},{charge:1},{route:'#p UB3LYP/6-31G SP'},{stability:'unstable'},
    {geometry:[[6,0,0,0]]},{zpe:0.04},{spinBefore:null},{phase:'SCRF=SMD'}]) {
    const logs=multi()
    Object.assign(logs[6],patch)
    const c=compareRecords(logs)
    assert.equal(c.hydrogen,null)
    assert.equal(c.rows[0].absolute,null)
    assert.equal(c.delta.toFixed(3),'5.251')
  }
})

test('显著虚频、多虚频、严重自旋偏差及过渡态不可凭人工备注纳入普通极小值', () => {
  for (const [from,to,reason] of [['11.23','-30.0',/虚频/],['11.23 220.58','-1.2 -2.4',/虚频/],
    ['0.773','1.50',/自旋/],['0.752','0.98',/自旋/],['Opt Freq','Opt=(TS,CalcFC) Freq',/过渡态/]]) {
    const logs=pair()
    logs[0]=select('A',log('A').replace(from,to))
    const result=compareRecords(logs)
    assert.match(result.rows[0].reason,reason)
    assert.equal(result.rows[0].state,'excluded')
    assert.equal(result.delta,null)
    assert.equal(result.rows[1].thermo.relativeDh,null)
  }
})
