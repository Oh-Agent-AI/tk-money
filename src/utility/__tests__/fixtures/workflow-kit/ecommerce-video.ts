/**
 * 夹具 · 电商视频（Workflow Kit V0.1 §6）。
 * 两款商品各十镜：A 的第三镜待审，B 的第二镜首次质检失败，随后各镜乱序返回。
 * 模拟执行器与 Agent 注入固定返回，不调用真实模型；断言只描述必须观察到的结果，供 04 的图运行直接复用。
 * 每镜每轮最多三个候选、三轮用尽转人工，是本样本的设定，不是全局默认值。
 */
import { createHash } from 'node:crypto'
import type { ExecutorDescriptor } from '../../../../shared/workflow/kit-contract'
import type { ExecutorImplementation } from '../../../../shared/workflow/executor-registry'

export const scenario = {
  given: '两款商品各十镜。A 的第三镜待审，B 的第二镜首次质检失败，随后各镜乱序返回',
  fault: 'B-s2 首次质检得到可返工的软错误；另有黑帧、商品引用错误、音画不同步三个硬错误候选',
  expected: 'A 其余九镜与 B 的全部镜头可继续；B 只重做第二镜；批准后每款十镜顺序正确、各合成一次；三个硬错误候选均不能放行'
} as const

export const HARD_ERRORS = ['black_frame', 'wrong_product', 'av_desync'] as const
export const MAX_CANDIDATES_PER_SHOT = 3
export const MAX_ATTEMPTS_PER_SHOT = 3

export interface ProductBrief {
  readonly productId: string
  readonly title: string
  readonly character: string
}
export interface Shot {
  readonly shotId: string
  readonly index: number
  readonly beat: string
}
export interface ShotList {
  readonly productId: string
  readonly shots: readonly Shot[]
}
export interface PlannedShot extends Shot {
  readonly itemId: string
  readonly productRef: string
  readonly characterRef: string
}
export interface PlannedShots {
  readonly productId: string
  readonly shots: readonly PlannedShot[]
}
export interface Candidate {
  readonly shotId: string
  readonly index: number
  readonly productId: string
  readonly productRef: string
  readonly characterRef: string
  readonly candidateId: string
  readonly hardErrors: readonly string[]
}
export type VerdictStatus = 'pass' | 'rework' | 'hard_fail'
export interface Verdict {
  readonly shotId: string
  readonly index: number
  readonly status: VerdictStatus
  readonly attempts: number
  readonly releasedCandidateId: string | null
  readonly reason: string | null
}
export interface QcReport {
  readonly productId: string
  readonly verdicts: readonly Verdict[]
  readonly passed: boolean
}
export interface ReviewDecision {
  readonly action: 'approve' | 'reject'
  readonly candidateSetSha256: string
}
export interface VideoRender {
  readonly productId: string
  readonly renderId: string
  readonly order: readonly string[]
}

function shotList(productId: string): ShotList {
  return {
    productId,
    shots: Array.from({ length: 10 }, (_, i) => ({ shotId: `${productId}-s${i + 1}`, index: i + 1, beat: `镜头 ${i + 1}` }))
  }
}

export const inputs = {
  productA: { productId: 'A', title: '保温杯', character: '小林' },
  productB: { productId: 'B', title: '露营灯', character: '小周' },
  shotListA: shotList('A'),
  shotListB: shotList('B')
}

export const EXECUTORS = {
  plan: {
    id: 'shot.plan',
    version: '1.0.0',
    inputs: { product: 'product.brief.v1', shotList: 'video.shotlist.v1' },
    outputs: { shots: 'video.shots.v1' },
    effect: 'pure',
    capabilities: ['shot_planning'],
    replay: 'safe'
  },
  qc: {
    id: 'shot.qc',
    version: '1.0.0',
    inputs: { candidates: 'video.candidates.v1' },
    outputs: { verdicts: 'video.qc.v1', passed: 'boolean' },
    effect: 'pure',
    capabilities: ['shot_qc'],
    replay: 'safe'
  },
  compose: {
    id: 'video.compose',
    version: '1.0.0',
    inputs: {
      shots: 'video.shots.v1',
      verdicts: 'video.qc.v1',
      candidates: 'video.candidates.v1',
      decision: 'review.decision.v1'
    },
    outputs: { video: 'video.render.v1' },
    effect: 'metered',
    capabilities: ['video_render'],
    replay: 'receipt_required'
  }
} as const satisfies Record<string, ExecutorDescriptor>

