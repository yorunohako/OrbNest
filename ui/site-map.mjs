import { compatibleSource } from './flow.mjs'

// 表格和三维图读取同一份 compareRecords 结果，绝不从显示值反推能量。
export const siteMetrics = [
  {label:'电子能 Dₑ',key:'de',relative:'relativeDe',fields:['electronic']},
  {label:'零点修正后 D₀',key:'d0',relative:'relativeD0',fields:['electronic','zpe']},
  {label:'解离焓 ΔH',key:'dh',relative:'relativeDh',fields:['enthalpy']},
]

function evidence(record,fields) {
  if (!record?.available || !record.active || record.stepIssue || record.linkIssue) return null
  const sources = []
  for (const key of fields) {
    const entry = record.evidence[key]
    if (!Number.isFinite(record[key]) || !Number.isSafeInteger(entry?.line) || entry.line < 1 || !entry.text?.trim())
      return null
    sources.push({record,key,line:entry.line,text:entry.text})
  }
  return sources
}

// 仅在项目母体上标出被移除的氢，不能把自由基日志的行号读作母体的原子 ID。
function matches(record,byId,origin) {
  const branch = byId.get(record.stepId)
  return branch?.site && record.site && branch.originId === origin.id && record.originId === origin.id &&
    branch.site.o === record.site.o && branch.site.h === record.site.h && compatibleSource(branch,origin)
}

function color(fraction) {
  const mid = [41,146,134], end = fraction < .5 ? [45,94,185] : [204,78,39]
  const rgb = mid.map((n,i)=>Math.round(n+(end[i]-n)*Math.abs(2*fraction-1)))
  return '#'+rgb.map(n=>n.toString(16).padStart(2,'0')).join('')
}

export function buildSiteMap(comparison,steps=[],{absolute=false,metric='dh'}={}) {
  const {parent,hydrogen,reference,rows} = comparison
  const column = siteMetrics.find(c=>c.key===metric)
  if (!column) throw new Error('请选择 Dₑ、D₀ 或 ΔH。')
  const unavailable = reason=>({sites:[],colors:[],reason})
  if (absolute && (!parent || !hydrogen)) return unavailable(comparison.absoluteReason || '缺少母体或 H· 参照。')
  if (!absolute && !reference) return unavailable(comparison.referenceReason || '缺少位点参照。')
  const byId = new Map(steps.map(step=>[step.id,step]))
  const origin = byId.get(absolute ? parent.stepId : reference.originId)
  if (!origin || origin.site || (!absolute && !matches(reference,byId,origin)))
    return unavailable('请先将参照和去氢记录关联到同一项目母体的对应步骤，才能在三维图中定位。')
  const terms = absolute ? [hydrogen,parent] : [reference]
  const inputs = terms.map(r=>evidence(r,column.fields))
  if (inputs.includes(null)) return unavailable('参照缺少可核验的'+column.label+'原始行。')
  const {atoms,bonds} = origin.mol
  const index = new Map(atoms.map((atom,i)=>[atom.id,i]))
  const sites = [], issues = []
  const owners = new Map()
  for (const {record,thermo,state} of rows) {
    if (!thermo || state !== 'eligible') continue
    if (!matches(record,byId,origin)) {
      issues.push(record.branch+' 未核实母体与位点')
      continue
    }
    const value = thermo[absolute ? column.key : column.relative]
    if (!Number.isFinite(value)) {
      const reason = absolute ? thermo.absoluteReason : thermo.relativeReason
      issues.push(record.branch+' '+(reason || thermo.zpeReason || '缺少能量'))
      continue
    }
    const sources = evidence(record,column.fields)
    if (!sources) {
      issues.push(record.branch+' 缺少可核验的原始行')
      continue
    }
    if (absolute || record !== reference) sources.push(...inputs.flat())
    const donor = index.get(record.site.o), hydrogen = index.get(record.site.h)
    if (owners.has(hydrogen)) {
      owners.set(hydrogen,null)
      issues.push('同一供氢位点对应多份记录，请只选一份。')
      continue
    }
    owners.set(hydrogen,{record,donor,hydrogen,value,sources})
  }
  for (const site of owners.values()) if (site) sites.push(site)
  const reason = [...new Set(issues)].join(' · ')
  if (!sites.length) return unavailable(reason || '没有可映射的位点。')
  const values = sites.map(s=>s.value)
  const limit = Math.max(...values.map(Math.abs))
  const low = absolute ? Math.min(...values) : -limit
  const high = absolute ? Math.max(...values) : limit
  const colors = atoms.map(a=>a.element==='H' ? '#e4e8ee' : '#a9b1bb')
  for (const {hydrogen,value} of sites)
    colors[hydrogen] = color(high===low ? .5 : (value-low)/(high-low))
  return {sites,colors,atoms,bonds:bonds.map(b=>[index.get(b.a),index.get(b.b)]),
    origin,low,high,reason,column}
}
