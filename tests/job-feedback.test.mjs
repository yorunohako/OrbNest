import test from 'node:test'
import assert from 'node:assert/strict'
import { createJobFeedback } from '../ui/job-feedback.mjs'
import { createFeed } from '../ui/island.mjs'

const draft = { project:'水', projectId:'water', name:'优化', stepId:'opt' }
const job = (id, status, extra) => ({...draft, id, status, ...extra})

function setup(getProject = () => draft) {
  const events = [], viewed = [], forgotten = []
  const feed = createFeed()
  const island = {
    push(event) { events.push(event); feed.push(event,events.length) },
    forget(key) { forgotten.push(key); feed.drop(event => event.key === key) },
    has:key => feed.entries.some(event => event.key === key),
    update:feed.update
  }
  const feedback = createJobFeedback(island, id => viewed.push(id), getProject)
  return { ...feedback, events, viewed, forgotten, feed }
}

test('初次读取旧队列与重复刷新保持安静，忽略顺序和消息变化', () => {
  const {observe,events} = setup()
  const jobs = ['queued','running','succeeded','cancelled','failed','interrupted','blocked']
    .map(status => job(status,status))
  observe(jobs)
  observe(jobs.toReversed().map(row => ({...row,message:'队列消息更新'})))
  assert.deepEqual(events,[])
  observe([job('queued','running')])
  assert.equal(events.length,1)
  assert.equal(events[0].state,'info')
  assert.match(events[0].text,/运行中/)
  observe([job('queued','queued')])
  observe([job('queued','running')])
  assert.equal(events.length,1)
})

test('提交成功只代表入队，首个列表中的快速结束仍能播报一次', async () => {
  const {submit,observe,events,viewed} = setup()
  const ack = Promise.withResolvers()
  const sending = submit([draft],() => ack.promise)
  assert.equal(events.length,1)
  assert.equal(events[0].state,'pending')
  assert.equal(events[0].run,undefined)
  ack.resolve([job('new','queued')])
  await sending
  assert.equal(events[1].key,events[0].key)
  assert.equal(events[1].kind,'submit')
  assert.equal(events[1].state,'success')
  assert.match(events[1].text,/已入队/)
  assert.doesNotMatch(events[1].text,/完成|已结束/)
  const list = [job('old','failed'),job('new','succeeded',{message:'正常结束，检查点不可继承'})]
  observe(list)
  observe(list)
  assert.equal(events.length,3)
  assert.equal(events[2].kind,'result')
  assert.equal(events[2].state,'success')
  assert.match(events[2].detail,/检查点不可继承/)
  events[2].run()
  assert.deepEqual(viewed,['new'])
})

test('提交失败保留原始错误，重试沿用同一反馈；缺失或重复回执不宣称入队', async () => {
  const {submit,events} = setup()
  const failure = Error('空间不足')
  await assert.rejects(submit([draft],() => { throw failure }),error => error === failure)
  assert.equal(events.at(-1).state,'failure')
  assert.match(events.at(-1).detail,/空间不足/)
  await submit([draft],() => [job('retry','queued')])
  assert.equal(new Set(events.map(event => event.key)).size,1)
  assert.equal(events.at(-1).state,'success')
  const batch = [draft,{...draft,stepId:'freq'}]
  const one = job('only','queued')
  for (const receipt of [null,[one],[one,one],[draft,draft]]) {
    await submit(batch,() => receipt)
    assert.equal(events.at(-1).state,'failure')
    assert.match(events.at(-1).text,/待核对/)
  }
})

test('重启轮询先看到终态，晚到的入队回执只清除提交中的提示', async () => {
  const {observe,submit,events,forgotten} = setup()
  observe([])
  const ack = Promise.withResolvers()
  const restart = {...draft,restartFrom:'original'}
  const sending = submit([restart],() => ack.promise)
  observe([job('new','succeeded')])
  ack.resolve([job('new','queued',restart)])
  await sending
  assert.equal(events.at(-1).kind,'result')
  assert.deepEqual(forgotten,[events[0].key])
  observe([job('new','succeeded')])
  assert.equal(events.filter(event => event.kind === 'result').length,1)
})

test('整批入队、运行后分拆为完成和异常，逐条关闭时不会重新显示早先的阶段', async () => {
  const {submit,observe,feed,viewed} = setup()
  await submit([draft,{...draft,stepId:'freq'}],() => [job('a','queued'),job('b','queued')])
  assert.match(feed.entries[0].text,/2项入队/)
  observe([job('a','running'),job('b','running')])
  assert.equal(feed.entries.length,1)
  assert.match(feed.entries[0].text,/2项运行中/)
  const end = [job('a','succeeded'),job('b','failed')]
  observe(end)
  assert.equal(feed.entries.length,2)
  const [done,failed] = feed.entries
  assert.match(done.text,/计算完成/)
  assert.match(failed.text,/计算异常/)
  failed.run()
  feed.drop(event => event === failed)
  assert.equal(feed.visible().at(-1),done)
  done.run()
  assert.deepEqual(viewed,['b','a'])
  feed.drop(event => event === done)
  observe(end)
  assert.deepEqual(feed.entries,[])
})

