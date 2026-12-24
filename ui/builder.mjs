import { editMolecule, FRAGMENTS, measureGeometry } from './builder-core.mjs'
import { fineSlider, geometryBounds } from './fine-slider.mjs'
import { atomLabels, findHydrogenSites } from './molecule.mjs'
import { graph, openValence } from './structure-check.mjs'
import { catalog, catalogWithDrawings } from './catalog.mjs'
import { icon } from './icons.mjs'

const common = ['benzene','cyclohexyl','methyl','ethyl','hydroxyl','amino','carboxyl','cyano']
const rings = {
  benzene: 'M12 2 21 7v10l-9 5-9-5V7Z M6 8.6v6.8 M12 5.2 18 8.6 M18 15.4l-6 3.4',
  cyclohexyl: 'M12 2 21 7v10l-9 5-9-5V7Z',
  cyclopentyl: 'M12 2 22 9l-4 12H6L2 9Z',
  cyclopropyl: 'M12 3 22 20H2Z',
}
const formulas = {
  pyridine:'C₅H₅N', furan:'C₄H₄O', thiophene:'C₄H₄S',
  methyl:'CH₃', ethyl:'C₂H₅', propyl:'n-Pr', isopropyl:'i-Pr', butyl:'n-Bu', tertButyl:'t-Bu',
  vinyl:'CH=CH₂', ethynyl:'C≡CH', hydroxyl:'OH', methoxy:'OCH₃', ethoxy:'OC₂H₅',
  formyl:'CHO', acetyl:'COCH₃', carboxyl:'COOH', ester:'CO₂Me', amino:'NH₂',
  methylamino:'NHMe', dimethylamino:'NMe₂', amide:'CONH₂', cyano:'C≡N', thiol:'SH', trifluoromethyl:'CF₃',
}

const axes = ['x','y','z']
const groups = ['常用', ...new Set(FRAGMENTS.map(f => f.group))]
const orders = ['断开','单键','双键','三键','芳香键']
const measures = {2:'键长',3:'键角',4:'二面角'}
const format = n => String(Number(n.toFixed(6)))

export { atomLabels }

// 锁保护原子身份与坐标。只锁定连接中心时，允许在它的空价或未锁定端氢处接枝。
export function lockedControls({mol,ids,locks = []}) {
  const blocked = new Set()
  if (!locks.length) return blocked
  const fixed = new Set(locks), selected = new Set(ids)
  const includesLock = ids.some(id => fixed.has(id))
  if (includesLock) {
    blocked.add('replace')
    blocked.add('delete')
    if (ids.length === 1) blocked.add('position')
  }
  if (!ids.length || includesLock) {
    blocked.add('translate')
    blocked.add('rotate')
    if (ids.length ? ids.every(id => fixed.has(id)) : mol.atoms.every(a => fixed.has(a.id))) blocked.add('tidy')
  }
  const sites = findHydrogenSites(mol)
  if (sites.some(({o,h}) => fixed.has(h) && (!ids.length || selected.has(o) || selected.has(h))))
    blocked.add('removeHydrogens')
  if (ids.length === 1) {
    const atom = mol.atoms.find(a => a.id === ids[0])
    // 与 attachment 一致，饱和中心取代连接表中第一个符合条件的端氢。
    const first = sites.find(site => site.o === ids[0])
    let removesLock = atom?.element === 'H' && includesLock
    if (first && fixed.has(first.h)) {
      try { removesLock = openValence(atom,graph(mol).get(atom)) === 0 }
      catch { removesLock = true }
    }
    if (removesLock) {
      blocked.add('add')
      blocked.add('fragment')
    }
  }
  return blocked
}

function fragmentButton({id,label}) {
  const symbol = rings[id] ? `<svg class="orb-icon" viewBox="0 0 24 24"><path d="${rings[id]}"/></svg>` : formulas[id]
  return `<button data-fragment="${id}"><span aria-hidden="true">${symbol}</span>${label}</button>`
}

