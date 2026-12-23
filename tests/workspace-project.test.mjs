import test from 'node:test'
import assert from 'node:assert/strict'
import { createProject, addBranches, editStep, validateProject } from '../ui/flow.mjs'
import { readXyz, removeHydrogen } from '../ui/molecule.mjs'
import { makeGjf } from '../ui/gjf.mjs'
import { visualPatch, visualInput } from '../ui/visual.mjs'
import { mustSaveAs, stepLocks, studioPatch, workspaceProject } from '../ui/workspace-project.mjs'

const water = () => createProject('水', readXyz('3\nWater\nO 0 0 0\nH 0.757 0 0.586\nH -0.757 0 0.586\n'))
const update = (p, patch) => editStep(p, { type: 'update', id: p.activeId, patch })
const reopen = p => validateProject(JSON.parse(JSON.stringify(p)))
const camera = { yaw: Math.PI / 4, pitch: -.5, x: 1, y: 0, z: -.3, panX: 43, panY: -12, zoom: 1.2 }
const display = { mode: 'wire', projection: 'perspective', material: 'matte', shadows: false,
  ao: true, colors: { H: '#aabBCC', O: '#c01b1b' } }
const constrained = p => update(p, visualPatch(p.steps[0], 'constraints',
  { rows: [{ ids: ['O1', 'H2'], action: 'F' }] }))

test('v3 项目可重开，添加和移除专项不降级，保留显示和独立的局部锁定', () => {
  const p = water()
  const studio = { locks: { [p.activeId]: ['H3'] }, views: [{ name: '正面', camera }], display }
  const restored = reopen({ ...p, version: 3, studio })
  const next = constrained(restored)
  assert.equal(next.version, 3)
  assert.deepEqual(next.studio, studio)
  assert.equal(visualInput(next.steps[0]), visualInput(constrained(p).steps[0]))
  const cleared = update(reopen(next), { visual: null })
  assert.equal(cleared.version, 3)
  assert.deepEqual(cleared.studio, studio)
})

test('复制和新建后续不沿用恢复作业身份，保留原草稿与其他扩展', () => {
  const p = water()
  const recovery = { jobId: 'stopped', afterId: null, seedId: null, seedStepId: 'old' }
  const source = update(p, { recovery, note: '扩展' })
  for (const type of ['copy', 'add']) {
    const [original, child] = editStep(source, { type, id: source.activeId }).steps
    assert.deepEqual(original.recovery, recovery)
    assert.equal(child.recovery, undefined)
    assert.equal(child.note, '扩展')
  }
})

test('旧项目在内存中升级，取消另存仍保护原版，副本重开可直接保存', () => {
  for (const original of [water(), constrained(water())]) {
    original.custom = { flags: ['保留'] }
    original.steps[0].settings.extra = ['原参数']
    original.records.push({ id: 'log', label: '摘要', branch: '', active: false, source: 'test.log', extra: 1 })
    const text = JSON.stringify(original)
    const current = workspaceProject(original)
    assert.equal(mustSaveAs(original.version), true)
    assert.equal(current.version, 3)
    assert.deepEqual(current.studio, { locks: {}, views: [], display: { mode: 'ball', projection: 'orthographic',
      material: 'gloss', shadows: true, ao: true, colors: {} } })
    const changed = studioPatch(current, { display, views: [{ name: '视角一', camera }] })
    assert.deepEqual(current.studio.views, [])
    assert.equal(JSON.stringify(original), text)
    assert.equal(mustSaveAs(original.version), true)
    const restored = reopen(changed)
    assert.equal(mustSaveAs(restored.version), false)
    assert.deepEqual(restored, { ...original, version: 3,
      studio: { locks: {}, views: [{ name: '视角一', camera }], display } })
  }
})

test('未知版本拒绝升级与编辑，v1/v2 专项标识无法绕过旧检查', () => {
  const p = water()
  for (const version of [undefined, null, '3', 0, 4, 1.1]) {
    const bad = { ...p, version }
    assert.throws(() => mustSaveAs(version), /版本/)
    assert.throws(() => validateProject(bad), /版本/)
    assert.throws(() => workspaceProject(bad), /版本/)
    assert.throws(() => update(bad, { name: '错误' }), /版本/)
  }
  assert.throws(() => workspaceProject({ ...p, version: 2 }), /专项/)
  assert.throws(() => workspaceProject({ ...constrained(p), version: 1 }), /专项/)
  assert.throws(() => workspaceProject({ ...p, steps: [] }), /项目/)
  assert.equal(p.steps[0].name, '母体')
})

