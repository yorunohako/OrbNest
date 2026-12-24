import {createShell,shellDefs} from './island-shell.mjs'
import {createArrow,arrowDefs} from './island-arrow.mjs'
import {drawArt,continueArt,artDefs,captionAt,duration,eraseAt,usesLiveOrbit} from './island-art.mjs'

const clamp = n => Math.max(0,Math.min(1,n))
const soft = n => clamp(n)**2*(3-2*clamp(n))
const opening={undo:240,save:210,saveAs:210,submit:210,result:210,up:170,down:170,minus:190,erase:200}
const ease = n => 1-(1-clamp(n))**3
const isMove = k => k === 'up' || k === 'down'
const isError = e => e.state === 'failure' || e.state === 'blocked'
const waitLabel = {save:'正在保存',saveAs:'正在另存',submit:'正在提交',cancel:'正在取消'}
const alive = e => !e.valid || e.valid()
const high = e => e.state === 'pending' || isError(e)

// Events describe receipts, never operations to be performed by the timer.
// Stable keys join stages of one operation. A new token invalidates held clicks.
export function createFeed() {
  const entries = []
  let serial = 0
  function push(event,now) {
    let {kind='notice',state='info',detail='',text='',key}=event
    if (!text) text = detail || waitLabel[kind] || '操作提示'
    const old = key != null ? entries.find(e=>e.key===key) : undefined
    if (kind === 'notice' && state==='info' && entries.some(e=>isError(e) && now-e.at<500 && e.detail.includes(text))) return
    if (old) entries.splice(entries.indexOf(old),1)
    let ms = 0, arrow, steps = 0, changedDirection = false
    const id = old?.id ?? ++serial
    if (isMove(kind)) {
      arrow = old?.arrow
      if (arrow) arrow.aim(kind==='down',now)
      else arrow = createArrow(kind==='down',now)
      steps = (old?.steps || 0)+(event.count || 1)
      changedDirection = old?.changedDirection || !!old && old.kind !== kind
      text = changedDirection && event.position ? '移至第 '+event.position+' 位' :
        (kind==='down'?'下移':'上移')+' '+steps+' 步'
    }
    // A fast cancellation receipt may arrive before the eyelid closes.
    if (kind==='cancel' && state==='info' && old?.kind==='cancel' && old.state==='success') {
      state='success'
      ms=Math.min(now-old.at,1350)
    }
    const opts = continueArt(kind,state,old && {...old,ms:now-old.at})
    const length = duration(kind,state,opts)
    const e = {...event,kind,state,text,detail:String(detail),key,id,at:now-ms,token:++serial,opts,length,steps,arrow,changedDirection}
    e.until = high(e) ? Infinity : e.at + length
    entries.push(e)
    // Keep actionable errors in details. Ordinary overflow has no deferred replay.
    const transient=entries.filter(item=>!high(item) && !item.action)
    if (transient.length>6) entries.splice(entries.indexOf(transient[0]),1)
    return e
  }
  function drop(test) {
    for (let i=entries.length-1;i>=0;i--) if(test(entries[i])) entries.splice(i,1)
  }
  function visible() {
    if(entries.length<=6) return entries
    const list=entries.slice(-6)
    const error=entries.find(isError)
    if(error && !list.includes(error)) list[0]=error
    return list
  }
  function update(key,event) {
    const index=entries.findIndex(e=>e.key===key)
    if(index<0) return false
    // Keep the original expiry and position. A held button still refers to
    // the old set of job IDs and must not act on a reduced group.
    const {text,caption,detail,count,action,run}=event
    entries[index]={...entries[index],text,caption,detail:detail||'',count,action,run,token:++serial}
    return true
  }
  return {entries,push,drop,visible,update}
}