function xyz(name, label) {
  return `<div class="bc-xyz">${axes.map(axis =>
    `<label>${axis.toUpperCase()}<input type="number" name="${name}-${axis}" step="any" required value="0" aria-label="${label} ${axis.toUpperCase()}"></label>`).join('')}</div>`
}

function markup() {
  return `
  <div class="bc-head">
    <div class="bc-row"><h2>结构编辑</h2><span class="spacer"></span>
      <button data-action="undo">${icon('undo')}撤销</button><button data-action="redo">${icon('redo')}重做</button>
    </div>
    <div class="bc-copy" hidden>
      <p>当前结构只读。创建副本后可编辑原子与化学键。</p>
      <button data-action="copyGeometry" class="primary">${icon('copy')}创建独立几何副本</button>
    </div>
    <div class="bc-switch" role="group" aria-label="结构编辑工具">
      <button data-pane="build">构建</button><button data-pane="geo">几何</button><button data-pane="list">原子清单</button>
    </div>
    <div class="bc-row bc-selection">
      <button data-action="select" title="在画布上点选或框选原子，按 Shift 追加">${icon('cursor')}<span></span></button>
      <small class="bc-ids" role="status"></small>
      <button data-action="deselect">取消选择</button>
    </div>
  </div>
  <div class="bc-body">
    <fieldset data-view="build">
      <div class="bc-part">
        <div class="bc-row"><h3>原子</h3><small class="bc-atom-hint"></small></div>
        <div class="bc-row">
          <button data-action="element" class="outline" title="打开元素周期表"><b></b>${icon('down')}</button>
          <button data-action="add" class="primary"></button>
          <button data-action="replace" class="outline">替换</button>
          <button data-action="delete" class="outline">删除</button>
        </div>
      </div>
      <div class="bc-part">
        <div class="bc-row"><h3>片段</h3><small class="bc-frag-hint"></small><span class="spacer"></span>
          <select name="fragments" aria-label="片段分类">${groups.map(g => `<option>${g}</option>`).join('')}</select>
        </div>
        <div class="bc-frags"></div>
        <button type="button" class="outline bc-library" data-action="library">${icon('search')}浏览全部结构<span>${catalog.length}</span></button>
      </div>
      <div class="bc-part">
        <div class="bc-row"><h3>化学键</h3><small class="bc-bond-hint"></small></div>
        <div class="bc-bonds">${[1,2,3,4,0].map(n => `<button class="outline" data-order="${n}">${orders[n]}</button>`).join('')}</div>
      </div>
      <div class="bc-part">
        <div class="bc-row"><h3>结构整理</h3><small class="bc-scope"></small><small class="bc-brief">· 估算后请核对</small></div>
        <div class="bc-row">
          <button class="outline" data-action="addHydrogens" title="根据常见价态为重原子补氢">补氢</button>
          <button class="outline" data-action="removeHydrogens" title="移除端氢，包括所选重原子上的端氢">去氢</button>
          <button class="outline" data-action="tidy" title="按几何规则调整键长和键角，结果仍需核对">整理几何</button>
        </div>
        <p class="bc-extended">补氢与整理按几何规则估算，计算前请核对结构。</p>
      </div>
    </fieldset>
    <fieldset data-view="geo">
      <form class="bc-part" data-op="geometry">
        <div class="bc-row"><h3>键长、键角与二面角</h3><span class="spacer"></span><button type="button" data-action="reverse">反向选择</button></div>
        <p class="bc-measure-hint"></p>
        <div class="bc-row bc-target">
          <label>目标值<input type="number" step="any" name="value" required aria-label="目标值"></label><small></small>
          <button class="primary">应用</button>
        </div>
      </form>
      <form class="bc-part" data-op="position">
        <div class="bc-row"><h3>原子坐标</h3><small>Å</small><span class="spacer"></span><button class="primary"></button></div>
        ${xyz('position','坐标')}
        <p>单选可修改坐标，取消选择后可在指定位置添加原子。</p>
      </form>
      <form class="bc-part" data-op="translate">
        <div class="bc-row"><h3>平移</h3><small class="bc-scope"></small><small>Å</small><span class="spacer"></span><button class="outline">应用平移</button></div>
        ${xyz('translate','平移')}
      </form>
      <form class="bc-part" data-op="rotate">
        <div class="bc-row"><h3>旋转</h3><small class="bc-scope"></small></div>
        <div class="bc-row">
          <select name="axis" aria-label="旋转轴">${axes.map(a => `<option value="${a}">${a.toUpperCase()} 轴</option>`).join('')}</select>
          <input type="number" name="angle" required step="any" value="90" aria-label="旋转角度"><small>°</small>
          <button class="outline">应用旋转</button>
        </div>
        <p>以所选范围的几何中心为原点，沿全局轴旋转。</p>
      </form>
    </fieldset>
    <div data-view="list">
      <div class="bc-row bc-search"><input type="search" placeholder="筛选元素或原子编号" aria-label="筛选元素或原子编号"><button data-action="all">全选</button></div>
      <div class="bc-row bc-list-info"><small></small><button data-action="geo">调整几何${icon('next')}</button></div>
      <p class="bc-numbering" hidden>原子沿用母体编号。GJF 列按本步坐标行从 1 编号。</p>
      <div class="bc-grid bc-columns"><span title="选择顺序">顺序</span><span>原子</span><span title="本步 GJF 坐标行号">GJF</span><span>X</span><span>Y</span><span>Z (Å)</span></div>
      <div class="bc-atoms"></div>
      <div class="bc-row bc-pager"><button data-action="prev">上一页</button><small></small><button data-action="next">下一页</button></div>
    </div>
  </div>
  <div class="bc-row bc-export"><span>导出结构</span><span class="spacer"></span>
    <button class="outline" data-format="xyz" title="仅导出元素与坐标">XYZ</button>
    <button class="outline" data-format="sdf" title="导出坐标与连接表">SDF</button>
    <button class="outline" data-format="mol" title="导出坐标与连接表">MOL</button>
  </div>`
}

