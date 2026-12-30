/**
 * 05D D3 · D3-2：从落库输出登记真实资产（05D 规格 §5 第 2–4 条）＋ MW09（登记前后中断、重投通知）。
 *
 * 登记只读 workflow_item_outputs 里已落库的输出：文本 / JSON 由宿主规范化写入受控目录，
 * 资产行、运行交付表的回填与任务的目标产物在同一个事务里提交；同一候选重放只登记一次
 * （唯一键 + 内容摘要），同键不同摘要报冲突；中途崩溃不留可签收的空资产，孤儿暂存可清理；
 * 资产登记失败可以幂等重试，重试路径上 Agent 调用次数为 0。
 * 多产物用测试里手工构造的 Kit（两个 agent 步骤、两个必需输出）测：清单为主交付、逐项关联真实资产。
 * 全程零 Agent 调用（这一层根本没有驱动）。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseProposedExecution } from '../../shared/execution'
import { buildKitCatalog, type KitCatalog } from '../workflow/kit-catalog'
import { canonicalJson, digestOf } from '../workflow/canonical'
import {
  listWorkflowItemOutputs,
  persistWorkflowItemOutputs,
  registerWorkflowRun,
  updateWorkflowItemState
} from '../db/workflow-runs'
import { AdeStore } from '../db/store'
import { workflowAcceptanceRejectionReason } from '../db/task-lifecycle'
import { deliveryRejectionReason } from '../acceptance/content-acceptance'
import {
  cleanupWorkflowOutputStaging,
  registerWorkflowDeliverables,
  workflowOutputsDir,
  workflowRunDirName
} from '../executor/workflow-deliverables'
import { builtinKitCatalog } from '../kits'
import { WORKFLOW_KIT_EXECUTOR_ID } from '../../shared/execution-contract'

const tempDirs: string[] = []

beforeEach(() => {
  tempDirs.push(mkdtempSync(join(tmpdir(), 'tk-05d-d3-deliverables-')))
})

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

const LITERAL = '材料 A 第 1 页：样本组共 20 人。'
const REPORT = '简报：「样本组共 20 人」，出处见材料 A 第 1 页。'

function baseExecution(
  expectedOutputs: Array<{ key: string; kind: 'text' | 'structured_data'; required: boolean; acceptanceCriteria: string[] }>,
  kitId = 'research-report',
  inputs: Record<string, string> = { source: LITERAL }
) {
  const parsed = parseProposedExecution({
    mode: 'builtin',
    executorId: 'workflow_kit',
    inputArtifactIds: [],
    expectedOutputs,
    workflow: {
      method: { source: 'kit', kitId, version: '1.0.0' },
      bindings: Object.fromEntries(Object.entries(inputs).map(([key, value]) => [key, { from: 'literal', value }])),
      selectionReason: '测试：复用固定 Kit'
    }
  }, { skillIds: [] })
  if ('error' in parsed) throw new Error(parsed.error)
  return parsed.execution
}

interface Rig {
  readonly store: AdeStore
  readonly dataDir: string
  readonly taskId: string
  readonly runId: string
  readonly itemId: string
  /** 登记交付（当前落库输出 → 资产）。 */
  readonly register: () => ReturnType<typeof registerWorkflowDeliverables>
  readonly outputsDir: string
}

