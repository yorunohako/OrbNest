import test from 'node:test'
import assert from 'node:assert/strict'
import { fitOverlay, suggestPairs } from '../ui/overlay-fit.mjs'
import { openOverlay, overlaySources, comparisonViews, compareTarget } from '../ui/overlay.mjs'
import { parseLog } from '../ui/results.mjs'
import { editMolecule } from '../ui/builder-core.mjs'
import { findSites, removeHydrogen } from '../ui/molecule.mjs'

function structure(coords, elements = ['C','N','O','H']) {
  const atoms = coords.map(([x,y,z],i) => ({
    id:elements[i] + (i+1), element:elements[i], x,y,z,
  }))
  return { id:'base', name:'母体', mol:{ atoms, bonds:[] } }
}
const base = structure([[1,1,1],[1,-1,-1],[-1,1,-1],[-1,-1,1]])
function move(source, fn) {
  const target = structuredClone(source)
  target.id = 'child'
  target.originId = source.id
  for (const a of target.mol.atoms) {
    const [x,y,z] = fn(a.x,a.y,a.z)
    Object.assign(a,{x,y,z})
  }
  return target
}
const offAxis = (x,y,z) => [4 + .6*y - .8*z, -5 + .8*y + .6*z, x+9]
const close = (a,b) => assert.ok(Math.abs(a-b) < 1e-10, a+' ≠ '+b)
function aligned(result,reference) {
  close(result.rmsd,0)
  for (const atom of result.atoms) {
    const expected = reference.mol.atoms.find(a => a.id === atom.id)
    for (const k of ['x','y','z']) close(atom[k],expected[k])
  }
}

test('非对称构型经任意轴旋转、180° 旋转和平移后回到同一参考系，三个原件均不变', () => {
  const r = structure([[2,-3,1],[5,1,0],[1,1,2],[4,5,-6]])
  const p = move(r,offAxis), q = move(r,(x,y,z) => [-x,1-y,z+2])
  const snapshot = structuredClone([r,p,q])
  for (const target of [p,q]) {
    const result = fitOverlay(r,target)
    aligned(result,r)
    assert.equal(result.count,4)
    assert.equal(result.displacements.length,4)
    result.displacements.forEach(d => close(d.distance,0))
  }
  assert.deepEqual([r,p,q],snapshot)
})

test('正四面体手性镜像的最优正规旋转残差恰为 2 Å，禁止反射', () => {
  const mirror = move(base,(x,y,z) => [-x,y,z])
  const {rmsd,rotation:[[a,b,c],[d,e,f],[g,h,i]]} = fitOverlay(base,mirror)
  close(a*(e*i-f*h) - b*(d*i-f*g) + c*(d*h-e*g),1)
  close(rmsd,2)
})

test('等权 RMSD 不消除缩放，逐对位移方向为对齐后目标减参照', () => {
  const target = move(base,(x,y,z) => [2*x,2*y,3*z])
  const result = fitOverlay(base,target)
  close(result.rmsd,Math.sqrt(6))
  const {reference,target:id,dx,dy,dz,distance} = result.displacements[2]
  assert.deepEqual([reference,id],['O3','O3'])
  close(dx,-1)
  close(dy,1)
  close(dz,-2)
  close(distance,Math.sqrt(6))
})

test('三对重原子足以刚体拟合，氢随整体变换且不计入拟合', () => {
  const target = move(base,offAxis)
  target.mol.atoms.at(-1).z += 3
  const result = fitOverlay(base,target,{mode:'heavy'})
  close(result.rmsd,0)
  assert.equal(result.count,3)
  assert.equal(result.atoms.length,4)
  close(result.atoms[3].x,2)
  assert.ok(fitOverlay(base,target).rmsd > 0)
  target.mol.atoms.pop()
  assert.throws(() => fitOverlay(base,target),/数量|原子数/)
  close(fitOverlay(base,target,{mode:'heavy'}).rmsd,0)
})

