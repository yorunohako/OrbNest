import { atomLabels, ELEMENTS, inferBonds } from './molecule.mjs'
import { moleculeFrame, moleculeView } from './research-molecule.mjs'
import { fitOverlay, suggestPairs } from './overlay-fit.mjs'

export { fitOverlay, suggestPairs }

// Compare snapshots only. A Gaussian centre number belongs to its log
// table, even when the record has been associated with a project step.
export function overlaySources(project) {
  const sources = []
  const byId = new Map(project.steps.map(s => [s.id,s]))
  project.steps.forEach((step,i) => {
    if (!step.mol?.atoms.length) return
    const origin = byId.get(step.originId)
    sources.push({id:step.id,originId:step.originId,mol:step.mol,originMol:origin?.mol,
      untraced:!!step.originId && (!origin || !!origin.originId),
      name:'步骤 '+(i+1)+' · '+(step.name || '未命名')})
  })
  for (const record of project.records ?? []) {
    const line = record.evidence?.geometry?.line
    const rows = record.geometry
    if (!record.available || !record.source?.trim() || record.kind !== 'calculation' || record.linkIssue || record.stepIssue ||
        !Number.isSafeInteger(line) || line <= 0 || !Array.isArray(rows) || !rows.length ||
        !rows.every(row => Array.isArray(row) && row.length === 4 && Number.isInteger(row[0]) &&
          ELEMENTS[row[0]] && row.every(Number.isFinite))) continue
    const notice = record.status !== 'normal' ? ' · 未正常结束' :
      /\bOpt\b/i.test(record.route) && (!record.optimized || record.stopped) ? ' · 未收敛' : ''
    // Defer distance-based connectivity until the user displays this log.
    let mol
    sources.push({id:record.id,untraced:true,
      name:'日志 · '+record.label+' · 第 '+line+' 行'+notice,
      get mol() {
        if (!mol) {
          const atoms = rows.map(([n,x,y,z],i) => ({id:ELEMENTS[n]+(i+1),element:ELEMENTS[n],x,y,z}))
          mol = {atoms,bonds:inferBonds(atoms),bondsInferred:true}
        }
        return mol
      }})
  }
  return sources
}

// Use one scene for superposition and one per structure for split view.
// Explicit bond indices keep coincident structures chemically separate.
export function comparisonViews(panes,layers,{camera,onCamera,onPick,preview=false,independent=false,numbered=false} = {}) {
  const views = [], markers = []
  const together = panes.length === 1
  // 配对预览只共享比例，各自居中。拟合后连中心也统一，叠合时用同一坐标系。
  const frames = preview ? layers.map(layer=>moleculeFrame(layer.mol.atoms))
    : [moleculeFrame(layers.flatMap(layer=>layer.mol.atoms))]
  const diameter = Math.max(...frames.map(frame=>frame.diameter))
  const sharedPose = p => p && {yaw:p.yaw,pitch:p.pitch,roll:p.roll ?? 0,
    zoom:p.zoom,panX:p.panX ?? 0,panY:p.panY ?? 0,
    ...(!preview && p.x!=null ? {x:p.x,y:p.y,z:p.z} : {})}
  let pose = sharedPose(camera)
  function sync(origin,next) {
    if (independent && origin!==0) return
    pose = sharedPose(next)
    if (!independent) views.forEach((v,i) => { if (i !== origin) v.setCamera(pose) })
    onCamera?.(pose)
  }
  function destroy() {
    for (const v of views) v.destroy()
    views.length = 0
    markers.length = 0
  }
  try {
    panes.forEach((pane,i) => {
      const atoms = [], bonds = [], colors = [], bondColors = [], labels = [], owners = []
      for (const layer of together ? layers : [layers[i]]) {
        const {mol,color} = layer
        const ids = new Map()
        const names = numbered && atomLabels(mol,layer.source?.originMol)
        const tint = together && layer !== layers[0] ? color+'b0' : color
        for (const atom of mol.atoms) {
          ids.set(atom.id,atoms.length)
          atoms.push(atom)
          owners.push(layer)
          colors.push(tint)
          if (numbered) labels.push(names.get(atom.id))
        }
        for (const {a,b} of mol.bonds) {
          bonds.push([ids.get(a),ids.get(b)])
          bondColors.push(tint)
        }
      }
      const homeFrame = {...frames[preview ? i : 0],diameter}
      const view = moleculeView(pane,{atoms,bonds,colors,bondColors,labels,homeFrame,camera:independent && i ? undefined : pose,
        onPick:k => onPick?.(owners[k],atoms[k].id),onCamera:next => sync(i,next)})
      views.push(view)
      if (!i) pose = sharedPose(view.getCamera())
      view.canvas.setAttribute('aria-label',(together ? '叠合视图' : layers[i].name+(independent?' · 独立取景':' · 同步分屏'))+'。'+view.canvas.title)
      markers.push(selected => {
        const highlights = []
        atoms.forEach((atom,k) => {
          if (selected.get(owners[k].source) === atom.id) highlights.push(k)
        })
        view.update({highlights})
      })
    })
  } catch (error) {
    destroy()
    throw error
  }
  return {destroy,mark:selected => markers.forEach(mark => mark(selected))}
}

