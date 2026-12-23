// 数组下标就是原子序数。0 留空，不能用作元素。
export const ELEMENTS = Object.freeze((' H He Li Be B C N O F Ne Na Mg Al Si P S Cl Ar ' +
  'K Ca Sc Ti V Cr Mn Fe Co Ni Cu Zn Ga Ge As Se Br Kr Rb Sr Y Zr Nb Mo Tc Ru Rh Pd Ag Cd In Sn Sb Te I Xe ' +
  'Cs Ba La Ce Pr Nd Pm Sm Eu Gd Tb Dy Ho Er Tm Yb Lu Hf Ta W Re Os Ir Pt Au Hg Tl Pb Bi Po At Rn ' +
  'Fr Ra Ac Th Pa U Np Pu Am Cm Bk Cf Es Fm Md No Lr Rf Db Sg Bh Hs Mt Ds Rg Cn Nh Fl Mc Lv Ts Og').split(' '))

function atomIndex(atoms) {
  if (!Array.isArray(atoms)) throw new Error('缺少原子列表')
  const byId = new Map()
  for (const atom of atoms) {
    if (typeof atom?.id !== 'string' || !atom.id.trim() || byId.has(atom.id)) {
      throw new Error('原子 ID 缺失或重复')
    }
    if (ELEMENTS.indexOf(atom.element) < 1) throw new Error(`原子 ${atom.id} 的元素无法识别`)
    if (![atom.x, atom.y, atom.z].every(Number.isFinite)) throw new Error(`原子 ${atom.id} 坐标无效`)
    byId.set(atom.id, byId.size)
  }
  return byId
}

// 显示标签沿用导入编号。手绘和预设原子的内部 ID 随机，按母体顺序简写。
// 返回项只含当前结构，顺序与本步坐标一致。删除氢后仍使用原来的消歧标记。
export function atomLabels(mol, originMol) {
  const order = new Map((originMol ?? mol).atoms.map(({id},i) => [id,i+1]))
  return new Map(mol.atoms.map(({id,element}) => {
    if (!/^[A-Z][a-z]?_[0-9a-f]{12}$/.test(id) || !order.has(id)) return [id,id]
    const n = order.get(id)
    const short = element + n
    return [id,order.has(short) ? element + '·' + n : short]
  }))
}

export function validateMol(mol) {
  const byId = atomIndex(mol?.atoms)
  if (!Array.isArray(mol.bonds)) throw new Error('缺少化学键列表')
  const pairs = new Set()
  for (const bond of mol.bonds) {
    if (!byId.has(bond?.a) || !byId.has(bond.b) || bond.a === bond.b) throw new Error('化学键的原子引用无效')
    if (![1, 2, 3, 4].includes(bond.order)) throw new Error('无法识别键级')
    const pair = JSON.stringify([bond.a, bond.b].sort())
    if (pairs.has(pair)) throw new Error(`重复的化学键 ${bond.a}–${bond.b}`)
    pairs.add(pair)
  }
  return mol
}

// 无连接表时只推断邻接关系。常见元素用近似共价半径（Å），未知半径不猜测。
// 不推断多重键；调用方标注 bondsInferred，供用户核对几何与键级。
const radii = {
  H: 0.31, B: 0.84, C: 0.76, N: 0.71, O: 0.66, F: 0.57, Si: 1.11, P: 1.07,
  S: 1.05, Cl: 1.02, As: 1.19, Se: 1.20, Br: 1.20, I: 1.39,
}

export function canInferBonds(element) {
  return Object.hasOwn(radii, element)
}

export function inferBonds(atoms) {
  const index = atomIndex(atoms)
  const sorted = atoms.filter(a => canInferBonds(a.element)).sort((a, b) => a.x - b.x)
  const maxRadius = Math.max(...Object.values(radii))
  const bonds = []
  for (const [i, a] of sorted.entries()) {
    const reach = radii[a.element] + 0.25
    for (let j = i + 1; j < sorted.length; j++) {
      const b = sorted[j]
      if (b.x - a.x > reach + maxRadius) break
      const d = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z)
      if (d > 0.4 && d <= reach + radii[b.element]) {
        const [first, second] = index.get(a.id) < index.get(b.id) ? [a, b] : [b, a]
        bonds.push({ a: first.id, b: second.id, order: 1 })
      }
    }
  }
  // 扫描顺序随空间朝向变化，位点选择列表应以输入顺序为准。
  return bonds.sort((p, q) => index.get(p.a) - index.get(q.a) || index.get(p.b) - index.get(q.b))
}

