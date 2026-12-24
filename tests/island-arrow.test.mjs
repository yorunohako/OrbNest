import test from 'node:test'
import assert from 'node:assert/strict'
import { arrowDefs, chevron, createArrow } from '../ui/island-arrow.mjs'

const angle = (arrow, time) => Number(arrow.svg(time).match(/transform="rotate\(([\d.-]+)\)"/)[1])

test('展开后全幅扫亮，淡出后停稳，同向点击保留前一道亮纹', () => {
  const single = createArrow(false, 10)
  const repeat = createArrow(false, 10)
  const plain = single.svg(9)
  assert.equal(single.svg(179), plain)
  assert.notEqual(single.svg(180), plain)
  assert.notEqual(single.svg(485), plain)
  assert.equal(single.svg(550), plain)
  repeat.aim(false, 300)
  assert.notEqual(repeat.svg(310), single.svg(310))
  assert.notEqual(repeat.svg(310), createArrow(false, 130).svg(310))
  assert.equal(angle(repeat, 310), 0)
  assert.notEqual(repeat.svg(550), plain)
  assert.equal(repeat.svg(670), plain)
})

const film = svg => svg.replace(/rotate\([\d.-]+\)/g, '')

test('旋转时冻结光带，落位时保留原画面，48 毫秒后接上反向的光带', () => {
  for (const down of [false, true]) {
    for (const time of [320, 480]) { // 亮边在箭身中段、整面淡出中
      const arrow = createArrow(down)
      const before = film(arrow.svg(time))
      assert.notEqual(before, film(arrow.svg(0)))
      arrow.aim(!down, time)
      for (const elapsed of [0, 100, 199, 200]) assert.equal(film(arrow.svg(time + elapsed)), before)
      const reflectedAge = Math.max(0, 245 - (time - 170))
      const reversed = createArrow(!down, time + 200 - reflectedAge - 170)
      assert.notEqual(arrow.svg(time + 224), reversed.svg(time + 224))
      assert.equal(arrow.svg(time + 248), reversed.svg(time + 248))
    }
  }
})

test('交接中再次转向，保持当下两层光的亮度和位置', () => {
  const arrow = createArrow(false)
  arrow.aim(true, 320)
  const before = arrow.svg(544)
  arrow.aim(false, 544)
  assert.equal(arrow.svg(544), before)
  assert.equal(film(arrow.svg(644)), film(before))
  assert.equal(arrow.svg(1200), createArrow(false).svg(1200))
})

test('交接中立即折返至原方向，落位时仍从两层光的混合画面继续', () => {
  const arrow = createArrow(false)
  arrow.aim(true, 320)
  const before = arrow.svg(544)
  arrow.aim(false, 544)
  arrow.aim(true, 544)
  assert.equal(arrow.svg(544), before)
  assert.equal(arrow.svg(592), createArrow(true, 255).svg(592))
})

test('上转下从右侧经过，反向走同一段弧，同向连点不重启旋转', () => {
  const down = createArrow(false), up = createArrow(true)
  const before = down.svg(394)
  down.aim(true, 394)
  assert.equal(down.svg(394), before)
  down.aim(true, 438)
  up.aim(false, 394)
  for (const ms of [0, 30, 85, 100, 130, 200]) {
    assert.equal(angle(down, 394 + ms), angle(up, 594 - ms))
  }
  assert.equal(angle(down, 494), 90)
  assert.equal(angle(down, 594), 180)
  assert.equal(angle(up, 594), 0)
  assert.notEqual(down.svg(1000), down.svg(1300))
})

test('半途改向先沿原弧减速，刹车中再次改向也连续，密集连点不越过两端', () => {
  const a = createArrow(false)
  a.aim(true, 300)
  const before = a.svg(400)
  a.aim(false, 400)
  assert.equal(a.svg(400), before)
  assert.ok(angle(a, 410) > 90)
  assert.ok(angle(a, 420) - angle(a, 410) < angle(a, 410) - 90)
  assert.ok(angle(a, 465) < angle(a, 445))
  assert.equal(angle(a, 660), 0)
  const b = createArrow(true)
  let time = 330, next = false
  for (const gap of [111, 12, 197, 19, 2, 4, 44, 60, 120, 199, 10, 3]) {
    const old = angle(b, time)
    b.aim(next, time)
    assert.equal(angle(b, time), old)
    for (let i = 1; i <= gap; i++) {
      const position = angle(b, time + i)
      assert.ok(position >= 0 && position <= 180)
    }
    next = !next
    time += gap
  }
  assert.equal(angle(b, time + 300), 180)
})

