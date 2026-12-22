import { measureGeometry } from './builder-core.mjs'
import { validateMol } from './molecule.mjs'

// Z 矩阵的参考原子可以不成键。仅取当前行所需的 2–4 个原子，
// 复用画布测量的有符号二面角约定，避免逐行重复检查整张分子图。
function metric(...atoms) {
  return measureGeometry({ atoms, bonds: [] }, atoms.map(a => a.id))
}

function movingSide(mol, ids) {
  const neighbors = new Map(mol.atoms.map(a => [a.id, new Set()]))
  for (const { a,b } of mol.bonds) {
    neighbors.get(a).add(b)
    neighbors.get(b).add(a)
  }
  for (let i = 1; i < ids.length; ++i) {
    if (!neighbors.get(ids[i-1]).has(ids[i])) throw new Error('刚性扫描需按成键顺序选择相连原子')
  }
  const [fixed, moving] = ids.length === 2 ? ids : ids.slice(1,3)
  neighbors.get(moving).delete(fixed)
  const side = new Set([moving])
  for (const id of side) {
    for (const next of neighbors.get(id)) {
      if (next === fixed) throw new Error('扫描键位于环内，无法独立移动所选支链')
      side.add(next)
    }
  }
  return side
}

function decimal(n) {
  if (!Number.isFinite(n) || Math.abs(n) >= 1e21) throw new Error('扫描参数超出可写入的数值范围')
  return n.toFixed(10)
}

// 角度太接近 0° 或 180° 时，平面法向在坐标舍入后不再可靠。
const bent = angle => angle > .000001 && angle < 179.999999

export function rigidScan(mol, ids, steps, increment) {
  validateMol(mol)
  if (mol.connectivityUnresolved) throw new Error('未能解析连接表，无法确定刚性扫描的移动支链')
  if (!Array.isArray(ids) || ids.length < 2 || ids.length > 4 || new Set(ids).size !== ids.length)
    throw new Error('刚性扫描请按顺序选择 2 至 4 个不同原子')
  if (!Number.isSafeInteger(steps) || steps < 1) throw new Error('扫描步数须为正整数')
  if (!Number.isFinite(increment) || !Number(decimal(increment)))
    throw new Error('扫描步长须为非零数值，且不能小于输出精度')
  const atoms = new Map(mol.atoms.map(a => [a.id,a]))
  const selected = Array.from(ids, id => atoms.get(id))
  if (selected.some(a => !a)) throw new Error('扫描原子已不存在，请重新选择')
  const positions = new Set()
  for (const a of mol.atoms) {
    const key = [a.x,a.y,a.z].join(',')
    if (positions.has(key)) throw new Error('存在坐标重合的原子，无法构建扫描 Z 矩阵')
    positions.add(key)
  }
  const moving = movingSide(mol,ids)
  const [a,b,c,d] = selected
  const variable = d ? 'D1' : c ? 'A1' : 'R1'
  const initial = Number(decimal(metric(...selected)))
  const final = Number(decimal(initial + steps * Number(decimal(increment))))
  if (!c && Math.min(initial,final) <= 0) throw new Error('刚性扫描全程的键长须大于 0 Å')
  if (c && !d && (!bent(initial) || !bent(final)))
    throw new Error('键角扫描须在 0° 与 180° 之间，避免原子共线')

  const lines = [], order = [], index = new Map()
  function add(atom, ...refs) {
    const fields = [atom.element]
    for (const [i,ref] of refs.entries()) {
      const value = metric(atom,...refs.slice(0,i+1))
      if (i === 0 && !Number(decimal(value))) throw new Error('存在过近的参考原子，无法生成扫描键长')
      if (i === 1 && !bent(value)) throw new Error('扫描参考原子共线，无法定义 Z 矩阵的键角或二面角')
      const scan = atom === selected.at(-1) && i === selected.length-2
      fields.push(index.get(ref),scan ? variable : decimal(value))
    }
    lines.push(fields.join(' '))
    order.push(atom.id)
    index.set(atom,order.length)
  }
  // Z 矩阵以所选原子开头。最后一行的参考顺序是选择顺序的完全反转，
  // ∠DCBA 与 ∠ABCD 的有符号二面角相同。从 B 朝 C 看，A 转向 D 顺时针为正。
  for (let i = 0; i < selected.length; ++i) add(selected[i],...selected.slice(0,i).reverse())

  // 固定侧、移动侧各自的局部坐标系。距离扫描保持轴向，角扫描保持 ABC
  // 的平面，扭转扫描则用 D 确保 C 侧的所有原子一起旋转。
  const local = (origin,axis,plane) => ({ origin,axis,plane })
  const [fixedFrame,movingFrame] = d ? [local(b,c,a),local(c,b,d)]
    : c ? [local(b,a,c),local(b,c,a)] : [local(a,b),local(b,a)]
  function frame(atom) { return moving.has(atom.id) ? movingFrame : fixedFrame }
  const collinear = []
  for (const atom of mol.atoms) {
    if (index.has(atom)) continue
    const side = frame(atom)
    const { origin,axis,plane } = side
    if (!bent(metric(atom,origin,axis))) {
      collinear.push(atom)
      continue
    }
    if (!plane) {
      // 扫描距离时首个离轴原子为第三行。沿 AB 平移不改变其垂直投影。
      add(atom,origin,axis)
      fixedFrame.plane = movingFrame.plane = atom
    } else add(atom,origin,axis,plane)
    side.offAxis ??= atom
  }
  for (const atom of collinear) {
    const { origin,axis,plane,offAxis } = frame(atom)
    // 换轴只能借用同侧的离轴点。跨侧换轴会让原本固定的原子一起运动。
    const reference = d ? plane : offAxis
    if (!reference) throw new Error('原子 ' + atom.id + ' 与扫描轴共线，缺少同侧离轴参考原子')
    add(atom,origin,reference,axis)
  }
  lines.push('',[variable,decimal(initial),steps,decimal(increment)].join(' '))
  return { lines, order, initial, final }
}
