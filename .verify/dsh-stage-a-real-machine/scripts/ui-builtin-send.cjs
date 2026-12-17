const { _electron: electron } = require('playwright-core')
const path = require('path')
const fs = require('fs')
const { execFileSync } = require('child_process')

;(async () => {
  const cwd = process.cwd()
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  for (const key of Object.keys(env)) if (key.startsWith('DSH_') || key === 'TK_MONEY_DSH_SOURCE') delete env[key]
  env.ELECTRON_ENABLE_LOGGING = '1'
  const app = await electron.launch({
    executablePath: path.join(cwd, 'node_modules', 'electron', 'dist', 'electron.exe'),
    args: ['.', '--user-data-dir=' + path.join(cwd, '.verify', 'real-machine', 'user-data')],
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
  const marker = 'OK-UI-DSH-BUILTIN-20261217'
  const prompt = '真机内置验收：请只回复一行 ' + marker + '，不要调用任何工具，不要读写文件。'
  await textarea.fill(prompt)
  await textarea.press('Enter')
  const enteredAt = Date.now()
  console.log('ENTERED_AT=' + new Date().toISOString())
  let found = false
  let last = ''
  let printedChildren = false
  while (Date.now() - enteredAt < 180000) {
    await win.waitForTimeout(2000)
    const text = await win.locator('body').innerText()
    if (text !== last) {
      console.log('CHANGE at ' + Math.round((Date.now() - enteredAt) / 1000) + 's len=' + text.length)
      last = text
    }
    const lines = text.split(/\r?\n/).map((l) => l.trim())
    if (lines.includes(marker)) { found = true; break }
    if (!printedChildren && Date.now() - enteredAt > 8000) {
      printedChildren = true
      try {
        const ps = "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -like '*dsh-runtime*' } | Select-Object -ExpandProperty CommandLine"
        console.log('BUILTIN_PROCESS_CMDLINE=' + execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8' }).trim())
      } catch (e) { console.log('BUILTIN_PROCESS_QUERY_ERROR=' + e.message) }
    }
    if (/这次没有回应|没有接入 Agent|发送失败|出错：|错误：/.test(text)) {
      console.log('ERROR_TEXT_SEEN')
      break
    }
  }
  console.log('FOUND_EXACT_REPLY=' + found + ' ELAPSED_MS=' + (Date.now() - enteredAt))
  await win.waitForTimeout(500)
  const after = await win.locator('body').innerText()
  console.log('AFTER_TEXT_START')
  console.log(after.slice(-5000))
  console.log('AFTER_TEXT_END')
  await win.screenshot({ path: path.join(cwd, '.verify', 'real-machine', 'agent-session-builtin-reply.png'), fullPage: true })
  fs.writeFileSync(path.join(cwd, '.verify', 'real-machine', 'ui-builtin-send-mainlog.txt'), mainLog.join(''))
  fs.writeFileSync(path.join(cwd, '.verify', 'real-machine', 'ui-builtin-send-pagelogs.txt'), pageLogs.join('\n'))
  fs.writeFileSync(path.join(cwd, '.verify', 'real-machine', 'ui-builtin-send-found.txt'), String(found))
  console.log('MAINLOG_TAIL\n' + mainLog.join('').slice(-2000))
  console.log('PAGELOGS_TAIL\n' + pageLogs.join('\n').slice(-1200))
  await app.close()
  if (!found) process.exitCode = 2
})().catch((err) => {
  console.error('UI_BUILTIN_SEND_FAILED', err)
  process.exit(1)
})
