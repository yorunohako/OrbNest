import { prepareStepMove, validateProject } from './flow.mjs'
import { chevron } from './island-arrow.mjs'

export function reorderButtons(index, count) {
  const button = (id, text, disabled) => '<button type="button" id="' + id + '" aria-label="' +
    text + '" title="' + text + '"' + (disabled ? ' disabled' : '') + '>' + chevron(id === 'down') + '</button>'
  return '<div class="reorder">' + button('up','上移',index === 0) + button('down','下移',index === count-1) + '</div>'
}

function sourceReview(changes, from, to) {
  const escape = value => value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
  return '<p>第 ' + (from+1) + ' 步移至第 ' + (to+1) + ' 位，' + changes.length +
    ' 处依赖将改变。以下编号均为移动前的编号。</p><div class="step-changes">' +
    changes.map(({name,before,after}) => '<div><b>' + escape(name) + '</b><p>移动前　' + escape(before) +
      '</p><p>移动后　' + escape(after) + '</p></div>').join('') +
    '</div><p>各步的原始坐标不变。是否读取检查点，请另行核对输入和计算日志。</p>'
}

const easing = 'cubic-bezier(.2,.78,.23,1)'
const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches
const rowId = row => row.querySelector('[data-step-id]').dataset.stepId

// 浮层既不抢指针，也不参与工作台通过 ID 查找按钮、步骤或移除入口。
function floatingCard(row, rect, horizontal) {
  const card = row.cloneNode(true)
  card.classList.remove('active')
  card.classList.add('step-float')
  card.classList.toggle('step-strip',horizontal)
  card.inert = true
  card.setAttribute('aria-hidden','true')
  for (const child of card.querySelectorAll('[id],[data-step-id],[data-remove]')) {
    child.removeAttribute('id')
    child.removeAttribute('data-step-id')
    child.removeAttribute('data-remove')
  }
  Object.assign(card.style, {left:rect.left+'px', top:rect.top+'px', width:rect.width+'px', height:rect.height+'px'})
  document.body.append(card)
  return card
}

function settle(list, rows, before) {
  const clip = list.getBoundingClientRect()
  const visible = rect => rect.top < clip.bottom && rect.bottom > clip.top &&
    rect.left < clip.right && rect.right > clip.left
  const positions = rows.map(row => row.getBoundingClientRect())
  rows.forEach((row,i) => {
    const rect = positions[i], old = before.get(rowId(row))
    if (!visible(rect) && (!old || !visible(old))) return
    if (!old) {
      row.animate([{backgroundColor:'#fbe7cf'},{backgroundColor:getComputedStyle(row).backgroundColor}],
        {duration:235,easing})
      return
    }
    const x = old.left - rect.left, y = old.top - rect.top
    if (Math.abs(x) + Math.abs(y) < 1) return
    row.animate([{translate:x+'px '+y+'px'}, {translate:'0 0'}], {duration:195,easing})
  })
}

