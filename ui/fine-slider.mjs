const conditions = {
  temperature: ['温度', 'K', 200, 400, .01],
  pressure: ['压力', 'atm', .1, 5, .001],
  scale: ['频率缩放', '', .8, 1.2, .0001],
}

// 窗口只约束拖动。保留可精确手输的域外值，不把它写成最邻近的端点。
export function thermalBounds(key, value) {
  const [, , min, max, step] = conditions[key]
  if (!(value > 0)) throw Error('请输入正数。')
  if (value >= min && value <= max) return { min, max, step }
  const radius = Math.min((max-min)/2, value/2)
  return { min:value-radius, max:value+radius, step:Math.min(step, radius/100) }
}

export function thermalSlider(input, key, options) {
  const [label, unit] = conditions[key]
  // ReadIsotopes 的附加段只接受小数，低压微调时也保持这种写法。
  const decimal = value => String(value).replace(/^(\d)\.?(\d*)e-(\d+)$/,
    (_,lead,digits,power) => '0.' + '0'.repeat(power-1) + lead + digits)
  return fineSlider(input, { label, unit, format:decimal, bounds:value => thermalBounds(key,value), ...options })
}

export function geometryBounds(count, value) {
  if (count === 2) {
    if (!(value > 0)) throw Error('键长必须大于 0 Å。')
    const radius = Math.min(.5, value/2)
    return { min:value-radius, max:value+radius, step:Math.min(.001, radius/100) }
  }
  if (count === 3 && (value <= 0 || value > 180)) throw Error('键角须大于 0° 且不超过 180°。')
  if (count === 4 && Math.abs(value) > 180) throw Error('二面角须在 −180° 至 180° 之间。')
  const min = count === 3 ? Math.min(value,.01) : -180
  return { min:Math.max(min,value-30), max:Math.min(180,value+30), step:.01 }
}

export function scanBounds(key, count, value) {
  if (key === 'steps') {
    if (!Number.isSafeInteger(value) || value < 1) throw Error('步数须为正整数。')
    const max = value <= 100 ? 100 : Math.min(Number.MAX_SAFE_INTEGER,value+50)
    return { min:max-99, max, step:1 }
  }
  if (!value) throw Error('步长须为非零数值。')
  const radius = count === 2 ? .1 : 10
  const center = Math.abs(value) <= radius ? 0 : value
  return { min:center-radius, max:center+radius, step:radius/100, nonzero:true }
}

const clean = n => Number.isInteger(n) ? n : Number(n.toPrecision(13))
const clamp = (n, min, max) => Math.max(min, Math.min(max,n))
let nextId = 0

