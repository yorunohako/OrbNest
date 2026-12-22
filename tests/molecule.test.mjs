import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ELEMENTS, canInferBonds, findHydrogenSites, findSites, inferBonds, readSdf, readXyz,
  removeHydrogen, validateMol, writeSdf, writeXyz,
} from '../ui/molecule.mjs'
import { glycerol } from './fixtures/molecules.mjs'

const sites = [{ o: 'O1', h: 'H7' }, { o: 'O4', h: 'H11' }, { o: 'O6', h: 'H14' }]

test('甘油的三个羟基、原子编号、键长与化合价一致', () => {
  const mol = glycerol()
  assert.equal(mol.atoms.length, 14)
  assert.equal(mol.bonds.length, 13)
  assert.ok(mol.bonds.every(b => b.order === 1))
  assert.deepEqual(findSites(mol), sites)
  const byId = new Map(mol.atoms.map(a => [a.id, a]))
  const counts = {}
  mol.atoms.forEach(({ id, element }, i) => {
    assert.equal(id, element + (i + 1))
    counts[element] = (counts[element] ?? 0) + 1
    const incident = mol.bonds.filter(b => b.a === id || b.b === id)
    assert.equal(incident.reduce((sum, b) => sum + b.order, 0), { C: 4, H: 1, O: 2 }[element], id)
  })
  assert.deepEqual(counts, { C: 3, H: 8, O: 3 })
  for (const { a, b } of mol.bonds) {
    const p = byId.get(a), q = byId.get(b)
    const d = Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z)
    assert.ok(d >= 0.94 && d <= 1.56, a + '–' + b + ' ' + d)
  }
  assert.ok(mol.atoms.some(a => Math.abs(a.z) > 0.1))
})

test('分别去氢，保留母体编号、其余键和扩展数据，不在副本之间共享可变状态', () => {
  const parent = glycerol()
  parent.extra = { note: '母体' }
  const saved = structuredClone(parent)
  const branches = sites.map(site => removeHydrogen(parent, site))
  assert.deepEqual(branches.map(b => b.atoms.length), [13, 13, 13])
  branches.forEach((branch, i) => {
    const { h } = sites[i]
    assert.deepEqual(branch.atoms, saved.atoms.filter(a => a.id !== h))
    assert.deepEqual(branch.bonds, saved.bonds.filter(b => b.a !== h && b.b !== h))
    assert.deepEqual(findSites(JSON.parse(JSON.stringify(branch))), sites.filter(s => s.h !== h))
    assert.throws(() => removeHydrogen(branch, sites[i]), /位点/)
  })
  assert.equal(branches[0].atoms[9].id, 'H11')
  branches[0].atoms[0].x++
  branches[0].bonds[0].order++
  branches[0].extra.note = '修改'
  assert.deepEqual(parent, saved)
  assert.deepEqual(branches[1].extra, saved.extra)
  assert.deepEqual(branches[1].atoms[0], saved.atoms[0])
  assert.deepEqual(branches[1].bonds[0], saved.bonds[0])
  assert.throws(() => removeHydrogen(parent, { o: 'O1', h: 'H11' }), /位点/)
})

test('按坐标推断连通性，识别反向键和自定义 ID，排除多重归属的氢和非单键', () => {
  const mol = glycerol()
  const links = bonds => bonds.map(({ a, b }) => [a, b].sort().join('-')).sort()
  assert.deepEqual(links(inferBonds(mol.atoms)), links(mol.bonds))
  const atoms = [
    { element: 'H', id: 'h', x: 0, y: 1, z: 0 },
    { element: 'O', id: 'o', x: 0, y: 0, z: 0 },
    { element: 'O', id: 'other', x: 0, y: 2.65, z: 0 },
  ]
  const site = { o: 'o', h: 'h' }
  assert.deepEqual(findSites({ atoms, bonds: inferBonds(atoms) }), [site])
  atoms[2].y = 2
  const ambiguous = { atoms, bonds: inferBonds(atoms) }
  assert.deepEqual(findSites(ambiguous), [])
  assert.throws(() => removeHydrogen(ambiguous, site), /位点/)
  assert.deepEqual(findSites({ atoms, bonds: [{ a: 'h', b: 'o', order: 2 }] }), [])
})

test('旋转坐标后，按原子序号推断的键和位点列表顺序保持不变', () => {
  const { atoms } = glycerol()
  const rotated = atoms.map(a => ({ ...a, x: -a.x, y: -a.y }))
  assert.deepEqual(inferBonds(rotated), inferBonds(atoms))
})