/** 摆好「运行成功 + 输出已落库」的现场，返回登记入口。 */
function rig(options: {
  report?: string
  expectedOutputs?: Array<{ key: string; kind: 'text' | 'structured_data'; required: boolean }>
  kit?: Record<string, unknown>
  inputs?: Record<string, string>
  catalogChecks?: Record<string, readonly string[]>
} = {}): Rig {
  const withCriteria = (options.expectedOutputs ?? [{ key: 'report', kind: 'text' as const, required: true }]).map(
    (output) => ({ ...output, acceptanceCriteria: [] })
  )
  const dir = tempDirs[tempDirs.length - 1]!
  const dataDir = join(dir, 'host-data')
  const store = new AdeStore(':memory:')
  const project = store.createProject({ name: 'D3 交付登记', category: 'SaaS' })
  const expected = withCriteria
  const kitId = typeof options.kit?.id === 'string' ? options.kit.id : 'research-report'
  const task = store.createTask({
    projectId: project.id,
    title: '交付登记任务',
    taskType: 'general',
    agentRole: 'research',
    execution: baseExecution(expected, kitId, options.inputs)
  })
  const kit = (options.kit ?? {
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
  }) as Record<string, unknown>
  const catalog: KitCatalog = buildKitCatalog([
    { kit, source: 'test', ...(options.catalogChecks ? { checks: options.catalogChecks } : {}) }
  ])
  const itemId = 'item-d3craft000000000000000'
  const runId = `${project.id}:${kitId}:${task.id}:run-1`
  const registered = registerWorkflowRun(store, {
    id: runId,
    projectId: project.id,
    taskId: task.id,
    requestId: `${runId}:req`,
    requestDigest: `digest-${runId}`,
    kitId,
    kitVersion: '1.0.0',
    planHash: 'd3-deliverables-plan',
    revision: 1,
    leaseOwner: 'd3-test',
    kit: kit as never,
    items: [{ itemId, input: options.inputs ?? { source: LITERAL } }],
    modelConfig: null,
    budget: null,
    confirmed: { planHash: 'd3-deliverables-plan' } as never,
    goal: task.title
  })
  if (!registered.ok) throw new Error('运行应当能登记')
  // 摆好的现场：条目已经完成（真实链路里由协调器结算写穿）
  for (const item of store.listWorkflowItems(runId)) {
    updateWorkflowItemState(store, runId, item.itemId, 'completed')
  }
  const report = options.report ?? REPORT
  persistWorkflowItemOutputs(store, runId, 1, itemId, [
    { outputKey: 'report', portSchema: 'string', sha256: digestOf(report), byteLength: canonicalJson(report).length, valueJson: canonicalJson(report) }
  ])
  return {
    store,
    dataDir,
    taskId: task.id,
    runId,
    itemId,
    outputsDir: workflowOutputsDir(dataDir, runId),
    register: () => {
      const current = store.getTask(task.id)!
      const run = store.getWorkflowRun(runId)!
      return registerWorkflowDeliverables(store, current, run, { dataDir, catalog })
    }
  }
}

