import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Asset } from '../../shared/contracts'
import { genericDocumentExecution } from '../../shared/execution'
import {
  executeManagementTool,
  createManagementToolBudget,
  MANAGEMENT_TOOL_ERROR_CODES,
  type QueryMetricsResult,
  type ReadArtifactResult,
  type SearchResourcesResult,
  type GetProjectStateResult,
  type ProposePlanResult,
  type ReviewDeliveryResult
} from '../bot/management-tools'
import { AdeStore } from '../db/store'

// ==================== 首轮六个管理工具（SPEC V1.1 §7.6） ====================

let store: AdeStore
let projectId: string
let accountId: string
let tempDir: string
let seq = 0

function assetPath(name: string, content: string): { path: string; sha256: string } {
  seq += 1
  const path = join(tempDir, `${seq}-${name}`)
  writeFileSync(path, content, 'utf-8')
  return {
    path,
    sha256: createHash('sha256').update(readFileSync(path)).digest('hex')
  }
}

function createAsset(input: {
  kind?: Asset['kind']
  name?: string
  content?: string
  taskId?: string | null
  verificationStatus?: Asset['verificationStatus']
  outputLabel?: string
}): Asset {
  const content = input.content ?? 'asset content'
  const file = assetPath(input.name ?? 'asset.md', content)
  return store.createAsset({
    projectId,
    kind: input.kind ?? 'document',
    taskId: input.taskId ?? null,
    filePath: file.path,
    sha256: file.sha256,
    verificationStatus: input.verificationStatus ?? 'verified',
    outputLabel: input.outputLabel ?? null,
    metadataJson: '{}'
  })
}

function stateSnapshot(): Record<string, number> {
  const tables = [
    'tasks',
    'objectives',
    'key_results',
    'project_memory',
    'approvals',
    'assets',
    'publish_records',
    'cost_entries',
    'audit_logs',
    'sprints',
    'sprint_snapshots'
  ]
  const result: Record<string, number> = {}
  for (const table of tables) {
    const row = store.db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get() as { cnt: number }
    result[table] = Number(row.cnt)
  }
  return result
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'ade-management-tools-'))
  store = new AdeStore(':memory:')
  projectId = store.createProject({
    name: '管理工具项目',
    category: '解压玩具',
    budgetDailyUsd: 50,
    budgetMonthlyUsd: 500
  }).id
  accountId = store.createAccountTrack({
    projectId,
    name: 'X 主号',
    platform: 'x',
    accountKind: 'x_profile',
    stage: 'warmup'
  }).id
})

afterEach(() => {
  store.close()
  rmSync(tempDir, { recursive: true, force: true })
})

function budget(max = 6) {
  return createManagementToolBudget(max)
}

describe('get_project_state 与 search_resources', () => {
  it('get_project_state 返回八层上下文，可选附带中文渲染文本；search_resources 命中资源索引', () => {
    const task = store.createTask({
      projectId,
      title: '拆解爆款脚本',
      taskType: 'research',
      agentRole: 'research'
    })
    createAsset({ name: 'brief.md', content: '脚本拆解产物', outputLabel: '脚本拆解产物' })

    const state = executeManagementTool('get_project_state', { includeText: true }, {
      store,
      projectId,
      budget: budget()
    })
    expect(state.ok).toBe(true)
    expect(state.receipt).toMatchObject({ toolId: 'get_project_state', status: 'ok', actionCount: 1 })
    const result = (state as { result: GetProjectStateResult }).result
    expect(result.context.business.project.name).toBe('管理工具项目')
    expect(result.text).toContain('【业务】')
    expect(result.text).toContain('【约束】')

    const search = executeManagementTool(
      'search_resources',
      { query: '脚本', kinds: ['task', 'artifact'] },
      { store, projectId, budget: budget() }
    )
    expect(search.ok).toBe(true)
    const found = (search as { result: SearchResourcesResult }).result
    expect(found.items.some((item) => item.kind === 'task' && item.id === task.id)).toBe(true)
    expect(found.items.some((item) => item.kind === 'artifact')).toBe(true)
  })

  it('search_resources 支持能力与工具检索，并按 limit 标记截断', () => {
    const result = executeManagementTool(
      'search_resources',
      { query: 'generic', kinds: ['capability', 'tool'], limit: 1 },
      { store, projectId, budget: budget() }
    )
    const found = (result as { ok: true; result: SearchResourcesResult }).result
    expect(result.ok).toBe(true)
    expect(found.items).toHaveLength(1)
    expect(found.total).toBeGreaterThan(1)
    expect(found.truncated).toBe(true)
    expect(found.truncationNote).toContain('没有带')
  })
})

