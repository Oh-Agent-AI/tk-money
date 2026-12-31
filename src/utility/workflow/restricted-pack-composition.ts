import { realpathSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import type { ArtifactRef } from '../../shared/workflow/kit-contract'
import type { PackInstallApproval } from '../../shared/workflow/pack-contract'
import { RESTRICTED_TEXT_RUNTIME, RestrictedTextSessions, type ApprovedTextRoute } from '../agent-session/restricted-text'
import type { AdeStore } from '../db/store'
import type { WorkflowHostDeps } from '../executor/workflow-host'
import type { AuthorityGrantEntries } from './authority'
import { digestOf } from './canonical'
import { PackExecutionError, type ProvenPackSandbox } from './pack-execution'
import { readBoundedRegularFile } from './pack-manifest'

export interface RestrictedPackProjectApproval {
  readonly installs: readonly (PackInstallApproval & { readonly revision: number })[]
  readonly taskIds: readonly string[]
  readonly routes: readonly ApprovedTextRoute[]
  readonly sourceArtifacts: readonly ArtifactRef[]
  readonly authority: AuthorityGrantEntries
}

export interface RestrictedPackHostConfig {
  /** A trusted operator integration supplies authenticated, live approvals. Never exposed to IPC or agents. */
  readonly projectApproval: (projectId: string) => RestrictedPackProjectApproval | undefined
  readonly sandboxFor: (projectId: string) => ProvenPackSandbox | undefined
}

export function composeRestrictedPacks(store: AdeStore, dataDir: string, config: RestrictedPackHostConfig):
  Pick<WorkflowHostDeps, 'packExecutionFor' | 'restrictedText' | 'packAuthorityFor'> {
  const restrictedText = new RestrictedTextSessions(store, (id) => config.projectApproval(id)?.routes ?? [])
  return {
    restrictedText,
    packAuthorityFor: (id) => config.projectApproval(id)?.authority ?? { executors: [], capabilities: [] },
    packExecutionFor(projectId) {
      const project = store.getProject(projectId)
      if (!project) return undefined
      const sandbox = config.sandboxFor(projectId)
      return {
        projectId, projectRoot: project.projectDir, sandbox,
        approvals: () => config.projectApproval(projectId)?.installs ?? [],
        confirmationFor(ref, kit, taskId) {
          const policy = config.projectApproval(projectId)
          const task = taskId ? store.getTask(taskId) : null
          const projectNow = store.getProject(projectId)
          if (!policy || !task || task.projectId !== projectId || !policy.taskIds.includes(task.id) ||
              !['todo', 'running'].includes(task.status) || projectNow?.status !== 'active' ||
              projectNow.projectDir !== project.projectDir) throw new PackExecutionError('PACK_TASK_NOT_APPROVED')
          const installs = policy.installs.filter((approval) => approval.projectId === projectId &&
            digestOf(approval.pack) === digestOf(ref))
          const install = installs[0]
          if (installs.length !== 1 || !install?.enabled || !Number.isSafeInteger(install.revision) || install.revision < 1) {
            throw new PackExecutionError('PACK_APPROVAL_INVALID')
          }
          const routes = kit.steps.flatMap((step) => {
            if (step.type === 'tool') {
              if (!sandbox || config.sandboxFor(projectId) !== sandbox) throw new PackExecutionError('PACK_SANDBOX_UNAVAILABLE')
              if (!policy.authority.executors.includes(step.use) || !policy.authority.capabilities.includes('tool.run.isolated')) {
                throw new PackExecutionError('PACK_TOOL_NOT_AUTHORIZED')
              }
            }
            if (step.type !== 'agent') return []
            if (step.requires?.some((capability) => !policy.authority.capabilities.includes(capability) ||
                capability !== 'agent_session_execution')) throw new PackExecutionError('PACK_AGENT_CAPABILITY_UNAVAILABLE')
            if (step.runtime !== undefined && step.runtime !== RESTRICTED_TEXT_RUNTIME) {
              throw new PackExecutionError('PACK_TEXT_RUNTIME_MISMATCH')
            }
            if (step.reviewerRole && step.reviewerRole === task.agentRole) throw new PackExecutionError('PACK_REVIEWER_BINDING_REQUIRED')
            return [restrictedText.resolve(projectId, step.reviewerRole ?? task.agentRole).hash]
          })
          return digestOf({
            install, taskId, routes, sources: policy.sourceArtifacts.map((source) => digestOf(source)).sort()
          })
        },
        readRegisteredArtifact(ref, maxBytes) {
          const permitted = config.projectApproval(projectId)?.sourceArtifacts.some((approved) => digestOf(approved) === digestOf(ref))
          const asset = permitted && store.getAsset(ref.artifactId)
          const run = asset && asset.runId && store.getAgentRun(asset.runId)
          const task = asset && asset.taskId && store.getTask(asset.taskId)
          if (!asset || asset.projectId !== projectId || ref.projectId !== projectId ||
              asset.versionNo !== ref.version || asset.sha256 !== ref.sha256 || asset.verificationStatus !== 'verified' ||
              !task || task.projectId !== projectId || task.status !== 'done' ||
              !run || run.projectId !== projectId || run.taskId !== task.id || run.status !== 'succeeded' ||
              !run.artifactIds.includes(asset.id)) throw new PackExecutionError('PACK_ARTIFACT_INVALID')
          // Capture artifacts live in the host-owned runs store. The selected path comes only from the asset row.
          const root = realpathSync.native(dataDir)
          const runRoot = join(root, 'runs', run.id)
          const file = relative(runRoot, asset.filePath)
          if (!file || isAbsolute(file) || file === '..' || file.startsWith(`..${sep}`) || !isAbsolute(asset.filePath)) {
            throw new PackExecutionError('PACK_ARTIFACT_INVALID')
          }
          return readBoundedRegularFile(root, ['runs', run.id, ...file.split(sep)], maxBytes)
        }
      }
    }
  }
}
