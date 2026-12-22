import { icon } from './icons.mjs'
import { spinChoices } from './catalog.mjs'
import { mountPreview } from './library-preview.mjs'

const normalize = s => String(s ?? '').normalize('NFKC').replace(/\s+/g,'').replace(/[–−]/g, '-')
const sub = '₀₁₂₃₄₅₆₇₈₉'
const sup = '⁰¹²³⁴⁵⁶⁷⁸⁹'
const subscript = value => value.replace(/\d/g, d => sub[d])
function formula({formula, charge}) {
  const magnitude = Math.abs(charge) > 1 ? String(Math.abs(charge)).replace(/\d/g, d => sup[d]) : ''
  return subscript(formula) + magnitude + (charge < 0 ? '⁻' : charge > 0 ? '⁺' : '')
}

// Connect-only records are uncapped. Ordinary fragment presets store the H-capped molecule.
const condensed = {
  hydroxyl:'OH', methoxy:'OCH3', ethoxy:'OC2H5', formyl:'CHO', acetyl:'COCH3',
  carboxyl:'COOH', ester:'COOCH3', amino:'NH2', methylamino:'NHCH3', dimethylamino:'N(CH3)2',
  amide:'CONH2', thiol:'SH', funcThiocyanato:'SCN', funcIsothiocyanato:'NCS', funcPhosphino:'PH2'
}
function fragmentFormula(item) {
  if (item.attachOnly) return item.formula
  if (!item.attachable || !item.label.endsWith('基') || !['基础片段','烃基与脂环','官能团'].includes(item.group)) return ''
  return condensed[item.id] || item.formula.replace(/H(\d*)/, (_, n) =>
    !n || n === '1' ? '' : n === '2' ? 'H' : 'H' + (Number(n) - 1))
}

function markup() {
  return `
    <div class="lib-head">
      <h2 id="libTitle">分子结构库</h2><small data-count role="status"></small>
      <div class="lib-search">${icon('search')}
        <input type="search" placeholder="搜索中文名、英文名或分子式" aria-label="搜索中文名、英文名或分子式"
          autocomplete="off" spellcheck="false" autofocus>
      </div>
    </div>
    <div class="lib-body">
      <div class="lib-categories" role="group" aria-label="结构分类"></div>
      <select aria-label="结构分类"></select>
      <div class="lib-grid" role="listbox" aria-label="预制结构"></div>
      <div class="lib-empty" hidden>
        ${icon('search')}<h3>没有找到匹配的结构</h3>
        <p>试试其他名称、分子式或分类</p>
        <button class="outline" data-reset>查看全部结构</button>
      </div>
      <section class="lib-inspector" aria-label="结构预览">
        <div class="lib-views" role="group" aria-label="预览维度">
          <button data-preview="2d">二维</button><button data-preview="3d">三维</button>
        </div>
        <div class="lib-picture"></div>
        <h3></h3><p lang="en"></p>
        <dl>
          <dt data-formula-label>分子式</dt><dd data-field="formula"></dd>
          <dt data-mass-label>相对质量</dt><dd data-field="mass"></dd>
          <dt>电荷</dt><dd data-field="charge"></dd>
          <dt data-spin-label>自旋多重度</dt><dd data-field="multiplicity"></dd>
        </dl>
        <label class="lib-spin" hidden>总自旋多重度<select data-spin required></select></label>
        <p id="libHint"></p>
      </section>
    </div>
    <p role="alert" hidden></p>
    <div class="lib-foot">
      <div class="lib-modes" role="group" aria-label="插入方式">
        <button data-mode="place">独立放置</button>
        <button data-mode="attach" aria-describedby="libHint">连接选中原子</button>
      </div>
      <button class="outline" data-cancel>取消</button>
      <button class="primary" data-insert>插入结构</button>
    </div>`
}

// SVGs come only from the bundled catalogue. Keep project data and search text out of markup.
function card(item, index) {
  const button = document.createElement('button')
  button.dataset.structure = item.id
  button.dataset.index = index
  button.tabIndex = -1
  button.setAttribute('role','option')
  button.setAttribute('aria-selected','false')
  button.innerHTML = '<span class="lib-thumb" aria-hidden="true"></span><b></b><small></small>'
  button.querySelector('b').textContent = item.label
  const fragment = fragmentFormula(item)
  button.querySelector('small').textContent = fragment ? '–' + subscript(fragment) : formula(item)
  button.title = [item.label, item.en, fragment ? '–' + fragment : formula(item)].filter(Boolean).join(' · ')
  return button
}