test('少于三对、任一侧共线或重合、无效坐标和重复 ID 都拒绝', () => {
  const r = structure([[0,0,0],[1,0,0],[1,1,0]])
  for (const t of [
    structure([[0,0,0],[1,1,1],[3,3,3]]),
    structure([[2,2,2],[2,2,2],[2,2,2]]),
  ]) {
    assert.throws(() => fitOverlay(r,t,{confirmed:true}),/共线/)
    assert.throws(() => fitOverlay(t,r,{confirmed:true}),/共线/)
  }
  const bad = move(r,offAxis)
  bad.mol.atoms[2].x = NaN
  assert.throws(() => fitOverlay(r,bad),/坐标/)
  bad.mol.atoms[2] = bad.mol.atoms[1]
  assert.throws(() => fitOverlay(r,bad),/重复/)
  assert.throws(() => fitOverlay(r,r,{mode:'manual',pairs:[['C1','C1'],['N2','N2']]}),/三对|3 对/)
})

test('独立来源相同编号、同源错序和对称同元素都先确认，保留按 ID 的建议', () => {
  const target = move(base,offAxis)
  delete target.originId
  assert.throws(() => fitOverlay(base,target),/确认/)
  target.originId = base.id
  target.mol.atoms.reverse()
  assert.match(suggestPairs(base,target).reason,/顺序/)
  assert.throws(() => fitOverlay(base,target),/确认/)
  aligned(fitOverlay(base,target,{confirmed:true}),base)

  const water = structure([[0,0,0],[1,1,0],[1,-1,0]],['O','H','H'])
  water.mol.bonds = ['H2','H3'].map(b => ({a:'O1',b,order:1}))
  const copy = move(water,offAxis)
  assert.match(suggestPairs(water,copy).reason,/对称/)
  assert.throws(() => fitOverlay(water,copy),/确认/)
  aligned(fitOverlay(water,copy,{confirmed:true}),water)
})

test('手选配对允许子集和换号，拒绝一对多、错元素、失效 ID 及缺项', () => {
  const target = move(base,offAxis)
  target.mol.atoms[1].id = 'A'
  const pairs = [['C1','C1'],['N2','A'],['O3','O3']]
  const manual = p => fitOverlay(base,target,{mode:'manual',pairs:p})
  const result = manual(pairs)
  close(result.rmsd,0)
  assert.equal(result.count,3)
  assert.equal(result.displacements[1].target,'A')
  assert.throws(() => manual([...pairs,pairs[0]]),/重复/)
  assert.throws(() => manual([...pairs,['H4','O3']]),/重复/)
  assert.throws(() => manual([pairs[0],pairs[1],['O3','H4']]),/元素/)
  assert.throws(() => manual([pairs[0],['N2','N2'],pairs[2]]),/不存在|失效/)
  assert.throws(() => manual([pairs[0],['N2'],pairs[2]]),/配对/)
})

test('仅有一份坐标时告知如何补充，忽略无坐标步骤及缺源、截断或有歧义的日志', () => {
  const text = ['#p HF/STO-3G SP','------',' Standard orientation:',
    '----',' Center',' Number','----','1 6 0 1 1 1','2 7 0 1 -1 -1',
    '3 8 0 -1 1 -1','4 1 0 -1 -1 1','-----'].join('\n')
  const record = parseLog(text,'test.log')
  const project = {steps:[base,structure([])],records:[
    parseLog(text.slice(0,-6),'incomplete.log'),
    {...record,available:false},{...record,linkIssue:'多步来源不一致'},
  ]}
  let message
  assert.equal(openOverlay({project,step:base,notify:m => { message = m }}),null)
  assert.match(message,/添加|导入/)
  project.records.push(record)
  const snapshot = structuredClone(project)
  const sources = overlaySources(project)
  assert.equal(sources.length,2)
  assert.match(sources[1].name,/test.*第 3 行/)
  assert.throws(() => fitOverlay(...sources),/确认/)
  aligned(fitOverlay(...sources,{confirmed:true}),base)
  assert.deepEqual(project,snapshot)
})

