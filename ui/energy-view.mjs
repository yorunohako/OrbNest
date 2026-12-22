import { HARTREE_TO_KJ_MOL, parseLog, sourceLabel, consistentMethod, vibrationCount, spinContaminationIssue } from './results.mjs'
import { ELEMENTS } from './molecule.mjs'
import { supportsStable, routeWords } from './gjf.mjs'

const quantities = { freeEnergy:'吉布斯自由能 G', enthalpy:'焓 H', zpe:'电子能 + 零点能', electronic:'电子能 E' }
const units = { 'kJ/mol':HARTREE_TO_KJ_MOL, 'kcal/mol':HARTREE_TO_KJ_MOL / 4.184, Eh:1 }
const roles = { reaction:{r:'反应物',t:'过渡态',p:'产物'}, binding:{r:'分离单体',p:'复合物'} }
const key = s => s.toUpperCase().replace(/\s/g,'')
const sourceKey = record => record.source.replaceAll('\\','/').toLowerCase()
const thermal = quantity => ['enthalpy','freeEnergy'].includes(quantity)
const energy = (record,quantity) => quantity === 'zpe'
  ? (Number.isFinite(record.zpe) && Number.isFinite(record.electronic) ? record.electronic + record.zpe : null)
  : record[quantity]
const signed = (value,unit) => {
  const s = value.toFixed(unit === 'Eh' ? 7 : 2)
  return Number(s) > 0 ? '+' + s : Number(s) === 0 ? s.replace('-','') : s
}

function evidence(r,quantity) {
  const fields = quantity === 'zpe' ? ['electronic','zpe'] : [quantity]
  return fields.map(name => r.evidence[name]?.line ?? '—').join(' + ')
}

