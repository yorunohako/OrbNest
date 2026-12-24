import { ELEMENTS, inferBonds } from './molecule.mjs'
import { bindNavigation, rotateCamera } from './navigation.mjs'
import { camera as lensFor, frame } from './gpu-scene.mjs'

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

export { infer as inferViewBonds }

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
  const bondColors = patch.bondColors ?? (changed || Object.hasOwn(patch,'bonds') ? [] : previous.bondColors)
  if (!Array.isArray(bondColors) || bondColors.length > (bonds?.length || 0) ||
      bondColors.some(c => c != null && typeof c !== 'string')) throw new Error('颜色与化学键列表不一致')
  let links = previous?.links
  if (changed || Object.hasOwn(patch,'bonds') || Object.hasOwn(patch,'contacts')) {
    links = []
    const seen = new Set()
    // 配位接触优先于距离推断得到的普通连线，避免两者重叠。
    for (const [edges,dashed] of [[contacts,true],[bonds ?? [],false]]) {
      for (const [index,[i,j]] of edges.entries()) {
        const pair = key(i,j)
        if (!seen.has(pair)) links.push({ i,j,dashed,index })
        seen.add(pair)
      }
    }
  }
  return { atoms,colors,labels,highlights,contacts,bonds,links,bondColors }
}

export function moleculeFrame(atoms) {
  const home = frame(atoms)
  // 直线分子沿视线轴时，首帧略转开，避免只看到一个原子。
  if (home.depth > Math.max(home.width,home.height)*2) home.yaw = Math.PI/3
  return home
}

function project(atoms,view,w,h) {
  // 与建模页共享正交相机，保留科研图自身的半径、配色和注释。
  const lens = lensFor(view,w,h)
  return atoms.map((a,i) => {
    const {x,y,z} = lens.project(a)
    const size = a.element === 'H' ? .15 : ['Ca','Mg','Zn','Fe'].includes(a.element) ? .32 : .225
    return {i,x,y,z,r:clamp(lens.scale*size,2,35)}
  })
}

