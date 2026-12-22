import { compareRecords } from './results.mjs'

// 参照绑定到具体记录。换用同名分支的另一份尝试时不自动迁移。
export function selectReference(records, id) {
  if (id && !compareRecords(records).rows.some(r => r.record.id === id && r.thermo)) {
    throw new Error('该记录尚未通过位点核验，不能用作参照。')
  }
  return records.map(record => {
    if (record.id === id) return { ...record, thermoReference:true }
    if (!record.thermoReference) return record
    const next = { ...record }
    delete next.thermoReference
    return next
  })
}

function tag(name,cls,...content) {
  const el = document.createElement(name)
  el.className = cls
  el.append(...content)
  return el
}

function action(text, onClick, cls='r-link') {
  const el = tag('button',cls,text)
  el.type='button'
  el.onclick=onClick
  return el
}

const columns = [
  ['电子能 Dₑ','de','relativeDe','electronic'],
  ['零点修正后 D₀','d0','relativeD0','zpe'],
  ['解离焓 ΔH','dh','relativeDh','enthalpy'],
]

function thermalTable(rows, absolute, select) {
  const body = tag('tbody','')
  const head = tag('tr','',...['位点',...columns.map(c=>c[0]),'缺项或限制'].map(t=>tag('th','',t)))
  const table = tag('table','',tag('thead','',head),body)
  table.setAttribute('aria-label','多位点热化学对照')
  for (const {record, thermo} of rows) {
    const branch = action(record.branch,()=>select(record))
    branch.title = record.label
    const row = tag('tr','',tag('td','',branch))
    for (const [label, absoluteKey, relativeKey, evidence] of columns) {
      const value = thermo[absolute ? absoluteKey : relativeKey]
      const cell = tag('td','r-energy')
      if (Number.isFinite(value)) {
        const detail = action(value.toFixed(3),()=>select(record,evidence))
        detail.title = record.label + ' · 查看' + label + '的原始依据'
        cell.append(detail)
      } else cell.append('—')
      row.append(cell)
    }
    const reasons = [absolute ? thermo.absoluteReason : thermo.relativeReason,thermo.zpeReason].filter(Boolean)
    row.append(tag('td','r-note',[...new Set(reasons)].join(' · ') || '—'))
    body.append(row)
  }
  return tag('div','r-thermo-scroll',table)
}

export function renderThermo(comparison, state, select, changeReference) {
  const {reference,parent,hydrogen,rows,referenceReason} = comparison
  const sites = rows.filter(row=>row.thermo)
  const explicit = rows.filter(row=>row.record.thermoReference)
  const selectedId = explicit[0]?.record.id || ''
  const title = tag('summary','', '多位点热化学对照',tag('span','r-hint',
    sites.length + ' 个已选位点 · kJ/mol'))
  const panel = tag('details','r-thermo',title)
  panel.open = state.thermoOpen ?? (sites.length > 2 || !!selectedId)
  panel.ontoggle = () => { if (panel.isConnected) state.thermoOpen = panel.open }
  const selector = tag('select','')
  selector.setAttribute('aria-label','多位点参照')
  selector.add(new Option('自动' + (!selectedId && reference ? ' · ' + reference.branch : ''),''))
  for (const {record} of sites) selector.add(new Option(record.branch+' · '+record.label, record.id))
  if (selectedId && !sites.some(row=>row.record.id === selectedId)) {
    const option = new Option('参照失效 · ' + explicit[0].record.label,selectedId)
    option.disabled=true
    selector.add(option)
  }
  selector.value=selectedId
  selector.onchange=()=>{
    const next=selector.value
    selector.value=selectedId
    state.thermoOpen=true
    changeReference(next)
  }
  const relative=action('相对值',()=>showValues(false),'')
  const absolute=action('绝对值',()=>showValues(true),'')
  const render=tag('div','r-thermo-values')
  const toggle=tag('div','r-mode',relative,absolute)
  const policy=tag('p','r-hint',
    '本项目对普通极小值采用保守筛查。出现至少两个虚频、单个虚频 ≤ −30 cm⁻¹，或湮灭前后任一 ⟨S²⟩ 与 S(S+1) 的偏差超过 0.1 和理论值 10% 中较大者，均不纳入位点对照。轻微偏差仍需复核。中性 H· 只有一个电子，无振动模式，可省略独立稳定性检查，仍需同口径热化学和自旋证据。')
  policy.hidden=true
  const help=action('筛查条件',()=>{
    policy.hidden=!policy.hidden
    help.setAttribute('aria-expanded',String(!policy.hidden))
  })
  help.setAttribute('aria-expanded','false')
  panel.append(tag('div','r-line',tag('label','','参照',selector),toggle,help),policy,render)
  if (!sites.length) {
    render.append(tag('p','r-hint','先核验并选用分支。可指定 A、B，也可在“其他分支”填写位点名称。'))
  }
  function showValues(useAbsolute) {
    state.absolute=useAbsolute
    absolute.setAttribute('aria-pressed',String(useAbsolute))
    relative.setAttribute('aria-pressed',String(!useAbsolute))
    if (!sites.length) return
    const info=tag('p','r-hint')
    const term=(record,label)=>record ? action(label+' · '+record.label,()=>select(record,'enthalpy')) : '缺少'+label
    if (useAbsolute) {
      info.append('各位点自由基 + ',term(hydrogen,'H·'),' − ',term(parent,'母体'))
    } else if (reference) {
      info.append('各位点减去 ',term(reference,reference.branch),'。共同母体和 H· 项相消。')
    } else {
      info.append(referenceReason || '参照不可用，请重新选择。')
    }
    render.replaceChildren(info,thermalTable(sites,useAbsolute,select))
  }
  showValues(Boolean(state.absolute))
  return panel
}
