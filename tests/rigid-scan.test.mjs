import assert from 'node:assert/strict'
import test from 'node:test'
import { rigidScan } from '../ui/rigid-scan.mjs'
import { editMolecule, measureGeometry } from '../ui/builder-core.mjs'
import { ethylbenzene } from './fixtures/molecules.mjs'

const xyz = a => [a.x,a.y,a.z]
const add = (a,b) => a.map((v,i) => v+b[i])
const sub = (a,b) => a.map((v,i) => v-b[i])
const mul = (a,k) => a.map(v => v*k)
const unit = a => mul(a,1/Math.hypot(...a))
const cross = ([x,y,z],[i,j,k]) => [y*k-z*j,z*i-x*k,x*j-y*i]

// 独立读取生成的文本，按 Z 矩阵参考次序复原坐标。只用原坐标固定整体位置
// 和前三点的朝向，其余各点均由已读行确定。比较 XYZ 还可识别镜像错误。
function reconstruct(mol, scan, step) {
  const { lines,order } = scan
  const source = new Map(mol.atoms.map(a => [a.id,a]))
  assert.equal(lines.length,mol.atoms.length+2)
  assert.equal(lines.at(-2),'')
  assert.deepEqual(new Set(order),new Set(source.keys()))
  const [variable,start,n,increment] = lines.at(-1).split(' ')
  assert.equal(lines.at(-1).split(' ').length,4)
  assert.ok(step >= 0 && step <= Number(n))
  const value = Number(start)+step*Number(increment)
  const coordinates = []
  let count = 0
  for (const [i,id] of order.entries()) {
    const fields = lines[i].split(' ')
    const ref = [], values = []
    assert.equal(fields.length,1+2*Math.min(i,3))
    assert.equal(fields[0],source.get(id).element)
    for (let j=1; j<fields.length; j+=2) {
      assert.match(fields[j],/^[1-9]\d*$/)
      const atom = coordinates[Number(fields[j])-1]
      assert.ok(atom && !ref.includes(atom))
      ref.push(atom)
      if (fields[j+1] === variable) {
        values.push(value)
        count++
      } else {
        assert.match(fields[j+1],/^-?\d+\.\d+$/)
        values.push(Number(fields[j+1]))
      }
    }
    const [o,j,k] = ref
    if (!o) { coordinates.push(xyz(source.get(id))); continue }
    const [r,theta,phi=0] = values
    if (!j) {
      coordinates.push(add(o,mul(unit(sub(xyz(source.get(id)),o)),r)))
      continue
    }
    const axis = unit(sub(j,o))
    const normal = unit(cross(axis,sub(k ?? xyz(source.get(id)),j)))
    const side = cross(normal,axis)
    const t = theta*Math.PI/180, p = phi*Math.PI/180
    const radial = sub(mul(side,Math.cos(p)),mul(normal,Math.sin(p)))
    coordinates.push(add(o,add(mul(axis,r*Math.cos(t)),mul(radial,r*Math.sin(t)))))
  }
  assert.equal(count,1)
  return new Map(order.map((id,i) => [id,coordinates[i]]))
}

function fixture() {
  // 故意打乱输入顺序。G 与 BA 共线，H 和 I 与 BC 共线，但两侧都有离轴参考。
  const coords = {
    H:[2,0,0], G:[0,-1,0], D:[1,0,1], E:[-.4,.25,-.9], B:[0,0,0],
    I:[-1,0,0], F:[2,1,.7], A:[0,1,0], C:[1,0,0],
  }
  const atoms = Object.entries(coords).map(([id,[x,y,z]]) => ({ id,element:'C',x,y,z }))
  const bonds = ['AB','BC','CD','BE','DF','BG','CH','BI'].map(([a,b]) => ({ a,b,order:1 }))
  return { atoms,bonds }
}

