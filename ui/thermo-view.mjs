import { compareRecords, evidenceLabels } from './results.mjs'
import { buildSiteMap, siteMetrics } from './site-map.mjs'
import { moleculeView } from './research-molecule.mjs'
import { atomLabels } from './molecule.mjs'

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

function thermalTable(rows, absolute, select) {
  const body = tag('tbody','')
  const head = tag('tr','',...['位点',...siteMetrics.map(c=>c.label),'缺项或限制'].map(t=>tag('th','',t)))
  const table = tag('table','',tag('thead','',head),body)
  table.setAttribute('aria-label','多位点热化学对照')
  for (const {record, thermo} of rows) {
    const branch = action(record.branch,()=>select(record))
    branch.title = record.label
    const row = tag('tr','',tag('td','',branch))
    for (const {label,key,relative,fields} of siteMetrics) {
      const value = thermo[absolute ? key : relative]
      const cell = tag('td','r-energy')
      if (Number.isFinite(value)) {
        const detail = action(value.toFixed(3),()=>select(record,fields.at(-1),key))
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

// 切换项目、参照或图层时，结果页会整体替换节点。同步释放旧画布与尺寸监听。
if (globalThis.customElements && !customElements.get('orbnest-site-canvas')) {
  customElements.define('orbnest-site-canvas',class extends HTMLElement {
    disconnectedCallback() { this.view?.destroy() }
  })
}

function siteFigure(comparison,state,select,ctx) {
  const map = buildSiteMap(comparison,ctx.steps,{absolute:state.absolute,metric:state.siteMetric})
  if (!map.sites.length) return tag('p','r-hint','三维位点图 · '+map.reason)
  const {atoms,bonds,colors,sites,origin,low,high,column} = map
  const host = tag('orbnest-site-canvas','r-site-canvas')
  const scale = tag('i','')
  if (low === high) scale.style.background = colors[sites[0].hydrogen]
  const legend = tag('div','r-site-scale',low.toFixed(3),scale,high.toFixed(3)+' kJ/mol')
  const options = tag('select','')
  options.setAttribute('aria-label','定位供氢位点')
  const prompt = new Option('选择可用位点','')
  prompt.disabled = true
  options.add(prompt)
  const names = atomLabels(origin.mol)
  for (const {record} of sites) {
    const label = names.get(record.site.o)+'–'+names.get(record.site.h)
    options.add(new Option(record.branch+' · '+label,record.id))
  }
  const detail = tag('div','r-site-value')
  detail.setAttribute('aria-live','polite')
  const links = tag('div','r-site-links')
  const explanation = tag('div','r-hint',origin.name+' · 母体草稿坐标。颜色仅标在有核验值的氢原子上。')
  const aside = tag('div','r-site-info',explanation,tag('label','','位点',options),detail,links)
  if (map.reason) aside.append(tag('div','r-hint','未着色 · '+map.reason))
  const figure = tag('div','r-site-map',tag('div','r-site-structure',host,legend),aside)
  function mark(site) {
    state.siteId = options.value = site?.record.id || ''
    links.replaceChildren()
    detail.textContent = '当前选择没有可映射的数值，请选择已着色的位点。'
    const labels = atoms.map(()=>''), highlights = []
    if (site) {
      const {record,value,hydrogen,donor,sources} = site
      labels[hydrogen] = names.get(record.site.h)
      labels[donor] = names.get(record.site.o)
      highlights.push(hydrogen,donor)
      const basis = state.absolute ? '自由基 + H· − 母体' : '相对 '+comparison.reference.branch
      detail.textContent = column.label+'　'+value.toFixed(3)+' kJ/mol · '+basis
      for (const source of sources) {
        const r = source.record
        const link = action(r.branch+' · '+r.label+' · '+evidenceLabels[source.key]+' · 第 '+source.line+' 行',
          ()=>select(r,source.key))
        link.title = source.text
        links.append(link)
      }
    }
    host.view?.update({labels,highlights})
  }
  options.onchange=()=>mark(sites.find(s=>s.record.id===options.value))
  const sameSource = ctx.cameraStepId === origin.id
  const local = state.siteCamera?.origin === origin.id ? state.siteCamera.camera : undefined
  try {
    host.view = moleculeView(host,{atoms,bonds,colors,camera:(sameSource ? ctx.camera : undefined) ?? local,
      onCamera(camera) {
        state.siteCamera = {origin:origin.id,camera}
        if (sameSource) {
          ctx.camera=camera
          ctx.onCamera?.(camera)
        }
      },
      onPick(index) { mark(sites.find(s=>s.hydrogen===index || s.donor===index)) }
    })
    mark(state.siteId == null ? sites[0] : sites.find(s=>s.record.id===state.siteId))
  } catch (error) {
    host.view?.destroy()
    return tag('p','r-warning','无法显示三维位点图 · '+error.message)
  }
  return figure
}

export function renderThermo(comparison, state, select, changeReference, ctx={}) {
  const scene = {...ctx}
  const {reference,parent,hydrogen,rows,referenceReason} = comparison
  const sites = rows.filter(row=>row.thermo)
  const explicit = rows.filter(row=>row.record.thermoReference)
  const selectedId = explicit[0]?.record.id || ''
  const title = tag('summary','', '多位点热化学对照',tag('span','r-hint',
    sites.length + ' 个已选位点 · kJ/mol'))
  const panel = tag('details','r-thermo',title)
  panel.open = state.thermoOpen ?? (sites.length > 2 || !!selectedId || sites.some(row=>row.record.site))
  panel.ontoggle = () => {
    if (!panel.isConnected) return
    state.thermoOpen = panel.open
    if (panel.open && !figure.childElementCount) showFigure()
    if (!panel.open) figure.replaceChildren()
  }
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
  if (!parent || !hydrogen) absolute.title=comparison.absoluteReason
  const metric=tag('select','')
  metric.setAttribute('aria-label','三维位点能量')
  for (const {label,key} of siteMetrics) metric.add(new Option(label,key))
  metric.value=state.siteMetric ?? 'dh'
  metric.onchange=()=>{ state.siteMetric=metric.value; showFigure() }
  const figure=tag('div','r-site-figure')
  function showFigure() {
    if (sites.length && panel.open) figure.replaceChildren(siteFigure(comparison,state,select,scene))
  }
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
  const controls = tag('div','r-line',tag('label','','参照',selector),toggle)
  if (sites.length) controls.append(tag('label','','三维着色',metric))
  controls.append(help)
  panel.append(controls,policy,render,figure)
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
    if (!useAbsolute && absolute.title) info.append('　绝对值不可用 · '+absolute.title)
    render.replaceChildren(info,thermalTable(sites,useAbsolute,(record,field,key)=>{
      state.siteId=record.id
      if (key) state.siteMetric=metric.value=key
      showFigure()
      select(record,field)
    }))
    showFigure()
  }
  showValues(Boolean(state.absolute))
  return panel
}
