/**
 * 05D D1 · Kit 目录与可执行的输出检查（Manager 与 Workflow 产品集成规格 §3.2、§11 的 MW02）。
 *
 * 目录是纯模块：显式登记 → validateKit → 运行端可执行性 → 摘要。这里验证：
 * - 内置 research-report 1.0.0 可用，且必需输出带可执行的检查；
 * - MW02：重名异内容隔离冲突、未知执行器、坏端口、循环图都定位到具体路径，正常模板仍可用，零外部调用；
 * - 声明支持的步骤必须在运行端可执行：子图、外部效果、非标量输入输出、条件下的必需输出都让模板不可用；
 * - 输出检查真的会执行，并通过 / 不通过都有实际结论；未知检查按不通过处理。
 */
import { describe, expect, it } from 'vitest'
import { ExecutorRegistry } from '../../shared/workflow/executor-registry'
import { validateKit, type ExecutorDescriptor, type WorkflowKit } from '../../shared/workflow/kit-contract'
import { compileKit } from '../workflow/compile'
import { digestOf } from '../workflow/canonical'
import { buildKitCatalog, kitUnavailableReason, type KitCatalogEntry } from '../workflow/kit-catalog'
import {
  MAX_TEXT_OUTPUT_BYTES,
  outputCheckLabel,
  runOutputChecks
} from '../workflow/output-checks'
import { builtinKitCatalog } from '../kits'

function baseKit(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'sample',
    version: '1.0.0',
    description: '样例：两步委派出一份简报',
    inputs: { source: 'string' },
    steps: [
      {
        id: 'extract', type: 'agent', goal: '逐条提取', requires: ['agent_session_execution'],
        in: { material: '$input.source' }, out: { facts: 'string' }
      },
      {
        id: 'compose', type: 'agent', goal: '成文', requires: ['agent_session_execution'],
        in: { facts: 'extract.facts' }, out: { report: 'string' }
      }
    ],
    outputs: { report: 'compose.report' },
    acceptance: { required: ['report'], mustPass: [] },
    ...patch
  }
}

function catalogOf(kits: readonly unknown[], executors?: ExecutorRegistry<undefined>) {
  const entries: KitCatalogEntry[] = kits.map((kit, index) => ({ kit, source: `test-${index}` }))
  return buildKitCatalog(entries, executors ? { executors } : {})
}

function reasonsOf(kit: unknown, code: string, executors?: ExecutorRegistry<undefined>) {
  const catalog = catalogOf([kit], executors)
  const summary = catalog.summaries[0]!
  return {
    summary,
    hits: summary.unavailableReasons.filter((reason) => reason.code === code).map((reason) => reason.path)
  }
}

function descriptor(
  id: string,
  effect: ExecutorDescriptor['effect']
): ExecutorDescriptor {
  return {
    id,
    version: '1.0.0',
    inputs: { text: 'string' },
    outputs: { result: 'string' },
    effect,
    capabilities: [],
    replay: effect === 'pure' ? 'safe' : 'receipt_required'
  }
}

/** 带一个工具步骤的 Kit：工具读上一步的 facts，写出 result。 */
function toolKit(use: string): Record<string, unknown> {
  const kit = baseKit()
  const steps = kit.steps as Record<string, unknown>[]
  return {
    ...kit,
    steps: [
      steps[0],
      { id: 'check', type: 'tool', use, in: { text: 'extract.facts' }, out: { result: 'string' } },
      { ...steps[1], in: { facts: 'check.result' } }
    ]
  }
}