test('入队回执迟于部分作业开始，仍然排队的作业保留独立的查看目标', async () => {
  const {submit,observe,feed,viewed} = setup()
  observe([])
  const ack = Promise.withResolvers()
  const sending = submit([draft,{...draft,stepId:'freq'}],() => ack.promise)
  observe([job('a','running'),job('b','queued')])
  ack.resolve([job('a','queued'),job('b','queued')])
  await sending
  assert.equal(feed.entries.length,2)
  const queued = feed.entries.find(event => event.kind === 'submit')
  assert.match(queued.text,/已入队/)
  assert.equal(queued.count,1)
  queued.run()
  assert.deepEqual(viewed,['b'])
})

test('批内取消受理即修订运行组的动作和人数，其他作业沿用原到期时间', async () => {
  const {observe,cancel,feed,viewed} = setup()
  const a = job('a','running',{name:'甲'}), b = job('b','running',{name:'乙'})
  observe([])
  observe([a,b])
  const original = feed.entries[0]
  await cancel(a,async () => {})
  const [remaining,request] = feed.entries
  assert.equal(remaining.count,1)
  assert.equal(remaining.until,original.until)
  assert.notEqual(remaining.token,original.token)
  assert.doesNotMatch(remaining.detail,/甲/)
  assert.match(remaining.text,/运行中/)
  assert.match(request.text,/正在取消/)
  remaining.run()
  request.run()
  assert.deepEqual(viewed,['b','a'])
  observe([job('a','cancelled'),b])
  assert.equal(feed.entries.length,2)
  assert.equal(feed.entries[0],remaining)
  assert.equal(feed.entries[1].id,request.id)
  assert.match(feed.entries[1].text,/已取消/)
})

test('取消请求成功后等到停止回执才显示已取消，轮询中的相同请求不重复', async () => {
  const {observe,cancel,events} = setup()
  const running = job('a','running')
  observe([running])
  await cancel(running,async () => {})
  assert.equal(events.length,1)
  assert.equal(events[0].state,'success')
  assert.match(events[0].text,/正在取消/)
  assert.doesNotMatch(events[0].text,/已取消/)
  observe([running])
  observe([{...running,cancelRequested:true}])
  assert.equal(events.length,1)
  const end = job('a','cancelled',{cancelRequested:true})
  observe([end])
  observe([end])
  assert.equal(events.length,2)
  assert.equal(events[1].key,events[0].key)
  assert.equal(events[1].kind,'cancel')
  assert.equal(events[1].state,'info')
  assert.match(events[1].text,/已取消/)
})

test('取消失败不中断后续观察，迟到的取消答复不能覆盖正常结束', async () => {
  const {observe,cancel,events} = setup()
  const running = job('a','running')
  observe([running])
  await assert.rejects(cancel(running,async () => { throw Error('请求被拒绝') }),/请求被拒绝/)
  assert.equal(events[0].state,'failure')
  assert.match(events[0].detail,/请求被拒绝/)
  const ack = Promise.withResolvers()
  const sending = cancel(running,() => ack.promise)
  observe([job('a','succeeded')])
  ack.resolve()
  await sending
  observe([running])
  observe([job('a','succeeded')])
  assert.deepEqual(events.map(event => event.kind),['cancel','result'])
  assert.equal(events[1].state,'success')
})

test('取消按作业编号防重复，失败可重试，受理后旧快照不能解锁', async () => {
  const {observe,cancel,cancelling} = setup()
  const a = job('a','running'), b = job('b','queued')
  const calls = []
  observe([a,b])
  const ack = Promise.withResolvers()
  const pending = cancel(a,() => { calls.push('a'); return ack.promise })
  assert.equal(cancelling('a'),true)
  assert.equal(cancelling('b'),false)
  await cancel({...a},() => calls.push('duplicate'))
  await cancel(b,() => calls.push('b'))
  assert.deepEqual(calls,['a','b'])
  ack.reject(Error('请求被拒绝'))
  await assert.rejects(pending,/请求被拒绝/)
  assert.equal(cancelling('a'),false)
  await cancel(a,() => calls.push('retry'))
  observe([a,b])
  assert.equal(cancelling('a'),true)
  await cancel(a,() => calls.push('late'))
  observe([job('a','cancelled'),b])
  await assert.rejects(cancel(a,() => calls.push('ended')),/已结束/)
  assert.deepEqual(calls,['a','b','retry'])
})

