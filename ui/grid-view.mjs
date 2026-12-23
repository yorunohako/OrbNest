import { icon } from './icons.mjs'
import { bindNavigation,rotateCamera } from './navigation.mjs'
import { parseCube, prepareGrid, initialLevel, extractMeshes, sameAtoms, mapPotential } from './grid-mesh.mjs'
import { drawGrid, fitView, negative, positive, density, gridColors } from './grid-render.mjs'

const types = {
  homo:'HOMO · α', lumo:'LUMO · α', betaHomo:'HOMO · β', betaLumo:'LUMO · β',
  density:'电子密度', spin:'自旋密度', esp:'静电势映射', cube:'Cube 等值面'
}
const fmt = n => Number(n.toPrecision(5)).toString()
const clamp = (x,a,b) => Math.max(a,Math.min(b,x))
const cameraFields=['yaw','pitch','roll','zoom','x','y','z','panX','panY']
function cameraState(view) {
  const camera={}
  for(const key of cameraFields)
    if(Number.isFinite(view?.[key])) camera[key]=key==='zoom'?clamp(view.zoom,.1,8):view[key]
  return camera
}

// A dedicated worker owns just this extraction. Restricted webviews can still
// import offline by driving the same generator in short, cancellable chunks.
function extract(grid,levels,receive) {
  let worker,timer,stopped=false
  function stop() {
    stopped=true
    worker?.terminate()
    clearTimeout(timer)
  }
  function local() {
    if(stopped) return
    worker?.terminate()
    worker=null
    const slices=extractMeshes(grid,levels)
    function advance() {
      if(stopped) return
      const start=performance.now()
      try {
        let result
        do result=slices.next(); while(!result.done && performance.now()-start<8)
        if(result.done) return receive({meshes:result.value})
        receive({progress:result.value})
        timer=setTimeout(advance,0)
      } catch(error) {receive({error:error.message})}
    }
    timer=setTimeout(advance,0)
  }
  if(typeof Worker==='undefined') local()
  else try {
    worker=new Worker(new URL('./grid-worker.mjs',import.meta.url),{type:'module'})
    worker.onmessage=({data})=>{if(worker && !stopped) receive(data)}
    worker.onerror=event=>{event.preventDefault();local()}
    worker.onmessageerror=local
    const {dims,origin,axes,inverse,min,max,values,potential}=grid
    worker.postMessage({grid:{dims,origin,axes,inverse,min,max,values,potential},levels})
  } catch {local()}
  return stop
}
const template = [
  '<div class="grid-head"><h3>电子等值面</h3>',
  '<button type="button" data-grid-open>'+icon('open')+'导入 Cube</button>',
  '<input type="file" hidden data-grid-file accept=".cube,.cub">',
  '<input type="file" hidden data-grid-esp-file accept=".cube,.cub">',
  '<div class="grid-source"><select data-grid-kind aria-label="从检查点生成的网格类型">',
  ...Object.entries(types).filter(([id])=>id!=='cube').map(([id,name])=>'<option value="'+id+'">'+name+'</option>'),
  '</select><button type="button" class="primary" data-grid-generate>从检查点生成</button></div>',
  '<button type="button" data-grid-save disabled>'+icon('save')+'导出 PNG</button></div>',
  '<div class="grid-content"><div class="grid-stage">',
  '<div class="grid-fileline" hidden><strong></strong><span></span></div>',
  '<div class="grid-picture"><canvas data-grid-canvas hidden tabindex="0" aria-label="电子等值面，方向键旋转，加减键缩放，F 或 Home 复位"></canvas>',
  '<div class="grid-empty"><strong>导入单个标量场或轨道</strong><p></p>',
  '<progress data-grid-progress aria-label="等值面提取进度" max="1" hidden></progress>',
  '<button type="button" data-grid-cancel hidden>取消提取</button></div></div>',
  '<div class="grid-controls"><span>左键旋转　中键或 Shift＋左键平移　右键绕视线旋转　滚轮指向缩放</span>',
  '<button type="button" data-grid-fit disabled title="还原视角（F 或 Home）">'+icon('fit')+'复位</button></div></div>',
  '<fieldset class="grid-settings" disabled><legend>显示设置</legend>',
  '<label><span data-grid-units>绝对值</span><b data-grid-label>等值</b><input type="number" data-grid-level min="0" step="any" value="0.02"></label>',
  '<input type="range" data-grid-slider aria-label="调整等值" min="0" max="1000" value="500">',
  '<label data-grid-potential hidden>电势色阶 ± <span>a.u.</span><input data-grid-range type="number" min="0" step="any" value="0.05"></label>',
  '<div class="grid-phase"><label><input type="checkbox" data-grid-pos checked>正值</label>',
  '<label><input type="checkbox" data-grid-neg checked>负值</label></div>',
  '<label>表面不透明度 <output>76%</output><input data-grid-opacity type="range" min="10" max="100" value="76"></label>',
  '<label><input type="checkbox" data-grid-atoms checked>显示原子骨架</label>',
  '<div class="grid-details"></div></fieldset></div>',
  '<div class="grid-actions">',
  '<button type="button" data-grid-retry hidden>重新提取</button>',
  '<button type="button" data-grid-map hidden title="先导入密度 Cube，再选择同结构、同网格的静电势 Cube">以此为密度，叠加静电势 Cube</button>',
  '</div>',
  '<div class="grid-status" role="status" aria-live="polite"></div>',
  '<div class="grid-note"></div>'
].join('')

