// Real Edge input against the local workbench UI. No native bridge or network.
const assert = require('node:assert/strict')
const path = require('node:path')
const {chromium} = require(process.env.PLAYWRIGHT_PATH || 'playwright')
const {app} = require('../src-tauri/tauri.conf.json')
const origin = 'http://localhost'
const types = {html:'text/html; charset=utf-8', mjs:'text/javascript', css:'text/css', svg:'image/svg+xml'}
const settle = page => page.evaluate(() => new Promise(resolve =>
  requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))

function near(actual, expected, tolerance, label) {
  assert.ok(Math.abs(actual - expected) <= tolerance, label + '，预期 ' + expected + '，实测 ' + actual)
}

const snapshot = page => page.evaluate(() => {
  const {view,getSelection,getStep} = __workbenchTest
  const {x,y,width,height} = document.querySelector('#viewer').getBoundingClientRect()
  return {
    camera:view.getCamera(), ids:getSelection(), mol:getStep().mol, drawing:view.getMolecule(),
    points:view.projectAtoms(), box:{x,y,width,height}
  }
})

function unchanged(before, after, label) {
  assert.deepEqual(after.mol, before.mol, label + ' 更改了步骤结构')
  assert.deepEqual(after.drawing, before.drawing, label + ' 更改了画布结构')
  assert.deepEqual(after.ids, before.ids, label + ' 更改了选区')
}

// Start on a visible atom, even in drawing and handle modes. Keep enough room
// for the whole gesture on the narrow layout and avoid floating controls.
async function target(page, offCenter = false) {
  const point = await page.evaluate(offCenter => {
    const {view} = __workbenchTest
    const selected = __workbenchTest.getSelection()
    const stage = document.querySelector('#stage')
    const {x,y,width,height} = document.querySelector('#viewer').getBoundingClientRect()
    const choices = []
    for (const p of view.projectAtoms()) {
      if (selected.includes(p.id)) continue
      if (p.x < 30 || p.y < 30 || p.x > width-60 || p.y > height-45) continue
      const distance = Math.hypot(p.x-width/2,p.y-height/2)
      if (offCenter && distance < 45) continue
      const el = document.elementFromPoint(x+p.x,y+p.y)
      if (!stage.contains(el) || el.closest('button,input,select,[role=button]')) continue
      if (view.pick(p.x,p.y)?.id === p.id) choices.push({id:p.id, x:x+p.x, y:y+p.y, distance})
    }
    return choices.sort((a,b) => offCenter ? b.distance-a.distance : a.distance-b.distance)[0]
  }, offCenter)
  assert.ok(point, '画布内找不到可见的测试原子')
  return point
}

const cursor = (page, point) => page.evaluate(({x,y}) =>
  getComputedStyle(document.elementFromPoint(x,y)).cursor, point)

async function drag(page, tool, button, dx, dy, start, steps=4) {
  const label = tool + ' / ' + button
  const p = start ?? await target(page)
  const {mouse} = page
  await mouse.move(p.x, p.y)
  const idle = await cursor(page, p)
  const before = await snapshot(page)
  await mouse.down({button})
  try {
    await mouse.move(p.x + dx, p.y + dy, {steps})
  } finally {
    await mouse.up({button})
  }
  await settle(page)
  const after = await snapshot(page)
  unchanged(before, after, label)
  await mouse.move(p.x - 12, p.y + 9)
  await mouse.move(p.x, p.y)
  await settle(page)
  const released = await snapshot(page)
  unchanged(after, released, label + ' 松手后')
  assert.deepEqual(released.camera, after.camera, label + ' 松手后仍在移动相机')
  assert.equal(await cursor(page,p), idle, label + ' 松手后光标未恢复')
  return {before,after}
}

async function pan(page, tool) {
  const dx = 31, dy = 17
  const {before,after} = await drag(page,tool,'middle',dx,dy)
  const a = before.camera, b = after.camera
  near(b.panX-a.panX,dx,1,tool + ' 中键平移 X / CSS px')
  near(b.panY-a.panY,dy,1,tool + ' 中键平移 Y / CSS px')
  for (const key of ['yaw','pitch','roll','zoom']) assert.equal(b[key],a[key],tool + ' 中键改变 ' + key)
  for (const p of before.points) {
    const q = after.points.find(v => v.id === p.id)
    near(q.x-p.x,dx,1,tool + ' 原子投影 X')
    near(q.y-p.y,dy,1,tool + ' 原子投影 Y')
  }
}

