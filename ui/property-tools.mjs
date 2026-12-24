import { isComposite, routeWords, supportsStable as knownHfOrDft } from './gjf.mjs'
import { ELEMENTS } from './molecule.mjs'
import { thermalSlider } from './fine-slider.mjs'

// Gaussian 16 Freq/ReadIsotopes：整数是质量数，带小数点则是显式质量。
// 常见核素按各元素丰度最高者优先列出。未列出的元素不推测质量。
const isotopes = {
  H:[1,2,3], He:[4,3], Li:[7,6], Be:[9], B:[11,10], C:[12,13,14], N:[14,15], O:[16,17,18],
  F:[19], Ne:[20,21,22], Na:[23], Mg:[24,25,26], Al:[27], Si:[28,29,30], P:[31], S:[32,33,34,36],
  Cl:[35,37], Ar:[40,36,38], K:[39,40,41], Ca:[40,42,43,44,46,48], Fe:[56,54,57,58],
  Co:[59], Ni:[58,60,61,62,64], Cu:[63,65], Zn:[64,66,67,68,70], Se:[80,74,76,77,78,82],
  Br:[79,81], Ag:[107,109], I:[127],
}
const lightTasks = [
  ['Polar','动态极化率'],['Polar=OptRot','旋光度'],['Freq=Raman','拉曼光谱'],['Freq=ROA','拉曼光学活性'],
  ['Polar=Raman','拉曼光谱 · 读取力常数'],['Polar=ROA','拉曼光学活性 · 读取力常数'],
]
const units = [['nm','nm · 波长'],['cm','cm⁻¹ · 波数'],['au','Hartree · 能量']]
const solvents = [['IEFPCM','IEFPCM'],['CPCM','CPCM'],['SMD','SMD']]
// 数值为 Gaussian 用户手册 SCRF 中自定义乙醇的示例。
const descriptors = [
  ['Eps','静态介电常数 ε','24.852'],
  ['EpsInf','光学介电常数 n²','1.852593'],
  ['HbondAcidity','氢键酸度 α','0.37'],
  ['HbondBasicity','氢键碱度 β','0.48'],
  ['SurfaceTensionAtInterface','表面张力 γ · cal/(mol·Å²)','31.62'],
  ['CarbonAromaticity','芳香碳原子占比 φ','0.0'],
  ['ElectronegativeHalogenicity','F、Cl、Br 原子占比 ψ','0.0'],
]
const nboOptions = [
  ['BNDIDX','键级指数'],['DIPOLE','偶极矩分析'],['RESONANCE','共振结构'],['3CBOND','三中心键搜索'],
]

function numeric(value, label, zero = false) {
  if (!['string','number'].includes(typeof value) || !/^(?:\d+\.?\d*|\.\d+)$/.test(value) ||
      !Number.isFinite(Number(value)) || (!zero && Number(value) <= 0)) {
    throw new Error(label + '须为' + (zero ? '非负数。' : '正数。'))
  }
  const text = String(value).replace(/^\./,'0.').replace(/\.$/,'.0')
  return text.includes('.') ? text : text + '.0'
}

function choice(value, entries, label) {
  if (!entries.some(([key]) => key === value)) throw new Error('请选择有效的' + label + '。')
  return value
}

function atomsOf(ctx) {
  const atoms = ctx.mol?.atoms
  if (!Array.isArray(atoms) || !atoms.length || atoms.some(a => typeof a?.id !== 'string' || !a.id.trim() ||
      ELEMENTS.indexOf(a.element) < 1) || new Set(atoms.map(a=>a.id)).size !== atoms.length) {
    throw new Error('请先核对分子中的元素与原子编号。')
  }
  return atoms
}