export function mount(el,ctx) {
  const root=document.createElement('section')
  root.className='grid-view'
  root.innerHTML=template
  el.replaceChildren(root)
  const $=sel=>root.querySelector(sel)
  const item=id=>$('[data-grid-'+id+']')
  const canvas=item('canvas'), picture=$('.grid-picture'), empty=$('.grid-empty')
  const invoke=window.__TAURI__?.core?.invoke
  const hint=invoke ? '选择 .cube 或 .cub，或从 .chk、.fchk 生成网格。' :
    '可导入 .cube 或 .cub。从检查点生成需使用 OrbNest 桌面版。'
  $('.grid-empty p').textContent=hint+' 映射静电势时请先导入电子密度 Cube。'
  $('.grid-note').textContent='单个 Cube 文件不超过 64 MB，网格不超过 2,097,152 点。'
  const status=$('.grid-status'), settings=$('.grid-settings')
  const level=item('level'), slider=item('slider'), range=item('range')
  const atoms=item('atoms'), opacity=item('opacity'), pos=item('pos'), neg=item('neg')
  let grid,meshes=[],cached=[],view,valid=false,busy=false,disposed=false
  let stopExtraction,extracting=false,stale='',failure='',revision=0,linked=false
  let frame=0,delay=0,settle=0,logMin,logMax
  function message(text,error=false) {
    status.textContent=text
    status.classList.toggle('grid-error',error)
  }
  function controls() {
    item('open').disabled=busy
    item('kind').disabled=item('generate').disabled=busy || !invoke
    settings.disabled=busy || !!stale || !grid
    item('fit').disabled=busy || !!stale || !valid
    item('save').disabled=busy || !!stale || !valid || !(ctx.exportImage || ctx.saveImage)
    item('cancel').hidden=item('progress').hidden=!extracting
    item('retry').hidden=busy || extracting || !grid || (valid && !stale)
    item('retry').textContent=stale?'返回上次网格':'重新提取'
    item('map').hidden=!grid || grid.orbital!=null || grid.potential!=null ||
      !['cube','density'].includes(grid.kind) || grid.min<0
    item('map').disabled=busy || extracting
  }
  controls()
  function legend(ctx,ratio) {
    const unit=grid.kind==='cube'?'':' a.u.'
    const x=14*ratio,y=canvas.height-15*ratio
    ctx.font=12*ratio+'px "Segoe UI","Microsoft YaHei UI",sans-serif'
    ctx.textBaseline='middle'
    ctx.fillStyle='#ffffffda'
    ctx.fillRect(0,y-12*ratio,canvas.width,27*ratio)
    if(grid.potential) {
      const ramp=ctx.createLinearGradient(x,0,x+108*ratio,0)
      ramp.addColorStop(0,'rgb('+negative+')')
      ramp.addColorStop(.5,'#f7f7f7')
      ramp.addColorStop(1,'rgb('+positive+')')
      ctx.fillStyle=ramp
      ctx.fillRect(x,y-4*ratio,108*ratio,8*ratio)
      ctx.fillStyle='#353a40'
      ctx.fillText('ESP  −'+fmt(range.valueAsNumber)+' 至 +'+fmt(range.valueAsNumber)+' a.u.',x+120*ratio,y)
    } else {
      let left=x
      for (const mesh of meshes) {
        const rgb=mesh.level<0?negative:grid.kind==='density'?density:positive
        ctx.fillStyle='rgb('+rgb+')'
        ctx.beginPath()
        ctx.arc(left+5*ratio,y,5*ratio,0,Math.PI*2)
        ctx.fill()
        ctx.fillStyle='#353a40'
        const text=(mesh.level>0?'+':'−')+fmt(Math.abs(mesh.level))+unit
        ctx.fillText(text,left+16*ratio,y)
        left+=ctx.measureText(text).width+34*ratio
      }
    }
  }
  function paint(fast=false) {
    if (disposed || !valid) return
    const w=picture.clientWidth,h=picture.clientHeight
    if(!w || !h) return
    const ratio=Math.min(fast ? .8 : Math.max(1.5,devicePixelRatio),Math.sqrt((fast?240000:1900000)/(w*h)))
    const width=Math.round(w*ratio),height=Math.round(h*ratio)
    if(canvas.width!==width) canvas.width=width
    if(canvas.height!==height) canvas.height=height
    drawGrid(canvas,grid,meshes,view,{...renderOptions(),ratio})
    legend(canvas.getContext('2d'),ratio)
  }
  function renderOptions() {
    return {opacity:opacity.valueAsNumber/100,atoms:atoms.checked,range:range.valueAsNumber}
  }
  function imageSource() {
    const stamp=revision, options=renderOptions(), colors=gridColors(grid,meshes,atoms.checked)
    const title=$('.grid-fileline strong').textContent
    const unit=grid.kind==='cube'?'':' a.u.'
    const item=(key,label)=>({key,color:colors[key],label})
    const extent=fmt(options.range)
    const legend=grid.potential?{
      title:'静电势 (a.u.) · 密度 '+fmt(meshes[0].level)+' a.u.',gradient:true,
      items:[item('negative','−'+extent),{color:'#f7f7f7',label:'0'},item('positive','+'+extent)]
    }:{
      title,gradient:false,items:meshes.map(({level})=>item(level<0?'negative':grid.kind==='density'?'density':'positive',
        (level>0?'+':'−')+fmt(Math.abs(level))+unit))
    }
    const width=picture.clientWidth,height=picture.clientHeight
    const isCurrent=()=>stamp===revision && valid && !stale && !disposed
    return {width,height,colors,labels:false,legend,isCurrent,
      renderTo(target,{background,colors:custom}={}) {
        if(!isCurrent()) throw Error('网格或视角已变更，请重新导出当前等值面。')
        drawGrid(target,grid,meshes,view,{...options,ratio:Math.min(target.width/width,target.height/height),
          background,colors:custom??colors})
        return target
      }}
  }
  function exportCanvas() {
    const copy=document.createElement('canvas')
    const ratio=canvas.width/picture.clientWidth
    const head=Math.ceil(32*ratio)
    copy.width=canvas.width
    copy.height=canvas.height+head
    const drawing=copy.getContext('2d')
    drawing.fillStyle='white'
    drawing.fillRect(0,0,copy.width,head)
    drawing.drawImage(canvas,0,head)
    drawing.font='600 '+(13*ratio)+'px "Segoe UI","Microsoft YaHei UI",sans-serif'
    drawing.textBaseline='middle'
    drawing.fillStyle='#24252a'
    const subtitle=grid.potential?'  ·  电子密度 '+level.value+' a.u.':''
    drawing.fillText($('.grid-fileline strong').textContent+subtitle,14*ratio,head*.55,copy.width-28*ratio)
    return copy
  }
  function refresh(fast=false,inFrame=false) {
    if (!valid || disposed) return
    cancelAnimationFrame(frame)
    clearTimeout(settle)
    // bindNavigation 已将连续的鼠标事件合并到动画帧，避免再等待一帧。
    if(inFrame) paint(fast)
    else frame=requestAnimationFrame(()=>paint(fast))
    if(fast) settle=setTimeout(()=>refresh(),100)
  }
  const observer=new ResizeObserver(()=>refresh())
  observer.observe(picture)
  function stop() {
    clearTimeout(delay)
    stopExtraction?.()
    stopExtraction=null
    extracting=false
  }
  function begin() {
    stop()
    ++revision
    valid=false
    failure=''
    nav.cancel()
    extracting=true
    canvas.hidden=true
    empty.hidden=false
    empty.querySelector('strong').textContent='正在提取等值面'
    empty.querySelector('p').textContent='可继续调整等值，或取消本次提取。'
    item('progress').value=0
    message('')
    controls()
  }
  function failView(reason) {
    stop()
    valid=false
    failure=reason
    canvas.hidden=true
    empty.hidden=false
    empty.querySelector('strong').textContent='没有可显示的等值面'
    empty.querySelector('p').textContent=reason
    message('',false)
    controls()
  }
  function rebuild() {
    if (!grid || disposed) return
    begin()
    try {
      if(grid.min===grid.max) throw Error('网格值为常数 '+fmt(grid.min)+'，无法提取等值面。请更换网格。')
      const value=level.valueAsNumber
      if(!(value>0)) throw Error('请输入大于零的等值。')
      if(grid.potential && !(range.valueAsNumber>0)) throw Error('请输入大于零的电势色阶。')
      const usePlus=grid.kind==='density' || grid.potential || pos.checked
      const useMinus=grid.kind!=='density' && !grid.potential && neg.checked
      if(!usePlus && !useMinus) throw Error('请选择正值或负值。')
      const levels=[...(usePlus?[value]:[]),...(useMinus?[-value]:[])]
      // Reuse at most both signs of this threshold, only within the current source.
      cached=cached.filter(m=>Math.abs(m.level)===value)
      meshes=[]
      const missing=levels.filter(n=>!cached.some(m=>m.level===n))
      if(!missing.length) return showMeshes(levels)
      stopExtraction=extract(grid,missing,data=>{
        if(data.error) return failView(data.error)
        if(data.meshes) {
          cached.push(...data.meshes)
          showMeshes(levels)
        } else {
          item('progress').value=data.progress
          empty.querySelector('p').textContent=Math.floor(data.progress*100)+'%'
        }
      })
    } catch(error) {
      failView(error.message)
    }
  }
  function syncCamera() {
    if(linked) Object.assign(view,cameraState(typeof ctx.camera==='function'?ctx.camera():ctx.camera))
  }
  function showMeshes(levels) {
    stop()
    meshes=levels.map(n=>cached.find(m=>m.level===n)).filter(m=>m?.triangles.length)
    if(!meshes.length) return failView('请核对正负值并调整等值。数据范围为 '+fmt(grid.min)+' 至 '+fmt(grid.max)+'。')
    if(!view) {
      view=fitView(grid,meshes)
      syncCamera()
    }
    if(logMax>logMin) slider.value=String(clamp(1000*(Math.log(level.valueAsNumber)-logMin)/(logMax-logMin),0,1000))
    valid=true
    canvas.hidden=false
    empty.hidden=true
    try {paint()} catch(error) {return failView(error.message)}
    const notes=[]
    if(meshes.length!==levels.length) notes.push('只有'+(meshes[0].level>0?'正':'负')+'值达到所选等值。')
    if(meshes.some(m=>m.clipped)) notes.push('等值面碰到网格边界，外缘可能不完整。')
    message(notes.join(' '))
    controls()
  }
  function display(next,saved) {
    // Cube coordinates are rounded. Reuse a camera only with matching ordered
    // elements and coordinates; never draw atoms borrowed from the active step.
    const keep=view && sameAtoms(next.atoms,grid.atoms,1e-5)
    linked=sameAtoms(next.atoms,ctx.mol?.atoms,1e-5)
    grid=next
    meshes=[]
    cached=saved?.cached ?? []
    stale=saved?.stale ?? ''
    if(!keep) view=saved?.view ?? null
    // Keep the grid's fitted size, but inherit intervening camera edits from
    // the model only if it is still in the same coordinate frame.
    if(saved && view) syncCamera()
    const {name,kind,orbital,min,max,dims}=grid
    const title=$('.grid-fileline strong')
    title.textContent=types[kind]+(orbital?' · MO '+orbital:'')
    $('.grid-fileline span').title=$('.grid-fileline span').textContent=name
    $('.grid-fileline').hidden=false
    $('.grid-details').textContent=dims.join(' × ')+' 点　'+grid.atoms.length+' 个原子\n范围 '+fmt(min)+' 至 '+fmt(max)
    const signed=kind!=='density'&&!grid.potential
    item('label').textContent=grid.potential?'密度等值':'等值'
    item('units').textContent=kind==='cube'?'绝对值':signed?'绝对值 · a.u.':'a.u.'
    $('.grid-phase').hidden=!signed
    pos.checked=saved?.pos ?? (max>0)
    neg.checked=saved?.neg ?? (min<0)
    item('potential').hidden=!grid.potential
    range.value=saved?.range ?? '.05'
    const initial=initialLevel(grid)
    level.value=saved?.level ?? String(initial)
    if(saved) {
      item('kind').value=saved.kind
      opacity.value=saved.opacity
      $('output').value=opacity.value+'%'
      slider.value=saved.slider
      atoms.checked=saved.atoms
    }
    const peak=Math.max(Math.abs(min),Math.abs(max))
    const lower=min*max>0?Math.min(Math.abs(min),Math.abs(max)):0
    logMin=Math.log(Math.max(lower,initial/100))
    logMax=Math.log(Math.min(peak,initial*100))
    slider.disabled=!(logMax>logMin)
    const note=grid.atoms.length>2000?'超过 2,000 个原子，仅显示原子。':'骨架连线按原子距离推断。'
    const link=linked?'':'网格结构与当前步骤不同，已独立适配视角。'
    $('.grid-note').textContent=[grid.note,link,note].filter(Boolean).join(' ')
    if(saved?.failure) return failView(saved.failure)
    rebuild()
    if(stale) message(stale,true)
  }
  async function load(kind,file,map=false) {
    if(disposed || busy) return
    ++revision
    if(extracting) failView('已停止上次提取，请重新提取或载入新网格。')
    nav.cancel()
    busy=true
    controls()
    message(kind==='cube'?'正在读取 Cube…':'请选择 .chk 或 .fchk 文件。生成网格可能需要一些时间。')
    try {
      let raw
      if(file) {
        if(!/\.(cub|cube)$/i.test(file.name)) throw Error('请选择 .cub 或 .cube 文件。')
        if(file.size>64*1024*1024) throw Error('Cube 文件超过 64 MB。')
        const text=await file.text()
        if(disposed) return
        raw=parseCube(text,file.name)
      } else raw=await invoke('choose_grid',{kind})
      if(disposed) return
      if(!raw) return message(stale,!!stale)
      if(raw.kind!==kind || (kind!=='esp' && raw.potential!=null))
        throw Error('返回的网格类型与所选来源不一致，请重新载入。')
      const next=prepareGrid(raw)
      display(map?mapPotential(grid,next):next)
    } catch(error) {
      if(!disposed) {
        const reason=error?.message || String(error)
        stale=valid ? reason+' 仍显示上次载入的网格。请重新选择或返回上次网格。' : ''
        message(stale || reason,true)
      }
    } finally {
      busy=false
      if(!disposed) controls()
    }
  }
  item('open').onclick=()=>invoke?load('cube'):item('file').click()
  item('map').onclick=()=>invoke?load('cube',null,true):item('esp-file').click()
  for(const key of ['file','esp-file']) item(key).onchange=e=>{
    const file=e.target.files?.[0]
    e.target.value=''
    if(file) return load('cube',file,key==='esp-file')
  }
  item('cancel').onclick=()=>{if(extracting) failView('提取已取消。可重新提取，或修改等值后继续。')}
  item('retry').onclick=()=>{
    stale=''
    rebuild()
  }
  item('generate').onclick=()=>load(item('kind').value)
  item('save').onclick=async()=>{
    if(!valid || busy || stale || disposed) return
    nav.cancel()
    busy=true
    controls()
    try {
      cancelAnimationFrame(frame)
      clearTimeout(settle)
      if(ctx.exportImage) return await ctx.exportImage(imageSource())
      paint()
      const stem=grid.name.replace(/\.[^.]+$/,'').replace(/[\\/:*?"<>|\x00-\x1F]/g,'_').slice(0,90)
      await ctx.saveImage(stem+'-'+grid.kind+'.png',exportCanvas())
    } catch(error) {
      if(!disposed) message(error?.message || String(error),true)
    } finally {
      busy=false
      if(!disposed) controls()
    }
  }
  function threshold() {
    begin()
    delay=setTimeout(rebuild,70)
  }
  level.oninput=threshold
  range.oninput=rebuild
  slider.oninput=()=>{
    level.value=fmt(Math.exp(logMin+(logMax-logMin)*slider.valueAsNumber/1000))
    threshold()
  }
  pos.onchange=neg.onchange=()=>rebuild()
  opacity.oninput=()=>{
    ++revision
    $('output').value=opacity.value+'%'
    refresh(true)
  }
  atoms.onchange=()=>{++revision;refresh()}
  function moved(inFrame=false) {
    ++revision
    if(linked && !disposed) ctx.onCamera?.(cameraState(view))
    if(inFrame) refresh(true,true)
    else refresh()
  }
  function fit() {
    if(valid && !busy && !stale) {
      nav.cancel()
      view=fitView(grid,meshes)
      moved()
    }
  }
  item('fit').onclick=canvas.ondblclick=fit
  const nav=bindNavigation(canvas,{
    getView:()=>view,enabled:()=>valid && !busy && !stale,
    onChange:()=>moved(true),onEnd:()=>refresh()
  })
  canvas.onkeydown=e=>{
    if(!valid || busy || stale || e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return
    if(e.key==='Home' || e.key==='f' || e.key==='F') {
      e.preventDefault()
      e.stopPropagation?.()
      return fit()
    }
    if(nav.active) return
    switch(e.key) {
      case 'ArrowLeft': case 'ArrowRight': case 'ArrowUp': case 'ArrowDown': {
        const dx=e.key==='ArrowRight'?1:e.key==='ArrowLeft'?-1:0
        const dy=e.key==='ArrowDown'?1:e.key==='ArrowUp'?-1:0
        rotateCamera(view,dx*.13,dy*.13,Math.PI)
        break
      }
      case '+': case '=': view.zoom=Math.min(8,view.zoom*1.15); break
      case '-': view.zoom=Math.max(.1,view.zoom/1.15); break
      default: return
    }
    e.preventDefault()
    moved()
  }
  if(ctx.gridSession?.current) {
    const saved=ctx.gridSession.current
    ctx.gridSession.current=null
    display(saved.grid,saved)
  }
  return ()=>{
    if(disposed) return
    disposed=true
    valid=false
    if(grid && ctx.gridSession) {
      // Transfer existing arrays, never the worker, DOM or pending file request.
      // Resume interrupted extraction but respect an explicit cancellation.
      ctx.gridSession.current={
        grid,cached,view:view && {...view},kind:item('kind').value,
        level:level.value,slider:slider.value,range:range.value,opacity:opacity.value,
        pos:pos.checked,neg:neg.checked,atoms:atoms.checked,failure,stale
      }
    }
    nav.destroy()
    observer.disconnect()
    cancelAnimationFrame(frame)
    stop()
    clearTimeout(settle)
    grid=null
    cached=[]
    meshes=[]
    root.remove()
  }
}
