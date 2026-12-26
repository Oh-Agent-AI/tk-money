/**
 * V1.5 成员工作简报（第一包）§3 用例：A 采集与清洗、B 事实段、D 任务卡与看板、E 接手成员、F 既有边界。
 *
 * 铁律贯穿所有用例：简报永远不能让交付失败——成员没填、填错、填了无效内容，交付照常；
 * 事实段不知道的保持 null，不记成 0。全部断言实际副作用（brief_json、任务状态、提示词、看板摘要）。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SqlRow } from '../db/store-shared'
import type { ManagerActionEnvelope } from '../../shared/manager-contracts'
import { parseWorkBrief, type WorkBrief } from '../../shared/work-brief'
import { genericDocumentExecution } from '../../shared/execution'
import { AdeStore } from '../db/store'
import { runTaskExecutor } from '../executor/task-executor'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import type { StructuredCliResult } from '../runtime/cli-runner'
import { getToolSpec } from '../tools/tool-registry'
import { seedVerifiedCodexObservation } from './helpers/runtime-adapter-observation-fixtures'
import { sanitizeWorkBriefSelfReport } from '../executor/work-brief'
import {
  GenericDeliverySchema,
  GenericMultiDeliverySchema,
  GENERIC_DELIVERY_JSON_SCHEMA,
  GENERIC_MULTI_DELIVERY_JSON_SCHEMA
} from '../executor/generic-agent'
import { actionJsonSchema, actionSchema } from '../executor/workspace-agent'
import { WORK_BRIEF_INPUT_JSON_SCHEMA } from '../../shared/work-brief'
import {
  assignedTaskPromptSuffix,
  buildMemberWorkPrompt,
  createMemberWorkTurn,
  finishMemberWorkTurn,
  pumpMemberWorkInquiries,
  setMemberWorkDriver
} from '../db/member-work-turns'
import { assignTeamMemberTask, deactivateTeamMember } from '../db/team-member-lifecycle'
import { getManagerSettings } from '../db/manager-policy'
import { createManagerActionTool } from '../bot/manager-executor'
import { managerTaskStateVersion } from '../bot/manager-versions'
import { MANAGER_ACTION_TIER } from '../../shared/manager-contracts'
import { parseManagerAction } from '../bot/manager-actions'
import { getManagementTool, MANAGEMENT_TOOL_IDS } from '../bot/management-tools'
import { MANAGER_READ_TOOL_IDS } from '../../shared/manager-contracts'
import { sendTeamMessage } from '../db/team-collaboration'
import { getTaskTimeline } from '../db/task-timeline'
import { getTasksBoardSummaries } from '../db/task-board-views'

// B6：包装 buildWorkBrief，命中哨兵回合时抛错，其余委托原实现。
vi.mock('../db/work-brief', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../db/work-brief')>()
  return {
    ...actual,
    buildWorkBrief: (store: AdeStore, input: Parameters<typeof actual.buildWorkBrief>[1]) => {
      if (input.turnId === 'MWT_BRIEF_BOMB') throw new Error('BRIEF_BUILD_EXPLODED')
      return actual.buildWorkBrief(store, input)
    }
  }
})

const tempDirs: string[] = []
const stores: AdeStore[] = []

afterEach(() => {
  setMemberWorkDriver(null)
  for (const store of stores.splice(0)) {
    try {
      store.close()
    } catch {
      // 已关闭的 store 忽略
    }
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
})

function addAgentMember(
  store: AdeStore,
  projectId: string,
  displayName: string,
  overrides: { status?: 'active' | 'inactive' } = {}
): string {
  const id = `tmm_${displayName.replace(/\s+/g, '_')}_${Math.random().toString(36).slice(2, 8)}`
  const now = new Date().toISOString()
  store.db
    .prepare(
      `INSERT INTO team_members (id, project_id, kind, display_name, role, runtime_binding_ref, status, created_at, updated_at)
       VALUES (?, ?, 'agent', ?, 'research', 'cli_codex', ?, ?, ?)`
    )
    .run(id, projectId, displayName, overrides.status ?? 'active', now, now)
  return id
}

function briefOf(store: AdeStore, turnId: string): WorkBrief | null {
  const row = store.db.prepare('SELECT brief_json FROM member_work_turns WHERE id = ?').get(turnId) as
    | { brief_json?: unknown }
    | undefined
  expect(row, `回合 ${turnId} 应存在`).toBeTruthy()
  return parseWorkBrief(row!.brief_json == null ? null : String(row!.brief_json))
}

let actionSeq = 0

// ==================== A/B 共用夹具：真实执行器（推理模式 / 工作区模式） ====================

const MULTI_OUTPUTS = [
  { key: 'report', kind: 'document' as const, required: true, acceptanceCriteria: [] as string[] },
  { key: 'orders', kind: 'structured_data' as const, format: 'csv' as const, required: true, acceptanceCriteria: [] as string[] }
]

const MULTI_PAYLOAD_BASE = {
  summary: '报告与表格完成',
  deliveries: [
    { key: 'report', body: '# 报告\n统计口径：全部订单。' },
    {
      key: 'orders',
      body: JSON.stringify({
        schemaVersion: 1, source: '订单明细', scope: '全部有效订单', rows: [{ orderId: 'A-1', amount: 12.5 }]
      })
    }
  ]
}

interface ExecutorFixture {
  dir: string
  store: AdeStore
  projectId: string
  memberId: string
  taskId: string
  turnId: string
  run: () => Promise<{ runStatus: string; taskStatus: string }>
}

function setupExecutorFixture(input: {
  mode: 'inference' | 'workspace'
  multi?: boolean
  payload: unknown
}): ExecutorFixture {
  const dir = mkdtempSync(join(tmpdir(), 'tk-work-brief-'))
  tempDirs.push(dir)
  const store = new AdeStore(':memory:')
  stores.push(store)
  seedVerifiedCodexObservation(store)
  const guardrails = new GuardrailEngine(store, getToolSpec)
  store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'cli_codex' })
  const projectId = store.createProject({ name: '工作简报采集项目', category: 'SaaS' }).id
  const memberId = addAgentMember(store, projectId, '采集成员')
  const execution = input.mode === 'workspace'
    ? { ...genericDocumentExecution([]), runtimeMode: 'workspace' as const }
    : input.multi
      ? { ...genericDocumentExecution([]), expectedOutputs: MULTI_OUTPUTS }
      : genericDocumentExecution([])
  const task = store.createTask({
    projectId,
    taskType: 'content',
    title: '一份要带简报的交付',
    description: '成员每干完一轮，宿主落一条结构化简报。',
    agentRole: 'creative',
    execution
  })
  assignTeamMemberTask(store, { projectId, taskId: task.id, memberId, actor: 'manager' })
  actionSeq += 1
  const turn = createMemberWorkTurn(store, {
    projectId,
    memberId,
    managerActionId: `dispatch-brief-${actionSeq}`,
    kind: 'task',
    taskId: task.id,
    title: task.title,
    instructionText: '本轮派工指令 DISPATCH-INSTRUCTION'
  })
  const cliRunnerOverride = async (req: { zodSchema: { parse: (data: unknown) => unknown } }): Promise<StructuredCliResult<unknown>> => {
    const data = req.zodSchema.parse(input.payload)
    return { data, rawOutput: JSON.stringify(input.payload), modelUsed: 'fake-model', durationMs: 1 }
  }
  const guardrailsRef = guardrails
  return {
    dir,
    store,
    projectId,
    memberId,
    taskId: task.id,
    turnId: turn.id,
    run: async () => {
      const result = await runTaskExecutor({
        store,
        guardrails: guardrailsRef,
        dataDir: dir,
        taskId: task.id,
        cliRunnerOverride: cliRunnerOverride as never
      })
      return { runStatus: result.run.status, taskStatus: result.task.status }
    }
  }
}

// ==================== A. 采集与清洗 ====================

describe('A 采集与清洗', () => {
  it('A1 推理模式单交付带合法 brief：自述逐字段落进回合，状态 provided，交付照常', async () => {
    const brief = {
      done: '写完了竞品对比报告',
      remaining: '还差附录的数据来源标注',
      issues: [{ type: 'missing_input', text: '拿不到上季度的投放数据' }],
      needsDecision: '是否要补一次内部数据导出',
      nextStep: '建议让研究成员补导出后我再填附录',
      outputs: []
    }
    const fx = setupExecutorFixture({
      mode: 'inference',
      payload: { summary: '报告完成', body: '这是交付正文。', outputs: [], brief }
    })
    const outcome = await fx.run()
    // 铁律：简报不挡交付
    expect(outcome.runStatus).toBe('succeeded')
    expect(outcome.taskStatus).toBe('review')
    const row = briefOf(fx.store, fx.turnId)!
    expect(row.selfReportStatus).toBe('provided')
    expect(row.selfReport).toEqual({
      done: '写完了竞品对比报告',
      remaining: '还差附录的数据来源标注',
      issues: [{ type: 'missing_input', text: '拿不到上季度的投放数据' }],
      needsDecision: '是否要补一次内部数据导出',
      nextStep: '建议让研究成员补导出后我再填附录',
      outputs: [],
      truncated: false,
      outputsDropped: 0
    })
    expect(row.outcome).toBe('succeeded')
    expect(row.taskId).toBe(fx.taskId)
    expect(row.memberId).toBe(fx.memberId)
  }, 30_000)

  it('A2 多交付带合法 brief：同样落到回合上', async () => {
    const fx = setupExecutorFixture({
      mode: 'inference',
      multi: true,
      payload: { ...MULTI_PAYLOAD_BASE, brief: { done: '报告和订单表都交付了', remaining: null, issues: [], needsDecision: null, nextStep: null, outputs: [] } }
    })
    const outcome = await fx.run()
    expect(outcome.runStatus).toBe('succeeded')
    expect(outcome.taskStatus).toBe('review')
    const row = briefOf(fx.store, fx.turnId)!
    expect(row.selfReportStatus).toBe('provided')
    expect(row.selfReport?.done).toBe('报告和订单表都交付了')
    expect(row.selfReport?.remaining).toBeNull()
  }, 30_000)

  it('A3 工作区 finish 带 brief：不被判非法 finish，自述落到回合上', async () => {
    const fx = setupExecutorFixture({
      mode: 'workspace',
      payload: { actions: [{ action: 'tool', toolId: 'agent_write_delivery', input: { key: 'delivery', body: '工作区交付正文' } }] }
    })
    // 第一轮写交付，第二轮 finish 带 brief（夹具的 payload 只覆盖第一轮；这里换成两轮脚本）
    const dir = fx.dir
    void dir
    const store = fx.store
    const guardrails = new GuardrailEngine(store, getToolSpec)
    const scripted: unknown[] = [
      { actions: [{ action: 'tool', toolId: 'agent_write_delivery', input: { key: 'delivery', body: '工作区交付正文' } }] },

      {
        action: 'finish',
        summary: '工作区交付完成',
        brief: { done: '正文已写入草稿并提交', remaining: '没有', issues: [], needsDecision: null, nextStep: null, outputs: [] }
      }
    ]
    let calls = 0
    const result = await runTaskExecutor({
      store,
      guardrails,
      dataDir: fx.dir,
      taskId: fx.taskId,
      cliRunnerOverride: (async (req: { zodSchema: { parse: (data: unknown) => unknown } }) => {
        const data = req.zodSchema.parse(scripted[Math.min(calls, scripted.length - 1)])
        calls += 1
        return { data, rawOutput: '', modelUsed: 'fake-workspace-model', durationMs: 1 }
      }) as never
    })
    expect(result.run.status).toBe('succeeded')
    expect(result.task.status).toBe('review')
    const row = briefOf(store, fx.turnId)!
    expect(row.selfReportStatus).toBe('provided')
    expect(row.selfReport?.done).toBe('正文已写入草稿并提交')
  }, 30_000)

  it('A4 brief 类型不对（字符串 / 数组 / 字段乱写）：交付照常成功，自述 null 且状态 invalid', async () => {
    for (const badBrief of ['我全部做完了', [{ done: '数组不是对象' }], { done: 42, issues: '不是数组', outputs: {} }]) {
      const fx = setupExecutorFixture({
        mode: 'inference',
        payload: { summary: '报告完成', body: '这是交付正文。', outputs: [], brief: badBrief }
      })
      const outcome = await fx.run()
      expect(outcome.runStatus, JSON.stringify(badBrief)).toBe('succeeded')
      expect(outcome.taskStatus).toBe('review')
      const row = briefOf(fx.store, fx.turnId)!
      expect(row.selfReport, JSON.stringify(badBrief)).toBeNull()
      expect(row.selfReportStatus).toBe('invalid')
    }
  }, 60_000)

  it('A5 没填 brief：状态 missing，交付成功', async () => {
    const fx = setupExecutorFixture({
      mode: 'inference',
      payload: { summary: '报告完成', body: '这是交付正文。', outputs: [] }
    })
    const outcome = await fx.run()
    expect(outcome.runStatus).toBe('succeeded')
    const row = briefOf(fx.store, fx.turnId)!
    expect(row.selfReport).toBeNull()
    expect(row.selfReportStatus).toBe('missing')
    expect(row.outcome).toBe('succeeded')
  }, 30_000)

  it('A6 超长被截断并标 truncated；issues 超过 5 条只留 5 条', async () => {
    const fx = setupExecutorFixture({
      mode: 'inference',
      payload: {
        summary: '报告完成',
        body: '这是交付正文。',
        outputs: [],
        brief: {
          done: '做完了。'.repeat(100),
          remaining: '剩一点。'.repeat(100),
          issues: Array.from({ length: 7 }, (_, index) => ({ type: 'other', text: `问题${index + 1}` })),
          needsDecision: '需要决定。'.repeat(100),
          nextStep: '下一步。'.repeat(100),
          outputs: []
        }
      }
    })
    const outcome = await fx.run()
    expect(outcome.runStatus).toBe('succeeded')
    const report = briefOf(fx.store, fx.turnId)!.selfReport!
    expect(report.truncated).toBe(true)
    expect(report.done.length).toBe(300)
    expect(report.remaining!.length).toBe(300)
    expect(report.needsDecision!.length).toBe(300)
    expect(report.nextStep!.length).toBe(300)
    expect(report.issues).toHaveLength(5)
    expect(report.issues.map((issue) => issue.text)).toEqual(['问题1', '问题2', '问题3', '问题4', '问题5'])
  }, 30_000)

  it('A7 outputs 引用不属于本任务的产物被剔除并计数；属于本任务的保留', async () => {
    const fx = setupExecutorFixture({
      mode: 'inference',
      payload: { summary: '报告完成', body: '这是交付正文。', outputs: [], brief: { done: '占位' } }
    })
    // 先在本任务名下预置一个真实产物版本：自述引用它应保留
    const priorAssetPath = join(fx.dir, 'prior-asset.md')
    writeFileSync(priorAssetPath, '上一轮产物', 'utf8')
    const priorAsset = fx.store.createAsset({
      projectId: fx.projectId,
      taskId: fx.taskId,
      versionNo: 1,
      outputLabel: '上一轮产物',
      verificationStatus: 'pending_verification',
      kind: 'document',
      filePath: priorAssetPath,
      sha256: 'sha-prior'
    })
    // 再带着引用它的 brief 跑
    const payload = {
      summary: '报告完成',
      body: '这是交付正文。',
      outputs: [],
      brief: {
        done: '引用了上一轮产物和本轮产物，外加一个不存在的',
        outputs: [
          { artifactId: priorAsset.id, versionNo: 1 },
          { artifactId: 'ast_not_exist', versionNo: 9 }
        ]
      }
    }
    const guardrails = new GuardrailEngine(fx.store, getToolSpec)
    const result = await runTaskExecutor({
      store: fx.store,
      guardrails,
      dataDir: fx.dir,
      taskId: fx.taskId,
      cliRunnerOverride: (async (req: { zodSchema: { parse: (data: unknown) => unknown } }) => {
        const data = req.zodSchema.parse(payload)
        return { data, rawOutput: JSON.stringify(payload), modelUsed: 'fake-model', durationMs: 1 }
      }) as never
    })
    expect(result.run.status).toBe('succeeded')
    const report = briefOf(fx.store, fx.turnId)!.selfReport!
    expect(report.outputsDropped).toBe(1)
    expect(report.outputs).toEqual([{ artifactId: priorAsset.id, versionNo: 1 }])
  }, 30_000)

  it('A8 问询回合：状态 not_applicable，简报（事实段）仍然落库', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-work-brief-inq-'))
    tempDirs.push(dir)
    const store = new AdeStore(':memory:')
    stores.push(store)
    const projectId = store.createProject({ name: '问询简报项目', category: 'SaaS' }).id
    const memberId = addAgentMember(store, projectId, '问询成员')
    const turn = createMemberWorkTurn(store, {
      projectId,
      memberId,
      managerActionId: 'inq-a8',
      kind: 'inquiry',
      title: '一个问询',
      instructionText: '只回答本条'
    })
    setMemberWorkDriver({
      dispatch: async () => ({ turnRef: 'a8', replyText: '问询回答正文', stopReason: 'end_turn', adeSessionId: 'ade-a8' })
    })
    await pumpMemberWorkInquiries(store, projectId)
    const closed = store.db
      .prepare('SELECT status FROM member_work_turns WHERE id = ?')
      .get(turn.id) as { status?: unknown }
    expect(String(closed.status)).toBe('succeeded')
    const row = briefOf(store, turn.id)!
    expect(row.selfReport).toBeNull()
    expect(row.selfReportStatus).toBe('not_applicable')
    // 事实段照取
    expect(row.facts.startedAt).toBeTruthy()
    expect(row.facts.finishedAt).toBeTruthy()
    expect(row.facts.durationMs).not.toBeNull()
  }, 30_000)

  it('A9 既有交付拒绝不变：空正文、缺交付、非 JSON，带 brief 也一样被拒', async () => {
    // 空正文 + brief
    const emptyBody = setupExecutorFixture({
      mode: 'inference',
      payload: { summary: '看似完成', body: '   ', outputs: [], brief: { done: '声称做完了' } }
    })
    const emptyResult = await emptyBody.run()
    expect(emptyResult.runStatus).toBe('failed')
    expect(emptyBody.store.listTaskArtifacts(emptyBody.taskId)).toEqual([])
    expect(emptyResult.taskStatus).toBe('failed')

    // 多交付缺一项 + brief
    const missing = setupExecutorFixture({
      mode: 'inference',
      multi: true,
      payload: {
        summary: '只交了报告',
        deliveries: [{ key: 'report', body: '# 报告' }],
        brief: { done: '声称都交了' }
      }
    })
    const missingResult = await missing.run()
    expect(missingResult.runStatus).toBe('failed')
    expect(missing.store.listTaskArtifacts(missing.taskId)).toEqual([])

    // 非 JSON（含 brief 也无法伪造成功）
    const nonJson = setupExecutorFixture({ mode: 'inference', payload: undefined })
    const guardrails = new GuardrailEngine(nonJson.store, getToolSpec)
    const nonJsonResult = await runTaskExecutor({
      store: nonJson.store,
      guardrails,
      dataDir: nonJson.dir,
      taskId: nonJson.taskId,
      cliRunnerOverride: (async () => {
        throw new Error('Failed to extract valid JSON: 这不是 JSON 交付')
      }) as never
    })
    expect(nonJsonResult.run.status).toBe('failed')
    expect(nonJson.store.listTaskArtifacts(nonJson.taskId)).toEqual([])
  }, 60_000)

  it('A10 同源：推理模式与工作区模式的 zod 与 JSON Schema 两份都含可选 brief', () => {
    // JSON Schema：brief 是字段齐全、全部不必填的对象结构，且不在 required 里
    for (const schema of [GENERIC_DELIVERY_JSON_SCHEMA, GENERIC_MULTI_DELIVERY_JSON_SCHEMA]) {
      const properties = schema.properties as Record<string, Record<string, unknown>>
      expect(properties.brief).toBeTruthy()
      expect((schema.required as string[])).not.toContain('brief')
      expect(properties.brief.properties).toEqual((WORK_BRIEF_INPUT_JSON_SCHEMA.properties as Record<string, unknown>))
    }
    // 工作区动作 schema 同一份片段
    const singleAction = actionJsonSchema(4).anyOf as Array<{ properties?: Record<string, unknown> }>
    expect((singleAction[1]!.properties!.brief as Record<string, unknown>)).toEqual(WORK_BRIEF_INPUT_JSON_SCHEMA)

    // zod：brief 可选放行，形状校验交给清洗
    expect(GenericDeliverySchema.safeParse({ summary: 's', body: 'b', brief: { done: '做完了' } }).success).toBe(true)
    expect(GenericDeliverySchema.safeParse({ summary: 's', body: 'b' }).success).toBe(true)
    expect(GenericMultiDeliverySchema.safeParse({ ...MULTI_PAYLOAD_BASE, brief: { done: '做完了' } }).success).toBe(true)
    expect(actionSchema.safeParse({ action: 'finish', summary: '完成', brief: { done: '做完了' } }).success).toBe(true)
    expect(actionSchema.safeParse({ action: 'finish', summary: '完成' }).success).toBe(true)
    // 清洗入口与两份 schema 共用同一组上限常量（字面量对齐规格 §2.2）
    expect(sanitizeWorkBriefSelfReport({ brief: { done: 'x' }, validOutputs: [] }).status).toBe('provided')
  })
})

// ==================== B. 事实段 ====================

interface StoreFixture {
  store: AdeStore
  projectId: string
  memberId: string
  taskId: string
  turnId: string
}

function setupStoreFixture(): StoreFixture {
  const store = new AdeStore(':memory:')
  stores.push(store)
  const projectId = store.createProject({ name: '简报事实项目', category: 'SaaS' }).id
  const memberId = addAgentMember(store, projectId, '事实成员')
  const task = store.createTask({
    projectId,
    taskType: 'general',
    title: '一个普通任务',
    description: '',
    agentRole: 'research',
    execution: genericDocumentExecution()
  })
  assignTeamMemberTask(store, { projectId, taskId: task.id, memberId, actor: 'user' })
  actionSeq += 1
  const turn = createMemberWorkTurn(store, {
    projectId,
    memberId,
    managerActionId: `dispatch-facts-${actionSeq}`,
    kind: 'task',
    taskId: task.id,
    title: task.title,
    instructionText: '事实段夹具指令'
  })
  return { store, projectId, memberId, taskId: task.id, turnId: turn.id }
}

function insertRun(store: AdeStore, fixture: StoreFixture, overrides: { startedAt: string; status?: string; stopBlockedReason?: string | null }): string {
  const runId = `run_${Math.random().toString(36).slice(2, 10)}`
  store.db
    .prepare(
      `INSERT INTO agent_runs (id, task_id, project_id, agent_role, runtime_id, status, started_at, finished_at, stop_blocked_reason)
       VALUES (?, ?, ?, 'research', 'cli_codex', ?, ?, ?, ?)`
    )
    .run(
      runId,
      fixture.taskId,
      fixture.projectId,
      overrides.status ?? 'succeeded',
      overrides.startedAt,
      overrides.status === 'succeeded' ? new Date().toISOString() : null,
      overrides.stopBlockedReason ?? null
    )
  return runId
}

describe('B 事实段', () => {
  it('B1 正常完成：runIds、起止时间、本轮产物、outputSummary 与库里一致；成本没有记录时为 null', () => {
    const fx = setupStoreFixture()
    const runId = insertRun(fx.store, fx, { startedAt: new Date().toISOString() })
    const assetPath = join(tmpdir(), `asset-b1-${Math.random().toString(36).slice(2, 6)}.md`)
    writeFileSync(assetPath, '本轮交付内容', 'utf8')
    const asset = fx.store.createAsset({
      projectId: fx.projectId,
      taskId: fx.taskId,
      runId,
      versionNo: fx.store.getNextAssetVersion(fx.taskId),
      outputLabel: '文档交付',
      verificationStatus: 'pending_verification',
      kind: 'document',
      filePath: assetPath,
      sha256: 'sha-b1'
    })
    fx.store.transitionTask({ taskId: fx.taskId, toStatus: 'review', actor: 'research', summary: '输出摘要-B1' })
    const turn = fx.store.db.prepare('SELECT * FROM member_work_turns WHERE id = ?').get(fx.turnId) as SqlRow
    expect(String(turn.status)).toBe('succeeded')
    const brief = briefOf(fx.store, fx.turnId)!
    expect(brief.outcome).toBe('succeeded')
    expect(brief.facts.startedAt).toBe(String(turn.created_at))
    expect(brief.facts.finishedAt).toBe(String(turn.finished_at))
    expect(brief.facts.durationMs).not.toBeNull()
    expect(brief.facts.runIds).toEqual([runId])
    expect(brief.facts.artifacts).toEqual([{ artifactId: asset.id, versionNo: asset.versionNo, sha256: 'sha-b1' }])
    expect(brief.facts.outputSummary).toBe('输出摘要-B1')
    // 没有检查点用量记录：保持未知，不记成 0
    expect(brief.facts.costUsd).toBeNull()
    expect(brief.facts.modelCalls).toBeNull()
    expect(brief.facts.toolActions).toBeNull()
    expect(brief.facts.hostNote).toBeNull()
    expect(brief.managerNote).toBeNull()
    void assetPath
  })

  it('B2 失败：outcome 是 failed，stopReason 是任务的错误原文', () => {
    const fx = setupStoreFixture()
    insertRun(fx.store, fx, { startedAt: new Date().toISOString() })
    fx.store.transitionTask({
      taskId: fx.taskId,
      toStatus: 'failed',
      actor: 'research',
      reason: '数据库连接失败-B2'
    })
    const brief = briefOf(fx.store, fx.turnId)!
    expect(brief.outcome).toBe('failed')
    expect(brief.facts.stopReason).toBe('数据库连接失败-B2')
    // 跑过的失败路径 hostNote 留空（原因走 stopReason）
    expect(brief.facts.hostNote).toBeNull()
  })

  it('B3 改派收口：managerNote 等于 handoffNote，hostNote 含改派原因与新成员，outcome 是 cancelled', async () => {
    const store = new AdeStore(':memory:')
    stores.push(store)
    const projectId = store.createProject({ name: '改派简报项目', category: 'SaaS' }).id
    const memberA = addAgentMember(store, projectId, '甲')
    const memberB = addAgentMember(store, projectId, '乙')
    const task = store.createTask({
      projectId,
      taskType: 'general',
      title: '待办改派任务',
      description: '',
      agentRole: 'research',
      execution: genericDocumentExecution()
    })
    assignTeamMemberTask(store, { projectId, taskId: task.id, memberId: memberA, actor: 'user' })
    actionSeq += 1
    const oldTurn = createMemberWorkTurn(store, {
      projectId,
      memberId: memberA,
      managerActionId: `dispatch-b3-${actionSeq}`,
      kind: 'task',
      taskId: task.id,
      title: task.title,
      instructionText: '旧回合指令 B3'
    })
    const policy = getManagerSettings(store, projectId).policy
    const tool = createManagerActionTool({ store, projectId, policy })
    const envelope: ManagerActionEnvelope = {
      actionId: 'act-b3',
      projectId,
      targetRef: task.id,
      expectedVersion: managerTaskStateVersion(store.getTask(task.id)!),
      reason: '原成员负载过高',
      action: { kind: 'reassign_task', payload: { taskId: task.id, toMemberId: memberB, reason: '原成员负载过高', handoffNote: '交接说明：先补数据来源标注' } }
    }
    const receipt = await tool.execute(envelope)
    expect(receipt.status).toBe('applied')
    const brief = briefOf(store, oldTurn.id)!
    expect(brief.outcome).toBe('cancelled')
    expect(brief.managerNote).toBe('交接说明：先补数据来源标注')
    expect(brief.facts.hostNote).toContain('乙')
    expect(brief.facts.hostNote).toContain('原成员负载过高')
    expect(brief.selfReportStatus).toBe('missing')
  })

  it('B4 成员被停用：未结束回合被收口，hostNote 写明停用，运行如实记为已取消', () => {
    const store = new AdeStore(':memory:')
    stores.push(store)
    const projectId = store.createProject({ name: '停用简报项目', category: 'SaaS' }).id
    const memberId = addAgentMember(store, projectId, '被停用成员')
    const task = store.createTask({
      projectId,
      taskType: 'general',
      title: '在途任务',
      description: '',
      agentRole: 'research',
      execution: genericDocumentExecution()
    })
    assignTeamMemberTask(store, { projectId, taskId: task.id, memberId, actor: 'user' })
    actionSeq += 1
    const turn = createMemberWorkTurn(store, {
      projectId,
      memberId,
      managerActionId: `dispatch-b4-${actionSeq}`,
      kind: 'task',
      taskId: task.id,
      title: task.title,
      instructionText: '停用前指令'
    })
    const runId = insertRun(store, { store, projectId, memberId, taskId: task.id, turnId: turn.id }, {
      startedAt: new Date().toISOString(),
      status: 'running'
    })
    store.db.prepare(`UPDATE tasks SET status = 'running' WHERE id = ?`).run(task.id)

    const result = deactivateTeamMember(store, {
      projectId,
      memberId,
      strategy: 'cancel',
      reason: 'CEO 决定停用该成员-B4'
    })
    expect(result.outcome).toBe('deactivated')
    const turnRow = store.db.prepare('SELECT status, finished_at FROM member_work_turns WHERE id = ?').get(turn.id) as SqlRow
    expect(String(turnRow.status)).toBe('cancelled')
    expect(turnRow.finished_at).not.toBeNull()
    const brief = briefOf(store, turn.id)!
    expect(brief.facts.hostNote).toContain('成员被停用')
    expect(brief.facts.hostNote).toContain('CEO 决定停用该成员-B4')
    expect(brief.outcome).toBe('cancelled')
    // 事实如实：这一轮窗口内的运行已被停用取消
    expect(brief.facts.runIds).toEqual([runId])
    const runRow = store.db.prepare('SELECT status FROM agent_runs WHERE id = ?').get(runId) as SqlRow
    expect(String(runRow.status)).toBe('cancelled')
  })

  it('B5 任务还没开始跑就被挡下：补建的回合有简报，hostNote 是被挡下的原因', () => {
    const store = new AdeStore(':memory:')
    stores.push(store)
    const projectId = store.createProject({ name: '被挡下项目', category: 'SaaS' }).id
    const memberId = addAgentMember(store, projectId, '挡下成员')
    const task = store.createTask({
      projectId,
      taskType: 'general',
      title: '从未跑起来的任务',
      description: '',
      agentRole: 'research',
      execution: genericDocumentExecution()
    })
    assignTeamMemberTask(store, { projectId, taskId: task.id, memberId, actor: 'user' })
    const reason = 'RUNTIME_UNAVAILABLE：所选 Runtime 当前不可用（B5）'
    const updated = store.transitionTask({ taskId: task.id, toStatus: 'needs_you', actor: 'research', reason, summary: reason })
    expect(updated.status).toBe('needs_you')
    // 补建的回合
    const turns = store.db
      .prepare('SELECT id, status FROM member_work_turns WHERE task_id = ?')
      .all(task.id) as SqlRow[]
    expect(turns).toHaveLength(1)
    expect(String(turns[0]!.status)).toBe('failed')
    const brief = briefOf(store, String(turns[0]!.id))!
    expect(brief.facts.hostNote).toBe(reason)
    expect(brief.outcome).toBe('failed')
    expect(brief.selfReportStatus).toBe('missing')
    expect(brief.facts.runIds).toEqual([])
  })

  it('B6 生成简报时抛错：收口不受影响，落下最小简报，审计 work_brief.build_failed 一条', () => {
    const fx = setupStoreFixture()
    fx.store.db.prepare(`UPDATE member_work_turns SET id = 'MWT_BRIEF_BOMB' WHERE id = ?`).run(fx.turnId)
    fx.store.transitionTask({ taskId: fx.taskId, toStatus: 'review', actor: 'research', summary: '输出摘要-B6' })
    // 收口完成：回合终态
    const turn = fx.store.db.prepare('SELECT status FROM member_work_turns WHERE id = ?').get('MWT_BRIEF_BOMB') as SqlRow
    expect(String(turn.status)).toBe('succeeded')
    // 最小简报
    const brief = briefOf(fx.store, 'MWT_BRIEF_BOMB')!
    expect(brief.facts.hostNote).toBe('简报生成失败')
    expect(brief.facts.runIds).toEqual([])
    expect(brief.facts.outputSummary).toBeNull()
    expect(brief.selfReport).toBeNull()
    expect(brief.outcome).toBe('succeeded')
    const audits = fx.store.listAuditLogs(fx.projectId, 500).filter((row) => row.action === 'work_brief.build_failed')
    expect(audits).toHaveLength(1)
    expect(JSON.parse(audits[0]!.metadataJson ?? '{}')).toMatchObject({ turnId: 'MWT_BRIEF_BOMB', error: 'BRIEF_BUILD_EXPLODED' })
  })

  it('B7 有检查点用量时成本与调用次数照填；没有时为 null（不记 0）', () => {
    const fx = setupStoreFixture()
    const runId = insertRun(fx.store, fx, { startedAt: new Date().toISOString() })
    const now = new Date().toISOString()
    const insertCheckpoint = fx.store.db.prepare(
      `INSERT INTO run_checkpoints (id, project_id, task_id, run_id, scope, scope_key, seq, attempt_key, status, usage_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'worker_workspace', ?, ?, 'attempt-b7', 'completed', ?, ?, ?)`
    )
    insertCheckpoint.run(`rc_b7_a`, fx.projectId, fx.taskId, runId, 'worker_workspace:b7-a', 1,
      JSON.stringify({ modelCalls: 3, toolActions: 7, turnsUsed: 2, toolCallsUsed: 7, costUsd: 0.5, reservedCostUsd: 0, wallClockMs: 100 }), now, now)
    insertCheckpoint.run(`rc_b7_b`, fx.projectId, fx.taskId, runId, 'worker_workspace:b7-b', 2,
      JSON.stringify({ modelCalls: 2, toolActions: null, turnsUsed: 1, toolCallsUsed: null, costUsd: null, reservedCostUsd: 0, wallClockMs: 50 }), now, now)
    fx.store.transitionTask({ taskId: fx.taskId, toStatus: 'review', actor: 'research', summary: '输出摘要-B7' })
    const brief = briefOf(fx.store, fx.turnId)!
    expect(brief.facts.costUsd).toBe(0.5)
    expect(brief.facts.modelCalls).toBe(5)
    expect(brief.facts.toolActions).toBe(7)

    // 对照：有检查点记录但没有任何已知值 → 全部保持 null，不记成 0
    const fx2 = setupStoreFixture()
    const runId2 = insertRun(fx2.store, fx2, { startedAt: new Date().toISOString() })
    fx2.store.db.prepare(
      `INSERT INTO run_checkpoints (id, project_id, task_id, run_id, scope, scope_key, seq, attempt_key, status, usage_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'worker_workspace', 'worker_workspace:b7-empty', 1, 'attempt-b7-empty', 'completed', ?, ?, ?)`
    ).run(`rc_b7_empty`, fx2.projectId, fx2.taskId, runId2, '{}', now, now)
    fx2.store.transitionTask({ taskId: fx2.taskId, toStatus: 'review', actor: 'research', summary: '输出摘要-B7-空用量' })
    const brief2 = briefOf(fx2.store, fx2.turnId)!
    expect(brief2.facts.costUsd).toBeNull()
    expect(brief2.facts.modelCalls).toBeNull()
    expect(brief2.facts.toolActions).toBeNull()
  })
})

// ==================== D. 任务卡与看板 ====================

describe('D 任务卡与看板', () => {
  it('D1 时间线里有简报条目并与评论、系统行按时间混排；筛选「简报」只留简报', () => {
    const fx = setupStoreFixture()
    const sent = sendTeamMessage(fx.store, {
      send: { projectId: fx.projectId, clientRequestId: 'd1-comment', operationKind: 'message', text: '讨论内容-D1', mode: 'discuss', taskId: fx.taskId }
    })
    fx.store.transitionTask({ taskId: fx.taskId, toStatus: 'review', actor: 'research', summary: '输出摘要-D1' })
    const all = getTaskTimeline(fx.store, fx.projectId, fx.taskId)
    const kinds = all.items.map((item) => item.kind)
    expect(kinds).toContain('brief')
    expect(kinds).toContain('comment')
    const briefItem = all.items.find((item) => item.kind === 'brief')!
    expect(briefItem.workBrief).not.toBeNull()
    expect(briefItem.workBrief!.turnId).toBe(fx.turnId)
    expect(briefItem.authorMemberId).toBe(fx.memberId)
    // 与评论按时间混排：评论在回合收口之前 → 排在简报前面
    const commentIndex = all.items.findIndex((item) => item.messageId === sent.messageId)
    const briefIndex = all.items.findIndex((item) => item.kind === 'brief')
    expect(commentIndex).toBeLessThan(briefIndex)
    // 筛选
    const onlyBrief = getTaskTimeline(fx.store, fx.projectId, fx.taskId, { filter: 'brief' })
    expect(onlyBrief.items.length).toBeGreaterThan(0)
    expect(onlyBrief.items.every((item) => item.kind === 'brief')).toBe(true)
    const onlyDiscuss = getTaskTimeline(fx.store, fx.projectId, fx.taskId, { filter: 'discuss' })
    expect(onlyDiscuss.items.every((item) => item.kind === 'comment' || item.kind === 'reply' || item.kind === 'ask')).toBe(true)
  })

  it('D3 看板摘要 briefCount 与 hasOpenIssues；卡片文案带「简报 N」「有未解决问题」', () => {
    const fx = setupStoreFixture()
    const summaries = getTasksBoardSummaries(fx.store, fx.projectId, [fx.taskId])
    expect(summaries[0]!.briefCount).toBe(0)
    expect(summaries[0]!.hasOpenIssues).toBe(false)
    // 第一条简报：没有问题
    finishMemberWorkTurn(fx.store, fx.turnId, {
      status: 'succeeded',
      resultSummary: '完成',
      selfReport: { selfReport: { done: '完成', remaining: null, issues: [], needsDecision: null, nextStep: null, outputs: [], truncated: false, outputsDropped: 0 }, status: 'provided' }
    })
    const afterOne = getTasksBoardSummaries(fx.store, fx.projectId, [fx.taskId])[0]!
    expect(afterOne.briefCount).toBe(1)
    expect(afterOne.hasOpenIssues).toBe(false)
    // 第二条简报（最新）：带问题与需要决定 → hasOpenIssues
    actionSeq += 1
    const secondTurn = createMemberWorkTurn(fx.store, {
      projectId: fx.projectId,
      memberId: fx.memberId,
      managerActionId: `dispatch-d3-${actionSeq}`,
      kind: 'task',
      taskId: fx.taskId,
      title: '一个普通任务',
      instructionText: '第二轮'
    })
    finishMemberWorkTurn(fx.store, secondTurn.id, {
      status: 'failed',
      resultSummary: '卡在输入',
      selfReport: {
        selfReport: {
          done: '做了一半', remaining: '另一半', issues: [{ type: 'missing_input', text: '缺数据' }],
          needsDecision: '是否放宽口径', nextStep: null, outputs: [], truncated: false, outputsDropped: 0
        },
        status: 'provided'
      }
    })
    const afterTwo = getTasksBoardSummaries(fx.store, fx.projectId, [fx.taskId])[0]!
    expect(afterTwo.briefCount).toBe(2)
    expect(afterTwo.hasOpenIssues).toBe(true)
  })

  it('D4 迁移前的旧回合（brief_json 为 NULL）不产生简报条目，也不计入 briefCount', () => {
    const fx = setupStoreFixture()
    fx.store.transitionTask({ taskId: fx.taskId, toStatus: 'review', actor: 'research', summary: '输出摘要-D4' })
    // 模拟迁移前的旧回合：收口过但没有简报
    fx.store.db.prepare('UPDATE member_work_turns SET brief_json = NULL WHERE id = ?').run(fx.turnId)
    const timeline = getTaskTimeline(fx.store, fx.projectId, fx.taskId)
    expect(timeline.items.every((item) => item.kind !== 'brief')).toBe(true)
    const summary = getTasksBoardSummaries(fx.store, fx.projectId, [fx.taskId])[0]!
    expect(summary.briefCount).toBe(0)
    expect(summary.hasOpenIssues).toBe(false)
  })
})

// ==================== E. 接手的成员 ====================

describe('E 接手的成员', () => {
  function setupHandoffFixture(): StoreFixture {
    const store = new AdeStore(':memory:')
    stores.push(store)
    const projectId = store.createProject({ name: '交接简报项目', category: 'SaaS' }).id
    const memberId = addAgentMember(store, projectId, '前任成员甲')
    const task = store.createTask({
      projectId,
      taskType: 'general',
      title: '交接任务',
      description: '',
      agentRole: 'research',
      execution: genericDocumentExecution()
    })
    assignTeamMemberTask(store, { projectId, taskId: task.id, memberId, actor: 'user' })
    return { store, projectId, memberId, taskId: task.id, turnId: '' }
  }

  function closeTurnWithBrief(fixture: StoreFixture, input: {
    managerActionId: string
    memberId: string
    instructionText: string
    selfReport: WorkBrief['selfReport']
    managerNote?: string | null
    finishedAt?: string
  }): string {
    const turn = createMemberWorkTurn(fixture.store, {
      projectId: fixture.projectId,
      memberId: input.memberId,
      managerActionId: input.managerActionId,
      kind: 'task',
      taskId: fixture.taskId,
      title: '交接任务',
      instructionText: input.instructionText
    })
    finishMemberWorkTurn(fixture.store, turn.id, {
      status: 'succeeded',
      resultSummary: '完成',
      selfReport: input.selfReport ? { selfReport: input.selfReport, status: 'provided' } : null,
      managerNote: input.managerNote ?? null
    })
    if (input.finishedAt) {
      fixture.store.db.prepare('UPDATE member_work_turns SET finished_at = ? WHERE id = ?').run(input.finishedAt, turn.id)
    }
    return turn.id
  }

  it('E1 有历史简报的任务：新成员提示词含最近 3 条简报，从新到旧，标「上一轮成员自述」', () => {
    const fx = setupHandoffFixture()
    const memberB = addAgentMember(fx.store, fx.projectId, '前任成员乙')
    const base = '2026-12-20T00:00:0'
    closeTurnWithBrief(fx, {
      managerActionId: 'e1-old',
      memberId: fx.memberId,
      instructionText: '旧指令 OLDEST-INSTRUCTION',
      selfReport: { done: '最早的陈述 OLDEST-BRIEF', remaining: null, issues: [], needsDecision: null, nextStep: null, outputs: [], truncated: false, outputsDropped: 0 },
      finishedAt: `${base}1.000Z`
    })
    closeTurnWithBrief(fx, {
      managerActionId: 'e1-mid',
      memberId: memberB,
      instructionText: '旧指令 MIDDLE-INSTRUCTION',
      selfReport: { done: '中间的陈述 MIDDLE-BRIEF', remaining: '还剩一点', issues: [{ type: 'blocked', text: '中间卡过一次' }], needsDecision: null, nextStep: '先补数据', outputs: [], truncated: false, outputsDropped: 0 },
      managerNote: '管家附言 MIDDLE-NOTE',
      finishedAt: `${base}2.000Z`
    })
    closeTurnWithBrief(fx, {
      managerActionId: 'e1-new',
      memberId: fx.memberId,
      instructionText: '旧指令 NEWEST-INSTRUCTION',
      selfReport: { done: '最新的陈述 NEWEST-BRIEF', remaining: null, issues: [], needsDecision: null, nextStep: null, outputs: [], truncated: false, outputsDropped: 0 },
      finishedAt: `${base}3.000Z`
    })
    // 新成员接手：第四回合（打开状态）
    actionSeq += 1
    createMemberWorkTurn(fx.store, {
      projectId: fx.projectId,
      memberId: fx.memberId,
      managerActionId: `dispatch-e1-new-${actionSeq}`,
      kind: 'task',
      taskId: fx.taskId,
      title: '交接任务',
      instructionText: '新成员的派工指令'
    })
    const suffix = assignedTaskPromptSuffix(fx.store, fx.taskId)
    expect(suffix).toContain('这个任务最近的工作简报')
    expect(suffix).toContain('NEWEST-BRIEF')
    expect(suffix).toContain('MIDDLE-BRIEF')
    expect(suffix).toContain('OLDEST-BRIEF')
    // 从新到旧
    expect(suffix.indexOf('NEWEST-BRIEF')).toBeLessThan(suffix.indexOf('MIDDLE-BRIEF'))
    expect(suffix.indexOf('MIDDLE-BRIEF')).toBeLessThan(suffix.indexOf('OLDEST-BRIEF'))
    // 自述标注与管家附言、事实里的宿主说明标记
    expect(suffix).toContain('上一轮成员自述')
    expect(suffix).toContain('管家附言 MIDDLE-NOTE')
    expect(suffix).toContain('问题（blocked）')
  })

  it('E2 提示词不含聊天内容、私密正文、旧回合的指令原文、旧成员的姓名', () => {
    const fx = setupHandoffFixture()
    const memberB = addAgentMember(fx.store, fx.projectId, '前任成员乙')
    // V1.5 任务卡评论可达性处置：原种子把一条带 taskId 的任务评论当成「聊天内容」；
    // 评论可达之后任务卡评论默认进接手提示词，这里把「聊天内容」换成真正的项目群消息（不带 taskId），
    // 并补一条 private 受众的任务评论，两者都必须继续被挡在提示词外；普通任务评论则应出现在评论段。
    sendTeamMessage(fx.store, {
      send: { projectId: fx.projectId, clientRequestId: 'e2-chat', operationKind: 'message', text: '群聊秘密内容 CHAT-SECRET-TEXT', mode: 'discuss' }
    })
    sendTeamMessage(fx.store, {
      send: { projectId: fx.projectId, clientRequestId: 'e2-private-comment', operationKind: 'message', text: '私密评论内容 PRIVATE-COMMENT-TEXT', mode: 'discuss', taskId: fx.taskId, audience: 'private' }
    })
    sendTeamMessage(fx.store, {
      send: { projectId: fx.projectId, clientRequestId: 'e2-task-comment', operationKind: 'message', text: '任务卡评论内容 TASK-COMMENT-TEXT', mode: 'discuss', taskId: fx.taskId }
    })
    closeTurnWithBrief(fx, {
      managerActionId: 'e2-old',
      memberId: memberB,
      instructionText: '旧回合的专属指令 OLD-TURN-INSTRUCTION-E2',
      selfReport: { done: '上一轮做完了背景调研', remaining: null, issues: [], needsDecision: null, nextStep: null, outputs: [], truncated: false, outputsDropped: 0 }
    })
    actionSeq += 1
    createMemberWorkTurn(fx.store, {
      projectId: fx.projectId,
      memberId: fx.memberId,
      managerActionId: `dispatch-e2-new-${actionSeq}`,
      kind: 'task',
      taskId: fx.taskId,
      title: '交接任务',
      instructionText: '新成员的派工指令 E2-CURRENT'
    })
    const suffix = assignedTaskPromptSuffix(fx.store, fx.taskId)
    expect(suffix).toContain('上一轮做完了背景调研')
    expect(suffix).not.toContain('CHAT-SECRET-TEXT')
    expect(suffix).not.toContain('PRIVATE-COMMENT-TEXT')
    // 形状随宿主读出形状变化：接手成员默认带这个任务上的评论
    expect(suffix).toContain('TASK-COMMENT-TEXT')
    expect(suffix).not.toContain('OLD-TURN-INSTRUCTION-E2')
    expect(suffix).not.toContain('前任成员甲')
    expect(suffix).not.toContain('前任成员乙')
  })

  it('E3 超过 2000 字时从最旧的开始丢', () => {
    const fx = setupHandoffFixture()
    const longDone = (marker: string) => `${marker}${'长'.repeat(1200)}`
    closeTurnWithBrief(fx, {
      managerActionId: 'e3-old',
      memberId: fx.memberId,
      instructionText: '旧指令 E3-OLD',
      selfReport: { done: longDone('OLDEST-LONG-MARKER'), remaining: null, issues: [], needsDecision: null, nextStep: null, outputs: [], truncated: false, outputsDropped: 0 },
      finishedAt: '2026-12-20T00:00:01.000Z'
    })
    closeTurnWithBrief(fx, {
      managerActionId: 'e3-mid',
      memberId: fx.memberId,
      instructionText: '旧指令 E3-MID',
      selfReport: { done: longDone('MIDDLE-LONG-MARKER'), remaining: null, issues: [], needsDecision: null, nextStep: null, outputs: [], truncated: false, outputsDropped: 0 },
      finishedAt: '2026-12-20T00:00:02.000Z'
    })
    closeTurnWithBrief(fx, {
      managerActionId: 'e3-new',
      memberId: fx.memberId,
      instructionText: '旧指令 E3-NEW',
      selfReport: { done: longDone('NEWEST-LONG-MARKER'), remaining: null, issues: [], needsDecision: null, nextStep: null, outputs: [], truncated: false, outputsDropped: 0 },
      finishedAt: '2026-12-20T00:00:03.000Z'
    })
    actionSeq += 1
    createMemberWorkTurn(fx.store, {
      projectId: fx.projectId,
      memberId: fx.memberId,
      managerActionId: `dispatch-e3-new-${actionSeq}`,
      kind: 'task',
      taskId: fx.taskId,
      title: '交接任务',
      instructionText: '新成员的派工指令'
    })
    const suffix = assignedTaskPromptSuffix(fx.store, fx.taskId)
    const headerIndex = suffix.indexOf('这个任务最近的工作简报')
    const briefsSection = suffix.slice(headerIndex)
    // 最新的一条保留（单条就超限时截断到总上限内），更旧的从最旧开始丢
    expect(briefsSection).toContain('NEWEST-LONG-MARKER')
    expect(briefsSection).not.toContain('MIDDLE-LONG-MARKER')
    expect(briefsSection).not.toContain('OLDEST-LONG-MARKER')
    expect(briefsSection.length).toBeLessThanOrEqual(2000)
  })

  it('E4 没有简报的任务：提示词与改动前逐字一致', () => {
    const fx = setupHandoffFixture()
    actionSeq += 1
    const openTurn = createMemberWorkTurn(fx.store, {
      projectId: fx.projectId,
      memberId: fx.memberId,
      managerActionId: `dispatch-e4-${actionSeq}`,
      kind: 'task',
      taskId: fx.taskId,
      title: '交接任务',
      instructionText: '唯一的派工指令 E4'
    })
    const suffix = assignedTaskPromptSuffix(fx.store, fx.taskId)
    const expected = buildMemberWorkPrompt({
      projectName: fx.store.getProject(fx.projectId)!.name,
      kind: 'task',
      title: '交接任务',
      instructionText: '唯一的派工指令 E4',
      task: fx.store.getTask(fx.taskId)
    })
    expect(suffix).toBe(expected)
    void openTurn
  })
})

// ==================== F. 既有边界 ====================

describe('F 既有边界', () => {
  it('F4 没有修改或删除简报的入口', () => {
    // 管家动作清单里没有 brief 相关动作
    for (const kind of Object.keys(MANAGER_ACTION_TIER)) {
      expect(kind.toLowerCase()).not.toContain('brief')
    }
    // 未知动作（如 edit_work_brief / delete_work_brief）一律被解析拒绝
    for (const kind of ['edit_work_brief', 'delete_work_brief', 'update_work_brief']) {
      const result = parseManagerAction({ kind, payload: { turnId: 'mwt_x', brief: {} } })
      expect(result.ok).toBe(false)
    }
    // 管家的工具里没有修改或删除简报的入口：id 带 brief 的工具只能是只读查询
    // （V1.5 第二包的 get_task_briefs），而且这样的工具只有它一个。
    for (const toolId of [...MANAGER_READ_TOOL_IDS, ...MANAGEMENT_TOOL_IDS]) {
      if (toolId.toLowerCase().includes('brief')) {
        expect(getManagementTool(toolId)?.risk).toBe('read')
      }
    }
    expect(
      MANAGEMENT_TOOL_IDS.filter((toolId) => toolId.toLowerCase().includes('brief'))
    ).toEqual(['get_task_briefs'])
  })
})

// ==================== 清洗纯函数（A4–A7 的直接断言） ====================

describe('sanitizeWorkBriefSelfReport（纯函数）', () => {
  const validOutputs = [
    { artifactId: 'ast_keep_1', versionNo: 1 },
    { artifactId: 'ast_keep_2', versionNo: 3 }
  ]

  it('brief 不是对象 → null + invalid；undefined / null → missing', () => {
    expect(sanitizeWorkBriefSelfReport({ brief: '文本', validOutputs })).toEqual({ selfReport: null, status: 'invalid' })
    expect(sanitizeWorkBriefSelfReport({ brief: ['数组'], validOutputs })).toEqual({ selfReport: null, status: 'invalid' })
    // 显式 null 与缺省同义（JSON Schema 允许 null 表示留空）
    expect(sanitizeWorkBriefSelfReport({ brief: null, validOutputs })).toEqual({ selfReport: null, status: 'missing' })
    expect(sanitizeWorkBriefSelfReport({ brief: undefined, validOutputs })).toEqual({ selfReport: null, status: 'missing' })
    expect(sanitizeWorkBriefSelfReport({ brief: {}, validOutputs })).toEqual({ selfReport: null, status: 'missing' })
    expect(sanitizeWorkBriefSelfReport({ brief: { done: '   ' }, validOutputs })).toEqual({ selfReport: null, status: 'missing' })
  })

  it('类型不对的字段被丢掉；全空但存在乱写 → invalid', () => {
    const cleaned = sanitizeWorkBriefSelfReport({
      brief: { done: 42, remaining: [], issues: 'x', needsDecision: {}, nextStep: true },
      validOutputs
    })
    expect(cleaned).toEqual({ selfReport: null, status: 'invalid' })
    const mixed = sanitizeWorkBriefSelfReport({
      brief: { done: '做完了', remaining: 123, issues: [{ type: 'nope', text: '未知类型归 other' }], outputs: [{ artifactId: 'ast_keep_1', versionNo: 1 }] },
      validOutputs
    })
    expect(mixed.status).toBe('provided')
    expect(mixed.selfReport!.done).toBe('做完了')
    expect(mixed.selfReport!.remaining).toBeNull()
    expect(mixed.selfReport!.issues[0]!.type).toBe('other')
    expect(mixed.selfReport!.outputs).toEqual([{ artifactId: 'ast_keep_1', versionNo: 1 }])
  })

  it('issues 条目缺说明被丢；真实产物引用（含重复引用）保留，不存在的剔除计数', () => {
    const cleaned = sanitizeWorkBriefSelfReport({
      brief: {
        done: '做完了',
        issues: [{ type: 'blocked', text: '   ' }, { text: '没有类型也算' }],
        outputs: [...validOutputs, { artifactId: 'ast_not_exist', versionNo: 9 }]
      },
      validOutputs
    })
    expect(cleaned.status).toBe('provided')
    expect(cleaned.selfReport!.issues).toEqual([{ type: 'other', text: '没有类型也算' }])
    expect(cleaned.selfReport!.outputs).toEqual([
      { artifactId: 'ast_keep_1', versionNo: 1 },
      { artifactId: 'ast_keep_2', versionNo: 3 }
    ])
    expect(cleaned.selfReport!.outputsDropped).toBe(1)
    expect(cleaned.selfReport!.truncated).toBe(false)
  })
})
