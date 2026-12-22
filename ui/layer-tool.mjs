import { draftGjf, ONIOM_HIGH, ONIOM_BASES, ONIOM_LOW, routeWords, spinIssue } from './gjf.mjs'
import { validateMol } from './molecule.mjs'

// G16 User Reference §5.57.1–2；随附 test0838、test1009。限两层 QM:半经验。
const elements = new Set('H C N O F Si P S Cl Br'.split(' '))
const label = (atom,i) => atom.element + (i + 1)
const match = (list, value) => list.find(v => v.toLowerCase() === String(value).toLowerCase()) || ''

function init({ mol, settings, ids = [] }) {
  const selected = new Set(ids)
  const method = String(settings.method).match(/^ONIOM\(([^/]+)\/([^:]+):([^:]+)\)$/i)
  const imported = mol.atoms.some(a => a.layer !== undefined)
  return {
    high:match(ONIOM_HIGH,method?.[1] ?? settings.method),
    basis:match(ONIOM_BASES,method?.[2] ?? settings.basis),
    low:match(ONIOM_LOW,method?.[3] ?? 'PM6'),
    modelCharge:imported ? mol.modelCharge ?? '' : 0,
    modelMultiplicity:imported ? mol.modelMultiplicity ?? '' : 1,
    confirmed:'',
    atoms:mol.atoms.map(({id,element,layer}) => ({ id, element,
      layer:imported ? layer : selected.has(id) ? 'H' : 'L' }))
  }
}

function ordered(mol,state) {
  validateMol(mol)
  if (!Array.isArray(state?.atoms) || state.atoms.length !== mol.atoms.length)
    throw new Error('分层未覆盖当前结构，请重新指定。')
  const byId = new Map(state.atoms.map(a => [a?.id,a]))
  return mol.atoms.map((a,i) => {
    const item = byId.get(a.id)
    if (item?.element !== a.element || !['H','L'].includes(item.layer))
      throw new Error(label(a,i) + ' 的分层缺失或结构已变，请重新指定。')
    return item
  })
}

function boundaries(mol,rows) {
  if (mol.connectivityUnresolved) throw new Error('无法读取连接表，请先核对原文与结构。')
  if (!rows.some(a => a.layer === 'H') || !rows.some(a => a.layer === 'L'))
    throw new Error('请为高层和低层分别指定至少一个原子。')
  const index = new Map(rows.map((a,i) => [a.id,i]))
  const links = new Map()
  for (const {a,b,order} of mol.bonds) {
    const i = index.get(a), j = index.get(b)
    if (order > 3) throw new Error('请先明确芳香键的键级，再划分层。')
    if (rows[i].layer === rows[j].layer) continue
    const [low,high] = rows[i].layer === 'L' ? [i,j] : [j,i]
    const edge = label(rows[low],low) + '–' + label(rows[high],high)
    if (order !== 1 || rows[i].element !== 'C' || rows[j].element !== 'C')
      throw new Error(edge + ' 跨层。本表单仅支持在碳碳单键上添加链接氢。')
    if (links.has(low)) throw new Error(label(rows[low],low) + ' 连接多个高层原子，请调整分层。')
    links.set(low,high)
  }
  return links
}

function checkPair(charge, multiplicity, name) {
  if (!Number.isInteger(charge) || charge < -2147483648 || charge > 2147483647 ||
      !Number.isInteger(multiplicity) || multiplicity < 1 || multiplicity > 2147483647)
    throw new Error(name + '的电荷须为整数，多重度须为正整数。')
}

