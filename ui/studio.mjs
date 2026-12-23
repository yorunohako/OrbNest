import { icon } from './icons.mjs'

const keys = {r:'navigate',s:'select',m:'measure',d:'draw',g:'handles',f:'fit',v:'display',i:'inspector',l:'lock'}

export function studioShortcut(e) {
  if (e.defaultPrevented || e.repeat || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey ||
      e.target?.isContentEditable || ['INPUT','SELECT','TEXTAREA'].includes(e.target?.tagName) ||
      e.target?.closest?.('[role="textbox"],dialog')) return null
  const key = e.key.toLowerCase()
  return Object.hasOwn(keys,key) ? keys[key] : null
}

export function toggleLocks(locks, ids) {
  const next = new Set(locks)
  const remove = ids.every(id=>next.has(id))
  for (const id of ids) remove ? next.delete(id) : next.add(id)
  return [...next]
}

// All dimensions are viewport-local CSS pixels, including the radius and handle bounds.
// Null docks the controls outside the projection without resizing the canvas.
export function placeStudioBar({width,height,barWidth:w,barHeight:h,points,ids,obstacles=[]}) {
  const edge = 7
  if (width < w + 2*edge || height < h + 2*edge) return null
  const selected = new Set(ids)
  let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity
  for (const {id,x,y,r=0} of points) {
    if (!selected.has(id) || x+r<0 || x-r>width || y+r<0 || y-r>height) continue
    left = Math.min(left,x-r)
    right = Math.max(right,x+r)
    top = Math.min(top,y-r)
    bottom = Math.max(bottom,y+r)
  }
  if (left === Infinity) return null
  const endX = width - edge - w, endY = height - edge - h
  const midX = (left+right-w)/2, midY = (top+bottom-h)/2
  // Leave room for labels on either side of the highlighted atoms.
  const candidates = [
    [midX,top-h-34], [midX,bottom+34], [right+14,midY], [left-w-14,midY],
    [midX,edge], [midX,endY], [edge,midY], [endX,midY],
    [edge,edge], [endX,edge], [edge,endY], [endX,endY],
  ]
  for (const [x,y] of candidates) {
    const a = Math.max(edge,Math.min(endX,Math.round(x)))
    const b = Math.max(edge,Math.min(endY,Math.round(y)))
    // The SVG hit path has a 22 px stroke outside its geometric bounding box.
    if (obstacles.some(box=>a+w+12>box.left && a-12<box.right && b+h+12>box.top && b-12<box.bottom)) continue
    if (points.some(p=>{
      const dx = Math.max(0,a-p.x,p.x-a-w), dy = Math.max(0,b-p.y,p.y-b-h)
      const radius = (p.r ?? 0) + 9
      return dx*dx + dy*dy < radius*radius
    })) continue
    return {left:a,top:b}
  }
  return null
}

const paths = {
  handles:'M7 14l9-8m2 2v8M8 16a2.8 2.8 0 1 1-5.6 0A2.8 2.8 0 1 1 8 16ZM20.5 5.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0ZM20.5 18.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0ZM12 11q2 2 2 5',
  display:'M2.4 11.9Q6.5 5 12 5t9.6 6.9Q17.5 19 12 19t-9.6-7.1ZM15.3 12a3.3 3.3 0 1 1-6.6 0 3.3 3.3 0 1 1 6.6 0Z',
  view:'M4.5 6.5h3L9 4.2h6l1.5 2.3h3Q22 6.5 22 9v8q0 2.5-2.5 2.5h-15Q2 19.5 2 17V9q0-2.5 2.5-2.5ZM16 12.8a4 4 0 1 1-8 0 4 4 0 1 1 8 0Z',
  export:'M12 15V2m-4 4 4-4 4 4M7.5 9H6q-2 0-2 2v8q0 2 2 2h12q2 0 2-2v-8q0-2-2-2h-1.5',
  inspector:'M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2Zm9.3 0v16m3-11.5h.8m-.8 3h.8',
  more:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM8 12h.4m3.4 0h.4m3.4 0h.4',
  lock:'M7.5 10V7a4.5 4.5 0 1 1 9 0v3M6 10h12q2 0 2 2v7q0 2-2 2H6q-2 0-2-2v-7q0-2 2-2Zm6 4.3v2.4',
  unlock:'M7.5 10V7a4.5 4.5 0 1 1 9 0M6 10h12q2 0 2 2v7q0 2-2 2H6q-2 0-2-2v-7q0-2 2-2Zm6 4.3v2.4',
  replace:'M4 8h16m-4-4 4 4-4 4M20 16H4m4 4-4-4 4-4',
  compare:'M3 6h12v12H3zM9 3h12v12H9z',
}
const glyph = name=>paths[name]
  ? '<svg class="orb-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="'+paths[name]+'"/></svg>'
  : icon(name)
