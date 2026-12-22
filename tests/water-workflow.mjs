// Only native_jobs::tests::isolated_real_calculation launches Gaussian, on explicit opt-in.
// This helper exercises the same GJF and LOG paths as the desktop workbench.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createProject } from '../ui/flow.mjs'
import { readXyz } from '../ui/molecule.mjs'
import { getInput, getStableInput } from '../ui/panels.mjs'
import { visualPatch } from '../ui/visual.mjs'
import { tools as atomTools } from '../ui/atom-tools.mjs'
import { parseLog } from '../ui/results.mjs'

if (process.argv.length === 2) {
  const xy = '3\nWater\nO 0 0 0\nH 0.757 0 0.586\nH -0.757 0 0.586\n'
  const step = createProject('Water',readXyz(xy)).steps[0]
  Object.assign(step.settings,{cores:1,memMB:256,method:'HF',basis:'STO-3G',route:'Opt Freq'})
  const follow = [getInput(step),getStableInput(step)]
  step.settings.route = 'SP'
  const from = (id,state) => {
    const patch = visualPatch(step,id,state)
    return getInput({...step,visual:patch.visual,settings:{...step.settings,...patch.settings}})
  }
  const basis = atomTools.find(t=>t.id==='basis').init({mol:step.mol,settings:step.settings})
  const single = from('basis',basis)
  const read = from('checkpoint',{task:'SP',source:'all',readGuess:true})
  const scan = from('scan',{ids:['O1','H2'],steps:1,increment:0.02})
  const nbo = from('nbo',{options:['BNDIDX']})
  process.stdout.write(JSON.stringify([single,read,...follow,scan,nbo]))
} else {
  const [opt,stable] = process.argv.slice(2).map(path=>parseLog(readFileSync(path,'utf8'),path))
  const {status,optimized,linkIssue,frequencies,enthalpy,freeEnergy,electronic,imaginary} = opt
  console.log(JSON.stringify({status,optimized,linkIssue,frequencies,enthalpy,freeEnergy,electronic,imaginary,stability:stable.stability}))
  assert.equal(status,'normal')
  assert.equal(linkIssue,'')
  assert.ok(optimized && Number.isFinite(enthalpy) && Number.isFinite(freeEnergy))
  assert.equal(frequencies.length,3)
  assert.deepEqual(imaginary,[])
  assert.equal(stable.status,'normal')
  assert.equal(stable.stability,'stable')
  assert.ok(Math.abs(stable.electronic - electronic)<1e-7)
}