test('局部锁定按步骤与原子 ID 匹配，不改 GJF、不传给副本或去氢分支', () => {
  const p = water()
  const id = p.activeId
  const gjf = step => makeGjf(step.mol, step.settings, 'water')
  const locked = studioPatch(p, { locks: { [id]: ['H2', 'O1', 'H2'] } })
  assert.deepEqual(stepLocks(reopen(locked)), ['H2', 'O1'])
  assert.equal(gjf(locked.steps[0]), gjf(p.steps[0]))
  assert.equal(locked.steps[0].locked, false)
  const branch = addBranches(locked, [{ o: 'O1', h: 'H3' }])
  assert.deepEqual(stepLocks(branch), [])
  const copy = editStep(locked, { type: 'copy', id })
  assert.deepEqual(stepLocks(copy), [])
  const second = studioPatch(copy, { locks: { [copy.activeId]: ['H3'] } })
  const reordered = editStep(second, { type: 'move', id: copy.activeId, direction: -1 })
  assert.deepEqual(stepLocks(reordered, id), ['H2', 'O1'])
  assert.deepEqual(stepLocks(reordered), ['H3'])
  const unlocked = studioPatch(second, { locks: { [id]: [] } })
  assert.deepEqual(unlocked.studio.locks, { [copy.activeId]: ['H3'] })
  const removed = editStep(second, { type: 'remove', id: copy.activeId })
  assert.deepEqual(removed.studio.locks, { [id]: ['H2', 'O1'] })
  const smaller = update(removed, { mol: removeHydrogen(p.steps[0].mol, { o: 'O1', h: 'H2' }) })
  assert.deepEqual(stepLocks(smaller), ['O1'])
  assert.deepEqual(stepLocks(locked), ['H2', 'O1'])
  assert.deepEqual(reopen({ ...smaller, studio: second.studio }).studio.locks, { [id]: ['O1'] })
})

test('锁定与命名视角作为独立快照保存，增量修改保留其他设置', () => {
  const p = water()
  const input = { views: [{ name: '侧面', camera: { ...camera } }],
    display: structuredClone(display), locks: { [p.activeId]: ['O1'] } }
  const locked = studioPatch(p, input)
  input.views[0].camera.yaw = 0
  input.display.colors.H = '#000000'
  input.locks[p.activeId].pop()
  stepLocks(locked).pop()
  const next = studioPatch(locked, { display: { mode: 'space' } })
  assert.deepEqual(reopen(next).studio, { views: [{ name: '侧面', camera }],
    display: { ...display, mode: 'space' }, locks: { [p.activeId]: ['O1'] } })
  const reset = studioPatch(next, { display: { colors: {} }, views: [] })
  assert.deepEqual(reset.studio.display.colors, {})
  assert.deepEqual(reset.studio.views, [])
  assert.deepEqual(locked.studio.display, display)
})

test('新旧命名视角可混合保存重开，保留 roll 弧度值且不补写旧视角', () => {
  const views = [
    { name: '旧视角', camera: { ...camera } },
    { name: '正立', camera: { ...camera, roll: 0 } },
    { name: '倾斜', camera: { ...camera, roll: -Math.PI / 3 } },
    { name: '多圈', camera: { ...camera, roll: 3 * Math.PI } }
  ]
  const saved = studioPatch(water(), { views })
  const restored = workspaceProject(reopen(saved))
  assert.deepEqual(restored.studio.views, views)
  assert.equal(Object.hasOwn(restored.studio.views[0].camera, 'roll'), false)
})

test('roll 存在时必须是有限数字，不能替代必填参数或携带其他字段', () => {
  const p = workspaceProject(water())
  const save = camera => studioPatch(p, { views: [{ name: '侧视', camera }] })
  for (const roll of [NaN, Infinity, -Infinity, undefined, null, '0', false]) {
    assert.throws(() => save({ ...camera, roll }), /视角/)
  }
  assert.throws(() => save({ ...camera, roll: 0, radius: 2 }), /视角/)
  const missing = { ...camera, roll: 1 }
  delete missing.yaw
  assert.throws(() => save(missing), /视角/)
  assert.deepEqual(p.studio.views, [])
})

test('拒绝损坏的工作台或锁定列表', () => {
  const p = water()
  const studio = { display, locks: {}, views: [] }
  for (const invalid of [null, {}, { ...studio, locks: [] }, { ...studio, locks: { [p.activeId]: [1] } },
    { ...studio, locks: { [p.activeId]: 'H2' } }, { ...studio, views: {} }]) {
    assert.throws(() => validateProject({ ...p, version: 3, studio: invalid }), /视角|锁定|显示|工作台/)
  }
  assert.throws(() => validateProject({ ...p, studio }), /版本/)
})

test('拒绝重复、缺失或无效的命名视角与相机参数', () => {
  const p = workspaceProject(water())
  const view = { name: '正面', camera }
  const badViews = [null, {}, { ...view, name: '  ' }, { ...view, camera: { yaw: 0 } }]
  for (const patch of [{ yaw: NaN }, { zoom: 0 }, { zoom: 9 }, { panY: Infinity }, { x: '2' }, { gpu: {} }]) {
    badViews.push({ ...view, camera: { ...camera, ...patch } })
  }
  for (const bad of badViews)
    assert.throws(() => validateProject({ ...p, studio: { ...p.studio, views: [bad] } }), /视角/)
  assert.throws(() => studioPatch(p, { views: [view, { ...view, name: ' 正面 ' }] }), /视角/)
  assert.deepEqual(p.studio.views, [])
})

test('无效显示设置与运行时数据不能进入工作台存档', () => {
  const p = water()
  for (const patch of [{ mode: 'wireframe' }, { projection: '2d' }, { material: null }, { shadows: 'yes' }, { ao: 1 },
    { colors: { Xx: '#112233' } }, { colors: { C: '#zzz000' } }, { colors: [] }]) {
    const studio = { locks: {}, views: [], display: { ...display, ...patch } }
    assert.throws(() => validateProject({ ...p, version: 3, studio }), /显示|配色/)
  }
  for (const bad of [null, { display: null }, { locks: [] }, { grid: {} }, { queue: [] },
    { preview: {} }, { logText: '日志' }, { display: { gpu: {} } }]) {
    assert.throws(() => studioPatch(p, bad), /锁定|显示|工作台/)
  }
  assert.equal(p.studio, undefined)
})