async function roll(page, tool, offset) {
  const {camera,box}=await snapshot(page)
  const cx=box.x+box.width/2+camera.panX, cy=box.y+box.height/2+camera.panY
  const p={x:Math.round(cx-30),y:Math.round(cy+offset)}
  const {before,after} = await drag(page,tool,'right',60,0,p)
  const a = before.camera, b = after.camera
  for (const key of ['yaw','pitch','zoom','panX','panY']) assert.equal(b[key],a[key],tool + ' 右键改变 ' + key)
  // The screen y axis points down. A positive signed angle is clockwise.
  const vector = ([p,q]) => [q.x-p.x, q.y-p.y]
  const [x,y] = vector(before.points)
  const [u,v] = vector(after.points)
  const angle = Math.atan2(x*v-y*u, x*u+y*v)
  const expected=Math.atan2(p.y-cy,p.x+60-cx)-Math.atan2(p.y-cy,p.x-cx)
  near(angle,expected,.01,tool + ' 右键应跟随指针经过的角度')
  near(b.roll-a.roll,angle,.002,tool + ' roll 与投影转角 / rad')
}

async function nearPivot(page) {
  const {camera,box}=await snapshot(page)
  const p={x:box.x+box.width/2+camera.panX-65,y:box.y+box.height/2+camera.panY+8}
  const angles=[]
  for (const steps of [1,6,100]) {
    const {before,after}=await drag(page,'navigate','right',130,0,p,steps)
    const angle=after.camera.roll-before.camera.roll
    assert.ok(angle<0 && angle>-Math.PI)
    angles.push(angle)
    near(angle,angles[0],1e-6,'平移后掠过支点，转角随采样次数变化')
  }
  console.log('PASS 距支点 8 CSS px，1、6、100 段转角（度）',angles.map(a=>a*180/Math.PI))
}

async function circle(page) {
  const start=await snapshot(page), {box,camera}=start
  // A fractional CSS layout must cross the actual pivot, not a rounded pixel.
  const x=box.x+box.width/2+camera.panX
  const y=box.y+box.height/2+camera.panY
  const {mouse}=page
  await mouse.move(x+72,y)
  await mouse.down({button:'right'})
  try {
    for (const [dx,dy] of [[0,72],[-72,0],[0,-72],[72,0]]) {
      await mouse.move(x+dx,y+dy,{steps:5})
    }
    near((await snapshot(page)).camera.roll-camera.roll,Math.PI*2,.001,'完整圆周')
    await mouse.move(x-72,y,{steps:1})
  } finally {
    await mouse.up({button:'right'})
  }
  const after=await snapshot(page)
  near(after.camera.roll-camera.roll,Math.PI*2,1e-6,'快速穿心不应翻转')
  unchanged(start,after,'绕圈')
  const p=await target(page,true)
  const result=await drag(page,'navigate','right',20,10,p)
  assert.ok(Number.isFinite(result.after.camera.roll))
  console.log('PASS 右键绕圈、穿心、从原子起拖')
}

async function rotate(page) {
  const {before,after} = await drag(page,'navigate','left',37,0)
  assert.ok(after.camera.yaw > before.camera.yaw, '左键向右拖动应增加 yaw')
  near(after.camera.pitch,before.camera.pitch,1e-6,'水平拖动不应改变 pitch')
  assert.equal(after.camera.roll,before.camera.roll)
  assert.ok(before.points.some((p,i) => Math.abs(after.points[i].x-p.x) > 1), '左键未改变原子投影')
  return after
}

function anchored(before, after, id, label) {
  const a = before.points.find(p => p.id === id)
  const b = after.points.find(p => p.id === id)
  near(after.box.x+b.x, before.box.x+a.x, 1, label + ' 光标锚点 X / CSS px')
  near(after.box.y+b.y, before.box.y+a.y, 1, label + ' 光标锚点 Y / CSS px')
  unchanged(before,after,label)
}

async function zoom(page) {
  const p = await target(page,true)
  await page.mouse.move(p.x,p.y)
  const before = await snapshot(page)
  await page.mouse.wheel(0,-160)
  await page.waitForFunction(z => __workbenchTest.view.getCamera().zoom > z, before.camera.zoom)
  await settle(page)
  const after = await snapshot(page)
  anchored(before,after,p.id,'滚轮放大')
  const radius = state => state.points.find(q => q.id === p.id).r
  assert.ok(radius(after) > radius(before), '滚轮未放大目标原子')
}

