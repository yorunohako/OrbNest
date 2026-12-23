import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'
import { buffer } from 'node:stream/consumers'
import { mount } from '../ui/grid-view.mjs'
import { isosurface } from '../ui/grid-mesh.mjs'
import { cameraRotation } from '../ui/navigation.mjs'

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright')
const ui = new URL('../ui/',import.meta.url)

function model() {
  const dims=[27,27,27], origin=[-3.25,-3.25,-3.25], axes=[[.25,0,0],[0,.25,0],[0,0,.25]]
  const atoms=[-.37,.37].map(x=>({atomicNumber:1,x,y:0,z:0}))
  const values=[],density=[],potential=[]
  for (let i=-13;i<=13;i++) for(let j=-13;j<=13;j++) for(let k=-13;k<=13;k++) {
    const x=i/4,y=j/4,z=k/4
    const f=Math.exp(-(x*x+y*y+z*z))
    values.push(x*f)
    density.push(.2*f)
    potential.push(.04*x)
  }
  return {dims,origin,axes,atoms,values,density,potential}
}

// Delay worker delivery independently of the calculation, including after cancellation.
function gridPanel(t,workers=true,camera={}) {
  const {density,potential,...field}=model()
  const node=()=>Object.assign(new EventTarget(),{
    value:'76',checked:true,clientWidth:170,clientHeight:128,classList:{toggle(){}},
    getBoundingClientRect(){return {left:20,top:30,width:this.clientWidth,height:this.clientHeight}},
    setPointerCapture(id){this.capture=id},releasePointerCapture(){this.capture=null},
    hasPointerCapture(id){return this.capture===id},focus(){},style:{},dataset:{},
    querySelector:select,remove(){},
    getContext(){return {
      createImageData:(w,h)=>({data:new Uint8ClampedArray(w*h*4)}),
      putImageData:({data})=>this.pixels=data,
      fillRect(){},fillText(){},arc(){},beginPath(){},fill(){},measureText:()=>({width:40}),
      createLinearGradient:()=>({addColorStop(){}})
    }}
  })
  const nodes=new Map()
  function select(key){
    if(!nodes.has(key)) nodes.set(key,Object.defineProperty(node(),'valueAsNumber',{get(){return Number(this.value)}}))
    return nodes.get(key)
  }
  const jobs=[],sources=[],cameras=[]
  class DeferredWorker {
    constructor(){jobs.push(this)}
    postMessage(data){this.data=data}
    terminate(){this.stopped=true}
    complete(){
      const {grid,levels}=this.data
      this.onmessage({data:{meshes:levels.map(n=>isosurface(grid,n))}})
    }
  }
  const fixture={next:{...field,kind:'homo',name:'private.fchk',orbital:2}}
  const globals={
    document:Object.assign(new EventTarget(),{createElement:node}),
    window:Object.assign(new EventTarget(),{__TAURI__:{core:{invoke:async()=>fixture.next}}}),
    ResizeObserver:class {observe(){} disconnect(){}},Worker:workers?DeferredWorker:undefined,
    devicePixelRatio:1,cancelAnimationFrame(){},requestAnimationFrame:()=>0
  }
  const prior=Object.getOwnPropertyDescriptors(globalThis)
  Object.assign(globalThis,globals)
  const item=id=>select('[data-grid-'+id+']')
  const mol={atoms:field.atoms.map(a=>({...a,element:'H'}))}
  const gridSession={}
  let dispose
  function reopen(current=mol) {
    dispose?.()
    nodes.clear()
    item('kind').value='homo'
    dispose=mount({replaceChildren(){}},{
      camera:{yaw:.4,pitch:.2,zoom:1,panX:3,panY:-5,x:0,y:0,z:0,...camera},
      mol:current,gridSession,onCamera:c=>cameras.push(c),
      exportImage:source=>sources.push(source)
    })
  }
  reopen()
  t.after(()=>{
    dispose()
    for(const key of Object.keys(globals)){
      if(prior[key]) Object.defineProperty(globalThis,key,prior[key])
      else delete globalThis[key]
    }
  })
  return {item,select,fixture,jobs,sources,cameras,node,dispose:()=>dispose(),reopen}
}

