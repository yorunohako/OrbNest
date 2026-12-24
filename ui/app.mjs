import { bindSelection } from './selection.mjs'
import { bindPeriodic } from './periodic.mjs'
import { bindBuilder, atomLabels } from './builder.mjs'
import { editMolecule } from './builder-core.mjs'
import { mountStudio } from './studio.mjs'
import { mountHandles } from './handles.mjs'
import { assertLocks, openChecks } from './structure-check.mjs'
import { openBatch } from './batch-steps.mjs'
import { openOverlay } from './overlay.mjs'
import { openFigure } from './figure.mjs'
import { workspaceProject, studioPatch, mustSaveAs, stepLocks } from './workspace-project.mjs'
import { electronicState, preset, catalog } from './catalog.mjs'
import {openVisual} from './visual.mjs'
import { bindJobs } from './jobs.mjs'
import * as desktop from './desktop.mjs'
import { createProject, editStep, addBranches, validateProject, defaults, compatibleSource, displayStepName, stepRemovalChanges } from './flow.mjs'
import { readSdf, readXyz, writeSdf, writeXyz, findSites, findHydrogenSites } from './molecule.mjs'
import { parseGjf, spinIssue } from './gjf.mjs'
import { validateRecord, readResult } from './results.mjs'
import { geometryFromLog } from './end-geometry.mjs'
import { createResearch } from './research.mjs'
import { renderResults, checkSteps, importLogs } from './results-view.mjs'
import * as panels from './panels.mjs'
import { mountBasic } from './basic-view.mjs'
import { icons, icon } from './icons.mjs'
import { bindChrome, resetWidths, animatePage, widthPreferences } from './chrome.mjs'
import { bindStepOrder, reorderButtons } from './step-order.mjs'
import { island } from './island.mjs'

const $ = s => document.querySelector(s)
const all = s => [...document.querySelectorAll(s)]
const esc = x => String(x ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[ch])
const dialog = $('#dialog')
// The renderer starts with an empty canvas. A project becomes active only after
// an explicit action such as opening a file or choosing a workspace.
let project = {...workspaceProject(createProject('未命名项目',{atoms:[],bonds:[]})), projectId:crypto.randomUUID()}, saved = project
let studio, handles, originalVersion = 3
const getLocks = () => stepLocks(project)
const query = new URLSearchParams(location.search)
const workbenchTest = !window.__TAURI__ && ['127.0.0.1','localhost'].includes(location.hostname) && query.has('workbenchTest')
let path = null, page = 'projects', activeProject = false
let view, tool = 'navigate', element = 'C', machineCapacity, revision=0, stepOrder
let selection, builder, periodic, jobs, siteFilter = ''
let engineState = desktop.jobApi.native ? '本机 G16' : '仅预览'
let reviewing = false, switching = false
const back = [], forward = []
const research = createResearch()
let researchRecord
const stepById = id => project.steps.find(s => s.id === id)
const step = () => stepById(project.activeId)
const originMol = s => stepById(s.originId)?.mol
const different = () => !saved || project.studio !== saved.studio || project.steps !== saved.steps || project.records !== saved.records ||
  project.name !== saved.name || project.goal !== saved.goal