export function bindBuilder(el, actions) {
  el.innerHTML = markup()
  const $ = s => el.querySelector(s)
  const all = s => el.querySelectorAll(s)
  const action = name => $(`[data-action="${name}"]`)
  const form = name => $(`[data-op="${name}"]`)
  const body = $('.bc-body')
  let pane = 'build', state, labels, lineNumbers, blocked = new Set(), page = 0, results = []
  const pageSize = 80
  const target = $('.bc-target')
  const geometrySlider = fineSlider(target.querySelector('input'), {
    row:target, label:'几何目标值', unit:() => state?.ids.length === 2 ? 'Å' : '°',
    bounds:value => geometryBounds(state.ids.length,value),
  })

  function show(name) {
    pane = name
    for (const button of all('[data-pane]')) button.setAttribute('aria-pressed', button.dataset.pane === name)
    for (const view of all('[data-view]')) view.hidden = view.dataset.view !== name
    body.scrollTop = 0
    if (name === 'list') drawList()
  }

  function fragments() {
    const group = $('[name=fragments]').value
    const items = group === '常用' ? common.map(id => FRAGMENTS.find(f => f.id === id)) : FRAGMENTS.filter(f => f.group === group)
    $('.bc-frags').innerHTML = items.map(fragmentButton).join('')
    for (const b of all('[data-fragment]')) b.disabled = state.ids.length > 1 || blocked.has('fragment')
  }

  function drawList() {
    const {mol, ids} = state
    const filter = $('[type=search]').value.trim().toLowerCase()
    const isElement = filter && mol.atoms.some(a => a.element.toLowerCase() === filter)
    results = filter ? mol.atoms.filter(a => isElement
      ? a.element.toLowerCase() === filter : labels.get(a.id).toLowerCase().includes(filter)) : mol.atoms
    page = Math.min(page, Math.max(0, Math.ceil(results.length / pageSize) - 1))
    $('.bc-list-info small').textContent = `${results.length} 个原子 · 点击可多选`
    action('all').textContent = filter ? '全选结果' : '全选'
    action('all').disabled = !results.length
    const order = new Map(ids.map((id,i) => [id,i+1]))
    const atoms = $('.bc-atoms')
    const focused = document.activeElement?.dataset.index
    const rows = []
    for (const [i,a] of results.slice(page * pageSize, (page + 1) * pageSize).entries()) {
      const row = document.createElement('button')
      row.className = 'bc-grid'
      row.dataset.index = String(page * pageSize + i)
      row.setAttribute('aria-pressed', order.has(a.id))
      const label = labels.get(a.id), line = lineNumbers.get(a.id)
      row.title = `${label} · GJF 坐标第 ${line} 行 · ${a.element}  (${axes.map(k => a[k]).join(', ')}) Å`
      for (const value of [order.get(a.id) ?? '', label, line, ...axes.map(k => a[k].toFixed(3))]) {
        const cell = document.createElement('span')
        cell.textContent = value
        row.append(cell)
      }
      rows.push(row)
    }
    atoms.replaceChildren(...rows)
    if (focused != null) rows.find(row => row.dataset.index === focused)?.focus({preventScroll:true})
    $('.bc-pager').hidden = results.length <= pageSize
    $('.bc-pager small').textContent = `${page + 1} / ${Math.ceil(results.length / pageSize)}`
    action('prev').disabled = !page
    action('next').disabled = (page + 1) * pageSize >= results.length
  }

  function geometry(single) {
    const {mol, ids, element} = state
    const n = ids.length
    const pos = form('position')
    pos.hidden = n > 1
    pos.querySelector('button').textContent = single ? '应用坐标' : `添加 ${element}`
    for (const k of axes) pos.elements['position-' + k].value = single ? format(single[k]) : '0'
    const kind = measures[n]
    const hint = $('.bc-measure-hint')
    target.hidden = action('reverse').hidden = !kind
    target.querySelector('input').disabled = !kind
    target.querySelector('button.primary').disabled = !kind
    form('geometry').querySelector('h3').textContent = kind || '键长、键角与二面角'
    hint.textContent = '依次选择 2、3 或 4 个相连原子，调整键长、键角或二面角。'
    form('translate').hidden = !mol.atoms.length
    form('rotate').hidden = (n || mol.atoms.length) < 2
    if (!kind) return
    try {
      const value = measureGeometry(mol,ids)
      const unit = n === 2 ? 'Å' : '°'
      const connected = ids.slice(1).every((id,i) => mol.bonds.some(({a,b}) =>
        (a === ids[i] && b === id) || (b === ids[i] && a === id)))
      if (!connected) {
        if (n === 2) form('geometry').querySelector('h3').textContent = '原子间距'
        hint.textContent = `当前 ${format(value)} ${unit} · 按成键顺序选择后可调整`
        target.hidden = true
        target.querySelector('input').disabled = true
        return
      }
      hint.textContent = `当前 ${format(value)} ${unit} · 移动 ${labels.get(ids.at(-1))} 一侧`
      target.querySelector('input').value = format(value)
      if (state.locks?.length) {
        // 与拖动手柄相同，试算一次微调以覆盖选区外跟随移动的锁点。反向选择仍可用。
        const delta = n === 2 ? .01 : value > 179 ? -1 : 1
        try { editMolecule(mol,{type:'geometry',ids,value:value+delta},{locks:state.locks}) }
        catch (error) {
          hint.textContent = error.message
          target.querySelector('input').disabled = target.querySelector('button.primary').disabled = true
        }
      }
    } catch (error) {
      hint.textContent = error.message
      target.hidden = true
      target.querySelector('input').disabled = true
    }
  }

  function update(next) {
    const {mol,ids,element,tool,readOnly,canUndo,canRedo} = next
    const n = ids.length
    const single = n === 1 && mol.atoms.find(a => a.id === ids[0])
    const labelsChanged = state?.mol !== mol || state?.originMol !== next.originMol
    const changed = labelsChanged || state.ids.length !== n || state.ids.some((id,i) => id !== ids[i])
    const locksChanged = state?.locks?.length !== next.locks?.length || next.locks?.some((id,i) => id !== state?.locks?.[i])
    if (changed || locksChanged) blocked = lockedControls(next)
    if (state?.mol !== mol) lineNumbers = new Map(mol.atoms.map((a,i) => [a.id,i+1]))
    if (labelsChanged) {
      labels = atomLabels(mol,next.originMol)
      $('.bc-numbering').hidden = !next.originMol
    }
    state = next
    action('undo').disabled = !canUndo
    action('redo').disabled = !canRedo
    $('.bc-copy').hidden = !readOnly
    action('copyGeometry').disabled = !mol.atoms.length
    for (const field of all('fieldset')) field.disabled = readOnly
    for (const b of all('[data-format]')) b.disabled = !mol.atoms.length
    action('select').setAttribute('aria-pressed',tool === 'select')
    action('select').querySelector('span').textContent = n ? `已选 ${n}` : '选择原子'
    action('deselect').hidden = !n
    const selection = $('.bc-ids')
    selection.textContent = n ? ids.slice(0,4).map(id => labels.get(id)).join(' → ') + (n > 4 ? ' …' : '') : '框选或按 Shift 追加'
    selection.title = n ? ids.slice(0,50).map(id => labels.get(id)).join(' → ') + (n > 50 ? ' …' : '') : ''
    action('element').querySelector('b').textContent = element
    action('add').textContent = single ? '连接原子' : '添加原子'
    action('add').disabled = n > 1 || blocked.has('add')
    for (const name of ['replace','delete']) action(name).disabled = !n || blocked.has(name)
    $('.bc-atom-hint').textContent = blocked.has('replace') ? '锁定原子不可替换或删除' :
      blocked.has('add') ? '待取代的氢已锁定' :
      n > 1 ? '可批量替换或删除' : single ? (single.element === 'H' ? '连接时取代所选氢' : '饱和时自动替换端氢') : '单选后可连接或替换'
    $('.bc-frag-hint').textContent = blocked.has('fragment') ? '待取代的氢已锁定' :
      n > 1 ? '请单选或取消选择' : single ? `连接到 ${labels.get(single.id)}` : '独立插入 · 自动补氢'
    if (!$('.bc-frags').childElementCount) fragments()
    for (const b of all('[data-fragment]')) b.disabled = n > 1 || blocked.has('fragment')
    for (const scope of all('.bc-scope')) scope.textContent = n ? `所选 ${n} 个原子` : '全部原子'
    for (const name of ['addHydrogens','removeHydrogens','tidy']) action(name).disabled = !mol.atoms.length || blocked.has(name)
    for (const name of ['position','translate','rotate']) {
      for (const field of form(name).elements) field.disabled = blocked.has(name)
    }
    const bond = n === 2 && mol.bonds.find(({a,b}) => ids.includes(a) && ids.includes(b))
    $('.bc-bond-hint').textContent = n !== 2 ? '选择两个原子以建键或修改键级' : bond ? `当前为${orders[bond.order]}` : '未成键'
    for (const b of all('[data-order]')) {
      const order = Number(b.dataset.order)
      b.disabled = n !== 2 || (!order && !bond)
      b.setAttribute('aria-pressed',order === bond?.order)
    }
    if (changed || (locksChanged && n > 1)) {
      geometry(single)
      geometrySlider.refresh()
    }
    else if (!n) form('position').querySelector('button').textContent = `添加 ${element}`
    if (pane === 'list') drawList()
  }

  const guarded = fn => async event => {
    try { await fn(event) } catch (err) { actions.notify(err.message || String(err)) }
  }
  function edit(type, extra) {
    if (state.readOnly) return actions.notify('请先创建独立几何副本')
    return actions.apply({type,ids:[...state.ids],...extra})
  }
  $('[name=fragments]').onchange = fragments
  action('library').onclick = guarded(async () => {
    const button = action('library')
    if (state.readOnly || button.disabled) return
    button.disabled = true
    try {
      const [{openLibrary},items] = await Promise.all([import('./library.mjs'),catalogWithDrawings()])
      if (state.readOnly || el.hidden) return
      button.disabled = false
      button.focus({preventScroll:true})
      openLibrary({items,selected:blocked.has('fragment') ? 0 : state.ids.length, currentMult:state.mol.atoms.length ? state.multiplicity : 1,
        onInsert(id, attach, coupling) {
          if (state.readOnly || (attach && state.ids.length !== 1)) throw new Error('请关闭结构库并重新选择原子')
          if (attach && blocked.has('fragment')) throw new Error('待取代的氢已锁定，请解锁或改为独立放置。')
          edit('fragment',{fragment:id,ids:attach ? [...state.ids] : [],coupling})
          return true
        }
      })
    } finally { button.disabled = false }
  })
  $('[type=search]').oninput = () => { page = 0; drawList() }
  el.addEventListener('click', guarded(event => {
    const button = event.target.closest('button')
    if (!button || button.matches(':disabled')) return
    const {action:name,pane,fragment,order,format,index} = button.dataset
    const {ids,element} = state
    if (pane) return show(pane)
    if (format) return actions.exportFile(format)
    if (fragment) return edit('fragment',{fragment})
    if (order && button.getAttribute('aria-pressed') === 'true') return
    if (order) return Number(order) ? edit('bond',{order:Number(order)}) : edit('unbond')
    if (index != null) {
      const {id} = results[index]
      return actions.select(ids.includes(id) ? ids.filter(a => a !== id) : [...ids,id])
    }
    switch (name) {
      case 'undo': case 'redo': case 'copyGeometry': case 'element': return actions[name]()
      case 'select': return actions.tool('select')
      case 'deselect': return actions.select([])
      case 'reverse': return actions.select([...ids].reverse())
      case 'geo': return show('geo')
      case 'all': return actions.select(results.map(a => a.id))
      case 'prev': case 'next':
        page += name === 'next' ? 1 : -1
        drawList()
        body.scrollTop = 0
        return
      case 'add': case 'replace': return edit(name,{element})
      case 'delete': case 'addHydrogens': case 'removeHydrogens': case 'tidy': return edit(name)
    }
  }))
  el.addEventListener('submit', guarded(event => {
    event.preventDefault()
    const {dataset:{op},elements:fields} = event.target
    if (event.target.hidden || state.readOnly || blocked.has(op) || (op === 'geometry' && fields.value.disabled)) return
    if (op === 'geometry' && !$('.bc-target').hidden) return edit(op,{value:fields.value.valueAsNumber})
    if (op === 'rotate') return edit(op,{axis:fields.axis.value,angle:fields.angle.valueAsNumber})
    if (op === 'translate') return edit(op,{delta:axes.map(k => fields['translate-' + k].valueAsNumber)})
    if (op === 'position') {
      const current = state.mol.atoms.find(a => a.id === state.ids[0])
      // 对未修改的分量保留原始精度。
      const position = axes.map(k => {
        const field = fields['position-' + k]
        return current && field.value === format(current[k]) ? current[k] : field.valueAsNumber
      })
      return current ? edit(op,{position}) : edit('add',{element:state.element,position})
    }
  }))
  show(pane)
  return {update}
}