test('网格会话 · 重新判断坐标联动，恢复独立视角，不让旧选取或旧导出覆盖新网格',async t=>{
  const {item,fixture,jobs,sources,select,cameras,node,reopen}=gridPanel(t)
  await item('generate').onclick()
  jobs[0].complete()
  const turn=()=>item('canvas').onkeydown({key:'ArrowRight',preventDefault(){}})
  turn()
  assert.equal(cameras.length,1)
  await item('save').onclick()
  const original=fixture.next
  let resolve
  fixture.next=new Promise(r=>{resolve=r})
  const pending=item('generate').onclick()
  const moved={atoms:original.atoms.map(a=>({...a,element:'H',x:a.x+1}))}
  reopen(moved)
  assert.equal(sources[0].isCurrent(),false)
  assert.match(select('.grid-note').textContent,/独立/)
  turn()
  assert.equal(cameras.length,1)
  const pixels=async()=>{
    await item('save').onclick()
    const target=Object.assign(node(),{width:170,height:128})
    sources.at(-1).renderTo(target)
    return target.pixels
  }
  const rotated=await pixels()
  reopen(moved)
  assert.deepEqual(await pixels(),rotated)
  resolve({...original,name:'late.fchk'})
  await pending
  assert.equal(select('.grid-fileline span').textContent,original.name)
  assert.equal(jobs.length,1)
  reopen()
  turn()
  assert.equal(cameras.length,2)
})

test('网格会话 · 切页时停止旧提取，返回按最新等值重提，取消和错误不被清除',async t=>{
  const {item,jobs,reopen,fixture,sources,select}=gridPanel(t)
  await item('generate').onclick()
  item('level').value='0.17'
  item('level').oninput()
  reopen()
  assert.ok(jobs[0].stopped)
  jobs[0].complete()
  assert.equal(item('save').disabled,true)
  assert.deepEqual(jobs[1].data.levels,[.17,-.17])
  item('cancel').onclick()
  reopen()
  assert.equal(jobs.length,2)
  assert.equal(item('retry').hidden,false)
  item('retry').onclick()
  jobs[2].complete()
  await item('save').onclick()
  assert.match(sources[0].legend.items[0].label,/0\.17/)
  fixture.next={...fixture.next,kind:'density'}
  await item('generate').onclick()
  fixture.next=null
  await item('generate').onclick()
  reopen()
  assert.equal(item('save').disabled,true)
  assert.match(select('.grid-status').textContent,/上次/)
  item('retry').onclick()
  assert.equal(item('save').disabled,false)
})

test('网格交互 · 继承滚转和位移，滚轮锚定指针，导出保留相位方向',async t=>{
  const {item,jobs,sources,cameras,node}=gridPanel(t,true,{yaw:0,pitch:0,roll:Math.PI/2})
  await item('generate').onclick()
  jobs[0].complete()
  const canvas=item('canvas')
  canvas.dispatchEvent(Object.assign(new Event('wheel',{cancelable:true}),
    {clientX:125,clientY:80,deltaY:-90,deltaMode:0}))
  const camera=cameras.at(-1)
  assert.ok(camera?.zoom>1)
  assert.equal(camera.roll,Math.PI/2)
  // Cursor offset from the canvas centre is (20, -14), initial pan (3, -5).
  assert.ok(Math.abs(17*camera.zoom+camera.panX-20)<1e-8)
  assert.ok(Math.abs(-9*camera.zoom+camera.panY+14)<1e-8)
  await item('save').onclick()
  const target=Object.assign(node(),{width:340,height:256})
  sources[0].renderTo(target,{background:'transparent'})
  const at=y=>{
    const x=Math.round(170+2*camera.panX), row=Math.round(128+2*camera.panY+y)
    const offset=4*(row*340+x)
    return target.pixels[offset+2]-target.pixels[offset]
  }
  assert.ok(at(43)>30 && at(-43)<-30)
  canvas.onkeydown({key:'Home',preventDefault(){}})
  assert.equal(cameras.at(-1).roll,0)
  assert.equal(sources[0].isCurrent(),false)
})

