import { restoreRecord } from './results.mjs'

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
  read: id => jobCall('job_read', {id,kind:'log'}),
  input: id => jobCall('job_read', {id,kind:'input'}),
  source: id => jobCall('job_read', {id,kind:'source'}),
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

async function readBrowserText(file, structure = false) {
  if (file.size > maxFileSize) throw new Error('单个文件超过 64 MB')
  return new TextDecoder('utf-8', {fatal:true, ignoreBOM:structure}).decode(await file.arrayBuffer())
}

export async function openFiles(kind, multiple = false) {
  const extensions = types.get(kind)
  if (!extensions) throw new Error('不支持的文件类型')
  const invoke = native()
  if (invoke) return invoke('open_files', {kind, multiple})
  const folder = kind === 'logFolder'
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
    const text = await readBrowserText(file, kind === 'structure')
    if (kind === 'log' || folder) browserSources.set(path, file)
    results.push({name:file.name, path, text})
  }
  if (folder && files.length && !results.length) throw new Error('所选文件夹中没有 LOG 或 OUT 文件')
  return results
}

export async function saveText(name, text, path = null) {
  const ext = extension(name)
  if (!['orbp','gjf','csv','sdf','mol','xyz'].includes(ext) || /[\\/:*?"<>|\x00-\x1F]/.test(name)) {
    throw new Error('保存名称应为单个 .orbp、.gjf、.csv、.sdf、.mol 或 .xyz 文件名')
  }
  if (path !== null && (ext !== 'orbp' || extension(path) !== 'orbp')) {
    throw new Error('只有项目可原地保存')
  }
  if (typeof text !== 'string') throw new Error('只能保存文本')
  const invoke = native()
  if (invoke) return invoke('save_text', {name, text, path})
  const blob = new Blob([text], {type:'text/plain;charset=utf-8'})
  if (blob.size > maxFileSize) throw new Error('单个文件超过 64 MB')
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = path || name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
  return path || name
}

export async function recentFiles() {
  const invoke = native()
  return invoke ? invoke('recent_files') : []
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

export async function acceptProject(file) {
  const invoke = native()
  if (invoke) await invoke('accept_project', {path:file.path, digest:await digestText(file.text)})
  return true
}

async function verifiedBrowserLog(source, digest) {
  try {
    const file = browserSources.get(source)
    if (!file) return null
    const text = await readBrowserText(file)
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
  const blob = await new Promise(resolve=>canvas.toBlob(resolve,'image/png'))
  if (!blob || blob.size > 16*1024**2) throw new Error('无法生成图片或图片超过 16 MiB。')
  const invoke = native()
  if (invoke) return invoke('save_png',await blob.arrayBuffer())
  const a = document.createElement('a')
  a.download = name
  a.href = URL.createObjectURL(blob)
  a.click()
  setTimeout(()=>URL.revokeObjectURL(a.href),1000)
  return name
}

export async function checkSources(records) {
  const checked = []
  // 按顺序核验，每次只接收一份原文。项目中的数值和证据行不能代替原始输出。
  for (const record of records) {
    const text = await projectLog(record)
    checked.push(text === null ? {...record,available:false} : restoreRecord(record,text))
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
