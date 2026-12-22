import { ELEMENTS, validateMol } from './molecule.mjs'
import { editMolecule, measureGeometry } from './builder-core.mjs'
import { atomLabels } from './builder.mjs'

const colors = {
  C: [65, 70, 77], H: [254, 254, 255], O: [248, 53, 54], N: [46, 104, 230],
  S: [252, 200, 43], P: [247, 129, 48], F: [106, 204, 117], Cl: [41, 181, 88],
  Br: [166, 69, 41], I: [134, 76, 189], B: [236, 154, 155], Si: [204, 163, 119],
  Li: [203, 155, 245], Na: [133, 106, 214], K: [104, 61, 176], Mg: [83, 185, 142],
  Ca: [131, 189, 78], Al: [191, 157, 168], Zn: [109, 134, 170], Ag: [183, 191, 202],
  Fe: [189, 103, 56], Cu: [199, 128, 74], Au: [223, 169, 32], Ni: [73, 162, 112],
  Co: [209, 91, 131], Mn: [155, 112, 184], Cr: [108, 157, 200], Se: [226, 143, 55]
}
const clamp = (x, min, max) => Math.max(min, Math.min(max, x))

// Orthographic software rendering. Depth and hit IDs share the same sample so
// that a visible bond can occlude a more distant atom, including at crossings.
function surface(ctx, w, h) {
  const image = ctx.createImageData(w, h)
  const depth = new Float32Array(w * h), hit = new Int32Array(w * h)
  function shade(i, z, index, rgb, nx, ny, nz) {
    if (depth[i] >= z) return
    depth[i] = z
    hit[i] = index
    const diffuse = Math.max(0, -.44 * nx - .56 * ny + .7 * nz)
    const specular = Math.max(0, -.24 * nx - .3 * ny + .922 * nz) ** 36
    const brightness = (.51 + .55 * diffuse + .075 * nz) * Math.min(1, .56 + 1.03 * nz)
    const shine = specular * 117 + (1 - nz) ** 3 * 21
    const k = i * 4
    image.data[k] = brightness * rgb[0] + shine
    image.data[k + 1] = brightness * rgb[1] + shine
    image.data[k + 2] = brightness * rgb[2] + shine
    image.data[k + 3] = 255
  }
  function sphere({ x, y, z, r, atom }, index) {
    const color = colors[atom.element] ?? [122, 159, 168]
    for (let j = Math.max(0, Math.floor(y - r)); j <= Math.min(h - 1, y + r); j++) {
      const ny = (j + .5 - y) / r
      for (let i = Math.max(0, Math.floor(x - r)); i <= Math.min(w - 1, x + r); i++) {
        const nx = (i + .5 - x) / r
        const d = 1 - nx * nx - ny * ny
        if (d < 0) continue
        const nz = Math.sqrt(d)
        shade(j * w + i, z + nz * r, index, color, nx, ny, nz)
      }
    }
  }
  function cylinder(a, b, radius, offset, index, dotted) {
    const dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z
    const span = Math.hypot(dx, dy), length = Math.hypot(span, dz)
    if (span < .001) return // projected end caps are inside the two spheres
    const u = dx / span, v = dy / span, cos = span / length, sin = dz / length
    const pad = Math.abs(offset) + radius, rgb = [172, 177, 184]
    const right = Math.min(w - 1, Math.max(a.x, b.x) + pad)
    const bottom = Math.min(h - 1, Math.max(a.y, b.y) + pad)
    const left = Math.max(0, Math.floor(Math.min(a.x, b.x) - pad))
    for (let j = Math.max(0, Math.floor(Math.min(a.y, b.y) - pad)); j <= bottom; j++) {
      for (let i = left; i <= right; i++) {
        const x = i + .5 - a.x, y = j + .5 - a.y
        const lateral = (u * y - v * x - offset) / radius
        if (Math.abs(lateral) > 1) continue
        const rise = Math.sqrt(1 - lateral * lateral)
        const along = (x * u + y * v + radius * rise * sin) / cos
        if (along < 0 || along > length || (dotted && Math.floor(along / (3 * radius)) % 2)) continue
        const z = a.z + along * sin + radius * rise * cos
        shade(j * w + i, z, index, rgb, -v * lateral - u * sin * rise,
          u * lateral - v * sin * rise, cos * rise)
      }
    }
  }
  return {
    paint(points, bonds, scale) {
      image.data.fill(0)
      depth.fill(-Infinity)
      hit.fill(0)
      let id = 0
      for (const p of points.values()) sphere(p, ++id)
      bonds.forEach(({ a, b, order }, k) => {
        const count = order === 4 ? 2 : order
        const radius = Math.max(1, scale * [0, .104, .068, .051][count])
        for (let n = 0; n < count; n++) {
          const offset = (n - (count - 1) / 2) * radius * 2.85
          cylinder(points.get(a), points.get(b), radius, offset, -k - 1, order === 4 && n === 1)
        }
      })
    },
    present() { ctx.putImageData(image, 0, 0) },
    pick(x, y, tolerance) {
      let best = Infinity, found = 0
      for (let j = Math.max(0, Math.floor(y - tolerance)); j <= Math.min(h - 1, y + tolerance); j++) {
        for (let i = Math.max(0, Math.floor(x - tolerance)); i <= Math.min(w - 1, x + tolerance); i++) {
          const id = hit[j * w + i], d = (i - x) ** 2 + (j - y) ** 2
          if (id && d < best) { found = id; best = d }
        }
      }
      return found
    }
  }
}