test('网格交互 · 中键平移、右键滚转和左键自由旋转，提取中与卸载后不写回',async t=>{
  const {item,jobs,cameras,dispose}=gridPanel(t)
  const canvas=item('canvas')
  function drag(button,dx,dy,shiftKey=false,startY=0) {
    function send(type,x,y,buttons) {
      canvas.dispatchEvent(Object.assign(new Event(type,{cancelable:true}),{pointerId:1,
        isPrimary:true,pointerType:'mouse',button,buttons,shiftKey,clientX:105+x,clientY:94+y}))
    }
    const mask=[1,4,2][button]
    send('pointerdown',0,startY,mask)
    send('pointermove',dx,dy+startY,mask)
    send('pointerup',dx,dy+startY,0)
  }
  await item('generate').onclick()
  drag(1,24,18)
  assert.equal(cameras.length,0)
  jobs[0].complete()
  drag(1,24,18)
  assert.equal(cameras.at(-1).panX,27)
  assert.equal(cameras.at(-1).panY,13)
  drag(0,-24,-18,true)
  assert.equal(cameras.at(-1).panX,3)
  assert.equal(cameras.at(-1).panY,-5)
  drag(2,20,0,false,-37)
  assert.ok(cameras.at(-1).roll>0)
  drag(2,20,0,false,27)
  assert.ok(Math.abs(cameras.at(-1).roll)<1e-9)
  drag(0,20,15)
  assert.notEqual(cameras.at(-1).yaw,.4)
  dispose()
  const count=cameras.length
  drag(1,24,18)
  assert.equal(cameras.length,count)
})

test('等值面横向转动以滚转后的屏幕为基准，方向键和同角度拖动一致，F 可复位',async t=>{
  const {item,jobs,cameras}=gridPanel(t,true,{roll:Math.PI/2})
  await item('generate').onclick()
  jobs[0].complete()
  const canvas=item('canvas')
  const key=k=>canvas.onkeydown({key:k,preventDefault(){}})
  key('ArrowRight')
  const matrix=cameraRotation(cameras.at(-1))
  key('ArrowLeft')
  const initial=cameraRotation(cameras.at(-1))
  for(let i=0;i<3;i++) {
    // A horizontal drag cannot change the screen-space height of any vector.
    assert.ok(Math.abs(matrix[3+i]-initial[3+i])<1e-10)
  }
  for (const [type,dx] of [['pointerdown',0],['pointermove',.13],['pointerup',.13]]) {
    canvas.dispatchEvent(Object.assign(new Event(type,{cancelable:true}),{
      pointerId:1,button:0,clientX:105+dx*canvas.clientHeight/Math.PI,clientY:94}))
  }
  const dragged=cameraRotation(cameras.at(-1))
  assert.ok(dragged.every((v,i)=>Math.abs(v-matrix[i])<1e-10))
  for(const k of ['f','F']) {
    key('ArrowDown')
    key(k)
    const reset=cameras.at(-1)
    assert.deepEqual([reset.roll,reset.panX,reset.panY,reset.zoom],[0,0,0,1])
    key('Home')
    assert.deepEqual(reset,cameras.at(-1))
  }
})

