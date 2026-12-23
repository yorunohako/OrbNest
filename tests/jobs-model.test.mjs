import test from 'node:test'
import assert from 'node:assert/strict'
import { createProject, editStep, validateProject } from '../ui/flow.mjs'
import { workspaceProject } from '../ui/workspace-project.mjs'
import { parseGjf } from '../ui/gjf.mjs'
import { jobApi } from '../ui/desktop.mjs'
import { affectedBranch, branchDrafts, jobExplanation, planRelation, restartDraft, removalChoices } from '../ui/jobs.mjs'

const step = {id:'child',parentId:'root'}
const parent = {key:'step-1',label:'母体',step:{id:'root'}}
const project = '模拟项目'
const history = {id:'previous',project,name:'旧步骤',stepId:'root',status:'succeeded',checkpointReady:true}
const job = {id:'failed',project,name:'优化',stepId:'root',status:'failed',restartable:true}
const input = '%nprocshared=1\n%mem=512MB\n%chk=state.chk\n#p HF/STO-3G Opt=Restart SCF=Tight\n\n'
const preview = {sourceId:'failed',method:'HF/STO-3G',input}
const source = '#p HF/STO-3G Opt\n\nHe\n\n0 1\nHe 0 0 0\n\n'
const raw = '%oldchk=old.chk\n%chk=new.chk\n#p HF/STO-3G Geom=AllCheck Guess=Read\n\n'
const items = [
  {id:'leaf',project,name:'频率',stepId:'last',status:'blocked',seed:'checkpoint',after:'checkpoint'},
  {id:'other',project,name:'独立',stepId:'other',status:'succeeded'},
  {id:'checkpoint',project,name:'检查点',stepId:'child',status:'blocked',seed:'failed',after:'failed'},
  {id:'unrelated',project,name:'其他受阻',stepId:'x',status:'blocked',after:'other'},
  {id:'wait',project,name:'仅等待',stepId:'plain',status:'blocked',after:'failed'},
  job
]
const relation = (extra={}) => planRelation({project,step,parent,seedParent:parent,wait:true,...extra})

test('全选范围排除未结束任务及其所有上游，独立和已结束的重启动作可选', () => {
  const queued={id:'q',status:'queued',restartFrom:'leaf'}
  const unknown={id:'unknown',status:'unknown',seed:'unrelated'}
  const rows=[...items,queued,unknown]
  assert.deepEqual([...removalChoices(rows)],['wait'])
  assert.deepEqual(removalChoices([...rows].reverse()),new Set(['wait']))
  assert.deepEqual(removalChoices([...items,{...queued,status:'succeeded'}]),new Set([...items.map(row=>row.id),'q']))
})

test('仅等待只排顺序，独立运行无依赖，读取检查点显式指定来源步骤', () => {
  assert.deepEqual(relation(), {after:'step-1',seed:null})
  assert.deepEqual(relation({wait:false}), {after:null,seed:null})
  assert.deepEqual(relation({reads:true,seed:'step-1'}), {after:'step-1',seed:'step-1',seedStepId:'root'})
  assert.throws(() => relation({reads:true}), /请选择|选择检查点/)
  assert.throws(() => relation({reads:true,seed:'step-1',seedParent:null}), /来源/)
  assert.throws(() => relation({reads:true,seed:'step-1',seedParent:{...parent,step:{id:'sibling'}}}), /来源|分支/)
  assert.deepEqual(relation({reads:true,seed:'previous',history,wait:false}),
    {after:null,seed:'previous',seedStepId:'root'})
})

test('拒绝同名兄弟分支、跨项目、失效或未成功的检查点', () => {
  for (const change of [{stepId:'sibling'},{project:'other'},{id:'stale'},
    {checkpointReady:false},{checkpointReady:undefined},{checkpointIssue:'未收敛'},{status:'interrupted'}]) {
    assert.throws(() => relation({reads:true,seed:history.id,history:{...history,...change}}), /检查点|分支|未收敛/)
  }
})

test('检查点跟随项目 ID，首次保存和改名不丢失，同名副本不混用', () => {
  const projectId = '74a25b43-ce62-4907-b383-b2da224ea68b'
  const old = {...history,projectId}
  const select = (record, extra={}) => relation({projectId,reads:true,seed:record.id,history:record,...extra})
  assert.equal(select(old,{project:'保存后的新标题'}).seed,old.id)
  assert.throws(() => select(old,{projectId:'badbab44-7182-4127-a641-db344fbee632',legacyProjectName:project}), /来源/)
  assert.throws(() => select(old,{projectId:undefined}), /来源/)
  assert.throws(() => select(history), /来源/)
  const migrated = {project:'更名',legacyProjectName:project}
  assert.deepEqual(select(history,migrated),{after:'step-1',seed:history.id,seedStepId:'root',legacyProjectName:project})
  assert.throws(() => select(history,{...migrated,legacyProjectName:'其他项目'}), /来源/)
  assert.throws(() => select(history,{...migrated,step:{id:'child'}}), /来源|分支/)
  assert.throws(() => select({...history,checkpointReady:false},migrated), /核验/)
  assert.equal(select(history,{...migrated,step:{id:'root'}}).seed,history.id)
  assert.equal(select(history,{...migrated,step:{id:'retry',recovery:{seedStepId:'root'}}}).seed,history.id)
})

