import { ELEMENTS, inferBonds } from './molecule.mjs'

const palette = {
  H:'#f7f9fc', C:'#424b57', N:'#3067d9', O:'#e74c47', F:'#71bb70', Cl:'#3ca260',
  S:'#edbd39', P:'#e8873a', B:'#e89393', Si:'#c69d77', Br:'#ac5643', I:'#895cb5',
  Na:'#856ad6', K:'#8760b8', Ca:'#83bd4e', Mg:'#53b98e', Fe:'#bd6738', Zn:'#6d86aa',
}
const clamp = (value,low,high) => Math.max(low, Math.min(high,value))
const key = (a,b) => a < b ? a+':'+b : b+':'+a

// 按初帧推断一次。大结构分箱，复用编辑器的半径与距离判据。
// 箱宽 4 Å 大于现有元素对的最大推断距离 3.03 Å。
function infer(atoms) {
  const rows = atoms.map((a,i) => ({ ...a, id:String(i) }))
  if (rows.length <= 128) return inferBonds(rows).map(({a,b}) => [+a,+b])
  const boxes = new Map()
  for (const atom of rows) {
    const pos = [atom.x,atom.y,atom.z].map(v => Math.floor(v/4))
    const id = pos.join()
    if (!boxes.has(id)) boxes.set(id,{ pos, atoms:[], index:boxes.size })
    const box = boxes.get(id)
    box.atoms.push(atom)
    // 不在异常密集或重复的坐标上生成巨量伪键。
    if (box.atoms.length > 128) return null
  }
  const edges = []
  for (const box of boxes.values()) {
    const [x,y,z] = box.pos, group = box.atoms.slice()
    const own = new Set(group.map(a => a.id))
    for (const dx of [-1,0,1]) for (const dy of [-1,0,1]) for (const dz of [-1,0,1]) {
      const other = boxes.get([x+dx,y+dy,z+dz].join())
      if (other && other.index > box.index) group.push(...other.atoms)
    }
    for (const { a,b } of inferBonds(group)) {
      if (own.has(a)) edges.push([+a,+b])
    }
  }
  return edges
}

function checkIndices(values,n,pairs) {
  if (!Array.isArray(values)) throw new Error('分子视图缺少原子序号列表')
  const valid = i => Number.isInteger(i) && i >= 0 && i < n
  for (const item of values) {
    const ok = pairs ? Array.isArray(item) && item.length === 2 && valid(item[0]) &&
      valid(item[1]) && item[0] !== item[1] : valid(item)
    if (!ok) throw new Error('分子视图的原子序号无效')
  }
  return values
}

function scene(previous,patch) {
  const atoms = patch.atoms ?? previous?.atoms ?? []
  if (!Array.isArray(atoms)) throw new Error('分子视图需要原子列表')
  let changed = atoms.length !== previous?.atoms.length
  for (const [i,a] of atoms.entries()) {
    if (ELEMENTS.indexOf(a?.element) < 1 || ![a.x,a.y,a.z].every(Number.isFinite))
      throw new Error('分子视图第 ' + (i+1) + ' 个原子的元素或坐标无效')
    if (!changed && a.element !== previous.atoms[i].element) changed = true
  }
  const n = atoms.length
  const get = name => Object.hasOwn(patch,name) ? patch[name] : changed ? undefined : previous[name]
  const colors = get('colors') ?? [], labels = get('labels') ?? []
  for (const field of [colors,labels]) {
    if (!Array.isArray(field) || field.length > n || field.some(v => v != null && typeof v !== 'string'))
      throw new Error('原子颜色或标签与当前结构不匹配')
  }
  const highlights = checkIndices(get('highlights') ?? [],n,false)
  const contacts = checkIndices(get('contacts') ?? [],n,true)
  const bonds = changed || Object.hasOwn(patch,'bonds')
    ? patch.bonds == null ? infer(atoms) : checkIndices(patch.bonds,n,true)
    : previous.bonds
  let links = previous?.links
  if (changed || Object.hasOwn(patch,'bonds') || Object.hasOwn(patch,'contacts')) {
    links = []
    const seen = new Set()
    // 配位接触优先于距离推断得到的普通连线，避免两者重叠。
    for (const [edges,dashed] of [[contacts,true],[bonds ?? [],false]]) {
      for (const [i,j] of edges) {
        const pair = key(i,j)
        if (!seen.has(pair)) links.push({ i,j,dashed })
        seen.add(pair)
      }
    }
  }
  return { atoms,colors,labels,highlights,contacts,bonds,links }
}

function frame(atoms) {
  const [x,y,z] = ['x','y','z'].map(k => {
    let min = Infinity, max = -Infinity
    for (const a of atoms) { min = Math.min(min,a[k]); max = Math.max(max,a[k]) }
    return { center:(min+max)/2, span:max-min }
  })
  const yaw = z.span > Math.max(x.span,y.span)*2 ? Math.PI/3 : 0
  return { x,y,z,yaw,pitch:0,zoom:1 }
}

