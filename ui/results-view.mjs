import {
  compareRecords, readResult, verifyStep, evidenceLabels, resultsCSV, removeRecord, isSinglePoint, isGeometryAvailable,
  frequencyIssue, HARTREE_TO_KJ_MOL
} from './results.mjs'
import { atomLabels } from './molecule.mjs'
import { icon } from './icons.mjs'
import { projectStepIssues } from './flow.mjs'
import { renderThermo, selectReference } from './thermo-view.mjs'

async function digest(text) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
}

export async function importLogs(records, files) {
  if (!files?.length) return records
  const next = records.slice()
  for (const { path, text } of files) {
    const hash = await digest(text)
    let found = false
    for (const [i, record] of next.entries()) {
      if (record.source !== path) continue
      const same = hash === record.digest
      found ||= same
      if (same) next[i] = await readResult(text,path,record)
      else if (record.available) next[i] = { ...record, available: false }
    }
    if (!found) next.push({ ...await readResult(text,path), digest: hash })
  }
  return next
}

export function checkSteps(records, steps, issues = projectStepIssues(steps)) {
  const byId = new Map(steps.map(s => [s.id, s]))
  return records.map(record => {
    const step = byId.get(record.stepId)
    const stepIssue = !record.stepId ? '' : issues.get(record.stepId) ||
      (step ? verifyStep(record, step) : '关联步骤已移除，请重新核对来源')
    return { ...record, stepIssue, originId: step?.originId ?? '', site: step?.site ?? null }
  })
}

export function linkRecord(records, id, patch, active) {
  const current = records.find(r => r.id === id)
  if (!current) throw new Error('找不到这条历史记录')
  const edited = { ...current, ...patch, active }
  const next = records.map(r => {
    if (r === current) return edited
    if (active && r.active && r.branch === edited.branch) return { ...r, active: false }
    return r
  })
  if (active) {
    const row = compareRecords(next).rows.find(row => row.record.id === id)
    if (row.state !== 'eligible') throw new Error(row.reason || '尚不符合选用条件')
  }
  return next
}

const viewByProject = new WeakMap()
const runLabel = { normal: '正常结束', error: '错误结束', interrupted: '中断' }
const stateLabel = { eligible: '已选用', review: '待复核', excluded: '已排除', evidence: '核验证据' }
const stableLabel = { stable: '波函数稳定', unstable: '波函数不稳定', unknown: '稳定性待核' }
const show = (value, unit = '') => value == null || value === '' ? '—' : value + unit
const energy = (value, digits = 6) => Number.isFinite(value) ? value.toFixed(digits) : '—'

function tag(name, className = '', ...children) {
  const el = document.createElement(name)
  if (className) el.className = className
  el.append(...children)
  return el
}

function button(label, handler, className = '') {
  const el = tag('button', className, label)
  el.type = 'button'
  el.onclick = handler
  return el
}

function selector(choices, value) {
  const el = tag('select')
  if (value && !choices.some(([id]) => id === value)) choices.push([value, '引用失效 · ' + value])
  for (const [id, name] of choices) el.add(new Option(name, id))
  el.value = value || ''
  return el
}

function summary({ delta, reason, rows, absoluteReason }, select) {
  const value = delta == null ? '—' : (delta > 0 ? '+' : '') + delta.toFixed(3)
  const formula = tag('div', 'r-formula')
  if (delta == null) formula.append(reason || '请先选择参照 A 和比较 B')
  else {
    const picked = branch => rows.find(row => row.state === 'eligible' && row.record.branch === branch).record
    const a = picked('A'), b = picked('B')
    const term = r => button('(' + energy(r.enthalpy) + ')', () => select(r, 'enthalpy'), 'r-link')
    formula.append('[', term(b), ' − ', term(a), '] Hartree × ', String(HARTREE_TO_KJ_MOL), ' kJ/mol/Hartree',
      tag('div', 'r-hint', a.method + '/' + a.basis + ' · ' + (a.phase === 'gas' ? '气相' : a.phase) +
        ' · ' + show(a.temperature, ' K') + ' · ' + show(a.pressure, ' atm') + ' · 共同母体与 H· 项相消'))
  }
  const absolute = tag('div', 'r-hint', '绝对解离焓 · kJ/mol')
  for (const { record, absolute: result } of rows) {
    if (result != null && ['A','B'].includes(record.branch)) absolute.append(' ', button(record.branch + ' ' + energy(result, 3),
      () => select(record, 'enthalpy'), 'r-link'))
  }
  if (absoluteReason) absolute.append(tag('div','',absoluteReason))
  else if (!absolute.children.length) absolute.append(tag('div','','见多位点热化学对照'))
  return tag('section', 'r-summary',
    tag('div', 'r-delta', tag('span', '', '解离焓差 B − A'), tag('strong', '', value), ' kJ/mol'),
    formula, absolute)
}

