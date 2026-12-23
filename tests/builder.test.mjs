import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { atomLabels, lockedControls } from '../ui/builder.mjs'
import { editMolecule } from '../ui/builder-core.mjs'
import { findSites, removeHydrogen } from '../ui/molecule.mjs'
import { glycerol } from './fixtures/molecules.mjs'

test('原有编号与新增原子的短标签不会混淆', () => {
  const mol = {atoms:[
    {element:'O',id:'O4'}, {element:'C',id:'C_123456abcdef'},
    {element:'C',id:'C2'}, {element:'H',id:'H_123456abcdef'},
  ]}
  assert.deepEqual([...atomLabels(mol).values()],['O4','C·2','C2','H4'])
})

test('预设水去掉 H2 后按母体 ID 显示 H3，独立副本仍按自身顺序编号', () => {
  const water = editMolecule({atoms:[],bonds:[]},{type:'fragment',fragment:'solvWater',ids:[]})
  const branch = removeHydrogen(water,findSites(water)[0])
  const [o,h2,h3] = water.atoms
  assert.deepEqual([...atomLabels(branch,water)],[[o.id,'O1'],[h3.id,'H3']])
  assert.deepEqual([...atomLabels(branch).values()],['O1','H2'])
  assert.deepEqual([...atomLabels({atoms:[h3,o]},water).values()],['H3','O1'])
  assert.equal(atomLabels(water).get(h2.id),'H2')
})

test('去掉带导入编号的氢后，其余原子的母体消歧标记不变', () => {
  const mol = {atoms:[{element:'O',id:'O1'}, {element:'H',id:'H_123456abcdef'}, {element:'H',id:'H2'}]}
  assert.deepEqual([...atomLabels({atoms:mol.atoms.slice(0,2)},mol).values()],['O1','H·2'])
})

test('锁定 H12 保护直接和饱和碳接枝，保留有空价的碳和未锁定端氢', () => {
  const mol = glycerol()
  const controls = (ids,locks=['H12'],source=mol) => lockedControls({mol:source,ids,locks})
  const h = controls(['H12'])
  for (const op of ['replace','delete','position','translate','removeHydrogens','add','fragment','tidy'])
    assert.ok(h.has(op),op)
  const c = controls(['C5'])
  assert.ok(c.has('removeHydrogens') && c.has('fragment') && c.has('add'))
  assert.ok(!c.has('replace') && !c.has('position') && !c.has('delete'))
  assert.ok(!controls(['H13']).has('fragment'))
  const other = controls(['C5'],['H13'])
  assert.ok(!other.has('fragment') && other.has('removeHydrogens'))
  const vacancy = editMolecule(mol,{type:'delete',ids:['H13']})
  assert.ok(!controls(['C5'],['H12'],vacancy).has('add'))
  assert.equal(controls(['H12'],[]).size,0)
})

test('无选区时保留独立插入，混合选区可整理，锁定重原子仍能连接', () => {
  const mol = glycerol()
  for (const ids of [[],['C5','H12']]) {
    const blocked = lockedControls({mol,ids,locks:['H12']})
    assert.ok(blocked.has('translate') && blocked.has('rotate') && blocked.has('removeHydrogens'))
    assert.ok(!blocked.has('tidy') && !blocked.has('add') && !blocked.has('fragment'))
    if (ids.length) assert.ok(blocked.has('replace') && blocked.has('delete'))
  }
  const heavy = lockedControls({mol,ids:['C5'],locks:['C5']})
  assert.ok(heavy.has('tidy') && heavy.has('replace'))
  assert.ok(!heavy.has('add') && !heavy.has('fragment') && !heavy.has('removeHydrogens'))
})

