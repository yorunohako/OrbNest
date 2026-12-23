import { saveImage } from './desktop.mjs'

const maxSide = 8192, maxPixels = 4096 ** 2
const colorNames = {negative:'负值', positive:'正值', density:'密度'}
const message = error => error?.message || String(error)

function checkSize(width, height) {
  if (![width,height].every(n => Number.isInteger(n) && n >= 1 && n <= maxSide))
    throw Error('宽和高请填 1 到 8192 之间的整数像素。')
  if (width * height > maxPixels) throw Error('图片超过 16,777,216 像素，请缩小尺寸。')
}

function checkSource(source) {
  if (typeof source?.renderTo !== 'function' ||
      ![source.width,source.height].every(n => Number.isFinite(n) && n > 0))
    throw Error('没有可导出的画面，请先显示结构或等值面。')
  if (source.isCurrent && !source.isCurrent()) throw Error('画面已更新，请关闭窗口后重新导出。')
}

function palette(source) {
  const colors = {...(source.getColors?.() ?? source.colors)}
  for (const {key,color} of source.legend?.items ?? []) {
    if (key) colors[key] ??= color
  }
  return colors
}

function drawLegend(canvas, legend, colors, background) {
  const items = legend?.items ?? Object.keys(colors).map(key => ({key, label:key}))
  if (!items.length) return
  const {width:w, height:h} = canvas
  const ctx = canvas.getContext('2d')
  if (!ctx) throw Error('无法绘制图例，请关闭图例后重试。')
  const em = Math.min(w / 36, h / 26)
  const value = item => colors[item.key] ?? item.color
  const [r,g,b] = background === 'transparent' ? [255,255,255] :
    background.slice(1).match(/../g).map(n => parseInt(n,16))
  const dark = .299*r + .587*g + .114*b < 135
  const ink = dark ? '#ffffff' : '#1c2025'
  const halo = dark ? '#16181de0' : '#ffffffe0'
  ctx.save()
  try {
    ctx.resetTransform()
    ctx.globalAlpha = 1
    ctx.globalCompositeOperation = 'source-over'
    ctx.font = '500 ' + em + 'px "Segoe UI","Microsoft YaHei UI",sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.lineJoin = 'round'
    // A contrasting outline keeps annotation legible without painting a white strip on transparent PNGs.
    function text(label, x, y, maxWidth) {
      ctx.lineWidth = em * .19
      ctx.strokeStyle = halo
      ctx.fillStyle = ink
      ctx.strokeText(label, x, y, maxWidth)
      ctx.fillText(label, x, y, maxWidth)
    }
    function swatch(color, x, y, width, height) {
      ctx.fillStyle = color
      ctx.fillRect(x, y, width, height)
      ctx.lineWidth = em * .055
      ctx.strokeStyle = ink
      ctx.strokeRect(x, y, width, height)
    }
    const top = 1.38 * em, bottom = h - top
    if (legend?.title) text(legend.title, w/2, top, w-2*em)
    if (legend?.gradient) {
      if (items.length < 2) throw Error('色标缺少端点，请重新载入数据。')
      const span = 20 * em, left = (w-span)/2
      const ramp = ctx.createLinearGradient(left, 0, left+span, 0)
      const step = span / (items.length-1)
      items.forEach((item,i) => {
        ramp.addColorStop(i / (items.length-1), value(item))
        text(item.label, left+i*step, bottom, Math.min(12*em, step-.3*em))
      })
      swatch(ramp, left, bottom-1.48*em, span, .56*em)
    } else {
      const rows = [{entries:[], width:0}]
      for (const item of items) {
        const width = Math.min(w-3*em, ctx.measureText(item.label).width + 2.4*em)
        if (rows.at(-1).width + width > w-2*em) rows.push({entries:[], width:0})
        rows.at(-1).entries.push({item,width})
        rows.at(-1).width += width
      }
      if (rows.length > 6) throw Error('元素较多，请加宽图片或关闭图例。')
      // The molecule renderer puts measurement readouts along the lower edge.
      let y = legend ? bottom - (rows.length-1)*1.5*em : top
      for (const row of rows) {
        let x = (w-row.width)/2
        for (const {item,width} of row.entries) {
          swatch(value(item), x+.5*em, y-.45*em, .9*em, .9*em)
          text(item.label, x+width/2+.7*em, y, width-2.4*em)
          x += width
        }
        y += 1.5*em
      }
    }
  } finally { ctx.restore() }
}

