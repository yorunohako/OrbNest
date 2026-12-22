import * as panels from './panels.mjs'
import { projectStepIssues } from './flow.mjs'
import { parseGjf } from './gjf.mjs'
import { icon } from './icons.mjs'
import { requested, describe, available, planResources } from './resources.mjs'

const escape = value => String(value ?? '').replace(/[&<>"']/g, c =>
  ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c])
const stamp = ms => new Date(ms).toLocaleString('zh-CN', { hour12:false })
const message = error => error?.message || String(error)
const states = { queued:'等待中', running:'运行中', succeeded:'已完成', failed:'失败',
  cancelled:'已取消', blocked:'前置暂停', interrupted:'已中断' }
const active = job => ['queued', 'running'].includes(job.status)
const status = job => job.cancelRequested && active(job) ? '取消中' : states[job.status] || '未知状态'
const preview = '浏览器仅供预览，不会提交计算。请在 OrbNest 桌面版运行。'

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
  return { input, detail, request:requested(s.cores, mem), reads:parsed.needsCheckpoint,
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
  for (const item of entries) item.parent = byId.get(item.step.parentId)
  return entries
}

function capacityText(cap) {
  return '全手动 ' + cap.physical + ' 核 · 含自动 ' + cap.cores + ' 核 · 内存可用 ' + available(cap) + ' / ' + cap.memoryMib + ' MiB'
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
    '</div><p>' + capacityText(cap) + ' · 每项另留 256 MiB</p>' +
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

function selection(item, all, sources, recent, cap) {
  const { main, stable, parent } = item
  const mode = cap && (item.step.autoResources === true ? 'auto' : 'manual')
  let content = '<label><input type="checkbox" data-main checked' + (all ? '' : ' hidden disabled') + '>' +
    '<strong>' + escape(item.label) + '</strong></label>'
  if (item.error) return content + '<p class="jobs-error">' + escape(item.error) + '</p>'
  content += inputPreview(main, mode) + '<p data-order></p>'
  if (main.reads) {
    const current = parent ? '<option data-parent value="' + parent.key + '">本批 · ' + escape(parent.label) + '</option>' : ''
    content += '<label class="jobs-source">检查点来源<select data-seed><option value="">请选择对应的检查点</option>' +
      current + sources + '</select></label><p>原引用 ' + escape(main.source) +
      '。只读取所选来源的副本，请核对原子顺序、电子态与方法。</p>'
    if (recent) content += '<button data-recent-seed class="jobs-recent">' + icon('clock') +
      '选用最近成功任务 · ' + escape(recent.name + ' · ' + stamp(recent.finished || recent.created) + ' · ' + recent.id) + '</button>'
  }
  if (stable) content += '<label class="jobs-follow"><input type="checkbox" data-stable>本步成功后独立运行稳定性检查</label>' +
    '<div data-extra hidden>' + inputPreview(stable, mode) + '<p>从本步复制检查点，保留本步原件。</p></div>'
  if (item.stableError) content += '<p class="jobs-note">无法附加稳定性检查 · ' + escape(item.stableError) + '</p>'
  return content
}

// 重新排序后的流程允许前置在下。按依赖排列，未选中的普通来源不自动追加。
function collect(entries, project, sources, cap, maxParallel, independent) {
  const batch = [], problems = [], done = new Set(), summary = []
  for (const item of entries) {
    const selected = item.pick.checked
    item.box.classList.toggle('jobs-off', !selected)
    item.detached = independent && item.main?.independent && item.parent?.pick.checked
    item.before = !item.detached && item.parent?.pick.checked ? item.parent : null
    if (item.order) item.order.textContent = item.detached ? '独立使用本步草稿坐标，不等待「' + item.parent.label + '」。' :
      item.before ? '等待「' + item.before.label + '」成功后运行' :
      item.step.parentId ? '来源步骤未加入，不等待上游。' : ''
    if (item.follow) {
      item.follow.disabled = !selected
      item.extra.hidden = !selected || !item.follow.checked
    }
    if (item.seed) {
      item.seed.disabled = !selected
      const option = item.seed.querySelector('[data-parent]')
      if (option) {
        option.disabled = !item.before
        if (!item.before && option.selected) item.seed.value = ''
      }
    }
    if (!selected) continue
    if (item.error) problems.push('请先修正「' + item.label + '」的输入。')
    if (item.seed && !item.seed.value) problems.push('请为「' + item.label + '」选择检查点来源。')
  }
  if (problems.length) return { problem:problems[0] }
  for (const entry of entries) {
    const chain = []
    for (let it = entry; it?.pick.checked && !done.has(it); it = it.before) {
      done.add(it)
      chain.push(it)
    }
    for (const item of chain.reverse()) {
      const { step, key, main, stable } = item
      const parent = item.before
      const after = parent?.key ?? null
      const seed = item.seed?.value || null
      const source = seed && (seed === after ? parent.label : sources.get(seed))
      if (seed && !source) return { problem:'检查点来源已失效，请重新核对。' }
      const base = { project:project.name, stepId:step.id, name:step.name, maxParallel }
      batch.push({ ...base, key, input:main.input, after, seed })
      summary.push({ label:item.label, info:main, parent:parent?.label, detached:item.detached, source, element:item.box })
      if (item.follow?.checked) {
        const name = step.name + ' · 稳定性'
        batch.push({ ...base, key:key + '-stable', name, input:stable.input, after:key, seed:key })
        summary.push({ label:name, info:stable, parent:item.label, source:item.label, element:item.extra })
      }
    }
  }
  if (!batch.length) return { problem:'请至少选择一个步骤。' }
  if (batch.length > 256) return { problem:'每批最多 256 项，请分批提交。' }
  if (batch.some(job => job.input.length > 64 * 1024 ** 2)) return { problem:'单份输入不能超过 64 MiB。' }
  if (batch.reduce((total, job) => total + job.input.length, 0) > 128 * 1024 ** 2)
    return { problem:'输入合计超过 128 MiB，请分批提交。' }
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

const limits = '每项使用独立目录，%chk 写入 state.chk，旧检查点复制为 seed.chk。前置未成功时暂停下游。'
const risk = '本机将调用 Gaussian 16，可能长时间占用处理器、内存和磁盘。'
const cancel = '<button data-close>取消</button>'
const legacyNotice = root => '发现旧版任务目录，已保留原文件。当前队列不包含这里的任务。' + root

export function bindJobs({ getProject, getPath, api, notify, showJobs, onLog, onDraft, onRecover }) {
  const native = api && api.native !== false && typeof window.__TAURI__?.core?.invoke === 'function'
  let center = null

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
      try { [env, history] = await Promise.all([api.status(), api.list()]) }
      catch (error) { alert.textContent = message(error) }
    }
    if (!dialog.open) return
    const cap = env?.capacity
    const entries = prepare(project, all, cap ? undefined : env?.cores)
    const successes = history.filter(job => job.status === 'succeeded')
      .sort((a,b) => (b.finished || b.created) - (a.finished || a.created))
    const sources = new Map(successes.map(job =>
      [job.id, [job.project, job.name, stamp(job.finished || job.created), job.id].join(' · ')]))
    const options = [...sources].map(([id, label]) => '<option value="' + escape(id) + '">' + escape(label) + '</option>').join('')
    content.innerHTML = '<div data-select><p>' + escape(project.name) + ' · ' +
      (all ? '勾选要提交的步骤。普通步骤使用各自的草稿坐标。' : '不会自动运行其他步骤。') +
      '</p>' + (cap ? resourceControls(cap, all, entries.some(item => item.parent && item.main?.independent)) : '') +
      '<div class="jobs-choices"></div><p>' + limits + '</p></div><div data-confirm hidden></div>'
    const choices = $('.jobs-choices')
    for (const item of entries) {
      item.box = document.createElement('article')
      const recent = item.main?.reads && successes.find(job => job.project === project.name &&
        (job.stepId === item.step.id || job.stepId === item.step.parentId))
      item.box.innerHTML = selection(item, all, options, recent, cap)
      choices.append(item.box)
      for (const [key, tag] of Object.entries({ pick:'main', follow:'stable', seed:'seed', extra:'extra', order:'order' })) {
        item[key] = item.box.querySelector('[data-' + tag + ']')
      }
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
      plan = collect(entries, project, sources, cap, parallel ? Number(parallel.value) : 1, independent?.checked)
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
        (parent ? '<p>前置 · ' + escape(parent) + '</p>' : '') +
        (source ? '<p>检查点 · ' + escape(source) + ' → seed.chk</p>' : '') + '</article>').join('')
      confirm.innerHTML = '<h3>确认提交到本机</h3><p>' + escape(getPath() || project.name + ' · 未保存项目') +
        '</p><p>程序 · ' + escape(env.exe) + '</p><p>任务目录 · ' + escape(env.root) +
        '</p>' + (cap ? '<p>本批并行上限 ' + plan.maxParallel + ' 项 · 资源调整只改运行副本，每项另留 256 MiB。</p>' : '') +
        '<div class="jobs-choices">' + rows + '</div><p>' + limits + '</p>'
      submit.textContent = '确认提交 ' + plan.batch.length + ' 项'
      stage(true)
    }
    back.onclick = () => { update(); stage(false) }
    submit.onclick = async () => {
      if (submit.disabled || confirm.hidden || !dialog.open) return
      const close = $('[data-close]')
      submit.disabled = back.disabled = close.disabled = true
      dialog.oncancel = event => event.preventDefault()
      let jobs
      try { jobs = await api.submit(plan.batch, env.exe) }
      catch (error) {
        alert.textContent = message(error)
        submit.disabled = back.disabled = close.disabled = false
        dialog.oncancel = null
        return
      }
      dialog.close()
      notify('已提交 ' + jobs.length + ' 项到本机队列。')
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
    center = mountCenter(el, { api, notify, settings, onLog, onDraft, onRecover, getProject })
    return center.refresh()
  }
  return { check, show, hide, settings }
}

