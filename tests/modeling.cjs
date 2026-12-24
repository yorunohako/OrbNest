// 从结构库载入甘油。node tests/modeling.cjs
const openExample = require('./open-example.cjs')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { PNG } = require('pngjs')
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright')
const ui = path.resolve(__dirname, '../ui')
const qa = process.env.ORBNEST_QA_DIR || fs.mkdtempSync(path.join(require('node:os').tmpdir(),'orbnest-modeling-'))
const types = { '.mjs':'text/javascript', '.js':'text/javascript', '.html':'text/html; charset=utf-8',
  '.css':'text/css', '.svg':'image/svg+xml' }

// 从实际可见的合成画面找红色氧球，不改动程序，也不读取渲染器内部相机。
async function inspectScene(page) {
  const clip = await page.locator('#viewer').boundingBox()
  const { width, height, data } = PNG.sync.read(await page.screenshot({clip, scale:'css'}))
  const red = [[], [], []]
  let black = 0, blue = 0
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4
      const r = data[i], g = data[i+1], b = data[i+2]
      if (Math.max(r,g,b) < 10) black++
      if (y < 45 || y > height - 35) continue
      if (b > r + 60 && b > g + 30) blue++
      // 甘油默认视角下，O4 在左上、O1 在右侧、O6 在左下。
      if (r > Math.max(g,b) + 80) red[x > width/2 ? 1 : y < height/2 ? 0 : 2].push([x,y])
    }
  }
  const mean = (points, axis) => points.reduce((sum, p) => sum + p[axis], 0) / points.length
  return {
    black: black / (width*height), blue, red: red.flat().length,
    oxygens: red.filter(s => s.length > 25).map(points => [clip.x + mean(points,0), clip.y + mean(points,1)])
  }
}

