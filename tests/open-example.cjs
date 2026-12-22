// 从结构库构造测试项目，经项目选择器载入。
module.exports = async function openExample(page) {
  const { glycerol } = await import('./fixtures/molecules.mjs')
  const { createProject } = await import('../ui/flow.mjs')
  const project = createProject('甘油', glycerol())
  const [picker] = await Promise.all([page.waitForEvent('filechooser'), page.locator('#open').click()])
  await picker.setFiles({name:'fixture.orbp', mimeType:'application/json', buffer:Buffer.from(JSON.stringify(project))})
  await page.locator('#work [data-step-id="' + project.activeId + '"]').waitFor({state:'attached'})
  await page.locator('#formula').filter({hasText:'14 个原子'}).waitFor()
  // 按默认视角计算实际点击位置，兼容不同窗口大小和显示缩放。
  const canvas = page.locator('#viewer canvas')
  await canvas.waitFor({state:'visible'})
  return canvas.evaluate(async (el, mol) => {
    const { mountBasic } = await import(new URL('./basic-view.mjs', document.baseURI).href)
    const { left, top } = el.getBoundingClientRect()
    const offscreen = document.createElement('div')
    Object.defineProperties(offscreen, {
      clientWidth: { value: el.clientWidth }, clientHeight: { value: el.clientHeight },
    })
    const view = await mountBasic(offscreen)
    try {
      view.setMolecule(mol)
      return Object.fromEntries(view.projectAtoms().map(({id,x,y}) => [id, [left + x, top + y]]))
    } finally {
      view.destroy()
    }
  }, project.steps[0].mol)
}
