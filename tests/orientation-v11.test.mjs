import test from 'node:test'
import assert from 'node:assert/strict'
import { alignOrientation,orientationFor } from '../ui/orientation.mjs'
import { cameraRotation } from '../ui/navigation.mjs'
import { frame,camera as lens } from '../ui/gpu-scene.mjs'
import { moleculeView } from '../ui/research-molecule.mjs'
import { compareTarget } from '../ui/overlay.mjs'
import { trajectorySections } from '../ui/path-view.mjs'

const atom=(element,x,y,z,id=element)=>({element,id,x,y,z})
const atoms=[atom('C',1,-.8,.1),atom('O',-.6,1,0),atom('N',.4,1.3,-.2),atom('H',.1,.3,1)]
const rotate=({x,y,z,...a})=>({...a,x:3+.6*y-.8*z,y:4+.8*y+.6*z,z:1+x})
const rotated=atoms.map(rotate)
const camera={x:.1,y:.3,z:1,yaw:.93,pitch:-.37,roll:1.7,zoom:1.62,panX:28,panY:-19}
const step={id:'step',mol:{atoms,bonds:[]}}
const record={stepId:'step',source:'verified.log',digest:'a'.repeat(64)}
const source={record,path:record.source}
const context={step,source,atoms:rotated,segment:'last',camera}
const close=(a,b)=>assert.ok(Math.abs(a-b)<1e-9,a+' ≠ '+b)

test('同一构型的正旋转与平移只映射相机，保留离中心支点、缩放、平移和投影方向',()=>{
  const originals=structuredClone(context)
  const view=orientationFor(context)
  assert.match(view.note,/旋转视角/)
  const expected=rotate(camera)
  for (const k of ['x','y','z','panX','panY','zoom']) close(view.camera[k],expected[k])
  const a=lens({...frame(atoms),...camera},420,280)
  const b=lens({...frame(rotated),diameter:view.diameter,...view.camera},420,280)
  for (const [i,atom] of atoms.entries()) {
    const p=a.project(atom), q=b.project(rotated[i])
    for(const k of ['x','y','z']) close(p[k],q[k])
  }
  const restored=view.shared(view.camera)
  for(const k of Object.keys(camera)) close(restored[k],camera[k])
  assert.deepEqual(context,originals)
})

test('极点姿态可往返，平面三点也可拟合，不把镜像当做正旋转',()=>{
  const match=alignOrientation(atoms.slice(0,3),rotated.slice(0,3))
  for (const pitch of [Math.PI/2,-Math.PI/2]) {
    const view={...camera,pitch}
    const returned=match.forward(match.back(view))
    cameraRotation(view).forEach((v,i)=>close(cameraRotation(returned)[i],v))
  }
  const mirror=atoms.map(a=>({...a,x:-a.x}))
  assert.match(alignOrientation(atoms,mirror).reason,/镜像/)
  const other={id:'target',originId:step.id,mol:{atoms:mirror,bonds:[]}}
  const comparison=compareTarget(step,other)
  assert.match(comparison.error,/镜像/)
  assert.equal(comparison.result,undefined)
})

test('对称歧义、退化、换序、形变和缺号均独立取景，水分子只有坐标一致才自动沿用',()=>{
  const water=[atom('O',0,0,0),atom('H',.6,.6,0,'H2'),atom('H',-.6,.6,0,'H3')]
  assert.equal(alignOrientation(water,structuredClone(water)).exact,true)
  assert.match(alignOrientation(water,water.map(rotate)).reason,/对称/)
  const linear=atoms.map((a,i)=>({...a,x:i,y:0,z:0}))
  assert.match(alignOrientation(linear,linear.map(rotate)).reason,/共线/)
  linear[1].z=1e-6
  assert.match(alignOrientation(linear,linear.map(rotate)).reason,/共线/)
  const changed=structuredClone(rotated)
  changed[1].z+=.001
  for (const args of [{atoms:changed},{atoms:[...rotated].reverse()},{numbered:false},
    {segment:1},{source:{path:record.source}},{source:{...source,path:'other.log'}},
    ...[{stepId:'other'},{digest:''},{stepIssue:'有冲突'},{linkIssue:'无法核实'}]
      .map(fields=>({source:{...source,record:{...record,...fields}}}))]) {
    const next=orientationFor({...context,...args})
    assert.equal(next.camera,undefined)
    assert.equal(next.shared,undefined)
    assert.match(next.note,/独立取景/)
  }
})

test('直接导入的同一日志可在科研视图间沿用相机，始终隔离建模相机',()=>{
  const previous={atoms,camera,segment:'last'}
  const local={...context,previous,source:{path:'verified.log'}}
  assert.equal(orientationFor(local).shared,undefined)
  assert.deepEqual(orientationFor({...local,atoms}).camera,camera)
  assert.deepEqual(orientationFor(local).camera,orientationFor(context).camera)
  assert.equal(orientationFor({...local,segment:1}).camera,undefined)
  assert.equal(orientationFor({...local,previous:null,atoms}).camera,undefined)
})

