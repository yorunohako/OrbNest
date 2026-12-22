import { ELEMENTS, findHydrogenSites, validateMol } from './molecule.mjs'
import { preset } from './catalog.mjs'

const rad = Math.PI / 180
const axes = { x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] }
const xyz = a => [a.x, a.y, a.z]
function put(a, p) { [a.x, a.y, a.z] = p }
const plus = (u, v) => u.map((x, i) => x + v[i])
const minus = (u, v) => u.map((x, i) => x - v[i])
const times = (u, k) => u.map(x => x * k)
const dot = (u, v) => u[0]*v[0] + u[1]*v[1] + u[2]*v[2]
const cross = ([x,y,z], [a,b,c]) => [y*c-z*b, z*a-x*c, x*b-y*a]
const norm = u => Math.hypot(...u)
const vector = (a, b) => minus(xyz(b), xyz(a))
const projectOff = (v, u) => minus(v, times(u, dot(v, u)))
function unit(u, message = '原子重合，无法确定方向') {
  const n = norm(u)
  if (!Number.isFinite(n) || n < 1e-9) throw new Error(message)
  return times(u, 1/n)
}
function perpendicular(u) {
  return unit(cross(u, Math.abs(u[2]) < .9 ? axes.z : axes.y))
}
function turn(v, u, angle) {
  const c = Math.cos(angle), s = Math.sin(angle)
  return plus(plus(times(v, c), times(cross(u, v), s)), times(u, (1-c)*dot(u, v)))
}
function coordinates(p) {
  if (!Array.isArray(p) || p.length !== 3 || ![p[0],p[1],p[2]].every(Number.isFinite))
    throw new Error('请输入三个有效坐标分量')
  return p
}
function selection(mol, ids) {
  if (!Array.isArray(ids) || new Set(ids).size !== ids.length) throw new Error('选区无效或含重复原子')
  const byId = new Map(mol.atoms.map(a => [a.id, a]))
  return Array.from(ids, id => {
    if (!byId.has(id)) throw new Error('所选原子已不存在，请重新选择')
    return byId.get(id)
  })
}
function graph(mol) {
  const atoms = new Map(mol.atoms.map(a => [a.id, a]))
  const links = new Map(mol.atoms.map(a => [a, []]))
  for (const bond of mol.bonds) {
    const a = atoms.get(bond.a), b = atoms.get(bond.b)
    links.get(a).push({ atom: b, order: bond.order })
    links.get(b).push({ atom: a, order: bond.order })
  }
  return links
}

function measure(atoms) {
  if (atoms.length < 2 || atoms.length > 4) throw new Error('请依次选择 2 至 4 个原子')
  const [a,b,c,d] = atoms
  if (!c) return norm(vector(a,b))
  const u = unit(vector(b,c)), v = unit(vector(b,a))
  if (!d) return Math.atan2(norm(cross(v,u)), dot(v,u)) / rad
  const message = '存在共线原子，无法定义二面角'
  const p = unit(projectOff(v,u), message)
  const q = unit(projectOff(unit(vector(c,d)),u), message)
  return Math.atan2(dot(cross(p,q),u), dot(p,q)) / rad
}

export function measureGeometry(mol, ids) {
  return measure(selection(validateMol(mol), ids))
}

// 删除待调节的边后，末端必须是独立连通分量，否则移动会拉断环的另一侧。
function setGeometry(mol, picked, value) {
  if (!Number.isFinite(value)) throw new Error('几何参数必须是有效数值')
  const current = measure(picked)
  const links = graph(mol)
  for (let i = 1; i < picked.length; i++) {
    if (!links.get(picked[i-1]).some(n => n.atom === picked[i])) throw new Error('请按成键顺序选择相连原子')
  }
  const [a,b,c,d] = picked
  const pivot = c ? b : a, end = c ?? b
  const branch = new Set([end])
  for (const atom of branch) {
    for (const { atom: next } of links.get(atom)) {
      if (next === pivot) {
        if (atom !== end) throw new Error('环内键不能独立调整，请改选环外支链')
      } else branch.add(next)
    }
  }
  if (!c) {
    if (value <= 0) throw new Error('键长必须大于 0 Å')
    const delta = times(unit(vector(a,b)), value-current)
    for (const atom of branch) put(atom, plus(xyz(atom), delta))
  } else {
    if (d && Math.abs(value) > 180) throw new Error('二面角须在 −180° 至 180° 之间')
    if (!d && (value <= 0 || value > 180)) throw new Error('键角须大于 0° 且不超过 180°')
    const bc = unit(vector(b,c)), normal = cross(unit(vector(b,a)),bc)
    const axis = d ? bc : norm(normal) > 1e-9 ? unit(normal) : perpendicular(bc)
    for (const atom of branch) {
      if (d && atom === c) continue
      put(atom, plus(xyz(b), turn(vector(b,atom), axis, (value-current)*rad)))
    }
  }
}

