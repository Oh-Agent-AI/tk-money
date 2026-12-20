/**
 * 05D D3 · D3-4：两条验收入口的候选核对（05D 规格 §5 第 5 条）＋ MW10 / MW11。
 *
 * 只扩展 workflowAcceptanceRejectionReason 这一个入口（直接完成与人工验收都经它）：
 * 无在途运行、最新登记运行成功、候选属于最新修订（按运行交付表绑定，不是按版本号挑最大的）、
 * 冻结 itemId 集合完全一致（数量相同而 itemId 被换过也拦）、摘要与必需资产仍可读。
 * 旧审批不接受新产物；工作流任务仍必须人工验收；普通任务行为不变。
 * 全程零 Agent 调用（这一层没有驱动）。
 */
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Task } from '../../shared/contracts'
import { parseProposedExecution } from '../../shared/execution'
import { canonicalJson, digestOf } from '../workflow/canonical'
import {
  listWorkflowItemOutputs,
  persistWorkflowItemOutputs,
  registerWorkflowRun,
  updateWorkflowItemState
} from '../db/workflow-runs'
import { AdeStore } from '../db/store'
import { workflowAcceptanceRejectionReason } from '../db/task-lifecycle'
import { registerWorkflowDeliverables, workflowOutputsDir } from '../executor/workflow-deliverables'

const tempDirs: string[] = []

beforeEach(() => {
  tempDirs.push(mkdtempSync(join(tmpdir(), 'tk-05d-d3-acceptance-')))
})

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

const LITERAL = '材料 A 第 1 页：样本组共 20 人。'
const REPORT = '简报：「样本组共 20 人」，出处见材料 A 第 1 页。'

function workflowExecution() {
  const parsed = parseProposedExecution({
    mode: 'builtin',
    executorId: 'workflow_kit',
    inputArtifactIds: [],
    expectedOutputs: [{ key: 'report', kind: 'text', required: true, acceptanceCriteria: [] }],
    workflow: {
      method: { source: 'kit', kitId: 'research-report', version: '1.0.0' },
      bindings: { source: { from: 'literal', value: LITERAL } },
      selectionReason: '测试：复用固定 Kit'
    }
  }, { skillIds: [] })
  if ('error' in parsed) throw new Error(parsed.error)
  return parsed.execution
}

const FIXTURE_KIT = {
  id: 'research-report',
  version: '1.0.0',
  inputs: { source: 'string' },
  steps: [
    {
      id: 'extract', type: 'agent', goal: '提取事实并保留出处。', requires: ['agent_session_execution'],
      in: { material: '$input.source' }, out: { facts: 'string' }
    },
    {
      id: 'compose', type: 'agent', goal: '形成简报并逐条标出处。', requires: ['agent_session_execution'],
      in: { facts: 'extract.facts' }, out: { report: 'string' }
    }
  ],
  outputs: { report: 'compose.report' },
  acceptance: { required: ['report'], mustPass: [] }
}

interface Scene {
  readonly store: AdeStore
  readonly dataDir: string
  readonly task: Task
  /** 登记一次运行（可选指定登记时间与条目清单），条目标记完成，返回 runId 与 itemId。 */
  readonly addRun: (options?: { now?: string; itemIds?: readonly string[]; tag?: string }) => { runId: string; itemIds: readonly string[] }
  /** 给运行补落库输出（默认一份 report）。 */
  readonly addOutputs: (runId: string, itemId: string, report?: string) => void
  /** 从落库输出登记真实交付。 */
  readonly register: (runId: string) => ReturnType<typeof registerWorkflowDeliverables>
}