export function openOverlay({project,step,notify,camera}) {
  const sources = overlaySources(project)
  if (sources.length < 2) {
    notify('请将另一份结构添加到当前项目，或导入带完整坐标表的日志。')
    return null
  }
  return showDialog(sources,step,camera)
}

// Rebuild the entire comparison on each edit. Only a confirmed proposal
// identical to the one the user saw may become a fitted layer.
export function compareTarget(reference,target,mode = 'all',pairs = [],confirm = false) {
  const state = {mode,pairs}
  try {
    if (mode === 'manual') {
      if (!confirm) return state
    } else {
      const suggestion = suggestPairs(reference,target,mode)
      state.pairs = suggestion.pairs
      if (confirm && (pairs.length !== state.pairs.length ||
          pairs.some(([a,b],i) => state.pairs[i][0] !== a || state.pairs[i][1] !== b)))
        throw new Error('建议已变化，请重新选择配对方式。')
      if (!confirm && suggestion.reason) {
        state.reason = suggestion.reason
        return state
      }
    }
    const result = fitOverlay(reference,target,{mode:'manual',pairs:state.pairs})
    if (result.mirrored) throw new Error('配对呈镜像，已分别取景。请核对原子顺序或改用手选。')
    state.result = result
  } catch (err) {
    state.error = err.message
  }
  return state
}

const colorList = ['#1478cf','#d06929','#008b73','#8c57c5','#bd4168','#75863a','#087e9e']
const graphite = '#3c4655'
const format = n => n === 0 || Math.abs(n) < 5e-12 ? '0.0000' :
  Math.abs(n) < .00005 || Math.abs(n) >= 10000 ? n.toExponential(2) : n.toFixed(4)

function node(tag,text,className) {
  const el = document.createElement(tag)
  if (text != null) el.textContent = text
  if (className) el.className = className
  return el
}

function chip(name,color) {
  const label = node('span',name,'ov-chip')
  label.style.setProperty('--ov-color',color)
  label.title = name
  return label
}

