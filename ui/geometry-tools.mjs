import { draftGjf, isComposite, routeWords, spinIssue } from './gjf.mjs'
import { structureIssue } from './flow.mjs'
import { validateMol } from './molecule.mjs'
import { measureGeometry } from './builder-core.mjs'
import { rigidScan } from './rigid-scan.mjs'
import { fineSlider, scanBounds } from './fine-slider.mjs'

const names = ['','原子位置','键长','键角','二面角']
const codes = ['','X','B','A','D']
const unit = n => n === 2 ? 'Å' : '°'
const fmt = value => String(Number(value.toFixed(6)))
const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[ch])
const numbers = mol => new Map(mol.atoms.map(({id}, i) => [id,i+1]))
const asNumbers = (ids, index) => ids.map(id => index.get(id) ?? '?').join(' → ')

// 只改主任务，保留 SCF、积分、溶剂和色散等选项。旧任务专用的附加段不能混入新坐标。
function task(ctx, target, note) {
  const { route,method,basis } = ctx.settings
  if (isComposite(method) || /^amber$/i.test(method)) throw new Error('当前方法需要专用输入，无法单独切换几何任务')
  if (/^(?:gen|genecp|chkbasis)$/i.test(basis)) throw new Error('请先选用内置基组，或在原文中合并附加输入段')
  if (typeof route !== 'string' || /[\x00-\x1f\u2028\u2029#%!]|--link1--/i.test(route) ||
      /[\\/:@]/.test(route.replace(/\bIOp\([\d/,+ =-]+\)/gi,''))) throw new Error('请核对关键词，不能包含换行、路径或其他指令')
  const removed = [], extra = []
  for (const word of routeWords(route)) {
    if (/^(?:Opt(?:imization)?|Freq(?:uency)?|SP|Force|Stable|IRC(?:Max)?|Scan|TD|TDA|NMR|Polar(?:izability)?|Prop(?:erties)?|Volume|ADMP|BOMD|Restart|Counterpoise|Geom(?:etry)?|Units|ModRedundant|QST[23])\b/i.test(word)) {
      if (word.toLowerCase() !== target.toLowerCase()) removed.push(word)
    } else {
      if (/^(?:External|ONIOM|Pseudo(?:Potential)?|ExtraBasis|Gen(?:ECP)?|ChkBasis)\b/i.test(word) ||
          /\b(?:Read|ReadFC|RCFC|ReadAtoms|ReadRadii|ReadIsotopes|NBO[67]?Read|RdFreq|TCheck|Checkpoint|Cards|Alter)\b/i.test(word))
        throw new Error('请先核对需要额外输入或文件的关键词 ' + word)
      extra.push(word)
    }
  }
  return {
    settings:{route:[target,...extra].join(' ')},
    note:note + (removed.length ? ' 已替换或移除 ' + removed.join('、') + '。' : ''),
  }
}

function initialRow(ids, rigid) {
  const picked = Array.isArray(ids) && ids.length >= (rigid ? 2 : 1) && ids.length <= 4
  const row = {ids:picked ? [...ids] : [null,null],steps:10,increment:picked && ids.length > 2 ? 5 : .05}
  if (!rigid) row.action = 'F'
  return row
}

function constraint(ctx, row, index, seen) {
  const ids = row?.ids
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 4 || ids.some(id => !index.has(id)))
    throw new Error('请填写现有原子的行号，结构变化后需重新选择')
  if (new Set(ids).size !== ids.length) throw new Error('同一坐标不能重复选择原子')
  const serials = ids.map(id => index.get(id))
  const key = serials[0] > serials.at(-1) ? [...serials].reverse().join(' ') : serials.join(' ')
  if (seen.has(key)) throw new Error('该坐标已设置，请勿反向重复、同时冻结与扫描')
  seen.add(key)
  const n = ids.length
  if (row.action !== 'F' && row.action !== 'S') throw new Error('请选择冻结或柔性扫描')
  const line = [codes[n],...serials,row.action]
  if (n === 1 && row.action === 'S') throw new Error('柔性扫描请指定键长、键角或二面角')
  if (n === 1) return line.join(' ')
  const start = measureGeometry(ctx.mol, ids)
  const {steps,increment} = row
  if (row.action === 'S') {
    if (!Number.isSafeInteger(steps) || steps < 1) throw new Error('步数须为正整数')
    if (!Number.isFinite(increment) || increment === 0) throw new Error('步长须为非零数值')
    line.push(steps,increment)
  }
  const end = row.action === 'S' ? start + steps*increment : start
  if (!Number.isFinite(end)) throw new Error('扫描范围超出可用数值')
  if (n === 2 && Math.min(start,end) <= 0) throw new Error('键长必须始终大于 0 Å')
  if (n === 3 && (Math.min(start,end) <= 0 || Math.max(start,end) >= 180))
    throw new Error('普通键角必须始终在 0° 与 180° 之间')
  return line.join(' ')
}

