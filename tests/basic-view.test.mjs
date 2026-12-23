import test from 'node:test'
import assert from 'node:assert/strict'
import { mountBasic } from '../ui/basic-view.mjs'
import { editMolecule } from '../ui/builder-core.mjs'
import { catalog } from '../ui/catalog.mjs'
import { cameraRotation, rotateCamera } from '../ui/navigation.mjs'

// A small DOM harness. Use the actual renderer and dispatch events in CSS pixels.
async function view({ externalSelection = false } = {}) {
  const events = {}, labels = [], changes = [], picks = [], errors = []
  let pixels, resize
  const ctx = {
    createImageData(width, height) {
      return { width, height, data: new Uint8ClampedArray(width * height * 4) }
    },
    putImageData(frame) { pixels = frame },
    measureText(text) { return { width: text.length * 7 } },
    fillText(text) { labels.push(text) }
  }
  const context = new Proxy(ctx, { get: (o, k) => o[k] ?? (() => {}) })
  const doc = {
    defaultView: {
      devicePixelRatio: 1.5,
      ResizeObserver: class {
        constructor(callback) { resize = callback }
        observe() {}
        disconnect() {}
      },
    },
    createElement: () => ({
      style: {}, setAttribute() {}, getContext: () => context, focus() {},
      setPointerCapture() {}, addEventListener(name, fn) { events[name] = fn },
      remove() {}, getBoundingClientRect: () => ({ left: 11, top: 22 })
    })
  }
  const el = { ownerDocument: doc, clientWidth: 360, clientHeight: 300, replaceChildren() {} }
  const api = await mountBasic(el, {
    externalSelection,
    onPick: id => picks.push(id), onChange: mol => changes.push(mol), onError: msg => errors.push(msg)
  })
  function send(name, x, y, extra) {
    events[name]({ button: 0, pointerId: 1, clientX: x + 11, clientY: y + 22, preventDefault() {}, ...extra })
  }
  function drag(x, y, u = x, v = y) {
    send('pointerdown', x, y)
    send('pointermove', u, v)
    send('pointerup', u, v)
  }
  function pixel(x, y) {
    const index = Math.floor(x * pixels.width / el.clientWidth) +
      Math.floor(y * pixels.height / el.clientHeight) * pixels.width
    return Array.from(pixels.data.slice(index * 4, index * 4 + 4))
  }
  return { api, drag, picks, changes, labels, errors, send, pixel, el,
    resize(width,height = el.clientHeight) { el.clientWidth = width; el.clientHeight = height; resize() } }
}

const fragment = name => editMolecule({atoms:[],bonds:[]},{type:'fragment',fragment:name,ids:[]})

function sameProjection(before,after) {
  assert.deepEqual(before.map(a=>a.id),after.map(a=>a.id))
  for(const [i,a] of before.entries()) for(const key of ['x','y','z','r'])
    assert.ok(Math.abs(a[key]-after[i][key])<1e-8,`${a.id} ${key} 变化 ${after[i][key]-a[key]} px`)
}

test('建模、计算任务和隐藏页之间缩窗保留平移方向且不丢水分子，再放大恢复原构图',async()=>{
  const {api,send,resize,changes}=await view()
  resize(878,632)
  api.setMolecule(fragment('solvWater'))
  send('pointerdown',300,200,{button:1})
  send('pointermove',650,300,{button:1})
  send('pointerup',650,300,{button:1})
  const large=api.projectAtoms()
  assert.equal(api.getCamera().panX,350)
  api.refresh()
  sameProjection(large,api.projectAtoms())
  for(const [w,h] of [[682,632],[458,368],[608,420]]) {
    resize(0,0)
    resize(w,h)
    const {panX,panY}=api.getCamera()
    assert.ok(panX>0 && Math.abs(panY-100*h/632)<1e-6)
    for(const p of api.projectAtoms()) {
      assert.ok(p.x-p.r>=0 && p.x+p.r<=w && p.y-p.r>=0 && p.y+p.r<=h,
        `缩至 ${w} × ${h} 后原子越界 ${JSON.stringify(p)}`)
      assert.equal(api.pick(p.x,p.y)?.id,p.id)
    }
  }
  resize(878,632)
  sameProjection(large,api.projectAtoms())
  assert.deepEqual(changes,[])
})

