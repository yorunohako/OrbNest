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
    value:'76',checked:true,clientWidth:170,clientHeight:128,classList:{add(){},toggle(){}},
    before(){},append(){},insertBefore(){},setAttribute(){},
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
  const jobs=[],sources=[],cameras=[],views=[],events=[]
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
    ResizeObserver:class {constructor(resize){fixture.resize=resize} observe(){} disconnect(){}},Worker:workers?DeferredWorker:undefined,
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
      exportImage:source=>sources.push(source),onView:v=>views.push(v),island:{push:e=>events.push(e)}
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
  return {item,select,fixture,jobs,sources,cameras,views,events,node,dispose:()=>dispose(),reopen}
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
    assert.deepEqual([reset.yaw,reset.pitch,reset.roll,reset.panX,reset.panY,reset.zoom],[-.25,.18,0,0,0,1])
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

test('网格交互 · 阈值连调保留旧图和色标，拒收旧进度和异常，完成绘图才允许导出',async t=>{
  const {item,select,fixture,jobs,sources,views}=gridPanel(t)
  const canvas=item('canvas'), picture=select('.grid-picture')
  const change=n=>{item('level').value=n;item('level').oninput()}
  await item('generate').onclick()
  jobs[0].complete()
  const before=canvas.pixels
  assert.equal(views.at(-1).linked,true)
  change('0.1')
  change('0.2')
  assert.equal(views.at(-1),null)
  assert.equal(canvas.hidden,false)
  assert.equal(canvas.pixels,before)
  assert.match(select('strong').textContent,/0\.02.*旧图/)
  assert.match(select('p').textContent,/0\.2/)
  await item('save').onclick()
  assert.equal(sources.length,0)
  await wait(90)
  assert.equal(jobs.length,2)
  assert.deepEqual(jobs[1].data.levels,[.2,-.2])
  change('0.123456789')
  await wait(90)
  jobs[2].onmessage({data:{progress:.31}})
  jobs[1].onmessage({data:{progress:.98}})
  jobs[1].onmessage({data:{error:'已过期'}})
  jobs[1].onmessageerror()
  jobs[1].complete()
  assert.equal(item('progress').value,.31)
  assert.equal(canvas.pixels,before)
  assert.equal(item('save').disabled,true)
  assert.match(select('p').textContent,/0\.123456789/)
  picture.clientWidth=0
  jobs[2].complete()
  assert.equal(item('save').disabled,true)
  assert.equal(canvas.pixels,before)
  picture.clientWidth=170
  fixture.resize()
  assert.equal(item('save').disabled,false)
  assert.notDeepEqual(canvas.pixels,before)
  assert.equal(select('.grid-empty').hidden,true)
  await item('save').onclick()
  assert.equal(sources[0].legend.items[0].label,'+0.123456789 a.u.')
  change('0.13')
  await wait(90)
  jobs[3].onmessage({data:{error:'提取失败'}})
  assert.equal(canvas.hidden,true)
  assert.equal(item('retry').hidden,false)
  assert.equal(item('save').disabled,true)
  assert.match(select('p').textContent,/提取失败/)
  item('retry').onclick()
  const context=canvas.getContext
  canvas.getContext=()=>null
  jobs[4].complete()
  assert.equal(canvas.hidden,true)
  assert.equal(item('save').disabled,true)
  assert.match(select('p').textContent,/绘图画布/)
  canvas.getContext=context
  item('retry').onclick()
  assert.equal(item('save').disabled,false)
  assert.equal(jobs.length,5)
})

