import assert from 'node:assert/strict'
import test from 'node:test'
import { buildQuestion, getInput, getStableInput, supportsStability } from '../ui/panels.mjs'
import { addBranches, createProject } from '../ui/flow.mjs'
import { findSites } from '../ui/molecule.mjs'
import { glycerol } from './fixtures/molecules.mjs'
import { parseGjf } from '../ui/gjf.mjs'

// 独立合成的 H2、H·、文件名、日志数值与测试用用户名，不读取科研文件。
const h2 = {
  atoms: [{ id: 'H5', element: 'H', x: 0, y: 0, z: 0 }, { id: 'H8', element: 'H', x: 0, y: 0, z: 0.74 }],
  bonds: [{ a: 'H5', b: 'H8', order: 1 }],
}
const settings = { method: 'HF', basis: 'STO-3G', route: 'Opt Freq', charge: 0, multiplicity: 1, cores: 8, memMB: 1024 }
const step = { id: 'a', name: '氢分子', parentId: null, originId: null, locked: false, site: null,
  settings, mol: h2, raw: '', stable: { parentId: 'a', route: 'Stable=Opt', raw: '' } }
const raw = '%NProcShared=7\r\n# HF/STO-3G Opt\r\n\r\nPrivateTitle\r\n\r\n0 1\r\nH 0 0 0\r\nH 0 0 0.74\r\n\r\n'
const project = { version: 1, name: '面板测试', activeId: 'a', goal: '检查参考物', steps: [step], records: [] }

test('新建按当前设置生成，导入时不重新生成，空草稿和映射冲突不能悄悄导出', () => {
  assert.match(getInput(step), /%nprocshared=8/i)
  assert.equal(getInput({ ...step, raw }), raw)
  assert.throws(() => getInput({ ...step, rawEdited: true }))
  assert.throws(() => getInput({ ...step, raw, rawConflict: '原子顺序变化' }), /原子顺序/)
  assert.throws(() => getInput({ ...step, mol: { atoms: [], bonds: [] } }))
})

function branches() {
  const mol = glycerol()
  const [root, a, b] = addBranches(createProject('位点回写', mol), findSites(mol)).steps
  return { root, a, changed: getInput(b).replaceAll(b.id, a.id) }
}

test('保留标题和检查点仍不能给 A 分支写入 B 的坐标；同位点可往返', () => {
  const { a, changed } = branches()
  const input = getInput(a)
  assert.equal(getInput({ ...a, raw: input }), input)
  assert.throws(() => getInput({ ...a, raw: changed }), /O–H|位点/)
})

test('无效坐标阻断导出，Geom=Check 和 AllCheck 允许从检查点读取', () => {
  assert.throws(() => getInput({ ...step, raw: raw.replace('0.74', 'NaN') }), /坐标/)
  for (const text of ['%chk=x.chk\n# HF/STO-3G Geom=AllCheck\n\n',
    '%chk=x.chk\n# HF/STO-3G Geom=Check\n\nsample\n\n0 1\n\n']) {
    assert.equal(getInput({ ...step, raw: text }), text)
  }
})

test('流程检查与面板使用同一份稳定性输入，主步骤冲突时不能派生', () => {
  assert.match(getStableInput(step), /%oldchk=step-a\.chk/)
  assert.throws(() => getStableInput({ ...step, rawConflict: '位点冲突' }), /位点/)
  const stable = { ...step.stable, raw: '%chk=x.chk\n# HF/STO-3G SP Geom=AllCheck\n\n' }
  assert.throws(() => getStableInput({ ...step, stable }), /Stable/)
})

test('复制手编稳定性草稿后，须引用副本自己的检查点', () => {
  const stable = { ...step.stable, parentId: 'copy', raw: getStableInput(step) }
  const copy = { ...step, id: 'copy', stable }
  assert.throws(() => getStableInput(copy), /%oldchk/)
  const fixed = stable.raw.replaceAll('step-a', 'step-copy')
  assert.equal(getStableInput({ ...copy, stable: { ...stable, raw: fixed } }), fixed)
})

