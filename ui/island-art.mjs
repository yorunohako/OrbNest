// Art is local to the 24 × 34 window. The shell owns clipping, labels and dismissal.
export const artDefs = ''
const orange = '#ffb263'
const rx = 8.65, ry = 7.6, ball = 2.25
const pi = Math.PI, tau = 2 * pi, top = -pi / 2
const period = 840, speed = tau / period
const revolve = (angle, ms) => angle - speed * (ms % period)
const clamp = x => Math.min(1, Math.max(0, x))
const phase = (ms, start, length) => clamp((ms - start) / length)
const soft = x => (3 - 2 * x) * x * x
const mix = (a, b, t) => a + (b - a) * t
const fmt = x => Math.round(1000 * x) / 1000
const heat = t => `rgb(255,${Math.round(mix(178,135,t))},${Math.round(mix(99,117,t))})`
const group = (svg, a, transform = '') => a <= 0 || !svg ? '' :
  `<g opacity="${fmt(a)}"${transform ? ' transform="' + transform + '"' : ''}>${svg}</g>`
const dot = (x, y, r = ball, color = orange, a = 1) => r < .01 ? '' :
  `<circle cx="${fmt(x)}" cy="${fmt(y)}" r="${fmt(r)}" fill="${color}" opacity="${fmt(a)}"/>`
const line = (x, y, X, Y, color, width, a = 1) =>
  `<line x1="${fmt(x)}" y1="${fmt(y)}" x2="${fmt(X)}" y2="${fmt(Y)}" stroke="${color}" stroke-width="${width}" stroke-linecap="round" opacity="${fmt(a)}"/>`
const oval = (a, height = ry, color = '#f2f3f6', width = 1.15) =>
  `<ellipse rx="${rx}" ry="${fmt(height)}" fill="none" stroke="${color}" stroke-opacity="${fmt(a)}" stroke-width="${width}"/>`

// OrbNest Motion Lab defaults, in milliseconds. Keep the shell's entry and exit
// in the clock so that the ball starts to move just as the island opens.
const tracks = {
  orbit: [210,480,250,700,160],
  blocked: [210,520,290,850,160],
  flight: [180,280,730,160],
  arrow: [170,245,125,580,150],
  minus: [190,300,1100,170],
  undo: [240,380,120,340,900,160],
  redo: [180,90,120,150,900,160],
  cancel: [180,350,120,150,95,260,190,640,160],
  erase: [200,430,370,300,220,160],
  notice: [180,1060,160]
}
const total = stages => stages.reduce((sum, n) => sum + n, 0)
const isEdit = kind => kind === 'minus' || kind === 'undo' || kind === 'redo'
function scene(kind, state) {
  if (state === 'blocked') return 'blocked'
  if (state === 'failure') return 'orbit'
  if (kind === 'import' || kind === 'export') return 'flight'
  if (kind === 'up' || kind === 'down') return 'arrow'
  if (isEdit(kind)) return kind
  if (state === 'info' || kind === 'cancel' && state === 'pending') return 'notice'
  if (kind === 'save' || kind === 'saveAs' || kind === 'submit' || kind === 'result') return 'orbit'
  if (kind === 'erase' || kind === 'cancel') return kind
  return 'notice'
}
export function usesLiveOrbit(kind, state) {
  const track = scene(kind, state)
  return track === 'notice' || track === 'orbit' && state === 'pending'
}
function entry(track, opts) {
  if (opts.edit) return 0
  if (opts.drop != null) return 132
  return tracks[track][0]
}
function resultTime(track, opts) {
  const start = entry(track, opts)
  if (track === 'cancel') return start + total(tracks.cancel.slice(1,7))
  if (track === 'flight') return start + tracks.flight[1]
  if (track === 'orbit' || track === 'blocked') return start + (opts.span ?? tracks[track][1])
  return 0
}
export function duration(kind, state, opts = {}) {
  const track = scene(kind, state)
  const stages = tracks[track]
  if (opts.edit && isEdit(track)) {
    const {q, extension} = opts.edit
    const remaining = track === 'undo' ? editTime(track,1) - editTime(track,q) :
      editTime(track,q) + tracks.minus[1] - extension
    return remaining + stages.at(-2) + stages.at(-1)
  }
  if (track === 'orbit' || track === 'blocked') {
    return resultTime(track, opts) + total(stages.slice(2)) - (opts.offset ?? 0)
  }
  return total(stages) - (opts.offset ?? 0)
}
export function captionAt(kind, state, ms, opts = {}) {
  if (state === 'pending') return 'pending'
  return !opts.reduced && ms + (opts.offset ?? 0) < resultTime(scene(kind,state), opts) ? 'pending' : 'result'
}