function scientific(row) {
  const r = row.record
  if (r.kind === 'stability') return stableLabel[r.stability]
  if (isSinglePoint(r)) return r.electronic == null ? '单点 · 未见电子能' : '单点 · 已读 SCF'
  if (r.branch === 'H·' && row.state === 'eligible') return '氢原子 · 无振动模式'
  if (r.maxSteps) return r.maxSteps + ' 步停止'
  if (!r.optimized) return '未确认收敛'
  const issue = frequencyIssue(r)
  if (issue) return issue
  if (r.imaginary.length) return r.imaginary.length + ' 个虚频'
  return '收敛 · 无虚频'
}

function resultList(rows, select, remove) {
  const body = tag('tbody')
  const headings = ['输出文件', '角色', '运行状态', '科学检查', '对照资格', '焓 / Hartree', '电子能 / Hartree']
  const header = tag('tr', '', ...headings.map(label => tag('th', '', label)), tag('th', 'r-remove-cell', '操作'))
  for (const row of rows) {
    const r = row.record
    const name = button(r.label, () => select(r), 'r-name')
    name.title = r.source
    const numeric = (key, digits) => tag('td', 'r-energy', r[key] == null || (key === 'enthalpy' && r.unit !== 'Hartree') ? '—' :
      button(energy(r[key], digits), () => select(r, key), 'r-link'))
    let state = stateLabel[row.state]
    if (!r.available) state = '来源失效'
    else if (row.reason === '尚未确认分支及来源') state = '待关联'
    else if (row.reason === '尚未选用') state = '未选用'
    const qualification = tag('td', '', tag('span', 'r-state ' + row.state, state))
    qualification.title = row.reason || ''
    const trash = button('', () => remove(r), 'r-remove')
    trash.innerHTML = icon('trash')
    trash.title = '删除记录 · ' + r.label
    trash.setAttribute('aria-label', trash.title)
    trash.setAttribute('aria-haspopup', 'dialog')
    const tr = tag('tr', '',
      tag('td', '', name), tag('td', '', show(r.branch)), tag('td', '', runLabel[r.status]),
      tag('td', '', scientific(row)), qualification, numeric('enthalpy'), numeric('electronic', 8), tag('td', 'r-remove-cell', trash))
    tr.onclick = event => { if (!event.target.closest('button')) select(r) }
    tr.dataset.id = r.id
    body.append(tr)
  }
  return tag('div', 'r-list', tag('table', '', tag('thead', '', header), body))
}

function markRestored(list, id) {
  const row = Array.from(list.querySelectorAll('tbody tr')).find(tr => tr.dataset.id === id)
  if (!row) return
  const badge = tag('span', 'r-restored', '已恢复')
  row.cells[0].prepend(badge)
  row.scrollIntoView({block:'nearest', inline:'nearest'})
  setTimeout(() => badge.remove(), 1400)
}

function excerpts(evidence) {
  const result = document.createDocumentFragment()
  for (const [key, { line, text }] of Object.entries(evidence).sort((a,b) => a[1].line - b[1].line)) {
    const item = tag('div', 'r-excerpt', tag('span', '', (evidenceLabels[key] || key) + ' · 第 ' + line + ' 行'),
      tag('code', '', text))
    item.tabIndex = -1
    item.dataset.key = key
    result.append(item)
  }
  return result
}

function confirmAction(page, dialog, label, className) {
  return new Promise(resolve => {
    // The native close event may arrive a frame later. Settle the actual
    // choice in the click turn so an immediate navigation sees the edit.
    const finish = confirmed => {
      dialog.onclose = null
      if (dialog.open) dialog.close()
      dialog.remove()
      resolve(confirmed)
    }
    const cancel = button('取消', () => finish(false))
    cancel.autofocus = true
    dialog.append(tag('div', 'dialog-foot', cancel, button(label, () => finish(true), className)))
    page.append(dialog)
    dialog.onclose = () => finish(false)
    dialog.showModal()
  })
}