test('网格交互 · 本地分片迟到、撤销和切页均不能恢复旧图，外观编辑不重启',async t=>{
  const {item,sources,select,reopen}=gridPanel(t,false)
  // Invoke cancelled callbacks deliberately to simulate a timer already dequeued.
  const queue=[]
  t.mock.method(globalThis,'setTimeout',fn=>{queue.push(fn);return queue.length})
  t.mock.method(globalThis,'clearTimeout',()=>{})
  const drain=()=>{
    for(let n=0;queue.length && n<100;n++) queue.shift()()
    assert.equal(queue.length,0)
  }
  const change=n=>{item('level').value=n;item('level').oninput()}
  await item('generate').onclick()
  drain()
  const before=item('canvas').pixels
  change('0.17')
  queue.shift()()
  const late=queue.shift()
  change('0.18')
  late()
  assert.equal(item('canvas').pixels,before)
  assert.equal(item('canvas').hidden,false)
  assert.match(select('p').textContent,/0\.18/)
  drain()
  await item('save').onclick()
  assert.equal(sources[0].legend.items[0].label,'+0.18 a.u.')
  change('0.21')
  queue.shift()()
  item('cancel').onclick()
  item('opacity').value='32'
  item('opacity').oninput()
  item('atoms').onchange()
  drain()
  reopen()
  assert.equal(queue.length,0)
  assert.equal(item('canvas').hidden,true)
  assert.equal(item('save').disabled,true)
  assert.match(select('p').textContent,/取消/)
  item('retry').onclick()
  drain()
  await item('save').onclick()
  assert.equal(sources[1].legend.items[0].label,'+0.21 a.u.')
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

test('网格交互 · 选回原轨道复用已绘制的面，不重启已取消的提取或绕过载入错误',async t=>{
  const {item,select,fixture,jobs,sources,reopen}=gridPanel(t)
  const choose=kind=>{item('kind').value=kind;item('kind').onchange()}
  await item('generate').onclick()
  jobs[0].complete()
  await item('save').onclick()
  const before=item('canvas').pixels
  choose('lumo')
  assert.equal(item('canvas').hidden,true)
  assert.match(select('p').textContent,/LUMO/)
  choose('homo')
  assert.equal(item('canvas').hidden,false)
  assert.deepEqual(item('canvas').pixels,before)
  assert.equal(item('save').disabled,false)
  assert.equal(sources[0].isCurrent(),false)
  assert.equal(jobs.length,1)
  item('level').value='.14'
  item('level').oninput()
  item('cancel').onclick()
  choose('betaHomo')
  choose('lumo')
  reopen()
  choose('homo')
  assert.match(select('p').textContent,/已取消/)
  assert.equal(item('save').disabled,true)
  assert.equal(item('retry').textContent,'重新提取')
  assert.equal(jobs.length,1)
  item('retry').onclick()
  jobs[1].complete()
  choose('lumo')
  fixture.next={...fixture.next,kind:'density'}
  await item('generate').onclick()
  choose('betaLumo')
  choose('homo')
  assert.equal(item('canvas').hidden,true)
  assert.equal(item('save').disabled,true)
  assert.match(select('.grid-status').textContent,/不一致/)
  item('retry').onclick()
  assert.equal(item('save').disabled,false)
  assert.equal(jobs.length,2)
})

test('网格交互 · 同名重载、切轨道和叠加 ESP 立即清屏，修正色阶与不透明度不重提',async t=>{
  const {item,fixture,jobs,sources,events}=gridPanel(t)
  const {density,potential,...field}=model()
  const canvas=item('canvas')
  await item('generate').onclick()
  jobs[0].complete()
  fixture.next={...fixture.next,orbital:3}
  const reload=item('generate').onclick()
  assert.equal(canvas.hidden,true)
  assert.equal(canvas.width,0)
  await reload
  assert.equal(canvas.hidden,true)
  jobs[1].complete()
  item('kind').value='lumo'
  item('kind').onchange()
  assert.equal(canvas.hidden,true)
  assert.equal(item('save').disabled,true)
  fixture.next={...field,kind:'cube',name:'same.cube',values:density}
  await item('open').onclick()
  assert.equal(events.length,1)
  assert.equal(events[0].text,'已载入 Cube')
  assert.equal(item('save').disabled,true)
  jobs[2].complete()
  fixture.next={...fixture.next,values:potential}
  const map=item('map').onclick()
  assert.equal(canvas.hidden,true)
  await map
  assert.equal(canvas.hidden,true)
  jobs[3].complete()
  const before=canvas.pixels
  item('level').value='.002'
  item('level').oninput()
  item('range').value='0.0004123456'
  item('range').oninput()
  item('opacity').value='42'
  item('opacity').oninput()
  assert.equal(canvas.pixels,before)
  assert.equal(canvas.hidden,false)
  assert.equal(item('save').disabled,true)
  await wait(90)
  jobs[4].complete()
  await item('save').onclick()
  assert.deepEqual(sources[0].legend.items.map(x=>x.label),['−0.0004123456','0','+0.0004123456'])
  for(const [key,value] of [['opacity','12'],['range','.005']]) {
    item(key).value='0'
    item(key).oninput()
    assert.equal(item('save').disabled,true)
    assert.equal(item(key).value,'0')
    item(key).value=value
    item(key).oninput()
    assert.equal(item('save').disabled,false)
  }
  assert.equal(jobs.length,5)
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
        '<link rel="stylesheet" href="/fine-slider.css">'+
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
    await p.getByRole('button',{name:'微调表面不透明度'}).click()
    await p.locator('[data-grid-opacity-slider]').press('Home')
    await p.getByRole('button',{name:'微调表面不透明度'}).click()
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
    const angles=({yaw,pitch,roll})=>[yaw,pitch,roll]
    await p.click('[data-r-view]')
    await p.click('[data-r-original]')
    assert.deepEqual(angles(await camera()),[0,0,0])
    await p.dblclick('[data-grid-canvas]')
    assert.deepEqual(angles(await camera()),[-.25,.18,0])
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
    await p.selectOption('[data-grid-kind]','lumo')
    assert.ok(await p.isHidden('[data-grid-canvas]'))
    await p.selectOption('[data-grid-kind]','homo')
    assert.ok(await p.isVisible('[data-grid-canvas]'))
    assert.ok(await p.isEnabled('[data-grid-save]'))
    assert.deepEqual(await colors(p),before)
    assert.equal(await p.evaluate(()=>calls.length),1)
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
  await t.test('线性精调默认收起，手输重设阈值窗口，拖动取消恢复原文，非法值不可被滑杆覆盖',async t=>{
    const p=await open(t,true)
    await p.click('[data-grid-generate]')
    await ready(p)
    const level=p.locator('[data-grid-level]'), slide=p.locator('[data-grid-slider]')
    const opacity=p.locator('[data-grid-opacity]'), percent=p.locator('[data-grid-opacity-slider]')
    assert.ok(await slide.isHidden() && await percent.isHidden())
    await level.fill('0.1000')
    await ready(p)
    await p.getByRole('button',{name:'微调等值面阈值'}).click()
    assert.equal(await level.inputValue(),'0.1000')
    const bounds=slider=>slider.evaluate(el=>[+el.min,+el.max])
    assert.deepEqual(await bounds(slide),[.05,.15])
    await level.fill('0.01200')
    await ready(p)
    assert.deepEqual(await bounds(slide),[.006,.018])
    const box=await slide.boundingBox()
    const thumb=box.x+box.width/2, mid=box.y+box.height/2
    await p.mouse.move(thumb,mid)
    await p.mouse.down()
    await p.mouse.move(thumb-(box.width-14)/4,mid)
    assert.ok(Math.abs(Number(await level.inputValue())-.009)<.0001)
    await p.evaluate(()=>window.dispatchEvent(new Event('blur')))
    await p.mouse.up()
    await ready(p)
    assert.equal(await level.inputValue(),'0.01200')
    await level.evaluate(input=>{
      input.value='0.019'
      input.dispatchEvent(new Event('input',{bubbles:true}))
      document.querySelector('[data-grid-cancel]').click()
    })
    assert.ok(await p.isVisible('[data-grid-retry]'))
    await p.mouse.move(thumb,mid)
    await p.mouse.down()
    await p.mouse.move(thumb+25,mid)
    assert.notEqual(await level.inputValue(),'0.019')
    await p.evaluate(()=>window.dispatchEvent(new Event('blur')))
    await p.mouse.up()
    assert.equal(await level.inputValue(),'0.019')
    assert.ok(await p.isVisible('[data-grid-retry]'))
    assert.match(await p.locator('.grid-empty').innerText(),/提取已取消/)
    await level.fill('-2')
    assert.ok(await slide.isHidden())
    assert.ok(await p.isDisabled('[data-grid-save]'))
    assert.equal(await level.inputValue(),'-2')
    await level.fill('0.02')
    await ready(p)
    await p.getByRole('button',{name:'微调表面不透明度'}).click()
    assert.deepEqual(await bounds(percent),[10,100])
    await percent.press('End')
    assert.equal(await opacity.inputValue(),'100')
    await opacity.fill('8')
    assert.ok(await percent.isHidden())
    assert.ok(await p.isDisabled('[data-grid-save]'))
    await opacity.fill('46')
    await ready(p)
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
    assert.ok(await p.isHidden('[data-grid-canvas]'))
    assert.ok(await p.isDisabled('[data-grid-save]'))
    await p.click('[data-grid-retry]')
    await ready(p)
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
    await p.waitForFunction(()=>document.body.innerText.includes('返回上次网格'))
    assert.ok(await p.isHidden('[data-grid-canvas]'))
    assert.match(await p.locator('.grid-fileline').innerText(),/orbital\.cube/)
    await p.setInputFiles('[data-grid-file]',{name:'zero.cube',mimeType:'text/plain',
      buffer:Buffer.from(text.replace(g.values.join(' '),g.values.map(()=>0).join(' ')))})
    await p.waitForFunction(()=>document.body.innerText.includes('常数'))
    assert.ok(await p.isDisabled('[data-grid-save]'))
    assert.ok(await p.isHidden('[data-grid-canvas]'))
  })
})