function scene(taskType: 'general' | 'content' | 'research' = 'general'): Scene {
  const dir = tempDirs[tempDirs.length - 1]!
  const dataDir = join(dir, 'host-data')
  const store = new AdeStore(':memory:')
  const project = store.createProject({ name: 'D3 验收', category: 'SaaS' })
  const task = store.createTask({
    projectId: project.id,
    title: '验收闸门任务',
    taskType,
    agentRole: 'research',
    execution: workflowExecution()
  })
  let sequence = 0
  return {
    store,
    dataDir,
    task,
    addRun: (options = {}) => {
      sequence += 1
      const tag = options.tag ?? `run-${sequence}`
      const itemIds = options.itemIds ?? [`item-${tag}-aaaaaaaaaaaaaaaa`]
      const runId = `${project.id}:research-report:${task.id}:${tag}`
      const registered = registerWorkflowRun(store, {
        id: runId,
        ...(options.now ? { now: options.now } : {}),
        projectId: project.id,
        taskId: task.id,
        requestId: `${runId}:req`,
        requestDigest: `digest-${runId}`,
        kitId: 'research-report',
        kitVersion: '1.0.0',
        planHash: 'd3-acceptance-plan',
        revision: sequence,
        leaseOwner: 'd3-test',
        kit: FIXTURE_KIT as never,
        items: itemIds.map((itemId) => ({ itemId, input: { source: LITERAL } })),
        modelConfig: null,
        budget: null,
        confirmed: { planHash: 'd3-acceptance-plan' } as never,
        goal: task.title
      })
      if (!registered.ok) throw new Error('运行应当能登记')
      for (const itemId of itemIds) updateWorkflowItemState(store, runId, itemId, 'completed')
      return { runId, itemIds }
    },
    addOutputs: (runId, itemId, report = REPORT) => {
      persistWorkflowItemOutputs(store, runId, 1, itemId, [
        {
          outputKey: 'report',
          portSchema: 'string',
          sha256: digestOf(report),
          byteLength: canonicalJson(report).length,
          valueJson: canonicalJson(report)
        }
      ])
    },
    register: (runId) => {
      const current = store.getTask(task.id)!
      const run = store.getWorkflowRun(runId)!
      return registerWorkflowDeliverables(store, current, run, { dataDir })
    }
  }
}

/** 试着把任务签收掉；返回第一条被拒的原因，签收成功时返回 null。 */
function attemptAccept(
  store: AdeStore,
  taskId: string,
  path: 'direct' | 'review',
  candidateArtifactId?: string
): string | null {
  try {
    if (path === 'direct') {
      store.transitionTask({ taskId, toStatus: 'done', actor: 'user' })
    } else {
      store.transitionTask({ taskId, toStatus: 'review', actor: 'user' })
      store.reviewTask({
        taskId,
        decision: 'approve',
        actor: 'user',
        feedback: '看过',
        ...(candidateArtifactId !== undefined ? { candidateArtifactId } : {})
      })
    }
    return null
  } catch (error) {
    return (error as Error).message
  }
}

