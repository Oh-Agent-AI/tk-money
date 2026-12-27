import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { loadAgentInteractionLock, verifyLockFileIntegrity } from '../../agent-interaction/process-manager'

/** No checkout discovery. An explicit invalid override must fail instead of testing another file. */
export function resolveLockedSidecarEntry(): string | null {
  const lock = loadAgentInteractionLock()
  const override = process.env.TK_MONEY_AGENT_INTERACTION_TS_ENTRY
  const entry = override || join(process.cwd(), 'resources', 'agent-interaction', lock.entryFile)
  if (!override && !existsSync(entry)) return null
  verifyLockFileIntegrity(entry, lock.artifacts[lock.entryFile]!)
  return entry
}
