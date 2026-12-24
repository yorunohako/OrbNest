import { parsePathLog, analyzePath, analyzeRetries, transitionModeIssue } from './path-analysis.mjs'
import { moleculeView, moleculeFrame, inferViewBonds } from './research-molecule.mjs'
import { ELEMENTS } from './molecule.mjs'

const roles = {ts:'过渡态',reverse:'反向 IRC',forward:'正向 IRC',reverseEnd:'反向端点',forwardEnd:'正向端点'}
const jobs = {normal:'正常结束',error:'异常结束',interrupted:'未结束'}
const reviewLabels = ['待核查','符合预期','不符合预期','无法判断']
const format = (n,k=3) => Number.isFinite(n) ? n.toFixed(k) : '—'
const escape = s => String(s ?? '').replace(/[&<>"']/g,c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c])
const line = n => Number.isInteger(n) && n > 0 ? '第 '+n+' 行' : ''
const label = ok => ok === true ? '通过' : ok === false ? '未通过' : '待核实'
const pathOf = (log,key) => log?.paths?.find(p => p.direction === key)
const hasRoles = logs => Object.keys(roles).some(k=>logs[k])
const directions=['reverse','forward']

// 同名的 output.log 由上级作业目录区分。文件名只用于候选配对，不作为化学校验依据。
export function describePath(path) {
  const parts = path.split(/[\\/]/)
  const file = parts.pop()
  const generic = /^(?:output|job|input|gaussian|g16)\.(?:log|out)$/i.test(file) && parts.length
  const name = generic ? parts.pop() : file.replace(/\.(?:log|out)$/i,'')
  const m = name.match(/^(.+?)[_ .-](?:TS(?:[_ .-]optfreq)?|IRC[_ .-](forward|reverse)([_ .-]endpoint(?:[_ .-]optfreq)?(?:[_ .-](?:retry|restart|resume)[_ .-]?(\d+))?)?)$/i)
  const key = m ? (m[2] ? m[2].toLowerCase() + (m[3] ? 'End' : '') : 'ts') : null
  // 普通优化也可能在 optfreq 前后带有重试编号；它们不参与 IRC 自动配对。
  const retry=!m && name.match(/^(.+?)[_ .-](?:retry|restart|resume|update)[_ .-]?(\d+)([_ .-]opt(?:freq)?)?$/i)
  const ordinal=m?.[4] ?? retry?.[2]
  const attempt=ordinal===undefined ? 0 : Number(ordinal) || Infinity
  const family=[...parts,retry ? retry[1]+(retry[3] ?? '') : name].join('/').toLowerCase()
  return {name:generic ? name + '/' + file : file, group:m ? [...parts,m[1]].join('/').toLowerCase() : null,key,attempt,family}
}

// 目录和序号只用于提出候选。缺少第 n 次时留空，不将前后两份日志直接相连。
export function priorAttempts(entries,final) {
  if (!final?.attempt) return []
  if (final.attempt>255) return [null] // 单批上限 256 份，无法覆盖这一序号
  const slots=Array(final.attempt)
  for (const e of entries) {
    if (e.key!==final.key || e.attempt>=slots.length) continue
    if (final.key ? e.group!==final.group : e.family!==final.family) continue
    slots[e.attempt]=slots[e.attempt]===undefined ? e : null
  }
  return Array.from(slots,e=>e ?? null)
}

function checkRows(checks) {
  return checks.map(c=>'<div class="pv-check"><strong>'+escape(c.label)+'</strong><b class="'+
    (c.ok===true?'ok':c.ok===false?'bad':'')+'">'+label(c.ok)+'</b><span>'+escape(c.detail)+'</span></div>').join('')
}

function retryCSV(attempts,checks) {
  const rows=[['类型','项目','来源','核验状态','依据或备注']]
  for (const [i,log] of attempts.entries()) rows.push(['任务','优化 · 第 '+(i+1)+' 次',log?.source,
    log ? jobs[log.status] : '未选择',log?.route])
  for (const c of checks) rows.push(['相邻作业衔接',c.label,'',label(c.ok),c.detail])
  return '\ufeff'+rows.map(row=>row.map(cell).join(',')).join('\r\n')+'\r\n'
}

function* taskRows(logs) {
  for (const [key,name] of Object.entries(roles)) {
    const history=key.endsWith('End') ? logs[key.slice(0,-3)+'History'] : null
    if (history?.length) {
      for (const [i,log] of history.entries()) yield [key,name+' · 第 '+(i+1)+' 次',log]
      yield [key,name+' · 第 '+(history.length+1)+' 次（最终）',logs[key]]
    } else yield [key,name,logs[key]]
  }
}

function accepts(log,key) {
  if (key === 'ts') return log.kind === 'ts' || (log.kind === 'minimum' && log.imaginary > 0)
  if (key.endsWith('End')) return log.kind === 'minimum' && !/\bstable\b/i.test(log.route)
  return !!pathOf(log,key)
}

function catalog(ctx) {
  const files = [...(ctx.files ?? [])]
  if (ctx.file && !files.some(f => f.path === ctx.file.path && f.text === ctx.file.text)) files.unshift(ctx.file)
  const entries = [], errors = []
  let current
  const names=files.map(file=>describePath(file.path))
  const counts=new Map()
  for (const {name} of names) counts.set(name,(counts.get(name) ?? 0)+1)
  for (const [i,file] of files.entries()) {
    const info = names[i]
    if (counts.get(info.name)>1) info.name+='（本批第 '+(i+1)+' 份）'
    try {
      const log = parsePathLog(file.text,info.name)
      if (!log.optimizations.length && !Object.keys(roles).some(key => accepts(log,key))) continue
      const entry = {...info,log,file,index:entries.length}
      entries.push(entry)
      if (file.path === ctx.file?.path && file.text === ctx.file.text) current = entry
    } catch (error) { errors.push(info.name+' · '+error.message) }
  }
  return {entries,current,errors}
}

function atomList(geometry,numbered=true) {
  if (!Array.isArray(geometry) || !geometry.length || geometry.some(a =>
    !Array.isArray(a) || !ELEMENTS[a[0]] || ![a[1],a[2],a[3]].every(Number.isFinite))) return []
  return geometry.map(([number,x,y,z],i) => ({id:numbered?i+1:null,element:ELEMENTS[number],x,y,z}))
}

// 每个连续片段共享同一个相机基准。间断点两侧仍保留真实帧，播放和跨帧测距
// 到边界为止。用首帧对象标识片段，正放、倒放和跳转的结果一致。
export function trajectorySections(frames,sourceOf=frame=>frame.source) {
  let previous,first
  return frames.map(frame=>{
    if (!previous || sourceOf(previous)!==sourceOf(frame) || previous.segment!==frame.segment ||
        previous.numbered===false || frame.numbered===false ||
        !Number.isInteger(previous.index) || !Number.isInteger(frame.index) ||
        Math.abs(previous.index-frame.index)!==1 ||
        previous.geometry.length!==frame.geometry.length ||
        frame.geometry.some(([z],i)=>z!==previous.geometry[i][0])) first=frame
    previous=frame
    return first
  })
}

// 用归一化振型做可视化，幅度表示位移最大的原子的峰值，不推断实际热振幅。
export function vibrationFrames(mode) {
  const atoms=atomList(mode?.geometry)
  const vectors = mode?.vectors
  if (!Number.isFinite(mode?.frequency) || mode.frequency===0 || !atoms.length ||
      !Array.isArray(vectors) || atoms.length !== vectors.length ||
      vectors.some(v => !Array.isArray(v) || v.length !== 3 || !v.every(Number.isFinite))) return null
  const max = vectors.reduce((m,v) => Math.max(m,Math.hypot(...v)),0)
  if (!Number.isFinite(max) || !max) return null
  const unit=vectors.map(v => v.map(n => n/max))
  return {atoms,at(position,peak) {
    const amplitude=position%30===0 ? 0 : peak*Math.sin(position*Math.PI/30)
    if (!amplitude) return atoms
    return atoms.map(({id,element,x,y,z},i) => ({
      id,element,x:x+amplitude*unit[i][0],y:y+amplitude*unit[i][1],z:z+amplitude*unit[i][2],
    }))
  }}
}

const distance = (a,b) => Math.hypot(a.x-b.x,a.y-b.y,a.z-b.z)
const signed = n => (n>0?'+':'')+format(n)

// 固定参考帧的连线，即便当前帧拉长到距离判据外，仍能读到该对原子的变化。
export function bondChanges(reference,atoms,bonds) {
  if (!reference.length || reference.length!==atoms.length || reference.some((a,i)=>
    a.id!==i+1 || atoms[i].id!==a.id || atoms[i].element!==a.element)) return null
  if (bonds===undefined) bonds=inferViewBonds(reference)
  if (!bonds) return null
  const delta=bonds.map(([i,j])=>distance(atoms[i],atoms[j])-distance(reference[i],reference[j]))
  const bondColors=delta.map(n=>{
    const end=n<0?[32,95,179]:[192,61,38]
    const weight=Math.min(1,Math.abs(n)/.1)
    const rgb=[154,164,174].map((base,i)=>Math.round(base+weight*(end[i]-base)))
    return '#'+rgb.map(v=>v.toString(16).padStart(2,'0')).join('')
  })
  return {bonds,bondColors,delta}
}

function cell(value) {
  if (value == null) return ''
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : ''
  let text = String(value)
  if (/^[\s\u0000-\u001f]*[=+@-]|^[\t\r\n]/.test(text)) text = "'" + text
  return '"' + text.replaceAll('"','""') + '"'
}

export function pathCSV({logs,result,mode,review,memo}) {
  const rows = [[
    '类型','项目','来源','核验状态','依据或备注','点号','反应坐标（带方向）','电子能 Hartree',
    '相对本方向起点 kJ/mol','坐标表行','电子能行','反应坐标行','频率 cm⁻¹','频率行','振型行','IRC 汇总表行','步数上限行',
    '任务段','振动模式编号',
  ]]
  const encode=()=> '\ufeff' + rows.map(row => Array.from({length:rows[0].length},(_,i) => cell(row[i])).join(',')).join('\r\n') + '\r\n'
  function vibrationRow(row,m) {
    row[9]=m?.geometryLine
    row[12]=m?.frequency
    row[13]=m?.line
    row[14]=m?.vectorLine
    row[17]=m?.segment ?? logs.ts?.segment
    row[18]=m?.index
    rows.push(row)
  }
  if (!hasRoles(logs)) {
    if (mode) vibrationRow(['振动模式','单独回放',mode.source,'',''],mode)
    return encode()
  }
  for (const [key,name,log] of taskRows(logs)) {
    const path = pathOf(log,key)
    const detail = !log ? '' : path ? progress(path) : '虚频数 '+(log.imaginary ?? '未知')
    const row=['任务',name,log?.source,log ? jobs[log.status] : '未选择',detail]
    if (path?.evidence?.limit) row[16]=path.evidence.limit.line
    row[17]=log?.segment
    rows.push(row)
  }
  for (const p of result.points) rows.push(['IRC',roles[p.direction],p.source,'',p.segment?'第 '+p.segment+' 段':'',p.index,p.coordinate,
    p.energy,p.relative,p.geometryLine,p.energyLine,p.coordinateLine,null,null,null,p.summaryLine,null,p.segment])
  if (logs.ts) {
    const issue=transitionModeIssue(logs.ts,mode)
    if (issue) vibrationRow(['振动方向','人工核查',logs.ts.source,'待核查',issue])
    else vibrationRow(['振动方向','人工核查',logs.ts.source,review,memo],mode)
  }
  for (const c of result.checks) rows.push(['自动核验',c.label,'',label(c.ok),c.detail])
  for (const warning of result.warnings) rows.push(['提示','','','待核实',warning])
  return encode()
}

function progress(path) {
  const count = path.points.filter(p => p.index > 0).length
  const state = path.limit ? '达到步数上限' : path.converged ? '已收敛' : '收敛待核实'
  return count + (path.maxPoints ? ' / '+path.maxPoints : '') + ' 步 · '+state
}

const colors = {reverse:'#426993',forward:'#257664'}
function plot(canvas,points,active) {
  const w = canvas.clientWidth,h = canvas.clientHeight
  if (!w || !h) return []
  const scale = window.devicePixelRatio || 1
  if (canvas.width !== Math.round(w*scale)) canvas.width = Math.round(w*scale)
  if (canvas.height !== Math.round(h*scale)) canvas.height = Math.round(h*scale)
  const ctx = canvas.getContext('2d')
  ctx.setTransform(scale,0,0,scale,0,0)
  ctx.fillStyle = '#fff'
  ctx.fillRect(0,0,w,h)
  ctx.font = '11px "Segoe UI", "Microsoft YaHei UI", sans-serif'
  ctx.fillStyle = '#5b626a'
  const haveX = points.every(p => Number.isFinite(p.coordinate))
  const xValue = p => haveX ? p.coordinate : (p.direction === 'reverse' ? -p.index : p.index)
  let x0=0,x1=0,y0=0,y1=0
  const data = points.map((p,i) => {
    const x = xValue(p),y = p.relative
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null
    x0=Math.min(x0,x); x1=Math.max(x1,x); y0=Math.min(y0,y); y1=Math.max(y1,y)
    return {x,y,i,dir:p.direction}
  })
  if (!data.some(Boolean)) {
    ctx.textAlign = 'center'
    ctx.fillText(points.length ? '缺少起点或能量数据' : '选择正向或反向 IRC 日志后显示曲线',w/2,h/2)
    return []
  }
  if (x0===x1) { x0--; x1++ }
  if (y0===y1) { y0--; y1++ }
  const places = y1-y0 < 1 ? 3 : y1-y0 < 10 ? 2 : 1
  const left = Math.max(43,ctx.measureText(y0.toFixed(places)).width+12,ctx.measureText(y1.toFixed(places)).width+12)
  const right = w-21,top = 29,bottom = h-42
  const px = x => left + (x-x0)/(x1-x0)*(right-left)
  const py = y => bottom - (y-y0)/(y1-y0)*(bottom-top)
  function segment(a,b,c,d,color) {
    ctx.strokeStyle=color
    ctx.beginPath(); ctx.moveTo(a,b); ctx.lineTo(c,d); ctx.stroke()
  }
  ctx.textAlign = 'left'
  ctx.fillText('ΔE  (kJ/mol)',8,13)
  ctx.fillStyle=colors.reverse
  ctx.fillText('反向',right-61,13)
  ctx.fillStyle=colors.forward
  ctx.fillText('正向',right-24,13)
  ctx.fillStyle='#5b626a'
  ctx.textAlign = 'right'
  ctx.fillText('各方向起点为零  ·  '+(haveX ? '反应坐标' : '点号（反向取负）'),right,h-3)
  for (let k=0;k<=4;k++) {
    const y = y0+(y1-y0)*k/4
    segment(left,py(y),right,py(y),'#e8ebee')
    ctx.fillText(format(y,places),left-7,py(y)+4)
  }
  ctx.textAlign='center'
  for (let k=0;k<=4;k++) {
    const x = x0+(x1-x0)*k/4
    ctx.fillText(String(Number(format(x,2))),px(x),bottom+17)
  }
  segment(px(0),top,px(0),bottom,'#9da2aa')
  ctx.lineWidth = 2
  const coords = []
  for (const p of data) {
    if (!p) continue
    const x=px(p.x),y=py(p.y),prev=data[p.i-1]
    if (prev?.dir === p.dir) segment(px(prev.x),py(prev.y),x,y,colors[p.dir])
    ctx.fillStyle=colors[p.dir]
    ctx.beginPath();ctx.arc(x,y,1.7,0,Math.PI*2);ctx.fill()
    coords.push({x,y,i:p.i})
  }
  const point = coords.find(p => p.i === active)
  if (point) {
    segment(point.x,point.y,point.x,bottom,'#22252b33')
    ctx.fillStyle='#171a20';ctx.strokeStyle='#fff'
    ctx.beginPath();ctx.arc(point.x,point.y,5,0,Math.PI*2);ctx.fill();ctx.stroke()
  }
  return coords
}

function markup() {
  return `<div class="pv-head">
    <h2>振动与轨迹</h2><small data-pv="count"></small><span></span>
    <button type="button" data-pv="match" title="按同一目录的任务前缀匹配，保留手选端点">匹配同组</button>
    <button type="button" data-pv="csv">导出核验 CSV</button>
  </div>
  <div class="pv-roles">${Object.entries(roles).map(([key,name]) => `
    <label>${name}<select data-role="${key}" aria-label="${name}日志"></select><small></small></label>`).join('')}</div>
  <p class="pv-batch"></p>
  <div data-pv="history"></div>
  <div class="pv-panes">
    <section class="pv-scene">
      <div class="pv-bar"><div class="pv-tabs" role="group" aria-label="回放类型">
        <button type="button" data-pv="ts">振动</button>
        <button type="button" data-pv="opt">优化步</button>
        <button type="button" data-pv="irc">IRC 轨迹</button></div><span></span>
        <button type="button" data-pv="image">保存当前帧</button></div>
      <select data-pv="motion" aria-label="回放来源与任务段"></select>
      <div data-pv="optHistory" hidden></div>
      <div class="pv-stage"><div data-pv="model"></div><p data-pv="noFrame"></p></div>
      <div class="pv-bar pv-readout"><strong data-pv="frame"></strong><span></span>
        <button type="button" data-pv="distance" title="点选两个原子可测距，点击此处清空"></button></div>
      <div class="pv-bar pv-player">
        <button type="button" data-pv="prev" aria-label="上一帧">‹</button><button type="button" data-pv="play">播放</button>
        <button type="button" data-pv="next" aria-label="下一帧">›</button>
        <input type="range" min="0" step="1" data-pv="position" aria-label="当前帧">
        <select data-pv="speed" aria-label="播放速度"><option value=".5">0.5×</option><option selected value="1">1×</option><option value="2">2×</option></select>
      </div>
      <div data-pv="modes" class="pv-bar"><select aria-label="振动模式" data-pv="mode"></select>
        <label>峰值 <select aria-label="振动峰值" data-pv="amplitude"><option value=".15">0.15 Å</option>
        <option value=".35" selected>0.35 Å</option><option value=".6">0.60 Å</option></select></label></div>
      <div class="pv-bar pv-bonds">
        <button type="button" data-pv="bond" aria-pressed="false" title="对照参考帧中按距离推断的连线">键长变化</button>
        <button type="button" data-pv="ref">设当前帧为参考</button>
        <small data-pv="reference"></small>
      </div>
      <div data-pv="legend" hidden>
        <div class="pv-scale"><span>缩短 ≤ −0.10</span><span>0 Å</span><span>伸长 ≥ +0.10</span></div>
        <small data-pv="change"></small>
      </div>
      <small class="pv-caption" data-pv="caption"></small>
      <small class="pv-caption" data-pv="origin"></small>
      <small class="pv-caption" data-pv="notice"></small>
    </section>
    <section class="pv-profile">
      <div class="pv-bar"><h3>IRC 相对电子能</h3><span></span><button type="button" data-pv="curve">保存曲线</button></div>
      <canvas data-pv="plot" aria-label="IRC 能量随反应坐标变化，点击曲线可定位轨迹帧"></canvas>
      <div class="pv-metrics">
        <div>轨迹点<b data-pv="point"></b></div><div>反应坐标<b data-pv="coord"></b></div><div>ΔE (kJ/mol)<b data-pv="delta"></b></div>
      </div>
      <small class="pv-caption" data-pv="source"></small>
      <div class="pv-bar pv-review"><h3>过渡态虚频方向核查</h3><span></span>
        <select aria-label="振动方向核查" data-pv="review">${reviewLabels.map(s => '<option>'+s+'</option>').join('')}</select></div>
      <small class="pv-caption" data-pv="reviewHint" role="status"></small>
      <input data-pv="memo" type="text" aria-label="核查备注" placeholder="记录预期成键、断键或迁移方向">
      <small class="pv-caption">手动结论仅保留在当前视图，可随 CSV 导出。</small>
    </section>
  </div>
  <div class="pv-bar pv-title"><h3>路径与端点核验</h3><small data-pv="summary"></small></div>
  <div data-pv="checks"></div><div class="pv-warnings"></div>
  <details class="pv-more"><summary>日志依据与步数</summary><div data-pv="details"></div></details>`
}

export function mount(el,ctx) {
  const {entries,current,errors} = catalog(ctx)
  const root = document.createElement('div')
  root.className='path-view'
  el.replaceChildren(root)
  if (!entries.length) {
    root.innerHTML='<div class="pv-empty"><h2>振动与轨迹</h2><p>载入频率、几何优化或 IRC 日志，查看振动与逐步结构。</p><small></small></div>'
    root.querySelector('small').textContent=errors[0] ?? '可先查看一个方向，之后在同一批中加入其他日志。'
    return () => root.remove()
  }
  root.innerHTML=markup()
  const $ = key => root.querySelector(`[data-pv="${key}"]`)
  const select = key => root.querySelector(`[data-role="${key}"]`)
  const guard = fn => async () => {
    try { await fn() } catch (err) { ctx.notify(err.message || String(err)) }
  }
  const keys = Object.keys(roles)
  const selected = key => entries[select(key).value]
  const endpoints=entries.filter(e=>accepts(e.log,'forwardEnd'))
  const standalone=entries.filter(e=>e.log.optimizations.length && !e.key?.endsWith('End'))
  const series=new Map()
  const manualRoles=new Set()
  // 默认采用唯一的同组末次尝试，无需先打开每个目录。手动选择的端点始终优先。
  function latest(group,key) {
    const options=entries.filter(e=>e.group===group && e.key===key && accepts(e.log,key))
    const last=Math.max(...options.map(e=>e.attempt))
    const found=options.filter(e=>e.attempt===last)
    return found.length===1 && last<=255 ? found[0] : null
  }
  function historyFor(dir,final) {
    const prev=series.get(dir)
    if (prev?.final===final) return prev
    const prior=priorAttempts(dir==='opt'?standalone.filter(e=>e.log.kind===final.log.kind):endpoints,final)
    const item={final,prior,manual:new Set(),numbered:!!final.attempt,open:prior.length>0}
    series.set(dir,item)
    return item
  }
  function historyPanel(dir,item) {
    const {final,prior,numbered}=item
    const ordinary=dir==='opt'
    const title=ordinary?'优化作业':roles[dir+'End']
    const container=ordinary?$('optHistory'):$('history')
    const candidates=ordinary?standalone.filter(e=>e.log.kind===final.log.kind):endpoints
    const refresh=ordinary?optimizationPanel:update
    const panel=document.createElement('details')
    panel.className='pv-history'
    panel.dataset.history=dir
    panel.open=item.open
    panel.ontoggle=()=>{item.open=panel.open}
    const heading=document.createElement('summary')
    const missing=prior.filter(e=>!e).length
    const overflow=final.attempt>255
    heading.textContent=title+(overflow ? ' · 重试序号超出本批核验范围' :
      prior.length ? ' · '+(prior.length+1)+' 次尝试'+(missing?' · '+missing+' 份来源待选':' · 查看衔接') : ' · 关联前次作业')
    if (missing) heading.className='pv-gap'
    panel.append(heading)
    const button=(label,action)=>{
      const b=document.createElement('button')
      b.type='button'
      b.textContent=label
      b.onclick=action
      return b
    }
    const hint=document.createElement('small')
    hint.textContent=overflow ? '重试编号无效或所需日志超过单批上限，无法逐段核验。' :
      numbered ? '按文件名排列候选。请核对每次尝试的来源，缺失的步骤不会跳过。' :
      '按计算顺序添加中断或重试前的日志。上方选中的日志为最终作业。'
    panel.append(hint)
    if (overflow) return panel
    const taken=new Set([final,...prior])
    const focusAt=i=>container.querySelectorAll('[data-history="'+dir+'"] select')[i]?.focus()
    for (const [i,entry] of prior.entries()) {
      const row=document.createElement('div')
      row.className='pv-attempt'
      const input=document.createElement('select')
      input.setAttribute('aria-label',title+'第 '+(i+1)+' 次尝试')
      input.add(new Option('选择前次作业',''))
      const option=e=>new Option((e.index+1)+' · '+e.name,String(e.index))
      if (entry) input.add(option(entry))
      // 多次重试时按需构造菜单，避免每一行都复制整批日志。
      const loadOptions=()=>{
        if (input.dataset.loaded) return
        input.dataset.loaded='1'
        for (const e of candidates) {
          if (taken.has(e)) continue
          if (e.attempt && e.attempt!==i) continue
          if (numbered && e.key && (e.key!==final.key || e.attempt!==i)) continue
          input.add(option(e))
        }
      }
      if (prior.length===1) loadOptions()
      else input.onpointerdown=input.onfocus=loadOptions
      input.value=entry ? String(entry.index) : ''
      input.title=entry?.name ?? '缺少前次作业'
      input.onchange=()=>{
        item.manual.delete(entry)
        prior[i]=entries[input.value] ?? null
        if (prior[i]) item.manual.add(prior[i])
        item.open=true
        refresh()
        focusAt(i)
      }
      const status=document.createElement('small')
      status.textContent=entry ? jobs[entry.log.status]+(entry.log.optimized?' · 优化完成':'')+
        (item.manual.has(entry)?' · 手选':'') : '待核实'
      row.append('第 '+(i+1)+' 次',input,status)
      if (!numbered) row.append(button('移除',()=>{
        prior.splice(i,1)
        for (let j=i;j<prior.length;j++) if (prior[j]?.attempt) prior[j]=null
        refresh()
      }))
      panel.append(row)
    }
    const terminal=document.createElement('p')
    terminal.textContent='最终作业 · '+final.name+' · '+jobs[final.log.status]
    panel.append(terminal)
    if (!numbered && prior.length+1<candidates.length) panel.append(button('添加前次作业',()=>{
      prior.push(null)
      item.open=true
      refresh()
      focusAt(prior.length-1)
    }))
    if (ordinary && prior.length) {
      const attempts=[...prior.map(e=>e?.log ?? null),final.log]
      const {checks}=analyzeRetries(attempts)
      const evidence=document.createElement('div')
      evidence.innerHTML=checkRows(checks)
      const caption=document.createElement('small')
      caption.textContent='仅核对相邻作业的几何和计算条件。最终收敛与频率需另行核对。'
      panel.append(evidence,caption,button('导出衔接 CSV',guard(()=>ctx.exportText('optimization-history.csv',retryCSV(attempts,checks)))))
    }
    return panel
  }
  function optimizationPanel() {
    const host=$('optHistory')
    host.replaceChildren()
    const final=source==='opt' && entries[choices.opt?.index]
    host.hidden=!final || !standalone.includes(final) ||
      (!final.attempt && !standalone.some(e=>e!==final && e.log.kind===final.log.kind))
    if (!host.hidden) host.append(historyPanel('opt',historyFor('opt',final)))
  }
  const tracks={
    ts:entries.filter(e=>e.log.modes.length || e.log.kind==='ts' || /\bFreq\b/i.test(e.log.route))
      .map(e=>({log:e.log,index:e.index,segment:e.log.segment})),
    opt:entries.flatMap(e=>e.log.optimizations.map(t=>({...t,log:e.log,index:e.index,sections:trajectorySections(t.frames)}))),
  }
  const choices=Object.fromEntries(Object.entries(tracks).map(([k,items])=>
    [k,items.find(t=>t.log===current?.log) ?? items[0]]))
  let result,logs,points,mode,vibration,source,coords=[],atoms=[],picked=[],view,owner,reference
  let playing=false,raf=0,previous=0,colored=false
  let ircFrames=[],ircSections=[],plotPos=0
  const cursor={ts:0,opt:0,irc:0}
  const cameras=new WeakMap()
  let preferred=current?.log.kind==='irc'?'irc':current?.log.modes.length?'ts':
    current?.log.optimizations.length?'opt':'ts'
  const position=()=>cursor[source]
  const max=()=>source==='ts' ? (vibration?59:0) :
    Math.max(0,(source==='opt'?choices.opt?.frames.length:ircFrames.length)-1)
  const fileOf=new Map(entries.map(e=>[e.log,e.file]))
  const sectionAt=index=>source==='opt' ? choices.opt.sections[index] : ircSections[index]
  function onPick(i) {
    if (picked.includes(i)) picked=picked.filter(n => n!==i)
    else picked=picked.length === 2 ? [i] : [...picked,i]
    updateDistance()
  }
  function setReference(base,name) {
    reference=base.length && base[0].id ? {atoms:base,name} : null
    $('reference').textContent=reference ? '参考 · '+name : atoms.length?'缺少原子编号，无法对照':''
    $('ref').disabled=$('bond').disabled=!reference
  }
  function renderAtoms() {
    const patch={atoms}
    let layer
    if (colored && reference) {
      if (!('bonds' in reference)) reference.bonds=inferViewBonds(reference.atoms)
      layer=bondChanges(reference.atoms,atoms,reference.bonds)
      if (layer) {
        patch.bonds=layer.bonds
        patch.bondColors=layer.bondColors
      }
    }
    if (!layer) {
      patch.bondColors=[]
      // 振动始终按平衡结构连线，实测帧根据当前坐标重新推断。
      if (source==='ts' && vibration && !('bonds' in vibration)) vibration.bonds=inferViewBonds(vibration.atoms)
      patch.bonds=source==='ts' ? vibration?.bonds : undefined
    }
    $('bond').setAttribute('aria-pressed',String(colored && !!reference))
    $('legend').hidden=!colored || !reference
    if (colored && reference) {
      const i=layer?.delta.reduce((best,d,k)=>Math.abs(d)>Math.abs(layer.delta[best])?k:best,0)
      const pair=layer?.bonds[i]
      $('change').textContent=!layer?'坐标过密或原子编号不匹配，无法着色。':!pair?'参考帧未推断出可对照的键。':
        '最大变化 · '+pair.map(k=>atoms[k].element+(k+1)).join('–')+'  '+signed(layer.delta[i])+' Å · 按参考帧推断连线'
    }
    updateDistance(patch)
  }

  function updateDistance(patch={}) {
    const labels = picked.length ? atoms.map((a,i) => picked.includes(i) ? a.element+(i+1) : '') : []
    const [a,b] = picked.map(i => atoms[i])
    $('distance').textContent = !a ? '点选两原子测距' : labels[picked[0]] + (!b ? ' · 再选一个' :
      '–'+labels[picked[1]]+'  '+format(Math.hypot(a.x-b.x,a.y-b.y,a.z-b.z))+' Å')
    $('distance').disabled=!a
    view.update({...patch,labels,highlights:picked})
  }
  function chart() {
    coords=plot($('plot'),points,plotPos)
    $('curve').disabled=!coords.length
    $('plot').style.cursor=coords.length?'crosshair':'default'
  }
  function pointInfo() {
    const p=points[plotPos]
    $('point').textContent=p ? (p.direction==='reverse'?'反向 ':'正向 ')+p.index : '—'
    $('coord').textContent=format(p?.coordinate,5)
    $('delta').textContent=format(p?.relative)
    $('source').textContent=p ? [
      p.source+' · 第 '+p.segment+' 段','E = '+format(p.energy,9)+' Hartree',
      p.energyLine ? '能量 '+line(p.energyLine) : '',
      p.geometry.length ? '结构 '+line(p.geometryLine) : '缺少同序坐标，未纳入回放',
      p.coordinateLine ? '反应坐标 '+line(p.coordinateLine) : '',p.summaryLine ? '汇总 '+line(p.summaryLine) : '',
    ].filter(Boolean).join(' · ') : '选择 IRC 日志后，点击曲线可查看指定帧。'
    $('source').title=p?.source ?? ''
    chart()
  }
  function draw(reset=false) {
    const p=points[plotPos]
    const track=choices[source]
    const log=track?.log ?? logs[p?.direction]
    const nextOwner=source==='ts' ? mode?.geometry ?? track :
      source==='irc' && !p?.geometry.length ? p : sectionAt(position()) ?? track
    const progress=(position()+1)+' / '+(max()+1)
    $('position').value=String(position())
    $('position').setAttribute('aria-valuetext',progress)
    let record,caption,missing
    if (source==='ts') {
      record=mode
      atoms=vibration?.at(cursor.ts,Number($('amplitude').value)) ?? atomList(mode?.geometry ?? log?.geometry)
      $('frame').textContent=mode ? (mode.frequency<0?'虚频 ':mode.frequency>0?'实频 ':'零频 ')+
        format(mode.frequency,2)+' cm⁻¹' : '无频率数据'
      caption=vibration ? progress+' 帧 · 按所选峰值缩放的振型示意，非真实热振幅' :
        mode ? '需非零频率与逐原子完整位移，当前振型无法播放。' : '未找到可用频率，请检查最后一段日志。'
      missing='未读到可与频率对应的坐标表'
    } else if (source==='opt') {
      record=track.frames[cursor.opt]
      atoms=atomList(record?.geometry)
      $('frame').textContent=record?.index ? '优化步 '+record.index : '优化结构'
      caption=(record ? progress+' 帧 · ' : '')+jobs[track.status]+(track.optimized?' · 优化已收敛':' · 未确认收敛')
      missing='未找到已确认的优化结构，请检查步号、接受记录和坐标表。'
    } else {
      record=p
      atoms=atomList(p?.geometry,p?.numbered)
      $('frame').textContent=p ? roles[p.direction]+' · 点 '+p.index : '未选择 IRC'
      const direction=logs.reverse ? (logs.forward?'反向末点 → 起点 → 正向末点':'反向末点 → 起点') : '起点 → 正向末点'
      caption=atoms.length ? direction+' · '+progress+' 帧' : ''
      missing=p?'该点缺少同序结构，能量信息仍可查看':'选择 IRC 日志查看轨迹'
      pointInfo()
    }
    $('caption').textContent=caption
    $('origin').textContent=log ? [
      log.source,'第 '+(record?.segment ?? log.segment)+' 段',
      record?.geometryLine ? '结构 '+line(record.geometryLine) : '',
      record?.line ? (source==='ts'?'频率 ':source==='opt'?'优化 ':'路径 ')+line(record.line) : '',
      record?.vectorLine ? '位移 '+line(record.vectorLine) : '',
    ].filter(Boolean).join(' · ') : ''
    $('noFrame').hidden=!!atoms.length
    $('noFrame').textContent=missing
    $('image').disabled=!atoms.length
    const replace=!view || owner!==nextOwner
    if (replace || reset || !atoms.length || !reference) {
      picked=[]
      const first=source==='ts' ? null : nextOwner
      const base=source==='ts' ? vibration?.atoms ?? atoms : atomList(first?.geometry,first?.numbered)
      if (replace) {
        // 只在切换轨迹时绑定相机。以平衡结构或首帧取景，播放中的坐标不参与匹配。
        if (owner && view) cameras.set(owner,view.getCamera())
        owner=nextOwner
        view?.destroy()
        const numbered=first?.numbered!==false
        const afterGap=source==='opt' ? first!==track.frames[0] :
          source==='irc' && first!==ircFrames.find(f=>logs[f.direction]===log)
        const segment=afterGap ? 'gap-'+first.geometryLine :
          record?.segment===log?.segment && !log?.linkIssue ? 'last' : record?.segment
        const bound=base.length && log ? ctx.cameraFor?.(base,fileOf.get(log),{numbered,segment}) ??
          (log===current?.log && numbered && segment==='last' ? {camera:ctx.camera,onCamera:ctx.onCamera} : {}) : {}
        const pivot=bound.homeFrame ?? (bound.onCamera && moleculeFrame(base))
        view=moleculeView($('model'),{atoms,frameAtoms:base,onPick,onView:bound.onView,homeFrame:bound.homeFrame,
          camera:bound.camera?.x!=null ? bound.camera : cameras.get(owner) ?? bound.camera,
          onCamera:bound.onCamera && (camera=>{
            // 当前帧转动可能移动支点。区分对外可同步部分和本轨迹完整相机。
            const {yaw,pitch,roll,x,y,z}=camera
            bound.onCamera(bound.homeFrame || (x===pivot.x && y===pivot.y && z===pivot.z) ? camera : {yaw,pitch,roll})
          })})
      }
      setReference(atoms.length?base:[],source==='ts'?'平衡结构':source==='opt'?
        (first===track.frames[0]?'首帧':'本段首帧') : first?roles[first.direction]+' 点 '+first.index:'')
    }
    renderAtoms()
  }
  function pause() {
    playing=false
    cancelAnimationFrame(raf)
    $('play').textContent='播放'
    $('play').setAttribute('aria-pressed','false')
  }
  function seek(value) {
    cursor[source]=Math.max(0,Math.min(max(),value))
    if (source==='irc') plotPos=ircFrames[cursor.irc]?.plotIndex ?? 0
    draw()
  }
  function tick(time) {
    if (!playing || !root.isConnected || document.hidden) return pause()
    const delay=(source==='ts'?1000/30:180)/Number($('speed').value)
    if (time-previous>=delay) {
      previous=time
      if (source!=='ts' && position()===max()) return pause()
      if (source!=='ts' && sectionAt(position()+1)!==owner) {
        pause()
        $('notice').textContent='下一帧来自另一日志或编号不连续。点击「下一帧」单独查看，参考帧和测距会重置。'
        return
      }
      seek((position()+1)%(max()+1))
    }
    raf=requestAnimationFrame(tick)
  }
  function display(next) {
    pause()
    source=next
    optimizationPanel()
    $('modes').hidden=source!=='ts'
    $('motion').hidden=source==='irc'
    if (tracks[source]) {
      $('motion').replaceChildren(...tracks[source].map((t,i)=>new Option(
        (t.index+1)+' · '+t.log.source+' · 第 '+t.segment+' 段',String(i))))
      $('motion').selectedIndex=tracks[source].indexOf(choices[source])
    }
    for (const tab of ['ts','opt','irc']) $(tab).setAttribute('aria-pressed',String(tab===source))
    $('position').max=String(max())
    for (const key of ['prev','next','play','speed','position']) $(key).disabled=max()===0
    const warnings=source==='opt' ? choices.opt.warnings : source==='ts'?
      (choices.ts?.log.warnings ?? []).filter(s=>!/未确认结构优化收敛/.test(s)) : []
    $('notice').textContent=warnings.join('。')
    updateReview()
    draw(true)
  }
  function updateReview() {
    const ts=logs.ts
    const issue=transitionModeIssue(ts,mode)
    $('review').disabled=$('memo').disabled=!!issue || source!=='ts'
    const target=ts ? ts.source+' · 第 '+ts.segment+' 段' : ''
    $('reviewHint').textContent=issue ? [target,issue].filter(Boolean).join(' · ') :
      target+' · 模式 '+mode.index+' · '+format(mode.frequency,2)+' cm⁻¹'+(source==='ts'?'':'。切回「振动」可编辑。')
    const path=hasRoles(logs)
    $('csv').hidden=!path && !(source==='ts' && mode)
    $('csv').textContent=path?'导出核验 CSV':'导出振动 CSV'
  }
  function chooseMode() {
    mode=choices.ts?.log.modes[Number($('mode').value)]
    vibration=vibrationFrames(mode)
    cursor.ts=0
    $('amplitude').disabled=!vibration
    $('review').selectedIndex=0
    $('memo').value=''
  }
  function loadModes() {
    const options=(choices.ts?.log.modes ?? []).map((m,i)=>new Option(
      (m.frequency<0?'虚频 ':m.frequency>0?'实频 ':'零频 ')+m.index+' · '+format(m.frequency,2)+' cm⁻¹'+
      (m.vectors.length?'':' · 缺少位移'),String(i)))
    $('mode').replaceChildren(...(options.length ? options : [new Option('无频率数据','')]))
    $('mode').disabled=!options.length
    if (logs.ts && choices.ts?.log===logs.ts && logs.ts.imaginary===1)
      $('mode').selectedIndex=logs.ts.modes.findIndex(m=>m.frequency<0)
    chooseMode()
  }
  function verification() {
    const checks=result.checks
    $('summary').textContent='自动检查通过 '+checks.filter(c => c.ok===true).length+' / '+checks.length+' 项 · 振动方向须人工判断'
    $('checks').innerHTML=checkRows(checks)
    const warnings=[...errors,...result.warnings]
    for (const key of keys) {
      const log=logs[key]
      const hint = select(key).nextElementSibling
      hint.textContent=!log ? '未选择' : pathOf(log,key) ? progress(pathOf(log,key)) :
        (jobs[log.status] ?? '状态未知')+' · 虚频 '+(log.imaginary ?? '—')
      hint.title=hint.textContent
      select(key).title=log?.source ?? ''
      if (log) {
        for (const msg of [...(log.warnings ?? []),...(pathOf(log,key)?.warnings ?? [])])
          if (!warnings.some(w => w.includes(msg) || msg.includes(w.split(' · ').at(-1)))) warnings.push(roles[key]+' · '+msg)
      }
    }
    root.querySelector('.pv-warnings').textContent=[...new Set(warnings)].join('\n')
    $('details').innerHTML=Array.from(taskRows(logs)).filter(([,name,log]) => log).map(([key,name,log]) => {
      const path=pathOf(log,key)
      const details=[jobs[log.status],log.method,log.basis,
        '电荷 '+(log.charge ?? '—'),'多重度 '+(log.multiplicity ?? '—'),
        path ? progress(path) : (log.optimized ? '优化已收敛' : '优化待核实'),
        path ? (path.endpoint ? '末点 '+path.endpoint.index : '无末点') : '虚频数 '+(log.imaginary ?? '—'),
        (path ? '末点 E = '+format(path.endpoint?.energy,9) : 'E = '+format(log.energy,9))+' Hartree',
      ].filter(Boolean)
      return `<div class="pv-log"><strong>${name} · ${escape(log.source)}</strong>
        <p>${escape(details.join(' · '))}</p><code>${escape(log.route)}</code>
        ${Object.values({...log.evidence,...path?.evidence}).filter(v => v?.line && v.text).map(v =>
          '<div>'+line(v.line)+' · '+escape(v.text)+'</div>').join('')}</div>`
    }).join('')
  }
  function update() {
    const previousTS=logs?.ts
    const next=Object.fromEntries(keys.map(key => [key,selected(key)?.log ?? null]))
    $('history').replaceChildren()
    for (const dir of directions) {
      const final=selected(dir+'End')
      if (!final) {
        series.delete(dir)
        continue
      }
      const item=historyFor(dir,final)
      next[dir+'History']=item.prior.map(e=>e?.log ?? null)
      if (item.prior.length || endpoints.length>1) $('history').append(historyPanel(dir,item))
    }
    result=analyzePath(next)
    logs=next
    points=result.points.map((p,plotIndex)=>({...p,plotIndex}))
    ircFrames=points.filter((p,i)=>p.geometry.length && !(p.index===0 && points[i-1]?.index===0 &&
      logs.forward===logs.reverse && points[i-1].geometry===p.geometry))
    ircSections=trajectorySections(ircFrames,p=>logs[p.direction])
    cursor.irc=0
    plotPos=ircFrames[0]?.plotIndex ?? 0
    if (previousTS!==logs.ts) {
      if (logs.ts) choices.ts=tracks.ts.find(t=>t.log===logs.ts)
      loadModes()
    }
    $('ts').disabled=!tracks.ts.length
    $('opt').disabled=!tracks.opt.length
    $('irc').disabled=!points.length
    root.classList.toggle('pv-single',!hasRoles(logs))
    root.classList.toggle('pv-plain',!entries.some(e=>e.log.kind==='irc' || accepts(e.log,'ts') || e.key))
    verification()
    const tab=$(preferred).disabled ? ['ts','opt','irc'].find(k=>!$(k).disabled) : preferred
    if (tab!=='irc') pointInfo()
    display(tab ?? 'ts')
  }
  function match() {
    const grouped = keys.map(selected).filter(Boolean)
    const groups = new Set(grouped.map(e => e.group))
    if (groups.size!==1 || groups.has(null)) return ctx.notify('请先选择一份带有同组前缀的 TS 或 IRC 日志，再匹配其余任务。')
    let count=0
    for (const key of keys) {
      if (selected(key) && (!key.endsWith('End') || manualRoles.has(key))) continue
      const candidate=latest(grouped[0].group,key)
      if (!candidate || candidate===selected(key)) continue
      select(key).value=String(candidate.index)
      count++
    }
    if (count) update()
    ctx.notify(count ? '按同组文件名匹配了 '+count+' 项，请核对任务和端点对应关系。' : '没有可唯一匹配的新项，请核对已选日志。')
  }
  $('count').textContent=entries.length+' 份候选日志'+(ctx.file && !current?' · 当前日志无可用轨迹，正在回放其他日志':'')
  const anchor=current ?? (entries.length===1 ? entries[0] : null)
  for (const key of keys) {
    const input=select(key)
    const options=entries.filter(e => accepts(e.log,key))
    input.replaceChildren(new Option(options.length ? '选择任务' : '本批暂无',''),
      ...options.map(e => new Option((e.index+1)+' · '+e.name,String(e.index))))
    input.disabled=!options.length
    if (anchor && accepts(anchor.log,key) && (!key.endsWith('End') || anchor.key===key) &&
        !(key==='ts' && anchor.key?.endsWith('End'))) input.value=String(anchor.index)
    input.onchange=() => {
      if (selected(key)) manualRoles.add(key)
      else manualRoles.delete(key)
      if (key==='ts') preferred='ts'
      if (key==='forward' || key==='reverse') preferred='irc'
      update()
    }
  }
  root.querySelector('.pv-batch').textContent='匹配同组优先选末次重试，保留手选端点。请核对正反方向和下方逐段证据。'
  $('match').onclick=match
  $('motion').onchange=() => {
    choices[source]=tracks[source][$('motion').selectedIndex]
    cursor[source]=0
    if (source==='ts') loadModes()
    display(source)
  }
  $('mode').onchange=() => { chooseMode(); display('ts') }
  $('amplitude').onchange=() => { pause(); draw(true) }
  $('distance').onclick=() => { picked=[]; updateDistance() }
  $('ref').onclick=() => {
    pause()
    setReference(atoms,'第 '+(position()+1)+' 帧')
    colored=true
    renderAtoms()
  }
  $('bond').onclick=() => { colored=!colored; renderAtoms() }
  for (const tab of ['ts','opt','irc']) $(tab).onclick=()=>display(preferred=tab)
  $('position').oninput=event => { pause(); seek(event.target.valueAsNumber) }
  $('prev').onclick=() => { pause(); seek((position()+max())%(max()+1)) }
  $('next').onclick=() => { pause(); seek((position()+1)%(max()+1)) }
  $('play').onclick=() => {
    if (playing) return pause()
    if (source!=='ts' && position()===max()) seek(0)
    playing=true
    previous=performance.now()
    $('play').textContent='暂停'
    $('play').setAttribute('aria-pressed','true')
    raf=requestAnimationFrame(tick)
  }
  $('plot').onclick=event => {
    if (!coords.length) return
    const distance = p => Math.hypot(p.x-event.offsetX,p.y-event.offsetY)
    plotPos=coords.reduce((near,p) => distance(p)<distance(near) ? p : near).i
    const index=ircFrames.findIndex(p=>p.plotIndex>=plotPos)
    cursor.irc=index<0?Math.max(0,ircFrames.length-1):index
    preferred='irc'
    if (source!=='irc') display('irc')
    else { pause(); draw() }
  }
  $('image').onclick=guard(() => {
    pause()
    view.update({})
    const name=source==='ts'? (mode?'mode-'+mode.index+'-'+cursor.ts:'structure') :
      source==='opt'?'Opt-'+choices.opt.segment+'-'+(cursor.opt+1):
      'IRC-'+points[plotPos].direction+'-'+points[plotPos].index
    return ctx.saveImage(name+'.png',view.canvas)
  })
  $('curve').onclick=guard(() => { pause();chart();return ctx.saveImage('IRC-energy.png',$('plot')) })
  $('csv').onclick=guard(() => ctx.exportText(hasRoles(logs)?'reaction-path.csv':'vibration.csv',
    pathCSV({logs,result,mode,review:$('review').value,memo:$('memo').value})))
  update()
  const resize=new ResizeObserver(chart)
  resize.observe($('plot'))
  return () => {
    pause()
    resize.disconnect()
    view.destroy()
    root.remove()
  }
}