async function pivot(page) {
  const {id} = await target(page,true)
  await page.evaluate(id => { __workbenchTest.selectAtoms([id]); __workbenchTest.setTool('navigate') }, id)
  await settle(page)
  const before = await snapshot(page)
  const p = before.points.find(p => p.id === id)
  assert.deepEqual(before.ids,[id])
  assert.ok(Math.hypot(p.x-before.box.width/2,p.y-before.box.height/2) > 40, '旋转中心测试须选偏心原子')
  await page.locator('[data-studio=view]').click()
  await page.locator('[data-studio=pivotSelection]').click()
  await settle(page)
  anchored(before, await snapshot(page), id, '设置所选原子为旋转中心')
  anchored(before, await rotate(page), id, '绕所选原子旋转')
}

async function exercise(page) {
  await page.evaluate(() => {
    __workbenchTest.openPreset('solvGlycerol')
    __workbenchTest.navigate('build')
    __workbenchTest.selectAtoms([__workbenchTest.getStep().mol.atoms[0].id])
    __workbenchTest.setTool('navigate')
    __workbenchTest.view.setDisplay({mode:'ball',projection:'orthographic'})
    __workbenchTest.view.reset()
  })
  await settle(page)
  const initial = await snapshot(page)
  assert.equal(initial.mol.atoms.length,14)
  assert.equal(initial.ids.length,1)
  console.log('画布',initial.box,'后端',await page.evaluate(() => __workbenchTest.view.backend()))
  for (const tool of ['navigate','select','draw','measure','handles']) {
    await page.evaluate(tool => { __workbenchTest.view.reset(); __workbenchTest.setTool(tool) }, tool)
    await settle(page)
    const control = page.locator(tool === 'handles' ? '[data-studio=handles]' : '[data-tool=' + tool + ']')
    assert.equal(await control.getAttribute('aria-pressed'),'true',tool + ' 工具未激活')
    assert.deepEqual((await snapshot(page)).ids,initial.ids,tool + ' 切换工具丢失选区')
    await pan(page,tool)
    await roll(page,tool,-60)
    await roll(page,tool,60)
    assert.equal(await control.getAttribute('aria-pressed'),'true',tool + ' 导航后工具未保持')
    console.log('PASS',tool,'中键平移、右键旋转、松手恢复')
  }
  await page.evaluate(() => __workbenchTest.setTool('navigate'))
  await nearPivot(page)
  await circle(page)
  await page.keyboard.press('f')
  await settle(page)
  assert.deepEqual((await snapshot(page)).camera,initial.camera,'F 未复位旋转与平移')
  await rotate(page)
  await zoom(page)
  await page.keyboard.press('f')
  await settle(page)
  assert.deepEqual((await snapshot(page)).camera,initial.camera,'F 未复位自由旋转与缩放')
  await pivot(page)
  console.log('PASS 左键自由旋转、滚轮锚定、F 复位、绕所选原子旋转')
}

async function session(browser, width, height, dpr) {
  const ctx = await browser.newContext({viewport:{width,height},deviceScaleFactor:dpr,
    offline:true,serviceWorkers:'block',reducedMotion:'reduce',acceptDownloads:false})
  const errors = []
  try {
    await ctx.route('**/*', route => {
      const request = route.request(), url = new URL(request.url())
      const match = /^\/([\w-]+\.(html|mjs|css|svg))$/.exec(url.pathname)
      if (url.origin !== origin || !match || request.method() !== 'GET') {
        errors.push('拒绝非静态请求 ' + url.href)
        return route.abort()
      }
      return route.fulfill({path:path.resolve(__dirname,'../ui',match[1]),contentType:types[match[2]],
        headers:{'Content-Security-Policy':app.security.csp}})
    })
    const page = await ctx.newPage()
    page.setDefaultTimeout(10000)
    page.on('pageerror', e => errors.push(e.message))
    const software = process.argv.includes('--software') ? '&software' : ''
    await page.goto(origin + '/index.html?workbenchTest' + software)
    await page.waitForFunction(() => document.body.dataset.ready === 'yes' && !!window.__workbenchTest)
    assert.deepEqual(await page.evaluate(() => [navigator.onLine, '__TAURI__' in window, devicePixelRatio]),
      [false,false,dpr])
    console.log(width + ' × ' + height,'DPR',dpr)
    await exercise(page)
    assert.deepEqual(errors,[])
  } finally {
    if (errors.length) console.error(errors)
    await ctx.close()
  }
}

async function run() {
  const args = ['--disable-background-networking']
  if (process.argv.includes('--swiftshader')) args.push('--use-angle=swiftshader','--enable-unsafe-swiftshader')
  const browser = await chromium.launch({headless:true,channel:'msedge',executablePath:process.env.EDGE_PATH,args})
  try {
    console.log('Edge',browser.version(),args)
    await session(browser,940,620,1)
    await session(browser,1440,900,2)
  } finally {
    await browser.close()
  }
}

run().catch(error => { console.error(error); process.exitCode = 1 })
