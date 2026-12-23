import {test} from 'node:test'
import assert from 'node:assert/strict'
import {analyzePath, analyzeRetries, parsePathLog} from '../ui/path-analysis.mjs'

const normal = ' Normal termination of Gaussian 16'
const error = ' Error termination via Lnk1e'
const table = (distance, current = false) => [
  current ? ' Cartesian Coordinates (Ang):' : ' Input orientation:',
  ' -------', ' Center Atomic Coordinates (Angstroms)', ' Number Number X Y Z', ' -------',
  ` 1 1 ${current ? '' : '0'} 0.0 0.0 0.0`, ` 2 1 ${current ? '' : '0'} 0.0 0.0 ${distance}`, ' -------'
].join('\n')
const header = task => ` #p HF/3-21G ${task}\n --------\n Charge = 0 Multiplicity = 1`
const scf = energy => ` SCF Done: E(RHF) = ${energy} A.U.`
const vibrate = frequency => [
  ' Harmonic frequencies (cm**-1), IR intensities', ' 1', ' A', ` Frequencies -- ${frequency}`,
  ' Red. masses -- 1', ' Atom AN X Y Z', ' 1 1 0.0 0.0 -0.5', ' 2 1 0.0 0.0 0.5'
].join('\n')
function stationary(ts, input, frequency = ts ? -120 : 100) {
  return [header(ts ? 'Opt=(TS,CalcFC) Freq' : 'Opt Freq'),table(input),scf(-0.95),
    table(ts ? 1 : 0.9),scf(ts ? -1 : -1.3),' Optimization completed.',vibrate(frequency),normal].join('\n')
}
function arm(dir, distance, limit = false) {
  return [' Point Number: 0 Path Number: 1',` Point Number 1 in ${dir} path direction.`,
    table(2),scf(-0.8),table(distance),scf('-1.20D+00'),' Point Number: 1 Path Number: 1',
    ' CURRENT STRUCTURE',table(distance, true),' NET REACTION COORDINATE UP TO THIS POINT = 0.152',
    ' # OF POINTS ALONG THE PATH = 1',' # OF STEPS = 2',
    limit ? ' Maximum number of steps reached.' : ' PES minimum detected on this side of the pathway.',
    ` Calculation of ${dir} path complete.`].join('\n')
}
const irc = (...arms) => [header('IRC=(LQA,MaxPoints=8)'), ' Maximum points per path = 8',
  ' Redundant internal coordinates found in file.', ' H,0,0.,0.,0.', ' H,0,0.,0.,1.',
  ' Energy From Chk = -1.0', ...arms, normal].join('\n')

test('仅取最后一次频率分析，逐个保留正负振动和位移的来源行', () => {
  const text = [header('Opt=QST2 Freq'),scf(-1),vibrate(-400), table(1).replace(' 2 1 ', ' 2 8 ').replace(/ -------$/, ' 3 1 0 0. 1. 0.\n -------'),
    scf(-2),' Optimization completed.', ' Harmonic frequencies', ' Frequencies -- -123.4 32.1 1099',
    ' Atom AN X Y Z X Y Z X Y Z',' 1 1 0 0 1 1 0 0 0 0 1',' 2 8 0 0 0 0 0 0 0 0 0',' 3 1 0 0 -1 -1 0 0 0 0 1',normal].join('\r\n')
  const log = parsePathLog(text,'ts')
  assert.equal(log.kind,'ts')
  assert.deepEqual(log.modes.map(m=>m.frequency),[-123.4,32.1,1099])
  assert.equal(log.imaginary,1)
  assert.deepEqual(log.modes[1].vectors[2],[-1,0,0])
  assert.match(text.split('\n')[log.modes[1].line-1],/-123.4/)
  assert.match(text.split('\n')[log.modes[1].vectorLine-1],/1 1 0 0 1/)
})

test('失败的优化负曲率不属于虚频，残缺的位移向量不可画', () => {
  const bad = parsePathLog([header('Opt=TS Freq'),table(1),scf(-1),' Optimization stopped.',
    ' -- Wrong number of Negative eigenvalues: Desired= 1 Actual= 3',error].join('\n'))
  assert.equal(bad.imaginary,null)
  assert.equal(bad.status,'error')
  assert.equal(bad.evidence.curvature.line,bad.evidence.stopped.line+1)
  assert.match(bad.warnings.join(' '),/3/)
  const short = parsePathLog(stationary(true,1).split(' 2 1 0.0 0.0 0.5')[0])
  assert.equal(short.status,'interrupted')
  assert.deepEqual(short.modes[0].vectors,[])
  assert.equal(short.imaginary,1)
  assert.match(short.warnings.join(' '),/位移/)
})

