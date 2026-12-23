import { atomLabels, ELEMENTS, validateMol } from './molecule.mjs'
import { editMolecule, measureGeometry } from './builder-core.mjs'
import { buildScene, camera, elementColor, frame, pickScene, softwareSurface } from './gpu-scene.mjs'
import { createGPU } from './gpu-view.mjs'
import { bindNavigation, rotateCamera } from './navigation.mjs'

const clamp = (x,min,max) => Math.max(min,Math.min(max,x))
const cameraKeys = ['yaw','pitch','roll','zoom','x','y','z','panX','panY']
const defaults = {mode:'ball',projection:'orthographic',material:'gloss',shadows:true,ao:true,colors:{}}
const hex = /^#[0-9a-f]{6}$/i

function settings(current,patch) {
  if (!patch || typeof patch!=='object' || Array.isArray(patch) ||
      Object.keys(patch).some(key=>!Object.hasOwn(defaults,key))) throw Error('无法识别三维显示设置')
  const config = {...current,...patch}
  if (!['ball','wire','space','stick'].includes(config.mode) ||
      !['orthographic','perspective'].includes(config.projection) ||
      !['gloss','matte'].includes(config.material) || typeof config.ao!=='boolean' ||
      typeof config.shadows!=='boolean') throw Error('无法识别三维显示设置')
  if (!config.colors || typeof config.colors!=='object' || Array.isArray(config.colors) ||
      Object.entries(config.colors).some(([k,v]) => ELEMENTS.indexOf(k)<1 || typeof v!=='string' || !hex.test(v)))
    throw Error('请使用元素符号和六位十六进制颜色')
  return {...config,colors:{...config.colors}}
}

// Replacing an element can assign a new atom ID. Compare positions so that
// replacement, deletion and their undo leave the surviving atoms under the cursor.
function sameGeometry(before, after) {
  if (!before.length || !after.length) return false
  const [small, large] = before.length > after.length ? [after, before] : [before, after]
  const key = a => [a.x, a.y, a.z].join(',')
  const positions = new Set(large.map(key))
  return small.every(a => positions.has(key(a)))
}

