const { _electron: electron } = require('playwright-core')
const path = require('path')

;(async () => {
  const cwd = process.cwd()
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  for (const key of Object.keys(env)) if (key.startsWith('DSH_') || key === 'TK_MONEY_DSH_SOURCE') delete env[key]
  const app = await electron.launch({
    executablePath: path.join(cwd, 'node_modules', 'electron', 'dist', 'electron.exe'),
    args: ['.', '--user-data-dir=' + path.join(cwd, '.verify', 'real-machine', 'user-data')],
    cwd,
    env,
    timeout: 120000
  })
  const win = await app.firstWindow({ timeout: 120000 })
  await win.waitForLoadState('domcontentloaded')
  await win.waitForTimeout(5000)
  await win.getByRole('button', { name: '设置', exact: true }).click()
  const started = Date.now()
  while (Date.now() - started < 60000) {
    const text = await win.locator('body').innerText()
    if (!text.includes('正在探测本机 CLI 执行引擎') && !text.includes('探测中...')) break
    await win.waitForTimeout(1500)
  }
  console.log('WAITED_MS=' + (Date.now() - started))
  const cardText = win.getByText('DeepSeek Harness (dsh)', { exact: true }).first()
  console.log('card count=' + (await cardText.count()))
  await cardText.scrollIntoViewIfNeeded()
  await win.waitForTimeout(500)
  const body = await win.locator('body').innerText()
  const idx = body.indexOf('DeepSeek Harness (dsh)')
  console.log('CARD_TEXT_START')
  console.log(body.slice(idx, idx + 900))
  console.log('CARD_TEXT_END')
  await win.screenshot({ path: path.join(cwd, '.verify', 'real-machine', 'settings-bundled-dsh-card.png'), fullPage: true })
  await app.close()
})().catch((e) => { console.error(e); process.exit(1) })
