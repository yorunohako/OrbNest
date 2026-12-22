import {test} from 'node:test'
import assert from 'node:assert/strict'
import {analyzePath, parsePathLog} from '../ui/path-analysis.mjs'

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
