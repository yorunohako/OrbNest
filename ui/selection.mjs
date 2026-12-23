const hint = '双击选中相连的分子。拖框按原子中心选择，包含被遮挡的原子。Shift 追加，Ctrl 切换，Alt 移除，Esc 取消。'
const dragThreshold = 4
const doubleClickMs = 500

function modifier(e) {
  return e.altKey ? 'remove' : e.ctrlKey || e.metaKey ? 'toggle' : e.shiftKey ? 'add' : 'replace'
}

function combine(base, ids, mode) {
  if (mode === 'replace') return new Set(ids)
  const next = new Set(base)
  for (const id of ids) {
    if (mode === 'remove' || (mode === 'toggle' && base.has(id))) next.delete(id)
    else next.add(id)
  }
  return next
}

// Compatibility for callers without a renderer pick buffer. Prefer the
// visible surface (smaller z), and snap only if the pointer is on empty space.
function projectedHit(points, bonds, x, y) {
  let hit = null, gap = Infinity, depth = Infinity
  function consider(target, d, r, z) {
    const distance = Math.max(0, d - r)
    if (distance > 5 || distance > gap) return
    const front = z - Math.sqrt(Math.max(0, r*r - d*d))
    if (distance < gap || front < depth) {
      gap = distance
      depth = front
      hit = target
    }
  }
  for (const p of points) {
    consider({id:p.id}, Math.hypot(x - p.x, y - p.y), p.r ?? 10, p.z ?? 0)
  }
  const index = new Map(points.map(p => [p.id, p]))
  for (const { a, b } of bonds) {
    const p = index.get(a), q = index.get(b)
    if (!p || !q) continue
    const dx = q.x - p.x, dy = q.y - p.y
    const t = ((x - p.x)*dx + (y - p.y)*dy) / (dx*dx + dy*dy)
    if (!(t >= 0 && t <= 1)) continue
    const d = Math.hypot(x - p.x - t*dx, y - p.y - t*dy)
    const z = (1 - t)*(p.z ?? 0) + t*(q.z ?? 0)
    consider({bond:{a,b}}, d, Math.max(1, ((p.r ?? 10) + (q.r ?? 10)) * .15), z)
  }
  return hit
}

function connected({atoms, bonds}, start) {
  const links = new Map(atoms.map(a => [a.id, []]))
  for (const {a,b} of bonds) {
    links.get(a).push(b)
    links.get(b).push(a)
  }
  const found = new Set([start])
  for (const id of found) {
    for (const neighbor of links.get(id)) found.add(neighbor)
  }
  return atoms.filter(a => found.has(a.id)).map(a => a.id)
}

function hitIds(hit) {
  return hit?.bond ? [hit.bond.a, hit.bond.b] : hit ? [hit.id] : []
}