function confirmDeletion(page, record, affected, resetReference) {
  const title = '删除这条结果记录？'
  const dialog = tag('dialog', 'r-delete-dialog', tag('h2', '', title),
    tag('div', 'r-subject', tag('strong', '', record.label), tag('div', 'r-path', record.source)),
    tag('p', '', '仅从当前项目中移除，保留原始日志、计算文件和任务中心记录。'))
  dialog.setAttribute('aria-label', title)
  if (affected) dialog.append(tag('p', 'r-warning', '保留其余记录，其中 ' + affected + ' 条关联结果需重新核对才能选用。'))
  if (resetReference) dialog.append(tag('p', 'r-warning', '多位点参照将恢复为自动选择。'))
  return confirmAction(page, dialog, '删除记录', 'r-destructive')
}

function confirmGeometry(page, row) {
  const r = row.record
  const converged = r.status === 'normal' && r.optimized && !r.stopped
  const dialog = tag('dialog', 'r-copy', tag('h2', '', '从最后完整坐标建副本'),
    tag('p', '', r.label + ' · 第 ' + r.evidence.geometry.line + ' 行 · ' + r.geometry.length + ' 个原子'),
    tag('p', 'r-path', r.source))
  dialog.setAttribute('aria-label','从最后完整坐标建副本')
  if (!converged) {
    dialog.append(tag('p','r-warning',runLabel[r.status] + '，优化未确认收敛。只可作为恢复起点，不可用于科研结论。'))
  } else if (row.state !== 'eligible') {
    dialog.append(tag('p','r-warning',row.reason + '。仅用作起始结构，不可据此作出比较结论。'))
  }
  dialog.append(tag('p','','将根据本份日志中的坐标建立独立草稿。保留原始记录，不继承计算结果或提交作业。'))
  return confirmAction(page, dialog, '创建独立副本', 'r-primary')
}

function evidencePanel(row, rows, select, locate, geometry, research) {
  const r = row.record
  const title = tag('div', 'r-line', tag('h3', '', '原文与核验'), tag('span', 'r-hint', '日志摘录'))
  if (!r.available) title.append(button('重新定位', locate))
  const panel = tag('section', 'r-evidence', title, tag('div', 'r-path', r.source))
  if (geometry || research) {
    const actions=tag('div','r-record-actions')
    if (geometry) {
      const copy=button('从末态建副本',geometry)
      copy.disabled=!isGeometryAvailable(r)
      if (copy.disabled) copy.title='需要来源可核验的优化日志和完整坐标表'
      actions.append(copy)
    }
    if (research) {
      const open=button('科研分析',research)
      open.disabled=!r.available
      actions.append(open)
    }
    panel.append(actions)
  }
  if (!r.available) panel.append(tag('div', 'r-warning', '原件不可访问或内容已改变。请重新选择原日志。'))
  const linked = rows.find(item => item.record.id === row.stabilityId)?.record
  const facts = [
    [r.method, r.basis].filter(Boolean).join('/'), r.dispersion, r.phase === 'gas' ? '气相' : r.phase,
    show(r.temperature, ' K'), show(r.pressure, ' atm'), '电荷 ' + show(r.charge), '多重度 ' + show(r.multiplicity)
  ]
  panel.append(tag('p', '', facts.filter(Boolean).join(' · ')))
  const jump = (key, label, value, digits) => {
    if (value == null) return label + ' —'
    return button(label + ' ' + energy(value, digits), () => select(r, key), 'r-link')
  }
  panel.append(tag('div', 'r-metrics', jump('electronic', '电子能', r.electronic, 8),
    jump('zpe', '零点修正', r.zpe), 'Hartree'),
    tag('div', 'r-metrics', jump('enthalpy', '焓', r.enthalpy), jump('freeEnergy', '自由能', r.freeEnergy), r.unit))
  const frequencies = r.frequencies.length ? r.frequencies.join('，') + ' cm⁻¹' : '未见频率'
  const modes = tag('details', '', tag('summary', '', scientific(row) + ' · ' + r.frequencies.length + ' 个频率'),
    tag('p', '', frequencies))
  panel.append(tag('div', 'r-metrics', '⟨S²⟩ ' + show(r.spinBefore) + ' → ' + show(r.spinAfter),
    linked && linked.id !== r.id ? button('稳定性 · ' + linked.label, () => select(linked, 'stability'), 'r-link') :
      stableLabel[r.stability]), modes)
  if (r.steps.length > 1) {
    for (const [index, step] of r.steps.entries()) {
      panel.append(tag('details', '', tag('summary', '', '第 ' + (index + 1) + ' 步 · ' + runLabel[step.status]),
        excerpts(step.evidence)))
    }
  }
  panel.append(excerpts(r.evidence))
  if (!Object.keys(r.evidence).length) panel.append(tag('p', 'r-hint', '未识别到可定位的输出行'))
  return panel
}

