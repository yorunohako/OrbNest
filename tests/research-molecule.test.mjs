import test from 'node:test'
import assert from 'node:assert/strict'
import { moleculeFrame, moleculeView } from '../ui/research-molecule.mjs'
import { camera, frame } from '../ui/gpu-scene.mjs'

// 记录真实画布调用，模拟 CSS 像素指针与 ResizeObserver，不引入浏览器运行依赖。
function mount(options = {},width=420,height=260) {
  const handlers = new Map(), picks = [], frames = []
  let resize, observer, removed = false, current, path, dash = []
  const ctx = {
    setTransform() {},
    fillRect() { current = { atoms:[],edges:[],labels:[],rings:[] }; frames.push(current) },
    beginPath() { path = {} },
    moveTo(x,y) { path.from = [x,y] },
    lineTo(x,y) { path.to = [x,y] },
    arc(x,y,r) { Object.assign(path,{ x,y,r }) },
    setLineDash(d) { dash = d },
    createRadialGradient() { return { addColorStop() {} } },
    fill() {
      if (typeof this.fillStyle === 'string') current.atoms.push({ ...path,color:this.fillStyle })
    },
    stroke() {
      if (path.to && !['white','#fff'].includes(this.strokeStyle)) current.edges.push({ ...path,dash })
      if (path.r && this.lineWidth === 2) current.rings.push(path)
    },
    strokeText() {}, measureText(s) { return { width:s.length*7 } },
    fillText(s) { current.labels.push(s) },
  }
  const canvas = {
    style:{}, clientWidth:width, clientHeight:height,
    setAttribute() {}, setPointerCapture() {}, releasePointerCapture() {}, getContext:() => ctx,
    getBoundingClientRect() { return { left:15,top:30,width:this.clientWidth,height:this.clientHeight } },
    addEventListener(name,f,{signal}) {
      handlers.set(name,f)
      signal.addEventListener('abort',() => handlers.delete(name))
    },
    remove() { removed = true },
  }
  const doc = {
    createElement:() => canvas,
    defaultView:{ devicePixelRatio:2, ResizeObserver:class {
      constructor(f) { resize = f }
      observe(el) { observer = el }
      disconnect() { observer = null }
    } },
  }
  canvas.ownerDocument=doc
  const host = { ownerDocument:doc,replaceChildren(el) { assert.equal(el,canvas) } }
  const view = moleculeView(host,{ onPick:i => picks.push(i),...options })
  function send(type,x,y,params={}) {
    handlers.get(type)?.({ type,button:0,pointerId:1,pointerType:'mouse',clientX:x+15,clientY:y+30,
      preventDefault() {}, stopPropagation() {}, ...params })
  }
  function drag(button,dx,dy,shiftKey=false) {
    const buttons=[1,4,2][button]
    send('pointerdown',100,100,{button,buttons,shiftKey})
    send('pointermove',100+dx,100+dy,{button:-1,buttons,shiftKey})
    send('pointerup',100+dx,100+dy,{button,buttons:0,shiftKey})
  }
  return {
    view,canvas,frames,picks,send,drag, latest:() => current,
    detached:() => removed && !observer && !handlers.size,
    click(p) { send('pointerdown',p.x,p.y); send('pointerup',p.x,p.y) },
    size(w,h) { canvas.clientWidth = w; canvas.clientHeight = h; resize() },
  }
}
const atom = (element,x,y=0,z=0) => ({ element,x,y,z })

test('科研页与建模采用同一正交投影，保留科研着色与图例，F 和 Home 均能复位', () => {
  const atoms=[atom('H',-.8,.3,.5),atom('O',.5,.8,-.6),atom('C',.7,-.5,0)]
  const colors=['red','blue','green']
  const v=mount({atoms,colors,labels:['H1','O2','C3']})
  const initial=v.view.getCamera()
  const check=()=>{
    const lens=camera({...frame(atoms),...v.view.getCamera()},420,260)
    atoms.forEach((a,i)=>{
      const p=v.latest().atoms.find(p=>p.color===colors[i]), expected=lens.project(a)
      assert.ok(Math.hypot(p.x-expected.x,p.y-expected.y)<1e-8)
    })
    assert.equal(v.latest().labels.length,3)
  }
  check()
  for(const key of ['F','f','Home']) {
    v.drag(1,-24,17)
    v.send('wheel',117,181,{deltaY:-155})
    v.drag(2,42,0)
    v.drag(0,-37,84)
    check()
    v.send('keydown',0,0,{key})
    assert.deepEqual(v.view.getCamera(),initial)
    check()
  }
  v.view.destroy()
})

