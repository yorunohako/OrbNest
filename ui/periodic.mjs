import { ELEMENTS } from './molecule.mjs'

// IUPAC 2022-05-04 简明标准原子量（省略不确定度），方括号内为该版所列质量数。
// https://iupac.org/wp-content/uploads/2022/05/IUPAC_Periodic_Table-04May22.pdf
// 简体中文名参照中国化学会 https://www.chemsoc.org.cn/a2613.html
// 每行按原子序数排列；保留尾零和扩展区汉字。横坐标为表格列号，镧锕两行不表示族号。
const rows = [
  [1, 1, '氢 氦', '1.0080 4.0026'],
  [3, 2, '锂 铍 硼 碳 氮 氧 氟 氖', '6.94 9.0122 10.81 12.011 14.007 15.999 18.998 20.180'],
  [11, 3, '钠 镁 铝 硅 磷 硫 氯 氩', '22.990 24.305 26.982 28.085 30.974 32.06 35.45 39.95'],
  [19, 4, '钾 钙 钪 钛 钒 铬 锰 铁 钴 镍 铜 锌 镓 锗 砷 硒 溴 氪',
    '39.098 40.078 44.956 47.867 50.942 51.996 54.938 55.845 58.933 58.693 63.546 65.38 69.723 72.630 74.922 78.971 79.904 83.798'],
  [37, 5, '铷 锶 钇 锆 铌 钼 锝 钌 铑 钯 银 镉 铟 锡 锑 碲 碘 氙',
    '85.468 87.62 88.906 91.224 92.906 95.95 [97] 101.07 102.91 106.42 107.87 112.41 114.82 118.71 121.76 127.60 126.90 131.29'],
  [55, 6, '铯 钡', '132.91 137.33'],
  [57, 8, '镧 铈 镨 钕 钷 钐 铕 钆 铽 镝 钬 铒 铥 镱 镥',
    '138.91 140.12 140.91 144.24 [145] 150.36 151.96 157.25 158.93 162.50 164.93 167.26 168.93 173.05 174.97'],
  [72, 6, '铪 钽 钨 铼 锇 铱 铂 金 汞 铊 铅 铋 钋 砹 氡',
    '178.49 180.95 183.84 186.21 190.23 192.22 195.08 196.97 200.59 204.38 207.2 208.98 [209] [210] [222]'],
  [87, 7, '钫 镭', '[223] [226]'],
  [89, 9, '锕 钍 镤 铀 镎 钚 镅 锔 锫 锎 锿 镄 钔 锘 铹',
    '[227] 232.04 231.04 238.03 [237] [244] [243] [247] [247] [251] [252] [257] [258] [259] [262]'],
  [104, 7, '𬬻 𬭊 𬭳 𬭛 𬭶 鿏 𫟼 𬬭 鿔 鿭 𫓧 镆 𫟷 鿬 鿫',
    '[267] [268] [269] [270] [269] [277] [281] [282] [285] [286] [290] [290] [293] [294] [294]']
]

export const PERIODIC = rows.flatMap(([start, row, names, masses]) => {
  const weights = masses.split(' ')
  return names.split(' ').map((name, i) => {
    const z = start + i
    const column = z === 2 ? 18 : row <= 3 && i >= 2 ? i + 11 : weights.length === 15 ? i + 4 : i + 1
    return { z, symbol: ELEMENTS[z], name, weight: weights[i], row, column }
  })
})

export function searchElements(text) {
  const query = text.trim().normalize('NFKC').toLowerCase()
  if (!query) return PERIODIC
  return PERIODIC.filter(a => a.name === query || String(a.z) === query || a.symbol.toLowerCase().startsWith(query))
    .sort((a, b) => a.symbol.length - b.symbol.length)
}

function massLabel(atom) {
  return atom.weight.startsWith('[') ? '同位素质量数' : '相对原子质量'
}