function line(ctx,a,b,dashed,color) {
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
  ctx.strokeStyle = dashed ? '#2266be' : color || '#939fab'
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

export function moleculeView(el,{ onPick,camera,onCamera,frameAtoms,homeFrame,onView,...initial } = {}) {
  const doc = el.ownerDocument, win = doc.defaultView
  const canvas = doc.createElement('canvas')
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('当前设备无法创建分子画布')
  const help = '左拖旋转，中键或 Shift + 左拖平移，按住右键绕支点画弧旋转，滚轮指向缩放。方向键旋转，加减键缩放，双击、F 或 Home 复位。'
  canvas.title = help
  canvas.setAttribute('aria-label','三维分子视图。'+help)
  canvas.tabIndex = 0
  Object.assign(canvas.style,{ display:'block',width:'100%',height:'100%',touchAction:'none',
    background:'#fff',cursor:'grab' })
  let data = scene(null,initial)
  let view, needsPivot
  function reframe() {
    const base = frameAtoms?.length ? frameAtoms : data.atoms
    view = !data.atoms.length ? null : homeFrame ? {...homeFrame} : moleculeFrame(base)
    needsPivot = !homeFrame && base !== data.atoms
  }
  reframe()
  function getCamera() {
    if (!view) return null
    const {yaw,pitch,roll,x,y,z,panX,panY,zoom} = view
    return {yaw,pitch,roll,x,y,z,panX,panY,zoom}
  }
  function assignCamera(next) {
    if (!view || !next) return
    for (const key of ['yaw','pitch','roll','x','y','z','panX','panY','zoom']) {
      if (Number.isFinite(next[key])) view[key] = key === 'zoom' ? clamp(next[key],.1,8) : next[key]
    }
    if (['x','y','z'].some(key=>Number.isFinite(next[key]))) needsPivot = false
  }
  function setCamera(next) {
    if (destroyed || !next) return
    nav.cancel()
    assignCamera(next)
    draw()
  }
  function beforeTurn() {
    if (!needsPivot) return
    // 轨迹按初帧比例播放。仅在开始转动时把支点移到当前帧中心，
    // 同步补偿平移，保留屏幕上的位置。叠合使用 homeFrame 共享原点。
    const {clientWidth:w,clientHeight:h} = canvas
    const center = frame(data.atoms)
    const point = lensFor(view,w,h).project(center)
    view.panX = point.x-w/2
    view.panY = point.y-h/2
    view.x = center.x
    view.y = center.y
    view.z = center.z
    needsPivot = false
  }
  function moved() { draw(); if (view) onCamera?.(getCamera()) }
  assignCamera(camera)
  let destroyed = false, visible = []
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
    const shapes = links.map(({i,j,dashed,index}) => ({
      color:data.bondColors[index],
      a:points[i],b:points[j],z:(points[i].z+points[j].z)/2,dashed,
    })).concat(points)
    shapes.sort((a,b) => a.z-b.z)
    for (const shape of shapes) {
      if (shape.a) line(ctx,shape.a,shape.b,shape.dashed,shape.color)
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
    const available = !!view
    const refit = !view || next.atoms.length !== data.atoms.length || Object.hasOwn(patch,'frameAtoms')
    if (nav.active && (refit || patch.camera || next.atoms.some((a,i)=>a.id!==data.atoms[i].id || a.element!==data.atoms[i].element)))
      nav.cancel()
    if (refit) homeFrame = undefined
    else if (!homeFrame && next.atoms !== data.atoms) needsPivot = true
    if (Object.hasOwn(patch,'frameAtoms')) frameAtoms = patch.frameAtoms
    data = next
    if (refit) reframe()
    assignCamera(patch.camera)
    draw()
    if (available !== !!view) onView?.(view ? api : null)
  }
  function reset(original=false) {
    if (destroyed || !view) return
    nav.cancel()
    reframe()
    if (original===true) view.yaw=view.pitch=view.roll=0
    moved()
    nav.showPivot()
  }
  const plain = e => e.button===0 && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey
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
  const nav = bindNavigation(canvas,{
    getView:()=>view,enabled:()=>!!view,onChange:moved,beforeTurn,
    onClick:(e,start=e) => { if (onPick && plain(start) && plain(e)) pick(start) },
  })
  listen('dblclick',reset)
  listen('keydown',e => {
    if (!view || e.defaultPrevented || e.isComposing || e.ctrlKey || e.altKey || e.metaKey) return
    if (e.key === 'Home' || e.key === 'f' || e.key === 'F') {
      e.preventDefault()
      e.stopPropagation()
      return reset()
    }
    if (nav.active) return
    switch (e.key) {
      case 'ArrowLeft': case 'ArrowRight': case 'ArrowUp': case 'ArrowDown': {
        beforeTurn()
        const dx = e.key==='ArrowRight'?1:e.key==='ArrowLeft'?-1:0
        const dy = e.key==='ArrowDown'?1:e.key==='ArrowUp'?-1:0
        rotateCamera(view,dx*.13,dy*.13,Math.PI)
        break
      }
      case '+': case '=': view.zoom = Math.min(8,view.zoom*1.15); break
      case '-': view.zoom = Math.max(.1,view.zoom/1.15); break
      default: return
    }
    e.preventDefault()
    e.stopPropagation()
    moved()
  })
  const observer = new win.ResizeObserver(draw)
  el.replaceChildren(canvas)
  observer.observe(canvas)
  draw()
  const api = {
    canvas,update,getCamera,setCamera,reset,
    destroy() {
      if (destroyed) return
      destroyed = true
      onView?.(null)
      nav.destroy()
      events.abort()
      observer.disconnect()
      canvas.remove()
      visible = []
    },
  }
  onView?.(view ? api : null)
  return api
}