test('同轮结束按状态合并，项目同名时保留归属，受阻与中断、失败分别说明', () => {
  const {observe,events,viewed} = setup()
  const records = [
    job('a','succeeded'),job('b','succeeded',{projectId:'other'}),
    job('c','blocked',{message:'上游未通过核验'}),
    job('d','failed',{project:'甲烷',message:'进程异常'}),
    job('e','interrupted',{project:'',projectId:null,message:'队列被中断'})
  ]
  observe(records.map(row => ({...row,status:'queued'})))
  observe(records)
  observe(records)
  assert.equal(events.length,4)
  const [done,blocked,failed,interrupted] = events
  assert.equal(done.count,2)
  assert.match(done.text,/多项完成.*多个项目/)
  assert.equal(done.caption,'多项完成')
  assert.match(done.detail,/计算完成 2 项[\s\S]*water[\s\S]*other/)
  assert.equal(blocked.kind,'result')
  assert.equal(blocked.state,'blocked')
  assert.match(blocked.detail,/上游未通过核验/)
  assert.equal(failed.state,'failure')
  assert.match(failed.text,/甲烷/)
  assert.match(failed.detail,/进程异常/)
  assert.equal(interrupted.state,'failure')
  assert.match(interrupted.text,/任务待核.*项目待核对/)
  assert.match(interrupted.detail,/计算中断/)
  assert.equal(interrupted.action,'查看')
  interrupted.run()
  assert.deepEqual(viewed,['e'])
})

test('按反馈到达时的项目编号判断归属，改名仍属本项目，同名副本不能混用', () => {
  let current = draft
  const {observe,events} = setup(() => current)
  observe([job('a','running'),job('b','queued')])
  current = {...draft,project:'水分子'}
  observe([job('a','succeeded'),job('b','queued')])
  assert.match(events[0].text,/^计算完成/)
  current = {...draft,projectId:'copy'}
  observe([job('a','succeeded'),job('b','blocked')])
  assert.match(events[1].text,/^他项受阻.*水/)
  assert.match(events[1].detail,/依赖受阻.*\n.*water/)
})

test('删除反馈区分只删记录和回收目录，部分失败保留原始数量和处理说明', async () => {
  const {erase,events,viewed} = setup()
  const rows = [job('a','succeeded'),job('b','failed')]
  const partial = Error('已删除 1 条记录，未删除 1 条。作业 b 的目录已移入回收站，记录仍保留。')
  await assert.rejects(erase(rows,true,() => { throw partial }),error => error === partial)
  const error = events[0]
  assert.equal(error.state,'failure')
  assert.match(error.text,/已删 1 条，未删 1 条/)
  assert.ok(error.detail.includes(partial.message))
  await erase([rows[1]],false,async () => {})
  assert.match(events[1].text,/已删除 1 条记录/)
  assert.match(events[1].detail,/本地计算文件已保留/)
  await erase([job('c','succeeded')],true,async () => {})
  assert.match(events[2].detail,/如存在，已移至回收站/)
  for (const event of events) {
    assert.equal(event.kind,'erase')
    assert.equal(event.action,'查看')
    event.run()
  }
  assert.deepEqual(viewed,[null,null,null])
})

test('合并错误中单删一项，原位更正数量、项目和查看目标；删空后移除整组', async () => {
  const {observe,erase,feed,viewed} = setup()
  const a = job('a','failed',{name:'任务甲',message:'甲异常'})
  const b = job('b','failed',{name:'任务乙',projectId:'other',project:'乙',message:'乙异常'})
  observe([])
  observe([a,b])
  const original = feed.entries[0]
  assert.equal(original.count,2)
  await erase([a],false,async () => {})
  const [remaining,removed] = feed.entries
  assert.equal(removed.kind,'erase')
  assert.notEqual(remaining.token,original.token)
  assert.equal(remaining.count,1)
  assert.match(remaining.text,/^他项异常.*乙/)
  assert.equal(remaining.caption,'他项异常')
  assert.doesNotMatch(remaining.detail,/甲/)
  assert.match(remaining.detail,/乙异常/)
  remaining.run()
  assert.deepEqual(viewed,['b'])
  await erase([b],false,async () => {})
  assert.ok(feed.entries.every(event => event.kind === 'erase'))
})

test('分两次报错后批量删除，两组错误都清除，已关闭的错误不复活', async () => {
  const {observe,erase,feed} = setup()
  const [a,b,c,d] = ['a','b','c','d'].map(id => job(id,'failed'))
  observe([])
  observe([a])
  observe([a,b])
  observe([a,b,c,d])
  assert.equal(feed.entries.length,3)
  feed.drop(event => event.count === 2)
  await erase([a,b,c],false,async () => {})
  observe([d])
  assert.deepEqual(feed.entries.map(event => event.kind),['erase'])
})

test('部分删除失败按实际刷新结果修订原组，原始回收失败说明保留在前', async () => {
  const {observe,erase,feed,viewed} = setup()
  const rows = [job('a','interrupted'),job('b','interrupted')]
  const reason = '已删除 1 条记录，未删除 1 条。回收站不可用。'
  observe([])
  observe(rows)
  await assert.rejects(erase(rows,true,async () => { throw Error(reason) }),/回收站不可用/)
  assert.equal(feed.entries[0].count,2)
  observe([rows[1]])
  const [remaining,error] = feed.entries
  assert.equal(remaining.count,1)
  remaining.run()
  assert.deepEqual(viewed,['b'])
  assert.equal(error.kind,'erase')
  assert.equal(error.state,'failure')
  assert.equal(error.caption,'已删1条，1条未删')
  assert.ok(error.detail.includes(reason))
  observe([])
  assert.deepEqual(feed.entries,[error])
})