function buildConstraints(ctx, state) {
  validateMol(ctx.mol)
  if (!Array.isArray(state?.rows) || !state.rows.length) throw new Error('请先添加约束或扫描坐标')
  const index = numbers(ctx.mol), seen = new Set()
  const tail = state.rows.map((row,i) => {
    try { return constraint(ctx,row,index,seen) }
    catch (err) { throw new Error(`第 ${i+1} 条 · ${err.message}`) }
  })
  const scans = state.rows.filter(r => r.action === 'S').length
  const summary = scans ? `${scans} 个柔性扫描坐标，逐点优化其余未冻结的自由度。` : '按初始结构冻结指定坐标。'
  return {...task(ctx,'Opt=ModRedundant',summary),tail}
}

function checkSpin(atoms, settings) {
  if (!Number.isSafeInteger(settings.charge) || !Number.isSafeInteger(settings.multiplicity) || settings.multiplicity < 1)
    throw new Error('请核对电荷与多重度')
  const issue = spinIssue(atoms,settings)
  if (issue) throw new Error(issue)
}

function buildScan(ctx,state) {
  const {mol, settings} = ctx
  if (mol.atoms.some(a => a.freeze === -1)) throw new Error('刚性扫描使用 Z 矩阵，请先核对并解除原有的原子冻结')
  checkSpin(mol.atoms,settings)
  const {lines,order,initial,final} = rigidScan(mol,state?.ids,state?.steps,state?.increment)
  const u = unit(state.ids.length)
  const note = `${fmt(initial)} → ${fmt(final)} ${u}，含起点共 ${state.steps+1} 个单点。Z 矩阵对应原行号为 ${asNumbers(order,numbers(mol))}。`
  const plan = task(ctx,'Scan',note)
  if (!/\b(?:No)?Symm(?:etry)?\b/i.test(plan.settings.route)) plan.settings.route += ' NoSymm'
  return {...plan,body:[`${settings.charge} ${settings.multiplicity}`,...lines]}
}

