/**
 * V1.5-04 运行实验的公共装配：03 夹具的模拟执行器 + 经 ADE 执行端口调用的模拟 Agent。
 * 图内的 agent 步骤一律通过端口委派；端口记录收到的请求，可注入故障。
 * 05B 起每个夹具自带一个宿主数据库（临时目录里的 SQLite 文件）：
 * 运行关联、取消意图与条目投影都落在这个库里，workflow_runs.project_id 外键指向 projects，
 * 所以夹具把测试项目登记成真实项目行。这里是测试数据层，允许出现领域词汇；
 * src/utility/workflow/ 的通用层由 WK01 静态检查守护。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemorySaver } from '@langchain/langgraph'
import { ProjectArtifactStore } from '../../../shared/workflow/artifact-scope'
import type { WorkflowKit } from '../../../shared/workflow/kit-contract'
import { AdeStore } from '../../db/store'
import { AuthorityGrant } from '../../workflow/authority'
import type { AdeExecutionPort, AgentDelegationRequest, AgentDelegationResult } from '../../workflow/ade-execution-port'
import { compileKit } from '../../workflow/compile'
import { confirmPlan, planRun, type ConfirmedPlan, type RunItemSpec, type TrialPlan } from '../../workflow/confirmation'
import type { RunFaults } from '../../workflow/run'
import { WorkflowRunCoordinator } from '../../workflow/run'
import { ReceiptStore, type Reconciler } from '../../workflow/receipts'
import * as video from '../fixtures/workflow-kit/ecommerce-video'
import * as novel from '../fixtures/workflow-kit/interactive-novel'
import * as research from '../fixtures/workflow-kit/market-research'
import { createFixtureRegistry, loadFixtureKits, type FixtureRegistry } from './workflow-kit-fixture'

export const videoKitAt = (dir?: string): WorkflowKit => loadKit('ecommerceVideo', dir)
export const novelKitAt = (dir?: string): WorkflowKit => loadKit('interactiveNovel', dir)
export const researchKitAt = (dir?: string): WorkflowKit => loadKit('marketResearch', dir)

function loadKit(name: keyof ReturnType<typeof loadFixtureKits>, dir?: string): WorkflowKit {
  return loadFixtureKits(dir)[name]
}

export interface MockAgentSet {
  video: ReturnType<typeof video.mockAgents>
  novel: ReturnType<typeof novel.mockAgents>
  research: ReturnType<typeof research.mockAgents>
}

export interface RecordedDelegation {
  readonly request: AgentDelegationRequest
  readonly at: number
}

export interface MockPort {
  readonly port: AdeExecutionPort
  readonly requests: RecordedDelegation[]
  /** 让下一次对指定能力的委派抛错（注入故障用）。 */
  failNext: (capability: string, reason: string) => void
  /** 换一组模拟 Agent（相当于人工修复后重新委派）。 */
  setAgents: (next: MockAgentSet) => void
  /** 为新增领域的能力挂一个模拟实现（WK01：新领域只加数据与实现）。 */
  onCapability: (capability: string, impl: (input: Record<string, unknown>) => unknown) => void
}

/** 模拟 ADE 执行端口：按能力分发到 03 夹具的模拟 Agent，记录请求，可注入故障。 */
export function createMockPort(initial: MockAgentSet): MockPort {
  const requests: RecordedDelegation[] = []
  const failures = new Map<string, string>()
  let current = initial
  const extraImpls = new Map<string, (input: Record<string, unknown>) => unknown>()
  const port: AdeExecutionPort = {
    executeAgent(request: AgentDelegationRequest): AgentDelegationResult {
      requests.push({ request, at: requests.length + 1 })
      const capability = request.requires[0]
      const extra = extraImpls.get(String(capability))
      if (extra) {
        return {
          executionRef: `mock-extra:${request.workflowRunId}:${request.itemId}:${request.nodeId}`,
          output: extra(request.inputs as Record<string, unknown>)
        }
      }
      const failure = failures.get(capability)
      if (failure) {
        failures.delete(capability)
        throw new Error(failure)
      }
      const inputs = request.inputs as Record<string, never>
      switch (capability) {
        case 'video_generation': {
          // 修订号决定生成轮次：重做条目得到新的候选；候选列表按端口契约展开成数组
          const result = current.video.video_generation({
            ...(inputs as unknown as { shots: video.PlannedShots }),
            round: request.revision
          })
          return {
            executionRef: `mock-gen:${request.workflowRunId}:${request.itemId}:${request.nodeId}`,
            output: result.candidates
          }
        }
        case 'structured_generation':
          return {
            executionRef: `mock-adapt:${request.workflowRunId}:${request.itemId}:${request.nodeId}`,
            output: current.novel.structured_generation({ source: (inputs as unknown as { source: novel.BookStructure }).source })
          }
        case 'evidence_citation': {
          // 事实列表按端口契约展开成数组
          const result = current.research.evidence_citation({
            sources: (inputs as unknown as { sources: readonly research.SourceDoc[] }).sources
          })
          return {
            executionRef: `mock-extract:${request.workflowRunId}:${request.itemId}:${request.nodeId}`,
            output: result.facts
          }
        }
        case 'fact_checking':
          return {
            executionRef: `mock-review:${request.workflowRunId}:${request.itemId}:${request.nodeId}`,
            output: current.research.fact_checking({ facts: (inputs as unknown as { facts: readonly research.Fact[] }).facts }).review
          }
        default:
          throw new Error(`模拟端口没有能力「${String(capability)}」的委派实现`)
      }
    }
  }
  return {
    port,
    requests,
    failNext: (capability, reason) => failures.set(capability, reason),
    setAgents: (next: MockAgentSet) => {
      current = next
    },
    onCapability: (capability, impl) => {
      extraImpls.set(capability, impl)
    }
  }
}