function reviewPanel(row, records, steps, issues, commit, setDraft, draft) {
  const r = row.record
  const roles = [['', '未指定'], ['A', 'A · 参照'], ['B', 'B · 比较'], ['母体', '母体'], ['H·', 'H·'], ['other', '其他分支']]
  const other = r.branch && !roles.slice(0, -1).some(([id]) => id === r.branch)
  const role = selector(roles, other ? 'other' : r.branch)
  const custom = tag('input')
  custom.placeholder = '分支名'
  custom.value = other ? r.branch : ''
  custom.setAttribute('aria-label', '分支名')
  const warning = tag('div', 'r-warning')
  role.onchange = () => {
    custom.hidden = role.value !== 'other'
    const branch = custom.hidden ? role.value : custom.value.trim()
    const replaced = records.find(x => x.id !== r.id && x.active && x.branch === branch)
    warning.hidden = !replaced || r.kind === 'stability'
    warning.textContent = warning.hidden ? '' : '选用后将替换 ' + replaced.label + '，保留其记录。'
  }
  custom.oninput = role.onchange
  role.onchange()
  const origins = new Map()
  function siteName(s) {
    if (!s.site) return ''
    if (!origins.has(s.originId)) {
      const origin = steps.find(t => t.id === s.originId)
      origins.set(s.originId, origin && atomLabels(origin.mol))
    }
    const labels = origins.get(s.originId)
    return ' (' + (labels?.get(s.site.o) ?? s.site.o) + '–' + (labels?.get(s.site.h) ?? s.site.h) + ')'
  }
  const step = selector([['', '独立历史记录'], ...steps.map((s, i) =>
    [s.id, (i + 1) + ' · ' + s.name + siteName(s) +
      ' · ' + (issues.get(s.id) || verifyStep(r, s) || '层级与原子顺序相符')])], r.stepId)
  const previous = selector([['', '原作业'], ...records.filter(x => x.id !== r.id && x.kind === r.kind)
    .map(x => [x.id, show(x.branch) + ' · ' + x.source])], r.restartOf)
  const stability = selector([['', '自动核对唯一匹配'], ...records.filter(x => x.kind === 'stability')
    .map(x => [x.id, (x.available ? '' : '来源失效 · ') + x.source])], r.stabilityId)
  const review = tag('textarea')
  review.rows = 2
  review.value = r.review
  review.placeholder = '说明选用或排除理由，核对位点、共同参考、频率和自旋'
  const save = active => {
    const branch = role.value === 'other' ? custom.value.trim() : role.value
    commit({ branch, stepId: step.value, restartOf: previous.value, stabilityId: stability.value,
      review: review.value.trim() }, active)
  }
  const associate = button(r.active ? '排除' : '保存关联', () => save(false))
  const actions = tag('div', 'r-actions', associate)
  if (r.kind !== 'stability') actions.append(button('确认选用', () => save(true), 'r-primary'))
  const controls = [role, custom, step, previous, stability, review]
  const values = () => controls.map(el => el.value)
  const initial = values()
  function restore(data) {
    controls.forEach((el,i) => { el.value = data[i] })
    role.onchange()
    changed()
  }
  const reset = button('重置复核编辑', () => restore(initial))
  reset.hidden = true
  const pending = tag('div', 'r-warning', '保存关联后暂停选用，请复核后再确认。')
  pending.hidden = true
  const panel = tag('section', 'r-review', tag('div', 'r-line', tag('h3', '', '关联与复核'), reset),
    tag('div', 'r-reason', row.reason || stateLabel[row.state]),
    tag('div', 'r-fields', tag('label', '', '对照角色', role), custom, tag('label', '', '项目步骤', step)),
    ...(r.kind === 'stability' ? [] : [tag('label', '', '续算自', previous), tag('label', '', '稳定证据', stability)]),
    tag('label', '', '复核说明', review), warning, pending, actions)
  function changed() {
    const dirty = controls.some((el,i) => el.value !== initial[i] && (el !== custom || role.value === 'other'))
    reset.hidden = !dirty
    pending.hidden = !r.active || !dirty
    associate.textContent = r.active && !dirty ? '排除' : '保存关联'
    setDraft(dirty)
  }
  panel.oninput = panel.onchange = changed
  if (draft) restore(draft)
  return {panel, values}
}