// 手写的甲醇片段，含一个 O–H 和一个 C–O。仅显式氢参与选点。
const sdf = [
  'Synthetic', '  OrbNest', '',
  '  3  2  0  0  0  0            999 V2000',
  '   -1.4200    0.0000    0.0000 C   0  0  0  0  0  0  0  0  0  0  0  0',
  '    0.0000    0.0000    0.0000 O   0  0  0  0  0  0  0  0  0  0  0  0',
  '    0.3000    0.9000   -0.1200 H   0  0  0  0  0  0  0  0  0  0  0  0',
  '  1  2  1  0', '  3  2  1  0', 'M  END', '> <name>', 'demo', '', '$$$$', '',
].join('\r\n')

test('SDF 读取显式键和三维坐标，未提供的氢或键不擅自添加', () => {
  const mol = readSdf(sdf)
  assert.deepEqual(mol.atoms[2], { id: 'H3', element: 'H', x: 0.3, y: 0.9, z: -0.12 })
  assert.deepEqual(mol.bonds, [{ a: 'C1', b: 'O2', order: 1 }, { a: 'H3', b: 'O2', order: 1 }])
  assert.deepEqual(findSites(mol), [{ o: 'O2', h: 'H3' }])
  const partial = sdf.replace('  3  2  0', '  3  1  0').replace('  3  2  1  0\r\n', '')
  assert.deepEqual(findSites(readSdf(partial)), [])
})

test('导入错误或无法可靠表示的结构必须提示', () => {
  for (const invalid of [
    sdf.replace('V2000', 'V3000'), sdf + sdf, sdf.replace('M  END', ''),
    sdf.replace('-1.4200', '       '), sdf.replace(' O ', ' Xx '),
    sdf.replace('  3  2  1', '  4  2  1'), sdf.replace('  3  2  1', '  2  1  1'),
    sdf.replace('  3  2  1  0', '  3  2  1  6'), sdf.replace(' O   0  0', ' O   0  3'),
    sdf.replace('  3  2  1', '  3  2  8'), sdf.replace('M  END', 'M  CHG  1   2  -1\nM  END'),
  ]) assert.throws(() => readSdf(invalid), /SDF|原子|键/)
})

test('结构边界检查 ID、元素、坐标、键和空白画布', () => {
  assert.equal(ELEMENTS[1], 'H')
  assert.equal(ELEMENTS[79], 'Au')
  assert.equal(ELEMENTS[118], 'Og')
  const empty = { atoms: [], bonds: [] }
  assert.equal(validateMol(empty), empty)
  const mol = readSdf(sdf)
  for (const patch of [{ id: 'H3' }, { id: 5 }, { element: 'Xx' }, { x: Infinity }, { y: null }]) {
    const atoms = structuredClone(mol.atoms)
    Object.assign(atoms[0], patch)
    assert.throws(() => validateMol({ ...mol, atoms }), /原子|元素|坐标/)
  }
  for (const patch of [{ a: 'C1', b: 'C1' }, { b: 'H99' }, { order: -1 }]) {
    assert.throws(() => validateMol({ ...mol, bonds: [{ ...mol.bonds[0], ...patch }] }), /键/)
  }
})

test('手绘结构按显式 X–H 逐个列出和去氢，旧复核仍只用 O–H', () => {
  assert.equal(canInferBonds('S'), true)
  assert.equal(canInferBonds('Fe'), false)
  const mol = { atoms: [], bonds: [] }
  const pairs = []
  for (const [i, element] of ['C', 'N', 'O', 'S', 'Si', 'P', 'Se'].entries()) {
    const o = 'atom_' + i, h = 'picked_' + i
    mol.atoms.push({ id: o, element, x: i, y: 0, z: 0 }, { id: h, element: 'H', x: i, y: 3, z: 0 })
    mol.bonds.push({ a: h, b: o, order: 1 })
    pairs.push({ o, h })
  }
  mol.atoms.push({ id: 'extra', element: 'H', x: 1, y: -3, z: 0 })
  mol.bonds.push({ a: 'atom_1', b: 'extra', order: 1 })
  pairs.push({ o: 'atom_1', h: 'extra' })
  assert.deepEqual(findHydrogenSites(mol), pairs)
  assert.deepEqual(findSites(mol), [pairs[2]])
  for (const site of pairs) {
    const child = removeHydrogen(mol, site)
    assert.deepEqual(findHydrogenSites(child), pairs.filter(s => s !== site))
    assert.deepEqual(child.atoms, mol.atoms.filter(a => a.id !== site.h))
  }
  assert.equal(findHydrogenSites(glycerol()).length, 8)
  assert.deepEqual(findSites(glycerol()), sites)
  mol.atoms[0].element = 'H' // H–H
  mol.bonds[1].order = 2
  mol.bonds.push({ a: 'atom_1', b: 'picked_2', order: 1 }) // 桥连 H
  assert.deepEqual(findHydrogenSites(mol), pairs.slice(3))
  for (const site of pairs.slice(0, 3)) assert.throws(() => removeHydrogen(mol, site), /位点/)
  assert.deepEqual(findHydrogenSites({ atoms: [], bonds: [] }), [])
})

