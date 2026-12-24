// Offline acceptance suite. No HTTP listener, user profile, Tauri IPC or solver.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright')
const root = path.resolve(__dirname, '..')
const tauri = require('../src-tauri/tauri.conf.json')
const origin = 'http://localhost'
const viewport = {width:1440, height:900}
const entry = origin + '/index.html'
const flags = ['--disable-background-networking']
if (process.argv.includes('--swiftshader')) flags.push('--use-angle=swiftshader','--enable-unsafe-swiftshader')

const log = [
  ' #p HF/STO-3G SP', ' ------------', ' Charge = 0 Multiplicity = 1',
  ' SCF Done: E(RHF) = -1.125000 A.U. after 5 cycles', ' Error termination via Lnk1e', ''
].join('\n')

function versions() {
  const lock = require('../package-lock.json')
  const native = file => fs.readFileSync(path.join(root, 'src-tauri', file), 'utf8')
  for (const p of [tauri, require('../package.json'), lock, lock.packages['']]) assert.equal(p.version, '1.1.0')
  for (const file of ['Cargo.toml','Cargo.lock']) {
    assert.match(native(file), /^name = "orbnest"\r?\nversion = "1\.1\.0"$/m, file)
  }
  assert.equal(tauri.identifier, 'app.orbnest.desktop.v1')
  assert.equal(tauri.productName, 'OrbNest')
  assert.equal(tauri.app.windows[0].title, 'OrbNest 1.1.0')
  assert.match(tauri.app.security.csp, /(?:^|;)\s*worker-src 'self'\s*(?:;|$)/)
  assert.equal(native('src/native_jobs.rs').match(/const PRODUCT: &str = "([^"]+)"/)?.[1], tauri.identifier)
}

async function legacyProjects() {
  const {glycerol} = await import('./fixtures/molecules.mjs')
  const {createProject, editStep} = await import('../ui/flow.mjs')
  const {visualPatch} = await import('../ui/visual.mjs')
  const v1 = createProject('合成项目一', glycerol())
  const base = createProject('合成项目二', glycerol())
  const patch = visualPatch(base.steps[0], 'constraints', {rows:[{ids:['O1','C2'], action:'F'}]})
  const v2 = editStep(base, {type:'update', id:base.activeId, patch})
  assert.deepEqual([v1.version, v2.version], [1,2])
  return [v1, v2]
}

async function session(browser, qa, name, dpr, test) {
  const ctx = await browser.newContext({viewport, deviceScaleFactor:dpr, offline:true,
    reducedMotion:'reduce', serviceWorkers:'block', acceptDownloads:true})
  const errors = []
  const types = {html:'text/html; charset=utf-8', mjs:'text/javascript', css:'text/css', svg:'image/svg+xml'}
  await ctx.route('**/*', route => {
    const url = new URL(route.request().url())
    const match = /^\/([\w-]+\.(html|mjs|css|svg))$/.exec(url.pathname)
    if (url.origin !== origin || !match || route.request().method() !== 'GET') {
      errors.push('拒绝非静态请求 ' + url.href)
      return route.abort()
    }
    return route.fulfill({path:path.join(root,'ui',match[1]), contentType:types[match[2]],
      headers:{'Content-Security-Policy':tauri.app.security.csp}})
  })
  const page = await ctx.newPage()
  page.setDefaultTimeout(10000)
  page.on('pageerror', e => errors.push(e.message))
  await page.addInitScript(() => {
    window.violations = []
    addEventListener('securitypolicyviolation', e => violations.push(e.violatedDirective + ' ' + e.blockedURI))
  })
  async function start(query) {
    await page.goto(entry + query)
    await page.waitForFunction(() => document.body.dataset.ready === 'yes', null, {timeout:30000})
    assert.equal(await page.evaluate(() => navigator.onLine), false)
    await page.locator('#new').waitFor()
    assert.ok(await page.locator('#work').isHidden())
    assert.ok(await page.locator('#recent').isHidden())
    assert.equal(await page.evaluate(() => localStorage.getItem('workspace-profile')), null)
    await page.evaluate(value => localStorage.setItem('workspace-profile', value), name)
  }
  try {
    console.log(name, viewport, 'DPR', dpr)
    await test(page, start)
    assert.deepEqual(await page.evaluate(() => window.violations), [])
    assert.deepEqual(errors, [])
    console.log('PASS', name)
  } catch (error) {
    console.error(name, errors, await page.locator('#toast, dialog[open], .grid-status').allTextContents())
    await page.screenshot({path:path.join(qa, name + '-failure.png')}).catch(() => {})
    throw error
  } finally {
    await ctx.close()
  }
}