// 输入框仍是唯一写入入口。默认手势只改显示，释放后派发一次 input。
// 网格的实时预览另用 live，撤回时用原始字符串发出取消事件。
export function fineSlider(input, {
  label, unit = '', bounds, validate, fallback, live = false, onCommit, row, format = String,
}) {
  const field = document.createElement('span')
  field.className = 'fine-field'
  if (row) row.before(field)
  else {
    input.before(field)
    row = document.createElement('span')
    row.append(input)
  }
  row.classList.add('fine-row')
  const suffix = row.querySelector('small') ?? document.createElement('small')
  const toggle = document.createElement('button')
  toggle.type = 'button'
  toggle.className = 'fine-toggle'
  toggle.title = '微调' + label
  toggle.setAttribute('aria-label',toggle.title)
  toggle.setAttribute('aria-expanded','false')
  const track = document.createElement('span')
  track.className = 'fine-track'
  track.id = 'fine-' + ++nextId
  track.hidden = true
  toggle.setAttribute('aria-controls',track.id)
  const range = document.createElement('input')
  range.type = 'range'
  range.setAttribute('aria-label',label + '微调')
  const ends = document.createElement('span')
  ends.className = 'fine-ends'
  const left = document.createElement('span'), right = document.createElement('span')
  ends.append(left,right)
  const note = document.createElement('span')
  note.className = 'fine-note'
  note.id = track.id + '-note'
  range.setAttribute('aria-describedby',note.id)
  track.append(range,ends,note)
  const action = row.querySelector('button')
  row.insertBefore(suffix,action)
  row.insertBefore(toggle,action)
  field.append(row,track)

  let drag, windowBounds, sending = false
  const lifetime = new AbortController()
  const listen = (target,type,fn) => target.addEventListener(type,fn,{signal:lifetime.signal})
  const locked = () => input.readOnly || input.matches(':disabled') || !!input.closest('[inert]')
  const withUnit = value => String(value) + (suffix.hidden ? '' : ' ' + suffix.textContent)
  function display(value) {
    range.value = String(value)
    range.setAttribute('aria-valuetext',withUnit(value))
    const percent = (range.valueAsNumber - +range.min) / (+range.max - +range.min)
    range.style.setProperty('--fine-progress',100*percent+'%')
  }
  function refresh() {
    endDrag()
    toggle.disabled = input.readOnly || input.disabled
    suffix.textContent = typeof unit === 'function' ? unit() : unit
    suffix.hidden = !suffix.textContent
    if (track.hidden) return
    windowBounds = null
    try {
      if (input.validity.badInput || input.getAttribute('aria-invalid') === 'true') throw Error('请先修正输入。')
      const raw = input.value || (typeof fallback === 'function' ? fallback() : fallback)
      if (raw == null || !String(raw).trim() || !Number.isFinite(Number(raw))) throw Error('请先输入有效数值。')
      validate?.(String(raw))
      const value = Number(raw)
      const limits = bounds(value)
      const [min,max,step] = [limits.min,limits.max,limits.step].map(clean)
      if (![min,max,step].every(Number.isFinite) || !(max > min && step > 0))
        throw Error('该数值超出微调范围，请直接输入。')
      windowBounds = {min,max,step,value,nonzero:limits.nonzero}
      range.min = min
      range.max = max
      range.step = step
      display(value)
      left.textContent = withUnit(min)
      right.textContent = withUnit(max)
      note.textContent = limits.message || ''
    } catch (error) {
      note.textContent = error.message
    }
    range.hidden = ends.hidden = !windowBounds
    range.disabled = !windowBounds || toggle.disabled
  }

  function emit(type,detail) {
    sending = true
    try { input.dispatchEvent(new CustomEvent(type,{bubbles:true,detail})) }
    finally { sending = false }
  }
  function endDrag() {
    if (!drag) return
    const {id,watch} = drag
    drag = null
    watch.abort()
    if (range.hasPointerCapture(id)) range.releasePointerCapture(id)
  }
  function cancel() {
    if (!drag) return
    const {original,last} = drag
    endDrag()
    if (input.value === last && last !== original) {
      input.value = original
      if (live && input.isConnected) emit('input','cancel')
    }
    refresh()
  }
  function commit(value, original, sent) {
    if (Number(original) === value && original !== '') {
      display(value)
      return
    }
    if (windowBounds.nonzero && !value) {
      input.value = original
      refresh()
      note.textContent = '步长须为非零数值，已保留原值。'
      return
    }
    if (windowBounds.nonzero) note.textContent = ''
    windowBounds.value = value
    input.value = format(value)
    display(value)
    if (!sent) emit('input','commit')
    emit('change','commit')
    onCommit?.()
  }
  function move(event, finish = false) {
    if (event.pointerId !== drag?.id) return
    if (locked() || !input.isConnected || input.value !== drag.last) return cancel()
    const {min,max,step,value} = windowBounds
    const {original,start,offset,x,width} = drag
    const position = clamp((event.clientX-x-offset)/width,0,1)
    const tick = Math.round(position*(max-min)/step)
    const atOrigin = event.clientX === start && drag.thumb
    const next = atOrigin ? value : position === 1 ? max : clamp(clean(min+tick*step),min,max)
    const raw = atOrigin || (original !== '' && next === Number(original)) ? original : format(next)
    if (raw !== drag.last) {
      input.value = drag.last = raw
      display(next)
      if (live) emit('input','preview')
    }
    if (!finish || !drag) return
    endDrag()
    if (raw === original) return
    commit(next,original,live)
  }
  listen(range,'pointerdown',event => {
    event.preventDefault()
    if (event.button !== 0 || !event.isPrimary || drag || locked() || !windowBounds) return
    range.focus({preventScroll:true})
    const box = range.getBoundingClientRect()
    const x = box.left + 7, width = Math.max(1,box.width-14)
    const offset = event.clientX - x - width*(range.valueAsNumber- +range.min)/(+range.max- +range.min)
    const thumb = Math.abs(offset) <= 7
    const watch = new AbortController()
    drag = {id:event.pointerId, original:input.value, last:input.value, start:event.clientX,
      thumb, offset:thumb ? offset : 0, x, width, watch}
    range.setPointerCapture(event.pointerId)
    window.addEventListener('blur',cancel,{signal:watch.signal})
    document.addEventListener('visibilitychange',cancel,{signal:watch.signal})
    // 换项目移除节点后，浏览器会把丢失捕获事件发给 document。
    document.addEventListener('lostpointercapture',e => {
      if (!range.isConnected && e.pointerId === drag?.id) endDrag()
    },{signal:watch.signal})
    move(event)
  })
  listen(range,'pointermove',event => move(event))
  listen(range,'pointerup',event => move(event,true))
  for (const type of ['pointercancel','lostpointercapture']) listen(range,type,event => {
    if (event.pointerId === drag?.id) cancel()
  })
  listen(range,'blur',cancel)
  listen(range,'keydown',event => {
    if (!drag) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      cancel()
    } else if (event.key !== 'Tab') event.preventDefault()
  })
  // 保留原生键盘与辅助功能事件。避免外层表单收到无字段名的重复事件。
  listen(range,'input',event => {
    event.stopPropagation()
    if (drag || locked() || !windowBounds) return
    // 按方向键跨过不允许的零步长，仍可在同一根滑杆上切换正负方向。
    const value = windowBounds.nonzero && !range.valueAsNumber ?
      -Math.sign(windowBounds.value)*windowBounds.step : range.valueAsNumber
    commit(value,input.value,false)
  })
  listen(range,'change',event => event.stopPropagation())
  listen(input,'input',() => { if (!sending) refresh() })
  listen(toggle,'click',() => {
    cancel()
    track.hidden = !track.hidden
    toggle.setAttribute('aria-expanded',String(!track.hidden))
    refresh()
  })
  refresh()
  return {range,refresh,cancel,destroy() { endDrag(); lifetime.abort() }}
}
