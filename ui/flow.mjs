import { canInferBonds, findHydrogenSites, inferBonds, removeHydrogen, validateMol } from './molecule.mjs'
import { parseGjf, spinIssue } from './gjf.mjs'

export const defaults = Object.freeze({
  charge: 0, multiplicity: 1, cores: 4, memMB: 4096,
  method: 'B3LYP', basis: '6-31G(d)', route: 'Opt Freq'
})

function draft(name, mol, settings, originId = null, site = null) {
  const id = crypto.randomUUID()
  return {
    id, name, originId, site, parentId: originId, locked: false, mol, settings, raw: '', autoResources:true,
    stable: { parentId: id, route: 'Stable=Opt', raw: '' }
  }
}

export function createProject(name, mol) {
  const root = draft('母体', structuredClone(mol), { ...defaults })
  return validateProject({ version: 1, name, goal: '', steps: [root], activeId: root.id, records: [] })
}

// 项目 v1 沿用 o 字段，记录与 H 成键的非氢原子 ID；元素以当前原子表为准。
const siteKey = site => JSON.stringify([site.o, site.h])
const bondKey = (a, b, order) => JSON.stringify([a, b].sort().concat(order))

// GJF 中的行号是本次输入的序号。先按元素顺序映射回项目 ID，再比较残余 X–H。
// 手绘结构没有 GJF 原文时直接采用显式键，不用距离推断覆盖画布。
export function structureIssue(step, parsed) {
  if (step.rawConflict) return typeof step.rawConflict === 'string' ? step.rawConflict : '原文与画布冲突'
  if (!parsed && !step.raw && !step.rawEdited) return ''
  parsed ??= parseGjf(step.raw)
  const atoms = step.mol.atoms
  if (!parsed.mol) {
    if (!atoms.length && parsed.validScan && !parsed.errors.length) return ''
    if (!atoms.length && ['Check', 'AllCheck'].includes(parsed.geometrySource)) return ''
    return '原文没有可核对的显式坐标，请先确认结构来源'
  }
  if (parsed.mol.connectivityUnresolved) return '原文连接表无法核对，请先确认成键关系'
  const input = parsed.mol.atoms
  if (atoms.length !== input.length || atoms.some((a, i) => a.element !== input[i].element)) {
    return '原文与画布的原子数或元素顺序不一致'
  }
  const ids = new Map(input.map((a, i) => [a.id, atoms[i].id]))
  const expected = new Set(findHydrogenSites(step.mol).map(siteKey))
  const actual = findHydrogenSites(parsed.mol)
  if (actual.length !== expected.size ||
      actual.some(({ o, h }) => !expected.has(siteKey({ o: ids.get(o), h: ids.get(h) })))) {
    return '原文 X–H 位点与画布不一致，请核对氢原子归属'
  }
  if (parsed.mol.bondsInferred === false) {
    const bonds = new Set(step.mol.bonds.map(({ a, b, order }) => bondKey(a, b, order)))
    if (bonds.size !== parsed.mol.bonds.length ||
        parsed.mol.bonds.some(({ a, b, order }) => !bonds.has(bondKey(ids.get(a), ids.get(b), order)))) {
      return '原文连接表与画布的成键或键级不一致'
    }
    // 仅复核连接表已有的位点，不因距离接近增添原文未指定的键。
    if (actual.length) {
      const elements = new Map(input.map(a => [a.id, a.element]))
      const inferred = new Set(findHydrogenSites({ atoms: input, bonds: inferBonds(input) }).map(siteKey))
      const conflict = actual.find(site => canInferBonds(elements.get(site.o)) && !inferred.has(siteKey(site)))
      if (conflict) return '原文连接表的 ' + elements.get(conflict.o) + '–H 位点与坐标冲突'
    }
  }
  if (atoms.some((a, i) => (a.freeze ?? 0) !== (input[i].freeze ?? 0))) {
    return '原文与画布的原子冻结状态不一致'
  }
  if (atoms.some((a, i) => a.x !== input[i].x || a.y !== input[i].y || a.z !== input[i].z)) {
    return '原文坐标与画布不一致，请先核对结构'
  }
  return ''
}

function requireStructure(project, step) {
  const issue = structureIssue(step)
  if (issue) throw new Error(issue)
  if (step.raw && !step.mol.atoms.length) throw new Error('缺少可用于派生的原子坐标')
  if (step.site) {
    const origin = project.steps.find(s => s.id === step.originId)
    if (!origin || !matchesOrigin(step, origin)) throw new Error('请先核对分支位点与原始母体')
  }
}

