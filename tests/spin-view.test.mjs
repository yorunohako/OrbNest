import test from 'node:test'
import assert from 'node:assert/strict'
import { parseSpin, spinRows, spinCSV, spinEvidence } from '../ui/spin-view.mjs'
import { createProject, addBranches } from '../ui/flow.mjs'
import { checkSteps } from '../ui/results-view.mjs'
import { parseLog, compareRecords } from '../ui/results.mjs'
import { renderThermo, selectReference } from '../ui/thermo-view.mjs'
import { buildSiteMap } from '../ui/site-map.mjs'

const header = ` Entering Gaussian System
 #p UB3LYP/6-31G(d) SP
 ----------------
 Charge = 0 Multiplicity = 2
 NAtoms= 2 NActive=2
 Standard orientation:
 ----------------
 Center Atomic Atomic Coordinates (Angstroms)
 Number Number Type X Y Z
 ----------------
 1 8 0 0.000000 0.000000 0.000000
 2 1 0 0.970000 0.000000 0.000000
 ----------------
 5 alpha electrons 4 beta electrons
 Initial guess <Sx>= 0 <Sy>= 0 <Sz>= 0.5000 <S**2>= 0.9555 S= 0.5`
const scf = ' SCF Done: E(UB3LYP) = -75.0 A.U. after 9 cycles'
const s2 = ` <Sx>= 0.0000 <Sy>= 0.0000 <Sz>= 0.5000 <S**2>= 0.7900 S= 0.52
 S**2 before annihilation 0.7900, after 0.7510`
const table = ` Population analysis using the SCF density.
 Mulliken charges and spin densities:
       1        2
 1 O -0.250000 1.125000
 2 H  0.250000 -1.25000D-01
 Sum of Mulliken charges = 0.00000 1.00000`
const folded = ` Mulliken charges and spin densities with hydrogens summed into heavy atoms:
    1   2
 1 O 0.000000 1.000000`
const normal = ' Normal termination of Gaussian 16'
const deck = (...lines) => lines.join('\n') + '\n'
const log = deck(header,scf,s2,table,folded,normal)
const closedHeader = header.replace('UB3LYP','B3LYP').replace('Charge = 0 Multiplicity = 2','Charge = -1 Multiplicity = 1')
  .replace('4 beta','5 beta')
const restricted = scf.replace('UB3LYP','RB3LYP')
const charges = ` Mulliken charges:
        1
 1 O -1.250000
 2 H  2.50D-01
 Sum of Mulliken charges = -1.00000`
const closed = deck(closedHeader,restricted,charges,' Mulliken charges with hydrogens summed into heavy atoms:',normal)

test('单列电荷可独立显示、筛选与导出，缺少的自旋不填零，保留所选原文', () => {
  const data = parseSpin(closed.replaceAll('\n','\r\n'))
  assert.equal(data.chargeSum,-1)
  assert.equal(data.spinSum,null)
  assert.equal(data.totalSpin,null)
  assert.equal(data.spinBefore,null)
  assert.deepEqual(data.rows.map(a=>[a.index,a.charge,a.spin]),[[1,-1.25,null],[2,.25,null]])
  assert.equal(data.sourceLines.get(data.rows[1].line),' 2 H  2.50D-01')
  assert.deepEqual(spinRows(data,.26).map(a=>a.index),[1])
  assert.throws(()=>spinRows(data,0,'spin'),/自旋/)
  const [head,first] = spinCSV(data,.26,'test.log').trim().split('\r\n').map(row=>row.split(','))
  assert.ok(head.includes('绝对电荷阈值(e)'))
  assert.equal(first[head.indexOf('Mulliken自旋(α−β)')],'')
  assert.equal(first[head.indexOf('全表自旋合计')],'')
  assert.equal(first[head.indexOf('原子数据行')],String(data.rows[0].line))
})