const shortcut = name=>Object.keys(keys).find(key=>keys[key]===name)?.toUpperCase()
function button(name,label,showLabel=false,shape=name) {
  const key = shortcut(name)
  const hotkey = key ? ' aria-keyshortcuts="'+key+'"' : ''
  return '<button type="button" data-studio="'+name+'" aria-label="'+label+'" title="'+label+(key?' ('+key+')':'')+
    '"'+hotkey+'>'+glyph(shape)+(showLabel?'<span>'+label+'</span>':'')+'</button>'
}

function choices(label,name,options) {
  return '<div class="studio-line"><b>'+label+'</b><div role="group" aria-label="'+label+'" class="studio-choices">'+
    options.map(([value,text])=>'<button type="button" data-setting="'+name+'" value="'+value+'">'+text+'</button>').join('')+
    '</div></div>'
}

function displayPanel() {
  return '<div class="studio-panel-title"><strong>分子显示</strong><small></small></div>'+
    choices('样式','mode',[['ball','球棍'],['space','空间填充'],['wire','线框'],['stick','骨架']])+
    choices('投影','projection',[['orthographic','正交'],['perspective','透视']])+
    choices('材质','material',[['gloss','高光'],['matte','哑光']])+
    '<div class="studio-effects"><label><input type="checkbox" data-setting="shadows">柔和阴影</label>'+
    '<label><input type="checkbox" data-setting="ao">环境光遮蔽</label></div>'+
    '<div class="studio-line studio-color"><b>配色</b><select aria-label="配色元素"></select>'+
    '<input type="color" aria-label="元素颜色"><button type="button" data-studio="resetColors" title="恢复全部元素默认颜色">恢复默认</button></div>'
}