async function test(browser) {
  const page = await browser.newPage({ viewport:{width:1360,height:840}, offline:true, serviceWorkers:'block',
    reducedMotion:'reduce', acceptDownloads:true })
  page.setDefaultTimeout(6500)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const origin = 'https://orbnest.invalid'
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    const file = path.resolve(ui, url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1)))
    if (url.origin !== origin || !file.startsWith(ui + path.sep) || !fs.existsSync(file)) {
      errors.push(url.href)
      return route.abort()
    }
    return route.fulfill({ path:file, contentType:types[path.extname(file)] })
  })
  const $ = s => page.locator(s)
  const click = s => $(s).click()
  const tool = name => click('[data-tool=' + name + ']')
  const nav = name => click('[data-page=' + name + ']')
  const press = key => page.keyboard.press(key)
  const selected = n => n ? $('.selection-layer span').filter({hasText:'已选 ' + n + ' 个原子'}).waitFor()
    : $('.selection-layer span').waitFor({state:'hidden'})
  const count = n => $('#formula').filter({hasText:n + ' 个原子'}).waitFor()
  const build = selector => click('#builder ' + selector)
  const action = name => build('[data-action=' + name + ']')
  const clear = async () => {
    if (await $('#builder [data-action=deselect]').isVisible()) await action('deselect')
    await selected(0)
  }
  const xyz = async () => {
    const [file] = await Promise.all([page.waitForEvent('download'), build('[data-format=xyz]')])
    assert.match(file.suggestedFilename(), /\.xyz$/i)
    const [n, , ...lines] = fs.readFileSync(await file.path(),'utf8').trimEnd().split(/\r?\n/)
    assert.equal(lines.length, Number(n))
    return lines.map(line => {
      const [element,...values] = line.trim().split(/\s+/)
      const coords = values.map(Number)
      assert.equal(coords.length,3)
      assert.ok(coords.every(Number.isFinite))
      return {element,coords}
    })
  }
  const snap = async name => {
    await page.mouse.move(2,2)
    // The first selection hint scrolls through all modifiers before closing.
    await $('#islandActive').waitFor({state:'hidden',timeout:12000})
    await page.screenshot({ path:path.join(qa,'v2-model-' + name + '.png') })
  }
  const scene = async label => {
    // 首次显示和恢复窗口时留出三维画布重新投影和重绘的时间。
    let result
    for (let i = 0; i < 8; i++) {
      await page.waitForTimeout(120)
      result = await inspectScene(page)
      if (result.black < .1 && result.red > 70) break
    }
    assert.match(await $('#engine').textContent(), /本地三维/)
    assert.ok(result.black < .1 && result.red > 70, label + ' 画布未恢复')
    console.log(label, '黑色像素比例', result.black.toFixed(4), '红色像素数', result.red)
    return result
  }
  const modify = async (key, point) => {
    await page.keyboard.down(key)
    await page.mouse.click(...point)
    await page.keyboard.up(key)
  }
  const table = async () => {
    await click('button#element')
    await $('dialog.periodic-panel[open]').waitFor()
    const cells = await $('dialog[open] .pt-cell').evaluateAll(all => all.map(el => {
      const {left,top,right,bottom} = el.getBoundingClientRect()
      return { symbol:el.dataset.symbol, fits:left >= 0 && top >= 0 && right <= innerWidth && bottom <= innerHeight &&
        el.contains(document.elementFromPoint((left+right)/2,(top+bottom)/2)) }
    }))
    assert.equal(cells.length, 118)
    assert.equal(new Set(cells.map(c => c.symbol)).size, 118)
    assert.deepEqual(cells.filter(c => !c.fits), [])
  }
  try {
    await page.goto(origin)
    await page.waitForFunction(() => document.body.dataset.ready === 'yes', null, {timeout:30000})
    assert.equal(await page.evaluate(() => navigator.onLine), false)
    await openExample(page)
    console.log(new Date().toISOString(), browser.version(), await $('#engine').innerText())
    await nav('build')
    await $('#builder').waitFor()
    await count(14)
    const original = await xyz()
    assert.equal(original.length,14)
    const before = await scene('建模初始画面')
    assert.equal(before.oxygens.length, 3)
    const [left, right, lower] = before.oxygens
    await tool('select')
    const [x, y] = left
    await page.mouse.move(x-9,y-9)
    await page.mouse.down()
    await page.mouse.move(x+9,y+9,{steps:5})
    await $('.selection-layer span').filter({hasText:'预选 1 个原子'}).waitFor()
    await page.mouse.up()
    await selected(1)
    await modify('Shift',right)
    await selected(2)
    assert.ok(await $('#builder [data-fragment=benzene]').isDisabled())
    await modify('Control',right)
    await selected(1)
    await modify('Shift',lower)
    await selected(2)
    await modify('Alt',lower)
    await selected(1)
    assert.ok((await inspectScene(page)).blue > before.blue + 20, '选中后没有蓝色高亮')
    // 从一侧的氧球到另一侧，真实矩形内应同时包含多个原子。取消拖动保留旧选区。
    await page.mouse.move(x-9,y-9)
    await page.mouse.down()
    await page.mouse.move(lower[0]+9,lower[1]+9,{steps:6})
    await $('.selection-layer span').filter({hasText:/预选 (?:[2-9]|\d{2}) 个原子/}).waitFor()
    await press('Escape')
    await page.mouse.up()
    await selected(1)
    await press('Control+a')
    await selected(14)
    await press('Escape')
    await selected(0)
    await page.mouse.move(x-9,y-9)
    await page.mouse.down()
    await page.mouse.move(lower[0]+9,lower[1]+9,{steps:6})
    await page.mouse.up()
    await $('.selection-layer span').filter({hasText:/已选 (?:[2-9]|\d{2}) 个原子/}).waitFor()
    const rect = await $('#viewer').boundingBox()
    await page.mouse.click(rect.x+20,rect.y+rect.height/2)
    await selected(0)
    await page.mouse.click(...left)
    await selected(1)
    await tool('navigate')
    const cx = rect.x+rect.width/2, cy = rect.y+rect.height/2
    await page.mouse.move(cx,cy)
    await page.mouse.down()
    await page.mouse.move(cx+38,cy+16,{steps:8})
    await page.mouse.up()
    // 1.0 的导航和选择高亮都使用蓝色。切到导航时选择层隐藏，只剩画布原生高亮。
    assert.ok(await $('.selection-layer').isHidden())
    assert.ok((await scene('旋转')).blue > before.blue + 20, '旋转后高亮丢失')
    await click('#camera')
    await tool('select')
    await selected(1)
    for (const other of ['results','projects']) {
      await nav(other)
      await $('#work').waitFor({state:'hidden'})
      await nav('build')
      await selected(1)
      assert.ok((await scene('从 ' + other + ' 返回')).blue > before.blue + 20)
    }
    await snap('builder')
    await table()
    // 预览图多留出右栏宽度，保留建模面板的完整标题。
    await page.setViewportSize({width:1440,height:900})
    await snap('periodic')
    await page.setViewportSize({width:1360,height:840})
    await $('dialog[open] .pt-search input').fill('118')
    assert.match(await $('dialog[open] .pt-detail').innerText(), /Og/)
    await press('Escape')
    await selected(1)
    await table()
    await click('dialog[open] .pt-cell[data-symbol=S]')
    await $('#formula').filter({hasText:'S'}).waitFor()
    await selected(1)
    assert.match(await $('#builder .bc-ids').innerText(), /^S/)
    const replaced = await xyz()
    assert.deepEqual(replaced.map(a => a.coords), original.map(a => a.coords))
    assert.equal(replaced.filter(a => a.element === 'S').length,1)
    assert.equal(replaced.filter(a => a.element === 'O').length,2)
    await press('Control+z')
    await $('#formula').filter({hasText:'O₃'}).waitFor()
    await press('Control+y')
    await $('#formula').filter({hasText:'S'}).waitFor()
    await press('Control+z')
    await $('#formula').filter({hasText:'O₃'}).waitFor()
    const restored = await scene('替换后撤销')
    await page.mouse.click(...restored.oxygens[0])
    await modify('Shift',restored.oxygens[1])
    await selected(2)
    await press('Delete')
    await count(12)
    await press('Control+z')
    await count(14)
    assert.deepEqual(await xyz(), original)
    await clear()
    await build('[data-pane=list]')
    await build('[data-index="0"]')
    await build('[data-index="6"]')
    await selected(2)
    assert.match(await $('#builder .bc-ids').innerText(), /O1.*H7/)
    await build('[data-pane=geo]')
    await $('#builder [name=value]').fill('1.13')
    await build('[data-op=geometry] button.primary')
    const edited = await xyz()
    const distance = Math.hypot(...edited[0].coords.map((v,i) => v-edited[6].coords[i]))
    assert.ok(Math.abs(distance - 1.13) < 1e-6)
    await action('undo')
    assert.deepEqual(await xyz(), original)
    await clear()
    // 侧栏选择元素只是准备编辑。只有点“替换”才修改当前选区。
    await build('[data-pane=list]')
    await build('[data-index="0"]')
    await build('[data-pane=build]')
    await action('element')
    await click('dialog[open] .pt-cell[data-symbol=Se]')
    assert.equal(await $('#builder [data-action=element] b').innerText(), 'Se')
    assert.deepEqual(await xyz(), original, '侧栏仅选择待用元素时修改了结构')
    await action('replace')
    const expected = structuredClone(original)
    expected[0].element = 'Se'
    assert.deepEqual(await xyz(), expected)
    await action('undo')
    assert.deepEqual(await xyz(), original)
    await clear()
    // 角度以中间的原子为顶点，必须保留点击顺序，不能按文件序号重排。
    await build('[data-pane=list]')
    for (const i of [6,0,1]) await build('[data-index="' + i + '"]')
    await selected(3)
    await build('[data-pane=geo]')
    const order = await $('#builder .bc-ids').innerText()
    assert.match(order,/H7.*O1.*C2/)
    await $('#builder [name=value]').fill('112')
    await build('[data-op=geometry] button.primary')
    assert.equal(await $('#builder .bc-ids').innerText(), order)
    assert.equal(Number(await $('#builder [name=value]').inputValue()),112)
    const angled = await xyz()
    const arm = i => angled[i].coords.map((v,k) => v - angled[0].coords[k])
    const oh = arm(6), oc = arm(1)
    const cos = oh.reduce((acc,v,k) => acc + v*oc[k],0) / (Math.hypot(...oh) * Math.hypot(...oc))
    assert.ok(Math.abs(Math.acos(cos) * 180 / Math.PI - 112) < 1e-6)
    await action('undo')
    assert.deepEqual(await xyz(), original)
    await clear()
    await build('[data-pane=build]')
    await build('[data-fragment=benzene]')
    await count(26)
    const fragment = await xyz()
    assert.deepEqual(fragment.slice(0,original.length), original)
    assert.equal(fragment.slice(original.length).map(a => a.element).sort().join(''), 'CCCCCCHHHHHH')
    await action('undo')
    await count(14)
    await clear()
    await action('tidy')
    const tidy = await xyz()
    assert.deepEqual(tidy.map(a => a.element), original.map(a => a.element))
    assert.notDeepEqual(tidy, original)
    await action('undo')
    assert.deepEqual(await xyz(), original)
    await clear()
    await action('removeHydrogens')
    await count(6)
    await clear()
    await action('addHydrogens')
    await count(14)
    await action('undo')
    await count(6)
    await action('undo')
    assert.deepEqual(await xyz(), original)
    await page.setViewportSize({width:940,height:620})
    await scene('窄窗口')
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await snap('narrow')
    await table()
    await snap('periodic-narrow')
    await press('Escape')

    // 从空白项目接枝羟基，验证补氢不会重复添加端氢。
    await page.setViewportSize({width:1360,height:840})
    await nav('projects')
    await click('#new')
    await $('#projectName').fill('苯酚 · 结构构建')
    await click('#ok')
    await $('#work.build, dialog[open] button[value=discard]').first().waitFor()
    if (await $('dialog[open] button[value=discard]').isVisible()) await click('dialog[open] button[value=discard]')
    await $('#work.build').waitFor()
    await $('#formula').filter({hasText:'暂无显式坐标'}).waitFor()
    await action('element')
    await click('dialog[open] .pt-cell[data-symbol=C]')
    await build('[data-fragment=benzene]')
    await count(12)
    await build('[data-pane=list]')
    await build('[data-index="0"]')
    await selected(1)
    assert.match(await $('#builder .bc-ids').innerText(), /^C/)
    await build('[data-pane=build]')
    await build('[data-fragment=hydroxyl]')
    await count(13)
    await clear()
    await action('addHydrogens')
    await $('#toast').filter({hasText:'没有需要补氢'}).waitFor()
    assert.match(await $('#formula').innerText(), /C₆H₆O.*13 个原子/)
    const phenol = await xyz()
    assert.equal(phenol.map(a => a.element).sort().join(''), 'CCCCCCHHHHHHO')
    await scene('苯酚')
    await $('#toast').waitFor({state:'hidden'})
    await page.mouse.move(2,2)
    await page.screenshot({path:path.join(qa,'v2-phenol.png')})
    await nav('work')
    await $('[data-site]').first().waitFor()
    assert.equal(await $('#siteFilter').inputValue(),'O')
    assert.equal(await $('[data-site]').count(),1)
    assert.match(await $('[data-site]').innerText(), /^O\d+–H\d+/)
    console.log('PASS · 新建项目 → 苯环 → 碳上接羟基 → C6H6O，13 个原子，唯一 O–H',await $('[data-site]').innerText())
    assert.deepEqual(errors, [])
    console.log('PASS · 选区、高亮、按键、周期表、两种替换入口、键长键角、片段、整理几何、去氢补氢、XYZ、撤销重做、离线切页和两种尺寸')
  } catch (error) {
    console.error(errors, await $('#toast,.selection-layer span,#formula,dialog[open] h2').allTextContents())
    await page.screenshot({path:path.join(qa,'v2-model-failure.png')}).catch(()=>{})
    throw error
  }
}

async function run() {
  fs.mkdirSync(qa, {recursive:true})
  console.log('截图目录', qa)
  const browser = await chromium.launch({headless:true, channel:'msedge', executablePath:process.env.EDGE_PATH,
    args:['--disable-background-networking']})
  try { await test(browser) } finally { await browser.close() }
}
run().catch(error => { console.error(error); process.exitCode=1 })