export function addBranches(project, sites, states) {
  const root = project.steps.find(s => s.id === project.activeId)
  if (!root || root.site) throw new Error('请先选择要去氢的母体步骤')
  requireStructure(project, root)
  if (!Array.isArray(sites) || !sites.length) throw new Error('请选择去氢位点')
  const taken = new Set(project.steps.filter(s => s.originId === root.id && s.site).map(s => siteKey(s.site)))
  const branches = sites.map((site,index) => {
    const mol = removeHydrogen(root.mol, site)
    const label = site.o + '–' + site.h
    if (taken.has(siteKey(site))) throw new Error('重复的去氢位点 ' + label)
    taken.add(siteKey(site))
    const {charge,multiplicity} = states?.[index] ?? {
      charge: root.settings.charge, multiplicity: root.settings.multiplicity === 1 ? 2 : null
    }
    if (states) {
      if (!Number.isSafeInteger(charge) || !Number.isSafeInteger(multiplicity) || multiplicity < 1)
        throw new Error(label + ' · 请确认电荷和多重度')
      const problem = spinIssue(mol.atoms,{charge,multiplicity})
      if (problem) throw new Error(label + ' · ' + problem)
    }
    const settings = {...root.settings,...root.visual?.original,charge,multiplicity}
    const branch = draft(label, mol, settings,root.id,structuredClone(site))
    branch.autoResources = root.autoResources === true
    return branch
  })
  return { ...project, steps: [...project.steps, ...branches], activeId: branches[0].id }
}

function patchStep(step, patch) {
  if (!isObject(patch)) throw new Error('步骤修改无效')
  for (const key of ['id', 'originId', 'site']) {
    if (Object.hasOwn(patch, key)) throw new Error('不可覆盖步骤身份或原始位点')
  }
  const next = { ...step, ...structuredClone(patch) }
  for (const key of ['settings', 'stable']) {
    if (Object.hasOwn(patch, key)) {
      if (!isObject(next[key])) throw new Error('参数修改无效')
      next[key] = { ...step[key], ...next[key] }
    }
  }
  if (Object.hasOwn(patch, 'parentId') && !Object.hasOwn(patch, 'locked')) next.locked = true
  if (next.raw || next.rawEdited || patch.settings && !Object.hasOwn(patch,'autoResources') &&
      ('cores' in patch.settings || 'memMB' in patch.settings)) next.autoResources = false
  return next
}

// 父步骤可随排序改变。原始母体和位点不变，按原子身份而非数组顺序判断兼容性。
function branchKey(step) {
  const atoms = step.mol.atoms.map(a => [a.id, a.element]).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  const sites = findHydrogenSites(step.mol).map(siteKey).sort()
  return JSON.stringify([step.originId ?? step.id, step.site && siteKey(step.site), atoms, sites])
}

export function compatibleSource(step, source) {
  if (step.id === source.id) return false
  return source.id === step.originId ? matchesOrigin(step, source) : branchKey(source) === branchKey(step)
}

function inherit(steps) {
  const latest = new Map()
  return steps.map(step => {
    const key = branchKey(step)
    const parentId = step.originId === null ? null : latest.get(key) ?? step.originId
    latest.set(key, step.id)
    if (step.locked || step.parentId === parentId) return step
    return { ...step, parentId }
  })
}

// 上一份项目可直接作为撤销快照，不复制或改写已导入的历史记录。
export function editStep(project, { type, id, patch, direction }) {
  const steps = [...project.steps]
  const index = steps.findIndex(s => s.id === id)
  if (index < 0) throw new Error('步骤不存在')
  const step = steps[index]
  let activeId = id
  switch (type) {
    case 'add':
    case 'copy': {
      if (type === 'add') requireStructure(project, step)
      const child = structuredClone(step)
      child.id = crypto.randomUUID()
      child.stable.parentId = child.id
      child.originId ??= step.id
      if (type === 'add') {
        if (child.visual) {
          Object.assign(child.settings,child.visual.original)
          delete child.visual
        }
        child.name += ' · 后续'
        child.locked = false
        for (const input of [child, child.stable]) {
          input.raw = ''
          delete input.rawEdited
          delete input.rawConflict
        }
      } else {
        child.name += ' · 副本'
      }
      steps.splice(index + 1, 0, patchStep(child, patch ?? {}))
      activeId = child.id
      break
    }
    case 'remove':
      if (steps.length === 1) throw new Error('至少保留一个步骤')
      steps.splice(index, 1)
      activeId = id === project.activeId ? (steps[index] ?? steps[index - 1]).id : project.activeId
      break
    case 'move': {
      if (direction !== 1 && direction !== -1) throw new Error('移动方向无效')
      const to = index + direction
      if (to < 0 || to >= steps.length) return { ...project }
      steps[index] = steps[to]
      steps[to] = step
      break
    }
    case 'update':
      steps[index] = patchStep(step, patch)
      break
    default:
      throw new Error('未知的步骤操作')
  }
  // 旧版会忽略附加段。仅包含专项的项目采用新格式，让旧版明确拒绝。
  const version = steps.some(s => s.visual != null) ? 2 : 1
  const next = validateProject({ ...project, version, steps: inherit(steps), activeId })
  if (patch?.parentId != null && patch.locked !== false) {
    const source = next.steps.find(s => s.id === patch.parentId)
    if (!source) throw new Error('来源步骤不存在')
    if (!compatibleSource(next.steps.find(s => s.id === activeId), source)) {
      throw new Error('来源与当前分支或位点不兼容')
    }
  }
  return next
}