/** 三组夹具用到的全部执行器与能力；测试可以按需撤销或补充。 */
export function createGrant(
  projectId: string,
  extra: { executors?: readonly string[]; capabilities?: readonly string[] } = {}
): AuthorityGrant {
  return new AuthorityGrant(projectId, {
    executors: [
      'shot.plan@1.0.0',
      'shot.qc@1.0.0',
      'video.compose@1.0.0',
      'book.parse@1.0.0',
      'story.validate@1.0.0',
      'story.compile@1.0.0',
      ...(extra.executors ?? [])
    ],
    capabilities: ['video_generation', 'structured_generation', 'evidence_citation', 'fact_checking', ...(extra.capabilities ?? [])]
  })
}

export interface RunFixture {
  readonly registry: FixtureRegistry
  readonly videoMocks: ReturnType<typeof createFixtureRegistry>['video']
  readonly grant: AuthorityGrant
  readonly mock: MockPort
  readonly coordinator: WorkflowRunCoordinator
  readonly artifacts: ProjectArtifactStore
  readonly receiptStore: ReceiptStore
  /** 宿主数据库：运行关联落在这里；dataDir 是所在的临时目录，测试结束后整体删掉。 */
  readonly store: AdeStore
  readonly dataDir: string
  readonly projectId: string
}

