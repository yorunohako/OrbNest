import * as panels from './panels.mjs'
import { projectStepIssues } from './flow.mjs'
import { parseGjf } from './gjf.mjs'
import { icon } from './icons.mjs'
import { requested, describe, available, planResources } from './resources.mjs'
import { island } from './island.mjs'
import { createJobFeedback } from './job-feedback.mjs'

const escape = value => String(value ?? '').replace(/[&<>"']/g, c =>
  ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c])
const stamp = ms => new Date(ms).toLocaleString('zh-CN', { hour12:false })
const message = error => error?.message || String(error)
const states = { queued:'等待中', running:'运行中', succeeded:'已完成', failed:'失败',
  cancelled:'已取消', blocked:'依赖受阻', interrupted:'已中断' }
const active = job => ['queued', 'running'].includes(job.status)
const stoppedJob = job => ['failed','cancelled','interrupted'].includes(job.status)
const removable = job => job.pid == null && (stoppedJob(job) || job.status === 'succeeded' || job.status === 'blocked')
const parents = job => [job.after,job.seed,job.restartFrom].filter(Boolean)

// 正在使用的作业会保留其整条上游链。全选不应把这些记录带进确认窗口。
export function removalChoices(jobs) {
  const index = new Map(jobs.map(job=>[job.id,job]))
  const protectedIds = new Set(jobs.filter(job=>!removable(job)).map(job=>job.id))
  for (const id of protectedIds) {
    for (const parent of parents(index.get(id))) if (index.has(parent)) protectedIds.add(parent)
  }
  return new Set([...index.keys()].filter(id=>!protectedIds.has(id)))
}

const status = job => job.cancelRequested && active(job) ? '取消中' : states[job.status] || '未知状态'
const preview = '浏览器仅供预览，不会提交计算。请在 OrbNest 桌面版运行。'

export function jobExplanation(job, jobs) {
  if (job.status === 'blocked') return '受阻原因 · ' + (job.message || '上游未通过核验，请核对任务及检查点来源。')
  if (job.status !== 'queued' || job.cancelRequested) return job.message || ''
  const waiting = []
  for (const id of new Set([job.after, job.seed].filter(Boolean))) {
    const source = jobs.find(other => other.id === id)
    if (!source || !active(source)) continue
    waiting.push('等待「' + source.name + '」' + (id === job.seed ? '完成并核验检查点' : '正常结束'))
  }
  if (waiting.length && !job.seed) waiting.push('使用本步输入')
  return '等待原因 · ' + (waiting.join('，') || job.message || '等待队列调度')
}

// 只有双方都没有项目 ID 的旧记录才沿用标题匹配。
function sameProject(a, b) {
  return a.projectId == null && b.projectId == null ? a.project === b.project : a.projectId === b.projectId
}

function legacySource(source, owner) {
  return source.projectId == null && owner.projectId != null && !!owner.legacyProjectName &&
    source.project === owner.legacyProjectName
}

function matchesStep(source, owner, step) {
  const expected = step.parentId || step.recovery?.seedStepId
  if (legacySource(source, owner)) return source.stepId === (expected || step.id)
  return !expected || source.stepId === expected
}

// 队列里的 after 只控制顺序。seed 才会让执行端复制文件，必须单独声明其来源身份。
function checkpointIssue(source, owner, step) {
  if (!source || source.status !== 'succeeded' || !source.stepId ||
      !sameProject(source,owner) && !legacySource(source,owner))
    return '检查点来源已失效，请重新核对。'
  if (!matchesStep(source,owner,step)) return '检查点来自其他分支，请选择指定的来源步骤。'
  return source.checkpointIssue || (source.checkpointReady === true ? '' : '缺少有效的检查点核验记录。')
}

export function planRelation({step, parent, seedParent, wait, reads, seed, history, ...owner}) {
  const after = wait && parent ? parent.key : null
  if (!reads) return {after, seed:null}
  if (!seed) throw Error('请选择检查点来源。')
  if (seed === seedParent?.key) {
    const expected = step.parentId || step.recovery?.seedStepId
    if (!expected || seedParent.step.id !== expected) throw Error('本批检查点来源与指定分支不符。')
    return {after, seed, seedStepId:expected}
  }
  if (history?.id !== seed) throw Error('检查点来源已失效，请重新核对。')
  const issue = checkpointIssue(history, owner, step)
  if (issue) throw Error(issue)
  const relation = {after, seed, seedStepId:history.stepId}
  if (legacySource(history,owner)) relation.legacyProjectName = owner.legacyProjectName
  return relation
}

// 只沿实际作业 ID 遍历已受阻的后代。同名的独立任务不跟随。
export function affectedBranch(jobs, id) {
  const source = jobs.find(job => job.id === id)
  const unavailable = source?.status === 'succeeded' && (source.checkpointReady === false || source.checkpointIssue)
  if (!source || (!stoppedJob(source) && source.status !== 'blocked' && !unavailable)) return []
  const children = new Map()
  for (const job of jobs) {
    if (job.status !== 'blocked' || !sameProject(job,source)) continue
    for (const name of new Set([job.after,job.seed].filter(Boolean))) {
      if (unavailable && name === id && job.seed !== id) continue
      if (!children.has(name)) children.set(name, [])
      children.get(name).push(job)
    }
  }
  const branch = [source], seen = new Set([id])
  for (const parent of branch) for (const child of children.get(parent.id) || []) {
    if (seen.has(child.id)) continue
    seen.add(child.id)
    branch.push(child)
  }
  return branch
}

export async function branchDrafts(branch, jobs, read, parse) {
  if (!branch.length || branch.length > 256) throw Error('一次可复制 1 至 256 个步骤。')
  const drafts = new Map()
  let size = 0
  for (const job of branch) {
    const file = await read(job.restartFrom || job.id)
    size += file.text.length
    if (size > 128 * 1024 ** 2) throw Error('原始输入合计超过 128 MB，请分支复制。')
    const draft = parse(file)
    draft.name = job.name + ' · 重做'
    drafts.set(job.id, draft)
  }
  // 恢复的是本次队列关系，不能据此推断原子身份、位点或覆盖已有步骤。
  const byId = new Map(jobs.map(job => [job.id, job]))
  for (const job of branch) {
    const draft = drafts.get(job.id)
    const seedId = drafts.get(job.seed)?.id ?? null
    draft.recovery = {jobId:job.id, afterId:drafts.get(job.after)?.id ?? null,
      seedId, seedStepId:seedId ?? byId.get(job.seed)?.stepId ?? null}
  }
  return [...drafts.values()]
}