// 仅供几何草图使用的常见中性价态与近似键长（Å）。不推断电荷、自旋或多重键。
const valence = { H:1, B:3, C:4, N:3, O:2, F:1, Si:4, P:3, S:2, Cl:1, Br:1, I:1 }
const radius = { H:.31, B:.84, C:.76, N:.71, O:.66, F:.57, Si:1.11, P:1.07, S:1.05, Cl:1.02, As:1.19, Se:1.20, Br:1.20, I:1.39 }
const hydrogenLength = { H:.74, B:1.19, C:1.09, N:1.01, O:.96, F:.92, Si:1.48, P:1.42, S:1.34, Cl:1.27, Br:1.41, I:1.61 }
function lengthFor(a, b, order = 1) {
  if (a === 'H' || b === 'H') return hydrogenLength[a === 'H' ? b : a]
  if (!radius[a] || !radius[b]) return undefined
  if (a === 'C' && b === 'C') return [0,1.54,1.34,1.20,1.395][order]
  return (radius[a]+radius[b]) * [0,1,.87,.78,.92][order]
}
function openValence(atom, neighbors) {
  const used = neighbors.reduce((n, v) => n + (v.order === 4 ? 1.5 : v.order), 0)
  const count = valence[atom.element] - used
  if (!Number.isInteger(count) || count < 0 || atom.charge || atom.formalCharge || atom.radical)
    throw new Error(atom.id + ' 的中性价态不明确，请核对元素与键级或手动成键')
  return count
}
// 与坐标推断成键时的近邻阈值一致，未知元素只检查明显重叠。
function clearance(a,b) {
  return radius[a] && radius[b] ? radius[a]+radius[b]+.25 : .5
}
function idealAngle(atom, neighbors) {
  if (neighbors.some(v => v.order === 3) || neighbors.filter(v => v.order === 2).length === 2) return Math.PI
  if (atom.element === 'B' || neighbors.some(v => v.order > 1)) return 120*rad
  return ({ O:104.5, N:107, S:95, P:94 }[atom.element] ?? 109.47122)*rad
}

// 以现有键为基准分配剩余方向。第一个邻原子若有其他键，优先在其反向错开。
function vacantDirections(atom, links) {
  const neighbors = links.get(atom), count = openValence(atom, neighbors)
  if (!count) return []
  const directions = neighbors.map(n => unit(vector(atom,n.atom)))
  const result = []
  const angle = idealAngle(atom, neighbors)
  if (!directions.length) {
    directions.push(axes.x)
    result.push(axes.x)
  }
  const [u,v] = directions
  if (directions.length === 1) {
    const other = neighbors[0]?.atom
    const ref = other && links.get(other).find(n => n.atom !== atom)?.atom
    const p = ref && projectOff(vector(ref,other),u)
    const side = p && norm(p) > 1e-9 ? unit(p) : perpendicular(u)
    const first = plus(times(u,Math.cos(angle)), times(side,Math.sin(angle)))
    const n = count-result.length
    if (n === 0) return result
    const step = n === 2 && angle < 115*rad ? 120*rad : 2*Math.PI/n
    for (let i = 0; i < n; i++) result.push(turn(first,u,i*step))
  } else {
    const opposite = times(directions.reduce(plus),-1)
    const n = cross(u,v)
    const away = norm(opposite) > 1e-8 ? unit(opposite) : norm(n) > 1e-8 ? unit(n) : perpendicular(u)
    if (directions.length === 2 && angle < 115*rad) {
      const normal = norm(n) > 1e-8 ? unit(n) : unit(cross(u,away))
      for (const sign of [1,-1].slice(0,count))
        result.push(plus(times(away,Math.cos(angle/2)), times(normal,sign*Math.sin(angle/2))))
    } else result.push(away)
  }
  return result
}