function modelIssue(r) {
  if (r.kind !== 'calculation' || /\b(?:Stable|IRC|Scan|ONIOM|CIS|EOMCCSD|TD|TDA|BOMD|ADMP)\b/i.test(r.route))
    return '不支持稳定性、路径、分层或激发态日志'
  if (/\bCounterpoise\b/i.test(r.route)) return 'Counterpoise 日志请在「相互作用」中核对 BSSE'
  if (!r.method || !supportsStable(r.method) || !consistentMethod(r)) return '缺少可核对的 HF 或 DFT 方法与 SCF 能量'
  if (!r.basis || /^(?:Gen|GenECP|ChkBasis)$/i.test(r.basis)) return '无法核对基组或赝势'
  if (r.unit !== 'Hartree' || !Number.isFinite(r.electronic)) return '缺少 Hartree 电子能'
  let words
  try { words = routeWords(r.route.replace(/^#[pnt]?\s*/i,'')) }
  catch { return '无法核对计算关键词' }
  const pair = words.find(word => word.includes('/'))
  if (!pair || key(pair) !== key(r.method + '/' + r.basis)) return '方法或基组与日志关键词不一致'
  const solvent = words.filter(word => /^SCRF\b/i.test(word))
  if (!r.phase || (solvent.length && (solvent.length !== 1 || key(solvent[0]) !== key(r.phase))) ||
      /\b(?:Check|Read|Generic)\b/i.test(r.phase)) return '无法核对相态或自定义溶剂'
  if (words.some(w => /^(?:EmpiricalDispersion|EmpDisp)\b/i.test(w) && !r.dispersion)) return '无法核对色散设置'
  if (/\b(?:ReadIsotopes?|Scale\s*=|FreqScale\s*=|ReadFC|ReadHarmonic|ReadAnharm|Anharmonic|Pseudo|IOp)\b/i.test(r.route))
    return '不支持外部力常数、自定义同位素、缩放、非谐或特殊模型参数'
  return ''
}

function inspect(r,quantity,tsGroup,fail,warn) {
  if (!r.available || !r.source) return fail('日志来源缺失')
  if (r.status !== 'normal' || r.stopped) return fail(r.stopped ? '优化停止' : '计算未正常结束')
  if (r.linkIssue || r.stepIssue) return fail(r.linkIssue || r.stepIssue)
  if (r.stability === 'unstable') return fail('波函数不稳定')
  const issue = modelIssue(r)
  if (issue) return fail(issue)
  if (!Number.isFinite(energy(r,quantity))) fail('缺少' + quantities[quantity])
  if (!r.geometry.length) return fail('未读到可核对的坐标')
  if (!Number.isInteger(r.charge) || !Number.isInteger(r.multiplicity) || r.multiplicity < 1) fail('缺少电荷或多重度')
  const electrons = r.geometry.reduce((sum,[z]) => sum + z, -r.charge)
  if (electrons < r.multiplicity - 1 || (electrons - r.multiplicity + 1) % 2) fail('电荷与多重度不相容')
  if (thermal(quantity) && !(r.temperature > 0 && r.pressure > 0)) fail('缺少温度或压力')
  const count = vibrationCount(r.geometry)
  if (count && !r.optimized) {
    if (/\bOpt(?:imization)?\b/i.test(r.route)) fail('未确认优化收敛')
    else warn('缺少本次优化收敛证据')
  }
  if (r.invalidFrequencies || count !== r.frequencies.length) {
    if (!tsGroup && quantity === 'electronic' && !r.frequencies.length && !r.invalidFrequencies && !/\bFreq\b/i.test(r.route))
      warn('无频率证据，仅比较电子能，无法确认极小点')
    else fail('振动频率缺失或数量与自由度不符')
  }
  if (!tsGroup && r.imaginary.length) fail('极小点存在虚频')
  const spinIssue = spinContaminationIssue(r)
  if (spinIssue) fail(spinIssue)
  if ((r.multiplicity > 1 || /^U/i.test(r.scfMethod)) && (r.spinAfter === null || r.spinBefore === null))
    warn('缺少自旋证据')
  if (r.phase !== 'gas') warn('溶剂模型需复核，未做溶液标准态换算')
}

function formula(atoms) {
  return [...atoms].sort(([a],[b]) => a-b).map(([z,n]) => ELEMENTS[z] + (n === 1 ? '' : n)).join('')
}

// 每一组是一个完整状态。计量数只在这里应用一次，图、读数和导出共享结果。
export function profile(groups, { mode='reaction', quantity='freeEnergy', unit='kJ/mol' } = {}) {
  if (!Object.hasOwn(roles,mode) || !Object.hasOwn(quantities,quantity) || !Object.hasOwn(units,unit))
    throw new Error('请选择能量类型、比较方式和单位')
  const issues = new Set(), warnings = new Set(), points = []
  let first
  for (const [role,label] of Object.entries(roles[mode])) {
    const terms = groups[role] ?? []
    if (!terms.length && role === 't') continue
    if (!terms.length) issues.add('请选择' + label + '日志')
    const atoms = new Map(), sources = new Map()
    let sum = 0, count = 0, charge = 0, imaginary = 0
    for (const {record:r,n} of terms) {
      if (!r) { issues.add('请选择' + label + '日志'); continue }
      const fail = reason => issues.add(label + ' · ' + r.label + ' · ' + reason)
      if (!Number.isSafeInteger(n) || n <= 0) { fail('计量数须为正整数'); continue }
      if (sources.has(sourceKey(r))) fail('同一组内重复选用日志，请改用计量数')
      sources.set(sourceKey(r),n)
      inspect(r,quantity,role === 't',fail,reason => warnings.add(r.label + ' · ' + reason))
      first ??= r
      for (const [k,title] of Object.entries({method:'方法',basis:'基组',dispersion:'色散',phase:'相态或溶剂'}))
        if (key(r[k]) !== key(first[k])) fail(title + '不一致')
      if (thermal(quantity)) {
        if (r.temperature !== first.temperature) fail('温度不一致')
        if (r.pressure !== first.pressure) fail('压力不一致')
      } else if (r.temperature !== first.temperature || r.pressure !== first.pressure) {
        warnings.add('温度或压力信息不一致，当前差值不含热修正。')
      }
      for (const [z] of r.geometry) atoms.set(z,(atoms.get(z) ?? 0) + n)
      charge += n * r.charge
      count += n
      imaginary += n * r.imaginary.length
      sum += n * energy(r,quantity)
    }
    if (!Number.isSafeInteger(charge) || !Number.isSafeInteger(count) || !Number.isFinite(sum * units[unit]) ||
        [...atoms.values()].some(v => !Number.isSafeInteger(v))) issues.add(label + '计量或能量超出可计算范围')
    if (role === 't' && imaginary !== 1) issues.add('过渡态组必须恰有一个虚频，计量数参与计数')
    if (mode === 'binding' && (role === 'r' ? count < 2 : count !== 1)) issues.add('结合能需要至少两个单体和一个复合物')
    const point = { role, label, terms, formula:formula(atoms), charge, sum }
    if (role !== 'r' && terms.length && points[0].terms.length) {
      if (point.formula !== points[0].formula) issues.add(label + '与' + points[0].label + '原子组成不守恒')
      if (charge !== points[0].charge) issues.add(label + '与' + points[0].label + '总电荷不守恒')
      if (terms.length === points[0].terms.length &&
          points[0].terms.every(({record,n}) => record && sources.get(sourceKey(record)) === n))
        issues.add(label + '与' + points[0].label + '使用相同日志和计量数')
    }
    points.push(point)
  }
  const ts = points.find(p => p.role === 't')
  if (ts) warnings.add('一个虚频不能确认过渡态。请检查虚频方向、IRC 双向路径和端点归属。')
  if (mode === 'binding') warnings.add('结合能为复合物减去分离单体之和，未校正 BSSE。')
  warnings.add('请核对自旋耦合、波函数稳定性、构象与标准态。本页不自动验收。')
  const result = { mode, quantity, unit, points, issues:[...issues], warnings:[...warnings],
    reaction:null, forward:null, reverse:null }
  if (issues.size) return result
  const scale = units[unit]
  for (const point of points) point.relative = (point.sum - points[0].sum) * scale
  result.reaction = points.at(-1).relative
  if (ts) {
    result.forward = ts.relative
    result.reverse = (ts.sum - points.at(-1).sum) * scale
    if (result.forward < 0 || result.reverse < 0) result.warnings.push('出现负能垒，请复核参考态、计算条件与路径。')
  }
  return result
}

function metrics(result) {
  const rows = [[result.mode === 'binding' ? '结合能' : '反应能',result.reaction]]
  if (result.forward !== null) rows.push(['正向能垒',result.forward],['逆向能垒',result.reverse])
  return rows
}

function csvCell(value) {
  let s = String(value ?? '')
  if (typeof value === 'string' && /^\s*[=+\-@]/.test(s)) s = "'" + s
  return '"' + s.replaceAll('"','""') + '"'
}

export function energyCsv(result) {
  if (result.issues.length) throw new Error('请先处理日志核对项')
  const {quantity,unit,points} = result
  const rows = [['能量类型',quantities[quantity]],['差值','数值','单位'],
    ...metrics(result).map(([label,value]) => [label,value,unit]),[],
    ['状态','组成','总电荷','总能量 / Eh','相对能 / ' + unit],
    ...points.map(p => [p.label,p.formula,p.charge,p.sum,p.relative]),[],
    ['状态','日志','计量数','单份能量 / Eh','能量行号','方法','基组','色散','相态','电荷','多重度','温度 / K','压力 / atm','频率数','虚频 / cm⁻¹','终止行号']]
  for (const p of points) for (const {record:r,n} of p.terms) {
    rows.push([p.label,r.label,n,energy(r,quantity),evidence(r,quantity),r.method,r.basis,r.dispersion,
      r.phase,r.charge,r.multiplicity,r.temperature,r.pressure,r.frequencies.length,r.imaginary[0],r.evidence.status.line])
  }
  rows.push([], ...result.warnings.map(w => ['待核对',w]))
  return '\uFEFF' + rows.map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n'
}

function drawProfile(canvas,result) {
  const {points,quantity,unit} = result
  const w = Math.max(500,canvas.clientWidth), h = 202
  canvas.width = w * 2
  canvas.height = h * 2
  const g = canvas.getContext('2d')
  g.scale(2,2)
  g.fillStyle = 'white'
  g.fillRect(0,0,w,h)
  const label = (value,x,y,size=12,color='#676a70',align='center') => {
    g.textAlign = align
    g.font = `${size}px "Segoe UI","Microsoft YaHei",sans-serif`
    g.fillStyle = color
    g.fillText(value,x,y)
  }
  const line = (x1,y1,x2,y2,color,thick,dash=[]) => {
    g.beginPath()
    g.strokeStyle = color
    g.lineWidth = thick
    g.setLineDash(dash)
    g.moveTo(x1,y1)
    g.lineTo(x2,y2)
    g.stroke()
  }
  const values = points.map(p => p.relative)
  const lo = Math.min(...values), hi = Math.max(...values)
  const step = w / points.length, half = Math.min(62,step * .23)
  const y = value => hi === lo ? 98 : 55 + 89 * (hi - value) / (hi - lo)
  const reference = points[0].terms[0].record
  const state = thermal(quantity) ? `  ·  ${reference.temperature} K，${reference.pressure} atm` : ''
  label(quantities[quantity] + '  ·  ' + unit + state,14,19,12,'#474a50','left')
  label('相对能级  ·  路径待核对',w-14,19,12,'#777b81','right')
  line(14,y(0),w-14,y(0),'#d9dde0',1,[3,4])
  for (const [i,p] of points.entries()) {
    const x = (i + .5) * step, height = y(p.relative)
    const color = p.role === 't' ? '#98643f' : '#263c50'
    if (i) line(x-step+half,y(points[i-1].relative),x-half,height,'#a2a8af',1.3,[5,4])
    line(x-half,height,x+half,height,color,3)
    label(signed(p.relative,unit),x,height-9,14,color)
    label(p.label,x,177,13,'#22252a')
    label(p.formula + '  ·  ' + p.charge + ' e',x,194)
  }
}

function node(tag,text,className) {
  const elem = document.createElement(tag)
  if (text != null) elem.textContent = text
  if (className) elem.className = className
  return elem
}

function action(text,title,click) {
  const button = node('button',text)
  button.type = 'button'
  button.title = title
  button.setAttribute('aria-label',title)
  button.onclick = click
  return button
}

function evidenceRow(term,label,quantity) {
  const {record:r,n} = term
  const details = node('details')
  const e = energy(r,quantity)
  const summary = node('summary')
  const name = node('span',label + '  ·  ' + n + ' × ' + r.label)
  name.title = r.label
  summary.append(name,node('span',Number.isFinite(e) ? e.toFixed(9) + ' Eh' : '缺少能量'))
  details.append(summary)
  const state = { normal:'正常结束', error:'错误终止', interrupted:'未正常结束' }[r.status]
  const freq = r.imaginary.length ? '虚频 ' + r.imaginary.join('、') + ' cm⁻¹' : '虚频 0'
  const info = [
    [r.method || '未知方法',r.basis || '未知基组',r.dispersion,r.phase === 'gas' ? '气相' : r.phase].filter(Boolean).join(' / '),
    '电荷 ' + (r.charge ?? '—') + '，多重度 ' + (r.multiplicity ?? '—'),
    (r.temperature ?? '—') + ' K，' + (r.pressure ?? '—') + ' atm',
    r.frequencies.length ? r.frequencies.length + ' 个频率，' + freq : '无振动频率',
    state + ' L' + (r.evidence.status?.line ?? '—'),
  ]
  details.append(node('p',info.join('  ·  ')))
  const keys = quantity === 'zpe' ? ['electronic','zpe'] : [quantity]
  const lines = ['route', ...keys,'minimumFrequency','temperature','spinBefore','status']
    .map(k => r.evidence[k]).filter(Boolean).sort((a,b) => a.line-b.line)
  details.append(node('pre',lines.map(s => 'L' + s.line + '  ' + s.text.trim()).join('\n')))
  return details
}

export function mount(el,ctx) {
  const files = (ctx.files ?? []).filter(f => f?.path && typeof f.text === 'string')
  if (ctx.file?.path && typeof ctx.file.text === 'string' && !files.some(f => f.path === ctx.file.path)) files.unshift(ctx.file)
  const root = node('section',null,'energy-profile')
  el.replaceChildren(root)
  root.innerHTML = `
    <div class="ep-tools">
      <h3>能量剖面</h3>
      <select name="energyMode" aria-label="比较方式"><option value="reaction">反应能</option><option value="binding">结合能</option></select>
      <select name="energyQuantity" aria-label="能量口径"></select>
      <select name="energyUnit" aria-label="能量单位"></select>
      <div class="ep-actions"><button data-energy-csv>导出 CSV</button><button data-energy-image>保存图像</button></div>
    </div>
    <p class="ep-intro"></p>
    <div class="ep-groups"></div>
    <div class="ep-status" role="status"></div>
    <div class="ep-results">
      <div class="ep-metrics"></div>
      <canvas aria-label="相对能级图" role="img"></canvas>
      <div class="ep-warnings"></div>
    </div>
    <div class="ep-sources"></div>`
  const $ = s => root.querySelector(s)
  const mode = $('[name=energyMode]'), quantity = $('[name=energyQuantity]'), unit = $('[name=energyUnit]')
  const csv = $('[data-energy-csv]'), image = $('[data-energy-image]'), canvas = $('canvas')
  for (const [id,label] of Object.entries(quantities)) quantity.add(new Option(label,id))
  for (const u of Object.keys(units)) unit.add(new Option(u,u))

  // 只解析已选的日志。调整系数或切换能量口径时沿用本批的原始证据。
  function entry(index=-1) {
    const file = files[index]
    return { index, n:1, record:file ? parseLog(file.text,file.path) : null }
  }
  const groups = { r:[entry(files.findIndex(f => f.path === ctx.file?.path))], t:[], p:[entry()] }
  let result
  function refresh() {
    result = profile(groups,{mode:mode.value,quantity:quantity.value,unit:unit.value})
    const valid = !result.issues.length
    csv.disabled = image.disabled = $('.ep-results').hidden = !valid
    $('.ep-status').replaceChildren(...result.issues.map(issue => node('p',issue)))
    const sources = $('.ep-sources')
    sources.replaceChildren()
    for (const p of result.points) for (const term of p.terms) {
      if (term.record) sources.append(evidenceRow(term,p.label,quantity.value))
    }
    if (sources.childElementCount) sources.prepend(node('h4','日志证据 · 单份能量，展开查看行号'))
    if (!valid) return
    const values = metrics(result)
    $('.ep-metrics').replaceChildren(...values.map(([label,value]) => {
      const cell = node('div')
      cell.append(node('span',label),node('strong',signed(value,result.unit)),node('small',result.unit))
      return cell
    }))
    $('.ep-warnings').replaceChildren(...result.warnings.map(text => node('p',text)))
    drawProfile(canvas,result)
  }

  function renderGroups() {
    const binding = mode.value === 'binding'
    $('.ep-intro').textContent = !files.length ? '请先导入日志。可在同一组内添加多种物种并指定正整数计量数。' :
      binding ? '结合能 = 复合物 − 分离单体之和。单体可设置计量数，Counterpoise 校正请使用「相互作用」。' :
      '反应能 = 产物 − 反应物。每项右侧为计量数，可添加分离物种。选填过渡态可计算正逆能垒。'
    const grid = $('.ep-groups')
    grid.replaceChildren()
    for (const [role,label] of Object.entries(roles[mode.value])) {
      const terms = groups[role]
      const box = node('div',null,'ep-group')
      box.dataset.energyRole = role
      const head = node('div',null,'ep-group-head')
      head.append(node('strong',label))
      const fixed = binding && role === 'p'
      if (!fixed) {
        head.append(action('＋ 添加','添加' + label,() => {
          terms.push(entry())
          renderGroups()
          boxFor(role).querySelector('.ep-term:last-child select').focus()
        }))
      }
      box.append(head)
      if (!terms.length) box.append(node('small','可选 · 需一个虚频'))
      for (const [i,term] of terms.entries()) {
        const row = node('div',null,'ep-term')
        const file = node('select')
        file.setAttribute('aria-label',label + (i+1) + '日志')
        file.add(new Option('选择日志','-1'))
        for (const [idx,f] of files.entries()) file.add(new Option((idx+1) + ' · ' + sourceLabel(f.path),String(idx)))
        file.value = term.index
        file.title = term.record?.label ?? '选择日志'
        file.onchange = () => {
          const next = entry(Number(file.value))
          term.index = next.index
          term.record = next.record
          file.title = next.record?.label ?? '选择日志'
          refresh()
        }
        const n = node('input')
        n.type = 'number'
        n.min = '1'
        n.step = '1'
        n.value = Number.isNaN(term.n) ? '' : term.n
        n.setAttribute('aria-label',label + (i+1) + '计量数')
        n.oninput = () => { term.n = n.valueAsNumber; refresh() }
        row.append(file,n)
        if (terms.length > 1 || role === 't') {
          row.append(action('×','移除' + label + (i+1),() => { terms.splice(i,1); renderGroups() }))
        }
        box.append(row)
      }
      grid.append(box)
    }
    refresh()
  }

  const boxFor = role => $('[data-energy-role=' + role + ']')
  mode.onchange = renderGroups
  quantity.onchange = unit.onchange = refresh
  csv.onclick = async () => {
    try { await ctx.exportText('energy-profile.csv',energyCsv(result)) }
    catch (error) { ctx.notify(error.message) }
  }
  image.onclick = async () => {
    try { await ctx.saveImage('energy-profile.png',canvas) }
    catch (error) { ctx.notify(error.message) }
  }
  renderGroups()
  const observer = new ResizeObserver(() => { if (!result.issues.length) drawProfile(canvas,result) })
  observer.observe(root)
  return () => observer.disconnect()
}
