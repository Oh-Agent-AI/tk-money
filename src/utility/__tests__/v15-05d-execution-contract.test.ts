/**
 * 05D D1 · 执行契约里的工作流方法（Manager 与 Workflow 产品集成规格 §3.3）。
 *
 * workflow 字段的 JSON Schema、Zod、严格解析与提示词形状同源；这里验证：
 * - 同源生成：workflow 是可选对象，bindings 是按输入端口名索引的记录；
 * - 执行器 ID、模式与字段不匹配、未知字段、空输入、重复输出键、浮动版本一律拒绝，并定位到字段路径；
 * - 未启用的分支（草稿、任务绑定）给出明确的「尚未启用」；
 * - 宿主从绑定派生 inputArtifactIds，不一致的显式列表被拒；
 * - 历史行读取兼容：没有 workflow 的旧任务原样读回；
 * - 分类：工作流任务是独立的一种分发，不可自动认领，也不会降级给 generic_agent（MW03）。
 */
import { describe, expect, it } from 'vitest'
import type { TaskExecution } from '../../shared/contracts'
import {
  contractJsonSchema,
  contractShapeTypeText,
  EXECUTOR_IDS,
  PROPOSED_EXECUTION_SHAPE,
  WORKFLOW_BINDING_SOURCES,
  WORKFLOW_METHOD_SOURCES
} from '../../shared/execution-contract'
import {
  canAutoExecute,
  classifyExecution,
  derivedWorkflowInputIds,
  executionBadge,
  executionRuntimeGapReason,
  isExactKitVersion,
  nonAutomaticReason,
  parseProposedExecution,
  parseTaskExecution,
  workflowContractIssues,
  WORKFLOW_START_PENDING_MARK
} from '../../shared/execution'
import { proposedExecutionZod } from '../contract-zod'

const LITERAL = '材料 A 第 1 页：样本组共 20 人。'

function kitWorkflow(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    method: { source: 'kit', kitId: 'research-report', version: '1.0.0' },
    bindings: { source: { from: 'literal', value: LITERAL } },
    selectionReason: '用户明确要求复用已验收的双步骤简报流程',
    ...patch
  }
}

function kitExecution(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    mode: 'builtin',
    executorId: 'workflow_kit',
    inputArtifactIds: [],
    expectedOutputs: [{ key: 'report', kind: 'text', required: true, acceptanceCriteria: [] }],
    ...patch
  }
}

/** 严格解析给出的问题路径；被接受时为空数组。 */
function pathsOf(execution: Record<string, unknown>): string[] {
  const parsed = parseProposedExecution(execution, { skillIds: [] })
  return 'error' in parsed ? parsed.issues.map(({ path }) => path) : []
}

function parsed(execution: Record<string, unknown>): TaskExecution {
  const result = parseProposedExecution(execution, { skillIds: [] })
  if ('error' in result) throw new Error(result.error)
  return result.execution
}

