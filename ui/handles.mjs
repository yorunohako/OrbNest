import { editMolecule, measureGeometry } from './builder-core.mjs'
import { atomLabels } from './molecule.mjs'
import { dragOverlaps } from './structure-check.mjs'

const rad = Math.PI / 180
const clamp = (v,lo,hi) => Math.max(lo,Math.min(hi,v))
const wrap = a => a - 360 * Math.floor((a + 180) / 360)
const kinds = [,, 'distance','angle','dihedral']
const names = [,, '键长','键角','二面角']
const format = (n,v) => n === 2 ? v.toFixed(3) + ' Å' : v.toFixed(2) + '°'
function signed(n,v) {
  const magnitude = format(n,Math.abs(v))
  if (magnitude === format(n,0)) return magnitude
  return (v < 0 ? '−' : '+') + magnitude
}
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

function placeLabel(shape,points,host,halfWidth,halfHeight,gesture) {
  const dx = halfWidth+4, dy = halfHeight+4
  const right = host.clientWidth-dx, bottom = host.clientHeight-dy-(gesture?.pairs?.length ? 36 : 0)
  const candidates = [gesture?.label,...shape.labels,
    {x:shape.knob.x,y:shape.knob.y-dy-26},{x:shape.knob.x,y:shape.knob.y+dy+26},
    {x:shape.knob.x-dx-26,y:shape.knob.y},{x:shape.knob.x+dx+26,y:shape.knob.y},
    {x:dx,y:dy},{x:right,y:dy},{x:dx,y:bottom},{x:right,y:bottom}
  ].filter(Boolean).map(p => ({x:clamp(p.x,dx,right),y:clamp(p.y,dy,bottom)}))
  let fallback
  const free = candidates.find(({x,y}) => {
    const overlaps = p => Math.hypot(Math.max(0,Math.abs(x-p.x)-halfWidth),
      Math.max(0,Math.abs(y-p.y)-halfHeight)) < (p.r ?? 8)+4
    if (overlaps(shape.knob) || gesture && (overlaps(gesture.reference) || overlaps(gesture.scale.shape.knob))) return false
    fallback ??= {x,y}
    for (const p of points.values()) if (overlaps(p)) return false
    return true
  })
  return free ?? fallback ?? candidates[0]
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
  const guide = {
    labels:[gap,-32-gap,gap+36,-68-gap].map(offset => along(middle,normal,offset)),
    // Keep the original scale even when a shortened bond becomes almost end-on.
    read(distance,projected) {
      const knob = flat ? along(end,u,(distance-value)/step) : along(projected,normal,16)
      return {...guide,line:path([start,knob]),knob,
        tick:path([along(knob,normal,-11),along(knob,normal,11)])}
    },
    drag(from,to) {
      const delta = (to.x-from.x)*u.x + (to.y-from.y)*u.y
      if (flat) return value + delta*step
      const t = 1 + delta/width, divisor = ratio + t*(1-ratio)
      if (divisor <= 0) throw new Error('超出透视范围，请旋转视角后重试。')
      return value * t / divisor
    }
  }
  return guide.read(value,q)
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
      const knob = at(degrees)
      const size = span(o,knob) || 1
      const ray = {x:(knob.x-o.x)/size,y:(knob.y-o.y)/size}
      return {...scaleGuide,line,knob,tick:path([along(knob,ray,-11),along(knob,ray,11)])}
    },
    drag(from,to,last) {
      const before = angle(from), after = angle(to)
      if (before == null || after == null) return last
      const next = last + wrap(after-before)
      // Accumulate the signed path through ±180°. Wrap only the value sent to the editor.
      return d ? next : clamp(next,.01,180)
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
  const box = svg('rect',{rx:8})
  const text = svg('text',{y:4,'text-anchor':'middle'})
  const original = svg('text',{class:'handle-original',y:-15,'text-anchor':'middle'})
  const change = svg('text',{class:'handle-delta',y:23,'text-anchor':'middle'})
  label.append(box,original,text,change)
  const warning = svg('g',{class:'handle-value handle-warning',role:'img'})
  const warningBox = svg('rect',{y:-13,height:26,rx:9})
  const warningText = svg('text',{y:4,'text-anchor':'middle'})
  warning.append(warningBox,warningText)
  guide.append(track,ring,line,knob,hit,label)
  root.append(marks,guide,warning)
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
  function contactMessage(g,compact = false) {
    const pairs = g.pairs
    const {ids,distance} = pairs.reduce((a,b) => a.distance < b.distance ? a : b)
    const labels = ids.map(id => g.labels.get(id))
    const count = pairs.length > 1 ? ' ' + (pairs.length === 100 ? '≥' : '') + pairs.length + ' 对' : ''
    const detail = labels.map(name => compact && name.length > 7 ? name.slice(0,3)+'…'+name.slice(-3) : name)
    return '新增碰撞' + count + ' · ' + detail.join('–') + '  ' + format(2,distance)
  }
  function addContacts(g,points,badges) {
    const pairs = g.pairs
    const marked = new Set()
    for (const {ids} of pairs) {
      const [a,b] = ids.map(id => points.get(id))
      if (!a || !b) continue
      badges.push(svg('path',{class:'handle-contact',d:path([a,b])}))
      for (const p of [a,b]) if (!marked.has(p)) {
        marked.add(p)
        badges.push(svg('circle',{class:'handle-contact',cx:p.x,cy:p.y,r:Math.max(9,p.r+3)}))
      }
    }
    const full = contactMessage(g)
    const message = full.length * 8 + 42 > host.clientWidth ? contactMessage(g,true) : full
    const width = Math.min(host.clientWidth-10,Math.max(188,34+8*message.length))
    set(warningBox,{x:-width/2,width})
    set(warning,{'aria-label':full,transform:'translate('+host.clientWidth/2+' '+(host.clientHeight-21)+')'})
    warningText.textContent = message
    warning.style.display = ''
  }
  function refresh() {
    if (events.signal.aborted) return
    if (gesture && !current(gesture)) return cancel()
    control = undefined
    const active = editable()
    root.style.display = active ? '' : 'none'
    if (!gesture?.pairs?.length) {
      warning.style.display = 'none'
      warning.removeAttribute('aria-label')
      warningText.textContent = ''
    }
    if (!active) {
      marks.replaceChildren()
      hit.removeAttribute('data-handle')
      return
    }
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
    if (gesture && (gesture.scale || gesture.moved)) {
      const {reference,scale} = gesture
      if (scale) badges.push(svg('path',{class:'handle-origin-tick',d:scale.shape.tick}))
      badges.push(svg('circle',{class:'handle-reference',cx:reference.x,cy:reference.y,r:5}))
    }
    if (gesture?.pairs?.length) addContacts(gesture,points,badges)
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
    const shape = gesture?.scale.shape.read(value,projected[1]) ??
      (n === 2 ? ruler(view,atoms,projected,value) : dial(view,atoms,projected,value))
    control = {ids,value,error,shape,reference:projected.at(-1)}
    const editing = !!gesture?.scale
    const originalText = editing ? '原值  ' + format(n,gesture.scale.value) : ''
    const changeText = editing ? '变化  ' + signed(n,gesture.delta) : ''
    const currentText = error ? '未定义' : (editing ? '当前  ' : '') + format(n,value)
    const width = editing ? 116 : 86, height = editing ? 66 : 24
    const {x,y} = placeLabel(shape,points,host,width/2,height/2,gesture)
    if (editing) gesture.label = {x,y}
    guide.style.display = ''
    set(track,{d:shape.ring || shape.line})
    set(ring,{d:shape.ring || ''})
    set(line,{d:shape.line})
    set(knob,{cx:shape.knob.x,cy:shape.knob.y})
    set(hit,{d:shape.ring || shape.line,'data-handle':kinds[n],'aria-label':names[n],
      'aria-valuenow':value,'aria-valuetext':error || [originalText,currentText,changeText].filter(Boolean).join('，'),
      'aria-valuemin':n === 4 ? -180 : 0, 'aria-disabled':!!error})
    if (n > 2) hit.setAttribute('aria-valuemax',180)
    else hit.removeAttribute('aria-valuemax')
    title.textContent = error || '拖动调整' + names[n] + '，方向键微调，Esc 取消'
    set(label,{transform:'translate('+x+' '+y+')'})
    set(box,{x:-width/2,y:-height/2,width,height})
    original.textContent = originalText
    text.textContent = currentText
    change.textContent = changeText
  }
  function local(e,rect = host.getBoundingClientRect()) {
    return {x:e.clientX-rect.left,y:e.clientY-rect.top}
  }
  function cancel() {
    const g = gesture
    if (!g) return
    gesture = undefined
    if (g.frame != null) win.cancelAnimationFrame(g.frame)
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
  function assess(g,op) {
    const next = candidate(g,op)
    g.op = g.moving.length ? op : null
    g.pairs = g.op ? dragOverlaps(g.step.mol,next,g.moving) : []
    if (g.pairs.length && !g.labels) g.labels = atomLabels(g.step.mol,ctx.getOriginMol?.())
    return next
  }
  function commit(g) {
    if (!g.op) return
    runEdit(g.op)
    if (g.pairs.length) notify(contactMessage(g) + '。请检查结构。')
  }
  function evaluate(g,showPreview) {
    const {atom,scale,start,last} = g
    let op
    if (atom) {
      const p = view.unproject(atom.x + last.x-start.x,atom.y + last.y-start.y,atom.z)
      op = {type:'position',ids:[atom.id],position:[p.x,p.y,p.z]}
    } else {
      const n = scale.ids.length
      const value = n === 2 ? scale.shape.drag(start,last) : g.value
      op = {type:'geometry',ids:scale.ids,value:n === 4 ? wrap(value) : value}
      g.delta = value-scale.value
    }
    const next = assess(g,op)
    if (!showPreview) return
    const hadPreview = !!g.preview
    g.preview = g.op ? next : null
    if (hadPreview || g.preview) view.previewMolecule(g.preview)
    else refresh()
  }
  function schedule(g) {
    if (g.frame != null) return
    g.frame = win.requestAnimationFrame(() => {
      if (gesture !== g) return
      g.frame = null
      try {
        if (!current(g)) return cancel()
        evaluate(g,true)
      } catch (err) { fail(err) }
    })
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
        atom,scale,reference:scale ? scale.reference : atom,camera:camera(),start:point,last:point,
        value:scale?.value,delta:0,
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
  function sample(g,point) {
    if (point.x < 0 || point.x >= host.clientWidth || point.y < 0 || point.y >= host.clientHeight) {
      cancel()
      return false
    }
    if (!g.moved && span(point,g.start) < (g.scale ? 1 : 3)) return false
    if (!span(point,g.last)) return false
    g.moved = true
    if (g.scale && g.scale.ids.length > 2) g.value = g.scale.shape.drag(g.last,point,g.value)
    g.last = point
    return true
  }
  function drag(e) {
    const g = gesture
    if (!g || e.pointerId !== g.pointer) return
    e.stopPropagation()
    try {
      // Every sample can leave the canvas. Dials also need intermediate angles.
      // Projection of the full model and collision checks run only at display cadence.
      const rect = host.getBoundingClientRect()
      let changed = false
      for (const point of e.getCoalescedEvents?.() ?? []) {
        changed = sample(g,local(point,rect)) || changed
        if (gesture !== g) return
      }
      changed = sample(g,local(e,rect)) || changed
      if (gesture !== g) return
      if (e.type !== 'pointerup') {
        if (changed) schedule(g)
        return
      }
      if (!current(g)) return cancel()
      if (changed || g.frame != null) evaluate(g,false)
      cancel()
      if (g.op && current(g)) commit(g)
      else if (!g.moved && g.atom && ctx.setSelection) {
        const {atom} = g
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
      const g = {step:getStep(),locks:getLocks()}
      assess(g,op)
      commit(g)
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
  return {refresh,cancel,destroy() {
    events.abort()
    unsubscribe()
    cancel()
    root.remove()
  }}
}