test('双列表按电荷着色时筛选和 CSV 使用电荷阈值；末次出现单列表时清除旧自旋', () => {
  const data = parseSpin(log)
  assert.deepEqual(spinRows(data,.25,'charge').map(a=>a.index),[1,2])
  assert.equal(spinCSV(data,.3,'test.log','charge').trim().split('\r\n').length,1)
  const last = deck(header,scf,table,charges.replace('-1.25','-0.25').replace('-1.00000','0.00000'),normal)
  assert.equal(parseSpin(last).rows[0].spin,null)
})

test('电荷单表漏项、错序、错列、错合计、末次表头截断或新坐标落在 SCF 之后，均不可套用旧表', () => {
  for (const [from,to] of [
    [' 2 H  2.50D-01',''],[' 2 H  2.50D-01',' 1 H  2.50D-01'],['-1.250000','-1.250000 0.0'],
    [' 2 H  2.50D-01',' 2 O  2.50D-01'],['-1.00000','-1.00000 0'],['-1.00000','0.00000'],
    ['-1.250000','-1.230000'],[' 2 H  2.50D-01',' 2 H  ***'],['        1\n 1 O','        1   2\n 1 O'],
    [normal,' Mulliken charges\n'+normal],[normal,' Mulliken charges:\n 1\n 1 O -0.5\n'+normal]
  ]) assert.throws(()=>parseSpin(closed.replace(from,to)),undefined,from+' → '+to)
  const geometry = header.slice(header.indexOf(' Standard orientation:'),header.indexOf(' 5 alpha'))
  assert.throws(()=>parseSpin(deck(header,scf,geometry,table,normal)),/坐标/)
  assert.throws(()=>parseSpin(deck(header,scf,table,' Mulliken charges',normal)),/表头/)
})

test('保留原子行、负自旋和 Å 坐标，忽略合并氢的重排表及初猜 S²', () => {
  const data = parseSpin(log.replaceAll('\n','\r\n'))
  assert.equal(data.rows.length,2)
  assert.deepEqual(data.rows[1],{element:'H',x:.97,y:0,z:0,index:2,charge:.25,spin:-.125,line:23})
  assert.equal(data.spinBefore,.79)
  assert.equal(data.spinAfter,.751)
  assert.equal(data.ideal,.75)
  assert.equal(data.chargeSum,0)
  assert.equal(data.spinSum,1)
  const lines = log.split('\n')
  for (const [n,rx] of [[data.geometryLine,/Standard orientation/],[data.scfLine,/SCF Done/],
    [data.spinLine,/before annihilation/],[data.tableLine,/Mulliken charges/],[data.sumLine,/Sum of/]]) {
    assert.match(lines[n-1],rx)
  }
})

const orientation = header.slice(header.indexOf(' Standard orientation:'),header.indexOf('\n 5 alpha')).replace('Standard','Input')
const scan = header.replace(' SP',' Opt=ModRedundant').replace('Standard','Input')
const optEnd = ' Step number  3 out of a maximum of 10\n Optimization completed.'
const optimized = deck(scan,scf,s2,optEnd,orientation,table,normal)
const point = ' Point Number 3 in FORWARD path direction.'
const irc = header.replace(' SP',' IRC=(Forward,MaxPoints=3)').replace(' Standard orientation:',point+'\n Input orientation:')
const cartesian = ` Cartesian Coordinates (Ang):
 ----------------
 Center Atomic Coordinates (Angstroms)
 Number Number X Y Z
 ----------------
 1 8 0.000000 0.000000 0.000000
 2 1 0.970000 0.000000 0.000000
 ----------------`
const accepted = ` Pt 3 Step number 1 out of a maximum of 10
 Point Number: 3 Path Number: 1
${cartesian}
 NET REACTION COORDINATE UP TO THIS POINT = 0.15
 # OF POINTS ALONG THE PATH = 3`
const complete = ' Calculation of FORWARD path complete.'
const limit = ' Maximum number of steps reached.'
const pathLog = deck(irc,scf,s2,accepted,limit,complete,orientation,table,normal)