// An in-memory, deny-by-default bridge exposes only file copies and an empty,
// unconfigured queue. It never opens a native window or resolves a disk path.
async function migration(page, start, projects) {
  await page.addInitScript(originals => {
    const files = originals.map((project,i) => ({
      name:'legacy-' + i + '.orbp', path:'legacy-' + i + '.orbp', text:JSON.stringify(project)
    }))
    const trace = window.trace = {saves:[], refused:[], index:0}
    window.__TAURI__ = {core:{invoke:async (command,args) => {
      switch (command) {
        case 'window_action': return false
        case 'job_status': return {available:false, cores:4}
        case 'job_list': return []
        case 'open_files': if (args.kind === 'project') return [files[trace.index]]; break
        case 'accept_project': if (args.path === files[trace.index].path) return true; break
        case 'save_text':
          trace.saves.push(args)
          return 'copy-' + trace.index + '.orbp'
      }
      trace.refused.push(command)
      throw Error(command)
    }}}
  }, [...projects, {...projects[0], version:999, name:'未知版本'}])
  await start('?workbenchTest')
  assert.equal(await page.evaluate(() => '__workbenchTest' in window), false, '桌面入口须关闭测试钩子')
  const click = s => page.locator(s).click()
  for (const [index, source] of projects.entries()) {
    await page.evaluate(i => { trace.index = i; trace.saves = [] }, index)
    await click(index ? '#open' : '#startOpen')
    await page.locator('#name').filter({hasText:source.name}).waitFor()
    await click('#save')
    await click('#dialog button[value=""]')
    await page.locator('#dialog').waitFor({state:'hidden'})
    assert.deepEqual(await page.evaluate(() => trace.saves), [])
    await click('#save')
    await click('#dialog button[value=ok]')
    await page.waitForFunction(() => trace.saves.length === 1)
    const [save] = await page.evaluate(() => trace.saves)
    assert.equal(save.path, null, '旧项目只能另存')
    assert.equal(save.newOnly, true, '原生另存必须拒绝覆盖已有文件')
    const copy = JSON.parse(save.text)
    assert.equal(copy.version, 3)
    assert.deepEqual(copy.steps[0].mol, source.steps[0].mol)
    assert.deepEqual(copy.steps[0].visual, source.steps[0].visual)
    await click('#save')
    await page.waitForFunction(() => trace.saves.length === 2)
    assert.equal(await page.evaluate(() => trace.saves[1].path), 'copy-' + index + '.orbp')
  }
  await page.evaluate(() => { trace.index = 2 })
  await click('#open')
  await page.locator('#toast').filter({hasText:'无法打开此项目'}).waitFor()
  assert.equal(await page.locator('#name').innerText(), 'copy-1')
  await click('#checkFlow')
  await page.locator('dialog[open] [data-settings]').waitFor()
  assert.equal(await page.locator('dialog[open] [data-submit]').count(), 0)
  assert.deepEqual(await page.evaluate(() => trace.refused), [])
}

