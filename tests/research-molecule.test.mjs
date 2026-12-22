import test from 'node:test'
import assert from 'node:assert/strict'
import { moleculeView } from '../ui/research-molecule.mjs'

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
    setAttribute() {}, setPointerCapture() {}, getContext:() => ctx,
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
  const host = { ownerDocument:doc,replaceChildren(el) { assert.equal(el,canvas) } }
  const view = moleculeView(host,{ onPick:i => picks.push(i),...options })
  function send(type,x,y,params={}) {
    handlers.get(type)?.({ type,button:0,pointerId:1,clientX:x+15,clientY:y+30,
      preventDefault() {}, stopPropagation() {}, ...params })
  }
  return {
    view,canvas,frames,picks,send, latest:() => current,
    detached:() => removed && !observer && !handlers.size,
    click(p) { send('pointerdown',p.x,p.y); send('pointerup',p.x,p.y) },
    size(w,h) { canvas.clientWidth = w; canvas.clientHeight = h; resize() },
  }
}
const atom = (element,x,y=0,z=0) => ({ element,x,y,z })

test('自旋着色与标签按输入序号对齐，重叠时选最前面的原子，旋转后命中相反一侧', () => {
  const atoms = [atom('C',0,0,1),atom('O',0,0,-1),atom('H',2)]
  const snapshot = structuredClone(atoms)
  const v = mount({ atoms, colors:['#2270ab','red','#eee'],labels:['C1','O2',''],highlights:[0] })
  assert.deepEqual(v.latest().atoms.map(a => a.color),['red','#eee','#2270ab'])
  assert.deepEqual(v.latest().labels,['O2','C1'])
  assert.equal(v.latest().rings.length,1)
  v.click(v.latest().atoms.at(-1))
  assert.deepEqual(v.picks,[0])
  v.send('pointerdown',0,0)
  v.send('pointermove',260,0)
  v.send('pointerup',260,0)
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