test('优化末步和 IRC 已接受点可核对 SCF 前坐标、重印坐标与最终布居，保留原文及 CSV 行号', () => {
  for (const text of [optimized,pathLog]) {
    const lines = text.split('\n'), data = parseSpin(text.replaceAll('\n','\r\n'))
    assert.equal(data.rows[1].x,.97)
    assert.equal(data.spinBefore,.79)
    assert.equal(data.rows[0].spin,1.125)
    const [head,row] = spinCSV(data,0,'sample.log').trim().split('\r\n').map(line=>line.split(','))
    for (const [field,num,expected] of [
      ['坐标表行',data.geometryLine,lines.indexOf(' Input orientation:')+1],
      ['SCF行',data.scfLine,lines.indexOf(scf)+1],
      ['优化步或IRC点行',data.pointLine,lines.findIndex(x=>/^ (Step number|Point Number:)/.test(x))+1],
      ['步骤完成行',data.completionLine,lines.findIndex(x=>/^ (Optimization completed|Calculation of)/.test(x))+1],
      ['重印坐标表行',data.reprintLine,lines.lastIndexOf(' Input orientation:')+1],
      ['布居分析行',data.populationLine,lines.indexOf(table.split('\n')[0])+1],
      ['自旋表头行',data.tableLine,lines.indexOf(' Mulliken charges and spin densities:')+1],
      ['原子数据行',data.rows[0].line,lines.indexOf(' 1 O -0.250000 1.125000')+1]
    ]) {
      assert.equal(num,expected,field)
      assert.equal(data.sourceLines.get(num),lines[num-1],field)
      assert.equal(row[head.indexOf(field)],String(num),field)
    }
    for (const [field,marker] of [['IRC点开始行',point],['IRC坐标表行',' Cartesian Coordinates (Ang):'],
      ['反应坐标行',' NET REACTION COORDINATE UP TO THIS POINT = 0.15']]) {
      const n = lines.indexOf(marker)+1
      assert.equal(row[head.indexOf(field)],n?String(n):'',field)
      if (n) assert.equal(data.sourceLines.get(n),marker)
    }
    const selected = spinEvidence(data,data.rows[1]).split('\n')
    const refs = selected.map(s=>parseInt(s,10))
    assert.deepEqual(selected,refs.toSorted((a,b)=>a-b).map(n=>n+'　'+lines[n-1]))
    for (const n of [data.geometryLine,data.reprintLine,data.cartesianLine].filter(Boolean))
      assert.ok(refs.includes(n+6) && !refs.includes(n+5))
    assert.ok(refs.includes(data.rows[1].line) && !refs.includes(data.rows[0].line))
    assert.doesNotMatch(spinEvidence(data),/0\.970000/)
  }
})

test('IRC 预告下一点后即检测到极小值，未启动新的坐标或计算时仍归入上一点', () => {
  const next = ' Point Number 4 in FORWARD path direction.'
  const minimum = ' PES minimum detected within a second-order step.'
  const text = pathLog.replace(limit,deck(next,minimum)).replaceAll('FORWARD','REVERSE').replace('Forward','Reverse')
  const data = parseSpin(text)
  assert.match(data.sourceLines.get(data.pointLine),/Point Number: 3/)
  for (const extra of [next,deck(next,orientation,minimum),deck(next,' Initial guess read.',minimum),
    deck(next.replace('4','5'),minimum),deck(next.replace('FORWARD','REVERSE'),minimum)]) {
    assert.throws(()=>parseSpin(pathLog.replace(limit,extra)))
  }
})