// Record projected sphere centres and bond segments at the canvas boundary.
function pane() {
  const dots = [], bonds = [], labels = [], events = new Map()
  const ctx = {
    setTransform() {},fillRect() {dots.length = bonds.length = labels.length = 0},
    measureText() {return {width:18}},strokeText(){},fillText(label){labels.push(label)},
    arc(x,y) {dots.push([x,y])},lineTo(x,y) {bonds.push([x,y])},
    moveTo() {},fill() {},beginPath() {},stroke() {},
  }
  const canvas = {
    style:{},clientWidth:400,clientHeight:300,getContext:() => ctx,
    getBoundingClientRect() {return {left:0,top:0,width:this.clientWidth,height:this.clientHeight}},
    setAttribute() {},remove() {},setPointerCapture() {},releasePointerCapture() {},
    addEventListener(type,f,{signal}) {
      events.set(type,f)
      signal.addEventListener('abort',() => events.delete(type))
    },
  }
  const ownerDocument = {
    createElement:() => canvas,
    defaultView:{ResizeObserver:class {observe() {} disconnect() {}}},
  }
  canvas.ownerDocument=ownerDocument
  return {ownerDocument,replaceChildren() {},dots,bonds,events,labels,
    drag(button,dx,dy) {
      const event={pointerId:1,pointerType:'mouse',button,buttons:[1,4,2][button],
        clientX:140,clientY:120,preventDefault() {},stopPropagation() {}}
      events.get('pointerdown')({...event,type:'pointerdown'})
      event.clientX+=dx; event.clientY+=dy
      events.get('pointermove')({...event,type:'pointermove',button:-1})
      events.get('pointerup')({...event,type:'pointerup',buttons:0})
    },
    key(key) {events.get('keydown')({key,preventDefault() {},stopPropagation() {}})}}
}

test('分屏叠合仅对项目分支沿用母体标签，独立日志仍按自身坐标行编号', () => {
  const water = editMolecule({atoms:[],bonds:[]},{type:'fragment',fragment:'solvWater',ids:[]})
  const branch = removeHydrogen(water,findSites(water)[0])
  const project = {steps:[{id:'a',mol:water},{id:'b',originId:'a',mol:branch}],records:[
    {id:'c',kind:'calculation',available:true,source:'test.log',stepId:'b',
      evidence:{geometry:{line:1}},geometry:branch.atoms.map(({element,x,y,z})=>[element==='H'?1:8,x,y,z])},
  ]}
  const layers = overlaySources(project).slice(1).map(source=>({source,mol:source.mol,color:'#222'}))
  const panes = [pane(),pane()]
  const views = comparisonViews(panes,layers,{preview:true,numbered:true})
  assert.deepEqual(panes[0].labels.sort(),['H3','O1'])
  assert.deepEqual(panes[1].labels.sort(),['H2','O1'])
  views.destroy()
})

test('分屏共享滚转、平移和缩放，同步过程保留各自的原始中心，重建视图保留相机', () => {
  const target=move(base,(x,y,z)=>[x+1000,y-200,z+300])
  const layers=[base,target].map(({mol})=>({mol,color:'#222222'}))
  const panes=[pane(),pane()]
  let camera={yaw:0,pitch:0,roll:Math.PI/2,zoom:1,panX:24,panY:-8}
  const views=comparisonViews(panes,layers,{preview:true,camera,onCamera:p=>{camera=p}})
  const center=axis=>panes[0].dots.reduce((sum,p)=>sum+p[axis],0)/4
  close(center(0),224)
  close(center(1),142)
  assert.deepEqual(panes[0].dots,panes[1].dots)
  panes[1].drag(1,18,13)
  close(center(0),242)
  close(center(1),155)
  assert.deepEqual(panes[0].dots,panes[1].dots)
  panes[0].drag(2,24,0)
  assert.ok(camera.roll>Math.PI/2)
  assert.deepEqual(panes[0].dots,panes[1].dots)
  panes[1].key('+')
  assert.ok(camera.zoom>1)
  assert.deepEqual(panes[0].dots,panes[1].dots)
  const expected=structuredClone(panes[0].dots)
  views.destroy()
  const next=comparisonViews(panes,layers,{preview:true,camera})
  assert.deepEqual(panes[0].dots,expected)
  assert.deepEqual(panes[1].dots,expected)
  next.destroy()
})

