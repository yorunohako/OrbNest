import { cameraRotation } from './navigation.mjs'

// Shared camera-space geometry. Coordinates and radii are in backing pixels,
// +y points down, +z toward the viewer. Only the UI exposes z with opposite sign.
const palette = {
  C:'#41464d', H:'#fefeff', O:'#f83536', N:'#2e68e6', S:'#fcc82b', P:'#f78130',
  F:'#6acc75', Cl:'#29b558', Br:'#a64529', I:'#864cbd', B:'#ec9a9b', Si:'#cca377',
  Li:'#cb9bf5', Na:'#856ad6', K:'#683db0', Mg:'#53b98e', Ca:'#83bd4e', Al:'#bf9da8',
  Zn:'#6d86aa', Ag:'#b7bfca', Fe:'#bd6738', Cu:'#c7804a', Au:'#dfa920', Ni:'#49a270',
  Co:'#d15b83', Mn:'#9b70b8', Cr:'#6c9dc8', Se:'#e28f37'
}
// Thin white hydrogen lines would disappear on the white workspace.
export const elementColor = (symbol,mode) => mode==='wire' && symbol==='H' ? '#929ca9' : palette[symbol] ?? '#7a9fa8'
export const rgb = hex => [1,3,5].map(i => parseInt(hex.slice(i,i+2),16))

// Approximate display radii in Å. They only affect the space-filling model.
const space = {
  H:1.2, He:1.4, Li:1.82, B:1.92, C:1.7, N:1.55, O:1.52, F:1.47, Ne:1.54, Na:2.27,
  Mg:1.73, Al:1.84, Si:2.1, P:1.8, S:1.8, Cl:1.75, Ar:1.88, K:2.75, Ca:2.31,
  Fe:2, Cu:1.4, Zn:1.39, Se:1.9, Br:1.85, Kr:2.02, Ag:1.72, I:1.98, Xe:2.16, Au:1.66
}

export function frame(atoms) {
  const axes = ['x','y','z'].map(key => {
    let lo = Infinity, hi = -Infinity
    for (const a of atoms) { lo = Math.min(lo,a[key]); hi = Math.max(hi,a[key]) }
    return atoms.length ? {center:(lo+hi)/2,size:hi-lo} : {center:0,size:0}
  })
  const [x,y,z] = axes
  let radius = 0
  for (const a of atoms) radius = Math.max(radius,Math.hypot(a.x-x.center,a.y-y.center,a.z-z.center))
  const origin = {x:x.center,y:y.center,z:z.center}
  return {...origin,origin,yaw:0,pitch:0,roll:0,zoom:1,panX:0,panY:0,diameter:2*radius,
    width:x.size,height:y.size,depth:z.size,limit:atoms.length ? 100 : 62}
}

export function camera(view,width,height,ratio=1,display={}) {
  const [xx,xy,xz,yx,yy,yz,zx,zy,zz] = cameraRotation(view)
  // Fit the enclosing sphere once. A rotating bounding box makes the lens breathe.
  const span = view.diameter
  const margin = display.mode === 'space' ? 4.2 : .9
  const scale = view.zoom * Math.min(view.limit*ratio, .97*Math.min(width,height)/(span+margin))
  // Zoom changes magnification, not the position of the eye. Fitting uses
  // the original bounds even while previewing a drag so that the lens is stable.
  const invF = display.projection === 'perspective'
    ? 1/(scale * (1.7*Math.hypot(view.width,view.height,view.depth)+6)) : 0
  // The eye stays relative to the original frame. The pivot (view.x/y/z)
  // controls only where to pin the projection when the orientation changes.
  // Keep the same camera coordinates for GL, software, picking and edits.
  const origin = invF ? view.origin : view
  function coordinates(atom) {
    const x = atom.x-origin.x, y = atom.y-origin.y, z = atom.z-origin.z
    const u = scale*(xx*x+xy*y+xz*z), v = -scale*(yx*x+yy*y+yz*z), w = scale*(zx*x+zy*y+zz*z)
    return {u,v,w,k:1/Math.max(.01,1-w*invF)}
  }
  const pivot = coordinates(view)
  const cx = width/2 + view.panX*ratio - pivot.u*pivot.k
  const cy = height/2 + view.panY*ratio - pivot.v*pivot.k
  function radius(element) {
    switch (display.mode) {
      case 'wire': return Math.max(2.4*ratio,Math.min(.036*scale,4.8*ratio))
      case 'stick': return Math.max(2.8*ratio,.147*scale)
      case 'space': return Math.max(ratio,(space[element] ?? 2)*scale)
      default: return Math.max(ratio,scale*(element === 'H' ? .224 : .335))
    }
  }
  return {
    scale,cx,cy,invF,ratio,width,height,
    project(atom) {
      const {u,v,w,k} = coordinates(atom), R = radius(atom.element)
      return {atom,u,v,z:w,R,x:cx+u*k,y:cy+v*k,r:R*k}
    },
    unproject(point,z=0) {
      const k = 1-z*invF
      const x = (point.x-cx)*k, y = (cy-point.y)*k
      return {x:origin.x+(xx*x+yx*y+zx*z)/scale, y:origin.y+(xy*x+yy*y+zy*z)/scale, z:origin.z+(xz*x+yz*y+zz*z)/scale}
    }
  }
}