test('重印坐标不能跨步或跨布居表，缺失、冲突、截断以及夹在中间的不同坐标均须复核', () => {
  const moved = orientation.replace('0.970000','0.971000')
  for (const bad of [
    optimized.replace(orientation,''),optimized.replace(orientation,moved),
    optimized.replace(optEnd,scf),optimized.replace('Optimization completed.',''),
    optimized.replace(optEnd,' Optimization completed.'),optimized.replace(optEnd,deck(' Step number 2',optEnd)),
    optimized.replace(optEnd,deck(optEnd,' Step number 4')),optimized.replace(optEnd,deck(optEnd,' Scan point 4')),
    optimized.replace(optEnd,deck(' Step rejected.',optEnd)),optimized.replace(optEnd,deck(optEnd,moved)),
    optimized.replace(optEnd,deck(optEnd,' Input orientation:')),optimized.replace(table,deck(table,orientation)),
    optimized.replace(table,deck(table,table)),optimized.replace(table,table.slice(table.indexOf(' Mulliken'))),
    optimized.replace('the SCF density','the MP2 density'),optimized.replace(table,deck(' Initial guess read.',table)),
    optimized.replace(table,deck(' Standard orientation',table)),optimized.replace(table,deck(' --Link1--',table)),
    optimized.replace(table,deck(table.slice(0,table.lastIndexOf('\n')))),
    optimized.replace(table,deck(' Charge = 0 Multiplicity = 2',table)),optimized.replace(table,deck(' SCF Done:',table)),
    optimized.replace(table,deck(' Step number 4',table)),optimized.replace(table,deck(table,' Input orientation:')),
    optimized.replace(table,deck(s2,table)),optimized.replace(table,deck(' 5 alpha electrons 4 beta electrons',table)),
    optimized.replace(scf,deck(scf,' Step number 2',scf)),optimized.replace(table,deck(' Cartesian Coordinates (Ang):',table)),
    ...[moved,orientation.replace('2 1 0','2 8 0'),orientation.replace('2 1 0','1 1 0'),
      orientation.replace('Angstroms','Bohr'),orientation.slice(0,orientation.lastIndexOf('\n'))]
      .map(geo=>deck(scan,scf,optEnd,geo,table,normal)),
    pathLog.replace(point,''),pathLog.replace('Pt 3','Pt 2'),pathLog.replace('Point Number: 3','Point Number: 2'),
    pathLog.replace(cartesian,''),pathLog.replace(cartesian,cartesian.replace('0.970000','0.950000')),
    pathLog.replace(cartesian,cartesian.replace('2 1 0.97','1 1 0.97')),pathLog.replace('PATH = 3','PATH = 2'),
    pathLog.replace('NET REACTION','MISSING'),pathLog.replace(complete,''),pathLog.replace(complete,complete.replace('FORWARD','REVERSE')),
    pathLog.replace(accepted,deck(accepted,accepted)),pathLog.replace(complete,deck(complete,point)),
    pathLog.replace('IRC=(Forward','IRC=(Reverse'),pathLog.replace('Pt 3 Step number 1','Pt 3 Step number'),
    deck(irc,scf,accepted.replace('0.970000','0.950000'),complete,table,normal),deck(scan,scf,' Scan point 4',table,normal)
  ]) assert.throws(()=>parseSpin(bad),undefined,bad)
})

test('仅解析末段及末次 SCF，不借用早期 S²、结构或电荷表', () => {
  const second = header.replace('Entering Gaussian System','Link1: Proceeding to internal job step number 2')
  const final = table.replace('1.125000','0.600000').replace('-1.25000D-01','0.400000')
  const combined = log + deck(second,scf,s2,table,scf,final,normal)
  const data = parseSpin(combined)
  assert.equal(data.step,2)
  assert.equal(data.rows[0].spin,.6)
  assert.equal(data.spinBefore,null)
  assert.equal(data.spinAfter,null)
  assert.throws(() => parseSpin(log + deck(second,scf,folded,normal)),/没有逐原子/)
  assert.throws(() => parseSpin(deck(header,scf,table,scf,normal)),/没有逐原子/)
  assert.throws(() => parseSpin(log + deck(' #p UB3LYP/6-31G SP',' -----',' Charge = 0 Multiplicity = 2',
    scf,table,normal)),/坐标表/)
  assert.throws(() => parseSpin(deck(header,scf,table,' Population analysis using the SCF density.',normal)),/没有逐原子/)
  assert.throws(() => parseSpin(deck(header,scf,table,table.split('\n').slice(0,-1).join('\n'),normal)),/合计/)
})