function project(atoms,view,w,h) {
  const c = Math.cos(view.yaw), s = Math.sin(view.yaw)
  const p = Math.cos(view.pitch), q = Math.sin(view.pitch)
  const { x,y,z } = view
  const sx = Math.abs(c)*x.span+Math.abs(s)*z.span
  const sy = Math.abs(p)*y.span+Math.abs(q)*(Math.abs(s)*x.span+Math.abs(c)*z.span)
  const scale = view.zoom * Math.min(108,.91*w/(sx+1),.85*h/(sy+1))
  return atoms.map((a,i) => {
    const dx = a.x-x.center, dy = a.y-y.center, dz = a.z-z.center
    const depth = dz*c-dx*s
    const size = a.element === 'H' ? .15 : ['Ca','Mg','Zn','Fe'].includes(a.element) ? .32 : .225
    return { i,x:w/2+scale*(dx*c+dz*s), y:h/2-scale*(dy*p-depth*q),
      z:scale*(dy*q+depth*p), r:clamp(scale*size,2,35) }
  })
}

function line(ctx,a,b,dashed) {
  const dx = b.x-a.x, dy = b.y-a.y, length = Math.hypot(dx,dy)
  if (length <= a.r+b.r) return
  const width = clamp((a.r+b.r)*.19,1.25,4.4)
  ctx.beginPath()
  ctx.moveTo(a.x+dx*a.r/length,a.y+dy*a.r/length)
  ctx.lineTo(b.x-dx*b.r/length,b.y-dy*b.r/length)
  ctx.lineWidth = width+2
  ctx.strokeStyle = '#fff'
  ctx.stroke()
  if (dashed) ctx.setLineDash([4,5])
  ctx.lineWidth = dashed ? 1.8 : width
  ctx.strokeStyle = dashed ? '#2266be' : '#939fab'
  ctx.stroke()
  if (dashed) ctx.setLineDash([])
}

function sphere(ctx,{x,y,r},color,shade) {
  ctx.beginPath()
  ctx.arc(x,y,r,0,2*Math.PI)
  ctx.fillStyle = '#709494'
  ctx.fillStyle = color
  ctx.fill()
  if (shade && r >= 4) {
    const gloss = ctx.createRadialGradient(x-.33*r,y-.41*r,0,x,y,r)
    gloss.addColorStop(0,'#ffffff89')
    gloss.addColorStop(.46,'#ffffff00')
    gloss.addColorStop(.76,'#1a253311')
    gloss.addColorStop(1,'#13203145')
    ctx.fillStyle = gloss
    ctx.fill()
  }
  ctx.strokeStyle = '#16243559'
  ctx.lineWidth = .9
  ctx.stroke()
}

function highlight(ctx,{x,y,r}) {
  ctx.beginPath()
  ctx.arc(x,y,r+3.5,0,2*Math.PI)
  ctx.strokeStyle = 'white'
  ctx.lineWidth = 4.5
  ctx.stroke()
  ctx.strokeStyle = '#225fa9'
  ctx.lineWidth = 2
  ctx.stroke()
}

function annotate(ctx,points,labels,marked,w,h) {
  ctx.font = '600 12px system-ui, sans-serif'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.lineJoin = 'round'
  ctx.lineWidth = 3
  ctx.strokeStyle = 'white'
  for (const {i,x,y,r} of points) {
    if (!labels[i] || x < 0 || x > w || y < 0 || y > h) continue
    const width = Math.min(w,ctx.measureText(labels[i]).width+4)
    const left = clamp(x,width/2,w-width/2)
    const offset = r + (marked.has(i) ? 14 : 11)
    const top = y-offset < 8 ? y+offset : y-offset
    ctx.fillStyle = marked.has(i) ? '#184e96' : '#24303d'
    ctx.strokeText(labels[i],left,top,width)
    ctx.fillText(labels[i],left,top,width)
  }
}