test('仅为可识别的常规优化提供稳定性后续，切换到复杂任务不沿用', () => {
  const changed = (route, method = 'B3LYP') => ({ ...step, settings: { ...settings, route, method } })
  assert.equal(supportsStability(changed('Opt=Tight Freq SCF=(XQC,Tight) EmpiricalDispersion=GD3BJ')), true)
  assert.equal(supportsStability(changed('Opt Freq', 'MP2')), false)
  for (const route of ['Stable=Opt', 'SP', 'Opt=(TS,CalcFC) Freq', 'Opt TD(NStates=5)', 'IRC', 'Freq', 'Opt Custom=Read']) {
    assert.equal(supportsStability(changed(route)), false, route)
    assert.throws(() => getStableInput(changed(route)))
  }
  const question = buildQuestion({ ...project, steps: [changed('IRC')] })
  assert.doesNotMatch(question, /稳定性草稿 · Stable=Opt，方法/)
})

test('专项草稿不可退回普通输入或沿用稳定性后续，提问也不带私有数据', () => {
  const visual = { id: 'missing', state: { path: 'C:\\private\\input.txt' }, original: settings }
  const special = { ...step, visual, autoResources: true }
  assert.equal(supportsStability(special), false)
  assert.throws(() => getStableInput(special))
  assert.throws(() => getInput(special))
  assert.throws(() => getInput({ ...special, raw }), /原文/)
  const text = buildQuestion({ ...project, steps: [special] })
  assert.match(text, /专项设置/)
  assert.match(text, /自动分配/)
  assert.doesNotMatch(text, /稳定性草稿|private/)
})

test('专项草稿生成完整附加段，限制失效后拒绝导出', () => {
  const visual = {
    id: 'constraints',
    state: { rows: [{ ids: ['H5', 'H8'], action: 'F' }] },
    original: { method: settings.method, basis: settings.basis, route: settings.route },
  }
  const special = { ...step, visual, settings: { ...settings, route: 'Opt=ModRedundant' } }
  assert.match(getInput(special), /Opt=ModRedundant[^]*\nB 1 2 F\s*$/i)
  assert.match(buildQuestion({ ...project, steps: [special] }), /专项设置.*约束/)
  assert.throws(() => getInput({ ...special, mol: { atoms: h2.atoms.slice(0, 1), bonds: [] } }))
})

