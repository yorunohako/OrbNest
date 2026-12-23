import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PNG } from 'pngjs'
import { renderFigure, saveFigure, openFigure } from '../ui/figure.mjs'

// Synthetic renderer with real PNG encoding, no WebView, folders or native dialogs.
function fixture(t) {
  const calls = [], texts = [], stops = [], fills = [], textRows = []
  const ctx = {
    save() {}, restore() {}, resetTransform() {},
    measureText(text) { return {width: [...text].length * 8} },
    strokeText() {}, fillText(text, x, y) { texts.push(text); textRows.push(y) },
    fillRect() { fills.push(this.fillStyle) }, strokeRect() {},
    createLinearGradient() { return { addColorStop: (...args) => stops.push(args) } }
  }
  const canvas = {
    getContext(type) { assert.equal(type, '2d'); return ctx },
    toBlob(callback, type) {
      assert.equal(type, 'image/png')
      callback(new Blob([PNG.sync.write(this.frame)], {type}))
    }
  }
  const source = {
    width: 320, height: 240, colors: {O:'#ff2211', C:'#443322'},
    async renderTo(target, options) {
      await Promise.resolve()
      const {width, height} = target
      calls.push([width, height, options])
      const frame = target.frame = new PNG({width, height, fill:true})
      if (options.background !== 'transparent') {
        const rgba = Buffer.from(options.background.slice(1) + 'ff', 'hex')
        frame.data.fill(rgba)
      }
      frame.data.writeUInt32BE(0x827160ff, (width * Math.floor(height / 2) + Math.floor(width / 2)) * 4)
    }
  }
  const sent = []
  globalThis.window = {__TAURI__:{core:{invoke(command, bytes) {
    assert.equal(command, 'save_png')
    sent.push(bytes)
    return 'OrbNest.png'
  }}}}
  t.after(() => { delete globalThis.window })
  return {source, canvas, calls, texts, textRows, stops, fills, sent}
}

const image = {width:640, height:480, background:'transparent', labels:true, legend:false}

test('按目标像素重绘，透明角点保留 alpha，实色、测量与配色选项传给当前视图', async t => {
  const {source, canvas, calls, sent} = fixture(t)
  const options = {...image, colors:{C:'#827160'}}
  assert.equal(await saveFigure(source, canvas, options), 'OrbNest.png')
  assert.deepEqual(calls, [[640, 480, {background:'transparent', labels:true, colors:{O:'#ff2211', C:'#827160'}}]])
  const first = PNG.sync.read(Buffer.from(sent[0]))
  assert.deepEqual([first.width, first.height], [640, 480])
  for (const p of [0,639,479*640,480*640-1]) assert.equal(first.data[p*4+3], 0)
  assert.equal(first.data.readUInt32BE((240*640+320)*4), 0x827160ff)
  assert.equal(source.colors.C, '#443322')
  await saveFigure(source, canvas, {...image, width:96, height:64, background:'#123456', labels:false})
  assert.equal(calls[1][2].labels, false)
  const solid = PNG.sync.read(Buffer.from(sent[1]))
  assert.deepEqual([solid.width, solid.height], [96, 64])
  assert.equal(solid.data.readUInt32BE(0), 0x123456ff)
})

test('连续电势色标与重绘使用相同颜色，保留符号和单位，关闭图例无附加文字', async t => {
  const {source, canvas, calls, texts, stops} = fixture(t)
  source.name = 'private.cube'
  source.legend = {title:'静电势 (a.u.)', gradient:true, items:[
    {color:'#ff0000', key:'negative', label:'−0.05'},
    {color:'#f6f5f3', label:'0'},
    {color:'#0000ff', key:'positive', label:'+0.05'}
  ]}
  await renderFigure(source, canvas, image)
  assert.deepEqual(texts, [])
  await renderFigure(source, canvas, {...image, legend:true, colors:{negative:'#ab3020'}})
  assert.deepEqual(stops, [[0,'#ab3020'], [.5,'#f6f5f3'], [1,'#0000ff']])
  assert.deepEqual(texts, ['静电势 (a.u.)', '−0.05', '0', '+0.05'])
  assert.equal(calls.at(-1)[2].colors.negative, '#ab3020')
  assert.equal(source.legend.items[0].color, '#ff0000')
})

