import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright')
const ui = new URL('../ui/',import.meta.url)

function model() {
  const dims=[27,27,27], origin=[-3.25,-3.25,-3.25], axes=[[.25,0,0],[0,.25,0],[0,0,.25]]
  const atoms=[-.37,.37].map(x=>({atomicNumber:1,x,y:0,z:0}))
  const values=[],density=[],potential=[]
  for (let i=-13;i<=13;i++) for(let j=-13;j<=13;j++) for(let k=-13;k<=13;k++) {
    const x=i/4,y=j/4,z=k/4
    const f=Math.exp(-(x*x+y*y+z*z))
    values.push(x*f)
    density.push(.2*f)
    potential.push(.04*x)
  }
  return {dims,origin,axes,atoms,values,density,potential}
}

const colors = page=>page.locator('[data-grid-canvas]').evaluate(c=>{
  // Only sample the 3D area. Text antialiasing in the legend can contain RGB fringes.
  const d=c.getContext('2d').getImageData(0,0,c.width,c.height-Math.ceil(30*c.height/c.clientHeight)).data
  let red=0,blue=0,ink=0
  for(let p=0;p<d.length;p+=4){
    if(d[p]-d[p+2]>35) red++
    if(d[p+2]-d[p]>35) blue++
    if(d[p]<210 || d[p+1]<210 || d[p+2]<210) ink++
  }
  return {red,blue,ink}
})

