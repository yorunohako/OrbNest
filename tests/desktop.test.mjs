import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { parseLog } from '../ui/results.mjs'
import {
  openFiles, openRecent, saveText, recentFiles, windowAction,
  checkSources, finishSelfTest, jobApi
} from '../ui/desktop.mjs'

function desktop(t, invoke) {
  globalThis.window = { __TAURI__: { core: { invoke } } }
  t.after(() => { delete globalThis.window })
  return window
}

test('取消另存为保留原路径，保存失败向调用方传递', async t => {
  const win = desktop(t, (cmd, args) => {
    assert.equal(cmd, 'save_text')
    if (args.path) throw new Error('磁盘空间不足')
    return null
  })
  const original = 'D:/示例/旧.orbp'
  let current = original
  current = await saveText('新.orbp', '新版本') ?? current
  assert.equal(current, original)
  await assert.rejects(saveText('旧.orbp', '新版本', current), /磁盘空间不足/)
  win.__TAURI__.core.invoke = (_, args) => args.path
  assert.equal(await saveText('旧.orbp', '新版本', current), original)
})

test('旧项目另存要求新文件，取消、重名和重试均不能降为原地保存', async t => {
  const calls = []
  desktop(t, (command, args) => {
    calls.push([command, args])
    if (calls.length === 1) return null
    if (calls.length === 2) throw new Error('请选择新文件')
    return 'D:/示例/副本.orbp'
  })
  const name = '副本.orbp', text = '{"version":3}'
  await assert.rejects(saveText(name, text, 'D:/示例/母体.orbp', true), /新文件/)
  await assert.rejects(saveText('test.gjf', text, null, true), /新文件/)
  assert.equal(calls.length, 0)
  assert.equal(await saveText(name, text, null, true), null)
  await assert.rejects(saveText(name, text, null, true), /新文件/)
  assert.equal(await saveText(name, text, null, true), 'D:/示例/副本.orbp')
  for (const call of calls) assert.deepEqual(call, ['save_text', {name, text, path:null, newOnly:true}])
})

test('非法类型在对话框前被拒绝，原始输入不能用路径直接覆盖', async t => {
  let calls = 0
  desktop(t, () => { calls++ })
  await assert.rejects(saveText('file.exe', ''))
  await assert.rejects(saveText('../file.orbp', '{}'))
  await assert.rejects(saveText('a.gjf', '...', 'C:/input.gjf'))
  await assert.rejects(saveText('a.orbp', '{}', 'C:/input.log'))
  await assert.rejects(openRecent('C:/input.log'))
  await assert.rejects(openFiles('all'))
  assert.equal(calls, 0)
})

test('结构可导出 SDF、MOL、XYZ，仅能选择新路径', async t => {
  const calls = []
  desktop(t, (cmd, args) => {
    calls.push([cmd, args])
    return 'D:/导出/' + args.name
  })
  for (const ext of ['SDF', 'mol', 'xyz']) {
    const name = '生成.' + ext
    assert.equal(await saveText(name, '结构'), 'D:/导出/' + name)
    assert.deepEqual(calls.at(-1), ['save_text', {name, text:'结构', path:null}])
    await assert.rejects(saveText(name, '结构', 'D:/原件/' + name), /只有项目/)
  }
  await assert.rejects(saveText('导出.com', '结构'))
  assert.equal(calls.length, 3)
})

test('任务队列只走指定原生接口，输入、日志与草稿分别请求', async t => {
  assert.equal(jobApi.native, false)
  await assert.rejects(jobApi.status(), /桌面/)
  const batch = [{name:'独立测试'}]
  const id = 'test-id'
  const calls = []
  const win = desktop(t, async (cmd, args) => {
    calls.push([cmd, args])
    return cmd === 'job_read' ? {text:args.kind} : cmd
  })
  assert.equal(jobApi.native, true)
  assert.equal(await jobApi.status(), 'job_status')
  assert.equal(await jobApi.choose(), 'job_choose')
  assert.equal(await jobApi.list(), 'job_list')
  const expectedExe = 'X:/mock-engine/g16.exe'
  assert.equal(await jobApi.submit(batch,expectedExe), 'job_submit')
  assert.equal(await jobApi.cancel(id), 'job_cancel')
  assert.equal(await jobApi.remove(id), 'job_delete')
  assert.equal(await jobApi.remove(id,true), 'job_delete')
  assert.equal(await jobApi.removeMany([id,'second']), 'job_delete_many')
  assert.equal(await jobApi.removeMany([id,'second'],true), 'job_delete_many')
  assert.deepEqual(await jobApi.read(id), {text:'log'})
  assert.deepEqual(await jobApi.input(id), {text:'input'})
  assert.deepEqual(await jobApi.source(id), {text:'source'})
  assert.equal(await jobApi.restartPreview(id), 'job_restart_preview')
  assert.equal(await jobApi.folder(id), 'job_folder')
  assert.deepEqual(calls, [
    ['job_status',undefined], ['job_choose',undefined], ['job_list',undefined],
    ['job_submit',{batch,expectedExe}], ['job_cancel',{id}],
    ['job_delete',{id,deleteFiles:false}], ['job_delete',{id,deleteFiles:true}],
    ['job_delete_many',{ids:[id,'second'],deleteFiles:false}],
    ['job_delete_many',{ids:[id,'second'],deleteFiles:true}],
    ['job_read',{id,kind:'log'}], ['job_read',{id,kind:'input'}],
    ['job_read',{id,kind:'source'}], ['job_restart_preview',{id}], ['job_folder',{id}]
  ])
  win.__TAURI__.core.invoke = () => Promise.reject('找不到任务')
  await assert.rejects(jobApi.read(id), error => error instanceof Error && error.message === '找不到任务')
  await assert.rejects(jobApi.restartPreview(id), /找不到任务/)
})

