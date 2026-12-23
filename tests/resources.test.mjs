import test from 'node:test'
import assert from 'node:assert/strict'
import { requested, describe, planResources } from '../ui/resources.mjs'

const cap = {cores:7,physical:8,logical:16,memoryMib:13000,availableMib:8192,parallel:4}
const auto = (key, after = null) => ({ key, label:key, after, automatic:true, request:requested(4,'4GB') })
const manual = (cores, memory) => ({ key:'manual', label:'指定', automatic:false, request:requested(cores,memory) })
const MiB = 1024 ** 2

test('原值换算与执行器一致，保留手动单位和默认值', () => {
  assert.equal(describe(requested()), '1 核 / 256 MB')
  assert.deepEqual(requested(2, '1 GB'), requested(2, '128mw'))
  assert.deepEqual(requested(2, '134217728'), requested(2, '1024MB'))
  assert.equal(describe(requested(3, '65KB')), '3 核 / 65 KB')
  assert.equal(describe({cores:2,memoryBytes:1024 ** 2}), '2 核 / 1 MB')
  assert.equal(describe({cores:2,memoryBytes:1024}), '2 核 / 1 KB')
  assert.throws(() => requested(2, '0MW'), /正整数/)
  assert.throws(() => requested(2, '8PiB'), /单位/)
})

test('倒序链与稳定性后续不瓜分同一份资源，分叉项均分余量且包括开销', () => {
  const branch = [auto('stable','child'),auto('child','parent'),auto('parent'),auto('other','parent')]
  const {width,planned} = planResources(branch, cap, 4)
  assert.equal(width, 2)
  for (const key of ['parent','stable']) {
    assert.deepEqual(planned.get(key).actual, {cores:7, memoryBytes:7104 * MiB})
  }
  assert.deepEqual(planned.get('child').actual, {cores:4,memoryBytes:3456 * MiB})
  assert.deepEqual(planned.get('other').actual, {cores:3,memoryBytes:3456 * MiB})
  const solo = planResources(branch, cap, 1)
  assert.equal(solo.width, 1)
  for (const job of solo.planned.values()) assert.equal(job.actual.cores, 7)
})

test('同轮手动优先，自动只用余量，超物理核数的手填项独占', () => {
  const jobs = [auto('a'), manual(3, '128MW'), auto('b')]
  const {width,planned} = planResources(jobs, cap, 4)
  assert.equal(width, 3)
  assert.deepEqual(planned.get('manual').actual, requested(3,'1GB'))
  for (const key of ['a','b']) assert.deepEqual(planned.get(key).actual, requested(2,'2880MB'))
  const exclusive = planResources([manual(9,'256MB'),auto('a')], cap, 2)
  assert.equal(exclusive.width, 1)
  assert.match(exclusive.planned.get('manual').note, /独占/)
})

test('全部手动可并行两项 4 核，前置、内存、并行上限仍然生效', () => {
  const a = manual(4,'512MB'), b = {...a,key:'second'}
  const exact = {...cap, availableMib:1536}
  const {width,planned} = planResources([a,b], exact, 2)
  assert.equal(width, 2)
  for (const job of planned.values()) assert.deepEqual(job, {actual:requested(4,'512MB'),note:''})
  assert.equal(planResources([a,b], {...exact,availableMib:1535}, 2).width, 1)
  assert.equal(planResources([a,b], exact, 1).width, 1)
  for (const dependency of ['after','seed']) {
    assert.equal(planResources([a,{...b,[dependency]:a.key}], exact, 2).width, 1)
  }
})

test('混合模式无论顺序都为系统预留一核，双核机器也仅纯手动能同时两项', () => {
  const a = manual(4,'512MB'), b = auto('auto')
  for (const order of [[a,b],[b,a]]) {
    const {width,planned} = planResources(order, cap, 2)
    assert.equal(width, 2)
    assert.equal(planned.get(b.key).actual.cores, 3)
  }
  const small = {...cap,cores:1,physical:2,logical:4,parallel:2}
  const m = manual(1,'512MB')
  assert.equal(planResources([m,{...m,key:'m2'}],small,2).width,2)
  for (const jobs of [[m,b],[b,m],[b,auto('b')]]) assert.equal(planResources(jobs,small,2).width,1)
})

test('不足两项只分一项，短时内存不足按最低值等待，超总预算禁止，手动可小于 512 MB', () => {
  const jobs = [auto('a'), auto('b')]
  assert.equal(planResources(jobs, {...cap,availableMib:1535}, 2).width, 1)
  assert.equal(planResources(jobs, {...cap,availableMib:1536}, 2).width, 2)
  const paused = planResources(jobs, {...cap,availableMib:0}, 2).planned.get('a')
  assert.equal(paused.actual.memoryBytes, 512 * MiB)
  assert.match(paused.note, /等待/)
  assert.throws(() => planResources(jobs, {...cap,memoryMib:767}, 2), /256 MB.*内存预算/)
  assert.equal(planResources([manual(1,'128MB')], {...cap,memoryMib:384}, 1).width, 1)
})

test('拒绝超过逻辑核数、并行限额、总内存或循环的请求', () => {
  assert.throws(() => planResources([manual(17,'256MB')], cap, 2), /逻辑处理器/)
  assert.throws(() => planResources([manual(2,'13GB')], cap, 2), /内存预算/)
  for (const n of [0,1.5,5]) assert.throws(() => planResources([auto('a')], cap, n), /并行上限/)
  assert.throws(() => planResources([auto('a','b'),auto('b','a')], cap, 2), /循环依赖/)
})
