import { cameraRotation } from './navigation.mjs'

// Orthographic software rasterizer. The same Canvas 2D pixels are used in the
// desktop view and exported PNG, including WebView2 without hardware WebGL.
const atomColors = {
  H:[254,254,255],C:[58,64,74],O:[232,53,49],N:[49,99,222],S:[249,201,39],P:[229,133,43],
  F:[91,200,121],Cl:[43,171,107],Br:[165,63,44],I:[133,75,189],Si:[210,169,122]
}
export const positive = [39,109,210], negative = [220,66,53], density = [29,155,148]
const radius = atom => atom.element==='H' ? .15 : .23
const hex = rgb => '#'+rgb.map(v=>v.toString(16).padStart(2,'0')).join('')
const fromHex = color => [1,3,5].map(i=>parseInt(color.slice(i,i+2),16))

export function gridColors(grid,meshes,atoms) {
  const colors={}
  if(atoms) for(const {element} of grid.atoms) colors[element]??=hex(atomColors[element]??[131,157,175])
  if(grid.kind==='density') colors.density=hex(density)
  else {
    if(grid.potential || meshes.some(m=>m.level>0)) colors.positive=hex(positive)
    if(grid.potential || meshes.some(m=>m.level<0)) colors.negative=hex(negative)
  }
  return colors
}

export function fitView(grid, meshes) {
  const lo=[Infinity,Infinity,Infinity],hi=[-Infinity,-Infinity,-Infinity]
  function bound(i,v,r=0) {
    lo[i]=Math.min(lo[i],v-r)
    hi[i]=Math.max(hi[i],v+r)
  }
  for (const atom of grid.atoms) {
    const r=radius(atom)
    bound(0,atom.x,r)
    bound(1,atom.y,r)
    bound(2,atom.z,r)
  }
  for (const {vertices:v} of meshes) {
    for (let k=0;k<v.length;k+=7) {
      bound(0,v[k])
      bound(1,v[k+1])
      bound(2,v[k+2])
    }
  }
  const [x,y,z] = lo.map((v,i)=>(hi[i]+v)*.5)
  const [w,h,d] = lo.map((v,i)=>hi[i]-v)
  return {x,y,z,width:Math.hypot(w,d*.55),height:Math.hypot(h,d*.55),
    yaw:-.25,pitch:.18,roll:0,zoom:1,panX:0,panY:0}
}

