import test from 'node:test'
import assert from 'node:assert/strict'
import { parseLog, HARTREE_TO_KJ_MOL } from '../ui/results.mjs'
import { defaultCenter, contactsWithin, logStructure, parseCounterpoise, contactsCSV, counterpoiseCSV } from '../ui/interaction-view.mjs'

const atoms = [
  {element:'O',x:-1.4,y:0,z:0}, {element:'Ca',x:1,y:0,z:0}, {element:'O',x:1,y:1.8,z:2.4},
  {element:'H',x:1,y:0,z:0.4}, {element:'O',x:1,y:2.4,z:0}, {element:'N',x:1,y:3.001,z:0},
]
const cpBlock = [
  ' Counterpoise corrected energy = -9.95D+01',
  '             BSSE energy = 0.0020000000',
  '        sum of fragments = -99.4900000000',
  '  complexation energy = -7.53 kcal/mole (raw)',
  '  complexation energy = -6.28 kcal/mole (corrected)',
].join('\r\n')
const normal = '\r\n Normal termination of Gaussian 16'
const cpLog = ' #p HF/STO-3G Counterpoise=2\r\n SCF Done: E(RHF) = -49.0 A.U.\r\n' + cpBlock + normal
const close = (a,b) => assert.ok(Math.abs(a - b) < 1e-9, a + ' vs ' + b)

test('优先 Ca，按当前中心、元素和未舍入的三维距离筛选，边界包含等距原子', () => {
  const center = defaultCenter(atoms)
  assert.equal(center,1)
  const data = contactsWithin(atoms,center,['O'],3)
  assert.deepEqual(data.map(r => r.index),[0,4,2])
  close(data[2].distance,3)
  assert.deepEqual(contactsWithin(atoms,center,[],3).map(r => r.index),[3,0,4,2])
  assert.deepEqual(contactsWithin(atoms,center,['O','N'],3.001).map(r => r.index),[0,4,2,5])
  assert.equal(contactsWithin(atoms,center,['O'],2.3999999).length,0)
  assert.deepEqual(contactsWithin(atoms,0,['Ca'],2.4),[{index:1,distance:2.4}])
  assert.equal(defaultCenter([{element:'N'},{element:'Zn'}]),1)
  assert.equal(defaultCenter([]),-1)
})

test('拒绝非有限坐标、越界原子和非正距离，重合的不同原子可识别', () => {
  const bad = [...atoms,{...atoms[0],x:NaN}]
  assert.throws(() => contactsWithin(bad,1,[],2),/坐标/)
  for (const center of [-1,1.5,6]) assert.throws(() => contactsWithin(atoms,center,[],2),/中心/)
  for (const cutoff of [-1,0,Infinity,NaN]) assert.throws(() => contactsWithin(atoms,0,[],cutoff),/上限/)
  assert.equal(contactsWithin([atoms[0],atoms[0]],0,['O'],1)[0].distance,0)
})

test('日志结构取可识别的最后一步坐标，并记录原始行号和结束状态', () => {
  const table = ' Standard orientation:\n ----\n Center Atomic\n Number Number\n ----\n 1 20 0 0.0 0 0\n 2 8 0 2.1 0 0\n ----'
  const log = '#p HF/STO-3G\n' + table + normal + '\n#p UHF\n' + table.replace('2.1','2.5') + '\nError termination'
  const source = logStructure(parseLog(log))
  assert.deepEqual(source.atoms.map(a => a.element),['Ca','O'])
  assert.equal(source.atoms[1].x,2.5)
  assert.equal(source.step,2)
  assert.equal(source.line,12)
  assert.match(log.split(/\r?\n/)[source.line - 1],/Standard orientation/)
  assert.equal(source.status,'error')
  assert.equal(logStructure(parseLog('no coordinates')),null)
})

test('CP 总能与片段和复算未校正及校正值，保留报告精度、符号和行号', () => {
  const cp = parseCounterpoise(cpLog)
  assert.equal(cp.verified,true)
  assert.equal(cp.line,3)
  assert.equal(cp.lines.correctedKcal,7)
  assert.equal(cp.corrected,-99.5)
  close(cp.uncorrected,-99.502)
  close(cp.rawKj,-0.012*HARTREE_TO_KJ_MOL)
  close(cp.correctedKj,-0.010*HARTREE_TO_KJ_MOL)
  close(cp.correctedKj - cp.rawKj,cp.bsseKj)
  assert.equal(cp.rawKcal,-7.53)
  assert.equal(cp.correctedKcal,-6.28)
  const negative = parseCounterpoise(cpBlock.split('  complexation')[0].replace('0.002','-0.002') + normal)
  assert.equal(negative.verified,true)
  close(negative.uncorrected,-99.498)
  assert.ok(negative.bsseKj < 0)
  assert.match(negative.check,/总能差/)
  assert.equal(parseCounterpoise(' #p HF Counterpoise=2\n SCF Done: E(RHF) = -2.0 A.U.' + normal),null)
})

test('新汇总不能借用旧片段，未正常结束、缺项、错误单位、冲突报告值不得参与对照', () => {
  const truncated = parseCounterpoise(cpLog + '\n' + cpBlock.split('\r\n')[0] + normal)
  assert.equal(truncated.count,2)
  assert.equal(truncated.bsse,null)
  assert.equal(truncated.correctedKj,null)
  for (const text of [cpBlock,cpBlock+'\n Error termination',cpLog.replace('0.0020000000','NaN'),
    cpLog.replace('-7.53','-9.10'),cpLog.replace('kcal/mole','kJ/mol'),cpLog.replace('BSSE energy','BSSE energy = 0.002\n BSSE energy'),
    cpBlock + '\n--Link1--' + normal,cpLog + '\n#p new-job',cpBlock + '\n SCF Done: E(RHF) = -100.0 A.U.' + normal]) {
    const cp = parseCounterpoise(text)
    assert.equal(cp.verified,false,text)
    assert.ok(cp.issues.length)
    const row = counterpoiseCSV([{source:'test',cp}]).split('\r\n')[1]
    assert.match(row,/,,,,2625\.49963948,4\.184$/)
  }
})

test('CSV 保留一基原子序号和筛选条件，转义文件名，空结果也保留范围', () => {
  const source = '=HYPERLINK("test")'
  const center = 1, elements = ['O'], cutoff = 3
  const rows = contactsWithin(atoms,center,elements,cutoff)
  const csv = contactsCSV({source,atoms,center,elements,cutoff,rows})
  assert.match(csv,/"'=HYPERLINK\(""test""\)"/)
  assert.match(csv,/,2,"Ca",1,0,0,"O",3,3,1,"O"/)
  assert.equal(csv.trim().split('\r\n').length,4)
  assert.match(contactsCSV({source,atoms,center,elements,cutoff:0.2,rows:[]}),/,"O",0\.2,0,,,,,,/)
  const cp = parseCounterpoise(cpLog)
  const exported = counterpoiseCSV([{source,cp}])
  assert.match(exported,/"'=HYPERLINK/)
  assert.match(exported,/-7\.53,-6\.28/)
  assert.ok(exported.includes(String(cp.correctedKj)))
})
