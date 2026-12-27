// Download only the pinned release. Updating the reviewed lock is a separate operation.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadAgentInteractionLock, stageAgentInteraction } from './stage-agent-interaction.mjs'

const lock = loadAgentInteractionLock()
const repo = 'Oh-Agent-AI/agent-interaction-engine'
if (lock.repository !== 'https://github.com/' + repo || !/^\d+\.\d+\.\d+$/.test(lock.version)) {
  throw new Error('Unexpected release repository or version')
}
const fromDir = mkdtempSync(join(tmpdir(), 'aie-release-'))
try {
  execFileSync('gh', [
    'release', 'download', 'v' + lock.version, '--repo', repo, '--dir', fromDir,
    ...Object.keys(lock.artifacts).flatMap(name => ['--pattern', name])
  ], { stdio: 'inherit' })
  console.log(stageAgentInteraction({ fromDir, lock }))
} finally {
  rmSync(fromDir, { recursive: true, force: true })
}
