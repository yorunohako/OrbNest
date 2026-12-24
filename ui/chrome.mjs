import { windowAction } from './desktop.mjs'

const $ = selector => document.querySelector(selector)
const widthsKey = 'orbnest.widths.v1'
const minimum = {nav:170, steps:180, params:280}
const maximum = {nav:300, steps:360, params:520}
const labels = {nav:'导航栏', steps:'步骤栏', params:'参数栏'}
const defaultWidth = key => parseInt(getComputedStyle(document.documentElement).getPropertyValue('--' + key))
let preferences = {}
let saveWidths
let drag

// 窄屏只调整显示值。两个右栏合并时共用参数栏的宽度，步骤栏保留原设置。
function layoutWidths() {
  cancelDrag()
  const shell = $('#shell')
  const editor = $('#dialog[open] .pane-widths')
  const compact = matchMedia('(max-width:1080px)').matches
  const share = compact ? {nav:.36, steps:0, params:.64} : {nav:.26, steps:.32, params:.42}
  const spare = Math.max(0, shell.clientWidth - 380 - minimum.nav - minimum.params - (compact ? 0 : minimum.steps))
  for (const handle of document.querySelectorAll('[data-width]')) {
    const key = handle.dataset.width
    const max = Math.min(maximum[key], minimum[key] + Math.floor(spare * share[key]))
    handle.setAttribute('aria-valuemax', max)
    const requested = preferences[key] ?? defaultWidth(key)
    displayWidth(handle, requested)
    // 弹窗内未编辑的默认宽度随断点切换，正在输入的数字保持原样。
    const input = editor?.querySelector('[data-pane-width=' + key + ']')
    if (input && input.value === input.defaultValue && input.valueAsNumber !== requested) {
      input.defaultValue = input.value = requested
    }
  }
}

function displayWidth(handle, value) {
  const key = handle.dataset.width
  const width = Math.max(minimum[key], Math.min(Number(handle.getAttribute('aria-valuemax')), Math.round(value)))
  handle.setAttribute('aria-valuenow', width)
  $('#shell').style.setProperty('--' + key, width + 'px')
  return width
}

export function resetWidths() {
  preferences = {}
  layoutWidths()
  saveWidths()
}

export function widthPreferences() {
  const fields = Object.keys(labels).map(key => `
    <label>${labels[key]} <small>px</small>
      <input type="number" required min="${minimum[key]}" max="${maximum[key]}" data-pane-width="${key}"
        value="${preferences[key] ?? defaultWidth(key)}">
    </label>`).join('')
  return `<div class="pane-widths">
    ${fields}
    <output>窗口较窄时会临时缩小栏宽。\n右侧合栏时采用参数栏宽度。</output>
    <button type="submit" class="outline" data-apply-widths>应用栏宽</button>
  </div>`
}

function bindWidthPreferences() {
  const dialog = $('#dialog')
  dialog.addEventListener('input', event => {
    if (!event.target.matches('[data-pane-width]')) return
    const status = dialog.querySelector('.pane-widths output')
    status.value = status.defaultValue
  })
  dialog.addEventListener('submit', event => {
    if (!event.submitter?.matches('[data-apply-widths]')) return
    event.preventDefault()
    const group = event.submitter.closest('.pane-widths')
    // 保留未编辑栏的自适应默认值，包括合栏时隐藏的步骤栏。
    for (const input of group.querySelectorAll('[data-pane-width]')) {
      if (input.valueAsNumber === Number(input.defaultValue)) continue
      preferences[input.dataset.paneWidth] = input.valueAsNumber
      input.defaultValue = input.value
    }
    layoutWidths()
    const status = group.querySelector('output')
    if (saveWidths(message => { status.value = message })) status.value = '栏宽已保存'
  })
}

function cancelDrag() {
  if (!drag) return
  const {handle, id, start} = drag
  drag = null
  displayWidth(handle, start)
  if (handle.hasPointerCapture(id)) handle.releasePointerCapture(id)
}

