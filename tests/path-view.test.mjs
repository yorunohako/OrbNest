import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describePath, pathCSV } from '../ui/path-view.mjs'
import * as movie from '../ui/path-view.mjs'
import { parsePathLog, analyzePath } from '../ui/path-analysis.mjs'

const suffixes=['TS_optfreq','IRC_reverse','IRC_forward','IRC_reverse_endpoint_optfreq','IRC_forward_endpoint_optfreq']

test('同名输出按同一父位置的任务前缀配对，不把稳定性或无关日志视作端点', () => {
  const inputs=suffixes.map(s => describePath('C:\\test\\demo_'+s+'\\output.log'))
  assert.equal(new Set(inputs.map(f=>f.group)).size,1)
  assert.deepEqual(inputs.map(f=>f.key),['ts','reverse','forward','reverseEnd','forwardEnd'])
  assert.notEqual(inputs[0].group,describePath('D:/test/demo_IRC_forward/output.log').group)
  assert.notEqual(inputs[0].group,describePath('C:/test/other_IRC_forward/output.log').group)
  assert.equal(describePath('demo_IRC_forward_endpoint_optfreq_stability.log').group,null)
  assert.equal(describePath('C:/test/notes/output.log').group,null)
  assert.equal(inputs[0].name,'demo_TS_optfreq/output.log')
})

test('端点重试按方向和尝试号配对，不跨目录、同号不猜、缺段留空', () => {
  const entry=s=>describePath('batch/sample_IRC_forward_endpoint_optfreq'+s+'/output.log')
  const first=entry(''),next=entry('_retry01'),last=entry('_resume_2')
  assert.equal(last.key,'forwardEnd')
  assert.equal(last.group,first.group)
  const wrong=['other/sample_IRC_forward_endpoint_optfreq_retry01.log',
    'batch/sample_IRC_reverse_endpoint_optfreq_retry01.log',
    'batch/sample_IRC_forward_endpoint_optfreq_retry01_stability.log'].map(describePath)
  assert.deepEqual(movie.priorAttempts([last,next,first,...wrong],last),[first,next])
  assert.deepEqual(movie.priorAttempts([last,first,...wrong],last),[first,null])
  assert.deepEqual(movie.priorAttempts([last,next,first,entry('_restart1')],last),[first,null])
  assert.deepEqual(movie.priorAttempts([last,next,first],first),[])
  assert.deepEqual(movie.priorAttempts([last,next,first],entry('_retry99999999999')),[null])
  const init=describePath('batch/example_optfreq/output.log')
  const update=describePath('batch/example_retry01_optfreq/output.log')
  assert.deepEqual(movie.priorAttempts([init,describePath('batch/other_optfreq/output.log')],update),[init])
  assert.equal(update.key,null)
})

test('CSV 标明人工核查、两侧起点及来源行，保留负数并防止备注触发表格公式', () => {
  const result={checks:[{label:'方向',ok:null,detail:'未选择'}],warnings:['缺少日志'],
    points:['reverse','forward'].map(direction=>({direction,index:0,source:'@name',energy:-2,relative:0,coordinate:0,
      energyLine:19,geometryLine:11,coordinateLine:17}))}
  const ts=parsePathLog(synthetic()[0].text,'=path')
  const csv=pathCSV({logs:{ts},result,mode:ts.modes[0],
    review:'待核查',memo:'  =SUM(1,2)'})
  assert.equal(csv.split('\r\n').filter(row=>row.startsWith('"IRC"')).length,2)
  assert.ok(csv.includes(`"'  =SUM(1,2)"`))
  assert.ok(csv.includes(`"'=path"`))
  assert.ok(csv.includes(`"'@name"`))
  assert.ok(csv.includes('0,0,-2,0,11,19,17'))
  assert.match(csv,/,-151\.2,15,17,,,1,1\r\n/)
  assert.ok(csv.includes('"待核实"'))
})