function verify(mol, ids, n, delta) {
  const saved = structuredClone(mol)
  const scan = rigidScan(mol,ids,n,delta)
  assert.deepEqual(scan.order.slice(0,ids.length),ids)
  const [variable,start,steps,increment] = scan.lines.at(-1).split(' ')
  assert.equal(variable,['R1','A1','D1'][ids.length-2])
  assert.equal(Number(start),scan.initial)
  assert.ok(Math.abs(scan.initial-measureGeometry(mol,ids)) < 1e-9)
  assert.equal(Number(steps),n)
  assert.equal(Number(increment),delta)
  assert.ok(Math.abs(scan.final-scan.initial-n*delta) < 1e-8)
  for (const step of [0,1,n]) {
    const actual = reconstruct(mol,scan,step)
    let value = scan.initial+step*delta
    if (ids.length === 4) value = ((value+180)%360+360)%360-180
    const target = step ? editMolecule(mol,{ type:'geometry',ids,value }) : mol
    for (const atom of target.atoms) {
      const error = Math.hypot(...sub(xyz(atom),actual.get(atom.id)))
      assert.ok(error < 1e-7, atom.id + ' 第 ' + step + ' 步的坐标偏差为 ' + error)
    }
  }
  assert.deepEqual(mol,saved)
  return scan
}

test('双原子距离扫描只有一行变量定义，步数不含初始点', () => {
  const mol = fixture()
  mol.atoms = mol.atoms.filter(a => ['B','C'].includes(a.id))
  mol.bonds = mol.bonds.slice(1,2)
  const scan = verify(mol,['C','B'],3,.05)
  assert.deepEqual(scan.lines.slice(0,3),['C','C 1 R1',''])
  assert.equal(scan.final,1.15)
})

test('距离扫描与角扫描移动选序末端整支，换序时固定侧与移动侧分别正确', () => {
  const mol = fixture()
  for (const ids of [['B','C'],['C','B'],['A','B','C'],['C','B','A']])
    verify(mol,ids,5,ids.length === 2 ? -.035 : 9)
})

test('沿 B→C 看从 A 到 D 顺时针为正，反向测量同号，跨 ±180° 保留连续终值', () => {
  const mol = fixture()
  const ids = ['A','B','C','D']
  const scan = verify(mol,ids,5,30)
  assert.equal(scan.initial,90)
  assert.equal(scan.final,240)
  assert.equal(verify(mol,ids.slice().reverse(),4,-30).initial,90)
  mol.atoms.find(a => a.id === 'D').z = -1
  const mirrored = verify(mol,ids,6,-45)
  assert.equal(mirrored.initial,-90)
  assert.equal(mirrored.final,-360)
})

test('环外键可带动完整芳环，Z 矩阵重建与画布几何相同', () => {
  const mol = ethylbenzene()
  for (const ids of [['C2','C3'],['C1','C2','C3'],['C1','C2','C3','C4']])
    verify(mol,ids,3,ids.length === 2 ? .1 : -15)
  assert.throws(() => rigidScan(mol,['C3','C4'],2,.02),/环内/)
  assert.throws(() => rigidScan(mol,['C2','C3','C4','C5'],2,10),/环内/)
})

test('共线或重合而无法无虚点建系时拒绝生成输入', () => {
  const mol = fixture()
  const linear = { atoms:mol.atoms.filter(a => ['B','C','H'].includes(a.id)), bonds:[mol.bonds[1],mol.bonds[6]] }
  assert.throws(() => rigidScan(linear,['B','C'],3,.1),/同侧离轴/)
  assert.throws(() => rigidScan(linear,['B','C','H'],2,-1),/共线/)
  assert.throws(() => rigidScan(mol,['A','B','C','H'],3,10),/共线/)
  mol.atoms.find(a => a.id === 'D').z = 0
  assert.throws(() => rigidScan(mol,['A','B','C','D'],3,10),/重合/)
})

test('拒绝不合法选序、未知连接关系、无效步长和越界终值', () => {
  const mol = fixture()
  const ids = ['B','C']
  for (const picked of [[],['B'],['B','B'],['A','C'],['A','B','C','D','E'],['B','Z']])
    assert.throws(() => rigidScan(mol,picked,1,1),/原子/)
  assert.throws(() => rigidScan({ ...mol,connectivityUnresolved:true },ids,1,.2),/连接表/)
  for (const n of [0,-1,2.5,'2',Infinity]) assert.throws(() => rigidScan(mol,ids,n,.1),/步数/)
  for (const dx of [0,1e-20,Infinity,NaN,'2']) assert.throws(() => rigidScan(mol,ids,1,dx),/步长/)
  assert.throws(() => rigidScan(mol,ids,4,-.25),/键长/)
  for (const dx of [30,-30]) assert.throws(() => rigidScan(mol,['A','B','C'],3,dx),/键角/)
})
