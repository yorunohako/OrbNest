import {ELEMENTS} from './molecule.mjs'
import {parseLog, consistentMethod, HARTREE_TO_KJ_MOL, vibrationCount} from './results.mjs'

const number = s => {
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[EeDd][+-]?\d+)?$/.test(s?.trim())) return null
  const n = Number(s?.trim().replace(/[Dd]/,'E'))
  return s?.trim() && Number.isFinite(n) ? n : null
}
function evidence(lines,i) {
  return {line:i+1,text:lines[i]}
}

function atomCount(lines,step) {
  for (let i=step.start-1;i<step.end;i++) {
    const match=lines[i].match(/^\s*NAtoms\s*=\s*(\d+)\b/i)
    if (match) return Number(match[1])
  }
}

function coordinates(lines, start, csv=false, end=lines.length, expected) {
  const atoms = []
  const columns=csv || /^\s*Cartesian Coordinates \(Ang\):/i.test(lines[start-5]) ? 5 : 6
  if (!csv && /\b(?:Bohr|a\.u\.)/i.test(lines[start-3])) return []
  for (let i=start; i<end; i++) {
    const row = lines[i].trim()
    if (csv ? !row.includes(',') : /^-{4,}$/.test(row))
      return expected===undefined || atoms.length===expected ? atoms : []
    const cols = csv ? row.split(/\s*,\s*/) : row.split(/\s+/)
    const z = csv ? ELEMENTS.indexOf(cols[0]) : Number(cols[1])
    const xyz = cols.slice(-3).map(number)
    if (!ELEMENTS[z] || cols.length!==columns || xyz.includes(null) ||
        (!csv && (number(cols[0])!==atoms.length+1 || number(cols[1])!==z))) return []
    atoms.push([z,...xyz])
  }
  return []
}

const orientation = /^\s*(?:Input|Standard) orientation:\s*$/i
const rejected = /\b(?:reject(?:ed|ing)?\b|(?:step|point)\s+(?:was\s+)?not accepted|backtracking|step too large|restor(?:e|ing) (?:the )?(?:previous|old) (?:point|geometry))\b/i
const sameOrder = (a,b) => a.length>0 && a.length===b.length && a.every(([z],i)=>z===b[i][0])
const sameCoordinates = (a,b) => sameOrder(a,b) && a.every((row,i)=>row.every((v,j)=>v===b[i][j]))

// Gaussian commonly prints Input + Standard, then the SCF and Berny step number.
// Some excerpts put the number first. Either way a coordinate table alone is not a step.
function optimization(lines,step,segment,source) {
  const frames=[],warnings=[],attempts=[]
  const expected=atomCount(lines,step)
  let trial={},numberFirst,baseline,duplicate=0
  function finish() {
    if (trial.line || trial.geometryLine || trial.refused) attempts.push(trial)
    trial={}
  }
  function accept({index,line,geometry,geometryLine,decision,refused,scfLine},next) {
    const at='第 '+(refused || line || geometryLine)+' 行'
    if (refused) return warnings.push(at+' · 已拒绝的优化尝试未播放')
    if (!geometry?.length || (baseline && !sameOrder(baseline,geometry)))
      return warnings.push(at+' · 优化坐标残缺或原子编号、元素不匹配')
    const previous=frames.at(-1)
    if (previous && (sameCoordinates(previous.geometry,geometry) || (index && index<=previous.index))) {
      duplicate++
      return
    }
    if (scfLine && index && next?.index===index+1) decision??=next.line
    if (!decision || (!scfLine && !line)) return warnings.push(at+' · 未确认接受的优化尝试未播放')
    baseline??=geometry
    frames.push({source,segment,index:index ?? null,line:line ?? decision,geometry,geometryLine,decision})
  }
  for (let i=step.start-1;i<step.end;i++) {
    const row=lines[i].trim()
    const n=row.match(/^Step number\s+(\d+)\b/i)
    if (n) {
      numberFirst??=!trial.geometryLine
      if (trial.line || (numberFirst && trial.geometryLine)) finish()
      trial.index=Number(n[1])
      trial.line=i+1
    } else if (orientation.test(row)) {
      if (trial.scfLine || trial.decision || trial.refused || (trial.line && !numberFirst)) finish()
      if (trial.geometryLine) duplicate++
      trial.geometry=coordinates(lines,i+5,false,step.end,expected)
      trial.geometryLine=i+1
    } else if (/^SCF Done:/i.test(row)) {
      trial.scfLine=i+1
    } else if (rejected.test(row)) {
      trial.refused=i+1
    } else if (/^Optimization completed\b/i.test(row)) {
      trial.decision=i+1
      break
    } else if (/^(?:Step (?:is |was )?accepted|Accepted step)\b/i.test(row) ||
        (trial.line && /^(?:Predicted change in Energy\s*=|RMS\s+Displacement\s+\S+\s+\S+\s+(?:YES|NO)\b)/i.test(row))) {
      trial.decision=i+1
    } else if (/^(?:Optimization stopped|Error termination|Harmonic frequencies)\b/i.test(row)) break
  }
  finish()
  attempts.forEach((t,i)=>accept(t,attempts[i+1]))
  if (duplicate) warnings.push('已合并 '+duplicate+' 张重复坐标表或同一步的不同朝向')
  return {source,segment,frames,warnings,status:step.status,optimized:step.optimized}
}

