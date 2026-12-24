import { readResult } from './results.mjs'
import { exportFile } from './file-feedback.mjs'

const types = new Map([
  ['project', ['orbp']],
  ['structure', ['gjf', 'com', 'sdf', 'mol', 'xyz']],
  ['log', ['log', 'out']],
  ['logFolder', ['log', 'out']]
])
const actions = new Set(['close', 'drag', 'minimize', 'toggle_maximize',
  'toggle_fullscreen', 'exit_fullscreen', 'is_fullscreen', 'is_maximized'])
const browserSources = new Map()
const maxFileSize = 64 * 1024 ** 2
const extension = name => name.match(/\.([a-z]+)$/i)?.[1]?.toLowerCase()

function native() {
  const win = globalThis.window
  const invoke = win?.__TAURI__?.core?.invoke
  if (invoke && !win.__orbNestRequestClose) {
    // 标题栏和系统关闭共用同一个确认操作。保存取消或报错时仍可重试。
    let pending = false
    win.__orbNestRequestClose = async () => {
      if (pending) return
      pending = true
      try {
        if (await win.requestClose?.() === true) {
          try { await invoke('close_confirmed') }
          catch (e) {
            if (!win.dispatchEvent) throw e
            win.dispatchEvent(new CustomEvent('orbnest-close-error',{detail:e?.message || String(e)}))
          }
        }
      } finally {
        pending = false
      }
    }
  }
  return invoke
}
native()

async function jobCall(command, args) {
  const invoke = native()
  if (!invoke) throw new Error('请在 OrbNest 桌面版中使用任务队列')
  try {
    return await invoke(command, args)
  } catch (error) {
    throw error instanceof Error ? error : new Error(error?.message || String(error))
  }
}

export const jobApi = {
  get native() { return typeof globalThis.window?.__TAURI__?.core?.invoke === 'function' },
  status: () => jobCall('job_status'),
  choose: () => jobCall('job_choose'),
  list: () => jobCall('job_list'),
  submit: (batch, expectedExe) => jobCall('job_submit', {batch, expectedExe}),
  cancel: id => jobCall('job_cancel', {id}),
  remove: (id, deleteFiles = false) => jobCall('job_delete', {id, deleteFiles}),
  removeMany: (ids, deleteFiles = false) => jobCall('job_delete_many', {ids, deleteFiles}),
  read: id => jobCall('job_read', {id,kind:'log'}),
  preview: id => jobCall('job_log_preview', {id}),
  input: id => jobCall('job_read', {id,kind:'input'}),
  source: id => jobCall('job_read', {id,kind:'source'}),
  restartPreview: id => jobCall('job_restart_preview', {id}),
  folder: id => jobCall('job_folder', {id})
}

// 浏览器仅在当前页面持有用户选择的 File，不能按磁盘路径重新打开。
function selectFiles(extensions, multiple, folder) {
  return new Promise(resolve => {
    const input = document.createElement('input')
    input.type = 'file'
    input.multiple = multiple || folder
    if (folder) input.webkitdirectory = true
    else input.accept = extensions.map(ext => '.' + ext).join(',')
    input.onchange = () => resolve(Array.from(input.files))
    input.oncancel = () => resolve([])
    input.click()
  })
}

async function readBrowserText(file, structure = false, log = false) {
  if (file.size > (log ? 2 : 1)*maxFileSize) throw new Error(log ? '单份日志超过 128 MB' : '单个文件超过 64 MB')
  return new TextDecoder('utf-8', {fatal:true, ignoreBOM:structure}).decode(await file.arrayBuffer())
}

export async function openFiles(kind, multiple = false) {
  const extensions = types.get(kind)
  if (!extensions) throw new Error('不支持的文件类型')
  const invoke = native()
  if (invoke) return invoke('open_files', {kind, multiple})
  const folder = kind === 'logFolder'
  const isLog = kind === 'log' || folder
  const files = await selectFiles(extensions, multiple, folder)
  const results = []
  let bytes = 0
  for (const file of files) {
    if (!extensions.includes(extension(file.name))) {
      if (folder) continue
      throw new Error('文件扩展名不匹配')
    }
    bytes += file.size
    if (bytes > 128 * 1024 ** 2 || results.length >= 256) throw new Error('请分批导入，每批不超过 256 个文件和 128 MB')
    const path = file.webkitRelativePath || file.name
    const text = await readBrowserText(file, kind === 'structure',isLog)
    results.push({name:file.name, path, text, file})
  }
  if (folder && files.length && !results.length) throw new Error('所选文件夹中没有 LOG 或 OUT 文件')
  if (isLog) for (const row of results) browserSources.set(row.path,row.file)
  return results.map(({name,path,text})=>({name,path,text}))
}

