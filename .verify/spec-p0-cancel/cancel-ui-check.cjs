const { _electron: electron } = require('playwright-core')
const path = require('path')
const fs = require('fs')

;(async () => {
  const cwd = process.cwd()
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  for (const key of Object.keys(env)) if (key.startsWith('DSH_')) delete env[key]
  env.ELECTRON_ENABLE_LOGGING = '1'
  const userData = 'C:/Users/gold3/Code/tk-money/.verify/real-machine/user-data'
  const app = await electron.launch({
    executablePath: path.join(cwd, 'node_modules', 'electron', 'dist', 'electron.exe'),
    args: ['.', '--user-data-dir=' + userData],
    cwd,
    env,
    timeout: 120000
  })
  const proc = app.process()
  const mainLog = []
  if (proc && proc.stdout) proc.stdout.on('data', (d) => mainLog.push(String(d)))
  if (proc && proc.stderr) proc.stderr.on('data', (d) => mainLog.push(String(d)))
  const win = await app.firstWindow({ timeout: 120000 })
  const pageLogs = []
  win.on('console', (m) => pageLogs.push(m.type() + ': ' + m.text()))
  win.on('pageerror', (e) => pageLogs.push('PAGEERROR: ' + e.message))
  await win.waitForLoadState('domcontentloaded')
  await win.waitForTimeout(5000)
  await win.getByRole('button', { name: 'Agent 会话', exact: true }).click()
  await win.waitForTimeout(1500)
  const newButton = win.getByRole('button', { name: '新建会话', exact: true })
  if (await newButton.count()) await newButton.click()
  await win.waitForTimeout(800)
  const textarea = win.locator('textarea[placeholder^="给 Agent 发消息"]')
  console.log('TEXTAREA_COUNT=' + (await textarea.count()))
  const longPrompt = '这是一次真机取消验收。请写一篇约 5000 字的中文文章，主题请逐字列出从一数到三千的每个阿拉伯数字（用逗号分隔）。只输出文章正文，不要调用任何工具，不要读写文件。'
  await textarea.fill(longPrompt)
  await textarea.press('Enter')
  const startedAt = Date.now()
  console.log('ENTERED_AT=' + new Date().toISOString())
  const cancelButton = win.locator('[data-testid="session-cancel-turn"]')
  let appeared = false
  for (let i = 0; i < 60; i++) {
    if (await cancelButton.count()) { appeared = true; break }
    await win.waitForTimeout(1000)
  }
  console.log('CANCEL_BUTTON_APPEARED=' + appeared + ' AFTER_MS=' + (Date.now() - startedAt))
  if (!appeared) throw new Error('cancel button did not appear')
  await win.waitForTimeout(2000)
  const beforeCancel = await win.locator('body').innerText()
  console.log('BEFORE_CANCEL_HAS_TURN_END_CANCELLED=' + beforeCancel.includes('已取消当前回合'))
  console.log('BEFORE_CANCEL_TAIL=' + JSON.stringify(beforeCancel.slice(-700)))
  await win.screenshot({ path: path.join(cwd, '.verify', 'spec-p0-cancel', 'before-cancel.png'), fullPage: true })
  await cancelButton.click()
  console.log('CLICKED_CANCEL_AT=' + new Date().toISOString())
  let cancelledNotice = false
  const afterClick = Date.now()
  while (Date.now() - afterClick < 30000) {
    const text = await win.locator('body').innerText()
    if (text.includes('已取消当前回合')) { cancelledNotice = true; break }
    await win.waitForTimeout(500)
  }
  console.log('CANCELLED_NOTICE=' + cancelledNotice + ' WAIT_MS=' + (Date.now() - afterClick))
  await win.waitForTimeout(500)
  const afterCancel = await win.locator('body').innerText()
  console.log('AFTER_CANCEL_TAIL=' + JSON.stringify(afterCancel.slice(-900)))
  console.log('HAS_UNSUPPORTED_NOTICE=' + afterCancel.includes('未取消'))
  await win.screenshot({ path: path.join(cwd, '.verify', 'spec-p0-cancel', 'after-cancel.png'), fullPage: true })

  const followMarker = 'OK-UI-CANCEL-AFTER-20261217'
  await textarea.fill('取消后继续：请只回复一行 ' + followMarker + '，不要调用任何工具，不要读写文件。')
  await textarea.press('Enter')
  const followStart = Date.now()
  let followOk = false
  while (Date.now() - followStart < 120000) {
    await win.waitForTimeout(1000)
    const text = await win.locator('body').innerText()
    const lines = text.split(/\r?\n/).map((l) => l.trim())
    if (lines.includes(followMarker)) { followOk = true; break }
    if (/这次没有回应|出错：|发送失败/.test(text)) break
  }
  console.log('FOLLOWUP_OK=' + followOk + ' WAIT_MS=' + (Date.now() - followStart))
  console.log('FINAL_TAIL=' + JSON.stringify((await win.locator('body').innerText()).slice(-900)))
  await win.screenshot({ path: path.join(cwd, '.verify', 'spec-p0-cancel', 'after-followup.png'), fullPage: true })
  fs.writeFileSync(path.join(cwd, '.verify', 'spec-p0-cancel', 'mainlog.txt'), mainLog.join(''))
  fs.writeFileSync(path.join(cwd, '.verify', 'spec-p0-cancel', 'pagelogs.txt'), pageLogs.join('\n'))
  await app.close()
  if (!appeared || !cancelledNotice || !followOk) process.exitCode = 2
})().catch((err) => {
  console.error('CANCEL_UI_CHECK_FAILED', err)
  process.exit(1)
})