// A continuation starts at local time zero. Only retain coordinates on the
// original curves, never the old SVG or a chain of earlier notifications.
export function continueArt(kind, state, previous) {
  if (!previous) return {}
  const {kind: oldKind, state: oldState, ms, opts = {}} = previous
  const old = scene(oldKind, oldState), track = scene(kind, state)
  const t = Math.max(ms, 0) + (opts.offset ?? 0)
  if (isEdit(old) && isEdit(track)) return {edit: editPoint(old, t, opts)}
  if (oldKind !== kind) return {}
  if (oldState !== 'pending' && oldState !== 'failure') return {}
  const release = resultTime(old, opts)
  if (old !== 'orbit') return old === track ? {offset:Math.min(t, release)} : {}
  if (track !== 'orbit' && track !== 'blocked') return {}
  if (oldState === 'failure' && t >= release) return {drop:phase(t,release,tracks.orbit[2])}
  const start = entry(old,opts)
  const {angle,ring} = orbitPose(old,oldState,t,opts)
  const next = {offset:Math.min(t,start), drop:opts.drop, from:angle, ring}
  if (state === 'pending') return next

  // Keep the initial timing on an early reply. Late replies join the next
  // matching point on the ellipse, in the direction the ball is travelling.
  const blocked = track === 'blocked'
  const target = blocked ? pi / 2 : state === 'failure' ? top : -pi
  const full = tracks[track][1]
  next.arc = ((angle - target) % tau + tau) % tau
  next.span = Math.max(full - Math.max(0,t-start), blocked ? 290 : 175, Math.round(full * next.arc / tau))
  // The two cubic control points must stay in order. If the target is
  // already under the ball, take one turn instead of reversing direction.
  if (next.arc < speed * next.span * (blocked ? 2 : 1) / 3) {
    next.arc += tau
    next.span = full
  }
  return next
}

function check(u) {
  const v = 1 - (1 - clamp(u / .365)) ** 1.34
  const w = 1 - (1 - phase(u, .365, .635)) ** 1.45
  const x = mix(-rx, -2.6, v), y = 5.6 * v
  const X = mix(x, 8.7, w), Y = mix(y, -6, w)
  return line(-rx,0,x,y,orange,2.35) + (w ? line(x,y,X,Y,orange,2.35) : '') +
    dot(X,Y,ball - 1.07 * soft(u))
}

function fall(u, retry = 0) {
  // Elapsed fraction squared gives zero release velocity under constant gravity.
  const y = mix(-ry, 7.4, u * u * (1 - retry))
  const hot = soft(u) * (1 - retry), color = heat(hot)
  return (retry ? oval(.61 * retry) : '') +
    line(0,-ry,0,Math.min(y,1.1),color,2.45,soft(clamp(u * 4)) * (1 - retry)) +
    dot(0,y,ball - .42 * hot,color)
}

function rebound(ms) {
  // Impact is on the near edge of the stroke at 64.7 px/s. Reflect at
  // 63.2 px/s, then slow to rest over 7.5 px (6 px in the smaller island).
  const wall = 10.5, width = 2, contact = wall - width / 2 - ball
  const hit = 112, u = phase(ms, hit, tracks.blocked[2] - hit)
  const x = ms < hit ? contact * ms / hit : contact - 7.5 * u * (3 - u * u) / 2
  return line(wall,-8,wall,8,orange,width,soft(clamp(ms / 75))) + dot(x,0)
}