describe('05D D1 · 内置 Kit 目录', () => {
  it('内置 research-report 1.0.0 可用：通过 validateKit 与 compileKit，摘要列出版本、输入、输出、能力、依赖与审批点', () => {
    const catalog = builtinKitCatalog()
    expect(catalog.available.map(({ id, version }) => `${id}@${version}`)).toEqual(['article-production@1.0.0','article-production@2.0.0','article-production@2.1.0','article-production@2.2.0','research-report@1.0.0'])
    const lookup = catalog.lookup('research-report', '1.0.0')
    if (lookup.status !== 'ok') throw new Error(lookup.reason)
    expect(validateKit(lookup.kit)).toEqual([])
    expect(compileKit(lookup.kit).ok).toBe(true)
    const { summary } = lookup
    expect(summary.contentHash).toBe(digestOf(lookup.kit))
    expect(summary.inputs).toEqual({ source: 'string' })
    expect(Object.entries(summary.outputs).map(([name, output]) => [name, output.ref, output.schema, output.required]))
      .toEqual([['report', 'compose.report', 'string', true]])
    expect(summary.capabilities).toEqual(['agent_session_execution'])
    expect(summary.dependencies).toEqual([])
    expect(summary.approvalPoints).toEqual([])
    expect(summary.effects.agentDelegations).toBe(2)
    expect(summary.compatibility).toEqual({
      stepTypes: ['agent'],
      usesConditions: false,
      pinnedRuntimeSteps: []
    })
    // 只读：两步都不碰网络与外部效果，全部是 agent 委派
    expect(summary.effects.externalTools).toEqual([])
    expect(summary.effects.meteredTools).toEqual([])
    expect(kitUnavailableReason(summary)).toBeNull()
  })

  it('内置 Kit 的必需输出登记了可执行的检查：类型、非空、可读、长度，以及引用能在输入中找到', () => {
    const lookup = builtinKitCatalog().lookup('research-report', '1.0.0')
    if (lookup.status !== 'ok') throw new Error(lookup.reason)
    expect(lookup.summary.outputs.report?.checks).toEqual([
      'scalar.string', 'text.non_empty', 'text.readable', 'text.bounded', 'quotes.in_inputs'
    ])
    for (const check of lookup.summary.outputs.report!.checks) {
      expect(outputCheckLabel(check), check).toEqual(expect.any(String))
    }
  })

  it('目录构建与查询不调用任何执行器：零外部调用', () => {
    let invocations = 0
    const registry = new ExecutorRegistry<undefined>()
    registry.register(descriptor('tool.audit', 'metered'), () => {
      invocations += 1
      return { result: 'ok' }
    })
    const catalog = catalogOf([toolKit('tool.audit@1.0.0')], registry)
    expect(catalog.lookup('sample', '1.0.0').status).toBe('ok')
    expect(kitUnavailableReason(catalog.summaries[0]!)).toBeNull()
    expect(invocations).toBe(0)
  })
})

