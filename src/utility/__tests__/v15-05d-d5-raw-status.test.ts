import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { IPC_CHANNELS } from '../../shared/ipc'
import { createUtilityRuntime } from '../index'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
})

describe('D5 A1 · 原始状态 IPC 的依赖门禁', () => {
  it('单前置与多前置均不能经 TASKS_UPDATE_STATUS 绕过未完成上游进入 running', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-d5-raw-status-'))
    dirs.push(dir)
    const runtime = createUtilityRuntime({
      dataDir: join(dir, 'data'),
      dbPath: join(dir, 'ade.sqlite'),
      skillsDir: join(dir, 'no-skills')
    })
    const store = runtime.store
    try {
      const project = store.createProject({ name: '原始状态门禁', category: 'SaaS' })
      const a = store.createTask({ projectId: project.id, title: 'A 未完成', agentRole: 'coordinator' })
      const x = store.createTask({ projectId: project.id, title: 'X 未完成', agentRole: 'coordinator' })
      const single = store.createTask({
        projectId: project.id,
        title: '单前置下游',
        agentRole: 'coordinator',
        dependsOnTaskIds: [a.id]
      })
      const multi = store.createTask({
        projectId: project.id,
        title: '多前置下游',
        agentRole: 'coordinator',
        dependsOnTaskIds: [a.id, x.id]
      })

      for (const task of [single, multi]) {
        const response = await runtime.handleRequest({
          id: `raw-${task.id}`,
          method: IPC_CHANNELS.TASKS_UPDATE_STATUS,
          params: { taskId: task.id, status: 'running' }
        })
        expect(response.ok).toBe(false)
        expect(response.error).toContain('等待上游任务')
        expect(store.getTask(task.id)?.status).toBe('todo')
        expect(store.listAgentRuns(task.id)).toHaveLength(0)
        expect(store.listAuditLogs(project.id, 50, task.id).some(
          (log) => log.action === 'task.transition_blocked'
        )).toBe(true)
      }
    } finally {
      store.close()
    }
  })
})