function frame(atoms) {
  const axes = ['x', 'y', 'z'].map(key => {
    let lo = Infinity, hi = -Infinity
    for (const a of atoms) { lo = Math.min(lo, a[key]); hi = Math.max(hi, a[key]) }
    return atoms.length ? { center: (lo + hi) / 2, size: hi - lo } : { center: 0, size: 0 }
  })
  const [x, y, z] = axes
  return { x: x.center, y: y.center, z: z.center, yaw: 0, pitch: 0, zoom: 1,
    width: x.size, height: y.size, depth: z.size, limit: atoms.length ? 100 : 62 }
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

// Use the same basis in both directions. New atoms lie in the plane through
// the drag origin parallel to the screen, even after a molecule was rotated.
function camera(view, width, height, ratio) {
  const c = Math.cos(view.yaw), s = Math.sin(view.yaw)
  const p = Math.cos(view.pitch), q = Math.sin(view.pitch)
  const spanX = Math.abs(c) * view.width + Math.abs(s) * view.depth
  const spanY = Math.abs(p) * view.height + Math.abs(q) *
    (Math.abs(s) * view.width + Math.abs(c) * view.depth)
  const scale = view.zoom * Math.min(view.limit * ratio,
    width * .9 / (spanX + .9), height * .86 / (spanY + .9))
  return {
    scale,
    project(atom) {
      const x = atom.x - view.x, y = atom.y - view.y, z = atom.z - view.z
      const depth = z * c - x * s
      return {
        atom, x: width / 2 + scale * (x * c + z * s),
        y: height / 2 - scale * (y * p - depth * q), z: scale * (y * q + depth * p),
        r: Math.max(2, scale * (atom.element === 'H' ? .224 : .335))
      }
    },
    unproject(point, z) {
      const x = point.x - width / 2, y = height / 2 - point.y
      const depth = z * p - y * q
      return {
        x: view.x + (x * c - depth * s) / scale,
        y: view.y + (y * p + z * q) / scale,
        z: view.z + (x * s + depth * c) / scale
      }
    }
  }
}

export async function mountBasic(el, { onPick, onChange, onError, externalSelection = false } = {}) {
  const doc = el.ownerDocument, win = doc.defaultView
  const canvas = doc.createElement('canvas')
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('当前设备无法创建三维画布')
  canvas.setAttribute('aria-label', '三维分子编辑器')
  canvas.tabIndex = 0
  Object.assign(canvas.style, { display: 'block', width: '100%', height: '100%',
    touchAction: 'none', background: 'radial-gradient(ellipse at 46% 39%, #ffffff, #f1f3f6)' })
  el.replaceChildren(canvas)
  let mol = { atoms: [], bonds: [] }, view = frame([]), element = 'C', tool = 'navigate'
  let selected, highlight = [], measured = [], reading = '', gesture, names = atomLabels(mol)
  let raster, lens, ratio, points, cssWidth, cssHeight
  const past = [], future = []

  function render() {
    if (!raster) return
    lens = camera(view, canvas.width, canvas.height, ratio)
    points = new Map(mol.atoms.map(a => [a.id, lens.project(a)]))
    raster.paint(points, mol.bonds, lens.scale)
    overlay()
  }
  // A selection or a pencil stroke only changes the annotation layer.
  function overlay() {
    if (!raster) return
    raster.present()
    const { width, height } = canvas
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
    if (tool === 'draw' && gesture?.moved) line(gesture.start, gesture.last)
    if (tool === 'measure') {
      for (let i = 1; i < measured.length; i++) line(points.get(measured[i-1]), points.get(measured[i]))
      label(reading || (measured.length ? '请选择第二个原子' : '依次点选 2 至 4 个原子'),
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
  function resize() {
    const w = el.clientWidth, h = el.clientHeight
    cssWidth = w
    cssHeight = h
    if (!w || !h) {
      raster = points = gesture = undefined
      return
    }
    ratio = Math.min(Math.max(2, win.devicePixelRatio), Math.sqrt(2400000 / (w * h)))
    const width = Math.round(w * ratio), height = Math.round(h * ratio)
    if (!raster || canvas.width !== width || canvas.height !== height) {
      canvas.width = width
      canvas.height = height
      raster = surface(ctx, width, height)
    }
    render()
  }
  function projectAtoms() {
    // Selection can start after a layout change but before ResizeObserver fires.
    if (cssWidth !== el.clientWidth || cssHeight !== el.clientHeight) resize()
    if (!points) return []
    const sx = cssWidth / canvas.width, sy = cssHeight / canvas.height
    return Array.from(points, ([id, p]) => ({
      id, x: p.x * sx, y: p.y * sy, z: -p.z / ratio, r: p.r / ratio
    }))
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
    mol = next
    names = atomLabels(mol)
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
    const index = raster.pick(point.x, point.y, 5 * ratio)
    return index > 0 ? mol.atoms[index - 1] : mol.bonds[-index - 1]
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
  canvas.addEventListener('pointerdown', e => {
    if (gesture || e.button !== 0 || !raster || (externalSelection && tool === 'select')) return
    const start = position(e)
    canvas.focus({ preventScroll: true })
    canvas.setPointerCapture(e.pointerId)
    gesture = { pointer: e.pointerId, target: hit(start), start, last: start }
  })
  canvas.addEventListener('pointermove', e => {
    if (gesture?.pointer !== e.pointerId) return
    const point = position(e), { start, last } = gesture
    if (!gesture.moved && Math.hypot(point.x - start.x, point.y - start.y) < 4 * ratio) return
    gesture.moved = true
    if (tool !== 'draw') {
      view.yaw += (point.x - last.x) * Math.PI / canvas.height
      view.pitch += (point.y - last.y) * Math.PI / canvas.height
    }
    gesture.last = point
    if (tool === 'draw') overlay()
    else render()
  })
  canvas.addEventListener('pointerup', e => {
    if (gesture?.pointer !== e.pointerId) return
    const current = gesture, end = position(e)
    gesture = undefined
    if (end.x < 0 || end.y < 0 || end.x >= canvas.width || end.y >= canvas.height) { overlay(); return }
    if (tool === 'draw') {
      let next
      try { next = draw(current, end) }
      catch (error) { onError?.(error.message) }
      if (next) commit(next)
      else overlay()
    } else if (!current.moved) select(current.target)
  })
  function cancel(e) {
    if (gesture?.pointer !== e.pointerId) return
    gesture = undefined
    overlay()
  }
  canvas.addEventListener('pointercancel', cancel)
  canvas.addEventListener('lostpointercapture', cancel)
  canvas.addEventListener('wheel', e => {
    e.preventDefault()
    view.zoom = clamp(view.zoom * Math.exp(-e.deltaY * .0015), .1, 8)
    render()
  }, { passive: false })
  canvas.addEventListener('keydown', e => {
    if (e.key === 'Escape') { clearSelection(); overlay() }
    if (!e.repeat && (e.key === 'Delete' || e.key === 'Backspace') && deleteSelection()) e.preventDefault()
  })

  return {
    setMolecule(value) {
      validateMol(value)
      if (JSON.stringify(mol) === JSON.stringify(value)) return
      if (!sameGeometry(mol.atoms, value.atoms)) view = frame(value.atoms)
      else if (value.atoms.length > mol.atoms.length && (!raster || value.atoms.some(outsideView))) {
        // A second independent fragment can start beyond a narrow viewport.
        view = { ...frame(value.atoms), yaw:view.yaw, pitch:view.pitch }
      }
      mol = structuredClone(value)
      names = atomLabels(mol)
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
      if (!['navigate', 'select', 'draw', 'measure'].includes(name)) {
        onError?.('无法识别该三维工具')
        return
      }
      if (tool !== name) clearSelection()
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
    reset() { view = frame(mol.atoms); render() },
    destroy() { observer.disconnect(); canvas.remove() }
  }
}