function routeFor(route) {
  if (typeof route !== 'string' || /[\x00-\x1f\u2028\u2029#%!@\\/:]|--link1--/i.test(route))
    throw new Error('ONIOM 关键词不能包含路径、换行或其他指令。')
  const words = routeWords(route).map(w => w.replaceAll(' ',''))
  const extra = [], tasks = [], keys = new Set()
  for (const word of words) {
    if (/^(SP|Opt|Freq)$/i.test(word)) { tasks.push(word.toLowerCase()); continue }
    if (/^Geom(?:etry)?=Connectivity$/i.test(word)) continue
    const scf = word.match(/^SCF=(?:\(([^()]+)\)|([^(),]+))$/i)
    const grid = word.match(/^Int(?:egral)?=(?:\(([^()]+)\)|([^()]+))$/i)
    const allowed = /^NoSymm(?:etry)?$/i.test(word) ||
      scf && (scf[1] ?? scf[2]).split(',').every(v => /^(?:Tight|XQC|QC)$/i.test(v) ||
        /^MaxCycle=[1-9]\d*$/i.test(v) && Number(v.split('=')[1]) <= 4294967295) ||
      grid && /^(?:Grid=)?(?:FineGrid|UltraFine|SuperFineGrid)$/i.test(grid[1] ?? grid[2])
    if (!allowed) throw new Error('两层 ONIOM 表单不支持 ' + word + '，请在本步关键词中核对。')
    const key = scf ? 'SCF' : grid ? 'Int' : 'NoSymm'
    if (keys.has(key)) throw new Error('ONIOM 关键词重复，请核对 ' + key + '。')
    keys.add(key)
    extra.push(word)
  }
  if (new Set(tasks).size !== tasks.length || tasks.includes('sp') && tasks.length > 1)
    throw new Error('请使用单点能、优化、频率或优化与频率组合。')
  const task = ['opt','freq'].filter(t => tasks.includes(t)).map(t => t === 'opt' ? 'Opt' : 'Freq')
  return [...(task.length ? task : ['SP']), ...extra, 'Geom=Connectivity'].join(' ')
}

const bondKey = mol => JSON.stringify(mol.bonds.map(({a,b,order}) => [...[a,b].sort(),order]))

function build(ctx,state) {
  const {mol} = ctx
  const rows = ordered(mol,state)
  const {high, basis, low, modelCharge, modelMultiplicity} = state
  if (!ONIOM_HIGH.includes(high) || !ONIOM_BASES.includes(basis) || !ONIOM_LOW.includes(low))
    throw new Error('请从列表选择高层方法、基组和低层半经验方法。')
  const unsupported = rows.find(a => !elements.has(a.element))
  if (unsupported) throw new Error('本表单未核实 ' + unsupported.element + ' 的两层参数。')
  const links = boundaries(mol,rows)
  if (mol.bondsInferred && state.confirmed !== bondKey(mol))
    throw new Error('分层依赖化学键，请先核对推断的连接表及键级。')
  checkPair(ctx.settings.charge,ctx.settings.multiplicity,'真实体系')
  const issue = spinIssue(rows,ctx.settings)
  if (issue) throw new Error('真实体系，' + issue)
  // 模型体系电子数由 draftGjf 的 checkLayers 按链接氢数校验。
  const highCount = rows.filter(a => a.layer === 'H').length
  checkPair(modelCharge,modelMultiplicity,'模型体系')
  const settings = { method:`ONIOM(${high}/${basis}:${low})`, basis:'', route:routeFor(ctx.settings.route) }
  const atoms = mol.atoms.map((a,i) => {
    const atom = {...a,layer:rows[i].layer,freeze:a.freeze ?? 0}
    delete atom.linkedTo
    if (links.has(i)) atom.linkedTo = links.get(i) + 1
    return atom
  })
  const raw = draftGjf({...mol,atoms,bondsInferred:false},
    {...ctx.settings,...settings,modelCharge,modelMultiplicity},'OrbNest')
  const body = raw.trimEnd().split('\n\n').slice(2).join('\n\n').split('\n')
  return { settings, body, note:`高层 ${highCount} 个原子，模型另含 ${links.size} 个链接氢。模型的两次计算共用电荷和多重度。` }
}

function node(name,...children) {
  const el = document.createElement(name)
  el.append(...children)
  return el
}
function block(kind,...contents) {
  const el = node('div',...contents)
  el.className = 'spec-' + kind
  return el
}
function select(name,options,value,set) {
  const el = node('select')
  el.setAttribute('aria-label',name)
  if (!value) el.add(new Option('请选择',''))
  for (const option of options) el.add(new Option(option,option))
  el.value = value
  el.onchange = () => set(el.value)
  return el
}
function mount(el,ctx,state,changed) {
  const {mol} = ctx
  const rows = ordered(mol,state)
  const picked = new Set(ctx.ids)
  const method = (name,key,list) => node('label',name,select(name,list,state[key],v => {state[key]=v;changed()}))
  function integer(name,key) {
    const input = node('input')
    input.type = 'number'
    input.value = state[key]
    input.oninput = () => { state[key] = input.value === '' ? '' : input.valueAsNumber; changed() }
    return node('label',name,input)
  }
  const fields = block('grid',method('高层方法','high',ONIOM_HIGH),method('高层基组','basis',ONIOM_BASES),
    method('低层半经验方法','low',ONIOM_LOW))
  const charge = block('group',block('hint','真实体系沿用本步电荷 ' + ctx.settings.charge + '，多重度 ' + ctx.settings.multiplicity + '。'),
    block('grid',integer('模型电荷','modelCharge'),integer('模型多重度','modelMultiplicity')))
  if (mol.atoms.some(a => a.layer !== undefined) && (state.modelCharge === '' || state.modelMultiplicity === ''))
    charge.append(block('hint','导入结构缺少模型电荷或多重度，请按原文手动填写。'))
  const info = block('hint')
  const table = node('table')
  table.createTHead().insertRow().append(...['原子','层','链接氢锚点'].map(t => node('th',t)))
  const tbody = table.createTBody()
  const inputs = [], anchors = []
  function refresh() {
    inputs.forEach((input,i) => {input.value = rows[i].layer;anchors[i].textContent = '—'})
    try {
      const links = boundaries(mol,rows)
      for (const [i,j] of links) anchors[i].textContent = label(rows[j],j)
      info.textContent = links.size ? '将用 ' + links.size + ' 个氢封端。请核对跨层碳碳单键和高层锚点。' : '没有跨层键，无需链接原子。'
    } catch (e) { info.textContent = e.message }
  }
  const actions = block('row')
  if (picked.size) for (const layer of ['H','L']) {
    const button = node('button','选区设为' + (layer === 'H' ? '高层' : '低层'))
    button.type = 'button'
    button.onclick = () => {
      for (const row of rows) if (picked.has(row.id)) row.layer = layer
      refresh()
      changed()
    }
    actions.append(button)
  }
  rows.forEach((a,i) => {
    const name = label(a,i)
    const input = select(name + ' 所属层',['H','L'],a.layer,v => {a.layer = v;refresh();changed()})
    inputs.push(input)
    const anchor = node('td')
    anchors.push(anchor)
    tbody.insertRow().append(node('td',name),node('td',input),anchor)
  })
  const group = block('group',node('strong','H 高层 · L 低层'),actions,info)
  if (mol.bondsInferred && !mol.connectivityUnresolved) {
    const names = new Map(rows.map((a,i) => [a.id,label(a,i)]))
    const summary = mol.bonds.map(b => names.get(b.a) + '–' + names.get(b.b) + ' (' + b.order + ')')
    const check = node('input')
    const key = bondKey(mol)
    check.type = 'checkbox'
    check.checked = state.confirmed === key
    check.onchange = () => { state.confirmed = check.checked ? key : ''; changed() }
    group.append(block('hint',summary.join('、') || '未推断出化学键。'),node('label',check,'已核对推断的连接表和键级'))
  }
  group.append(table)
  el.replaceChildren(fields,charge,group)
  refresh()
}

export const tools = [{ id:'layers', label:'ONIOM 双层模型', init, mount, build }]