describe('MW02 · 重名异内容版本、未知执行器、坏端口、循环图', () => {
  it('相同 ID + 版本 + 不同内容：两份都隔离为冲突，lookup 给出冲突原因，正常模板仍可用', () => {
    const changed = baseKit({ description: '内容不同的另一份' })
    const catalog = catalogOf([baseKit(), changed, baseKit({ id: 'other', description: '正常模板' })])
    const [normal, ...conflicted] = catalog.summaries
    expect(conflicted).toHaveLength(2)
    for (const summary of conflicted) {
      expect(summary.id).toBe('sample')
      expect(summary.available).toBe(false)
      expect(summary.unavailableReasons.map((reason) => reason.code)).toContain('KIT_CONFLICT')
    }
    expect(conflicted[0]!.contentHash).not.toBe(conflicted[1]!.contentHash)
    const lookup = catalog.lookup('sample', '1.0.0')
    expect(lookup.status).toBe('conflict')
    if (lookup.status === 'conflict') expect(lookup.reason).toContain('2 份内容不同的定义')
    // 正常模板不受影响
    expect(normal!.available).toBe(true)
    expect(catalog.lookup('other', '1.0.0').status).toBe('ok')
    expect(catalog.available.map(({ id }) => id)).toEqual(['other'])
  })

  it('未知执行器：宿主没有可调用实现时定位到 steps.N.use；登记表里没有这个版本时按 VERSION_UNKNOWN 拒收', () => {
    const withoutRegistry = reasonsOf(toolKit('tool.audit@1.0.0'), 'TOOL_EXECUTOR_UNAVAILABLE')
    expect(withoutRegistry.hits).toEqual(['steps.1.use'])
    expect(withoutRegistry.summary.available).toBe(false)
    expect(kitUnavailableReason(withoutRegistry.summary)).toContain('tool.audit@1.0.0')

    const registry = new ExecutorRegistry<undefined>()
    registry.register(descriptor('tool.audit', 'pure'), () => ({ result: 'ok' }))
    const wrongVersion = reasonsOf(toolKit('tool.audit@2.0.0'), 'KIT_INVALID', registry)
    expect(wrongVersion.hits).toEqual(['steps.1.use'])
    expect(wrongVersion.summary.unavailableReasons[0]?.message).toContain('该版本未注册')
  })

  it('坏端口：引用不存在的输出时定位到具体字段', () => {
    const kit = baseKit()
    const steps = kit.steps as Record<string, unknown>[]
    steps[1] = { ...steps[1], in: { facts: 'extract.summary' } }
    const { hits, summary } = reasonsOf(kit, 'KIT_INVALID')
    expect(hits).toEqual(['steps.1.in.facts'])
    expect(summary.unavailableReasons[0]?.message).toContain('extract.summary')
    expect(kitUnavailableReason(summary)).toContain('steps.1.in.facts')
  })

  it('循环图：依赖成环时整体拒收，不会带着问题进入试算', () => {
    const kit = baseKit()
    const steps = kit.steps as Record<string, unknown>[]
    steps[0] = { ...steps[0], in: { material: 'compose.report' } }
    const { hits, summary } = reasonsOf(kit, 'KIT_INVALID')
    // 定位到闭合依赖的那条引用
    expect(hits).toEqual(['steps.1.in.facts'])
    expect(summary.unavailableReasons[0]?.message).toContain('extract → compose → extract')
  })

  it('结构不合法的登记不会让整个目录失效', () => {
    const catalog = catalogOf([{ id: 'broken' }, baseKit({ id: 'fine' })])
    expect(catalog.summaries.map(({ id, available }) => [id, available])).toEqual([['broken', false], ['fine', true]])
    const broken = catalog.lookup('broken', '')
    if (broken.status !== 'ok') throw new Error('结构不合法的定义仍应能查到，只是不可用')
    expect(broken.summary.unavailableReasons.map((reason) => reason.code)).toContain('KIT_INVALID')
  })
})

