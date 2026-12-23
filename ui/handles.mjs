import { editMolecule, measureGeometry } from './builder-core.mjs'

const rad = Math.PI / 180
const clamp = (v,lo,hi) => Math.max(lo,Math.min(hi,v))
const wrap = a => a - 360 * Math.floor((a + 180) / 360)
const kinds = [,, 'distance','angle','dihedral']
const names = [,, '键长','键角','二面角']
const format = (n,v) => n === 2 ? v.toFixed(3) + ' Å' : v.toFixed(2) + '°'
const same = (a,b) => a.length === b.length && a.every((v,i) => v === b[i])
const sub = (a,b) => ({x:a.x-b.x, y:a.y-b.y, z:a.z-b.z})
const add = (a,b,t) => ({x:a.x+t*b.x, y:a.y+t*b.y, z:a.z+t*b.z})
const dot = (a,b) => a.x*b.x + a.y*b.y + a.z*b.z
const cross = (a,b) => ({x:a.y*b.z-a.z*b.y, y:a.z*b.x-a.x*b.z, z:a.x*b.y-a.y*b.x})
const norm = a => Math.hypot(a.x,a.y,a.z)
function unit(a) {
  const n = norm(a)
  return n < 1e-9 ? null : {x:a.x/n,y:a.y/n,z:a.z/n}
}
const path = points => 'M' + points.map(p => p.x + ' ' + p.y).join('L')
const span = (a,b) => Math.hypot(a.x-b.x,a.y-b.y)
const along = (p,u,t) => ({x:p.x+u.x*t, y:p.y+u.y*t})

function placeLabel(shape,points,host) {
  const candidates = shape.labels.map(p => ({
    x:clamp(p.x,47,host.clientWidth-47), y:clamp(p.y,16,host.clientHeight-16)
  }))
  return candidates.find(({x,y}) => {
    const overlaps = p => Math.hypot(Math.max(0,Math.abs(x-p.x)-43),
      Math.max(0,Math.abs(y-p.y)-12)) < (p.r ?? 8)+4
    if (overlaps(shape.knob)) return false
    for (const p of points.values()) if (overlaps(p)) return false
    return true
  }) ?? candidates[0]
}

function ruler(view,[a,b],[p,q],value) {
  const width = span(p,q)
  // When looking down a bond, offer a horizontal ruler at this depth.
  const flat = width < 24
  const u = flat ? {x:1,y:0} : {x:(q.x-p.x)/width,y:(q.y-p.y)/width}
  const normal = {x:-u.y,y:u.x}
  const start = along(p,normal,flat ? 38 : 16)
  const end = flat ? along(start,u,64) : along(q,normal,16)
  const middle = along(start,u,span(start,end)/2)
  // A perspective projection divides the segment non-uniformly. The projected
  // midpoint fixes the ratio of endpoint depths for the inverse mapping.
  const mid = view.project(add(a,sub(b,a),.5))
  const ratio = flat ? 1 : span(mid,p) / span(mid,q)
  const step = flat ? norm(sub(view.unproject(q.x+1,q.y,q.z),b)) : 0
  const gap = 20 + 32*Math.abs(normal.x)
  return {
    line:path([start,end]), knob:end,
    labels:[gap,-32-gap,gap+36,-68-gap].map(offset => along(middle,normal,offset)),
    drag(from,to) {
      const delta = (to.x-from.x)*u.x + (to.y-from.y)*u.y
      if (flat) return value + delta*step
      const t = 1 + delta/width, divisor = ratio + t*(1-ratio)
      if (divisor <= 0) throw new Error('超出透视范围，请旋转视角后重试。')
      return value * t / divisor
    }
  }
}