test('精细观察时缩窗保留画面中心的原子、视角及放大倍数',async()=>{
  const {api,resize}=await view()
  resize(878,632)
  api.setMolecule(fragment('solvGlycerol'))
  api.setDisplay({projection:'perspective'})
  api.setCamera({yaw:.52,pitch:.27,roll:-.1})
  const focus=api.projectAtoms()[0]
  api.setCamera({zoom:4,panX:4*(439-focus.x),panY:4*(316-focus.y)})
  resize(458,368)
  const p=api.projectAtoms()[0]
  assert.ok(Math.hypot(p.x-229,p.y-184)<1e-8,JSON.stringify(p))
  const {yaw,pitch,roll,zoom}=api.getCamera()
  assert.deepEqual([yaw,pitch,roll,zoom],[.52,.27,-.1,4])
})

test('放大查看边缘时缩窗不会出现空画布，缩窗后继续平移不受限',async()=>{
  const {api,resize,send}=await view()
  resize(878,632)
  api.setMolecule(fragment('solvWater'))
  api.setCamera({zoom:3,panX:550})
  const visible = () => api.projectAtoms().filter(p=>api.pick(p.x,p.y)?.id===p.id).map(p=>p.id)
  const edge = visible()
  assert.equal(edge.length,1)
  resize(458,368)
  assert.deepEqual(visible(),edge)
  assert.equal(api.getCamera().zoom,3)
  const x=api.getCamera().panX
  send('pointerdown',300,200,{button:1})
  send('pointerup',430,200,{button:1})
  assert.equal(api.getCamera().panX,x+130)
})

test('透视切换单原子、多原子和分子支点保持全体投影、拾取及保存视角可恢复',async()=>{
  const {api,send,drag,changes}=await view()
  const mol=fragment('solvGlycerol')
  api.setMolecule(mol)
  api.setDisplay({projection:'perspective'})
  api.setCamera({yaw:.83,pitch:.38,roll:.25,panX:15,panY:8})
  const before=api.projectAtoms()
  const hits=before.map(p=>api.pick(p.x,p.y))
  const [a,b]=before
  for(const ids of [[a.id],[a.id,b.id],[],[a.id]]) {
    api.setPivot(ids)
    sameProjection(before,api.projectAtoms())
    assert.deepEqual(before.map(p=>api.pick(p.x,p.y)),hits)
  }
  drag(30,40,130,150)
  const rotated=api.projectAtoms()
  assert.ok(Math.hypot(rotated[0].x-a.x,rotated[0].y-a.y)<1e-8)
  const saved=JSON.parse(JSON.stringify(api.getCamera()))
  api.reset()
  api.setCamera(saved)
  sameProjection(rotated,api.projectAtoms())
  for(const [i,p] of rotated.entries()) {
    const q=api.unproject(p.x,p.y,p.z),m=mol.atoms[i]
    assert.ok(Math.hypot(m.x-q.x,m.y-q.y,m.z-q.z)<1e-8)
  }
  const fixed=rotated[1]
  send('wheel',fixed.x,fixed.y,{deltaY:-200})
  const zoomed=api.projectAtoms()[1]
  assert.ok(Math.hypot(zoomed.x-fixed.x,zoomed.y-fixed.y)<1e-8)
  const pivot=api.projectAtoms()[0]
  send('pointerdown',pivot.x+55,pivot.y,{button:2})
  send('pointerup',pivot.x,pivot.y+55,{button:2})
  const rolled=api.projectAtoms()[1]
  assert.ok(Math.hypot(rolled.x-pivot.x+(zoomed.y-pivot.y),rolled.y-pivot.y-(zoomed.x-pivot.x))<1e-8)
  assert.deepEqual(changes,[])
})

test('母体编号只在去氢分支显示，同一几何的独立副本改用自身编号',async()=>{
  const {api,labels}=await view()
  const originMol=fragment('solvWater')
  const mol=editMolecule(originMol,{type:'delete',ids:[originMol.atoms[1].id]})
  const id=mol.atoms[1].id
  api.setMolecule(mol,{originMol})
  api.highlight([id])
  assert.equal(labels.at(-1),'H3')
  api.previewMolecule(mol)
  api.previewMolecule(null)
  assert.equal(labels.at(-1),'H3')
  api.setMolecule(mol)
  assert.equal(labels.at(-1),'H2')
  api.setMolecule(mol,{originMol})
  assert.equal(labels.at(-1),'H3')
})