function download(name,blob) {
  const a = document.createElement('a')
  a.download = name
  const url = URL.createObjectURL(blob)
  try {
    a.href = url
    a.click()
    return name
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}

export async function saveText(name, text, path = null, newOnly = false) {
  const ext = extension(name)
  if (!['orbp','gjf','csv','sdf','mol','xyz'].includes(ext) || /[\\/:*?"<>|\x00-\x1F]/.test(name)) {
    throw new Error('保存名称应为单个 .orbp、.gjf、.csv、.sdf、.mol 或 .xyz 文件名')
  }
  if (path !== null && (ext !== 'orbp' || extension(path) !== 'orbp')) {
    throw new Error('只有项目可原地保存')
  }
  if (typeof newOnly !== 'boolean' || (newOnly && (ext !== 'orbp' || path !== null))) {
    throw new Error('旧项目副本只能另存为新的 .orbp 文件，请选择新文件')
  }
  if (typeof text !== 'string') throw new Error('只能保存文本')
  const invoke = native()
  function write() {
    if (invoke) return invoke('save_text', newOnly ? {name, text, path, newOnly} : {name, text, path})
    const blob = new Blob([text], {type:'text/plain;charset=utf-8'})
    if (blob.size > maxFileSize) throw new Error('单个文件超过 64 MB')
    return download(path || name,blob)
  }
  // 项目的保存、另存和最近项目列表由 app 按实际切换结果统一反馈。
  return ext === 'orbp' ? write() : exportFile(name,!!invoke,write)
}

export async function recentFiles() {
  const invoke = native()
  return invoke ? invoke('recent_files') : []
}

export async function forgetRecent(path) {
  const invoke = native()
  if (!invoke) throw new Error('最近项目仅在桌面版可用')
  await invoke('forget_recent', {path})
}

export async function openRecent(path) {
  if (extension(path) !== 'orbp') throw new Error('请选择 OrbNest 项目')
  const invoke = native()
  if (!invoke) throw new Error('请重新选择项目文件')
  return invoke('open_recent', {path})
}

async function digestText(text) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, '0')).join('')
}

// A pre-ID .orbp reopened without saving must still find jobs submitted
// from that same file. Only its derived UUID is stored on the next save.
export async function legacyProjectId(path,step) {
  const hex = await digestText(JSON.stringify(['OrbNest',path,step]))
  return [hex.slice(0,8),hex.slice(8,12),'8'+hex.slice(13,16),'8'+hex.slice(17,20),hex.slice(20,32)].join('-')
}

export async function acceptProject(file) {
  const invoke = native()
  if (invoke) await invoke('accept_project', {path:file.path, digest:await digestText(file.text)})
  return true
}

async function verifiedBrowserLog(source, digest) {
  try {
    const file = browserSources.get(source)
    if (!file) return null
    const text = await readBrowserText(file,false,true)
    return digest === await digestText(text) ? text : null
  } catch {
    return null
  }
}

export async function projectLog({source,digest}) {
  if (typeof source !== 'string' || !types.get('log').includes(extension(source)) ||
      typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) return null
  const invoke = native()
  return invoke ? invoke('verified_log', {source,digest}) : verifiedBrowserLog(source,digest)
}

export async function matchLogs(records) {
  const entries=records.filter(r=>!r.available && r.source && r.digest).map(r=>[r.source,r.digest])
  if (!entries.length || !native()) return records
  if (entries.length>256) throw new Error('请分批重新导入日志，每批最多 256 份。')
  const matched=await jobCall('match_logs',{entries})
  return matched ? checkSources(records) : records
}

export async function saveImage(name,canvas) {
  if (typeof name !== 'string' || !/\.png$/i.test(name) || /[\\/:*?"<>|\x00-\x1f]/.test(name))
    throw new Error('请指定单个 PNG 文件名。')
  const invoke = native()
  return exportFile(name,!!invoke,async () => {
    const blob = await new Promise(resolve=>canvas.toBlob(resolve,'image/png'))
    if (!blob?.size || blob.size > 16*1024**2) throw new Error('无法生成图片或图片超过 16 MB。')
    return invoke ? invoke('save_png',await blob.arrayBuffer()) : download(name,blob)
  })
}

export async function checkSources(records) {
  const checked = []
  // 按顺序核验，每次只接收一份原文。项目中的数值和证据行不能代替原始输出。
  for (const record of records) {
    const text = await projectLog(record)
    checked.push(text === null ? {...record,available:false} : await readResult(text,record.source,record))
  }
  return checked
}

export async function windowAction(action) {
  if (!actions.has(action)) throw new Error('不支持的窗口操作')
  const invoke = native()
  if (invoke) return invoke('window_action', {action})
  if (action === 'close') return await window.requestClose?.() === true
  if (action === 'toggle_fullscreen' && !document.fullscreenElement) {
    await document.documentElement.requestFullscreen()
  } else if ((action === 'toggle_fullscreen' || action === 'exit_fullscreen') && document.fullscreenElement) {
    await document.exitFullscreen()
  }
  return action.endsWith('fullscreen') && !!document.fullscreenElement
}

export async function finishSelfTest(report) {
  if (!window.__ORBNEST_SELF_TEST__) throw new Error('仅限隐藏自测模式')
  return native()('finish_self_test', {report})
}
