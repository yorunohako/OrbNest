// Real workbench layouts and pixels. Serve static UI files only, without Tauri.
const assert = require('node:assert/strict')
const path = require('node:path')
const {chromium} = require(process.env.PLAYWRIGHT_PATH || 'playwright')
const {app} = require('../src-tauri/tauri.conf.json')
const types = {html:'text/html',mjs:'text/javascript',css:'text/css',svg:'image/svg+xml'}
const origin = 'http://localhost'

async function snapshot(page) {
  return page.evaluate(async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    const {view} = __workbenchTest
    const {width,height} = view
    const points = view.projectAtoms()
    const visible = points.filter(({x,y,r,id}) => x>=r && y>=r && x+r<=width && y+r<=height &&
      view.pick(x,y)?.id===id).length
    return {width,height,points,visible,panX:view.getCamera().panX}
  })
}

async function check(browser,software) {
  const large = {width:1440,height:900}
  const context = await browser.newContext({viewport:large,deviceScaleFactor:2,offline:true,
    serviceWorkers:'block',reducedMotion:'reduce',acceptDownloads:false})
  const errors = []
  try {
    await context.route('**/*', route => {
      const req = route.request(),url = new URL(req.url())
      const file = /^\/([\w-]+\.(html|mjs|css|svg))$/.exec(url.pathname)
      if (req.method()!=='GET' || url.origin!==origin || !file) {
        errors.push(req.url())
        return route.abort()
      }
      return route.fulfill({path:path.resolve(__dirname,'../ui',file[1]),
        contentType:types[file[2]]+'; charset=utf-8',headers:{'Content-Security-Policy':app.security.csp}})
    })
    const page = await context.newPage()
    page.setDefaultTimeout(10000)
    page.on('pageerror',e=>errors.push(e.message))
    await page.goto(origin+'/index.html?workbenchTest'+(software?'&software':''))
    await page.waitForFunction(()=>document.body.dataset.ready==='yes' && window.__workbenchTest)
    const backend = await page.evaluate(()=>{
      __workbenchTest.openPreset('solvWater')
      __workbenchTest.navigate('build')
      __workbenchTest.setTool('navigate')
      return __workbenchTest.view.backend()
    })
    assert.equal(backend,software?'software':'webgl2')
    const box = await page.locator('#viewer').boundingBox()
    const x = box.x+box.width/2, y = box.y+box.height/2
    await page.mouse.move(x,y)
    await page.mouse.down({button:'middle'})
    await page.mouse.move(x+350,y)
    await page.mouse.up({button:'middle'})
    const start = await snapshot(page)
    assert.equal(start.panX,350)
    await page.locator('[data-page=work]').click()
    const work = await snapshot(page)
    await page.setViewportSize({width:940,height:620})
    const small = await snapshot(page)
    await page.locator('[data-page=build]').click()
    const build = await snapshot(page)
    for (const s of [work,small,build]) {
      assert.equal(s.visible,3,JSON.stringify(s))
      assert.ok(s.panX>0 && s.panX<start.panX)
    }
    await page.setViewportSize(large)
    assert.deepEqual((await snapshot(page)).points,start.points)
    const stats = await page.evaluate(()=>{
      const {view,openPreset} = __workbenchTest
      openPreset('solvGlycerol')
      view.setDisplay({projection:'perspective'})
      view.setCamera({yaw:.83,pitch:.38,roll:.25,panX:15,panY:8})
      const canvas = document.querySelector('#viewer canvas')
      const pixels = () => canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data
      const before = view.projectAtoms(), a = pixels()
      view.setPivot([before[6].id])
      const after = view.projectAtoms(), b = pixels()
      let changed=0
      for(let i=0;i<a.length;i+=4) if(a[i]!==b[i] || a[i+1]!==b[i+1] || a[i+2]!==b[i+2] || a[i+3]!==b[i+3]) changed++
      return {atoms:before.length, changed,shift:Math.max(...after.map((p,i)=>Math.hypot(p.x-before[i].x,p.y-before[i].y)))}
    })
    assert.equal(stats.atoms,14)
    assert.ok(stats.shift<1e-8)
    assert.equal(stats.changed,0)
    assert.deepEqual(errors,[])
    console.log(backend,[start,work,small,build].map(s=>[s.width,s.height,s.visible]),stats)
  } finally { await context.close() }
}

async function run() {
  const browser = await chromium.launch({headless:true,channel:'msedge',executablePath:process.env.EDGE_PATH,
    args:['--disable-background-networking','--use-angle=swiftshader','--enable-unsafe-swiftshader']})
  try {
    console.log('Edge',browser.version())
    await check(browser,true)
    await check(browser,false)
  } finally { await browser.close() }
}
run().catch(error=>{console.error(error);process.exitCode=1})
