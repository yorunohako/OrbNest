const hint = '拖框按原子中心选择，包含被遮挡的原子。Shift 追加，Ctrl 切换，Alt 移除，Esc 取消。'

function combine(base, ids, mode) {
  if (mode === 'replace') return new Set(ids)
  const next = new Set(base)
  for (const id of ids) {
    if (mode === 'remove' || (mode === 'toggle' && base.has(id))) next.delete(id)
    else next.add(id)
  }
  return next
}

function hitAt(points, bonds, x, y) {
  let atom, best = Infinity
  for (const p of points) {
    const d = Math.hypot(x - p.x, y - p.y)
    if (d > Math.max(8, p.r ?? 10)) continue
    if (!atom || d < best || (d === best && p.z < atom.z)) {
      atom = p
      best = d
    }
  }
  // Reserve the middle of even a short projected bond for selecting both ends.
  if (best > 3 && bonds.length) {
    const index = new Map(points.map(p => [p.id, p]))
    let bond, depth = Infinity
    for (const { a, b } of bonds) {
      const p = index.get(a), q = index.get(b)
      if (!p || !q) continue
      const dx = q.x - p.x, dy = q.y - p.y
      const t = ((x - p.x)*dx + (y - p.y)*dy) / (dx*dx + dy*dy)
      if (!(t >= .3 && t <= .7)) continue
      const d = Math.hypot(x - p.x - t*dx, y - p.y - t*dy)
      if (d > Math.max(5, ((p.r ?? 0) + (q.r ?? 0)) * .15)) continue
      const z = p.z + t * (q.z - p.z)
      if (z < depth) {
        depth = z
        bond = { a, b }
      }
    }
    if (bond && (!atom || atom.id === bond.a || atom.id === bond.b || depth < atom.z)) {
      return { kind: 'click', bond }
    }
  }
  return atom ? { kind: 'click', id: atom.id } : { kind: 'clear' }
}