describe('query_metrics 指标粒度', () => {
  it('账号级不需要发布记录；内容级（带 platformVideoId）必须关联已登记发布内容', () => {
    const task = store.createTask({
      projectId,
      title: '已发布内容',
      taskType: 'publish',
      agentRole: 'channel_x'
    })
    const publishedAt = '2026-12-02T00:00:00.000Z'
    store.db
      .prepare(
        `INSERT INTO publish_records (
          id, project_id, task_id, account_track_id, platform, platform_content_id,
          published_url, source, registered_by, published_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, 'manual_registration', 'user', ?, ?)`
      )
      .run('pub-1', projectId, task.id, accountId, 'x', 'vid-1', publishedAt, publishedAt)

    store.insertMetricSnapshot({
      accountTrackId: accountId,
      capturedAt: '2026-12-02T00:00:00.000Z',
      observedDate: '2026-12-02',
      views: 100,
      followers: 20
    })
    store.insertMetricSnapshot({
      accountTrackId: accountId,
      platformVideoId: 'vid-1',
      capturedAt: '2026-12-02T00:00:00.000Z',
      observedDate: '2026-12-02',
      views: 30
    })

    const accountLevel = executeManagementTool(
      'query_metrics',
      { granularity: 'account', accountTrackId: accountId },
      { store, projectId, budget: budget() }
    )
    expect(accountLevel.ok).toBe(true)
    const accountResult = (accountLevel as { result: QueryMetricsResult }).result
    expect(accountResult.contentPublished).toBeNull()
    expect(accountResult.metrics).toHaveLength(1)
    expect(accountResult.metrics[0]).toMatchObject({ platformVideoId: null, views: 100, followers: 20 })

    const contentLevel = executeManagementTool(
      'query_metrics',
      { granularity: 'content', accountTrackId: accountId, platformVideoId: 'vid-1' },
      { store, projectId, budget: budget() }
    )
    expect(contentLevel.ok).toBe(true)
    const contentResult = (contentLevel as { result: QueryMetricsResult }).result
    expect(contentResult.contentPublished).toBe(true)
    expect(contentResult.metrics).toHaveLength(1)
    expect(contentResult.metrics[0]).toMatchObject({ platformVideoId: 'vid-1', views: 30 })
    expect(contentResult.metrics[0].accountName).toBe('X 主号')

    const allLevel = executeManagementTool(
      'query_metrics',
      { granularity: 'all', accountTrackId: accountId },
      { store, projectId, budget: budget() }
    )
    expect((allLevel as { result: QueryMetricsResult }).result.metrics).toHaveLength(2)

    const unregistered = executeManagementTool(
      'query_metrics',
      { platformVideoId: 'vid-not-registered' },
      { store, projectId, budget: budget() }
    )
    expect(unregistered.ok).toBe(false)
    if (!unregistered.ok) {
      expect(unregistered.code).toBe(MANAGEMENT_TOOL_ERROR_CODES.CONTENT_METRIC_UNPUBLISHED)
      expect(unregistered.error).toContain('已登记的发布内容')
    }
  })

  it('query_metrics 支持日期范围、limit 截断与归属校验', () => {
    store.insertMetricSnapshot({
      accountTrackId: accountId,
      capturedAt: '2026-12-01T00:00:00.000Z',
      observedDate: '2026-12-01',
      views: 10
    })
    store.insertMetricSnapshot({
      accountTrackId: accountId,
      capturedAt: '2026-12-03T00:00:00.000Z',
      observedDate: '2026-12-03',
      views: 30
    })

    const limited = executeManagementTool(
      'query_metrics',
      { granularity: 'account', accountTrackId: accountId, limit: 1 },
      { store, projectId, budget: budget() }
    )
    const result = (limited as { result: QueryMetricsResult }).result
    expect(result.total).toBe(2)
    expect(result.metrics).toHaveLength(1)
    expect(result.metrics[0].observedDate).toBe('2026-12-03')
    expect(result.truncated).toBe(true)
    expect(result.truncationNote).toContain('更早的没有带')

    const ranged = executeManagementTool(
      'query_metrics',
      { accountTrackId: accountId, start: '2026-12-02', end: '2026-12-04' },
      { store, projectId, budget: budget() }
    )
    expect((ranged as { result: QueryMetricsResult }).result.metrics).toHaveLength(1)

    const otherAccount = executeManagementTool(
      'query_metrics',
      { accountTrackId: 'acc-missing' },
      { store, projectId, budget: budget() }
    )
    expect(otherAccount.ok).toBe(false)
    if (!otherAccount.ok) {
      expect(otherAccount.code).toBe(MANAGEMENT_TOOL_ERROR_CODES.ACCOUNT_NOT_FOUND)
    }
  })
})

