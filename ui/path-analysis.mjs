import {ELEMENTS} from './molecule.mjs'
import {parseLog, consistentMethod, HARTREE_TO_KJ_MOL, vibrationCount} from './results.mjs'

const number = s => {
  const n = Number(s?.trim().replace(/[Dd]/,'E'))
  return s?.trim() && Number.isFinite(n) ? n : null
}
function evidence(lines,i) {
  return {line:i+1,text:lines[i]}
}

function coordinates(lines, start, csv=false) {
  const atoms = []
  for (let i=start; i<lines.length; i++) {
    const row = lines[i].trim()
    if (csv && !row.includes(',')) return atoms
    if (!csv && /^-{4,}$/.test(row)) return atoms
    const cols = csv ? row.split(/\s*,\s*/) : row.split(/\s+/)
    const z = csv ? ELEMENTS.indexOf(cols[0]) : Number(cols[1])
    const xyz = cols.slice(-3).map(number)
    if (!ELEMENTS[z] || cols.length < 5 || xyz.includes(null) ||
        (!csv && Number(cols[0])!==atoms.length+1)) return []
    atoms.push([z,...xyz])
  }
  return []
}

// A displacement block is useful only when the full sequence of atoms agrees
// with the frame in which Gaussian printed the final normal modes.
function readModes(lines, record) {
  const modes = []
  const {geometry,evidence:ev} = record
  const start = Math.max(ev.electronic?.line || 0,record.steps.at(-1).start-1)
  for (let i=start; i<lines.length; i++) {
    if (/^\s*Harmonic frequencies/i.test(lines[i])) modes.length=0
    const block = lines[i].match(/^\s*Frequencies\s+--\s+(.+)/i)
    if (!block) continue
    const values = block[1].trim().split(/\s+/).map(number)
    let j=i+1
    while (j<lines.length && !/^\s*(?:Atom\s+AN\b|Frequencies\s+--|Harmonic frequencies|(?:Normal|Error) termination)/i.test(lines[j])) j++
    const rows = []
    if (/^\s*Atom\s+AN\b/i.test(lines[j])) {
      for (const [z] of geometry) {
        const row = lines[j+rows.length+1]?.trim().split(/\s+/).map(number)
        if (!row || row[0]!==rows.length+1 || row[1]!==z ||
            row.length!==2+3*values.length || row.includes(null)) break
        rows.push(row.slice(2))
      }
    }
    const complete = rows.length>0 && rows.length===geometry.length
    for (const [k,frequency] of values.entries()) {
      if (frequency===null) continue
      modes.push({index:modes.length+1,frequency,line:i+1,vectorLine:complete?j+2:null,
        vectors:complete?rows.map(v=>v.slice(3*k,3*k+3)):[]})
    }
  }
  return modes
}

const label = {forward:'正向',reverse:'逆向'}
const point = (index,line) => ({index,line,energy:null,energyLine:null,coordinate:null,coordinateLine:null,geometry:[],geometryLine:null})

// Gaussian's summary runs from the reverse endpoint to the forward endpoint
// and prints the shared origin once. Preserve the more precise SCF values.
function checkSummary(lines,header,paths) {
  const points=paths.flatMap(p=>p.points.slice(1))
  const origin=paths[0].points[0]
  points.push(origin)
  points.sort((a,b)=>a.coordinate-b.coordinate)
  let i=header+1
  for (const p of points) {
    const row=lines[i]?.trim().split(/\s+/)
    if (row?.length!==3 || Number(row[0])!==i-header) return false
    const [,energy,x]=row.map(number)
    // Five decimal places in both columns. Energy From Chk may have
    // seven decimals, or six for the fallback summary reference energy.
    if (x===null || energy===null || p.coordinate===null || p.energy===null || origin.energy===null ||
        Math.abs(p.coordinate-x)>5.1e-6 || Math.abs(p.energy-origin.energy-energy)>5.6e-6) return false
    p.summaryLine=++i
  }
  for (const p of paths) p.points[0].summaryLine=origin.summaryLine
  return !/^\s*\d+\s+/.test(lines[i])
}