describe('05D D1 · 契约同源生成', () => {
  it('JSON Schema：workflow 是可选对象，bindings 是按输入端口名索引的记录；必填项与取值集合不变', () => {
    const schema = contractJsonSchema(PROPOSED_EXECUTION_SHAPE)
    const properties = schema.properties as Record<string, Record<string, unknown>>
    expect(schema.required).toEqual(['mode', 'executorId', 'inputArtifactIds', 'expectedOutputs'])
    expect(EXECUTOR_IDS).toContain('workflow_kit')
    expect(properties.executorId.enum).toEqual([...EXECUTOR_IDS, null])

    const workflow = properties.workflow as Record<string, unknown>
    expect(workflow.type).toBe('object')
    expect(workflow.additionalProperties).toBe(false)
    expect(workflow.required).toEqual(['method', 'bindings', 'selectionReason'])
    const fields = workflow.properties as Record<string, Record<string, unknown>>
    const method = fields.method as Record<string, unknown>
    expect((method.properties as Record<string, Record<string, unknown>>).source.enum)
      .toEqual([...WORKFLOW_METHOD_SOURCES])
    expect(method.required).toEqual(['source'])
    const bindings = fields.bindings as Record<string, unknown>
    const binding = bindings.additionalProperties as Record<string, unknown>
    expect((binding.properties as Record<string, Record<string, unknown>>).from.enum)
      .toEqual([...WORKFLOW_BINDING_SOURCES])
    expect(binding.additionalProperties).toBe(false)
    expect((binding.properties as Record<string, Record<string, unknown>>).value.type)
      .toEqual(['string', 'number', 'boolean'])
    // 模型不得提交运行 ID、授权、回执或宿主摘要：契约里没有这些字段
    for (const forbidden of ['runId', 'requestId', 'planHash', 'workflowTrial', 'approved']) {
      expect(Object.keys(fields), forbidden).not.toContain(forbidden)
      expect(Object.keys(binding.properties as Record<string, unknown>), forbidden).not.toContain(forbidden)
    }
  })

  it('提示词形状与 Zod 同源：Workflow 字段对模型可见，结构错误在 Zod 层就被拦下', () => {
    const text = contractShapeTypeText(PROPOSED_EXECUTION_SHAPE)
    expect(text).toContain('workflow?: { method: { source: "kit" | "draft"')
    expect(text).toContain('bindings: Record<string, { from: "literal" | "asset" | "task"')
    expect(text).toContain('value?: string | number | boolean')

    const zod = proposedExecutionZod()
    expect(zod.safeParse(kitExecution({ workflow: kitWorkflow() })).success).toBe(true)
    expect(zod.safeParse(kitExecution()).success).toBe(true)
    // 未知字段、把 bindings 写成列表、把 value 写成对象：都在结构层被拒
    expect(zod.safeParse(kitExecution({ workflow: kitWorkflow({ runId: 'run-1' }) })).success).toBe(false)
    expect(zod.safeParse(kitExecution({ workflow: kitWorkflow({ bindings: [{ from: 'literal', value: 'x' }] }) })).success)
      .toBe(false)
    expect(zod.safeParse(kitExecution({
      workflow: kitWorkflow({ bindings: { source: { from: 'literal', value: { text: 'x' } } } })
    })).success).toBe(false)
    // 取值集合按设计不在 Zod 层判定：未知的 from 由严格解析按字段路径拒绝
    expect(zod.safeParse(kitExecution({ workflow: kitWorkflow({ bindings: { source: { from: 'dream', value: 'x' } } }) })).success)
      .toBe(true)
    expect(pathsOf(kitExecution({ workflow: kitWorkflow({ bindings: { source: { from: 'dream', value: 'x' } } }) })))
      .toEqual(['workflow.bindings.source.from'])
  })

  it('标准契约通过严格解析，方法、绑定与选择依据原样保留；空白的两端被去掉', () => {
    const execution = parsed(kitExecution({ workflow: kitWorkflow({ selectionReason: `  ${'用户明确要求复用流程'}  ` }) }))
    expect(execution.executorId).toBe('workflow_kit')
    expect(execution.mode).toBe('builtin')
    expect(execution.workflow).toEqual({
      method: { source: 'kit', kitId: 'research-report', version: '1.0.0' },
      bindings: { source: { from: 'literal', value: LITERAL } },
      selectionReason: '用户明确要求复用流程'
    })
    // 不产生运行时绑定，也不借用角色的 Runtime
    expect(execution.runtimeBindingId).toBeNull()
    expect(execution.runtimeId).toBeUndefined()
    expect(execution.runtimeMode).toBeUndefined()
  })
})

