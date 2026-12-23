import test from 'node:test'
import assert from 'node:assert/strict'
import { mountHandles } from '../ui/handles.mjs'
import { editMolecule } from '../ui/builder-core.mjs'
import { mountBasic } from '../ui/basic-view.mjs'

const rad = Math.PI / 180
const near = (x, expect) => assert.ok(Math.abs(x - expect) < 1e-7, x + ' ≠ ' + expect)
const polar = a => [320 + 60 * Math.cos(a * rad), 240 - 60 * Math.sin(a * rad)]
function chain(points) {
  const atoms = points.map(([x,y,z = 0],i) => ({id:'C'+i, element:'C', x, y, z}))
  return {atoms, bonds:atoms.slice(1).map(({id},i) => ({a:atoms[i].id, b:id, order:1}))}
}
const rightAngle = () => chain([[1,0], [0,0], [0,1], [-1,1]])
const torsion = a => chain([[1,0,0],[0,0,0],[0,0,1],[Math.cos(a*rad),Math.sin(a*rad),1]])

// Stand in for the DOM and pointer capture in node:test, with a nonzero viewport offset.
class Node extends EventTarget {
  constructor(tag) {
    super()
    this.tagName = tag
    this.style = {}
    this.dataset = {}
    this.attrs = {}
    this.children = []
  }
  setAttribute(k,v) { this.attrs[k] = String(v) }
  getAttribute(k) { return this.attrs[k] }
  removeAttribute(k) { delete this.attrs[k] }
  append(...items) { this.children.push(...items) }
  replaceChildren(...items) { this.children = items }
  remove() { this.removed = true }
  focus() {}
  setPointerCapture(id) { this.captured = id }
  releasePointerCapture() { this.captured = null }
  hasPointerCapture(id) { return this.captured === id }
  getBoundingClientRect() { return {left:13.25,top:51.5,width:640,height:480} }
  find(fn) { return fn(this) ? this : this.children.map(c => c.find(fn)).find(Boolean) }
}

function setup(mol = rightAngle(), n = 2, renderer) {
  const win = new EventTarget(), host = new Node('div'), canvas = new Node('CANVAS')
  host.append(canvas)
  Object.assign(host, {clientWidth:640, clientHeight:480, querySelector:() => canvas,
    ownerDocument:{ defaultView:win, createElementNS:(_,tag) => new Node(tag) }})
  const env = {step:{id:'s',mol}, selection:mol.atoms.slice(0,n).map(a => a.id), locks:[],
    tool:'handles', edits:[], preview:null, messages:[], perspective:false}
  const scale = z => env.perspective ? 800 / (10-z) : 80
  function project({x,y,z,id}) { return {id,x:320+x*scale(z), y:240-y*scale(z), z:-z, r:12} }
  const view = renderer || {
    project, projectAtoms:() => (env.preview || env.step.mol).atoms.map(project),
    unproject:(x,y,z) => ({x:(x-320)/scale(-z), y:(240-y)/scale(-z), z:-z}),
    pick(x,y) { return view.projectAtoms().filter(p => Math.hypot(p.x-x,p.y-y) < p.r).sort((a,b)=>a.z-b.z)[0] },
    previewMolecule(m) { env.preview = m; env.repaint?.() },
    getCamera:() => ({zoom:1}), getDisplay:() => ({projection:env.perspective?'perspective':'orthographic'}),
    subscribe(fn) { env.repaint = fn; return () => {env.repaint = undefined} }
  }
  const handles = mountHandles(host,{view, getTool:() => env.tool, getSelection:() => env.selection,
    readOnly:() => env.readOnly,
    getStep:() => env.step, getLocks:() => env.locks, notify:m => env.messages.push(m),
    setSelection:ids => { env.selection = ids },
    runEdit(op) {
      assert.equal(env.preview, null)
      env.edits.push(op)
      env.step = {...env.step, mol:editMolecule(env.step.mol, op)}
    }})
  function handle() { return host.find(el => el.getAttribute('data-handle') || el.dataset.handle) }
  function send(type,[x,y]=[0,0],target = canvas,more = {}) {
    const e = new Event(type,{cancelable:true})
    Object.defineProperty(e,'target',{value:target})
    Object.assign(e,{pointerId:1,button:0,isPrimary:true,clientX:x+13.25,clientY:y+51.5,...more})
    ;(type === 'blur' || type === 'keydown' ? win : host).dispatchEvent(e)
    return e
  }
  return Object.assign(env,{host,view,canvas,handle,handles,send,
    down:pt => { assert.ok(handle()); send('pointerdown',pt,handle()) },
    move:pt => send('pointermove',pt), up:pt => send('pointerup',pt)})
}

