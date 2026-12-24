import test from 'node:test'
import assert from 'node:assert/strict'
import {captionAt, continueArt, drawArt, duration, eraseAt, usesLiveOrbit} from '../ui/island-art.mjs'

function shape(svg, tag) {
  const item = svg.match(new RegExp('<' + tag + ' [^>]*>'))?.[0]
  assert.ok(item, `missing ${tag} in ${svg}`)
  return Object.fromEntries(Array.from(item.matchAll(/([\w-]+)="([^"]+)"/g),
    ([,name,value]) => [name, Number.isNaN(+value) ? value : +value]))
}
const circle = (...args) => shape(drawArt(...args),'circle')
const near = (a,b,epsilon = .002) => assert.ok(Math.abs(a-b) < epsilon, `${a} ≠ ${b}`)

test('全片时长含展开与收起，文字在轨道和穿越的终点切换', () => {
  for (const [kind,time] of Object.entries({
    save:1800, saveAs:1800, submit:1800, result:1800, up:1270, down:1270,
    import:1350, export:1350, minus:1760, undo:2140, redo:1600, cancel:2145, erase:1680
  })) {
    assert.equal(duration(kind,'success'),time)
    assert.equal(usesLiveOrbit(kind,'success'),false)
  }
  assert.equal(duration('result','blocked'),2030)
  for (const [kind,state,time] of [
    ['save','success',690], ['saveAs','failure',690], ['submit','success',690],
    ['result','blocked',730], ['import','success',460], ['export','success',460], ['cancel','success',1345]
  ]) {
    assert.equal(captionAt(kind,state,time-1),'pending')
    assert.equal(captionAt(kind,state,time),'result')
    assert.equal(captionAt(kind,'pending',60000),'pending')
  }
})

test('普通提示在长文停留和悬停期间持续绕行，保留原轨道和静态图标', () => {
  for (const [kind,state] of [['notice','info'],['notice','success'],['result','info'],['cancel','info'],['cancel','pending']]) {
    assert.equal(usesLiveOrbit(kind,state),true)
    const at = ms => drawArt(kind,state,ms)
    const still = drawArt(kind,state,0,{reduced:true})
    const ring = shape(still,'ellipse')
    assert.equal(still,drawArt(kind,state,60000,{reduced:true}))
    near(shape(still,'circle').cx,ring.rx * Math.SQRT1_2)
    near(shape(still,'circle').cy,-ring.ry * Math.SQRT1_2)
    for (const ms of [210,1640,3810,60000]) {
      const a = shape(at(ms),'circle'), b = shape(at(ms+210),'circle')
      assert.deepEqual(shape(at(ms),'ellipse'),ring)
      assert.equal(a.fill,'#ffb263')
      near(Math.hypot(a.cx/ring.rx,a.cy/ring.ry),1)
      near(b.cx/ring.rx,a.cy/ring.ry)
      near(b.cy/ring.ry,-a.cx/ring.rx)
      assert.equal(at(ms+840),at(ms))
    }
  }
})

test('受阻球从左侧接触墙面，再反向减速停稳，球体始终在墙外', () => {
  const at = t => circle('result','blocked',t)
  const wall = shape(drawArt('result','blocked',842),'line')
  const edge = wall.x1 - wall['stroke-width']/2
  assert.equal(wall.opacity,1)
  for (let ms = 730; ms <= 1020; ms++) {
    const ball = at(ms)
    assert.equal(ball.cy,0)
    assert.ok(ball.cx + ball.r <= edge)
  }
  near(at(842).cx + at(842).r,edge)
  const incoming = at(842).cx - at(841).cx
  const reflected = at(842).cx - at(843).cx
  assert.ok(incoming > reflected && reflected > 0)
  near(at(730).cx - at(729).cx,incoming)
  near(at(842).cx - at(1020).cx,7.5)
  assert.ok(at(842).cx - at(902).cx > at(902).cx - at(962).cx)
  near(at(1019).cx,at(1020).cx)
  assert.deepEqual(at(1020),at(60000))
})

test('失败从正上方静止释放，落距与时间平方成正比，底点与竖线间留空', () => {
  const at = t => circle('save','failure',t)
  const start = at(690), end = at(940)
  near(start.cy,-7.6)
  near(at(689).cx,start.cx)
  near(at(691).cy,start.cy)
  near(at(815).cy - start.cy,(end.cy - start.cy)/4)
  for (const t of [690,750,940,60000]) assert.equal(at(t).cx,0)
  const stem = shape(drawArt('save','failure',940),'line')
  assert.ok(stem.y2 + stem['stroke-width']/2 < end.cy - end.r)
  assert.deepEqual(end,at(60000))
})

