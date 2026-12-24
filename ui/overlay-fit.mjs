import { validateMol } from './molecule.mjs'

// Independent imports often reuse C1, H2, etc. Even within a lineage,
// equal local neighbourhoods can hide a symmetry or an atom permutation.
function environments(mol) {
  const elements = new Map(mol.atoms.map(a => [a.id,a.element]))
  const groups = new Map(mol.atoms.map(a => [a.id,[]]))
  for (const {a,b,order} of mol.bonds) {
    groups.get(a).push(order + elements.get(b))
    groups.get(b).push(order + elements.get(a))
  }
  return atom => atom.element + '/' + groups.get(atom.id).sort().join(',')
}

export function suggestPairs(reference,target,mode = 'all') {
  if (!['all','heavy'].includes(mode)) throw new Error('请选择全原子、重原子或手选配对。')
  const selected = s => validateMol(s.mol).atoms.filter(a => mode === 'all' || a.element !== 'H')
  const left = selected(reference), right = selected(target)
  if (left.length !== right.length)
    throw new Error((mode === 'all' ? '原子数不同，请改用重原子或' : '重原子数不同，请') + '手选配对。')
  const byId = new Map(left.map(a => [a.id,a.element]))
  const shared = new Set(), free = new Map()
  // Reserve exact ID matches before proposing same-element substitutions.
  for (const atom of right) {
    if (byId.get(atom.id) === atom.element) shared.add(atom.id)
    else {
      if (!free.has(atom.element)) free.set(atom.element,[])
      free.get(atom.element).push(atom.id)
    }
  }
  for (const ids of free.values()) ids.reverse()
  const pairs = left.map(({id,element}) => {
    const other = shared.has(id) ? id : free.get(element)?.pop()
    if (!other) throw new Error('两侧元素组成不同，请手选需要比较的原子。')
    return [id,other]
  })
  const lineage = s => s.originId ?? s.id
  const reasons = []
  if (!lineage(reference) || lineage(reference) !== lineage(target) || reference.untraced || target.untraced)
    reasons.push('无法追溯到同一母体')
  if (left.some((atom,i) => atom.id !== right[i].id || atom.element !== right[i].element))
    reasons.push('原子编号或顺序不同')
  const a = left.map(environments(reference.mol)), b = right.map(environments(target.mol))
  if (new Set(a).size !== a.length || new Set(b).size !== b.length)
    reasons.push('存在可能对称的同元素原子')
  else if (!reasons.length && a.some((group,i) => group !== b[i]))
    reasons.push('原子成键环境不同')
  return { pairs,reason:reasons.join('，') }
}

const xyz = a => [a.x,a.y,a.z]
const sub = (a,b) => a.map((n,i) => n-b[i])
const dot = (a,b) => a[0]*b[0]+a[1]*b[1]+a[2]*b[2]
const mul = (matrix,v) => matrix.map(row => dot(row,v))

function centered(atoms,side) {
  const center = [0,0,0]
  for (const atom of atoms) xyz(atom).forEach((n,i) => { center[i] += n / atoms.length })
  const points = atoms.map(atom => sub(xyz(atom),center))
  const axis = points.reduce((u,v) => Math.hypot(...u) > Math.hypot(...v) ? u : v)
  // A single isotropic scale per set keeps the quaternion problem well
  // conditioned. The rotation is always applied to unscaled coordinates.
  const scale = Math.hypot(...axis)
  if (scale && Number.isFinite(scale)) {
    for (const p of points) for (let k = 0; k < 3; k++) p[k] /= scale
    const [x,y,z] = axis
    // 轴向偏移至少要超出高斯坐标的舍入误差，避免近直线的法向被末位小数决定。
    if (points.some(([a,b,c]) => Math.hypot(y*c-z*b,z*a-x*c,x*b-y*a) > Math.max(1e-8,1e-5/scale)))
      return {center,points}
  }
  throw new Error(side + '的配对原子共线、重合或过于接近直线，请改选分布更广的原子。')
}

// Jacobi eigensolver on the 4×4 symmetric Horn matrix. The largest
// algebraic eigenvalue (not largest magnitude) gives the best rotation.
function quaternion(m) {
  const v = m.map((row,i) => row.map((_,j) => Number(i === j)))
  for (let iter = 0; iter < 80; iter++) {
    let p = 0, q = 1
    for (let i = 0; i < 4; i++) for (let j = i+1; j < 4; j++)
      if (Math.abs(m[i][j]) > Math.abs(m[p][q])) { p = i; q = j }
    const a = m[p][p], b = m[p][q], d = m[q][q]
    if (Math.abs(b) <= 1e-15 * Math.max(...m.map((row,i) => Math.abs(row[i])))) break
    const theta = Math.atan2(2*b,d-a)/2
    const c = Math.cos(theta), s = Math.sin(theta)
    for (let k = 0; k < 4; k++) {
      if (k !== p && k !== q) {
        const x = m[k][p], y = m[k][q]
        m[k][p] = m[p][k] = c*x-s*y
        m[k][q] = m[q][k] = s*x+c*y
      }
      const x = v[k][p], y = v[k][q]
      v[k][p] = c*x-s*y
      v[k][q] = s*x+c*y
    }
    m[p][p] = c*c*a-2*c*s*b+s*s*d
    m[q][q] = s*s*a+2*c*s*b+c*c*d
    m[p][q] = m[q][p] = 0
  }
  const values = m.map((row,i) => row[i])
  const k = values.indexOf(Math.max(...values))
  const q = v.map(row => row[k])
  const length = Math.hypot(...q)
  return q.map(n => n/length)
}