test('打开、最近项目和文件夹导入保留来源，取消时返回空列表', async t => {
  const project = {name:'验证.orbp',path:'D:/验证.orbp',text:'{}'}
  const log = {name:'output.log',path:'D:/job_A/output.log',text:'result'}
  const win = desktop(t, (cmd, args) => {
    if (cmd === 'open_files') return args.kind === 'logFolder' ? [log] : []
    if (cmd === 'recent_files') return [{name:project.name,path:project.path}]
    if (cmd === 'open_recent' && args.path === project.path) return project
    throw new Error('找不到项目')
  })
  assert.deepEqual(await openFiles('structure'), [])
  assert.deepEqual(await openFiles('logFolder'), [log])
  assert.deepEqual(await openRecent((await recentFiles())[0].path), project)
  await assert.rejects(openRecent('D:/missing.orbp'), /找不到项目/)
  win.__TAURI__.core.invoke = () => []
  assert.deepEqual(await recentFiles(), [])
})

test('点击关闭交给系统请求，取消、保存失败和重复请求不会销毁窗口', async t => {
  const events = []
  const win = desktop(t, (cmd, args) => { events.push([cmd, args?.action]) })
  await windowAction('close')
  assert.deepEqual(events, [['window_action','close']])
  win.requestClose = async () => false
  await win.__orbNestRequestClose()
  win.requestClose = async () => { throw new Error('保存失败') }
  await assert.rejects(win.__orbNestRequestClose(), /保存失败/)
  assert.equal(events.length, 1)
  win.requestClose = async () => true
  await Promise.all([win.__orbNestRequestClose(), win.__orbNestRequestClose()])
  assert.deepEqual(events.slice(1), [['close_confirmed',undefined]])
  await assert.rejects(windowAction('destroy'))
  await assert.rejects(finishSelfTest({ok:true}))
})

test('复核只传路径和摘要，项目内被改过的焓值按已核验原文恢复', async t => {
  const text = ' SCF Done: E(UB3LYP) = -11.2 A.U.\n Sum of electronic and thermal Enthalpies= -11.19\n Normal termination of Gaussian 16'
  const digest = createHash('sha256').update(text).digest('hex')
  const records = ['A.log', 'B.log'].map(source => ({
    ...parseLog(text,source),digest,active:true,review:'保留',branch:'A'
  }))
  records[0].enthalpy = records[0].steps[0].enthalpy = -999
  records.push({source:'C.log', available:true})
  records.push({source:'bad.orbp', digest, available:true})
  const calls = []
  desktop(t, async (cmd, args) => {
    calls.push([cmd,args])
    return args.source === 'A.log' ? text : null
  })
  const result = await checkSources(records)
  assert.deepEqual(calls, [
    ['verified_log', {source:'A.log',digest}],
    ['verified_log', {source:'B.log',digest}]
  ])
  assert.deepEqual(result.map(r => r.available), [true,false,false,false])
  assert.equal(result[0].enthalpy, -11.19)
  assert.equal(result[0].steps[0].enthalpy, -11.19)
  assert.equal(result[0].review, '保留')
  assert.equal(result[0].active, true)
  assert.equal(records[0].enthalpy, -999)
  assert.equal(records[1].available, true)
})

test('浏览器按作业目录区分同名日志，保留 GJF 原文并能复核日志', async t => {
  const file = (name, path, text) => Object.assign(new File([text],name), {webkitRelativePath:path})
  const first = file('output.log', '研究/A/output.log', '\ufeffabc')
  const second = file('output.log', '研究/B/output.log', 'xyz')
  let selection = [first,second,file('data.chk','研究/B/data.chk','ignored')]
  globalThis.document = {createElement: () => ({
    click() {
      this.files = selection
      if (selection.length) this.onchange()
      else this.oncancel()
    }
  })}
  t.after(() => { delete globalThis.document })
  const opened = await openFiles('logFolder')
  assert.deepEqual(opened.map(x => [x.path,x.text]), [['研究/A/output.log','abc'], ['研究/B/output.log','xyz']])
  const digest = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
  const records = opened.map(({path,text}) => ({...parseLog(text,path),digest}))
  assert.deepEqual((await checkSources(records)).map(x => x.available), [true,false])
  selection = [file('in.gjf','','\ufeff# hf\r\n\r\n')]
  assert.equal((await openFiles('structure'))[0].text, '\ufeff# hf\r\n\r\n')
  selection = [file('in.XYZ','','1\natom\nHe 0 0 0\n')]
  assert.equal((await openFiles('structure'))[0].text, '1\natom\nHe 0 0 0\n')
  selection = []
  assert.deepEqual(await openFiles('project'), [])
})