test('等待真实回执时持续绕行，回执到达不跳位或提前显示结果', () => {
  for (const kind of ['save','saveAs','submit','result']) {
    assert.equal(usesLiveOrbit(kind,'pending'),true)
    const pending = ms => drawArt(kind,'pending',ms)
    for (const ms of [690,2000,60000]) {
      assert.doesNotMatch(pending(ms),/<line/)
      assert.equal(shape(pending(ms),'ellipse')['stroke-opacity'],.61)
      assert.notDeepEqual(shape(pending(ms),'circle'),shape(pending(ms+70),'circle'))
      assert.equal(pending(ms),pending(ms+840))
    }
    for (const state of ['failure','success','blocked']) {
      assert.equal(usesLiveOrbit(kind,state),false)
      for (const ms of [128,437,673,690,720,1400,3580,60000]) {
        const opts = continueArt(kind,state,{kind,state:'pending',ms})
        assert.equal(drawArt(kind,state,0,opts),pending(ms))
        assert.ok(duration(kind,state,opts) < duration(kind,state))
        assert.equal(captionAt(kind,state,0,opts),'pending')
        if (ms===128) {
          const receipt = (state==='blocked'?730:690) - ms
          assert.equal(captionAt(kind,state,receipt-1,opts),'pending')
          assert.equal(captionAt(kind,state,receipt,opts),'result')
        }
        assert.equal(captionAt(kind,state,60000,opts),'result')
        assert.equal(drawArt(kind,state,60000,opts),drawArt(kind,state,60000))
      }
    }
  }
})

test('迟到的回执沿原方向接近对勾、下落或反弹起点', () => {
  const kind = 'save'
  for (const state of ['success','failure','blocked']) {
    for (let ms=2000;ms<2840;ms+=29) {
      const opts = continueArt(kind,state,{kind,state:'pending',ms})
      const at = t => circle(kind,state,t,opts)
      let previous = at(0), t=0
      while (t<530 && captionAt(kind,state,t,opts)==='pending') {
        const next = at(t)
        assert.ok(Math.hypot(next.cx-previous.cx,next.cy-previous.cy)<1.3)
        if(state!=='blocked') assert.ok(previous.cx*next.cy-previous.cy*next.cx<.02)
        previous=next
        t+=5
      }
      assert.ok(t<=520)
      const finish = at(t)
      assert.ok(Math.hypot(finish.cx-previous.cx,finish.cy-previous.cy)<1.3)
      if (state==='failure') near(finish.cy,-7.6,.01)
      if (state==='success') near(finish.cx,-8.65,.4)
      if (state==='blocked') near(finish.cy,0)
    }
  }
})

test('保存失败的轨道仍在移动时接到重试成功，从当前角度转向对勾起点', () => {
  const old = {kind:'save',state:'failure',ms:550}
  const opts = continueArt('save','success',old)
  assert.equal(drawArt('save','success',0,opts),drawArt('save','failure',550))
  const last = circle('save','success',500,opts)
  near(last.cx,8.7)
  near(last.cy,-6)
})

test('失败重试从当时的落点回到轨道，连着第二次失败也不会跳回中央', () => {
  for (const ms of [802,940,5000]) {
    const kind = 'save'
    const opts = continueArt(kind,'pending',{kind,state:'failure',ms})
    const at = t => circle(kind,'pending',t,opts)
    assert.deepEqual(at(0),circle(kind,'failure',ms))
    assert.ok(at(0).cy > at(66).cy && at(66).cy > at(132).cy)
    near(at(132).cy,-7.6)
    assert.ok(Math.abs(at(222).cx) > 1)
    for (const t of [53,297,3000]) {
      const again = continueArt(kind,'failure',{kind,state:'pending',ms:t,opts})
      near(circle(kind,'failure',0,again).cy,at(t).cy)
      near(circle(kind,'failure',0,again).cx,at(t).cx)
    }
  }
})

test('移除、撤销和重做只绘制对称线段，短笔触不退化成圆点', () => {
  for (const kind of ['minus','undo','redo']) {
    for (let ms=0;ms<duration(kind,'success');ms+=7) {
      const svg=drawArt(kind,'success',ms)
      assert.doesNotMatch(svg,/<(?:circle|ellipse)/)
      if(!svg) continue
      const stroke=shape(svg,'line')
      const len=Math.hypot(stroke.x2-stroke.x1,stroke.y2-stroke.y1)
      const weight=Number(svg.match(/stroke-width="([^"]+)"/)[1])
      assert.ok(weight<=len*.4+.002)
      assert.ok(stroke.opacity>=0 && stroke.opacity<=1)
      if(len>=3.6) near(stroke.opacity,1)
      if(!len) near(stroke.opacity,0)
    }
  }
})