function rotationFrom(source,destination) {
  const covariance = Array.from({length:3},() => [0,0,0])
  source.forEach((p,k) => {
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++)
      covariance[i][j] += p[i]*destination[k][j]
  })
  const [[xx,xy,xz],[yx,yy,yz],[zx,zy,zz]] = covariance
  const [w,x,y,z] = quaternion([
    [xx+yy+zz, yz-zy, zx-xz, xy-yx],
    [yz-zy, xx-yy-zz, xy+yx, xz+zx],
    [zx-xz, xy+yx, yy-xx-zz, yz+zy],
    [xy-yx, xz+zx, yz+zy, zz-xx-yy],
  ])
  const rotation = [
    [1-2*(y*y+z*z),2*(x*y-w*z),2*(x*z+w*y)],
    [2*(x*y+w*z),1-2*(x*x+z*z),2*(y*z-w*x)],
    [2*(x*z-w*y),2*(y*z+w*x),1-2*(x*x+y*y)],
  ]
  // 协方差的负行列式只表示反向拟合可能更优，不能据此把结构变化判成镜像。
  const determinant=xx*(yy*zz-yz*zy)-xy*(yx*zz-yz*zx)+xz*(yx*zy-yy*zx)
  return {rotation,determinant}
}

export function fitOverlay(reference,target,{mode='all',pairs,confirmed=false} = {}) {
  if (mode !== 'manual') {
    const proposal = suggestPairs(reference,target,mode)
    if (proposal.reason && confirmed !== true) throw new Error(proposal.reason + '，请确认配对。')
    pairs = proposal.pairs
  } else {
    validateMol(reference.mol)
    validateMol(target.mol)
  }
  if (!Array.isArray(pairs) || pairs.length < 3) throw new Error('请至少选择三对不共线的原子。')
  const index = s => new Map(s.mol.atoms.map(a => [a.id,a]))
  const a = index(reference), b = index(target)
  const left = [], right = []
  for (const pair of pairs) {
    if (!Array.isArray(pair) || pair.length !== 2) throw new Error('原子配对不完整。')
    const [i,j] = pair
    if (!a.has(i) || !b.has(j)) throw new Error('原子不存在或配对重复，请逐对核对。')
    if (a.get(i).element !== b.get(j).element) throw new Error(i+' 与 '+j+' 元素不同，不能配对。')
    left.push(a.get(i))
    right.push(b.get(j))
    a.delete(i)
    b.delete(j)
  }
  const fixed = centered(left,'参照'), moving = centered(right,'目标')
  const {rotation,determinant} = rotationFrom(moving.points,fixed.points)
  const translation = sub(fixed.center,mul(rotation,moving.center))
  const atoms = target.mol.atoms.map(atom => {
    const [x,y,z] = mul(rotation,sub(xyz(atom),moving.center)).map((n,k) => n+fixed.center[k])
    if (![x,y,z].every(Number.isFinite)) throw new Error('坐标超出可计算范围，请核对单位和原始数据。')
    return {...atom,x,y,z}
  })
  const moved = new Map(atoms.map(a => [a.id,a]))
  const displacements = pairs.map(([reference,target],i) => {
    const [dx,dy,dz] = sub(xyz(moved.get(target)),xyz(left[i]))
    return {reference,target,dx,dy,dz,distance:Math.hypot(dx,dy,dz)}
  })
  const count = pairs.length
  const rmsd = Math.sqrt(displacements.reduce((sum,d) => sum+d.distance**2,0)/count)
  if (!Number.isFinite(rmsd)) throw new Error('位移超出可计算范围，请核对原始坐标。')
  let mirrored=false
  if (count>=4 && determinant<0 && displacements.some(d=>d.distance>1e-5)) {
    // 仅用反射作诊断，绝不返回反射坐标。仍保留正旋转 RMSD 供独立数值核对。
    const flip=([x,y,z])=>[-x,y,z]
    const reversed=rotationFrom(moving.points.map(flip),fixed.points).rotation
    mirrored=right.every((atom,i)=>{
      const rotated=mul(reversed,flip(sub(xyz(atom),moving.center)))
      return Math.hypot(...sub(rotated,sub(xyz(left[i]),fixed.center)))<=1e-5
    })
  }
  return {atoms,rotation,translation,displacements,count,rmsd,mirrored}
}