export function mountStudio(host,ctx) {
  const doc = host.ownerDocument, win = doc.defaultView
  const stage = host.parentElement, model = stage.closest('#model'), work = model.closest('#work')
  const $ = selector=>model.querySelector(selector)
  const cmd = name=>$('[data-studio="'+name+'"]')
  const {view} = ctx
  const events = new AbortController()
  const {signal} = events
  const added = [], moved = []
  function add(parent,className,markup,before=null) {
    const el = doc.createElement('div')
    el.className = className
    el.innerHTML = markup
    parent.insertBefore(el,before)
    added.push(el)
    return el
  }
  function move(el,parent,before=null) {
    const marker = doc.createComment(el.id || el.className)
    el.before(marker)
    moved.push([el,marker])
    parent.insertBefore(el,before)
  }

  work.classList.add('studio-on')
  const head = add($('.model-head'),'studio-head',button('more','更多操作')+button('inspector','检查器'))
  move($('#importBtn'),head,head.firstChild)
  const strip = add(model,'studio-strip','',stage)
  strip.setAttribute('role','group')
  strip.setAttribute('aria-label','三维工具')
  const tools = $('.toolbox')
  move(tools,strip)
  tools.insertAdjacentHTML('beforeend',button('handles','几何手柄'))
  added.push(cmd('handles'))
  const views = add(strip,'studio-views',button('display','显示',true)+button('view','视角',true)+button('export','导出图片',true))
  move($('#camera'),views)
  const readout = add(model,'studio-readout','',stage.nextSibling)
  move($('#engine'),readout)
  move($('#picked'),readout)
  const bar = add(readout,'studio-context','<span class="studio-count"></span>'+button('lock','锁定',true)+
    button('replace','替换',true)+button('delete','删除所选原子',false,'trash'))
  bar.hidden = true
  bar.setAttribute('role','group')
  bar.setAttribute('aria-label','所选原子')
  move($('#erase'),bar)
  const inspector = cmd('inspector')
  const panels = new Map()
  for (const [name,markup] of [
    ['display',displayPanel()],
    ['view',button('pivotSelection','绕所选原子旋转',true,'fit')+button('pivotMolecule','绕分子中心旋转',true,'rotate')+
      '<div class="studio-separator"></div>'+button('saveView','保存当前视角',true,'save')+button('restoreView','恢复视角',true,'view')+
      '<div class="studio-navigation-guide"><span>左键旋转　中键平移</span><span>右键绕视线轴旋转</span><span>滚轮指向缩放　F 复位</span></div>'],
    ['more',button('check','检查结构',true,'shield')+button('compare','对照结构',true)]
  ]) {
    const opener = cmd(name)
    const pop = add(model,'studio-panel studio-'+name,markup)
    pop.id = 'studio-'+name
    pop.hidden = true
    pop.setAttribute('role','group')
    pop.setAttribute('aria-label',opener.getAttribute('aria-label'))
    opener.setAttribute('aria-expanded','false')
    opener.setAttribute('aria-controls',pop.id)
    panels.set(name,pop)
  }
  const toolButtons = [...tools.querySelectorAll('[data-tool]'),$('#camera')]
  const oldTitles = toolButtons.map(b=>b.title)
  for (const b of toolButtons) {
    const key = shortcut(b.dataset.tool || 'fit')
    b.setAttribute('aria-keyshortcuts',key)
    b.title += ' ('+key+')'
  }
  const display = panels.get('display')
  const element = display.querySelector('select')
  const color = display.querySelector('[type=color]')
  const count = bar.querySelector('.studio-count')
  let openName = null, frame = 0, lastBuild, previousStep
  const collapsed = new Set()
  const readOnly = ()=>!!ctx.readOnly?.()
  const isBuild = ()=>work.classList.contains('build')
  const pane = ()=>isBuild()?'builder':'panel'
  const focus = node=>node?.focus({preventScroll:true})

  function updateColor() {
    const symbol = element.value
    color.disabled = element.disabled = !symbol
    if (symbol) color.value = view.getDisplay().colors[symbol] ?? view.getColor(symbol)
  }
  function updateDisplay() {
    const settings = view.getDisplay()
    for (const b of display.querySelectorAll('button[data-setting]')) {
      b.setAttribute('aria-pressed',String(settings[b.dataset.setting]===b.value))
    }
    for (const field of display.querySelectorAll('input[data-setting]')) field.checked = settings[field.dataset.setting]
    const symbols = [...new Set(ctx.getStep().mol.atoms.map(atom=>atom.element))].sort()
    const keep = element.value
    if (symbols.join() !== Array.from(element.options,o=>o.value).join()) {
      element.replaceChildren(...symbols.map(s=>new win.Option(s,s)))
      if (symbols.includes(keep)) element.value = keep
    }
    cmd('resetColors').disabled = !Object.keys(settings.colors).length
    updateColor()
  }
  function updateInspector() {
    const expanded = !collapsed.has(pane())
    work.classList.toggle('studio-collapsed',!expanded)
    const title = (expanded?'收起':'展开')+(isBuild()?'构建':'参数')+'检查器'
    inspector.title = title+' (I)'
    inspector.setAttribute('aria-label',title)
    inspector.setAttribute('aria-expanded',String(expanded))
    inspector.setAttribute('aria-controls',pane())
  }

  function position() {
    if (signal.aborted || work.hidden || !host.clientWidth) return
    if (openName) {
      const pop = panels.get(openName)
      const anchor = cmd(openName).getBoundingClientRect()
      const bounds = model.getBoundingClientRect()
      pop.style.setProperty('--studio-top',Math.ceil(anchor.bottom-bounds.top+6)+'px')
      pop.style.right = Math.max(8,Math.min(bounds.width-pop.offsetWidth-8,bounds.right-anchor.right))+'px'
      if (openName==='display') {
        const backend = view.backend()==='webgl2' ? 'WebGL 2' : '软件渲染'
        const status = display.querySelector('small')
        if (status.textContent!==backend) status.textContent = backend
      }
    }
    if (bar.hidden) return
    const bounds = host.getBoundingClientRect()
    const obstacles = [...host.querySelectorAll('.geometry-handles [data-handle], .geometry-handles .handle-value')]
      .map(node=>node.getBoundingClientRect()).filter(rect=>rect.width || rect.height)
      .map(rect=>({left:rect.left-bounds.left,top:rect.top-bounds.top,
        right:rect.right-bounds.left,bottom:rect.bottom-bounds.top}))
    const box = placeStudioBar({width:host.clientWidth,height:host.clientHeight,
      barWidth:bar.offsetWidth,barHeight:bar.offsetHeight,points:view.projectAtoms(),ids:ctx.getSelection(),obstacles})
    readout.classList.toggle('is-docked',!box)
    if (box) {
      const origin = readout.getBoundingClientRect()
      bar.style.left = Math.round(bounds.left-origin.left+box.left)+'px'
      bar.style.top = Math.round(bounds.top-origin.top+box.top)+'px'
    }
  }
  function schedule() {
    if (!signal.aborted && !frame && (openName || !bar.hidden)) {
      frame = win.requestAnimationFrame(()=>{frame = 0; position()})
    }
  }
  function close(restore=false) {
    if (!openName) return
    const opener = cmd(openName)
    panels.get(openName).hidden = true
    opener.setAttribute('aria-expanded','false')
    openName = null
    if (restore) focus(opener)
  }
  function togglePanel(name) {
    if (openName===name) return close(true)
    close()
    const pop = panels.get(name)
    if (name==='display') updateDisplay()
    if (name==='view') {
      cmd('pivotSelection').disabled = !ctx.getSelection().length
      cmd('pivotMolecule').disabled = !ctx.getStep().mol.atoms.length
    }
    openName = name
    pop.hidden = false
    cmd(name).setAttribute('aria-expanded','true')
    position()
    focus(pop.querySelector('button[aria-pressed=true],button:enabled:not([aria-pressed])'))
  }
  function refresh() {
    if (signal.aborted) return
    const step = ctx.getStep()
    if (work.hidden || lastBuild!==isBuild() || previousStep!==step.id) close()
    lastBuild = isBuild()
    previousStep = step.id
    updateInspector()
    const ids = ctx.getSelection(), tool = ctx.getTool()
    const protectedStep = readOnly(), empty = !step.mol.atoms.length
    cmd('handles').setAttribute('aria-pressed',String(tool==='handles'))
    cmd('handles').disabled = protectedStep || empty
    for (const name of ['saveView','export','check','compare']) cmd(name).disabled = empty
    const hide = !ids.length || !['select','handles'].includes(tool)
    if (hide && bar.contains(doc.activeElement)) focus($('.selection-layer:not([hidden])') || host.querySelector('canvas'))
    bar.hidden = hide
    if (hide) readout.classList.remove('is-docked')
    else {
      const locks = new Set(ctx.getLocks())
      const locked = ids.filter(id=>locks.has(id)).length
      count.textContent = '已选 '+ids.length
      count.title = ids.length+' 个原子，其中 '+locked+' 个已锁定'
      const lock = cmd('lock')
      const unlock = locked===ids.length
      const label = unlock?'解锁':'锁定'
      if (lock.textContent!==label) lock.innerHTML = glyph(unlock?'unlock':'lock')+'<span>'+label+'</span>'
      lock.setAttribute('aria-label',label+'所选原子')
      lock.title = label+'所选原子 (L) · 仅限本步编辑，不写入 Gaussian 约束'
      lock.disabled = protectedStep
      cmd('replace').disabled = cmd('delete').disabled = protectedStep || locked>0
      cmd('delete').hidden = tool==='select'
    }
    if (openName==='display') updateDisplay()
    schedule()
  }

  async function run(operation) {
    try { await operation() }
    catch (error) { ctx.notify(error.message || String(error)) }
    finally { refresh() }
  }
  function setDisplay(patch) {
    return ctx.setDisplay ? ctx.setDisplay(patch) : view.setDisplay(patch)
  }
  function activate(name) {
    if (panels.has(name)) return togglePanel(name)
    if (name==='resetColors') return setDisplay({colors:{}})
    close(true)
    if (name==='inspector') {
      const id = pane()
      if (collapsed.has(id)) collapsed.delete(id)
      else collapsed.add(id)
      updateInspector()
      return
    }
    if (name==='lock') {
      const ids = ctx.getSelection()
      if (ids.length && !readOnly()) return ctx.setLocks(toggleLocks(ctx.getLocks(),ids))
      return
    }
    return ctx.action(name)
  }
  model.addEventListener('click',e=>{
    const b = e.target.closest('button[data-studio],button[data-setting]')
    if (!b || b.disabled) return
    if (b.dataset.setting) {
      if (b.getAttribute('aria-pressed')!=='true') run(()=>setDisplay({[b.dataset.setting]:b.value}))
    } else run(()=>activate(b.dataset.studio))
  },{signal})
  display.addEventListener('change',e=>{
    const field = e.target
    if (field===element) updateColor()
    else if (field===color) run(()=>setDisplay({colors:{...view.getDisplay().colors,[element.value]:field.value}}))
    else if (field.dataset.setting) run(()=>setDisplay({[field.dataset.setting]:field.checked}))
  },{signal})

  function outside(target) {
    return openName && !panels.get(openName).contains(target) && !cmd(openName).contains(target)
  }
  doc.addEventListener('pointerdown',e=>{
    if (!outside(e.target)) return
    close()
    // Dismissing a panel on the drawing surface must not place an atom.
    if (stage.contains(e.target)) {
      e.preventDefault()
      e.stopPropagation()
    }
  },{capture:true,signal})
  doc.addEventListener('focusin',e=>{
    if (outside(e.target)) close()
  },{signal})
  win.addEventListener('keydown',e=>{
    if (work.hidden || work.closest('[inert]') || e.isComposing || e.defaultPrevented || doc.querySelector('dialog[open]')) return
    if (e.key==='Escape' && openName) {
      e.preventDefault()
      e.stopPropagation()
      close(true)
      return
    }
    if (e.target!==doc.body && !model.contains(e.target)) return
    const group = e.target.closest('.studio-choices,.studio-view,.studio-more,.studio-context,.studio-strip,.studio-head')
    if (group && e.target.matches('button') && !e.altKey && !e.ctrlKey && !e.metaKey &&
        ['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End'].includes(e.key)) {
      const buttons = [...group.querySelectorAll('button:enabled')].filter(b=>b.getClientRects().length)
      const step = ['ArrowLeft','ArrowUp'].includes(e.key) ? -1 : 1
      const index = (buttons.indexOf(e.target)+step+buttons.length)%buttons.length
      e.preventDefault()
      focus(e.key==='Home'?buttons[0]:e.key==='End'?buttons.at(-1):buttons[index])
      return
    }
    const name = studioShortcut(e)
    if (!name || (openName && name!==openName)) return
    if (['select','navigate','measure','draw'].includes(name)) {
      e.preventDefault()
      run(()=>ctx.setTool(name))
      return
    }
    const b = name==='fit' ? $('#camera') : cmd(name)
    if (b && !b.disabled && b.getClientRects().length) {
      e.preventDefault()
      b.click()
    }
  },{capture:true,signal})

  const resize = new win.ResizeObserver(schedule)
  resize.observe(host)
  resize.observe(bar)
  resize.observe(model)
  const unsubscribe = view.subscribe?.(schedule)
  refresh()
  return {
    refresh,
    destroy() {
      if (signal.aborted) return
      close()
      events.abort()
      resize.disconnect()
      unsubscribe?.()
      win.cancelAnimationFrame(frame)
      for (const [el,marker] of moved.reverse()) marker.replaceWith(el)
      for (const el of added) el.remove()
      toolButtons.forEach((b,i)=>{
        b.title = oldTitles[i]
        b.removeAttribute('aria-keyshortcuts')
      })
      work.classList.remove('studio-on','studio-collapsed')
    }
  }
}
