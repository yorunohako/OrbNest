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
  const frames = new Map()
  let serial = 0
  win.requestAnimationFrame = fn => { frames.set(++serial,fn); return serial }
  win.cancelAnimationFrame = id => frames.delete(id)
  function frame() {
    const batch = [...frames.values()]
    frames.clear()
    for (const tick of batch) tick()
  }
  host.append(canvas)
  Object.assign(host, {clientWidth:640, clientHeight:480, querySelector:() => canvas,
    ownerDocument:{ defaultView:win, createElementNS:(_,tag) => new Node(tag) }})
  const env = {step:{id:'s',mol}, selection:mol.atoms.slice(0,n).map(a => a.id), locks:[],
    tool:'handles', edits:[], preview:null, previews:0, messages:[], perspective:false}
  const scale = z => env.perspective ? 800 / (10-z) : 80
  function project({x,y,z,id}) { return {id,x:320+x*scale(z), y:240-y*scale(z), z:-z, r:12} }
  const view = renderer || {
    project, projectAtoms:() => (env.preview || env.step.mol).atoms.map(project),
    unproject:(x,y,z) => ({x:(x-320)/scale(-z), y:(240-y)/scale(-z), z:-z}),
    pick(x,y) { return view.projectAtoms().filter(p => Math.hypot(p.x-x,p.y-y) < p.r).sort((a,b)=>a.z-b.z)[0] },
    previewMolecule(m) { env.preview = m; if (m) env.previews++; env.repaint?.() },
    getCamera:() => ({zoom:1}), getDisplay:() => ({projection:env.perspective?'perspective':'orthographic'}),
    subscribe(fn) { env.repaint = fn; return () => {env.repaint = undefined} }
  }
  const handles = mountHandles(host,{view, getTool:() => env.tool, getSelection:() => env.selection,
    readOnly:() => env.readOnly,
    getStep:() => env.step, getLocks:() => env.locks, getOriginMol:() => env.originMol, notify:m => env.messages.push(m),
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
  function coalesced(...points) {
    send('pointermove',points.at(-1),canvas,{getCoalescedEvents:() =>
      points.map(([x,y]) => ({clientX:x+13.25,clientY:y+51.5}))})
  }
  return Object.assign(env,{host,view,canvas,handle,handles,send,frame,frames,coalesced,
    mark:cls => host.find(el => el.getAttribute('class')?.split(' ').includes(cls)),
    down:pt => { assert.ok(handle()); send('pointerdown',pt,handle()) },
    move:pt => { send('pointermove',pt); frame() }, up:pt => send('pointerup',pt)})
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

test('拖动时保留原始刻度和末端投影，读数随键长缩短或伸长，退回原位不记历史', () => {
  const h = setup()
  h.down([320,224])
  const tick = h.mark('handle-origin-tick').getAttribute('d')
  const reading = () => h.handle().getAttribute('aria-valuetext')
  h.move([340,224])
  assert.match(reading(),/原值\s*1\.000 Å，当前\s*0\.750 Å，变化\s*−0\.250 Å/)
  assert.equal(h.mark('handle-origin-tick').getAttribute('d'),tick)
  assert.equal(h.mark('handle-reference').getAttribute('cx'),'320')
  assert.equal(h.mark('handle-reference').getAttribute('cy'),'240')
  assert.equal(h.mark('handle-knob').getAttribute('cx'),'340')
  assert.match(h.mark('handle-warning').getAttribute('aria-label'),/C0–C1\s+0\.750 Å/)
  h.move([300,224])
  assert.match(reading(),/当前\s*1\.250 Å，变化\s*\+0\.250 Å/)
  assert.equal(h.mark('handle-warning').style.display,'none')
  h.up([320,224])
  assert.equal(reading(),'1.000 Å')
  assert.equal(h.mark('handle-reference'),undefined)
  assert.equal(h.mark('handle-origin-tick'),undefined)
  assert.deepEqual(h.edits,[])
  assert.deepEqual(h.messages,[])
})

test('一帧合并多次移动，下一帧前松手立即使用终点，迟到的帧不得覆盖下一次拖动', () => {
  const h = setup()
  h.down([360,240])
  for (let x=355;x>=320;x--) h.send('pointermove',[x,240])
  assert.equal(h.previews,0)
  assert.equal(h.frames.size,1)
  h.frame()
  assert.equal(h.previews,1)
  near(h.preview.atoms[1].x,-.5)
  h.send('pointermove',[300,240])
  const [stale] = h.frames.values()
  h.up([280,240])
  assert.equal(h.frames.size,0)
  assert.equal(h.edits.length,1)
  near(h.edits[0].value,2)
  h.down([340,240])
  h.move([320,240])
  const next = h.preview
  stale()
  assert.equal(h.preview,next)
  assert.equal(h.previews,2)
  h.up([320,240])
  assert.equal(h.edits.length,2)
  near(h.edits[1].value,2.25)
})

test('取消未绘制的一帧、换工具、拖出画布后再进入均不写入', () => {
  for (const action of ['cancel','tool','outside','lock','destroy']) {
    const h = setup()
    h.down([360,240])
    h.send('pointermove',[390,240])
    const [stale] = h.frames.values()
    if (action === 'cancel') h.handles.cancel()
    else if (action === 'tool') h.tool = 'navigate'
    else if (action === 'outside') h.send('pointermove',[-1,240])
    else if (action === 'lock') h.locks = ['C2']
    else h.handles.destroy()
    h.frame()
    stale()
    h.up([390,240])
    assert.deepEqual(h.edits,[],action)
    assert.equal(h.previews,0,action)
    assert.equal(h.preview,null,action)
    assert.equal(h.host.captured,null,action)
  }
})

for (const [kind,n,x] of [['键长',2,360],['单原子',0,400]]) {
  test(kind+'中途越界再返回时，浏览器合并和逐点投递都取消整次拖动', () => {
    for (const merged of [false,true]) {
      const h = setup(rightAngle(),n)
      if (n) h.down([x,240])
      else h.send('pointerdown',[x,240])
      h.move([8,240])
      assert.ok(h.preview)
      if (merged) h.coalesced([-1,240],[6,240])
      else for (const px of [-1,6]) h.send('pointermove',[px,240])
      h.up([6,240])
      h.frame()
      assert.deepEqual(h.edits,[])
      assert.equal(h.previews,1)
      assert.equal(h.preview,null)
      assert.equal(h.host.captured,null)
      assert.deepEqual(h.step.mol,rightAngle())
    }
  })
}

test('画布内的合并直线拖动只预览最后一点，松手只提交一次', () => {
  const h = setup()
  h.down([360,240])
  h.coalesced([350,240],[339,240],[320,240])
  h.frame()
  assert.equal(h.previews,1)
  near(h.preview.atoms[1].x,-.5)
  h.up([320,240])
  assert.equal(h.edits.length,1)
  near(h.edits[0].value,1.5)
})

test('单原子拖动仅标出相对按下时新增的碰撞，沿用母体编号，不改写间距', () => {
  const mol = chain([[0,0],[.625,0],[2,0]])
  mol.bonds = []
  mol.atoms.forEach((a,i) => { a.id = 'C_00000000000'+i })
  const h = setup(mol,0)
  h.originMol = {atoms:[{id:'old',element:'N'},...mol.atoms]}
  h.send('pointerdown',[370,240])
  h.move([360,240])
  assert.equal(h.mark('handle-contact'),undefined)
  h.move([460,240])
  assert.ok(h.mark('handle-contact'))
  assert.match(h.mark('handle-warning').getAttribute('aria-label'),/新增碰撞 · C4–C3\s+0\.250 Å/)
  h.move([360,240])
  assert.equal(h.mark('handle-contact'),undefined)
  assert.equal(h.mark('handle-warning').style.display,'none')
  h.move([460,240])
  h.up([460,240])
  assert.equal(h.mark('handle-contact'),undefined)
  assert.equal(h.mark('handle-warning').style.display,'none')
  near(h.step.mol.atoms[1].x,1.75)
  assert.equal(h.edits.length,1)
})

test('快速松手按最终间距提醒，未知半径仍严格以 0.5 Å 判定', () => {
  for (const x of [360,362]) {
    const mol = chain([[1,0],[0,0]])
    mol.atoms[0].element = 'Ca'
    mol.atoms[0].id = mol.bonds[0].a = 'Ca0'
    const h = setup(mol)
    h.down([320,224])
    h.send('pointermove',[322,224])
    h.up([x,224])
    assert.equal(h.previews,0)
    assert.equal(h.edits.length,1)
    near(h.edits[0].value,(400-x)/80)
    if (x === 360) assert.deepEqual(h.messages,[])
    else assert.match(h.messages[0],/新增碰撞 · Ca0–C1\s+0\.475 Å/)
  }
})

test('窄画布内读数避开原值、拖动端点和底部碰撞提示', () => {
  const h = setup(chain([[-1,0],[-2,0]]))
  Object.assign(h.host,{clientWidth:288,clientHeight:268})
  h.handles.refresh()
  h.down([160,224])
  h.move([180,224])
  const label = h.mark('handle-value')
  const [x,y] = label.getAttribute('transform').slice(10,-1).split(' ').map(Number)
  const dx = Number(label.children[0].getAttribute('width'))/2
  const dy = Number(label.children[0].getAttribute('height'))/2
  assert.ok(x >= dx && x+dx <= 288)
  assert.ok(y >= dy && y+dy < 268-34)
  for (const px of [160,180]) assert.ok(Math.abs(x-px) > dx+8 || Math.abs(y-224) > dy+8)
  assert.ok(h.mark('handle-contact'))
})

test('手柄工具将空白左键、中键、右键和非拖动滚轮交给相机', () => {
  const h = setup()
  assert.equal(h.send('pointerdown',[30,30]).defaultPrevented,false)
  for (const button of [1,2]) assert.equal(h.send('pointerdown',[400,240],h.canvas,{button}).defaultPrevented,false)
  assert.equal(h.send('wheel',[400,240]).defaultPrevented,false)
  assert.equal(h.frames.size,0)
  h.down([320,224])
  assert.equal(h.send('wheel',[400,240]).defaultPrevented,true)
  h.handles.cancel()
  assert.equal(h.send('wheel',[400,240]).defaultPrevented,false)
  assert.deepEqual(h.edits,[])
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

test('二面角 179° ↔ −179° 按手势方向只增加或减少 2°，跨界不翻转原值', () => {
  for (const sign of [1,-1]) {
    const h = setup(torsion(sign*179),4)
    h.down(polar(sign*179))
    h.move(polar(sign*181))
    assert.equal(h.mark('handle-original').textContent,'原值  '+(sign*179).toFixed(2)+'°')
    assert.equal(h.mark('handle-delta').textContent,'变化  '+(sign > 0 ? '+' : '−')+'2.00°')
    near(Number(h.handle().getAttribute('aria-valuenow')),sign*-179)
    h.up(polar(sign*181))
    assert.equal(h.edits.length,1)
    near(h.edits[0].value,sign*-179)
  }
})

test('浏览器合并多点转动时保留经过角度，只画最后的结构', () => {
  const h = setup(torsion(170),4)
  h.down(polar(170))
  h.coalesced(...[210,275,320,390].map(polar))
  h.frame()
  assert.equal(h.previews,1)
  assert.equal(h.mark('handle-delta').textContent,'变化  +220.00°')
  near(Number(h.handle().getAttribute('aria-valuenow')),30)
  h.up(polar(395))
  near(h.edits[0].value,35)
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

test('方向键微调与手拖沿用相同的碰撞标准，继续压缩已有碰撞时不重复提醒', () => {
  const h = setup(chain([[0,0],[.92,0]]))
  for (let i=0;i<2;i++) h.send('keydown',undefined,h.handle(),{key:'ArrowLeft'})
  assert.equal(h.messages.length,1)
  assert.match(h.messages[0],/新增碰撞 · C0–C1\s+0\.910 Å/)
  assert.equal(h.edits.length,2)
  near(h.step.mol.atoms[1].x,.9)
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