function fillHydrogens(mol, atoms, newId) {
  const links = graph(mol)
  const added = new Map()
  for (const atom of atoms.filter(a => a.element !== 'H')) {
    if (links.get(atom).some(n => n.atom.element === 'H' && (n.order !== 1 || links.get(n.atom).length !== 1)))
      throw new Error(atom.id + ' 所连氢的归属或键级不明确，请手动核对')
    for (const direction of vacantDirections(atom, links)) {
      const h = { id: newId('H'), element: 'H' }
      put(h, plus(xyz(atom),times(direction,hydrogenLength[atom.element])))
      added.set(h,atom)
      mol.atoms.push(h)
      mol.bonds.push({ a: atom.id, b: h.id, order: 1 })
      links.get(atom).push({ atom: h, order: 1 })
    }
  }
  if (!added.size) return
  const sorted = mol.atoms.slice().sort((a,b) => a.x-b.x)
  const reach = Math.max(...Object.values(radius))+radius.H+.25
  for (const [i,a] of sorted.entries()) {
    for (let j=i+1; j<sorted.length && sorted[j].x-a.x <= reach; j++) {
      const b = sorted[j]
      if ((!added.has(a) && !added.has(b)) || added.get(a) === b || added.get(b) === a) continue
      if (norm(vector(a,b)) <= clearance(a.element,b.element))
        throw new Error('补氢后原子过近，请检查现有键级或调整几何后重试')
    }
  }
}

// The quick palette and full library share the same 3D structures.
const palette = {
  环系:'benzene pyridine furan thiophene cyclopropyl cyclopentyl cyclohexyl',
  烃基:'methyl ethyl propyl isopropyl butyl tertButyl vinyl ethynyl',
  含氧:'hydroxyl methoxy ethoxy formyl acetyl carboxyl ester',
  其他:'amino methylamino dimethylamino amide cyano thiol trifluoromethyl',
}
export const FRAGMENTS = Object.freeze(Object.entries(palette).flatMap(([group, ids]) =>
  ids.split(' ').map(id => Object.freeze({group, id, label:preset(id).label}))))

function erase(mol, removed) {
  mol.atoms = mol.atoms.filter(a => !removed.has(a.id))
  mol.bonds = mol.bonds.filter(b => !removed.has(b.a) && !removed.has(b.b))
}
function attachment(mol, target) {
  const links = graph(mol), sites = findHydrogenSites(mol)
  let host = target, h
  if (target.element === 'H') {
    if (!sites.some(site => site.h === target.id)) throw new Error('只能取代明确连接到一个重原子的端氢')
    host = links.get(target)[0].atom
    h = target
  } else {
    const open = vacantDirections(host,links)
    if (open.length) return { host, direction: open[0] }
    const site = sites.find(site => site.o === target.id)
    if (!site) throw new Error('连接原子没有空价或可替换的端氢')
    h = mol.atoms.find(a => a.id === site.h)
  }
  erase(mol, new Set([h.id]))
  return { host, direction: unit(vector(host,h)) }
}
function requireElement(element) {
  if (ELEMENTS.indexOf(element) < 1) throw new Error('请选择有效元素')
  return element
}

function fragment(op, attached, newId) {
  if (op.type === 'add') {
    const element = requireElement(op.element)
    return {atoms:[{id:newId(element), element, x:0,y:0,z:0}], bonds:[]}
  }
  const spec = preset(op.fragment)
  if (attached && !spec.attachable) throw new Error('该结构仅可独立放置')
  if (!attached && spec.attachOnly) throw new Error('该基团必须连接到一个原子')
  const atoms = spec.atoms.map(([element,x,y,z,formalCharge,radical]) => ({
    element,id:newId(element),x,y,z,
    ...(formalCharge ? {formalCharge} : {}), ...(radical ? {radical} : {}),
  }))
  const bonds = spec.bonds.map(([i,j,order]) => ({a:atoms[i].id,b:atoms[j].id,order}))
  const part = {atoms, bonds}
  if (attached) {
    // Align the selected H direction to -x with a proper rotation (no reflection).
    const center = atoms[spec.site]
    const h = graph(part).get(center).find(n => n.atom.element === 'H' && n.order === 1)?.atom
    if (!h) throw new Error('连接位点缺少可取代氢')
    const x = unit(vector(h,center)), y = perpendicular(x), z = cross(x,y)
    const origin = xyz(center)
    erase(part,new Set([h.id]))
    part.atoms = [center,...part.atoms.filter(a => a !== center)]
    for (const atom of part.atoms) {
      const p = minus(xyz(atom),origin)
      put(atom,[dot(p,x),dot(p,y),dot(p,z)])
    }
  }
  return part
}