test('移动后的轨迹帧按当前结构中心旋转，保持原屏幕位置和初帧倍率', () => {
  const v=mount({atoms:[atom('C',-1),atom('H',1)]})
  v.drag(1,40,-20)
  v.view.update({atoms:[atom('C',-.25,.4,-.3),atom('H',.95,.4,-.3)]})
  const center=()=>['x','y'].map(k=>v.latest().atoms.reduce((s,a)=>s+a[k]/2,0))
  const start=center()
  const radius=()=>Math.max(...v.latest().atoms.map(a=>a.r))
  const r=radius()
  for (const move of [()=>v.drag(0,130,0),()=>v.drag(2,60,0),
    ()=>v.send('keydown',0,0,{key:'ArrowDown'})]) {
    move()
    assert.ok(center().every((v,i)=>Math.abs(v-start[i])<1e-8))
    assert.equal(radius(),r)
  }
  v.view.reset()
  assert.deepEqual(center(),[210,130])
  v.view.update({atoms:[atom('C',0),atom('H',1.2)],camera:{x:0,y:0,z:0}})
  v.drag(0,130,0)
  assert.equal(v.view.getCamera().x,0)
  v.view.destroy()
})

test('轨迹首帧固定比例和复位取景，当前帧中心仍是旋转支点',()=>{
  const frameAtoms=[atom('C',-2),atom('O',2)]
  const atoms=[atom('C',0),atom('O',1)]
  const v=mount({atoms,frameAtoms})
  const start=v.view.getCamera()
  const center=()=>v.latest().atoms.reduce((sum,a)=>sum+a.x/2,0)
  assert.equal(start.x,0)
  for (const restore of [()=>{},()=>v.view.reset(),()=>v.view.update({atoms,frameAtoms})]) {
    restore()
    assert.deepEqual(v.view.getCamera(),start)
    const x=center()
    v.drag(0,130,0)
    assert.ok(Math.abs(center()-x)<1e-8)
    assert.equal(v.view.getCamera().x,.5)
  }
  v.view.update({atoms:[atom('C',-1),atom('O',0)]})
  v.drag(2,34,0)
  assert.equal(v.view.getCamera().x,-.5)
  v.view.destroy()
})

test('叠合共用的原点不随局部移动自动重置，外部相机取代未完成的拖动',()=>{
  const homeFrame=moleculeFrame([atom('C',-2),atom('O',2)])
  const v=mount({atoms:[atom('C',-.5)],homeFrame})
  v.view.update({atoms:[atom('C',1)]})
  v.drag(0,130,0)
  assert.ok(Math.abs(v.latest().atoms[0].x-210)<1e-8)
  v.send('pointerdown',44,55)
  v.send('pointermove',60,55)
  const dragged=v.view.getCamera()
  v.send('keydown',0,0,{key:'ArrowLeft'})
  assert.deepEqual(v.view.getCamera(),dragged)
  v.view.setCamera({yaw:0,pitch:.12,roll:.45,zoom:.72})
  const saved=v.view.getCamera()
  v.send('pointermove',170,55)
  v.send('pointerup',170,55)
  assert.deepEqual(v.view.getCamera(),saved)
  v.view.destroy()
})

test('自旋着色与标签按输入序号对齐，重叠时选最前面的原子，旋转后命中相反一侧', () => {
  const atoms = [atom('C',0,0,1),atom('O',0,0,-1),atom('H',2)]
  const snapshot = structuredClone(atoms)
  const v = mount({ atoms, colors:['#2270ab','red','#eee'],labels:['C1','O2',''],highlights:[0] })
  assert.deepEqual(v.latest().atoms.map(a => a.color),['red','#eee','#2270ab'])
  assert.deepEqual(v.latest().labels,['O2','C1'])
  assert.equal(v.latest().rings.length,1)
  v.click(v.latest().atoms.at(-1))
  assert.deepEqual(v.picks,[0])
  v.drag(0,260,0)
  assert.deepEqual(v.picks,[0])
  v.click(v.latest().atoms.at(-1))
  assert.deepEqual(v.picks,[0,1])
  v.view.update({ highlights:[], labels:[] })
  assert.equal(v.latest().rings.length,0)
  assert.deepEqual(v.latest().labels,[])
  assert.equal(v.latest().atoms.at(-1).color,'red')
  assert.deepEqual(atoms,snapshot)
  v.view.destroy()
})