describe('05D D3 · D3-4 验收入口的候选核对', () => {
  it('候选属于最新修订：旧运行的登记重试拿到更高版本号时，签收绑定的仍是最新运行的候选', () => {
    const s = scene()
    try {
      // 登记顺序：旧运行在前、最新运行在后；交付登记顺序相反——
      // 最新运行的候选先登记（版本号 1），旧运行的登记作为「幂等重试」后到（版本号 2），且文件随后丢失
      const older = s.addRun({ tag: 'z-older' })
      const latest = s.addRun({ tag: 'a-latest' })
      expect(s.store.listWorkflowRuns({ taskId: s.task.id }).map((run) => run.id)).toEqual([
        older.runId,
        latest.runId
      ])

      s.addOutputs(latest.runId, latest.itemIds[0]!)
      const latestOutcome = s.register(latest.runId)
      expect(latestOutcome.ok).toBe(true)
      s.addOutputs(older.runId, older.itemIds[0]!)
      const olderOutcome = s.register(older.runId)
      expect(olderOutcome.ok).toBe(true)
      expect(olderOutcome.assets[0]!.versionNo).toBe(2)
      unlinkSync(olderOutcome.assets[0]!.filePath)

      // 按版本号挑最大的会拿到旧运行那份已丢失的资产；按最新修订绑定拿到的是最新运行的候选
      expect(workflowAcceptanceRejectionReason(s.store, s.store.getTask(s.task.id)!)).toBeNull()
      expect(s.store.getTask(s.task.id)!.targetArtifactId).toBe(latestOutcome.assets[0]!.id)
      // 两条入口：直接完成被「必须人工验收」拦下；人工验收通过
      expect(attemptAccept(s.store, s.task.id, 'direct')).toContain('人工验收')
      expect(attemptAccept(s.store, s.task.id, 'review')).toBeNull()
    } finally {
      s.store.close()
    }
  })

  it('MW10 · 最新一次失败、旧版本成功：直接完成与人工验收都签不错版本', () => {
    const s = scene()
    try {
      const first = s.addRun({ tag: 'first' })
      s.addOutputs(first.runId, first.itemIds[0]!)
      expect(s.register(first.runId).ok).toBe(true)

      const second = s.addRun({ tag: 'second' })
      for (const itemId of second.itemIds) {
        s.store.db
          .prepare("UPDATE workflow_items SET state = 'failed' WHERE run_id = ? AND item_id = ?")
          .run(second.runId, itemId)
      }
      const direct = attemptAccept(s.store, s.task.id, 'direct')
      expect(direct).toContain('全部失败')
      const review = attemptAccept(s.store, s.task.id, 'review')
      expect(review).toContain('全部失败')
      expect(s.store.getTask(s.task.id)!.status).toBe('todo')
    } finally {
      s.store.close()
    }
  })

  it('MW10 · 同一毫秒登记：先成功后失败不能签收，先失败后成功可以签收，都看登记在后的那次', () => {
    const s = scene()
    try {
      const SAME = '2026-12-20T09:00:00.000Z'

      const succeededFirst = s.addRun({ tag: 'p-early-ok', now: SAME })
      s.addOutputs(succeededFirst.runId, succeededFirst.itemIds[0]!)
      expect(s.register(succeededFirst.runId).ok).toBe(true)
      const failedLater = s.addRun({ tag: 'a-late-failed', now: SAME })
      for (const itemId of failedLater.itemIds) {
        s.store.db
          .prepare("UPDATE workflow_items SET state = 'failed' WHERE run_id = ? AND item_id = ?")
          .run(failedLater.runId, itemId)
      }
      expect(s.store.listWorkflowRuns({ taskId: s.task.id }).map((run) => run.id)).toEqual([
        succeededFirst.runId,
        failedLater.runId
      ])
      expect(attemptAccept(s.store, s.task.id, 'direct')).toContain('全部失败')

      // 同一张任务接着再跑两次（同毫秒）：先失败、后成功 → 以登记在后的成功为准
      const failedFirst = s.addRun({ tag: 'p-early-failed', now: SAME })
      for (const itemId of failedFirst.itemIds) {
        s.store.db
          .prepare("UPDATE workflow_items SET state = 'failed' WHERE run_id = ? AND item_id = ?")
          .run(failedFirst.runId, itemId)
      }
      const succeededLater = s.addRun({ tag: 'a-late-ok', now: SAME })
      s.addOutputs(succeededLater.runId, succeededLater.itemIds[0]!)
      expect(s.register(succeededLater.runId).ok).toBe(true)
      expect(workflowAcceptanceRejectionReason(s.store, s.store.getTask(s.task.id)!)).toBeNull()
      expect(attemptAccept(s.store, s.task.id, 'review')).toBeNull()
    } finally {
      s.store.close()
    }
  })

  it('MW10 · 候选被替换（合法返工）：新候选登记后旧审批不能签收，新候选可以', () => {
    const s = scene()
    try {
      const first = s.addRun({ tag: 'first' })
      s.addOutputs(first.runId, first.itemIds[0]!)
      const firstOutcome = s.register(first.runId)
      expect(firstOutcome.ok).toBe(true)

      // 第二次执行（合法返工）：另起一次运行、新候选
      s.store.db.prepare("UPDATE tasks SET status = 'todo' WHERE id = ?").run(s.task.id)
      const second = s.addRun({ tag: 'second' })
      s.addOutputs(second.runId, second.itemIds[0]!, '简报（第二版）：「样本组共 20 人」，出处见材料 A。')
      const secondOutcome = s.register(second.runId)
      expect(secondOutcome.ok).toBe(true)
      expect(secondOutcome.assets[0]!.id).not.toBe(firstOutcome.assets[0]!.id)

      // 提交待验收后，旧审批（旧候选）不能签收新产物
      s.store.transitionTask({ taskId: s.task.id, toStatus: 'review', actor: 'user' })
      const stale = attemptAccept(s.store, s.task.id, 'review', firstOutcome.assets[0]!.id)
      expect(stale).toContain('旧审批不能签收')
      expect(s.store.getTask(s.task.id)!.status).toBe('review')
      // 当前候选可以由人签收
      expect(attemptAccept(s.store, s.task.id, 'review', secondOutcome.assets[0]!.id)).toBeNull()
      expect(s.store.getTask(s.task.id)!.status).toBe('done')
    } finally {
      s.store.close()
    }
  })

  it('MW11 · 缺一项必需输出：阻止验收，原因定位到条目与输出键', () => {
    const s = scene()
    try {
      const run = s.addRun({ tag: 'only' })
      s.addOutputs(run.runId, run.itemIds[0]!)
      // 条目完成了，但结算出来的输出键不是任务声明的 report（落库行被换名，只可能来自改库）
      s.store.db
        .prepare('UPDATE workflow_item_outputs SET output_key = ? WHERE run_id = ?')
        .run('other', run.runId)
      const reason = workflowAcceptanceRejectionReason(s.store, s.store.getTask(s.task.id)!)
      expect(reason).toContain('report')
      expect(reason).toContain(run.itemIds[0]!)
      expect(attemptAccept(s.store, s.task.id, 'direct')).toContain('report')
      expect(attemptAccept(s.store, s.task.id, 'review')).toContain('report')
    } finally {
      s.store.close()
    }
  })

  it('条目覆盖：两个冻结条目只有一个结算出必需输出时不能签收，原因点名缺的那个条目', () => {
    const s = scene()
    try {
      const run = s.addRun({ itemIds: ['item-a-aaaaaaaaaaaaaaaa', 'item-b-aaaaaaaaaaaaaaaa'] })
      for (const itemId of run.itemIds) s.addOutputs(run.runId, itemId)
      expect(s.register(run.runId).ok).toBe(true)
      // 改库抹掉一个条目的交付行。正常链路里登记会先拒绝这种现场；签收闸门是最后一道，自己也要看得出
      s.store.db
        .prepare('DELETE FROM workflow_item_outputs WHERE run_id = ? AND item_id = ?')
        .run(run.runId, 'item-b-aaaaaaaaaaaaaaaa')
      const reason = workflowAcceptanceRejectionReason(s.store, s.store.getTask(s.task.id)!)
      expect(reason).toContain('item-b-aaaaaaaaaaaaaaaa')
      expect(reason).toContain('report')
      expect(attemptAccept(s.store, s.task.id, 'direct')).toContain('item-b-aaaaaaaaaaaaaaaa')
      expect(attemptAccept(s.store, s.task.id, 'review')).toContain('item-b-aaaaaaaaaaaaaaaa')
      expect(s.store.getTask(s.task.id)?.status).toBe('todo')
    } finally {
      s.store.close()
    }
  })

  it('MW09 的回写侧 · 完全没有落库输出的旧运行：按 D1-01 的旧判据拒绝，理由点名输出键', () => {
    const s = scene()
    try {
      // 迁移 42 之前登记的运行没有运行交付行：沿用旧判据（本任务名下按输出键登记的产物）
      const run = s.addRun({ tag: 'legacy' })
      void run
      const reason = workflowAcceptanceRejectionReason(s.store, s.store.getTask(s.task.id)!)
      expect(reason).toContain('缺少必需输出 report')
      expect(attemptAccept(s.store, s.task.id, 'review')).toContain('report')
    } finally {
      s.store.close()
    }
  })

  it('MW11 · 条目数相同但 itemId 不同：集合不一致被拦，原因指出哪边多了谁', () => {
    const s = scene()
    try {
      // 冻结清单两条：item-b 被换成了 item-c（数量相同、集合不同）
      const run = s.addRun({ itemIds: ['item-a-aaaaaaaaaaaaaaaa', 'item-b-aaaaaaaaaaaaaaaa'] })
      s.store.db
        .prepare('UPDATE workflow_items SET item_id = ? WHERE run_id = ? AND item_id = ?')
        .run('item-c-aaaaaaaaaaaaaaaa', run.runId, 'item-b-aaaaaaaaaaaaaaaa')
      const reason = workflowAcceptanceRejectionReason(s.store, s.store.getTask(s.task.id)!)
      expect(reason).toContain('条目集合与冻结清单不一致')
      expect(reason).toContain('item-b-aaaaaaaaaaaaaaaa')
      expect(reason).toContain('item-c-aaaaaaaaaaaaaaaa')
      expect(attemptAccept(s.store, s.task.id, 'direct')).toContain('条目集合与冻结清单不一致')
    } finally {
      s.store.close()
    }
  })

  it('MW11 · 交付文件被修改：摘要核对不过，阻止验收并点名输出键', () => {
    const s = scene()
    try {
      const run = s.addRun({ tag: 'only' })
      s.addOutputs(run.runId, run.itemIds[0]!)
      const outcome = s.register(run.runId)
      expect(outcome.ok).toBe(true)
      writeFileSync(outcome.assets[0]!.filePath, '被人改过的正文', 'utf8')
      const reason = workflowAcceptanceRejectionReason(s.store, s.store.getTask(s.task.id)!)
      expect(reason).toContain('report')
      expect(reason).toContain('哈希与登记不一致')
      expect(attemptAccept(s.store, s.task.id, 'review')).toContain('哈希与登记不一致')
    } finally {
      s.store.close()
    }
  })

  it('归属绑定：运行交付行回填的资产属于别的任务时不签收，原因点名资产与条目', () => {
    const s = scene()
    try {
      const run = s.addRun({ tag: 'only' })
      s.addOutputs(run.runId, run.itemIds[0]!)
      const outcome = s.register(run.runId)
      expect(outcome.ok).toBe(true)
      // 把候选资产的归属改成别的任务（只可能来自改库）
      const stranger = s.store.createTask({
        projectId: s.task.projectId,
        title: '别的任务',
        agentRole: 'coordinator'
      })
      s.store.db.prepare('UPDATE assets SET task_id = ? WHERE id = ?').run(stranger.id, outcome.assets[0]!.id)
      const reason = workflowAcceptanceRejectionReason(s.store, s.store.getTask(s.task.id)!)
      expect(reason).toContain('不在任务名下')
      expect(reason).toContain('report')
      expect(reason).toContain(run.itemIds[0]!)
      expect(attemptAccept(s.store, s.task.id, 'review')).toContain('不在任务名下')
    } finally {
      s.store.close()
    }
  })

  it('MW11 · content / research 正例可签收：真实交付齐了，人工验收照常通过', () => {
    for (const taskType of ['content', 'research'] as const) {
      const s = scene(taskType)
      try {
        const run = s.addRun({ tag: 'only' })
        s.addOutputs(run.runId, run.itemIds[0]!)
        const outcome = s.register(run.runId)
        expect(outcome.ok).toBe(true)
        expect(workflowAcceptanceRejectionReason(s.store, s.store.getTask(s.task.id)!)).toBeNull()
        expect(attemptAccept(s.store, s.task.id, 'direct')).toContain('人工验收')
        expect(attemptAccept(s.store, s.task.id, 'review')).toBeNull()
        expect(s.store.getAsset(outcome.assets[0]!.id)!.verificationStatus).toBe('verified')
      } finally {
        s.store.close()
      }
    }
  })

  it('反向检查的现场固化：绑定在最新运行的是低版本但可读的候选，旧运行的高版本候选已不可读', () => {
    // 这个用例本身不引入新行为：它固化「候选属于最新修订」用例的现场，
    // 供变异检查把最新修订绑定改坏时验证失败（按版本号挑最大的会挑到已丢失的旧资产）。
    const s = scene()
    try {
      const older = s.addRun({ tag: 'z-older' })
      const latest = s.addRun({ tag: 'a-latest' })
      s.addOutputs(latest.runId, latest.itemIds[0]!)
      const latestOutcome = s.register(latest.runId)
      s.addOutputs(older.runId, older.itemIds[0]!)
      const olderOutcome = s.register(older.runId)
      unlinkSync(olderOutcome.assets[0]!.filePath)
      const rows = listWorkflowItemOutputs(s.store, latest.runId)
      expect(rows[0]!.assetId).toBe(latestOutcome.assets[0]!.id)
      expect(s.store.getAsset(latestOutcome.assets[0]!.id)!.versionNo).toBe(1)
      expect(s.store.getAsset(olderOutcome.assets[0]!.id)!.versionNo).toBe(2)
      expect(workflowAcceptanceRejectionReason(s.store, s.store.getTask(s.task.id)!)).toBeNull()
    } finally {
      s.store.close()
    }
  })
})