// The angular scale lies in the bond plane, or normal to the central
// bond for a torsion. In an edge-on view use a face-on dial instead.
function dial(view,[a,b,c,d],[p,q,r],value) {
  const center = d ? add(b,sub(c,b),.5) : b
  const o = view.project(center)
  const ba = sub(a,b), bc = sub(c,b)
  const axis = unit(d ? bc : cross(ba,bc))
  const u = axis && unit(add(ba,axis,-dot(ba,axis)))
  const v = u && cross(axis,u)
  const eye = view.unproject(o.x,o.y,o.z+1)
  const direction = unit(sub(center,eye))
  const radius = d ? 61 : clamp(Math.min(span(p,q),span(q,r))*.62,34,72)
  const scale = radius*norm(sub(view.unproject(o.x+1,o.y,o.z),center))
  const projected = v && direction && Math.abs(dot(axis,direction)) > .36
  const start = Math.atan2(o.y-p.y,p.x-o.x)
  const sign = axis && direction && dot(axis,direction) < 0 ? -1 : 1
  function at(degrees) {
    const t = degrees*rad
    if (projected) return view.project(add(add(center,u,scale*Math.cos(t)),v,scale*Math.sin(t)))
    return {x:o.x+radius*Math.cos(start+sign*t),y:o.y-radius*Math.sin(start+sign*t)}
  }
  function angle(pt) {
    if (span(pt,o) < 5) return null
    if (!projected) return sign * Math.atan2(o.y-pt.y,pt.x-o.x) / rad
    const point = view.unproject(pt.x,pt.y,o.z)
    const ray = sub(view.unproject(pt.x,pt.y,o.z+1),point)
    const t = dot(axis,sub(center,point)) / dot(axis,ray)
    if (!Number.isFinite(t)) return null
    const arm = sub(add(point,ray,t),center)
    return Math.atan2(dot(arm,v),dot(arm,u)) / rad
  }
  const arc = (start,end) => {
    const count = Math.max(1,Math.ceil(Math.abs(end-start)/5))
    return path(Array.from({length:count+1},(_,i) => at(start+i*(end-start)/count)))
  }
  const scaleGuide = {
    ring:d ? arc(0,360) : '',
    labels:[{x:o.x,y:o.y+radius+20},{x:o.x,y:o.y-radius-20},
      {x:o.x+radius+52,y:o.y},{x:o.x-radius-52,y:o.y}],
    // Keep the same plane, angular origin and radius from press to release.
    read(degrees) {
      const line = d ? arc(degrees-16,degrees+16) : arc(0,degrees)
      return {...scaleGuide,line,knob:at(degrees)}
    },
    drag(from,to,last) {
      const before = angle(from), after = angle(to)
      if (before == null || after == null) return last
      const next = last + wrap(after-before)
      return d ? wrap(next) : clamp(next,.01,180)
    }
  }
  return scaleGuide.read(value)
}

function set(el,attrs) {
  for (const [name,value] of Object.entries(attrs)) el.setAttribute(name,value)
  return el
}

