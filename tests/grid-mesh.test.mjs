import test from 'node:test'
import assert from 'node:assert/strict'
import { parseCube, prepareGrid, isosurface, initialLevel } from '../ui/grid-mesh.mjs'

const cube = [
  'Density + phase', 'Generated test only', '-1 0 0 0 1',
  '2 1 0 0', '2 0 1 0', '2 0 0 1', '8 0 0.5 0.5 0',
  '1 17', ' -1D+00 -0.8 -0.6 -0.4', ' 0.4 0.6 0.8 1.0', ''
].join('\n')
const close = (actual, value) => assert.ok(Math.abs(actual - value) < 1e-5, actual + ' ≠ ' + value)

test('单轨道 Cube 支持 D 指数、Bohr 与 Å，坐标和网格同步换算', () => {
  const g = parseCube(cube, 'mo.cub')
  assert.deepEqual(g.dims, [2, 2, 2])
  assert.equal(g.name, 'mo.cub')
  assert.equal(g.orbital, 17)
  close(g.atoms[0].x, .2645886)
  close(g.axes[0][0], .5291772)
  assert.deepEqual(Array.from(g.values), [-1,-.8,-.6,-.4,.4,.6,.8,1])
  const a = parseCube(cube.replaceAll('\n2 ', '\n-2 '))
  close(a.atoms[0].y, .5)
  close(a.axes[2][2], 1)
})

test('拒绝不完整、混合坐标单位、多标量、超大或无效输入', () => {
  for (const bad of [cube.slice(0,-5), cube+'1', cube.replace('-1D+00','NaN'),cube.replace('-1D+00','1e200'),cube.replace('1 17','2 17 18'),
    cube.replace('\n2 ','\n-2 '), cube.replace('-1 0 0 0 1', '1 0 0 0 2'),
    cube.replace('2 1 0 0','200000 1 0 0'),cube.replace('2 0 0 1','2 0 1 0'), cube.replace('8 0 0.5','200 0 0.5')]) {
    assert.throws(() => prepareGrid(parseCube(bad)))
  }
  const g = parseCube(cube)
  assert.throws(() => prepareGrid({...g, values:[0,1]}))
  assert.throws(() => prepareGrid({...g, kind:'esp', potential:[1]}))
  assert.throws(() => prepareGrid({...g, kind:'esp', potential:null}))
})

function field(n, f) {
  const values = [], potential = []
  for (let x=0;x<n;x++) for (let y=0;y<n;y++) for (let z=0;z<n;z++) {
    values.push(f(x,y,z))
    potential.push(2*x-y+z)
  }
  return {kind:'cube', dims:[n,n,n], origin:[0,0,0], axes:[[1,0,0],[0,1,0],[0,0,1]], values,
    potential, atoms:[{atomicNumber:1,x:0,y:1,z:0}],name:'synthetic.cube'}
}

test('斜轴平面等值面按世界坐标插值，含原点、法向、静电势和两相位', () => {
  const g = prepareGrid({...field(4, x => x - 1.5), origin:[5,2,3], axes:[[2,0,0],[1,1,0],[0,0,-1]]})
  for (const level of [-.25,.25]) {
    const {vertices, triangles} = isosurface(g,level)
    assert.ok(triangles.length > 0)
    assert.ok(triangles.every(i => i>=0 && i < vertices.length/7))
    const a = 1.5 + level
    for (let i=0; i<vertices.length; i+=7) {
      const [x,y,z,nx,ny,nz,p]=vertices.slice(i,i+7)
      close(x-5,2*a+y-2)
      close(p,2*a-(y-2)+3-z)
      close(Math.abs(nx),Math.SQRT1_2)
      close(nx+ny,0)
      close(nz,0)
    }
  }
})

test('穿过整层采样点的平面没有重复三角形、裂缝或零面积面', () => {
  const g = prepareGrid(field(4, x => x))
  const {vertices:v,triangles:t}=isosurface(g,1)
  let area = 0
  for (let i=0;i<t.length;i+=3) {
    const [a,b,c]=[t[i]*7,t[i+1]*7,t[i+2]*7]
    const triangle = Math.abs((v[b+1]-v[a+1])*(v[c+2]-v[a+2])-(v[b+2]-v[a+2])*(v[c+1]-v[a+1]))/2
    assert.ok(triangle>0)
    area += triangle
  }
  close(area,9)
  assert.equal(isosurface(g,4).triangles.length,0)
  assert.throws(() => isosurface(g,NaN))
})

test('有界球面相邻三角形共用边，不穿透椭球的内层', () => {
  const g=prepareGrid(field(16,(x,y,z)=>(x-7.5)**2+(y-7.5)**2+(z-7.5)**2))
  const {vertices:v,triangles:t}=isosurface(g,25)
  assert.ok(t.length>300)
  const edges = new Map()
  for(let i=0; i<t.length; i+=3) for(let j=0; j<3; j++) {
    const a=t[i+j], b=t[i+(j+1)%3]
    const key=[Math.min(a,b),Math.max(a,b)].join('/')
    edges.set(key, (edges.get(key)??0)+1)
  }
  assert.ok([...edges.values()].every(n=>n===2))
  for(let i=0;i<v.length;i+=7) assert.ok(Math.abs(Math.hypot(v[i]-7.5,v[i+1]-7.5,v[i+2]-7.5)-5)<.08)
})

test('初始等值兼顾小量级、整体偏移和密度默认值', () => {
  for(const range of [[0,1e-6], [20,24], [-8,-7], [-.3,.3]]) {
    const g = prepareGrid(field(2,x=>range[x]))
    const threshold = initialLevel(g)
    assert.ok(threshold>0 && [1,-1].some(k=>k*threshold>range[0] && k*threshold<range[1]))
  }
  assert.equal(initialLevel(prepareGrid({...field(3,x=>x),kind:'density'})),.001)
})
