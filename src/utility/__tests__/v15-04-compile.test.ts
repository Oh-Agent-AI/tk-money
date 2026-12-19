/**
 * V1.5-04 · AT05：非法连接在编译阶段逐项定位，且没有任何副作用。
 * 先走共享层 validateKit，再编译；环、未知端口、非法条件与类型错配都必须定位到步骤与字段，
 * 有任何诊断时整体拒收，不构建图、不登记执行、不调用模拟 Agent（Workflow Kit V0.1 §5.1）。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { validateKit, type WorkflowKit } from '../../shared/workflow/kit-contract'
import { RUNTIME_PROVIDER_IDS } from '../../shared/runtime-descriptors'
import { compileKit, evalCondition } from '../workflow/compile'
import * as video from './fixtures/workflow-kit/ecommerce-video'
import * as novel from './fixtures/workflow-kit/interactive-novel'
import { createRunFixture, novelKitAt, videoItems, videoKitAt } from './helpers/workflow-run-fixture'
import { WORKFLOW_KIT_FIXTURE_DIR, createFixtureRegistry } from './helpers/workflow-kit-fixture'

const located = (issues: readonly { code: string; path: string }[]): string[] => issues.map((issue) => `${issue.code}@${issue.path}`).sort()

const WORKFLOW_FILES = [
  'canonical.ts',
  'compile.ts',
  'confirmation.ts',
  'receipts.ts',
  'authority.ts',
  'ade-execution-port.ts',
  'graph.ts',
  'run.ts',
  // 05D D1 新增的通用层文件同样不带领域判断与 Runtime 名字
  'kit-catalog.ts',
  'output-checks.ts'
] as const

describe('AT05 · 编译阶段逐项定位非法连接', () => {
  it('依赖环被定位，编译拒绝，没有触发任何执行', () => {
    const fixture = createRunFixture()
    const kit = novelKitAt()
    const adapt = kit.steps[1] as unknown as Record<string, unknown>
    adapt.in = { ...(adapt.in as Record<string, string>), summary: 'pack.preview' }
    const outcome = compileKit(kit, fixture.registry)
    expect(outcome.ok).toBe(false)
    if (outcome.ok) return
    expect(located(outcome.issues)).toEqual(['DEPENDENCY_CYCLE@steps.3.in.graph'])
    expect(outcome.issues[0].message).toContain('adapt → pack → adapt')
    expect(fixture.registry.invocations).toBe(0)
    expect(fixture.mock.requests).toHaveLength(0)
  })

  it('未知端口被定位；非法条件与类型错配被逐条报出', () => {
    const fixture = createRunFixture()
    const kit = videoKitAt()
    const compose = kit.steps[4] as unknown as Record<string, unknown>
    compose.in = { ...(compose.in as Record<string, string>), decision: 'screen.nope' }
    const unknownPort = compileKit(kit, fixture.registry)
    expect(unknownPort.ok).toBe(false)
    if (!unknownPort.ok) expect(located(unknownPort.issues)).toEqual(['UNKNOWN_PORT@steps.4.in.decision'])

    const scripted = videoKitAt()
    const composeWhen = scripted.steps[4] as unknown as Record<string, unknown>
    composeWhen.when = { gt: ['qc.passed', 1] }
    const unsupported = compileKit(scripted, fixture.registry)
    if (!unsupported.ok) expect(located(unsupported.issues)).toEqual(['UNSUPPORTED_CONDITION@steps.4.when'])

    const mistyped = videoKitAt()
    const packWhen = (mistyped.steps[4] as unknown as Record<string, unknown>).when as Record<string, unknown>
    packWhen.eq = ['qc.verdicts', true]
    const mismatch = compileKit(mistyped, fixture.registry)
    if (!mismatch.ok) expect(located(mismatch.issues)).toEqual(['SCHEMA_MISMATCH@steps.4.when.eq.0'])

    expect(fixture.registry.invocations).toBe(0)
    expect(fixture.mock.requests).toHaveLength(0)
  })

  it('同一份定义里的多类语义问题一次性全部报出，不做部分编译', () => {
    const fixture = createRunFixture()
    const kit = novelKitAt()
    const adapt = kit.steps[1] as unknown as Record<string, unknown>
    adapt.in = { ...(adapt.in as Record<string, string>), summary: 'pack.preview', extra: 'nowhere.report' }
    const check = kit.steps[2] as unknown as Record<string, unknown>
    // 端口存在但不是标量：语义层的类型错配（形状合法，不会触发「只报结构问题」的短路）
    check.when = { eq: ['adapt.graph', true] }
    const outcome = compileKit(kit, fixture.registry)
    expect(outcome.ok).toBe(false)
    if (outcome.ok) return
    expect(located(outcome.issues)).toEqual([
      'DEPENDENCY_CYCLE@steps.3.in.graph',
      'SCHEMA_MISMATCH@steps.2.when.eq.0',
      'UNKNOWN_PORT@steps.1.in.extra'
    ])
    expect(fixture.registry.invocations).toBe(0)
  })

  it('三组夹具的合法定义编译为计划；编译本身零副作用、可重复', () => {
    const fixture = createRunFixture()
    const videoOutcome = compileKit(videoKitAt(), fixture.registry)
    const novelOutcome = compileKit(novelKitAt(), fixture.registry)
    for (const outcome of [videoOutcome, novelOutcome]) expect(outcome.ok).toBe(true)
    if (!videoOutcome.ok || !novelOutcome.ok) return
    const videoPlan = videoOutcome.plan
    const novelPlan = novelOutcome.plan
    expect(videoPlan.entryIds).toEqual(['plan'])
    expect(videoPlan.terminalIds).toEqual(['compose'])
    expect(videoPlan.executorKeys).toEqual(['shot.plan@1.0.0', 'shot.qc@1.0.0', 'video.compose@1.0.0'])
    expect(videoPlan.meteredStepIds).toEqual(['compose'])
    expect(videoPlan.reviewStepIds).toEqual(['screen'])
    expect(videoPlan.requiredCapabilities).toEqual(['video_generation'])
    // compose 的四个依赖（按输入端口声明序）决定了汇合必须等全部上游完成
    expect(videoPlan.steps.find((step) => step.id === 'compose')?.deps).toEqual(['plan', 'qc', 'generate', 'screen'])
    expect(novelPlan.meteredStepIds).toEqual([])
    expect(novelPlan.entryIds).toEqual(['parse'])
    expect(novelPlan.terminalIds).toEqual(['pack'])

    const videoAgain = compileKit(videoKitAt(), fixture.registry)
    const novelAgain = compileKit(novelKitAt(), fixture.registry)
    expect(JSON.stringify([videoAgain, novelAgain])).toBe(JSON.stringify([videoOutcome, novelOutcome]))
    expect(fixture.registry.invocations).toBe(0)
    expect(fixture.mock.requests).toHaveLength(0)
  })

  it('条件求值只按白名单算子读取端口值', () => {
    const ports = { 'qc.passed': true, 'qc.report': undefined }
    expect(evalCondition({ eq: ['qc.passed', true] }, ports)).toBe(true)
    expect(evalCondition({ eq: ['qc.passed', false] }, ports)).toBe(false)
    expect(evalCondition({ exists: 'qc.report' }, ports)).toBe(false)
    expect(evalCondition({ or: [{ eq: ['qc.passed', false] }, { exists: 'qc.passed' }] }, ports)).toBe(true)
    expect(evalCondition({ and: [{ eq: ['qc.passed', true] }, { exists: 'qc.report' }] }, ports)).toBe(false)
  })
})

describe('WK01 · 通用执行层不带领域判断（静态部分）', () => {
  it('src/utility/workflow/ 的源码不出现任何夹具的领域词', () => {
    for (const file of WORKFLOW_FILES) {
      const source = readFileSync(join(process.cwd(), 'src', 'utility', 'workflow', file), 'utf8')
      expect(source, file).not.toMatch(/video\.|story\.|book\.|research\.|shot|小说|镜头|调研/)
    }
  })

  it('LangGraph 相关代码不出现任何具体 Runtime 的名字', () => {
    // 名单直接取自 Runtime 登记表（去掉 cli_ 前缀），再加上不在登记表里的客户端名；
    // 以后新增 Runtime 时这条检查自动跟上，不靠人工维护正则
    const names = [...RUNTIME_PROVIDER_IDS.map((id) => id.replace(/^cli_/, '')), 'minimax']
    for (const file of WORKFLOW_FILES) {
      const source = readFileSync(join(process.cwd(), 'src', 'utility', 'workflow', file), 'utf8')
      for (const name of names) {
        expect(source, `${file} 里出现了具体 Runtime 的名字：${name}`).not.toMatch(new RegExp(name, 'i'))
      }
    }
  })

  it('结构错误的定义不会走到执行路径：重复步骤 ID 在编译前被拒收', () => {
    const fixture = createRunFixture()
    const raw = JSON.parse(
      readFileSync(join(WORKFLOW_KIT_FIXTURE_DIR, 'kits', 'ecommerce-video.json'), 'utf8')
    ) as Record<string, unknown>
    raw.steps = [
      { id: 'plan', type: 'tool', use: 'shot.plan@1.0.0', in: {}, out: { shots: 'video.shots.v1' } },
      { id: 'plan', type: 'tool', use: 'shot.plan@1.0.0', in: {}, out: { shots: 'video.shots.v1' } }
    ]
    raw.outputs = {}
    raw.acceptance = { required: [], mustPass: [] }
    const outcome = compileKit(raw as never, fixture.registry)
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(located(outcome.issues)).toEqual(['DUPLICATE_STEP_ID@steps.1.id'])
    expect(fixture.registry.invocations).toBe(0)
  })
})

describe('AT05 · 编译前置校验与夹具无关', () => {
  it('没有注册表时仍能校验结构与引用，计量标记按未登记处理', () => {
    const kit = videoKitAt()
    const outcome = compileKit(kit)
    expect(outcome.ok).toBe(true)
    if (outcome.ok) expect(outcome.plan.meteredStepIds).toEqual([])
  })

  it('条目输入通过 $input 端口进入图，编译计划不需要知道条目内容', () => {
    const { registry } = createFixtureRegistry()
    const kit = videoKitAt()
    const outcome = compileKit(kit, registry)
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    const plan = outcome.plan.steps.find((step) => step.id === 'plan')
    expect(plan?.inputs).toEqual({ product: '$input.product', shotList: '$input.shotList' })
    expect(videoItems().map((item) => item.itemId)).toEqual(['A', 'B'])
    expect(registry.invocations).toBe(0)
  })
})

describe('Kit agent 步骤的委派字段（Task 执行契约精简版）', () => {
  const runtimeA = RUNTIME_PROVIDER_IDS[0]
  const runtimeB = RUNTIME_PROVIDER_IDS[1]
  const runtimeC = RUNTIME_PROVIDER_IDS[2]

  const kitWithAgent = (agent: Record<string, unknown>): WorkflowKit => ({
    id: 'delegation-sample',
    version: '0.1.0',
    inputs: { source: 'string' },
    steps: [
      { id: 'prepare', type: 'tool', use: 'text.compose@1.0.0', in: { source: '$input.source' }, out: { line: 'string' } },
      {
        id: 'act',
        type: 'agent',
        goal: '按目标完成一次委派',
        requires: ['some_capability'],
        in: { line: 'prepare.line' },
        out: { text: 'string' },
        ...agent
      } as WorkflowKit['steps'][number]
    ],
    outputs: { text: 'act.text' },
    acceptance: { required: ['text'], mustPass: [] }
  })

  it('三种 runtime 写法都通过校验，且字段原样进入编译计划', () => {
    for (const runtime of [runtimeA, { preferred: [runtimeA], fallback: [runtimeB, runtimeC] }, { preferred: [runtimeB] }]) {
      const issues = validateKit(kitWithAgent({ runtime, skills: ['skill-a'], budget: 500, timeoutMs: 120000, acceptance: ['输出可读'] }))
      expect(issues, JSON.stringify(runtime)).toEqual([])
    }
    const outcome = compileKit(kitWithAgent({ runtime: runtimeA, skills: ['skill-a'], budget: 500, timeoutMs: 120000, acceptance: ['输出可读'] }))
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    const step = outcome.plan.steps.find((entry) => entry.id === 'act')
    expect(step?.runtime).toBe(runtimeA)
    expect(step?.skills).toEqual(['skill-a'])
    expect(step?.budget).toBe(500)
    expect(step?.timeoutMs).toBe(120000)
    expect(step?.acceptance).toEqual(['输出可读'])
  })

  it('全部委派字段可省略，省略时与既有行为一致', () => {
    expect(validateKit(kitWithAgent({}))).toEqual([])
  })

  it('未登记的 Runtime 只报诊断，不做替代', () => {
    const single = validateKit(kitWithAgent({ runtime: 'cli_something_else' }))
    expect(located(single)).toEqual(['RUNTIME_UNKNOWN@steps.1.runtime'])
    const preferred = validateKit(kitWithAgent({ runtime: { preferred: [runtimeA, 'cli_something_else'] } }))
    expect(located(preferred)).toEqual(['RUNTIME_UNKNOWN@steps.1.runtime.preferred.1'])
    const fallback = validateKit(kitWithAgent({ runtime: { preferred: [runtimeA], fallback: ['cli_something_else'] } }))
    expect(located(fallback)).toEqual(['RUNTIME_UNKNOWN@steps.1.runtime.fallback.0'])
  })

  it('对象形状不合法时报结构诊断', () => {
    expect(located(validateKit(kitWithAgent({ runtime: { preferred: [] } })))).toEqual(['INVALID_FIELD@steps.1.runtime.preferred'])
    const fallbackEmpty = validateKit(kitWithAgent({ runtime: { preferred: [runtimeA], fallback: [] } }))
    expect(located(fallbackEmpty)).toEqual(['INVALID_FIELD@steps.1.runtime.fallback'])
    const extra = validateKit(kitWithAgent({ runtime: { preferred: [runtimeA], mode: 'fast' } }))
    expect(located(extra)).toEqual(['UNKNOWN_FIELD@steps.1.runtime.mode'])
    expect(located(validateKit(kitWithAgent({ runtime: 42 })))).toEqual(['INVALID_FIELD@steps.1.runtime'])
  })

  it('budget 与 timeoutMs 只接受正数，skills 与 acceptance 必须是文本列表', () => {
    expect(located(validateKit(kitWithAgent({ budget: 0 })))).toEqual(['INVALID_FIELD@steps.1.budget'])
    expect(located(validateKit(kitWithAgent({ budget: -5 })))).toEqual(['INVALID_FIELD@steps.1.budget'])
    expect(located(validateKit(kitWithAgent({ timeoutMs: 0 })))).toEqual(['INVALID_FIELD@steps.1.timeoutMs'])
    expect(located(validateKit(kitWithAgent({ skills: [42] })))).toEqual(['INVALID_FIELD@steps.1.skills'])
    expect(located(validateKit(kitWithAgent({ acceptance: ['ok', ''] })))).toEqual(['INVALID_FIELD@steps.1.acceptance'])
    expect(validateKit(kitWithAgent({ budget: 1, timeoutMs: 1 }))).toEqual([])
  })
})