function synthetic() {
  const table = r => [' Standard orientation:',' -------',' Center Atomic Coordinates',' Number Number X Y Z',' -------',
    ' 1 1 0 0.0 0.0 0.0',` 2 1 0 ${r} 0.0 0.0`,' -------'].join('\n')
  const header = route => ` #p HF/3-21G ${route}\n --------\n Charge = 0 Multiplicity = 1`
  const scf = n => ' SCF Done: E(RHF) = '+n+' A.U.'
  const normal = ' Normal termination of Gaussian 16'
  const stat = (r,ts=false) => [header(ts ? 'Opt=TS Freq' : 'Opt Freq'),table(r),scf(-1),' Optimization completed.',
    ' Harmonic frequencies (cm**-1)',' Frequencies -- '+(ts?'-151.2':'150'),' Atom AN X Y Z',
    ' 1 1 0.5 0.0 0.0',' 2 1 -0.5 0.0 0.0',normal].join('\n')
  const arm = (dir,delta) => [header('IRC=(MaxPoints=12,'+dir+')'),table(1),scf(-1),' Point Number: 0 Path Number: 1',
    ...Array.from({length:12},(_,i)=>[` Point Number ${i+1} in ${dir} path direction.`,table(1+(i+1)*delta),
      scf(-1-(i+1)**2/4000),` Point Number: ${i+1} Path Number: 1`,
      ' NET REACTION COORDINATE UP TO THIS POINT = '+(i+1)*.05].join('\n')),
    ' Maximum number of steps reached.',` Calculation of ${dir} path complete.`,normal].join('\n')
  const examples=[stat(1,true),arm('REVERSE',-.01),arm('FORWARD',.01),stat(.88),stat(1.12)]
  return suffixes.map((s,i)=>({path:'example/pair_'+s+'/output.log',text:examples[i]}))
}

const orientation = (r,kind='Standard') => [
  ' '+kind+' orientation:', ' -------', ' Center Atomic Coordinates (Angstroms)', ' Number Number Type X Y Z',' -------',
  ' 1 8 0 0.0 0.0 0.0',' 2 1 0 '+r+' 0 0',' 3 1 0 0 1 0',' -------',
].join('\n')
const scf = ' SCF Done: E(RHF) = -75.10 A.U.'
const completed = ' Optimization completed.'
const ended = ' Normal termination of Gaussian 16'
const opt = (...lines) => [' #p HF/3-21G Opt',' --------',' Charge = 0 Multiplicity = 1',...lines].join('\n')
const step = n => ' Step number   '+n+' out of a maximum of 25'

test('过渡态核查只导出本日志、本段的唯一虚频，不能借用其他来源、实频或旧备注', () => {
  const [b,,,c]=synthetic()
  const ts=parsePathLog(b.text,'B_TS.log')
  const report=(mode,log=ts)=>pathCSV({logs:{ts:log},result:analyzePath({ts:log}),mode,review:'符合预期',memo:'已确认迁移方向'})
  const correct=report(ts.modes[0])
  assert.match(correct,/"人工核查","B_TS.log","符合预期","已确认迁移方向"/)
  for (const mode of [
    parsePathLog(c.text,'C_minimum.log').modes[0],
    parsePathLog(b.text,'other_TS.log').modes[0],
    parsePathLog(b.text,ts.source).modes[0],
    parsePathLog(c.text+'\n --Link1--\n'+b.text,ts.source).modes[0],
    undefined,
  ]) {
    const csv=report(mode)
    assert.doesNotMatch(csv,/符合预期|已确认迁移方向|C_minimum|other_TS/)
    assert.match(csv,/"人工核查","B_TS.log","待核查"/)
  }
  for (const text of [b.text.replace('-151.2','151.2'),b.text.replace(' 2 1 -0.5 0.0 0.0',''),
      b.text.replace(ended,orientation(2)+'\n'+ended),
      b.text.replace(ended,' Frequencies -- -49.8\n'+ended)]) {
    const log=parsePathLog(text,ts.source)
    assert.doesNotMatch(report(log.modes[0],log),/符合预期|已确认迁移方向/)
  }
})

test('单独查看实频时 CSV 只记录该振动的证据行，不生成过渡态结论', () => {
  const mode=parsePathLog(synthetic()[3].text,'C_minimum.log').modes[0]
  const csv=pathCSV({logs:{},result:analyzePath(),mode,review:'符合预期',memo:'旧备注'})
  assert.match(csv,/C_minimum\.log/)
  assert.match(csv,new RegExp(','+mode.frequency+','+mode.line+','+mode.vectorLine+','))
  assert.doesNotMatch(csv,/人工核查|过渡态|符合预期|旧备注/)
})