test('细长结构绕纵轴转动不放大，顺时针滚转与平移按 CSS 像素合成，点选命中所见原子', () => {
  const atoms=[atom('C',-7),atom('C',7),atom('O',0,1),atom('O',0,-1)]
  const v=mount({atoms,colors:['blue','red','green','orange'],camera:{yaw:0,pitch:0,panX:17,panY:-6}})
  const point=color=>v.latest().atoms.find(a=>a.color===color)
  const dy=124-point('green').y, dx=point('red').x-227
  assert.ok(dy>0 && dx>0)
  v.view.setCamera({yaw:Math.PI/2})
  assert.ok(Math.abs(124-point('green').y-dy)<1e-8)
  v.view.setCamera({yaw:0,roll:Math.PI/2})
  assert.ok(Math.abs(point('red').x-227)<1e-8 && Math.abs(point('red').y-124-dx)<1e-8)
  assert.ok(Math.abs(point('green').x-227-dy)<1e-8)
  v.click(point('red'))
  assert.deepEqual(v.picks,[1])
  v.view.update({camera:{zoom:.75}})
  assert.equal(v.view.getCamera().roll,Math.PI/2)
  v.send('dblclick',100,100)
  assert.equal(v.view.getCamera().roll,0)
  assert.equal(v.view.getCamera().panX,0)
  v.view.destroy()
})

test('中键和 Shift 左拖平移、右拖顺时针滚转，滚轮固定光标处原子，均不触发普通点选', () => {
  const changes=[]
  const v=mount({atoms:[atom('C',-1),atom('H',1)],colors:['blue','red'],onCamera:c=>changes.push(c)})
  const right=()=>v.latest().atoms.find(a=>a.color==='red')
  v.drag(1,26,-12)
  assert.equal(v.view.getCamera().panX,26)
  assert.equal(v.view.getCamera().panY,-12)
  v.drag(0,-6,7,true)
  assert.equal(v.view.getCamera().panX,20)
  assert.equal(v.view.getCamera().panY,-5)
  v.drag(2,38,0)
  assert.ok(changes.at(-1).roll>0)
  const p=right()
  assert.ok(p.y>125)
  v.send('wheel',p.x,p.y,{deltaY:-90,deltaMode:0})
  assert.ok(v.view.getCamera().zoom>1)
  assert.ok(Math.hypot(right().x-p.x,right().y-p.y)<1e-8)
  assert.deepEqual(v.picks,[])
  v.click(right())
  assert.deepEqual(v.picks,[1])
  v.send('keydown',0,0,{key:'Home'})
  assert.deepEqual(v.view.getCamera(),{x:0,y:0,z:0,yaw:0,pitch:0,roll:0,panX:0,panY:0,zoom:1})
  v.view.destroy()
})

test('同时偏航和俯仰时，已沿屏幕水平轴的向量不偏斜；滚转后方向键仍沿屏幕方向旋转', () => {
  const atoms=[atom('C',1,0,1),atom('C',-1,0,-1),atom('O',0,0,1)]
  const v=mount({atoms,colors:['red','blue','green'],camera:{yaw:Math.PI/4,pitch:Math.PI/4}})
  const point=color=>v.latest().atoms.find(a=>a.color===color)
  assert.ok(Math.abs(point('red').y-130)<1e-8)
  const length=point('red').x-210
  v.view.setCamera({roll:Math.PI/2})
  assert.ok(Math.abs(point('red').x-210)<1e-8 && Math.abs(point('red').y-130-length)<1e-8)
  v.view.setCamera({yaw:0,pitch:0})
  v.send('keydown',0,0,{key:'ArrowRight'})
  assert.ok(point('green').x>210 && Math.abs(point('green').y-130)<1e-8)
  v.view.destroy()
})

test('修饰键、取消手势及按下后换结构都不会把旧点选带给新结构', () => {
  const v=mount({atoms:[atom('O',0)]})
  for (const key of ['ctrlKey','altKey','metaKey','shiftKey']) {
    v.send('pointerdown',210,130,{[key]:true})
    v.send('pointerup',210,130,{[key]:true})
  }
  v.send('pointerdown',210,130)
  v.send('pointercancel',210,130)
  v.send('pointerup',210,130)
  v.send('pointerdown',210,130)
  v.view.update({atoms:[atom('C',0),atom('O',0,0,1),atom('O',0,0,-1)]})
  v.send('pointerup',210,130)
  assert.deepEqual(v.picks,[])
  v.click({x:210,y:130})
  assert.deepEqual(v.picks,[0])
  v.view.destroy()
})