describe('声明支持的步骤必须在运行端可执行', () => {
  it('子 Kit 步骤：运行端不展开子图', () => {
    const kit = baseKit({
      steps: [
        { id: 'child', type: 'workflow', use: 'other@1.0.0', in: { source: '$input.source' }, out: { report: 'string' } }
      ],
      outputs: { report: 'child.report' }
    })
    const { hits, summary } = reasonsOf(kit, 'SUBKIT_NOT_EXECUTABLE')
    expect(hits).toEqual(['steps.0.use'])
    expect(summary.available).toBe(false)
    expect(summary.dependencies).toEqual(['other@1.0.0'])
  })

  it('外部效果的工具让只读 Kit 不可用；计量的工具可用但列入计量操作与依赖', () => {
    const registry = new ExecutorRegistry<undefined>()
    registry.register(descriptor('tool.publish', 'external'), () => ({ result: 'x' }))
    registry.register(descriptor('tool.audit', 'metered'), () => ({ result: 'x' }))
    const external = reasonsOf(toolKit('tool.publish@1.0.0'), 'EXTERNAL_EFFECT_NOT_ALLOWED', registry)
    expect(external.hits).toEqual(['steps.1.use'])
    expect(external.summary.effects.externalTools).toEqual(['tool.publish@1.0.0'])
    expect(external.summary.available).toBe(false)

    const metered = reasonsOf(toolKit('tool.audit@1.0.0'), 'METERED', registry)
    expect(metered.summary.available).toBe(true)
    expect(metered.summary.effects.meteredTools).toEqual(['tool.audit@1.0.0'])
    expect(metered.summary.dependencies).toEqual(['tool.audit@1.0.0'])
  })

  it('非标量输出没有可执行的结构校验：Kit 输出与步骤输出都阻塞模板启用', () => {
    const kitOutput = baseKit()
    const steps = kitOutput.steps as Record<string, unknown>[]
    steps[1] = { ...steps[1], out: { report: 'object' } }
    const first = reasonsOf(kitOutput, 'OUTPUT_VALIDATION_MISSING')
    expect(first.hits).toEqual(['outputs.report', 'steps.1.out.report'])
    expect(first.summary.outputs.report?.checks).toEqual([])
    expect(first.summary.available).toBe(false)

    const stepOutput = baseKit()
    const inner = stepOutput.steps as Record<string, unknown>[]
    inner[0] = { ...inner[0], out: { facts: 'object' } }
    expect(reasonsOf(stepOutput, 'OUTPUT_VALIDATION_MISSING').hits).toEqual(['steps.0.out.facts'])
  })

  it('非标量输入：当前绑定只能提供标量或文本', () => {
    const kit = baseKit({
      inputs: { source: 'string', table: 'object' },
      steps: [{ id: 'extract', type: 'agent', goal: '提取', requires: ['agent_session_execution'],
        in: { material: '$input.source', table: '$input.table' }, out: { report: 'string' } }],
      outputs: { report: 'extract.report' }
    })
    expect(reasonsOf(kit, 'INPUT_SCHEMA_UNSUPPORTED').hits).toEqual(['inputs.table'])
  })

  it('必需输出落在带条件的步骤上：条件不成立时这一项会缺失', () => {
    const kit = baseKit()
    const steps = kit.steps as Record<string, unknown>[]
    steps[1] = { ...steps[1], when: { exists: 'extract.facts' } }
    expect(reasonsOf(kit, 'CONDITIONAL_REQUIRED_OUTPUT').hits).toEqual(['outputs.report'])
  })

  it('登记了没有实现的检查：宿主不能声称会核对这项输出', () => {
    const catalog = buildKitCatalog([{ kit: baseKit(), source: 'test', checks: { report: ['not.a.check'] } }])
    const summary = catalog.summaries[0]!
    expect(summary.available).toBe(false)
    expect(summary.unavailableReasons).toEqual([
      { code: 'OUTPUT_CHECK_UNKNOWN', path: 'outputs.report', message: expect.stringContaining('not.a.check') }
    ])
    expect(summary.outputs.report?.checks).not.toContain('not.a.check')
  })
})

describe('lookup 的具体拒绝原因', () => {
  const catalog = catalogOf([baseKit({ id: 'alpha' }), baseKit({ id: 'alpha', version: '2.1.3' })])

  it('未知的 Kit 列出可用的；未知的版本列出已登记的', () => {
    const unknownKit = catalog.lookup('ghost', '1.0.0')
    expect(unknownKit.status).toBe('unknown_kit')
    if (unknownKit.status === 'unknown_kit') expect(unknownKit.reason).toContain('alpha@1.0.0')

    const unknownVersion = catalog.lookup('alpha', '9.9.9')
    expect(unknownVersion.status).toBe('unknown_version')
    if (unknownVersion.status !== 'unknown_version') throw new Error('应报未知版本')
    expect(unknownVersion.knownVersions).toEqual(['1.0.0', '2.1.3'])
    expect(unknownVersion.reason).toContain('2.1.3')
  })

  it('冻结快照：同一份内容两次构建摘要相同；内容变了（哪怕版本号没变）摘要就变', () => {
    const first = catalogOf([baseKit()]).summaries[0]!
    const again = catalogOf([baseKit()]).summaries[0]!
    const edited = catalogOf([baseKit({ steps: [
      ...(baseKit().steps as Record<string, unknown>[]).slice(0, 1),
      { id: 'compose', type: 'agent', goal: '改过的目标', requires: ['agent_session_execution'],
        in: { facts: 'extract.facts' }, out: { report: 'string' } }
    ] })]).summaries[0]!
    expect(first.contentHash).toBe(again.contentHash)
    expect(first.contentHash).not.toBe(edited.contentHash)
    expect(first.version).toBe(edited.version)
  })
})

