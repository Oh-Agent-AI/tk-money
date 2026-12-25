import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { genericDocumentExecution } from '../../shared/execution'
import type { AgentDriverEvent } from '../agent-session/driver-events'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import { AgentSessionService } from '../agent-session/service'
import type {
  AgentPromptOptions,
  AgentPromptResult,
  AgentSessionHandle
} from '../agent-session/session-handle'
import { AdeStore } from '../db/store'
import { runTaskExecutor } from '../executor/task-executor'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import type { StructuredCliResult } from '../runtime/cli-runner'
import { runStructuredCli } from '../runtime/cli-runner'
import { getToolSpec } from '../tools/tool-registry'
import { seedVerifiedCodexObservation } from './helpers/runtime-adapter-observation-fixtures'
import { seedVerifiedSessionObservation } from './helpers/session-adapter-observation-fixtures'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

interface FakeBehavior {
  prompt?: (context: {
    text: string
    options: AgentPromptOptions
    emit: (event: AgentDriverEvent) => void
  }) => Promise<AgentPromptResult>
}

class FakeDriver implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  readonly supportsTurnCancel = true
  readonly promptCalls: Array<{ text: string; options: AgentPromptOptions }> = []
  private closed = false

  constructor(
    readonly driverOptions: SessionDriverOptions,
    private readonly behavior: FakeBehavior
  ) {}

  get sessionId(): string {
    return 'parity-native-session'
  }

  get isClosed(): boolean {
    return this.closed
  }

  async start(): Promise<{ sessionId: string; modelUsed?: string | null }> {
    return { sessionId: this.sessionId, modelUsed: 'native-model' }
  }

  async prompt(text: string, options: AgentPromptOptions = {}): Promise<AgentPromptResult> {
    this.promptCalls.push({ text, options })
    if (this.behavior.prompt) return this.behavior.prompt({ text, options, emit: () => undefined })
    return { stopReason: 'end_turn', text: '{}' }
  }

  close(): void {
    this.closed = true
  }

  async waitForExit(): Promise<void> {}
}

interface DeliveryScenario {
  /** native 根回合返回的原始文本（原样进入 extractJsonValue）。 */
  text?: string
  /** 一次性 CLI 收到的交付载荷（先过 req.zodSchema.parse，再进共享解析）。 */
  cliPayload?: unknown
  /** 覆盖默认单项文档契约（多交付必需项对照用）。 */
  expectedOutputs?: ReturnType<typeof genericDocumentExecution>['expectedOutputs']
}

/** CLEANUP-03：同一交付契约分别走 native_session 与一次性 structured CLI，返回两侧可断言的执行结果。 */
async function runThroughBranch(mode: 'native' | 'cli', scenario: DeliveryScenario) {
  const dir = mkdtempSync(join(tmpdir(), 'tk-generic-delivery-parity-'))
  tempDirs.push(dir)
  const store = new AdeStore(':memory:')
  if (mode === 'native') seedVerifiedSessionObservation(store)
  else seedVerifiedCodexObservation(store)
  const guardrails = new GuardrailEngine(store, getToolSpec)
  const service = mode === 'native'
    ? new AgentSessionService(store, {
        dataDir: dir,
        createSession: (driverOptions) => new FakeDriver(driverOptions, {
          prompt: async () => ({ stopReason: 'end_turn', text: scenario.text ?? '{}' })
        })
      })
    : null
  store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'cli_codex' })
  const projectId = store.createProject({ name: '交付解析对照', category: 'SaaS' }).id
  const task = store.createTask({
    projectId,
    taskType: 'content',
    title: '对照同一交付契约',
    description: '同一输入分别走 native 与一次性 CLI。',
    agentRole: 'creative',
    execution: {
      ...genericDocumentExecution([]),
      ...(scenario.expectedOutputs ? { expectedOutputs: scenario.expectedOutputs } : {}),
      ...(mode === 'native' ? { runtimeMode: 'native_session' as const } : {})
    }
  })
  const cliRunnerOverride: typeof runStructuredCli = async (req) => {
    const data = req.zodSchema.parse(scenario.cliPayload)
    return {
      data,
      rawOutput: JSON.stringify(scenario.cliPayload),
      modelUsed: 'fake-model',
      durationMs: 1
    } as StructuredCliResult<typeof data>
  }
  try {
    const result = await runTaskExecutor({
      store,
      guardrails,
      dataDir: dir,
      taskId: task.id,
      ...(service ? { agentSessions: service } : { cliRunnerOverride })
    })
    return { store, task, result }
  } finally {
    service?.closeAll()
  }
}

const SINGLE_REPORT_AND_ORDERS = [
  { key: 'report', kind: 'document' as const, required: true, acceptanceCriteria: [] },
  { key: 'orders', kind: 'structured_data' as const, format: 'csv' as const, required: true, acceptanceCriteria: [] }
]

// V1.5 宿主策略默认解锁：选择策略未设置已是产品默认打开，执行前会做真实握手探测。
// 本文件验证的是交付 / 停止 / 账本机制本身（桩驱动没有实现探测协议），显式 off 恢复改动前路径，
// 验证记录沿用夹具里手工种下的那条。
process.env.ADE_NATIVE_SESSION_HOST_SELECTION = 'off'