describe('read_artifact 已验收门禁与来源标注', () => {
  it('未验收产物被拒绝；导入素材可读但标明来源；已验收任务产出正常读取', () => {
    const pendingTask = store.createTask({
      projectId,
      title: '未完成上游',
      taskType: 'general',
      agentRole: 'coordinator'
    })
    const unaccepted = createAsset({ taskId: pendingTask.id, content: '草稿正文' })

    const rejected = executeManagementTool(
      'read_artifact',
      { artifactId: unaccepted.id },
      { store, projectId, budget: budget() }
    )
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) {
      expect(rejected.code).toBe(MANAGEMENT_TOOL_ERROR_CODES.ARTIFACT_NOT_ACCEPTED)
      expect(rejected.details?.rejectionReason).toBe('ARTIFACT_PRODUCER_NOT_DONE')
    }

    const imported = createAsset({ taskId: null, name: 'material.md', content: '导入素材正文' })
    const importedRead = executeManagementTool(
      'read_artifact',
      { artifactId: imported.id },
      { store, projectId, budget: budget() }
    )
    expect(importedRead.ok).toBe(true)
    const importedResult = (importedRead as { result: ReadArtifactResult }).result
    expect(importedResult.type).toBe('text')
    if (importedResult.type === 'text') {
      expect(importedResult.content).toBe('导入素材正文')
      expect(importedResult.artifact.origin).toBe('imported_asset')
      expect(importedResult.artifact.originLabel).toContain('导入素材')
      expect(importedResult.artifact.candidateStatus).toBe('accepted')
    }

    const doneTask = store.createTask({
      projectId,
      title: '已完成上游',
      taskType: 'general',
      agentRole: 'coordinator',
      execution: genericDocumentExecution()
    })
    const accepted = createAsset({ taskId: doneTask.id, name: 'out.txt', kind: 'text', content: '已验收正文' })
    store.updateTask({ taskId: doneTask.id, targetArtifactId: accepted.id, actor: 'user' })
    store.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(doneTask.id)

    const acceptedRead = executeManagementTool(
      'read_artifact',
      { artifactId: accepted.id },
      { store, projectId, budget: budget() }
    )
    expect(acceptedRead.ok).toBe(true)
    const acceptedResult = (acceptedRead as { result: ReadArtifactResult }).result
    expect(acceptedResult.type).toBe('text')
    if (acceptedResult.type === 'text') {
      expect(acceptedResult.content).toBe('已验收正文')
      expect(acceptedResult.artifact.origin).toBe('task_output')
    }
  })

  it('review 态任务的待验收候选可只读质检并标注 pending_review；非当前候选仍拒绝', () => {
    const reviewTask = store.createTask({
      projectId,
      title: '待验收调研简报',
      taskType: 'research',
      agentRole: 'research',
      execution: genericDocumentExecution()
    })
    const candidate = createAsset({ taskId: reviewTask.id, name: 'brief.txt', kind: 'text', content: '候选正文' })
    store.updateTask({ taskId: reviewTask.id, targetArtifactId: candidate.id, actor: 'user' })
    store.db.prepare("UPDATE tasks SET status = 'review' WHERE id = ?").run(reviewTask.id)

    const read = executeManagementTool(
      'read_artifact',
      { artifactId: candidate.id },
      { store, projectId, budget: budget() }
    )
    expect(read.ok).toBe(true)
    const result = (read as { result: ReadArtifactResult }).result
    expect(result.type).toBe('text')
    if (result.type === 'text') {
      expect(result.content).toBe('候选正文')
      expect(result.artifact.candidateStatus).toBe('pending_review')
      expect(result.artifact.origin).toBe('task_output')
      expect(result.artifact.originLabel).toContain('待验收候选')
    }

    // 候选读取仅限当前 targetArtifactId：同一任务的非当前产物仍按未验收拒绝
    const sibling = createAsset({ taskId: reviewTask.id, name: 'other.txt', kind: 'text', content: '兄弟产物' })
    const siblingRead = executeManagementTool(
      'read_artifact',
      { artifactId: sibling.id },
      { store, projectId, budget: budget() }
    )
    expect(siblingRead.ok).toBe(false)
    if (!siblingRead.ok) {
      expect(siblingRead.code).toBe(MANAGEMENT_TOOL_ERROR_CODES.ARTIFACT_NOT_ACCEPTED)
    }
  })

  it('多产物 review 态任务：同次成功 Run 的必填兄弟产物可只读质检并标 pending_review，旧 Run 或非必填产物仍拒绝', () => {
    const multiTask = store.createTask({
      projectId,
      title: '多产物待验收任务',
      taskType: 'research',
      agentRole: 'research',
      execution: {
        ...genericDocumentExecution(),
        expectedOutputs: [
          { key: 'report', kind: 'text', required: true, acceptanceCriteria: ['完整报告'] },
          { key: 'checklist', kind: 'text', required: true, acceptanceCriteria: ['完整核对清单'] },
          { key: 'notes', kind: 'text', required: false, acceptanceCriteria: ['可选草稿'] }
        ]
      }
    })
    const oldRun = store.createAgentRun({
      projectId,
      taskId: multiTask.id,
      agentRole: 'research',
      runtimeId: 'local_builtin'
    })
    store.updateAgentRun(oldRun.id, { status: 'succeeded' })

    const currentRun = store.createAgentRun({
      projectId,
      taskId: multiTask.id,
      agentRole: 'research',
      runtimeId: 'local_builtin'
    })
    const createRunAsset = (name: string, content: string, runId: string, outputKey: string): Asset => {
      const file = assetPath(name, content)
      return store.createAsset({
        projectId,
        taskId: multiTask.id,
        runId,
        kind: 'text',
        filePath: file.path,
        sha256: file.sha256,
        verificationStatus: 'verified',
        metadataJson: JSON.stringify({ outputKey })
      })
    }
    const primary = createRunAsset('multi-report.txt', '主报告正文', currentRun.id, 'report')
    const requiredSibling = createRunAsset('multi-checklist.txt', '必填核对清单正文', currentRun.id, 'checklist')
    const optionalSibling = createRunAsset('multi-notes.txt', '可选草稿', currentRun.id, 'notes')
    const staleSibling = createRunAsset('multi-old-checklist.txt', '旧运行产物', oldRun.id, 'checklist')
    store.updateAgentRun(currentRun.id, {
      status: 'succeeded',
      artifactIds: [primary.id, requiredSibling.id, optionalSibling.id]
    })
    store.updateTask({ taskId: multiTask.id, targetArtifactId: primary.id, actor: 'user' })
    store.db.prepare("UPDATE tasks SET status = 'review' WHERE id = ?").run(multiTask.id)

    // 主产物与同次成功 Run 的必填兄弟产物均可读且标 pending_review
    for (const [assetId, expectedContent] of [
      [primary.id, '主报告正文'],
      [requiredSibling.id, '必填核对清单正文']
    ] as const) {
      const read = executeManagementTool('read_artifact', { artifactId: assetId }, { store, projectId, budget: budget() })
      expect(read.ok).toBe(true)
      const result = (read as { result: ReadArtifactResult }).result
      expect(result.type).toBe('text')
      if (result.type === 'text') {
        expect(result.content).toBe(expectedContent)
        expect(result.artifact.candidateStatus).toBe('pending_review')
      }
    }

    // 非必填兄弟产物与旧 Run 兄弟产物仍被拒绝
    for (const rejectedId of [optionalSibling.id, staleSibling.id]) {
      const read = executeManagementTool('read_artifact', { artifactId: rejectedId }, { store, projectId, budget: budget() })
      expect(read.ok).toBe(false)
      if (!read.ok) {
        expect(read.code).toBe(MANAGEMENT_TOOL_ERROR_CODES.ARTIFACT_NOT_ACCEPTED)
      }
    }
  })

  it('文本产物支持分块读取与越界拒绝', () => {
    const asset = createAsset({ name: 'long.txt', kind: 'text', content: '0123456789' })
    const chunk = executeManagementTool(
      'read_artifact',
      { artifactId: asset.id, offset: 0, maxBytes: 4 },
      { store, projectId, budget: budget() }
    )
    expect(chunk.ok).toBe(true)
    const chunkResult = (chunk as { result: ReadArtifactResult }).result
    expect(chunkResult.type).toBe('text')
    if (chunkResult.type === 'text') {
      expect(chunkResult.content).toBe('0123')
      expect(chunkResult.eof).toBe(false)
      expect(chunkResult.nextOffset).toBe(4)
      expect(chunkResult.truncatedByBytes).toBe(true)
    }

    const outOfRange = executeManagementTool(
      'read_artifact',
      { artifactId: asset.id, offset: 99 },
      { store, projectId, budget: budget() }
    )
    expect(outOfRange.ok).toBe(false)
    if (!outOfRange.ok) {
      expect(outOfRange.code).toBe(MANAGEMENT_TOOL_ERROR_CODES.ARTIFACT_READ_OUT_OF_RANGE)
    }
  })

  it('媒体产物不返回正文，只返回宿主核验的证据引用', () => {
    const media = createAsset({
      kind: 'generated_video',
      name: 'final.mp4',
      content: 'not-real-video-bytes',
      verificationStatus: 'verified'
    })
    const read = executeManagementTool(
      'read_artifact',
      { artifactId: media.id },
      { store, projectId, budget: budget() }
    )
    expect(read.ok).toBe(true)
    const result = (read as { result: ReadArtifactResult }).result
    expect(result.type).toBe('media')
    if (result.type === 'media') {
      expect(result.content).toBeNull()
      expect(result.evidence).toMatchObject({
        hostVerified: true,
        verificationStatus: 'verified',
        sha256: media.sha256,
        evidenceRef: `artifact:${media.id}@v${media.versionNo}`
      })
      expect(result.evidence.note).toContain('媒体产物不返回正文')
    }
  })
})