// Each primitive is bounded by the projection of its endpoints' enclosing
// cubes. These rectangles drive both the instanced GL quads and CPU rasterizer.
export function buildScene(mol,view,width,height,ratio,display) {
  const lens = camera(view,width,height,ratio,display)
  const {cx,cy,invF,scale} = lens
  const points = new Map(), shapes = []
  let extent = 1
  function add(a,b,r,index,kind,first,last=first) {
    const du = b.u-a.u, dv = b.v-a.v, dz = b.z-a.z
    const len = Math.hypot(du,dv,dz)
    if (kind && len < 1e-6) return
    let x0=width, x1=0, y0=height, y1=0
    for (const p of [a,b]) {
      if ((p.z-r)*invF >= 1) return
      const k0 = 1/Math.max(.01,1-invF*(p.z-r)), k1 = 1/Math.max(.01,1-invF*(p.z+r))
      x0 = Math.min(x0,cx+(p.u-r)*(p.u<r ? k1 : k0))
      y0 = Math.min(y0,cy+(p.v-r)*(p.v<r ? k1 : k0))
      x1 = Math.max(x1,cx+(p.u+r)*(p.u>-r ? k1 : k0))
      y1 = Math.max(y1,cy+(p.v+r)*(p.v>-r ? k1 : k0))
    }
    // Crop each raster span to the viewport before indexing a linear buffer.
    // A negative column otherwise writes into the previous row when panning.
    x0=Math.max(0,x0); y0=Math.max(0,y0)
    x1=Math.min(width,x1); y1=Math.min(height,y1)
    if (x1<=x0 || y1<=y0) return
    extent = Math.max(extent,Math.abs(a.z)+r,Math.abs(b.z)+r)
    const inv = len ? 1/len : 0
    shapes.push({x0:Math.floor(x0),x1:Math.ceil(x1),y0:Math.floor(y0),y1:Math.ceil(y1),
      u:a.u,v:a.v,z:a.z,r,qx:du*inv,qy:dv*inv,qz:dz*inv,len,kind,index,first,last})
  }
  mol.atoms.forEach((atom,i) => {
    const p = lens.project(atom)
    p.rgb = rgb(display.colors[atom.element] ?? elementColor(atom.element,display.mode))
    points.set(atom.id,p)
    add(p,p,p.R,i+1,0,p.rgb)
  })
  const neutral = [172,177,184], mode = display.mode
  if (mode !== 'space') mol.bonds.forEach(({a,b,order},i) => {
    const A = points.get(a), B = points.get(b), count = order === 4 ? 2 : order
    const du = B.u-A.u, dv = B.v-A.v, span = Math.hypot(du,dv)
    const r = mode === 'wire' ? Math.max(1.05*ratio,Math.min(.012*scale,1.5*ratio))
      : Math.max(.5*ratio,scale*(mode==='stick' ? [0,.133,.059,.037] : [0,.104,.068,.051])[count])
    // Keep the two ends inside their atom, even for zoomed-out triple bonds.
    const gap = Math.min(2.85*r,2*(Math.min(A.R,B.R)-r)/Math.max(1,count-1))
    for (let n=0;n<count;n++) {
      const offset = (n-(count-1)/2)*gap
      const u = span ? -dv/span*offset : offset, v = span ? du/span*offset : 0
      const shift = P => ({u:P.u+u,v:P.v+v,z:P.z})
      add(shift(A),shift(B),r,-i-1,order===4 && n===1 ? 2 : 1,
        mode==='ball' ? neutral : A.rgb,mode==='ball' ? neutral : B.rgb)
    }
  })
  return {lens,points,shapes,display,extent:extent+1}
}

// Ray P(z) = (x,y,0) + z*(-x/f,-y/f,1). For a cylinder, remove the
// component parallel to the bond before intersecting the circular section.
// The fragment shader uses the same closest-point form and near root.
function intersect(g,x,y,invF,out) {
  let dx = -x*invF, dy = -y*invF, dz = 1
  let ox = x-g.u, oy = y-g.v, oz = -g.z
  let along = 0, slope = 0
  if (g.kind) {
    slope = dx*g.qx + dy*g.qy + g.qz
    along = ox*g.qx + oy*g.qy + oz*g.qz
    dx -= slope*g.qx; dy -= slope*g.qy; dz -= slope*g.qz
    ox -= along*g.qx; oy -= along*g.qy; oz -= along*g.qz
  }
  const dd = dx*dx+dy*dy+dz*dz
  if (dd < 1e-10) return -Infinity
  const closest = -(dx*ox+dy*oy+dz*oz)/dd
  const u = ox+closest*dx, v = oy+closest*dy, w = oz+closest*dz
  const square = g.r*g.r-u*u-v*v-w*w
  if (square < 0) return -Infinity
  const z = closest + Math.sqrt(square/dd)
  if (z*invF >= 1) return -Infinity
  if (g.kind) {
    along += z*slope
    if (along<0 || along>g.len || (g.kind===2 && Math.floor(along/(3*g.r))%2)) return -Infinity
  }
  if (out) {
    out.x = (ox+z*dx)/g.r
    out.y = (oy+z*dy)/g.r
    out.z = (oz+z*dz)/g.r
    out.rgb = along>g.len*.5 ? g.last : g.first
  }
  return z
}