test('离线电子结构等值面与本机接口',async t=>{
  const browser=await chromium.launch({headless:true,args:['--disable-background-networking','--disable-webgl'],
    channel:'msedge', executablePath:process.env.EDGE_PATH})
  t.after(()=>browser.close())
  async function open(t,native) {
    const p=await browser.newPage({offline:true, viewport:{width:940,height:620},deviceScaleFactor:1.5})
    p.setDefaultTimeout(5000)
    t.after(()=>p.close())
    const errors=[]
    p.on('pageerror',e=>errors.push(e.message))
    t.after(()=>assert.deepEqual(errors,[]))
    await p.route('**/*',route=>{
      const {origin,pathname}=new URL(route.request().url())
      if(origin!=='http://localhost') return route.abort()
      if(pathname==='/')return route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8">'+
        '<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/grid-view.css">'+
        '<div id="entry" style="width:690px;height:560px;overflow:auto;background:white"></div>'})
      if(!/^\/[a-z-]+\.(?:mjs|css)$/.test(pathname))return route.abort()
      return route.fulfill({path:fileURLToPath(new URL(pathname.slice(1),ui))})
    })
    await p.goto('http://localhost/')
    await p.evaluate(async({native,data})=>{
      const {mount}=await import('/grid-view.mjs')
      window.calls=[]
      window.notices=[]
      if(native)window.__TAURI__={core:{async invoke(cmd,args){
        calls.push([cmd,args])
        if(window.pending)await new Promise(resolve=>window.finish=resolve)
        if(window.rejectOpen)throw '网格文件错误'
        if(window.cancelOpen)return null
        const {kind}=args
        const {density,potential,...g}=data
        if(kind==='esp'||kind==='density')g.values=density
        if(kind==='esp')g.potential=potential
        return {...g,name:'user <img src=x>.fchk',kind,orbital:kind==='homo'?7:undefined}
      }}}
      window.cleanup=mount(document.querySelector('#entry'),{
        record:null,files:[],file:null,notify:m=>notices.push(m),
        saveImage:(name,c)=>{
          const header=c.getContext('2d').getImageData(0,0,c.width,36).data
          window.saved={name,png:c.toDataURL().startsWith('data:image/png;base64,'),w:c.width,h:c.height,
            label:header.some((v,i)=>i%4===0 && v<100)}
        }
      })
    },{native,data:model()})
    return p
  }
  const ready=p=>p.waitForFunction(()=>!document.querySelector('[data-grid-save]').disabled)
  await t.test('从检查点生成，旋转缩放和阈值变化更新像素，PNG 可导出', async t=>{
    const p=await open(t,true)
    const generate=p.locator('[data-grid-generate]')
    await p.selectOption('[data-grid-kind]','homo')
    await generate.click()
    await ready(p)
    assert.deepEqual(await p.evaluate(()=>calls),[['choose_grid',{kind:'homo'}]])
    assert.equal(await p.locator('img').count(),0)
    assert.ok(await p.locator('#entry').evaluate(e=>e.scrollWidth<=e.clientWidth))
    const before=await colors(p)
    assert.ok(before.red>1500 && before.blue>1500)
    await p.uncheck('[data-grid-neg]')
    const onlyPositive=await colors(p)
    assert.ok(onlyPositive.blue>1500 && onlyPositive.red===0, JSON.stringify(onlyPositive))
    await p.check('[data-grid-neg]')
    const box=await p.locator('[data-grid-canvas]').boundingBox()
    const x=box.x+box.width/2,y=box.y+box.height/2
    await p.mouse.move(x,y)
    await p.mouse.down()
    await p.mouse.move(x+97,y+17,{steps:4})
    await p.mouse.up()
    await p.waitForTimeout(150)
    const rotated=await colors(p)
    assert.notDeepEqual(before,rotated)
    await p.mouse.wheel(0,220)
    await p.waitForTimeout(180)
    assert.ok((await colors(p)).ink<rotated.ink)
    await p.click('[data-grid-fit]')
    await p.fill('[data-grid-level]','0.22')
    await ready(p)
    assert.ok((await colors(p)).ink<before.ink)
    await p.click('[data-grid-save]')
    const saved=await p.evaluate(()=>window.saved)
    assert.ok(saved.png && saved.w>410 && saved.h>300)
    assert.ok(saved.label, 'PNG 需包含网格类型与轨道说明')
    assert.match(saved.name,/\.png$/)
    assert.doesNotMatch(saved.name,/[\\/:*?"<>|]/)
    await p.fill('[data-grid-level]','3')
    await p.waitForFunction(()=>document.querySelector('[data-grid-save]').disabled)
    await p.locator('[data-grid-canvas]').waitFor({state:'hidden'})
    await p.fill('[data-grid-level]','0.02')
    await ready(p)
    await p.locator('[data-grid-atoms]').uncheck()
    await p.selectOption('[data-grid-kind]','esp')
    await generate.click()
    await ready(p)
    const mapped=await colors(p)
    assert.ok(mapped.red>2000 && mapped.blue>2000)
    await p.fill('[data-grid-range]','0.005')
    await ready(p)
    assert.ok((await colors(p)).blue>mapped.blue)
    await p.setViewportSize({width:1360,height:840})
    await p.locator('#entry').evaluate(e=>e.style.width='1310px')
    await p.waitForFunction(()=>document.querySelector('[data-grid-canvas]').clientWidth>800)
    assert.ok(await p.locator('#entry').evaluate(e=>e.scrollWidth<=e.clientWidth))
  })
  await t.test('五类检查点网格与 α、β 轨道采用对应的命令参数',async t=>{
    const p=await open(t,true)
    const kinds=['homo','lumo','betaHomo','betaLumo','density','spin','esp']
    for (const kind of kinds) {
      await p.selectOption('[data-grid-kind]', kind)
      await p.click('[data-grid-generate]')
      await ready(p)
      assert.equal(await p.isVisible('[data-grid-potential]'),kind==='esp')
      assert.equal(await p.isVisible('[data-grid-neg]'),!['esp','density'].includes(kind))
    }
    assert.deepEqual(await p.evaluate(()=>calls),kinds.map(kind=>['choose_grid',{kind}]))
  })
  await t.test('取消、异常与卸载后的慢请求不会污染原图和其他页面',async t=>{
    const p=await open(t,true)
    await p.click('[data-grid-open]')
    await ready(p)
    const initial=await colors(p)
    await p.evaluate(()=>{window.cancelOpen=true})
    await p.click('[data-grid-open]')
    await ready(p)
    assert.deepEqual(await colors(p),initial)
    await p.evaluate(()=>{window.rejectOpen=true})
    await p.click('[data-grid-open]')
    await p.waitForFunction(()=>document.body.innerText.includes('网格文件错误'))
    assert.deepEqual(await colors(p),initial)
    await p.evaluate(()=>{window.rejectOpen=window.cancelOpen=false;window.pending=true})
    await p.click('[data-grid-open]')
    assert.ok(await p.isDisabled('[data-grid-generate]'))
    await p.evaluate(()=>{cleanup();document.querySelector('#entry').textContent='已切页';window.finish()})
    await p.waitForTimeout(90)
    assert.equal(await p.locator('#entry').innerText(),'已切页')
  })
  await t.test('无日志、无 WebGL 和无原生接口时仍可读入单轨道 Cube',async t=>{
    const p=await open(t,false)
    const g=model()
    const text=['test','offline','-2 '+g.origin.join(' '),...g.axes.map(row=>'-27 '+row.join(' ')),
      '1 0 -0.37 0 0','1 0 0.37 0 0','1 7',g.values.join(' ')].join('\n')
    await p.setInputFiles('[data-grid-file]',{name:'orbital.cube',mimeType:'text/plain',buffer:Buffer.from(text)})
    await ready(p)
    const {red,blue}=await colors(p)
    assert.ok(red>1500 && blue>1500)
    assert.ok(await p.isDisabled('[data-grid-generate]'))
    await p.setInputFiles('[data-grid-file]',{name:'truncated.cube',mimeType:'text/plain',buffer:Buffer.from(text.slice(0,-200))})
    await p.waitForFunction(()=>document.body.innerText.includes('仍显示上次载入的网格'))
    assert.match(await p.locator('.grid-fileline').innerText(),/orbital\.cube/)
    await p.setInputFiles('[data-grid-file]',{name:'zero.cube',mimeType:'text/plain',
      buffer:Buffer.from(text.replace(g.values.join(' '),g.values.map(()=>0).join(' ')))})
    await p.waitForFunction(()=>document.body.innerText.includes('常数'))
    assert.ok(await p.isDisabled('[data-grid-save]'))
    assert.ok(await p.isHidden('[data-grid-canvas]'))
  })
})