test('正逆单向或同一日志，按接受点配对能量、反应坐标、结构和行号，到上限仍可正常终止', () => {
  const text = irc(arm('FORWARD',1.1,true),arm('REVERSE',0.8))
  const result = parsePathLog(text,'irc')
  const [f,r] = result.paths
  assert.equal(result.status,'normal')
  assert.equal(f.limit,true)
  assert.equal(f.maxPoints,8)
  assert.equal(f.converged,false)
  assert.equal(r.converged,true)
  assert.equal(r.direction,'reverse')
  const analysis = analyzePath({forward:result,reverse:result})
  assert.equal(analysis.checks.find(c=>c.label==='逆向 IRC 收敛').ok,true)
  assert.equal(analysis.checks.find(c=>c.label==='正向 IRC 收敛').ok,false)
  assert.equal(analysis.checks.find(c=>c.label==='正逆向起点').ok,true)
  assert.equal(r.endpoint.coordinate,-0.152)
  assert.equal(r.points.length,2)
  assert.equal(r.points[0].geometry[1][3],1)
  assert.equal(r.points[0].energy,-1)
  assert.equal(r.endpoint.geometry[1][3],0.8)
  assert.equal(r.endpoint.energy,-1.2)
  for (const [key,pattern] of Object.entries({line:/Point Number:/,energyLine:/-1.20D/,coordinateLine:/NET REACTION/,geometryLine:/Cartesian Coordinates/}))
    assert.match(text.split('\n')[r.endpoint[key]-1],pattern)
  const pending = parsePathLog(irc(arm('REVERSE',0.8)).split(' PES minimum')[0] +
    ' Point Number 2 in REVERSE path direction.\n'+table(3)+'\n'+scf(-2)+'\n Point Number: 2 Path Number: 1\n'+error)
  assert.equal(pending.paths[0].points.length,2)
  assert.equal(pending.paths[0].endpoint.energy,-1.2)
  assert.equal(pending.paths[0].converged,false)
})

test('逐点核对汇总表的反向排序、相对能量和反应坐标，排除先前的试探能量', () => {
  const summary = [' Summary of reaction path following',' -------',' Energy  Rx Coord',
    ' 1 -0.20000 -0.15200',' 2 0.00000 0.00000',' -------',normal].join('\n')
  const text = irc(arm('REVERSE',0.8)).replace(normal,summary)
  const log = parsePathLog(text)
  assert.deepEqual(log.warnings,[])
  assert.match(text.split('\n')[log.paths[0].endpoint.summaryLine-1],/-0.20000/)
  for (const wrong of [text.replace('-0.20000','-0.10000'),text.replace('-0.15200','-0.16200'),
    text.replace(' 1 -0.20000 -0.15200\n','')])
    assert.match(parsePathLog(wrong).warnings.join(' '),/汇总/)
  const missing = parsePathLog(text.replace(scf('-1.20D+00'),''))
  assert.equal(missing.paths[0].endpoint.energy,null)
})

test('只凭 SCF 能量不赋予 MP2 路径可信电子能', () => {
  const log = parsePathLog(irc(arm('FORWARD',1.1)).replace('HF/','MP2/'))
  assert.equal(log.paths[0].endpoint.energy,null)
  assert.match(log.warnings.join(' '),/SCF/)
})

test('逐方向对照 TS 与端点输入，拒绝错配或将上限视为收敛', () => {
  const both = parsePathLog(irc(arm('FORWARD',1.1),arm('REVERSE',0.8)), 'both')
  const inputs = {ts:parsePathLog(stationary(true,1.2)),forward:both,reverse:both,
    forwardEnd:parsePathLog(stationary(false,1.1)),reverseEnd:parsePathLog(stationary(false,0.8).replace('0.9','0.7'))}
  const result = analyzePath(inputs)
  assert.deepEqual(result.points.map(p=>p.coordinate),[-0.152,0,0,0.152])
  assert.ok(Math.abs(result.points[0].relative+525.1)<0.001)
  assert.ok(result.verified,JSON.stringify(result.checks))
  for (const diff of [{ts:null},{reverse:null},{reverseEnd:inputs.forwardEnd},
    {forward:parsePathLog(irc(arm('FORWARD',1.1,true)))},{ts:parsePathLog(stationary(true,1.2,10))},
    {ts:parsePathLog(stationary(true,1.2).replace('HF','B3LYP'))}])
    assert.equal(analyzePath({...inputs,...diff}).verified,false)
})