// Keep old actions identifiable even after the moving glyph has left its window.
function badge(e,now,animated) {
  const fixed={minus:'M-8 0H8',redo:'M-8 0H8',import:'M0 -7V7 M-5 2L0 7 5 2',export:'M0 7V-7 M-5 -2L0 -7 5 -2',
    undo:'M-7 0H7 M0 -7V7',cancel:'M-7 0H7',erase:'M-7 -3H7 M-4 -3L-3 6H3L4 -3 M-2 -6H2'}
  if(isError(e)) return drawArt(e.kind,e.state,now-e.at,{...e.opts,reduced:true})
  if(fixed[e.kind]) return '<path stroke="'+(['minus','redo'].includes(e.kind)?'#ff8775':'#ffb36d')+'" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round" d="'+fixed[e.kind]+'"/>'
  return animated || drawArt('notice','info',500)
}

// Slow in and out at the ends, with a steady reading speed in between.
const ramp = .12, scrollSpeed = 72 // CSS pixels per second while reading
function slide(t) {
  const edge = Math.min(t,1-t)
  if (edge >= ramp) return (t-ramp/2)/(1-ramp)
  const d = edge*edge/(2*ramp*(1-ramp))
  return t<.5 ? d : 1-d
}

function captionView($) {
  const group=$('islandText'), label=$('islandCaption'), clip=$('islandTextClip')
  const head=$('islandHeadMark'), tail=$('islandTailMark'), fade=$('islandTextFade')
  let current
  function font(px) {
    group.setAttribute('font-size',px)
    for(const node of [label,head,tail]) node.setAttribute('y',17+px*.36)
  }
  // Place the ellipses against whole glyphs, including when a CJK caption
  // contains Latin identifiers, units or punctuation of different widths.
  function fitEnd(room, fromEnd) {
    const count=label.getNumberOfChars()
    let start=0, end=count
    const span=n=>label.getSubStringLength(fromEnd?count-n:0,n)
    while(start<end) {
      const mid=Math.ceil((start+end)/2)
      if(span(mid)<=room) start=mid
      else end=mid-1
    }
    return start ? span(start) : 0
  }
  function draw(event,text,min,max,now,reduce,centered,erase) {
    const room=max-min
    if(current?.token!==event.token || current.text!==text) {
      if(current && !reduce && current.text!==text) {
        group.getAnimations().forEach(a=>a.cancel())
        group.animate([{opacity:0,transform:'translateY(3px)'},{transform:'none'}],{duration:120,easing:'ease-out'})
      }
      label.textContent=text
      font(13.4)
      current={token:event.token,text,normal:label.getComputedTextLength(),lead:0,trail:0}
    }
    const c=current
    if(c.room!==room) {
      c.room=room
      const small=c.normal>room
      if(c.small!==small) {
        c.small=small
        font(small ? 11.2 : 13.4)
        c.width=label.getComputedTextLength()
        c.dot=tail.getComputedTextLength()
      }
      if(c.width>room) {
        const available=room-c.dot-1
        c.lead=(available-fitEnd(available,false))/2
        c.trail=(available-fitEnd(available,true))/2
      }
    }
    const overflow=c.width>room
    let x=centered ? Math.max(min,Math.min(80-c.width/2,max-c.width)) : (min+max-c.width)/2
    let before=0, after=0, moving=false
    if(overflow) {
      const distance=c.width-room+c.lead+c.trail
      // A reading window belongs to this receipt. Stack changes, hover and
      // returning to an older message must never restart or prolong it forever.
      if(!event.reading || event.reading.token!==event.token || event.reading.text!==text) {
        const start=now+900
        const travel=Math.max(600,Math.ceil(distance/scrollSpeed*1000/(1-ramp)))
        event.reading={token:event.token,text,start,travel}
        event.until=Math.max(event.until,start+travel+850+160)
      }
      const {start,travel}=event.reading
      const t=reduce ? 0 : clamp((now-start)/travel)
      moving=!reduce && t<1
      const u=slide(t)
      x=min+c.lead-u*distance
      before=soft((t-.85)/.15)
      after=1-soft(t/.15)
      head.setAttribute('x',min+c.trail)
      tail.setAttribute('x',max-c.lead-c.dot)
    }
    const a=min+before*(c.dot+c.trail+1), b=max-after*(c.dot+c.lead+1)
    clip.setAttribute('x',a)
    clip.setAttribute('width',b-a)
    label.setAttribute('x',x)
    head.setAttribute('opacity',before)
    tail.setAttribute('opacity',after)
    if(overflow && before<1 && after<1) {
      fade.setAttribute('x1',a)
      fade.setAttribute('x2',b)
      label.setAttribute('fill','url(#islandTextFade)')
    } else label.removeAttribute('fill')
    return {moving,width:Math.min(c.width,room),center:erase ? (min+max)/2 : x+c.width/2}
  }
  return {draw,reset(){current=undefined}}
}

