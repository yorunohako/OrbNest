// 使用内置甘油结构和临时浏览器下载。仅核对生成的文件，不连接后台或提交计算。
const openExample = require('./open-example.cjs')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright')
const ui = path.resolve(__dirname, '../ui')
const qa = process.env.ORBNEST_QA_DIR || fs.mkdtempSync(path.join(require('node:os').tmpdir(),'orbnest-special-'))
const mime = { '.mjs':'text/javascript', '.js':'text/javascript',
  '.html':'text/html; charset=utf-8', '.css':'text/css', '.svg':'image/svg+xml' }
const wide = {width:1360, height:840}
const origin = 'https://orbnest.invalid'
const lf = s => s.replace(/\r\n?/g, '\n')

async function exercise(browser) {
  const page = await browser.newPage({ viewport:wide, offline:true, serviceWorkers:'block',
    reducedMotion:'reduce', acceptDownloads:true })
  page.setDefaultTimeout(6500)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    const file = path.resolve(ui, url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1)))
    if (url.origin !== origin || !file.startsWith(ui + path.sep) || !fs.existsSync(file)) {
      errors.push(url.href)
      return route.abort()
    }
    return route.fulfill({path:file, contentType:mime[path.extname(file)]})
  })
  const $ = s => page.locator(s)
  const dialog = $('dialog.special-dialog[open]')
  const editor = dialog.locator('.spec-editor')
  const preview = dialog.locator('.spec-preview pre')
  const apply = dialog.locator('[data-special-apply]')
  const raw = $('#panel [name=raw]')
  const field = name => editor.locator('[name="' + name + '"]')
  const label = name => editor.getByLabel(name,{exact:true})
  const entry = id => dialog.locator('button[data-special-id="' + id + '"]')
  const status = dialog.locator('.spec-foot [role=status]')
  const enter = async id => {
    await $('#panel button[data-visual]').click()
    await dialog.waitFor()
    if (id) await entry(id).click()
  }
  const cancel = async () => {
    await dialog.locator('[data-special-cancel]').click()
    await dialog.waitFor({state:'hidden'})
  }
  const valid = async pattern => {
    assert.ok(await apply.isEnabled(), await status.innerText())
    assert.ok(await preview.isVisible())
    const input = lf(await preview.textContent())
    assert.match(input,pattern)
    return input
  }
  const invalid = async pattern => {
    assert.ok(await apply.isDisabled(), '缺少必要输入时仍能应用')
    assert.match(await status.innerText(),pattern)
    assert.equal(await preview.textContent(),'')
  }
  const save = async (button, extension) => {
    // 浏览器下载不切换当前项目。旧项目每次保存都需确认另存副本。
    if (extension === '.orbp') {
      await button.click()
      button = $('#dialog[open]').filter({hasText:'另存 1.1 副本'}).getByRole('button',{name:'另存副本'})
    }
    const [download] = await Promise.all([page.waitForEvent('download'), button.click()])
    const name = download.suggestedFilename()
    assert.ok(name.toLowerCase().endsWith(extension))
    if (extension === '.orbp') {
      assert.notEqual(name,'fixture.orbp','专项保存不能覆盖旧项目')
      assert.match(name,/ - 1\.1\.orbp$/i)
      assert.equal((await $('#name').getAttribute('title')).split(' · ')[0],'fixture.orbp')
      assert.equal(await $('#saveState').innerText(),'未保存')
    }
    return fs.readFileSync(await download.path(),'utf8')
  }
  const exportInput = async () => lf(await save($('#panel .export-input'),'.gjf'))
  const snap = async (name, tail = false) => {
    if (tail) await preview.evaluate(el => { el.scrollTop = el.scrollHeight })
    await page.mouse.move(2,2)
    assert.ok(await dialog.evaluate(el => {
      const r = el.getBoundingClientRect()
      return r.x >= 0 && r.y >= 0 && r.right <= innerWidth && r.bottom <= innerHeight &&
        el.scrollWidth <= el.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth
    }), '专项设置超出窗口')
    for (const control of [editor, preview, apply]) {
      const box = await control.boundingBox()
      assert.ok(box && box.y >= 0 && box.y + box.height <= page.viewportSize().height, '专项栏或应用按钮超出窗口')
    }
    await page.screenshot({path:path.join(qa,'v3-special-' + name + '.png')})
  }
  const start = async () => {
    await page.goto(origin)
    await page.waitForFunction(() => document.body.dataset.ready === 'yes', null, {timeout:30000})
    assert.equal(await page.evaluate(() => navigator.onLine),false)
    assert.match(await $('#engine').textContent(),/本地三维/)
  }
  const projects = []
  let baseline
  const commit = async (id, expected) => {
    await apply.click()
    await dialog.waitFor({state:'hidden'})
    assert.equal(await raw.inputValue(),expected)
    assert.equal(await exportInput(),expected)
    const text = await save($('#save'),'.orbp')
    const project = JSON.parse(text)
    assert.equal(project.version,3)
    const {visual} = project.steps.find(s => s.id === project.activeId)
    assert.equal(visual.id,id)
    assert.ok(visual.state && typeof visual.state === 'object')
    projects.push({id,expected,text})
    await $('#undo').click()
    assert.equal(await raw.inputValue(),baseline, id + ' 撤销没有恢复原始 GJF')
    console.log('PASS · ' + id + ' 预览、应用、导出、保存、撤销')
  }

  try {
    await start()
    const { O1, H7 } = await openExample(page)
    console.log(new Date().toISOString(), 'Edge', browser.version())
    baseline = await raw.inputValue()
    assert.match(baseline,/Opt Freq/)
    // 顺序决定附加段中的序号。
    await $('[data-tool=select]').click()
    await page.mouse.click(...O1)
    await $('.sites .on').filter({hasText:'O1–H7'}).waitFor()
    await page.keyboard.down('Shift')
    await page.mouse.click(...H7)
    await page.keyboard.up('Shift')
    await $('.selection-layer span').filter({hasText:'已选 2 个原子'}).waitFor()
    await enter('constraints')
    assert.equal(await dialog.locator('button[data-special-id]').count(),12)
    assert.equal(await field('coord-0-atom-0').inputValue(),'1')
    assert.equal(await field('coord-0-atom-1').inputValue(),'7')
    await valid(/^B 1 7 F$/m)
    await field('coord-0-atom-1').fill('1')
    await invalid(/重复/)
    await editor.locator('[data-pick]').click()
    await field('coord-0-action').selectOption('S')
    await field('coord-0-steps').fill('4')
    await field('coord-0-increment').fill('0.02')
    const scan = await valid(/^B 1 7 S 4 0\.02$/m)
    assert.match(scan,/Opt=ModRedundant/i)
    await entry('qst').click()
    await invalid(/产物/)
    await entry('scan').click()
    const rigid = await valid(/^#p .*\bScan\b/im)
    await entry('checkpoint').click()
    await valid(/%oldchk=seed\.chk[\s\S]*Geom=AllCheck Guess=Read/i)
    await entry('layers').click()
    assert.match(rigid,/^0 1\nO\nH 1 \w+$/m)
    assert.match(rigid,/^R1 0\.9739608558 10 0\.050+$/m)
    await entry('fragments').click()
    await invalid(/多重度|电子数/)
    await label('片段 1 多重度').fill('2')
    await label('片段 2 多重度').fill('2')
    const fragments = await valid(/Counterpoise=2/i)
    assert.match(fragments,/^0 1 0 2 0 2$/m)
    assert.equal(fragments.match(/\(Fragment=1\)/g)?.length,2)
    assert.equal(fragments.match(/\(Fragment=2\)/g)?.length,12)
    await entry('amber').click()
    await invalid(/AMBER|原子类型/)
    await entry('nbo').click()
    await valid(/\$NBO BNDIDX \$END/)
    await entry('constraints').click()
    assert.equal(await valid(/ModRedundant/),scan,'切换专项后丢失编辑内容')
    await snap('constraints',true)
    await commit('constraints',scan)

    await enter('basis')
    await label('O 基组').selectOption('def2TZVP')
    const basis = await valid(/B3LYP\/Gen\b/i)
    assert.match(basis,/^O 0\ndef2TZVP\n\*{4}$/im)
    assert.match(basis,/^(C H|H C) 0\n6-31G\(d\)\n\*{4}$/im)
    await snap('basis',true)
    await commit('basis',basis)

    await enter('solvent')
    await label('连续介质模型').selectOption('SMD')
    await label('芳香碳原子占比 φ').fill('1.1')
    await invalid(/占比|范围|0.*1/)
    await label('芳香碳原子占比 φ').fill('0')
    const solvent = await valid(/SCRF=\(SMD,Solvent=Generic,Read\)/i)
    assert.match(solvent,/^Eps=\d+\.\d+$/m)
    await snap('solvent',true)
    await cancel()
    assert.equal(await raw.inputValue(),baseline,'取消后设置写入了步骤')

    await enter('isotopes')
    await label('温度 · K').fill('310')
    await label('1 · O1 同位素').selectOption('18')
    const isotopes = await valid(/Freq=ReadIsotopes/i)
    const masses = isotopes.trimEnd().split('\n').slice(-15)
    assert.match(masses[0],/^310\.0 1\.0/)
    assert.equal(masses[1],'18')
    assert.equal(masses[7],'1')
    await snap('isotopes')
    await commit('isotopes',isotopes)

    await enter('light')
    await label('入射光 1').fill('0')
    await invalid(/正数|波长/)
    await label('入射光 1').fill('532')
    await editor.getByRole('button',{name:'添加入射光'}).click()
    await label('入射光 2 单位').selectOption('au')
    await label('入射光 2').fill('0')
    const light = await valid(/^532\.0nm 0\.0$/m)
    assert.match(light,/Polar CPHF=RdFreq/i)
    await page.setViewportSize({width:940,height:620})
    await snap('narrow',true)
    assert.equal(await valid(/RdFreq/),light)
    await page.setViewportSize(wide)
    await commit('light',light)

    // 刷新移除整页状态，从下载文件重开，避免只验证原内存中的草稿。
    await start()
    for (const {id,text,expected} of projects) {
      const [picker] = await Promise.all([page.waitForEvent('filechooser'),$('#open').click()])
      await picker.setFiles({name:id+'.orbp',mimeType:'application/json',buffer:Buffer.from(text)})
      await page.waitForFunction(value => document.querySelector('#panel [name=raw]')?.value === value,expected)
      assert.equal(await exportInput(),expected)
      await enter()
      assert.equal(await entry(id).getAttribute('aria-pressed'),'true')
      assert.equal(await valid(/#p/i),expected)
      await cancel()
      console.log('PASS · ' + id + ' 重开后表单、预览及 GJF 一致')
    }
    assert.deepEqual(errors,[])
  } catch (error) {
    console.error(errors,await $('#toast,.spec-foot [role=status],.param-error').allTextContents())
    await page.screenshot({path:path.join(qa,'v3-special-failure.png')}).catch(()=>{})
    throw error
  }
}

async function run() {
  fs.mkdirSync(qa,{recursive:true})
  console.log('截图目录',qa)
  const browser = await chromium.launch({headless:true, channel:'msedge', executablePath:process.env.EDGE_PATH,
    args:['--disable-background-networking']})
  try { await exercise(browser) } finally { await browser.close() }
}
run().catch(error => { console.error(error); process.exitCode=1 })