// 接枝时按连接轴试摆十二个朝向，选取与周围原子间距最大的一个。
function orient(part, origin, axis, others, host) {
  const side = perpendicular(axis)
  let best = -Infinity, positions
  const reach = Math.max(...part.atoms.map(a => norm(xyz(a))))+3.1
  const nearby = others.filter(a => norm(minus(xyz(a),origin)) < reach)
  for (let i = 0; i < 12; i++) {
    const v = turn(side,axis,i*Math.PI/6), w = cross(axis,v)
    const trial = part.atoms.map(a => plus(origin,plus(times(axis,a.x),plus(times(v,a.y),times(w,a.z)))))
    let score = Infinity
    for (const [index,p] of trial.entries()) {
      for (const atom of nearby) {
        if (index === 0 && atom === host) continue
        const gap = norm(minus(p,xyz(atom)))-clearance(part.atoms[index].element,atom.element)
        score = Math.min(score,gap)
      }
    }
    if (score > best) { best = score; positions = trial }
    if (score === Infinity) break
  }
  if (best <= 0) throw new Error('接枝后原子过近，请调整几何或改选连接位点')
  part.atoms.forEach((a,i) => put(a,positions[i]))
}
function insert(mol, op, picked, newId) {
  if (picked.length > 1) throw new Error('请只选一个连接原子，或清空选区后独立插入')
  const part = fragment(op, !!picked.length, newId)
  if (op.position !== undefined) coordinates(op.position)
  if (picked.length) {
    const { host, direction } = attachment(mol,picked[0])
    const first = part.atoms[0]
    const distance = lengthFor(host.element,first.element)
    if (!distance && !op.position) throw new Error('缺少该元素的参考键长，请独立插入后手动连键')
    const origin = op.position ?? plus(xyz(host),times(direction,distance))
    orient(part,origin,unit(minus(origin,xyz(host))),mol.atoms,host)
    mol.bonds.push({ a:host.id, b:first.id, order:1 })
  } else {
    const maxX = mol.atoms.reduce((x,a) => Math.max(x,a.x),-Infinity)
    const minX = Math.min(...part.atoms.map(a => a.x))
    const origin = op.position ?? (mol.atoms.length ? [maxX-minX+3,0,0] : [0,0,0])
    for (const a of part.atoms) put(a,plus(origin,xyz(a)))
  }
  for (const atom of part.atoms) {
    if (mol.atoms.some(a => norm(vector(a,atom)) < .5)) throw new Error('新原子与现有原子重叠或过近')
  }
  mol.atoms.push(...part.atoms)
  mol.bonds.push(...part.bonds)
}

// 用 1–2、1–3 距离约束整理草图。边界原子保持固定，不计算能量或力。
function tidy(mol, movable) {
  const constraints = []
  function constrain(a,b,distance,weight) {
    const left = movable.has(a), right = movable.has(b)
    if (left || right) constraints.push({ a,b,distance,weight: weight/(left+right),left,right })
  }
  const links = graph(mol)
  for (const [a, neighbors] of links) {
    const angle = idealAngle(a,neighbors)
    for (const [i, { atom:b, order }] of neighbors.entries()) {
      const ab = lengthFor(a.element,b.element,order)
      if (!ab) continue
      if (a.id < b.id) constrain(a,b,ab,.8)
      if (neighbors.length > 4) continue
      for (let j = 0; j < i; j++) {
        const { atom:c, order:acOrder } = neighbors[j]
        if (links.get(b).some(n => n.atom === c)) continue
        const ac = lengthFor(a.element,c.element,acOrder)
        if (ac) constrain(b,c,Math.sqrt(ab*ab+ac*ac-2*ab*ac*Math.cos(angle)),.16)
      }
    }
  }
  if (!constraints.length) throw new Error('选区没有可规整的常见元素化学键')
  for (let pass = 0; pass < 32; pass++) {
    for (const { a,b,distance,weight,left,right } of constraints) {
      const diff = vector(a,b), length = norm(diff)
      const correction = times(length < 1e-9 ? axes.x : times(diff,1/length), (distance-length)*weight)
      if (left) put(a,minus(xyz(a),correction))
      if (right) put(b,plus(xyz(b),correction))
    }
  }
}