describe('propose_plan 与 review_delivery 只产出提案记录', () => {
  it('propose_plan 返回提案记录，不修改任何表的数据', () => {
    const before = stateSnapshot()
    const response = executeManagementTool(
      'propose_plan',
      {
        summary: '七天测品计划',
        strategy: '先做三条低成片测试',
        items: [
          {
            key: 't1',
            title: '写首条脚本',
            deliverable: '一份脚本',
            description: '围绕核心卖点写 3 条开场钩子',
            taskType: 'content',
            agentRole: 'creative'
          }
        ]
      },
      { store, projectId, budget: budget() }
    )
    expect(response.ok).toBe(true)
    const result = (response as { result: ProposePlanResult }).result
    expect(result.proposal).toMatchObject({
      kind: 'propose_plan',
      status: 'proposed',
      projectId,
      applied: false
    })
    expect(result.proposal.proposalId).toMatch(/^plan_prop_/)
    expect(result.proposal.payload.items[0]).toMatchObject({
      key: 't1',
      accountTrackId: null,
      skills: [],
      estimatedCostUsd: 0,
      requiresHumanConfirm: false
    })
    expect(result.note).toContain('仅提案')
    expect(stateSnapshot()).toEqual(before)
  })

  it('review_delivery 只生成提案，不改变任务状态；非法参数被拒绝且不写状态', () => {
    const task = store.createTask({
      projectId,
      title: '待验收任务',
      taskType: 'general',
      agentRole: 'coordinator'
    })
    store.db.prepare("UPDATE tasks SET status = 'review' WHERE id = ?").run(task.id)
    const before = stateSnapshot()

    const response = executeManagementTool(
      'review_delivery',
      { taskId: task.id, decision: 'rework', feedback: '开场三秒不够抓人' },
      { store, projectId, budget: budget() }
    )
    expect(response.ok).toBe(true)
    const result = (response as { result: ReviewDeliveryResult }).result
    expect(result.proposal).toMatchObject({
      kind: 'review_delivery',
      status: 'proposed',
      targetRef: task.id,
      applied: false,
      payload: { taskId: task.id, decision: 'rework', feedback: '开场三秒不够抓人' }
    })
    expect(store.getTask(task.id)?.status).toBe('review')
    expect(stateSnapshot()).toEqual(before)

    const invalidDecision = executeManagementTool(
      'review_delivery',
      { taskId: task.id, decision: 'maybe', feedback: 'x' },
      { store, projectId, budget: budget() }
    )
    expect(invalidDecision.ok).toBe(false)
    if (!invalidDecision.ok) {
      expect(invalidDecision.code).toBe(MANAGEMENT_TOOL_ERROR_CODES.INVALID_INPUT)
    }

    const missingTask = executeManagementTool(
      'review_delivery',
      { taskId: 'task-missing', decision: 'accept', feedback: '' },
      { store, projectId, budget: budget() }
    )
    expect(missingTask.ok).toBe(false)
    if (!missingTask.ok) {
      expect(missingTask.code).toBe(MANAGEMENT_TOOL_ERROR_CODES.TASK_NOT_FOUND)
    }
    expect(stateSnapshot()).toEqual(before)
  })
})

