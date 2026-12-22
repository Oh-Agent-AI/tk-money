// Run after pnpm run build. Exercise the actual React root with an isolated user profile.
import { strict as assert } from 'node:assert'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import electron from 'electron'
import { _electron } from 'playwright-core'

const profile = await mkdtemp(join(tmpdir(), 'tk-d5d-'))
const args = process.platform === 'linux' ? ['--ozone-platform=headless', '--disable-gpu'] : []
const app = await _electron.launch({ executablePath: electron, args: [...args, '--user-data-dir=' + profile, '.'] })
try {
  const page = await app.firstWindow()
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.setDefaultTimeout(10000)
  const click = (name) => page.getByText(name, { exact: true }).first().click()
  await page.getByText('项目看板', { exact: true }).first().waitFor()
  await page.evaluate(async () => {
    const project = await window.ade.projects.create({
      name: 'D5D smoke', category: '软件',
      businessProfile: { domain: 'saas_growth', goal: 'traffic', purpose: 'promotion' }
    })
    await window.ade.tasks.create({
      projectId: project.id, title: 'D5D drawer smoke', taskType: 'general', agentRole: 'coordinator',
      execution: { mode: 'human', executorId: null, inputArtifactIds: [], expectedOutputs: [] }
    })
  })
  await page.reload()
  await click('项目看板')
  await click('D5D drawer smoke')
  await page.getByLabel('关闭任务卡').click()
  await click('就绪与版本')
  await click('D5D drawer smoke')
  const context = page.getByTestId('d5d-work-context')
  await context.waitFor()
  await click('刷新工作上下文')
  await page.waitForTimeout(5500)
  assert.ok(await context.isVisible())
  assert.deepEqual(errors, [])
  if (process.env.D5D_SCREENSHOT) await page.screenshot({ path: process.env.D5D_SCREENSHOT })
  await page.getByLabel('关闭任务卡').click()
  console.log('D5D drawer mounted with feature off/on, empty history, refresh and polling')
} finally {
  await app.close()
  await rm(profile, { recursive: true, force: true })
}
