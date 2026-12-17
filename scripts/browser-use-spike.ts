/**
 * Real Electron/WebContentsView spike for the TK-Money Browser Use slice.
 * Built by scripts/run-browser-use-spike.mjs and executed with electron.exe.
 */
import { app, BrowserWindow } from 'electron'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserHarness, BrowserHarnessError } from '../src/main/browser/browser-harness'
import {
  RESEARCH_BROWSER_CAPABILITIES,
  type BrowserGrant
} from '../src/shared/browser-harness'

app.commandLine.appendSwitch('disable-gpu')

type AnyHarness = BrowserHarness & {
  sessions: Map<string, { view: { webContents: Electron.WebContents } }>
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`SPIKE_ASSERT: ${message}`)
}

function waitForExit(ms: number): void {
  setTimeout(() => {
    console.error('SPIKE_TIMEOUT')
    app.exit(2)
  }, ms).unref()
}

const PAGE = `<!doctype html>
<html><head><title>TK Browser Use Spike</title></head>
<body>
  <h1>Controlled browser test page</h1>
  <label>Search query <input id="q" aria-label="Search query"></label>
  <button id="go" onclick="events.push('click'); document.getElementById('result').textContent='clicked:'+document.getElementById('q').value">Run action</button>
  <button id="dup1" onclick="document.getElementById('result').textContent='first'">Duplicate action</button>
  <button id="dup2" onclick="document.getElementById('result').textContent='second'">Duplicate action</button>
  <button id="hidden" style="display:none">Hidden action</button>
  <iframe title="Third party frame" src="/frame" width="300" height="80"></iframe>
  <a id="next" href="/next">Go to next page</a>
  <p id="result">idle</p>
  <script>window.events = []</script>
</body></html>`

const FRAME_PAGE = `<!doctype html><html><body>
  <button id="frame-button">Frame-only action</button>
</body></html>`

const NEXT_PAGE = `<!doctype html><html><head><title>Next page</title></head><body>
  <h1>Arrived on next page</h1>
</body></html>`

