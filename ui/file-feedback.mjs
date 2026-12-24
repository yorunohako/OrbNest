import { island } from './island.mjs'

// 选取和读取文件不代表项目接受了内容，导入反馈由接收方在确认后发出。
// 这里只跟踪正在导出的文件。重试或换项目后，旧回执仍交还调用方。
const active = new Map()

export async function exportFile(name, desktop, write) {
  const key = 'export:' + name
  const format = name.split('.').pop().toUpperCase()
  const epoch = island.epoch, token = Symbol()
  active.set(key,token)
  function report(state,text,detail) {
    if (active.get(key) === token && epoch === island.epoch)
      island.push({kind:'export',key,state,text,detail})
  }
  try {
    const path = await write()
    if (path === null) return null
    if (typeof path !== 'string' || !path.toUpperCase().endsWith('.' + format))
      throw Error('未收到有效的文件写入回执，请核对目标文件。')
    if (desktop) report('success','已导出 ' + format,path.split(/[\\/]/).pop())
    else report('info','已发起下载',name + ' · 请在浏览器中确认下载结果。')
    return path
  } catch (reason) {
    const error = reason instanceof Error ? reason : new Error(reason?.message || String(reason))
    report('failure','导出失败',format + ' · ' + error.message)
    throw error
  } finally {
    if (active.get(key) === token) active.delete(key)
  }
}