test('网格交互 · 调参、取消与换来源后旧线程不能覆盖新画面或导出',async t=>{
  const {item,fixture,jobs,sources,node,cameras}=gridPanel(t)
  await item('generate').onclick()
  assert.equal(jobs.length,1)
  jobs[0].onmessage({data:{progress:.5}})
  assert.equal(item('progress').value,.5)
  assert.equal(item('save').disabled,true)
  item('cancel').onclick()
  assert.ok(jobs[0].stopped)
  jobs[0].complete()
  assert.equal(item('save').disabled,true)
  item('retry').onclick()
  jobs[1].complete()
  assert.equal(item('save').disabled,false)
  item('canvas').onkeydown({key:'ArrowRight',preventDefault(){}})
  const start=cameraRotation({yaw:.4,pitch:.2}),right=cameraRotation(cameras.at(-1))
  assert.ok(Math.abs(right[0]-(Math.cos(.13)*start[0]+Math.sin(.13)*start[6]))<1e-8)
  assert.equal(cameras.at(-1).panY,-5)
  for(const [key,zoom] of [['+',8],['-',.1]]) {
    for(let i=0;i<32;i++) item('canvas').onkeydown({key,preventDefault(){}})
    assert.equal(cameras.at(-1).zoom,zoom)
  }
  item('canvas').onkeydown({key:'Home',preventDefault(){}})
  await item('save').onclick()
  const old=sources[0]
  assert.ok(old.isCurrent())
  assert.doesNotMatch(JSON.stringify(old.legend),/private/)
  const target=Object.assign(node(),{width:320,height:256})
  await old.renderTo(target,{background:'transparent'})
  assert.equal(target.pixels[3],0)
  assert.equal(target.pixels.length,320*256*4)
  item('level').value='0.15'
  item('level').oninput()
  assert.equal(old.isCurrent(),false)
  await assert.rejects(async()=>old.renderTo(target,{background:'transparent'}))
  assert.equal(item('save').disabled,true)
  await wait(90)
  item('level').value='0.22'
  item('level').oninput()
  await wait(90)
  assert.ok(jobs[2].stopped)
  jobs[3].complete()
  const current=item('canvas').pixels
  jobs[2].complete()
  assert.deepEqual(item('canvas').pixels,current)
  await item('save').onclick()
  assert.match(JSON.stringify(sources[1].legend),/0\.22/)
  fixture.next={...fixture.next,kind:'lumo'}
  await item('generate').onclick()
  assert.equal(sources[1].isCurrent(),false)
  assert.equal(item('save').disabled,true)
})

test('网格交互 · Worker 不可用时可中止并重试，错位原子不传相机',async t=>{
  const {item,fixture,cameras,sources}=gridPanel(t,false)
  fixture.next.atoms[0].x+=.2
  await item('generate').onclick()
  item('cancel').onclick()
  assert.ok(item('save').disabled)
  item('retry').onclick()
  for(let i=0;i<60 && item('save').disabled;i++) await wait(10)
  assert.equal(item('save').disabled,false)
  item('canvas').onkeydown({key:'ArrowRight',preventDefault(){}})
  assert.deepEqual(cameras,[])
  await item('save').onclick()
  assert.ok(sources[0].isCurrent())
})

test('网格交互 · 两张 Cube 必须逐轴及逐原子一致，失配时不可导出旧图',async t=>{
  const {item,select,fixture,jobs,sources,reopen}=gridPanel(t)
  const {density,potential,...field}=model()
  fixture.next={...field,values:density,name:'rho.cube',kind:'cube'}
  await item('open').onclick()
  jobs[0].complete()
  await item('save').onclick()
  const esp={...field,values:potential,name:'potential.cube',kind:'cube'}
  for(const change of [
    {origin:[-3,-3.25,-3.25]}, {axes:[field.axes[1],field.axes[0],field.axes[2]]},
    {atoms:[...field.atoms].reverse()}, {atoms:field.atoms.map(a=>({...a,atomicNumber:2}))}
  ]) {
    fixture.next={...esp,...change}
    await item('map').onclick()
    assert.match(select('.grid-status').textContent,/不一致|不匹配/)
    assert.equal(sources[0].isCurrent(),false)
    assert.equal(item('save').disabled,true)
    assert.equal(jobs.length,1)
  }
  fixture.next=esp
  await item('map').onclick()
  jobs[1].complete()
  await item('save').onclick()
  assert.equal(sources[1].legend.gradient,true)
  assert.deepEqual(sources[1].legend.items.map(x=>x.label),['−0.05','0','+0.05'])
  assert.match(sources[1].legend.title,/0\.001/)
  item('range').value='0.008'
  item('range').oninput()
  reopen()
  await item('save').onclick()
  assert.equal(jobs.length,2)
  assert.equal(select('.grid-fileline span').textContent,'rho.cube · potential.cube')
  assert.deepEqual(sources[2].legend.items.map(x=>x.label),['−0.008','0','+0.008'])
})