async function saveAsProject(page, start) {
  await page.addInitScript(() => {
    const state=window.fileTest={files:{}, writes:[], target:'A.orbp'}
    window.__TAURI__={core:{invoke:async (cmd,args)=>{
      switch(cmd) {
        case 'window_action': return false
        case 'job_status': return {available:false,cores:4}
        case 'job_list': return []
        case 'save_text': {
          if (!args.path && !state.target) return null
          const path=args.path || state.target, data=JSON.parse(args.text)
          if (!args.path) {
            if (!args.newOnly) throw Error('要求以新文件另存')
            if (state.files[path]) throw Error('请选择新文件')
            data.name=path.replace(/\.orbp$/i,'')
          }
          state.files[path]=JSON.stringify(data)
          state.writes.push(path)
          return args.path || {path,name:data.name,warning:null}
        }
        case 'open_files': return [{path:state.target,name:state.target,text:state.files[state.target]}]
        case 'accept_project': return true
        case 'recent_files': return Object.keys(state.files).reverse().map(path=>({path,name:path}))
      }
      throw Error(cmd)
    }}}
  })
  await start('')
  const $=s=>page.locator(s), click=s=>$(s).click()
  const title=async s=>{await $('#name span').filter({hasText:s}).waitFor(); assert.equal(await $('#name span').innerText(),s)}
  const target=s=>page.evaluate(v=>fileTest.target=v,s)
  await click('[data-page=work]')
  await title('未命名项目')
  await click('#save')
  await title('A')
  await $('[name=stepName]').fill('A 草稿')
  await target(null)
  await click('#saveAs')
  await title('A')
  await target('A.orbp')
  await click('#saveAs')
  await $('#toast').filter({hasText:'请选择新文件'}).waitFor()
  await page.keyboard.press('Control+s')
  await page.waitForFunction(()=>fileTest.writes.length===2)
  const original=await page.evaluate(()=>fileTest.files['A.orbp'])
  const id=JSON.parse(original).projectId
  assert.match(id,/^[a-f0-9-]{36}$/)
  assert.equal(JSON.parse(original).steps[0].name,'A 草稿')
  await $('[name=stepName]').fill('B 草稿')
  await target('样品.B.orbp')
  await page.keyboard.press('Control+Shift+s')
  await title('样品.B')
  assert.ok(await $('#undo').isDisabled())
  assert.ok((await $('#name').getAttribute('title')).includes('样品.B.orbp'))
  await $('[name=stepName]').fill('只在 B 修改')
  await page.keyboard.press('Control+s')
  await page.waitForFunction(()=>fileTest.writes.length===4)
  await $('#saveState').filter({hasText:'已保存'}).waitFor()
  const state=await page.evaluate(()=>fileTest)
  assert.deepEqual(state.writes,['A.orbp','A.orbp','样品.B.orbp','样品.B.orbp'])
  assert.equal(state.files['A.orbp'],original)
  const copied=JSON.parse(state.files['样品.B.orbp'])
  assert.match(copied.projectId,/^[a-f0-9-]{36}$/)
  assert.notEqual(copied.projectId,id)
  assert.equal(copied.legacyProjectName,undefined)
  assert.equal(JSON.parse(state.files['样品.B.orbp']).name,'样品.B')
  await click('[data-page=projects]')
  await $('#resume').filter({hasText:'样品.B.orbp'}).waitFor()
  await target('A.orbp')
  await click('#open')
  await title('A')
  assert.equal(await $('[name=stepName]').inputValue(),'A 草稿')
  await target('样品.B.orbp')
  await click('#open')
  await title('样品.B')
  assert.equal(await $('[name=stepName]').inputValue(),'只在 B 修改')
  await page.evaluate(()=>{
    const old=JSON.parse(fileTest.files['A.orbp'])
    old.name='未命名项目'
    fileTest.files['旧样本.orbp']=JSON.stringify(old)
  })
  await target('旧样本.orbp')
  await click('#open')
  await title('旧样本')
  assert.equal(await page.evaluate(()=>fileTest.writes.length),4)
  await page.evaluate(()=>{
    const old=JSON.parse(fileTest.files['A.orbp'])
    delete old.projectId
    old.name='  '
    fileTest.files['旧样本.orbp']=JSON.stringify(old)
  })
  await click('#open')
  await page.waitForFunction(()=>!document.querySelector('#shell').inert)
  await page.keyboard.press('Control+s')
  await page.waitForFunction(()=>fileTest.writes.at(-1)==='旧样本.orbp')
  const old=await page.evaluate(()=>JSON.parse(fileTest.files['旧样本.orbp']))
  assert.equal(old.legacyProjectName,'旧样本')
  assert.match(old.projectId,/^[a-f0-9-]{36}$/)
  assert.equal(await page.evaluate(()=>fileTest.writes.length),5)
}

