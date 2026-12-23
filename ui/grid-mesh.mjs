import { ELEMENTS, inferBonds } from './molecule.mjs'

const BOHR = .529177210903
const MAX_POINTS = 128 ** 3
const finite = n => Number.isFinite(n) && Number.isFinite(Math.fround(n))
const triple = v => Array.isArray(v) && v.length === 3 && v.every(finite)
const cross = ([a,b,c],[x,y,z]) => [b*z-c*y,c*x-a*z,a*y-b*x]
const product = ([x,y,z]) => x*y*z

function pointCount(dims) {
  if (!triple(dims) || !dims.every(d=>Number.isInteger(d) && d >= 2 && d <= 1024) || product(dims) > MAX_POINTS)
    throw Error('各轴需为 2–1024 个采样点，总数不超过 2,097,152。')
  return product(dims)
}

// Standalone browser preview. Desktop imports are read and validated by choose_grid.
export function parseCube(source, name = 'Cube') {
  let offset = 0
  function line() {
    const end = source.indexOf('\n',offset)
    if (end < 0) throw Error('Cube 文件头不完整。')
    const value = source.slice(offset,end).trim()
    offset = end+1
    return value
  }
  const number = token => {
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[dDeE][+-]?\d+)?$/.test(token)) throw Error('Cube 包含无效数值或数据缺失。')
    const n = Number(token.replace(/[dD]/,'e'))
    if (!Number.isFinite(n)) throw Error('Cube 含非有限数值。')
    return n
  }
  function row(...lengths) {
    const tokens = line().split(/\s+/,Math.max(...lengths)+1)
    if (!lengths.includes(tokens.length)) throw Error('Cube 文件头或原子行格式错误。')
    return tokens.map(number)
  }
  line()
  line()
  const [count,x,y,z,channels=1] = row(4,5)
  if (!Number.isInteger(count) || count === 0 || Math.abs(count)>10000) throw Error('Cube 原子数需为 1–10,000。')
  if (channels !== 1) throw Error('请选择只含一组标量的 Cube 文件。')
  const rows = [row(4),row(4),row(4)]
  const dims = rows.map(r=>Math.abs(r[0]))
  const size = pointCount(dims)
  if (rows.some(r=>Math.sign(r[0])!==Math.sign(rows[0][0]))) throw Error('Cube 三轴的坐标单位不一致。')
  const unit = rows[0][0] < 0 ? 1 : BOHR
  const origin = [x*unit,y*unit,z*unit]
  const axes = rows.map(r=>r.slice(1).map(n=>n*unit))
  const atoms = Array.from({length:Math.abs(count)},()=>{
    const [atomicNumber,,x,y,z] = row(5)
    return {atomicNumber,x:x*unit,y:y*unit,z:z*unit}
  })
  const tokens = /\S+/g
  tokens.lastIndex = offset
  const next = () => number(tokens.exec(source)?.[0])
  let orbital
  if (count<0) {
    if(next()!==1) throw Error('请选择单轨道 Cube 文件。')
    orbital=next()
    if (!Number.isSafeInteger(orbital) || orbital<1) throw Error('Cube 轨道编号无效。')
  }
  const values = new Float64Array(size)
  for (let i=0; i<size; i++) values[i] = next()
  if (tokens.exec(source)) throw Error('Cube 的数据量超过网格点数。')
  return {kind:'cube',name,origin,axes,dims,atoms,values,orbital}
}