test('距离手柄移动整个末端分支，松开前不写入，松开一次只提交一笔', () => {
  const mol = rightAngle(), h = setup(mol)
  h.down([360,240])
  h.move([340,240])
  h.move([320,240])
  assert.deepEqual(mol,rightAngle())
  assert.deepEqual(h.edits,[])
  assert.deepEqual(h.preview.atoms.map(a => [a.x,a.y]),[[1,0],[-.5,0],[-.5,1],[-1.5,1]])
  h.up([312,240])
  h.up([300,240])
  assert.equal(h.edits.length,1)
  near(h.step.mol.atoms[1].x,-.6)
  assert.equal(h.preview,null)
})

test('键角弧带动支链，保持两侧键长及分支朝向', () => {
  const h = setup(rightAngle(),3)
  h.down(polar(45))
  h.move(polar(60))
  h.up(polar(75))
  assert.equal(h.edits.length,1)
  near(h.edits[0].value,120)
  const [a,b,c,d] = h.step.mol.atoms
  assert.deepEqual([a,b],rightAngle().atoms.slice(0,2))
  near(c.x,-.5)
  near(c.y,Math.sqrt(3)/2)
  near(d.x-c.x,-Math.sqrt(3)/2)
  near(d.y-c.y,-.5)
})

test('二面角环跨过 ±180°，相邻预览连续，反向拖回也连续', () => {
  for (const sign of [1,-1]) {
    const h = setup(torsion(sign*176),4)
    h.down(polar(sign*176))
    for (const a of [181,185,179]) {
      h.move(polar(sign*a))
      const d = h.preview.atoms[3]
      near(d.x,Math.cos(a*rad))
      near(d.y,sign*Math.sin(a*rad))
    }
    h.up(polar(sign*188))
    assert.equal(h.edits.length,1)
    near(h.edits[0].value,sign*-172)
    assert.deepEqual(h.step.mol.atoms.slice(0,3),torsion(sign*176).atoms.slice(0,3))
  }
})

test('透视切换后拖动可见前方原子，保留点按偏移和原有深度', () => {
  for (const perspective of [false,true]) {
    const h = setup(chain([[0,0,-2],[0,0,2]]),0)
    h.perspective = perspective
    h.handles.refresh()
    h.send('pointerdown',[324,245])
    h.move([364,225])
    h.up([404,205])
    assert.deepEqual(h.edits,[{type:'position',ids:['C1'],position:[perspective ? .8 : 1,perspective ? .4 : .5,2]}])
    assert.deepEqual(h.step.mol.atoms[0],{id:'C0',element:'C',x:0,y:0,z:-2})
  }
})

test('环内键、共线二面角、分支锁定和原子锁定均拒绝，不产生部分预览或提交', () => {
  const ring = rightAngle()
  ring.bonds.push({a:'C0',b:'C3',order:1})
  for (const [mol,n,locks,reason] of [[ring,2,[],/环/],
    [chain([[0,0,-1],[0,0,0],[0,0,1],[1,0,1]]),4,[],/共线/],
    [rightAngle(),2,['C3'],/锁/], [rightAngle(),3,['C3'],/锁/],
    [rightAngle(),0,['C0'],/锁/]]) {
    const h = setup(mol,n), initial = structuredClone(mol)
    h.locks = locks
    h.handles.refresh()
    if (n) h.down(polar(0))
    else h.send('pointerdown',[400,240])
    h.move(polar(45))
    assert.equal(h.preview,null)
    h.up(polar(60))
    assert.deepEqual(h.edits,[])
    assert.match(h.messages.join(' '),reason)
    assert.deepEqual(mol,initial)
  }
})