function pathsOf(lines,result) {
  const paths = []
  const origin = point(0,null)
  origin.coordinate = 0
  let maxPoints = Number(result.route.match(/\bMaxPoints\s*=\s*(\d+)/i)?.[1]) || null
  let direction = result.route.match(/\b(Forward|Reverse)\b/i)?.[1].toLowerCase()
  let current = null, candidate = null, energy=null, frame=null, started=false, summary=null
  function begin(dir) {
    direction = dir
    if (current?.direction===dir) return
    current = {direction:dir,points:[{...origin}],maxPoints,limit:false,converged:false,
      complete:false,endpoint:null,warnings:[],evidence:{}}
    paths.push(current)
  }
  for (let i=0; i<lines.length; i++) {
    const line=lines[i].trim()
    let m
    if ((m=line.match(/^Maximum points per path\s*=\s*(\d+)/i))) {
      maxPoints=Number(m[1])
      result.evidence.maxPoints=evidence(lines,i)
    } else if ((m=line.match(/^Rxn path following direction\s*=\s*(Forward|Reverse)/i))) {
      direction=m[1].toLowerCase()
    } else if (!started && /^Redundant internal coordinates found in file/i.test(line)) {
      origin.geometry=coordinates(lines,i+1,true)
      origin.geometryLine=i+2
    } else if (/^(?:Input|Standard) orientation:/i.test(line)) {
      frame={geometry:coordinates(lines,i+5),geometryLine:i+1}
      energy=null
      if (!started) Object.assign(origin,frame)
    } else if ((m=line.match(/^(?:Energy From Chk|SCF Done:\s*E\(([^)]+)\))\s*=\s*(\S+)/i))) {
      const valid=!m[1] || consistentMethod({method:result.method,scfMethod:m[1]})
      energy={energy:valid?number(m[2]):null,energyLine:i+1}
      if (!started) Object.assign(origin,energy)
    } else if (/^Point Number:\s*0\b/i.test(line)) {
      origin.line=origin.coordinateLine=i+1
      started=true
      frame=energy=candidate=null
    } else if ((m=line.match(/^Point Number\s+\d+\s+in\s+(FORWARD|REVERSE)\s+path direction/i))) {
      begin(m[1].toLowerCase())
      started=true
      frame=energy=candidate=null
    } else if ((m=line.match(/^Point Number:\s*(\d+)\s+Path Number:\s*(\d+)/i))) {
      begin(direction || (m[2]==='2'?'reverse':'forward'))
      started=true
      candidate=Object.assign(point(Number(m[1]),i+1),frame,energy)
    } else if (candidate && /^Cartesian Coordinates \(Ang\):/i.test(line)) {
      candidate.geometry=coordinates(lines,i+5)
      candidate.geometryLine=i+1
    } else if (candidate && (m=line.match(/^NET REACTION COORDINATE UP TO THIS POINT\s*=\s*(\S+)/i))) {
      // An orientation and SCF result alone can be a rejected corrector step.
      const coord=number(m[1])
      candidate.coordinate=coord===null ? null : (direction==='reverse'?-1:1)*Math.abs(coord)
      candidate.coordinateLine=i+1
      if (candidate.index!==current.points.length) current.warnings.push('路径点编号不连续或重复')
      current.points.push(candidate)
      current.endpoint=candidate
      frame=energy=candidate=null
    } else if (current && /^Maximum number of (?:steps|points) reached/i.test(line)) {
      current.limit=true
      current.evidence.limit=evidence(lines,i)
    } else if (current && /^(?:(?:Potential Energy Surface|PES) )?(?:minimum (?:detected|found|reached)|(?:IRC|path) converged)\b/i.test(line)) {
      current.evidence.minimum=evidence(lines,i)
    } else if (current && (m=line.match(/^Calculation of (FORWARD|REVERSE) path complete/i)) && current.direction===m[1].toLowerCase()) {
      current.complete=true
      current.evidence.complete=evidence(lines,i)
    } else if ((m=line.match(/^Energies reported relative to the TS energy of\s+(\S+)/i))) {
      for (const p of paths) if (p.points[0].energy===null)
        Object.assign(p.points[0],{energy:number(m[1]),energyLine:i+1})
    } else if (/^Energy\s+Rx\s*Coord\s*$/i.test(line)) {
      summary=i
      result.evidence.summary=evidence(lines,i)
    }
  }
  if (!paths.length && direction) begin(direction)
  if (paths.length && summary!==null && !checkSummary(lines,summary,paths))
    result.warnings.push('IRC 汇总表与已接受点的数量、能量或反应坐标无法对应')
  const sharedWarnings=[...result.warnings]
  for (const path of paths) {
    const {points,endpoint,warnings}=path
    if (maxPoints && endpoint?.index>=maxPoints) {
      path.limit=true
      path.evidence.limit??=evidence(lines,endpoint.line-1)
    }
    path.converged=Boolean(path.evidence.minimum && path.complete && !path.limit && endpoint)
    if (!endpoint) warnings.push('缺少已接受的路径点')
    if (path.limit) warnings.push('已达路径步数上限，尚未证实收敛')
    else if (!path.converged) warnings.push('未找到路径到达极小值的完整证据')
    const atoms=points[0].geometry
    if (points.some(p=>p.energy===null || p.coordinate===null || !atoms.length ||
        p.geometry.length!==atoms.length || p.geometry.some(([z],k)=>z!==atoms[k][0])))
      warnings.push('路径点缺少能量、反应坐标或同序原子结构')
    if (points.some((p,i)=>i && Math.abs(p.coordinate)<=Math.abs(points[i-1].coordinate)))
      warnings.push('路径坐标未沿该方向递增')
    for (const warning of new Set(warnings)) result.warnings.push(label[path.direction]+warning)
    warnings.unshift(...sharedWarnings)
  }
  if (!paths.length) result.warnings.push('没有可识别的 IRC 方向和路径点')
  return paths
}