function mountCenter(el, { api, notify, settings, onLog, onDraft, onRecover, getProject }) {
  const root = document.createElement('div')
  root.className = 'jobs-center'
  root.innerHTML = '<div class="row"><h1>任务中心</h1><span class="spacer"></span>' +
    '<button data-reload>' + icon('rotate') + '刷新</button><button class="outline" data-config>' +
    icon('settings') + 'Gaussian 16 设置</button></div><p data-count>正在读取任务…</p>' +
    '<details class="jobs-capacity" hidden><summary></summary><p></p></details>' +
    '<p class="jobs-directory" data-root></p><p class="jobs-directory jobs-note" data-legacy hidden></p>' +
    '<p role="alert" class="jobs-error"></p><div class="jobs-layout" hidden>' +
    '<div class="jobs-list" aria-label="本机队列"></div><section class="jobs-inspector">' +
    '<div class="row between"><strong data-state></strong><button data-cancel>取消任务</button></div>' +
    '<h2 data-name></h2><p data-message></p><dl></dl><div class="row wrap">' +
    '<button class="outline" data-log>查看日志</button><button class="outline" data-input>实际输入</button>' +
    '<button data-folder>' + icon('folder') + '任务目录</button></div><div class="jobs-attach">' +
    '<p data-target></p><div class="row wrap"><button class="primary" data-import>导入结果</button>' +
    '<button class="outline" data-draft>新建重做草稿</button>' +
    '<button class="outline" data-recover hidden>从日志末态新建草稿</button></div></div></section></div>' +
    '<div class="jobs-empty" hidden>' + icon('clock') + '<h2>暂无本机任务</h2>' +
    '<p>在「计算任务」选择步骤，核对输入后提交。</p></div>'
  el.replaceChildren(root)
  const $ = query => root.querySelector(query)
  const list = $('.jobs-list')
  const rows = new Map()
  let jobs = [], current, timer, stopped = false, loading = false, busy = false, directory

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
    const waiting = job.status === 'queued' && !job.cancelRequested
    const upstream = waiting && jobs.find(other => (other.id === job.after || other.id === job.seed) && active(other))
    const reason = upstream ? '等待「' + upstream.name + '」完成' : (job.message || '等待队列调度')
    set('message', waiting ? '等待原因 · ' + reason : job.message || '')
    const title = id => [jobs.find(row => row.id === id)?.name, id].filter(Boolean).join(' · ')
    const fields = [['所属项目', job.project], ['任务编号', job.id],
      ['作业目录', directory && directory.replace(/[\\/]+$/, '') + '\\' + job.id],
      ['资源计划', job.resources && (resourceLabel(job) + ' · ' + describe(job.resources))],
      ['并行上限', job.maxParallel && job.maxParallel + ' 项'], ['提交时间', stamp(job.created)],
      ['开始时间', job.started && stamp(job.started)], ['结束时间', job.finished && stamp(job.finished)],
      ['进程 PID', job.pid], ['等待前置', job.after && title(job.after)], ['检查点源', job.seed && title(job.seed)]]
    const details = fields.filter(([, value]) => value).map(([key, value]) =>
      '<dt>' + key + '</dt><dd>' + escape(value) + '</dd>').join('')
    if ($('dl').innerHTML !== details) $('dl').innerHTML = details
    const pending = active(job)
    $('[data-cancel]').hidden = !pending
    $('[data-cancel]').disabled = !!job.cancelRequested
    $('[data-log]').disabled = $('[data-input]').disabled = ['queued', 'blocked'].includes(job.status)
    $('.jobs-attach').hidden = pending
    $('[data-import]').hidden = !['succeeded', 'failed', 'interrupted'].includes(job.status)
    $('[data-draft]').hidden = job.status === 'succeeded'
    const canRecover = onRecover && ['failed','interrupted'].includes(job.status)
    $('[data-recover]').hidden = !canRecover
    $('[data-draft]').textContent = canRecover ? '从原始输入新建草稿' : '新建重做草稿'
    set('target', '添加到当前项目「' + getProject().name + '」' +
      (job.status === 'succeeded' ? '，导入后请核对关联。' :
        canRecover ? '。末态坐标可能尚未收敛，重做不使用失败检查点，也不会自动运行。' : '，重做只生成草稿。'))
  }

  function render(next) {
    jobs = next.sort((a,b) => b.created - a.created)
    const waiting = jobs.filter(job => job.status === 'queued').length
    const running = jobs.filter(job => job.status === 'running').length
    $('[data-count]').textContent = '本机全部项目　' + jobs.length + ' 项　·　运行中 ' + running + '　·　等待中 ' + waiting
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
        row.innerHTML = '<b></b><span data-state></span><small></small>'
        row.onclick = () => select(jobs.find(entry => entry.id === job.id))
        row.title = job.project + ' · ' + job.name + ' · ' + job.id
        row.querySelector('b').textContent = job.name
        row.querySelector('small').textContent = job.project + ' · ' + stamp(job.created)
        rows.set(job.id, row)
      }
      const label = row.querySelector('[data-state]')
      if (label.textContent !== status(job)) {
        label.dataset.state = job.status
        label.textContent = status(job)
      }
      if (list.children[i] !== row) list.insertBefore(row, list.children[i] || null)
    })
    if (!jobs.length) { current = null; return }
    const selected = jobs.find(job => job.id === current?.id)
    select(selected || jobs.find(job => job.status === 'running') || jobs.find(active) || jobs[0])
    if (!selected) rows.get(current.id).scrollIntoView({block:'nearest'})
  }

  async function refresh() {
    if (stopped || loading) return
    clearTimeout(timer)
    loading = true
    try {
      const [next, status] = await Promise.all([api.list(), api.status().catch(error => ({ error:message(error) }))])
      if (stopped) return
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
          cap.totalMib + ' MiB，空闲 ' + cap.freeMib + ' MiB。仅手动任务并行时可用全部物理核，超过物理核数的单项独占队列。每项另留 256 MiB，自动内存再预留约一成，最低 512 MiB。'
      }
      render(next)
      if (jobs.some(active)) timer = setTimeout(refresh, 2000)
    } catch (error) {
      if (stopped) return
      $('[data-count]').textContent = '队列状态未更新，请刷新重试。'
      $('[role=alert]').textContent = message(error)
    } finally { loading = false }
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
      const file = await (key === 'log' ? api.read(job.id) : api.input(job.id))
      if (stopped || current?.id !== job.id) return
      const dialog = popup(job.name + (key === 'log' ? ' · 日志快照' : ' · 实际输入'),
        '<p>' + escape(file.path) + '</p><pre tabindex="0"></pre>', '<button data-close>关闭</button>', true)
      const text = dialog.querySelector('pre')
      text.textContent = file.text || '文件暂时为空。'
      if (key === 'log') text.scrollTop = text.scrollHeight
    })
  }
  function attach(key, callback) {
    return async job => {
      const project = getProject()
      const file = await api[key](job.id)
      if (stopped || current?.id !== job.id) return
      if (getProject() !== project) return notify('当前项目已更改，请重新选择任务。')
      await callback(file, job)
    }
  }
  action('import', attach('read', onLog))
  action('draft', attach('source', onDraft))
  if (onRecover) action('recover', attach('read', onRecover))
  action('cancel', job => {
    const dialog = popup('取消这项任务？', '<p>' + escape(job.project) + ' · ' + escape(job.name) +
      '</p><p>任务将停止，依赖它的步骤会暂停。已生成的文件可能不完整。</p>',
      '<button data-close>保留任务</button><button class="primary" data-stop>确认取消</button>')
    const stop = dialog.querySelector('[data-stop]')
    stop.onclick = async () => {
      stop.disabled = true
      try { await api.cancel(job.id); dialog.close(); await refresh() }
      catch (error) { dialog.querySelector('[role=alert]').textContent = message(error); stop.disabled = false }
    }
  })
  return { root, refresh, stop() { stopped = true; clearTimeout(timer) } }
}
