/**
 * V1.5 管家任务级运行控制 §3 F 类用例：真实链路（createManagerTurnRunner + 注入 CLI 序列）。
 *
 * - F1 管家提交 reassign_task（待办任务，开关打开）→ 回执 applied → 落库的消息如实转述。
 * - F2 管家提交 cancel_task（开关关着）→ approval_required → 落库的消息是引导，不是「已取消」。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { RuntimeBinding } from '../../shared/contracts'
import { genericDocumentExecution } from '../../shared/execution'
import type { ManagerTurn } from '../../shared/manager-contracts'
import type { runStructuredCli } from '../runtime/cli-runner'
import type { ManagerActionReceipt } from '../../shared/manager-contracts'
import { createManagerTurnRunner } from '../bot/manager-runtime'
import { managerTaskStateVersion } from '../bot/manager-versions'
import { getManagerSettings, updateManagerSettings } from '../db/manager-policy'
import { assignTeamMemberTask } from '../db/team-member-lifecycle'
import { AdeStore } from '../db/store'
import { allowFreeManagerRuntime } from './manager-cost-test-support'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 50 })
  }
})

function currentTempDir(): string {
  return dirs[dirs.length - 1]!
}

const BINDING: RuntimeBinding = {
  agentRole: 'coordinator',
  runtimeId: 'cli_codex',
  modelOverride: null,
  mediaRuntimeId: null,
  enableAiMediaGen: false,
  scope: 'project',
  updatedAt: new Date().toISOString()
}

function runnerCliSequence(turns: ManagerTurn[]): typeof runStructuredCli {
  let index = 0
  return (async () => {
    const turn = turns[Math.min(index, turns.length - 1)]
    index += 1
    return { data: turn, modelUsed: 'test-model' }
  }) as unknown as typeof runStructuredCli
}

describe('F 真实链路（V1.5 任务控制 §3.F）', () => {
  it('F1 管家提交 reassign_task（开关打开）：回执 applied，落库的消息如实转述改派事实', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v15-task-control-turn-'))
    dirs.push(dir)
    const store = new AdeStore(join(dir, 'ade.sqlite'))
    try {
      const projectId = store
        .createProject({ name: '改派链路项目', category: 'SaaS', budgetDailyUsd: 50, budgetMonthlyUsd: 1500 })
        .id
      allowFreeManagerRuntime(store, projectId, 'cli_codex')
      store.setRuntimeBinding({ agentRole: 'research', runtimeId: 'cli_codex', projectId })
      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
      // 开关保持产品默认（打开）；两个成员
      expect(getManagerSettings(store, projectId).policy.autoReassignTasks).toBe(true)
      const now = new Date().toISOString()
      for (const [id, name] of [
        ['tmm-f1-a', '成员甲'],
        ['tmm-f1-b', '成员乙']
      ] as const) {
        store.db
          .prepare(
            `INSERT INTO team_members (id, project_id, kind, display_name, role, runtime_binding_ref, status, created_at, updated_at)
             VALUES (?, ?, 'agent', ?, 'research', 'cli_codex', 'active', ?, ?)`
          )
          .run(id, projectId, name, now, now)
      }
      const task = store.createTask({
        projectId,
        taskType: 'general',
        title: '要改派的任务',
        description: '',
        agentRole: 'research',
        execution: genericDocumentExecution()
      })
      assignTeamMemberTask(store, { projectId, taskId: task.id, memberId: 'tmm-f1-a', actor: 'user' })
      const version = managerTaskStateVersion(store.getTask(task.id)!)

      const runner = createManagerTurnRunner({
        store,
        dataDir: dir,
        cliRunnerOverride: runnerCliSequence([
          {
            reply: null,
            actions: [
              {
                actionId: 'reassign-f1',
                targetRef: task.id,
                expectedVersion: version,
                reason: '成员甲负载过高',
                action: {
                  kind: 'reassign_task',
                  payload: { taskId: task.id, toMemberId: 'tmm-f1-b', reason: '成员甲负载过高' }
                }
              }
            ]
          },
          // 第二次调用拿到 applied 回执后给出如实结论
          { reply: '已把「要改派的任务」改派给成员乙；任务还在待办，需要立即开始时再派发。' }
        ])
      })
      const { message, result } = await runner.run({
        projectId,
        text: '把那个任务改派给成员乙',
        binding: BINDING
      })
      const receipt: ManagerActionReceipt | undefined = result.receipts.find(
        (item) => item.actionId === 'reassign-f1'
      )
      expect(receipt?.status).toBe('applied')
      expect((receipt?.data as { kind?: string; stop?: string } | undefined)?.kind).toBe('task_reassign')
      expect((receipt?.data as { stop?: string } | undefined)?.stop).toBe('no_active_run')
      // 副作用真实落库
      const updated = store.getTask(task.id)!
      expect(updated.assigneeMemberId).toBe('tmm-f1-b')
      expect(updated.assignee).toBe('成员乙')
      expect(updated.status).toBe('todo')
      // 落库的消息如实转述（没有宣称已开始、没有编造别的成员）
      expect(message.text).toContain('成员乙')
      expect(message.text).toContain('待办')
      expect(message.text).not.toContain('成员甲已开始')
    } finally {
      store.close()
    }
  })

  it('F2 管家提交 cancel_task（开关关着）：approval_required，落库的消息是引导而不是「已取消」', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v15-task-control-turn-'))
    dirs.push(dir)
    const store = new AdeStore(join(dir, 'ade.sqlite'))
    try {
      const projectId = store
        .createProject({ name: '取消链路项目', category: 'SaaS', budgetDailyUsd: 50, budgetMonthlyUsd: 1500 })
        .id
      allowFreeManagerRuntime(store, projectId, 'cli_codex')
      store.setRuntimeBinding({ agentRole: 'research', runtimeId: 'cli_codex', projectId })
      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId })
      updateManagerSettings(store, projectId, { policy: { autoCancelTasks: false } })
      const task = store.createTask({
        projectId,
        taskType: 'general',
        title: '不许取消的任务',
        description: '',
        agentRole: 'research',
        execution: genericDocumentExecution()
      })
      const version = managerTaskStateVersion(store.getTask(task.id)!)

      const runner = createManagerTurnRunner({
        store,
        dataDir: dir,
        cliRunnerOverride: runnerCliSequence([
          {
            reply: null,
            actions: [
              {
                actionId: 'cancel-f2',
                targetRef: task.id,
                expectedVersion: version,
                reason: '试试取消',
                action: { kind: 'cancel_task', payload: { taskId: task.id, reason: '试试取消' } }
              }
            ]
          },
          // 第二次调用：按 approval_required 回执给引导，不宣称已取消
          {
            reply: '现在还不能替你取消任务：设置里「允许 Manager 取消任务」是关闭的。可以在任务卡上手动取消，或打开设置后再让我提交一次。'
          }
        ])
      })
      const { message, result } = await runner.run({
        projectId,
        text: '把这个任务取消掉',
        binding: BINDING
      })
      const receipt = result.receipts.find((item) => item.actionId === 'cancel-f2')
      expect(receipt?.status).toBe('approval_required')
      expect(receipt?.reason).toContain('autoCancelTasks 关闭')
      // 零变更
      expect(store.getTask(task.id)?.status).toBe('todo')
      // 落库的消息是引导，不是「已取消」
      expect(message.text).toContain('允许 Manager 取消任务')
      expect(message.text).not.toContain('已取消')
    } finally {
      store.close()
    }
  })
})