export function openLibrary({items, selected, currentMult = 1, onInsert}) {
  const existing = document.querySelector('#structureLibrary[open]')
  if (existing) return existing
  const dialog = document.createElement('dialog')
  dialog.id = 'structureLibrary'
  dialog.setAttribute('aria-labelledby','libTitle')
  dialog.innerHTML = markup()
  const $ = selector => dialog.querySelector(selector)
  const search = $('input'), grid = $('.lib-grid'), categories = $('.lib-categories')
  const inspector = $('.lib-inspector'), picture = $('.lib-picture'), menu = $('.lib-body > select')
  const insert = $('[data-insert]'), spin = $('[data-spin]')
  const flat = $('[data-preview="2d"]'), spatial = $('[data-preview="3d"]')
  const attach = $('[data-mode=attach]'), place = $('[data-mode=place]'), error = $('[role=alert]')
  let group = '', shown = [], index = -1, preferAttach = selected === 1, pending = false
  let use3d = false, dispose

  const entries = items.map(item => {
    const fragment = fragmentFormula(item)
    const symbols = fragment ? [fragment, '-' + fragment] : [item.formula, formula(item)]
    const fields = [item.label, item.en, ...symbols].map(normalize)
    const capped = fragment && !item.attachOnly ? normalize(item.formula).toLowerCase() : ''
    return {item, fields, folded:fields.map(s => s.toLowerCase()), capped}
  })
  const groups = ['', ...new Set(items.map(item => item.group))]
  for (const name of groups) {
    const button = document.createElement('button')
    button.dataset.group = name
    button.innerHTML = '<span></span><small></small>'
    button.firstChild.textContent = name || '全部结构'
    button.title = button.firstChild.textContent
    button.onclick = () => filter(name)
    categories.append(button)
    menu.add(new Option(button.title, name))
  }

  // Defer the path-heavy drawings until their rows approach the visible area.
  const thumbnails = new IntersectionObserver(changes => {
    for (const {target, isIntersecting} of changes) {
      if (!isIntersecting || !grid.contains(target)) continue
      target.firstChild.innerHTML = shown[target.dataset.index].svg
      thumbnails.unobserve(target)
    }
  }, {root:grid, rootMargin:'170px 0px'})

  function filter(next) {
    group = menu.value = next
    const text = normalize(search.value), query = text.toLowerCase()
    const counts = new Map()
    const ranked = [[], [], [], [], []]
    let total = 0
    for (const {item, fields, folded, capped} of entries) {
      if (query && capped !== query && !folded.some(s => s.includes(query))) continue
      total++
      counts.set(item.group,(counts.get(item.group) || 0) + 1)
      if (group && group !== item.group) continue
      // Searching H2O should select water before the H-capped hydroxyl group.
      const rank = !query || fields.includes(text) ? 0 : folded.includes(query) ? 1 :
        capped === query ? 2 : folded.some(s => s.startsWith(query)) ? 3 : 4
      ranked[rank].push(item)
    }
    shown = ranked.flat()
    for (const [i, button] of Array.from(categories.children).entries()) {
      const name = button.dataset.group
      const count = name ? counts.get(name) || 0 : total
      button.tabIndex = name === group ? 0 : -1
      button.setAttribute('aria-pressed', name === group)
      button.lastChild.textContent = count
      menu.options[i].textContent = button.title + '  ·  ' + count
    }
    $('[data-count]').textContent = shown.length + ' 种'
    $('.lib-empty').hidden = !!shown.length
    error.hidden = true
    inspector.hidden = grid.hidden = insert.disabled = !shown.length
    $('.lib-modes').hidden = !shown.length
    index = -1
    thumbnails.disconnect()
    grid.replaceChildren(...shown.map(card))
    grid.scrollTop = 0
    for (const button of grid.children) thumbnails.observe(button)
    if (shown.length) select(0)
    else clearPreview()
  }

  function updateMode() {
    const item = shown[index]
    place.disabled = !!item.attachOnly
    attach.disabled = selected !== 1 || !item.attachable
    const connect = place.disabled || (preferAttach && !attach.disabled)
    insert.disabled = (connect && attach.disabled) || (!spin.disabled && !spin.value)
    place.setAttribute('aria-pressed', !connect)
    attach.setAttribute('aria-pressed', connect)
    const anchor = item.anchor ? '连接位点 ' + item.anchor + '。' : ''
    $('#libHint').classList.toggle('lib-marked', !!anchor)
    let hint
    if (item.attachOnly) hint = '此片段仅可连接。' + (attach.disabled ? '请先在画布上单选一个原子。' : '')
    else if (!spin.disabled) hint = '两个组分均为开壳层，请选择组合后的总自旋多重度。'
    else if (!item.attachable) hint = '此结构仅支持独立放置。'
    else if (selected !== 1) hint = '先在画布上单选一个原子即可连接。'
    else hint = connect ? '连接时移除位点上的端氢。' : '单独加入画布，保留现有化学键。'
    $('#libHint').textContent = anchor + hint
    const capped = !item.attachOnly && (connect || fragmentFormula(item))
    $('[data-formula-label]').textContent = capped ? '补氢后分子式' : item.attachOnly ? '基团式' : '分子式'
    $('[data-mass-label]').textContent = capped ? '补氢后相对质量' : '相对质量'
    insert.textContent = connect ? '连接结构' : '插入结构'
    error.hidden = true
  }

  function clearPreview() {
    dispose?.()
    dispose = undefined
    picture.replaceChildren()
  }

  function preview(spatialView) {
    clearPreview()
    use3d = spatialView
    flat.setAttribute('aria-pressed', !use3d)
    spatial.setAttribute('aria-pressed', use3d)
    if (use3d) dispose = mountPreview(picture, shown[index])
    else picture.innerHTML = shown[index].svg
  }

  function select(i, focus = false) {
    const item = shown[i]
    if (!item) return
    const previous = grid.children[index], current = grid.children[i]
    if (current === previous) {
      if (focus) current.focus()
      return
    }
    if (previous) {
      previous.tabIndex = -1
      previous.setAttribute('aria-selected', 'false')
    }
    index = i
    current.tabIndex = 0
    current.setAttribute('aria-selected', 'true')
    if (focus) {
      current.focus({preventScroll:true})
      current.scrollIntoView({block:'nearest'})
    }
    preview(use3d)
    $('.lib-inspector h3').textContent = item.label
    $('[lang=en]').textContent = item.en
    $('[data-field=formula]').textContent = formula(item)
    $('[data-field=mass]').textContent = Number.isFinite(item.mass) ? item.mass.toFixed(3) : '—'
    $('[data-field=charge]').textContent = item.charge > 0 ? '+' + item.charge : item.charge
    $('[data-spin-label]').hidden = $('[data-field=multiplicity]').hidden = !!item.attachOnly
    $('[data-field=multiplicity]').textContent = item.multiplicity
    spin.disabled = $('.lib-spin').hidden = !(currentMult > 1 && item.multiplicity > 1)
    spin.replaceChildren()
    if (!spin.disabled) {
      spin.add(new Option('请选择',''))
      for (const n of spinChoices(currentMult,item.multiplicity)) spin.add(new Option(String(n),String(n)))
    }
    inspector.scrollTop = 0
    updateMode()
  }

  async function apply() {
    if (pending || insert.disabled || !shown[index]) return
    pending = insert.disabled = true
    dialog.setAttribute('aria-busy', 'true')
    try {
      const coupling = spin.disabled ? undefined : Number(spin.value)
      if (await onInsert(shown[index].id, attach.getAttribute('aria-pressed') === 'true', coupling)) dialog.close()
      else throw new Error('无法插入此结构，请核对所选原子或插入方式。')
    } catch (reason) {
      error.textContent = reason.message || String(reason)
      error.hidden = false
    } finally {
      pending = insert.disabled = false
      dialog.removeAttribute('aria-busy')
    }
  }

  search.oninput = () => filter(group)
  menu.onchange = () => filter(menu.value)
  spin.onchange = updateMode
  grid.onclick = event => {
    const button = event.target.closest('[data-structure]')
    if (button) select(Number(button.dataset.index))
  }
  grid.ondblclick = event => {
    if (event.target.closest('[data-structure]')) apply()
  }
  $('[data-reset]').onclick = () => { search.value = ''; filter(''); search.focus() }
  flat.onclick = () => preview(false)
  spatial.onclick = () => preview(true)
  place.onclick = () => { preferAttach = false; updateMode() }
  attach.onclick = () => { preferAttach = true; updateMode() }
  $('[data-cancel]').onclick = () => dialog.close()
  insert.onclick = apply
  dialog.oncancel = event => { if (pending) event.preventDefault() }
  dialog.onclose = () => { thumbnails.disconnect(); clearPreview(); dialog.remove() }
  dialog.onkeydown = event => {
    event.stopPropagation()
    if (event.isComposing) return
    if (pending) return event.preventDefault()
    const {key, target} = event
    if ((event.ctrlKey || event.metaKey) && key.toLowerCase() === 'f') {
      event.preventDefault()
      search.focus()
      search.select()
    } else if (key === 'Escape' && search.value) {
      event.preventDefault()
      search.value = ''
      filter(group)
      search.focus()
    } else if (categories.contains(target)) {
      const destination = {ArrowUp:target.previousElementSibling, ArrowDown:target.nextElementSibling,
        Home:categories.firstChild, End:categories.lastChild}[key]
      if (destination) {
        event.preventDefault()
        destination.focus()
        destination.click()
      }
    } else if (shown.length && (target === search || grid.contains(target))) {
      if (key === 'Enter') {
        event.preventDefault()
        if (!event.repeat) apply()
      } else if (target === search && key === 'ArrowDown') {
        event.preventDefault()
        select(index, true)
      } else if (target !== search) {
        const columns = getComputedStyle(grid).gridTemplateColumns.split(' ').length
        const lastRow = Math.floor((shown.length-1) / columns)
        const destination = {ArrowLeft:index-1, ArrowRight:index+1, ArrowUp:index < columns ? index : index-columns,
          ArrowDown:Math.floor(index / columns) === lastRow ? index : index+columns, Home:0, End:shown.length-1}[key]
        if (Number.isInteger(destination)) {
          event.preventDefault()
          select(Math.max(0, Math.min(shown.length-1, destination)), true)
        }
      }
    }
  }
  document.body.append(dialog)
  filter('')
  dialog.showModal()
  return dialog
}
