/**
 * V1.5-05C 宿主入口（C1）：按（store 实例，项目）记忆化的协调器登记处。
 *
 * WorkflowRunCoordinator 是「单一推进者」：只有登记这个运行的实例能推进它（决定、重试、
 * 派生），别的实例只能读到库里的投影。一个进程里每个项目必须有且只有一个协调器实例，
 * Project Loop 与管家工具都从这里拿，工具找到的才是正在推进运行的实例。
 * 记忆化键是（store 实例，projectId）：同一连接同一项目两次取到同一个协调器；
 * 不同项目各有各的回执账本与授权清单，互不影响。依赖（执行器注册表、会话服务、数据目录、
 * 按项目的授权清单）全部从参数进来，本模块不 import 任何生产单例——测试可以注入
 * 夹具注册表与假驱动，生产装配点（createUtilityRuntime）把真实依赖传进来；
 * Loop 的启动入口在 executor/workflow-start，管家工具在 bot/tool-handlers，都从这里取宿主。
 * 授权清单每次核对时重读装配点的来源：项目授权变了，在途运行下一次核对就按新清单判。
 *
 * 生命周期：dispose 移除记忆化条目（之后 getProjectWorkflowHost 会建一个新的协调器，
 * 库里已有的运行在新实例里按既有约定只作投影，不续跑）；宿主数据库关闭后再取，
 * 探测到库已关闭就抛出明确错误并丢弃指向已关闭库的记忆化条目，不留一个还会被取用的死实例。
 * 协调器的状态词汇（batchStatus、source、ItemRunState）在这里原样透出，宿主侧不另造一套。
 */
import { packArticleSelection, type PackArticleSelection } from '../acceptance/pack-article-evidence'
import { getWorkflowRun } from '../db/workflow-runs'
import { assemblePackArticle } from '../acceptance/assemble-pack-article'
import type { Asset } from '../../shared/contracts'
import type { ProjectArtifactStore } from '../../shared/workflow/artifact-scope'
import {
  AuthorityGrant,
  type AuthorityDeniedError,
  type AuthorityGrantEntries
} from '../workflow/authority'
import type { PackIdentity, PackRef } from '../../shared/workflow/pack-contract'
import { bindPackTools, loadPackKit, PackExecutionError, type PackExecutionDeps } from '../workflow/pack-execution'
import { ReceiptStore } from '../workflow/receipts'
import type {
  DecisionOutcome,
  DecisionSubmission,
  ItemRunState,
  PendingReview,
  RunAssociation,
  RunItemStatus,
  RunStatus,
  WorkflowExecutorRegistry
} from '../workflow/run'
import { WorkflowRunCoordinator } from '../workflow/run'
import type { WorkflowBatchStatus } from '../db/workflow-runs'
import type { RestrictedTextSessions } from '../agent-session/restricted-text'
import type { AdeStore } from '../db/store'
import { WorkflowAgentDelegationPort, type DelegationAgentSessions } from './workflow-agent-delegation'

// 协调器的状态词汇原样透出：宿主侧类型不另造一套（05 规格 §7.1 的词表只有一份）
export type {
  DecisionOutcome,
  DecisionSubmission,
  ItemRunState,
  PendingReview,
  RunAssociation,
  RunItemStatus,
  RunStatus,
  WorkflowBatchStatus
}

export interface WorkflowHostDeps {
  readonly observeItemFailure?: (error: unknown, state: 'failed' | 'cancelled') => void
  readonly restrictedText?: RestrictedTextSessions
  readonly packAuthorityFor?: (projectId: string) => AuthorityGrantEntries
  /** Explicit staging assembly gate. The desktop and R3.3 intake do not set it. */
  readonly enableStagingArticleAssembly?: boolean
  readonly packExecutionFor?: (projectId: string) => PackExecutionDeps | undefined
  /** 执行器注册表：宿主装配点注入；测试注入夹具注册表。 */
  readonly registry: WorkflowExecutorRegistry
  /** 真实委派端口经它打开会话（AgentSessionService 或结构兼容的替身）。 */
  readonly sessions: DelegationAgentSessions
  /** 宿主数据目录：端口在其下建 runs/<runId> 的工作目录。 */
  readonly dataDir: string
  /**
   * 按项目发放的授权清单来源：清单内容由宿主装配点决定（明确、可配置），
   * 这里只负责按它构造本项目的一份 AuthorityGrant，不写死任何测试值。
   */
  readonly authorityFor: (projectId: string) => AuthorityGrantEntries
  /** 按项目的产物登记（可选）：完成的条目把必需输出登记为项目产物。 */
  readonly artifactsFor?: (projectId: string) => ProjectArtifactStore
}

