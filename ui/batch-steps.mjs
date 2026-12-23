import {validateProject} from './flow.mjs'
import {parseGjf, patchGjf, requiresBasis, routeTokens, routeWords, isOniom} from './gjf.mjs'
import {BASES, METHODS, SOLVENTS, reviewParameters, setParameter} from './methods.mjs'
import {getInput, supportsStability} from './panels.mjs'
import {visualLabel, visualPatch} from './visual.mjs'

const methods = METHODS.filter(name => name !== 'AMBER')
const specialBasis = /^(?:Gen(?:ECP)?|ChkBasis(?:Set)?)$/i
const bases = BASES.filter(name => !specialBasis.test(name))
const solvents = SOLVENTS.filter(([name]) => name !== 'Generic')
const models = /^(?:SMD|PCM|IEFPCM|CPCM)$/i
const rawInput = step => Boolean(step?.raw || step?.rawEdited)
const same = (a,b) => a?.toLowerCase() === b?.toLowerCase()
const keyword = token => /^scrf\b/i.test(token.text)
const fields = ['method','basis','route']
const sameInput = (parsed,settings) => [...fields,'charge','multiplicity'].every(
  key => (parsed.settings[key] ?? null) === settings[key])

function solvation(route) {
  if (typeof route !== 'string') throw new Error('请先核对计算关键词。')
  const words = routeTokens(route)
  const tokens = words.filter(keyword)
  if (tokens.length > 1 || words.some(t => /^solvent\b/i.test(t.text)))
    throw new Error('SCRF 重复或溶剂写在模型之外，请在本步核对。')
  const token = tokens[0]
  if (!token) return {label:'气相'}
  const body = token.text.replace(/^scrf\s*=?\s*/i,'')
  const options = routeWords(body.startsWith('(') && body.endsWith(')') ? body.slice(1,-1) : body)
  const names = options.filter(w => /^solvent\b/i.test(w))
  const name = names[0]?.match(/^solvent=([\w-]+)$/i)?.[1]
  const choices = options.filter(w => models.test(w))
  if (choices.length > 1 || !options.length && !/^scrf$/i.test(token.text) ||
      /(?:=\s*$|=\s*[,)]|,\s*,)/.test(token.text))
    throw new Error('SCRF 模型冲突或选项不完整，请在本步核对。')
  if (names.length > 1 || names.length && (!name || /^(?:[a-z]|\d+)$/i.test(name)))
    throw new Error('SCRF 中溶剂名称不明确，请在本步核对。')
  const label = (name || 'Water（默认）') + ' · ' + (choices[0] || '默认模型')
  return {token,name,label,options}
}

// setParameter 在参数库中是切换操作。批量指定相同溶剂必须保持原文。
function changeSolvent(route, target) {
  const {token,options,name} = solvation(route)
  if (token && (same(name,'Generic') || options.some(w => /^read(?:radii|atoms)?\b/i.test(w))))
    throw new Error('SCRF 关联独立溶剂参数段，请在本步修改。')
  if (target !== 'gas') {
    if (!solvents.some(([value]) => value === target)) throw new Error('请从列表选择溶剂。')
    return same(name,target) ? route : setParameter(route,'SCRF=Solvent=' + target)
  }
  if (!token) return route
  if (options.some(w => !models.test(w) && !/^solvent=/i.test(w)))
    throw new Error('切换气相会移除其他 SCRF 选项，请在本步核对。')
  const before = route.slice(0,token.start), after = route.slice(token.end)
  return /[^\s,]/.test(before) ? before.replace(/[\s,]+$/,'') + after : after.replace(/^[\s,]+/,'')
}

function display(settings) {
  const {method,basis,route} = settings
  return {method, basis, solvent:solvation(route).label}
}