export async function mountBasic(el, { onPick, onChange, onError, onBackend, onCamera,
    externalSelection=false, forceSoftware=false } = {}) {
  const doc = el.ownerDocument, win = doc.defaultView
  const canvas = doc.createElement('canvas')
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('当前设备无法创建三维画布')
  canvas.setAttribute('aria-label', '三维分子编辑器')
  canvas.setAttribute('aria-description', '左键自由旋转，中键或 Shift 加左键平移，按住右键绕支点画弧旋转。滚轮指向缩放。方向键旋转，加减号缩放，Home 复位。')
  canvas.tabIndex = 0
  Object.assign(canvas.style, { display: 'block', width: '100%', height: '100%',
    touchAction: 'none', background: 'radial-gradient(ellipse at 46% 39%, #ffffff, #f1f3f6)' })
  el.replaceChildren(canvas)
  let mol = { atoms: [], bonds: [] }, view = frame([]), element = 'C', tool = 'navigate'
  let selected, highlight = [], measured = [], reading = '', gesture, labelOrigin, names = atomLabels(mol)
  const gpuCanvas = forceSoftware ? null : doc.createElement('canvas')
  let gpu, software, scene, lens, ratio, points, cssWidth, cssHeight, preview, framing
  let display = defaults, destroyed = false, activeBackend
  const past = [], future = [], listeners = new Set()
  let pivotIds = [], needsPivot = false
  const backend = () => gpu ? 'webgl2' : 'software'
  const getCamera = () => Object.fromEntries(cameraKeys.map(k=>[k,view[k]]))
  const getColor = symbol => display.colors[symbol] ?? elementColor(symbol,display.mode)

  function reportBackend() {
    if (activeBackend===backend()) return
    activeBackend = backend()
    canvas.setAttribute('data-backend',activeBackend)
    onBackend?.(activeBackend)
  }
  function startGPU() {
    if (!gpuCanvas || destroyed) return
    try {
      gpu = createGPU(gpuCanvas,() => onError?.('此设备不能使用阴影与环境光遮蔽，已保留基本三维显示。'))
    } catch {
      gpu = null
      onError?.('无法初始化 WebGL 2，已切换到软件绘制。')
    }
    software = undefined
  }
  function fallback() {
    gpu?.destroy()
    gpu = null
    onError?.('WebGL 2 绘制中断，已切换到软件绘制。')
  }
  function lost(event) {
    event.preventDefault()
    if (destroyed) return
    // Context-owned resources have already been invalidated by the browser.
    gpu = null
    render()
  }
  function restored() {
    if (destroyed) return
    startGPU()
    render()
  }
  gpuCanvas?.addEventListener('webglcontextlost',lost)
  gpuCanvas?.addEventListener('webglcontextrestored',restored)
  startGPU()

  function render(resizing = false) {
    if (destroyed) return
    if (!resizing) framing = undefined
    if (cssWidth && cssHeight) {
      scene = buildScene(preview ?? mol,view,canvas.width,canvas.height,ratio,display)
      points = scene.points
      lens = scene.lens
      if (gpu) {
        try { gpu.paint(scene) } catch { fallback() }
      }
      if (!gpu) {
        software ??= softwareSurface(ctx,canvas.width,canvas.height)
        software.paint(scene)
      }
      overlay()
    }
    reportBackend()
    for (const listener of listeners) listener()
  }
  function moved() {
    render()
    onCamera?.(getCamera())
  }
  function overlay() {
    if (!scene) return
    if (gpu) {
      ctx.clearRect(0,0,canvas.width,canvas.height)
      ctx.drawImage(gpuCanvas,0,0)
    } else software.present()
    annotate(ctx,scene,false)
  }
  function annotate(ctx,{points,lens:{width,height,ratio}},exporting) {
    const ink = '#235388'
    const labels = []
    function label(text, x, y, badge = false) {
      ctx.font = '600 ' + 12 * ratio + 'px system-ui, sans-serif'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      const half = Math.min(width / 2, ctx.measureText(text).width / 2 + 6 * ratio)
      x = clamp(badge ? x + half : x, half, width - half)
      y = clamp(y, 12 * ratio, height - 12 * ratio)
      // Let nearby O/H labels stack when the viewport is narrow.
      const stride = 22 * ratio * (y > height / 2 ? 1 : -1)
      const overlaps = by => labels.some(box => Math.abs(x - box.x) < half + box.half &&
        Math.abs(by - box.y) < 21 * ratio)
      for (let dy = stride; overlaps(y) && Math.abs(dy) < height; dy += stride) {
        if (y + dy > 10 * ratio && y + dy < height - 10 * ratio && !overlaps(y + dy)) {
          y += dy
          break
        }
      }
      labels.push({ x, y, half })
      ctx.fillStyle = badge ? '#252a32f2' : '#fffffff0'
      ctx.beginPath()
      ctx.roundRect(x - half, y - 10 * ratio, 2 * half, 20 * ratio, 5 * ratio)
      ctx.fill()
      ctx.fillStyle = badge ? '#fff' : ink
      ctx.fillText(text, x, y, 2 * half)
    }
    function line(a, b) {
      ctx.beginPath()
      ctx.moveTo(a.x, a.y)
      ctx.lineTo(b.x, b.y)
      ctx.strokeStyle = ink
      ctx.lineWidth = 1.8 * ratio
      ctx.setLineDash([4 * ratio, 3 * ratio])
      ctx.stroke()
      ctx.setLineDash([])
    }
    const ids = new Set([...highlight, ...measured])
    if (selected?.id) ids.add(selected.id)
    if (selected?.a) line(points.get(selected.a), points.get(selected.b))
    if (!exporting && tool === 'draw' && gesture?.moved) line(gesture.start, gesture.last)
    if (tool === 'measure') {
      for (let i = 1; i < measured.length; i++) line(points.get(measured[i-1]), points.get(measured[i]))
      if (!exporting || reading) label(reading || (measured.length ? '请选择第二个原子' : '依次点选 2 至 4 个原子'),
        16 * ratio, height - 21 * ratio, true)
    }
    for (const id of ids) {
      const a = points.get(id)
      if (!a) continue
      ctx.beginPath()
      ctx.arc(a.x, a.y, a.r + 3.5 * ratio, 0, Math.PI * 2)
      ctx.strokeStyle = '#ffffffe6'
      ctx.lineWidth = 4 * ratio
      ctx.stroke()
      ctx.strokeStyle = ink
      ctx.lineWidth = 2 * ratio
      ctx.stroke()
      const n = measured.indexOf(id) + 1
      if (n || ids.size <= 12) {
        const text = (n ? n + ' · ' : '') + names.get(id)
        label(text, a.x, a.y + (a.y > height / 2 ? 1 : -1) * (a.r + 18 * ratio))
      }
    }
  }
  // Reuse the last user-defined framing across intermediate layouts (including
  // display:none). Never apply the edge correction to an actual pan or zoom.
  function reflow(width,height) {
    const old = framing
    if (cssWidth===old.width && cssHeight===old.height) {
      view.panX = old.panX
      view.panY = old.panY
      return
    }
    const next = camera({...view,panX:0,panY:0},width,height,ratio,display)
    const k = next.scale / old.scale
    const dx = old.panX*k, dy = old.panY*k
    let left=Infinity, right=-Infinity, top=Infinity, bottom=-Infinity
    let nearest, distance=Infinity
    for (const atom of mol.atoms) {
      const p = next.project(atom), {x,y,r} = p
      left = Math.min(left,x-r)
      right = Math.max(right,x+r)
      top = Math.min(top,y-r)
      bottom = Math.max(bottom,y+r)
      const d = Math.max(Math.abs((x+dx)/width-.5),Math.abs((y+dy)/height-.5))
      if (d<distance) { distance=d; nearest=p }
    }
    // For a close-up keep the same point under the viewport centre. Otherwise
    // carry the frame centre's relative position, leaving room for atom radii.
    const pad = 4*ratio
    if (right-left+2*pad>width || bottom-top+2*pad>height) {
      // If all centres would vanish, bring the closest atom just inside.
      const inset = distance>=.5 ? Math.min(nearest.r+pad,width/2,height/2) : 0
      view.panX = clamp(dx,inset-nearest.x,width-inset-nearest.x)/ratio
      view.panY = clamp(dy,inset-nearest.y,height-inset-nearest.y)/ratio
      return
    }
    const x = dx + old.cx*(ratio*cssWidth/old.width-k)
    const y = dy + old.cy*(ratio*cssHeight/old.height-k)
    view.panX = clamp(x,pad-left,width-pad-right)/ratio
    view.panY = clamp(y,pad-top,height-pad-bottom)/ratio
  }
  function resize() {
    if (destroyed) return
    const changed = cssWidth!==el.clientWidth || cssHeight!==el.clientHeight
    if (changed && !framing && lens && mol.atoms.length) {
      const c = lens.project(view.origin)
      framing = {width:cssWidth,height:cssHeight,scale:lens.scale/ratio,
        panX:view.panX,panY:view.panY,cx:(c.x-canvas.width/2)/ratio,cy:(c.y-canvas.height/2)/ratio}
    }
    cssWidth = el.clientWidth
    cssHeight = el.clientHeight
    if (!cssWidth || !cssHeight) {
      scene = points = lens = gesture = software = undefined
      reportBackend()
      return
    }
    // Supersample ordinary display sizes. Keep a bounded backing store when
    // the desktop is very large, using CSS coordinates for every public API.
    ratio = Math.min(Math.max(2,win.devicePixelRatio || 1),Math.sqrt(2400000/(cssWidth*cssHeight)))
    const width = Math.max(1,Math.round(cssWidth*ratio)), height = Math.max(1,Math.round(cssHeight*ratio))
    if (canvas.width!==width || canvas.height!==height) {
      canvas.width = width
      canvas.height = height
      software = undefined
    }
    if (changed && framing) reflow(width,height)
    render(true)
  }
  function syncSize() {
    if (cssWidth!==el.clientWidth || cssHeight!==el.clientHeight) resize()
  }
  function toCSS(p) {
    return {x:p.x*cssWidth/canvas.width,y:p.y*cssHeight/canvas.height,z:-p.z/ratio,r:p.r/ratio}
  }
  function toBuffer(x,y) {
    return {x:x*canvas.width/cssWidth,y:y*canvas.height/cssHeight}
  }
  function projectAtoms() {
    syncSize()
    return points ? Array.from(points,([id,p]) => ({id,...toCSS(p)})) : []
  }
  function renderTo(target,{background='transparent',labels=false,colors={}}={}) {
    const {width,height} = target
    if (target===canvas || target===gpuCanvas || !Number.isInteger(width) || !Number.isInteger(height) ||
        width<1 || height<1 || width>8192 || height>8192 || width*height>16777216)
      throw Error('请使用独立的导出画布，单边不超过 8192 像素，总计不超过 16777216 像素')
    if (background!=='transparent' && !hex.test(background) && !win.CSS?.supports('color',background))
      throw Error('导出背景颜色无效')
    const output = target.getContext('2d')
    if (!output) throw Error('无法创建导出画布')
    const config = settings(display,{colors:{...display.colors,...colors}})
    const unit = cssWidth && cssHeight ? Math.min(width/cssWidth,height/cssHeight) : 1
    const drawing = buildScene(mol,view,width,height,unit,config)
    output.save()
    try {
      output.setTransform(1,0,0,1,0,0)
      output.clearRect(0,0,width,height)
      let painted = false
      if (gpu && width<=gpu.limit && height<=gpu.limit) {
        try {
          gpu.paint(drawing)
          output.drawImage(gpuCanvas,0,0)
          painted = true
        } catch {
          onError?.('当前分辨率无法使用 WebGL，已用软件重绘导出图片。')
        } finally {
          if (scene) {
            try { gpu.paint(scene) } catch { fallback(); render() }
          }
        }
      }
      const directBackground = !painted && hex.test(background)
      if (!painted) {
        const raster = softwareSurface(output,width,height)
        raster.paint(drawing,directBackground ? background : 'transparent')
        raster.present()
      }
      if (!directBackground && background!=='transparent') {
        output.globalCompositeOperation = 'destination-over'
        output.fillStyle = background
        output.fillRect(0,0,width,height)
        output.globalCompositeOperation = 'source-over'
      }
      if (labels) annotate(output,drawing,true)
    } finally { output.restore() }
    return target
  }
  function outsideView(atom) {
    const { x, y, r } = lens.project(atom)
    return x-r < 0 || y-r < 0 || x+r > canvas.width || y+r > canvas.height
  }
  const observer = new win.ResizeObserver(resize)
  observer.observe(el)
  resize()

  function clearSelection() {
    gesture = selected = undefined
    measured = []
    reading = ''
  }
  function commit(next, source = null) {
    validateMol(next)
    const destination = source === past ? future : past
    destination.push(mol)
    if (destination.length > 80) destination.shift()
    if (!source) future.length = 0
    preview = undefined
    mol = next
    needsPivot = true
    names = atomLabels(mol,labelOrigin)
    clearSelection()
    render()
    onChange?.(structuredClone(mol))
  }
  function deleteSelection() {
    if (externalSelection || tool !== 'select' || !selected) return false
    const op = selected.id ? { type:'delete', ids:[selected.id] }
      : { type:'unbond', ids:[selected.a, selected.b] }
    commit(editMolecule(mol, op))
    return true
  }
  function position(e) {
    const rect = canvas.getBoundingClientRect()
    return { x: (e.clientX - rect.left) * canvas.width / cssWidth,
      y: (e.clientY - rect.top) * canvas.height / cssHeight }
  }
  function hit(point) {
    if (!scene) return
    const index = pickScene(scene,point.x,point.y,5*ratio)
    const model = preview ?? mol
    return index>0 ? model.atoms[index-1] : model.bonds[-index-1]
  }
  function draw(g, end) {
    const start = g.target, target = hit(end)
    // Build one transaction from the endpoints. Do not graft or auto-adjust
    // bonds: a freehand stroke must stay in the plane under the pointer.
    let next = mol
    function addAtom(point, z = 0) {
      const p = lens.unproject(point, z)
      next = editMolecule(next, { type:'add', element, position:[p.x, p.y, p.z] })
      return next.atoms.at(-1)
    }
    function bond(a, b, order = 0) {
      return editMolecule(next, { type:'bond', ids:[a,b], order:order < 3 ? order+1 : 1 })
    }
    if (!g.moved) {
      if (start?.id) {
        if (start.element === element) return
        return editMolecule(mol, { type:'replace', ids:[start.id], element })
      }
      if (start?.a) return bond(start.a, start.b, start.order)
      addAtom(end)
      return next
    }
    if (start?.a || target?.a || (start && start === target)) return
    const a = start ?? addAtom(g.start, points.get(target?.id)?.z)
    const b = target ?? addAtom(end, points.get(start?.id)?.z)
    const edge = next.bonds.find(v => (v.a === a.id && v.b === b.id) || (v.a === b.id && v.b === a.id))
    return bond(a.id, b.id, edge?.order)
  }
  function select(target) {
    if (tool === 'measure') {
      if (!target?.id || measured.length === 4 || measured.includes(target.id)) measured = []
      if (target?.id) measured.push(target.id)
      reading = ''
      const n = measured.length
      if (n >= 2) {
        const kind = n === 2 ? '距离' : n === 3 ? '键角' : '二面角'
        try {
          const value = measureGeometry(mol, measured)
          reading = kind + '  ' + (n === 2 ? value.toFixed(3) + ' Å' : value.toFixed(2) + '°')
        } catch (error) {
          reading = kind + '未定义'
          onError?.(error.message)
        }
      }
      overlay()
      return
    }
    if (externalSelection) return
    selected = tool === 'select' ? target : undefined
    overlay()
    if (target?.id) onPick?.(target.id)
    else if (target) onPick?.(points.get(target.b).atom.element === 'H' ? target.b : target.a)
  }
  // Updating a pivot also updates pan so the point stays where the user
  // selected it. Editing must not move surviving atoms under the pointer.
  function rebase(ids) {
    if (!lens || !mol.atoms.length) return
    const chosen = new Set(ids)
    const atoms = chosen.size ? mol.atoms.filter(a=>chosen.has(a.id)) : []
    pivotIds = atoms.map(a=>a.id)
    const center = atoms.length ? {x:0,y:0,z:0} : frame(mol.atoms)
    for (const a of atoms) for (const k of ['x','y','z']) center[k]+=a[k]/atoms.length
    const p = lens.project(center)
    view.panX = (p.x-canvas.width/2)/ratio
    view.panY = (p.y-canvas.height/2)/ratio
    for(const k of ['x','y','z']) view[k]=center[k]
    needsPivot = false
  }
  function beforeTurn() {
    if(needsPivot) rebase(pivotIds)
  }
  function home() {
    nav.cancel()
    pivotIds=[]
    needsPivot=false
    view=frame(mol.atoms)
    moved()
    nav.showPivot()
  }
  function toolEvent(type,e) {
    if(type==='down') {
      if(gesture) return true
      if(e.button!==0) return false
      if(externalSelection && tool==='select') return true
      if(tool!=='draw') return false
      const start=position(e)
      canvas.focus({preventScroll:true})
      canvas.setPointerCapture(e.pointerId)
      gesture={pointer:e.pointerId,target:hit(start),start,last:start}
      return true
    }
    if(!gesture) return false
    if(type==='wheel' || gesture.pointer!==e.pointerId) return true
    const g=gesture
    if(type==='cancel') { gesture=undefined; overlay(); return true }
    const end=position(e)
    if(Math.hypot(end.x-g.start.x,end.y-g.start.y)>=4*ratio) g.moved=true
    if(type==='move') { g.last=end; if(g.moved) overlay(); return true }
    gesture=undefined
    if(end.x<0 || end.y<0 || end.x>=canvas.width || end.y>=canvas.height) {overlay();return true}
    let next
    try { next=draw(g,end) } catch(error) { onError?.(error.message) }
    if(next) commit(next)
    else overlay()
    return true
  }
  const surface=el.parentElement?.id==='stage'?el.parentElement:canvas
  const nav=bindNavigation(canvas,{
    getView:()=>view, surface, size:()=>el, beforeTurn, toolEvent,
    enabled:()=>{syncSize();return !!scene && !preview},
    accept:e=>surface===canvas || el.contains(e.target) || !!e.target.closest?.('.selection-layer'),
    onChange:moved,
    onClick:(e,start)=>{
      const end=position(e)
      if(end.x>=0 && end.y>=0 && end.x<canvas.width && end.y<canvas.height) select(hit(position(start)))
    }
  })
  canvas.addEventListener('keydown', e => {
    if (e.defaultPrevented || e.isComposing) return
    if (e.key === 'Escape') { clearSelection(); overlay() }
    if (!e.repeat && (e.key === 'Delete' || e.key === 'Backspace') && deleteSelection()) e.preventDefault()
    if (tool!=='navigate' || gesture || nav.active || e.ctrlKey || e.altKey || e.metaKey) return
    switch (e.key) {
      case 'ArrowLeft': case 'ArrowRight': case 'ArrowUp': case 'ArrowDown': {
        beforeTurn()
        const dx=e.key==='ArrowRight'?1:e.key==='ArrowLeft'?-1:0
        const dy=e.key==='ArrowDown'?1:e.key==='ArrowUp'?-1:0
        rotateCamera(view,dx*.13,dy*.13,Math.PI)
        break
      }
      case '+': case '=': view.zoom = Math.min(8,view.zoom*1.15); break
      case '-': view.zoom = Math.max(.1,view.zoom/1.15); break
      case 'Home': e.preventDefault(); return home()
      default: return
    }
    e.preventDefault()
    moved()
  })

  return {
    backend,
    getGLCanvas: () => gpuCanvas,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    get width() { return el.clientWidth },
    get height() { return el.clientHeight },
    getCamera,
    setPivot(ids) {
      nav.cancel()
      if(!mol.atoms.length || !lens) return
      if(ids.length && !mol.atoms.some(a=>ids.includes(a.id))) throw Error('请先选取原子')
      rebase(ids)
      moved()
      nav.showPivot()
    },
    setCamera(patch) {
      nav.cancel()
      const next = {...view}
      for (const k of cameraKeys) {
        if (!Object.hasOwn(patch,k)) continue
        if (!Number.isFinite(patch[k]) || (k==='zoom' && (patch[k]<.1 || patch[k]>8)))
          throw Error('三维视角参数无效')
        next[k] = patch[k]
      }
      if (['x','y','z'].some(k=>Object.hasOwn(patch,k))) {pivotIds=[];needsPivot=false}
      if (cameraKeys.every(k => view[k]===next[k])) return
      view = next
      moved()
    },
    getDisplay: () => structuredClone(display),
    setDisplay(patch) {
      const next = settings(display,patch)
      if (JSON.stringify(display)===JSON.stringify(next)) return
      display = next
      render()
    },
    getColor,
    getColors: () => Object.fromEntries(mol.atoms.map(a=>[a.element,getColor(a.element)])),
    project(point) {
      syncSize()
      return lens ? toCSS(lens.project(point)) : null
    },
    unproject(x,y,z=0) {
      syncSize()
      return lens ? lens.unproject(toBuffer(x,y),-z*ratio) : null
    },
    pick(x,y) {
      syncSize()
      if (!scene || !Number.isFinite(x) || !Number.isFinite(y)) return null
      const value = hit(toBuffer(x,y))
      return value?.id ? {id:value.id} : value ? {bond:{...value}} : null
    },
    renderTo,
    previewMolecule(value) {
      if (value==null) {
        if (!preview) return
        preview = undefined
      } else {
        validateMol(value)
        if (value.atoms.length!==mol.atoms.length || value.atoms.some((a,i) =>
            a.id!==mol.atoms[i].id || a.element!==mol.atoms[i].element))
          throw Error('几何预览与当前结构的原子编号或元素不一致')
        preview = structuredClone(value)
      }
      render()
    },
    setMolecule(value,{preserveCamera=false,originMol}={}) {
      validateMol(value)
      const relabel = labelOrigin!==originMol
      labelOrigin = originMol
      if (JSON.stringify(mol)===JSON.stringify(value)) {
        if (relabel) names = atomLabels(mol,labelOrigin)
        if (preview) { preview = undefined; render() }
        else if (relabel) overlay()
        return
      }
      preview = undefined
      nav.cancel()
      needsPivot = true
      if (!preserveCamera && !sameGeometry(mol.atoms,value.atoms)) {
        view = frame(value.atoms)
        needsPivot = false
        pivotIds=[]
      }
      else if (!preserveCamera && value.atoms.length>mol.atoms.length &&
               (!scene || value.atoms.some(outsideView))) {
        // A second independent fragment can start beyond a narrow viewport.
        view = { ...frame(value.atoms), yaw:view.yaw, pitch:view.pitch, roll:view.roll }
      }
      mol = structuredClone(value)
      names = atomLabels(mol,labelOrigin)
      clearSelection()
      highlight = []
      past.length = future.length = 0
      render()
    },
    projectAtoms,
    refresh: resize,
    clearSelection() { clearSelection(); highlight = []; overlay() },
    getMolecule: () => structuredClone(mol),
    highlight(ids) { highlight = [...ids]; overlay() },
    setTool(name) {
      if (!['navigate', 'select', 'draw', 'measure', 'handles'].includes(name)) {
        onError?.('无法识别该三维工具')
        return
      }
      if (tool !== name) { nav.cancel(); clearSelection() }
      tool = name
      canvas.style.cursor = name === 'navigate' ? 'grab' : 'crosshair'
      overlay()
    },
    setElement(symbol) {
      if (ELEMENTS.indexOf(symbol) < 1) { onError?.('无法识别该元素'); return }
      element = symbol
    },
    deleteSelection,
    undo() { if (past.length) commit(past.pop(), past) },
    redo() { if (future.length) commit(future.pop(), future) },
    reset: home,
    destroy() {
      destroyed = true
      nav.destroy()
      observer.disconnect()
      listeners.clear()
      gpuCanvas?.removeEventListener?.('webglcontextlost',lost)
      gpuCanvas?.removeEventListener?.('webglcontextrestored',restored)
      gpu?.destroy()
      gpu = software = scene = lens = points = undefined
      canvas.remove()
    }
  }
}
