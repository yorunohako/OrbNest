import test from 'node:test'
import assert from 'node:assert/strict'
import { mountBasic } from '../ui/basic-view.mjs'
import { editMolecule } from '../ui/builder-core.mjs'

const glycerol = editMolecule({atoms:[], bonds:[]}, {type:'fragment', fragment:'solvGlycerol'})
const oxygen = {id:'O1', element:'O', x:-1, y:0, z:0}
const carbon = {id:'C2', element:'C', x:1, y:0, z:0}
const pair = {atoms:[oxygen, carbon], bonds:[{a:'O1', b:'C2', order:1}]}

function canvas(gl = null) {
  const labels = [], events = {}, frames = []
  const ctx = new Proxy({
    createImageData(width,height) { return {width,height,data:new Uint8ClampedArray(4*width*height)} },
    putImageData(frame) { frames[0] = frame },
    measureText(text) { return {width:text.length * 7} },
    fillText(text) { labels.push(text) }
  }, {get:(t,k) => t[k] ?? (() => {})})
  return {
    style:{}, labels, events, frames, setAttribute(){}, remove(){}, focus(){}, setPointerCapture(){},
    addEventListener(event, handler){ events[event] = handler },
    getBoundingClientRect(){ return {left:10,top:10} },
    getContext(kind){ return kind === '2d' ? ctx : gl },
    pixel(x,y) {
      const {width,data} = frames[0], start = 4*(width*Math.floor(y)+Math.floor(x))
      return [...data.subarray(start,start+4)]
    }
  }
}

async function mount({gl, width=360, height=300, dpr=1, ...options}={}) {
  const changes = [], backends = []
  const doc = {
    createElement: () => canvas(gl),
    defaultView:{devicePixelRatio:dpr,ResizeObserver:class {observe(){} disconnect(){}}}
  }
  const el = {ownerDocument:doc,clientWidth:width,clientHeight:height,replaceChildren(c){ this.screen=c }}
  const view = await mountBasic(el, {forceSoftware:!gl,onChange:m=>changes.push(m),onBackend:b=>backends.push(b), ...options})
  function click(x,y) {
    for (const type of ['pointerdown','pointerup']) {
      el.screen.events[type]({button:0,pointerId:1,clientX:x+10,clientY:y+10})
    }
  }
  return {view,screen:el.screen,el,click,changes,backends}
}

test('甘油 15° 在高分屏取前方 H12。测量和画笔与可见表面一致，投影仍有 H9',async () => {
  const {view,screen,click,changes} = await mount({width:640,height:480,dpr:2.5})
  view.setMolecule(glycerol)
  view.setCamera({yaw:Math.PI/12})
  const points = view.projectAtoms()
  for (const i of [8,11]) assert.ok(Math.hypot(points[i].x-334,points[i].y-272) < points[i].r)
  assert.ok(points[11].z < points[8].z)
  assert.deepEqual(view.pick(334,272),{id:glycerol.atoms[11].id})
  view.setTool('measure')
  click(334,272)
  assert.ok(screen.labels.some(s => s.includes('H12')))
  view.setTool('draw')
  click(334,272)
  assert.equal(changes[0].atoms[11].element,'C')
  assert.equal(changes[0].atoms[8].element,'H')
})

test('软件四模式几何和命中一致，键交叉按深度取前方，空白才吸附',async () => {
  const {view,screen} = await mount()
  assert.equal(view.backend(),'software')
  view.setMolecule(pair)
  const radii = []
  for (const mode of ['space','ball','stick','wire']) {
    view.setDisplay({mode})
    const [p] = view.projectAtoms()
    radii.push(p.r)
    assert.deepEqual(view.pick(p.x,p.y),{id:'O1'})
    assert.equal(screen.pixel(2*p.x,2*p.y)[3],255)
    const hit = view.pick(180,150)
    if (mode === 'space') assert.ok(hit.id)
    else assert.deepEqual(hit,{bond:pair.bonds[0]})
    assert.equal(view.pick(0,0),null)
    assert.equal(view.pick(NaN,150),null)
    assert.equal(view.pick(-1,p.y),null)
  }
  assert.ok(radii.slice(1).every((r,i)=>r<radii[i]))
  const [p] = view.projectAtoms()
  assert.deepEqual(view.pick(p.x-p.r-3,p.y),{id:'O1'})
  assert.equal(view.pick(p.x-p.r-7,p.y),null)
  const atoms = [[-1,0,1],[1,0,1],[0,1,-1],[0,-1,-1],[0,0,-2]]
    .map(([x,y,z],i)=>({id:'C'+i,element:'C',x,y,z}))
  const bonds = [{a:'C0',b:'C1',order:1},{a:'C2',b:'C3',order:1}]
  view.setMolecule({atoms,bonds})
  for (const mode of ['ball','wire','stick']) {
    view.setDisplay({mode})
    assert.deepEqual(view.pick(180,150),{bond:bonds[0]})
  }
})