const REJECTIONS: ReadonlyArray<[string, Record<string, unknown>, string[]]> = [
  ['执行器不匹配：workflow 挂在通用执行器上',
    { mode: 'agent', executorId: 'generic_agent', workflow: kitWorkflow() }, ['workflow']],
  ['模式不匹配：workflow_kit 用 agent 模式',
    { mode: 'agent', workflow: kitWorkflow() }, ['mode']],
  ['缺少 workflow：只选了执行器', { workflow: undefined }, ['workflow']],
  ['借用角色 Runtime：runtimeMode', { runtimeMode: 'workspace', workflow: kitWorkflow() }, ['runtimeMode']],
  ['借用角色 Runtime：runtimeId', { runtimeId: 'cli_codex', workflow: kitWorkflow() }, ['runtimeId']],
  ['借用工作区预算：maxToolTurns', { maxToolTurns: 4, workflow: kitWorkflow() }, ['maxToolTurns']],
  ['借用浏览器研究：browserResearch',
    { browserResearch: { allowedOrigins: ['https://example.com'] }, workflow: kitWorkflow() }, ['browserResearch']],
  ['契约外的字段：运行 ID', { workflow: kitWorkflow({ runId: 'run-1' }) }, ['workflow.runId']],
  ['契约外的字段：宿主摘要', { workflow: kitWorkflow({ workflowTrial: {} }) }, ['workflow.workflowTrial']],
  ['分支多了字段：kit 方法带 draftId',
    { workflow: kitWorkflow({ method: { source: 'kit', kitId: 'research-report', version: '1.0.0', draftId: 'd1' } }) },
    ['workflow.method.draftId']],
  ['分支多了字段：字面量绑定带 artifactId',
    { workflow: kitWorkflow({ bindings: { source: { from: 'literal', value: 'x', artifactId: 'a1' } } }) },
    ['workflow.bindings.source.artifactId']],
  ['分支缺配套字段：字面量没有 value',
    { workflow: kitWorkflow({ bindings: { source: { from: 'literal' } } }) }, ['workflow.bindings.source.value']],
  ['分支缺配套字段：产物绑定没有 version',
    { workflow: kitWorkflow({ bindings: { source: { from: 'asset', artifactId: 'a1' } } }) }, ['workflow.bindings.source']],
  ['草稿方法尚未启用',
    { workflow: kitWorkflow({ method: { source: 'draft', draftId: 'draft-1', revision: 1 } }) },
    ['workflow.method.source']],
  ['任务绑定尚未启用',
    { workflow: kitWorkflow({
      bindings: { source: { from: 'task', taskKey: 'upstream', outputKey: 'report' } }
    }) },
    ['workflow.bindings.source.from']],
  ['空输入', { workflow: kitWorkflow({ bindings: {} }) }, ['workflow.bindings']],
  ['空白字面量', { workflow: kitWorkflow({ bindings: { source: { from: 'literal', value: '   ' } } }) },
    ['workflow.bindings.source.value']],
  ['没有选择依据', { workflow: kitWorkflow({ selectionReason: ' ' }) }, ['workflow.selectionReason']],
  ['重复的输出键（大小写不敏感）',
    { expectedOutputs: [
      { key: 'report', kind: 'text', required: true, acceptanceCriteria: [] },
      { key: 'REPORT', kind: 'text', required: false, acceptanceCriteria: [] }
    ] },
    ['expectedOutputs']],
  ['没有必需输出',
    { expectedOutputs: [{ key: 'report', kind: 'text', required: false, acceptanceCriteria: [] }] },
    ['expectedOutputs']],
  ['输出键不合法',
    { expectedOutputs: [{ key: 'bad key', kind: 'text', required: true, acceptanceCriteria: [] }] },
    ['expectedOutputs']],
  ['Kit ID 不合法', { workflow: kitWorkflow({ method: { source: 'kit', kitId: '1abc', version: '1.0.0' } }) },
    ['workflow.method.kitId']]
]

describe('执行器 ID、模式与字段不匹配、未知字段、空输入、重复输出键一律拒绝，并定位到字段路径', () => {
  it.each(REJECTIONS)('%s', (_name, patch, expectedPaths) => {
    const paths = pathsOf(kitExecution({ workflow: kitWorkflow(), ...patch }))
    expect(paths, JSON.stringify(paths)).toEqual(expectedPaths)
  })

  it.each(['1.x', '^1.0.0', '~1.0.0', 'latest', '*', '1', '1.0', '1.0.0.0', 'v1.0.0', '01.0.0', '>=1.0.0'])(
    '浮动版本「%s」被拒绝', (version) => {
      expect(pathsOf(kitExecution({ workflow: kitWorkflow({ method: { source: 'kit', kitId: 'research-report', version } }) })))
        .toEqual(['workflow.method.version'])
      expect(isExactKitVersion(version)).toBe(false)
    }
  )

  it.each(['0.0.0', '1.0.0', '10.20.30'])('精确版本「%s」被接受', (version) => {
    expect(isExactKitVersion(version)).toBe(true)
    expect(pathsOf(kitExecution({ workflow: kitWorkflow({ method: { source: 'kit', kitId: 'research-report', version } }) })))
      .toEqual([])
  })

  it('拒绝的提案不会留下半份契约：出错时只返回问题，不返回 execution', () => {
    const result = parseProposedExecution(kitExecution({ workflow: kitWorkflow({ bindings: {} }) }), { skillIds: [] })
    expect('error' in result).toBe(true)
    expect('execution' in result).toBe(false)
    if ('error' in result) expect(result.error).toContain('workflow.bindings')
  })
})

