import { parseLog, sourceLabel } from './results.mjs'
import { ELEMENTS } from './molecule.mjs'
import { spinIssue } from './gjf.mjs'
import { moleculeView } from './research-molecule.mjs'

const scalar = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[ED][+-]?\d+)?$/i
function readNumber(token, line) {
  const value = scalar.test(token) ? Number(token.replace(/[dD]/,'E')) : NaN
  if (!Number.isFinite(value)) throw new Error('第 ' + line + ' 行数值无效或溢出。')
  return value
}

function checkStructure(step, lines, table) {
  const { geometry, charge, multiplicity, evidence } = step
  const start = evidence.geometry?.line
  if (!start || !geometry.length || start + geometry.length + 5 >= table ||
      !/Coordinates\s*\(Angstroms\)/i.test(lines[start+1]))
    throw new Error('无法在本次布居分析前核对完整的 Å 坐标表。')
  if (!Number.isSafeInteger(charge) || !Number.isSafeInteger(multiplicity) || multiplicity < 1 ||
      !(evidence.charge?.line < evidence.electronic.line))
    throw new Error('缺少本次 SCF 对应的体系电荷和多重度。')
  const atoms = geometry.map(([z,x,y,coord],i) => {
    const columns = lines[start+4+i].trim().split(/\s+/)
    if (!ELEMENTS[z] || columns[0] !== String(i+1) || columns[1] !== String(z) ||
        !/^-?\d+$/.test(columns[2]) || !columns.slice(3).every(v => scalar.test(v)))
      throw new Error('第 ' + (start+5+i) + ' 行坐标或原子序号异常。')
    return { element:ELEMENTS[z], x, y, z:coord }
  })
  const issue = spinIssue(atoms, step)
  if (issue) throw new Error(issue)
  return atoms
}

function checkSum(rows, printed, key, expected, name) {
  const actual = rows.reduce((total, row) => total + row[key], 0)
  // G16 默认逐原子输出六位小数，汇总行五位。按各行末位舍入误差累加。
  const tolerance = rows.length * 0.5e-6 + 1e-9
  if (Math.abs(printed-expected) > 0.5e-5 + 1e-9 || Math.abs(actual-expected) > tolerance)
    throw new Error(name + '核对失败，逐行合计 ' + actual.toFixed(6) + '，日志合计 ' + printed + '，预期 ' + expected + '。')
  return actual
}

