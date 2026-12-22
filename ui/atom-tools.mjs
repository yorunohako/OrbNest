import { draftGjf, requiresBasis, routeWords, spinIssue } from './gjf.mjs'
import { ELEMENTS, validateMol } from './molecule.mjs'
import { BASES } from './methods.mjs'

// G16 User Reference 3.2, 5.18, 5.34, MM, Pseudo. 只生成内置基组与势，不加载外部文件。
const basisNames = BASES.filter(name => !/^Gen(?:ECP)?$/i.test(name))
const identity = ({ id, element }) => ({ id, element })
const tag = (a, i) => a.element + (i + 1)

// 保存稳定 ID。G16 的中心序号只在生成本次输入时由当前坐标行确定。
function assignments({ mol }, state) {
  validateMol(mol)
  if (!mol.atoms.length) throw new Error('请先导入或绘制结构。')
  const rows = state?.atoms
  if (!Array.isArray(rows) || rows.length !== mol.atoms.length)
    throw new Error('原子分配未覆盖当前结构，请重新分配。')
  const byId = new Map(rows.map(a => [a?.id, a]))
  return mol.atoms.map((a, i) => {
    const row = byId.get(a.id)
    if (row?.element !== a.element) throw new Error(tag(a,i) + ' 的分配缺失或结构已变，请重新分配。')
    return row
  })
}

function checkSpin(atoms, settings, title) {
  if (!Number.isSafeInteger(settings?.charge) || !Number.isSafeInteger(settings?.multiplicity) || settings.multiplicity < 1)
    throw new Error(title + '的电荷须为整数，多重度须为正整数。')
  const issue = spinIssue(atoms, settings)
  if (issue) throw new Error(title + '，' + issue)
}

