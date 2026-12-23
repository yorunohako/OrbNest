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

// parseLog 的 geometry 是末张朝向表。重印时，逐行核对同一朝向的 SCF 输入、
// IRC 已接受点和末表，要求坐标在日志打印精度下完全相同，不给不同构型配表。
function checkCoordinates(lines, start, before, geometry, cartesian = false) {
  const divider = /^\s*-{4,}\s*$/
  if (!start || !geometry.length || start + geometry.length + 5 >= before ||
      !divider.test(lines[start]) || !/Coordinates\s*\(Angstroms\)/i.test(lines[start+1]) ||
      !/\bX\s+Y\s+Z\s*$/i.test(lines[start+2]) || !divider.test(lines[start+3]) ||
      !divider.test(lines[start+4+geometry.length]))
    throw new Error('无法在第 ' + before + ' 行前核对完整的 Å 坐标表。')
  for (const [i,[z,...xyz]] of geometry.entries()) {
    const columns = lines[start+4+i].trim().split(/\s+/)
    if (!ELEMENTS[z] || columns.length !== (cartesian ? 5 : 6) ||
        columns[0] !== String(i+1) || columns[1] !== String(z) || (!cartesian && !/^-?\d+$/.test(columns[2])) ||
        columns.slice(-3).some((v,j) => readNumber(v,start+5+i) !== xyz[j]))
      throw new Error('第 ' + (start+5+i) + ' 行与末张坐标表的原子序号、元素或坐标不一致。')
  }
}

function checkStructure(step, lines, {geometryLine, cartesianLine, coordinateLine, reprintLine, populationLine}) {
  const { geometry, charge, multiplicity, evidence } = step
  checkCoordinates(lines,geometryLine,evidence.electronic.line,geometry)
  if (cartesianLine) checkCoordinates(lines,cartesianLine,coordinateLine,geometry,true)
  if (reprintLine) checkCoordinates(lines,reprintLine,populationLine,geometry)
  if (!Number.isSafeInteger(charge) || !Number.isSafeInteger(multiplicity) || multiplicity < 1 ||
      !(evidence.charge?.line < evidence.electronic.line))
    throw new Error('缺少本次 SCF 对应的体系电荷和多重度。')
  const atoms = geometry.map(([z,x,y,coord]) => ({ element:ELEMENTS[z], x, y, z:coord }))
  const issue = spinIssue(atoms, step)
  if (issue) throw new Error(issue)
  return atoms
}