export function parsePathLog(text,source='') {
  const record=parseLog(text,source)
  const {route,method,basis,phase,dispersion,evidence:ev,optimized,charge,multiplicity,status,geometry}=record
  const lines=text.split(/\r\n?|\n/)
  const kind=/\bIRC\b/i.test(route)?'irc':/\b(?:TS|QST[23])\b/i.test(route)?'ts':
    /\b(?:Opt|Freq)\b/i.test(route) || record.frequencies.length?'minimum':'other'
  const warnings=[]
  const result={source,kind,route,method,basis,phase,dispersion,charge,multiplicity,status,optimized,geometry,
    energy:record.electronic,inputGeometry:[],imaginary:null,modes:[],paths:[],warnings,evidence:{...ev}}
  if (record.linkIssue) warnings.push(record.linkIssue)
  if (status!=='normal') warnings.push(status==='error'?'Gaussian 报错终止':'日志中断或尚未结束')
  if (record.scfMethod && !consistentMethod(record)) {
    result.energy=null
    warnings.push('SCF 方法与计算关键词不匹配，不能据此确定电子能')
  }
  if (kind==='irc') {
    result.paths=pathsOf(lines,result)
    return result
  }
  const first=lines.findIndex(line=>/^\s*(?:Input|Standard) orientation:/i.test(line))
  if (first>=0) {
    result.inputGeometry=coordinates(lines,first+5)
    result.evidence.inputGeometry=evidence(lines,first)
  }
  const stopped=lines.findLastIndex(line=>/Wrong number of Negative eigenvalues/i.test(line))
  if (stopped>=0) {
    result.evidence.curvature=evidence(lines,stopped)
    const n=lines[stopped].match(/Actual\s*=\s*(\d+)/i)?.[1]
    warnings.push('优化因负特征值数目不符停止'+(n?'（实际 '+n+'）':'')+'，不能据此判定最终虚频')
  }
  if (kind==='other') return result
  const modes=readModes(lines,record)
  result.modes=modes
  if (modes.length) {
    result.imaginary=modes.filter(m=>m.frequency<0).length
    result.evidence.frequencies=evidence(lines,modes[0].line-1)
    if (modes.some(m=>!m.vectors.length)) warnings.push('振动位移缺失或与原子顺序不符')
    if (modes.length!==vibrationCount(geometry) || record.invalidFrequencies) warnings.push('振动模式数目不完整或频率值无效')
  } else warnings.push('缺少最终频率分析')
  if (!optimized) warnings.push('未确认结构优化收敛')
  if (kind==='ts' && modes.length && result.imaginary!==1) warnings.push('过渡态需要恰好一个虚频')
  return result
}