export function bindSelection(viewer, {
  getProjection, getMol, pick, onHover, onSelection, onSingleClick, onDelete, notify
}) {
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
  let hovered = null, pending

  function local(e) {
    const rect = viewer.getBoundingClientRect()
    if (!rect.width || !rect.height) return null
    return {
      x: (e.clientX - rect.left) * viewer.clientWidth / rect.width,
      y: (e.clientY - rect.top) * viewer.clientHeight / rect.height,
    }
  }

  function hitAt({x,y}) {
    return pick ? pick(x,y) : projectedHit(getProjection(), getMol().bonds, x, y)
  }

  function hover(hit) {
    if (hit?.id === hovered?.id && hit?.bond?.a === hovered?.bond?.a &&
      hit?.bond?.b === hovered?.bond?.b) return
    hovered = hit
    refresh()
    onHover?.(hit)
  }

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
    const points = selected.size || box || hovered ? getProjection() : []
    const ids = preview(points)
    if (box) {
      const { left, top, right, bottom } = box
      ctx.fillStyle = '#2563a617'
      ctx.fillRect(left, top, right - left, bottom - top)
      ctx.strokeStyle = '#2c64ae'
      ctx.lineWidth = 1
      ctx.strokeRect(left, top, right - left, bottom - top)
    }
    if (hovered) {
      const targets = hitIds(hovered)
      ctx.beginPath()
      for (const p of points) {
        if (!targets.includes(p.id)) continue
        const r = Math.max(10, (p.r ?? 10) + 6)
        ctx.moveTo(p.x + r, p.y)
        ctx.arc(p.x, p.y, r, 0, Math.PI * 2)
      }
      ctx.lineWidth = 2
      ctx.strokeStyle = '#267f88'
      ctx.stroke()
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
    count.setAttribute('data-preview', String(!!box))
    const text = (box ? '预选 ' : '已选 ') + ids.size + ' 个原子' + (box ? ' · 含遮挡' : '')
    if (count.textContent !== text) count.textContent = text
  }

  function refresh() {
    if (!frame && !layer.hidden && !signal.aborted) frame = win.requestAnimationFrame(draw)
  }
  function cancel() {
    hover(null)
    if (pending) {
      clearTimeout(pending.timer)
      pending = undefined
    }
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
  // Selection feedback is immediate. Only the site action waits until the
  // browser has had a chance to send dblclick after the second pointerup.
  function singleClick() {
    const click = pending
    clearTimeout(click.timer)
    pending = undefined
    if (click.mode === 'replace' && click.mol === getMol()) {
      onSingleClick?.(hitIds(click.hit), {kind:'click', ...click.hit})
    }
  }

  layer.addEventListener('pointerdown', e => {
    if (e.button===1 || e.button===2) { hover(null); return }
    if (layer.hidden || gesture || !e.isPrimary || e.button !== 0) return
    const point = local(e)
    if (!point) return
    e.preventDefault()
    layer.focus({ preventScroll: true })
    // A rapid click on another site is a distinct action.
    if (pending && Math.hypot(point.x - pending.x, point.y - pending.y) > dragThreshold) singleClick()
    const previous = pending
    cancel()
    layer.setPointerCapture(e.pointerId)
    gesture = { pointerId:e.pointerId, ...point, mode:modifier(e), previous }
  }, { signal })

  function track({x, y}) {
    const { x: sx, y: sy } = gesture
    if (!gesture.box && Math.hypot(x - sx, y - sy) < dragThreshold) return
    gesture.box = {
      left: Math.max(0, Math.min(x, sx)), top: Math.max(0, Math.min(y, sy)),
      right: Math.min(viewer.clientWidth, Math.max(x, sx)), bottom: Math.min(viewer.clientHeight, Math.max(y, sy)),
    }
    refresh()
  }
  layer.addEventListener('pointermove', e => {
    if (e.buttons & 6) return
    if (layer.hidden || !e.isPrimary || (gesture && gesture.pointerId !== e.pointerId)) return
    const point = local(e)
    if (!point) return cancel()
    if (gesture) track(point)
    else hover(hitAt(point))
  }, { signal })
  layer.addEventListener('pointerleave', () => hover(null), { signal })
  layer.addEventListener('pointerup', e => {
    if (gesture?.pointerId !== e.pointerId) return
    const end = local(e)
    if (!end) return cancel()
    track(end)
    const { x, y, box, previous } = gesture
    if (box) return commit(preview(getProjection()), { kind:'box' })
    if (end.x < 0 || end.y < 0 || end.x >= viewer.clientWidth || end.y >= viewer.clientHeight) return cancel()
    const mode = gesture.mode === 'replace' ? modifier(e) : gesture.mode
    const hit = hitAt(gesture)
    if (!hit) return mode === 'replace' ? commit([], {kind:'clear'}) : cancel()
    const mol = getMol()
    // A Ctrl double-click must toggle the component against the original
    // selection, not against the already toggled first atom.
    const base = previous?.mode === mode && previous.mol === mol ? previous.base : selected
    set(combine(selected, hitIds(hit), mode))
    pending = { x, y, hit, mode, base, mol, timer:setTimeout(singleClick, doubleClickMs) }
    onSelection?.([...selected], mode === 'replace' ? {kind:'click', ...hit} : {kind:'modify', mode, ...hit})
  }, { signal })
  layer.addEventListener('dblclick', e => {
    if (!pending || e.button !== 0) return
    e.preventDefault()
    const {base, hit, mode, mol} = pending
    if (mol !== getMol()) return cancel()
    const ids = connected(mol, hit.id ?? hit.bond.a)
    commit(combine(base, ids, mode), {kind:'connected', ...hit})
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
    const all = !e.shiftKey && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a'
    const erase = !e.ctrlKey && !e.metaKey && (e.key === 'Delete' || e.key === 'Backspace')
    if (!all && !erase && e.key !== 'Escape') return
    e.preventDefault()
    e.stopPropagation()
    if (e.repeat) return
    if (gesture) {
      if (e.key === 'Escape') cancel()
    } else if (erase) {
      cancel()
      if (selected.size) onDelete?.([...selected])
    } else if (all) {
      commit(getMol().atoms.map(a => a.id), { kind: 'all' })
    } else if (selected.size) commit([], { kind: 'clear' })
    else cancel()
  }, { signal })

  // The 3D editor handles wheel events on its host; the software view uses a canvas.
  layer.addEventListener('wheel', e => {
    e.preventDefault()
    if (gesture) return
    hover(null)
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
    set, refresh,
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
