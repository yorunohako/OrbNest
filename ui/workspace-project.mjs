import { ELEMENTS, validateMol } from './molecule.mjs'

export const defaults = Object.freeze({
  charge: 0, multiplicity: 1, cores: 4, memMB: 4096,
  method: 'B3LYP', basis: '6-31G(d)', route: 'Opt Freq'
})

export const isObject = x => x !== null && typeof x === 'object' && !Array.isArray(x)
const text = x => typeof x === 'string'
const identifier = x => text(x) && x.trim().length > 0
const reference = x => x === null || identifier(x)
const studioKeys = ['locks', 'views', 'display']
const requiredCameraKeys = ['yaw', 'pitch', 'x', 'y', 'z', 'panX', 'panY', 'zoom']
const cameraKeys = [...requiredCameraKeys, 'roll']
const displayKeys = ['mode', 'projection', 'material', 'shadows', 'ao', 'colors']
const dictionary = x => isObject(x) && [Object.prototype, null].includes(Object.getPrototypeOf(x))
const onlyKeys = (x, allowed) => dictionary(x) && Object.keys(x).every(key => allowed.includes(key))

// 使用打开时的文件版本。内存升级、撤销和另存取消均不解除原件保护。
export function mustSaveAs(originalVersion) {
  if (originalVersion === 1 || originalVersion === 2) return true
  if (originalVersion === 3) return false
  throw new Error('项目版本无效或当前版本不支持')
}