describe('CLEANUP-03 native 与一次性 CLI 的交付解析一致性', () => {
  it('same single-document contract registers the same artifact and review outcome on both branches', async () => {
    const text = JSON.stringify({ summary: '原生交付完成', body: '这是原生分支的正文', outputs: [] })
    const native = await runThroughBranch('native', { text })
    try {
      const cli = await runThroughBranch('cli', {
        cliPayload: { summary: 'CLI 交付完成', body: '这是 CLI 分支的正文', outputs: [] }
      })
      try {
        expect(native.result.run.status, native.result.run.errorMessage ?? '').toBe('succeeded')
        expect(cli.result.run.status, cli.result.run.errorMessage ?? '').toBe('succeeded')
        expect(native.result.task.status).toBe('review')
        expect(cli.result.task.status).toBe('review')

        const nativeAssets = native.store.listTaskArtifacts(native.task.id)
        const cliAssets = cli.store.listTaskArtifacts(cli.task.id)
        expect(nativeAssets.map(({ kind }) => kind)).toEqual(['document'])
        expect(cliAssets.map(({ kind }) => kind)).toEqual(['document'])
        expect(readFileSync(nativeAssets[0].filePath, 'utf8')).toContain('这是原生分支的正文')
        expect(readFileSync(cliAssets[0].filePath, 'utf8')).toContain('这是 CLI 分支的正文')
      } finally {
        cli.store.close()
      }
    } finally {
      native.store.close()
    }
  }, 20_000)

  it('same multi-delivery contract yields the same artifact kinds and review outcome on both branches', async () => {
    const multiPayload = {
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
    const native = await runThroughBranch('native', {
      text: JSON.stringify(multiPayload),
      expectedOutputs: SINGLE_REPORT_AND_ORDERS
    })
    try {
      const cli = await runThroughBranch('cli', {
        cliPayload: multiPayload,
        expectedOutputs: SINGLE_REPORT_AND_ORDERS
      })
      try {
        expect(native.result.run.status, native.result.run.errorMessage ?? '').toBe('succeeded')
        expect(cli.result.run.status, cli.result.run.errorMessage ?? '').toBe('succeeded')
        expect(native.result.task.status).toBe('review')
        expect(cli.result.task.status).toBe('review')
        expect(native.store.listTaskArtifacts(native.task.id).map(({ kind }) => kind).sort())
          .toEqual(['document', 'structured_data'])
        expect(cli.store.listTaskArtifacts(cli.task.id).map(({ kind }) => kind).sort())
          .toEqual(['document', 'structured_data'])
      } finally {
        cli.store.close()
      }
    } finally {
      native.store.close()
    }
  }, 20_000)

  it('an empty body fails identically on both branches without registering artifacts', async () => {
    const text = JSON.stringify({ summary: '看似完成', body: '   ', outputs: [] })
    const native = await runThroughBranch('native', { text })
    try {
      const cli = await runThroughBranch('cli', { cliPayload: { summary: '看似完成', body: '   ', outputs: [] } })
      try {
        expect(native.result.run.status).toBe('failed')
        expect(cli.result.run.status).toBe('failed')
        expect(native.result.run.errorMessage).toContain('没有必需的正文输出')
        expect(cli.result.run.errorMessage).toContain('没有必需的正文输出')
        expect(native.result.task.status).toBe('failed')
        expect(cli.result.task.status).toBe('failed')
        expect(native.store.listTaskArtifacts(native.task.id)).toEqual([])
        expect(cli.store.listTaskArtifacts(cli.task.id)).toEqual([])
      } finally {
        cli.store.close()
      }
    } finally {
      native.store.close()
    }
  }, 20_000)

  it('missing required multi deliveries fail identically on both branches', async () => {
    const partial = { summary: '只交了报告', deliveries: [{ key: 'report', body: '# 报告' }] }
    const native = await runThroughBranch('native', {
      text: JSON.stringify(partial),
      expectedOutputs: SINGLE_REPORT_AND_ORDERS
    })
    try {
      const cli = await runThroughBranch('cli', { cliPayload: partial, expectedOutputs: SINGLE_REPORT_AND_ORDERS })
      try {
        expect(native.result.run.status).toBe('failed')
        expect(cli.result.run.status).toBe('failed')
        expect(native.result.run.errorMessage).toContain('缺少必需产物 orders')
        expect(cli.result.run.errorMessage).toContain('缺少必需产物 orders')
        expect(native.store.listTaskArtifacts(native.task.id)).toEqual([])
        expect(cli.store.listTaskArtifacts(cli.task.id)).toEqual([])
      } finally {
        cli.store.close()
      }
    } finally {
      native.store.close()
    }
  }, 20_000)

  it('native non-JSON root text cannot fake a success', async () => {
    const native = await runThroughBranch('native', { text: '这不是 JSON 交付' })
    try {
      expect(native.result.run.status).toBe('failed')
      expect(native.result.run.errorMessage).toContain('Failed to extract valid JSON')
      expect(native.store.listTaskArtifacts(native.task.id)).toEqual([])
    } finally {
      native.store.close()
    }
  }, 20_000)
})
