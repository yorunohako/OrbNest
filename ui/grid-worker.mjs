import { extractMeshes } from './grid-mesh.mjs'

// One request per worker. Termination also frees the partial mesh and edge map.
self.onmessage=({data:{grid,levels}})=>{
  try {
    const slices=extractMeshes(grid,levels)
    let last=-1,result=slices.next()
    while(!result.done) {
      if(result.value-last>=.01 || result.value===1) {
        last=result.value
        self.postMessage({progress:last})
      }
      result=slices.next()
    }
    const meshes=result.value
    self.postMessage({meshes},meshes.flatMap(m=>[m.vertices.buffer,m.triangles.buffer]))
  } catch(error) {
    self.postMessage({error:error.message || String(error)})
  }
}
