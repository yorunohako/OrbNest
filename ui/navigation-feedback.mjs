// Keep navigation cues outside both the render target and the exported image.
const cross = 'M-9 0H-3.75M3.75 0H9M0-9V-3.75M0 3.75V9'
const marks = {
  orbit: cross,
  pivot: cross,
  roll: cross + 'M-10-9a13.5 13.5 0 0 1 20 0l-4-.6M10 9a13.5 13.5 0 0 1-20 0l4 .6',
  zoom: 'M-12 0h3M9 0h3M0-12v3M0 9v3'
}

export function createFeedback(canvas) {
  const doc = canvas?.ownerDocument
  if (!doc?.createElementNS || !canvas.getBoundingClientRect) {
    return { show() {}, hide() {}, destroy() {} }
  }
  const svg = name => doc.createElementNS('http://www.w3.org/2000/svg', name)
  const layer = svg('svg'), marker = svg('g')
  layer.setAttribute('data-navigation-cue','')
  layer.setAttribute('aria-hidden', 'true')
  layer.setAttribute('focusable', 'false')
  Object.assign(layer.style, {
    position:'absolute', pointerEvents:'none', userSelect:'none', overflow:'hidden',
    zIndex:'1', opacity:'0', fill:'none', strokeLinecap:'round', strokeLinejoin:'round'
  })
  layer.append(marker)
  // A transparent centre leaves the atom or bond visible. A light rim and
  // a second darker edge keep the reticle legible over both C and H.
  const face=svg('g')
  marker.append(face)
  const rim=svg('g')
  face.append(rim)
  for(const [radius,width,color] of [[11.9,.8,'#12243b38'],[11,1,'#ffffffed'],[7.5,6,'#e9f3ff70']]) {
    const circle=svg('circle')
    circle.setAttribute('r',String(radius))
    circle.setAttribute('stroke-width',String(width))
    circle.setAttribute('stroke',color)
    rim.append(circle)
  }
  const strokes = ['#fffffff5', '#164e94'].map((color,i) => {
    const path = svg('path')
    path.setAttribute('stroke', color)
    path.setAttribute('stroke-width', i ? '1.5' : '3.25')
    face.append(path)
    return path
  })
  const reduced = doc.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)')
  let active, disposed = false, entrance
  function hide() {
    if (!active) return
    active = null
    layer.style.transition = reduced?.matches ? 'none' : 'opacity 150ms ease-out'
    layer.style.opacity = '0'
  }
  function show(kind,x,y) {
    if (disposed) return
    const parent = canvas.parentElement
    if (!parent || !Object.hasOwn(marks,kind) || !Number.isFinite(x) || !Number.isFinite(y)) {
      hide()
      return
    }
    // Some views bind before attaching the canvas. The sibling shares its
    // offset parent even in a scrolled pane. Only measure on gesture start.
    if (!active || layer.parentElement !== parent) {
      const {offsetLeft,offsetTop,clientWidth,clientHeight} = canvas
      Object.assign(layer.style, {
        left:offsetLeft+'px', top:offsetTop+'px', width:clientWidth+'px', height:clientHeight+'px',
        transition:'none', opacity:'1'
      })
      if (layer.parentElement !== parent) parent.append(layer)
      entrance?.cancel()
      if (!reduced?.matches) entrance=face.animate?.([
        {opacity:.55,transform:'scale(.84)'},{opacity:1,transform:'scale(1)'}
      ],{duration:110,easing:'cubic-bezier(.2,.75,.25,1)'})
    }
    if (active !== kind) {
      rim.setAttribute('visibility',kind==='orbit'||kind==='pivot'?'visible':'hidden')
      layer.setAttribute('data-navigation-cue',kind)
      for (const stroke of strokes) stroke.setAttribute('d', marks[kind])
      active = kind
    }
    marker.setAttribute('transform', 'translate('+x+' '+y+')')
  }
  return {show, hide, destroy() { disposed = true; active = null; entrance?.cancel(); layer.remove() }}
}