function keywords({ settings }, task) {
  const { route, method, basis } = settings
  if (typeof route !== 'string' || /[\x00-\x1f\u2028\u2029#%!]|--link1--/i.test(route) || /[\\/:@]/.test(route.replace(/\bIOp\([\d/,+ =-]+\)/gi,'')))
    throw new Error('关键词须为一行，不含方法、路径或额外指令。')
  if (task !== 'amber' && (typeof method !== 'string' || !method || !requiresBasis(method)))
    throw new Error('请先选择需要独立基组的电子结构方法。')
  if (task === 'fragments' && (!basis || /^Gen(?:ECP)?$/i.test(basis)))
    throw new Error('片段校正表单需要一个独立的内置基组。')
  const kept = [], removed = []
  for (const word of routeWords(route)) {
    if (task === 'fragments' && /^(?:SCRF|ONIOM)\b/i.test(word))
      throw new Error('Counterpoise 不支持 SCRF 或 ONIOM，请先核对方法和溶剂。')
    if (/^(?:Counterpoise|Gen(?:ECP)?|Pseudo(?:Potential)?)\b/i.test(word) ||
        task === 'amber' && !/^(?:SP|Opt|Freq|Force|NoSymm(?:etry)?|Symm(?:etry)?|Temperature|Pressure|Scale)\b/i.test(word)) {
      if (!(task === 'amber' && /^Geom=Connectivity$/i.test(word))) removed.push(word)
      continue
    }
    if (/\b(?:QST[23]|ModRedundant|ReadIsotopes|ReadAtoms|ReadRadii|Read|ReadFC|Restart|ChkBasis|NBO(?:6|7)?Read|ExtraBasis|Scan|Fragment|AllCheck|Check|Checkpoint|Bohr|RdFreq|ROA)\b/i.test(word))
      throw new Error('请先移除或在原文核对需要其他输入的关键词 ' + word + '。')
    if (task === 'fragments' && /^(?:Stable|Force|IRC|TD|TDA|NMR|Polar|Prop|Volume|ADMP)\b/i.test(word))
      throw new Error('请将 ' + word + ' 与片段校正分开设置。')
    kept.push(word)
  }
  return { kept, note: removed.length ? '已替换或移除 ' + removed.join('、') + '。' : '' }
}

// 显式笛卡尔输入沿用 GJF 的小数、冻结标记和连接表序列化。
function coordinates(ctx, settings, labels, mol = ctx.mol) {
  const raw = draftGjf(mol, { ...ctx.settings, ...settings }, 'OrbNest')
  const body = raw.trimEnd().split('\n\n').slice(2).join('\n\n').split('\n')
  if (body.length < labels.length + 1 || /Connectivity/i.test(settings.route) && !body.includes(''))
    throw new Error('请核对显式坐标及连接表。')
  labels.forEach((label, i) => { body[i + 1] = label + body[i + 1].slice(mol.atoms[i].element.length) })
  return body
}

function pairedEcp(element, basis) {
  const z = ELEMENTS.indexOf(element)
  if (/^LANL2/i.test(basis) && z >= 11) return basis
  if (basis === 'SHC' && z > 10 || /^CEP-/i.test(basis) && z > 2) return basis
  if (basis === 'SDD' && z > 18 || basis === 'SDDAll' && z > 2) return basis
  if (/^(?:def2|QZVP)/i.test(basis) && z > 36) return 'Def2'
  return ''
}

function supportsElement(element, basis) {
  const z = ELEMENTS.indexOf(element)
  if (/^LANL2/i.test(basis)) return !(basis === 'LANL2DZ' && z === 2) && (z <= 57 || z >= 72 && z <= 83)
  if (/^(?:def2|QZVP)/i.test(basis)) return z <= 57 || z >= 72 && z <= 86
  if (/^SDD/i.test(basis)) return z <= 103 && z !== 87 && z !== 88
  if (/^CEP-/i.test(basis)) return z <= 86
  if (basis === 'SHC') return z <= 17
  if (basis === 'MTSmall') return z <= 18
  if (/^UGBS/i.test(basis)) return z <= 103
  if (/^(?:STO-3G|3-21G)/i.test(basis)) return z <= 54
  if (/^4-31G/i.test(basis) || basis === 'D95V') return z <= 10
  if (basis === 'D95') return z <= 17 && z !== 11 && z !== 12
  if (/^EPR-/i.test(basis)) return z === 1 || z >= 5 && z <= 9
  if (/cc-pV6Z/i.test(basis)) return z === 1 || z >= 5 && z <= (/^aug/i.test(basis) ? 8 : 10)
  if (/cc-pV/i.test(basis)) return z <= 18 && !(z === 12 && /^aug-cc-pV5Z/i.test(basis)) ||
    z >= (/^aug/i.test(basis) ? 21 : 20) && z <= 36
  return z <= 36
}

function initBasis({ mol, settings }) {
  const basis = basisNames.find(name => name.toLowerCase() === String(settings.basis).toLowerCase()) || ''
  return { atoms: mol.atoms.map(a => ({ ...identity(a), basis, ecp: pairedEcp(a.element, basis) })) }
}

function buildBasis(ctx, state) {
  const rows = assignments(ctx, state)
  const { kept, note } = keywords(ctx, 'basis')
  const types = new Map()
  rows.forEach(({element, basis, ecp}, i) => {
    if (!basisNames.includes(basis)) throw new Error(tag(rows[i],i) + ' 尚未分配有效的内置基组。')
    if (!supportsElement(element,basis)) throw new Error(basis + ' 不覆盖 ' + element + '，请重新选基组。')
    if (ecp !== pairedEcp(element, basis)) throw new Error(tag(rows[i],i) + ' 的赝势与基组不匹配，请核对。')
    if (!types.has(element)) types.set(element, [])
    types.get(element).push(i)
  })
  const tail = []
  // 同一元素有不同分配时，整组改用行号。重复列出一个中心会叠加基函数。
  for (const field of ['basis','ecp']) {
    const groups = new Map()
    function append(value, center) {
      if (!value) return
      if (!groups.has(value)) groups.set(value, [])
      groups.get(value).push(center)
    }
    for (const [element, indices] of types) {
      const value = rows[indices[0]][field]
      if (indices.every(i => rows[i][field] === value)) append(value,element)
      else for (const i of indices) append(rows[i][field],i+1)
    }
    if (field === 'ecp' && groups.size) tail.push('')
    for (const [value, centers] of groups) {
      for (let start = 0; start < centers.length; start += 10) {
        tail.push(centers.slice(start,start+10).join(' ') + ' 0', value)
        if (field === 'basis') tail.push('****')
      }
    }
  }
  return { settings: { route:kept.join(' '), basis:rows.some(a => a.ecp) ? 'GenECP' : 'Gen' }, tail, note }
}

function initFragments({ mol, ids = [], settings }) {
  const selected = new Set(ids)
  const count = Number(String(settings.route).match(/\bcounterpoise\s*=\s*(\d+)/i)?.[1])
  const n = count >= 2 && count <= mol.atoms.length ? count : 2
  const atoms = mol.atoms.map(a => ({ ...identity(a),
    fragment: a.fragment ?? (selected.has(a.id) ? 1 : selected.size && n === 2 ? 2 : 0) }))
  return { atoms, fragments: Array.from({length:n}, () => ({ charge:0, multiplicity:1 })) }
}

function buildFragments(ctx, state) {
  const rows = assignments(ctx,state)
  const { kept, note } = keywords(ctx, 'fragments')
  const { fragments } = state
  if (!Array.isArray(fragments) || fragments.length < 2 || fragments.length > rows.length)
    throw new Error('片段数至少为 2，不能超过原子数。')
  const groups = fragments.map(() => [])
  rows.forEach((a,i) => {
    if (!Number.isInteger(a.fragment) || !groups[a.fragment-1]) throw new Error(tag(a,i) + ' 尚未分配片段。')
    groups[a.fragment-1].push(a)
  })
  checkSpin(rows,ctx.settings,'总体系')
  const pairs = [ctx.settings.charge,ctx.settings.multiplicity]
  let charge = 0
  fragments.forEach((pair, i) => {
    const name = '片段 ' + (i + 1)
    if (!groups[i].length) throw new Error(name + ' 没有原子。')
    checkSpin(groups[i],pair,name)
    charge += pair.charge
    pairs.push(pair.charge,pair.multiplicity)
  })
  if (charge !== ctx.settings.charge) throw new Error('片段电荷合计 ' + charge + '，与总电荷 ' + ctx.settings.charge + ' 不符。')
  const settings = { route:[...kept,'Counterpoise=' + groups.length].join(' ') }
  const body = coordinates(ctx,settings,rows.map(a => a.element + '(Fragment=' + a.fragment + ')'))
  body[0] = pairs.join(' ')
  const membership = new Map(rows.map(a => [a.id,a.fragment]))
  const split = ctx.mol.bonds.some(b => membership.get(b.a) !== membership.get(b.b))
  return { settings, body, note: note + (split ? '有化学键跨越片段，请核对划分。' : '') }
}

function bondList(mol) {
  return JSON.stringify(mol.bonds.map(({a,b,order}) => [...[a,b].sort(),order]))
}

function initAmber({ mol }) {
  return { atoms:mol.atoms.map(a => ({ ...identity(a), type:a.mmType ?? '', charge:a.partialCharge ?? '' })), confirmed:'' }
}

function buildAmber(ctx, state) {
  const rows = assignments(ctx,state)
  const { kept, note } = keywords(ctx,'amber')
  const { mol } = ctx
  if (mol.connectivityUnresolved || mol.bondsInferred && state.confirmed !== bondList(mol))
    throw new Error('AMBER 需要核对连接表和键级，请确认结构。')
  checkSpin(rows,ctx.settings,'总体系')
  let total = 0
  const labels = rows.map((a,i) => {
    if (typeof a.type !== 'string' || !/^[a-z][a-z0-9*]?$/i.test(a.type))
      throw new Error(tag(a,i) + ' 请填写 AMBER 原子类型，例如 CT、HC 或 N3。')
    if (typeof a.charge !== 'number' && (typeof a.charge !== 'string' || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(a.charge)))
      throw new Error(tag(a,i) + ' 请填写部分电荷。')
    const q = Number(a.charge)
    if (!Number.isFinite(q) || Math.abs(q) > ELEMENTS.indexOf(a.element) || /e/i.test(String(q)))
      throw new Error(tag(a,i) + ' 的部分电荷超出范围，请使用十进制小数。')
    total += q
    return a.element + '-' + a.type + '-' + q
  })
  if (Math.abs(total - ctx.settings.charge) > 1e-4 + 1e-12)
    throw new Error('部分电荷合计 ' + total.toFixed(6) + '，与总电荷 ' + ctx.settings.charge + ' 不符。')
  const settings = { method:'AMBER', basis:'', route:[...kept,'Geom=Connectivity'].join(' ') }
  const body = coordinates(ctx,settings,labels,{ ...mol, bondsInferred:false })
  return { settings, body, note:note + '请核对 AMBER 内置参数能否覆盖所填类型及成键。' }
}

// 项目中的内容只作为文本或表单值，不插入 HTML。
function node(tag, ...children) {
  const el = document.createElement(tag)
  el.append(...children)
  return el
}
function block(kind, ...children) {
  const el = node('div', ...children)
  el.className = 'spec-' + kind
  return el
}
function action(label, fn) {
  const b = node('button',label)
  b.type = 'button'
  b.onclick = fn
  return b
}
function select(label, values, current, update) {
  const field = node('select')
  field.setAttribute('aria-label',label)
  for (const [value, text] of values) field.add(new Option(text, value))
  field.value = current
  field.onchange = () => update(field.value)
  return field
}
function input(label, value, update, type = 'text') {
  const field = node('input')
  field.type = type
  field.setAttribute('aria-label',label)
  field.value = value
  field.oninput = () => update(type === 'number' && field.value !== '' ? field.valueAsNumber : field.value)
  return field
}
function table(headers) {
  const t = node('table')
  t.createTHead().insertRow().append(...headers.map(h => node('th',h)))
  t.createTBody()
  return t
}
function row(table,...cols) {
  table.tBodies[0].insertRow().append(...cols.map(c => node('td', c)))
}

function mountBasis(el, ctx, state, changed) {
  const rows = assignments(ctx,state)
  const selected = new Set(ctx.ids)
  const types = [...new Set(rows.map(a => a.element))]
  const options = basisNames.map(name => [name,name])
  let focus = 0
  function controls(label, items) {
    const first = items[0]
    const mixed = items.some(a => a.basis !== first.basis)
    const matches = [...new Set(items.map(a => a.ecp || '无'))]
    const basis = select(label + ' 基组',[['',mixed ? '多种基组' : '请选择'],...options],
      mixed ? '' : first.basis, value => {
        for (const item of items) {
          item.basis = value
          item.ecp = pairedEcp(item.element,value)
        }
        render()
        changed()
      })
    return [basis, matches.join('、')]
  }
  function render() {
    const elements = table(['元素','基组','配套赝势'])
    for (const symbol of types) {
      const items = rows.filter(a => a.element === symbol)
      row(elements,symbol + ' × ' + items.length,...controls(symbol, items))
    }
    const picked = rows.filter(a => selected.has(a.id))
    const name = '选区 · ' + picked.length
    if (picked.length) row(elements,name,...controls('选区',picked))
    const atom = table(['原子','单独指定基组','配套赝势'])
    const index = select('选择原子',rows.map((a,i) => [i,tag(a,i)]),focus, value => {
      focus = Number(value)
      render()
    })
    row(atom,index,...controls(tag(rows[focus],focus),[rows[focus]]))
    el.replaceChildren(block('group',elements,block('hint','更改元素行会覆盖该元素的单独分配。配套赝势随基组和元素自动选择。')),
      block('group',atom,block('hint','同种元素使用不同基组时，按坐标行号输出。含赝势时自动使用 GenECP。')))
  }
  render()
}

function mountFragments(el,ctx,state,changed) {
  const rows = assignments(ctx,state)
  const selected = new Set(ctx.ids)
  const fragments = state.fragments
  if (!Array.isArray(fragments) || fragments.length < 2 || fragments.length > Math.max(2,rows.length) ||
      fragments.some(f => !f || typeof f !== 'object')) throw new Error('请重新设置片段。')
  function render() {
    const pairs = table(['片段','电荷','多重度'])
    const options = [[0,'未分配'],...fragments.map((_,i) => [i+1,'片段 ' + (i+1)])]
    fragments.forEach((pair,i) => {
      const name = '片段 ' + (i+1)
      row(pairs,String(i+1),
        input(name + ' 电荷',pair.charge,v => { pair.charge = v; changed() },'number'),
        input(name + ' 多重度',pair.multiplicity,v => { pair.multiplicity = v; changed() },'number'))
    })
    const add = action('添加片段',() => {
      fragments.push({charge:0,multiplicity:1})
      render()
      changed()
    })
    const remove = action('移除末段',() => {
      fragments.pop()
      for (const a of rows) if (a.fragment > fragments.length) a.fragment = 0
      render()
      changed()
    })
    add.disabled = fragments.length >= rows.length
    remove.disabled = fragments.length === 2
    const list = table(['原子','所属片段'])
    rows.forEach((a,i) => row(list,tag(a,i),select(tag(a,i) + ' 所属片段', options, a.fragment,
      v => { a.fragment = Number(v); changed() })))
    const group = block('group')
    if (selected.size) group.append(block('row','将选区分配到',select('选区所属片段',
      [['','请选择'],...options], '', v => {
        if (!v) return
        for (const a of rows) if (selected.has(a.id)) a.fragment = Number(v)
        render()
        changed()
      })))
    group.append(list)
    el.replaceChildren(block('group',block('row',add,remove),pairs,
      block('hint','总电荷 ' + ctx.settings.charge + '，总多重度 ' + ctx.settings.multiplicity + '。请为每个原子指定一个片段。')),group)
  }
  render()
}

function mountAmber(el,ctx,state,changed) {
  const rows = assignments(ctx,state)
  const { mol } = ctx
  const atoms = table(['原子','AMBER 类型','部分电荷 / e'])
  const names = new Map()
  rows.forEach((a,i) => {
    const label = tag(a,i)
    names.set(a.id,label)
    row(atoms,label,input(label + ' AMBER 类型',a.type,v => { a.type = v; changed() }),
      input(label + ' 部分电荷',a.charge,v => { a.charge = v; changed() }))
  })
  const bonds = mol.bonds.map(({a,b,order}) => names.get(a) + '–' + names.get(b) + ' (' + order + ')')
  const group = block('group',node('strong','连接表 · ' + bonds.length + ' 条键'),
    block('hint',bonds.join('、') || '当前没有化学键。请核对是否为独立粒子。'))
  if (mol.bondsInferred && !mol.connectivityUnresolved) {
    const fingerprint = bondList(mol)
    const box = node('input')
    box.type = 'checkbox'
    box.checked = state.confirmed === fingerprint
    box.onchange = () => { state.confirmed = box.checked ? fingerprint : ''; changed() }
    group.append(node('label',box,' 我已核对由距离推断的化学键和键级'))
  }
  el.replaceChildren(group,block('group',
    block('hint','请按化学环境填写类型和部分电荷，零电荷填 0。电荷合计应为 ' + ctx.settings.charge + '，容差 0.0001 e。'),
    atoms))
}

export const tools = [
  { id:'basis', label:'混合基组与赝势', init:initBasis, mount:mountBasis, build:buildBasis },
  { id:'fragments', label:'片段校正', init:initFragments, mount:mountFragments, build:buildFragments },
  { id:'amber', label:'AMBER 力场', init:initAmber, mount:mountAmber, build:buildAmber },
]