// 只信当前原文的最后一个计算段及其末次 SCF。覆盖不完整的末表时不能回退到较早的表。
export function parseSpin(text) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('没有可读取的 Gaussian 日志内容。')
  const lines = text.split(/\r\n?|\n/)
  const {steps} = parseLog(text)
  const step = steps.at(-1)
  const scf = step.evidence.electronic?.line
  if (step.status !== 'normal' || step.stopped || step.maxSteps !== null || step.stability === 'unstable')
    throw new Error('最后一个计算段未正常结束、优化停止或波函数不稳定，无法确认最终自旋分布。')
  if (!scf || !Number.isFinite(step.electronic)) throw new Error('最后一个计算段没有可核对的 SCF 能量。')
  let table = 0, alphaBeta, natoms, spinBefore = null, spinAfter = null, spinLine = null, rawSpin = null
  for (let i = step.start-1; i < step.end; i++) {
    const line = lines[i].trim()
    let m
    if ((m = line.match(/^NAtoms\s*=\s*(\S+)/i))) natoms = readNumber(m[1],i+1)
    if ((m = line.match(/^(\d+)\s+alpha electrons?\s+(\d+)\s+beta electrons?\b/i))) alphaBeta = Number(m[1]) - Number(m[2])
    if (i < scf) continue
    if (/^(?:SCF Done|SCF has not converged|Convergence failure|Error termination|Optimization stopped)\b/i.test(line))
      throw new Error('第 ' + (i+1) + ' 行出现未核实的 SCF 或异常结束。')
    if (/^(?:Population analysis using|Mulliken (?:atomic )?charges?\s*:)/i.test(line)) table = 0
    if (/^Mulliken (?:atomic )?charges? and spin densities\b/i.test(line) && !/with hydrogens summed/i.test(line)) {
      if (!/^Mulliken (?:atomic )?charges? and spin densities\s*:\s*$/i.test(line))
        throw new Error('第 ' + (i+1) + ' 行的自旋表头不完整。')
      table = i + 1
    }
    if (/^S\*\*2 before annihilation\b/i.test(line)) {
      m = line.match(/^S\*\*2 before annihilation\s+([^,\s]+)\s*,\s*after\s+(\S+)$/i)
      if (!m) throw new Error('第 ' + (i+1) + ' 行的 ⟨S²⟩ 数据不完整。')
      spinBefore = readNumber(m[1],i+1)
      spinAfter = readNumber(m[2],i+1)
      spinLine = i+1
    } else if (/^<S(?:x|\*\*2)>/i.test(line) && (m = line.match(/<S\*\*2>\s*=\s*(\S+)/i))) {
      rawSpin = readNumber(m[1],i+1)
      if (!spinLine) spinLine = i+1
      const sz = line.match(/<Sz>\s*=\s*(\S+)/i)
      if (sz && Math.abs(2 * readNumber(sz[1],i+1) - (step.multiplicity-1)) > 1e-4)
        throw new Error('⟨Sz⟩ 与多重度不符，未展示此表。')
    }
  }
  if (!table) throw new Error('末次 SCF 后没有逐原子的 Mulliken 电荷与自旋表。仅有电荷或合并氢的表无法用于此分析。')
  const atoms = checkStructure(step,lines,table)
  if (natoms !== undefined && natoms !== atoms.length) throw new Error('NAtoms 与最终坐标表的原子数不一致。')
  if (alphaBeta !== undefined && alphaBeta !== step.multiplicity-1) throw new Error('α、β 电子数之差与多重度不符。')
  if (spinBefore !== null && rawSpin !== null && Math.abs(spinBefore - rawSpin) > 1e-4)
    throw new Error('本次 SCF 的两处 ⟨S²⟩ 数值不一致。')
  spinBefore ??= rawSpin
  if (spinBefore < 0 || spinAfter < 0) throw new Error('⟨S²⟩ 不应为负值。')
  if (!/^\s*1\s+2\s*$/.test(lines[table])) throw new Error('第 ' + (table+1) + ' 行缺少电荷和自旋两列。')
  const rows = atoms.map((a,i) => {
    const line = table + i + 2
    const fields = lines[line-1]?.trim().split(/\s+/)
    if (fields?.length !== 4 || fields[0] !== String(i+1) || fields[1] !== a.element)
      throw new Error('第 ' + line + ' 行与坐标表不一致，预期 ' + a.element + (i+1) + ' 及两列数值。')
    return {...a, index:i+1, line, charge:readNumber(fields[2],line), spin:readNumber(fields[3],line)}
  })
  const sumLine = table + rows.length + 2
  const sum = lines[sumLine-1]?.match(/^\s*Sum of Mulliken (?:atomic )?charges\s*=\s*(\S+)\s+(\S+)\s*$/i)
  if (!sum) throw new Error('第 ' + sumLine + ' 行缺少电荷与自旋合计，或表中原子数不匹配。')
  const totalCharge = readNumber(sum[1],sumLine), totalSpin = readNumber(sum[2],sumLine)
  const chargeSum = checkSum(rows,totalCharge,'charge',step.charge,'电荷')
  const spinSum = checkSum(rows,totalSpin,'spin',step.multiplicity-1,'自旋总量')
  return { rows, charge:step.charge, multiplicity:step.multiplicity, totalCharge, totalSpin, chargeSum, spinSum,
    spinBefore, spinAfter, spinLine, ideal:(step.multiplicity**2-1)/4, step:steps.length,
    geometryLine:step.evidence.geometry.line, scfLine:scf, tableLine:table, sumLine }
}

export function spinRows(data, threshold) {
  if (!Number.isFinite(threshold) || threshold < 0) throw new Error('自旋阈值须为非负数。')
  return data.rows.filter(row => Math.abs(row.spin) >= threshold)
    .sort((a,b) => Math.abs(b.spin) - Math.abs(a.spin) || a.index - b.index)
}