export function bindStepOrder(list, {getProject, canEdit, select, confirm, commit, notify}) {
  let drag, projectId, dropped, leaving, handledPointer
  const strip = () => getComputedStyle(list).display === 'flex'
  const rows = () => [...list.children]
  const snapshot = () => ({project:getProject(), focus:document.activeElement, x:list.scrollLeft, y:list.scrollTop})
  function restore(start) {
    if (getProject() !== start.project) return
    list.scrollTo(start.x,start.y)
    if (start.focus?.isConnected && document.activeElement !== start.focus) start.focus.focus({preventScroll:true})
    if (start.positions && start.rows[0] === list.firstElementChild) settle(list,start.rows,start.positions)
  }

  function render(html) {
    cancel()
    leaving?.remove()
    leaving = null
    const project = getProject()
    const previous = rows()
    const animate = project.projectId === projectId && previous.length && !reduced() &&
      (previous.length !== project.steps.length || previous.some((row,i) => rowId(row) !== project.steps[i].id))
    projectId = project.projectId
    const before = dropped ?? new Map()
    const {scrollLeft,scrollTop} = list
    if (animate && !dropped) {
      const clip = list.getBoundingClientRect()
      const remaining = new Set(project.steps.map(step => step.id))
      const horizontal = strip()
      for (const row of previous) {
        const id = rowId(row), rect = row.getBoundingClientRect()
        before.set(id,rect)
        if (!remaining.has(id) && previous.length === project.steps.length+1 &&
            rect.top >= clip.top && rect.bottom <= clip.bottom && rect.left >= clip.left && rect.right <= clip.right) {
          const card = leaving = floatingCard(row,rect,horizontal)
          const fade = card.animate([{opacity:1,clipPath:'inset(0 round 11px)'},{
            opacity:0,clipPath:horizontal ? 'inset(0 50% round 11px)' : 'inset(50% 0 round 11px)'
          }],{duration:145,easing})
          fade.onfinish = () => card.remove()
        }
      }
    }
    list.innerHTML = html
    if (project.steps.length > 1) {
      for (const num of list.querySelectorAll('.num')) {
        num.classList.add('step-grip')
        num.title = '拖动调整顺序'
      }
    }
    list.scrollTo(scrollLeft,scrollTop)
    if (!animate) return
    // 等待同步 render() 完成 scrollIntoView，再用当前可见位置接续前一帧。
    const current = rows()
    queueMicrotask(() => {
      if (list.firstElementChild !== current[0]) return
      settle(list,current,before)
    })
  }

  async function move(start, to, button) {
    const {project,from,id} = start
    if (getProject() !== project) return
    if (!canEdit()) return list.scrollTo(start.x,start.y)
    try {
      // 松手重新核对，不提交拖动过程中缓存的候选结果。
      const {next,changes,conflict} = prepareStepMove(project,id)(to)
      if (conflict) throw new Error(conflict)
      if (changes.length) {
        // 对话框关闭时，卡片已在原位，不应从过期的指针坐标再次飞入。
        start.positions = null
        const ok = await confirm(sourceReview(changes,from,to))
        if (!ok) return restore(start)
        if (getProject() !== project) throw new Error('步骤已变化，请重新移动。')
        if (!canEdit()) return list.scrollTo(start.x,start.y)
      }
      const kind = to < from ? 'up' : 'down'
      dropped = start.positions
      commit(validateProject(next),{kind,position:to+1,count:project.steps.length,distance:Math.abs(to-from)})
      const target = button && list.querySelector('#'+button+':enabled')
      ;(target || list.querySelector('.active .entry'))?.focus({preventScroll:true})
    } catch (error) {
      restore(start)
      notify(error.message)
    } finally { dropped = null }
  }

  list.addEventListener('click',event => {
    const button = event.target.closest('.reorder button')
    if (!button || button.disabled || drag) return
    const start = snapshot()
    start.id = start.project.activeId
    start.from = start.project.steps.findIndex(step => step.id === start.id)
    move(start,start.from + (button.id === 'up' ? -1 : 1),button.id)
  })

  function lift(d) {
    d.horizontal = strip()
    d.container = list.getBoundingClientRect()
    d.rows = rows()
    for (const row of d.rows) for (const animation of row.getAnimations()) animation.cancel()
    d.rects = d.rows.map(row => row.getBoundingClientRect())
    d.plan = prepareStepMove(d.project,d.id)
    d.ghost = floatingCard(d.rows[d.from],d.anchor,d.horizontal)
    d.note = document.createElement('div')
    d.note.className = 'step-drop-note'
    document.body.append(d.note)
    list.classList.add('step-dragging')
    d.rows[d.from].classList.add('step-slot')
  }

  function preview(d, to) {
    if (d.to === to) return
    d.to = to
    const target = to < 0 ? d.from : to
    const axis = d.horizontal ? 'left' : 'top'
    const end = d.horizontal ? 'right' : 'bottom'
    const first = d.rects[d.from]
    const gap = d.rects[1][axis] - d.rects[0][end]
    const space = first[end] - first[axis] + gap
    for (let i = 0; i < d.rows.length; i++) {
      let offset = 0
      if (i === d.from) {
        const edge = target > i ? end : axis
        offset = d.rects[target][edge] - first[edge]
      } else if (i > d.from && i <= target) offset = -space
      else if (i < d.from && i >= target) offset = space
      d.rows[i].style.translate = d.horizontal ? offset+'px 0' : '0 '+offset+'px'
    }
    if (to < 0) {
      d.note.textContent = '松开取消'
      return
    }
    const {changes,conflict} = d.plan(to)
    d.note.textContent = '第 ' + (to+1) + ' 位 · ' + changes.length + ' 处来源变化' + (conflict ? ' · 循环依赖' : '')
  }

  function position(d) {
    const {xNow:x,yNow:y,container:r,horizontal:h} = d
    const rect = d.anchor
    const dx = x-d.x0, dy = y-d.y0
    d.ghost.style.transform = 'translate('+dx+'px,'+dy+'px)'
    const inside = x >= r.left && x < r.right && y >= r.top && y < r.bottom
    const coordinate = h ? x + list.scrollLeft - d.x : y + list.scrollTop - d.y
    const end = h ? 'right' : 'bottom'
    let to = inside ? d.rects.findIndex(box => coordinate <= box[end]) : -1
    if (inside && to === -1) to = d.rows.length-1
    preview(d,to)
    d.note.style.left = Math.max(8,Math.min(rect.left+dx,innerWidth-d.note.offsetWidth-8))+'px'
    const top = rect.top+dy
    d.note.style.top = Math.max(6,Math.min(top < 40 ? rect.bottom+dy+6 : top-35,innerHeight-36))+'px'
    const distance = h ? x-r.left : y-r.top
    const length = h ? r.width : r.height
    const edge = Math.min(42,length/4)
    const speed = distance < edge ? distance/edge-1 : distance > length-edge ? 1-(length-distance)/edge : 0
    d.speed = inside ? speed : 0
  }

  function frame(now) {
    const d = drag
    if (!d?.ghost) return
    if (d.project !== getProject() || list.closest('[inert]') || !list.getClientRects().length) return cancel()
    if (d.speed) {
      const amount = Math.sign(d.speed)*Math.max(1,Math.abs(d.speed)*Math.min(32,now-d.time)*.65)
      if (d.horizontal) list.scrollLeft += amount
      else list.scrollTop += amount
      position(d)
    }
    d.time = now
    d.frame = requestAnimationFrame(frame)
  }

  function release() {
    const d = drag
    drag = null
    if (list.hasPointerCapture(d.pointer)) list.releasePointerCapture(d.pointer)
    if (!d.ghost) return
    cancelAnimationFrame(d.frame)
    if (!reduced() && d.project === getProject()) {
      d.positions = new Map(d.rows.map((row,i) => [rowId(row),(i === d.from ? d.ghost : row).getBoundingClientRect()]))
    }
    d.ghost.remove()
    d.note.remove()
    list.classList.remove('step-dragging')
    d.rows[d.from].classList.remove('step-slot')
    for (const row of d.rows) row.style.removeProperty('translate')
  }

  function cancel() {
    if (!drag) return
    const d = drag
    release()
    restore(d)
  }

  // 轻点已由 pointerup 处理。失去捕获或 Esc 后再松手，也不能触发原按钮。
  list.addEventListener('click',event => {
    if (handledPointer !== undefined && event.pointerId === handledPointer) {
      handledPointer = undefined
      event.preventDefault()
      event.stopImmediatePropagation()
    }
  },true)
  list.addEventListener('pointerdown',event => {
    if (event.pointerId === handledPointer) handledPointer = undefined
    if (drag || !event.isPrimary || event.button !== 0 || list.childElementCount < 2) return
    const row = event.target.closest('.step')
    if (!row || event.target.closest('.reorder,button:not(.entry)')) return
    // 由稳定的列表捕获指针，避免名称按钮抢焦点或经过其他操作按钮时触发点击。
    event.preventDefault()
    handledPointer = event.pointerId
    if (!canEdit()) return
    const id = rowId(row)
    const start = snapshot()
    const from = start.project.steps.findIndex(step => step.id === id)
    if (from < 0) return
    list.setPointerCapture(event.pointerId)
    drag = {...start,id,from,anchor:row.getBoundingClientRect(),pointer:event.pointerId,x0:event.clientX,y0:event.clientY}
  })
  function track(event) {
    const d = drag
    if (d.project !== getProject()) return cancel()
    d.xNow = event.clientX
    d.yNow = event.clientY
    if (!d.ghost && Math.hypot(d.xNow-d.x0,d.yNow-d.y0) >= 5) {
      lift(d)
      d.time = performance.now()
      d.frame = requestAnimationFrame(frame)
    }
    if (d.ghost) position(d)
  }
  list.addEventListener('pointermove',event => {
    if (event.pointerId === drag?.pointer) track(event)
  })
  list.addEventListener('scroll',() => { if (drag?.ghost) position(drag) })
  list.addEventListener('pointerup',event => {
    if (event.pointerId !== drag?.pointer) return
    track(event)
    if (!drag) return
    const d = drag
    release()
    if (!d.ghost) {
      if (canEdit() && d.project === getProject()) select(d.id)
    } else if (d.to < 0 || d.to === d.from) restore(d)
    else move(d,d.to)
  })
  for (const type of ['lostpointercapture','pointercancel']) list.addEventListener(type,event => {
    if (event.pointerId === drag?.pointer) cancel()
  })
  window.addEventListener('blur',cancel)
  window.addEventListener('resize',cancel)
  window.addEventListener('keydown',event => {
    if (!drag || event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
    cancel()
  },true)
  document.addEventListener('visibilitychange',() => { if (document.hidden) cancel() })
  return {render}
}