// Opt 正常结束后，Gaussian 在内部频率段中断。优化末态可追溯，频率仍无结论。
function interrupted(input,output) {
  return [header('Opt Freq'),table(input),scf(-1.1),table(output),scf(-1.2),
    ' Optimization completed.',table(output),normal,' Link1: Proceeding to internal job step number 2',
    header('Freq Geom=AllCheck'),table(output),scf(-1.2)].join('\n')
}
const recovery = () => ({
  ts:parsePathLog(stationary(true,1.2),'ts'),
  forward:parsePathLog(irc(arm('FORWARD',1.1)),'forward'),
  reverse:parsePathLog(irc(arm('REVERSE',0.8)),'reverse'),
  forwardHistory:[parsePathLog(interrupted(1.1,1.3),'first')],
  forwardEnd:parsePathLog(stationary(false,1.3),'final'),
  reverseEnd:parsePathLog(stationary(false,0.8),'reverse-end'),
})
const checked = (result,name) => result.checks.find(c=>c.label===name)

test('IRC 与初次输入、已收敛优化末态与重试输入分别核对，保留来源、行号和最大间距差', () => {
  const logs=recovery()
  const direct=analyzePath({...logs,forwardHistory:[]})
  assert.equal(direct.verified,false)
  assert.match(checked(direct,'正向末点与端点优化输入').detail,/最大原子间距差 0\.2 Å/)
  const result=analyzePath(logs)
  assert.equal(result.verified,true,JSON.stringify(result.checks))
  const line=logs.forward.paths[0].endpoint.geometryLine
  assert.match(checked(result,'正向末点与端点优化输入').detail,
    new RegExp('forward.*第 '+line+' 行.*first.*第 4 行.*最大原子间距差 0 Å'))
  assert.match(checked(result,'正向重试 1 输入').detail,/first.*第 23 行.*第 22 行.*final.*第 4 行.*最大原子间距差 0 Å/)
  assert.match(checked(result,'正向重试 1 计算条件').detail,/first.*第 1 行.*final.*第 1 行/)
  assert.match(checked(result,'正向重试 1 输入').detail,/中断/)
  assert.equal(analyzePath({...logs,forwardEnd:logs.forwardHistory[0],forwardHistory:[]}).verified,false)
})

test('两方向多次中断的每段都须匹配，末点衔接不代替 IRC 步数和收敛判定', () => {
  const logs=recovery()
  logs.forwardHistory.push(parsePathLog(interrupted(1.3,1.4),'middle'))
  logs.forwardEnd=parsePathLog(stationary(false,1.4),'last')
  logs.reverseHistory=[parsePathLog(interrupted(.8,.7),'other')]
  logs.reverseEnd=parsePathLog(stationary(false,.7),'other-last')
  const result=analyzePath(logs)
  assert.equal(result.verified,true)
  assert.equal(checked(result,'正向重试 2 输入').ok,true)
  assert.equal(checked(result,'逆向重试 1 输入').ok,true)
  assert.equal(checked(result,'逆向 IRC 步数上限').ok,true)
  const forward=parsePathLog(irc(arm('FORWARD',1.1,true)),'limited')
  const limited=analyzePath({...logs,forward})
  assert.deepEqual(limited.checks.filter(c=>!c.ok).map(c=>c.label),['正向 IRC 收敛','正向 IRC 步数上限'])
  const limit=forward.paths[0].evidence.limit.line
  assert.match(checked(limited,'正向 IRC 步数上限').detail,new RegExp('limited.*第 '+limit+' 行'))
  assert.equal(limited.verified,false)
  const wrong=parsePathLog(interrupted(1.31,1.4).replaceAll('3-21G','6-31G'),'wrong')
  const mismatch=analyzePath({...logs,forwardHistory:[logs.forwardHistory[0],wrong]})
  assert.equal(checked(mismatch,'正向重试 1 输入').ok,false)
  assert.equal(checked(mismatch,'正向重试 2 输入').ok,true)
  for (const n of [1,2]) assert.equal(checked(mismatch,'正向重试 '+n+' 计算条件').ok,false)
  assert.equal(mismatch.verified,false)
})