test('IRC 逆放、正放、缺号、缺失原子编号、跨来源和跨计算段只在片段边界重置',()=>{
  const make=(index,fields)=>({index,source:'a',segment:1,geometry:[[8,0,0,0],[1,index,0,0]],...fields})
  const frames=[make(2),make(1),make(0),make(1),make(3),make(4),make(5,{numbered:false}),
    make(6),make(7,{source:'b'}),make(8,{source:'b',segment:2}),make(9,{source:'b',segment:2})]
  const snapshot=structuredClone(frames)
  const sections=trajectorySections(frames)
  assert.deepEqual(sections.map(f=>frames.indexOf(f)),[0,0,0,0,4,4,6,7,8,9,9])
  assert.deepEqual(frames,snapshot)
})

test('来回查帧保持相机固定，可恢复原始朝向，关闭后释放视角绑定',()=>{
  const doc={defaultView:{ResizeObserver:class{observe(){} disconnect(){}}}}
  const canvas={style:{},ownerDocument:doc,setAttribute(){},getContext:()=>({}),addEventListener(){},remove(){},
    getBoundingClientRect:()=>({width:400,height:300,left:0,top:0})}
  doc.createElement=()=>canvas
  const host={ownerDocument:doc,replaceChildren(){}}
  const events=[]
  const view=moleculeView(host,{atoms,camera,onView:v=>events.push(v)})
  assert.equal(events[0],view)
  for (const next of [rotated,atoms,rotated]) {
    view.update({atoms:next})
    assert.deepEqual(view.getCamera(),camera)
  }
  view.reset(true)
  assert.equal(view.getCamera().yaw,0)
  view.destroy()
  assert.equal(events[1],null)
})