describe('宿主从绑定派生 inputArtifactIds', () => {
  const asset = (artifactId: string, version = 1): Record<string, unknown> => ({ from: 'asset', artifactId, version })

  it('空列表按产物绑定补齐；一致的显式列表被接受并规范化', () => {
    const workflow = kitWorkflow({
      bindings: { source: asset('a1', 2), extra: asset('a2') }
    })
    // 两个输入端口都要绑定：给 Kit 的第二个端口换成一个合法名字，这里只验证派生规则
    const filled = parsed(kitExecution({ workflow }))
    expect(filled.inputArtifactIds).toEqual(['a1', 'a2'])
    expect(derivedWorkflowInputIds(filled.workflow!)).toEqual(['a1', 'a2'])
    const explicit = parsed(kitExecution({ workflow, inputArtifactIds: ['a2', 'a1'] }))
    expect(explicit.inputArtifactIds).toEqual(['a1', 'a2'])
  })

  it('同一份产物绑定到两个端口只派生一次；字面量不产生输入产物', () => {
    const twice = parsed(kitExecution({ workflow: kitWorkflow({ bindings: { source: asset('a1'), extra: asset('a1') } }) }))
    expect(twice.inputArtifactIds).toEqual(['a1'])
    const literal = parsed(kitExecution({ workflow: kitWorkflow() }))
    expect(literal.inputArtifactIds).toEqual([])
  })

  it('与绑定不一致的显式列表被拒绝：多了、少了、字面量却填了产物都不行', () => {
    const workflow = kitWorkflow({ bindings: { source: asset('a1') } })
    expect(pathsOf(kitExecution({ workflow, inputArtifactIds: ['a1', 'a2'] }))).toEqual(['inputArtifactIds'])
    expect(pathsOf(kitExecution({ workflow, inputArtifactIds: ['a9'] }))).toEqual(['inputArtifactIds'])
    expect(pathsOf(kitExecution({ workflow: kitWorkflow(), inputArtifactIds: ['a1'] }))).toEqual(['inputArtifactIds'])
    // 历史行里同样的不一致由配套规则判定
    const stored = parsed(kitExecution({ workflow }))
    stored.inputArtifactIds = ['a1', 'a2']
    expect(workflowContractIssues(stored).map(({ path }) => path)).toEqual(['inputArtifactIds'])
  })
})

describe('历史行读取兼容', () => {
  it('没有 workflow 的旧任务原样读回，不多出字段', () => {
    const legacy: Record<string, unknown> = {
      mode: 'agent', executorId: 'generic_agent', runtimeBindingId: 'rb-1', runtimeId: 'cli_codex',
      runtimeMode: 'workspace', maxToolTurns: 4, skillIds: ['s1'], inputArtifactIds: ['a1'],
      expectedOutputs: [{ key: 'report', kind: 'document', required: true, acceptanceCriteria: ['非空'] }],
      browserResearch: { allowedOrigins: ['https://example.com'] }
    }
    const result = parseTaskExecution(legacy)
    expect('execution' in result).toBe(true)
    if ('execution' in result) {
      expect(result.execution).toEqual(legacy)
      expect('workflow' in result.execution).toBe(false)
    }
    for (const raw of [
      { mode: 'builtin', executorId: 'video_assembly', inputArtifactIds: ['clip-1'], expectedOutputs: [{ key: 'video', kind: 'video', required: true }] },
      { mode: 'human', executorId: null, inputArtifactIds: [], expectedOutputs: [] }
    ]) {
      const read = parseTaskExecution(raw)
      expect('execution' in read, JSON.stringify(raw)).toBe(true)
      if ('execution' in read) expect('workflow' in read.execution).toBe(false)
    }
  })

  it('workflow_kit 行带回 workflow，并可再次原样读回', () => {
    const first = parsed(kitExecution({ workflow: kitWorkflow() }))
    const reopened = parseTaskExecution(JSON.parse(JSON.stringify(first)))
    expect(reopened).toEqual({ execution: first })
  })

  it('结构损坏的 workflow_kit 行按契约错误读出，不会被当成别的执行方式', () => {
    const missing = parseTaskExecution(kitExecution())
    expect('error' in missing && missing.error).toContain('缺少 workflow')
    const malformed = parseTaskExecution(kitExecution({ workflow: { method: { source: 'kit' } } }))
    expect('error' in malformed && malformed.error).toContain('workflow 不合法')
    const wrongShape = parseTaskExecution(kitExecution({ workflow: 'kit' }))
    expect('error' in wrongShape).toBe(true)
  })

  it('其他执行器的行里出现 workflow 键时被忽略（宽松读取，不新增历史行为）', () => {
    const read = parseTaskExecution({
      mode: 'agent', executorId: 'generic_agent', inputArtifactIds: [],
      expectedOutputs: [{ key: 'report', kind: 'document', required: true }],
      workflow: kitWorkflow()
    })
    expect('execution' in read && 'workflow' in read.execution).toBe(false)
  })
})

