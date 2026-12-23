import { ELEMENTS } from './molecule.mjs'
import { HARTREE_TO_KJ_MOL, parseLog, sourceLabel } from './results.mjs'
import { moleculeView } from './research-molecule.mjs'

const KJ_PER_KCAL = 4.184
const statusText = { normal:'正常结束', error:'异常结束', interrupted:'结束状态未确认' }
const fmt = (n, digits = 3) => Number.isFinite(n) ? n.toFixed(digits) : '—'
const lineNumber = n => n ? '第 ' + n + ' 行' : '—'
const atomLabel = (atoms,i) => atoms[i].element + (i + 1)
const metalOrder = 'Ca Mg Zn Fe Cu Mn Co Ni Na K Li Al Cd Sr Ba'.split(' ')

export function defaultCenter(atoms) {
  for (const element of metalOrder) {
    const index = atoms.findIndex(a => a.element === element)
    if (index >= 0) return index
  }
  return atoms.length ? 0 : -1
}

function validateAtoms(atoms) {
  if (!Array.isArray(atoms) || !atoms.length) throw new Error('没有可用坐标。')
  for (const [index,a] of atoms.entries()) {
    if (ELEMENTS.indexOf(a?.element) < 1 || ![a.x,a.y,a.z].every(Number.isFinite))
      throw new Error('第 ' + (index + 1) + ' 个原子的元素或坐标无效。')
  }
}

// Indices match moleculeView. User-facing labels always use the current 1-based atom order.
export function contactsWithin(atoms, center, elements, cutoff) {
  validateAtoms(atoms)
  if (!Number.isInteger(center) || !atoms[center]) throw new Error('请选择有效的中心原子。')
  if (!Number.isFinite(cutoff) || cutoff <= 0) throw new Error('距离上限须为正数，单位为 Å。')
  const filter = new Set(elements)
  const origin = atoms[center], rows = []
  for (const [index,a] of atoms.entries()) {
    if (index === center || filter.size && !filter.has(a.element)) continue
    const distance = Math.hypot(origin.x - a.x, origin.y - a.y, origin.z - a.z)
    if (distance <= cutoff) rows.push({ index, distance })
  }
  return rows.sort((a,b) => a.distance - b.distance || a.index - b.index)
}

export function logStructure(record) {
  const steps = record?.steps?.length ? record.steps : [record]
  const index = steps.findLastIndex(step => step?.geometry?.length)
  if (index < 0) return null
  const step = steps[index]
  const atoms = step.geometry.map(([z,x,y,zCoord]) => ({element:ELEMENTS[z], x, y, z:zCoord}))
  validateAtoms(atoms)
  return { atoms, step:index + 1, line:step.evidence?.geometry?.line, status:step.status }
}

const real = '[+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[DE][+-]?\\d+)?'
const absoluteValue = new RegExp('^(' + real + ')\\s*(?:a\\.u\\.?|hartree|Eh)?$','i')
const complexation = new RegExp('^(' + real + ')\\s*kcal/mol(?:e)?\\s*\\((raw|corrected)\\)$','i')
const cpMarker = /^\s*(Counterpoise\s+corrected\s+energy|BSSE\s+energy|sum\s+of\s+fragments|complexation\s+energy)\s*=\s*(.*?)\s*$/i
const cpLabels = { corrected:'CP 校正总能', bsse:'BSSE', fragments:'片段能量之和', rawKcal:'报告值（未校正）', correctedKcal:'报告值（已校正）' }

function cpResult(block) {
  const { corrected, bsse, fragments, issues } = block
  const missing = ['corrected','bsse','fragments'].filter(k => block[k] == null)
  if (missing.length) issues.push('缺少有效的' + missing.map(k => cpLabels[k]).join('、'))
  if (!issues.length) {
    const uncorrected = corrected - bsse
    const rawKj = (uncorrected - fragments) * HARTREE_TO_KJ_MOL
    const correctedKj = (corrected - fragments) * HARTREE_TO_KJ_MOL
    if (![uncorrected, rawKj, correctedKj].every(Number.isFinite)) issues.push('能量超出数值范围')
    for (const [key, calculated] of [['rawKcal',rawKj],['correctedKcal',correctedKj]]) {
      // G16 normally prints complexation energies to two decimal places in kcal/mole.
      if (block[key] != null && Math.abs(block[key] - calculated / KJ_PER_KCAL) > 0.0051)
        issues.push(cpLabels[key] + '与总能差不符')
    }
    if (!issues.length) Object.assign(block, { uncorrected, rawKj, correctedKj, bsseKj:bsse * HARTREE_TO_KJ_MOL })
  }
  if (block.status !== 'normal') issues.push(statusText[block.status])
  block.verified = !issues.length
  block.check = issues.join('、') || (block.rawKcal != null && block.correctedKcal != null ? '与日志报告值一致' : '依据总能差计算')
  return block
}