export interface AgentFault {
  /** 按 shotId 给出各候选的硬错误，例如 { 'A-s1': ['black_frame'] }。 */
  readonly hardErrors?: Readonly<Record<string, readonly string[]>>
  /** 每镜候选数，最多三个。 */
  readonly candidatesPerShot?: number
}

/** 模拟 Agent：为每个镜头给出候选画面，保持商品与角色引用可追踪；round 让返工轮次产出新的候选。 */
export function mockAgents(fault: AgentFault = {}) {
  const count = Math.min(fault.candidatesPerShot ?? 1, MAX_CANDIDATES_PER_SHOT)
  return {
    video_generation: (input: { shots: PlannedShots; round?: number }): { candidates: Candidate[] } => {
      const round = input.round ?? 1
      return {
        candidates: input.shots.shots.flatMap((shot) =>
          Array.from({ length: count }, (_, i) => ({
            shotId: shot.shotId,
            index: shot.index,
            productId: input.shots.productId,
            productRef: shot.productRef,
            characterRef: shot.characterRef,
            candidateId: round === 1 ? `${shot.shotId}#c${i + 1}` : `${shot.shotId}#r${round}c${i + 1}`,
            hardErrors: fault.hardErrors?.[shot.shotId]?.[i] ? [fault.hardErrors[shot.shotId][i]] : []
          }))
        )
      }
    }
  }
}

export interface VideoFault {
  /** 首次质检得到可返工软错误的镜头。 */
  readonly softFailFirst?: readonly string[]
}

/** 人工决定绑定的候选集合摘要；审批只对这一组候选生效。 */
export function candidateSetSha256(verdicts: readonly Verdict[]): string {
  return createHash('sha256').update(verdicts.map((verdict) => verdict.releasedCandidateId ?? '-').sort().join('\n')).digest('hex')
}

export function mockExecutors(fault: VideoFault = {}) {
  const attempts = new Map<string, number>()
  const last = new Map<string, Verdict>()
  const judged = new Set<string>()
  const exhausted = new Set<string>()
  const renders = new Map<string, VideoRender>()
  const composeCalls: Record<string, number> = {}

  const plan: ExecutorImplementation = (input) => {
    const { product, shotList } = input as { product: ProductBrief; shotList: ShotList }
    return {
      productId: product.productId,
      shots: shotList.shots.map((shot) => ({
        ...shot,
        itemId: `${product.productId}:${shot.shotId}`,
        productRef: `product:${product.productId}`,
        characterRef: `character:${product.character}`
      }))
    }
  }

  const judge = (pool: readonly Candidate[]): Verdict => {
    const lead = pool[0]
    const previous = last.get(lead.shotId)
    // 已通过或已转人工的镜头不再评审：只重跑受影响的镜头
    if (previous && (previous.status === 'pass' || exhausted.has(lead.shotId))) return previous
    const fresh = pool.filter((candidate) => !judged.has(candidate.candidateId))
    // 重复提交评审过的候选不改变结论
    if (previous && fresh.length === 0) return previous
    const attempt = (attempts.get(lead.shotId) ?? 0) + 1
    attempts.set(lead.shotId, attempt)
    for (const candidate of pool) judged.add(candidate.candidateId)
    let verdict: Verdict
    if (attempt > MAX_ATTEMPTS_PER_SHOT) {
      exhausted.add(lead.shotId)
      verdict = { shotId: lead.shotId, index: lead.index, status: 'hard_fail', attempts: attempt, releasedCandidateId: null, reason: `已用完 ${MAX_ATTEMPTS_PER_SHOT} 次尝试，转人工处理` }
    } else if (fault.softFailFirst?.includes(lead.shotId) && attempt === 1) {
      verdict = { shotId: lead.shotId, index: lead.index, status: 'rework', attempts: attempt, releasedCandidateId: null, reason: '软错误：画面抖动，可返工' }
    } else {
      // 每轮最多看三个新候选，只能在符合硬约束的候选中排序
      const considered = fresh.slice(0, MAX_CANDIDATES_PER_SHOT)
      const clean = considered.filter((candidate) => candidate.hardErrors.length === 0).sort((a, b) => a.candidateId.localeCompare(b.candidateId))
      verdict = clean[0]
        ? { shotId: lead.shotId, index: lead.index, status: 'pass', attempts: attempt, releasedCandidateId: clean[0].candidateId, reason: null }
        : {
            shotId: lead.shotId,
            index: lead.index,
            status: 'hard_fail',
            attempts: attempt,
            releasedCandidateId: null,
            reason: `硬错误：${[...new Set(considered.flatMap((candidate) => candidate.hardErrors))].join('、')}`
          }
    }
    last.set(lead.shotId, verdict)
    return verdict
  }

  const qc: ExecutorImplementation = (input) => {
    const candidates = input.candidates as Candidate[]
    const poolByShot = new Map<string, Candidate[]>()
    for (const candidate of candidates) {
      poolByShot.set(candidate.shotId, [...(poolByShot.get(candidate.shotId) ?? []), candidate])
    }
    // 各镜乱序返回：结论按镜头顺序输出
    const verdicts = [...poolByShot.values()].map((pool) => judge(pool)).sort((a, b) => a.index - b.index)
    return { productId: candidates[0]?.productId ?? '', verdicts, passed: verdicts.every((verdict) => verdict.status === 'pass') }
  }

  const compose: ExecutorImplementation = (input) => {
    const { shots, verdicts, decision } = input as { shots: PlannedShots; verdicts: QcReport; decision: ReviewDecision }
    if (verdicts.verdicts.some((verdict) => verdict.status !== 'pass')) throw new Error('还有镜头未通过质检，不能合成')
    if (decision.action !== 'approve') throw new Error('人工未确认，不能合成')
    if (decision.candidateSetSha256 !== candidateSetSha256(verdicts.verdicts)) {
      throw new Error('审批不指向当前候选版本，旧决定不能用于新候选')
    }
    const covered = new Set(verdicts.verdicts.map((verdict) => verdict.shotId))
    if (shots.shots.some((shot) => !covered.has(shot.shotId))) throw new Error('成片必须覆盖所有必需镜头')
    const existing = renders.get(shots.productId)
    if (existing) return existing
    composeCalls[shots.productId] = (composeCalls[shots.productId] ?? 0) + 1
    const render = { productId: shots.productId, renderId: `${shots.productId}-render-1`, order: shots.shots.map((shot) => shot.shotId) }
    renders.set(shots.productId, render)
    return render
  }

  return {
    entries: [
      { descriptor: EXECUTORS.plan, impl: plan },
      { descriptor: EXECUTORS.qc, impl: qc },
      { descriptor: EXECUTORS.compose, impl: compose }
    ],
    composeCalls: (): Record<string, number> => ({ ...composeCalls })
  }
}