test('Esc、失焦、失去捕获、切换工具或步骤、只读、锁定、投影变化及销毁均撤销临时预览', () => {
  for (const action of ['Escape','blur','lostpointercapture','pointercancel','tool','step','locks','readOnly','projection','destroy']) {
    const h = setup()
    h.down([360,240])
    h.move([320,240])
    assert.ok(h.preview,action)
    if (action === 'Escape') h.send('keydown',undefined,h.canvas,{key:'Escape'})
    else if (action === 'tool') h.tool = 'select'
    else if (action === 'step') h.step = {...h.step,id:'other'}
    else if (action === 'locks') h.locks = ['C3']
    else if (action === 'readOnly') h.readOnly = true
    else if (action === 'projection') h.perspective = true
    else if (action === 'destroy') h.handles.destroy()
    else h.send(action)
    h.handles.refresh()
    h.up([300,240])
    assert.equal(h.preview,null,action)
    assert.deepEqual(h.edits,[],action)
    assert.deepEqual(h.step.mol,rightAngle(),action)
    if (action === 'locks') assert.match(h.messages.at(-1),/锁/)
  }
})

test('非工具、其他指针和原地松开的手势不产生编辑', () => {
  const h = setup()
  h.tool = 'measure'
  assert.equal(h.send('pointerdown',[400,240]).defaultPrevented,false)
  h.up([350,250])
  h.tool = 'handles'
  h.readOnly = true
  h.handles.refresh()
  assert.equal(h.send('pointerdown',[400,240]).defaultPrevented,false)
  h.up([350,250])
  h.readOnly = false
  h.handles.refresh()
  h.down([360,240])
  h.send('pointerup',[330,240],undefined,{pointerId:2})
  h.move([330,240])
  h.up([360,240])
  assert.deepEqual(h.edits,[])
  assert.equal(h.preview,null)
})

test('点选、追加、切换及移除原子保持选择顺序，锁定原子仍能点选', () => {
  const h = setup(rightAngle(),0)
  h.locks = ['C0']
  function click(point,modifiers) {
    h.send('pointerdown',point,h.canvas,modifiers)
    h.up(point)
  }
  click([400,240])
  click([320,240],{shiftKey:true})
  click([320,160],{ctrlKey:true})
  assert.deepEqual(h.selection,['C0','C1','C2'])
  click([320,240],{altKey:true})
  click([400,240],{ctrlKey:true})
  assert.deepEqual(h.selection,['C2'])
  assert.deepEqual(h.edits,[])
})

test('方向键仅调整已聚焦手柄，键盘编辑也保护末端锁定原子', () => {
  const h = setup()
  assert.equal(h.send('keydown',undefined,new Node('INPUT'),{key:'ArrowUp'}).defaultPrevented,false)
  h.send('keydown',undefined,h.handle(),{key:'ArrowRight'})
  assert.equal(h.edits.length,1)
  near(h.step.mol.atoms[1].x,-.01)
  h.locks = ['C3']
  h.send('keydown',undefined,h.handle(),{key:'ArrowLeft'})
  assert.equal(h.edits.length,1)
  assert.match(h.messages.at(-1),/锁/)
})

test('斜向透视下，沿标尺拖动时移动端的屏幕位移保持与指针一致', () => {
  const h = setup(chain([[0,0,0],[1,0,2],[1,1,2]]))
  h.perspective = true
  h.handles.refresh()
  h.down([420,256])
  h.move([470,256])
  const [a,b,c] = h.view.projectAtoms()
  near(b.x-a.x,150)
  near(b.x,c.x)
  h.up([470,256])
  near(h.step.mol.atoms[1].x,15/11)
  near(h.step.mol.atoms[1].z,30/11)
})

test('拖动手柄后移出画布松手不写入步骤，也不留下活动预览', () => {
  const h = setup()
  h.down([360,240])
  h.move([320,240])
  h.up([-30,240])
  assert.equal(h.preview,null)
  assert.deepEqual(h.edits,[])
})

