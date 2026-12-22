import test from 'node:test'
import assert from 'node:assert/strict'
import { mountBasic } from '../ui/basic-view.mjs'
import { editMolecule } from '../ui/builder-core.mjs'
import { catalog } from '../ui/catalog.mjs'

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
    resize(width) { el.clientWidth = width; resize() } }
}

const pair = {
  atoms: [
    { id: 'O11', element: 'O', x: 0, y: 0, z: -1 },
    { id: 'H26', element: 'H', x: 0, y: 0, z: 1 },
  ],
  bonds: [{ a: 'O11', b: 'H26', order: 1 }], source: 'test'
}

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