export function bindSelection(viewer, { getProjection, getMol, onSelection, onDelete, notify }) {
  const doc = viewer.ownerDocument, win = doc.defaultView
  const layer = doc.createElement('div')
  const canvas = doc.createElement('canvas')
  const count = doc.createElement('span')
  const ctx = canvas.getContext('2d')
  layer.className = 'selection-layer'
  layer.hidden = count.hidden = true
  layer.tabIndex = 0
  layer.setAttribute('role', 'group')
  layer.setAttribute('aria-label', '选择原子。' + hint)
  count.setAttribute('role', 'status')
  layer.append(canvas, count)
  viewer.after(layer)
  const events = new AbortController()
  const { signal } = events
  let selected = new Set(), gesture, frame, instructed = false

  function preview(points) {
    if (!gesture?.box) return selected
    const { left, top, right, bottom } = gesture.box
    const ids = points.filter(p => p.x >= left && p.x <= right && p.y >= top && p.y <= bottom)
      .map(p => p.id)
    return combine(selected, ids, gesture.mode)
  }

  function draw() {
    frame = 0
    if (layer.hidden) return
    const width = layer.clientWidth, height = layer.clientHeight
    if (!width || !height) return
    const ratio = win.devicePixelRatio
    if (canvas.width !== Math.round(width * ratio)) canvas.width = Math.round(width * ratio)
    if (canvas.height !== Math.round(height * ratio)) canvas.height = Math.round(height * ratio)
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
    ctx.clearRect(0, 0, width, height)
    const box = gesture?.box
    const points = selected.size || box ? getProjection() : []
    const ids = preview(points)
    if (box) {
      const { left, top, right, bottom } = box
      ctx.fillStyle = '#2563a617'
      ctx.fillRect(left, top, right - left, bottom - top)
      ctx.strokeStyle = '#2c64ae'
      ctx.lineWidth = 1
      ctx.strokeRect(left, top, right - left, bottom - top)
    }
    ctx.beginPath()
    for (const p of points) {
      if (!ids.has(p.id)) continue
      const radius = Math.max(7, (p.r ?? 10) + 3)
      ctx.moveTo(p.x + radius, p.y)
      ctx.arc(p.x, p.y, radius, 0, Math.PI * 2)
    }
    ctx.lineWidth = 4
    ctx.strokeStyle = '#ffffffe6'
    ctx.stroke()
    ctx.lineWidth = 2
    ctx.strokeStyle = '#204c82'
    if (box) ctx.setLineDash([4, 2])
    ctx.stroke()
    ctx.setLineDash([])
    count.hidden = !ids.size && !box
    const text = (box ? '预选 ' : '已选 ') + ids.size + ' 个原子' + (box ? ' · 含遮挡' : '')
    if (count.textContent !== text) count.textContent = text
  }

  function refresh() {
    if (!frame && !layer.hidden && !signal.aborted) frame = win.requestAnimationFrame(draw)
  }
  function cancel() {
    if (!gesture) return
    const id = gesture.pointerId
    gesture = undefined
    if (layer.hasPointerCapture(id)) layer.releasePointerCapture(id)
    refresh()
  }
  function set(ids) {
    cancel()
    selected = new Set(ids)
    refresh()
  }
  function commit(ids, info) {
    set(ids)
    onSelection?.([...selected], info)
  }

  layer.addEventListener('pointerdown', e => {
    if (gesture || !e.isPrimary || e.button !== 0) return
    e.preventDefault()
    layer.focus({ preventScroll: true })
    layer.setPointerCapture(e.pointerId)
    const rect = layer.getBoundingClientRect()
    const mode = e.altKey ? 'remove' : e.ctrlKey || e.metaKey ? 'toggle' : e.shiftKey ? 'add' : 'replace'
    gesture = { pointerId: e.pointerId, x: e.clientX - rect.left, y: e.clientY - rect.top, mode }
  }, { signal })

  function track(e) {
    const rect = layer.getBoundingClientRect()
    const x = e.clientX - rect.left, y = e.clientY - rect.top
    const { x: sx, y: sy } = gesture
    if (!gesture.box && Math.hypot(x - sx, y - sy) < 4) return
    gesture.box = {
      left: Math.max(0, Math.min(x, sx)), top: Math.max(0, Math.min(y, sy)),
      right: Math.min(rect.width, Math.max(x, sx)), bottom: Math.min(rect.height, Math.max(y, sy)),
    }
    refresh()
  }
  layer.addEventListener('pointermove', e => {
    if (gesture?.pointerId === e.pointerId) track(e)
  }, { signal })
  layer.addEventListener('pointerup', e => {
    if (gesture?.pointerId !== e.pointerId) return
    track(e)
    const { x, y, mode, box } = gesture
    const points = getProjection()
    if (box) return commit(preview(points), { kind: 'box' })
    const info = hitAt(points, getMol().bonds, x, y)
    if (info.kind === 'clear' && mode !== 'replace') return cancel()
    const ids = info.bond ? [info.bond.a, info.bond.b] : info.id ? [info.id] : []
    commit(combine(selected, ids, mode), info)
  }, { signal })
  for (const type of ['pointercancel', 'lostpointercapture']) {
    layer.addEventListener(type, e => {
      if (gesture?.pointerId === e.pointerId) cancel()
    }, { signal })
  }
  layer.addEventListener('blur', cancel, { signal })
  win.addEventListener('blur', cancel, { signal })
  layer.addEventListener('keydown', e => {
    if (e.target !== layer || e.isComposing || (e.altKey && e.key !== 'Escape')) return
    const all = (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a'
    const erase = !e.ctrlKey && !e.metaKey && (e.key === 'Delete' || e.key === 'Backspace')
    if (!all && !erase && e.key !== 'Escape') return
    e.preventDefault()
    e.stopPropagation()
    if (e.repeat) return
    if (gesture) {
      if (e.key === 'Escape') cancel()
    } else if (erase) {
      if (selected.size) onDelete?.([...selected])
    } else if (all && !e.shiftKey) {
      commit(getMol().atoms.map(a => a.id), { kind: 'all' })
    } else if (selected.size) commit([], { kind: 'clear' })
  }, { signal })

  // The 3D editor handles wheel events on its host; the software view uses a canvas.
  layer.addEventListener('wheel', e => {
    e.preventDefault()
    if (gesture) return
    const target = doc.elementsFromPoint(e.clientX, e.clientY).find(el => viewer.contains(el))
    target?.dispatchEvent(new win.WheelEvent('wheel', e))
    win.requestAnimationFrame(refresh)
  }, { passive: false, signal })
  const resize = new win.ResizeObserver(refresh)
  resize.observe(viewer)
  viewer.parentElement.querySelector('#camera')?.addEventListener('click', () => {
    win.requestAnimationFrame(refresh)
  }, { signal })

  return {
    enable(active) {
      if (signal.aborted || layer.hidden === !active) return
      cancel()
      layer.hidden = !active
      if (!active) return
      layer.focus({ preventScroll: true })
      refresh()
      if (!instructed) notify?.(hint)
      instructed = true
    },
    get: () => [...selected],
    set,
    clear: () => set([]),
    destroy() {
      cancel()
      events.abort()
      resize.disconnect()
      win.cancelAnimationFrame(frame)
      layer.remove()
    },
  }
}