const pair = {
  atoms: [
    { id: 'O11', element: 'O', x: 0, y: 0, z: -1 },
    { id: 'H26', element: 'H', x: 0, y: 0, z: 1 },
  ],
  bonds: [{ a: 'O11', b: 'H26', order: 1 }], source: 'test'
}

test('删除独立片段后，苯环连续转动半圈，环心固定且原子不随朝向缩放',async () => {
  const {api,send,changes}=await view({externalSelection:true})
  const carbon=editMolecule({atoms:[],bonds:[]},{type:'add',element:'C'})
  const pair=editMolecule(carbon,{type:'fragment',fragment:'benzene',ids:[]})
  const ring=editMolecule(pair,{type:'delete',ids:[carbon.atoms[0].id]})
  for (const m of [carbon,pair,ring]) api.setMolecule(m)
  function sample() {
    const points=api.projectAtoms().slice(0,6)
    return ['x','y','r'].map(k=>points.reduce((sum,p)=>sum+p[k],0)/points.length)
  }
  const start=sample()
  assert.ok(start[0]>200,'必须从偏心结构开始')
  const depth=api.projectAtoms()[0].z
  send('pointerdown',30,150)
  for (let x=60;x<=330;x+=30) {
    send('pointermove',x,150)
    const now=sample()
    assert.ok(Math.hypot(now[0]-start[0],now[1]-start[1])<.001)
    assert.ok(Math.abs(now[2]-start[2])<1e-9)
  }
  send('pointerup',330,150)
  assert.ok(Math.abs(api.projectAtoms()[0].z+depth)<.001)
  assert.deepEqual(api.getMolecule(),ring)
  assert.deepEqual(changes,[])
})

test('右键沿支点上下左右的圆弧转动，平移后仍逐段跟随指针，穿心不翻转',async()=>{
  const {api,send,changes}=await view()
  api.setMolecule(pair)
  api.setCamera({panX:30,panY:45,yaw:.35,pitch:-.24,roll:.5})
  const start=api.getCamera()
  const point=(type,x,y)=>send(type,210+x,195+y,{button:2})
  function trace(points) {
    const initial=api.getCamera().roll
    point('pointerdown',...points[0])
    for (const [x,y,angle] of points.slice(1)) {
      point('pointermove',x,y)
      const actual=api.getCamera().roll-initial
      assert.ok(Math.abs(actual-angle)<1e-8,`指针到达 (${x}, ${y}) 应转 ${angle}，实际 ${actual}`)
    }
    point('pointerup',...points.at(-1))
  }
  trace([[-60,60],[60,60,-Math.PI/2]])
  trace([[-60,-60],[60,-60,Math.PI/2]])
  trace([[60,-60],[60,60,Math.PI/2]])
  trace([[-60,-60],[-60,60,-Math.PI/2]])
  trace([[75,0],[0,75,Math.PI/2],[-75,0,Math.PI],[0,-75,1.5*Math.PI],[75,0,2*Math.PI]])
  trace([[-80,0],[80,0,0],[0,0,0],[0,80,0],[80,0,-Math.PI/2]])
  const end=api.getCamera()
  assert.deepEqual({...end,roll:start.roll},start)
  assert.deepEqual(changes,[])
})

test('经过俯仰极点与滚转后，横拖仍绕屏幕竖轴，反向拖动回到原始朝向',()=>{
  for(const pitch of [0,Math.PI/2,-Math.PI/2,2.5]) {
    const v={yaw:.73,pitch,roll:1.2}
    const start=cameraRotation(v)
    rotateCamera(v,60,0,360)
    const next=cameraRotation(v)
    for(let i=0;i<3;i++) {
      assert.ok(Math.abs(next[3+i]-start[3+i])<1e-9)
      assert.ok(Math.abs(next[i]-(Math.cos(Math.PI/6)*start[i]+.5*start[6+i]))<1e-9)
    }
    rotateCamera(v,-60,0,360)
    assert.ok(cameraRotation(v).every((value,i)=>Math.abs(value-start[i])<1e-9))
  }
})