export function bindPeriodic(button, { onPick }) {
  const panel = document.createElement('dialog')
  panel.className = 'periodic-panel'
  panel.id = button.id + '-periodic'
  panel.setAttribute('aria-label', '元素周期表')
  panel.innerHTML = `
    <div class="pt-bar">
      <strong>元素周期表</strong>
      <div class="pt-search">
        <svg aria-hidden="true" viewBox="0 0 20 20"><circle cx="8.5" cy="8.5" r="5.75"/><path d="m13 13 4 4"/></svg>
        <input type="search" aria-label="查找元素" placeholder="符号、中文名或原子序数" autocomplete="off" spellcheck="false" autofocus>
      </div>
    </div>
    <div class="pt-table">
      <div class="pt-detail" role="status" aria-atomic="true"></div>
      <span class="pt-gap" style="grid-area:6/3">57<br>–71</span>
      <span class="pt-gap" style="grid-area:7/3">89<br>–103</span>
      <span class="pt-series" style="grid-area:9/1/10/4">镧系</span>
      <span class="pt-series" style="grid-area:10/1/11/4">锕系</span>
    </div>
    <div class="pt-note"><span>IUPAC 2022</span><span>无标准原子量时，方括号内为同位素质量数</span></div>`
  document.body.append(panel)
  const input = panel.querySelector('input')
  const grid = panel.querySelector('.pt-table')
  const detail = panel.querySelector('.pt-detail')
  let selected, active, matches
  const cells = new Map()
  for (const atom of PERIODIC) {
    const { z, symbol, name, row, column, weight } = atom
    const cell = document.createElement('button')
    cell.type = 'button'
    cell.dataset.symbol = symbol
    cell.style.gridArea = `${row > 7 ? row + 1 : row}/${column}`
    cell.className = 'pt-cell ' + (row > 7 ? 'pt-f' : column <= 2 ? 'pt-left' : column >= 13 ? 'pt-right' : '')
    cell.innerHTML = `<small>${z}</small><b>${symbol}</b><small class="pt-weight">${weight}</small>`
    cell.setAttribute('aria-label', `${z} ${symbol} ${name}，${massLabel(atom)} ${weight}`)
    cell.addEventListener('pointerenter', () => inspect(atom))
    cell.addEventListener('focus', () => activate(atom))
    cell.addEventListener('click', () => pick(atom))
    cells.set(atom, cell)
    grid.append(cell)
  }
  grid.addEventListener('pointerleave', () => inspect(active))

  function inspect(atom) {
    detail.innerHTML = atom
      ? `<b>${atom.symbol}</b><div><strong>${atom.name}</strong>　原子序数 ${atom.z}<br>${massLabel(atom)} <em>${atom.weight}</em></div>`
      : '未找到元素'
  }
  function activate(atom) {
    if (active) {
      cells.get(active).tabIndex = -1
      cells.get(active).classList.remove('pt-match')
    }
    active = atom
    if (atom) {
      const cell = cells.get(atom)
      cell.tabIndex = 0
      cell.classList.toggle('pt-match', matches !== PERIODIC)
    }
    inspect(atom)
  }
  function filter() {
    matches = searchElements(input.value)
    for (const [atom, cell] of cells) {
      cell.disabled = matches !== PERIODIC && !matches.includes(atom)
      cell.tabIndex = -1
    }
    activate(matches === PERIODIC ? selected : matches[0])
  }
  function set(symbol) {
    const atom = PERIODIC.find(a => a.symbol === symbol)
    if (!atom) throw new RangeError('无法识别该元素')
    selected = atom
    button.value = symbol
    button.title = `选择元素 · ${symbol} ${atom.name}`
    button.setAttribute('aria-label', button.title)
    button.textContent = symbol
    for (const [item, cell] of cells) cell.setAttribute('aria-pressed', String(item === atom))
    if (panel.open) filter()
  }
  async function pick(atom) {
    close()
    if (await onChoose(atom.symbol) !== false) set(atom.symbol)
  }
  function position() {
    const rect = button.getBoundingClientRect()
    const x = rect.left + rect.width / 2 - panel.offsetWidth / 2
    const left = (button.closest('main')?.getBoundingClientRect().left ?? 0) + 10
    const below = rect.bottom + 8
    const above = rect.top - panel.offsetHeight - 8
    const y = below + panel.offsetHeight + 10 <= innerHeight || above < 10 ? below : above
    panel.style.left = Math.round(Math.max(10, Math.min(Math.max(left, x), innerWidth - panel.offsetWidth - 10))) + 'px'
    panel.style.top = Math.round(Math.max(10, Math.min(y, innerHeight - panel.offsetHeight - 10))) + 'px'
  }
  let onChoose = onPick
  function open(handler = onPick) {
    if (panel.open || button.disabled) return
    onChoose = handler
    input.value = ''
    filter()
    panel.showModal()
    position()
    button.setAttribute('aria-expanded', 'true')
    window.addEventListener('resize', position)
  }
  function close() {
    if (!panel.open) return
    window.removeEventListener('resize', position)
    panel.close()
    button.setAttribute('aria-expanded', 'false')
    button.focus({ preventScroll: true })
  }
  input.addEventListener('input', filter)
  panel.addEventListener('cancel', event => { event.preventDefault(); close() })
  // 点击透明背景只关闭选择器。完整的指针按下和松开都留在顶层，避免给画布添加原子。
  panel.addEventListener('click', event => {
    if (event.target !== panel) return
    const r = panel.getBoundingClientRect()
    if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) close()
  })
  panel.addEventListener('keydown', event => {
    event.stopPropagation()
    if (event.isComposing) return
    const key = event.key
    if (key === 'Escape') { event.preventDefault(); close(); return }
    if (!active) return
    if (key === 'Enter' && event.target === input) { event.preventDefault(); pick(active); return }
    if (!key.startsWith('Arrow')) return
    const vertical = key === 'ArrowUp' || key === 'ArrowDown'
    if (event.target === input && !vertical) return
    event.preventDefault()
    const step = key === 'ArrowUp' || key === 'ArrowLeft' ? -1 : 1
    if (matches !== PERIODIC) {
      const index = (matches.indexOf(active) + step + matches.length) % matches.length
      activate(matches[index])
      if (event.target !== input) cells.get(active).focus()
      return
    }
    const axis = vertical ? 'row' : 'column'
    const other = vertical ? 'column' : 'row'
    const next = matches.filter(a => a[other] === active[other] && (a[axis] - active[axis]) * step > 0)
      .sort((a, b) => step * (a[axis] - b[axis]))[0]
    const target = event.target === input || !next ? active : next
    cells.get(target).focus()
  })
  button.classList.add('pt-trigger')
  button.setAttribute('aria-haspopup', 'dialog')
  button.setAttribute('aria-controls', panel.id)
  button.setAttribute('aria-expanded', 'false')
  button.addEventListener('click', () => open())
  set(button.value || 'C')
  return { open, close, set }
}
