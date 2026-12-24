import { atomLabels, validateMol } from './molecule.mjs'
import { spinIssue } from './gjf.mjs'

// 与草图编辑共享同一组中性价态与近似共价半径（Å）。不反推电荷或自旋。
const valence = { H:1, B:3, C:4, N:3, O:2, F:1, Si:4, P:3, S:2, Cl:1, Br:1, I:1 }
export const radius = Object.freeze({ H:.31, B:.84, C:.76, N:.71, O:.66, F:.57, Si:1.11, P:1.07, S:1.05, Cl:1.02, As:1.19, Se:1.20, Br:1.20, I:1.39 })

export function graph(mol) {
  const atoms = new Map(mol.atoms.map(a => [a.id, a]))
  const links = new Map(mol.atoms.map(a => [a, []]))
  for (const bond of mol.bonds) {
    const a = atoms.get(bond.a), b = atoms.get(bond.b)
    links.get(a).push({ atom: b, order: bond.order })
    links.get(b).push({ atom: a, order: bond.order })
  }
  return links
}

export function openValence(atom,neighbors) {
  // V2000 芳香键编码为 4。在简单芳环中一对芳香键合占三个价键。
  const used = neighbors.reduce((n,v) => n + (v.order === 4 ? 1.5 : v.order),0)
  const count = valence[atom.element] - used
  if (!Number.isInteger(count) || count < 0 || atom.charge || atom.formalCharge || atom.radical)
    throw new Error(atom.element + ' 的中性价态不明确，请核对元素与键级或手动成键。')
  return count
}

const warning = (message,ids = []) => ({level:'warning',message,ids})
const error = (message,ids = []) => ({level:'error',message,ids})
const validState = settings => Number.isSafeInteger(settings?.charge) &&
  Number.isSafeInteger(settings?.multiplicity) && settings.multiplicity > 0

function manualReview({mol,settings}) {
  const issues = []
  if (mol.connectivityUnresolved) issues.push(error('原文连接表未解析，请先核对成键关系。'))
  else if (mol.bondsInferred) issues.push(warning('键由坐标推断，键级未确认。请核对连接表，或导入含明确键级的结构。'))
  if (!validState(settings)) issues.push(error('请在计算任务中填写整数电荷和正整数多重度。'))
  else if (settings.charge !== 0 || settings.multiplicity !== 1)
    issues.push(warning('电荷为 ' + settings.charge + '，多重度为 ' + settings.multiplicity + '。请手动核对电子态与成键。'))
  const charged = mol.atoms.filter(a => a.charge || a.formalCharge)
  if (charged.length) {
    const sum = charged.reduce((s,a) => s + (a.formalCharge ?? 0),0)
    const message = validState(settings) && charged.some(a => a.formalCharge) && sum !== settings.charge
      ? '形式电荷标记合计 ' + sum + '，与步骤总电荷 ' + settings.charge + ' 不同，请复核。'
      : '存在原子电荷标记，请手动核对价态。'
    issues.push(warning(message,charged.map(a => a.id)))
  }
  const radicals = mol.atoms.filter(a => a.radical)
  if (radicals.length) issues.push(warning('存在自由基标记，请核对自旋多重度与成键。',radicals.map(a => a.id)))
  const other = mol.atoms.filter(a => !valence[a.element])
  if (other.length) {
    const elements = [...new Set(other.map(a => a.element))].join('、')
    issues.push(warning(elements + ' 不在常见中性价态范围内，请手动核对配位和成键。',other.map(a => a.id)))
  }
  return issues
}