export function drawGrid(canvas,grid,meshes,view,options) {
  const ctx=canvas.getContext('2d')
  if (!ctx) throw Error('无法创建绘图画布。')
  const w=canvas.width,h=canvas.height
  const image=ctx.createImageData(w,h)
  const pixels=image.data, depth=new Float32Array(w*h)
  const palette={...atomColors,positive,negative,density}
  for(const [key,value] of Object.entries(options.colors??{})) {
    if(/^#[\da-f]{6}$/i.test(value)) palette[key]=fromHex(value)
  }
  const fill=options.background??'#ffffff'
  if(fill!=='transparent') {
    if(fill==='#ffffff') pixels.fill(255)
    else {
      ctx.fillStyle=fill
      const [r,g,b]=fromHex(ctx.fillStyle)
      for(let k=0;k<pixels.length;k+=4) {
        pixels[k]=r
        pixels[k+1]=g
        pixels[k+2]=b
        pixels[k+3]=255
      }
    }
  }
  depth.fill(-Infinity)
  const scale=Math.min(.84*w/view.width,.79*h/view.height)*view.zoom
  const ratio=options.ratio??1
  const ox=w/2+(view.panX??0)*ratio,oy=h/2+(view.panY??0)*ratio
  const rotation=cameraRotation(view)
  function rotate(out,i,x,y,z) {
    out[i]=rotation[0]*x+rotation[1]*y+rotation[2]*z
    out[i+1]=rotation[3]*x+rotation[4]*y+rotation[5]*z
    out[i+2]=rotation[6]*x+rotation[7]*y+rotation[8]*z
  }
  function project(out,i,x,y,z) {
    rotate(out,i,x-view.x,y-view.y,z-view.z)
    out[i]=ox+scale*out[i]
    out[i+1]=oy-scale*out[i+1]
    out[i+2]*=scale
  }

  // A front surface tints the skeleton exactly once. Shared edges and folds do
  // not accumulate opacity. Atoms in front of a surface keep their own color.
  let background=null, alpha=1
  function shade(j,z,nx,ny,nz,r,g,b) {
    depth[j]=z
    const k=j*4
    const light=Math.max(0,-.42*nx+.52*ny+.74*nz)
    const gloss=Math.max(0,-.23*nx+.28*ny+.93*nz)
    // Canvas ImageData stores straight alpha. Transparent pixels keep the full
    // surface colour, while a solid atom behind the mesh stays opaque.
    const under=background && background[k+3] ? 1-alpha : 0
    const mix=under?alpha:1
    const brightness=(.59+.42*light+.055*nz)*Math.min(1,.6+.85*nz)
    const shine=gloss**30*91+(1-nz)**3*26
    pixels[k]=Math.min(255,r*brightness+shine)*mix+(under?under*background[k]:0)
    pixels[k+1]=Math.min(255,g*brightness+shine)*mix+(under?under*background[k+1]:0)
    pixels[k+2]=Math.min(255,b*brightness+shine)*mix+(under?under*background[k+2]:0)
    pixels[k+3]=255*(alpha+under)
  }

  function ball(a,b,r,color) {
    const du=b[0]-a[0],dv=b[1]-a[1]
    const length=du*du+dv*dv
    const left=Math.max(0,Math.floor(Math.min(a[0],b[0])-r)), right=Math.min(w-1,Math.max(a[0],b[0])+r)
    const top=Math.max(0,Math.floor(Math.min(a[1],b[1])-r)), bottom=Math.min(h-1,Math.max(a[1],b[1])+r)
    for(let y=top;y<=bottom;y++) for(let x=left;x<=right;x++) {
      const u=x+.5-a[0],v=y+.5-a[1]
      const t=length?Math.max(0,Math.min(1,(u*du+v*dv)/length)):0
      const nx=(u-du*t)/r,ny=(dv*t-v)/r
      const l=1-nx*nx-ny*ny
      if (l<=0) continue
      const nz=Math.sqrt(l),z=a[2]+(b[2]-a[2])*t+r*nz
      const j=y*w+x
      if (z>depth[j]) shade(j,z,nx,ny,nz,color[0],color[1],color[2])
    }
  }
  let points
  if(options.atoms) {
    points=grid.atoms.map(atom=>{
      const point=[]
      project(point,0,atom.x,atom.y,atom.z)
      ball(point,point,Math.max(1,radius(atom)*scale),palette[atom.element]??[131,157,175])
      return point
    })
    for(const {a,b,order} of grid.bonds) {
      const u=points[a], v=points[b], color=[130,137,145]
      const x=v[0]-u[0], y=v[1]-u[1], length=Math.hypot(x,y)
      if(!options.multiple || (order!==2 && order!==3) || length<1) {
        ball(u,v,Math.max(1,.072*scale),color)
        continue
      }
      // Keep the rods perpendicular to the projected bond, preserving each end's depth.
      for(let i=0;i<order;i++) {
        const offset=(i-(order-1)/2)*.145*scale/length
        const shift=p=>[p[0]-y*offset,p[1]+x*offset,p[2]]
        ball(shift(u),shift(v),Math.max(1,.05*scale),color)
      }
    }
  }
  alpha=options.opacity??1
  if(alpha<1) background=pixels.slice()

  for(const {vertices:v,triangles,level} of meshes) {
    const mapped=grid.potential!=null
    const color=level<0 ? palette.negative : grid.kind==='density' ? palette.density : palette.positive
    const a=new Float32Array(v.length)
    for(let k=0;k<v.length;k+=7) {
      project(a,k,v[k],v[k+1],v[k+2])
      rotate(a,k+3,v[k+3],v[k+4],v[k+5])
      a[k+6]=v[k+6]
    }
    for(let i=0;i<triangles.length;i+=3) {
      const A=triangles[i]*7, B=triangles[i+1]*7, C=triangles[i+2]*7
      const ax=a[A],ay=a[A+1], bx=a[B],by=a[B+1], cx=a[C],cy=a[C+1]
      const det=(bx-ax)*(cy-ay)-(by-ay)*(cx-ax)
      if(Math.abs(det)<1e-9) continue
      const left=Math.max(0,Math.ceil(Math.min(ax,bx,cx)-.5)), right=Math.min(w-1,Math.max(ax,bx,cx)-.5)
      const top=Math.max(0,Math.ceil(Math.min(ay,by,cy)-.5)), bottom=Math.min(h-1,Math.max(ay,by,cy)-.5)
      const ux=(cy-ay)/det,uy=(ax-cx)/det,vx=(ay-by)/det,vy=(bx-ax)/det
      for(let y=top;y<=bottom;y++) {
        let u=(left+.5-ax)*ux+(y+.5-ay)*uy, v=(left+.5-ax)*vx+(y+.5-ay)*vy
        for(let x=left;x<=right;x++,u+=ux,v+=vx) {
          const t=1-u-v
          if(u< -1e-6 || v< -1e-6 || t< -1e-6) continue
          const j=y*w+x,z=t*a[A+2]+u*a[B+2]+v*a[C+2]
          if(z<=depth[j]) continue
          const nx=t*a[A+3]+u*a[B+3]+v*a[C+3]
          const ny=t*a[A+4]+u*a[B+4]+v*a[C+4]
          const nz=t*a[A+5]+u*a[B+5]+v*a[C+5]
          const magnitude=Math.sqrt(nx*nx+ny*ny+nz*nz)
          const k=magnitude?(nz<0?-1:1)/magnitude:0
          let [r,g,b]=color
          if(mapped) {
            const value=t*a[A+6]+u*a[B+6]+v*a[C+6]
            const rgb=value<0?palette.negative:palette.positive, blend=Math.min(1,Math.abs(value)/options.range)
            r=247+(rgb[0]-247)*blend
            g=247+(rgb[1]-247)*blend
            b=247+(rgb[2]-247)*blend
          }
          shade(j,z,nx*k,ny*k,k?nz*k:1,r,g,b)
        }
      }
    }
  }
  ctx.putImageData(image,0,0)
  return points
}