if (process.argv.includes('--browser')) test('离线科研页签、原始朝向、振动播放、轨迹断点和同名重新载入',async t=>{
  const {chromium}=await import('playwright')
  const {readFile}=await import('node:fs/promises')
  const browser=await chromium.launch({channel:'msedge',headless:true,executablePath:process.env.EDGE_PATH})
  t.after(()=>browser.close())
  const page=await browser.newPage({offline:true,viewport:{width:940,height:620},deviceScaleFactor:1.25})
  const errors=[]
  page.setDefaultTimeout(5000)
  page.on('pageerror',err=>errors.push(err.message))
  await page.route('**/*',async route=>{
    const {origin,pathname}=new URL(route.request().url())
    if(origin!=='http://localhost') return route.abort()
    const styles=['style','research','path-view','spin-view','interaction-view','overlay']
    if(pathname==='/') return route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8">'+
      styles.map(s=>'<link rel="stylesheet" href="/'+s+'.css">').join('')+
      '<body style="overflow:auto;background:white"><div id="panel" style="width:calc(100% - 240px)"></div>'})
    if(!/^\/[a-z0-9-]+\.(?:css|mjs)$/.test(pathname)) return route.abort()
    return route.fulfill({contentType:pathname.endsWith('.css')?'text/css':'text/javascript',
      body:await readFile(new URL('../ui'+pathname,import.meta.url))})
  })
  await page.goto('http://localhost/')
  const geometry=(list,i)=>[' Standard orientation:',' -------',' Center Atomic Coordinates (Angstroms)',
    ' Number Number Type X Y Z',' -------',...list.map(({x,y,z},j)=>[j+1,[6,8,7,1][j],0,x,y,z].join(' ')),
    ' -------',' SCF Done: E(RHF) = -75.10 A.U.',' Step number '+i+' out of a maximum of 25',
    i===4 ? ' Optimization completed.' : ' Step accepted.'].join('\n')
  const text=[' #p HF/3-21G Opt Freq',' --------',' Charge = 0 Multiplicity = 1',geometry(atoms,1),
    geometry(atoms.map(a=>({...a,x:a.x+.3})),2),geometry(rotated,4),
    ' Mulliken charges:',' 1',' 1 C 0.25',' 2 O -0.25',' 3 N 0.1',' 4 H -0.1',' Sum of Mulliken charges = 0.0',
    ' Frequencies -- 125.0',' Atom AN X Y Z',' 1 6 0 0 0',' 2 8 1 0 0',' 3 7 0 1 0',' 4 1 0 0 1',
    ' Normal termination of Gaussian 16'].join('\n')
  await page.evaluate(async({step,record,camera,text})=>{
    const {createResearch}=await import('./research.mjs')
    const {parseLog}=await import('./results.mjs')
    window.__TAURI__={core:{invoke:async command=>{
      if(command==='verified_log') return text
      if(command==='open_files') return [{path:record.source,text}]
      throw Error(command)
    }}}
    const project={steps:[step],records:[{...parseLog(text,record.source),...record}]}
    window.original=structuredClone(project)
    window.project=project
    window.poses=[]
    window.notices=[]
    window.research=createResearch()
    research.show(document.querySelector('#panel'),{project,step,camera,onCamera:p=>poses.push(p),
      notify:m=>notices.push(m),island:{push:item=>notices.push(item)}})
  },{step,record,camera,text})
  const el=s=>page.locator(s)
  const tab=k=>el('[data-r-tab='+k+']').click()
  const path=k=>el('[data-pv='+k+']')
  const layout=()=>page.evaluate(()=>[...document.querySelectorAll('.science,.science-head,.science-segments,.science-status')]
    .filter(e=>e.scrollWidth>e.clientWidth+1).map(e=>e.className))
  await el('.sv-canvas canvas').waitFor()
  assert.deepEqual(await layout(),[])
  assert.match(await el('[data-r-orientation]').textContent(),/旋转视角/)
  await el('.sv-canvas canvas').press('=')
  close(await page.evaluate(()=>poses.at(-1).zoom),camera.zoom*1.15)
  await tab('path')
  await path('model').locator('canvas').waitFor()
  const moves=await page.evaluate(()=>poses.length)
  await path('play').click()
  await page.waitForFunction(()=>document.querySelector('[data-pv=position]').valueAsNumber>1)
  await path('play').click()
  assert.equal(await path('play').getAttribute('aria-pressed'),'false')
  assert.equal(await page.evaluate(()=>poses.length),moves)
  await path('opt').click()
  await path('play').click()
  await page.waitForFunction(()=>document.querySelector('[data-pv=play]').getAttribute('aria-pressed')==='false')
  assert.equal(await path('position').inputValue(),'1')
  assert.match(await path('notice').innerText(),/不连续/)
  const frameImage=()=>path('model').locator('canvas').evaluate(c=>c.toDataURL())
  const second=await frameImage()
  await path('prev').click()
  assert.notEqual(await frameImage(),second)
  await path('next').click()
  assert.equal(await frameImage(),second)
  await path('next').click()
  assert.match(await path('reference').innerText(),/本段首帧/)
  assert.match(await el('[data-r-orientation]').textContent(),/独立取景/)
  await page.setViewportSize({width:1360,height:840})
  await tab('interaction')
  await el('.iv-canvas canvas').waitFor()
  assert.deepEqual(await layout(),[])
  await el('[data-iv-source]').selectOption('project')
  await el('[data-r-view]').click()
  await el('[data-r-original]').click()
  assert.equal(await page.evaluate(()=>document.activeElement.hasAttribute('data-r-view')),true)
  const reset=await page.evaluate(()=>poses.at(-1))
  assert.deepEqual([reset.zoom,reset.yaw,reset.roll,reset.pitch],[1,0,0,0])
  await tab('spin')
  await el('.sv-canvas canvas').waitFor()
  await el('[data-r-open]').click()
  await page.waitForFunction(()=>document.querySelector('[data-r-orientation]').textContent.includes('独立取景'))
  const count=await page.evaluate(()=>poses.length)
  await el('.sv-canvas canvas').press('ArrowRight')
  assert.equal(await page.evaluate(()=>poses.length),count)
  await page.evaluate(()=>research.hide())
  assert.equal(await el('.sv-canvas canvas').count(),0)
  assert.equal(await page.evaluate(()=>JSON.stringify(project)===JSON.stringify(original)),true)
  assert.deepEqual(await page.evaluate(()=>notices.map(x=>x.key)),['import:research'])
  await page.evaluate(async({step,rotated})=>{
    const {openOverlay}=await import('./overlay.mjs')
    const other={...step,id:'other',mol:{atoms:rotated,bonds:[]}}
    openOverlay({project:{steps:[step,other]},step})
  },{step,rotated})
  const panes=el('.ov-canvas canvas')
  assert.equal(await panes.count(),2)
  const left=()=>panes.first().evaluate(c=>c.toDataURL())
  const pixels=await left()
  await panes.last().press('ArrowRight')
  assert.equal(await left(),pixels)
  await el('[data-confirm]').click()
  assert.equal(await panes.count(),1)
  await el('[data-raw]').click()
  assert.equal(await panes.count(),2)
  assert.match(await el('.ov-legend').textContent(),/原始朝向/)
  await el('[data-raw]').click()
  assert.equal(await panes.count(),1)
  await el('[data-close]').click()
  const imported=await page.evaluate(async text=>{
    const {renderResults}=await import('./results-view.mjs')
    const events=[],island={push:item=>events.push(item)}
    const panel=document.querySelector('#panel')
    let accepted=false,rows=[]
    const file={path:'synthetic.log',text}
    const mount=()=>renderResults(panel,{steps:[],records:rows},{island,openLogs:async()=>[file],
      checkSources:async records=>records,onChange:next=>{if (!accepted) return false;rows=next.records}})
    const load=()=>panel.querySelector('.r-head .r-primary').onclick()
    mount()
    await load()
    accepted=true
    const stale=load()
    mount()
    await stale
    await load()
    mount()
    await new Promise(resolve=>requestAnimationFrame(resolve))
    await load()
    return events.map(e=>[e.key,e.state])
  },text)
  assert.deepEqual(imported,[['import:results','success']])
  assert.deepEqual(errors,[])
})