async function checkOxygen(page) {
  const pixels = await page.locator('#viewer canvas').evaluate(canvas => {
    const {width,height} = canvas
    const {data} = canvas.getContext('2d').getImageData(0,0,width,height)
    let red = 0
    for (let i = 0; i < data.length; i+=4) if (data[i] > Math.max(data[i+1],data[i+2]) + 75) red++
    return red
  })
  assert.ok(pixels > 70, '当前画布缺少氧原子图像')
}

async function viewportCheck(page, start, software, qa) {
  await start(software ? '?workbenchTest&software' : '?workbenchTest')
  assert.equal(await page.evaluate(() => '__TAURI__' in window), false)
  await page.evaluate(() => window.__workbenchTest.openPreset('solvGlycerol'))
  await page.evaluate(() => __workbenchTest.navigate('build'))
  await page.locator('#work.build').waitFor()
  const result = await page.evaluate(() => {
    const stage = document.querySelector('#stage')
    Object.assign(stage.style, {flex:'none', width:'640px', height:'480px'})
    const {x,y} = stage.getBoundingClientRect()
    stage.style.left = Math.round(x) - x + 'px'
    stage.style.top = Math.round(y) - y + 'px'
    const {view} = __workbenchTest
    view.refresh()
    view.reset()
    view.setDisplay({...view.getDisplay(), mode:'ball', projection:'orthographic'})
    view.setCamera({yaw:Math.PI/12})
    const gl = view.getGLCanvas()?.getContext('webgl2')
    const debug = gl?.getExtension('WEBGL_debug_renderer_info')
    return {backend:view.backend(), renderer:gl?.getParameter(debug?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER),
      atoms:__workbenchTest.getStep().mol.atoms, points:view.projectAtoms(), hit:view.pick(334,272)}
  })
  const {atoms, points, backend, renderer} = result
  console.log({backend,renderer, atoms:atoms.length, canvas:'640 × 480 CSS px', yaw:15})
  assert.equal(backend, software ? 'software' : 'webgl2')
  assert.match(await page.locator('#engine').innerText(), software ? /软件/ : /WebGL 2/)
  await checkOxygen(page)
  assert.equal(atoms.length,14)
  const rear = atoms[8].id, front = atoms[11].id
  const point = id => points.find(p => p.id === id)
  assert.equal(result.hit?.id, front)
  for (const id of [front,rear]) {
    const {x,y,r} = point(id)
    assert.ok(Math.hypot(x-334,y-272) < r, '回归点应同时落在两个氢球内')
  }
  assert.ok(point(front).z < point(rear).z)
  const {x,y,width,height} = await page.locator('#viewer').boundingBox()
  assert.deepEqual([width,height],[640,480])
  const mouse = page.mouse, key = page.keyboard
  const selected = () => page.evaluate(() => __workbenchTest.getSelection())
  const mol = () => page.evaluate(() => __workbenchTest.getStep().mol)
  const mode = tool => page.locator('[data-tool="' + tool + '"]').click()
  const pick = () => mouse.click(x+334,y+272)
  const box = async cancel => {
    // The orbit uses a fixed sphere fit. Frame both projected centres with
    // a small margin while keeping the independent fixed hit test above.
    const a=point(front), b=point(rear)
    await mouse.move(x+Math.max(a.x,b.x)+7,y+Math.max(a.y,b.y)+7)
    await mouse.down()
    await mouse.move(x+Math.min(a.x,b.x)-7,y+Math.min(a.y,b.y)-7,{steps:4})
    await page.locator('.selection-layer span').filter({hasText:'预选 2'}).waitFor()
    if (cancel) await key.press('Escape')
    await mouse.up()
  }
  await mode('select')
  await pick()
  assert.deepEqual(await selected(), [front])
  await page.locator('#stage').screenshot({path:path.join(qa, backend + '-pick.png')})
  await box(true)
  assert.deepEqual(await selected(), [front])
  await box(false)
  assert.deepEqual((await selected()).sort(), [rear,front].sort())

  await page.evaluate(() => {
    __workbenchTest.selectAtoms([])
    // Record what the 2D annotation layer actually paints, leaving the drawing intact.
    window.labels = []
    const ctx = document.querySelector('#viewer canvas').getContext('2d')
    const fill = ctx.fillText.bind(ctx)
    ctx.fillText = (text, ...args) => { labels.push(text); fill(text, ...args) }
  })
  await mode('measure')
  await pick()
  const carbon = point(atoms[4].id)
  await mouse.click(x+carbon.x,y+carbon.y)
  const labels = await page.evaluate(() => window.labels.join('\n'))
  const distance = Math.hypot(...['x','y','z'].map(k => atoms[11][k] - atoms[4][k]))
  assert.match(labels, /\bH12\b/)
  assert.ok(labels.includes(distance.toFixed(3) + ' Å'), labels)
  assert.deepEqual((await mol()).atoms, atoms)

  await mode('draw')
  await pick()
  const edited = (await mol()).atoms
  assert.equal(edited[11].element, 'C', '画笔应替换前方 H12')
  assert.deepEqual(edited[8], atoms[8])
  assert.deepEqual(edited.map(({x,y,z}) => [x,y,z]), atoms.map(({x,y,z}) => [x,y,z]))
  await page.evaluate(id => __workbenchTest.selectAtoms([id]), edited[11].id)
  const snapshot = () => page.evaluate(() => ({project:__workbenchTest.getProject(),
    camera:__workbenchTest.view.getCamera(), ids:__workbenchTest.getSelection()}))
  const before = await snapshot()
  if (!software) {
    await page.evaluate(() => {
      const gl = __workbenchTest.view.getGLCanvas().getContext('webgl2')
      const ext = gl.getExtension('WEBGL_lose_context')
      if (!ext) throw Error('无法触发 WebGL 上下文丢失')
      window.restoreWebGLContext = () => ext.restoreContext()
      ext.loseContext()
    })
    await page.waitForFunction(() => __workbenchTest.view.backend() === 'software')
    assert.match(await page.locator('#engine').innerText(), /软件/)
    assert.deepEqual(await snapshot(), before)
    assert.equal(await page.evaluate(() => __workbenchTest.view.pick(334,272)?.id), edited[11].id)
    await checkOxygen(page)
    await page.evaluate(() => window.restoreWebGLContext())
    await page.waitForFunction(() => __workbenchTest.view.backend() === 'webgl2')
    assert.deepEqual(await snapshot(), before)
    await checkOxygen(page)
  }
  await key.press('Control+z')
  assert.deepEqual((await mol()).atoms, atoms)
  await page.locator('[data-studio=display]').click()
  await page.locator('[data-setting=projection][value=perspective]').click()
  await key.press('Escape')
  await page.evaluate(() => {
    document.querySelector('#stage').removeAttribute('style')
    __workbenchTest.view.setCamera({zoom:1.15, pitch:.2})
  })
  const camera = await page.evaluate(() => __workbenchTest.view.getCamera())
  await page.locator('[data-studio=view]').click()
  await page.locator('[data-studio=saveView]').click()
  await page.locator('#viewName').fill('甘油透视')
  await page.locator('#dialog button[value=ok]').click()
  await page.waitForFunction(() => __workbenchTest.getProject().studio.views.length === 1)
  await page.evaluate(id => __workbenchTest.selectAtoms([id]), front)
  await page.locator('[data-studio=lock]').click()
  assert.deepEqual(await page.evaluate(() => __workbenchTest.getProject().studio.locks[__workbenchTest.getStep().id]), [front])
  for (const action of ['delete','replace','add']) {
    assert.ok(await page.locator('#builder [data-action="'+action+'"]').isDisabled(), '锁定 H12 后不应允许 '+action)
  }
  for (const target of ['work','results','build']) await page.locator('[data-page=' + target + ']').click()
  await page.setViewportSize({width:940,height:620})
  await page.waitForFunction(() => __workbenchTest.view.projectAtoms().length === 14)
  assert.deepEqual(await page.evaluate(() => __workbenchTest.view.getCamera()), camera)
  assert.equal(await page.evaluate(() => __workbenchTest.view.getDisplay().projection), 'perspective')
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  assert.deepEqual((await mol()).atoms, atoms)
  await checkOxygen(page)
  await page.screenshot({path:path.join(qa, backend + '-narrow.png')})
  await page.setViewportSize(viewport)
}