// 只报明显碰撞。常见元素使用共价半径之和的 60%，未知半径沿用画笔的 0.5 Å 界线。
// 不将距离推断的近邻（尤其是配位接触）直接判为重叠。
const separation = (a,b) => Math.hypot(a.x-b.x,a.y-b.y,a.z-b.z)
function overlapGrid() {
  // 格宽覆盖最大的判定距离。
  const reach = 1.2 * Math.max(...Object.values(radius))
  const cells = new Map()
  const adjacent = k => Number.isSafeInteger(k) ? [k-1,k,k+1] : [k]
  const cell = a => [Math.floor(a.x/reach),Math.floor(a.y/reach),Math.floor(a.z/reach)]
  function insert(a) {
    const key = cell(a).join(',')
    if (!cells.has(key)) cells.set(key,[])
    cells.get(key).push(a)
  }
  function* near(b) {
    const [x,y,z] = cell(b)
    const row = adjacent(y), column = adjacent(z)
    for (const i of adjacent(x)) for (const j of row) for (const k of column) {
      const nearby = cells.get(i + ',' + j + ',' + k)
      if (!nearby) continue
      for (const a of nearby) {
        const limit = Math.max(.5,.6 * (radius[a.element] + radius[b.element] || 0))
        const distance = separation(a,b)
        if (distance < limit) yield {a,b,distance,limit}
      }
    }
  }
  return {insert,near}
}

function* overlaps(atoms) {
  const grid = overlapGrid()
  for (const b of atoms) {
    for (const {a,distance} of grid.near(b))
      yield error('原子疑似重叠，间距仅 ' + distance.toFixed(3) + ' Å。请核对坐标。',[a.id,b.id])
    grid.insert(b)
  }
}

// 手柄只平移单原子或刚性移动整条支链。只检查移动组与静止组之间的新接触，
// 按下时已有的近邻即使曾分开再靠近，也不算本次新增。
export function dragOverlaps(before,after,moving) {
  const ids = new Set(moving), grid = overlapGrid(), initial = new Map()
  for (const atom of before.atoms) {
    if (ids.has(atom.id)) initial.set(atom.id,atom)
    else grid.insert(atom)
  }
  const pairs = []
  for (const b of after.atoms) {
    if (!ids.has(b.id)) continue
    for (const {a,distance,limit} of grid.near(b)) {
      if (separation(a,initial.get(b.id)) < limit) continue
      pairs.push({ids:[a.id,b.id],distance})
      if (pairs.length >= 100) return pairs
    }
  }
  return pairs
}

function* valenceIssues(mol,showVacancies) {
  for (const [atom,neighbors] of graph(mol)) {
    if (atom.element === 'H') {
      if (neighbors.length !== 1 || neighbors[0].order !== 1)
        yield warning('氢的归属或键级不明确，请手动核对。',[atom.id])
      continue
    }
    try {
      const count = openValence(atom,neighbors)
      if (showVacancies && count)
        yield warning('按常见中性价态还差 ' + count + ' 个单键，请核对键级或补氢。',[atom.id])
    } catch (e) {
      yield warning(e.message,[atom.id])
    }
  }
}

export function checkStructure(step) {
  const {mol,settings} = step
  try { validateMol(mol) } catch (e) { return [error(e.message)] }
  if (!mol.atoms.length) return [warning('当前步骤没有显式坐标，请先放置或导入结构。')]
  const issues = manualReview(step)
  if (!issues.length) for (const p of valenceIssues(mol,true)) issues.push(p)
  if (validState(settings)) {
    const message = spinIssue(mol.atoms,settings)
    if (message) issues.push(error(message))
  }
  let count = 0
  for (const pair of overlaps(mol.atoms)) {
    if (++count > 100) {
      issues.push(warning('仅列出前 100 对重叠原子，请核对坐标单位后再检查。'))
      break
    }
    issues.push(pair)
  }
  return issues.sort((a,b) => Number(b.level === 'error') - Number(a.level === 'error'))
}

const lockConflict = '操作会移动、替换或删除锁定原子。请先解锁或调整选区。'

// 按身份核对最终候选结构。几何支链、取代端氢和画笔操作都可能影响选区外的原子。
export function assertLocks(before,after,locks = []) {
  const fixed = new Set(locks)
  if (!fixed.size) return
  const original = new Map(before.atoms.filter(a => fixed.has(a.id)).map(a => [a.id,a]))
  for (const atom of after.atoms) {
    if (!fixed.has(atom.id)) continue
    const ref = original.get(atom.id)
    if (!ref || ref.element !== atom.element || ref.x !== atom.x || ref.y !== atom.y || ref.z !== atom.z)
      throw new Error(lockConflict)
    fixed.delete(atom.id)
  }
  if (fixed.size) throw new Error(lockConflict)
}