test('末段失败、中断、优化停止、SCF 不收敛均不能回退到前段', () => {
  for (const end of ['',' Error termination via Lnk1e',' Optimization stopped.\n'+normal,' Convergence failure\n'+normal]) {
    assert.throws(() => parseSpin(log + deck(header,scf,table,end)),/正常结束/)
  }
  assert.throws(() => parseSpin(log + '\n Entering Gaussian System\n'),/正常结束/)
  assert.throws(() => parseSpin(''),/日志/)
})

test('拒绝坐标和 Mulliken 行号或元素错位、畸形字段、列缺失和数值溢出', () => {
  for (const [from,to] of [
    ['NAtoms= 2','NAtoms= 3'],['2 1 0 0.970','1 1 0 0.970'],['Angstroms','Bohr'],
    ['2 H  0.25','1 H  0.25'],['2 H  0.25','2 C  0.25'],['1.125000','NaN'],
    ['1.125000','***'],['1.125000','1e901'],['1.125000','0x01'],['1.125000','1.125 0'],
    ['1        2','1'],['1.00000\n Mulliken','\n Mulliken'],['after 0.7510','after ***'],
    ['<S**2>= 0.7900','<S**2>= 1.1000']
  ]) assert.throws(() => parseSpin(log.replace(from,to)),undefined,from+' → '+to)
})

test('逐原子求和与日志合计均需吻合电荷和自旋，允许逐行舍入误差', () => {
  assert.throws(() => parseSpin(log.replace('1.125000','1.225000')),/自旋总量/)
  assert.throws(() => parseSpin(log.replace('0.00000 1.00000','0.00000 0.99900')),/自旋总量/)
  assert.throws(() => parseSpin(log.replace('-0.250000','-0.251000')),/电荷/)
  assert.throws(() => parseSpin(log.replace('5 alpha','6 alpha')),/电子数/)
  assert.throws(() => parseSpin(log.replace('0.5000 <S**2>= 0.7900','0.0000 <S**2>= 0.7900')),/Sz/)
  assert.ok(Math.abs(parseSpin(log.replace('1.125000','1.124999')).spinSum-.999999) < 1e-9)
})

test('绝对阈值包含边界，导出筛选行和原文行号，防止文件名触发公式', () => {
  const data = parseSpin(log)
  assert.equal(spinRows(data,.125).length,2)
  assert.equal(spinRows(data,.126).length,1)
  assert.equal(spinRows(data,2).length,0)
  for (const invalid of [NaN,Infinity,-1]) assert.throws(() => spinRows(data,invalid),/阈值/)
  const csv = spinCSV(data,.2,'D:/private/=test/output.log').trimEnd().split('\r\n')
  assert.equal(csv.length,2)
  assert.match(csv[0],/原子数据行/)
  assert.ok(csv[1].startsWith('"\'=test/output.log",1,1,O,-0.25,1.125,'))
  assert.ok(!csv[1].includes('private'))
  assert.equal(csv[1].split(',').at(-3), String(data.rows[0].line))
  assert.equal(csv[0].split(',').length,csv[1].split(',').length)
})