function cube(atoms) {
  // Two opposite lobes on an 11³ lattice in Å. This is a rendering fixture.
  const values = new Array(11**3).fill(0)
  values[(4*11+5)*11+5] = -1
  values[(6*11+5)*11+5] = 1
  const z = {H:1, C:6, O:8}
  return ['Synthetic', 'OrbNest', atoms.length + ' -5 -5 -5',
    '-11 1 0 0', '-11 0 1 0', '-11 0 0 1',
    ...atoms.map(a => [z[a.element],0,a.x,a.y,a.z].join(' ')), values.join(' ')].join('\n')
}

async function workflow(page, qa) {
  const click = s => page.locator(s).click()
  const project = () => page.evaluate(() => __workbenchTest.getProject())
  const download = async selector => {
    const [file] = await Promise.all([page.waitForEvent('download'), click(selector)])
    return file
  }
  await click('[data-page=work]')
  await click('#allSites')
  await click('#branch')
  await click('#confirmBranch')
  await page.locator('[data-step-id]').nth(3).waitFor({state:'attached'})
  const initial = await project()
  assert.deepEqual(initial.steps.map(s => s.mol.atoms.length), [14,13,13,13])
  await click('#batchSteps')
  await click('[data-batch-all]')
  await page.locator('[name=batchMethod]').fill('PBE1PBE')
  await page.locator('[name=batchBasis]').fill('def2SVP')
  await page.locator('[name=batchSolvent]').selectOption('Water')
  await click('[data-batch-apply]')
  await page.locator('dialog.batch-steps').waitFor({state:'hidden'})
  const after = await project()
  assert.deepEqual(after.steps.map(s => [s.settings.charge,s.settings.multiplicity]), [[0,1],[0,2],[0,2],[0,2]])
  for (const {settings} of after.steps) {
    assert.equal(settings.method, 'PBE1PBE')
    assert.equal(settings.basis, 'def2SVP')
    assert.match(settings.route, /Solvent=Water/i)
  }
  await click('#undo')
  assert.deepEqual((await project()).steps, initial.steps)
  await click('#redo')
  assert.deepEqual((await project()).steps, after.steps)
  const gjf = await download('#panel .export-input')
  assert.match(gjf.suggestedFilename(), /\.gjf$/i)
  const text = fs.readFileSync(await gjf.path(), 'utf8')
  assert.match(text, /PBE1PBE\/def2SVP.*Solvent=Water/i)
  assert.match(text, /^0 2$/m)
  const copy = await download('#save')
  const file = path.join(qa,'branches.orbp')
  await copy.saveAs(file)
  const saved = JSON.parse(fs.readFileSync(file,'utf8'))
  assert.equal(saved.version, 3)
  const [parent] = saved.steps
  assert.deepEqual(saved.studio.locks, {[parent.id]:[parent.mol.atoms[11].id]})
  assert.equal(saved.studio.views[0].name, '甘油透视')
  assert.equal(saved.studio.display.projection, 'perspective')
  assert.deepEqual(saved.steps, after.steps)
  await page.reload()
  await page.locator('body[data-ready=yes] #startOpen').waitFor()
  const [picker] = await Promise.all([page.waitForEvent('filechooser'), click('#startOpen')])
  await picker.setFiles(file)
  await page.locator('[data-step-id]').nth(3).waitFor({state:'attached'})
  assert.deepEqual((await project()).steps, saved.steps)
  assert.deepEqual((await project()).studio, saved.studio)
  await click('[data-page=results]')
  const [logs] = await Promise.all([page.waitForEvent('filechooser'), page.getByText('导入日志',{exact:true}).click()])
  await logs.setFiles({name:'synthetic.log', mimeType:'text/plain', buffer:Buffer.from(log)})
  await page.locator('.results-page').filter({hasText:'错误结束'}).waitFor()
  const [record] = (await project()).records
  assert.equal(record.status,'error')
  assert.equal(record.electronic, -1.125)
  assert.equal(record.enthalpy, null)
  assert.deepEqual(record.evidence.electronic, {line:4, text:log.split('\n')[3]})
  await click('[data-page=research]')
  await page.locator('#rFile:enabled').waitFor()
  assert.match(await page.locator('#rFile').textContent(), /synthetic\.log/)
  await click('[data-page=results]')
  await click('.r-remove')
  await page.keyboard.press('Escape')
  await page.locator('.r-delete-dialog').waitFor({state:'detached'})
  assert.equal((await project()).records[0].id,record.id)
  await click('.r-remove')
  // Confirm and inspect on the same turn, before an unrelated close-event task.
  const afterClick=await page.evaluate(async()=>{
    document.querySelector('.r-delete-dialog .r-destructive').click()
    await Promise.resolve()
    return __workbenchTest.getProject().records.length
  })
  assert.equal(afterClick,0)
  await page.keyboard.press('Control+z')
  await click('.r-remove')
  await click('.r-delete-dialog .r-destructive')
  assert.equal((await project()).records.length,0)
  await click('[data-page=research]')
  await page.locator('#rFile:disabled').waitFor()
  assert.doesNotMatch(await page.locator('#rFile').textContent(), /synthetic\.log/)
  await click('[data-page=results]')
  await page.keyboard.press('Control+z')
  assert.equal((await project()).records[0].id,record.id)
  await click('[data-page=research]')
  await page.locator('#rFile:enabled').waitFor()
  console.log('PASS 结果移除、科研分析清除关联和撤销后重读')
  await click('[data-r-tab=grid]')
  const atoms = await page.evaluate(() => __workbenchTest.getStep().mol.atoms)
  const [worker] = await Promise.all([page.waitForEvent('worker'),
    page.setInputFiles('[data-grid-file]', {name:'synthetic.cube', mimeType:'text/plain', buffer:Buffer.from(cube(atoms))})])
  assert.equal(worker.url(), origin + '/grid-worker.mjs')
  await page.locator('[data-grid-save]:enabled').waitFor()
  assert.ok(await page.locator('[data-grid-generate]').isDisabled())
  await click('[data-grid-save]')
  await page.locator('[data-figure-lock]').uncheck()
  await page.locator('[data-figure-width]').fill('800')
  await page.locator('[data-figure-height]').fill('600')
  await page.locator('[data-figure-transparent]').check()
  const png = await download('[data-figure-save]')
  const image = path.join(qa,'synthetic-grid.png')
  await png.saveAs(image)
  const {width,height,data} = require('pngjs').PNG.sync.read(fs.readFileSync(image))
  assert.deepEqual([width,height], [800,600])
  assert.equal(data[3],0)
  assert.ok(data.some((v,i) => i%4 === 3 && v > 0), '导出 PNG 为空')
  console.log('PASS 3 个分支、批改与撤销、GJF、v3 重开、合成错误日志、11³ Cube、同源 Worker 与透明 PNG')
}

