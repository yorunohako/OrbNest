import test from 'node:test'
import assert from 'node:assert/strict'
import {createShell} from '../ui/island-shell.mjs'

const items = Array.from({length:6}, (_, id) => ({id, icon:`<path id="icon-${id}" d="M-9 0H9"/>`}))
const pair = items.slice(0, 2)
const icons = svg => [...svg.matchAll(/id="icon-(\d+)"/g)].map(m => Number(m[1]))

test('单条及待机共用外框，最新图标由控制器独立绘制', () => {
  const shell = createShell()
  const standby = shell.frame([], 0)
  assert.equal(standby.left, 0)
  assert.equal(standby.settled, true)
  assert.deepEqual(shell.frame([items[0]], 1), standby)
  shell.frame(pair, 2)
  shell.frame(pair, 100)
  assert.deepEqual(shell.frame([], 101), standby)
  assert.deepEqual(shell.frame([items[1]], 102), standby)
})

test('前球固定，最多四道月牙在有动作时每层压窄 3 px，图标不缩放', () => {
  const shell = createShell()
  let now = 0
  for (const action of [false, true, false]) {
    for (let n = 2; n <= 6; n++) {
      const group = items.slice(0, n)
      group[n-1] = {...group[n-1], action}
      const {svg, left, settled} = shell.frame(group, ++now, true)
      assert.equal(settled, true)
      assert.equal(left, 38 + (n - 2) * (action ? 3 : 6))
      assert.deepEqual(icons(svg), [0])
      assert.match(svg, /translate\(17 17\)/)
      assert.doesNotMatch(svg, /scale\(|filter=/)
    }
  }
})

test('分裂、合拢和插入继承事件时的位置与速度，丢帧后直接收敛', () => {
  const shell = createShell()
  const single = pair.slice(1)
  shell.frame(pair, 0)
  const opening = shell.frame(pair, 60)
  assert.ok(!opening.settled && opening.left > 0 && opening.left < 38)
  assert.equal(shell.frame(single, 60).left, opening.left)
  assert.ok(shell.frame(single, 61).left > opening.left)
  const closing = shell.frame(single, 100)
  assert.ok(closing.left < opening.left)
  assert.equal(shell.frame(items, 100).left, closing.left)
  assert.ok(shell.frame(items, 101).left < closing.left)
  const full = shell.frame(items, 500)
  assert.equal(full.settled, true)
  assert.equal(full.left, 62)
  const compact = items.map(item => ({...item, action:true}))
  assert.equal(shell.frame(compact, 505).left, full.left)
  assert.ok(shell.frame(compact, 550).left < full.left)
  const reduced = shell.frame(compact, 551, true)
  assert.equal(reduced.left, 50)
  assert.equal(reduced.settled, true)
  assert.deepEqual(shell.frame(compact, 552), reduced)
})

test('乱序退场按身份交接前球，多条一起收回时不闪出后层图标', () => {
  const shell = createShell()
  const rest = [items[0], items[2], items[4], items[5]]
  shell.frame(items, 0, true)
  shell.frame(rest, 1)
  assert.deepEqual(icons(shell.frame(rest, 250).svg), [0])
  const next = rest.slice(1)
  shell.frame(next, 251)
  const exchange = shell.frame(next, 290)
  assert.deepEqual(icons(exchange.svg).sort(), [0, 2])
  const front = shell.frame(next, 500)
  assert.equal(front.left, 44)
  assert.deepEqual(icons(front.svg), [2])
  const last = [items.at(-1)]
  for (let t = 501; t < 750; t += 12) {
    const {svg} = shell.frame(last, t)
    assert.ok(icons(svg).every(id => id === 2))
  }
  assert.deepEqual(shell.frame(last, 800), createShell().frame(last, 800))
})

test('前球尚未交接完又收到多条时，只保留交接中的两个图标', () => {
  const shell = createShell()
  const burst = Array.from({length:32}, (_, id) => ({id, icon:`<path id="icon-${id}"/>`}))
  for (let i = 0; i <= 26; i++) {
    const page = burst.slice(i, i+6)
    const {svg, left} = shell.frame(page, 10*i, i === 0)
    assert.equal(left, 62)
    assert.ok(icons(svg).length <= 2)
    assert.ok(!icons(svg).includes(i+5))
  }
  const end = shell.frame(burst.slice(-6), 600)
  assert.equal(end.settled, true)
  assert.deepEqual(icons(end.svg), [26])
})