export interface VideoOutcome {
  readonly shotList: ShotList
  readonly verdicts: readonly Verdict[]
  readonly composeCalls: number
  readonly render: VideoRender | null
  readonly released: readonly Candidate[]
}

/** 返回不满足夹具预期的说明，空数组表示通过。redo 是允许重新生成的镜头。 */
export function assertOutcome(outcome: VideoOutcome, redo: readonly string[]): string[] {
  const problems: string[] = []
  const expectedOrder = outcome.shotList.shots.map((shot) => shot.shotId)
  const verdictById = new Map(outcome.verdicts.map((verdict) => [verdict.shotId, verdict]))
  const missing = expectedOrder.filter((shotId) => !verdictById.has(shotId))
  if (missing.length > 0) problems.push(`缺少镜头：${missing.join('、')}`)
  for (const verdict of outcome.verdicts) {
    if (!expectedOrder.includes(verdict.shotId)) problems.push(`出现清单外的镜头：${verdict.shotId}`)
    if (verdict.status !== 'pass') problems.push(`镜头 ${verdict.shotId} 未通过：${verdict.reason ?? verdict.status}`)
    if (verdict.attempts > 1 && !redo.includes(verdict.shotId)) {
      problems.push(`镜头 ${verdict.shotId} 被重新生成，预期只重做 ${redo.length > 0 ? redo.join('、') : '无'}`)
    }
  }
  if (outcome.composeCalls !== 1) problems.push(`合成次数为 ${outcome.composeCalls}，预期 1 次`)
  if (!outcome.render) problems.push('没有成片')
  else if (outcome.render.order.join(',') !== expectedOrder.join(',')) problems.push(`成片顺序错误：${outcome.render.order.join(',')}`)
  const released = outcome.released.filter((candidate) => candidate.hardErrors.length > 0)
  if (released.length > 0) problems.push(`放行了带硬错误的候选：${released.map((candidate) => candidate.candidateId).join('、')}`)
  return problems
}
