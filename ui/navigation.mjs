import { createFeedback } from './navigation-feedback.mjs'

// View coordinates have +x to the right, +y up and +z towards the viewer.
// Project files use yaw/pitch and optional clockwise roll. During a gesture
// the orientation is a unit quaternion in the current screen axes.
export function cameraRotation({yaw=0,pitch=0,roll=0}) {
  const c=Math.cos(yaw),s=Math.sin(yaw), p=Math.cos(pitch),q=Math.sin(pitch)
  const a=Math.cos(roll),b=Math.sin(roll)
  return [a*c+b*q*s,b*p,a*s-b*q*c,
    -b*c+a*q*s,a*p,-b*s-a*q*c, -p*s,q,p*c]
}
function compose([a,b,c,d],[w,x,y,z]) {
  const v=[a*w-b*x-c*y-d*z, a*x+b*w+c*z-d*y, a*y-b*z+c*w+d*x, a*z+b*y-c*x+d*w]
  const len=Math.hypot(...v)
  return v.map(n=>n/len)
}
function orientation({yaw=0,pitch=0,roll=0}) {
  const s=Math.sin,c=Math.cos
  return compose([c(roll/2),0,0,-s(roll/2)],compose([c(pitch/2),s(pitch/2),0,0],[c(yaw/2),0,s(yaw/2),0]))
}
function turn(view,start,dx,dy,height) {
  const distance=Math.hypot(dx,dy)
  if (!distance) return start
  const half=distance*Math.PI/(2*height), k=Math.sin(half)/distance
  const result=compose([Math.cos(half),dy*k,dx*k,0],start)
  const [w,x,y,z]=result
  const m20=2*(x*z-w*y),m21=2*(y*z+w*x),m22=1-2*(x*x+y*y)
  const h=Math.hypot(m20,m22)
  view.pitch=Math.atan2(m21,h)
  view.yaw=h>1e-10 ? Math.atan2(-m20,m22) : Math.atan2(2*(x*z+w*y),1-2*(y*y+z*z))
  view.roll=h>1e-10 ? Math.atan2(2*(x*y-w*z),1-2*(x*x+z*z)) : 0
  return result
}
export function rotateCamera(view,dx,dy,height) {
  turn(view,orientation(view),dx,dy,height)
}

// Signed angle of one pointer segment about the projected pivot. Screen Y
// points down, so positive angles are clockwise, just like cameraRotation.
function rollDelta(x,y,dx,dy) {
  const radius2=18*18, cross=x*dy-y*dx
  if(cross===0) return 0
  // Along the line, s measures distance from the closest point to the
  // pivot and h is the signed perpendicular offset, both in CSS pixels.
  const length=Math.hypot(dx,dy), h=cross/length
  const start=(x*dx+y*dy)/length, end=start+length
  const angle=(a,b)=>Math.atan2(h*(b-a),a*b+h*h)
  if(h*h>=radius2) return angle(start,end)
  // Integrate h ds / max(s²+h², radius²). Only the inside of the circle
  // slows down, so splitting a straight drag into more events has no effect.
  const halfChord=Math.sqrt(radius2-h*h)
  const enter=Math.max(start,-halfChord), leave=Math.min(end,halfChord)
  if(enter>=leave) return angle(start,end)
  return angle(start,enter)+h*(leave-enter)/radius2+angle(leave,end)
}

// x,y are relative to the viewport midpoint, in CSS pixels. Magnification
// scales a projected offset linearly, including in perspective projection.
export function zoomAt(view,x,y,amount) {
  const zoom=Math.max(.1,Math.min(8,view.zoom*Math.exp(amount)))
  if (zoom===view.zoom) return false
  const k=zoom/view.zoom
  view.panX+=(1-k)*(x-view.panX)
  view.panY+=(1-k)*(y-view.panY)
  view.zoom=zoom
  return true
}