function showDialog(sources,step,camera) {
  const dialog = node('dialog',null,'overlay-dialog')
  dialog.setAttribute('aria-label','多结构对照')
  dialog.innerHTML = `
    <div class="ov-bar">
      <h2>多结构对照</h2>
      <div class="ov-switch" role="group" aria-label="对照视图">
        <button data-view="overlay">叠合</button><button data-view="split">同步分屏</button>
      </div>
      <div class="spacer"></div>
      <button data-labels aria-pressed="false" title="显示原子编号">编号</button>
      <button data-raw aria-pressed="false" title="分别查看参照和当前目标的原始坐标">原始朝向</button>
      <button data-home title="复位所有视角">复位</button>
      <button data-close class="outline" aria-label="关闭多结构对照">关闭</button>
    </div>
    <div class="ov-main">
      <div class="ov-stage">
        <div class="ov-legend"></div>
        <div class="ov-grid"></div>
        <small class="ov-tip"></small>
      </div>
      <div class="ov-inspector">
        <label class="ov-ref">参照<select aria-label="参照结构"></select></label>
        <div class="ov-title"><h3>对照结构</h3><small>可多选</small></div>
        <div class="ov-targets" role="group" aria-label="对照结构"></div>
        <div class="ov-detail">
          <div class="ov-title"><h3>原子配对</h3><span class="ov-current"></span></div>
          <div class="ov-switch" role="group" aria-label="配对方式">
            <button data-mode="all">全原子</button><button data-mode="heavy">重原子</button><button data-mode="manual">手选</button>
          </div>
          <div class="ov-summary" role="status"></div>
          <div class="ov-manual">
            <select aria-label="参照原子"></select><select aria-label="目标原子"></select>
            <button class="outline" data-add>添加</button>
          </div>
          <div class="ov-actions">
            <button data-fill>填入建议</button><button data-clear>清空</button>
            <div class="spacer"></div>
            <button data-confirm class="primary">确认配对</button>
          </div>
          <div class="ov-data">
            <div class="ov-cols"><span>参照</span><span>目标</span><span>位移 / Å</span></div>
            <div class="ov-rows" role="group" aria-label="逐原子位移"></div>
          </div>
          <small class="ov-vector"></small>
        </div>
      </div>
    </div>`
  const $ = selector => dialog.querySelector(selector)
  const all = selector => [...dialog.querySelectorAll(selector)]
  const refSelect = $('.ov-ref select'), targets = $('.ov-targets')
  const [left,right] = all('.ov-manual select')
  const summary = $('.ov-summary'), rows = $('.ov-rows')
  const grid = $('.ov-grid'), tip = $('.ov-tip'), legend = $('.ov-legend')
  const selected = new Map(), controls = new Map()
  let reference = sources.find(s => s.id === step?.id) ?? sources[0]
  let active, views, state, split = false, numbered = false
  let pose = camera, raw=false, alignedPose
  const color = s => s === reference ? graphite : s.color

  function renderViews() {
    views?.destroy()
    views = null
    grid.replaceChildren()
    legend.replaceChildren()
    const preview = !!active && (!state.result || raw)
    $('[data-raw]').disabled=!state?.result
    $('[data-raw]').setAttribute('aria-pressed',String(raw))
    const layers = [{source:reference,mol:reference.mol,name:'参照 · '+reference.name,color:graphite}]
    if (preview) layers.push({source:active,mol:active.mol,name:active.name,color:color(active)})
    else for (const [source,{result}] of selected) {
      if (result) layers.push({source,name:source.name,color:color(source),
        mol:{atoms:result.atoms,bonds:source.mol.bonds}})
    }
    const separate = preview || split && layers.length > 1
    const independent = preview && !raw
    $('[data-view=split]').textContent=independent ? '独立取景' : '同步分屏'
    for (const button of all('[data-view]')) {
      button.disabled = preview || !active
      button.setAttribute('aria-pressed',String((button.dataset.view === 'split') === separate))
    }
    const groups = separate ? layers : [null]
    grid.style.setProperty('--ov-columns',groups.length === 4 ? 2 : Math.min(groups.length,3))
    grid.classList.toggle('ov-split',separate)
    if (preview) legend.textContent = raw ? '原始朝向 · 分别居中，位移数值取自配对拟合' : '配对预览 · 原始结构分别居中，尚未对齐'
    else if (!separate) legend.append(...layers.map(l => chip(l.name,l.color)))
    legend.hidden = !legend.childNodes.length
    const panes = groups.map(layer => {
      const card = node('div',null,'ov-card')
      if (layer) card.append(chip(layer.name,layer.color))
      const pane = node('div',null,'ov-canvas')
      card.append(pane)
      grid.append(card)
      return pane
    })
    tip.textContent = !active ? '请在右侧选择要对照的结构。' :
      '左拖旋转，中键平移，右拖绕视线旋转，滚轮指向缩放。' +
      (preview ? '' : '各结构共用同一坐标系。') +
      (layers.some(l => l.source.mol.bondsInferred) ? ' 部分化学键按距离推断。' : '')
    try {
      views = comparisonViews(panes,layers,{camera:pose,onCamera:p => { pose = p },preview,independent,numbered,
        onPick:(layer,id) => {
          if (!active) return
          const source = layer.source
          if (source !== reference && source !== active) choose(source)
          const index = state.pairs.findIndex(pair => pair[source === reference ? 0 : 1] === id)
          if (index !== -1) highlight(index)
          else if (state.mode === 'manual') {
            const select = source === reference ? left : right
            select.value = id
            mark(left.value,right.value)
          } else $('.ov-vector').textContent = atomLabels(source.mol,source.originMol).get(id)+' 未参与拟合'
        }})
    } catch (err) {
      grid.replaceChildren(node('p',err.message))
    }
  }

  function mark(a,b) {
    views?.mark(new Map([[reference,a],[active,b]]))
  }
  function highlight(i) {
    mark(...state.pairs[i])
    const row = rows.children[i]
    rows.querySelector('[aria-current]')?.removeAttribute('aria-current')
    row.setAttribute('aria-current','true')
    row.scrollIntoView({block:'nearest'})
    const d = state.result?.displacements[i]
    $('.ov-vector').textContent = d ? '目标 − 参照（Å）   Δx '+format(d.dx)+'   Δy '+format(d.dy)+'   Δz '+format(d.dz) : ''
  }
  rows.onclick = e => {
    const button = e.target.closest('[data-pair]')
    if (button) highlight(+button.dataset.pair)
  }
  left.onchange = right.onchange = () => mark(left.value,right.value)

  function renderPairs() {
    const manual = state.mode === 'manual'
    for (const button of all('[data-mode]'))
      button.setAttribute('aria-pressed',String(state.mode === button.dataset.mode))
    $('.ov-current').replaceChildren(chip(active.name,color(active)))
    $('.ov-vector').textContent = ''
    const {pairs,result,error,reason} = state
    summary.classList.toggle('ov-error',!!error)
    if (result) summary.replaceChildren(node('span',result.count+' 对 · 等权 RMSD'),node('strong',format(result.rmsd)+' Å'))
    else summary.textContent = error || (reason ? reason+'。请核对下方 '+pairs.length+' 对原子。' :
      '已选 '+pairs.length+' 对。点选两侧同元素原子或从列表选择，至少添加三对不共线的原子。')
    const names = [reference,active].map(source => atomLabels(source.mol,source.originMol))
    $('.ov-manual').hidden = !manual
    $('.ov-actions').hidden = !manual && !reason
    $('[data-fill]').hidden = $('[data-clear]').hidden = !manual
    $('[data-confirm]').disabled = manual && pairs.length < 3
    $('[data-confirm]').hidden = !!result
    $('[data-clear]').disabled = !pairs.length
    if (manual) {
      for (const [k,select] of [left,right].entries()) {
        select.replaceChildren(new Option(k ? '目标原子' : '参照原子',''))
        const used = new Set(pairs.map(p => p[k]))
        for (const [id,label] of names[k]) {
          if (!used.has(id)) select.add(new Option(label,id))
        }
      }
    }
    rows.replaceChildren()
    $('.ov-data').hidden = !pairs.length
    $('.ov-data').classList.toggle('ov-edit',manual)
    for (const [i,[a,b]] of pairs.entries()) {
      const row = node('div',null,'ov-row')
      const button = node('button')
      button.dataset.pair = i
      button.title = names[0].get(a)+' → '+names[1].get(b)
      const distance = result ? format(result.displacements[i].distance) : '—'
      button.append(node('span',names[0].get(a)),node('span',names[1].get(b)),node('span',distance))
      row.append(button)
      if (manual) {
        const remove = node('button','×')
        remove.setAttribute('aria-label','移除配对 '+button.title)
        remove.onclick = () => change('manual',pairs.filter((_,k) => k !== i))
        row.append(remove)
      }
      rows.append(row)
    }
  }

  function update() {
    if (raw) {raw=false;pose=alignedPose}
    state = selected.get(active)
    for (const [source,{box,button,value}] of controls) {
      const entry = selected.get(source)
      box.checked = !!entry
      button.setAttribute('aria-pressed',String(source === active))
      value.textContent = entry?.result ? format(entry.result.rmsd)+' Å' : entry?.error ? '需调整' : entry ? '待确认' : ''
    }
    $('.ov-detail').hidden = !state
    if (state) renderPairs()
    renderViews()
  }

  function choose(source) {
    active = source
    if (!selected.has(source)) selected.set(source,compareTarget(reference,source))
    update()
  }

  function change(mode,pairs,confirm) {
    selected.set(active,compareTarget(reference,active,mode,pairs,confirm))
    update()
  }

  function setReference(next) {
    const previous = reference
    reference = next
    targets.replaceChildren()
    controls.clear()
    selected.clear()
    const candidates = sources.filter(s => s !== reference)
    candidates.forEach((source,i) => {
      source.color = colorList[i%colorList.length]
      const row = node('div',null,'ov-source')
      const box = node('input'), button = node('button'), value = node('small')
      box.type = 'checkbox'
      box.setAttribute('aria-label','对照 '+source.name)
      button.append(chip(source.name,source.color),value)
      row.append(box,button)
      targets.append(row)
      controls.set(source,{box,button,value})
      button.onclick = () => choose(source)
      box.onchange = () => {
        if (box.checked) return choose(source)
        selected.delete(source)
        if (active === source) active = selected.keys().next().value
        update()
      }
    })
    if (next !== previous) {raw=false;pose=alignedPose=undefined}
    choose(next === previous ? candidates[0] : previous)
  }

  for (const [i,source] of sources.entries()) refSelect.add(new Option(source.name,String(i),false,source === reference))
  refSelect.onchange = () => setReference(sources[+refSelect.value])
  for (const button of all('[data-mode]')) button.onclick = () => {
    if (state.mode !== button.dataset.mode) change(button.dataset.mode)
  }
  for (const button of all('[data-view]')) button.onclick = () => {
    split = button.dataset.view === 'split'
    renderViews()
  }
  $('[data-labels]').onclick = e => {
    numbered = !numbered
    e.currentTarget.setAttribute('aria-pressed',String(numbered))
    renderViews()
  }
  const original = () => ({yaw:0,pitch:0,roll:0,zoom:1,panX:0,panY:0})
  $('[data-raw]').onclick = () => {
    if (!raw) alignedPose=pose
    raw=!raw
    pose=raw ? original() : alignedPose
    renderViews()
  }
  $('[data-home]').onclick = () => { pose = original(); renderViews() }
  $('[data-confirm]').onclick = () => change(state.mode,state.pairs,true)
  $('[data-add]').onclick = () => {
    const a = reference.mol.atoms.find(a => a.id === left.value)
    const b = active.mol.atoms.find(a => a.id === right.value)
    if (!a || !b || a.element !== b.element) {
      summary.textContent = '请各选一个尚未配对的同元素原子。'
      summary.classList.add('ov-error')
      return
    }
    change('manual',[...state.pairs,[a.id,b.id]])
  }
  $('[data-clear]').onclick = () => change('manual')
  $('[data-fill]').onclick = () => {
    try { change('manual',suggestPairs(reference,active).pairs) }
    catch (err) { summary.textContent = err.message }
  }
  $('[data-close]').onclick = () => dialog.close()
  dialog.addEventListener('keydown',e => e.stopPropagation())
  dialog.addEventListener('close',() => {
    views?.destroy()
    dialog.remove()
  },{once:true})
  document.body.append(dialog)
  dialog.showModal()
  setReference(reference)
  return dialog
}