test('透视和正交下，中键平移后按鼠标锚定缩放至上下限，选定支点仍可原地旋转', async () => {
  const {api,send,drag}=await view()
  api.setMolecule(pair)
  for(const projection of ['orthographic','perspective']) {
    api.reset()
    api.setDisplay({projection})
    api.setCamera({yaw:.72,pitch:.45,roll:1.12})
    send('pointerdown',50,50,{button:1})
    send('pointermove',70,68,{button:1})
    send('pointerup',70,68,{button:1})
    const p=api.projectAtoms()[1]
    const fixed=()=>{
      const b=api.projectAtoms()[1]
      assert.ok(Math.hypot(b.x-p.x,b.y-p.y)<1e-7)
    }
    for (const deltaY of [-300,-30000,-100,30000,100,-150]) {
      send('wheel',p.x,p.y,{deltaY})
      fixed()
    }
    api.setPivot(['H26'])
    fixed()
    drag(30,40,130,150)
    fixed()
    const a=api.projectAtoms()[0]
    const at=api.unproject(a.x,a.y,a.z)
    assert.ok(Math.hypot(at.x,at.y,at.z+1)<1e-8)
    send('pointerdown',70,80,{button:2})
    send('pointermove',130,80,{button:2})
    send('pointercancel',130,80,{button:2})
    const stopped=api.getCamera()
    send('pointermove',190,80,{button:2})
    assert.deepEqual(api.getCamera(),stopped)
    fixed()
  }
})

test('前方氢遮住氧，旋转后点中氧；分栏缩放、复位和高亮不改结构', async () => {
  const { api, picks, changes, labels, drag, send, pixel, resize } = await view()
  api.setMolecule(pair)
  api.highlight(['O11', 'H26'])
  assert.ok(labels.includes('H26'))
  api.setTool('select')
  drag(180, 150)
  assert.equal(picks.at(-1), 'H26')
  assert.ok(pixel(180, 150)[1] > 185)
  api.setTool('navigate')
  drag(40, 40, 340, 40)
  api.setTool('select')
  drag(180, 150)
  assert.equal(picks.at(-1), 'O11')
  assert.ok(pixel(180, 150)[0] > pixel(180, 150)[1] + 90)
  send('wheel', 180, 150, { deltaY: -100 })
  api.reset()
  resize(260)
  drag(130, 150)
  assert.equal(picks.at(-1), 'H26')
  assert.deepEqual(api.getMolecule(), pair)
  assert.equal(changes.length, 0)
  api.destroy()
})

test('绘制、成键、双键、换元素与删除可以撤销和重做，取消拖动不提交', async () => {
  const { api, changes, drag, send, pixel } = await view()
  api.setTool('draw')
  drag(120, 150)
  api.setElement('O')
  drag(120, 150, 240, 150)
  const [carbon, oxygen] = api.getMolecule().atoms
  assert.deepEqual([carbon.element, oxygen.element], ['C', 'O'])
  assert.deepEqual(api.getMolecule().bonds, [{ a: carbon.id, b: oxygen.id, order: 1 }])
  const single = pixel(180, 150)
  drag(180, 150)
  assert.equal(api.getMolecule().bonds[0].order, 2)
  assert.notDeepEqual(pixel(180, 150), single)
  api.setElement('N')
  drag(240, 150)
  assert.equal(api.getMolecule().atoms[1].element, 'N')
  assert.equal(api.getMolecule().bonds[0].b, api.getMolecule().atoms[1].id)
  api.undo()
  api.setTool('select')
  drag(240, 150)
  send('keydown', 0, 0, { key: 'Delete' })
  assert.equal(api.getMolecule().atoms.length, 1)
  assert.deepEqual(api.getMolecule().bonds, [])
  api.undo()
  assert.equal(api.getMolecule().atoms[1].id, oxygen.id)
  api.redo()
  api.setTool('draw')
  const before = changes.length
  send('pointerdown', 120, 150)
  send('pointercancel', 140, 150)
  send('pointerup', 180, 150)
  assert.equal(changes.length, before)
  api.setElement('O')
  drag(120, 150, 190, 100)
  assert.notEqual(api.getMolecule().atoms[1].id, oxygen.id)
  changes.at(-1).atoms[0].x = Infinity
  assert.ok(Number.isFinite(api.getMolecule().atoms[0].x))
})