// The offscreen target is redrawn from the source camera, without resizing the live view.
export async function renderFigure(source, canvas, options) {
  checkSource(source)
  const {width, height, background = '#ffffff', labels = true, legend = !!source.legend} = options
  checkSize(width, height)
  const colors = {...palette(source), ...options.colors}
  const hex = color => typeof color === 'string' && /^#[a-f\d]{6}$/i.test(color)
  if ((background !== 'transparent' && !hex(background)) || !Object.values(colors).every(hex))
    throw Error('请选择有效的背景或图层颜色。')
  canvas.width = width
  canvas.height = height
  await source.renderTo(canvas, {background, labels:source.labels !== false && labels, colors})
  checkSource(source)
  if (canvas.width !== width || canvas.height !== height) throw Error('重绘尺寸与目标像素不一致，请重试。')
  if (legend) drawLegend(canvas, source.legend, colors, background)
  return canvas
}

export async function saveFigure(source, canvas, options, signal, onDialog) {
  if (signal?.aborted) return null
  await renderFigure(source, canvas, options)
  if (signal?.aborted) return null
  const png = await new Promise(resolve => canvas.toBlob(resolve,'image/png'))
  if (signal?.aborted) return null
  checkSource(source)
  if (!png || !png.size) throw Error('无法生成 PNG，请缩小图片后重试。')
  if (png.size > 16 * 1024 ** 2) throw Error('PNG 超过 16 MB，请缩小图片后重试。')
  // Check for cancellation or stale data after asynchronous encoding, then reuse these exact bytes.
  onDialog?.()
  return saveImage('OrbNest.png', {toBlob: done => done(png)})
}

const template = [
  '<form novalidate>',
  '<div class="figure-head"><h2>导出 PNG</h2><span>单张上限 16 MB · 请保存为新文件</span></div>',
  '<div class="figure-body"><div class="figure-stage">',
  '<div class="figure-preview" data-figure-preview role="img" aria-label="图片预览"></div>',
  '<output data-figure-size></output></div>',
  '<fieldset class="figure-settings"><legend>图片设置</legend>',
  '<div class="figure-row"><strong>尺寸</strong><span>像素</span></div>',
  '<div class="figure-dimensions"><label>宽度<input data-figure-width type="number" min="1" max="8192" required></label>',
  '<span>×</span><label>高度<input data-figure-height type="number" min="1" max="8192" required></label></div>',
  '<label><input data-figure-lock type="checkbox" checked>锁定原始比例</label>',
  '<div class="figure-scale" role="group" aria-label="按当前视图缩放">',
  '<button type="button" data-scale="1">原尺寸</button><button type="button" data-scale="2">2 倍</button>',
  '<button type="button" data-scale="4">4 倍</button></div>',
  '<div class="figure-row"><strong>背景</strong><label>底色<input type="color" data-figure-background value="#ffffff"></label></div>',
  '<label><input data-figure-transparent type="checkbox">透明背景</label>',
  '<div class="figure-layers"><label><input data-figure-labels type="checkbox" checked>测量标注与原子编号</label>',
  '<label><input data-figure-legend type="checkbox">图例</label></div>',
  '<div class="figure-row"><strong>配色</strong><button type="button" data-figure-reset>还原配色</button></div>',
  '<div class="figure-palette"></div></fieldset></div>',
  '<div class="figure-foot"><p data-figure-status role="status"></p>',
  '<button type="button" class="outline" data-figure-cancel>取消</button>',
  '<button type="submit" class="primary" data-figure-save disabled>导出 PNG</button></div></form>'
].join('')

