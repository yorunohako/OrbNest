import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describePath, pathCSV } from '../ui/path-view.mjs'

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

test('CSV 标明人工核查、两侧起点及来源行，保留负数并防止备注触发表格公式', () => {
  const result={checks:[{label:'方向',ok:null,detail:'未选择'}],warnings:['缺少日志'],
    points:['reverse','forward'].map(direction=>({direction,index:0,source:'@name',energy:-2,relative:0,coordinate:0,
      energyLine:19,geometryLine:11,coordinateLine:17}))}
  const csv=pathCSV({logs:{ts:{status:'normal',source:'=path',imaginary:1}},result,mode:{frequency:-100,line:20,vectorLine:22},
    review:'待核查',memo:'  =SUM(1,2)'})
  assert.equal(csv.split('\r\n').filter(row=>row.startsWith('"IRC"')).length,2)
  assert.ok(csv.includes(`"'  =SUM(1,2)"`))
  assert.ok(csv.includes(`"'=path"`))
  assert.ok(csv.includes(`"'@name"`))
  assert.ok(csv.includes('0,0,-2,0,11,19,17'))
  assert.match(csv,/-100,20,22,,\r\n/)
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

// 默认只用合成日志。可选 --logs=... 指向现有五个同前缀作业目录的共同前缀，仅在本地读取 output.log。
if (process.argv.includes('--browser')) test('离线 3D 播放、来源匹配、曲线定位、证据导出和销毁', async t => {
  const {chromium}=await import('playwright')
  const prefix=process.argv.find(v=>v.startsWith('--logs='))?.slice(7)
  const files=prefix ? await Promise.all(suffixes.map(async s=>{
    const path=prefix+'_'+s+'/output.log'
    return {path,text:await readFile(path,'utf8')}
  })) : synthetic()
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
    window.draw=all=>mount(document.querySelector('#panel'),{file:all[0],files:all,
      notify:msg=>window.message=msg,exportText:async(name,text)=>window.csv=text,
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
  assert.match(await at('frame').innerText(),prefix?/-1877\.96/ : /-151\.20/)
  const total=await page.locator('.pv-check').count()
  assert.ok(total>=15)
  assert.ok((await at('summary').innerText()).includes((total-2)+' / '+total))
  const failed=await page.locator('.pv-check:has(.bad) strong').allInnerTexts()
  assert.deepEqual(failed,['逆向 IRC 收敛','正向 IRC 收敛'])
  await at('play').click()
  await page.waitForFunction(()=>document.querySelector('[data-pv=position]').valueAsNumber>1)
  await at('play').click()
  await at('review').selectOption({label:'符合预期'})
  await at('memo').fill('方向已手动核对')
  await at('image').click()
  await at('plot').click({position:{x:75,y:115}})
  assert.equal(await at('irc').getAttribute('aria-pressed'),'true')
  assert.match(await at('point').innerText(),/反向/)
  await at('position').press('End')
  assert.equal(await at('point').innerText(),prefix?'正向 80':'正向 12')
  assert.notEqual(await at('delta').innerText(),'—')
  await at('image').click()
  await at('curve').click()
  await at('csv').click()
  const summary=await page.evaluate(()=>({
    shots:shots.length,visible:shots.every(([,w,h])=>w>0&&h>0),points:csv.split('\r\n').filter(s=>s.startsWith('"IRC"')).length,
    memo:csv.includes('方向已手动核对'),limit:csv.includes('步数上限'),
  }))
  assert.deepEqual(summary,{shots:3,visible:true,points:prefix?162:26,memo:true,limit:true})
  if (prefix) assert.equal(await page.evaluate(()=>csv.split('\r\n')
    .filter(s=>s.startsWith('"IRC"') && /,\d+,$/.test(s)).length),162)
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
  await page.evaluate(()=>{closeView();window.closeView=draw([])})
  assert.ok(await page.locator('.pv-empty').isVisible())
  assert.deepEqual(errors,[])
})
