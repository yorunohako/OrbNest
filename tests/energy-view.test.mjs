import test from 'node:test'
import assert from 'node:assert/strict'
import { parseLog, HARTREE_TO_KJ_MOL } from '../ui/results.mjs'
import { profile, energyCsv } from '../ui/energy-view.mjs'

function log(e, freq = 405, atom = false) {
  return ` #p HF/STO-3G ${atom ? 'Freq' : 'Opt Freq'}
 -----
 Charge = 0 Multiplicity = ${atom ? 2 : 1}
 Standard orientation:
 ----
 Center Atomic Type
 Number Number X Y Z
 ----
 1 1 0 0 0 0
${atom ? '' : ' 2 1 0 0 0 0.74\n'} ----
 SCF Done: E(${atom ? 'UHF' : 'RHF'}) = ${e} A.U.
${atom ? ' S**2 before annihilation 0.750, after 0.750' : ' Optimization completed.\n Frequencies -- ' + freq}
 Temperature 298.150 Kelvin. Pressure 1.00 Atm.
 Zero-point correction= ${atom ? 0 : 0.02} (Hartree/Particle)
 Sum of electronic and thermal Enthalpies= ${e + .025}
 Sum of electronic and thermal Free Energies= ${e - .01}
 Normal termination of Gaussian 16
`
}

const term = (file, text, n = 1) => ({ record: parseLog(text, 'C:/private/' + file + '/output.log'), n })
function example() {
  return {
    r: [term('reactant', log(-0.5, 0, true), 2)],
    t: [term('saddle', log(-0.97, -242))],
    p: [term('product', log(-1.1))],
  }
}
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-8, actual + ' 与 ' + expected + ' 不符')

test('计量系数参与计算，正逆势垒与同一反应能满足差值关系', () => {
  const result = profile(example(), { quantity: 'electronic' })
  assert.deepEqual(result.issues, [])
  near(result.reaction, -0.1 * HARTREE_TO_KJ_MOL)
  near(result.forward, .03 * HARTREE_TO_KJ_MOL)
  near(result.reverse, .13 * HARTREE_TO_KJ_MOL)
  assert.match(result.warnings.join(''), /虚频方向.*IRC/)
  for (const [quantity, delta] of [['zpe', -.08], ['enthalpy', -.125], ['freeEnergy', -.09]]) {
    const profilePoint = profile(example(), { quantity, unit:'Eh' })
    near(profilePoint.reaction, delta)
    near(profilePoint.forward - profilePoint.reverse, delta)
  }
})

test('结合能为复合物减单体，缺少 TS 不输出假零势垒', () => {
  const {r,p} = example()
  const result = profile({r,p}, { mode:'binding', quantity:'electronic', unit:'kcal/mol' })
  assert.deepEqual(result.issues, [])
  near(result.reaction, -.1 * HARTREE_TO_KJ_MOL / 4.184)
  assert.equal(result.forward, null)
  assert.equal(result.reverse, null)
  assert.match(result.warnings.join(''), /BSSE/)
  assert.match(profile({r:p,p:r}, { mode:'binding' }).issues.join(''), /复合物/)
})

test('阻止错误日志、计量错误、条件不一致、物种不守恒和虚频误用', () => {
  for (const [field, value, pattern] of [
    ['status','error',/结束|终止/], ['stopped',true,/优化/], ['linkIssue','多步不一致',/多步/],
    ['method','PBE0',/方法/], ['basis','Gen',/基组/], ['dispersion','GD3BJ',/色散/],
    ['phase','SCRF=SMD',/相|溶剂/], ['temperature',315,/温度/], ['pressure',2,/压力/],
    ['charge',1,/电荷/], ['freeEnergy',null,/自由能/], ['frequencies',[],/频率/],
    ['route','#p HF/STO-3G Counterpoise=2',/Counterpoise|BSSE/],
    ['stability','unstable',/不稳定/], ['route','#p MP2/6-31G(d)',/方法|SCF/],
  ]) {
    const group = example()
    group.p[0].record[field] = value
    const result = profile(group)
    assert.match(result.issues.join(''), pattern, field)
    assert.equal(result.reaction, null)
    assert.throws(() => energyCsv(result))
  }
  const groups = example()
  groups.r[0].n = 1
  assert.match(profile(groups).issues.join(''), /原子/)
  for (const n of [0,-1,NaN,0.5]) {
    groups.r[0].n = n
    assert.match(profile(groups).issues.join(''), /计量/)
  }
  const {r,p,t} = example()
  assert.match(profile({r,p:t}).issues.join(''), /虚频/)
  assert.match(profile({r,p,t:p}).issues.join(''), /虚频/)
})

test('不把重复来源当作反应；同组多个物种相加，旁观物可出现在多个组', () => {
  const {r,p,t} = example()
  assert.match(profile({r:p,p}).issues.join(''),/相同日志/)
  assert.match(profile({r:[...r,...r],p}).issues.join(''),/重复/)
  const extra = term('spectator',log(-0.65,0,true))
  const result = profile({r:[...r,extra],p:[...p,extra],t:[...t,extra]},{unit:'Eh'})
  assert.deepEqual(result.issues,[])
  near(result.reaction,-.09)
  r[0].record.spinBefore = 2
  assert.match(profile({r,p}).issues.join(''),/自旋/)
})

