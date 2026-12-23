import test from 'node:test'
import assert from 'node:assert/strict'
import { Worker } from 'node:worker_threads'
import { prepareGrid, isosurface } from '../ui/grid-mesh.mjs'
import { fitView, drawGrid } from '../ui/grid-render.mjs'

function plane() {
  const values=[]
  for (let x=0;x<9;x++) for (let y=0;y<9;y++) for (let z=0;z<9;z++) values.push(z-4)
  return prepareGrid({kind:'cube',name:'sample.cub',origin:[-4,-4,-4],dims:[9,9,9],
    axes:[[1,0,0],[0,1,0],[0,0,1]],atoms:[{atomicNumber:1,x:0,y:0,z:0}],values})
}

test('网格交互 · 独立线程分片上报进度，两相位与同步网格一致', {timeout:4000}, async t=>{
  // Only bridge the browser's dedicated-worker message API. Run the actual module in a separate thread.
  const url=new URL('../ui/grid-worker.mjs',import.meta.url)
  const worker=new Worker(`
    const {parentPort}=require('node:worker_threads')
    globalThis.self=globalThis
    self.postMessage=(message,transfer)=>parentPort.postMessage(message,transfer)
    import(${JSON.stringify(url.href)}).then(()=>parentPort.on('message',data=>self.onmessage({data})))
  `,{eval:true})
  t.after(()=>worker.terminate())
  const grid=plane(), progress=[]
  const result=new Promise((resolve,reject)=>{
    worker.on('error',reject)
    worker.on('message',data=>{
      if (data.error) reject(Error(data.error))
      else if(data.meshes) resolve(data.meshes)
      else progress.push(data.progress)
    })
  })
  worker.postMessage({grid,levels:[1,-1]})
  const meshes=await result
  assert.ok(progress.some(n=>n>0 && n<1))
  assert.ok(progress.every((n,i)=>n<=1 && (!i || progress[i-1]<=n)))
  assert.deepEqual(meshes,[isosurface(grid,1),isosurface(grid,-1)])
})

test('网格交互 · 透明底保留表面不透明度和背后的实心原子，纯色底正确混合',()=>{
  const grid=plane(), meshes=[isosurface(grid,1)]
  const view={...fitView(grid,meshes),yaw:0,pitch:0}
  const canvas={width:100,height:100,getContext:()=>({
    createImageData:(w,h)=>({data:new Uint8ClampedArray(4*w*h)}),
    putImageData:({data})=>canvas.data=data
  })}
  const at=(x,y)=>Array.from(canvas.data.slice((y*100+x)*4,(y*100+x)*4+4))
  const options={background:'transparent',atoms:true,opacity:.5,colors:{positive:'#00ff00'}}
  drawGrid(canvas,grid,meshes,view,options)
  assert.deepEqual(at(0,0),[0,0,0,0])
  const [r,g,b,a]=at(40,40)
  assert.ok(g>r && g>b)
  assert.equal(a,128)
  assert.equal(at(50,50)[3],255)
  // Face the highlight, where a saturated channel would otherwise exceed 255.
  Object.assign(view,{yaw:-.23,pitch:-.294})
  drawGrid(canvas,grid,meshes,view,options)
  const transparent=canvas.data
  drawGrid(canvas,grid,meshes,view,{...options,background:'#c08040'})
  assert.deepEqual(at(0,0),[192,128,64,255])
  assert.equal(at(40,40)[3],255)
  for(let i=0;i<transparent.length;i+=4) {
    const alpha=transparent[i+3]/255
    for(const [c,base] of [192,128,64].entries()) {
      const shown=transparent[i+c]*alpha + base*(1-alpha)
      assert.ok(Math.abs(canvas.data[i+c]-shown)<=1.5)
    }
  }
})

test('网格交互 · 顺时针转 90° 后原子、等值面、法线和电势与旋转后的坐标一致',()=>{
  const canvas={width:160,height:120,getContext:()=>({
    createImageData:(w,h)=>({data:new Uint8ClampedArray(w*h*4)}),
    putImageData:({data})=>canvas.pixels=data
  })}
  const view={x:0,y:0,z:0,yaw:0,pitch:0,zoom:1,width:8.4,height:9.48,panX:4,panY:-3}
  const options={ratio:2,background:'transparent',atoms:true,opacity:.5,range:1}
  function scene(roll,rotated) {
    const rotate=(x,y,z)=>rotated?[y,-x,z]:[x,y,z]
    const [x,y,z]=rotate(2,0,0)
    const grid={kind:'esp',potential:[-1,0,1],atoms:[{element:'H',x,y,z}],bonds:[]}
    const vertices=[[-1,-1],[1,1],[0,0]].flatMap(([dx,esp],i)=>
      [...rotate(2+dx,i===2?1:-1,1),...rotate(.3,.4,.86),esp])
    const [[cx,cy]]=drawGrid(canvas,grid,[{level:.1,triangles:[0,1,2],vertices}],{...view,roll},options)
    assert.ok(Math.abs(cx-88)<1e-8 && Math.abs(cy-74)<1e-8)
    return canvas.pixels
  }
  const reference=scene(0,true)
  assert.ok(reference.some((v,i)=>i%4===3 && v===128))
  const actual=scene(Math.PI/2,false)
  assert.ok(actual.every((v,i)=>v===reference[i]))
})
