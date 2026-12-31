import { realpathSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import type { PackCandidateStatus, PackIdentity } from '../../shared/workflow/pack-contract'
import type { AdeStore } from '../db/store'
import { inspectProjectPack, packIdentitySchema } from './pack-manifest'

export const packCandidateSelection = packIdentitySchema.strict()
export const projectPackCandidateRequest = packCandidateSelection.extend({
  projectId: z.string().min(1).max(128)
})

export function readPackCandidateStatus(
  store: AdeStore,
  projectId: string,
  selection: PackIdentity
): PackCandidateStatus {
  try {
    const root = store.getProject(projectId)?.projectDir
    // A directory alias could point at another registered project's files.
    if (root && isAbsolute(root) && !root.startsWith('\\\\') && !root.startsWith('//') &&
        realpathSync.native(root) === root) {
      const { snapshot } = inspectProjectPack(root, selection)
      if (realpathSync.native(root) === root) {
        return {
          status: 'needs_you',
          candidate: snapshot.ref,
          reasons: ['PACK_OPERATOR_AUTHORIZATION_REQUIRED', 'PACK_WORKER_UNAVAILABLE']
        }
      }
    }
  } catch {
    // Filesystem and validation errors can contain private paths or Pack text.
  }
  return { status: 'needs_you', candidate: null, reasons: ['PACK_CANDIDATE_UNVERIFIED'] }
}
