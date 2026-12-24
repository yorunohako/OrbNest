import { defaults, structureIssue } from './flow.mjs'
import { atomLabels } from './molecule.mjs'
import { draftGjf, makeGjf, makeStabilityGjf, parseGjf, patchGjf, requiresBasis, routeWords, validateField } from './gjf.mjs'
import { BASES, METHODS, TASKS, getTask, setTask, supportsStable, openMethods, isComposite, reviewParameters } from './methods.mjs'
import { visualInput, visualLabel, openVisual } from './visual.mjs'
import { manualLimit } from './resources.mjs'
import { fineSlider } from './fine-slider.mjs'

const fields = {
  method: ['方法', '输入方法名或搜索常用方法', METHODS],
  basis: ['基组', '输入基组名或搜索常用基组', BASES],
  charge: ['电荷', '整数，单位 e'],
  multiplicity: ['多重度', '正整数，2S+1'],
  cores: ['核数', '正整数，单位 核'],
  memMB: ['内存', '正整数，单位 MB'],
  route: ['计算关键词', '可组合或自定义', ['Opt Freq', 'Opt', 'Freq', 'SP', 'Stable=Opt']],
}

const fromText = step => Boolean(step.raw || step.rawEdited)
const stem = step => 'step-' + step.id.replace(/[^a-z0-9_-]/gi, '_')

function parseInput(step) {
  if (!fromText(step)) return null
  return parseGjf(step.raw)
}

function mappingConflict(step, parsed) {
  if (parsed.allCheck || parsed.geometrySource === 'Check' || !step.mol?.atoms.length) return ''
  return structureIssue(step, parsed)
}

function checkedInput(step, parsed) {
  if (step.rawConflict) throw new Error(step.rawConflict)
  if (step.visual) {
    if (parsed) throw new Error('此步骤同时包含专项设置和原文，请先核对输入来源。')
    return visualInput(step)
  }
  if (!parsed) {
    const input = makeGjf(step.mol, step.settings, stem(step))
    const { errors } = reviewParameters(step.settings)
    if (errors.length) throw new Error(errors.join(' · '))
    return input
  }
  if (!step.raw.trim()) throw new Error('GJF 原文为空，请补全输入')
  if (parsed.errors.length) throw new Error(parsed.errors.join(' · '))
  const conflict = mappingConflict(step, parsed)
  if (conflict) throw new Error(conflict)
  return step.raw
}

export function getInput(step) {
  return checkedInput(step, parseInput(step))
}