// 旧项目的 o 字段保存与 H 相连的原子 ID。只列出结构候选，顺序不代表供氢能力。
function hydrogenSites(mol, oxygenOnly) {
  const { atoms, bonds } = validateMol(mol)
  const elements = new Map(atoms.map(a => [a.id, a.element]))
  const degree = new Map()
  for (const { a, b } of bonds) {
    for (const id of [a, b]) degree.set(id, (degree.get(id) ?? 0) + 1)
  }
  const sites = []
  for (const { a, b, order } of bonds) {
    const [o, h] = elements.get(a) === 'H' ? [b, a] : [a, b]
    if (order !== 1 || elements.get(h) !== 'H' || degree.get(h) !== 1) continue
    if (oxygenOnly ? elements.get(o) === 'O' : elements.get(o) !== 'H') sites.push({ o, h })
  }
  return sites
}

export function findSites(mol) {
  return hydrogenSites(mol, true)
}

export function findHydrogenSites(mol) {
  return hydrogenSites(mol, false)
}

export function removeHydrogen(mol, site) {
  if (!findHydrogenSites(mol).some(s => s.o === site?.o && s.h === site?.h)) {
    throw new Error('去氢位点无效，请在母体上选择归属明确的 X–H 单键')
  }
  const child = structuredClone(mol)
  child.atoms = child.atoms.filter(a => a.id !== site.h)
  child.bonds = child.bonds.filter(b => b.a !== site.h && b.b !== site.h)
  return child
}

// V2000 的列宽固定。满宽计数或负坐标之间可能没有空格。
function sdfInteger(line, start) {
  const field = line?.slice(start, start + 3).trim()
  if (!/^\d+$/.test(field)) throw new Error('SDF 计数或键记录无效')
  return Number(field)
}

const inferredNotice = 'OrbNest: bonds inferred from coordinates. Check connectivity and bond orders.'

export function readSdf(text) {
  const lines = text.split(/\r\n?|\n/)
  if (!/V2000\s*$/.test(lines[3])) throw new Error('目前仅支持 V2000 格式的 SDF 分子')
  const count = sdfInteger(lines[3], 0), edgeCount = sdfInteger(lines[3], 3)
  if (!count) throw new Error('SDF 中没有原子')
  const atoms = [], bonds = []
  let cursor = 4
  for (let i = 1; i <= count; i++) {
    const line = lines[cursor++]
    if (!line || line.length < 32) throw new Error(`SDF 第 ${i} 个原子记录不完整`)
    const xyz = [0, 10, 20].map(start => line.slice(start, start + 10).trim())
    if (!xyz.every(s => /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(s))) {
      throw new Error(`SDF 第 ${i} 个原子坐标无效`)
    }
    if (Number(line.slice(34, 36)) !== 0 || Number(line.slice(36, 39)) !== 0) {
      throw new Error('SDF 含同位素、电荷或自由基标记，无法完整导入')
    }
    if (Number(line.slice(39, 42)) !== 0) throw new Error('SDF 含未支持的原子立体标记')
    const element = line.slice(31, 34).trim()
    const [x, y, z] = xyz.map(Number)
    atoms.push({ id: element + i, element, x, y, z })
  }
  for (let i = 0; i < edgeCount; i++) {
    const line = lines[cursor++]
    const a = atoms[sdfInteger(line, 0) - 1], b = atoms[sdfInteger(line, 3) - 1]
    if (!a || !b) throw new Error(`SDF 第 ${i + 1} 条键引用不存在的原子`)
    if (Number(line.slice(9, 12)) !== 0) throw new Error('SDF 含未支持的键立体标记')
    bonds.push({ a: a.id, b: b.id, order: sdfInteger(line, 6) })
  }
  if (!/^M  END\s*$/.test(lines[cursor])) {
    throw new Error('SDF 缺少 M  END 或含不支持的扩展记录，请检查电荷、同位素和自由基标记')
  }
  const end = lines.findIndex(line => /^\$\$\$\$\s*$/.test(line))
  if (end >= 0 && lines.slice(end + 1).some(line => line.trim())) {
    throw new Error('SDF 含多条记录，请先选取单个分子')
  }
  const mol = validateMol({ atoms, bonds, source: 'SDF V2000' })
  if (lines[2] === inferredNotice) mol.bondsInferred = true
  return mol
}