test('单点仅可读取电子能，需提示缺频率与优化证据', () => {
  const {r,p} = example()
  p[0] = term('single',log(-1.1).replace('Opt Freq','SP').replace(/ Optimization completed\.\n Frequencies -- 405\n/, ''))
  assert.match(profile({r,p}).issues.join(''), /频率/)
  const result = profile({r,p},{ quantity:'electronic' })
  assert.deepEqual(result.issues, [])
  assert.match(result.warnings.join(''), /频率/)
})

test('CSV 保留日志名、来源行号、计量和单位，省略绝对路径并防止公式执行', () => {
  const group = example()
  group.r[0] = term('=bad,name',log(-0.5,0,true),2)
  const csv = energyCsv(profile(group))
  assert.match(csv, /'=bad,name/)
  assert.doesNotMatch(csv, /private/)
  assert.match(csv, /行号/)
  assert.match(csv, /kJ\/mol/)
  assert.match(csv, /自由能/)
  assert.match(csv, /IRC/)
})

if (process.argv.includes('--browser')) test('能量面板在窄栏和宽栏中可编辑分离物种、切换计量与导出', async t => {
  const { chromium } = await import('playwright')
  const { readFile } = await import('node:fs/promises')
  const browser = await chromium.launch({ channel:'msedge', executablePath:process.env.EDGE_PATH,headless:true })
  t.after(() => browser.close())
  const page = await browser.newPage({viewport:{width:690,height:850}})
  page.setDefaultTimeout(3500)
  const errors = []
  page.on('pageerror',error => errors.push(error.message))
  await page.route('**/*',async route => {
    const {origin,pathname} = new URL(route.request().url())
    if (origin !== 'http://localhost') return route.abort()
    if (pathname === '/') return route.fulfill({contentType:'text/html',body:
      '<!doctype html><meta charset=utf-8><link rel="stylesheet" href="style.css"><link rel="stylesheet" href="energy-view.css"><main></main>'})
    if (!/^\/[\w-]+\.(mjs|css)$/.test(pathname)) return route.abort()
    return route.fulfill({contentType:pathname.endsWith('css') ? 'text/css':'application/javascript',
      body:await readFile(new URL('../ui' + pathname,import.meta.url))})
  })
  await page.goto('http://localhost/')
  await page.evaluate(async files => {
    const { mount } = await import('./energy-view.mjs')
    window.closePanel = mount(document.querySelector('main'),{
      file: files[0], files, notify:msg => {window.notice=msg},
      exportText(name,text) { window.csv = text },
      saveImage(name,canvas) { window.png = canvas.toDataURL() },
    })
  },[
    {path:'D:/private/Separated_atom/output.log',text:log(-.5,0,true)},
    {path:'D:/private/TS_Energy_Profile_Long/output.log',text:log(-.97,-242)},
    {path:'D:/private/Endpoint_opt_freq/output.log',text:log(-1.1)},
    {path:'D:/private/<img onerror=alert()>/bad.log',text:log(-1.2).replace('Normal termination','Error termination')},
  ])
  const $ = s => page.locator(s)
  await $('[data-energy-role=p] select').selectOption('2')
  assert.match(await $('.ep-status').innerText(),/原子/)
  await $('[data-energy-role=r] input').fill('2')
  await $('[data-energy-role=t] button').click()
  await $('[data-energy-role=t] select').selectOption('1')
  assert.equal(await $('[data-energy-csv]').isEnabled(),true)
  assert.equal(await $('.ep-metrics strong').count(),3)
  assert.equal(await $('.ep-metrics strong').first().textContent(),'-236.29')
  await $('[name=energyQuantity]').selectOption('electronic')
  await $('[name=energyUnit]').selectOption('Eh')
  assert.equal(await $('.ep-metrics strong').first().textContent(),'-0.1000000')
  await $('.ep-sources summary').first().click()
  assert.match(await $('.ep-sources pre').first().textContent(),/SCF Done/)
  await $('[data-energy-csv]').click()
  assert.match(await page.evaluate(() => csv),/正向能垒/)
  await $('[data-energy-image]').click()
  assert.ok(await page.evaluate(() => png.startsWith('data:image/png;base64,') && png.length>2000))
  for (const width of [690,1310]) {
    await page.setViewportSize({width,height:850})
    assert.ok(await $('.energy-profile').evaluate(el => el.scrollWidth <= el.clientWidth))
  }
  await $('[data-energy-role=p] select').selectOption('3')
  assert.equal(await $('[data-energy-csv]').isDisabled(),true)
  assert.equal(await $('canvas').isVisible(),false)
  assert.equal(await $('img').count(),0)
  await $('[data-energy-role=p] select').selectOption('2')
  await $('[name=energyMode]').selectOption('binding')
  assert.equal(await $('[data-energy-role=t]').count(),0)
  assert.equal(await $('.ep-metrics strong').count(),1)
  await $('[data-energy-role=r] button').first().click()
  assert.equal(await $('[data-energy-image]').isDisabled(),true)
  await $('[data-energy-role=r] .ep-term button').last().click()
  assert.equal(await $('[data-energy-image]').isEnabled(),true)
  await page.evaluate(() => closePanel())
  assert.deepEqual(errors,[])
})