test('透视和正交在旋转平移后仍能反投影，预览不移动相机、不提交、可取消',async () => {
  const {view,changes} = await mount()
  view.setMolecule(pair)
  view.setCamera({yaw:.4,pitch:-.2,zoom:1.2,panX:6,panY:-7})
  const saved = view.getCamera()
  let count = 0
  const unsubscribe = view.subscribe(()=>count++)
  for (const projection of ['perspective','orthographic']) {
    view.setDisplay({projection})
    const before = view.projectAtoms()
    assert.equal(before[0].r > before[1].r,projection==='perspective')
    const point = view.unproject(before[0].x+20,before[0].y-10,before[0].z)
    const preview = structuredClone(pair)
    Object.assign(preview.atoms[0],point)
    view.previewMolecule(preview)
    const [projected] = view.projectAtoms()
    assert.ok(Math.abs(projected.x-before[0].x-20)<1e-6)
    assert.ok(Math.abs(projected.y-before[0].y+10)<1e-6)
    assert.deepEqual(view.pick(projected.x,projected.y),{id:'O1'})
    assert.deepEqual(view.getMolecule(),pair)
    assert.deepEqual(view.getCamera(),saved)
    view.previewMolecule(null)
    assert.deepEqual(view.projectAtoms(),before)
  }
  assert.ok(count>0)
  unsubscribe()
  const n = count
  view.reset()
  assert.equal(n,count)
  assert.deepEqual(changes,[])
  assert.throws(()=>view.setDisplay({colors:{C:'bad'}}))
  assert.throws(()=>view.setCamera({yaw:Infinity}))
  assert.deepEqual(view.getDisplay().colors,{})
})

test('按目标像素重绘，透明角点、元素颜色、测量和视角均可复核，导出不改屏幕',async () => {
  const {view,click} = await mount()
  view.setMolecule(pair)
  view.setDisplay({colors:{C:'#3266ee'},material:'matte'})
  view.setTool('measure')
  click(80,150)
  click(280,150)
  const saved = view.getCamera(), target = canvas()
  target.width = 1080
  target.height = 900
  await view.renderTo(target,{background:'transparent',labels:false,colors:{O:'#00ff00'}})
  assert.deepEqual(target.pixel(0,0),[0,0,0,0])
  assert.ok(target.pixel(240,450)[1]>200)
  assert.ok(target.pixel(840,450)[2]>190)
  assert.deepEqual(target.labels,[])
  await view.renderTo(target,{background:'#123456',labels:true})
  assert.deepEqual(target.pixel(0,0),[18,52,86,255])
  assert.ok(target.pixel(240,450)[0]>200)
  assert.ok(target.labels.some(s=>s.includes('2.000 Å')))
  assert.deepEqual(view.getCamera(),saved)
  assert.deepEqual(view.getDisplay().colors,{C:'#3266ee'})
  assert.deepEqual(view.pick(80,150),{id:'O1'})
})

function fakeGL(overrides) {
  return new Proxy({
    getShaderParameter:()=>true,getProgramParameter:()=>true,getError:()=>0,NO_ERROR:0,
    isContextLost:()=>false,getParameter:()=>16384,FRAMEBUFFER_COMPLETE:1,checkFramebufferStatus:()=>1,
    ...overrides
  },{get:(t,k)=>t[k]??(String(k).toUpperCase()===k ? 1 : ()=>({}))})
}

// Exercise the lifecycle independently of hardware availability. Real WebGL pixels
// and WEBGL_lose_context are checked in the desktop/browser integration test.
test('WebGL 上下文丢失回退，不丢预览、选区或撤销栈，恢复时重建资源',async () => {
  let draws = 0
  const gl = fakeGL({drawArraysInstanced(){ draws++ }})
  const {view,screen,click,backends} = await mount({gl})
  view.setMolecule(pair)
  assert.equal(view.backend(),'webgl2')
  assert.ok(draws>0)
  view.setTool('draw')
  click(180,50)
  view.setCamera({yaw:.25})
  view.highlight(['O1'])
  const saved = view.getCamera(), preview = view.getMolecule()
  preview.atoms[0].y = .25
  view.previewMolecule(preview)
  const points = view.projectAtoms()
  const gpu = view.getGLCanvas()
  screen.labels.length = 0
  gpu.events.webglcontextlost({preventDefault(){}})
  assert.equal(view.backend(),'software')
  assert.ok(screen.labels.includes('O1'))
  assert.deepEqual(view.getCamera(),saved)
  assert.deepEqual(view.projectAtoms(),points)
  assert.equal(view.getMolecule().atoms.length,3)
  gpu.events.webglcontextrestored({})
  assert.equal(view.backend(),'webgl2')
  assert.deepEqual(backends.slice(-2),['software','webgl2'])
  view.previewMolecule(null)
  view.undo()
  assert.deepEqual(view.getMolecule(),pair)
  view.destroy()
})