test('减少动态效果时立即显示目标朝向，没有途中亮纹', () => {
  const a = createArrow(false)
  a.aim(true, 410)
  assert.equal(a.svg(420, true), createArrow(true).svg(1000))
  a.aim(false, 459)
  assert.equal(a.svg(510, true), createArrow(false).svg(1000))
})

// node tests/island-arrow.test.mjs --browser
if (process.argv.includes('--browser')) test('实绘厚翼覆盖两肩，转向时光带停在屏幕原位，落稳后平滑反向扫亮', async t => {
  const { chromium } = await import('playwright')
  const { PNG } = await import('pngjs')
  const browser = await chromium.launch({headless:true, channel:'msedge', executablePath:process.env.EDGE_PATH,
    args:['--disable-background-networking']})
  t.after(() => browser.close())
  const a = createArrow(false)
  const frames = []
  const add = svg => frames.push(svg) - 1
  const frame = time => add(a.svg(time))
  const plain = frame(0), start = frame(235), before = frame(320)
  a.aim(true, 320)
  const side = frame(420), landing = frame(520), blend = frame(544), down = frame(568)
  const full = frame(670), fading = frame(735), end = frame(795)
  const [upButton, downButton] = [false, true].map(dir => add('<g transform="translate(-8 -8)">' + chevron(dir) + '</g>'))
  const width = 24 * frames.length
  const page = await browser.newPage({offline:true, viewport:{width, height:28}})
  await page.setContent(`<body style="margin:0;background:#17181b"><svg width="${width}" height="28" color="white">
    <defs>${arrowDefs}</defs>${frames.map((frame, i) => `<g transform="translate(${24 * i + 12} 14)">${frame}</g>`).join('')}
    </svg></body>`)
  const { data } = PNG.sync.read(await page.screenshot())
  const red = (i, x, y) => data[4 * (y * width + i * 24 + x)]
  const pixels = (i, level) => {
    const visible = []
    for (let y = 0; y < 28; y++) for (let x = 0; x < 24; x++) if (red(i, x, y) > level) visible.push({x,y})
    return visible
  }
  const height = i => new Set(pixels(i, 70).map(p => p.y)).size
  const span = (i, y, level = 70) => pixels(i, level).filter(p => p.y === y).length
  assert.equal(height(plain), 20)
  assert.ok(span(plain, 14) >= 18 && span(plain, 20) >= 8 && span(plain, 20) <= 10)
  assert.ok(red(start, 11, 21) > 225 && red(start, 11, 14) < 185)
  for (const x of [4, 19]) assert.ok(red(before, x, 14) > 225)
  const top = i => red(i, 11, 7), bottom = i => red(i, 11, 20)
  for (const i of [before, side, landing]) {
    assert.ok(top(i) < 185 && bottom(i) > 225)
    assert.ok(Math.abs(bottom(i) - bottom(before)) < 4)
  }
  assert.ok(top(landing) < top(blend) && top(blend) < top(down))
  assert.ok(bottom(landing) > bottom(blend) && bottom(blend) > bottom(down))
  assert.ok(top(down) > 225 && bottom(down) < 185)
  assert.ok(bottom(full) > 225 && bottom(full) > bottom(fading) && bottom(fading) > bottom(end))
  assert.equal(pixels(end, 195).length, 0)
  for (const i of [upButton, downButton]) {
    assert.ok(height(i) >= 12 && height(i) <= 14)
    assert.ok(span(i, 14) >= 10 && red(i, 11, 17) > 225)
  }
  assert.ok(span(upButton, 12, 195) > span(upButton, 15, 195))
  assert.ok(span(downButton, 12, 195) < span(downButton, 15, 195))
})