export interface ProjectWorkflowHost {
  readonly projectId: string
  assembleAcceptedArticle(selection: PackArticleSelection): Asset
  /** Resolve and compile only the confirmed catalog selection, without opening a provider. */
  previewPack(pack: PackRef, identity: PackIdentity, taskId?: string): {
    kit: ReturnType<typeof loadPackKit>
    plan: ReturnType<typeof bindPackTools>['plan']
  }
  /** 本项目唯一的执行器注册表（依赖注入的那一份）。 */
  readonly registry: WorkflowExecutorRegistry
  /** 真实委派端口：经注入的会话服务在归属 Task 名下委派。 */
  readonly port: WorkflowAgentDelegationPort
  /** 本项目一份回执账本：意图、回执与对账结论都在这里。 */
  readonly receiptStore: ReceiptStore
  /** 本项目一份授权清单。 */
  readonly grant: AuthorityGrant
  /** 本项目唯一的协调器实例：Loop 与工具都经它操作运行。 */
  readonly coordinator: WorkflowRunCoordinator
}

/** 同一个 store 实例下按项目记忆化的宿主；WeakMap 让随连接关闭一起可回收。 */
const hostsByStore = new WeakMap<AdeStore, Map<string, ProjectWorkflowHost>>()
/** 创建宿主时用的那份依赖；用于核对同一（store，项目）后来的取用没有换装配。 */
const depsByHost = new WeakMap<ProjectWorkflowHost, WorkflowHostDeps>()

/** 库已关闭时 prepare 会抛 ERR_INVALID_STATE；探测一次，不留指向已关闭库的实例。 */
function assertStoreUsable(store: AdeStore): void {
  try {
    store.db.prepare('SELECT 1').get()
  } catch {
    throw new Error('宿主数据库已关闭：不能再用它取用或创建 Workflow 宿主；请重新打开数据库后按新实例取用')
  }
}

/**
 * 授权清单随来源变化（05D 规格 §4.2「项目授权变更立即作用于在途检查」）：每次核对都重读装配点
 * 给的清单，再叠加本宿主做过的撤销。装配点后来收回的能力，在途运行下一次核对就被拒——
 * 不必为此销毁协调器，销毁会丢掉取消信号与回执。
 */
class LiveAuthorityGrant extends AuthorityGrant {
  private readonly revokedByHost = {
    executors: new Set<string>(),
    capabilities: new Set<string>()
  }

  constructor(
    projectId: string,
    private readonly source: () => AuthorityGrantEntries
  ) {
    super(projectId, source())
  }

  override revokeExecutor(key: string): void {
    this.revokedByHost.executors.add(key)
  }

  override revokeCapability(name: string): void {
    this.revokedByHost.capabilities.add(name)
  }

  override get revoked(): readonly string[] {
    return [...this.revokedByHost.executors].sort()
  }

  override allowsExecutor(key: string): { allowed: boolean; denial?: AuthorityDeniedError } {
    return this.snapshot().allowsExecutor(key)
  }

  override allowsCapability(name: string): { allowed: boolean; denial?: AuthorityDeniedError } {
    return this.snapshot().allowsCapability(name)
  }

  /** 当前有效的清单：来源此刻的清单，减去本宿主撤销过的。 */
  private snapshot(): AuthorityGrant {
    const grant = new AuthorityGrant(this.projectId, this.source())
    for (const key of this.revokedByHost.executors) grant.revokeExecutor(key)
    for (const name of this.revokedByHost.capabilities) grant.revokeCapability(name)
    return grant
  }
}

/**
 * 按（store 实例，projectId）取本项目唯一的 Workflow 宿主。
 * 依赖只在第一次创建时生效并被记住：同一个（store，项目）之后传不同的 deps 是装配错误，
 * 直接抛出，不静默沿用第一份——两份依赖（比如两个注册表）会让「同一个协调器」名不副实。
 */
