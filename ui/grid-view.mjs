import { icon } from './icons.mjs'
import { parseCube, prepareGrid, initialLevel, isosurface } from './grid-mesh.mjs'
import { drawGrid, fitView, negative, positive, density } from './grid-render.mjs'

const types = {
  homo:'HOMO · α', lumo:'LUMO · α', betaHomo:'HOMO · β', betaLumo:'LUMO · β',
  density:'电子密度', spin:'自旋密度', esp:'静电势映射', cube:'Cube 等值面'
}
const fmt = n => Number(n.toPrecision(5)).toString()
const clamp = (x,a,b) => Math.max(a,Math.min(b,x))
const template = [
  '<div class="grid-head"><h3>电子等值面</h3>',
  '<button type="button" data-grid-open>'+icon('open')+'导入 Cube</button>',
  '<input type="file" hidden data-grid-file accept=".cube,.cub">',
  '<div class="grid-source"><select data-grid-kind aria-label="从检查点生成的网格类型">',
  ...Object.entries(types).filter(([id])=>id!=='cube').map(([id,name])=>'<option value="'+id+'">'+name+'</option>'),
  '</select><button type="button" class="primary" data-grid-generate>从检查点生成</button></div>',
  '<button type="button" data-grid-save disabled>'+icon('save')+'导出 PNG</button></div>',
  '<div class="grid-content"><div class="grid-stage">',
  '<div class="grid-fileline" hidden><strong></strong><span></span></div>',
  '<div class="grid-picture"><canvas data-grid-canvas hidden tabindex="0" aria-label="电子等值面，方向键旋转，加减键缩放，Home 复位"></canvas>',
  '<div class="grid-empty"><strong>导入单个标量场或轨道</strong><p></p></div></div>',
  '<div class="grid-controls"><span>拖动旋转　滚轮缩放　Shift 拖动平移</span>',
  '<button type="button" data-grid-fit disabled title="还原视角（Home）">'+icon('fit')+'复位</button></div></div>',
  '<fieldset class="grid-settings" disabled><legend>显示设置</legend>',
  '<label><span data-grid-units>绝对值</span><b data-grid-label>等值</b><input type="number" data-grid-level min="0" step="any" value="0.02"></label>',
  '<input type="range" data-grid-slider aria-label="调整等值" min="0" max="1000" value="500">',
  '<label data-grid-potential hidden>电势色阶 ± <span>a.u.</span><input data-grid-range type="number" min="0" step="any" value="0.05"></label>',
  '<div class="grid-phase"><label><input type="checkbox" data-grid-pos checked>正值</label>',
  '<label><input type="checkbox" data-grid-neg checked>负值</label></div>',
  '<label>表面不透明度 <output>76%</output><input data-grid-opacity type="range" min="10" max="100" value="76"></label>',
  '<label><input type="checkbox" data-grid-atoms checked>显示原子骨架</label>',
  '<div class="grid-details"></div></fieldset></div>',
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
  $('.grid-empty p').textContent=hint
  $('.grid-note').textContent='单个 Cube 文件不超过 64 MiB，网格不超过 2,097,152 点。'
  const status=$('.grid-status'), settings=$('.grid-settings')
  const level=item('level'), slider=item('slider'), range=item('range')
  const atoms=item('atoms'), opacity=item('opacity'), pos=item('pos'), neg=item('neg')
  let grid,meshes=[],view,valid=false,busy=false,disposed=false
  let frame=0,delay=0,settle=0,drag,logMin,logMax
  function message(text,error=false) {
    status.textContent=text
    status.classList.toggle('grid-error',error)
  }
  function controls() {
    item('open').disabled=busy
    item('kind').disabled=item('generate').disabled=busy || !invoke
    settings.disabled=busy || !grid
    item('fit').disabled=busy || !valid
    item('save').disabled=busy || !valid || !ctx.saveImage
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
      ramp.addColorStop(.5,'#f6f5f3')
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
    drawGrid(canvas,grid,meshes,view,{opacity:opacity.valueAsNumber/100,atoms:atoms.checked,range:range.valueAsNumber})
    legend(canvas.getContext('2d'),ratio)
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
  function refresh(fast=false) {
    if (!valid || disposed) return
    cancelAnimationFrame(frame)
    clearTimeout(settle)
    frame=requestAnimationFrame(()=>paint(fast))
    if(fast) settle=setTimeout(()=>refresh(),100)
  }
  const observer=new ResizeObserver(()=>refresh())
  observer.observe(picture)
  function failView(reason) {
    valid=false
    canvas.hidden=true
    empty.hidden=false
    empty.querySelector('strong').textContent='没有可显示的等值面'
    empty.querySelector('p').textContent=reason
    message('',false)
    controls()
  }
  function rebuild(reset=false) {
    if (!grid || disposed) return
    clearTimeout(delay)
    try {
      if(grid.min===grid.max) throw Error('网格值为常数 '+fmt(grid.min)+'，无法提取等值面。请更换网格。')
      const value=level.valueAsNumber
      if(!(value>0)) throw Error('请输入大于零的等值。')
      if(grid.potential && !(range.valueAsNumber>0)) throw Error('请输入大于零的电势色阶。')
      const usePlus=grid.kind==='density' || grid.potential || pos.checked
      const useMinus=grid.kind!=='density' && !grid.potential && neg.checked
      if(!usePlus && !useMinus) throw Error('请选择正值或负值。')
      const levels=[...(usePlus?[value]:[]),...(useMinus?[-value]:[])]
      meshes=levels.map(n=>meshes.find(m=>m.level===n)??isosurface(grid,n)).filter(m=>m.triangles.length)
      if(!meshes.length) throw Error('请核对正负值并调整等值。数据范围为 '+fmt(grid.min)+' 至 '+fmt(grid.max)+'。')
      if(reset || !view) view=fitView(grid,meshes)
      if(logMax>logMin) slider.value=String(clamp(1000*(Math.log(value)-logMin)/(logMax-logMin),0,1000))
      valid=true
      canvas.hidden=false
      empty.hidden=true
      paint()
      const notes=[]
      if(meshes.length!==levels.length) notes.push('只有'+(meshes[0].level>0?'正':'负')+'值达到所选等值。')
      if(meshes.some(m=>m.clipped)) notes.push('等值面碰到网格边界，外缘可能不完整。')
      message(notes.join(' '))
      controls()
    } catch(error) {
      failView(error.message)
    }
  }
  function display(next) {
    grid=next
    meshes=[]
    view=null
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
    pos.checked=max>0
    neg.checked=min<0
    item('potential').hidden=!grid.potential
    range.value='.05'
    const initial=initialLevel(grid)
    level.value=String(initial)
    const peak=Math.max(Math.abs(min),Math.abs(max))
    const lower=min*max>0?Math.min(Math.abs(min),Math.abs(max)):0
    logMin=Math.log(Math.max(lower,initial/100))
    logMax=Math.log(Math.min(peak,initial*100))
    slider.disabled=!(logMax>logMin)
    const note=grid.atoms.length>2000?'超过 2,000 个原子，仅显示原子。':'骨架连线按原子距离推断。'
    $('.grid-note').textContent=[grid.note,note].filter(Boolean).join(' ')
    rebuild(true)
  }
  async function load(kind,file) {
    if(disposed || busy) return
    busy=true
    controls()
    message(kind==='cube'?'正在读取 Cube…':'请选择 .chk 或 .fchk 文件。生成网格可能需要一些时间。')
    try {
      let raw
      if(file) {
        if(!/\.(cub|cube)$/i.test(file.name)) throw Error('请选择 .cub 或 .cube 文件。')
        if(file.size>64*1024*1024) throw Error('Cube 文件超过 64 MiB。')
        raw=parseCube(await file.text(),file.name)
      } else raw=await invoke('choose_grid',{kind})
      if(disposed) return
      if(raw) display(prepareGrid(raw))
      else message('')
    } catch(error) {
      if(!disposed) message((error?.message || String(error))+(valid?' 仍显示上次载入的网格。':''),true)
    } finally {
      busy=false
      if(!disposed) controls()
    }
  }
  item('open').onclick=()=>invoke?load('cube'):item('file').click()
  item('file').onchange=e=>{
    const file=e.target.files?.[0]
    e.target.value=''
    if(file) load('cube',file)
  }
  item('generate').onclick=()=>load(item('kind').value)
  item('save').onclick=async()=>{
    if(!valid || busy || disposed) return
    busy=true
    controls()
    try {
      cancelAnimationFrame(frame)
      clearTimeout(settle)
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
    clearTimeout(delay)
    valid=false
    controls()
    delay=setTimeout(()=>rebuild(),70)
  }
  level.oninput=range.oninput=threshold
  slider.oninput=()=>{
    level.value=fmt(Math.exp(logMin+(logMax-logMin)*slider.valueAsNumber/1000))
    threshold()
  }
  pos.onchange=neg.onchange=()=>rebuild()
  opacity.oninput=()=>{
    $('output').value=opacity.value+'%'
    refresh(true)
  }
  atoms.onchange=()=>refresh()
  function fit() {
    if(valid) {
      view=fitView(grid,meshes)
      refresh()
    }
  }
  item('fit').onclick=canvas.ondblclick=fit
  function zoom(amount) {
    view.zoom=clamp(view.zoom*Math.exp(amount),.15,10)
    refresh(true)
  }
  canvas.onwheel=e=>{
    if(!valid || busy) return
    e.preventDefault()
    zoom(clamp(-e.deltaY*(e.deltaMode ? .06 : .0015),-.45,.45))
  }
  canvas.onpointerdown=e=>{
    if(!valid || busy || e.button!==0 || !e.isPrimary) return
    drag={id:e.pointerId,x:e.clientX,y:e.clientY,pan:e.shiftKey}
    canvas.setPointerCapture(e.pointerId)
  }
  canvas.onpointermove=e=>{
    if(!valid || !drag || drag.id!==e.pointerId) return
    const x=e.clientX-drag.x,y=e.clientY-drag.y
    drag.x=e.clientX
    drag.y=e.clientY
    if(drag.pan) {
      view.dx+=x/canvas.clientWidth
      view.dy+=y/canvas.clientHeight
    } else {
      view.yaw+=x*.011
      view.pitch+=y*.011
    }
    refresh(true)
  }
  canvas.onlostpointercapture=()=>{drag=null;refresh()}
  canvas.onkeydown=e=>{
    if(!valid || busy || e.ctrlKey || e.metaKey || e.altKey) return
    if(e.key==='Home') fit()
    else if(e.key==='+' || e.key==='=') zoom(.16)
    else if(e.key==='-') zoom(-.16)
    else if(e.key==='ArrowLeft') view.yaw-=.15
    else if(e.key==='ArrowRight') view.yaw+=.15
    else if(e.key==='ArrowUp') view.pitch-=.15
    else if(e.key==='ArrowDown') view.pitch+=.15
    else return
    e.preventDefault()
    refresh()
  }
  return ()=>{
    disposed=true
    observer.disconnect()
    cancelAnimationFrame(frame)
    clearTimeout(delay)
    clearTimeout(settle)
    grid=null
    meshes=[]
    root.remove()
  }
}
