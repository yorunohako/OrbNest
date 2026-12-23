import * as desktop from './desktop.mjs'
import { icon } from './icons.mjs'
import { sourceLabel } from './results.mjs'
import { sameAtoms } from './grid-mesh.mjs'

const sections = [
  ['spin','电荷与自旋',()=>import('./spin-view.mjs')],
  ['grid','电子等值面',()=>import('./grid-view.mjs')],
  ['path','振动与轨迹',()=>import('./path-view.mjs')],
  ['energy','能量剖面',()=>import('./energy-view.mjs')],
  ['interaction','相互作用',()=>import('./interaction-view.mjs')]
]
const maxBytes = 128*1024**2
function verifyBatch(files) {
  let count = 0
  for (const f of files) {
    count += new TextEncoder().encode(f.text).byteLength
    if (files.length > 256 || count > maxBytes)
      throw new Error('科研分析每批最多载入 256 份、128 MB 日志，请减少数量。')
  }
}

// One session per project, with explicit in-memory imports. Project sources are always
// authorized through the desktop and checked against their original digest on entry.
export function createResearch() {
  let section = 'spin', batch = [], selected = '', cleanup, epoch = 0
  // The mounted grid and this slot take turns owning one in-memory import.
  // Do not attach file contents or view settings to the project or undo stack.
  const gridSession = {current:null}
  const poses = new WeakMap()
  function hide(){
    ++epoch
    cleanup?.()
    cleanup = null
  }
  function reset(){
    hide()
    section = 'spin'
    batch = []
    selected = ''
    gridSession.current = null
  }
  function show(root,{project,step,notify,record,goResults,camera,onCamera,exportImage}) {
    hide()
    const records = project.records
    // Keep direct, session-only imports. Project logs follow the records in
    // the active document, including removals, undo and changed associations.
    // Never restore cached project logs solely on the strength of a previous
    // available flag. Keep only the view pose pending fresh file verification.
    const priorPoses=new Map()
    for (const f of batch) if(f.record && poses.has(f))
      priorPoses.set(f.record.id,{digest:f.record.digest,pose:poses.get(f)})
    batch = batch.filter(f=>!f.record)
    if (record) {
      section = /\b(?:IRC|TS|QST[23])\b/i.test(record.route) ? 'path' : 'spin'
      selected = record.source
    }
    const scope = document.createElement('div')
    scope.className = 'science'
    scope.innerHTML = '<div class="science-head"><h1>科研分析</h1><span class="spacer"></span>' +
      '<button data-r-results title="返回项目核验热化学和参考物">'+icon('chart')+'供氢对照</button>' +
      '<button class="outline" data-r-folder>'+icon('folder')+'载入目录</button>' +
      '<button class="primary" data-r-open>'+icon('import')+'载入日志</button></div>' +
      '<div class="science-segments" role="group" aria-label="分析类型">' +
      sections.map(([key,name])=>'<button data-r-tab="'+key+'">'+name+'</button>').join('')+'</div>' +
      '<div class="science-source"><label for="rFile">当前日志</label><select id="rFile"></select>' +
      '<button class="outline" data-r-project>读取项目日志</button><button data-r-clear>清空本批</button></div>' +
      '<small class="science-info" role="status"></small><div class="science-body"></div>'
    root.replaceChildren(scope)
    root.scrollTop=0
    const $ = s=>scope.querySelector(s)
    const select = $('#rFile'), data = $('.science-source'), info=$('.science-info'), body=$('.science-body')
    const live = key => key===epoch && scope.isConnected
    const busy = value => {
      for (const c of scope.querySelectorAll('.science-head button,.science-source button,.science-source select')) c.disabled=value
      if (!value) {
        select.disabled=!batch.length
        $('[data-r-project]').disabled=!records.length
        $('[data-r-clear]').disabled=!batch.length
      }
    }
    function refresh(){
      const index=batch.findIndex(f=>f.path===selected)
      if (index<0) selected=batch[0]?.path ?? ''
      if (select.options.length!==batch.length || !batch.length || batch.some((f,i)=>select.options[i]?.title!==f.path)) {
        select.replaceChildren()
        if (!batch.length) select.add(new Option('尚未载入 · 可多选 LOG 或 OUT',''))
        batch.forEach(({path},i)=>{
          const option=new Option((i+1)+'　'+sourceLabel(path),String(i))
          option.title=path
          select.add(option)
        })
      }
      select.selectedIndex=Math.max(0,index)
      select.title=selected
      busy(false)
      data.hidden=section==='grid'
      info.textContent=section==='grid'?'本机读取检查点或网格文件，独立于日志选择。':batch.length?
        '本批 '+batch.length+' 份 · 仅在本次项目会话中分析。更换原件后请重新载入。':
        '可直接载入日志，或从「结果分析」读取项目中已关联的原始文件。'
      for (const button of scope.querySelectorAll('[data-r-tab]'))
        button.setAttribute('aria-pressed',String(button.dataset.rTab===section))
    }
    function problem(error) {
      info.textContent = error?.message || String(error)
      notify(info.textContent)
    }
    async function render(){
      hide()
      const key=epoch
      refresh()
      const file = batch.find(f=>f.path===selected) || null
      const host=document.createElement('div')
      host.className='science-panel'
      body.replaceChildren(host)
      try {
        const api=await sections.find(([id])=>id===section)[2]()
        if(!live(key)) return
        const shared = {camera,onCamera:next=>{
          if (!live(key)) return
          camera={...camera,...next}
          onCamera?.(camera)
        }}
        function cameraFor(atoms,source=file) {
          // Gaussian's standard orientation can move the origin even for a
          // linked step. Only reuse a pivot in the exact same coordinate frame.
          const linked = !source || (source.record?.stepId===step.id && !source.record.stepIssue)
          if (linked && sameAtoms(atoms,step.mol.atoms,1e-5)) return {...shared,camera}
          if (!source) return {}
          const cached=poses.get(source)
          const angles = linked && camera ? {yaw:camera.yaw,pitch:camera.pitch,roll:camera.roll} : undefined
          const local = cached && sameAtoms(atoms,cached.atoms,1e-5) ? cached.camera : angles
          return {camera:local,onCamera:next=>{
            if (live(key)) poses.set(source,{atoms,camera:next})
          }}
        }
        const dispose=api.mount(host,{file,files:batch,record:file?.record ?? null,mol:step.mol,
          exportText:desktop.saveText,saveImage:desktop.saveImage,exportImage,notify,
          ...(section==='grid' ? {...shared,gridSession} : {cameraFor})})
        if (typeof dispose==='function') {
          if (live(key)) cleanup=dispose
          else dispose()
        }
      } catch(e) {
        if (live(key)) { host.replaceChildren(); problem(e) }
      }
    }
    async function read(projectMode, folder=false) {
      const key=epoch
      busy(true)
      info.textContent='正在核对日志…'
      try {
        let files=[], skipped=0
        if (projectMode) {
          const seen=new Set()
          let bytes=0
          const refs=record ? [record,...records.filter(r=>r.id!==record.id)] : records
          for (const r of refs) {
            if (seen.has(r.source)) continue
            const text=await desktop.projectLog(r)
            if (!live(key)) return
            if (text==null) { skipped++; continue }
            bytes+=new TextEncoder().encode(text).byteLength
            if (files.length>=256 || bytes>maxBytes) {
              if(!record) throw new Error('项目日志较多，请直接选择需要的部分日志。')
              skipped++
              break
            }
            seen.add(r.source)
            files.push({path:r.source,text,record:r})
          }
          if (!files.length || (record && files[0].record.id!==record.id))
            throw new Error('找不到内容一致的项目日志，请回到结果分析重新定位。')
        } else {
          files=await desktop.openFiles(folder?'logFolder':'log',true)
          if (!live(key)) return
          if (!files.length) {refresh();return}
        }
        const merged = new Map()
        for(const f of files){
          if (!f.path || !f.text.trim()) { skipped++;continue }
          if (merged.has(f.path)) throw new Error('遇到同名日志，请改用「载入目录」保留上级文件夹。')
          merged.set(f.path,f)
        }
        if (!merged.size) throw new Error('未读到有效的日志内容。')
        const next=Array.from(merged.values())
        verifyBatch(next)
        if (projectMode) {
          const previous=new Map(batch.filter(f=>f.record).map(f=>[f.record.id,f]))
          for(const f of next){
            const old=previous.get(f.record.id)
            if(old && old.record.digest===f.record.digest && poses.has(old)) poses.set(f,poses.get(old))
            else if(priorPoses.get(f.record.id)?.digest===f.record.digest) poses.set(f,priorPoses.get(f.record.id).pose)
          }
        }
        batch=next
        if (!projectMode) selected=batch[0].path
        await render()
        if(skipped && scope.isConnected) notify('部分日志为空、超过本批容量或未通过原件核对，仅载入可用文件。')
      } catch(e) {if(live(key)){refresh();problem(e)}}
    }
    for(const tab of scope.querySelectorAll('[data-r-tab]')) tab.onclick=()=>{
      if (section===tab.dataset.rTab) return
      const fromGrid=section==='grid'
      section=tab.dataset.rTab
      if (fromGrid && !batch.length && records.length) {
        hide()
        body.replaceChildren()
        refresh()
        return read(true)
      }
      render()
    }
    select.onchange=()=>{selected=batch[Number(select.value)]?.path;render()}
    $('[data-r-results]').onclick=goResults
    $('[data-r-project]').onclick=()=>read(true)
    $('[data-r-open]').onclick=()=>read(false)
    $('[data-r-folder]').onclick=()=>read(false,true)
    $('[data-r-clear]').onclick=()=>{batch=[];selected='';render()}
    if (record || (!batch.length && records.length && section!=='grid')) {
      batch=[];refresh();read(true)
    } else render()
  }
  return {show,hide,reset}
}
