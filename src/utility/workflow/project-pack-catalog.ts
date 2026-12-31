import type { PackInstallApproval, PackRef, PackSnapshot } from '../../shared/workflow/pack-contract'
import { builtinKitCatalog } from '../kits'
import type { ExecutorCatalog } from './compile'
import { buildKitCatalog, type KitSummary } from './kit-catalog'
import { inspectProjectPack } from './pack-manifest'

export type PackCatalogEntry =
  | {
      readonly status: 'installed'
      readonly snapshot: PackSnapshot
      readonly kits: readonly KitSummary[]
    }
  | {
      readonly status: 'disabled' | 'rejected' | 'quarantined'
      readonly ref: PackRef
      readonly reason: string
    }

function freezeSnapshot(snapshot: PackSnapshot): PackSnapshot {
  Object.freeze(snapshot.ref)
  Object.freeze(snapshot.manifest.kits)
  for (const asset of [...(snapshot.manifest.skills ?? []), ...(snapshot.manifest.schemas ?? []), ...snapshot.files]) {
    Object.freeze(asset)
  }
  for (const tool of snapshot.manifest.tools ?? []) {
    Object.freeze(tool.valueSubject)
    tool.contentFingerprints?.forEach(Object.freeze)
    Object.freeze(tool.contentFingerprints)
    Object.freeze(tool.textArtifacts)
    Object.freeze(tool.argv)
    Object.freeze(tool.artifacts)
    Object.freeze(tool)
  }
  snapshot.manifest.agents?.forEach(Object.freeze)
  Object.freeze(snapshot.manifest.agents)
  Object.freeze(snapshot.manifest.data)
  Object.freeze(snapshot.manifest.tools)
  Object.freeze(snapshot.manifest.skills)
  Object.freeze(snapshot.manifest.schemas)
  Object.freeze(snapshot.manifest)
  Object.freeze(snapshot.files)
  return Object.freeze(snapshot)
}

/**
 * Project-scoped static installation view. The host supplies the registered root for
 * this project and authenticated approvals, including disabled historical versions.
 * Only the catalog's metadata is returned. Production Kit lookup stays builtin-only.
 */
export function buildProjectPackCatalog(input: {
  readonly projectId: string
  readonly projectRoot: string
  readonly approvals: readonly PackInstallApproval[]
  readonly executors?: ExecutorCatalog
}): readonly PackCatalogEntry[] {
  const groups = new Map<string, PackInstallApproval[]>()
  for (const approval of input.approvals) {
    if (approval.projectId !== input.projectId || !approval.approvedBy.trim()) continue
    const key = `${approval.pack.id}@${approval.pack.version}`
    const group = groups.get(key)
    if (group) group.push(approval)
    else groups.set(key, [approval])
  }

  const entries: PackCatalogEntry[] = []
  const builtins = builtinKitCatalog()
  const builtinIds = new Set(builtins.summaries.map(({ id }) => id))
  for (const group of groups.values()) {
    const { pack } = group[0]!
    const ref = Object.freeze({ ...pack })
    if (group.some((approval) => approval.pack.contentHash !== ref.contentHash ||
        approval.pack.manifestHash !== ref.manifestHash)) {
      entries.push({ status: 'quarantined', ref, reason: 'Multiple approved hashes for this Pack version' })
      continue
    }
    // A disabled record takes precedence over duplicates of the same approval.
    if (group.some((approval) => approval.enabled !== true)) {
      entries.push({ status: 'disabled', ref, reason: 'Pack approval is disabled' })
      continue
    }
    try {
      const { snapshot, kits } = inspectProjectPack(input.projectRoot, ref, ref)
      const source = `pack:${ref.id}@${ref.version}`
      const catalog = buildKitCatalog(kits.map((kit) => ({ kit, source })), { executors: input.executors })
      const keys = new Set(catalog.summaries.map(({ id, version }) => `${id}@${version}`))
      if (keys.size !== kits.length || catalog.summaries.some(({ id, version }) =>
          builtinIds.has(id) && (id !== ref.id || builtins.lookup(id, version).status !== 'unknown_version'))) {
        entries.push({ status: 'quarantined', ref, reason: 'Pack claims a builtin or duplicate Kit identity' })
        continue
      }
      const skills = new Set(snapshot.manifest.skills?.map(({ id, version }) => `${id}@${version}`))
      const summaries = catalog.summaries.map((summary): KitSummary => {
        const reasons = [...summary.unavailableReasons]
        const checked = catalog.lookup(summary.id, summary.version)
        if (checked.status === 'ok') {
          checked.kit.steps.forEach((step, index) => {
            if (step.type === 'agent' && step.skills?.some((skill) => !skills.has(skill))) {
              reasons.push({
                code: 'PACK_SKILL_UNAVAILABLE',
                path: `steps.${index}.skills`,
                message: 'Pack Skill references must match an exact version in the approved manifest'
              })
            }
            if (step.type === 'tool') {
              reasons.push({
                code: 'PACK_TOOL_NOT_AUTHORIZED',
                path: `steps.${index}.use`,
                message: 'Pack installation does not authorize tool invocation'
              })
            }
          })
        }
        return {
          ...summary,
          available: false,
          unavailableReasons: [...reasons, {
            code: 'PACK_STATIC_ONLY',
            path: 'id',
            message: 'Pack Kit is available for static inspection only'
          }]
        }
      })
      entries.push({ status: 'installed', snapshot: freezeSnapshot(snapshot), kits: summaries })
    } catch (error) {
      // Filesystem errors may contain private absolute paths.
      const reason = error instanceof Error && !('code' in error) && error.message.startsWith('Pack ')
        ? error.message
        : 'Pack file or contract could not be validated'
      entries.push({ status: 'rejected', ref, reason })
    }
  }

  const kitOwners = new Map<string, number>()
  for (const entry of entries) {
    if (entry.status !== 'installed') continue
    for (const kit of entry.kits) {
      const key = `${kit.id}@${kit.version}`
      kitOwners.set(key, (kitOwners.get(key) ?? 0) + 1)
    }
  }
  return entries.map((entry) => {
    if (entry.status !== 'installed' ||
        !entry.kits.some((kit) => (kitOwners.get(`${kit.id}@${kit.version}`) ?? 0) > 1)) return entry
    return { status: 'quarantined', ref: entry.snapshot.ref, reason: 'Multiple Packs claim the same Kit version' }
  })
}
