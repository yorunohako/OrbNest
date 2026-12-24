// The controller owns the outer 160 × 34 reveal and the newest message.
// Keep gradients in a common coordinate space so the light stays put on split.
export const shellDefs = `
<linearGradient id="islandCoal" gradientUnits="userSpaceOnUse" x1="0" x2="0" y1="0" y2="34">
  <stop stop-color="#28292c"/><stop offset=".56" stop-color="#161719"/><stop offset="1" stop-color="#101113"/>
</linearGradient>
<linearGradient id="islandRim" x2="0" y2="1">
  <stop stop-color="#fff" stop-opacity=".22"/><stop offset=".6" stop-color="#fff" stop-opacity=".055"/>
  <stop offset="1" stop-color="#fff" stop-opacity=".11"/>
</linearGradient>
<linearGradient id="islandSeam" x2="0" y2="1">
  <stop stop-color="#fff" stop-opacity=".35"/><stop offset=".62" stop-color="#eef0f7" stop-opacity=".17"/>
  <stop offset="1" stop-color="#fff" stop-opacity=".09"/>
</linearGradient>
<clipPath id="islandOrb"><circle r="16.8"/></clipPath>`

const distance = 38
const fmt = x => Math.round(x * 1000) / 1000
const skin = 'fill="url(#islandCoal)" stroke="url(#islandRim)" stroke-width=".75"'
const single = `<rect width="160" height="34" rx="17" ${skin}/>`

// Closed form of a critically damped spring. Advance to the event timestamp
// before assigning a new target, including when a frame is skipped.
const spring = (x = 0) => ({x, v:0, goal:x})
function move(s, elapsed, goal, reduced, k = .044) {
  const e = Math.exp(-k * elapsed)
  const delta = s.x - s.goal, b = s.v + k * delta
  s.x = s.goal + (delta + b * elapsed) * e
  s.v = (s.v - k * b * elapsed) * e
  s.goal = goal
  if (reduced || Math.abs(goal - s.x) < .01 && Math.abs(s.v) < .0005) {
    s.x = goal
    s.v = 0
    return true
  }
  return false
}

function outline(depth, gap) {
  if (gap < .01) return single
  const a = 17 + depth, b = a + gap
  // Two elliptical shoulders stretch by 1px just before release. A tangent
  // concave arc joins them until the neck closes, then both shoulders relax.
  const lobe = r => `A${fmt(r)} 17 0 0 1`
  const cap = lobe(17)
  const start = `M17 0 H${fmt(a)}`, end = `H17 ${cap} 17 0 Z`
  const right = `H143 ${cap} 143 34 H${fmt(b)}`
  let path
  if (gap >= 36) {
    const edge = lobe(17 + (distance - gap) / 2)
    path = `${start} ${edge} ${fmt(a)} 34 ${end} M${fmt(b)} 0 ${right} ${edge} ${fmt(b)} 0 Z`
  } else {
    const u = gap / 36, h = Math.sqrt(1 - u ** 3)
    const radius = (1 - u) * (1 + h) / (2 * u)
    const dx = 18 * u / (1 + radius), dy = 17 * (1 - h) / (1 + radius)
    const shoulder = lobe(18)
    const neck = `A${fmt(18 * radius)} ${fmt(17 * radius)} 0 0 0`
    const top = `${shoulder} ${fmt(a+dx)} ${fmt(dy)} ${neck} ${fmt(b-dx)} ${fmt(dy)} ${shoulder} ${fmt(b)} 0`
    const bottom = `${shoulder} ${fmt(b-dx)} ${fmt(34-dy)} ${neck} ${fmt(a+dx)} ${fmt(34-dy)} ${shoulder} ${fmt(a)} 34`
    path = `${start} ${top} ${right} ${bottom} ${end}`
  }
  return `<path d="${path}" ${skin}/>`
}

export function createShell() {
  const layers = new Map()
  let split = spring(), depth = spring(), last
  let front, outgoing, lift = spring()

  function frame(items, now, reduced = false) {
    const elapsed = Math.max(0, now - (last ?? now))
    last = now
    if (!items.length) {
      layers.clear()
      split = spring()
      depth = spring()
      front = outgoing = undefined
      lift = spring()
      return {svg:single, left:0, settled:true}
    }

    const newest = items.at(-1), old = items.slice(0, -1)
    const step = newest.action ? 3 : 6
    const width = Math.max(0, old.length - 1) * step
    let settled = move(split, elapsed, Number(old.length > 0), reduced, .03)
    settled = move(depth, elapsed, width, reduced) && settled

    // Retain identities while older events expire out of order. New crescents
    // emerge underneath their predecessor, never from across the white gap.
    let previous
    for (const [index, item] of old.entries()) {
      if (!layers.has(item.id)) {
        const first = index === 0 && !layers.size
        layers.set(item.id, {x:previous ? {...previous.x} : spring(), opacity:spring(Number(first))})
      }
      previous = layers.get(item.id)
    }
    for (const [id, layer] of layers) {
      const index = old.findIndex(item => item.id === id)
      const offset = index < 0 ? Math.min(width, layer.x.goal) : index * step
      settled = move(layer.x, elapsed, offset, reduced) && settled
      settled = move(layer.opacity, elapsed, Number(index >= 0), reduced) && settled
      if (index < 0 && !layer.opacity.x) layers.delete(id)
    }

    // Slow down near contact in both directions, even on re-entry.
    const gap = distance * split.x ** 2 * (3 - 2 * split.x)
    const left = fmt(depth.x + gap)
    let svg = outline(depth.x, gap)
    for (const layer of [...layers.values()].sort((a,b) => b.x.x - a.x.x)) {
      const x = fmt(17 + Math.min(layer.x.x, depth.x))
      const rim = fmt(layer.opacity.x * Math.min(1, (17 + depth.x - x) / 3))
      if (rim > 0) {
        svg += `<circle cx="${x}" cy="17" r="16.6" opacity="${rim}" fill="url(#islandCoal)" stroke="url(#islandSeam)" stroke-width=".8"/>`
      }
    }

    // One shared vertical track keeps successive icons exactly one slot apart.
    // In a burst, replace the incoming slot while it is still below halfway.
    move(lift, elapsed, 0, reduced)
    if (!lift.x) outgoing = undefined
    if (!reduced && old[0]?.id !== front?.id) {
      if (outgoing && outgoing.id === old[0]?.id) {
        lift.x -= 24
        outgoing = undefined
      } else if (front && lift.x < 12) {
        outgoing = front
        lift.x += 24
      }
    }
    front = old[0]
    function face(item, y) {
      if (!item?.icon || item.id === newest.id || Math.abs(y) >= 24) return ''
      const shift = fmt(5 * (1 - gap / distance))
      return `<g transform="translate(17 17)" clip-path="url(#islandOrb)" opacity="${fmt(1-Math.abs(y)/24)}">` +
        `<g transform="translate(${shift} ${fmt(y)})">${item.icon}</g></g>`
    }
    svg += face(outgoing, lift.x - 24) + face(front, lift.x)
    return {svg, left, settled:settled && lift.x === 0}
  }
  return {frame}
}