// 始终按原始指针坐标计算，吸附的预览值不参与下一帧或最终宽度的计算。
function dragWidth(event, release = false) {
  const {x, start, direction, target, lastX, lastTime} = drag
  const dx = event.clientX - lastX
  const raw = start + direction * (event.clientX - x)
  const distance = Math.abs(raw - target)
  // 松手和最后一帧位置相同时沿用末次水平速度，避免快拖被判成静止。
  if (dx !== 0) {
    const approaching = distance < Math.abs(raw - direction * dx - target)
    const slow = Math.abs(dx) <= .5 * (event.timeStamp - lastTime)
    drag.travel = Math.max(drag.travel, Math.abs(event.clientX - x))
    drag.snap = drag.travel > 8 && slow && approaching && distance < 8
    drag.lastX = event.clientX
    drag.lastTime = event.timeStamp
  }
  if (!drag.snap) return raw
  if (release) return distance <= 6 ? target : raw
  return raw + Math.sign(target - raw) * Math.min(1, distance, (8 - distance) / 3)
}

function bindWidths(notify) {
  try {
    const stored = JSON.parse(localStorage.getItem(widthsKey))
    for (const key of Object.keys(minimum)) {
      const width = stored?.[key]
      if (Number.isInteger(width) && width >= minimum[key] && width <= maximum[key]) preferences[key] = width
    }
  } catch { notify('无法读取本机栏宽，已使用默认布局') }
  saveWidths = (report = notify) => {
    try {
      if (Object.keys(preferences).length) localStorage.setItem(widthsKey, JSON.stringify(preferences))
      else localStorage.removeItem(widthsKey)
      return true
    } catch { report('无法保存本机栏宽，此次调整仅在当前窗口有效') }
  }
  bindWidthPreferences()
  for (const handle of document.querySelectorAll('[data-width]')) {
    const key = handle.dataset.width
    const direction = key === 'nav' ? 1 : -1
    const current = () => Number(handle.getAttribute('aria-valuenow'))
    handle.title = '拖动调整栏宽，双击复位此栏。也可在偏好设置中输入栏宽。'
    handle.setAttribute('aria-orientation', 'vertical')
    handle.setAttribute('aria-valuemin', minimum[key])
    const reset = () => {
      delete preferences[key]
      layoutWidths()
      saveWidths()
    }
    handle.addEventListener('dblclick', reset)
    const owns = event => drag?.handle === handle && drag.id === event.pointerId
    handle.addEventListener('pointerdown', event => {
      if (drag || event.button !== 0 || !event.isPrimary) return
      handle.setPointerCapture(event.pointerId)
      drag = {handle, id:event.pointerId, x:event.clientX, start:current(), direction, target:defaultWidth(key),
        lastX:event.clientX, lastTime:event.timeStamp, travel:0, snap:false}
    })
    handle.addEventListener('pointermove', event => {
      if (owns(event)) displayWidth(handle, dragWidth(event))
    })
    handle.addEventListener('pointerup', event => {
      if (!owns(event)) return
      const width = displayWidth(handle, dragWidth(event, true))
      if (width !== drag.start) {
        if (drag.snap && width === drag.target) delete preferences[key]
        else preferences[key] = width
        saveWidths()
      }
      drag = null
    })
    const cancel = event => { if (owns(event)) cancelDrag() }
    handle.addEventListener('pointercancel', cancel)
    handle.addEventListener('lostpointercapture', cancel)
  }
  layoutWidths()
  window.addEventListener('blur', cancelDrag)
  window.addEventListener('resize', layoutWidths)
}

