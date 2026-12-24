// 离线工作台。文件读写与关闭确认只记录在内存，不提供任何执行作业的接口。
const assert = require('node:assert/strict')
const path = require('node:path')
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright')

async function fixture() {
  const { createProject, editStep } = await import('../ui/flow.mjs')
  const { workspaceProject } = await import('../ui/workspace-project.mjs')
  const { getInput } = await import('../ui/panels.mjs')
  const { glycerol } = await import('./fixtures/molecules.mjs')
  const p = workspaceProject(createProject('合成参数测试', glycerol()))
  const step = p.steps[0]
  step.autoResources = false
  Object.assign(step.settings, { method:'HF', basis:'STO-3G' })
  step.raw = getInput(step)
  return editStep(p, { type:'copy', id:p.activeId })
}

async function run() {
  const browser = await chromium.launch({ channel:'msedge', executablePath:process.env.EDGE_PATH,
    headless:true, args:['--disable-background-networking'] })
  try {
    const page = await browser.newPage({ viewport:{width:1440, height:900}, offline:true,
      reducedMotion:'reduce', serviceWorkers:'block' })
    page.setDefaultTimeout(5000)
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    const origin = 'http://localhost'
    const types = {html:'text/html; charset=utf-8', mjs:'text/javascript', css:'text/css', svg:'image/svg+xml'}
    await page.route('**/*', route => {
      const url = new URL(route.request().url())
      const file = /^\/([\w-]+\.(html|mjs|css|svg))$/.exec(url.pathname)
      if (url.origin !== origin || !file || route.request().method() !== 'GET') {
        errors.push(url.href)
        return route.abort()
      }
      return route.fulfill({path:path.join(__dirname, '../ui', file[1]), contentType:types[file[2]]})
    })
    const project = await fixture()
    await page.addInitScript(project => {
      const file = { name:'sample.orbp', path:'sample.orbp', text:JSON.stringify(project) }
      const trace = window.trace = { saves:[], closed:0, refused:[], opened:0 }
      window.__TAURI__ = {core:{invoke:async (command, args) => {
        switch (command) {
          case 'job_status': return {available:false, cores:4}
          case 'job_list': return window.syntheticRows || []
          case 'open_files': if (args.kind === 'project') { trace.opened++; return [file] } break
          case 'accept_project': if (args.path === file.path) return true; break
          case 'save_text': trace.saves.push(JSON.parse(args.text)); return args.path || args.name
          case 'window_action': if (args.action === 'close') await window.__orbNestRequestClose(); return false
          case 'close_confirmed': trace.closed++; return true
        }
        trace.refused.push(command)
        throw Error(command)
      }}}
    }, project)
    await page.goto(origin + '/index.html')
    await page.waitForFunction(() => document.body.dataset.ready === 'yes', null, { timeout:30000 })
    assert.equal(await page.evaluate(() => navigator.onLine), false)
    const $ = selector => page.locator(selector)
    const method = $('#panel [name=method]')
    const charge = $('#panel [name=charge]')
    const restore = $('#panel [data-restore-pending]')
    const first = $('[data-step-id]').first()
    const trace = () => page.evaluate(() => window.trace)
    await $('#startOpen').click()
    await method.waitFor()
    assert.equal(await $('#saveState').innerText(), '已保存')
    const resize = width => page.setViewportSize({width, height:900})
    await resize(1024)
    await $('button[data-tab=steps]').click()
    await resize(1440)
    await $('[data-page=jobs]').click()
    await $('.jobs-empty').waitFor()
    await $('[data-page=work]').click()
    await page.evaluate(()=>{window.syntheticRows=[{id:'job-mock',name:'模拟任务',status:'failed',project:'mock',created:1750000000000}]})
    await $('[data-page=jobs]').click()
    await $('.jobs-list button').first().waitFor()
    await $('[data-page=work]').click()
    const combined = 'B3LYP/6-31G(d)'
    await method.focus()
    await method.press('Control+a')
    await method.pressSequentially(combined)
    await $('#islandAction').filter({hasText:'查看'}).click()
    assert.equal(await method.inputValue(),combined)
    assert.equal(await method.isVisible(),true)
    await method.press('Control+s')
    assert.equal((await trace()).saves.length, 0, 'Ctrl+S 不能保存键入的方法前缀')
    assert.match(await $('#toast').innerText(), /未写入/)
    assert.notEqual(await $('#saveState').innerText(), '已保存')
    for (const action of ['#save','#saveAs','#checkOne','#checkFlow','[data-page=jobs]','[data-page=build]',
      '#undo','#copy','#batchSteps','#ask','#open','[data-window=close]']) {
      await $(action).click()
      assert.equal(await $('dialog[open]').count(), 0, action)
      assert.equal(await method.isVisible(), true, action)
      assert.equal(await method.inputValue(), combined, action)
      assert.equal(await method.getAttribute('aria-invalid'), 'true', action)
    }
    await first.click()
    assert.equal(await $('#parent option').count(), 2)
    await $('#parent').press('ArrowDown')
    assert.equal(await $('#parent').inputValue(), '', '键盘不能在未写入时改变步骤来源')
    assert.equal(await method.inputValue(), combined)
    await page.evaluate(() => { void window.__orbNestRequestClose() })
    assert.equal(await $('dialog[open]').count(), 0)
    assert.equal(await $('.step.active [data-step-id]').getAttribute('data-step-id'), project.activeId)
    assert.deepEqual(await trace(), {saves:[],closed:0,refused:[],opened:1})
    await resize(1024)
    await $('button[data-tab=params]').click()
    assert.equal(await restore.isVisible(), true, '缩窄窗口后仍可返回参数，修正或恢复')
    await restore.click()
    await resize(1440)
    assert.equal(await method.inputValue(), 'B3LYP')
    assert.equal(await restore.isVisible(), false)
    await $('#panel [name=basis]').fill('6-31G(d)')
    await charge.fill('')
    await charge.pressSequentially('1.5')
    await charge.press('Control+Shift+s')
    await $('#save').click()
    assert.equal(await charge.inputValue(), '1.5')
    assert.equal((await trace()).saves.length, 0)
    await charge.fill('0')
    await charge.press('Control+s')
    await page.waitForFunction(() => trace.saves.length === 1)
    const saved = (await trace()).saves[0].steps.find(s => s.id === project.activeId)
    assert.equal(saved.locked, false)
    assert.equal(saved.settings.charge, 0)
    assert.match(saved.raw, /B3LYP\/6-31G\(d\)/)
    await $('#checkOne').click()
    await $('dialog[open] [data-close]').click()
    await first.click()
    assert.equal(await method.inputValue(), 'HF')
    await page.evaluate(() => { void window.__orbNestRequestClose() })
    await page.waitForFunction(() => trace.closed === 1)
    assert.deepEqual((await trace()).refused, [])
    assert.deepEqual(errors, [])
    console.log('PASS 未写入时阻止保存、运行、换页、切换步骤和关闭。修正后校验保存结果及关闭确认。')
  } finally { await browser.close() }
}

run().catch(error => { console.error(error); process.exitCode = 1 })