test('三屏共用同一中心和比例，任一屏旋转和缩放同步，关闭后移除手势', () => {
  const mol = structure([[0,0,0],[0,1,0],[1,0,0]]).mol
  const wider = structuredClone(mol)
  wider.atoms.push({id:'H4',element:'H',x:5,y:0,z:0})
  const layers = [mol,wider,mol].map(mol => ({mol,color:'#313233'}))
  const panes = [pane(),pane(),pane()]
  const before = structuredClone(layers)
  const views = comparisonViews(panes,layers,{camera:{yaw:0,pitch:0,zoom:1}})
  const same = () => {
    assert.deepEqual(panes[0].dots,panes[2].dots)
    for (const point of panes[0].dots) assert.ok(panes[1].dots.some(
      other => point[0] === other[0] && point[1] === other[1]))
  }
  same()
  const initial = structuredClone(panes[0].dots)
  panes[1].key('ArrowRight')
  same()
  assert.notDeepEqual(panes[0].dots,initial)
  const rotated = structuredClone(panes[1].dots)
  panes[2].key('+')
  same()
  assert.notDeepEqual(panes[1].dots,rotated)
  assert.deepEqual(layers,before)
  views.destroy()
  assert.ok(panes.every(p => !p.events.size))
})

test('未对齐的原始坐标单独居中，旋转和缩放不把另一屏移出画布', () => {
  const other = move(base,(x,y,z) => [x+1000,y-200,z+300])
  const layers = [base,other].map(({mol}) => ({mol,color:'#222222'}))
  const panes = [pane(),pane()]
  let camera
  const views = comparisonViews(panes,layers,{preview:true,onCamera:p => {camera = p}})
  panes[1].key('ArrowRight')
  panes[0].key('-')
  assert.deepEqual(panes[0].dots,panes[1].dots)
  assert.ok(panes[1].dots.every(([x,y]) => x > 0 && x < 400 && y > 0 && y < 300))
  views.destroy()
  // Applying the accepted fit must not retain the raw target's offset.
  const fit = fitOverlay(base,other)
  layers[1].mol = {atoms:fit.atoms,bonds:[]}
  const merged = comparisonViews([panes[0]],layers,{camera})
  assert.ok(panes[0].dots.every(([x,y]) => x > 0 && x < 400 && y > 0 && y < 300))
  merged.destroy()
})

test('配对预览各自居中并保持同一 Å 比例，不能把长短相差一倍的键画成等长', () => {
  const small=structure([[-2,0,0],[0,0,0],[2,0,0]])
  const large=move(small,(x,y,z)=>[2*x+200,y-300,z+400])
  const panes=[pane(),pane()]
  const views=comparisonViews(panes,[small,large].map(s=>({mol:s.mol,color:'#222222'})),{preview:true})
  const width=({dots})=>Math.abs(dots[2][0]-dots[0][0])
  for (const p of panes) assert.deepEqual(p.dots[1],[200,150])
  close(width(panes[1]),2*width(panes[0]))
  panes[0].key('-')
  close(width(panes[1]),2*width(panes[0]))
  views.destroy()
})

test('叠合复用各结构自身键表，禁止跨目标连键', () => {
  const a = structure([[-3,0,0],[-2,0,0],[-1,1,0]])
  a.mol.bonds.push({a:'C1',b:'N2',order:1})
  const b = move(a,(x,y,z) => [x+4,y,z])
  const p = pane()
  const views = comparisonViews([p],[a,b].map(s => ({mol:s.mol,color:'#222'})))
  assert.equal(p.dots.length,6)
  assert.equal(p.bonds.length,2)
  assert.ok(p.bonds[0][0] < 200 && p.bonds[1][0] > 200)
  views.destroy()
})

test('歧义确认只绑定已显示的配对，重选、撤销配对或错误都不能延用原数值', () => {
  const candidate = move(base,offAxis)
  candidate.mol.atoms.reverse()
  const pending = compareTarget(base,candidate,'all')
  assert.equal(pending.result,undefined)
  assert.equal(pending.pairs.length,4)
  assert.match(pending.reason,/顺序/)
  const accepted = compareTarget(base,candidate,'all',pending.pairs,true)
  close(accepted.result.rmsd,0)
  assert.equal(compareTarget(base,candidate,'heavy').result,undefined)
  const reduced = pending.pairs.slice(0,3)
  assert.equal(compareTarget(base,candidate,'all',reduced,true).result,undefined)
  assert.equal(compareTarget(base,candidate,'manual',reduced).result,undefined)
  close(compareTarget(base,candidate,'manual',reduced,true).result.rmsd,0)
  const bad = compareTarget(base,candidate,'manual',reduced.slice(1),true)
  assert.equal(bad.result,undefined)
  assert.match(bad.error,/三对|3 对/)
})