const name = word => word.split(/[=(]/,1)[0].toLowerCase()
const options = word => {
  const body = word.slice(name(word).length).replace(/^=/,'')
  return routeWords(body.startsWith('(') && body.endsWith(')') ? body.slice(1,-1) : body)
}
const keyword = (key,values) => key + '=' + (values.length === 1 ? values[0] : '(' + values.join(',') + ')')

// 每个专项只负责一段附加输入。其他需要尾段、文件或检查点的组合留给原文。
function keywords(ctx, id) {
  const {route,method,basis} = ctx.settings
  if (typeof route !== 'string' || /[^a-z0-9_.,+*()= \t-]|--/i.test(route)) throw new Error('请先移除关键词中的路径、指令或换行。')
  if (/^(?:gen|genecp|chkbasis)$/i.test(basis)) throw new Error('本表单不能同时生成自定义基组或赝势段。')
  if (isComposite(method) || /^(?:amber|uff|dreiding|dftba?)$/i.test(method)) throw new Error('此方法需要专用的输入设置。')
  const words = routeWords(route)
  for (const word of words) {
    const key = name(word)
    const reads = word.match(/\bRead[a-z0-9]*/ig) || []
    const unknownRead = reads.some(option =>
      !(key==='scrf' && id==='solvent' && /^Read$/i.test(option)) &&
      !(key==='freq' && id==='isotopes' && /^ReadIso(?:topes)?$/i.test(option)))
    if (unknownRead ||
        /^(?:external|output|pseudo|extrabasis|extraoverlays|extradensitybasis|gen|genecp|oniom|counterpoise|charge|scan|irc|admp|bomd|restart|externaliteration|stable|force|input|massage|chkbasis)$/i.test(key) ||
        /\b(?:QST[23]|ModRedun(?:dant)?|RCFC|Restart|TCheck|Cards|Alter|Check|AllCheck|Checkpoint|GeomCheck|ExternalIteration|NBO[67]?Del(?:ete)?|Select(?:Anharmonic|Normal)Modes)\b/i.test(word) ||
        (/\b(?:RdFreq|ROA)\b/i.test(word) && id !== 'light') ||
        (/\bNBO(?:6|7)?Read\b/i.test(word) && !(id === 'nbo' && /\bNBORead\b/i.test(word))) ||
        /^(?:geom|geometry)$/.test(key) && !/^(?:geom|geometry)=(?:connectivity|connect)$/i.test(word)) {
      throw new Error('请先单独处理 ' + word + ' 所需的输入或引用。')
    }
  }
  return words
}

function extract(words, names) {
  const found = words.filter(w => names.includes(name(w)))
  if (found.length > 1) throw new Error('关键词重复，请核对 ' + found.join(' ') + '。')
  if (found.length) words.splice(words.indexOf(found[0]),1)
  return found[0] || ''
}

function result(words,tail,note) {
  return {settings:{route:words.join(' ')},tail,note}
}

function initIsotopes(ctx) {
  const route = routeWords(ctx.settings.route)
  const existing = (key,fallback) => route.find(w => name(w) === key)?.split('=')[1] ?? fallback
  return {
    temperature:existing('temperature','298.15'),pressure:existing('pressure','1.0'),scale:existing('scale','1.0'),
    masses:atomsOf(ctx).map(({id,element})=>({id,element,value:String(isotopes[element]?.[0] ?? '')})),
  }
}

function massRows(ctx,state) {
  const atoms = atomsOf(ctx)
  if (!Array.isArray(state?.masses) || state.masses.length !== atoms.length) throw new Error('原子数量已改变，请重新指定同位素。')
  const byId = new Map(state.masses.map(item=>[item?.id,item]))
  return atoms.map(({id,element})=>{
    const row = byId.get(id)
    if (row?.element !== element) throw new Error('原子身份已改变，请重新指定同位素。')
    return row
  })
}

function buildIsotopes(ctx,state) {
  const rows = massRows(ctx,state)
  const conditions = [numeric(state.temperature,'温度'),numeric(state.pressure,'压力')]
  if (state.scale !== '') conditions.push(numeric(state.scale,'频率缩放系数'))
  const tail = [conditions.join(' '), ...rows.map(({element,value},i)=>{
    const label = '第 ' + (i+1) + ' 行 ' + element + ' 的同位素质量'
    const decimal = numeric(value,label)
    const masses = isotopes[element]
    const mass = Number(value)
    if (mass < ELEMENTS.indexOf(element) - 0.5 || mass > 300) throw new Error(label + '超出范围。')
    if (String(value).includes('.')) return decimal
    if (!masses?.includes(mass)) throw new Error(label + '数不在常用列表，请核对后以小数输入实际质量。')
    return String(mass)
  })]
  const words = keywords(ctx,'isotopes')
  for (const key of ['sp','temperature','pressure','scale']) extract(words,[key])
  const freq = extract(words,['freq','frequency'])
  const extra = options(freq).filter(opt => !/^ReadIso(?:topes)?$/i.test(opt))
  words.push(keyword('Freq',[...extra,'ReadIsotopes']))
  return result(words,tail,'温度、压力与缩放系数由附加段指定。整数为质量数，带小数点的数值按实际质量读取。')
}

function initLight(ctx) {
  const route = routeWords(ctx.settings.route)
  const optical = route.find(w=>/^polar(?:izability)?$/i.test(name(w))) ?? route.find(w=>/^freq(?:uency)?$/i.test(name(w)))
  const family = /^freq/i.test(optical) ? 'Freq' : 'Polar'
  const task = lightTasks.find(([code]) => code.startsWith(family+'=') &&
    options(optical || '').some(opt=>opt.toLowerCase()===code.split('=')[1].toLowerCase()))?.[0] || 'Polar'
  return {task,frequencies:[{value:'589.3',unit:'nm'}]}
}

function buildLight(ctx,state) {
  const task = choice(state?.task,lightTasks,'光学性质')
  if (task==='Polar=ROA' || task==='Polar=Raman') {
    throw new Error(task + ' 需要前序频率检查点中的力常数。请在原文关联检查点，或使用 ' +
      task.replace('Polar=', 'Freq=') + ' 同步计算。')
  }
  if (!knownHfOrDft(ctx.settings.method)) throw new Error('动态 CPHF 请选用已识别的 HF 或 DFT 方法。')
  if (!Array.isArray(state.frequencies) || !state.frequencies.length) throw new Error('至少指定一项入射光频率。')
  const values = state.frequencies.map((row,i)=>{
    const unit = choice(row?.unit,units,'入射光单位')
    return numeric(row.value,'第 ' + (i+1) + ' 项入射光数值',unit !== 'nm') + (unit === 'au' ? '' : unit)
  })
  const words = keywords(ctx,'light')
  const extra = options(extract(words,['cphf'])).filter(w=>!/^RdFreq$/i.test(w))
  if (extra.some(w=>/^InputFreq$/i.test(w))) throw new Error('InputFreq 用于检查点结构，请先核对输入来源。')
  const changed = words.filter(w => /^(?:sp|opt|optimization|freq|frequency|polar|polarizability|nmr|td|tda|prop|volume)$/.test(name(w)))
  const route = words.filter(w=>!changed.includes(w))
  route.push(task,keyword('CPHF',[...extra,'RdFreq']))
  return result(route,[values.join(' ')],'采用 ' + task + ' 和动态 CPHF。' + (changed.length ? '替换原任务 ' + changed.join(' ') + '。' : ''))
}

function initSolvent(ctx) {
  const scrf = routeWords(ctx.settings.route).find(word=>name(word)==='scrf')
  const model = scrf ? scrf.match(/\b(SMD|CPCM|IEFPCM)\b/i)?.[1].toUpperCase() ?? 'IEFPCM' : 'SMD'
  return {model,...Object.fromEntries(descriptors.map(([k,,v])=>[k,v]))}
}

function buildSolvent(ctx,state) {
  const model = choice(state?.model,solvents,'溶剂模型')
  const fields = model === 'SMD' ? descriptors : descriptors.slice(0,2)
  const tail = fields.map(([key,label],i)=>{
    const value = numeric(state[key],label,i>=2)
    if (i<2 && Number(value)<1) throw new Error(label + '不能小于 1。')
    if (i>=5 && Number(value)>1) throw new Error(label + '应在 0 到 1 之间。')
    return key+'='+value
  })
  if (model==='SMD' && Number(state.CarbonAromaticity)+Number(state.ElectronegativeHalogenicity)>1) {
    throw new Error('芳香碳与 F、Cl、Br 原子占比之和不能超过 1。')
  }
  const words = keywords(ctx,'solvent')
  const old = extract(words,['scrf'])
  words.push('SCRF=('+model+',Solvent=Generic,Read)')
  return result(words,tail,'使用自定义溶剂参数。' + (old ? '替换原有 ' + old + '。' : ''))
}

function buildNbo(ctx,state) {
  const selected = state?.options
  if (!Array.isArray(selected) || !selected.length || new Set(selected).size!==selected.length) {
    throw new Error('请勾选至少一项不重复的 NBO 分析。')
  }
  const codes = nboOptions.map(([code])=>code).filter(code=>selected.includes(code))
  if (codes.length !== selected.length) throw new Error('NBO 仅支持表单列出的内置分析选项。')
  const words = keywords(ctx,'nbo')
  const opts = options(extract(words,['pop','population']))
  if (opts.some(w=>/^(?:NBO[67]|NBODel|NPA[67]|None|NoPop)/i.test(w))) throw new Error('请先核对外部 NBO 或冲突的布居分析设置。')
  const kept = opts.filter(w=>!/^N(?:PA|BO|BORead)$/i.test(w))
  words.push(keyword('Pop',[...kept,'NBORead']))
  return result(words,[' $NBO '+codes.join(' ')+' $END'],'使用 Gaussian 内置 NBO 分析，覆盖此前的 NPA 或 NBO 选择。')
}

// 各控件只更新当前表单；预览、保存和撤销由专项设置窗口负责。
function tag(type,cls,...children) {
  const el = document.createElement(type)
  if (cls) el.className = cls
  el.append(...children)
  return el
}
const hint = text => tag('p','spec-hint',text)
function button(text,onClick) {
  const el = tag('button','',text)
  el.type = 'button'
  el.onclick = onClick
  return el
}

function input(label,state,key,changed) {
  const el = tag('input')
  el.type = 'text'
  el.inputMode = 'decimal'
  el.value = state[key] ?? ''
  el.setAttribute('aria-label',label)
  el.oninput = () => { state[key] = el.value; changed() }
  return tag('label','',label,el)
}

function dropdown(title,value,entries,update) {
  const el = tag('select')
  el.setAttribute('aria-label',title)
  for (const [key,text] of entries) {
    const option = tag('option','',text)
    option.value = key
    el.append(option)
  }
  el.value = value
  el.onchange = () => update(el.value)
  return el
}

function mountIsotopes(el,ctx,state,changed) {
  const rows = massRows(ctx,state)
  const grid = tag('div','spec-grid')
  for (const [key,label] of [['temperature','温度 · K'],['pressure','压力 · atm'],['scale','缩放系数（可空）']]) {
    const field = input(label,state,key,changed)
    field.firstChild.textContent = label.split(' · ')[0]
    thermalSlider(field.querySelector('input'),key,{
      validate:value => numeric(value,label), fallback:key === 'scale' ? 1 : undefined,
    })
    grid.append(field)
  }
  const body = tag('tbody')
  const table = tag('table','',tag('thead','',tag('tr','',...['序号','原子','同位素'].map(t=>tag('th','',t)))),body)
  const draw = () => {
    const selected = new Set(ctx.ids)
    body.replaceChildren()
    for (const [i,row] of rows.entries()) {
      const options = (isotopes[row.element] ?? []).map(n=>[String(n),row.element+'-'+n])
      const selectedMass = options.some(([v])=>v===String(row.value)) ? String(row.value) : ''
      const cell = tag('td')
      const name = (i+1)+' · '+row.id
      cell.append(dropdown(name+' 同位素',selectedMass,[...options,['','自定质量']],v=>{
        row.value = v
        draw()
        changed()
      }))
      if (!selectedMass) cell.append(input(name+' 实际质量 · u',row,'value',changed))
      body.append(tag('tr','',tag('td','',String(i+1)),tag('td','',selected.has(row.id)?tag('strong','',row.id):row.id),cell))
    }
  }
  draw()
  el.replaceChildren(grid,hint('按当前坐标顺序列出。初始选择为常见核素，画布所选原子加粗。自定质量请保留小数点。'),table)
}

function mountLight(el,ctx,state,changed) {
  if (!Array.isArray(state?.frequencies) || state.frequencies.some(r=>!r || typeof r!=='object')) throw new Error('请重新设置入射光频率。')
  const rows = tag('div','spec-group')
  const draw = () => {
    rows.replaceChildren()
    state.frequencies.forEach((row,i)=>{
      const title = '入射光 '+(i+1)
      rows.append(tag('div','spec-row',input(title,row,'value',changed),
        dropdown(title+' 单位',row.unit,units,value=>{row.unit=value;changed()}),
        button('移除',()=>{state.frequencies.splice(i,1);draw();changed()})))
    })
  }
  draw()
  el.replaceChildren(tag('label','','计算性质',dropdown('计算性质',state.task,lightTasks,value=>{state.task=value;changed()})),
    hint('默认 589.3 nm 为示例。可混用波长、波数和能量。静态响应可输入 0 Hartree。'),
    rows,button('添加入射光',()=>{state.frequencies.push({value:'',unit:'nm'});draw();changed()}))
}

function mountSolvent(el,ctx,state,changed) {
  const grid = tag('div','spec-grid')
  const draw = () => {
    const fields = state.model==='SMD' ? descriptors : descriptors.slice(0,2)
    grid.replaceChildren(...fields.map(([key,label])=>input(label,state,key,changed)))
  }
  draw()
  el.replaceChildren(tag('label','','连续介质模型',dropdown('连续介质模型',state.model,solvents,value=>{
    state.model=value
    draw()
    changed()
  })),hint('初值取自 Gaussian 手册中的乙醇示例。请按目标溶剂调整。SMD 的 n² 使用 293 K 的折射率，原子占比填 0 到 1。'),
  grid,button('恢复乙醇示例值',()=>{
    Object.assign(state,initSolvent(ctx),{model:state.model})
    draw()
    changed()
  }))
}

function mountNbo(el,ctx,state,changed) {
  if (!Array.isArray(state?.options)) throw new Error('请重新选择 NBO 分析。')
  el.replaceChildren(hint('选择内置分析，结果写入同一份计算日志。此处不调用外部 NBO，也不生成额外文件。'))
  for (const [code,title] of nboOptions) {
    const box = tag('input')
    box.type = 'checkbox'
    box.checked = state.options.includes(code)
    box.onchange = () => {
      state.options = box.checked ? [...state.options,code] : state.options.filter(c=>c!==code)
      changed()
    }
    el.append(tag('label','spec-row',box,title+' · '+code))
  }
}

export const tools = [
  {id:'isotopes',label:'同位素与热化学',init:initIsotopes,mount:mountIsotopes,build:buildIsotopes},
  {id:'light',label:'入射光与动态响应',init:initLight,mount:mountLight,build:buildLight},
  {id:'solvent',label:'自定义溶剂',init:initSolvent,mount:mountSolvent,build:buildSolvent},
  {id:'nbo',label:'自然键轨道 NBO',init:()=>({options:['BNDIDX']}),mount:mountNbo,build:buildNbo},
]
