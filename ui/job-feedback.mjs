// 桌面队列的回执和已有列表快照是唯一的数据源。不要为提示调用 job_list，
// 该调用可能唤醒等待中的作业。
const phases = {
  queued:      ['submit', 'success', '已入队',   '入队'],
  running:     ['result', 'info',    '运行中',   '运行中'],
  cancelling:  ['cancel', 'success', '正在取消', '取消中'],
  cancelled:   ['cancel', 'info',    '已取消',   '已取消'],
  succeeded:   ['result', 'success', '计算完成', '完成'],
  failed:      ['result', 'failure', '计算异常', '异常'],
  interrupted: ['result', 'failure', '计算中断', '中断'],
  blocked:     ['result', 'blocked', '依赖受阻', '受阻']
}

function phaseOf(job) {
  if (job.cancelRequested && (job.status === 'queued' || job.status === 'running')) return 'cancelling'
  return Object.hasOwn(phases, job.status) ? job.status : null
}

function canAdvance(from, to) {
  if (!from) return true
  if (from === to || to === 'queued') return false
  if (from === 'queued' || from === 'running') return true
  return from === 'cancelling' && to !== 'running'
}

const jobKey = rows => 'job:' + rows.map(row => row.id).sort().join(',')
const reason = error => error?.message || String(error)

function owner(job) {
  return job.project ? '「' + job.project + '」' : '项目待核对'
}

function describe(job, withMessage) {
  const project = job.projectId ? owner(job) + ' · ' + job.projectId : owner(job) + '（无项目编号，请核对）'
  return [project, job.name, job.id, withMessage && job.message].filter(Boolean).join(' · ')
}