test('连续更新帧保留相机、颜色和初始推断键，显式请求后重推断', () => {
  const v = mount({ atoms:[atom('O',0),atom('H',.97)],colors:['red','gray'] })
  assert.equal(v.latest().edges.length,1)
  v.send('wheel',0,0,{ deltaY:-135 })
  v.send('keydown',0,0,{ key:'ArrowLeft' })
  const fixed = v.latest().atoms.find(a => a.color === 'red')
  const moved = [atom('O',0),atom('H',1.7)]
  v.view.update({ atoms:moved })
  assert.equal(v.latest().edges.length,1)
  assert.deepEqual(v.latest().atoms.find(a => a.color === 'red'),fixed)
  v.view.update({ bonds:undefined })
  assert.equal(v.latest().edges.length,0)
  v.send('keydown',0,0,{ key:'Home' })
  assert.notDeepEqual(v.latest().atoms.find(a => a.color === 'red'),fixed)
  v.view.update({ atoms:[] })
  assert.deepEqual(v.latest().atoms,[])
  v.view.update({ atoms:[atom('N',100)] })
  assert.equal(v.latest().atoms[0].x,210)
  v.view.destroy()
})

test('配位虚线覆盖重复键，去掉配位标记可恢复普通连线，显式空键表阻止推断', () => {
  const atoms = [atom('Ca',-2),atom('O',.2),atom('H',1.2)]
  const v = mount({ atoms,bonds:[[0,1],[1,2]],contacts:[[1,0],[0,1]],highlights:[0,1] })
  assert.equal(v.latest().rings.length,2)
  assert.equal(v.latest().edges.length,2)
  assert.equal(v.latest().edges.filter(e => e.dash.length).length,1)
  v.view.update({ contacts:[] })
  assert.equal(v.latest().edges.filter(e => !e.dash.length).length,2)
  v.view.update({ bonds:[] })
  assert.deepEqual(v.latest().edges,[])
  v.view.update({ bonds:undefined })
  assert.equal(v.latest().edges.length,1)
  v.view.destroy()
})

test('空间分箱保留跨箱键且不重复，异常密集时明确提示', () => {
  const atoms = []
  for (let i=0;i<66;i++) {
    const y = (i%11)*2, z = Math.floor(i/11)*2
    atoms.push(atom('H',3.7,y,z),atom('H',4.46,y,z))
  }
  const v = mount({ atoms },600,520)
  assert.equal(v.latest().edges.length,66)
  v.view.update({ atoms:Array.from({length:150},() => atom('C',0)) })
  assert.match(v.latest().labels[0],/未推断/)
  v.view.destroy()
})

test('隐藏时不绘制，显示后同步恢复当前帧，高分屏缩放及重复销毁不中断其他视图', () => {
  const v = mount({},0,0)
  v.view.update({ atoms:[atom('O',0)] })
  assert.equal(v.frames.length,0)
  v.size(312,215)
  assert.equal(v.view.canvas.width,624)
  assert.equal(v.view.canvas.height,430)
  assert.equal(v.latest().atoms[0].x,156)
  v.size(180,100)
  v.click({ x:90,y:50 })
  assert.deepEqual(v.picks,[0])
  const count = v.frames.length
  v.view.destroy()
  v.view.destroy()
  v.size(300,300)
  v.view.update({})
  v.click({ x:90,y:50 })
  assert.equal(v.detached(),true)
  assert.equal(v.frames.length,count)
  assert.deepEqual(v.picks,[0])
})

test('非法坐标和序号不会污染上一帧，纠正后可继续显示', () => {
  const v = mount({ atoms:[atom('H',0),atom('O',1)] })
  const first = v.latest()
  for (const patch of [
    { atoms:[atom('Q',0)] }, { atoms:[atom('H',NaN)] }, { bonds:[[0,2]] },
    { labels:[1] }, { colors:['red','blue','green'] }, { highlights:[-1] }, { contacts:[[1,1]] },
  ]) assert.throws(() => v.view.update(patch),/原子/)
  assert.equal(v.latest(),first)
  v.view.update({ labels:['H1','O2'] })
  assert.deepEqual(v.latest().labels,['H1','O2'])
  v.view.destroy()
})