function exportStructure(mol) {
  validateMol(mol)
  if (!mol.atoms.length) throw new Error('没有可导出的原子')
  return mol
}

// 两种格式各有单行标题或注释，不能让项目名称插入新的记录或分隔符。
function singleLine(title) {
  return String(title ?? '').replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]+/g, ' ')
    .replace(/[$]{4,}/g, ' ').trim() || 'OrbNest'
}

export function writeSdf(mol, title, format = 'sdf') {
  const { atoms, bonds } = exportStructure(mol)
  if (format !== 'sdf' && format !== 'mol') throw new Error('请选择 SDF 或 MOL 格式')
  if (mol.connectivityUnresolved) throw new Error('连接表未能解析，请先核对或导出 XYZ 坐标')
  if (atoms.length > 999 || bonds.length > 999) throw new Error('V2000 最多容纳 999 个原子和 999 条键')
  const ids = new Map(atoms.map((a, i) => [a.id, i + 1]))
  const field = n => String(n).padStart(3)
  const lines = [
    Array.from(singleLine(title)).slice(0, 80).join(''), '  OrbNest           3D',
    mol.bondsInferred ? inferredNotice : '',
    field(atoms.length) + field(bonds.length) + '  0  0  0  0            999 V2000',
  ]
  for (const { id, element, x, y, z } of atoms) {
    const xyz = [x, y, z].map(n => {
      const value = n.toFixed(4)
      if (value.length > 10 || value.includes('e')) throw new Error(`原子 ${id} 的坐标超出 V2000 列宽`)
      return value.padStart(10)
    })
    lines.push(xyz.join('') + ' ' + element.padEnd(3) + ' 0  0  0  0  0  0  0  0  0  0  0  0')
  }
  for (const { a, b, order } of bonds) {
    lines.push(field(ids.get(a)) + field(ids.get(b)) + field(order) + '  0  0  0  0')
  }
  lines.push('M  END')
  if (format === 'sdf') lines.push('$$$$')
  return lines.join('\n') + '\n'
}

export function writeXyz(mol, title) {
  const { atoms } = exportStructure(mol)
  const lines = [atoms.length, singleLine(title)]
  for (const { element, x, y, z } of atoms) lines.push([element, x, y, z].join(' '))
  return lines.join('\n') + '\n'
}

// 常规单帧 XYZ：原子数、注释行（可空）、元素和三列 Å 坐标。不包含显式键。
export function readXyz(text) {
  const lines = text.trimEnd().split(/\r\n?|\n/)
  const first = lines[0].trim()
  const count = Number(first)
  if (!/^\d+$/.test(first) || !Number.isSafeInteger(count) || count < 1) {
    throw new Error('XYZ 首行应为正整数原子数')
  }
  if (count !== lines.length - 2) throw new Error('XYZ 仅支持单帧，请检查原子数、注释行和坐标行数')
  const decimal = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eEdD][+-]?\d+)?$/
  const atoms = lines.slice(2).map((line, i) => {
    const [token, ...values] = line.trim().split(/\s+/)
    const element = /^\d+$/.test(token) ? ELEMENTS[Number(token)] :
      token.charAt(0).toUpperCase() + token.slice(1).toLowerCase()
    if (ELEMENTS.indexOf(element) < 1) throw new Error(`XYZ 第 ${i + 3} 行元素无法识别`)
    if (values.length !== 3 || !values.every(s => decimal.test(s))) {
      throw new Error(`XYZ 第 ${i + 3} 行应包含元素和三列坐标`)
    }
    const [x, y, z] = values.map(s => Number(s.replace(/[dD]/, 'e')))
    return { id: element + (i + 1), element, x, y, z }
  })
  return { atoms, bonds: inferBonds(atoms), bondsInferred: true, source: 'XYZ' }
}
