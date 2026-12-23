import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { createProject, addBranches } from '../ui/flow.mjs'
import { findSites } from '../ui/molecule.mjs'
import { glycerol } from './fixtures/molecules.mjs'

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright')
const ui = new URL('../ui/', import.meta.url)
const origin = 'https://orbnest.invalid'

test('离线启动和刷新只显示我的项目，主动展开最近项目并点击才载入旧文件', async t => {
  const browser = await chromium.launch({headless:true,
    channel:'msedge', executablePath:process.env.EDGE_PATH,
    args:['--disable-background-networking','--enable-unsafe-swiftshader','--use-angle=swiftshader']})
  t.after(() => browser.close())
  const page = await browser.newPage({ offline:true, reducedMotion:'reduce', viewport:{width:940,height:620} })
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  page.setDefaultTimeout(8000)
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) {
      errors.push(url.origin)
      return route.abort()
    }
    const path = fileURLToPath(new URL(url.pathname === '/' ? 'index.html' : url.pathname.slice(1), ui))
    return route.fulfill({path})
  })
  const mol = glycerol()
  const project = addBranches(createProject('仅测试旧格式', mol), findSites(mol))
  project.steps[1].name = '1/2 组'
  const file = {name:'仅测试近期.orbp', path:'C:\\模拟目录\\仅测试近期.orbp', text:JSON.stringify(project)}
  await page.addInitScript(file => {
    const commands = window.commands = []
    window.__TAURI__ = {core:{invoke:async (command,args) => {
      commands.push(command)
      switch (command) {
        case 'recent_files': return localStorage.getItem('hidden') ? [] : [{name:file.name, path:file.path}]
        case 'forget_recent':
          if (args.path !== file.path) throw Error('移除了其他项目')
          localStorage.setItem('hidden','yes')
          return
        case 'open_files': return [] // 取消手动选择
        case 'open_recent': if (args.path === file.path) return file; break
        case 'accept_project': if (args.path === file.path && args.digest) return true; break
        case 'window_action': return false
        case 'job_status': return {available:false,cores:4}
        case 'job_list': return []
      }
      throw Error('模拟接口收到意外调用 ' + command)
    }}}
  }, file)
  const $ = s => page.locator(s)
  const fileCalls = () => page.evaluate(() => commands.filter(c => !['window_action','job_status','job_list'].includes(c)))
  async function checkWelcome() {
    await page.waitForFunction(() => document.body.dataset.ready === 'yes', null, {timeout:30000})
    await $('[data-page=projects].active').waitFor()
    for (const id of ['new','startOpen','startImport','showRecent']) assert.ok(await $('#'+id).isVisible(), id)
    for (const id of ['name','work','resume','recent','save','checkFlow']) assert.ok(await $('#'+id).isHidden(), id)
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await page.keyboard.press('Control+s')
    assert.deepEqual(await fileCalls(), [])
    assert.equal(await $('#showRecent').getAttribute('aria-expanded'), 'false')
    assert.doesNotMatch(await $('body').innerHTML(), /甘油|仅测试|模拟目录|1\/2 组|O1–H7/i)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
  }
  await page.goto(origin)
  await checkWelcome()
  await $('#startOpen').click()
  assert.deepEqual(await fileCalls(), ['open_files'])
  assert.ok(await $('#showRecent').isVisible())
  await $('#showRecent').click()
  await $('[data-recent]').filter({hasText:file.name}).waitFor()
  assert.deepEqual(await fileCalls(), ['open_files','recent_files'])
  assert.ok(await $('#work').isHidden())
  await $('[data-recent]').click()
  await $('#name').filter({hasText:project.name}).waitFor()
  assert.equal(await $('[data-step-id]').count(), 4)
  assert.match(await $('.step.active').innerText(), /1\/2 组/)
  assert.deepEqual(await fileCalls(), ['open_files','recent_files','open_recent','accept_project'])
  await $('[data-page=projects]').click()
  await $('#resume').waitFor()
  assert.ok(await $('#recent').isHidden())
  await page.reload()
  await checkWelcome()
  await $('#showRecent').click()
  await $('[data-forget]').click()
  await $('#recent p').waitFor()
  assert.equal(await $('[data-recent]').count(),0)
  assert.deepEqual(await fileCalls(), ['recent_files','forget_recent','recent_files'])
  await page.reload()
  await checkWelcome()
  await $('#showRecent').click()
  await $('#recent p').waitFor()
  assert.equal(await $('[data-recent]').count(),0)
  assert.deepEqual(await fileCalls(), ['recent_files'])
  assert.deepEqual(errors, [])
})