test('缺段、重复、跨作业、未收敛、报错或无可信 SCF 的尝试不能接续', () => {
  const logs=recovery()
  const gap=analyzePath({...logs,forwardHistory:[null],forwardEnd:parsePathLog(stationary(false,1.1))})
  for (const name of ['正向末点与端点优化输入','正向重试 1 输入','正向端点计算条件','正向重试 1 计算条件'])
    assert.equal(checked(gap,name).ok,null)
  const text=interrupted(1.1,1.3)
  for (const bad of [text.replace('Optimization completed','Optimization stopped'),
    text.replace(normal,' Optimization stopped.\n'+normal),text+'\n'+error,
    text.replace('Link1: Proceeding to internal job step number 2','Entering Gaussian System'),
    text.replace(scf(-1.2),''),text.replace(table(1.3),table(1.2)),
    text.replace('Freq Geom=AllCheck','Freq Geom=AllCheck SCRF=Water'),
    text.replace(table(1.1),scf(-1.1)+'\n'+table(1.1))]) {
    const result=analyzePath({...logs,forwardHistory:[parsePathLog(bad,'failed')]})
    assert.equal(result.verified,false,bad)
  }
  const same=parsePathLog(interrupted(1.1,1.1),'same')
  for (const duplicate of [same,parsePathLog(interrupted(1.1,1.1),'SAME')]) {
    const result=analyzePath({...logs,forwardHistory:[same,duplicate,...logs.forwardHistory]})
    assert.equal(result.verified,false)
    assert.match(checked(result,'正向重试 1 输入').detail,/重复/)
  }
})

test('普通优化作业单独核对衔接，最终作业没有频率也能核对输入', () => {
  const initial=parsePathLog(interrupted(1.1,1.3),'initial')
  const final=parsePathLog([header('Opt'),table(1.3),scf(-1.2)].join('\n'),'final')
  const report=analyzeRetries([initial,final])
  assert.equal(report.verified,true)
  assert.deepEqual(report.checks.map(c=>c.label),['重试 1 输入','重试 1 计算条件'])
  assert.match(report.checks[0].detail,/initial.*final.*最大原子间距差 0 Å/)
  for (const logs of [[],[initial],[initial,null,final],[initial,initial],[final,initial]])
    assert.equal(analyzeRetries(logs).verified,false)
})

test('过渡态优化之间可核对重试输入，不能混用普通优化或替代路径端点', () => {
  const logs=recovery()
  const ts=parsePathLog(interrupted(1.1,1.3).replace('Opt Freq','Opt=TS Freq'),'ts-initial')
  const retry=parsePathLog(stationary(true,1.3),'ts-retry')
  assert.equal(analyzeRetries([ts,retry]).verified,true)
  assert.equal(analyzeRetries([ts,logs.forwardEnd]).verified,false)
  assert.equal(analyzeRetries([...logs.forwardHistory,retry]).verified,false)
  assert.equal(analyzePath({...logs,forwardHistory:[ts]}).verified,false)
})

test('内部频率段的溶剂矛盾时不把第二段坐标、路由当作第一段证据', () => {
  const logs=recovery()
  const conflict=parsePathLog(interrupted(1.1,1.3).replace('Geom=AllCheck','Geom=AllCheck SCRF=Water'),'mixed')
  const result=analyzePath({...logs,forwardHistory:[conflict]})
  for (const name of ['正向末点与端点优化输入','正向重试 1 输入','正向端点计算条件','正向重试 1 计算条件']) {
    const check=checked(result,name)
    assert.equal(check.ok,null)
    assert.match(check.detail,/多步计算/)
    assert.doesNotMatch(check.detail,/mixed 第 1 段|最大原子间距差/)
  }
  assert.equal(result.verified,false)
})

test('正式衔接遍历所有原子对，报告最大差而非第一个超差值', () => {
  const third=(r,z)=>table(r).replace(/ -------$/,' 3 1 0 0 0 '+z+'\n -------')
  const initial=parsePathLog([header('Opt'),third(1,3),scf(-1.1),' Optimization completed.',normal].join('\n'))
  const retry=parsePathLog([header('Opt'),third(1.1,4),scf(-1.1)].join('\n'))
  const result=analyzeRetries([initial,retry])
  assert.equal(result.checks[0].ok,false)
  assert.match(result.checks[0].detail,/最大原子间距差 1 Å/)
})

test('只有唯一已接受的中途结构吻合才提示步号，来源仍待核实', () => {
  const step=(i,r)=>[table(r),scf(-1.1),' Step number '+i,' Step accepted.'].join('\n')
  const text=[header('Opt'),step(1,1.1),step(2,1.3),step(3,1.4)].join('\n')
  const {forwardEnd}=recovery()
  const assess=body=>analyzeRetries([parsePathLog(body,'pending'),forwardEnd],'优化')
  const report=assess(text)
  assert.equal(report.verified,false)
  assert.equal(report.checks[0].ok,null)
  assert.match(report.checks[0].detail,/与第 2 步（第 15 行）一致，恢复来源待核实/)
  for (const bad of [text+'\n'+step(4,1.3),text.replace(step(2,1.3),step(2,1.3).replace('accepted','rejected')),
    text+'\n --Link1--\n'+text]) {
    assert.equal(assess(bad).verified,false)
    assert.doesNotMatch(assess(bad).checks[0].detail,/一致，恢复来源待核实/)
  }
})
