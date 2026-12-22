import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { atomLabels } from '../ui/builder.mjs'
import { glycerol } from './fixtures/molecules.mjs'

test('原有编号与新增原子的短标签不会混淆', () => {
  const mol = {atoms:[
    {element:'O',id:'O4'}, {element:'C',id:'C_123456abcdef'},
    {element:'C',id:'C2'}, {element:'H',id:'H_123456abcdef'},
  ]}
  assert.deepEqual([...atomLabels(mol).values()],['O4','C·2','C2','H4'])
})

// node tests/builder.test.mjs --browser
// 不接入文件系统桥接或计算进程。只载入面板、分子操作和工作台样式。
if (process.argv.includes('--browser')) test('结构编辑面板在真实浏览器中完成构建、精调和只读保护', async t => {
  const { chromium } = await import('playwright')
  const browser = await chromium.launch({ headless:true, channel:'msedge', executablePath:process.env.EDGE_PATH })
  t.after(() => browser.close())
  const page = await browser.newPage({ offline:true, viewport:{width:940,height:620} })
  page.setDefaultTimeout(3500)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', async route => {
    const { origin,pathname } = new URL(route.request().url())
    if (origin !== 'http://localhost') return route.abort()
    if (pathname === '/') return route.fulfill({ contentType:'text/html', body:`
      <!doctype html><html lang="zh-CN"><meta charset="utf-8">
      <link rel="stylesheet" href="style.css"><link rel="stylesheet" href="builder.css">
      <body><div id="shell"><aside></aside><header></header><main><section id="work" class="build">
      <section id="model"><div class="model-head"><h1>分子构建</h1></div><div id="stage"></div></section>
      <section id="builder"></section><section id="steps"></section></section></main></div></body></html>` })
    if (!/^\/[\w-]+\.(?:css|mjs)$/.test(pathname)) return route.abort()
    return route.fulfill({ contentType:pathname.endsWith('.css') ? 'text/css' : 'text/javascript',
      body:await readFile(new URL('../ui'+pathname, import.meta.url)) })
  })
  await page.goto('http://localhost/')
  await page.evaluate(async () => {
    const { bindBuilder } = await import('./builder.mjs')
    const { editMolecule, measureGeometry } = await import('./builder-core.mjs')
    window.calls = []
    window.update = patch => {
      window.state = {...window.state, ...patch}
      panel.update(window.state)
    }
    window.measure = () => measureGeometry(state.mol,state.ids)
    const panel = bindBuilder(document.querySelector('#builder'),{
      apply(op) {
        const mol = editMolecule(state.mol,op)
        update({mol,ids:state.ids.filter(id => mol.atoms.some(a => a.id === id)),canUndo:true})
      },
      select:ids => update({ids}), tool:tool => update({tool}), element:() => update({element:'N'}),
      undo:() => calls.push('undo'), redo:() => calls.push('redo'),
      copyGeometry:() => calls.push('copy'), exportFile:key => calls.push(key), notify:msg => calls.push(msg),
    })
    update({mol:{atoms:[],bonds:[]},ids:[],element:'C',tool:'navigate',readOnly:false,canUndo:false,canRedo:false})
  })
  const get = selector => page.locator('#builder ' + selector)
  const click = selector => get(selector).click()
  const act = name => click(`[data-action=${name}]`)
  const show = name => click(`[data-pane=${name}]`)
  const checkLayout = async () => {
    assert.equal(await page.locator('#steps').isVisible(),false)
    assert.ok((await page.locator('#stage').boundingBox()).width >= 400)
    assert.ok((await page.locator('#stage').boundingBox()).height >= 400)
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('#builder, #builder .bc-body, #builder .bc-part, #builder button, #builder .bc-row')]
      .filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.outerHTML.slice(0,100))),[])
  }
  const photo = async tag => {
    if (process.argv.includes('--screenshots')) await page.locator('#builder').screenshot({path:'qa/v2-builder-'+tag+'.png'})
  }

  assert.equal(await get('[data-action=undo]').isEnabled(),false)
  assert.equal(await get('[data-format=xyz]').isEnabled(),false)
  await click('[data-fragment=benzene]')
  assert.equal(await page.evaluate(() => state.mol.atoms.length),12)
  await checkLayout()
  assert.ok(await get('.bc-body').evaluate(e => e.scrollHeight <= e.clientHeight + 1))
  await photo('narrow')
  await show('list')
  await click('[data-index="0"]')
  await checkLayout()
  await photo('atoms')
  await show('build')
  await click('[data-fragment=hydroxyl]')
  assert.equal(await page.evaluate(() => state.mol.atoms.filter(a => a.element === 'O').length),1)
  await act('deselect')
  await act('removeHydrogens')
  assert.equal(await page.evaluate(() => state.mol.atoms.length),7)
  await act('addHydrogens')
  assert.equal(await page.evaluate(() => state.mol.atoms.length),13)
  await act('tidy')
  for (const group of ['环系','烃基','含氧','其他','常用']) {
    await get('[name=fragments]').selectOption(group)
    await checkLayout()
    assert.equal(await get('.bc-frags').innerText().then(s => s.includes('undefined')),false)
  }
  await page.evaluate(mol => update({mol, ids:['O1','H7']}), glycerol())
  await click('[data-order="0"]')
  assert.equal(await get('[data-order="0"]').isDisabled(),true)
  await show('geo')
  assert.match(await get('[data-op=geometry] h3').innerText(), /原子间距/)
  assert.equal(await get('[name=value]').isVisible(),false)
  await show('build')
  await click('[data-order="1"]')
  assert.equal(await get('[data-order="1"]').getAttribute('aria-pressed'),'true')
  await page.setViewportSize({width:1440,height:900})
  await photo('build')
  await show('geo')
  await checkLayout()
  await get('[name=value]').fill('1.1')
  await click('[data-op=geometry] .primary')
  assert.ok(Math.abs(await page.evaluate(() => measure()) - 1.1) < 1e-8)
  await act('reverse')
  assert.deepEqual(await page.evaluate(() => state.ids),['H7','O1'])
  await page.evaluate(() => update({ids:['H7','O1','C2']}))
  await get('[name=value]').fill('250')
  await click('[data-op=geometry] .primary')
  assert.match(await page.evaluate(() => calls.pop()),/180/)
  await get('[name=value]').fill('109.25')
  await click('[data-op=geometry] .primary')
  assert.ok(Math.abs(await page.evaluate(() => measure()) - 109.25) < 1e-8)
  await photo('geometry')
  await page.evaluate(() => update({ids:['O1','C2','C3','C5']}))
  await get('[name=value]').fill('-123.45')
  await click('[data-op=geometry] .primary')
  assert.ok(Math.abs(await page.evaluate(() => measure()) + 123.45) < 1e-8)
  await page.evaluate(() => update({ids:['O1']}))
  const before = await page.evaluate(() => state.mol.atoms[0])
  await get('[name=position-x]').fill('1.2345678')
  await click('[data-op=position] .primary')
  assert.deepEqual(await page.evaluate(() => state.mol.atoms[0]),{...before,x:1.2345678})
  await get('[name=translate-y]').fill('1')
  await click('[data-op=translate] button')
  assert.equal(await page.evaluate(() => state.mol.atoms[0].y),before.y + 1)
  await act('deselect')
  await click('[data-op=rotate] button')
  assert.notEqual(await page.evaluate(() => state.mol.atoms[0].y),before.y + 1)
  await get('[name=position-x]').fill('-11')
  await click('[data-op=position] .primary')
  assert.equal(await page.evaluate(() => state.mol.atoms.at(-1).x),-11)
  await show('list')
  await get('[type=search]').fill('O')
  await act('all')
  assert.deepEqual(await page.evaluate(() => state.ids),['O1','O4','O6'])
  await show('build')
  await act('element')
  await act('replace')
  assert.equal(await page.evaluate(() => state.mol.atoms.filter(a => a.element === 'N').length),3)
  await act('undo')
  await page.setViewportSize({width:940,height:620})
  await page.evaluate(() => update({readOnly:true,canRedo:true,ids:[]}))
  await checkLayout()
  await photo('locked')
  assert.equal(await get('[data-fragment=benzene]').isDisabled(),true)
  await show('geo')
  await checkLayout()
  assert.equal(await get('[data-op=position] button').isDisabled(),true)
  await act('redo')
  await act('copyGeometry')
  for (const key of ['sdf','xyz','mol']) await click(`[data-format=${key}]`)
  assert.deepEqual(await page.evaluate(() => calls),['undo','redo','copy','sdf','xyz','mol'])
  await page.evaluate(() => document.querySelector('#work').classList.remove('build'))
  assert.equal(await page.locator('#builder').isVisible(),false)
  assert.deepEqual(errors,[])
})
