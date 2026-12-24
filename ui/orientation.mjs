import { cameraRotation } from './navigation.mjs'
import { sameAtoms } from './grid-mesh.mjs'
import { fitOverlay } from './overlay-fit.mjs'
import { frame } from './gpu-scene.mjs'

// Gaussian 通常输出六位小数。只把舍入误差内的刚性重印视为同一构型。
const tolerance = 1e-5
const xyz = a => [a.x,a.y,a.z]
const transpose = matrix => matrix.map((_,i)=>matrix.map(row=>row[i]))
const product = (matrix,vector) => matrix.map(row=>row.reduce((sum,x,i)=>sum+x*vector[i],0))

// 仅用于已核对来源与中心编号的两张坐标表。即使顺序相同，距几何中心等远的同元素
// 原子仍可能因对称操作互换。宁可保留独立取景，也不自动猜测排列。
function ambiguity(atoms) {
  const center=[0,0,0]
  for(const a of atoms) xyz(a).forEach((x,i)=>{center[i]+=x/atoms.length})
  const radii=new Map()
  for(const a of atoms) {
    if(!radii.has(a.element)) radii.set(a.element,[])
    radii.get(a.element).push(Math.hypot(...xyz(a).map((x,i)=>x-center[i])))
  }
  for(const group of radii.values()) {
    group.sort((a,b)=>a-b)
    if(group.some((r,i)=>i && r-group[i-1]<4*tolerance)) return true
  }
  return false
}

// 拟合得到 reference = R · target + t。让相机接收这个变换，原子、振动向量、
// 拾取和导出都保持原坐标。相机支点位于分子坐标系，须作逆变换。
function transport(camera,rotation,translation) {
  const old=cameraRotation(camera)
  const inverse=transpose(rotation)
  const [x,y,z]=product(inverse,xyz(camera).map((n,i)=>n-translation[i]))
  const [xx,xy,xz,,yy,,zx,zy,zz]=[0,3,6].flatMap(i=>product(inverse,old.slice(i,i+3)))
  const h=Math.hypot(zx,zz)
  return {...camera,x,y,z,pitch:Math.atan2(zy,h),
    yaw:h>1e-10 ? Math.atan2(-zx,zz) : Math.atan2(xz,xx),
    roll:h>1e-10 ? Math.atan2(xy,yy) : 0}
}

export function alignOrientation(reference,target,{numbered=true}={}) {
  if (!reference?.length || target?.length!==reference.length ||
      target.some((a,i)=>a.element!==reference[i].element)) return {reason:'原子组成或顺序不同'}
  if (sameAtoms(reference,target,tolerance)) return {exact:true,forward:c=>c,back:c=>c}
  if (!numbered) return {reason:'缺少可核对的原子编号'}
  if (target.length<3) return {reason:'不足三对原子'}
  if (ambiguity(reference) || ambiguity(target)) return {reason:'同元素原子存在对称歧义'}
  const structure=atoms=>({mol:{atoms:atoms.map((a,i)=>({...a,id:String(i+1)})),bonds:[]}})
  const pairs=target.map((_,i)=>[String(i+1),String(i+1)])
  let fit
  try {
    fit=fitOverlay(structure(reference),structure(target),{mode:'manual',pairs})
  } catch (error) { return {reason:error.message} }
  if (fit.mirrored) return {reason:'镜像构型'}
  if (fit.displacements.some(d=>d.distance>tolerance)) return {reason:'构型变化超过坐标精度'}
  const {rotation,translation}=fit, inverse=transpose(rotation)
  const offset=product(inverse,translation).map(n=>-n)
  return {exact:false,forward:c=>transport(c,rotation,translation),back:c=>transport(c,inverse,offset)}
}

// source 由当前会话持有，只有 desktop.projectLog 通过原件校验后才会有 record。
// 独立导入即使文件名、元素、坐标全相同，也不得联动项目相机。
export function orientationFor({source,atoms,step,camera,previous,segment,numbered=true}) {
  const record=source?.record
  const linked=(!source && atoms===step.mol.atoms) || (record?.stepId && record.stepId===step.id && !record.stepIssue &&
    !record.linkIssue && record.source===source.path && !!record.digest && segment==='last')
  let reason='未核实与项目结构的对应关系'
  if (linked && camera && numbered) {
    const match=alignOrientation(step.mol.atoms,atoms)
    if (match.forward) return {camera:match.forward(camera),shared:match.back,
      diameter:frame(step.mol.atoms).diameter,
      note:match.exact?'与建模视角同步':'同一构型 · 已按原子编号旋转视角'}
    reason=match.reason
  } else if (!numbered) reason='原子编号缺失'
  if (source && numbered && previous && (previous.segment===segment || !previous.segment || !segment)) {
    const match=alignOrientation(previous.atoms,atoms,{numbered:!!segment && segment===previous.segment})
    if (match.forward) return {camera:match.forward(previous.camera),
      diameter:previous.diameter ?? frame(previous.atoms).diameter,
      note:match.exact?'沿用此日志的视角':'同一日志构型 · 已按原子编号旋转视角'}
    reason=match.reason
  }
  return {note:'独立取景 · '+reason}
}