function describe(step) {
  const raw = rawInput(step)
  const notes = []
  if (rawInput(step.stable)) notes.push('独立稳定性原文不变，请复核关联')
  if (step.visual) notes.push(visualLabel(step) + ' · 保留专项输入')
  let locked = '', settings = step.settings
  let fromCheckpoint = step.visual?.id === 'checkpoint' && step.visual.state.source === 'all'
  try {
    if (step.rawConflict) throw new Error('原文冲突 · ' + (typeof step.rawConflict === 'string' ? step.rawConflict : '请核对画布'))
    if (raw) {
      const parsed = parseGjf(step.raw)
      settings = parsed.settings
      fromCheckpoint = parsed.allCheck
      if (parsed.errors.length) throw new Error(parsed.errors[0])
      if (fields.some(key => parsed.locked.includes(key)))
        throw new Error('关键词含注释、外部引用或无法定位，请单独编辑。')
      if ((!parsed.mol && !parsed.validScan && !['Check','AllCheck'].includes(parsed.geometrySource)) ||
          parsed.mol?.connectivityUnresolved || !parsed.allCheck && parsed.locked.includes('charge'))
        throw new Error('无法核对坐标、连接表或电荷与多重度，请单独编辑。')
      if (!sameInput(parsed,step.settings))
        throw new Error('原文和当前表单不一致，请单独核对。')
      getInput(step)
      notes.unshift(/^\s*--link1--\s*$/im.test(step.raw) ? '仅改首段，保留 Link1' : 'GJF 原文仅改首段')
    }
    if (step.visual) getInput(step)
  } catch (e) {
    locked = (raw ? '原文只读 · ' : '') + e.message
  }
  let before
  try { before = display(settings) } catch (e) {
    locked ||= e.message
    before = {method:settings.method,basis:settings.basis,solvent:'待核对'}
  }
  const electronic = fromCheckpoint ? '电子态来自检查点' :
    '电荷 ' + (settings.charge ?? '—') + ' · 多重度 ' + (settings.multiplicity ?? '—')
  return {id:step.id, name:step.name, raw, locked, before, electronic, note:notes.join(' · ')}
}

function preset(list, value, label) {
  const match = list.find(item => same(item,value))
  if (!match) throw new Error('请选择参数库中的' + label + '，自定义项请在本步填写。')
  return match
}

function updated(step, {method,basis,solvent}) {
  const old = step.settings
  const settings = {...old}
  if (method) settings.method = preset(methods,method,'方法')
  if (basis) settings.basis = preset(bases,basis,'基组')
  else if (method && !requiresBasis(settings.method)) settings.basis = ''
  if (solvent) settings.route = changeSolvent(old.route,solvent)
  const changes = fields.filter(k => settings[k] !== old[k])
  if (!changes.length) return step
  const words = routeWords(old.route)
  if (changes.includes('route') && solvent !== 'gas' && words.some(w => /^counterpoise\b/i.test(w)))
    throw new Error('Counterpoise 不能与 SCRF 合并，请单独核对片段输入。')
  if (isOniom(old.method) || /^AMBER$/i.test(old.method) ||
      (changes.includes('basis') && (specialBasis.test(old.basis) ||
        words.some(w => /^(?:gen(?:ecp)?|extrabasis|pseudo(?:potential)?|chkbasis(?:set)?)\b/i.test(w)))) ||
      (['basis','layers','amber'].includes(step.visual?.id) && changes.some(k => k !== 'route')))
    throw new Error('方法或基组关联专项输入段，请在本步核对。')
  if (!settings.method || requiresBasis(settings.method) && !settings.basis)
    throw new Error('请补全方法与基组。')
  if (/^RHF$/i.test(settings.method) && settings.multiplicity !== 1)
    throw new Error('RHF 需要单重态，本步多重度保持不变。')
  const {errors} = reviewParameters(settings)
  if (errors.length) throw new Error(errors.join(' · '))

  const candidate = {...step,settings}
  if (rawInput(step)) {
    candidate.raw = patchGjf(step.raw,Object.fromEntries(changes.map(k => [k,settings[k]])))
    const parsed = parseGjf(candidate.raw)
    if (parsed.errors.length || !sameInput(parsed,settings))
      throw new Error('修改后的原文未通过回读，请在本步核对。')
  }
  if (step.visual) {
    // 专项从 original.route 生成关键词。只替换其中的 SCRF，仍由原表单生成独立段。
    if (changes.includes('route')) {
      const {id,state,original} = step.visual
      const route = changeSolvent(original.route,solvent)
      candidate.visual = {...step.visual,original:{...original,route}}
      const rebuilt = visualPatch(candidate,id,state)
      const signature = text => routeWords(text).sort().join(' ')
      if (signature(rebuilt.settings.route) !== signature(settings.route))
        throw new Error('专项会改变其他关键词，请在本步核对。')
      settings.route = rebuilt.settings.route
    }
    getInput(candidate)
  }
  return candidate
}

