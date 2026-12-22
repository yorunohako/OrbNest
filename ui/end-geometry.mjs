import { createProject } from './flow.mjs'
import { ELEMENTS, inferBonds } from './molecule.mjs'
import { isGeometryAvailable, verifyStep } from './results.mjs'
import { spinIssue, routeWords, draftGjf } from './gjf.mjs'

// Only retain an identifiable level of theory and in-line optimization settings.
// Geometry is a new starting point. A checkpoint or a previously assigned role is never attached.
function recoverySettings(r, step) {
  if (!r.method || !r.basis || /^(?:gen(?:ecp)?|chkbasis)$/i.test(r.basis)) return false
  const words = routeWords(r.route.replace(/^#(?:[pnt]\b)?\s*/i,''))
  if (words[0]?.toLowerCase() !== (r.method+'/'+r.basis).toLowerCase()) return false
  const rest = words.slice(1)
  if (!rest.length || !rest.some(w=>/^opt\b/i.test(w)) ||
      rest.some(w=>!/^(?:Opt|Freq|SCF|EmpiricalDispersion|Int(?:egral)?|NoSymm(?:etry)?|Symm(?:etry)?|SCRF|5D|6D|7F|10F)\b/i.test(w) ||
        /\b(?:read|restart|readfc|readiso(?:topes)?|modredundant|QST[23]|ROA|generic|RCFC|external|check)\b/i.test(w))) return false
  const settings = {...step.settings,method:r.method,basis:r.basis,route:rest.join(' ')}
  try { draftGjf(step.mol,settings,'recovered') }
  catch { return false }
  step.settings = settings
  return true
}

export function geometryFromLog(project,record,{recoveryOnly=false}={}) {
  if (!isGeometryAvailable(record)) throw new Error('未找到可复核的完整优化坐标表，请检查日志末区段。')
  const {charge,multiplicity,source,digest} = record
  if (!Number.isSafeInteger(charge) || !Number.isSafeInteger(multiplicity) || multiplicity < 1)
    throw new Error('无法核对电荷与多重度，请从原始结构建立草稿。')
  const original = project.steps.find(s=>s.id === record.stepId)
  if (original && verifyStep(record,original)) throw new Error('末态和关联步骤的结构或计算条件不匹配，请先核对关联。')
  const atoms = record.geometry.map(([z,x,y,zCoord],i)=>{
    const element=ELEMENTS[z]
    return {id:original?.mol.atoms[i].id ?? element+(i+1),element,x,y,z:zCoord}
  })
  const issue = spinIssue(atoms,{charge,multiplicity})
  if (issue) throw new Error(issue)
  const inferred = inferBonds(atoms)
  const key = b => JSON.stringify([b.a,b.b].sort())
  const keys = new Set(inferred.map(key))
  const accepted = original && !original.mol.bondsInferred && original.mol.bonds.length===keys.size &&
    original.mol.bonds.every(b=>keys.has(key(b)))
  const optimized = !!(!recoveryOnly && record.optimized && record.status==='normal' && !record.stopped)
  const line = record.evidence.geometry.line
  const name = record.label + (optimized ? ' · 优化末态' : ' · 恢复草稿')
  const mol = {atoms,bonds:accepted ? structuredClone(original.mol.bonds) : inferred,
    bondsInferred:!accepted,source:name+' · 第 '+line+' 行'}
  const step=createProject(project.name,mol).steps[0]
  step.name=name
  Object.assign(step.settings,{charge,multiplicity})
  const retained=recoverySettings(record,step)
  // Missing or unsupported theory requires an explicit user choice before submission.
  if (!retained) Object.assign(step.settings,{method:'',basis:'',route:'Opt Freq'})
  step.geometrySource={source,digest,line,optimized,retained,stepId:original?.id ?? null}
  return step
}