test('元素和离散等值图例只使用来源提供的值，原子视图的颜色可单独覆盖', async t => {
  const {source, canvas, fills, texts, textRows} = fixture(t)
  source.getColors = () => ({H:'#fefefe', C:'#171717'})
  await renderFigure(source, canvas, {...image, legend:true, colors:{C:'#335577'}})
  assert.deepEqual(texts, ['H','C'])
  assert.ok(textRows.every(y => y > 0 && y < image.height/4), '元素图例须避开底部的测量读数')
  assert.ok(fills.includes('#fefefe') && fills.includes('#335577'))
  source.legend = {title:'电子密度', items:[{color:'#77bbdd', label:'0.002 a.u.', key:'density'}]}
  await renderFigure(source, canvas, {...image, legend:true})
  assert.deepEqual(texts.slice(-2), ['电子密度','0.002 a.u.'])
  assert.ok(fills.includes('#77bbdd'))
})

test('越界、非整数和不合法颜色在分配画布之前拒绝，重绘尺寸错配不会送入保存', async t => {
  const {source, canvas, sent, calls} = fixture(t)
  for (const invalid of [{width:0},{height:NaN},{width:600.1},{width:8193},{width:4097,height:4096},
    {background:'#12121200'},{colors:{C:'not a color'}}]) {
    await assert.rejects(saveFigure(source, canvas, {...image, ...invalid}), /像素|颜色/)
  }
  assert.equal(canvas.width, undefined)
  assert.equal(calls.length, 0)
  source.renderTo = target => target.width++
  await assert.rejects(saveFigure(source, canvas, image), /尺寸|像素/)
  assert.equal(sent.length, 0)
})

test('来源失效时，拒绝已过期的预览、正在重绘的结果和编码中的 PNG', async t => {
  const {source, canvas, sent} = fixture(t)
  let current = false
  source.isCurrent = () => current
  await assert.rejects(renderFigure(source, canvas, image), /更新|变化|失效/)
  current = true
  source.renderTo = () => { current = false }
  await assert.rejects(saveFigure(source, canvas, image), /更新|变化|失效/)
  current = true
  source.renderTo = () => {}
  canvas.toBlob = cb => { current = false; cb(new Blob(['old'])) }
  await assert.rejects(saveFigure(source, canvas, image), /更新|变化|失效/)
  assert.equal(sent.length, 0)
})

test('取消重绘或编码不打开原生保存窗口，取消文件选择不报成功，同名失败如实传递', async t => {
  const {source, canvas, sent} = fixture(t)
  let stop = new AbortController()
  const pending = saveFigure(source, canvas, image, stop.signal)
  stop.abort()
  assert.equal(await pending, null)
  stop = new AbortController()
  const encode = canvas.toBlob
  canvas.toBlob = callback => { stop.abort(); callback(new Blob(['cancel'])) }
  assert.equal(await saveFigure(source, canvas, image, stop.signal), null)
  assert.equal(sent.length, 0)
  canvas.toBlob = encode
  window.__TAURI__.core.invoke = () => null
  assert.equal(await saveFigure(source, canvas, image), null)
  window.__TAURI__.core.invoke = () => { throw Error('请导出到新文件') }
  await assert.rejects(saveFigure(source, canvas, image), /新文件/)
})

test('16 MB 以 1024 进位检查编码后的大小，超限或编码失败时提示缩小且不交给桌面', async t => {
  const {source, canvas, sent} = fixture(t)
  source.renderTo = () => {}
  let blob = new Blob([new Uint8Array(16 * 1024 ** 2 + 1)])
  canvas.toBlob = cb => cb(blob)
  await assert.rejects(saveFigure(source, canvas, image), /16 MB.*缩小/)
  blob = null
  await assert.rejects(saveFigure(source, canvas, image), /缩小/)
  assert.equal(sent.length, 0)
  blob = new Blob([new Uint8Array(16 * 1024 ** 2)])
  assert.equal(await saveFigure(source, canvas, image), 'OrbNest.png')
  assert.equal(sent[0].byteLength, 16 * 1024 ** 2)
})

test('打开时无有效画布或来源已失效，直接反馈并取消', async () => {
  const notices = []
  for (const source of [null, {width:0,height:1,renderTo(){}}, {width:320,height:200,renderTo(){},isCurrent:()=>false}]) {
    assert.equal(await openFigure(source, text => notices.push(text)), null)
  }
  assert.equal(notices.length, 3)
})