// 仅派生有变动的步骤。保留项目版本、选中项、历史记录、锁定和依赖关系。
export function createBatch(project) {
  const source = project.steps.map(describe)
  const valid = new Set(source.map(row => row.id))
  function preview(ids, patch, approvedRaw = []) {
    const selected = new Set(ids), approved = new Set(approvedRaw)
    for (const id of selected) if (!valid.has(id)) throw new Error('步骤已改变，请重新打开批量修改。')
    const steps = [...project.steps]
    let changed = 0, conflicts = 0
    const rows = source.map((item,index) => {
      const row = {...item,selected:selected.has(item.id),after:item.before,issue:item.locked}
      if (!row.selected) return row
      const step = project.steps[index]
      try {
        if (item.locked) throw new Error(item.locked)
        if (item.raw && !approved.has(item.id)) throw new Error('请逐步确认是否允许修改 GJF 原文首段。')
        const next = updated(step,patch)
        if (next !== step) {
          row.after = display(next.settings)
          if (supportsStability(step) && !supportsStability(next))
            row.note = [row.note,'修改后无法联动稳定性检查'].filter(Boolean).join(' · ')
          steps[index] = next
          changed++
        }
      } catch (e) { row.issue = e.message; conflicts++ }
      return row
    })
    let applied = false
    function commit(apply) {
      if (conflicts) throw new Error('请先处理所选步骤的冲突。')
      if (!changed) throw new Error('没有可应用的更改。')
      if (applied) throw new Error('已应用这次修改。')
      applied = true
      return apply(validateProject({...project,steps}))
    }
    return {rows, selected:selected.size, changed, conflicts, commit}
  }
  const formIds = source.filter(row => !row.raw && !row.locked).map(row => row.id)
  return {preview,formIds}
}

function node(tag, text, className) {
  const element = document.createElement(tag)
  if (className) element.className = className
  if (text != null) element.textContent = text
  return element
}

function diff(cell, before, after) {
  const value = x => x === '' && cell.dataset.field === 'basis' ? '无需基组' : x || '未识别'
  if (before === after) cell.textContent = value(before)
  else cell.replaceChildren(node('del',value(before)),node('ins','→ ' + value(after)))
}

function stepRow(row,index) {
  const tr = node('tr')
  const heading = node('th')
  heading.scope = 'row'
  const label = node('label')
  const choice = node('input')
  choice.type = 'checkbox'
  choice.disabled = Boolean(row.locked)
  choice.dataset.batchStep = row.id
  const name = node('span')
  name.append(node('b',(index+1) + ' · ' + row.name),node('small',row.electronic))
  if (row.raw && !row.locked) name.append(node('small','勾选允许改原文首段','bs-raw'))
  label.append(choice,name)
  heading.append(label)
  const cells = ['method','basis','solvent'].map(key => {
    const cell = node('td')
    cell.dataset.field = key
    return cell
  })
  const status = node('td',null,'bs-note')
  tr.append(heading,...cells,status)
  function render(item) {
    choice.checked = item.selected
    tr.classList.toggle('bs-selected',item.selected)
    tr.classList.toggle('bs-conflict',!!item.issue)
    for (const cell of cells) {
      const key = cell.dataset.field
      diff(cell,item.before[key],item.after[key])
    }
    status.replaceChildren()
    if (item.issue) status.append(node('strong',item.issue))
    if (item.note) status.append(node('span',item.note))
    if (!item.issue && !item.note) status.textContent = item.after === item.before ? '保持原值' : '仅改表单'
  }
  return {tr,choice,render}
}