function validateDisplay(display) {
  if (!onlyKeys(display, displayKeys) || !['ball', 'space', 'wire', 'stick'].includes(display.mode) ||
      !['orthographic', 'perspective'].includes(display.projection) || !['matte', 'gloss'].includes(display.material) ||
      typeof display.shadows !== 'boolean' || typeof display.ao !== 'boolean' || !dictionary(display.colors)) {
    throw new Error('工作台显示设置无效')
  }
  for (const [symbol, color] of Object.entries(display.colors)) {
    if (ELEMENTS.indexOf(symbol) < 1 || !text(color) || !/^#[0-9a-f]{6}$/i.test(color))
      throw new Error('显示配色无效，请使用元素符号和六位十六进制颜色')
  }
}

function validateViews(views) {
  if (!Array.isArray(views)) throw new Error('视角列表无效')
  const names = new Set()
  for (const view of views) {
    if (!onlyKeys(view, ['name', 'camera']) || !identifier(view.name) || names.has(view.name.trim()))
      throw new Error('视角名称无效或重复')
    names.add(view.name.trim())
    const { camera } = view
    if (!onlyKeys(camera, cameraKeys) || !requiredCameraKeys.every(key => Number.isFinite(camera[key])) ||
        (Object.hasOwn(camera, 'roll') && !Number.isFinite(camera.roll)) ||
        camera.zoom < .1 || camera.zoom > 8)
      throw new Error('视角参数无效，请核对旋转、缩放和位置')
  }
}

// 删除步骤或原子后只清除失效 ID。不可就地改写撤销记录中的旧锁定。
function cleanLocks(locks, steps) {
  if (!dictionary(locks)) throw new Error('步骤锁定格式无效')
  let next = locks
  for (const [id, ids] of Object.entries(locks)) {
    if (!identifier(id) || !Array.isArray(ids) || !ids.every(identifier))
      throw new Error('原子锁定列表无效')
    const atoms = new Set(steps.get(id)?.mol.atoms.map(atom => atom.id))
    const valid = [...new Set(ids)].filter(atomId => atoms.has(atomId))
    if (valid.length && valid.length === ids.length) continue
    if (next === locks) next = { ...locks }
    if (valid.length) next[id] = valid
    else delete next[id]
  }
  return next
}

export function stepLocks(project, stepId = project.activeId) {
  const locks = project.studio?.locks
  return locks && Object.hasOwn(locks, stepId) ? [...locks[stepId]] : []
}

export function validateStep(step) {
  if (!isObject(step) || !identifier(step.id) || !text(step.name) || !text(step.raw) ||
      !reference(step.parentId) || !reference(step.originId) || typeof step.locked !== 'boolean') {
    throw new Error('项目中的步骤信息无效')
  }
  const { site, stable, settings } = step
  if (step.autoResources !== undefined && typeof step.autoResources !== 'boolean')
    throw new Error('步骤资源模式无效')
  if (step.visual != null) {
    const {id,state,original} = step.visual
    if (step.raw || step.rawEdited || !identifier(id) || !isObject(state) || Array.isArray(state) ||
        !isObject(original) || Object.keys(original).length !== 3 ||
        !['route','method','basis'].every(key=>text(original[key])))
      throw new Error('专项设置与原文冲突或表单数据不完整')
  }
  if (site !== null && (!identifier(site?.o) || !identifier(site?.h) || site.o === site.h || step.originId === null)) {
    throw new Error('项目中的去氢位点信息无效')
  }
  if (stable?.parentId !== step.id || !text(stable.route) || !text(stable.raw)) {
    throw new Error('稳定性草稿无效或与步骤不匹配')
  }
  if (!isObject(settings)) throw new Error('缺少步骤设置')
  for (const [key, preset] of Object.entries(defaults)) {
    const value = settings[key]
    if (value !== null && !(text(preset) ? text(value) : Number.isSafeInteger(value))) {
      throw new Error('设置字段无效 ' + key)
    }
  }
  validateMol(step.mol)
}

// 只拒绝格式损坏的项目。缺失来源或循环依赖仍应能打开、修正和保存。
export function validateProject(project) {
  const legacy = mustSaveAs(project?.version)
  if (Object.hasOwn(project,'projectId') && (!text(project.projectId) ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(project.projectId)))
    throw new Error('项目标识无效')
  if (Object.hasOwn(project,'legacyProjectName') && (!project.projectId || !identifier(project.legacyProjectName)))
    throw new Error('旧项目名称无效')
  if (!text(project.name) || !text(project.goal) ||
      !Array.isArray(project.steps) || !project.steps.length || !Array.isArray(project.records)) {
    throw new Error('项目格式或版本无效')
  }
  const steps = new Map()
  for (const step of project.steps) {
    validateStep(step)
    if (steps.has(step.id)) throw new Error('项目中的步骤 ID 重复')
    steps.set(step.id, step)
  }
  if (legacy && (project.version === 2) !== project.steps.some(step => step.visual != null))
    throw new Error('专项设置与项目版本不一致，请核对项目文件')
  if (!steps.has(project.activeId)) throw new Error('当前选中步骤不存在')
  const records = new Set()
  for (const record of project.records) {
    if (!identifier(record?.id) || records.has(record.id) || !text(record.label) ||
        !text(record.source) || !text(record.branch) || typeof record.active !== 'boolean') {
      throw new Error('历史记录格式无效或 ID 重复')
    }
    records.add(record.id)
  }
  if (legacy) {
    if (Object.hasOwn(project, 'studio')) throw new Error('工作台设置与旧项目版本不一致，请核对项目文件')
    return project
  }
  const { studio } = project
  if (!onlyKeys(studio, studioKeys)) throw new Error('工作台设置无效或包含不支持的字段')
  validateDisplay(studio.display)
  validateViews(studio.views)
  const locks = cleanLocks(studio.locks, steps)
  return locks === studio.locks ? project : { ...project, studio: { ...studio, locks } }
}

// 旧文件先按原版本校验。升级仅在内存中追加工作台状态，保留项目与历史扩展。
export function workspaceProject(project) {
  const current = validateProject(project)
  if (current.version === 3) return current
  return {
    ...current, version: 3,
    studio: { locks: {}, views: [], display: {
      mode: 'ball', projection: 'orthographic', material: 'gloss', shadows: true, ao: true, colors: {}
    } }
  }
}

// locks 按步骤修改，空列表解锁。views 和 colors 各自整体替换，支持清空。
export function studioPatch(project, patch) {
  if (!onlyKeys(patch, studioKeys)) throw new Error('工作台修改无效')
  const current = project?.version === 3 ? project : workspaceProject(project)
  const studio = { ...current.studio }
  for (const field of ['locks', 'display']) {
    if (!Object.hasOwn(patch, field)) continue
    if (!dictionary(patch[field])) throw new Error('工作台修改无效')
    studio[field] = { ...studio[field], ...structuredClone(patch[field]) }
  }
  if (Object.hasOwn(patch, 'views')) studio.views = structuredClone(patch.views)
  return validateProject({ ...current, studio })
}