test('网格交互 · 同名新网格替换慢请求，旧相位不能越过来源边界',async t=>{
  const {item,fixture,jobs,sources}=gridPanel(t)
  await item('generate').onclick()
  item('kind').value='density'
  fixture.next={...fixture.next,kind:'density',orbital:undefined,values:model().density}
  await item('generate').onclick()
  assert.ok(jobs[0].stopped)
  jobs[0].complete()
  assert.ok(item('save').disabled)
  jobs[1].complete()
  await item('save').onclick()
  assert.equal(sources[0].legend.items[0].key,'density')
  assert.match(sources[0].legend.items[0].label,/0\.001/)
  item('opacity').value='42'
  item('opacity').oninput()
  assert.equal(sources[0].isCurrent(),false)
  await item('save').onclick()
  const target={width:256,height:256,getContext:()=>({
    createImageData:(w,h)=>({data:new Uint8ClampedArray(4*w*h)}),
    putImageData:({data})=>target.pixels=data
  })}
  sources[1].renderTo(target,{background:'transparent',colors:{density:'#00ff00'}})
  assert.ok(target.pixels.some((v,i,p)=>i%4===3 && v===107 && p[i-2]>p[i-3]+30))
})

const colors = page=>page.locator('[data-grid-canvas]').evaluate(c=>{
  // Only sample the 3D area. Text antialiasing in the legend can contain RGB fringes.
  const d=c.getContext('2d').getImageData(0,0,c.width,c.height-Math.ceil(30*c.height/c.clientHeight)).data
  let red=0,blue=0,ink=0
  for(let p=0;p<d.length;p+=4){
    if(d[p]-d[p+2]>35) red++
    if(d[p+2]-d[p]>35) blue++
    if(d[p]<210 || d[p+1]<210 || d[p+2]<210) ink++
  }
  return {red,blue,ink}
})