// 只有常规基态优化可在这里自动派生检查。未知关键词不能带入后续输入。
function canFollow(step, parsed) {
  if (step.visual || !step.stable || !step.mol?.atoms.length || parsed?.locked.includes('route') ||
      (parsed && !parsed.mol) || /^\s*--link1--\s*$/im.test(step.raw)) return false
  const { route, method, basis } = parsed?.settings ?? step.settings
  if (!route || !method || !basis || !supportsStable(method) || /^(?:gen(?:ecp)?|chkbasis)$/i.test(basis)) return false
  let words
  try { words = routeWords(route) } catch { return false }
  return words.some(w => /^opt(?:[=(]|$)/i.test(w)) &&
    words.every(w => /^(?:opt|freq|scf|empiricaldispersion|int(?:egral)?|nosymm(?:etry)?|symm(?:etry)?|scrf|guess|geom(?:etry)?|density)(?:[=(]|$)/i.test(w) &&
      !/\b(?:ts|qst[23]|saddle|modredundant|scan|readisotopes|readfc|rcfc|restart|counterpoise|oniom|external)\b/i.test(w) &&
      (!/\bread\b/i.test(w) || /^guess\b/i.test(w)))
}

export function supportsStability(step) {
  return canFollow(step, parseInput(step))
}

export function getStableInput(step) {
  const parsed = parseInput(step)
  if (!canFollow(step, parsed)) throw new Error('仅为可识别的常规 HF 或 DFT 优化提供稳定性后续。')
  checkedInput(step, parsed)
  return stabilityInput(step, parsed, parseInput(step.stable))
}

function stabilityInput(step, parsed, independent) {
  if (independent) {
    const text = checkedInput(step.stable, independent)
    if (!/(?:^|\s)stable\b/i.test(independent.settings.route ?? '')) {
      throw new Error('未识别到 Stable，请检查稳定性原文。')
    }
    const checkpoint = parsed ? parsed.chk : stem(step) + '.chk'
    const pathKey = path => path.replaceAll('\\', '/').replace(/^\.\//, '').toLowerCase()
    if (!checkpoint || !independent.oldchk || pathKey(independent.oldchk) !== pathKey(checkpoint)) {
      throw new Error('稳定性草稿的 %oldchk 必须与本步 %chk 一致，请核对引用或恢复联动。')
    }
    return text
  }
  if (parsed && !/^[^\\/:]+\.chk$/i.test(parsed.chk ?? '')) {
    throw new Error('请先指定本步的本地 %chk 文件名，或手动编辑稳定性原文。')
  }
  const title = parsed ? parsed.chk.slice(0, -4) : stem(step)
  const settings = parsed?.settings ?? step.settings
  const route = step.stable.route.trim()
  if (!/^stable(?:=(?:\w+|\([^()]+\)))?$/i.test(route)) throw new Error('请填写 Stable 或 Stable=选项')
  return makeStabilityGjf({ ...settings, route: [settings.route, route].join(' ') }, title)
}

// 仅投影必要的研究信息。遇到带路径或网址的自由文本，整项省略，避免泄露带空格的目录名。
function safe(value) {
  const s = String(value ?? '').replace(/[\x00-\x1f\u2028\u2029]+/g, ' ').trim()
  const withoutRatios = s.replace(/\b\d+\/\d+\b/g, '')
  if (/[\\/]|\b(?:file|https?|[a-z]):|%[a-z_]+%|@|\b[a-f0-9]{16,}\b/i.test(withoutRatios)) return '（含路径或标识，已省略）'
  return s || '未知'
}

function composition(atoms) {
  const counts = new Map()
  for (const atom of atoms) counts.set(atom.element, (counts.get(atom.element) ?? 0) + 1)
  return [...counts].map(([element, n]) => safe(element) + (n === 1 ? '' : n)).join('')
}

function history(records, id, label) {
  if (!id) return []
  const related = records.filter(r => r.stepId === id)
  if (!related.length) return [label + '日志 · 未关联']
  return related.map(r => {
    const status = { normal: '正常结束', interrupted: '中断', error: '报错' }[r.status] ?? '未知'
    const parts = [label + '日志实测', status, r.active ? '已选用' : '未选用']
    if (r.available === false || r.stepIssue) return parts.concat('来源或关联需复核').join(' · ')
    for (const [key, name, unit] of [
      ['electronic', '电子能', 'Hartree'], ['enthalpy', '焓', 'Hartree'],
      ['freeEnergy', '自由能', 'Hartree'], ['temperature', '温度', 'K'], ['pressure', '压力', 'atm'],
    ]) {
      if (Number.isFinite(r[key])) parts.push(`${name} ${r[key]} ${unit}`)
    }
    return parts.join(' · ')
  })
}

function currentTask(settings) {
  if (isComposite(settings.method)) return { label: '组合方法自带流程', value: '' }
  const active = settings.route == null ? '' : getTask(settings.route)
  return TASKS.find(item => item.value === active) ?? { label: '自定义或未识别', value: '' }
}

export function buildQuestion(project, all = false) {
  const lines = [
    '请核对以下 Gaussian 16 计算草稿，说明哪些设置需要调整、缺少哪些证据，以及怎样复核结果。',
    '研究目标 · ' + safe(project.goal),
    '范围 · ' + (all ? '全部流程' : '当前步骤'),
    '参数说明（OrbNest 新建预设，非 Gaussian 默认值）',
  ]
  for (const [key, [name, format, options]] of Object.entries(fields)) {
    const choices = options ? '，例如 ' + options.slice(0, 6).join('、') : ''
    lines.push(`• ${name} · ${format}${choices}，预设 ${defaults[key]}`)
  }
  lines.push('• 任务类型 · ' + TASKS.map(({ label }) => label).join('、') + '，也可保留自定义关键词。')
  const byId = new Map(project.steps.map(s => [s.id, s]))
  for (const [index, step] of project.steps.entries()) {
    if (!all && step.id !== project.activeId) continue
    const parsed = parseInput(step)
    const settings = parsed?.settings ?? step.settings
    const atoms = parsed ? parsed.mol?.atoms : step.mol.atoms
    lines.push('', `第 ${index + 1} 步 · ${safe(step.name)}`)
    lines.push('结构 · ' + (parsed?.allCheck ? 'Geom=AllCheck，读取检查点' :
      atoms?.length ? `${composition(atoms)}，${atoms.length} 个原子，坐标单位 Å` : '未知'))
    if (step.site) {
      const origin = byId.get(step.originId)
      const labels = origin && atomLabels(origin.mol)
      const o = safe(labels?.get(step.site.o) ?? step.site.o)
      const h = safe(labels?.get(step.site.h) ?? step.site.h)
      lines.push(`母体位点 · ${o}–${h}，移除 ${h}`)
    }
    if (step.parentId) lines.push('来源 · ' + safe(byId.get(step.parentId)?.name) + (step.locked ? '（手动）' : '（自动）'))
    lines.push('任务类型 · ' + currentTask(settings).label)
    if (step.visual) lines.push('专项设置 · ' + visualLabel(step) + '，请另行核对本地附加输入。')
    if (!parsed && step.autoResources) lines.push('资源 · 核数和内存为草稿值，提交时自动分配。')
    lines.push(parsed ? '当前设置（GJF 首段显式值）' : '当前设置（表单草稿）')
    for (const [key, [name]] of Object.entries(fields)) {
      const omitted = key === 'basis' && settings.method && !requiresBasis(settings.method)
      const value = key === 'route' && settings.route === '' ? '无附加关键词' : safe(settings[key])
      lines.push(`• ${name} = ${omitted ? '该方法不单列基组' : value}`)
    }
    if (step.rawConflict || parsed?.issues.length) lines.push('输入存在待核对项，请以本地原文为准。')
    if (canFollow(step, parsed)) {
      lines.push('稳定性选项 · Stable 或 Stable=选项，预设 Stable=Opt，需核对本步检查点。')
      const independent = parseInput(step.stable)
      if (independent) {
        lines.push('稳定性草稿（独立原文）')
        for (const [key, [name]] of Object.entries(fields)) lines.push(`• ${name} = ${safe(independent.settings[key])}`)
      } else {
        lines.push('稳定性草稿 · ' + safe(step.stable.route) + '，方法、基组和资源跟随本步。')
      }
    }
    lines.push(...history(project.records, step.parentId, '前序'), ...history(project.records, step.id, '本步'))
  }
  lines.push('', '日志为历史记录，需另核实与当前草稿的一致性。请区分输入设置、日志实测与未核实的推断。')
  return lines.join('\n')
}

// 浏览器把 textarea 内的 CRLF 转成 LF。未编辑的行保留原来的换行符。
function rawValue(previous, value) {
  const old = previous.split(/\r\n?|\n/)
  const next = value.split('\n')
  const endings = previous.match(/\r\n?|\n/g) ?? []
  let tail = 0
  while (tail < Math.min(old.length, next.length) && old.at(-1 - tail) === next.at(-1 - tail)) tail++
  return next.map((line, i) => {
    if (i === next.length - 1) return line
    const index = i >= next.length - tail ? i + old.length - next.length : i
    return line + (endings[index] ?? endings[0] ?? '\n')
  }).join('')
}

function textPatch(step, raw, parsed) {
  const { settings, mol } = parsed
  const patch = { raw, rawEdited: true, rawConflict: '', settings: {} }
  for (const key of Object.keys(fields)) patch.settings[key] = settings[key] ?? null
  const old = step.mol.atoms
  if (mol && !old.length) patch.mol = mol
  // 先在保留项目 ID 和键级的候选结构上核对位点，冲突时不覆盖上次有效的画布。
  if (mol && old.length === mol.atoms.length && old.every((a, i) => a.element === mol.atoms[i].element)) {
    if (old.some((a, i) => ['x', 'y', 'z', 'freeze'].some(k => a[k] !== mol.atoms[i][k]))) {
      patch.mol = { ...step.mol, atoms: old.map((a, i) => {
        const { x, y, z, freeze } = mol.atoms[i]
        const atom = { ...a, x, y, z, freeze }
        if (freeze === undefined) delete atom.freeze
        return atom
      }) }
    }
  }
  patch.rawConflict = mappingConflict({ ...step, ...patch }, parsed)
  if (patch.rawConflict) {
    delete patch.mol
  } else if (mol?.bondsInferred === false && step.mol.bondsInferred !== false) {
    patch.mol = { ...(patch.mol ?? step.mol), bondsInferred: false }
  }
  return patch
}

function renderField([key, [name, format]]) {
  const searchable = key === 'method' || key === 'basis'
  // number 控件会把 "-"、"1e" 等输入变成空串，失去区分清空与输入未完成的依据。
  const list = searchable ? `list="choices-${key}"` : key === 'route' ? '' : 'inputmode="numeric"'
  const unit = { memMB: 'MB', cores: '核', charge: 'e' }[key]
  return `<label class="param-${key}">${name}
    <span class="entry"><input name="${key}" ${list} aria-label="${name}" placeholder="未指定"
      title="${format}，新建预设 ${defaults[key]}" spellcheck="false" autocomplete="off">${unit ? '<small>' + unit + '</small>' : ''}</span>
    ${searchable ? '<datalist id="choices-' + key + '"></datalist>' : ''}
  </label>`
}

const shortcuts = [['SCF', '自洽场'], ['SCRF', '溶剂'], ['TD', '激发态'], ['Pop', '布居分析']]

function fieldValue({ name, value }) {
  const numeric = typeof defaults[name] === 'number'
  const result = numeric ? (/^[+-]?\d+$/.test(value) ? Number(value) : NaN) : value
  try { validateField(name, result) }
  catch (e) {
    if (['method', 'basis'].includes(name) && value.includes('/') && !/^oniom\b/i.test(value)) {
      throw new Error('方法与基组请分栏填写，去掉中间的 /。')
    }
    throw e
  }
  return result
}

// 只阻止没有写进项目的编辑。已完整写入的原文草稿即使不能导出，也允许保存。
export function hasPending(el) {
  return !!el.querySelector('[aria-invalid=true]')
}

export function checkPending(el, notify) {
  const field = el.querySelector('[aria-invalid=true]')
  if (!field) return true
  const details = field.closest('details')
  if (details) details.open = true
  field.focus()
  notify(el.querySelector('.param-error').textContent + ' 请修正或点「恢复已写入值」。')
  return false
}

export function renderPanel(el, project, { onPatch, onExport, notify, onPending, getSelection = () => [], onVisualCopy, getCapacity }) {
  const $ = selector => el.querySelector(selector)
  let step = project.steps.find(s => s.id === project.activeId)
  const mode = el.dataset.panelMode ?? 'basic'
  el.classList.add('input-panel')
  el.innerHTML = `
    <div class="param-head">
      <h2>步骤参数</h2>
      <label class="step-name"><input name="stepName" aria-label="步骤名称" placeholder="步骤名称" autocomplete="off">
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10.6 2.8 13.2 5.4M2 14l.8-3.5L11.5 1.8q.6-.6 1.2 0l1.5 1.5q.6.6 0 1.2l-8.7 8.7Z"/></svg>
      </label>
    </div>
    <div class="param-modes" role="group" aria-label="参数编辑模式">
      <button data-mode="basic">基础</button><button data-mode="advanced">专业</button><button data-mode="raw">原文</button>
    </div>
    <div class="param-content">
      <div class="purpose"></div>
      <div class="param-origin"></div>
      <div class="param-task">
        <label>任务类型<select name="task" aria-label="任务类型"></select></label>
        <button class="open-library" data-library="" title="打开专业参数库" aria-label="专业参数库">
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 4h3m3 0h6M2 12h6m3 0h3"/><circle cx="6.5" cy="4" r="1.7"/><circle cx="9.5" cy="12" r="1.7"/></svg>参数库
        </button>
        <button data-visual>
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 5.5 7 10m2 0 2.5-4.5"/><circle cx="3.5" cy="4" r="2"/><circle cx="12.5" cy="4" r="2"/><circle cx="8" cy="12" r="2.5"/></svg>专项设置
        </button>
      </div>
      <div class="visual-summary" hidden>
        <strong></strong>
        <p>移除会恢复原任务、方法和基组。转为原文会保留完整 GJF，解除专项联动。</p>
        <p class="scan-note" hidden></p>
        <div><button data-visual-remove title="恢复应用专项前的任务、方法、基组和关键词">移除专项</button>
          <button data-visual-raw title="保留完整 GJF 并解除专项联动">转为原文</button></div>
      </div>
      <div class="param-shortcuts">${shortcuts.map(([key, label]) => `<button data-library="${key}" title="${key}">${label}</button>`).join('')}</div>
      <div class="param-fields">${Object.entries(fields).map(renderField).join('')}</div>
      <label class="auto-resources"><input name="autoResources" type="checkbox">提交时自动分配资源</label>
      <div class="param-refs"></div>
      <div class="param-changes"></div>
      <div class="param-error" role="alert"></div>
      <button type="button" data-restore-pending hidden>恢复已写入值</button>
      <details class="detach-raw" hidden>
        <summary>改用纯原文输入</summary>
        <p>此操作将清除本步画布上的结构和原子编号，保留 GJF 原文。可撤销。请自行核对未解析的坐标。</p>
        <button>确认仅保留原文</button>
      </details>
      <div class="preview-head"><strong>GJF 预览</strong><button class="export-input">导出 GJF</button></div>
      <textarea name="raw" wrap="off" spellcheck="false" aria-label="GJF 原文"></textarea>
      <div class="param-warnings"></div>
      <details class="stable">
        <summary>稳定性检查草稿</summary>
        <p>依赖本步的检查点。编辑下方原文后，草稿独立保存，不再跟随本步参数。</p>
        <label>稳定性关键词<span class="entry"><input name="stableRoute" spellcheck="false"></span></label>
        <textarea name="stableRaw" aria-label="稳定性检查 GJF 原文" wrap="off" spellcheck="false"></textarea>
        <div class="stable-error" role="alert"></div>
        <div class="param-warnings stable-warnings"></div>
        <div class="stable-actions"><button class="follow">恢复联动</button><button class="export-stable">导出稳定性 GJF</button></div>
      </details>
    </div>`
  const name = $('[name=stepName]')
  name.value = step.name
  name.title = '重命名步骤 · ' + step.name
  $('.purpose').textContent = project.goal ? '研究目标 · ' + project.goal : ''
  $('.purpose').title = project.goal
  const task = $('[name=task]')
  const visualButton = $('[data-visual]')
  const auto = $('[name=autoResources]')
  task.add(new Option('自定义或未识别', ''))
  task.options[0].disabled = true
  for (const { value, label } of TASKS) task.add(new Option(label, value))
  for (const key of ['method', 'basis']) {
    const input = $('[name=' + key + ']')
    input.list.append(...fields[key][2].map(value => new Option(value, value)))
    input.onfocus = () => input.select()
  }
  const parent = project.steps.find(s => s.id === step.parentId)
  const children = project.steps.filter(s => s.parentId === step.id)
  const standalone = !step.originId && !step.parentId && !step.site && !children.length &&
    !project.steps.some(s => s.originId === step.id) && !project.records.length
  const detach = $('.detach-raw')
  const editor = $('[name=raw]')
  const stableEditor = $('[name=stableRaw]')
  const stableRoute = $('[name=stableRoute]')
  const error = $('.param-error')
  const restore = $('[data-restore-pending]')
  const pending = new Map()
  const resourceSliders = []
  const exportButton = $('.export-input')
  const stableButton = $('.export-stable')
  let text = '', stableText = '', parsed = parseInput(step)
  const original = parsed?.settings
  const current = () => parsed?.settings ?? step.settings
  let lastBasis = current().basis

  function switchMode(value) {
    el.dataset.panelMode = value
    for (const button of el.querySelectorAll('button[data-mode]')) button.setAttribute('aria-pressed', button.dataset.mode === value)
    editor.readOnly = value !== 'raw' || !!step.visual
    $('.preview-head strong').textContent = editor.readOnly ? 'GJF 预览' : 'GJF 原文'
    $('.param-content').scrollTop = 0
    $('.stable').open = value === 'advanced'
  }
  for (const button of el.querySelectorAll('button[data-mode]')) button.onclick = () => {
    if (checkPending(el, notify)) switchMode(button.dataset.mode)
  }
  switchMode(mode)

  function syncValue(input, value) {
    if (document.activeElement !== input && !pending.has(input)) input.value = value ?? ''
  }

  function updateStable() {
    const available = canFollow(step, parsed)
    const next = children.map(s => s.name)
    if (available) next.push('稳定性检查草稿')
    $('.param-refs').textContent = '取自 · ' + (parent?.name ?? (step.parentId ? '来源缺失' : '初始结构')) +
      '\n用于 · ' + (next.join('、') || '无后续步骤')
    $('.stable').hidden = !available
    if (!available) {
      stableButton.disabled = true
      stableText = ''
      syncValue(stableEditor, stableText)
      return
    }
    const independent = parseInput(step.stable)
    stableRoute.closest('label').hidden = !!independent
    $('.follow').hidden = !independent
    $('.stable-warnings').textContent = independent?.issues.filter(x => !independent.errors.includes(x)).join('\n') ?? ''
    syncValue(stableRoute, step.stable.route)
    let issue = ''
    try {
      if (exportButton.disabled) throw new Error('请先修复本步输入。')
      stableText = stabilityInput(step, parsed, independent)
    } catch (e) {
      stableText = step.stable.raw
      issue = e.message
    }
    stableButton.disabled = !!issue
    $('.stable-error').textContent = issue
    syncValue(stableEditor, stableText)
  }

  function refresh() {
    const settings = current()
    const noBasis = settings.method && !requiresBasis(settings.method)
    const fixedTheory = ['basis', 'amber', 'layers'].includes(step.visual?.id)
    const locked = !!step.visual || !!parsed?.locked.includes('route')
    const active = currentTask(settings)
    task.options[0].textContent = active.value ? '自定义或未识别' : active.label
    task.value = active.value
    task.disabled = locked || isComposite(settings.method)
    for (const button of el.querySelectorAll('[data-library]')) button.disabled = locked
    $('.param-shortcuts').hidden = !!step.visual
    $('.visual-summary').hidden = !step.visual
    $('.visual-summary strong').textContent = visualLabel(step)
    const scan = step.visual?.id === 'scan'
    const canDetach = standalone && !fromText(step.stable)
    $('.scan-note').hidden = !scan
    $('.scan-note').textContent = canDetach
      ? 'Z 矩阵无法与画布联动。转为原文后，需确认仅保留原文才能导出。'
      : 'Z 矩阵无法与画布联动。请保留专项，或导出 GJF 后单独编辑。'
    visualButton.title = parsed ? '保留原文，在独立副本上设置专项' : '约束、扫描、片段、基组与其他附加输入'
    auto.closest('label').hidden = !!parsed
    auto.checked = step.autoResources === true
    const changes = []
    for (const key of Object.keys(fields)) {
      const input = $('[name=' + key + ']')
      input.disabled = parsed?.locked.includes(key) || (key === 'basis' && noBasis) ||
        (step.visual?.id === 'checkpoint' && step.visual.state.source === 'all' && ['charge','multiplicity'].includes(key)) ||
        (!!step.visual && (key === 'route' || (fixedTheory && ['method', 'basis'].includes(key))))
      if (key === 'basis') input.placeholder = noBasis ? '无需基组' : '搜索或输入'
      if (key === 'method') input.placeholder = '搜索或输入'
      syncValue(input, settings[key])
      if (original && original[key] !== settings[key]) {
        changes.push(`${fields[key][0]} ${original[key] ?? '未指定'} → ${settings[key] ?? '未指定'}`)
      }
    }
    for (const slider of resourceSliders) slider.refresh()
    $('.param-changes').textContent = changes.length ? '本次修改 · ' + changes.join('，') : ''
    const origin = parsed?.allCheck ? '几何、电荷与多重度取自检查点 · Geom=AllCheck' : '原文联动 · 表单仅修改首段'
    const note = parsed && !parsed.mol && step.mol.atoms.length ? '。画布保留上次结构，未从本次原文读取坐标。' : ''
    $('.param-origin').textContent = parsed ? origin + note : step.visual?.id === 'checkpoint'
      ? '提交时指定检查点。' + (step.visual.state.source === 'all' ? '实际几何、电荷和多重度以检查点为准。' :
        step.visual.state.source === 'geometry' ? '实际几何以检查点为准。' : '使用本步坐标和检查点初猜。') : ''
    let issue = ''
    try {
      text = checkedInput(step, parsed)
    } catch (e) {
      text = step.raw
      issue = e.message
      if (!step.visual && !parsed && !step.rawConflict) {
        try { text = draftGjf(step.mol, settings, stem(step)) } catch { /* 未提供足够信息时只显示明确的输入错误。 */ }
      }
    }
    error.textContent = issue
    exportButton.disabled = !!issue
    $('[data-visual-raw]').disabled = !!issue || (scan && !canDetach)
    detach.hidden = !(canDetach && step.rawConflict && parsed?.geometrySource === 'explicit' &&
      !parsed.mol && !parsed.errors.length && step.mol.atoms.length)
    if (detach.hidden) detach.open = false
    const warnings = parsed?.issues.filter(x => !parsed.errors.includes(x)) ?? []
    if (parsed && !locked && settings.method && settings.route != null) {
      warnings.push(...reviewParameters(settings).errors)
    }
    if (!canFollow(step, parsed) && step.stable && fromText(step.stable)) {
      warnings.push('保留了原有的稳定性草稿，当前任务不使用该后续步骤。')
    }
    $('.param-warnings').textContent = [...new Set(warnings)].join('\n')
    syncValue(editor, text)
    updateStable()
    showPending()
  }

  function commit(patch) {
    onPatch(patch)
    step = { ...step, ...patch, settings: { ...step.settings, ...patch.settings }, stable: { ...step.stable, ...patch.stable } }
  }

  function applyText(raw) {
    const next = parseInput({ raw, rawEdited: true })
    const patch = textPatch(step, raw, next)
    if (step.visual) patch.visual = null
    if (step.autoResources) patch.autoResources = false
    commit(patch)
    parsed = next
  }

  function showPending() {
    restore.hidden = !pending.size
    if (!pending.size) return
    error.textContent = '未写入 · ' + [...pending.values()].join(' · ')
    exportButton.disabled = stableButton.disabled = true
  }

  // 失焦、修改其他字段、回填预览都不能丢掉被拒绝的输入。
  function bindEdit(input, write, update = refresh) {
    input.oninput = () => {
      if (input.readOnly) return
      const hadPending = !!pending.size
      try {
        write()
        input.removeAttribute('aria-invalid')
        pending.delete(input)
      } catch (e) {
        input.setAttribute('aria-invalid', 'true')
        pending.set(input, e.message)
        for (const slider of resourceSliders) slider.refresh()
        showPending()
        if (!hadPending) onPending?.()
        return
      }
      if (hadPending) refresh()
      else update?.()
      if (hadPending && !pending.size) onPending?.()
    }
  }

  restore.onclick = () => {
    for (const input of pending.keys()) {
      input.blur()
      input.removeAttribute('aria-invalid')
    }
    pending.clear()
    name.value = step.name
    refresh()
    onPending?.()
  }

  // 参数库、专项和恢复联动会成组改写字段，先让用户处理未写入内容。
  $('.param-content').addEventListener('click', event => {
    const button = event.target.closest('button')
    if (button && button !== restore && !checkPending(el, notify)) {
      event.preventDefault()
      event.stopPropagation()
    }
  }, true)

  visualButton.onclick = async () => {
    try {
      if (parsed) {
        if (!parsed.mol?.atoms.length || step.rawConflict || mappingConflict(step, parsed)) {
          throw new Error('请先核对原文中的显式坐标，确保与画布结构一致。')
        }
        if (!onVisualCopy) throw new Error('请先创建独立结构副本，保留现有原文。')
        await onVisualCopy(step)
        return
      }
      const steps = project.steps.map(s => s.id === step.id ? step : s)
      await openVisual({
        step, project: { ...project, steps }, ids: getSelection(),
        onApply(patch) {
          if (!el.contains(visualButton)) throw new Error('步骤已切换，请重新打开专项设置。')
          commit(patch)
          refresh()
        },
      })
    } catch (e) { notify(e.message) }
  }
  $('[data-visual-remove]').onclick = () => {
    try {
      const { route, method, basis } = step.visual.original
      commit({ visual: null, settings: { route, method, basis } })
      lastBasis = basis
      switchMode(el.dataset.panelMode)
      refresh()
    } catch (e) { notify(e.message) }
  }
  $('[data-visual-raw]').onclick = () => {
    try {
      applyText(text)
      switchMode('raw')
      refresh()
    } catch (e) { notify(e.message) }
  }
  auto.onchange = () => {
    if (!checkPending(el, notify)) { auto.checked = step.autoResources === true; return }
    try { commit({ autoResources: auto.checked }) }
    catch (e) { auto.checked = step.autoResources === true; notify(e.message) }
  }

  $('.detach-raw button').onclick = () => {
    if (detach.hidden || !detach.open) return
    commit({ mol: { atoms: [], bonds: [] }, rawConflict: '' })
    refresh()
  }

  function setSettings(changes) {
    const before = current()
    const settings = { ...changes }
    if (settings.method && !requiresBasis(settings.method)) {
      settings.basis = ''
    } else if (settings.method && before.method && !requiresBasis(before.method) && !settings.basis) {
      if (lastBasis) settings.basis = lastBasis
      else if (parsed) throw new Error('请在参数库同时选择方法和基组。')
    }
    for (const key of Object.keys(settings)) {
      if (before[key] === settings[key]) delete settings[key]
    }
    if (!Object.keys(settings).length) return
    if (parsed) applyText(patchGjf(step.raw, settings))
    else if (step.autoResources && ('cores' in settings || 'memMB' in settings)) commit({ settings, autoResources: false })
    else commit({ settings })
    if (current().basis) lastBasis = current().basis
  }

  bindEdit(name, () => {
    if (!name.value.trim()) throw new Error('请填写步骤名称。')
    commit({ name: name.value })
    name.title = '重命名步骤 · ' + step.name
  }, null)
  task.onchange = () => {
    if (!checkPending(el, notify)) { task.value = currentTask(current()).value; return }
    try {
      setSettings({ route: setTask(current().route ?? '', task.value) })
      refresh()
    }
    catch (e) {
      task.value = currentTask(current()).value
      notify(e.message)
    }
  }
  for (const button of el.querySelectorAll('[data-library]')) {
    button.onclick = () => {
      const { method, basis, route } = current()
      openMethods({
        method: method ?? '', basis: basis ?? '', route: route ?? '', search: button.dataset.library,
        onApply(changes) {
          if (!el.contains(button)) throw new Error('步骤已切换，请重新打开参数库。')
          setSettings(changes)
          refresh()
        },
      })
    }
  }

  for (const input of el.querySelectorAll('.param-fields input')) {
    bindEdit(input, () => {
      if (input.value === '' && (current()[input.name] ?? '') === '') return
      setSettings({ [input.name]: fieldValue(input) })
    })
    input.onblur = () => syncValue(input, current()[input.name])
  }
  for (const key of ['cores','memMB']) {
    const input = $('[name=' + key + ']')
    const unit = key === 'cores' ? '核' : 'MB'
    resourceSliders.push(fineSlider(input, {
      row:input.closest('.entry'), label:fields[key][0], unit,
      bounds(value) {
        if (pending.size) throw Error('请先修正未写入的参数。')
        fieldValue(input)
        const max = manualLimit(getCapacity?.(),key)
        if (!Number.isSafeInteger(max)) throw Error('未取得本机预算，可直接输入。')
        if (max < 1) throw Error('本机内存预算不足。')
        if (max === 1) throw Error('本机上限为 1 ' + unit + '，请直接输入。')
        return { min:1, max, step:1, message:value > max ? '当前值超过本机预算，已保留手输值。' : '' }
      },
    }))
  }
  bindEdit(editor, () => applyText(rawValue(text, editor.value)))
  bindEdit(stableRoute, () => commit({ stable: { route: stableRoute.value } }), updateStable)
  bindEdit(stableEditor, () => commit({ stable: { raw: rawValue(stableText, stableEditor.value), rawEdited: true } }), updateStable)
  $('.follow').onclick = () => {
    commit({ stable: { raw: '', rawEdited: false } })
    updateStable()
  }
  async function save(stable) {
    try {
      const filename = stem(step) + (stable ? '-stable.gjf' : '.gjf')
      await onExport(filename, stable ? stableText : text)
    } catch (e) {
      notify(e.message)
    }
  }
  exportButton.onclick = () => save(false)
  stableButton.onclick = () => save(true)
  refresh()
}