test('满线撤销跳过展开，按 380、120、340 毫秒收短、逆转和收尽，重做保留原时长', () => {
  const opts = continueArt('undo','success',{kind:'minus',state:'success',ms:490})
  const at = ms => drawArt('undo','success',ms,opts)
  const stroke = ms => shape(at(ms),'line')
  assert.equal(duration('undo','success',opts),1900)
  assert.equal(at(0),drawArt('minus','success',490))
  near(stroke(0).x2,10.3)
  assert.ok(stroke(1).x2 < stroke(0).x2)
  near(stroke(190).x2,8.55)
  near(stroke(380).x2,6.8)
  near(stroke(380).y2,0)
  near(stroke(440).x2,5.7 * Math.SQRT1_2)
  near(stroke(440).y2,-5.7 * Math.SQRT1_2)
  near(stroke(500).x2,0)
  near(stroke(500).y2,-4.6)
  near(stroke(670).y2,-2.3)
  near(stroke(840).opacity,0)
  for (const [undo,redo] of [[0,540],[190,465],[380,390],[440,330],[500,270],[670,225],[840,180]]) {
    assert.equal(at(undo),drawArt('undo','success',240+undo))
    assert.equal(at(undo),drawArt('redo','success',redo))
  }
})

test('移除、撤销、重做从任意进度折返，线长、中心和颜色连续', () => {
  const paint = ({kind,ms,opts}) => drawArt(kind,'success',ms,opts)
  for (const ms of [120,200,335,490,900]) {
    let last = {kind:'minus',state:'success',ms}
    for (const [kind,step] of [['undo',193],['redo',55],['undo',77],['redo',920]]) {
      const opts = continueArt(kind,'success',last)
      assert.equal(drawArt(kind,'success',0,opts),paint(last))
      last = {kind,state:'success',ms:step,opts}
      const stroke = shape(paint(last),'line')
      near(stroke.x1,-stroke.x2)
      near(stroke.y1,-stroke.y2)
    }
    assert.equal(paint(last),drawArt('minus','success',600))
  }
  for (const [kind,other,start,end] of [['undo','redo',240,1080],['redo','undo',180,540]]) {
    for (let ms = start; ms <= end; ms += 7) {
      const opts = continueArt(other,'success',{kind,state:'success',ms})
      assert.equal(drawArt(other,'success',0,opts),drawArt(kind,'success',ms))
    }
  }
  // Halfway through the turn, both clocks resume without an entrance pause.
  const redo = continueArt('redo','success',{kind:'undo',state:'success',ms:680})
  near(duration('redo','success',redo),60+150+900+160)
  near(shape(drawArt('redo','success',60,redo),'line').x2,6.8)
  const undo = continueArt('undo','success',{kind:'redo',state:'success',ms:330})
  near(duration('undo','success',undo),60+340+900+160)
  near(shape(drawArt('undo','success',60,undo),'line').y2,-4.6)
})

test('导入和导出是同一重力轨迹的正放和倒放，球在边缘有速度', () => {
  const y = t => circle('import','success',180+t).cy
  near(y(0),-19.6)
  near(y(280),19.6)
  assert.ok(y(1) > y(0) && y(280) - y(279) > y(1) - y(0))
  for (let t = 0; t <= 280; t += 7) near(y(t),circle('export','success',460-t).cy)
  for (const kind of ['import','export']) {
    assert.equal(usesLiveOrbit(kind,'info'),false)
    assert.equal(drawArt(kind,'info',250),drawArt(kind,'success',250))
  }
})

test('取消计算先眨眼再慢闭，只有闭合后才收窄。删除线和文字同步淡出', () => {
  const cancel = ms => drawArt('cancel','success',ms)
  assert.ok(shape(cancel(650),'ellipse').ry < 1)
  near(shape(cancel(800),'ellipse').ry,7.6)
  near(shape(cancel(1155),'line').x2,8.65)
  assert.ok(shape(cancel(1250),'line').x2 < 8.65)
  assert.deepEqual(eraseAt(630),{progress:0,opacity:1})
  assert.deepEqual(eraseAt(815),{progress:.5,opacity:1})
  assert.deepEqual(eraseAt(1410),{progress:1,opacity:.5})
  assert.deepEqual(eraseAt(1520),{progress:1,opacity:0})
})

test('减少动态效果时直达终态，待处理请求不会提前成功', () => {
  const opts = {reduced:true}
  for (const [kind,state] of [['save','success'],['save','failure'],
    ['result','blocked'],['import','success'],['cancel','success'],['undo','success']]) {
    assert.equal(drawArt(kind,state,0,opts),drawArt(kind,state,60000))
    assert.equal(captionAt(kind,state,0,opts),state === 'pending' ? 'pending' : 'result')
  }
  for (const kind of ['save','saveAs','submit','result','cancel']) {
    const waiting = drawArt(kind,'pending',0,opts)
    assert.equal(waiting,drawArt(kind,'pending',60000,opts))
    assert.match(waiting,/<ellipse/)
    assert.doesNotMatch(waiting,/<line/)
    assert.equal(captionAt(kind,'pending',0,opts),'pending')
  }
  assert.deepEqual(eraseAt(0,opts),{progress:1,opacity:1})
})