// 合成 H₂O₂，各分支只保留一个不同位置的氢。项目 ID 刻意与坐标行号不同。
function siteExample([left,right,top,bottom]=['left','right','top','bottom']) {
  const atoms = [[left,'O',0,0],[right,'O',1.45,0],[top,'H',0,.96],[bottom,'H',1.45,-.96]]
    .map(([id,element,x,y])=>({id,element,x,y,z:0}))
  const bonds = [[left,right],[left,top],[right,bottom]].map(([a,b])=>({a,b,order:1}))
  const {steps} = addBranches(createProject('合成位点',{atoms,bonds}),[{o:left,h:top},{o:right,h:bottom}])
  const raw = new Map()
  function sample(branch,step,energy,zpe,enthalpy) {
    const parent = branch === '母体', atom = branch === 'H·'
    const list = step?.mol.atoms ?? [{element:'H',x:0,y:0,z:0}]
    const text = deck(' #p B3LYP/6-31G(d) '+(atom ? 'Freq' : 'Opt Freq'),' --------',
      ' Charge = 0 Multiplicity = '+(parent ? 1 : 2),' Standard orientation:',' --------',
      ' Center Atomic Atomic Coordinates (Angstroms)',' Number Number Type X Y Z',' --------',
      ...list.map(({element,x,y,z},i)=>[i+1,element==='H'?1:8,0,x,y,z].join(' ')),' --------',
      ' SCF Done: E('+(parent?'R':'U')+'B3LYP) = '+energy+' A.U.',
      parent ? '' : ' S**2 before annihilation 0.7510, after 0.7500',
      ' The wavefunction is stable under the perturbations considered.',
      atom ? '' : ' Optimization completed.\n Frequencies -- 110 220 330'+(parent?' 440 550 660':''),
      ' Temperature 298.150 Kelvin. Pressure 1.00000 Atm.',
      ' Zero-point correction= '+zpe+' (Hartree/Particle)',
      ' Sum of electronic and thermal Enthalpies= '+enthalpy,normal)
    raw.set(branch,text.split('\n'))
    return {...parseLog(text,branch+'.log'),branch,active:true,review:'已复核',stepId:step?.id ?? ''}
  }
  const records = checkSteps([
    sample('A',steps[1],-150.8,.02,-150.75),sample('B',steps[2],-150.79,.021,-150.748),
    sample('母体',steps[0],-151.5,.05,-151.42),sample('H·',null,-.5,0,-.497)
  ],steps)
  return {steps,records,raw}
}

test('供氢位点按母体 ID 着色，换参照重算符号、零点和逐项原文，保留草稿坐标', () => {
  const {steps,records,raw} = siteExample()
  const snapshot = structuredClone(steps)
  const comparison = compareRecords(records)
  assert.equal(comparison.delta?.toFixed(3),'5.251')
  const first = buildSiteMap(comparison,steps)
  assert.deepEqual(first.sites.map(s=>[s.donor,s.hydrogen,s.value.toFixed(3)]),[[0,2,'0.000'],[1,3,'5.251']])
  assert.notEqual(first.colors[2],first.colors[3])
  assert.equal(first.colors[0],first.colors[1])
  const changed = buildSiteMap(compareRecords(selectReference(records,records[1].id)),steps)
  assert.deepEqual(changed.sites.map(s=>s.value.toFixed(3)),['-5.251','0.000'])
  assert.notEqual(first.colors[2],changed.colors[2])
  assert.deepEqual(changed.sites[0].sources.map(s=>s.record.branch),['A','B'])
  for (const {record,line,text} of changed.sites[0].sources) assert.equal(text,raw.get(record.branch)[line-1])
  assert.deepEqual(steps,snapshot)
})

test('各位点 Dₑ、D₀ 和焓只读核验值，缺 H· 不着绝对值，D₀ 同时提供电子能和零点能原文', () => {
  const {steps,records,raw} = siteExample()
  const map = (metric,list=records)=>buildSiteMap(compareRecords(list),steps,{absolute:true,metric})
  assert.equal(map('de').sites[0].value.toFixed(3),'525.100')
  assert.equal(map('dh').sites[0].value.toFixed(3),'454.211')
  const [first] = map('d0').sites
  assert.equal(first.value.toFixed(3),'446.335')
  assert.deepEqual(first.sources.map(s=>s.key),['electronic','zpe','electronic','zpe','electronic','zpe'])
  for (const {record,line,text} of first.sources) assert.equal(text,raw.get(record.branch)[line-1])
  for (const metric of ['dh','de','d0']) {
    const unavailable = map(metric,records.slice(0,-1))
    assert.deepEqual(unavailable.sites,[])
    assert.match(unavailable.reason,/H·/)
  }
  assert.equal(buildSiteMap(compareRecords(records.slice(0,2)),steps).sites.length,2)
  const noZpe = records.map(r=>r.branch==='B'?{...r,zpe:null}:r)
  assert.deepEqual(map('d0',noZpe).sites.map(s=>s.record.branch),['A'])
  assert.equal(map('de',noZpe).sites.length,2)
})