async function reviewState(page,start) {
  await start('?workbenchTest')
  const workerOrigin = page.waitForEvent('worker',{timeout:2500}).then(w=>w.url(),()=>null)
  const result = await page.evaluate(async ()=>{
    const {importLogs}=await import('./results-view.mjs')
    const [sample]=await importLogs([],[{path:'sample.log',text:' Synthetic data\n'.repeat(280000)+
      ' #p HF/STO-3G SP\n -----\n SCF Done: E(RHF) = -12.125 A.U. after 5 cycles\n Normal termination of Gaussian 16\n'}])
    return [sample.electronic,sample.evidence.electronic.line,sample.status]
  })
  assert.deepEqual(result,[-12.125,280003,'normal'])
  assert.equal(await workerOrigin,origin+'/results-worker.mjs')
  const click=s=>page.locator(s).click()
  await page.evaluate(()=>{__workbenchTest.openPreset('solvWater');__workbenchTest.navigate('build')})
  const id=await page.evaluate(()=>__workbenchTest.getProject().projectId)
  await click('#builder [data-action=library]')
  await page.locator('#structureLibrary input[type=search]').fill('Mg')
  await click('[data-structure=ionMagnesium]')
  await click('#structureLibrary [data-insert]')
  const state=()=>page.evaluate(()=>{
    const s=__workbenchTest.getStep()
    return [s.mol.atoms.length,s.settings.charge,s.settings.multiplicity]
  })
  assert.deepEqual(await state(),[4,2,1])
  await click('#builder [data-pane=list]')
  await click('#builder [data-index="3"]')
  await click('#builder [data-pane=build]')
  await click('#builder [data-action=delete]')
  await page.locator('dialog[open] #editCharge').waitFor({timeout:1800})
  await page.keyboard.press('Escape')
  assert.deepEqual(await state(),[4,2,1])
  await click('#builder [data-action=delete]')
  assert.equal(await page.locator('#editCharge').inputValue(),'0')
  await page.locator('#editSpin').fill('2')
  await click('#confirmState')
  await page.locator('#stateIssue').filter({hasText:'电子数'}).waitFor()
  await page.locator('#editSpin').fill('1')
  await click('#confirmState')
  await page.locator('dialog[open]').waitFor({state:'hidden'})
  assert.deepEqual(await state(),[3,0,1])
  await page.keyboard.press('Control+z')
  assert.deepEqual(await state(),[4,2,1])
  await page.keyboard.press('Control+y')
  assert.deepEqual(await state(),[3,0,1])
  await click('[data-page=work]')
  await click('#panel [data-mode=raw]')
  assert.match(await page.locator('#panel [name=raw]').inputValue(),/^0 1$/m)
  await click('#name')
  await page.locator('#projectName').fill('水分子')
  await click('#dialog #ok')
  assert.ok(id && await page.evaluate(()=>__workbenchTest.getProject().projectId)===id)
  await page.locator('[data-site]').first().click()
  await click('#branch')
  await click('#confirmBranch')
  await page.locator('#siteBox').filter({hasText:'原子 H2 已移除'}).waitFor()
  assert.doesNotMatch(await page.locator('.step.active').innerText(),/O_[a-f0-9]/)
  await click('[data-page=build]')
  await click('#builder [data-pane=list]')
  assert.match(await page.locator('#builder [data-index="1"]').innerText(),/H3/)
}

