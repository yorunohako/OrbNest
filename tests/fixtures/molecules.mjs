import { preset } from '../../ui/catalog.mjs'

// Use the bundled geometries, with a fresh atom and bond graph for each test.
function fromPreset(id) {
  const row = preset(id)
  const atoms = row.atoms.map(([element, x, y, z], i) => ({ id: element + (i + 1), element, x, y, z }))
  const bonds = row.bonds.map(([a, b, order]) => ({ a: atoms[a].id, b: atoms[b].id, order }))
  return { atoms, bonds, source: row.label }
}

export const glycerol = () => fromPreset('solvGlycerol')
export const ethylbenzene = () => fromPreset('solvEthylbenzene')