function notify(text) {
  const message=String(text)
  const openDialog=document.querySelector('dialog[open]')
  if(openDialog) {
    let local=openDialog.querySelector('.modal-notice')
    if(!local) {
      local=document.createElement('p')
      local.className='modal-notice'
      local.setAttribute('role','status')
      openDialog.append(local)
    }
    local.textContent=message
    return
  }
  island.push({kind:'notice',text:message,detail:message,key:'notice:'+message})
}
const guarded = action => async e => {
  try { return await action(e) } catch (error) { notify(error.message || error) }
}
const click = (id, action) => $(id).onclick = guarded(action)
function modal(title, content, actions = '<button class="primary" value="done">知道了</button>') {
  if (dialog.open) return Promise.resolve('')
  dialog.innerHTML = '<form method="dialog"><h2>' + esc(title) + '</h2>' + content +
    '<div class="dialog-foot">' + actions + '</div></form>'
  dialog.returnValue = ''
  dialog.showModal()
  return new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue), {once:true}))
}
const buttons = (name, id = 'ok') => '<button formnovalidate value="">取消</button><button id="' + id + '" class="primary" value="ok">' + name + '</button>'
function status() {
  $('#shell').classList.toggle('no-project', !activeProject)
  $('#projectSection').textContent = activeProject ? '当前项目' : '工作台'
  $('#name').innerHTML = icon('folder') + '<span>' + esc(project.name) + '</span>'
  $('#name').title = (path || project.name) + ' · 编辑项目名称与研究目标'
  const dirty = panels.hasPending($('#panel')) ? '参数未写入' : reviewing ? '复核编辑中' : path && !different() ? '' : '未保存'
  $('#saveState').textContent = dirty || '已保存'
  $('#name').toggleAttribute('data-modified',!!dirty)
  island.refresh()
  $('#undo').disabled = !back.length
  $('#redo').disabled = !forward.length
  $('#footState span').textContent = step().rawConflict ? '输入待核对' : engineState
}
function remember(next) {
  revision++
  back.push(project)
  if (back.length > 40) back.shift()
  forward.length = 0
  project = next
  status()
}
function resetSelection() {
  selection?.clear()
  siteFilter = ''
  view?.highlight([])
}
function apply(next) {
  remember(next)
  resetSelection()
  render()
}
function travel(from,to) {
  if (!from.length || saving || switching || document.querySelector('dialog[open]') || !checkDraft()) return
  const undo=from===back
  const before=project
  to.push(project)
  project = from.pop()
  revision++
  resetSelection()
  const prior=undo?project:before, next=undo?before:project
  const priorItems=prior.steps.length>next.steps.length?prior.steps:prior.records
  const afterItems=priorItems===prior.steps?next.steps:next.records
  const item=priorItems.length>afterItems.length && priorItems.find(row=>!afterItems.some(other=>other.id===row.id))
  render(undo && priorItems===prior.records ? item?.id : undefined)
  if(item) {
    removalNotice(undo?'undo':'redo',item.name || item.source || '项目内容',
      !undo && priorItems===prior.steps ? stepRemovalChanges(prior,next,item.id) : [])
  } else {
    const reordered=before.steps.length===project.steps.length &&
      before.steps.some((s,i)=>project.steps[i].id!==s.id)
    island.push({kind:'notice',key:'history',text:undo?'已撤销':'已重做',
      detail:(undo?'已撤销':'已重做')+(reordered?'步骤移动':'项目修改')})
  }
}
function removalNotice(kind,name,changes=[]) {
  const stamp=revision, restoring=kind==='undo'
  const valid=()=>stamp===revision && !!(restoring?forward:back).length
  const text=restoring?'已恢复':changes.length?'已移除，影响'+changes.length+'项':'已移除'
  const detail=changes.length?'\n关联变更 '+changes.length+' 项（移除前编号）\n'+
    changes.map(row=>row.name+' · '+row.detail).join('\n'):''
  island.push({kind,key:'history',state:'success',text,
    detail:'「'+name+'」'+(restoring?'已恢复。':'已从项目移除，原始文件保留。')+detail,
    action:restoring?'重做':'撤销',valid,
    run:()=>{if(valid()) restoring?travel(forward,back):travel(back,forward)}})
}
async function removeStep(id) {
  if (saving || switching || dialog.open || !checkDraft()) return
  const before = project
  const next = editStep(before,{type:'remove',id})
  const removed = stepById(id)
  const changes = stepRemovalChanges(before,next,id)
  if (changes.length) {
    const content = '<p>移除「'+esc(removed.name)+'」会影响以下 '+changes.length+' 项。步骤编号以移除前为准。</p>' +
      '<div class="step-changes">'+changes.map(row =>
        '<div><b>'+esc(row.name)+'</b><p>'+esc(row.detail)+'</p></div>').join('')+'</div>' +
      '<p>其余草稿的原始坐标、已提交的任务和计算文件都会保留。检查点来源请另行核对。</p>'
    if (await modal('确认移除步骤',content,buttons('确认移除','confirmRemoveStep')) !== 'ok') return
    if (before !== project) throw new Error('步骤已变化，请重新移除。')
    if (saving || switching || !checkDraft()) return
  }
  apply(next)
  removalNotice('minus',removed.name,changes)
}
function edit(type, options = {}) {
  const next = editStep(project,{type,id:project.activeId,...options})
  const changed = []
  for (const s of next.steps) {
    const prior = stepById(s.id)
    if (prior && s.parentId !== prior.parentId) changed.push(s.name + ' · ' +
      (stepById(prior.parentId)?.name || '无') + ' → ' + (stepById(s.parentId)?.name || '无'))
  }
  apply(next)
  const summary=changed.length?'来源变更 · '+changed.join('，'):''
  if(summary && type!=='add' && type!=='copy') notify(summary)
}
function choose(id, focusSite) {
  if (!stepById(id)) return notify('母体已移除，可尝试撤销')
  project = {...project,activeId:id}
  resetSelection()
  if (focusSite && step().mol.atoms.some(a=>a.id===focusSite.h)) {
    selection.set([focusSite.h])
    siteFilter = step().mol.atoms.find(a => a.id === focusSite.o)?.element || ''
  }
  render()
}
function patchPanel(patch) {
  const next = editStep(project, {type:'update',id:project.activeId,patch})
  remember(next)
  if (Object.hasOwn(patch,'name')) drawTitle()
  if (patch.mol || Object.hasOwn(patch,'visual')) {
    resetSelection()
    drawModel()
  } else if (Object.hasOwn(patch, 'rawConflict') || step().site) drawSites()
  drawSteps()
}
function readOnlyGeometry(s = step()) {
  return !!(s.visual || s.raw || s.rawEdited || s.originId || s.rawConflict || project.steps.some(t => t.originId === s.id))
}
function drawBuilder() {
  if (!builder || page !== 'build') return
  builder.update({mol:step().mol,originMol:originMol(step()),multiplicity:step().settings.multiplicity,ids:selection.get(),locks:getLocks(),element,tool,readOnly:readOnlyGeometry(),
    canUndo:!!back.length,canRedo:!!forward.length})
}
function visualCopy(input) {
  const before = project
  const copy = createProject(project.name,input.mol).steps[0]
  copy.name = input.name + ' · 专项副本'
  const parsed = parseGjf(input.raw)
  if (parsed.modelCharge !== undefined) {
    copy.mol.modelCharge = parsed.modelCharge
    copy.mol.modelMultiplicity = parsed.modelMultiplicity
  }
  copy.settings = Object.fromEntries(Object.entries(defaults).map(([key,value]) =>
    [key, input.settings[key] ?? (key === 'basis' && input.settings.method ? '' : value)]))
  copy.autoResources = false
  return openVisual({
    step:copy, project, ids:selection.get(),
    onApply(patch) {
      if (before !== project) throw new Error('项目已改变，请重新打开专项设置。')
      const next = {...project,steps:[...project.steps,copy],activeId:copy.id}
      apply(editStep(next,{type:'update',id:copy.id,patch}))
      notify('已建立独立专项副本。原文仍保存在原步骤，副本只采用已识别的坐标、参数和本次设置。')
    }
  })
}
function copyGeometry() {
  const s = step()
  const mol = structuredClone(s.mol)
  delete mol.example
  mol.source = s.name + ' · 几何副本'
  const copy = createProject(project.name,mol).steps[0]
  copy.name = mol.source
  copy.settings.charge = s.settings.charge
  copy.settings.multiplicity = s.settings.multiplicity
  apply({...project,steps:[...project.steps,copy],activeId:copy.id})
  navigate('build')
  setTool('select')
  notify('已复制当前几何。新步骤使用默认计算设置，保留电荷与多重度。')
}
function updateGeometry(mol, keep = [], settings) {
  if (!panels.checkPending($('#panel'),notify)) throw Error('请先修正未写入的参数。')
  if (readOnlyGeometry()) throw new Error('请在分子构建中创建独立几何副本，保留原文与原有分支。')
  const before = step().mol
  assertLocks(before,mol,getLocks())
  if (JSON.stringify(mol) === JSON.stringify(before)) return
  delete mol.example
  mol.source = '手工编辑'
  try {
    const next = editStep(project,{type:'update',id:project.activeId,patch:settings ? {mol,settings} : {mol}})
    view.setMolecule(mol,{preserveCamera:before.atoms.length === mol.atoms.length,originMol:originMol(step())})
    apply(next)
    selection.set(keep)
    drawSites()
  } catch (err) {
    view.setMolecule(before)
    throw err
  }
}
// An isolated ion may have been inserted with its charge. Deleting it
// cannot unambiguously determine the electronic state of the residue.
async function reviewRemoval(next,keep,removed) {
  if (dialog.open) return
  const before=project, {settings,mol}=step()
  const sumCharge=atoms=>atoms.reduce((n,a)=>n+(a.formalCharge ?? 0),0)
  const explicit=sumCharge(removed)
  const suggest=explicit!==0 && settings.charge===sumCharge(mol.atoms)
  const charge=suggest ? sumCharge(next.atoms) : settings.charge
  const spin=removed.some(a=>a.radical) || spinIssue(next.atoms,{charge,multiplicity:settings.multiplicity})
    ? '' : settings.multiplicity
  const choice=modal('确认剩余结构的电子态',
    '<p>将移除 '+removed.length+' 个原子，剩余 '+esc(formula(next))+'。原电荷 '+esc(settings.charge)+
    '，原多重度 '+esc(settings.multiplicity)+'。</p><p>'+
    (suggest?'已按剩余原子的形式电荷填写建议值，请核对总电荷与自旋多重度。':'请根据目标电子态确认或修改以下数值。')+
    '</p><div class="row state-row"><label>总电荷<input id="editCharge" type="number" required step="1" value="'+esc(charge)+'"></label>'+
    '<label>自旋多重度<input id="editSpin" type="number" required min="1" step="1" value="'+esc(spin)+'" placeholder="请填写"></label></div>'+
    '<p id="stateIssue" role="alert"></p>',buttons('确认修改','confirmState'))
  let state
  $('#dialog form').onsubmit=e=>{
    if (e.submitter?.value!=='ok') return
    state={charge:$('#editCharge').valueAsNumber,multiplicity:$('#editSpin').valueAsNumber}
    const issue=![state.charge,state.multiplicity].every(Number.isSafeInteger)
      ? '请填写有效整数。' : spinIssue(next.atoms,state)
    if (issue) { e.preventDefault(); $('#stateIssue').textContent=issue }
  }
  if (await choice!=='ok' || !state) return
  if (before!==project) return notify('项目已变更，请重新选择。')
  updateGeometry(next,keep,state)
}
function needsReview(removed) {
  const s=step().settings
  return removed.length && (s.charge || s.multiplicity>1 || removed.some(a=>a.formalCharge || a.radical || a.charge))
}
function runEdit(operation) {
  const mol = step().mol
  const next = editMolecule(mol,operation,{locks:getLocks(),settings:step().settings})
  const original = operation.ids || []
  const available = new Set(next.atoms.map(a => a.id))
  const ids = operation.type === 'replace' ?
    original.map(id => next.atoms[mol.atoms.findIndex(a => a.id === id)].id) :
    original.filter(id => available.has(id))
  const update = operation.type === 'fragment' && !original.length ?
    electronicState(preset(operation.fragment),!!mol.atoms.length,step().settings,operation.coupling) : undefined
  const changed = update && (update.charge !== step().settings.charge || update.multiplicity !== step().settings.multiplicity)
  if (!next.atoms.length) return updateGeometry(next,[],{charge:0,multiplicity:1})
  if (!update && ['delete','removeHydrogens','replace','fragment'].includes(operation.type)) {
    const removed=mol.atoms.filter(a=>!available.has(a.id))
    if (needsReview(removed))
      return reviewRemoval(next,ids,removed).catch(e=>notify(e.message))
  }
  updateGeometry(next,ids,update)
  if (changed) notify('当前步骤已更新为电荷 ' + update.charge + '，自旋多重度 ' + update.multiplicity + '。计算前请核对。')
}
function changeMol(mol) {
  // The pencil can replace a charged atom without going through the inspector.
  const before=step().mol
  if (before.atoms.length===mol.atoms.length) {
    const removed=before.atoms.filter((a,i)=>a.id!==mol.atoms[i].id)
    if (needsReview(removed)) {
      view.setMolecule(before,{preserveCamera:true})
      return reviewRemoval(mol,[],removed).catch(e=>notify(e.message))
    }
  }
  try { updateGeometry(mol) }
  catch (error) { view.setMolecule(step().mol); notify(error.message) }
}
function setTool(name, revealSites = false) {
  if (name === 'handles' && page !== 'build') navigate('build')
  if (['handles','draw'].includes(name) && readOnlyGeometry()) {
    if (page !== 'build') navigate('build')
    notify('要修改原子或键，请在构建面板创建独立几何副本。')
    name = 'select'
  }
  tool = name
  view?.setTool(name)
  selection?.enable(name === 'select')
  for (const b of all('[data-tool]')) {
    b.classList.toggle('selected',b.dataset.tool === name)
    b.setAttribute('aria-pressed',b.dataset.tool === name)
  }
  $('#erase').hidden = name !== 'select'
  $('#engine').hidden = name === 'measure'
  drawSites(revealSites)
}
function selectAtoms(ids) {
  selection.set(ids)
  setTool('select',true)
}
function pickElement(symbol) {
  try {
    const ids = selection.get()
    if (ids.length && tool !== 'draw') {
      runEdit({type:'replace',ids,element:symbol})
      setTool('select')
    } else if (!readOnlyGeometry()) setTool('draw')
    view.setElement(symbol)
    element = symbol
    drawBuilder()
    return true
  } catch (error) { notify(error.message); return false }
}
async function exportStructure(ext) {
  const s = step()
  if (!s.mol.atoms.length) throw new Error('当前步骤没有可导出的坐标')
  if (s.settings.charge || s.settings.multiplicity > 1 || s.mol.atoms.some(a => a.formalCharge || a.radical)) {
    const result = await modal('仅导出结构？','<p>此导出不会保存电荷、自旋多重度或自由基标记。要保留这些信息，请保存为 .orbp 项目。</p>',buttons('继续导出'))
    if (result !== 'ok') return
  }
  const title = s.name.replace(/[\x00-\x1f\\/:*?"<>|]/g,'_').slice(0,70)
  const data = ext === 'xyz' ? writeXyz(s.mol,title) : writeSdf(s.mol,title,ext)
  await desktop.saveText((title || 'structure')+'.'+ext,data)
}
function visibleSites(mol, ids, reveal) {
  const pairs = findHydrogenSites(mol)
  const elements = new Map(mol.atoms.map(a => [a.id,a.element]))
  const kinds = [...new Set(pairs.map(site => elements.get(site.o)))]
  const common = ['O','N','S','Se'].filter(k => kinds.includes(k))
  // An explicit H (or X–H bond) narrows only its own group. Picking X alone
  // includes every eligible attached H. No selection ever commits a branch.
  const picked = new Set(ids)
  const explicit = new Set(pairs.filter(s=>picked.has(s.h)).map(s=>s.o))
  const chosen = new Set(pairs.filter(s=>picked.has(s.h) || (picked.has(s.o) && !explicit.has(s.o))).map(s=>s.h))
  let current = siteFilter === '*' ? '*' : kinds.includes(siteFilter) ? siteFilter :
    common.length > 1 ? 'polar' : common[0] || kinds[0]
  const visible = kind=>current==='*' || (current==='polar' ? common.includes(kind) : kind===current)
  if (reveal && chosen.size) {
    const matches = new Set(pairs.filter(p=>chosen.has(p.h)).map(p=>elements.get(p.o)))
    if (![...matches].every(visible)) current = siteFilter = matches.size===1 ? [...matches][0] : '*'
  }
  return {current,sites:pairs.filter(s=>visible(elements.get(s.o))),kinds,common,chosen}
}
const labelCache = new WeakMap()
function atomLabel(id,mol) {
  if (!labelCache.has(mol)) labelCache.set(mol,atomLabels(mol))
  return labelCache.get(mol).get(id) || id
}
function formula(mol) {
  const counts = new Map()
  for (const a of mol.atoms) counts.set(a.element,(counts.get(a.element) || 0) + 1)
  const order = x => ({C:1,H:2})[x] || 3
  return [...counts].sort(([a],[b]) => order(a)-order(b) || a.localeCompare(b))
    .map(([e,n]) => e + (n > 1 ? String(n).replace(/\d/g,d => '₀₁₂₃₄₅₆₇₈₉'[d]) : '')).join('')
}
function drawTitle() {
  const s = step(), mol = s.mol
  $('#modelName').textContent = s.name === '母体' && mol.source ? String(mol.source) : s.name
  $('#modelName').title = String(mol.source || project.name)
}
function drawModel() {
  const s = step(), mol = s.mol
  drawTitle()
  $('#formula').textContent = mol.atoms.length ? [formula(mol),mol.atoms.length + ' 个原子',
    mol.bondsInferred ? '坐标推断成键 · 请核对' : '坐标单位 Å'].join('   ·   ') : '暂无显式坐标'
  if ((tool === 'handles' && page !== 'build') || (['handles','draw'].includes(tool) && readOnlyGeometry(s))) setTool('navigate')
  view?.setDisplay(project.studio.display)
  view?.setMolecule(mol,{originMol:originMol(s)})
  drawSites()
}
const siteLabel = (s,mol = stepById(step().originId)?.mol || step().mol) =>
  esc(atomLabel(s.o,mol)) + '–' + esc(atomLabel(s.h,mol))
function drawSites(reveal = false) {
  const box = $('#siteBox'), s = step()
  const ids = selection?.get() || []
  const showSites = page === 'work' && !s.site && !s.rawConflict
  const {sites,current,kinds,common,chosen} = showSites ? visibleSites(s.mol, ids, reveal) : {sites:[],chosen:new Set()}
  const marked = sites.filter(a=>chosen.has(a.h))
  // The selection layer already outlines the actual atom set. Extra labels on
  // neighbouring hydrogens can obscure those outlines at small scales.
  const marks = tool==='select' ? [] : marked.flatMap(a=>[a.o,a.h])
  if (s.site && page !== 'build') marks.push(s.site.o)
  if (tool !== 'select') marks.push(...ids)
  view?.highlight(marks)
  const locks = new Set(getLocks())
  $('#erase').disabled = !ids.length || readOnlyGeometry() || ids.some(id=>locks.has(id))
  $('#picked').hidden = tool !== 'draw' && (!ids.length || page === 'build' || (tool === 'select' && ids.length > 1))
  $('#picked').textContent = tool === 'draw' ? '单击放置或换元素，拖动连键，点键切换键级' :
    ids.length === 1 ? '已选 ' + atomLabel(ids[0],originMol(s) || s.mol) : '已选 ' + ids.length + ' 个原子'
  $('#element').title = ids.length && tool !== 'draw' ? '替换所选 ' + ids.length + ' 个原子' : '选择绘制元素'
  box.hidden = page !== 'work'
  drawBuilder()
  studio?.refresh()
  handles?.refresh()
  if (box.hidden) return
  if (s.site) {
    box.innerHTML = '<div class="row between"><h3>去氢位点 · ' + siteLabel(s.site) +
      '</h3><button class="outline" id="origin">回看母体</button></div><p>原子 ' + esc(atomLabel(s.site.h,stepById(s.originId)?.mol || s.mol)) +
      ' 已移除，保留母体编号。电荷 ' + esc(s.settings.charge ?? '未知') + '，多重度 ' + esc(s.settings.multiplicity ?? '未知') + '。</p>'
    click('#origin',() => choose(s.originId,s.site))
    return
  }
  if (s.rawConflict || !sites.length) {
    box.innerHTML = '<h3>结构与位点</h3><p>' + esc(s.rawConflict || (s.mol.atoms.length ? '没有归属明确的 X–H 单键。可在分子构建中核对成键和氢原子。' :
      (s.raw || s.rawEdited) ? '请在原文中核对几何来源。未读取检查点文件。' : '选择画笔，在画布单击放置原子，或拖动绘制化学键。')) + '</p>'
    return
  }
  const branched = new Map(project.steps.filter(t=>t.originId===s.id && t.site).map(t=>[t.site.h,t.site.o]))
  const available = sites.filter(site => branched.get(site.h)!==site.o)
  const pending = available.filter(a => chosen.has(a.h))
  const anyFree = pending.length < available.length
  // Pin only in the picker. The confirmation sheet and the new branches
  // retain the original input order regardless of the order of clicks.
  const rows = sites.map((site,i)=>({site,i}))
  const pinned = rows.filter(({site})=>chosen.has(site.h)).concat(rows.filter(({site})=>!chosen.has(site.h)))
  const groups = (common.length > 1 ? [['polar','常见供氢键']] : []).concat(kinds.map(k => [k,k+'–H']),[['*','全部 X–H']])
  const selector = kinds.length > 1 ? '<select id="siteFilter" aria-label="按成键元素筛选">' +
    groups.map(([id,label]) => '<option value="' + id + '" ' + (id === current ? 'selected' : '') + '>' + label + '</option>').join('') + '</select>' : ''
  const scroll = reveal ? 0 : box.querySelector('.sites')?.scrollTop || 0
  const hidden = chosen.size-marked.length
  const summary = marked.length ? '已选 '+marked.length+' / '+sites.length+' · '+(pending.length ? '可生成 '+pending.length+' 个分支' : '均已建分支') :
    hidden ? '选区有 '+hidden+' 项在筛选范围外' : available.length ? '共 '+sites.length+' 项 · 未按强弱排序' : '全部位点已建分支'
  box.innerHTML = '<div class="row between site-head"><h3>比较供氢位点</h3><div class="row">' + selector + '<button id="allSites" ' +
    (!anyFree && !marked.length ? 'disabled' : '')+'>'+(anyFree ? '全选' : '清空') + '</button></div></div>' +
    '<div class="sites" role="group" aria-label="供氢位点，已选置顶">' +
    pinned.map(({site,i}) => {
      const label=siteLabel(site), built=branched.get(site.h)===site.o
      return '<button data-site="' + i + '" aria-pressed="' + chosen.has(site.h) +
        '" class="' + (chosen.has(site.h) ? 'on' : '') + '" title="'+label+(built?' · 已建分支':'')+'"><span>' +
        label+'</span>'+(built ? ' ✓' : '')+'</button>'
    }).join('') + '</div><div class="row between site-foot"><small role="status">' +
    summary +
    '</small><button class="primary" id="branch" ' + (!pending.length ? 'disabled' : '') + '>' + icon('flow') + '生成分支</button></div>'
  box.querySelector('.sites').scrollTop = scroll
  if ($('#siteFilter')) $('#siteFilter').onchange = e => {
    siteFilter=e.target.value
    drawSites()
    box.querySelector('.sites').scrollTop=0
    $('#siteFilter').focus({preventScroll:true})
  }
  // Change only the affected group, keeping all unrelated atom selections.
  function changeSites(group, wanted) {
    const next=new Set(ids)
    for(const p of group) { next.delete(p.o); next.delete(p.h) }
    for(const p of wanted) next.add(p.h)
    selection.set(next)
    drawSites()
    box.querySelector('.sites').scrollTop=0
  }
  for (const b of all('[data-site]')) b.onclick = event => {
    const site=sites[b.dataset.site]
    const group=sites.filter(p=>p.o===site.o)
    changeSites(group,group.filter(p=>chosen.has(p.h)!==(p.h===site.h)))
    const target=box.querySelector('[data-site="'+b.dataset.site+'"]')
    target.focus({preventScroll:event.detail!==0})
  }
  click('#allSites',() => {
    changeSites(sites,anyFree ? available : [])
    $('#allSites').focus({preventScroll:true})
  })
  click('#branch',async () => {
    const before = project
    let next
    const message = '<p>从「' + esc(s.name) + '」分别复制，每份只移除一个氢。母体保持不变。</p>' +
      pending.map(site => '<div class="block row between state-row"><div><b>' + siteLabel(site) + '</b><p>移除 ' + esc(atomLabel(site.h,s.mol)) + '</p></div>' +
        '<label>电荷<input name="branchCharge" type="number" step="1" required value="' + esc(s.settings.charge) + '"></label>' +
        '<label>多重度<input name="branchSpin" type="number" min="1" step="1" required placeholder="请确认" value="' +
        (s.settings.multiplicity === 1 ? '2' : '') + '"></label></div>').join('') +
      '<p id="spinHint" role="alert"></p>' +
      '<p>各分支使用本步可识别的参数，并附独立稳定性草稿。不会复制旧检查点、额外输入段或提交计算。</p>'
    const answer = modal('确认供氢位点',message,buttons('生成 ' + pending.length + ' 个分支','confirmBranch'))
    $('#dialog form').onsubmit = event => {
      if (event.submitter?.value !== 'ok') return
      const states = all('.state-row').map(row => ({
        charge:row.querySelector('[name=branchCharge]').valueAsNumber,
        multiplicity:row.querySelector('[name=branchSpin]').valueAsNumber
      }))
      try { next = addBranches(before,pending,states) }
      catch (error) { event.preventDefault(); $('#spinHint').textContent = error.message }
    }
    if (await answer !== 'ok' || !next || before !== project) return
    apply(next)
    navigate('work')
    sideTab('steps')
  })
}
function drawSteps() {
  const s = step(), list = $('#stepList')
  $('#count').textContent = project.steps.length
  stepOrder.render(project.steps.map((t,i) => {
    const active = t.id === s.id
    const label = t.site ? siteLabel(t.site,originMol(t) || t.mol) : esc(t.settings.route || '输入草稿')
    return '<div class="step' + (active ? ' active' : '') + '"><button data-step-id="' + esc(t.id) +
      '" class="entry" title="' + esc(t.name) + '"><span class="num">' + (i+1) + '</span><div><b>' +
      esc(t.name) + '</b><small>' + label + '</small></div></button>' +
      (active ? reorderButtons(i,project.steps.length) : '') +
      '<button data-remove="' + i + '" ' + (active ? 'id="removeStep" ' : '') +
      (project.steps.length === 1 ? 'disabled ' : '') + 'class="minus" title="移除 ' + esc(t.name) + '">−</button></div>'
  }).join(''))
  for (const b of all('[data-step-id]')) b.onclick = () => choose(b.dataset.stepId)
  for (const b of list.querySelectorAll('[data-remove]')) b.onclick = guarded(() => removeStep(project.steps[b.dataset.remove].id))
  const sources = project.steps.filter(t => t !== s && compatibleSource(s,t))
  const parent = stepById(s.parentId)
  $('#linkage').innerHTML = '<b>结构来源</b><select aria-label="结构来源" id="parent"><option value="">自动 · ' +
    (s.locked ? '恢复继承' : esc(parent?.name ?? (s.originId ? '来源缺失' : '初始结构'))) + '</option>' +
    sources.map((t,i) => '<option value="' + (i+1) + '"' + (s.locked && t === parent ? ' selected' : '') +
      '>固定 · ' + esc(t.name) + '</option>').join('') + (s.locked && !sources.includes(parent) ?
        '<option disabled selected>来源失效</option>' : '') +
    '</select><small>' + (s.originId && !parent ? '请恢复来源或撤销移除' : s.locked ? '移动步骤后仍保留此来源' : '自动继承兼容的前置步骤') + '</small>'
  $('#linkage small').title='依赖变化不会改写原始坐标，读取检查点需另行核对。'
  $('#parent').onchange = guarded(e => {
    if (!panels.checkPending($('#panel'),notify)) return drawSteps()
    edit('update',{patch:e.target.value ? {parentId:sources[e.target.value-1].id} : {locked:false}})
  })
}
function sideTab(name) {
  $('#work').dataset.tab = name
  for (const b of all('button[data-tab]')) b.classList.toggle('active',b.dataset.tab === name)
  if (name === 'steps') $('.step.active')?.scrollIntoView({block:'nearest'})
}
function render(restoredRecordId) {
  status()
  if ($('#work').hidden) return other(restoredRecordId)
  drawModel()
  drawSteps()
  panels.renderPanel($('#panel'), project, {onPatch:patchPanel,onExport:desktop.saveText,notify,getCapacity:()=>machineCapacity,
    getSelection:() => selection?.get() || [], onVisualCopy:visualCopy,onPending(){
      if (panels.hasPending($('#panel'))) sideTab('params')
      status()
    }})
  $('.step.active')?.scrollIntoView({block:'nearest'})
}
function navigate(next) {
  const prev = $('#nav .active')
  const current = $('[data-page="' + next + '"]')
  prev?.classList.remove('active')
  current.classList.add('active')
  $('#pageName').textContent = current.textContent
  if (page === 'jobs' && next !== page) jobs?.hide()
  if (page === 'research' && next !== page) research.hide()
  page = next
  if (page !== 'projects' && page !== 'jobs') activeProject = true
  const work = page === 'build' || page === 'work'
  $('#work').hidden = !work
  $('#other').hidden = work
  $('#work').classList.toggle('build',page === 'build')
  $('#builder').hidden = page !== 'build'
  if (work) $('#other').replaceChildren()
  // A modelling selection (for example an atom locked in the builder) must
  // not change the task's filter. Only a new selection on this page reveals it.
  render()
  if (work) refreshView()
  if (prev !== current) animatePage(prev,current)
}
let recentRequest = 0
async function refreshRecent() {
  const list = $('#recent')
  if (!list || list.hidden) return
  const request = ++recentRequest
  const recent = await desktop.recentFiles()
  if (request !== recentRequest || !list.isConnected || list.hidden) return
  list.innerHTML = recent.map((file,i) => '<div class="recent-row"><button data-recent="' + i +
    '" title="' + esc(file.path) + '"><span><b>' + esc(file.name) + '</b><small>' + esc(file.path) + '</small></span></button>' +
    '<button data-forget="' + i + '" title="从最近打开中移除，保留项目文件" aria-label="从最近打开中移除 ' +
    esc(file.name) + '"><svg class="orb-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M6 18L18 6"/></svg></button></div>'
  ).join('') || '<p>还没有最近打开的项目</p>'
  for (const b of list.querySelectorAll('[data-recent]')) b.onclick = guarded(() => switchFile('project',recent[b.dataset.recent].path))
  for (const b of list.querySelectorAll('[data-forget]')) b.onclick = guarded(async () => {
    const index = Number(b.dataset.forget)
    b.disabled = true
    try { await desktop.forgetRecent(recent[index].path) }
    finally { b.disabled = false }
    if (!list.isConnected || list.hidden) return
    ++recentRequest
    b.closest('.recent-row').remove()
    await refreshRecent()
    if (!list.isConnected || list.hidden) return
    const items = list.querySelectorAll('[data-recent]')
    ;(items[Math.min(index,items.length-1)] || $('#showRecent')).focus()
    notify('已从最近打开中移除，项目文件已保留。')
  })
}
function showProjects(el) {
  el.replaceChildren($('#projectShelf').content.cloneNode(true))
  icons(el)
  if (activeProject) {
    $('#resume').hidden = false
    $('#resume b').textContent = '继续编辑 · ' + project.name
    $('#resume small').textContent = project.steps.length + ' 个步骤 · ' + project.records.length + ' 条记录 · ' + (path || '未保存')
    click('#resume',() => navigate('work'))
  }
  click('#new',() => projectDetails(true))
  click('#startOpen',() => switchFile('project'))
  click('#startImport',() => switchFile('structure'))
  click('#showRecent',async () => {
    const list = $('#recent')
    list.hidden = !list.hidden
    $('#showRecent').setAttribute('aria-expanded',String(!list.hidden))
    if (list.hidden) list.replaceChildren()
    else {
      await refreshRecent()
      if (list.isConnected && !list.hidden) list.scrollIntoView({block:'nearest'})
    }
  })
}
function other(restoredRecordId) {
  const el = $('#other')
  const camera = view?.getCamera(), cameraStepId = project.activeId
  const onCamera = next => { if (next && cameraStepId === project.activeId) view.setCamera(next) }
  if (page === 'research') {
    const checked = checkSteps(project.records.map(r=>r.id===researchRecord?.id ? researchRecord : r),project.steps)
    const record = checked.find(item=>item.id===researchRecord?.id)
    research.show(el,{island,project:{...project,records:checked},camera,onCamera,exportImage:source=>openFigure(source,notify),
      step:step(),notify,record,goResults:()=>navigate('results')})
    researchRecord=null
  } else if (page === 'results') {
    const source = project
    renderResults(el,project,{island,camera,onCamera,cameraStepId,restoredRecordId,onChange:next => {
      if (source !== project || page !== 'results') {notify('项目已切换，请重新操作。');return false}
      reviewing = false
      apply(next)
      if(source.records.length>next.records.length) {
        const record=source.records.find(item=>!next.records.some(r=>r.id===item.id))
        removalNotice('minus',record?.source || '分析结果')
      }
    },
      onDraft:dirty => { reviewing = dirty; status() },
      onGeometry:appendGeometry,
      onResearch:record=>{researchRecord=record;navigate('research')},
      openLogs:({folder}={}) => desktop.openFiles(folder?'logFolder':'log',true),
      exportText:desktop.saveText,checkSources:desktop.checkSources})
  } else if (page === 'projects') {
    showProjects(el)
  } else {
    jobs.show(el)
  }
}
let saving = false
const projectStem = dest => dest.split(/[\\/]/).pop().replace(/\.orbp$/i,'')
function checkDraft() {
  if (!panels.checkPending($('#panel'),notify)) return false
  if (reviewing) notify('有未提交的复核编辑，请先保存关联或重置复核编辑。')
  return !reviewing
}
async function save(asNew = false) {
  if (!activeProject || saving || !checkDraft()) return false
  const shell = $('#shell'), wasInert = shell.inert
  saving = true
  const kind=asNew || mustSaveAs(originalVersion)?'saveAs':'save'
  const receipt=kind==='saveAs'?'save-copy':'save-original'
  let written=false
  try {
    // Commit pending field edits before taking the snapshot, also on Ctrl+S.
    if (document.activeElement?.matches('input,textarea,[contenteditable=true]')) document.activeElement.blur()
    if (!checkDraft()) return false
    shell.inert = true
    let current = validateProject(project)
    current.records.forEach(validateRecord)
    const legacy = mustSaveAs(originalVersion)
    if (legacy && await modal('另存 1.1 副本','<p>原项目仍可在旧版中打开。请为 1.1 的视角、配色和锁定设置选择一个新文件。</p>',buttons('另存副本')) !== 'ok') return false
    const choose = !path || legacy || asNew
    // Only a new copy of an existing file forks its calculation history.
    // Cancelled pickers leave both the live ID and its undo history intact.
    const fork = asNew && path && !legacy
    if (fork) {
      current = {...current,projectId:crypto.randomUUID()}
      delete current.legacyProjectName
    }
    const suffix = legacy ? ' - 1.1' : asNew && path ? ' - 副本' : ''
    const filename = current.name.replace(/[\\/:*?"<>|\x00-\x1f]/g,'_').slice(0,100) + suffix + '.orbp'
    const native = desktop.jobApi.native
    if (!choose && native) island.push({kind,state:'pending',key:receipt,text:'正在保存'})
    const result = await desktop.saveText(filename, JSON.stringify(current,null,2),choose ? null : path,choose)
    if (!result) {if(!choose) island.forget(receipt);return false}
    if (!native) {
      // A download request cannot confirm a write or authorize leaving the project.
      island.push({kind:'export',key:receipt,text:'已发起下载',detail:'请在浏览器中确认下载结果。确认文件可用后，如需离开，请选择「不保存」。'})
      return false
    }
    written=true
    const dest = typeof result === 'string' ? result : result.path
    const title = choose ? result.name || projectStem(dest) : current.name
    if (fork) {
      // The new document starts with its own clean history. Undo must not
      // restore the original project's identity or any old file association.
      back.length = forward.length = 0
      revision++
      island.clear()
      research.reset()
      researchRecord=null
    } else if (choose) {
      for (const stack of [back,forward]) {
        stack.forEach((entry,i) => { stack[i] = {...entry,name:title} })
      }
    }
    saved = title === current.name ? current : {...current,name:title}
    if (choose) project = saved
    originalVersion = 3
    path = dest
    if (choose && (page !== 'research' || fork)) render()
    else status()
    const detail=(asNew || legacy ? '已另存并切换至 ' : '已保存 · ') + dest.split(/[\\/]/).pop()
    island.push({kind,key:receipt,state:'success',text:kind==='saveAs'?'另存成功':'保存成功',detail,
      valid:()=>!different() && !reviewing && !panels.hasPending($('#panel'))})
    if(result.warning) island.push({kind:'notice',key:'recent',state:'failure',text:'列表未更新',detail:'文件已保存。最近项目未更新 · '+result.warning})
    else island.forget('recent')
    return !different()
  } catch(error) {
    if(written) throw error
    const original=project.projectId
    island.push({kind,key:receipt,state:'failure',text:kind==='saveAs'?'另存失败':'保存失败',
      detail:String(error.message||error),action:'重试',valid:()=>project.projectId===original,
      run:()=>{if(!switching && project.projectId===original) return save(asNew)}})
    return false
  } finally { saving = false; shell.inert = wasInert }
}
async function canLeave() {
  if (document.querySelector("dialog[open]") || saving || !checkDraft()) return false
  if (!different()) return true
  const choice = await modal('保存对项目的修改？','<p>「' + esc(project.name) + '」有未保存的修改。按 Esc 取消。</p>',
    '<button value="discard" class="outline">不保存</button><button class="primary" value="save" autofocus>保存</button>')
  return choice === 'save' ? await save() : choice === 'discard'
}
window.requestClose = guarded(() => !switching && canLeave())
window.addEventListener('orbnest-close-error',e=>notify(e.detail))
async function switchFile(type,recentPath) {
  if (switching || saving || dialog.open || !checkDraft()) return
  switching = true
  $('#shell').inert = true
  try {
    if (type === 'project') await openProject(recentPath)
    else await importStructure()
  } catch (error) {
    island.push({kind:'import',key:'import:'+type,state:'failure',text:type==='project'?'打开失败':'导入失败',
      detail:String(error.message || error),action:'重选',run:()=>switchFile(type)})
  } finally { switching = false; $('#shell').inert = false }
}
function replaceProject(next, dest = null, clean = false) {
  const version = clean ? next.version : 3
  next = workspaceProject(next)
  if (!next.projectId) next = {...next,projectId:crypto.randomUUID()}
  const parents = new Map(next.steps.map(s=>[s.id,s.mol]))
  next = {...next,steps:next.steps.map(s=>{
    const name=displayStepName(s,parents.get(s.originId))
    return name===s.name ? s : {...s,name}
  })}
  revision++
  island.clear()
  originalVersion = version
  research.reset()
  researchRecord=null
  project = next
  path = dest
  saved = clean ? next : null
  back.length = forward.length = 0
  resetSelection()
  sideTab('params')
  setTool('navigate')
  navigate('work')
}
async function projectDetails(create) {
  const choice = await modal(create ? '新建项目' : '项目与研究目标',
    '<label>项目名称<input required maxlength="120" id="projectName" value="' + (create ? '' : esc(project.name)) +
    '" autofocus></label><label>研究目标<textarea rows="4" id="goal" placeholder="选填，将用于生成提问">' +
    (create ? '' : esc(project.goal)) + '</textarea></label>',buttons(create?'新建':'确定'))
  if (choice !== 'ok') return
  const name = $('#projectName').value.trim(), goal = $('#goal').value.trim()
  if (!name) return notify('请填写项目名称')
  if (create) {
    if (!await canLeave()) return
    replaceProject({...createProject(name,{atoms:[],bonds:[]}),goal})
    navigate('build')
    setTool('draw')
  } else if (name !== project.name || goal !== project.goal) apply({...project,name,goal})
}
async function openProject(recentPath) {
  const file = recentPath ? await desktop.openRecent(recentPath) : (await desktop.openFiles('project'))[0]
  if (!file) return
  let next
  try {
    next = validateProject(JSON.parse(file.text))
    if (!next.name.trim() || next.name==='未命名项目') next.name=projectStem(file.path)
    if (!next.projectId || mustSaveAs(next.version)) {
      // Each read-only v1/v2 import is the start of its own upgraded copy.
      next.projectId = mustSaveAs(next.version) ? crypto.randomUUID() : await desktop.legacyProjectId(file.path,next.steps[0].id)
      next.legacyProjectName = next.name
    }
    validateProject(next)
    next.records.forEach(validateRecord)
    next.records = await desktop.checkSources(next.records)
    next.records.forEach(validateRecord)
  } catch (error) { throw new Error('无法打开此项目，已保留当前工作 · ' + (error.message || error)) }
  const unsaved = different()
  if (!await canLeave()) return
  // The file chooser read the old bytes before the user elected to save.
  if (unsaved && !different() && path === file.path) {
    island.forget('import:project')
    return
  }
  await desktop.acceptProject(file)
  const missing=next.records.filter(r=>!r.available)
  if (desktop.jobApi.native && missing.length && missing.length<=256) {
    const choice=await modal('核对项目原始日志',
      '<p>有 '+missing.length+' 份日志尚未核对。请选择存放原始日志的目录。只关联路径与内容都吻合的文件，原件不会改变。</p><p>项目记录示例</p><p style="overflow-wrap:anywhere;user-select:text">'+esc(missing[0].source)+'</p>',
      '<button value="">稍后核对</button><button value="match" class="primary">选择日志目录</button>')
    if (choice==='match') {
      try { next.records=await desktop.matchLogs(next.records) }
      catch(e) {await modal('未能核对日志','<p>'+esc(e.message||e)+'</p>')}
    }
  }
  replaceProject(next,file.path,true)
  if(next.records.some(r=>!r.available)) island.push({kind:'import',text:'日志待核',detail:'部分日志缺失或已变更，请在结果分析中重新定位'})
  else island.push({kind:'import',state:'success',text:'已打开项目',detail:file.name})
}
function fromStructure(file) {
  const name = file.name.replace(/\.[^.]*$/,'')
  const gjf = /\.(gjf|com)$/i.test(file.name) ? parseGjf(file.text) : null
  const mol = gjf ? gjf.mol || {atoms:[],bonds:[]} : /\.xyz$/i.test(file.name) ? readXyz(file.text) : readSdf(file.text)
  mol.source = file.name
  const next = createProject(name,mol)
  if (gjf) {
    const settings = Object.fromEntries(Object.keys(defaults).map(k => {
      const v = gjf.settings[k]
      return [k,typeof v === 'string' || Number.isSafeInteger(v) ? v : null]
    }))
    Object.assign(next.steps[0],{settings,raw:file.text,rawEdited:true,autoResources:false})
  }
  return validateProject(next)
}
async function importStructure() {
  const [file] = await desktop.openFiles('structure')
  if (!file) return
  const next = fromStructure(file)
  const {name} = next
  const s = step(), imported = next.steps[0]
  const {mol} = imported
  const gjf = imported.rawEdited ? parseGjf(imported.raw) : null
  const empty = !s.mol.atoms.length && !s.raw && !s.rawEdited && !s.originId
  if (!activeProject) {
    replaceProject(next)
  } else if (empty) {
    const patch = {mol,raw:imported.raw,rawEdited:!!gjf,settings:gjf ? imported.settings : s.settings,
      autoResources:gjf ? false : s.autoResources === true}
    edit('update',{patch})
    setTool('navigate')
    navigate('work')
  } else {
    const action = await modal('导入结构','<p>将「' + esc(file.name) + '」作为独立母体添加到当前项目，或另建一个项目。</p>',
      '<button value="">取消</button><button class="outline" value="new">另建项目</button><button id="appendStructure" class="primary" value="add">添加到当前项目</button>')
    if (action === 'new') {
      if (!await canLeave()) return
      replaceProject(next)
    } else if (action === 'add') {
      imported.name = name
      apply({...project,steps:[...project.steps,imported],activeId:imported.id})
      setTool('navigate')
      navigate('work')
    } else return
  }
  island.push({kind:'import',key:'import:structure',state:gjf?.issues.length?'info':'success',
    text:gjf?.issues.length?'输入待核对':'已导入结构',detail:gjf?.issues.length?gjf.issues.join(' · '):file.name})
}
function appendGeometry(record,options) {
  if (!checkDraft()) return
  const copy=geometryFromLog(project,record,options)
  remember(validateProject({...project,steps:[...project.steps,copy],activeId:copy.id}))
  resetSelection()
  setTool('navigate')
  navigate('work')
  sideTab('params')
  const origin=copy.geometrySource
  notify((origin.optimized?'已取优化末态':'未收敛，仅作为恢复起点')+' · 日志第 '+origin.line+
    ' 行。'+(origin.retained?'沿用可识别的优化参数，请核对键级和资源。':'请设置方法和基组，核对任务与键级。'))
}

function showEngine(env) {
  machineCapacity=env.capacity
  engineState = env.available ? 'Gaussian 16 · 本机可用' : '需选择 g16.exe'
  status()
}
function connectJobs(){
  jobs = bindJobs({
    getProject:() => project,getPath:() => path,api:desktop.jobApi,notify,
    onEnvironment:showEngine,
    showJobs:() => {
      if (switching || saving || document.querySelector('dialog[open]') || !checkDraft()) return false
      navigate('jobs')
      return true
    },
    draftFromSource:file => fromStructure(file).steps[0],
    onBranch:drafts => {
      if (!drafts.length) throw new Error('没有可恢复的步骤')
      apply(validateProject({...project,steps:[...project.steps,...drafts],activeId:drafts[0].id}))
      setTool('navigate')
      navigate('work')
      sideTab('params')
      notify('已复制 '+drafts.length+' 个步骤，请核对依赖和检查点后手动提交。')
    },
    onRecover:async (file,job) => {
      const before=project
      const r=await readResult(file.text,file.path)
      const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(file.text))
      r.digest=Array.from(new Uint8Array(bytes),byte=>byte.toString(16).padStart(2,'0')).join('')
      r.label=job.name
      const preview=geometryFromLog(before,r,{recoveryOnly:true})
      if(before!==project || page!=='jobs') return
      const result=await modal('从最后一组完整坐标重做',
        '<p>'+esc(job.name)+' · '+preview.mol.atoms.length+' 个原子 · 日志第 '+preview.geometrySource.line+
        ' 行</p><p>上次作业未成功。这组坐标只用于创建独立草稿，可能尚未收敛。不会读取失败检查点或自动提交。</p>',
        buttons('创建恢复草稿'))
      if(result==='ok' && project===before && page==='jobs') appendGeometry(r,{recoveryOnly:true})
    },
    onLog:async (file,job) => {
      const before = project
      const records = await importLogs(before.records,[file])
      if (before !== project) throw new Error('当前项目已变化，请重新导入')
      apply({...project,records})
      navigate('results')
      island.push({kind:'import',state:'success',text:'已导入日志',detail:'已导入 '+job.name+' 的日志，请核对步骤与比较角色。'})
    },
    onDraft:async (file,job) => {
      const draft = fromStructure(file).steps[0]
      draft.name = job.name + ' · 新草稿'
      apply({...project,steps:[...project.steps,draft],activeId:draft.id})
      setTool('navigate')
      navigate('work')
      sideTab('params')
      notify('已从原始输入创建独立草稿，提交前请重新核对检查点。')
    }
  })
}
function refreshView(){
  if (!view || $('#work').hidden) return
  requestAnimationFrame(() => {
    if ($('#work').hidden) return
    view.refresh()
    selection?.refresh()
  })
}
async function checkedSnapshot() {
  const source=project, origin=page
  const records=await desktop.checkSources(source.records)
  if (source!==project || origin!==page) throw Error('项目或页面已切换，请重新操作。')
  return {...source,records:checkSteps(records,source.steps)}
}
async function question(entire) {
  const text = panels.buildQuestion(await checkedSnapshot(),entire)
  const result = modal(entire ? '生成提问 · 全部流程' : '生成提问 · 当前步骤',
    '<p>根据本地草稿整理，可编辑后复制。内容不会自动发送。</p><label><textarea aria-label="提问内容" rows="15">' +
      esc(text) + '</textarea></label>','<button value="">关闭</button><button type="button" class="primary" id="copyQuestion">复制提问</button>')
  click('#copyQuestion',async () => {
    const area = $('#dialog textarea')
    try { await navigator.clipboard.writeText(area.value) }
    catch {
      area.select()
      if (!document.execCommand('copy')) { $('#copyQuestion').textContent = '请按 Ctrl+C'; return }
    }
    $('#copyQuestion').textContent = '已复制'
  })
  return result
}
function bind() {
  icons()
  bindChrome({notify})
  function guardParameters(e) {
    if (e.target.closest('#island,#panel,#traffic,dialog,button[data-tab=params]') || !panels.hasPending($('#panel'))) return
    if (e.type==='pointerdown' && !e.target.closest('#stage')) return
    if (e.type==='click' && !e.target.closest('button,select,input,[data-step-id]')) return
    e.preventDefault()
    e.stopImmediatePropagation()
    panels.checkPending($('#panel'),notify)
  }
  document.addEventListener('pointerdown',guardParameters,true)
  document.addEventListener('click',guardParameters,true)
  document.addEventListener('click',e => {
    if (e.target.closest('#nav button,#name,#open,#save,#saveAs,#undo,#redo,#ask,#askAll') && !checkDraft()) {
      e.preventDefault()
      e.stopImmediatePropagation()
    }
  },true)
  for (const b of all('[data-page]')) b.onclick = guarded(() => navigate(b.dataset.page))
  for (const b of all('button[data-tab]')) b.onclick = () => sideTab(b.dataset.tab)
  for (const b of all('[data-tool]')) b.onclick = guarded(() => setTool(b.dataset.tool))
  selection = bindSelection($('#viewer'),{
    getProjection:() => view.projectAtoms(), getMol:() => step().mol, pick:(x,y)=>view.pick(x,y),
    onSelection:()=>drawSites(true),
    onDelete:guarded(ids => runEdit({type:'delete',ids})), notify
  })
  view.subscribe(selection.refresh)
  periodic = bindPeriodic($('#element'),{onPick:pickElement})
  builder = bindBuilder($('#builder'),{
    apply:runEdit,select:selectAtoms,tool:setTool,element:() => periodic.open(symbol => {
      view.setElement(symbol)
      element = symbol
      drawBuilder()
    }),
    undo:() => travel(back,forward),redo:() => travel(forward,back),
    copyGeometry,exportFile:exportStructure,notify
  })
  click('#camera',() => { view.reset(); refreshView() })
  click('#erase',() => runEdit({type:'delete',ids:selection.get()}))
  click('#name',() => projectDetails(false))
  click('#open',() => switchFile('project'))
  click('#save',() => save())
  click('#saveAs',() => save(true))
  click('#importBtn',() => switchFile('structure'))
  click('#add',() => edit('add'))
  click('#copy',() => edit('copy'))
  click('#batchSteps',() => {
    const before = project
    return openBatch({project,notify,apply:next => {
      if (before !== project) throw new Error('项目已变更，请重新预览批量修改。')
      apply(validateProject(next))
    }})
  })
  click('#undo',() => travel(back,forward))
  click('#redo',() => travel(forward,back))
  click('#askMore',() => { $('#askMenu').hidden = !$('#askMenu').hidden })
  document.addEventListener('click',e => { if (!e.target.closest('#askMore')) $('#askMenu').hidden = true })
  click('#ask',() => question(false))
  click('#askAll',() => question(true))
  click('#checkOne',() => jobs.check(false))
  click('#checkFlow',() => jobs.check(true))
  click('#prefs',async () => {
    const choice = await modal('偏好设置','<h3>工作台分栏</h3><p>拖动分隔线调整栏宽，双击单独复位。布局仅保存在这台电脑上。</p>' +
      widthPreferences() + '<div class="block"><b>' + esc($('#engine').textContent) + '</b><p>' + esc($('#engine').title) +
      '</p></div><p>OrbNest · 1.1.0</p>','<button formnovalidate value="">关闭</button><button formnovalidate value="ok">重置全部栏宽</button><button formnovalidate class="primary" value="engine">Gaussian 16 设置</button>')
    if (choice === 'engine') await jobs.settings()
    if (choice === 'ok') resetWidths()
  })
  window.addEventListener('focus',guarded(refreshRecent))
  window.addEventListener('focus',refreshView)
  if (window.__TAURI__) {
    document.addEventListener('contextmenu',e => {
      if (!e.target.closest('input,textarea,[contenteditable=true]')) e.preventDefault()
    })
  }
  window.addEventListener('keydown',e => {
    const key = e.key.toLowerCase()
    if (key === 'f5' || (e.ctrlKey && key === 'r')) {
      e.preventDefault()
      return
    }
    if (document.querySelector("dialog[open]") || switching || saving) return
    if (key === 'escape') $('#askMenu').hidden = true
    if (!e.ctrlKey) return
    if (key === 'n' && !e.altKey && !e.shiftKey) {
      e.preventDefault()
      if (!saving && checkDraft()) guarded(() => projectDetails(true))()
      return
    }
    const input = e.target.closest('input:not([type=range]),textarea,[contenteditable=true]')
    let button
    if (key === 's') button = e.shiftKey ? '#saveAs' : '#save'
    if (key === 'o') button = '#open'
    if (!input && ['z','y'].includes(key)) button = e.shiftKey || key === 'y' ? '#redo' : '#undo'
    if (!button) return
    e.preventDefault()
    e.stopPropagation()
    $(button).click()
  },true)
}
async function namedView(save) {
  const views = project.studio.views
  if (save) {
    const result = await modal('保存当前视角','<label>视角名称<input id="viewName" maxlength="60" autofocus required value="视角 '+(views.length+1)+'"></label>',buttons('保存视角'))
    if (result !== 'ok') return
    const name = $('#viewName').value.trim()
    if (!name) throw new Error('请填写视角名称')
    if (views.some(item=>item.name===name)) throw new Error('已有同名视角，请换一个名称。')
    remember(studioPatch(project,{views:[...views,{name,camera:view.getCamera()}]}))
    return notify('已添加视角「'+name+'」，保存项目即可保留。')
  }
  if (!views.length) return notify('请先保存一个视角。')
  const result = await modal('项目视角','<label>视角<select id="savedView">'+views.map(({name},i)=>'<option value="'+i+'">'+esc(name)+'</option>').join('')+'</select></label>',
    '<button value="">取消</button><button value="remove">移除</button><button value="ok" class="primary">恢复视角</button>')
  const i = Number($('#savedView').value)
  if (result === 'ok') view.setCamera({roll:0,...views[i].camera})
  if (result === 'remove') remember(studioPatch(project,{views:views.filter((_,j)=>j!==i)}))
}
function bindStudio() {
  const context = {
    view,getStep:step,getSelection:()=>selection.get(),getTool:()=>tool,setTool,
    getOriginMol:()=>originMol(step()),
    setSelection:ids=>{selection.set(ids);drawSites()},getLocks,runEdit,notify,
    readOnly:()=>readOnlyGeometry(),
    setLocks(ids) {
      remember(studioPatch(project,{locks:{[step().id]:ids}}))
      drawSites()
    },
    setDisplay(patch) {
      const next = studioPatch(project,{display:patch})
      view.setDisplay(next.studio.display)
      remember(next)
      drawBuilder()
    },
    action(name) {
      switch (name) {
        case 'check': return openChecks(step(),selectAtoms,notify,originMol(step()))
        case 'handles': return setTool(tool==='handles'?'select':'handles')
        case 'replace': return periodic.open(pickElement)
        case 'delete': return runEdit({type:'delete',ids:selection.get()})
        case 'export': return openFigure(view,notify)
        case 'compare': return checkedSnapshot().then(snapshot=>openOverlay({project:snapshot,step:step(),notify,camera:view.getCamera()}))
        case 'saveView': return namedView(true)
        case 'restoreView': return namedView(false)
        case 'pivotSelection': return view.setPivot(selection.get())
        case 'pivotMolecule': return view.setPivot([])
        default: throw new Error('无法识别此操作')
      }
    }
  }
  handles = mountHandles($('#viewer'),context)
  studio = mountStudio($('#viewer'),context)
}
async function checkGridWorker() {
  const {prepareGrid,isosurface} = await import('./grid-mesh.mjs')
  const grid = prepareGrid({kind:'cube',name:'sample.cub',origin:[-4,-4,-4],dims:[9,9,9],
    axes:[[1,0,0],[0,1,0],[0,0,1]],atoms:[{atomicNumber:1,x:0,y:0,z:0}],
    values:Array.from({length:729},(_,i)=>i%9-4)})
  const worker = new Worker(new URL('./grid-worker.mjs',import.meta.url),{type:'module'})
  let timer
  try {
    const levels = [1,-1]
    const meshes = await new Promise((resolve,reject)=>{
      timer = setTimeout(()=>reject(new Error('网格线程未返回结果')),8000)
      worker.onerror = e=>reject(new Error(e.message || '网格线程加载失败'))
      worker.onmessage = ({data})=>{
        if (data.error) reject(new Error(data.error))
        if (data.meshes) resolve(data.meshes)
      }
      worker.postMessage({grid,levels})
    })
    for (const [i,level] of levels.entries()) {
      const expected = isosurface(grid,level)
      for (const key of ['vertices','triangles']) {
        const values = meshes[i][key]
        if (!values.length || values.length!==expected[key].length ||
            values.some((value,j)=>value!==expected[key][j])) throw new Error('网格线程与主线程结果不一致')
      }
    }
    return meshes.map(mesh=>mesh.triangles.length/3)
  } finally { clearTimeout(timer); worker.terminate() }
}
async function selfTest() {
  const engine = $('#engine').textContent
  if (activeProject || page !== 'projects' || !$('#recent')?.hidden || step().mol.atoms.length) {
    throw new Error('启动时应仅显示项目入口')
  }
  let glycol = editMolecule({atoms:[],bonds:[]},{type:'fragment',fragment:'ethyl',ids:[]})
  for (const carbon of glycol.atoms.filter(a => a.element === 'C')) {
    glycol = editMolecule(glycol,{type:'fragment',fragment:'hydroxyl',ids:[carbon.id]})
  }
  replaceProject(createProject('乙二醇',glycol))
  const parent = view.getMolecule()
  if (parent.atoms.length !== 10 || findSites(parent).length !== 2) throw new Error('初始结构错误')
  $('#allSites').click()
  $('#branch').click()
  $('#confirmBranch').click()
  await new Promise(r => setTimeout(r,220))
  const text = JSON.stringify(project)
  const opened = await window.__TAURI__.core.invoke('test_project_roundtrip',{text})
  if (opened !== text) throw new Error('本机项目存取不一致')
  const restored = validateProject(JSON.parse(opened))
  const counts = restored.steps.map(s => s.mol.atoms.length)
  if (counts.join() !== '10,9,9' || view.getMolecule().atoms.length !== 9) throw new Error('分支错误')
  for (const s of restored.steps) {
    panels.getInput(s)
    panels.getStableInput(s)
  }
  $('#undo').click()
  if (step().mol.atoms.length !== 10) throw new Error('撤销未还原母体')
  $('#redo').click()
  navigate('results')
  if (!$('.results-page')) throw new Error('无法查看结果')
  await new Promise(r => setTimeout(r,100))
  navigate('build')
  await new Promise(r => setTimeout(r,350))
  const projected = view.projectAtoms().length
  if (projected !== 9) throw new Error('切换后画布投影异常 · ' + projected)
  const pixels = canvas => {
    const {width,height} = canvas
    const {data} = canvas.getContext('2d').getImageData(0,0,width,height)
    let oxygen = 0
    for (let i=0;i<data.length;i+=4) if (data[i]>Math.max(data[i+1],data[i+2])+75 && data[i+3]) oxygen++
    if (oxygen < 50) throw new Error('未找到氧原子像素 · '+view.backend())
    return oxygen
  }
  const canvas = $('#viewer canvas')
  const backend = view.backend(), oxygen = pixels(canvas)
  const output = document.createElement('canvas')
  output.width=1024
  output.height=768
  view.renderTo(output,{background:'transparent'})
  const exported = pixels(output)
  const png = await new Promise(resolve=>output.toBlob(resolve,'image/png'))
  if (!png?.size || output.getContext('2d').getImageData(0,0,1,1).data[3]) throw new Error('透明 PNG 自测失败')
  const gl = view.getGLCanvas()?.getContext('webgl2')
  const debug = gl?.getExtension('WEBGL_debug_renderer_info')
  const renderer = gl?.getParameter(debug?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER)
  const loss = gl?.getExtension('WEBGL_lose_context')
  let fallback = false, restoredWebGL = false
  if (backend === 'webgl2' && loss) {
    const ids = [step().mol.atoms[0].id]
    selectAtoms(ids)
    const sameState = () => JSON.stringify([project,view.getCamera(),selection.get(),back.length])
    const snapshot = sameState()
    const waitFor = async target => {
      for (let attempt=0;attempt<100 && view.backend()!==target;attempt++) await new Promise(r=>setTimeout(r,40))
      return view.backend()===target && sameState()===snapshot && pixels(canvas)>0
    }
    loss.loseContext()
    fallback = await waitFor('software')
    if (!fallback) throw new Error('WebGL 中断后未能保留工作台状态')
    loss.restoreContext()
    restoredWebGL = await waitFor('webgl2')
    if (!restoredWebGL) throw new Error('WebGL 恢复后未能保留工作台状态')
  }
  const localJobs = await desktop.jobApi.list()
  if (localJobs.length) throw new Error('测试任务目录未隔离')
  const gridTriangles = await checkGridWorker()
  navigate('work')
  const errors = window.__ORBNEST_ERRORS__
  await desktop.finishSelfTest({ok:!errors.length && engine.includes('本地三维'),engine,counts,errors,orbpRoundTrip:true,
    backend,renderer,oxygen,exported,pngBytes:png.size,fallback,restoredWebGL,gridTriangles,
    width:innerWidth,height:innerHeight,projected,sites:findSites(parent)})
}
async function start() {
  $('#shell').inert = true
  icons()
  let moveGroup=0, movedId, movedAt
  stepOrder=bindStepOrder($('#stepList'),{
    getProject:()=>project,canEdit:()=>!saving && !switching && !dialog.open && checkDraft(),
    notify,select:choose,confirm:html=>modal('确认结构来源变更',html,buttons('确认移动','confirmMove')).then(v=>v==='ok'),
    commit(next,{kind,position,distance}) {
      const name=next.steps.find(item=>item.id===next.activeId).name
      if(movedId!==next.activeId || movedAt!==revision) moveGroup++
      apply(next)
      movedId=next.activeId
      movedAt=revision
      island.push({kind,state:'success',key:'sort:'+moveGroup,count:distance,position,detail:'「'+name+'」移至第 '+position+' 位'})
    }
  })
  sideTab('params')
  navigate('projects')
  const engine = $('#engine')
  function describeBackend(backend) {
    engine.textContent = '本地三维 · '+(backend === 'webgl2' ? 'WebGL 2' : '软件渲染')
    engine.title = backend === 'webgl2' ? '使用 WebGL 2，实际加速方式由系统决定' : '使用内置软件渲染器，可继续编辑和导出'
  }
  view = await mountBasic($('#viewer'),{externalSelection:true,onChange:changeMol,onError:notify,
    onBackend:describeBackend,forceSoftware:workbenchTest && query.has('software')})
  describeBackend(view.backend())
  connectJobs()
  bind()
  bindStudio()
  setTool('navigate')
  render()
  $('#shell').inert = false
  if (desktop.jobApi.native) desktop.jobApi.status().then(env => {
    // Do not overwrite a newer executable selection with a late startup response.
    if (engineState === '本机 G16') showEngine(env)
  }).catch(e=>notify(e.message))
  if (workbenchTest) window.__workbenchTest = {
    view,getProject:()=>project,getStep:step,navigate,setTool,selectAtoms,getSelection:()=>selection.get(),
    openPreset(id) {
      const item = catalog.find(item=>item.id===id || item.label===id || item.name===id)
      if (!item) throw new Error('找不到预设')
      const mol = editMolecule({atoms:[],bonds:[]},{type:'fragment',fragment:item.id,ids:[]})
      const next = createProject(item.label || item.name || id,mol)
      Object.assign(next.steps[0].settings,electronicState(item,false,next.steps[0].settings))
      replaceProject(next)
    }
  }
  document.body.dataset.ready = 'yes'
  if (window.__ORBNEST_SELF_TEST__) await selfTest()
}
start().catch(error => {
  console.error(error)
  notify('启动失败 · ' + error.message)
  if (window.__ORBNEST_SELF_TEST__) desktop.finishSelfTest({ok:false,error:String(error),errors:window.__ORBNEST_ERRORS__})
})
