import test from 'node:test'
import assert from 'node:assert/strict'
import { parseSpin, spinRows, spinCSV } from '../ui/spin-view.mjs'

const header = ` Entering Gaussian System
 #p UB3LYP/6-31G(d) SP
 ----------------
 Charge = 0 Multiplicity = 2
 NAtoms= 2 NActive=2
 Standard orientation:
 ----------------
 Center Atomic Atomic Coordinates (Angstroms)
 Number Number Type X Y Z
 ----------------
 1 8 0 0.000000 0.000000 0.000000
 2 1 0 0.970000 0.000000 0.000000
 ----------------
 5 alpha electrons 4 beta electrons
 Initial guess <Sx>= 0 <Sy>= 0 <Sz>= 0.5000 <S**2>= 0.9555 S= 0.5`
const scf = ' SCF Done: E(UB3LYP) = -75.0 A.U. after 9 cycles'
const s2 = ` <Sx>= 0.0000 <Sy>= 0.0000 <Sz>= 0.5000 <S**2>= 0.7900 S= 0.52
 S**2 before annihilation 0.7900, after 0.7510`
const table = ` Population analysis using the SCF density.
 Mulliken charges and spin densities:
       1        2
 1 O -0.250000 1.125000
 2 H  0.250000 -1.25000D-01
 Sum of Mulliken charges = 0.00000 1.00000`
const folded = ` Mulliken charges and spin densities with hydrogens summed into heavy atoms:
    1   2
 1 O 0.000000 1.000000`
const normal = ' Normal termination of Gaussian 16'
const deck = (...lines) => lines.join('\n') + '\n'
const log = deck(header,scf,s2,table,folded,normal)

test('保留原子行、负自旋和 Å 坐标，忽略合并氢的重排表及初猜 S²', () => {
  const data = parseSpin(log.replaceAll('\n','\r\n'))
  assert.equal(data.rows.length,2)
  assert.deepEqual(data.rows[1],{element:'H',x:.97,y:0,z:0,index:2,charge:.25,spin:-.125,line:23})
  assert.equal(data.spinBefore,.79)
  assert.equal(data.spinAfter,.751)
  assert.equal(data.ideal,.75)
  assert.equal(data.chargeSum,0)
  assert.equal(data.spinSum,1)
  const lines = log.split('\n')
  for (const [n,rx] of [[data.geometryLine,/Standard orientation/],[data.scfLine,/SCF Done/],
    [data.spinLine,/before annihilation/],[data.tableLine,/Mulliken charges/],[data.sumLine,/Sum of/]]) {
    assert.match(lines[n-1],rx)
  }
})

test('仅解析末段及末次 SCF，不借用早期 S²、结构或电荷表', () => {
  const second = header.replace('Entering Gaussian System','Link1: Proceeding to internal job step number 2')
  const final = table.replace('1.125000','0.600000').replace('-1.25000D-01','0.400000')
  const combined = log + deck(second,scf,s2,table,scf,final,normal)
  const data = parseSpin(combined)
  assert.equal(data.step,2)
  assert.equal(data.rows[0].spin,.6)
  assert.equal(data.spinBefore,null)
  assert.equal(data.spinAfter,null)
  assert.throws(() => parseSpin(log + deck(second,scf,folded,normal)),/没有逐原子/)
  assert.throws(() => parseSpin(deck(header,scf,table,scf,normal)),/没有逐原子/)
  assert.throws(() => parseSpin(log + deck(' #p UB3LYP/6-31G SP',' -----',' Charge = 0 Multiplicity = 2',
    scf,table,normal)),/坐标表/)
  assert.throws(() => parseSpin(deck(header,scf,table,' Population analysis using the SCF density.',normal)),/没有逐原子/)
  assert.throws(() => parseSpin(deck(header,scf,table,table.split('\n').slice(0,-1).join('\n'),normal)),/合计/)
})

test('末段失败、中断、优化停止、SCF 不收敛均不能回退到前段', () => {
  for (const end of ['',' Error termination via Lnk1e',' Optimization stopped.\n'+normal,' Convergence failure\n'+normal]) {
    assert.throws(() => parseSpin(log + deck(header,scf,table,end)),/正常结束/)
  }
  assert.throws(() => parseSpin(log + '\n Entering Gaussian System\n'),/正常结束/)
  assert.throws(() => parseSpin(''),/日志/)
})

test('拒绝坐标和 Mulliken 行号或元素错位、畸形字段、列缺失和数值溢出', () => {
  for (const [from,to] of [
    ['NAtoms= 2','NAtoms= 3'],['2 1 0 0.970','1 1 0 0.970'],['Angstroms','Bohr'],
    ['2 H  0.25','1 H  0.25'],['2 H  0.25','2 C  0.25'],['1.125000','NaN'],
    ['1.125000','***'],['1.125000','1e901'],['1.125000','0x01'],['1.125000','1.125 0'],
    ['1        2','1'],['1.00000\n Mulliken','\n Mulliken'],['after 0.7510','after ***'],
    ['<S**2>= 0.7900','<S**2>= 1.1000']
  ]) assert.throws(() => parseSpin(log.replace(from,to)),undefined,from+' → '+to)
})

test('逐原子求和与日志合计均需吻合电荷和自旋，允许逐行舍入误差', () => {
  assert.throws(() => parseSpin(log.replace('1.125000','1.225000')),/自旋总量/)
  assert.throws(() => parseSpin(log.replace('0.00000 1.00000','0.00000 0.99900')),/自旋总量/)
  assert.throws(() => parseSpin(log.replace('-0.250000','-0.251000')),/电荷/)
  assert.throws(() => parseSpin(log.replace('5 alpha','6 alpha')),/电子数/)
  assert.throws(() => parseSpin(log.replace('0.5000 <S**2>= 0.7900','0.0000 <S**2>= 0.7900')),/Sz/)
  assert.ok(Math.abs(parseSpin(log.replace('1.125000','1.124999')).spinSum-.999999) < 1e-9)
})

test('绝对阈值包含边界，导出筛选行和原文行号，防止文件名触发公式', () => {
  const data = parseSpin(log)
  assert.equal(spinRows(data,.125).length,2)
  assert.equal(spinRows(data,.126).length,1)
  assert.equal(spinRows(data,2).length,0)
  for (const invalid of [NaN,Infinity,-1]) assert.throws(() => spinRows(data,invalid),/阈值/)
  const csv = spinCSV(data,.2,'D:/private/=test/output.log').trimEnd().split('\r\n')
  assert.equal(csv.length,2)
  assert.match(csv[0],/原子数据行/)
  assert.ok(csv[1].startsWith('"\'=test/output.log",1,1,O,-0.25,1.125,'))
  assert.ok(!csv[1].includes('private'))
  assert.equal(csv[1].split(',').at(-3), String(data.rows[0].line))
  assert.equal(csv[0].split(',').length,csv[1].split(',').length)
})