export function pickScene({lens,shapes},x,y,tolerance) {
  const {width,height,cx,cy,invF} = lens
  if (!(x>=0 && y>=0 && x<width && y<height)) return 0
  const px = Math.floor(x), py = Math.floor(y)
  let best = tolerance*tolerance, nearest = 0, depth = -Infinity
  for (const g of shapes) {
    if (px<g.x0 || px>=g.x1 || py<g.y0 || py>=g.y1) continue
    const z = intersect(g,px+.5-cx,py+.5-cy,invF)
    if (z>depth) { nearest = g.index; depth = z }
  }
  // Never replace a visible sample with an atom whose centre is closer.
  if (nearest) return nearest
  for (const g of shapes) {
    const left = Math.max(g.x0,Math.ceil(x-tolerance-.5)), right = Math.min(g.x1,x+tolerance+.5)
    const top = Math.max(g.y0,Math.ceil(y-tolerance-.5)), bottom = Math.min(g.y1,y+tolerance+.5)
    for (let j=top;j<bottom;j++) for (let i=left;i<right;i++) {
      const distance = (i+.5-x)**2+(j+.5-y)**2
      if (distance>best) continue
      const z = intersect(g,i+.5-cx,j+.5-cy,invF)
      if (z!==-Infinity && (distance<best || z>depth)) {
        best = distance; depth = z; nearest = g.index
      }
    }
  }
  return nearest
}

// Depth-neighbour approximation of contact shading on the software backend.
function contacts(scene,depth,data) {
  const {width,height,scale} = scene.lens, {ao,shadows} = scene.display
  if (!(ao || shadows)) return
  const radius = Math.max(2,Math.round(scale*.17))
  const taps = []
  function tap(dx,dy,weight,distance,bias) {
    taps.push({dx,dy,offset:dy*width+dx,weight,inv:1/distance,bias})
  }
  if (ao) for (let i=0;i<8;i++) {
    const theta = Math.PI*i/4
    tap(Math.round(radius*Math.cos(theta)),Math.round(radius*Math.sin(theta)),.044,radius,.32)
  }
  if (shadows) for (let i=1;i<=5;i++) {
    tap(-Math.round(radius*i*.63),-Math.round(radius*i*.78),.049,i*radius,.8)
  }
  for (let y=0,k=0;y<height;y++) for (let x=0;x<width;x++,k++) {
    const z = depth[k]
    if (z === -Infinity) continue
    let level = 1
    for (const {dx,dy,offset,weight,inv,bias} of taps) {
      if (x+dx<0 || x+dx>=width || y+dy<0 || y+dy>=height) continue
      const delta = (depth[k+offset]-z)*inv-bias
      if (delta>0) level -= weight*Math.min(1,delta)
    }
    data[4*k] *= level
    data[4*k+1] *= level
    data[4*k+2] *= level
  }
}

export function softwareSurface(ctx,width,height) {
  const image = ctx.createImageData(width,height)
  const depth = new Float32Array(width*height), data = image.data
  return {
    paint(scene,background) {
      const {cx,cy,invF} = scene.lens
      const gloss = scene.display.material === 'gloss'
      depth.fill(-Infinity)
      if (background && background!=='transparent') {
        const color = rgb(background)
        for (let k=0;k<data.length;k+=4) {
          data[k]=color[0]; data[k+1]=color[1]; data[k+2]=color[2]; data[k+3]=255
        }
      } else data.fill(0)
      const n = {x:0,y:0,z:0,rgb:null}
      for (const g of scene.shapes) {
        for (let j=g.y0;j<g.y1;j++) for (let i=g.x0;i<g.x1;i++) {
          const k = j*width+i
          const z = intersect(g,i+.5-cx,j+.5-cy,invF,n)
          if (z<=depth[k]) continue
          depth[k] = z
          const diffuse = Math.max(0,-.44*n.x-.56*n.y+.7*n.z)
          const spec = gloss ? Math.max(0,-.24*n.x-.3*n.y+.922*n.z)**36*117 : 0
          const nz = Math.max(0,n.z)
          const brightness = (.51+.55*diffuse+.075*nz)*Math.min(1,.56+1.03*nz)
          const shine = spec+(1-nz)**3*21
          data[k*4] = brightness*n.rgb[0]+shine
          data[k*4+1] = brightness*n.rgb[1]+shine
          data[k*4+2] = brightness*n.rgb[2]+shine
          data[k*4+3] = 255
        }
      }
      contacts(scene,depth,data)
    },
    present() { ctx.putImageData(image,0,0) }
  }
}