export function renderResults(el, project, { onChange, openLogs, exportText, checkSources, onDraft, onGeometry, onResearch, island,
  camera, onCamera, cameraStepId, restoredRecordId }) {
  const { steps } = project
  const issues = projectStepIssues(steps)
  let records = project.records
  let rows, list, details, review
  const view = viewByProject.get(project) ?? {}
  viewByProject.set(project,view)
  const page = tag('section', 'results-page')
  const message = tag('div', 'r-message')
  message.setAttribute('role', 'status')
  let dirty = false
  function setDraft(next) {
    message.textContent = ''
    if (dirty === next) return
    dirty = next
    onDraft?.(dirty)
  }
  function blockDraft() {
    if (!dirty) return false
    message.textContent = '复核修改尚未提交。请先保存关联，或点击“重置复核编辑”放弃修改。'
    return true
  }
  const update = (next, id, transition) => {
    if (!el.contains(page)) return
    const changed = { ...project, records: next }
    const siteId = next.some(r => r.id === view.siteId && r.active) ? view.siteId : undefined
    // 确认操作已核对整批原件，只在本次同步重绘中复用。撤销或重新进入时必须再核对。
    const nextView = {...view,id,siteId,transition}
    viewByProject.set(changed,nextView)
    try { return onChange(changed)!==false }
    finally { delete nextView.transition }
  }
  async function run(task, committing = false) {
    if (page.inert || (!committing && blockDraft())) return
    message.textContent = ''
    const trigger = document.activeElement
    page.inert = true
    try { await task() }
    catch (err) { message.textContent = err.message || String(err) }
    finally {
      page.inert = false
      if (page.isConnected && page.contains(trigger)) trigger.focus({preventScroll:true})
    }
  }
  async function verified() {
    page.setAttribute('aria-busy','true')
    count.textContent = '正在核对 ' + records.length + ' 份日志…'
    let checked
    try {
      if (!checkSources) throw new Error('无法核对日志来源，已取消操作')
      checked = checkSteps(await checkSources(records),steps,issues)
    } catch (error) {
      if (el.contains(page)) draw(checkSteps(records.map(r => ({...r,available:false})),steps,issues))
      throw error
    } finally {
      page.removeAttribute('aria-busy')
      count.textContent = records.length + ' 条记录'
    }
    if (!el.contains(page)) return
    // 摘要匹配时原文不变。只刷新本页的核验状态，不写入项目或撤销栈。
    if (!list || checked.some((r,i) => r.available !== records[i].available)) draw(checked)
    return checked
  }
  const changeReference = id => run(async () => {
    const checked = await verified()
    if (!el.contains(page)) return
    update(selectReference(checked,id),view.id,'verified')
  })
  const openRecord = (id,copy) => run(async () => {
    const checked = await verified()
    if (!el.contains(page)) return
    const row = compareRecords(checked).rows.find(item=>item.record.id===id)
    const r = row?.record
    if (!r?.available || (copy && !isGeometryAvailable(r))) {
      update(checked,id,'verified')
      const notice = el.querySelector('.r-message')
      if (notice) notice.textContent = !r?.available ? '原件不可访问或已改变，请重新定位日志。' : '未核实本步优化的完整坐标。'
      return
    }
    if (!copy) return onResearch(r)
    if (await confirmGeometry(page,row) && el.contains(page)) return onGeometry(r)
  })
  const load = folder => run(async () => {
    const files = folder ? await openLogs({ folder: true }) : await openLogs()
    if (!files?.length || !el.contains(page)) return
    const next = await importLogs(records, files)
    const added = next.length-records.length
    if (update(next, next.find(r => r.source === files[0].path && r.available)?.id) && added)
      island?.push({kind:'import',state:'success',text:'已导入日志',detail:'项目新增 '+added+' 条记录。',key:'import:results'})
  })
  const download = button('导出 CSV', () => run(async () => {
    const checked = await verified()
    if (!el.contains(page)) return
    const original = checkSteps(project.records,steps,issues)
    const changed = checked.some((r, i) => JSON.stringify(r) !== JSON.stringify(original[i]))
    let failure
    try { await exportText('结果对照.csv', resultsCSV(checked)) }
    catch (error) { failure = error }
    if (!el.contains(page)) return
    if (changed) update(checked,view.id,'verified')
    if (failure) {
      const notice = el.querySelector('.r-message')
      if (notice) notice.textContent = '导出失败 · ' + (failure.message || String(failure))
    }
  }))
  download.disabled = !records.length
  const count = tag('span', 'r-hint', records.length + ' 条记录')
  const head = tag('div', 'r-head', tag('h2', '', '结果对照'), count,
    tag('div', 'r-actions', download, button('导入目录', () => load(true)), button('导入日志', () => load(false), 'r-primary')))
  page.append(head, message)
  el.replaceChildren(page)
  function afterRemoval() {
    if (!el.contains(page)) return
    message.textContent ||= '已移除结果记录。按 Ctrl+Z 撤销，按 Ctrl+S 保存项目。'
    page.querySelector(records.length ? '.r-list tr[aria-selected=true] .r-name' : '.r-head .r-primary')?.focus()
  }
  if (!records.length) {
    page.append(tag('section', 'r-empty', tag('h3', '', '尚未导入计算结果'),
      tag('p', '', '选择 Gaussian 的 .log、.out 文件或作业目录，包含原作业、续算和稳定性日志。'),
      tag('p', 'r-hint', '导入只读取文件。核对来源和计算条件后，可指定 A、B 或自定义位点。')))
    if (view.transition === 'removed') afterRemoval()
    return
  }
  const remove = r => run(async () => {
    const { remaining, affected } = removeRecord(records, r.id)
    const resetReference = records.some(item => item.thermoReference) && !remaining.some(item => item.thermoReference)
    if (!await confirmDeletion(page, r, affected, resetReference) || !el.contains(page)) return
    const adjacent = remaining[records.indexOf(r)] ?? remaining.at(-1)
    update(remaining, view.id === r.id ? adjacent?.id : view.id, 'removed')
  })
  if (view.transition === 'verified') draw(checkSteps(records,steps,issues))
  else {
    const ready = run(verified)
    if (view.transition === 'removed') ready.then(afterRemoval)
    if (restoredRecordId) ready.then(() => {
      if (el.contains(page) && list) markRestored(list, restoredRecordId)
    })
  }

  function draw(checked) {
    records = checked
    const comparison = compareRecords(records)
    rows = comparison.rows
    list = resultList(rows, select, remove)
    details = tag('div', 'r-details')
    page.replaceChildren(head, message, summary(comparison, select),
      renderThermo(comparison,view,select,changeReference,{steps,camera,onCamera,cameraStepId}),list,details)
    select(records.find(r => r.id === view.id) || records[0])
  }

  function select(r, key) {
    if (view.id !== r.id && blockDraft()) return
    view.id = r.id
    const row = rows.find(item => item.record.id === r.id)
    for (const tr of list.querySelectorAll('tbody tr')) {
      const active = tr.dataset.id === r.id
      tr.setAttribute('aria-selected', String(active))
      if (active) tr.scrollIntoView({ block: 'nearest' })
    }
    const commit = (patch, active) => run(async () => {
      const checked = active ? await verified() : records
      if (!el.contains(page)) return
      const fresh = checked.find(item => item.id === r.id)
      const [edited] = checkSteps([{ ...fresh, ...patch }], steps, issues)
      const next = linkRecord(checked, r.id, edited, active)
      update(next, r.id, active ? 'verified' : undefined)
      setDraft(false)
    }, true)
    const locate = () => run(async () => {
      const files = await openLogs()
      if (!files?.length) return
      if (files.length !== 1 || await digest(files[0].text) !== r.digest)
        throw new Error('请只选择一份与原记录内容一致的日志')
      const restored = await readResult(files[0].text,files[0].path,{...r,source:files[0].path})
      update(records.map(x => x.id === r.id ? restored : x), r.id)
    })
    if (details.dataset.id !== r.id) {
      message.textContent = ''
      details.dataset.id = r.id
      review = reviewPanel(row, records, steps, issues, commit, setDraft, dirty ? review.values() : null)
      details.replaceChildren(review.panel,
        evidencePanel(row, rows, select, locate, onGeometry && (()=>openRecord(r.id,true)), onResearch && (()=>openRecord(r.id,false))))
    }
    if (key) {
      const target = Array.from(details.querySelectorAll('.r-evidence > .r-excerpt')).find(item => item.dataset.key === key)
      target?.focus()
    }
  }
}