const isObject = x => x !== null && typeof x === 'object' && !Array.isArray(x)
const text = x => typeof x === 'string'
const identifier = x => text(x) && x.trim().length > 0
const reference = x => x === null || identifier(x)

function validateStep(step) {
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
  if (![1,2].includes(project?.version) || !text(project.name) || !text(project.goal) ||
      !Array.isArray(project.steps) || !project.steps.length || !Array.isArray(project.records)) {
    throw new Error('项目格式或版本无效')
  }
  const ids = new Set()
  for (const step of project.steps) {
    validateStep(step)
    if (ids.has(step.id)) throw new Error('项目中的步骤 ID 重复')
    ids.add(step.id)
  }
  if ((project.version === 2) !== project.steps.some(step => step.visual != null))
    throw new Error('专项设置与项目版本不一致，请核对项目文件')
  if (!ids.has(project.activeId)) throw new Error('当前选中步骤不存在')
  const records = new Set()
  for (const record of project.records) {
    if (!identifier(record?.id) || records.has(record.id) || !text(record.label) ||
        !text(record.source) || !text(record.branch) || typeof record.active !== 'boolean') {
      throw new Error('历史记录格式无效或 ID 重复')
    }
    records.add(record.id)
  }
  return project
}

function matchesOrigin(step, origin) {
  if (origin.site) return false
  const remaining = new Set(findHydrogenSites(origin.mol).map(siteKey))
  if (step.site && !remaining.delete(siteKey(step.site))) return false
  const current = findHydrogenSites(step.mol)
  if (current.length !== remaining.size || current.some(site => !remaining.has(siteKey(site)))) return false
  const expected = new Map(origin.mol.atoms.map(a => [a.id, a.element]))
  if (step.site) expected.delete(step.site.h)
  return expected.size === step.mol.atoms.length && step.mol.atoms.every(a => expected.get(a.id) === a.element)
}

function reviewSteps(byId, issues) {
  const dependents = new Map()
  const pending = new Map()
  const ready = []
  for (const step of byId.values()) {
    const reasons = [structureIssue(step)]
    const origin = byId.get(step.originId)
    if (step.originId !== null) {
      if (!origin) reasons.push('原始母体不存在或无效')
      else if (!matchesOrigin(step, origin)) reasons.push('位点或原子身份与母体不匹配')
    }
    const parent = byId.get(step.parentId)
    if ((step.originId !== null || step.parentId !== null) && !parent) reasons.push('来源步骤不存在或无效')
    else if (parent && parent !== origin && !compatibleSource(step, parent)) {
      reasons.push('来源与当前分支或位点不兼容')
    }
    if (reasons.some(Boolean)) issues.set(step.id, step.name + ' · ' + reasons.filter(Boolean).join('，'))

    const sources = new Set([origin, parent].filter(Boolean))
    pending.set(step.id, sources.size)
    if (!sources.size) ready.push(step.id)
    for (const source of sources) {
      if (!dependents.has(source.id)) dependents.set(source.id, [])
      dependents.get(source.id).push(step.id)
    }
  }

  // 按依赖顺序传播首个上游原因。保留原始消息，避免长链反复拼接。
  const causes = new Map(issues)
  for (const id of ready) {
    for (const child of dependents.get(id) ?? []) {
      if (causes.has(id) && !causes.has(child)) {
        causes.set(child, causes.get(id))
        issues.set(child, byId.get(child).name + ' 的前置步骤异常 · ' + causes.get(id))
      }
      pending.set(child, pending.get(child) - 1)
      if (!pending.get(child)) ready.push(child)
    }
  }
  for (const [id, count] of pending) {
    if (count) issues.set(id, (issues.get(id) ?? byId.get(id).name) + ' · 本步或前置步骤存在循环依赖')
  }
  return issues
}

export function projectStepIssues(steps) {
  const byId = new Map()
  const issues = new Map()
  for (const step of steps) {
    try {
      validateStep(step)
      if (byId.has(step.id) || issues.has(step.id)) throw new Error('步骤 ID 重复')
      byId.set(step.id, step)
    } catch (error) {
      byId.delete(step?.id)
      issues.set(step?.id, error.message)
    }
  }
  return reviewSteps(byId, issues)
}

export function checkProject(project) {
  try {
    validateProject(project)
  } catch (error) {
    return [error.message]
  }
  const byId = new Map(project.steps.map(s => [s.id, s]))
  return [...reviewSteps(byId, new Map()).values()]
}
