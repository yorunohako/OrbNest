import { routeWords, requiresBasis, supportsStable } from './gjf.mjs'

const tasks = [
  ['SP','单点能'],['Opt','重新优化'],['Opt Freq','优化与频率'],['Freq','频率'],
  ['Stable','稳定性检查'],['Stable=Opt','稳定性优化'],['NMR=GIAO','核磁屏蔽'],
  ['TD=(NStates=10,Root=1)','激发态'],['IRC=RCFC','读取力常数追踪反应路径']
]
const sources = [
  ['all','几何、电荷及多重度来自检查点'],
  ['geometry','几何来自检查点，使用本步电荷及多重度'],
  ['guess','保留本步坐标，只读取波函数初猜']
]

function build(ctx,state) {
  const {method,basis,route} = ctx.settings
  if (!tasks.some(([v])=>v===state?.task) || !sources.some(([v])=>v===state.source) || typeof state.readGuess !== 'boolean')
    throw new Error('请选择后续任务和检查点内容。')
  if (!requiresBasis(method) || !basis || /^(?:Gen(?:ECP)?|ChkBasis)$/i.test(basis))
    throw new Error('请选择带独立内置基组的电子结构方法。')
  if (/^Stable/.test(state.task) && (!supportsStable(method) || !state.readGuess))
    throw new Error('检查原有波函数需使用支持稳定性检查的 HF 或 DFT 方法并读取初猜。')
  if (state.task === 'IRC=RCFC' && state.source !== 'all')
    throw new Error('读取力常数时请使用检查点的几何、电荷和多重度。')
  if (state.source === 'guess' && !state.readGuess) throw new Error('保留坐标时请勾选读取初猜。')
  const kept = [], discarded = []
  for (const word of routeWords(route)) {
    if (/^(?:SCF|Int(?:egral)?|EmpiricalDispersion|NoSymm(?:etry)?|Symm(?:etry)?|5D|6D|7F|10F|SCRF)\b/i.test(word)
        && !/\b(?:Read|Generic|ExternalIteration|Restart)\b/i.test(word)) kept.push(word)
    else discarded.push(word)
  }
  const words = [state.task,...kept]
  if (state.source !== 'guess') words.push(state.source==='all'?'Geom=AllCheck':'Geom=Check')
  if (state.readGuess) words.push('Guess=Read')
  return {settings:{route:words.join(' ')},note:'提交时单独选择检查点来源，核对原子顺序、电子态与基组。仅等待上游不会读取文件。' +
    (state.task === 'IRC=RCFC' ? '上游检查点需含过渡态的笛卡尔力常数。' : '') +
    (discarded.length ? '重新设置 ' + discarded.join('、') + '。' : '')}
}

function mount(el,ctx,state,changed) {
  const add = (key,label,entries) => {
    const wrap=document.createElement('label')
    const select=document.createElement('select')
    wrap.append(label,select)
    for (const [value,caption] of entries) select.add(new Option(caption,value))
    select.value=state[key]
    select.onchange=()=>{state[key]=select.value;changed()}
    el.append(wrap)
  }
  add('task','后续计算',tasks)
  add('source','读取范围',sources)
  const label=document.createElement('label')
  const check=document.createElement('input')
  check.type='checkbox'
  check.checked=state.readGuess===true
  check.onchange=()=>{state.readGuess=check.checked;changed()}
  label.append(check,'读取波函数初猜 · Guess=Read')
  const hint=document.createElement('p')
  hint.className='spec-hint'
  hint.textContent='本步使用所选方法和基组重新计算。提交时选择本批来源或同项目的成功作业，核验后使用检查点副本。仅需排序时，请使用普通草稿。中断的常规 Opt 可在任务中心查看重启条件。'
  el.append(label,hint)
}

export const checkpoint = {
  id:'checkpoint',label:'读取检查点',build,mount,
  init:({settings})=>({
    source:/\bGeom(?:etry)?=Check\b/i.test(settings.route)?'geometry':'all',
    readGuess:true,task:tasks.find(([value])=>settings.route===value)?.[0] || 'SP'
  })
}