async function run() {
  const projects = await legacyProjects()
  versions()
  if (process.argv.includes('--preflight')) {
    const {parseLog} = await import('../ui/results.mjs')
    const {parseCube,prepareGrid,isosurface} = await import('../ui/grid-mesh.mjs')
    assert.equal(parseLog(log,'synthetic.log').electronic, -1.125)
    const grid = prepareGrid(parseCube(cube(projects[0].steps[0].mol.atoms)))
    for (const level of [-.02,.02]) assert.ok(isosurface(grid,level).triangles.length)
    console.log('PASS 版本、标识、CSP、旧项目样本、合成日志与网格，未启动浏览器')
    return
  }
  const base = process.env.ORBNEST_QA_DIR || os.tmpdir()
  fs.mkdirSync(base, {recursive:true})
  const qa = fs.mkdtempSync(path.join(base,'orbnest-check-'))
  console.log('证据目录',qa)
  console.log(new Date().toISOString(), process.version, process.platform, process.arch, flags)
  const browser = await chromium.launch({headless:true, channel:'msedge', executablePath:process.env.EDGE_PATH, args:flags})
  try {
    console.log('Edge', browser.version())
    await session(browser, qa, 'electronic-state', 1, reviewState)
    await session(browser, qa, 'migration', 1, (page,start) => migration(page,start,projects))
    await session(browser, qa, 'save-as', 1, saveAsProject)
    await session(browser, qa, 'software', 2, async (page,start) => {
      await viewportCheck(page,start,true,qa)
      await workflow(page,qa)
    })
    await session(browser, qa, 'webgl2', 1, (page,start) => viewportCheck(page,start,false,qa))
  } finally {
    await browser.close()
  }
}

run().catch(error => { console.error(error); process.exitCode = 1 })