// 不把完整目录写入 CSV。对可能被电子表格解释为公式的外部文件名加文本前缀。
export function spinCSV(data, threshold, path = '') {
  const source = sourceLabel(path).replace(/[\r\n\t]/g,' ')
  const label = '"' + (/^\s*[=+@-]/.test(source) ? "'" : '') + source.replaceAll('"','""') + '"'
  const head = '来源,计算段,原子序号,元素,Mulliken电荷(e),Mulliken自旋(α−β),X(Å),Y(Å),Z(Å),绝对自旋阈值,体系电荷(e),多重度,全表电荷合计,全表自旋合计,S²湮灭前,S²湮灭后,S²理想值,坐标表行,SCF行,自旋表头行,原子数据行,合计行,S²行'
  const lines = spinRows(data,threshold).map(a => [label,data.step,a.index,a.element,a.charge,a.spin,a.x,a.y,a.z,
    threshold,data.charge,data.multiplicity,data.totalCharge,data.totalSpin,data.spinBefore,data.spinAfter,data.ideal,
    data.geometryLine,data.scfLine,data.tableLine,a.line,data.sumLine,data.spinLine].join(','))
  return '\uFEFF' + [head,...lines].join('\r\n') + '\r\n'
}

function spinColor(value, max) {
  const strength = max ? Math.abs(value) / max : 0
  const end = value < 0 ? [45,103,177] : [195,68,40]
  const color = [213,217,222].map((v,i) => Math.round(v + strength * (end[i] - v)))
  return '#' + color.map(v => v.toString(16).padStart(2,'0')).join('')
}
const format = n => n == null ? '未报告' : n.toFixed(4)
const signed = n => (n > 0 ? '+' : '') + n.toFixed(6)
const atomName = a => a.element + a.index
function textNode(tag,text) {
  const el = document.createElement(tag)
  el.textContent = text
  return el
}