// A displacement block is useful only when the full sequence of atoms agrees
// with the frame in which Gaussian printed the final normal modes.
function readModes(lines, record) {
  const modes = []
  const segment=record.steps.length
  const step=record.steps.at(-1)
  const {start,end,evidence:ev}=step
  const expected=atomCount(lines,step)
  let geometry=[],geometryLine=null,index=0
  for (let i=start-1; i<end; i++) {
    if (orientation.test(lines[i])) {
      geometry=coordinates(lines,i+5,false,end,expected)
      geometryLine=i+1
    }
    if (i<(ev.electronic?.line ?? 0)) continue
    if (/^\s*Harmonic frequencies/i.test(lines[i])) modes.length=index=0
    const block = lines[i].match(/^\s*Frequencies\s+--+(?:\s+(.*))?$/i)
    if (!block) continue
    const values = (block[1] ?? '').trim().split(/\s+/).map(number)
    let j=i+1
    while (j<end && !/^\s*(?:Atom\s+AN\b|Frequencies\s+--|Harmonic frequencies|(?:Normal|Error) termination|(?:Input|Standard) orientation:)/i.test(lines[j])) j++
    const rows = []
    if (j<end && /^\s*Atom\s+AN\b/i.test(lines[j])) {
      for (const [z] of geometry) {
        const row = lines[j+rows.length+1]?.trim().split(/\s+/).map(number)
        if (!row || row[0]!==rows.length+1 || row[1]!==z ||
            row.length!==2+3*values.length || row.includes(null)) break
        rows.push(row.slice(2))
      }
    }
    const next=j+rows.length+1
    const complete = rows.length>0 && rows.length===geometry.length && next<=end &&
      !(next<end && /^\s*\d+\s+\d+\s+\S+\s+\S+\s+\S+/.test(lines[next]))
    for (const [k,frequency] of values.entries()) {
      index++
      if (frequency===null) continue
      const vectors=complete?rows.map(v=>v.slice(3*k,3*k+3)):[]
      const valid=vectors.some(v=>v.some(n=>n!==0))
      modes.push({index,frequency,line:i+1,vectorLine:valid?j+2:null,
        source:record.source,segment,geometryLine,geometry,vectors:valid?vectors:[]})
    }
  }
  // index 含被跳过的无效列，与 modes 一起在每张新表开始时重置。
  const frequencyIssue=!index ? '缺少最终频率分析' :
    index!==modes.length || index!==vibrationCount(record.geometry) ? '振动模式数目不完整或频率值无效' : ''
  return {modes,frequencyIssue}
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

function pathsOf(lines,result,step) {
  const paths = []
  const expected=atomCount(lines,step)
  const origin = point(0,null)
  origin.coordinate = 0
  origin.segment=result.segment
  let maxPoints = Number(result.route.match(/\bMaxPoints\s*=\s*(\d+)/i)?.[1]) || null
  let direction = result.route.match(/\b(Forward|Reverse)\b/i)?.[1].toLowerCase()
  let current = null, candidate = null, energy=null, frame=null, started=false, summary=null, refused=false,attempt=null
  function begin(dir) {
    direction = dir
    if (current?.direction===dir) return
    current = {direction:dir,points:[{...origin}],maxPoints,limit:false,converged:false,
      complete:false,endpoint:null,warnings:[],evidence:{}}
    paths.push(current)
  }
  for (let i=step.start-1; i<step.end; i++) {
    const line=lines[i].trim()
    let m
    if ((m=line.match(/^Maximum points per path\s*=\s*(\d+)/i))) {
      maxPoints=Number(m[1])
      result.evidence.maxPoints=evidence(lines,i)
    } else if ((m=line.match(/^Rxn path following direction\s*=\s*(Forward|Reverse)/i))) {
      direction=m[1].toLowerCase()
    } else if (!started && /^Redundant internal coordinates found in file/i.test(line)) {
      origin.geometry=coordinates(lines,i+1,true,step.end,expected)
      origin.geometryLine=i+2
      origin.numbered=false
    } else if (orientation.test(line)) {
      frame={geometry:coordinates(lines,i+5,false,step.end,expected),geometryLine:i+1,numbered:true}
      energy=null
      refused=false
      candidate=null
      if (!started) Object.assign(origin,frame)
    } else if ((m=line.match(/^(?:Energy From Chk|SCF Done:\s*E\(([^)]+)\))\s*=\s*(\S+)/i))) {
      const valid=!m[1] || consistentMethod({method:result.method,scfMethod:m[1]})
      energy={energy:valid?number(m[2]):null,energyLine:i+1}
      if (!started) Object.assign(origin,energy)
    } else if (/^Point Number:\s*0\b/i.test(line)) {
      origin.line=origin.coordinateLine=i+1
      started=true
      frame=energy=candidate=null
      refused=false
    } else if ((m=line.match(/^Point Number\s+(\d+)\s+in\s+(FORWARD|REVERSE)\s+path direction/i))) {
      begin(m[2].toLowerCase())
      attempt=Number(m[1])
      started=true
      frame=energy=candidate=null
      refused=false
    } else if (current && rejected.test(line)) {
      current.warnings.push('第 '+(i+1)+' 行 · 已拒绝的 IRC 尝试未播放')
      refused=true
      frame=energy=candidate=null
    } else if ((m=line.match(/^Point Number:\s*(\d+)\s+Path Number:\s*(\d+)/i))) {
      begin(direction || (m[2]==='2'?'reverse':'forward'))
      started=true
      if (candidate || (attempt!==null && attempt!==Number(m[1]))) {
        current.warnings.push('第 '+(i+1)+' 行 · IRC 点号与尝试记录不匹配')
        candidate=null
      } else if (!refused) candidate=Object.assign(point(Number(m[1]),i+1),frame,energy,{segment:result.segment})
      frame=energy=null
    } else if (candidate && /^Cartesian Coordinates \(Ang\):/i.test(line)) {
      candidate.geometry=coordinates(lines,i+5,false,step.end,expected)
      candidate.geometryLine=i+1
      candidate.numbered=true
    } else if (candidate && (m=line.match(/^NET REACTION COORDINATE UP TO THIS POINT\s*=\s*(\S+)/i))) {
      // An orientation and SCF result alone can be a rejected corrector step.
      const coord=number(m[1])
      attempt=null
      const previous=current.points.at(-1)
      if (candidate.index!==previous.index+1) current.warnings.push('路径点编号不连续或重复')
      if (coord===null || candidate.index<=previous.index || Math.abs(coord)<=Math.abs(previous.coordinate)) {
        current.warnings.push('第 '+(i+1)+' 行 · 已略过重复、倒序或缺失反应坐标的路径点')
        frame=energy=candidate=null
        continue
      }
      const base=origin.geometry.length?origin.geometry:current.points.find(p=>p.geometry.length)?.geometry
      if (base && !sameOrder(base,candidate.geometry)) candidate.geometry=[]
      candidate.coordinate=(direction==='reverse'?-1:1)*Math.abs(coord)
      candidate.coordinateLine=i+1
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
  if (candidate) current.warnings.push('第 '+candidate.line+' 行 · 缺少反应坐标，未确认接受该 IRC 点')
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

// 频率段可能中断。只从对应的优化段取末态，并与实际收敛那一步的坐标核对。
function optimizationEnd(record,track,lines,input) {
  const step=record.steps[0], frame=track?.frames.at(-1)
  const {geometry,optimized,electronic}=step.evidence
  if (record.linkIssue) return {issue:record.linkIssue}
  if (record.status==='error' || step.stopped || step.stability==='unstable')
    return {issue:'计算报错、优化停止或波函数不稳定'}
  if (track?.segment!==1 || !optimized || !frame || frame.decision!==optimized.line ||
      !(frame.geometryLine<electronic?.line && electronic.line<optimized.line) ||
      step.electronic===null || !consistentMethod(step) || !sameOrder(frame.geometry,input))
    return {issue:'无法确认优化收敛时的结构和电子能'}
  const last=geometry.line===frame.geometryLine ? frame.geometry :
    coordinates(lines,geometry.line+4,false,step.end,frame.geometry.length)
  if (!compatible(frame.geometry,last)) return {issue:'优化段末张坐标表与收敛步无法对应'}
  return {geometry:last,geometryLine:geometry.line,decision:optimized.line,segment:1}
}

export function parsePathLog(text,source='') {
  const record=parseLog(text,source)
  const {route,method,basis,phase,dispersion,evidence:ev,optimized,charge,multiplicity,status,geometry}=record
  const lines=text.split(/\r\n?|\n/)
  const kind=/\bIRC\b/i.test(route)?'irc':/\b(?:TS|QST[23])\b/i.test(route)?'ts':
    /\b(?:Opt|Freq)\b/i.test(route) || record.frequencies.length?'minimum':'other'
  const warnings=[]
  const segment=record.steps.length
  const optimizations=record.steps.flatMap((step,i)=>/\bOpt\b/i.test(step.route) && !/\b(?:IRC|Stable)\b/i.test(step.route)
    ? [optimization(lines,step,i+1,source)] : [])
  const result={source,kind,route,method,basis,phase,dispersion,charge,multiplicity,status,optimized,geometry,segment,optimizations,
    energy:record.electronic,inputGeometry:[],imaginary:null,modes:[],paths:[],warnings,evidence:{...ev}}
  if (record.linkIssue) {
    result.linkIssue=record.linkIssue
    warnings.push(record.linkIssue)
  }
  if (status!=='normal') warnings.push(status==='error'?'Gaussian 报错终止':'日志中断或尚未结束')
  if (record.scfMethod && !consistentMethod(record)) {
    result.energy=null
    warnings.push('SCF 方法与计算关键词不匹配，不能据此确定电子能')
  }
  if (kind==='irc') {
    result.paths=pathsOf(lines,result,record.steps.at(-1))
    return result
  }
  // 无法归并的多段日志不能把最后一段的构型借作初次优化输入。
  const input=record.steps[0]
  for (let i=input.start-1;!record.linkIssue && i<input.end;i++) {
    if (/^\s*(?:SCF Done:|Optimization (?:completed|stopped)|Error termination)/i.test(lines[i])) break
    if (!orientation.test(lines[i])) continue
    result.inputGeometry=coordinates(lines,i+5,false,input.end,atomCount(lines,input))
    result.evidence.inputGeometry=evidence(lines,i)
    break
  }
  if (kind==='minimum' || kind==='ts')
    result.optimizationEnd=optimizationEnd(record,optimizations[0],lines,result.inputGeometry)
  const stopped=lines.findLastIndex(line=>/Wrong number of Negative eigenvalues/i.test(line))
  if (stopped>=0) {
    result.evidence.curvature=evidence(lines,stopped)
    const n=lines[stopped].match(/Actual\s*=\s*(\d+)/i)?.[1]
    warnings.push('优化因负特征值数目不符停止'+(n?'（实际 '+n+'）':'')+'，不能据此判定最终虚频')
  }
  if (kind==='other') return result
  const {modes,frequencyIssue}=readModes(lines,record)
  result.modes=modes
  result.frequencyIssue=frequencyIssue
  if (modes.length) {
    result.imaginary=modes.filter(m=>m.frequency<0).length
    result.evidence.frequencies=evidence(lines,modes[0].line-1)
    if (modes.some(m=>!m.vectors.length)) warnings.push('振动位移缺失或与原子顺序不符')
    if (modes.some(m=>!sameCoordinates(m.geometry,geometry))) warnings.push('振动对应的坐标与末张坐标表不一致，不能核实末态振型')
  }
  if (frequencyIssue) warnings.push(frequencyIssue)
  if (!optimized) warnings.push('未确认结构优化收敛')
  if (kind==='ts' && modes.length && result.imaginary!==1) warnings.push('过渡态需要恰好一个虚频')
  return result
}

// 不同目录的日志可能同名，甚至行号、频率值都相同。只接受选中日志解析出的原振型。
export function transitionModeIssue(ts,mode) {
  if (!ts) return '请先选择过渡态日志。'
  if (ts.frequencyIssue) return ts.frequencyIssue+'。'
  if (ts.imaginary!==1) return '所选过渡态需要恰好一个虚频。'
  if (!mode || mode.source!==ts.source || mode.segment!==ts.segment ||
      mode.frequency>=0 || !ts.modes?.includes(mode)) return '当前振型不计入核验。请回放所选过渡态的虚频。'
  if (!mode.vectors.length) return '该虚频缺少完整位移，无法核查方向。'
  if (!sameCoordinates(mode.geometry,ts.geometry)) return '该虚频对应的结构与末态不一致。'
  return ''
}

// Check interatomic distances, not raw axes. Gaussian recentres the initial
// checkpoint and may rotate subsequent input or standard orientations.
const tolerance=5e-6
function distanceGap(a,b,stopAbove=Infinity) {
  if (sameCoordinates(a,b)) return 0
  const distance=([,x,y,z],[,u,v,w])=>Math.hypot(x-u,y-v,z-w)
  let max=0
  for (let i=0;i<a.length;i++) for (let j=i+1;j<a.length;j++) {
    max=Math.max(max,Math.abs(distance(a[i],a[j])-distance(b[i],b[j])))
    if (max>stopAbove) return max
  }
  return max
}
function compatible(a,b) {
  return sameOrder(a,b) && distanceGap(a,b,tolerance)<=tolerance
}
function matchGeometry(a,b) {
  if (!a?.length || !b?.length) return {ok:null,detail:'坐标证据不足'}
  if (!sameOrder(a,b)) return {ok:false,detail:'原子数或元素顺序不匹配'}
  const max=distanceGap(a,b)
  return {ok:max<=tolerance,detail:'最大原子间距差 '+Number(max.toPrecision(8))+' Å（容差 '+tolerance+' Å）'}
}
function matchLevel(a,b) {
  const keys=['method','basis','charge','multiplicity','dispersion','phase']
  if (![a,b].every(r=>r?.method && r.basis && r.charge!==null && r.multiplicity!==null)) return null
  const key=value=>String(value).toUpperCase().replace(/\s/g,'')
  return keys.every(k=>key(a[k])===key(b[k]))
}
function location(log,line,segment=1) {
  if (!log) return '缺少日志'
  if (log.linkIssue && !line) return (log.source || '未命名日志')+'（多段来源未确认）'
  return (log.source || '未命名日志')+' 第 '+segment+' 段'+(line?' 第 '+line+' 行':'')
}

// 中途接受的坐标可提示恢复位置，但不能替代已收敛的末态。
function recoveryHint(previous,next) {
  if (previous.optimized || previous.segment!==1 || !next?.inputGeometry.length) return ''
  let candidate
  for (const frame of previous.optimizations[0]?.frames ?? []) {
    if (!compatible(frame.geometry,next.inputGeometry)) continue
    if (candidate) return ''
    candidate=frame
  }
  if (!candidate) return ''
  return '。下一输入与'+(candidate.index?'第 '+candidate.index+' 步':'已接受的优化结构')+
    '（第 '+candidate.geometryLine+' 行）一致，恢复来源待核实'
}

const conditions='方法、基组、电荷、多重度、色散及溶剂条件'
function connections(name,attempts,irc,used) {
  const checks=[]
  for (const [i,next] of attempts.entries()) {
    const id=next?.source?.trim().replaceAll('\\','/').toLowerCase() || next
    const duplicate=next && used.has(id)
    if (next) used.add(id)
    if (!i && !irc) continue
    const previous=i ? attempts[i-1] : irc.log
    const last=i ? previous?.optimizationEnd : irc.endpoint
    const retry='重试 '+i+' '
    const from=location(previous,last?.geometryLine,last?.segment)
    const state=last?.decision ? '（第 '+last.decision+' 行优化收敛'+
      (previous.status==='interrupted'?'，日志中断，仅采用优化末态':'')+'）' : ''
    const to=location(next,next?.evidence.inputGeometry?.line)
    const trail=from+state+' → '+to+'。'
    let result
    if (duplicate) result={ok:false,detail:'重复日志，无法确认独立尝试'}
    else if (next?.linkIssue) result={ok:null,detail:next.linkIssue}
    else if (irc && next && next.kind!=='minimum') result={ok:false,detail:'未识别为端点优化或频率作业'}
    else if (!irc && next && (!next.optimizations.length || previous && previous.kind!==next.kind))
      result={ok:false,detail:'需要相同类型的优化作业'}
    else if (i && previous && !last?.geometry)
      result={ok:null,detail:(last?.issue || '缺少可核实的优化末态')+recoveryHint(previous,next)}
    else result=matchGeometry(last?.geometry,next?.inputGeometry)
    checks.push({label:name+(i?retry:'末点与端点优化')+'输入',ok:result.ok,detail:trail+result.detail})
    const routes=location(previous,previous?.evidence.route?.line,i?1:previous?.segment)+' → '+
      location(next,next?.evidence.route?.line)
    const issue=previous?.linkIssue || next?.linkIssue
    checks.push({label:name+(i?retry:'端点')+'计算条件',ok:issue?null:matchLevel(previous,next),
      detail:issue || routes+'。'+conditions})
  }
  return checks
}

// 仅核查相邻优化作业的衔接，最终作业的频率与结束状态由调用方另行核验。
export function analyzeRetries(attempts,name='') {
  const checks=connections(name,attempts,null,new Set())
  return {checks,verified:checks.length>0 && checks.every(c=>c.ok===true)}
}

export function analyzePath({ts,forward,reverse,forwardEnd,reverseEnd,forwardHistory=[],reverseHistory=[]}={}) {
  const checks=[],warnings=[],points=[]
  const used=new Set()
  function check(label,ok,detail) {
    checks.push({label,ok,detail})
  }
  function stationary(name,log,n) {
    if (!log) return check(name+'优化与频率',null,'尚未选择日志')
    const issues=new Set(log.warnings)
    if (n===0 && !log.optimizationEnd?.geometry)
      issues.add(log.optimizationEnd?.issue || '无法确认端点优化末态')
    check(name+'优化与频率',log.status==='normal' && log.optimized && log.imaginary===n &&
      !issues.size && log.energy!==null,
      '应有 '+n+' 个虚频，观测 '+(log.imaginary??'未知')+' 个。'+[...issues].join('。'))
    for (const w of issues) warnings.push(name+' · '+w)
  }
  function geometry(label,a,b) {
    checks.push({label,...matchGeometry(a,b)})
  }
  stationary('TS',ts,1)
  geometry('正逆向起点',forward?.paths.find(p=>p.direction==='forward')?.points[0].geometry,
    reverse?.paths.find(p=>p.direction==='reverse')?.points[0].geometry)
  for (const [dir,log,end,history] of [['reverse',reverse,reverseEnd,reverseHistory],['forward',forward,forwardEnd,forwardHistory]]) {
    const name=label[dir]
    const path=log?.paths.find(p=>p.direction===dir)
    const origin=path?.points[0]
    const endpoint=path?.endpoint
    const converged=path ? log.status==='normal' && path.converged && !path.warnings.length : null
    check(name+' IRC 收敛',converged,!path?'缺少对应方向的路径':
      '接受 '+(path.points.length-1)+' 点'+(path.maxPoints?'，上限 '+path.maxPoints:'')+'。'+path.warnings.join('。'))
    const belowLimit=path?.limit ? false : path?.complete && endpoint && (path.maxPoints || path.converged) ? true : null
    const line=path?.evidence.limit?.line ?? path?.evidence.complete?.line
    check(name+' IRC 步数上限',belowLimit,location(log,line,log?.segment)+'。'+
      (belowLimit===null?'无法确认是否达到上限':(belowLimit?'未达到':'已达到')+'步数上限'+(path.maxPoints?'（最多 '+path.maxPoints+' 点）':'')))
    if (path) for (const w of path.warnings) warnings.push(name+' · '+w)
    geometry('TS 与'+name+'起点',ts?.geometry,origin?.geometry)
    check(name+'起点能量',ts?.energy!=null && origin?.energy!=null ? Math.abs(ts.energy-origin.energy)<=1e-6:null,
      '对照检查点与 TS 电子能，容差 0.000001 Eh')
    check('TS 与'+name+'计算条件',matchLevel(ts,log),conditions)
    checks.push(...connections(name,[...history,end],{log,endpoint},used))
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