export function getProjectWorkflowHost(
  store: AdeStore,
  projectId: string,
  deps: WorkflowHostDeps
): ProjectWorkflowHost {
  assertStoreUsable(store)
  const hosts = hostsByStore.get(store)
  const existing = hosts?.get(projectId)
  if (existing) {
    if (depsByHost.get(existing) !== deps) {
      throw new Error(
        `项目 ${projectId} 的 Workflow 宿主已经按另一份依赖创建：同一（数据库，项目）必须复用同一份依赖对象`
      )
    }
    return existing
  }
  if (!store.getProject(projectId)) {
    throw new Error(`项目 ${projectId} 不存在：Workflow 宿主挂在真实项目上，不给不存在的项目建实例`)
  }
  const grant = new LiveAuthorityGrant(projectId, () => deps.authorityFor(projectId))
  const port = new WorkflowAgentDelegationPort(store, deps.sessions, deps.dataDir, { restrictedText: deps.restrictedText })
  const receiptStore = new ReceiptStore()
  const packAuthorityFor = deps.packAuthorityFor
  const packExecution = deps.packExecutionFor?.(projectId)
  const coordinator = new WorkflowRunCoordinator({
    registry: deps.registry,
    packExecution,
    deliveryDataDir: deps.dataDir,
    observeItemFailure: deps.observeItemFailure,
    grant,
    ...(packAuthorityFor ? { packGrant: new LiveAuthorityGrant(projectId, () => packAuthorityFor(projectId)) } : {}),
    port,
    store,
    receiptStore,
    ...(deps.artifactsFor ? { artifacts: deps.artifactsFor(projectId) } : {})
  })
  const host: ProjectWorkflowHost = {
    projectId,
    assembleAcceptedArticle(selection) {
      if (!deps.enableStagingArticleAssembly || !packExecution) {
        throw new Error('PACK_ARTICLE_STAGING_ASSEMBLY_DISABLED')
      }
      const input = packArticleSelection.parse(selection)
      const run = getWorkflowRun(store, input.runId)
      if (run?.projectId !== projectId || !run.confirmed.pack) throw new Error('PACK_ARTICLE_RUN_UNAVAILABLE')
      if (run.kitId !== 'article-production' || !['3.0.0','3.1.0','3.2.0'].includes(run.kitVersion) ||
          run.confirmed.pack.version !== run.kitVersion) throw Error('PACK_ARTICLE_EDITION_UNAVAILABLE')
      loadPackKit(packExecution, run.confirmed.pack, { id: 'article-production', version: run.kitVersion })
      return assemblePackArticle(store, deps.dataDir, projectId, receiptStore, input)
    },
    previewPack(pack, identity, taskId) {
      if (!packExecution || packExecution.projectId !== projectId) throw new PackExecutionError('PACK_PROJECT_UNAVAILABLE')
      const kit = loadPackKit(packExecution, pack, identity)
      const reviewer = kit.steps.some((step) => step.type === 'agent' && step.reviewerRole)
        ? store.getRuntimeBinding('compliance', projectId)
        : undefined
      return { kit, plan: bindPackTools(packExecution, pack, kit, reviewer, taskId).plan }
    },
    registry: deps.registry,
    port,
    receiptStore,
    grant,
    coordinator
  }
  depsByHost.set(host, deps)
  if (!hosts) {
    hostsByStore.set(store, new Map([[projectId, host]]))
  } else {
    hosts.set(projectId, host)
  }
  return host
}

/**
 * 这个运行此刻是否由本进程的协调器推进。没有本项目 的宿主、或宿主里没有这个运行（重启之后、
 * 别的进程登记的）都返回 false：它们在库里只有投影，不续跑。运行行不存在也返回 false。
 */
export function isWorkflowRunLocal(store: AdeStore, projectId: string, runId: string): boolean {
  const host = hostsByStore.get(store)?.get(projectId)
  if (!host) return false
  if (!store.getWorkflowRun(runId)) return false
  return host.coordinator.status(runId).source === 'memory'
}

/**
 * 审查 FIX-06：只读读取一次本进程协调器的运行状态快照（不创建宿主、不重复调用 status）。
 * 运行不在本进程内存、没有已装配宿主或库不可读时返回 null，由调用方按库里投影处理。
 */
export function peekLocalWorkflowRunStatus(
  store: AdeStore,
  projectId: string,
  runId: string
): RunStatus | null {
  const host = hostsByStore.get(store)?.get(projectId)
  if (!host) return null
  try {
    const status = host.coordinator.status(runId)
    return status.source === 'memory' && status.projectId === projectId ? status : null
  } catch {
    return null
  }
}

/**
 * 让本进程里推进这些运行的协调器立刻停止：取消意图先落库、再发中断信号（coordinator.cancelRun 的顺序）。
 * 不在本进程内存里的运行这里不碰——调用方已经把取消意图落了库，推进它的实例读到意图后停止派工。
 * 返回本进程实际发出停止信号的运行数。
 */
export function cancelLocalWorkflowRuns(
  store: AdeStore,
  projectId: string,
  runIds: readonly string[]
): number {
  const host = hostsByStore.get(store)?.get(projectId)
  if (!host) return 0
  let stopped = 0
  for (const runId of runIds) {
    if (!store.getWorkflowRun(runId)) continue
    if (host.coordinator.status(runId).source !== 'memory') continue
    host.coordinator.cancelRun(runId)
    stopped += 1
  }
  return stopped
}

/**
 * 移除记忆化的宿主：之后 getProjectWorkflowHost 会建一个新的协调器（新的内存与回执账本）。
 * 库里的运行行不受影响——它们在新实例里按既有约定只作投影，恢复属下一轮。
 * 不指定 projectId 时清掉这个库上全部项目的宿主。宿主里的会话由调用方负责关闭
 * （会话服务归装配点所有，不在这里替它关）。
 */
export function disposeProjectWorkflowHost(store: AdeStore, projectId?: string): void {
  const hosts = hostsByStore.get(store)
  if (!hosts) return
  if (projectId === undefined) {
    hostsByStore.delete(store)
    return
  }
  hosts.delete(projectId)
  if (hosts.size === 0) hostsByStore.delete(store)
}