// node tests/builder.test.mjs --browser
// 不接入文件系统桥接或计算进程。只载入面板、分子操作和工作台样式。
if (process.argv.includes('--browser')) test('结构编辑面板在真实浏览器中完成构建、精调和只读保护', async t => {
  const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright')
  const browser = await chromium.launch({ headless:true, channel:'msedge', args:['--disable-background-networking'], executablePath:process.env.EDGE_PATH })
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
      <link rel="stylesheet" href="style.css"><link rel="stylesheet" href="builder.css"><link rel="stylesheet" href="library.css">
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
        const mol = editMolecule(state.mol,op,{locks:state.locks})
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
  const height = await get('.bc-body').evaluate(e => ({
    content:e.scrollHeight, available:e.clientHeight,
    parts:[...e.querySelectorAll('[data-view=build] .bc-part')].map(part => part.offsetHeight)
  }))
  assert.ok(height.content <= height.available + 1, JSON.stringify(height))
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
  await page.evaluate(mol => update({mol, ids:['H12'], locks:['H12']}), glycerol())
  for (const action of ['add','delete','replace','removeHydrogens','tidy'])
    assert.equal(await get(`[data-action=${action}]`).isDisabled(),true,action)
  await get('[name=fragments]').selectOption('环系')
  assert.equal(await get('[data-fragment=benzene]').isDisabled(),true)
  assert.equal(await get('[data-action=library]').isEnabled(),true)
  await act('library')
  const library = page.locator('#structureLibrary[open]')
  await library.locator('[data-structure=benzene]').click()
  assert.equal(await library.locator('[data-mode=attach]').isDisabled(),true)
  assert.equal(await library.locator('[data-mode=place]').isEnabled(),true)
  await library.locator('[data-cancel]').click()
  await show('geo')
  assert.equal(await get('[name=position-x]').isDisabled(),true)
  assert.equal(await get('[data-op=translate] button').isDisabled(),true)
  await page.evaluate(() => update({ids:['C3','C5']}))
  assert.equal(await get('[name=value]').isDisabled(),true)
  assert.equal(await get('[data-op=geometry] .primary').isDisabled(),true)
  await act('reverse')
  assert.equal(await get('[name=value]').isEnabled(),true)
  await show('build')
  await page.evaluate(() => update({ids:['C5']}))
  assert.equal(await get('[data-action=add]').isDisabled(),true)
  assert.equal(await get('[data-action=replace]').isEnabled(),true)
  await page.evaluate(() => update({locks:[]}))
  assert.equal(await get('[data-action=add]').isEnabled(),true)
  assert.equal(await get('[data-fragment=benzene]').isEnabled(),true)
  await page.evaluate(() => update({ids:['O1','H7']}))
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
  await page.evaluate(async () => {
    const { editMolecule } = await import('./builder-core.mjs')
    const { findSites, removeHydrogen } = await import('./molecule.mjs')
    const originMol = editMolecule({atoms:[],bonds:[]},{type:'fragment',fragment:'solvWater',ids:[]})
    const mol = removeHydrogen(originMol,findSites(originMol)[0])
    update({mol,originMol,ids:[]})
  })
  await show('list')
  await get('[type=search]').fill('H3')
  await click('[data-index="0"]')
  const cells = () => get('.bc-atoms span').allTextContents()
  assert.deepEqual((await cells()).slice(0,3),['1','H3','2'])
  assert.equal(await get('.bc-numbering').isVisible(),true)
  assert.deepEqual(await get('.bc-grid span').evaluateAll(cells =>
    cells.filter(c=>c.scrollWidth>c.clientWidth+1).map(c=>c.textContent)),[])
  assert.match(await get('.bc-atoms button').getAttribute('title'),/H3.*GJF.*2/)
  assert.equal(await get('.bc-ids').innerText(),'H3')
  assert.equal(await get('.bc-ids').getAttribute('title'),'H3')
  await checkLayout()
  await get('[type=search]').fill('H')
  await page.evaluate(() => update({originMol:undefined}))
  assert.deepEqual((await cells()).slice(0,3),['1','H2','2'])
  assert.equal(await get('.bc-numbering').isVisible(),false)
  await page.evaluate(() => document.querySelector('#work').classList.remove('build'))
  assert.equal(await page.locator('#builder').isVisible(),false)
  assert.deepEqual(errors,[])
})