describe('05D D3 · D3-2 从落库输出登记真实资产', () => {
  it('登记一份文本交付：规范化文件、资产 metadata、运行交付表回填、目标产物都对得上', () => {
    const rig1 = rig()
    try {
      const outcome = rig1.register()
      expect(outcome.ok).toBe(true)
      expect(outcome.reason).toBeNull()
      expect(outcome.assets).toHaveLength(1)
      const asset = outcome.assets[0]!
      // 文件规范化：文本写进受控目录，内容带换行结尾，字节非空
      expect(asset.filePath.startsWith(rig1.outputsDir)).toBe(true)
      expect(existsSync(asset.filePath)).toBe(true)
      expect(readFileSync(asset.filePath, 'utf8')).toBe(`${REPORT}\n`)
      // 资产行：本任务名下、run 外键留空（WorkflowRunId 与 AgentRunId 是不同标识）、待人工核验
      expect(asset.taskId).toBe(rig1.taskId)
      expect(asset.runId).toBeNull()
      expect(asset.kind).toBe('text')
      expect(asset.versionNo).toBe(1)
      expect(asset.verificationStatus).toBe('pending_verification')
      const metadata = JSON.parse(asset.metadataJson) as Record<string, unknown>
      expect(metadata).toMatchObject({
        outputKey: 'report',
        outputKind: 'text',
        executorId: WORKFLOW_KIT_EXECUTOR_ID,
        workflowRunId: rig1.runId,
        revision: 1,
        itemId: rig1.itemId
      })
      // 运行交付表回填：候选版本与 assetId 都记在运行交付这一侧
      const [row] = listWorkflowItemOutputs(rig1.store, rig1.runId)
      expect(row).toMatchObject({ assetId: asset.id, assetVersion: 1 })
      // 目标产物 = 主交付
      expect(rig1.store.getTask(rig1.taskId)!.targetArtifactId).toBe(asset.id)
    } finally {
      rig1.store.close()
    }
  })

  it('同一候选重放只登记一次：不建第二份资产，回填不覆盖，目标产物不变', () => {
    const rig1 = rig()
    try {
      const first = rig1.register()
      expect(first).toMatchObject({ ok: true, registered: 1, reused: 0 })
      const replay = rig1.register()
      expect(replay).toMatchObject({ ok: true, registered: 0, reused: 1 })
      const rows = rig1.store.db.prepare('SELECT COUNT(*) AS n FROM assets').get() as { n: number }
      expect(rows.n).toBe(1)
      expect(rig1.store.getTask(rig1.taskId)!.targetArtifactId).toBe(first.assets[0]!.id)
    } finally {
      rig1.store.close()
    }
  })

  it('输出目录名是文件名安全的：运行编号里的冒号不进目录名，不同的运行得到不同的目录', () => {
    const runId = 'proj_abc123:research-report:deadbeefcafe'
    const first = workflowRunDirName(runId)
    expect(first).toMatch(/^[A-Za-z0-9._-]+$/)
    expect(first).not.toContain(':')
    expect(workflowRunDirName(runId)).toBe(first)
    expect(workflowRunDirName('proj_abc123:research-report:deadbeefcaf0')).not.toBe(first)
    // 编号很长、清洗后截断的前缀相同时靠摘要区分
    const longA = `proj:${'x'.repeat(200)}:a`
    const longB = `proj:${'x'.repeat(200)}:b`
    expect(workflowRunDirName(longA)).not.toBe(workflowRunDirName(longB))
    // 只是拼路径，不建目录
    expect(existsSync(workflowOutputsDir('/nonexistent', runId))).toBe(false)
  })

  it('输出名清洗后撞名：两份都不登记，原因点名两个输出名，不留下和磁盘对不上的资产', () => {
    // 契约校验本来不允许输出键带路径分隔符；这里先合法建任务、再改库绕过校验，核对登记这一侧自己挡不挡
    const rig1 = rig()
    try {
      const first = '斜杠那份'
      const second = '下划线那份'
      const execution = rig1.store.getTask(rig1.taskId)!.execution as unknown as Record<string, unknown>
      rig1.store.db.prepare('UPDATE tasks SET execution_json = ? WHERE id = ?').run(
        JSON.stringify({
          ...execution,
          expectedOutputs: [
            { key: 're/port', kind: 'text', required: true, acceptanceCriteria: [] },
            { key: 're_port', kind: 'text', required: true, acceptanceCriteria: [] }
          ]
        }),
        rig1.taskId
      )
      rig1.store.db.prepare('DELETE FROM workflow_item_outputs WHERE run_id = ?').run(rig1.runId)
      persistWorkflowItemOutputs(rig1.store, rig1.runId, 1, rig1.itemId, [
        { outputKey: 're/port', portSchema: 'string', sha256: digestOf(first), byteLength: canonicalJson(first).length, valueJson: canonicalJson(first) },
        { outputKey: 're_port', portSchema: 'string', sha256: digestOf(second), byteLength: canonicalJson(second).length, valueJson: canonicalJson(second) }
      ])
      const outcome = rig1.register()
      expect(outcome.ok).toBe(false)
      if (!outcome.ok) {
        expect(outcome.reason).toContain('re/port')
        expect(outcome.reason).toContain('re_port')
        expect(outcome.reason).toContain('同一个交付文件名')
      }
      // 一份资产都没建、一行都没回填，也没有写下任何文件
      expect(listWorkflowItemOutputs(rig1.store, rig1.runId).every((row) => row.assetId === null)).toBe(true)
      expect(rig1.store.db.prepare('SELECT COUNT(*) AS n FROM assets WHERE task_id = ?').get(rig1.taskId)).toEqual({ n: 0 })
      expect(existsSync(rig1.outputsDir)).toBe(false)
    } finally {
      rig1.store.close()
    }
  })

  it('MW09 · 资产提交时中断：事务整体回滚，无悬空成功；重试登记成功且 Agent 调用为 0 次', () => {
    const rig1 = rig()
    try {
      const store = rig1.store
      const original = store.createAsset.bind(store)
      let failures = 1
      // 模拟「资产行写入中途崩溃」：第一次 createAsset 抛错
      ;(store as unknown as { createAsset: unknown }).createAsset = (input: Parameters<typeof original>[0]) => {
        if (failures > 0) {
          failures -= 1
          throw new Error('模拟：资产登记中断')
        }
        return original(input)
      }
      const interrupted = rig1.register()
      expect(interrupted.ok).toBe(false)
      expect(interrupted.reason).toContain('资产登记中断')
      // 无悬空成功：没有资产、没有回填、没有目标产物；条目状态仍是 completed（运行本身成功了）
      expect(store.db.prepare('SELECT COUNT(*) AS n FROM assets').get()).toMatchObject({ n: 0 })
      expect(listWorkflowItemOutputs(store, rig1.runId).every((row) => row.assetId === null)).toBe(true)
      expect(store.getTask(rig1.taskId)!.targetArtifactId).toBeNull()
      // 暂存文件可能已经写出（孤儿），重试前可清理
      expect(cleanupWorkflowOutputStaging(store, store.getWorkflowRun(rig1.runId)!, rig1.outputsDir)).toBeGreaterThanOrEqual(0)
      // 重试登记：从落库输出幂等重建，全程没有 Agent 调用（这一层没有任何驱动）
      const retried = rig1.register()
      expect(retried).toMatchObject({ ok: true, registered: 1, reused: 0 })
      expect(retried.assets).toHaveLength(1)
      expect(listWorkflowItemOutputs(store, rig1.runId)[0]).toMatchObject({
        assetId: retried.assets[0]!.id,
        assetVersion: 1
      })
      expect(store.getTask(rig1.taskId)!.targetArtifactId).toBe(retried.assets[0]!.id)
    } finally {
      rig1.store.close()
    }
  })

  it('归属绑定：运行不属于这个任务时拒绝登记，不把交付挂到别的任务名下', () => {
    const rig1 = rig()
    try {
      const store = rig1.store
      // 别的任务也声明了同一份工作流执行（归属绑定守卫在声明核对之后）
      const stranger = store.createTask({
        projectId: store.listProjects()[0]!.id,
        title: '别的任务',
        taskType: 'general',
        agentRole: 'research',
        execution: baseExecution([{ key: 'report', kind: 'text', required: true, acceptanceCriteria: [] }])
      })
      const strangerRow = store.getTask(stranger.id)!
      const run = store.getWorkflowRun(rig1.runId)!
      const outcome = registerWorkflowDeliverables(store, strangerRow, run, { dataDir: rig1.dataDir })
      expect(outcome.ok).toBe(false)
      expect(outcome.reason).toContain('不属于任务')
      expect(store.db.prepare('SELECT COUNT(*) AS n FROM assets').get()).toMatchObject({ n: 0 })
    } finally {
      rig1.store.close()
    }
  })

  it('同键不同摘要报冲突：候选资产的内容摘要与落库候选不一致时拒绝登记', () => {
    const rig1 = rig()
    try {
      const first = rig1.register()
      expect(first.ok).toBe(true)
      // 直接改落库候选的摘要（只可能来自改库），再重放：资产摘要对不上 → 冲突
      rig1.store.db
        .prepare('UPDATE workflow_item_outputs SET sha256 = ? WHERE run_id = ?')
        .run(digestOf('另一份内容'), rig1.runId)
      const conflict = rig1.register()
      expect(conflict.ok).toBe(false)
      expect(conflict.reason).toContain('同键不同摘要报冲突')
      expect(conflict.reason).toContain('report')
      expect(conflict.reason).toContain(rig1.itemId)
    } finally {
      rig1.store.close()
    }
  })

  it('孤儿暂存清理：没有被任何回填资产行引用的文件删掉，引用中的交付文件保留', () => {
    const rig1 = rig()
    try {
      const outcome = rig1.register()
      expect(outcome.ok).toBe(true)
      const stray = join(rig1.outputsDir, 'stray--leftover.txt')
      writeFileSync(stray, '中断留下的暂存', 'utf8')
      const run = rig1.store.getWorkflowRun(rig1.runId)!
      const removed = cleanupWorkflowOutputStaging(rig1.store, run, rig1.outputsDir)
      expect(removed).toBe(1)
      expect(existsSync(stray)).toBe(false)
      expect(existsSync(outcome.assets[0]!.filePath)).toBe(true)
    } finally {
      rig1.store.close()
    }
  })

  it('输出检查在交付时执行：引用找不到的 report 被拦下，原因定位到条目与输出键', () => {
    const rig1 = rig({ report: '简报：没有保留任何出处的正文。', catalogChecks: { report: ['quotes.in_inputs'] } })
    try {
      const outcome = rig1.register()
      expect(outcome.ok).toBe(false)
      expect(outcome.reason).toContain('report')
      expect(outcome.reason).toContain(rig1.itemId)
      expect(outcome.reason).toContain('引用')
      // 没有登记任何资产，也没有目标产物
      expect(rig1.store.db.prepare('SELECT COUNT(*) AS n FROM assets').get()).toMatchObject({ n: 0 })
      expect(rig1.store.getTask(rig1.taskId)!.targetArtifactId).toBeNull()
    } finally {
      rig1.store.close()
    }
  })

  it.each([
    { passed: false, review: REPORT, rejection: 'reviewPassed' },
    { passed: true, review: '审稿：原文称「样本组共 88 人」。', rejection: 'quotes.in_inputs' },
    { passed: true, review: REPORT, rejection: null }
  ])('article Kit gates candidate registration ($rejection)', ({ passed, review, rejection }) => {
    const lookup = builtinKitCatalog().lookup('article-production', '1.0.0')
    if (lookup.status !== 'ok') throw new Error('Missing built-in article Kit')
    expect(lookup.summary.available).toBe(true)
    expect(lookup.summary.inputs).toEqual({ sourceMaterial: 'string', sourceEvidence: 'string' })
    expect(lookup.summary.effects).toEqual({ meteredTools: [], externalTools: [], agentDelegations: 3 })
    expect(lookup.kit.steps[2]).toMatchObject({ timeoutMs: 300000 })
    expect(lookup.kit.steps[2]?.in).toEqual({
      material: '$input.sourceMaterial', evidence: '$input.sourceEvidence', draft: 'draft.draft'
    })
    const sourceEvidence = JSON.stringify([{
      sourceId: 'source-a',
      canonicalUrl: 'https://example.com/research',
      retrievedAt: '2026-12-30T00:00:00Z',
      evidenceHash: createHash('sha256').update(LITERAL).digest('hex'),
      permission: 'own'
    }])
    const candidate = JSON.stringify({
      title: '如何阅读小样本报告',
      summary: '以样本规模说明结论边界。',
      bodyMarkdown: '研究共有 20 名参与者。这个样本不足以代表全部人群。',
      locale: 'zh-CN',
      sourceIds: ['source-a'],
      missingEvidence: []
    })
    const fixture = rig({
      kit: { ...lookup.kit },
      inputs: { sourceMaterial: LITERAL, sourceEvidence },
      expectedOutputs: [
        { key: 'articleCandidate', kind: 'text', required: true },
        { key: 'sourceReview', kind: 'text', required: true },
        { key: 'reviewPassed', kind: 'structured_data', required: true }
      ],
      catalogChecks: { sourceReview: ['quotes.in_inputs'] }
    })
    try {
      const { store, runId, itemId, taskId } = fixture
      store.db.prepare('DELETE FROM workflow_item_outputs WHERE run_id = ?').run(runId)
      const outputs = { articleCandidate: candidate, sourceReview: review, reviewPassed: passed }
      persistWorkflowItemOutputs(store, runId, 1, itemId, Object.entries(outputs).map(([outputKey, value]) => ({
        outputKey,
        portSchema: typeof value,
        sha256: digestOf(value),
        byteLength: Buffer.byteLength(canonicalJson(value)),
        valueJson: canonicalJson(value)
      })))
      const outcome = fixture.register()
      if (rejection === null) {
        expect(outcome).toMatchObject({ ok: true, registered: 3 })
        expect(outcome.assets.every((asset) => asset.verificationStatus === 'pending_verification')).toBe(true)
        expect(outcome.assets.map((asset) => asset.kind)).not.toContain('content_package')
        // Real desktop found that the generic table schema rejected the boolean proof.
        // Verify the canonical workflow gate can review it without weakening generic validation.
        const task = store.getTask(taskId)!
        const proof = outcome.assets.find(asset => asset.kind === 'structured_data')!
        expect(deliveryRejectionReason(task, proof)).toContain('结构化交付无法验收')
        expect(workflowAcceptanceRejectionReason(store, task)).toBeNull()
        writeFileSync(proof.filePath, 'false\n')
        expect(workflowAcceptanceRejectionReason(store, task)).toContain('哈希')
        writeFileSync(proof.filePath, 'true\n')
        expect(workflowAcceptanceRejectionReason(store, task)).toBeNull()
        store.transitionTask({ taskId, actor: 'user', toStatus: 'running' })
        store.transitionTask({ taskId, actor: 'bot', toStatus: 'review' })
        expect(store.getTask(taskId)?.status).toBe('review')

      } else {
        expect(outcome).toMatchObject({ ok: false, reason: expect.stringContaining(rejection) })
        expect(store.getTask(taskId)?.targetArtifactId).toBeNull()
      }
      expect(store.getTask(taskId)?.status).not.toBe('done')
      expect(store.db.prepare('SELECT COUNT(*) AS n FROM external_effect_operations').get()).toEqual({ n: 0 })
    } finally {
      fixture.store.close()
    }
  })

  it('多产物 Kit（手工构造）：清单为主交付、逐项关联真实资产，目标产物是第一个必需输出', () => {
    const dualKit = {
      id: 'dual-output',
      version: '1.0.0',
      inputs: { source: 'string' },
      steps: [
        {
          id: 'draft', type: 'agent', goal: '起草并保留出处。', requires: ['agent_session_execution'],
          in: { material: '$input.source' }, out: { body: 'string' }
        },
        {
          id: 'polish', type: 'agent', goal: '按草稿定稿。', requires: ['agent_session_execution'],
          in: { draft: 'draft.body' }, out: { final: 'string' }
        }
      ],
      outputs: { body: 'draft.body', final: 'polish.final' },
      acceptance: { required: ['body', 'final'], mustPass: [] }
    }
    const rig1 = rig({
      kit: dualKit,
      expectedOutputs: [
        { key: 'final', kind: 'text', required: true },
        { key: 'body', kind: 'text', required: true }
      ]
    })
    try {
      // 补上第二个输出的落库行（rig 只写了 report；多产物现场直接补）
      const body = '草稿：「样本组共 20 人」。'
      const final = '定稿：「样本组共 20 人」，出处见材料。'
      persistWorkflowItemOutputs(rig1.store, rig1.runId, 1, rig1.itemId, [
        { outputKey: 'final', portSchema: 'string', sha256: digestOf(final), byteLength: canonicalJson(final).length, valueJson: canonicalJson(final) },
        { outputKey: 'body', portSchema: 'string', sha256: digestOf(body), byteLength: canonicalJson(body).length, valueJson: canonicalJson(body) }
      ])
      rig1.store.db.prepare('DELETE FROM workflow_item_outputs WHERE run_id = ? AND output_key = ?').run(rig1.runId, 'report')
      const outcome = rig1.register()
      expect(outcome.ok).toBe(true)
      expect(outcome.assets).toHaveLength(2)
      const keys = outcome.assets.map((asset) => (JSON.parse(asset.metadataJson) as { outputKey: string }).outputKey)
      // 声明顺序：final 是第一个必需输出，也是目标产物
      expect(keys).toEqual(['final', 'body'])
      expect(rig1.store.getTask(rig1.taskId)!.targetArtifactId).toBe(outcome.assets[0]!.id)
      // 两份都回填到运行交付表，版本号 1、2
      const rows = listWorkflowItemOutputs(rig1.store, rig1.runId).filter((row) => row.assetId !== null)
      expect(rows.map((row) => [row.outputKey, row.assetVersion].join(':')).sort()).toEqual(['body:2', 'final:1'])
    } finally {
      rig1.store.close()
    }
  })
})