describe('参数校验、未知工具与动作预算', () => {
  it('非法参数、未知工具被拒绝并返回回执', () => {
    const cases: Array<{ toolId: string; input: unknown }> = [
      { toolId: 'get_project_state', input: { unexpected: true } },
      { toolId: 'query_metrics', input: { limit: 0 } },
      { toolId: 'query_metrics', input: { start: '2026/12/01' } },
      { toolId: 'search_resources', input: { query: '' } },
      { toolId: 'read_artifact', input: {} },
      { toolId: 'propose_plan', input: { summary: '空计划', items: [] } },
      {
        toolId: 'propose_plan',
        input: {
          summary: '角色非法',
          items: [
            {
              key: 't1',
              title: 'x',
              deliverable: 'y',
              description: 'z',
              taskType: 'content',
              agentRole: 'not_a_role'
            }
          ]
        }
      },
      { toolId: 'review_delivery', input: { taskId: 't1', decision: 'accept' } }
    ]
    for (const item of cases) {
      const result = executeManagementTool(item.toolId, item.input, {
        store,
        projectId,
        budget: budget()
      })
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.code).toBe(MANAGEMENT_TOOL_ERROR_CODES.INVALID_INPUT)
        expect(result.receipt.status).toBe('rejected')
      }
    }

    const unknown = executeManagementTool('drop_database', {}, { store, projectId, budget: budget() })
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) {
      expect(unknown.code).toBe(MANAGEMENT_TOOL_ERROR_CODES.UNKNOWN_TOOL)
      expect(unknown.receipt.status).toBe('rejected')
    }
  })

  it('动作预算计数与耗尽：校验失败的调用不扣预算，成功调用扣预算并耗尽后拒绝', () => {
    const shared = budget(2)
    const invalid = executeManagementTool('query_metrics', { limit: 0 }, {
      store,
      projectId,
      budget: shared
    })
    expect(invalid.ok).toBe(false)
    expect(shared.toolActions).toBe(0)
    expect(invalid.receipt.actionCount).toBe(0)

    const first = executeManagementTool('get_project_state', {}, { store, projectId, budget: shared })
    expect(first.ok).toBe(true)
    expect(first.receipt).toMatchObject({
      status: 'ok',
      actionCount: 1,
      maxActions: 2,
      remainingActions: 1
    })
    expect(shared.toolActions).toBe(1)

    const second = executeManagementTool('search_resources', { query: 'x' }, {
      store,
      projectId,
      budget: shared
    })
    expect(second.ok).toBe(true)
    expect(shared.toolActions).toBe(2)
    expect(second.receipt.remainingActions).toBe(0)

    const exhausted = executeManagementTool('get_project_state', {}, {
      store,
      projectId,
      budget: shared
    })
    expect(exhausted.ok).toBe(false)
    if (!exhausted.ok) {
      expect(exhausted.code).toBe(MANAGEMENT_TOOL_ERROR_CODES.BUDGET_EXHAUSTED)
      expect(exhausted.receipt.status).toBe('rejected')
      expect(exhausted.receipt.actionCount).toBe(2)
    }
    expect(shared.toolActions).toBe(2)
  })
})
