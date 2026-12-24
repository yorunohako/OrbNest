const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright')

const ui = path.resolve(__dirname, '../ui')
const mime = { '.mjs':'application/javascript', '.js':'application/javascript',
  '.html':'text/html; charset=utf-8', '.css':'text/css', '.svg':'image/svg+xml' }
const server = http.createServer((req, res) => {
  const url = new URL(req.url,'http://localhost')
  const file = path.join(ui, url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname))
  if (!file.startsWith(ui + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    return res.writeHead(404).end()
  }
  res.writeHead(200, { 'Content-Type':mime[path.extname(file)] || 'application/octet-stream' })
  fs.createReadStream(file).pipe(res)
})

// 整页加载真实 app、desktop 和任务模块。桌面接口只返回内存中的合成样例。
const input = '%nprocshared=1\n%mem=256MB\n%chk=water.chk\n#p HF/STO-3G SP\n\nwater\n\n0 1\nO 0 0 0\nH 0 0 0.96\nH 0.93 0 -0.24\n\n'
const log = ' Entering Gaussian System\n #p HF/STO-3G SP\n\n Charge = 0 Multiplicity = 1\n' +
  ' SCF Done: E(RHF) = -74.96231234 A.U. after 7 cycles\n Normal termination of Gaussian 16\n'
const exe = 'C:\\mock-only\\g16.exe'
const root = 'C:\\mock-only\\jobs'
const id = 'job-mock-water'
const output = root + '\\' + id + '\\water.log'

