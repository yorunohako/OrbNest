const groups = [
  ['几何与路径', ['constraints', 'qst', 'scan']],
  ['原子与模型', ['basis', 'fragments', 'amber', 'layers']],
  ['性质与环境', ['isotopes', 'light', 'solvent', 'nbo', 'checkpoint']],
]

export function openSpecial({ tools, ctx, id, state, preview, onApply }) {
  const initial = id ? tools.find(tool => tool.id === id) : tools[0]
  if (!initial) throw new Error('未找到对应的专项设置，请核对本步输入。')
  const dialog = document.createElement('dialog')
  dialog.className = 'special-dialog'
  dialog.setAttribute('aria-label', '专项设置')
  dialog.innerHTML = [
    '<div class="spec-head"><h2>专项设置</h2><span class="spec-step"></span>',
    '<small class="spec-count"></small><button type="button" aria-label="关闭专项设置">×</button></div>',
    '<div class="spec-body"><div class="spec-tools" role="group" aria-label="选择专项"></div>',
    '<div class="spec-editor"><h3></h3><div class="spec-form"></div></div>',
    '<div class="spec-preview"><div><h3>GJF 预览</h3><small></small></div>',
    '<pre tabindex="0" aria-label="GJF 全文"></pre>',
    '<p hidden>补全设置后可预览本步输入。</p></div></div>',
    '<div class="spec-foot"><p role="status" aria-live="polite"></p>',
    '<button type="button" data-special-cancel>取消</button>',
    '<button type="button" class="primary" data-special-apply disabled',
    ' title="应用当前专项设置（Ctrl+Enter）" aria-keyshortcuts="Control+Enter">应用到本步</button></div>',
  ].join('')
  const $ = selector => dialog.querySelector(selector)
  const nav = $('.spec-tools'), editor = $('.spec-editor'), form = $('.spec-form')
  const text = $('.spec-preview pre'), lines = $('.spec-preview small'), empty = $('.spec-preview p')
  const status = $('[role=status]'), apply = $('[data-special-apply]')
  const title = $('.spec-step')
  title.textContent = title.title = ctx.step?.name ?? ''
  const count = $('.spec-count')
  if (ctx.ids?.length) {
    count.textContent = '画布已选 ' + ctx.ids.length + ' 个原子'
    count.title = ctx.ids.join('、')
  }
  const drafts = new Map()
  const buttons = new Map()
  let active

  function message(value, error = false) {
    status.classList.toggle('spec-error', error)
    status.textContent = value
    status.scrollTop = 0
  }

  function updatePreview() {
    apply.disabled = true
    try {
      if (active.error) throw active.error
      const result = preview(active.tool.id, active.state)
      if (typeof result?.text !== 'string' || !result.text.trim()) throw new Error('未生成有效的 GJF 输入。')
      text.textContent = result.text
      lines.textContent = result.text.trimEnd().split(/\r\n?|\n/).length + ' 行'
      empty.hidden = true
      text.hidden = false
      message(result.note || '仅将当前专项设置应用到本步草稿。')
      apply.disabled = false
      return true
    } catch (error) {
      text.textContent = lines.textContent = ''
      text.hidden = true
      empty.hidden = false
      message(error.message || String(error), true)
      return false
    }
  }

  // Keep the original controls as well as their state. Incomplete numbers and
  // other uncommitted field values need to survive switching away and back.
  function activate(tool) {
    if (tool === active?.tool) return
    if (active) {
      active.scroll = editor.scrollTop
      active.previewScroll = text.scrollTop
    }
    const prior = drafts.get(tool)
    active = prior ?? { tool, root: document.createElement('div') }
    for (const [item, button] of buttons) {
      button.setAttribute('aria-pressed', String(item === tool))
      button.tabIndex = item === tool ? 0 : -1
    }
    $('.spec-editor h3').textContent = tool.label
    form.replaceChildren(active.root)
    if (!prior) {
      const draft = active
      try {
        const context = structuredClone(ctx)
        draft.state = structuredClone(tool === initial && state !== undefined ? state : tool.init(context))
        tool.mount(draft.root, context, draft.state, () => {
          if (active === draft && dialog.open) updatePreview()
        })
        drafts.set(tool, draft)
      } catch (error) {
        draft.error = error
        draft.root.textContent = '本项加载失败。可切换其他专项，或返回后重试。'
      }
    }
    updatePreview()
    editor.scrollTop = active.scroll ?? 0
    text.scrollTop = active.previewScroll ?? 0
  }

  const sections = new Map()
  for (const tool of tools) {
    const name = groups.find(([, ids]) => ids.includes(tool.id))?.[0] ?? '其他设置'
    if (!sections.has(name)) {
      const section = document.createElement('div')
      const heading = document.createElement('h4')
      heading.textContent = name
      section.append(heading)
      nav.append(section)
      sections.set(name, section)
    }
    const button = document.createElement('button')
    button.type = 'button'
    button.dataset.specialId = tool.id
    button.textContent = tool.label
    button.addEventListener('click', () => activate(tool))
    sections.get(name).append(button)
    buttons.set(tool, button)
  }

  nav.addEventListener('keydown', event => {
    const items = [...nav.querySelectorAll('button')]
    const index = items.indexOf(event.target)
    if (index < 0) return
    const next = { ArrowUp: (index + items.length - 1) % items.length,
      ArrowDown: (index + 1) % items.length, Home: 0, End: items.length - 1 }[event.key]
    if (next === undefined) return
    event.preventDefault()
    items[next].click()
    items[next].focus()
  })
  dialog.addEventListener('keydown', event => {
    event.stopPropagation()
    if (event.isComposing || !(event.ctrlKey || event.metaKey)) return
    if (event.key === 'Enter') {
      event.preventDefault()
      if (!event.repeat) apply.click()
    } else if (event.target === text && event.key.toLowerCase() === 'a') {
      event.preventDefault()
      document.getSelection().selectAllChildren(text)
    }
  })
  text.addEventListener('copy', event => {
    // Edge 的默认复制会省略末尾换行，GJF 的末尾空行需完整保留。
    const selection = document.getSelection()
    if (!event.clipboardData || selection.rangeCount !== 1 || selection.isCollapsed) return
    const range = selection.getRangeAt(0)
    if (!text.contains(range.commonAncestorContainer)) return
    event.clipboardData.setData('text/plain', range.toString())
    event.preventDefault()
  })
  apply.addEventListener('click', () => {
    if (!updatePreview()) return
    try {
      onApply(active.tool.id, structuredClone(active.state))
      dialog.close('applied')
    } catch (error) {
      message(error.message || String(error), true)
    }
  })
  $('.spec-head button').addEventListener('click', () => dialog.close())
  $('[data-special-cancel]').addEventListener('click', () => dialog.close())
  dialog.addEventListener('close', () => dialog.remove(), { once: true })
  document.body.append(dialog)
  dialog.showModal()
  activate(initial)
  buttons.get(initial).focus()
  return dialog
}
