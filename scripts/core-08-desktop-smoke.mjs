import { spawn } from 'node:child_process'
import { access, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const executable = join(root, 'node_modules/electron/dist/electron')
await access(executable)
await access(join(root, 'out/main/index.js'))

// The profile holds a temporary SQLite database and has no platform credentials.
const profile = await mkdtemp(join(tmpdir(), 'tk-money-desktop-smoke-'))
const child = spawn(executable, [
  '--headless', '--ozone-platform=headless', '--disable-gpu',
  '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
  `--user-data-dir=${profile}`, '.'
], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
let output = ''
child.on('error', (error) => { output = (output + error.message).slice(-12000) })
child.stdout.on('data', (bytes) => { output = (output + bytes).slice(-12000) })
child.stderr.on('data', (bytes) => { output = (output + bytes).slice(-12000) })
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
let socket
try {
  const portFile = join(profile, 'DevToolsActivePort')
  let port = ''
  for (let i = 0; i < 40 && !port; i++) {
    if (child.exitCode != null || child.signalCode != null) throw Error('Electron exited before opening a window')
    try { port = (await readFile(portFile, 'utf8')).split('\n')[0] } catch {}
    if (!port) await wait(250)
  }
  if (!port) throw Error('Desktop diagnostic endpoint did not start')
  let target
  for (let i = 0; i < 40 && !target; i++) {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`)
    target = (await response.json()).find((value) => value.type === 'page')
    if (!target) await wait(250)
  }
  if (!target) throw Error('No renderer window was created')
  socket = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', reject, { once: true })
  })
  let id = 0
  function evaluate(expression) {
    return new Promise((resolve, reject) => {
      const requestId = ++id
      const timer = setTimeout(() => reject(Error('Renderer probe timed out')), 6000)
      function receive(event) {
        const body = JSON.parse(event.data)
        if (body.id !== requestId) return
        clearTimeout(timer)
        socket.removeEventListener('message', receive)
        if (body.error || body.result.exceptionDetails) reject(Error(body.result?.result?.description ?? 'Renderer exception'))
        else resolve(body.result.result.value)
      }
      socket.addEventListener('message', receive)
      socket.send(JSON.stringify({ id: requestId, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }))
    })
  }
  let state
  for (let i = 0; i < 40; i++) {
    state = await evaluate('({ title: document.title, text: document.body?.innerText.slice(0, 700), ready: Boolean(window.ade?.projects?.list) })')
    if (state.ready && state.text) break
    await wait(200)
  }
  if (!state?.ready || !state?.text) throw Error('The renderer or preload bridge did not initialize')
  const verified = await evaluate(`(async () => {
    const project = await window.ade.projects.create({
      name: '桌面隔离演练', category: '软件',
      businessProfile: { domain: 'saas_growth', goal: 'traffic', purpose: 'promotion' }
    })
    const task = await window.ade.tasks.create({
      projectId: project.id, title: '桌面隔离文本', taskType: 'general', agentRole: 'coordinator',
      execution: { mode: 'human', executorId: null, inputArtifactIds: [], expectedOutputs: [] }
    })
    const asset = await window.ade.tasks.assembleContentPackage({
      taskId: task.id, type: 'text', body: '本地 Electron 桌面演练', assetIds: []
    })
    const manualReview = await window.ade.tasks.review({ taskId: task.id, decision: 'approve' })
    const manifest = await window.ade.tasks.readContentPackage(asset.id)
    const uncharged = await window.ade.projects.setProductionBudget({ projectId: project.id, dailyUsd: 0, monthlyUsd: 0 })
    const receipt = await window.ade.projects.recordCost({
      projectId: project.id, taskId: task.id, category: 'production', provider: '隔离夹具',
      occurredAt: new Date().toISOString(), source: 'manual', amount: 0, currency: 'USD', evidenceRef: 'DESKTOP-SMOKE'
    })
    return {
      project: project.name, mediaType: manifest.type, reviewStatus: manualReview.task.status,
      reviewReceiptStatus: manualReview.receipt.taskStatus, reviewDecision: manualReview.receipt.decision,
      persistedHash: manifest.contentHash,
      productionBudgetUsd: uncharged.budgetDailyUsd,
      receiptAmountUsd: receipt.amountUsd
    }
  })()`)
  if (verified.reviewStatus !== 'done' || verified.reviewReceiptStatus !== 'done' || verified.reviewDecision !== 'approve' ||
      verified.mediaType !== 'text' || verified.productionBudgetUsd !== 0 ||
      verified.receiptAmountUsd !== 0 || !/^[a-f0-9]{64}$/.test(verified.persistedHash)) {
    throw Error('IPC smoke assertions failed: ' + JSON.stringify(verified))
  }
  await evaluate('setTimeout(() => location.reload(), 0); true')
  for (let i = 0; i < 40; i++) {
    await wait(200)
    try {
      const rendered = await evaluate(`({
        title: document.title,
        projectVisible: document.body?.innerText.includes('桌面隔离演练') === true,
        loading: document.body?.innerText.includes('正在加载项目') === true
      })`)
      if (rendered.projectVisible && !rendered.loading) {
        state = rendered
        break
      }
    } catch {
      // Reload briefly destroys the old JavaScript execution context.
    }
  }
  if (!state.projectVisible) throw Error('The saved project did not appear in the renderer after reload')
  console.log(JSON.stringify({ renderer: state, verified }, null, 2))
} catch (error) {
  console.error(error.message)
  console.error(output)
  process.exitCode = 1
} finally {
  socket?.close()
  if (child.exitCode == null && child.signalCode == null) {
    child.kill()
    for (let i = 0; i < 20 && child.exitCode == null && child.signalCode == null; i++) await wait(100)
  }
  if (child.exitCode == null && child.signalCode == null && child.pid) {
    child.kill('SIGKILL')
    for (let i = 0; i < 10 && child.exitCode == null && child.signalCode == null; i++) await wait(100)
  }
  await rm(profile, { recursive: true, force: true, maxRetries: 4 })
}