// Check interatomic distances, not raw axes. Gaussian recentres the initial
// checkpoint and may rotate subsequent input or standard orientations.
function matchGeometry(a,b) {
  if (!a?.length || !b?.length) return null
  if (a.length!==b.length) return false
  const distance=([,x,y,z],[,u,v,w])=>Math.hypot(x-u,y-v,z-w)
  for (let i=0;i<a.length;i++) {
    if (a[i][0]!==b[i][0]) return false
    for (let j=0;j<i;j++)
      if (Math.abs(distance(a[i],a[j])-distance(b[i],b[j]))>5e-6) return false
  }
  return true
}
function matchLevel(a,b) {
  const keys=['method','basis','charge','multiplicity','dispersion','phase']
  if (![a,b].every(r=>r?.method && r.basis && r.charge!==null && r.multiplicity!==null)) return null
  const key=value=>String(value).toUpperCase().replace(/\s/g,'')
  return keys.every(k=>key(a[k])===key(b[k]))
}
export function analyzePath({ts,forward,reverse,forwardEnd,reverseEnd}={}) {
  const checks=[],warnings=[],points=[]
  function check(label,ok,detail) {
    checks.push({label,ok,detail})
  }
  function stationary(name,log,n) {
    check(name+'优化与频率', log ? log.status==='normal' && log.optimized && log.imaginary===n &&
      !log.warnings.length && log.energy!==null : null,log?
      '应有 '+n+' 个虚频，观测 '+(log.imaginary??'未知')+' 个。'+log.warnings.join('。'):'尚未选择日志')
    if (log) for (const w of log.warnings) warnings.push(name+' · '+w)
  }
  function geometry(name,a,b) {
    const ok=matchGeometry(a,b)
    check(name,ok,ok===null?'坐标证据不足':ok?'原子序列与原子间距一致（容差 0.000005 Å）':'原子顺序或原子间距不匹配')
  }
  stationary('TS',ts,1)
  geometry('正逆向起点',forward?.paths.find(p=>p.direction==='forward')?.points[0].geometry,
    reverse?.paths.find(p=>p.direction==='reverse')?.points[0].geometry)
  for (const [dir,log,end] of [['reverse',reverse,reverseEnd],['forward',forward,forwardEnd]]) {
    const name=label[dir]
    const path=log?.paths.find(p=>p.direction===dir)
    const origin=path?.points[0]
    const endpoint=path?.endpoint
    const converged=path ? log.status==='normal' && path.converged && !path.warnings.length : null
    check(name+' IRC 收敛',converged,!path?'缺少对应方向的路径':
      '接受 '+(path.points.length-1)+' 点'+(path.maxPoints?'，上限 '+path.maxPoints:'')+'。'+path.warnings.join('。'))
    if (path) for (const w of path.warnings) warnings.push(name+' · '+w)
    geometry('TS 与'+name+'起点',ts?.geometry,origin?.geometry)
    check(name+'起点能量',ts?.energy!=null && origin?.energy!=null ? Math.abs(ts.energy-origin.energy)<=1e-6:null,
      '对照检查点与 TS 电子能，容差 0.000001 Eh')
    check('TS 与'+name+'计算条件',matchLevel(ts,log),'方法、基组、电荷、多重度、色散及溶剂条件')
    geometry(name+'末点与端点优化输入',endpoint?.geometry,end?.inputGeometry)
    check(name+'端点计算条件',matchLevel(log,end),'方法、基组、电荷、多重度、色散及溶剂条件')
    stationary(name+'端点',end,0)
    if (!path) continue
    const ordered=dir==='reverse'?[...path.points].reverse():path.points
    for (const p of ordered) {
      const relative=p.energy!==null && origin.energy!==null ? (p.energy-origin.energy)*HARTREE_TO_KJ_MOL : null
      points.push({...p,direction:dir,source:log.source,relative})
    }
  }
  return {checks,warnings:[...new Set(warnings)],points,verified:checks.every(c=>c.ok===true)}
}