test('项目位点错配、缺少原文依据、过期参照或独立历史记录不能映射到母体', () => {
  const {steps,records} = siteExample()
  const comparison = compareRecords(records)
  assert.equal(buildSiteMap(comparison,[]).sites.length,0)
  const mismatch = structuredClone(steps)
  mismatch[1].site.h = 'bottom'
  assert.deepEqual(buildSiteMap(comparison,mismatch).sites,[])
  const selected = selectReference(records,records[1].id)
  selected[1].available = false
  assert.deepEqual(buildSiteMap(compareRecords(selected),steps).sites,[])
  const unlinked = checkSteps(records.map(r=>({...r,stepId:''})),steps)
  assert.deepEqual(buildSiteMap(compareRecords(unlinked),steps).sites,[])
  delete records[1].evidence.enthalpy
  assert.deepEqual(buildSiteMap(comparison,steps).sites.map(s=>s.record.branch),['A'])
})

// 无浏览器的界面检查。画布以隐藏尺寸挂载，使用实际 moleculeView 与核验后的日志。
test('绝对值缺项可查看，切换量或参照后移除失效选择与旧原文，点击原文回到对应记录', t => {
  const previous = {document:globalThis.document,Option:globalThis.Option}
  t.after(()=>{
    for (const [key,value] of Object.entries(previous)) {
      if (value===undefined) delete globalThis[key]
      else globalThis[key]=value
    }
  })
  globalThis.Option = class { constructor(text,value) { Object.assign(this,{text,value}) } }
  globalThis.document = {
    defaultView:{ ResizeObserver:class { observe() {} disconnect() {} } },
    createElement(name) {
      return {name,ownerDocument:this,style:{},children:[],getContext:()=>({}),addEventListener(){},
        setAttribute(k,v){this[k]=v},add(item){this.children.push(item)},append(...items){this.children.push(...items)},
        replaceChildren(...items){this.children=items},remove(){}}
    }
  }
  function nodes(root) {
    return [root,...(root.children||[]).flatMap(nodes)]
  }
  const {steps,records} = siteExample(['O_000000000001','O_000000000002','H_000000000003','H_000000000004'])
  const state={siteId:records[1].id}
  let jump, page
  const find = label=>nodes(page).find(n=>n['aria-label']===label || n.className===label || n.children?.[0]===label)
  const render = list=>{
    page=renderThermo(compareRecords(list),state,(r,key)=>{jump=[r.id,key]},
      id=>render(selectReference(list,id)),{steps,cameraStepId:steps[0].id,camera:{yaw:.23}})
  }
  render(records.slice(0,2))
  assert.match(find('r-site-value').textContent,/5\.251 kJ\/mol/)
  assert.equal(find('r-site-canvas').view.getCamera().yaw,.23)
  find('r-site-links').children[0].onclick()
  assert.deepEqual(jump,[records[1].id,'enthalpy'])
  assert.ok(!find('绝对值').disabled)
  find('绝对值').onclick()
  assert.equal(find('r-site-canvas'),undefined)
  assert.ok(nodes(page).some(n=>typeof n==='string' && n.includes('缺少') && n.includes('H·')))
  find('相对值').onclick()
  const ref=find('多位点参照')
  ref.value=records[1].id
  ref.onchange()
  assert.match(find('r-site-value').textContent,/0\.000 kJ\/mol.*B/)
  const site=find('定位供氢位点')
  assert.deepEqual(site.children.slice(1).map(o=>o.text),['A · O1–H3','B · O2–H4'])
  site.value=records[0].id
  site.onchange()
  assert.match(find('r-site-value').textContent,/-5\.251 kJ\/mol.*B/)
  render([{...records[0],zpe:null},{...records[1],thermoReference:true}])
  const metric=find('三维位点能量')
  metric.value='d0'
  metric.onchange()
  assert.equal(find('定位供氢位点').value,'')
  assert.equal(find('r-site-links').children.length,0)
  assert.doesNotMatch(find('r-site-value').textContent,/kJ\/mol/)
})
