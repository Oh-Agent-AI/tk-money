const { _electron: electron } = require('playwright-core')
const path = require('path')
const fs = require('fs')

;(async () => {
  const cwd = process.cwd()
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  for (const key of Object.keys(env)) if (key.startsWith('DSH_')) delete env[key]
  const cmdLine = electron.launch({
    executablePath: path.join(cwd, 'node_modules', 'electron', 'dist', 'electron.exe'),
    args: ['.', '--user-data-dir=C:/Users/gold3/Code/tk-money/.verify/real-machine/user-data'],
    cwd,
    env,
    timeout: 120000
  })
  const app = await cmdLine
  const win = await app.firstWindow({ timeout: 120000 })
  await win.waitForLoadState('domcontentloaded')
  await win.waitForTimeout(5000)
  const body = await win.locator('body').innerText()
  console.log('TITLE=' + (await win.title()))
  console.log('BODY_START=' + JSON.stringify(body.slice(0, 500)))
  console.log('HAS_AGENT_SESSION=' + body.includes('Agent 会话'))
  await win.screenshot({ path: path.join(cwd, '.verify', 'spec-p0-run', 'boot-after-v37.png'), fullPage: true })
  fs.writeFileSync(path.join(cwd, '.verify', 'spec-p0-run', 'boot-output.txt'), body.slice(0, 2000))
  await app.close()
})().catch((err) => { console.error('BOOT_AFTER_V37_FAILED', err); process.exit(1) })