export function moleculeView(el,{ onPick,...initial } = {}) {
  const doc = el.ownerDocument, win = doc.defaultView
  const canvas = doc.createElement('canvas')
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('当前设备无法创建分子画布')
  const help = '拖动或方向键旋转，滚轮或加减键缩放，双击或 Home 复位。'
  canvas.title = help
  canvas.setAttribute('aria-label','三维分子视图。'+help)
  canvas.tabIndex = 0
  Object.assign(canvas.style,{ display:'block',width:'100%',height:'100%',touchAction:'none',
    background:'#fff',cursor:'grab' })
  let data = scene(null,initial)
  let view = data.atoms.length ? frame(data.atoms) : null
  let gesture, destroyed = false, visible = []
  const events = new AbortController()
  const listen = (name,fn,options) => canvas.addEventListener(name,fn,{ ...options,signal:events.signal })

  function draw() {
    if (destroyed) return
    const w = canvas.clientWidth, h = canvas.clientHeight
    visible = []
    if (!w || !h) return
    const ratio = Math.min(Math.max(1,win.devicePixelRatio || 1),Math.sqrt(4000000/(w*h)))
    const width = Math.max(1,Math.round(w*ratio)), height = Math.max(1,Math.round(h*ratio))
    if (canvas.width !== width) canvas.width = width
    if (canvas.height !== height) canvas.height = height
    ctx.setTransform(width/w,0,0,height/h,0,0)
    ctx.fillStyle = 'white'
    ctx.fillRect(0,0,w,h)
    if (!view) return
    ctx.lineCap = 'butt'
    const { atoms,colors,labels,highlights,links } = data
    const marked = new Set(highlights)
    const points = project(atoms,view,w,h)
    const shapes = links.map(({i,j,dashed}) => ({
      a:points[i],b:points[j],z:(points[i].z+points[j].z)/2,dashed,
    })).concat(points)
    shapes.sort((a,b) => a.z-b.z)
    for (const shape of shapes) {
      if (shape.a) line(ctx,shape.a,shape.b,shape.dashed)
      else {
        const i = shape.i
        visible.push(shape)
        sphere(ctx,shape,colors[i] || palette[atoms[i].element] || '#709494',!colors[i])
      }
    }
    for (const i of marked) highlight(ctx,points[i])
    if (labels.length) annotate(ctx,visible,labels,marked,w,h)
    if (!data.bonds) {
      ctx.font = '12px system-ui, sans-serif'
      ctx.textAlign = 'left'
      ctx.fillStyle = '#4e5a69'
      ctx.fillText('坐标过密，未推断化学键',8,h-12)
    }
  }

  function update(patch = {}) {
    if (destroyed) return
    const next = scene(data,patch)
    if (!next.atoms.length) view = null
    else if (!view || next.atoms.length !== data.atoms.length) view = frame(next.atoms)
    data = next
    draw()
  }
  function reset() {
    if (view) view = frame(data.atoms)
    draw()
  }
  function pick(e) {
    const box = canvas.getBoundingClientRect()
    const x = (e.clientX-box.left)*canvas.clientWidth/box.width
    const y = (e.clientY-box.top)*canvas.clientHeight/box.height
    let hit, best = 5
    for (let i=visible.length-1; i>=0; i--) {
      const p = visible[i]
      const gap = Math.hypot(p.x-x,p.y-y)-p.r
      if (gap < best) { hit = p.i; best = gap }
      if (gap <= 0) break
    }
    if (hit !== undefined) onPick(hit)
  }
  listen('pointerdown',e => {
    if (e.button !== 0 || gesture || !view) return
    canvas.setPointerCapture(e.pointerId)
    gesture = { id:e.pointerId, x:e.clientX, y:e.clientY, yaw:view.yaw, pitch:view.pitch }
    canvas.style.cursor = 'grabbing'
  })
  listen('pointermove',e => {
    if (gesture?.id !== e.pointerId || !view) return
    const dx = e.clientX-gesture.x, dy = e.clientY-gesture.y
    if (!gesture.dragged && Math.hypot(dx,dy) < 3) return
    gesture.dragged = true
    const unit = Math.PI/Math.max(100,canvas.clientHeight)
    view.yaw = gesture.yaw+dx*unit
    view.pitch = gesture.pitch+dy*unit
    draw()
  })
  function finish(e) {
    if (gesture?.id !== e.pointerId) return
    const click = e.type === 'pointerup' && !gesture.dragged &&
      Math.hypot(e.clientX-gesture.x,e.clientY-gesture.y) < 3
    gesture = null
    canvas.style.cursor = 'grab'
    if (click && onPick) pick(e)
  }
  for (const name of ['pointerup','pointercancel','lostpointercapture']) listen(name,finish)
  listen('dblclick',reset)
  listen('wheel',e => {
    if (!view) return
    e.preventDefault()
    const delta = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? canvas.clientHeight : 1)
    view.zoom = clamp(view.zoom*Math.exp(-delta*.0015),.2,12)
    draw()
  },{ passive:false })
  listen('keydown',e => {
    if (!view || e.ctrlKey || e.altKey || e.metaKey) return
    switch (e.key) {
      case 'ArrowLeft': view.yaw -= .13; break
      case 'ArrowRight': view.yaw += .13; break
      case 'ArrowUp': view.pitch -= .13; break
      case 'ArrowDown': view.pitch += .13; break
      case '+': case '=': view.zoom = Math.min(12,view.zoom*1.15); break
      case '-': view.zoom = Math.max(.2,view.zoom/1.15); break
      case 'Home': view = frame(data.atoms); break
      default: return
    }
    e.preventDefault()
    e.stopPropagation()
    draw()
  })
  const observer = new win.ResizeObserver(draw)
  el.replaceChildren(canvas)
  observer.observe(canvas)
  draw()
  return {
    canvas,update,
    destroy() {
      if (destroyed) return
      destroyed = true
      events.abort()
      observer.disconnect()
      canvas.remove()
      visible = []
    },
  }
}