async function main(): Promise<void> {
  waitForExit(30_000)
  const server = createServer((req, res) => {
    res.statusCode = 200
    res.setHeader('content-type', 'text/html; charset=utf-8')
    if (req.url === '/frame') res.end(FRAME_PAGE)
    else if (req.url === '/next') res.end(NEXT_PAGE)
    else res.end(PAGE)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert(address && typeof address === 'object', 'test server has a TCP address')
  const origin = `http://127.0.0.1:${address.port}`
  const dataDir = mkdtempSync(join(tmpdir(), 'tk-browser-use-spike-'))
  const harness = new BrowserHarness({
    dataDir,
    allowPrivateOrigins: true,
    createSemanticHostWindow: () => new BrowserWindow({
      show: false,
      opacity: 0,
      width: 1280,
      height: 900,
      skipTaskbar: true,
      focusable: false,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false
      }
    })
  }) as AnyHarness
  const startedAt = new Date().toISOString()
  const report: Record<string, unknown> = {
    startedAt,
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node
  }
  let grant: BrowserGrant | null = null
  try {
    const window = new BrowserWindow({ show: false, width: 900, height: 700 })
    void window

    grant = harness.createResearchGrant({
      projectId: 'spike-project',
      taskId: 'spike-task',
      runId: 'spike-run',
      allowedOrigins: [origin],
      allowedCapabilities: [...RESEARCH_BROWSER_CAPABILITIES, 'click', 'fill', 'wait'],
      ttlMs: 5 * 60_000
    })
    const lease = await harness.open(grant.id)
    const session = harness.sessions.get(grant.sessionId)
    assert(session, 'harness created its WebContentsView')
    const wc = session.view.webContents

    let nav = await harness.navigate(lease.leaseId, `${origin}/page`)
    if (nav.status === 'failed') {
      // A local TCP server may race the first renderer request under a loaded
      // Windows test host. Record and retry the initial navigation once only;
      // every browser action below still executes exactly once.
      report.initialNavigationRetry = nav.errorCode ?? 'failed'
      nav = await harness.navigate(lease.leaseId, `${origin}/page`)
    }
    assert(nav.status === 'loaded', `navigation loaded, got ${nav.status}/${nav.errorCode ?? ''}`)
    const first = await harness.snapshot(lease.leaseId)
    report.firstSnapshot = {
      pageRevision: first.pageRevision,
      textLength: first.text.length,
      semantic: first.semantic
        ? {
            elementCount: first.semantic.elements.length,
            elements: first.semantic.elements.map(({ role, name }) => ({ role, name })),
            iframesOmitted: first.semantic.iframesOmitted,
            truncated: first.semantic.truncated,
            ariaTreePreview: first.semantic.ariaTree.slice(0, 800)
          }
        : null,
      semanticError: first.semanticError ?? null
    }
    assert(first.semantic, `semantic snapshot was produced (${first.semanticError ?? 'missing'})`)
    assert(first.semantic.elements.length >= 2, 'semantic snapshot issued at least two refs')
    assert(first.semantic.iframesOmitted === 1, 'root-only snapshot discloses the omitted iframe')
    assert(first.semantic.truncated, 'omitted iframe content marks the semantic result truncated')
    assert(!first.semantic.elements.some((item) => item.name.includes('Frame-only')),
      'iframe content is not silently included in the root semantic snapshot')
    assert(!first.semantic.elements.some((item) => item.role === 'iframe'),
      'iframe wrapper is disclosed in the tree but gets no actionable ref')
    assert(!first.semantic.elements.some((item) => item.name === 'Hidden action'),
      'display-none element is excluded from semantic elements')
    const search = first.semantic.elements.find((item) => item.role === 'textbox')
    const button = first.semantic.elements.find((item) => item.role === 'button')
    assert(search, 'textbox ref exists')
    assert(button, 'button ref exists')

    const filled = await harness.fill(lease.leaseId, search.ref, 'verified-value', first.pageRevision)
    assert(filled.status === 'applied', `fill applied, got ${filled.status}/${filled.errorCode ?? ''}`)
    assert(!JSON.stringify(filled).includes('verified-value'), 'fill receipt omits the input value')
    const valueAfterFill = await wc.executeJavaScript('document.getElementById("q").value')
    assert(valueAfterFill === 'verified-value', `fill changed the input, got ${String(valueAfterFill)}`)

    let staleRejected: string | null = null
    try {
      await harness.fill(lease.leaseId, search.ref, 'stale', first.pageRevision)
    } catch (error) {
      staleRejected = error instanceof BrowserHarnessError ? error.code : String(error)
    }
    assert(staleRejected === 'BROWSER_STALE_REVISION' || staleRejected === 'BROWSER_STALE_REF',
      `old revision/ref rejected, got ${staleRejected}`)

    const second = await harness.snapshot(lease.leaseId)
    assert(second.semantic, `second semantic snapshot was produced (${second.semanticError ?? 'missing'})`)
    const layout = await wc.executeJavaScript(
      '(() => { const r=document.getElementById("go").getBoundingClientRect(); return { innerWidth, innerHeight, visibility: document.visibilityState, rect: [r.x,r.y,r.width,r.height] }; })()'
    ) as { innerWidth: number; innerHeight: number; visibility: string }
    assert(layout.innerWidth > 0 && layout.innerHeight > 0,
      `semantic snapshot gets a non-zero viewport: ${JSON.stringify(layout)}`)
    const buttonAfter = second.semantic.elements.find((item) => item.role === 'button')
    assert(buttonAfter, 'button ref exists after re-observation')
    const clicked = await harness.click(lease.leaseId, buttonAfter.ref, second.pageRevision)
    assert(clicked.status === 'applied', `click applied, got ${clicked.status}/${clicked.errorCode ?? ''}`)
    const visibleLayout = await wc.executeJavaScript(
      '(() => ({ innerWidth, innerHeight, visibility: document.visibilityState }))()'
    ) as { innerWidth: number; innerHeight: number; visibility: string }
    assert(visibleLayout.visibility === 'visible', `click host has a visible compositor: ${JSON.stringify(visibleLayout)}`)
    report.layout = { ...layout, ...visibleLayout }
    const resultText = await wc.executeJavaScript('document.getElementById("result").textContent')
    assert(resultText === 'clicked:verified-value', `click ran the page handler, got ${String(resultText)}`)
    assert(clicked.afterRevision !== clicked.beforeRevision, 'applied action advances the host page epoch')

    let refReuseRejected: string | null = null
    try {
      await harness.click(lease.leaseId, buttonAfter.ref, clicked.afterRevision!)
    } catch (error) {
      refReuseRejected = error instanceof BrowserHarnessError ? error.code : String(error)
    }
    assert(
      refReuseRejected === 'BROWSER_STALE_REF' ||
      refReuseRejected === 'BROWSER_REF_USED' ||
      refReuseRejected === 'BROWSER_SEMANTIC_SNAPSHOT_REQUIRED',
      `consumed ref rejected, got ${refReuseRejected}`)

    const third = await harness.snapshot(lease.leaseId)
    assert(third.semantic, 'third semantic snapshot exists')
    const resultElement = third.semantic.elements.find((item) => item.role === 'paragraph' || item.name.includes('clicked'))
    if (resultElement) {
      const waited = await harness.wait(lease.leaseId, resultElement.ref, 'visible', 1_000, third.pageRevision)
      assert(waited.status === 'applied', `visible wait applied, got ${waited.status}/${waited.errorCode ?? ''}`)
    }

    const fourth = await harness.snapshot(lease.leaseId)
    assert(fourth.semantic, 'fourth semantic snapshot exists')
    const duplicates = fourth.semantic.elements.filter((item) => item.role === 'button' && item.name === 'Duplicate action')
    assert(duplicates.length === 2, `both visible duplicate buttons get distinct refs, got ${duplicates.length}`)
    assert(duplicates[0].ref !== duplicates[1].ref, 'duplicate accessible names do not share a ref')
    const firstDuplicate = await harness.click(lease.leaseId, duplicates[0].ref, fourth.pageRevision)
    assert(firstDuplicate.status === 'applied', `first duplicate click applied, got ${firstDuplicate.status}/${firstDuplicate.errorCode ?? ''}`)
    assert(await wc.executeJavaScript('document.getElementById("result").textContent') === 'first', 'first duplicate targets the first button')

    const fifth = await harness.snapshot(lease.leaseId)
    assert(fifth.semantic, 'fifth semantic snapshot exists')
    const duplicatesAgain = fifth.semantic.elements.filter((item) => item.role === 'button' && item.name === 'Duplicate action')
    assert(duplicatesAgain.length === 2, 'duplicate refs are re-issued after re-observation')
    const secondDuplicate = await harness.click(lease.leaseId, duplicatesAgain[1].ref, fifth.pageRevision)
    assert(secondDuplicate.status === 'applied', `second duplicate click applied, got ${secondDuplicate.status}/${secondDuplicate.errorCode ?? ''}`)
    assert(await wc.executeJavaScript('document.getElementById("result").textContent') === 'second', 'second duplicate targets the second button')

    const sixth = await harness.snapshot(lease.leaseId)
    assert(sixth.semantic, 'sixth semantic snapshot exists')
    const nextLink = sixth.semantic.elements.find((item) => item.role === 'link' && item.name.includes('Go to next page'))
    assert(nextLink, 'navigation link has a semantic ref')
    const navigated = await harness.click(lease.leaseId, nextLink.ref, sixth.pageRevision)
    assert(navigated.status === 'applied', `navigation click applied, got ${navigated.status}/${navigated.errorCode ?? ''}`)
    assert(navigated.afterUrl === `${origin}/next`, `click-triggered navigation landed on next page, got ${navigated.afterUrl}`)
    const seventh = await harness.snapshot(lease.leaseId)
    assert(seventh.semantic?.url === `${origin}/next`, 'post-navigation snapshot is bound to the new page')
    assert(seventh.semantic.ariaTree.includes('Arrived on next page'), 'post-navigation semantic tree reflects the new document')
    assert(seventh.semantic.iframesOmitted === 0, 'next page has no omitted iframe')

    const evidenceDir = join(dataDir, 'browser-evidence', grant.sessionId, 'actions')
    report.actions = {
      fill: filled.status,
      click: clicked.status,
      staleRejected,
      refReuseRejected,
      duplicateRefs: duplicates.length,
      clickNavigation: navigated.afterUrl,
      receiptPersisted: readFileSync(join(evidenceDir, `${clicked.operationId}.json`), 'utf8').includes(clicked.operationId)
    }
    assert(report.actions && (report.actions as { receiptPersisted: boolean }).receiptPersisted, 'action receipt persisted')

    const readOnly = harness.createResearchGrant({
      projectId: 'spike-project',
      taskId: 'spike-task-ro',
      runId: 'spike-run-ro',
      allowedOrigins: [origin],
      allowedCapabilities: [...RESEARCH_BROWSER_CAPABILITIES],
      ttlMs: 5 * 60_000
    })
    const roLease = await harness.open(readOnly.id)
    await harness.navigate(roLease.leaseId, `${origin}/page`)
    const roSnap = await harness.snapshot(roLease.leaseId)
    assert(roSnap.semantic && roSnap.semantic.elements.length > 0, 'read-only grant can still observe semantically')
    let denied = ''
    try {
      await harness.click(roLease.leaseId, roSnap.semantic.elements[0].ref, roSnap.pageRevision)
    } catch (error) {
      denied = error instanceof BrowserHarnessError ? error.code : String(error)
    }
    assert(denied === 'BROWSER_CAPABILITY_DENIED', `read-only grant cannot click, got ${denied}`)
    report.readOnly = { semanticObservation: true, clickDenied: denied }

    const targetLease = harness.getLease(lease.leaseId)
    assert(targetLease, 'main lease still exists')
    await harness.close(lease.leaseId)
    report.cleanup = { release: !wc.debugger.isAttached() }
    assert(!wc.debugger.isAttached(), 'debugger detached after close')
    report.ok = true
    console.log(`SPIKE_RESULT ${JSON.stringify(report)}`)
  } finally {
    harness.dispose()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    rmSync(dataDir, { recursive: true, force: true })
    app.exit(report.ok === true ? 0 : 1)
  }
}

app.whenReady().then(main).catch((error) => {
  console.error('SPIKE_FAILED', error instanceof Error ? error.stack ?? error.message : String(error))
  app.exit(1)
})
