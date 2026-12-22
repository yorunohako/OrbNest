import { windowAction } from './desktop.mjs'

const $ = selector => document.querySelector(selector)
const widthsKey = 'orbnest.widths.v1'
const minimum = {nav:170, steps:180, params:280}
const maximum = {nav:300, steps:360, params:520}
let preferences = {}
let saveWidths

// 窄屏只调整显示值。两个右栏合并时共用参数栏的宽度，步骤栏保留原设置。
function layoutWidths() {
  const shell = $('#shell')
  const compact = matchMedia('(max-width:1080px)').matches
  const share = compact ? {nav:.36, steps:0, params:.64} : {nav:.26, steps:.32, params:.42}
  const spare = Math.max(0, shell.clientWidth - 380 - minimum.nav - minimum.params - (compact ? 0 : minimum.steps))
  const defaults = getComputedStyle(document.documentElement)
  for (const handle of document.querySelectorAll('[data-width]')) {
    const key = handle.dataset.width
    const max = Math.min(maximum[key], minimum[key] + Math.floor(spare * share[key]))
    handle.setAttribute('aria-valuemax', max)
    displayWidth(handle, preferences[key] ?? parseInt(defaults.getPropertyValue('--' + key)))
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

function bindWidths(notify) {
  try {
    const stored = JSON.parse(localStorage.getItem(widthsKey))
    for (const key of Object.keys(minimum)) {
      const width = stored?.[key]
      if (Number.isInteger(width) && width >= minimum[key] && width <= maximum[key]) preferences[key] = width
    }
  } catch { notify('无法读取本机栏宽，已使用默认布局') }
  saveWidths = () => {
    try {
      if (Object.keys(preferences).length) localStorage.setItem(widthsKey, JSON.stringify(preferences))
      else localStorage.removeItem(widthsKey)
    } catch { notify('无法保存本机栏宽，此次调整仅在当前窗口有效') }
  }
  for (const handle of document.querySelectorAll('[data-width]')) {
    const key = handle.dataset.width
    const direction = key === 'nav' ? 1 : -1
    const current = () => Number(handle.getAttribute('aria-valuenow'))
    handle.title = '拖动或用左右方向键调整，双击复位'
    handle.setAttribute('aria-orientation', 'vertical')
    handle.setAttribute('aria-valuemin', minimum[key])
    const reset = () => {
      delete preferences[key]
      layoutWidths()
      saveWidths()
    }
    handle.addEventListener('dblclick', reset)
    handle.addEventListener('keydown', event => {
      const step = direction * (event.shiftKey ? 24 : 8)
      const values = {ArrowLeft:current() - step, ArrowRight:current() + step, Home:minimum[key], End:maximum[key]}
      if (event.key === 'Enter') return reset()
      if (!Object.hasOwn(values, event.key)) return
      event.preventDefault()
      preferences[key] = displayWidth(handle, values[event.key])
      saveWidths()
    })
    let drag
    handle.addEventListener('pointerdown', event => {
      if (event.button !== 0 || !event.isPrimary) return
      handle.setPointerCapture(event.pointerId)
      drag = {id:event.pointerId, x:event.clientX, start:current()}
    })
    handle.addEventListener('pointermove', event => {
      if (event.pointerId !== drag?.id) return
      displayWidth(handle, drag.start + direction * (event.clientX - drag.x))
    })
    handle.addEventListener('pointerup', event => {
      if (event.pointerId !== drag?.id) return
      if (current() !== drag.start) {
        preferences[key] = current()
        saveWidths()
      }
      drag = null
    })
    handle.addEventListener('lostpointercapture', event => {
      if (event.pointerId !== drag?.id) return
      drag = null
      layoutWidths()
    })
  }
  layoutWidths()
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
  const blank = event => !event.target.closest('button,input,select,textarea,a,#traffic')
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