export function restartDraft(job, jobs, data) {
  if (!stoppedJob(job) || job.restartable !== true || job.restartFrom)
    throw Error('无法核验常规 Opt 检查点，请从日志末态新建草稿。')
  if (jobs.some(other => other.restartFrom === job.id)) throw Error('该任务已提交重启，请查看新作业。')
  // 预览由桌面端生成并在提交和运行前重新核验，界面仅核对来源、方法和单段格式。
  const route = typeof data?.input === 'string' &&
    data.input.match(/^%nprocshared=\d+\r?\n%mem=[^\r\n]+\r?\n%chk=state\.chk\r?\n#p (\S+) Opt=Restart(?: [^\r\n]+)?\r?\n\r?\n$/i)
  if (data?.sourceId !== job.id || !route || route[1].toLowerCase() !== data.method?.toLowerCase() ||
      /\b(?:IRC|Freq|Stable)\b/i.test(data.input))
    throw Error('优化重启预览与来源不符，请重新核对或从日志末态新建草稿。')
  return {key:'opt-restart', project:job.project, projectId:job.projectId, stepId:job.stepId, name:job.name + ' · Opt 重启',
    input:data.input, after:null, seed:null, restartFrom:job.id}
}

function popup(title, content, actions, wide = false) {
  const dialog = document.createElement('dialog')
  dialog.className = 'jobs-dialog' + (wide ? ' jobs-wide' : '')
  dialog.setAttribute('aria-label', title)
  dialog.innerHTML = '<h2>' + escape(title) + '</h2><div class="jobs-content">' + content +
    '</div><p class="jobs-error" role="alert"></p><div class="jobs-foot">' + actions + '</div>'
  document.body.append(dialog)
  dialog.addEventListener('close', () => dialog.remove(), { once:true })
  dialog.querySelector('[data-close]').onclick = () => dialog.close()
  dialog.showModal()
  return dialog
}

// 只把核对过的原文传给桌面端。临时路径和检查点重定向由执行端统一处理。
function inspect(step, stable, cores) {
  const input = stable ? panels.getStableInput(step) : panels.getInput(step)
  const parsed = parseGjf(input)
  const { settings:s, geometrySource, mol, oldchk, chk } = parsed
  if (parsed.errors.length) throw Error(parsed.errors.join(' · '))
  if (/^\s*--link1--\s*$/im.test(input)) throw Error('请先将 Link1 拆成独立步骤。')
  const body = input.slice(input.search(/^[ \t]*#/m))
  if (/[^\x00-\x7f]/.test(body)) throw Error('计算关键词、标题与坐标须为 ASCII，请核对输入。')
  if (/^\s*%(?!nproc(?:shared)?\b|mem\b|(?:old)?chk\b)/im.test(input))
    throw Error('本机执行只支持核数、内存及检查点 Link 0 指令。')
  if (s.cores > cores) throw Error('申请 ' + s.cores + ' 核，超过本机可用的 ' + cores + ' 核。')
  const fromChk = ['AllCheck','Check'].includes(geometrySource)
  if (!fromChk && !parsed.validScan && !mol?.atoms.length) throw Error('无法核对几何来源，请检查输入。')
  const route = body.split(/\r?\n[ \t]*\r?\n/, 1)[0].trim()
  if (/\bRestart\b/i.test(route.replace(/!.*/g,'')))
    throw Error('迭代重启请在任务中心核验常规 Opt 原作业。其他任务请从末态或原始输入新建草稿。')
  // GJF 编辑器可保留外部选项，直接运行只接受执行端支持的内置 NBO 分析。
  if (/\bNBO[67]/i.test(route)) throw Error('本机任务仅支持 Gaussian 内置 NBO。')
  if (/\bNBORead\b/i.test(route) || body.includes('$')) {
    const card = body.slice(body.indexOf('$')).match(/^\$NBO[ \t]+([a-z0-9 \t]+?)[ \t]+\$END\s*$/i)
    const options = card?.[1].toUpperCase().split(/\s+/)
    if (!/\bNBORead\b/i.test(route) || !options || options.length !== new Set(options).size ||
        options.some(option => !['BNDIDX','DIPOLE','RESONANCE','3CBOND'].includes(option))) {
      throw Error('NBORead 仅支持单行 $NBO BNDIDX DIPOLE RESONANCE 3CBOND $END，选项可删减，不可重复。')
    }
  }
  const mem = input.match(/^\s*%mem\s*=\s*([^!\r\n]+)/im)?.[1].trim()
  const detail = [
    s.method ? [s.method, s.basis].filter(Boolean).join('/') + ' ' + s.route : route,
    parsed.validScan ? '刚性扫描 · Z 矩阵' : fromChk ? '几何来自检查点' : '草稿坐标 · ' + mol.atoms.length + ' 个原子',
    parsed.allCheck ? '电荷及多重度来自检查点' : '电荷 ' + (s.charge ?? '待核对') + ' · 多重度 ' + (s.multiplicity ?? '待核对'),
    '原值 ' + (s.cores ? s.cores + ' 核' : '默认 1 核') + ' / ' + (mem || '默认 256 MB')
  ].join('　')
  return { input, detail, request:requested(s.cores, mem), reads:parsed.needsCheckpoint, fromChk,
    independent:Boolean(mol?.atoms.length && !parsed.needsCheckpoint), source:oldchk || chk, notes:parsed.issues }
}

function prepare(project, all, cores) {
  const issues = projectStepIssues(project.steps)
  const entries = []
  project.steps.forEach((step, index) => {
    if (!all && step.id !== project.activeId) return
    const item = { step, key:'step-' + (index + 1), label:(index + 1) + '　' + step.name }
    entries.push(item)
    try {
      if (issues.has(step.id)) throw Error(issues.get(step.id))
      item.main = inspect(step, false, cores)
      if (panels.supportsStability(step)) {
        try { item.stable = inspect(step, true, cores) }
        catch (error) { item.stableError = message(error) }
      }
    } catch (error) { item.error = message(error) }
  })
  const byId = new Map(entries.map(item => [item.step.id, item]))
  for (const item of entries) {
    const {parentId, recovery, id} = item.step
    if (recovery != null && (typeof recovery.jobId !== 'string' || !recovery.jobId.trim() ||
        ![recovery.afterId,recovery.seedId,recovery.seedStepId].every(value =>
          value === null || typeof value === 'string' && value.trim() && value !== id))) {
      item.error = '重做草稿的队列关系无效，请从任务中心重新复制。'
      continue
    }
    item.orderId = parentId || recovery?.afterId
    item.parent = byId.get(item.orderId)
    item.seedParent = byId.get(parentId || recovery?.seedId)
  }
  return entries
}

function capacityText(cap) {
  return '全手动 ' + cap.physical + ' 核 · 含自动 ' + cap.cores + ' 核 · 内存可用 ' + available(cap) + ' / ' + cap.memoryMib + ' MB'
}

const fourCore = requested(4, '512MB')
const presetOption = '<option value="four">手动 4 核 / 512 MB</option>'
const resourceLabel = job => job.allocation ? '自动分配' : job.manualAllocation ? '手动预设' : '按指定值'

function resourceControls(cap, all, detachable) {
  const slots = Array.from({length:cap.parallel}, (_, i) =>
    '<option value="' + (i+1) + '"' + (i+1 === cap.parallel ? ' selected' : '') + '>' + (i+1) + ' 项</option>').join('')
  return '<div class="jobs-budget"><div class="row wrap">' +
    (all ? '<label>本批资源<select data-batch-mode><option value="step">按步骤设置</option>' +
      '<option value="auto">全部自动分配</option><option value="manual">全部按指定值</option>' + presetOption +
      '<option value="mixed" disabled>逐项设置</option></select></label>' : '') +
    '<label>并行上限<select data-parallel>' + slots + '</select></label>' +
    '</div><p>' + capacityText(cap) + ' · 每项另留 256 MB</p>' +
    (detachable ? '<label class="jobs-independent"><input type="checkbox" data-independent>草稿坐标独立运行，不等待结构来源</label>' +
      '<p>只对普通坐标步骤生效。检查点和稳定性检查仍等待前置任务。</p>' : '') +
    '</div>'
}

function inputPreview(info, mode) {
  return '<p class="jobs-detail">' + escape(info.detail) + '</p>' +
    (mode ? '<div class="jobs-run"><select data-mode-choice aria-label="资源分配方式">' +
      '<option value="auto"' + (mode === 'auto' ? ' selected' : '') + '>自动分配</option>' +
      '<option value="manual"' + (mode === 'manual' ? ' selected' : '') + '>按指定值</option>' + presetOption + '</select>' +
      '<span data-actual></span></div>' : '') +
    (info.notes.length ? '<p class="jobs-note">' + escape(info.notes.join(' ')) + '</p>' : '') +
    '<details><summary>核对 GJF 草稿</summary><pre>' + escape(info.input) + '</pre></details>'
}

const sourceTitle = (job, owner) => (legacySource(job,owner) ? '旧版记录，请核对来源 · ' : '') +
  [job.project,job.name,stamp(job.finished || job.created),job.id].join(' · ')

function selection(item, all, sources, recent, cap) {
  const { main, stable, parent, seedParent } = item
  const mode = cap && (item.step.autoResources === true ? 'auto' : 'manual')
  let content = '<label><input type="checkbox" data-main checked' + (all ? '' : ' hidden disabled') + '>' +
    '<strong>' + escape(item.label) + '</strong></label>'
  if (item.error) return content + '<p class="jobs-error">' + escape(item.error) + '</p>'
  content += inputPreview(main, mode)
  if (item.step.recovery) content += '<p class="jobs-origin">重做来源 · ' + escape(item.step.recovery.jobId) + '</p>'
  content += '<div class="jobs-relations">' + (parent ? '<label><input type="checkbox" data-wait checked>' +
    '等待「' + escape(parent.label) + '」正常结束</label>' : '') + '<p data-order></p>'
  if (main.reads) {
    const current = seedParent ? '<option data-parent value="' + seedParent.key + '">本批 · ' + escape(seedParent.label) + '</option>' : ''
    content += '<label class="jobs-source">检查点来源<select data-seed><option value="">请选择对应的检查点</option>' +
      current + sources + '</select></label><p>原引用 ' + escape(main.source) +
      '。只读取所选来源的副本，请核对原子顺序、电子态与方法。</p>'
    if (item.unavailable) content += '<p class="jobs-note">' + escape(item.unavailable) + '</p>'
    if (recent) content += '<button data-recent-seed class="jobs-recent">' + icon('clock') +
      '选用最近成功任务 · ' + escape(recent.name + ' · ' + stamp(recent.finished || recent.created) + ' · ' + recent.id) + '</button>'
  }
  content += '</div>'
  if (stable) content += '<label class="jobs-follow"><input type="checkbox" data-stable>本步通过检查点核验后运行稳定性检查</label>' +
    '<div data-extra hidden>' + inputPreview(stable, mode) + '<p>从本步复制检查点，保留本步原件。</p></div>'
  if (item.stableError) content += '<p class="jobs-note">无法附加稳定性检查 · ' + escape(item.stableError) + '</p>'
  return content
}

// 重新排序后的流程允许前置在下。按依赖排列，未选中的普通来源不自动追加。
function collect(entries, owner, sources, cap, maxParallel, independent) {
  const batch = [], problems = [], pending = new Map(), summary = []
  for (const item of entries) {
    const selected = item.pick.checked
    item.box.classList.toggle('jobs-off', !selected)
    const parent = item.parent?.pick.checked ? item.parent : null
    const seedParent = item.seedParent?.pick.checked ? item.seedParent : null
    if (item.follow) {
      item.follow.disabled = !selected
      item.extra.hidden = !selected || !item.follow.checked
    }
    if (item.seed) {
      item.seed.disabled = !selected
      const option = item.seed.querySelector('[data-parent]')
      if (option) {
        option.disabled = !seedParent
        if (!seedParent && option.selected) item.seed.value = ''
      }
    }
    const seed = item.seed?.value
    const same = !!parent && seed === parent.key
    const detached = independent && item.main?.independent
    if (item.wait) {
      item.wait.disabled = !selected || !parent || detached || same
      item.wait.checked = !!parent && !detached && (same || item.waitChosen !== false)
    }
    if (item.order) {
      const order = item.wait?.checked ? (same ? '等候本批检查点核验。' : '仅排顺序。') :
        !parent && item.orderId ? '来源步骤未加入，不等待上游。' : '不安排额外等待。'
      item.order.textContent = order + (item.main.fromChk ? '结构来自所选检查点。' : item.main.reads ?
        '保留本步结构，另读所选检查点。' : '使用本步输入，不读取上游文件。')
    }
    if (!selected) continue
    if (item.error) {
      problems.push('请先修正「' + item.label + '」的输入。')
      continue
    }
    try {
      const history = sources.get(seed)
      item.relation = planRelation({...owner, step:item.step, parent, seedParent,
        wait:item.wait?.checked, reads:item.main.reads, seed, history})
      item.source = seed && (seed === seedParent?.key ? seedParent.label : sourceTitle(history,owner))
      pending.set(item.key,item)
    } catch (error) { problems.push('「' + item.label + '」' + message(error)) }
  }
  if (problems.length) return { problem:problems[0] }
  if (pending.size > 256) return { problem:'每批最多 256 项，请分批提交。' }
  while (pending.size) {
    const count = pending.size
    for (const item of pending.values()) {
      const { step, key, main, stable } = item
      const { after, seed } = item.relation
      if (pending.has(after) || pending.has(seed)) continue
      pending.delete(key)
      const base = { project:owner.project, projectId:owner.projectId, stepId:step.id, name:step.name, maxParallel }
      batch.push({ ...base, key, input:main.input, ...item.relation })
      summary.push({ label:item.label, info:main, parent:after && item.parent.label,
        detached:!after && !seed && item.parent?.pick.checked, source:item.source, element:item.box })
      if (item.follow?.checked) {
        const name = step.name + ' · 稳定性'
        batch.push({ ...base, key:key + '-stable', name, input:stable.input, after:key, seed:key, seedStepId:step.id })
        summary.push({ label:name, info:stable, parent:item.label, source:item.label, element:item.extra })
      }
    }
    if (pending.size === count) return { problem:'所选任务存在循环依赖，请核对顺序和检查点来源。' }
  }
  if (!batch.length) return { problem:'请至少选择一个步骤。' }
  if (batch.length > 256) return { problem:'每批最多 256 项，请分批提交。' }
  if (batch.some(job => job.input.length > 64 * 1024 ** 2)) return { problem:'单份输入不能超过 64 MB。' }
  if (batch.reduce((total, job) => total + job.input.length, 0) > 128 * 1024 ** 2)
    return { problem:'输入合计超过 128 MB，请分批提交。' }
  if (!cap) return { batch, summary }
  try {
    const items = batch.map(({key,after,seed}, i) => {
      const {element, info, label} = summary[i]
      const mode = element.querySelector('[data-mode-choice]').value
      return { key, after, seed, label, request:mode === 'four' ? fourCore : info.request,
        automatic:mode === 'auto', preset:mode === 'four' }
    })
    const { width, planned } = planResources(items, cap, maxParallel)
    batch.forEach((job, i) => {
      const { actual, note } = planned.get(job.key)
      if (items[i].automatic) job.allocation = actual
      else if (items[i].preset) job.manualAllocation = actual
      const text = '本次运行 ' + describe(actual) + (note ? ' · ' + note : '')
      summary[i].resource = resourceLabel(job) + ' · ' + text
      summary[i].element.querySelector('[data-actual]').textContent = text
    })
    return { batch, summary, width, maxParallel }
  } catch (error) { return { problem:message(error) } }
}

const limits = '每项使用独立目录，%chk 写入 state.chk。只排顺序时，上游正常结束即可运行。读取检查点还需核验来源、完整性和收敛状态。'
const risk = '本机将调用 Gaussian 16，可能长时间占用处理器、内存和磁盘。'
const cancel = '<button data-close>取消</button>'
const legacyNotice = root => '发现旧版任务目录，已保留原文件。当前队列不包含这里的任务。' + root

export function bindJobs({ getProject, getPath, api, notify, showJobs, onLog, onDraft, onRecover, onBranch, draftFromSource, onEnvironment }) {
  const native = api && api.native !== false && typeof window.__TAURI__?.core?.invoke === 'function'
  let center = null
  const feedback = createJobFeedback(island, id => {
    if (document.querySelector('dialog[open]')) return
    if (!center) showJobs()
    center?.locate(id)
  }, getProject)

  async function settings() {
    const dialog = popup('Gaussian 16 设置', '<div data-config></div>',
      '<button data-close>完成</button>' + (native ? '<button class="primary" data-choose>选择 g16.exe…</button>' : ''))
    const config = dialog.querySelector('[data-config]')
    if (!native) { config.textContent = preview; return }
    const choose = dialog.querySelector('[data-choose]')
    const error = dialog.querySelector('[role=alert]')
    async function load(select) {
      choose.disabled = true
      error.textContent = ''
      try {
        const env = select ? await api.choose() : await api.status()
        if (!env) return
        if (select || dialog.open) onEnvironment?.(env)
        config.innerHTML = '<h3>' + (env.available ? '可用 · ' + env.cores + ' 核' : '未找到可用程序') + '</h3>' +
          '<p>' + escape(env.exe || '请选择本机安装的 g16.exe。') + '</p><h3>任务目录</h3><p>' + escape(env.root) + '</p>' +
          (env.legacyRoot ? '<p class="jobs-note">' + escape(legacyNotice(env.legacyRoot)) + '</p>' : '')
      } catch (err) { error.textContent = message(err) }
      finally { choose.disabled = false }
    }
    choose.onclick = () => load(true)
    await load(false)
  }

  async function check(all) {
    if (document.querySelector('dialog[open]')) return
    const project = getProject()
    const dialog = popup(all ? '检查运行流程' : '只运行本步',
      '<p>' + (native ? '正在核对本机环境…' : preview) + '</p>', cancel, true)
    const $ = selector => dialog.querySelector(selector)
    const alert = $('[role=alert]')
    const content = $('.jobs-content')
    let env, history = []
    if (native) {
      try {
        [env, history] = await Promise.all([api.status(), api.list()])
        if (dialog.open) feedback.observe(history)
      }
      catch (error) { alert.textContent = message(error) }
    }
    if (!dialog.open) return
    const cap = env?.capacity
    const entries = prepare(project, all, cap ? undefined : env?.cores)
    const owner = {project:project.name, projectId:project.projectId, legacyProjectName:project.legacyProjectName}
    const successes = history.filter(job => job.status === 'succeeded' && (sameProject(job,owner) || legacySource(job,owner)))
      .sort((a,b) => (b.finished || b.created) - (a.finished || a.created))
    const sources = new Map(successes.map(job => [job.id,job]))
    content.innerHTML = '<div data-select><p>' + escape(project.name) + ' · ' +
      (all ? '勾选要提交的步骤。普通步骤使用各自的草稿坐标。' : '不会自动运行其他步骤。') +
      '</p>' + (cap ? resourceControls(cap, all, entries.some(item => item.parent && item.main?.independent)) : '') +
      '<div class="jobs-choices"></div><p>' + limits + '</p></div><div data-confirm hidden></div>'
    const choices = $('.jobs-choices')
    for (const item of entries) {
      item.box = document.createElement('article')
      const expected = item.step.parentId || item.step.recovery?.seedStepId
      const candidates = item.main?.reads ? successes.filter(job => matchesStep(job,owner,item.step)) : []
      const recent = candidates.find(job => sameProject(job,owner) && job.stepId === (expected || item.step.id) &&
        !checkpointIssue(job,owner,item.step))
      if (item.main?.reads && !item.seedParent && !candidates.some(job => !checkpointIssue(job,owner,item.step))) {
        item.unavailable = candidates.length ? '最近作业不可用 · ' + checkpointIssue(candidates[0],owner,item.step) :
          '暂无匹配的成功作业，请先完成本项目的来源步骤。'
      }
      const options = candidates.map(job => {
        const issue = checkpointIssue(job,owner,item.step)
        return '<option value="' + escape(job.id) + '"' + (issue ? ' disabled' : '') + '>' +
          escape((issue ? issue + ' · ' : '') + sourceTitle(job,owner)) + '</option>'
      }).join('')
      item.box.innerHTML = selection(item, all, options, recent, cap)
      choices.append(item.box)
      for (const [key, tag] of Object.entries({ pick:'main', follow:'stable', seed:'seed', extra:'extra', order:'order',wait:'wait' })) {
        item[key] = item.box.querySelector('[data-' + tag + ']')
      }
      if (item.wait) item.wait.onchange = () => { item.waitChosen = item.wait.checked }
      if (recent) item.box.querySelector('[data-recent-seed]').onclick = () => {
        item.seed.value = recent.id
        update()
      }
    }
    const foot = $('.jobs-foot')
    foot.insertAdjacentHTML('afterbegin','<span class="jobs-total"></span>')
    if (!native) $('.jobs-total').textContent = preview
    else if (!env?.available) {
      $('.jobs-total').textContent = '请先配置 Gaussian 16。'
      foot.insertAdjacentHTML('beforeend','<button class="primary" data-settings>打开设置</button>')
      $('[data-settings]').onclick = () => { dialog.close(); settings() }
    } else {
      foot.insertAdjacentHTML('beforeend', '<button class="primary" data-next>下一步</button>' +
        '<button data-back hidden>返回修改</button><button class="primary" data-submit hidden></button>')
    }
    const next = $('[data-next]')
    const mode = $('[data-batch-mode]')
    const parallel = $('[data-parallel]')
    const independent = $('[data-independent]')
    let plan
    function update() {
      for (const el of choices.querySelectorAll('[data-actual]')) el.textContent = ''
      plan = collect(entries, owner, sources, cap, parallel ? Number(parallel.value) : 1, independent?.checked)
      if (!next) return
      alert.textContent = plan.problem || ''
      next.disabled = !!plan.problem
      $('.jobs-total').textContent = plan.batch ? '已选 ' + plan.batch.length + ' 项 · ' +
        (cap ? '预计最多并行 ' + plan.width + ' 项' : env.cores + ' 核可用') : ''
    }
    $('[data-select]').onchange = event => {
      if (mode && event.target === mode) {
        for (const item of entries) {
          const original = item.step.autoResources === true ? 'auto' : 'manual'
          for (const select of item.box.querySelectorAll('[data-mode-choice]'))
            select.value = mode.value === 'step' ? original : mode.value
        }
      } else if (mode && event.target.matches('[data-mode-choice]')) mode.value = 'mixed'
      update()
    }
    update()
    if (!next) return
    const back = $('[data-back]'), submit = $('[data-submit]'), confirm = $('[data-confirm]')
    foot.insertAdjacentHTML('beforebegin', '<p class="jobs-note" data-risk hidden>' + risk + '</p>')
    function stage(final) {
      $('[data-select]').hidden = next.hidden = final
      confirm.hidden = back.hidden = submit.hidden = $('[data-risk]').hidden = !final
      content.scrollTop = 0
      const button = final ? back : next
      button.focus()
    }
    next.onclick = () => {
      update()
      if (plan.problem) return
      const rows = plan.summary.map(({ label, info, parent, detached, source, resource }) =>
        '<article><strong>' + escape(label) + '</strong><p>' + escape(info.detail) + '</p>' +
        (resource ? '<p class="jobs-actual">' + escape(resource) + '</p>' : '') +
        (detached ? '<p>独立使用草稿坐标，不等待结构来源。</p>' : '') +
        (parent ? '<p>运行顺序 · 等待「' + escape(parent) + '」正常结束</p>' : '') +
        (source ? '<p>检查点 · ' + escape(source) + ' → seed.chk</p>' :
          '<p>结构 · 使用本步输入，不读取上游文件。</p>') + '</article>').join('')
      confirm.innerHTML = '<h3>确认提交到本机</h3><p>' + escape(getPath() || project.name + ' · 未保存项目') +
        '</p><p>程序 · ' + escape(env.exe) + '</p><p>任务目录 · ' + escape(env.root) +
        '</p>' + (cap ? '<p>本批并行上限 ' + plan.maxParallel + ' 项 · 资源调整只改运行副本，每项另留 256 MB。</p>' : '') +
        '<div class="jobs-choices">' + rows + '</div><p>' + limits + '</p>'
      submit.textContent = '确认提交 ' + plan.batch.length + ' 项'
      stage(true)
    }
    back.onclick = () => { update(); stage(false) }
    submit.onclick = async () => {
      if (submit.disabled || confirm.hidden || !dialog.open) return
      if (getProject() !== project) {
        alert.textContent = '当前项目已更改，请关闭窗口并重新核对输入。'
        return
      }
      const close = $('[data-close]')
      submit.disabled = back.disabled = close.disabled = true
      dialog.oncancel = event => event.preventDefault()
      try { await feedback.submit(plan.batch, () => api.submit(plan.batch, env.exe)) }
      catch (error) {
        alert.textContent = message(error)
        submit.disabled = back.disabled = close.disabled = false
        dialog.oncancel = null
        return
      }
      dialog.close()
      showJobs()
    }
  }

  function hide() {
    center?.stop()
    center = null
  }

  function show(el) {
    if (center?.root.parentNode === el) return center.refresh()
    hide()
    if (!native) {
      el.innerHTML = '<div class="shelf"><h1>任务中心</h1><p class="block">' + preview + '</p></div>'
      return
    }
    center = mountCenter(el, { api, feedback, notify, settings, onLog, onDraft, onRecover, getProject, onBranch, draftFromSource })
    return center.refresh()
  }
  return { check, show, hide, settings }
}

function mountCenter(el, { api, feedback, notify, settings, onLog, onDraft, onRecover, getProject, onBranch, draftFromSource }) {
  const root = document.createElement('div')
  root.className = 'jobs-center'
  root.innerHTML = '<div class="row"><h1>任务中心</h1><span class="spacer"></span>' +
    '<button data-reload>' + icon('rotate') + '刷新</button><button class="outline" data-config>' +
    icon('settings') + 'Gaussian 16 设置</button></div><p data-count>正在读取任务…</p>' +
    '<details class="jobs-capacity" hidden><summary></summary><p></p></details>' +
    '<p class="jobs-directory" data-root></p><p class="jobs-directory jobs-note" data-legacy hidden></p>' +
    '<p role="alert" class="jobs-error"></p><div class="jobs-layout" hidden>' +
    '<section class="jobs-sidebar" aria-label="本机队列"><div class="jobs-toolbar">' +
    '<strong data-list-heading>任务列表</strong><button data-select-all hidden>全选</button>' +
    '<span class="spacer"></span><button data-multi aria-pressed="false">多选</button>' +
    '<button data-remove aria-describedby="jobs-remove-hint" disabled>' + icon('trash') +
    '<span aria-live="polite">删除</span></button></div>' +
    '<div class="jobs-list" role="group" aria-label="任务记录"></div>' +
    '<p id="jobs-remove-hint" data-remove-hint role="status" hidden></p></section><section class="jobs-inspector">' +
    '<div class="row between"><strong data-state></strong><div class="row">' +
    '<button data-cancel>取消任务</button></div></div>' +
    '<h2 data-name></h2><p data-message></p><p class="jobs-note" data-checkpoint></p><dl></dl><div class="row wrap">' +
    '<button class="outline" data-log>查看日志</button><button class="outline" data-input>实际输入</button>' +
    '<button data-folder>' + icon('folder') + '任务目录</button></div><div class="jobs-attach">' +
    '<p data-target></p><div class="row wrap"><button class="primary" data-import>导入结果</button>' +
    '<button class="outline" data-recover hidden>从日志末态新建草稿</button>' +
    '<button class="outline" data-draft>新建重做草稿</button>' +
    '<button class="outline" data-branch hidden></button></div>' +
    '<div class="jobs-restart" hidden><p data-restart-note></p>' +
    '<button class="outline" data-restart hidden>预览 Opt 重启 · 实验</button></div></div></section></div>' +
    '<div class="jobs-empty" hidden>' + icon('clock') + '<h2>暂无本机任务</h2>' +
    '<p>在「计算任务」选择步骤，核对输入后提交。</p></div>'
  el.replaceChildren(root)
  const $ = query => root.querySelector(query)
  const list = $('.jobs-list')
  const rows = new Map()
  const picked = new Set()
  const multi = $('[data-multi]'), all = $('[data-select-all]'), remove = $('[data-remove]')
  let choices = new Set(), choosing = false, stale = false
  let jobs = [], current, timer, stopped = false, loading, busy = false, directory, removeDialog, requestedId
  const jobDirectory = id => directory ? directory.replace(/[\\/]+$/, '') + '\\' + id : ''

  function deletionHint() {
    if (stale) return '队列状态未更新，请刷新后再删除。'
    if (choosing) {
      if (!picked.size) return '可选择已结束且未被运行或排队任务引用的记录。'
      const child = jobs.find(job=>!picked.has(job.id) && parents(job).some(id=>picked.has(id)))
      if (child) return '请同时选择下游任务「' + child.name + '」 · ' + child.id
      return ''
    }
    if (!current) return ''
    if (active(current)) return current.cancelRequested ? '正在取消，任务停止后可删除记录。' : '请先取消任务，待任务停止后再删除记录。'
    const child = jobs.find(job=>parents(job).includes(current.id))
    if (child) return choices.has(current.id) ? '请用多选同时选择下游任务「' + child.name + '」 · ' + child.id :
      '下游任务仍在运行或等待，请待其结束后再删除。'
    return removable(current) ? '' : '请刷新并核对任务状态后再删除记录。'
  }
  function updateRemoval() {
    const reason = deletionHint()
    const hint = $('[data-remove-hint]')
    if (hint.textContent !== reason) hint.textContent = reason
    hint.hidden = !reason
    $('[data-list-heading]').hidden = choosing
    multi.textContent = choosing ? '取消' : '多选'
    multi.setAttribute('aria-pressed',String(choosing))
    multi.disabled = !choosing && (stale || !choices.size)
    all.hidden = !choosing
    all.disabled = stale || !choices.size
    const full = picked.size && picked.size === choices.size
    all.textContent = full ? '清空选择' : '全选'
    all.title = full ? '取消全选' : '仅选择当前可删除的任务记录'
    remove.disabled = !current || !!reason
    const label = remove.querySelector('span')
    const action = choosing ? '删除 (' + picked.size + ')' : '删除'
    if (label.textContent !== action) label.textContent = action
    remove.title = reason || (choosing ? '删除已选记录' : '删除当前任务记录')
    for (const [id,row] of rows) {
      if (choosing) {
        if (row.role !== 'checkbox') row.role = 'checkbox'
        const checked = String(picked.has(id))
        if (row.getAttribute('aria-checked') !== checked) row.setAttribute('aria-checked',checked)
      } else if (row.hasAttribute('role')) {
        row.removeAttribute('role')
        row.removeAttribute('aria-checked')
      }
      const disabled = choosing && !choices.has(id)
      if (row.disabled !== disabled) row.disabled = disabled
    }
  }
  multi.onclick = () => {
    choosing = !choosing
    picked.clear()
    updateRemoval()
  }
  all.onclick = () => {
    if (picked.size === choices.size) picked.clear()
    else for (const id of choices) picked.add(id)
    updateRemoval()
  }
  $('.jobs-sidebar').onkeydown = event => {
    if (!choosing || removeDialog?.open) return
    if (event.key === 'Escape') {
      event.preventDefault()
      multi.click()
      multi.focus()
    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
      event.preventDefault()
      if (picked.size !== choices.size) all.click()
    }
  }
  function canCancel(job) {
    return !!job && active(job) && !job.cancelRequested && !feedback.cancelling(job.id)
  }
  function select(job) {
    const changed = current?.id !== job.id
    if (changed) {
      rows.get(current?.id)?.removeAttribute('aria-current')
      rows.get(job.id).setAttribute('aria-current', 'true')
      $('.jobs-inspector').scrollTop = 0
    }
    current = job
    const set = (key, value) => {
      const node = $('.jobs-inspector [data-' + key + ']')
      if (node.textContent !== value) node.textContent = value
    }
    set('name', job.name)
    set('state', status(job))
    $('.jobs-inspector [data-state]').dataset.state = job.status
    set('message', jobExplanation(job,jobs))
    set('checkpoint', job.checkpointIssue ? '检查点 · ' + job.checkpointIssue : '')
    const branch = affectedBranch(jobs,job.id)
    const restarted = jobs.find(other => other.restartFrom === job.id)
    const title = id => [jobs.find(row => row.id === id)?.name, id].filter(Boolean).join(' · ')
    const fields = [['所属项目', job.project], ['任务编号', job.id],
      ['作业目录', jobDirectory(job.id)],
      ['资源计划', job.resources && (resourceLabel(job) + ' · ' + describe(job.resources))],
      ['并行上限', job.maxParallel && job.maxParallel + ' 项'], ['提交时间', stamp(job.created)],
      ['开始时间', job.started && stamp(job.started)], ['结束时间', job.finished && stamp(job.finished)],
      ['进程 PID', job.pid], ['等待前置', job.after && title(job.after)],
      ['读取来源',job.restartFrom ? '重启副本 · ' + title(job.restartFrom) :
        job.seed ? '检查点 · ' + title(job.seed) : '仅本步输入'],
      ['重启作业',restarted && title(restarted.id)],
      ['受阻下游',branch.length > 1 && branch.slice(1).map(other => other.name).join('、')]]
    const details = fields.filter(([, value]) => value).map(([key, value]) =>
      '<dt>' + key + '</dt><dd>' + escape(value) + '</dd>').join('')
    if ($('dl').innerHTML !== details) $('dl').innerHTML = details
    const pending = active(job)
    $('[data-cancel]').hidden = !pending
    $('[data-cancel]').disabled = !canCancel(job)
    updateRemoval()
    $('[data-log]').disabled = $('[data-input]').disabled = ['queued', 'blocked'].includes(job.status)
    $('.jobs-attach').hidden = pending
    $('[data-import]').hidden = !['succeeded', 'failed', 'interrupted'].includes(job.status)
    $('[data-draft]').hidden = job.status === 'succeeded'
    const canRecover = onRecover && stoppedJob(job) && (job.status !== 'cancelled' || job.started)
    $('[data-recover]').hidden = !canRecover
    $('[data-branch]').hidden = !onBranch || !draftFromSource || branch.length < 2
    set('branch','复制受影响分支 · ' + branch.length + ' 项')
    $('[data-draft]').textContent = canRecover ? '从原始输入新建草稿' : '新建重做草稿'
    set('target', '添加到当前项目「' + getProject().name + '」' +
      (job.status === 'succeeded' ? '，导入后请核对关联。' :
        canRecover ? '。末态坐标可能尚未收敛，重做不使用失败检查点，也不会自动运行。' : '，重做只生成草稿。'))
    const restart = stoppedJob(job) && job.restartable === true && !job.restartFrom && !restarted && api.restartPreview
    $('.jobs-restart').hidden = !stoppedJob(job)
    $('[data-restart]').hidden = !restart
    set('restart-note', restarted ? '已创建重启作业，原始日志与检查点保留。' :
      restart ? '常规 Opt 可申请核验并使用检查点副本重启。尚未实算验证。' :
      '仅支持有可核验检查点的单段常规 Opt 重启。请用原始输入' +
        (canRecover ? '或日志末态' : '') + '新建草稿，重新计算。')
  }

  // 从反馈查看时只定位原作业，不切换项目、不勾选删除项，也不读取结果。
  function locate(id, refreshed = false) {
    requestedId = null
    if (!id) return $('[data-reload]').focus()
    const found = jobs.find(row => row.id === id)
    if (!found) {
      if (loading && !refreshed) requestedId = id
      else $('[role=alert]').textContent = '当前列表中没有该任务记录，请刷新核对。'
      return
    }
    select(found)
    const row = rows.get(id)
    row.scrollIntoView({block:'nearest'})
    row.focus({preventScroll:true})
  }

  function render(next) {
    jobs = [...next].sort((a,b) => b.created - a.created)
    choices = removalChoices(jobs)
    for (const id of picked) if (!choices.has(id)) picked.delete(id)
    const waiting = jobs.filter(job => job.status === 'queued').length
    const running = jobs.filter(job => job.status === 'running').length
    const blocked = jobs.filter(job => job.status === 'blocked').length
    $('[data-count]').textContent = '本机全部项目　' + jobs.length + ' 项　·　运行中 ' + running + '　·　等待中 ' + waiting + '　·　受阻 ' + blocked
    $('.jobs-layout').hidden = !jobs.length
    $('.jobs-empty').hidden = !!jobs.length
    const ids = new Set(jobs.map(job => job.id))
    for (const [id, row] of rows) {
      if (!ids.has(id)) { row.remove(); rows.delete(id) }
    }
    // 队列状态轮询只更新变化的字段，不替换用户聚焦的按钮或已展开的日志。
    jobs.forEach((job, i) => {
      let row = rows.get(job.id)
      if (!row) {
        row = document.createElement('button')
        row.innerHTML = '<span class="jobs-mark" aria-hidden="true">' + icon('check') + '</span><b></b><span data-state></span><small></small>'
        row.onclick = () => {
          if (choosing && choices.has(job.id)) {
            if (picked.has(job.id)) picked.delete(job.id)
            else picked.add(job.id)
          }
          select(jobs.find(entry => entry.id === job.id))
        }
        rows.set(job.id, row)
      }
      const title = job.project + ' · ' + job.name + ' · ' + job.id
      if (row.title !== title) {
        row.title = title
        row.querySelector('b').textContent = job.name
        row.querySelector('small').textContent = job.project + ' · ' + stamp(job.created)
      }
      const label = row.querySelector('[data-state]')
      if (label.textContent !== status(job)) {
        label.dataset.state = job.status
        label.textContent = status(job)
      }
      if (list.children[i] !== row) list.insertBefore(row, list.children[i] || null)
    })
    if (!jobs.length) {
      current = null
      choosing = false
      updateRemoval()
      for (const node of root.querySelectorAll('.jobs-inspector dl, [data-name], [data-message], [data-checkpoint], [data-target], [data-restart-note]'))
        node.textContent = ''
      return
    }
    const selected = jobs.find(job => job.id === current?.id)
    select(selected || jobs.find(job => job.status === 'running') || jobs.find(active) || jobs[0])
    if (!selected) rows.get(current.id).scrollIntoView({block:'nearest'})
  }

  async function refresh() {
    if (stopped || loading) return
    clearTimeout(timer)
    const request = loading = {}
    try {
      const [next, status] = await Promise.all([api.list(), api.status().catch(error => ({ error:message(error) }))])
      if (stopped || loading !== request) return
      $('[role=alert]').textContent = status.error ? '未能读取资源容量 · ' + status.error : ''
      directory = status.root
      $('[data-root]').textContent = directory ? '任务目录 · ' + directory : ''
      $('[data-legacy]').hidden = !status.legacyRoot
      $('[data-legacy]').textContent = status.legacyRoot ? legacyNotice(status.legacyRoot) : ''
      const cap = status.capacity
      $('.jobs-capacity').hidden = !cap
      if (cap) {
        $('.jobs-capacity summary').textContent = capacityText(cap) + ' · 最多并行 ' + cap.parallel + ' 项'
        $('.jobs-capacity p').textContent = cap.physical + ' 个物理核 · ' + cap.logical + ' 个逻辑处理器 · 物理内存 ' +
          cap.totalMib + ' MB，空闲 ' + cap.freeMib + ' MB。仅手动任务并行时可用全部物理核，超过物理核数的单项独占队列。每项另留 256 MB，自动内存再预留约一成，最低 512 MB。'
      }
      stale = false
      render(next)
      feedback.observe(next)
      if (requestedId) locate(requestedId,true)
      if (jobs.some(active)) timer = setTimeout(refresh, 2000)
    } catch (error) {
      if (stopped || loading !== request) return
      requestedId = null
      $('[data-count]').textContent = '队列状态未更新，请刷新重试。'
      $('[role=alert]').textContent = message(error)
      stale = true
      updateRemoval()
    } finally { if (loading === request) loading = null }
  }

  function action(key, handle) {
    $('[data-' + key + ']').onclick = async () => {
      if (busy || stopped || !current) return
      busy = true
      try { await handle(current) }
      catch (error) { if (!stopped) notify(message(error)) }
      finally { busy = false }
    }
  }
  $('[data-config]').onclick = settings
  $('[data-reload]').onclick = refresh
  action('folder', job => api.folder(job.id))
  for (const key of ['log', 'input']) {
    action(key, async job => {
      const file = await (key === 'input' ? api.input(job.id) : api.preview ? api.preview(job.id) : api.read(job.id))
      if (stopped || current?.id !== job.id) return
      const dialog = popup(job.name + (key === 'log' ? ' · 日志快照' : ' · 实际输入'),
        '<p>' + escape(file.path) + '</p><pre tabindex="0"></pre>', '<button data-close>关闭</button>', true)
      const text = dialog.querySelector('pre')
      const note = key === 'log' && api.preview && file.text?.match(/^(【仅预览末尾 1 MB，原日志 [^\r\n】]+】)\r?\n/)
      if (note) {
        dialog.querySelector('.jobs-content').insertAdjacentHTML('beforebegin','<p class="jobs-note">' + escape(note[1]) + '</p>')
      }
      text.textContent = (note ? file.text.slice(note[0].length) : file.text) || '文件暂时为空。'
      if (key === 'log') text.scrollTop = text.scrollHeight
    })
  }
  function attach(key, callback) {
    return async job => {
      const project = getProject()
      const file = await api[key](key === 'source' && job.restartFrom ? job.restartFrom : job.id)
      if (stopped || current?.id !== job.id) return
      if (getProject() !== project) return notify('当前项目已更改，请重新选择任务。')
      await callback(file, job)
    }
  }
  action('import', attach('read', onLog))
  action('draft', attach('source', onDraft))
  if (onRecover) action('recover', attach('read', onRecover))
  if (onBranch && draftFromSource) action('branch', job => {
    const branch = affectedBranch(jobs,job.id)
    if (branch.length < 2) return
    const project = getProject()
    const dialog = popup('复制受影响分支', '<p>按原始输入在「' + escape(project.name) +
      '」新建草稿，保留原作业和日志。仅保留本次复制范围内的顺序，检查点须重新选择。</p>' +
      '<ol class="jobs-branch">' + branch.map(row => '<li><strong>' + escape(row.name) + '</strong> · ' +
        escape(status(row)) + '<p>' + escape(row.id) + '</p></li>').join('') +
      '</ol><p>复核结构、参数和依赖后再手动提交。</p>',
      cancel + '<button class="primary" data-copy-branch>创建 ' + branch.length + ' 份草稿</button>')
    const copy = dialog.querySelector('[data-copy-branch]')
    copy.onclick = async () => {
      if (copy.disabled || !dialog.open) return
      copy.disabled = true
      const ensureCurrent = () => {
        if (!dialog.open || stopped || current?.id !== job.id || getProject() !== project)
          throw Error('当前任务或项目已更改，请重新选择任务。')
      }
      try {
        const drafts = await branchDrafts(branch,jobs,id => {
          ensureCurrent()
          return api.source(id)
        },draftFromSource)
        ensureCurrent()
        await onBranch(drafts)
        dialog.close()
      } catch (error) {
        dialog.querySelector('[role=alert]').textContent = message(error)
        copy.disabled = false
      }
    }
  })
  if (api.restartPreview) action('restart', async job => {
    if (!stoppedJob(job) || !job.restartable || jobs.some(other => other.restartFrom === job.id)) return
    const dialog = popup('从检查点副本重启 Opt · 实验', '<p>正在核对原作业与检查点…</p>',
      cancel + '<button class="primary" data-submit-restart disabled>确认提交重启</button>',true)
    const error = dialog.querySelector('[role=alert]')
    const submit = dialog.querySelector('[data-submit-restart]')
    const close = dialog.querySelector('[data-close]')
    const content = dialog.querySelector('.jobs-content')
    const fallback = '请关闭窗口，从日志末态或原始输入新建草稿。'
    const currentDraft = data => {
      if (stopped || current?.id !== job.id) throw Error('任务已切换，请重新预览。')
      return restartDraft(current,jobs,data)
    }
    try {
      const [env,data] = await Promise.all([api.status(),api.restartPreview(job.id)])
      if (!dialog.open) return
      currentDraft(data)
      if (!env.available || !env.exe) throw Error('请先配置 Gaussian 16。')
      content.innerHTML = '<p>' + escape(job.project) + ' · ' + escape(job.name) + ' · ' + escape(job.id) +
        '</p><h3>常规几何优化 · ' + escape(data.method) + '</h3><p>在新作业目录使用 state.chk 副本，保留原件。' +
        '仅重启此项，不会自动重提受阻下游。</p><p>程序 · ' + escape(env.exe) +
        '</p><p>任务目录 · ' + escape(env.root) + '</p><pre tabindex="0">' + escape(data.input) +
        '</pre><p class="jobs-note">尚未实算验证，检查点可能不含完整迭代信息。' + risk +
        '</p><label class="jobs-reviewed"><input type="checkbox" data-reviewed>已核对来源、方法与重启输入</label>'
      const reviewed = dialog.querySelector('[data-reviewed]')
      reviewed.onchange = () => { submit.disabled = !reviewed.checked }
      submit.onclick = async () => {
        if (!dialog.open || submit.disabled || !reviewed.checked) return
        submit.disabled = close.disabled = reviewed.disabled = true
        dialog.oncancel = event => event.preventDefault()
        try {
          const batch = [currentDraft(data)]
          await feedback.submit(batch, () => api.submit(batch,env.exe))
        } catch (err) {
          close.disabled = false
          dialog.oncancel = null
          error.textContent = message(err) + ' 请刷新队列核对作业，重新预览后再决定是否重启。'
          return
        }
        dialog.close()
        loading = null
        await refresh()
      }
    } catch (err) {
      content.textContent = '本次无法重启。' + fallback
      error.textContent = message(err)
    }
  })
  action('cancel', job => {
    if (!canCancel(job)) return
    const dialog = popup('取消这项任务？', '<p>' + escape(job.project) + ' · ' + escape(job.name) +
        '</p><p>任务编号 · ' + escape(job.id) +
      '</p><p>任务将停止，依赖它的步骤会暂停。已生成的文件可能不完整。</p>',
      '<button data-close>保留任务</button><button class="primary" data-stop>确认取消</button>')
    const stop = dialog.querySelector('[data-stop]')
    const close = dialog.querySelector('[data-close]')
    const alert = dialog.querySelector('[role=alert]')
    stop.onclick = async () => {
      if (stop.disabled || !dialog.open || stopped) return
      alert.textContent = ''
      stop.disabled = close.disabled = $('[data-cancel]').disabled = true
      dialog.oncancel = event => event.preventDefault()
      try {
        await feedback.cancel(job, () => api.cancel(job.id))
      } catch (error) {
        alert.textContent = message(error)
        close.disabled = false
        dialog.oncancel = null
        stop.disabled = !canCancel(jobs.find(row => row.id === job.id))
        $('[data-cancel]').disabled = !canCancel(current)
        return
      }
      dialog.close()
      loading = null
      await refresh()
    }
  })
  action('remove', job => {
    if (deletionHint() || removeDialog?.open) return
    // 以确认框中明确列出的编号为准。轮询期间新增的任务不自动加入。
    const targets = choosing ? jobs.filter(row=>picked.has(row.id)) : [job]
    const ids = targets.map(row=>row.id)
    const paths = ids.map(jobDirectory)
    const canRecycle = paths.every(Boolean)
    const batch = targets.length > 1
    const count = targets.length
    const title = batch ? '删除这 ' + count + ' 条任务记录？' : '删除这条任务记录？'
    const subject = targets.map(row =>
      '<div class="jobs-remove-subject"><strong>' + escape(row.name) + '</strong>' +
      '<p>' + escape(row.project) + ' · ' + escape(status(row)) + '</p><p>任务编号 · ' + escape(row.id) + '</p></div>'
    ).join('')
    const dialog = popup(title,
      (batch ? '<div class="jobs-remove-list" tabindex="0">' + subject + '</div>' : subject) +
      '<p>删除后，任务中心将无法再用' + (batch ? '这些' : '这条') + '记录读取检查点或重启计算。</p>' +
      '<div class="jobs-remove-choice"><label><input type="checkbox" data-delete-files aria-describedby="jobs-remove-impact">' +
      '同时删除本地计算文件</label><p id="jobs-remove-impact"></p>' +
      '<code data-remove-path id="jobs-remove-path" hidden>' + escape(paths.join('\n')) + '</code></div>',
      '<button data-close autofocus>取消</button><button class="primary" data-confirm-remove>删除记录</button>')
    removeDialog = dialog
    dialog.addEventListener('close', () => { if (removeDialog === dialog) removeDialog = null }, {once:true})
    const files = dialog.querySelector('[data-delete-files]')
    const close = dialog.querySelector('[data-close]')
    const submit = dialog.querySelector('[data-confirm-remove]')
    const error = dialog.querySelector('[role=alert]')
    files.disabled = !canRecycle
    const update = () => {
      const recycle = files.checked
      const caption = recycle ? '删除' + (batch ? ' ' + count + ' 条' : '') + '记录并回收计算文件？' : title
      dialog.querySelector('h2').textContent = caption
      dialog.setAttribute('aria-label',caption)
      dialog.querySelector('#jobs-remove-impact').textContent = recycle ?
        '将下方作业目录及其中的输入、日志和检查点移至回收站。保留 .orbp 项目和外部原件，项目中的日志引用可能失效。' +
        (batch ? '逐项回收，若中途失败，已删除的记录不会恢复。' : '') :
        '仅删除记录，保留项目和本地计算文件。' + (!canRecycle ? '请刷新任务中心后再核对作业目录。' : '')
      dialog.querySelector('[data-remove-path]').hidden = !recycle
      files.setAttribute('aria-describedby', recycle ? 'jobs-remove-impact jobs-remove-path' : 'jobs-remove-impact')
      submit.textContent = '删除' + (batch ? ' ' + count + ' 条' : '') + '记录' + (recycle ? '并将文件移至回收站' : '')
      submit.classList.toggle('jobs-recycle',recycle)
      error.textContent = ''
    }
    files.onchange = update
    update()
    close.focus()
    submit.onclick = async () => {
      if (submit.disabled || !dialog.open || stopped) return
      const deleteFiles = files.checked
      const latest = new Map(jobs.map(row=>[row.id,row]))
      if (deletionHint() || (!choosing && current?.id !== job.id) ||
          targets.some((row,i)=>{
            const actual = latest.get(row.id)
            return !actual || actual.status !== row.status || actual.name !== row.name ||
              actual.project !== row.project || !sameProject(actual,row) || actual.created !== row.created ||
              (choosing && !picked.has(row.id)) || (deleteFiles && (!canRecycle || paths[i] !== jobDirectory(row.id)))
          })) {
        error.textContent = '任务或作业目录已变化，请关闭窗口并重新核对。'
        files.disabled = submit.disabled = true
        return
      }
      files.disabled = submit.disabled = close.disabled = true
      dialog.oncancel = event => event.preventDefault()
      try {
        await feedback.erase(targets,deleteFiles, () =>
          batch ? api.removeMany(ids,deleteFiles) : api.remove(ids[0],deleteFiles))
      } catch (err) {
        if (stopped) return
        if (batch) {
          // 回收站可能只处理了部分目录，旧选择不可直接重试。
          loading = null
          await refresh()
          if (stopped) return
          error.textContent = message(err) + ' 请关闭窗口，核对剩余任务后再操作。'
          close.textContent = '关闭'
        } else {
          error.textContent = message(err)
          submit.disabled = false
          files.disabled = !canRecycle
        }
        close.disabled = false
        dialog.oncancel = null
        close.focus()
        return
      }
      dialog.close()
      if (stopped) return
      // 已确认删除，丢弃删除前发出的轮询。即使后续刷新失败也不重新显示旧记录。
      loading = null
      choosing = false
      picked.clear()
      const removed = new Set(ids)
      render(jobs.filter(row => !removed.has(row.id)))
      const focus = rows.get(current?.id) || $('[data-reload]')
      focus.focus({preventScroll:true})
      await refresh()
    }
  })
  return { root, refresh, locate, stop() { stopped = true; clearTimeout(timer); removeDialog?.close() } }
}
