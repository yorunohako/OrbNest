import { ELEMENTS, canInferBonds, findHydrogenSites, findSites, inferBonds } from './molecule.mjs'

export const HARTREE_TO_KJ_MOL = 2625.49963948
export const evidenceLabels = {
  start: '新作业开始', link: '内部计算步骤',
  route: '计算关键词', chk: '检查点', oldchk: '旧检查点', charge: '电荷与多重度',
  geometry: '坐标表', electronic: '电子能', optimized: '优化收敛', stopped: '优化停止',
  maxSteps: '步数上限', minimumFrequency: '最低振动频率', temperature: '温度和压力',
  zpe: '零点能修正', enthalpy: '焓', freeEnergy: '自由能', spinBefore: '自旋',
  initialElectronic: '初始不稳定态电子能', initialInstability: '初始波函数不稳定',
  stability: '波函数稳定性', status: '结束状态', failure: '失败信息',
}

const number = value => {
  const n = Number(value?.replace(/[dD]/, 'E'))
  return Number.isFinite(n) ? n : null
}
const key = value => (value || '').toUpperCase().replace(/\s/g, '')
// IRC 的 “# OF POINTS ...” 与 “# OF STEPS ...” 是计数器，不是下一段路由。
const startsRoute = line => /^\s*#(?!\s*OF\b|#)/i.test(line)
const dispersionOf = route => route.match(/\b(?:EmpiricalDispersion|EmpDisp)\s*=\s*(\S+)/i)?.[1] || ''
const level = route => {
  const pair = route.match(/(?:^|\s)([\w+-]+)\/([^\s/]+)/)
  return {
    method: pair?.[1] || '', basis: pair?.[2] || '', dispersion: dispersionOf(route),
    phase: route ? route.match(/\bSCRF(?:\s*=\s*(?:\([^)]*\)|\S+))?/i)?.[0] || 'gas' : '',
  }
}

function orientation(lines, i) {
  const atoms = []
  for (let j = i + 5; j < lines.length; j++) {
    if (/^\s*-{4,}\s*$/.test(lines[j])) return atoms
    const columns = lines[j].trim().split(/\s+/)
    if (columns.length !== 6 || Number(columns[0]) !== atoms.length + 1) break
    const atom = [columns[1], ...columns.slice(3)].map(number)
    if (!ELEMENTS[atom[0]] || atom.includes(null)) break
    atoms.push(atom)
  }
  return []
}