export function openBatch({project,apply,notify}) {
  const batch = createBatch(project)
  const dialog = node('dialog',null,'batch-steps')
  dialog.setAttribute('aria-label','批量修改计算参数')
  dialog.innerHTML = [
    '<div class="bs-head"><h2>批量修改计算参数</h2><button type="button" data-batch-reset>还原参数</button></div>',
    '<div class="bs-parameters">',
      '<label>方法<input type="search" name="batchMethod" list="batch-methods" placeholder="保持各步原值" spellcheck="false" autocomplete="off" autofocus></label>',
      '<label>基组<input type="search" name="batchBasis" list="batch-bases" placeholder="保持各步原值" spellcheck="false" autocomplete="off"></label>',
      '<label>溶剂<select name="batchSolvent"><option value="">保持各步原值</option><option value="gas">气相 · 移除 SCRF</option></select></label>',
      '<datalist id="batch-methods"></datalist><datalist id="batch-bases"></datalist>',
    '</div>',
    '<div class="bs-toolbar"><strong></strong><button type="button" data-batch-all>全选表单</button>',
      '<button type="button" data-batch-clear>清空选择</button><small>保留各步电荷、多重度及独立输入段</small></div>',
    '<div class="bs-list"><table aria-label="各步参数差异"><thead><tr>',
      '<th scope="col">步骤与电子态</th><th scope="col">方法</th><th scope="col">基组</th><th scope="col">溶剂与模型</th><th scope="col">输入核对</th>',
    '</tr></thead><tbody></tbody></table></div>',
    '<div class="bs-foot"><p role="status" aria-live="polite"></p><button type="button" data-batch-cancel>取消</button>',
      '<button type="button" data-batch-apply class="primary" disabled>应用修改</button></div>'
  ].join('')
  const $ = selector => dialog.querySelector(selector)
  const method = $('[name=batchMethod]'), basis = $('[name=batchBasis]'), solvent = $('[name=batchSolvent]')
  const confirm = $('[data-batch-apply]'), status = $('[role=status]')
  for (const [key,list] of [['#batch-methods',methods],['#batch-bases',bases]])
    for (const value of list) $(key).append(new Option(value,value))
  for (const [value,label] of solvents) solvent.append(new Option(label + ' · ' + value,value))

  const selected = new Set(batch.formIds.includes(project.activeId) ? [project.activeId] : [])
  const approved = new Set()
  const rows = batch.preview([],{}).rows.map((row,index) => {
    const current = stepRow(row,index)
    current.choice.addEventListener('change',() => {
      const action = current.choice.checked ? 'add' : 'delete'
      selected[action](row.id)
      if (row.raw) approved[action](row.id)
      refresh()
    })
    $('tbody').append(current.tr)
    return current
  })
  let preview, busy = false, priorBasis = ''
  function refresh() {
    const target = method.value.trim()
    const free = Boolean(target) && !requiresBasis(target)
    if (basis.disabled !== free) {
      if (free) { priorBasis = basis.value; basis.value = '' }
      else basis.value = priorBasis
      basis.disabled = free
      basis.placeholder = free ? '无需独立基组' : '保持各步原值'
    }
    preview = batch.preview(selected,{method:target,basis:basis.value.trim(),solvent:solvent.value},approved)
    preview.rows.forEach((row,index) => rows[index].render(row))
    $('.bs-toolbar strong').textContent = '已选 ' + preview.selected + ' / ' + rows.length + ' 步'
    $('[data-batch-all]').disabled = batch.formIds.every(id => selected.has(id))
    $('[data-batch-clear]').disabled = !selected.size
    $('[data-batch-reset]').disabled = !method.value && !basis.value && !solvent.value
    const {changed,conflicts} = preview
    confirm.disabled = busy || !!conflicts || !changed
    confirm.textContent = changed && !conflicts ? '应用到 ' + changed + ' 步' : '应用修改'
    status.classList.toggle('bs-error',!!conflicts)
    status.textContent = conflicts ? conflicts + ' 步有冲突，请调整参数或取消勾选。' :
      rows.every(r => r.choice.disabled) ? '所有步骤均为只读，请先核对标明的冲突。' :
      !selected.size ? '请勾选步骤。GJF 原文需逐步确认。' :
      !changed ? '尚无变化。可从列表选择方法、基组或溶剂。' :
      '将修改 ' + changed + ' 步' + (approved.size ? '，已授权 ' + approved.size + ' 份原文' : '') + '。可一次撤销。'
  }
  $('[data-batch-all]').onclick = () => {
    for (const id of batch.formIds) selected.add(id)
    refresh()
  }
  $('[data-batch-clear]').onclick = () => {
    selected.clear()
    approved.clear()
    refresh()
  }
  $('[data-batch-reset]').onclick = () => {
    method.value = basis.value = solvent.value = priorBasis = ''
    refresh()
    method.focus()
  }
  method.oninput = basis.oninput = solvent.onchange = refresh
  $('[data-batch-cancel]').onclick = () => dialog.close()
  confirm.onclick = async () => {
    if (busy || confirm.disabled) return
    busy = true
    confirm.disabled = true
    const plan = preview
    try {
      await plan.commit(apply)
    } catch (e) {
      busy = false
      refresh()
      status.textContent = e.message || String(e)
      status.classList.add('bs-error')
      return
    }
    dialog.close()
    notify?.('已修改 ' + plan.changed + ' 步，可一次撤销。')
  }
  dialog.addEventListener('keydown',e => e.stopPropagation())
  dialog.addEventListener('close',() => dialog.remove(),{once:true})
  refresh()
  document.body.append(dialog)
  dialog.showModal()
  return dialog
}