test('离线电子结构等值面与本机接口',async t=>{
  const browser=await chromium.launch({headless:true,args:['--disable-background-networking','--disable-webgl'],
    channel:'msedge', executablePath:process.env.EDGE_PATH})
  t.after(()=>browser.close())
  async function open(t,native,workbench=false) {
    const viewport=workbench?{width:1360,height:860}:{width:940,height:620}
    const p=await browser.newPage({offline:true,viewport,deviceScaleFactor:workbench?1:1.5,reducedMotion:'reduce'})
    p.setDefaultTimeout(5000)
    t.after(()=>p.close())
    const errors=[]
    p.on('pageerror',e=>errors.push(e.message))
    t.after(()=>assert.deepEqual(errors,[]))
    await p.route('**/*',route=>{
      const {origin,pathname}=new URL(route.request().url())
      if(origin!=='http://localhost') return route.abort()
      if(pathname==='/')return route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8">'+
        '<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/grid-view.css">'+
        '<div id="entry" style="width:690px;height:560px;overflow:auto;background:white"></div>'})
      if(!/^\/[\w-]+\.(?:mjs|css|html|svg)$/.test(pathname))return route.abort()
      return route.fulfill({path:fileURLToPath(new URL(pathname.slice(1),ui))})
    })
    if(workbench) {
      await p.goto('http://localhost/index.html?workbenchTest&software')
      await p.locator('body[data-ready=yes] #new').waitFor()
      return p
    }
    await p.goto('http://localhost/')
    await p.evaluate(async({native,data})=>{
      const {mount}=await import('/grid-view.mjs')
      window.calls=[]
      window.notices=[]
      if(native)window.__TAURI__={core:{async invoke(cmd,args){
        calls.push([cmd,args])
        if(window.pending)await new Promise(resolve=>window.finish=resolve)
        if(window.rejectOpen)throw '网格文件错误'
        if(window.cancelOpen)return null
        const {kind}=args
        const {density,potential,...g}=data
        if(kind==='esp'||kind==='density')g.values=density
        if(kind==='esp')g.potential=potential
        return {...g,name:'user <img src=x>.fchk',kind,orbital:kind==='homo'?7:undefined}
      }}}
      window.cleanup=mount(document.querySelector('#entry'),{
        record:null,files:[],file:null,notify:m=>notices.push(m),
        saveImage:(name,c)=>{
          const header=c.getContext('2d').getImageData(0,0,c.width,36).data
          window.saved={name,png:c.toDataURL().startsWith('data:image/png;base64,'),w:c.width,h:c.height,
            label:header.some((v,i)=>i%4===0 && v<100)}
        }
      })
    },{native,data:model()})
    return p
  }
  const ready=p=>p.waitForFunction(()=>!document.querySelector('[data-grid-save]').disabled)
  await t.test('科研页签与建模往返保留 Cube、参数、视角及导出，换项目清空',async t=>{
    const p=await open(t,false,true)
    const workers=[]
    p.on('worker',w=>workers.push(w.url()))
    const start=async()=>{
      await p.evaluate(()=>__workbenchTest.openPreset('solvGlycerol'))
      await p.click('[data-page=research]')
      await p.click('[data-r-tab=grid]')
      await p.locator('[data-grid-open]').waitFor()
    }
    await start()
    const project=await p.evaluate(()=>__workbenchTest.getProject())
    const g=model(), numbers={H:1,C:6,O:8}
    const atoms=project.steps[0].mol.atoms
    const text=['test','offline',atoms.length+' '+g.origin.join(' '),...g.axes.map(row=>'-27 '+row.join(' ')),
      ...atoms.map(a=>[numbers[a.element],0,a.x,a.y,a.z].join(' ')),g.values.join(' ')].join('\n')
    await p.setInputFiles('[data-grid-file]',{name:'session.cube',mimeType:'text/plain',buffer:Buffer.from(text)})
    await ready(p)
    await p.fill('[data-grid-level]','0.12')
    await ready(p)
    await p.uncheck('[data-grid-neg]')
    await p.uncheck('[data-grid-atoms]')
    await p.locator('[data-grid-opacity]').press('Home')
    const camera=()=>p.evaluate(()=>__workbenchTest.view.getCamera())
    const initial=await camera()
    await p.locator('[data-grid-canvas]').press('ArrowRight')
    assert.notEqual((await camera()).yaw,initial.yaw)
    const pixels=()=>p.locator('[data-grid-canvas]').evaluate(c=>c.toDataURL())
    const before=await pixels(), count=workers.length
    for(const [away,back] of [['[data-r-tab=spin]','[data-r-tab=grid]'],['[data-page=build]','[data-page=research]']]) {
      await p.click(away)
      await p.click(back)
      assert.equal(await p.locator('.grid-fileline span').textContent(),'session.cube')
      await ready(p)
      assert.equal(await p.inputValue('[data-grid-level]'),'0.12')
      assert.equal(await p.inputValue('[data-grid-opacity]'),'10')
      assert.equal(await p.isChecked('[data-grid-neg]'),false)
      assert.equal(await p.isChecked('[data-grid-atoms]'),false)
      assert.ok(await pixels()===before,'返回后的朝向、缩放和表面应一致')
      assert.equal(workers.length,count)
    }
    await p.click('[data-grid-save]')
    await p.uncheck('[data-figure-lock]')
    await p.fill('[data-figure-width]','640')
    await p.fill('[data-figure-height]','480')
    await p.check('[data-figure-transparent]')
    await p.uncheck('[data-figure-legend]')
    const [file]=await Promise.all([p.waitForEvent('download'),p.click('[data-figure-save]')])
    const png=await buffer(await file.createReadStream())
    const {width,height,data}=createRequire(import.meta.url)('pngjs').PNG.sync.read(png)
    assert.deepEqual([width,height],[640,480])
    const alpha=data.filter((_,i)=>i%4===3)
    assert.deepEqual(new Set(alpha),new Set([0,26]))
    await p.click('[data-page=build]')
    await p.evaluate(()=>__workbenchTest.view.setCamera({panX:37,roll:.45}))
    await p.click('[data-page=research]')
    await p.locator('[data-grid-canvas]').press('+')
    assert.equal((await camera()).panX,37)
    assert.equal((await camera()).roll,.45)
    assert.deepEqual(await p.evaluate(()=>__workbenchTest.getProject()),project)
    await start()
    assert.ok(await p.isHidden('.grid-fileline'))
    assert.ok(await p.isDisabled('[data-grid-save]'))
    assert.equal(await p.inputValue('[data-grid-level]'),'0.02')
  })
  await t.test('从检查点生成，旋转缩放和阈值变化更新像素，PNG 可导出', async t=>{
    const p=await open(t,true)
    const generate=p.locator('[data-grid-generate]')
    await p.selectOption('[data-grid-kind]','homo')
    await generate.click()
    await ready(p)
    assert.deepEqual(await p.evaluate(()=>calls),[['choose_grid',{kind:'homo'}]])
    assert.equal(await p.locator('img').count(),0)
    assert.ok(await p.locator('#entry').evaluate(e=>e.scrollWidth<=e.clientWidth))
    const before=await colors(p)
    assert.ok(before.red>1500 && before.blue>1500)
    await p.uncheck('[data-grid-neg]')
    const onlyPositive=await colors(p)
    assert.ok(onlyPositive.blue>1500 && onlyPositive.red===0, JSON.stringify(onlyPositive))
    await p.check('[data-grid-neg]')
    const box=await p.locator('[data-grid-canvas]').boundingBox()
    const x=box.x+box.width/2,y=box.y+box.height/2
    await p.mouse.move(x,y)
    await p.mouse.down()
    await p.mouse.move(x+97,y+17,{steps:4})
    await p.mouse.up()
    await p.waitForTimeout(150)
    const rotated=await colors(p)
    assert.notDeepEqual(before,rotated)
    await p.mouse.wheel(0,220)
    await p.waitForTimeout(180)
    assert.ok((await colors(p)).ink<rotated.ink)
    await p.click('[data-grid-fit]')
    await p.fill('[data-grid-level]','0.22')
    await ready(p)
    assert.ok((await colors(p)).ink<before.ink)
    await p.click('[data-grid-save]')
    const saved=await p.evaluate(()=>window.saved)
    assert.ok(saved.png && saved.w>410 && saved.h>300)
    assert.ok(saved.label, 'PNG 需包含网格类型与轨道说明')
    assert.match(saved.name,/\.png$/)
    assert.doesNotMatch(saved.name,/[\\/:*?"<>|]/)
    await p.fill('[data-grid-level]','3')
    await p.waitForFunction(()=>document.querySelector('[data-grid-save]').disabled)
    await p.locator('[data-grid-canvas]').waitFor({state:'hidden'})
    await p.fill('[data-grid-level]','0.02')
    await ready(p)
    await p.locator('[data-grid-atoms]').uncheck()
    await p.selectOption('[data-grid-kind]','esp')
    await generate.click()
    await ready(p)
    const mapped=await colors(p)
    assert.ok(mapped.red>2000 && mapped.blue>2000)
    await p.fill('[data-grid-range]','0.005')
    await ready(p)
    assert.ok((await colors(p)).blue>mapped.blue)
    await p.setViewportSize({width:1360,height:840})
    await p.locator('#entry').evaluate(e=>e.style.width='1310px')
    await p.waitForFunction(()=>document.querySelector('[data-grid-canvas]').clientWidth>800)
    assert.ok(await p.locator('#entry').evaluate(e=>e.scrollWidth<=e.clientWidth))
  })
  await t.test('五类检查点网格与 α、β 轨道采用对应的命令参数',async t=>{
    const p=await open(t,true)
    const kinds=['homo','lumo','betaHomo','betaLumo','density','spin','esp']
    for (const kind of kinds) {
      await p.selectOption('[data-grid-kind]', kind)
      await p.click('[data-grid-generate]')
      await ready(p)
      assert.equal(await p.isVisible('[data-grid-potential]'),kind==='esp')
      assert.equal(await p.isVisible('[data-grid-neg]'),!['esp','density'].includes(kind))
    }
    assert.deepEqual(await p.evaluate(()=>calls),kinds.map(kind=>['choose_grid',{kind}]))
  })
  await t.test('取消、异常与卸载后的慢请求不会污染原图和其他页面',async t=>{
    const p=await open(t,true)
    await p.click('[data-grid-open]')
    await ready(p)
    const initial=await colors(p)
    await p.evaluate(()=>{window.cancelOpen=true})
    await p.click('[data-grid-open]')
    await ready(p)
    assert.deepEqual(await colors(p),initial)
    await p.evaluate(()=>{window.rejectOpen=true})
    await p.click('[data-grid-open]')
    await p.waitForFunction(()=>document.body.innerText.includes('网格文件错误'))
    assert.deepEqual(await colors(p),initial)
    await p.evaluate(()=>{window.rejectOpen=window.cancelOpen=false;window.pending=true})
    await p.click('[data-grid-open]')
    assert.ok(await p.isDisabled('[data-grid-generate]'))
    await p.evaluate(()=>{cleanup();document.querySelector('#entry').textContent='已切页';window.finish()})
    await p.waitForTimeout(90)
    assert.equal(await p.locator('#entry').innerText(),'已切页')
  })
  await t.test('无日志、无 WebGL 和无原生接口时仍可读入单轨道 Cube',async t=>{
    const p=await open(t,false)
    const g=model()
    const text=['test','offline','-2 '+g.origin.join(' '),...g.axes.map(row=>'-27 '+row.join(' ')),
      '1 0 -0.37 0 0','1 0 0.37 0 0','1 7',g.values.join(' ')].join('\n')
    await p.setInputFiles('[data-grid-file]',{name:'orbital.cube',mimeType:'text/plain',buffer:Buffer.from(text)})
    await ready(p)
    const {red,blue}=await colors(p)
    assert.ok(red>1500 && blue>1500)
    assert.ok(await p.isDisabled('[data-grid-generate]'))
    await p.setInputFiles('[data-grid-file]',{name:'truncated.cube',mimeType:'text/plain',buffer:Buffer.from(text.slice(0,-200))})
    await p.waitForFunction(()=>document.body.innerText.includes('仍显示上次载入的网格'))
    assert.match(await p.locator('.grid-fileline').innerText(),/orbital\.cube/)
    await p.setInputFiles('[data-grid-file]',{name:'zero.cube',mimeType:'text/plain',
      buffer:Buffer.from(text.replace(g.values.join(' '),g.values.map(()=>0).join(' ')))})
    await p.waitForFunction(()=>document.body.innerText.includes('常数'))
    assert.ok(await p.isDisabled('[data-grid-save]'))
    assert.ok(await p.isHidden('[data-grid-canvas]'))
  })
})