test('画笔与构建面板沿用同一换元素规则，新身份不复用重开前删除的编号', async () => {
  const { api, drag, changes, labels } = await view({ externalSelection:true })
  const ion = editMolecule({ atoms:[], bonds:[] }, { type:'fragment', fragment:'ionSodium' })
  assert.equal(ion.atoms[0].formalCharge, 1)
  ion.atoms[0].freeze = -1
  api.setMolecule(ion)
  api.setTool('draw')
  drag(180, 150)
  const [carbon] = api.getMolecule().atoms
  assert.equal(carbon.element, 'C')
  assert.equal(carbon.freeze, -1)
  assert.ok(!('formalCharge' in carbon))
  assert.notEqual(carbon.id, ion.atoms[0].id)
  api.highlight([carbon.id])
  assert.ok(labels.includes('C1'))
  const radical = { ...carbon, id:'C1', radical:2 }
  const pair = { atoms:[radical, { ...carbon, id:'C2', x:1.5 }], bonds:[] }
  api.setMolecule(JSON.parse(JSON.stringify(editMolecule(pair, { type:'delete', ids:['C2'] }))))
  drag(300, 150)
  const fresh = api.getMolecule().atoms[1]
  assert.notEqual(fresh.id, 'C2')
  assert.notEqual(fresh.id, carbon.id)
  api.setElement('N')
  drag(180, 150)
  assert.ok(!('radical' in api.getMolecule().atoms[0]))
  assert.equal(changes.length, 3)
})

test('导航、测量、绘图不执行键盘删除，外层选区独占点选和删除', async () => {
  for (const externalSelection of [false, true]) {
    const { api, drag, send, changes, picks } = await view({ externalSelection })
    api.setMolecule(pair)
    api.setElement('H')
    for (const tool of ['navigate', 'measure', 'draw', ...(externalSelection ? ['select'] : [])]) {
      api.setTool(tool)
      drag(180, 150)
      send('keydown', 0, 0, { key:'Delete' })
      send('keydown', 0, 0, { key:'Backspace' })
      assert.equal(api.deleteSelection(), false)
      assert.deepEqual(api.getMolecule(), pair)
    }
    assert.deepEqual(changes, [])
    if (externalSelection) assert.deepEqual(picks, [])
  }
})

test('空白拖动一次建两个原子和一条键，过短的拖动整笔拒绝，可继续绘制', async () => {
  const { api, drag, changes, errors } = await view()
  api.setTool('draw')
  drag(100, 150, 110, 150)
  assert.match(errors[0], /过近/)
  assert.deepEqual(api.getMolecule(), { atoms:[], bonds:[] })
  assert.equal(changes.length, 0)
  drag(100, 150, 200, 150)
  assert.equal(changes.length, 1)
  const { atoms, bonds } = changes[0]
  assert.equal(atoms.length, 2)
  assert.deepEqual(bonds, [{ a:atoms[0].id, b:atoms[1].id, order:1 }])
  api.undo()
  assert.equal(api.getMolecule().atoms.length, 0)
})

test('依次点击读出距离、键角和有符号二面角，转动视图不改值，第五点、空白和 Esc 可重选', async () => {
  const { api, drag, labels, send, changes, errors } = await view({ externalSelection:true })
  const chain = { bonds:[], atoms:[[0,1,0],[0,0,0],[1,0,0],[1,1,-1]]
    .map(([x,y,z],i) => ({ id:'C'+(i+1), element:'C', x, y, z })) }
  api.setMolecule(chain)
  api.setTool('measure')
  const click = i => {
    labels.length = 0
    const p = api.projectAtoms()[i]
    drag(p.x,p.y)
    return labels.join(' ')
  }
  click(0)
  assert.match(click(1), /1\.000 Å/)
  assert.match(click(2), /键角.*90\.00°/)
  assert.match(click(3), /二面角.*-45\.00°/)
  labels.length = 0
  drag(15, 20, 55, 30)
  assert.match(labels.join(' '), /-45\.00°/)
  assert.doesNotMatch(click(1), /Å|°/)
  assert.match(click(2), /1\.000 Å/)
  drag(15, 20)
  assert.doesNotMatch(click(0), /Å|°/)
  send('keydown', 0, 0, { key:'Escape' })
  assert.doesNotMatch(click(2), /Å|°/)
  assert.deepEqual(errors, [])
  assert.deepEqual(changes, [])
  assert.deepEqual(api.getMolecule(), chain)
})