function coordinateForm(el,ctx,state,changed,rigid) {
  const index = numbers(ctx.mol)
  const min = rigid ? 2 : 1
  const canPick = ctx.ids.length >= min && ctx.ids.length <= 4
  const selection = canPick ? asNumbers(ctx.ids,index) : ''
  const hint = rigid ? '按成键顺序选择 2 至 4 个原子。末端一侧随坐标移动，其他内坐标保持不变。'
    : '冻结当前值或逐步优化。每条使用一个坐标，多条扫描将形成多维网格。'
  function render() {
    const rows = rigid ? [state] : state.rows
    if (!Array.isArray(rows)) throw new Error('约束列表无效')
    el.innerHTML = `<p class="spec-hint">${hint} 原子编号从当前结构的第 1 行开始。</p>
      <div data-coordinates></div>` + (rigid ? '' : '<button type="button" class="spec-primary" data-add>＋ 添加坐标</button>')
    for (const [i,row] of rows.entries()) {
      if (!Array.isArray(row?.ids) || row.ids.length < min || row.ids.length > 4) throw new Error('坐标的原子数无效')
      const n = row.ids.length
      const group = document.createElement('section')
      group.className = 'spec-group'
      const scan = rigid || row.action === 'S'
      const prefix = `coord-${i}-`
      const picker = `<label>坐标<select name="${prefix}kind">${names.map((name,k) => k >= min ?
        `<option value="${k}" ${n === k ? 'selected' : ''}>${name}</option>` : '').join('')}</select></label>`
      group.innerHTML = `
        <div class="spec-row"><strong>${rigid ? '扫描坐标' : '坐标 ' + (i+1)}</strong>
          <button type="button" data-pick ${canPick ? '' : 'disabled'}>带入画布选区${selection ? ' · ' + selection : ''}</button>
          ${rigid ? '' : '<button type="button" data-remove>移除</button>'}
        </div>
        <div class="spec-grid">${picker}${rigid ? '' : `
          <label>操作<select name="${prefix}action">
            <option value="F">冻结</option>
            <option value="S" ${scan ? 'selected' : ''} ${n === 1 ? 'disabled' : ''}>柔性扫描</option>
          </select></label>`}</div>
        <div class="spec-row spec-atoms">${row.ids.map((id,k) => `<label>原子 ${k+1}
          <input type="number" name="${prefix}atom-${k}" min="1" max="${ctx.mol.atoms.length}" step="1" value="${index.get(id) ?? ''}"></label>`).join('')}</div>
        ${scan ? `<div class="spec-grid">
          <label>步数<input name="${prefix}steps" type="number" min="1" step="1" value="${esc(row.steps)}"></label>
          <label>步长<input name="${prefix}increment" type="number" step="any" value="${esc(row.increment)}"></label>
        </div>` : ''}
        <p class="spec-hint" data-current></p>`
      el.querySelector('[data-coordinates]').append(group)
      const field = key => group.querySelector(`[name="${prefix}${key}"]`)
      function showValue() {
        const out = group.querySelector('[data-current]')
        const atoms = row.ids.map(id => ctx.mol.atoms[index.get(id)-1])
        if (atoms.some(a => !a)) {
          out.textContent = '请填写有效行号，或先在画布依次选择原子。'
          return
        }
        out.textContent = atoms.map(a => a.element + index.get(a.id)).join(' → ')
        if (n < 2) return
        try {
          const v = measureGeometry(ctx.mol,row.ids)
          out.textContent += ' · ' + fmt(v) + ' ' + unit(n)
          const end = v + row.steps * row.increment
          if (scan && Number.isSafeInteger(row.steps) && Number.isFinite(row.increment) && Number.isFinite(end))
            out.textContent += ' → ' + fmt(end) + ' ' + unit(n)
        } catch (err) { out.textContent += ' · ' + err.message }
      }
      function changeIds(ids) {
        if ((n > 2) !== (ids.length > 2)) row.increment = ids.length > 2 ? 5 : .05
        row.ids = ids
        if (ids.length === 1) row.action = 'F'
        render()
        changed()
      }
      field('kind').onchange = e => changeIds(Array.from({length:Number(e.target.value)}, (_,k) => row.ids[k] ?? null))
      group.querySelector('[data-pick]').onclick = () => changeIds([...ctx.ids])
      if (!rigid) {
        field('action').onchange = e => { row.action = e.target.value; render(); changed() }
        group.querySelector('[data-remove]').onclick = () => { rows.splice(i,1); render(); changed() }
      }
      row.ids.forEach((_,k) => {
        field('atom-' + k).oninput = e => {
          row.ids[k] = ctx.mol.atoms[e.target.valueAsNumber-1]?.id ?? null
          showValue()
          changed()
        }
      })
      if (scan) for (const key of ['steps','increment']) {
        const input = field(key)
        const label = key === 'steps' ? '步数' : '步长'
        input.setAttribute('aria-label',label)
        input.oninput = () => {
          row[key] = input.value === '' ? null : input.valueAsNumber
          showValue()
          changed()
        }
        fineSlider(input,{
          label, unit:key === 'steps' ? '步' : unit(n), bounds:value => scanBounds(key,n,value),
        })
      }
      showValue()
    }
    if (!rigid) el.querySelector('[data-add]').onclick = () => {
      rows.push(initialRow([],false))
      render()
      changed()
    }
  }
  render()
}

function snapshot(step) {
  const issue = structureIssue(step)
  if (issue) throw new Error(issue)
  const {charge,multiplicity} = step.settings
  const atoms = step.mol.atoms.map(({id,element,x,y,z,freeze}) =>
    freeze === undefined ? {id,element,x,y,z} : {id,element,x,y,z,freeze})
  return {sourceId:step.id,charge,multiplicity,atoms}
}