describe('输出检查：真的会执行，通过 / 不通过都有结论', () => {
  const material = '样本组共 20 人。\n其中 12 人偏好浅色包装，其余偏好深色。'
  const context = { inputs: { source: material } }
  const textChecks = ['scalar.string', 'text.non_empty', 'text.readable', 'text.bounded']
  const reportChecks = [...textChecks, 'quotes.in_inputs']

  it('带逐字引用的报告通过全部检查；空白差异不影响来源留存', () => {
    const report = '简报：样本组共 20 人。\n- 「其中 12 人偏好浅色包装，其余偏好深色。」见材料。'
    expect(runOutputChecks(reportChecks, report, context).passed).toBe(true)
    const reflowed = '材料指出“样本组共 20 人。   其中 12 人偏好浅色包装，\n其余偏好深色。”'
    expect(runOutputChecks(['quotes.in_inputs'], reflowed, context).passed).toBe(true)
  })

  it('空正文、不可读正文与超长正文分别被对应的检查拦下', () => {
    expect(runOutputChecks(['text.non_empty'], '   \n ', context)).toEqual({
      passed: false,
      failures: [{ check: 'text.non_empty', reason: expect.stringContaining('为空') }]
    })
    const binary = `报告\u0000\u0001\u0002\u0003`
    const unreadable = runOutputChecks(['text.readable'], binary, context)
    expect(unreadable.passed).toBe(false)
    expect(unreadable.failures[0]?.check).toBe('text.readable')
    const mojibake = `报告${'\ufffd'.repeat(40)}`
    expect(runOutputChecks(['text.readable'], mojibake, context).passed).toBe(false)

    const atLimit = 'a'.repeat(MAX_TEXT_OUTPUT_BYTES)
    expect(runOutputChecks(['text.bounded'], atLimit, context).passed).toBe(true)
    const overLimit = runOutputChecks(['text.bounded'], `${atLimit}a`, context)
    expect(overLimit.passed).toBe(false)
    expect(overLimit.failures[0]?.reason).toContain('超过上限')
  })

  it('来源留存：没有引用、引用在材料里找不到都判不通过', () => {
    const noQuotes = runOutputChecks(['quotes.in_inputs'], '简报：样本共二十人。', context)
    expect(noQuotes.passed).toBe(false)
    expect(noQuotes.failures[0]?.reason).toContain('没有用成对引号')
    const fabricated = runOutputChecks(
      ['quotes.in_inputs'],
      '简报：「一百年前这里曾是一片海洋，后来完全干涸了。」见材料。',
      context
    )
    expect(fabricated.passed).toBe(false)
    expect(fabricated.failures[0]?.reason).toContain('都找不到原文')
    const noMaterial = runOutputChecks(['quotes.in_inputs'], '「样本组共 20 人。」', { inputs: {} })
    expect(noMaterial.passed).toBe(false)
  })

  it('标量类型按 Schema 核对；没有实现的检查按不通过处理', () => {
    expect(runOutputChecks(['scalar.string'], 42, context).passed).toBe(false)
    expect(runOutputChecks(['scalar.integer'], 1.5, context).passed).toBe(false)
    expect(runOutputChecks(['scalar.integer'], 3, context).passed).toBe(true)
    expect(runOutputChecks(['scalar.positiveInteger'], 0, context).passed).toBe(false)
    expect(runOutputChecks(['scalar.number'], Number.NaN, context).passed).toBe(false)
    expect(runOutputChecks(['scalar.boolean'], 'true', context).passed).toBe(false)
    const unknown = runOutputChecks(['ghost.check'], '任意内容', context)
    expect(unknown.passed).toBe(false)
    expect(unknown.failures[0]?.reason).toContain('没有实现')
    // 一项不通过整份就不通过，并指出是哪一项
    const mixed = runOutputChecks(reportChecks, '', context)
    expect(mixed.passed).toBe(false)
    expect(mixed.failures.map(({ check }) => check)).toEqual(['text.non_empty', 'quotes.in_inputs'])
  })
})