test('共线时说明二面角不可定义，清空后仍可测距', async () => {
  const { api, drag, labels, changes, errors } = await view()
  const atoms = [0,1,2,3].map(x => ({ id:'C'+x, element:'C', x, y:0, z:0 }))
  api.setMolecule({ atoms, bonds:[] })
  api.setTool('measure')
  const points = api.projectAtoms()
  for (const p of points) drag(p.x,p.y)
  assert.match(errors[0], /共线/)
  assert.doesNotMatch(labels.join(' '), /NaN|Infinity/)
  drag(20,20)
  labels.length = 0
  for (const p of points.slice(0,2)) drag(p.x,p.y)
  assert.match(labels.join(' '), /1\.000 Å/)
  assert.deepEqual(changes, [])
})

test('结构库中的元素在同一光照下可用不同颜色区分', async () => {
  const { api, pixel } = await view()
  const elements = new Set(catalog.flatMap(item => item.atoms.map(([symbol]) => symbol)))
  const pixels = new Set()
  for (const element of elements) {
    api.setMolecule({ atoms:[{ element, id:element, x:0, y:0, z:0 }], bonds:[] })
    pixels.add(pixel(180,150).join())
  }
  assert.equal(pixels.size, elements.size)
})

test('测距使用真实 Å 坐标，键上选点返回氢；切换结构清空本地撤销栈', async () => {
  const { api, labels, picks, drag, changes } = await view()
  const mol = structuredClone(pair)
  mol.atoms[0].x = -0.5
  mol.atoms[1].x = 0.5
  api.setMolecule(mol)
  api.setTool('select')
  drag(180, 150)
  assert.equal(picks.at(-1), 'H26')
  api.setTool('measure')
  drag(130, 150)
  drag(230, 150)
  assert.ok(labels.some(t => /2\.236 Å/.test(t)))
  assert.equal(changes.length, 0)
  api.setTool('select')
  drag(230, 150)
  api.deleteSelection()
  assert.equal(api.getMolecule().source, 'test')
  api.setMolecule(pair)
  api.undo()
  assert.deepEqual(api.getMolecule(), pair)
  assert.throws(() => api.setMolecule({ atoms: [], bonds: pair.bonds }), /原子/)
  assert.deepEqual(api.getMolecule(), pair)
})

test('两个独立原子可连键、拆键，反馈到工作台后仍能撤销；错误输入不改绘制工具', async () => {
  const { api, changes, errors, drag } = await view()
  api.setTool('draw')
  api.setTool('unknown')
  api.setElement('Xx')
  assert.equal(errors.length, 2)
  drag(120, 150)
  drag(220, 150)
  assert.deepEqual(api.getMolecule().atoms.map(a => a.element), ['C', 'C'])
  drag(220, 150, 120, 150)
  api.setMolecule(changes.at(-1))
  api.setTool('select')
  drag(170, 150)
  assert.equal(api.deleteSelection(), true)
  assert.equal(api.getMolecule().bonds.length, 0)
  assert.equal(api.getMolecule().atoms.length, 2)
  api.undo()
  assert.equal(api.getMolecule().bonds.length, 1)
  api.undo()
  assert.equal(api.getMolecule().bonds.length, 0)
})

test('旋转后拖出的键保留起点深度，缩放不影响真实坐标', async () => {
  const { api, drag, send } = await view()
  api.setTool('draw')
  drag(180, 150)
  api.setTool('navigate')
  drag(0, 10, 150, 10)
  api.setTool('draw')
  drag(180, 150, 242, 150)
  const saved = api.getMolecule()
  assert.ok(Math.abs(saved.atoms[1].z - 1) < 1e-9)
  assert.ok(Math.abs(saved.atoms[1].x) < 1e-9)
  send('wheel', 180, 150, { deltaY: -200 })
  api.setTool('select')
  drag(264, 150)
  api.deleteSelection()
  assert.deepEqual(api.getMolecule().atoms, [saved.atoms[0]])
})