/** 关闭夹具数据库并删除临时目录；测试的 afterEach 里调用，避免临时文件堆积。 */
export function disposeRunFixture(fixture: RunFixture): void {
  fixture.store.close()
  rmSync(fixture.dataDir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
}

export interface RunFixtureOptions {
  readonly projectId?: string
  readonly executorFault?: video.VideoFault
  readonly agentFault?: video.AgentFault
  readonly novelFault?: novel.AdaptFault
  readonly checkpointer?: MemorySaver
  readonly extraGrant?: { executors?: readonly string[]; capabilities?: readonly string[] }
  readonly registry?: FixtureRegistry
  readonly keepArtifacts?: boolean
}

export function createRunFixture(options: RunFixtureOptions = {}): RunFixture {
  const projectId = options.projectId ?? 'p-demo'
  const created = createFixtureRegistry(options.executorFault ?? {})
  const registry = options.registry ?? created.registry
  const agents: MockAgentSet = {
    video: video.mockAgents(options.agentFault ?? {}),
    novel: novel.mockAgents(options.novelFault ?? {}),
    research: research.mockAgents()
  }
  const mock = createMockPort(agents)
  const grant = createGrant(projectId, options.extraGrant)
  const artifacts = new ProjectArtifactStore(projectId)
  const receiptStore = new ReceiptStore()
  // 每个夹具一个独立的 SQLite 文件：运行关联的落库与跨实例行为在这上面验证
  const dataDir = mkdtempSync(join(tmpdir(), 'tk-money-run-fixture-'))
  const store = new AdeStore(join(dataDir, 'store.sqlite'))
  // workflow_runs.project_id 外键指向 projects：把测试项目登记成真实项目行
  const now = new Date().toISOString()
  store.db
    .prepare('INSERT INTO projects (id, name, category, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(projectId, `夹具项目 ${projectId}`, '夹具', now, now)
  const coordinator = new WorkflowRunCoordinator({
    registry,
    grant,
    port: mock.port,
    store,
    checkpointer: options.checkpointer,
    artifacts: options.keepArtifacts === false ? undefined : artifacts,
    receiptStore
  })
  return {
    registry,
    videoMocks: created.video,
    grant,
    mock,
    coordinator,
    artifacts,
    receiptStore,
    store,
    dataDir,
    projectId
  }
}

/** 试算并确认：返回启动所需的确认快照。 */
export function planAndConfirm(
  registry: FixtureRegistry,
  kit: WorkflowKit,
  items: readonly RunItemSpec[],
  overrides: { modelConfig?: unknown; budget?: unknown; goal?: string } = {}
): { trial: TrialPlan; confirmed: ConfirmedPlan } {
  const outcome = compileKit(kit, registry)
  if (!outcome.ok) throw new Error(`夹具 Kit 应当通过校验：${JSON.stringify(outcome.issues)}`)
  const trial = planRun({
    plan: outcome.plan,
    items,
    modelConfig: overrides.modelConfig ?? { model: 'mock-generation-v1' },
    budget: overrides.budget ?? { limit: 1000 },
    goal: overrides.goal ?? '按既定方法完成本批条目'
  })
  return { trial, confirmed: confirmPlan(trial) }
}

/** 运行配置的统一默认值：试算与启动必须携带同一组值，否则 planHash 会失配。 */
export const RUN_DEFAULTS = {
  modelConfig: { model: 'mock-generation-v1' },
  budget: { limit: 1000 },
  goal: '按既定方法完成本批条目'
} as const

/** 试算、确认并启动一次运行；省去每个用例重复传递默认配置。 */
export function startConfirmedRun(
  fixture: RunFixture,
  kit: WorkflowKit,
  items: readonly RunItemSpec[],
  requestId: string,
  extras: {
    candidateDigest?: (value: unknown) => string
    modelConfig?: unknown
    budget?: unknown
    goal?: string
    reconciler?: Reconciler
    faults?: RunFaults
  } = {}
): { assoc: ReturnType<WorkflowRunCoordinator['startRun']>; confirmed: ConfirmedPlan } {
  const modelConfig = extras.modelConfig ?? RUN_DEFAULTS.modelConfig
  const budget = extras.budget ?? RUN_DEFAULTS.budget
  const goal = extras.goal ?? RUN_DEFAULTS.goal
  const { confirmed } = planAndConfirm(fixture.registry, kit, items, { modelConfig, budget, goal })
  const assoc = fixture.coordinator.startRun({
    projectId: fixture.projectId,
    requestId,
    kit,
    confirmed,
    items,
    modelConfig,
    budget,
    goal,
    candidateDigest: extras.candidateDigest,
    reconciler: extras.reconciler,
    faults: extras.faults
  })
  return { assoc, confirmed }
}

/** 电商视频夹具的两个条目（条目 ID 即商品标识）。 */
export const videoItems = (briefs?: readonly [video.ProductBrief, video.ProductBrief]): RunItemSpec[] => {
  const shotListFor = (productId: string): video.ShotList =>
    productId === video.inputs.productA.productId ? video.inputs.shotListA : video.inputs.shotListB
  const [a, b] = briefs ?? [video.inputs.productA, video.inputs.productB]
  return [
    { itemId: a.productId, input: { product: a, shotList: shotListFor(a.productId) } },
    { itemId: b.productId, input: { product: b, shotList: shotListFor(b.productId) } }
  ]
}

export const novelItems: RunItemSpec[] = [
  { itemId: novel.inputs.alpha.bookId, input: { book: novel.inputs.alpha, chapterLimit: novel.inputs.chapterLimit } },
  { itemId: novel.inputs.beta.bookId, input: { book: novel.inputs.beta, chapterLimit: novel.inputs.chapterLimit } }
]

export const researchItems: RunItemSpec[] = [{ itemId: 'batch-1', input: { sources: research.inputs.sources } }]

/**
 * 电商视频运行的决定摘要函数：与夹具执行器核对的是同一个摘要。
 * 候选端口可能携带结论列表或完整质检报告，两者都归一到结论列表。
 */
export const videoVerdictsOf = (value: unknown): readonly video.Verdict[] =>
  Array.isArray(value) ? (value as readonly video.Verdict[]) : (value as video.QcReport).verdicts

export const videoCandidateDigest = (value: unknown): string => video.candidateSetSha256(videoVerdictsOf(value))

export const videoApprove = (report: video.QcReport | readonly video.Verdict[]) => {
  const digest = video.candidateSetSha256(videoVerdictsOf(report))
  return { action: 'approve', digest, payload: { action: 'approve' as const, candidateSetSha256: digest } }
}