const pointStart = /^Point Number\s+(\d+)\s+in\s+(FORWARD|REVERSE) path direction\.?$/i
const orientation = /^(?:Input|Standard) orientation:$/i
// Berny 的步号、IRC 的已接受点号都在 SCF 后打印。仅在明确完成该步、
// 尚未开始下一步且随后使用 SCF 密度时，才允许表前的坐标重印。
function checkReprint(step, lines, {geometryLine, scfLine, reprintLine, populationLine}, attemptLine) {
  const fail = n => { throw new Error('第 ' + n + ' 行无法确认重印坐标与末次 SCF、布居表属于同一步，请复核。') }
  const irc = /(?:^|\s)IRC\b/i.test(step.route)
  const attempt = irc && attemptLine && lines[attemptLine-1].trim().match(pointStart)
  const direction = step.route.match(/\b(?:Forward|Reverse)\b/i)?.[0].toUpperCase()
  if (!geometryLine || !(reprintLine < populationLine) ||
      lines[geometryLine-1].trim().toLowerCase() !== lines[reprintLine-1].trim().toLowerCase()) fail(reprintLine)
  if (irc) {
    if (!attempt || attemptLine >= geometryLine || (direction && direction !== attempt[2].toUpperCase())) fail(reprintLine)
  } else if (!/(?:^|\s)Opt\b/i.test(step.route)) fail(reprintLine)
  let pointLine, cartesianLine, coordinateLine, completionLine, next, minimum, corrector
  for (let n = scfLine+1; n <= step.end; n++) {
    const line = lines[n-1].trim()
    let m
    if (/^Step number\b/i.test(line)) {
      if (irc || pointLine || !/^Step number\s+[1-9]\d*\b/i.test(line)) fail(n)
      pointLine = n
    } else if (/^Optimization completed\b/i.test(line)) {
      if (irc || !pointLine || completionLine) fail(n)
      completionLine = n
    } else if (/^Pt\s+/i.test(line)) {
      m = line.match(/^Pt\s+(\d+)\s+Step number\s+[1-9]\d*\b/i)
      if (!irc || corrector || pointLine || m?.[1] !== attempt[1]) fail(n)
      corrector = n
    } else if (/^Point Number:/i.test(line)) {
      m = line.match(/^Point Number:\s*(\d+)\s+Path Number:\s*[1-9]\d*$/i)
      if (!irc || pointLine || m?.[1] !== attempt[1]) fail(n)
      pointLine = n
    } else if (/^Cartesian Coordinates\b/i.test(line)) {
      if (!irc || !pointLine || cartesianLine || !/^Cartesian Coordinates \(Ang\):$/i.test(line)) fail(n)
      cartesianLine = n
    } else if (/^NET REACTION COORDINATE\b/i.test(line)) {
      m = line.match(/^NET REACTION COORDINATE UP TO THIS POINT\s*=\s*(\S+)$/i)
      if (!cartesianLine || coordinateLine || !m || !readNumber(m[1],n)) fail(n)
      coordinateLine = n
    } else if (/^# OF POINTS ALONG THE PATH\b/i.test(line)) {
      if (!coordinateLine || completionLine || line.split(/=\s*/)[1] !== attempt[1]) fail(n)
    } else if (/^Point Number\b/i.test(line)) {
      // LQA 可预告下一点，随后在二阶步内检测到极小值，不再计算新构型。
      m = line.match(pointStart)
      if (!coordinateLine || next || completionLine || !m || Number(m[1]) !== Number(attempt[1])+1 ||
          m[2].toUpperCase() !== attempt[2].toUpperCase()) fail(n)
      next = n
    } else if (/^PES minimum detected within a second-order step\b/i.test(line)) {
      minimum = n
    } else if (/^Calculation of (?:FORWARD|REVERSE) path complete\b/i.test(line)) {
      if (!coordinateLine || completionLine || (next && !(minimum > next)) ||
          line.split(/\s+/)[2].toUpperCase() !== attempt[2].toUpperCase()) fail(n)
      completionLine = n
    } else if (/\b(?:rejected|rejecting|not accepted|backtracking)\b/i.test(line)) fail(n)
  }
  if (!(completionLine < reprintLine)) fail(reprintLine)
  return {attemptLine:irc ? attemptLine : undefined, pointLine, cartesianLine, coordinateLine, completionLine}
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
    throw new Error('最后一个计算段未正常结束、优化停止或波函数不稳定，无法确认最终布居。')
  if (!scf || !Number.isFinite(step.electronic)) throw new Error('最后一个计算段没有可核对的 SCF 能量。')
  let table = 0, hasSpin = false, alphaBeta, natoms, spinBefore = null, spinAfter = null, spinLine = null, rawSpin = null
  let geometryLine, reprintLine, populationLine, attemptLine
  const moving = /(?:^|\s)(?:Opt|Scan|IRC)\b/i.test(step.route)
  const hasReprint = step.evidence.geometry?.line > scf
  for (let i = step.start-1; i < step.end; i++) {
    const line = lines[i].trim()
    let m
    if (i < scf-1) {
      if ((m = line.match(/^NAtoms\s*=\s*(\S+)/i))) natoms = readNumber(m[1],i+1)
      if ((m = line.match(/^(\d+)\s+alpha electrons?\s+(\d+)\s+beta electrons?\b/i))) alphaBeta = Number(m[1]) - Number(m[2])
      if (moving && /^SCF Done\b/i.test(line)) {
        geometryLine = attemptLine = undefined
      } else if (/^(?:Step number|Point Number|Scan point|Optimization completed)\b/i.test(line)) {
        geometryLine = undefined
        attemptLine = pointStart.test(line) ? i+1 : undefined
      } else if (/^(?:Input|Standard) orientation\b/i.test(line)) {
        geometryLine = orientation.test(line) ? i+1 : undefined
      }
      continue
    }
    if (i === scf-1) continue
    if (/^(?:SCF Done|SCF has not converged|Convergence failure|Error termination|Optimization stopped)\b/i.test(line))
      throw new Error('第 ' + (i+1) + ' 行出现未核实的 SCF 或异常结束。')
    if (/^(?:Initial guess|Energy From Chk|Requested convergence on RMS density|Scan point|NAtoms|\d+\s+alpha electrons?)\b/i.test(line) ||
        (!hasReprint && /^(?:Point Number|Cartesian Coordinates|Pt\s+\d+)\b/i.test(line)))
      throw new Error('第 ' + (i+1) + ' 行出现新的计算或坐标信息，无法核对末次 SCF 的布居。')
    if (/^(?:Input|Standard) orientation\b/i.test(line)) {
      if (reprintLine || table || populationLine || !orientation.test(line))
        throw new Error('第 ' + (i+1) + ' 行坐标表不完整、重复或出现在布居分析之后，请复核。')
      reprintLine = i+1
    }
    if (/^Population analysis\b/i.test(line)) {
      if (reprintLine && (populationLine || table)) throw new Error('第 ' + (i+1) + ' 行布居分析归属不明确。')
      populationLine = i+1
      table = 0
    }
    if (/^Mulliken (?:atomic )?charges?\b/i.test(line) && !/with hydrogens summed/i.test(line)) {
      const heading = line.match(/^Mulliken (?:atomic )?charges?( and spin densities)?\s*:\s*$/i)
      if (!heading) throw new Error('第 ' + (i+1) + ' 行的 Mulliken 表头不完整。')
      if (reprintLine && table) throw new Error('第 ' + (i+1) + ' 行出现重复的 Mulliken 表，请复核。')
      hasSpin = Boolean(heading[1])
      table = i + 1
    }
    if (/^S\*\*2 before annihilation\b/i.test(line)) {
      if (reprintLine || spinBefore !== null) throw new Error('第 ' + (i+1) + ' 行 ⟨S²⟩ 归属不明确。')
      m = line.match(/^S\*\*2 before annihilation\s+([^,\s]+)\s*,\s*after\s+(\S+)$/i)
      if (!m) throw new Error('第 ' + (i+1) + ' 行的 ⟨S²⟩ 数据不完整。')
      spinBefore = readNumber(m[1],i+1)
      spinAfter = readNumber(m[2],i+1)
      spinLine = i+1
    } else if (/^<S(?:x|\*\*2)>/i.test(line) && (m = line.match(/<S\*\*2>\s*=\s*(\S+)/i))) {
      if (reprintLine || rawSpin !== null) throw new Error('第 ' + (i+1) + ' 行 ⟨S²⟩ 归属不明确。')
      rawSpin = readNumber(m[1],i+1)
      if (!spinLine) spinLine = i+1
      const sz = line.match(/<Sz>\s*=\s*(\S+)/i)
      if (sz && Math.abs(2 * readNumber(sz[1],i+1) - (step.multiplicity-1)) > 1e-4)
        throw new Error('⟨Sz⟩ 与多重度不符，未展示此表。')
    }
  }
  if (!table) throw new Error('末次 SCF 后没有逐原子的 Mulliken 电荷表。请提供未合并氢的原始表。')
  if (populationLine && !/^Population analysis using the SCF density\.?$/i.test(lines[populationLine-1].trim()))
    throw new Error('第 ' + populationLine + ' 行无法确认使用了本次 SCF 密度。')
  const evidence = {geometryLine, scfLine:scf, reprintLine, populationLine}
  if (reprintLine) Object.assign(evidence,checkReprint(step,lines,evidence,attemptLine))
  const atoms = checkStructure(step,lines,evidence)
  if (natoms !== undefined && natoms !== atoms.length) throw new Error('NAtoms 与最终坐标表的原子数不一致。')
  if (alphaBeta !== undefined && alphaBeta !== step.multiplicity-1) throw new Error('α、β 电子数之差与多重度不符。')
  if (spinBefore !== null && rawSpin !== null && Math.abs(spinBefore - rawSpin) > 1e-4)
    throw new Error('本次 SCF 的两处 ⟨S²⟩ 数值不一致。')
  spinBefore ??= rawSpin
  if (spinBefore < 0 || spinAfter < 0) throw new Error('⟨S²⟩ 不应为负值。')
  const columns = hasSpin ? /^\s*1\s+2\s*$/ : /^\s*1\s*$/
  if (!columns.test(lines[table])) throw new Error('第 ' + (table+1) + ' 行列数与 Mulliken 表头不符。')
  const rows = atoms.map((a,i) => {
    const line = table + i + 2
    const fields = lines[line-1]?.trim().split(/\s+/)
    if (fields?.length !== (hasSpin ? 4 : 3) || fields[0] !== String(i+1) || fields[1] !== a.element)
      throw new Error('第 ' + line + ' 行与表头或坐标表不一致，预期 ' + a.element + (i+1) + '。')
    return {...a, index:i+1, line, charge:readNumber(fields[2],line), spin:hasSpin ? readNumber(fields[3],line) : null}
  })
  const sumLine = table + rows.length + 2
  const sum = lines[sumLine-1]?.match(/^\s*Sum of Mulliken (?:atomic )?charges\s*=\s*(\S+)(?:\s+(\S+))?\s*$/i)
  if (!sum || Boolean(sum[2]) !== hasSpin) throw new Error('第 ' + sumLine + ' 行合计缺失或与表格不匹配。')
  const totalCharge = readNumber(sum[1],sumLine), totalSpin = hasSpin ? readNumber(sum[2],sumLine) : null
  const chargeSum = checkSum(rows,totalCharge,'charge',step.charge,'电荷')
  const spinSum = hasSpin ? checkSum(rows,totalSpin,'spin',step.multiplicity-1,'自旋总量') : null
  const sourceLines = new Map()
  const evidenceLines = [...Object.values(evidence),spinLine,table,sumLine].filter(Boolean)
  for (const n of evidenceLines) sourceLines.set(n,lines[n-1])
  for (const {line,index} of rows) {
    sourceLines.set(line,lines[line-1])
    for (const start of [geometryLine,evidence.cartesianLine,reprintLine])
      if (start) sourceLines.set(start+4+index,lines[start+3+index])
  }
  return { rows, hasSpin, sourceLines, charge:step.charge, multiplicity:step.multiplicity, totalCharge, totalSpin, chargeSum, spinSum,
    spinBefore, spinAfter, spinLine, ideal:(step.multiplicity**2-1)/4, step:steps.length,
    ...evidence, evidenceLines, tableLine:table, sumLine }
}