test('XYZ 接受空注释、数字元素、科学计数法与 CRLF，单帧往返明确标出推断键', () => {
  const xyz = '\uFEFF3\r\n\r\n7 +0.0 1E-2 0\r\nh 0.0 1.01 0\r\nCl 4 2.0 -1.23D+00\r\n'
  const mol = readXyz(xyz)
  assert.deepEqual(mol.atoms.map(a => a.id), ['N1', 'H2', 'Cl3'])
  assert.equal(mol.atoms[2].z, -1.23)
  assert.equal(mol.bondsInferred, true)
  assert.deepEqual(findHydrogenSites(mol), [{ o: 'N1', h: 'H2' }])
  const out = writeXyz(mol, '手绘\n4\r\nXYZ')
  assert.equal(out.trimEnd().split('\n').length, 5)
  assert.deepEqual(readXyz(out), mol)
  for (const invalid of [
    xyz + xyz, xyz.replace('3', '4'), '0\n\n', '2\n\nO 1 2 3\n',
    ...['X 0 0 0', '0 1 1 1', 'H 2 3', 'H 2 3 1 0', 'H NaN 1 1', 'C 0x1 2 3', 'C 1e999 2 3'].map(row => '1\n\n' + row),
  ]) assert.throws(() => readXyz(invalid), /XYZ|坐标|元素/)
})

test('V2000 按当前顺序写出原子与键，MOL 和 SDF 均可重读，标题不能引入新记录', () => {
  const mol = removeHydrogen(glycerol(), sites[0])
  const saved = structuredClone(mol)
  const out = writeSdf(mol, '分支\r\n$$$$\nM  END')
  assert.ok(out.endsWith('M  END\n$$$$\n'))
  const molfile = writeSdf(mol, '分支', 'mol')
  assert.ok(molfile.endsWith('M  END\n'))
  assert.ok(!molfile.includes('$$$$'))
  for (const text of [out, molfile]) {
    const restored = readSdf(text)
    const ids = new Map(mol.atoms.map((a, i) => [a.id, restored.atoms[i].id]))
    assert.deepEqual(restored.bonds, mol.bonds.map(({a,b,order}) => ({a: ids.get(a), b: ids.get(b), order})))
    mol.atoms.forEach((atom, i) => {
      assert.equal(restored.atoms[i].element, atom.element)
      for (const c of ['x','y','z']) assert.ok(Math.abs(restored.atoms[i][c] - atom[c]) <= 0.000051)
    })
  }
  assert.deepEqual(mol, saved)
  const inferred = readXyz('2\n\nC 0 0 0\nH 1 0 0')
  assert.equal(readSdf(writeSdf(inferred)).bondsInferred, true)
})

test('结构导出拒绝空分子、损坏的键、V2000 溢出和未能解析的连接表', () => {
  for (const write of [writeSdf, writeXyz]) {
    assert.throws(() => write({ atoms: [], bonds: [] }), /原子/)
    const bad = glycerol()
    bad.bonds[0].a = 'missing'
    assert.throws(() => write(bad), /键/)
  }
  const mol = glycerol()
  assert.throws(() => writeSdf({ ...mol, connectivityUnresolved: true }), /连接表/)
  for (const x of [-10000, 100000, 1e25]) {
    mol.atoms[0].x = x
    assert.throws(() => writeSdf(mol), /坐标/)
  }
  const atoms = Array.from({ length: 1000 }, (_, x) => ({ id: 'C' + x, element: 'C', x, y: 0, z: 0 }))
  assert.throws(() => writeSdf({ atoms, bonds: [] }), /999/)
})