test('交叉处优先选中前方的键，即使另一条键后绘制', async () => {
  const { api, drag, picks } = await view()
  const atoms = [[-1, 0, 1], [1, 0, 1], [0, -1, -1], [0, 1, -1]]
    .map(([x, y, z], i) => ({ id: 'C' + (i + 1), element: 'C', x, y, z }))
  const bonds = [{ a: 'C1', b: 'C2', order: 1 }, { a: 'C3', b: 'C4', order: 1 }]
  api.setMolecule({ atoms, bonds })
  api.setTool('select')
  drag(180, 150)
  assert.equal(picks.at(-1), 'C1')
  api.deleteSelection()
  assert.deepEqual(api.getMolecule(), { atoms, bonds: [bonds[1]], source:'几何草图 · 未优化' })
})

test('外层框选获得相对 CSS 像素、半径和近小远大的深度，包含被遮挡的原子', async () => {
  const { api, drag, picks, send } = await view()
  api.setMolecule(pair)
  const [o, h] = api.projectAtoms()
  assert.deepEqual([o.id, h.id, o.x, h.x, o.y, h.y], ['O11', 'H26', 180, 180, 150, 150])
  assert.ok(h.z < o.z && h.r < o.r && h.r > 22 && h.r < 23)
  h.x = -999
  assert.equal(api.projectAtoms()[1].x, 180)
  drag(20, 10, 320, 10)
  const [front, back] = api.projectAtoms()
  assert.ok(front.z < back.z)
  drag(front.x, front.y)
  assert.equal(picks.at(-1), front.id)
  send('wheel', 180, 150, { deltaY: -150 })
  assert.ok(api.projectAtoms()[0].r > front.r)
})

test('刷新可从隐藏恢复，清除选择后不残留高亮或可删除对象', async () => {
  const { api, el, labels, changes, picks, drag } = await view()
  api.setMolecule(pair)
  api.highlight(['O11'])
  drag(180, 150)
  labels.length = 0
  api.clearSelection()
  assert.equal(api.deleteSelection(), false)
  el.clientWidth = 0
  api.refresh()
  assert.deepEqual(api.projectAtoms(), [])
  el.clientWidth = 486
  el.clientHeight = 202
  api.refresh()
  const [, h] = api.projectAtoms()
  assert.deepEqual([h.x, h.y], [243, 101])
  assert.deepEqual(labels, [])
  drag(h.x, h.y)
  assert.deepEqual(picks, ['H26', 'H26'])
  assert.deepEqual(changes, [])
})

test('外部换元素和批删后相机稳定且可重选，载入全新结构重新居中', async () => {
  const { api, drag, send, picks } = await view()
  api.setMolecule(pair)
  drag(20, 10, 125, 10)
  send('wheel', 180, 150, { deltaY: -150 })
  const orig = api.projectAtoms()[0]
  const replaced = pair.atoms.map((a, i) => ({ ...a, id: 'N' + i, element: 'N' }))
  api.setMolecule({ atoms: replaced, bonds: [] })
  const first = { ...orig, id: 'N0' }
  assert.deepEqual(api.projectAtoms()[0], first)
  api.setMolecule({ atoms: [replaced[0]], bonds: [] })
  assert.deepEqual(api.projectAtoms(), [first])
  drag(first.x, first.y)
  assert.equal(picks.at(-1), 'N0')
  api.setMolecule({ atoms: [{ ...replaced[0], x: 123 }], bonds: [] })
  assert.equal(api.projectAtoms()[0].x, 180)
  assert.equal(api.deleteSelection(), false)
})

test('窄画布的新增结构超出视野时自动容纳，保留旋转方向', async () => {
  const { api, drag, el } = await view({ externalSelection:true })
  const first = editMolecule({ atoms:[], bonds:[] }, { type:'add', element:'C' })
  const second = editMolecule(first, { type:'add', element:'N' })
  api.setMolecule(first)
  drag(15, 15, 60, 15)
  api.setMolecule(second)
  const [c,n] = api.projectAtoms()
  assert.ok(c.z < n.z)
  for (const { x, y, r } of [c,n]) {
    assert.ok(x-r >= 0 && x+r <= el.clientWidth && y-r >= 0 && y+r <= el.clientHeight)
  }
  api.setMolecule(first)
  assert.deepEqual(api.projectAtoms(), [c])
  api.setMolecule(second)
  assert.deepEqual(api.projectAtoms(), [c,n])
})