describe('分类：工作流任务是独立的一种分发，不可自动认领，也不会降级', () => {
  const taskOf = (execution: TaskExecution) => ({ execution, executionContractError: null, agentRole: 'research' as const })

  it('契约成立 → workflow：不是 run，不能自动执行，也没有角色 Runtime 的缺口', () => {
    const execution = parsed(kitExecution({ workflow: kitWorkflow() }))
    const dispatch = classifyExecution(taskOf(execution))
    expect(dispatch).toEqual({ kind: 'workflow', executorId: 'workflow_kit', execution, workflow: execution.workflow })
    expect(canAutoExecute(taskOf(execution))).toBe(false)
    expect(executionRuntimeGapReason(taskOf(execution), 'local_builtin')).toBeNull()
    expect(nonAutomaticReason(taskOf(execution))).toContain(WORKFLOW_START_PENDING_MARK)
    expect(nonAutomaticReason(taskOf(execution))).toContain('research-report@1.0.0')
    expect(nonAutomaticReason(taskOf(execution))).toContain('不会改交通用 Agent')
    expect(executionBadge(execution)).toBe('内置 · 工作流 Kit research-report@1.0.0')
  })

  it.each([
    ['任务绑定', kitWorkflow({ bindings: { source: { from: 'task', taskKey: 'a', outputKey: 'report' } } })],
    ['浮动版本', kitWorkflow({ method: { source: 'kit', kitId: 'research-report', version: '1.x' } })],
    ['借用 Runtime', kitWorkflow({ selectionReason: 'r' })],
    ['输入不一致', kitWorkflow()]
  ])('契约不成立的历史行（%s）→ blocked，带字段路径，永远不会是 run', (_name, workflow) => {
    const base = kitExecution({ workflow })
    const execution = parseTaskExecution(
      _name === '借用 Runtime' ? { ...base, runtimeMode: 'workspace' }
        : _name === '输入不一致' ? { ...base, inputArtifactIds: ['a1'] }
          : base
    )
    expect('execution' in execution, _name).toBe(true)
    if (!('execution' in execution)) return
    const dispatch = classifyExecution(taskOf(execution.execution))
    expect(dispatch.kind, _name).toBe('blocked')
    // 借用 Runtime 的行由更早的 Runtime 模式规则拦下，其余由工作流配套规则拦下；结论都是阻断
    if (dispatch.kind === 'blocked' && _name !== '借用 Runtime') {
      expect(dispatch.reason).toContain('工作流任务契约不成立')
    }
    expect(canAutoExecute(taskOf(execution.execution))).toBe(false)
  })

  it('执行器对不上时不带病分类：workflow 挂在通用执行器上的历史行被阻断，而不是当成普通任务', () => {
    const stored = parseTaskExecution({
      mode: 'agent', executorId: 'generic_agent', inputArtifactIds: [],
      expectedOutputs: [{ key: 'report', kind: 'document', required: true }],
      ...{}
    })
    expect('execution' in stored).toBe(true)
    if ('execution' in stored) {
      // 宽松读取忽略多余键，所以这行读出来就是普通任务；而直接持有这种契约的对象会被判为不成立
      const mismatched: TaskExecution = { ...stored.execution, workflow: parsed(kitExecution({ workflow: kitWorkflow() })).workflow }
      expect(classifyExecution(taskOf(mismatched)).kind).toBe('blocked')
    }
  })
})