test('只在辅助效果失败时保留 WebGL，主程序错误改用真实软件画面',async () => {
  for (const phase of ['effects','compile','draw']) {
    const errors = []
    const gl = fakeGL({
      checkFramebufferStatus:()=>phase==='effects' ? 0 : 1,
      getShaderParameter:()=>phase!=='compile',
      drawArraysInstanced() { if (phase==='draw') throw Error('device lost') }
    })
    const {view,screen} = await mount({gl,onError:msg=>errors.push(msg)})
    view.setMolecule(pair)
    view.setDisplay({material:'matte'})
    assert.equal(view.backend(),phase==='effects' ? 'webgl2' : 'software')
    if (phase==='effects') assert.match(errors[0],/阴影/)
    else {
      assert.match(errors.at(-1),/软件/)
      assert.ok(screen.pixel(160,300)[0]>200)
    }
    assert.deepEqual(view.pick(80,150),{id:'O1'})
    assert.deepEqual(view.getMolecule(),pair)
  }
})

test('材质、遮蔽和阴影会改变可见亮度，颜色设置可隔离和重置', async () => {
  const {view,screen} = await mount()
  view.setMolecule(glycerol)
  const pixels = () => screen.frames[0].data.slice()
  view.setDisplay({ao:false,shadows:false,material:'matte'})
  const flat = pixels()
  for (const patch of [{ao:true},{shadows:true},{material:'gloss'}]) {
    view.setDisplay({ao:false,shadows:false,material:'matte',...patch})
    const current = pixels()
    let different = 0
    for (let i=0;i<flat.length;i+=4) {
      if (Math.abs(current[i]-flat[i])>5) different++
      assert.equal(current[i+3],flat[i+3])
    }
    assert.ok(different>100)
  }
  const colors = {O:'#102030'}
  view.setDisplay({colors})
  colors.O='#405060'
  view.getDisplay().colors.O='#123456'
  assert.equal(view.getColors().O,'#102030')
  view.setDisplay({colors:{}})
  assert.equal(view.getColor('O'),'#f83536')
})

test('拒绝错误预览和不合规目标，取消后可继续正常操作', async () => {
  const {view,el,changes} = await mount()
  view.setMolecule(pair)
  const camera = view.getCamera()
  const invalid = structuredClone(pair)
  invalid.atoms.reverse()
  assert.throws(()=>view.previewMolecule(invalid),/预览/)
  assert.throws(()=>view.renderTo({width:8192,height:2050}),/16777216/)
  assert.throws(()=>view.renderTo({width:512,height:512,getContext:()=>null}),/导出/)
  assert.deepEqual(view.getMolecule(),pair)
  assert.deepEqual(view.getCamera(),camera)
  assert.deepEqual(changes,[])
  el.clientWidth = 0
  assert.equal(view.pick(80,150), null)
  el.clientWidth = 400
  assert.deepEqual(view.pick(100,150),{id:'O1'})
})

test('导航以 CSS 像素平移，键盘旋转与复位，通过 onCamera 共享视角',async () => {
  const cameras = []
  const {view,screen,changes} = await mount({dpr:2.5,onCamera:c=>cameras.push(c)})
  view.setMolecule(pair)
  const original = view.getCamera()
  const e = {clientX:50,clientY:50,button:0,pointerId:1,shiftKey:true}
  screen.events.pointerdown(e)
  screen.events.pointermove({...e,clientX:68,clientY:62})
  screen.events.pointerup({...e,clientX:68,clientY:62})
  const [p] = view.projectAtoms()
  assert.deepEqual([p.x,p.y],[98,162])
  assert.deepEqual(cameras.at(-1),{...original,panX:18,panY:12})
  const press = key => screen.events.keydown({key,preventDefault(){}})
  press('ArrowLeft')
  assert.ok(cameras.at(-1).yaw<0)
  press('+')
  assert.ok(cameras.at(-1).zoom>1)
  press('Home')
  assert.deepEqual(cameras.at(-1),original)
  assert.deepEqual(changes,[])
})
