import { drawGrid } from './grid-render.mjs'
import { icon } from './icons.mjs'

// Rotate only a local copy. Drag axes stay aligned with the screen at every orientation.
function rotate(atoms, yaw, pitch) {
  const c = Math.cos(yaw), s = Math.sin(yaw), p = Math.cos(pitch), q = Math.sin(pitch)
  for (const atom of atoms) {
    const {x, y, z} = atom
    const d = z*c - x*s
    atom.x = x*c + z*s
    atom.y = y*p - d*q
    atom.z = y*q + d*p
  }
}

export function mountPreview(element, item) {
  const [cx, cy, cz] = [1, 2, 3].map(i => {
    const axis = item.atoms.map(atom => atom[i])
    return (Math.max(...axis) + Math.min(...axis))/2
  })
  const source = item.atoms.map(([element, x, y, z]) => ({element, x:x-cx, y:y-cy, z:z-cz}))
  const radius = Math.max(.57, ...source.map(a => Math.hypot(a.x, a.y, a.z) + .24))
  const view = {x:0, y:0, z:0, yaw:0, pitch:0, dx:0, dy:0, zoom:1, width:radius*2, height:radius*2}
  const grid = {bonds:item.bonds.map(([a, b, order]) => ({a, b, order}))}

  const canvas = document.createElement('canvas'), buffer = document.createElement('canvas')
  const ctx = canvas.getContext('2d')
  const reset = document.createElement('button')
  canvas.tabIndex = 0
  canvas.title = '拖动或方向键旋转，滚轮、双指或 ＋ − 缩放，双击或 0 复位'
  canvas.setAttribute('aria-label', item.label + ' 三维预览。' + canvas.title)
  canvas.style.cssText = 'display:block;width:100%;height:100%;border-radius:10px;touch-action:none;cursor:grab'
  reset.type = 'button'
  reset.title = '复位三维视角'
  reset.setAttribute('aria-label', reset.title)
  reset.innerHTML = icon('fit')
  reset.style.cssText = 'position:absolute;bottom:0;right:0;width:32px;height:32px;padding:7px;color:#50545a'
  element.replaceChildren(canvas, reset)

  let frame = 0
  function paint() {
    frame = 0
    if (!canvas.clientWidth || !canvas.clientHeight) return
    const dpr = Math.min(3, window.devicePixelRatio || 1)
    // Downsample the depth buffer once for smooth edges, including on 1× screens.
    const ratio = dpr < 1.75 ? 2 : 1
    const w = Math.round(canvas.clientWidth*dpr), h = Math.round(canvas.clientHeight*dpr)
    if (canvas.width !== w || canvas.height !== h || buffer.width !== w*ratio) {
      canvas.width = w
      canvas.height = h
      buffer.width = w*ratio
      buffer.height = h*ratio
    }
    const points = drawGrid(buffer, grid, [], view, {atoms:true, multiple:true, opacity:1})
    ctx.drawImage(buffer, 0, 0, w, h)
    const site = points[item.site]
    if (site) {
      ctx.beginPath()
      ctx.arc(site[0]/ratio, site[1]/ratio, 3.6*dpr, 0, 2*Math.PI)
      ctx.fillStyle = '#de9132'
      ctx.fill()
      ctx.lineWidth = 1.2*dpr
      ctx.strokeStyle = 'white'
      ctx.stroke()
    }
  }
  // No automatic spin or inertia. A stationary preview consumes no animation frames.
  function invalidate() {
    if (!frame) frame = requestAnimationFrame(paint)
  }
  function fit() {
    grid.atoms = source.map(a => ({...a}))
    rotate(grid.atoms, -.22, .3)
    view.zoom = 1
    invalidate()
  }
  function zoom(factor) {
    view.zoom = Math.max(.5, Math.min(4, view.zoom*factor))
    invalidate()
  }

  const fingers = new Map()
  function spread() {
    const [a, b] = fingers.values()
    return Math.max(1, Math.hypot(a.clientX-b.clientX, a.clientY-b.clientY))
  }
  canvas.onpointerdown = event => {
    if (event.button !== 0 || fingers.size >= 2) return
    canvas.focus({preventScroll:true})
    canvas.setPointerCapture(event.pointerId)
    fingers.set(event.pointerId, event)
    canvas.style.cursor = 'grabbing'
  }
  canvas.onpointermove = event => {
    const prev = fingers.get(event.pointerId)
    if (!prev) return
    const distance = fingers.size === 2 ? spread() : 0
    fingers.set(event.pointerId, event)
    if (distance) return zoom(spread()/distance)
    const angle = Math.PI / Math.min(canvas.clientWidth, canvas.clientHeight)
    rotate(grid.atoms, (event.clientX-prev.clientX)*angle, (event.clientY-prev.clientY)*angle)
    invalidate()
  }
  canvas.onpointerup = canvas.onpointercancel = canvas.onlostpointercapture = event => {
    fingers.delete(event.pointerId)
    if (!fingers.size) canvas.style.cursor = 'grab'
  }
  canvas.onwheel = event => {
    event.preventDefault()
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? canvas.clientHeight : 1
    zoom(Math.exp(-event.deltaY*unit*.0018))
  }
  canvas.onkeydown = event => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return
    const angle = Math.PI/12
    switch (event.key) {
      case 'ArrowLeft': rotate(grid.atoms, -angle, 0); break
      case 'ArrowRight': rotate(grid.atoms, angle, 0); break
      case 'ArrowUp': rotate(grid.atoms, 0, -angle); break
      case 'ArrowDown': rotate(grid.atoms, 0, angle); break
      case '+': case '=': zoom(1.15); break
      case '-': zoom(1/1.15); break
      case '0': fit(); break
      default: return
    }
    event.preventDefault()
    event.stopPropagation()
    invalidate()
  }
  reset.onclick = canvas.ondblclick = fit
  const observer = new ResizeObserver(invalidate)
  observer.observe(canvas, {box:'device-pixel-content-box'})
  fit()
  return () => {
    observer.disconnect()
    cancelAnimationFrame(frame)
    fingers.clear()
    canvas.remove()
    reset.remove()
  }
}