function attach(root) {
  const $=id=>document.getElementById(id)
  const body=$('islandBody'), active=$('islandActive'), button=$('islandAction'), details=$('islandDetails')
  const list=$('islandList'), label=$('islandText'), icon=$('islandIcon'), surface=$('islandShell'), strike=$('islandStrike')
  const captions=captionView($)
  const toast=$('toast')
  const media=matchMedia('(prefers-reduced-motion: reduce)')
  const feed=createFeed(), entries=feed.entries
  let shell=createShell(), frame=0, wake=0, opened=0, epoch=0
  let holdAt=0, armed=null, spaceToken=null, enterMs=0, iconCode='', shellCode='', spoken=0
  $('islandDefs').innerHTML = shellDefs+arrowDefs+artDefs+'<clipPath id="orbClip"><rect x="-13" y="-17" width="26" height="34"/></clipPath>'
  icon.setAttribute('clip-path','url(#orbClip)')
  const entryMask=document.createElementNS('http://www.w3.org/2000/svg','clipPath')
  entryMask.id='islandWindow'
  const edge=document.createElementNS(entryMask.namespaceURI,'rect')
  entryMask.append(edge)
  $('islandDefs').append(entryMask)
  surface.setAttribute('clip-path','url(#islandWindow)')

  function schedule() {
    clearTimeout(wake)
    if(!frame) frame=requestAnimationFrame(paint)
  }
  function pauseExpiry() {
    if(!holdAt && !active.hidden) holdAt=performance.now()
  }
  function resumeExpiry() {
    if(!holdAt || !details.hidden || root.matches(':hover') || root.querySelector(':focus-visible')) return
    const now=performance.now()
    for(const e of entries) e.until+=now-Math.max(e.at,holdAt)
    holdAt=0
    schedule()
  }
  function closeDetails(focus=false) {
    if(details.hidden) return
    details.hidden=true
    body.setAttribute('aria-expanded','false')
    if(focus && !active.hidden) body.focus({preventScroll:true})
    resumeExpiry()
  }
  function dismiss(event) {
    feed.drop(e=>e===event)
    if(entries.length && !details.hidden) renderDetails()
    schedule()
  }
  async function run(e) {
    if(!entries.includes(e) || !alive(e) || root.closest('[inert]') || document.querySelector('dialog[open]')) return
    closeDetails()
    if(!e.run) return dismiss(e)
    if(e.busy) return
    e.busy=true
    try { await e.run() }
    catch(err) { push({kind:'notice',state:'failure',text:'操作失败',detail:String(err.message||err)}) }
    finally {e.busy=false}
  }
  function renderDetails() {
    const nodes=[]
    for(const e of [...entries].reverse()) {
      const row=document.createElement('article'), copy=document.createElement('div'), name=document.createElement('strong')
      name.textContent=e.text
      if(isError(e)) name.dataset.warn=''
      copy.append(name)
      if(e.detail && e.detail!==e.text) {
        const p=document.createElement('p')
        p.textContent=e.detail
        copy.append(p)
      }
      const actions=document.createElement('span')
      if(e.action && e.run && alive(e)) {
        const b=document.createElement('button')
        b.textContent=e.action
        b.onclick=()=>run(e)
        actions.append(b)
      }
      if(e.state!=='pending') {
        const done=document.createElement('button')
        done.className='acknowledge'
        done.textContent='明白了'
        done.onclick=()=>dismiss(e)
        actions.append(done)
      }
      row.append(copy,actions)
      nodes.push(row)
    }
    list.replaceChildren(...nodes)
  }
  function push(event) {
    const now=performance.now()
    // Interrupt a closing shell at its actual width rather than flashing it full.
    if(!holdAt && entries.length===1 && entries[0].until<now+160 && !media.matches) {
      const remaining=clamp((entries[0].until-now)/160)
      const width=soft(remaining)
      opened=now-(1-Math.cbrt(1-width))*enterMs
      entries.length=0
    }
    const e=feed.push(event,now)
    if(!e) return
    if(!details.hidden) renderDetails()
    // The live region receives the actual response, not simulated intermediate frames.
    clearTimeout(spoken)
    const announce=()=>{
      toast.hidden=false
      toast.textContent=e.detail && e.detail!==e.text ? e.text+' · '+e.detail : e.text
    }
    if(isMove(e.kind)) spoken=setTimeout(announce,150)
    else announce()
    schedule()
    return e.token
  }
  function clear() {
    ++epoch
    entries.length=0
    clearTimeout(spoken)
    shell=createShell()
    armed=null
    closeDetails()
    schedule()
  }
  function paint(now) {
    frame=0
    const reduce=media.matches
    const size=entries.length
    feed.drop(e=>!alive(e) || !holdAt && e.until<=now)
    if(!entries.length) {
      active.hidden=true
      toast.hidden=true
      closeDetails()
      opened=0
      captions.reset()
      holdAt=0
      shell=createShell()
      return
    }
    if(size!==entries.length && !details.hidden) renderDetails()
    if(!opened) {
      opened=entries[0].at
      enterMs=opening[entries[0].kind] || 180
    }
    active.hidden=false
    const items=feed.visible(), last=items.at(-1)
    const ms=Math.max(0,now-last.at)
    const pending=captionAt(last.kind,last.state,ms,{...last.opts,reduced:reduce})==='pending'
    const slow=pending && (waitLabel[last.kind] || last.state==='blocked' && '核对依赖')
    const ack=isError(last) && !last.action
    const action=slow && !last.arrow && last.kind!=='cancel' ? '' : last.action || (ack?'明白了':'')
    const erase=last.kind==='erase' && last.state==='success'
    const closing=entries.length===1 && !holdAt ? clamp(1-(last.until-now)/160) : 0
    // Animate only the ink. Neither pointer targets nor text geometry scale with the shell.
    const p=reduce?1:clamp((now-opened)/enterMs)
    const enter=ease(p)
    const show=reduce?1:enter*(1-soft(closing))
    const height=34*Math.sqrt(clamp(show/.3)), width=height+126*soft((show-.06)/.94)
    const reveal=reduce ? 1 : soft((p-.42)/.55)*(1-soft(closing*2.15))
    for(const [key,value] of Object.entries({x:(160-width)/2,y:(34-height)/2,width,height,rx:height/2}))
      edge.setAttribute(key,value)
    active.style.opacity=String(clamp(show*3))
    button.style.opacity=String(reveal)
    button.style.pointerEvents=reveal>.02?'auto':'none'

    function art(e) {
      if(e.arrow) return e.arrow.svg(now,reduce)
      return drawArt(e.kind,e.state,Math.max(0,now-e.at),{...e.opts,reduced:reduce,close:e===last?closing:0})
    }
    const layers=items.map(e=>({id:e.id,action:e===last && !!action,icon:e===last?'':badge(e,now,art(e))}))
    const {svg,left,settled}=shell.frame(layers,now,reduce)
    if(shellCode!==svg) {surface.innerHTML=svg;shellCode=svg}
    const multi=items.length>1
    const x=multi?Math.max(44,left+17):22+left*.86
    const scale=1-Math.min(1,left/38)*.2
    const drawing=erase?'':art(last)
    if(drawing!==iconCode) {icon.innerHTML=drawing;iconCode=drawing}
    icon.setAttribute('transform','translate('+x+' 17) scale('+scale+')')
    icon.setAttribute('opacity',reveal*(multi&&!reduce?clamp(ms/110):1))
    // Keep the action hit target fixed at the right edge throughout a split.
    button.hidden=!action
    if(button.textContent!==action) button.textContent=action
    button.toggleAttribute('data-ack',action==='明白了')
    button.dataset.owner=last.token
    const min=erase?left+8:x+12+2*clamp(1-left/38)
    const max=action?(action.length>=3?113:119):151
    const title=slow || (erase ? '已删'+(last.count || 1)+'条' : last.caption || last.text)
    const caption=captions.draw(last,title,min,max,now,reduce,left<.1 && title.length<=6 && !erase,erase)
    const {progress,opacity}=erase?eraseAt(holdAt?Math.min(ms,1250):ms,{reduced:reduce}):{progress:0,opacity:1}
    label.style.opacity=String(opacity*reveal)
    if(erase && progress) {
      const half=Math.min((max-min)/2,caption.width/2+7)
      strike.setAttribute('d','M'+(caption.center-half)+' 17h'+(2*half*progress))
      strike.setAttribute('opacity',opacity*reveal)
    } else strike.removeAttribute('d')
    const desc=last.text+(entries.length>1?'，共 '+entries.length+' 条反馈':'')+'，查看详情'
    if(body.getAttribute('aria-label')!==desc) {
      body.setAttribute('aria-label',desc)
      body.title=last.text+' · 点击查看详情'
    }
    const end=Math.min(...entries.map(e=>e.until))
    const live=e=>now-e.at<e.length || usesLiveOrbit(e.kind,e.state)
    if(!reduce && (!settled || enter<1 || caption.moving || live(last) || live(items[0]) || !holdAt && end-now<=165)) schedule()
    else if(!holdAt && Number.isFinite(end)) wake=setTimeout(schedule,Math.max(1,end-now-(reduce?0:158)))
  }
  body.onclick=()=>{
    if(!details.hidden) return closeDetails(true)
    pauseExpiry()
    renderDetails()
    details.hidden=false
    body.setAttribute('aria-expanded','true')
    details.querySelector('button').focus({preventScroll:true})
  }
  details.querySelector('button').onclick=()=>closeDetails(true)
  document.addEventListener('pointerdown',e=>{if(!root.contains(e.target)) closeDetails()},true)
  root.addEventListener('keydown',e=>{if(e.key==='Escape') closeDetails(true)})
  root.addEventListener('pointerenter',()=>{if(!active.hidden) pauseExpiry()})
  root.addEventListener('pointerleave',resumeExpiry)
  root.addEventListener('focusin',pauseExpiry)
  root.addEventListener('focusout',()=>queueMicrotask(resumeExpiry))
  button.addEventListener('keydown',ev=>{
    if(ev.key===' ' && !ev.repeat) spaceToken=button.dataset.owner
    if(ev.repeat && (ev.key===' ' || ev.key==='Enter')) ev.preventDefault()
  })
  button.addEventListener('keyup',ev=>{
    if(ev.key!==' ') return
    if(spaceToken!==button.dataset.owner || spaceToken!==String(entries.at(-1)?.token)) ev.preventDefault()
    spaceToken=null
  })
  button.addEventListener('blur',()=>{spaceToken=null})
  button.onpointerdown=()=>{armed=button.dataset.owner}
  button.onpointercancel=()=>{armed=null}
  button.onclick=ev=>{
    const target=entries.at(-1)
    const token=ev.detail===0?button.dataset.owner:armed
    armed=null
    if(target && String(target.token)===token && !button.hidden) run(target)
  }
  media.addEventListener('change',schedule)
  function changed() {
    if(!details.hidden) renderDetails()
    schedule()
  }
  return {
    push,clear,get epoch(){return epoch},refresh:schedule,
    has:key=>entries.some(e=>e.key===key),
    forget(key){feed.drop(e=>e.key===key);changed()},
    update(key,event){if(feed.update(key,event)) changed()}
  }
}

// Jobs and file I/O can also be imported by the standalone offline validators.
export const island = typeof document!=='undefined' && document.getElementById?.('island') ?
  attach(document.getElementById('island')) : {epoch:0,push(){},clear(){this.epoch++},refresh(){},forget(){},has(){return false},update(){}}
