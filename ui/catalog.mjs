import presets from './catalog-data.mjs'

export const catalog = presets.map(item => ({
  ...item, attachable:item.site >= 0,
  anchor:item.site >= 0 ? item.atoms[item.site][0] + (item.site + 1) : ''
}))
const byId = new Map(catalog.map(item => [item.id,item]))
export function preset(id) {
  const item = byId.get(id)
  if (!item) throw new Error('未知的分子片段')
  return item
}

export async function catalogWithDrawings() {
  const { default:drawings } = await import('./catalog-drawings.mjs')
  return catalog.map(item => {
    const view = {...item, svg:drawings[item.id]}
    if (item.attachOnly) {
      // The temporary cap supplies a direction when inserting, but is not part of this group.
      const cap = item.bonds.find(([a,b]) => a === item.site && item.atoms[b][0] === 'H')[1]
      view.atoms = item.atoms.filter((_,i) => i !== cap)
      view.bonds = item.bonds.filter(([a,b]) => a !== cap && b !== cap)
        .map(([a,b,order]) => [a - Number(a > cap), b - Number(b > cap), order])
    }
    return view
  })
}

// Only a single open-shell component has an unambiguous resulting multiplicity.
export function electronicState(item, hasAtoms, current, coupling) {
  if (!hasAtoms) return {charge:item.charge, multiplicity:item.multiplicity}
  if (!item.charge && item.multiplicity === 1) return undefined
  if (![current.charge,current.multiplicity].every(Number.isSafeInteger) || current.multiplicity < 1)
    throw new Error('请先在计算任务中设置当前结构的电荷和多重度')
  const charge = current.charge + item.charge
  const allowed = spinChoices(current.multiplicity,item.multiplicity)
  if (allowed.length === 1) return {charge, multiplicity:allowed[0]}
  if (!allowed.includes(coupling)) throw new Error('多个开壳层组分需要先选择总自旋多重度')
  return {charge, multiplicity:coupling}
}
export function spinChoices(first, second) {
  const lowest = Math.abs(first - second) + 1
  return Array.from({length:Math.min(first, second)}, (_,i) => lowest + i*2)
}