test('Opt 重启沿用原项目 ID，复制受阻分支按项目 ID 和实际任务链过滤', () => {
  const projectId = '74a25b43-ce62-4907-b383-b2da224ea68b'
  const root = {...job,projectId}
  const rows = [root, {...items[2],project:'改名',projectId}, {...items[0],projectId},
    {...items[4],projectId:'badbab44-7182-4127-a641-db344fbee632'}, {...items[4],id:'legacy'}]
  assert.deepEqual(affectedBranch(rows,job.id).map(j=>j.id),['failed','checkpoint','leaf'])
  assert.equal(restartDraft(root,rows,preview).projectId,projectId)
})

test('等待、文件核验受阻和资源不足各自给出原因', () => {
  const queued = {status:'queued',after:'failed'}
  assert.match(jobExplanation(queued,[{...job,status:'running'}]), /等待.*优化.*本步/)
  assert.match(jobExplanation({...queued,seed:'failed'},[{...job,status:'running'}]), /检查点/)
  assert.match(jobExplanation({status:'queued',message:'空闲内存不足'},[]), /等待原因.*空闲内存/)
  assert.match(jobExplanation({status:'blocked',message:'检查点已变化',seed:job.id},items), /受阻.*检查点已变化/)
  const replaced = items.map(row=>row.id===job.id ? {...job,status:'succeeded',checkpointReady:false} : row)
  assert.deepEqual(affectedBranch(replaced,job.id).map(row=>row.id),['failed','checkpoint','leaf'])
})

test('按队列依赖取受影响分支，缺失原文时不产生部分草稿，原历史保持不变', async () => {
  const before = structuredClone(items)
  const branch = affectedBranch(items,job.id)
  assert.deepEqual(branch.map(j=>j.id),['failed','checkpoint','wait','leaf'])
  assert.deepEqual(affectedBranch(items,'checkpoint').map(j=>j.id),['checkpoint','leaf'])
  const read = async id => ({text:['failed','wait'].includes(id) ? source : raw})
  const parse = file => {
    const mol = parseGjf(file.text).mol || {atoms:[],bonds:[]}
    return {...createProject(project,mol).steps[0],raw:file.text,rawEdited:true}
  }
  const drafts = await branchDrafts(branch,items,read,parse)
  assert.equal(new Set(drafts.map(d=>d.id)).size,4)
  assert.equal(drafts[0].raw,source)
  assert.equal(drafts[1].raw,raw)
  assert.equal(drafts[1].recovery.seedId,drafts[0].id)
  assert.equal(drafts[1].recovery.seedStepId,drafts[0].id)
  assert.equal(drafts[2].recovery.afterId,drafts[0].id)
  assert.equal(drafts[2].recovery.seedId,null)
  assert.equal(drafts[3].recovery.seedId,drafts[1].id)
  assert.equal(drafts[1].recovery.jobId,'checkpoint')
  assert.deepEqual(items,before)
  const restored = validateProject(JSON.parse(JSON.stringify(workspaceProject({...createProject(project,drafts[0].mol),
    steps:drafts, activeId:drafts[0].id}))))
  assert.deepEqual(restored.steps[1].recovery,drafts[1].recovery)
  const copy = editStep(restored,{type:'copy',id:drafts[1].id})
  assert.equal(copy.steps.find(step=>step.id===copy.activeId).recovery,undefined)
  assert.deepEqual(restored.steps[1].recovery,drafts[1].recovery)
  await assert.rejects(branchDrafts(branch,items,async id=>{
    if(id==='leaf') throw Error('归档已变更')
    return read(id)
  },parse),/归档已变更/)
})

test('常规 Opt 恢复只按核验后的预览原文生成一个新请求，不改历史和资源', () => {
  const before = structuredClone(job)
  const draft = restartDraft(job,items,preview)
  assert.equal(draft.input,input)
  assert.equal(draft.restartFrom,job.id)
  assert.equal(draft.project,job.project)
  assert.equal(draft.stepId,job.stepId)
  assert.equal(draft.after,null)
  assert.equal(draft.seed,null)
  assert.equal(draft.allocation,undefined)
  assert.equal(draft.manualAllocation,undefined)
  assert.deepEqual(job,before)
  for (const status of ['queued','running','succeeded','blocked'])
    assert.throws(()=>restartDraft({...job,status},items,preview))
  for (const change of [{sourceId:'other'},{method:'B3LYP/6-31G(d)'},
    {input:input.replace('Opt=Restart','IRC=Restart')},{input:input+'--Link1--\n#p HF/STO-3G Opt\n'},
    {input:input+'unexpected title\n\n0 1\nHe 0 0 0\n\n'}])
    assert.throws(()=>restartDraft(job,items,{...preview,...change}))
  assert.throws(()=>restartDraft({...job,restartable:false},items,preview))
  assert.throws(()=>restartDraft(job,[...items,{restartFrom:job.id}],preview),/已.*重启|重复/)
})

test('桌面桥接预览仅核对指定来源，手动确认后按原文提交给指定程序', async t => {
  const calls = []
  const original = globalThis.window
  t.after(() => {
    if (original === undefined) delete globalThis.window
    else globalThis.window = original
  })
  globalThis.window = {__TAURI__:{core:{invoke:async (command,args) => {
    calls.push([command,args])
    if (command === 'job_restart_preview') return preview
    if (command === 'job_submit') return [{...args.batch[0],id:'new',status:'queued'}]
    throw Error('出现意外命令')
  }}}}
  const data = await jobApi.restartPreview(job.id)
  assert.deepEqual(calls,[['job_restart_preview',{id:job.id}]])
  const draft = restartDraft(job,items,data)
  const result = await jobApi.submit([draft],'mock.exe')
  assert.equal(calls.length,2)
  assert.deepEqual(calls[1],['job_submit',{batch:[draft],expectedExe:'mock.exe'}])
  assert.equal(result[0].input,input)
  assert.equal(result[0].restartFrom,job.id)
})