async function run() {
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const origin = 'http://127.0.0.1:' + server.address().port
  const browser = await chromium.launch({ headless:true,
    channel:'msedge', executablePath:process.env.EDGE_PATH,
    args:['--enable-unsafe-swiftshader','--use-angle=swiftshader','--disable-background-networking'] })
  try {
    const page = await browser.newPage({viewport:{width:1360,height:840},reducedMotion:'reduce'})
    page.setDefaultTimeout(7500)
    const errors = [], external = []
    page.on('pageerror', error => { errors.push(error.message); console.error(error.stack) })
    await page.route('**/*', route => {
      if (route.request().url().startsWith(origin + '/')) return route.continue()
      external.push(route.request().url())
      return route.abort()
    })
    await page.addInitScript(({input,log,exe,root,id,output}) => {
      const calls = window.mockCalls = []
      let configured = false
      const jobs = window.mockJobs = [{id:'job-earlier',name:'较早的模拟任务',project:'prior',stepId:'other',
        status:'failed',created:1749999990000,finished:1749999998000,message:'模拟错误结束'}]
      window.__TAURI__ = {core:{invoke:async (command, args) => {
        calls.push({command, args:structuredClone(args)})
        switch (command) {
          case 'recent_files': return []
          case 'window_action': return false
          case 'job_choose': configured=true; return {exe,root,available:true,cores:4}
          case 'job_status': return {exe:configured ? exe : '',root,available:configured,cores:4}
          case 'open_files':
            if (args.kind === 'structure') return [{name:'water.gjf',path:root + '\\water.gjf',text:input}]
            break
          case 'job_list': return structuredClone(jobs)
          case 'job_submit': {
            const {name,project,stepId} = args.batch[0]
            const queued = {id,name,project,stepId,status:'queued',created:1750000000000,message:'等待运行'}
            jobs.push({...queued,status:'succeeded',started:1750000001000,finished:1750000002000,message:'Gaussian 正常结束'})
            return [queued]
          }
          case 'verified_log': if(args.source===output) return log; break
          case 'job_log_preview': if(args.id===id) return {name:'water.log',path:output,text:log}; break
          case 'job_read':
            if (args.id === id && args.kind === 'log') return {name:'water.log',path:output,text:log}
            break
        }
        throw Error('模拟接口收到意外调用 ' + command)
      }}}
    }, {input,log,exe,root,id,output})
    const $ = selector => page.locator(selector)
    const calls = command => page.evaluate(cmd =>
      window.mockCalls.filter(c => c.command === cmd).map(c => c.args), command)
    await page.goto(origin)
    await page.waitForFunction(() => document.body.dataset.ready === 'yes', null, {timeout:30000})
    await page.context().setOffline(true)
    await $('#startImport').click()
    await $('#name').filter({hasText:'water'}).waitFor()
    assert.equal(await $('#footState span').textContent(),'需选择 g16.exe')
    await $('#prefs').click()
    await $('#dialog[open] [value=engine]').click()
    await $('dialog[open] [data-choose]').click()
    await $('[data-config]').filter({hasText:'可用 · 4 核'}).waitFor()
    await $('dialog[open] [data-close]').click()
    assert.equal(await $('#footState span').textContent(),'Gaussian 16 · 本机可用')
    await $('#checkFlow').click()
    await $('dialog[open] [data-main]').waitFor()
    assert.match(await $('dialog[open]').innerText(), /HF\/STO-3G SP.*3 个原子.*1 核.*256MB/)
    await $('[data-next]').click()
    assert.ok((await $('[data-confirm]').innerText()).includes(exe))
    assert.deepEqual(await calls('job_submit'), [])
    await $('[data-submit]').click()
    await $('[data-page=jobs].active').waitFor()
    const water = $('.jobs-list button').filter({hasText:'water'})
    await water.waitFor()
    assert.match(await water.innerText(), /已完成/)
    await $('.jobs-list button').filter({hasText:'较早的模拟任务'}).click()
    assert.equal(await $('.jobs-inspector [data-state]').innerText(), '失败')
    assert.match(await water.innerText(), /已完成/, '切换查看另一任务不可覆盖原来的队列状态')
    await water.click()
    assert.equal(await $('.jobs-inspector [data-state]').innerText(), '已完成')
    const submitted = await calls('job_submit')
    assert.equal(submitted.length, 1)
    const [{batch,expectedExe}] = submitted
    assert.equal(batch.length, 1)
    assert.equal(batch[0].input, input)
    assert.equal(batch[0].project, 'water')
    assert.equal(batch[0].seed, null)
    assert.equal(batch[0].after, null)
    assert.deepEqual(await calls('job_read'), [])
    await $('.jobs-inspector [data-log]').click()
    assert.equal(await $('dialog[open] pre').textContent(), log)
    await $('dialog[open] [data-close]').click()
    assert.equal(await $('[data-page=jobs].active').count(), 1)
    await $('.jobs-inspector [data-import]').click()
    await $('[data-page=results].active').waitFor()
    const row = $('.r-list tbody tr')
    await row.waitFor()
    assert.match(await row.innerText(), /正常结束/)
    assert.match(await row.innerText(), /单点 · 已读 SCF/)
    const energy = row.getByRole('button', {name:'-74.96231234'})
    await energy.click()
    const evidence = $('.r-evidence [data-key=electronic]')
    await evidence.waitFor()
    assert.match(await evidence.innerText(), /第 5 行[\s\S]*SCF Done: E\(RHF\) = -74\.96231234/)
    assert.equal(await $('.r-evidence .r-path').innerText(), output)
    // A job result can outlive the task page. Its action is a real navigation
    // request, subject to exactly the same unsaved-review and parameter guards.
    await page.evaluate(()=>mockJobs.push({...mockJobs[0],id:'job-late',name:'延迟失败的模拟任务',status:'failed'}))
    await $('[data-page=jobs]').click()
    await $('.jobs-list button').filter({hasText:'延迟失败的模拟任务'}).waitFor()
    await $('[data-page=results]').click()
    const review=page.getByLabel('复核说明')
    await review.fill('不要丢失本次复核')
    await $('#islandAction').filter({hasText:'查看'}).click()
    await $('#toast').filter({hasText:'未提交的复核'}).waitFor()
    assert.equal(await review.inputValue(),'不要丢失本次复核')
    assert.ok(await $('[data-page=results].active').count())
    await page.getByText('重置复核编辑',{exact:true}).click()
    await $('#islandBody').click()
    await $('#islandDetails article').filter({hasText:'延迟失败的模拟任务'}).getByRole('button',{name:'查看'}).click()
    await $('[data-page=jobs].active').waitFor()
    await $('.jobs-inspector [data-name]').filter({hasText:'延迟失败的模拟任务'}).waitFor()
    assert.deepEqual(await calls('job_log_preview'), [{id}])
    assert.deepEqual(await calls('job_read'), [{id,kind:'log'}])
    assert.deepEqual(errors, [])
    assert.deepEqual(external, [])
    assert.equal(expectedExe, exe, '提交应绑定确认页展示的 Gaussian 16 路径')
    console.log('通过 · 完整页面离线模拟 · 水单点 · 提交 1 项 · 结果与原文 -74.96231234 Hartree · 无页面错误及外部请求')
  } finally { await browser.close() }
}

run().catch(error => { console.error(error); process.exitCode = 1 }).finally(() => server.close())