export function mount(el,{file,notify,exportText}) {
  const root = document.createElement('section')
  root.className = 'spin-view'
  el.replaceChildren(root)
  let data
  try {
    data = parseSpin(file?.text)
  } catch (error) {
    root.classList.add('spin-empty')
    root.append(textNode('h3',file ? '无法核对最终自旋分布' : '请选择 Gaussian 日志'),
      textNode('p',file ? error.message : '选择含 Mulliken 原子电荷与自旋的 .log 或 .out 文件。'))
    return
  }
  root.innerHTML = `
    <div class="sv-head"><div><h3>Mulliken 自旋分布</h3><div class="sv-source"></div></div>
      <button type="button" class="sv-export">导出 CSV</button></div>
    <div class="sv-stats"></div>
    <div class="sv-layout">
      <div class="sv-structure">
        <div class="sv-canvas"></div>
        <div class="sv-scale"><span></span><i></i><span></span></div>
        <div class="sv-atom" role="status"></div>
        <div class="sv-hint">颜色表示 α−β 自旋布居，灰色接近零。连线按坐标推断。</div>
      </div>
      <div class="sv-values">
        <div class="sv-controls">
          <label>|自旋| ≥ <input type="number" min="0" step="any" value="0" aria-label="绝对自旋阈值"></label>
          <span class="sv-count" aria-live="polite"></span>
        </div>
        <div class="sv-scroll">
          <table aria-label="Mulliken 原子自旋与电荷"><thead><tr>
            <th>原子</th><th>自旋 (α−β)</th><th>电荷 (e)</th>
          </tr></thead><tbody></tbody></table>
          <div class="sv-none" hidden></div>
        </div>
        <div class="sv-hint">按自旋绝对值降序排列，CSV 导出当前筛选行。</div>
      </div>
    </div>
    <div class="sv-evidence"></div>`
  const $ = s => root.querySelector(s)
  const { rows, spinBefore, spinAfter, spinLine, ideal } = data
  $('.sv-source').textContent = sourceLabel(file.path || '') + ' · 第 ' + data.step + ' 段'
  const stats = [
    ['全表自旋合计',data.totalSpin.toFixed(5)],['总电荷 (e)',String(data.charge)],['多重度',String(data.multiplicity)],
    ['⟨S²⟩ 湮灭前 / 后',format(spinBefore) + ' / ' + format(spinAfter)],['理想 S(S+1)',format(ideal)]
  ]
  for (const [name,value] of stats) {
    const block = document.createElement('div')
    block.append(textNode('small',name),textNode('strong',value))
    $('.sv-stats').append(block)
  }
  $('.sv-evidence').textContent = '日志行号　坐标 ' + data.geometryLine + '　SCF ' + data.scfLine +
    (spinLine ? '　⟨S²⟩ ' + spinLine : '') + '　Mulliken ' + data.tableLine + '–' + data.sumLine
  const input = $('input'), tbody = $('tbody'), scroll = $('.sv-scroll'), download = $('.sv-export')
  const max = rows.reduce((m,a) => Math.max(m,Math.abs(a.spin)),0)
  const colors = rows.map(a => spinColor(a.spin,max))
  $('.sv-scale span:first-child').textContent = max ? '−' + max.toFixed(4) : '0'
  $('.sv-scale span:last-child').textContent = max ? '+' + max.toFixed(4) : '0'
  if (!max) $('.sv-scale i').style.background = colors[0]
  let view, visible, selected, exporting = false
  function mark(atom,reveal = false) {
    selected = atom
    const picked = atom?.index
    for (const tr of tbody.rows) {
      const active = Number(tr.dataset.atom) === picked
      tr.querySelector('button').setAttribute('aria-pressed',String(active))
      tr.classList.toggle('sv-active',active)
      if (active && reveal) {
        const r = tr.getBoundingClientRect(), s = scroll.getBoundingClientRect()
        if (r.top < s.top + $('thead').offsetHeight || r.bottom > s.bottom)
          scroll.scrollTop += r.top - s.top - s.height / 2 + r.height / 2
      }
    }
    $('.sv-atom').textContent = atom ? atomName(atom) + '　自旋 ' + signed(atom.spin) + '　电荷 ' +
      signed(atom.charge) + ' e　·　第 ' + atom.line + ' 行' : '未选中原子'
    view?.update({highlights:atom ? [picked-1] : [], labels:rows.map(a => a.index === picked ? atomName(a) : '')})
  }
  function render() {
    const threshold = input.valueAsNumber
    const valid = Number.isFinite(threshold) && threshold >= 0
    input.setAttribute('aria-invalid',String(!valid))
    visible = valid ? spinRows(data,threshold) : []
    download.disabled = exporting || !visible.length
    $('.sv-count').textContent = visible.length + ' / ' + rows.length + ' 个原子'
    $('.sv-none').hidden = !!visible.length
    $('.sv-none').textContent = valid ? '没有原子达到此阈值。' : '请填写非负的自旋阈值。'
    tbody.replaceChildren()
    const fragment = document.createDocumentFragment()
    for (const atom of visible) {
      const tr = document.createElement('tr')
      tr.dataset.atom = atom.index
      const button = textNode('button',atomName(atom))
      button.type = 'button'
      button.style.setProperty('--sv-color',colors[atom.index-1])
      tr.insertCell().append(button)
      tr.insertCell().textContent = signed(atom.spin)
      tr.insertCell().textContent = signed(atom.charge)
      tr.onclick = () => mark(atom)
      fragment.append(tr)
    }
    tbody.append(fragment)
    scroll.scrollTop = 0
    mark(visible.includes(selected) ? selected : visible[0],true)
  }
  view = moleculeView($('.sv-canvas'), {atoms:rows,colors,onPick(index) {
    const atom = rows[index]
    if (!atom) return
    if (!visible.includes(atom)) {
      input.value = '0'
      render()
      notify('已清除阈值以显示 ' + atomName(atom))
    }
    mark(atom,true)
  }})
  input.oninput = render
  download.onclick = async () => {
    exporting = download.disabled = true
    try {
      await exportText('Mulliken-spin.csv',spinCSV(data,input.valueAsNumber,file.path))
    } catch (e) { notify(e.message || 'CSV 导出失败。') }
    finally { exporting = false; download.disabled = !visible.length }
  }
  render()
  return () => view.destroy()
}