test('按下手柄即标出拟移动分支，实际拖动前不更新分子', () => {
  const h = setup()
  h.down([360,240])
  assert.equal(h.preview,null)
  assert.ok(h.host.find(el => el.getAttribute('class') === 'handle-moving' &&
    el.getAttribute('cx') === '240' && el.getAttribute('cy') === '160'))
  h.up([360,240])
  assert.deepEqual(h.edits,[])
})

test('斜视透视下角弧跟随指针，收窄或展开时不改变拖动半径', () => {
  const cos = Math.sqrt(3)/2
  const h = setup(chain([[1,0,0],[0,0,0],[0,cos,.5]]),3)
  h.perspective = true
  h.handles.refresh()
  const knob = () => {
    const el = h.host.find(item => item.getAttribute('class') === 'handle-knob')
    return [Number(el.getAttribute('cx')),Number(el.getAttribute('cy'))]
  }
  const initial = knob(), y = 240 - initial[1]
  const radius = y / (80*cos + y*.05)
  const {x:px,y:py} = h.view.project({x:-radius*.5, y:radius*.75, z:radius*.5*cos})
  h.down(initial)
  h.move([px,py])
  near(knob()[0],px)
  near(knob()[1],py)
  h.up([px,py])
  near(h.edits[0].value,120)
})

test('实际画布以高分屏旋转甘油，正交和透视均拖动可见的 H12 并保持深度', async () => {
  const mol = editMolecule({atoms:[],bonds:[]},{type:'fragment',fragment:'solvGlycerol'})
  const pixels = new Proxy({
    createImageData:(width,height) => ({width,height,data:new Uint8ClampedArray(width*height*4)}),
    measureText:text => ({width:text.length*7})
  },{get:(obj,key) => obj[key] ?? (() => {})})
  const doc = {createElement:() => Object.assign(new Node('CANVAS'),{getContext:k => k==='2d'?pixels:null}),
    defaultView:{devicePixelRatio:2.5,ResizeObserver:class {observe(){} disconnect(){}}}}
  const el = Object.assign(new Node('div'),{ownerDocument:doc,clientWidth:640,clientHeight:480})
  const view = await mountBasic(el,{forceSoftware:true,externalSelection:true})
  view.setMolecule(mol)
  view.setTool('handles')
  view.setCamera({yaw:Math.PI/12})
  const h = setup(mol,0,view)
  for (const projection of ['orthographic','perspective']) {
    view.setDisplay({projection})
    const before = view.projectAtoms()[11]
    const point = projection === 'orthographic' ? [334,272] : [before.x,before.y]
    const end = [point[0]+24,point[1]-18]
    h.send('pointerdown',point)
    h.move(end)
    const after = view.projectAtoms()[11]
    near(after.x-before.x,24)
    near(after.y-before.y,-18)
    near(after.z,before.z)
    h.send('keydown',undefined,h.canvas,{key:'Escape'})
    assert.deepEqual(view.projectAtoms()[11],before)
  }
  assert.deepEqual(h.edits,[])
  h.handles.destroy()
  view.destroy()
})

test('沿视线的键用横向标尺；侧视旋转环仍能连续编辑', () => {
  const h = setup(chain([[0,0,0],[0,0,1]]))
  h.down([384,278])
  h.up([424,278])
  near(h.step.mol.atoms[1].z,1.5)
  const t = setup(chain([[-.5,1,0],[-.5,0,0],[.5,0,0],[.5,1,0]]),4)
  t.down(polar(90))
  t.up(polar(135))
  near(t.step.mol.atoms[3].x,.5)
  near(t.step.mol.atoms[3].y,Math.sqrt(.5))
  near(t.step.mol.atoms[3].z,Math.sqrt(.5))
})

test('数值标注有空位时避开原子和手柄端点', () => {
  const h = setup(chain([[1,0],[0,0],[0,-1]]),3)
  const label = h.host.find(el => el.getAttribute('class') === 'handle-value')
  const [x,y] = label.getAttribute('transform').slice(10,-1).split(' ').map(Number)
  for (const p of h.view.projectAtoms()) {
    const gap = Math.hypot(Math.max(0,Math.abs(p.x-x)-43),Math.max(0,Math.abs(p.y-y)-12))
    assert.ok(gap > p.r,p.id)
  }
})