// Gaussian 将长路径和关键词从第 2 列续行；保留折行前的空格。
function header(lines, i, path, end) {
  let value = lines[i].trimStart()
  while (i + 1 < end && (path ? lines[i].length >= 80 : !/^\s*-{4,}/.test(lines[i + 1]))) {
    if (!lines[i + 1].trim() || /^\s*(?:[%#]|Charge\s*=|SCF Done|(?:Normal|Error) termination)/i.test(lines[i + 1])) break
    value += lines[++i].replace(/^ /, '')
  }
  return value.trim()
}

function parseStep(lines, start, end) {
  const step = {
    start: start + 1, end, route: '', chk: '', oldchk: '', status: 'interrupted',
    optimized: false, stopped: false, maxSteps: null, charge: null, multiplicity: null,
    geometry: [], electronic: null, scfMethod: '', zpe: null, enthalpy: null, freeEnergy: null,
    spinBefore: null, spinAfter: null, stability: 'unknown', frequencies: [],
    temperature: null, pressure: null, evidence: {}, unit: 'Hartree',
  }
  let lowest = Infinity
  for (let i = start; i < end; i++) {
    const line = lines[i].trim()
    const mark = field => { step.evidence[field] = {line: i + 1, text: lines[i]} }
    let match
    if (/^Entering Gaussian System\b/i.test(line)) {
      mark('start')
    } else if (/^Link1:\s*Proceeding to internal job step number\s+\d+/i.test(line)) {
      mark('link')
    } else if (startsRoute(line) && !step.route) {
      step.route = header(lines, i, false, end)
      mark('route')
    } else if ((match = line.match(/^%(oldchk|chk)\s*=/i))) {
      const name = match[1].toLowerCase()
      step[name] = header(lines, i, true, end).slice(match[0].length).trim()
      mark(name)
    } else if ((match = line.match(/^Charge\s*=\s*(-?\d+)\s+Multiplicity\s*=\s*(\d+)/i))) {
      step.charge = number(match[1])
      step.multiplicity = number(match[2])
      mark('charge')
    } else if (/^(?:Input|Standard) orientation:\s*$/i.test(line)) {
      step.geometry = orientation(lines, i)
      mark('geometry')
    } else if ((match = line.match(/^SCF Done:\s*E\(([^)]+)\)\s*=\s*(\S+)(?:\s+(\S+))?/i))) {
      // 不能让早于本次电子能的自旋、振动或热化学量成为本次结果。
      for (const k of ['spinBefore','spinAfter','temperature','pressure','enthalpy','freeEnergy','zpe']) {
        step[k] = null
        delete step.evidence[k]
      }
      step.frequencies = []
      lowest = Infinity
      delete step.evidence.minimumFrequency
      step.optimized = false
      delete step.evidence.optimized
      // Stable=Opt 可在同一结构优化波函数。保留被否定的电子态，末态不能回证原频率。
      if (step.stability === 'unstable' && /\bStable\b/i.test(step.route) &&
          Number.isFinite(step.electronic) && step.evidence.electronic) {
        step.evidence.initialElectronic ??= step.evidence.electronic
        step.evidence.initialInstability ??= step.evidence.stability
        ;(step.unstableEnergies ??= []).push(step.electronic)
        step.stability = 'unknown'
        delete step.evidence.stability
      } else if (step.stability === 'stable') {
        step.stability = 'unknown'
        delete step.evidence.stability
      }
      step.scfMethod = match[1]
      step.electronic = number(match[2])
      if (match[3] && !/^(?:A\.?U\.?|Hartree|after)$/i.test(match[3])) {
        step.unit = match[3]
        step.electronic = null
      }
      mark('electronic')
    } else if ((match = line.match(/^S\*\*2 before annihilation\s+([^,\s]+),\s*after\s+(\S+)/i))) {
      step.spinBefore = number(match[1])
      step.spinAfter = number(match[2])
      mark('spinBefore')
    } else if (/^Optimization completed/i.test(line)) {
      step.optimized = true
      mark('optimized')
    } else if (/^Optimization stopped/i.test(line)) {
      step.stopped = true
      mark('stopped')
    } else if (/Number of steps exceeded/i.test(line)) {
      step.stopped = true
      step.maxSteps = number(line.match(/NStep\s*=\s*(\d+)/i)?.[1])
      mark('maxSteps')
    } else if (/^(?:Convergence failure|SCF has not converged|Error termination)/i.test(line)) {
      step.status = 'error'
      mark('failure')
      mark('status')
    } else if (/^Normal termination of Gaussian/i.test(line) && step.status !== 'error') {
      step.status = 'normal'
      mark('status')
    } else if ((match = line.match(/^Frequencies\s+--+\s+(.+)/i))) {
      for (const token of match[1].trim().split(/\s+/)) {
        const freq = number(token)
        if (freq === null) { step.invalidFrequencies = true; continue }
        step.frequencies.push(freq)
        if (freq < lowest) { lowest = freq; mark('minimumFrequency') }
      }
    } else if ((match = line.match(/^Temperature\s+(\S+)\s+Kelvin\.?\s+Pressure\s+(\S+)\s+Atm\b/i))) {
      step.temperature = number(match[1])
      step.pressure = number(match[2])
      mark('temperature')
    } else if ((match = line.match(/^Zero-point correction\s*=\s*(\S+)(.*)$/i))) {
      step.zpe = number(match[1])
      if (match[2].trim() && !/^\s*\(?Hartree(?:\/Particle)?\)?\s*$/i.test(match[2])) {
        step.unit = match[2].trim()
        step.zpe = null
      }
      mark('zpe')
    } else if ((match = line.match(/^Sum of electronic and thermal (Enthalpies|Free Energies)\s*=\s*(\S+)(.*)$/i))) {
      const name = /^Enthalpies/i.test(match[1]) ? 'enthalpy' : 'freeEnergy'
      step[name] = number(match[2])
      if (match[3].trim() && !/^\s*\(?Hartree(?:\/Particle)?\)?\s*$/i.test(match[3])) {
        step.unit = match[3].trim()
        step[name] = null
      }
      mark(name)
    } else if (/\bwave\s*function\b.*\b(?:instability|unstable|not stable)\b/i.test(line)) {
      step.stability = 'unstable'
      mark('stability')
    } else if (/\bwave\s*function is (?:already )?stable\b/i.test(line) && step.stability === 'unknown') {
      step.stability = 'stable'
      mark('stability')
    }
  }
  step.imaginary = step.frequencies.filter(f => f < 0)
  return Object.assign(step, level(step.route))
}

function sameGeometry(a, b) {
  return a.geometry.length > 0 && a.geometry.length === b.geometry.length &&
    a.geometry.every((atom, i) => atom.every((value, j) => value === b.geometry[i][j]))
}

export function consistentMethod(r) {
  return Boolean(r.method && r.scfMethod) && ['','U','R','RO'].some(p => p + key(r.method) === key(r.scfMethod))
}

export function sourceLabel(source) {
  return source.split(/[\\/]/).filter(Boolean).slice(-2).join('/') || '未知来源'
}

export function parseLog(text, source = '') {
  if (typeof text !== 'string' || typeof source !== 'string') throw new TypeError('日志内容和来源需为文本')
  const lines = text.split(/\r\n?|\n/)
  const steps = []
  let start = 0
  let hasInput = false
  for (let i = 0; i < lines.length; i++) {
    // 前次可能没有结束行。新进程、Link1 或下一份路由均不能沿用它的热化学结果。
    const route = startsRoute(lines[i])
    if (hasInput && (route || /^\s*(?:Entering Gaussian System\b|--Link1--|Link1:)/i.test(lines[i]))) {
      steps.push(parseStep(lines, start, i))
      start = i
      hasInput = false
    }
    if (route || /^\s*(?:Charge\s*=|SCF Done:|Error termination)/i.test(lines[i])) hasInput = true
    if (/^\s*Normal termination of Gaussian/i.test(lines[i])) {
      steps.push(parseStep(lines, start, i + 1))
      start = i + 1
      hasInput = false
    }
  }
  if (!steps.length || lines.slice(start).some(line => line.trim())) steps.push(parseStep(lines, start, lines.length))
  // V8 may otherwise keep the entire log alive via short slices of evidence
  // lines in project history, even after the caller releases the original.
  return structuredClone({
    ...summarize(steps), steps,
    id: crypto.randomUUID(), source, label: sourceLabel(source),
    active: false, available: Boolean(source.trim()), branch: '', review: '', stepId: '', stepIssue: '', restartOf: '', stabilityId: '',
  })
}

// 调用方已将日志原文与摘要核对。所有科学字段均取自本次解析，草稿关联另由 checkSteps 重建。
export function restoreRecord(record, text) {
  return rebind(record,parseLog(text,record.source))
}
function rebind(record,parsed) {
  const {id,source,digest,active,review,branch,stepId,restartOf,stabilityId = ''} = record
  return {...parsed,id,source,digest,active,review,branch,stepId,restartOf,stabilityId,
    ...(record.thermoReference === true ? {thermoReference:true} : {})}
}

// Project records retain only a detached summary. The worker receives no
// project, task access, or writable desktop bridge and owns one parse.
export async function readResult(text,source,record) {
  let parsed
  if (text.length<4*1024**2 || typeof Worker==='undefined') parsed=parseLog(text,source)
  else {
    const worker=new Worker(new URL('./results-worker.mjs',import.meta.url),{type:'module'})
    try {
      parsed=await new Promise((resolve,reject)=>{
        worker.onmessage=({data})=>data.error ? reject(Error(data.error)) : resolve(data.result)
        worker.onerror=worker.onmessageerror=e=>{
          e.preventDefault?.()
          reject(Error('日志解析未完成，请核对文件或重新导入。'))
        }
        worker.postMessage({text,source})
      })
    } finally { worker.terminate() }
  }
  return record ? rebind(record,parsed) : parsed
}

function summarize(steps) {
  const first = steps[0], last = steps.at(-1)
  const record = {
    ...last, evidence: {...last.evidence},
    kind: /\bstable\b/i.test(last.route) && last.enthalpy === null ? 'stability' : 'calculation',
    linkIssue: '',
  }
  // Opt Freq 的第二段由 Gaussian 生成，方法带自旋前缀，色散等参数来自前段。
  if (steps.length > 1) {
    const sameModel = consistentMethod(first) && consistentMethod(last) &&
      key(first.scfMethod) === key(last.scfMethod) && key(first.basis) === key(last.basis)
    if (steps.length !== 2 || !first.optimized || first.stopped || first.status !== 'normal' ||
        first.unit !== last.unit || !/\bFreq\b/i.test(first.route) ||
        !last.evidence.link || last.evidence.start ||
        first.stability === 'unstable' ||
        !/\bFreq\b/i.test(last.route) || !/\bGeom\s*=\s*AllCheck\b/i.test(last.route) ||
        !sameModel || !sameGeometry(first, last) || first.charge !== last.charge ||
        first.multiplicity !== last.multiplicity || first.electronic !== last.electronic ||
        (last.dispersion && key(first.dispersion) !== key(last.dispersion)) ||
        (!/^SCRF\s*=\s*Check$/i.test(last.phase) && key(first.phase) !== key(last.phase))) {
      record.linkIssue = '多步计算的优化与频率证据不一致或无法确认'
    } else {
      for (const field of ['method','basis','dispersion','phase','optimized','chk','oldchk','route']) {
        record[field] = first[field]
        if (first.evidence[field]) record.evidence[field] = first.evidence[field]
      }
    }
  }
  return record
}

const modelFields = {method:'方法', basis:'基组', dispersion:'色散', phase:'标准态', unit:'能量单位'}
const stateFields = {charge:'电荷', multiplicity:'多重度'}
const thermalFields = {temperature:'温度', pressure:'压力'}

function difference(a, b, fields) {
  const name = Object.keys(fields).find(k => typeof a[k] === 'string' ? key(a[k]) !== key(b[k]) : a[k] !== b[k])
  return name ? fields[name] + '不一致' : ''
}

export function verifyStep(record, step) {
  if (!step) return '关联步骤不存在'
  const atoms = step.mol?.atoms
  if (!atoms || atoms.length !== record.geometry.length ||
      atoms.some((atom,i) => atom.element !== ELEMENTS[record.geometry[i][0]])) return '与草稿的原子组成或顺序不一致'
  // 去掉不同氢后元素序列可能完全相同，按项目原子 ID 复核剩余键。
  if (step.site) {
    const donor = atoms.find(a => a.id === step.site.o)
    if (!donor || donor.element === 'H' || atoms.some(a => a.id === step.site.h)) {
      return '去氢位点与草稿中的原子身份冲突'
    }
    if (!canInferBonds(donor.element)) return '无法依据日志坐标核对 ' + donor.element + '–H 位点'
    const measured = atoms.map(({id,element},i) => {
      const [,x,y,z] = record.geometry[i]
      return {id,element,x,y,z}
    })
    // 旧 O–H 项目仅确认过羟基的氢编号，其他位点需完整比对 X–H。
    const hydroxyl = donor.element === 'O'
    const sites = hydroxyl ? findSites : findHydrogenSites
    const expected = sites(step.mol)
    const observed = sites({atoms:measured,bonds:inferBonds(measured)})
    if (expected.some(s => s.o === donor.id)) {
      return '母体的 ' + donor.id + ' 上有多个氢，仅凭末态无法区分被移除的具体氢'
    }
    const owners = new Map(expected.map(({o,h}) => [h,o]))
    if ((!hydroxyl && expected.length !== atoms.filter(a => a.element === 'H').length) ||
        expected.length !== observed.length || observed.some(({o,h}) => owners.get(h) !== o)) {
      return '依据日志坐标无法确认剩余 ' + (hydroxyl ? 'O–H' : 'X–H') + ' 位点与草稿一致'
    }
  }
  const {method,basis,route,charge,multiplicity} = step.settings
  const model = {...level('# ' + method + '/' + basis + ' ' + route), charge, multiplicity, unit:'Hartree'}
  return difference(record, model, {...modelFields, ...stateFields})
}

const numericKeys = ['charge','multiplicity','maxSteps','temperature','pressure','electronic','enthalpy','freeEnergy','zpe','spinBefore','spinAfter']
function validStep(step) {
  return step && ['normal','error','interrupted'].includes(step.status) &&
    ['unknown','stable','unstable'].includes(step.stability) &&
    (step.unstableEnergies === undefined || (Array.isArray(step.unstableEnergies) &&
      step.unstableEnergies.every(Number.isFinite))) &&
    ['method','basis','dispersion','phase','unit','route','chk','oldchk','scfMethod'].every(k => typeof step[k] === 'string') &&
    ['optimized','stopped'].every(k => typeof step[k] === 'boolean') &&
    numericKeys.every(k => step[k] === null || Number.isFinite(step[k])) &&
    ['frequencies','imaginary'].every(k => Array.isArray(step[k]) && step[k].every(Number.isFinite)) &&
    Array.isArray(step.geometry) && step.geometry.every(a => Array.isArray(a) && a.length === 4 && a.every(Number.isFinite) && ELEMENTS[a[0]]) &&
    step.evidence && typeof step.evidence === 'object' && !Array.isArray(step.evidence) &&
    Object.values(step.evidence).every(e => Number.isSafeInteger(e?.line) && e.line > 0 && typeof e.text === 'string')
}

export function validateRecord(record) {
  if (!validStep(record) || !Array.isArray(record.steps) || !record.steps.length || !record.steps.every(validStep) ||
      !['calculation','stability'].includes(record.kind) ||
      !['id','label','source','branch','review','stepId','restartOf','stepIssue','linkIssue'].every(k => typeof record[k] === 'string') ||
      !record.id.trim() || typeof record.active !== 'boolean' || typeof record.available !== 'boolean' ||
      (record.stabilityId !== undefined && typeof record.stabilityId !== 'string') ||
      (record.thermoReference !== undefined && typeof record.thermoReference !== 'boolean')) {
    throw new Error('历史结果格式无效，需核对并重新导入')
  }
  const { evidence, ...summary } = summarize(record.steps)
  const changed = Object.keys(summary).some(k => Array.isArray(summary[k])
    ? JSON.stringify(summary[k]) !== JSON.stringify(record[k]) : summary[k] !== record[k])
  if (changed || Object.keys(evidence).length !== Object.keys(record.evidence).length ||
      Object.entries(evidence).some(([k,e]) => e.line !== record.evidence[k]?.line || e.text !== record.evidence[k]?.text)) {
    throw new Error('结果摘要与步骤证据不一致，需核对并重新导入')
  }
  return record
}

export function isSinglePoint(record) {
  return record.kind === 'calculation' && /(?:^|\s)SP(?:\s|$)/i.test(record.route) &&
    !/\b(?:Opt|Freq|IRC|Scan|Stable)\b/i.test(record.route)
}

// 最后一个完整坐标表可以作为新草稿，即使原优化未收敛。它并不授予结果比较资格。
export function isGeometryAvailable(record) {
  const line = record?.evidence?.geometry?.line
  return Boolean(record?.kind === 'calculation' && record.available && record.source?.trim() &&
    !record.linkIssue && (record.optimized || /(?:^|\s)Opt\b/i.test(record.route)) &&
    Number.isSafeInteger(line) && line > 0 && Array.isArray(record.geometry) && record.geometry.length &&
    record.geometry.every(atom => Array.isArray(atom) && atom.length === 4 &&
      Number.isInteger(atom[0]) && ELEMENTS[atom[0]] && atom.slice(1).every(Number.isFinite)))
}

function runIssue(r) {
  if (!r.source.trim() || !r.available) return '缺少可核验的日志来源'
  if (r.stopped) return r.maxSteps ? '优化达到 ' + r.maxSteps + ' 步上限' : '优化停止'
  if (r.status === 'error') return '计算错误终止'
  if (r.status !== 'normal') return '未正常结束，可能中断'
  if (r.linkIssue || r.stepIssue) return r.linkIssue || r.stepIssue
  if (isSinglePoint(r)) return '单点计算不提供解离焓对照所需的热化学结果'
  if (r.stability === 'unstable') return '波函数不稳定'
  if (r.unit !== 'Hartree' || !r.method || !r.basis || !r.scfMethod || !r.phase || !r.geometry.length ||
      !Number.isInteger(r.charge) || !Number.isInteger(r.multiplicity) || r.multiplicity < 1 ||
      !Number.isFinite(r.electronic)) return '缺少结构、电子能或可靠的计算层级与单位'
  if (!consistentMethod(r) ||
      /^(?:gen|genecp|chkbasis)$/i.test(r.basis)) return '计算方法或基组无法核验'
  return ''
}

function historyIssue(r, records) {
  const seen = new Set([r.id])
  let stepId = r.stepId
  let current = r
  while (current.restartOf) {
    const parent = records.find(other => other.id === current.restartOf)
    if (!parent || !parent.available || !parent.source.trim() || parent.stepIssue || seen.has(parent.id) ||
        parent.kind !== 'calculation' || !parent.branch || parent.branch !== r.branch ||
        (parent.stepId && stepId && parent.stepId !== stepId)) {
      return '续算来源缺失、循环引用或分支冲突'
    }
    if ((parent.charge !== null && parent.charge !== r.charge) ||
        (parent.multiplicity !== null && parent.multiplicity !== r.multiplicity) ||
        (parent.geometry.length && formula(parent) !== formula(r))) return '续算与原作业的原子组成、电荷或多重度不一致'
    stepId ||= parent.stepId
    seen.add(parent.id)
    current = parent
  }
  return ''
}

export function vibrationCount(atoms) {
  if (atoms.length < 2) return 0
  const [,x,y,z] = atoms[0]
  const dx = atoms[1][1]-x, dy = atoms[1][2]-y, dz = atoms[1][3]-z
  // Gaussian 坐标表保留六位小数。用点到轴线的距离容纳打印舍入。
  const linear = atoms.every(([,a,b,c]) => Math.hypot(
    dy*(c-z)-dz*(b-y), dz*(a-x)-dx*(c-z), dx*(b-y)-dy*(a-x)
  ) <= 0.000002 * Math.hypot(dx,dy,dz))
  return 3 * atoms.length - (linear ? 5 : 6)
}

// 普通分子的频率表必须完整，才能根据已读数值判断有没有虚频。单原子 H· 另行核对。
export function frequencyIssue(record) {
  if (record.invalidFrequencies) return '振动频率含无效值'
  if (!record.frequencies.length) return '未见振动频率'
  if (record.frequencies.length !== vibrationCount(record.geometry)) return '振动频率数与分子自由度不符'
  return ''
}

// 本项目的保守拦截条件。低于阈值仍需人工复核，不等同于波函数或极小值已获确认。
export function spinContaminationIssue(record) {
  if (!Number.isInteger(record.multiplicity) || record.multiplicity < 1 ||
      !(record.multiplicity > 1 || /^U/i.test(record.scfMethod))) return ''
  const expected = (record.multiplicity ** 2 - 1) / 4
  const limit = Math.max(0.1, expected * 0.1)
  if ([record.spinBefore,record.spinAfter].some(n => Number.isFinite(n) && Math.abs(n-expected) > limit + 1e-10)) {
    return '自旋偏差超过项目筛查限值，S² 期望 ' + expected + '，允许偏差 ' + Number(limit.toFixed(6))
  }
  return ''
}

function matchesStability(r, s) {
  return s.kind === 'stability' && s.available && s.source.trim() &&
    (s.electronic === r.electronic || s.unstableEnergies?.includes(r.electronic)) &&
    sameGeometry(s, r) && !difference(s, r, {...modelFields,...stateFields}) &&
    key(r.scfMethod) === key(s.scfMethod)
}

function usableStability(r, s) {
  return !runIssue(s) && s.stability === 'stable' &&
    (!r.stabilityId || r.stabilityId === s.id) &&
    (!s.branch || s.branch === r.branch) && (!s.stepId || !r.stepId || s.stepId === r.stepId)
}

function usesStability(r, s) {
  if (r.stabilityId === s.id) return true
  if (!r.active || r.kind !== 'calculation' || !matchesStability(r,s)) return false
  if (s.stability === 'unstable' || s.unstableEnergies?.includes(r.electronic)) return true
  return r.stability !== 'stable' && r.branch !== 'H·' && usableStability(r,s)
}

// An implicit stability match can also disappear. Never silently adopt a
// different check or turn a restart into an approved original calculation.
export function removeRecord(records, id) {
  const target = records.find(r => r.id === id)
  if (!target) throw new Error('找不到这条结果记录')
  const affected = new Set([id])
  const restarts = new Map()
  for (const r of records) {
    if (r.restartOf) {
      if (!restarts.has(r.restartOf)) restarts.set(r.restartOf, [])
      restarts.get(r.restartOf).push(r.id)
    }
    if (usesStability(r,target)) affected.add(r.id)
  }
  for (const parent of affected) {
    for (const child of restarts.get(parent) || []) affected.add(child)
  }
  const remaining = records.filter(r => r !== target).map(r => {
    if (!affected.has(r.id)) return r
    const next = {...r, active:false}
    if (r.stabilityId === id) next.stabilityId = ''
    if (r.restartOf === id) next.restartOf = ''
    delete next.thermoReference
    return next
  })
  return {remaining, affected:affected.size - 1}
}

function assess(record, records) {
  const r = record
  const row = {record, state:'excluded', reason:runIssue(r), absolute:null, stabilityId:null}
  if (row.reason) return row
  const exclude = reason => ({...row, reason})
  const review = reason => ({...row, state:'review', reason})
  if (r.kind === 'stability') {
    if (r.stability !== 'stable') return review('未确认稳定性')
    return {...row,state:'evidence',reason:r.unstableEnergies?.length ?
      '初始波函数不稳定，仅末态稳定，不能用于原电子态的热化学' : '独立稳定性证据'}
  }
  if (!r.branch.trim()) return exclude('尚未确认分支及来源')
  const conflict = historyIssue(r, records)
  if (conflict) return exclude(conflict)
  if (!Number.isFinite(r.enthalpy) || !(r.temperature > 0 && r.pressure > 0)) return exclude('缺少焓、温度或压力')
  if (r.phase !== 'gas') return exclude('气相标准态未确认')
  if (r.steps.some(step => /\b(?:TS|QST[23]|IRC|Scan|Counterpoise|ONIOM|TD|TDA|ReadFC|ModRedundant)\b/i.test(step.route)))
    return exclude('过渡态、受限结构、路径或特殊能量不能作为自由极小值对照')
  if (r.steps.some(step => /\b(?:ReadIsotopes?|Scale\s*=|FreqScale\s*=)/i.test(step.route))) {
    return exclude('无法核验同位素或频率缩放修正')
  }
  if (r.branch === 'H·') {
    if (r.charge !== 0 || r.multiplicity !== 2 || r.geometry.length !== 1 || r.geometry[0][0] !== 1) {
      return exclude('H· 参考必须是中性双重态氢原子')
    }
    if (!/\bFreq\b/i.test(r.route) || r.frequencies.length || r.invalidFrequencies ||
        (r.zpe != null && r.zpe !== 0)) return exclude('H· 应为无振动模式的单原子热化学结果')
  } else {
    if (!r.optimized) return exclude('未确认优化收敛')
    const issue = frequencyIssue(r)
    if (issue) return exclude(issue)
    if (r.imaginary.length > 1 || r.imaginary.some(f => f <= -30))
      return exclude('虚频超过本项目极小值筛查范围，请检查振型并重新优化')
  }
  const spinIssue = spinContaminationIssue(r)
  if (spinIssue) return exclude(spinIssue)
  if ((r.multiplicity > 1 || /^U/i.test(r.scfMethod)) && (!Number.isFinite(r.spinBefore) || !Number.isFinite(r.spinAfter))) {
    return review('缺少自旋证据')
  }
  const checks = records.filter(s => matchesStability(r,s))
  if (checks.some(s => s.unstableEnergies?.includes(r.electronic)))
    return exclude('原电子态的波函数不稳定，需对新波函数重新优化并计算频率')
  if (checks.some(s => s.stability === 'unstable')) return exclude('对应波函数不稳定')
  if (r.stabilityId || (r.stability !== 'stable' && r.branch !== 'H·')) {
    const usable = checks.filter(s => usableStability(r,s))
    if (!usable.length && r.stabilityId) return review('指定的稳定性证据缺失或与结果不匹配')
    if (!usable.length) return review('缺少对应结构、方法和电子能一致的稳定性证据')
    if (usable.length > 1) return review('对应多份稳定性证据，需核对归属')
    row.stabilityId = usable[0].id
  }
  if (!r.review.trim()) {
    const flags = [r.imaginary.length ? '虚频' : '', r.multiplicity > 1 || /^U/i.test(r.scfMethod) ? '自旋' : '', '共同参考与选用理由'].filter(Boolean)
    return review('请复核并记录' + flags.join('、'))
  }
  if (!r.active) return exclude('尚未选用')
  if (records.some(s => s !== r && s.active && s.kind === 'calculation' &&
      (s.branch === r.branch || (r.stepId && s.stepId === r.stepId) || s.id === r.id ||
        s.source.toLowerCase() === r.source.toLowerCase() || (r.digest && s.digest === r.digest)))) {
    return exclude('选用版本、来源或步骤冲突')
  }
  return {...row, state:'eligible', reason:'已核验并选用'}
}

const formula = r => r.geometry.map(a => a[0]).sort((a,b) => a-b).join(',')
function pairIssue(a,b) {
  if (!a || !b) return '需分别选用 A、B 各一份通过核验的记录'
  // 旧项目可人工复核独立历史与已关联的步骤。已有两端身份信息时不允许用备注覆盖冲突。
  if (a.originId && b.originId && a.originId !== b.originId) return '位点的母体不同'
  if (a.site && b.site) {
    if (!a.originId || !b.originId) return '未确认去氢位点的共同母体'
    if (a.site.o === b.site.o) return a.site.h === b.site.h ? '对应同一去氢位点' : '无法区分同一原子上的多个氢'
    if (a.site.h === b.site.h) return '同一个氢的位点归属冲突'
  }
  if (sameGeometry(a,b)) return '结构相同，需核对位点'
  if (formula(a) !== formula(b)) return '位点原子组成不一致'
  return difference(a,b,{...modelFields,...stateFields,...thermalFields,scfMethod:'自旋方法'})
}

// 饱和母体与去氢产物可以使用同一理论方法的 R / U 实现。位点互比仍需相同自旋方法。
function theory(r) {
  const scf = key(r.scfMethod)
  const prefix = r.multiplicity === 1 ? 'R' : 'U'
  return scf.startsWith(prefix) && !scf.startsWith('RO') ? scf.slice(1) : scf
}

function parentIssue(site, parent, hydrogen) {
  const fields = {...modelFields,...thermalFields}
  const reference = {...site,method:theory(site)}
  const issue = difference(reference,{...parent,method:theory(parent)},fields) ||
    difference(reference,{...hydrogen,method:theory(hydrogen)},fields)
  if (issue) return issue
  if (site.originId && parent.stepId !== site.originId) return '母体参考与去氢位点的来源不一致'
  if (parent.site || parent.charge !== site.charge || formula(parent) !== '1,' + formula(site))
    return '母体与去氢分支的原子组成或电荷不符'
  if (Math.abs(parent.multiplicity - site.multiplicity) !== 1)
    return '母体与去氢分支的多重度无法按 H· 解离配对'
  return ''
}

function referenceFor(records, sites) {
  const selected = records.filter(record => record.thermoReference)
  if (selected.length > 1) return {reference:null,referenceReason:'指定了多份参照，请重新选择'}
  if (selected.length) {
    return sites.includes(selected[0]) ? {reference:selected[0],referenceReason:''}
      : {reference:null,referenceReason:'指定的位点参照未通过核验，请重新选择'}
  }
  const reference = records.some(r => r.branch === 'A' && r.kind === 'calculation')
    ? sites.find(site => site.branch === 'A') : sites[0]
  return {reference:reference || null, referenceReason:reference ? '' :
    (sites.length ? 'A 未通过核验，请手动指定参照' : '缺少可用的位点参照')}
}

const kj = hartree => hartree * HARTREE_TO_KJ_MOL
const hasZpe = r => Number.isFinite(r.zpe) && r.zpe >= 0

function siteThermo(site, ctx) {
  const {parent,hydrogen,reference,referenceReason,missing} = ctx
  const absoluteReason = missing || parentIssue(site,parent,hydrogen)
  const relativeReason = referenceReason || (site === reference ? '' : pairIssue(reference,site))
  const result = {
    de:null,d0:null,dh:null,relativeDe:null,relativeD0:null,relativeDh:null,
    absoluteReason,relativeReason,zpeReason:''
  }
  const issues = []
  if (!absoluteReason) {
    const energy = site.electronic + hydrogen.electronic - parent.electronic
    result.de = kj(energy)
    result.dh = kj(site.enthalpy + hydrogen.enthalpy - parent.enthalpy)
    if ([site,hydrogen,parent].every(hasZpe)) {
      result.d0 = kj(energy + site.zpe + hydrogen.zpe - parent.zpe)
    } else issues.push('绝对 D₀ 缺少可靠零点修正')
  }
  if (!relativeReason) {
    const energy = site.electronic - reference.electronic
    result.relativeDe = kj(energy)
    result.relativeDh = kj(site.enthalpy - reference.enthalpy)
    if (hasZpe(site) && hasZpe(reference)) {
      result.relativeD0 = kj(energy + site.zpe - reference.zpe)
    } else issues.push('相对 D₀ 缺少可靠零点修正')
  }
  result.zpeReason = issues.join(' · ')
  return result
}

export function compareRecords(records) {
  const rows = records.map(r => assess(r, records))
  const eligible = rows.filter(row => row.state === 'eligible').map(row => row.record)
  const used = branch => eligible.find(record => record.branch === branch) || null
  const a = used('A'), b = used('B'), parent = used('母体'), hydrogen = used('H·')
  const sites = eligible.filter(r => r !== parent && r !== hydrogen)
  const {reference,referenceReason} = referenceFor(records,sites)
  const missingRoles = [!parent && '母体', !hydrogen && 'H·'].filter(Boolean)
  const missing = missingRoles.length ? '缺少同层级的' + missingRoles.join('和') + '参考' : ''
  const context = {parent,hydrogen,reference,referenceReason,missing}
  for (const row of rows) {
    row.thermo = sites.includes(row.record) ? siteThermo(row.record,context) : null
    row.absolute = row.thermo?.dh ?? null
  }
  // 保持历史 B−A 的含义。单独改变多位点参照不会倒转原有对照的符号。
  const reason = pairIssue(a,b)
  const delta = reason ? null : kj(b.enthalpy - a.enthalpy)
  const problems = new Set(rows.map(row => row.thermo?.absoluteReason).filter(Boolean))
  const absoluteReason = missing || (!sites.length ? '缺少已核验的去氢位点' : [...problems].join(' · '))
  return {delta, reason, rows, absoluteReason, reference, referenceReason, parent, hydrogen}
}

const stateLabels = {eligible:'已核验',excluded:'排除',review:'待复核',evidence:'证据'}
function cell(value) {
  if (value == null) return ''
  if (typeof value === 'number') return String(value)
  const safe = /^[\s\u0000-\u001f]*[=+@-]|^[\t\r\n]/.test(value) ? "'" + value : value
  return '"' + safe.replaceAll('"','""') + '"'
}

export function resultsCSV(records) {
  const {delta,reason,rows,absoluteReason,reference,parent,hydrogen} = compareRecords(records)
  const table = [[
    '记录 ID','作业','分支','步骤 ID','续算自 ID','选用','运行状态','资格','核验或排除原因','复核说明',
    '来源','电子能行','焓行','稳定性证据 ID','稳定性行','方法','基组','色散','相态','温度 K','压力 atm',
    '电荷','多重度','虚频 cm⁻¹','自旋 S² 湮灭前','自旋 S² 湮灭后','稳定性',
    '电子能 Hartree','零点能修正 Hartree','焓 Hartree','自由能 Hartree','绝对解离焓 kJ/mol','绝对值缺项',
    'B−A 对照资格','B−A kJ/mol','对照口径或原因','Hartree 换算 kJ/mol',
    '母体记录 ID','H· 记录 ID','位点参照 ID','位点参照','Dₑ kJ/mol','D₀ kJ/mol','ΔH kJ/mol',
    '相对 Dₑ kJ/mol','相对 D₀ kJ/mol','相对 ΔH kJ/mol','相对值缺项','零点能缺项',
    '零点能修正行','最低频率行','自旋行','温度和压力行','初始不稳定态电子能行','初始波函数不稳定行',
  ]]
  for (const {record:r,state,reason:why,stabilityId,absolute,thermo:t} of rows) {
    const e = r.evidence
    const pair = state === 'eligible' && ['A','B'].includes(r.branch)
    table.push([
      r.id,r.label,r.branch,r.stepId,r.restartOf,r.active ? '是':'否',r.status,stateLabels[state],why,r.review,
      r.source,e.electronic?.line,e.enthalpy?.line,stabilityId,e.stability?.line,r.method,r.basis,r.dispersion,
      r.phase,r.temperature,r.pressure,r.charge,r.multiplicity,r.imaginary.join(' '),r.spinBefore,r.spinAfter,r.stability,
      r.electronic,r.zpe,r.unit === 'Hartree' ? r.enthalpy : null,r.unit === 'Hartree' ? r.freeEnergy : null,
      absolute,t?.absoluteReason ?? absoluteReason,pair ? (delta === null ? '不可比较' : '可比较') : '未参与',
      pair && delta !== null ? Number(delta.toFixed(3)) : null,
      reason || '同一母体与 H· 参考相消，取 B 焓减 A 焓',HARTREE_TO_KJ_MOL,
      parent?.id,hydrogen?.id,reference?.id,reference?.branch,t?.de,t?.d0,t?.dh,
      t?.relativeDe,t?.relativeD0,t?.relativeDh,t?.relativeReason,t?.zpeReason,
      e.zpe?.line,e.minimumFrequency?.line,e.spinBefore?.line,e.temperature?.line,
      e.initialElectronic?.line,e.initialInstability?.line,
    ])
  }
  return '\ufeff' + table.map(row => row.map(cell).join(',')).join('\r\n') + '\r\n'
}