export function mountHandles(host,ctx) {
  const {view,getStep,getTool,getLocks,getSelection,runEdit,notify} = ctx
  const doc = host.ownerDocument, win = doc.defaultView
  const svg = (tag,attrs = {}) => set(doc.createElementNS('http://www.w3.org/2000/svg',tag),attrs)
  const root = svg('svg',{class:'geometry-handles','aria-label':'几何编辑'})
  const marks = svg('g',{'aria-hidden':true}), guide = svg('g')
  const track = svg('path',{class:'handle-track'}), ring = svg('path',{class:'handle-ring'})
  const line = svg('path',{class:'handle-line'})
  const knob = svg('circle',{class:'handle-knob',r:6})
  const hit = svg('path',{role:'slider',tabindex:0})
  const title = svg('title')
  hit.append(title)
  const label = svg('g',{class:'handle-value'})
  const text = svg('text',{y:4,'text-anchor':'middle'})
  label.append(svg('rect',{x:-43,y:-12,width:86,height:24,rx:8}),text)
  guide.append(track,ring,line,knob,hit,label)
  root.append(marks,guide)
  host.append(root)
  const events = new AbortController()
  const options = {signal:events.signal,capture:true}
  let gesture, control
  const editable = () => getTool() === 'handles' && !ctx.readOnly?.() && getStep()?.mol
  function camera() {
    const {projection,mode} = view.getDisplay()
    const {yaw,pitch,roll,zoom,x,y,z,panX,panY} = view.getCamera()
    return [host.clientWidth,host.clientHeight,projection,mode,yaw,pitch,roll,zoom,x,y,z,panX,panY]
  }
  function current(g) {
    if (editable() !== g.step.mol || getStep().id !== g.step.id) return false
    if (!same(getLocks(),g.locks)) {
      notify('原子锁定已更改，本次拖动已取消。')
      return false
    }
    return same(getSelection(),g.selection) && same(camera(),g.camera)
  }
  function refresh() {
    if (events.signal.aborted) return
    if (gesture && !current(gesture)) return cancel()
    control = undefined
    const active = editable()
    root.style.display = active ? '' : 'none'
    if (!active) return
    const points = new Map(view.projectAtoms().map(p => [p.id,p]))
    const badges = []
    for (const id of getLocks()) {
      const p = points.get(id)
      if (!p) continue
      const x = p.x+(p.r||9)*.72, y = p.y-(p.r||9)*.72
      const lock = svg('g',{class:'handle-lock',transform:'translate('+x+' '+y+')'})
      lock.append(svg('circle',{r:9}),svg('path',{d:'M-2.6 0V-2a2.6 2.6 0 0 1 5.2 0V0M-4 0h8v5h-8Z'}))
      badges.push(lock)
    }
    for (const id of gesture?.moving || []) {
      const p = points.get(id)
      if (p) badges.push(svg('circle',{class:'handle-moving',cx:p.x,cy:p.y,r:Math.max(8,p.r+5)}))
    }
    marks.replaceChildren(...badges)
    const ids = getSelection(), n = ids.length
    const mol = gesture?.preview || active
    const atoms = kinds[n] && !gesture?.atom && ids.map(id => mol.atoms.find(a => a.id === id))
    if (!atoms || !atoms.every(Boolean) || ids.some(id => !points.has(id))) {
      guide.style.display = 'none'
      hit.removeAttribute('data-handle')
      return
    }
    const projected = ids.map(id => points.get(id))
    let value, error
    try { value = measureGeometry(mol,ids) }
    catch (err) { value = 0; error = err.message }
    const shape = n === 2 ? ruler(view,atoms,projected,value)
      : gesture?.scale.shape.read(value) ?? dial(view,atoms,projected,value)
    control = {ids,value,error,shape}
    const {x,y} = placeLabel(shape,points,host)
    guide.style.display = ''
    set(track,{d:shape.ring || shape.line})
    set(ring,{d:shape.ring || ''})
    set(line,{d:shape.line})
    set(knob,{cx:shape.knob.x,cy:shape.knob.y})
    set(hit,{d:shape.ring || shape.line,'data-handle':kinds[n],'aria-label':names[n],
      'aria-valuenow':value,'aria-valuetext':error || format(n,value),
      'aria-valuemin':n === 4 ? -180 : 0, 'aria-disabled':!!error})
    if (n > 2) hit.setAttribute('aria-valuemax',180)
    else hit.removeAttribute('aria-valuemax')
    title.textContent = error || '拖动调整' + names[n] + '，方向键微调，Esc 取消'
    set(label,{transform:'translate('+x+' '+y+')'})
    text.textContent = error ? '未定义' : format(n,value)
  }
  function local(e) {
    const rect = host.getBoundingClientRect()
    return {x:e.clientX-rect.left,y:e.clientY-rect.top}
  }
  function cancel() {
    const g = gesture
    if (!g) return
    gesture = undefined
    root.removeAttribute('data-dragging')
    if (host.hasPointerCapture(g.pointer)) host.releasePointerCapture(g.pointer)
    if (g.preview) view.previewMolecule(null)
    refresh()
  }
  function fail(err) {
    cancel()
    notify(err.message || String(err))
  }
  function candidate(g,op) {
    const next = editMolecule(g.step.mol,op,{locks:g.locks,settings:g.step.settings})
    g.moving = next.atoms.filter((a,i) => norm(sub(a,g.step.mol.atoms[i])) > 1e-9).map(a => a.id)
    return next
  }
  function preview(g,op) {
    const next = candidate(g,op)
    g.op = g.moving.length ? op : null
    g.preview = g.op ? next : null
    view.previewMolecule(g.preview)
  }
  function start(e) {
    if (!editable() || e.button !== 0 || e.isPrimary === false || gesture) return
    const scale = e.target === hit ? control : null
    if (!scale && e.target.tagName !== 'CANVAS') return
    const point = local(e)
    const id = !scale && view.pick(point.x,point.y)?.id
    if (!scale && !id) return // the camera keeps empty-space rotation
    e.preventDefault()
    e.stopPropagation()
    try {
      if (scale?.error) throw new Error(scale.error)
      const atom = id && view.projectAtoms().find(p => p.id === id)
      if (!scale && !atom) return
      e.target.focus({preventScroll:true})
      host.setPointerCapture(e.pointerId)
      gesture = {pointer:e.pointerId,step:getStep(),selection:[...getSelection()],locks:[...getLocks()],
        atom,scale,camera:camera(),start:point,last:point,value:scale?.value,
        mode:e.altKey?'remove':e.ctrlKey||e.metaKey?'toggle':e.shiftKey?'add':'replace'}
      if (scale) {
        // Let the geometry editor identify the moving branch and reject
        // inseparable rings and locked neighbours before the first frame.
        const {ids,value} = scale
        const delta = ids.length === 2 ? .01 : value > 179 ? -1 : 1
        candidate(gesture,{type:'geometry',ids,value:value+delta})
      } else if (!gesture.locks.includes(atom.id)) gesture.moving = [atom.id]
      root.setAttribute('data-dragging','')
      refresh()
    } catch (err) { fail(err) }
  }
  function drag(e) {
    const g = gesture
    if (!g || e.pointerId !== g.pointer) return
    e.stopPropagation()
    try {
      if (!current(g)) return cancel()
      const end = local(e), {atom,scale,start} = g
      if (e.type === 'pointerup' && (end.x < 0 || end.x >= host.clientWidth ||
          end.y < 0 || end.y >= host.clientHeight)) return cancel()
      if (span(end,start) >= 3) g.moved = true
      if (g.moved && span(end,g.last)) {
        if (atom) {
          const p = view.unproject(atom.x + end.x-start.x,atom.y + end.y-start.y,atom.z)
          preview(g,{type:'position',ids:[atom.id],position:[p.x,p.y,p.z]})
        } else {
          const from = scale.ids.length === 2 ? start : g.last
          g.value = scale.shape.drag(from,end,g.value)
          preview(g,{type:'geometry',ids:scale.ids,value:g.value})
        }
        g.last = end
      }
      if (e.type !== 'pointerup' || gesture !== g) return
      cancel()
      if (g.op && current(g)) runEdit(g.op)
      else if (!g.moved && atom && ctx.setSelection) {
        const ids = new Set(g.mode === 'replace' ? [] : g.selection)
        if (g.mode === 'remove' || (g.mode === 'toggle' && ids.has(atom.id))) ids.delete(atom.id)
        else ids.add(atom.id)
        ctx.setSelection([...ids])
      }
      refresh()
    } catch (err) { fail(err) }
  }
  function key(e) {
    if (e.isComposing) return
    if (e.key === 'Escape' && gesture) {
      e.preventDefault()
      e.stopPropagation()
      return cancel()
    }
    if (gesture || e.target !== hit || !control || !editable() || e.altKey || e.ctrlKey || e.metaKey) return
    const delta = {ArrowRight:1,ArrowUp:1,ArrowLeft:-1,ArrowDown:-1}[e.key]
    if (!delta) return
    e.preventDefault()
    e.stopPropagation()
    try {
      const {ids,value,error} = control, n = ids.length
      if (error) throw new Error(error)
      const target = value + delta * (n === 2 ? .01 : 1) * (e.shiftKey ? 10 : 1)
      const op = {type:'geometry',ids,value:n === 4 ? wrap(target) : target}
      const step = getStep()
      editMolecule(step.mol,op,{locks:getLocks(),settings:step.settings})
      runEdit(op)
      refresh()
    } catch (err) { fail(err) }
  }

  host.addEventListener('pointerdown',start,options)
  for (const type of ['pointermove','pointerup']) host.addEventListener(type,drag,options)
  for (const type of ['pointercancel','lostpointercapture']) {
    host.addEventListener(type,e => { if (gesture?.pointer === e.pointerId) cancel() },options)
  }
  host.addEventListener('wheel',e => {
    if (gesture) { e.stopPropagation(); e.preventDefault() }
  },{...options,passive:false})
  win.addEventListener('blur',cancel,options)
  win.addEventListener('keydown',key,options)
  const unsubscribe = view.subscribe(refresh)
  refresh()
  return {refresh,destroy() {
    events.abort()
    unsubscribe()
    cancel()
    root.remove()
  }}
}
