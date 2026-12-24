import { test } from 'node:test'
import assert from 'node:assert/strict'
import { island } from '../ui/island.mjs'
import { openFiles, saveImage, saveText } from '../ui/desktop.mjs'

function capture(t, invoke) {
  const events = []
  t.mock.method(island, 'push', event => events.push(event))
  if (invoke) {
    globalThis.window = {__TAURI__:{core:{invoke}}}
    t.after(() => { delete globalThis.window })
  }
  return events
}

const png = {toBlob:done => done(new Blob(['image'],{type:'image/png'}))}

test('导出等待桌面写入回执，显示实际文件名，保留文本与 PNG 原始数据', async t => {
  let accept, call
  const events = capture(t, (command, args) => {
    call = [command,args]
    return new Promise(resolve => { accept = resolve })
  })
  for (const ext of ['gjf','csv','xyz','mol','sdf','png']) {
    const name = 'example.' + ext, dest = 'C:\\示例\\新文件.' + ext
    const pending = ext === 'png' ? saveImage(name,png) : saveText(name,'text\r\n')
    await new Promise(resolve => setImmediate(resolve))
    if (ext === 'png') {
      assert.equal(call[0],'save_png')
      assert.equal(new TextDecoder().decode(call[1]),'image')
    } else assert.deepEqual(call, ['save_text',{name,text:'text\r\n',path:null}])
    assert.deepEqual(events,[])
    accept(dest)
    assert.equal(await pending,dest)
    assert.equal(events.length,1)
    const event = events.pop()
    assert.equal(event.kind,'export')
    assert.equal(event.state,'success')
    assert.ok(event.text.includes(ext.toUpperCase()))
    assert.ok(event.detail.includes('新文件.' + ext))
    assert.doesNotMatch(JSON.stringify(event),/示例|text\\r/)
  }
})

test('取消文件选择不报成功，拒绝写入的原因能取回，重试沿用同一反馈', async t => {
  let reply = null
  const events = capture(t, () => reply)
  assert.equal(await saveText('x.gjf','x'),null)
  assert.equal(await saveImage('x.png',png),null)
  assert.deepEqual(events,[])
  reply = Promise.reject('请选择新文件')
  await assert.rejects(saveText('x.gjf','x'), /请选择新文件/)
  assert.equal(events.length,1)
  assert.equal(events[0].state,'failure')
  assert.match(events[0].detail,/GJF.*请选择新文件/)
  reply = 'C:/files/retry.gjf'
  assert.equal(await saveText('x.gjf','x'),reply)
  assert.equal(events[1].state,'success')
  assert.ok(events[0].key)
  assert.equal(events[0].key,events[1].key)
  reply = undefined
  await assert.rejects(saveImage('x.png',png))
  await assert.rejects(saveImage('x.png',{toBlob:done=>done(null)}))
  assert.deepEqual(events.slice(2).map(e=>e.state),['failure','failure'])
})

test('浏览器点击下载只表明已发起，点击失败不报成功，及时释放临时网址', async t => {
  const events = capture(t)
  const links = [], revoked = []
  t.mock.timers.enable({apis:['setTimeout']})
  t.mock.method(URL,'createObjectURL',()=>'blob:example-' + links.length)
  t.mock.method(URL,'revokeObjectURL',url=>revoked.push(url))
  globalThis.document = {createElement:() => ({
    click() {
      links.push([this.download,this.href])
      if (this.download === 'failed.csv') throw Error('下载受阻')
    }
  })}
  t.after(() => { delete globalThis.document })
  await saveText('table.csv','a,b')
  await saveImage('figure.png',png)
  await assert.rejects(saveText('failed.csv','a,b'),/下载受阻/)
  await saveText('project.orbp','{}')
  assert.deepEqual(links.map(([name])=>name),['table.csv','figure.png','failed.csv','project.orbp'])
  assert.deepEqual(events.map(e=>e.state),['info','info','failure'])
  for (const event of events.slice(0,2)) {
    assert.match(event.text,/已发起下载/)
    assert.doesNotMatch(event.text + event.detail,/已保存|已导出|下载完成/)
  }
  t.mock.timers.tick(1000)
  assert.deepEqual(revoked.sort(),links.map(([,url])=>url).sort())
})

test('只读文件、选取取消、项目保存均留给接收方判定结果', async t => {
  const record = {name:'bad.log',path:'folder/bad.log',text:'未解析'}
  const events = capture(t, (command, args) => {
    if (command === 'open_files') return args.kind === 'structure' ? [] : [record]
    if (command === 'save_text') return {path:'copy.orbp',name:'copy',warning:'最近项目更新失败'}
    throw Error(command)
  })
  assert.deepEqual(await openFiles('structure'),[])
  assert.deepEqual(await openFiles('log',true),[record])
  assert.equal((await saveText('copy.orbp','{}')).warning,'最近项目更新失败')
  assert.deepEqual(events,[])
})

test('同一来源二次导出后，旧回执不覆盖最新失败，其他来源各自反馈', async t => {
  const replies = []
  const events = capture(t, () => new Promise((resolve,reject) => replies.push({resolve,reject})))
  const earlier = saveText('a.csv','1')
  const other = saveText('b.csv','2')
  const latest = saveText('a.csv','3')
  replies[2].reject(Error('空间不足'))
  await assert.rejects(latest,/空间不足/)
  replies[0].resolve('old.csv')
  assert.equal(await earlier,'old.csv')
  replies[1].resolve('other.csv')
  await other
  assert.deepEqual(events.map(e=>e.state),['failure','success'])
  assert.notEqual(events[0].key,events[1].key)
  assert.match(events[1].detail,/other\.csv/)
})

test('换项目后仅把旧回执交给原调用方，当前项目可以再次导出同名文件', async t => {
  let finish
  const events = capture(t, () => new Promise(resolve => { finish = resolve }))
  const earlier = saveText('a.gjf','old')
  const epoch = island.epoch
  t.after(() => { island.epoch = epoch })
  island.epoch++
  finish('old.gjf')
  assert.equal(await earlier,'old.gjf')
  assert.deepEqual(events,[])
  const latest = saveText('a.gjf','new')
  finish('new.gjf')
  await latest
  assert.equal(events.length,1)
  assert.match(events[0].detail,/new\.gjf/)
})
