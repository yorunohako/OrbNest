const MiB = 1024 ** 2
const overhead = 256
const minimum = 512

// Gaussian 的无单位内存值以 8 字节字为单位。仅用于预览和预算，原文原样提交。
export function requested(cores = 1, memory = '256MB') {
  const match = /^(\d+)\s*([KMGT][BW])?$/i.exec(memory)
  if (!match) throw Error('请核对 %mem 的正整数及单位。')
  const unit = match[2]?.toUpperCase() ?? 'W'
  const bytes = Number(match[1]) * 1024 ** ('KMGT'.indexOf(unit[0]) + 1) * (unit.endsWith('W') ? 8 : 1)
  if (!Number.isSafeInteger(bytes) || bytes < 1) throw Error('内存必须为正整数，且不能超出可表示范围。')
  return { cores, memoryBytes:bytes }
}

export function describe({cores, memoryBytes}) {
  const size = memoryBytes % MiB === 0 ? memoryBytes / MiB + ' MB' :
    memoryBytes % 1024 === 0 ? memoryBytes / 1024 + ' KB' : memoryBytes + ' 字节'
  return cores + ' 核 / ' + size
}

export const available = cap => Math.min(cap.memoryMib, cap.availableMib)

// 手动请求以机器上限为准。可用内存波动只影响出队时机。
export function manualLimit(cap, key) {
  if (key === 'cores') return cap?.logical
  if (key === 'memMB' && Number.isSafeInteger(cap?.memoryMib)) return cap.memoryMib - overhead
}

// 同一个前置尚未完成时不把它的后续加入本轮。每轮保留手动值，自动项均分余量。
// 这里仅决定每项的固定资源请求。运行时的出队顺序仍由桌面端按实时余量决定。
export function planResources(items, cap, maxParallel) {
  if (!cap.parallel) throw Error('本机内存预算不足以启动计算。')
  if (!Number.isInteger(maxParallel) || maxParallel < 1 || maxParallel > cap.parallel)
    throw Error('请核对本批并行上限。')
  const pending = new Set(items.map(item => item.key))
  const planned = new Map()
  const budget = available(cap)
  let width = 0
  for (const item of items) {
    const { cores, memoryBytes } = item.request
    if (!item.automatic && cores > cap.logical)
      throw Error(item.label + ' 指定了 ' + cores + ' 核，超过本机 ' + cap.logical + ' 个逻辑处理器。')
    if ((item.automatic ? minimum : memoryBytes / MiB) + overhead > cap.memoryMib)
      throw Error(item.label + ' 加上 256 MB 开销后超过内存预算，请调整资源。')
  }
  while (pending.size) {
    const group = []
    let usedCores = 0, memory = budget, automatic = 0
    for (const item of items) {
      if (!pending.has(item.key) || pending.has(item.after) || pending.has(item.seed)) continue
      const cores = item.automatic ? 1 : item.request.cores
      const mib = (item.automatic ? minimum : Math.ceil(item.request.memoryBytes / MiB)) + overhead
      // 整组都手动指定时可用全部物理核。一旦加入自动项，所有任务合计受自动预算约束。
      const limit = automatic || item.automatic ? cap.cores : cap.physical
      if (group.length && (usedCores + cores > limit || memory < mib)) continue
      if (item.automatic) automatic++
      usedCores += cores
      memory -= mib
      group.push(item)
      if (group.length === maxParallel) break
    }
    if (!group.length) throw Error('所选任务存在循环依赖，请检查前置步骤。')
    width = Math.max(width, group.length)
    let remaining = automatic, cpu = cap.cores - usedCores
    // 空闲内存会在确认和出队之间波动。可分配给自动项的内存再留约一成，向下取整到 64 MiB。
    const share = remaining ? Math.max(minimum, Math.floor((minimum + memory / remaining) * 0.9 / 64) * 64) : 0
    for (const item of group) {
      pending.delete(item.key)
      let actual = item.request
      if (item.automatic) {
        const extraCores = Math.ceil(cpu / remaining)
        actual = { cores:1 + extraCores, memoryBytes:share * MiB }
        cpu -= extraCores
        remaining--
      }
      const note = actual.memoryBytes / MiB + overhead > budget ? '空闲内存暂不足，将排队等待' :
        actual.cores > cap.physical ? '超出物理核数，将独占队列' : ''
      planned.set(item.key, { actual, note })
    }
  }
  return { width, planned }
}