function brake(u) {
  const ramp = .24
  const distance = u < 1 - ramp ? u : 1 - ramp / 2 - (1 - u) ** 2 / (2 * ramp)
  return distance / (1 - ramp / 2)
}

function orbitPose(track, state, t, opts) {
  const elapsed = Math.max(0,t-entry(track,opts)), blocked = track === 'blocked'
  const arc = opts.drop != null ? tau : .6 * tau
  const u = state === 'pending' ? 0 : clamp(elapsed / (opts.span ?? tracks[track][1]))
  let angle
  if (state === 'pending') {
    angle = revolve(opts.from ?? top + arc,elapsed)
  } else if (opts.from != null) {
    // Match the live angular speed at the join. Stop at the check or fall,
    // but keep horizontal velocity going into the rebound.
    angle = opts.from - opts.arc * soft(u) - speed * opts.span * u * (1-u) * (1-u-(blocked ? u : 0))
  } else if (blocked) {
    angle = pi / 2 + speed * tracks.blocked[1] * (1-u)
  } else if (state === 'success') {
    angle = -pi + (opts.drop != null ? pi / 2 : arc) * (1 - brake(u))
  } else {
    angle = top + arc * (1 - brake(u))
  }
  const ring = mix(opts.ring ?? 1,1,soft(clamp(elapsed / 100))) * (1 - soft(phase(u,.85,.15)))
  return {angle,ring,flatten:blocked ? 1 - soft(phase(u,.76,.24)) : 1}
}

function orbit(track, state, t, opts) {
  const start = entry(track, opts), stop = resultTime(track, opts)
  const blocked = track === 'blocked', retry = opts.drop != null
  if (t < start && retry) return fall(opts.drop, soft(t / start))
  if (t >= stop && state !== 'pending') {
    const u = phase(t, stop, tracks[track][2])
    if (blocked) return rebound(t - stop)
    return state === 'failure' ? fall(u) : check(u)
  }
  const enter = clamp(t / start), show = soft(phase(enter, .43, .55))
  const {angle,ring,flatten} = orbitPose(track,state,t,opts)
  return oval(.61 * show * ring) +
    dot(rx * Math.cos(angle) * show, ry * Math.sin(angle) * show * flatten, ball, orange, soft(clamp(enter * 6)))
}

function flight(up, u) {
  // Reversing time preserves the same gravity, including nonzero edge speeds.
  const r = 2.6, span = 34 + 2 * r, t = up ? 1 - u : u
  return dot(0, span * (t + t * t - 1) / 2, r)
}

