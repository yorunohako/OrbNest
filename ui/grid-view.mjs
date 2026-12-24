import { icon } from './icons.mjs'
import { fineSlider } from './fine-slider.mjs'
import { bindNavigation,rotateCamera } from './navigation.mjs'
import { parseCube, prepareGrid, initialLevel, extractMeshes, sameAtoms, mapPotential } from './grid-mesh.mjs'
import { drawGrid, fitView, negative, positive, density, gridColors } from './grid-render.mjs'

const types = {
  homo:'HOMO · α', lumo:'LUMO · α', betaHomo:'HOMO · β', betaLumo:'LUMO · β',
  density:'电子密度', spin:'自旋密度', esp:'静电势映射', cube:'Cube 等值面'
}
const fmt = n => Number(n.toPrecision(5)).toString()
const clamp = (x,a,b) => Math.max(a,Math.min(b,x))
const validOpacity = n => Number.isInteger(n) && n>=10 && n<=100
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
  let worker,timer,stopped=false,runningLocally=false
  function stop() {
    stopped=true
    worker?.terminate()
    clearTimeout(timer)
  }
  function local() {
    // A failed Worker may deliver both error and messageerror. Start only one
    // local generator, and never restart a stopped extraction.
    if(stopped || runningLocally) return
    runningLocally=true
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
  '<div class="grid-field"><label for="grid-level" data-grid-label>等值（绝对值）</label>',
  '<input id="grid-level" type="number" data-grid-level min="0" step="any" value="0.02"></div>',
  '<label data-grid-potential hidden>电势色阶 ± <span>a.u.</span><input data-grid-range type="number" min="0" step="any" value="0.05"></label>',
  '<div class="grid-phase"><label><input type="checkbox" data-grid-pos checked>正值</label>',
  '<label><input type="checkbox" data-grid-neg checked>负值</label></div>',
  '<div class="grid-field"><label for="grid-opacity">表面不透明度</label>',
  '<input id="grid-opacity" data-grid-opacity type="number" min="10" max="100" step="1" value="76"></div>',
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
  const intro=hint+' 映射静电势时请先导入电子密度 Cube。'
  const heading=empty.querySelector('strong'), detail=empty.querySelector('p')
  detail.textContent=intro
  $('.grid-note').textContent='单个 Cube 文件不超过 64 MB，网格不超过 2,097,152 点。'
  const status=$('.grid-status'), settings=$('.grid-settings')
  const level=item('level'), range=item('range')
  const atoms=item('atoms'), opacity=item('opacity'), pos=item('pos'), neg=item('neg')
  let grid,meshes=[],cached=[],view,valid=false,busy=false,disposed=false
  let stopExtraction,extracting=false,stale='',failure='',revision=0,linked=false
  let frame=0,delay=0,settle=0,request=0,paintedLevel=null,waiting=null
  const units=()=>grid?.kind==='cube'?'':'a.u.'
  const levelFine=fineSlider(level,{label:'等值面阈值',unit:units,live:true,bounds:value=>{
    if(!(value>0)) throw Error('请输入大于零的等值。')
    return {min:value/2,max:value*1.5,step:value/1000}
  }})
  const opacityFine=fineSlider(opacity,{label:'表面不透明度',unit:'%',live:true,bounds:value=>{
    if(!validOpacity(value)) throw Error('请输入 10 至 100 的整数。')
    return {min:10,max:100,step:1}
  }})
  levelFine.range.dataset.gridSlider=''
  opacityFine.range.dataset.gridOpacitySlider=''
  function message(text,error=false) {
    status.textContent=text
    status.classList.toggle('grid-error',error)
  }
  const interactive=()=>valid && !busy && !disposed
  function controls() {
    item('open').disabled=busy
    item('kind').disabled=item('generate').disabled=busy || !invoke
    settings.disabled=busy || !!stale || !grid
    item('fit').disabled=!interactive()
    item('save').disabled=!interactive() || !(ctx.exportImage || ctx.saveImage)
    item('cancel').hidden=item('progress').hidden=!extracting
    item('retry').hidden=busy || !grid || (!failure && !stale)
    item('retry').textContent=stale?'返回上次网格':'重新提取'
    item('map').hidden=!grid || grid.orbital!=null || grid.potential!=null ||
      !['cube','density'].includes(grid.kind) || grid.min<0
    item('map').disabled=busy || extracting
    canvas.inert=!interactive()
    ctx.onView?.(interactive()?{reset:fit,linked}:null)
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
      ctx.fillText('ESP  −'+range.valueAsNumber+' 至 +'+range.valueAsNumber+' a.u.',x+120*ratio,y,
        Math.max(1,canvas.width-x-130*ratio))
    } else {
      let left=x
      const maxWidth=Math.max(1,canvas.width/meshes.length-34*ratio)
      for (const mesh of meshes) {
        const rgb=mesh.level<0?negative:grid.kind==='density'?density:positive
        ctx.fillStyle='rgb('+rgb+')'
        ctx.beginPath()
        ctx.arc(left+5*ratio,y,5*ratio,0,Math.PI*2)
        ctx.fill()
        ctx.fillStyle='#353a40'
        const text=(mesh.level>0?'+':'−')+Math.abs(mesh.level)+unit
        ctx.fillText(text,left+16*ratio,y,maxWidth)
        left+=Math.min(maxWidth,ctx.measureText(text).width)+34*ratio
      }
    }
  }
  function paint(fast=false) {
    if (disposed || (!valid && !waiting)) return false
    const w=picture.clientWidth,h=picture.clientHeight
    if(!w || !h) return false
    const ratio=Math.min(fast ? .8 : Math.max(1.5,devicePixelRatio),Math.sqrt((fast?240000:1900000)/(w*h)))
    const width=Math.round(w*ratio),height=Math.round(h*ratio)
    if(canvas.width!==width) canvas.width=width
    if(canvas.height!==height) canvas.height=height
    drawGrid(canvas,grid,meshes,view,{...renderOptions(),ratio})
    legend(canvas.getContext('2d'),ratio)
    return true
  }
  function renderOptions() {
    return {opacity:opacity.valueAsNumber/100,atoms:atoms.checked,range:range.valueAsNumber}
  }
  function imageSource() {
    const stamp=revision, options=renderOptions(), colors=gridColors(grid,meshes,atoms.checked)
    const title=$('.grid-fileline strong').textContent
    const unit=grid.kind==='cube'?'':' a.u.'
    const item=(key,label)=>({key,color:colors[key],label})
    const extent=options.range
    const legend=grid.potential?{
      title:'静电势 (a.u.) · 密度 '+meshes[0].level+' a.u.',gradient:true,
      items:[item('negative','−'+extent),{color:'#f7f7f7',label:'0'},item('positive','+'+extent)]
    }:{
      title,gradient:false,items:meshes.map(({level})=>item(level<0?'negative':grid.kind==='density'?'density':'positive',
        (level>0?'+':'−')+Math.abs(level)+unit))
    }
    const width=picture.clientWidth,height=picture.clientHeight
    const isCurrent=()=>stamp===revision && valid && !disposed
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
    if(fast) settle=setTimeout(()=>refresh(),100)
    const redraw=()=>{
      if(!valid || disposed) return
      try {paint(fast)} catch(error) {failView(error.message)}
    }
    if(inFrame) redraw()
    else frame=requestAnimationFrame(redraw)
  }
  const observer=new ResizeObserver(()=>waiting?present():refresh())
  observer.observe(picture)

  // Freeze the pixels and legend together. On a source boundary or failure
  // discard them, even for equal names.
  function clearPicture() {
    paintedLevel=null
    canvas.hidden=true
    canvas.width=0
    empty.classList.toggle('grid-pending',false)
    empty.hidden=false
  }
  function stop() {
    ++request
    clearTimeout(delay)
    stopExtraction?.()
    stopExtraction=null
    extracting=false
    waiting=null
  }
  function pauseView() {
    ++revision
    valid=false
    nav.cancel()
    cancelAnimationFrame(frame)
    clearTimeout(settle)
  }
  function failView(reason) {
    failure=reason
    unavailable()
  }
  function unavailable() {
    stop()
    if(valid) pauseView()
    meshes=[]
    clearPicture()
    heading.textContent=stale?'上次网格已隐藏':'没有可显示的等值面'
    if(stale==='selection') detail.textContent='已选择 '+types[item('kind').value]+'，请从检查点生成或返回上次网格。'
    else detail.textContent=stale==='error'?'可载入新网格，或返回上次网格。':failure
    message(stale==='error'?failure+' 请重新选择或返回上次网格。':'',stale==='error')
    controls()
  }
  function rebuild(defer=false) {
    if (!grid || disposed || stale) return
    stop()
    pauseView()
    failure=''
    const value=level.valueAsNumber
    if(grid.min===grid.max) return failView('网格值为常数 '+fmt(grid.min)+'，无法提取等值面。请更换网格。')
    if(!(value>0)) return failView('请输入大于零的等值。')
    const usePlus=grid.kind==='density' || grid.potential || pos.checked
    const useMinus=grid.kind!=='density' && !grid.potential && neg.checked
    if(!usePlus && !useMinus) return failView('请选择正值或负值。')
    const levels=[...(usePlus?[value]:[]),...(useMinus?[-value]:[])]
    // This cache belongs to one grid instance and at most one threshold.
    // Until replacement, returning to the displayed threshold is free.
    const hits=cached.filter(m=>Math.abs(m.level)===value)
    const missing=levels.filter(n=>!hits.some(m=>m.level===n))
    if(!missing.length) return showMeshes(levels,hits)
    const frozen=paintedLevel!=null, unit=units()?' '+units():''
    extracting=true
    empty.hidden=false
    empty.classList.toggle('grid-pending',frozen)
    heading.textContent=frozen?'仍显示 '+paintedLevel+unit+'（旧图）':'正在提取等值面'
    detail.textContent='正在提取 '+value+unit
    item('progress').value=0
    message('')
    controls()
    // Revision also changes for colour, opacity and navigation. Keep extraction
    // identity separate so a colour edit cannot accidentally discard a result.
    const ticket=request
    function start() {
      if(ticket!==request) return
      stopExtraction=extract(grid,missing,data=>{
        if(ticket!==request) return
        if(data.error) return failView(data.error)
        if(data.meshes) return showMeshes(levels,[...hits,...data.meshes])
        item('progress').value=data.progress
      })
    }
    if(defer) delay=setTimeout(start,70)
    else start()
  }
  function syncCamera() {
    if(linked) Object.assign(view,cameraState(typeof ctx.camera==='function'?ctx.camera():ctx.camera))
  }
  function showMeshes(levels,result) {
    stop()
    meshes=levels.map(n=>result.find(m=>m.level===n)).filter(m=>m?.triangles.length)
    if(!meshes.length) return failView('请核对正负值并调整等值。数据范围为 '+fmt(grid.min)+' 至 '+fmt(grid.max)+'。')
    cached=result
    if(!view) {
      view=fitView(grid,meshes)
      syncCamera()
    }
    waiting=levels
    present()
  }
  function appearanceIssue() {
    if(grid.potential && !(range.valueAsNumber>0)) return '请输入大于零的电势色阶。'
    if(!validOpacity(opacity.valueAsNumber)) return '表面不透明度应为 10 至 100 的整数。'
    return ''
  }
  function present() {
    // A hidden tab may have no drawing area. ResizeObserver will paint it
    // once visible. Never enable export until both image and legend are ready.
    const issue=appearanceIssue()
    if(issue) {
      clearPicture()
      heading.textContent='请检查显示设置'
      detail.textContent=issue
      controls()
      return
    }
    try {
      if(!paint()) return controls()
    } catch(error) {return failView(error.message)}
    const notes=[]
    if(meshes.length!==waiting.length) notes.push('只有'+(meshes[0].level>0?'正':'负')+'值达到所选等值。')
    if(meshes.some(m=>m.clipped)) notes.push('等值面碰到网格边界，外缘可能不完整。')
    waiting=null
    paintedLevel=Math.abs(meshes[0].level)
    valid=true
    canvas.hidden=false
    empty.hidden=true
    empty.classList.toggle('grid-pending',false)
    message(notes.join(' '))
    controls()
  }
  function appearanceChanged(fast=false) {
    if(!grid || busy || disposed || stale) return
    ++revision
    if(waiting) return present()
    if(!valid) return
    if(appearanceIssue()) {
      pauseView()
      waiting=meshes.map(m=>m.level)
      return present()
    }
    refresh(fast,!fast)
  }
  function display(next,saved) {
    // Independent imports have no shared frame of reference, even if their
    // names match. A session restore still owns this exact grid and camera.
    clearPicture()
    linked=sameAtoms(next.atoms,ctx.mol?.atoms,1e-5)
    grid=next
    meshes=[]
    cached=saved?.cached ?? []
    stale=saved?.stale ?? ''
    failure=saved?.failure ?? ''
    view=saved?.view ?? null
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
    item('label').textContent=grid.potential?'密度等值':signed?'等值（绝对值）':'等值'
    $('.grid-phase').hidden=!signed
    pos.checked=saved?.pos ?? (max>0)
    neg.checked=saved?.neg ?? (min<0)
    item('potential').hidden=!grid.potential
    range.value=saved?.range ?? '.05'
    level.value=saved?.level ?? String(initialLevel(grid))
    if(saved) {
      item('kind').value=saved.kind
      opacity.value=saved.opacity
      atoms.checked=saved.atoms
    }
    levelFine.refresh()
    opacityFine.refresh()
    const note=grid.atoms.length>2000?'超过 2,000 个原子，仅显示原子。':'骨架连线按原子距离推断。'
    const link=linked?'':'网格结构与当前步骤不同，已独立适配视角。'
    $('.grid-note').textContent=[grid.note,link,note].filter(Boolean).join(' ')
    if(failure || stale) return unavailable()
    rebuild()
  }
  async function load(kind,file,map=false) {
    if(disposed || busy) return
    levelFine.cancel()
    opacityFine.cancel()
    const restore=valid || !!waiting
    if(extracting) failure='已停止上次提取，请重新提取或载入新网格。'
    stop()
    pauseView()
    clearPicture()
    heading.textContent='正在载入网格'
    detail.textContent=''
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
      if(!raw) {
        if(restore) return rebuild()
        if(failure || stale) return unavailable()
        heading.textContent='导入单个标量场或轨道'
        detail.textContent=intro
        return message('')
      }
      if(raw.kind!==kind || (kind!=='esp' && raw.potential!=null))
        throw Error('返回的网格类型与所选来源不一致，请重新载入。')
      const next=prepareGrid(raw)
      display(map?mapPotential(grid,next):next)
      if(!disposed && kind==='cube') ctx.island?.push({kind:'import',key:'import:cube',state:'info',text:'已载入 Cube'})
    } catch(error) {
      if(!disposed) {
        const reason=error?.message || String(error)
        stale=grid?'error':''
        failView(reason)
        if(!stale) message(reason,true)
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
  item('cancel').onclick=()=>{
    if(!extracting) return
    levelFine.cancel()
    failView('提取已取消。可重新提取，或修改等值后继续。')
  }
  function returnToGrid() {
    // Selecting a different kind only hides this grid. Returning to it must
    // preserve any prior cancellation or extraction failure until a retry.
    const blocked=stale==='selection' && failure
    if(stale && grid.kind!=='cube') item('kind').value=grid.kind
    stale=''
    if(blocked) return unavailable()
    rebuild()
  }
  item('retry').onclick=returnToGrid
  item('kind').onchange=()=>{
    const kind=item('kind').value
    if(!grid || busy || disposed || stale==='error') return
    if(kind===grid.kind) {
      if(stale==='selection') returnToGrid()
      return
    }
    if(extracting) failure='已停止上次提取，请重新提取或载入新网格。'
    stale='selection'
    unavailable()
  }
  item('generate').onclick=()=>load(item('kind').value)
  item('save').onclick=async()=>{
    if(!interactive()) return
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
  // A preview can start from an explicitly cancelled or failed extraction.
  // Rolling back the gesture must restore that state, not retry the old request.
  let beforeDrag
  levelFine.range.addEventListener('pointerdown',event=>{
    if(event.button===0 && event.isPrimary) beforeDrag={value:level.value,failure}
  },true)
  level.oninput=event=>{
    if((event?.detail==='preview' || event?.detail==='cancel') && level.value===beforeDrag?.value) {
      if(disposed) {failure=beforeDrag.failure;return}
      if(beforeDrag.failure) return failView(beforeDrag.failure)
    }
    rebuild(true)
  }
  range.oninput=()=>appearanceChanged()
  pos.onchange=neg.onchange=()=>rebuild()
  opacity.oninput=()=>appearanceChanged(true)
  atoms.onchange=()=>appearanceChanged()
  function moved(inFrame=false) {
    ++revision
    if(linked && !disposed) ctx.onCamera?.(cameraState(view))
    if(inFrame) refresh(true,true)
    else refresh()
  }
  function fit(original=false) {
    if(interactive()) {
      nav.cancel()
      view=fitView(grid,meshes)
      if(original) view.yaw=view.pitch=view.roll=0
      moved()
    }
  }
  item('fit').onclick=canvas.ondblclick=()=>fit()
  const nav=bindNavigation(canvas,{
    getView:()=>view,enabled:interactive,
    onChange:()=>moved(true),onEnd:()=>refresh()
  })
  canvas.onkeydown=e=>{
    if(!interactive() || e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return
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
    levelFine.cancel()
    opacityFine.cancel()
    levelFine.destroy()
    opacityFine.destroy()
    ctx.onView?.(null)
    valid=false
    if(grid && ctx.gridSession) {
      // Transfer existing arrays, never the worker, DOM or pending file request.
      // Resume interrupted extraction but respect an explicit cancellation.
      ctx.gridSession.current={
        grid,cached,view:view && {...view},kind:item('kind').value,
        level:level.value,range:range.value,opacity:opacity.value,
        pos:pos.checked,neg:neg.checked,atoms:atoms.checked,failure,stale
      }
    }
    nav.destroy()
    observer.disconnect()
    cancelAnimationFrame(frame)
    stop()
    clearTimeout(settle)
    canvas.width=0
    grid=null
    cached=[]
    meshes=[]
    root.remove()
  }
}