export function prepareGrid(raw) {
  const {dims,origin,axes,values,potential} = raw
  const count = pointCount(dims)
  if (!triple(origin) || !Array.isArray(axes) || axes.length !== 3 || !axes.every(triple))
    throw Error('网格缺少有效原点或轴向。')
  // Columns of the inverse transpose convert lattice derivatives to world normals.
  const normals = axes.map((_,i)=>cross(axes[(i+1)%3], axes[(i+2)%3]))
  const det = axes[0].reduce((v,d,i)=>v+d*normals[0][i],0)
  if (!Number.isFinite(det) || Math.abs(det)<1e-15 || Math.abs(det)<=1e-12*product(axes.map(v=>Math.hypot(...v))))
    throw Error('网格轴共面或相互平行。')
  const inverse = normals.map(row=>row.map(x=>x/det))
  const valid = a => (Array.isArray(a) || ArrayBuffer.isView(a)) && a.length===count && a.every(finite)
  if (!valid(values)) throw Error('网格数值不完整或含非有限数值。')
  if ((potential!=null || raw.kind==='esp') && !valid(potential)) throw Error('静电势与密度网格不匹配。')
  let min=Infinity,max=-Infinity
  for (let i=0; i<count; i++) {
    min=Math.min(min,values[i])
    max=Math.max(max,values[i])
  }
  if (!Array.isArray(raw.atoms) || !raw.atoms.length || raw.atoms.length>10000)
    throw Error('网格原子数需为 1–10,000。')
  const atoms=raw.atoms.map(({atomicNumber,x,y,z},index)=>{
    if (!Number.isInteger(atomicNumber) || !ELEMENTS[atomicNumber] || ![x,y,z].every(finite))
      throw Error('第 '+(index+1)+' 个原子的元素或坐标无效。')
    return {id:String(index),element:ELEMENTS[atomicNumber],x,y,z}
  })
  // The input has no connectivity. Limit pair searches on very large atom lists.
  const bonds=atoms.length<=2000 ? inferBonds(atoms) : []
  // Compact JSON number arrays before sending the scalar fields to the worker.
  const samples=v=>Array.isArray(v)?Float64Array.from(v):v
  return {...raw,values:samples(values),potential:samples(potential),atoms,bonds,min,max,inverse}
}

export function sameAtoms(a,b,tolerance=0) {
  return a.length===b?.length && a.every((atom,i)=>atom.element===b[i].element &&
    ['x','y','z'].every(k=>Math.abs(atom[k]-b[i][k])<=tolerance))
}

// The desktop validates a generated ESP pair before returning a combined field.
// Apply the same strict lattice and atom checks to two independently chosen Cubes.
export function mapPotential(density,field) {
  const same=(a,b)=>a.every((n,i)=>n===b[i])
  if(density.orbital || field.orbital || density.min<0 || !['cube','density'].includes(density.kind) ||
    field.kind!=='cube' || density.potential || field.potential)
    throw Error('请先导入非负的电子密度，再选择单一静电势 Cube。请勿使用轨道文件。')
  if(!same(density.dims,field.dims) || !same(density.origin,field.origin) ||
     !density.axes.every((axis,i)=>same(axis,field.axes[i])) || !sameAtoms(density.atoms,field.atoms))
    throw Error('密度和静电势的原子、原点或格点不一致，请选择同一结构和网格的 Cube。')
  if(density.values.every((n,i)=>n===field.values[i]))
    throw Error('两份标量数据完全相同，请另选静电势 Cube。')
  return {...density,kind:'esp',potential:field.values,name:density.name+' · '+field.name,
    note:'按选择顺序将静电势映射到电子密度，请核对两份 Cube 的物理量与原子单位。'}
}

export function initialLevel(g) {
  const standard = g.kind==='density' || g.kind==='esp' ? .001 : g.kind==='spin' ? .002 : .02
  const inside = n => n>g.min && n<g.max
  if (inside(standard) || inside(-standard) || g.min===g.max) return standard
  const [lo,hi] = g.max >= -g.min ? [Math.max(0,g.min),g.max] : [Math.max(0,-g.max),-g.min]
  return (lo+hi)/2
}