function buildQst(ctx,state) {
  const {mol,settings,step} = ctx
  if (!['QST2','QST3'].includes(state?.mode)) throw new Error('请选择 QST2 或 QST3')
  validateMol(mol)
  if (!mol.atoms.length) throw new Error('反应物需要显式原子坐标')
  checkSpin(mol.atoms,settings)
  const tail = [], sources = new Set([step.id])
  const index = numbers(mol)
  const groups = [['产物','Product',state.product]]
  if (state.mode === 'QST3') groups.push(['过渡态初猜','Transition state guess',state.ts])
  for (const [label,title,part] of groups) {
    if (!part || typeof part.sourceId !== 'string' || !part.sourceId.trim()) throw new Error('请选择' + label + '结构')
    if (sources.has(part.sourceId)) throw new Error('反应物、产物及过渡态初猜请分别选择不同步骤')
    sources.add(part.sourceId)
    if (!Array.isArray(part.atoms) || part.atoms.length !== mol.atoms.length) throw new Error(label + '与反应物的原子数不同')
    validateMol({atoms:part.atoms,bonds:[]})
    if (part.charge !== settings.charge || part.multiplicity !== settings.multiplicity)
      throw new Error(label + '的电荷和多重度必须与反应物一致')
    for (const [i,atom] of part.atoms.entries()) {
      if (atom.element !== mol.atoms[i].element || (index.has(atom.id) && index.get(atom.id) !== i+1))
        throw new Error(`${label}第 ${i+1} 行原子顺序与反应物不一致`)
      if ((atom.freeze ?? 0) !== (mol.atoms[i].freeze ?? 0)) throw new Error(label + '与反应物的冻结状态不同')
    }
    // 复用原文写出器的坐标精度和冻结标记。标题固定，步骤名称不写入输入。
    const text = draftGjf({atoms:part.atoms},{...settings,route:''},title)
    if (tail.length) tail.push('')
    tail.push(...text.slice(text.indexOf('\n\n')+2).trimEnd().split('\n'))
  }
  const note = '按反应物、产物' + (state.mode === 'QST3' ? '、过渡态初猜' : '') + '顺序写入。请逐一核对同元素原子的对应关系。'
  return {...task(ctx,'Opt='+state.mode,note),tail}
}

function qstForm(el,ctx,state,changed) {
  const others = ctx.project.steps.filter(s => s.id !== ctx.step.id)
  function render() {
    el.innerHTML = `
      <label>过渡态搜索<select name="qstMode">
        <option value="QST2">QST2 · 反应物与产物</option>
        <option value="QST3">QST3 · 另加过渡态初猜</option>
      </select></label>
      <p class="spec-hint">反应物为当前步骤。选择其他步骤时复制其坐标，之后源步骤的修改不会自动同步。</p>
      <section class="spec-group"><strong>反应物 · ${esc(ctx.step.name)}</strong>
      <p class="spec-hint">${ctx.mol.atoms.length} 个原子 · 电荷 ${esc(ctx.settings.charge)} · 多重度 ${esc(ctx.settings.multiplicity)}</p></section>`
    const mode = el.querySelector('[name=qstMode]')
    mode.value = state.mode
    mode.onchange = () => {
      state.mode = mode.value
      if (state.mode === 'QST2') state.ts = null
      render()
      changed()
    }
    for (const [key,label] of [['product','产物'],['ts','过渡态初猜']]) {
      if (key === 'ts' && state.mode !== 'QST3') continue
      const group = document.createElement('section')
      group.className = 'spec-group'
      const current = state[key]
      const source = others.findIndex(s => s.id === current?.sourceId)
      group.innerHTML = `<label>${label}<select name="${key}">
        <option value="">请选择已有步骤</option>
        ${current && source < 0 ? '<option value="-1" disabled>已保存的独立快照</option>' : ''}
        ${others.map((s,i) => `<option value="${i}">${ctx.project.steps.indexOf(s)+1} · ${esc(s.name)}</option>`).join('')}
      </select></label>
      <div class="spec-row"><small class="spec-hint"></small>
        <button type="button" data-refresh>更新快照</button></div>`
      el.append(group)
      const select = group.querySelector('select')
      const hint = group.querySelector('small')
      const refresh = group.querySelector('button')
      select.value = current ? String(source) : ''
      refresh.hidden = source < 0
      hint.textContent = current ? `${current.atoms?.length ?? 0} 个原子 · 电荷 ${current.charge} · 多重度 ${current.multiplicity}` :
        others.length ? '选择后保存此结构的坐标快照。' : '请先在项目中准备其他结构步骤。'
      refresh.onclick = select.onchange = () => {
        try { state[key] = select.value === '' ? null : snapshot(others[Number(select.value)]) }
        catch (err) {
          state[key] = null
          select.value = ''
          refresh.hidden = true
          hint.textContent = err.message
          changed()
          return
        }
        render()
        changed()
      }
    }
  }
  render()
}

export const tools = [
  {id:'constraints',label:'约束与柔性扫描',init:ctx => ({rows:[initialRow(ctx.ids,false)]}),
    mount:(el,ctx,state,changed) => coordinateForm(el,ctx,state,changed,false),build:buildConstraints},
  {id:'qst',label:'QST2 / QST3',init:ctx => ({mode:/\bQST3\b/i.test(ctx.settings.route) ? 'QST3' : 'QST2',product:null,ts:null}),
    mount:qstForm,build:buildQst},
  {id:'scan',label:'刚性扫描',init:ctx => initialRow(ctx.ids,true),
    mount:(el,ctx,state,changed) => coordinateForm(el,ctx,state,changed,true),build:buildScan},
]