function bindWindow(notify) {
  const fullButton = $('[data-window=toggle_fullscreen]')
  let fullscreen = false
  function updateFull(active) {
    fullscreen = active
    fullButton.title = active ? '退出全屏 (Esc)' : '全屏 (F11)'
    fullButton.setAttribute('aria-label', fullButton.title)
  }
  async function run(action) {
    try {
      const result = await windowAction(action)
      if (action.endsWith('fullscreen')) updateFull(result)
    } catch (error) { notify('窗口操作失败，' + (error.message || error)) }
  }
  for (const button of document.querySelectorAll('[data-window]')) {
    button.addEventListener('click', () => run(button.dataset.window))
  }
  const blank = event => !event.target.closest('button,input,select,textarea,a,#traffic,#island')
  for (const area of document.querySelectorAll('.drag-area')) {
    area.addEventListener('dblclick', event => {
      if (blank(event) && !fullscreen) run('toggle_maximize')
    })
    // 等指针实际移动再交给系统拖动，避免吞掉双击。
    let origin
    area.addEventListener('pointerdown', event => {
      if (fullscreen || event.button !== 0 || !event.isPrimary || !blank(event)) return
      area.setPointerCapture(event.pointerId)
      origin = event
    })
    area.addEventListener('pointermove', event => {
      if (event.pointerId !== origin?.pointerId) return
      if (Math.hypot(event.clientX - origin.clientX, event.clientY - origin.clientY) < 4) return
      origin = null
      area.releasePointerCapture(event.pointerId)
      run('drag')
    })
    area.addEventListener('lostpointercapture', () => { origin = null })
  }
  updateFull(!!document.fullscreenElement)
  document.addEventListener('fullscreenchange', () => updateFull(!!document.fullscreenElement))
  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || $('dialog[open]')) return
    if (event.key === 'F11' || (event.key === 'Escape' && fullscreen)) {
      event.preventDefault()
      if (!event.repeat) run(event.key === 'F11' ? 'toggle_fullscreen' : 'exit_fullscreen')
    } else if (event.ctrlKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k') {
      event.preventDefault()
      $('#search').focus()
      $('#search').select()
    }
  }, true)
}

function bindSearch() {
  const search = $('#search')
  const buttons = [...document.querySelectorAll('#nav [data-page]')]
  let matches = buttons
  let index = 0
  function highlight() {
    for (const button of buttons) button.classList.toggle('match', !!search.value && button === matches[index])
  }
  function filter() {
    const query = search.value.trim().toLowerCase()
    matches = buttons.filter(button => {
      button.hidden = !button.textContent.includes(query) && !button.dataset.page.includes(query) &&
        !button.dataset.search?.toLowerCase().includes(query)
      return !button.hidden
    })
    for (const title of document.querySelectorAll('#nav h5')) {
      let next = title.nextElementSibling
      while (next?.matches('button[hidden]')) next = next.nextElementSibling
      title.hidden = !next?.matches('button')
    }
    $('#missingNav').hidden = !!matches.length
    index = 0
    highlight()
  }
  function clear() {
    search.value = ''
    filter()
  }
  search.addEventListener('input', filter)
  search.addEventListener('keydown', event => {
    if (event.isComposing || event.defaultPrevented) return
    if (event.key === 'Escape' && search.value) {
      event.preventDefault()
      clear()
    } else if (matches.length && ['ArrowDown','ArrowUp'].includes(event.key)) {
      event.preventDefault()
      index = (index + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length
      highlight()
    } else if (event.key === 'Enter' && matches.length) {
      event.preventDefault()
      const selected = matches[index]
      selected.focus()
      selected.click()
    }
  })
  $('#nav').addEventListener('click', event => {
    if (search.value && event.target.closest('[data-page]')) clear()
  }, true)
}

// 临界阻尼。连续切页时从选中条的当前位置和速度继续。
let frame, offset = 0, velocity = 0
export function animatePage(previousButton, nextButton) {
  if (!previousButton || !nextButton || previousButton === nextButton) return
  const nav = $('#nav')
  const main = $('main')
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)')
  if (reduceMotion.matches && !frame) return
  cancelAnimationFrame(frame)
  const delta = previousButton.offsetTop - nextButton.offsetTop
  offset += delta
  const distance = Math.max(1, Math.abs(offset))
  let last = performance.now()
  function tick(now) {
    const dt = Math.max(0, (now - last) / 1000)
    last = now
    const frequency = 34
    const rate = velocity + frequency * offset
    const decay = Math.exp(-frequency * dt)
    offset = (offset + rate * dt) * decay
    velocity = (velocity - rate * frequency * dt) * decay
    if (reduceMotion.matches || (Math.abs(offset) < .25 && Math.abs(velocity) < 10)) {
      frame = offset = velocity = 0
      nav.style.removeProperty('--slide')
      main.style.removeProperty('translate')
      return
    }
    nav.style.setProperty('--slide', offset + 'px')
    main.style.translate = '0 ' + (6 * Math.max(-1, Math.min(1, -offset / distance))) + 'px'
    frame = requestAnimationFrame(tick)
  }
  tick(last)
}

export function bindChrome({notify}) {
  bindWidths(notify)
  bindWindow(notify)
  bindSearch()
}
