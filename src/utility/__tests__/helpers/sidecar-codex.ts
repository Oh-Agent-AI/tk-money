import { nativeCodexFixture } from './native-codex-fixture'
import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { AgentInteractionRuntimeHost } from '../../agent-interaction/runtime-host'
import { resolveLockedSidecarEntry } from './locked-sidecar'

// Exercise the actual pinned adapter. Only the native server on the far side is a fixture.
export async function sidecarCodex(workDir: string, script: string) {
  const entryPath = resolveLockedSidecarEntry()
  if (!entryPath) throw new Error('Stage the pinned AIE bundle before running Codex integration tests')
  const source = readFileSync(script, 'utf8')
  if (!source.startsWith('#!')) writeFileSync(script, '#!/usr/bin/env node\n' + source)
  chmodSync(script, 0o755)
  const host = new AgentInteractionRuntimeHost({
    processManagerOptions: {
      entryPath, enforceHashForEntryPath: true, allowEnvOverride: false,
      codexExecutable: nativeCodexFixture(script), extraEnv: { CODEX_HOME: join(workDir, 'codex-home') }
    }
  })
  try {
    const driver = await host.createDriver({
      hostSessionId: randomUUID(), generation: 'g1', workDir, runtimeId: 'cli_codex'
    })
    await driver.start()
    return {
      get stopState() { return driver.lastStopReceiptState },
      prompt: driver.prompt.bind(driver),
      async dispose() {
        try { await driver.closeSession() } finally { await host.stop() }
      }
    }
  } catch (err) {
    await host.stop()
    throw err
  }
}