const defaultColumn = data => data.hasSpin === false ? 'charge' : 'spin'
export function spinRows(data, threshold, column = defaultColumn(data)) {
  if (column !== 'charge' && column !== 'spin') throw new Error('请选择电荷或自旋。')
  if (column === 'spin' && data.hasSpin === false) throw new Error('本表未报告逐原子自旋。')
  if (!Number.isFinite(threshold) || threshold < 0) throw new Error('阈值须为非负数。')
  return data.rows.filter(row => Math.abs(row[column]) >= threshold)
    .sort((a,b) => Math.abs(b[column]) - Math.abs(a[column]) || a.index - b.index)
}

// 不把完整目录写入 CSV。对可能被电子表格解释为公式的外部文件名加文本前缀。
export function spinCSV(data, threshold, path = '', column = defaultColumn(data)) {
  const source = sourceLabel(path).replace(/[\r\n\t]/g,' ')
  const label = '"' + (/^\s*[=+@-]/.test(source) ? "'" : '') + source.replaceAll('"','""') + '"'
  const filterName = column === 'charge' ? '绝对电荷阈值(e)' : '绝对自旋阈值'
  const tableLabel = data.hasSpin === false ? '电荷表头行' : '自旋表头行'
  const head = '来源,计算段,原子序号,元素,Mulliken电荷(e),Mulliken自旋(α−β),X(Å),Y(Å),Z(Å),'+filterName+',体系电荷(e),多重度,全表电荷合计,全表自旋合计,S²湮灭前,S²湮灭后,S²理想值,' +
    '坐标表行,SCF行,IRC点开始行,优化步或IRC点行,IRC坐标表行,反应坐标行,步骤完成行,重印坐标表行,布居分析行,'+tableLabel+',原子数据行,合计行,S²行'
  const lines = spinRows(data,threshold,column).map(a => [label,data.step,a.index,a.element,a.charge,a.spin,a.x,a.y,a.z,
    threshold,data.charge,data.multiplicity,data.totalCharge,data.totalSpin,data.spinBefore,data.spinAfter,data.ideal,
    data.geometryLine,data.scfLine,data.attemptLine,data.pointLine,data.cartesianLine,data.coordinateLine,data.completionLine,data.reprintLine,
    data.populationLine,data.tableLine,a.line,data.sumLine,data.spinLine].join(','))
  return '\uFEFF' + [head,...lines].join('\r\n') + '\r\n'
}