export function createJobFeedback(island, view, getProject) {
  let known = new Map()
  let initialized = false
  const groups = new Map(), sending = new Set()
  const cancelling = id => sending.has(id) || known.get(id) === 'cancelling'

  function makeEvent(rows, key, kind, state, text, note, withMessage = false) {
    const first = rows[0]
    const oneProject = rows.every(row => row.projectId === first.projectId && row.project === first.project)
    const id = kind === 'erase' ? null : first.id
    const event = {kind, state, key, count:rows.length,caption:text,
      text:text + ' · ' + (oneProject ? owner(first) : '多个项目'),
      detail:[note, ...rows.map(row => describe(row,withMessage))].filter(Boolean).join('\n')}
    if (state !== 'pending' && state !== 'blocked') {
      event.action = '查看'
      event.run = () => view(id)
    }
    return event
  }

  function groupEvent(key, {phase, rows, note}) {
    const [kind, state, text, short] = phases[phase]
    const current = getProject()?.projectId
    const local = rows.filter(row => row.projectId === current).length
    const complete = text + (rows.length > 1 ? ' ' + rows.length + ' 项' : '')
    let caption = text
    if (!current || rows.some(row => !row.projectId)) caption = '任务待核'
    else if (!local) caption = '他项' + short
    else if (local < rows.length) caption = '多项' + short
    else if (rows.length > 1) caption = rows.length + '项' + short
    if (caption !== complete) note = [complete,note].filter(Boolean).join('\n')
    return makeEvent(rows,key,kind,state,caption,note,phase !== 'queued')
  }

  function changed(phase, rows, key = jobKey(rows), note = '') {
    const members = rows.map(({id,project,projectId,name,message}) => ({id,project,projectId,name,message}))
    const group = {phase,rows:members,note}
    groups.set(key,group)
    island.push(groupEvent(key,group))
  }

  // 同一批作业可分别推进或删除。只修订仍在岛内、仍处于该阶段的成员。
  function reconcile() {
    for (const [key, group] of groups) {
      if (!island.has(key)) { groups.delete(key); continue }
      const remaining = group.rows.filter(row => known.get(row.id) === group.phase)
      if (remaining.length === group.rows.length) continue
      if (!remaining.length) {
        groups.delete(key)
        island.forget(key)
      } else {
        group.rows = remaining
        island.update(key,groupEvent(key,group))
      }
    }
  }

  // 首次读取只建立基线，切走任务中心后仍能辨认已经观察到的作业。
  function observe(rows) {
    const next = new Map(), transitions = new Map()
    for (const row of rows) {
      const phase = phaseOf(row)
      if (!row.id || !phase) continue
      const prior = known.get(row.id)
      if (!canAdvance(prior,phase)) {
        next.set(row.id,prior)
        continue
      }
      next.set(row.id,phase)
      if ((!initialized && !prior) || phase === 'queued') continue
      if (!transitions.has(phase)) transitions.set(phase,[])
      transitions.get(phase).push(row)
    }
    known = next
    initialized = true
    // 先接续同一组的动作（如取消中变为已取消），再清理已拆分的旧组。
    for (const [phase, jobs] of transitions) changed(phase,jobs)
    reconcile()
  }

  async function submit(batch, send) {
    const first = batch[0]
    const key = 'submit:' + JSON.stringify([first.projectId || first.project, batch.map(job => job.restartFrom || job.stepId)])
    groups.delete(key)
    island.push(makeEvent(batch,key,'submit','pending','正在提交'))
    let rows
    try { rows = await send() }
    catch (error) {
      island.push(makeEvent(batch,key,'submit','failure','提交失败',reason(error)))
      throw error
    }
    if (!Array.isArray(rows) || rows.length !== batch.length || new Set(rows.map(row => row?.id)).size !== rows.length ||
        rows.some(row => !row?.id || row.status !== 'queued')) {
      island.push(makeEvent(batch,key,'submit','failure','提交待核对','未收到完整的入队回执，请先查看任务中心，避免重复提交。'))
      return
    }
    // 重启提交时，轮询有可能比入队回执更早看见新作业。
    for (const row of rows) if (!known.has(row.id)) known.set(row.id,'queued')
    reconcile()
    const queued = rows.filter(row => known.get(row.id) === 'queued')
    if (!queued.length) return island.forget(key)
    const restart = first.restartFrom ? 'Opt 重启 · 原作业与受阻下游保持不变。' : ''
    changed('queued',queued,key,restart)
  }

  async function cancel(job, send) {
    if (cancelling(job.id)) return
    const pending = () => ['queued','running'].includes(known.get(job.id))
    if (!pending()) throw Error('任务已结束或记录已变化，请刷新任务中心。')
    sending.add(job.id)
    try { await send() }
    catch (error) {
      if (pending()) island.push(makeEvent([job],jobKey([job]),'cancel','failure','取消失败',reason(error)))
      throw error
    } finally { sending.delete(job.id) }
    // 取消接口只确认收到指令。真正停止、正常结束或失败都以列表为准。
    if (!pending()) return
    known.set(job.id,'cancelling')
    changed('cancelling',[{...job,message:'已请求取消，等待队列确认。'}])
    reconcile()
  }

  async function erase(rows, recycle, send) {
    const key = 'erase:' + jobKey(rows)
    try { await send() }
    catch (error) {
      const detail = reason(error)
      // 批量回收可能部分成功，且目录与记录的处理结果可能不同。
      const counts = detail.match(/^已删除 (\d+) (?:条记录|项)，未删除 (\d+) (?:条|项)。/)
      const matched = counts && Number(counts[1]) + Number(counts[2]) === rows.length
      const text = matched ? '已删 ' + counts[1] + ' 条，未删 ' + counts[2] + ' 条' : '删除未完成'
      const failure=makeEvent(rows,key,'erase','failure',text,detail)
      // Keep the negative outcome legible at the trailing edge of a split island.
      if (matched) failure.caption='已删'+counts[1]+'条，'+counts[2]+'条未删'
      island.push(failure)
      throw error
    }
    for (const row of rows) known.delete(row.id)
    reconcile()
    island.push(makeEvent(rows,key,'erase','success','已删除 ' + rows.length + ' 条记录',
      recycle ? '原作业目录如存在，已移至回收站。项目和外部原件已保留。' : '项目和本地计算文件已保留。'))
  }

  return { observe, submit, cancel, cancelling, erase }
}
