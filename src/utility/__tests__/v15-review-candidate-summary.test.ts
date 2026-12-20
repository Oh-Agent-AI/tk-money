import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { IPC_CHANNELS } from '../../shared/ipc'
import type { AdeStore } from '../db/store'
import {
  getTaskCandidateCheckSummary,
  getTasksCandidateCheckSummary
} from '../db/candidate-check-summary'
import { createUtilityRuntime } from '../index'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

function addAsset(
  store: AdeStore,
  input: {
    projectId: string
    taskId: string
    runId: string
    dir: string
    name: string
    verificationStatus: 'verified' | 'unplayable'
  }
) {
  const filePath = join(input.dir, `${input.name}.md`)
  writeFileSync(filePath, `# ${input.name}\n`, 'utf8')
  return store.createAsset({
    projectId: input.projectId,
    taskId: input.taskId,
    runId: input.runId,
    kind: 'document',
    filePath,
    sha256: `sha-${input.name}`,
    versionNo: store.getNextAssetVersion(input.taskId),
    verificationStatus: input.verificationStatus,
    metadataJson: '{}'
  })
}

describe('第三轮审查：宿主候选检查摘要覆盖完整 Run 交付清单', () => {
  it('A verified、同清单 B unplayable 时摘要失败并阻断签收；同 Run 清单外资产不混入', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-candidate-summary-'))
    tempDirs.push(dir)
    const runtime = createUtilityRuntime({
      dataDir: join(dir, 'data'),
      dbPath: join(dir, 'ade.sqlite'),
      skillsDir: join(dir, 'no-skills')
    })
    const store = runtime.store
    try {
      const project = store.createProject({ name: '候选摘要', category: '软件推广' })
      const task = store.createTask({
        projectId: project.id,
        title: '多输出候选',
        taskType: 'general',
        agentRole: 'research'
      })
      const run = store.createAgentRun({ taskId: task.id, status: 'succeeded' })
      const assetA = addAsset(store, {
        projectId: project.id, taskId: task.id, runId: run.id, dir, name: 'A', verificationStatus: 'verified'
      })
      const assetB = addAsset(store, {
        projectId: project.id, taskId: task.id, runId: run.id, dir, name: 'B', verificationStatus: 'unplayable'
      })
      addAsset(store, {
        projectId: project.id, taskId: task.id, runId: run.id, dir, name: 'outside', verificationStatus: 'unplayable'
      })
      store.updateAgentRun(run.id, { artifactIds: [assetA.id, assetB.id] })
      store.updateTask({ taskId: task.id, targetArtifactId: assetA.id })
      store.db.prepare("UPDATE tasks SET status = 'review' WHERE id = ?").run(task.id)

      const single = getTaskCandidateCheckSummary(store, store.getTask(task.id)!)
      expect(new Set(single.candidateArtifactIds)).toEqual(new Set([assetA.id, assetB.id]))
      expect(single).toMatchObject({
        targetArtifactId: assetA.id,
        candidateRunId: run.id,
        pending: false,
        failed: true,
        verified: false
      })
      expect(getTasksCandidateCheckSummary(store, [task.id, task.id, 'task-missing'])).toEqual([single])
      expect(() => store.reviewTask({
        taskId: task.id,
        decision: 'approve',
        actor: 'user',
        candidateArtifactId: assetA.id
      })).toThrow(assetB.id)
      expect(store.getTask(task.id)!.status).toBe('review')

      const response = await runtime.handleRequest({
        id: 'candidate-summary-1',
        method: IPC_CHANNELS.TASKS_CANDIDATE_CHECK_SUMMARIES,
        params: { taskIds: [task.id, 'task-missing'] }
      })
      expect(response.ok).toBe(true)
      expect(response.result).toEqual([single])
    } finally {
      store.close()
    }
  })
})