export function spinEvidence(data, atom) {
  const lines = [...data.evidenceLines]
  if (atom) {
    lines.push(atom.line)
    for (const start of [data.geometryLine,data.cartesianLine,data.reprintLine])
      if (start) lines.push(start+4+atom.index)
  }
  return lines.sort((a,b)=>a-b).map(n=>n+'　'+data.sourceLines.get(n)).join('\n')
}

function spinColor(value, max) {
  const strength = max ? Math.abs(value) / max : 0
  const end = value < 0 ? [45,103,177] : [195,68,40]
  const color = [213,217,222].map((v,i) => Math.round(v + strength * (end[i] - v)))
  return '#' + color.map(v => v.toString(16).padStart(2,'0')).join('')
}
const format = n => n == null ? '未报告' : n.toFixed(4)
const signed = n => n == null ? '—' : (n > 0 ? '+' : '') + n.toFixed(6)
const atomName = a => a.element + a.index
function textNode(tag,text) {
  const el = document.createElement(tag)
  el.textContent = text
  return el
}

export function mount(el,{file,notify,exportText,camera,onCamera,cameraFor}) {
  const root = document.createElement('section')
  root.className = 'spin-view'
  el.replaceChildren(root)
  let data
  try {
    data = parseSpin(file?.text)
  } catch (error) {
    root.classList.add('spin-empty')
    root.append(textNode('h3',file ? '无法核对最终原子布居' : '请选择 Gaussian 日志'),
      textNode('p',file ? error.message : '选择含 Mulliken 原子电荷表的 .log 或 .out 文件。'))
    return
  }
  root.innerHTML = `
    <div class="sv-head"><div><h3>Mulliken 电荷与自旋</h3><div class="sv-source"></div></div>
      <div class="sv-mode" role="group" aria-label="原子着色与筛选">
        <button type="button" data-column="charge">电荷 (e)</button>
        <button type="button" data-column="spin">自旋 (α−β)</button>
      </div>
      <button type="button" class="sv-export">导出 CSV</button></div>
    <div class="sv-stats"></div>
    <div class="sv-layout">
      <div class="sv-structure">
        <div class="sv-canvas"></div>
        <div class="sv-scale"><span></span><i></i><span></span></div>
        <div class="sv-atom" role="status"></div>
        <div class="sv-hint sv-caption"></div>
      </div>
      <div class="sv-values">
        <div class="sv-controls">
          <label><span></span><input type="number" min="0" step="any" value="0"></label>
          <span class="sv-count" aria-live="polite"></span>
        </div>
        <div class="sv-scroll">
          <table aria-label="Mulliken 原子自旋与电荷"><thead><tr>
            <th>原子</th><th>自旋 (α−β)</th><th>电荷 (e)</th>
          </tr></thead><tbody></tbody></table>
          <div class="sv-none" hidden></div>
        </div>
        <div class="sv-hint sv-order"></div>
      </div>
    </div>
    <details class="sv-evidence"><summary></summary><pre></pre></details>`
  const $ = s => root.querySelector(s)
  const { rows, spinBefore, spinAfter, spinLine, ideal } = data
  $('.sv-source').textContent = sourceLabel(file.path || '') + ' · 第 ' + data.step + ' 段'
  const stats = [
    ['全表自旋合计',data.hasSpin ? data.totalSpin.toFixed(5) : '未报告'],['总电荷 (e)',String(data.charge)],['多重度',String(data.multiplicity)],
    ['⟨S²⟩ 湮灭前 / 后',format(spinBefore) + ' / ' + format(spinAfter)],['理想 S(S+1)',format(ideal)]
  ]
  for (const [name,value] of stats) {
    const block = document.createElement('div')
    block.append(textNode('small',name),textNode('strong',value))
    $('.sv-stats').append(block)
  }
  $('.sv-evidence summary').textContent = '查看日志原文（行号）　坐标 ' + data.geometryLine + '　SCF ' + data.scfLine +
    (spinLine ? '　⟨S²⟩ ' + spinLine : '') +
    (data.pointLine ? (data.cartesianLine ? '　IRC 点号行 ' : '　优化步号行 ') + data.pointLine : '') +
    (data.reprintLine ? '　重印坐标 ' + data.reprintLine : '') +
    (data.populationLine ? '　布居分析 ' + data.populationLine : '') + '　Mulliken ' + data.tableLine + '–' + data.sumLine
  const input = $('input'), tbody = $('tbody'), scroll = $('.sv-scroll'), download = $('.sv-export')
  const modes = root.querySelectorAll('[data-column]')
  $('[data-column="spin"]').disabled = !data.hasSpin
  let view, visible, selected, column, colors, exporting = false
  function choose(next) {
    if (column === next) return
    column = next
    const charge = column === 'charge', label = charge ? '电荷' : '自旋'
    const max = rows.reduce((m,a) => Math.max(m,Math.abs(a[column])),0)
    colors = rows.map(a => spinColor(a[column],max))
    for (const button of modes) button.setAttribute('aria-pressed',String(button.dataset.column === column))
    $('.sv-scale span:first-child').textContent = max ? '−' + max.toFixed(4) : '0'
    $('.sv-scale span:last-child').textContent = max ? '+' + max.toFixed(4) : '0'
    $('.sv-scale i').style.background = max ? '' : colors[0]
    $('.sv-caption').textContent = (charge ? '原子电荷 (e)' : '自旋布居 (α−β)') +
      ' · 蓝色为负，红色为正，灰色接近零。连线按坐标推断。' + (data.hasSpin ? '' : '日志未报告逐原子自旋。')
    $('.sv-order').textContent = '按' + label + '绝对值降序排列，CSV 导出当前筛选行。'
    $('.sv-controls label span').textContent = '|' + label + '| ≥'
    input.setAttribute('aria-label','绝对' + label + '阈值' + (charge ? ' (e)' : ''))
    input.value = '0'
    render()
  }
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
    $('.sv-atom').textContent = atom ? atomName(atom) + '　电荷 ' + signed(atom.charge) + ' e　自旋 ' +
      signed(atom.spin) + '　·　第 ' + atom.line + ' 行' : '未选中原子'
    $('.sv-evidence pre').textContent = spinEvidence(data,atom)
    view.update({colors,highlights:atom ? [picked-1] : [], labels:rows.map(a => a.index === picked ? atomName(a) : '')})
  }
  function render() {
    const threshold = input.valueAsNumber
    const valid = Number.isFinite(threshold) && threshold >= 0
    input.setAttribute('aria-invalid',String(!valid))
    visible = valid ? spinRows(data,threshold,column) : []
    download.disabled = exporting || !visible.length
    $('.sv-count').textContent = visible.length + ' / ' + rows.length + ' 个原子'
    $('.sv-none').hidden = !!visible.length
    $('.sv-none').textContent = valid ? '没有原子达到此阈值。' : '请填写非负阈值。'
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
  view = moleculeView($('.sv-canvas'), {atoms:rows,...(cameraFor?.(rows) ?? {camera,onCamera}),onPick(index) {
    const atom = rows[index]
    if (!atom) return
    if (!visible.includes(atom)) {
      input.value = '0'
      render()
      notify?.('已清除阈值以显示 ' + atomName(atom))
    }
    mark(atom,true)
  }})
  input.oninput = render
  for (const button of modes) button.onclick = () => choose(button.dataset.column)
  download.onclick = async () => {
    exporting = download.disabled = true
    try {
      await exportText('Mulliken-' + column + '.csv',spinCSV(data,input.valueAsNumber,file.path,column))
    } catch (e) { notify?.(e.message || 'CSV 导出失败。') }
    finally { exporting = false; download.disabled = !visible.length }
  }
  choose(defaultColumn(data))
  return () => view.destroy()
}