function replace(picked, bonds, element, newId) {
  requireElement(element)
  const ids = new Map()
  for (const a of picked) {
    if (a.element === element) continue
    const id = newId(element)
    ids.set(a.id,id)
    a.id = id
    a.element = element
    delete a.formalCharge
    delete a.radical
  }
  for (const b of bonds) {
    b.a = ids.get(b.a) ?? b.a
    b.b = ids.get(b.b) ?? b.b
  }
}
function setBond(mol, ids, op) {
  if (ids.length !== 2) throw new Error('请选择两个原子')
  const [a,b] = ids
  const index = mol.bonds.findIndex(edge => (edge.a === a && edge.b === b) || (edge.a === b && edge.b === a))
  if (op.type === 'unbond') {
    if (index < 0) throw new Error('所选原子之间没有化学键')
    mol.bonds.splice(index,1)
  } else {
    const order = op.order === undefined ? 1 : op.order
    if (index < 0) mol.bonds.push({ a,b,order })
    else mol.bonds[index].order = order
  }
}

export function editMolecule(mol, op) {
  const next = structuredClone(validateMol(mol))
  if (!op || typeof op.type !== 'string') throw new Error('缺少构建操作')
  const ids = op.ids === undefined ? [] : op.ids
  const picked = selection(next,ids)
  const targets = picked.length ? picked : next.atoms
  if (op.type === 'clear') return { atoms:[], bonds:[] }
  if (next.connectivityUnresolved) throw new Error('原文连接表未解析，无法安全编辑结构')
  if (!targets.length && !['add','fragment'].includes(op.type)) throw new Error('请先放置原子')
  if (!picked.length && ['delete','replace'].includes(op.type)) throw new Error('请先选择原子')

  // 新身份不依赖行号。删除、撤销、分支及项目重开都可能让原有行号重新空出。
  const used = new Set(next.atoms.map(a => a.id))
  function newId(element) {
    const id = element + '_' + crypto.randomUUID().slice(0,13).replace('-','')
    if (used.has(id)) throw new Error('生成的原子 ID 重复，请重试')
    used.add(id)
    return id
  }

  switch (op.type) {
    case 'replace': replace(picked,next.bonds,op.element,newId); break
    case 'delete': erase(next,new Set(ids)); break
    case 'bond':
    case 'unbond': setBond(next,ids,op); break
    case 'add':
    case 'fragment': insert(next,op,picked,newId); break
    case 'addHydrogens': {
      const before = next.atoms.length
      fillHydrogens(next,targets,newId)
      if (next.atoms.length === before) throw new Error('选区没有需要补氢的常见中性价态原子')
      break
    }
    case 'removeHydrogens': {
      const selected = new Set(ids)
      const sites = findHydrogenSites(next).filter(s => !ids.length || selected.has(s.o) || selected.has(s.h))
      if (!sites.length) throw new Error('选区没有归属明确的 X–H 端氢')
      erase(next,new Set(sites.map(s => s.h)))
      break
    }
    case 'position':
      if (picked.length !== 1) throw new Error('请选择一个原子')
      put(picked[0],coordinates(op.position))
      break
    case 'translate': {
      const delta = coordinates(op.delta)
      for (const atom of targets) put(atom,plus(xyz(atom),delta))
      break
    }
    case 'rotate': {
      if (!['x','y','z'].includes(op.axis) || !Number.isFinite(op.angle)) throw new Error('旋转轴或角度无效')
      const center = times(targets.map(xyz).reduce(plus),1/targets.length)
      for (const a of targets) put(a,plus(center,turn(minus(xyz(a),center),axes[op.axis],op.angle*rad)))
      break
    }
    case 'geometry': setGeometry(next,picked,op.value); break
    case 'tidy': tidy(next,new Set(targets)); break
    default: throw new Error('未知的构建操作')
  }
  if (!next.atoms.length) return { atoms:[], bonds:[] }
  if (next.example || !next.source || op.type === 'tidy') next.source = '几何草图 · 未优化'
  delete next.example
  return validateMol(next)
}