// Undo and redo share a shape coordinate, not a clock. Map the current point
// back to time on the new track when the user reverses a stroke.
const undoSegments = tracks.undo.slice(1,4)
const redoSegments = tracks.redo.slice(1,4).reverse()
function editTime(track, q) {
  const [shrink,rotate,close] = track === 'undo' ? undoSegments : redoSegments
  return shrink * clamp(q / .5) + rotate * phase(q,.5,.3) + close * phase(q,.8,.2)
}
function editProgress(track, time) {
  const [shrink,rotate,close] = track === 'undo' ? undoSegments : redoSegments
  return .5 * clamp(time / shrink) + .3 * phase(time,shrink,rotate) + .2 * phase(time,shrink + rotate,close)
}
function editPoint(track, ms, opts) {
  const start = entry(track, opts), t = Math.max(0, ms - start)
  if (opts.edit && !t) return opts.edit
  const full = tracks.minus[1]
  const from = opts.edit ?? {extension:track === 'minus' ? 0 : full, q:track === 'redo' ? 1 : 0}
  const undo = track === 'undo'
  const elapsed = editTime(track, from.q)
  const q = editProgress(track,elapsed + (undo ? t : -t))
  const extension = Math.min(full, from.extension + (undo ? 0 : Math.max(0,t - elapsed)))
  const a = opts.edit ? mix(from.a,1,soft(clamp(t / 100))) : soft(phase(ms / start,.43,.55))
  return {q,extension,a}
}
function editArt({q,extension,a}) {
  const extent = soft(extension / tracks.minus[1])
  const angle = pi / 2 * soft(phase(q,.5,.3))
  const span = q < .5 ? mix(10.3,6.8,q / .5) : q < .8 ? mix(6.8,4.6,(q - .5) / .3) : 4.6 * clamp((1 - q) / .2)
  const x = span * extent * Math.cos(angle), y = -span * extent * Math.sin(angle)
  const color = heat((1 - soft(clamp(q / .72))) * extent)
  // A zero-length round-capped line would itself paint a dot. Taper the
  // stroke near zero so every visible frame retains an elongated silhouette.
  const half=span*extent
  const weight=Math.min(2.35,half*.78)
  return group(line(-x,-y,x,y,color,weight,soft(clamp(half/1.8))),a)
}

function cancel(ms) {
  const p = i => phase(ms, total(tracks.cancel.slice(0,i)), tracks.cancel[i])
  if (ms < tracks.cancel[0]) {
    const show = soft(phase(p(0),.43,.55))
    return oval(.61 * show) + dot(0,-ry * show,ball,orange,soft(clamp(p(0) * 6)))
  }
  const u = p(1), angle = top + 1.5 * pi * u * (2 - u)
  const h = clamp(1 - .91 * soft(p(2)) + .91 * soft(p(3)) - soft(p(5)))
  const w = 1 - soft(p(6)), color = '#ebedf1'
  const shell = h > .035 ? oval(.69, h * ry, color, 1.4) :
    line(-rx*w,0,rx*w,0,color,1.46,.69 * (1 - soft(phase(p(6),.9,.1))))
  return shell + dot(rx * Math.cos(angle) * w, ry * Math.sin(angle) * h, ball * (1 - soft(p(5))))
}

export function eraseAt(ms, opts = {}) {
  if (opts.reduced) return {progress:1, opacity:1}
  const [start,wait,draw,hold,fade] = tracks.erase
  return {progress:soft(phase(ms,start + wait,draw)), opacity:1 - soft(phase(ms,start + wait + draw + hold,fade))}
}

export function drawArt(kind, state, ms, opts = {}) {
  const track = scene(kind,state)
  const t = opts.reduced ? total(tracks[track]) : Math.max(0,ms) + (opts.offset ?? 0)
  let svg
  if (track === 'orbit' || track === 'blocked') svg = orbit(track,state,t,opts)
  else if (track === 'flight') svg = flight(kind === 'export',phase(t,tracks.flight[0],tracks.flight[1]))
  else if (isEdit(track)) svg = editArt(editPoint(track,t,opts))
  else if (track === 'cancel') svg = cancel(t)
  else if (track === 'notice') {
    const angle = revolve(-pi / 4,opts.reduced ? 0 : t)
    svg = oval(.61) + dot(rx * Math.cos(angle),ry * Math.sin(angle))
  }
  else return '' // The arrow and the strike through the actual label live in the shell.

  const close = opts.reduced ? 0 : clamp(opts.close ?? 0)
  if (!close) return svg
  if (track !== 'orbit' || state !== 'success') return group(svg,1 - soft(clamp(close / .6)))
  const v = soft(clamp(close * 2)), drift = v * (1 - soft(phase(close,.48,.40)))
  return group(svg,1 - v,`translate(${fmt(8.7*v)} ${fmt(-6*v)}) scale(${fmt(1-v)})`) +
    dot(8.7 * drift,-6 * drift,2 * soft(clamp(close / .45)),orange,1 - soft(phase(close,.6,.4)))
}
