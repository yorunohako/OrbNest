import test from 'node:test'
import assert from 'node:assert/strict'
import { bindNavigation } from '../ui/navigation.mjs'

// Send pointer events in CSS pixels, with coordinates relative to the pivot.
function drag([x,y],[u,v],steps,[panX,panY]=[0,0]) {
  const canvas=new EventTarget()
  const box={left:11,top:18,width:357,height:303}
  canvas.getBoundingClientRect=()=>box
  const view={panX,panY,roll:0}
  const navigation=bindNavigation(canvas,{getView:()=>view,onChange(){}})
  function send(type,t) {
    canvas.dispatchEvent(Object.assign(new Event(type),{
      button:2,pointerId:1,
      clientX:box.left+box.width/2+panX+x+t*(u-x),
      clientY:box.top+box.height/2+panY+y+t*(v-y)
    }))
  }
  send('pointerdown',0)
  for(let i=1;i<=steps;i++) send('pointermove',i/steps)
  send('pointerup',1)
  navigation.destroy()
  return view.roll
}

function near(actual,expected) {
  assert.ok(Math.abs(actual-expected)<1e-10,`预期 ${expected} rad，实际 ${actual} rad`)
}

test('右键掠过支点时，同一条直线分成 1、6 或 100 段，平移前后转角都一致',()=>{
  const angles=[1,6,100].map(n=>drag([-65,8],[65,8],n))
  assert.ok(angles.every(a=>Math.abs(a-angles[0])<1e-10),
    `各采样数对应的转角（度）为 ${angles.map(a=>a*180/Math.PI)}`)
  assert.ok(angles[0]<0 && angles[0]>-Math.PI)
  for(const n of [1,6,100]) {
    near(drag([-65,8],[65,8],n,[35,-16]),angles[0])
    near(drag([65,8],[-65,8],n),-angles[0])
    // Rotate this same chord by the angle of a 3-4-5 triangle.
    near(drag([-45.4,-47.2],[32.6,56.8],n),angles[0])
  }
})

test('右键穿心不翻转，靠近支点平滑减速，相切和外圈逐角跟随',()=>{
  for(const n of [1,6,100]) {
    near(drag([-65,0],[65,0],n),0)
    near(drag([0,0],[0,65],n),0)
    near(drag([-8,3],[8,3],n),-16*3/18**2)
    for(const y of [18,42]) near(drag([-65,y],[65,y],n),-2*Math.atan2(65,y))
  }
})