// A CP calculation ends with fragment SCF calculations. Never substitute SCF Done for the complex.
export function parseCounterpoise(text) {
  if (!/counterpoise\s+corrected\s+energy\s*=/i.test(text)) return null
  let block = null, reading = false, line = 0, count = 0
  for (const match of text.matchAll(/([^\r\n]*)(?:\r\n|\n|\r|$)/g)) {
    line++
    const value = match[1].trim()
    if (!value) continue
    const entry = value.match(cpMarker)
    if (entry && /^counterpoise/i.test(entry[1])) {
      // A later incomplete summary must never inherit any term from a previous one.
      block = { line, count:++count, status:'interrupted', issues:[], lines:{}, corrected:null, bsse:null,
        fragments:null, rawKcal:null, correctedKcal:null, uncorrected:null, rawKj:null, correctedKj:null, bsseKj:null }
      reading = true
    }
    if (!block) continue
    if (reading && entry) {
      const [,name,raw] = entry
      const isDelta = /^complexation/i.test(name)
      const number = raw.match(isDelta ? complexation : absoluteValue)
      if (!number) { block.issues.push(lineNumber(line) + '数值或单位无法识别'); continue }
      const key = isDelta ? number[2].toLowerCase() + 'Kcal' :
        /^bsse/i.test(name) ? 'bsse' : /^sum/i.test(name) ? 'fragments' : 'corrected'
      if (block.lines[key]) block.issues.push(cpLabels[key] + '重复')
      const n = Number(number[1].replace(/d/i,'E'))
      block.lines[key] = line
      if (Number.isFinite(n)) block[key] = n
      else block.issues.push(cpLabels[key] + '非有限数')
      continue
    }
    reading = false
    if (/^(?:--Link1--|Link1:|Entering Gaussian System\b|#|SCF Done:|Counterpoise corrected energy\b)/i.test(value)) {
      if (!block.followed) block.issues.push('汇总后还有其他步骤')
      block.followed = true
    }
    if (block.followed) continue
    if (/^Normal termination of Gaussian/i.test(value)) block.status = 'normal'
    else if (/^Error termination/i.test(value)) block.status = 'error'
  }
  return block && cpResult(block)
}

function csvCell(value) {
  if (value == null) return ''
  if (typeof value === 'number') return String(value)
  let s = String(value)
  if (/^[\s\0-\x1f]*[=+@-]|^[\t\r\n]/.test(s)) s = "'" + s
  return '"' + s.replaceAll('"','""') + '"'
}
function csv(rows) {
  return '\ufeff' + rows.map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n'
}

export function contactsCSV({source, atoms, center, elements, cutoff, rows, line, step, status}) {
  const columns = ['来源','结构步骤','坐标起始行','结束状态','中心序号','中心元素','中心 X Å','中心 Y Å','中心 Z Å',
    '近邻元素筛选','距离上限 Å','范围内数量','近邻序号','近邻元素','近邻 X Å','近邻 Y Å','近邻 Z Å','距离 Å']
  const a = atoms[center]
  const common = [source,step,line,statusText[status],center + 1,a.element,a.x,a.y,a.z,
    [...elements].join(' ') || '全部',cutoff,rows.length]
  return csv([columns,...(rows.length ? rows.map(({index,distance}) => {
    const b = atoms[index]
    return [...common,index + 1,b.element,b.x,b.y,b.z,distance]
  }) : [[...common,null,null,null,null,null,null]])])
}

export function counterpoiseCSV(entries) {
  return csv([['来源','汇总序号','汇总起始行','结束状态','核对结果','校正总能 Hartree','BSSE Hartree','片段能之和 Hartree',
    '未校正总能 Hartree','日志未校正 kcal/mol','日志已校正 kcal/mol','未校正相互作用能 kJ/mol','BSSE kJ/mol','校正相互作用能 kJ/mol',
    'Hartree 换算 kJ/mol','kcal 换算 kJ'],
  ...entries.map(({source,cp}) => [source,cp.count,cp.line,statusText[cp.status],cp.check,
    cp.corrected,cp.bsse,cp.fragments,cp.verified ? cp.uncorrected : null,cp.rawKcal,cp.correctedKcal,
    cp.verified ? cp.rawKj : null,cp.verified ? cp.bsseKj : null,cp.verified ? cp.correctedKj : null,HARTREE_TO_KJ_MOL,KJ_PER_KCAL])])
}

function node(tag, text, className) {
  const element = document.createElement(tag)
  if (text !== undefined) element.textContent = text
  if (className) element.className = className
  return element
}

function option(label,value) {
  const item = node('option',label)
  item.value = value
  return item
}

function button(text, action, className) {
  const control = node('button',text,className)
  control.type = 'button'
  control.addEventListener('click',action)
  return control
}

function table(headings, rows) {
  const grid = node('table')
  const head = grid.createTHead().insertRow()
  for (const title of headings) head.append(node('th',title))
  const body = grid.createTBody()
  for (const values of rows) {
    const tr = body.insertRow()
    for (const value of values) tr.insertCell().textContent = value
  }
  const wrap = node('div',undefined,'iv-grid')
  wrap.append(grid)
  return wrap
}

function cpSummary(target, entry, download) {
  target.replaceChildren()
  const title = node('div',undefined,'iv-row')
  title.append(node('h3','Counterpoise 与 BSSE'))
  target.append(title)
  const cp = entry?.cp
  if (!cp) {
    target.append(node('p',entry ? '此日志未找到 Counterpoise 汇总。可在「专项设置」中准备片段与电荷。' :
      '选择含 Counterpoise 汇总的日志，可查看基组重叠误差和校正前后的相互作用能。'))
    return
  }
  title.append(node('small',entry.source + ' · 第 ' + cp.count + ' 次汇总 · ' + lineNumber(cp.line)),
    button('导出 CSV',() => download('counterpoise.csv',counterpoiseCSV([entry])),'outline'))
  if (cp.issues.length) target.append(node('p','待核对 · ' + cp.check + '。仅列日志数值。','iv-warning'))
  if (cp.verified) {
    target.append(node('p','复合物构型下的相互作用能 · ' + cp.check))
    const stats = node('div',undefined,'iv-energy')
    for (const [label,value] of [['未校正',cp.rawKj],['BSSE 修正量',cp.bsseKj],['校正后',cp.correctedKj]]) {
      const cell = node('div')
      cell.append(node('small',label),node('strong',fmt(value)),node('span','kJ/mol'))
      stats.append(cell)
    }
    target.append(stats)
  }
  const details = node('details')
  details.open = !cp.verified
  details.append(node('summary','核对原始数值与计算口径'))
  const rows = Object.keys(cpLabels).map(k => {
    const unit = k.endsWith('Kcal') ? 'kcal/mol' : 'Hartree'
    return [cpLabels[k], cp[k] == null ? '—' : String(cp[k]), unit, lineNumber(cp.lines[k])]
  })
  if (cp.verified) rows.push(['未校正总能',fmt(cp.uncorrected,12),'Hartree','校正总能 − BSSE'])
  details.append(table(['数据','数值','单位','来源'],rows),
    node('p','相互作用能 = 复合物总能 − 片段能量之和。未校正总能 = CP 校正总能 − BSSE。各片段使用复合物中的构型。'),
    node('p','1 Hartree = ' + HARTREE_TO_KJ_MOL + ' kJ/mol，1 kcal = 4.184 kJ。报告值按日志显示精度核对。'))
  target.append(details)
}

function bondPairs(mol) {
  if (!mol.bonds?.length && mol.bondsInferred !== false) return undefined
  const byId = new Map(mol.atoms.map((atom,i) => [atom.id,i]))
  return (mol.bonds ?? []).map(b => [byId.get(b.a),byId.get(b.b)])
}

export function mount(el,ctx) {
  const root = node('div',undefined,'iv-root')
  root.innerHTML = [
    '<div class="iv-row iv-source"><h3>近邻与配位距离</h3><select aria-label="结构来源" data-iv-source></select>',
    '<button class="outline" data-iv-image>保存图片</button><button class="outline" data-iv-export>导出距离 CSV</button></div>',
    '<p data-iv-origin></p>',
    '<div data-iv-geometry><div class="iv-controls">',
    '<label>中心原子<select data-iv-center></select></label><div class="iv-elements" role="group" aria-label="近邻元素"></div>',
    '<label>距离上限（Å）<input data-iv-cut type="number" min="0" step="0.1" value="3.0"></label></div>',
    '<div class="iv-body"><div class="iv-canvas"></div><div class="iv-neighbors">',
    '<div class="iv-row"><strong data-iv-count></strong><button type="button" data-iv-all>全部高亮</button></div>',
    '<div data-iv-list></div></div></div>',
    '<p data-iv-tip>点选原子可更换中心，点击清单行可单独高亮。虚线按当前直线距离筛选，未考虑周期镜像，不能单凭距离判定成键。</p></div>',
    '<div class="iv-cp"></div><div class="iv-batch"></div>',
    '<p>若要比较复合物与分别优化的单体，请在「能量剖面」中选择「结合能」。</p>',
  ].join('')
  el.replaceChildren(root)
  const $ = selector => root.querySelector(selector)
  const source = $('[data-iv-source]'), center = $('[data-iv-center]'), cutoff = $('[data-iv-cut]')
  const list = $('[data-iv-list]'), filter = $('.iv-elements'), count = $('[data-iv-count]')
  const geometry = $('[data-iv-geometry]'), origin = $('[data-iv-origin]'), all = $('[data-iv-all]')
  const save = $('[data-iv-image]'), download = $('[data-iv-export]')
  const files = [...(ctx.files ?? [])]
  if (ctx.file && !files.some(f => f.path === ctx.file.path)) files.unshift(ctx.file)
  const currentFile = ctx.file ?? files[0]
  const fileLabel = i => '日志 ' + (i + 1) + ' · ' + sourceLabel(files[i].path)
  const activeName = currentFile && fileLabel(files.findIndex(f => f.path === currentFile.path))
  if (currentFile) source.append(option('当前日志坐标','log'))
  if (ctx.mol?.atoms?.length) source.append(option('当前项目结构','project'))
  source.disabled = source.options.length < 2
  source.hidden = !source.options.length
  let view, data, focused = null, destroyed = false
  const elements = new Set()
  const report = async action => {
    try { await action() } catch (e) { ctx.notify(e.message ?? String(e)) }
  }
  const exportText = (name,text) => report(() => ctx.exportText(name,text))
  cpSummary($('.iv-cp'),currentFile && { source:activeName,cp:parseCounterpoise(currentFile.text) },exportText)
  save.onclick = () => report(() => ctx.saveImage('contacts.png',view.canvas))
  download.onclick = () => exportText('contacts.csv',contactsCSV(data))

  function highlight(index) {
    focused = index
    const visible = focused === null ? data.rows : data.rows.filter(r => r.index === focused)
    const highlights = [data.center,...visible.map(r => r.index)]
    const labels = []
    for (const i of highlights.slice(0,24)) labels[i] = atomLabel(data.atoms,i)
    view.update({highlights,labels,contacts:visible.map(r => [data.center,r.index])})
    all.disabled = index === null
    for (const row of list.querySelectorAll('[data-iv-index]'))
      row.setAttribute('aria-pressed',String(index === Number(row.dataset.ivIndex)))
  }

  function refresh() {
    if (!view || !data) return
    const {atoms} = data
    data.center = Number(center.value)
    data.cutoff = cutoff.valueAsNumber
    data.elements = [...elements]
    list.replaceChildren()
    filter.querySelectorAll('button').forEach(b => {
      b.setAttribute('aria-pressed',String(b.value ? elements.has(b.value) : !elements.size))
    })
    try {
      data.rows = contactsWithin(atoms,data.center,elements,data.cutoff)
      download.disabled = save.disabled = false
    } catch (error) {
      data.rows = []
      download.disabled = save.disabled = true
      count.textContent = '请核对范围'
      list.append(node('p',error.message,'iv-warning'))
      highlight(null)
      return
    }
    count.textContent = atomLabel(atoms,data.center) + ' · ' + data.rows.length + ' 个近邻'
    if (!data.rows.length) list.append(node('p','范围内未找到匹配的原子。可调整元素或距离上限。'))
    if (data.rows[0]?.distance === 0) list.append(node('p','检测到重合坐标，请核对结构。','iv-warning'))
    let start = 0
    function appendPage() {
      list.querySelector('.iv-more')?.remove()
      for (const {index,distance} of data.rows.slice(start,start + 120)) {
        const row = button('',() => highlight(focused === index ? null : index),'iv-contact')
        row.dataset.ivIndex = index
        row.setAttribute('aria-pressed',String(focused === index))
        row.append(node('span',atomLabel(atoms,index)),node('strong',fmt(distance,4) + ' Å'))
        list.append(row)
      }
      start += 120
      if (start < data.rows.length) list.append(button('显示更多',appendPage,'iv-more'))
    }
    appendPage()
    list.scrollTop = 0
    highlight(null)
  }
  all.onclick = () => highlight(null)
  center.onchange = cutoff.oninput = refresh
  function loadSource() {
    view?.destroy()
    view = null
    data = null
    geometry.hidden = download.disabled = save.disabled = true
    origin.classList.remove('iv-warning')
    origin.textContent = ''
    const file = source.value === 'log' ? currentFile : null
    const name = file ? activeName : '当前项目结构'
    try {
      if (file) {
        const record = file === ctx.file && ctx.record?.steps?.length && ctx.record.source === file.path
          ? ctx.record : parseLog(file.text,file.path)
        const structure = logStructure(record)
        if (!structure) throw new Error('此日志没有可用的完整坐标表。可切换至项目结构或其他日志。')
        data = { ...structure,source:name }
        origin.textContent = '日志 · 第 ' + data.step + ' 步 · ' + lineNumber(data.line) + '坐标表 · ' + statusText[data.status]
        if (data.step < record.steps.length) origin.textContent += ' · 后续步骤无可用坐标'
        origin.classList.toggle('iv-warning',data.status !== 'normal' || data.step < record.steps.length)
      } else {
        if (!ctx.mol?.atoms?.length) throw new Error('请先导入有坐标的日志，或在项目中打开分子结构。')
        validateAtoms(ctx.mol.atoms)
        data = {source:name,atoms:ctx.mol.atoms,bonds:bondPairs(ctx.mol)}
        origin.textContent = '当前项目结构 · ' + data.atoms.length + ' 个原子 · 按当前原子顺序编号'
      }
      const {atoms} = data
      const choicesByAtom = document.createDocumentFragment()
      atoms.forEach((_,i) => choicesByAtom.append(option(atomLabel(atoms,i),String(i))))
      center.replaceChildren(choicesByAtom)
      center.value = String(defaultCenter(atoms))
      const choices = [...new Set(atoms.map(a => a.element))]
      elements.clear()
      if (atoms.some((a,i) => a.element === 'O' && i !== Number(center.value))) elements.add('O')
      filter.replaceChildren(node('span','近邻元素'))
      for (const symbol of ['',...choices]) {
        const control = button(symbol || '全部',() => {
          if (!symbol) elements.clear()
          else if (!elements.delete(symbol)) elements.add(symbol)
          refresh()
        })
        control.value = symbol
        filter.append(control)
      }
      geometry.hidden = false
      view = moleculeView($('.iv-canvas'),{atoms,bonds:data.bonds,...ctx.cameraFor?.(atoms,file),onPick:index => {
        center.value = String(index)
        refresh()
      }})
      refresh()
    } catch (e) {
      geometry.hidden = true
      origin.textContent = e.message
      origin.classList.add('iv-warning')
    }
  }
  source.onchange = loadSource
  loadSource()
  if (files.length > 1) {
    const batch = $('.iv-batch')
    const compare = button('对照本批 CP 日志',async () => {
      compare.disabled = true
      const entries = []
      for (const [i,file] of files.entries()) {
        if (destroyed) return
        const cp = parseCounterpoise(file.text)
        if (cp) entries.push({source:fileLabel(i),cp})
        if (i % 8 === 0) await new Promise(resolve => setTimeout(resolve,0))
      }
      if (destroyed) return
      if (!entries.length) { batch.replaceChildren(node('p','本批日志没有识别到 CP 汇总。')); return }
      const head = node('div',undefined,'iv-row')
      head.append(node('h3','本批 CP 对照 · ' + entries.length + ' 份'),
        button('导出对照 CSV',() => exportText('counterpoise-comparison.csv',counterpoiseCSV(entries)),'outline'))
      batch.replaceChildren(head,node('p','各日志取最后一份 CP 汇总。对照前需核对计算方法、基组、片段定义及构型。'),
        table(['来源','未校正 kJ/mol','BSSE kJ/mol','校正后 kJ/mol','核对'],entries.map(({source,cp}) =>
          [source,...[cp.rawKj,cp.bsseKj,cp.correctedKj].map(n => cp.verified ? fmt(n) : '—'),cp.issues.join('、') || lineNumber(cp.line)])))
    },'outline')
    batch.append(compare)
  }
  return () => { destroyed = true; view?.destroy(); root.remove() }
}