test('组合方法自带流程，直接填写的关键词也检查明显的选项冲突', () => {
  const composite = { ...step, settings: { ...settings, route: '', method: 'G4', basis: '' } }
  assert.match(getInput(composite), /#p G4\n/)
  const question = buildQuestion({ ...project, steps: [composite] })
  assert.match(question, /任务类型 · 组合方法自带流程/)
  assert.match(question, /基组 = 该方法不单列基组/)
  assert.doesNotMatch(question, /任务类型 · 单点能\n/)
  assert.throws(() => getInput({ ...step, settings: { ...settings, route: 'Opt NoSymm Symmetry' } }), /对称性/)
})

test('原文未指定内存时提问保留未知值，当前设置和程序预设分开', () => {
  const text = buildQuestion({ ...project, steps: [{ ...step, raw }] })
  assert.match(text, /核数.*7/)
  assert.match(text, /内存.*未知/)
  assert.match(text, /预设/)
  assert.match(text, /Stable=Opt/)
  assert.doesNotMatch(text, /PrivateTitle|1024/)
})

test('单步提问读取前序日志与未保存的设置，全流程才带上其他步骤', () => {
  const branch = {
    ...step, id: 'b', parentId: 'a', name: '氢原子', site: { o: 'O7', h: 'H8' },
    mol: { atoms: h2.atoms.slice(0, 1), bonds: [] },
    settings: { ...settings, cores: 13, multiplicity: 2 },
  }
  const p = { ...project, activeId: 'b', steps: [step, branch, { ...step, name: '另一任务', id: 'c' }],
    records: [{ stepId: 'a', status: 'normal', enthalpy: -1.123, available: true, active: true }] }
  const question = buildQuestion(p)
  assert.match(question, /检查参考物/)
  assert.match(question, /核数.*13/)
  assert.match(question, /O7.*H8/)
  assert.match(question, /前序.*日志.*-1\.123.*Hartree/)
  assert.doesNotMatch(question, /另一任务/)
  assert.match(buildQuestion(p, true), /另一任务/)
})

test('提问不携带个人路径、日志原文、内部标识或 GJF 标题', () => {
  const p = { ...project, name: 'private.orbp', goal: '研究 C:\\fixtures\\private\\文件 名',
    steps: [{ ...step, name: '\\\\server\\private\\x', settings: { ...settings, route: 'Opt @~/private/test' } }],
    records: [{ stepId: 'a', id: 'private', source: '/home/private/x', review: 'private', raw: 'private' }] }
  assert.doesNotMatch(buildQuestion(p, true), /private|fixtures|server/i)
  assert.doesNotMatch(buildQuestion({ ...p, goal: '文件 /home/private name/test' }), /private/i)
})

test('提问保留位点名称与独立稳定性草稿中的资源覆盖', () => {
  const stable = { ...step.stable, raw: '%nprocshared=9\n%oldchk=private.chk\n# HF/STO-3G Stable Geom=AllCheck Guess=Read\n\n' }
  const question = buildQuestion({ ...project, steps: [{ ...step, name: '1/2 组', stable }] })
  assert.match(question, /1\/2 组/)
  assert.match(question, /稳定性草稿[^]*核数 = 9/)
  assert.doesNotMatch(question, /private/)
})

test('提问中的去氢位点使用母体原子编号，母体缺失时不重新编号', () => {
  const o = 'O_123456abcdef', h = 'H_abcdef123456'
  const water = {
    atoms: [{ id:o, element:'O', x:0, y:0, z:0 }, { id:h, element:'H', x:0, y:0, z:0.96 },
      { id:'H3', element:'H', x:0.93, y:0, z:-0.24 }],
    bonds: [{ a:o, b:h, order:1 }, { a:o, b:'H3', order:1 }],
  }
  const active = addBranches(createProject('合成水分子', water), [{ o, h }])
  const branch = active.steps[1]
  const question = buildQuestion(active)
  assert.match(question, /母体位点 · O1–H2，移除 H2/)
  assert.doesNotMatch(question, /123456abcdef|abcdef123456/)
  assert.ok(buildQuestion({ ...active, steps: [branch] }).includes(o + '–' + h))
})

// node tests/panels.test.mjs --browser 在无窗口 Edge 中单独复核交互。网络请求全部截获。
if (process.argv.includes('--browser')) test('300 px 面板在真实浏览器中联动、回写、阻断和恢复', async t => {
  const { chromium } = await import('playwright')
  const { readFile } = await import('node:fs/promises')
  const browser = await chromium.launch({ channel:'msedge', executablePath:process.env.EDGE_PATH, headless: true,
    args:['--disable-background-networking'] })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 300, height: 620 }, offline:true, serviceWorkers:'block' })
  const issues = []
  page.on('pageerror', e => issues.push(e.message))
  page.setDefaultTimeout(3000)
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== 'http://localhost') throw new Error('意外的网络请求')
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body:
      '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="style.css"><link rel="stylesheet" href="panels.css"><link rel="stylesheet" href="methods.css">' +
      '<link rel="stylesheet" href="special-dialog.css"><body><section id="panel" style="height:100vh;width:min(100%,288px)"></section></body>' })
    if (!/^\/[\w-]+\.(?:css|mjs)$/.test(url.pathname)) return route.abort()
    await route.fulfill({ contentType: url.pathname.endsWith('.css') ? 'text/css' : 'application/javascript',
      body: await readFile(new URL('../ui' + url.pathname, import.meta.url)) })
  })
  await page.goto('http://localhost/')
  const $ = selector => page.locator(selector)
  await page.evaluate(async project => {
    const { renderPanel, checkPending, hasPending } = await import('./panels.mjs')
    const { editStep } = await import('./flow.mjs')
    const panel = document.querySelector('section')
    const notify = message => { window.notice = message }
    window.check = () => checkPending(panel, notify)
    window.load = changes => {
      window.state = { ...project.steps[0], ...changes }
      window.pending = false
      const active = () => ({ ...project, activeId: state.id, steps: [state] })
      renderPanel(panel, active(), {
        onPatch(patch) {
          if (window.rejectEdit) throw new Error('测试拒绝写入')
          window.state = editStep(active(), { type: 'update', id: state.id, patch }).steps[0]
        },
        onPending() { window.pending = hasPending(panel) },
        onExport(name, text) { window.output = { name, text } },
        getSelection() { return ['H5', 'H8'] },
        onVisualCopy(step) { window.copyStep = step },
        notify,
      })
    }
    load({})
  }, project)
  const method = $('[name=method]')
  const charge = $('[name=charge]')
  const reset = page.getByRole('button', { name: '恢复已写入值' })
  const check = () => page.evaluate(() => check())
  const typed = 'B3LYP/6-31G(d)'
  for (const source of [{ raw }, {}]) {
    await page.evaluate(data => load(data), source)
    await method.focus()
    await method.press('Control+a')
    await method.pressSequentially(typed)
    await method.blur()
    assert.equal(await method.inputValue(), typed, '失焦不能悄悄用方法前缀替换整段输入')
    assert.equal(await method.getAttribute('aria-invalid'), 'true')
    assert.equal(await page.evaluate(() => pending), true)
    assert.match(await $('.param-error').textContent(), /未写入.*方法.*基组/)
    assert.equal(await $('.export-input').isDisabled(), true)
    assert.equal(await $('.export-stable').isDisabled(), true)
    assert.equal(await check(), false)
    assert.equal(await page.evaluate(() => document.activeElement.name), 'method')
    assert.match(await page.evaluate(() => notice), /方法.*基组/)
    await $('[data-mode=raw]').click()
    assert.equal(await method.isVisible(), true)
    await method.fill('B3LYP')
    assert.equal(await check(), true, '改回相同的已写入值也要解除阻止')
    assert.equal(await page.evaluate(() => pending), false)
    assert.equal(await $('.export-input').isEnabled(), true)
    assert.match(await $('[name=raw]').inputValue(), /B3LYP\/STO-3G/)
    await charge.fill('')
    await charge.pressSequentially('1.5')
    await charge.blur()
    assert.equal(await charge.inputValue(), '1.5')
    assert.equal(await check(), false)
    assert.match(await $('.param-error').textContent(), /电荷.*整数/)
    await reset.click()
    assert.equal(await charge.inputValue(), String(await page.evaluate(() => state.settings.charge)))
    assert.equal(await check(), true)
    await charge.fill('-')
    await charge.blur()
    assert.equal(await check(), false)
    assert.equal(await charge.inputValue(), '-')
    await charge.fill('-2')
    assert.equal(await check(), true)
    assert.equal(await page.evaluate(() => state.settings.charge), -2)
    for (const [name, value] of [['multiplicity','0'], ['memMB','9007199254740993'], ['cores','2e']]) {
      const input = $('[name=' + name + ']')
      await input.fill(value)
      await input.blur()
      assert.equal(await input.inputValue(), value)
      assert.equal(await check(), false)
      await reset.click()
      assert.equal(await check(), true)
    }
  }
  await page.evaluate(() => load({}))
  await $('[data-mode=advanced]').click()
  const stableInput = $('[name=stableRaw]')
  await page.evaluate(() => { window.rejectEdit = true })
  await stableInput.fill('尚未写入稳定性原文')
  await page.evaluate(() => { window.rejectEdit = false })
  await $('[name=cores]').fill('12')
  assert.equal(await check(), false)
  assert.equal(await stableInput.inputValue(), '尚未写入稳定性原文')
  assert.equal(await $('.export-stable').isDisabled(), true)
  await reset.click()
  assert.match(await stableInput.inputValue(), /%nprocshared=12/i)
  await $('[name=stepName]').fill('   ')
  await charge.fill('1.5')
  await method.fill('MP2')
  assert.equal(await $('[name=stepName]').inputValue(), '   ')
  assert.equal(await charge.inputValue(), '1.5')
  await charge.fill('0')
  assert.equal(await check(), false)
  assert.equal(await page.evaluate(() => document.activeElement.name), 'stepName')
  await reset.click()
  assert.equal(await $('[name=stepName]').inputValue(), step.name)
  assert.equal(await method.inputValue(), 'MP2', '恢复时保留已写入的其他字段')
  assert.equal(await check(), true)
  await page.evaluate(() => load({}))
  await $('[data-mode=raw]').click()
  const previous = await $('[name=raw]').inputValue()
  await page.evaluate(() => { window.rejectEdit = true })
  await $('[name=raw]').fill('原文未写入')
  await $('[name=raw]').blur()
  assert.equal(await check(), false)
  assert.equal(await $('[name=raw]').inputValue(), '原文未写入')
  await reset.click()
  assert.equal(await $('[name=raw]').inputValue(), previous)
  await page.evaluate(() => { window.rejectEdit = false })
  await $('[name=raw]').fill('待继续编辑的原文')
  assert.equal(await check(), true, '可以保存完整写入的原文草稿')
  assert.equal(await page.evaluate(() => state.raw), '待继续编辑的原文')
  assert.equal(await $('.export-input').isDisabled(), true)
  await page.evaluate(() => load({}))
  await $('[data-mode=basic]').click()
  await $('[name=stepName]').fill('核对自旋')
  assert.equal(await page.evaluate(() => state.name), '核对自旋')
  assert.ok(await $('[name=method]').evaluate(field => field.list.options.length > 10))
  assert.ok(await $('[name=basis]').evaluate(field => field.list.options.length > 10))
  assert.equal(await $('[name=task]').inputValue(), 'Opt Freq')
  await $('[name=task]').selectOption('SP')
  assert.equal(await $('[name=route]').inputValue(), 'SP')
  assert.equal(await $('.stable').isVisible(), false)
  await $('[name=method]').fill('PM6')
  assert.equal(await $('[name=basis]').isDisabled(), true)
  assert.equal(await $('[name=basis]').inputValue(), '')
  assert.match(await $('[name=raw]').inputValue(), /#p PM6 SP/)
  await $('[name=route]').fill('')
  await $('[name=method]').fill('G4')
  assert.equal(await $('[name=task]').evaluate(field => field.selectedOptions[0].textContent), '组合方法自带流程')
  assert.equal(await $('[name=task]').isDisabled(), true)
  await $('[name=method]').fill('HF')
  assert.equal(await $('[name=basis]').inputValue(), 'STO-3G')
  await $('[name=task]').selectOption('Opt=ModRedundant')
  assert.equal(await $('.export-input').isDisabled(), true)
  await $('[data-mode=raw]').click()
  const draft = await $('[name=raw]').inputValue()
  assert.match(draft, /Opt=ModRedundant/)
  assert.equal(parseGjf(draft).mol.atoms[1].z, 0.74)
  await $('[name=raw]').fill(draft + 'B 1 2 F\n\n')
  assert.equal(await $('.export-input').isEnabled(), true)
  await $('[data-mode=basic]').click()
  await $('[name=cores]').fill('14')
  assert.equal(await page.evaluate(() => state.raw), draft.replace('shared=8', 'shared=14') + 'B 1 2 F\n\n')
  await page.evaluate(raw => load({ raw }), raw.replace(' Opt', ' Opt=(Tight,CalcFC) SCF=XQC'))
  assert.equal(await $('[name=task]').inputValue(), '')
  await $('[name=task]').selectOption('SP')
  assert.equal(await $('[name=task]').inputValue(), '')
  assert.match(await page.evaluate(() => state.raw), /Opt=\(Tight,CalcFC\) SCF=XQC/)
  await page.setViewportSize({ width: 940, height: 620 })
  await page.evaluate(() => load({ autoResources: true }))
  assert.equal(await $('[name=autoResources]').isChecked(), true)
  await $('[data-visual]').click()
  assert.match(await $('.spec-preview pre').textContent(), /B 1 2 F/)
  await $('[data-special-cancel]').click()
  assert.deepEqual(await page.evaluate(() => state), { ...step, autoResources: true })
  await $('[data-mode=advanced]').click()
  await $('[data-visual]').click()
  const preview = await $('.spec-preview pre').textContent()
  await $('[data-special-apply]').click()
  assert.equal(await $('[name=raw]').inputValue(), preview)
  assert.match(await $('.visual-summary strong').textContent(), /约束/)
  assert.ok(await $('.param-content').evaluate(node => node.scrollWidth <= node.clientWidth))
  assert.equal(await $('.stable').isVisible(), false)
  for (const field of ['route','task']) assert.equal(await $('[name=' + field + ']').isDisabled(), true)
  await $('[name=method]').fill('B3LYP')
  await $('[name=basis]').fill('def2SVP')
  assert.equal(await $('[name=autoResources]').isChecked(), true)
  await $('[name=cores]').fill('11')
  assert.equal(await $('[name=autoResources]').isChecked(), false)
  assert.equal(await page.evaluate(() => state.autoResources), false)
  await $('[name=autoResources]').check()
  assert.equal(await page.evaluate(() => state.autoResources), true)
  await $('.export-input').click()
  const specialText = await page.evaluate(() => output.text)
  assert.match(specialText, /%nprocshared=11[^]*B3LYP\/def2SVP[^]*B 1 2 F/i)
  await $('[data-visual]').click()
  assert.equal(await $('.spec-preview pre').textContent(), specialText)
  await $('[data-special-id=nbo]').click()
  await $('[data-special-apply]').click()
  assert.match(await $('[name=raw]').inputValue(), /B3LYP\/def2SVP[^]*\$NBO/)
  await $('[data-visual]').click()
  await $('[data-special-id=basis]').click()
  const mixed = await $('.spec-preview pre').textContent()
  assert.match(mixed, /B3LYP\/Gen[^]*def2SVP/i)
  await $('[data-special-apply]').click()
  assert.equal(await $('[name=raw]').inputValue(), mixed)
  assert.equal(await $('[name=basis]').isDisabled(), true)
  await $('[data-mode=raw]').click()
  assert.equal(await $('[name=raw]').isEditable(), false)
  await $('[data-visual-remove]').click()
  assert.deepEqual(await page.evaluate(() => state.settings), { ...settings, cores: 11 })
  assert.equal(await $('[name=raw]').isEditable(), true)
  await $('[data-mode=basic]').click()
  await $('[name=method]').fill('PM6')
  await $('[name=method]').fill('HF')
  assert.equal(await $('[name=basis]').inputValue(), 'STO-3G')
  await $('[data-visual]').click()
  await $('[data-special-apply]').click()
  const beforeConvert = await $('[name=raw]').inputValue()
  await $('[data-visual-raw]').click()
  assert.equal(await page.evaluate(() => state.raw), beforeConvert)
  assert.equal(await page.evaluate(() => state.visual), null)
  assert.equal(await $('[name=raw]').isEditable(), true)
  assert.equal(await $('.export-input').isEnabled(), true)
  await $('[data-mode=basic]').click()
  assert.equal(await $('[name=autoResources]').isVisible(), false)
  await page.evaluate(() => load({ visual: { id: 'constraints', state: { rows: [] }, original: state.settings } }))
  assert.equal(await $('.export-input').isDisabled(), true)
  assert.equal(await $('[data-visual-raw]').isDisabled(), true)
  assert.equal(await $('[name=raw]').inputValue(), '')
  await page.evaluate(() => load({}))
  await $('[data-visual]').click()
  await $('[data-special-id=scan]').click()
  await $('[data-special-apply]').click()
  const scanText = await $('[name=raw]').inputValue()
  assert.equal(parseGjf(scanText).validScan, true)
  assert.match(await $('.scan-note').innerText(), /Z 矩阵/)
  await $('[data-visual-raw]').click()
  assert.equal(await page.evaluate(() => state.raw), scanText)
  assert.equal(await $('.export-input').isDisabled(), true)
  assert.equal(await page.evaluate(() => state.mol.atoms.length), 2)
  await $('.detach-raw summary').click()
  await $('.detach-raw button').click()
  assert.equal(await $('.export-input').isEnabled(), true)
  await $('.export-input').click()
  assert.equal(await page.evaluate(() => output.text), scanText)
  await page.evaluate(() => load({}))
  await $('[data-mode=advanced]').click()
  await $('[data-library=SCF]').click()
  assert.equal(await $('[name=methodSearch]').inputValue(), 'SCF')
  await $('[data-parameter="SCF=XQC"]').click()
  await $('[data-cancel-methods]').click()
  assert.equal(await page.evaluate(() => state.settings.route), 'Opt Freq')
  await $('[data-library=SCF]').click()
  await $('[data-parameter="SCF=XQC"]').click()
  await $('[name=draftMethod]').fill('B3LYP')
  await $('[name=draftBasis]').fill('def2SVP')
  assert.equal(await $('dialog.methods[open]').evaluate(node => node.scrollWidth <= node.clientWidth &&
    node.offsetHeight <= innerHeight && node.offsetWidth <= innerWidth), true)
  await $('[data-apply-methods]').click()
  await $('dialog.methods[open]').waitFor({state:'hidden'})
  assert.match(await $('[name=raw]').inputValue(), /B3LYP\/def2SVP Opt Freq SCF=XQC/)
  assert.equal(await $('[name=task]').inputValue(), 'Opt Freq')
  assert.equal(await $('[name=method]').inputValue(), 'B3LYP')
  const linkedInput = raw.replace(' Opt', ' Opt NoSymm CustomToken=7') + '--Link1--\r\n# HF/STO-3G Geom=AllCheck\r\n\r\n'
  await page.evaluate(raw => load({ raw }), linkedInput)
  await $('[data-library=SCF]').click()
  await $('[data-parameter="SCF=XQC"]').click()
  await $('[data-apply-methods]').click()
  assert.equal(await page.evaluate(() => state.raw), linkedInput.replace('CustomToken=7', 'CustomToken=7 SCF=XQC'))
  assert.equal(await $('.stable').isVisible(), false)
  await page.evaluate(() => load({}))
  await $('[name=cores]').fill('11')
  assert.match(await $('[name=raw]').inputValue(), /%nprocshared=11/i)
  await $('[data-mode=advanced]').click()
  await $('[name=stableRoute]').fill('Stable')
  const stable = await $('[name=stableRaw]').inputValue()
  assert.match(stable, /%oldchk=step-a\.chk/i)
  assert.match(stable, /Stable Geom=AllCheck Guess=Read/)
  await $('[name=stableRaw]').fill(stable.replace('step-a.chk', 'other.chk'))
  assert.equal(await $('.export-stable').isDisabled(), true)
  assert.match(await $('.stable-error').textContent(), /%oldchk/)
  await $('[name=stableRaw]').fill(stable.replace('Stable ', 'Stable=Opt '))
  assert.equal(await $('.export-stable').isEnabled(), true)
  await $('[name=cores]').fill('12')
  assert.match(await $('[name=stableRaw]').inputValue(), /%nprocshared=11/i)
  await $('[name=stableRaw]').fill(stable.replace('Stable ', 'SP '))
  assert.equal(await $('.export-stable').isDisabled(), true)
  await $('.follow').click()
  assert.match(await $('[name=stableRaw]').inputValue(), /%nprocshared=12/i)
  await $('[name=route]').fill('Stable=Opt')
  assert.equal(await $('.stable').isVisible(), false)
  await page.evaluate(raw => load({ raw }), raw)
  await $('[data-visual]').click()
  assert.equal(await page.evaluate(() => copyStep.raw), raw)
  assert.equal(await page.evaluate(() => state.raw), raw)
  assert.equal(await $('[name=memMB]').inputValue(), '')
  await $('[name=cores]').fill('6')
  await $('.export-input').click()
  const changed = raw.replace('=7', '=6')
  assert.equal(await page.evaluate(() => output.text), changed)
  assert.match(await $('.param-changes').textContent(), /核数 7 → 6/)
  await $('[data-mode=raw]').click()
  const moved = changed.replace('0.74', '0.79')
  await $('[name=raw]').fill(moved)
  const state = await page.evaluate(() => window.state)
  assert.equal(state.raw, moved)
  assert.equal(state.mol.atoms[1].id, 'H8')
  assert.equal(state.mol.atoms[1].z, 0.79)
  for (const freeze of [-1, 0, undefined]) {
    await $('[name=raw]').fill(freeze === undefined ? moved : moved.replace('H 0 0 0.79', 'H ' + freeze + ' 0 0 0.79'))
    const atom = await page.evaluate(() => window.state.mol.atoms[1])
    assert.equal(atom.id, 'H8')
    assert.equal(atom.freeze, freeze)
  }
  await $('[name=raw]').fill(moved.replace('0.79', 'NaN'))
  assert.match(await page.evaluate(() => window.state.rawConflict), /坐标/)
  assert.equal(await $('.export-input').isDisabled(), true)
  assert.equal(await $('.detach-raw').isVisible(), false)
  const invalid = moved.replace('0 1\r\nH', '999999999999999999 1\r\nH')
  await $('[name=raw]').fill(invalid)
  assert.equal(await page.evaluate(() => window.state.raw), invalid)
  assert.equal(await $('.export-input').isDisabled(), true)
  await $('[name=raw]').fill(moved.replace('H 0', 'C 0'))
  assert.equal(await $('.export-input').isDisabled(), true)
  await $('[name=raw]').fill('')
  assert.equal(await $('.export-input').isDisabled(), true)
  const zmatrix = '# HF/STO-3G\n\nZ-matrix\n\n0 1\nH\nH 1 R\n\nR 0.74\n\n'
  await $('[name=raw]').fill(zmatrix)
  assert.equal(await $('.export-input').isDisabled(), true)
  assert.equal(await page.evaluate(() => state.mol.atoms.length), 2)
  await $('.detach-raw summary').click()
  await $('.detach-raw button').click()
  assert.equal(await page.evaluate(() => state.mol.atoms.length), 0)
  assert.equal(await $('.export-input').isEnabled(), true)
  await page.evaluate(raw => load({ raw }), raw)
  await $('[name=raw]').fill('%chk=test.chk\n# HF/STO-3G Geom=AllCheck\n\n')
  await $('[data-mode=basic]').click()
  assert.equal(await $('[name=charge]').isDisabled(), true)
  assert.equal(await $('[name=charge]').inputValue(), '')
  assert.equal(await $('.export-input').isEnabled(), true)
  await $('[data-visual]').click()
  assert.match(await page.evaluate(() => notice), /坐标|结构/)
  assert.equal(await page.evaluate(() => copyStep.raw), raw)
  const { a, changed: swapped } = branches()
  await page.evaluate(a => load(a), a)
  await $('[data-mode=raw]').click()
  await $('[name=raw]').fill(swapped)
  const conflict = await page.evaluate(() => window.state)
  assert.match(conflict.rawConflict, /O–H|位点/)
  assert.equal(conflict.raw, swapped)
  assert.deepEqual(conflict.mol, a.mol)
  assert.equal(await $('.export-input').isDisabled(), true)
  assert.equal(await $('.detach-raw').isVisible(), false)
  await $('[name=raw]').fill(getInput(a))
  assert.equal(await page.evaluate(() => window.state.rawConflict), '')
  assert.equal(await $('.export-input').isEnabled(), true)
  const water = '# HF/STO-3G\n\nwater\n\n0 1\nO 0 0 0\nH 0 0 0.96\nH 0.96 0 0\n\n'
  await page.evaluate(async raw => {
    const { parseGjf } = await import('./gjf.mjs')
    load({ raw, mol: parseGjf(raw).mol })
  }, water)
  await $('[name=raw]').fill(water.replace('0.96', '8'))
  assert.match(await page.evaluate(() => window.state.rawConflict), /O–H|位点/)
  assert.equal(await $('.export-input').isDisabled(), true)
  await $('[name=raw]').fill(water.replace('0.96', '0.98'))
  assert.equal(await page.evaluate(() => window.state.mol.atoms[1].z), 0.98)
  assert.equal(await $('.export-input').isEnabled(), true)
  const linked = water.replace('STO-3G', 'STO-3G Geom=Connectivity') + '1 2 1.0 3 1.0\n2\n3\n\n'
  await $('[name=raw]').fill(linked)
  assert.equal(await $('.export-input').isEnabled(), true)
  assert.equal(await page.evaluate(() => window.state.mol.bondsInferred), false)
  await $('[name=raw]').fill(linked.replace('0.96', '8'))
  assert.match(await page.evaluate(() => window.state.rawConflict), /O–H|位点/)
  assert.equal(await $('.export-input').isDisabled(), true)
  await page.evaluate(raw => load({ raw: '%chk=old.name.chk\n%mem=100MB\n' + raw }), raw)
  await $('[data-mode=advanced]').click()
  assert.match(await $('[name=stableRaw]').inputValue(), /%oldchk=old\.name\.chk/)
  await page.evaluate(raw => load({ raw: '%chk=D:\\archive\\old.name.chk\n%mem=100MB\n' + raw }), raw)
  assert.equal(await $('.export-stable').isDisabled(), true)
  assert.match(await $('.stable-error').textContent(), /检查点|chk/)
  await page.evaluate(raw => load({ raw: '%nprocshared=2\n' + raw }), raw)
  assert.equal(await $('[name=cores]').isDisabled(), true)
  assert.equal(await $('.export-input').isDisabled(), true)
  for (const width of [288, 300, 360]) {
    await page.setViewportSize({ width, height: 470 })
    await $('#panel').evaluate(node => node.style.width = '100%')
    assert.equal(await page.evaluate(() => ['.input-panel','.param-content'].every(selector => {
      const el = document.querySelector(selector)
      return el.scrollWidth <= el.clientWidth
    })), true)
  }
  assert.deepEqual(issues, [])
})
