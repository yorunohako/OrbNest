import test from 'node:test'
import assert from 'node:assert/strict'
import { ELEMENTS } from '../ui/molecule.mjs'
import { PERIODIC, searchElements } from '../ui/periodic.mjs'

test('周期表覆盖 118 个原子序数，镧锕两行独立，元素格没有重叠', () => {
  assert.equal(PERIODIC.length, 118)
  assert.deepEqual(PERIODIC.map(a => a.symbol), ELEMENTS.slice(1))
  assert.equal(new Set(PERIODIC.map(a => a.name)).size, 118)
  assert.equal(new Set(PERIODIC.map(a => a.row + '/' + a.column)).size, 118)
  for (const [index, atom] of PERIODIC.entries()) {
    assert.equal(atom.z, index + 1)
    assert.ok(atom.column > 0 && atom.column <= 18)
    assert.match(atom.weight, /^(?:\d+\.\d+|\[\d+\])$/)
    assert.match(atom.name, /^\p{Script=Han}$/u)
  }
  const sequence = row => PERIODIC.filter(a => a.row === row).map(a => a.symbol).join(' ')
  assert.equal(sequence(6), 'Cs Ba Hf Ta W Re Os Ir Pt Au Hg Tl Pb Bi Po At Rn')
  assert.equal(sequence(8), 'La Ce Pr Nd Pm Sm Eu Gd Tb Dy Ho Er Tm Yb Lu')
  assert.equal(sequence(9), 'Ac Th Pa U Np Pu Am Cm Bk Cf Es Fm Md No Lr')
  for (const [symbol, column] of [['He',18], ['Cl',17], ['O',16], ['Fe',8], ['La',4], ['Og',18]]) {
    assert.equal(PERIODIC.find(a => a.symbol === symbol).column, column)
  }
})

test('按 IUPAC 2022 版保留有效尾零与方括号质量数', () => {
  const weight = symbol => PERIODIC.find(a => a.symbol === symbol).weight
  assert.equal(weight('H'), '1.0080')
  assert.equal(weight('Zr'), '91.224')
  assert.equal(weight('U'), '238.03')
  assert.equal(PERIODIC.filter(a => a.weight.startsWith('[')).length, 34)
  for (const [symbol, mass] of [['Tc',97], ['Pm',145], ['Lr',262], ['Hs',269], ['Mt',277], ['Fl',290], ['Og',294]]) {
    assert.equal(weight(symbol), '[' + mass + ']')
  }
})

test('符号精确匹配优先，中文、扩展汉字和序数都可直接定位', () => {
  for (const a of PERIODIC) {
    for (const query of [a.symbol.toLowerCase(), a.name, String(a.z)]) {
      assert.equal(searchElements(query)[0].symbol, a.symbol)
    }
  }
  assert.equal(searchElements(' Ｃｌ ')[0].symbol, 'Cl')
  assert.equal(searchElements(' １１８ ')[0].symbol, 'Og')
  assert.deepEqual(searchElements('119'), [])
  assert.deepEqual(searchElements('Xx'), [])
  assert.equal(searchElements(' ').length, 118)
})