export async function openFigure(source, notify) {
  try { checkSource(source) }
  catch (error) { notify?.(message(error)); return null }
  const dialog = document.createElement('dialog')
  dialog.className = 'figure-dialog'
  dialog.setAttribute('aria-label','导出 PNG')
  dialog.innerHTML = template
  const $ = selector => dialog.querySelector(selector)
  const field = name => $('[data-figure-' + name + ']')
  const width = field('width'), height = field('height'), lock = field('lock')
  const background = field('background'), transparent = field('transparent')
  const labels = field('labels'), legend = field('legend'), preview = field('preview')
  const save = field('save'), cancel = field('cancel'), status = field('status')
  const scales = [...dialog.querySelectorAll('[data-scale]')]
  const initial = palette(source), paletteBox = $('.figure-palette')
  const swatches = Object.entries(initial).map(([key, color]) => {
    const label = document.createElement('label'), input = document.createElement('input')
    input.type = 'color'
    input.value = color
    input.dataset.figureColor = key
    label.append(input, colorNames[key] ?? key)
    paletteBox.append(label)
    return input
  })
  paletteBox.hidden = paletteBox.previousElementSibling.hidden = !swatches.length
  labels.parentElement.hidden = source.labels === false
  legend.checked = !!source.legend
  legend.parentElement.hidden = !source.legend && !swatches.length
  $('.figure-layers').hidden = labels.parentElement.hidden && legend.parentElement.hidden
  const {width:originalWidth, height:originalHeight} = source
  const ratio = originalWidth / originalHeight
  function sizeAt(scale) {
    return [Math.round(originalWidth * scale), Math.round(originalHeight * scale)]
  }
  function setSize(scale) {
    const [w,h] = sizeAt(scale)
    width.value = w
    height.value = h
  }
  const validScales = []
  for (const button of scales) {
    const scale = Number(button.dataset.scale)
    try { checkSize(...sizeAt(scale)); validScales.push(scale) }
    catch { button.disabled = true }
    button.onclick = () => { setSize(scale); refresh() }
  }
  if (validScales.length) setSize(validScales.includes(2) ? 2 : validScales[0])
  else {
    const scale = Math.min(maxSide / Math.max(originalWidth,originalHeight),
      Math.sqrt(maxPixels / (originalWidth * originalHeight)))
    width.value = Math.max(1,Math.floor(originalWidth*scale))
    height.value = Math.max(1,Math.floor(originalHeight*scale))
  }
  function options() {
    const w = width.valueAsNumber, h = height.valueAsNumber
    checkSize(w,h)
    return {width:w, height:h, background:transparent.checked ? 'transparent' : background.value,
      labels:labels.checked, legend:legend.checked,
      colors:Object.fromEntries(swatches.map(input => [input.dataset.figureColor, input.value]))}
  }
  function feedback(text, error = false) {
    status.classList.toggle('figure-error', error)
    status.textContent = text
  }
  let generation = 0, timer, result = null
  const stop = new AbortController()
  function refresh() {
    const id = ++generation
    clearTimeout(timer)
    background.disabled = transparent.checked
    save.disabled = true
    for (const button of scales) {
      const [w,h] = sizeAt(Number(button.dataset.scale))
      button.setAttribute('aria-pressed', String(w === width.valueAsNumber && h === height.valueAsNumber))
    }
    let settings
    try { settings = options() }
    catch (error) {
      preview.hidden = true
      preview.removeAttribute('aria-busy')
      field('size').textContent = ''
      feedback(message(error),true)
      return
    }
    const {width:w, height:h} = settings
    field('size').textContent = w + ' × ' + h + ' 像素'
    preview.setAttribute('aria-busy','true')
    feedback('正在预览…')
    timer = setTimeout(async () => {
      const scale = Math.min(1, 840/w, 640/h)
      const canvas = document.createElement('canvas')
      try {
        await renderFigure(source, canvas, {...settings,
          width:Math.max(1,Math.round(w*scale)), height:Math.max(1,Math.round(h*scale))})
        if (id !== generation || !dialog.open) return
        preview.replaceChildren(canvas)
        preview.hidden = false
        save.disabled = false
        feedback('')
      } catch (error) {
        if (id === generation && dialog.open) {
          preview.hidden = true
          feedback(message(error),true)
        }
      } finally {
        if (id === generation) preview.removeAttribute('aria-busy')
      }
    }, 65)
  }
  $('fieldset').oninput = ({target}) => {
    if (lock.checked) {
      if ((target === width || target === lock) && width.value) height.value = Math.round(width.valueAsNumber / ratio)
      if (target === height && height.value) width.value = Math.round(height.valueAsNumber * ratio)
    }
    refresh()
  }
  field('reset').onclick = () => {
    for (const input of swatches) input.value = initial[input.dataset.figureColor]
    refresh()
  }
  $('form').onsubmit = async event => {
    event.preventDefault()
    if (save.disabled) return
    save.disabled = $('fieldset').disabled = true
    feedback('正在生成 PNG…')
    const canvas = document.createElement('canvas')
    try {
      result = await saveFigure(source, canvas, options(), stop.signal, () => {
        cancel.disabled = true
        feedback('请选择新文件。')
      })
      if (!dialog.open) return
      if (result) dialog.close()
      else feedback('已取消保存。')
    } catch (error) {
      if (dialog.open) feedback(message(error),true)
    } finally {
      canvas.width = canvas.height = 0
      if (dialog.open) save.disabled = cancel.disabled = $('fieldset').disabled = false
    }
  }
  cancel.onclick = () => { stop.abort(); dialog.close() }
  dialog.oncancel = event => {
    if (cancel.disabled) event.preventDefault()
    else stop.abort()
  }
  document.body.append(dialog)
  dialog.showModal()
  refresh()
  return new Promise(resolve => {
    dialog.onclose = () => {
      clearTimeout(timer)
      stop.abort()
      dialog.remove()
      if (result) notify?.('已导出 PNG。')
      resolve(result)
    }
  })
}
