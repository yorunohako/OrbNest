import { parsePathLog, analyzePath } from './path-analysis.mjs'
import { moleculeView } from './research-molecule.mjs'
import { ELEMENTS } from './molecule.mjs'

const roles = {ts:'过渡态',reverse:'反向 IRC',forward:'正向 IRC',reverseEnd:'反向端点',forwardEnd:'正向端点'}
const jobs = {normal:'正常结束',error:'异常结束',interrupted:'未结束'}
const reviewLabels = ['待核查','符合预期','不符合预期','无法判断']
const format = (n,k=3) => Number.isFinite(n) ? n.toFixed(k) : '—'
const escape = s => String(s ?? '').replace(/[&<>"']/g,c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c])
const line = n => Number.isInteger(n) && n > 0 ? '第 '+n+' 行' : ''
const label = ok => ok === true ? '通过' : ok === false ? '未通过' : '待核实'
const pathOf = (log,key) => log?.paths?.find(p => p.direction === key)

// 同名的 output.log 由上级作业目录区分。文件名只用于候选配对，不作为化学校验依据。
export function describePath(path) {
  const parts = path.split(/[\\/]/)
  const file = parts.pop()
  const generic = /^(?:output|job|input|gaussian|g16)\.(?:log|out)$/i.test(file) && parts.length
  const name = generic ? parts.pop() : file.replace(/\.(?:log|out)$/i,'')
  const m = name.match(/^(.+?)[_ .-](?:TS(?:[_ .-]optfreq)?|IRC[_ .-](forward|reverse)([_ .-]endpoint(?:[_ .-]optfreq)?)?)$/i)
  const key = m ? (m[2] ? m[2].toLowerCase() + (m[3] ? 'End' : '') : 'ts') : null
  return {name:generic ? name + '/' + file : file, group:m ? [...parts,m[1]].join('/').toLowerCase() : null,key}
}

function accepts(log,key) {
  if (key === 'ts') return log.kind === 'ts' || (log.kind === 'minimum' && log.imaginary > 0)
  if (key.endsWith('End')) return log.kind === 'minimum'
  return !!pathOf(log,key)
}

function catalog(ctx) {
  const files = [...(ctx.files ?? [])]
  if (ctx.file && !files.some(f => f.path === ctx.file.path && f.text === ctx.file.text)) files.unshift(ctx.file)
  const entries = [], errors = []
  let current
  for (const file of files) {
    const info = describePath(file.path)
    try {
      const log = parsePathLog(file.text,info.name)
      if (!Object.keys(roles).some(key => accepts(log,key))) continue
      const entry = {...info,log,index:entries.length}
      entries.push(entry)
      if (file.path === ctx.file?.path && file.text === ctx.file.text) current = entry
    } catch (error) { errors.push(info.name+' · '+error.message) }
  }
  return {entries,current,errors}
}

function atomList(geometry) {
  if (!Array.isArray(geometry) || !geometry.length || geometry.some(a =>
    !Array.isArray(a) || !ELEMENTS[a[0]] || ![a[1],a[2],a[3]].every(Number.isFinite))) return []
  return geometry.map(([number,x,y,z]) => ({element:ELEMENTS[number],x,y,z}))
}

// 用归一化振型做可视化，幅度表示位移最大的原子的峰值，不推断实际热振幅。
function displacement(atoms,mode) {
  const vectors = mode?.vectors
  if (!atoms.length || !Array.isArray(vectors) || atoms.length !== vectors.length ||
      vectors.some(v => !Array.isArray(v) || v.length !== 3 || !v.every(Number.isFinite))) return null
  const max = vectors.reduce((m,v) => Math.max(m,Math.hypot(...v)),0)
  if (!Number.isFinite(max) || !max) return null
  return vectors.map(v => v.map(n => n/max))
}

function frame(atoms,vectors,amplitude) {
  if (!vectors || amplitude === 0) return atoms
  return atoms.map(({element,x,y,z},i) => ({
    element,x:x+amplitude*vectors[i][0],y:y+amplitude*vectors[i][1],z:z+amplitude*vectors[i][2],
  }))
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
  ]]
  for (const [key,name] of Object.entries(roles)) {
    const log = logs[key]
    const path = pathOf(log,key)
    const detail = !log ? '' : path ? progress(path) : '虚频数 '+(log.imaginary ?? '未知')
    const row=['任务',name,log?.source,log ? jobs[log.status] : '未选择',detail]
    if (path?.evidence?.limit) row[16]=path.evidence.limit.line
    rows.push(row)
  }
  for (const p of result.points) rows.push(['IRC',roles[p.direction],p.source,'','',p.index,p.coordinate,
    p.energy,p.relative,p.geometryLine,p.energyLine,p.coordinateLine,null,null,null,p.summaryLine])
  rows.push(['振动方向','人工核查',logs.ts?.source,review,memo,,,,,,,,mode?.frequency,mode?.line,mode?.vectorLine])
  for (const c of result.checks) rows.push(['自动核验',c.label,'',label(c.ok),c.detail])
  for (const warning of result.warnings) rows.push(['提示','','','待核实',warning])
  return '\ufeff' + rows.map(row => Array.from({length:rows[0].length},(_,i) => cell(row[i])).join(',')).join('\r\n') + '\r\n'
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
    <h2>反应路径</h2><small data-pv="count"></small><span></span>
    <button type="button" data-pv="match" title="按同一目录中具有相同前缀的任务名补齐空项">匹配同组</button>
    <button type="button" data-pv="csv">导出核验 CSV</button>
  </div>
  <div class="pv-roles">${Object.entries(roles).map(([key,name]) => `
    <label>${name}<select data-role="${key}" aria-label="${name}日志"></select><small></small></label>`).join('')}</div>
  <p class="pv-batch"></p>
  <div class="pv-panes">
    <section class="pv-scene">
      <div class="pv-bar"><div class="pv-tabs"><button type="button" data-pv="ts">虚频振动</button>
        <button type="button" data-pv="irc">IRC 轨迹</button></div><span></span>
        <button type="button" data-pv="image">保存当前帧</button></div>
      <div class="pv-stage"><div data-pv="model"></div><p data-pv="noFrame"></p></div>
      <div class="pv-bar pv-readout"><strong data-pv="frame"></strong><span></span>
        <button type="button" data-pv="distance" title="点选两个原子可测距，点击此处清空"></button></div>
      <div class="pv-bar pv-player">
        <button type="button" data-pv="prev" aria-label="上一帧">‹</button><button type="button" data-pv="play">播放</button>
        <button type="button" data-pv="next" aria-label="下一帧">›</button>
        <input type="range" min="0" step="1" data-pv="position" aria-label="当前帧">
        <select data-pv="speed" aria-label="播放速度"><option value=".5">0.5×</option><option selected value="1">1×</option><option value="2">2×</option></select>
      </div>
      <div data-pv="modes" class="pv-bar"><select aria-label="虚频模式" data-pv="mode"></select>
        <label>峰值 <select aria-label="振动峰值" data-pv="amplitude"><option value=".15">0.15 Å</option>
        <option value=".35" selected>0.35 Å</option><option value=".6">0.60 Å</option></select></label></div>
      <small class="pv-caption" data-pv="caption"></small>
    </section>
    <section class="pv-profile">
      <div class="pv-bar"><h3>IRC 相对电子能</h3><span></span><button type="button" data-pv="curve">保存曲线</button></div>
      <canvas data-pv="plot" aria-label="IRC 能量随反应坐标变化，点击曲线可定位轨迹帧"></canvas>
      <div class="pv-metrics">
        <div>轨迹点<b data-pv="point"></b></div><div>反应坐标<b data-pv="coord"></b></div><div>ΔE (kJ/mol)<b data-pv="delta"></b></div>
      </div>
      <small class="pv-caption" data-pv="source"></small>
      <div class="pv-bar pv-review"><h3>振动方向核查</h3><span></span>
        <select aria-label="振动方向核查" data-pv="review">${reviewLabels.map(s => '<option>'+s+'</option>').join('')}</select></div>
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
    root.innerHTML='<div class="pv-empty"><h2>反应路径</h2><p>载入过渡态频率、IRC 或端点优化日志，可逐项检查振动与路径。</p><small></small></div>'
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
  let result,logs,points,mode,tsAtoms,vectors,source,tsPos=0,pos=0,coords=[],atoms=[],picked=[]
  let playing=false,raf=0,previous=0
  let preferred = current?.log.kind === 'irc' ? 'irc' : 'ts'
  const view = moleculeView($('model'),{onPick(i) {
    if (picked.includes(i)) picked=picked.filter(n => n!==i)
    else picked=picked.length === 2 ? [i] : [...picked,i]
    updateDistance()
  }})
  const isTS = () => source==='ts'
  const position = () => isTS() ? tsPos : pos
  const max = () => isTS() ? 59 : Math.max(0,points.length-1)

  function updateDistance(patch={}) {
    const labels = picked.length ? atoms.map((a,i) => picked.includes(i) ? a.element+(i+1) : '') : []
    const [a,b] = picked.map(i => atoms[i])
    $('distance').textContent = !a ? '点选两原子测距' : labels[picked[0]] + (!b ? ' · 再选一个' :
      '–'+labels[picked[1]]+'  '+format(Math.hypot(a.x-b.x,a.y-b.y,a.z-b.z))+' Å')
    $('distance').disabled=!a
    view.update({...patch,labels,highlights:picked})
  }
  function chart() {
    coords=plot($('plot'),points,pos)
    $('curve').disabled=!coords.length
    $('plot').style.cursor=coords.length?'crosshair':'default'
  }
  function pointInfo() {
    const p = points[pos]
    $('point').textContent=p ? (p.direction==='reverse'?'反向 ':'正向 ')+p.index : '—'
    $('coord').textContent=format(p?.coordinate,5)
    $('delta').textContent=format(p?.relative)
    $('source').textContent=p ? [
      'E = '+format(p.energy,9)+' Hartree',p.energyLine ? '能量 '+line(p.energyLine) : '',
      p.geometryLine ? '结构 '+line(p.geometryLine) : '未读到坐标表',p.summaryLine ? '汇总 '+line(p.summaryLine) : '',
    ].filter(Boolean).join(' · ') : '选择 IRC 日志后，点击曲线可查看指定帧。'
    $('source').title = p?.source ?? ''
    chart()
  }
  function draw(reset=false) {
    $('position').value=String(position())
    $('position').setAttribute('aria-valuetext', (position()+1)+' / '+(max()+1))
    const p=points[pos]
    if (isTS()) {
      const shift=Number($('amplitude').value)*Math.sin(tsPos*Math.PI/30)
      atoms=frame(tsAtoms,vectors,shift)
      $('frame').textContent=mode ? format(mode.frequency,2)+' cm⁻¹' : logs.ts ? '过渡态结构' : '未选择过渡态'
      $('caption').textContent=mode && vectors ? '位移按所选峰值缩放 · '+line(mode.vectorLine || mode.line)+' · 双击复位视角' :
        mode ? '缺少完整振型位移，无法播放。' : '虚频模式需包含负频率与对应原子位移。'
    } else {
      atoms=atomList(p?.geometry)
      $('frame').textContent=p ? roles[p.direction]+' · 点 '+p.index : '未选择 IRC'
      const direction = logs.reverse ? (logs.forward ? '反向末点 → 起点 → 正向末点' : '反向末点 → 起点') : '起点 → 正向末点'
      $('caption').textContent=p ? direction+' · '+(pos+1)+' / '+points.length+' 帧 · 连线按距离推断' : ''
      pointInfo()
    }
    $('noFrame').hidden=!!atoms.length
    $('noFrame').textContent=isTS() ? (logs.ts ? '日志未提供可用的频率坐标' : '选择过渡态频率日志查看振动') :
      (p ? '该点缺少可用结构，能量信息仍可查看' : '选择 IRC 日志查看轨迹')
    $('image').disabled=!atoms.length
    if (reset) view.update({atoms:[]})
    if (picked.some(i => !atoms[i])) picked=[]
    // TS 沿平衡结构的振型往复，IRC 则按每个实测点重新推断连线。
    updateDistance(isTS() ? {atoms} : {atoms,bonds:undefined})
  }
  function pause() {
    playing=false
    cancelAnimationFrame(raf)
    $('play').textContent='播放'
    $('play').setAttribute('aria-pressed','false')
  }
  function seek(value) {
    const index=Math.max(0,Math.min(max(),value))
    if (isTS()) tsPos=index
    else pos=index
    draw()
  }
  function tick(time) {
    if (!playing || !root.isConnected || document.hidden) return pause()
    const delay=(isTS()?1000/30:130)/Number($('speed').value)
    if (time-previous>=delay) {
      previous=time
      if (!isTS() && pos===max()) return pause()
      seek((position()+1)%(max()+1))
    }
    raf=requestAnimationFrame(tick)
  }
  function display(next) {
    pause()
    source=next
    picked=[]
    $('modes').hidden=!isTS()
    $('ts').setAttribute('aria-pressed',String(isTS()))
    $('irc').setAttribute('aria-pressed',String(!isTS()))
    $('position').max=String(max())
    const enabled=isTS() ? !!vectors : points.length>1
    for (const key of ['prev','next','play','speed','position']) $(key).disabled=!enabled
    draw(true)
  }
  function review() {
    $('review').selectedIndex=0
    $('memo').value=''
    $('review').disabled=$('memo').disabled=!vectors
  }
  function chooseMode() {
    mode=logs.ts?.modes?.[Number($('mode').value)]
    if (!(mode?.frequency<0)) mode=null
    vectors=displacement(tsAtoms,mode)
    tsPos=0
    $('amplitude').disabled=!vectors
  }
  function verification() {
    const checks=result.checks
    $('summary').textContent='自动检查通过 '+checks.filter(c => c.ok===true).length+' / '+checks.length+' 项 · 振动方向须人工判断'
    $('checks').innerHTML=checks.map(c => `<div class="pv-check">
      <strong>${escape(c.label)}</strong><b class="${c.ok===true?'ok':c.ok===false?'bad':''}">${label(c.ok)}</b>
      <span>${escape(c.detail)}</span></div>`).join('')
    const warnings=[...errors,...result.warnings]
    for (const [key,log] of Object.entries(logs)) {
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
    $('details').innerHTML=Object.entries(logs).filter(([,log]) => log).map(([key,log]) => {
      const path=pathOf(log,key)
      const details=[jobs[log.status],log.method,log.basis,
        '电荷 '+(log.charge ?? '—'),'多重度 '+(log.multiplicity ?? '—'),
        path ? progress(path) : (log.optimized ? '优化已收敛' : '优化待核实'),
        path ? (path.endpoint ? '末点 '+path.endpoint.index : '无末点') : '虚频数 '+(log.imaginary ?? '—'),
        (path ? '末点 E = '+format(path.endpoint?.energy,9) : 'E = '+format(log.energy,9))+' Hartree',
      ].filter(Boolean)
      return `<div class="pv-log"><strong>${roles[key]} · ${escape(log.source)}</strong>
        <p>${escape(details.join(' · '))}</p><code>${escape(log.route)}</code>
        ${Object.values({...log.evidence,...path?.evidence}).filter(v => v?.line && v.text).map(v =>
          '<div>'+line(v.line)+' · '+escape(v.text)+'</div>').join('')}</div>`
    }).join('')
  }
  function update() {
    const previousTS=logs?.ts
    const next=Object.fromEntries(keys.map(key => [key,selected(key)?.log ?? null]))
    result=analyzePath(next)
    logs=next
    points=result.points
    pos=0
    tsAtoms=atomList(logs.ts?.geometry)
    if (!previousTS || logs.ts!==previousTS) {
      const options=(logs.ts?.modes ?? []).flatMap((m,i) => m.frequency<0 ?
        [new Option('模式 '+m.index+' · '+format(m.frequency,2)+' cm⁻¹',String(i))] : [])
      $('mode').replaceChildren(...(options.length ? options : [new Option('无虚频数据','')]))
      $('mode').disabled=!options.length
      chooseMode()
      review()
    }
    $('ts').disabled=!logs.ts && !!points.length
    $('irc').disabled=!points.length
    verification()
    const showIRC=points.length && (preferred==='irc'||!logs.ts)
    if (!showIRC) pointInfo()
    display(showIRC ? 'irc' : 'ts')
  }
  function match() {
    const grouped = keys.map(selected).filter(Boolean)
    const groups = new Set(grouped.map(e => e.group))
    if (groups.size!==1 || groups.has(null)) return ctx.notify('请先选择一份带有同组前缀的 TS 或 IRC 日志，再匹配其余任务。')
    let count=0
    for (const key of keys) {
      if (selected(key)) continue
      const options=entries.filter(e => e.group===grouped[0].group && e.key===key && accepts(e.log,key))
      if (options.length!==1) continue
      select(key).value=String(options[0].index)
      count++
    }
    if (count) update()
    ctx.notify(count ? '按同组文件名补齐 '+count+' 项，请核对任务和端点对应关系。' : '没有可唯一匹配的空项，请手动选择日志。')
  }
  $('count').textContent=entries.length+' 份候选日志'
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
      if (key==='ts') preferred='ts'
      if (key==='forward' || key==='reverse') preferred='irc'
      update()
    }
  }
  root.querySelector('.pv-batch').textContent='匹配同组仅按文件名补齐空项。正向和反向以日志为准，请核对哪一端对应反应物。'
  $('match').onclick=match
  $('mode').onchange=() => { chooseMode(); review(); display('ts') }
  $('amplitude').onchange=() => draw()
  $('distance').onclick=() => { picked=[]; updateDistance() }
  $('ts').onclick=() => display(preferred='ts')
  $('irc').onclick=() => display(preferred='irc')
  $('position').oninput=event => { pause(); seek(event.target.valueAsNumber) }
  $('prev').onclick=() => { pause(); seek((position()+max())%(max()+1)) }
  $('next').onclick=() => { pause(); seek((position()+1)%(max()+1)) }
  $('play').onclick=() => {
    if (playing) return pause()
    if (!isTS() && pos===max()) seek(0)
    playing=true
    previous=performance.now()
    $('play').textContent='暂停'
    $('play').setAttribute('aria-pressed','true')
    raf=requestAnimationFrame(tick)
  }
  $('plot').onclick=event => {
    if (!coords.length) return
    const distance = p => Math.hypot(p.x-event.offsetX,p.y-event.offsetY)
    pos=coords.reduce((near,p) => distance(p)<distance(near) ? p : near).i
    preferred='irc'
    if (isTS()) display('irc')
    else { pause(); draw() }
  }
  $('image').onclick=guard(() => {
    pause()
    view.update({})
    return ctx.saveImage(isTS() ? (mode ? 'TS-mode-'+mode.index+'-'+tsPos+'.png' : 'TS.png') :
      'IRC-'+points[pos].direction+'-'+points[pos].index+'.png',view.canvas)
  })
  $('curve').onclick=guard(() => { pause();chart();return ctx.saveImage('IRC-energy.png',$('plot')) })
  $('csv').onclick=guard(() => ctx.exportText('reaction-path.csv',pathCSV({logs,result,mode,review:$('review').value,memo:$('memo').value})))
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
