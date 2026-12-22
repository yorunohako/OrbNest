import { tools as geometry } from './geometry-tools.mjs'
import { tools as atoms } from './atom-tools.mjs'
import { tools as layers } from './layer-tool.mjs'
import { tools as properties } from './property-tools.mjs'
import { checkpoint } from './checkpoint-tool.mjs'
import { draftGjf, draftHeader, parseGjf } from './gjf.mjs'
import { reviewParameters } from './methods.mjs'
import { openSpecial } from './special-dialog.mjs'

const tools = [...geometry,...atoms,...layers,...properties,checkpoint]
const lookup = id => tools.find(tool => tool.id === id)
export const visualLabel = step => step.visual ? lookup(step.visual.id)?.label || '未知专项' : ''

function suggest({method,basis,route}) {
  if (/^ONIOM\(/i.test(method)) return 'layers'
  if (/\b(?:AllCheck|Check|Guess=Read|RCFC)\b/i.test(route)) return 'checkpoint'
  if (/^AMBER$/i.test(method)) return 'amber'
  if (/^Gen(?:ECP)?$/i.test(basis)) return 'basis'
  for (const [key,pattern] of [
    ['qst',/\bQST[23]\b/i],['scan',/\bScan\b/i],['fragments',/\bCounterpoise\b/i],
    ['isotopes',/\bReadIso(?:topes)?\b/i],['light',/\b(?:RdFreq|ROA)\b/i],
    ['solvent',/\bSCRF\b.*\b(?:Generic|Read)\b/i],['nbo',/\bNBORead\b/i]
  ]) if (pattern.test(route)) return key
  return 'constraints'
}

// A form replaces only its own generated input. A prior hand-edited deck stays on its own step.
function source(step) {
  if (step.raw || step.rawEdited || step.rawConflict) throw new Error('请先创建专项副本，保留导入的原文。')
  if (!step.mol.atoms.length) throw new Error('请先导入或构建分子。')
  const {route,method,basis} = step.settings
  return step.visual?.original ?? {route,method,basis}
}

function context(step,project,ids=[]) {
  const original = source(step)
  const settings = {...step.settings,route:original.route}
  if (['amber','layers'].includes(step.visual?.id)) settings.method = original.method
  if (['basis','amber','layers'].includes(step.visual?.id)) settings.basis = original.basis
  return {step,project,ids,mol:step.mol,settings}
}

function build(ctx,id,state) {
  const tool = lookup(id)
  if (!tool) throw new Error('无法识别专项设置，请先核对项目版本。')
  const result = tool.build(ctx,state)
  const settings = {...ctx.settings,...result.settings}
  const {errors} = reviewParameters(settings)
  if (errors.length) throw new Error(errors.join(' · '))
  if (!settings.method || !Number.isSafeInteger(settings.charge) || !Number.isSafeInteger(settings.multiplicity))
    throw new Error('请先填写方法、电荷与多重度。')
  const name = 'step-' + ctx.step.id.replace(/[^a-z0-9_-]/gi,'_')
  const base = result.body ? draftHeader(settings,name) + name + '\n\n' + result.body.join('\n')
    : draftGjf(ctx.mol,settings,name)
  if (id === 'checkpoint') {
    const text = base.replace(/^#p /m,'%oldchk=seed.chk\n%chk=' + name + '.chk\n#p ')
    const parsed = parseGjf(text)
    if (parsed.errors.length || !parsed.needsCheckpoint || parsed.oldchk !== 'seed.chk')
      throw new Error(parsed.errors.join(' · ') || '无法核对检查点来源。')
    const {route,method,basis} = settings
    return {text,note:result.note,settings:{route,method,basis}}
  }
  const parts = base.trimEnd().split('\n\n')
  if (parts.length < 3 || /\b(?:AllCheck|Check(?:point)?|ReadFC|RCFC|Restart|ChkBasis)\b/i.test(settings.route))
    throw new Error('专项设置使用本步的显式坐标，请先核对检查点引用。')
  const extra = [...(result.body || []),...(result.tail || [])]
  if (extra.some(line => typeof line !== 'string' || /[\r\n\0@%#]|--link1--/i.test(line)))
    throw new Error('附加段包含无效字符或其他指令。')
  if (result.tail) parts.push(result.tail.join('\n'))
  const text = parts.join('\n\n') + '\n\n'
  const parsed = parseGjf(text)
  if (parsed.errors.length) throw new Error(parsed.errors.join(' · '))
  if (parsed.needsCheckpoint) throw new Error('此项依赖检查点，请另行核对原文和来源。')
  if (!parsed.mol && !parsed.validScan) throw new Error('无法核对生成的几何结构。')
  const {route,method,basis} = settings
  return {text,note:result.note || '',settings:{route,method,basis}}
}

export function visualPatch(step,id,state) {
  const {settings} = build(context(step),id,state)
  return {settings,visual:{id,state:structuredClone(state),original:{...source(step)}}}
}

export function visualInput(step) {
  const {id,state} = step.visual
  const result = build(context(step),id,state)
  if (Object.entries(result.settings).some(([k,v]) => v !== step.settings[k]))
    throw new Error('专项与当前参数不一致，请重新打开专项设置核对。')
  return result.text
}

export function openVisual({step,project,ids,onApply}) {
  const ctx = context(step,project,ids)
  return openSpecial({
    tools,ctx,id:step.visual?.id || suggest(step.settings),state:step.visual?.state,
    preview:(id,state) => build(ctx,id,state),
    onApply:(id,state) => onApply(visualPatch(step,id,state))
  })
}