export function bindNavigation(canvas,{
  getView,enabled=()=>true,onChange,onEnd,onClick,surface=canvas,
  size=()=>canvas,toolEvent,accept=()=>true,beforeTurn
}) {
  const win=canvas.ownerDocument?.defaultView
  const events=new AbortController(), {signal}=events
  const marker=createFeedback(canvas)
  let drag,frame=null,timer,dirty=false
  function bounds() {
    const box=canvas.getBoundingClientRect(), el=size()
    return {left:box.left,top:box.top,width:box.width||el.clientWidth,height:box.height||el.clientHeight}
  }
  function flush() {
    if(frame!==null) win?.cancelAnimationFrame?.(frame)
    frame=null
    if(!dirty) return
    dirty=false
    onChange()
  }
  function request() {
    dirty=true
    if(!win?.requestAnimationFrame) return flush()
    if(frame===null) frame=win.requestAnimationFrame(()=>{frame=null;flush()})
  }
  function flash(kind,x,y) {
    clearTimeout(timer)
    marker.show(kind,x,y)
    timer=setTimeout(()=>marker.hide(),250)
  }
  function showPivot() {
    const view=getView(),box=bounds()
    if(view) flash('pivot',box.width/2+view.panX,box.height/2+view.panY)
  }
  function down(e) {
    if(drag || e.isPrimary===false || ![0,1,2].includes(e.button) || !accept(e)) return
    flush()
    if(!enabled(e)) return
    if(toolEvent?.('down',e)) return
    const view=getView(),box=bounds()
    if(!view || !box.height || !box.width) return
    const kind=e.button===2?'roll':e.button===1 || e.shiftKey?'pan':'orbit'
    const target=e.target?.setPointerCapture ? e.target : canvas
    e.preventDefault?.()
    target.focus?.({preventScroll:true})
    target.setPointerCapture?.(e.pointerId)
    clearTimeout(timer)
    marker.hide()
    drag={id:e.pointerId,kind,view,box,target,button:e.button,start:e,x:e.clientX,y:e.clientY,
      q:orientation(view),cursor:target.style?.cursor}
    if(target.style) target.style.cursor='grabbing'
  }
  function move(e) {
    if(!drag) return toolEvent?.('move',e)
    if(drag.id!==e.pointerId) return
    if(getView()!==drag.view || !enabled(e)) return cancel()
    const g=drag,{kind,view,box}=g
    const dx=e.clientX-g.x,dy=e.clientY-g.y
    if(!Number.isFinite(dx+dy) || (!dx && !dy)) return
    if(!g.moved && Math.hypot(dx,dy)<(kind==='orbit'?3:1)) return
    if(!g.moved && kind!=='pan') beforeTurn?.()
    g.moved=true
    if(kind==='pan') {view.panX+=dx;view.panY+=dy}
    else if(kind==='roll') {
      const x=g.x-box.left-box.width/2-view.panX
      const y=g.y-box.top-box.height/2-view.panY
      view.roll=(view.roll||0)+rollDelta(x,y,dx,dy)
    }
    else g.q=turn(view,g.q,dx,dy,box.height)
    g.x=e.clientX
    g.y=e.clientY
    marker.show(kind,box.width/2+view.panX,box.height/2+view.panY)
    request()
  }
  function finish(e,commit) {
    if(!drag) return toolEvent?.(commit?'up':'cancel',e)
    if(e && drag.id!==e.pointerId) return
    const g=drag
    if(commit && getView()===g.view && enabled(e)) move(e)
    if(drag!==g) return
    drag=null
    if(g.target.style) g.target.style.cursor=g.cursor||''
    if(g.target.hasPointerCapture?.(g.id)) g.target.releasePointerCapture(g.id)
    marker.hide()
    flush()
    if(commit && !g.moved && g.button===0 && g.kind==='orbit') onClick?.(e,g.start)
    if(g.moved) onEnd?.()
  }
  function cancel(){
    clearTimeout(timer)
    if(drag) finish(null,false)
    else {marker.hide();flush()}
  }
  function wheel(e) {
    if(e.defaultPrevented || !accept(e) || !enabled(e)) return
    e.preventDefault?.()
    if(drag || toolEvent?.('wheel',e)) return
    const box=bounds(),view=getView()
    if(!view || !box.height || !box.width || !Number.isFinite(e.deltaY)) return
    const x=Number.isFinite(e.clientX)?e.clientX-box.left:box.width/2+view.panX
    const y=Number.isFinite(e.clientY)?e.clientY-box.top:box.height/2+view.panY
    const delta=e.deltaY*(e.deltaMode===1?16:e.deltaMode===2?box.height:1)
    if(zoomAt(view,x-box.width/2,y-box.height/2,-delta*.0015)) {
      flash('zoom',x,y)
      request()
    }
  }
  const listen=(key,fn,options={})=>surface.addEventListener(key,fn,{signal,...options})
  listen('pointerdown',down)
  listen('pointermove',move)
  listen('pointerup',e=>finish(e,true))
  for(const type of ['lostpointercapture','pointercancel'])listen(type,e=>finish(e,false))
  listen('wheel',wheel,{passive:false})
  for(const type of ['contextmenu','auxclick'])listen(type,e=>{
    if(accept(e) && (e.button===1 || e.button===2)) e.preventDefault()
  })
  win?.addEventListener?.('blur',cancel,{signal})
  win?.addEventListener?.('keydown',e=>{if(e.key==='Escape' && drag) cancel()},{signal})
  return {flush,cancel,showPivot,get active(){return !!drag},destroy(){
    events.abort()
    dirty=false
    cancel()
    marker.destroy()
  }}
}