// Six tetrahedra share the body diagonal 000–111. Their face diagonals agree
// between neighboring voxels, even on skew axes or after reversing handedness.
const ring=[4,6,2,3,1,5,4]
function* surfaceSlices(g, level) {
  if (!Number.isFinite(level)) throw Error('等值必须为有限数字。')
  const {values,origin,axes,inverse,potential,dims:[nx,ny,nz]}=g
  const sx=ny*nz, sy=nz
  const steps=[0,1,sy,sy+1,sx,sx+1,sx+sy,sx+sy+1]
  const cache=new Map(), vertices=[], triangles=[]
  const inner=[], outer=[], corners=[0,0,0,7]
  let base, clipped=false

  function edge(a,b) {
    if (a>b) [a,b]=[b,a]
    const ia=base+steps[a], ib=base+steps[b]
    const t=(level-values[ia])/(values[ib]-values[ia])
    // Edges touching an exact sample share the vertex at the sample itself.
    const key=t===0 ? ia*8 : t===1 ? ib*8 : ia*8+(a^b)
    const prior=cache.get(key)
    if (prior!==undefined) return prior
    const index=vertices.length/7
    if (index>=350000) throw Error('等值面过于复杂，请更换等值或使用较稀疏的网格。')
    cache.set(key,index)
    let x=origin[0], y=origin[1], z=origin[2], dx=0, dy=0, dz=0
    for (let k=0;k<3;k++) {
      const stride=k===0?sx:k===1?sy:1, limit=g.dims[k]-1
      const u=Math.floor(ia/stride)%g.dims[k], v=Math.floor(ib/stride)%g.dims[k]
      const pos=u+t*(v-u)
      if (pos===0 || pos===limit) clipped=true
      x+=axes[k][0]*pos
      y+=axes[k][1]*pos
      z+=axes[k][2]*pos
      const du=(values[u===limit?ia:ia+stride]-values[u===0?ia:ia-stride])/(u===0||u===limit?1:2)
      const dv=(values[v===limit?ib:ib+stride]-values[v===0?ib:ib-stride])/(v===0||v===limit?1:2)
      const d=du+(dv-du)*t
      dx+=inverse[k][0]*d
      dy+=inverse[k][1]*d
      dz+=inverse[k][2]*d
    }
    const d=Math.hypot(dx,dy,dz)||1
    vertices.push(x,y,z,dx/d,dy/d,dz/d,potential?potential[ia]+t*(potential[ib]-potential[ia]):0)
    return index
  }
  function face(a,b,c) {
    if(a!==b && b!==c && a!==c) triangles.push(a,b,c)
  }
  function tetra(j, mask) {
    corners[1]=ring[j]
    corners[2]=ring[j+1]
    let n=0,m=0
    for(let k=0;k<4;k++) {
      const corner=corners[k]
      if(mask & (1<<corner)) inner[n++]=corner
      else outer[m++]=corner
    }
    if (n===1 || n===3) {
      const one=n===1?inner[0]:outer[0], rest=n===1?outer:inner
      face(edge(one,rest[0]),edge(one,rest[1]),edge(one,rest[2]))
    } else if(n===2) {
      const a=edge(inner[0],outer[0]), b=edge(inner[0],outer[1])
      const c=edge(inner[1],outer[0]), d=edge(inner[1],outer[1])
      face(a,b,c)
      face(b,d,c)
    }
  }
  if (level>=g.min && level<=g.max) {
    // Split unusually wide slices too, so the local fallback can yield on 2×1024×1024 grids.
    const rows=Math.max(1,Math.floor(8192/(nz-1)))
    for(let x=0;x<nx-1;x++) for(let y=0;y<ny-1;y++) {
      for(let z=0;z<nz-1;z++) {
        base=x*sx+y*sy+z
        let mask=0
        for(let k=0;k<8;k++) {
          const v=values[base+steps[k]]
          if (level>=0 ? v>level : v<level) mask|=1<<k
        }
        if(mask!==0 && mask!==255) for(let j=0;j<6;j++) tetra(j,mask)
      }
      if(y===ny-2 || (y+1)%rows===0) yield (x+(y+1)/(ny-1))/(nx-1)
    }
  }
  return {level,clipped,vertices:new Float32Array(vertices),triangles:new Uint32Array(triangles)}
}

export function isosurface(grid,level) {
  const slices=surfaceSlices(grid,level)
  let result
  do result=slices.next(); while(!result.done)
  return result.value
}

export function* extractMeshes(grid,levels) {
  const meshes=[]
  for(const level of levels) {
    const slices=surfaceSlices(grid,level)
    let result=slices.next()
    while(!result.done) {
      yield (meshes.length+result.value)/levels.length
      result=slices.next()
    }
    meshes.push(result.value)
  }
  return meshes
}