export function guardEdit({mol,settings},op,locks = []) {
  const fixed = new Set(locks)
  if (fixed.size) {
    if (op.type === 'clear') throw new Error(lockConflict)
    const ids = op.ids?.length ? op.ids : mol.atoms.map(a => a.id)
    if (['translate','rotate','position','replace','delete'].includes(op.type) && ids.some(id => fixed.has(id)))
      throw new Error(lockConflict)
    if (op.type === 'tidy' && ids.every(id => fixed.has(id)))
      throw new Error('选区内的原子均已锁定，请先解锁或调整选区。')
  }
  if (op.type !== 'addHydrogens') return
  // 缺氢草图的电子奇偶性可能在补氢后改变，只按显式电子态和明确键级决定是否可补氢。
  const issue = manualReview({mol,settings})[0] ?? valenceIssues(mol,false).next().value ?? overlaps(mol.atoms).next().value
  if (issue) throw new Error('无法按中性价态自动补氢。' + issue.message)
}

function node(tag,text = '',css = '') {
  const el = document.createElement(tag)
  el.textContent = text
  if (css) el.style.cssText = css
  return el
}

export function openChecks(step,selectAtoms,notify,originMol) {
  const issues = checkStructure(step)
  const {mol,settings} = step
  const labels = atomLabels(mol,originMol)
  const dialog = node('dialog','','width:520px;background:#fcfcfbee;backdrop-filter:blur(24px)')
  dialog.className = 'structure-check'
  dialog.setAttribute('aria-label','结构检查')
  const state = validState(settings) ? '电荷 ' + settings.charge + ' · 多重度 ' + settings.multiplicity : '电子态待确认'
  dialog.append(node('h2','结构检查','margin-bottom:4px'),
    node('p',mol.atoms.length + ' 个原子 · ' + mol.bonds.length + ' 条键 · ' + state))
  const list = node('div','','margin:16px 0;max-height:40vh;overflow:auto;padding:0 12px;border:1px solid var(--line);border-radius:14px;background:white')
  const more = node('button','显示更多','width:100%;font-size:13px')
  let cursor = 0
  function showPage() {
    for (const {level,ids,message} of issues.slice(cursor,cursor + 40)) {
      const row = node('div','','display:flex;align-items:center;gap:12px;padding:12px 2px;' +
        (cursor++ ? 'border-top:1px solid var(--line)' : ''))
      const summary = node('div','','flex:1;min-width:0')
      const heading = level === 'error' ? '异常' : '请复核'
      const names = ids.slice(0,4).map(id => labels.get(id)).join('、') + (ids.length > 4 ? ' 等 ' + ids.length + ' 个原子' : '')
      summary.append(node('strong',heading + (names ? ' · ' + names : ''),
        'font-size:13px;color:' + (level === 'error' ? '#a32c26' : 'var(--ink)')),node('p',message,'margin-top:3px'))
      row.append(summary)
      if (ids.length) {
        const pick = node('button','定位')
        pick.className = 'outline'
        pick.setAttribute('aria-label','定位 ' + names)
        pick.onclick = () => {
          dialog.close()
          try { selectAtoms(ids) } catch (e) { notify(e.message) }
        }
        row.append(pick)
      }
      list.append(row)
    }
    more.hidden = cursor >= issues.length
  }
  more.onclick = showPage
  showPage()
  if (!issues.length) list.append(node('p','未发现明显重叠、常见价态或电子数冲突。','padding:14px 2px;color:var(--ink)'))
  const scope = node('p','自动补氢仅适用于键级明确的常见中性单重态结构。选中重原子时只补选区，清空选区后补全分子。电荷和多重度保持不变。')
  const foot = node('div')
  foot.className = 'dialog-foot'
  const done = node('button','完成')
  done.className = 'primary'
  done.autofocus = true
  done.onclick = () => dialog.close()
  foot.append(done)
  dialog.append(list,more,scope,foot)
  dialog.onclose = () => dialog.remove()
  document.body.append(dialog)
  dialog.showModal()
  return dialog
}