function threeAtomTS(frequencies) {
  const columns=value=>frequencies.split(' ').map(()=>value).join(' ')
  return opt(orientation(1),scf,completed,' Harmonic frequencies (cm**-1)',' Frequencies -- '+frequencies,
    ' Atom AN '+columns('X Y Z'),' 1 8 '+columns('0 0 0'),' 2 1 '+columns('1 0 0'),
    ' 3 1 '+columns('0 -1 0'),ended).replace(' Opt\n',' Opt=TS Freq\n')
}

test('末张频率表缺项或含无效值时，完整的虚频位移可回放但不能核查', () => {
  const report=ts=>pathCSV({logs:{ts},result:analyzePath({ts}),mode:ts.modes[0],review:'符合预期',memo:'原结论'})
  for (const table of ['-120 ***** 310','-120','-120 200 310 *****']) {
    const ts=parsePathLog(threeAtomTS(table),'bad_TS.log')
    assert.ok(movie.vibrationFrames(ts.modes[0]))
    assert.match(ts.warnings.join(' '),/振动模式数目不完整或频率值无效/)
    const csv=report(ts)
    assert.doesNotMatch(csv,/符合预期|原结论/)
    assert.match(csv,/"人工核查","bad_TS.log","待核查","振动模式数目不完整或频率值无效/)
  }
  const finalTable=threeAtomTS('-120 200 310').replace(' Harmonic frequencies',
    ' Harmonic frequencies\n Frequencies -- *****\n Harmonic frequencies')
  const ts=parsePathLog(finalTable,'good_TS.log')
  assert.deepEqual(ts.warnings,[])
  assert.match(report(ts),/"人工核查","good_TS.log","符合预期","原结论"/)
})

test('优化帧依步号与收敛证据取自原表，重复输出、拒绝步和中断尾部不参与回放', () => {
  const text = opt(orientation(1,'Input'),orientation(1),scf,step(1),' Predicted change in Energy=-2.0D-03',
    orientation(2),scf,step(2),' Step rejected.',orientation(.95),scf,step(2),' Step accepted.',
    orientation(.95),orientation(.8),scf,step(3),' Error termination via Lnk1e')
  const log = parsePathLog(text,'example.log')
  const track = log.optimizations?.[0]
  assert.deepEqual(track?.frames.map(f=>[f.index,f.geometry[1][1]]),[[1,1],[2,.95]])
  assert.match(track.warnings.join(' '),/拒绝/)
  assert.match(track.warnings.join(' '),/重复/)
  assert.match(track.warnings.join(' '),/未确认/)
  for(const f of track.frames) {
    assert.equal(f.source,'example.log')
    assert.equal(f.segment,1)
    assert.equal(text.split('\n')[f.geometryLine-1],' Standard orientation:')
    assert.equal(text.split('\n')[f.line-1],step(f.index))
  }
})

test('同元素编号重复、元素错位、截短坐标均不借旧结构，下一段从自身的第一步开始', () => {
  const bad = [orientation(2).replace(' 3 1 0 ',' 2 1 0 '),orientation(2).replace(' 2 1 0 ',' 2 8 0 '),
    orientation(2).replace(' 3 1 0 0 1 0',' 3 1 0 0 1')]
  for (const invalid of bad) {
    const text = opt(step(1),orientation(1),scf,' Step accepted.',step(2),invalid,scf,completed,ended,
      ' --Link1--',opt(step(1),orientation(.96),scf,completed,ended))
    const log = parsePathLog(text)
    assert.deepEqual(log.optimizations?.map(t=>t.frames.map(f=>[f.segment,f.index,f.geometry[1][1]])),[[[1,1,1]],[[2,1,.96]]])
    assert.match(log.optimizations[0].warnings.join(' '),/原子|坐标/)
  }
})

test('已推进至下一编号才承认省略收敛表的前一步，截断的最后一步保持待核实', () => {
  for (const lines of [
    [step(1),orientation(1),scf,step(2),orientation(.98),scf],
    [orientation(1),scf,step(1),orientation(.98),scf,step(2)],
  ]) {
    const track=parsePathLog(opt(...lines)).optimizations[0]
    assert.deepEqual(track.frames.map(f=>f.index),[1])
    assert.match(track.warnings.join(' '),/未确认/)
  }
})

test('优化或频率坐标的原子数与日志声明不符、单位不可用时不猜测', () => {
  const vib=synthetic()[3].text
  for (const text of [vib.replace(' Standard orientation:',' NAtoms= 3 NActive= 3\n Standard orientation:'),
    vib.replace('Center Atomic Coordinates','Center Atomic Coordinates (Bohr)')]) {
    const log=parsePathLog(text)
    assert.equal(log.optimizations[0].frames.length,0)
    assert.equal(movie.vibrationFrames(log.modes[0]),null)
    assert.match(log.warnings.join(' '),/坐标|位移/)
  }
})

test('实频和虚频按各自频率行之前的结构往复，振幅不改原文，缺行、错号、多行均禁播', () => {
  const text = synthetic()[3].text
  const real = parsePathLog(text.replace(ended,orientation(2)+'\n'+ended),'example.log').modes[0]
  assert.equal(real.geometry?.[1][1],.88)
  assert.equal(real.source,'example.log')
  assert.equal(real.segment,1)
  assert.equal(text.split('\n')[real.geometryLine-1],' Standard orientation:')
  for (const mode of [real,parsePathLog(synthetic()[0].text).modes[0]]) {
    const original = structuredClone(mode)
    const sample = movie.vibrationFrames(mode)
    assert.equal(sample.at(15,.35)[0].x,.35)
    assert.equal(sample.at(45,.35)[0].x,-.35)
    assert.deepEqual(mode,original)
  }
  for (const bad of [text.replace(' 2 1 -0.5 0.0 0.0',''),text.replace(' 2 1 -0.5',' 1 1 -0.5'),
    text.replace(ended,' 3 1 -0.5 0.0 0.0\n'+ended),text.replace(ended,' 3 1 0 0 1\n'+ended),
    text.replace(' 2 1 -0.5',' 2 8 -0.5')]) {
    const log = parsePathLog(bad)
    assert.equal(movie.vibrationFrames(log.modes[0]),null)
    assert.match(log.warnings.join(' '),/位移/)
  }
})

test('IRC 点号与尝试点不对应或未确认时不沿用试探能量和结构', () => {
  const text=synthetic()[2].text.replace(' Point Number: 1 Path Number: 1',
    ' Point Number: 1 Path Number: 1\n Point Number: 2 Path Number: 1')
  const path=parsePathLog(text).paths[0]
  assert.deepEqual(path.points.slice(0,3).map(p=>[p.index,p.geometry[1]?.[1]]),[[0,1],[2,1.02],[3,1.03]])
  assert.match(path.warnings.join(' '),/编号|点号/)
})

test('IRC 只播放当前任务段的有效接受点，重复编号、拒绝尝试与错序表不可串入', () => {
  const log = synthetic()[2].text
  const edited = log.replace(' Point Number: 1 Path',' Step rejected.\n Point Number: 1 Path')
    .replace(' 2 1 0 1.02',' 1 1 0 1.02')
    .replace(' Point Number: 4 Path',' Point Number: 3 Path')
  const result = parsePathLog(log+'\n --Link1--\n'+edited,'motion.log')
  const analysis = analyzePath({forward:result})
  const frames = analysis.points.filter(p=>p.geometry.length)
  assert.deepEqual(frames.map(p=>p.index),[0,3,5,6,7,8,9,10,11,12])
  assert.ok(frames.every(p=>p.segment===2 && p.source==='motion.log'))
  assert.match(analysis.warnings.join(' '),/拒绝/)
  assert.equal(analysis.points.find(p=>p.index===2).geometry.length,0)
})

test('键长色标按参考帧的原子编号和元素匹配，以 Å 给出伸缩量并拒绝歧义', () => {
  const base = [{id:1,element:'O',x:0,y:0,z:0},{id:2,element:'H',x:1,y:0,z:0},{id:3,element:'H',x:0,y:1,z:0}]
  const now = structuredClone(base)
  now[1].x=1.125
  now[2].y=.875
  const compare = movie.bondChanges(base,now)
  assert.deepEqual(compare.bonds,[[0,1],[0,2]])
  assert.deepEqual(compare.delta,[.125,-.125])
  assert.notEqual(compare.bondColors[0],compare.bondColors[1])
  assert.deepEqual(movie.bondChanges(now,now).delta,[0,0])
  for (const mismatch of [[now[0],now[2],now[1]],now.map(({id,...a})=>a),[now[0],now[1],{...now[2],element:'N'}]]) {
    assert.equal(movie.bondChanges(base,mismatch),null)
  }
})

// 完整回放只用可公开、可重现的合成样本。
if (process.argv.includes('--browser')) test('离线 3D 播放、来源匹配、曲线定位、证据导出和销毁', async t => {
  const {chromium}=await import('playwright')
  const files=synthetic()
  const browser=await chromium.launch({channel:'msedge', executablePath:process.env.EDGE_PATH,headless:true})
  t.after(()=>browser.close())
  const page=await browser.newPage({offline:true,viewport:{width:690,height:880}})
  const errors=[]
  page.setDefaultTimeout(6000)
  page.on('pageerror',err=>errors.push(err.message))
  await page.route('**/*',async route=>{
    const {origin,pathname}=new URL(route.request().url())
    if (origin!=='http://localhost') return route.abort()
    if (pathname==='/') return route.fulfill({contentType:'text/html',body:
      '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="style.css"><link rel="stylesheet" href="path-view.css"><body style="overflow:auto;background:white"><section id="panel"></section>'})
    if (!/^\/[a-z-]+\.(?:css|mjs)$/.test(pathname)) return route.abort()
    return route.fulfill({contentType:pathname.endsWith('.css')?'text/css':'text/javascript',
      body:await readFile(new URL('../ui'+pathname,import.meta.url))})
  })
  await page.goto('http://localhost/')
  await page.evaluate(async files=>{
    const {mount}=await import('./path-view.mjs')
    window.shots=[]
    window.draw=(all,cameraFor)=>mount(document.querySelector('#panel'),{file:all[0],files:all,cameraFor,
      notify:msg=>window.message=msg,exportText:async(name,text)=>{window.csvName=name;window.csv=text},
      saveImage:async(name,canvas)=>shots.push([name,canvas.width,canvas.height])})
    window.closeView=draw(files)
  },files)
  const at = key=>page.locator(`[data-pv="${key}"]`)
  const picks = ()=>page.locator('[data-role]').evaluateAll(fields=>fields.filter(f=>f.value!=='').length)
  const layout = async () => assert.deepEqual(await page.evaluate(()=>
    [...document.querySelectorAll('.path-view,.pv-stage,.pv-panes,.pv-bar,.pv-roles,.pv-check')]
      .filter(e=>e.scrollWidth>e.clientWidth+1).map(e=>e.className)),[])
  assert.equal(await picks(),1)
  await at('match').click()
  assert.equal(await picks(),5)
  await layout()
  assert.match(await at('frame').innerText(),/-151\.20/)
  const total=await page.locator('.pv-check').count()
  assert.ok(total>=15)
  assert.ok((await at('summary').innerText()).includes((total-4)+' / '+total))
  const failed=await page.locator('.pv-check:has(.bad) strong').allInnerTexts()
  assert.deepEqual(failed,['逆向 IRC 收敛','逆向 IRC 步数上限','正向 IRC 收敛','正向 IRC 步数上限'])
  await at('play').click()
  await page.waitForFunction(()=>document.querySelector('[data-pv=position]').valueAsNumber>1)
  await at('play').click()
  await at('review').selectOption({label:'符合预期'})
  await at('memo').fill('方向已手动核对')
  await at('image').click()
  await at('plot').click({position:{x:75,y:115}})
  assert.equal(await at('irc').getAttribute('aria-pressed'),'true')
  assert.ok(await at('review').isDisabled())
  assert.match(await at('point').innerText(),/反向/)
  await at('position').press('End')
  assert.equal(await at('point').innerText(),'正向 12')
  assert.notEqual(await at('delta').innerText(),'—')
  await at('image').click()
  await at('curve').click()
  await at('csv').click()
  const summary=await page.evaluate(()=>({
    shots:shots.length,visible:shots.every(([,w,h])=>w>0&&h>0),points:csv.split('\r\n').filter(s=>s.startsWith('"IRC"')).length,
    memo:csv.includes('方向已手动核对'),limit:csv.includes('步数上限'),
  }))
  assert.deepEqual(summary,{shots:3,visible:true,points:26,memo:true,limit:true})
  const sources=await page.evaluate(()=>csv.split('\r\n').filter(s=>s.startsWith('"IRC"')).map(s=>{
    const cols=s.split(',')
    return [Number(cols[9]),Number(cols[10]),Number(cols[17])]
  }))
  assert.ok(sources.every(([geometry,energy,segment])=>geometry>0 && energy>geometry && segment===1))
  await page.setViewportSize({width:1310,height:900})
  await layout()
  await page.locator('[data-role=ts]').selectOption('')
  assert.equal(await at('memo').inputValue(),'')
  await at('play').click()
  await page.evaluate(()=>closeView())
  assert.equal(await page.locator('canvas').count(),0)
  await page.evaluate(files=>{window.closeView=draw(files)},[{path:'<img>.log',text:synthetic()[0].text.replace(' 2 1 -0.5 0.0 0.0','')}])
  assert.ok(await at('play').isDisabled())
  assert.equal(await page.locator('img').count(),0)
  const regular=opt(orientation(1),scf,step(1),' Step accepted.',orientation(.95),scf,step(2),completed,
    ' Frequencies -- 345.2',' Atom AN X Y Z',' 1 8 0 0 0',' 2 1 1 0 0',' 3 1 0 -1 0',ended)
  await page.evaluate(files=>{
    closeView()
    window.linked=[]
    window.closeView=draw(files,atoms=>{
      linked.push(atoms[1].x)
      return {camera:{zoom:1},onCamera:c=>window.pose=c}
    })
  },[{path:'reference.log',text:regular}])
  assert.match(await at('frame').innerText(),/实频 345\.20/)
  assert.match(await at('origin').innerText(),/reference\.log.*第 1 段.*频率.*位移/)
  assert.equal(await at('csv').innerText(),'导出振动 CSV')
  await at('csv').click()
  assert.equal(await page.evaluate(()=>csvName),'vibration.csv')
  assert.match(await page.evaluate(()=>csv),/reference\.log.*345\.2/)
  assert.doesNotMatch(await page.evaluate(()=>csv),/过渡态|人工核查/)
  await at('next').click()
  assert.equal(await at('position').inputValue(),'1')
  const canvas=at('model').locator('canvas')
  await canvas.press('=')
  assert.equal(await page.evaluate(()=>pose.zoom),1.15)
  await at('opt').click()
  await canvas.press('-')
  assert.equal(await page.evaluate(()=>pose.zoom),1/1.15)
  await at('bond').click()
  await at('next').click()
  assert.match(await at('frame').innerText(),/优化步 2/)
  await canvas.press('ArrowRight')
  assert.deepEqual(await page.evaluate(()=>Object.keys(pose).sort()),['pitch','roll','yaw'])
  assert.match(await at('change').innerText(),/O1–H2.*-0\.050 Å/)
  await at('ref').click()
  await at('prev').click()
  assert.match(await at('change').innerText(),/O1–H2.*\+0\.050 Å/)
  await at('ts').click()
  assert.match(await at('reference').innerText(),/平衡结构/)
  await canvas.press('-')
  assert.equal(await page.evaluate(()=>pose.zoom),1)
  assert.deepEqual(await page.evaluate(()=>linked),[.95,1,.95])
  await canvas.press('=')
  await canvas.press('f')
  assert.equal(await page.evaluate(()=>pose.zoom),1)
  // A displaced vibration publishes only orientation. Use the reference
  // frame for the full shared pan and zoom assertions.
  await at('opt').click()
  await at('position').press('Home')
  await canvas.press('f')
  const poseNow=()=>page.evaluate(()=>window.pose)
  const home=await poseNow()
  await canvas.scrollIntoViewIfNeeded()
  const box=await canvas.boundingBox()
  const x=Math.floor(box.x+box.width/2), y=Math.floor(box.y+box.height/2)
  const drag=async (button,offset=0)=>{
    await page.mouse.move(x,y+offset)
    await page.mouse.down({button})
    await page.mouse.move(x+36,y+12+offset,{steps:6})
    await page.mouse.up({button})
    return poseNow()
  }
  const turned=await drag('left')
  assert.notEqual(turned.yaw,home.yaw)
  const moved=await drag('middle')
  assert.deepEqual([moved.panX-home.panX,moved.panY-home.panY],[36,12])
  const rolled=await drag('right',-60)
  assert.ok(rolled.roll>moved.roll)
  assert.equal(rolled.yaw,turned.yaw)
  assert.ok((await drag('right',60)).roll<rolled.roll)
  await page.mouse.move(x+60,y)
  await page.mouse.wheel(0,-120)
  await page.waitForFunction(()=>window.pose.zoom>1)
  const zoomed=await poseNow()
  const cursor=x+60-box.x-box.width/2
  assert.ok(Math.abs(cursor-zoomed.panX-(cursor-rolled.panX)*zoomed.zoom)<.01)
  await canvas.press('f')
  assert.deepEqual(await poseNow(),home)
  await layout()
  // 当前文件没有可播放记录。选定 B 的第二段虚频后，允许回放 C，但不能替 B 核查。
  const tsText=opt(orientation(1),scf,completed,ended,' Link1: Proceeding to internal job step number 2',
    ' #p HF/3-21G Freq Geom=AllCheck',' --------',' Charge = 0 Multiplicity = 1',orientation(1),scf,
    ' Frequencies -- 170 -90 320',' Atom AN X Y Z X Y Z X Y Z',' 1 8 0 0 0 0 0 0 0 0 0',
    ' 2 1 1 0 0 0 1 0 0 0 1',' 3 1 0 -1 0 0 0 1 -1 0 0',ended).replace(' Opt\n',' Opt=TS Freq\n')
  await page.evaluate(files=>{closeView();window.closeView=draw(files)},[
    {path:'A_SP.log',text:opt(orientation(1),scf,ended).replace(' Opt',' SP')},
    {path:'B_TS.log',text:tsText},{path:'C_minimum.log',text:regular},
    {path:'D_TS.log',text:tsText},
  ])
  const selectTS=page.locator('[data-role=ts]')
  assert.match(await at('count').innerText(),/其他日志/)
  await selectTS.selectOption({label:'1 · B_TS.log'})
  assert.match(await at('reviewHint').innerText(),/B_TS\.log.*第 2 段.*模式 2.*-90\.00/)
  const mark=async()=>{
    await at('review').selectOption({label:'符合预期'})
    await at('memo').fill('原结论')
  }
  await mark()
  await at('csv').click()
  assert.match(await page.evaluate(()=>csv),/"人工核查","B_TS.log","符合预期","原结论".*,-90,\d+,\d+,,,2,2/)
  for (const [field,index,frame] of [['motion',1,/实频 345\.20/],['motion',2,/虚频 -90\.00/],['mode',0,/实频 170\.00/]]) {
    await at(field).selectOption({index})
    if (field==='motion' && index===2) await at('mode').selectOption({index:1})
    assert.match(await at('frame').innerText(),frame)
    assert.ok(await at('play').isEnabled())
    assert.ok(await at('review').isDisabled())
    assert.ok(await at('memo').isDisabled())
    assert.equal(await at('review').inputValue(),'待核查')
    assert.equal(await at('memo').inputValue(),'')
    assert.match(await at('reviewHint').innerText(),/B_TS\.log.*第 2 段.*虚频/)
    await at('csv').click()
    assert.doesNotMatch(await page.evaluate(()=>csv),/原结论|符合预期|C_minimum|D_TS/)
    await at(field).selectOption({index:field==='mode'?1:0})
    assert.equal(await at('memo').inputValue(),'')
    await mark()
  }
  await selectTS.selectOption({label:'3 · D_TS.log'})
  assert.equal(await at('review').inputValue(),'待核查')
  assert.equal(await at('memo').inputValue(),'')
  for (const table of ['-120 ***** 310','-120']) {
    await page.evaluate(files=>{closeView();window.closeView=draw(files)},[{path:'bad_TS.log',text:threeAtomTS(table)}])
    assert.match(await at('frame').innerText(),/虚频 -120\.00/)
    await at('next').click()
    assert.equal(await at('position').inputValue(),'1')
    assert.ok(await at('review').isDisabled())
    assert.ok(await at('memo').isDisabled())
    assert.match(await at('reviewHint').innerText(),/振动模式数目不完整或频率值无效/)
    await at('csv').click()
    assert.match(await page.evaluate(()=>csv),/"人工核查","bad_TS.log","待核查"/)
  }
  await layout()
  // 末次重试的输入不同于 IRC 末点，但和前次优化结束时的结构一致。
  const sample=synthetic()
  const first=sample.at(-1)
  const retry={path:first.path.replace('/output','_retry01/output'),text:first.text.replace('1.12 0.0 0.0','1.35 0.0 0.0')}
  first.text=first.text.split(' Optimization completed')[0]+retry.text.slice(retry.text.indexOf(' Standard'),retry.text.indexOf(' Harmonic'))
  await page.evaluate(files=>{closeView();window.closeView=draw(files)},[sample[0],retry,...sample.slice(1)])
  await at('match').click()
  assert.match(await page.locator('[data-role=forwardEnd] option:checked').innerText(),/retry01/)
  const prior=page.locator('[data-history=forward] select')
  assert.equal(await prior.count(),1)
  assert.match(await prior.locator('option:checked').innerText(),/endpoint_optfreq\/output/)
  const retryCheck=page.locator('.pv-check').filter({hasText:'正向重试 1 输入'})
  assert.equal(await retryCheck.locator('b').innerText(),'通过')
  await at('csv').click()
  assert.match(await page.evaluate(()=>csv),/正向端点.*未结束/)
  assert.match(await page.evaluate(()=>csv),/正向重试 1 输入.*"通过".*retry01/)
  await layout()
  await prior.selectOption('')
  assert.equal(await retryCheck.locator('b').innerText(),'待核实')
  await page.locator('[data-role=forwardEnd]').selectOption('')
  assert.equal(await prior.count(),0)
  // 批中首份为中断日志时，自动匹配仍应找到最终尝试。手工选回初次作业则保留。
  const show=files=>page.evaluate(files=>{closeView();window.closeView=draw(files)},files)
  await show([first,retry,...sample.slice(0,4)])
  await at('match').click()
  const end=page.locator('[data-role=forwardEnd]')
  assert.equal(await end.inputValue(),'1')
  await end.selectOption('0')
  await at('match').click()
  assert.equal(await end.inputValue(),'0')
  assert.equal(await prior.count(),0)
  await show([retry,{...first,path:'old/'+first.path},...sample.slice(0,4)])
  await at('match').click()
  assert.equal(await prior.inputValue(),'')
  assert.equal(await retryCheck.locator('b').innerText(),'待核实')
  await prior.selectOption('1')
  assert.equal(await retryCheck.locator('b').innerText(),'通过')
  assert.match(await page.locator('[data-history=forward]').innerText(),/手选/)
  // 普通优化的衔接单独导出，不生成 IRC 或 TS 结论。
  await show([{...retry,path:'end.log'},{...first,path:'initial.log'},{...retry,path:retry.path.replace('retry01','retry02')}])
  await at('opt').click()
  const optHistory=page.locator('[data-history=opt]')
  await optHistory.locator('summary').click()
  await optHistory.getByText('添加前次作业').click()
  assert.equal(await optHistory.locator('option[value="2"]').count(),0)
  await optHistory.locator('select').selectOption('1')
  assert.equal(await optHistory.locator('.ok').count(),2)
  await optHistory.getByText('导出衔接 CSV').click()
  assert.match(await page.evaluate(()=>csv),/initial.log.*end.log.*最大原子间距差 0 Å/)
  assert.doesNotMatch(await page.evaluate(()=>csv),/IRC|过渡态/)
  await layout()
  await page.evaluate(()=>{closeView();window.closeView=draw([])})
  assert.ok(await page.locator('.pv-empty').isVisible())
  assert.deepEqual(errors,[])
})
