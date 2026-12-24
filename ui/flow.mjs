import { atomLabels, canInferBonds, findHydrogenSites, inferBonds, removeHydrogen } from './molecule.mjs'
import { parseGjf, spinIssue } from './gjf.mjs'
import { defaults, isObject, mustSaveAs, validateProject, validateStep } from './workspace-project.mjs'

export { defaults, validateProject }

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

const branchLabel = (site, labels) => labels.get(site.o) + '–' + labels.get(site.h)

// 旧稿的自动名称直接拼接了内部 ID。自定义名称、缺失母体的草稿保留原文。
export function displayStepName({name,site}, originMol) {
  if (!site || !originMol) return name
  const previous = site.o + '–' + site.h
  if (!name.startsWith(previous)) return name
  const suffix = name.slice(previous.length)
  if (!/^(?: · (?:后续|副本))*$/.test(suffix)) return name
  const labels = atomLabels(originMol)
  if (!labels.has(site.o) || !labels.has(site.h)) return name
  return branchLabel(site,labels) + suffix
}

export function addBranches(project, sites, states) {
  const root = project.steps.find(s => s.id === project.activeId)
  if (!root || root.site) throw new Error('请先选择要去氢的母体步骤')
  requireStructure(project, root)
  if (!Array.isArray(sites) || !sites.length) throw new Error('请选择去氢位点')
  const labels = atomLabels(root.mol)
  const taken = new Set(project.steps.filter(s => s.originId === root.id && s.site).map(s => siteKey(s.site)))
  const branches = sites.map((site,index) => {
    const mol = removeHydrogen(root.mol, site)
    const label = branchLabel(site,labels)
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

function inherit(steps, keys) {
  const latest = new Map()
  return steps.map(step => {
    const key = keys?.get(step) ?? branchKey(step)
    const parentId = step.originId === null ? null : latest.get(key) ?? step.originId
    latest.set(key, step.id)
    if (step.locked || step.parentId === parentId) return step
    return { ...step, parentId }
  })
}

// 仅新增的父依赖边可能构成新环。沿父来源和原始母体回查这条边，
// 避免把已有环、或只是依赖已有环的步骤，当成本次排序引发的冲突。
function closesCycle(child, byId) {
  if (child.parentId === child.originId) return false
  const pending = new Set([child.parentId])
  for (const id of pending) {
    if (id === child.id) return true
    const source = byId.get(id)
    if (source) {
      pending.add(source.parentId)
      pending.add(source.originId)
    }
  }
  return false
}

// 连续预览只计算一次原子身份。每个候选位置都从原顺序直接插入，
// 跨行时不经过中间状态。确认中的编号与名称始终取自移动前的项目。
export function prepareStepMove(project, id) {
  const original = project.steps
  const from = original.findIndex(step => step.id === id)
  if (from < 0) throw new Error('步骤不存在')
  const labels = new Map(original.map((step,i) => [step.id, (i+1) + ' · ' + step.name]))
  const label = key => key === null ? '初始结构' : labels.get(key) ?? '来源缺失'
  const keys = new Map(original.map(step => [step,branchKey(step)]))
  return to => {
    if (!Number.isInteger(to) || to < 0 || to >= original.length) throw new Error('移动位置无效')
    if (from === to) return { next:project, changes:[], conflict:'' }
    const order = [...original]
    order.splice(from,1)
    order.splice(to,0,original[from])
    const steps = inherit(order,keys)
    const byId = new Map(steps.map(step => [step.id,step]))
    const changes = []
    let conflict = ''
    for (const step of original) {
      const child = byId.get(step.id)
      if (step.parentId === child.parentId) continue
      const name = label(step.id), before = label(step.parentId), after = label(child.parentId)
      changes.push({ name, before, after })
      if (!conflict && closesCycle(child, byId)) {
        conflict = '无法移动。「' + name + '」改为依赖「' + after + '」会形成循环依赖。请先调整固定来源。'
      }
    }
    return { next:conflict ? null : { ...project, steps, activeId:id }, changes, conflict }
  }
}

// 上一份项目可直接作为撤销快照，不复制或改写已导入的历史记录。
export function editStep(project, { type, id, patch, direction, to }) {
  const legacy = mustSaveAs(project.version)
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
      delete child.recovery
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
      if (to === undefined) {
        if (direction !== 1 && direction !== -1) throw new Error('移动方向无效')
        to = index + direction
        if (to < 0 || to >= steps.length) return project
      }
      const { next, conflict } = prepareStepMove(project,id)(to)
      if (conflict) throw new Error(conflict)
      return validateProject(next)
    }
    case 'update':
      steps[index] = patchStep(step, patch)
      break
    default:
      throw new Error('未知的步骤操作')
  }
  // 只有旧草稿随专项的增删切换 v1/v2。v3 的显示和锁定与专项无关。
  const version = legacy ? (steps.some(s => s.visual != null) ? 2 : 1) : 3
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

// 同一草稿即使同时失去母体和来源，也只列一次。编号一律取自移除前。
export function stepRemovalChanges(before, next, id) {
  const prior = new Map(before.steps.map((step,i) => [step.id,{step,name:(i+1)+' · '+step.name}]))
  const label = key => key === null ? '初始结构' : prior.get(key)?.name ?? '来源缺失'
  const changes = []
  const lost = new Set([id])
  const check = next.steps.some(s => s.originId === id || s.parentId === id || s.parentId !== prior.get(s.id).step.parentId)
  // 仅在结构关系有变化时复用提交预检，识别间接受阻的后续步骤。
  const issues = check ? projectStepIssues(next.steps) : new Map()
  const previous = issues.size ? projectStepIssues(before.steps) : new Map()
  for (const step of next.steps) {
    const {step:old,name} = prior.get(step.id)
    const reasons = []
    if (step.originId === id) reasons.push('原始母体缺失')
    if (step.parentId === id) reasons.push(step.locked ? '固定来源失效' : '结构来源缺失')
    if (step.parentId !== old.parentId) {
      reasons.push('自动继承来源「'+label(old.parentId)+'」 → 「'+label(step.parentId)+'」')
    }
    if (step.originId === id || step.parentId === id) {
      lost.add(step.id)
      reasons.push('暂不能提交')
    } else if (issues.has(step.id) && issues.get(step.id) !== previous.get(step.id)) {
      lost.add(step.id)
      reasons.push(issues.get(step.id)+'，暂不能提交')
    }
    if (!step.parentId && step.recovery?.afterId === id) reasons.push('重做草稿的执行顺序需重新核对')
    if (!step.parentId && step.recovery?.seedId === id) reasons.push('重做草稿的检查点来源需重新核对')
    if (reasons.length) changes.push({name,detail:reasons.join('，')})
  }
  for (const record of next.records) {
    if (lost.has(record.stepId)) changes.push({name:'结果 · '+record.label,
      detail:'关联步骤「'+label(record.stepId)+'」'+(record.stepId === id ? '已移除' : '失效')+'，请重新核对来源'})
  }
  return changes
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
